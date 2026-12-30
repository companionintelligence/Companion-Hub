import { Test, TestingModule } from '@nestjs/testing';
import { TranslatableError } from '@/common/error/translatable-error';
import { BackupsService } from '../backups.service';
import { AppsRepository } from '@/modules/apps/apps.repository';
import { LoggerService } from '@/core/logger/logger.service';
import { ConfigurationService } from '@/core/config/configuration.service';
import { AppEventsQueue } from '@/modules/queue/entities/app-events';
import { QUEUE_UNAVAILABLE_CODE } from '@/modules/queue/queue.constants';
import { AppLifecycleService } from '@/modules/app-lifecycle/app-lifecycle.service';
import { AppOperationRegistry } from '@/modules/app-lifecycle/app-operation-registry';
import { AppStatusSyncService } from '@/modules/app-lifecycle/app-status-sync.service';
import { AppFilesManager } from '@/modules/apps/app-files-manager';
import { BackupManager } from '../backup.manager';
import { SSEService } from '@/core/sse/sse.service';
import type { HubAction } from '@/core/portal/hub-actions';
import type { ActorCheckContext, LifecycleActor } from '@/core/portal/lifecycle-actor';
import {
  GRANTED_ACTOR,
  MANAGED_KEY_ON_OTHER_APP,
  UNGRANTED_ACTORS,
  gateChecks,
  lifecycleActorGate,
  managedKeyOnOtherApp,
} from '@/tests/utils/lifecycle-actor-gate';
import type { AppUrn } from '@ci-hub/common/types';
import { mock, MockProxy } from 'vitest-mock-extended';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

describe('BackupsService', () => {
  let service: BackupsService;
  let appsRepository: MockProxy<AppsRepository>;
  let logger: MockProxy<LoggerService>;
  let configService: MockProxy<ConfigurationService>;
  let appEventsQueue: MockProxy<AppEventsQueue>;
  let appLifecycle: MockProxy<AppLifecycleService>;
  let appFilesManager: MockProxy<AppFilesManager>;
  let backupManager: MockProxy<BackupManager>;
  let sseService: MockProxy<SSEService>;
  let operationRegistry: MockProxy<AppOperationRegistry>;
  let appStatusSync: MockProxy<AppStatusSyncService>;

  beforeEach(async () => {
    appsRepository = mock<AppsRepository>();
    logger = mock<LoggerService>();
    configService = mock<ConfigurationService>();
    appEventsQueue = mock<AppEventsQueue>();
    appLifecycle = mock<AppLifecycleService>();
    // The app is free: the claim runs the dispatch it is given.
    appLifecycle.withOperationClaim.mockImplementation((_appUrn, _command, run) => run());
    appFilesManager = mock<AppFilesManager>();
    backupManager = mock<BackupManager>();
    sseService = mock<SSEService>();
    operationRegistry = mock<AppOperationRegistry>();
    operationRegistry.claimCompletion.mockReturnValue(true);
    appStatusSync = mock<AppStatusSyncService>();
    // Docker has no answer unless a test gives one, so a failure settles on the status it implies.
    appStatusSync.statusAfterFailure.mockImplementation(async (_appUrn, implied) => implied);

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        BackupsService,
        { provide: AppsRepository, useValue: appsRepository },
        { provide: LoggerService, useValue: logger },
        { provide: ConfigurationService, useValue: configService },
        { provide: AppEventsQueue, useValue: appEventsQueue },
        { provide: AppLifecycleService, useValue: appLifecycle },
        { provide: AppFilesManager, useValue: appFilesManager },
        { provide: BackupManager, useValue: backupManager },
        { provide: SSEService, useValue: sseService },
        { provide: AppOperationRegistry, useValue: operationRegistry },
        { provide: AppStatusSyncService, useValue: appStatusSync },
      ],
    }).compile();

    service = module.get<BackupsService>(BackupsService);
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  // #2101: a backup or restore sent while the app has another operation under way.
  describe('while the app is busy', () => {
    const appUrn = 'test-app:ci-marketplace' as any;
    const busy = Object.assign(new Error('APP_ERROR_UNINSTALL_IN_PROGRESS'), { status: 409 });

    beforeEach(() => {
      appsRepository.getAppByUrn.mockResolvedValue({ id: 1, status: 'uninstalling', config: {} } as any);
      configService.get.mockReturnValue(false);
      appLifecycle.withOperationClaim.mockRejectedValue(busy);
    });

    it.each([
      ['backupApp', 'backup', () => service.backupApp({ appUrn, actor: GRANTED_ACTOR })],
      ['restoreApp', 'restore', () => service.restoreApp({ appUrn, filename: 'b.tar.gz', actor: GRANTED_ACTOR })],
    ] as const)('%s asks the lifecycle for the app and writes nothing when refused', async (_method, command, call) => {
      await expect(call()).rejects.toBe(busy);

      expect(appLifecycle.withOperationClaim).toHaveBeenCalledWith(appUrn, command, expect.any(Function));
      expect(appsRepository.updateAppById).not.toHaveBeenCalled();
      expect(operationRegistry.register).not.toHaveBeenCalled();
      expect(appEventsQueue.publish).not.toHaveBeenCalled();
    });
  });

  describe('changing the files in the backups folder', () => {
    const appUrn = 'test-app:ci-marketplace' as any;
    const calls = [
      ['deleteAppBackup', () => service.deleteAppBackup({ appUrn, filename: 'b.tar.gz', actor: GRANTED_ACTOR })],
      ['uploadBackup', () => service.uploadBackup({ appUrn, filename: 'b.tar.gz', fileBuffer: Buffer.from('x') })],
    ] as const;

    beforeEach(() => {
      appsRepository.getAppByUrn.mockResolvedValue({ id: 1, status: 'updating', config: {} } as any);
      configService.get.mockReturnValue(false);
    });

    it.each(calls)('%s is refused while an update or a restore holds the app', async (_method, call) => {
      const busy = Object.assign(new Error('APP_ERROR_UPDATE_IN_PROGRESS'), { status: 409 });
      appLifecycle.withOperationClaim.mockRejectedValue(busy);

      await expect(call()).rejects.toBe(busy);

      expect(backupManager.deleteBackup).not.toHaveBeenCalled();
      expect(backupManager.uploadBackup).not.toHaveBeenCalled();
    });

    it.each(calls)('%s holds the app while it works, so no update starts meanwhile', async (_method, call) => {
      await call();

      expect(appLifecycle.withOperationClaim).toHaveBeenCalledWith(appUrn, 'backup', expect.any(Function));
    });
  });

  // An event the queue refuses never reaches a worker, so nothing would settle its entry.
  it.each([
    ['backupApp', () => service.backupApp({ appUrn: 'test-app:ci-marketplace' as any, actor: GRANTED_ACTOR })],
    ['restoreApp', () => service.restoreApp({ appUrn: 'test-app:ci-marketplace' as any, filename: 'b.tar.gz', actor: GRANTED_ACTOR })],
  ] as const)('%s frees the app when its command cannot be published', async (_method, call) => {
    appsRepository.getAppByUrn.mockResolvedValue({ id: 1, status: 'running', config: {} } as any);
    configService.get.mockReturnValue(false);
    appEventsQueue.publish.mockRejectedValue(new Error('Invalid event data'));

    const { requestId } = await call();

    await vi.waitFor(() => expect(operationRegistry.clear).toHaveBeenCalledWith('test-app:ci-marketplace', requestId));
  });

  // Both stop a running app and start it again. A start that is bound to fail would leave it down.
  it.each([
    ['backupApp', () => service.backupApp({ appUrn: 'test-app:ci-marketplace' as any, actor: GRANTED_ACTOR })],
    ['restoreApp', () => service.restoreApp({ appUrn: 'test-app:ci-marketplace' as any, filename: 'b.tar.gz', actor: GRANTED_ACTOR })],
  ] as const)('%s leaves an app that could not start again as it is', async (_method, call) => {
    const refusal = new TranslatableError('APP_ERROR_USER_CONFIG_NOT_ALLOWED', { id: 'test-app:ci-marketplace', details: 'services.web.pid' }, 409);
    appsRepository.getAppByUrn.mockResolvedValue({ id: 1, status: 'running', config: {} } as any);
    configService.get.mockReturnValue(false);
    appLifecycle.assertCanStartAgain.mockRejectedValue(refusal);

    await expect(call()).rejects.toBe(refusal);

    expect(appLifecycle.assertCanStartAgain).toHaveBeenCalledWith('test-app:ci-marketplace', 'running');
    expect(appsRepository.updateAppById).not.toHaveBeenCalled();
    expect(appEventsQueue.publish).not.toHaveBeenCalled();
  });

  describe('backupApp', () => {
    it('should backup app successfully', async () => {
      const appUrn = 'test-app' as any;
      const app = { id: 1, name: 'test-app', status: 'running', config: {} };
      appsRepository.getAppByUrn.mockResolvedValue(app as any);
      appEventsQueue.publish.mockResolvedValue({ success: true, message: 'OK' } as any);
      configService.get.mockReturnValue(false); // No demo mode

      await service.backupApp({ appUrn, actor: GRANTED_ACTOR });

      expect(appsRepository.updateAppById).toHaveBeenCalledWith(1, expect.objectContaining({ status: 'backing_up' }));
      expect(appEventsQueue.publish).toHaveBeenCalledWith(expect.objectContaining({ command: 'backup', appUrn }));

      // Since it's fire-and-forget promise chain, we wait a bit or trust it runs if no error?
      // With mockResolvedValue, the .then() runs immediately effectively in microtasks.
      // But let's check expectations.
      // It should call startApp if it was running.
      // Wait, we need to ensure the promise chain executes.
      // In JS, promises resolve in next microtask.

      await new Promise(process.nextTick);

      // As the Hub, not as whoever asked: bringing the app back is part of the backup they were allowed.
      expect(appLifecycle.startApp).toHaveBeenCalledWith({ appUrn, actor: { kind: 'system', reason: 'resume-after-backup' } });
    });

    it('tells the UI when the backup failed, instead of leaving it on "backing up"', async () => {
      const appUrn = 'test-app' as any;
      appsRepository.getAppByUrn.mockResolvedValue({ id: 1, name: 'test-app', status: 'running', config: {} } as any);
      appEventsQueue.publish.mockResolvedValue({ success: false, message: 'tar failed' } as any);
      configService.get.mockReturnValue(false);

      await service.backupApp({ appUrn, actor: GRANTED_ACTOR });
      await vi.waitFor(() => expect(sseService.emit).toHaveBeenCalledWith('app', { event: 'backup_error', appUrn, appStatus: 'stopped' }));

      expect(appsRepository.updateAppById).toHaveBeenCalledWith(1, expect.objectContaining({ status: 'stopped' }));
    });

    // The command refused the backup before it stopped anything, so the app is still running.
    it('keeps a running app running in the UI when the backup was refused before the stop', async () => {
      const appUrn = 'test-app' as any;
      appsRepository.getAppByUrn.mockResolvedValue({ id: 1, name: 'test-app', status: 'running', config: {} } as any);
      appEventsQueue.publish.mockResolvedValue({ success: false, message: 'Cannot back up test-app', rolledBack: true } as any);
      configService.get.mockReturnValue(false);

      await service.backupApp({ appUrn, actor: GRANTED_ACTOR });
      await vi.waitFor(() => expect(sseService.emit).toHaveBeenCalledWith('app', { event: 'backup_error', appUrn, appStatus: 'running' }));

      expect(appsRepository.updateAppById).toHaveBeenLastCalledWith(1, { status: 'running' });
    });

    // No worker came free for it, or RabbitMQ was down: the queue never sent it, so nothing stopped the app (#2731).
    it('keeps a running app running in the UI when the queue never sent the backup', async () => {
      const appUrn = 'test-app' as any;
      appsRepository.getAppByUrn.mockResolvedValue({ id: 1, name: 'test-app', status: 'running', config: {} } as any);
      appEventsQueue.publish.mockResolvedValue({
        success: false,
        message: "Queue 'app-events-queue' had no free worker for 45 min, so 'backup' for test-app was not sent",
        errorCode: QUEUE_UNAVAILABLE_CODE,
      } as any);
      configService.get.mockReturnValue(false);

      await service.backupApp({ appUrn, actor: GRANTED_ACTOR });
      await vi.waitFor(() => expect(sseService.emit).toHaveBeenCalledWith('app', { event: 'backup_error', appUrn, appStatus: 'running' }));

      expect(appsRepository.updateAppById).toHaveBeenLastCalledWith(1, { status: 'running' });
    });

    // CI-Hub#2376: `compose stop` failed too, so the app ran on while its page said Stopped.
    it.each([
      ['backup', 'backup_error', () => service.backupApp({ appUrn: 'test-app' as any, actor: GRANTED_ACTOR })],
      ['restore', 'restore_error', () => service.restoreApp({ appUrn: 'test-app' as any, filename: 'b.tar.gz', actor: GRANTED_ACTOR })],
    ])('records what Docker says after a failed %s, asked while it still holds the app', async (_operation, event, run) => {
      appsRepository.getAppByUrn.mockResolvedValue({ id: 1, name: 'test-app', status: 'running', config: {} } as any);
      appEventsQueue.publish.mockResolvedValue({ success: false, message: 'no space left on device' } as any);
      appStatusSync.statusAfterFailure.mockResolvedValue('running');
      configService.get.mockReturnValue(false);

      await run();
      await vi.waitFor(() => expect(sseService.emit).toHaveBeenCalledWith('app', { event, appUrn: 'test-app', appStatus: 'running' }));

      expect(appStatusSync.statusAfterFailure).toHaveBeenCalledWith('test-app', 'stopped');
      expect(appsRepository.updateAppById).toHaveBeenLastCalledWith(1, { status: 'running' });
      expect(appStatusSync.statusAfterFailure).toHaveBeenCalledBefore(operationRegistry.claimCompletion);
    });

    it('should throw if demo mode', async () => {
      configService.get.mockReturnValue(true);
      await expect(service.backupApp({ appUrn: 'test' as any, actor: GRANTED_ACTOR })).rejects.toThrow('SERVER_ERROR_NOT_ALLOWED_IN_DEMO');
    });
  });

  describe('restoreApp', () => {
    it('should restore app successfully', async () => {
      const appUrn = 'test-app' as any;
      const app = { id: 1, name: 'test-app', status: 'stopped', config: {} };
      appsRepository.getAppByUrn.mockResolvedValue(app as any);
      appEventsQueue.publish.mockResolvedValue({ success: true, message: 'OK' } as any);

      await service.restoreApp({ appUrn, filename: 'backup.tar.gz', actor: GRANTED_ACTOR });

      expect(appsRepository.updateAppById).toHaveBeenCalledWith(1, expect.objectContaining({ status: 'restoring' }));

      await new Promise(process.nextTick);

      expect(appsRepository.updateAppById).toHaveBeenCalledWith(1, expect.objectContaining({ status: 'stopped' }));
    });

    it('tells the UI when the restore failed, instead of leaving it on "restoring"', async () => {
      const appUrn = 'test-app' as any;
      appsRepository.getAppByUrn.mockResolvedValue({ id: 1, name: 'test-app', status: 'running', config: {} } as any);
      appEventsQueue.publish.mockResolvedValue({ success: false, message: 'Backup contains unsupported file types' } as any);

      await service.restoreApp({ appUrn, filename: 'backup.tar.gz', actor: GRANTED_ACTOR });
      await vi.waitFor(() => expect(sseService.emit).toHaveBeenCalledWith('app', { event: 'restore_error', appUrn, appStatus: 'stopped' }));
    });

    it('keeps a running app running in the UI when the queue never sent the restore', async () => {
      const appUrn = 'test-app' as any;
      appsRepository.getAppByUrn.mockResolvedValue({ id: 1, name: 'test-app', status: 'running', config: {} } as any);
      appEventsQueue.publish.mockResolvedValue({
        success: false,
        message: "Queue 'app-events-queue' is unavailable while RabbitMQ is connecting.",
        errorCode: QUEUE_UNAVAILABLE_CODE,
      } as any);

      await service.restoreApp({ appUrn, filename: 'backup.tar.gz', actor: GRANTED_ACTOR });
      await vi.waitFor(() => expect(sseService.emit).toHaveBeenCalledWith('app', { event: 'restore_error', appUrn, appStatus: 'running' }));

      expect(appsRepository.updateAppById).toHaveBeenLastCalledWith(1, { status: 'running' });
    });

    it('starts an app that was running again as the Hub, not as whoever asked', async () => {
      const appUrn = 'test-app' as any;
      appsRepository.getAppByUrn.mockResolvedValue({ id: 1, name: 'test-app', status: 'running', config: {} } as any);
      appEventsQueue.publish.mockResolvedValue({ success: true, message: 'OK' } as any);

      await service.restoreApp({ appUrn, filename: 'backup.tar.gz', actor: GRANTED_ACTOR });
      await vi.waitFor(() => expect(appLifecycle.startApp).toHaveBeenCalled());

      expect(appLifecycle.startApp).toHaveBeenCalledWith({ appUrn, actor: { kind: 'system', reason: 'resume-after-restore' } });
    });
  });

  // startApp refuses with a 503 while the queue is down. The resume runs in a detached
  // `.then`, so the refusal escaped as an unhandled rejection and the app sat in
  // `backing_up` or `restoring` though the command had stopped its containers.
  describe('resuming an app the queue will not start', () => {
    const appUrn = 'test-app' as any;
    const refusal = new TranslatableError('APP_ERROR_QUEUE_UNAVAILABLE', { command: 'start' }, 503);

    it.each([
      { operation: 'backup', run: () => service.backupApp({ appUrn, actor: GRANTED_ACTOR }) },
      { operation: 'restore', run: () => service.restoreApp({ appUrn, filename: 'backup.tar.gz', actor: GRANTED_ACTOR }) },
    ])('settles the app on stopped after a $operation instead of leaving it mid-operation', async ({ run }) => {
      appsRepository.getAppByUrn.mockResolvedValue({ id: 1, name: 'test-app', status: 'running', config: {} } as any);
      appEventsQueue.publish.mockResolvedValue({ success: true, message: 'OK' } as any);
      configService.get.mockReturnValue(false);
      appLifecycle.startApp.mockRejectedValue(refusal);

      await run();

      await vi.waitFor(() => expect(appsRepository.updateAppById).toHaveBeenLastCalledWith(1, { status: 'stopped' }));
      expect(sseService.emit).toHaveBeenLastCalledWith('app', { event: 'status_change', appUrn, appStatus: 'stopped' });
      expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('Could not start test-app again'), refusal);
    });

    // A backup goes on when `compose stop` failed, so the app can still be up (CI-Hub#2376).
    it('settles the app on running when Docker still has it up', async () => {
      appsRepository.getAppByUrn.mockResolvedValue({ id: 1, name: 'test-app', status: 'running', config: {} } as any);
      appEventsQueue.publish.mockResolvedValue({ success: true, message: 'OK' } as any);
      configService.get.mockReturnValue(false);
      appLifecycle.startApp.mockRejectedValue(refusal);
      appStatusSync.statusAfterFailure.mockResolvedValue('running');

      await service.backupApp({ appUrn, actor: GRANTED_ACTOR });

      await vi.waitFor(() => expect(appsRepository.updateAppById).toHaveBeenLastCalledWith(1, { status: 'running' }));
      expect(appStatusSync.statusAfterFailure).toHaveBeenCalledExactlyOnceWith(appUrn, 'stopped');
      expect(sseService.emit).toHaveBeenLastCalledWith('app', { event: 'status_change', appUrn, appStatus: 'running' });
    });
  });

  /*
   * Each call on one app's backups asks the lifecycle's own actor gate before it touches anything. The
   * MCP backup tools reached every one of these with no grant check (CI-Hub#1397). The gate here is the
   * real decision, so a refusal below is the one the Hub gives.
   */
  describe('the actor gate', () => {
    const appUrn = 'immich:ci-marketplace' as AppUrn;
    const filename = 'immich-2026-09-14.tar.gz';

    /**
     * Each call; the verb it takes (the one its HTTP route asserts) and the context it marks the check with;
     * whether a managed app key at `write` may make it on another app; and the side effect it exists for.
     */
    const calls: Array<
      [string, HubAction, ActorCheckContext | undefined, 'operates' | 'changes', (actor: LifecycleActor) => Promise<unknown>, () => void]
    > = [
      [
        'backupApp',
        'backup',
        undefined,
        'changes',
        (actor) => service.backupApp({ appUrn, actor }),
        () => expect(appEventsQueue.publish).toHaveBeenCalledWith(expect.objectContaining({ command: 'backup', appUrn })),
      ],
      [
        'restoreApp',
        'restore',
        undefined,
        'changes',
        (actor) => service.restoreApp({ appUrn, filename, actor }),
        () => expect(appEventsQueue.publish).toHaveBeenCalledWith(expect.objectContaining({ command: 'restore', appUrn, filename })),
      ],
      [
        'getAppBackups',
        'backup',
        { readsApp: true },
        'operates',
        (actor) => service.getAppBackups({ appUrn, page: 1, pageSize: 10, actor }),
        () => expect(backupManager.listBackupsByAppId).toHaveBeenCalledWith(appUrn),
      ],
      [
        'deleteAppBackup',
        'backup',
        undefined,
        'changes',
        (actor) => service.deleteAppBackup({ appUrn, filename, actor }),
        () => expect(backupManager.deleteBackup).toHaveBeenCalledWith(appUrn, filename),
      ],
    ];

    const expectNothingTouched = () => {
      expect(appsRepository.getAppByUrn).not.toHaveBeenCalled();
      expect(appsRepository.updateAppById).not.toHaveBeenCalled();
      expect(appEventsQueue.publish).not.toHaveBeenCalled();
      expect(backupManager.listBackupsByAppId).not.toHaveBeenCalled();
      expect(backupManager.deleteBackup).not.toHaveBeenCalled();
    };

    beforeEach(() => {
      appLifecycle.assertActorMay.mockImplementation(lifecycleActorGate());
      configService.get.mockReturnValue(false);
      appsRepository.getAppByUrn.mockResolvedValue({ id: 1, name: 'immich', status: 'stopped', config: {} } as any);
      appEventsQueue.publish.mockResolvedValue({ success: true, message: 'OK' } as any);
      backupManager.listBackupsByAppId.mockResolvedValue([]);
    });

    describe.each(calls)('%s', (_name, action, context, managedKey, call, sideEffect) => {
      it.each(UNGRANTED_ACTORS)('refuses %s before it reads, writes or queues anything', async (_label, actor) => {
        await expect(call(actor)).rejects.toThrow('APP_ACTION_GRANT_DENIED');

        expect(gateChecks(appLifecycle.assertActorMay)).toEqual([[actor, appUrn, action, context]]);
        expectNothingTouched();
      });

      // Listing backups operates an app. Restoring or deleting one changes it, and so does taking one,
      // whose retention cleanup deletes the oldest: those take `full` on another app.
      if (managedKey === 'operates') {
        it("goes ahead for a managed app's key at write on another app", async () => {
          await call(MANAGED_KEY_ON_OTHER_APP);

          sideEffect();
        });
      } else {
        it("refuses a managed app's key at write on another app, before it reads, writes or queues anything", async () => {
          await expect(call(MANAGED_KEY_ON_OTHER_APP)).rejects.toThrow('APP_ACTION_GRANT_DENIED');

          expectNothingTouched();
        });
      }

      it("goes ahead for a managed app's key at full on another app", async () => {
        await call(managedKeyOnOtherApp('full'));

        sideEffect();
      });

      it(`goes ahead for a person holding the ${action} grant`, async () => {
        await call(GRANTED_ACTOR);

        expect(gateChecks(appLifecycle.assertActorMay)).toEqual([[GRANTED_ACTOR, appUrn, action, context]]);
        sideEffect();
      });
    });
  });

  describe('backupAllApps', () => {
    it('logs each backup its actor may not take, rather than leaving the refusal unhandled', async () => {
      appLifecycle.assertActorMay.mockImplementation(lifecycleActorGate());
      appsRepository.getApps.mockResolvedValue([
        { id: 1, appName: 'immich', appStoreSlug: 'ci-marketplace', status: 'running' },
        { id: 2, appName: 'nextcloud', appStoreSlug: 'ci-marketplace', status: 'running' },
        { id: 3, appName: 'jellyfin', appStoreSlug: 'ci-marketplace', status: 'stopped' },
      ] as any);
      const [, ungranted] = UNGRANTED_ACTORS[0] ?? [];

      await service.backupAllApps(ungranted as LifecycleActor);

      await vi.waitFor(() => expect(logger.error).toHaveBeenCalledTimes(2));
      expect(gateChecks(appLifecycle.assertActorMay).map(([, urn]) => urn)).toEqual(['immich:ci-marketplace', 'nextcloud:ci-marketplace']);
      expect(appEventsQueue.publish).not.toHaveBeenCalled();
    });
  });
  // A custom app's backups are for whoever may take one; MCP lists them through here too.
  describe('getAppBackups on a custom app', () => {
    it('asks for backup without the marker that lets another app’s key list a store app’s', async () => {
      appLifecycle.assertActorMay.mockResolvedValue(undefined);
      backupManager.listBackupsByAppId.mockResolvedValue([]);

      await service.getAppBackups({ appUrn: 'my-compose:_user' as AppUrn, page: 1, pageSize: 10, actor: GRANTED_ACTOR });

      expect(gateChecks(appLifecycle.assertActorMay)).toEqual([[GRANTED_ACTOR, 'my-compose:_user', 'backup', undefined]]);
    });
  });
  describe('getAppBackups paging', () => {
    const appUrn = 'immich:ci-marketplace' as AppUrn;
    const makeBackups = (count: number) =>
      Array.from({ length: count }, (_, index) => ({ id: `backup-${index}.tar.gz`, size: 100 + index, date: 1_000 + index }));
    const list = (page: number, pageSize = 10) => service.getAppBackups({ appUrn, page, pageSize, actor: GRANTED_ACTOR });

    beforeEach(() => {
      appLifecycle.assertActorMay.mockResolvedValue(undefined);
      backupManager.listBackupsByAppId.mockResolvedValue(makeBackups(25));
    });

    it('serves the newest backups first, a page at a time, counting pages from 1', async () => {
      const first = await list(1);
      const third = await list(3);

      expect(first.data.map((backup) => backup.id)[0]).toBe('backup-24.tar.gz');
      expect(first.data).toHaveLength(10);
      expect(first).toMatchObject({ total: 25, currentPage: 1, lastPage: 3 });
      expect(third.data).toHaveLength(5);
      expect(third.currentPage).toBe(3);
    });

    it('reads page 0, which the route used to default to, as the first page rather than an empty one', async () => {
      const result = await list(0);

      expect(result.data).toHaveLength(10);
      expect(result.currentPage).toBe(1);
    });

    it.each([-3, Number.NaN])('reads page %s as the first page', async (page) => {
      const result = await list(page);

      expect(result.data).toHaveLength(10);
      expect(result.currentPage).toBe(1);
    });

    it('returns an empty list past the last page', async () => {
      const result = await list(9);

      expect(result.data).toEqual([]);
      expect(result.total).toBe(25);
    });
  });
});
