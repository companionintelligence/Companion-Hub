import { Test, TestingModule } from '@nestjs/testing';
import { AppCommandDeadline } from '@/common/helpers/app-command-deadline';
import { ComposeCliUnavailableError, DockerService } from '../docker.service';
import { APP_CAME_UP_TIMING } from '../managed-app-containers';
import { DockerReadFacade } from '../docker-read.facade';
import { LoggerService } from '@/core/logger/logger.service';
import { ConfigurationService } from '@/core/config/configuration.service';
import { FilesystemService } from '@/core/filesystem/filesystem.service';
import { AppFilesManager } from '../../apps/app-files-manager';
import { AppsRepository } from '../../apps/apps.repository';
import { DOCKERODE } from '../constants';
import { getAppDataHostPath } from '@/common/helpers/app-data-path.helper';
import { mock, MockProxy } from 'vitest-mock-extended';
import * as child_process from 'node:child_process';
import { vi, describe, it, expect, beforeEach, afterEach } from 'vitest';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type Dockerode from 'dockerode';
import type { FsMock } from '@/tests/__mocks__/fs';

// The Hub compose args are built with path.join (platform-aware: `\` on Windows), so
// derive the expected paths the same way to keep these assertions correct on Windows.
const HUB_ENV_FILE = path.join('/data', '.env');
const HUB_COMPOSE_FILE = path.join('/data', 'docker-compose.yml');

const createMockSpawnProcess = () => {
  const process = new EventEmitter() as any;
  process.stdout = new EventEmitter();
  process.stderr = new EventEmitter();
  process.kill = vi.fn();
  return process;
};

const createComposeProbeProcess = (exitCode: number) => {
  const process = createMockSpawnProcess();
  process.on = vi.fn().mockImplementation((event, handler) => {
    if (event === 'close') {
      queueMicrotask(() => handler(exitCode));
    }
    return process;
  });
  return process;
};

// Mock child_process.spawn
vi.mock('node:child_process', () => ({
  spawn: vi.fn(),
}));

describe('DockerService', () => {
  let service: DockerService;
  let dockerReadFacade: DockerReadFacade;
  let loggerService: MockProxy<LoggerService>;
  let configService: MockProxy<ConfigurationService>;
  let filesystemService: MockProxy<FilesystemService>;
  let appFilesManager: MockProxy<AppFilesManager>;
  let appsRepository: MockProxy<AppsRepository>;
  let dockerode: MockProxy<Dockerode>;

  beforeEach(async () => {
    loggerService = mock<LoggerService>();
    configService = mock<ConfigurationService>();
    filesystemService = mock<FilesystemService>();
    appFilesManager = mock<AppFilesManager>();
    appsRepository = mock<AppsRepository>();
    dockerode = mock<Dockerode>();

    configService.get.mockImplementation((key) => {
      if (key === 'directories') {
        return {
          dataDir: '/data',
          appsDir: '/data/apps',
        } as any;
      }

      if (key === 'envFilePath') {
        return '/data/.env' as any;
      }

      return null as any;
    });

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        DockerReadFacade,
        DockerService,
        { provide: LoggerService, useValue: loggerService },
        { provide: ConfigurationService, useValue: configService },
        { provide: FilesystemService, useValue: filesystemService },
        { provide: AppFilesManager, useValue: appFilesManager },
        { provide: AppsRepository, useValue: appsRepository },
        { provide: DOCKERODE, useValue: dockerode },
      ],
    }).compile();

    service = module.get<DockerService>(DockerService);
    // The bind-mount check before a start runs `docker compose config`, its own spawn; these tests count
    // the spawns of the command itself. The check has its own tests (docker.service.bind-mounts.test.ts).
    vi.spyOn(service, 'readAppBindMounts').mockResolvedValue([]);
    dockerReadFacade = module.get(DockerReadFacade);
  });

  afterEach(() => {
    delete process.env.CI_HUB_COMPOSE_PROJECT_NAME;
    delete process.env.ENV_FILE;
    delete process.env.UNRELATED_VAR;
    // Reset spawn's implementation (not just call history) so a persistent
    // mockImplementation from one test cannot leak into the next.
    (child_process.spawn as any).mockReset();
    vi.clearAllMocks();
  });

  describe('diagnoseAppContainers', () => {
    it('does not count a clean one-shot exit as an unhealthy container', async () => {
      (dockerReadFacade.diagnoseAppContainers as unknown as { mockRestore?: () => void }).mockRestore?.();
      const listing = createMockSpawnProcess();
      (child_process.spawn as any)
        .mockImplementationOnce(() => listing)
        .mockImplementationOnce(() => {
          const logs = createMockSpawnProcess();
          setImmediate(() => logs.emit('close', 0));
          return logs;
        });

      const diagnosis = dockerReadFacade.diagnoseAppContainers('ghost:ci-marketplace' as any);
      setImmediate(() => {
        listing.stdout.emit(
          'data',
          Buffer.from(
            'ghost_ci-marketplace-migrate-1|Exited (0) 2 seconds ago\nghost_ci-marketplace-app-1|Up 2 hours\nghost_ci-marketplace-setup-1|Exited (1) 5 minutes ago\n',
          ),
        );
        listing.emit('close', 0);
      });
      const result = await diagnosis;

      expect(result.unhealthy.map((container) => container.name)).toEqual(['ghost_ci-marketplace-setup-1']);
      expect(result.healthy).toEqual(['ghost_ci-marketplace-migrate-1', 'ghost_ci-marketplace-app-1']);
    });
  });

  describe('getBaseComposeArgsApp', () => {
    it('should generate basic compose arguments', async () => {
      const appUrn = 'test-app' as any;

      appFilesManager.getAppEnv.mockResolvedValue({ path: '/apps/test-app/.env', content: 'FOO=BAR' });
      appFilesManager.getUserEnv.mockResolvedValue({ path: '/apps/test-app/user.env', content: null });
      appFilesManager.getDockerComposeYaml.mockResolvedValue({ path: '/apps/test-app/docker-compose.yml', content: 'services:' });
      appFilesManager.getUserComposeFile.mockResolvedValue({ path: '/apps/test-app/user-compose.yml', content: null });

      appsRepository.getAppByUrn.mockResolvedValue({
        id: 'test-app',
        name: 'Test App',
        userConfigEnabled: true,
      } as any);

      const result = await service.getBaseComposeArgsApp(appUrn);

      expect(result.args).toContain('--env-file');
      expect(result.args).toContain('/apps/test-app/.env');
      expect(result.args).toContain('--project-name');
      expect(result.args).toContain('test-app'); // Based on logic: appUrn.replace(':', '_') -> 'test-app' if no colon
      expect(result.args).toContain('-f');
      expect(result.args).toContain('/apps/test-app/docker-compose.yml');
      expect(result.isCustomConfig).toBe(false);
    });

    it('should include user config when enabled and present', async () => {
      const appUrn = 'test-app' as any;

      appFilesManager.getAppEnv.mockResolvedValue({ path: '/apps/test-app/.env', content: 'FOO=BAR' });
      appFilesManager.getUserEnv.mockResolvedValue({ path: '/apps/test-app/user.env', content: 'BAZ=QUX' });
      appFilesManager.getDockerComposeYaml.mockResolvedValue({ path: '/apps/test-app/docker-compose.yml', content: 'services:' });
      appFilesManager.getUserComposeFile.mockResolvedValue({ path: '/apps/test-app/user-compose.yml', content: 'services:' });

      appsRepository.getAppByUrn.mockResolvedValue({
        id: 'test-app',
        name: 'Test App',
        userConfigEnabled: true,
      } as any);

      const result = await service.getBaseComposeArgsApp(appUrn);

      // Should include user-env
      const userEnvIndex = result.args.indexOf('/apps/test-app/user.env');
      expect(userEnvIndex).toBeGreaterThan(-1);
      expect(result.args[userEnvIndex - 1]).toBe('--env-file');

      // Should include user-compose
      const userComposeIndex = result.args.indexOf('/apps/test-app/user-compose.yml');
      expect(userComposeIndex).toBeGreaterThan(-1);
      expect(result.args[userComposeIndex - 1]).toBe('--file');

      expect(result.isCustomConfig).toBe(true);
    });
  });

  describe('getLogsStream', () => {
    it('should tail and follow only the hub service logs with docker compose when the plugin probe succeeds', async () => {
      const probeProcess = createComposeProbeProcess(0);
      const mockSpawnProcess = createMockSpawnProcess();

      (child_process.spawn as any).mockImplementationOnce(() => probeProcess).mockImplementationOnce(() => mockSpawnProcess);

      const result = await service.getLogsStream(300);

      expect(child_process.spawn).toHaveBeenNthCalledWith(1, 'docker', ['compose', 'version'], { stdio: 'ignore' });
      expect(child_process.spawn).toHaveBeenNthCalledWith(
        2,
        'docker',
        ['compose', '--env-file', HUB_ENV_FILE, '--project-name', 'ci-hub', '-f', HUB_COMPOSE_FILE, 'logs', '--follow', '-n', '300', 'ci-hub'],
        { stdio: 'pipe' },
      );
      expect(result.on).toBeTypeOf('function');

      result.kill();
      expect(mockSpawnProcess.kill).toHaveBeenCalledWith('SIGINT');
    });

    it('should fall back to docker-compose for log streaming when the plugin probe fails', async () => {
      const probeProcess = createComposeProbeProcess(1);
      const fallbackProcess = createMockSpawnProcess();

      (child_process.spawn as any).mockImplementationOnce(() => probeProcess).mockImplementationOnce(() => fallbackProcess);

      const result = await service.getLogsStream(300);

      expect(child_process.spawn).toHaveBeenNthCalledWith(1, 'docker', ['compose', 'version'], { stdio: 'ignore' });
      expect(child_process.spawn).toHaveBeenNthCalledWith(
        2,
        'docker-compose',
        ['--env-file', HUB_ENV_FILE, '--project-name', 'ci-hub', '-f', HUB_COMPOSE_FILE, 'logs', '--follow', '-n', '300', 'ci-hub'],
        { stdio: 'pipe' },
      );
      expect(loggerService.warn).toHaveBeenCalledWith('docker compose plugin not available for logs, falling back to docker-compose binary');
      expect(result.on).toBeTypeOf('function');
      expect(result.kill).toBeTypeOf('function');
    });
  });

  describe('getLogsDownloadStream', () => {
    it('should spawn docker compose for full hub log downloads', async () => {
      const probeProcess = createComposeProbeProcess(0);
      const mockSpawnProcess = createMockSpawnProcess();

      (child_process.spawn as any).mockImplementationOnce(() => probeProcess).mockImplementationOnce(() => mockSpawnProcess);

      const result = await service.getLogsDownloadStream();

      expect(child_process.spawn).toHaveBeenNthCalledWith(1, 'docker', ['compose', 'version'], { stdio: 'ignore' });
      expect(child_process.spawn).toHaveBeenNthCalledWith(
        2,
        'docker',
        ['compose', '--env-file', HUB_ENV_FILE, '--project-name', 'ci-hub', '-f', HUB_COMPOSE_FILE, 'logs', '--no-color', 'ci-hub'],
        { stdio: 'pipe' },
      );
      expect(result.stdout).toBe(mockSpawnProcess.stdout);
      expect(result.stderr).toBe(mockSpawnProcess.stderr);

      result.kill();
      expect(mockSpawnProcess.kill).toHaveBeenCalledWith('SIGINT');
    });

    it('should fall back to docker-compose when docker compose exits non-zero during probing', async () => {
      const probeProcess = createComposeProbeProcess(1);
      const fallbackProcess = createMockSpawnProcess();

      (child_process.spawn as any).mockImplementationOnce(() => probeProcess).mockImplementationOnce(() => fallbackProcess);

      const result = await service.getLogsDownloadStream();

      expect(child_process.spawn).toHaveBeenNthCalledWith(1, 'docker', ['compose', 'version'], { stdio: 'ignore' });
      expect(child_process.spawn).toHaveBeenNthCalledWith(
        2,
        'docker-compose',
        ['--env-file', HUB_ENV_FILE, '--project-name', 'ci-hub', '-f', HUB_COMPOSE_FILE, 'logs', '--no-color', 'ci-hub'],
        { stdio: 'pipe' },
      );
      expect(loggerService.warn).toHaveBeenCalledWith('docker compose plugin not available for log download, falling back to docker-compose binary');
      expect(result.stdout).toBe(fallbackProcess.stdout);
      expect(result.stderr).toBe(fallbackProcess.stderr);
    });

    it('should honor an overridden hub compose project name', async () => {
      process.env.CI_HUB_COMPOSE_PROJECT_NAME = 'ci-hub-log-download';

      const probeProcess = createComposeProbeProcess(0);
      const mockSpawnProcess = createMockSpawnProcess();

      (child_process.spawn as any).mockImplementationOnce(() => probeProcess).mockImplementationOnce(() => mockSpawnProcess);

      await service.getLogsDownloadStream();

      expect(child_process.spawn).toHaveBeenNthCalledWith(1, 'docker', ['compose', 'version'], { stdio: 'ignore' });
      expect(child_process.spawn).toHaveBeenNthCalledWith(
        2,
        'docker',
        ['compose', '--env-file', HUB_ENV_FILE, '--project-name', 'ci-hub-log-download', '-f', HUB_COMPOSE_FILE, 'logs', '--no-color', 'ci-hub'],
        { stdio: 'pipe' },
      );
    });
  });

  describe('composeApp with a user config', () => {
    const appUrn = 'test-app:_user' as any;
    const REFUSED = 'services:\n  web:\n    not_a_known_key: 1\n';
    const ALLOWED = 'services:\n  web:\n    environment:\n      FOO: bar\n';

    const useUserConfig = (content: string | null, enabled = true, userEnv: string | null = null) => {
      appFilesManager.getAppEnv.mockResolvedValue({ path: '/apps/test-app/.env', content: 'FOO=BAR' });
      appFilesManager.getUserEnv.mockResolvedValue({ path: '/apps/test-app/user.env', content: userEnv });
      appFilesManager.getDockerComposeYaml.mockResolvedValue({ path: '/apps/test-app/docker-compose.yml', content: 'services:' });
      appFilesManager.getUserComposeFile.mockResolvedValue({ path: '/apps/test-app/user-compose.yml', content });
      appsRepository.getAppByUrn.mockResolvedValue({ id: 'test-app', userConfigEnabled: enabled } as any);
      appsRepository.getApps.mockResolvedValue([] as any);
    };

    const composeRuns = () => {
      const compose = createMockSpawnProcess();
      compose.on = vi.fn().mockImplementation((event, handler) => {
        if (event === 'close') {
          queueMicrotask(() => handler(0));
        }
        return compose;
      });
      (child_process.spawn as any).mockImplementationOnce(() => createComposeProbeProcess(0)).mockImplementationOnce(() => compose);
    };

    it('refuses to create containers from a stored override the sandbox does not allow, and runs nothing', async () => {
      useUserConfig(REFUSED);

      await expect(service.composeApp(appUrn, 'up --detach')).rejects.toThrow(
        /test-app.*services\.web\.not_a_known_key.*\[COMPOSE_OVERRIDE_SETTING_NOT_ALLOWED\].*turn the user config off, and try again/,
      );

      expect(child_process.spawn).not.toHaveBeenCalled();
    });

    // The name of an image can carry a secret of the app's env to a registry of the override's choice.
    it('refuses to download the images of a stored override the sandbox does not allow, and runs nothing', async () => {
      useUserConfig(REFUSED);

      await expect(service.composeApp(appUrn, 'pull --policy always')).rejects.toThrow(/COMPOSE_OVERRIDE_SETTING_NOT_ALLOWED/);

      expect(child_process.spawn).not.toHaveBeenCalled();
    });

    it('refuses to create containers from an override that cannot be read', async () => {
      useUserConfig('services:\n  web: [');

      await expect(service.composeApp(appUrn, 'up --detach')).rejects.toThrow(/COMPOSE_OVERRIDE_UNREADABLE/);

      expect(child_process.spawn).not.toHaveBeenCalled();
    });

    it('checks the env file even when there is no compose override', async () => {
      useUserConfig(null, true, 'APP_DATA_DIR=/elsewhere\n');

      await expect(service.composeApp(appUrn, 'up --detach')).rejects.toThrow(/COMPOSE_OVERRIDE_ENV_NAME_RESERVED/);
    });

    // Compose fails the whole command over a file it can't load, so a refused override kept its app from being stopped.
    // By the project's name alone, compose also finds what such an override added.
    describe('on the containers an app already has', () => {
      const byName = ['compose', '--env-file', os.devNull, '--project-name', 'test-app__user'];
      const withFiles = [
        'compose',
        '--env-file',
        '/apps/test-app/.env',
        '--project-name',
        'test-app__user',
        '-f',
        '/apps/test-app/docker-compose.yml',
      ];
      const composeArgs = () => vi.mocked(child_process.spawn).mock.calls.at(-1)?.[1];
      const logsRun = () => {
        const probe = createComposeProbeProcess(0);
        (child_process.spawn as any).mockImplementationOnce(() => probe).mockImplementationOnce(() => createMockSpawnProcess());
      };

      it.each(['stop', 'down --remove-orphans', 'down --remove-orphans -v --rmi local', 'rm --force --stop -v', 'port web 80'])(
        'runs %s without the user config when the sandbox refuses it',
        async (command) => {
          useUserConfig(REFUSED, true, 'FOO=bar\n');
          composeRuns();

          await service.composeApp(appUrn, command);

          expect(composeArgs()).toEqual([...byName, ...command.split(' ')]);
        },
      );

      it.each([
        ['an override that cannot be read', () => useUserConfig('services:\n  web: [')],
        ['a refused env file without an override', () => useUserConfig(null, true, 'APP_DATA_DIR=/elsewhere\n')],
        [
          'an override that cannot be checked',
          () => {
            useUserConfig(ALLOWED);
            appsRepository.getApps.mockRejectedValue(new Error('the database is away'));
          },
        ],
      ])('stops an app with %s', async (_what, prepare) => {
        prepare();
        composeRuns();

        await service.composeApp(appUrn, 'down --remove-orphans');

        expect(composeArgs()).toEqual([...byName, 'down', '--remove-orphans']);
      });

      it('keeps an override the sandbox allows, and leaves out one that is turned off', async () => {
        useUserConfig(ALLOWED);
        composeRuns();
        await service.composeApp(appUrn, 'down --remove-orphans');
        expect(composeArgs()).toEqual([...withFiles, '--file', '/apps/test-app/user-compose.yml', 'down', '--remove-orphans']);

        useUserConfig(REFUSED, false);
        composeRuns();
        await service.composeApp(appUrn, 'down --remove-orphans');
        expect(composeArgs()).toEqual([...withFiles, 'down', '--remove-orphans']);
      });

      it.each([
        ['stream', () => service.getLogsStream(300, appUrn), ['logs', '--follow', '-n', '300']],
        ['download', () => service.getLogsDownloadStream(appUrn), ['logs', '--no-color']],
      ])('shows the logs of an app with a refused user config (%s)', async (_what, read, logs) => {
        useUserConfig(REFUSED);
        logsRun();
        await read();
        expect(composeArgs()).toEqual([...byName, ...logs]);

        useUserConfig(ALLOWED);
        logsRun();
        await read();
        expect(composeArgs()).toEqual([...withFiles, '--file', '/apps/test-app/user-compose.yml', ...logs]);
      });
    });

    it('does not read an override that is turned off', async () => {
      useUserConfig(REFUSED, false);
      composeRuns();

      await service.composeApp(appUrn, 'up --detach');

      expect(child_process.spawn).toHaveBeenCalledWith('docker', expect.arrayContaining(['up', '--detach']), expect.anything());
    });

    it('starts an app with an override the sandbox allows', async () => {
      useUserConfig(ALLOWED);
      composeRuns();

      await service.composeApp(appUrn, 'up --detach');

      expect(child_process.spawn).toHaveBeenCalledWith('docker', expect.arrayContaining(['up', '--detach']), expect.anything());
    });

    // Compose merges the override's labels onto the app's compose, whose routers count for it.
    it('judges an override’s traefik.enable with the routers in the app’s compose', async () => {
      const enable = 'services:\n  web:\n    labels:\n      traefik.enable: "true"\n';
      useUserConfig(enable);

      await expect(service.composeApp(appUrn, 'up --detach')).rejects.toThrow(/CUSTOM_APP_ERROR_TRAEFIK_ENABLE_WITHOUT_ROUTER/);
      expect(child_process.spawn).not.toHaveBeenCalled();

      appFilesManager.getDockerComposeYaml.mockResolvedValue({
        path: '/apps/test-app/docker-compose.yml',
        content: 'services:\n  web:\n    labels:\n      traefik.http.routers.test-app-_user-api.rule: Host(`${APP_DOMAIN}`) && PathPrefix(`/api`)\n',
      });
      composeRuns();
      await service.composeApp(appUrn, 'up --detach');
      expect(child_process.spawn).toHaveBeenCalledWith('docker', expect.arrayContaining(['up', '--detach']), expect.anything());
    });
  });

  describe('servicesByImageHere', () => {
    const appUrn = 'nitter:ci-marketplace' as any;

    const composeConfigPrints = (output: string) => {
      appFilesManager.getAppEnv.mockResolvedValue({ path: '/apps/nitter/app.env', content: 'FOO=BAR' });
      appFilesManager.getUserEnv.mockResolvedValue({ path: '/apps/nitter/user.env', content: null });
      appFilesManager.getDockerComposeYaml.mockResolvedValue({ path: '/apps/nitter/docker-compose.yml', content: 'services:' });
      appFilesManager.getUserComposeFile.mockResolvedValue({ path: '/apps/nitter/user-compose.yml', content: null });
      appsRepository.getAppByUrn.mockResolvedValue({ id: 1, userConfigEnabled: true } as any);
      const config = createMockSpawnProcess();
      (child_process.spawn as any)
        .mockImplementationOnce(() => createComposeProbeProcess(0))
        .mockImplementationOnce(() => {
          setImmediate(() => {
            config.stdout.emit('data', Buffer.from(output));
            config.emit('close', 0);
          });
          return config;
        });
    };
    const imagesHere = (architectures: Record<string, string>) => {
      dockerode.getImage.mockImplementation((image: string) => {
        const Architecture = architectures[image];
        const inspect = Architecture ? vi.fn().mockResolvedValue({ Architecture }) : vi.fn().mockRejectedValue(new Error(`No such image: ${image}`));
        return { inspect } as any;
      });
    };

    it('tells the services whose image is on this computer from the others', async () => {
      composeConfigPrints('services:\n  redis:\n    image: redis:alpine\n  web:\n    image: zedeus/nitter:latest\n');
      imagesHere({ 'redis:alpine': 'amd64' });

      await expect(service.servicesByImageHere(appUrn)).resolves.toEqual({ here: ['redis'], missing: ['web'] });

      // The compose Compose itself runs, with the user config merged in.
      expect(child_process.spawn).toHaveBeenLastCalledWith('docker', expect.arrayContaining(['compose', 'config']), expect.anything());
    });

    // `up --pull missing` downloads such an image, so an app that has only this one can't come up without the registry.
    it('counts an image for another platform than the service asks for as missing', async () => {
      composeConfigPrints(
        'services:\n  old:\n    image: a:1\n    platform: linux/amd64\n  web:\n    image: b:1\n    platform: linux/amd64\n  any:\n    image: a:1\n',
      );
      imagesHere({ 'a:1': 'arm64', 'b:1': 'amd64' });

      await expect(service.servicesByImageHere(appUrn)).resolves.toEqual({ here: ['web', 'any'], missing: ['old'] });
    });

    // `docker compose config` would load the files it includes, which is part of what the sandbox refuses.
    it('refuses a user config the app sandbox does not allow before Compose reads it', async () => {
      composeConfigPrints('services:\n  web:\n    image: zedeus/nitter:latest\n');
      appFilesManager.getUserComposeFile.mockResolvedValue({ path: '/apps/nitter/user-compose.yml', content: 'include:\n  - /etc/other.yml\n' });
      appsRepository.getApps.mockResolvedValue([]);

      await expect(service.servicesByImageHere(appUrn)).rejects.toThrow("a user config the app sandbox doesn't allow");

      expect(child_process.spawn).not.toHaveBeenCalled();
    });

    it('fails when Docker cannot be asked, rather than call an image missing', async () => {
      composeConfigPrints('services:\n  web:\n    image: zedeus/nitter:latest\n');
      dockerode.getImage.mockReturnValue({ inspect: vi.fn().mockRejectedValue(new Error('connect ECONNREFUSED /var/run/docker.sock')) } as any);

      await expect(service.servicesByImageHere(appUrn)).rejects.toThrow('ECONNREFUSED');
    });
  });

  describe('composeApp', () => {
    it('should spawn docker-compose with correct arguments', async () => {
      const appUrn = 'test-app' as any;
      const command = 'up -d';

      // Mocks for args generation
      appFilesManager.getAppEnv.mockResolvedValue({ path: '/apps/test-app/.env', content: 'FOO=BAR' });
      appFilesManager.getUserEnv.mockResolvedValue({ path: '/apps/test-app/user.env', content: null });
      appFilesManager.getDockerComposeYaml.mockResolvedValue({ path: '/apps/test-app/docker-compose.yml', content: 'services:' });
      appFilesManager.getUserComposeFile.mockResolvedValue({ path: '/apps/test-app/user-compose.yml', content: null });
      appsRepository.getAppByUrn.mockResolvedValue({ id: 'test-app', userConfigEnabled: true } as any);

      const probeProcess = createComposeProbeProcess(0);
      const mockSpawnProcess = createMockSpawnProcess();
      mockSpawnProcess.on = vi.fn().mockImplementation((event, handler) => {
        if (event === 'close') {
          queueMicrotask(() => handler(0));
        }
        return mockSpawnProcess;
      });

      (child_process.spawn as any).mockImplementationOnce(() => probeProcess).mockImplementationOnce(() => mockSpawnProcess);

      await service.composeApp(appUrn, command);

      expect(child_process.spawn).toHaveBeenNthCalledWith(1, 'docker', ['compose', 'version'], { stdio: 'pipe' });
      expect(child_process.spawn).toHaveBeenNthCalledWith(
        2,
        'docker',
        expect.arrayContaining(['compose', '--project-name', 'test-app', 'up', '-d']),
        expect.objectContaining({ cwd: '/apps/test-app' }),
      );
    });

    it("runs an app's compose without the Hub's secrets in its environment", async () => {
      mockComposeArgResolution();
      const probeProcess = createComposeProbeProcess(0);
      const mockSpawnProcess = createMockSpawnProcess();
      mockSpawnProcess.on = vi.fn().mockImplementation((event, handler) => {
        if (event === 'close') {
          queueMicrotask(() => handler(0));
        }
        return mockSpawnProcess;
      });
      (child_process.spawn as any).mockImplementationOnce(() => probeProcess).mockImplementationOnce(() => mockSpawnProcess);
      process.env.JWT_SECRET = 'hub-signing-key';

      try {
        await service.composeApp('test-app' as any, 'up -d');
      } finally {
        delete process.env.JWT_SECRET;
      }

      const [, , options] = (child_process.spawn as any).mock.calls[1];
      expect(options.env).toBeDefined();
      expect(options.env).not.toHaveProperty('JWT_SECRET');
      expect(options.env.PATH).toBe(process.env.PATH);
    });

    it('detaches the Hub before compose down, and attaches it only after a successful up', async () => {
      const appUrn = 'test-app' as any;
      mockComposeArgResolution();
      const detach = vi.spyOn(service, 'detachHubFromAppNetworks').mockResolvedValue(undefined);
      const attach = vi.spyOn(service, 'attachHubToAppNetworks').mockResolvedValue(undefined);

      const spawnCompose = () => {
        const probeProcess = createComposeProbeProcess(0);
        const mockSpawnProcess = createMockSpawnProcess();
        mockSpawnProcess.on = vi.fn().mockImplementation((event, handler) => {
          if (event === 'close') {
            queueMicrotask(() => handler(0));
          }
          return mockSpawnProcess;
        });
        (child_process.spawn as any).mockImplementationOnce(() => probeProcess).mockImplementationOnce(() => mockSpawnProcess);
      };

      try {
        spawnCompose();
        await service.composeApp(appUrn, 'down --remove-orphans');
        expect(detach).toHaveBeenCalledWith(appUrn);
        expect(attach).not.toHaveBeenCalled();
        expect(detach.mock.invocationCallOrder[0]).toBeLessThan((child_process.spawn as any).mock.invocationCallOrder[0]);

        detach.mockClear();
        (child_process.spawn as any).mockReset();
        spawnCompose();
        await service.composeApp(appUrn, 'up -d');
        expect(detach).not.toHaveBeenCalled();
        expect(attach).toHaveBeenCalledWith(appUrn);
        expect(attach.mock.invocationCallOrder[0]).toBeGreaterThan((child_process.spawn as any).mock.invocationCallOrder.at(-1));
      } finally {
        detach.mockRestore();
        attach.mockRestore();
      }
    });

    const mockComposeArgResolution = () => {
      appFilesManager.getAppEnv.mockResolvedValue({ path: '/apps/test-app/.env', content: 'FOO=BAR' });
      appFilesManager.getUserEnv.mockResolvedValue({ path: '/apps/test-app/user.env', content: null });
      appFilesManager.getDockerComposeYaml.mockResolvedValue({ path: '/apps/test-app/docker-compose.yml', content: 'services:' });
      appFilesManager.getUserComposeFile.mockResolvedValue({ path: '/apps/test-app/user-compose.yml', content: null });
      appsRepository.getAppByUrn.mockResolvedValue({ id: 'test-app', userConfigEnabled: true } as any);
    };

    // A child that never emits 'close' or output on its own, but exits (killed-by-signal → null
    // code) once our own SIGKILL escalation calls kill('SIGKILL') — simulates a wedged daemon/volume.
    const createHungProcess = () => {
      const proc = createMockSpawnProcess();
      proc.kill = vi.fn().mockImplementation((signal?: string) => {
        if (signal === 'SIGKILL') {
          queueMicrotask(() => proc.emit('close', null));
        }
      });
      return proc;
    };

    it('aborts and fails (not cancels) a hung process with no output within the inactivity window', async () => {
      vi.useFakeTimers();
      try {
        mockComposeArgResolution();
        const probeProcess = createComposeProbeProcess(0);
        const hungProcess = createHungProcess();
        (child_process.spawn as any).mockImplementationOnce(() => probeProcess).mockImplementationOnce(() => hungProcess);

        const resultPromise = service.composeApp('test-app' as any, 'up -d');
        const assertion = expect(resultPromise).rejects.toThrow(/produced no output for 10 minutes/);

        await vi.advanceTimersByTimeAsync(10 * 60 * 1000); // inactivity timeout → abort
        await vi.advanceTimersByTimeAsync(5_000); // COMPOSE_CANCEL_SIGKILL_GRACE_MS → SIGKILL → close(null)

        await assertion;
        expect(hungProcess.kill).toHaveBeenCalledWith('SIGKILL');
      } finally {
        vi.useRealTimers();
      }
    });

    it('aborts and fails a process that exceeds the overall budget despite periodic output', async () => {
      vi.useFakeTimers();
      try {
        mockComposeArgResolution();
        const probeProcess = createComposeProbeProcess(0);
        const hungProcess = createHungProcess();
        (child_process.spawn as any).mockImplementationOnce(() => probeProcess).mockImplementationOnce(() => hungProcess);

        const resultPromise = service.composeApp('test-app' as any, 'up -d');
        const assertion = expect(resultPromise).rejects.toThrow(/exceeded the 45-minute budget/);

        // Emit output every 9 minutes (under the 10-minute inactivity window) so only the 45-minute
        // overall budget can fire — 5 steps = 45 minutes total.
        for (let i = 0; i < 5; i++) {
          await vi.advanceTimersByTimeAsync(9 * 60 * 1000);
          hungProcess.stdout.emit('data', Buffer.from('still working\n'));
        }
        await vi.advanceTimersByTimeAsync(5_000); // COMPOSE_CANCEL_SIGKILL_GRACE_MS → SIGKILL → close(null)

        await assertion;
        expect(hungProcess.kill).toHaveBeenCalledWith('SIGKILL');
      } finally {
        vi.useRealTimers();
      }
    });
  });

  describe('ensureContainerRunning', () => {
    it('should include the hub env file when compose up uses the runtime hub compose file', async () => {
      process.env.ENV_FILE = '.env.dev';
      process.env.UNRELATED_VAR = 'still-here';

      const mockSpawnProcess = createMockSpawnProcess();
      mockSpawnProcess.on = vi.fn().mockImplementation((event, handler) => {
        if (event === 'close') {
          queueMicrotask(() => handler(0));
        }
        return mockSpawnProcess;
      });

      (child_process.spawn as any).mockReturnValue(mockSpawnProcess);

      await service.ensureContainerRunning('cloudflared', {
        composeFile: HUB_COMPOSE_FILE,
        profile: 'cloudflare',
      });

      expect(child_process.spawn).toHaveBeenCalledWith(
        'docker',
        [
          'compose',
          '--env-file',
          // composeUpService pushes the raw envFilePath config value (not path.join'd).
          '/data/.env',
          '--project-name',
          'ci-hub',
          '-f',
          HUB_COMPOSE_FILE,
          '--profile',
          'cloudflare',
          'up',
          'cloudflared',
          '-d',
          '--no-build',
          '--no-deps',
        ],
        expect.objectContaining({
          cwd: path.dirname(HUB_COMPOSE_FILE),
          env: expect.objectContaining({
            ENV_FILE: '.env',
            UNRELATED_VAR: 'still-here',
          }),
        }),
      );
    });

    it('should not include env file for non-runtime compose files', async () => {
      const mockSpawnProcess = createMockSpawnProcess();
      mockSpawnProcess.on = vi.fn().mockImplementation((event, handler) => {
        if (event === 'close') {
          queueMicrotask(() => handler(0));
        }
        return mockSpawnProcess;
      });

      (child_process.spawn as any).mockReturnValue(mockSpawnProcess);

      await service.ensureContainerRunning('some-service', {
        composeFile: '/other/docker-compose.yml',
      });

      expect(child_process.spawn).toHaveBeenCalledWith(
        'docker',
        ['compose', '-f', '/other/docker-compose.yml', 'up', 'some-service', '-d', '--no-build', '--no-deps'],
        expect.objectContaining({ cwd: '/other' }),
      );
    });
  });

  describe('waitForManagedAppContainersReady', () => {
    const fast = { ...APP_CAME_UP_TIMING, lookEveryMs: 1, upAfterMs: 5, upAfterCrashMs: 10, settleWithinMs: 30, runningWithinMs: 10 };
    const startedLongAgo = '2020-01-01T00:00:00.000Z';

    function containers(list: Array<{ id: string; service: string; state: string; exit?: number; restarts?: number; startedAt?: string }>) {
      dockerode.listContainers.mockResolvedValue(
        list.map(({ id, service, state }) => ({
          Id: id,
          Names: [`/app-${service}-1`],
          State: state,
          Status: state,
          Labels: { 'com.docker.compose.service': service },
        })) as any,
      );
      dockerode.getContainer.mockImplementation((id: string) => {
        const found = list.find((container) => container.id === id);
        return {
          inspect: vi.fn().mockResolvedValue({
            Name: `/app-${found?.service}-1`,
            RestartCount: found?.restarts ?? 0,
            State: { Status: found?.state, ExitCode: found?.exit ?? 0, StartedAt: found?.startedAt ?? startedLongAgo },
          }),
        } as any;
      });
    }

    it('looks for the Hub-labelled containers of the app, under both label spellings', async () => {
      containers([{ id: 'a', service: 'web', state: 'running' }]);

      const result = await service.waitForManagedAppContainersReady('ghost:ci-marketplace' as any, fast);

      expect(dockerode.listContainers).toHaveBeenCalledWith({
        all: true,
        filters: { label: ['ci-hub.managed=true', 'ci-hub.appurn=ghost:ci-marketplace'] },
      });
      expect(dockerode.listContainers).toHaveBeenCalledWith({
        all: true,
        filters: { label: ['ci-os-hub.managed=true', 'ci-os-hub.appurn=ghost:ci-marketplace'] },
      });
      expect(result.ok).toBe(true);
    });

    it('counts an app whose failed one-shot sits beside a running service as up and logs the one-shot', async () => {
      appFilesManager.getOneShotServiceNames.mockResolvedValue(new Set(['sync']));
      containers([
        { id: 'a', service: 'web', state: 'running' },
        { id: 'b', service: 'sync', state: 'exited', exit: 1 },
      ]);

      const result = await service.waitForManagedAppContainersReady('ghost:ci-marketplace' as any, fast);

      expect(result.ok).toBe(true);
      expect(loggerService.warn).toHaveBeenCalledWith(
        expect.stringContaining('ghost:ci-marketplace came up, but a one-shot service failed: sync exited (exit 1)'),
      );
    });

    it('reports nothing running when no labelled containers exist', async () => {
      dockerode.listContainers.mockResolvedValue([] as any);

      const result = await service.waitForManagedAppContainersReady('ghost:ci-marketplace' as any, fast);

      expect(result.ok).toBe(false);
      expect(result.serviceFailure).toEqual({ kind: 'none_running' });
      expect(result.errorDetail).toContain('no Hub-managed containers');
    });

    it('names the crash-looping service with its exit code and last log line', async () => {
      containers([
        { id: 'a', service: 'web', state: 'running' },
        { id: 'b', service: 'summary-service', state: 'restarting', exit: 126, restarts: 9 },
      ]);
      const tail = vi.spyOn(dockerReadFacade, 'tailContainerLogs').mockResolvedValue('booting\nexec /app/run: permission denied\n');

      const result = await service.waitForManagedAppContainersReady('ghost:ci-marketplace' as any, fast);

      expect(result.ok).toBe(false);
      expect(result.message).toBe('summary-service keeps restarting (exit 126): exec /app/run: permission denied');
      expect(result.serviceFailure).toEqual({
        kind: 'restarting',
        service: 'summary-service',
        exitCode: 126,
        logLine: 'exec /app/run: permission denied',
      });
      expect(result.errorDetail).toContain('app-summary-service-1 (restarting, exit 126): booting');
      expect(tail).toHaveBeenCalledWith('app-summary-service-1', 20);
    });

    it('goes on watching after a look Docker did not answer, so a blip does not pass a crash loop', async () => {
      containers([{ id: 'b', service: 'migrate', state: 'exited', exit: 1 }]);
      dockerode.listContainers.mockRejectedValueOnce(new Error('socket hang up'));
      vi.spyOn(dockerReadFacade, 'tailContainerLogs').mockResolvedValue('');
      // The second look must land inside runningWithinMs. `fast` allows 10 ms, which a loaded machine overshoots.
      const slowerRun = { ...fast, runningWithinMs: 2_000 };

      const result = await service.waitForManagedAppContainersReady('ghost:ci-marketplace' as any, slowerRun);

      expect(result).toMatchObject({ ok: false, message: 'migrate exited (exit 1)' });
    });

    it('gives up once Docker has not answered for the whole window', async () => {
      dockerode.listContainers.mockRejectedValue(new Error('socket hang up'));

      await expect(service.waitForManagedAppContainersReady('ghost:ci-marketplace' as any, fast)).rejects.toThrow('socket hang up');
    });

    it('does not hang on a Docker list that never answers', async () => {
      vi.useFakeTimers();
      try {
        dockerode.listContainers.mockReturnValue(new Promise(() => undefined) as any);

        const answer = expect(service.waitForManagedAppContainersReady('ghost:ci-marketplace' as any, fast)).rejects.toThrow('did not list');
        await vi.advanceTimersByTimeAsync(5_100);
        await answer;
      } finally {
        vi.useRealTimers();
      }
    });

    it('takes no reason from a log Docker could not read', async () => {
      containers([{ id: 'b', service: 'db', state: 'dead', exit: 137 }]);
      vi.spyOn(dockerReadFacade, 'tailContainerLogs').mockResolvedValue('(failed to capture logs)');

      const result = await service.waitForManagedAppContainersReady('ghost:ci-marketplace' as any, fast);

      expect(result.message).toBe('db exited (exit 137)');
      expect(result.serviceFailure?.logLine).toBeUndefined();
    });

    it('still names the service when its logs cannot be read', async () => {
      containers([{ id: 'b', service: 'migrate', state: 'exited', exit: 1 }]);
      vi.spyOn(dockerReadFacade, 'tailContainerLogs').mockRejectedValue(new Error('docker is gone'));

      const result = await service.waitForManagedAppContainersReady('ghost:ci-marketplace' as any, fast);

      expect(result.message).toBe('migrate exited (exit 1)');
    });

    it('counts a container it could not inspect by what the list said', async () => {
      dockerode.listContainers.mockResolvedValue([
        { Id: 'a', Names: ['/app-web-1'], State: 'running', Status: 'Up 2 hours', Labels: { 'com.docker.compose.service': 'web' } },
        { Id: 'b', Names: ['/app-job-1'], State: 'exited', Status: 'Exited (3) 5 seconds ago', Labels: { 'com.docker.compose.service': 'job' } },
      ] as any);
      dockerode.getContainer.mockReturnValue({ inspect: vi.fn().mockRejectedValue(new Error('404 no such container')) } as any);
      vi.spyOn(dockerReadFacade, 'tailContainerLogs').mockResolvedValue('');

      const result = await service.waitForManagedAppContainersReady('ghost:ci-marketplace' as any, fast);

      expect(result.message).toBe('job exited (exit 3)');
    });
  });

  describe('getAppRuntimeStats', () => {
    it('should skip containers that disappear between list and inspect', async () => {
      dockerode.listContainers.mockResolvedValue([{ Id: 'gone', Names: ['/gone'], State: 'running', Status: 'Up' }] as any);
      dockerode.getContainer.mockReturnValue({
        inspect: vi.fn().mockRejectedValue(new Error('404 no such container')),
      } as any);

      await expect(service.getAppRuntimeStats('test:store' as any)).resolves.toEqual([]);
      expect(loggerService.warn).toHaveBeenCalled();
    });

    it('should skip docker stats for restarting containers', async () => {
      dockerode.listContainers.mockResolvedValue([{ Id: 'loop', Names: ['/loop'], State: 'restarting', Status: 'Restarting (1)' }] as any);
      const stats = vi.fn();
      dockerode.getContainer.mockReturnValue({
        inspect: vi.fn().mockResolvedValue({
          State: { Running: false, ExitCode: 1, Health: null },
        }),
        stats,
      } as any);

      const result = await service.getAppRuntimeStats('test:store' as any);

      expect(stats).not.toHaveBeenCalled();
      expect(result).toHaveLength(1);
      expect(result[0]?.state).toBe('restarting');
      expect(result[0]?.cpuPercent).toBe(0);
    });

    it('should zero container metrics when docker stats times out', async () => {
      vi.useFakeTimers();
      try {
        dockerode.listContainers.mockResolvedValue([{ Id: 'slow', Names: ['/slow'], State: 'running', Status: 'Up' }] as any);
        dockerode.getContainer.mockReturnValue({
          inspect: vi.fn().mockResolvedValue({
            State: { Running: true, Health: null },
          }),
          stats: vi.fn(
            () =>
              new Promise(() => {
                /* never resolves */
              }),
          ),
        } as any);

        const resultPromise = service.getAppRuntimeStats('test:store' as any);
        await vi.advanceTimersByTimeAsync(5_100);
        const result = await resultPromise;
        expect(result).toHaveLength(1);
        expect(result[0]?.cpuPercent).toBe(0);
        expect(loggerService.warn).toHaveBeenCalledWith(expect.stringContaining('timed out'));
      } finally {
        vi.useRealTimers();
      }
    });

    it('should skip container when docker inspect times out', async () => {
      vi.useFakeTimers();
      try {
        dockerode.listContainers.mockResolvedValue([{ Id: 'stuck', Names: ['/stuck'], State: 'running', Status: 'Up' }] as any);
        dockerode.getContainer.mockReturnValue({
          inspect: vi.fn(
            () =>
              new Promise(() => {
                /* never resolves */
              }),
          ),
          stats: vi.fn(),
        } as any);

        const resultPromise = service.getAppRuntimeStats('test:store' as any);
        await vi.advanceTimersByTimeAsync(5_100);
        const result = await resultPromise;
        expect(result).toEqual([]);
        expect(loggerService.warn).toHaveBeenCalledWith(expect.stringContaining('timed out'));
      } finally {
        vi.useRealTimers();
      }
    });
  });

  describe('forceStopApp', () => {
    it('should default to a 10 second graceful stop before escalation', async () => {
      dockerode.listContainers.mockResolvedValue([{ Id: 'abc', Names: ['/svc'], State: 'running', Status: 'Up' }] as any);
      const stop = vi.fn().mockResolvedValue(undefined);
      const kill = vi.fn().mockResolvedValue(undefined);
      dockerode.getContainer.mockReturnValue({ stop, kill } as any);

      await expect(service.forceStopApp('test:store' as any)).resolves.toEqual({ stopped: ['svc'], killed: [] });
      expect(stop).toHaveBeenCalledWith({ t: 10 });
      expect(kill).not.toHaveBeenCalled();
    });
  });

  // For an app whose folder is gone: compose has nothing to run `down` from.
  describe('removeAppContainersByLabel', () => {
    const web = { Id: 'web', Names: ['/wordpress_ci-marketplace-wordpress-1'], State: 'running', Status: 'Up 6 hours' };
    const db = { Id: 'db', Names: ['/wordpress_ci-marketplace-wordpress-db-1'], State: 'running', Status: 'Up 6 hours' };
    let containers: Map<string, { stop: ReturnType<typeof vi.fn>; remove: ReturnType<typeof vi.fn> }>;
    let volumeRemove: ReturnType<typeof vi.fn>;

    beforeEach(() => {
      // Either label finds both: the project's and the Hub's own, which compose and the Hub both wrote.
      dockerode.listContainers.mockResolvedValue([web, db] as any);
      containers = new Map(
        ['web', 'db'].map((id) => [id, { stop: vi.fn().mockResolvedValue(undefined), remove: vi.fn().mockResolvedValue(undefined) }]),
      );
      dockerode.getContainer.mockImplementation((id: string) => containers.get(id) as any);
      dockerode.listVolumes.mockResolvedValue({ Volumes: [{ Name: 'wordpress_ci-marketplace_db_data' }], Warnings: [] } as any);
      volumeRemove = vi.fn().mockResolvedValue(undefined);
      dockerode.getVolume.mockReturnValue({ remove: volumeRemove } as any);
    });

    it("finds the app's containers by its project and by the Hub's app label and stops each before removing it", async () => {
      await expect(service.removeAppContainersByLabel('wordpress:ci-marketplace' as any)).resolves.toEqual({
        containers: ['wordpress_ci-marketplace-wordpress-1', 'wordpress_ci-marketplace-wordpress-db-1'],
        volumesInUse: [],
      });

      const labels = dockerode.listContainers.mock.calls.map(([options]) => (options as { filters: { label: string[] } }).filters.label);
      expect(labels).toEqual([
        ['com.docker.compose.project=wordpress_ci-marketplace'],
        ['ci-hub.appurn=wordpress:ci-marketplace'],
        ['ci-os-hub.appurn=wordpress:ci-marketplace'],
      ]);
      for (const container of containers.values()) {
        // No timeout of its own: Docker gives the container the `stop_grace_period` compose created it with.
        expect(container.stop).toHaveBeenCalledWith();
        expect(container.remove).toHaveBeenCalledWith({ force: true, v: false });
        expect(container.stop.mock.invocationCallOrder[0]).toBeLessThan(container.remove.mock.invocationCallOrder[0] ?? 0);
      }
      expect(dockerode.listVolumes).not.toHaveBeenCalled();
    });

    // As `compose down` stops them, so the database is still up while the web service shuts down.
    it('stops a service before the services it depends on, whatever order Docker lists them in', async () => {
      const labelled = (info: typeof web, service: string, dependsOn?: string) => ({
        ...info,
        Labels: { 'com.docker.compose.service': service, ...(dependsOn ? { 'com.docker.compose.depends_on': dependsOn } : {}) },
      });
      dockerode.listContainers.mockResolvedValue([
        labelled(db, 'wordpress-db'),
        labelled(web, 'wordpress', 'wordpress-db:service_healthy:false'),
      ] as any);

      await expect(service.removeAppContainersByLabel('wordpress:ci-marketplace' as any)).resolves.toEqual({
        containers: ['wordpress_ci-marketplace-wordpress-1', 'wordpress_ci-marketplace-wordpress-db-1'],
        volumesInUse: [],
      });
      expect(containers.get('web')?.remove.mock.invocationCallOrder[0]).toBeLessThan(containers.get('db')?.stop.mock.invocationCallOrder[0] ?? 0);
    });

    it("takes the project's volumes too when asked, after the containers", async () => {
      await service.removeAppContainersByLabel('wordpress:ci-marketplace' as any, { removeVolumes: true });

      expect(containers.get('db')?.remove).toHaveBeenCalledWith({ force: true, v: true });
      expect(dockerode.listVolumes).toHaveBeenCalledWith({ filters: { label: ['com.docker.compose.project=wordpress_ci-marketplace'] } });
      expect(dockerode.getVolume).toHaveBeenCalledWith('wordpress_ci-marketplace_db_data');
      expect(volumeRemove).toHaveBeenCalledTimes(1);
      expect(containers.get('db')?.remove.mock.invocationCallOrder[0]).toBeLessThan(volumeRemove.mock.invocationCallOrder[0] ?? 0);
    });

    it('removes a container that will not stop and counts one already gone as removed', async () => {
      containers.get('web')?.stop.mockRejectedValue(new Error('timeout'));
      containers.get('db')?.remove.mockRejectedValue(Object.assign(new Error('no such container'), { statusCode: 404 }));

      await expect(service.removeAppContainersByLabel('wordpress:ci-marketplace' as any)).resolves.toMatchObject({
        containers: expect.arrayContaining(['wordpress_ci-marketplace-wordpress-1', 'wordpress_ci-marketplace-wordpress-db-1']),
      });
      expect(containers.get('web')?.remove).toHaveBeenCalledWith({ force: true, v: false });
    });

    it('throws naming each container Docker keeps, after trying the rest', async () => {
      containers.get('web')?.remove.mockRejectedValue(Object.assign(new Error('conflict'), { statusCode: 409 }));

      await expect(service.removeAppContainersByLabel('wordpress:ci-marketplace' as any, { removeVolumes: true })).rejects.toThrow(
        'Docker did not remove container wordpress_ci-marketplace-wordpress-1 (conflict)',
      );
      expect(containers.get('db')?.remove).toHaveBeenCalled();
      expect(volumeRemove).not.toHaveBeenCalled();
    });

    // Another project's container still uses it. Asking again would not free it. `compose down -v` leaves it too.
    it('names a volume Docker keeps in use instead of throwing', async () => {
      volumeRemove.mockRejectedValue(Object.assign(new Error('remove wordpress_ci-marketplace_db_data: volume is in use'), { statusCode: 409 }));

      await expect(service.removeAppContainersByLabel('wordpress:ci-marketplace' as any, { removeVolumes: true })).resolves.toEqual({
        containers: ['wordpress_ci-marketplace-wordpress-1', 'wordpress_ci-marketplace-wordpress-db-1'],
        volumesInUse: ['wordpress_ci-marketplace_db_data'],
      });
      expect(loggerService.warn).toHaveBeenCalledWith(expect.stringContaining('wordpress_ci-marketplace_db_data'));
    });

    it('throws naming a volume Docker keeps for another reason', async () => {
      volumeRemove.mockRejectedValue(Object.assign(new Error('driver failed'), { statusCode: 500 }));

      await expect(service.removeAppContainersByLabel('wordpress:ci-marketplace' as any, { removeVolumes: true })).rejects.toThrow(
        'Docker did not remove volume wordpress_ci-marketplace_db_data (driver failed)',
      );
    });

    it('has nothing to do when the app has no container', async () => {
      dockerode.listContainers.mockResolvedValue([]);

      await expect(service.removeAppContainersByLabel('wordpress:ci-marketplace' as any)).resolves.toEqual({ containers: [], volumesInUse: [] });
      expect(dockerode.getContainer).not.toHaveBeenCalled();
    });
  });

  describe('removeAppImages', () => {
    it('removes only the recorded images and the compose builds of the app, each once and never forced', async () => {
      dockerode.listImages.mockResolvedValue([{ Id: 'sha256:b' }, { Id: 'sha256:c' }] as any);

      const removeA = vi.fn().mockResolvedValue(undefined);
      const removeB = vi.fn().mockResolvedValue(undefined);
      const removeC = vi.fn().mockResolvedValue(undefined);

      const inspect = vi.fn().mockResolvedValue({ RepoTags: [] });
      dockerode.getImage.mockImplementation((id: string) => {
        if (id === 'sha256:a') return { remove: removeA, inspect } as any;
        if (id === 'sha256:b') return { remove: removeB, inspect } as any;
        return { remove: removeC, inspect } as any;
      });

      await service.removeAppImages('test:store' as any, ['sha256:a', 'sha256:b', 'sha256:a']);

      expect(dockerode.listImages).toHaveBeenCalledWith({
        filters: { label: ['com.docker.compose.project=test_store'] },
      });
      // No options at all: a forced removal would take an image that another container still uses.
      expect(removeA).toHaveBeenCalledTimes(1);
      expect(removeA).toHaveBeenCalledWith();
      expect(removeB).toHaveBeenCalledWith();
      expect(removeC).toHaveBeenCalledWith();
    });

    it('removes nothing but the compose builds when the app recorded no pull', async () => {
      dockerode.listImages.mockResolvedValue([{ Id: 'sha256:c' }] as any);

      const removeBuilt = vi.fn().mockResolvedValue(undefined);
      dockerode.getImage.mockReturnValue({ remove: removeBuilt } as any);

      await service.removeAppImages('test:store' as any, []);

      // An image that was on the computer before the app is not in the record, so it is never asked for.
      expect(dockerode.getImage).toHaveBeenCalledTimes(1);
      expect(dockerode.getImage).toHaveBeenCalledWith('sha256:c');
      expect(removeBuilt).toHaveBeenCalledWith();
    });

    it('skips an image something still holds (a container, or another tag of it) and goes on with the rest', async () => {
      dockerode.listImages.mockResolvedValue([] as any);

      const removeStillUsed = vi
        .fn()
        .mockRejectedValue(new Error('conflict: unable to delete sha256:a (cannot be forced) - image is being used by stopped container 1f2e3d'));
      const removeOtherTag = vi
        .fn()
        .mockRejectedValue(new Error('conflict: unable to delete sha256:b (must be forced) - image is referenced in multiple repositories'));
      const removeFree = vi.fn().mockResolvedValue(undefined);

      const inspect = vi.fn().mockResolvedValue({ RepoTags: [] });
      dockerode.getImage.mockImplementation((id: string) => {
        if (id === 'sha256:a') return { remove: removeStillUsed, inspect } as any;
        if (id === 'sha256:b') return { remove: removeOtherTag, inspect } as any;
        return { remove: removeFree, inspect } as any;
      });

      await expect(service.removeAppImages('test:store' as any, ['sha256:a', 'sha256:b', 'sha256:c'])).resolves.toBeUndefined();

      expect(removeStillUsed).toHaveBeenCalledWith();
      expect(removeOtherTag).toHaveBeenCalledWith();
      expect(removeFree).toHaveBeenCalledWith();
      expect(loggerService.warn).toHaveBeenCalledWith(expect.stringContaining('Skipping image removal for sha256:a'));
      expect(loggerService.warn).toHaveBeenCalledWith(expect.stringContaining('Skipping image removal for sha256:b'));
    });

    it('should swallow not found and in use removal errors', async () => {
      dockerode.listImages.mockResolvedValue([] as any);

      const removeMissing = vi.fn().mockRejectedValue(new Error('No such image: sha256:a'));
      const removeInUse = vi.fn().mockRejectedValue(new Error('image is being used by running container'));

      const inspect = vi.fn().mockResolvedValue({ RepoTags: [] });
      dockerode.getImage.mockImplementation((id: string) => {
        if (id === 'sha256:a') return { remove: removeMissing, inspect } as any;
        return { remove: removeInUse, inspect } as any;
      });

      await expect(service.removeAppImages('test:store' as any, ['sha256:a', 'sha256:b'])).resolves.toBeUndefined();
      expect(loggerService.warn).toHaveBeenCalled();
    });

    describe('the tags on a recorded image', () => {
      const image = (repoTags: string[] | undefined) => ({
        remove: vi.fn().mockResolvedValue(undefined),
        inspect: vi.fn().mockResolvedValue({ RepoTags: repoTags }),
      });

      beforeEach(() => {
        dockerode.listImages.mockResolvedValue([] as any);
      });

      it('keeps an image with a tag the app did not bring in: Docker would remove one tag without asking', async () => {
        const handPulled = image(['postgres:16-alpine', 'postgres@sha256:d']);
        dockerode.getImage.mockReturnValue(handPulled as any);

        await service.removeAppImages('test:store' as any, ['sha256:a'], []);

        expect(handPulled.remove).not.toHaveBeenCalled();
        expect(loggerService.warn).toHaveBeenCalledWith(expect.stringContaining('postgres:16-alpine'));
      });

      it('removes an image that holds only the tags it arrived with', async () => {
        const own = image(['app:1']);
        dockerode.getImage.mockReturnValue(own as any);

        await service.removeAppImages('test:store' as any, ['sha256:a'], ['app:1']);

        expect(own.remove).toHaveBeenCalledWith();
      });

      it('removes an image with no tags: a digest name is not one', async () => {
        const pinned = image(['postgres@sha256:d']);
        dockerode.getImage.mockReturnValue(pinned as any);

        await service.removeAppImages('test:store' as any, ['sha256:a'], []);

        expect(pinned.remove).toHaveBeenCalledWith();
      });

      it('removes an image Docker reports no tags for at all', async () => {
        const untagged = image(undefined);
        dockerode.getImage.mockReturnValue(untagged as any);

        await service.removeAppImages('test:store' as any, ['sha256:a'], []);

        expect(untagged.remove).toHaveBeenCalledWith();
      });

      it('keeps an image whose tags cannot be read', async () => {
        const unknown = { remove: vi.fn(), inspect: vi.fn().mockRejectedValue(new Error('connect EACCES /var/run/docker.sock')) };
        dockerode.getImage.mockReturnValue(unknown as any);

        await service.removeAppImages('test:store' as any, ['sha256:a'], []);

        expect(unknown.remove).not.toHaveBeenCalled();
        expect(loggerService.warn).toHaveBeenCalledWith(expect.stringContaining('could not read its tags'));
      });

      it('passes over an image that has already gone, without a warning', async () => {
        const gone = { remove: vi.fn(), inspect: vi.fn().mockRejectedValue(new Error('No such image: sha256:a')) };
        dockerode.getImage.mockReturnValue(gone as any);

        await service.removeAppImages('test:store' as any, ['sha256:a'], []);

        expect(gone.remove).not.toHaveBeenCalled();
        expect(loggerService.warn).not.toHaveBeenCalled();
      });

      it("still removes the app's own compose build, whatever its tags", async () => {
        dockerode.listImages.mockResolvedValue([{ Id: 'sha256:built' }] as any);
        const built = image(['test_store-web:latest']);
        dockerode.getImage.mockReturnValue(built as any);

        await service.removeAppImages('test:store' as any, ['sha256:built'], []);

        expect(built.remove).toHaveBeenCalledWith();
        expect(loggerService.warn).not.toHaveBeenCalled();
      });
    });
  });

  describe('imageIdsLocally and imageTagsLocally', () => {
    it('lists the IDs of the images here', async () => {
      dockerode.listImages.mockResolvedValue([{ Id: 'sha256:a' }, { Id: 'sha256:b' }] as any);

      await expect(service.imageIdsLocally()).resolves.toEqual(new Set(['sha256:a', 'sha256:b']));
    });

    it('leaves digest names out of the tags, which the containerd image store lists among them', async () => {
      dockerode.getImage.mockReturnValue({ inspect: vi.fn().mockResolvedValue({ RepoTags: ['app:1', 'app@sha256:d'] }) } as any);

      await expect(service.imageTagsLocally('sha256:a')).resolves.toEqual(['app:1']);
    });
  });

  describe('imageIdLocally', () => {
    it('returns the ID of the image the reference names on this computer', async () => {
      const inspect = vi.fn().mockResolvedValue({ Id: 'sha256:a' });
      dockerode.getImage.mockReturnValue({ inspect } as any);

      await expect(service.imageIdLocally('python:3.13-alpine')).resolves.toBe('sha256:a');
      expect(dockerode.getImage).toHaveBeenCalledWith('python:3.13-alpine');
    });

    it('returns null for an image that is not on this computer', async () => {
      dockerode.getImage.mockReturnValue({ inspect: vi.fn().mockRejectedValue(new Error('No such image: python:3.13-alpine')) } as any);

      await expect(service.imageIdLocally('python:3.13-alpine')).resolves.toBeNull();
    });

    it('rethrows a failure that is not a missing image, so a Docker that cannot be reached is not read as no image', async () => {
      dockerode.getImage.mockReturnValue({ inspect: vi.fn().mockRejectedValue(new Error('connect ECONNREFUSED /var/run/docker.sock')) } as any);

      await expect(service.imageIdLocally('python:3.13-alpine')).rejects.toThrow('ECONNREFUSED');
    });
  });

  describe('removeAppNetworks', () => {
    it('should skip shared and external networks, and remove app-owned networks', async () => {
      dockerode.listNetworks.mockResolvedValue([
        { Id: '1', Name: 'test_store_default', Labels: {} },
        { Id: '2', Name: 'ci-os-hub_network', Labels: {} },
        { Id: '3', Name: 'test_store_external', Labels: { 'com.docker.compose.network.external': 'true' } },
      ] as any);

      const remove = vi.fn().mockResolvedValue(undefined);
      dockerode.getNetwork.mockImplementation((id: string) => ({ remove: id === '1' ? remove : vi.fn() }) as any);

      await service.removeAppNetworks('test:store' as any);

      expect(dockerode.listNetworks).toHaveBeenCalledWith({
        filters: { label: ['com.docker.compose.project=test_store'] },
      });
      expect(remove).toHaveBeenCalledTimes(1);
    });

    it('should swallow active endpoint errors during network removal', async () => {
      dockerode.listNetworks.mockResolvedValue([{ Id: '1', Name: 'test_store_default', Labels: {} }] as any);
      const remove = vi.fn().mockRejectedValue(new Error('network has active endpoints'));
      dockerode.getNetwork.mockReturnValue({ remove } as any);

      await expect(service.removeAppNetworks('test:store' as any)).resolves.toBeUndefined();
      expect(loggerService.warn).toHaveBeenCalled();
    });
  });

  describe('getAppNetworkTarget', () => {
    it('returns the direct container target using the Traefik service port label', async () => {
      dockerode.listContainers.mockResolvedValue([{ Id: 'abc123' }] as any);
      dockerode.getContainer.mockReturnValue({
        inspect: vi.fn().mockResolvedValue({
          Config: {
            Labels: {
              'traefik.enable': 'true',
              'traefik.http.services.anything-llm-ci-marketplace.loadbalancer.server.port': '3001',
            },
          },
          // On its own network, where the VPN sidecar joins it; a shared Hub network no longer counts.
          NetworkSettings: {
            Networks: {
              'ci-os-hub_network': {
                IPAddress: '172.18.0.99',
              },
              'anything-llm_ci-marketplace_network': {
                IPAddress: '172.18.0.10',
              },
            },
          },
        }),
      } as any);

      await expect(service.getAppNetworkTarget('anything-llm:ci-marketplace' as any)).resolves.toEqual({
        url: 'http://172.18.0.10:3001',
        internalPort: 3001,
      });

      expect(dockerode.listContainers).toHaveBeenCalledWith({
        all: false,
        filters: {
          label: ['ci-hub.appurn=anything-llm:ci-marketplace', 'traefik.enable=true'],
        },
      });
      expect(dockerode.listContainers).toHaveBeenCalledWith({
        all: false,
        filters: {
          label: ['ci-os-hub.appurn=anything-llm:ci-marketplace', 'traefik.enable=true'],
        },
      });
    });

    // Docker lists a container's labels in alphabetical order, so a listing's `<app>-api` service comes
    // before the app's own. Koodo Reader's would have sent the Private VPN to its library server.
    it("takes the app's own service over another one a listing defines on the main container", async () => {
      dockerode.listContainers.mockResolvedValue([{ Id: 'main' }] as any);
      dockerode.getContainer.mockReturnValue({
        inspect: vi.fn().mockResolvedValue({
          Config: {
            Labels: {
              'traefik.enable': 'true',
              'traefik.http.services.koodo-reader-ci-marketplace-api.loadbalancer.server.port': '8080',
              'traefik.http.services.koodo-reader-ci-marketplace.loadbalancer.server.port': '80',
            },
          },
          NetworkSettings: { Networks: { 'koodo-reader_ci-marketplace_network': { IPAddress: '10.128.3.2' } } },
        }),
      } as any);

      await expect(service.getAppNetworkTarget('koodo-reader:ci-marketplace' as any)).resolves.toEqual({
        url: 'http://10.128.3.2:80',
        internalPort: 80,
      });
    });

    // Public Pool's API is a service of its own, which Traefik now reads too.
    it("takes the main container over another of the app's whichever Docker lists first", async () => {
      const containers: Record<string, Record<string, string>> = {
        api: {
          'traefik.enable': 'true',
          'traefik.http.services.public-pool-ci-marketplace-api.loadbalancer.server.port': '3334',
        },
        ui: {
          'traefik.enable': 'true',
          'traefik.http.services.public-pool-ci-marketplace.loadbalancer.server.port': '80',
        },
      };
      dockerode.listContainers.mockResolvedValue([{ Id: 'api' }, { Id: 'ui' }] as any);
      dockerode.getContainer.mockImplementation(
        (id: string) =>
          ({
            inspect: vi.fn().mockResolvedValue({
              Config: { Labels: containers[id] },
              NetworkSettings: { Networks: { 'public-pool_ci-marketplace_network': { IPAddress: id === 'ui' ? '10.128.4.3' : '10.128.4.2' } } },
            }),
          }) as any,
      );

      await expect(service.getAppNetworkTarget('public-pool:ci-marketplace' as any)).resolves.toEqual({
        url: 'http://10.128.4.3:80',
        internalPort: 80,
      });
    });
    // While the main container is down, the Private VPN waits for it rather than send visitors to the API.
    it("finds no target while the app's main container is down and another of its services runs", async () => {
      const api = { Id: 'api', Labels: { 'traefik.enable': 'true' } };
      const ui = { Id: 'ui', State: 'exited', Labels: { 'traefik.http.services.public-pool-ci-marketplace.loadbalancer.server.port': '80' } };
      dockerode.listContainers.mockImplementation((async (options: { all?: boolean }) => (options.all ? [api, ui] : [api])) as any);
      dockerode.getContainer.mockReturnValue({
        inspect: vi.fn().mockResolvedValue({
          Config: { Labels: { 'traefik.enable': 'true', 'traefik.http.services.public-pool-ci-marketplace-api.loadbalancer.server.port': '3334' } },
          NetworkSettings: { Networks: { 'public-pool_ci-marketplace_network': { IPAddress: '10.128.4.2' } } },
        }),
      } as any);

      await expect(service.getAppNetworkTarget('public-pool:ci-marketplace' as any)).resolves.toBeNull();
    });

    // A restart's `down` removes the main container, then stops the others: one can still run with the main one gone.
    it("finds no target while the app's main container is gone and another of its services runs", async () => {
      dockerode.listContainers.mockResolvedValue([{ Id: 'api', Labels: { 'traefik.enable': 'true' } }] as any);
      dockerode.getContainer.mockReturnValue({
        inspect: vi.fn().mockResolvedValue({
          Config: { Labels: { 'traefik.enable': 'true', 'traefik.http.services.public-pool-ci-marketplace-api.loadbalancer.server.port': '3334' } },
          NetworkSettings: { Networks: { 'public-pool_ci-marketplace_network': { IPAddress: '10.128.4.2' } } },
        }),
      } as any);

      await expect(service.getAppNetworkTarget('public-pool:ci-marketplace' as any)).resolves.toBeNull();
    });

    it('takes the https scheme the main service asks for', async () => {
      dockerode.listContainers.mockResolvedValue([{ Id: 'main' }] as any);
      dockerode.getContainer.mockReturnValue({
        inspect: vi.fn().mockResolvedValue({
          Config: {
            Labels: {
              'traefik.enable': 'true',
              'traefik.http.services.kasm-ci-marketplace.loadbalancer.server.port': '6901',
              'traefik.http.services.kasm-ci-marketplace.loadbalancer.server.scheme': 'https',
            },
          },
          NetworkSettings: { Networks: { 'kasm_ci-marketplace_network': { IPAddress: '10.128.5.2' } } },
        }),
      } as any);

      await expect(service.getAppNetworkTarget('kasm:ci-marketplace' as any)).resolves.toEqual({
        url: 'https+insecure://10.128.5.2:6901',
        internalPort: 6901,
      });
    });
  });

  // Docker CLI 29 and Compose refuse to pull with such a config, and the desktop app can write it again at any launch.
  describe('with a credential helper in the Docker config that the image does not have', () => {
    const configFile = '/data/.docker/config.json';
    /** Each command that was started, with the Docker config it found. */
    let started: Array<{ args: string[]; config: unknown }>;

    beforeEach(() => {
      vi.stubEnv('DOCKER_CONFIG', path.dirname(configFile));
      (fs as unknown as FsMock).__applyMockFiles({ '/.dockerenv': '', [configFile]: JSON.stringify({ credsStore: 'desktop.exe' }) });
      appFilesManager.getAppEnv.mockResolvedValue({ path: '/apps/test-app/.env', content: '' });
      appFilesManager.getUserEnv.mockResolvedValue({ path: '/apps/test-app/user.env', content: null });
      appFilesManager.getDockerComposeYaml.mockResolvedValue({ path: '/apps/test-app/docker-compose.yml', content: 'services:' });
      appFilesManager.getUserComposeFile.mockResolvedValue({ path: '/apps/test-app/user-compose.yml', content: null });
      started = [];
      (child_process.spawn as any).mockImplementation((_bin: string, args: string[]) => {
        started.push({ args, config: JSON.parse(fs.readFileSync(configFile, 'utf8')) });
        // The backup helper's image is not here yet, so it has to be pulled.
        return createComposeProbeProcess(args[0] === 'image' ? 1 : 0);
      });
    });

    afterEach(() => {
      vi.unstubAllEnvs();
    });

    it.each<[string, string, () => Promise<unknown>]>([
      ['an app update', 'pull', () => service.composeApp('test-app' as any, 'pull')],
      ["one of the Hub's own services", 'up', () => service.ensureContainerRunning('cloudflared', { composeFile: HUB_COMPOSE_FILE })],
      ['the backup helper', 'pull', () => service.privilegedHelperAvailable()],
    ])('takes it out before %s pulls', async (_what, verb, run) => {
      await run();

      const pulls = started.filter(({ args }) => args.includes(verb));
      expect(pulls).not.toHaveLength(0);
      expect(pulls.map(({ config }) => config)).toEqual(pulls.map(() => ({})));
    });
  });

  describe('composeUpService (bounded up)', () => {
    const procClosing = (code: number, stderr = '') => {
      const proc = createMockSpawnProcess();
      proc.on = vi.fn().mockImplementation((event, handler) => {
        if (event === 'close') {
          queueMicrotask(() => {
            if (stderr) {
              proc.stderr.emit('data', Buffer.from(stderr));
            }
            handler(code);
          });
        }
        return proc;
      });
      return proc;
    };

    // A child that ignores SIGTERM but exits (killed-by-signal → null code) on SIGKILL.
    const procKilledOnSigkill = () => {
      const proc = createMockSpawnProcess();
      let onClose: ((code: number | null) => void) | undefined;
      proc.on = vi.fn().mockImplementation((event, handler) => {
        if (event === 'close') {
          onClose = handler;
        }
        return proc;
      });
      proc.kill = vi.fn().mockImplementation((signal?: string) => {
        if (signal === 'SIGKILL') {
          queueMicrotask(() => onClose?.(null));
        }
      });
      return proc;
    };

    // A child whose spawn fails (e.g. ENOENT): emits 'error', never 'close'.
    const procErroring = (message = 'spawn docker ENOENT') => {
      const proc = createMockSpawnProcess();
      proc.on = vi.fn().mockImplementation((event, handler) => {
        if (event === 'error') {
          queueMicrotask(() => handler(new Error(message)));
        }
        return proc;
      });
      return proc;
    };

    const isVersionProbe = (args: unknown) => Array.isArray(args) && args[args.length - 1] === 'version';
    const upCallsOf = () => ((child_process.spawn as any).mock.calls as any[][]).filter((c) => Array.isArray(c[1]) && c[1].includes('up'));

    /** Every `... version` probe succeeds; every other spawn comes from `other`. */
    const withComposePlugin = (other: () => any) =>
      (child_process.spawn as any).mockImplementation((_cmd: string, args: string[]) => (isVersionProbe(args) ? procClosing(0) : other()));

    it('force-recreates after a stale-network compose up failure', async () => {
      (child_process.spawn as any)
        // docker compose version probe
        .mockImplementationOnce(() => procClosing(0))
        // Initial compose up (2 attempts) — both report the deleted-network error.
        .mockImplementationOnce(() => procClosing(1, 'Error response from daemon: failed to set up container networking: network abcdef not found'))
        .mockImplementationOnce(() => procClosing(1, 'Error response from daemon: failed to set up container networking: network abcdef not found'))
        // docker rm -f
        .mockImplementationOnce(() => procClosing(0))
        // Force-recreate compose up
        .mockImplementationOnce(() => procClosing(0));

      await expect(service.ensureContainerRunning('cloudflared', { composeFile: HUB_COMPOSE_FILE, profile: 'cloudflare' })).resolves.toBeUndefined();

      const calls = (child_process.spawn as any).mock.calls as any[][];
      const upCalls = calls.filter((c) => Array.isArray(c[1]) && c[1].includes('up'));
      const rmCalls = calls.filter((c) => Array.isArray(c[1]) && c[1][0] === 'rm' && c[1].includes('-f'));
      expect(rmCalls.length).toBe(1);
      expect(upCalls.length).toBe(3); // 2 failed + 1 force-recreate
      expect(upCalls[2][1]).toEqual(expect.arrayContaining(['--force-recreate']));
    });

    it('goes through compose up, not docker restart, so a container from an older definition is replaced (beta-max cloudflared 530)', async () => {
      // beta-max: `docker restart cloudflared` exited 0 on every boot while the container, created
      // from a definition whose token mount had since moved, crash-looped on "Failed to read token
      // file". A restart that "succeeds" must not be what decides the service is fine.
      const restart = vi.spyOn(service, 'restartContainer').mockResolvedValue(undefined);
      withComposePlugin(() => procClosing(0));

      await service.ensureContainerRunning('cloudflared', { composeFile: HUB_COMPOSE_FILE, profile: 'cloudflare' });

      expect(restart).not.toHaveBeenCalled();
      expect(upCallsOf()).toHaveLength(1);
      // Plain `up`: compose recreates only when the config hash differs, so a healthy tunnel is not bounced.
      expect(upCallsOf()[0][1]).not.toContain('--force-recreate');
    });

    it('force-recreates when the caller just rewrote a file the service reads only at startup (tunnel token)', async () => {
      withComposePlugin(() => procClosing(0));

      await service.ensureContainerRunning('cloudflared', { composeFile: HUB_COMPOSE_FILE, profile: 'cloudflare', forceRecreate: true });

      expect(upCallsOf()[0][1]).toEqual(expect.arrayContaining(['up', 'cloudflared', '--force-recreate']));
    });

    it('falls back to the docker-compose binary when the plugin is missing, instead of failing with "unknown flag: --env-file"', async () => {
      // beta-ms-a2 / beta-red / beta-max, 2026-09-17: /data/.docker had no cli-plugins directory, so
      // `docker compose` was not a command, while /usr/local/bin/docker-compose was present.
      (child_process.spawn as any).mockImplementation((cmd: string, args: string[]) => {
        if (cmd === 'docker' && args[0] === 'compose') {
          return procClosing(125, "unknown flag: --env-file\nSee 'docker --help'.");
        }
        return procClosing(0);
      });

      await expect(service.ensureContainerRunning('cloudflared', { composeFile: HUB_COMPOSE_FILE, profile: 'cloudflare' })).resolves.toBeUndefined();

      const up = upCallsOf();
      expect(up).toHaveLength(1);
      expect(up[0][0]).toBe('docker-compose');
      expect(up[0][1][0]).toBe('--env-file');
      expect(up[0][1]).toEqual(expect.arrayContaining(['--project-name', 'ci-hub', '--profile', 'cloudflare', 'up', 'cloudflared', '-d']));
    });

    it('names the missing compose plugin when no compose CLI works and there is no container to restart', async () => {
      vi.spyOn(service, 'restartContainer').mockRejectedValue(new Error('Failed to restart container cloudflared'));
      (child_process.spawn as any).mockImplementation((cmd: string) =>
        cmd === 'docker-compose' ? procErroring('spawn docker-compose ENOENT') : procClosing(1, "docker: 'compose' is not a docker command."),
      );

      const result = service.ensureContainerRunning('cloudflared', { composeFile: HUB_COMPOSE_FILE, profile: 'cloudflare' });

      await expect(result).rejects.toBeInstanceOf(ComposeCliUnavailableError);
      await expect(result).rejects.toThrow(/is not a docker command.*docker-compose ENOENT.*unknown flag: --env-file.*cli-plugins/s);
      expect(upCallsOf()).toHaveLength(0);
    });

    it('still restarts an existing container when no compose CLI works, and logs why its definition was not checked', async () => {
      const restart = vi.spyOn(service, 'restartContainer').mockResolvedValue(undefined);
      (child_process.spawn as any).mockImplementation((cmd: string) =>
        cmd === 'docker-compose' ? procErroring('spawn docker-compose ENOENT') : procClosing(1, "docker: 'compose' is not a docker command."),
      );

      await expect(service.ensureContainerRunning('cloudflared', { composeFile: HUB_COMPOSE_FILE, profile: 'cloudflare' })).resolves.toBeUndefined();

      expect(restart).toHaveBeenCalledWith('cloudflared');
      expect(loggerService.error).toHaveBeenCalledWith(expect.stringContaining('no Docker Compose CLI works in this Hub'));
    });

    it('brings the service up via a single docker compose up (up pulls on demand; no separate pull)', async () => {
      withComposePlugin(() => procClosing(0));

      await service.ensureContainerRunning('cloudflared', { composeFile: HUB_COMPOSE_FILE, profile: 'cloudflare' });

      const calls = (child_process.spawn as any).mock.calls as any[][];
      const upCalls = calls.filter((c) => Array.isArray(c[1]) && c[1].includes('up'));
      // Exactly one `up`, and no separate `pull` — `up` respects pull_policy itself,
      // so a cached/baked image starts with no registry round-trip.
      expect(upCalls.length).toBe(1);
      expect(calls.some((c) => Array.isArray(c[1]) && c[1].includes('pull'))).toBe(false);
      expect(upCalls[0][1]).toEqual(
        expect.arrayContaining(['compose', '--profile', 'cloudflare', 'up', 'cloudflared', '-d', '--no-build', '--no-deps']),
      );
    });

    it('retries compose up after a transient failure', async () => {
      (child_process.spawn as any)
        .mockImplementationOnce(() => procClosing(0)) // docker compose version probe
        .mockImplementationOnce(() => procClosing(1)) // up attempt 1 fails
        .mockImplementationOnce(() => procClosing(0)); // up attempt 2 succeeds

      await expect(service.ensureContainerRunning('cloudflared', { composeFile: HUB_COMPOSE_FILE, profile: 'cloudflare' })).resolves.toBeUndefined();

      const calls = (child_process.spawn as any).mock.calls as any[][];
      const upCalls = calls.filter((c) => Array.isArray(c[1]) && c[1].includes('up'));
      expect(upCalls.length).toBe(2);
    });

    it('rejects (with the exit code) after both up attempts exit non-zero', async () => {
      withComposePlugin(() => procClosing(1)); // every up attempt fails

      await expect(service.ensureContainerRunning('cloudflared', { composeFile: HUB_COMPOSE_FILE, profile: 'cloudflare' })).rejects.toThrow(/exit 1/);

      const calls = (child_process.spawn as any).mock.calls as any[][];
      const upCalls = calls.filter((c) => Array.isArray(c[1]) && c[1].includes('up'));
      expect(upCalls.length).toBe(2); // COMPOSE_OP_MAX_ATTEMPTS
    });

    it('rejects (and retries) when the child process fails to spawn', async () => {
      withComposePlugin(() => procErroring());

      await expect(service.ensureContainerRunning('cloudflared', { composeFile: HUB_COMPOSE_FILE, profile: 'cloudflare' })).rejects.toThrow(/ENOENT/);

      const calls = (child_process.spawn as any).mock.calls as any[][];
      const upCalls = calls.filter((c) => Array.isArray(c[1]) && c[1].includes('up'));
      expect(upCalls.length).toBe(2); // error is retried
    });

    it('on timeout, escalates SIGTERM→SIGKILL and rejects once the child exits (normal path)', async () => {
      vi.useFakeTimers();
      try {
        // Child ignores SIGTERM, exits on SIGKILL — so the `close` handler (not the backstop) rejects.
        const proc = procKilledOnSigkill();
        withComposePlugin(() => proc);

        const resultPromise = service.ensureContainerRunning('cloudflared', { composeFile: HUB_COMPOSE_FILE, profile: 'cloudflare' });
        const assertion = expect(resultPromise).rejects.toThrow(/timed out/);

        // Per attempt: 300s timeout → SIGTERM, +5s SIGKILL → child exits (null code) → close rejects 'timed out'.
        await vi.advanceTimersByTimeAsync(310_000); // attempt 1
        await vi.advanceTimersByTimeAsync(310_000); // attempt 2 → throw

        await assertion;
        expect(proc.kill).toHaveBeenCalledWith('SIGTERM');
        expect(proc.kill).toHaveBeenCalledWith('SIGKILL');
      } finally {
        vi.useRealTimers();
      }
    });

    it('unblocks via the hard backstop if a killed child never exits', async () => {
      vi.useFakeTimers();
      try {
        const hungUp = createMockSpawnProcess();
        hungUp.on = vi.fn().mockReturnValue(hungUp); // never emits close/error
        withComposePlugin(() => hungUp);

        const resultPromise = service.ensureContainerRunning('cloudflared', { composeFile: HUB_COMPOSE_FILE, profile: 'cloudflare' });
        const assertion = expect(resultPromise).rejects.toThrow(/timed out/);

        // Each attempt: 300s timeout → SIGTERM, +5s SIGKILL, +5s hard backstop reject (~310s), then retry.
        await vi.advanceTimersByTimeAsync(320_000); // attempt 1
        await vi.advanceTimersByTimeAsync(320_000); // attempt 2 → throw

        await assertion;
        // 2 attempts × (SIGTERM then SIGKILL), in order.
        expect(hungUp.kill).toHaveBeenCalledTimes(4);
        expect(hungUp.kill).toHaveBeenNthCalledWith(1, 'SIGTERM');
        expect(hungUp.kill).toHaveBeenNthCalledWith(2, 'SIGKILL');
        expect(hungUp.kill).toHaveBeenNthCalledWith(3, 'SIGTERM');
        expect(hungUp.kill).toHaveBeenNthCalledWith(4, 'SIGKILL');
      } finally {
        vi.useRealTimers();
      }
    });

    describe('removeContainer', () => {
      it('force-removes the container and reports success', async () => {
        (child_process.spawn as any).mockImplementation(() => procClosing(0));

        await expect(service.removeContainer('cloudflared')).resolves.toBe(true);

        expect(child_process.spawn).toHaveBeenCalledWith('docker', ['rm', '-f', 'cloudflared'], {});
      });

      it('counts a container that does not exist as removed', async () => {
        (child_process.spawn as any).mockImplementation(() => procClosing(1, 'Error response from daemon: No such container: cloudflared'));

        await expect(service.removeContainer('cloudflared')).resolves.toBe(true);
      });

      it('reports failure without throwing when Docker cannot remove it', async () => {
        (child_process.spawn as any).mockImplementation(() =>
          procClosing(1, 'Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?'),
        );

        await expect(service.removeContainer('cloudflared')).resolves.toBe(false);
      });
    });

    describe('readContainerLabel', () => {
      const LABEL = 'com.docker.compose.project.working_dir';
      const inspectAnswer = (code: number, stdout: string, stderr = '') => {
        const proc = createMockSpawnProcess();
        proc.on = vi.fn().mockImplementation((event, handler) => {
          if (event === 'close') {
            queueMicrotask(() => {
              if (stdout) proc.stdout.emit('data', Buffer.from(stdout));
              if (stderr) proc.stderr.emit('data', Buffer.from(stderr));
              handler(code);
            });
          }
          return proc;
        });
        return proc;
      };

      it("reads the label from the container's config", async () => {
        (child_process.spawn as any).mockImplementation(() => inspectAnswer(0, '/home/someone/.local/share/companion-hub\n'));

        await expect(dockerReadFacade.readContainerLabel('cloudflared', LABEL)).resolves.toEqual({
          found: true,
          value: '/home/someone/.local/share/companion-hub',
        });
        expect(child_process.spawn).toHaveBeenCalledWith('docker', [
          'inspect',
          '--type',
          'container',
          '--format',
          `{{ index .Config.Labels "${LABEL}" }}`,
          'cloudflared',
        ]);
      });

      it('reads a label the container does not have as null', async () => {
        (child_process.spawn as any).mockImplementation(() => inspectAnswer(0, '<no value>\n'));

        await expect(dockerReadFacade.readContainerLabel('cloudflared', LABEL)).resolves.toEqual({ found: true, value: null });
      });

      it('tells a missing container apart from Docker being unavailable', async () => {
        (child_process.spawn as any).mockImplementationOnce(() => inspectAnswer(1, '', 'Error: No such container: cloudflared'));
        await expect(dockerReadFacade.readContainerLabel('cloudflared', LABEL)).resolves.toEqual({ found: false });

        (child_process.spawn as any).mockImplementationOnce(() =>
          inspectAnswer(1, '', 'Cannot connect to the Docker daemon at unix:///var/run/docker.sock.'),
        );
        await expect(dockerReadFacade.readContainerLabel('cloudflared', LABEL)).resolves.toBeNull();
      });
    });
  });

  describe('removeAppDataDirAsRoot (privileged uninstall-remnant cleanup)', () => {
    const validUrn = 'ci-memory:ci-marketplace' as any;
    const inputs = { ciHubAppDataPath: undefined, appDataPath: undefined, rootFolderHost: '/host/root' };

    beforeEach(() => {
      configService.getConfig.mockReturnValue({ userSettings: {}, rootFolderHost: '/host/root' } as any);
      delete process.env.CI_HUB_APP_DATA_PATH;
      delete process.env.CI_HUB_CLEANUP_IMAGE;
    });

    afterEach(() => {
      delete process.env.CI_HUB_CLEANUP_IMAGE;
    });

    it('runs a root, no-network, --rm helper that mounts ONLY the app data dir and empties it', async () => {
      (child_process.spawn as any).mockReturnValue(createComposeProbeProcess(0));

      const hostDir = getAppDataHostPath(validUrn, inputs);
      const ok = await service.removeAppDataDirAsRoot(validUrn);

      expect(ok).toBe(true);
      expect(child_process.spawn).toHaveBeenCalledWith(
        'docker',
        [
          'run',
          '--rm',
          '--name',
          expect.stringMatching(/^ci-hub-helper-[0-9a-f]{12}$/),
          '--network',
          'none',
          '--user',
          '0:0',
          '-v',
          `${hostDir}:/target:rw`,
          'alpine:3.20',
          'find',
          '/target',
          '-mindepth',
          '1',
          '-delete',
        ],
        { stdio: 'pipe' },
      );
    });

    it('returns false when the helper container exits non-zero', async () => {
      (child_process.spawn as any).mockReturnValue(createComposeProbeProcess(1));

      await expect(service.removeAppDataDirAsRoot(validUrn)).resolves.toBe(false);
    });

    it('refuses (and never spawns) when the resolved path is not exactly {app-data-root}/{store}/{app}', async () => {
      // An unsafe app-name segment ('..') must be rejected by the guardrails.
      const ok = await service.removeAppDataDirAsRoot('..:ci-marketplace' as any);

      expect(ok).toBe(false);
      expect(child_process.spawn).not.toHaveBeenCalled();
    });

    it('honors the CI_HUB_CLEANUP_IMAGE override', async () => {
      process.env.CI_HUB_CLEANUP_IMAGE = 'busybox:1.36';
      (child_process.spawn as any).mockReturnValue(createComposeProbeProcess(0));

      await service.removeAppDataDirAsRoot(validUrn);

      expect(child_process.spawn).toHaveBeenCalledWith('docker', expect.arrayContaining(['busybox:1.36']), { stdio: 'pipe' });
    });

    it('empties the data folder of a custom app in the reserved _user store, which is where reset and uninstall look for it', async () => {
      (child_process.spawn as any).mockReturnValue(createComposeProbeProcess(0));
      const customUrn = 'my-compose:_user' as any;
      const hostDir = getAppDataHostPath(customUrn, inputs);

      await expect(service.removeAppDataDirAsRoot(customUrn)).resolves.toBe(true);

      expect(hostDir).toBe('/host/root/app-data/_user/my-compose');
      expect(child_process.spawn).toHaveBeenCalledWith(
        'docker',
        expect.arrayContaining(['-v', `${hostDir}:/target:rw`, 'find', '/target', '-mindepth', '1', '-delete']),
        { stdio: 'pipe' },
      );
    });

    it('still refuses a store that starts with an underscore when it is not the reserved _user store', async () => {
      await expect(service.removeAppDataDirAsRoot('my-compose:_other' as any)).resolves.toBe(false);
      expect(child_process.spawn).not.toHaveBeenCalled();
    });

    it('still refuses a traversal in the app name of a _user app', async () => {
      await expect(service.removeAppDataDirAsRoot('..:_user' as any)).resolves.toBe(false);
      expect(child_process.spawn).not.toHaveBeenCalled();
    });
  });

  describe('removeUserConfigDirAsRoot (privileged cleanup of a user config folder on uninstall)', () => {
    beforeEach(() => {
      configService.getConfig.mockReturnValue({ userSettings: {}, rootFolderHost: '/host/root' } as any);
      appFilesManager.isUserConfigDirPlainFolder.mockResolvedValue(true);
      delete process.env.CI_HUB_CLEANUP_IMAGE;
    });

    it("mounts only the app's user config folder and empties it as root, with no network", async () => {
      (child_process.spawn as any).mockReturnValue(createComposeProbeProcess(0));

      await expect(service.removeUserConfigDirAsRoot('my-compose:_user' as any)).resolves.toBe(true);

      expect(child_process.spawn).toHaveBeenCalledWith(
        'docker',
        [
          'run',
          '--rm',
          '--name',
          expect.stringMatching(/^ci-hub-helper-[0-9a-f]{12}$/),
          '--network',
          'none',
          '--user',
          '0:0',
          '-v',
          '/host/root/user-config/_user/my-compose:/target:rw',
          'alpine:3.20',
          'find',
          '/target',
          '-mindepth',
          '1',
          '-delete',
        ],
        { stdio: 'pipe' },
      );
    });

    it('returns false when the helper container exits non-zero', async () => {
      (child_process.spawn as any).mockReturnValue(createComposeProbeProcess(1));

      await expect(service.removeUserConfigDirAsRoot('ci-memory:ci-marketplace' as any)).resolves.toBe(false);
    });

    // It runs after the data's helper in one uninstall, so it gets what is left of that command's time.
    it('starts no helper once the uninstall has used up its time', async () => {
      await expect(service.removeUserConfigDirAsRoot('my-compose:_user' as any, AppCommandDeadline.after(0))).resolves.toBe(false);
      expect(child_process.spawn).not.toHaveBeenCalled();
    });

    it.each([
      ['a traversal in the app name', '..:ci-marketplace'],
      ['a traversal in the store', 'my-compose:..'],
      ['a store with a leading underscore other than _user', 'my-compose:_other'],
    ])('refuses %s and runs nothing', async (_case, urn) => {
      await expect(service.removeUserConfigDirAsRoot(urn as any)).resolves.toBe(false);
      expect(child_process.spawn).not.toHaveBeenCalled();
    });

    // Docker follows a link in a mount's source on the host, so root would empty the link's target.
    it('refuses a user config folder or a store folder that is a link and runs nothing', async () => {
      appFilesManager.isUserConfigDirPlainFolder.mockResolvedValue(false);

      await expect(service.removeUserConfigDirAsRoot('my-compose:_user' as any)).resolves.toBe(false);
      expect(appFilesManager.isUserConfigDirPlainFolder).toHaveBeenCalledWith('my-compose:_user');
      expect(child_process.spawn).not.toHaveBeenCalled();
    });

    it.each([
      ['relative', 'relative/root'],
      ['the file system root', '/'],
      ['unset', ''],
    ])('refuses a root folder on the host that is %s', async (_case, rootFolderHost) => {
      configService.getConfig.mockReturnValue({ userSettings: {}, rootFolderHost } as any);

      await expect(service.removeUserConfigDirAsRoot('my-compose:_user' as any)).resolves.toBe(false);
      expect(child_process.spawn).not.toHaveBeenCalled();
    });
  });

  describe('privileged snapshot helpers (restore and remove a root-owned data snapshot)', () => {
    const urn = 'test-app:test-store' as any;
    const snapshotId = 'pre-update-test-app-1792500000000';
    const hostAppData = getAppDataHostPath(urn, { ciHubAppDataPath: undefined, appDataPath: undefined, rootFolderHost: '/host/root' });
    const hostSnapshot = `/host/root/backups/.pre-update-snapshots/test-store/test-app/${snapshotId}`;

    beforeEach(() => {
      configService.getConfig.mockReturnValue({ userSettings: {}, rootFolderHost: '/host/root' } as any);
      delete process.env.CI_HUB_APP_DATA_PATH;
      delete process.env.CI_HUB_CLEANUP_IMAGE;
      (child_process.spawn as any).mockReturnValue(createComposeProbeProcess(0));
    });

    it('copies the data of a custom app in the reserved _user store into its snapshot, the way a store app is copied', async () => {
      const customUrn = 'my-compose:_user' as any;
      const customSnapshot = 'pre-update-my-compose-1792500000000';

      await expect(service.copyAppDataDirAsRoot(customUrn, customSnapshot)).resolves.toBe(true);

      expect(child_process.spawn).toHaveBeenCalledWith(
        'docker',
        expect.arrayContaining([
          '-v',
          '/host/root/app-data/_user/my-compose:/src:ro',
          '-v',
          `/host/root/backups/.pre-update-snapshots/_user/my-compose/${customSnapshot}/app-data:/dest:rw`,
          'cp',
          '-a',
          '/src/.',
          '/dest/',
        ]),
        { stdio: 'pipe' },
      );
    });

    it('restores by emptying the data folder and copying the snapshot over it, both mounts confined to this app', async () => {
      await expect(service.restoreAppDataDirAsRoot(urn, snapshotId)).resolves.toBe(true);

      expect(child_process.spawn).toHaveBeenCalledWith(
        'docker',
        [
          'run',
          '--rm',
          '--name',
          expect.stringMatching(/^ci-hub-helper-[0-9a-f]{12}$/),
          '--network',
          'none',
          '--user',
          '0:0',
          '-v',
          `${hostSnapshot}/app-data:/src:ro`,
          '-v',
          `${hostAppData}:/dest:rw`,
          'alpine:3.20',
          'sh',
          '-c',
          'find /dest -mindepth 1 -delete && cp -a /src/. /dest/',
        ],
        { stdio: 'pipe' },
      );
    });

    it('removes a snapshot by emptying only its own folder', async () => {
      await expect(service.removeSnapshotDirAsRoot(urn, snapshotId)).resolves.toBe(true);

      expect(child_process.spawn).toHaveBeenCalledWith(
        'docker',
        [
          'run',
          '--rm',
          '--name',
          expect.stringMatching(/^ci-hub-helper-[0-9a-f]{12}$/),
          '--network',
          'none',
          '--user',
          '0:0',
          '-v',
          `${hostSnapshot}:/target:rw`,
          'alpine:3.20',
          'find',
          '/target',
          '-mindepth',
          '1',
          '-delete',
        ],
        { stdio: 'pipe' },
      );
    });

    it('reports a helper that exits non-zero as a failure', async () => {
      (child_process.spawn as any).mockReturnValue(createComposeProbeProcess(1));

      await expect(service.restoreAppDataDirAsRoot(urn, snapshotId)).resolves.toBe(false);
    });

    it('honours the CI_HUB_CLEANUP_IMAGE override', async () => {
      process.env.CI_HUB_CLEANUP_IMAGE = 'busybox:1.36';

      await service.copyAppDataDirAsRoot(urn, snapshotId);

      expect(child_process.spawn).toHaveBeenCalledWith('docker', expect.arrayContaining(['busybox:1.36']), { stdio: 'pipe' });
    });

    // The ids are recomputed from the URN and the snapshot id; nothing a caller sends reaches a mount.
    it.each([
      ['a snapshot id that climbs out of the snapshot folder', urn, 'pre-update-x-1/../../../etc'],
      ['a snapshot id that is not one this service made', urn, 'anything'],
      ['an app name that is not a plain name', '..:test-store' as any, snapshotId],
      ['a store that is not a plain name', 'test-app:..' as any, snapshotId],
    ])('refuses (and never spawns) for %s', async (_name, u, id) => {
      await expect(service.copyAppDataDirAsRoot(u, id)).resolves.toBe(false);
      await expect(service.restoreAppDataDirAsRoot(u, id)).resolves.toBe(false);
      await expect(service.removeSnapshotDirAsRoot(u, id)).resolves.toBe(false);

      expect(child_process.spawn).not.toHaveBeenCalled();
    });

    it('refuses when the Hub has no absolute root folder on the host to put the snapshot under', async () => {
      configService.getConfig.mockReturnValue({ userSettings: {}, rootFolderHost: '' } as any);

      await expect(service.copyAppDataDirAsRoot(urn, snapshotId)).resolves.toBe(false);

      expect(child_process.spawn).not.toHaveBeenCalled();
    });
  });

  // A backup of a database's data: the Hub cannot read it, so root archives it with its owners, and a
  // restore of that backup puts them back as root.
  describe('backup and restore of data the Hub cannot read', () => {
    const urn = 'kimai:ci-marketplace' as any;
    const hostAppData = getAppDataHostPath(urn, { ciHubAppDataPath: undefined, appDataPath: undefined, rootFolderHost: '/host/root' });
    const hostStaging = '/host/root/backups/.backup-staging/ci-marketplace/kimai/backup-kimai-1792500000000';
    const helperName = expect.stringMatching(/^ci-hub-helper-[0-9a-f]{12}$/);

    beforeEach(() => {
      configService.getConfig.mockReturnValue({ userSettings: {}, rootFolderHost: '/host/root' } as any);
      delete process.env.CI_HUB_APP_DATA_PATH;
      delete process.env.CI_HUB_CLEANUP_IMAGE;
      filesystemService.createDirectory.mockResolvedValue(true);
      vi.spyOn(process, 'getuid').mockReturnValue(1000);
      vi.spyOn(process, 'getgid').mockReturnValue(1000);
      vi.spyOn(Date, 'now').mockReturnValue(1792500000000);
      (child_process.spawn as any).mockReturnValue(createComposeProbeProcess(0));
    });

    afterEach(() => {
      vi.restoreAllMocks();
    });

    it('makes the staging folder and its data mount point as the Hub', async () => {
      await expect(service.createBackupStagingDir(urn)).resolves.toEqual({
        id: 'backup-kimai-1792500000000',
        dir: '/data/backups/.backup-staging/ci-marketplace/kimai/backup-kimai-1792500000000',
      });
      expect(filesystemService.createDirectory).toHaveBeenCalledWith(
        '/data/backups/.backup-staging/ci-marketplace/kimai/backup-kimai-1792500000000/stage/app-data',
      );
      expect(filesystemService.createDirectory).toHaveBeenCalledWith(
        '/data/backups/.backup-staging/ci-marketplace/kimai/backup-kimai-1792500000000/out',
      );
      expect(child_process.spawn).not.toHaveBeenCalled();
    });

    it.skipIf(process.platform === 'win32')('refuses an ambiguous archive list instead of silently splitting a filename in two', async () => {
      await service.archiveBackupAsRoot(urn, 'backup-kimai-1792500000000');
      const script = (child_process.spawn as any).mock.calls[0][1][17] as string;
      const { spawnSync } = await vi.importActual<typeof import('node:child_process')>('node:child_process');
      const realFs = await vi.importActual<typeof import('node:fs')>('node:fs');
      const staging = realFs.mkdtempSync(path.join(os.tmpdir(), 'hub-archive-list-'));
      try {
        realFs.mkdirSync(path.join(staging, 'stage/app-data'), { recursive: true });
        realFs.writeFileSync(path.join(staging, 'stage/app-data/backups-photo'), 'one');
        realFs.writeFileSync(path.join(staging, 'stage/notes'), 'two');
        const listing = script.split('tar -czf')[0].replace('cd /stage', 'cd stage').replaceAll('/tmp/entries', '../entries');
        // Run the helper up to tar. The two lines of the extra name are both files that exist.
        const run = () => spawnSync('sh', ['-c', listing], { cwd: staging, encoding: 'utf8' });
        expect(run().status).toBe(0);
        realFs.writeFileSync(path.join(staging, 'stage/app-data/backups-photo\nnotes'), 'three');
        const failed = run();
        expect(failed.status).not.toBe(0);
        expect(failed.stderr).toContain('newline');
      } finally {
        realFs.rmSync(staging, { recursive: true, force: true });
      }
    });

    it('archives as root with numeric owners, the data read-only, special files and backups folders left out', async () => {
      await expect(service.archiveBackupAsRoot(urn, 'backup-kimai-1792500000000')).resolves.toBe(
        '/data/backups/.backup-staging/ci-marketplace/kimai/backup-kimai-1792500000000/out/backup.tar.gz',
      );

      const args = (child_process.spawn as any).mock.calls[0][1] as string[];
      expect(args.slice(0, 15)).toEqual([
        'run',
        '--rm',
        '--name',
        helperName,
        '--network',
        'none',
        '--user',
        '0:0',
        '-v',
        `${hostStaging}/stage:/stage:ro`,
        '-v',
        `${hostAppData}:/stage/app-data:ro`,
        '-v',
        `${hostStaging}/out:/out:rw`,
        'alpine:3.20',
      ]);
      const script = args[17] as string;
      expect(script).toContain('! -type b ! -type c ! -type p ! -type s');
      // The hard-link check, the archive and the byte count must walk the same folders.
      expect(script.match(/-type d -name backups -prune/g)).toHaveLength(3);
      expect(script).not.toContain('*backups*');
      expect(script).toContain('tar -czf /out/backup.tar.gz --numeric-owner --no-recursion -T /tmp/entries');
      // The figure is the count of the gzip tar starts, not tar's own: tar's ran at two to three times the data.
      expect(script).toContain('/proc/$pid/task/$pid/children');
      expect(script).toContain('"/proc/$c/io"');
      expect(script).not.toContain('"/proc/$pid/io"');
      expect(script).toContain('chown "$1" /out/backup.tar.gz');
      expect(args.slice(18)).toEqual(['sh', '1000:1000']);
    });

    // tar keeps hard links as links and a restore refuses them, so such a backup could never go back.
    it('fails the backup on hard-linked data instead of writing one a restore refuses', async () => {
      await service.archiveBackupAsRoot(urn, 'backup-kimai-1792500000000');

      const script = ((child_process.spawn as any).mock.calls[0][1] as string[])[17] as string;
      expect(script).toContain('\\( -type f -o -type l \\) -links +1 -print');
      expect(script.indexOf('-links +1')).toBeLessThan(script.indexOf('tar -czf'));
    });

    it('SECURITY: keeps the archive of data closed to other users closed to them too', async () => {
      await service.archiveBackupAsRoot(urn, 'backup-kimai-1792500000000');

      const script = ((child_process.spawn as any).mock.calls[0][1] as string[])[17] as string;
      expect(script).toContain('chmod 600 /out/backup.tar.gz');
    });

    describe("moving entries of the app's data", () => {
      const renames = [
        ['data/db', 'data/app/db'],
        ['data/it is $(mine)', 'older-data-2026-12-24/data/app/it is $(mine)'],
      ] as const;
      const helperArgs = () => (child_process.spawn as any).mock.calls[0][1] as string[];

      it("runs as root, without a network, over this app's data folder alone", async () => {
        await expect(service.renameInAppDataDirAsRoot(urn, renames)).resolves.toBe(true);

        const args = helperArgs();
        expect(args.slice(0, 11)).toEqual([
          'run',
          '--rm',
          '--name',
          helperName,
          '--network',
          'none',
          '--user',
          '0:0',
          '-v',
          `${hostAppData}:/data:rw`,
          'alpine:3.20',
        ]);
        // The paths are arguments of a script that names none of them.
        expect(args.slice(14)).toEqual(['sh', ...renames.flat().map((relative) => `/data/${relative}`)]);
        expect(args[13]).not.toContain('data');
      });

      it('answers false when the helper fails, or the folder on the host cannot be worked out', async () => {
        (child_process.spawn as any).mockReturnValue(createComposeProbeProcess(1));
        await expect(service.renameInAppDataDirAsRoot(urn, renames)).resolves.toBe(false);

        (child_process.spawn as any).mockClear();
        configService.getConfig.mockReturnValue({ userSettings: {}, rootFolderHost: '' } as any);
        await expect(service.renameInAppDataDirAsRoot(urn, renames)).resolves.toBe(false);
        expect(child_process.spawn).not.toHaveBeenCalled();
      });

      it.skipIf(process.platform === 'win32')(
        'its script renames in order, replaces an empty folder, and stops at anything else in the way',
        async () => {
          const realFs = await vi.importActual<typeof import('node:fs')>('node:fs');
          const { spawnSync } = await vi.importActual<typeof import('node:child_process')>('node:child_process');
          await service.renameInAppDataDirAsRoot(urn, renames);
          const root = realFs.mkdtempSync(path.join((await vi.importActual<typeof import('node:os')>('node:os')).tmpdir(), 'ci-hub-rename-'));
          try {
            const run = () =>
              spawnSync(
                'sh',
                helperArgs()
                  .slice(12)
                  .map((arg) => arg.replace(/^\/data\//, `${root}/`)),
              ).status;
            const read = (relative: string) => realFs.readFileSync(path.join(root, relative), 'utf8');
            const write = (relative: string, content: string) => {
              realFs.mkdirSync(path.dirname(path.join(root, relative)), { recursive: true });
              realFs.writeFileSync(path.join(root, relative), content);
            };
            write('data/db/file', 'db');
            write('data/it is $(mine)', 'mine');
            realFs.mkdirSync(path.join(root, 'data/app/db'), { recursive: true });

            expect(run()).toBe(0);
            expect(read('data/app/db/file')).toBe('db');
            expect(read('older-data-2026-12-24/data/app/it is $(mine)')).toBe('mine');
            expect(realFs.readdirSync(path.join(root, 'data'))).toEqual(['app']);

            write('data/db/file', 'another');
            write('data/it is $(mine)', 'another');
            expect(run()).not.toBe(0);
            expect([read('data/db/file'), read('data/app/db/file')]).toEqual(['another', 'db']);
            expect([read('data/it is $(mine)'), read('older-data-2026-12-24/data/app/it is $(mine)')]).toEqual(['another', 'mine']);
          } finally {
            realFs.rmSync(root, { recursive: true, force: true });
          }
        },
      );
    });

    it('says the helper cannot run for an app whose host folders cannot be worked out, without asking Docker', async () => {
      configService.getConfig.mockReturnValue({ userSettings: {}, rootFolderHost: '' } as any);

      await expect(service.privilegedHelperAvailable(urn)).resolves.toBe(false);
      expect(child_process.spawn).not.toHaveBeenCalled();
    });

    it('makes a restore staging folder for the archive root will read', async () => {
      await expect(service.createRestoreStagingDir(urn)).resolves.toEqual({
        id: 'backup-kimai-1792500000000',
        dir: '/data/backups/.backup-staging/ci-marketplace/kimai/backup-kimai-1792500000000',
        archive: '/data/backups/.backup-staging/ci-marketplace/kimai/backup-kimai-1792500000000/in/backup.tar.gz',
      });
      expect(filesystemService.createDirectory).toHaveBeenCalledWith(
        '/data/backups/.backup-staging/ci-marketplace/kimai/backup-kimai-1792500000000/in',
      );
      expect(child_process.spawn).not.toHaveBeenCalled();
    });

    it('extracts only the data member of the staged archive as root, keeping owners and dropping setuid, setgid and special files', async () => {
      await expect(service.extractBackupAppDataAsRoot(urn, 'backup-kimai-1792500000000', './app-data')).resolves.toBe(true);

      expect(child_process.spawn).toHaveBeenCalledWith(
        'docker',
        [
          'run',
          '--rm',
          '--name',
          helperName,
          '--network',
          'none',
          '--user',
          '0:0',
          '-v',
          `${hostStaging}/in:/in:ro`,
          '-v',
          `${hostAppData}:/x/app-data:rw`,
          '-v',
          `${hostStaging}/progress-out:/p:rw`,
          'alpine:3.20',
          'sh',
          '-c',
          'tar -C /x -xpf /in/backup.tar.gz --numeric-owner "$1" & pid=$!; ' +
            // Followed from the background, so nothing about the figure can fail the restore.
            `( while kill -0 "$pid" 2>/dev/null; do r=$(sed -n "s/^rchar: //p" "/proc/$pid/io" 2>/dev/null) || r=""; if [ -n "$r" ]; then echo "$r $3" > "/p/progress.tmp" && mv -f "/p/progress.tmp" "/p/progress"; fi; sleep 2; done ) >/dev/null 2>&1 & wait "$pid"; status=$?; ` +
            'find /x/app-data \\( -type b -o -type c -o -type p -o -type s \\) -delete || status=1; ' +
            'find /x/app-data -type f \\( -perm -4000 -o -perm -2000 \\) -exec chmod ug-s {} + || status=1; ' +
            // The folder is the Hub's, whatever uid the archive gave it.
            'chown "$2" /x/app-data || status=1; ' +
            'exit $status',
          'sh',
          './app-data',
          '1000:1000',
          '0',
        ],
        { stdio: 'pipe' },
      );
    });

    it.each([
      ['a member that is not the data folder', 'backup-kimai-1792500000000', 'app'],
      ['a member that climbs', 'backup-kimai-1792500000000', '../app-data'],
      ['a staging id that climbs out of the staging folder', 'backup-kimai-1/../../../kimai', 'app-data'],
      ['a staging id that is not one this service made', 'anything', 'app-data'],
    ])('refuses to extract %s, and never spawns', async (_name, stagingId, member) => {
      await expect(service.extractBackupAppDataAsRoot(urn, stagingId, member)).resolves.toBe(false);
      expect(child_process.spawn).not.toHaveBeenCalled();
    });

    it('refuses (and never spawns) for an app name that is not a plain name', async () => {
      await expect(service.createBackupStagingDir('..:ci-marketplace' as any)).resolves.toBeNull();
      await expect(service.createRestoreStagingDir('..:ci-marketplace' as any)).resolves.toBeNull();
      await expect(service.archiveBackupAsRoot('..:ci-marketplace' as any, 'backup-x-1')).resolves.toBeNull();
      expect(child_process.spawn).not.toHaveBeenCalled();
    });

    it('removes the helper container when the CLI hits its time limit', async () => {
      vi.useFakeTimers();
      const hung = createMockSpawnProcess();
      hung.on = vi.fn().mockReturnValue(hung);
      (child_process.spawn as any).mockReturnValueOnce(hung).mockReturnValue(createComposeProbeProcess(0));

      const pending = service.archiveBackupAsRoot(urn, 'backup-kimai-1792500000000');
      await vi.advanceTimersByTimeAsync(30 * 60_000 + 1);
      vi.useRealTimers();

      await expect(pending).resolves.toBeNull();
      const name = ((child_process.spawn as any).mock.calls[0][1] as string[])[3];
      expect(child_process.spawn).toHaveBeenLastCalledWith('docker', ['rm', '-f', name], { stdio: 'pipe' });
    });

    // The helpers of one restore share a budget that ends inside the app queue's wait.
    it('gives a helper only what is left of the command budget, and removes it when that runs out', async () => {
      vi.useFakeTimers();
      const hung = createMockSpawnProcess();
      hung.on = vi.fn().mockReturnValue(hung);
      (child_process.spawn as any).mockReturnValueOnce(hung).mockReturnValue(createComposeProbeProcess(0));

      const pending = service.removeAppDataDirAsRoot(urn, AppCommandDeadline.after(10_000));
      await vi.advanceTimersByTimeAsync(10_001);
      vi.useRealTimers();

      await expect(pending).resolves.toBe(false);
      const name = ((child_process.spawn as any).mock.calls[0][1] as string[])[3];
      expect(child_process.spawn).toHaveBeenLastCalledWith('docker', ['rm', '-f', name], { stdio: 'pipe' });
    });

    // Removed at the limit, the extract never got to its own strip of what it had written.
    it('strips setuid and setgid bits and special files from what an extract wrote before its budget ran out', async () => {
      vi.useFakeTimers();
      const hung = createMockSpawnProcess();
      hung.on = vi.fn().mockReturnValue(hung);
      (child_process.spawn as any).mockReturnValueOnce(hung).mockReturnValue(createComposeProbeProcess(0));

      const pending = service.extractBackupAppDataAsRoot(urn, 'backup-kimai-1792500000000', './app-data', AppCommandDeadline.after(10_000));
      await vi.advanceTimersByTimeAsync(10_001);
      vi.useRealTimers();

      await expect(pending).resolves.toBe(false);
      const calls = (child_process.spawn as any).mock.calls.map((call: unknown[]) => call[1] as string[]);
      expect(calls[1]).toEqual(['rm', '-f', calls[0][3]]);
      const strip = calls[2];
      expect(strip).toEqual(expect.arrayContaining(['-v', `${hostAppData}:/x/app-data:rw`]));
      expect(strip).not.toContain(`${hostStaging}/in:/in:ro`);
      expect(strip.at(-1)).toContain('-perm -4000 -o -perm -2000');
      expect(strip.at(-1)).toContain('-type b -o -type c -o -type p -o -type s');
    });

    it('runs no second helper after an extract that failed in time', async () => {
      (child_process.spawn as any).mockReset();
      (child_process.spawn as any).mockReturnValue(createComposeProbeProcess(1));

      await expect(
        service.extractBackupAppDataAsRoot(urn, 'backup-kimai-1792500000000', './app-data', AppCommandDeadline.after(60_000)),
      ).resolves.toBe(false);

      expect(child_process.spawn).toHaveBeenCalledTimes(1);
    });

    // An update's rollback from a snapshot passes the update's deadline: a copy that ran its own 30
    // minutes went on writing data after the reply was due.
    it('gives a snapshot restore only what is left of the deadline, removes it then and says why', async () => {
      vi.useFakeTimers();
      const hung = createMockSpawnProcess();
      hung.on = vi.fn().mockReturnValue(hung);
      (child_process.spawn as any).mockReturnValueOnce(hung).mockReturnValue(createComposeProbeProcess(0));

      const pending = service.restoreAppDataDirAsRoot(urn, 'pre-update-kimai-1792500000000', AppCommandDeadline.after(10_000));
      await vi.advanceTimersByTimeAsync(10_001);
      vi.useRealTimers();

      await expect(pending).resolves.toBe(false);
      const name = ((child_process.spawn as any).mock.calls[0][1] as string[])[3];
      expect(child_process.spawn).toHaveBeenLastCalledWith('docker', ['rm', '-f', name], { stdio: 'pipe' });
      expect(loggerService.error).toHaveBeenCalledWith(expect.stringContaining('ran out of time restoring'));
      expect(loggerService.error).toHaveBeenCalledWith(expect.stringContaining('The snapshot is kept at'));
    });

    it('starts no snapshot helper once the deadline is used up and keeps 30 minutes without one', async () => {
      const deadline = AppCommandDeadline.after(0);

      await expect(service.restoreAppDataDirAsRoot(urn, 'pre-update-kimai-1792500000000', deadline)).resolves.toBe(false);
      await expect(service.removeSnapshotDirAsRoot(urn, 'pre-update-kimai-1792500000000', deadline)).resolves.toBe(false);
      await expect(service.copyAppDataDirAsRoot(urn, 'pre-update-kimai-1792500000000', deadline)).resolves.toBe(false);
      expect(child_process.spawn).not.toHaveBeenCalled();

      vi.useFakeTimers();
      const hung = createMockSpawnProcess();
      hung.on = vi.fn().mockReturnValue(hung);
      (child_process.spawn as any).mockReturnValueOnce(hung).mockReturnValue(createComposeProbeProcess(0));
      let settled = false;
      const pending = service.restoreAppDataDirAsRoot(urn, 'pre-update-kimai-1792500000000').then((ok) => {
        settled = true;
        return ok;
      });
      await vi.advanceTimersByTimeAsync(29 * 60_000);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(60_001);
      vi.useRealTimers();
      await expect(pending).resolves.toBe(false);
    });

    it('starts no helper once the command budget is used up', async () => {
      const deadline = AppCommandDeadline.after(0);

      await expect(service.removeAppDataDirAsRoot(urn, deadline)).resolves.toBe(false);
      await expect(service.extractBackupAppDataAsRoot(urn, 'backup-kimai-1792500000000', './app-data', deadline)).resolves.toBe(false);
      expect(child_process.spawn).not.toHaveBeenCalled();
    });

    it('says the helper can run when its image is here, and pulls it when it is not', async () => {
      await expect(service.privilegedHelperAvailable()).resolves.toBe(true);
      expect(child_process.spawn).toHaveBeenCalledWith('docker', ['image', 'inspect', 'alpine:3.20'], { stdio: 'pipe' });

      (child_process.spawn as any).mockReset();
      (child_process.spawn as any).mockReturnValueOnce(createComposeProbeProcess(1)).mockReturnValueOnce(createComposeProbeProcess(1));
      await expect(service.privilegedHelperAvailable()).resolves.toBe(false);
      expect(child_process.spawn).toHaveBeenLastCalledWith('docker', ['pull', 'alpine:3.20'], { stdio: 'pipe' });
    });
  });

  describe('createPreUpdateVolumeSnapshot', () => {
    const testUrn = 'test-app:test-store' as any;

    beforeEach(() => {
      appFilesManager.getAppPaths.mockReturnValue({
        appDataDir: '/data/app-data/test-store/test-app',
        appInstalledDir: '/data/apps/test-store/test-app',
      } as any);
      dockerode.listContainers.mockResolvedValue([]);
      dockerode.listVolumes.mockResolvedValue({ Volumes: [] } as any);
      // The data folder goes through copyDirectoryDetailed so a permission failure can be told from a full disk.
      filesystemService.copyDirectoryDetailed.mockResolvedValue({ copied: true, permissionDenied: false });
      configService.getConfig.mockReturnValue({ userSettings: {}, rootFolderHost: '/host/root' } as any);
      delete process.env.CI_HUB_APP_DATA_PATH;
      delete process.env.CI_HUB_CLEANUP_IMAGE;
    });

    it('snapshots app data directory and registers docker volumes when data exists', async () => {
      filesystemService.pathExists.mockResolvedValue(true);
      filesystemService.createDirectory.mockResolvedValue(true);
      filesystemService.copyDirectory.mockResolvedValue(true);

      dockerode.listContainers.mockResolvedValue([
        {
          Id: 'c1',
          Mounts: [
            {
              Type: 'volume',
              Name: 'test-app_dbdata',
              Source: '/var/lib/docker/volumes/test-app_dbdata/_data',
              Destination: '/var/lib/postgresql/data',
            },
          ],
        } as any,
      ]);

      dockerode.listVolumes.mockResolvedValue({
        Volumes: [
          {
            Name: 'test-app_dbdata',
            Mountpoint: '/var/lib/docker/volumes/test-app_dbdata/_data',
          } as any,
        ],
      } as any);

      const result = await service.createPreUpdateVolumeSnapshot(testUrn);

      expect(result.success).toBe(true);
      expect(result.appUrn).toBe(testUrn);
      expect(result.snapshotPath).toContain('snapshots');
      expect(filesystemService.createDirectory).toHaveBeenCalled();
      expect(filesystemService.copyDirectoryDetailed).toHaveBeenCalledWith(
        '/data/app-data/test-store/test-app',
        expect.stringContaining('snapshots'),
      );
      expect(result.volumes.some((v) => v.type === 'bind')).toBe(true);
      expect(result.volumes.some((v) => v.name === 'test-app_dbdata')).toBe(true);
    });

    it('succeeds gracefully when app data directory does not exist yet', async () => {
      filesystemService.pathExists.mockResolvedValue(false);

      const result = await service.createPreUpdateVolumeSnapshot(testUrn);

      expect(result.success).toBe(true);
      expect(result.snapshotPath).toBeUndefined();
      expect(filesystemService.copyDirectory).not.toHaveBeenCalled();
    });

    it('also snapshots the installed app files dir, so a rollback can restore the previous compose/version too', async () => {
      filesystemService.pathExists.mockResolvedValue(true);
      filesystemService.createDirectory.mockResolvedValue(true);
      filesystemService.copyDirectory.mockResolvedValue(true);

      const result = await service.createPreUpdateVolumeSnapshot(testUrn);

      expect(result.appFilesSnapshotPath).toContain('snapshots');
      expect(filesystemService.copyDirectory).toHaveBeenCalledWith('/data/apps/test-store/test-app', expect.stringContaining('snapshots'));
    });

    it('skips the data folder when asked, since a backup already holds it', async () => {
      filesystemService.pathExists.mockResolvedValue(true);
      filesystemService.createDirectory.mockResolvedValue(true);
      filesystemService.copyDirectory.mockResolvedValue(true);

      const result = await service.createPreUpdateVolumeSnapshot(testUrn, { includeData: false });

      expect(result.success).toBe(true);
      expect(result.snapshotPath).toBeUndefined();
      expect(result.appFilesSnapshotPath).toContain('snapshots');
      expect(filesystemService.copyDirectory).toHaveBeenCalledTimes(1);
      expect(filesystemService.copyDirectory).toHaveBeenCalledWith('/data/apps/test-store/test-app', expect.stringContaining('snapshots'));
    });

    it('names the folder holding everything it wrote, so the whole snapshot can be removed at once', async () => {
      filesystemService.pathExists.mockResolvedValue(true);
      filesystemService.createDirectory.mockResolvedValue(true);
      filesystemService.copyDirectory.mockResolvedValue(true);

      const result = await service.createPreUpdateVolumeSnapshot(testUrn);

      expect(result.snapshotBaseDir).toBeDefined();
      expect(result.snapshotPath?.startsWith(result.snapshotBaseDir as string)).toBe(true);
      expect(result.appFilesSnapshotPath?.startsWith(result.snapshotBaseDir as string)).toBe(true);
    });

    // `copyDirectory` reports ENOSPC and EACCES by returning false. Reading that as success handed a
    // half-copied folder to a rollback, which then restored it over the app.
    it.each([
      ['the data folder', '/data/app-data/test-store/test-app'],
      ['the installed files', '/data/apps/test-store/test-app'],
    ])('is not a success when copying %s fails, and removes what it wrote', async (_name, failingSource) => {
      filesystemService.pathExists.mockResolvedValue(true);
      filesystemService.createDirectory.mockResolvedValue(true);
      filesystemService.removeDirectory.mockResolvedValue(true);
      filesystemService.copyDirectory.mockImplementation(async (source: string) => source !== failingSource);
      filesystemService.copyDirectoryDetailed.mockImplementation(async (source: string) => ({
        copied: source !== failingSource,
        permissionDenied: false,
      }));

      const result = await service.createPreUpdateVolumeSnapshot(testUrn);

      expect(result.success).toBe(false);
      expect(result.error).toContain('Could not copy');
      expect(result.appFilesSnapshotPath).toBeUndefined();
      expect(filesystemService.removeDirectory).toHaveBeenCalledWith(expect.stringContaining('snapshots'));
      // Not a permission failure, so root would not fix it and no privileged helper is started.
      expect(child_process.spawn).not.toHaveBeenCalled();
    });

    // The failure that stopped every app update on a native-Linux Hub: /data is root-owned and only its
    // subfolders are mounted, so a folder made directly under it was refused. `backups` is mounted.
    it('writes the snapshot under backups/.pre-update-snapshots, a folder the Hub can create', async () => {
      filesystemService.pathExists.mockResolvedValue(true);
      filesystemService.createDirectory.mockResolvedValue(true);
      filesystemService.copyDirectory.mockResolvedValue(true);

      const result = await service.createPreUpdateVolumeSnapshot(testUrn);

      expect(result.snapshotBaseDir).toMatch(/^\/data\/backups\/\.pre-update-snapshots\/test-store\/test-app\/pre-update-test-app-\d+$/);
      expect(result.snapshotBaseDir).not.toMatch(/^\/data\/snapshots/);
    });

    describe('data the Hub cannot read (a database owned by another user)', () => {
      const hostAppData = getAppDataHostPath(testUrn, { ciHubAppDataPath: undefined, appDataPath: undefined, rootFolderHost: '/host/root' });

      beforeEach(() => {
        filesystemService.pathExists.mockResolvedValue(true);
        filesystemService.createDirectory.mockResolvedValue(true);
        filesystemService.removeDirectory.mockResolvedValue(true);
        filesystemService.copyDirectory.mockResolvedValue(true);
        filesystemService.copyDirectoryDetailed.mockResolvedValue({ copied: false, permissionDenied: true });
      });

      it('copies the data as root through the hardened helper, keeping owners, and records that it did', async () => {
        (child_process.spawn as any).mockReturnValue(createComposeProbeProcess(0));

        const result = await service.createPreUpdateVolumeSnapshot(testUrn);

        expect(result.success).toBe(true);
        expect(result.dataSnapshotCopiedAsRoot).toBe(true);
        expect(result.snapshotPath).toBeDefined();
        expect(child_process.spawn).toHaveBeenCalledTimes(1);
        expect(child_process.spawn).toHaveBeenCalledWith(
          'docker',
          [
            'run',
            '--rm',
            '--name',
            expect.stringMatching(/^ci-hub-helper-[0-9a-f]{12}$/),
            '--network',
            'none',
            '--user',
            '0:0',
            '-v',
            `${hostAppData}:/src:ro`,
            '-v',
            `/host/root/backups/.pre-update-snapshots/test-store/test-app/${result.snapshotId}/app-data:/dest:rw`,
            'alpine:3.20',
            'cp',
            '-a',
            '/src/.',
            '/dest/',
          ],
          { stdio: 'pipe' },
        );
      });

      it('is not a success when the helper fails too, and removes what it wrote', async () => {
        (child_process.spawn as any).mockReturnValue(createComposeProbeProcess(1));

        const result = await service.createPreUpdateVolumeSnapshot(testUrn);

        expect(result.success).toBe(false);
        expect(result.error).toContain('Could not copy');
        expect(result.dataSnapshotCopiedAsRoot).toBeUndefined();
        expect(filesystemService.removeDirectory).toHaveBeenCalledWith(expect.stringContaining('.pre-update-snapshots'));
      });

      it('empties the root-owned copy with a helper, then removes the folder, when a later step fails', async () => {
        (child_process.spawn as any).mockReturnValue(createComposeProbeProcess(0));
        // The data copy needed root; the installed-files copy then fails.
        filesystemService.copyDirectory.mockResolvedValue(false);

        const result = await service.createPreUpdateVolumeSnapshot(testUrn);

        expect(result.success).toBe(false);
        const calls = (child_process.spawn as any).mock.calls.map((c: any[]) => c[1] as string[]);
        expect(calls).toHaveLength(2);
        expect(calls[1]).toEqual(expect.arrayContaining(['find', '/target', '-mindepth', '1', '-delete']));
        expect(calls[1].join(' ')).toContain(`${result.snapshotId}:/target:rw`);
        expect(filesystemService.removeDirectory).toHaveBeenCalledWith(expect.stringContaining('.pre-update-snapshots'));
      });
    });

    it('handles container listing errors without throwing', async () => {
      filesystemService.pathExists.mockResolvedValue(false);
      dockerode.listContainers.mockRejectedValue(new Error('Docker daemon unavailable'));

      const result = await service.createPreUpdateVolumeSnapshot(testUrn);

      expect(result.success).toBe(true);
      expect(loggerService.warn).toHaveBeenCalledWith(expect.stringContaining('Failed to list containers'));
    });
  });

  describe('verifyContainerHealthProbe', () => {
    const testUrn = 'test-app:test-store' as any;

    beforeEach(() => {
      appFilesManager.getOneShotServiceNames.mockResolvedValue(new Set());
    });

    it('returns ok and healthy when all containers with health checks are healthy', async () => {
      dockerode.listContainers.mockResolvedValue([
        {
          Id: 'c1',
          Names: ['/test-app-web'],
          State: 'running',
          Status: 'Up 2 minutes (healthy)',
        } as any,
      ]);

      const mockContainer = {
        inspect: vi.fn().mockResolvedValue({
          State: {
            Status: 'running',
            Running: true,
            Health: {
              Status: 'healthy',
              FailingStreak: 0,
              Log: [{ Output: 'HTTP 200 OK' }],
            },
          },
        }),
      };
      dockerode.getContainer.mockReturnValue(mockContainer as any);

      const result = await service.verifyContainerHealthProbe(testUrn);

      expect(result.ok).toBe(true);
      expect(result.healthy).toBe(true);
      expect(result.containers[0].healthStatus).toBe('healthy');
      expect(result.message).toContain('passed health probes');
    });

    it('returns unhealthy when a container health check reports unhealthy', async () => {
      dockerode.listContainers.mockResolvedValue([
        {
          Id: 'c1',
          Names: ['/test-app-db'],
          State: 'running',
          Status: 'Up 1 minute (unhealthy)',
        } as any,
      ]);

      const mockContainer = {
        inspect: vi.fn().mockResolvedValue({
          State: {
            Status: 'running',
            Running: true,
            Health: {
              Status: 'unhealthy',
              FailingStreak: 5,
              Log: [{ Output: 'Connection refused' }],
            },
          },
        }),
      };
      dockerode.getContainer.mockReturnValue(mockContainer as any);

      const result = await service.verifyContainerHealthProbe(testUrn);

      expect(result.ok).toBe(false);
      expect(result.healthy).toBe(false);
      expect(result.containers[0].healthStatus).toBe('unhealthy');
      expect(result.message).toContain('Health probe failed');
    });

    it('considers containers without a health check healthy if they are running', async () => {
      dockerode.listContainers.mockResolvedValue([
        {
          Id: 'c2',
          Names: ['/test-app-worker'],
          State: 'running',
          Status: 'Up 30 seconds',
        } as any,
      ]);

      const mockContainer = {
        inspect: vi.fn().mockResolvedValue({
          State: {
            Status: 'running',
            Running: true,
          },
        }),
      };
      dockerode.getContainer.mockReturnValue(mockContainer as any);

      const result = await service.verifyContainerHealthProbe(testUrn);

      expect(result.ok).toBe(true);
      expect(result.healthy).toBe(true);
      expect(result.containers[0].hasHealthCheck).toBe(false);
      expect(result.containers[0].state).toBe('running');
    });

    it.each([
      { state: 'running', exitCode: 0, check: undefined, healthy: true },
      { state: 'exited', exitCode: 42, check: undefined, healthy: false },
      { state: 'running', exitCode: 0, check: ['CMD', 'true'], healthy: false },
    ])('interprets an empty health record for $state with check $check', async ({ state, exitCode, check, healthy }) => {
      dockerode.listContainers.mockResolvedValue([{ Id: 'rootless', Names: ['/fixture'], State: state } as any]);
      dockerode.getContainer.mockReturnValue({
        inspect: vi.fn().mockResolvedValue({
          State: { Status: state, Running: state === 'running', ExitCode: exitCode, Health: { Status: '', FailingStreak: 0, Log: null } },
          Config: { Healthcheck: check ? { Test: check } : undefined },
        }),
      } as any);
      const result = await service.verifyContainerHealthProbe(testUrn);
      expect(result.healthy).toBe(healthy);
      expect(result.containers[0].healthStatus).toBeNull();
      expect(result.containers[0].hasHealthCheck).toBe(Boolean(check));
    });

    it('considers containers without a health check unhealthy if they are exited/stopped', async () => {
      dockerode.listContainers.mockResolvedValue([
        {
          Id: 'c3',
          Names: ['/test-app-crashed'],
          State: 'exited',
          Status: 'Exited (1) 5 seconds ago',
        } as any,
      ]);

      const mockContainer = {
        inspect: vi.fn().mockResolvedValue({
          State: {
            Status: 'exited',
            Running: false,
          },
        }),
      };
      dockerode.getContainer.mockReturnValue(mockContainer as any);

      const result = await service.verifyContainerHealthProbe(testUrn);

      expect(result.ok).toBe(false);
      expect(result.healthy).toBe(false);
      expect(result.message).toContain('Health probe failed');
    });

    it('returns not ok when no containers exist for the app', async () => {
      dockerode.listContainers.mockResolvedValue([]);

      const result = await service.verifyContainerHealthProbe(testUrn);

      expect(result.ok).toBe(false);
      expect(result.healthy).toBe(false);
      expect(result.message).toContain('No containers found');
    });

    it('treats a one-shot init container that exited cleanly (code 0) as healthy, not crashed', async () => {
      dockerode.listContainers.mockResolvedValue([
        {
          Id: 'migrate',
          Names: ['/ci-memory_ci-marketplace-migrate-database-1'],
          State: 'exited',
          Status: 'Exited (0) 9 minutes ago',
        } as any,
        {
          Id: 'api',
          Names: ['/ci-memory_ci-marketplace-api-1'],
          State: 'running',
          Status: 'Up 9 minutes',
        } as any,
      ]);

      dockerode.getContainer.mockImplementation(
        (id: string) =>
          ({
            inspect: vi
              .fn()
              .mockResolvedValue(
                id === 'migrate' ? { State: { Status: 'exited', Running: false, ExitCode: 0 } } : { State: { Status: 'running', Running: true } },
              ),
          }) as any,
      );

      const result = await service.verifyContainerHealthProbe(testUrn);

      expect(result.ok).toBe(true);
      expect(result.healthy).toBe(true);
      expect(result.containers.find((c) => c.id === 'migrate')?.exitCode).toBe(0);
    });

    it('still flags a container that exited with a nonzero code as unhealthy', async () => {
      dockerode.listContainers.mockResolvedValue([
        {
          Id: 'c4',
          Names: ['/test-app-crashed'],
          State: 'exited',
          Status: 'Exited (1) 5 seconds ago',
        } as any,
      ]);

      const mockContainer = {
        inspect: vi.fn().mockResolvedValue({
          State: {
            Status: 'exited',
            Running: false,
            ExitCode: 1,
          },
        }),
      };
      dockerode.getContainer.mockReturnValue(mockContainer as any);

      const result = await service.verifyContainerHealthProbe(testUrn);

      expect(result.ok).toBe(false);
      expect(result.healthy).toBe(false);
      expect(result.message).toContain('Health probe failed');
    });

    // A setup or migration container often runs the app's own image, HEALTHCHECK included, and Docker
    // marks every stopped container that has one `unhealthy`, whatever its exit code.
    describe('with a health check on a container that has stopped', () => {
      const inspected = (state: 'running' | 'exited', health: 'healthy' | 'unhealthy', exitCode = 0) => ({
        State: { Status: state, Running: state === 'running', ExitCode: exitCode, Health: { Status: health, FailingStreak: 0, Log: [] } },
        Config: { Healthcheck: { Test: ['CMD-SHELL', 'curl -f http://localhost:3000/health'] } },
      });

      // A `migrate` that has stopped beside a running `web`, as Docker reports them after `compose up`.
      const withStoppedMigration = (exitCode: number, webHealth: 'healthy' | 'unhealthy' = 'healthy') => {
        dockerode.listContainers.mockResolvedValue(
          (['migrate', 'web'] as const).map((name) => ({
            Id: name,
            Names: [`/test-app-${name}-1`],
            State: name === 'web' ? 'running' : 'exited',
            Status: '',
            Labels: { 'com.docker.compose.service': name },
          })) as any,
        );
        dockerode.getContainer.mockImplementation(
          (id: string) =>
            ({
              inspect: vi.fn().mockResolvedValue(id === 'web' ? inspected('running', webHealth) : inspected('exited', 'unhealthy', exitCode)),
            }) as any,
        );
      };

      it('passes a one-shot that exited 0', async () => {
        appFilesManager.getOneShotServiceNames.mockResolvedValue(new Set(['migrate']));
        withStoppedMigration(0);

        const result = await service.verifyContainerHealthProbe(testUrn);

        expect(result.healthy).toBe(true);
        expect(appFilesManager.getOneShotServiceNames).toHaveBeenCalledWith(testUrn);
      });

      it('fails a one-shot that exited with an error', async () => {
        appFilesManager.getOneShotServiceNames.mockResolvedValue(new Set(['migrate']));
        withStoppedMigration(1);

        const result = await service.verifyContainerHealthProbe(testUrn);

        expect(result.healthy).toBe(false);
        expect(result.message).toBe(`Health probe failed for ${testUrn}: test-app-migrate-1 (unhealthy)`);
      });

      it('still fails an unhealthy service beside a one-shot that exited 0', async () => {
        appFilesManager.getOneShotServiceNames.mockResolvedValue(new Set(['migrate']));
        withStoppedMigration(0, 'unhealthy');

        const result = await service.verifyContainerHealthProbe(testUrn);

        expect(result.healthy).toBe(false);
        expect(result.message).toBe(`Health probe failed for ${testUrn}: test-app-web-1 (unhealthy)`);
      });

      it('fails a service that exited 0 but is meant to keep running', async () => {
        withStoppedMigration(0);

        const result = await service.verifyContainerHealthProbe(testUrn);

        expect(result.healthy).toBe(false);
        expect(result.message).toBe(`Health probe failed for ${testUrn}: test-app-migrate-1 (unhealthy)`);
      });
    });

    // After an update the Hub probes 5 times, 2 s apart. An app whose health check still said
    // `starting` then (Uptime Kuma 2 takes 7 to 10 s on a busy machine) used to count as broken and
    // was rolled back, although Docker had not decided anything yet.
    describe('with waitWhileStarting, as after an update', () => {
      const updateProbe = { maxAttempts: 5, delayMs: 2_000, waitWhileStarting: true };
      const s = (seconds: number) => seconds * 1_000;
      // Docker reports health check durations in nanoseconds.
      const ns = (seconds: number) => seconds * 1_000_000_000;
      // Uptime Kuma 2.5.6's health check in the catalog: start period 180 s, interval 60 s, timeout 30 s, 5 retries.
      const uptimeKumaHealthcheck = { Test: ['CMD-SHELL', 'extra/healthcheck'], StartPeriod: ns(180), Interval: ns(60), Timeout: ns(30), Retries: 5 };

      type Snapshot = {
        state: 'running' | 'exited' | 'restarting';
        health?: 'starting' | 'healthy' | 'unhealthy';
        exitCode?: number;
        /** When this run began, in ms since the probe started. Left out: with the probe. */
        startedAt?: number;
        restarts?: number;
      };
      type FakeContainer = { id: string; name: string; healthcheck?: Dockerode.HealthConfig; at: (elapsedMs: number) => Snapshot };

      let probeStartedAt: number;

      // Each container's state follows `at(ms since the probe started)`, read on every inspect.
      const withContainers = (containers: FakeContainer[]) => {
        dockerode.listContainers.mockImplementation(async () => {
          const elapsed = Date.now() - probeStartedAt;
          return containers.map((c) => ({ Id: c.id, Names: [`/${c.name}`], State: c.at(elapsed).state, Status: '' })) as any;
        });
        dockerode.getContainer.mockImplementation((id: string) => {
          const container = containers.find((c) => c.id === id);
          return {
            inspect: vi.fn(async () => {
              if (!container) {
                throw new Error(`no such container: ${id}`);
              }
              const now = container.at(Date.now() - probeStartedAt);
              return {
                RestartCount: now.restarts ?? 0,
                State: {
                  Status: now.state,
                  Running: now.state === 'running',
                  ExitCode: now.exitCode ?? 0,
                  StartedAt: new Date(probeStartedAt + (now.startedAt ?? 0)).toISOString(),
                  ...(now.health ? { Health: { Status: now.health, FailingStreak: 0, Log: [] } } : {}),
                },
                Config: { Healthcheck: container.healthcheck },
              };
            }),
          } as any;
        });
      };

      // Runs the probe on fake time and reports when it settled.
      const probe = async (options: Parameters<DockerService['verifyContainerHealthProbe']>[1] = updateProbe) => {
        let settledAfterMs = -1;
        const pending = service.verifyContainerHealthProbe(testUrn, options).then((result) => {
          settledAfterMs = Date.now() - probeStartedAt;
          return result;
        });
        await vi.advanceTimersByTimeAsync(s(30 * 60));
        // Still -1 here means the probe was still waiting after half an hour.
        expect(settledAfterMs).toBeGreaterThanOrEqual(0);
        return { result: await pending, settledAfterMs };
      };

      beforeEach(() => {
        vi.useFakeTimers();
        probeStartedAt = Date.now();
      });

      afterEach(() => {
        vi.useRealTimers();
      });

      it('keeps checking a container that is starting for 15 s and passes once it is healthy', async () => {
        withContainers([
          {
            id: 'kuma',
            name: 'uptime-kuma',
            healthcheck: uptimeKumaHealthcheck,
            at: (elapsed) => ({ state: 'running', health: elapsed < s(15) ? 'starting' : 'healthy' }),
          },
        ]);

        const { result, settledAfterMs } = await probe();

        expect(result.healthy).toBe(true);
        expect(settledAfterMs).toBe(s(16));
        expect(result.message).toBe(`All containers for ${testUrn} passed health probes after 16 s`);
        expect(loggerService.info).toHaveBeenCalledWith(expect.stringMatching(/still starting after 8 s \(uptime-kuma\); waiting up to 630 s/));
      });

      it('fails as soon as Docker reports the container unhealthy, without waiting out its start period', async () => {
        withContainers([
          {
            id: 'kuma',
            name: 'uptime-kuma',
            healthcheck: uptimeKumaHealthcheck,
            at: (elapsed) => ({ state: 'running', health: elapsed < s(20) ? 'starting' : 'unhealthy' }),
          },
        ]);

        const { result, settledAfterMs } = await probe();

        expect(result.healthy).toBe(false);
        expect(settledAfterMs).toBe(s(20));
        expect(result.message).toBe(`Health probe failed for ${testUrn}: uptime-kuma (unhealthy)`);
      });

      it('gives up on a container that never leaves starting after its start period plus its retries checks', async () => {
        withContainers([
          { id: 'kuma', name: 'uptime-kuma', healthcheck: uptimeKumaHealthcheck, at: () => ({ state: 'running', health: 'starting' }) },
        ]);

        const { result, settledAfterMs } = await probe();

        // 180 s + 5 × (60 s interval + 30 s timeout): each check may run for its timeout before the next interval starts.
        expect(result.healthy).toBe(false);
        expect(settledAfterMs).toBe(s(630));
        expect(result.message).toBe(`Health probe failed for ${testUrn}: uptime-kuma (still starting after 630 s)`);
      });

      it('gives a health check without a start period two minutes', async () => {
        withContainers([
          {
            id: 'web',
            name: 'app-web',
            healthcheck: { Test: ['CMD', 'true'], Interval: ns(5), Retries: 3 },
            at: () => ({ state: 'running', health: 'starting' }),
          },
        ]);

        const { result, settledAfterMs } = await probe();

        expect(result.healthy).toBe(false);
        expect(settledAfterMs).toBe(s(120));
        expect(result.message).toContain('app-web (still starting after 120 s)');
      });

      it('never waits longer than 15 minutes, whatever start period the app declares', async () => {
        withContainers([
          {
            id: 'tts',
            name: 'slow-tts',
            healthcheck: { Test: ['CMD', 'true'], StartPeriod: ns(30 * 60), Interval: ns(30), Retries: 3 },
            at: () => ({ state: 'running', health: 'starting' }),
          },
        ]);

        const { result, settledAfterMs } = await probe();

        expect(result.healthy).toBe(false);
        expect(settledAfterMs).toBe(s(15 * 60));
      });

      it('fails when another container exits while one is still starting', async () => {
        withContainers([
          { id: 'web', name: 'app-web', healthcheck: uptimeKumaHealthcheck, at: () => ({ state: 'running', health: 'starting' }) },
          { id: 'worker', name: 'app-worker', at: (elapsed) => (elapsed < s(20) ? { state: 'running' } : { state: 'exited', exitCode: 1 }) },
        ]);

        const { result, settledAfterMs } = await probe();

        expect(result.healthy).toBe(false);
        expect(settledAfterMs).toBe(s(20));
        expect(result.message).toBe(`Health probe failed for ${testUrn}: app-worker (exited)`);
      });

      it('does not wait for a container that stopped although its health status still says starting', async () => {
        withContainers([
          { id: 'web', name: 'app-web', healthcheck: uptimeKumaHealthcheck, at: () => ({ state: 'exited', health: 'starting', exitCode: 1 }) },
        ]);

        const { result, settledAfterMs } = await probe();

        expect(result.healthy).toBe(false);
        expect(settledAfterMs).toBe(s(8));
      });

      it("counts each check's own timeout in the wait, as Docker spends it", async () => {
        withContainers([
          {
            id: 'web',
            name: 'app-web',
            healthcheck: { Test: ['CMD', 'true'], StartPeriod: ns(60), Interval: ns(10), Timeout: ns(20), Retries: 5 },
            at: () => ({ state: 'running', health: 'starting' }),
          },
        ]);

        const { result, settledAfterMs } = await probe();

        // 60 s + 5 × (10 s + 20 s); without the timeouts it was the 2-minute floor.
        expect(result.healthy).toBe(false);
        expect(settledAfterMs).toBe(s(210));
      });

      it('stops at once with cancelled set when its signal is aborted', async () => {
        withContainers([
          { id: 'kuma', name: 'uptime-kuma', healthcheck: uptimeKumaHealthcheck, at: () => ({ state: 'running', health: 'starting' }) },
        ]);
        const controller = new AbortController();
        setTimeout(() => controller.abort(), s(21));

        const { result, settledAfterMs } = await probe({ ...updateProbe, signal: controller.signal });

        expect(result).toMatchObject({ healthy: false, cancelled: true });
        expect(settledAfterMs).toBe(s(21));
      });

      it('ends the wait at waitUntil when the caller has to be done before the health check allows', async () => {
        withContainers([
          { id: 'kuma', name: 'uptime-kuma', healthcheck: uptimeKumaHealthcheck, at: () => ({ state: 'running', health: 'starting' }) },
        ]);

        const { result, settledAfterMs } = await probe({ ...updateProbe, waitUntil: probeStartedAt + s(100) });

        expect(result.healthy).toBe(false);
        expect(result.cancelled).toBeUndefined();
        expect(settledAfterMs).toBe(s(100));
        expect(loggerService.info).toHaveBeenCalledWith(
          expect.stringContaining('waiting up to 100 s for its health check to pass, all the time the update has left'),
        );
      });

      // Most store apps have no health check. One look at a new version that crashes over and over finds it
      // `running`, so the update passed and what it could have been undone with was thrown away.
      describe('for a container without a health check', () => {
        // Docker's restart policy: a tenth of a second before the first retry, doubled after every run under 10 s.
        const restartedByDocker =
          (runsForMs: (run: number, startedAt: number) => number) =>
          (elapsed: number): Snapshot => {
            let startedAt = 0;
            let delay = 0;
            for (let run = 0; ; run++) {
              const ranForMs = runsForMs(run, startedAt);
              const endsAt = startedAt + ranForMs;
              if (elapsed < endsAt) {
                return { state: 'running', startedAt, restarts: run };
              }
              delay = delay === 0 || ranForMs >= s(10) ? 100 : Math.min(delay * 2, s(60));
              if (elapsed < endsAt + delay) {
                return { state: 'restarting', startedAt, restarts: run + 1, exitCode: 1 };
              }
              startedAt = endsAt + delay;
            }
          };
        const web = (at: FakeContainer['at']): FakeContainer => ({ id: 'web', name: 'app-web', at });

        beforeEach(() => {
          vi.spyOn(dockerReadFacade, 'tailContainerLogs').mockResolvedValue('starting\nError: DATABASE_URL is not set\n');
        });

        it('passes one that has kept running for 20 s', async () => {
          withContainers([web(() => ({ state: 'running' }))]);

          const { result, settledAfterMs } = await probe();

          expect(result.healthy).toBe(true);
          expect(settledAfterMs).toBe(s(20));
        });

        it('counts the time one ran before the first look', async () => {
          withContainers([web(() => ({ state: 'running', startedAt: -s(15) }))]);

          const { result, settledAfterMs } = await probe();

          expect(result.healthy).toBe(true);
          expect(settledAfterMs).toBe(s(6));
        });

        it('fails one that crashes at once, over and over, and says why', async () => {
          withContainers([web(restartedByDocker(() => 50))]);

          const { result, settledAfterMs } = await probe();

          expect(result.healthy).toBe(false);
          expect(settledAfterMs).toBe(s(120));
          expect(result.message).toBe(`Health probe failed for ${testUrn}: app-web keeps restarting (exit 1)`);
        });

        it('keeps what the crashed one wrote in the log of the Hub, and out of the answer everyone gets', async () => {
          withContainers([web(restartedByDocker(() => 50))]);

          const { result } = await probe();

          expect(result.message).not.toContain('DATABASE_URL');
          // The way back removes the container, and its log with it.
          expect(loggerService.warn).toHaveBeenCalledWith(
            expect.stringMatching(
              /did not come up: app-web keeps restarting \(exit 1\): Error: DATABASE_URL is not set\napp-web \(restarting, exit 1\): starting/,
            ),
          );
        });

        it.each([5, 16])('fails one that runs for %i s and then crashes, over and over', async (seconds) => {
          withContainers([web(restartedByDocker(() => s(seconds)))]);

          const { result, settledAfterMs } = await probe();

          expect(result.healthy).toBe(false);
          expect(settledAfterMs).toBeLessThanOrEqual(s(142));
          expect(result.message).toContain('app-web keeps restarting (exit 1)');
        });

        it('passes one that crashes once and then keeps running', async () => {
          withContainers([web(restartedByDocker((run) => (run === 0 ? s(1) : s(3600))))]);

          const { result, settledAfterMs } = await probe();

          expect(result.healthy).toBe(true);
          // The second run began at 1.1 s and was first seen at 2 s.
          expect(settledAfterMs).toBe(s(22));
        });

        it('passes one that crashes until its database is up and then keeps running', async () => {
          withContainers([
            web(restartedByDocker((_run, startedAt) => (startedAt < s(60) ? 200 : s(3600)))),
            { id: 'db', name: 'app-db', at: () => ({ state: 'running' }) },
          ]);

          const { result, settledAfterMs } = await probe();

          expect(result.healthy).toBe(true);
          // Docker's first try after the database came up is at 104 s.
          expect(settledAfterMs).toBe(s(126));
        });

        describe('beside a server whose health check says starting', () => {
          const server = (upAfter: number, then: 'healthy' | 'unhealthy'): FakeContainer => ({
            id: 'server',
            name: 'app-server',
            healthcheck: uptimeKumaHealthcheck,
            at: (elapsed) => ({ state: 'running', health: elapsed < upAfter ? 'starting' : then }),
          });

          it('passes one that crashes until that server is up, however long that takes', async () => {
            withContainers([server(s(200), 'healthy'), web(restartedByDocker((_run, startedAt) => (startedAt < s(200) ? s(15) : s(3600))))]);

            const { result, settledAfterMs } = await probe();

            expect(result.healthy).toBe(true);
            // The first run after the server came up began at 211.4 s and was first seen at 212 s.
            expect(settledAfterMs).toBe(s(232));
          });

          it('fails one that still crashes 120 s after that server is up', async () => {
            withContainers([server(s(200), 'healthy'), web(restartedByDocker(() => s(15)))]);

            const { result, settledAfterMs } = await probe();

            expect(result.healthy).toBe(false);
            expect(settledAfterMs).toBeGreaterThanOrEqual(s(318));
            expect(settledAfterMs).toBeLessThanOrEqual(s(342));
            expect(result.message).toContain('app-web keeps restarting');
          });

          it('is named too when that server fails its health check', async () => {
            withContainers([server(s(300), 'unhealthy'), { id: 'db', name: 'app-db', at: restartedByDocker(() => 50) }]);

            const { result, settledAfterMs } = await probe();

            expect(result.healthy).toBe(false);
            expect(settledAfterMs).toBe(s(300));
            expect(result.message).toBe(`Health probe failed for ${testUrn}: app-server (unhealthy), app-db keeps restarting (exit 1)`);
          });

          it('has an answer by waitUntil', async () => {
            withContainers([server(s(200), 'healthy'), web(restartedByDocker(() => s(5)))]);

            const { result, settledAfterMs } = await probe({ ...updateProbe, waitUntil: probeStartedAt + s(60) });

            expect(result.healthy).toBe(false);
            expect(settledAfterMs).toBeLessThanOrEqual(s(60));
          });
        });

        it('fails one that ends with an error and is not restarted', async () => {
          withContainers([web((elapsed) => (elapsed < s(9) ? { state: 'running' } : { state: 'exited', exitCode: 1 }))]);

          const { result, settledAfterMs } = await probe();

          expect(result.healthy).toBe(false);
          expect(settledAfterMs).toBe(s(10));
          expect(result.message).toBe(`Health probe failed for ${testUrn}: app-web (exited)`);
        });

        it('does not wait for one that has done its work and exited 0', async () => {
          withContainers([web(() => ({ state: 'exited', exitCode: 0 }))]);

          const { result, settledAfterMs } = await probe();

          expect(result.healthy).toBe(true);
          expect(settledAfterMs).toBe(0);
        });

        it('has an answer by waitUntil', async () => {
          withContainers([web(restartedByDocker(() => s(5)))]);

          const { result, settledAfterMs } = await probe({ ...updateProbe, waitUntil: probeStartedAt + s(60) });

          expect(result.healthy).toBe(false);
          expect(settledAfterMs).toBeLessThanOrEqual(s(60));
        });

        it('stops at once when its signal is aborted', async () => {
          withContainers([web(restartedByDocker(() => 50))]);
          const controller = new AbortController();
          setTimeout(() => controller.abort(), s(31));

          const { result, settledAfterMs } = await probe({ ...updateProbe, signal: controller.signal });

          expect(result).toMatchObject({ healthy: false, cancelled: true });
          expect(settledAfterMs).toBe(s(31));
        });

        it('goes on after looks Docker did not answer, as long as it answers again', async () => {
          withContainers([web(() => ({ state: 'running' }))]);
          const list = dockerode.listContainers.getMockImplementation();
          dockerode.listContainers.mockImplementation(async (...args) => {
            if ([2, 6, 10, 12, 14, 16].map(s).includes(Date.now() - probeStartedAt)) {
              throw new Error('socket hang up');
            }
            return list?.(...args) as any;
          });

          const { result, settledAfterMs } = await probe();

          expect(result.healthy).toBe(true);
          expect(settledAfterMs).toBe(s(20));
        });

        it('still gives up when Docker answers none of the looks', async () => {
          dockerode.listContainers.mockRejectedValue(new Error('socket hang up'));

          const { result, settledAfterMs } = await probe();

          expect(result.message).toContain('No containers found');
          expect(settledAfterMs).toBe(s(8));
        });
      });

      it('still counts starting as failing after the attempts when the caller did not ask to wait', async () => {
        withContainers([
          {
            id: 'kuma',
            name: 'uptime-kuma',
            healthcheck: uptimeKumaHealthcheck,
            at: (elapsed) => ({ state: 'running', health: elapsed < s(15) ? 'starting' : 'healthy' }),
          },
        ]);

        const { result, settledAfterMs } = await probe({ maxAttempts: 5, delayMs: 2_000 });

        expect(result.healthy).toBe(false);
        expect(settledAfterMs).toBe(s(8));
        expect(result.message).toBe(`Health probe failed for ${testUrn}: uptime-kuma (starting)`);
      });
    });
  });
});
