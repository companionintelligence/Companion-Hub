import { AppCommandDeadline } from '@/common/helpers/app-command-deadline';
import { HUB_ACTIONS, type HubAction } from '@/core/portal/hub-actions';
import type { ActorCheckContext, LifecycleActor, SystemLifecycleReason } from '@/core/portal/lifecycle-actor';
import { MarketplaceWhoIsService } from '@/core/portal/marketplace-whois.service';
import { Test, TestingModule } from '@nestjs/testing';
import { ModuleRef } from '@nestjs/core';
import { PortExposeService } from '@/modules/custom-apps/port-expose.service';
import { TailscaleService } from '@/modules/tailscale/tailscale.service';
import { AppLifecycleService } from '../app-lifecycle.service';
import { buildRestoreInstallForm } from '../app-rehydration';
import { HubAccessService } from '../hub-access.service';
import { ForwardAuthSecretResolver } from '@/modules/auth/forward-auth-secret.resolver';
import { AppInstallValidator } from '../app-install-validator.service';
import { ExposureSyncService } from '../exposure-sync.service';
import { LoggerService } from '@/core/logger/logger.service';
import { AppEventsQueue } from '@/modules/queue/entities/app-events';
import { QUEUE_UNAVAILABLE_CODE } from '@/modules/queue/queue.constants';
import { AppLifecycleCommandFactory } from '../app-lifecycle-command.factory';
import { AppsRepository } from '@/modules/apps/apps.repository';
import { ConfigurationService } from '@/core/config/configuration.service';
import { MarketplaceService } from '@/modules/marketplace/marketplace.service';
import { ImageSizeService } from '@/modules/marketplace/image-size.service';
import { AppsService } from '@/modules/apps/apps.service';
import { AppRuntimeMonitorService } from '@/modules/apps/app-runtime-monitor.service';
import { AppFilesManager } from '@/modules/apps/app-files-manager';
import { SSEService } from '@/core/sse/sse.service';
import { BackupManager } from '@/modules/backups/backup.manager';
import { CloudflareClientService } from '@/modules/cloudflare/cloudflare-client.service';
import { RegistrationService } from '@/modules/registration/registration.service';
import { ReposHelpers } from '@/modules/app-stores/repos.helpers';
import { AppStoreService } from '@/modules/app-stores/app-store.service';
import { InstallPipelineTracker } from '@/modules/apps/install-pipeline.tracker';
import { AppOperationRegistry } from '../app-operation-registry';
import { AppStatusSyncService } from '../app-status-sync.service';
import { DockerReadFacade } from '@/modules/docker/docker-read.facade';
import { DockerService } from '@/modules/docker/docker.service';
import { APP_ASYNC_MUTEX } from '@/utils/mutex/mutex.module';
import { mock, MockProxy } from 'vitest-mock-extended';
import { vi, describe, it, expect, beforeEach, afterEach } from 'vitest';
import { AgentNotifyService } from '@/modules/agent-notify/agent-notify.service';
import { ErrorReportingService } from '@/core/error-reporting/error-reporting.service';
import type { AppUrn } from '@ci-hub/common/types';
import { createAppUrn } from '@/common/helpers/app-helpers';
import { INFERENCE_ENV_REFRESHER } from '@/common/helpers/inference-env-refresh';
import * as registrationRecoveryState from '../registration-recovery-state';
import { parseComposeJson } from '@ci-hub/common/schemas';
import { MarketplaceEntitlementService } from '@/core/portal/marketplace-entitlement.service';
import { TranslatableError } from '@/common/error/translatable-error';
import { HttpStatus } from '@nestjs/common';
import { assertHostDevicesAvailable } from '../commands/host-device-preflight';
import { PortManagerService } from '@/modules/network/port-manager.service';
import { EnvUtils } from '@/modules/env/env.utils';
import type { Request } from 'express';
import type { ApiKeyContext, ApiKeyService } from '@/modules/api-keys/api-key.service';
import type { SystemEventsQueue } from '@/modules/queue/entities/system-events';
import type Dockerode from 'dockerode';
import { mcpCallContext } from '@/modules/mcp/mcp-call-context';
import { McpToolRegistry } from '@/modules/mcp/mcp-tool-registry.service';
import { AppLifecycleTools } from '@/modules/mcp/tools/app-lifecycle.tools';
import { AppLifecycleController } from '../app-lifecycle.controller';

// buildInstallPlan's image listing goes through extractComposeImages -> parseComposeJson; the
// schema itself has its own coverage elsewhere, so keep this suite focused on plan orchestration.
vi.mock('@ci-hub/common/schemas', async (importOriginal) => ({
  ...((await importOriginal()) as any),
  parseComposeJson: vi.fn().mockReturnValue({ services: [], overrides: [] }),
}));

// assertHostDevicesAvailable has its own coverage in host-device-preflight's own tests; here it's
// just one of buildInstallPlan's four checks, so stub it rather than standing up its full compose
// + filesystem dependency chain.
vi.mock('../commands/host-device-preflight', () => ({
  assertHostDevicesAvailable: vi.fn().mockResolvedValue(undefined),
}));

// The shared setup keeps `node:fs` in memory, but not `node:fs/promises`. Through that one the service
// remembers which Hub version it checked the AI apps for, so without this the test needs a writable /data.
vi.mock('node:fs/promises', async () => {
  const { default: fs } = await import('node:fs');
  return { ...fs.promises, default: fs.promises };
});

/** Install mechanics, not authorization, are under test here — the gate itself is covered in its own block. */
const TEST_ACTOR: LifecycleActor = { kind: 'exempt', principal: 'cli' };

/** The Start a reinstall dispatches under the install's own claim on the app. */
type ReinstallStart = { dispatchStart: (params: { appUrn: AppUrn }) => Promise<{ requestId: string }> };

describe('AppLifecycleService', () => {
  let service: AppLifecycleService;
  let exposureSyncService: ExposureSyncService;
  let logger: MockProxy<LoggerService>;
  let appEventsQueue: MockProxy<AppEventsQueue>;
  let commandFactory: MockProxy<AppLifecycleCommandFactory>;
  let appsRepository: MockProxy<AppsRepository>;
  let configService: MockProxy<ConfigurationService>;
  let marketplaceService: MockProxy<MarketplaceService>;
  let imageSizeService: MockProxy<ImageSizeService>;
  let appsService: MockProxy<AppsService>;
  let appRuntimeMonitor: MockProxy<AppRuntimeMonitorService>;
  let dockerService: MockProxy<DockerService>;
  let appFilesManager: MockProxy<AppFilesManager>;
  let sseService: MockProxy<SSEService>;
  let backupManager: MockProxy<BackupManager>;
  let cloudflareClientService: MockProxy<CloudflareClientService>;
  let registrationService: MockProxy<RegistrationService>;
  let reposHelpers: MockProxy<ReposHelpers>;
  let appStoreService: MockProxy<AppStoreService>;
  let mutex: any;
  let installPipelineTracker: InstallPipelineTracker;
  let operationRegistry: AppOperationRegistry;
  let appStatusSync: MockProxy<AppStatusSyncService>;
  let agentNotifyService: MockProxy<AgentNotifyService>;
  let errorReportingService: MockProxy<ErrorReportingService>;

  /** What every log line giving up a domain another Hub holds names as the remedy. */
  const REMEDY = 'organization settings → domains';
  /** The warning lines logged so far. Reads `logger` when called, so it follows the mock `beforeEach` creates. */
  const warnings = () => logger.warn.mock.calls.map(([line]) => String(line));

  beforeEach(async () => {
    logger = mock<LoggerService>();
    appEventsQueue = mock<AppEventsQueue>();
    commandFactory = mock<AppLifecycleCommandFactory>();
    appsRepository = mock<AppsRepository>();
    // Completion handlers use a compare-and-set write; default to "applied" so
    // their SSE emissions fire unless a test exercises the takeover race.
    appsRepository.updateAppByIdIfStatus.mockResolvedValue(true);
    configService = mock<ConfigurationService>();
    configService.getInferencePreferences.mockReturnValue({
      preferredBackend: null,
      preferredModel: null,
      preferredEmbeddingModel: null,
      preferredVisionModel: null,
    });
    marketplaceService = mock<MarketplaceService>();
    imageSizeService = mock<ImageSizeService>();
    appsService = mock<AppsService>();
    appRuntimeMonitor = mock<AppRuntimeMonitorService>();
    dockerService = mock<DockerService>();
    dockerService.userConfigViolations.mockResolvedValue([]);
    appFilesManager = mock<AppFilesManager>();
    sseService = mock<SSEService>();
    backupManager = mock<BackupManager>();
    cloudflareClientService = mock<CloudflareClientService>();
    registrationService = mock<RegistrationService>();
    reposHelpers = mock<ReposHelpers>();
    appStoreService = mock<AppStoreService>();

    const release = vi.fn();
    mutex = {
      acquire: vi.fn().mockResolvedValue(release),
    };
    installPipelineTracker = new InstallPipelineTracker();
    operationRegistry = new AppOperationRegistry(logger);
    appStatusSync = mock<AppStatusSyncService>();
    // Docker has no answer unless a test gives one, so a failure settles on the status it implies.
    appStatusSync.statusAfterFailure.mockImplementation(async (_appUrn, implied) => implied);
    agentNotifyService = mock<AgentNotifyService>();
    errorReportingService = mock<ErrorReportingService>();
    appsService.getInstallQueueState.mockResolvedValue({ active: null, queued: [] });

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        AppLifecycleService,
        ExposureSyncService,
        AppInstallValidator,
        { provide: LoggerService, useValue: logger },
        { provide: AppEventsQueue, useValue: appEventsQueue },
        { provide: AppLifecycleCommandFactory, useValue: commandFactory },
        { provide: AppsRepository, useValue: appsRepository },
        { provide: ConfigurationService, useValue: configService },
        { provide: MarketplaceService, useValue: marketplaceService },
        { provide: ImageSizeService, useValue: imageSizeService },
        { provide: AppsService, useValue: appsService },
        { provide: AppRuntimeMonitorService, useValue: appRuntimeMonitor },
        { provide: AppFilesManager, useValue: appFilesManager },
        { provide: DockerService, useValue: dockerService },
        { provide: DockerReadFacade, useValue: mock<DockerReadFacade>() },
        { provide: SSEService, useValue: sseService },
        { provide: BackupManager, useValue: backupManager },
        { provide: CloudflareClientService, useValue: cloudflareClientService },
        { provide: RegistrationService, useValue: registrationService },
        { provide: ReposHelpers, useValue: reposHelpers },
        { provide: AppStoreService, useValue: appStoreService },
        { provide: APP_ASYNC_MUTEX, useValue: mutex },
        { provide: InstallPipelineTracker, useValue: installPipelineTracker },
        { provide: AppOperationRegistry, useValue: operationRegistry },
        { provide: AppStatusSyncService, useValue: appStatusSync },
        { provide: AgentNotifyService, useValue: agentNotifyService },
        { provide: ErrorReportingService, useValue: errorReportingService },
        { provide: ModuleRef, useValue: { get: vi.fn() } },
      ],
    }).compile();

    configService.getConfig.mockReturnValue({ isProduction: false, userSettings: { localDomain: 'lan' } } as any);
    appRuntimeMonitor.getAppRuntimeHealth.mockResolvedValue({
      appUrn: 'test-app',
      appName: 'test-app',
      status: 'running',
      cpuPercent: 0,
      memoryUsageBytes: 0,
      memoryLimitBytes: 0,
      highCpu: false,
      sustainedHighCpu: false,
      responsive: true,
      degraded: false,
      forceStopEligible: false,
      reason: null,
      cpuLimit: null,
      usesDefaultCpuLimit: false,
      sampledAt: new Date().toISOString(),
      containers: [],
    } as any);

    service = module.get<AppLifecycleService>(AppLifecycleService);
    exposureSyncService = module.get<ExposureSyncService>(ExposureSyncService);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('should subscribe to queue on init', () => {
    expect(appEventsQueue.onEvent).toHaveBeenCalled();
  });

  describe('invokeCommand', () => {
    // RabbitMQ redelivers an install the restart cut off before bootstrap has loaded the stores (#2286).
    it('waits for the app stores before running a redelivered command', async () => {
      const data = { appUrn: 'test-app', command: 'install', requestId: '00000000-0000-4000-8000-000000000002', form: {} } as any;
      const command = { execute: vi.fn().mockResolvedValue({ success: true, message: 'OK' }) };
      commandFactory.createCommand.mockReturnValue(command as any);
      appsRepository.getAppByUrn.mockResolvedValue({ id: 1, status: 'installing' } as any);
      let storesLoaded: () => void = () => undefined;
      marketplaceService.whenInitialized.mockReturnValueOnce(
        new Promise<void>((resolve) => {
          storesLoaded = resolve;
        }),
      );

      const running = service.invokeCommand(data, vi.fn());
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(command.execute).not.toHaveBeenCalled();

      storesLoaded();
      await running;
      expect(command.execute).toHaveBeenCalledWith('test-app', expect.anything(), expect.anything());
    });

    // Startup recovery fails an install still waiting its turn. Its message still comes (#2286).
    it.each([
      ['install_failed', { id: 1, status: 'install_failed' }],
      ['gone', null],
    ])('does not run a redelivered install whose row is %s', async (_name, row) => {
      const data = { appUrn: 'test-app', command: 'install', requestId: '00000000-0000-4000-8000-000000000004', form: {} } as any;
      const command = { execute: vi.fn() };
      commandFactory.createCommand.mockReturnValue(command as any);
      appsRepository.getAppByUrn.mockResolvedValue(row as any);
      const reply = vi.fn().mockResolvedValue(undefined);

      await service.invokeCommand(data, reply);

      expect(command.execute).not.toHaveBeenCalled();
      expect(reply).toHaveBeenCalledWith(expect.objectContaining({ success: false, cancelled: true }));
      expect(installPipelineTracker.getActive()).toBeNull();
    });

    // Recovery failed the install and the operator retried it while the old message waited its turn.
    it('does not run a redelivered install once a retry of the app has registered', async () => {
      const appUrn = 'test-app' as any;
      const data = { appUrn, command: 'install', requestId: '00000000-0000-4000-8000-000000000005', form: {} } as any;
      const retryRequestId = '00000000-0000-4000-8000-000000000006';
      operationRegistry.register(appUrn, { requestId: retryRequestId, command: 'install', tier: 'safe' });
      const command = { execute: vi.fn() };
      commandFactory.createCommand.mockReturnValue(command as any);
      appsRepository.getAppByUrn.mockResolvedValue({ id: 1, status: 'installing' } as any);
      const reply = vi.fn().mockResolvedValue(undefined);

      await service.invokeCommand(data, reply);

      expect(command.execute).not.toHaveBeenCalled();
      expect(reply).toHaveBeenCalledWith(expect.objectContaining({ success: false, cancelled: true }));
      expect(operationRegistry.get(appUrn)?.requestId).toBe(retryRequestId);
    });

    // An install can wait long in its worker for the install lock. Its entry holds the app from the send while it does
    // (#2731). Counted from its registration, it could lapse meanwhile and let another command take the app.
    it('records when the queue sent the command before the command waits for its locks', async () => {
      const appUrn = 'test-app' as any;
      const requestId = '00000000-0000-4000-8000-000000000008';
      const entry = operationRegistry.register(appUrn, { requestId, command: 'install', tier: 'safe' });
      const sentAt = entry.createdAt + 44 * 60_000;
      appsRepository.getAppByUrn.mockResolvedValue({ id: 1, status: 'installing' } as any);
      commandFactory.createCommand.mockReturnValue({ execute: vi.fn().mockResolvedValue({ success: true, message: 'OK' }) } as any);
      const sentAtWhileWaiting: Array<number | undefined> = [];
      mutex.acquire.mockImplementation(async () => {
        sentAtWhileWaiting.push(operationRegistry.get(appUrn)?.sentAt);
        return vi.fn();
      });

      await service.invokeCommand({ appUrn, command: 'install', requestId, form: {} } as any, vi.fn(), { sentAt });

      expect(sentAtWhileWaiting[0]).toBe(sentAt);
      expect(operationRegistry.liveOperation(appUrn, entry.createdAt + 50 * 60_000)).toBeUndefined();
    });

    it('lets Cancel reach an install that resumes after a restart', async () => {
      const appUrn = 'test-app' as any;
      const data = { appUrn, command: 'install', requestId: '00000000-0000-4000-8000-000000000007', form: {} } as any;
      appsRepository.getAppByUrn.mockResolvedValue({ id: 1, status: 'installing' } as any);
      let finish: (result: { success: boolean; cancelled?: boolean; message: string }) => void = () => undefined;
      const command = {
        execute: vi.fn().mockReturnValue(
          new Promise((resolve) => {
            finish = resolve;
          }),
        ),
      };
      commandFactory.createCommand.mockReturnValue(command as any);

      const running = service.invokeCommand(data, vi.fn().mockResolvedValue(undefined));
      await vi.waitFor(() => expect(command.execute).toHaveBeenCalled());

      expect(await service.cancelOperation({ actor: TEST_ACTOR, appUrn })).toMatchObject({ outcome: 'cancelling' });
      expect(command.execute.mock.calls[0][2].signal.aborted).toBe(true);

      finish({ success: false, cancelled: true, message: 'cancelled' });
      await running;
      expect(operationRegistry.get(appUrn)).toBeUndefined();
    });

    it('should execute command and sync cloudflare on success', async () => {
      const data = {
        appUrn: 'test-app',
        command: 'install',
        requestId: '00000000-0000-4000-8000-000000000001',
        form: {},
      } as any;
      const reply = vi.fn();
      const command = { execute: vi.fn().mockResolvedValue({ success: true, message: 'OK' }) };

      commandFactory.createCommand.mockReturnValue(command as any);
      appsRepository.getAppByUrn.mockResolvedValue({ id: 1, status: 'installing' } as any);

      registrationService.getDeviceRegistrationInfo.mockResolvedValue({
        id: 'org-id',
        tunnelId: 'tunnel-id',
        slug: 'org-slug',
        name: 'Org Label',
      } as any);
      appsRepository.getApps.mockResolvedValue([]);
      configService.getConfig.mockReturnValue({ userSettings: { localDomain: 'lan' } } as any);

      await service.invokeCommand(data, reply);

      expect(mutex.acquire).toHaveBeenCalledWith('__install-pipeline__');
      expect(mutex.acquire).toHaveBeenCalledWith('test-app');
      expect(command.execute).toHaveBeenCalledWith('test-app', expect.anything(), expect.anything());
      expect(cloudflareClientService.syncState).toHaveBeenCalled();
      expect(reply).toHaveBeenCalledWith({ success: true, message: 'OK' });
    });

    it('should include Hub route as OS Hub in cloudflare sync payload', async () => {
      const data = { appUrn: 'test-app', action: 'install', form: {} } as any;
      const reply = vi.fn();
      const command = { execute: vi.fn().mockResolvedValue({ success: true, message: 'OK' }) };

      commandFactory.createCommand.mockReturnValue(command as any);

      registrationService.getDeviceRegistrationInfo.mockResolvedValue({
        id: 'org-id',
        tunnelId: 'tunnel-id',
        slug: 'myorg',
        name: 'My Org',
        hubSubdomain: 'mydevice-myorg',
      } as any);
      appsRepository.getApps.mockResolvedValue([]);
      configService.getConfig.mockReturnValue({
        userSettings: { domain: 'companionintelligence.com', localDomain: 'lan' },
        domain: 'companionintelligence.com',
      } as any);

      await service.invokeCommand(data, reply);

      expect(cloudflareClientService.syncState).toHaveBeenCalledWith(
        'org-id',
        expect.arrayContaining([
          expect.objectContaining({
            name: 'OS Hub',
            subdomain: 'mydevice',
            localPort: 80,
            hostname: 'traefik',
            originServerName: 'mydevice-myorg.companionintelligence.com',
            privilegedKind: 'hub',
          }),
        ]),
        'tunnel-id',
        // The per-domain report: empty, because none of these apps holds a custom domain.
        [],
      );
    });

    it('should include Hub route alongside exposed apps', async () => {
      const data = { appUrn: 'test-app', action: 'install', form: {} } as any;
      const reply = vi.fn();
      const command = { execute: vi.fn().mockResolvedValue({ success: true, message: 'OK' }) };

      commandFactory.createCommand.mockReturnValue(command as any);

      registrationService.getDeviceRegistrationInfo.mockResolvedValue({
        id: 'org-id',
        tunnelId: 'tunnel-id',
        slug: 'acme',
        name: 'Acme Corp',
        hubSubdomain: 'hub1-acme',
      } as any);
      appsRepository.getApps.mockResolvedValue([
        {
          appName: 'n8n',
          exposedLocal: true,
          status: 'running',
          localSubdomain: 'n8n-abc',
          appStoreSlug: 'ci-marketplace',
        },
      ] as any);
      configService.getConfig.mockReturnValue({
        userSettings: { domain: 'companionintelligence.com', localDomain: 'lan' },
        domain: 'companionintelligence.com',
      } as any);

      await service.invokeCommand(data, reply);

      const syncCall = cloudflareClientService.syncState.mock.calls[0];
      const apps = syncCall?.[1] as any[];

      // Hub should be first with correct hostname
      expect(apps[0]).toMatchObject({
        name: 'OS Hub',
        subdomain: 'hub1',
        originServerName: 'hub1-acme.companionintelligence.com',
        privilegedKind: 'hub',
      });
      expect(apps[1]).toMatchObject({ name: 'n8n', storeAppUrn: 'n8n:ci-marketplace', subdomain: 'n8n-abc' });
    });

    it('publishes an app by its stored install form, not by its row columns', async () => {
      /*
       * An install that sent no exposure settings (`hub_install_app` with `{}`) writes
       * `exposed_local = true` for any exposable app while its stored form resolves to local, so
       * compose builds no route. Publishing it gave Portal a hostname that ended at Traefik's 404.
       */
      registrationService.getDeviceRegistrationInfo.mockResolvedValue({
        id: 'org-id',
        tunnelId: 'tunnel-id',
        slug: 'demopool1',
        hubSubdomain: 'hub-core-2-demopool1',
      } as any);
      const row = (appName: string, config: Record<string, unknown>) => ({
        appName,
        appStoreSlug: 'ci-marketplace',
        status: 'running',
        exposureMode: 'local',
        exposedLocal: true,
        config,
      });
      appsRepository.getApps.mockResolvedValue([
        row('ci-hermes', { openPort: true }),
        // A legacy API form that carried only the Public web flag: compose routes it.
        row('n8n', { exposedLocal: true }),
        { ...row('nextcloud', { exposureMode: 'cloudflare', openPort: true }), exposureMode: 'cloudflare' },
      ] as any);
      configService.getConfig.mockReturnValue({
        userSettings: { domain: 'ci.computer', localDomain: 'lan' },
        domain: 'ci.computer',
      } as any);
      cloudflareClientService.syncState.mockResolvedValue({ ok: true, failed: [], failures: [], synced: 2 });

      await service.triggerCloudflareSync();

      const syncedApps = cloudflareClientService.syncState.mock.calls[0]?.[1] as any[];
      expect(syncedApps.filter((entry) => entry.privilegedKind !== 'hub').map((entry) => entry.name)).toEqual(['n8n', 'nextcloud']);
      expect(syncedApps.filter((entry) => entry.privilegedKind !== 'hub').map((entry) => entry.storeAppUrn)).toEqual([
        'n8n:ci-marketplace',
        'nextcloud:ci-marketplace',
      ]);
    });

    // A reinstalled Hub can only put an exposed port back if the Portal knows it was one and its port (#2131).
    it('marks an exposed port in the sync, with the port it forwards to', async () => {
      registrationService.getDeviceRegistrationInfo.mockResolvedValue({
        id: 'org-id',
        tunnelId: 'tunnel-id',
        slug: 'acme',
        hubSubdomain: 'hub1-acme',
      } as any);
      appsRepository.getApps.mockResolvedValue([
        {
          appName: 'game',
          appStoreSlug: '_user',
          status: 'running',
          exposureMode: 'cloudflare',
          exposedLocal: true,
          localSubdomain: 'game',
          port: 3080,
          config: { kind: 'port-expose', port: 3080, exposureMode: 'cloudflare', localSubdomain: 'game', exposedLocal: true, openPort: true },
        },
        {
          appName: 'nextcloud',
          appStoreSlug: 'ci-marketplace',
          status: 'running',
          exposureMode: 'cloudflare',
          exposedLocal: true,
          port: 8443,
          config: { exposureMode: 'cloudflare', openPort: true },
        },
      ] as any);
      configService.getConfig.mockReturnValue({ userSettings: { domain: 'ci.computer', localDomain: 'lan' }, domain: 'ci.computer' } as any);
      cloudflareClientService.syncState.mockResolvedValue({ ok: true, failed: [], failures: [], synced: 2 });

      await service.triggerCloudflareSync();

      const synced = cloudflareClientService.syncState.mock.calls[0]?.[1] as any[];
      expect(synced.find((entry) => entry.name === 'game')).toMatchObject({ kind: 'port-expose', upstreamPort: 3080, localPort: 80 });
      expect(synced.find((entry) => entry.name === 'game')).not.toHaveProperty('storeAppUrn');
      expect(synced.find((entry) => entry.name === 'nextcloud')).not.toHaveProperty('kind');
      expect(synced.find((entry) => entry.name === 'nextcloud')?.storeAppUrn).toBe('nextcloud:ci-marketplace');
    });

    // A save through the generic config route rewrites the stored form without `kind`, so config.json is asked too.
    it('marks an exposed port whose stored form lost its kind, from its config.json', async () => {
      const files = { getInstalledAppInfo: vi.fn().mockResolvedValue({ kind: 'port-expose' }) };
      vi.mocked((exposureSyncService as any).moduleRef.get).mockImplementation((token: unknown) => (token === AppFilesManager ? files : undefined));
      registrationService.getDeviceRegistrationInfo.mockResolvedValue({
        id: 'org-id',
        tunnelId: 'tunnel-id',
        slug: 'acme',
        hubSubdomain: 'hub1-acme',
      } as any);
      appsRepository.getApps.mockResolvedValue([
        {
          appName: 'game',
          appStoreSlug: '_user',
          status: 'running',
          exposureMode: 'cloudflare',
          exposedLocal: true,
          localSubdomain: 'game',
          port: 3080,
          config: { exposureMode: 'cloudflare', localSubdomain: 'game', exposedLocal: true, openPort: true },
        },
      ] as any);
      configService.getConfig.mockReturnValue({ userSettings: { domain: 'ci.computer', localDomain: 'lan' }, domain: 'ci.computer' } as any);
      cloudflareClientService.syncState.mockResolvedValue({ ok: true, failed: [], failures: [], synced: 1 });

      await service.triggerCloudflareSync();

      const synced = cloudflareClientService.syncState.mock.calls[0]?.[1] as any[];
      expect(files.getInstalledAppInfo).toHaveBeenCalledWith('game:_user');
      expect(synced.find((entry) => entry.name === 'game')).toMatchObject({ kind: 'port-expose', upstreamPort: 3080 });
      expect(synced.find((entry) => entry.name === 'game')).not.toHaveProperty('storeAppUrn');
    });

    /*
     * The registry is written only when a This Machine Only or Private VPN port is created or changed,
     * so one exposed before it carried the kind and mode would never get them (#2131).
     */
    it('sends the Portal its This Machine Only and Private VPN ports once per start, after a sync it answered', async () => {
      const portExpose = { syncAllPortalRegistryEntries: vi.fn().mockRejectedValueOnce(new Error('Portal busy')).mockResolvedValue(undefined) };
      vi.mocked((exposureSyncService as any).moduleRef.get).mockImplementation((token: unknown) =>
        token === PortExposeService ? portExpose : undefined,
      );
      registrationService.getDeviceRegistrationInfo.mockResolvedValue({ id: 'org-id', tunnelId: 'tunnel-id', slug: 'acme' } as any);
      appsRepository.getApps.mockResolvedValue([]);
      configService.getConfig.mockReturnValue({ userSettings: { localDomain: 'lan' } } as any);
      cloudflareClientService.syncState.mockResolvedValue({ ok: true, failed: [], failures: [], synced: 0 });

      await service.triggerCloudflareSync();
      await vi.waitFor(() => expect(portExpose.syncAllPortalRegistryEntries).toHaveBeenCalledTimes(1));

      // The first attempt failed, so the next sync tries again; after that, no more.
      await service.triggerCloudflareSync();
      await vi.waitFor(() => expect(portExpose.syncAllPortalRegistryEntries).toHaveBeenCalledTimes(2));
      await service.triggerCloudflareSync();
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(portExpose.syncAllPortalRegistryEntries).toHaveBeenCalledTimes(2);
    });

    /*
     * The Portal's list of Private VPN apps was sent only on an app's stop, so an install was listed and
     * an uninstall removed only once some app was stopped (#2667). Removals go before the tunnel sync so a
     * public app on the same slug keeps its row, and new entries after it so none pins a row it releases.
     */
    it("sends the Portal's Private VPN apps on every exposure sync, removals before the tunnel sync and the rest after", async () => {
      const order: string[] = [];
      const portExpose = {
        syncAllPortalRegistryEntries: vi.fn().mockResolvedValue(undefined),
        syncTailnetRegistry: vi.fn(async (options?: { removalsOnly?: boolean }) => {
          order.push(options?.removalsOnly ? 'removals' : 'registry');
        }),
      };
      vi.mocked((exposureSyncService as any).moduleRef.get).mockImplementation((token: unknown) =>
        token === PortExposeService ? portExpose : undefined,
      );
      registrationService.getDeviceRegistrationInfo.mockResolvedValue({ id: 'org-id', tunnelId: 'tunnel-id', slug: 'acme' } as any);
      appsRepository.getApps.mockResolvedValue([]);
      configService.getConfig.mockReturnValue({ userSettings: { localDomain: 'lan' } } as any);
      cloudflareClientService.syncState.mockImplementation(async () => {
        order.push('tunnel');
        return { ok: true, failed: [], failures: [], synced: 0 };
      });

      await service.syncExposurePublic();

      expect(order).toEqual(['removals', 'tunnel', 'registry']);
    });

    it('still runs the tunnel sync when the Private VPN apps could not be sent', async () => {
      const portExpose = {
        syncAllPortalRegistryEntries: vi.fn().mockResolvedValue(undefined),
        syncTailnetRegistry: vi.fn().mockRejectedValue(new Error('boom')),
      };
      vi.mocked((exposureSyncService as any).moduleRef.get).mockImplementation((token: unknown) =>
        token === PortExposeService ? portExpose : undefined,
      );
      registrationService.getDeviceRegistrationInfo.mockResolvedValue({ id: 'org-id', tunnelId: 'tunnel-id', slug: 'acme' } as any);
      appsRepository.getApps.mockResolvedValue([]);
      configService.getConfig.mockReturnValue({ userSettings: { localDomain: 'lan' } } as any);
      cloudflareClientService.syncState.mockResolvedValue({ ok: true, failed: [], failures: [], synced: 0 });

      await service.syncExposurePublic();

      expect(cloudflareClientService.syncState).toHaveBeenCalledTimes(1);
      expect(portExpose.syncTailnetRegistry).toHaveBeenCalledTimes(2);
    });

    // Tailscale Serve is local: a Portal slow to take the removals must not hold up Private VPN publishing.
    it('reconciles Tailscale Serve without waiting for the Private VPN removals sent to the Portal', async () => {
      let finishRemovals: () => void = () => undefined;
      const portExpose = {
        syncAllPortalRegistryEntries: vi.fn().mockResolvedValue(undefined),
        syncTailnetRegistry: vi.fn((options?: { removalsOnly?: boolean }) =>
          options?.removalsOnly ? new Promise<void>((resolve) => (finishRemovals = resolve)) : Promise.resolve(),
        ),
      };
      const tailscale = { getStatus: vi.fn().mockResolvedValue({ connected: false }) };
      vi.mocked((exposureSyncService as any).moduleRef.get).mockImplementation((token: unknown) =>
        token === PortExposeService ? portExpose : token === TailscaleService ? tailscale : undefined,
      );
      registrationService.getDeviceRegistrationInfo.mockResolvedValue({ id: 'org-id', tunnelId: 'tunnel-id', slug: 'acme' } as any);
      appsRepository.getApps.mockResolvedValue([]);
      cloudflareClientService.syncState.mockResolvedValue({ ok: true, failed: [], failures: [], synced: 0 });

      const sync = service.syncExposurePublic();
      await vi.waitFor(() => {
        expect(tailscale.getStatus).toHaveBeenCalled();
        expect(portExpose.syncTailnetRegistry).toHaveBeenCalledWith({ removalsOnly: true });
      });
      expect(cloudflareClientService.syncState).not.toHaveBeenCalled();

      finishRemovals();
      await sync;
      expect(cloudflareClientService.syncState).toHaveBeenCalledTimes(1);
    });

    it('should not include Hub route when hubSubdomain is not set', async () => {
      const data = { appUrn: 'test-app', action: 'install', form: {} } as any;
      const reply = vi.fn();
      const command = { execute: vi.fn().mockResolvedValue({ success: true, message: 'OK' }) };

      commandFactory.createCommand.mockReturnValue(command as any);

      registrationService.getDeviceRegistrationInfo.mockResolvedValue({
        id: 'org-id',
        tunnelId: 'tunnel-id',
        slug: 'myorg',
        name: 'My Org',
      } as any);
      appsRepository.getApps.mockResolvedValue([]);
      configService.getConfig.mockReturnValue({
        userSettings: { localDomain: 'lan' },
        domain: 'companionintelligence.com',
      } as any);

      await service.invokeCommand(data, reply);

      const syncCall = cloudflareClientService.syncState.mock.calls[0];
      const apps = syncCall?.[1] as any[];
      expect(apps).toHaveLength(0);
    });

    it('uses the selected non-default domain and surfaces a public DNS sync failure', async () => {
      registrationService.getDeviceRegistrationInfo.mockResolvedValue({
        id: 'org-id',
        tunnelId: 'tunnel-id',
        slug: 'cid',
        name: 'CID',
        hubSubdomain: 'hub-laptop-cid',
      } as any);
      appsRepository.getApps.mockResolvedValue([
        {
          appName: 'anything-llm',
          exposedLocal: true,
          status: 'running',
          localSubdomain: 'anything-llm',
          publicDomain: 'companionintel.com',
          appStoreSlug: 'ci-marketplace',
        },
      ] as any);
      configService.getConfig.mockReturnValue({
        userSettings: { domain: 'companionintelligence.com', localDomain: 'lan' },
        domain: 'companionintelligence.com',
      } as any);
      cloudflareClientService.syncState.mockResolvedValue({ ok: true, failed: ['anything-llm'], failures: [], synced: 0 });

      await service.triggerCloudflareSync();

      // The selected (non-default) domain wins for public DNS, but the origin
      // Host header still targets Traefik on the local domain.
      const syncedApps = cloudflareClientService.syncState.mock.calls[0]?.[1] as any[];
      expect(syncedApps.some((app) => app.originServerName === 'anything-llm-laptop-cid.lan')).toBe(true);

      // The partial failure is surfaced, not swallowed.
      expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('anything-llm-laptop-cid.companionintel.com'));

      // And a per-app event is emitted so the frontend can raise a toast. It goes on the
      // shared `app` topic, the only one `/api/sse/app` streams; an `app:<urn>` topic
      // as the third argument reaches no browser.
      expect(sseService.emit).toHaveBeenCalledWith(
        'app',
        expect.objectContaining({ event: 'public_dns_error', appUrn: 'anything-llm:ci-marketplace' }),
      );
    });

    it('surfaces the DNS failure class instead of always blaming zone provisioning', async () => {
      // A stale record Companion Portal refuses to overwrite is not a domain problem, and
      // saying so sent the CI-Portal#403 investigation down the wrong path.
      registrationService.getDeviceRegistrationInfo.mockResolvedValue({
        id: 'org-id',
        tunnelId: 'tunnel-id',
        slug: 'cid',
        name: 'CID',
        hubSubdomain: 'hub-laptop-cid',
      } as any);
      appsRepository.getApps.mockResolvedValue([
        {
          appName: 'anything-llm',
          exposedLocal: true,
          status: 'running',
          localSubdomain: 'anything-llm',
          appStoreSlug: 'ci-marketplace',
        },
      ] as any);
      configService.getConfig.mockReturnValue({
        userSettings: { domain: 'companionintelligence.com', localDomain: 'lan' },
        domain: 'companionintelligence.com',
      } as any);
      cloudflareClientService.syncState.mockResolvedValue({
        ok: true,
        failed: ['anything-llm'],
        failures: [
          {
            app: 'anything-llm',
            hostname: 'anything-llm-laptop-cid.companionintelligence.com',
            reason: 'conflict',
            message: 'already in use by another tunnel',
          },
        ],
        synced: 0,
      });

      await service.triggerCloudflareSync();

      expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('already claimed by another device or tunnel'));
      expect(logger.error).not.toHaveBeenCalledWith(expect.stringContaining("verify the selected domain's zone is provisioned"));

      // The class rides along on the SSE event so the toast can say what is wrong.
      expect(sseService.emit).toHaveBeenCalledWith(
        'app',
        expect.objectContaining({ event: 'public_dns_error', appUrn: 'anything-llm:ci-marketplace', errorCode: 'conflict' }),
      );
    });

    it('blames the plan, not Cloudflare, when the Portal refuses an app over the quota', async () => {
      // Once the Portal enforces the plan, an organization at its allowance gets this refusal
      // for every further app it publishes, and every retry is refused the same way.
      registrationService.getDeviceRegistrationInfo.mockResolvedValue({
        id: 'org-id',
        tunnelId: 'tunnel-id',
        slug: 'cid',
        name: 'CID',
        hubSubdomain: 'hub-laptop-cid',
      } as any);
      appsRepository.getApps.mockResolvedValue([
        {
          appName: 'n8n',
          exposedLocal: true,
          status: 'running',
          localSubdomain: 'n8n',
          appStoreSlug: 'ci-marketplace',
        },
      ] as any);
      configService.getConfig.mockReturnValue({
        userSettings: { domain: 'companionintelligence.com', localDomain: 'lan' },
        domain: 'companionintelligence.com',
      } as any);
      cloudflareClientService.syncState.mockResolvedValue({
        ok: true,
        failed: ['n8n'],
        failures: [
          {
            app: 'n8n',
            hostname: 'n8n-laptop-cid.companionintelligence.com',
            reason: 'subdomain_quota_exceeded',
            message: 'Your plan includes 3 public subdomains (the hub URL does not count). Remove an app or upgrade to publish more.',
          },
        ],
        synced: 0,
      });

      await service.triggerCloudflareSync();

      expect(logger.error).toHaveBeenCalledWith(expect.stringContaining("n8n: the organization's plan includes no more public app addresses"));
      expect(logger.error).not.toHaveBeenCalledWith(expect.stringContaining('usually transient'));
      expect(sseService.emit).toHaveBeenCalledWith(
        'app',
        expect.objectContaining({ event: 'public_dns_error', appUrn: 'n8n:ci-marketplace', errorCode: 'subdomain_quota_exceeded' }),
      );
    });

    it('names every failed app in the log, including ones it cannot map to a hostname', async () => {
      // The log used to list only the apps it could rebuild a hostname for, while the
      // count came from result.failed — so a failed app with no DB row (or the
      // privileged Hub entry) vanished from the message entirely. That is the same
      // class of misleading operator error this PR exists to fix.
      registrationService.getDeviceRegistrationInfo.mockResolvedValue({
        id: 'org-id',
        tunnelId: 'tunnel-id',
        slug: 'cid',
        name: 'CID',
        hubSubdomain: 'hub-laptop-cid',
      } as any);
      appsRepository.getApps.mockResolvedValue([
        {
          appName: 'anything-llm',
          exposedLocal: true,
          status: 'running',
          localSubdomain: 'anything-llm',
          appStoreSlug: 'ci-marketplace',
        },
      ] as any);
      configService.getConfig.mockReturnValue({
        userSettings: { domain: 'companionintelligence.com', localDomain: 'lan' },
        domain: 'companionintelligence.com',
      } as any);
      cloudflareClientService.syncState.mockResolvedValue({
        ok: true,
        // 'OS Hub' is the privileged entry: it has no DB row, so it maps to no toast
        // target and used to be dropped from the log.
        failed: ['anything-llm', 'OS Hub'],
        failures: [
          { app: 'anything-llm', reason: 'conflict', message: 'already in use by another tunnel' },
          { app: 'OS Hub', reason: 'api_error', message: 'rate limited' },
        ],
        synced: 0,
      });

      await service.triggerCloudflareSync();

      // Both apps are named: the one we could resolve, by hostname; the one we could
      // not, by the name Companion Portal sent.
      expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('anything-llm-laptop-cid.companionintelligence.com'));
      expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('OS Hub'));
      // The count and the list agree.
      expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('NOT created for 2 app(s)'));
    });

    it('logs a sync the Portal never answered, without a per-app toast', async () => {
      registrationService.getDeviceRegistrationInfo.mockResolvedValue({
        id: 'org-id',
        tunnelId: 'tunnel-id',
        slug: 'cid',
        name: 'CID',
        hubSubdomain: 'hub-laptop-cid',
      } as any);
      appsRepository.getApps.mockResolvedValue([
        {
          appName: 'anything-llm',
          exposedLocal: true,
          status: 'running',
          localSubdomain: 'anything-llm',
          publicDomain: 'companionintel.com',
          appStoreSlug: 'ci-marketplace',
        },
      ] as any);
      configService.getConfig.mockReturnValue({
        userSettings: { domain: 'companionintelligence.com', localDomain: 'lan' },
        domain: 'companionintelligence.com',
      } as any);
      // A full sync failure (e.g. Companion Portal unreachable / non-success response),
      // distinct from a partial per-app failure.
      cloudflareClientService.syncState.mockResolvedValue({ ok: false, failed: [], failures: [], synced: 0 });

      await service.triggerCloudflareSync();

      // The failure is logged, not swallowed.
      expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('did not complete'));

      // But it says nothing about any app's address, so no app gets a toast that
      // blames its domain.
      expect(sseService.emit).not.toHaveBeenCalledWith('app', expect.objectContaining({ event: 'public_dns_error' }));
    });

    it('does not acquire install pipeline mutex for non-install commands', async () => {
      const data = {
        appUrn: 'test-app',
        command: 'start',
        requestId: '00000000-0000-4000-8000-000000000002',
        form: {},
      } as any;
      const reply = vi.fn();
      const command = { execute: vi.fn().mockResolvedValue({ success: true, message: 'OK' }) };
      commandFactory.createCommand.mockReturnValue(command as any);
      registrationService.getDeviceRegistrationInfo.mockResolvedValue(null as any);
      appsRepository.getApps.mockResolvedValue([]);
      configService.getConfig.mockReturnValue({ userSettings: { localDomain: 'lan' } } as any);

      await service.invokeCommand(data, reply);

      expect(mutex.acquire).not.toHaveBeenCalledWith('__install-pipeline__');
      expect(mutex.acquire).toHaveBeenCalledWith('test-app');
    });

    it('records why a command failed on its job, where the app page reads it after a reload', async () => {
      const failJob = vi.fn().mockResolvedValue(null);
      (service as any).lifecycleJobService = { createJob: vi.fn().mockResolvedValue({ id: 'job-1' }), failJob };
      const serviceFailure = { kind: 'restarting', service: 'summary-service', exitCode: 126 };
      const result = { success: false, message: 'summary-service keeps restarting (exit 126)', errorDetail: 'the logs', serviceFailure };
      commandFactory.createCommand.mockReturnValue({ execute: vi.fn().mockResolvedValue(result) } as any);

      await service.invokeCommand(
        { appUrn: 'test-app:ci-marketplace', command: 'start', requestId: '00000000-0000-4000-8000-000000000009', form: {} } as any,
        vi.fn(),
      );

      expect(failJob).toHaveBeenCalledWith('job-1', 'summary-service keeps restarting (exit 126)', {
        failure: expect.objectContaining({ errorDetail: 'the logs', serviceFailure }),
      });
    });

    it('should handle errors during execution', async () => {
      const data = { appUrn: 'test-app:ci-marketplace', command: 'install', requestId: '00000000-0000-4000-8000-000000000003', form: {} } as any;
      const reply = vi.fn();
      appsRepository.getAppByUrn.mockResolvedValue({ id: 99, status: 'installing' } as any);
      commandFactory.createCommand.mockImplementation(() => {
        throw new Error('Exec failed');
      });

      await service.invokeCommand(data, reply);
      expect(reply).toHaveBeenCalledWith({ success: false, message: 'Exec failed' });
      expect(appsRepository.updateAppById).toHaveBeenCalledWith(99, expect.objectContaining({ status: 'install_failed' }));
      // Docker's restarts can still bring up what it left.
      expect(appStatusSync.watchForRecovery).toHaveBeenCalledExactlyOnceWith('test-app:ci-marketplace');
    });
  });

  describe('buildInstallPlan', () => {
    const appUrn = 'testapp:ci-marketplace' as any;
    const baseAppInfo = {
      id: 'testapp',
      urn: 'urn:app:testapp',
      name: 'Test App',
      port: 8080,
      cihub_app_version: 1,
      exposable: true,
      supported_architectures: ['amd64'],
      form_fields: [],
    };
    let moduleRefGet: ReturnType<typeof vi.fn>;

    beforeEach(() => {
      moduleRefGet = vi.mocked((service as any).moduleRef.get);
      moduleRefGet.mockReturnValue(undefined); // no MarketplaceEntitlementService wired — treated as ok
      configService.getConfig.mockReturnValue({ isProduction: false, architecture: 'amd64', userSettings: { localDomain: 'lan' } } as any);
      marketplaceService.getAppInfoFromAppStoreOrInstalled.mockResolvedValue(baseAppInfo as any);
      marketplaceService.getDockerComposeJson.mockResolvedValue({ content: 'services: {}' } as any);
      imageSizeService.verifyAppArchitecture.mockResolvedValue(null); // registry unreachable — best-effort ok
      vi.mocked(assertHostDevicesAvailable).mockResolvedValue(undefined);
      vi.mocked(parseComposeJson).mockReturnValue({ services: [], overrides: [] } as any);
    });

    it('reports every check ok and lists no images when the compose is empty', async () => {
      const plan = await service.buildInstallPlan(appUrn, {});

      expect(plan.blocked).toBe(false);
      expect(plan.checks).toEqual({
        config: { ok: true },
        entitlement: { ok: true },
        hostDevices: { ok: true },
        architecture: { ok: true },
      });
      expect(plan.images).toEqual([]);
    });

    it('lists compose images with their local cache status, without pulling', async () => {
      vi.mocked(parseComposeJson).mockReturnValue({
        services: [
          { name: 'app', image: 'ghcr.io/ci/testapp:latest' },
          { name: 'db', image: 'postgres:16' },
        ],
        overrides: [],
      } as any);
      dockerService.imageExistsLocally.mockImplementation(async (image) => image === 'postgres:16');

      const plan = await service.buildInstallPlan(appUrn, {});

      expect(plan.images).toEqual([
        { image: 'ghcr.io/ci/testapp:latest', cachedLocally: false },
        { image: 'postgres:16', cachedLocally: true },
      ]);
      expect(dockerService.pullImages).not.toHaveBeenCalled();
      expect(dockerService.composeApp).not.toHaveBeenCalled();
    });

    it('blocks and surfaces the reason when the entitlement check fails', async () => {
      moduleRefGet.mockImplementation((token: unknown) =>
        token === MarketplaceEntitlementService ? { assertForInstall: vi.fn().mockRejectedValue(new Error('payment required')) } : undefined,
      );

      const plan = await service.buildInstallPlan(appUrn, {});

      expect(plan.blocked).toBe(true);
      expect(plan.checks.entitlement).toEqual({ ok: false, reason: 'payment required' });
      // The other checks still ran and are reported independently.
      expect(plan.checks.config).toEqual({ ok: true });
    });

    it('blocks and surfaces the reason when a required host device is unavailable', async () => {
      vi.mocked(assertHostDevicesAvailable).mockRejectedValue(new Error('/dev/kfd not available on this host'));

      const plan = await service.buildInstallPlan(appUrn, {});

      expect(plan.blocked).toBe(true);
      expect(plan.checks.hostDevices).toEqual({ ok: false, reason: '/dev/kfd not available on this host' });
    });

    it('blocks and surfaces the missing manifest when the image has no build for this architecture', async () => {
      imageSizeService.verifyAppArchitecture.mockResolvedValue({ ok: false, image: 'ghcr.io/ci/testapp:latest', available: ['arm64'] });

      const plan = await service.buildInstallPlan(appUrn, {});

      expect(plan.blocked).toBe(true);
      expect(plan.checks.architecture).toEqual({
        ok: false,
        reason: 'ghcr.io/ci/testapp:latest has no manifest for amd64 (available: arm64)',
      });
    });

    it('blocks and surfaces config validation errors from the shared validateAppConfig path', async () => {
      vi.spyOn(service, 'validateAppConfig').mockResolvedValue({
        valid: false,
        errors: [{ env_variable: 'domain', label: 'Domain', messageKey: 'APP_ERROR_DOMAIN_REQUIRED_IF_EXPOSE_APP' }],
      });

      const plan = await service.buildInstallPlan(appUrn, { exposed: true });

      expect(plan.blocked).toBe(true);
      expect(plan.checks.config).toEqual({ ok: false, reason: 'Domain' });
    });

    it('throws when the app does not exist in any store or install', async () => {
      marketplaceService.getAppInfoFromAppStoreOrInstalled.mockResolvedValue(null as any);

      await expect(service.buildInstallPlan(appUrn, {})).rejects.toThrow();
    });

    it('reports port availability for the main port without allocating', async () => {
      const portManager = mock<PortManagerService>();
      portManager.isPortAvailable.mockResolvedValue(true);
      moduleRefGet.mockImplementation((token: unknown) => (token === PortManagerService ? portManager : undefined));

      const plan = await service.buildInstallPlan(appUrn, { port: 9090 });

      expect(plan.ports).toEqual([{ label: 'main', containerPort: 8080, protocol: 'tcp', preferredHostPort: 9090, available: true }]);
      expect(portManager.allocatePorts).not.toHaveBeenCalled();
    });

    it('reports the main port unavailable when something already holds it, falling back to the manifest port as preferred', async () => {
      const portManager = mock<PortManagerService>();
      portManager.isPortAvailable.mockResolvedValue(false);
      moduleRefGet.mockImplementation((token: unknown) => (token === PortManagerService ? portManager : undefined));

      const plan = await service.buildInstallPlan(appUrn, {});

      expect(plan.ports).toEqual([{ label: 'main', containerPort: 8080, protocol: 'tcp', preferredHostPort: 8080, available: false }]);
    });

    it('returns no ports when PortManagerService is not wired', async () => {
      // beforeEach's default moduleRefGet already returns undefined for every token.
      const plan = await service.buildInstallPlan(appUrn, {});
      expect(plan.ports).toEqual([]);
    });

    it('diffs the app-declared form fields against the currently persisted app.env', async () => {
      const appInfoWithFields = { ...baseAppInfo, form_fields: [{ env_variable: 'ADMIN_EMAIL', label: 'Admin email', type: 'text' }] };
      marketplaceService.getAppInfoFromAppStoreOrInstalled.mockResolvedValue(appInfoWithFields as any);
      const envUtils = mock<EnvUtils>();
      envUtils.envStringToMap.mockReturnValue(new Map([['ADMIN_EMAIL', 'old@example.com']]));
      moduleRefGet.mockImplementation((token: unknown) => (token === EnvUtils ? envUtils : undefined));
      appFilesManager.getAppEnv.mockResolvedValue({ path: '/x/app.env', content: 'ADMIN_EMAIL=old@example.com' } as any);

      const plan = await service.buildInstallPlan(appUrn, { ADMIN_EMAIL: 'new@example.com' });

      expect(plan.formFields).toEqual([
        { key: 'ADMIN_EMAIL', label: 'Admin email', currentValue: 'old@example.com', proposedValue: 'new@example.com', status: 'changed' },
      ]);
      // Only the read path — no env file written by a plan preview.
      expect(appFilesManager.writeAppEnv).not.toHaveBeenCalled();
    });

    it('returns no form fields when EnvUtils is not wired', async () => {
      const appInfoWithFields = { ...baseAppInfo, form_fields: [{ env_variable: 'ADMIN_EMAIL', label: 'Admin email', type: 'text' }] };
      marketplaceService.getAppInfoFromAppStoreOrInstalled.mockResolvedValue(appInfoWithFields as any);

      const plan = await service.buildInstallPlan(appUrn, {});
      expect(plan.formFields).toEqual([]);
    });
  });

  describe('installApp', () => {
    const appUrn = 'testapp:ci-marketplace' as any;
    const baseAppInfo = {
      id: 'testapp',
      urn: 'urn:app:testapp',
      name: 'Test App',
      port: 8080,
      cihub_app_version: 1,
      exposable: true,
      supported_architectures: ['amd64'],
    };

    beforeEach(() => {
      configService.getConfig.mockReturnValue({
        isProduction: false,
        architecture: 'amd64',
        version: '1.0.0',
        userSettings: { localDomain: 'lan', guestDashboard: false },
      } as any);
      appsRepository.getAppByUrn.mockResolvedValue(null as any);
      appsRepository.getApps.mockResolvedValue([]);
      marketplaceService.getAppInfoFromAppStoreOrInstalled.mockResolvedValue(baseAppInfo as any);
      appsRepository.getAppsByDomain.mockResolvedValue([]);
      appsRepository.getAppsByLocalSubdomain.mockResolvedValue([]);
      appsRepository.getAppsByPort.mockResolvedValue([]);
      appsRepository.createApp.mockImplementation(async (data: any) => ({ id: 1, ...data }));
      appEventsQueue.publish.mockResolvedValue({ success: true, message: 'OK' } as any);
      appFilesManager.getAppEnvMap.mockReturnValue(new Map());
      reposHelpers.downloadAppFiles.mockResolvedValue({ files: {} } as any);
      // Default: registry inspection unavailable — install proceeds (best-effort).
      imageSizeService.verifyAppArchitecture.mockResolvedValue(null);
    });

    describe('minimum Hub version', () => {
      afterEach(() => vi.unstubAllEnvs());

      it.each([
        ['v0.3.9', 'v0.3.31', 'APP_ERROR_MIN_HUB_VERSION'],
        ['0.3.31-rc.1', '0.3.31', 'APP_ERROR_MIN_HUB_VERSION'],
        ['0.3.31', 'not-a-version', 'APP_ERROR_INVALID_MIN_HUB_VERSION'],
        ['unknown', '0.3.31', 'APP_ERROR_UNKNOWN_HUB_VERSION'],
      ])('rejects build %s with minimum %s before creating the app', async (running, minimum, message) => {
        // The config says 1.0.0. The stamp on the actual image wins.
        vi.stubEnv('CI_HUB_BUILD_VERSION', running);
        marketplaceService.getAppInfoFromAppStoreOrInstalled.mockResolvedValue({ ...baseAppInfo, min_hub_version: minimum } as never);
        await expect(service.installApp({ actor: TEST_ACTOR, appUrn, form: {} })).rejects.toMatchObject({ message, status: 409 });
        expect(appsRepository.createApp).not.toHaveBeenCalled();
        expect(appEventsQueue.publish).not.toHaveBeenCalled();
        expect(operationRegistry.liveOperation(appUrn)).toBeFalsy();
      });

      it.each(['0.3.31', 'v0.3.32', '0.3.31+build.4'])('accepts compatible build %s', async (running) => {
        vi.stubEnv('CI_HUB_BUILD_VERSION', running);
        marketplaceService.getAppInfoFromAppStoreOrInstalled.mockResolvedValue({ ...baseAppInfo, min_hub_version: 'v0.3.31' } as never);
        await service.installApp({ actor: TEST_ACTOR, appUrn, form: {} });
        expect(appEventsQueue.publish).toHaveBeenCalledWith(expect.objectContaining({ command: 'install', appUrn }));
      });
    });

    /*
     * #1912: a customer hub's n8n install failed twice and Sentry received only
     * "COMMON_AN_ERROR_OCCURRED", unclassified. `downloadAppFiles` had said why
     * ("timeout of 20000ms exceeded"); this method replaced that with the key it
     * shows the user, then reported the key. The key is still what is shown; the
     * reason now goes to Sentry, to the SSE payload, and onto the error's `cause`.
     */
    describe('when the Portal install bundle cannot be fetched', () => {
      const portalStore = { slug: 'ci-marketplace', url: 'http://portal/api', type: 'ci_cloud_api' };

      beforeEach(() => {
        appStoreService.getAppStoreBySlug.mockResolvedValue(portalStore as any);
      });

      it('shows the user the generic key but reports the reason and its code', async () => {
        reposHelpers.downloadAppFiles.mockResolvedValue({
          success: false,
          message: 'timeout of 20000ms exceeded (ECONNABORTED)',
          errorCode: 'portal_timeout',
        });

        const thrown = await service.installApp({ actor: TEST_ACTOR, appUrn, form: {} }).then(
          () => null,
          (error: unknown) => error,
        );

        expect(thrown).toBeInstanceOf(TranslatableError);
        expect((thrown as TranslatableError).message).toBe('COMMON_AN_ERROR_OCCURRED');
        expect((thrown as TranslatableError).cause).toEqual(new Error('timeout of 20000ms exceeded (ECONNABORTED)'));
        expect(errorReportingService.reportAppFailure).toHaveBeenCalledWith({
          appUrn,
          phase: 'install',
          message: 'timeout of 20000ms exceeded (ECONNABORTED)',
          errorCode: 'portal_timeout',
        });
        expect(sseService.emit).toHaveBeenCalledWith('app', {
          event: 'install_error',
          appUrn,
          appStatus: 'uninstalled',
          error: 'COMMON_AN_ERROR_OCCURRED',
          errorCode: 'portal_timeout',
          errorDetail: 'timeout of 20000ms exceeded (ECONNABORTED)',
        });
        expect(appsRepository.createApp).not.toHaveBeenCalled();
        expect(appEventsQueue.publish).not.toHaveBeenCalled();
      });

      it('shows a Portal auth or payment answer by its own key, with no detail to repeat it', async () => {
        reposHelpers.downloadAppFiles.mockResolvedValue({ success: false, message: 'APP_INSTALL_PORTAL_DOWNLOAD_PAYMENT_REQUIRED' });

        await expect(service.installApp({ actor: TEST_ACTOR, appUrn, form: {} })).rejects.toThrow('APP_INSTALL_PORTAL_DOWNLOAD_PAYMENT_REQUIRED');

        expect(errorReportingService.reportAppFailure).toHaveBeenCalledWith(
          expect.objectContaining({ phase: 'install', message: 'APP_INSTALL_PORTAL_DOWNLOAD_PAYMENT_REQUIRED', errorCode: undefined }),
        );
        expect(sseService.emit).toHaveBeenCalledWith(
          'app',
          expect.objectContaining({ event: 'install_error', error: 'APP_INSTALL_PORTAL_DOWNLOAD_PAYMENT_REQUIRED', errorDetail: undefined }),
        );
      });

      it('reports a failed bundle fetch during an update the same way, under the update phase', async () => {
        appsRepository.getAppByUrn.mockResolvedValue({
          id: 1,
          appName: 'testapp',
          appStoreSlug: 'ci-marketplace',
          status: 'running',
          config: {},
        } as any);
        reposHelpers.downloadAppFiles.mockResolvedValue({
          success: false,
          message: 'Failed to fetch app files: 503 Service Unavailable',
          errorCode: 'portal_http_error',
        });

        await expect(service.updateApp({ actor: TEST_ACTOR, appUrn, performBackup: false })).rejects.toThrow('COMMON_AN_ERROR_OCCURRED');

        expect(errorReportingService.reportAppFailure).toHaveBeenCalledWith({
          appUrn,
          phase: 'update',
          message: 'Failed to fetch app files: 503 Service Unavailable',
          errorCode: 'portal_http_error',
        });
        expect(appEventsQueue.publish).not.toHaveBeenCalled();
      });
    });

    /*
     * The service is the gate now, not the HTTP controller (CI-Hub#1397): MCP and
     * rehydrate reached `installApp` / `updateAppConfig` with no check at all, and
     * the sweeps read "no operator id" and "WhoIs unavailable" as "allowed".
     */
    describe('the actor gate', () => {
      const whois = { has: vi.fn() };
      const OPERATOR: LifecycleActor = { kind: 'operator', userId: 7 };
      const whoisWired = (token: unknown) => (token === MarketplaceWhoIsService ? whois : undefined);

      beforeEach(() => {
        whois.has.mockReset();
        vi.mocked((service as any).moduleRef.get).mockImplementation(whoisWired);
      });

      it('refuses an operator without the install grant, before anything is written or queued', async () => {
        whois.has.mockResolvedValue(false);

        await expect(service.installApp({ actor: OPERATOR, appUrn, form: {} })).rejects.toThrow('APP_ACTION_GRANT_DENIED');
        expect(whois.has).toHaveBeenCalledWith(7, appUrn, 'install');
        expect(appsRepository.createApp).not.toHaveBeenCalled();
        expect(appEventsQueue.publish).not.toHaveBeenCalled();
      });

      it('installs for an operator holding the install grant', async () => {
        whois.has.mockResolvedValue(true);

        await service.installApp({ actor: OPERATOR, appUrn, form: {} });

        expect(appsRepository.createApp).toHaveBeenCalled();
      });

      it.each([
        ['cannot be resolved', () => undefined],
        [
          'throws on lookup',
          () => {
            throw new Error('no provider');
          },
        ],
      ])('refuses an operator when WhoIs %s — "could not tell" is not "allowed"', async (_label, get) => {
        vi.mocked((service as any).moduleRef.get).mockImplementation(get);

        await expect(service.installApp({ actor: OPERATOR, appUrn, form: {} })).rejects.toThrow('APP_ACTION_GRANT_DENIED');
        expect(appsRepository.createApp).not.toHaveBeenCalled();
      });

      it('refuses an operator without the configure grant, before the app is even read', async () => {
        whois.has.mockResolvedValue(false);

        // Past the gate this app would be "not found"; the refusal comes first.
        await expect(service.updateAppConfig({ actor: OPERATOR, appUrn, form: {} })).rejects.toThrow('APP_ACTION_GRANT_DENIED');
        expect(whois.has).toHaveBeenCalledWith(7, appUrn, 'configure');
      });

      it('lets an operator holding the configure grant through to the update', async () => {
        whois.has.mockResolvedValue(true);

        await expect(service.updateAppConfig({ actor: OPERATOR, appUrn, form: {} })).rejects.toThrow('APP_ERROR_APP_NOT_FOUND');
      });

      // Installing and configuring change an app, which a managed app's key below `full` may do only to its own.
      it.each(['read', 'write'] as const)(
        "refuses a managed app's key at %s install and configuration on any app but its own",
        async (capability) => {
          const neighbour: LifecycleActor = { kind: 'mcp', ownerAppUrn: 'importer:ci-marketplace', createdByUserId: null, capability };

          await expect(service.installApp({ actor: neighbour, appUrn, form: {} })).rejects.toThrow('APP_ACTION_GRANT_DENIED');
          await expect(service.updateAppConfig({ actor: neighbour, appUrn, form: {} })).rejects.toThrow('APP_ACTION_GRANT_DENIED');
          expect(appsRepository.createApp).not.toHaveBeenCalled();
        },
      );

      it("installs and configures another app for a managed app's key at full, without consulting WhoIs", async () => {
        const neighbour: LifecycleActor = { kind: 'mcp', ownerAppUrn: 'importer:ci-marketplace', createdByUserId: null, capability: 'full' };

        await service.installApp({ actor: neighbour, appUrn, form: {} });
        expect(appsRepository.createApp).toHaveBeenCalled();

        // Past the gate this app would be "not found".
        await expect(service.updateAppConfig({ actor: neighbour, appUrn, form: {} })).rejects.toThrow('APP_ERROR_APP_NOT_FOUND');
        expect(whois.has).not.toHaveBeenCalled();
      });

      it.each([
        ['a managed key on its own app', { kind: 'mcp', ownerAppUrn: appUrn, createdByUserId: null, capability: 'read' }],
        ['an unmanaged MCP key nobody is recorded as creating', { kind: 'mcp', ownerAppUrn: null, createdByUserId: null, capability: 'write' }],
        ['a grant-exempt principal', { kind: 'exempt', principal: 'portal-device' }],
        ['the Hub itself', { kind: 'system', reason: 'debug-seed' }],
      ] as Array<[string, LifecycleActor]>)('installs for %s without consulting WhoIs', async (_label, actor) => {
        await service.installApp({ actor, appUrn, form: {} });

        expect(appsRepository.createApp).toHaveBeenCalled();
        expect(whois.has).not.toHaveBeenCalled();
      });

      it("acts as the person who created an unmanaged key, on that person's grant", async () => {
        const createdBy7: LifecycleActor = { kind: 'mcp', ownerAppUrn: null, createdByUserId: 7, capability: 'write' };
        whois.has.mockResolvedValue(false);

        await expect(service.installApp({ actor: createdBy7, appUrn, form: {} })).rejects.toThrow('APP_ACTION_GRANT_DENIED');
        expect(whois.has).toHaveBeenCalledWith(7, appUrn, 'install');
        expect(appsRepository.createApp).not.toHaveBeenCalled();

        whois.has.mockResolvedValue(true);
        await service.installApp({ actor: createdBy7, appUrn, form: {} });

        expect(appsRepository.createApp).toHaveBeenCalled();
      });

      it('refuses a key whose creator cannot be checked because WhoIs is unavailable, as it would the person', async () => {
        vi.mocked((service as any).moduleRef.get).mockImplementation(() => undefined);

        await expect(
          service.installApp({ actor: { kind: 'mcp', ownerAppUrn: null, createdByUserId: 7, capability: 'write' }, appUrn, form: {} }),
        ).rejects.toThrow('APP_ACTION_GRANT_DENIED');
        expect(appsRepository.createApp).not.toHaveBeenCalled();
      });

      it('starts an app it reinstalls as the Hub: allowing the install was the decision', async () => {
        // Somebody who may install this app but not start it: starting the row a reinstall reuses is part of the install.
        whois.has.mockImplementation(async (_userId: number, _urn: string, action: string) => action === 'install');
        appsRepository.getAppByUrn.mockResolvedValue({ id: 1, status: 'stopped', config: { port: 8080 } } as any);

        await service.installApp({ actor: OPERATOR, appUrn, form: { port: 8080 } });

        expect(whois.has).not.toHaveBeenCalledWith(7, appUrn, 'start');
        expect(appEventsQueue.publish).toHaveBeenCalledWith(expect.objectContaining({ command: 'start', appUrn }));
      });

      /*
       * R2-HUBDOMAINS-1 at the one gate every transport reaches: which custom
       * domain an app serves is the organization's, so a form that changes it
       * also takes an owner or admin — on top of the per-app grant above.
       */
      describe('custom-domain changes', () => {
        const roles = { has: vi.fn(), hasManagingRole: vi.fn() };
        const serving = { id: 1, status: 'stopped', config: {}, customDomain: 'shop.acme.com', customDomainIntent: 'shop.acme.com' };
        /** What an update settles to once past both gates — anything but the role refusal. */
        const outcomeOf = (run: Promise<unknown>) =>
          run.then(
            () => 'done',
            (error: Error) => error.message,
          );

        beforeEach(() => {
          roles.has.mockReset().mockResolvedValue(true);
          roles.hasManagingRole.mockReset();
          vi.mocked((service as any).moduleRef.get).mockImplementation((token: unknown) => (token === MarketplaceWhoIsService ? roles : undefined));
        });

        it('refuses a member moving the domain, before anything is written or queued', async () => {
          appsRepository.getAppByUrn.mockResolvedValue(serving as any);
          roles.hasManagingRole.mockResolvedValue(false);

          await expect(service.updateAppConfig({ actor: OPERATOR, appUrn, form: { customDomain: 'other.acme.com' } })).rejects.toThrow(
            'CUSTOM_DOMAIN_ROLE_REQUIRED',
          );
          expect(roles.hasManagingRole).toHaveBeenCalledWith(7, appUrn);
          expect(appsRepository.updateAppById).not.toHaveBeenCalled();
          expect(appEventsQueue.publish).not.toHaveBeenCalled();
        });

        it('lets an owner or admin move it, all the way to the row', async () => {
          appsRepository.getAppByUrn.mockResolvedValue(serving as any);
          appFilesManager.getInstalledAppInfo.mockResolvedValue(baseAppInfo as any);
          roles.hasManagingRole.mockResolvedValue(true);

          await service.updateAppConfig({
            actor: OPERATOR,
            appUrn,
            form: { exposureMode: 'cloudflare', exposedLocal: true, openPort: false, customDomain: 'other.acme.com' },
          });

          expect(roles.hasManagingRole).toHaveBeenCalledWith(7, appUrn);
          expect(appsRepository.updateAppById).toHaveBeenCalledWith(1, expect.objectContaining({ customDomainIntent: 'other.acme.com' }));
        });

        it('does not ask a member about a save that leaves the domain alone', async () => {
          appsRepository.getAppByUrn.mockResolvedValue(serving as any);

          const outcome = await outcomeOf(service.updateAppConfig({ actor: OPERATOR, appUrn, form: { customDomain: 'shop.acme.com' } }));

          expect(outcome).not.toBe('CUSTOM_DOMAIN_ROLE_REQUIRED');
          expect(roles.hasManagingRole).not.toHaveBeenCalled();
        });

        it.each([
          ['an unmanaged key nobody is recorded as creating', { kind: 'mcp', ownerAppUrn: null, createdByUserId: null, capability: 'full' }],
          // A managed key acts for its app; a creator recorded against it is never asked, and `full` is no role.
          ['a managed key on its own app', { kind: 'mcp', ownerAppUrn: appUrn, createdByUserId: 9, capability: 'full' }],
          [
            'a managed key at full on another app',
            { kind: 'mcp', ownerAppUrn: 'importer:ci-marketplace', createdByUserId: null, capability: 'full' },
          ],
        ] as Array<[string, LifecycleActor]>)('refuses %s, whatever its capability — no person to ask', async (_label, actor) => {
          await expect(service.installApp({ actor, appUrn, form: { customDomain: 'shop.acme.com' } })).rejects.toThrow('CUSTOM_DOMAIN_ROLE_REQUIRED');
          expect(appsRepository.createApp).not.toHaveBeenCalled();
          expect(roles.hasManagingRole).not.toHaveBeenCalled();
        });

        it("lets a key created by an owner or admin move the domain, on its creator's role", async () => {
          roles.hasManagingRole.mockResolvedValue(true);

          await service.installApp({
            actor: { kind: 'mcp', ownerAppUrn: null, createdByUserId: 9, capability: 'write' },
            appUrn,
            form: { customDomain: 'shop.acme.com' },
          });

          expect(roles.hasManagingRole).toHaveBeenCalledWith(9, appUrn);
          expect(appsRepository.createApp).toHaveBeenCalled();
        });

        it('refuses a key created by a member, whatever its capability', async () => {
          roles.hasManagingRole.mockResolvedValue(false);

          await expect(
            service.installApp({
              actor: { kind: 'mcp', ownerAppUrn: null, createdByUserId: 9, capability: 'full' },
              appUrn,
              form: { customDomain: 'shop.acme.com' },
            }),
          ).rejects.toThrow('CUSTOM_DOMAIN_ROLE_REQUIRED');
          expect(appsRepository.createApp).not.toHaveBeenCalled();
        });

        it.each([
          ['a grant-exempt principal', { kind: 'exempt', principal: 'cli' }],
          ['the Hub itself', { kind: 'system', reason: 'debug-seed' }],
        ] as Array<[string, LifecycleActor]>)('admits %s by name', async (_label, actor) => {
          await service.installApp({ actor, appUrn, form: { customDomain: 'shop.acme.com' } });

          expect(appsRepository.createApp).toHaveBeenCalled();
          expect(roles.hasManagingRole).not.toHaveBeenCalled();
        });
      });

      /*
       * The install route no longer asks WhoIs itself (#2102); the service's gate is the only one. These
       * go in through the real route and the real MCP tool, so the actor each names is the one checked.
       * The member here may install the app and is no organization owner or admin.
       */
      describe('behind the install route and hub_install_app', () => {
        const people = { has: vi.fn(), hasManagingRole: vi.fn() };
        const portalStore = { slug: 'ci-marketplace', url: 'http://portal/api', type: 'ci_cloud_api' };
        const MEMBER_KEY: ApiKeyContext = { id: 3, name: 'member key', capability: 'full', ownerAppUrn: null, createdByUserId: 7 };
        let controller: AppLifecycleController;
        let tools: AppLifecycleTools;

        const viaRoute = (form: Record<string, unknown>) =>
          controller.installApp(appUrn, form as never, { hubPrincipal: 'session', user: { id: 7 } } as unknown as Request);
        const viaMcp = (form: Record<string, unknown>) => mcpCallContext.run(MEMBER_KEY, () => tools.installApp({ appUrn, form }));
        const transports = [
          ['the install route', viaRoute],
          ['hub_install_app', viaMcp],
        ] as const;

        /** Nothing an install does after its gate: no Portal, no registry, no row, no queue, no page told. */
        const expectNothingReached = () => {
          expect(reposHelpers.downloadAppFiles).not.toHaveBeenCalled();
          expect(imageSizeService.listAppImages).not.toHaveBeenCalled();
          expect(imageSizeService.verifyAppArchitecture).not.toHaveBeenCalled();
          expect(appsRepository.createApp).not.toHaveBeenCalled();
          expect(appsRepository.updateAppById).not.toHaveBeenCalled();
          expect(appEventsQueue.publish).not.toHaveBeenCalled();
          expect(sseService.emit).not.toHaveBeenCalledWith('app', expect.objectContaining({ event: 'operation_change' }));
        };

        beforeEach(() => {
          people.has.mockReset().mockImplementation(async (_userId: number, _urn: string, action: string) => action === 'install');
          people.hasManagingRole.mockReset().mockResolvedValue(false);
          vi.mocked((service as any).moduleRef.get).mockImplementation((token: unknown) => (token === MarketplaceWhoIsService ? people : undefined));
          appStoreService.getAppStoreBySlug.mockResolvedValue(portalStore as any);
          // `lifecycleActor` reads only the request, so the Portal, database and repositories are never reached.
          const whois = new MarketplaceWhoIsService({} as never, {} as never, logger, {} as never, {} as never, {} as never);
          controller = new AppLifecycleController(service, {} as never, {} as never, whois);
          tools = new AppLifecycleTools(service, mock<McpToolRegistry>());
        });

        it.each(transports)('%s refuses a member without the install grant before anything else', async (_label, install) => {
          people.has.mockResolvedValue(false);

          const error = await install({ exposureMode: 'local' }).then(
            () => null,
            (e: TranslatableError) => e,
          );

          expect(error?.message).toBe('APP_ACTION_GRANT_DENIED');
          expect(error?.status).toBe(HttpStatus.FORBIDDEN);
          expect(people.has).toHaveBeenCalledWith(7, appUrn, 'install');
          expectNothingReached();
        });

        it.each(transports)('%s refuses a member a form that moves the custom domain', async (_label, install) => {
          const error = await install({ exposureMode: 'cloudflare', customDomain: 'shop.acme.com' }).then(
            () => null,
            (e: TranslatableError) => e,
          );

          expect(error?.message).toBe('CUSTOM_DOMAIN_ROLE_REQUIRED');
          expect(error?.status).toBe(HttpStatus.FORBIDDEN);
          expect(people.hasManagingRole).toHaveBeenCalledWith(7, appUrn);
          expectNothingReached();
        });

        it.each(transports)(
          '%s installs for that member when the form changes nothing it needs a role for, asking WhoIs once',
          async (_label, install) => {
            reposHelpers.downloadAppFiles.mockResolvedValue({ success: true, message: 'App files downloaded' });

            await install({ exposureMode: 'local' });

            expect(people.has).toHaveBeenCalledTimes(1);
            expect(people.has).toHaveBeenCalledWith(7, appUrn, 'install');
            expect(people.hasManagingRole).not.toHaveBeenCalled();
            expect(appsRepository.createApp).toHaveBeenCalled();
          },
        );
      });

      /*
       * Creating a custom app takes an organization owner or admin, the rule a custom app's `install`
       * follows. HTTP and MCP both ask here, so a key answers to its creator's role, and a key with no
       * person behind it gets nothing that takes one.
       */
      describe('creating a custom app', () => {
        const people = { customAppActionsFor: vi.fn() };
        const OWNER_ACTIONS = ['view', 'start', 'stop', 'restart', 'install', 'update', 'uninstall', 'reset', 'backup', 'restore', 'configure'];

        beforeEach(() => {
          people.customAppActionsFor.mockReset();
          vi.mocked((service as any).moduleRef.get).mockImplementation((token: unknown) => (token === MarketplaceWhoIsService ? people : undefined));
        });

        it('lets an organization owner or admin create one', async () => {
          people.customAppActionsFor.mockResolvedValue(OWNER_ACTIONS);

          await expect(service.assertActorMayCreateCustomApp(OPERATOR)).resolves.toBeUndefined();
          expect(people.customAppActionsFor).toHaveBeenCalledWith(7);
        });

        it.each([
          ['a member', ['view']],
          ['an operator with no linked Portal identity', ['view', 'start', 'stop', 'restart']],
          ['anyone whose role could not be read', ['view']],
        ])('refuses %s', async (_label, actions) => {
          people.customAppActionsFor.mockResolvedValue(actions);

          await expect(service.assertActorMayCreateCustomApp(OPERATOR)).rejects.toThrow('CUSTOM_APP_CREATE_ROLE_REQUIRED');
        });

        it("decides a key created by a person on its creator's role", async () => {
          people.customAppActionsFor.mockResolvedValue(OWNER_ACTIONS);

          await service.assertActorMayCreateCustomApp({ kind: 'mcp', ownerAppUrn: null, createdByUserId: 9, capability: 'write' });

          expect(people.customAppActionsFor).toHaveBeenCalledWith(9);
        });

        it.each([
          ['a key nobody is recorded as creating', { kind: 'mcp', ownerAppUrn: null, createdByUserId: null, capability: 'full' }],
          ['a managed app key at full', { kind: 'mcp', ownerAppUrn: 'importer:ci-marketplace', createdByUserId: 9, capability: 'full' }],
        ] as Array<[string, LifecycleActor]>)('refuses %s, with no person to ask', async (_label, actor) => {
          await expect(service.assertActorMayCreateCustomApp(actor)).rejects.toThrow('CUSTOM_APP_CREATE_ROLE_REQUIRED');
          expect(people.customAppActionsFor).not.toHaveBeenCalled();
        });

        it.each([
          ['a grant-exempt principal', { kind: 'exempt', principal: 'cli' }],
          ['the Hub itself', { kind: 'system', reason: 'debug-seed' }],
        ] as Array<[string, LifecycleActor]>)('admits %s by name', async (_label, actor) => {
          await expect(service.assertActorMayCreateCustomApp(actor)).resolves.toBeUndefined();
          expect(people.customAppActionsFor).not.toHaveBeenCalled();
        });
      });

      describe('the sweeps', () => {
        const IMPORTER = 'importer:ci-marketplace';
        const importerKeyAt = (capability: 'read' | 'write' | 'full'): LifecycleActor => ({
          kind: 'mcp',
          ownerAppUrn: IMPORTER,
          createdByUserId: null,
          capability,
        });
        const importerKey = importerKeyAt('write');
        const row = (appName: string) => ({
          id: appName.length,
          appName,
          appStoreSlug: 'ci-marketplace',
          status: 'running',
          version: 1,
          ignoredVersion: null,
        });

        it("updates only a managed key's own app — the old gate swept every app for an MCP caller", async () => {
          appsService.getInstalledApps.mockResolvedValue(
            ['neighbour', 'importer'].map((name) => ({ app: row(name), metadata: { latestVersion: 2 } })) as any,
          );
          const update = vi.spyOn(service, 'updateApp').mockResolvedValue({ requestId: 'u' } as any);

          await service.updateAllApps(importerKey);

          expect(update).toHaveBeenCalledTimes(1);
          expect(update).toHaveBeenCalledWith(expect.objectContaining({ appUrn: IMPORTER }));
        });

        it('updates every app for a managed key at full, without consulting WhoIs', async () => {
          appsService.getInstalledApps.mockResolvedValue(
            ['neighbour', 'importer'].map((name) => ({ app: row(name), metadata: { latestVersion: 2 } })) as any,
          );
          const update = vi.spyOn(service, 'updateApp').mockResolvedValue({ requestId: 'u' } as any);

          await service.updateAllApps(importerKeyAt('full'));

          expect(update).toHaveBeenCalledTimes(2);
          expect(update).toHaveBeenCalledWith(expect.objectContaining({ appUrn: 'neighbour:ci-marketplace' }));
          expect(whois.has).not.toHaveBeenCalled();
        });

        it("updates only the apps an unmanaged key's creator may update", async () => {
          const createdBy7: LifecycleActor = { kind: 'mcp', ownerAppUrn: null, createdByUserId: 7, capability: 'write' };
          whois.has.mockImplementation(async (_userId: number, urn: string) => urn === IMPORTER);
          appsService.getInstalledApps.mockResolvedValue(
            ['neighbour', 'importer'].map((name) => ({ app: row(name), metadata: { latestVersion: 2 } })) as any,
          );
          const update = vi.spyOn(service, 'updateApp').mockResolvedValue({ requestId: 'u' } as any);

          await service.updateAllApps(createdBy7);

          expect(whois.has).toHaveBeenCalledWith(7, 'neighbour:ci-marketplace', 'update');
          expect(update).toHaveBeenCalledTimes(1);
          expect(update).toHaveBeenCalledWith(expect.objectContaining({ appUrn: IMPORTER }));
        });

        it('updates an app whose image moved while its schema counter did not — the case the badge counts', async () => {
          appsService.getInstalledApps.mockResolvedValue([
            { app: row('importer'), info: { version: '2026.9.14' }, metadata: { latestVersion: 1, latestDockerVersion: '2026.9.21.1' } },
            { app: row('neighbour'), info: { version: '2026.9.21.1' }, metadata: { latestVersion: 1, latestDockerVersion: '2026.9.21.1' } },
          ] as any);
          const update = vi.spyOn(service, 'updateApp').mockResolvedValue({ requestId: 'u' } as any);

          await service.updateAllApps(importerKeyAt('full'));

          expect(update).toHaveBeenCalledTimes(1);
          expect(update).toHaveBeenCalledWith(expect.objectContaining({ appUrn: IMPORTER }));
        });

        // "Skip this version" on a release that raised both the counter and the image version.
        it('leaves an app whose whole release was skipped', async () => {
          appsService.getInstalledApps.mockResolvedValue([
            {
              app: { ...row('importer'), ignoredVersion: 2, ignoredDockerVersion: '2026.11.26' },
              info: { version: '2026.11.19' },
              metadata: { latestVersion: 2, latestDockerVersion: '2026.11.26' },
            },
          ] as any);
          const update = vi.spyOn(service, 'updateApp').mockResolvedValue({ requestId: 'u' } as any);

          await service.updateAllApps(importerKeyAt('full'));

          expect(update).not.toHaveBeenCalled();
        });

        it('updates an app whose skip named only the counter of a release that raised the image version too', async () => {
          appsService.getInstalledApps.mockResolvedValue([
            {
              app: { ...row('importer'), ignoredVersion: 2, ignoredDockerVersion: null },
              info: { version: '2026.11.19' },
              metadata: { latestVersion: 2, latestDockerVersion: '2026.11.26' },
            },
          ] as any);
          const update = vi.spyOn(service, 'updateApp').mockResolvedValue({ requestId: 'u' } as any);

          await service.updateAllApps(importerKeyAt('full'));

          expect(update).toHaveBeenCalledTimes(1);
        });

        it('leaves an app that is already updating, and one whose counter bump was ignored', async () => {
          appsService.getInstalledApps.mockResolvedValue([
            { app: { ...row('importer'), status: 'updating' }, metadata: { latestVersion: 2 } },
            { app: { ...row('neighbour'), ignoredVersion: 2 }, metadata: { latestVersion: 2 } },
          ] as any);
          const update = vi.spyOn(service, 'updateApp').mockResolvedValue({ requestId: 'u' } as any);

          await service.updateAllApps(importerKeyAt('full'));

          expect(update).not.toHaveBeenCalled();
        });

        it('updates nothing for an operator when WhoIs cannot be resolved', async () => {
          vi.mocked((service as any).moduleRef.get).mockReturnValue(undefined);
          appsService.getInstalledApps.mockResolvedValue([{ app: row('importer'), metadata: { latestVersion: 2 } }] as any);
          const update = vi.spyOn(service, 'updateApp').mockResolvedValue({ requestId: 'u' } as any);

          await service.updateAllApps(OPERATOR);

          expect(update).not.toHaveBeenCalled();
        });

        /*
         * Starting, stopping and restarting operate an app, which a managed key at `write` may do on any app,
         * so those sweeps reach every app for it. Updating changes an app, so below `full` update-all stays on
         * the key's own. At `read` a key operates only its own app, so every sweep stays on it.
         */
        it.each([
          ['stopAllApps', 'stopApp', 'running'],
          ['startAllApps', 'startApp', 'stopped'],
          ['restartAllApps', 'restartApp', 'running'],
        ] as const)('%s reaches only its own app for a managed key at read', async (sweep, perAppCall, status) => {
          appsRepository.getApps.mockResolvedValue([
            { ...row('neighbour'), status },
            { ...row('importer'), status },
          ] as any);
          const perApp = vi.spyOn(service, perAppCall).mockResolvedValue({ requestId: 's' } as any);

          await service[sweep](importerKeyAt('read'));

          // The neighbour comes first, so it would already have been reached.
          await vi.waitFor(() => expect(perApp).toHaveBeenCalledWith(expect.objectContaining({ appUrn: IMPORTER })));
          expect(perApp).toHaveBeenCalledTimes(1);
        });

        it.each([
          ['stopAllApps', 'stopApp', 'running'],
          ['startAllApps', 'startApp', 'stopped'],
          ['restartAllApps', 'restartApp', 'running'],
        ] as const)('%s reaches every app for a managed key at write, not only its own', async (sweep, perAppCall, status) => {
          appsRepository.getApps.mockResolvedValue([
            { ...row('neighbour'), status },
            { ...row('importer'), status },
          ] as any);
          const perApp = vi.spyOn(service, perAppCall).mockResolvedValue({ requestId: 's' } as any);

          await service[sweep](importerKey);

          await vi.waitFor(() => expect(perApp).toHaveBeenCalledTimes(2));
          expect(perApp).toHaveBeenCalledWith(expect.objectContaining({ appUrn: 'neighbour:ci-marketplace' }));
          expect(perApp).toHaveBeenCalledWith(expect.objectContaining({ appUrn: IMPORTER }));
          expect(whois.has).not.toHaveBeenCalled();
        });

        it('still stops only the apps an operator may stop', async () => {
          // The refused app comes first, so by the time the allowed stop is seen it was already weighed.
          whois.has.mockImplementation(async (_userId: number, urn: string) => urn === IMPORTER);
          appsRepository.getApps.mockResolvedValue([row('neighbour'), row('importer')] as any);
          const stop = vi.spyOn(service, 'stopApp').mockResolvedValue({ requestId: 's' } as any);

          await service.stopAllApps(OPERATOR);

          await vi.waitFor(() => expect(stop).toHaveBeenCalledWith(expect.objectContaining({ appUrn: IMPORTER })));
          expect(stop).toHaveBeenCalledTimes(1);
        });
      });
    });

    it('releases the domain when a reinstall clears the picker', async () => {
      /*
       * The settings dialog released; this path only cleared the intent. So a
       * reinstall of an app currently serving a domain reported success, dropped
       * the choice, and left CI-Cloud serving — after which the reconcile
       * re-adopted the domain and raised a restart badge, so the operator watched
       * the thing they gave up come back.
       */
      appsRepository.getAppByUrn.mockResolvedValue({
        id: 1,
        status: 'stopped',
        config: { port: 8080 },
        customDomain: 'comfy.acme.com',
      } as any);
      const release = vi.spyOn(exposureSyncService, 'releaseCustomDomain').mockResolvedValue({ ok: true, portalRowId: 'cd_1' });

      await service.installApp({
        actor: TEST_ACTOR,
        appUrn,
        // The picker was shown this domain, and says so: the release is a
        // compare-and-swap (R2-HUBDOMAINS-3), not an order.
        form: {
          port: 8080,
          exposureMode: 'cloudflare',
          exposedLocal: true,
          openPort: false,
          customDomain: '',
          customDomainExpected: 'comfy.acme.com',
        },
      } as any);

      expect(release).toHaveBeenCalled();
      /*
       * The choice goes with the binding, in ONE write. A failure between the two
       * would otherwise leave an intent naming the domain that was just parked,
       * which the next bind pass would dutifully ask CI-Cloud to wire back.
       */
      expect(appsRepository.updateAppById).toHaveBeenCalledWith(1, { customDomain: null, customDomainIntent: null, customDomainTakeover: false });
      // The operator's own release is a binding change too, and audited as one.
      expect(logger.info).toHaveBeenCalledWith(
        `custom_domain_audit app=${appUrn} previous=comfy.acme.com next=none previousPortalRowId=cd_1 nextPortalRowId=none cause=release`,
      );
    });

    it('writes no custom-domain intent a reinstall form smuggles in under its column name', async () => {
      /*
       * The form is `.passthrough()` and the reinstall patch spreads it, so a
       * `customDomainIntent` field would write the column directly — past the
       * owner/admin gate, which reads only `customDomain` (R2-HUBDOMAINS-1) —
       * and the bind pass would then wire any parked organization domain to it.
       */
      appsRepository.getAppByUrn.mockResolvedValue({ id: 1, status: 'stopped', config: { port: 8080 }, customDomain: null } as any);

      await service.installApp({
        actor: TEST_ACTOR,
        appUrn,
        form: { port: 8080, exposureMode: 'cloudflare', exposedLocal: true, openPort: false, customDomainIntent: 'shop.acme.com' },
      } as any);

      expect(appsRepository.updateAppById).toHaveBeenCalled();
      for (const [, patch] of appsRepository.updateAppById.mock.calls) {
        expect(patch).not.toHaveProperty('customDomainIntent');
      }
    });

    describe('an app whose listing says it is not exposable', () => {
      const notExposable = { ...baseAppInfo, exposable: false, dynamic_config: true };

      beforeEach(() => {
        marketplaceService.getAppInfoFromAppStoreOrInstalled.mockResolvedValue(notExposable as any);
      });

      it.each([
        [
          'the form the install dialog sends on a paired Hub',
          { exposureMode: 'cloudflare', exposedLocal: false, openPort: false, enableAuth: false },
        ],
        ['Public Web with a name and a domain', { exposureMode: 'cloudflare', exposedLocal: true, localSubdomain: 'myapp', publicDomain: 'ci0.pw' }],
        ['Public Web by the older flag alone', { exposedLocal: true, localSubdomain: 'myapp' }],
        ['the Private VPN', { exposureMode: 'tailscale', exposedLocal: false }],
      ])('installs on This Machine Only from %s', async (_label, form) => {
        await service.installApp({ actor: TEST_ACTOR, appUrn, form });

        const row = appsRepository.createApp.mock.calls[0]?.[0] as any;
        // The login is not part of the reset: on unless switched off, and this app has no route to put it on.
        expect(row).toMatchObject({ exposureMode: 'local', exposedLocal: false, openPort: true, enableAuth: true, publicDomain: null });
        expect(row.config).toMatchObject({ exposureMode: 'local', exposedLocal: false, openPort: true });
        expect(row.config.enableAuth).toBeUndefined();
        expect(row.config.publicDomain).toBeUndefined();
        expect(appEventsQueue.publish).toHaveBeenCalledWith(
          expect.objectContaining({
            command: 'install',
            form: expect.objectContaining({ exposureMode: 'local', exposedLocal: false, openPort: true }),
          }),
        );
      });

      it('records what it applied, not what the request asked for', async () => {
        await service.installApp({
          actor: TEST_ACTOR,
          appUrn,
          form: { exposed: true, domain: 'app.example.com', exposedLocal: true, localSubdomain: 'myapp', exposureMode: 'cloudflare' },
        });

        expect(appsRepository.createApp).toHaveBeenCalledWith(expect.objectContaining({ exposed: false, domain: null, exposedLocal: false }));
      });

      it('says so in the log when it moves a form off a route', async () => {
        await service.installApp({ actor: TEST_ACTOR, appUrn, form: { exposureMode: 'cloudflare', exposedLocal: false, enableAuth: false } });

        expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('not exposable, resetting proxy settings'));
      });

      it('puts a reinstall of an app stored on Public Web on This Machine Only', async () => {
        appsRepository.getAppByUrn.mockResolvedValue({
          id: 1,
          status: 'stopped',
          port: 3101,
          exposureMode: 'cloudflare',
          config: { exposureMode: 'cloudflare', exposedLocal: false, openPort: false, port: 3101 },
        } as any);

        await service.installApp({ actor: TEST_ACTOR, appUrn, form: { exposureMode: 'cloudflare', exposedLocal: false, openPort: false } });

        expect(appsRepository.updateAppById).toHaveBeenCalledWith(
          1,
          expect.objectContaining({
            exposureMode: 'local',
            exposedLocal: false,
            openPort: true,
            publicDomain: null,
            domain: null,
            config: expect.objectContaining({ exposureMode: 'local', exposedLocal: false, openPort: true }),
          }),
        );
      });

      it('releases the route right after a reinstall moves the app off it', async () => {
        const syncSpy = vi.spyOn(exposureSyncService, 'syncExposurePublic').mockResolvedValue(undefined);
        appsRepository.getAppByUrn.mockResolvedValue({
          id: 1,
          status: 'stopped',
          port: 3101,
          exposureMode: 'cloudflare',
          config: { exposureMode: 'cloudflare', exposedLocal: false, openPort: false, port: 3101 },
        } as any);

        await service.installApp({ actor: TEST_ACTOR, appUrn, form: { exposureMode: 'cloudflare', exposedLocal: false, openPort: false } });

        expect(syncSpy).toHaveBeenCalled();
      });

      it('does not refuse to move a reinstalled app off its route over a host port another app publishes', async () => {
        appsRepository.getAppByUrn.mockResolvedValue({
          id: 1,
          status: 'stopped',
          port: 3101,
          exposureMode: 'cloudflare',
          config: { exposureMode: 'cloudflare', exposedLocal: false, openPort: false, port: 3101 },
        } as any);
        appsRepository.getAppsByPort.mockResolvedValue([{ id: 2, appName: 'other' }] as any);

        await service.installApp({ actor: TEST_ACTOR, appUrn, form: { exposureMode: 'cloudflare', exposedLocal: false, port: 3101 } });

        expect(appsRepository.updateAppById).toHaveBeenCalledWith(1, expect.objectContaining({ exposureMode: 'local' }));
      });

      it('still refuses a fresh install on a host port another app publishes', async () => {
        appsRepository.getAppsByPort.mockResolvedValue([{ id: 2, appName: 'other' }] as any);

        await expect(service.installApp({ actor: TEST_ACTOR, appUrn, form: { port: 3101 } })).rejects.toMatchObject({
          message: 'APP_ERROR_PORT_ALREADY_IN_USE',
        });
      });

      it('puts a retried install on This Machine Only', async () => {
        appsRepository.getAppByUrn.mockResolvedValue({
          id: 1,
          status: 'install_failed',
          port: 3101,
          exposedLocal: false,
          exposureMode: 'cloudflare',
          config: { exposureMode: 'cloudflare' },
        } as any);

        await service.installApp({ actor: TEST_ACTOR, appUrn, form: { exposureMode: 'cloudflare', exposedLocal: false, openPort: false } });

        expect(appsRepository.updateAppById).toHaveBeenCalledWith(
          1,
          expect.objectContaining({
            exposureMode: 'local',
            exposedLocal: false,
            openPort: true,
            config: expect.objectContaining({ exposureMode: 'local' }),
          }),
        );
      });

      it('puts an app the restore after a pairing brings back on This Machine Only', async () => {
        const form = buildRestoreInstallForm({ name: 'testapp', slug: 'testapp', port: 3101, publicDomain: 'ci0.pw' } as any);
        expect(form.exposureMode).toBe('cloudflare');

        await service.installApp({ actor: TEST_ACTOR, appUrn, form });

        expect(appsRepository.createApp).toHaveBeenCalledWith(expect.objectContaining({ exposureMode: 'local', publicDomain: null }));
      });
    });

    // The answer to the app's request for the Hub MCP tools lives on the row, written by a person; the
    // route checked they may give it (`AppLifecycleController.installApp`).
    describe('the installer’s answer about MCP access', () => {
      it('is recorded on the row, and kept out of the stored form', async () => {
        await service.installApp({ actor: TEST_ACTOR, appUrn, form: { mcpAccess: 'read' } });

        const row = appsRepository.createApp.mock.calls[0]?.[0] as Record<string, unknown>;
        expect(row.mcpAccess).toBe('read');
        expect(row.config).not.toHaveProperty('mcpAccess');
      });

      it('SECURITY: is ignored from a key, which may install an app but not give it reach', async () => {
        await service.installApp({
          actor: { kind: 'mcp', ownerAppUrn: null, createdByUserId: null, capability: 'full' },
          appUrn,
          form: { mcpAccess: 'full' },
        });

        const row = appsRepository.createApp.mock.calls[0]?.[0] as Record<string, unknown>;
        expect(row).not.toHaveProperty('mcpAccess');
        expect(row.config).not.toHaveProperty('mcpAccess');
      });

      it('is left as it was when an install gives none', async () => {
        await service.installApp({ actor: TEST_ACTOR, appUrn, form: {} });

        expect(appsRepository.createApp.mock.calls[0]?.[0]).not.toHaveProperty('mcpAccess');
      });

      /*
       * The install route asks this of the request, but the MCP tool runner (`hub_install_app` from
       * `/api/mcp-admin`) hands the form straight here as the signed-in operator, whose answer is written.
       */
      describe('SECURITY: `full` from an operator, as the MCP tool runner sends it', () => {
        const operator: LifecycleActor = { kind: 'operator', userId: 7 };
        const people = { has: vi.fn(), isClaimingOperator: vi.fn(), isOrgManager: vi.fn() };

        beforeEach(() => {
          people.has.mockReset().mockResolvedValue(true);
          people.isClaimingOperator.mockReset().mockResolvedValue(false);
          people.isOrgManager.mockReset().mockResolvedValue(false);
          vi.mocked((service as any).moduleRef.get).mockImplementation((token: unknown) => (token === MarketplaceWhoIsService ? people : undefined));
        });

        it('refuses a member, before anything is written', async () => {
          await expect(service.installApp({ actor: operator, appUrn, form: { mcpAccess: 'full' } })).rejects.toThrow('API_KEY_FULL_ROLE_REQUIRED');

          expect(people.isOrgManager).toHaveBeenCalledWith(7);
          expect(appsRepository.createApp).not.toHaveBeenCalled();
          expect(appsRepository.updateAppById).not.toHaveBeenCalled();
        });

        it('refuses when WhoIs cannot be resolved', async () => {
          vi.mocked((service as any).moduleRef.get).mockImplementation(() => undefined);

          await expect(service.installApp({ actor: operator, appUrn, form: { mcpAccess: 'full' } })).rejects.toThrow();
          expect(appsRepository.createApp).not.toHaveBeenCalled();
        });

        it('records it for an organization owner or admin', async () => {
          people.isOrgManager.mockResolvedValue(true);

          await service.installApp({ actor: operator, appUrn, form: { mcpAccess: 'full' } });

          expect(appsRepository.createApp.mock.calls[0]?.[0]).toMatchObject({ mcpAccess: 'full' });
        });

        it('records it for the operator who claimed the Hub', async () => {
          people.isClaimingOperator.mockResolvedValue(true);

          await service.installApp({ actor: operator, appUrn, form: { mcpAccess: 'full' } });

          expect(appsRepository.createApp.mock.calls[0]?.[0]).toMatchObject({ mcpAccess: 'full' });
        });

        it('asks nothing more of a member for a lower level', async () => {
          await service.installApp({ actor: operator, appUrn, form: { mcpAccess: 'write' } });

          expect(people.isOrgManager).not.toHaveBeenCalled();
          expect(appsRepository.createApp.mock.calls[0]?.[0]).toMatchObject({ mcpAccess: 'write' });
        });
      });
    });

    it('records what the production guard applied, not what the request asked for', async () => {
      configService.getConfig.mockReturnValue({ ...configService.getConfig(), isProduction: true } as any);

      await service.installApp({ actor: TEST_ACTOR, appUrn, form: { exposed: true, domain: 'app.example.com', exposureMode: 'local' } });

      expect(appsRepository.createApp).toHaveBeenCalledWith(expect.objectContaining({ exposed: false, domain: null }));
    });

    describe('a form with no openPort, which the queue serves on an open port', () => {
      it('is recorded open on a first install', async () => {
        await service.installApp({ actor: TEST_ACTOR, appUrn, form: { exposureMode: 'cloudflare', exposedLocal: true } });

        expect(appsRepository.createApp).toHaveBeenCalledWith(expect.objectContaining({ openPort: true }));
      });

      it('is recorded open on a save', async () => {
        appFilesManager.getInstalledAppInfo.mockResolvedValue(baseAppInfo as any);
        appsRepository.getAppByUrn.mockResolvedValue({
          id: 1,
          status: 'stopped',
          port: 8080,
          openPort: false,
          config: { exposureMode: 'tailscale', exposedLocal: false },
          appName: 'myapp',
          appStoreSlug: 'ci-marketplace',
        } as any);

        await service.updateAppConfig({ actor: TEST_ACTOR, appUrn, form: { exposureMode: 'tailscale', exposedLocal: false, port: 9090 } });

        expect(appsRepository.updateAppById).toHaveBeenCalledWith(1, expect.objectContaining({ openPort: true }));
      });

      it('keeps a closed port recorded closed', async () => {
        await service.installApp({ actor: TEST_ACTOR, appUrn, form: { exposureMode: 'cloudflare', exposedLocal: true, openPort: false } });

        expect(appsRepository.createApp).toHaveBeenCalledWith(expect.objectContaining({ openPort: false }));
      });

      it('is not offered a custom domain, which its env would never name', async () => {
        await service.installApp({
          actor: TEST_ACTOR,
          appUrn,
          form: { exposureMode: 'cloudflare', exposedLocal: true, customDomain: 'shop.example.com' },
        });

        expect(appsRepository.createApp.mock.calls[0]?.[0]).not.toMatchObject({ customDomainIntent: 'shop.example.com' });
      });
    });

    describe('an exposable app keeps the mode it asks for', () => {
      it.each([
        [
          'cloudflare',
          { exposureMode: 'cloudflare', exposedLocal: true, openPort: false, enableAuth: true },
          { exposedLocal: true, openPort: false, enableAuth: true },
        ],
        ['tailscale', { exposureMode: 'tailscale', exposedLocal: false, openPort: false }, { exposedLocal: false, openPort: false }],
        ['local', { exposureMode: 'local', exposedLocal: false, openPort: false }, { exposedLocal: false, openPort: true }],
      ] as const)('%s', async (mode, form, row) => {
        await service.installApp({ actor: TEST_ACTOR, appUrn, form });

        expect(appsRepository.createApp).toHaveBeenCalledWith(expect.objectContaining({ exposureMode: mode, ...row }));
      });
    });

    describe('an app whose listing needs a public address', () => {
      const hubHasTunnel = (token: string | null) =>
        vi
          .mocked((service as any).moduleRef.get)
          .mockImplementation((wanted: unknown) => (wanted === CloudflareClientService ? { getTunnelToken: () => token } : undefined));

      beforeEach(() => {
        marketplaceService.getAppInfoFromAppStoreOrInstalled.mockResolvedValue({ ...baseAppInfo, force_expose: true } as any);
        hubHasTunnel('tunnel-token');
      });

      it('installs on Public Web', async () => {
        await service.installApp({ actor: TEST_ACTOR, appUrn, form: { exposureMode: 'cloudflare', exposedLocal: true, openPort: false } });

        expect(appsRepository.createApp).toHaveBeenCalledWith(expect.objectContaining({ exposureMode: 'cloudflare' }));
      });

      // Env generation names the public hostname only for `exposedLocal` with a closed host port, and
      // the queue serves a form that says nothing about the port on an open one.
      it.each([
        ['names only the mode', { exposureMode: 'cloudflare' }],
        ['is public through the legacy flag', { exposedLocal: true }],
        ['asks for an open host port', { exposureMode: 'cloudflare', exposedLocal: true, openPort: true }],
      ])('starts under its public name from a form that %s, with the login on', async (_form, form) => {
        await service.installApp({ actor: TEST_ACTOR, appUrn, form });

        const row = expect.objectContaining({ exposureMode: 'cloudflare', exposedLocal: true, openPort: false, enableAuth: true });
        expect(appsRepository.createApp).toHaveBeenCalledWith(row);
        expect(appEventsQueue.publish).toHaveBeenCalledWith(
          expect.objectContaining({ command: 'install', form: expect.objectContaining({ exposedLocal: true, openPort: false }) }),
        );
        // A form that never decided goes out undecided, which the route builder serves with the login.
        const published = appEventsQueue.publish.mock.calls.at(-1)?.[0] as { form: { enableAuth?: boolean } };
        expect(published.form.enableAuth).not.toBe(false);
      });

      it('leaves the login off when the form closed the port and turned it off', async () => {
        await service.installApp({
          actor: TEST_ACTOR,
          appUrn,
          form: { exposureMode: 'cloudflare', exposedLocal: true, openPort: false, enableAuth: false },
        });

        expect(appsRepository.createApp).toHaveBeenCalledWith(expect.objectContaining({ enableAuth: false }));
      });

      it('refuses a first install where this Hub has no tunnel', async () => {
        hubHasTunnel(null);

        await expect(
          service.installApp({ actor: TEST_ACTOR, appUrn, form: { exposureMode: 'cloudflare', exposedLocal: true, openPort: false } }),
        ).rejects.toThrow('APP_INSTALL_FORM_NEEDS_PUBLIC_WEB');
        expect(appsRepository.createApp).not.toHaveBeenCalled();
      });

      it('refuses a retry of a failed install where this Hub has no tunnel', async () => {
        hubHasTunnel(null);
        appsRepository.getAppByUrn.mockResolvedValue({ id: 1, status: 'install_failed', config: {} } as any);

        await expect(
          service.installApp({ actor: TEST_ACTOR, appUrn, form: { exposureMode: 'cloudflare', exposedLocal: true, openPort: false } }),
        ).rejects.toThrow('APP_INSTALL_FORM_NEEDS_PUBLIC_WEB');
      });

      it('lets an installed app reinstall while the tunnel is gone, since it keeps the name it has', async () => {
        hubHasTunnel(null);
        appsRepository.getAppByUrn.mockResolvedValue({
          id: 1,
          status: 'stopped',
          config: { port: 8080, exposureMode: 'cloudflare', exposedLocal: true, openPort: false, enableAuth: true },
        } as any);

        await service.installApp({ actor: TEST_ACTOR, appUrn, form: { exposureMode: 'cloudflare', exposedLocal: true, openPort: false } });

        expect(appEventsQueue.publish).toHaveBeenCalledWith(expect.objectContaining({ command: 'start', appUrn }));
      });

      it('answers a refusal as a bad request, since nothing went wrong on the Hub', async () => {
        await expect(service.installApp({ actor: TEST_ACTOR, appUrn, form: {} })).rejects.toMatchObject({ status: HttpStatus.BAD_REQUEST });
      });

      it.each([
        ['This machine only', { exposureMode: 'local', exposedLocal: false }],
        ['Private VPN', { exposureMode: 'tailscale', exposedLocal: false }],
        ['a form that names no mode', {}],
      ])('refuses %s', async (_mode, form) => {
        await expect(service.installApp({ actor: TEST_ACTOR, appUrn, form })).rejects.toThrow('APP_ERROR_APP_FORCE_EXPOSED');
        expect(appsRepository.createApp).not.toHaveBeenCalled();
      });

      it('refuses a named domain in production, where the Hub drops it before the app is stored', async () => {
        configService.getConfig.mockReturnValue({
          isProduction: true,
          architecture: 'amd64',
          version: '1.0.0',
          userSettings: { localDomain: 'lan', guestDashboard: false },
        } as any);

        await expect(
          service.installApp({ actor: TEST_ACTOR, appUrn, form: { exposed: true, domain: 'chat.example.com', exposureMode: 'local' } }),
        ).rejects.toThrow('APP_ERROR_APP_FORCE_EXPOSED');
      });

      it('accepts a named domain where the Hub still allows one, with or without a tunnel', async () => {
        hubHasTunnel(null);
        configService.getConfig.mockReturnValue({
          isProduction: false,
          architecture: 'amd64',
          version: '1.0.0',
          userSettings: { localDomain: 'lan', guestDashboard: false },
        } as any);

        await service.installApp({ actor: TEST_ACTOR, appUrn, form: { exposed: true, domain: 'chat.example.com', exposureMode: 'local' } });

        expect(appsRepository.createApp).toHaveBeenCalledWith(expect.objectContaining({ exposed: true, domain: 'chat.example.com' }));
      });
    });

    it('keeps the port an installed app is on when the reinstall names none', async () => {
      /*
       * The app was moved to 10000 (or saved there). A reinstall form that names no port replaced the
       * stored config, so the Start it queued rebuilt APP_PORT from the manifest and the app came back
       * on a port its row no longer matched.
       */
      appsRepository.getAppByUrn.mockResolvedValue({ id: 1, status: 'stopped', config: { port: 10000 }, port: 10000 } as any);

      await service.installApp({
        actor: TEST_ACTOR,
        appUrn,
        form: { exposureMode: 'cloudflare', exposedLocal: true, openPort: false },
      } as any);

      expect(appsRepository.updateAppById).toHaveBeenCalledWith(1, expect.objectContaining({ config: expect.objectContaining({ port: 10000 }) }));
      expect(appEventsQueue.publish).toHaveBeenCalledWith(expect.objectContaining({ command: 'start', appUrn }));
    });

    it('keeps an app on the guest dashboard when the reinstall form leaves the choice out (#2621)', async () => {
      // The row kept it, but the stored form lost the key, and the settings dialog opens from that form.
      appsRepository.getAppByUrn.mockResolvedValue({
        id: 1,
        status: 'stopped',
        isVisibleOnGuestDashboard: true,
        config: { port: 8080, isVisibleOnGuestDashboard: true },
        port: 8080,
      } as any);

      await service.installApp({ actor: TEST_ACTOR, appUrn, form: { exposureMode: 'cloudflare', exposedLocal: true, openPort: false } } as any);

      expect(appsRepository.updateAppById).toHaveBeenCalledWith(
        1,
        expect.objectContaining({ isVisibleOnGuestDashboard: true, config: expect.objectContaining({ isVisibleOnGuestDashboard: true }) }),
      );
    });

    it('records open a reinstall form that moves the app off a closed port and names no openPort', async () => {
      appsRepository.getAppByUrn.mockResolvedValue({
        id: 1,
        status: 'stopped',
        openPort: false,
        config: { exposureMode: 'cloudflare', exposedLocal: true, openPort: false },
      } as any);

      await service.installApp({ actor: TEST_ACTOR, appUrn, form: { exposureMode: 'tailscale', exposedLocal: false } } as any);

      expect(appsRepository.updateAppById).toHaveBeenCalledWith(1, expect.objectContaining({ openPort: true }));
    });

    describe('a reinstall form that names no mode', () => {
      const lastPatch = () => appsRepository.updateAppById.mock.calls.find(([, patch]) => 'config' in patch)?.[1] as Record<string, any>;
      const publicWeb = {
        port: 8080,
        exposureMode: 'cloudflare',
        exposedLocal: true,
        openPort: false,
        enableAuth: true,
        localSubdomain: 'shop',
        publicDomain: 'example.com',
      };
      const onAppStored = (config: Record<string, unknown>) =>
        appsRepository.getAppByUrn.mockResolvedValue({ id: 1, status: 'stopped', config, exposureMode: config.exposureMode ?? 'local' } as any);

      it('leaves an app on Public Web under its name, with its closed host port and its login', async () => {
        onAppStored(publicWeb);

        await service.installApp({ actor: TEST_ACTOR, appUrn, form: { port: 9090 } } as any);

        const expected = {
          exposureMode: 'cloudflare',
          exposedLocal: true,
          openPort: false,
          enableAuth: true,
          localSubdomain: 'shop',
          publicDomain: 'example.com',
        };
        expect(lastPatch()).toMatchObject(expected);
        expect(lastPatch().config).toMatchObject({ ...expected, port: 9090 });
      });

      it('leaves an app on the Private VPN', async () => {
        onAppStored({ port: 8080, exposureMode: 'tailscale', exposedLocal: false, openPort: false });

        await service.installApp({ actor: TEST_ACTOR, appUrn, form: {} } as any);

        expect(lastPatch()).toMatchObject({ exposureMode: 'tailscale', openPort: false });
        expect(lastPatch().config).toMatchObject({ exposureMode: 'tailscale' });
      });

      it('leaves an app on This Machine Only', async () => {
        onAppStored({ port: 8080 });

        await service.installApp({ actor: TEST_ACTOR, appUrn, form: {} } as any);

        expect(lastPatch()).toMatchObject({ exposureMode: 'local', openPort: true });
        expect(lastPatch().config.exposureMode).toBeUndefined();
      });

      it('still moves the app when the form names another mode', async () => {
        onAppStored(publicWeb);

        await service.installApp({ actor: TEST_ACTOR, appUrn, form: { exposureMode: 'local' } } as any);

        expect(lastPatch()).toMatchObject({ exposureMode: 'local', openPort: true });
        expect(lastPatch().config.localSubdomain).toBeUndefined();
        expect(lastPatch().config.publicDomain).toBeUndefined();
      });

      it('has no mode to keep on an app that is not exposable', async () => {
        marketplaceService.getAppInfoFromAppStoreOrInstalled.mockResolvedValue({ ...baseAppInfo, exposable: false } as any);
        onAppStored({ port: 8080, exposureMode: 'tailscale', openPort: false });

        await service.installApp({ actor: TEST_ACTOR, appUrn, form: {} } as any);

        expect(lastPatch()).toMatchObject({ exposureMode: 'local' });
      });

      it('is not kept for a retry of a failed install, which goes through the form it was given', async () => {
        appsRepository.getAppByUrn.mockResolvedValue({ id: 1, status: 'install_failed', config: publicWeb, exposureMode: 'cloudflare' } as any);

        await service.installApp({ actor: TEST_ACTOR, appUrn, form: {} } as any);

        expect(lastPatch()).toMatchObject({ exposureMode: 'local' });
      });
    });

    it('gives a first install of a legacy form with a closed host port the Hub login it always had', async () => {
      appsRepository.getAppByUrn.mockResolvedValue(null as any);

      await service.installApp({ actor: TEST_ACTOR, appUrn, form: { port: 8080, exposedLocal: true, openPort: false } } as any);

      expect(appsRepository.createApp).toHaveBeenCalledWith(
        expect.objectContaining({ exposureMode: 'cloudflare', openPort: false, enableAuth: true }),
      );
    });

    it('records the mode compose runs when a reinstall form is public through exposedLocal alone', async () => {
      appsRepository.getAppByUrn.mockResolvedValue({ id: 1, status: 'stopped', config: { port: 8080 }, exposureMode: 'local' } as any);

      await service.installApp({ actor: TEST_ACTOR, appUrn, form: { port: 8080, exposedLocal: true, openPort: false } } as any);

      expect(appsRepository.updateAppById).toHaveBeenCalledWith(1, expect.objectContaining({ exposureMode: 'cloudflare' }));
    });

    it('keeps the public domain of an install form that is public through exposedLocal alone', async () => {
      appsRepository.getAppByUrn.mockResolvedValue({ id: 1, status: 'stopped', config: { port: 8080 }, exposureMode: 'local' } as any);

      await service.installApp({
        actor: TEST_ACTOR,
        appUrn,
        form: { port: 8080, exposedLocal: true, openPort: false, publicDomain: 'example.com' },
      } as any);

      expect(appsRepository.updateAppById).toHaveBeenCalledWith(
        1,
        expect.objectContaining({ config: expect.objectContaining({ publicDomain: 'example.com' }) }),
      );
    });

    it('refuses the reinstall before it parks anything when another app holds the subdomain', async () => {
      /*
       * The release reaches CI-Cloud and writes the row, so it has to run AFTER
       * every refusal. Placed before them, a reinstall rejected for a subdomain
       * or port collision had already given the operator's domain up — for a save
       * they were told had failed, and with no way to ask for it back.
       */
      appsRepository.getAppByUrn.mockResolvedValue({
        id: 1,
        status: 'stopped',
        config: { port: 8080 },
        customDomain: 'comfy.acme.com',
      } as any);
      appsRepository.getAppsByLocalSubdomain.mockResolvedValue([{ id: 9, appName: 'grafana' }] as any);
      const release = vi.spyOn(exposureSyncService, 'releaseCustomDomain').mockResolvedValue({ ok: true });

      await expect(
        service.installApp({
          actor: TEST_ACTOR,
          appUrn,
          form: { port: 8080, exposureMode: 'cloudflare', exposedLocal: true, openPort: false, localSubdomain: 'comfy', customDomain: '' },
        } as any),
      ).rejects.toThrow();

      expect(release).not.toHaveBeenCalled();
    });

    it('does not reach CI-Cloud on a fresh install, where nothing is bound', async () => {
      const release = vi.spyOn(exposureSyncService, 'releaseCustomDomain');

      await service.installApp({
        actor: TEST_ACTOR,
        appUrn,
        form: { port: 8080, exposureMode: 'cloudflare', exposedLocal: true, openPort: false, customDomain: '' },
      } as any);

      expect(release).not.toHaveBeenCalled();
    });

    it('refuses the reinstall when the release fails, leaving the binding alone', async () => {
      appsRepository.getAppByUrn.mockResolvedValue({
        id: 1,
        status: 'stopped',
        config: { port: 8080 },
        customDomain: 'comfy.acme.com',
      } as any);
      vi.spyOn(exposureSyncService, 'releaseCustomDomain').mockResolvedValue({ ok: false, message: 'nope' });

      await expect(
        service.installApp({
          actor: TEST_ACTOR,
          appUrn,
          form: {
            port: 8080,
            exposureMode: 'cloudflare',
            exposedLocal: true,
            openPort: false,
            customDomain: '',
            customDomainExpected: 'comfy.acme.com',
          },
        } as any),
      ).rejects.toThrow();

      expect(appsRepository.updateAppById).not.toHaveBeenCalledWith(1, { customDomain: null });
    });

    it('refuses to release a domain the operator was never shown', async () => {
      /*
       * R2-HUBDOMAINS-3. The dialog opened while the app had no domain, so it
       * seeded `customDomain: ''` — and submits it on every save, whether or not
       * the picker was ever drawn. An admin then bound the domain in the Portal
       * and the Hub mirrored it. Every guard downstream passes precisely BECAUSE
       * the domain genuinely is this app's now, so the stale instruction released
       * a live customer hostname behind a success toast.
       */
      appsRepository.getAppByUrn.mockResolvedValue({
        id: 1,
        status: 'stopped',
        config: { port: 8080 },
        customDomain: 'shop.acme.com',
      } as any);
      const release = vi.spyOn(exposureSyncService, 'releaseCustomDomain').mockResolvedValue({ ok: true });

      await expect(
        service.installApp({
          actor: TEST_ACTOR,
          appUrn,
          form: { port: 8080, exposureMode: 'cloudflare', exposedLocal: true, openPort: false, customDomain: '', customDomainExpected: '' },
        } as any),
      ).rejects.toThrow();

      expect(release).not.toHaveBeenCalled();
      expect(appsRepository.updateAppById).not.toHaveBeenCalledWith(1, expect.objectContaining({ customDomain: null }));
    });

    it('refuses a release that cannot say what it was looking at', async () => {
      /*
       * The deliberate backward-compatibility answer (R2-HUBDOMAINS-3). The
       * compatibility case this codebase protects — an older client, or one
       * patching a single setting — sends no `customDomain` at all and never
       * reaches the release. What arrives here asked to take a live customer
       * hostname off the air, and a caller that knows enough to ask that can say
       * which hostname it means.
       */
      appsRepository.getAppByUrn.mockResolvedValue({
        id: 1,
        status: 'stopped',
        config: { port: 8080 },
        customDomain: 'shop.acme.com',
      } as any);
      const release = vi.spyOn(exposureSyncService, 'releaseCustomDomain').mockResolvedValue({ ok: true });

      await expect(
        service.installApp({
          actor: TEST_ACTOR,
          appUrn,
          form: { port: 8080, exposureMode: 'cloudflare', exposedLocal: true, openPort: false, customDomain: '' },
        } as any),
      ).rejects.toThrow();

      expect(release).not.toHaveBeenCalled();
    });

    it('stores the routing subdomain in the one spelling it will be served under', async () => {
      /*
       * R2-HUBDOMAINS-2. `My--App` composes the hostname `my-app`, so a row
       * holding the raw spelling disagrees with its own Traefik `Host()` rule,
       * with the slug CI-Cloud stores, and with the conflict check meant to keep
       * a second app off that hostname — which is how two apps came to share one.
       */
      await service.installApp({
        actor: TEST_ACTOR,
        appUrn,
        form: { port: 8080, exposureMode: 'cloudflare', exposedLocal: true, openPort: false, localSubdomain: 'My--App' },
      } as any);

      expect(appsRepository.getAppsByLocalSubdomain).toHaveBeenCalledWith('my-app');
      expect(appsRepository.createApp).toHaveBeenCalledWith(expect.objectContaining({ localSubdomain: 'my-app' }));
    });

    it('refuses My-App when my-app is already taken', async () => {
      appsRepository.getAppsByLocalSubdomain.mockResolvedValue([{ id: 9, appName: 'comfyui' }] as any);

      await expect(
        service.installApp({
          actor: TEST_ACTOR,
          appUrn,
          form: { port: 8080, exposureMode: 'cloudflare', exposedLocal: true, openPort: false, localSubdomain: 'My-App' },
        } as any),
      ).rejects.toThrow();

      // The refusal names the hostname label, not the spelling that was typed.
      expect(appsRepository.getAppsByLocalSubdomain).toHaveBeenCalledWith('my-app');
      expect(appsRepository.createApp).not.toHaveBeenCalled();
    });

    it("refuses the Hub's own subdomain on Public Web (CI-Portal#1091)", async () => {
      await expect(
        service.installApp({
          actor: TEST_ACTOR,
          appUrn,
          form: { port: 8080, exposureMode: 'cloudflare', exposedLocal: true, openPort: false, localSubdomain: 'Hub' },
        } as any),
      ).rejects.toMatchObject({ message: 'APP_SUBDOMAIN_RESERVED_FOR_HUB' });

      expect(appsRepository.createApp).not.toHaveBeenCalled();
    });

    it('records a takeover confirmed at install time, not only at settings time', async () => {
      /*
       * The install dialog is where this picker primarily lives, and the
       * fresh-create branch wrote the intent alone — so the column defaulted
       * false, the bind pass read that as a refusal, and the move the person had
       * just agreed to was cleared on the next sync.
       */
      await service.installApp({
        actor: TEST_ACTOR,
        appUrn,
        form: {
          port: 8080,
          exposureMode: 'cloudflare',
          exposedLocal: true,
          openPort: false,
          customDomain: 'comfy.acme.com',
          customDomainTakeover: true,
        },
      } as any);

      expect(appsRepository.createApp).toHaveBeenCalledWith(
        expect.objectContaining({ customDomainIntent: 'comfy.acme.com', customDomainTakeover: true }),
      );
    });

    it('throws when image manifest does not include host architecture and amd64 is not supported', async () => {
      configService.getConfig.mockReturnValue({
        isProduction: false,
        architecture: 'arm64',
        version: '1.0.0',
        userSettings: { localDomain: 'lan', guestDashboard: false },
      } as any);
      marketplaceService.getAppInfoFromAppStoreOrInstalled.mockResolvedValue({
        ...baseAppInfo,
        supported_architectures: ['arm64'],
      } as any);
      imageSizeService.listAppImages.mockResolvedValue(['ghcr.io/companionintelligence/ci-openclaw:2026.6.1']);
      imageSizeService.verifyAppArchitecture.mockResolvedValue({
        ok: false,
        image: 'ghcr.io/companionintelligence/ci-openclaw:2026.6.1',
        available: ['amd64'],
      });

      await expect(service.installApp({ actor: TEST_ACTOR, appUrn, form: {} })).rejects.toThrow('APP_ERROR_ARCHITECTURE_NOT_SUPPORTED');

      expect(imageSizeService.verifyAppArchitecture).toHaveBeenCalledWith(appUrn, 'arm64', ['ghcr.io/companionintelligence/ci-openclaw:2026.6.1']);
      expect(appsRepository.createApp).not.toHaveBeenCalled();
    });

    it('allows install on arm64 when amd64-only images are declared for amd64 emulation', async () => {
      configService.getConfig.mockReturnValue({
        isProduction: false,
        architecture: 'arm64',
        version: '1.0.0',
        userSettings: { localDomain: 'lan', guestDashboard: false },
      } as any);
      marketplaceService.getAppInfoFromAppStoreOrInstalled.mockResolvedValue({
        ...baseAppInfo,
        supported_architectures: ['arm64', 'amd64'],
      } as any);
      imageSizeService.verifyAppArchitecture.mockResolvedValue({
        ok: false,
        image: 'ghcr.io/companionintelligence/companion/gateway:2026.7.1',
        available: ['amd64'],
      });

      await service.installApp({ actor: TEST_ACTOR, appUrn, form: {} });

      expect(appsRepository.createApp).toHaveBeenCalled();
    });

    it('does not block install when manifest architecture inspection is unavailable', async () => {
      imageSizeService.listAppImages.mockResolvedValue(['testapp/web:1.0']);
      imageSizeService.verifyAppArchitecture.mockResolvedValue(null);

      await service.installApp({ actor: TEST_ACTOR, appUrn, form: {} });

      expect(imageSizeService.verifyAppArchitecture).toHaveBeenCalledWith(appUrn, 'amd64', ['testapp/web:1.0']);
      expect(appsRepository.createApp).toHaveBeenCalled();
    });

    /*
     * The page offers Cancel from the moment Install is clicked, but the operation used to
     * register only after the Portal bundle download and the architecture check. A cancel in
     * those seconds got `not_found` ("This install can no longer be cancelled.") and the app
     * installed anyway.
     */
    describe('a cancel that arrives before the install is queued', () => {
      /** A promise the test settles, to hold installApp at one of its awaits. */
      const held = <T>() => {
        let release!: (value: T) => void;
        const promise = new Promise<T>((resolve) => {
          release = resolve;
        });
        return { promise, release };
      };
      /** Lets installApp run up to the await the test is holding. */
      const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
      const cancelledEvents = () => sseService.emit.mock.calls.filter(([, data]) => (data as { event?: string }).event === 'install_cancelled');

      // The page offers Cancel from the click; the grant check is the first thing the install waits on.
      it('is held while the install still checks the grant, and nothing is fetched, written or queued', async () => {
        const grant = held<void>();
        vi.spyOn(service as unknown as { assertActorMayApplyForm: () => Promise<void> }, 'assertActorMayApplyForm').mockReturnValueOnce(
          grant.promise,
        );

        const install = service.installApp({ actor: TEST_ACTOR, appUrn, form: {} });
        await settle();
        const cancel = await service.cancelOperation({ actor: TEST_ACTOR, appUrn });
        grant.release();
        await install;

        expect(cancel.outcome).toBe('cancelling');
        expect(reposHelpers.downloadAppFiles).not.toHaveBeenCalled();
        expect(appsRepository.createApp).not.toHaveBeenCalled();
        expect(appEventsQueue.publish).not.toHaveBeenCalled();
        expect(cancelledEvents()).toEqual([['app', expect.objectContaining({ event: 'install_cancelled', appUrn })]]);
      });

      it('drops a cancel held for an install whose grant check refused it', async () => {
        const grant = held<void>();
        vi.spyOn(service as unknown as { assertActorMayApplyForm: () => Promise<void> }, 'assertActorMayApplyForm').mockReturnValueOnce(
          grant.promise.then(() => {
            throw new TranslatableError('APP_ACTION_GRANT_DENIED', { action: 'install' }, 403);
          }),
        );

        const install = service.installApp({ actor: TEST_ACTOR, appUrn, form: {} }).catch((error: unknown) => error);
        await settle();
        await service.cancelOperation({ actor: TEST_ACTOR, appUrn });
        grant.release();
        await install;

        // The next install is not cancelled by it.
        await service.installApp({ actor: TEST_ACTOR, appUrn, form: {} });
        expect(appEventsQueue.publish).toHaveBeenCalledWith(expect.objectContaining({ command: 'install', appUrn }));
      });

      it('is held while the Portal bundle downloads, and nothing is written or queued', async () => {
        appStoreService.getAppStoreBySlug.mockResolvedValue({ slug: 'ci-marketplace', url: 'http://portal/api', type: 'ci_cloud_api' } as any);
        const download = held<unknown>();
        reposHelpers.downloadAppFiles.mockReturnValue(download.promise as any);

        const install = service.installApp({ actor: TEST_ACTOR, appUrn, form: {} });
        await settle();
        const cancel = await service.cancelOperation({ actor: TEST_ACTOR, appUrn });
        download.release({ success: true, files: {} });
        await install;

        expect(cancel.outcome).toBe('cancelling');
        // The image check runs beside the download and only reads; nothing is written or queued.
        expect(appsRepository.createApp).not.toHaveBeenCalled();
        expect(appEventsQueue.publish).not.toHaveBeenCalled();
        expect(cancelledEvents()).toEqual([['app', expect.objectContaining({ event: 'install_cancelled', appUrn })]]);
      });

      it('is held through the architecture check', async () => {
        const archCheck = held<null>();
        imageSizeService.verifyAppArchitecture.mockReturnValue(archCheck.promise);

        const install = service.installApp({ actor: TEST_ACTOR, appUrn, form: {} });
        await settle();
        const cancel = await service.cancelOperation({ actor: TEST_ACTOR, appUrn });
        archCheck.release(null);
        await install;

        expect(cancel.outcome).toBe('cancelling');
        expect(appsRepository.createApp).not.toHaveBeenCalled();
        expect(appEventsQueue.publish).not.toHaveBeenCalled();
        expect(cancelledEvents()).toHaveLength(1);
      });

      it('removes the row when it lands while the row is being written', async () => {
        const created = held<unknown>();
        appsRepository.createApp.mockImplementation(() => created.promise as any);
        appsRepository.getAppByUrn.mockResolvedValueOnce(null as any).mockResolvedValue({ id: 1, status: 'installing' } as any);

        const install = service.installApp({ actor: TEST_ACTOR, appUrn, form: {} });
        await settle();
        const cancel = await service.cancelOperation({ actor: TEST_ACTOR, appUrn });
        created.release({ id: 1, status: 'installing', port: 8080, exposedLocal: true });
        await install;

        expect(cancel.outcome).toBe('cancelling');
        expect(appsRepository.deleteAppById).toHaveBeenCalledWith(1);
        expect(appEventsQueue.publish).not.toHaveBeenCalled();
        expect(operationRegistry.get(appUrn)).toBeUndefined();
        expect(cancelledEvents()).toHaveLength(1);
      });

      it('is answered by the queue once the install is queued', async () => {
        // The worker has not taken it yet.
        appEventsQueue.publish.mockReturnValue(new Promise(() => {}));
        await service.installApp({ actor: TEST_ACTOR, appUrn, form: {} });

        const cancel = await service.cancelOperation({ actor: TEST_ACTOR, appUrn });

        expect(cancel.outcome).toBe('cancelled_queued');
      });

      // The app is still installed, so `install_cancelled` would tell every tab it is gone.
      it('is not held for a reinstall of an installed app, which goes ahead', async () => {
        appsRepository.getAppByUrn.mockResolvedValue({ id: 3, status: 'running', config: {} } as any);
        const startApp = vi.spyOn(service as unknown as ReinstallStart, 'dispatchStart').mockResolvedValue({ requestId: 'start-1' });
        const archCheck = held<null>();
        imageSizeService.verifyAppArchitecture.mockReturnValue(archCheck.promise);

        const install = service.installApp({ actor: TEST_ACTOR, appUrn, form: {} });
        await settle();
        const cancel = await service.cancelOperation({ actor: TEST_ACTOR, appUrn });
        archCheck.release(null);
        await install;

        expect(cancel.outcome).toBe('not_found');
        expect(startApp).toHaveBeenCalled();
        expect(appsRepository.deleteAppById).not.toHaveBeenCalled();
        expect(cancelledEvents()).toEqual([]);
      });

      /*
       * Nothing compensates here, so deleting the failed row would leave the failed attempt's files,
       * port allocations and containers with no app to remove them through.
       */
      it('leaves a failed install it was retrying as it was', async () => {
        appsRepository.getAppByUrn.mockResolvedValue({ id: 4, status: 'install_failed', config: {} } as any);
        const archCheck = held<null>();
        imageSizeService.verifyAppArchitecture.mockReturnValue(archCheck.promise);

        const install = service.installApp({ actor: TEST_ACTOR, appUrn, form: {} });
        await settle();
        const cancel = await service.cancelOperation({ actor: TEST_ACTOR, appUrn });
        archCheck.release(null);
        await install;

        expect(cancel.outcome).toBe('cancelling');
        expect(appsRepository.deleteAppById).not.toHaveBeenCalled();
        expect(appsRepository.updateAppById).not.toHaveBeenCalled();
        expect(appEventsQueue.publish).not.toHaveBeenCalled();
        expect(cancelledEvents()).toEqual([['app', expect.objectContaining({ event: 'install_cancelled', appUrn, appStatus: 'install_failed' })]]);
      });

      it('puts a retried install back to failed when the cancel lands while its row is rewritten', async () => {
        appsRepository.getAppByUrn.mockResolvedValue({ id: 4, status: 'install_failed', port: 8080, exposedLocal: true, config: {} } as any);
        const rewrite = held<unknown>();
        appsRepository.updateAppById.mockReturnValueOnce(rewrite.promise as any).mockResolvedValue(undefined as any);

        const install = service.installApp({ actor: TEST_ACTOR, appUrn, form: {} });
        await settle();
        const cancel = await service.cancelOperation({ actor: TEST_ACTOR, appUrn });
        rewrite.release(undefined);
        await install;

        expect(cancel.outcome).toBe('cancelling');
        expect(appsRepository.updateAppById).toHaveBeenNthCalledWith(1, 4, expect.objectContaining({ status: 'installing' }));
        expect(appsRepository.updateAppById).toHaveBeenLastCalledWith(4, { status: 'install_failed' });
        expect(appsRepository.deleteAppById).not.toHaveBeenCalled();
        expect(appEventsQueue.publish).not.toHaveBeenCalled();
        expect(operationRegistry.get(appUrn)).toBeUndefined();
        expect(cancelledEvents()).toEqual([['app', expect.objectContaining({ event: 'install_cancelled', appUrn, appStatus: 'install_failed' })]]);
      });
    });

    /*
     * An install sent while the app's install or uninstall was still running was taken as a
     * reinstall: the row was patched and a Start queued. The Start replaced the running operation in
     * the registry, so a second install restarted the new app right after it installed, and an
     * uninstall never finished and left a row that "started" with no containers.
     */
    // The worker ends an install itself, so the publisher skipped its own last step and an app's intents were
    // never registered (CI-Hub#2376). Both halves run here, as in the Hub.
    describe('the intents an installed app declares', () => {
      const installedInfo = { ...baseAppInfo, agents: { intents: [{ name: 'notes.create' }] } };
      const execute = vi.fn();
      let registerAppIntents: ReturnType<typeof vi.fn>;

      beforeEach(() => {
        registerAppIntents = vi.fn().mockResolvedValue(undefined);
        (service as any).appIntentSyncService = { registerAppIntents };
        appFilesManager.getInstalledAppInfo.mockResolvedValue(installedInfo as any);
        commandFactory.createCommand.mockReturnValue({ execute } as any);
        execute.mockResolvedValue({ success: true, message: 'installed' });
        appEventsQueue.publish.mockImplementation(
          (message) => new Promise((resolve) => void service.invokeCommand(message as any, async (result) => resolve(result as any))),
        );
      });

      it('are registered once its install went through', async () => {
        await service.installApp({ actor: TEST_ACTOR, appUrn, form: {} });

        await vi.waitFor(() => expect(registerAppIntents).toHaveBeenCalledExactlyOnceWith(appUrn, installedInfo));
        expect(execute).toHaveBeenCalledOnce();
      });

      it('are registered for an install that resumed after a Hub restart', async () => {
        appsRepository.getAppByUrn.mockResolvedValue({ id: 1, status: 'installing' } as any);

        await service.invokeCommand(
          { appUrn, command: 'install', requestId: '00000000-0000-4000-8000-000000000030', form: {} } as any,
          vi.fn().mockResolvedValue(undefined),
        );

        await vi.waitFor(() => expect(registerAppIntents).toHaveBeenCalledExactlyOnceWith(appUrn, installedInfo));
      });

      it('are not registered when its install failed', async () => {
        execute.mockResolvedValue({ success: false, message: 'no such image' });

        await service.installApp({ actor: TEST_ACTOR, appUrn, form: {} });
        await vi.waitFor(() => expect(operationRegistry.get(appUrn)).toBeUndefined());

        expect(registerAppIntents).not.toHaveBeenCalled();
      });
    });

    describe('while the same app is still installing or uninstalling', () => {
      const held = <T>() => {
        let release!: (value: T) => void;
        const promise = new Promise<T>((resolve) => {
          release = resolve;
        });
        return { promise, release };
      };
      const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
      const refusal = (promise: Promise<unknown>) =>
        promise.then(
          () => null,
          (error: unknown) => error as TranslatableError,
        );

      it('refuses with 409 while the uninstall is still finishing, and leaves the uninstall to finish', async () => {
        appStoreService.getAppStoreBySlug.mockResolvedValue({ slug: 'ci-marketplace', url: 'http://portal/api', type: 'ci_cloud_api' } as any);
        appsRepository.getAppByUrn.mockResolvedValue({ id: 5, status: 'uninstalling', config: {} } as any);
        operationRegistry.register(appUrn, { requestId: 'uninstall-1', command: 'uninstall', tier: 'non_cancellable' });
        const startApp = vi.spyOn(service as unknown as ReinstallStart, 'dispatchStart');

        const error = await refusal(service.installApp({ actor: TEST_ACTOR, appUrn, form: {} }));

        expect(error).toBeInstanceOf(TranslatableError);
        expect(error?.message).toBe('APP_ERROR_UNINSTALL_IN_PROGRESS');
        expect(error?.getStatus()).toBe(409);
        expect(error?.getResponse()).toEqual({ message: 'APP_ERROR_UNINSTALL_IN_PROGRESS', intlParams: { id: 'testapp' } });
        expect(reposHelpers.downloadAppFiles).not.toHaveBeenCalled();
        expect(startApp).not.toHaveBeenCalled();
        expect(appsRepository.updateAppById).not.toHaveBeenCalled();
        expect(appEventsQueue.publish).not.toHaveBeenCalled();
        // The uninstall still owns its outcome, so its completion deletes the row.
        expect(operationRegistry.ownsOutcome(appUrn, 'uninstall-1')).toBe(true);
        // The next install, once the uninstall is done, is not held up by this one.
        expect(operationRegistry.beginInstallCall(appUrn)).toBe(true);
      });

      it('refuses an uninstall that began while the Portal bundle downloaded', async () => {
        appStoreService.getAppStoreBySlug.mockResolvedValue({ slug: 'ci-marketplace', url: 'http://portal/api', type: 'ci_cloud_api' } as any);
        appsRepository.getAppByUrn
          .mockResolvedValueOnce({ id: 5, status: 'running', config: {} } as any)
          .mockResolvedValue({ id: 5, status: 'uninstalling', config: {} } as any);
        reposHelpers.downloadAppFiles.mockResolvedValue({ success: true, files: {} } as any);
        const startApp = vi.spyOn(service as unknown as ReinstallStart, 'dispatchStart');

        const error = await refusal(service.installApp({ actor: TEST_ACTOR, appUrn, form: {} }));

        expect(error?.message).toBe('APP_ERROR_UNINSTALL_IN_PROGRESS');
        expect(reposHelpers.downloadAppFiles).toHaveBeenCalled();
        expect(startApp).not.toHaveBeenCalled();
        expect(appsRepository.updateAppById).not.toHaveBeenCalled();
      });

      it('refuses a reinstall when the uninstall began during the image check', async () => {
        const archCheck = held<null>();
        imageSizeService.verifyAppArchitecture.mockReturnValue(archCheck.promise);
        appsRepository.getAppByUrn.mockResolvedValue({ id: 5, status: 'running', port: 8080, exposedLocal: true, config: {} } as any);
        const startApp = vi.spyOn(service as unknown as ReinstallStart, 'dispatchStart');

        const install = refusal(service.installApp({ actor: TEST_ACTOR, appUrn, form: {} }));
        await settle();
        appsRepository.getAppByUrn.mockResolvedValue({ id: 5, status: 'uninstalling', config: {} } as any);
        archCheck.release(null);
        const error = await install;

        expect(imageSizeService.verifyAppArchitecture).toHaveBeenCalled();
        expect(error?.message).toBe('APP_ERROR_UNINSTALL_IN_PROGRESS');
        expect(startApp).not.toHaveBeenCalled();
        expect(appsRepository.updateAppById).not.toHaveBeenCalled();
      });

      it('refuses a second install once the first has written its row', async () => {
        appsRepository.getAppByUrn.mockResolvedValue({ id: 6, status: 'installing', config: {} } as any);
        operationRegistry.register(appUrn, { requestId: 'install-1', command: 'install', tier: 'safe' });
        const startApp = vi.spyOn(service as unknown as ReinstallStart, 'dispatchStart');

        const error = await refusal(service.installApp({ actor: TEST_ACTOR, appUrn, form: {} }));

        expect(error?.message).toBe('APP_ERROR_INSTALL_IN_PROGRESS');
        expect(error?.getStatus()).toBe(409);
        expect(startApp).not.toHaveBeenCalled();
        expect(appsRepository.updateAppById).not.toHaveBeenCalled();
        expect(operationRegistry.ownsOutcome(appUrn, 'install-1')).toBe(true);
      });

      it('refuses a second install sent while the first is still in its checks, and the first goes on', async () => {
        const archCheck = held<null>();
        imageSizeService.verifyAppArchitecture.mockReturnValue(archCheck.promise);
        const startApp = vi.spyOn(service as unknown as ReinstallStart, 'dispatchStart');

        const first = service.installApp({ actor: TEST_ACTOR, appUrn, form: {} });
        await settle();
        const error = await refusal(service.installApp({ actor: TEST_ACTOR, appUrn, form: {} }));
        archCheck.release(null);
        await first;

        expect(error?.message).toBe('APP_ERROR_INSTALL_IN_PROGRESS');
        expect(appsRepository.createApp).toHaveBeenCalledTimes(1);
        expect(appEventsQueue.publish).toHaveBeenCalledTimes(1);
        expect(appEventsQueue.publish).toHaveBeenCalledWith(expect.objectContaining({ command: 'install', appUrn }));
        expect(startApp).not.toHaveBeenCalled();
      });

      it('takes the next install once the first has left its checks', async () => {
        await service.installApp({ actor: TEST_ACTOR, appUrn, form: {} });

        expect(operationRegistry.beginInstallCall(appUrn)).toBe(true);
      });

      // A reinstall leaves its cancel window early, and its row says `running` until the Start.
      it('refuses a second reinstall sent while the first is still in its checks', async () => {
        const archCheck = held<null>();
        imageSizeService.verifyAppArchitecture.mockReturnValue(archCheck.promise);
        appsRepository.getAppByUrn.mockResolvedValue({ id: 5, status: 'running', port: 8080, exposedLocal: true, config: {} } as any);
        const startApp = vi.spyOn(service as unknown as ReinstallStart, 'dispatchStart').mockResolvedValue({ requestId: 'start-1' });

        const first = service.installApp({ actor: TEST_ACTOR, appUrn, form: {} });
        await settle();
        const error = await refusal(service.installApp({ actor: TEST_ACTOR, appUrn, form: {} }));
        archCheck.release(null);
        await first;

        expect(error?.message).toBe('APP_ERROR_INSTALL_IN_PROGRESS');
        expect(appsRepository.updateAppById).toHaveBeenCalledTimes(1);
        expect(startApp).toHaveBeenCalledTimes(1);
      });

      it('refuses a retry of a failed install when the uninstall began during the image check', async () => {
        const archCheck = held<null>();
        imageSizeService.verifyAppArchitecture.mockReturnValue(archCheck.promise);
        appsRepository.getAppByUrn.mockResolvedValue({ id: 5, status: 'install_failed', port: 8080, exposedLocal: true, config: {} } as any);
        operationRegistry.register(appUrn, { requestId: 'uninstall-1', command: 'uninstall', tier: 'non_cancellable' });

        const install = refusal(service.installApp({ actor: TEST_ACTOR, appUrn, form: {} }));
        await settle();
        appsRepository.getAppByUrn.mockResolvedValue({ id: 5, status: 'uninstalling', config: {} } as any);
        archCheck.release(null);
        const error = await install;

        expect(error?.message).toBe('APP_ERROR_UNINSTALL_IN_PROGRESS');
        expect(appsRepository.updateAppById).not.toHaveBeenCalled();
        expect(appEventsQueue.publish).not.toHaveBeenCalled();
        expect(operationRegistry.ownsOutcome(appUrn, 'uninstall-1')).toBe(true);
      });

      it('refuses a reinstall whose row an uninstall removed during the image check', async () => {
        const archCheck = held<null>();
        imageSizeService.verifyAppArchitecture.mockReturnValue(archCheck.promise);
        appsRepository.getAppByUrn.mockResolvedValue({ id: 5, status: 'running', port: 8080, exposedLocal: true, config: {} } as any);
        const startApp = vi.spyOn(service as unknown as ReinstallStart, 'dispatchStart');

        const install = refusal(service.installApp({ actor: TEST_ACTOR, appUrn, form: {} }));
        await settle();
        appsRepository.getAppByUrn.mockResolvedValue(null as any);
        archCheck.release(null);
        const error = await install;

        expect(error?.message).toBe('APP_ERROR_UNINSTALL_IN_PROGRESS');
        expect(appsRepository.updateAppById).not.toHaveBeenCalled();
        expect(startApp).not.toHaveBeenCalled();
      });

      // The release reaches CI-Cloud and clears the binding, so it must follow every refusal.
      it('does not release a custom domain for a reinstall it then refuses', async () => {
        const archCheck = held<null>();
        imageSizeService.verifyAppArchitecture.mockReturnValue(archCheck.promise);
        appsRepository.getAppByUrn.mockResolvedValue({ id: 5, status: 'stopped', config: { port: 8080 }, customDomain: 'comfy.acme.com' } as any);
        const release = vi.spyOn(exposureSyncService, 'releaseCustomDomain').mockResolvedValue({ ok: true });

        const install = refusal(
          service.installApp({
            actor: TEST_ACTOR,
            appUrn,
            form: {
              port: 8080,
              exposureMode: 'cloudflare',
              exposedLocal: true,
              openPort: false,
              customDomain: '',
              customDomainExpected: 'comfy.acme.com',
            },
          } as any),
        );
        await settle();
        appsRepository.getAppByUrn.mockResolvedValue({ id: 5, status: 'uninstalling', config: {}, customDomain: 'comfy.acme.com' } as any);
        archCheck.release(null);
        const error = await install;

        expect(error?.message).toBe('APP_ERROR_UNINSTALL_IN_PROGRESS');
        expect(release).not.toHaveBeenCalled();
      });

      it.each(['running', 'stopped', 'install_failed'] as const)('still takes an install of an app that is %s', async (status) => {
        appsRepository.getAppByUrn.mockResolvedValue({ id: 7, status, port: 8080, exposedLocal: true, config: {} } as any);
        vi.spyOn(service as unknown as ReinstallStart, 'dispatchStart').mockResolvedValue({ requestId: 'start-1' });

        await expect(service.installApp({ actor: TEST_ACTOR, appUrn, form: {} })).resolves.toBeDefined();
      });
    });

    // #2101: the install's own busy states, by what is under way rather than by the row alone.
    describe('while another operation runs on the app', () => {
      const refusal = (promise: Promise<unknown>) =>
        promise.then(
          () => null,
          (error: unknown) => error as TranslatableError,
        );

      it.each([
        { command: 'update', status: 'updating', message: 'APP_ERROR_UPDATE_IN_PROGRESS' },
        { command: 'restore', status: 'restoring', message: 'APP_ERROR_RESTORE_IN_PROGRESS' },
        { command: 'backup', status: 'backing_up', message: 'APP_ERROR_BACKUP_IN_PROGRESS' },
        { command: 'reset', status: 'resetting', message: 'APP_ERROR_RESET_IN_PROGRESS' },
        { command: 'start', status: 'starting', message: 'APP_ERROR_START_IN_PROGRESS' },
        { command: 'stop', status: 'stopping', message: 'APP_ERROR_STOP_IN_PROGRESS' },
        { command: 'restart', status: 'restarting', message: 'APP_ERROR_RESTART_IN_PROGRESS' },
      ] as const)('refuses an install while the app is $status, instead of taking it as a reinstall', async ({ command, status, message }) => {
        appsRepository.getAppByUrn.mockResolvedValue({ id: 8, status, port: 8080, exposedLocal: true, config: {} } as any);
        operationRegistry.register(appUrn, { requestId: 'in-flight', command, tier: 'safe' });
        const dispatchStart = vi.spyOn(service as unknown as ReinstallStart, 'dispatchStart');

        const error = await refusal(service.installApp({ actor: TEST_ACTOR, appUrn, form: {} }));

        expect(error?.getStatus()).toBe(409);
        expect(error?.message).toBe(message);
        expect(dispatchStart).not.toHaveBeenCalled();
        expect(appsRepository.updateAppById).not.toHaveBeenCalled();
        expect(operationRegistry.ownsOutcome(appUrn, 'in-flight')).toBe(true);
      });

      // Its worker died, or the Hub restarted before it finished: nothing is installing it any more.
      it('retries an install whose row says installing when no install is under way', async () => {
        appsRepository.getAppByUrn.mockResolvedValue({ id: 9, status: 'installing', port: 8080, exposedLocal: true, config: {} } as any);
        const dispatchStart = vi.spyOn(service as unknown as ReinstallStart, 'dispatchStart');

        await service.installApp({ actor: TEST_ACTOR, appUrn, form: {} });

        expect(dispatchStart).not.toHaveBeenCalled();
        expect(appsRepository.createApp).not.toHaveBeenCalled();
        expect(appsRepository.updateAppById).toHaveBeenCalledWith(9, expect.objectContaining({ status: 'installing' }));
        expect(appEventsQueue.publish).toHaveBeenCalledWith(expect.objectContaining({ command: 'install', appUrn }));
      });

      // Queued behind other installs, it is still the worker's to run once the stale window has passed.
      it('refuses an install on a row left installing while that install is still queued or running', async () => {
        appsRepository.getAppByUrn.mockResolvedValue({ id: 9, status: 'installing', port: 8080, exposedLocal: true, config: {} } as any);
        operationRegistry.register(appUrn, { requestId: 'install-1', command: 'install', tier: 'safe' });
        const entry = operationRegistry.get(appUrn);
        if (entry) {
          entry.createdAt = Date.now() - 46 * 60 * 1000;
        }

        const error = await refusal(service.installApp({ actor: TEST_ACTOR, appUrn, form: {} }));

        expect(error?.message).toBe('APP_ERROR_INSTALL_IN_PROGRESS');
        expect(appEventsQueue.publish).not.toHaveBeenCalled();
        expect(operationRegistry.get(appUrn)?.requestId).toBe('install-1');
      });

      it('refuses an install on a row left installing while the install pipeline runs it', async () => {
        appsRepository.getAppByUrn.mockResolvedValue({ id: 9, status: 'installing', port: 8080, exposedLocal: true, config: {} } as any);
        installPipelineTracker.setActive(appUrn);

        const error = await refusal(service.installApp({ actor: TEST_ACTOR, appUrn, form: {} }));

        expect(error?.message).toBe('APP_ERROR_INSTALL_IN_PROGRESS');
        expect(appEventsQueue.publish).not.toHaveBeenCalled();
        installPipelineTracker.setActive(null);
      });

      it('puts a row left installing back to failed when its retry is cancelled before anything is written', async () => {
        appsRepository.getAppByUrn.mockResolvedValue({ id: 9, status: 'installing', port: 8080, exposedLocal: true, config: {} } as any);
        appsRepository.updateAppById.mockResolvedValue({} as any);
        appStoreService.getAppStoreBySlug.mockResolvedValue({ slug: 'ci-marketplace', url: 'http://portal/api', type: 'ci_cloud_api' } as any);
        let finishDownload!: (result: unknown) => void;
        reposHelpers.downloadAppFiles.mockReturnValue(new Promise((resolve) => (finishDownload = resolve)) as any);

        const install = service.installApp({ actor: TEST_ACTOR, appUrn, form: {} });
        await vi.waitFor(() => expect(reposHelpers.downloadAppFiles).toHaveBeenCalled());
        await service.cancelOperation({ actor: TEST_ACTOR, appUrn });
        finishDownload({ success: true, files: {} });
        await install;

        expect(appsRepository.updateAppById).toHaveBeenCalledWith(9, { status: 'install_failed' });
        expect(sseService.emit).toHaveBeenCalledWith('app', expect.objectContaining({ event: 'install_cancelled', appStatus: 'install_failed' }));
        expect(appEventsQueue.publish).not.toHaveBeenCalled();
      });

      it('still refuses an install on a row left uninstalling, with no uninstall under way', async () => {
        appsRepository.getAppByUrn.mockResolvedValue({ id: 10, status: 'uninstalling', config: {} } as any);

        const error = await refusal(service.installApp({ actor: TEST_ACTOR, appUrn, form: {} }));

        expect(error?.message).toBe('APP_ERROR_UNINSTALL_IN_PROGRESS');
        expect(appEventsQueue.publish).not.toHaveBeenCalled();
      });

      // An MCP caller reaches the service without the HTTP route's check. Told the app was busy, a
      // caller without the grant learned what the app was doing.
      it('refuses a caller without the install grant for that, before it says the app is busy', async () => {
        const otherAppsKey: LifecycleActor = {
          kind: 'mcp',
          ownerAppUrn: 'ci-hermes:ci-marketplace' as AppUrn,
          createdByUserId: null,
          capability: 'write',
        };
        operationRegistry.beginInstallCall(appUrn);
        operationRegistry.register(appUrn, { requestId: 'uninstall-1', command: 'uninstall', tier: 'non_cancellable' });

        const error = await refusal(service.installApp({ actor: otherAppsKey, appUrn, form: {} }));

        expect(error?.getStatus()).toBe(403);
        expect(error?.message).toBe('APP_ACTION_GRANT_DENIED');
      });

      it('takes an install from a caller with the grant once the app is free again', async () => {
        operationRegistry.register(appUrn, { requestId: 'uninstall-1', command: 'uninstall', tier: 'non_cancellable' });
        expect((await refusal(service.installApp({ actor: TEST_ACTOR, appUrn, form: {} })))?.message).toBe('APP_ERROR_UNINSTALL_IN_PROGRESS');

        operationRegistry.claimCompletion(appUrn, 'uninstall-1');

        await expect(service.installApp({ actor: TEST_ACTOR, appUrn, form: {} })).resolves.toBeDefined();
      });

      // Other open pages read the app again when its install begins and ends its checks.
      it('tells every page when an install begins and ends its checks', async () => {
        // Queued, and the worker has not taken it yet.
        appEventsQueue.publish.mockReturnValue(new Promise(() => {}));
        await service.installApp({ actor: TEST_ACTOR, appUrn, form: {} });

        const changes = sseService.emit.mock.calls.filter(([, data]) => (data as { event?: string }).event === 'operation_change');
        // The second names the install the Hub has now queued.
        expect(changes).toEqual([
          ['app', { event: 'operation_change', appUrn, operation: 'install' }],
          ['app', { event: 'operation_change', appUrn, operation: 'install' }],
        ]);
      });

      it('tells every page that nothing is under way when the install gave up', async () => {
        appsRepository.getAppByUrn.mockResolvedValue({ id: 10, status: 'uninstalling', config: {} } as any);

        await expect(service.installApp({ actor: TEST_ACTOR, appUrn, form: {} })).rejects.toThrow('APP_ERROR_UNINSTALL_IN_PROGRESS');

        const changes = sseService.emit.mock.calls.filter(([, data]) => (data as { event?: string }).event === 'operation_change');
        expect(changes.at(-1)).toEqual(['app', { event: 'operation_change', appUrn, operation: null }]);
      });
    });

    // #2102: the checks an install runs before it registers, and how long each took.
    describe('the checks before an install registers', () => {
      const held = <T>() => {
        let release!: (value: T) => void;
        const promise = new Promise<T>((resolve) => {
          release = resolve;
        });
        return { promise, release };
      };
      const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

      beforeEach(() => {
        appStoreService.getAppStoreBySlug.mockResolvedValue({ slug: 'ci-marketplace', url: 'http://portal/api', type: 'ci_cloud_api' } as any);
        imageSizeService.listAppImages.mockResolvedValue(['testapp/web:1.0']);
        reposHelpers.downloadAppFiles.mockResolvedValue({ success: true, files: {} } as any);
      });

      it('checks the images while the bundle downloads, not after it', async () => {
        const download = held<unknown>();
        reposHelpers.downloadAppFiles.mockReturnValue(download.promise as any);
        imageSizeService.verifyAppArchitecture.mockResolvedValue({ ok: true });

        const install = service.installApp({ actor: TEST_ACTOR, appUrn, form: {} });
        await settle();

        // On the images read before the download, not on a second read of the compose it rewrites.
        expect(imageSizeService.verifyAppArchitecture).toHaveBeenCalledWith(appUrn, 'amd64', ['testapp/web:1.0']);
        download.release({ success: true, files: {} });
        await install;

        expect(imageSizeService.verifyAppArchitecture).toHaveBeenCalledTimes(1);
        expect(appEventsQueue.publish).toHaveBeenCalledWith(expect.objectContaining({ command: 'install', appUrn }));
      });

      it('checks the images again when the downloaded compose names other ones', async () => {
        imageSizeService.listAppImages.mockResolvedValueOnce(['testapp/web:1.0']).mockResolvedValue(['testapp/web:2.0']);
        imageSizeService.verifyAppArchitecture
          .mockResolvedValueOnce({ ok: true })
          .mockResolvedValueOnce({ ok: false, image: 'testapp/web:2.0', available: ['arm64'] });

        const install = service.installApp({ actor: TEST_ACTOR, appUrn, form: {} });

        await expect(install).rejects.toThrow('APP_ERROR_ARCHITECTURE_NOT_SUPPORTED');
        expect(imageSizeService.verifyAppArchitecture).toHaveBeenCalledTimes(2);
        expect(appEventsQueue.publish).not.toHaveBeenCalled();
      });

      it('asks nothing of the Portal or a registry for a caller without the grant', async () => {
        const otherAppsKey: LifecycleActor = {
          kind: 'mcp',
          ownerAppUrn: 'ci-hermes:ci-marketplace' as AppUrn,
          createdByUserId: null,
          capability: 'write',
        };

        await expect(service.installApp({ actor: otherAppsKey, appUrn, form: {} })).rejects.toThrow('APP_ACTION_GRANT_DENIED');

        expect(reposHelpers.downloadAppFiles).not.toHaveBeenCalled();
        expect(imageSizeService.verifyAppArchitecture).not.toHaveBeenCalled();
      });

      it('logs how long each check took', async () => {
        imageSizeService.verifyAppArchitecture.mockResolvedValue({ ok: true });

        await service.installApp({ actor: TEST_ACTOR, appUrn, form: {} });

        // One line per install, the checks in the order they finished.
        expect(logger.info).toHaveBeenCalledWith(
          expect.stringMatching(/^\[install\] testapp:ci-marketplace took \d+ ms \(grant \d+ ms, (?=.*bundle \d+ ms)(?=.*architecture \d+ ms)/),
        );
      });
    });

    // ── production port fallback ──────────────────────────────────────────
    // `requirePortWhenExposedLocal` only bites when isProduction, which every other test in this
    // describe turns off — that is how a production-only install break went unnoticed.
    describe('production install with no port in the form', () => {
      const productionConfig = {
        isProduction: true,
        architecture: 'amd64',
        version: '1.0.0',
        userSettings: { localDomain: 'lan', guestDashboard: false },
      } as any;

      beforeEach(() => {
        configService.getConfig.mockReturnValue(productionConfig);
      });

      it('falls back to the manifest port instead of rejecting the install (the onboarding wizard sends no port)', async () => {
        await service.installApp({ actor: TEST_ACTOR, appUrn, form: { exposureMode: 'cloudflare', exposedLocal: true, localSubdomain: 'testapp' } });

        expect(appsRepository.createApp).toHaveBeenCalledWith(expect.objectContaining({ port: 8080 }));
      });

      it('keeps an explicit form port over the manifest port', async () => {
        await service.installApp({
          actor: TEST_ACTOR,
          appUrn,
          form: { exposureMode: 'cloudflare', exposedLocal: true, localSubdomain: 'testapp', port: 9090 },
        });

        expect(appsRepository.createApp).toHaveBeenCalledWith(expect.objectContaining({ port: 9090 }));
      });

      it('still reports the port as missing when the manifest declares none', async () => {
        marketplaceService.getAppInfoFromAppStoreOrInstalled.mockResolvedValue({ ...baseAppInfo, port: undefined } as any);

        await expect(
          service.installApp({ actor: TEST_ACTOR, appUrn, form: { exposureMode: 'cloudflare', exposedLocal: true, localSubdomain: 'testapp' } }),
        ).rejects.toThrow('APP_INSTALL_FORM_ERROR_INVALID');

        expect(appsRepository.createApp).not.toHaveBeenCalled();
      });

      it('reports valid from the shared validator used by the UI pre-check and the MCP install tool', async () => {
        const result = await service.validateAppConfig(appUrn, { exposureMode: 'cloudflare', exposedLocal: true, localSubdomain: 'testapp' });

        expect(result).toEqual({ valid: true, errors: [] });
      });

      it('does not leak the fallback into the queued form, so port allocation is unchanged', async () => {
        await service.installApp({ actor: TEST_ACTOR, appUrn, form: { exposureMode: 'cloudflare', exposedLocal: true, localSubdomain: 'testapp' } });

        // The fallback lands on validateAppConfig's own parse of the form, never on the object handed to
        // the worker. install-app-command still resolves `preferredHostPort: form.port ?? appInfo.port`,
        // so an install that already worked allocates exactly the port it allocated before.
        const published = appEventsQueue.publish.mock.calls[0]?.[0] as any;
        expect(published.form.port).toBeUndefined();
      });

      it('does not mutate the caller-supplied form', async () => {
        const form = { exposureMode: 'cloudflare' as const, exposedLocal: true, localSubdomain: 'testapp' };

        await service.validateAppConfig(appUrn, form);

        expect(form).not.toHaveProperty('port');
      });
    });

    it('MUST persist exposureMode=cloudflare when provided in form', async () => {
      await service.installApp({ actor: TEST_ACTOR, appUrn, form: { exposureMode: 'cloudflare', exposedLocal: true } });

      expect(appsRepository.createApp).toHaveBeenCalledWith(expect.objectContaining({ exposureMode: 'cloudflare' }));
    });

    it('MUST persist exposureMode=tailscale when provided in form', async () => {
      await service.installApp({ actor: TEST_ACTOR, appUrn, form: { exposureMode: 'tailscale', exposedLocal: true } });

      expect(appsRepository.createApp).toHaveBeenCalledWith(expect.objectContaining({ exposureMode: 'tailscale' }));
    });

    it('does not treat localSubdomain as a tailscale conflict key', async () => {
      appsRepository.getAppsByLocalSubdomain.mockResolvedValue([{ appName: 'taken' }] as any);
      await service.installApp({ actor: TEST_ACTOR, appUrn, form: { exposureMode: 'tailscale', exposedLocal: false, localSubdomain: 'mysvc' } });

      expect(appsRepository.getAppsByLocalSubdomain).not.toHaveBeenCalled();
    });

    it('MUST default exposureMode to local when not provided', async () => {
      await service.installApp({ actor: TEST_ACTOR, appUrn, form: {} });

      expect(appsRepository.createApp).toHaveBeenCalledWith(expect.objectContaining({ exposureMode: 'local' }));
    });

    it('MUST persist exposureMode=local explicitly when provided', async () => {
      await service.installApp({ actor: TEST_ACTOR, appUrn, form: { exposureMode: 'local' } });

      expect(appsRepository.createApp).toHaveBeenCalledWith(expect.objectContaining({ exposureMode: 'local' }));
    });

    // ── the Hub login on install ──────────────────────────────────────────
    describe('the Hub login on install', () => {
      const edgeAuthApp = { ...baseAppInfo, hub_integration: { edge_auth: { default: true } } };

      // The onboarding, API and MCP paths send no enableAuth. Such an install once had no login
      // unless its manifest asked for one.
      it.each([
        ['with a manifest asking for edge auth', edgeAuthApp],
        ['with a manifest that says nothing', baseAppInfo],
      ])('is on for an undecided install %s', async (_label, info) => {
        marketplaceService.getAppInfoFromAppStoreOrInstalled.mockResolvedValue(info as any);
        await service.installApp({ actor: TEST_ACTOR, appUrn, form: {} });
        expect(appsRepository.createApp).toHaveBeenCalledWith(expect.objectContaining({ enableAuth: true }));
      });

      it('is off when the operator turned it off, whatever the manifest asks', async () => {
        marketplaceService.getAppInfoFromAppStoreOrInstalled.mockResolvedValue(edgeAuthApp as any);
        await service.installApp({ actor: TEST_ACTOR, appUrn, form: { enableAuth: false } });
        expect(appsRepository.createApp).toHaveBeenCalledWith(expect.objectContaining({ enableAuth: false }));
      });
    });

    // `testapp-ci-marketplace` is also the id of app `testapp-ci` from a store `marketplace`.
    it('refuses an app whose id another installed app already has, before anything is written', async () => {
      appsRepository.getApps.mockResolvedValue([{ appName: 'testapp-ci', appStoreSlug: 'marketplace' }] as any);

      await expect(service.installApp({ actor: TEST_ACTOR, appUrn, form: {} })).rejects.toThrow('APP_ERROR_APP_ID_IN_USE');
      expect(appsRepository.createApp).not.toHaveBeenCalled();
    });

    it('MUST normalize local exposure to openPort=true before duplicate-port checks', async () => {
      appsRepository.getAppsByPort.mockResolvedValue([{ appName: 'taken-port' }] as any);

      await expect(service.installApp({ actor: TEST_ACTOR, appUrn, form: { exposureMode: 'local', openPort: false, port: 8080 } })).rejects.toThrow(
        'APP_ERROR_PORT_ALREADY_IN_USE',
      );
    });

    // The queue serves a form with no `openPort` on an open port, so another app's port is no more free to it.
    it('MUST reject duplicate port for a cloudflare form with no openPort', async () => {
      appsRepository.getAppsByPort.mockResolvedValue([{ appName: 'taken-port' }] as any);

      await expect(service.installApp({ actor: TEST_ACTOR, appUrn, form: { exposureMode: 'cloudflare', port: 8080 } })).rejects.toThrow(
        'APP_ERROR_PORT_ALREADY_IN_USE',
      );
    });

    it('MUST reject duplicate port for cloudflare exposedLocal when openPort is false', async () => {
      appsRepository.getAppsByPort.mockResolvedValue([{ appName: 'taken-port' }] as any);

      await expect(
        service.installApp({ actor: TEST_ACTOR, appUrn, form: { exposureMode: 'cloudflare', exposedLocal: true, openPort: false, port: 8080 } }),
      ).rejects.toThrow('APP_ERROR_PORT_ALREADY_IN_USE');
    });

    it('MUST skip duplicate-port checks when cloudflare apps do not publish a host port', async () => {
      appsRepository.getAppsByPort.mockResolvedValue([{ appName: 'taken-port' }] as any);

      await service.installApp({ actor: TEST_ACTOR, appUrn, form: { exposureMode: 'cloudflare', exposedLocal: false, openPort: false, port: 8080 } });

      expect(appsRepository.getAppsByPort).not.toHaveBeenCalled();
    });
  });

  /*
   * Update and a reinstall write the port to the row. The port manager's table has to follow. If it
   * doesn't, the busy-port move can't tell the refused port is the app's own, while another app can be handed it.
   */
  describe('keeping the port allocation on the port a person set', () => {
    const appUrn = 'port-test:_user' as AppUrn;
    const storeUrn = 'testapp:ci-marketplace' as AppUrn;
    const row = {
      id: 1,
      appName: 'port-test',
      appStoreSlug: '_user',
      status: 'stopped',
      port: 10000,
      config: { port: 10000, exposureMode: 'local', openPort: true },
    };
    let portManager: MockProxy<PortManagerService>;

    beforeEach(() => {
      portManager = mock<PortManagerService>();
      portManager.setMainPort.mockResolvedValue(true);
      portManager.getPortHolder.mockResolvedValue(undefined);
      const moduleRef = (service as unknown as { moduleRef: { get: ReturnType<typeof vi.fn> } }).moduleRef;
      moduleRef.get.mockImplementation((token: unknown) => (token === PortManagerService ? portManager : undefined));
      appsRepository.getAppByUrn.mockResolvedValue(row as any);
      appsRepository.getAppsByPort.mockResolvedValue([]);
      appsRepository.getAppsByLocalSubdomain.mockResolvedValue([]);
      appsRepository.getApps.mockResolvedValue([]);
      appsRepository.updateAppById.mockResolvedValue(row as any);
      appFilesManager.getInstalledAppInfo.mockResolvedValue({ id: 'port-test', urn: appUrn, port: 80, exposable: true } as any);
      appEventsQueue.publish.mockResolvedValue({ success: true, message: 'OK' } as any);
    });

    const save = (port: number | undefined, urn: AppUrn = appUrn) =>
      service.updateAppConfig({
        actor: TEST_ACTOR,
        appUrn: urn,
        form: { exposureMode: 'local', openPort: true, ...(port === undefined ? {} : { port }) },
      });
    const conflictOf = (promise: Promise<unknown>) =>
      promise.then(
        () => undefined,
        (error: TranslatableError) => ({
          message: error.message,
          status: error.getStatus(),
          params: (error.getResponse() as { intlParams?: unknown }).intlParams,
        }),
      );

    it('records the port an Update names, in the table as on the row', async () => {
      await save(18558);

      expect(portManager.setMainPort).toHaveBeenCalledWith(appUrn, 18558);
      expect(appsRepository.updateAppById).toHaveBeenCalledWith(1, expect.objectContaining({ port: 18558 }));
    });

    it('answers 409 and writes nothing when another app holds the port in the table only', async () => {
      // An `addPorts` port, or the port of an app not publishing it now: no row names it as published.
      portManager.getPortHolder.mockResolvedValue({ appUrn: 'holder:_user', hostPort: 10001 } as any);

      expect(await conflictOf(save(10001))).toEqual({
        message: 'APP_ERROR_PORT_ALREADY_IN_USE',
        status: 409,
        params: { port: '10001', id: 'holder' },
      });

      expect(portManager.setMainPort).not.toHaveBeenCalled();
      expect(appEventsQueue.publish).not.toHaveBeenCalled();
      expect(appsRepository.updateAppById).not.toHaveBeenCalledWith(1, expect.objectContaining({ port: 10001 }));
    });

    // A boot leaves such an app on its row's port. Every save sends that port again.
    it('still saves an app on a port it has already when another app holds that port in the table', async () => {
      portManager.getPortHolder.mockResolvedValue({ appUrn: 'holder:_user', hostPort: 10000 } as any);
      portManager.setMainPort.mockResolvedValue(false);

      await service.updateAppConfig({ actor: TEST_ACTOR, appUrn, form: { exposureMode: 'local', openPort: true, port: 10000, maxBackups: 5 } });

      expect(appsRepository.updateAppById).toHaveBeenCalledWith(1, expect.objectContaining({ port: 10000, maxBackups: 5 }));
    });

    it('still saves and logs it when the table cannot be written', async () => {
      portManager.setMainPort.mockRejectedValue(new Error('connection lost'));

      await save(18558);

      expect(appsRepository.updateAppById).toHaveBeenCalledWith(1, expect.objectContaining({ port: 18558 }));
    });

    it('answers 409 when another app publishes the port', async () => {
      appsRepository.getAppsByPort.mockResolvedValue([{ appName: 'holder' }] as any);

      expect(await conflictOf(save(10001))).toEqual({
        message: 'APP_ERROR_PORT_ALREADY_IN_USE',
        status: 409,
        params: { port: '10001', id: 'holder' },
      });
    });

    it('answers 409 for a public app whose stored form has no openPort, which is served on an open port', async () => {
      appsRepository.getAppByUrn.mockResolvedValue({
        id: 1,
        appName: 'myapp',
        appStoreSlug: 'ci-marketplace',
        status: 'stopped',
        port: 10000,
        exposureMode: 'cloudflare',
        exposedLocal: false,
        config: { exposureMode: 'cloudflare', exposedLocal: false, port: 10000 },
      } as any);
      appsRepository.getAppsByPort.mockResolvedValue([{ appName: 'holder' }] as any);

      expect(
        await conflictOf(
          service.updateAppConfig({ actor: TEST_ACTOR, appUrn, form: { exposureMode: 'cloudflare', exposedLocal: false, port: 10001 } }),
        ),
      ).toEqual({
        message: 'APP_ERROR_PORT_ALREADY_IN_USE',
        status: 409,
        params: { port: '10001', id: 'holder' },
      });
      expect(portManager.setMainPort).not.toHaveBeenCalled();
    });

    // An uninstall that could not give its ports back leaves an allocation under a name no app has.
    it('does not refuse a port left allocated to an app that is gone', async () => {
      portManager.getPortHolder.mockResolvedValue({ appUrn: 'gone:_user', hostPort: 18558 } as any);
      appsRepository.getAppByUrn.mockImplementation(async (urn: string) => (urn === appUrn ? row : undefined) as any);

      await save(18558);

      expect(appsRepository.updateAppById).toHaveBeenCalledWith(1, expect.objectContaining({ port: 18558 }));
    });

    // An exposed port's save leaves the table behind until the next boot, so the allocation names a port its app left.
    it('does not refuse a port the holding app has left', async () => {
      portManager.getPortHolder.mockResolvedValue({ appUrn: 'exposed:_user', hostPort: 18558, label: 'main' } as any);
      appsRepository.getAppByUrn.mockImplementation(async (urn: string) => (urn === appUrn ? row : { appName: 'exposed', port: 9500 }) as any);

      await save(18558);

      expect(appsRepository.updateAppById).toHaveBeenCalledWith(1, expect.objectContaining({ port: 18558 }));
    });

    it('refuses a port the holding app still publishes as its main port', async () => {
      portManager.getPortHolder.mockResolvedValue({ appUrn: 'holder:_user', hostPort: 18558, label: 'main' } as any);
      appsRepository.getAppByUrn.mockImplementation(async (urn: string) => (urn === appUrn ? row : { appName: 'holder', port: 18558 }) as any);

      expect(await conflictOf(save(18558))).toMatchObject({ status: 409, params: { port: '18558', id: 'holder' } });
    });

    // A mapping's port is not the row's, so the row saying another port doesn't free it.
    it('refuses a port the holding app has as a mapping', async () => {
      portManager.getPortHolder.mockResolvedValue({ appUrn: 'holder:_user', hostPort: 18558, label: 'web-8443' } as any);
      appsRepository.getAppByUrn.mockImplementation(async (urn: string) => (urn === appUrn ? row : { appName: 'holder', port: 10005 }) as any);

      expect(await conflictOf(save(18558))).toMatchObject({ status: 409, params: { port: '18558', id: 'holder' } });
    });

    it('does not count the port the app holds itself as taken', async () => {
      portManager.getPortHolder.mockResolvedValue({ appUrn, hostPort: 18558 } as any);

      await save(18558);

      expect(appsRepository.updateAppById).toHaveBeenCalledWith(1, expect.objectContaining({ port: 18558 }));
    });

    it('still saves and logs it when another app takes the port just after the check', async () => {
      portManager.setMainPort.mockResolvedValue(false);

      await save(18558);

      expect(appsRepository.updateAppById).toHaveBeenCalledWith(1, expect.objectContaining({ port: 18558 }));
      expect(warnings().some((line) => line.includes('18558'))).toBe(true);
    });

    it('leaves the table alone when the save could not be published', async () => {
      appEventsQueue.publish.mockResolvedValue({ success: false, message: 'queue down' } as any);

      await expect(save(18558)).rejects.toThrow('APP_ERROR_APP_FAILED_TO_UPDATE');

      expect(portManager.setMainPort).not.toHaveBeenCalled();
    });

    // The app moved to 10001 because another program holds 8080, so the listing's port is the one it left.
    it('keeps a store app on the port it moved to when a save names none', async () => {
      appsRepository.getAppByUrn.mockResolvedValue({
        ...row,
        appName: 'testapp',
        appStoreSlug: 'ci-marketplace',
        port: 10001,
        config: { port: 10001 },
      } as any);
      appFilesManager.getInstalledAppInfo.mockResolvedValue({ id: 'testapp', urn: storeUrn, port: 8080, exposable: true } as any);

      await save(undefined, storeUrn);

      expect(appsRepository.updateAppById).toHaveBeenCalledWith(
        1,
        expect.objectContaining({ port: 10001, config: expect.objectContaining({ port: 10001 }) }),
      );
      expect(portManager.setMainPort).toHaveBeenCalledWith(storeUrn, 10001);
    });

    it('still lets a save move a store app back to the listing by naming its port', async () => {
      appsRepository.getAppByUrn.mockResolvedValue({
        ...row,
        appName: 'testapp',
        appStoreSlug: 'ci-marketplace',
        port: 10001,
        config: { port: 10001 },
      } as any);
      appFilesManager.getInstalledAppInfo.mockResolvedValue({ id: 'testapp', urn: storeUrn, port: 8080, exposable: true } as any);

      await save(8080, storeUrn);

      expect(appsRepository.updateAppById).toHaveBeenCalledWith(1, expect.objectContaining({ port: 8080 }));
    });

    it('records the port a reinstall form names', async () => {
      appsRepository.getAppByUrn.mockResolvedValue({ ...row, appName: 'testapp', appStoreSlug: 'ci-marketplace' } as any);
      marketplaceService.getAppInfoFromAppStoreOrInstalled.mockResolvedValue({ id: 'testapp', urn: storeUrn, port: 8080, exposable: true } as any);
      vi.spyOn(service, 'validateAppConfig').mockResolvedValue({ valid: true, errors: [] });

      await service.installApp({ actor: TEST_ACTOR, appUrn: storeUrn, form: { exposureMode: 'local', openPort: true, port: 18558 } });

      expect(portManager.setMainPort).toHaveBeenCalledWith(storeUrn, 18558);
      expect(appsRepository.updateAppById).toHaveBeenCalledWith(1, expect.objectContaining({ port: 18558 }));
    });

    it('refuses a reinstall onto a port another app holds in the table, before anything is written', async () => {
      appsRepository.getAppByUrn.mockResolvedValue({ ...row, appName: 'testapp', appStoreSlug: 'ci-marketplace' } as any);
      marketplaceService.getAppInfoFromAppStoreOrInstalled.mockResolvedValue({ id: 'testapp', urn: storeUrn, port: 8080, exposable: true } as any);
      vi.spyOn(service, 'validateAppConfig').mockResolvedValue({ valid: true, errors: [] });
      portManager.getPortHolder.mockResolvedValue({ appUrn: 'holder:_user', hostPort: 10001 } as any);

      const refusal = await conflictOf(
        service.installApp({ actor: TEST_ACTOR, appUrn: storeUrn, form: { exposureMode: 'local', openPort: true, port: 10001 } }),
      );

      expect(refusal).toMatchObject({ message: 'APP_ERROR_PORT_ALREADY_IN_USE', status: 409 });
      expect(portManager.setMainPort).not.toHaveBeenCalled();
      expect(appsRepository.updateAppById).not.toHaveBeenCalled();
    });

    // Drizzle's message holds the query. The driver's code is on `cause`.
    it('takes over the row a racing install wrote, though Drizzle wrapped the unique violation', async () => {
      const raced = { ...row, id: 7, appName: 'testapp', appStoreSlug: 'ci-marketplace', status: 'install_failed' };
      appsRepository.getAppByUrn.mockResolvedValue(undefined as any);
      marketplaceService.getAppInfoFromAppStoreOrInstalled.mockResolvedValue({ id: 'testapp', urn: storeUrn, port: 8080, exposable: true } as any);
      vi.spyOn(service, 'validateAppConfig').mockResolvedValue({ valid: true, errors: [] });
      appsRepository.createApp.mockImplementation(async () => {
        appsRepository.getAppByUrn.mockResolvedValue(raced as any);
        throw Object.assign(new Error('Failed query: insert into "app"'), { cause: { code: '23505' } });
      });

      await service.installApp({ actor: TEST_ACTOR, appUrn: storeUrn, form: { exposureMode: 'local', openPort: true, port: 18558 } });

      expect(appsRepository.updateAppById).toHaveBeenCalledWith(7, expect.objectContaining({ status: 'installing', port: 18558 }));
    });

    it('keeps the guest dashboard choice of an installed app a racing install turns out to reinstall (#2621)', async () => {
      const raced = {
        ...row,
        id: 7,
        appName: 'testapp',
        appStoreSlug: 'ci-marketplace',
        status: 'running',
        isVisibleOnGuestDashboard: true,
        config: { port: 8080, isVisibleOnGuestDashboard: true },
      };
      appsRepository.getAppByUrn.mockResolvedValue(undefined as any);
      marketplaceService.getAppInfoFromAppStoreOrInstalled.mockResolvedValue({ id: 'testapp', urn: storeUrn, port: 8080, exposable: true } as any);
      vi.spyOn(service, 'validateAppConfig').mockResolvedValue({ valid: true, errors: [] });
      appsRepository.createApp.mockImplementation(async () => {
        appsRepository.getAppByUrn.mockResolvedValue(raced as any);
        throw Object.assign(new Error('Failed query: insert into "app"'), { cause: { code: '23505' } });
      });

      await service.installApp({ actor: TEST_ACTOR, appUrn: storeUrn, form: { exposureMode: 'local', openPort: true, port: 8080 } });

      expect(appsRepository.updateAppById).toHaveBeenCalledWith(
        7,
        expect.objectContaining({ isVisibleOnGuestDashboard: true, config: expect.objectContaining({ isVisibleOnGuestDashboard: true }) }),
      );
    });

    it('leaves a first install to the allocator, which takes a free port when this one is held', async () => {
      appsRepository.getAppByUrn.mockResolvedValue(undefined as any);
      marketplaceService.getAppInfoFromAppStoreOrInstalled.mockResolvedValue({ id: 'testapp', urn: storeUrn, port: 8080, exposable: true } as any);
      vi.spyOn(service, 'validateAppConfig').mockResolvedValue({ valid: true, errors: [] });
      appsRepository.createApp.mockResolvedValue({ id: 2, status: 'installing', port: 10001, exposedLocal: false } as any);
      portManager.getPortHolder.mockResolvedValue({ appUrn: 'holder:_user', hostPort: 10001 } as any);

      await service.installApp({ actor: TEST_ACTOR, appUrn: storeUrn, form: { exposureMode: 'local', openPort: true, port: 10001 } });

      expect(appsRepository.createApp).toHaveBeenCalled();
      expect(portManager.setMainPort).not.toHaveBeenCalled();
    });
  });

  /*
   * Every call that acts on ONE app decides from its actor too, not only install and update-config:
   * the MCP start/stop/restart/uninstall/reset/update and cancel tools, and the admin runner behind
   * them, reached these with no grant check at all (CI-Hub#1397).
   */
  describe('the actor gate on single-app calls', () => {
    const appUrn = 'immich:ci-marketplace' as AppUrn;
    const installed = { id: 3, appName: 'immich', appStoreSlug: 'ci-marketplace', status: 'stopped', config: {}, exposedLocal: false };
    const whois = { has: vi.fn() };
    const OPERATOR: LifecycleActor = { kind: 'operator', userId: 7 };
    /** A managed app's key on this app, which is not its own, at the level it is provisioned with. */
    const MANAGED_NEIGHBOUR: LifecycleActor = { kind: 'mcp', ownerAppUrn: 'importer:ci-marketplace', createdByUserId: null, capability: 'write' };
    const MANAGED_NEIGHBOUR_READ: LifecycleActor = { kind: 'mcp', ownerAppUrn: 'importer:ci-marketplace', createdByUserId: null, capability: 'read' };
    const MANAGED_NEIGHBOUR_FULL: LifecycleActor = { kind: 'mcp', ownerAppUrn: 'importer:ci-marketplace', createdByUserId: null, capability: 'full' };
    // At `full`: a key acting as its creator gets that person's grants, whatever its own level.
    const CREATED_BY_7: LifecycleActor = { kind: 'mcp', ownerAppUrn: null, createdByUserId: 7, capability: 'full' };

    /**
     * Each single-app call; the verb it takes (the one its app route asserts, and the command it queues);
     * and whether it operates the app, which a managed app key may do on any app, or changes it.
     */
    const calls: Array<[string, string, 'operates' | 'changes', (actor: LifecycleActor) => Promise<unknown>]> = [
      ['startApp', 'start', 'operates', (actor) => service.startApp({ actor, appUrn })],
      ['stopApp', 'stop', 'operates', (actor) => service.stopApp({ actor, appUrn })],
      ['restartApp', 'restart', 'operates', (actor) => service.restartApp({ actor, appUrn })],
      ['uninstallApp', 'uninstall', 'changes', (actor) => service.uninstallApp({ actor, appUrn, deleteAllData: true })],
      ['resetApp', 'reset', 'changes', (actor) => service.resetApp({ actor, appUrn })],
      ['updateApp', 'update', 'changes', (actor) => service.updateApp({ actor, appUrn, performBackup: true })],
    ];

    const expectNothingTouched = () => {
      expect(appsRepository.getAppByUrn).not.toHaveBeenCalled();
      expect(appsRepository.updateAppById).not.toHaveBeenCalled();
      expect(appEventsQueue.publish).not.toHaveBeenCalled();
    };

    beforeEach(() => {
      whois.has.mockReset();
      vi.mocked((service as any).moduleRef.get).mockImplementation((token: unknown) => (token === MarketplaceWhoIsService ? whois : undefined));
      appsRepository.getAppByUrn.mockResolvedValue(installed as any);
      appEventsQueue.publish.mockResolvedValue({ success: true, message: 'OK' } as any);
    });

    describe.each(calls)('%s', (_name, action, kind, call) => {
      it(`refuses an operator without the ${action} grant, before the app is even read`, async () => {
        whois.has.mockResolvedValue(false);

        await expect(call(OPERATOR)).rejects.toThrow('APP_ACTION_GRANT_DENIED');
        expect(whois.has).toHaveBeenCalledWith(7, appUrn, action);
        expectNothingTouched();
      });

      if (kind === 'operates') {
        it("lets a managed app's key at write do it on another app, without consulting WhoIs", async () => {
          await call(MANAGED_NEIGHBOUR);

          expect(whois.has).not.toHaveBeenCalled();
          expect(appEventsQueue.publish).toHaveBeenCalledWith(expect.objectContaining({ command: action, appUrn }));
        });

        it("refuses a managed app's key at read on any app but its own", async () => {
          await expect(call(MANAGED_NEIGHBOUR_READ)).rejects.toThrow('APP_ACTION_GRANT_DENIED');
          expectNothingTouched();
        });
      } else {
        it("refuses a managed app's key below full on any app but its own", async () => {
          await expect(call(MANAGED_NEIGHBOUR)).rejects.toThrow('APP_ACTION_GRANT_DENIED');
          expect(whois.has).not.toHaveBeenCalled();
          expectNothingTouched();
        });

        it("lets a managed app's key at full do it on another app, without consulting WhoIs", async () => {
          await call(MANAGED_NEIGHBOUR_FULL);

          expect(whois.has).not.toHaveBeenCalled();
          expect(appEventsQueue.publish).toHaveBeenCalledWith(expect.objectContaining({ command: action, appUrn }));
        });
      }

      it('refuses an unmanaged key whose creator lacks the grant — the key acts as that person', async () => {
        whois.has.mockResolvedValue(false);

        await expect(call(CREATED_BY_7)).rejects.toThrow('APP_ACTION_GRANT_DENIED');
        expect(whois.has).toHaveBeenCalledWith(7, appUrn, action);
        expectNothingTouched();
      });

      it('refuses an operator when WhoIs cannot be resolved — "could not tell" is not "allowed"', async () => {
        vi.mocked((service as any).moduleRef.get).mockReturnValue(undefined);

        await expect(call(OPERATOR)).rejects.toThrow('APP_ACTION_GRANT_DENIED');
        expectNothingTouched();
      });

      it(`queues the ${action} for an operator holding the grant`, async () => {
        whois.has.mockResolvedValue(true);

        await call(OPERATOR);

        expect(whois.has).toHaveBeenCalledWith(7, appUrn, action);
        expect(appEventsQueue.publish).toHaveBeenCalledWith(expect.objectContaining({ command: action, appUrn }));
      });

      it.each([
        ['a managed key on its own app', { kind: 'mcp', ownerAppUrn: appUrn, createdByUserId: null, capability: 'read' }],
        ['a grant-exempt principal', { kind: 'exempt', principal: 'cli' }],
        ['the Hub itself', { kind: 'system', reason: 'sweep' }],
      ] as Array<[string, LifecycleActor]>)('queues it for %s without consulting WhoIs', async (_label, actor) => {
        await call(actor);

        expect(whois.has).not.toHaveBeenCalled();
        expect(appEventsQueue.publish).toHaveBeenCalledWith(expect.objectContaining({ command: action, appUrn }));
      });
    });

    describe('restart and the Start entitlement policy', () => {
      const paymentRequired = () => new TranslatableError('APP_INSTALL_PORTAL_DOWNLOAD_PAYMENT_REQUIRED', {}, HttpStatus.PAYMENT_REQUIRED);
      const entitlements = { assertForStart: vi.fn() };

      beforeEach(() => {
        entitlements.assertForStart.mockReset();
        entitlements.assertForStart.mockRejectedValue(paymentRequired());
        whois.has.mockResolvedValue(true);
        vi.mocked((service as any).moduleRef.get).mockImplementation((token: unknown) =>
          token === MarketplaceWhoIsService ? whois : token === MarketplaceEntitlementService ? entitlements : undefined,
        );
      });

      it('refuses a person restarting an app Start refuses, before the status says restarting', async () => {
        // Ungated, Restart (`down` then `up --force-recreate`) brought back an app Start had refused.
        await expect(service.restartApp({ actor: OPERATOR, appUrn })).rejects.toMatchObject({ status: HttpStatus.PAYMENT_REQUIRED });

        expect(entitlements.assertForStart).toHaveBeenCalledWith(appUrn);
        // Refused in the queue instead, the restart settled the app as `stopped` while it kept running.
        expect(appsRepository.updateAppById).not.toHaveBeenCalled();
        expect(appEventsQueue.publish).not.toHaveBeenCalled();
      });

      it('refuses an MCP key the same way', async () => {
        await expect(service.restartApp({ actor: MANAGED_NEIGHBOUR, appUrn })).rejects.toMatchObject({ status: HttpStatus.PAYMENT_REQUIRED });
        expect(appEventsQueue.publish).not.toHaveBeenCalled();
      });

      it('still restarts for the Hub itself, so a credential rotation never strands an app on the key it revoked', async () => {
        await service.restartApp({ actor: { kind: 'system', reason: 'hub-access-rotate' }, appUrn });

        expect(entitlements.assertForStart).not.toHaveBeenCalled();
        expect(appEventsQueue.publish).toHaveBeenCalledWith(expect.objectContaining({ command: 'restart', appUrn }));
      });
    });

    describe('cancelOperation', () => {
      const requestId = '00000000-0000-4000-8000-000000000abc';

      beforeEach(() => {
        operationRegistry.register(appUrn, { requestId, command: 'install', tier: 'safe' });
      });

      it.each([
        ['an operator without the stop grant', OPERATOR],
        ['a key whose creator lacks the stop grant', CREATED_BY_7],
      ] as Array<[string, LifecycleActor]>)("refuses %s, and leaves somebody else's operation running", async (_label, actor) => {
        whois.has.mockResolvedValue(false);
        const abort = vi.spyOn(operationRegistry, 'abort');

        await expect(service.cancelOperation({ actor, appUrn, requestId })).rejects.toThrow('APP_ACTION_GRANT_DENIED');

        expect(abort).not.toHaveBeenCalled();
        expect(operationRegistry.get(appUrn)?.abortController.signal.aborted).toBe(false);
      });

      it("refuses a managed app's key below full, and leaves the other app's operation running: cancelling can undo an install", async () => {
        const abort = vi.spyOn(operationRegistry, 'abort');

        await expect(service.cancelOperation({ actor: MANAGED_NEIGHBOUR, appUrn, requestId })).rejects.toThrow('APP_ACTION_GRANT_DENIED');

        expect(abort).not.toHaveBeenCalled();
        expect(operationRegistry.get(appUrn)?.abortController.signal.aborted).toBe(false);
        expect(whois.has).not.toHaveBeenCalled();
      });

      it("lets a managed app's key at full cancel an operation on another app", async () => {
        const entry = operationRegistry.get(appUrn);

        await expect(service.cancelOperation({ actor: MANAGED_NEIGHBOUR_FULL, appUrn, requestId })).resolves.toMatchObject({
          outcome: 'cancelled_queued',
        });

        expect(entry?.abortController.signal.aborted).toBe(true);
        expect(whois.has).not.toHaveBeenCalled();
      });

      it('cancels for an operator holding the stop grant', async () => {
        whois.has.mockResolvedValue(true);

        await expect(service.cancelOperation({ actor: OPERATOR, appUrn, requestId })).resolves.toMatchObject({ outcome: 'cancelled_queued' });
        expect(whois.has).toHaveBeenCalledWith(7, appUrn, 'stop');
      });
    });

    /*
     * The managed-key rule at the one place that decides it: a managed app's key may do anything on its own
     * app, and on other apps as far as its capability reaches. Everyone else is still checked on the verb
     * alone, whatever their key's level.
     */
    describe('what a managed app key may do on an app that is not its own', () => {
      /** A managed app's key at `capability` (typed loosely, so a level nobody knows can be tried). */
      const keyAt = (capability: unknown, ownerAppUrn = 'importer:ci-marketplace') =>
        ({ kind: 'mcp', ownerAppUrn, createdByUserId: null, capability }) as LifecycleActor;
      /** Whether the gate admits the check, rather than throwing its refusal. */
      const admitted = (actor: LifecycleActor, action: HubAction, context?: ActorCheckContext) =>
        service.assertActorMay(actor, appUrn, action, context).then(
          () => true,
          (error: Error) => {
            if (error.message !== 'APP_ACTION_GRANT_DENIED') {
              throw error;
            }

            return false;
          },
        );

      /** What only `full` adds on another app, and each marker stretched to a verb it does not name. */
      const ONLY_AT_FULL = [
        ['install it', 'install', undefined],
        ['change its configuration', 'configure', undefined],
        ['uninstall it', 'uninstall', undefined],
        ['reset it', 'reset', undefined],
        ['update it', 'update', undefined],
        ['restore a backup over it', 'restore', undefined],
        // Taking and deleting a backup share the verb, and retention makes taking one delete others.
        ['take or delete its backups', 'backup', undefined],
        // Cancelling is `stop` to a person, and is not marked: it can undo an install down to its data.
        ['cancel its operation', 'stop', undefined],
        // A marker admits the verbs of the call it names, and nothing else.
        ['uninstall it by marking the check an app call', 'uninstall', { appCall: true }],
        ['uninstall it by marking the check as stopping the app', 'uninstall', { stopsApp: true }],
        ['change its configuration by marking the check as stopping the app', 'configure', { stopsApp: true }],
        ['back it up by marking the check an app call', 'backup', { appCall: true }],
        ['cancel its operation by marking the check an app call', 'stop', { appCall: true }],
      ] as Array<[string, HubAction, ActorCheckContext | undefined]>;

      describe('at write, the level a managed key is provisioned with', () => {
        it.each([
          ['view it', 'view', undefined],
          ['start it', 'start', undefined],
          ['stop it', 'stop', { stopsApp: true }],
          ['restart it', 'restart', undefined],
          ['call its tools, or its API with a method that writes', 'configure', { appCall: true }],
          ['read its API', 'view', { appCall: true }],
        ] as Array<[string, HubAction, ActorCheckContext | undefined]>)('may %s', async (_label, action, context) => {
          await expect(admitted(keyAt('write'), action, context)).resolves.toBe(true);
          expect(whois.has).not.toHaveBeenCalled();
        });

        it.each(ONLY_AT_FULL)('may not %s', async (_label, action, context) => {
          await expect(admitted(keyAt('write'), action, context)).resolves.toBe(false);
        });
      });

      describe('at read', () => {
        it.each([
          ['view it', 'view', undefined],
          ['read its API', 'view', { appCall: true }],
        ] as Array<[string, HubAction, ActorCheckContext | undefined]>)('may %s', async (_label, action, context) => {
          await expect(admitted(keyAt('read'), action, context)).resolves.toBe(true);
        });

        it.each([
          ['start it', 'start', undefined],
          ['stop it', 'stop', { stopsApp: true }],
          ['restart it', 'restart', undefined],
          ['call its tools, or its API with a method that writes', 'configure', { appCall: true }],
          ...ONLY_AT_FULL,
        ] as Array<[string, HubAction, ActorCheckContext | undefined]>)('may not %s', async (_label, action, context) => {
          await expect(admitted(keyAt('read'), action, context)).resolves.toBe(false);
        });
      });

      it.each(HUB_ACTIONS)('may %s it at full, marked or not, without consulting WhoIs', async (action) => {
        await expect(admitted(keyAt('full'), action)).resolves.toBe(true);
        await expect(admitted(keyAt('full'), action, { appCall: true })).resolves.toBe(true);
        await expect(admitted(keyAt('full'), action, { stopsApp: true })).resolves.toBe(true);
        expect(whois.has).not.toHaveBeenCalled();
      });

      it.each([
        ['a level it does not know', 'admin'],
        ['no level at all', undefined],
      ])('reads %s as read — view, and nothing more — never as full', async (_label, capability) => {
        const key = keyAt(capability);

        await expect(admitted(key, 'view')).resolves.toBe(true);
        for (const [action, context] of [
          ['start', undefined],
          ['stop', { stopsApp: true }],
          ['configure', { appCall: true }],
          ['uninstall', undefined],
        ] as Array<[HubAction, ActorCheckContext | undefined]>) {
          await expect(admitted(key, action, context)).resolves.toBe(false);
        }
      });

      it.each(['read', 'write', 'full'])('may do everything to its own app at %s, marked or not', async (capability) => {
        for (const action of HUB_ACTIONS) {
          await expect(admitted(keyAt(capability, appUrn), action)).resolves.toBe(true);
          await expect(admitted(keyAt(capability, appUrn), action, { appCall: true })).resolves.toBe(true);
        }
      });

      it('changes nothing for a person, or a key acting as one: an app call still takes configure, and stopping still takes stop', async () => {
        // WhoIs grants these people `view` and nothing else.
        whois.has.mockImplementation(async (_userId: number, _urn: string, action: string) => action === 'view');

        await expect(admitted(OPERATOR, 'configure', { appCall: true })).resolves.toBe(false);
        await expect(admitted(CREATED_BY_7, 'configure', { appCall: true })).resolves.toBe(false);
        await expect(admitted(CREATED_BY_7, 'uninstall')).resolves.toBe(false);
        await expect(admitted(OPERATOR, 'stop', { stopsApp: true })).resolves.toBe(false);
        await expect(admitted(OPERATOR, 'start')).resolves.toBe(false);
        expect(whois.has).toHaveBeenCalledWith(7, appUrn, 'configure');
        expect(whois.has).toHaveBeenCalledWith(7, appUrn, 'uninstall');
        expect(whois.has).toHaveBeenCalledWith(7, appUrn, 'stop');
      });

      it.each(['read', 'write', 'full'])(
        'changes nothing for a key nobody is recorded as creating, at %s: it keeps its per-app reach',
        async (capability) => {
          await expect(admitted({ kind: 'mcp', ownerAppUrn: null, createdByUserId: null, capability } as LifecycleActor, 'uninstall')).resolves.toBe(
            true,
          );
          expect(whois.has).not.toHaveBeenCalled();
        },
      );
    });

    describe('what the Hub does as itself', () => {
      it('brings a reset app back up as the Hub, not as whoever asked for the reset', async () => {
        // Somebody who may reset the app but not start it: the start is part of the reset they were allowed.
        whois.has.mockImplementation(async (_userId: number, _urn: string, action: string) => action === 'reset');
        appsRepository.getAppByUrn.mockResolvedValue({ ...installed, status: 'running' } as any);

        await service.resetApp({ actor: OPERATOR, appUrn });

        await vi.waitFor(() => expect(appEventsQueue.publish).toHaveBeenCalledWith(expect.objectContaining({ command: 'start', appUrn })));
        expect(whois.has).not.toHaveBeenCalledWith(7, appUrn, 'start');
      });

      it('restarts what was running when it boots on a new version, with nobody to ask', async () => {
        vi.mocked((service as any).moduleRef.get).mockReturnValue(undefined);
        appsRepository.getApps.mockResolvedValue([{ ...installed, status: 'running' }] as any);

        await service.restartRunningApps();

        await vi.waitFor(() => expect(appEventsQueue.publish).toHaveBeenCalledWith(expect.objectContaining({ command: 'start', appUrn })));
      });

      // Only the Hub that sent a restart settles it, so one the old version was in the middle of is never finished otherwise.
      it.each(['restarting', 'starting'])('starts an app the old version left %s when it boots on a new version', async (status) => {
        vi.mocked((service as any).moduleRef.get).mockReturnValue(undefined);
        appsRepository.getApps.mockResolvedValue([{ ...installed, status }] as any);

        await service.restartRunningApps();

        await vi.waitFor(() => expect(appEventsQueue.publish).toHaveBeenCalledWith(expect.objectContaining({ command: 'start', appUrn })));
      });

      it('lets compose recreate only changed services when it boots on a new version, so unchanged apps keep running', async () => {
        // beta-max, 2026-09-17: the boot on 0.2.71 force-recreated all ten ci-memory containers and OpenClaw.
        vi.mocked((service as any).moduleRef.get).mockReturnValue(undefined);
        appsRepository.getApps.mockResolvedValue([{ ...installed, status: 'running' }] as any);

        await service.restartRunningApps();

        await vi.waitFor(() =>
          expect(appEventsQueue.publish).toHaveBeenCalledWith(
            expect.objectContaining({ command: 'start', appUrn, form: expect.objectContaining({ skipPull: true, onlyRecreateChanged: true }) }),
          ),
        );
      });

      it('stops through the single-app call only what the sweep admitted, asking WhoIs once per app', async () => {
        whois.has.mockImplementation(async (_userId: number, urn: string) => urn === appUrn);
        appsRepository.getApps.mockResolvedValue([
          { ...installed, id: 4, appName: 'neighbour', status: 'running' },
          { ...installed, status: 'running' },
        ] as any);

        await service.stopAllApps(OPERATOR);

        await vi.waitFor(() => expect(appEventsQueue.publish).toHaveBeenCalledWith(expect.objectContaining({ command: 'stop', appUrn })));
        expect(appEventsQueue.publish).toHaveBeenCalledTimes(1);
        expect(whois.has).toHaveBeenCalledTimes(2);
      });
    });
  });

  describe('startApp', () => {
    it('should start existing app', async () => {
      const appUrn = 'test-app' as any;
      const app = { id: 1, name: 'test-app', status: 'stopped' };
      appsRepository.getAppByUrn.mockResolvedValue(app as any);
      appEventsQueue.publish.mockResolvedValue({ success: true, message: 'OK' } as any);

      await service.startApp({ actor: TEST_ACTOR, appUrn });

      expect(appsRepository.updateAppById).toHaveBeenCalledWith(1, { status: 'starting' });
      expect(sseService.emit).toHaveBeenCalledWith('app', expect.objectContaining({ event: 'status_change', appStatus: 'starting' }));
    });

    it('does not ask for change-only recreation on an ordinary start, even when the stored config carries the flag', async () => {
      const appUrn = 'test-app' as any;
      // appFormSchema passes unknown keys through, so an install or update form can store the flag.
      appsRepository.getAppByUrn.mockResolvedValue({
        id: 1,
        name: 'test-app',
        status: 'stopped',
        config: { onlyRecreateChanged: true, port: 8080 },
      } as any);
      appEventsQueue.publish.mockResolvedValue({ success: true, message: 'OK' } as any);

      await service.startApp({ actor: TEST_ACTOR, appUrn });

      const published = appEventsQueue.publish.mock.calls.at(-1)?.[0] as { form: Record<string, unknown> };
      expect(published.form).not.toHaveProperty('onlyRecreateChanged');
      // The rest of the stored config still reaches the start command.
      expect(published.form).toMatchObject({ port: 8080 });
    });

    describe('whether a start that does not come up takes the containers down', () => {
      const publishedForm = () => (appEventsQueue.publish.mock.calls.at(-1)?.[0] as { form?: Record<string, unknown> } | undefined)?.form ?? {};

      const storedConfig = (config: Record<string, unknown>) =>
        appsRepository.getAppByUrn.mockResolvedValue({ id: 1, name: 'test-app', status: 'stopped', config } as any);

      beforeEach(() => {
        storedConfig({ port: 8080 });
        appEventsQueue.publish.mockResolvedValue({ success: true, message: 'OK' } as any);
      });

      it('asks for it when someone asked for the start', async () => {
        await service.startApp({ actor: TEST_ACTOR, appUrn: 'test-app' as any });

        expect(publishedForm()).toMatchObject({ stopIfNotUp: true, port: 8080 });
      });

      it('leaves the containers alone for the Hub own start, even when the stored config carries the flag', async () => {
        storedConfig({ stopIfNotUp: true, port: 8080 });
        await service.startApp({ actor: { kind: 'system', reason: 'bootstrap-restart' }, appUrn: 'test-app' as any });

        expect(publishedForm()).not.toHaveProperty('stopIfNotUp');
        expect(publishedForm()).toMatchObject({ port: 8080 });
      });

      it('asks for it on a restart someone asked for', async () => {
        await service.restartApp({ actor: TEST_ACTOR, appUrn: 'test-app' as any });

        expect(publishedForm()).toMatchObject({ stopIfNotUp: true, port: 8080 });
      });

      it('leaves the containers alone for the Hub own restart, even when the stored config carries the flag', async () => {
        storedConfig({ stopIfNotUp: true, port: 8080 });
        await service.restartApp({ actor: { kind: 'system', reason: 'inference-env-refresh' }, appUrn: 'test-app' as any });

        expect(publishedForm()).not.toHaveProperty('stopIfNotUp');
      });
    });

    it('should throw if app not found', async () => {
      appsRepository.getAppByUrn.mockResolvedValue(null as any);
      await expect(service.startApp({ actor: TEST_ACTOR, appUrn: 'missing' as any })).rejects.toThrow('APP_ERROR_APP_NOT_FOUND');
    });
  });

  describe('public DNS refusal toasts and error reports', () => {
    const N8N = 'n8n:ci-marketplace';
    const EXCALIDRAW = 'excalidraw:ci-marketplace';
    const QUOTA_MESSAGE = 'Your plan includes 3 public subdomains (the hub URL does not count). Remove an app or upgrade to publish more.';
    const n8n = { appName: 'n8n', exposedLocal: true, status: 'running', localSubdomain: 'n8n', appStoreSlug: 'ci-marketplace' };
    const excalidraw = { appName: 'excalidraw', exposedLocal: true, status: 'running', localSubdomain: 'excalidraw', appStoreSlug: 'ci-marketplace' };

    let now: number;

    beforeEach(() => {
      now = Date.UTC(2026, 8, 18, 12);
      vi.spyOn(Date, 'now').mockImplementation(() => now);
      registrationService.getDeviceRegistrationInfo.mockResolvedValue({
        id: 'org-id',
        tunnelId: 'tunnel-id',
        slug: 'cid',
        name: 'CID',
        hubSubdomain: 'hub-laptop-cid',
      } as any);
      appsRepository.getApps.mockResolvedValue([n8n, excalidraw] as any);
      configService.getConfig.mockReturnValue({
        userSettings: { domain: 'companionintelligence.com', localDomain: 'lan' },
        domain: 'companionintelligence.com',
      } as any);
      // A UI is connected, so a toast that goes out is seen.
      sseService.hasSubscribers.mockReturnValue(true);
    });

    /** Runs a sync `minutes` after the previous one, in which the Portal refuses `refusals` (app name → reason). */
    const syncAfter = async (minutes: number, refusals: Record<string, string> = {}) => {
      now += minutes * 60_000;
      const failed = Object.keys(refusals);
      cloudflareClientService.syncState.mockResolvedValueOnce({
        ok: true,
        failed,
        failures: failed.map((app) => ({
          app,
          reason: refusals[app] as any,
          message: refusals[app] === 'subdomain_quota_exceeded' ? QUOTA_MESSAGE : 'detail from the Portal',
        })),
        synced: 0,
      });
      await service.triggerCloudflareSync();
    };

    /** The failure class of every public DNS toast sent for `appUrn`, oldest first. */
    const toastsFor = (appUrn: string) =>
      sseService.emit.mock.calls
        .map(([, data]) => data as { event?: string; appUrn?: string; errorCode?: string })
        .filter((data) => data.event === 'public_dns_error' && data.appUrn === appUrn)
        .map((data) => data.errorCode);

    /** Every public DNS toast sent so far, for any app. */
    const allToasts = () => sseService.emit.mock.calls.filter(([, data]) => (data as { event?: string }).event === 'public_dns_error');

    /** Runs a sync `minutes` after the previous one that got no answer about any app. */
    const syncUnanswered = async (minutes: number, failure: { errorStatus?: number; errorMessage?: string } = { errorMessage: 'Network Error' }) => {
      now += minutes * 60_000;
      cloudflareClientService.syncState.mockResolvedValueOnce({ ok: false, failed: [], failures: [], synced: 0, ...failure });
      await service.triggerCloudflareSync();
    };

    /** Runs a sync `minutes` after the previous one, answered by a Portal that names failed apps but gives no reasons. */
    const syncAnsweredWithoutDetails = async (minutes: number, failed: string[]) => {
      now += minutes * 60_000;
      cloudflareClientService.syncState.mockResolvedValueOnce({ ok: true, failed, failures: [], synced: 0 });
      await service.triggerCloudflareSync();
    };

    it.each(['subdomain_quota_exceeded', 'duplicate_subdomain'])('shows a %s refusal once, however many syncs repeat it', async (reason) => {
      // The Portal gives the same answer on every pass until the user acts, so the
      // five-minute cooldown alone would repeat the toast all day.
      await syncAfter(0, { n8n: reason });
      await syncAfter(6, { n8n: reason });
      await syncAfter(6, { n8n: reason });
      await syncAfter(60, { n8n: reason });

      expect(toastsFor(N8N)).toEqual([reason]);
      // The log still names the refusal on every pass, as it did before.
      expect(logger.error).toHaveBeenCalledTimes(4);
    });

    // The app page asks this instead of calling the missing record "DNS propagating" (#2312).
    it('remembers which apps the last answered sync refused, until a sync stops refusing them', async () => {
      expect(exposureSyncService.publicDnsRefusalFor(N8N)).toBeNull();

      await syncAfter(0, { n8n: 'subdomain_quota_exceeded' });
      expect(exposureSyncService.publicDnsRefusalFor(N8N)).toBe('subdomain_quota_exceeded');
      expect(exposureSyncService.publicDnsRefusalFor(EXCALIDRAW)).toBeNull();

      // A pass the Portal didn't answer says nothing about which apps it refuses.
      await syncUnanswered(6);
      expect(exposureSyncService.publicDnsRefusalFor(N8N)).toBe('subdomain_quota_exceeded');

      await syncAfter(6);
      expect(exposureSyncService.publicDnsRefusalFor(N8N)).toBeNull();
    });

    it('forgets the refusals once the Hub has no organization to sync with', async () => {
      await syncAfter(0, { n8n: 'subdomain_quota_exceeded' });
      expect(exposureSyncService.publicDnsRefusalFor(N8N)).toBe('subdomain_quota_exceeded');

      registrationService.getDeviceRegistrationInfo.mockResolvedValue(null as any);
      await service.triggerCloudflareSync();

      expect(exposureSyncService.publicDnsRefusalFor(N8N)).toBeNull();
    });

    // Another store's app of the same name that this sync left out must not take the refusal.
    it('gives a refusal to the synced app when another store ships an app of the same name', async () => {
      const failedN8n = { ...n8n, appStoreSlug: 'other-store', status: 'install_failed' };
      appsRepository.getApps.mockResolvedValue([failedN8n, n8n, excalidraw] as any);

      await syncAfter(0, { n8n: 'subdomain_quota_exceeded' });

      expect(exposureSyncService.publicDnsRefusalFor(N8N)).toBe('subdomain_quota_exceeded');
      expect(exposureSyncService.publicDnsRefusalFor('n8n:other-store' as any)).toBeNull();
    });

    it('shows it again when the reason changes', async () => {
      await syncAfter(0, { n8n: 'subdomain_quota_exceeded' });
      await syncAfter(6, { n8n: 'duplicate_subdomain' });
      // On the pass where the reason changed, not a pass later.
      expect(toastsFor(N8N)).toEqual(['subdomain_quota_exceeded', 'duplicate_subdomain']);

      await syncAfter(6, { n8n: 'duplicate_subdomain' });
      // A failure of another kind in between makes the refusal news again.
      await syncAfter(6, { n8n: 'api_error' });
      await syncAfter(6, { n8n: 'subdomain_quota_exceeded' });

      expect(toastsFor(N8N)).toEqual(['subdomain_quota_exceeded', 'duplicate_subdomain', 'api_error', 'subdomain_quota_exceeded']);
    });

    it('shows it again when the app fails after it published', async () => {
      await syncAfter(0, { n8n: 'subdomain_quota_exceeded' });
      await syncAfter(6);
      await syncAfter(6, { n8n: 'subdomain_quota_exceeded' });

      expect(toastsFor(N8N)).toEqual(['subdomain_quota_exceeded', 'subdomain_quota_exceeded']);
    });

    it('shows it again when the app fails after it left the sync', async () => {
      await syncAfter(0, { n8n: 'subdomain_quota_exceeded' });
      appsRepository.getApps.mockResolvedValue([{ ...n8n, status: 'install_failed' }, excalidraw] as any);
      await syncAfter(6);
      appsRepository.getApps.mockResolvedValue([n8n, excalidraw] as any);
      await syncAfter(6, { n8n: 'subdomain_quota_exceeded' });

      expect(toastsFor(N8N)).toEqual(['subdomain_quota_exceeded', 'subdomain_quota_exceeded']);
    });

    it('shows it again when a save gives the app another name and that one is refused too', async () => {
      cloudflareClientService.syncState.mockImplementation(async (_organizationId, apps) => {
        const failed = apps.some((app) => app.name === 'n8n') ? ['n8n'] : [];
        return {
          ok: true,
          failed,
          failures: failed.map((app) => ({ app, reason: 'conflict' as const, message: 'detail from the Portal' })),
          synced: 0,
        };
      });

      await exposureSyncService.syncExposureAfterRoutingChange(N8N as AppUrn, true);
      // The save sends one sync, so the app does not leave the payload between the two names.
      appsRepository.getApps.mockResolvedValue([{ ...n8n, localSubdomain: 'flows' }, excalidraw] as any);
      await exposureSyncService.syncExposureAfterRoutingChange(N8N as AppUrn, true);
      // The next poll repeats the answer, which is not news.
      now += 6 * 60_000;
      await service.triggerCloudflareSync();

      expect(allToasts().map(([, data]) => (data as { error?: string }).error)).toEqual([
        'n8n-laptop-cid.companionintelligence.com',
        'flows-laptop-cid.companionintelligence.com',
      ]);
    });

    it('keeps a refusal counted as shown while the Portal cannot be reached', async () => {
      await syncAfter(0, { n8n: 'subdomain_quota_exceeded' });
      await syncUnanswered(6);
      await syncAfter(6, { n8n: 'subdomain_quota_exceeded' });

      // The outage says nothing new about the refusal, so it is not shown again after it.
      expect(toastsFor(N8N)).toEqual(['subdomain_quota_exceeded']);
    });

    it.each(['conflict', 'zone_unreachable', 'invalid_subdomain'])(
      'shows %s once, and again after the reason changes or the app recovers',
      async (reason) => {
        await syncAfter(0, { n8n: reason });
        await syncAfter(6, { n8n: reason });
        await syncAfter(6, { n8n: reason });
        expect(toastsFor(N8N)).toEqual([reason]);

        // Another refusal that stands is news, and so is this one coming back.
        await syncAfter(6, { n8n: 'subdomain_quota_exceeded' });
        await syncAfter(6, { n8n: reason });
        expect(toastsFor(N8N)).toEqual([reason, 'subdomain_quota_exceeded', reason]);

        // The app publishes, then is refused again.
        await syncAfter(6);
        await syncAfter(6, { n8n: reason });
        expect(toastsFor(N8N)).toEqual([reason, 'subdomain_quota_exceeded', reason, reason]);
      },
    );

    it.each([
      ['the Hub is offline', { errorMessage: 'getaddrinfo ENOTFOUND portal.companionintelligence.com' }],
      ['the request timed out', { errorMessage: 'timeout of 15000ms exceeded' }],
      // `postJson` throws this for every non-2xx answer, 5xx included.
      ['the Portal answered with an error status', { errorMessage: 'PORTAL_REQUEST_FAILED' }],
      ['the Portal answered 503', { errorStatus: 503, errorMessage: 'Portal/Cloudflare control-plane error (503)' }],
      ['the Portal reported success: false', { errorMessage: 'Portal returned success=false for tunnel state sync' }],
    ])('raises no public address toast when %s', async (_case, failure) => {
      await syncUnanswered(0, failure);

      expect(allToasts()).toEqual([]);
      // The log and Sentry still record it, as before.
      expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('State sync did not complete'));
      expect(errorReportingService.captureMessage).toHaveBeenCalledWith(expect.stringContaining('State sync did not complete'), 'error', {
        failedApps: ['n8n', 'excalidraw'],
      });
    });

    it('raises none over several unanswered syncs in a row', async () => {
      await syncUnanswered(0);
      await syncUnanswered(6);
      await syncUnanswered(6, { errorMessage: 'PORTAL_REQUEST_FAILED' });
      await syncUnanswered(60);

      expect(allToasts()).toEqual([]);
      expect(logger.error).toHaveBeenCalledTimes(4);
      // Each sync is more than five minutes after the last, so each one is reported.
      expect(errorReportingService.captureMessage).toHaveBeenCalledTimes(4);
    });

    it('keeps the generic toast on the cooldown when the Portal answered without per-app details', async () => {
      // An older Portal names the failed apps but gives no reason. It was reached,
      // and it did say which app failed.
      await syncAnsweredWithoutDetails(0, ['n8n']);
      await syncAnsweredWithoutDetails(1, ['n8n']);
      await syncAnsweredWithoutDetails(5, ['n8n']);

      expect(toastsFor(N8N)).toEqual([undefined, undefined]);
    });

    it('behaves normally once the Portal answers again', async () => {
      await syncUnanswered(0);
      await syncUnanswered(6);
      await syncAfter(6, { n8n: 'subdomain_quota_exceeded', excalidraw: 'api_error' });
      expect(toastsFor(N8N)).toEqual(['subdomain_quota_exceeded']);
      expect(toastsFor(EXCALIDRAW)).toEqual(['api_error']);

      await syncAfter(1, { n8n: 'subdomain_quota_exceeded', excalidraw: 'api_error' });
      await syncAfter(6, { n8n: 'subdomain_quota_exceeded', excalidraw: 'api_error' });

      // The refusal is shown once, and the passing error on its five-minute cooldown.
      expect(toastsFor(N8N)).toEqual(['subdomain_quota_exceeded']);
      expect(toastsFor(EXCALIDRAW)).toEqual(['api_error', 'api_error']);
    });

    it('does not count a refusal as shown until a UI is listening', async () => {
      // The first sync after the Hub starts, or one an agent triggers, can run with no UI open.
      sseService.hasSubscribers.mockReturnValue(false);
      await syncAfter(0, { n8n: 'subdomain_quota_exceeded' });
      await syncAfter(6, { n8n: 'subdomain_quota_exceeded' });
      sseService.hasSubscribers.mockReturnValue(true);
      await syncAfter(6, { n8n: 'subdomain_quota_exceeded' });
      await syncAfter(6, { n8n: 'subdomain_quota_exceeded' });

      expect(toastsFor(N8N)).toEqual(['subdomain_quota_exceeded', 'subdomain_quota_exceeded', 'subdomain_quota_exceeded']);
    });

    it.each(['api_error', 'write_failed', 'release_pending'])('keeps the five-minute cooldown for %s, which clears on its own', async (reason) => {
      await syncAfter(0, { n8n: reason });
      await syncAfter(1, { n8n: reason });
      await syncAfter(5, { n8n: reason });

      expect(toastsFor(N8N)).toEqual([reason, reason]);
    });

    it('reports nothing to Sentry for a sync refused only for reasons the user clears', async () => {
      await syncAfter(0, { n8n: 'subdomain_quota_exceeded', excalidraw: 'duplicate_subdomain' });

      expect(errorReportingService.captureMessage).not.toHaveBeenCalled();
      // The user is still told, and the log still says why.
      expect(toastsFor(N8N)).toEqual(['subdomain_quota_exceeded']);
      expect(toastsFor(EXCALIDRAW)).toEqual(['duplicate_subdomain']);
      expect(logger.error).toHaveBeenCalledWith(expect.stringContaining("n8n: the organization's plan includes no more public app addresses"));
    });

    it.each(['conflict', 'zone_unreachable', 'invalid_subdomain'])('still reports a sync refused for %s to Sentry', async (reason) => {
      await syncAfter(0, { n8n: reason });

      expect(errorReportingService.captureMessage).toHaveBeenCalledWith(expect.stringContaining('Public DNS records were NOT created'), 'error', {
        failedApps: ['n8n'],
      });
    });

    it('still reports a sync that mixes a quota refusal with a real DNS failure', async () => {
      await syncAfter(0, { n8n: 'subdomain_quota_exceeded', excalidraw: 'api_error' });

      expect(errorReportingService.captureMessage).toHaveBeenCalledTimes(1);
      expect(errorReportingService.captureMessage).toHaveBeenCalledWith(
        expect.stringContaining('excalidraw: Cloudflare rejected the DNS write, usually transient (detail from the Portal)'),
        'error',
        { failedApps: ['n8n', 'excalidraw'] },
      );
    });

    it('does not let an unreported quota refusal hold back the report of a real failure after it', async () => {
      await syncAfter(0, { n8n: 'subdomain_quota_exceeded' });
      await syncAfter(1, { excalidraw: 'api_error' });

      // A refusal Cloudflare may clear on a later pass is a warning, not an error; the quota one reports nothing.
      expect(errorReportingService.captureMessage).not.toHaveBeenCalled();
      expect(errorReportingService.captureWarning).toHaveBeenCalledTimes(1);
      expect(errorReportingService.captureWarning).toHaveBeenCalledWith(
        expect.stringContaining('excalidraw: Cloudflare rejected'),
        { failedApps: ['excalidraw'] },
        expect.objectContaining({ debounceKey: 'cloudflare:public-dns:transient' }),
      );
    });

    it('still reports a sync that did not complete', async () => {
      cloudflareClientService.syncState.mockResolvedValueOnce({ ok: false, failed: [], failures: [], synced: 0, errorMessage: 'Network Error' });
      await service.triggerCloudflareSync();

      expect(errorReportingService.captureMessage).toHaveBeenCalledWith(expect.stringContaining('State sync did not complete'), 'error', {
        failedApps: ['n8n', 'excalidraw'],
      });
    });
  });

  describe('an app CI-Cloud moved off a domain it cannot write (CI-Portal#841)', () => {
    const APP_URN = 'n8n:ci-marketplace';
    const DEAD = 'n8n-core-2-bill-co.companionintelligence.com';
    const SERVED = 'n8n-core-2-bill-co.ci.computer';
    /** The message CI-Portal#841 sends for a moved app, verbatim. */
    const MOVED_MESSAGE = `This environment cannot write DNS in the zone for companionintelligence.com, so ${DEAD} was not published; the app is served at ${SERVED} instead`;

    const n8n = (overrides: Record<string, unknown> = {}) => ({
      id: 11,
      appName: 'n8n',
      appStoreSlug: 'ci-marketplace',
      localSubdomain: 'n8n',
      exposedLocal: true,
      exposureMode: 'cloudflare',
      openPort: false,
      status: 'running',
      port: 80,
      customDomain: null,
      publicDomain: 'companionintelligence.com',
      config: {
        exposureMode: 'cloudflare',
        exposedLocal: true,
        localSubdomain: 'n8n',
        publicDomain: 'companionintelligence.com',
        N8N_BASE_URL: `https://${DEAD}`,
      },
      ...overrides,
    });

    /** A sync the Portal answered, moving n8n. */
    const movedAnswer = (failure: Record<string, unknown> = {}) => ({
      ok: true,
      failed: ['n8n'],
      failures: [{ app: 'n8n', hostname: DEAD, reason: 'zone_unreachable' as const, message: MOVED_MESSAGE, ...failure }],
      synced: 1,
    });

    let restartApp: ReturnType<typeof vi.fn>;

    beforeEach(() => {
      registrationService.getDeviceRegistrationInfo.mockResolvedValue({
        id: 'org-1',
        tunnelId: 'tunnel-1',
        slug: 'bill-co',
        hubSubdomain: 'core-2-bill-co',
      } as any);
      configService.getConfig.mockReturnValue({
        userSettings: { domain: 'ci.computer', localDomain: 'ci.lan' },
        localDomain: 'ci.lan',
        domain: 'ci.computer',
      } as any);
      appsRepository.getApps.mockResolvedValue([n8n()] as any);
      appsRepository.getAppByUrn.mockResolvedValue(n8n() as any);
      sseService.hasSubscribers.mockReturnValue(true);
      restartApp = vi.fn().mockResolvedValue({ requestId: 'req-1' });
      vi.mocked((exposureSyncService as any).moduleRef.get).mockReturnValue({ restartApp });
    });

    const moveEvents = () => sseService.emit.mock.calls.filter(([, data]) => (data as { event?: string }).event === 'public_domain_changed');
    const dnsToasts = () => sseService.emit.mock.calls.filter(([, data]) => (data as { event?: string }).event === 'public_dns_error');

    it('adopts the served domain on the row and in the saved form, and asks for a restart', async () => {
      cloudflareClientService.syncState.mockResolvedValue(movedAnswer());

      await service.triggerCloudflareSync();

      expect(appsRepository.updateAppByIdIfStatus).toHaveBeenCalledWith(11, 'running', {
        publicDomain: 'ci.computer',
        // The prefilled base URL moves with it: left behind, the second regeneration
        // would read it as an operator's pin and put APP_BASE_URL back on the dead name.
        config: {
          exposureMode: 'cloudflare',
          exposedLocal: true,
          localSubdomain: 'n8n',
          publicDomain: 'ci.computer',
          N8N_BASE_URL: `https://${SERVED}`,
        },
        pendingRestart: true,
      });
    });

    it('recreates the running app so its env and labels follow', async () => {
      cloudflareClientService.syncState.mockResolvedValue(movedAnswer());

      await service.triggerCloudflareSync();

      expect(restartApp).toHaveBeenCalledTimes(1);
      expect(restartApp).toHaveBeenCalledWith({ appUrn: APP_URN, skipPull: true, actor: { kind: 'system', reason: 'public-domain-move' } });
    });

    it('tells the UI where the app is served instead of reporting a failure', async () => {
      cloudflareClientService.syncState.mockResolvedValue(movedAnswer());

      await service.triggerCloudflareSync();

      // "Couldn't create a public address" would be false: the app is published.
      expect(dnsToasts()).toEqual([]);
      expect(errorReportingService.captureMessage).not.toHaveBeenCalled();
      expect(moveEvents()).toEqual([['app', { event: 'public_domain_changed', appUrn: APP_URN, hostname: SERVED }]]);
      expect(logger.info).toHaveBeenCalledWith(`[Cloudflare] Public hostnames synced: n8n -> ${SERVED}`);
    });

    it('takes the explicit servedHostname field over the message', async () => {
      cloudflareClientService.syncState.mockResolvedValue(movedAnswer({ message: 'moved', servedHostname: 'n8n-core-2-bill-co.example.org' }));

      await service.triggerCloudflareSync();

      expect(appsRepository.updateAppByIdIfStatus).toHaveBeenCalledWith(11, 'running', expect.objectContaining({ publicDomain: 'example.org' }));
    });

    it('moves nothing on a zone_unreachable that names no other hostname, and still reports it', async () => {
      // What every Portal before #841 sends: the app was refused, not moved.
      cloudflareClientService.syncState.mockResolvedValue(movedAnswer({ message: 'Cloudflare record lookup failed: 403' }));

      await service.triggerCloudflareSync();

      expect(appsRepository.updateAppByIdIfStatus).not.toHaveBeenCalled();
      expect(restartApp).not.toHaveBeenCalled();
      expect(moveEvents()).toEqual([]);
      expect(dnsToasts()).toEqual([['app', { event: 'public_dns_error', appUrn: APP_URN, error: DEAD, errorCode: 'zone_unreachable' }]]);
    });

    it('moves nothing when the served hostname is not one this Hub can compose, and says so', async () => {
      cloudflareClientService.syncState.mockResolvedValue(movedAnswer({ servedHostname: 'n8n-renamed-bill-co.ci.computer' }));

      await service.triggerCloudflareSync();

      expect(appsRepository.updateAppByIdIfStatus).not.toHaveBeenCalled();
      expect(warnings()).toContainEqual(expect.stringContaining('n8n-renamed-bill-co.ci.computer, which this Hub cannot compose'));
      // Still unresolved from the Hub's side, so the failure is still reported.
      expect(dnsToasts()).toHaveLength(1);
    });

    it('moves nothing when two synced apps answer to the name the Portal used', async () => {
      appsRepository.getApps.mockResolvedValue([n8n(), n8n({ id: 12, appStoreSlug: 'community' })] as any);
      cloudflareClientService.syncState.mockResolvedValue(movedAnswer());

      await service.triggerCloudflareSync();

      expect(appsRepository.updateAppByIdIfStatus).not.toHaveBeenCalled();
      expect(warnings()).toContainEqual(expect.stringContaining('more than one app'));
    });

    it('leaves the restart to a caller that owns it', async () => {
      // A settings save awaits this sync and restarts the app itself.
      cloudflareClientService.syncState.mockResolvedValue(movedAnswer());

      await exposureSyncService.syncExposureAfterRoutingChange(APP_URN as AppUrn, false);

      expect(appsRepository.updateAppByIdIfStatus).toHaveBeenCalledWith(11, 'running', expect.objectContaining({ publicDomain: 'ci.computer' }));
      expect(restartApp).not.toHaveBeenCalled();
    });

    it('defers an app a lifecycle command is running for to the next sync', async () => {
      appsRepository.getApps.mockResolvedValue([n8n({ status: 'restarting' })] as any);
      cloudflareClientService.syncState.mockResolvedValue(movedAnswer());

      await service.triggerCloudflareSync();

      // That command generated the env from the old row; the Portal reports the move again next pass.
      expect(appsRepository.updateAppByIdIfStatus).not.toHaveBeenCalled();
      expect(restartApp).not.toHaveBeenCalled();
      expect(dnsToasts()).toEqual([]);
    });

    it('neither restarts nor announces a move whose write a lifecycle command beat', async () => {
      appsRepository.updateAppByIdIfStatus.mockResolvedValue(false);
      cloudflareClientService.syncState.mockResolvedValue(movedAnswer());

      await service.triggerCloudflareSync();

      expect(restartApp).not.toHaveBeenCalled();
      expect(moveEvents()).toEqual([]);
    });

    it('retries a restart that could not be dispatched once the Portal stops reporting the move', async () => {
      restartApp.mockRejectedValueOnce(new Error('queue unavailable'));
      cloudflareClientService.syncState.mockResolvedValueOnce(movedAnswer());
      await service.triggerCloudflareSync();

      // The row now names the served domain, so the Portal has nothing to report.
      appsRepository.getApps.mockResolvedValue([n8n({ publicDomain: 'ci.computer' })] as any);
      cloudflareClientService.syncState.mockResolvedValueOnce({ ok: true, failed: [], failures: [], synced: 1 });
      await service.triggerCloudflareSync();

      expect(restartApp).toHaveBeenCalledTimes(2);
      expect(restartApp).toHaveBeenLastCalledWith({ appUrn: APP_URN, skipPull: true, actor: { kind: 'system', reason: 'public-domain-move' } });
    });

    it('drops a retry for an app that has since stopped, which picks the move up when it starts', async () => {
      restartApp.mockRejectedValueOnce(new Error('queue unavailable'));
      cloudflareClientService.syncState.mockResolvedValueOnce(movedAnswer());
      await service.triggerCloudflareSync();

      appsRepository.getAppByUrn.mockResolvedValue(n8n({ status: 'stopped', publicDomain: 'ci.computer' }) as any);
      cloudflareClientService.syncState.mockResolvedValue({ ok: true, failed: [], failures: [], synced: 0 });
      await service.triggerCloudflareSync();
      await service.triggerCloudflareSync();

      expect(restartApp).toHaveBeenCalledTimes(1);
    });

    it('keeps a custom domain CI-Cloud delivers against the served hostname', async () => {
      // CI-Cloud keys a delivered custom domain by the hostname it serves the app at.
      // Reconciled against the old row, that reads as lost: unbound now, bound again next pass.
      appsRepository.getApps
        .mockResolvedValueOnce([n8n({ customDomain: 'n8n.acme.com' })] as any)
        .mockResolvedValue([n8n({ customDomain: 'n8n.acme.com', publicDomain: 'ci.computer' })] as any);
      cloudflareClientService.syncState.mockResolvedValue({
        ...movedAnswer(),
        customDomains: [{ id: 'cd_1', domain: 'n8n.acme.com', targetHostname: SERVED }],
      });

      await service.triggerCloudflareSync();

      // The move is the only write: the binding is kept, not cleared.
      expect(appsRepository.updateAppByIdIfStatus).toHaveBeenCalledTimes(1);
      expect(appsRepository.updateAppByIdIfStatus).toHaveBeenCalledWith(11, 'running', expect.objectContaining({ publicDomain: 'ci.computer' }));
      expect(restartApp).toHaveBeenCalledTimes(1);
    });

    it('still reports another app the same sync refused', async () => {
      appsRepository.getApps.mockResolvedValue([
        n8n(),
        n8n({
          id: 12,
          appName: 'docmost',
          localSubdomain: 'docmost',
          // Published like n8n: whether an app is public is read from its saved form (#1621).
          config: { exposureMode: 'cloudflare', exposedLocal: true, localSubdomain: 'docmost', publicDomain: 'companionintelligence.com' },
        }),
      ] as any);
      cloudflareClientService.syncState.mockResolvedValue({
        ok: true,
        failed: ['n8n', 'docmost'],
        failures: [...movedAnswer().failures, { app: 'docmost', reason: 'api_error' as const, message: 'Cloudflare said no' }],
        synced: 1,
      });

      await service.triggerCloudflareSync();

      expect(dnsToasts()).toEqual([
        [
          'app',
          {
            event: 'public_dns_error',
            appUrn: 'docmost:ci-marketplace',
            error: 'docmost-core-2-bill-co.companionintelligence.com',
            errorCode: 'api_error',
          },
        ],
      ]);
      expect(errorReportingService.captureWarning).toHaveBeenCalledWith(
        expect.stringContaining('NOT created for 1 app(s)'),
        { failedApps: ['docmost'] },
        expect.objectContaining({ debounceKey: 'cloudflare:public-dns:transient' }),
      );
      expect(errorReportingService.captureMessage).not.toHaveBeenCalledWith(expect.stringContaining('n8n:'), expect.anything(), expect.anything());
    });
  });

  describe('syncCloudflareState - device slug in hostname', () => {
    it('should include device slug in publicHostname when hubSubdomain has different device slug', async () => {
      // Setup: org with hubSubdomain hub-test1-myorg
      registrationService.getDeviceRegistrationInfo.mockResolvedValue({
        id: 'org-1',
        slug: 'myorg',
        hubSubdomain: 'hub-test1-myorg',
        tunnelId: 'tunnel-123',
        tunnelToken: 'token',
      } as any);
      configService.getConfig.mockReturnValue({
        userSettings: { domain: 'example.com', localDomain: 'ci.lan' },
        localDomain: 'ci.lan',
        domain: 'example.com',
      } as any);
      appsRepository.getApps.mockResolvedValue([
        {
          appName: 'element',
          appStoreSlug: 'store1',
          localSubdomain: 'element',
          exposedLocal: true,
          status: 'running',
          port: 80,
        },
      ] as any);

      await service.syncExposurePublic();

      expect(cloudflareClientService.syncState).toHaveBeenCalledWith(
        'org-1',
        expect.arrayContaining([
          expect.objectContaining({
            originServerName: 'element-test1-myorg.ci.lan',
          }),
        ]),
        'tunnel-123',
        // The per-domain report: empty, because none of these apps holds a custom domain.
        [],
      );
    });

    it('should omit device slug when it equals org slug', async () => {
      registrationService.getDeviceRegistrationInfo.mockResolvedValue({
        id: 'org-1',
        slug: 'myorg',
        hubSubdomain: 'hub-myorg-myorg',
        tunnelId: 'tunnel-123',
        tunnelToken: 'token',
      } as any);
      configService.getConfig.mockReturnValue({
        userSettings: { domain: 'example.com', localDomain: 'ci.lan' },
        localDomain: 'ci.lan',
        domain: 'example.com',
      } as any);
      appsRepository.getApps.mockResolvedValue([
        {
          appName: 'element',
          appStoreSlug: 'store1',
          localSubdomain: 'element',
          exposedLocal: true,
          status: 'running',
          port: 80,
        },
      ] as any);

      await service.syncExposurePublic();

      expect(cloudflareClientService.syncState).toHaveBeenCalledWith(
        'org-1',
        expect.arrayContaining([
          expect.objectContaining({
            originServerName: 'element-myorg.ci.lan',
          }),
        ]),
        'tunnel-123',
        // The per-domain report: empty, because none of these apps holds a custom domain.
        [],
      );
    });
  });

  describe('authorizeCustomDomainChange (R2-HUBDOMAINS-1)', () => {
    const APP_URN = 'comfyui:ci-marketplace' as AppUrn;
    const row = (overrides: Record<string, unknown> = {}) =>
      ({ id: 7, customDomainIntent: 'shop.acme.com', customDomain: 'shop.acme.com', customDomainTakeover: false, ...overrides }) as any;

    it('asks when a save moves the app to another domain', async () => {
      const authorize = vi.fn(async () => {});
      appsRepository.getAppByUrn.mockResolvedValue(row());

      await service.authorizeCustomDomainChange(APP_URN, { customDomain: 'other.acme.com' }, authorize);

      expect(authorize).toHaveBeenCalledOnce();
    });

    it('does not ask when the dialog re-submits what the row holds, takeover included', async () => {
      const authorize = vi.fn(async () => {});
      appsRepository.getAppByUrn.mockResolvedValue(row({ customDomain: 'old.acme.com', customDomainTakeover: true }));

      await service.authorizeCustomDomainChange(APP_URN, { customDomain: 'shop.acme.com', customDomainTakeover: true }, authorize);

      expect(authorize).not.toHaveBeenCalled();
    });

    it('reads nothing for a form that says nothing about custom domains', async () => {
      const authorize = vi.fn(async () => {});

      await service.authorizeCustomDomainChange(APP_URN, { customDomainTakeover: true }, authorize);

      expect(appsRepository.getAppByUrn).not.toHaveBeenCalled();
      expect(authorize).not.toHaveBeenCalled();
    });

    it('asks when re-recording a binding would cancel a move another app is waiting on', async () => {
      const authorize = vi.fn(async () => {});
      appsRepository.getAppByUrn.mockResolvedValue(row({ customDomainIntent: null }));
      appsRepository.hasCustomDomainIntentElsewhere.mockResolvedValue(true);

      await service.authorizeCustomDomainChange(APP_URN, { customDomain: 'shop.acme.com' }, authorize);

      expect(appsRepository.hasCustomDomainIntentElsewhere).toHaveBeenCalledWith(7, 'shop.acme.com');
      expect(authorize).toHaveBeenCalledOnce();
    });

    it('does not ask for that re-submission when no other app is waiting', async () => {
      const authorize = vi.fn(async () => {});
      appsRepository.getAppByUrn.mockResolvedValue(row({ customDomainIntent: null }));
      appsRepository.hasCustomDomainIntentElsewhere.mockResolvedValue(false);

      await service.authorizeCustomDomainChange(APP_URN, { customDomain: 'shop.acme.com' }, authorize);

      expect(authorize).not.toHaveBeenCalled();
    });

    it('looks for another app waiting only when the save would otherwise change nothing', async () => {
      appsRepository.getAppByUrn.mockResolvedValue(row());

      // A different domain is a change whatever else is true, so it costs no query.
      await service.authorizeCustomDomainChange(
        APP_URN,
        { customDomain: 'other.acme.com' },
        vi.fn(async () => {}),
      );
      expect(appsRepository.hasCustomDomainIntentElsewhere).not.toHaveBeenCalled();

      await service.authorizeCustomDomainChange(
        APP_URN,
        { customDomain: 'shop.acme.com' },
        vi.fn(async () => {}),
      );
      expect(appsRepository.hasCustomDomainIntentElsewhere).toHaveBeenCalledWith(7, 'shop.acme.com');
    });

    it('asks when re-saving its own choice would take it from another app holding the same one', async () => {
      // Two rows can hold one intent after a failed exclusivity write; the claim on this save would wipe the other.
      const authorize = vi.fn(async () => {});
      appsRepository.getAppByUrn.mockResolvedValue(row());
      appsRepository.hasCustomDomainIntentElsewhere.mockResolvedValue(true);

      await service.authorizeCustomDomainChange(APP_URN, { customDomain: 'shop.acme.com' }, authorize);

      expect(authorize).toHaveBeenCalledOnce();
    });

    it('refuses a release of a binding the dialog never showed before asking for any role', async () => {
      const authorize = vi.fn(async () => {});
      appsRepository.getAppByUrn.mockResolvedValue(row());

      await expect(service.authorizeCustomDomainChange(APP_URN, { customDomain: '', customDomainExpected: '' }, authorize)).rejects.toMatchObject({
        message: 'APP_ERROR_CUSTOM_DOMAIN_RELEASE_STALE',
        status: 409,
      });
      expect(authorize).not.toHaveBeenCalled();
    });

    it('asks for a release of the binding the dialog showed', async () => {
      const authorize = vi.fn(async () => {});
      appsRepository.getAppByUrn.mockResolvedValue(row());

      await service.authorizeCustomDomainChange(APP_URN, { customDomain: '', customDomainExpected: 'shop.acme.com' }, authorize);

      expect(authorize).toHaveBeenCalledOnce();
    });

    it('takes an app not installed yet to change something only by asking for a domain', async () => {
      const authorize = vi.fn(async () => {});
      appsRepository.getAppByUrn.mockResolvedValue(null as any);

      await service.authorizeCustomDomainChange(APP_URN, { customDomain: '' }, authorize);
      expect(authorize).not.toHaveBeenCalled();

      await service.authorizeCustomDomainChange(APP_URN, { customDomain: 'shop.acme.com' }, authorize);
      expect(authorize).toHaveBeenCalledOnce();
    });

    it('lets a refusal through to the caller', async () => {
      appsRepository.getAppByUrn.mockResolvedValue(row());
      const authorize = vi.fn(async () => {
        throw new Error('CUSTOM_DOMAIN_ROLE_REQUIRED');
      });

      await expect(service.authorizeCustomDomainChange(APP_URN, { customDomain: 'other.acme.com' }, authorize)).rejects.toThrow(
        'CUSTOM_DOMAIN_ROLE_REQUIRED',
      );
    });
  });

  describe('custom domain reconciliation', () => {
    const REGISTRATION = {
      id: 'org-1',
      slug: 'acme',
      hubSubdomain: 'core2-acme',
      tunnelId: 'tunnel-123',
      tunnelToken: 'token',
    };

    const CONFIG = {
      userSettings: { domain: 'companionintelligence.com', localDomain: 'ci.lan' },
      localDomain: 'ci.lan',
      domain: 'companionintelligence.com',
    };

    /** The platform hostname Companion Portal composes for the app below. */
    const TARGET = 'comfyui-core2-acme.companionintelligence.com';

    const runningComfy = (overrides: Record<string, unknown> = {}) => ({
      id: 7,
      appName: 'comfyui',
      appStoreSlug: 'ci-marketplace',
      localSubdomain: 'comfyui',
      exposedLocal: true,
      exposureMode: 'cloudflare',
      openPort: false,
      status: 'running',
      port: 80,
      customDomain: null,
      ...overrides,
    });

    beforeEach(() => {
      registrationService.getDeviceRegistrationInfo.mockResolvedValue(REGISTRATION as any);
      configService.getConfig.mockReturnValue(CONFIG as any);
    });

    /*
     * An empty answer while apps hold domains is believed only once it has held
     * for a minute across a second sync (R2-PORTALMISC-5). The tests that call
     * this are about what happens once it IS believed, so they start a minute
     * into that run; the confirmation itself has its own block below.
     */
    const emptyAnswerAlreadyConfirmed = () => {
      (exposureSyncService as any).emptyCustomDomainsSince = Date.now() - 61_000;
    };

    it('binds a delivered custom domain to the app it aliases and asks for a restart', async () => {
      appsRepository.getApps.mockResolvedValue([runningComfy()] as any);
      cloudflareClientService.syncState.mockResolvedValue({
        ok: true,
        failed: [],
        failures: [],
        synced: 1,
        customDomains: [{ id: 'cd_1', domain: 'comfy.acme.com', targetHostname: TARGET }],
      });

      await service.triggerCloudflareSync();

      expect(appsRepository.updateAppByIdIfStatus).toHaveBeenCalledWith(7, 'running', { customDomain: 'comfy.acme.com', pendingRestart: true });
      // Flagged, never recreated: a background heartbeat must not take a running
      // app down under the user.
      // No third argument: that publishes to `app:<urn>`, a topic nothing
      // subscribes to, so the badge would never appear without a reload.
      expect(sseService.emit).toHaveBeenCalledWith('app', { event: 'custom_domain_changed', appUrn: 'comfyui:ci-marketplace' });
    });

    it('binds nothing when two apps answer on one platform hostname', async () => {
      /*
       * R2-HUBDOMAINS-2, the delivery half. `ComfyUI` and `comfyui` are two rows
       * that compose one hostname, and CI-Cloud attributes a delivered domain by
       * hostname rather than by app — so `byTarget.get(target)` matches both rows
       * and neither attribution is better than the other. The wrong half of that
       * guess writes the customer's `custom_domain` onto an app it was never
       * bound to, which then emits `APP_PUBLIC_URL=https://comfy.acme.com`,
       * receives it as `X-Forwarded-Host` and signs OAuth redirects for it.
       *
       * The conservative rule is the one the mirror-image case already uses (one
       * domain against two targets): bind none, and leave each app on whatever it
       * is already serving.
       */
      appsRepository.getApps.mockResolvedValue([runningComfy(), runningComfy({ id: 8, appName: 'dozzle', localSubdomain: 'ComfyUI' })] as any);
      cloudflareClientService.syncState.mockResolvedValue({
        ok: true,
        failed: [],
        failures: [],
        synced: 2,
        customDomains: [{ id: 'cd_1', domain: 'comfy.acme.com', targetHostname: TARGET }],
      });

      await service.triggerCloudflareSync();

      expect(appsRepository.updateAppByIdIfStatus).not.toHaveBeenCalled();
    });

    it('holds a contested app on the hostname it is already serving rather than unbinding it', async () => {
      // Holding still means exactly that: the app that legitimately holds the
      // domain does not lose it because a second app appeared on its hostname.
      appsRepository.getApps.mockResolvedValue([
        runningComfy({ customDomain: 'comfy.acme.com' }),
        runningComfy({ id: 8, appName: 'dozzle', localSubdomain: 'ComfyUI' }),
      ] as any);
      cloudflareClientService.syncState.mockResolvedValue({ ok: true, failed: [], failures: [], synced: 2, customDomains: [] });

      await service.triggerCloudflareSync();

      expect(appsRepository.updateAppByIdIfStatus).not.toHaveBeenCalled();
    });

    it('names both hostnames, the CI-Cloud record and the cause in an audit line when it binds', async () => {
      appsRepository.getApps.mockResolvedValue([runningComfy()] as any);
      cloudflareClientService.syncState.mockResolvedValue({
        ok: true,
        failed: [],
        failures: [],
        synced: 1,
        customDomains: [{ id: 'cd_1', domain: 'comfy.acme.com', targetHostname: TARGET }],
      });

      await service.triggerCloudflareSync();

      expect(logger.info).toHaveBeenCalledWith(
        'custom_domain_audit app=comfyui:ci-marketplace previous=none next=comfy.acme.com previousPortalRowId=none nextPortalRowId=cd_1 cause=ci-cloud',
      );
    });

    it("audits a binding dropped by the app's own routing settings as such", async () => {
      appsRepository.getApps.mockResolvedValue([runningComfy({ customDomain: 'comfy.acme.com', openPort: true })] as any);
      cloudflareClientService.syncState.mockResolvedValue({ ok: true, failed: [], failures: [], synced: 1, customDomains: [] });

      await service.triggerCloudflareSync();

      expect(logger.info).toHaveBeenCalledWith(
        'custom_domain_audit app=comfyui:ci-marketplace previous=comfy.acme.com next=none previousPortalRowId=unknown nextPortalRowId=none cause=settings',
      );
    });

    describe('an empty answer while apps still hold domains (R2-PORTALMISC-5)', () => {
      const emptyAnswer = { ok: true, failed: [], failures: [], synced: 1, customDomains: [] } as any;
      let now: number;

      beforeEach(() => {
        now = 1_700_000_000_000;
        vi.spyOn(Date, 'now').mockImplementation(() => now);
        appsRepository.getApps.mockResolvedValue([runningComfy({ customDomain: 'comfy.acme.com' })] as any);
        cloudflareClientService.syncState.mockResolvedValue(emptyAnswer);
      });

      it('changes nothing on the first one', async () => {
        await service.triggerCloudflareSync();

        expect(appsRepository.updateAppByIdIfStatus).not.toHaveBeenCalled();
      });

      it('still changes nothing when a second one follows within the minute', async () => {
        await service.triggerCloudflareSync();
        now += 30_000;
        await service.triggerCloudflareSync();

        expect(appsRepository.updateAppByIdIfStatus).not.toHaveBeenCalled();
      });

      it('unbinds once a sync at least a minute later says the same', async () => {
        await service.triggerCloudflareSync();
        now += 61_000;
        await service.triggerCloudflareSync();

        expect(appsRepository.updateAppByIdIfStatus).toHaveBeenCalledWith(7, 'running', { customDomain: null, pendingRestart: true });
      });

      it('does not start the minute on answers that were not about the app holding the domain', async () => {
        // A failed install, so absent from the payload: an empty answer is exactly what CI-Cloud should say.
        const domainless = runningComfy({ id: 8, appName: 'immich', localSubdomain: 'immich' });
        appsRepository.getApps.mockResolvedValue([runningComfy({ customDomain: 'comfy.acme.com', status: 'install_failed' }), domainless] as any);
        await service.triggerCloudflareSync();
        now += 61_000;

        // Running again: the first empty answer about it is only the first.
        appsRepository.getApps.mockResolvedValue([runningComfy({ customDomain: 'comfy.acme.com' }), domainless] as any);
        await service.triggerCloudflareSync();

        expect(appsRepository.updateAppByIdIfStatus).not.toHaveBeenCalled();
      });

      it('starts counting again after an answer that delivers the domain', async () => {
        await service.triggerCloudflareSync();
        now += 30_000;
        cloudflareClientService.syncState.mockResolvedValueOnce({
          ...emptyAnswer,
          customDomains: [{ id: 'cd_1', domain: 'comfy.acme.com', targetHostname: TARGET }],
        });
        await service.triggerCloudflareSync();
        now += 31_000;
        await service.triggerCloudflareSync();

        expect(appsRepository.updateAppByIdIfStatus).not.toHaveBeenCalled();
      });
    });

    it('is idempotent once the binding is already stored', async () => {
      appsRepository.getApps.mockResolvedValue([runningComfy({ customDomain: 'comfy.acme.com' })] as any);
      cloudflareClientService.syncState.mockResolvedValue({
        ok: true,
        failed: [],
        failures: [],
        synced: 1,
        customDomains: [{ id: 'cd_1', domain: 'comfy.acme.com', targetHostname: TARGET }],
      });

      await service.triggerCloudflareSync();

      // Re-flagging on every heartbeat would leave the badge stuck on forever.
      expect(appsRepository.updateAppByIdIfStatus).not.toHaveBeenCalled();
    });

    it('unbinds an app CI-Cloud no longer reports as wired', async () => {
      appsRepository.getApps.mockResolvedValue([runningComfy({ customDomain: 'comfy.acme.com' })] as any);
      cloudflareClientService.syncState.mockResolvedValue({ ok: true, failed: [], failures: [], synced: 1, customDomains: [] });

      emptyAnswerAlreadyConfirmed();
      await service.triggerCloudflareSync();

      expect(appsRepository.updateAppByIdIfStatus).toHaveBeenCalledWith(7, 'running', { customDomain: null, pendingRestart: true });
    });

    /**
     * Resolves the lifecycle service the reconcile reaches for through the
     * (mocked) ModuleRef so the revert path can be observed.
     */
    const stubLifecycleForRevert = () => {
      const restartApp = vi.fn().mockResolvedValue({ requestId: 'req-1' });
      vi.mocked((exposureSyncService as any).moduleRef.get).mockReturnValue({ restartApp });
      return restartApp;
    };

    it('restarts a running app whose custom domain was removed', async () => {
      // Clearing the row is not enough: the container's Traefik middleware still
      // injects the removed hostname as X-Forwarded-Host, so the app redirects
      // every visitor to a name that no longer resolves — including visitors who
      // arrived on its platform hostname. Only recreating it clears that label.
      const restartApp = stubLifecycleForRevert();
      appsRepository.getApps.mockResolvedValue([runningComfy({ customDomain: 'comfy.acme.com' })] as any);
      cloudflareClientService.syncState.mockResolvedValue({ ok: true, failed: [], failures: [], synced: 1, customDomains: [] });

      emptyAnswerAlreadyConfirmed();
      await service.triggerCloudflareSync();

      expect(restartApp).toHaveBeenCalledWith({
        appUrn: 'comfyui:ci-marketplace',
        skipPull: true,
        actor: { kind: 'system', reason: 'custom-domain-revert' },
      });
    });

    it('restarts a running app whose custom domain was re-pointed to another name', async () => {
      // A re-point is the same fault as a disconnect from the app's side: the
      // container is still forwarding the hostname that went away.
      const restartApp = stubLifecycleForRevert();
      appsRepository.getApps.mockResolvedValue([runningComfy({ customDomain: 'old.acme.com' })] as any);
      cloudflareClientService.syncState.mockResolvedValue({
        ok: true,
        failed: [],
        failures: [],
        synced: 1,
        customDomains: [{ id: 'cd_1', domain: 'new.acme.com', targetHostname: TARGET }],
      });

      await service.triggerCloudflareSync();

      expect(appsRepository.updateAppByIdIfStatus).toHaveBeenCalledWith(7, 'running', { customDomain: 'new.acme.com', pendingRestart: true });
      expect(restartApp).toHaveBeenCalledWith({
        appUrn: 'comfyui:ci-marketplace',
        skipPull: true,
        actor: { kind: 'system', reason: 'custom-domain-revert' },
      });
    });

    it('restarts an app at most once per cooldown when CI-Cloud keeps changing its mind', async () => {
      // The row is written before the restart, so a settled Portal never asks
      // twice. An unsettled one must not recreate the container on every tick of
      // the periodic sync.
      const restartApp = stubLifecycleForRevert();
      // The row keeps reading as bound, so every pass sees the same unbind to make.
      appsRepository.getApps.mockResolvedValue([runningComfy({ customDomain: 'comfy.acme.com' })] as any);
      cloudflareClientService.syncState.mockResolvedValue({ ok: true, failed: [], failures: [], synced: 1, customDomains: [] });

      emptyAnswerAlreadyConfirmed();
      await service.triggerCloudflareSync();
      await service.triggerCloudflareSync();

      expect(restartApp).toHaveBeenCalledTimes(1);
    });

    it('does not restart an app that stopped being publicly routed', async () => {
      // The binding falls away here because a settings save turned public
      // exposure off — and `updateAppConfig` awaits this sync before firing its
      // own restart. Restarting from here too would recreate the container twice
      // for one save.
      const restartApp = stubLifecycleForRevert();
      appsRepository.getApps.mockResolvedValue([runningComfy({ exposedLocal: false, exposureMode: 'local', customDomain: 'comfy.acme.com' })] as any);
      cloudflareClientService.syncState.mockResolvedValue({ ok: true, failed: [], failures: [], synced: 0, customDomains: [] });

      await service.triggerCloudflareSync();

      expect(appsRepository.updateAppByIdIfStatus).toHaveBeenCalledWith(7, 'running', { customDomain: null, pendingRestart: true });
      expect(restartApp).not.toHaveBeenCalled();
    });

    it('leaves the restart to the caller when a config save drove the sync', async () => {
      // A subdomain rename moves the app's platform hostname out from under a
      // binding CI-Cloud still reports against the old target, so the reconcile
      // sees a lost hostname. `updateAppConfig` awaits this sync and then
      // restarts the app itself — recreating the container twice for one save.
      const restartApp = stubLifecycleForRevert();
      appsRepository.getApps.mockResolvedValue([runningComfy({ customDomain: 'comfy.acme.com' })] as any);
      cloudflareClientService.syncState.mockResolvedValue({
        ok: true,
        failed: [],
        failures: [],
        synced: 1,
        customDomains: [{ id: 'cd_1', domain: 'comfy.acme.com', targetHostname: 'comfyui-old-acme.companionintelligence.com' }],
      });

      await exposureSyncService.syncExposureAfterRoutingChange('comfyui:ci-marketplace' as AppUrn, true);

      expect(appsRepository.updateAppByIdIfStatus).toHaveBeenCalledWith(7, 'running', { customDomain: null, pendingRestart: true });
      expect(restartApp).not.toHaveBeenCalled();
    });

    it('does not restart when a custom domain is newly bound', async () => {
      // The bind direction is asymmetric: the app still works on its platform
      // hostname, so a background heartbeat must not take it down for it.
      const restartApp = stubLifecycleForRevert();
      appsRepository.getApps.mockResolvedValue([runningComfy()] as any);
      cloudflareClientService.syncState.mockResolvedValue({
        ok: true,
        failed: [],
        failures: [],
        synced: 1,
        customDomains: [{ id: 'cd_1', domain: 'comfy.acme.com', targetHostname: TARGET }],
      });

      await service.triggerCloudflareSync();

      expect(restartApp).not.toHaveBeenCalled();
    });

    it('does not restart an app that is not running when its binding is dropped', async () => {
      // Its next start regenerates the env, the Compose file and the Traefik
      // labels from the cleared row, so there is nothing to repair and nothing
      // to justify starting a container the user chose to stop.
      const restartApp = stubLifecycleForRevert();
      appsRepository.getApps.mockResolvedValue([
        runningComfy({ status: 'stopped', exposedLocal: false, exposureMode: 'local', customDomain: 'comfy.acme.com' }),
      ] as any);
      cloudflareClientService.syncState.mockResolvedValue({ ok: true, failed: [], failures: [], synced: 0, customDomains: [] });

      await service.triggerCloudflareSync();

      expect(appsRepository.updateAppByIdIfStatus).toHaveBeenCalledWith(7, 'stopped', { customDomain: null, pendingRestart: true });
      expect(restartApp).not.toHaveBeenCalled();
    });

    it('warns instead of throwing when the lifecycle service cannot be resolved', async () => {
      // `ModuleRef.get` throws for an unresolvable provider. A failed revert must
      // not unwind through the reconcile and relabel the whole sync as failed.
      vi.mocked((exposureSyncService as any).moduleRef.get).mockImplementation(() => {
        throw new Error('Nest could not find AppLifecycleService');
      });
      appsRepository.getApps.mockResolvedValue([runningComfy({ customDomain: 'comfy.acme.com' })] as any);
      cloudflareClientService.syncState.mockResolvedValue({ ok: true, failed: [], failures: [], synced: 1, customDomains: [] });

      emptyAnswerAlreadyConfirmed();
      await service.triggerCloudflareSync();

      expect(appsRepository.updateAppByIdIfStatus).toHaveBeenCalledWith(7, 'running', { customDomain: null, pendingRestart: true });
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('cihub public-web repair'));
    });

    it('retries a revert whose restart could not be dispatched', async () => {
      // The row is settled before the restart is asked for, so once a dispatch
      // fails no later reconcile ever looks at the app again — it would sit
      // forwarding a hostname the Hub has stopped serving until someone ran
      // `cihub public-web repair`.
      const restartApp = stubLifecycleForRevert();
      restartApp.mockRejectedValueOnce(new Error('queue unavailable'));
      appsRepository.getApps.mockResolvedValue([runningComfy({ customDomain: 'comfy.acme.com' })] as any);
      cloudflareClientService.syncState.mockResolvedValue({ ok: true, failed: [], failures: [], synced: 1, customDomains: [] });

      emptyAnswerAlreadyConfirmed();
      await service.triggerCloudflareSync();
      expect(restartApp).toHaveBeenCalledTimes(1);

      // The row now reads as unbound, so this pass has no change of its own to make.
      appsRepository.getApps.mockResolvedValue([runningComfy({ customDomain: null })] as any);
      await service.triggerCloudflareSync();

      expect(restartApp).toHaveBeenCalledTimes(2);
      expect(restartApp).toHaveBeenLastCalledWith({
        appUrn: 'comfyui:ci-marketplace',
        skipPull: true,
        actor: { kind: 'system', reason: 'custom-domain-revert' },
      });
    });

    it('defers the revert while the Hub is still asking CI-Cloud for that hostname', async () => {
      // A domain unbound from the app in the Portal while it stays connected to
      // the organization: `bindCustomDomainIntents` runs straight after this
      // reconcile and asks for it back, so bouncing the container here would
      // recreate an app that is about to be served on that exact hostname again.
      const restartApp = stubLifecycleForRevert();
      // The bind pass re-reads the rows the reconcile just wrote.
      appsRepository.getApps
        .mockResolvedValueOnce([runningComfy({ customDomain: 'comfy.acme.com', customDomainIntent: 'comfy.acme.com' })] as any)
        .mockResolvedValue([runningComfy({ customDomain: null, customDomainIntent: 'comfy.acme.com' })] as any);
      cloudflareClientService.syncState.mockResolvedValue({ ok: true, failed: [], failures: [], synced: 1, customDomains: [] });
      cloudflareClientService.fetchOrganizationCustomDomains.mockResolvedValue([
        { id: 'cd_1', domain: 'comfy.acme.com', state: 'active', bindable: true, targetHostname: null },
      ] as any);
      cloudflareClientService.bindCustomDomain.mockResolvedValue({ ok: true } as any);

      emptyAnswerAlreadyConfirmed();
      await service.triggerCloudflareSync();

      expect(appsRepository.updateAppByIdIfStatus).toHaveBeenCalledWith(7, 'running', { customDomain: null, pendingRestart: true });
      expect(cloudflareClientService.bindCustomDomain).toHaveBeenCalled();
      expect(restartApp).not.toHaveBeenCalled();
    });

    it.each([
      /*
       * Its Hub was deleted, so nobody holds it and any Hub may take it — but
       * nobody on this one confirmed taking it. (A CI-Cloud from before
       * CI-Portal#686 listed a domain live on a sibling Hub this way too.)
       */
      { bindable: true, logs: 'was not confirmed' },
      // Moved to a sibling Hub in the portal: CI-Cloud will not hand it back to this one, so the log names the portal.
      { bindable: false, logs: REMEDY },
    ])(
      'takes the deferred revert when the choice is given up, like every other terminal branch (bindable: $bindable)',
      async ({ bindable, logs }) => {
        /*
         * The reconcile held the revert back only because this Hub was still asking
         * CI-Cloud for the hostname the app had just lost. Giving the choice up
         * settles that question — but the container is still injecting that
         * hostname as `X-Forwarded-Host`, so leaving it running strands the app on
         * a name the Hub has stopped serving (CI-Hub#1207).
         */
        const restartApp = stubLifecycleForRevert();
        appsRepository.getApps
          .mockResolvedValueOnce([runningComfy({ customDomain: 'comfy.acme.com', customDomainIntent: 'comfy.acme.com' })] as any)
          .mockResolvedValue([runningComfy({ customDomain: null, customDomainIntent: 'comfy.acme.com' })] as any);
        cloudflareClientService.syncState.mockResolvedValue({ ok: true, failed: [], failures: [], synced: 1, customDomains: [] });
        cloudflareClientService.fetchOrganizationCustomDomains.mockResolvedValue([
          {
            id: 'cd_1',
            domain: 'comfy.acme.com',
            state: 'live',
            bindable,
            targetHostname: 'comfy-core9-acme.example.com',
            boundAppSlug: null,
            boundElsewhere: true,
          },
        ] as any);

        emptyAnswerAlreadyConfirmed();
        await service.triggerCloudflareSync();

        expect(cloudflareClientService.bindCustomDomain).not.toHaveBeenCalled();
        expect(appsRepository.updateAppById).toHaveBeenCalledWith(7, { customDomainIntent: null, customDomainTakeover: false });
        expect(restartApp).toHaveBeenCalledWith({
          appUrn: 'comfyui:ci-marketplace',
          skipPull: true,
          actor: { kind: 'system', reason: 'custom-domain-revert' },
        });
        expect(warnings().join('\n')).toContain(logs);
      },
    );

    it('refuses an unconfirmed move even when CI-Cloud has not given the domain a target yet', async () => {
      /*
       * `targetHostname` is absent while a bind is still settling, and the parser
       * NULLS one it cannot read rather than dropping the row. Gating the
       * confirmation on it meant a `boundElsewhere` row slipped past unconfirmed
       * on a payload hiccup.
       */
      appsRepository.getApps.mockResolvedValue([runningComfy({ customDomain: null, customDomainIntent: 'comfy.acme.com' })] as any);
      cloudflareClientService.syncState.mockResolvedValue({ ok: true, failed: [], failures: [], synced: 1, customDomains: [] });
      cloudflareClientService.fetchOrganizationCustomDomains.mockResolvedValue([
        { id: 'cd_1', domain: 'comfy.acme.com', state: 'live', bindable: true, targetHostname: null, boundAppSlug: null, boundElsewhere: true },
      ] as any);

      await service.triggerCloudflareSync();

      expect(cloudflareClientService.bindCustomDomain).not.toHaveBeenCalled();
      expect(appsRepository.updateAppById).toHaveBeenCalledWith(7, { customDomainIntent: null, customDomainTakeover: false });
    });

    it('performs the deferred revert once the bind pass gives the domain up', async () => {
      // Same start, but the organization no longer holds the domain. The choice is
      // now provably nonviable, and the app is still forwarding it — so the revert
      // the reconcile held back has to happen here (CI-Hub#1207).
      const restartApp = stubLifecycleForRevert();
      appsRepository.getApps
        .mockResolvedValueOnce([runningComfy({ customDomain: 'comfy.acme.com', customDomainIntent: 'comfy.acme.com' })] as any)
        .mockResolvedValue([runningComfy({ customDomain: null, customDomainIntent: 'comfy.acme.com' })] as any);
      cloudflareClientService.syncState.mockResolvedValue({ ok: true, failed: [], failures: [], synced: 1, customDomains: [] });
      cloudflareClientService.fetchOrganizationCustomDomains.mockResolvedValue([] as any);

      emptyAnswerAlreadyConfirmed();
      await service.triggerCloudflareSync();

      // The confirmation goes with the choice: an answer about a domain the
      // organization no longer holds cannot authorize a later move.
      expect(appsRepository.updateAppById).toHaveBeenCalledWith(7, { customDomainIntent: null, customDomainTakeover: false });
      expect(restartApp).toHaveBeenCalledWith({
        appUrn: 'comfyui:ci-marketplace',
        skipPull: true,
        actor: { kind: 'system', reason: 'custom-domain-revert' },
      });
    });

    it('does not recreate every public app when the Hub identity moves', async () => {
      // `toPublicHostname` is composed from the org slug, Hub subdomain and default
      // public domain. When one of those moves, every app on a custom domain misses
      // the join in the same pass. CI-Cloud still reports both domains — against the
      // hostnames this Hub no longer composes — which is what separates an identity
      // change from a disconnect. Recreating them all would be worse than the drift.
      const restartApp = stubLifecycleForRevert();
      appsRepository.getApps.mockResolvedValue([
        runningComfy({ customDomain: 'comfy.acme.com' }),
        runningComfy({ id: 8, appName: 'wordpress', localSubdomain: 'wordpress', customDomain: 'blog.acme.com' }),
      ] as any);
      cloudflareClientService.syncState.mockResolvedValue({
        ok: true,
        failed: [],
        failures: [],
        synced: 2,
        customDomains: [
          { id: 'cd_1', domain: 'comfy.acme.com', targetHostname: 'comfyui-oldhub-acme.companionintelligence.com' },
          { id: 'cd_2', domain: 'blog.acme.com', targetHostname: 'wordpress-oldhub-acme.companionintelligence.com' },
        ],
      });

      await service.triggerCloudflareSync();

      expect(appsRepository.updateAppByIdIfStatus).toHaveBeenCalledWith(7, 'running', { customDomain: null, pendingRestart: true });
      expect(appsRepository.updateAppByIdIfStatus).toHaveBeenCalledWith(8, 'running', { customDomain: null, pendingRestart: true });
      expect(restartApp).not.toHaveBeenCalled();
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('public identity changing'));
    });

    it('restarts every app when several domains are genuinely disconnected at once', async () => {
      // An empty payload is CI-Cloud saying "this device has none" — the unbind
      // instruction, once confirmed. Disconnecting two domains inside one five-minute poll is
      // ordinary, so a count threshold would be the wrong shape of guard here.
      const restartApp = stubLifecycleForRevert();
      appsRepository.getApps.mockResolvedValue([
        runningComfy({ customDomain: 'comfy.acme.com' }),
        runningComfy({ id: 8, appName: 'wordpress', localSubdomain: 'wordpress', customDomain: 'blog.acme.com' }),
      ] as any);
      cloudflareClientService.syncState.mockResolvedValue({ ok: true, failed: [], failures: [], synced: 2, customDomains: [] });

      emptyAnswerAlreadyConfirmed();
      await service.triggerCloudflareSync();

      expect(restartApp).toHaveBeenCalledWith({
        appUrn: 'comfyui:ci-marketplace',
        skipPull: true,
        actor: { kind: 'system', reason: 'custom-domain-revert' },
      });
      expect(restartApp).toHaveBeenCalledWith({
        appUrn: 'wordpress:ci-marketplace',
        skipPull: true,
        actor: { kind: 'system', reason: 'custom-domain-revert' },
      });
    });

    it('restarts an app whose domain was re-pointed to a sibling app on this Hub', async () => {
      // The domain is still delivered, but against the sibling's target, which IS
      // matched — so this app really is stranded and must be recreated. Only a
      // domain delivered against a target no app here answers means the Hub's own
      // identity moved.
      const restartApp = stubLifecycleForRevert();
      appsRepository.getApps.mockResolvedValue([
        runningComfy({ customDomain: 'comfy.acme.com' }),
        runningComfy({ id: 8, appName: 'wordpress', localSubdomain: 'wordpress', customDomain: null }),
      ] as any);
      cloudflareClientService.syncState.mockResolvedValue({
        ok: true,
        failed: [],
        failures: [],
        synced: 2,
        customDomains: [{ id: 'cd_1', domain: 'comfy.acme.com', targetHostname: 'wordpress-core2-acme.companionintelligence.com' }],
      });

      await service.triggerCloudflareSync();

      expect(restartApp).toHaveBeenCalledWith({
        appUrn: 'comfyui:ci-marketplace',
        skipPull: true,
        actor: { kind: 'system', reason: 'custom-domain-revert' },
      });
    });

    it('changes nothing when CI-Cloud predates custom domains', async () => {
      appsRepository.getApps.mockResolvedValue([runningComfy({ customDomain: 'comfy.acme.com' })] as any);
      // No `customDomains` key at all — every Portal released before the feature.
      cloudflareClientService.syncState.mockResolvedValue({ ok: true, failed: [], failures: [], synced: 1 });

      await service.triggerCloudflareSync();

      expect(appsRepository.updateAppByIdIfStatus).not.toHaveBeenCalled();
    });

    it('leaves a stopped app bound rather than flapping it off and back on', async () => {
      // A stopped app stays in the sync payload, so Companion Portal keeps its ingress rule and
      // reports its domain as delivered. Unbinding on stop would regenerate its env without the
      // custom hostname on start, and demand a second restart right after.
      appsRepository.getApps.mockResolvedValue([runningComfy({ status: 'stopped', customDomain: 'comfy.acme.com' })] as any);
      cloudflareClientService.syncState.mockResolvedValue({
        ok: true,
        failed: [],
        failures: [],
        synced: 1,
        customDomains: [{ id: 'cd_1', domain: 'comfy.acme.com', targetHostname: TARGET }],
      });

      await service.triggerCloudflareSync();

      expect(appsRepository.updateAppByIdIfStatus).not.toHaveBeenCalled();
    });

    it('keeps a stopped app in the payload, so Companion Portal keeps its public DNS record', async () => {
      // Left out, its record was deleted and its address gave a DNS error instead of the Hub's
      // page for a stopped app. An app being uninstalled still goes.
      appsRepository.getApps.mockResolvedValue([
        runningComfy({ status: 'stopped' }),
        runningComfy({ id: 8, appName: 'wordpress', localSubdomain: 'wordpress', status: 'stopping' }),
        runningComfy({ id: 9, appName: 'immich', localSubdomain: 'immich', status: 'uninstalling' }),
      ] as any);
      cloudflareClientService.syncState.mockResolvedValue({ ok: true, failed: [], failures: [], synced: 2, customDomains: [] });

      await service.triggerCloudflareSync();

      const published = (cloudflareClientService.syncState.mock.calls.at(-1)?.[1] ?? []) as Array<{ name: string }>;
      expect(published.map((entry) => entry.name)).toEqual(expect.arrayContaining(['comfyui', 'wordpress']));
      expect(published.map((entry) => entry.name)).not.toContain('immich');
    });

    it.each(['updating', 'resetting', 'backing_up', 'restoring'])('keeps an app in the payload while it is %s', async (status) => {
      // A sync in that window (the five-minute poll, another app's Start) deleted the record of an
      // app whose backup or update had its containers down, while Traefik kept its route to the page.
      appsRepository.getApps.mockResolvedValue([runningComfy({ status })] as any);
      cloudflareClientService.syncState.mockResolvedValue({ ok: true, failed: [], failures: [], synced: 1, customDomains: [] });

      await service.triggerCloudflareSync();

      const published = (cloudflareClientService.syncState.mock.calls.at(-1)?.[1] ?? []) as Array<{ name: string }>;
      expect(published.map((entry) => entry.name)).toContain('comfyui');
    });

    it.each(['installing', 'install_failed', 'missing', 'uninstalling'])('leaves an app out of the payload while it is %s', async (status) => {
      appsRepository.getApps.mockResolvedValue([runningComfy({ status })] as any);
      cloudflareClientService.syncState.mockResolvedValue({ ok: true, failed: [], failures: [], synced: 0, customDomains: [] });

      await service.triggerCloudflareSync();

      const published = (cloudflareClientService.syncState.mock.calls.at(-1)?.[1] ?? []) as Array<{ name: string }>;
      expect(published.map((entry) => entry.name)).not.toContain('comfyui');
    });

    it('drops the binding of an app that no longer publishes a public route', async () => {
      appsRepository.getApps.mockResolvedValue([
        runningComfy({ status: 'stopped', exposedLocal: false, exposureMode: 'local', customDomain: 'comfy.acme.com' }),
      ] as any);
      cloudflareClientService.syncState.mockResolvedValue({ ok: true, failed: [], failures: [], synced: 0, customDomains: [] });

      await service.triggerCloudflareSync();

      // Durable configuration, not a transient absence from one payload. The write is
      // conditional on the status the reconcile saw, so a command that claims the app
      // mid-sync wins instead of having its env silently contradicted.
      expect(appsRepository.updateAppByIdIfStatus).toHaveBeenCalledWith(7, 'stopped', { customDomain: null, pendingRestart: true });
    });

    it('does not unbind on a failed sync', async () => {
      appsRepository.getApps.mockResolvedValue([runningComfy({ customDomain: 'comfy.acme.com' })] as any);
      cloudflareClientService.syncState.mockResolvedValue({
        ok: false,
        failed: [],
        failures: [],
        synced: 0,
        errorMessage: 'Portal unreachable',
      });

      await service.triggerCloudflareSync();

      expect(appsRepository.updateAppByIdIfStatus).not.toHaveBeenCalled();
    });

    it('does not unbind an app left out of the payload that merely shares an app name with a running one', async () => {
      // `app` is unique on (app_name, app_store_slug), so two stores can both
      // ship an app called `comfyui`. The sync payload carries only the NAME.
      appsRepository.getApps.mockResolvedValue([
        runningComfy({ id: 7, appStoreSlug: 'ci-marketplace', localSubdomain: 'comfyui' }),
        runningComfy({ id: 8, appStoreSlug: 'other-store', localSubdomain: 'comfyui-alt', status: 'install_failed', customDomain: 'art.acme.com' }),
      ] as any);
      cloudflareClientService.syncState.mockResolvedValue({
        ok: true,
        failed: [],
        failures: [],
        synced: 1,
        customDomains: [{ id: 'cd_1', domain: 'comfy.acme.com', targetHostname: TARGET }],
      });

      await service.triggerCloudflareSync();

      // The running one binds...
      expect(appsRepository.updateAppByIdIfStatus).toHaveBeenCalledWith(7, 'running', { customDomain: 'comfy.acme.com', pendingRestart: true });
      // ...and the failed one, which was never in the payload, keeps its domain.
      expect(appsRepository.updateAppByIdIfStatus).not.toHaveBeenCalledWith(8, expect.anything(), expect.anything());
    });

    it('matches the target hostname case-insensitively', async () => {
      // The Hub composes its side of the join from slugs it stores VERBATIM, and
      // a rename can leave uppercase in them; Companion Portal's side is already
      // lowercased by the wire parser. Without normalization the two never match
      // and the whole feature is a silent no-op for that org.
      registrationService.getDeviceRegistrationInfo.mockResolvedValue({ ...REGISTRATION, slug: 'ACME', hubSubdomain: 'Core2-ACME' } as any);
      appsRepository.getApps.mockResolvedValue([runningComfy({ localSubdomain: 'ComfyUI' })] as any);
      cloudflareClientService.syncState.mockResolvedValue({
        ok: true,
        failed: [],
        failures: [],
        synced: 1,
        customDomains: [{ id: 'cd_1', domain: 'comfy.acme.com', targetHostname: TARGET }],
      });

      await service.triggerCloudflareSync();

      expect(appsRepository.updateAppByIdIfStatus).toHaveBeenCalledWith(7, 'running', { customDomain: 'comfy.acme.com', pendingRestart: true });
    });

    it('leaves a bound app alone when the payload could not be parsed', async () => {
      appsRepository.getApps.mockResolvedValue([runningComfy({ customDomain: 'comfy.acme.com' })] as any);
      // Every row unusable — a Companion Portal whose wire shape drifted. Reading that as
      // "none delivered" would unbind every app on a custom hostname fleet-wide.
      cloudflareClientService.syncState.mockResolvedValue({ ok: true, failed: [], failures: [], synced: 1, customDomains: undefined });

      await service.triggerCloudflareSync();

      expect(appsRepository.updateAppByIdIfStatus).not.toHaveBeenCalled();
    });

    it('keeps the domain the app already serves on when a second alias appears', async () => {
      appsRepository.getApps.mockResolvedValue([runningComfy({ customDomain: 'zzz.acme.com' })] as any);
      cloudflareClientService.syncState.mockResolvedValue({
        ok: true,
        failed: [],
        failures: [],
        synced: 1,
        customDomains: [
          { id: 'cd_1', domain: 'zzz.acme.com', targetHostname: TARGET },
          { id: 'cd_2', domain: 'aaa.acme.com', targetHostname: TARGET },
        ],
      });

      await service.triggerCloudflareSync();

      // Moving to the lexicographically first name would break every OAuth
      // redirect_uri registered against the one it is already serving.
      expect(appsRepository.updateAppByIdIfStatus).not.toHaveBeenCalled();
    });

    it('does not bind an app served on an open host port', async () => {
      // `publishesCloudflarePublicRoute` admits it, but `generateEnvFile` treats
      // openPort as "not exposed" and emits no public identity at all — binding
      // would raise a restart badge for a restart that changes nothing.
      appsRepository.getApps.mockResolvedValue([runningComfy({ openPort: true })] as any);
      cloudflareClientService.syncState.mockResolvedValue({
        ok: true,
        failed: [],
        failures: [],
        synced: 1,
        customDomains: [{ id: 'cd_1', domain: 'comfy.acme.com', targetHostname: TARGET }],
      });

      await service.triggerCloudflareSync();

      expect(appsRepository.updateAppByIdIfStatus).not.toHaveBeenCalled();
    });

    it('defers the write while a lifecycle command is regenerating the env', async () => {
      // The sync runs from inside the restart command, which already wrote the
      // env. Binding now would be undone: settleCommandOutcome clears
      // pendingRestart when the command lands, leaving the row bound, the badge
      // clear and the env stale — and `next === current` never raises it again.
      appsRepository.getApps.mockResolvedValue([runningComfy({ status: 'restarting' })] as any);
      cloudflareClientService.syncState.mockResolvedValue({
        ok: true,
        failed: [],
        failures: [],
        synced: 1,
        customDomains: [{ id: 'cd_1', domain: 'comfy.acme.com', targetHostname: TARGET }],
      });

      await service.triggerCloudflareSync();

      expect(appsRepository.updateAppByIdIfStatus).not.toHaveBeenCalled();
    });

    it('leaves the row alone when a command claimed the app during the CI-Cloud round trip', async () => {
      // The status the deferral above checks is a SNAPSHOT taken before syncState,
      // which retries with backoff and can take seconds. A restart begun inside that
      // window is still `running` in the array, so the guard cannot see it. The write
      // is conditional on the status not having moved, and when it has, the row must
      // be left exactly as it was for the next sync to re-derive — otherwise
      // settleCommandOutcome clears the badge and `next === current` never raises it
      // again.
      appsRepository.getApps.mockResolvedValue([runningComfy()] as any);
      appsRepository.updateAppByIdIfStatus.mockResolvedValue(false);
      cloudflareClientService.syncState.mockResolvedValue({
        ok: true,
        failed: [],
        failures: [],
        synced: 1,
        customDomains: [{ id: 'cd_1', domain: 'comfy.acme.com', targetHostname: TARGET }],
      });

      await service.triggerCloudflareSync();

      expect(appsRepository.updateAppByIdIfStatus).toHaveBeenCalledWith(7, 'running', { customDomain: 'comfy.acme.com', pendingRestart: true });
      // No badge event for a write that did not land.
      expect(sseService.emit).not.toHaveBeenCalledWith('app', expect.objectContaining({ event: 'custom_domain_changed' }));
    });

    it('holds a live binding when CI-Cloud reports the same domain against two apps', async () => {
      // A rebind caught in flight. The domain is dropped from both targets, which
      // makes this app look like one whose target was never delivered — but for an
      // app ALREADY serving on that hostname the two are not the same instruction.
      // Unbinding here takes a live customer hostname off the air because a sibling
      // app briefly claimed the same name.
      appsRepository.getApps.mockResolvedValue([runningComfy({ customDomain: 'comfy.acme.com' })] as any);
      cloudflareClientService.syncState.mockResolvedValue({
        ok: true,
        failed: [],
        failures: [],
        synced: 1,
        customDomains: [
          { id: 'cd_1', domain: 'comfy.acme.com', targetHostname: TARGET },
          { id: 'cd_2', domain: 'comfy.acme.com', targetHostname: 'openwebui-core2-acme.companionintelligence.com' },
        ],
      });

      await service.triggerCloudflareSync();

      expect(appsRepository.updateAppByIdIfStatus).not.toHaveBeenCalled();
    });

    it('does not warn that a delivered domain matches no app when the app is merely stopped', async () => {
      // The warning means "Companion Portal wired a hostname no app on this Hub answers
      // for". An app that is here but absent from this payload is not that, and
      // telling the operator to check settings that are correct is how a working
      // feature looks broken.
      logger.warn.mockClear();
      appsRepository.getApps.mockResolvedValue([runningComfy({ status: 'stopped', customDomain: 'comfy.acme.com' })] as any);
      cloudflareClientService.syncState.mockResolvedValue({
        ok: true,
        failed: [],
        failures: [],
        synced: 0,
        customDomains: [{ id: 'cd_1', domain: 'comfy.acme.com', targetHostname: TARGET }],
      });

      await service.triggerCloudflareSync();

      expect(logger.warn.mock.calls.map(([line]) => String(line)).join('\n')).not.toContain('match no app on this Hub');
    });
  });

  describe('custom domain install-time intents', () => {
    const REGISTRATION = {
      id: 'org-1',
      slug: 'acme',
      hubSubdomain: 'core2-acme',
      tunnelId: 'tunnel-123',
      tunnelToken: 'token',
    };

    const CONFIG = {
      userSettings: { domain: 'companionintelligence.com', localDomain: 'ci.lan' },
      localDomain: 'ci.lan',
      domain: 'companionintelligence.com',
    };

    const TARGET = 'comfyui-core2-acme.companionintelligence.com';

    const wantsComfy = (overrides: Record<string, unknown> = {}) => ({
      id: 7,
      appName: 'comfyui',
      appStoreSlug: 'ci-marketplace',
      localSubdomain: 'comfyui',
      exposedLocal: true,
      exposureMode: 'cloudflare',
      openPort: false,
      status: 'running',
      port: 80,
      customDomain: null,
      customDomainIntent: 'comfy.acme.com',
      ...overrides,
    });

    /** A connected, verified, unbound domain — what a parked row looks like. */
    const parked = (overrides: Record<string, unknown> = {}) => ({
      id: 'cd_1',
      domain: 'comfy.acme.com',
      state: 'parked' as const,
      bindable: true,
      targetHostname: null,
      boundAppSlug: null,
      boundElsewhere: false,
      ...overrides,
    });

    beforeEach(() => {
      registrationService.getDeviceRegistrationInfo.mockResolvedValue(REGISTRATION as any);
      configService.getConfig.mockReturnValue(CONFIG as any);
      cloudflareClientService.syncState.mockResolvedValue({ ok: true, failed: [], failures: [], synced: 1, customDomains: [] });
      cloudflareClientService.bindCustomDomain.mockResolvedValue({ ok: true } as any);
    });

    it('asks CI-Cloud to wire the chosen domain once the app has been registered', async () => {
      appsRepository.getApps.mockResolvedValue([wantsComfy()] as any);
      cloudflareClientService.fetchOrganizationCustomDomains.mockResolvedValue([parked()] as any);

      await service.triggerCloudflareSync();

      // The domain's id and the app's SUBDOMAIN — never a hostname. Companion Portal
      // composes the target from rows it owns; a Hub that named one would be
      // asserting something it cannot know. The organization is named too: a
      // device can be registered to more than one, and Companion Portal refuses to guess.
      expect(cloudflareClientService.bindCustomDomain).toHaveBeenCalledWith('cd_1', 'comfyui', 'org-1');
      expect(cloudflareClientService.fetchOrganizationCustomDomains).toHaveBeenCalledWith('org-1');
    });

    it('never writes the binding itself — only a delivered sync may do that', async () => {
      /*
       * This is the safety property of the whole feature. A successful bind means
       * Companion Portal moved the alias; whether the tunnel answers for it is reported
       * by the NEXT sync. Writing `custom_domain` here would have the app emit
       * APP_PUBLIC_URL — and sign OAuth redirects — for a name that may not
       * resolve to this tunnel at all.
       */
      appsRepository.getApps.mockResolvedValue([wantsComfy()] as any);
      cloudflareClientService.fetchOrganizationCustomDomains.mockResolvedValue([parked()] as any);

      await service.triggerCloudflareSync();

      expect(appsRepository.updateAppById).not.toHaveBeenCalled();
    });

    it('costs nothing once the choice has been delivered', async () => {
      appsRepository.getApps.mockResolvedValue([wantsComfy({ customDomain: 'comfy.acme.com' })] as any);
      cloudflareClientService.syncState.mockResolvedValue({
        ok: true,
        failed: [],
        failures: [],
        synced: 1,
        customDomains: [{ id: 'cd_1', domain: 'comfy.acme.com', targetHostname: TARGET }],
      });

      await service.triggerCloudflareSync();

      // Not even the listing: this is the steady state for the life of the app,
      // on every heartbeat.
      expect(cloudflareClientService.fetchOrganizationCustomDomains).not.toHaveBeenCalled();
      expect(cloudflareClientService.bindCustomDomain).not.toHaveBeenCalled();
    });

    it('does not ask again while CI-Cloud already points the domain here', async () => {
      // Bound but not yet reported delivered — the ingress clone lands on the
      // next sync. Asking again spends a Cloudflare call per heartbeat.
      appsRepository.getApps.mockResolvedValue([wantsComfy()] as any);
      cloudflareClientService.fetchOrganizationCustomDomains.mockResolvedValue([parked({ state: 'live', targetHostname: TARGET })] as any);

      await service.triggerCloudflareSync();

      expect(cloudflareClientService.bindCustomDomain).not.toHaveBeenCalled();
    });

    it('waits, without complaining, while the domain is still verifying', async () => {
      appsRepository.getApps.mockResolvedValue([wantsComfy()] as any);
      cloudflareClientService.fetchOrganizationCustomDomains.mockResolvedValue([parked({ state: 'pending', bindable: false })] as any);

      await service.triggerCloudflareSync();

      expect(cloudflareClientService.bindCustomDomain).not.toHaveBeenCalled();
      // The choice survives: verification is a person finishing a DNS change in
      // their own zone, and it becomes bindable without anyone touching the Hub.
      expect(appsRepository.updateAppById).not.toHaveBeenCalled();
    });

    it('keeps the choice when CI-Cloud could not be asked at all', async () => {
      // An older Companion Portal, an unreachable one, or a payload that would not parse.
      // Clearing here would throw away a person's choice because a request failed.
      appsRepository.getApps.mockResolvedValue([wantsComfy()] as any);
      cloudflareClientService.fetchOrganizationCustomDomains.mockResolvedValue(undefined as any);

      await service.triggerCloudflareSync();

      expect(cloudflareClientService.bindCustomDomain).not.toHaveBeenCalled();
      expect(appsRepository.updateAppById).not.toHaveBeenCalled();
    });

    it('clears a choice naming a domain the organization no longer holds', async () => {
      // The listing IS the org's full set, so absence is a fact rather than a
      // gap — and a choice that can only fail forever is worse than none.
      appsRepository.getApps.mockResolvedValue([wantsComfy()] as any);
      cloudflareClientService.fetchOrganizationCustomDomains.mockResolvedValue([parked({ domain: 'other.acme.com' })] as any);

      await service.triggerCloudflareSync();

      // The confirmation goes with the choice: an answer about a domain the
      // organization no longer holds cannot authorize anything later.
      expect(appsRepository.updateAppById).toHaveBeenCalledWith(7, { customDomainIntent: null, customDomainTakeover: false });
      expect(cloudflareClientService.bindCustomDomain).not.toHaveBeenCalled();
    });

    it('clears the choice when CI-Cloud refuses the domain as unknown', async () => {
      appsRepository.getApps.mockResolvedValue([wantsComfy()] as any);
      cloudflareClientService.fetchOrganizationCustomDomains.mockResolvedValue([parked()] as any);
      cloudflareClientService.bindCustomDomain.mockResolvedValue({
        ok: false,
        status: 404,
        code: 'DOMAIN_NOT_FOUND',
        message: 'Domain not found',
      } as any);

      await service.triggerCloudflareSync();

      // The confirmation goes with the choice: an answer about a domain the
      // organization no longer holds cannot authorize anything later.
      expect(appsRepository.updateAppById).toHaveBeenCalledWith(7, { customDomainIntent: null, customDomainTakeover: false });
    });

    it('retries a refusal that can clear itself rather than discarding the choice', async () => {
      // The app's first sync can land after this pass, so Companion Portal legitimately
      // does not know it yet. Next heartbeat it will.
      appsRepository.getApps.mockResolvedValue([wantsComfy()] as any);
      cloudflareClientService.fetchOrganizationCustomDomains.mockResolvedValue([parked()] as any);
      cloudflareClientService.bindCustomDomain.mockResolvedValue({
        ok: false,
        status: 404,
        code: 'APPLICATION_NOT_FOUND',
        message: 'That application is not installed on this device yet',
      } as any);

      await service.triggerCloudflareSync();

      expect(appsRepository.updateAppById).not.toHaveBeenCalled();
    });

    it('never lets two apps chase the same domain', async () => {
      /*
       * This rule prevents a synchronization flap.
       *
       * A domain can serve exactly one app. Two apps both naming it as their
       * choice makes every sync a tug of war: whichever binds last takes it, the
       * delivery reconcile unbinds the loser, the loser becomes a candidate
       * again, and both apps are asked to restart — forever, on every heartbeat.
       *
       * The invariant is enforced where the choice is WRITTEN, so this can only
       * be reached by rows that predate it or a hand-edited database. The pass
       * still refuses to act on both, because a flap is worse than a stale row.
       */
      appsRepository.getApps.mockResolvedValue([wantsComfy(), wantsComfy({ id: 8, appName: 'comfyui-alt', localSubdomain: 'comfyui-alt' })] as any);
      cloudflareClientService.fetchOrganizationCustomDomains.mockResolvedValue([parked()] as any);

      await service.triggerCloudflareSync();

      expect(cloudflareClientService.bindCustomDomain).toHaveBeenCalledTimes(1);
      // Deterministic, not arbitrary: the same app wins every pass, so the
      // binding settles instead of oscillating between them.
      expect(cloudflareClientService.bindCustomDomain).toHaveBeenCalledWith('cd_1', 'comfyui', 'org-1');
    });

    it('does not ask for an app CI-Cloud was never told about', async () => {
      // Its install failed, so it is not in this sync's payload. Companion Portal cannot wire a
      // domain to an app it was not asked about, so the choice waits.
      appsRepository.getApps.mockResolvedValue([wantsComfy({ status: 'install_failed' })] as any);

      await service.triggerCloudflareSync();

      expect(cloudflareClientService.fetchOrganizationCustomDomains).not.toHaveBeenCalled();
      expect(appsRepository.updateAppById).not.toHaveBeenCalled();
    });

    it('does not ask for an app that emits no public identity', async () => {
      appsRepository.getApps.mockResolvedValue([wantsComfy({ openPort: true })] as any);

      await service.triggerCloudflareSync();

      expect(cloudflareClientService.fetchOrganizationCustomDomains).not.toHaveBeenCalled();
    });

    it('does nothing at all when the sync itself failed', async () => {
      appsRepository.getApps.mockResolvedValue([wantsComfy()] as any);
      cloudflareClientService.syncState.mockResolvedValue({ ok: false, failed: [], failures: [], synced: 0 } as any);

      await service.triggerCloudflareSync();

      expect(cloudflareClientService.fetchOrganizationCustomDomains).not.toHaveBeenCalled();
    });

    /*
     * ── MOVING A DOMAIN OFF WHATEVER IS SERVING IT ─────────────────────────
     *
     * CI-Engineering#208, defects 3 and 4. The pass read `bindable` and
     * `targetHostname` and nothing else, so a domain live on a sibling Hub was
     * retargeted by a background heartbeat with no confirmation anywhere — and
     * an operator re-pointing a domain in the portal had it taken straight back
     * on the Hub's next sync, indefinitely.
     *
     * `servingElsewhere()` is still `bindable`: a row whose Hub was deleted,
     * which any Hub may take once somebody confirms (and how a CI-Cloud from
     * before CI-Portal#686 listed a domain live on a sibling Hub). A domain
     * another Hub holds today is `bindable: false`; see the block after this one.
     */
    const servingElsewhere = (overrides: Record<string, unknown> = {}) =>
      parked({
        state: 'live',
        targetHostname: 'grafana-core9-acme.companionintelligence.com',
        boundAppSlug: null,
        boundElsewhere: true,
        ...overrides,
      });

    it('refuses to move a domain no device holds any more without a confirmation, and clears the choice', async () => {
      appsRepository.getApps.mockResolvedValue([wantsComfy({ customDomainTakeover: false })] as any);
      cloudflareClientService.fetchOrganizationCustomDomains.mockResolvedValue([servingElsewhere()] as any);

      await service.triggerCloudflareSync();

      expect(cloudflareClientService.bindCustomDomain).not.toHaveBeenCalled();
      // Cleared, not retained: retaining would re-ask on every heartbeat forever
      // for a move nothing a background pass can reach will ever authorize.
      expect(appsRepository.updateAppById).toHaveBeenCalledWith(7, { customDomainIntent: null, customDomainTakeover: false });
      // The confirmation path, not the portal one: confirmed, this Hub would bind it.
      expect(warnings().join('\n')).toContain('was not confirmed');
      expect(warnings().join('\n')).not.toContain(REMEDY);
      // Says where it points, not that a Hub that may be gone is serving it.
      expect(warnings().join('\n')).toContain('pointed at another Hub (grafana-core9-acme.companionintelligence.com)');
      expect(warnings().join('\n')).not.toContain('serving an app on another Hub');
    });

    it('leaves a portal re-point alone instead of taking the domain back every heartbeat', async () => {
      /*
       * Defect 3 exactly: the domain now points at a DIFFERENT app, because
       * somebody moved it in CI-Cloud. Nothing had cleared the intent that was
       * satisfied before the move, so the pass re-POSTed the original bind and
       * the portal's change was undone on the next sync, forever.
       */
      appsRepository.getApps.mockResolvedValue([wantsComfy({ customDomain: null, customDomainTakeover: false })] as any);
      cloudflareClientService.fetchOrganizationCustomDomains.mockResolvedValue([
        servingElsewhere({ boundElsewhere: false, boundAppSlug: 'grafana' }),
      ] as any);

      await service.triggerCloudflareSync();

      expect(cloudflareClientService.bindCustomDomain).not.toHaveBeenCalled();
      expect(appsRepository.updateAppById).toHaveBeenCalledWith(7, { customDomainIntent: null, customDomainTakeover: false });
    });

    it('moves a domain no device holds any more when the operator confirmed it, and spends the confirmation', async () => {
      appsRepository.getApps.mockResolvedValue([wantsComfy({ customDomainTakeover: true })] as any);
      cloudflareClientService.fetchOrganizationCustomDomains.mockResolvedValue([servingElsewhere()] as any);

      await service.triggerCloudflareSync();

      expect(cloudflareClientService.bindCustomDomain).toHaveBeenCalledWith('cd_1', 'comfyui', 'org-1');
      /*
       * ⚠ SPENT, NOT LEFT STANDING. It authorized the one move the person was
       * shown; carried forward it would overrule a portal re-point weeks later
       * with an answer given to a different question.
       */
      expect(appsRepository.updateAppById).toHaveBeenCalledWith(7, { customDomainTakeover: false });
    });

    it('does not treat an app renaming itself as a takeover', async () => {
      /*
       * ⚠ THE REGRESSION A `targetHostname`-ONLY GUARD CAUSES, and it fires on the
       * most ordinary operation there is.
       *
       * `toPublicHostname` is composed from the app's local subdomain, its public
       * domain, the hub subdomain and the org slug — so renaming ANY of them moves
       * the app's own target. For one sync CI-Cloud still reports the domain
       * against the OLD hostname, which a target comparison reads as "serving
       * something else": the intent would be cleared, the customer's domain
       * orphaned against a dead ingress, and the log line would accuse the app of
       * stealing from itself. On `dev` the pass simply re-pointed it and the
       * rename was self-healing.
       *
       * `boundAppSlug` is CI-Cloud's own answer to whose it is, so it survives a
       * rename that a hostname comparison cannot.
       */
      appsRepository.getApps.mockResolvedValue([wantsComfy({ customDomain: null, customDomainTakeover: false })] as any);
      cloudflareClientService.fetchOrganizationCustomDomains.mockResolvedValue([
        parked({
          state: 'live',
          // The app's own previous hostname, before the subdomain was renamed.
          targetHostname: 'comfyui-old-core2-acme.companionintelligence.com',
          boundAppSlug: 'comfyui',
          boundElsewhere: false,
        }),
      ] as any);

      await service.triggerCloudflareSync();

      expect(cloudflareClientService.bindCustomDomain).toHaveBeenCalledWith('cd_1', 'comfyui', 'org-1');
      expect(appsRepository.updateAppById).not.toHaveBeenCalledWith(7, expect.objectContaining({ customDomainIntent: null }));
    });

    it('still binds a parked domain with no confirmation, because nothing is being moved', async () => {
      // The ordinary case must not be made to require an answer nobody was asked.
      appsRepository.getApps.mockResolvedValue([wantsComfy({ customDomainTakeover: false })] as any);
      cloudflareClientService.fetchOrganizationCustomDomains.mockResolvedValue([parked()] as any);

      await service.triggerCloudflareSync();

      expect(cloudflareClientService.bindCustomDomain).toHaveBeenCalledWith('cd_1', 'comfyui', 'org-1');
    });

    /*
     * ── A DOMAIN ANOTHER HUB HOLDS ─────────────────────────────────────────
     *
     * See `customDomainHeldByAnotherHub`. A pass that kept the choice asked again
     * on every heartbeat and was refused every time, with nothing telling the
     * operator where the move is actually made.
     */
    it.each([{ confirmed: true }, { confirmed: false }])(
      'gives up a domain another Hub holds and names the portal as the remedy (move confirmed: $confirmed)',
      async ({ confirmed }) => {
        appsRepository.getApps.mockResolvedValue([wantsComfy({ customDomainTakeover: confirmed })] as any);
        cloudflareClientService.fetchOrganizationCustomDomains.mockResolvedValue([servingElsewhere({ bindable: false })] as any);

        await service.triggerCloudflareSync();

        expect(cloudflareClientService.bindCustomDomain).not.toHaveBeenCalled();
        // A confirmation cannot move it either, so the confirmation goes with the choice.
        expect(appsRepository.updateAppById).toHaveBeenCalledWith(7, { customDomainIntent: null, customDomainTakeover: false });
        // Said once, and as what it is: not an unconfirmed move, which no answer in the dialog could have fixed.
        expect(warnings().filter((line) => line.includes(REMEDY))).toHaveLength(1);
        expect(warnings().join('\n')).not.toContain('was not confirmed');
        // Open dialogs refetch the app and the listing; one nobody has edited stops claiming the domain.
        expect(sseService.emit).toHaveBeenCalledWith('app', { event: 'custom_domain_changed', appUrn: 'comfyui:ci-marketplace' });
      },
    );

    it('waits on a confirmed choice while the domain is still verifying, because the listing cannot tell who holds it yet', async () => {
      /*
       * Unverified is unbindable for every Hub, so a row whose Hub was deleted
       * reads exactly like one another Hub holds. Giving the choice up here would
       * drop a move that binds as soon as verification comes back.
       */
      appsRepository.getApps.mockResolvedValue([wantsComfy({ customDomainTakeover: true })] as any);
      cloudflareClientService.fetchOrganizationCustomDomains.mockResolvedValue([servingElsewhere({ bindable: false, state: 'pending' })] as any);

      await service.triggerCloudflareSync();

      expect(cloudflareClientService.bindCustomDomain).not.toHaveBeenCalled();
      expect(appsRepository.updateAppById).not.toHaveBeenCalled();
      expect(warnings().join('\n')).not.toContain(REMEDY);
    });

    it('gives up the choice when CI-Cloud refuses the bind because another device holds the domain', async () => {
      // The listing still read the domain as bindable; another Hub took it before the bind arrived.
      appsRepository.getApps.mockResolvedValue([wantsComfy()] as any);
      cloudflareClientService.fetchOrganizationCustomDomains.mockResolvedValue([parked()] as any);
      cloudflareClientService.bindCustomDomain.mockResolvedValue({
        ok: false,
        status: 409,
        code: 'DOMAIN_BOUND_TO_ANOTHER_DEVICE',
        message: 'Refused',
      } as any);

      await service.triggerCloudflareSync();

      expect(appsRepository.updateAppById).toHaveBeenCalledWith(7, { customDomainIntent: null, customDomainTakeover: false });
      expect(warnings().filter((line) => line.includes(REMEDY))).toHaveLength(1);
      expect(warnings().join('\n')).not.toContain('Retrying on the next sync');
      expect(sseService.emit).toHaveBeenCalledWith('app', { event: 'custom_domain_changed', appUrn: 'comfyui:ci-marketplace' });
    });

    it.each([
      { status: 422, code: 'DOMAIN_NOT_VERIFIED' },
      // CI-Cloud's deliberate "not installed yet, try again": a 404 is not terminal on its status alone.
      { status: 404, code: 'APPLICATION_NOT_FOUND' },
      { status: 500, code: undefined },
    ])('keeps retrying a refusal that is not about another Hub ($status $code)', async (refusal) => {
      appsRepository.getApps.mockResolvedValue([wantsComfy()] as any);
      cloudflareClientService.fetchOrganizationCustomDomains.mockResolvedValue([parked()] as any);
      cloudflareClientService.bindCustomDomain.mockResolvedValue({ ok: false, ...refusal, message: 'Refused' } as any);

      await service.triggerCloudflareSync();

      expect(appsRepository.updateAppById).not.toHaveBeenCalled();
      expect(warnings().join('\n')).toContain('Retrying on the next sync');
      expect(warnings().join('\n')).not.toContain(REMEDY);
      expect(sseService.emit).not.toHaveBeenCalledWith('app', expect.objectContaining({ event: 'custom_domain_changed' }));
    });
  });

  describe('releasing a custom domain', () => {
    const REGISTRATION = { id: 'org-1', slug: 'acme', hubSubdomain: 'core2-acme', tunnelId: 't', tunnelToken: 'k' };

    const servingApp = (overrides: Record<string, unknown> = {}) => ({
      id: 7,
      appName: 'comfyui',
      appStoreSlug: 'ci-marketplace',
      localSubdomain: 'comfyui',
      customDomain: 'comfy.acme.com',
      customDomainIntent: 'comfy.acme.com',
      ...overrides,
    });

    beforeEach(() => {
      registrationService.getDeviceRegistrationInfo.mockResolvedValue(REGISTRATION as any);
      cloudflareClientService.fetchOrganizationCustomDomains.mockResolvedValue([
        { id: 'cd_1', domain: 'comfy.acme.com', state: 'live', bindable: true, targetHostname: 'x', boundAppSlug: 'comfyui', boundElsewhere: false },
      ] as any);
      cloudflareClientService.unbindCustomDomain.mockResolvedValue({ ok: true } as any);
    });

    it("names the domain by CI-Cloud's row id and the app by its subdomain", async () => {
      const result = await exposureSyncService.releaseCustomDomain(servingApp() as any);

      // The row id travels back too, for the release's audit line.
      expect(result).toEqual({ ok: true, portalRowId: 'cd_1' });
      expect(cloudflareClientService.unbindCustomDomain).toHaveBeenCalledWith('cd_1', 'comfyui', 'org-1');
    });

    it('does nothing when the app is not serving a domain', async () => {
      // Clearing a picker that was never satisfied is the ordinary case, not an
      // error, and it must not spend a CI-Cloud call.
      const result = await exposureSyncService.releaseCustomDomain(servingApp({ customDomain: null }) as any);

      expect(result).toEqual({ ok: true });
      expect(cloudflareClientService.unbindCustomDomain).not.toHaveBeenCalled();
    });

    it('refuses rather than claiming success when CI-Cloud does not list the domain', async () => {
      /*
       * ⚠ THE TEMPTING READING IS THE UNSAFE ONE. "Not in the listing" looks like
       * "already gone, so we are done" — but the listing DROPS rows it cannot
       * parse, and `parseAvailableCustomDomains` requires a non-empty string
       * `id` for a field this codebase already records as arriving as a number
       * on a sibling endpoint. One malformed row among good ones is dropped
       * silently.
       *
       * Reporting success there clears the binding while CI-Cloud goes on
       * serving the domain, which is exactly what this method's contract
       * forbids — and it self-heals wrongly: the next reconcile re-adopts the
       * domain, so the operator watches the thing they released come back.
       *
       * The genuinely-gone case still resolves one sync later, safely, when
       * reconciliation clears `custom_domain` and there is nothing left to
       * release.
       */
      cloudflareClientService.fetchOrganizationCustomDomains.mockResolvedValue([] as any);

      const result = await exposureSyncService.releaseCustomDomain(servingApp() as any);

      expect(result.ok).toBe(false);
      expect(cloudflareClientService.unbindCustomDomain).not.toHaveBeenCalled();
    });

    it('refuses when CI-Cloud reports the domain serving a different app', async () => {
      /*
       * `custom_domain` is a mirror and mirrors go stale. An operator who moves
       * the domain to a sibling app and then opens THIS app's settings before the
       * next sync is still shown it as current — and clearing the picker would
       * fire an irreversible release naming a domain that now serves something
       * else. CI-Cloud would refuse, but the answer is already in the listing.
       */
      cloudflareClientService.fetchOrganizationCustomDomains.mockResolvedValue([
        { id: 'cd_1', domain: 'comfy.acme.com', state: 'live', bindable: true, targetHostname: 'x', boundAppSlug: 'grafana', boundElsewhere: false },
      ] as any);

      const result = await exposureSyncService.releaseCustomDomain(servingApp() as any);

      expect(result.ok).toBe(false);
      expect(cloudflareClientService.unbindCustomDomain).not.toHaveBeenCalled();
    });

    it('refuses when CI-Cloud reports the domain serving another Hub', async () => {
      cloudflareClientService.fetchOrganizationCustomDomains.mockResolvedValue([
        { id: 'cd_1', domain: 'comfy.acme.com', state: 'live', bindable: true, targetHostname: 'x', boundAppSlug: null, boundElsewhere: true },
      ] as any);

      const result = await exposureSyncService.releaseCustomDomain(servingApp() as any);

      expect(result.ok).toBe(false);
      expect(cloudflareClientService.unbindCustomDomain).not.toHaveBeenCalled();
    });

    it('reports failure rather than throwing when CI-Cloud cannot be asked', async () => {
      // A release that did not happen must leave the binding alone, or the app
      // stops publishing a hostname CI-Cloud is still serving on its behalf.
      cloudflareClientService.fetchOrganizationCustomDomains.mockResolvedValue(undefined as any);

      const result = await exposureSyncService.releaseCustomDomain(servingApp() as any);

      expect(result.ok).toBe(false);
      expect(cloudflareClientService.unbindCustomDomain).not.toHaveBeenCalled();
    });

    it('says so plainly when CI-Cloud holds the domain against something else', async () => {
      cloudflareClientService.unbindCustomDomain.mockResolvedValue({
        ok: false,
        code: 'DOMAIN_NOT_BOUND_HERE',
        message: 'no',
      } as any);

      const result = await exposureSyncService.releaseCustomDomain(servingApp() as any);

      expect(result).toMatchObject({ ok: false, message: expect.stringContaining('not currently serving this app') });
    });
  });

  describe('triggerCloudflareSync during device restore', () => {
    /*
     * The Portal releases every app on the device that a sync leaves out, and a Hub reinstalled and paired
     * back onto its device has none of them installed: its first sync released them all.
     */
    describe('after a pairing', () => {
      beforeEach(() => {
        vi.spyOn(registrationRecoveryState, 'hasRestoreIntent').mockResolvedValue(false);
        appsRepository.getApps.mockResolvedValue([]);
        cloudflareClientService.syncState.mockResolvedValue({ ok: true, failed: [], failures: [], synced: 1, customDomains: [] } as never);
        registrationService.getDeviceRegistrationInfo.mockResolvedValue({
          id: 'org-id',
          tunnelId: 'tunnel-id',
          slug: 'myorg',
          hubSubdomain: 'hub-myorg',
        } as any);
      });

      it('skips sync while the pairing waits for its apps check, restore intent or not', async () => {
        vi.spyOn(registrationRecoveryState, 'hasPairingAppCheck').mockResolvedValue(true);

        await service.triggerCloudflareSync();

        expect(cloudflareClientService.syncState).not.toHaveBeenCalled();
      });

      it('syncs once the apps check is done', async () => {
        vi.spyOn(registrationRecoveryState, 'hasPairingAppCheck').mockResolvedValue(false);

        await service.triggerCloudflareSync();

        expect(cloudflareClientService.syncState).toHaveBeenCalled();
      });
    });

    it('skips sync while restore intent is active and rehydration is incomplete', async () => {
      vi.spyOn(registrationRecoveryState, 'hasRestoreIntent').mockResolvedValue(true);
      vi.spyOn(registrationRecoveryState, 'readRehydrationState').mockResolvedValue(null);

      registrationService.getDeviceRegistrationInfo.mockResolvedValue({
        id: 'org-id',
        tunnelId: 'tunnel-id',
        slug: 'myorg',
        hubSubdomain: 'hub-myorg',
      } as any);

      await service.triggerCloudflareSync();

      expect(cloudflareClientService.syncState).not.toHaveBeenCalled();
    });
  });

  // ────────────────────────────────────────────────────────────────────────
  // Issue #498 — updateAppConfig auto-restart tests
  // ────────────────────────────────────────────────────────────────────────
  describe('updateAppConfig — auto-restart on settings save', () => {
    const appUrn = 'myapp:ci-marketplace' as any;
    const baseAppInfo = {
      id: 'myapp',
      port: 8080,
      cihub_app_version: 1,
      exposable: true,
      supported_architectures: ['amd64'],
    };

    beforeEach(() => {
      configService.getConfig.mockReturnValue({
        isProduction: false,
        userSettings: { localDomain: 'lan' },
      } as any);
      appFilesManager.getInstalledAppInfo.mockResolvedValue(baseAppInfo as any);
      appEventsQueue.publish.mockResolvedValue({ success: true, message: 'OK' } as any);
      appsRepository.getAppsByDomain.mockResolvedValue([]);
      appsRepository.getAppsByLocalSubdomain.mockResolvedValue([]);
      appsRepository.getAppsByPort.mockResolvedValue([]);
      appsRepository.updateAppById.mockImplementation(async (_id, patch) => ({ id: 1, ...patch }) as any);
      registrationService.getDeviceRegistrationInfo.mockResolvedValue(null as any);
      appsRepository.getApps.mockResolvedValue([]);
    });

    it('takes a custom-domain choice off whatever app held it before', async () => {
      /*
       * This invariant is enforced where the choice is made. A domain serves one
       * app. The picker deliberately offers one that is already serving something
       * — naming that app beside it — because moving a domain is legitimate; this
       * is what makes it a move rather than two apps fighting over it on every
       * sync, each demanding a restart.
       */
      appsRepository.getAppByUrn.mockResolvedValue({ id: 1, status: 'stopped', config: { port: 8080 } } as any);

      // Publicly routed, which is the only shape the picker is ever offered for:
      // a domain is delivered by cloning this app's tunnel ingress rule, so an app
      // that publishes none has nothing for one to alias.
      await service.updateAppConfig({
        actor: TEST_ACTOR,
        appUrn,
        form: { port: 8080, exposureMode: 'cloudflare', exposedLocal: true, openPort: false, customDomain: 'comfy.acme.com' },
      });

      expect(appsRepository.updateAppById).toHaveBeenCalledWith(1, expect.objectContaining({ customDomainIntent: 'comfy.acme.com' }));
      expect(appsRepository.clearCustomDomainIntentElsewhere).toHaveBeenCalledWith(1, 'comfy.acme.com');
    });

    it('treats the confirmation itself as a change, so answering the question is not a no-op save', async () => {
      /*
       * `toStoredConfig` deliberately keeps `customDomainTakeover` out of the
       * snapshot, so `hasConfigChanged` cannot see it. Comparing only hostnames
       * meant a save whose ONLY new information was the operator answering the
       * takeover question — re-picking the domain already recorded as the intent
       * and confirming the move this time — matched on every term, short-circuited
       * at "no changes detected", and returned a success toast having written
       * nothing. The bind pass then read the unwritten `false` as a refusal and
       * cleared the choice.
       */
      const config = { port: 8080, exposureMode: 'cloudflare', exposedLocal: true, openPort: false, enableAuth: false };
      appsRepository.getAppByUrn.mockResolvedValue({
        id: 1,
        status: 'stopped',
        config,
        customDomainIntent: 'comfy.acme.com',
        customDomainTakeover: false,
      } as any);

      await service.updateAppConfig({
        actor: TEST_ACTOR,
        appUrn,
        form: { ...config, customDomain: 'comfy.acme.com', customDomainTakeover: true },
      } as any);

      expect(appsRepository.updateAppById).toHaveBeenCalledWith(
        1,
        expect.objectContaining({ customDomainIntent: 'comfy.acme.com', customDomainTakeover: true }),
      );
    });

    it('refuses a confirmation that arrives with no choice attached', async () => {
      /*
       * An answer with nothing to answer about is standing permission waiting for
       * a future choice. `buildInstallRowPatch` used to spread the form's row
       * fields wholesale, and this field's name happens to match its column — so
       * it wrote straight through and bypassed the rule.
       */
      appsRepository.getAppByUrn.mockResolvedValue({ id: 1, status: 'stopped', config: { port: 8080 } } as any);

      await service.updateAppConfig({
        actor: TEST_ACTOR,
        appUrn,
        form: { port: 8080, exposureMode: 'cloudflare', exposedLocal: true, openPort: false, customDomainTakeover: true },
      });

      const patch = appsRepository.updateAppById.mock.calls.find(([, value]) => 'config' in (value ?? {}))?.[1] as any;

      // Absent `customDomain` says nothing about the choice, so neither column moves.
      expect(patch).not.toHaveProperty('customDomainTakeover');
      expect(patch).not.toHaveProperty('customDomainIntent');
    });

    it('clears the confirmation when the choice itself is cleared', async () => {
      appsRepository.getAppByUrn.mockResolvedValue({ id: 1, status: 'stopped', config: { port: 8080 } } as any);

      await service.updateAppConfig({
        actor: TEST_ACTOR,
        appUrn,
        form: {
          port: 8080,
          exposureMode: 'cloudflare',
          exposedLocal: true,
          openPort: false,
          customDomain: '',
          customDomainTakeover: true,
        },
      });

      const patch = appsRepository.updateAppById.mock.calls.find(([, value]) => 'config' in (value ?? {}))?.[1] as any;

      expect(patch.customDomainIntent).toBeNull();
      expect(patch.customDomainTakeover).toBe(false);
    });

    it('keeps the takeover confirmation out of the stored form snapshot', async () => {
      /*
       * ⚠ THE LOOPHOLE THIS CLOSES, AND IT IS NOT COSMETIC.
       *
       * `config` is the form snapshot, and the settings dialog seeds itself from
       * it. The bind pass SPENDS the confirmation on use, so a copy surviving in
       * the snapshot re-supplies `true` on the next unrelated save and restores
       * it to the column — a one-time answer silently promoted to standing
       * permission, and with it the portal re-point defect all over again
       * (CI-Engineering#208, defect 3): an operator moving the domain in the
       * portal is overruled on the next sync by an answer given weeks earlier to
       * a different question.
       *
       * The column still records it. Only the snapshot must not.
       */
      appsRepository.getAppByUrn.mockResolvedValue({ id: 1, status: 'stopped', config: { port: 8080 } } as any);

      await service.updateAppConfig({
        actor: TEST_ACTOR,
        appUrn,
        form: {
          port: 8080,
          exposureMode: 'cloudflare',
          exposedLocal: true,
          openPort: false,
          customDomain: 'comfy.acme.com',
          customDomainTakeover: true,
        },
      });

      const patch = appsRepository.updateAppById.mock.calls.find(([, value]) => 'config' in (value ?? {}))?.[1] as any;

      expect(patch.customDomainTakeover).toBe(true);
      expect(patch.config).not.toHaveProperty('customDomainTakeover');
      // Stripped for the same reason, and already was — asserted so the two
      // cannot drift apart.
      expect(patch.config).not.toHaveProperty('customDomain');
    });

    it('ignores a choice on an app that could never be served on it', async () => {
      /*
       * An unmounted picker still submits its value. The field only renders under
       * Cloudflare exposure, but react-hook-form keeps an unmounted field's value —
       * so switching an app to Local after picking a domain sends the choice anyway.
       * Acting on it would take that domain off the app actually serving on it and
       * park it on one the bind pass skips forever.
       */
      appsRepository.getAppByUrn.mockResolvedValue({ id: 1, status: 'stopped', config: { port: 8080 } } as any);

      await service.updateAppConfig({
        actor: TEST_ACTOR,
        appUrn,
        form: { port: 8080, exposureMode: 'local', exposedLocal: false, openPort: true, customDomain: 'comfy.acme.com' },
      });

      const patch = appsRepository.updateAppById.mock.calls.at(-1)?.[1] ?? {};

      expect(patch).not.toHaveProperty('customDomainIntent');
      expect(appsRepository.clearCustomDomainIntentElsewhere).not.toHaveBeenCalled();
    });

    it('clears the choice when the platform address is chosen, and claims nothing', async () => {
      // An app that HOLDS a choice, so clearing it is a real change: the row is
      // what the save is compared against, not the stored form snapshot.
      appsRepository.getAppByUrn.mockResolvedValue({
        id: 1,
        status: 'stopped',
        config: { port: 8080 },
        customDomainIntent: 'comfy.acme.com',
      } as any);

      // The platform address is honourable for ANY app, so this one needs no
      // public route to ask for it — unlike naming a domain.
      await service.updateAppConfig({ actor: TEST_ACTOR, appUrn, form: { port: 8080, customDomain: '' } });

      expect(appsRepository.updateAppById).toHaveBeenCalledWith(1, expect.objectContaining({ customDomainIntent: null }));
      expect(appsRepository.clearCustomDomainIntentElsewhere).not.toHaveBeenCalled();
    });

    it('releases the domain the operator was shown', async () => {
      // The whole point of the compare-and-swap is that the ordinary save still
      // works: the picker saw `shop.acme.com`, said so, and the row agrees.
      appsRepository.getAppByUrn.mockResolvedValue({
        id: 1,
        status: 'stopped',
        config: { port: 8080, exposureMode: 'cloudflare', exposedLocal: true, openPort: false },
        customDomain: 'shop.acme.com',
      } as any);
      const release = vi.spyOn(exposureSyncService, 'releaseCustomDomain').mockResolvedValue({ ok: true });

      await service.updateAppConfig({
        actor: TEST_ACTOR,
        appUrn,
        form: {
          port: 8080,
          exposureMode: 'cloudflare',
          exposedLocal: true,
          openPort: false,
          customDomain: '',
          customDomainExpected: 'shop.acme.com',
        },
      } as any);

      expect(release).toHaveBeenCalled();
      expect(appsRepository.updateAppById).toHaveBeenCalledWith(1, { customDomain: null, customDomainIntent: null, customDomainTakeover: false });
    });

    it('refuses the save when the row gained a domain while the dialog was open', async () => {
      /*
       * R2-HUBDOMAINS-3, through the settings dialog this time — the fail-unsafe
       * race itself. `''` was seeded from a snapshot taken when the dialog opened
       * on a domainless app; by the time the operator saved an unrelated env var,
       * an admin had bound `shop.acme.com` in the Portal and the Hub had mirrored
       * it. Refusing the whole save is the point: the operator reloads, sees the
       * domain that appeared, and decides again.
       */
      appsRepository.getAppByUrn.mockResolvedValue({
        id: 1,
        status: 'stopped',
        config: { port: 8080, exposureMode: 'cloudflare', exposedLocal: true, openPort: false },
        customDomain: 'shop.acme.com',
        customDomainIntent: null,
      } as any);
      const release = vi.spyOn(exposureSyncService, 'releaseCustomDomain').mockResolvedValue({ ok: true });

      await expect(
        service.updateAppConfig({
          actor: TEST_ACTOR,
          appUrn,
          form: {
            port: 8080,
            exposureMode: 'cloudflare',
            exposedLocal: true,
            openPort: false,
            customDomain: '',
            customDomainExpected: '',
          },
        } as any),
      ).rejects.toThrow();

      expect(release).not.toHaveBeenCalled();
      // Nothing is written at all: the release runs before the row write and
      // before `generate_env` is published.
      expect(appsRepository.updateAppById).not.toHaveBeenCalled();
      expect(appEventsQueue.publish).not.toHaveBeenCalled();
    });

    it('refuses to release a DIFFERENT domain than the one the dialog named', async () => {
      // The domain moved between apps while the dialog sat open. The instruction
      // names a hostname this app is no longer on, so it acts on nothing.
      appsRepository.getAppByUrn.mockResolvedValue({
        id: 1,
        status: 'stopped',
        config: { port: 8080, exposureMode: 'cloudflare', exposedLocal: true, openPort: false },
        customDomain: 'shop.acme.com',
      } as any);
      const release = vi.spyOn(exposureSyncService, 'releaseCustomDomain').mockResolvedValue({ ok: true });

      await expect(
        service.updateAppConfig({
          actor: TEST_ACTOR,
          appUrn,
          form: {
            port: 8080,
            exposureMode: 'cloudflare',
            exposedLocal: true,
            openPort: false,
            customDomain: '',
            customDomainExpected: 'comfy.acme.com',
          },
        } as any),
      ).rejects.toThrow();

      expect(release).not.toHaveBeenCalled();
    });

    it('canonicalizes the routing subdomain on a settings save too', async () => {
      /*
       * R2-HUBDOMAINS-2. The two install paths disagreed —
       * `port-expose.service.ts` sanitized before the conflict check and this one
       * did not — so a custom app stored the canonical value, a marketplace app
       * stored the raw one, and they collided on one hostname.
       */
      appsRepository.getAppByUrn.mockResolvedValue({
        id: 1,
        status: 'stopped',
        config: { port: 8080, exposureMode: 'cloudflare', exposedLocal: true, openPort: false },
      } as any);

      await service.updateAppConfig({
        actor: TEST_ACTOR,
        appUrn,
        form: { port: 8080, exposureMode: 'cloudflare', exposedLocal: true, openPort: false, localSubdomain: 'My-App' },
      } as any);

      expect(appsRepository.getAppsByLocalSubdomain).toHaveBeenCalledWith('my-app', 1);
      expect(appsRepository.updateAppById).toHaveBeenCalledWith(1, expect.objectContaining({ localSubdomain: 'my-app' }));
    });

    it("refuses to move an app onto the Hub's own subdomain (CI-Portal#1091)", async () => {
      appsRepository.getAppByUrn.mockResolvedValue({
        id: 1,
        status: 'stopped',
        config: { port: 8080, exposureMode: 'cloudflare', exposedLocal: true, openPort: false },
      } as any);

      await expect(
        service.updateAppConfig({
          actor: TEST_ACTOR,
          appUrn,
          form: { port: 8080, exposureMode: 'cloudflare', exposedLocal: true, openPort: false, localSubdomain: 'hub' },
        } as any),
      ).rejects.toMatchObject({ message: 'APP_SUBDOMAIN_RESERVED_FOR_HUB' });

      expect(appsRepository.updateAppById).not.toHaveBeenCalled();
    });

    // An exposed port reaches Companion Portal's registry under its subdomain on This Machine Only too.
    it("refuses the Hub's own subdomain for an exposed port saved here on This Machine Only", async () => {
      appsRepository.getAppByUrn.mockResolvedValue({
        id: 1,
        status: 'running',
        config: { kind: 'port-expose', port: 8080, exposureMode: 'local', openPort: true },
      } as any);

      await expect(
        service.updateAppConfig({
          actor: TEST_ACTOR,
          appUrn,
          form: { port: 8080, exposureMode: 'local', openPort: true, localSubdomain: 'hub' },
        } as any),
      ).rejects.toMatchObject({ message: 'APP_SUBDOMAIN_RESERVED_FOR_HUB' });

      expect(appsRepository.updateAppById).not.toHaveBeenCalled();
    });

    it('re-records a choice the Hub cleared, even though the saved snapshot still names it', async () => {
      /*
       * The choice is compared against the row, not the snapshot. The Hub clears
       * `custom_domain_intent` on its own — when the organization disconnects the
       * domain, or when another app claims it — so a person re-picking it submits a
       * form identical to the one last saved. Compared against the snapshot alone
       * that reads as "no changes detected", and the choice is dropped on the floor
       * behind a success toast, every time and with no way to tell.
       */
      appsRepository.getAppByUrn.mockResolvedValue({
        id: 1,
        status: 'stopped',
        config: { port: 8080, exposureMode: 'cloudflare', exposedLocal: true, openPort: false },
        customDomainIntent: null,
      } as any);

      await service.updateAppConfig({
        actor: TEST_ACTOR,
        appUrn,
        form: { port: 8080, exposureMode: 'cloudflare', exposedLocal: true, openPort: false, customDomain: 'comfy.acme.com' },
      });

      expect(appsRepository.updateAppById).toHaveBeenCalledWith(1, expect.objectContaining({ customDomainIntent: 'comfy.acme.com' }));
    });

    it('does not store the choice in the config snapshot, so a version bump cannot resurrect it', async () => {
      /*
       * `updateApp` replays `app.config` verbatim through this method. A copy of
       * the choice there would rewrite an intent the Hub had deliberately given up
       * — and `claimCustomDomainIntent` would strip the domain off whichever app
       * legitimately holds it now, on an unrelated version bump.
       */
      appsRepository.getAppByUrn.mockResolvedValue({ id: 1, status: 'stopped', config: { port: 8080 } } as any);

      await service.updateAppConfig({
        actor: TEST_ACTOR,
        appUrn,
        form: { port: 8080, exposureMode: 'cloudflare', exposedLocal: true, openPort: false, customDomain: 'comfy.acme.com' },
      });

      const patch = appsRepository.updateAppById.mock.calls
        .map((call) => call[1] as { config?: Record<string, unknown> })
        .find((candidate) => candidate?.config !== undefined);

      expect(patch?.config).not.toHaveProperty('customDomain');
      expect(patch).toHaveProperty('customDomainIntent', 'comfy.acme.com');
    });

    it('leaves an existing choice alone when the form says nothing about it', async () => {
      /*
       * Absent does not mean "clear it". Every other field here is rewritten from the
       * form on every save because the dialog sends them all; `customDomain` is
       * sent only by a client that knows about custom domains, so an omitted
       * field must not unbind a domain the customer is being served on.
       */
      appsRepository.getAppByUrn.mockResolvedValue({ id: 1, status: 'stopped', config: { port: 8080 } } as any);

      await service.updateAppConfig({ actor: TEST_ACTOR, appUrn, form: { port: 8080 } });

      const patch = appsRepository.updateAppById.mock.calls.at(-1)?.[1] ?? {};

      expect(patch).not.toHaveProperty('customDomainIntent');
      expect(appsRepository.clearCustomDomainIntentElsewhere).not.toHaveBeenCalled();
    });

    it('leaves a stored config that never decided the login alone: undecided already means on', async () => {
      // updateApp re-submits app.config through updateAppConfig. A manifest's edge_auth once made such
      // a save a change (it wrote `enableAuth: true`), restarting the app; there is nothing to heal now.
      appFilesManager.getInstalledAppInfo.mockResolvedValue({ ...baseAppInfo, hub_integration: { edge_auth: { default: true } } } as any);
      appsRepository.getAppByUrn.mockResolvedValue({ id: 1, status: 'stopped', config: { port: 8080 } } as any);

      await service.updateAppConfig({ actor: TEST_ACTOR, appUrn, form: { port: 8080 } });

      expect(appsRepository.updateAppById).not.toHaveBeenCalled();
    });

    it('preserves an explicit stored enableAuth=false through the same path (operator choice wins)', async () => {
      appFilesManager.getInstalledAppInfo.mockResolvedValue({ ...baseAppInfo, hub_integration: { edge_auth: { default: true } } } as any);
      appsRepository.getAppByUrn.mockResolvedValue({ id: 1, status: 'stopped', config: { port: 8080, enableAuth: false } } as any);

      // Another field changes so the update proceeds; the explicit false must survive it.
      await service.updateAppConfig({ actor: TEST_ACTOR, appUrn, form: { port: 9090, enableAuth: false } });

      expect(appsRepository.updateAppById).toHaveBeenCalledWith(1, expect.objectContaining({ enableAuth: false }));
    });

    it('keeps the paths the operator let through without the login through a save that does not mention them', async () => {
      appsRepository.getAppByUrn.mockResolvedValue({ id: 1, status: 'stopped', config: { port: 8080, publicPaths: ['/webhook'] } } as any);

      await service.updateAppConfig({ actor: TEST_ACTOR, appUrn, form: { port: 9090 } });

      expect(appsRepository.updateAppById).toHaveBeenCalledWith(
        1,
        expect.objectContaining({ config: expect.objectContaining({ publicPaths: ['/webhook'] }) }),
      );
    });

    it('keeps ports the operator opened on the network through a save that does not mention them', async () => {
      appsRepository.getAppByUrn.mockResolvedValue({ id: 1, status: 'stopped', config: { port: 8080, portOnNetwork: true } } as any);

      await service.updateAppConfig({ actor: TEST_ACTOR, appUrn, form: { port: 9090 } });

      expect(appsRepository.updateAppById).toHaveBeenCalledWith(
        1,
        expect.objectContaining({ config: expect.objectContaining({ portOnNetwork: true }) }),
      );
    });

    describe('the guest dashboard choice (#2621)', () => {
      const onGuestDashboard = { id: 1, status: 'stopped', isVisibleOnGuestDashboard: true, config: { port: 8080, isVisibleOnGuestDashboard: true } };

      it('keeps an app on the guest dashboard through a save that does not mention it', async () => {
        appsRepository.getAppByUrn.mockResolvedValue(onGuestDashboard as any);

        await service.updateAppConfig({ actor: TEST_ACTOR, appUrn, form: { port: 9090 } });

        expect(appsRepository.updateAppById).toHaveBeenCalledWith(
          1,
          expect.objectContaining({ isVisibleOnGuestDashboard: true, config: expect.objectContaining({ isVisibleOnGuestDashboard: true }) }),
        );
      });

      it('reads a save that repeats everything else as no change, so the app is not restarted', async () => {
        appsRepository.getAppByUrn.mockResolvedValue({ ...onGuestDashboard, status: 'running' } as any);

        await service.updateAppConfig({ actor: TEST_ACTOR, appUrn, form: { port: 8080 } });

        expect(appsRepository.updateAppById).not.toHaveBeenCalled();
        expect(appEventsQueue.publish).not.toHaveBeenCalled();
      });

      it('takes the app off the guest dashboard when the form says false', async () => {
        appsRepository.getAppByUrn.mockResolvedValue(onGuestDashboard as any);

        await service.updateAppConfig({ actor: TEST_ACTOR, appUrn, form: { port: 8080, isVisibleOnGuestDashboard: false } });

        expect(appsRepository.updateAppById).toHaveBeenCalledWith(
          1,
          expect.objectContaining({ isVisibleOnGuestDashboard: false, config: expect.objectContaining({ isVisibleOnGuestDashboard: false }) }),
        );
      });

      it("writes the row's choice into a stored form that lost the key", async () => {
        appsRepository.getAppByUrn.mockResolvedValue({ ...onGuestDashboard, config: { port: 8080 } } as any);

        await service.updateAppConfig({ actor: TEST_ACTOR, appUrn, form: { port: 8080 } });

        expect(appsRepository.updateAppById).toHaveBeenCalledWith(
          1,
          expect.objectContaining({ isVisibleOnGuestDashboard: true, config: expect.objectContaining({ isVisibleOnGuestDashboard: true }) }),
        );
      });

      it('adds nothing to the stored form of a hidden app that never had the key', async () => {
        appsRepository.getAppByUrn.mockResolvedValue({ id: 1, status: 'stopped', isVisibleOnGuestDashboard: false, config: { port: 8080 } } as any);

        await service.updateAppConfig({ actor: TEST_ACTOR, appUrn, form: { port: 8080 } });

        expect(appsRepository.updateAppById).not.toHaveBeenCalled();
      });
    });

    it('does not flip a stored explicit enableAuth=false when a partial update omits the field (#74)', async () => {
      // A PATCH that changes some other field WITHOUT resending enableAuth must inherit the app's
      // stored explicit false, not resolve to the manifest default — "operator choice wins" has to
      // hold for a partial update too, and this must not spuriously restart the app.
      appFilesManager.getInstalledAppInfo.mockResolvedValue({ ...baseAppInfo, hub_integration: { edge_auth: { default: true } } } as any);
      appsRepository.getAppByUrn.mockResolvedValue({ id: 1, status: 'stopped', config: { port: 8080, enableAuth: false } } as any);

      await service.updateAppConfig({ actor: TEST_ACTOR, appUrn, form: { port: 9090 } }); // no enableAuth in the form

      expect(appsRepository.updateAppById).toHaveBeenCalledWith(1, expect.objectContaining({ enableAuth: false }));
    });

    describe('a form that names no exposure mode', () => {
      const lastPatch = () => appsRepository.updateAppById.mock.calls.find(([, patch]) => 'config' in patch)?.[1] as Record<string, unknown>;
      const publicWeb = {
        port: 8080,
        exposureMode: 'cloudflare',
        exposedLocal: true,
        openPort: false,
        enableAuth: true,
        localSubdomain: 'shop',
        publicDomain: 'example.com',
      };
      const onAppStored = (config: Record<string, unknown>, status = 'stopped') =>
        appsRepository.getAppByUrn.mockResolvedValue({
          id: 1,
          appName: 'myapp',
          appStoreSlug: 'ci-marketplace',
          status,
          config,
          exposureMode: config.exposureMode ?? 'local',
          localSubdomain: config.localSubdomain ?? null,
          publicDomain: config.publicDomain ?? null,
        } as any);

      it('leaves an app on Public Web under the name it has', async () => {
        onAppStored(publicWeb);

        await service.updateAppConfig({ actor: TEST_ACTOR, appUrn, form: { port: 9090 } });

        expect(lastPatch()).toMatchObject({
          exposureMode: 'cloudflare',
          exposedLocal: true,
          openPort: false,
          localSubdomain: 'shop',
          publicDomain: 'example.com',
          port: 9090,
        });
        expect(lastPatch().config).toMatchObject({
          exposureMode: 'cloudflare',
          exposedLocal: true,
          openPort: false,
          localSubdomain: 'shop',
          publicDomain: 'example.com',
        });
        expect(logger.info).not.toHaveBeenCalledWith(expect.stringContaining('Public routing changed'));
      });

      it('leaves an app on the Private VPN', async () => {
        onAppStored({ port: 8080, exposureMode: 'tailscale', exposedLocal: false, openPort: false });

        await service.updateAppConfig({ actor: TEST_ACTOR, appUrn, form: { port: 9090 } });

        expect(lastPatch()).toMatchObject({ exposureMode: 'tailscale', exposedLocal: false, openPort: false });
      });

      it('leaves a form that never named one on This Machine Only, port open', async () => {
        onAppStored({ port: 8080 });

        await service.updateAppConfig({ actor: TEST_ACTOR, appUrn, form: { port: 9090 } });

        expect(lastPatch()).toMatchObject({ exposureMode: 'local', exposedLocal: false, openPort: true, port: 9090 });
        expect((lastPatch().config as Record<string, unknown>).exposureMode).toBeUndefined();
      });

      it('changes and restarts nothing when it repeats what the app already has', async () => {
        onAppStored(publicWeb, 'running');

        await service.updateAppConfig({ actor: TEST_ACTOR, appUrn, form: { port: 8080 } });

        expect(appEventsQueue.publish).not.toHaveBeenCalled();
        expect(lastPatch()).toBeUndefined();
      });

      it('lets a renamed subdomain through on the app it was', async () => {
        onAppStored(publicWeb);

        await service.updateAppConfig({ actor: TEST_ACTOR, appUrn, form: { localSubdomain: 'store' } });

        expect(lastPatch()).toMatchObject({ exposureMode: 'cloudflare', localSubdomain: 'store', publicDomain: 'example.com', openPort: false });
      });

      it('still moves the app when the form does name a mode', async () => {
        onAppStored(publicWeb);

        await service.updateAppConfig({ actor: TEST_ACTOR, appUrn, form: { port: 8080, exposureMode: 'local' } });

        expect(lastPatch()).toMatchObject({ exposureMode: 'local', openPort: true, publicDomain: null, localSubdomain: null });
      });

      it('takes exposedLocal: false as the decision a legacy client meant by it', async () => {
        onAppStored(publicWeb);

        await service.updateAppConfig({ actor: TEST_ACTOR, appUrn, form: { port: 8080, exposedLocal: false } });

        expect(lastPatch()).toMatchObject({ exposureMode: 'local', exposedLocal: false, publicDomain: null });
      });

      it('leaves a Private VPN app there when exposedLocal: false only repeats that it is not public', async () => {
        onAppStored({ port: 8080, exposureMode: 'tailscale', exposedLocal: false, openPort: false });

        await service.updateAppConfig({ actor: TEST_ACTOR, appUrn, form: { port: 9090, exposedLocal: false } });

        expect(lastPatch()).toMatchObject({ exposureMode: 'tailscale', exposedLocal: false, openPort: false, port: 9090 });
      });

      it('records a legacy form the way compose runs it and keeps its domain', async () => {
        // A version bump re-submits the stored form verbatim. This one is public through `exposedLocal`.
        onAppStored({ port: 8080, exposedLocal: true, openPort: false, localSubdomain: 'shop', publicDomain: 'example.com' });

        await service.updateAppConfig({
          actor: TEST_ACTOR,
          appUrn,
          form: { port: 9090, exposedLocal: true, openPort: false, localSubdomain: 'shop', publicDomain: 'example.com' },
        });

        expect(lastPatch()).toMatchObject({ exposureMode: 'cloudflare', exposedLocal: true, publicDomain: 'example.com', openPort: false });
      });

      it('does not restart an app on Public Web whose form never had an openPort', async () => {
        const { openPort: _openPort, ...noOpenPort } = publicWeb;
        onAppStored(noOpenPort, 'running');

        await service.updateAppConfig({ actor: TEST_ACTOR, appUrn, form: { port: 8080 } });

        expect(appEventsQueue.publish).not.toHaveBeenCalled();
        expect(lastPatch()).toBeUndefined();
      });

      it('keeps the host port open on This Machine Only when a form asks to close it', async () => {
        onAppStored({ port: 8080 });

        await service.updateAppConfig({ actor: TEST_ACTOR, appUrn, form: { port: 9090, openPort: false } });

        expect(lastPatch()).toMatchObject({ exposureMode: 'local', openPort: true });
      });

      it('does not restart an app on This Machine Only whose stored form says the port is closed', async () => {
        onAppStored({ port: 8080, exposureMode: 'local', openPort: false }, 'running');

        await service.updateAppConfig({ actor: TEST_ACTOR, appUrn, form: { port: 8080 } });

        expect(appEventsQueue.publish).not.toHaveBeenCalled();
      });

      it('does not read a jsonb reordering of a nested setting as a change', async () => {
        onAppStored({ ...publicWeb, nested: { a: 1, b: 2 } }, 'running');

        await service.updateAppConfig({ actor: TEST_ACTOR, appUrn, form: { ...publicWeb, nested: { b: 2, a: 1 } } });

        expect(appEventsQueue.publish).not.toHaveBeenCalled();
      });

      it('records the mode compose runs when a version bump re-submits a legacy form and changes nothing', async () => {
        const legacy = { port: 8080, exposedLocal: true, openPort: true, localSubdomain: 'shop' };
        onAppStored(legacy, 'running');

        await service.updateAppConfig({ actor: TEST_ACTOR, appUrn, form: legacy });

        expect(appsRepository.updateAppById).toHaveBeenCalledWith(1, { exposureMode: 'cloudflare' });
        expect(appEventsQueue.publish).not.toHaveBeenCalled();
      });

      it('keeps the name and the closed host port when a form only repeats the mode the app is in', async () => {
        onAppStored(publicWeb);

        await service.updateAppConfig({ actor: TEST_ACTOR, appUrn, form: { port: 9090, exposureMode: 'cloudflare' } });

        expect(lastPatch()).toMatchObject({
          exposureMode: 'cloudflare',
          localSubdomain: 'shop',
          publicDomain: 'example.com',
          openPort: false,
          port: 9090,
        });
      });

      it('does not read a subdomain stored before it was canonicalized as a change', async () => {
        onAppStored({ ...publicWeb, localSubdomain: 'My-App' }, 'running');

        await service.updateAppConfig({ actor: TEST_ACTOR, appUrn, form: { port: 8080 } });

        expect(appEventsQueue.publish).not.toHaveBeenCalled();
      });

      it('has no mode to keep on an app that is not exposable', async () => {
        appFilesManager.getInstalledAppInfo.mockResolvedValue({ ...baseAppInfo, exposable: false } as any);
        onAppStored({ port: 8080, exposureMode: 'tailscale', openPort: false });

        await service.updateAppConfig({ actor: TEST_ACTOR, appUrn, form: { port: 9090 } });

        expect(lastPatch()).toMatchObject({ exposureMode: 'local', exposedLocal: false });
      });

      it('lets an app that needs a public address save settings on Public Web', async () => {
        appFilesManager.getInstalledAppInfo.mockResolvedValue({ ...baseAppInfo, force_expose: true } as any);
        onAppStored(publicWeb);

        await service.updateAppConfig({ actor: TEST_ACTOR, appUrn, form: { port: 9090, exposureMode: 'cloudflare' } });

        expect(lastPatch()).toMatchObject({ exposureMode: 'cloudflare' });
      });

      it('keeps the host port closed on an app that needs a public address, so its name does not change', async () => {
        appFilesManager.getInstalledAppInfo.mockResolvedValue({ ...baseAppInfo, force_expose: true } as any);
        onAppStored(publicWeb);

        await service.updateAppConfig({ actor: TEST_ACTOR, appUrn, form: { port: 9090, exposureMode: 'cloudflare', openPort: true } });

        expect(lastPatch()).toMatchObject({ exposedLocal: true, openPort: false, port: 9090 });
      });

      it('refuses to move an app that needs a public address off Public Web', async () => {
        appFilesManager.getInstalledAppInfo.mockResolvedValue({ ...baseAppInfo, force_expose: true } as any);
        onAppStored(publicWeb);

        await expect(
          service.updateAppConfig({ actor: TEST_ACTOR, appUrn, form: { port: 9090, exposureMode: 'local', exposedLocal: false } }),
        ).rejects.toThrow('APP_ERROR_APP_FORCE_EXPOSED');
      });

      it('keeps exposedLocal when a form only repeats the mode the app is in', async () => {
        onAppStored(publicWeb);

        await service.updateAppConfig({ actor: TEST_ACTOR, appUrn, form: { port: 9090, exposureMode: 'cloudflare' } });

        expect(lastPatch()).toMatchObject({ exposedLocal: true });
      });

      it('leaves the Hub login on when a form closes the host port of a public app that never chose one', async () => {
        const { enableAuth: _enableAuth, openPort: _openPort, ...servedOpen } = publicWeb;
        onAppStored(servedOpen);

        await service.updateAppConfig({ actor: TEST_ACTOR, appUrn, form: { openPort: false } });

        expect(lastPatch()).toMatchObject({ exposureMode: 'cloudflare', openPort: false, enableAuth: true });
      });

      it('honors a login turned off in the form that closes the host port', async () => {
        const { enableAuth: _enableAuth, openPort: _openPort, ...servedOpen } = publicWeb;
        onAppStored(servedOpen);

        await service.updateAppConfig({ actor: TEST_ACTOR, appUrn, form: { openPort: false, enableAuth: false } });

        expect(lastPatch()).toMatchObject({ exposureMode: 'cloudflare', openPort: false, enableAuth: false });
      });

      it('gives a legacy form that goes public with a closed host port the Hub login it always had', async () => {
        onAppStored({ port: 8080 });

        await service.updateAppConfig({ actor: TEST_ACTOR, appUrn, form: { port: 8080, exposedLocal: true, openPort: false } });

        expect(lastPatch()).toMatchObject({ exposureMode: 'cloudflare', openPort: false, enableAuth: true });
      });

      it('does not restart a legacy Public Web app with a closed host port and no login on a save that changes nothing', async () => {
        onAppStored({ port: 8080, exposedLocal: true, openPort: false, localSubdomain: 'shop' }, 'running');

        await service.updateAppConfig({ actor: TEST_ACTOR, appUrn, form: { port: 8080 } });

        expect(appEventsQueue.publish).not.toHaveBeenCalled();
      });

      it('opens the host port of a form public through exposedLocal that says nothing about it, as the queue will', async () => {
        onAppStored({ port: 8080 });

        await service.updateAppConfig({ actor: TEST_ACTOR, appUrn, form: { port: 8080, exposedLocal: true } });

        expect(lastPatch()).toMatchObject({ exposureMode: 'cloudflare', openPort: true });
      });

      it('does not restart a legacy Public Web app whose form never had an openPort', async () => {
        onAppStored({ port: 8080, exposedLocal: true }, 'running');

        await service.updateAppConfig({ actor: TEST_ACTOR, appUrn, form: { port: 8080 } });

        expect(appEventsQueue.publish).not.toHaveBeenCalled();
      });
    });

    it('says so in the log when a save moves an app off a route its listing does not allow', async () => {
      appFilesManager.getInstalledAppInfo.mockResolvedValue({ ...baseAppInfo, exposable: false } as any);
      appsRepository.getAppByUrn.mockResolvedValue({ id: 1, status: 'stopped', config: { port: 8080 } } as any);

      await service.updateAppConfig({ actor: TEST_ACTOR, appUrn, form: { port: 9090, exposureMode: 'cloudflare', exposedLocal: true } });

      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('not exposable, resetting proxy settings'));
      expect(appsRepository.updateAppById).toHaveBeenCalledWith(1, expect.objectContaining({ exposureMode: 'local' }));
    });

    it('persists the RESET exposure state, not what the request asked for', async () => {
      // The row has to agree with the `config` blob written in the same call. Reading the request
      // snapshot recorded exposed=true and kept the domain for an app the non-exposable reset had
      // just cleared, so the columns claimed a public exposure the app never got.
      appFilesManager.getInstalledAppInfo.mockResolvedValue({ ...baseAppInfo, exposable: false } as any);
      appsRepository.getAppByUrn.mockResolvedValue({ id: 1, status: 'stopped', config: { port: 8080 } } as any);

      await service.updateAppConfig({ actor: TEST_ACTOR, appUrn, form: { port: 8080, exposed: true, domain: 'app.example.com' } });

      expect(appsRepository.updateAppById).toHaveBeenCalledWith(1, expect.objectContaining({ exposed: false, domain: null }));
    });

    describe('saving an app whose listing says it is not exposable', () => {
      const notExposable = { ...baseAppInfo, exposable: false, dynamic_config: true };
      const publicForm = { exposureMode: 'cloudflare', exposedLocal: false, openPort: false, enableAuth: false, port: 3101 };

      beforeEach(() => {
        appFilesManager.getInstalledAppInfo.mockResolvedValue(notExposable as any);
      });

      it('moves an app stored on Public Web to This Machine Only when the form repeats what is stored', async () => {
        appsRepository.getAppByUrn.mockResolvedValue({ id: 1, status: 'stopped', exposureMode: 'cloudflare', port: 3101, config: publicForm } as any);

        await service.updateAppConfig({ actor: TEST_ACTOR, appUrn, form: publicForm });

        expect(appsRepository.updateAppById).toHaveBeenCalledWith(
          1,
          expect.objectContaining({
            exposureMode: 'local',
            exposedLocal: false,
            openPort: true,
            enableAuth: true,
            publicDomain: null,
            config: expect.objectContaining({ exposureMode: 'local', exposedLocal: false, openPort: true }),
          }),
        );
        expect(appEventsQueue.publish).toHaveBeenCalledWith(
          expect.objectContaining({ command: 'generate_env', form: expect.objectContaining({ exposureMode: 'local' }) }),
        );
      });

      it('moves an app the older flag put on Public Web when a version bump resubmits its form', async () => {
        const legacy = { exposedLocal: true, port: 3101 };
        appsRepository.getAppByUrn.mockResolvedValue({ id: 1, status: 'stopped', port: 3101, config: legacy } as any);

        await service.updateAppConfig({ actor: { kind: 'system', reason: 'update-reapply' }, appUrn, form: legacy });

        expect(appsRepository.updateAppById).toHaveBeenCalledWith(1, expect.objectContaining({ exposureMode: 'local', exposedLocal: false }));
      });

      it('moves a version bump off the route over a host port another app publishes, so the update can finish', async () => {
        appsRepository.getAppByUrn.mockResolvedValue({
          id: 1,
          status: 'updating',
          exposureMode: 'cloudflare',
          port: 3101,
          config: publicForm,
        } as any);
        appsRepository.getAppsByPort.mockResolvedValue([{ id: 2, appName: 'other' }] as any);

        await service.updateAppConfig({ actor: { kind: 'system', reason: 'update-reapply' }, appUrn, form: publicForm });

        expect(appsRepository.updateAppById).toHaveBeenCalledWith(1, expect.objectContaining({ exposureMode: 'local' }));
      });

      it('still refuses a port another app publishes once the app is on This Machine Only', async () => {
        const local = { exposureMode: 'local', exposedLocal: false, openPort: true, enableAuth: false, port: 3101 };
        appsRepository.getAppByUrn.mockResolvedValue({
          id: 1,
          status: 'stopped',
          exposureMode: 'local',
          port: 3100,
          config: { ...local, port: 3100 },
        } as any);
        appsRepository.getAppsByPort.mockResolvedValue([{ id: 2, appName: 'other' }] as any);

        await expect(service.updateAppConfig({ actor: TEST_ACTOR, appUrn, form: local })).rejects.toMatchObject({
          message: 'APP_ERROR_PORT_ALREADY_IN_USE',
        });
      });

      it.each([
        ['Public Web', { exposureMode: 'cloudflare', exposedLocal: true, localSubdomain: 'myapp', publicDomain: 'ci0.pw' }],
        ['the Private VPN', { exposureMode: 'tailscale', exposedLocal: false }],
      ])('keeps an app on This Machine Only when a form names %s', async (_label, form) => {
        appsRepository.getAppByUrn.mockResolvedValue({
          id: 1,
          status: 'stopped',
          exposureMode: 'local',
          config: { exposureMode: 'local', openPort: true },
        } as any);

        await service.updateAppConfig({ actor: TEST_ACTOR, appUrn, form });

        expect(appsRepository.updateAppById).toHaveBeenCalledWith(
          1,
          expect.objectContaining({
            exposureMode: 'local',
            exposedLocal: false,
            publicDomain: null,
            config: expect.objectContaining({ exposureMode: 'local' }),
          }),
        );
      });

      it('does nothing when a form on This Machine Only repeats what is stored', async () => {
        const local = { exposureMode: 'local', exposedLocal: false, openPort: true, enableAuth: false, port: 3101 };
        appsRepository.getAppByUrn.mockResolvedValue({ id: 1, status: 'running', exposureMode: 'local', port: 3101, config: local } as any);

        await service.updateAppConfig({ actor: TEST_ACTOR, appUrn, form: local });

        expect(appEventsQueue.publish).not.toHaveBeenCalled();
      });
    });

    describe('saving an exposable app', () => {
      it.each([
        ['cloudflare', { exposureMode: 'cloudflare', exposedLocal: true, openPort: false, enableAuth: true, port: 8080 }],
        ['tailscale', { exposureMode: 'tailscale', exposedLocal: false, openPort: false, port: 8080 }],
        ['local', { exposureMode: 'local', exposedLocal: false, openPort: true, port: 8080 }],
      ] as const)('keeps %s', async (mode, form) => {
        appsRepository.getAppByUrn.mockResolvedValue({ id: 1, status: 'stopped', exposureMode: 'local', config: { port: 9999 } } as any);

        await service.updateAppConfig({ actor: TEST_ACTOR, appUrn, form });

        expect(appsRepository.updateAppById).toHaveBeenCalledWith(
          1,
          expect.objectContaining({ exposureMode: mode, config: expect.objectContaining({ exposureMode: mode }) }),
        );
      });

      it('does nothing when a form on Public Web repeats what is stored', async () => {
        const form = { exposureMode: 'cloudflare', exposedLocal: true, openPort: false, enableAuth: true, port: 8080 };
        appsRepository.getAppByUrn.mockResolvedValue({ id: 1, status: 'running', exposureMode: 'cloudflare', port: 8080, config: form } as any);

        await service.updateAppConfig({ actor: TEST_ACTOR, appUrn, form });

        expect(appEventsQueue.publish).not.toHaveBeenCalled();
      });
    });

    it('stays silent when a non-exposable app has nothing to reset', async () => {
      appFilesManager.getInstalledAppInfo.mockResolvedValue({ ...baseAppInfo, exposable: false } as any);
      appsRepository.getAppByUrn.mockResolvedValue({ id: 1, status: 'stopped', config: { port: 8080 } } as any);

      await service.updateAppConfig({ actor: TEST_ACTOR, appUrn, form: { port: 9090 } });

      expect(logger.warn).not.toHaveBeenCalledWith(expect.stringContaining('not exposable, resetting proxy settings'));
    });

    it('re-submitting an already-healed config is a no-op (the default converges, it does not churn)', async () => {
      appFilesManager.getInstalledAppInfo.mockResolvedValue({ ...baseAppInfo, hub_integration: { edge_auth: { default: true } } } as any);
      appsRepository.getAppByUrn.mockResolvedValue({ id: 1, status: 'stopped', config: { port: 8080, enableAuth: true } } as any);

      await service.updateAppConfig({ actor: TEST_ACTOR, appUrn, form: { port: 8080, enableAuth: true } });

      expect(appsRepository.updateAppById).not.toHaveBeenCalled();
    });

    it.each(['running', 'starting', 'restarting'] as const)('triggers restartApp({ skipPull: true }) when app status is "%s"', async (status) => {
      appsRepository.getAppByUrn.mockResolvedValue({ id: 1, status, config: { port: 8080 } } as any);
      const restartSpy = vi.spyOn(service, 'restartApp').mockResolvedValue({ requestId: crypto.randomUUID() });

      await service.updateAppConfig({ actor: TEST_ACTOR, appUrn, form: { port: 9090 } });

      expect(restartSpy).toHaveBeenCalledWith({
        appUrn,
        skipPull: true,
        actor: { kind: 'system', reason: 'restart-after-config-update' },
        heldClaim: expect.any(Symbol),
      });
    });

    /*
     * Turning the Hub login on for a running app writes it to the row, then waits on the Portal before the
     * restart puts it on the containers. The status sync takes down an app routed without a login it has on
     * unless an operation holds the app. It took this one down and blamed an older Hub.
     */
    describe('holding a running app until its restart is queued', () => {
      const loginOff = { id: 1, status: 'running', enableAuth: false, config: { port: 8080, enableAuth: false } };
      const statusSyncClaim = () => operationRegistry.claim(appUrn, 'stop');

      it('holds it from before the login is written and through the wait on the Portal, then hands the hold to the restart', async () => {
        appsRepository.getAppByUrn.mockResolvedValue(loginOff as any);
        let atLoginWrite: unknown;
        appsRepository.updateAppById.mockImplementation(async (_id, patch) => {
          if ('enableAuth' in (patch ?? {})) atLoginWrite = operationRegistry.liveOperation(appUrn);
          return { id: 1, ...patch } as any;
        });
        let duringPortalSync: unknown;
        vi.spyOn(exposureSyncService, 'syncExposureAfterRoutingChange').mockImplementation(async () => {
          duringPortalSync = statusSyncClaim();
        });
        const restartSpy = vi.spyOn(service, 'restartApp').mockResolvedValue({ requestId: crypto.randomUUID() });

        await service.updateAppConfig({ actor: TEST_ACTOR, appUrn, form: { port: 8080, enableAuth: true } });

        expect(atLoginWrite).toEqual({ command: 'restart', stage: 'claimed' });
        expect(duringPortalSync).toEqual({ claimed: false, busy: { command: 'restart', stage: 'claimed' } });
        expect(restartSpy).toHaveBeenCalledWith(expect.objectContaining({ heldClaim: expect.any(Symbol) }));
      });

      it('lets the restart register under the hold, so nothing gets in between', async () => {
        appsRepository.getAppByUrn.mockResolvedValue(loginOff as any);
        vi.spyOn(exposureSyncService, 'syncExposureAfterRoutingChange').mockResolvedValue(undefined);
        // The restart stays queued, so the registry still lists it.
        appEventsQueue.publish.mockImplementation(async (event: any) =>
          event.command === 'restart' ? new Promise(() => undefined) : ({ success: true, message: 'OK' } as any),
        );

        await service.updateAppConfig({ actor: TEST_ACTOR, appUrn, form: { port: 8080, enableAuth: true } });
        await vi.waitFor(() => expect(appEventsQueue.publish).toHaveBeenCalledWith(expect.objectContaining({ command: 'restart', appUrn })));

        expect(operationRegistry.liveOperation(appUrn)).toEqual({ command: 'restart', stage: 'dispatched' });
        expect(statusSyncClaim()).toMatchObject({ claimed: false });
      });

      it('lets the app go when the restart does not go out', async () => {
        const claim = operationRegistry.claim(appUrn, 'restart');
        appsRepository.getAppByUrn.mockResolvedValue(null as any);

        await expect(
          service.restartApp({
            appUrn,
            skipPull: true,
            actor: { kind: 'system', reason: 'restart-after-config-update' },
            heldClaim: claim.claimed ? claim.token : undefined,
          }),
        ).rejects.toThrow('APP_ERROR_APP_NOT_FOUND');

        expect(operationRegistry.liveOperation(appUrn)).toBeUndefined();
      });

      it('lets the app go when the save fails before its restart', async () => {
        appsRepository.getAppByUrn.mockResolvedValue(loginOff as any);
        appEventsQueue.publish.mockResolvedValue({ success: false, message: 'queue closed' } as any);

        await expect(service.updateAppConfig({ actor: TEST_ACTOR, appUrn, form: { port: 8080, enableAuth: true } })).rejects.toThrow(
          'APP_ERROR_APP_FAILED_TO_UPDATE',
        );

        expect(operationRegistry.liveOperation(appUrn)).toBeUndefined();
      });

      it('leaves an app another operation holds to that one, whose end the restart waits for as before', async () => {
        appsRepository.getAppByUrn.mockResolvedValue(loginOff as any);
        operationRegistry.register(appUrn, { requestId: 'backup-1', command: 'backup', tier: 'non_cancellable' });
        const restartSpy = vi.spyOn(service, 'restartApp').mockResolvedValue({ requestId: crypto.randomUUID() });

        await service.updateAppConfig({ actor: TEST_ACTOR, appUrn, form: { port: 8080, enableAuth: true } });

        expect(restartSpy).toHaveBeenCalledWith({ appUrn, skipPull: true, actor: { kind: 'system', reason: 'restart-after-config-update' } });
        expect(operationRegistry.get(appUrn)?.requestId).toBe('backup-1');
      });

      it('holds nothing for an app it does not restart', async () => {
        appsRepository.getAppByUrn.mockResolvedValue({ ...loginOff, status: 'stopped' } as any);
        let duringPortalSync: unknown;
        vi.spyOn(exposureSyncService, 'syncExposureAfterRoutingChange').mockImplementation(async () => {
          duringPortalSync = operationRegistry.liveOperation(appUrn);
        });

        await service.updateAppConfig({ actor: TEST_ACTOR, appUrn, form: { port: 8080, enableAuth: true } });

        expect(duringPortalSync).toBeUndefined();
      });
    });

    describe("purging Cloudflare's copies when the Hub login covers more", () => {
      const publicWeb = { port: 8080, exposureMode: 'cloudflare', exposedLocal: true, openPort: false };
      const flushMicrotasks = () => new Promise<void>((r) => setTimeout(r, 0));

      it('leaves the purge due for the restart that puts the login on a public app back in front of it', async () => {
        appsRepository.getAppByUrn.mockResolvedValue({ id: 1, status: 'running', config: { ...publicWeb, enableAuth: false } } as any);
        vi.spyOn(service, 'restartApp').mockResolvedValue({ requestId: crypto.randomUUID() });
        const mark = vi.spyOn(exposureSyncService, 'markEdgeCachePurgeDue');
        const purge = vi.spyOn(exposureSyncService, 'purgeEdgeCache').mockResolvedValue(undefined);

        await service.updateAppConfig({ actor: TEST_ACTOR, appUrn, form: { ...publicWeb, enableAuth: true } });
        await flushMicrotasks();

        // Not before the restart settles: the old container could fill the cache again.
        expect(mark).toHaveBeenCalledWith(appUrn);
        expect(purge).not.toHaveBeenCalled();
      });

      it('purges a stopped public app at once', async () => {
        appsRepository.getAppByUrn.mockResolvedValue({ id: 1, status: 'stopped', config: { ...publicWeb, enableAuth: false } } as any);
        const purge = vi.spyOn(exposureSyncService, 'purgeEdgeCache').mockResolvedValue(undefined);

        await service.updateAppConfig({ actor: TEST_ACTOR, appUrn, form: { ...publicWeb, enableAuth: true } });
        await flushMicrotasks();

        expect(purge).toHaveBeenCalledWith(appUrn);
      });

      it('purges when a path leaves the login-free list', async () => {
        appsRepository.getAppByUrn.mockResolvedValue({
          id: 1,
          status: 'stopped',
          config: { ...publicWeb, enableAuth: true, publicPaths: ['/assets', '/attachments'] },
        } as any);
        const purge = vi.spyOn(exposureSyncService, 'purgeEdgeCache').mockResolvedValue(undefined);

        await service.updateAppConfig({ actor: TEST_ACTOR, appUrn, form: { ...publicWeb, enableAuth: true, publicPaths: ['/assets'] } });
        await flushMicrotasks();

        expect(purge).toHaveBeenCalledWith(appUrn);
      });

      it.each([
        ['the login goes off', { ...publicWeb, enableAuth: true }, { ...publicWeb, enableAuth: false }],
        ['a path is added to the login-free list', { ...publicWeb, enableAuth: true }, { ...publicWeb, enableAuth: true, publicPaths: ['/assets'] }],
        [
          'the app was not on the public web',
          { ...publicWeb, exposureMode: 'local', exposedLocal: false, enableAuth: false },
          { ...publicWeb, enableAuth: true },
        ],
        [
          'the app leaves the public web',
          { ...publicWeb, enableAuth: false },
          { ...publicWeb, exposureMode: 'local', exposedLocal: false, enableAuth: true },
        ],
      ])('purges nothing when %s', async (_label, before, after) => {
        appsRepository.getAppByUrn.mockResolvedValue({ id: 1, status: 'stopped', config: before } as any);
        const mark = vi.spyOn(exposureSyncService, 'markEdgeCachePurgeDue');
        const purge = vi.spyOn(exposureSyncService, 'purgeEdgeCache').mockResolvedValue(undefined);

        await service.updateAppConfig({ actor: TEST_ACTOR, appUrn, form: after });
        await flushMicrotasks();

        expect(mark).not.toHaveBeenCalled();
        expect(purge).not.toHaveBeenCalled();
      });

      it('still purges when the restart is refused', async () => {
        appsRepository.getAppByUrn.mockResolvedValue({ id: 1, status: 'running', config: { ...publicWeb, enableAuth: false } } as any);
        vi.spyOn(service, 'restartApp').mockRejectedValue(new Error('another operation is running'));
        const purge = vi.spyOn(exposureSyncService, 'purgeEdgeCache').mockResolvedValue(undefined);

        await service.updateAppConfig({ actor: TEST_ACTOR, appUrn, form: { ...publicWeb, enableAuth: true } });
        await flushMicrotasks();

        expect(purge).toHaveBeenCalledWith(appUrn);
        // The old container still runs without the login: the restart that replaces it purges again.
        expect(exposureSyncService.isEdgeCachePurgeDue(appUrn)).toBe(true);
      });

      it.each(['updating', 'stopping'])('purges now and again on the next start or restart when the save finds the app %s', async (status) => {
        appsRepository.getAppByUrn.mockResolvedValue({ id: 1, status, config: { ...publicWeb, enableAuth: false } } as any);
        const purge = vi.spyOn(exposureSyncService, 'purgeEdgeCache').mockResolvedValue(undefined);

        await service.updateAppConfig({ actor: TEST_ACTOR, appUrn, form: { ...publicWeb, enableAuth: true } });
        await flushMicrotasks();

        // An update was sent the old form, and a stop still has the old container up.
        expect(purge).toHaveBeenCalledWith(appUrn);
        expect(exposureSyncService.isEdgeCachePurgeDue(appUrn)).toBe(true);
      });
    });

    it.each(['running', 'starting', 'restarting'] as const)(
      'does NOT trigger restartApp when app status is "%s" but config is unchanged',
      async (status) => {
        appsRepository.getAppByUrn.mockResolvedValue({ id: 1, status, config: { port: 8080 } } as any);
        const restartSpy = vi.spyOn(service, 'restartApp').mockResolvedValue({ requestId: crypto.randomUUID() });

        await service.updateAppConfig({ actor: TEST_ACTOR, appUrn, form: { port: 8080 } });

        expect(restartSpy).not.toHaveBeenCalled();
        expect(appEventsQueue.publish).not.toHaveBeenCalled();
      },
    );

    it.each(['stopped', 'stopping', 'installing', 'uninstalling', 'resetting', 'updating', 'missing'] as const)(
      'does NOT trigger restartApp when app status is "%s"',
      async (status) => {
        appsRepository.getAppByUrn.mockResolvedValue({ id: 1, status, config: {} } as any);
        const restartSpy = vi.spyOn(service, 'restartApp').mockResolvedValue({ requestId: crypto.randomUUID() });

        await service.updateAppConfig({ actor: TEST_ACTOR, appUrn, form: {} });

        expect(restartSpy).not.toHaveBeenCalled();
      },
    );

    it('returns a requestId even when auto-restart fires', async () => {
      appsRepository.getAppByUrn.mockResolvedValue({ id: 1, status: 'running', config: { port: 8080 } } as any);
      vi.spyOn(service, 'restartApp').mockResolvedValue({ requestId: crypto.randomUUID() });

      const result = await service.updateAppConfig({ actor: TEST_ACTOR, appUrn, form: { port: 9090 } });

      expect(result).toHaveProperty('requestId');
      expect(typeof result.requestId).toBe('string');
    });

    it('does not restart when app is not found (throws before restart logic)', async () => {
      appsRepository.getAppByUrn.mockResolvedValue(null as any);
      const restartSpy = vi.spyOn(service, 'restartApp').mockResolvedValue({ requestId: crypto.randomUUID() });

      await expect(service.updateAppConfig({ actor: TEST_ACTOR, appUrn, form: {} })).rejects.toThrow('APP_ERROR_APP_NOT_FOUND');
      expect(restartSpy).not.toHaveBeenCalled();
    });

    it('normalizes local exposure to openPort=true before persistence and generate_env', async () => {
      appsRepository.getAppByUrn.mockResolvedValue({
        id: 1,
        status: 'stopped',
        config: {},
        appName: 'myapp',
        appStoreSlug: 'ci-marketplace',
      } as any);

      await service.updateAppConfig({ actor: TEST_ACTOR, appUrn, form: { exposureMode: 'local', openPort: false, port: 8080 } });

      expect(appEventsQueue.publish).toHaveBeenCalledWith(
        expect.objectContaining({
          form: expect.objectContaining({ exposureMode: 'local', openPort: true, port: 8080 }),
        }),
      );
      expect(appsRepository.updateAppById).toHaveBeenCalledWith(
        1,
        expect.objectContaining({
          exposureMode: 'local',
          openPort: true,
          port: 8080,
          config: expect.objectContaining({ exposureMode: 'local', openPort: true, port: 8080 }),
        }),
      );
    });

    /*
     * A custom app's config.json keeps its internal port, and the host port the Hub gave it lives on the
     * row. A save that leaves `port` out (a partial update through the API or MCP) fell back to config.json
     * and wrote the internal port back: 80, which Traefik holds, for the app this host port exists for.
     */
    it('keeps a custom app on the host port its row holds when a save leaves the port out', async () => {
      const customUrn = 'my-nginx:_user' as any;
      appFilesManager.getInstalledAppInfo.mockResolvedValue({ ...baseAppInfo, id: 'my-nginx', port: 80 } as any);
      appsRepository.getAppByUrn.mockResolvedValue({
        id: 1,
        status: 'stopped',
        port: 10000,
        config: { port: 10000 },
        appName: 'my-nginx',
        appStoreSlug: '_user',
      } as any);

      await service.updateAppConfig({ actor: TEST_ACTOR, appUrn: customUrn, form: { exposureMode: 'cloudflare', exposedLocal: true } });

      expect(appEventsQueue.publish).toHaveBeenCalledWith(
        expect.objectContaining({ command: 'generate_env', form: expect.objectContaining({ port: 10000 }) }),
      );
      expect(appsRepository.updateAppById).toHaveBeenCalledWith(
        1,
        expect.objectContaining({ port: 10000, config: expect.objectContaining({ port: 10000 }) }),
      );
    });

    it('keeps the port a store app is on when a save names none', async () => {
      appsRepository.getAppByUrn.mockResolvedValue({
        id: 1,
        status: 'stopped',
        port: 10007,
        config: { port: 10007 },
        appName: 'myapp',
        appStoreSlug: 'ci-marketplace',
      } as any);

      await service.updateAppConfig({ actor: TEST_ACTOR, appUrn, form: { exposureMode: 'cloudflare', exposedLocal: true } });

      expect(appsRepository.updateAppById).toHaveBeenCalledWith(1, expect.objectContaining({ port: 10007 }));
    });

    it('does not restart a running store app for a save that repeats its form and leaves out the port', async () => {
      const form = { exposureMode: 'local', exposedLocal: false, openPort: true, enableAuth: false };
      appsRepository.getAppByUrn.mockResolvedValue({
        id: 1,
        status: 'running',
        port: 10007,
        config: { ...form, port: 10007 },
        appName: 'myapp',
        appStoreSlug: 'ci-marketplace',
      } as any);

      await service.updateAppConfig({ actor: TEST_ACTOR, appUrn, form });

      expect(appEventsQueue.publish).not.toHaveBeenCalled();
    });

    it('lets a form that never named a port follow its listing', async () => {
      appsRepository.getAppByUrn.mockResolvedValue({
        id: 1,
        status: 'stopped',
        port: 7000,
        config: { exposureMode: 'cloudflare', exposedLocal: true },
        appName: 'myapp',
        appStoreSlug: 'ci-marketplace',
      } as any);

      await service.updateAppConfig({ actor: TEST_ACTOR, appUrn, form: { exposureMode: 'cloudflare', exposedLocal: true, enableAuth: true } });

      expect(appsRepository.updateAppById).toHaveBeenCalledWith(1, expect.objectContaining({ port: 8080 }));
    });

    it('sends a subdomain change in one sync that names the app, so the Portal can keep the old address', async () => {
      appsRepository.getAppByUrn.mockResolvedValue({
        id: 1,
        status: 'running',
        appName: 'myapp',
        appStoreSlug: 'ci-marketplace',
        config: { exposureMode: 'cloudflare', localSubdomain: 'old-sub', port: 8080 },
        exposureMode: 'cloudflare',
        exposedLocal: true,
        localSubdomain: 'old-sub',
        port: 8080,
      } as any);
      registrationService.getDeviceRegistrationInfo.mockResolvedValue({
        id: 'org-id',
        tunnelId: 'tunnel-id',
        slug: 'acme',
        hubSubdomain: 'hub1-acme',
      } as any);
      appsRepository.getApps.mockResolvedValue([
        {
          appName: 'myapp',
          appStoreSlug: 'ci-marketplace',
          status: 'running',
          exposureMode: 'cloudflare',
          exposedLocal: true,
          localSubdomain: 'new-sub',
          port: 8080,
        },
      ] as any);
      configService.getConfig.mockReturnValue({
        isProduction: false,
        userSettings: { domain: 'example.com', localDomain: 'ci.lan' },
        domain: 'example.com',
      } as any);
      vi.spyOn(service, 'restartApp').mockResolvedValue({ requestId: crypto.randomUUID() });
      cloudflareClientService.syncState.mockResolvedValue({ ok: true, failed: [], failures: [], synced: 1 });
      const syncSpy = vi.spyOn(exposureSyncService, 'triggerCloudflareSync');

      await service.updateAppConfig({
        actor: TEST_ACTOR,
        appUrn,
        form: { exposureMode: 'cloudflare', exposedLocal: true, localSubdomain: 'new-sub', port: 8080 },
      });

      // A sync without the app reads at the Portal as an app taken offline, and its address goes at once.
      const syncedSubdomains = cloudflareClientService.syncState.mock.calls.map(([, apps]) =>
        (apps as { privilegedKind?: string; subdomain: string }[]).filter((app) => app.privilegedKind !== 'hub').map((app) => app.subdomain),
      );
      expect(syncedSubdomains).toEqual([['new-sub']]);
      expect(logger.info).toHaveBeenCalledWith(expect.stringContaining('Public routing changed'));
      // It claims the restart: `updateAppConfig` fires its own, and a rename reads
      // inside the reconcile as a lost custom hostname.
      expect(syncSpy).toHaveBeenCalledWith({ skipAutoRestartAppUrns: ['myapp:ci-marketplace'] });
    });

    it("sees no new address when a save names the Hub's own domain for a row that stores none", async () => {
      appsRepository.getAppByUrn.mockResolvedValue({
        id: 1,
        status: 'running',
        appName: 'myapp',
        appStoreSlug: 'ci-marketplace',
        config: { exposureMode: 'cloudflare', localSubdomain: 'sub', port: 8080 },
        exposureMode: 'cloudflare',
        exposedLocal: true,
        localSubdomain: 'sub',
        publicDomain: null,
        port: 8080,
      } as any);
      configService.getConfig.mockReturnValue({
        isProduction: false,
        userSettings: { domain: 'example.com', localDomain: 'ci.lan' },
        domain: 'example.com',
      } as any);
      vi.spyOn(service, 'restartApp').mockResolvedValue({ requestId: crypto.randomUUID() });
      const syncSpy = vi.spyOn(exposureSyncService, 'triggerCloudflareSync').mockResolvedValue(undefined);

      await service.updateAppConfig({
        actor: TEST_ACTOR,
        appUrn,
        form: { exposureMode: 'cloudflare', exposedLocal: true, localSubdomain: 'sub', publicDomain: 'example.com', port: 8080 },
      });

      expect(logger.info).not.toHaveBeenCalledWith(expect.stringContaining('Public routing changed'));
      expect(syncSpy).toHaveBeenCalledTimes(1);
      expect(syncSpy).toHaveBeenCalledWith({ skipAutoRestartAppUrns: ['myapp:ci-marketplace'] });
    });

    it('judges the saved row by its stored form, as the sync published it', async () => {
      // A legacy Public web install: the row says `local` + `exposed_local`, the form says
      // `exposedLocal`. Saving the same public settings moves no hostname, so the app has no new address.
      appsRepository.getAppByUrn.mockResolvedValue({
        id: 1,
        status: 'running',
        appName: 'myapp',
        appStoreSlug: 'ci-marketplace',
        config: { exposedLocal: true, localSubdomain: 'sub', port: 8080 },
        exposureMode: 'local',
        exposedLocal: true,
        localSubdomain: 'sub',
        port: 8080,
      } as any);
      configService.getConfig.mockReturnValue({
        isProduction: false,
        userSettings: { domain: 'example.com', localDomain: 'ci.lan' },
        domain: 'example.com',
      } as any);
      vi.spyOn(service, 'restartApp').mockResolvedValue({ requestId: crypto.randomUUID() });
      const syncSpy = vi.spyOn(exposureSyncService, 'triggerCloudflareSync').mockResolvedValue(undefined);

      await service.updateAppConfig({
        actor: TEST_ACTOR,
        appUrn,
        form: { exposureMode: 'cloudflare', exposedLocal: true, localSubdomain: 'sub', port: 8080 },
      });

      expect(logger.info).not.toHaveBeenCalledWith(expect.stringContaining('Public routing changed'));
      expect(syncSpy).toHaveBeenCalledTimes(1);
      expect(syncSpy).toHaveBeenCalledWith({ skipAutoRestartAppUrns: ['myapp:ci-marketplace'] });
    });
  });

  // ────────────────────────────────────────────────────────────────────────
  // Issue #390 — DB-before-SSE ordering tests
  // ────────────────────────────────────────────────────────────────────────
  describe('lifecycle state ordering (issue #390)', () => {
    const appUrn = 'myapp:ci-marketplace' as any;
    const fakeApp = {
      id: 42,
      appName: 'myapp',
      appStoreSlug: 'ci-marketplace',
      status: 'running' as const,
      config: {},
      exposedLocal: false,
    };
    let callOrder: string[];

    /**
     * Helper: flush the fire-and-forget `.then()` chain that lifecycle methods use.
     * Because publish is mocked to resolve immediately, a single microtask flush suffices.
     */
    const flushMicrotasks = () => new Promise<void>((r) => setTimeout(r, 0));

    const getUpdateIndexes = () =>
      callOrder.reduce<number[]>((acc, value, index) => {
        if (value === 'db_update') acc.push(index);
        return acc;
      }, []);

    const expectEventAfterNthUpdate = (event: string, updateIndex: number) => {
      const updates = getUpdateIndexes();
      const persistedIndex = updates[updateIndex];
      expect(persistedIndex).toBeDefined();
      expect(callOrder.indexOf(`sse:${event}`)).toBeGreaterThan(persistedIndex ?? -1);
    };

    const expectEventAfterLastUpdate = (event: string) => {
      const updates = getUpdateIndexes();
      const persistedIndex = updates.at(-1);
      expect(persistedIndex).toBeDefined();
      expect(callOrder.indexOf(`sse:${event}`)).toBeGreaterThan(persistedIndex ?? -1);
    };

    beforeEach(() => {
      callOrder = [];

      appsRepository.getAppByUrn.mockResolvedValue(fakeApp as any);
      appsRepository.updateAppById.mockImplementation(async () => {
        callOrder.push('db_update');
        return fakeApp as any;
      });
      // The completion handlers claim their outcome with a compare-and-set;
      // report it as applied so the SSE ordering under test still fires.
      appsRepository.updateAppByIdIfStatus.mockImplementation(async () => {
        callOrder.push('db_update');
        return true;
      });
      appsRepository.deleteAppById.mockImplementation(async () => {
        callOrder.push('db_delete');
      });
      appsRepository.createApp.mockImplementation(async (data: any) => {
        callOrder.push('db_create');
        return { id: 42, ...data } as any;
      });
      appsRepository.getAppById.mockImplementation(async (id: number) => ({ id, status: 'installing' }) as any);

      sseService.emit.mockImplementation((_channel: any, payload: any) => {
        callOrder.push(`sse:${payload.event}`);
      });

      // Default: commands succeed
      appEventsQueue.publish.mockResolvedValue({ success: true, message: 'OK' } as any);

      vi.spyOn(exposureSyncService, 'syncExposurePublic').mockImplementation(async () => {
        callOrder.push('sync_exposure');
      });

      // Default config for install
      configService.getConfig.mockReturnValue({
        isProduction: false,
        architecture: 'amd64',
        userSettings: { localDomain: 'lan' },
      } as any);

      registrationService.getDeviceRegistrationInfo.mockResolvedValue(null as any);
    });

    // ── startApp ──────────────────────────────────────────────────────────
    it('startApp success: DB committed before SSE', async () => {
      await service.startApp({ actor: TEST_ACTOR, appUrn });
      await flushMicrotasks();

      const dbIdx = callOrder.indexOf('db_update');
      const sseIdx = callOrder.indexOf('sse:start_success');
      expect(dbIdx).toBeGreaterThanOrEqual(0);
      expect(sseIdx).toBeGreaterThan(dbIdx);
    });

    it('startApp error: DB committed before SSE', async () => {
      appEventsQueue.publish.mockResolvedValue({ success: false, message: 'fail' } as any);

      await service.startApp({ actor: TEST_ACTOR, appUrn });
      await flushMicrotasks();

      expectEventAfterNthUpdate('start_error', 1);
    });

    // Reproduces production Sentry issue dfe2be44b8084d35b76c6d1d282c043d (comfyui,
    // failure_phase "start"): the command's errorCode/errorDetail/settingsPath must reach the
    // emitted SSE event, not just its message — otherwise the frontend's Settings deep-link and
    // errorCode-driven i18n (app-actions.tsx) never fire for a start failure.
    it('startApp error: errorCode/errorDetail/settingsPath reach the emitted SSE event', async () => {
      appEventsQueue.publish.mockResolvedValue({
        success: false,
        message: 'This app needs AMD ROCm. Set up ROCm in AI Settings, then retry.',
        errorCode: 'rocm_kfd_missing',
        errorDetail: 'The ROCm compute device (/dev/kfd) was not found on this machine.',
        settingsPath: '/settings?tab=ai&section=rocm',
      } as any);

      await service.startApp({ actor: TEST_ACTOR, appUrn });
      await flushMicrotasks();

      expect(sseService.emit).toHaveBeenCalledWith(
        'app',
        expect.objectContaining({
          event: 'start_error',
          errorCode: 'rocm_kfd_missing',
          errorDetail: 'The ROCm compute device (/dev/kfd) was not found on this machine.',
          settingsPath: '/settings?tab=ai&section=rocm',
        }),
      );
      // The Sentry classification path also needs errorCode — without it, classifyAppFailure
      // has nothing to key off since the friendly message contains no device path or regex hit.
      expect(errorReportingService.reportAppFailure).toHaveBeenCalledWith(expect.objectContaining({ phase: 'start', errorCode: 'rocm_kfd_missing' }));
    });

    it('startApp error: the failing service reaches the emitted SSE event and the app is stopped', async () => {
      const serviceFailure = { kind: 'restarting', service: 'summary-service', exitCode: 126, logLine: 'permission denied' };
      appEventsQueue.publish.mockResolvedValue({
        success: false,
        message: 'summary-service keeps restarting (exit 126): permission denied',
        errorDetail: 'app-summary-service-1 (restarting, exit 126): permission denied',
        serviceFailure,
      } as any);

      await service.startApp({ actor: TEST_ACTOR, appUrn });
      await flushMicrotasks();

      expect(sseService.emit).toHaveBeenCalledWith(
        'app',
        expect.objectContaining({
          event: 'start_error',
          appStatus: 'stopped',
          error: 'summary-service keeps restarting (exit 126)',
          serviceFailure: { kind: 'restarting', service: 'summary-service', exitCode: 126 },
        }),
      );
      expect(appsRepository.updateAppById).toHaveBeenLastCalledWith(expect.anything(), { status: 'stopped' });
    });

    it.each([
      ['start_error', (s: AppLifecycleService) => s.startApp({ actor: TEST_ACTOR, appUrn })],
      ['restart_error', (s: AppLifecycleService) => s.restartApp({ actor: TEST_ACTOR, appUrn })],
    ])('%s carries no log text, since the app topic reaches every signed-in session', async (event, send) => {
      appEventsQueue.publish.mockResolvedValue({
        success: false,
        message: 'web keeps restarting (exit 1): API_KEY=sk-live-abc is invalid',
        errorCode: 'app_service_failed',
        errorDetail: 'app-web-1 (restarting, exit 1): API_KEY=sk-live-abc is invalid',
        serviceFailure: { kind: 'restarting', service: 'web', exitCode: 1, logLine: 'API_KEY=sk-live-abc is invalid' },
      } as any);

      await send(service);
      await flushMicrotasks();

      const emitted = sseService.emit.mock.calls.find(([, data]) => (data as { event?: string }).event === event);
      expect(emitted).toBeDefined();
      expect(JSON.stringify(emitted)).not.toContain('sk-live-abc');
      expect(errorReportingService.reportAppFailure).toHaveBeenCalledWith({
        appUrn,
        phase: event === 'start_error' ? 'start' : 'restart',
        message: 'web keeps restarting (exit 1)',
        errorCode: 'app_service_failed',
      });
      expect(JSON.stringify(errorReportingService.reportAppFailure.mock.calls)).not.toContain('sk-live-abc');
    });

    it('a failure with no service keeps its message and detail on the event', async () => {
      appEventsQueue.publish.mockResolvedValue({ success: false, message: 'compose failed', errorDetail: 'port is taken' } as any);

      await service.startApp({ actor: TEST_ACTOR, appUrn });
      await flushMicrotasks();

      expect(sseService.emit).toHaveBeenCalledWith(
        'app',
        expect.objectContaining({ event: 'start_error', error: 'compose failed', errorDetail: 'port is taken' }),
      );
    });

    it('startApp error: a failed install stays one when a start sent to it through the API fails too', async () => {
      appsRepository.getAppByUrn.mockResolvedValue({ id: 1, status: 'install_failed', config: {} } as any);
      appEventsQueue.publish.mockResolvedValue({ success: false, message: 'summary-service keeps restarting (exit 126)' } as any);

      await service.startApp({ actor: TEST_ACTOR, appUrn });
      await flushMicrotasks();

      expect(appsRepository.updateAppById).toHaveBeenLastCalledWith(1, { status: 'install_failed' });
      expect(sseService.emit).toHaveBeenCalledWith('app', expect.objectContaining({ event: 'start_error', appStatus: 'install_failed' }));
    });

    it('startApp: transitional status_change emitted after DB commit', async () => {
      await service.startApp({ actor: TEST_ACTOR, appUrn });

      const dbIdx = callOrder.indexOf('db_update');
      const sseIdx = callOrder.indexOf('sse:status_change');
      expect(dbIdx).toBeGreaterThanOrEqual(0);
      expect(sseIdx).toBeGreaterThan(dbIdx);
    });

    // ── stopApp ──────────────────────────────────────────────────────────
    it('stopApp success: DB committed before SSE', async () => {
      await service.stopApp({ actor: TEST_ACTOR, appUrn });
      await flushMicrotasks();

      expectEventAfterNthUpdate('stop_success', 1);
    });

    it('stopApp error: DB committed before SSE', async () => {
      appEventsQueue.publish.mockResolvedValue({ success: false, message: 'fail' } as any);

      await service.stopApp({ actor: TEST_ACTOR, appUrn });
      await flushMicrotasks();

      expectEventAfterNthUpdate('stop_error', 1);
    });

    it('stopApp error: errorCode/errorDetail/settingsPath reach the emitted SSE event', async () => {
      appEventsQueue.publish.mockResolvedValue({
        success: false,
        message: 'This app needs AMD ROCm. Set up ROCm in AI Settings, then retry.',
        errorCode: 'rocm_kfd_missing',
        errorDetail: 'The ROCm compute device (/dev/kfd) was not found on this machine.',
        settingsPath: '/settings?tab=ai&section=rocm',
      } as any);

      await service.stopApp({ actor: TEST_ACTOR, appUrn });
      await flushMicrotasks();

      expect(sseService.emit).toHaveBeenCalledWith(
        'app',
        expect.objectContaining({
          event: 'stop_error',
          errorCode: 'rocm_kfd_missing',
          errorDetail: 'The ROCm compute device (/dev/kfd) was not found on this machine.',
          settingsPath: '/settings?tab=ai&section=rocm',
        }),
      );
    });

    it('stopApp: transitional status_change emitted after DB commit', async () => {
      await service.stopApp({ actor: TEST_ACTOR, appUrn });

      const dbIdx = callOrder.indexOf('db_update');
      const sseIdx = callOrder.indexOf('sse:status_change');
      expect(sseIdx).toBeGreaterThan(dbIdx);
    });

    it('forceStopApp error restores the previous app status', async () => {
      appsRepository.getAppByUrn.mockResolvedValue({ ...fakeApp, status: 'restarting' } as any);
      appRuntimeMonitor.getAppRuntimeHealth.mockResolvedValue({
        appUrn,
        appName: 'myapp',
        status: 'restarting',
        cpuPercent: 99,
        memoryUsageBytes: 0,
        memoryLimitBytes: 0,
        highCpu: true,
        sustainedHighCpu: true,
        responsive: false,
        degraded: true,
        forceStopEligible: true,
        reason: 'App unresponsive',
        cpuLimit: null,
        usesDefaultCpuLimit: false,
        sampledAt: new Date().toISOString(),
        containers: [],
      } as any);
      dockerService.forceStopApp.mockRejectedValue(new Error('boom'));

      await expect(service.forceStopApp({ appUrn })).rejects.toThrow();

      expect(appsRepository.updateAppById).toHaveBeenLastCalledWith(42, { status: 'restarting' });
      expect(sseService.emit).toHaveBeenCalledWith(
        'app',
        expect.objectContaining({ event: 'stop_error', appUrn, appStatus: 'restarting', error: 'boom' }),
      );
    });

    it('forceStopApp acquires the app mutex before running docker operations', async () => {
      appRuntimeMonitor.getAppRuntimeHealth.mockResolvedValue({
        appUrn,
        appName: 'myapp',
        status: 'running',
        cpuPercent: 99,
        memoryUsageBytes: 0,
        memoryLimitBytes: 0,
        highCpu: true,
        sustainedHighCpu: true,
        responsive: false,
        degraded: true,
        forceStopEligible: true,
        reason: 'App unresponsive',
        cpuLimit: null,
        usesDefaultCpuLimit: false,
        sampledAt: new Date().toISOString(),
        containers: [],
      } as any);

      await service.forceStopApp({ appUrn });

      expect(mutex.acquire).toHaveBeenCalledWith(appUrn);
      expect(mutex.acquire).not.toHaveBeenCalledWith('__install-pipeline__');
    });

    // ── restartApp ───────────────────────────────────────────────────────
    it('restartApp success: DB committed before SSE', async () => {
      await service.restartApp({ actor: TEST_ACTOR, appUrn });
      await flushMicrotasks();

      expectEventAfterNthUpdate('restart_success', 1);
    });

    it.each([
      ['succeeds', { success: true, message: 'OK' }],
      ['fails', { success: false, message: 'fail' }],
    ])('restartApp sends the purge a config save left due once the restart %s', async (_label, outcome) => {
      appEventsQueue.publish.mockResolvedValue(outcome as any);
      const purge = vi.spyOn(exposureSyncService, 'purgeEdgeCache').mockResolvedValue(undefined);
      exposureSyncService.markEdgeCachePurgeDue(appUrn);

      await service.restartApp({ actor: TEST_ACTOR, appUrn });
      await flushMicrotasks();

      expect(purge).toHaveBeenCalledTimes(1);
      expect(purge).toHaveBeenCalledWith(appUrn);

      // Sent once: the next restart has nothing due.
      await service.restartApp({ actor: TEST_ACTOR, appUrn });
      await flushMicrotasks();
      expect(purge).toHaveBeenCalledTimes(1);
    });

    it('restartApp dispatched before a config save leaves its purge to the restart that runs the new login', async () => {
      let settle!: (value: unknown) => void;
      appEventsQueue.publish.mockReturnValueOnce(new Promise((resolve) => (settle = resolve)) as any);
      const purge = vi.spyOn(exposureSyncService, 'purgeEdgeCache').mockResolvedValue(undefined);

      await service.restartApp({ actor: TEST_ACTOR, appUrn });
      exposureSyncService.markEdgeCachePurgeDue(appUrn);
      settle({ success: true, message: 'OK' });
      await flushMicrotasks();

      expect(purge).not.toHaveBeenCalled();
      expect(exposureSyncService.isEdgeCachePurgeDue(appUrn)).toBe(true);
    });

    it.each([
      ['refused before it touched a container', { success: false, message: 'device gone', rolledBack: true }],
      ['never taken by the queue', { success: false, message: 'queue down', errorCode: QUEUE_UNAVAILABLE_CODE }],
      ['cancelled by a person', { success: false, message: 'cancelled', cancelled: true, rolledBack: true }],
    ])('restartApp %s purges and leaves the purge due, since the old container still runs', async (_label, outcome) => {
      appEventsQueue.publish.mockResolvedValue(outcome as any);
      const purge = vi.spyOn(exposureSyncService, 'purgeEdgeCache').mockResolvedValue(undefined);
      exposureSyncService.markEdgeCachePurgeDue(appUrn);

      await service.restartApp({ actor: TEST_ACTOR, appUrn });
      await flushMicrotasks();

      expect(purge).toHaveBeenCalledTimes(1);
      expect(exposureSyncService.isEdgeCachePurgeDue(appUrn)).toBe(true);
    });

    it('startApp sends the purge a config save left due once the start settles', async () => {
      appsRepository.getAppByUrn.mockResolvedValue({ ...fakeApp, status: 'stopped' } as any);
      appEventsQueue.publish.mockResolvedValue({ success: true, message: 'OK' } as any);
      const purge = vi.spyOn(exposureSyncService, 'purgeEdgeCache').mockResolvedValue(undefined);
      exposureSyncService.markEdgeCachePurgeDue(appUrn);

      await service.startApp({ actor: TEST_ACTOR, appUrn });
      await flushMicrotasks();

      expect(purge).toHaveBeenCalledTimes(1);
      expect(exposureSyncService.isEdgeCachePurgeDue(appUrn)).toBe(false);
    });

    it('restartApp error: DB committed before SSE', async () => {
      appEventsQueue.publish.mockResolvedValue({ success: false, message: 'fail' } as any);

      await service.restartApp({ actor: TEST_ACTOR, appUrn });
      await flushMicrotasks();

      expectEventAfterNthUpdate('restart_error', 1);
    });

    // A device present at install time can be gone by a later restart (ROCm/KVM modules not
    // yet loaded at boot, host reconfigured) — the classification fields must reach the client
    // the same way they do for start.
    it('restartApp error: errorCode/errorDetail/settingsPath reach the emitted SSE event', async () => {
      appEventsQueue.publish.mockResolvedValue({
        success: false,
        message: 'This app needs AMD ROCm. Set up ROCm in AI Settings, then retry.',
        errorCode: 'rocm_kfd_missing',
        errorDetail: 'The ROCm compute device (/dev/kfd) was not found on this machine.',
        settingsPath: '/settings?tab=ai&section=rocm',
      } as any);

      await service.restartApp({ actor: TEST_ACTOR, appUrn });
      await flushMicrotasks();

      expect(sseService.emit).toHaveBeenCalledWith(
        'app',
        expect.objectContaining({
          event: 'restart_error',
          errorCode: 'rocm_kfd_missing',
          errorDetail: 'The ROCm compute device (/dev/kfd) was not found on this machine.',
          settingsPath: '/settings?tab=ai&section=rocm',
        }),
      );
    });

    it('restartApp error: the failing service reaches the emitted SSE event', async () => {
      const serviceFailure = { kind: 'exited', service: 'migrate', exitCode: 1 };
      appEventsQueue.publish.mockResolvedValue({ success: false, message: 'migrate exited (exit 1)', serviceFailure } as any);

      await service.restartApp({ actor: TEST_ACTOR, appUrn });
      await flushMicrotasks();

      expect(sseService.emit).toHaveBeenCalledWith('app', expect.objectContaining({ event: 'restart_error', serviceFailure }));
    });

    it('restartApp: transitional status_change emitted after DB commit', async () => {
      await service.restartApp({ actor: TEST_ACTOR, appUrn });

      const dbIdx = callOrder.indexOf('db_update');
      const sseIdx = callOrder.indexOf('sse:status_change');
      expect(sseIdx).toBeGreaterThan(dbIdx);
    });

    // ── startAppAndWait / restartAppAndWait ─────────────────────────────
    // These are separate await-based code paths from startApp/restartApp (used by callers like
    // post-update restart that must block on the outcome, not just publishing) with their own
    // destructure-and-cast of the queue result — worth covering independently of the .then()-based
    // variants above, since a mistake in one does not imply a mistake in the other.
    it('startAppAndWait error: errorCode/errorDetail/settingsPath reach the emitted SSE event', async () => {
      appEventsQueue.publish.mockResolvedValue({
        success: false,
        message: 'This app needs AMD ROCm. Set up ROCm in AI Settings, then retry.',
        errorCode: 'rocm_kfd_missing',
        errorDetail: 'The ROCm compute device (/dev/kfd) was not found on this machine.',
        settingsPath: '/settings?tab=ai&section=rocm',
      } as any);

      const result = await service.startAppAndWait({ appUrn });

      expect(result).toBe(false);
      expect(sseService.emit).toHaveBeenCalledWith(
        'app',
        expect.objectContaining({
          event: 'start_error',
          errorCode: 'rocm_kfd_missing',
          errorDetail: 'The ROCm compute device (/dev/kfd) was not found on this machine.',
          settingsPath: '/settings?tab=ai&section=rocm',
        }),
      );
    });

    it('startAppAndWait and restartAppAndWait answer false for a crash loop and name the service', async () => {
      const serviceFailure = { kind: 'restarting', service: 'summary-service', exitCode: 126 };
      appEventsQueue.publish.mockResolvedValue({ success: false, message: 'summary-service keeps restarting (exit 126)', serviceFailure } as any);

      await expect(service.startAppAndWait({ appUrn })).resolves.toBe(false);
      expect(sseService.emit).toHaveBeenCalledWith('app', expect.objectContaining({ event: 'start_error', serviceFailure }));

      await expect(service.restartAppAndWait({ appUrn })).resolves.toBe(false);
      expect(sseService.emit).toHaveBeenCalledWith('app', expect.objectContaining({ event: 'restart_error', serviceFailure }));
    });

    it('startAppAndWait recreates the containers unless asked to leave unchanged ones running', async () => {
      await service.startAppAndWait({ appUrn, skipPull: true });
      await service.startAppAndWait({ appUrn, skipPull: true, onlyRecreateChanged: true });

      const forms = appEventsQueue.publish.mock.calls.map(([message]) => (message as any).form);
      expect(forms[0]).not.toHaveProperty('onlyRecreateChanged');
      expect(forms[1]).toMatchObject({ skipPull: true, onlyRecreateChanged: true });
    });

    it('startAppAndWait ignores an onlyRecreateChanged left in the stored config', async () => {
      appsRepository.getAppByUrn.mockResolvedValue({ ...fakeApp, config: { onlyRecreateChanged: true } } as any);

      await service.startAppAndWait({ appUrn, skipPull: true });

      const [form] = appEventsQueue.publish.mock.calls.map(([message]) => (message as any).form);
      expect(form).not.toHaveProperty('onlyRecreateChanged');
    });

    it('restartAppAndWait ignores a stopIfNotUp left in the stored config', async () => {
      appsRepository.getAppByUrn.mockResolvedValue({ ...fakeApp, config: { stopIfNotUp: true } } as any);

      await service.restartAppAndWait({ appUrn, skipPull: true });

      const [form] = appEventsQueue.publish.mock.calls.map(([message]) => (message as any).form);
      expect(form).not.toHaveProperty('stopIfNotUp');
      expect(form).toMatchObject({ skipPull: true });
    });

    it('restartAppAndWait error: errorCode/errorDetail/settingsPath reach the emitted SSE event', async () => {
      appEventsQueue.publish.mockResolvedValue({
        success: false,
        message: 'This app needs AMD ROCm. Set up ROCm in AI Settings, then retry.',
        errorCode: 'rocm_kfd_missing',
        errorDetail: 'The ROCm compute device (/dev/kfd) was not found on this machine.',
        settingsPath: '/settings?tab=ai&section=rocm',
      } as any);

      const result = await service.restartAppAndWait({ appUrn });

      expect(result).toBe(false);
      expect(sseService.emit).toHaveBeenCalledWith(
        'app',
        expect.objectContaining({
          event: 'restart_error',
          errorCode: 'rocm_kfd_missing',
          errorDetail: 'The ROCm compute device (/dev/kfd) was not found on this machine.',
          settingsPath: '/settings?tab=ai&section=rocm',
        }),
      );
    });

    // ── uninstallApp ─────────────────────────────────────────────────────
    it('uninstallApp success: syncs exposure before uninstall_success SSE', async () => {
      await service.uninstallApp({ actor: TEST_ACTOR, appUrn, deleteAllData: true });
      await flushMicrotasks();

      const delIdx = callOrder.indexOf('db_delete');
      const syncIdx = callOrder.indexOf('sync_exposure');
      const sseIdx = callOrder.indexOf('sse:uninstall_success');
      expect(delIdx).toBeGreaterThanOrEqual(0);
      expect(syncIdx).toBeGreaterThan(delIdx);
      expect(sseIdx).toBeGreaterThan(syncIdx);
      expect(backupManager.deleteAppBackupsByUrn).toHaveBeenCalledWith(appUrn);
      expect(appEventsQueue.publish).toHaveBeenCalledWith(expect.objectContaining({ command: 'uninstall', appUrn, deleteAllData: true }));
    });

    it('uninstallApp error: DB committed before SSE', async () => {
      appEventsQueue.publish.mockResolvedValue({ success: false, message: 'fail' } as any);

      await service.uninstallApp({ actor: TEST_ACTOR, appUrn, deleteAllData: false });
      await flushMicrotasks();

      expectEventAfterNthUpdate('uninstall_error', 1);
      // Backups follow the data choice: preserving app data/volumes preserves the backups too (#908).
      expect(backupManager.deleteAppBackupsByUrn).not.toHaveBeenCalled();
      expect(appEventsQueue.publish).toHaveBeenCalledWith(expect.objectContaining({ command: 'uninstall', appUrn, deleteAllData: false }));
    });

    it('uninstallApp error: errorCode/errorDetail/settingsPath reach the emitted SSE event', async () => {
      appEventsQueue.publish.mockResolvedValue({
        success: false,
        message: 'This app needs AMD ROCm. Set up ROCm in AI Settings, then retry.',
        errorCode: 'rocm_kfd_missing',
        errorDetail: 'The ROCm compute device (/dev/kfd) was not found on this machine.',
        settingsPath: '/settings?tab=ai&section=rocm',
      } as any);

      await service.uninstallApp({ actor: TEST_ACTOR, appUrn, deleteAllData: false });
      await flushMicrotasks();

      expect(sseService.emit).toHaveBeenCalledWith(
        'app',
        expect.objectContaining({
          event: 'uninstall_error',
          errorCode: 'rocm_kfd_missing',
          errorDetail: 'The ROCm compute device (/dev/kfd) was not found on this machine.',
          settingsPath: '/settings?tab=ai&section=rocm',
        }),
      );
    });

    // Each scenario is its own `it` so a regression in one reports independently —
    // packed into a single test, an early failure hides whether the later rules still hold.
    it('keeps backups when the user chose to keep the data (#908)', async () => {
      await service.uninstallApp({ actor: TEST_ACTOR, appUrn, deleteAllData: false });
      await flushMicrotasks();

      expect(backupManager.deleteAppBackupsByUrn).not.toHaveBeenCalled();
    });

    it('keeps backups when the uninstall FAILED, even with deleteAllData (#908)', async () => {
      // The app and all of its live data survive a failed uninstall, so the safety net
      // has to survive with it. Deleting before the worker ran left the app installed
      // but unrecoverable.
      appEventsQueue.publish.mockResolvedValueOnce({ success: false, message: 'fail' } as any);

      await service.uninstallApp({ actor: TEST_ACTOR, appUrn, deleteAllData: true });
      await flushMicrotasks();

      expect(backupManager.deleteAppBackupsByUrn).not.toHaveBeenCalled();
    });

    it('keeps backups when the data wipe was only partial (#908)', async () => {
      // A remnant means the app's data demonstrably survived on disk. Discarding its
      // backups here is the same inversion at the other end: data kept, safety net gone.
      appEventsQueue.publish.mockResolvedValueOnce({
        success: true,
        message: 'partial',
        warningCode: 'APP_UNINSTALL_PARTIAL_REMNANT',
        warningDetail: '/srv/app-data/store/app',
      } as any);

      await service.uninstallApp({ actor: TEST_ACTOR, appUrn, deleteAllData: true });
      await flushMicrotasks();

      expect(backupManager.deleteAppBackupsByUrn).not.toHaveBeenCalled();
    });

    // The data went, so the backups holding it go too. The remnant is the app's own overrides (#2628).
    it('discards backups when the user config is the only remnant', async () => {
      appEventsQueue.publish.mockResolvedValueOnce({
        success: true,
        message: 'partial',
        warningCode: 'APP_UNINSTALL_PARTIAL_REMNANT',
        warningDetail: '/srv/user-config/store/app',
        appDataLeft: false,
      } as any);

      await service.uninstallApp({ actor: TEST_ACTOR, appUrn, deleteAllData: true });
      await flushMicrotasks();

      expect(backupManager.deleteAppBackupsByUrn).toHaveBeenCalledWith(appUrn);
      expect(sseService.emit).toHaveBeenCalledWith(
        'app',
        expect.objectContaining({
          event: 'uninstall_success',
          warningCode: 'APP_UNINSTALL_PARTIAL_REMNANT',
          warningDetail: '/srv/user-config/store/app',
        }),
      );
    });

    it('keeps backups when the command says the data was left', async () => {
      appEventsQueue.publish.mockResolvedValueOnce({
        success: true,
        message: 'partial',
        warningCode: 'APP_UNINSTALL_PARTIAL_REMNANT',
        warningDetail: '/srv/app-data/store/app\n/srv/user-config/store/app',
        appDataLeft: true,
      } as any);

      await service.uninstallApp({ actor: TEST_ACTOR, appUrn, deleteAllData: true });
      await flushMicrotasks();

      expect(backupManager.deleteAppBackupsByUrn).not.toHaveBeenCalled();
    });

    it('names both the user config and the backups when neither could be removed', async () => {
      appEventsQueue.publish.mockResolvedValueOnce({
        success: true,
        message: 'partial',
        warningCode: 'APP_UNINSTALL_PARTIAL_REMNANT',
        warningDetail: '/srv/user-config/store/app',
        appDataLeft: false,
      } as any);
      backupManager.deleteAppBackupsByUrn.mockRejectedValueOnce(new Error('EACCES'));
      backupManager.getAppBackupsHostDir.mockReturnValueOnce('/srv/hub/backups/store/app');

      await service.uninstallApp({ actor: TEST_ACTOR, appUrn, deleteAllData: true });
      await flushMicrotasks();

      expect(sseService.emit).toHaveBeenCalledWith(
        'app',
        expect.objectContaining({
          event: 'uninstall_success',
          warningCode: 'APP_UNINSTALL_PARTIAL_REMNANT',
          warningDetail: '/srv/user-config/store/app\n/srv/hub/backups/store/app',
        }),
      );
    });

    it('discards backups on a clean delete-all-data uninstall (#908)', async () => {
      await service.uninstallApp({ actor: TEST_ACTOR, appUrn, deleteAllData: true });
      await flushMicrotasks();

      expect(backupManager.deleteAppBackupsByUrn).toHaveBeenCalledWith(appUrn);
    });

    it('warns instead of claiming a clean removal when the backups could not be deleted (#908)', async () => {
      // The user asked for every trace of the app to go. If the archives survive, saying
      // "uninstalled successfully" is a lie — reuse the #907 remnant channel.
      backupManager.deleteAppBackupsByUrn.mockRejectedValueOnce(new Error('EACCES'));
      backupManager.getAppBackupsHostDir.mockReturnValueOnce('/srv/hub/backups/store/app');

      await service.uninstallApp({ actor: TEST_ACTOR, appUrn, deleteAllData: true });
      await flushMicrotasks();

      // The detail must travel with the code: the client only renders an actionable
      // manual-cleanup command when a path is present, and falls back to a generic
      // "some files remain" toast without one. It must point at the BACKUP directory —
      // this arm fires only when the app-data wipe already succeeded.
      expect(sseService.emit).toHaveBeenCalledWith(
        'app',
        expect.objectContaining({
          event: 'uninstall_success',
          warningCode: 'APP_UNINSTALL_PARTIAL_REMNANT',
          warningDetail: '/srv/hub/backups/store/app',
        }),
      );
    });

    it('still warns when the backups host path cannot be resolved, just without a command (#908)', async () => {
      // A misconfigured (non-absolute) ROOT_FOLDER_HOST yields no path. Guidance is
      // best-effort: the warning must survive, degrading to the generic toast.
      backupManager.deleteAppBackupsByUrn.mockRejectedValueOnce(new Error('EACCES'));
      backupManager.getAppBackupsHostDir.mockReturnValueOnce(undefined);

      await service.uninstallApp({ actor: TEST_ACTOR, appUrn, deleteAllData: true });
      await flushMicrotasks();

      expect(sseService.emit).toHaveBeenCalledWith(
        'app',
        expect.objectContaining({ event: 'uninstall_success', warningCode: 'APP_UNINSTALL_PARTIAL_REMNANT', warningDetail: undefined }),
      );
    });

    it('uninstallApp success: threads the command warningCode + warningDetail into the uninstall_success SSE (#907)', async () => {
      appEventsQueue.publish.mockResolvedValueOnce({
        success: true,
        message: 'partial',
        warningCode: 'APP_UNINSTALL_PARTIAL_REMNANT',
        warningDetail: '/srv/app-data/store/app',
      } as any);

      await service.uninstallApp({ actor: TEST_ACTOR, appUrn, deleteAllData: true });
      await flushMicrotasks();

      expect(sseService.emit).toHaveBeenCalledWith(
        'app',
        expect.objectContaining({
          event: 'uninstall_success',
          appUrn,
          warningCode: 'APP_UNINSTALL_PARTIAL_REMNANT',
          warningDetail: '/srv/app-data/store/app',
        }),
      );
    });

    // ── resetApp ─────────────────────────────────────────────────────────
    it('resetApp success: DB committed before SSE', async () => {
      appsRepository.getAppByUrn.mockResolvedValue({ ...fakeApp, status: 'stopped' } as any);

      await service.resetApp({ actor: TEST_ACTOR, appUrn });
      await flushMicrotasks();

      expectEventAfterLastUpdate('reset_success');
    });

    it('resetApp error: DB committed before SSE', async () => {
      appEventsQueue.publish.mockResolvedValue({ success: false, message: 'fail' } as any);

      await service.resetApp({ actor: TEST_ACTOR, appUrn });
      await flushMicrotasks();

      expectEventAfterNthUpdate('reset_error', 1);
    });

    it('resetApp error restores the previous status in the SSE payload', async () => {
      appsRepository.getAppByUrn.mockResolvedValue({ ...fakeApp, status: 'stopped' } as any);
      appEventsQueue.publish.mockResolvedValue({ success: false, message: 'fail' } as any);

      await service.resetApp({ actor: TEST_ACTOR, appUrn });
      await flushMicrotasks();

      expect(sseService.emit).toHaveBeenCalledWith('app', expect.objectContaining({ event: 'reset_error', appStatus: 'stopped', error: 'fail' }));
    });

    it('resetApp error: errorCode/errorDetail/settingsPath reach the emitted SSE event', async () => {
      appEventsQueue.publish.mockResolvedValue({
        success: false,
        message: 'This app needs AMD ROCm. Set up ROCm in AI Settings, then retry.',
        errorCode: 'rocm_kfd_missing',
        errorDetail: 'The ROCm compute device (/dev/kfd) was not found on this machine.',
        settingsPath: '/settings?tab=ai&section=rocm',
      } as any);

      await service.resetApp({ actor: TEST_ACTOR, appUrn });
      await flushMicrotasks();

      expect(sseService.emit).toHaveBeenCalledWith(
        'app',
        expect.objectContaining({
          event: 'reset_error',
          errorCode: 'rocm_kfd_missing',
          errorDetail: 'The ROCm compute device (/dev/kfd) was not found on this machine.',
          settingsPath: '/settings?tab=ai&section=rocm',
        }),
      );
    });

    it('resetApp: transitional status_change emitted after DB commit', async () => {
      await service.resetApp({ actor: TEST_ACTOR, appUrn });

      const dbIdx = callOrder.indexOf('db_update');
      const sseIdx = callOrder.indexOf('sse:status_change');
      expect(sseIdx).toBeGreaterThan(dbIdx);
    });

    // ── installApp ───────────────────────────────────────────────────────
    it('installApp success: DB committed before SSE', async () => {
      const baseAppInfo = { id: 'myapp', port: 8080, cihub_app_version: 1, exposable: true, supported_architectures: ['amd64'] };
      marketplaceService.getAppInfoFromAppStoreOrInstalled.mockResolvedValue(baseAppInfo as any);
      appsRepository.getAppByUrn.mockResolvedValue(null as any);
      appsRepository.getAppsByDomain.mockResolvedValue([]);
      appsRepository.getAppsByLocalSubdomain.mockResolvedValue([]);
      appsRepository.getAppsByPort.mockResolvedValue([]);
      appsRepository.getApps.mockResolvedValue([]);

      await service.installApp({ actor: TEST_ACTOR, appUrn, form: {} });
      await flushMicrotasks();

      const createIdx = callOrder.indexOf('db_create');
      const statusChangeIdx = callOrder.indexOf('sse:status_change');
      const updateIdx = callOrder.indexOf('db_update');
      const successIdx = callOrder.indexOf('sse:install_success');

      // status_change emitted after DB create
      expect(statusChangeIdx).toBeGreaterThan(createIdx);
      // DB update to 'running' before install_success SSE
      expect(successIdx).toBeGreaterThan(updateIdx);
    });

    it('installApp error: keeps app record as install_failed before SSE', async () => {
      const baseAppInfo = { id: 'myapp', port: 8080, cihub_app_version: 1, exposable: true, supported_architectures: ['amd64'] };
      marketplaceService.getAppInfoFromAppStoreOrInstalled.mockResolvedValue(baseAppInfo as any);
      appsRepository.getAppByUrn.mockResolvedValue(null as any);
      appsRepository.getApps.mockResolvedValue([]);
      appsRepository.getAppsByDomain.mockResolvedValue([]);
      appsRepository.getAppsByLocalSubdomain.mockResolvedValue([]);
      appsRepository.getAppsByPort.mockResolvedValue([]);
      appEventsQueue.publish.mockResolvedValue({
        success: false,
        message: 'summary-service keeps restarting (exit 126): private app log',
        errorCode: 'app_service_failed',
        serviceFailure: { kind: 'restarting', service: 'summary-service', exitCode: 126, logLine: 'private app log' },
      } as any);

      await service.installApp({ actor: TEST_ACTOR, appUrn, form: {} });
      await flushMicrotasks();

      expect(callOrder).not.toContain('db_delete');
      const updateIdx = callOrder.indexOf('db_update');
      const sseIdx = callOrder.indexOf('sse:install_error');
      expect(updateIdx).toBeGreaterThanOrEqual(0);
      expect(sseIdx).toBeGreaterThan(updateIdx);
      expect(appsRepository.updateAppById).toHaveBeenCalledWith(42, expect.objectContaining({ status: 'install_failed' }));
      expect(errorReportingService.reportAppFailure).toHaveBeenCalledWith({
        appUrn,
        phase: 'install',
        message: 'summary-service keeps restarting (exit 126)',
        errorCode: 'app_service_failed',
      });
      expect(JSON.stringify(errorReportingService.reportAppFailure.mock.calls)).not.toContain('private app log');
    });

    it('installApp error: still emits install_error when install_failed status write fails', async () => {
      const baseAppInfo = { id: 'myapp', port: 8080, cihub_app_version: 1, exposable: true, supported_architectures: ['amd64'] };
      marketplaceService.getAppInfoFromAppStoreOrInstalled.mockResolvedValue(baseAppInfo as any);
      appsRepository.getAppByUrn.mockResolvedValue(null as any);
      appsRepository.getApps.mockResolvedValue([]);
      appsRepository.getAppsByDomain.mockResolvedValue([]);
      appsRepository.getAppsByLocalSubdomain.mockResolvedValue([]);
      appsRepository.getAppsByPort.mockResolvedValue([]);
      appEventsQueue.publish.mockResolvedValue({ success: false, message: 'fail' } as any);
      appsRepository.updateAppById.mockImplementation(async (_id, patch) => {
        if (patch?.status === 'install_failed') {
          throw new Error('invalid input value for enum app_status: "install_failed"');
        }
        callOrder.push('db_update');
        return fakeApp as any;
      });

      await service.installApp({ actor: TEST_ACTOR, appUrn, form: {} });
      await flushMicrotasks();

      expect(callOrder).toContain('sse:install_error');
      expect(sseService.emit).toHaveBeenCalledWith(
        'app',
        expect.objectContaining({ event: 'install_error', appUrn, appStatus: 'install_failed', error: 'fail' }),
      );
      expect(logger.error).toHaveBeenCalledWith(expect.stringContaining("Failed to persist 'install_failed' status"));
    });

    it('installApp error: says where the app is now when the install failed after moving it', async () => {
      const baseAppInfo = { id: 'myapp', port: 8080, cihub_app_version: 1, exposable: true, supported_architectures: ['amd64'] };
      marketplaceService.getAppInfoFromAppStoreOrInstalled.mockResolvedValue(baseAppInfo as any);
      appsRepository.getAppByUrn.mockResolvedValue(null as any);
      appsRepository.getApps.mockResolvedValue([]);
      appsRepository.getAppsByDomain.mockResolvedValue([]);
      appsRepository.getAppsByLocalSubdomain.mockResolvedValue([]);
      appsRepository.getAppsByPort.mockResolvedValue([]);
      appEventsQueue.publish.mockResolvedValue({ success: false, message: 'fail', movedHostPort: { from: 8080, to: 10003 } } as any);

      await service.installApp({ actor: TEST_ACTOR, appUrn, form: {} });
      await flushMicrotasks();

      expect(sseService.emit).toHaveBeenCalledWith(
        'app',
        expect.objectContaining({ event: 'install_error', appUrn, appStatus: 'install_failed', movedHostPort: { from: 8080, to: 10003 } }),
      );
    });

    it('installApp retry: re-queues install when status is install_failed', async () => {
      const baseAppInfo = { id: 'myapp', port: 8080, cihub_app_version: 1, exposable: true, supported_architectures: ['amd64'] };
      marketplaceService.getAppInfoFromAppStoreOrInstalled.mockResolvedValue(baseAppInfo as any);
      appsRepository.getAppByUrn.mockResolvedValue({ ...fakeApp, status: 'install_failed' } as any);
      appsRepository.getAppsByDomain.mockResolvedValue([]);
      appsRepository.getAppsByLocalSubdomain.mockResolvedValue([]);
      appsRepository.getAppsByPort.mockResolvedValue([]);
      appsRepository.getApps.mockResolvedValue([{ ...fakeApp, status: 'install_failed' }] as any);

      await service.installApp({ actor: TEST_ACTOR, appUrn, form: {} });
      await flushMicrotasks();

      expect(appsRepository.createApp).not.toHaveBeenCalled();
      expect(appEventsQueue.publish).toHaveBeenCalledWith(expect.objectContaining({ command: 'install', appUrn }));
      expect(appsRepository.updateAppById).toHaveBeenCalledWith(42, expect.objectContaining({ status: 'installing' }));
    });

    it('installApp retry: syncs exposure from submitted exposedLocal, not stale existing record', async () => {
      const baseAppInfo = { id: 'myapp', port: 8080, cihub_app_version: 1, exposable: true, supported_architectures: ['amd64'] };
      marketplaceService.getAppInfoFromAppStoreOrInstalled.mockResolvedValue(baseAppInfo as any);
      appsRepository.getAppByUrn.mockResolvedValue({
        ...fakeApp,
        status: 'install_failed',
        exposedLocal: false,
      } as any);
      appsRepository.getAppsByDomain.mockResolvedValue([]);
      appsRepository.getAppsByLocalSubdomain.mockResolvedValue([]);
      appsRepository.getAppsByPort.mockResolvedValue([]);
      appsRepository.getApps.mockResolvedValue([]);
      const syncSpy = vi.spyOn(exposureSyncService, 'syncExposurePublic').mockResolvedValue(undefined);

      await service.installApp({ actor: TEST_ACTOR, appUrn, form: { exposedLocal: true } });
      await flushMicrotasks();

      expect(syncSpy).toHaveBeenCalled();
    });

    it('installApp RPC timeout: keeps app record and does not emit install_error', async () => {
      const baseAppInfo = { id: 'myapp', port: 8080, cihub_app_version: 1, exposable: true, supported_architectures: ['amd64'] };
      marketplaceService.getAppInfoFromAppStoreOrInstalled.mockResolvedValue(baseAppInfo as any);
      appsRepository.getAppByUrn.mockResolvedValue(null as any);
      appsRepository.getApps.mockResolvedValue([]);
      appsRepository.getAppsByDomain.mockResolvedValue([]);
      appsRepository.getAppsByLocalSubdomain.mockResolvedValue([]);
      appsRepository.getAppsByPort.mockResolvedValue([]);
      appEventsQueue.publish.mockResolvedValue({ success: false, message: 'RPC response timed out' } as any);

      await service.installApp({ actor: TEST_ACTOR, appUrn, form: {} });
      await flushMicrotasks();

      expect(callOrder).not.toContain('db_delete');
      expect(callOrder).not.toContain('sse:install_error');
    });

    it('installApp: status_change emitted after DB create (not before)', async () => {
      const baseAppInfo = { id: 'myapp', port: 8080, cihub_app_version: 1, exposable: true, supported_architectures: ['amd64'] };
      marketplaceService.getAppInfoFromAppStoreOrInstalled.mockResolvedValue(baseAppInfo as any);
      appsRepository.getAppByUrn.mockResolvedValue(null as any);
      appsRepository.getApps.mockResolvedValue([]);
      appsRepository.getAppsByDomain.mockResolvedValue([]);
      appsRepository.getAppsByLocalSubdomain.mockResolvedValue([]);
      appsRepository.getAppsByPort.mockResolvedValue([]);

      await service.installApp({ actor: TEST_ACTOR, appUrn, form: {} });

      const createIdx = callOrder.indexOf('db_create');
      const sseIdx = callOrder.indexOf('sse:status_change');
      expect(createIdx).toBeGreaterThanOrEqual(0);
      expect(sseIdx).toBeGreaterThan(createIdx);
    });

    // ── updateApp ────────────────────────────────────────────────────────
    it('updateApp error: DB committed before SSE', async () => {
      appEventsQueue.publish.mockResolvedValue({ success: false, message: 'fail' } as any);

      await service.updateApp({ actor: TEST_ACTOR, appUrn, performBackup: false });
      await flushMicrotasks();

      expectEventAfterNthUpdate('update_error', 1);
    });

    it('updateApp error: errorCode/errorDetail/settingsPath reach the emitted SSE event', async () => {
      appEventsQueue.publish.mockResolvedValue({
        success: false,
        message: 'This app needs AMD ROCm. Set up ROCm in AI Settings, then retry.',
        errorCode: 'rocm_kfd_missing',
        errorDetail: 'The ROCm compute device (/dev/kfd) was not found on this machine.',
        settingsPath: '/settings?tab=ai&section=rocm',
      } as any);

      await service.updateApp({ actor: TEST_ACTOR, appUrn, performBackup: false });
      await flushMicrotasks();

      expect(sseService.emit).toHaveBeenCalledWith(
        'app',
        expect.objectContaining({
          event: 'update_error',
          errorCode: 'rocm_kfd_missing',
          errorDetail: 'The ROCm compute device (/dev/kfd) was not found on this machine.',
          settingsPath: '/settings?tab=ai&section=rocm',
        }),
      );
    });

    describe('when the update is in but re-applying its settings is refused', () => {
      const refused = new TranslatableError('APP_ERROR_PORT_ALREADY_IN_USE', { port: '8080', id: 'other' });

      beforeEach(() => {
        vi.spyOn(service, 'updateAppConfig').mockRejectedValue(refused);
        appFilesManager.getInstalledAppInfo.mockResolvedValue({ cihub_app_version: 2 } as any);
      });

      it('records the new version and says the settings stayed as they were', async () => {
        vi.spyOn(service, 'startApp').mockResolvedValue({ requestId: crypto.randomUUID() });

        await service.updateApp({ actor: TEST_ACTOR, appUrn, performBackup: false });
        await flushMicrotasks();

        expect(logger.warn).toHaveBeenCalledWith(
          expect.stringContaining('its settings were not re-applied'),
          expect.objectContaining({ intlParams: { port: '8080', id: 'other' } }),
        );

        expect(appsRepository.updateAppById).toHaveBeenCalledWith(fakeApp.id, expect.objectContaining({ version: 2, status: 'stopped' }));
        expect(sseService.emit).toHaveBeenCalledWith(
          'app',
          expect.objectContaining({ event: 'update_success', appStatus: 'stopped', warningCode: 'APP_UPDATE_SETTINGS_NOT_REAPPLIED' }),
        );
      });

      it('still starts the app if it was running', async () => {
        appsRepository.getAppByUrn.mockResolvedValue({ ...fakeApp, status: 'running' } as any);
        const start = vi.spyOn(service, 'startAppAndWait').mockResolvedValue(true);

        await service.updateApp({ actor: TEST_ACTOR, appUrn, performBackup: false });
        await flushMicrotasks();

        expect(start).toHaveBeenCalledWith(expect.objectContaining({ appUrn, onlyRecreateChanged: true }));
      });
    });

    it('updateApp success carries no warning when the settings re-applied', async () => {
      vi.spyOn(service, 'updateAppConfig').mockResolvedValue({ requestId: crypto.randomUUID() });
      vi.spyOn(service, 'startApp').mockResolvedValue({ requestId: crypto.randomUUID() });
      appFilesManager.getInstalledAppInfo.mockResolvedValue({ cihub_app_version: 2 } as any);

      await service.updateApp({ actor: TEST_ACTOR, appUrn, performBackup: false });
      await flushMicrotasks();

      const success = sseService.emit.mock.calls.find(([, payload]) => (payload as { event?: string }).event === 'update_success');
      expect(success?.[1]).not.toHaveProperty('warningCode');
    });

    it('updateApp success restores stopped state before emitting update_success', async () => {
      vi.spyOn(service, 'updateAppConfig').mockResolvedValue({ requestId: crypto.randomUUID() });
      vi.spyOn(service, 'startApp').mockResolvedValue({ requestId: crypto.randomUUID() });
      appFilesManager.getInstalledAppInfo.mockResolvedValue({ cihub_app_version: 2 } as any);

      await service.updateApp({ actor: TEST_ACTOR, appUrn, performBackup: false });
      await flushMicrotasks();

      expectEventAfterNthUpdate('update_success', 1);
      expect(sseService.emit).toHaveBeenCalledWith('app', expect.objectContaining({ event: 'update_success', appStatus: 'stopped' }));
    });

    it('updateApp tells the command whether the app was running, so a stopped app is not started by its own update', async () => {
      appsRepository.getAppByUrn.mockResolvedValue({ ...fakeApp, status: 'stopped' } as any);

      await service.updateApp({ actor: TEST_ACTOR, appUrn, performBackup: false });
      await flushMicrotasks();

      expect(appEventsQueue.publish).toHaveBeenCalledWith(expect.objectContaining({ command: 'update', wasRunning: false }));
    });

    it.each(['starting', 'restarting', 'running'])('updateApp treats an app that is %s as one to start again afterwards', async (status) => {
      appsRepository.getAppByUrn.mockResolvedValue({ ...fakeApp, status } as any);

      await service.updateApp({ actor: TEST_ACTOR, appUrn, performBackup: false });
      await flushMicrotasks();

      expect(appEventsQueue.publish).toHaveBeenCalledWith(expect.objectContaining({ command: 'update', wasRunning: true }));
    });

    it.each(['stopped', 'stopping', 'missing', 'install_failed'])('updateApp leaves an app that is %s stopped', async (status) => {
      appsRepository.getAppByUrn.mockResolvedValue({ ...fakeApp, status } as any);

      await service.updateApp({ actor: TEST_ACTOR, appUrn, performBackup: false });
      await flushMicrotasks();

      expect(appEventsQueue.publish).toHaveBeenCalledWith(expect.objectContaining({ command: 'update', wasRunning: false }));
    });

    it('updateApp reports a running app as running', async () => {
      await service.updateApp({ actor: TEST_ACTOR, appUrn, performBackup: false });
      await flushMicrotasks();

      expect(appEventsQueue.publish).toHaveBeenCalledWith(expect.objectContaining({ command: 'update', wasRunning: true }));
    });

    it('updateApp success starts a running app without pulling its images a second time', async () => {
      vi.spyOn(service, 'updateAppConfig').mockResolvedValue({ requestId: crypto.randomUUID() });
      const start = vi.spyOn(service, 'startAppAndWait').mockResolvedValue(true);
      appFilesManager.getInstalledAppInfo.mockResolvedValue({ cihub_app_version: 2 } as any);

      await service.updateApp({ actor: TEST_ACTOR, appUrn, performBackup: false });
      await flushMicrotasks();

      expect(start).toHaveBeenCalledWith({ appUrn, skipPull: true, onlyRecreateChanged: true });
    });

    // The command starts the new version of these too, so the row has to be brought to `running` as well.
    it.each(['starting', 'restarting'])('updateApp success records an app that was %s as running', async (status) => {
      appsRepository.getAppByUrn.mockResolvedValue({ ...fakeApp, status } as any);
      vi.spyOn(service, 'updateAppConfig').mockResolvedValue({ requestId: crypto.randomUUID() });
      const start = vi.spyOn(service, 'startAppAndWait').mockResolvedValue(true);
      appFilesManager.getInstalledAppInfo.mockResolvedValue({ cihub_app_version: 2 } as any);

      await service.updateApp({ actor: TEST_ACTOR, appUrn, performBackup: false });
      await flushMicrotasks();

      expect(start).toHaveBeenCalledWith({ appUrn, skipPull: true, onlyRecreateChanged: true });
    });

    // The update command has already started the new version and waited for its health check. A
    // start that recreated it restarted the app a few seconds into its first start: Uptime Kuma 2,
    // converting its data on that start, then crash-looped on "Aggregate table migration is already
    // in progress" (#2106).
    it('updateApp success does not recreate the containers the update command already started', async () => {
      vi.spyOn(service, 'updateAppConfig').mockResolvedValue({ requestId: crypto.randomUUID() });
      appFilesManager.getInstalledAppInfo.mockResolvedValue({ cihub_app_version: 2 } as any);

      await service.updateApp({ actor: TEST_ACTOR, appUrn, performBackup: false });
      await flushMicrotasks();

      const starts = appEventsQueue.publish.mock.calls.map(([message]) => message as any).filter((message) => message.command === 'start');
      expect(starts).toHaveLength(1);
      expect(starts[0].form).toMatchObject({ skipPull: true, onlyRecreateChanged: true });
      expect(sseService.emit).toHaveBeenCalledWith('app', expect.objectContaining({ event: 'start_success', appStatus: 'running' }));
    });

    it('updateApp success leaves a stopped app stopped and does not start it', async () => {
      appsRepository.getAppByUrn.mockResolvedValue({ ...fakeApp, status: 'stopped' } as any);
      vi.spyOn(service, 'updateAppConfig').mockResolvedValue({ requestId: crypto.randomUUID() });
      const start = vi.spyOn(service, 'startAppAndWait').mockResolvedValue(true);
      appFilesManager.getInstalledAppInfo.mockResolvedValue({ cihub_app_version: 2 } as any);

      await service.updateApp({ actor: TEST_ACTOR, appUrn, performBackup: false });
      await flushMicrotasks();

      expect(start).not.toHaveBeenCalled();
      expect(sseService.emit).toHaveBeenCalledWith('app', expect.objectContaining({ event: 'update_success', appStatus: 'stopped' }));
    });

    it('updateApp tells the command the status the app had, for a cancel to put it back on', async () => {
      appsRepository.getAppByUrn.mockResolvedValue({ ...fakeApp, status: 'restarting' } as any);

      await service.updateApp({ actor: TEST_ACTOR, appUrn, performBackup: false });
      await flushMicrotasks();

      expect(appEventsQueue.publish).toHaveBeenCalledWith(expect.objectContaining({ command: 'update', statusBeforeUpdate: 'restarting' }));
    });

    it('updateApp leaves a cancelled update to the worker, which settled it', async () => {
      appEventsQueue.publish.mockResolvedValue({
        success: false,
        cancelled: true,
        rolledBack: true,
        cancelledStatus: 'running',
        message: 'cancelled',
      } as any);

      await service.updateApp({ actor: TEST_ACTOR, appUrn, performBackup: false });
      await flushMicrotasks();

      expect(sseService.emit).not.toHaveBeenCalledWith('app', expect.objectContaining({ event: 'update_error' }));
      expect(sseService.emit).not.toHaveBeenCalledWith('app', expect.objectContaining({ event: 'update_success' }));
    });

    it('updateApp failure after the previous version was put back leaves a running app running', async () => {
      appEventsQueue.publish.mockResolvedValue({ success: false, message: 'fail', rolledBack: true } as any);

      await service.updateApp({ actor: TEST_ACTOR, appUrn, performBackup: false });
      await flushMicrotasks();

      expect(sseService.emit).toHaveBeenCalledWith('app', expect.objectContaining({ event: 'update_error', appStatus: 'running' }));
    });

    it('updateApp failure with no rollback still reports a previously running app as stopped', async () => {
      appEventsQueue.publish.mockResolvedValue({ success: false, message: 'fail' } as any);

      await service.updateApp({ actor: TEST_ACTOR, appUrn, performBackup: false });
      await flushMicrotasks();

      expect(sseService.emit).toHaveBeenCalledWith('app', expect.objectContaining({ event: 'update_error', appStatus: 'stopped' }));
    });

    it.each([
      { reply: { rolledBack: true }, rolledBack: true },
      { reply: { rolledBack: false }, rolledBack: false },
      // Never sent to a worker, so the app is as it was.
      { reply: { errorCode: QUEUE_UNAVAILABLE_CODE }, rolledBack: true },
      // Nobody knows, for instance after a reply that never came.
      { reply: {}, rolledBack: undefined },
    ])('updateApp failure says whether the previous version is back ($reply)', async ({ reply, rolledBack }) => {
      appEventsQueue.publish.mockResolvedValue({ success: false, message: 'fail', ...reply } as any);

      await service.updateApp({ actor: TEST_ACTOR, appUrn, performBackup: false });
      await flushMicrotasks();

      const failure = sseService.emit.mock.calls.map(([, data]) => data as Record<string, unknown>).find((data) => data.event === 'update_error');
      expect(failure?.rolledBack).toBe(rolledBack);
      expect(agentNotifyService.notify.mock.calls.find(([event]) => event === 'update_error')?.[1]).toEqual({ appUrn, rolledBack });
    });

    // The command started the new version of these too, so with no rollback they are no more running than a running one.
    it.each(['starting', 'restarting'])('updateApp failure with no rollback reports an app that was %s as stopped', async (status) => {
      appsRepository.getAppByUrn.mockResolvedValue({ ...fakeApp, status } as any);
      appEventsQueue.publish.mockResolvedValue({ success: false, message: 'fail' } as any);

      await service.updateApp({ actor: TEST_ACTOR, appUrn, performBackup: false });
      await flushMicrotasks();

      expect(sseService.emit).toHaveBeenCalledWith('app', expect.objectContaining({ event: 'update_error', appStatus: 'stopped' }));
    });

    it('checks the downloaded update before changing a running app and releases its claim on refusal', async () => {
      appStoreService.getAppStoreBySlug.mockResolvedValue({ slug: 'ci-marketplace', url: 'http://portal/api', type: 'ci_cloud_api' } as never);
      reposHelpers.downloadAppFiles.mockResolvedValue({ success: true, message: 'downloaded' });
      marketplaceService.getAppUpdateInfo.mockResolvedValue({ minHubVersion: 'v0.3.31' } as never);
      vi.stubEnv('CI_HUB_BUILD_VERSION', 'v0.3.30');
      try {
        await expect(service.updateApp({ actor: TEST_ACTOR, appUrn, performBackup: true })).rejects.toMatchObject({
          message: 'APP_ERROR_MIN_HUB_VERSION',
          response: { intlParams: { id: appUrn, minVersion: 'v0.3.31', running: '0.3.30' } },
        });
        expect(reposHelpers.downloadAppFiles).toHaveBeenCalledBefore(marketplaceService.getAppUpdateInfo);
        expect(appsRepository.updateAppById).not.toHaveBeenCalled();
        expect(appEventsQueue.publish).not.toHaveBeenCalled();
        expect(callOrder).not.toContain('sse:status_change');
        expect(operationRegistry.liveOperation(appUrn)).toBeFalsy();

        vi.stubEnv('CI_HUB_BUILD_VERSION', 'v0.3.31');
        await service.updateApp({ actor: TEST_ACTOR, appUrn, performBackup: true });
        expect(appEventsQueue.publish).toHaveBeenCalledWith(expect.objectContaining({ command: 'update', appUrn }));
        await flushMicrotasks();
      } finally {
        vi.unstubAllEnvs();
      }
    });

    it('updateApp downloads fresh app files for ci_cloud_api stores before queueing (#915)', async () => {
      vi.spyOn(service, 'updateAppConfig').mockResolvedValue({ requestId: crypto.randomUUID() });
      appFilesManager.getInstalledAppInfo.mockResolvedValue({ cihub_app_version: 2 } as any);
      appStoreService.getAppStoreBySlug.mockResolvedValue({ slug: 'ci-marketplace', url: 'http://portal/api', type: 'ci_cloud_api' } as any);
      reposHelpers.downloadAppFiles.mockResolvedValue({ success: true, message: 'App files downloaded' } as any);

      await service.updateApp({ actor: TEST_ACTOR, appUrn, performBackup: false });
      await flushMicrotasks();

      expect(reposHelpers.downloadAppFiles).toHaveBeenCalledWith('http://portal/api', 'ci-marketplace', 'myapp');
      expect(appEventsQueue.publish).toHaveBeenCalledWith(expect.objectContaining({ command: 'update', appUrn }));
    });

    it('updateApp fails fast when the ci_cloud_api file download fails', async () => {
      appStoreService.getAppStoreBySlug.mockResolvedValue({ slug: 'ci-marketplace', url: 'http://portal/api', type: 'ci_cloud_api' } as any);
      reposHelpers.downloadAppFiles.mockResolvedValue({ success: false, message: 'boom' } as any);

      await expect(service.updateApp({ actor: TEST_ACTOR, appUrn, performBackup: false })).rejects.toThrow();
      expect(appEventsQueue.publish).not.toHaveBeenCalledWith(expect.objectContaining({ command: 'update' }));
    });

    // ── exposure sync uses committed state ───────────────────────────────
    it('installApp success: syncExposure reads committed running state (no sleep)', async () => {
      const baseAppInfo = { id: 'myapp', port: 8080, cihub_app_version: 1, exposable: true, supported_architectures: ['amd64'] };
      marketplaceService.getAppInfoFromAppStoreOrInstalled.mockResolvedValue(baseAppInfo as any);
      appsRepository.getAppByUrn.mockResolvedValue(null as any);
      appsRepository.getAppsByDomain.mockResolvedValue([]);
      appsRepository.getAppsByLocalSubdomain.mockResolvedValue([]);
      appsRepository.getAppsByPort.mockResolvedValue([]);
      appsRepository.getApps.mockResolvedValue([]);
      registrationService.getDeviceRegistrationInfo.mockResolvedValue(null as any);

      await service.installApp({ actor: TEST_ACTOR, appUrn, form: { exposedLocal: true } });
      await flushMicrotasks();

      // syncExposure was called (via getApps inside triggerCloudflareSync)
      // and DB was updated to 'running' BEFORE sync was triggered
      const updateIdx = callOrder.indexOf('db_update');
      const successIdx = callOrder.indexOf('sse:install_success');
      expect(updateIdx).toBeGreaterThanOrEqual(0);
      expect(successIdx).toBeGreaterThan(updateIdx);
    });
  });

  describe('memory provider uninstall/reset guard', () => {
    const providerUrn = 'ci-memory:ci-marketplace' as any;
    const nonProviderUrn = 'myapp:ci-marketplace' as any;
    const providerApp = { id: 7, appName: 'ci-memory', appStoreSlug: 'ci-marketplace', status: 'running' as const, config: {}, exposedLocal: false };

    let memoryConnect: { listConnectedConsumers: ReturnType<typeof vi.fn>; handleUninstall: ReturnType<typeof vi.fn> };
    let moduleRefGet: ReturnType<typeof vi.fn>;

    beforeEach(() => {
      memoryConnect = { listConnectedConsumers: vi.fn().mockResolvedValue([]), handleUninstall: vi.fn().mockResolvedValue(undefined) };
      // The guard lazily resolves MemoryConnectService via the (mocked) ModuleRef.
      moduleRefGet = vi.mocked((service as any).moduleRef.get);
      moduleRefGet.mockReturnValue(memoryConnect);
      appsRepository.getAppByUrn.mockResolvedValue(providerApp as any);
      appEventsQueue.publish.mockResolvedValue({ success: true, message: 'OK' } as any);
    });

    it('blocks uninstall of the provider while consumers are connected (409, no side effects)', async () => {
      memoryConnect.listConnectedConsumers.mockResolvedValue([
        { appUrn: 'ci-hermes:ci-marketplace', name: 'Hermes' },
        { appUrn: 'ci-openclaw:ci-marketplace', name: 'OpenClaw' },
      ]);

      await expect(service.uninstallApp({ actor: TEST_ACTOR, appUrn: providerUrn, deleteAllData: true })).rejects.toMatchObject({
        response: { message: 'APP_ERROR_MEMORY_PROVIDER_IN_USE', intlParams: { count: '2', apps: 'Hermes, OpenClaw' } },
        status: 409,
      });

      expect(backupManager.deleteAppBackupsByUrn).not.toHaveBeenCalled();
      expect(appsRepository.updateAppById).not.toHaveBeenCalled();
      expect(sseService.emit).not.toHaveBeenCalled();
      expect(appEventsQueue.publish).not.toHaveBeenCalled();
    });

    it('allows a forced uninstall of the provider despite connected consumers', async () => {
      memoryConnect.listConnectedConsumers.mockResolvedValue([{ appUrn: 'ci-hermes:ci-marketplace', name: 'Hermes' }]);

      await expect(service.uninstallApp({ actor: TEST_ACTOR, appUrn: providerUrn, deleteAllData: true, force: true })).resolves.toMatchObject({
        requestId: expect.any(String),
      });

      expect(memoryConnect.listConnectedConsumers).not.toHaveBeenCalled();
      expect(appEventsQueue.publish).toHaveBeenCalledWith(expect.objectContaining({ command: 'uninstall', appUrn: providerUrn }));
    });

    it('allows uninstall of the provider when no consumers remain', async () => {
      memoryConnect.listConnectedConsumers.mockResolvedValue([]);

      await expect(service.uninstallApp({ actor: TEST_ACTOR, appUrn: providerUrn, deleteAllData: true })).resolves.toMatchObject({
        requestId: expect.any(String),
      });
      expect(appEventsQueue.publish).toHaveBeenCalledWith(expect.objectContaining({ command: 'uninstall', appUrn: providerUrn }));
    });

    it('dispatches the memory-connect cleanup off the response path — a slow sweep never blocks uninstall (#906)', async () => {
      memoryConnect.listConnectedConsumers.mockResolvedValue([]); // guard passes (provider, 0 consumers)
      // Provider teardown re-arms every consumer by restarting containers; that sweep
      // must not hold the HTTP response. A handleUninstall that never settles must
      // still let uninstallApp resolve with a requestId (it would hang if awaited).
      memoryConnect.handleUninstall.mockReturnValue(new Promise<void>(() => {}));

      await expect(service.uninstallApp({ actor: TEST_ACTOR, appUrn: providerUrn, deleteAllData: true })).resolves.toMatchObject({
        requestId: expect.any(String),
      });

      // ...but the cleanup IS dispatched (just not awaited) — guard against a
      // regression that silently drops the sweep from the uninstall path.
      await vi.waitFor(() => expect(memoryConnect.handleUninstall).toHaveBeenCalledWith(providerUrn));
    });

    it('does not consult consumers when uninstalling a non-provider app', async () => {
      appsRepository.getAppByUrn.mockResolvedValue({ ...providerApp, appName: 'myapp' } as any);

      await service.uninstallApp({ actor: TEST_ACTOR, appUrn: nonProviderUrn, deleteAllData: true });

      expect(memoryConnect.listConnectedConsumers).not.toHaveBeenCalled();
    });

    it('fails closed when the memory module cannot be resolved', async () => {
      moduleRefGet.mockReturnValue(undefined);

      await expect(service.uninstallApp({ actor: TEST_ACTOR, appUrn: providerUrn, deleteAllData: true })).rejects.toMatchObject({
        response: { message: 'APP_ERROR_MEMORY_PROVIDER_UNVERIFIABLE' },
        status: 409,
      });
      expect(appEventsQueue.publish).not.toHaveBeenCalled();
    });

    it('blocks reset of the provider while consumers are connected (409, no side effects)', async () => {
      memoryConnect.listConnectedConsumers.mockResolvedValue([{ appUrn: 'ci-hermes:ci-marketplace', name: 'Hermes' }]);

      await expect(service.resetApp({ actor: TEST_ACTOR, appUrn: providerUrn })).rejects.toMatchObject({
        response: { message: 'APP_ERROR_MEMORY_PROVIDER_IN_USE', intlParams: { count: '1', apps: 'Hermes' } },
        status: 409,
      });

      expect(appsRepository.updateAppById).not.toHaveBeenCalled();
      expect(appEventsQueue.publish).not.toHaveBeenCalled();
    });

    it('allows a forced reset of the provider despite connected consumers', async () => {
      memoryConnect.listConnectedConsumers.mockResolvedValue([{ appUrn: 'ci-hermes:ci-marketplace', name: 'Hermes' }]);

      await expect(service.resetApp({ actor: TEST_ACTOR, appUrn: providerUrn, force: true })).resolves.toMatchObject({
        requestId: expect.any(String),
      });
      expect(memoryConnect.listConnectedConsumers).not.toHaveBeenCalled();
      expect(appEventsQueue.publish).toHaveBeenCalledWith(expect.objectContaining({ command: 'reset', appUrn: providerUrn }));
    });
  });

  // The start after the reset refuses such a config, so the app stayed down and its data was gone.
  describe('reset of an app with a user config the sandbox does not allow', () => {
    const appUrn = 'kimai:ci-marketplace' as any;

    beforeEach(() => {
      dockerService.userConfigViolations.mockResolvedValue([{ path: 'services.kimai.oom_score_adj', rule: 'COMPOSE_OVERRIDE_SETTING_NOT_ALLOWED' }]);
      appEventsQueue.publish.mockResolvedValue({ success: true, message: 'OK' } as any);
    });

    it('is refused while the app runs, and names the setting', async () => {
      appsRepository.getAppByUrn.mockResolvedValue({ id: 1, status: 'running', config: {} } as any);

      await expect(service.resetApp({ actor: TEST_ACTOR, appUrn })).rejects.toMatchObject({
        response: {
          message: 'APP_ERROR_USER_CONFIG_NOT_ALLOWED',
          intlParams: { id: appUrn, details: expect.stringContaining('services.kimai.oom_score_adj') },
        },
        status: 409,
      });

      expect(appsRepository.updateAppById).not.toHaveBeenCalled();
      expect(appEventsQueue.publish).not.toHaveBeenCalled();
    });

    it('goes ahead when the app is stopped, since nothing starts it afterwards', async () => {
      appsRepository.getAppByUrn.mockResolvedValue({ id: 1, status: 'stopped', config: {} } as any);

      await service.resetApp({ actor: TEST_ACTOR, appUrn });

      expect(appEventsQueue.publish).toHaveBeenCalledWith(expect.objectContaining({ command: 'reset', appUrn }));
    });
  });

  describe('cancelOperation', () => {
    const appUrn = 'cancelme:ci-marketplace' as any;
    const requestId = '00000000-0000-4000-8000-000000000abc';

    it('returns not_found when no operation is active', async () => {
      const res = await service.cancelOperation({ actor: TEST_ACTOR, appUrn });
      expect(res.outcome).toBe('not_found');
    });

    it('returns cancelled_queued and aborts when the op is still queued', async () => {
      appsRepository.getAppByUrn.mockResolvedValue(null as any);
      const entry = operationRegistry.register(appUrn, { requestId, command: 'install', tier: 'safe' });
      const abortSpy = vi.spyOn(operationRegistry, 'abort');

      const res = await service.cancelOperation({ actor: TEST_ACTOR, appUrn });

      expect(res.outcome).toBe('cancelled_queued');
      expect(abortSpy).toHaveBeenCalledWith(appUrn, undefined);
      expect(entry.abortController.signal.aborted).toBe(true);
    });

    /*
     * A queued install used to stay in `installing`, and in the queue list, until the worker
     * reached it after the install ahead of it, and nothing said the cancel had worked.
     */
    describe('a queued install', () => {
      beforeEach(() => {
        appsRepository.getAppByUrn.mockResolvedValue({ id: 7, status: 'installing' } as any);
        appsRepository.deleteAppById.mockResolvedValue(undefined as any);
      });

      it('is settled at once: the row goes, the page hears install_cancelled, and the queue is sent again', async () => {
        operationRegistry.register(appUrn, { requestId, command: 'install', tier: 'safe' });

        const res = await service.cancelOperation({ actor: TEST_ACTOR, appUrn });

        expect(res.outcome).toBe('cancelled_queued');
        expect(appsRepository.deleteAppById).toHaveBeenCalledWith(7);
        expect(sseService.emit).toHaveBeenCalledWith('app', expect.objectContaining({ event: 'install_cancelled', appUrn }));
        expect(appsService.getInstallQueueState).toHaveBeenCalled();
      });

      it('is skipped by the worker, even after the app was installed again', async () => {
        operationRegistry.register(appUrn, { requestId, command: 'install', tier: 'safe' });
        await service.cancelOperation({ actor: TEST_ACTOR, appUrn });
        // The operator installs the app again before the worker reaches the cancelled message.
        const reinstallRequestId = '00000000-0000-4000-8000-000000000def';
        operationRegistry.register(appUrn, { requestId: reinstallRequestId, command: 'install', tier: 'safe' });
        appsRepository.deleteAppById.mockClear();
        sseService.emit.mockClear();
        const execute = vi.fn();
        commandFactory.createCommand.mockReturnValue({ execute } as any);
        const reply = vi.fn();

        await service.invokeCommand({ appUrn, command: 'install', requestId, form: {} } as any, reply);

        expect(execute).not.toHaveBeenCalled();
        expect(appsRepository.deleteAppById).not.toHaveBeenCalled();
        expect(sseService.emit).not.toHaveBeenCalledWith('app', expect.objectContaining({ event: 'install_cancelled' }));
        expect(reply).toHaveBeenCalledWith(expect.objectContaining({ cancelled: true }));
        expect(operationRegistry.get(appUrn)?.requestId).toBe(reinstallRequestId);
      });

      // The failure path reads the app's row by URN, and that row now belongs to the reinstall.
      it('leaves the reinstall alone when the reply to the skipped message fails', async () => {
        operationRegistry.register(appUrn, { requestId, command: 'install', tier: 'safe' });
        await service.cancelOperation({ actor: TEST_ACTOR, appUrn });
        operationRegistry.register(appUrn, { requestId: '00000000-0000-4000-8000-000000000def', command: 'install', tier: 'safe' });
        sseService.emit.mockClear();
        const reply = vi.fn().mockRejectedValue(new Error('reply channel closed'));

        await service.invokeCommand({ appUrn, command: 'install', requestId, form: {} } as any, reply);

        expect(appsRepository.updateAppById).not.toHaveBeenCalledWith(7, expect.objectContaining({ status: 'install_failed' }));
        expect(sseService.emit).not.toHaveBeenCalledWith('app', expect.objectContaining({ event: 'install_error' }));
      });
    });

    it('returns cancelling and aborts when the op is in flight', async () => {
      const entry = operationRegistry.register(appUrn, { requestId, command: 'install', tier: 'safe' });
      operationRegistry.markPhase(appUrn, 'pulling');

      const res = await service.cancelOperation({ actor: TEST_ACTOR, appUrn });

      expect(res.outcome).toBe('cancelling');
      expect(entry.abortController.signal.aborted).toBe(true);
    });

    it('refuses once a safe op reaches the finalizing (post-PONR) phase', async () => {
      operationRegistry.register(appUrn, { requestId, command: 'install', tier: 'safe' });
      operationRegistry.markPhase(appUrn, 'finalizing');
      const abortSpy = vi.spyOn(operationRegistry, 'abort');

      const res = await service.cancelOperation({ actor: TEST_ACTOR, appUrn });

      expect(res.outcome).toBe('refused');
      expect(abortSpy).not.toHaveBeenCalled();
    });

    it('returns not_found and does not abort when the requestId does not match', async () => {
      operationRegistry.register(appUrn, { requestId, command: 'install', tier: 'safe' });
      const abortSpy = vi.spyOn(operationRegistry, 'abort');

      const res = await service.cancelOperation({ actor: TEST_ACTOR, appUrn, requestId: '11111111-1111-4111-8111-111111111111' });

      expect(res.outcome).toBe('not_found');
      expect(abortSpy).not.toHaveBeenCalled();
    });
  });

  // A cancelled update used to have nothing settling it: the worker cleared the operation, so the
  // publisher's handler had no claim left and the app stayed `updating` (#2107).
  describe('invokeCommand with a cancelled update', () => {
    const appUrn = 'uptime-kuma:ci-marketplace' as any;
    const requestId = '00000000-0000-4000-8000-000000000def';
    const update = { appUrn, command: 'update', requestId, form: {}, performBackup: true, wasRunning: true } as any;

    beforeEach(() => {
      appsRepository.getAppByUrn.mockResolvedValue({ id: 9, status: 'updating' } as any);
      appsRepository.updateAppByIdIfStatus.mockResolvedValue(true);
    });

    it('puts the app back where the command says it landed and tells the page it was cancelled', async () => {
      operationRegistry.register(appUrn, { requestId, command: 'update', tier: 'before_ponr' });
      const execute = vi
        .fn()
        .mockResolvedValue({ success: false, cancelled: true, rolledBack: true, cancelledStatus: 'running', message: 'cancelled' });
      commandFactory.createCommand.mockReturnValue({ execute } as any);

      await service.invokeCommand(update, vi.fn());

      expect(appsRepository.updateAppByIdIfStatus).toHaveBeenCalledWith(9, 'updating', { status: 'running' });
      expect(sseService.emit).toHaveBeenCalledWith('app', { event: 'update_cancelled', appUrn, appStatus: 'running' });
      expect(sseService.emit).not.toHaveBeenCalledWith('app', expect.objectContaining({ event: 'update_error' }));
    });

    it('reports a cancel whose rollback failed as the failure it is', async () => {
      operationRegistry.register(appUrn, { requestId, command: 'update', tier: 'before_ponr' });
      const execute = vi
        .fn()
        .mockResolvedValue({ success: false, cancelled: true, rolledBack: false, cancelledStatus: 'stopped', message: 'could not be put back' });
      commandFactory.createCommand.mockReturnValue({ execute } as any);

      await service.invokeCommand(update, vi.fn());

      expect(appsRepository.updateAppByIdIfStatus).toHaveBeenCalledWith(9, 'updating', { status: 'stopped' });
      expect(sseService.emit).toHaveBeenCalledWith(
        'app',
        expect.objectContaining({ event: 'update_error', appStatus: 'stopped', rolledBack: false }),
      );
      expect(errorReportingService.reportAppFailure).toHaveBeenCalledWith(expect.objectContaining({ appUrn, phase: 'update' }));
    });

    // CI-Hub#2376: the rollback can fail with the previous version still up.
    it('says the app runs when Docker still has it up after a failed rollback', async () => {
      operationRegistry.register(appUrn, { requestId, command: 'update', tier: 'before_ponr' });
      appStatusSync.statusAfterFailure.mockResolvedValue('running');
      const execute = vi.fn().mockResolvedValue({ success: false, cancelled: true, rolledBack: false, message: 'could not be put back' });
      commandFactory.createCommand.mockReturnValue({ execute } as any);

      await service.invokeCommand(update, vi.fn());

      expect(appStatusSync.statusAfterFailure).toHaveBeenCalledWith(appUrn, 'stopped');
      expect(appsRepository.updateAppByIdIfStatus).toHaveBeenCalledWith(9, 'updating', { status: 'running' });
      expect(sseService.emit).toHaveBeenCalledWith('app', expect.objectContaining({ event: 'update_error', appStatus: 'running' }));
    });

    // A cancel whose row had already left `updating` sends no event for the app, so the step the
    // update last reported would be replayed to every new tab as if it were still running.
    it('drops the replayed step however the update ended', async () => {
      operationRegistry.register(appUrn, { requestId, command: 'update', tier: 'before_ponr' });
      appsRepository.updateAppByIdIfStatus.mockResolvedValue(false);
      const execute = vi
        .fn()
        .mockResolvedValue({ success: false, cancelled: true, rolledBack: true, cancelledStatus: 'running', message: 'cancelled' });
      commandFactory.createCommand.mockReturnValue({ execute } as any);

      await service.invokeCommand(update, vi.fn());

      expect(sseService.emit).not.toHaveBeenCalledWith('app', expect.objectContaining({ event: 'update_cancelled' }));
      expect(sseService.forgetInstallProgress).toHaveBeenCalledWith(appUrn);
    });

    it('puts a running app back to running when the update is cancelled before a worker took it', async () => {
      operationRegistry.register(appUrn, { requestId, command: 'update', tier: 'before_ponr' });
      operationRegistry.abort(appUrn);
      const execute = vi.fn();
      commandFactory.createCommand.mockReturnValue({ execute } as any);

      await service.invokeCommand(update, vi.fn());

      expect(execute).not.toHaveBeenCalled();
      expect(appsRepository.updateAppByIdIfStatus).toHaveBeenCalledWith(9, 'updating', { status: 'running' });
      expect(sseService.emit).toHaveBeenCalledWith('app', { event: 'update_cancelled', appUrn, appStatus: 'running' });
    });

    // Emptying an update's old snapshot can take minutes; the reply must not wait for it.
    it("runs the command's tidying up after its reply, without waiting for it", async () => {
      operationRegistry.register(appUrn, { requestId, command: 'update', tier: 'before_ponr' });
      const execute = vi.fn().mockResolvedValue({ success: true, message: 'ok' });
      const afterReply = vi.fn(() => new Promise<void>(() => undefined));
      commandFactory.createCommand.mockReturnValue({ execute, afterReply } as any);
      const reply = vi.fn();

      await service.invokeCommand(update, reply);

      expect(reply).toHaveBeenCalledWith(expect.objectContaining({ success: true }));
      expect(afterReply).toHaveBeenCalledTimes(1);
      expect(afterReply.mock.invocationCallOrder[0]).toBeGreaterThan(reply.mock.invocationCallOrder[0] ?? Number.POSITIVE_INFINITY);
    });

    // A reply that fails (the queue's channel closed) must not leave the old snapshot on disk for good.
    it("runs the command's tidying up when its reply failed", async () => {
      operationRegistry.register(appUrn, { requestId, command: 'update', tier: 'before_ponr' });
      const execute = vi.fn().mockResolvedValue({ success: true, message: 'ok' });
      const afterReply = vi.fn().mockResolvedValue(undefined);
      commandFactory.createCommand.mockReturnValue({ execute, afterReply } as any);
      const reply = vi.fn().mockRejectedValueOnce(new Error('channel closed')).mockResolvedValue(undefined);

      await service.invokeCommand(update, reply);

      expect(afterReply).toHaveBeenCalledTimes(1);
    });

    // The tidying up can take the helper's 30 minutes; the app's next operation must not wait for it.
    it("frees the app before the command's tidying up has finished", async () => {
      operationRegistry.register(appUrn, { requestId, command: 'update', tier: 'before_ponr' });
      const afterReply = vi.fn(() => new Promise<void>(() => undefined));
      commandFactory.createCommand.mockReturnValueOnce({ execute: vi.fn().mockResolvedValue({ success: true, message: 'ok' }), afterReply } as any);
      await service.invokeCommand(update, vi.fn());

      const nextRequestId = '00000000-0000-4000-8000-000000000fed';
      operationRegistry.register(appUrn, { requestId: nextRequestId, command: 'start', tier: 'safe' });
      const next = vi.fn().mockResolvedValue({ success: true, message: 'started' });
      commandFactory.createCommand.mockReturnValueOnce({ execute: next } as any);
      await service.invokeCommand({ appUrn, command: 'start', requestId: nextRequestId, form: {} } as any, vi.fn());

      expect(afterReply).toHaveBeenCalledTimes(1);
      expect(next).toHaveBeenCalledTimes(1);
    });

    it('gives the command a deadline that ends five minutes before the publisher stops waiting for its reply', async () => {
      const entry = operationRegistry.register(appUrn, { requestId, command: 'update', tier: 'before_ponr' });
      const execute = vi.fn().mockResolvedValue({ success: true, message: 'ok' });
      commandFactory.createCommand.mockReturnValue({ execute } as any);

      await service.invokeCommand(update, vi.fn());

      const ctx = execute.mock.calls[0]?.[2];
      // No events timeout configured here: the app events queue waits the 45 minutes an image pull may
      // take, counted from when the update was queued. The reply needs the last five.
      expect(ctx?.deadline).toBeInstanceOf(AppCommandDeadline);
      expect(ctx?.deadline?.endsAt).toBe(entry.createdAt + 40 * 60_000);
      expect(ctx?.signal).toBe(entry.abortController.signal);
    });

    // The Hub holds a command until a worker is free and signs it when it sends it (#2731). The publisher's wait for
    // the reply starts then, not when the command was registered.
    it('counts the deadline from when the queue sent the command', async () => {
      const entry = operationRegistry.register(appUrn, { requestId, command: 'update', tier: 'before_ponr' });
      const execute = vi.fn().mockResolvedValue({ success: true, message: 'ok' });
      commandFactory.createCommand.mockReturnValue({ execute } as any);
      const sentAt = entry.createdAt + 26 * 60_000;

      await service.invokeCommand(update, vi.fn(), { sentAt });

      expect(execute.mock.calls[0]?.[2]?.deadline?.endsAt).toBe(sentAt + 40 * 60_000);
      // The app stays held for as long as the publisher waits for the reply, counted from the send too.
      expect(operationRegistry.get(appUrn)?.sentAt).toBe(sentAt);
    });

    // A failed update that put the previous version back leaves the app on the status it had (see
    // updateApp); a cancelled one lands on the same.
    it('puts a rolled-back app back on the status it had before the update', async () => {
      operationRegistry.register(appUrn, { requestId, command: 'update', tier: 'before_ponr' });
      const execute = vi.fn().mockResolvedValue({ success: false, cancelled: true, rolledBack: true, message: 'cancelled' });
      commandFactory.createCommand.mockReturnValue({ execute } as any);

      await service.invokeCommand({ ...update, statusBeforeUpdate: 'restarting' }, vi.fn());

      expect(appsRepository.updateAppByIdIfStatus).toHaveBeenCalledWith(9, 'updating', { status: 'restarting' });
      expect(sseService.emit).toHaveBeenCalledWith('app', { event: 'update_cancelled', appUrn, appStatus: 'restarting' });
    });

    it('leaves a stopped app stopped when its cancelled update could not be put back', async () => {
      operationRegistry.register(appUrn, { requestId, command: 'update', tier: 'before_ponr' });
      const execute = vi.fn().mockResolvedValue({ success: false, cancelled: true, rolledBack: false, message: 'could not be put back' });
      commandFactory.createCommand.mockReturnValue({ execute } as any);

      await service.invokeCommand({ ...update, wasRunning: false, statusBeforeUpdate: 'stopped' }, vi.fn());

      expect(appsRepository.updateAppByIdIfStatus).toHaveBeenCalledWith(9, 'updating', { status: 'stopped' });
    });
  });

  describe('invokeCommand — cancellation finalization', () => {
    const appUrn = 'cancelme:ci-marketplace' as any;
    const requestId = '00000000-0000-4000-8000-000000000abc';
    const data = { appUrn, command: 'install', requestId, form: {} } as any;

    beforeEach(() => {
      appsRepository.getAppByUrn.mockResolvedValue({ id: 7, status: 'installing' } as any);
      appsRepository.deleteAppById.mockResolvedValue(undefined as any);
      appsService.getInstallQueueState.mockResolvedValue({ active: null, queued: [] });
    });

    it('skips execution and finalizes when cancelled while queued (tier-A)', async () => {
      operationRegistry.register(appUrn, { requestId, command: 'install', tier: 'safe' });
      operationRegistry.abort(appUrn); // cancelled before the worker dequeued it
      const execute = vi.fn();
      commandFactory.createCommand.mockReturnValue({ execute } as any);
      const reply = vi.fn();

      await service.invokeCommand(data, reply);

      expect(execute).not.toHaveBeenCalled();
      expect(appsRepository.deleteAppById).toHaveBeenCalledWith(7);
      expect(sseService.emit).toHaveBeenCalledWith('app', expect.objectContaining({ event: 'install_cancelled', appUrn }));
      expect(reply).toHaveBeenCalledWith(expect.objectContaining({ cancelled: true }));
      expect(operationRegistry.get(appUrn)).toBeUndefined(); // cleared after worker-side cancel finalization
    });

    it('finalizes a cancelled result returned by the command (in-flight abort)', async () => {
      operationRegistry.register(appUrn, { requestId, command: 'install', tier: 'safe' });
      const execute = vi.fn().mockResolvedValue({ success: false, cancelled: true, message: 'cancelled and cleaned up' });
      commandFactory.createCommand.mockReturnValue({ execute } as any);
      const reply = vi.fn();

      await service.invokeCommand(data, reply);

      expect(execute).toHaveBeenCalled();
      expect(appsRepository.deleteAppById).toHaveBeenCalledWith(7);
      expect(sseService.emit).toHaveBeenCalledWith('app', expect.objectContaining({ event: 'install_cancelled', appStatus: 'missing' }));
      // A cancellation must not be reported as a failure or a success.
      expect(sseService.emit).not.toHaveBeenCalledWith('app', expect.objectContaining({ event: 'install_error' }));
      expect(sseService.emit).not.toHaveBeenCalledWith('app', expect.objectContaining({ event: 'install_success' }));
    });

    it('passes on what a cancelled install could not remove, for the page to say', async () => {
      operationRegistry.register(appUrn, { requestId, command: 'install', tier: 'safe' });
      const execute = vi.fn().mockResolvedValue({
        success: false,
        cancelled: true,
        message: 'cancelled, some left',
        warningCode: 'APP_INSTALL_CANCELLED_PARTIAL_REMNANT',
        warningDetail: '/srv/app-data/store/app',
      });
      commandFactory.createCommand.mockReturnValue({ execute } as any);

      await service.invokeCommand(data, vi.fn());

      expect(sseService.emit).toHaveBeenCalledWith(
        'app',
        expect.objectContaining({
          event: 'install_cancelled',
          warningCode: 'APP_INSTALL_CANCELLED_PARTIAL_REMNANT',
          warningDetail: '/srv/app-data/store/app',
        }),
      );
    });

    it('finalizes a FAILED install worker-side so a post-RPC-timeout failure is not stranded in installing', async () => {
      operationRegistry.register(appUrn, { requestId, command: 'install', tier: 'safe' });
      const execute = vi.fn().mockResolvedValue({ success: false, message: 'pull failed', errorCode: 'x' });
      commandFactory.createCommand.mockReturnValue({ execute } as any);
      const reply = vi.fn();
      const queueSpy = vi.spyOn(service as any, 'emitInstallQueueUpdate');

      await service.invokeCommand(data, reply);

      // Worker writes the terminal status + emits install_error, independent of the RPC reply.
      expect(appsRepository.updateAppById).toHaveBeenCalledWith(7, expect.objectContaining({ status: 'install_failed' }));
      expect(sseService.emit).toHaveBeenCalledWith('app', expect.objectContaining({ event: 'install_error', appStatus: 'install_failed' }));
      // A failure must not be treated as a cancellation (record kept, not deleted).
      expect(appsRepository.deleteAppById).not.toHaveBeenCalled();
      // invokeCommand emits the install-queue update exactly twice — when it marks the pipeline active
      // (start) and in its finally after clearing it. finalizeFailedInstall must NOT add a third,
      // stale one (which would briefly show the just-failed app as the active install).
      expect(queueSpy).toHaveBeenCalledTimes(2);
    });

    it('does not double-finalize a failure once the app has left installing', async () => {
      appsRepository.getAppByUrn.mockResolvedValue({ id: 7, status: 'install_failed' } as any);
      operationRegistry.register(appUrn, { requestId, command: 'install', tier: 'safe' });
      const execute = vi.fn().mockResolvedValue({ success: false, message: 'pull failed' });
      commandFactory.createCommand.mockReturnValue({ execute } as any);

      await service.invokeCommand(data, vi.fn());

      // Status guard: already install_failed → no second status write / SSE.
      expect(appsRepository.updateAppById).not.toHaveBeenCalledWith(7, expect.objectContaining({ status: 'install_failed' }));
      expect(sseService.emit).not.toHaveBeenCalledWith('app', expect.objectContaining({ event: 'install_error' }));
    });

    it('finalizes a thrown install error worker-side (catch path, not just result.success=false)', async () => {
      operationRegistry.register(appUrn, { requestId, command: 'install', tier: 'safe' });
      const execute = vi.fn().mockRejectedValue(new Error('daemon wedged'));
      commandFactory.createCommand.mockReturnValue({ execute } as any);
      const reply = vi.fn();

      await service.invokeCommand(data, reply);

      expect(appsRepository.updateAppById).toHaveBeenCalledWith(7, expect.objectContaining({ status: 'install_failed' }));
      expect(sseService.emit).toHaveBeenCalledWith(
        'app',
        expect.objectContaining({ event: 'install_error', appStatus: 'install_failed', error: 'daemon wedged' }),
      );
      expect(reply).toHaveBeenCalledWith(expect.objectContaining({ success: false, message: 'daemon wedged' }));
      expect(operationRegistry.get(appUrn)).toBeUndefined();
    });
  });

  describe('recoverStuckInstallsOnStartup', () => {
    it('marks orphaned installing rows as install_failed and emits the queue update once', async () => {
      appsRepository.getAppsByStatus.mockResolvedValue([
        { id: 11, appName: 'flatnotes', appStoreSlug: 'ci-marketplace', status: 'installing' },
        { id: 12, appName: 'fizzy', appStoreSlug: 'ci-marketplace', status: 'installing' },
      ] as any);
      appsService.getInstallQueueState.mockResolvedValue({ active: null, queued: [] });
      const queueSpy = vi.spyOn(service as any, 'emitInstallQueueUpdate');

      const recovered = await service.recoverStuckInstallsOnStartup();

      expect(recovered).toBe(2);
      expect(appsRepository.updateAppById).toHaveBeenCalledWith(11, expect.objectContaining({ status: 'install_failed' }));
      expect(appsRepository.updateAppById).toHaveBeenCalledWith(12, expect.objectContaining({ status: 'install_failed' }));
      expect(sseService.emit).toHaveBeenCalledWith('app', expect.objectContaining({ event: 'install_error', appUrn: 'flatnotes:ci-marketplace' }));
      expect(queueSpy).toHaveBeenCalledTimes(1);
    });

    it('skips an installing row that already has a live registry entry', async () => {
      const appUrn = 'live:ci-marketplace' as AppUrn;
      appsRepository.getAppsByStatus.mockResolvedValue([{ id: 13, appName: 'live', appStoreSlug: 'ci-marketplace', status: 'installing' }] as any);
      operationRegistry.register(appUrn, { requestId: 'r1', command: 'install', tier: 'safe' });

      const recovered = await service.recoverStuckInstallsOnStartup();

      expect(recovered).toBe(0);
      expect(appsRepository.updateAppById).not.toHaveBeenCalled();
    });
  });

  describe('command-identity completion claims (#903)', () => {
    const appUrn = 'myapp:ci-marketplace' as AppUrn;
    const fakeApp = {
      id: 42,
      appName: 'myapp',
      appStoreSlug: 'ci-marketplace',
      status: 'running',
      config: {},
      exposedLocal: false,
      exposureMode: 'local',
    };

    const flushMicrotasks = () => new Promise<void>((r) => setTimeout(r, 0));

    /** Resolve publish callbacks only after every command in the test has registered. */
    function deferPublishResults(...results: Array<{ success: boolean; message: string }>) {
      const resolvers: Array<(value: { success: boolean; message: string }) => void> = [];
      appEventsQueue.publish.mockImplementation(
        () =>
          new Promise((resolve) => {
            resolvers.push(resolve);
          }),
      );
      return () => {
        for (const [index, result] of results.entries()) {
          resolvers[index]?.(result);
        }
      };
    }

    beforeEach(() => {
      appsRepository.getAppByUrn.mockResolvedValue(fakeApp as any);
      appsRepository.updateAppById.mockResolvedValue(fakeApp as any);
      appEventsQueue.publish.mockReset();
      appEventsQueue.publish.mockResolvedValue({ success: true, message: 'OK' } as any);
    });

    describe('a command that moved the app off a busy port', () => {
      const movedHostPort = { from: 10000, to: 10001 };

      it.each([
        ['start', 'start_success', () => service.startApp({ actor: TEST_ACTOR, appUrn })],
        ['restart', 'restart_success', () => service.restartApp({ actor: TEST_ACTOR, appUrn })],
        ['start and wait', 'start_success', () => service.startAppAndWait({ appUrn })],
        ['restart and wait', 'restart_success', () => service.restartAppAndWait({ appUrn })],
      ])('%s tells the page where it moved the app', async (_name, event, run) => {
        appEventsQueue.publish.mockResolvedValue({ success: true, message: 'OK', movedHostPort } as any);

        await run();

        await vi.waitFor(() => {
          expect(sseService.emit).toHaveBeenCalledWith('app', expect.objectContaining({ event, appUrn, appStatus: 'running', movedHostPort }));
        });
      });

      // The move rewrote `config`, which read as settings saved during the start, so the "restart needed" badge stayed.
      it('clears the restart a save was owed, though the move changed the stored config', async () => {
        const config = { port: 10000, SITE_URL: 'http://localhost:10000' };
        appsRepository.getAppByUrn.mockResolvedValue({ ...fakeApp, config } as any);
        appsRepository.getAppById.mockResolvedValue({ ...fakeApp, config: { port: 10001, SITE_URL: 'http://localhost:10001' } } as any);
        appFilesManager.getInstalledAppInfo.mockResolvedValue({ form_fields: [{ type: 'app_base_url', env_variable: 'SITE_URL' }] } as any);
        appEventsQueue.publish.mockResolvedValue({ success: true, message: 'OK', movedHostPort } as any);

        await service.startApp({ actor: TEST_ACTOR, appUrn });

        await vi.waitFor(() => {
          expect(appsRepository.updateAppById).toHaveBeenCalledWith(fakeApp.id, { status: 'running', pendingRestart: false });
        });
      });

      it('keeps the restart owed when another URL setting changes to the new port during the start', async () => {
        const config = { port: 10000, CALLBACK_URL: 'http://localhost:10000/callback' };
        appsRepository.getAppByUrn.mockResolvedValue({ ...fakeApp, config } as any);
        appsRepository.getAppById.mockResolvedValue({
          ...fakeApp,
          config: { port: 10001, CALLBACK_URL: 'http://localhost:10001/callback' },
          pendingRestart: true,
        } as any);
        appFilesManager.getInstalledAppInfo.mockResolvedValue({ form_fields: [{ type: 'url', env_variable: 'CALLBACK_URL' }] } as any);
        appEventsQueue.publish.mockResolvedValue({ success: true, message: 'OK', movedHostPort } as any);

        await service.startApp({ actor: TEST_ACTOR, appUrn });

        await vi.waitFor(() => expect(appsRepository.updateAppById).toHaveBeenCalledWith(fakeApp.id, { status: 'running' }));
        expect(appsRepository.updateAppById).not.toHaveBeenCalledWith(fakeApp.id, expect.objectContaining({ pendingRestart: false }));
      });

      it('keeps the restart owed for settings saved during a start that also moved the app', async () => {
        appsRepository.getAppById.mockResolvedValue({
          ...fakeApp,
          config: { ...(fakeApp.config as object), port: 10001, saved: 'meanwhile' },
        } as any);
        appEventsQueue.publish.mockResolvedValue({ success: true, message: 'OK', movedHostPort } as any);

        await service.startApp({ actor: TEST_ACTOR, appUrn });

        await vi.waitFor(() => {
          expect(appsRepository.updateAppById).toHaveBeenCalledWith(fakeApp.id, { status: 'running' });
        });
      });

      // The move writes the port it moved to. Any other port is a save the running app never took up.
      it('keeps the restart owed for a port saved during a start that also moved the app', async () => {
        appsRepository.getAppById.mockResolvedValue({ ...fakeApp, config: { ...(fakeApp.config as object), port: 20000 } } as any);
        appEventsQueue.publish.mockResolvedValue({ success: true, message: 'OK', movedHostPort } as any);

        await service.startApp({ actor: TEST_ACTOR, appUrn });

        await vi.waitFor(() => {
          expect(appsRepository.updateAppById).toHaveBeenCalledWith(fakeApp.id, { status: 'running' });
        });
      });

      it('tells the page about a move the failed start left behind', async () => {
        appEventsQueue.publish.mockResolvedValue({ success: false, message: 'mount failed', movedHostPort } as any);

        await service.startApp({ actor: TEST_ACTOR, appUrn });

        await vi.waitFor(() => {
          expect(sseService.emit).toHaveBeenCalledWith('app', expect.objectContaining({ event: 'start_error', appUrn, movedHostPort }));
        });
      });

      it('tells the page about the move and the failing service when both happened', async () => {
        const serviceFailure = { kind: 'restarting', service: 'summary-service', exitCode: 126 };
        appEventsQueue.publish.mockResolvedValue({
          success: false,
          message: 'summary-service keeps restarting (exit 126)',
          serviceFailure,
          movedHostPort,
        } as any);

        await service.startApp({ actor: TEST_ACTOR, appUrn });

        await vi.waitFor(() => {
          expect(sseService.emit).toHaveBeenCalledWith(
            'app',
            expect.objectContaining({ event: 'start_error', appUrn, serviceFailure, movedHostPort }),
          );
        });
      });

      it('sends nothing about a move when the app kept its port', async () => {
        await service.startApp({ actor: TEST_ACTOR, appUrn });

        await vi.waitFor(() => {
          expect(sseService.emit).toHaveBeenCalledWith('app', expect.objectContaining({ event: 'start_success', movedHostPort: undefined }));
        });
      });
    });

    it.each([
      ['start', 'start_success', () => service.startApp({ actor: TEST_ACTOR, appUrn })],
      ['restart', 'restart_success', () => service.restartApp({ actor: TEST_ACTOR, appUrn })],
      ['start and wait', 'start_success', () => service.startAppAndWait({ appUrn })],
      ['restart and wait', 'restart_success', () => service.restartAppAndWait({ appUrn })],
    ])('%s tells the page that the app runs an image nobody could check for a newer one', async (_name, event, run) => {
      const warningCode = 'APP_STARTED_WITHOUT_IMAGE_CHECK';
      appEventsQueue.publish.mockResolvedValue({ success: true, message: 'OK', warningCode } as any);

      await run();

      await vi.waitFor(() => {
        expect(sseService.emit).toHaveBeenCalledWith('app', expect.objectContaining({ event, appUrn, appStatus: 'running', warningCode }));
      });
    });

    // A second command no longer supersedes the first: it is refused while the first is under way.
    it('overlapping restarts: the second is refused and the first one settles the app', async () => {
      const resolvePublish = deferPublishResults({ success: true, message: 'OK' });

      await service.restartApp({ actor: TEST_ACTOR, appUrn });
      await expect(service.restartApp({ actor: TEST_ACTOR, appUrn })).rejects.toThrow('APP_ERROR_RESTART_IN_PROGRESS');
      resolvePublish();

      await vi.waitFor(() => {
        expect(sseService.emit).toHaveBeenCalledWith('app', expect.objectContaining({ event: 'restart_success', appUrn, appStatus: 'running' }));
      });
      expect(appEventsQueue.publish).toHaveBeenCalledTimes(1);
    });

    it('stop then restart: the restart is refused while the stop runs, and the stop settles the app', async () => {
      const resolvePublish = deferPublishResults({ success: true, message: 'OK' });

      await service.stopApp({ actor: TEST_ACTOR, appUrn });
      await expect(service.restartApp({ actor: TEST_ACTOR, appUrn })).rejects.toThrow('APP_ERROR_STOP_IN_PROGRESS');
      resolvePublish();
      await flushMicrotasks();

      expect(sseService.emit).not.toHaveBeenCalledWith('app', expect.objectContaining({ appStatus: 'restarting' }));
      expect(sseService.emit).toHaveBeenCalledWith('app', expect.objectContaining({ event: 'stop_success', appUrn, appStatus: 'stopped' }));
    });

    // A force stop still registers over a stop or restart hung on Docker, which is what it is for.
    it('superseded restart failure does not fire phantom failure alerts', async () => {
      const resolvePublish = deferPublishResults({ success: false, message: 'compose interrupted' });

      await service.restartApp({ actor: TEST_ACTOR, appUrn });
      operationRegistry.register(appUrn, { requestId: 'force-stop-1', command: 'stop', tier: 'safe' });
      resolvePublish();
      await flushMicrotasks();

      expect(agentNotifyService.notify).not.toHaveBeenCalledWith('restart_error', expect.anything(), expect.anything());
      expect(errorReportingService.reportAppFailure).not.toHaveBeenCalledWith(expect.objectContaining({ phase: 'restart' }));
      expect(operationRegistry.ownsOutcome(appUrn, 'force-stop-1')).toBe(true);
    });
  });

  /*
   * #2101: every entry method registered over whatever held the app. A start, stop, restart, reset
   * or update sent during an uninstall (by an agent through MCP, say) took the uninstall's slot, its
   * completion was dropped as superseded, and the row stayed behind with no containers.
   */
  describe('one lifecycle operation per app', () => {
    const appUrn = 'myapp:ci-marketplace' as AppUrn;
    const fakeApp = { id: 42, appName: 'myapp', appStoreSlug: 'ci-marketplace', status: 'running', config: {}, exposedLocal: false };
    const held = <T>() => {
      let release!: (value: T) => void;
      const promise = new Promise<T>((resolve) => {
        release = resolve;
      });
      return { promise, release };
    };
    const commands = {
      start: () => service.startApp({ actor: TEST_ACTOR, appUrn }),
      stop: () => service.stopApp({ actor: TEST_ACTOR, appUrn }),
      restart: () => service.restartApp({ actor: TEST_ACTOR, appUrn }),
      reset: () => service.resetApp({ actor: TEST_ACTOR, appUrn }),
      update: () => service.updateApp({ actor: TEST_ACTOR, appUrn, performBackup: false }),
      uninstall: () => service.uninstallApp({ actor: TEST_ACTOR, appUrn, deleteAllData: true }),
    };

    beforeEach(() => {
      appsRepository.getAppByUrn.mockResolvedValue(fakeApp as any);
      appsRepository.updateAppById.mockResolvedValue(fakeApp as any);
      appEventsQueue.publish.mockResolvedValue({ success: true, message: 'OK' } as any);
    });

    it.each(['start', 'stop', 'restart', 'reset', 'update'] as const)(
      'refuses a %s while the app is being removed, and the uninstall still removes the row',
      async (command) => {
        const uninstall = held<{ success: boolean; message: string }>();
        appEventsQueue.publish.mockReturnValueOnce(uninstall.promise as any);
        await commands.uninstall();
        appsRepository.updateAppById.mockClear();
        appEventsQueue.publish.mockClear();

        await expect(commands[command]()).rejects.toMatchObject({
          status: 409,
          response: { message: 'APP_ERROR_UNINSTALL_IN_PROGRESS', intlParams: { id: 'myapp' } },
        });
        expect(appsRepository.updateAppById).not.toHaveBeenCalled();
        expect(appEventsQueue.publish).not.toHaveBeenCalled();

        uninstall.release({ success: true, message: 'OK' });

        await vi.waitFor(() => {
          expect(sseService.emit).toHaveBeenCalledWith('app', expect.objectContaining({ event: 'uninstall_success', appUrn }));
        });
        expect(appsRepository.deleteAppById).toHaveBeenCalledWith(42);
      },
    );

    it('names what the app is busy with', async () => {
      const restart = held<{ success: boolean; message: string }>();
      appEventsQueue.publish.mockReturnValueOnce(restart.promise as any);
      await commands.restart();

      await expect(commands.uninstall()).rejects.toThrow('APP_ERROR_RESTART_IN_PROGRESS');
      await expect(commands.update()).rejects.toThrow('APP_ERROR_RESTART_IN_PROGRESS');
      restart.release({ success: true, message: 'OK' });
    });

    // The entry methods read and write the row before they register, so a busy check alone let a
    // second command through while the first was still on its way.
    it('refuses the second of two starts sent together, before it writes anything', async () => {
      const read = held<unknown>();
      appsRepository.getAppByUrn.mockReturnValueOnce(read.promise as any);

      const first = commands.start();
      const second = commands.start().then(
        () => null,
        (error: unknown) => error,
      );
      read.release(fakeApp);
      await first;

      expect(await second).toMatchObject({ status: 409, message: 'APP_ERROR_START_IN_PROGRESS' });
      expect(appEventsQueue.publish).toHaveBeenCalledTimes(1);
    });

    it('frees the app when a command fails before it is dispatched', async () => {
      appsRepository.getAppByUrn.mockResolvedValueOnce(null as any);

      await expect(commands.start()).rejects.toThrow('APP_ERROR_APP_NOT_FOUND');

      expect(operationRegistry.liveOperation(appUrn)).toBeUndefined();
      await expect(commands.start()).resolves.toBeDefined();
    });

    // A stop hung on Docker never clears its entry. Past the queue's own timeout it is not one.
    it('lets a command through once the operation that held the app is older than the queue waits', async () => {
      operationRegistry.register(appUrn, { requestId: 'hung-stop', command: 'stop', tier: 'safe' });
      const entry = operationRegistry.get(appUrn);
      if (entry) {
        entry.createdAt = Date.now() - 46 * 60 * 1000;
      }

      await expect(commands.start()).resolves.toBeDefined();
      expect(appEventsQueue.publish).toHaveBeenCalledWith(expect.objectContaining({ command: 'start', appUrn }));
    });

    it('refuses a backup or a restore through the same claim', async () => {
      operationRegistry.register(appUrn, { requestId: 'uninstall-1', command: 'uninstall', tier: 'non_cancellable' });
      const run = vi.fn();

      await expect(service.withOperationClaim(appUrn, 'backup', run)).rejects.toThrow('APP_ERROR_UNINSTALL_IN_PROGRESS');
      expect(run).not.toHaveBeenCalled();
    });

    // The worker marks the app running before it syncs exposure, which reaches the Portal and takes seconds.
    it('frees an installed app before the exposure sync that follows its install', async () => {
      const requestId = '00000000-0000-4000-8000-0000000000aa';
      const heldDuringSync: unknown[] = [];
      vi.spyOn(exposureSyncService, 'syncExposurePublic').mockImplementation(async () => {
        heldDuringSync.push(operationRegistry.liveOperation(appUrn));
      });
      operationRegistry.register(appUrn, { requestId, command: 'install', tier: 'safe' });
      commandFactory.createCommand.mockReturnValue({ execute: vi.fn().mockResolvedValue({ success: true, message: 'OK' }) } as any);

      await service.invokeCommand({ appUrn, command: 'install', requestId, form: {} } as any, vi.fn());

      expect(heldDuringSync).toEqual([undefined]);
    });

    // A command sent while the update reapplied its config took the app, and the start was refused.
    it('holds the app from an update settling until the start that brings it back', async () => {
      const update = held<{ success: boolean; message: string }>();
      appEventsQueue.publish.mockReturnValueOnce(update.promise as any);
      const reapplied = held<{ requestId: string }>();
      vi.spyOn(service, 'updateAppConfig').mockReturnValue(reapplied.promise);
      appFilesManager.getInstalledAppInfo.mockResolvedValue({ cihub_app_version: 2 } as any);
      const start = vi.spyOn(service, 'startAppAndWait').mockResolvedValue(true);

      await commands.update();
      update.release({ success: true, message: 'OK' });
      await vi.waitFor(() => expect(service.updateAppConfig).toHaveBeenCalled());

      await expect(commands.stop()).rejects.toThrow('APP_ERROR_UPDATE_IN_PROGRESS');
      reapplied.release({ requestId: 'r' });
      await vi.waitFor(() => expect(start).toHaveBeenCalledWith({ appUrn, skipPull: true, onlyRecreateChanged: true }));
      expect(operationRegistry.liveOperation(appUrn)).toBeUndefined();
    });

    /*
     * A restart the Hub owes the app (fresh credentials after a rotate, a device key, a Companion
     * Memory connection, settings just saved) was refused while the app was starting. The rotate left
     * the app on credentials it had just revoked, and the device-key refresh never retried.
     */
    describe('system restarts that wait for the operation under way', () => {
      const systemRestart = (reason: SystemLifecycleReason) => service.restartApp({ appUrn, skipPull: true, actor: { kind: 'system', reason } });

      it.each(['device-key-refresh', 'restart-after-config-update'] as const)(
        'a %s restart waits for the start under way, then restarts the app',
        async (reason) => {
          const start = held<{ success: boolean; message: string }>();
          appEventsQueue.publish.mockReturnValueOnce(start.promise as any);
          await commands.start();

          let settled = false;
          const restart = systemRestart(reason).finally(() => {
            settled = true;
          });
          await new Promise((resolve) => setTimeout(resolve, 20));
          expect(settled).toBe(false);
          expect(appEventsQueue.publish).toHaveBeenCalledTimes(1);

          start.release({ success: true, message: 'OK' });

          await expect(restart).resolves.toMatchObject({ requestId: expect.any(String) });
          expect(appEventsQueue.publish).toHaveBeenLastCalledWith(expect.objectContaining({ command: 'restart', appUrn }));
        },
      );

      it('lets the start write its outcome before the waiting restart writes its own', async () => {
        const start = held<{ success: boolean; message: string }>();
        appEventsQueue.publish.mockReturnValueOnce(start.promise as any);
        await commands.start();
        const restart = systemRestart('device-key-refresh');
        await new Promise((resolve) => setTimeout(resolve, 20));
        appsRepository.updateAppById.mockClear();

        start.release({ success: true, message: 'OK' });
        await restart;

        const statuses = appsRepository.updateAppById.mock.calls.map(([, data]) => (data as { status?: string }).status).filter(Boolean);
        expect(statuses.slice(0, 2)).toEqual(['running', 'restarting']);
      });

      it('still refuses a restart a person asks for while the app starts', async () => {
        const start = held<{ success: boolean; message: string }>();
        appEventsQueue.publish.mockReturnValueOnce(start.promise as any);
        await commands.start();

        await expect(commands.restart()).rejects.toThrow('APP_ERROR_START_IN_PROGRESS');
        start.release({ success: true, message: 'OK' });
      });

      // A sync restarts from inside other lifecycle work, which can be the very command holding the app.
      it.each(['custom-domain-apply', 'sweep'] as const)('still refuses a %s restart rather than wait', async (reason) => {
        const start = held<{ success: boolean; message: string }>();
        appEventsQueue.publish.mockReturnValueOnce(start.promise as any);
        await commands.start();

        await expect(systemRestart(reason)).rejects.toThrow('APP_ERROR_START_IN_PROGRESS');
        start.release({ success: true, message: 'OK' });
      });

      it('lets restartAppAndWait wait when asked to, and refuses it otherwise', async () => {
        const start = held<{ success: boolean; message: string }>();
        appEventsQueue.publish.mockReturnValueOnce(start.promise as any);
        await commands.start();

        await expect(service.restartAppAndWait({ appUrn, skipPull: true })).rejects.toThrow('APP_ERROR_START_IN_PROGRESS');
        const waiting = service.restartAppAndWait({ appUrn, skipPull: true, waitForApp: true });
        start.release({ success: true, message: 'OK' });

        await expect(waiting).resolves.toBe(true);
      });

      // Decided while the app ran, then a person stopped it: the restart must not bring it back.
      it.each([
        ['restartApp', () => systemRestart('restart-after-config-update')],
        ['restartAppAndWait', () => service.restartAppAndWait({ appUrn, skipPull: true, waitForApp: true })],
      ] as const)('%s does not restart an app the operation it waited for left stopped', async (_label, restart) => {
        const stop = held<{ success: boolean; message: string }>();
        appEventsQueue.publish.mockReturnValueOnce(stop.promise as any);
        await commands.stop();
        const waiting = restart();
        await new Promise((resolve) => setTimeout(resolve, 20));

        appsRepository.getAppByUrn.mockResolvedValue({ ...fakeApp, status: 'stopped' } as any);
        stop.release({ success: true, message: 'OK' });
        await waiting;

        expect(appEventsQueue.publish).toHaveBeenCalledTimes(1);
        expect(appsRepository.updateAppById).not.toHaveBeenCalledWith(fakeApp.id, { status: 'restarting' });
        expect(operationRegistry.liveOperation(appUrn)).toBeUndefined();
      });

      it('restarts an app it did not wait for whatever its status, as a restart always has', async () => {
        appsRepository.getAppByUrn.mockResolvedValue({ ...fakeApp, status: 'stopped' } as any);

        await systemRestart('restart-after-config-update');

        expect(appEventsQueue.publish).toHaveBeenCalledWith(expect.objectContaining({ command: 'restart', appUrn }));
      });
    });

    // A credential change holds the app before it revokes anything and restarts it under that hold.
    describe('a change held through its restart', () => {
      const apiKeys = mock<ApiKeyService>();
      const hubAppFiles = mock<AppFilesManager>();
      const forwardAuth = mock<ForwardAuthSecretResolver>();
      let hubAccess: HubAccessService;
      /** How a call stands 50 ms in: answered, refused (the error), or still open. */
      const after50ms = (call: Promise<unknown>) =>
        Promise.race([
          call.then(
            () => 'answered',
            (error: unknown) => error,
          ),
          new Promise((resolve) => setTimeout(() => resolve('still open'), 50)),
        ]);

      beforeEach(() => {
        apiKeys.revokeManagedByApp.mockReset();
        hubAppFiles.getInstalledAppInfo.mockResolvedValue({ urn: appUrn } as any);
        hubAppFiles.getAppEnv.mockResolvedValue({ path: '/x', content: 'CI_HUB_FORWARD_AUTH_SECRET=old\nOTHER=1\n' });
        hubAppFiles.writeAppEnv.mockReset();
        forwardAuth.invalidateApp.mockReset();
        const moduleRef = mock<ModuleRef>();
        moduleRef.get.mockReturnValue(forwardAuth);
        hubAccess = new HubAccessService(apiKeys, hubAppFiles, service, new EnvUtils(), mock<LoggerService>(), moduleRef, mock<AppsRepository>());
      });

      it("refuses a rotate while the app starts, with the start's 409, and leaves the old credentials working", async () => {
        const start = held<{ success: boolean; message: string }>();
        appEventsQueue.publish.mockReturnValueOnce(start.promise as any);
        await commands.start();

        const outcome = await after50ms(hubAccess.rotate(appUrn));

        expect(outcome).toMatchObject({ status: 409, response: { message: 'APP_ERROR_START_IN_PROGRESS' } });
        expect(apiKeys.revokeManagedByApp).not.toHaveBeenCalled();
        expect(hubAppFiles.writeAppEnv).not.toHaveBeenCalled();
        expect(forwardAuth.invalidateApp).not.toHaveBeenCalled();
        start.release({ success: true, message: 'OK' });
      });

      it('keeps every other command out while the rotate revokes, then restarts the app under the same hold', async () => {
        const revoke = held<void>();
        apiKeys.revokeManagedByApp.mockReturnValueOnce(revoke.promise);

        const rotation = hubAccess.rotate(appUrn);
        await vi.waitFor(() => expect(apiKeys.revokeManagedByApp).toHaveBeenCalledWith(appUrn));
        await expect(commands.start()).rejects.toThrow('APP_ERROR_RESTART_IN_PROGRESS');

        revoke.release();
        await expect(rotation).resolves.toMatchObject({ requestId: expect.any(String) });
        expect(appEventsQueue.publish).toHaveBeenCalledTimes(1);
        expect(appEventsQueue.publish).toHaveBeenCalledWith(expect.objectContaining({ command: 'restart', appUrn }));
      });

      it('rotates an idle app: revokes the key, clears the secret and restarts it', async () => {
        await expect(hubAccess.rotate(appUrn)).resolves.toMatchObject({ requestId: expect.any(String) });

        expect(apiKeys.revokeManagedByApp).toHaveBeenCalledWith(appUrn);
        expect(hubAppFiles.writeAppEnv).toHaveBeenCalledWith(appUrn, expect.not.stringContaining('CI_HUB_FORWARD_AUTH_SECRET'));
        expect(forwardAuth.invalidateApp).toHaveBeenCalledWith(appUrn);
        expect(appEventsQueue.publish).toHaveBeenCalledWith(expect.objectContaining({ command: 'restart', appUrn }));
      });

      it('frees the app when the change fails before its restart', async () => {
        apiKeys.revokeManagedByApp.mockRejectedValueOnce(new Error('db down'));

        await expect(hubAccess.rotate(appUrn)).rejects.toThrow('db down');

        expect(operationRegistry.liveOperation(appUrn)).toBeUndefined();
        await expect(commands.start()).resolves.toMatchObject({ requestId: expect.any(String) });
      });

      it('answers busy without running anything when the app is held, for work that can wait for its next round', async () => {
        const start = held<{ success: boolean; message: string }>();
        appEventsQueue.publish.mockReturnValueOnce(start.promise as any);
        await commands.start();
        const run = vi.fn();

        await expect(service.withAppHeldUnlessBusy(appUrn, run)).resolves.toEqual({ busy: 'start' });

        expect(run).not.toHaveBeenCalled();
        start.release({ success: true, message: 'OK' });
      });

      it('waits for a held restart to settle and frees the app after it', async () => {
        await expect(service.withAppHeldUnlessBusy(appUrn, (app) => app.restartAndWait({ skipPull: true }))).resolves.toEqual({ result: true });

        expect(appEventsQueue.publish).toHaveBeenCalledWith(expect.objectContaining({ command: 'restart', appUrn }));
        expect(operationRegistry.liveOperation(appUrn)).toBeUndefined();
      });

      describe('an app that goes on with the other of its two sets of data', () => {
        it('restarts a running app for it, after the choice is noted', async () => {
          appFilesManager.askForData.mockResolvedValue(true);

          await expect(service.useData(appUrn, 'older')).resolves.toEqual({ restarting: true });

          expect(appFilesManager.askForData).toHaveBeenCalledWith(appUrn, 'older');
          expect(appEventsQueue.publish).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ command: 'restart', appUrn }));
          expect(appFilesManager.askForData.mock.invocationCallOrder[0]).toBeLessThan(appEventsQueue.publish.mock.invocationCallOrder[0] as number);
        });

        it('leaves a stopped app stopped, and a running one alone when it already uses that data', async () => {
          appFilesManager.askForData.mockResolvedValue(true);
          appsRepository.getAppByUrn.mockResolvedValue({ ...fakeApp, status: 'stopped' } as any);
          await expect(service.useData(appUrn, 'older')).resolves.toEqual({ restarting: false });

          appFilesManager.askForData.mockResolvedValue(false);
          appsRepository.getAppByUrn.mockResolvedValue(fakeApp as any);
          await expect(service.useData(appUrn, 'newer')).resolves.toEqual({ restarting: false });

          expect(appEventsQueue.publish).not.toHaveBeenCalled();
          expect(operationRegistry.liveOperation(appUrn)).toBeUndefined();
        });

        it('says so when the other data is gone, and leaves the app running', async () => {
          appFilesManager.askForData.mockResolvedValue(null);

          await expect(service.useData(appUrn, 'older')).rejects.toThrow('APP_ERROR_OTHER_DATA_GONE');

          expect(appEventsQueue.publish).not.toHaveBeenCalled();
        });
      });

      it('refuses a second restart under one hold, which would register over the first', async () => {
        await expect(
          service.withAppHeld(appUrn, async (app) => {
            await app.restart({ reason: 'memory-connect' });
            return app.restart({ reason: 'memory-connect' });
          }),
        ).rejects.toThrow('already restarted under this hold');

        expect(appEventsQueue.publish).toHaveBeenCalledTimes(1);
      });
    });

    // Settings saved while the app was starting: the start ran the old config, so the restart is still owed.
    it('keeps the restart owed when settings were saved while the start ran', async () => {
      const start = held<{ success: boolean; message: string }>();
      appEventsQueue.publish.mockReturnValueOnce(start.promise as any);
      appsRepository.getAppByUrn.mockResolvedValue({ ...fakeApp, config: { port: 8080 } } as any);
      await commands.start();
      appsRepository.getAppById.mockResolvedValue({ ...fakeApp, config: { port: 9090 }, pendingRestart: true } as any);

      start.release({ success: true, message: 'OK' });

      await vi.waitFor(() => expect(appsRepository.updateAppById).toHaveBeenCalledWith(42, { status: 'running' }));
      expect(appsRepository.updateAppById).not.toHaveBeenCalledWith(42, expect.objectContaining({ pendingRestart: false }));
    });

    it('clears the restart owed when the start ran the config the app has', async () => {
      const start = held<{ success: boolean; message: string }>();
      appEventsQueue.publish.mockReturnValueOnce(start.promise as any);
      appsRepository.getAppByUrn.mockResolvedValue({ ...fakeApp, config: { port: 8080 } } as any);
      await commands.start();
      appsRepository.getAppById.mockResolvedValue({ ...fakeApp, config: { port: 8080 }, pendingRestart: true } as any);

      start.release({ success: true, message: 'OK' });

      await vi.waitFor(() => expect(appsRepository.updateAppById).toHaveBeenCalledWith(42, { status: 'running', pendingRestart: false }));
    });

    // An event the queue refuses never reaches a worker, so nothing would settle its entry.
    it.each(['start', 'stop', 'restart', 'reset', 'uninstall'] as const)('frees the app when the %s cannot be published', async (command) => {
      appEventsQueue.publish.mockRejectedValueOnce(new Error('Invalid event data'));

      await commands[command]();
      await vi.waitFor(() => expect(operationRegistry.liveOperation(appUrn)).toBeUndefined());

      await expect(commands.start()).resolves.toBeDefined();
    });

    it('frees the app when a restartAppAndWait cannot be published', async () => {
      appEventsQueue.publish.mockRejectedValueOnce(new Error('Invalid event data'));

      await expect(service.restartAppAndWait({ appUrn })).rejects.toThrow('Invalid event data');

      expect(operationRegistry.liveOperation(appUrn)).toBeUndefined();
    });

    it("registers a force stop without taking another caller's claim", async () => {
      appRuntimeMonitor.getAppRuntimeHealth.mockResolvedValue({ forceStopEligible: true } as any);
      const register = vi.spyOn(operationRegistry, 'register');

      await service.forceStopApp({ appUrn }).catch(() => undefined);

      expect(register).toHaveBeenCalledWith(appUrn, expect.objectContaining({ command: 'stop' }), { takesOverClaim: false });
    });
  });

  describe('restartAiApps', () => {
    it('restarts running apps that opt into hub_integration.inference even without ai category', async () => {
      const financeAppUrn = createAppUrn('securo', 'ci-marketplace');
      appsRepository.getApps.mockResolvedValue([{ id: 1, appName: 'securo', appStoreSlug: 'ci-marketplace', status: 'running' }] as any);
      marketplaceService.getAppInfoFromAppStore.mockResolvedValue({
        categories: ['finance'],
        hub_integration: { inference: { llm_base_url: 'AGENTS_OPENAI_COMPAT_BASE_URL' } },
      } as any);
      const restartSpy = vi.spyOn(service, 'restartApp').mockResolvedValue({ requestId: crypto.randomUUID() });

      await service.restartAiApps({ trigger: 'a test', shouldRestart: async () => true });

      expect(restartSpy).toHaveBeenCalledWith({ appUrn: financeAppUrn, actor: { kind: 'system', reason: 'inference-env-refresh' } });
    });

    it('skips running apps without ai category or inference integration', async () => {
      appsRepository.getApps.mockResolvedValue([{ id: 1, appName: 'mealie', appStoreSlug: 'ci-marketplace', status: 'running' }] as any);
      marketplaceService.getAppInfoFromAppStore.mockResolvedValue({
        categories: ['utilities'],
        hub_integration: {},
      } as any);
      const restartSpy = vi.spyOn(service, 'restartApp').mockResolvedValue({ requestId: crypto.randomUUID() });

      await service.restartAiApps({ trigger: 'a test', shouldRestart: async () => true });

      expect(restartSpy).not.toHaveBeenCalled();
    });

    it('leaves an AI app running when the caller finds nothing out of date', async () => {
      appsRepository.getApps.mockResolvedValue([{ id: 1, appName: 'langflow', appStoreSlug: 'ci-marketplace', status: 'running' }] as any);
      marketplaceService.getAppInfoFromAppStore.mockResolvedValue({ categories: ['ai'] } as any);
      const restartSpy = vi.spyOn(service, 'restartApp').mockResolvedValue({ requestId: crypto.randomUUID() });

      await service.restartAiApps({ trigger: 'a test', shouldRestart: async () => false });

      expect(restartSpy).not.toHaveBeenCalled();
    });
  });

  // A restart makes an app's containers anew, so a Hub update must not restart every AI app.
  it('leaves AI apps to the check for an outdated inference env after a Hub update, once per version', async () => {
    const requestRefresh = vi.fn();
    const moduleRef = (service as unknown as { moduleRef: { get: ReturnType<typeof vi.fn> } }).moduleRef;
    moduleRef.get.mockImplementation((token: unknown) => (token === INFERENCE_ENV_REFRESHER ? { requestRefresh } : undefined));
    configService.getInferencePreferences.mockReturnValue({ preferredBackend: 'ollama' } as any);
    configService.get.mockImplementation(((key: string) => (key === 'version' ? '0.3.26' : undefined)) as any);
    appsRepository.getApps.mockResolvedValue([{ id: 1, appName: 'langflow', appStoreSlug: 'ci-marketplace', status: 'running' }] as any);
    marketplaceService.getAppInfoFromAppStore.mockResolvedValue({ categories: ['ai'] } as any);
    const restartSpy = vi.spyOn(service, 'restartApp').mockResolvedValue({ requestId: crypto.randomUUID() });
    const startedAgain = () => (service as unknown as { syncInferenceAppsAfterHubUpgrade: () => Promise<void> }).syncInferenceAppsAfterHubUpgrade();

    await startedAgain();
    await startedAgain();

    expect(requestRefresh.mock.calls).toEqual([['Hub version 0.3.26', { automatic: true }]]);
    expect(restartSpy).not.toHaveBeenCalled();
  });

  describe('start, stop and restart while the queue cannot take the command', () => {
    const appUrn = createAppUrn('ci-hermes', 'ci-marketplace');
    const unavailable = "Queue 'app-events-queue' is unavailable while RabbitMQ is degraded. Last error: getaddrinfo EAI_AGAIN ci-os-hub-queue";
    const flushMicrotasks = () => new Promise<void>((r) => setTimeout(r, 0));
    const givenApp = (status: string) => appsRepository.getAppByUrn.mockResolvedValue({ id: 7, name: 'ci-hermes', status, config: {} } as any);
    const run = (command: 'start' | 'stop' | 'restart') =>
      ({
        start: () => service.startApp({ actor: TEST_ACTOR, appUrn }),
        stop: () => service.stopApp({ actor: TEST_ACTOR, appUrn }),
        restart: () => service.restartApp({ actor: TEST_ACTOR, appUrn }),
      })[command]();

    // core-4 (2026-09-17): a restart sent with RabbitMQ down returned 201, the publish
    // failed at once, and the app was marked stopped while both containers kept running.
    it.each(['start', 'stop', 'restart'] as const)('refuses to %s with a 503 before recording any status for it', async (command) => {
      givenApp('running');
      appEventsQueue.unavailableReason.mockReturnValue(unavailable);

      const refusal = await run(command).catch((error: unknown) => error);

      expect(refusal).toBeInstanceOf(TranslatableError);
      expect((refusal as TranslatableError).getStatus()).toBe(HttpStatus.SERVICE_UNAVAILABLE);
      expect((refusal as TranslatableError).getResponse()).toEqual({ message: 'APP_ERROR_QUEUE_UNAVAILABLE', intlParams: { command } });
      expect(appsRepository.updateAppById).not.toHaveBeenCalled();
      expect(appEventsQueue.publish).not.toHaveBeenCalled();
      expect(sseService.emit).not.toHaveBeenCalled();
    });

    // core-14 (2026-09-17): the queue reported ready while its connection was closing,
    // so the gate let the command through and the publish failed with no channel opened.
    it.each([
      { command: 'start', statusBefore: 'running', statusOnFailure: 'stopped', event: 'start_error' },
      { command: 'stop', statusBefore: 'stopped', statusOnFailure: 'running', event: 'stop_error' },
      { command: 'restart', statusBefore: 'running', statusOnFailure: 'stopped', event: 'restart_error' },
    ] as const)(
      'a $command the queue never took settles back on $statusBefore instead of $statusOnFailure',
      async ({ command, statusBefore, event }) => {
        givenApp(statusBefore);
        appEventsQueue.publish.mockResolvedValue({
          success: false,
          message: 'channel creation failed; connection is closing',
          errorCode: QUEUE_UNAVAILABLE_CODE,
        } as any);

        await run(command);
        await flushMicrotasks();

        expect(appsRepository.updateAppById).toHaveBeenLastCalledWith(7, { status: statusBefore });
        expect(sseService.emit).toHaveBeenLastCalledWith(
          'app',
          expect.objectContaining({ event, appStatus: statusBefore, errorCode: QUEUE_UNAVAILABLE_CODE }),
        );
      },
    );

    // A backup resumes its app with a start once it has settled its own outcome, while the row still
    // says `backing_up`, and the public-route repair restarts apps whose row still says `starting`.
    // Nothing but this command would ever move the row off that spinner again.
    // No worker came free for them within the reply timeout (#2731), or RabbitMQ was down: neither reached a worker.
    it.each([
      {
        command: 'update',
        event: 'update_error',
        run: () => service.updateApp({ actor: TEST_ACTOR, appUrn, performBackup: false }),
      },
      {
        command: 'uninstall',
        event: 'uninstall_error',
        run: () => service.uninstallApp({ actor: TEST_ACTOR, appUrn, deleteAllData: false }),
      },
    ])('an $command the queue never sent leaves a running app running', async ({ command, event, run: send }) => {
      givenApp('running');
      appEventsQueue.publish.mockResolvedValue({
        success: false,
        message: `Queue 'app-events-queue' had no free worker for 45 min, so '${command}' for ${appUrn} was not sent`,
        errorCode: QUEUE_UNAVAILABLE_CODE,
      } as any);

      await send();
      await flushMicrotasks();

      expect(appsRepository.updateAppById).toHaveBeenLastCalledWith(7, { status: 'running' });
      expect(sseService.emit).toHaveBeenLastCalledWith(
        'app',
        expect.objectContaining({ event, appStatus: 'running', errorCode: QUEUE_UNAVAILABLE_CODE }),
      );
    });

    it.each([
      { command: 'update', run: () => service.updateApp({ actor: TEST_ACTOR, appUrn, performBackup: false }) },
      { command: 'uninstall', run: () => service.uninstallApp({ actor: TEST_ACTOR, appUrn, deleteAllData: false }) },
    ])('an $command that ran and failed still leaves a running app stopped', async ({ run: send }) => {
      givenApp('running');
      appEventsQueue.publish.mockResolvedValue({ success: false, message: 'compose down failed' } as any);

      await send();
      await flushMicrotasks();

      expect(appsRepository.updateAppById).toHaveBeenLastCalledWith(7, { status: 'stopped' });
    });

    it.each([
      { command: 'start', statusBefore: 'backing_up' },
      { command: 'restart', statusBefore: 'starting' },
    ] as const)('a $command the queue never took does not put back $statusBefore', async ({ command, statusBefore }) => {
      givenApp(statusBefore);
      appEventsQueue.publish.mockResolvedValue({
        success: false,
        message: 'channel creation failed; connection is closing',
        errorCode: QUEUE_UNAVAILABLE_CODE,
      } as any);

      await run(command);
      await flushMicrotasks();

      expect(appsRepository.updateAppById).toHaveBeenLastCalledWith(7, { status: 'stopped' });
    });

    it.each([
      { command: 'start', inFlight: 'backup' },
      { command: 'restart', inFlight: 'start' },
    ] as const)('a $command sent while a $inFlight is still under way is refused before it writes anything', async ({ command, inFlight }) => {
      givenApp('running');
      operationRegistry.register(appUrn, { requestId: 'req-in-flight', command: inFlight, tier: 'safe' });

      await expect(run(command)).rejects.toMatchObject({ status: 409 });

      expect(appsRepository.updateAppById).not.toHaveBeenCalled();
      expect(appEventsQueue.publish).not.toHaveBeenCalled();
      expect(operationRegistry.ownsOutcome(appUrn, 'req-in-flight')).toBe(true);
    });

    it.each([
      { waitFor: 'startAppAndWait', event: 'start_error' },
      { waitFor: 'restartAppAndWait', event: 'restart_error' },
    ] as const)('$waitFor reports failure but leaves a running app running when the queue never took the command', async ({ waitFor, event }) => {
      givenApp('running');
      appEventsQueue.publish.mockResolvedValue({
        success: false,
        message: 'channel creation failed; connection is closing',
        errorCode: QUEUE_UNAVAILABLE_CODE,
      } as any);

      await expect(service[waitFor]({ appUrn })).resolves.toBe(false);

      expect(appsRepository.updateAppById).toHaveBeenLastCalledWith(7, { status: 'running' });
      expect(sseService.emit).toHaveBeenLastCalledWith('app', expect.objectContaining({ event, appStatus: 'running' }));
    });

    it('a command that ran and failed still settles on the status the failure implies', async () => {
      givenApp('running');
      appEventsQueue.publish.mockResolvedValue({ success: false, message: 'compose up failed' } as any);

      await service.restartApp({ actor: TEST_ACTOR, appUrn });
      await flushMicrotasks();

      expect(appsRepository.updateAppById).toHaveBeenLastCalledWith(7, { status: 'stopped' });
    });

    // core-4 (2026-09-17): the Hub booted at 08:42:36 before RabbitMQ answered, and the boot-time
    // start of ci-memory, ci-openclaw, and ci-import-tools failed with "unavailable while RabbitMQ
    // is connecting". All three were marked stopped while running until the status sync put them
    // back at 08:50:00.
    it('the boot-time start of running apps leaves them running while the queue is still connecting', async () => {
      vi.useFakeTimers();
      try {
        appsRepository.getApps.mockResolvedValue([{ id: 7, appName: 'ci-hermes', appStoreSlug: 'ci-marketplace', status: 'running' }] as any);
        givenApp('running');
        appEventsQueue.unavailableReason.mockReturnValue("Queue 'app-events-queue' is unavailable while RabbitMQ is connecting.");

        await service.restartRunningApps();
        await vi.advanceTimersByTimeAsync(11 * 60_000);

        expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('were not restarted'));
        expect(logger.error).not.toHaveBeenCalledWith('Failed to start app 7', expect.anything());
        expect(appsRepository.updateAppById).not.toHaveBeenCalled();
        expect(appEventsQueue.publish).not.toHaveBeenCalled();
      } finally {
        vi.useRealTimers();
      }
    });

    it('the boot-time start of running apps starts them once RabbitMQ connects during that wait', async () => {
      vi.useFakeTimers();
      try {
        appsRepository.getApps.mockResolvedValue([{ id: 7, appName: 'ci-hermes', appStoreSlug: 'ci-marketplace', status: 'running' }] as any);
        givenApp('running');
        let connected = false;
        appEventsQueue.unavailableReason.mockImplementation(() =>
          connected ? undefined : "Queue 'app-events-queue' is unavailable while RabbitMQ is connecting.",
        );
        appEventsQueue.publish.mockResolvedValue({ success: true, message: 'started' } as any);
        setTimeout(() => {
          connected = true;
        }, 2_500);

        await service.restartRunningApps();
        await vi.advanceTimersByTimeAsync(5_000);

        expect(appEventsQueue.publish).toHaveBeenCalledWith(expect.objectContaining({ command: 'start', appUrn }));
      } finally {
        vi.useRealTimers();
      }
    });

    it('refreshing inference apps logs a refused restart for that app instead of rejecting the whole refresh', async () => {
      appsRepository.getApps.mockResolvedValue([{ id: 7, appName: 'ci-hermes', appStoreSlug: 'ci-marketplace', status: 'running' }] as any);
      marketplaceService.getAppInfoFromAppStore.mockResolvedValue({ categories: ['ai'] } as any);
      givenApp('running');
      appEventsQueue.unavailableReason.mockReturnValue(unavailable);

      await expect(service.restartAiApps({ trigger: 'a test', shouldRestart: async () => true })).resolves.toBeUndefined();

      expect(logger.error).toHaveBeenCalledWith('Failed to restart AI app 7', expect.any(TranslatableError));
    });

    // 6P (2026-09-17): the Hub booted while RabbitMQ was still connecting. The queue passed the start's
    // pre-check, then refused its publish as the connection dropped, so the start was reported to Sentry as
    // an error. The queue refuses such a publish before it sends anything, so the start is published again.
    describe('a start the queue refuses because RabbitMQ is still connecting', () => {
      const connecting = "Queue 'app-events-queue' is unavailable while RabbitMQ is connecting.";
      const refused = { success: false, message: connecting, errorCode: QUEUE_UNAVAILABLE_CODE } as any;

      beforeEach(() => {
        vi.useFakeTimers();
      });

      afterEach(() => {
        vi.useRealTimers();
      });

      it('publishes the same start again once the queue is back, and the app runs', async () => {
        givenApp('stopped');
        let connected = true;
        appEventsQueue.unavailableReason.mockImplementation(() => (connected ? undefined : connecting));
        appEventsQueue.publish
          .mockImplementationOnce(async () => {
            connected = false;
            setTimeout(() => {
              connected = true;
            }, 2_500);
            return refused;
          })
          .mockResolvedValueOnce({ success: true, message: 'started' } as any);

        await service.startApp({ actor: TEST_ACTOR, appUrn });
        await vi.advanceTimersByTimeAsync(5_000);

        expect(appEventsQueue.publish).toHaveBeenCalledTimes(2);
        expect(appEventsQueue.publish.mock.calls[1][0]).toEqual(appEventsQueue.publish.mock.calls[0][0]);
        expect(appsRepository.updateAppById).toHaveBeenLastCalledWith(7, expect.objectContaining({ status: 'running' }));
        expect(errorReportingService.reportAppFailure).not.toHaveBeenCalled();
        expect(logger.error).not.toHaveBeenCalledWith(expect.stringContaining('Failed to start app'));
      });

      it('gives up after the bound with a warning rather than an error, and settles the app on the status it had', async () => {
        givenApp('running');
        appEventsQueue.unavailableReason.mockReturnValueOnce(undefined).mockReturnValue(connecting);
        appEventsQueue.publish.mockResolvedValue(refused);

        await service.startApp({ actor: TEST_ACTOR, appUrn });
        await vi.advanceTimersByTimeAsync(30 * 60_000);

        // While the queue is down it is polled, not published to: the one publish is the refusal.
        expect(appEventsQueue.publish).toHaveBeenCalledTimes(1);
        expect(logger.warn).toHaveBeenCalledWith(`Failed to start app ${appUrn}: ${connecting}`);
        expect(logger.error).not.toHaveBeenCalledWith(expect.stringContaining('Failed to start app'));
        expect(appsRepository.updateAppById).toHaveBeenLastCalledWith(7, { status: 'running' });
        expect(errorReportingService.reportAppFailure).toHaveBeenCalledWith({
          appUrn,
          phase: 'start',
          message: connecting,
          errorCode: QUEUE_UNAVAILABLE_CODE,
        });
      });
    });
  });

  // The worker dropped the operation and left the row to the sender, which then found nothing to settle: the app stayed on
  // `starting` or `restarting`.
  describe('a start or restart that a person cancels', () => {
    const appUrn = createAppUrn('nitter', 'ci-marketplace');
    let row: { id: number; status: string; config: object };
    const execute = vi.fn();
    const cancel = () => service.cancelOperation({ actor: TEST_ACTOR, appUrn });

    const COMMANDS = [
      { name: 'startApp', event: 'start_cancelled', run: () => service.startApp({ actor: TEST_ACTOR, appUrn }) },
      { name: 'restartApp', event: 'restart_cancelled', run: () => service.restartApp({ actor: TEST_ACTOR, appUrn }) },
      { name: 'startAppAndWait', event: 'start_cancelled', run: () => service.startAppAndWait({ appUrn }) },
      { name: 'restartAppAndWait', event: 'restart_cancelled', run: () => service.restartAppAndWait({ appUrn }) },
    ];

    /** The worker takes what the sender publishes, once `beforeTaken` is done, and its answer goes back to the sender. */
    const answerFromWorker = (beforeTaken: () => Promise<unknown> = async () => undefined) =>
      appEventsQueue.publish.mockImplementation(async (event: any) => {
        await beforeTaken();
        return new Promise<any>((resolve) => void service.invokeCommand(event, async (result) => resolve(result)));
      });

    const expectCancelled = async (event: string, status: string) => {
      await vi.waitFor(() => expect(sseService.emit).toHaveBeenLastCalledWith('app', { event, appUrn, appStatus: status }));
      expect(row.status).toBe(status);
      expect(operationRegistry.liveOperation(appUrn)).toBeUndefined();
      expect(errorReportingService.reportAppFailure).not.toHaveBeenCalled();
    };

    beforeEach(() => {
      row = { id: 7, status: 'running', config: {} };
      appsRepository.getAppByUrn.mockImplementation(async () => ({ ...row }) as any);
      appsRepository.updateAppById.mockImplementation(async (_id, data) => Object.assign(row, data) as any);
      appsRepository.updateAppByIdIfStatus.mockImplementation(async (_id, expected, data) => row.status === expected && !!Object.assign(row, data));
      execute.mockReset().mockImplementation(async (_urn, _form, ctx) => {
        ctx.setPhase('pulling');
        await cancel();
        return { success: false, cancelled: true, rolledBack: true, message: 'cancelled' };
      });
      commandFactory.createCommand.mockReturnValue({ execute } as any);
    });

    it.each(COMMANDS)('$name puts a running app back on running when the cancel comes during the download', async ({ event, run }) => {
      answerFromWorker();

      await run();

      await expectCancelled(event, 'running');
    });

    it.each(COMMANDS)('$name puts the app back when the cancel comes before a worker took it', async ({ event, run }) => {
      row.status = 'stopped';
      answerFromWorker(cancel);

      await run();

      await expectCancelled(event, 'stopped');
      expect(execute).not.toHaveBeenCalled();
    });

    it.each(COMMANDS.filter(({ name }) => name.endsWith('AndWait')))('$name says the app did not come up again', async ({ run }) => {
      answerFromWorker();

      await expect(run()).resolves.toBe(false);
    });

    it('leaves the purge a config save left due when the cancel comes before a worker took the restart', async () => {
      vi.spyOn(exposureSyncService, 'purgeEdgeCache').mockResolvedValue(undefined);
      exposureSyncService.markEdgeCachePurgeDue(appUrn);
      answerFromWorker(cancel);

      await service.restartApp({ actor: TEST_ACTOR, appUrn });

      await vi.waitFor(() => expect(exposureSyncService.isEdgeCachePurgeDue(appUrn)).toBe(true));
    });

    it('says nothing about an app whose status something else has set meanwhile', async () => {
      answerFromWorker();
      execute.mockImplementation(async () => {
        row.status = 'stopped';
        return { success: false, cancelled: true, rolledBack: true, message: 'cancelled' };
      });

      await service.restartAppAndWait({ appUrn });

      expect(row.status).toBe('stopped');
      expect(sseService.emit).not.toHaveBeenCalledWith('app', expect.objectContaining({ event: 'restart_cancelled' }));
    });
  });

  // CI-Hub#2376: a restart the host-device check refused left the container running and the row on `stopped`.
  describe('a start or restart refused before it touched the containers', () => {
    const appUrn = createAppUrn('ci-hermes', 'ci-marketplace');
    const flushMicrotasks = () => new Promise<void>((r) => setTimeout(r, 0));
    const givenApp = (status: string) => appsRepository.getAppByUrn.mockResolvedValue({ id: 7, name: 'ci-hermes', status, config: {} } as any);
    const refusal = { success: false, message: 'KVM is not available on this machine', errorCode: 'kvm_missing' };

    it.each([
      { command: 'restartApp', event: 'restart_error' },
      { command: 'startApp', event: 'start_error' },
    ] as const)('$command settles a running app back on running', async ({ command, event }) => {
      givenApp('running');
      appEventsQueue.publish.mockResolvedValue({ ...refusal, rolledBack: true } as any);

      await service[command]({ actor: TEST_ACTOR, appUrn });
      await flushMicrotasks();

      expect(appsRepository.updateAppById).toHaveBeenLastCalledWith(7, { status: 'running' });
      expect(sseService.emit).toHaveBeenLastCalledWith('app', expect.objectContaining({ event, appStatus: 'running', errorCode: 'kvm_missing' }));
    });

    it.each([
      { command: 'restartAppAndWait', event: 'restart_error' },
      { command: 'startAppAndWait', event: 'start_error' },
    ] as const)('$command reports failure and settles a running app back on running', async ({ command, event }) => {
      givenApp('running');
      appEventsQueue.publish.mockResolvedValue({ ...refusal, rolledBack: true } as any);

      await expect(service[command]({ appUrn })).resolves.toBe(false);

      expect(appsRepository.updateAppById).toHaveBeenLastCalledWith(7, { status: 'running' });
      expect(sseService.emit).toHaveBeenLastCalledWith('app', expect.objectContaining({ event, appStatus: 'running', errorCode: 'kvm_missing' }));
    });

    it('a restart that failed after taking the app down still settles on stopped', async () => {
      givenApp('running');
      appEventsQueue.publish.mockResolvedValue(refusal as any);

      await service.restartApp({ actor: TEST_ACTOR, appUrn });
      await flushMicrotasks();

      expect(appsRepository.updateAppById).toHaveBeenLastCalledWith(7, { status: 'stopped' });
    });

    // As for a command the queue never took: a transitional status belongs to an operation now superseded.
    it('does not put back a transitional status', async () => {
      givenApp('starting');
      appEventsQueue.publish.mockResolvedValue({ ...refusal, rolledBack: true } as any);

      await service.restartApp({ actor: TEST_ACTOR, appUrn });
      await flushMicrotasks();

      expect(appsRepository.updateAppById).toHaveBeenLastCalledWith(7, { status: 'stopped' });
    });
  });

  // CI-Hub#2376: how far a command got before it failed was a guess, and apps that ran on read Stopped.
  describe('a command that failed, with Docker able to say what it left behind', () => {
    const appUrn = createAppUrn('ci-hermes', 'ci-marketplace');
    const flushMicrotasks = () => new Promise<void>((r) => setTimeout(r, 0));
    const upForHours = [
      ['running', 'Up 3 hours'],
      ['running', 'Up 3 hours (healthy)'],
    ];
    const nothing: string[][] = [];

    /** The app's row, and its containers as Docker lists them. */
    const givenApp = (status: string, containers: string[][]) => {
      const docker = mock<Dockerode>();
      docker.listContainers.mockResolvedValue(
        containers.map(([State, Status], i) => ({
          Id: `c${i}`,
          State,
          Status,
          Labels: { 'ci-hub.managed': 'true', 'ci-hub.appurn': appUrn, 'com.docker.compose.service': `service-${i}` },
        })) as any,
      );
      const config = mock<ConfigurationService>();
      config.get.mockReturnValue({ eventsTimeout: 5 } as any);
      const statusSync = new AppStatusSyncService(
        logger,
        appsRepository,
        sseService,
        mock<SystemEventsQueue>(),
        config,
        docker,
        installPipelineTracker,
        operationRegistry,
      );
      appStatusSync.statusAfterFailure.mockImplementation((urn, implied) => statusSync.statusAfterFailure(urn, implied));
      appsRepository.getAppByUrn.mockResolvedValue({ id: 7, name: 'ci-hermes', status, config: {} } as any);
    };

    const commands = {
      start: () => service.startApp({ actor: TEST_ACTOR, appUrn }),
      stop: () => service.stopApp({ actor: TEST_ACTOR, appUrn }),
      restart: () => service.restartApp({ actor: TEST_ACTOR, appUrn }),
      update: () => service.updateApp({ actor: TEST_ACTOR, appUrn, performBackup: false }),
      reset: () => service.resetApp({ actor: TEST_ACTOR, appUrn }),
      uninstall: () => service.uninstallApp({ actor: TEST_ACTOR, appUrn, deleteAllData: false }),
      startAndWait: () => service.startAppAndWait({ appUrn }),
      restartAndWait: () => service.restartAppAndWait({ appUrn }),
    };

    const settledOn = (status: string, event: string) => {
      expect(appsRepository.updateAppById).toHaveBeenLastCalledWith(7, { status });
      expect(sseService.emit).toHaveBeenLastCalledWith('app', expect.objectContaining({ event, appStatus: status }));
    };

    // No `rolledBack` and no error code on any of these: a pull that failed, a `down` Docker refused, a reply that never came.
    it.each([
      ['start', 'start_error'],
      ['restart', 'restart_error'],
      ['update', 'update_error'],
      ['uninstall', 'uninstall_error'],
      ['startAndWait', 'start_error'],
      ['restartAndWait', 'restart_error'],
    ] as const)('a failed %s leaves an app whose containers run on running', async (command, event) => {
      givenApp('running', upForHours);
      appEventsQueue.publish.mockResolvedValue({ success: false, message: 'Head "https://ghcr.io/v2/": no such host' } as any);

      await commands[command]();
      await flushMicrotasks();

      settledOn('running', event);
    });

    it.each([
      ['stop', 'stop_error'],
      ['reset', 'reset_error'],
    ] as const)('a failed %s that took the containers down all the same leaves the app stopped', async (command, event) => {
      givenApp('running', nothing);
      appEventsQueue.publish.mockResolvedValue({ success: false, message: 'timed out' } as any);

      await commands[command]();
      await flushMicrotasks();

      settledOn('stopped', event);
    });

    it('a failed restart that took the containers down leaves the app stopped', async () => {
      givenApp('running', nothing);
      appEventsQueue.publish.mockResolvedValue({ success: false, message: 'compose up failed' } as any);

      await commands.restart();
      await flushMicrotasks();

      settledOn('stopped', 'restart_error');
    });

    it('a failed install stays one when a start sent to it fails, whatever Docker lists', async () => {
      givenApp('install_failed', upForHours);
      appEventsQueue.publish.mockResolvedValue({ success: false, message: 'summary-service keeps restarting' } as any);

      await commands.start();
      await flushMicrotasks();

      settledOn('install_failed', 'start_error');
    });
  });

  // RabbitMQ hands an uninstall a Hub restart cut off to the new process, whose worker finished it with nobody
  // waiting for the reply. The app stayed listed as installed with nothing behind it (CI-Hub#2376).
  describe('an uninstall whose publisher no longer waits', () => {
    const appUrn = 'demo-app:ci-marketplace' as AppUrn;
    const requestId = '00000000-0000-4000-8000-000000000020';
    const message = { appUrn, command: 'uninstall', requestId, form: {}, deleteAllData: true } as any;
    const flushMicrotasks = () => new Promise<void>((r) => setTimeout(r, 0));
    let execute: ReturnType<typeof vi.fn>;

    const uninstallEvents = () => sseService.emit.mock.calls.filter(([, event]) => (event as any).event === 'uninstall_success');

    beforeEach(() => {
      execute = vi.fn().mockResolvedValue({ success: true, message: 'uninstalled' });
      commandFactory.createCommand.mockReturnValue({ execute } as any);
      appsRepository.getAppByUrn.mockResolvedValue({ id: 7, status: 'running', config: {} } as any);
      backupManager.listBackupsByAppId.mockResolvedValue([]);
    });

    it('is finished by the worker after a Hub restart', async () => {
      await service.invokeCommand(message, vi.fn());

      expect(appsRepository.deleteAppById).toHaveBeenCalledExactlyOnceWith(7);
      expect(uninstallEvents()).toEqual([['app', expect.objectContaining({ appUrn, appStatus: 'missing', warningCode: undefined })]]);
      expect(operationRegistry.liveOperation(appUrn)).toBeUndefined();
    });

    it('is finished by the worker when the wait for its reply ran out first', async () => {
      appEventsQueue.publish.mockResolvedValue({ success: false, message: 'timed out' } as any);
      await service.uninstallApp({ actor: TEST_ACTOR, appUrn, deleteAllData: true });
      await flushMicrotasks();
      expect(appsRepository.deleteAppById).not.toHaveBeenCalled();
      const [published] = appEventsQueue.publish.mock.calls[0];

      await service.invokeCommand(published as any, vi.fn());

      expect(appsRepository.deleteAppById).toHaveBeenCalledExactlyOnceWith(7);
      expect(uninstallEvents()).toHaveLength(1);
    });

    it('leaves the backups and says where they are', async () => {
      backupManager.listBackupsByAppId.mockResolvedValue([{ id: 'demo-app-1.tar.gz', size: 1, date: 1 }]);
      backupManager.getAppBackupsHostDir.mockReturnValue('/srv/hub/backups/ci-marketplace/demo-app');

      await service.invokeCommand(message, vi.fn());

      expect(backupManager.deleteAppBackupsByUrn).not.toHaveBeenCalled();
      expect(uninstallEvents()).toEqual([
        [
          'app',
          expect.objectContaining({
            warningCode: 'APP_UNINSTALL_PARTIAL_REMNANT',
            warningDetail: '/srv/hub/backups/ci-marketplace/demo-app',
          }),
        ],
      ]);
    });

    it('says nothing of backups the person chose to keep', async () => {
      backupManager.listBackupsByAppId.mockResolvedValue([{ id: 'demo-app-1.tar.gz', size: 1, date: 1 }]);

      await service.invokeCommand({ ...message, deleteAllData: false }, vi.fn());

      expect(uninstallEvents()).toEqual([['app', expect.objectContaining({ warningCode: undefined })]]);
    });

    it.each([
      ['its publisher, which still waits', requestId, 'uninstall'],
      ['a newer command that holds the app', '00000000-0000-4000-8000-000000000021', 'start'],
    ] as const)('leaves the record to %s', async (_case, holder, command) => {
      operationRegistry.register(appUrn, { requestId: holder, command, tier: 'non_cancellable' });

      await service.invokeCommand(message, vi.fn());

      expect(execute).toHaveBeenCalledOnce();
      expect(appsRepository.deleteAppById).not.toHaveBeenCalled();
      expect(uninstallEvents()).toEqual([]);
    });

    it('keeps the app when it failed', async () => {
      execute.mockResolvedValue({ success: false, message: 'Docker kept a container' });

      await service.invokeCommand(message, vi.fn());

      expect(appsRepository.deleteAppById).not.toHaveBeenCalled();
    });

    it('does nothing more for an app whose record is gone', async () => {
      appsRepository.getAppByUrn.mockResolvedValue(undefined);

      await service.invokeCommand(message, vi.fn());

      expect(appsRepository.deleteAppById).not.toHaveBeenCalled();
      expect(uninstallEvents()).toEqual([]);
    });
  });
});
