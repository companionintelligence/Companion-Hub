import { execFileSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import type { ModuleRef } from '@nestjs/core';
import Dockerode from 'dockerode';
import { mock } from 'vitest-mock-extended';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ConfigurationService } from '@/core/config/configuration.service';
import { LoggerService } from '@/core/logger/logger.service';
import { MarketplaceWhoIsService } from '@/core/portal/marketplace-whois.service';
import { RegistrationService } from '@/modules/registration/registration.service';
import { KeptAppDataService } from '@/modules/app-lifecycle/kept-app-data.service';
import { ReposHelpers } from '@/modules/app-stores/repos.helpers';
import { AppsRepository } from '@/modules/apps/apps.repository';
import { AppHelpers } from '@/modules/apps/app.helpers';
import { DockerReadFacade } from '@/modules/docker/docker-read.facade';
import { AppVolumeArchiveService } from '@/modules/docker/app-volume-archive.service';
import { EnvUtils } from '@/modules/env/env.utils';
import { MarketplaceService } from '@/modules/marketplace/marketplace.service';
import { SubnetManagerService } from '@/modules/network/subnet-manager.service';
import { ResourceAllocatorService } from '@/modules/system/resource-allocator.service';
import type { AppEventFormInput } from '@/modules/queue/entities/app-events';
import type { AppUrn } from '@ci-hub/common/types';

// Real files: the bug is what lands on disk, and in which order.
vi.unmock('node:fs');
vi.unmock('fs');

// The filesystem regressions use an empty compose. The connected Compose lane uses the real builder.
vi.mock('@/modules/docker/builders/compose.builder', async (importOriginal) => {
  if (process.env.HUB_CRITICAL_COMPOSE === '1') return importOriginal();
  return {
    DockerComposeBuilder: class {
      async getDockerCompose() {
        return 'services: {}\n';
      }
    },
  };
});

const fs = (await import('node:fs')).default;
const { FilesystemService } = await import('@/core/filesystem/filesystem.service');
const { AppFilesManager } = await import('@/modules/apps/app-files-manager');
const { AppStoreFilesManager } = await import('@/modules/app-stores/app-store-files-manager');
const { InstallAppCommand } = await import('../install-app-command');
const { GenerateAppEnvCommand } = await import('../generate-env-command');
const { StopAppCommand } = await import('../stop-app-command');
const { UpdateAppCommand } = await import('../update-app-command');
const { ResetAppCommand } = await import('../reset-app-command');
const { prepareAppComposeDir } = await import('../compose-preparation');
const { DockerService } = await import('@/modules/docker/docker.service');

/*
 * A store app that ships `data/config.yml` and mounts `${APP_DATA_DIR}/data/config.yml` (blocky,
 * caddy's Caddyfile, mosquitto's dynsec-setup.sh). Install prepares the compose folder before it
 * copies the store's data folder. If that early prepare made the volume folders, `data/config.yml`
 * became a directory, and copyDataDir, which skips an app whose `data/` exists, copied nothing:
 * not the file, not the templates rendered with the app's secrets (#2198).
 */
describe.skipIf(process.platform === 'win32')('InstallAppCommand on a store app that ships a data folder', () => {
  const appUrn = 'blocky:ci' as AppUrn;
  let scratch: string;
  let appDataDir: string;
  let installed: string;
  let moduleRef: ModuleRef;
  let services: Map<unknown, unknown>;

  beforeEach(async () => {
    scratch = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'install-store-data-dir-'));
    const dataDir = path.join(scratch, 'data');
    const appDataRoot = path.join(scratch, 'app-data');
    appDataDir = path.join(appDataRoot, 'ci', 'blocky');

    const compose = {
      schemaVersion: 2,
      services: [
        {
          name: 'blocky',
          image: 'spx01/blocky:v0.24',
          isMain: true,
          internalPort: 4000,
          volumes: [
            { hostPath: '${APP_DATA_DIR}/data/config.yml', containerPath: '/app/config.yml', readOnly: true },
            { hostPath: '${APP_DATA_DIR}/data/logs', containerPath: '/logs' },
          ],
        },
      ],
    };

    // What copyAppFromRepoToInstalled leaves: the store's definition, with its data folder.
    installed = path.join(dataDir, 'apps', 'ci', 'blocky');
    await fs.promises.mkdir(path.join(installed, 'data'), { recursive: true });
    await fs.promises.writeFile(path.join(installed, 'docker-compose.json'), JSON.stringify(compose));
    await fs.promises.writeFile(path.join(installed, 'data', 'config.yml'), 'upstreams:\n  groups:\n    default: [1.1.1.1]\n');
    await fs.promises.writeFile(path.join(installed, 'data', 'secrets.env.template'), 'API_KEY={{BLOCKY_API_KEY}}\n');

    const logger = mock<LoggerService>();
    const configuration = mock<ConfigurationService>();
    const directories = { dataDir, appDataDir: appDataRoot };
    configuration.getConfig.mockReturnValue({
      directories,
      rootFolderHost: scratch,
      domain: 'hub.example',
      localDomain: 'hub.lan',
      userSettings: {},
    } as never);
    configuration.get.mockImplementation(((key: string) => {
      if (key === 'architecture') return 'amd64';
      if (key === 'directories') return directories;
      return undefined;
    }) as never);

    const filesystem = new FilesystemService(logger);
    const appFilesManager = new AppFilesManager(configuration, filesystem, logger);
    // The real copy, as the store does it.
    const storeFiles = new AppStoreFilesManager(configuration, filesystem, logger, { slug: 'ci' } as never);

    services = new Map<unknown, unknown>([
      [AppFilesManager, appFilesManager],
      [LoggerService, logger],
      [ConfigurationService, configuration],
      [EnvUtils, new EnvUtils()],
      [
        AppHelpers,
        {
          generateEnvFile: vi.fn(async () => {
            await fs.promises.mkdir(appDataDir, { recursive: true });
            await fs.promises.writeFile(path.join(appDataDir, 'app.env'), `APP_DATA_DIR=${appDataDir}\nBLOCKY_API_KEY=s3cret\n`);
            return [];
          }),
        },
      ],
      [
        MarketplaceService,
        {
          getDockerComposeJson: vi.fn().mockResolvedValue({ content: compose }),
          copyAppFromRepoToInstalled: vi.fn(),
          copyDataDir: (urn: AppUrn, envMap: Map<string, string>) => storeFiles.copyDataDir(urn, envMap),
          getAppInfoFromAppStoreOrInstalled: vi.fn().mockResolvedValue(null),
          listedAppUrns: vi.fn().mockResolvedValue([]),
        },
      ],
      [KeptAppDataService, { claimForInstall: vi.fn().mockResolvedValue([]) }],
      [AppVolumeArchiveService, { hasProjectVolumes: vi.fn().mockResolvedValue(false) }],
      [DockerService, { composeApp: vi.fn().mockResolvedValue(undefined) }],
      [SubnetManagerService, { allocateSubnet: vi.fn().mockResolvedValue('10.128.7.0/24') }],
      [ResourceAllocatorService, { getEffectiveAppDefaults: vi.fn().mockResolvedValue({}) }],
      [
        AppsRepository,
        {
          getApps: vi.fn().mockResolvedValue([]),
          getAppCustomDomain: vi.fn().mockResolvedValue(null),
          getAppByUrn: vi.fn().mockResolvedValue(null),
        },
      ],
    ]);
    // Anything else install looks up (ports, SSE, entitlements, the plan recheck) is optional to it.
    moduleRef = { get: (token: unknown) => services.get(token) } as unknown as ModuleRef;
  });

  afterEach(async () => {
    await fs.promises.rm(scratch, { recursive: true, force: true });
  });

  it('copies the file a volume mounts, and does not make a folder in its place', async () => {
    const docker = { pruneContainers: vi.fn().mockResolvedValue({ ContainersDeleted: [], SpaceReclaimed: 0 }) } as unknown as Dockerode;
    const command = new InstallAppCommand(moduleRef, docker);

    const result = await command.execute(appUrn, { openPort: true, exposureMode: 'local', skipRun: true } as unknown as AppEventFormInput);

    expect(result.success).toBe(true);
    const mounted = path.join(appDataDir, 'data', 'config.yml');
    const stat = await fs.promises.lstat(mounted);
    expect(stat.isDirectory()).toBe(false);
    expect(stat.isFile()).toBe(true);
    expect(await fs.promises.readFile(mounted, 'utf8')).toContain('upstreams:');
    // The template is rendered with the app's secrets (the writer ends the file with its own newline).
    expect((await fs.promises.readFile(path.join(appDataDir, 'data', 'secrets.env'), 'utf8')).trim()).toBe('API_KEY=s3cret');
  });

  it('renders a template with the secret the app gets, not with its quoted text in app.env', async () => {
    services.set(AppHelpers, {
      generateEnvFile: async () => {
        await fs.promises.mkdir(appDataDir, { recursive: true });
        await fs.promises.writeFile(path.join(appDataDir, 'app.env'), `APP_DATA_DIR=${appDataDir}\nBLOCKY_API_KEY='s3$cret #1'\n`);
      },
    });
    const docker = { pruneContainers: vi.fn().mockResolvedValue({ ContainersDeleted: [], SpaceReclaimed: 0 }) } as unknown as Dockerode;

    const form = { openPort: true, exposureMode: 'local', skipRun: true } as unknown as AppEventFormInput;
    const result = await new InstallAppCommand(moduleRef, docker).execute(appUrn, form);

    expect(result.success).toBe(true);
    expect((await fs.promises.readFile(path.join(appDataDir, 'data', 'secrets.env'), 'utf8')).trim()).toBe('API_KEY=s3$cret #1');
  });

  it('installs, rejects a running bad update and restores the previous app and user data', async () => {
    const useDocker = process.env.HUB_CRITICAL_DOCKER === '1';
    if (useDocker && process.env.CI !== 'true') throw new Error('The Docker fixture requires an isolated CI runner');
    const connectedPortal = process.env.HUB_CRITICAL_PORTAL_URL;
    const publisher = process.env.HUB_CRITICAL_PUBLISH_SCRIPT;
    const fullCompose = process.env.HUB_CRITICAL_COMPOSE === '1';
    const containerSocket = process.env.HUB_CRITICAL_CONTAINER_SOCKET;
    if (
      fullCompose &&
      (!useDocker || !connectedPortal || !containerSocket || process.env.DOCKER_CONTEXT || process.env.DOCKER_HOST !== `unix://${containerSocket}`)
    ) {
      throw new Error('Full Compose requires the connected fixture and an explicit isolated container socket');
    }
    if (connectedPortal && (!publisher || !/^http:\/\/127\.0\.0\.1:\d+$/u.test(connectedPortal)))
      throw new Error('Connected fixture requires a loopback Portal and Marketplace publisher');
    const containerCli = process.env.HUB_CRITICAL_CONTAINER_CLI || 'docker';
    const image = connectedPortal ? 'docker.io/library/busybox:1.36.1' : 'busybox:1.36.1';
    const name = `hub-critical-install-${process.pid}`;
    const appData = path.join(appDataDir, 'data', 'config.yml');
    const repo = path.join(scratch, 'candidate');
    const config = {
      id: 'blocky',
      name: 'Critical install fixture',
      available: true,
      short_desc: 'CI fixture',
      author: 'Companion Intelligence',
      source: 'https://github.com/companionintelligence/Companion-Hub',
      version: '1.0.0',
    };
    // The test uses an isolated synthetic listing rather than the real Marketplace catalog.
    const compose = JSON.parse(await fs.promises.readFile(path.join(installed, 'docker-compose.json'), 'utf8'));
    compose.services[0].image = image;
    await fs.promises.writeFile(path.join(installed, 'docker-compose.json'), JSON.stringify(compose));
    await fs.promises.writeFile(path.join(installed, 'config.json'), JSON.stringify(config));
    await fs.promises.cp(installed, repo, { recursive: true });
    const marketplace = services.get(MarketplaceService) as {
      getDockerComposeJson: ReturnType<typeof vi.fn>;
      copyAppFromRepoToInstalled: ReturnType<typeof vi.fn>;
    };
    marketplace.getDockerComposeJson.mockResolvedValue({ content: compose });
    marketplace.copyAppFromRepoToInstalled.mockImplementation(async () => {
      await fs.promises.cp(repo, installed, { recursive: true });
    });

    const logger = services.get(LoggerService) as LoggerService;
    const configuration = services.get(ConfigurationService) as ConfigurationService;
    const files = services.get(AppFilesManager) as InstanceType<typeof AppFilesManager>;
    const filesystem = new FilesystemService(logger);
    const storeFiles = new AppStoreFilesManager(configuration, filesystem, logger, { slug: 'ci' } as never);
    const registration = mock<RegistrationService>();
    registration.getDeviceId.mockResolvedValue('connected-ci-device');
    const whois = mock<MarketplaceWhoIsService>();
    configuration.getConfig.mockReturnValue({ ...configuration.getConfig(), ciHubApiKey: 'connected-ci-device-key' } as never);
    const downloader = new ReposHelpers(logger, configuration, filesystem, registration, whois);
    const connectedCatalog = path.join(scratch, 'catalog');
    const publishAndDownload = async (version: string, invalid = false) => {
      if (!publisher || !connectedPortal) throw new Error('Missing connected fixture inputs');
      const listing = path.join(connectedCatalog, 'apps', 'blocky');
      await fs.promises.mkdir(path.join(listing, 'data'), { recursive: true });
      const manifest = {
        ...compose,
        services: [
          {
            ...compose.services[0],
            command: ['sh', '-c', version === '2.0.0' ? 'printf migrated > /payload/config.yml; exit 42' : 'exec sleep 300'],
            restart: 'no',
            networkMode: 'none',
            volumes: [{ hostPath: '${APP_DATA_DIR}/data', containerPath: '/payload' }],
            ...(invalid ? { privileged: true } : {}),
          },
        ],
      };
      await fs.promises.writeFile(path.join(listing, 'config.json'), JSON.stringify({ ...config, version }));
      await fs.promises.writeFile(path.join(listing, 'docker-compose.json'), JSON.stringify(manifest));
      await fs.promises.writeFile(path.join(listing, 'data', 'config.yml'), 'seeded by Marketplace');
      // The publisher signs for a store that lists its keys. This one lists none: only the real Marketplace deploy holds
      // the private halves, and the Hub checks signatures only for the real stores' addresses, not a loopback Portal.
      const signingKeys = { dev: { ed25519: [], 'slh-dsa-sha2-128s': [] } };
      await fs.promises.writeFile(path.join(connectedCatalog, 'catalog-signing-keys.json'), JSON.stringify(signingKeys));
      const list = path.join(connectedCatalog, 'slugs.txt');
      await fs.promises.writeFile(list, 'blocky\n');
      const run = () =>
        execFileSync(process.execPath, [publisher, list], {
          cwd: connectedCatalog,
          env: {
            ...process.env,
            TARGET_ENV: 'dev',
            PORTAL_API_URL: connectedPortal,
            STORE_ADMIN_API_KEY: 'connected-ci-admin-key',
            ORGANIZATION_SLUG: 'companion-intelligence',
          },
          encoding: 'utf8',
          timeout: 30_000,
        });
      if (invalid) expect(run).toThrow(/sync failed HTTP 400/);
      else expect(run()).toContain('reconcile removed');
      expect(await downloader.downloadAppFiles(`${connectedPortal}/api`, 'ci', 'blocky')).toMatchObject({ success: true });
      if (!invalid) expect((await storeFiles.getAppInfoFromAppStoreLite(appUrn))?.version).toBe(version);
    };
    if (connectedPortal) {
      marketplace.getDockerComposeJson.mockImplementation(() => storeFiles.getDockerComposeJson(appUrn));
      marketplace.copyAppFromRepoToInstalled.mockImplementation(() => storeFiles.copyAppFromRepoToInstalled(appUrn));
      await publishAndDownload('1.0.0');
    }
    const docker = useDocker ? new Dockerode({ socketPath: containerSocket || '/var/run/docker.sock' }) : mock<Dockerode>();
    if (!useDocker) {
      const stub = docker as ReturnType<typeof mock<Dockerode>>;
      stub.listContainers.mockResolvedValue([]);
      stub.listVolumes.mockResolvedValue({ Volumes: [], Warnings: [] });
      stub.pruneContainers.mockResolvedValue({ ContainersDeleted: [], SpaceReclaimed: 0 });
    }
    const snapshots = new DockerService(
      logger,
      configuration,
      files,
      new FilesystemService(logger),
      services.get(AppsRepository) as AppsRepository,
      docker,
      new DockerReadFacade(logger, docker),
    );
    const runtime = mock<InstanceType<typeof DockerService>>();
    runtime.createPreUpdateVolumeSnapshot.mockImplementation(snapshots.createPreUpdateVolumeSnapshot.bind(snapshots));
    runtime.pullImages.mockResolvedValue(undefined as never);
    runtime.imageIdLocally.mockResolvedValue(null);
    runtime.waitForManagedAppContainersReady.mockResolvedValue({ ok: true, message: 'fixture ready' });
    let healthy = false;
    let candidateStarted = false;
    const projectContainers = () => docker.listContainers({ all: true, filters: { label: ['com.docker.compose.project=blocky_ci'] } });
    const removeContainer = () => {
      if (useDocker) {
        const id = execFileSync(containerCli, ['ps', '-aq', '--filter', `name=^/${name}$`], { encoding: 'utf8' }).trim();
        if (id) execFileSync(containerCli, ['rm', '-f', ...(containerCli === 'podman' ? ['-t', '0'] : []), id]);
      }
    };
    runtime.composeApp.mockImplementation(async (_urn, command) => {
      if (command.startsWith('down')) {
        removeContainer();
        healthy = false;
      }
      if (command.startsWith('up')) {
        const current = JSON.parse(await fs.promises.readFile(path.join(installed, 'config.json'), 'utf8'));
        const bad = current.version === '2.0.0';
        const installedCompose = JSON.parse(await fs.promises.readFile(path.join(installed, 'docker-compose.json'), 'utf8'));
        const service = installedCompose.services[0];
        if (useDocker) {
          // The fixture runs non-root, with no ports, network or host mounts except its scratch data.
          execFileSync(containerCli, [
            'run',
            '-d',
            '--pull=never',
            '--name',
            name,
            '--label',
            'com.docker.compose.project=blocky_ci',
            '--network',
            'none',
            ...(containerCli === 'podman' ? ['--userns=keep-id'] : []),
            '--user',
            `${process.getuid?.()}:${process.getgid?.()}`,
            '-v',
            `${path.join(appDataDir, 'data')}:/payload`,
            service.image,
            ...(connectedPortal ? service.command : ['sh', '-c', bad ? 'printf migrated > /payload/config.yml; exit 42' : 'sleep 300']),
          ]);
          if (bad) expect(execFileSync(containerCli, ['wait', name], { encoding: 'utf8' }).trim()).toBe('42');
        } else if (bad) {
          await fs.promises.writeFile(appData, 'migrated');
        }
        if (bad) {
          candidateStarted = true;
          expect(await fs.promises.readFile(appData, 'utf8')).toBe('migrated');
        }
        healthy = !bad;
      }
      return undefined as never;
    });
    runtime.verifyContainerHealthProbe.mockImplementation(async (urn, options) =>
      useDocker
        ? snapshots.verifyContainerHealthProbe(urn, options)
        : { ok: healthy, healthy, containers: [], message: healthy ? 'running' : 'fixture exited' },
    );
    if (fullCompose) {
      const probe = snapshots.verifyContainerHealthProbe.bind(snapshots);
      vi.spyOn(snapshots, 'verifyContainerHealthProbe').mockImplementation(async (urn, options) => {
        if ((await files.getInstalledAppInfo(urn))?.version === '2.0.0') {
          const containers = await projectContainers();
          expect(containers).toHaveLength(1);
          const exited = await docker.getContainer(containers[0].Id).wait({ condition: 'not-running' });
          expect(exited.StatusCode).toBe(42);
          expect(await fs.promises.readFile(appData, 'utf8')).toBe('migrated');
          candidateStarted = true;
        }
        return probe(urn, options);
      });
    }
    services.set(DockerService, fullCompose ? snapshots : runtime);
    services.set(FilesystemService, filesystem);
    const form = { openPort: !fullCompose, exposureMode: 'local' } as unknown as AppEventFormInput;
    let failure: { error: unknown } | undefined;
    try {
      const first = await new InstallAppCommand(moduleRef, docker).execute(appUrn, form);
      expect(first, first.message).toMatchObject({ success: true });
      if (!fullCompose) expect(healthy).toBe(true);
      const previousYaml = fullCompose ? (await files.getDockerComposeYaml(appUrn)).content : null;
      if (fullCompose) {
        expect(previousYaml).toContain('exec sleep 300');
        expect(previousYaml).toContain('network_mode: none');
      }
      if (useDocker) expect((await snapshots.verifyContainerHealthProbe(appUrn)).healthy).toBe(true);
      if (connectedPortal) expect(await fs.promises.readFile(appData, 'utf8')).toBe('seeded by Marketplace');
      await fs.promises.writeFile(appData, 'user data before update');
      if (connectedPortal) {
        const previousCompose = (await storeFiles.getDockerComposeJson(appUrn)).content;
        await publishAndDownload('9.0.0', true);
        expect((await storeFiles.getAppInfoFromAppStoreLite(appUrn))?.version).toBe('1.0.0');
        expect((await storeFiles.getDockerComposeJson(appUrn)).content).toEqual(previousCompose);
        await publishAndDownload('2.0.0');
      } else {
        await fs.promises.writeFile(path.join(repo, 'config.json'), JSON.stringify({ ...config, version: '2.0.0' }));
      }
      const update = new UpdateAppCommand(moduleRef, docker, false, true);
      const failed = await update.execute(appUrn, form);
      expect(candidateStarted, failed.message).toBe(true);
      expect(failed, failed.message).toMatchObject({ success: false, rolledBack: true });
      expect(failed.message).toContain('health probe');
      expect((await files.getInstalledAppInfo(appUrn))?.version).toBe('1.0.0');
      expect(await fs.promises.readFile(appData, 'utf8')).toBe('user data before update');
      if (!fullCompose) expect(healthy).toBe(true);
      if (useDocker) expect((await snapshots.verifyContainerHealthProbe(appUrn)).healthy).toBe(true);
      if (fullCompose) {
        expect((await files.getDockerComposeYaml(appUrn)).content).toBe(previousYaml);
        const containers = await projectContainers();
        expect(containers).toHaveLength(1);
        const restored = await docker.getContainer(containers[0].Id).inspect();
        expect(restored.Config.Cmd).toEqual(['sh', '-c', 'exec sleep 300']);
        expect(restored.HostConfig.NetworkMode).toBe('none');
      }
      await update.afterReply();
    } catch (error) {
      failure = { error };
    }

    try {
      if (fullCompose) {
        // Clean only the fixture's project, even if install stopped before writing Compose YAML.
        const composeFile = await files.getDockerComposeYaml(appUrn);
        if (composeFile.content && composeFile.path.endsWith('.yml')) {
          await snapshots.composeApp(appUrn, 'down --volumes --remove-orphans');
        } else {
          for (const container of await projectContainers()) await docker.getContainer(container.Id).remove({ force: true });
        }
        expect(await projectContainers()).toHaveLength(0);
      } else {
        removeContainer();
      }
    } catch (error) {
      if (!failure) throw error;
      console.error('Could not clean up the critical install fixture', error);
    }
    if (failure) throw failure.error;
    if (connectedPortal) console.info(`CONNECTED_INSTALL_OK ${fullCompose ? 'compose' : useDocker ? 'container' : 'simulated'}`);
  }, 180_000);

  // A failed install leaves the app's files behind with its data folder not yet copied. The Settings
  // save, memory-connect and a stop can then run generate-env or stop before any retry copies the data.
  it('generate-env before the copy makes no volume folder, so the copy still lands', async () => {
    const docker = { pruneContainers: vi.fn().mockResolvedValue({ ContainersDeleted: [], SpaceReclaimed: 0 }) } as unknown as Dockerode;
    const form = { openPort: true, exposureMode: 'local', skipRun: true } as unknown as AppEventFormInput;

    const env = await new GenerateAppEnvCommand(moduleRef, docker).execute(appUrn, form);
    expect(env.success).toBe(true);
    await expect(fs.promises.lstat(path.join(appDataDir, 'data'))).rejects.toThrow();

    const result = await new InstallAppCommand(moduleRef, docker).execute(appUrn, form);
    expect(result.success).toBe(true);
    expect((await fs.promises.lstat(path.join(appDataDir, 'data', 'config.yml'))).isFile()).toBe(true);
    expect((await fs.promises.readFile(path.join(appDataDir, 'data', 'secrets.env'), 'utf8')).trim()).toBe('API_KEY=s3cret');
  });

  it('stop before the copy makes no volume folder', async () => {
    const docker = { pruneContainers: vi.fn().mockResolvedValue({ ContainersDeleted: [], SpaceReclaimed: 0 }) } as unknown as Dockerode;
    const form = { openPort: true, exposureMode: 'local', skipRun: true } as unknown as AppEventFormInput;
    // Stop returns early when there is no installed config. A minimal one gets it past that check; the
    // app is not a port-expose app, so stop goes on to prepare the compose folder.
    const config = vi.spyOn(AppFilesManager.prototype, 'getInstalledAppInfo').mockResolvedValueOnce({ urn: appUrn } as never);

    const stopped = await new StopAppCommand(moduleRef, docker).execute(appUrn, form);
    config.mockRestore();
    expect(stopped.success).toBe(true);
    await expect(fs.promises.lstat(path.join(appDataDir, 'data'))).rejects.toThrow();
  });

  // dispatchUpdate has no status gate: "Update all", the API and MCP can update an app whose install
  // failed before the copy. It was not running, so the factory builds the command with wasRunning false.
  it('an update of an install_failed app makes no volume folder, so the retried install still copies the data', async () => {
    const docker = { pruneContainers: vi.fn().mockResolvedValue({ ContainersDeleted: [], SpaceReclaimed: 0 }) } as unknown as Dockerode;
    const form = { openPort: true, exposureMode: 'local', skipRun: true } as unknown as AppEventFormInput;

    // The update replaces the installed files with the store's: keep a copy to put back as the repo would.
    const repo = path.join(scratch, 'repo-blocky');
    await fs.promises.cp(installed, repo, { recursive: true });
    const marketplace = services.get(MarketplaceService) as { copyAppFromRepoToInstalled: ReturnType<typeof vi.fn> };
    marketplace.copyAppFromRepoToInstalled.mockImplementation(async () => {
      await fs.promises.cp(repo, installed, { recursive: true });
    });
    services.set(DockerService, {
      composeApp: vi.fn().mockResolvedValue(undefined),
      pullImages: vi.fn().mockResolvedValue(undefined),
      imageIdLocally: vi.fn().mockResolvedValue(null),
      createPreUpdateVolumeSnapshot: vi.fn().mockResolvedValue({ success: true }),
    });
    // What install_failed leaves: the app's own files (app.env), the store's data folder not yet copied.
    await (services.get(AppHelpers) as { generateEnvFile: () => Promise<void> }).generateEnvFile();

    // performBackup false: an app that never ran has nothing to back up, and backup does not prepare the folder.
    const updated = await new UpdateAppCommand(moduleRef, docker, false, false).execute(appUrn, form);
    expect(updated.success).toBe(true);
    await expect(fs.promises.lstat(path.join(appDataDir, 'data'))).rejects.toThrow();

    const result = await new InstallAppCommand(moduleRef, docker).execute(appUrn, form);
    expect(result.success).toBe(true);
    const mounted = path.join(appDataDir, 'data', 'config.yml');
    expect((await fs.promises.lstat(mounted)).isFile()).toBe(true);
    expect(await fs.promises.readFile(mounted, 'utf8')).toContain('upstreams:');
    expect((await fs.promises.readFile(path.join(appDataDir, 'data', 'secrets.env'), 'utf8')).trim()).toBe('API_KEY=s3cret');
  }, 15_000); // copies a store folder through the real filesystem; a loaded runner can pass the 5 s default

  // Every prepare that does not say otherwise: start, restart, reset, network recovery. dispatchStart,
  // dispatchRestart and reset have no status gate, so they reach an app whose install failed before
  // the copy, and a start that then fails on its pull used to leave Docker nothing to create.
  describe('prepareAppComposeDir with the default options', () => {
    const docker = () => ({ pruneContainers: vi.fn().mockResolvedValue({ ContainersDeleted: [], SpaceReclaimed: 0 }) }) as unknown as Dockerode;
    const form = { openPort: true, exposureMode: 'local' } as unknown as AppEventFormInput;

    it('makes no volume folder while the store data copy is pending', async () => {
      await fs.promises.mkdir(appDataDir, { recursive: true });

      await prepareAppComposeDir(moduleRef, docker(), appUrn, form);

      await expect(fs.promises.lstat(path.join(appDataDir, 'data'))).rejects.toThrow();
      await expect(fs.promises.lstat(path.join(appDataDir, 'data', 'config.yml'))).rejects.toThrow();
    });

    it('makes them once the copy is done, and leaves the mounted file a file', async () => {
      await fs.promises.mkdir(path.join(appDataDir, 'data'), { recursive: true });
      await fs.promises.writeFile(path.join(appDataDir, 'data', 'config.yml'), 'upstreams: {}\n');

      await prepareAppComposeDir(moduleRef, docker(), appUrn, form);

      expect((await fs.promises.stat(path.join(appDataDir, 'data', 'logs'))).isDirectory()).toBe(true);
      expect((await fs.promises.lstat(path.join(appDataDir, 'data', 'config.yml'))).isFile()).toBe(true);
      expect(await fs.promises.readFile(path.join(appDataDir, 'data', 'config.yml'), 'utf8')).toBe('upstreams: {}\n');
    });
  });

  it('a reset of an install_failed app whose down fails leaves no volume folder', async () => {
    const docker = { pruneContainers: vi.fn().mockResolvedValue({ ContainersDeleted: [], SpaceReclaimed: 0 }) } as unknown as Dockerode;
    const form = { openPort: true, exposureMode: 'local' } as unknown as AppEventFormInput;
    services.set(DockerService, { composeApp: vi.fn().mockRejectedValue(new Error('Cannot connect to the Docker daemon')) });
    await fs.promises.mkdir(appDataDir, { recursive: true });

    const reset = await new ResetAppCommand(moduleRef, docker).execute(appUrn, form);

    expect(reset.success).toBe(false);
    await expect(fs.promises.lstat(path.join(appDataDir, 'data'))).rejects.toThrow();
  });
});
