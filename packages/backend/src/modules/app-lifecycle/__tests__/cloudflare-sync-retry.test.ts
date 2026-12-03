import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { ExposureSyncService } from '@/modules/app-lifecycle/exposure-sync.service';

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
  });
});
