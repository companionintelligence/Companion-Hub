import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mock, type MockProxy } from 'vitest-mock-extended';
import { AppStatusSyncService } from '../app-status-sync.service';
import { LoggerService } from '@/core/logger/logger.service';
import { AppsRepository } from '@/modules/apps/apps.repository';
import { InstallPipelineTracker } from '@/modules/apps/install-pipeline.tracker';
import { SSEService } from '@/core/sse/sse.service';
import { SystemEventsQueue } from '@/modules/queue/entities/system-events';
import { ConfigurationService } from '@/core/config/configuration.service';
import { ErrorReportingService } from '@/core/error-reporting/error-reporting.service';
import type { AgentNotifyService } from '@/modules/agent-notify/agent-notify.service';
import type { AppFilesManager } from '@/modules/apps/app-files-manager';
import type { TraefikConfigService } from '@/modules/docker/traefik-config.service';
import type { ExposureSyncService } from '../exposure-sync.service';
import { AppOperationRegistry } from '../app-operation-registry';
import type { AppUrn } from '@ci-hub/common/types';
import type Dockerode from 'dockerode';

describe('AppStatusSyncService', () => {
  let service: AppStatusSyncService;
  let appRepository: MockProxy<AppsRepository>;
  let docker: MockProxy<Dockerode>;
  let errorReportingService: MockProxy<ErrorReportingService>;
  let agentNotifyService: MockProxy<AgentNotifyService>;
  let sseService: MockProxy<SSEService>;
  let installPipelineTracker: InstallPipelineTracker;
  let operationRegistry: AppOperationRegistry;
  let dockerReadFacade: { diagnoseAppContainers: ReturnType<typeof vi.fn> };
  let logger: MockProxy<LoggerService>;
  let appFilesManager: MockProxy<AppFilesManager>;

  beforeEach(() => {
    logger = mock<LoggerService>();
    appFilesManager = mock<AppFilesManager>();
    appFilesManager.getOneShotServiceNames.mockResolvedValue(new Set());
    appRepository = mock<AppsRepository>();
    appRepository.updateAppByIdIfStatus.mockResolvedValue(true);
    docker = mock<Dockerode>();
    docker.listContainers.mockResolvedValue([]);
    errorReportingService = mock<ErrorReportingService>();
    agentNotifyService = mock<AgentNotifyService>();
    sseService = mock<SSEService>();
    installPipelineTracker = new InstallPipelineTracker();
    operationRegistry = new AppOperationRegistry(mock<LoggerService>());
    dockerReadFacade = {
      diagnoseAppContainers: vi.fn().mockResolvedValue({ unhealthy: [], healthy: [] }),
    };

    const config = mock<ConfigurationService>();
    config.get.mockImplementation((key: string) => {
      if (key === 'userSettings') {
        return { eventsTimeout: 5 };
      }
      return {};
    });

    const systemEventsQueue = mock<SystemEventsQueue>();
    systemEventsQueue.onEvent.mockImplementation(() => {
      /* no-op */
    });

    service = new AppStatusSyncService(
      logger,
      appRepository,
      sseService,
      systemEventsQueue,
      config,
      docker,
      installPipelineTracker,
      operationRegistry,
      agentNotifyService,
      errorReportingService,
      undefined,
      dockerReadFacade as never,
      undefined,
      appFilesManager,
    );
  });

  it('does not mark install_failed apps as missing while no containers exist', async () => {
    appRepository.getApps.mockResolvedValue([
      {
        id: 3,
        appName: 'plane',
        appStoreSlug: 'ci-marketplace',
        status: 'install_failed',
        updatedAt: new Date(Date.now() - 60 * 60 * 1000).toISOString(),
      },
    ] as any);

    const result = await service.syncAllAppStatuses();

    expect(appRepository.updateAppById).not.toHaveBeenCalled();
    expect(result.skippedCount).toBe(1);
  });

  describe('an app that failed to come up', () => {
    const failed = (status: string) => [{ id: 7, appName: 'ci-memory', appStoreSlug: 'ci-marketplace', status, updatedAt: new Date().toISOString() }];
    const labelled = (id: string, State: string, Status: string) => ({
      Id: id,
      State,
      Status,
      Labels: { 'ci-hub.appurn': 'ci-memory:ci-marketplace' },
    });

    it.each([
      ['a service crash-looping', [labelled('web', 'running', 'Up 4 minutes'), labelled('summary', 'restarting', 'Restarting (126) 3 seconds ago')]],
      ['a container left Created by a compose up that failed (#2041)', [labelled('openclaw', 'created', 'Created')]],
      [
        'a service that exited with an error',
        [labelled('web', 'running', 'Up 4 minutes'), labelled('migrate', 'exited', 'Exited (1) 4 minutes ago')],
      ],
      ['every container stopped', [labelled('web', 'exited', 'Exited (0) 4 minutes ago')]],
    ])('stays install_failed with %s, so the failure message and Retry install stay', async (_name, containers) => {
      appRepository.getApps.mockResolvedValue(failed('install_failed') as never);
      docker.listContainers.mockResolvedValue(containers as never);

      await service.syncAllAppStatuses();

      expect(appRepository.updateAppByIdIfStatus).not.toHaveBeenCalled();
      expect(sseService.emit).not.toHaveBeenCalled();
      expect(agentNotifyService.notify).not.toHaveBeenCalled();
      expect(errorReportingService.reportAppFailure).not.toHaveBeenCalled();
    });

    it('reaches running by itself once its containers have come good', async () => {
      appRepository.getApps.mockResolvedValue(failed('install_failed') as never);
      docker.listContainers.mockResolvedValue([labelled('web', 'running', 'Up 4 minutes'), labelled('summary', 'running', 'Up 2 minutes')] as never);

      await service.syncAllAppStatuses();

      expect(appRepository.updateAppByIdIfStatus).toHaveBeenCalledWith(7, 'install_failed', { status: 'running' });
      expect(sseService.emit).toHaveBeenCalledWith('app', { event: 'status_change', appUrn: 'ci-memory:ci-marketplace', appStatus: 'running' });
      expect(agentNotifyService.notify).not.toHaveBeenCalled();
    });

    it.each(['install_failed', 'stopped'])('stays %s when the look lands on a crash loop between two crashes', async (status) => {
      appRepository.getApps.mockResolvedValue(failed(status) as never);
      docker.listContainers.mockResolvedValue([labelled('web', 'running', 'Up 4 minutes'), labelled('summary', 'running', 'Up 3 seconds')] as never);

      await service.syncAllAppStatuses();

      expect(appRepository.updateAppByIdIfStatus).not.toHaveBeenCalled();
    });

    it('still moves a stopped app whose containers have been up a while to running', async () => {
      appRepository.getApps.mockResolvedValue(failed('stopped') as never);
      docker.listContainers.mockResolvedValue([labelled('web', 'running', 'Up About a minute')] as never);

      await service.syncAllAppStatuses();

      expect(appRepository.updateAppByIdIfStatus).toHaveBeenCalledWith(7, 'stopped', { status: 'running' });
    });

    it('still reports a running app that started crashing as a crash', async () => {
      appRepository.getApps.mockResolvedValue(failed('running') as never);
      docker.listContainers.mockResolvedValue([labelled('summary', 'restarting', 'Restarting (126) 3 seconds ago')] as never);

      await service.syncAllAppStatuses();

      expect(appRepository.updateAppByIdIfStatus).toHaveBeenCalledWith(7, 'running', { status: 'stopped' });
      expect(agentNotifyService.notify).toHaveBeenCalledWith('app.crashed', expect.objectContaining({ appUrn: 'ci-memory:ci-marketplace' }), 'high');
    });
  });

  // What a failed command settles on (CI-Hub#2376).
  describe('statusAfterFailure', () => {
    const appUrn = 'ci-memory:ci-marketplace' as AppUrn;
    const container = (id: string, State: string, Status: string) =>
      ({ Id: id, State, Status, Labels: { 'ci-hub.appurn': appUrn, 'com.docker.compose.service': id } }) as never;
    const givenApp = (config: unknown = {}) => appRepository.getAppByUrn.mockResolvedValue({ id: 5, status: 'restarting', config } as never);

    it.each([
      ['every container has been up for a while', [container('api', 'running', 'Up 3 hours'), container('db', 'running', 'Up 3 hours (healthy)')]],
      ['a one-shot ended beside it', [container('api', 'running', 'Up 3 hours'), container('init', 'exited', 'Exited (0) 3 hours ago')]],
    ])('is running when %s', async (_case, containers) => {
      givenApp();
      docker.listContainers.mockResolvedValue(containers);

      await expect(service.statusAfterFailure(appUrn, 'stopped')).resolves.toBe('running');
      // Only this app's containers are asked for.
      expect(docker.listContainers).toHaveBeenCalledWith({ all: true, filters: { label: ['ci-hub.managed=true', `ci-hub.appurn=${appUrn}`] } });
    });

    it.each([
      ['there is no container', []],
      [
        'every container has exited',
        [container('api', 'exited', 'Exited (137) 2 seconds ago'), container('db', 'exited', 'Exited (0) 2 seconds ago')],
      ],
      ['the container was never started', [container('api', 'created', 'Created')]],
    ])('is stopped when %s', async (_case, containers) => {
      givenApp();
      docker.listContainers.mockResolvedValue(containers);

      await expect(service.statusAfterFailure(appUrn, 'running')).resolves.toBe('stopped');
    });

    // A crash loop reads `running` between two crashes, and a failed stop keeps its Stop button while a container is left.
    it.each([
      ['a container started just now', [container('api', 'running', 'Up 4 seconds')]],
      [
        'a container is between two crashes',
        [container('api', 'running', 'Up 3 hours'), container('db', 'restarting', 'Restarting (1) 2 seconds ago')],
      ],
      ['only some containers are left', [container('api', 'running', 'Up 3 hours'), container('db', 'exited', 'Exited (137) 2 seconds ago')]],
    ])('stays what the failure implies when %s', async (_case, containers) => {
      givenApp();
      docker.listContainers.mockResolvedValue(containers);

      await expect(service.statusAfterFailure(appUrn, 'stopped')).resolves.toBe('stopped');
      await expect(service.statusAfterFailure(appUrn, 'running')).resolves.toBe('running');
    });

    it('stays what the failure implies when Docker refuses the listing', async () => {
      givenApp();
      docker.listContainers.mockRejectedValue(new Error('connect ENOENT /var/run/docker.sock'));

      await expect(service.statusAfterFailure(appUrn, 'stopped')).resolves.toBe('stopped');
    });

    it('does not wait for a Docker that never answers', async () => {
      vi.useFakeTimers();
      try {
        givenApp();
        docker.listContainers.mockReturnValue(new Promise(() => {}));

        const settled = service.statusAfterFailure(appUrn, 'stopped');
        await vi.advanceTimersByTimeAsync(5_000);

        await expect(settled).resolves.toBe('stopped');
      } finally {
        vi.useRealTimers();
      }
    });

    it('leaves a port-expose app alone: it never has containers', async () => {
      givenApp({ kind: 'port-expose', port: 3000 });

      await expect(service.statusAfterFailure(appUrn, 'running')).resolves.toBe('running');
    });

    it('leaves a failed install one, with its message and Retry install', async () => {
      givenApp();
      docker.listContainers.mockResolvedValue([container('api', 'running', 'Up 3 hours')]);

      await expect(service.statusAfterFailure(appUrn, 'install_failed')).resolves.toBe('install_failed');
    });
  });

  // After Start all, an app that Docker's restarts brought back read Stopped until the next five-minute sync (CI-Hub#2376).
  describe('an app that comes up after its start failed', () => {
    const appUrn = 'ci-memory:ci-marketplace' as AppUrn;
    const MINUTE = 60_000;
    const crashing = ['restarting', 'Restarting (1) 2 seconds ago'];
    const givenRow = (status: string) => appRepository.getAppByUrn.mockResolvedValue({ id: 5, status, config: {} } as never);
    const givenContainers = (...containers: string[][]) =>
      docker.listContainers.mockResolvedValue(
        containers.map(([State, Status], index) => ({ Id: `c${index}`, State, Status, Labels: { 'ci-hub.appurn': appUrn } })) as never,
      );

    beforeEach(() => {
      vi.useFakeTimers();
      givenRow('stopped');
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it('is running once it has been up for a minute, without waiting for the sync', async () => {
      givenContainers(['running', 'Up 3 minutes'], crashing);
      await service.statusAfterFailure(appUrn, 'stopped');

      await vi.advanceTimersByTimeAsync(MINUTE);
      givenContainers(['running', 'Up 5 minutes'], ['running', 'Up 20 seconds']);
      await vi.advanceTimersByTimeAsync(MINUTE);
      expect(appRepository.updateAppByIdIfStatus).not.toHaveBeenCalled();

      givenContainers(['running', 'Up 6 minutes'], ['running', 'Up About a minute']);
      await vi.advanceTimersByTimeAsync(MINUTE);

      expect(appRepository.updateAppByIdIfStatus).toHaveBeenCalledExactlyOnceWith(5, 'stopped', { status: 'running' });
      expect(sseService.emit).toHaveBeenCalledExactlyOnceWith('app', { event: 'status_change', appUrn, appStatus: 'running' });
      expect(vi.getTimerCount()).toBe(0);
    });

    it('is running too when its install had failed', async () => {
      givenRow('install_failed');
      givenContainers(['running', 'Up About a minute']);
      await expect(service.statusAfterFailure(appUrn, 'install_failed')).resolves.toBe('install_failed');

      await vi.advanceTimersByTimeAsync(MINUTE);

      expect(appRepository.updateAppByIdIfStatus).toHaveBeenCalledExactlyOnceWith(5, 'install_failed', { status: 'running' });
    });

    it('is looked at again a minute after a sync that found it only just up', async () => {
      appRepository.getApps.mockResolvedValue([
        { id: 5, appName: 'ci-memory', appStoreSlug: 'ci-marketplace', status: 'stopped', updatedAt: new Date().toISOString() },
      ] as never);
      givenContainers(['running', 'Up 20 seconds']);
      await service.syncAllAppStatuses();
      expect(appRepository.updateAppByIdIfStatus).not.toHaveBeenCalled();

      givenContainers(['running', 'Up About a minute']);
      await vi.advanceTimersByTimeAsync(MINUTE);

      expect(appRepository.updateAppByIdIfStatus).toHaveBeenCalledExactlyOnceWith(5, 'stopped', { status: 'running' });
    });

    it('is looked at again when Docker did not answer a look', async () => {
      givenContainers(crashing);
      await service.statusAfterFailure(appUrn, 'stopped');

      docker.listContainers.mockReturnValue(new Promise(() => {}));
      await vi.advanceTimersByTimeAsync(MINUTE + 5_000);
      givenContainers(['running', 'Up 2 minutes']);
      await vi.advanceTimersByTimeAsync(MINUTE);

      expect(appRepository.updateAppByIdIfStatus).toHaveBeenCalledExactlyOnceWith(5, 'stopped', { status: 'running' });
      expect(vi.getTimerCount()).toBe(0);
    });

    it.each([
      ['nothing of it is up any more', () => givenContainers(['exited', 'Exited (0) 5 seconds ago'])],
      ['another command has it', () => givenRow('starting')],
      ['it is gone', () => appRepository.getAppByUrn.mockResolvedValue(undefined)],
    ])('is no longer looked at once %s', async (_case, change) => {
      givenContainers(crashing);
      await service.statusAfterFailure(appUrn, 'stopped');
      change();

      await vi.advanceTimersByTimeAsync(MINUTE);

      expect(appRepository.updateAppByIdIfStatus).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    });

    it('is left to the sync after ten minutes of crashing', async () => {
      givenContainers(crashing);
      await service.statusAfterFailure(appUrn, 'stopped');
      docker.listContainers.mockClear();

      await vi.advanceTimersByTimeAsync(30 * MINUTE);

      expect(vi.getTimerCount()).toBe(0);
      // One listing for each of the two label sets.
      expect(docker.listContainers).toHaveBeenCalledTimes(20);
    });

    it('is left to the sync after ten looks Docker refused', async () => {
      docker.listContainers.mockRejectedValue(new Error('connect ENOENT /var/run/docker.sock'));
      await service.statusAfterFailure(appUrn, 'stopped');
      docker.listContainers.mockClear();

      await vi.advanceTimersByTimeAsync(30 * MINUTE);

      expect(vi.getTimerCount()).toBe(0);
      expect(docker.listContainers).toHaveBeenCalledTimes(10);
    });

    it('is not looked at when the failure left nothing up', async () => {
      givenContainers(['exited', 'Exited (1) 2 seconds ago']);

      await service.statusAfterFailure(appUrn, 'stopped');

      expect(vi.getTimerCount()).toBe(0);
    });
  });

  it('does not mark installing apps as missing while no containers exist within the pull grace', async () => {
    const updatedAt = new Date(Date.now() - 10 * 60 * 1000).toISOString();
    appRepository.getApps.mockResolvedValue([
      {
        id: 1,
        appName: 'openclaw',
        appStoreSlug: 'ci-marketplace',
        status: 'installing',
        updatedAt,
      },
    ] as never);

    const result = await service.syncAllAppStatuses();

    expect(appRepository.updateAppById).not.toHaveBeenCalled();
    expect(appRepository.updateAppByIdIfStatus).not.toHaveBeenCalled();
    expect(result.skippedCount).toBe(1);
    expect(result.syncedCount).toBe(0);
  });

  it('heals stranded installing apps past grace when nothing is actively installing them', async () => {
    const updatedAt = new Date(Date.now() - 50 * 60 * 1000).toISOString();
    appRepository.getApps.mockResolvedValue([
      {
        id: 1,
        appName: 'flatnotes',
        appStoreSlug: 'ci-marketplace',
        status: 'installing',
        updatedAt,
      },
    ] as never);

    const result = await service.syncAllAppStatuses();

    expect(appRepository.updateAppByIdIfStatus).toHaveBeenCalledWith(1, 'installing', expect.objectContaining({ status: 'install_failed' }));
    expect(sseService.emit).toHaveBeenCalledWith(
      'app',
      expect.objectContaining({ event: 'install_error', appUrn: 'flatnotes:ci-marketplace', appStatus: 'install_failed' }),
    );
    expect(result.syncedCount).toBe(1);
  });

  it('does not heal an installing app that still holds the pipeline even past grace', async () => {
    const updatedAt = new Date(Date.now() - 50 * 60 * 1000).toISOString();
    appRepository.getApps.mockResolvedValue([
      {
        id: 1,
        appName: 'openclaw',
        appStoreSlug: 'ci-marketplace',
        status: 'installing',
        updatedAt,
      },
    ] as never);
    installPipelineTracker.setActive('openclaw:ci-marketplace' as never);

    const result = await service.syncAllAppStatuses();

    expect(appRepository.updateAppByIdIfStatus).not.toHaveBeenCalled();
    expect(result.skippedCount).toBe(1);
    expect(result.syncedCount).toBe(0);
  });

  it('keeps stopped apps without containers as stopped', async () => {
    appRepository.getApps.mockResolvedValue([
      {
        id: 2,
        appName: 'demo',
        appStoreSlug: 'ci-marketplace',
        status: 'stopped',
        updatedAt: new Date().toISOString(),
      },
    ] as never);

    const result = await service.syncAllAppStatuses();

    expect(appRepository.updateAppByIdIfStatus).not.toHaveBeenCalled();
    expect(result.syncedCount).toBe(0);
  });

  it('heals legacy missing status to stopped when no containers exist', async () => {
    appRepository.getApps.mockResolvedValue([
      {
        id: 9,
        appName: 'demo',
        appStoreSlug: 'ci-marketplace',
        status: 'missing',
        updatedAt: new Date().toISOString(),
      },
    ] as never);

    await service.syncAllAppStatuses();

    expect(appRepository.updateAppByIdIfStatus).toHaveBeenCalledWith(9, 'missing', expect.objectContaining({ status: 'stopped' }));
  });

  it('keeps port-expose workloads running without Docker containers', async () => {
    appRepository.getApps.mockResolvedValue([
      {
        id: 6,
        appName: 'ggs',
        appStoreSlug: '_user',
        status: 'missing',
        config: { kind: 'port-expose', port: 3000 },
        updatedAt: new Date().toISOString(),
      },
    ] as never);

    await service.syncAllAppStatuses();

    expect(appRepository.updateAppById).toHaveBeenCalledWith(6, expect.objectContaining({ status: 'running' }));
  });

  it('does not override port-expose workloads while uninstalling', async () => {
    appRepository.getApps.mockResolvedValue([
      {
        id: 7,
        appName: 'ggs',
        appStoreSlug: '_user',
        status: 'uninstalling',
        config: { kind: 'port-expose', port: 3000 },
        updatedAt: new Date().toISOString(),
      },
    ] as never);

    const result = await service.syncAllAppStatuses();

    expect(appRepository.updateAppById).not.toHaveBeenCalled();
    expect(result.skippedCount).toBe(1);
  });

  it('reports warning coverage for stuck transitional apps', async () => {
    appRepository.getApps.mockResolvedValue([
      {
        id: 4,
        appName: 'demo',
        appStoreSlug: 'ci-marketplace',
        status: 'restarting',
        updatedAt: new Date(Date.now() - 30 * 60 * 1000).toISOString(),
      },
    ] as never);

    await service.syncAllAppStatuses();

    expect(errorReportingService.captureWarning).toHaveBeenCalledWith(
      "App demo:ci-marketplace stuck in 'restarting'",
      expect.objectContaining({ appUrn: 'demo:ci-marketplace', status: 'restarting' }),
      expect.objectContaining({ debounceKey: 'app-status-sync:stuck:demo:ci-marketplace:restarting' }),
    );
  });

  /*
   * A restart, backup, or restore takes the app's containers down before it brings them back, and can
   * run as long as the queue allows. Five minutes in, the sync read the missing containers as a stopped
   * app (Companion-Hub#1985). A boot start that pulls the images an uninstall removed is the same case
   * (Companion-Hub#1980). The row's last update is past the time window here, so only the registry
   * entry keeps the app skipped.
   */
  it.each([
    ['restarting', 'restart'],
    ['backing_up', 'backup'],
    ['starting', 'start'],
  ] as const)('leaves a %s app with no containers alone while its operation is in the registry', async (status, command) => {
    appRepository.getApps.mockResolvedValue([
      { id: 14, appName: 'wordpress', appStoreSlug: 'ci-marketplace', status, updatedAt: new Date(Date.now() - 50 * 60 * 1000).toISOString() },
    ] as never);
    operationRegistry.register('wordpress:ci-marketplace' as never, { requestId: 'req-14', command, tier: 'safe' });

    const result = await service.syncAllAppStatuses();

    expect(appRepository.updateAppByIdIfStatus).not.toHaveBeenCalled();
    expect(sseService.emit).not.toHaveBeenCalled();
    expect(errorReportingService.captureWarning).not.toHaveBeenCalled();
    expect(errorReportingService.reportAppFailure).not.toHaveBeenCalled();
    expect(result.skippedCount).toBe(1);
  });

  /*
   * A queued command's entry clears when the queue gives up on it, but a force stop calls Docker
   * directly with no timeout of its own. An entry that outlives the queue timeout no longer holds the app.
   */
  it('reads Docker for an app whose registry entry has outlived the queue timeout', async () => {
    appRepository.getApps.mockResolvedValue([
      {
        id: 16,
        appName: 'wordpress',
        appStoreSlug: 'ci-marketplace',
        status: 'stopping',
        updatedAt: new Date(Date.now() - 50 * 60 * 1000).toISOString(),
      },
    ] as never);
    const entry = operationRegistry.register('wordpress:ci-marketplace' as never, { requestId: 'req-16', command: 'stop', tier: 'safe' });
    entry.createdAt = Date.now() - 50 * 60 * 1000;

    await service.syncAllAppStatuses();

    expect(errorReportingService.captureWarning).toHaveBeenCalledWith(
      "App wordpress:ci-marketplace stuck in 'stopping'",
      expect.objectContaining({ appUrn: 'wordpress:ci-marketplace', status: 'stopping' }),
      expect.anything(),
    );
    expect(appRepository.updateAppByIdIfStatus).toHaveBeenCalledWith(16, 'stopping', { status: 'stopped' });
  });

  /*
   * A backend restart empties the registry. A command RabbitMQ hands to the new process writes no
   * status when it ends, so this sync is what settles the row. With the queue's 45 minutes as the
   * window, an in-app update that restarted the backend during a restart left the app on Restarting
   * that long. A row the registry does not list keeps the window it always had.
   */
  it('settles a restarting app the registry does not list from Docker once eventsTimeout has passed', async () => {
    appRepository.getApps.mockResolvedValue([
      {
        id: 15,
        appName: 'wordpress',
        appStoreSlug: 'ci-marketplace',
        status: 'restarting',
        updatedAt: new Date(Date.now() - 10 * 60 * 1000).toISOString(),
      },
    ] as never);

    await service.syncAllAppStatuses();

    expect(appRepository.updateAppByIdIfStatus).toHaveBeenCalledWith(15, 'restarting', { status: 'stopped' });
    expect(errorReportingService.reportAppFailure).not.toHaveBeenCalled();
  });

  it('leaves an updating app the registry does not list alone while its image pull may still run', async () => {
    appRepository.getApps.mockResolvedValue([
      {
        id: 15,
        appName: 'wordpress',
        appStoreSlug: 'ci-marketplace',
        status: 'updating',
        updatedAt: new Date(Date.now() - 30 * 60 * 1000).toISOString(),
      },
    ] as never);

    const result = await service.syncAllAppStatuses();

    expect(appRepository.updateAppByIdIfStatus).not.toHaveBeenCalled();
    expect(result.skippedCount).toBe(1);
  });

  /*
   * Postgres hands a `timestamp` back without a zone ("2026-10-01 10:00:00.123456"), and the Hub writes
   * them as UTC. Every fixture above is an ISO string ending in Z, which names its zone and so hid that
   * the sync read the other kind in the PROCESS's zone: the Hub container runs in the host's.
   */
  describe.each(['Asia/Karachi', 'America/New_York', 'Pacific/Auckland'])(
    'timestamps as Postgres returns them, in a process running in %s',
    (zone) => {
      const originalTz = process.env.TZ;
      const asPostgres = (msAgo: number) => new Date(Date.now() - msAgo).toISOString().replace('T', ' ').replace('Z', '');

      beforeEach(() => {
        process.env.TZ = zone;
      });

      afterEach(() => {
        if (originalTz === undefined) {
          delete process.env.TZ;
        } else {
          process.env.TZ = originalTz;
        }
      });

      it('leaves an app that began updating a minute ago alone', async () => {
        appRepository.getApps.mockResolvedValue([
          { id: 4, appName: 'demo', appStoreSlug: 'ci-marketplace', status: 'updating', updatedAt: asPostgres(60 * 1000) },
        ] as never);

        const result = await service.syncAllAppStatuses();

        expect(result.skippedCount).toBe(1);
        expect(appRepository.updateAppById).not.toHaveBeenCalled();
        expect(appRepository.updateAppByIdIfStatus).not.toHaveBeenCalled();
      });

      it('still reports an app stuck in a transitional state for three hours', async () => {
        appRepository.getApps.mockResolvedValue([
          { id: 4, appName: 'demo', appStoreSlug: 'ci-marketplace', status: 'restarting', updatedAt: asPostgres(3 * 60 * 60 * 1000) },
        ] as never);

        const result = await service.syncAllAppStatuses();

        expect(result.skippedCount).toBe(0);
      });
    },
  );

  it('does not overwrite status when the app moved into a lifecycle transition since the snapshot', async () => {
    appRepository.getApps.mockResolvedValue([
      {
        id: 8,
        appName: 'demo',
        appStoreSlug: 'ci-marketplace',
        status: 'running',
        updatedAt: new Date().toISOString(),
      },
    ] as never);
    appRepository.updateAppByIdIfStatus.mockResolvedValue(false);

    const result = await service.syncAllAppStatuses();

    expect(appRepository.updateAppByIdIfStatus).toHaveBeenCalledWith(8, 'running', expect.objectContaining({ status: 'stopped' }));
    expect(result.skippedCount).toBe(1);
    expect(result.syncedCount).toBe(0);
  });

  it('reports warning coverage for mixed container states', async () => {
    appRepository.getApps.mockResolvedValue([
      {
        id: 5,
        appName: 'demo',
        appStoreSlug: 'ci-marketplace',
        status: 'running',
        updatedAt: new Date().toISOString(),
      },
    ] as never);
    docker.listContainers.mockResolvedValue([
      {
        State: 'running',
        Status: 'Up 5 seconds',
        Labels: { 'ci-os-hub.appurn': 'demo:ci-marketplace' },
      },
      {
        State: 'exited',
        Status: 'Exited (1) 1 second ago',
        Labels: { 'ci-os-hub.appurn': 'demo:ci-marketplace' },
      },
    ] as never);

    await service.syncAllAppStatuses();

    expect(errorReportingService.captureWarning).toHaveBeenCalledWith(
      'App demo:ci-marketplace has mixed container states',
      expect.objectContaining({ appUrn: 'demo:ci-marketplace', runningContainers: 1, totalContainers: 2 }),
      expect.objectContaining({ debounceKey: 'app-status-sync:mixed:demo:ci-marketplace' }),
    );
  });

  /*
   * The desktop's Stop Hub stops every app container with `docker stop`, so each one exits 0.
   * Counting a clean exit as healthy, which is there for one-shot init services, kept such an app
   * `running` with nothing running at all, and nothing offered to start it (Companion-Hub#1938).
   */
  it('marks an app stopped when every container exited cleanly', async () => {
    appRepository.getApps.mockResolvedValue([
      { id: 10, appName: 'wordpress', appStoreSlug: 'ci-marketplace', status: 'running', updatedAt: new Date().toISOString() },
    ] as never);
    docker.listContainers.mockResolvedValue([
      {
        Id: 'wp',
        State: 'exited',
        Status: 'Exited (0) 6 minutes ago',
        Labels: { 'ci-hub.appurn': 'wordpress:ci-marketplace' },
      },
      {
        Id: 'db',
        State: 'exited',
        Status: 'Exited (0) 6 minutes ago',
        Labels: { 'ci-hub.appurn': 'wordpress:ci-marketplace' },
      },
    ] as never);

    await service.syncAllAppStatuses();

    expect(appRepository.updateAppByIdIfStatus).toHaveBeenCalledWith(10, 'running', expect.objectContaining({ status: 'stopped' }));
    expect(sseService.emit).toHaveBeenCalledWith('app', { event: 'status_change', appUrn: 'wordpress:ci-marketplace', appStatus: 'stopped' });
  });

  it('keeps an app running when only its one-shot service has exited with an error', async () => {
    appFilesManager.getOneShotServiceNames.mockResolvedValue(new Set(['sync']));
    appRepository.getApps.mockResolvedValue([
      { id: 14, appName: 'listmonk', appStoreSlug: 'ci-marketplace', status: 'running', updatedAt: new Date().toISOString() },
    ] as never);
    docker.listContainers.mockResolvedValue([
      {
        Id: 'web',
        State: 'running',
        Status: 'Up 2 hours',
        Labels: { 'ci-hub.appurn': 'listmonk:ci-marketplace', 'com.docker.compose.service': 'web' },
      },
      {
        Id: 'sync',
        State: 'exited',
        Status: 'Exited (1) 2 hours ago',
        Labels: { 'ci-hub.appurn': 'listmonk:ci-marketplace', 'com.docker.compose.service': 'sync' },
      },
    ] as never);

    await service.syncAllAppStatuses();

    expect(appRepository.updateAppByIdIfStatus).not.toHaveBeenCalled();
    expect(errorReportingService.captureWarning).not.toHaveBeenCalled();
  });

  it('marks an app stopped when a long-running service exited with an error, one-shot or no one-shot beside it', async () => {
    appFilesManager.getOneShotServiceNames.mockResolvedValue(new Set(['sync']));
    appRepository.getApps.mockResolvedValue([
      { id: 15, appName: 'listmonk', appStoreSlug: 'ci-marketplace', status: 'running', updatedAt: new Date().toISOString() },
    ] as never);
    docker.listContainers.mockResolvedValue([
      {
        Id: 'web',
        State: 'running',
        Status: 'Up 2 hours',
        Labels: { 'ci-hub.appurn': 'listmonk:ci-marketplace', 'com.docker.compose.service': 'web' },
      },
      {
        Id: 'sync',
        State: 'exited',
        Status: 'Exited (1) 2 hours ago',
        Labels: { 'ci-hub.appurn': 'listmonk:ci-marketplace', 'com.docker.compose.service': 'sync' },
      },
      {
        Id: 'worker',
        State: 'exited',
        Status: 'Exited (1) 2 hours ago',
        Labels: { 'ci-hub.appurn': 'listmonk:ci-marketplace', 'com.docker.compose.service': 'worker' },
      },
    ] as never);

    await service.syncAllAppStatuses();

    expect(appRepository.updateAppByIdIfStatus).toHaveBeenCalledWith(15, 'running', expect.objectContaining({ status: 'stopped' }));
  });

  it('keeps an app running when only its one-shot init service has exited cleanly', async () => {
    appRepository.getApps.mockResolvedValue([
      { id: 11, appName: 'ci-memory', appStoreSlug: 'ci-marketplace', status: 'running', updatedAt: new Date().toISOString() },
    ] as never);
    docker.listContainers.mockResolvedValue([
      {
        Id: 'api',
        State: 'running',
        Status: 'Up 2 hours',
        Labels: { 'ci-hub.appurn': 'ci-memory:ci-marketplace' },
      },
      {
        Id: 'migrate',
        State: 'exited',
        Status: 'Exited (0) 2 hours ago',
        Labels: { 'ci-hub.appurn': 'ci-memory:ci-marketplace' },
      },
    ] as never);

    await service.syncAllAppStatuses();

    expect(appRepository.updateAppByIdIfStatus).not.toHaveBeenCalled();
  });

  /*
   * Every container exiting 0 means something stopped the app on purpose. A stop from the Hub reports
   * no crash, so this one doesn't either: no app.crashed for the agent, nothing to error reporting.
   */
  it('reports no crash for an app it marks stopped because every container exited cleanly', async () => {
    appRepository.getApps.mockResolvedValue([
      { id: 12, appName: 'wordpress', appStoreSlug: 'ci-marketplace', status: 'running', updatedAt: new Date().toISOString() },
    ] as never);
    docker.listContainers.mockResolvedValue([
      {
        Id: 'wp',
        State: 'exited',
        Status: 'Exited (0) 6 minutes ago',
        Labels: { 'ci-hub.appurn': 'wordpress:ci-marketplace' },
      },
      {
        Id: 'db',
        State: 'exited',
        Status: 'Exited (0) 6 minutes ago',
        Labels: { 'ci-hub.appurn': 'wordpress:ci-marketplace' },
      },
    ] as never);

    await service.syncAllAppStatuses();

    expect(appRepository.updateAppByIdIfStatus).toHaveBeenCalledWith(12, 'running', expect.objectContaining({ status: 'stopped' }));
    expect(agentNotifyService.notify).not.toHaveBeenCalled();
    expect(errorReportingService.reportAppFailure).not.toHaveBeenCalled();
  });

  it('still reports a crash when one of the stopped containers exited with an error', async () => {
    appRepository.getApps.mockResolvedValue([
      { id: 13, appName: 'wordpress', appStoreSlug: 'ci-marketplace', status: 'running', updatedAt: new Date().toISOString() },
    ] as never);
    docker.listContainers.mockResolvedValue([
      {
        Id: 'wp',
        State: 'exited',
        Status: 'Exited (137) 1 minute ago',
        Labels: { 'ci-hub.appurn': 'wordpress:ci-marketplace' },
      },
      {
        Id: 'db',
        State: 'exited',
        Status: 'Exited (0) 1 minute ago',
        Labels: { 'ci-hub.appurn': 'wordpress:ci-marketplace' },
      },
    ] as never);

    await service.syncAllAppStatuses();

    expect(appRepository.updateAppByIdIfStatus).toHaveBeenCalledWith(13, 'running', expect.objectContaining({ status: 'stopped' }));
    expect(agentNotifyService.notify).toHaveBeenCalledWith('app.crashed', expect.objectContaining({ appUrn: 'wordpress:ci-marketplace' }), 'high');
    expect(errorReportingService.reportAppFailure).toHaveBeenCalledWith(
      expect.objectContaining({ appUrn: 'wordpress:ci-marketplace', phase: 'crash' }),
    );
  });

  it('reports top-level sync failures to Sentry so crash detection outages are visible', async () => {
    const boom = new Error('docker list failed');
    appRepository.getApps.mockRejectedValue(boom);

    const result = await service.syncAllAppStatuses();

    expect(result.success).toBe(false);
    expect(errorReportingService.captureException).toHaveBeenCalledWith(boom, { surface: 'app-status-sync' });
  });

  it('treats an unreachable Docker socket as a warning, not an error on every pass', async () => {
    docker.listContainers.mockRejectedValue(
      Object.assign(new Error('connect EACCES /var/run/docker.sock'), { code: 'EACCES', address: '/var/run/docker.sock' }),
    );

    const result = await service.syncAllAppStatuses();

    expect(result.success).toBe(false);
    expect(errorReportingService.captureException).not.toHaveBeenCalled();
    expect(errorReportingService.captureWarning).toHaveBeenCalledWith(
      'App status sync cannot reach the Docker socket',
      { surface: 'app-status-sync' },
      { debounceKey: 'app-status-sync:docker-socket', debounceMs: 60 * 60_000 },
    );
  });

  it('treats a Docker call the read-only proxy refuses as a warning, not an error on every pass', async () => {
    docker.listContainers.mockRejectedValue(
      Object.assign(new Error('(HTTP code 403) unexpected - blocked by the read-only test proxy '), { statusCode: 403 }),
    );

    const result = await service.syncAllAppStatuses();

    expect(result.success).toBe(false);
    expect(errorReportingService.captureException).not.toHaveBeenCalled();
    expect(errorReportingService.captureWarning).toHaveBeenCalledWith(
      'App status sync was refused by the read-only Docker proxy',
      { surface: 'app-status-sync' },
      { debounceKey: 'app-status-sync:docker-proxy-refused', debounceMs: 60 * 60_000 },
    );
  });

  it('keeps any other Docker refusal an error', async () => {
    docker.listContainers.mockRejectedValue(Object.assign(new Error('(HTTP code 403) unexpected - forbidden '), { statusCode: 403 }));

    await service.syncAllAppStatuses();

    expect(errorReportingService.captureException).toHaveBeenCalledWith(expect.any(Error), { surface: 'app-status-sync' });
    expect(errorReportingService.captureWarning).not.toHaveBeenCalled();
  });

  it('reports a running → stopped crash without sending app logs to telemetry', async () => {
    appRepository.getApps.mockResolvedValue([
      {
        id: 9,
        appName: 'remotion-studio',
        appStoreSlug: 'ci-marketplace',
        status: 'running',
        updatedAt: new Date().toISOString(),
      },
    ] as never);
    docker.listContainers.mockResolvedValue([
      {
        State: 'exited',
        Status: 'Exited (1) 2 seconds ago',
        Labels: { 'ci-os-hub.appurn': 'remotion-studio:ci-marketplace' },
      },
    ] as never);
    dockerReadFacade.diagnoseAppContainers.mockResolvedValue({
      unhealthy: [{ name: 'remotion-studio_ci-marketplace-1', state: 'Exited (1)', logs: 'Error: out of memory' }],
      healthy: [],
    });

    await service.syncAllAppStatuses();

    expect(dockerReadFacade.diagnoseAppContainers).toHaveBeenCalledWith('remotion-studio:ci-marketplace');
    expect(errorReportingService.reportAppFailure).toHaveBeenCalledWith({
      appUrn: 'remotion-studio:ci-marketplace',
      phase: 'crash',
      message: 'App transitioned from running to stopped during status sync\nremotion-studio_ci-marketplace-1 (Exited (1))',
      containers: [{ name: 'remotion-studio_ci-marketplace-1', state: 'Exited (1)' }],
    });
    expect(JSON.stringify(errorReportingService.reportAppFailure.mock.calls)).not.toContain('Error: out of memory');
  });

  describe('app containers without an app row', () => {
    // A database wiped while its apps kept running: the containers still carry the Hub's labels,
    // but no row names them, so nothing in the Hub can stop, expose, or uninstall them.
    const hermes = [
      {
        Id: 'h1',
        Names: ['/ci-hermes_ci-marketplace-ci-hermes-1'],
        State: 'running',
        Status: 'Up 4 days',
        Labels: { 'ci-hub.managed': 'true', 'ci-hub.appurn': 'ci-hermes:ci-marketplace' },
      },
      {
        Id: 'h2',
        Names: ['/ci-hermes_ci-marketplace-ci-hermes-gateway-1'],
        State: 'running',
        Status: 'Up 4 days',
        Labels: { 'ci-hub.appurn': 'ci-hermes:ci-marketplace' },
      },
    ];
    const tracked = {
      Id: 'f1',
      Names: ['/flatnotes_ci-marketplace-flatnotes-1'],
      State: 'running',
      Status: 'Up',
      Labels: { 'ci-hub.appurn': 'flatnotes:ci-marketplace' },
    };
    const warnings = () => logger.warn.mock.calls.map(([message]) => String(message)).filter((message) => message.includes('without an app record'));

    beforeEach(() => {
      appRepository.getApps.mockResolvedValue([
        { id: 1, appName: 'flatnotes', appStoreSlug: 'ci-marketplace', status: 'running', updatedAt: new Date().toISOString() },
      ] as never);
    });

    it('names them once per URN, reports to Sentry, and leaves tracked apps and the containers alone', async () => {
      docker.listContainers.mockResolvedValue([...hermes, tracked] as never);

      await service.syncAllAppStatuses();
      await service.syncAllAppStatuses();

      expect(warnings()).toEqual([expect.stringContaining('ci-hermes:ci-marketplace')]);
      expect(warnings()[0]).toContain('ci-hermes_ci-marketplace-ci-hermes-1, ci-hermes_ci-marketplace-ci-hermes-gateway-1');
      expect(warnings()[0]).not.toContain('flatnotes');
      expect(errorReportingService.captureWarning).toHaveBeenCalledWith(
        'Hub app containers without an app record',
        { appUrn: 'ci-hermes:ci-marketplace', containers: ['ci-hermes_ci-marketplace-ci-hermes-1', 'ci-hermes_ci-marketplace-ci-hermes-gateway-1'] },
        expect.objectContaining({ debounceKey: 'app-status-sync:untracked:ci-hermes:ci-marketplace' }),
      );
      expect(appRepository.updateAppByIdIfStatus).not.toHaveBeenCalled();
    });

    it('reports again when the containers come back after being cleared', async () => {
      docker.listContainers.mockResolvedValue([...hermes, tracked] as never);
      await service.syncAllAppStatuses();
      docker.listContainers.mockResolvedValue([tracked] as never);
      await service.syncAllAppStatuses();
      docker.listContainers.mockResolvedValue([...hermes, tracked] as never);
      await service.syncAllAppStatuses();

      expect(warnings()).toHaveLength(2);
    });
  });

  /*
   * WordPress installed when the Hub login was off by default and its folder deleted by an update
   * while its containers went on running. Nothing rebuilt them, so Traefik went on routing the public
   * address from their labels with no login while the app's settings had it on.
   */
  describe('an app routed without the Hub login it has on', () => {
    const appUrn = 'wordpress:ci-marketplace';
    const row = (overrides: Record<string, unknown> = {}) => ({
      id: 21,
      appName: 'wordpress',
      appStoreSlug: 'ci-marketplace',
      status: 'running',
      enableAuth: true,
      config: { exposureMode: 'cloudflare' },
      updatedAt: new Date(Date.now() - 60 * 60 * 1000).toISOString(),
      ...overrides,
    });
    const chain = 'ci-hub-edge-headers@file,wordpress-ci-marketplace-public-host@docker';
    const web = (middlewares = chain) => ({
      Id: 'web',
      Names: ['/wordpress_ci-marketplace-wordpress-1'],
      State: 'running',
      Status: 'Up 2 hours',
      Labels: {
        'ci-hub.appurn': appUrn,
        'traefik.enable': 'true',
        'traefik.http.routers.wordpress-ci-marketplace-insecure.rule': 'Host(`wordpress-dev-org.localhost`)',
        'traefik.http.routers.wordpress-ci-marketplace-insecure.middlewares': middlewares,
      },
    });
    const db = {
      Id: 'db',
      Names: ['/wordpress_ci-marketplace-wordpress-db-1'],
      State: 'running',
      Status: 'Up 2 hours',
      Labels: { 'ci-hub.appurn': appUrn },
    };
    const userComposePath = '/data/user-config/ci-marketplace/wordpress/docker-compose.yml';
    let containers: Map<string, { stop: ReturnType<typeof vi.fn>; remove: ReturnType<typeof vi.fn> }>;
    let traefikConfigService: MockProxy<TraefikConfigService>;
    let exposureSyncService: MockProxy<ExposureSyncService>;

    beforeEach(() => {
      containers = new Map(
        ['web', 'db'].map((id) => [id, { stop: vi.fn().mockResolvedValue(undefined), remove: vi.fn().mockResolvedValue(undefined) }]),
      );
      docker.getContainer.mockImplementation((id: string) => containers.get(id) as never);
      traefikConfigService = mock<TraefikConfigService>();
      traefikConfigService.regenerateTraefikConfig.mockResolvedValue();
      exposureSyncService = mock<ExposureSyncService>();
      exposureSyncService.purgeEdgeCache.mockResolvedValue();
      appFilesManager.getUserComposeFile.mockResolvedValue({ path: userComposePath, content: null });

      const config = mock<ConfigurationService>();
      config.get.mockImplementation((key: string) => (key === 'userSettings' ? { eventsTimeout: 5 } : {}));
      const systemEventsQueue = mock<SystemEventsQueue>();
      service = new AppStatusSyncService(
        logger,
        appRepository,
        sseService,
        systemEventsQueue,
        config,
        docker,
        installPipelineTracker,
        operationRegistry,
        agentNotifyService,
        errorReportingService,
        undefined,
        dockerReadFacade as never,
        undefined,
        appFilesManager,
        traefikConfigService,
        exposureSyncService,
      );
    });

    it('takes every container of the app down, reads it as stopped and reports no crash', async () => {
      appRepository.getApps.mockResolvedValue([row()] as never);
      docker.listContainers.mockResolvedValue([web(), db] as never);

      await service.syncAllAppStatuses();

      for (const container of containers.values()) {
        expect(container.stop).toHaveBeenCalledWith();
        expect(container.remove).toHaveBeenCalledWith({ force: true, v: false });
      }
      expect(appRepository.updateAppByIdIfStatus).toHaveBeenCalledWith(21, 'running', { status: 'stopped' });
      expect(sseService.emit).toHaveBeenCalledWith('app', { event: 'status_change', appUrn, appStatus: 'stopped' });
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('wordpress-ci-marketplace-insecure'));
      expect(errorReportingService.captureWarning).toHaveBeenCalledWith(
        'Took down an app routed without its Hub login',
        { appUrn, routers: ['wordpress-ci-marketplace-insecure'] },
        expect.objectContaining({ debounceKey: `app-status-sync:routed-without-login:${appUrn}` }),
      );
      expect(agentNotifyService.notify).not.toHaveBeenCalled();
      expect(errorReportingService.reportAppFailure).not.toHaveBeenCalled();
    });

    it("rebuilds the routes and clears Cloudflare's copies of a Public web app once nothing serves it", async () => {
      appRepository.getApps.mockResolvedValue([row()] as never);
      docker.listContainers.mockResolvedValue([web(), db] as never);

      await service.syncAllAppStatuses();

      expect(traefikConfigService.regenerateTraefikConfig).toHaveBeenCalledTimes(1);
      expect(containers.get('web')?.remove.mock.invocationCallOrder[0]).toBeLessThan(
        traefikConfigService.regenerateTraefikConfig.mock.invocationCallOrder[0] ?? 0,
      );
      expect(exposureSyncService.purgeEdgeCache).toHaveBeenCalledWith(appUrn);
    });

    it('purges nothing for an app that is not on Public web', async () => {
      appRepository.getApps.mockResolvedValue([row({ config: { exposureMode: 'tailscale' } })] as never);
      docker.listContainers.mockResolvedValue([web(), db] as never);

      await service.syncAllAppStatuses();

      expect(containers.get('web')?.remove).toHaveBeenCalled();
      expect(exposureSyncService.purgeEdgeCache).not.toHaveBeenCalled();
    });

    it('leaves an app whose containers carry the login', async () => {
      appRepository.getApps.mockResolvedValue([row()] as never);
      docker.listContainers.mockResolvedValue([web(`${chain},ci-hub@file`), db] as never);

      await service.syncAllAppStatuses();

      expect(docker.getContainer).not.toHaveBeenCalled();
      expect(appRepository.updateAppByIdIfStatus).not.toHaveBeenCalled();
    });

    it('leaves an app whose login the operator switched off', async () => {
      appRepository.getApps.mockResolvedValue([row({ enableAuth: false })] as never);
      docker.listContainers.mockResolvedValue([web(), db] as never);

      await service.syncAllAppStatuses();

      expect(docker.getContainer).not.toHaveBeenCalled();
      expect(appRepository.updateAppByIdIfStatus).not.toHaveBeenCalled();
    });

    it('leaves an app an operation holds: a restart is putting the login on it', async () => {
      appRepository.getApps.mockResolvedValue([row()] as never);
      docker.listContainers.mockResolvedValue([web(), db] as never);
      operationRegistry.register(appUrn as never, { requestId: 'req-21', command: 'restart', tier: 'safe' });

      await service.syncAllAppStatuses();

      expect(docker.getContainer).not.toHaveBeenCalled();
    });

    // A Restart a person asked for holds only a claim while its entitlement check asks the Portal.
    it('leaves an app a command has claimed but not dispatched yet', async () => {
      appRepository.getApps.mockResolvedValue([row()] as never);
      docker.listContainers.mockResolvedValue([web(), db] as never);
      operationRegistry.claim(appUrn as never, 'restart');

      await service.syncAllAppStatuses();

      expect(docker.getContainer).not.toHaveBeenCalled();
    });

    it('holds the app while it takes it down, so a start sent meanwhile is refused instead of racing it', async () => {
      appRepository.getApps.mockResolvedValue([row()] as never);
      docker.listContainers.mockResolvedValue([web(), db] as never);
      let claimDuringRemoval: ReturnType<AppOperationRegistry['claim']> | undefined;
      containers.get('web')?.stop.mockImplementation(async () => {
        claimDuringRemoval = operationRegistry.claim(appUrn as never, 'start');
      });

      await service.syncAllAppStatuses();

      expect(claimDuringRemoval).toEqual({ claimed: false, busy: { command: 'stop', stage: 'claimed' } });
      expect(operationRegistry.liveOperation(appUrn as never)).toBeUndefined();
    });

    it('leaves an app whose routed container is already stopped', async () => {
      appRepository.getApps.mockResolvedValue([row({ status: 'stopped' })] as never);
      docker.listContainers.mockResolvedValue([{ ...web(), State: 'exited', Status: 'Exited (0) 2 hours ago' }] as never);

      await service.syncAllAppStatuses();

      expect(docker.getContainer).not.toHaveBeenCalled();
    });

    // The database is gone by then while what Docker listed still has it running. The next pass reads Docker again.
    it('says so and leaves the status alone this pass when Docker keeps a container', async () => {
      appRepository.getApps.mockResolvedValue([row({ status: 'stopped' })] as never);
      docker.listContainers.mockResolvedValue([web(), db] as never);
      containers.get('web')?.remove.mockRejectedValue(Object.assign(new Error('conflict'), { statusCode: 409 }));

      const result = await service.syncAllAppStatuses();

      expect(containers.get('db')?.remove).toHaveBeenCalled();
      expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('Taking it down failed'));
      expect(errorReportingService.captureWarning).toHaveBeenCalledWith(
        'Could not take down an app routed without its Hub login',
        { appUrn, routers: ['wordpress-ci-marketplace-insecure'] },
        expect.anything(),
      );
      expect(appRepository.updateAppByIdIfStatus).not.toHaveBeenCalled();
      expect(traefikConfigService.regenerateTraefikConfig).not.toHaveBeenCalled();
      expect(result).toMatchObject({ syncedCount: 0, skippedCount: 1 });
    });

    /*
     * The operator's own user config may add a router of the app's without the login. The app sandbox
     * lets it. Compose lays it over the Hub's labels on every start, so it is no sign of an older Hub.
     */
    describe("with a router from the app's user config", () => {
      const withLogin = `${chain},ci-hub@file`;
      const adminRouter = {
        'traefik.http.routers.wordpress-ci-marketplace-admin.rule': 'Host(`wordpress-dev-org.localhost`) && PathPrefix(`/wp-admin`)',
        'traefik.http.routers.wordpress-ci-marketplace-admin.service': 'wordpress-ci-marketplace',
      };
      const override = [
        'services:',
        '  wordpress:',
        '    labels:',
        '      - traefik.http.routers.wordpress-ci-marketplace-admin.rule=Host(`wordpress-dev-org.localhost`) && PathPrefix(`/wp-admin`)',
        '      - traefik.http.routers.wordpress-ci-marketplace-admin.service=wordpress-ci-marketplace',
        '',
      ].join('\n');
      const webWith = (middlewares: string) => ({ ...web(middlewares), Labels: { ...web(middlewares).Labels, ...adminRouter } });

      beforeEach(() => {
        appFilesManager.getUserComposeFile.mockResolvedValue({ path: userComposePath, content: override });
      });

      it('leaves it as configured and says so once', async () => {
        appRepository.getApps.mockResolvedValue([row({ userConfigEnabled: true })] as never);
        docker.listContainers.mockResolvedValue([webWith(withLogin), db] as never);

        await service.syncAllAppStatuses();
        await service.syncAllAppStatuses();

        expect(docker.getContainer).not.toHaveBeenCalled();
        expect(appRepository.updateAppByIdIfStatus).not.toHaveBeenCalled();
        const notes = logger.info.mock.calls.filter(([message]) => String(message).includes('user config routes'));
        expect(notes).toEqual([[expect.stringContaining('wordpress-ci-marketplace-admin')]]);
        expect(logger.warn).not.toHaveBeenCalledWith(expect.stringContaining('older Hub'));
      });

      it('still takes down the routers an older Hub made, naming only those', async () => {
        appRepository.getApps.mockResolvedValue([row({ userConfigEnabled: true })] as never);
        docker.listContainers.mockResolvedValue([webWith(chain), db] as never);

        await service.syncAllAppStatuses();

        expect(containers.get('web')?.remove).toHaveBeenCalled();
        expect(errorReportingService.captureWarning).toHaveBeenCalledWith(
          'Took down an app routed without its Hub login',
          { appUrn, routers: ['wordpress-ci-marketplace-insecure'] },
          expect.anything(),
        );
      });

      // The Hub still puts its login on that router, so a container without it there is an older Hub's.
      it("still counts one of the Hub's own routers the user config changes but leaves the chain of", async () => {
        appFilesManager.getUserComposeFile.mockResolvedValue({
          path: userComposePath,
          content: 'services:\n  wordpress:\n    labels:\n      traefik.http.routers.wordpress-ci-marketplace-insecure.priority: "100"\n',
        });
        appRepository.getApps.mockResolvedValue([row({ userConfigEnabled: true })] as never);
        docker.listContainers.mockResolvedValue([web(), db] as never);

        await service.syncAllAppStatuses();

        expect(containers.get('web')?.remove).toHaveBeenCalled();
      });

      it("leaves one of the Hub's own routers whose chain the user config sets", async () => {
        appFilesManager.getUserComposeFile.mockResolvedValue({
          path: userComposePath,
          content: `services:\n  wordpress:\n    labels:\n      traefik.http.routers.wordpress-ci-marketplace-insecure.middlewares: "${chain}"\n`,
        });
        appRepository.getApps.mockResolvedValue([row({ userConfigEnabled: true })] as never);
        docker.listContainers.mockResolvedValue([web(), db] as never);

        await service.syncAllAppStatuses();

        expect(docker.getContainer).not.toHaveBeenCalled();
      });

      it('counts it like any other router once the user config is turned off', async () => {
        appRepository.getApps.mockResolvedValue([row({ userConfigEnabled: false })] as never);
        docker.listContainers.mockResolvedValue([webWith(withLogin), db] as never);

        await service.syncAllAppStatuses();

        expect(containers.get('web')?.remove).toHaveBeenCalled();
        expect(errorReportingService.captureWarning).toHaveBeenCalledWith(
          'Took down an app routed without its Hub login',
          { appUrn, routers: ['wordpress-ci-marketplace-admin'] },
          expect.anything(),
        );
      });
    });
  });
});
