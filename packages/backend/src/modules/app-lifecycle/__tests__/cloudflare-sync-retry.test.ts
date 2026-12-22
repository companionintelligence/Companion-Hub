import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { ExposureSyncService } from '@/modules/app-lifecycle/exposure-sync.service';

vi.mock('../registration-recovery-state', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../registration-recovery-state')>()),
  hasPairingAppCheck: vi.fn(async () => false),
  hasRestoreIntent: vi.fn(async () => false),
}));

/**
 * A pass that never reached Companion Portal leaves a new app without a DNS record, and a
 * browser that looks the name up meanwhile caches the miss. The pass retries on its own, ahead
 * of the 5-minute background poll.
 */
describe('ExposureSyncService Cloudflare retry', () => {
  let service: ExposureSyncService;
  let trigger: ReturnType<typeof vi.fn>;
  let inFlight: boolean;

  const settle = (answered: boolean) => (service as any).settleCloudflareRetry(answered);

  beforeEach(() => {
    vi.useFakeTimers();
    inFlight = false;
    trigger = vi.fn().mockResolvedValue(undefined);
    service = Object.create(ExposureSyncService.prototype) as ExposureSyncService;
    Object.assign(service, {
      logger: { info: vi.fn(), error: vi.fn(), debug: vi.fn(), warn: vi.fn() },
      cloudflareRetryTimer: null,
      cloudflareRetryAttempt: 0,
      cloudflareSyncDepth: 0,
      factoryResetHolds: 0,
      triggerCloudflareSync: trigger,
      isCloudflareSyncInFlight: () => inFlight,
    });
  });

  afterEach(() => {
    service.onModuleDestroy();
    vi.useRealTimers();
  });

  it('re-runs a pass Companion Portal never answered, with growing delays', async () => {
    settle(false);
    await vi.advanceTimersByTimeAsync(4_999);
    expect(trigger).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(trigger).toHaveBeenCalledTimes(1);

    settle(false);
    await vi.advanceTimersByTimeAsync(14_999);
    expect(trigger).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(trigger).toHaveBeenCalledTimes(2);
  });

  it('stops and starts over once a pass is answered', async () => {
    settle(false);
    settle(true);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(trigger).not.toHaveBeenCalled();

    settle(false);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(trigger).toHaveBeenCalledTimes(1);
  });

  it('keeps retrying at the last delay until a pass is answered', async () => {
    for (let i = 0; i < 5; i++) {
      settle(false);
      await vi.advanceTimersByTimeAsync(120_000);
    }
    expect(trigger).toHaveBeenCalledTimes(5);

    // Companion Portal may come back after the list is used up: the next retry still comes.
    settle(false);
    await vi.advanceTimersByTimeAsync(119_999);
    expect(trigger).toHaveBeenCalledTimes(5);
    await vi.advanceTimersByTimeAsync(1);
    expect(trigger).toHaveBeenCalledTimes(6);

    settle(false);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(trigger).toHaveBeenCalledTimes(7);

    settle(true);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(trigger).toHaveBeenCalledTimes(7);
  });

  it('leaves a booked retry alone when another pass fails meanwhile', async () => {
    settle(false); // 5 s
    await vi.advanceTimersByTimeAsync(5_000);
    settle(false); // 15 s
    await vi.advanceTimersByTimeAsync(10_000);

    // A Stop and a Start fail twice each while the 15 s retry waits.
    settle(false);
    settle(false);
    settle(false);
    settle(false);
    await vi.advanceTimersByTimeAsync(4_999);
    expect(trigger).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(trigger).toHaveBeenCalledTimes(2);

    // The backoff did not move on for them: the retry after this one is 30 s away.
    settle(false);
    await vi.advanceTimersByTimeAsync(29_999);
    expect(trigger).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(trigger).toHaveBeenCalledTimes(3);
  });

  it('runs the retry with the options of the latest failed pass', async () => {
    const release = { excludeAppUrns: ['excalidraw:ci-marketplace'] };
    const full = { skipAutoRestartAppUrns: ['excalidraw:ci-marketplace'] };
    (service as any).settleCloudflareRetry(false, release);
    (service as any).settleCloudflareRetry(false, full);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(trigger).toHaveBeenCalledTimes(1);
    expect(trigger).toHaveBeenCalledWith(full);
  });

  it('stops after the last delay when the Portal refuses with a 4xx', async () => {
    const refuse = () => (service as any).settleCloudflareRetry(false, undefined, false);
    for (let i = 0; i < 5; i++) {
      refuse();
      await vi.advanceTimersByTimeAsync(120_000);
    }
    expect(trigger).toHaveBeenCalledTimes(5);

    refuse();
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(trigger).toHaveBeenCalledTimes(5);

    // The run is over, so the next failure starts at the first delay again.
    settle(false);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(trigger).toHaveBeenCalledTimes(6);
  });

  it('does not start a pass over one that is still running', async () => {
    inFlight = true;
    settle(false);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(trigger).not.toHaveBeenCalled();
  });

  it('waits out a running pass instead of dropping the retry', async () => {
    inFlight = true;
    settle(false);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(trigger).not.toHaveBeenCalled();

    inFlight = false;
    await vi.advanceTimersByTimeAsync(5_000);
    expect(trigger).toHaveBeenCalledTimes(1);
  });

  // The retries the timer books still go to `trigger`; only the pass under test runs for real.
  describe('settled by a pass that runs', () => {
    const runPass = () => ExposureSyncService.prototype.triggerCloudflareSync.call(service);
    const failure = (fields: Record<string, unknown>) => ({ ok: false, failed: [], failures: [], synced: 0, ...fields });
    let syncState: ReturnType<typeof vi.fn>;

    beforeEach(() => {
      syncState = vi.fn();
      Object.assign(service, {
        registrationService: {
          getDeviceRegistrationInfo: vi.fn(async () => ({ id: 'org-1', tunnelId: 'tunnel-1', hubSubdomain: 'hub-desk', slug: 'acme' })),
        },
        appRepository: { getApps: vi.fn(async () => []) },
        config: { getConfig: () => ({ domain: 'ci0.pw', userSettings: {} }) },
        cloudflareClientService: { syncState },
        moduleRef: { get: () => null },
        customDomainBindingGeneration: 0,
        reportedCustomDomainGeneration: 0,
        lastPublicDnsFailureReportAt: 0,
      });
    });

    it('starts the next run at the first delay after a pass a factory reset held', async () => {
      for (let i = 0; i < 3; i++) {
        settle(false);
        await vi.advanceTimersByTimeAsync(120_000);
      }
      expect(trigger).toHaveBeenCalledTimes(3);

      (service as any).factoryResetHolds = 1;
      await runPass();
      expect(syncState).not.toHaveBeenCalled();
      (service as any).factoryResetHolds = 0;

      settle(false);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(trigger).toHaveBeenCalledTimes(4);
    });

    it('keeps repeating the last delay while the Portal cannot be reached', async () => {
      syncState.mockResolvedValue(failure({ errorMessage: 'connect ECONNREFUSED 127.0.0.1:443', transient: true }));
      for (let i = 0; i < 7; i++) {
        await runPass();
        await vi.advanceTimersByTimeAsync(120_000);
      }
      expect(trigger).toHaveBeenCalledTimes(7);
    });

    it.each([
      ['a 4xx', failure({ errorStatus: 401, errorMessage: 'Device auth/tunnel ownership rejected', transient: false })],
      ['success: false', failure({ errorMessage: 'Portal returned success=false for tunnel state sync' })],
    ])('ends the run after the list when the Portal answers with %s', async (_label, answer) => {
      syncState.mockResolvedValue(answer);
      for (let i = 0; i < 5; i++) {
        await runPass();
        await vi.advanceTimersByTimeAsync(120_000);
      }
      expect(trigger).toHaveBeenCalledTimes(5);

      await runPass();
      await vi.advanceTimersByTimeAsync(10 * 60_000);
      expect(trigger).toHaveBeenCalledTimes(5);
    });

    it.each([
      [401, true],
      [403, false],
    ])('marks a Portal %s as a rejected device key: %s', async (errorStatus, keyRejected) => {
      const surface = vi.fn();
      Object.assign(service, { surfacePublicDnsFailure: surface });
      syncState.mockResolvedValue(failure({ errorStatus, errorMessage: 'PORTAL_REQUEST_FAILED', transient: false }));

      await runPass();

      expect(surface).toHaveBeenCalledWith(expect.any(String), expect.any(Array), [], { transient: false, keyRejected });
    });

    it('books no retry when a step after the answer throws', async () => {
      syncState.mockResolvedValue({ ok: true, failed: [], failures: [], synced: 1 });
      Object.assign(service, {
        portExposeRegistryRefreshed: true,
        forgetSettledRefusals: () => {
          throw new Error('row read failed');
        },
      });

      await runPass();
      await vi.advanceTimersByTimeAsync(10 * 60_000);
      expect((service as any).logger.error).toHaveBeenCalledWith('[Cloudflare] Sync failed: row read failed');
      expect(trigger).not.toHaveBeenCalled();
    });
  });

  describe('public DNS failure reporting', () => {
    const message = '[Cloudflare] State sync did not complete — public DNS was not updated for 1 exposed app(s).';
    const surface = (transient: boolean) => (service as any).surfacePublicDnsFailure(message, ['ci-openclaw'], [], { transient });

    beforeEach(() => {
      Object.assign(service, {
        errorReportingService: { captureMessage: vi.fn(), captureWarning: vi.fn() },
        lastPublicDnsFailureReportAt: 0,
      });
    });

    it('reports a transient Portal outage as a warning, debounced to one per hour', () => {
      surface(true);
      surface(true);

      const reporting = (service as any).errorReportingService;
      expect(reporting.captureMessage).not.toHaveBeenCalled();
      expect(reporting.captureWarning).toHaveBeenCalledWith(
        message,
        { failedApps: ['ci-openclaw'] },
        { debounceKey: 'cloudflare:public-dns:transient', debounceMs: 60 * 60_000 },
      );
      expect((service as any).logger.warn).toHaveBeenCalledWith(message);
    });

    it('keeps a failure that is not transient an error', () => {
      surface(false);

      const reporting = (service as any).errorReportingService;
      expect(reporting.captureWarning).not.toHaveBeenCalled();
      expect(reporting.captureMessage).toHaveBeenCalledWith(message, 'error', { failedApps: ['ci-openclaw'] });
      expect((service as any).logger.error).toHaveBeenCalledWith(message);
    });

    it('reports a rejected device key as a warning, once a day', () => {
      (service as any).surfacePublicDnsFailure(message, ['ci-openclaw'], [], { keyRejected: true });

      const reporting = (service as any).errorReportingService;
      expect(reporting.captureMessage).not.toHaveBeenCalled();
      expect(reporting.captureWarning).toHaveBeenCalledWith(
        message,
        { failedApps: ['ci-openclaw'] },
        { debounceKey: 'cloudflare:public-dns:key-rejected', debounceMs: 24 * 60 * 60_000 },
      );
      expect((service as any).logger.error).not.toHaveBeenCalled();
    });
  });
});
