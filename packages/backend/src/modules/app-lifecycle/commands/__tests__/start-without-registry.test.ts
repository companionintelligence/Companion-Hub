import type { ModuleRef } from '@nestjs/core';
import type Dockerode from 'dockerode';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { mock, mockDeep } from 'vitest-mock-extended';
import { abortError } from '@/common/abort';
import { AppCommandDeadline } from '@/common/helpers/app-command-deadline';
import { ConfigurationService } from '@/core/config/configuration.service';
import { LoggerService } from '@/core/logger/logger.service';
import { SSEService } from '@/core/sse/sse.service';
import { AppFilesManager } from '@/modules/apps/app-files-manager';
import { AppHelpers } from '@/modules/apps/app.helpers';
import { DockerReadFacade } from '@/modules/docker/docker-read.facade';
import { DockerService } from '@/modules/docker/docker.service';
import type { AppUrn } from '@ci-hub/common/types';
import type { CommandExecutionContext } from '../command';
import { RestartAppCommand } from '../restart-app-command';
import { StartAppCommand } from '../start-app-command';

const URN = 'nitter:ci-marketplace' as AppUrn;
const WEB = 'zedeus/nitter:latest';
const REDIS = 'redis:alpine';

/** What Docker says, word for word but for the addresses, when the name server or the registry can't be reached. */
const noNetwork = (image: string) =>
  new Error(
    `Error response from daemon: failed to resolve reference "docker.io/${image}": failed to do request: Head "https://registry-1.docker.io/v2/${image.replace(':', '/manifests/')}": dial tcp: lookup registry-1.docker.io: no such host`,
  );

/** What Docker says while Docker Hub limits the downloads of this network. */
const limited = (image: string) =>
  new Error(
    `Error response from daemon: unknown: failed to resolve reference "docker.io/${image}": unexpected status from HEAD request to https://registry-1.docker.io/v2/${image.replace(':', '/manifests/')}: 429 Too Many Requests`,
  );

/** Goes on until `signal` ends it, as a download or a Docker command does. */
const untilAborted = (signal?: AbortSignal) =>
  new Promise<never>((_resolve, reject) => {
    signal?.addEventListener('abort', () => reject(abortError()), { once: true });
  });

/**
 * Compose, the registry and this computer as far as a start or restart sees them. How each command answers was read
 * off Docker Compose 2.40.0 and 5.8.1 with a registry that refuses, is away or lacks an image: a pull ends at the first
 * image it can't have, `up` downloads before it touches a container and `--pull always` asks for images that are here too.
 */
class StandInDocker {
  readonly services = new Map([
    ['web', WEB],
    ['redis', REDIS],
  ]);
  /** The images on this computer, each with its build. */
  readonly here = new Map([
    [WEB, 'old'],
    [REDIS, 'old'],
  ]);
  /** What the registry answers for an image. An image that isn't listed is there, in a new build. */
  readonly refusals = new Map<string, (image: string) => Error>();
  running = true;
  /** The build each service runs. */
  runs = new Map(this.here);
  readonly commands: string[] = [];
  /** Images the registry was asked for while the app was down. */
  readonly askedWhileDown: string[] = [];
  /** Called once the next download has begun, which then goes on until its signal ends it. */
  hold?: () => void;

  refuseAll(refusal: (image: string) => Error) {
    for (const image of this.services.values()) {
      this.refusals.set(image, refusal);
    }
  }

  private async download(images: string[], signal?: AbortSignal) {
    for (const image of images) {
      if (!this.running) {
        this.askedWhileDown.push(image);
      }
      if (this.hold) {
        const began = this.hold;
        this.hold = undefined;
        const ended = untilAborted(signal);
        began();
        await ended;
      }
      const refusal = this.refusals.get(image);
      if (refusal) {
        throw refusal(image);
      }
      this.here.set(image, 'new');
    }
  }

  composeApp = vi.fn(async (_urn: AppUrn, command: string, signal?: AbortSignal) => {
    if (signal?.aborted) {
      throw abortError();
    }
    this.commands.push(command.trim());
    const [verb, ...args] = command.split(' ').filter(Boolean);
    const all = [...new Set(this.services.values())];
    if (verb === 'down') {
      this.running = false;
      return;
    }
    if (verb === 'pull') {
      const named = args.filter((arg) => this.services.has(arg)).map((service) => this.services.get(service) as string);
      await this.download(named.length > 0 ? named : all, signal);
      return;
    }
    await this.download(command.includes('--pull always') ? all : all.filter((image) => !this.here.has(image)), signal);
    this.running = true;
    this.runs = new Map(this.here);
  });

  servicesByImageHere = vi.fn(async (_urn: AppUrn, _signal?: AbortSignal) => {
    const isHere = ([, image]: [string, string]) => this.here.has(image);
    const names = (services: [string, string][]) => services.map(([service]) => service);
    const services = [...this.services];
    return { here: names(services.filter(isHere)), missing: names(services.filter((service) => !isHere(service))) };
  });

  /** These apps have no user config, so the sandbox refuses nothing. */
  assertUserConfigInSandbox = vi.fn().mockResolvedValue(undefined);
  imageIdLocally = vi.fn(async (image: string) => (this.here.has(image) ? `sha256:${image}-${this.here.get(image)}` : null));
  imageIdsLocally = vi.fn(async () => new Set([...this.here].map(([image, build]) => `sha256:${image}-${build}`)));
  imageTagsLocally = vi.fn(async () => []);
  removeAppNetworks = vi.fn().mockResolvedValue(undefined);
  waitForManagedAppContainersReady = vi.fn().mockResolvedValue({ ok: true, message: 'All containers came up' });
}

describe.each([
  ['start', StartAppCommand],
  ['restart', RestartAppCommand],
] as const)('%s of an app that asks for its images each time', (kind, Command) => {
  let docker: StandInDocker;
  let files: ReturnType<typeof mock<AppFilesManager>>;
  let appHelpers: ReturnType<typeof mock<AppHelpers>>;
  let sse: ReturnType<typeof mock<SSEService>>;
  let command: InstanceType<typeof Command>;
  let phases: string[];
  let controller: AbortController;
  let ctx: CommandExecutionContext;

  beforeEach(() => {
    docker = new StandInDocker();
    files = mock<AppFilesManager>();
    files.getInstalledAppInfo.mockResolvedValue({ id: 'nitter', force_pull: true } as never);
    files.getAppEnv.mockResolvedValue({ content: 'APP_PORT=8080', path: '/data/app.env' });
    files.getDockerComposeJson.mockResolvedValue({
      content: {
        schemaVersion: 2,
        services: [
          { name: 'web', image: WEB, isMain: true, internalPort: 8080 },
          { name: 'redis', image: REDIS },
        ],
      },
      path: '/data/docker-compose.json',
    } as never);
    files.readPulledImages.mockResolvedValue({ imageIds: [], imageTags: [] });
    files.addPulledImages.mockResolvedValue(true);
    appHelpers = mock<AppHelpers>();
    sse = mock<SSEService>();
    const dockerRead = mock<DockerReadFacade>();
    dockerRead.lookAtManagedAppContainers.mockResolvedValue([]);
    const config = mock<ConfigurationService>();
    config.get.mockImplementation((key: string) => (key === 'architecture' ? 'amd64' : {}) as never);
    const instances = new Map<unknown, unknown>([
      [LoggerService, mockDeep<LoggerService>()],
      [ConfigurationService, config],
      [AppFilesManager, files],
      [AppHelpers, appHelpers],
      [SSEService, sse],
      [DockerReadFacade, dockerRead],
      [DockerService, docker],
    ]);
    const moduleRef = { get: (token: unknown) => instances.get(token) ?? mock() } as unknown as ModuleRef;
    command = new Command(moduleRef, mock<Dockerode>()) as InstanceType<typeof Command>;
    vi.spyOn(command as never, 'ensureAppDir').mockResolvedValue(undefined as never);
    vi.spyOn(command as never, 'assertRequiredHostDevices').mockResolvedValue(undefined as never);
    phases = [];
    controller = new AbortController();
    ctx = { signal: controller.signal, setPhase: (phase) => phases.push(phase) };
  });

  it('downloads the new images while the app still runs', async () => {
    const result = await command.execute(URN, {}, ctx);

    expect(result.success).toBe(true);
    expect(result.warningCode).toBeUndefined();
    expect(docker.running).toBe(true);
    expect([...docker.runs.values()]).toEqual(['new', 'new']);
    expect(docker.askedWhileDown).toEqual([]);
  });

  it.each([
    ['there is no network', noNetwork],
    ["Docker Hub's download limit is reached", limited],
  ])('comes up on the images that are here when %s, and says so', async (_name, refusal) => {
    docker.refuseAll(refusal);

    const result = await command.execute(URN, {}, ctx);

    expect(result).toMatchObject({ success: true, warningCode: 'APP_STARTED_WITHOUT_IMAGE_CHECK' });
    expect(docker.running).toBe(true);
    expect([...docker.runs.values()]).toEqual(['old', 'old']);
    expect(docker.askedWhileDown).toEqual([]);
  });

  it('refuses when an image is missing and cannot be had, and leaves the app as it was', async () => {
    docker.here.delete(REDIS);
    docker.refuseAll(noNetwork);

    const result = await command.execute(URN, {}, ctx);

    expect(result).toMatchObject({ success: false, rolledBack: true });
    // The missing image, not the first one that was refused.
    expect(result.message).toContain(REDIS);
    expect(docker.running).toBe(true);
    expect(docker.commands.filter((ran) => !ran.startsWith('pull'))).toEqual([]);
  });

  it("names Docker Hub's download limit when that is why a missing image cannot be had", async () => {
    docker.here.clear();
    docker.refuseAll(limited);

    const result = await command.execute(URN, {}, ctx);

    expect(result).toMatchObject({ success: false, rolledBack: true, errorCode: 'docker_hub_rate_limited' });
    expect(docker.running).toBe(true);
  });

  it('still fetches a missing image when only the image of another service is refused', async () => {
    docker.here.delete(REDIS);
    docker.refusals.set(WEB, limited);

    const result = await command.execute(URN, {}, ctx);

    expect(result).toMatchObject({ success: true, warningCode: 'APP_STARTED_WITHOUT_IMAGE_CHECK' });
    expect([...docker.runs]).toEqual([
      [WEB, 'old'],
      [REDIS, 'new'],
    ]);
    expect(docker.askedWhileDown).toEqual([]);
  });

  it('gives no warning when a second try brought in every image', async () => {
    docker.here.clear();
    docker.refuseAll(noNetwork);
    docker.servicesByImageHere.mockImplementationOnce(async () => {
      docker.refusals.clear();
      return { here: [], missing: ['web', 'redis'] };
    });

    const result = await command.execute(URN, {}, ctx);

    expect(result.success).toBe(true);
    expect(result.warningCode).toBeUndefined();
  });

  it('refuses when nobody can say which images are here', async () => {
    docker.refuseAll(noNetwork);
    docker.servicesByImageHere.mockRejectedValue(new Error('connect ECONNREFUSED /var/run/docker.sock'));

    const result = await command.execute(URN, {}, ctx);

    expect(result).toMatchObject({ success: false, rolledBack: true });
    expect(docker.running).toBe(true);
  });

  it('refuses when Docker does not answer in time which images are here', async () => {
    vi.useFakeTimers();
    try {
      docker.refuseAll(noNetwork);
      docker.servicesByImageHere.mockReturnValue(new Promise(() => undefined));

      const running = command.execute(URN, {}, ctx);
      await vi.advanceTimersByTimeAsync(15_000);

      // The registry's answer is what kept the images away, so that is what the person reads.
      expect(await running).toMatchObject({ success: false, rolledBack: true, message: expect.stringContaining('no such host') });
      expect(docker.running).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  // Whoever sent the command has stopped waiting by then and would not hear how taking the app down ended.
  it.runIf(kind === 'restart')('refuses when the download outlasts the time the command has', async () => {
    const result = await command.execute(URN, {}, { ...ctx, deadline: AppCommandDeadline.after(0) });

    expect(result).toMatchObject({ success: false, rolledBack: true, message: expect.stringContaining('took too long') });
    expect(docker.commands.filter((ran) => !ran.startsWith('pull'))).toEqual([]);
  });

  // Refusing would leave a stopped app stopped although its images are here now.
  it.runIf(kind === 'start')('goes on when the download outlasts the time the command has', async () => {
    const result = await command.execute(URN, {}, { ...ctx, deadline: AppCommandDeadline.after(0) });

    expect(result.success).toBe(true);
    expect([...docker.runs.values()]).toEqual(['new', 'new']);
  });

  it.each([
    ['works', () => undefined],
    ['fails', () => docker.here.clear()],
  ])('tells the app page of the download, and of its end when it %s', async (_name, prepare) => {
    docker.refuseAll(noNetwork);
    prepare();
    const step = { event: 'status_change', appUrn: URN, appStatus: kind === 'start' ? 'starting' : 'restarting' };
    let shownWhileDownloading: unknown;
    const { composeApp } = docker;
    docker.composeApp = vi.fn(async (urn: AppUrn, ran: string, signal?: AbortSignal) => {
      shownWhileDownloading ??= sse.emit.mock.lastCall;
      return composeApp(urn, ran, signal);
    });

    await command.execute(URN, {}, ctx);

    expect(shownWhileDownloading).toEqual(['app', { ...step, updatePhase: 'pulling' }]);
    expect(sse.emit.mock.lastCall).toEqual(['app', step]);
  });

  it('records an image the download brought in, so uninstalling the app removes it', async () => {
    docker.here.delete(REDIS);

    await command.execute(URN, {}, ctx);

    expect(files.addPulledImages).toHaveBeenCalledWith(URN, { imageIds: [`sha256:${REDIS}-new`], imageTags: [] });
  });

  describe('when a person cancels it', () => {
    const cancelled = { success: false, cancelled: true, rolledBack: true };

    it('stops the download and leaves the app as it was', async () => {
      const began = new Promise<void>((resolve) => {
        docker.hold = resolve;
      });

      const running = command.execute(URN, {}, ctx);
      await began;
      const phaseWhileDownloading = phases.at(-1);
      controller.abort();

      expect(await running).toMatchObject(cancelled);
      // The phase a cancel is still accepted in; see `AppLifecycleService.cancelOperation`.
      expect(phaseWhileDownloading).toBe('pulling');
      expect(docker.running).toBe(true);
      expect(docker.commands.filter((ran) => !ran.startsWith('pull'))).toEqual([]);
    });

    it('stops looking which images are here and leaves the app as it was', async () => {
      docker.refuseAll(noNetwork);
      docker.servicesByImageHere.mockImplementation(async (_urn, signal) => {
        const ended = untilAborted(signal);
        controller.abort();
        return ended;
      });

      expect(await command.execute(URN, {}, ctx)).toMatchObject(cancelled);
      expect(docker.running).toBe(true);
    });

    it('stops the download of a missing image and leaves the app as it was', async () => {
      docker.refusals.set(WEB, limited);
      docker.servicesByImageHere.mockImplementation(async () => {
        docker.hold = () => controller.abort();
        return { here: ['web'], missing: ['redis'] };
      });

      expect(await command.execute(URN, {}, ctx)).toMatchObject(cancelled);
      expect(docker.commands.filter((ran) => !ran.startsWith('pull'))).toEqual([]);
    });

    it('leaves the app as it was when the cancel comes right after the download', async () => {
      files.addPulledImages.mockImplementation(async () => {
        controller.abort();
        return true;
      });
      docker.here.delete(REDIS);

      expect(await command.execute(URN, {}, ctx)).toMatchObject(cancelled);
      expect(docker.commands.filter((ran) => !ran.startsWith('pull'))).toEqual([]);
    });

    it('accepts no cancel from the moment the containers are touched', async () => {
      let phaseWhenTouched: string | undefined;
      const { composeApp } = docker;
      docker.composeApp = vi.fn(async (urn: AppUrn, ran: string, signal?: AbortSignal) => {
        if (!ran.startsWith('pull')) {
          phaseWhenTouched ??= phases.at(-1);
        }
        return composeApp(urn, ran, signal);
      });

      await command.execute(URN, {}, ctx);

      expect(phaseWhenTouched).toBe('committed');
    });
  });

  // A redelivered command has no context; see `AppLifecycleService.invokeCommand`.
  it('does the same without a context to cancel it with', async () => {
    docker.refuseAll(noNetwork);

    expect(await command.execute(URN, {})).toMatchObject({ success: true, warningCode: 'APP_STARTED_WITHOUT_IMAGE_CHECK' });
    // The page would offer a Cancel that finds nothing to cancel.
    expect(sse.emit).not.toHaveBeenCalled();
  });

  describe('changes nothing', () => {
    const up = 'up --detach --force-recreate --remove-orphans';
    const before = kind === 'restart' ? ['down --remove-orphans', up] : [up];

    it('for an app without force_pull', async () => {
      files.getInstalledAppInfo.mockResolvedValue({ id: 'nitter', force_pull: false } as never);

      const result = await command.execute(URN, {}, ctx);

      expect(result.success).toBe(true);
      expect(docker.commands).toEqual(before);
      expect(phases).toEqual([]);
      expect(sse.emit).not.toHaveBeenCalled();
    });

    it('for a start or restart by the Hub that skips the download', async () => {
      docker.refuseAll(noNetwork);

      const result = await command.execute(URN, { skipPull: true }, ctx);

      expect(result.success).toBe(true);
      expect(result.warningCode).toBeUndefined();
      expect(docker.commands).toEqual(before);
      expect(phases).toEqual([]);
    });
  });

  // Compose can't read the app's file without its app.env. A restart otherwise writes it only after `down`.
  it('writes a missing app.env before it asks for the images', async () => {
    files.getAppEnv.mockResolvedValue({ content: '', path: '/data/app.env' });
    let commandsBefore: string[] | undefined;
    appHelpers.generateEnvFile.mockImplementation(async () => {
      commandsBefore ??= [...docker.commands];
    });

    const result = await command.execute(URN, {}, ctx);

    expect(result.success).toBe(true);
    expect(commandsBefore).toEqual([]);
  });

  // The Hub tells from app.env whether a running app still has old settings (`InferenceEnvStalenessService`).
  it.runIf(kind === 'restart')('leaves app.env as it was when it refuses', async () => {
    docker.here.delete(REDIS);
    docker.refuseAll(noNetwork);

    await command.execute(URN, {}, ctx);

    expect(appHelpers.generateEnvFile).not.toHaveBeenCalled();
  });
});
