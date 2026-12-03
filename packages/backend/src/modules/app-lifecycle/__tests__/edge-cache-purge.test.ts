import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ExposureSyncService } from '@/modules/app-lifecycle/exposure-sync.service';

/**
 * Cloudflare keeps what an app's public address served with the Hub login off. Once the login
 * covers it again, the Hub asks Companion Portal to drop those copies.
 */
describe('ExposureSyncService edge cache purge', () => {
  const appUrn = 'cyberchef:ci-marketplace' as never;
  let service: ExposureSyncService;
  let purgeAppEdgeCache: ReturnType<typeof vi.fn>;
  let logger: { info: ReturnType<typeof vi.fn>; warn: ReturnType<typeof vi.fn>; debug: ReturnType<typeof vi.fn>; error: ReturnType<typeof vi.fn> };
  let app: Record<string, unknown> | null;

  beforeEach(() => {
    purgeAppEdgeCache = vi.fn().mockResolvedValue({ ok: true, purged: ['cyberchef-ci-marketplace-dev-org.example.com'], failed: [], unknown: [] });
    logger = { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() };
    app = { appName: 'cyberchef', appStoreSlug: 'ci-marketplace', localSubdomain: null };
    service = Object.create(ExposureSyncService.prototype) as ExposureSyncService;
    Object.assign(service, {
      logger,
      edgeCachePurgesDue: new Set(),
      registrationService: { getDeviceRegistrationInfo: vi.fn().mockResolvedValue({ id: 'org-id' }) },
      appRepository: { getAppByUrn: vi.fn(async () => app) },
      cloudflareClientService: { purgeAppEdgeCache },
    });
  });

  it('names the app by the subdomain the tunnel sync publishes it under', async () => {
    await service.purgeEdgeCache(appUrn);
    expect(purgeAppEdgeCache).toHaveBeenCalledWith('org-id', ['cyberchef-ci-marketplace']);

    app = { appName: 'cyberchef', appStoreSlug: 'ci-marketplace', localSubdomain: 'chef' };
    await service.purgeEdgeCache(appUrn);
    expect(purgeAppEdgeCache).toHaveBeenLastCalledWith('org-id', ['chef']);
  });

  it('sends a due purge once, and nothing when none is due', async () => {
    await service.purgeEdgeCacheIfDue(appUrn);
    expect(purgeAppEdgeCache).not.toHaveBeenCalled();

    service.markEdgeCachePurgeDue(appUrn);
    await service.purgeEdgeCacheIfDue(appUrn);
    await service.purgeEdgeCacheIfDue(appUrn);
    expect(purgeAppEdgeCache).toHaveBeenCalledTimes(1);
  });

  it('asks nothing of a Hub that is not paired, or for an app that is gone', async () => {
    (service as any).registrationService.getDeviceRegistrationInfo.mockResolvedValue(null);
    await service.purgeEdgeCache(appUrn);

    (service as any).registrationService.getDeviceRegistrationInfo.mockResolvedValue({ id: 'org-id' });
    app = null;
    await service.purgeEdgeCache(appUrn);

    expect(purgeAppEdgeCache).not.toHaveBeenCalled();
  });

  it('logs a purge Companion Portal could not make, and never throws', async () => {
    purgeAppEdgeCache.mockResolvedValue({ ok: true, purged: [], failed: ['cyberchef-ci-marketplace-dev-org.example.com'], unknown: [] });
    await service.purgeEdgeCache(appUrn);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('could not clear'));

    logger.warn.mockClear();
    purgeAppEdgeCache.mockResolvedValue({ ok: true, purged: [], failed: [], unknown: ['cyberchef-ci-marketplace'] });
    await service.purgeEdgeCache(appUrn);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('has no record of cyberchef-ci-marketplace'));

    purgeAppEdgeCache.mockResolvedValue({ ok: false, unsupported: true, message: 'Companion Portal answered 404' });
    await service.purgeEdgeCache(appUrn);
    expect(logger.info).toHaveBeenCalledWith(expect.stringContaining("can't clear"));

    purgeAppEdgeCache.mockRejectedValue(new Error('boom'));
    await expect(service.purgeEdgeCache(appUrn)).resolves.toBeUndefined();
  });
});
