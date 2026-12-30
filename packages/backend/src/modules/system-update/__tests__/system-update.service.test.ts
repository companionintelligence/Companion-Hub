import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { BadRequestException, ConflictException, InternalServerErrorException, ServiceUnavailableException } from '@nestjs/common';
import { HUB_STACK_IMAGE_REPO, HUB_STACK_REGISTRY_REPO } from '@/common/constants';
import { resolveHostListenerBaseUrl, SystemUpdateService } from '../system-update.service';
import { ENV_RESTORE_VARIABLE } from '../stack-updater';
import { FAILED_UPDATE_PATH, type FailedUpdate } from '../failed-update';
import type { DockerContainerInspect } from '../hub-deployment';
import {
  core14HybridCheckout,
  core3EnvLabelDiffersFromMount,
  core4SourceCheckout,
  core6Appliance,
  windowsDesktopWslEngine,
} from './fleet-hub-inspect.fixtures';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import axios from 'axios';

vi.mock('node:child_process', () => ({
  spawn: vi.fn(),
}));

const { repairHubDockerConfig } = vi.hoisted(() => ({ repairHubDockerConfig: vi.fn(async () => undefined) }));
vi.mock('../../docker/docker-credential-helpers', () => ({ repairHubDockerConfig }));

vi.mock('axios', () => ({
  default: {
    get: vi.fn(),
    post: vi.fn(),
  },
}));

vi.mock('node:fs', () => ({
  default: {
    existsSync: vi.fn(() => false),
    readFileSync: vi.fn(),
    writeFileSync: vi.fn(),
    mkdirSync: vi.fn(),
    appendFileSync: vi.fn(),
    openSync: vi.fn(() => 3),
    fstatSync: vi.fn(),
    lstatSync: vi.fn(),
    closeSync: vi.fn(),
    renameSync: vi.fn(),
    rmSync: vi.fn(),
    constants: { O_RDONLY: 0, O_NOFOLLOW: 0o400000, O_NONBLOCK: 0o4000 },
    promises: { writeFile: vi.fn() },
  },
}));

const RELEASE_PIN = `${HUB_STACK_IMAGE_REPO}:0.2.70`;
const DEV_CHANNEL = `${HUB_STACK_IMAGE_REPO}:dev`;
const PINNED_ENV = `JWT_SECRET=secret\nCI_HUB_IMAGE=${RELEASE_PIN}\nCI_HUB_VERSION=0.2.70\n`;

const DIGEST = `sha256:${'d'.repeat(64)}`;
/** The image a release was signed with: what the updater downloads, whatever the version tag names by now. */
const SIGNED_IMAGE = `${HUB_STACK_IMAGE_REPO}@${DIGEST}`;
const signedRelease = (version: string) => ({ version, cihub: new Map(), image: { repository: HUB_STACK_IMAGE_REPO, digest: DIGEST } });

/** What the updater leaves when it gave up on 0.2.71. */
const DID_NOT_WORK: FailedUpdate = { version: '0.2.71', reason: 'The new version kept restarting.', tried: true };

type SpawnCall = [string, string[], { env: NodeJS.ProcessEnv }];

/**
 * The Docker CLI as the Hub container sees it: `inspect` answers with a recorded fleet container, every
 * other command succeeds unless `failing` names it. `noPullWith` is a config folder that names a credential
 * helper the image does not have, which Docker CLI 29 refuses to pull with. `updaterRuns`: the last update's
 * helper is still there. `holdPull` gets what ends the download. What is under test is the service, not Docker.
 */
async function installDocker(
  container: DockerContainerInspect,
  options: {
    failing?: string;
    noPullWith?: string;
    stderr?: string;
    repoTags?: string[];
    updaterRuns?: boolean;
    holdPull?: (finish: () => void) => void;
  } = {},
) {
  const { spawn } = await import('node:child_process');
  vi.mocked(spawn).mockImplementation(((_bin: string, args: string[], spawnOptions: { env: NodeJS.ProcessEnv }) => {
    const refused = args[0] === 'pull' && options.noPullWith !== undefined && spawnOptions.env.DOCKER_CONFIG === options.noPullWith;
    const failing = refused || args[0] === options.failing;
    const stdout =
      args[0] === 'inspect'
        ? JSON.stringify([container])
        : args[0] === 'image'
          ? JSON.stringify([{ RepoTags: options.repoTags ?? [container.Config?.Image] }])
          : args[0] === 'ps' && options.updaterRuns
            ? '0f1e2d3c4b5a\n'
            : '';
    return {
      stdout: { on: vi.fn((_event: string, cb: (data: Buffer) => void) => stdout && cb(Buffer.from(stdout))) },
      stderr: { on: vi.fn((_event: string, cb: (data: Buffer) => void) => failing && cb(Buffer.from(options.stderr ?? 'boom'))) },
      on: vi.fn((event: string, cb: (...a: unknown[]) => void) => {
        if (event !== 'close') return;
        if (args[0] === 'pull' && options.holdPull) options.holdPull(() => cb(0));
        else cb(failing ? 125 : 0);
      }),
      unref: vi.fn(),
    };
  }) as never);
  return vi.mocked(spawn).mock.calls as unknown as SpawnCall[];
}

/** Inside the Hub container, with this env file at /data/.env, what the updater left, and no desktop listener token. */
function insideHubContainer(envContent: string, failedUpdate?: FailedUpdate) {
  vi.mocked(fs.existsSync).mockImplementation((target) => {
    const p = String(target);
    return p === '/.dockerenv' || p === '/data/.env';
  });
  vi.mocked(fs.readFileSync).mockImplementation(((target: unknown) => {
    if (String(target) === '/data/.env') return envContent;
    if (String(target) === FAILED_UPDATE_PATH && failedUpdate) return JSON.stringify(failedUpdate);
    throw new Error(`unexpected read of ${String(target)}`);
  }) as never);
}

/** What was last written to one file. */
function lastWrite(target: string): string | undefined {
  return vi.mocked(fs.writeFileSync).mock.calls.findLast(([file]) => String(file) === target)?.[1] as string | undefined;
}

/** The desktop listener token in state/, as the desktop app writes it: a small regular file. */
function withListenerToken() {
  vi.mocked(fs.openSync).mockImplementation(((target: unknown) => (String(target) === '/data/state/update-listener.token' ? 7 : 3)) as never);
  vi.mocked(fs.fstatSync).mockImplementation(((fd: number) => ({ isFile: () => fd === 7, size: 32 })) as never);
}

describe('SystemUpdateService', () => {
  let service: SystemUpdateService;
  let mockRegistryService: Record<'getTagsSinceWithHubFallback' | 'getSignedHubRelease', ReturnType<typeof vi.fn>>;
  let mockConfig: { getConfig: ReturnType<typeof vi.fn>; get: ReturnType<typeof vi.fn> };
  let mockLogger: Record<'info' | 'debug' | 'error' | 'warn', ReturnType<typeof vi.fn>>;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(fs.existsSync).mockReset().mockReturnValue(false);
    vi.mocked(fs.readFileSync).mockReset();
    vi.mocked(fs.openSync).mockReset().mockReturnValue(3);
    vi.mocked(fs.fstatSync).mockReset();
    vi.mocked(axios.get).mockRejectedValue(new Error('listener down'));
    vi.mocked(axios.post).mockRejectedValue(new Error('listener down'));
    mockLogger = { info: vi.fn(), debug: vi.fn(), error: vi.fn(), warn: vi.fn() };
    // CI_HUB_VERSION as beta-red had it. Nothing below may read it.
    mockConfig = {
      getConfig: vi.fn(() => ({ __prod__: false, version: 'v0.2.22' })),
      get: vi.fn((key: string) =>
        key === 'database'
          ? { host: 'ci-hub-db', port: 6543, username: 'companion', password: 'database-password', database: 'companiondb' }
          : { dataDir: '/data' },
      ),
    };
    mockRegistryService = {
      getTagsSinceWithHubFallback: vi.fn().mockResolvedValue({ tags: [], error: null }),
      // Every version is a complete, signed release unless a test says otherwise.
      getSignedHubRelease: vi.fn(async (version: string) => signedRelease(version)),
    };
    service = new SystemUpdateService(mockLogger as never, mockConfig as never, mockRegistryService as never);
    vi.stubEnv('CI_HUB_VERSION', 'v0.2.22');
    vi.stubEnv('DOCKER_CONFIG', '/data/.docker');
    vi.stubEnv('ROOT_FOLDER_HOST', '/home/ci/.local/share/companion-hub');
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
  });

  describe('checkForUpdates', () => {
    it('compares the running release pin, not CI_HUB_VERSION, against the registry', async () => {
      insideHubContainer(PINNED_ENV);
      await installDocker(core6Appliance(RELEASE_PIN));
      mockRegistryService.getTagsSinceWithHubFallback.mockResolvedValue({ tags: ['0.2.72-rc.1', '0.2.71'], error: null });

      const result = await service.checkForUpdates();

      expect(mockRegistryService.getTagsSinceWithHubFallback).toHaveBeenCalledWith(HUB_STACK_REGISTRY_REPO, '0.2.70');
      expect(result).toMatchObject({ current: '0.2.70', latest: '0.2.71', updateAvailable: true, updateBlockedReason: null });
      expect(result.build).toMatchObject({ reference: RELEASE_PIN, version: '0.2.70', channel: 'pin' });
    });

    // A 0.3.14 Hub whose release feed took longer than the old 1.5 s limit answered "latest: 0.3.14",
    // which Settings showed as "You are on the latest version." while 0.3.16 was out (#2622).
    it('says the newest release could not be looked up instead of calling the running one the latest', async () => {
      insideHubContainer(PINNED_ENV);
      await installDocker(core6Appliance(RELEASE_PIN));
      const error = 'Could not read the Hub release feed: timeout of 10000ms exceeded (ECONNABORTED)';
      mockRegistryService.getTagsSinceWithHubFallback.mockResolvedValue({ tags: [], error });

      const result = await service.checkForUpdates();

      expect(result).toMatchObject({ current: '0.2.70', latest: 'unknown', releases: [], updateAvailable: false, latestLookupError: error });
    });

    it('does not offer a version whose release is still being published, and offers the one below it', async () => {
      insideHubContainer(PINNED_ENV);
      await installDocker(core6Appliance(RELEASE_PIN));
      mockRegistryService.getTagsSinceWithHubFallback.mockResolvedValue({ tags: ['0.2.72', '0.2.71'], error: null });
      mockRegistryService.getSignedHubRelease.mockImplementation(async (version: string) => (version === '0.2.72' ? null : signedRelease(version)));

      expect(await service.checkForUpdates()).toMatchObject({ latest: '0.2.71', updateAvailable: true, releases: [{ version: '0.2.71' }] });

      mockRegistryService.getSignedHubRelease.mockResolvedValue(null);
      expect(await service.checkForUpdates()).toMatchObject({ latest: '0.2.70', updateAvailable: false, latestLookupError: null });
    });

    it('offers nothing and says why when the newest release does not carry the signatures', async () => {
      insideHubContainer(PINNED_ENV);
      await installDocker(core6Appliance(RELEASE_PIN));
      mockRegistryService.getTagsSinceWithHubFallback.mockResolvedValue({ tags: ['0.2.71'], error: null });
      mockRegistryService.getSignedHubRelease.mockRejectedValue(new Error('The manifest of release 0.2.71 was refused'));

      expect(await service.checkForUpdates()).toMatchObject({
        latest: 'unknown',
        updateAvailable: false,
        latestLookupError: 'The manifest of release 0.2.71 was refused',
      });
    });

    it('reports no lookup error when the lookup worked and nothing is newer', async () => {
      insideHubContainer(PINNED_ENV);
      await installDocker(core6Appliance(RELEASE_PIN));

      const result = await service.checkForUpdates();

      expect(result).toMatchObject({ current: '0.2.70', latest: '0.2.70', updateAvailable: false, latestLookupError: null });
    });

    // beta-red: CI_HUB_VERSION=v0.2.22 on a dev build newer than 0.2.71. The old check listed every
    // release since 0.2.22 and offered to "update" it onto 0.2.71.
    it('offers no update to a dev-channel node, whatever CI_HUB_VERSION says', async () => {
      insideHubContainer(`CI_HUB_IMAGE=${DEV_CHANNEL}\nCI_HUB_VERSION=v0.2.22\n`);
      await installDocker(core6Appliance(DEV_CHANNEL));
      mockRegistryService.getTagsSinceWithHubFallback.mockResolvedValue({ tags: ['0.2.71'], error: null });

      const result = await service.checkForUpdates();

      expect(result.updateAvailable).toBe(false);
      expect(result.current).toBe('dev@dac546bcf');
      expect(result.updateBlockedReason).toContain("floating 'dev' tag");
      expect(mockRegistryService.getTagsSinceWithHubFallback).not.toHaveBeenCalled();
    });

    // core-3 on a release pin: performUpdate would 409 on the env-file mismatch, so offering the update
    // meant a daily failed auto-update and a Settings button that could never work.
    it('offers no update to a release pin whose stack the updater cannot reproduce, and says why', async () => {
      insideHubContainer(PINNED_ENV);
      await installDocker(core3EnvLabelDiffersFromMount(RELEASE_PIN));
      mockRegistryService.getTagsSinceWithHubFallback.mockResolvedValue({ tags: ['0.2.71'], error: null });

      const result = await service.checkForUpdates();

      expect(result).toMatchObject({ current: '0.2.70', updateAvailable: false });
      expect(result.updateBlockedReason).toContain('/home/ci/.local/share/companion-hub/.env.dev');
    });

    it('still offers that update when the desktop host listener will take it instead of compose', async () => {
      insideHubContainer(PINNED_ENV);
      withListenerToken();
      vi.mocked(fs.readFileSync).mockImplementation(((target: unknown) =>
        String(target) === '/data/.env' ? PINNED_ENV : 'listener-token\n') as never);
      vi.mocked(axios.get).mockResolvedValue({ status: 200 });
      await installDocker(core3EnvLabelDiffersFromMount(RELEASE_PIN));
      mockRegistryService.getTagsSinceWithHubFallback.mockResolvedValue({ tags: ['0.2.71'], error: null });

      const result = await service.checkForUpdates();

      expect(result).toMatchObject({ latest: '0.2.71', updateAvailable: true, updateBlockedReason: null });
    });

    // The daily check never hands the update to the desktop app, so on a Windows desktop install it
    // skips every day. Settings needs that answer too, or the Auto-update switch looks like it works.
    it('says the daily auto-update cannot move a Windows desktop install, even when the desktop app will', async () => {
      insideHubContainer(`CI_HUB_IMAGE=${HUB_STACK_IMAGE_REPO}:0.3.4\nCI_HUB_VERSION=0.3.4\n`);
      withListenerToken();
      vi.mocked(fs.readFileSync).mockImplementation(((target: unknown) =>
        String(target) === '/data/.env' ? `CI_HUB_IMAGE=${HUB_STACK_IMAGE_REPO}:0.3.4\n` : 'listener-token\n') as never);
      vi.mocked(axios.get).mockResolvedValue({ status: 200 });
      await installDocker(windowsDesktopWslEngine());
      mockRegistryService.getTagsSinceWithHubFallback.mockResolvedValue({ tags: ['0.3.5'], error: null });

      const result = await service.checkForUpdates();

      expect(result).toMatchObject({ latest: '0.3.5', updateAvailable: true, updateBlockedReason: null });
      expect(result.autoUpdateBlockedReason).toContain('started on Windows');
    });

    it('blocks both when the desktop listener does not answer', async () => {
      insideHubContainer(`CI_HUB_IMAGE=${HUB_STACK_IMAGE_REPO}:0.3.4\nCI_HUB_VERSION=0.3.4\n`);
      await installDocker(windowsDesktopWslEngine());
      mockRegistryService.getTagsSinceWithHubFallback.mockResolvedValue({ tags: ['0.3.5'], error: null });

      const result = await service.checkForUpdates();

      expect(result.updateAvailable).toBe(false);
      expect(result.updateBlockedReason).toContain('started on Windows');
      expect(result.autoUpdateBlockedReason).toBe(result.updateBlockedReason);
    });

    it('leaves the auto-update unblocked where the updater container can reproduce the stack', async () => {
      insideHubContainer(PINNED_ENV);
      await installDocker(core6Appliance(RELEASE_PIN));
      mockRegistryService.getTagsSinceWithHubFallback.mockResolvedValue({ tags: ['0.2.71'], error: null });

      const result = await service.checkForUpdates();

      expect(result).toMatchObject({ updateBlockedReason: null, autoUpdateBlockedReason: null, desktopAppUpdatesHub: false });
    });

    it('still wakes agents when an update is available', async () => {
      const agentNotifyService = { notify: vi.fn().mockResolvedValue(true) };
      service = new SystemUpdateService(mockLogger as never, mockConfig as never, mockRegistryService as never, agentNotifyService as never);
      insideHubContainer(PINNED_ENV);
      await installDocker(core6Appliance(RELEASE_PIN));
      mockRegistryService.getTagsSinceWithHubFallback.mockResolvedValue({ tags: ['0.2.71'], error: null });

      await service.checkForUpdates();

      expect(agentNotifyService.notify).toHaveBeenCalledWith('system.update_available', { current: '0.2.70', latest: '0.2.71' }, 'low');
    });

    // An agent that looks into the wake with hub_check_for_updates runs this same check.
    it('wakes agents once per release, not on every check', async () => {
      const agentNotifyService = { notify: vi.fn().mockResolvedValue(true) };
      service = new SystemUpdateService(mockLogger as never, mockConfig as never, mockRegistryService as never, agentNotifyService as never);
      insideHubContainer(PINNED_ENV);
      await installDocker(core6Appliance(RELEASE_PIN));
      mockRegistryService.getTagsSinceWithHubFallback.mockResolvedValue({ tags: ['0.2.71'], error: null });

      await service.checkForUpdates();
      await service.checkForUpdates();

      expect(agentNotifyService.notify).toHaveBeenCalledTimes(1);

      mockRegistryService.getTagsSinceWithHubFallback.mockResolvedValue({ tags: ['0.2.71', '0.2.72'], error: null });
      await service.checkForUpdates();

      expect(agentNotifyService.notify).toHaveBeenCalledTimes(2);
      expect(agentNotifyService.notify).toHaveBeenLastCalledWith('system.update_available', { current: '0.2.70', latest: '0.2.72' }, 'low');
    });

    it('does not wake agents about an older release when the registry briefly lists fewer tags', async () => {
      const agentNotifyService = { notify: vi.fn().mockResolvedValue(true) };
      service = new SystemUpdateService(mockLogger as never, mockConfig as never, mockRegistryService as never, agentNotifyService as never);
      insideHubContainer(PINNED_ENV);
      await installDocker(core6Appliance(RELEASE_PIN));
      mockRegistryService.getTagsSinceWithHubFallback.mockResolvedValue({ tags: ['0.2.71', '0.2.72'], error: null });

      await service.checkForUpdates();
      mockRegistryService.getTagsSinceWithHubFallback.mockResolvedValue({ tags: ['0.2.71'], error: null });
      await service.checkForUpdates();
      mockRegistryService.getTagsSinceWithHubFallback.mockResolvedValue({ tags: ['0.2.71', '0.2.72'], error: null });
      await service.checkForUpdates();

      expect(agentNotifyService.notify).toHaveBeenCalledTimes(1);
      expect(agentNotifyService.notify).toHaveBeenCalledWith('system.update_available', { current: '0.2.70', latest: '0.2.72' }, 'low');
    });

    it('tries the same release again when sending the wake failed outright', async () => {
      const agentNotifyService = { notify: vi.fn().mockRejectedValueOnce(new Error('boom')).mockResolvedValue(true) };
      service = new SystemUpdateService(mockLogger as never, mockConfig as never, mockRegistryService as never, agentNotifyService as never);
      insideHubContainer(PINNED_ENV);
      await installDocker(core6Appliance(RELEASE_PIN));
      mockRegistryService.getTagsSinceWithHubFallback.mockResolvedValue({ tags: ['0.2.71'], error: null });

      await service.checkForUpdates();
      await service.checkForUpdates();

      expect(agentNotifyService.notify).toHaveBeenCalledTimes(2);
    });

    // Checked before an agent was installed, or while it was down: the release was never heard.
    it('wakes agents about the same release again when no agent heard it', async () => {
      const agentNotifyService = { notify: vi.fn().mockResolvedValueOnce(false).mockResolvedValue(true) };
      service = new SystemUpdateService(mockLogger as never, mockConfig as never, mockRegistryService as never, agentNotifyService as never);
      insideHubContainer(PINNED_ENV);
      await installDocker(core6Appliance(RELEASE_PIN));
      mockRegistryService.getTagsSinceWithHubFallback.mockResolvedValue({ tags: ['0.2.71'], error: null });

      await service.checkForUpdates();
      await service.checkForUpdates();
      await service.checkForUpdates();

      expect(agentNotifyService.notify).toHaveBeenCalledTimes(2);
      expect(agentNotifyService.notify).toHaveBeenLastCalledWith('system.update_available', { current: '0.2.70', latest: '0.2.71' }, 'low');
    });

    // An agent that installs what it hears about would put the Hub through the same failed update again.
    it('does not wake agents about a release that did not work here, only about a newer one', async () => {
      const agentNotifyService = { notify: vi.fn().mockResolvedValue(true) };
      service = new SystemUpdateService(mockLogger as never, mockConfig as never, mockRegistryService as never, agentNotifyService as never);
      insideHubContainer(PINNED_ENV, DID_NOT_WORK);
      await installDocker(core6Appliance(RELEASE_PIN));
      mockRegistryService.getTagsSinceWithHubFallback.mockResolvedValue({ tags: ['0.2.71'], error: null });

      const result = await service.checkForUpdates();

      // A person can still start it, and an agent that asks is told.
      expect(result).toMatchObject({ latest: '0.2.71', updateAvailable: true, failedUpdate: DID_NOT_WORK });
      expect(agentNotifyService.notify).not.toHaveBeenCalled();

      mockRegistryService.getTagsSinceWithHubFallback.mockResolvedValue({ tags: ['0.2.71', '0.2.72'], error: null });
      await service.checkForUpdates();

      expect(agentNotifyService.notify).toHaveBeenCalledWith('system.update_available', { current: '0.2.70', latest: '0.2.72' }, 'low');
    });

    it('says the build is unknown outside a container instead of reporting CI_HUB_VERSION', async () => {
      const result = await service.checkForUpdates();

      expect(result).toMatchObject({ current: 'unknown', updateAvailable: false, build: null });
      expect(result.updateBlockedReason).toContain('not running in a container');
    });
  });

  // Settings asks this on every visit. Before it existed the page called `check`, which looked up the
  // registry and woke every connected agent with system.update_available each time.
  describe('getUpdateBlocks', () => {
    it('answers for a Windows desktop install without the registry and without waking agents', async () => {
      const agentNotifyService = { notify: vi.fn().mockResolvedValue(true) };
      service = new SystemUpdateService(mockLogger as never, mockConfig as never, mockRegistryService as never, agentNotifyService as never);
      insideHubContainer(`CI_HUB_IMAGE=${HUB_STACK_IMAGE_REPO}:0.3.4\nCI_HUB_VERSION=0.3.4\n`);
      await installDocker(windowsDesktopWslEngine());

      const blocks = await service.getUpdateBlocks();

      expect(blocks.updateBlockedReason).toContain('started on Windows');
      expect(blocks.autoUpdateBlockedReason).toBe(blocks.updateBlockedReason);
      expect(blocks.desktopAppUpdatesHub).toBe(true);
      expect(mockRegistryService.getTagsSinceWithHubFallback).not.toHaveBeenCalled();
      expect(agentNotifyService.notify).not.toHaveBeenCalled();
    });

    it('lets the desktop listener take a Windows install, and keeps the daily answer', async () => {
      insideHubContainer(`CI_HUB_IMAGE=${HUB_STACK_IMAGE_REPO}:0.3.4\nCI_HUB_VERSION=0.3.4\n`);
      withListenerToken();
      vi.mocked(fs.readFileSync).mockImplementation(((target: unknown) =>
        String(target) === '/data/.env' ? `CI_HUB_IMAGE=${HUB_STACK_IMAGE_REPO}:0.3.4\n` : 'listener-token\n') as never);
      vi.mocked(axios.get).mockResolvedValue({ status: 200 });
      await installDocker(windowsDesktopWslEngine());

      const blocks = await service.getUpdateBlocks();

      expect(blocks).toMatchObject({ updateBlockedReason: null, desktopAppUpdatesHub: true });
      expect(blocks.autoUpdateBlockedReason).toContain('started on Windows');
    });

    it('does not credit the desktop app for a block it has nothing to do with', async () => {
      insideHubContainer(`CI_HUB_IMAGE=${DEV_CHANNEL}\n`);
      await installDocker(core6Appliance(DEV_CHANNEL));

      const blocks = await service.getUpdateBlocks();

      expect(blocks.updateBlockedReason).toContain("floating 'dev' tag");
      expect(blocks.desktopAppUpdatesHub).toBe(false);
    });

    it('names the version that did not work here, and why', async () => {
      insideHubContainer(PINNED_ENV, DID_NOT_WORK);
      await installDocker(core6Appliance(RELEASE_PIN));

      await expect(service.getUpdateBlocks()).resolves.toEqual({
        updateBlockedReason: null,
        autoUpdateBlockedReason: null,
        desktopAppUpdatesHub: false,
        failedUpdate: DID_NOT_WORK,
      });
    });

    // The new version can come up after the updater gave up on it, or come from the desktop app or `cihub`.
    it.each(['0.2.71', '0.2.72'])('forgets that version once the Hub runs %s', async (version) => {
      insideHubContainer(PINNED_ENV, DID_NOT_WORK);
      await installDocker(core6Appliance(`${HUB_STACK_IMAGE_REPO}:${version}`));

      await expect(service.getUpdateBlocks()).resolves.toMatchObject({ failedUpdate: null });
    });

    // A full disk is one reason for an update to fail, and it can cut this file short too.
    it.each(['', '{"version":"0.2.7', 'null', '{"version":"0.2.71"}', '{"version":"latest","reason":"The new version kept restarting."}'])(
      'reads %j as no failed update',
      async (content) => {
        insideHubContainer(PINNED_ENV);
        vi.mocked(fs.readFileSync).mockImplementation(((target: unknown) => (String(target) === FAILED_UPDATE_PATH ? content : PINNED_ENV)) as never);
        await installDocker(core6Appliance(RELEASE_PIN));

        await expect(service.getUpdateBlocks()).resolves.toMatchObject({ failedUpdate: null });
      },
    );

    it('refuses everything outside a container', async () => {
      const blocks = await service.getUpdateBlocks();

      expect(blocks.updateBlockedReason).toContain('not running in a container');
      expect(blocks).toMatchObject({ autoUpdateBlockedReason: blocks.updateBlockedReason, desktopAppUpdatesHub: false });
    });
  });

  describe('resolveHostListenerBaseUrl', () => {
    it('uses host.docker.internal from inside the Hub container', () => {
      expect(resolveHostListenerBaseUrl(true)).toBe('http://host.docker.internal:17400');
    });

    it('uses loopback when Hub is not in a container', () => {
      expect(resolveHostListenerBaseUrl(false)).toBe('http://127.0.0.1:17400');
    });
  });

  describe('performUpdate', () => {
    // core-2, core-4, core-6, core-17, beta-red and beta-max: the daily check rewrote CI_HUB_IMAGE=…:dev
    // to …:0.2.71 and pulled each node off the channel its operator chose.
    it.each([
      ['core-4', core4SourceCheckout()],
      ['core-14', core14HybridCheckout()],
      ['core-6', core6Appliance()],
    ])('leaves %s on :dev: no env write, no pull, no recreate', async (_node, container) => {
      insideHubContainer(`CI_HUB_IMAGE=${DEV_CHANNEL}\n`);
      const calls = await installDocker(container);

      await expect(service.performUpdate('0.2.71')).rejects.toThrow(ConflictException);

      expect(fs.writeFileSync).not.toHaveBeenCalled();
      expect(calls.map((call) => call[1][0])).toEqual(['inspect', 'image']);
      expect(axios.post).not.toHaveBeenCalled();
    });

    it('refuses outside a container before touching anything', async () => {
      const calls = await installDocker(core6Appliance(RELEASE_PIN));

      await expect(service.performUpdate('0.2.71')).rejects.toThrow(/not running in a container/);
      expect(calls).toHaveLength(0);
      expect(fs.writeFileSync).not.toHaveBeenCalled();
    });

    // core-4: `--project-directory $ROOT_FOLDER_HOST` with ENV_FILE=.env made compose look for
    // /home/ci/devel/CI-Hub/.internal/.env, after it had already recreated the queue.
    it('recreates only the Hub service of a source checkout, from the files and env file compose used', async () => {
      vi.stubEnv('ROOT_FOLDER_HOST', '/home/ci/devel/CI-Hub/.internal');
      insideHubContainer(PINNED_ENV);
      const calls = await installDocker(core4SourceCheckout(RELEASE_PIN));

      const result = await service.performUpdate('v0.2.71');

      expect(result).toEqual({ success: true, message: 'Update initiated, hub will restart shortly', stack: 'updating', host: 'unavailable' });
      expect(calls.map((call) => call[1][0])).toEqual(['inspect', 'image', 'ps', 'pull', 'tag', 'rm', 'run']);
      expect(calls[3]?.[1]).toEqual(['pull', SIGNED_IMAGE]);
      // The version tag is this computer's own name for the signed image; GHCR is not asked what it names.
      expect(calls[4]?.[1]).toEqual(['tag', SIGNED_IMAGE, `${HUB_STACK_IMAGE_REPO}:0.2.71`]);
      expect(calls[5]?.[1]).toEqual(['rm', 'ci-os-hub-stack-updater']);

      const written = vi.mocked(fs.writeFileSync).mock.calls.at(-1)?.[1] as string;
      expect(written).toContain(`CI_HUB_IMAGE=${HUB_STACK_IMAGE_REPO}:0.2.71`);
      expect(written).toContain('CI_HUB_VERSION=0.2.71');
      // The pull happened before the pin: a registry failure must leave the file as it was.
      const pullOrder = vi.mocked(spawn).mock.invocationCallOrder[3];
      expect(pullOrder).toBeDefined();
      expect(vi.mocked(fs.writeFileSync).mock.invocationCallOrder[0]).toBeGreaterThan(pullOrder as number);

      const [, runArgs, runOpts] = calls[6] as SpawnCall;
      expect(runArgs.slice(0, 9)).toEqual([
        'run',
        '-d',
        '--rm',
        '--name',
        'ci-os-hub-stack-updater',
        '--network',
        'none',
        '--volumes-from',
        'ci-os-hub',
      ]);
      expect(runArgs).toContain('type=bind,source=/home/ci/devel/CI-Hub,target=/home/ci/devel/CI-Hub,readonly');
      // Only the restore payload rides in the helper's environment, and never as a value in argv.
      expect(runArgs.filter((arg) => arg === '-e')).toHaveLength(1);
      expect(runArgs[runArgs.indexOf('-e') + 1]).toBe(ENV_RESTORE_VARIABLE);
      expect(Buffer.from(runOpts.env[ENV_RESTORE_VARIABLE] as string, 'base64').toString('utf8')).toBe(PINNED_ENV);
      expect(runArgs.join(' ')).not.toContain('secret');

      const script = runArgs.at(-1) as string;
      expect(script).toContain("'ENV_FILE=/home/ci/devel/CI-Hub/.env.prod'");
      expect(script).toContain("'COMPOSE_FILE_HOST=/home/ci/devel/CI-Hub/docker-compose.prod.yml'");
      expect(script).toContain(
        "'--project-name' 'ci-hub' '--project-directory' '/home/ci/devel/CI-Hub' '-f' '/home/ci/devel/CI-Hub/docker-compose.prod.yml' '--env-file' '/home/ci/devel/CI-Hub/.env.prod'",
      );
      expect(script).toContain("up -d --no-deps --force-recreate --no-build --pull missing 'ci-os-hub'");
      expect(script).not.toContain('ci-os-hub-queue');
      expect(script).not.toContain('--remove-orphans');
      expect(script).not.toContain('.internal/.env');
      // The env file sets no ROOT_FOLDER_HOST, so the value this container was created with is passed on.
      expect(script).toContain("'ROOT_FOLDER_HOST=/home/ci/devel/CI-Hub/.internal'");
      expect(script).toMatch(
        /^exec >> '\/data\/logs\/hub-stack-update\.log' 2>&1\nRECORD='\/data\/state\/hub-update-failed\.json'\nrm -f "\$RECORD"\nsleep 3\n/,
      );
      // What it needs to undo the update: the release that runs now, and the database that release knows.
      expect(script).toContain(`\nPREVIOUS='${RELEASE_PIN}' PREVIOUS_VERSION='0.2.70'\n`);
      expect(script).toContain("\nDB_CONTAINER='ci-hub-db' DB_PORT=6543 DB_USER='companion'\nDB='companiondb' ");
      expect(script).not.toContain('database-password');
    });

    // The updater now outlives the Hub's return, and it rewrites the env file when it goes back.
    it('refuses while the updater of the last update is still at work', async () => {
      insideHubContainer(PINNED_ENV);
      const calls = await installDocker(core6Appliance(RELEASE_PIN), { updaterRuns: true });

      await expect(service.performUpdate('0.2.71')).rejects.toThrow(
        new ConflictException('The updater is still finishing the last update. Try again in a few minutes.'),
      );

      expect(calls.map((call) => call[1][0])).toEqual(['inspect', 'image', 'ps']);
      expect(calls[2]?.[1]).toEqual(['ps', '--quiet', '--filter', 'name=^/ci-hub-stack-updater$']);
      expect(fs.writeFileSync).not.toHaveBeenCalled();
      expect(axios.post).not.toHaveBeenCalled();
    });

    it('refuses a stack it cannot reproduce before pinning or pulling', async () => {
      const container = core14HybridCheckout(RELEASE_PIN);
      container.Config = {
        ...container.Config,
        Labels: { ...container.Config?.Labels, 'com.docker.compose.project.environment_file': '/home/ci/devel/CI-Hub/.env.dev' },
      };
      insideHubContainer(PINNED_ENV);
      const calls = await installDocker(container);

      await expect(service.performUpdate('0.2.71')).rejects.toThrow(/--env-file \/home\/ci\/devel\/CI-Hub\/\.env\.dev/);

      expect(calls.map((call) => call[1][0])).toEqual(['inspect', 'image']);
      expect(fs.writeFileSync).not.toHaveBeenCalled();
    });

    it('puts the old pin back and fails the request when the helper cannot start', async () => {
      insideHubContainer(PINNED_ENV);
      await installDocker(core6Appliance(RELEASE_PIN), { failing: 'run', stderr: 'conflict: name in use' });

      await expect(service.performUpdate('0.2.71')).rejects.toThrow(InternalServerErrorException);

      expect(mockLogger.error).toHaveBeenCalledWith(expect.stringContaining('ci-hub-stack-updater'), expect.any(Error));
      const appended = vi
        .mocked(fs.appendFileSync)
        .mock.calls.map((call) => String(call[1]))
        .join('');
      expect(appended).toContain('updater container failed to start');
      expect(appended).toContain('conflict: name in use');
      expect(lastWrite('/data/.env')).toBe(PINNED_ENV);
    });

    // Companion-Hub#884: an env file with no broker password recreated the Hub through the older
    // compose's `:-admin` fallback, moving a Hub that ran on a strong password back onto `admin`.
    it.each([
      ['no broker password', PINNED_ENV],
      ['the shared default', `${PINNED_ENV}RABBITMQ_PASSWORD=admin\n`],
    ])('writes the broker password this Hub runs with to an env file that has %s', async (_case, envContent) => {
      vi.stubEnv('RABBITMQ_PASSWORD', 'running-broker-password');
      insideHubContainer(envContent);
      const calls = await installDocker(core6Appliance(RELEASE_PIN));

      await service.performUpdate('0.2.71');

      const written = vi.mocked(fs.writeFileSync).mock.calls.at(-1)?.[1] as string;
      expect(written).toMatch(/^RABBITMQ_PASSWORD=running-broker-password$/m);
      expect(written).not.toMatch(/^RABBITMQ_PASSWORD=admin$/m);
      // The value travels in the env file, never in the helper's argv.
      const runArgs = calls.find((call) => call[1][0] === 'run')?.[1] ?? [];
      expect(runArgs.join(' ')).not.toContain('running-broker-password');
    });

    it('keeps a strong broker password the env file already has', async () => {
      vi.stubEnv('RABBITMQ_PASSWORD', 'running-broker-password');
      insideHubContainer(`${PINNED_ENV}RABBITMQ_PASSWORD=file-broker-password\n`);
      await installDocker(core6Appliance(RELEASE_PIN));

      await service.performUpdate('0.2.71');

      const written = vi.mocked(fs.writeFileSync).mock.calls.at(-1)?.[1] as string;
      expect(written).toMatch(/^RABBITMQ_PASSWORD=file-broker-password$/m);
      expect(written).not.toContain('running-broker-password');
    });

    it('never writes the shared default from a Hub that runs on it', async () => {
      vi.stubEnv('RABBITMQ_PASSWORD', 'admin');
      insideHubContainer(PINNED_ENV);
      await installDocker(core6Appliance(RELEASE_PIN));

      await service.performUpdate('0.2.71');

      expect(vi.mocked(fs.writeFileSync).mock.calls.at(-1)?.[1]).not.toContain('RABBITMQ_PASSWORD');
    });

    it('leaves the env file alone when the pull fails', async () => {
      insideHubContainer(PINNED_ENV);
      await installDocker(core6Appliance(RELEASE_PIN), { failing: 'pull' });

      await expect(service.performUpdate('0.2.71')).rejects.toThrow('The new version could not be downloaded. Docker says: boom');
      expect(lastWrite('/data/.env')).toBeUndefined();
    });

    it('leaves everything as it was after the download when the daily check may not restart the Hub yet', async () => {
      insideHubContainer(PINNED_ENV);
      const calls = await installDocker(core6Appliance(RELEASE_PIN));
      const mayRestart = vi.fn(() => {
        expect(calls.at(-2)?.[1]).toEqual(['pull', SIGNED_IMAGE]);
        return false;
      });

      await expect(service.performUpdate('0.2.71', { includeDesktopApp: false, mayRestart })).resolves.toMatchObject({ stack: 'skipped' });

      expect(mayRestart).toHaveBeenCalledOnce();
      expect(calls.at(-1)?.[1][0]).toBe('tag');
      expect(fs.writeFileSync).not.toHaveBeenCalled();
      expect(fs.appendFileSync).not.toHaveBeenCalled();
    });

    // Refused, the Hub stayed on its release for good: the fix could only have come as another update.
    it('refuses a release that Companion Intelligence did not sign, before touching anything', async () => {
      insideHubContainer(PINNED_ENV);
      const calls = await installDocker(core6Appliance(RELEASE_PIN));
      const refusals: [unknown, typeof ConflictException | typeof ServiceUnavailableException, RegExp][] = [
        [null, ConflictException, /no signed release of Hub 0\.2\.71/],
        [{ ...signedRelease('0.2.71'), image: null }, ConflictException, /before releases were signed with their image/],
        [{ ...signedRelease('0.2.71'), image: { repository: 'ghcr.io/somebody/ci-hub', digest: DIGEST } }, ConflictException, /can't install it/],
        [new Error('its Ed25519 signature is missing'), ServiceUnavailableException, /was not updated\. its Ed25519 signature is missing/],
      ];
      for (const [answer, type, message] of refusals) {
        mockRegistryService.getSignedHubRelease.mockImplementation(async () => {
          if (answer instanceof Error) throw answer;
          return answer;
        });
        const refusal = await service.performUpdate('0.2.71').catch((error: unknown) => error);
        expect(refusal).toBeInstanceOf(type);
        expect(String(refusal)).toMatch(message);
      }
      expect(calls.some(([, args]) => ['pull', 'tag', 'run'].includes(args[0] as string))).toBe(false);
      expect(fs.writeFileSync).not.toHaveBeenCalled();
    });

    it('does not ask the desktop app to install a release that nobody signed', async () => {
      insideHubContainer(PINNED_ENV);
      withListenerToken();
      vi.mocked(axios.get).mockResolvedValue({ status: 200 });
      await installDocker(core6Appliance(RELEASE_PIN));
      mockRegistryService.getSignedHubRelease.mockResolvedValue(null);

      await expect(service.performUpdate('0.2.71')).rejects.toBeInstanceOf(ConflictException);
      expect(axios.post).not.toHaveBeenCalled();
    });

    it('updates although the Docker config names a credential helper the image does not have', async () => {
      insideHubContainer(PINNED_ENV);
      const calls = await installDocker(core6Appliance(RELEASE_PIN), { noPullWith: '/data/.docker' });

      await expect(service.performUpdate('0.2.71')).resolves.toMatchObject({ success: true, stack: 'updating' });

      // The recreate still reads the config: Compose takes the containers' proxy settings from it.
      const [, runArgs] = calls.at(-1) as SpawnCall;
      expect(runArgs[0]).toBe('run');
      expect(runArgs.at(-1)).toContain("'DOCKER_CONFIG=/data/.docker'");
      // Under `pull_policy: always` Compose pulls with it as well, so the helper is taken out before that.
      expect(repairHubDockerConfig).toHaveBeenCalledOnce();
      expect(repairHubDockerConfig.mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(spawn).mock.invocationCallOrder.at(-1) as number);
    });

    it('updates to the newest release when no target is given', async () => {
      insideHubContainer(PINNED_ENV);
      const calls = await installDocker(core6Appliance(RELEASE_PIN));
      mockRegistryService.getTagsSinceWithHubFallback.mockResolvedValue({ tags: ['0.2.73-rc.1', '0.2.72', '0.2.71'], error: null });

      await service.performUpdate();

      expect(calls[3]?.[1]).toEqual(['pull', SIGNED_IMAGE]);
    });

    // Before, a failed lookup "updated" the Hub to the release it already runs and said it had started.
    it('refuses an update with no target when the newest release could not be looked up', async () => {
      insideHubContainer(PINNED_ENV);
      const calls = await installDocker(core6Appliance(RELEASE_PIN));
      mockRegistryService.getTagsSinceWithHubFallback.mockResolvedValue({
        tags: [],
        error: 'Could not read the Hub release feed: getaddrinfo EAI_AGAIN dl.ci.computer',
      });

      await expect(service.performUpdate()).rejects.toThrow(/Could not get the latest Hub release, so the Hub was not updated\. .*EAI_AGAIN/);
      expect(calls.some((call) => call[1][0] === 'pull')).toBe(false);
      expect(fs.writeFileSync).not.toHaveBeenCalled();
    });

    it.each([
      '1.1.0\nCI_HUB_CLOUD_URL_OVERRIDE=https://attacker.example',
      '1.1.0\r\nCI_CLOUD_URL=https://attacker.example',
      '1.1.0 CI_HUB_VERSION=1.0.0',
      'latest',
      '1.1',
      '01.1.0',
      '',
    ])('refuses target version %j before it writes the env file or starts an update', async (targetVersion) => {
      insideHubContainer(PINNED_ENV);
      const calls = await installDocker(core6Appliance(RELEASE_PIN));

      await expect(service.performUpdate(targetVersion)).rejects.toThrow(BadRequestException);

      expect(fs.writeFileSync).not.toHaveBeenCalled();
      expect(axios.get).not.toHaveBeenCalled();
      expect(axios.post).not.toHaveBeenCalled();
      expect(calls).toHaveLength(0);
    });

    // What Settings → Update gets, with nothing passed: a person is there to answer the desktop app's
    // installer. Only the daily check opts out (see "scheduled auto-update").
    it('skips compose recreate when the host listener accepts the update', async () => {
      insideHubContainer(PINNED_ENV);
      withListenerToken();
      vi.mocked(fs.readFileSync).mockImplementation(((target: unknown) =>
        String(target) === '/data/.env' ? PINNED_ENV : 'listener-token\n') as never);
      vi.mocked(axios.get).mockResolvedValue({ status: 200 });
      vi.mocked(axios.post).mockResolvedValue({ status: 200 });
      const calls = await installDocker(core6Appliance(RELEASE_PIN));

      const result = await service.performUpdate('0.2.71');

      expect(result).toEqual({ success: true, message: 'Update initiated, hub will restart shortly', stack: 'skipped', host: 'started' });
      expect(calls.map((call) => call[1][0])).toEqual(['inspect', 'image', 'ps']);
      expect(axios.post).toHaveBeenCalledWith(
        expect.stringMatching(/\/update$/),
        null,
        expect.objectContaining({ headers: { Authorization: 'Bearer listener-token' } }),
      );
      // The updater clears what an older update left. The desktop app does not know about it.
      expect(fs.rmSync).toHaveBeenCalledWith(FAILED_UPDATE_PATH, { force: true });
      expect(vi.mocked(fs.writeFileSync).mock.calls.at(-1)?.[1]).toContain(`CI_HUB_IMAGE=${HUB_STACK_IMAGE_REPO}:0.2.71`);
    });

    // A browser on another computer asks for the Hub image only (#2316), except where nothing else can
    // update the Hub because the updater container can't reproduce its stack.
    describe('from a browser (Hub image only unless the desktop app is the only way)', () => {
      const browser = { includeDesktopApp: false, desktopAppWhenOnlyWay: true };

      it('updates the Hub image without asking the desktop app when the stack can be reproduced', async () => {
        insideHubContainer(PINNED_ENV);
        withListenerToken();
        vi.mocked(fs.readFileSync).mockImplementation(((target: unknown) =>
          String(target) === '/data/.env' ? PINNED_ENV : 'listener-token\n') as never);
        vi.mocked(axios.get).mockResolvedValue({ status: 200 });
        vi.mocked(axios.post).mockResolvedValue({ status: 200 });
        await installDocker(core6Appliance(RELEASE_PIN));

        const result = await service.performUpdate('0.2.71', browser);

        expect(result).toEqual({ success: true, message: 'Update initiated, hub will restart shortly', stack: 'updating', host: 'skipped' });
        expect(axios.get).not.toHaveBeenCalled();
        expect(axios.post).not.toHaveBeenCalled();
      });

      it('hands a Windows install to its desktop app', async () => {
        const env = `CI_HUB_IMAGE=${HUB_STACK_IMAGE_REPO}:0.3.4\nCI_HUB_VERSION=0.3.4\n`;
        insideHubContainer(env);
        withListenerToken();
        vi.mocked(fs.readFileSync).mockImplementation(((target: unknown) => (String(target) === '/data/.env' ? env : 'listener-token\n')) as never);
        vi.mocked(axios.get).mockResolvedValue({ status: 200 });
        vi.mocked(axios.post).mockResolvedValue({ status: 200 });
        await installDocker(windowsDesktopWslEngine());

        const result = await service.performUpdate('0.3.5', browser);

        expect(result).toEqual({ success: true, message: 'Update initiated, hub will restart shortly', stack: 'skipped', host: 'started' });
        expect(axios.post).toHaveBeenCalledWith(expect.stringMatching(/\/update$/), null, expect.anything());
      });

      it('still refuses a Windows install for the daily check, which never asks the desktop app', async () => {
        const env = `CI_HUB_IMAGE=${HUB_STACK_IMAGE_REPO}:0.3.4\nCI_HUB_VERSION=0.3.4\n`;
        insideHubContainer(env);
        withListenerToken();
        vi.mocked(fs.readFileSync).mockImplementation(((target: unknown) => (String(target) === '/data/.env' ? env : 'listener-token\n')) as never);
        vi.mocked(axios.get).mockResolvedValue({ status: 200 });
        vi.mocked(axios.post).mockResolvedValue({ status: 200 });
        await installDocker(windowsDesktopWslEngine());

        await expect(service.performUpdate('0.3.5', { includeDesktopApp: false })).rejects.toThrow(ConflictException);
        expect(axios.post).not.toHaveBeenCalled();
      });

      // core-3's layout: the updater can't pin the env file compose reads, so only the desktop app can
      // update it. A browser still gets that, and the page says a password may be asked on the machine.
      it('hands a Linux stack the updater cannot reproduce to the desktop app', async () => {
        insideHubContainer(PINNED_ENV);
        withListenerToken();
        vi.mocked(fs.readFileSync).mockImplementation(((target: unknown) =>
          String(target) === '/data/.env' ? PINNED_ENV : 'listener-token\n') as never);
        vi.mocked(axios.get).mockResolvedValue({ status: 200 });
        vi.mocked(axios.post).mockResolvedValue({ status: 200 });
        await installDocker(core3EnvLabelDiffersFromMount(RELEASE_PIN));

        const result = await service.performUpdate('0.2.71', browser);

        expect(result).toEqual({ success: true, message: 'Update initiated, hub will restart shortly', stack: 'skipped', host: 'started' });
        expect(axios.post).toHaveBeenCalledWith(expect.stringMatching(/\/update$/), null, expect.anything());
      });

      it('still refuses that stack when the desktop app does not answer', async () => {
        insideHubContainer(PINNED_ENV);
        await installDocker(core3EnvLabelDiffersFromMount(RELEASE_PIN));

        await expect(service.performUpdate('0.2.71', browser)).rejects.toThrow(ConflictException);
        expect(axios.post).not.toHaveBeenCalled();
      });
    });

    it('puts the pin back when the listener fails and the stack cannot be reproduced either', async () => {
      const container = core6Appliance(RELEASE_PIN);
      container.Config = { ...container.Config, Labels: { 'org.opencontainers.image.version': 'latest' } };
      insideHubContainer(PINNED_ENV);
      withListenerToken();
      vi.mocked(fs.readFileSync).mockImplementation(((target: unknown) =>
        String(target) === '/data/.env' ? PINNED_ENV : 'listener-token\n') as never);
      vi.mocked(axios.get).mockResolvedValue({ status: 200 });
      vi.mocked(axios.post).mockResolvedValue({ status: 500 });
      await installDocker(container);

      await expect(service.performUpdate('0.2.71')).rejects.toThrow(/no docker compose project or service label/);
      expect(vi.mocked(fs.writeFileSync).mock.calls.at(-1)?.[1]).toBe(PINNED_ENV);
    });

    // The desktop app answers 200 to that as well, and leaves the Hub as it is. Settings then waited for ever.
    it('updates the Hub itself when the desktop app has no newer version of its own', async () => {
      insideHubContainer(PINNED_ENV);
      withListenerToken();
      vi.mocked(fs.readFileSync).mockImplementation(((target: unknown) =>
        String(target) === '/data/.env' ? PINNED_ENV : 'listener-token\n') as never);
      vi.mocked(axios.get).mockResolvedValue({ status: 200 });
      vi.mocked(axios.post).mockResolvedValue({ status: 200, data: 'already latest' });
      const calls = await installDocker(core6Appliance(RELEASE_PIN));

      await expect(service.performUpdate('0.2.71')).resolves.toMatchObject({ stack: 'updating', host: 'failed' });

      expect(calls.at(-1)?.[1][0]).toBe('run');
    });

    it('treats a probe timeout as an unavailable host listener', async () => {
      withListenerToken();
      vi.mocked(fs.readFileSync).mockReturnValue('listener-token\n');
      vi.mocked(axios.get).mockRejectedValue(new Error('timeout'));

      await expect(service.probeHostListener()).resolves.toBe(false);
      await expect(service.getHostListenerStatus()).resolves.toMatchObject({ reachable: false });
      expect(axios.get).toHaveBeenCalledWith(expect.stringMatching(/\/health$/), expect.anything());
    });
  });

  // An update that works replaces this Hub, and the new one greets the pages. Every other end left them waiting.
  describe('what the open pages hear of an update that somebody asked for', () => {
    let pages: { announceUpdate: ReturnType<typeof vi.fn<(underWay: boolean) => void>> };
    /** The record this Hub put in place, or null when it left the one that was there. */
    const failedUpdate = () => {
      const [from, to] = vi.mocked(fs.renameSync).mock.lastCall ?? [];
      return to === FAILED_UPDATE_PATH ? JSON.parse(lastWrite(String(from)) ?? 'null') : null;
    };

    beforeEach(() => {
      vi.useFakeTimers();
      pages = { announceUpdate: vi.fn() };
      service = new SystemUpdateService(mockLogger as never, mockConfig as never, mockRegistryService as never, undefined, undefined, pages);
    });

    it('is told before the download starts', async () => {
      insideHubContainer(PINNED_ENV);
      const calls = await installDocker(core6Appliance(RELEASE_PIN));
      let lastCommand: string | undefined;
      pages.announceUpdate.mockImplementation(() => {
        lastCommand = calls.at(-1)?.[1][0];
      });

      await service.performUpdate('0.2.71');

      expect(pages.announceUpdate.mock.calls).toEqual([[true]]);
      expect(lastCommand).toBe('ps');
    });

    it('says that the download failed, and why', async () => {
      insideHubContainer(PINNED_ENV);
      const stderr = 'Error response from daemon: lookup ghcr.io: no such host';
      await installDocker(core6Appliance(RELEASE_PIN), { failing: 'pull', stderr });

      await expect(service.performUpdate('0.2.71')).rejects.toThrow(InternalServerErrorException);

      expect(failedUpdate()).toEqual({ version: '0.2.71', reason: `The new version could not be downloaded. Docker says: ${stderr}`, tried: false });
      expect(pages.announceUpdate.mock.calls).toEqual([[true], [false]]);
      // The greeting reads it.
      const written = vi.mocked(fs.renameSync).mock.invocationCallOrder.at(-1);
      expect(written).toBeLessThan(pages.announceUpdate.mock.invocationCallOrder[1] as number);
    });

    // Otherwise the daily check would go back to a version that is known not to work here.
    it.each([
      ['0.2.71', true],
      ['0.2.72', false],
    ])('keeps in mind that 0.2.71 did not work here when the download of %s fails', async (version, tried) => {
      insideHubContainer(PINNED_ENV, DID_NOT_WORK);
      await installDocker(core6Appliance(RELEASE_PIN), { failing: 'pull' });

      await expect(service.performUpdate(version)).rejects.toThrow(InternalServerErrorException);

      expect(failedUpdate()).toMatchObject({ version, tried });
    });

    it('says that the updater could not start', async () => {
      insideHubContainer(PINNED_ENV);
      await installDocker(core6Appliance(RELEASE_PIN), { failing: 'run', stderr: 'no space left on device' });

      await expect(service.performUpdate('0.2.71')).rejects.toThrow(InternalServerErrorException);

      expect(failedUpdate().reason).toContain('no space left on device');
      expect(pages.announceUpdate).toHaveBeenLastCalledWith(false);
    });

    it('says so when the updater has given up and this Hub was never replaced', async () => {
      const left: FailedUpdate = { version: '0.2.71', reason: 'The disk is too full.', tried: false };
      insideHubContainer(PINNED_ENV, left);
      const docker = { updaterRuns: false };
      await installDocker(core6Appliance(RELEASE_PIN), docker);
      await service.performUpdate('0.2.71');
      docker.updaterRuns = true;

      await vi.advanceTimersByTimeAsync(60_000);
      expect(pages.announceUpdate).not.toHaveBeenCalledWith(false);

      docker.updaterRuns = false;
      await vi.advanceTimersByTimeAsync(5_000);
      expect(pages.announceUpdate.mock.calls).toEqual([[true], [false]]);
      // The updater's own words stay.
      expect(failedUpdate()).toBeNull();
    });

    it('says so too when somebody stopped the updater, which then left no word', async () => {
      insideHubContainer(PINNED_ENV);
      await installDocker(core6Appliance(RELEASE_PIN));
      await service.performUpdate('0.2.71');

      await vi.advanceTimersByTimeAsync(5_000);

      expect(failedUpdate()).toEqual({ version: '0.2.71', reason: 'The updater stopped before it was done.', tried: false });
      expect(pages.announceUpdate).toHaveBeenLastCalledWith(false);
    });

    it('goes on waiting while Docker does not answer', async () => {
      insideHubContainer(PINNED_ENV);
      const docker: { failing?: string } = {};
      await installDocker(core6Appliance(RELEASE_PIN), docker);
      await service.performUpdate('0.2.71');
      docker.failing = 'ps';

      await vi.advanceTimersByTimeAsync(60_000);
      expect(pages.announceUpdate).not.toHaveBeenCalledWith(false);

      docker.failing = undefined;
      await vi.advanceTimersByTimeAsync(5_000);
      expect(pages.announceUpdate).toHaveBeenLastCalledWith(false);
    });

    it('refuses a second update while the first one is still being downloaded, and takes one after it', async () => {
      insideHubContainer(PINNED_ENV);
      const docker: { failing?: string; holdPull?: (finish: () => void) => void } = {};
      const downloaded = new Promise<() => void>((resolve) => (docker.holdPull = resolve));
      const calls = await installDocker(core6Appliance(RELEASE_PIN), docker);
      const first = service.performUpdate('0.2.71');
      const finish = await downloaded;

      await expect(service.performUpdate('0.2.71')).rejects.toThrow(
        new ConflictException('Another update is already under way. Wait until it is done.'),
      );
      expect(calls.filter(([, args]) => args[0] === 'pull')).toHaveLength(1);
      // The first one is still under way.
      expect(pages.announceUpdate.mock.calls).toEqual([[true]]);

      docker.failing = 'run';
      finish();
      await expect(first).rejects.toThrow(InternalServerErrorException);
      docker.failing = undefined;
      docker.holdPull = undefined;
      await expect(service.performUpdate('0.2.71')).resolves.toMatchObject({ stack: 'updating' });
    });

    // The desktop app would install its own new version and stop the Hub in the middle of the first update.
    it('does not hand a second update to the desktop app meanwhile', async () => {
      insideHubContainer(PINNED_ENV);
      withListenerToken();
      vi.mocked(fs.readFileSync).mockImplementation(((target: unknown) =>
        String(target) === '/data/.env' ? PINNED_ENV : 'listener-token\n') as never);
      vi.mocked(axios.get).mockResolvedValue({ status: 200 });
      vi.mocked(axios.post).mockResolvedValue({ status: 200, data: 'update started' });
      const docker: { holdPull?: (finish: () => void) => void } = {};
      const downloading = new Promise<() => void>((resolve) => (docker.holdPull = resolve));
      await installDocker(core6Appliance(RELEASE_PIN), docker);
      // From a browser on another computer, which leaves the desktop app out.
      void service.performUpdate('0.2.71', { includeDesktopApp: false, desktopAppWhenOnlyWay: true });
      await downloading;

      await expect(service.performUpdate('0.2.71')).rejects.toThrow('Another update is already under way. Wait until it is done.');

      expect(axios.post).not.toHaveBeenCalled();
      expect(lastWrite('/data/.env')).toBeUndefined();
    });

    it('is not cut short by the daily check, which leaves the Hub as it is meanwhile', async () => {
      insideHubContainer(PINNED_ENV);
      mockConfig.getConfig.mockReturnValue({ __prod__: true, version: '0.2.70' });
      mockRegistryService.getTagsSinceWithHubFallback.mockResolvedValue({ tags: ['0.2.71'], error: null });
      const docker: { holdPull?: (finish: () => void) => void } = {};
      const downloading = new Promise<() => void>((resolve) => (docker.holdPull = resolve));
      const calls = await installDocker(core6Appliance(RELEASE_PIN), docker);
      void service.performUpdate('0.2.71');
      await downloading;
      docker.holdPull = undefined;

      service.onApplicationBootstrap();
      await vi.advanceTimersByTimeAsync(60 * 60_000);
      service.onApplicationShutdown();

      expect(calls.filter(([, args]) => args[0] === 'pull')).toHaveLength(2);
      expect(calls.filter(([, args]) => args[0] === 'run')).toHaveLength(0);
    });

    // Only the desktop app knows how that goes, and it says nothing when it gives up.
    it('greets the pages again when this Hub still runs a quarter of an hour after the desktop app took the update', async () => {
      insideHubContainer(PINNED_ENV);
      withListenerToken();
      vi.mocked(fs.readFileSync).mockImplementation(((target: unknown) =>
        String(target) === '/data/.env' ? PINNED_ENV : 'listener-token\n') as never);
      vi.mocked(axios.get).mockResolvedValue({ status: 200 });
      vi.mocked(axios.post).mockResolvedValue({ status: 200, data: 'update started' });
      await installDocker(core6Appliance(RELEASE_PIN));

      await expect(service.performUpdate('0.2.71')).resolves.toMatchObject({ host: 'started' });
      await vi.advanceTimersByTimeAsync(14 * 60_000);
      expect(pages.announceUpdate).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(60_000);
      expect(pages.announceUpdate.mock.calls).toEqual([[false]]);
    });

    // The Hub greets with the version that runs, so a page can only see the end of an update to a newer one.
    it.each(['0.2.70', '0.2.69'])('is not told to wait when 0.2.70 is asked to install %s', async (version) => {
      insideHubContainer(PINNED_ENV, DID_NOT_WORK);
      await installDocker(core6Appliance(RELEASE_PIN));

      await service.performUpdate(version);
      await vi.advanceTimersByTimeAsync(5_000);

      expect(pages.announceUpdate).not.toHaveBeenCalled();
      // The daily check still knows that 0.2.71 did not work here.
      expect(failedUpdate()).toBeNull();
      await expect(service.performUpdate('0.2.72')).resolves.toMatchObject({ stack: 'updating' });
    });

    it('is not told that the daily check downloads something, only that its updater gave up', async () => {
      insideHubContainer(PINNED_ENV);
      const docker: { failing?: string } = { failing: 'pull' };
      await installDocker(core6Appliance(RELEASE_PIN), docker);
      const daily = { includeDesktopApp: false, mayRestart: () => true };

      await expect(service.performUpdate('0.2.71', daily)).rejects.toThrow(InternalServerErrorException);
      expect(pages.announceUpdate).not.toHaveBeenCalled();
      expect(failedUpdate()).toBeNull();

      docker.failing = undefined;
      await service.performUpdate('0.2.71', daily);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(pages.announceUpdate.mock.calls).toEqual([[false]]);
    });
  });

  describe('scheduled auto-update', () => {
    const runCheck = (s: SystemUpdateService) =>
      (s as unknown as { autoUpdateCheck(remembered: boolean, mayRestart: () => boolean): Promise<boolean> }).autoUpdateCheck(true, () => true);
    const HUB_IMAGE_ONLY = { includeDesktopApp: false, mayRestart: expect.any(Function) };

    it('does not update a node whose operator turned auto-update off', async () => {
      insideHubContainer(PINNED_ENV);
      vi.mocked(fs.existsSync).mockImplementation((target) => ['/.dockerenv', '/data/.env', '/data/state/settings.json'].includes(String(target)));
      vi.mocked(fs.readFileSync).mockImplementation(((target: unknown) =>
        String(target) === '/data/.env' ? PINNED_ENV : JSON.stringify({ autoUpdates: false })) as never);
      await installDocker(core6Appliance(RELEASE_PIN));
      mockRegistryService.getTagsSinceWithHubFallback.mockResolvedValue({ tags: ['0.2.71'], error: null });
      const perform = vi.spyOn(service, 'performUpdate');

      await runCheck(service);

      expect(perform).not.toHaveBeenCalled();
      expect(mockLogger.info).toHaveBeenCalledWith(expect.stringContaining('autoUpdates is off for this node'));
    });

    it('never runs an update on a dev-channel node, even with auto-update on', async () => {
      insideHubContainer(`CI_HUB_IMAGE=${DEV_CHANNEL}\n`);
      await installDocker(core6Appliance(DEV_CHANNEL));
      mockRegistryService.getTagsSinceWithHubFallback.mockResolvedValue({ tags: ['0.2.71'], error: null });
      const perform = vi.spyOn(service, 'performUpdate');

      await runCheck(service);

      expect(perform).not.toHaveBeenCalled();
      expect(fs.writeFileSync).not.toHaveBeenCalled();
    });

    it('skips, rather than fails, a release pin whose stack the updater cannot reproduce', async () => {
      insideHubContainer(PINNED_ENV);
      await installDocker(core3EnvLabelDiffersFromMount(RELEASE_PIN));
      mockRegistryService.getTagsSinceWithHubFallback.mockResolvedValue({ tags: ['0.2.71'], error: null });
      const perform = vi.spyOn(service, 'performUpdate');

      await runCheck(service);

      expect(perform).not.toHaveBeenCalled();
      expect(fs.writeFileSync).not.toHaveBeenCalled();
      expect(mockLogger.info).toHaveBeenCalledWith(expect.stringMatching(/^Auto-update skipped: .*\.env\.dev/));
      expect(mockLogger.error).not.toHaveBeenCalled();
    });

    it('advances a release pin when a newer release exists and auto-update is on', async () => {
      insideHubContainer(PINNED_ENV);
      await installDocker(core6Appliance(RELEASE_PIN));
      mockRegistryService.getTagsSinceWithHubFallback.mockResolvedValue({ tags: ['0.2.71'], error: null });
      const perform = vi.spyOn(service, 'performUpdate').mockResolvedValue({ success: true, message: '', stack: 'updating', host: 'skipped' });

      await runCheck(service);

      expect(perform).toHaveBeenCalledWith('0.2.71', HUB_IMAGE_ONLY);
    });

    it('does not try a release again that did not work here, and waits for a newer one', async () => {
      insideHubContainer(PINNED_ENV, DID_NOT_WORK);
      await installDocker(core6Appliance(RELEASE_PIN));
      mockRegistryService.getTagsSinceWithHubFallback.mockResolvedValue({ tags: ['0.2.71'], error: null });
      const perform = vi.spyOn(service, 'performUpdate').mockResolvedValue({ success: true, message: '', stack: 'updating', host: 'skipped' });

      await runCheck(service);

      expect(perform).not.toHaveBeenCalled();
      expect(mockLogger.info).toHaveBeenCalledWith(
        'Auto-update skipped: 0.2.71 did not work on this Hub, so it waits for a newer version than that. The new version kept restarting.',
      );

      mockRegistryService.getTagsSinceWithHubFallback.mockResolvedValue({ tags: ['0.2.71', '0.2.72'], error: null });
      await runCheck(service);

      expect(perform).toHaveBeenCalledWith('0.2.72', HUB_IMAGE_ONLY);
    });

    // A full disk or a backup at that moment says nothing about the release, which can be a security fix.
    it('tries a release again that never got to run here', async () => {
      insideHubContainer(PINNED_ENV, { ...DID_NOT_WORK, tried: false });
      await installDocker(core6Appliance(RELEASE_PIN));
      mockRegistryService.getTagsSinceWithHubFallback.mockResolvedValue({ tags: ['0.2.71'], error: null });
      const perform = vi.spyOn(service, 'performUpdate').mockResolvedValue({ success: true, message: '', stack: 'updating', host: 'skipped' });

      await runCheck(service);

      expect(perform).toHaveBeenCalledWith('0.2.71', HUB_IMAGE_ONLY);
    });

    it('does nothing and says so when the newest release could not be looked up', async () => {
      insideHubContainer(PINNED_ENV);
      await installDocker(core6Appliance(RELEASE_PIN));
      mockRegistryService.getTagsSinceWithHubFallback.mockResolvedValue({
        tags: [],
        error: 'Could not read the Hub release feed: timeout of 10000ms exceeded',
      });
      const perform = vi.spyOn(service, 'performUpdate');

      await runCheck(service);

      expect(perform).not.toHaveBeenCalled();
      expect(fs.writeFileSync).not.toHaveBeenCalled();
      expect(mockLogger.warn).toHaveBeenCalledWith(
        'Auto-update skipped: could not get the latest version. Could not read the Hub release feed: timeout of 10000ms exceeded',
      );
      expect(mockLogger.error).not.toHaveBeenCalled();
    });

    // The desktop app's installer can ask for the computer's password. Handed the update overnight, it
    // stopped the Hub, waited for a password nobody typed, and left the Hub down (#1760).
    it('updates only the Hub image, never through the desktop app, even when its listener answers', async () => {
      insideHubContainer(PINNED_ENV);
      withListenerToken();
      vi.mocked(fs.readFileSync).mockImplementation(((target: unknown) =>
        String(target) === '/data/.env' ? PINNED_ENV : 'listener-token\n') as never);
      vi.mocked(axios.get).mockResolvedValue({ status: 200 });
      vi.mocked(axios.post).mockResolvedValue({ status: 200 });
      const calls = await installDocker(core6Appliance(RELEASE_PIN));
      mockRegistryService.getTagsSinceWithHubFallback.mockResolvedValue({ tags: ['0.2.71'], error: null });
      const trigger = vi.spyOn(service, 'triggerHostListener');
      const perform = vi.spyOn(service, 'performUpdate');

      await runCheck(service);

      expect(trigger).not.toHaveBeenCalled();
      expect(axios.post).not.toHaveBeenCalled();
      await expect(perform.mock.results[0]?.value).resolves.toEqual({
        success: true,
        message: 'Update initiated, hub will restart shortly',
        stack: 'updating',
        host: 'skipped',
      });
      // The stack update ran: pull, then the helper that recreates the Hub.
      expect(calls.map((call) => call[1][0])).toEqual(['inspect', 'image', 'inspect', 'image', 'ps', 'pull', 'tag', 'rm', 'run']);
      expect(calls[5]?.[1]).toEqual(['pull', SIGNED_IMAGE]);
      expect(vi.mocked(fs.writeFileSync).mock.calls.at(-1)?.[1]).toContain(`CI_HUB_IMAGE=${HUB_STACK_IMAGE_REPO}:0.2.71`);
      expect(mockLogger.info).toHaveBeenCalledWith(expect.stringMatching(/^Auto-update: updating the Hub image only, .*offered in Settings$/));
      expect(mockLogger.error).not.toHaveBeenCalled();
    });

    // core-3 with the desktop app running: Settings may still hand this update to the desktop app, but
    // the daily check may not, so it is the refusal it was before the listener became reachable.
    it('skips a stack it cannot reproduce even when the desktop listener could take the update', async () => {
      insideHubContainer(PINNED_ENV);
      withListenerToken();
      vi.mocked(fs.readFileSync).mockImplementation(((target: unknown) =>
        String(target) === '/data/.env' ? PINNED_ENV : 'listener-token\n') as never);
      vi.mocked(axios.get).mockResolvedValue({ status: 200 });
      vi.mocked(axios.post).mockResolvedValue({ status: 200 });
      await installDocker(core3EnvLabelDiffersFromMount(RELEASE_PIN));
      mockRegistryService.getTagsSinceWithHubFallback.mockResolvedValue({ tags: ['0.2.71'], error: null });
      const perform = vi.spyOn(service, 'performUpdate');

      await runCheck(service);

      expect(perform).not.toHaveBeenCalled();
      expect(axios.post).not.toHaveBeenCalled();
      expect(fs.writeFileSync).not.toHaveBeenCalled();
      expect(mockLogger.info).toHaveBeenCalledWith(expect.stringMatching(/^Auto-update skipped: .*\.env\.dev/));
      expect(mockLogger.error).not.toHaveBeenCalled();
    });
  });

  describe('Hub .env pinning', () => {
    it('refuses to write a value that contains a line break', () => {
      const upsert = (service as unknown as { upsertEnvLine(lines: string[], key: string, value: string): string[] }).upsertEnvLine.bind(service);

      expect(() => upsert(['CI_HUB_VERSION=old'], 'CI_HUB_VERSION', '1.1.0\nCI_HUB_CLOUD_URL_OVERRIDE=https://attacker.example')).toThrow(
        /line break/,
      );
      expect(() => upsert([], 'CI_HUB_VERSION', '1.1.0\r')).toThrow(/line break/);
      expect(upsert(['CI_HUB_VERSION=old'], 'CI_HUB_VERSION', '1.1.0')).toEqual(['CI_HUB_VERSION=1.1.0']);
    });
  });

  describe('getAutoUpdatesEnabled', () => {
    it('should default to true when no settings file exists', () => {
      expect(service.getAutoUpdatesEnabled()).toBe(true);
    });
  });

  describe('setAutoUpdatesEnabled', () => {
    // A string "false" was persisted as-is and read back as "on", so the node kept auto-updating.
    // That the switch survives other settings writes, and cannot erase the Portal credential, is
    // proved against the real merge in core/config/__tests__/settings-round-trip.test.ts.
    it.each(['false', 0, null, undefined])('refuses %j instead of storing a value that reads as on', async (enabled) => {
      mockConfig.setFileOnlySettings = vi.fn().mockResolvedValue(undefined);

      await expect(service.setAutoUpdatesEnabled(enabled as never)).rejects.toThrow(BadRequestException);
      expect(mockConfig.setFileOnlySettings).not.toHaveBeenCalled();
    });
  });

  // The Hub container mounts the desktop data folder's `state/` at /data/state, never its root, so
  // a token only at the root is invisible to a containerized Hub (#1694).
  describe('getHostListenerStatus', () => {
    const STATE_TOKEN = '/data/state/update-listener.token';
    const ROOT_TOKEN = '/data/update-listener.token';

    const SYMLINK = '<symlink>';
    const FOLDER = '<folder>';
    const FIFO = '<fifo>';
    /** The flags each path was opened with. */
    const openFlags = new Map<string, number>();

    /** Only these exist: each is a regular file holding that text, or stands in for a symlink or a folder. */
    function withFiles(files: Record<string, string>) {
      const openFiles = new Map<number, string>();
      openFlags.clear();
      vi.mocked(fs.lstatSync).mockImplementation(((target: unknown) => {
        if (files[String(target)] === undefined) throw Object.assign(new Error(`ENOENT: ${String(target)}`), { code: 'ENOENT' });
        return {};
      }) as never);
      vi.mocked(fs.openSync).mockImplementation(((target: unknown, flags: unknown) => {
        openFlags.set(String(target), Number(flags));
        const entry = files[String(target)];
        if (entry === undefined) throw Object.assign(new Error(`ENOENT: ${String(target)}`), { code: 'ENOENT' });
        // What the kernel does when O_NOFOLLOW meets a symlink.
        if (entry === SYMLINK && Number(flags) & fs.constants.O_NOFOLLOW) throw Object.assign(new Error('ELOOP'), { code: 'ELOOP' });
        const fd = 100 + openFiles.size;
        openFiles.set(fd, String(target));
        return fd;
      }) as never);
      vi.mocked(fs.fstatSync).mockImplementation(((fd: number) => {
        const entry = files[openFiles.get(fd) ?? ''] ?? '';
        const isFile = entry !== FOLDER && entry !== FIFO;
        return { isFile: () => isFile, size: isFile ? Buffer.byteLength(entry) : 0 };
      }) as never);
      vi.mocked(fs.readFileSync).mockImplementation(((fd: unknown) => {
        const entry = files[openFiles.get(Number(fd)) ?? ''];
        if (entry === undefined || entry === FOLDER || entry === FIFO) throw new Error(`unexpected read of ${String(fd)}`);
        return entry === SYMLINK ? 'a-secret-in-the-file-the-symlink-points-at\n' : entry;
      }) as never);
    }
    const expectSentToken = (token: string) =>
      expect(axios.get).toHaveBeenCalledWith(
        expect.stringMatching(/\/health$/),
        expect.objectContaining({ headers: { Authorization: `Bearer ${token}` } }),
      );

    beforeEach(() => {
      vi.mocked(axios.get).mockResolvedValue({ status: 200 });
    });

    it('reaches the listener with the token the desktop app keeps in state/', async () => {
      withFiles({ [STATE_TOKEN]: 'state-token\n' });

      await expect(service.getHostListenerStatus()).resolves.toMatchObject({ reachable: true });
      expectSentToken('state-token');
    });

    it('prefers state/ over a token an older desktop build left at the data folder root', async () => {
      withFiles({ [STATE_TOKEN]: 'state-token\n', [ROOT_TOKEN]: 'legacy-token\n' });

      await expect(service.getHostListenerStatus()).resolves.toMatchObject({ reachable: true });
      expectSentToken('state-token');
    });

    it('falls back to the data folder root, where older desktop builds wrote the token', async () => {
      withFiles({ [ROOT_TOKEN]: 'legacy-token\n' });

      await expect(service.getHostListenerStatus()).resolves.toMatchObject({ reachable: true });
      expectSentToken('legacy-token');
    });

    it('says this Hub has no desktop app when neither token file exists', async () => {
      withFiles({});

      await expect(service.getHostListenerStatus()).resolves.toEqual({ reachable: false, desktopApp: false });
    });

    it('says a desktop app runs this Hub when its token is there, even while the app is closed', async () => {
      withFiles({ [STATE_TOKEN]: 'state-token\n' });
      vi.mocked(axios.get).mockRejectedValue(new Error('connect ECONNREFUSED'));

      await expect(service.getHostListenerStatus()).resolves.toEqual({ reachable: false, desktopApp: true });
    });

    it('reports the listener unreachable, without calling it, when neither file exists', async () => {
      withFiles({});

      await expect(service.getHostListenerStatus()).resolves.toMatchObject({ reachable: false });
      expect(axios.get).not.toHaveBeenCalled();
    });

    // state/ is a host folder, and the Hub sends what it reads there to whoever answers on the
    // listener port, so a symlink put in the token's place must not make it send another file.
    it('does not follow a symlink in place of the token', async () => {
      withFiles({ [STATE_TOKEN]: SYMLINK });

      await expect(service.getHostListenerStatus()).resolves.toEqual({ reachable: false, desktopApp: true });
      expect(axios.get).not.toHaveBeenCalled();
    });

    // Opening a FIFO for reading waits for a writer, and this runs on the Hub's event loop.
    it('does not wait on a FIFO in place of the token', async () => {
      withFiles({ [STATE_TOKEN]: FIFO });

      await expect(service.getHostListenerStatus()).resolves.toEqual({ reachable: false, desktopApp: true });
      expect((openFlags.get(STATE_TOKEN) ?? 0) & fs.constants.O_NONBLOCK).not.toBe(0);
      expect(axios.get).not.toHaveBeenCalled();
    });

    it.each([
      ['a folder', FOLDER],
      ['more than one word', 'two words\n'],
      ['far more than a token', `${'a'.repeat(2048)}\n`],
      ['an empty file', '\n'],
    ])('does not send %s as the token', async (_name, entry) => {
      withFiles({ [STATE_TOKEN]: entry });

      await expect(service.getHostListenerStatus()).resolves.toEqual({ reachable: false, desktopApp: true });
      expect(axios.get).not.toHaveBeenCalled();
    });

    // On the Docker engine inside WSL, host.docker.internal is the WSL VM, where nothing listens on
    // 17400. The desktop app records the Windows host's address on the WSL adapter (CI-Hub#1934).
    describe('from inside the Hub container', () => {
      const STATE_HOST = '/data/state/update-listener.host';
      const expectCalledAt = (baseUrl: string) => expect(axios.get).toHaveBeenCalledWith(`${baseUrl}/health`, expect.anything());

      beforeEach(() => {
        vi.mocked(fs.existsSync).mockImplementation((target) => String(target) === '/.dockerenv');
      });

      it('calls the listener at the Windows host address the desktop app recorded', async () => {
        withFiles({ [STATE_TOKEN]: 'state-token\n', [STATE_HOST]: '172.27.96.1\n' });

        await expect(service.getHostListenerStatus()).resolves.toMatchObject({ reachable: true });
        expectCalledAt('http://172.27.96.1:17400');
      });

      it('calls host.docker.internal when the desktop app recorded no address', async () => {
        withFiles({ [STATE_TOKEN]: 'state-token\n' });

        await expect(service.getHostListenerStatus()).resolves.toMatchObject({ reachable: true });
        expectCalledAt('http://host.docker.internal:17400');
      });

      // Whatever answers at that address gets the token.
      it.each([
        ['a host name', 'listener.example.com\n'],
        ['an address and port', '172.27.96.1:80\n'],
        ['a public address', '8.8.8.8\n'],
        ['the cloud metadata address', '169.254.169.254\n'],
        ['a tailnet address', '100.100.1.1\n'],
        ['a loopback address', '127.0.0.1\n'],
        ['a symlink', SYMLINK],
      ])('sends the token to host.docker.internal, not to %s in the address file', async (_name, entry) => {
        withFiles({ [STATE_TOKEN]: 'state-token\n', [STATE_HOST]: entry });

        await service.getHostListenerStatus();
        expectCalledAt('http://host.docker.internal:17400');
      });
    });
  });

  // Asserted against literals, not the constants themselves: the other tests interpolate
  // HUB_STACK_IMAGE_REPO and so would follow a bad edit silently. Pinning this image at the
  // private ci-os-hub package is what stopped Hub 0.2.44 from starting (#920), and it must
  // stay in step with HUB_STACK_IMAGE_REPO in the desktop's hub_env.rs.
  describe('Hub stack repo contract', () => {
    it('pulls from the public ci-hub GHCR package', () => {
      expect(HUB_STACK_IMAGE_REPO).toBe('ghcr.io/companionintelligence/ci-hub');
      expect(HUB_STACK_IMAGE_REPO).not.toContain('ci-os-hub');
    });

    it('lists versions from the Portal ci-hub path, not the retired ci-os-hub package', () => {
      // Same package name as GHCR, different registry. The retired ci-os-hub GHCR
      // package must not appear here — that is what broke Hub 0.2.44 (#920).
      expect(HUB_STACK_REGISTRY_REPO).toBe('ci-hub');
      expect(HUB_STACK_REGISTRY_REPO).not.toContain('ghcr.io');
      expect(HUB_STACK_REGISTRY_REPO).not.toContain('ci-os-hub');
    });
  });
});
