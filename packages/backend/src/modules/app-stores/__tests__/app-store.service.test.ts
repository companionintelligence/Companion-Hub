import type { OnApplicationBootstrap } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { AppStoreService } from '../app-store.service';
import { LoggerService } from '@/core/logger/logger.service';
import { RepoEventsQueue } from '@/modules/queue/entities/repo-events';
import { AppStoreRepository } from '../app-store.repository';
import { ReposHelpers } from '../repos.helpers';
import { ConfigurationService } from '@/core/config/configuration.service';
import { MarketplaceCacheBus } from '@/modules/marketplace/marketplace-cache.bus';
import { PortalClientService } from '@/core/portal/portal-client.service';
import { PORTAL_HTTP_ERROR_CODE, PORTAL_TIMEOUT_CODE, PORTAL_UNREACHABLE_CODE } from '@/core/portal/portal.constants';
import { mock, MockProxy } from 'vitest-mock-extended';
import { vi, describe, it, expect, beforeEach, afterEach } from 'vitest';

describe('AppStoreService', () => {
  let service: AppStoreService;
  let logger: MockProxy<LoggerService>;
  let repoQueue: MockProxy<RepoEventsQueue>;
  let repoHelpers: MockProxy<ReposHelpers>;
  let configService: MockProxy<ConfigurationService>;
  let appStoreRepository: MockProxy<AppStoreRepository>;
  let marketplaceCacheBus: MockProxy<MarketplaceCacheBus>;
  let portalClient: MockProxy<PortalClientService>;
  let capturedQueueCallback: any;

  beforeEach(async () => {
    logger = mock<LoggerService>();
    repoQueue = mock<RepoEventsQueue>();
    repoHelpers = mock<ReposHelpers>();
    configService = mock<ConfigurationService>();
    appStoreRepository = mock<AppStoreRepository>();
    marketplaceCacheBus = mock<MarketplaceCacheBus>();
    portalClient = mock<PortalClientService>();
    portalClient.fetchStoreListings.mockResolvedValue([{ id: 'app1', title: 'App One' }]);

    repoQueue.onEvent.mockImplementation((cb) => {
      capturedQueueCallback = cb;
      return vi.fn() as any;
    });

    configService.getConfig.mockReturnValue({ ciCloudUrl: 'cloud-url' } as any);

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        AppStoreService,
        { provide: LoggerService, useValue: logger },
        { provide: RepoEventsQueue, useValue: repoQueue },
        { provide: ReposHelpers, useValue: repoHelpers },
        { provide: ConfigurationService, useValue: configService },
        { provide: AppStoreRepository, useValue: appStoreRepository },
        { provide: MarketplaceCacheBus, useValue: marketplaceCacheBus },
        { provide: PortalClientService, useValue: portalClient },
      ],
    }).compile();

    service = module.get<AppStoreService>(AppStoreService);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('should pull repositories including ci_cloud_api stores', async () => {
    appStoreRepository.getEnabledAppStores.mockResolvedValue([
      { id: 1, name: 'Main', url: 'http://test', slug: 'main', enabled: true, type: 'git' } as any,
      { id: 2, name: 'CI Marketplace', url: 'http://portal/api', slug: 'ci-marketplace', enabled: true, type: 'ci_cloud_api' } as any,
    ]);
    await service.pullRepositories();
    expect(repoHelpers.pullRepo).toHaveBeenCalledWith('http://test', 'main', 'git');
    expect(repoHelpers.pullRepo).toHaveBeenCalledWith('http://portal/api', 'ci-marketplace', 'ci_cloud_api');
    expect(marketplaceCacheBus.invalidate).toHaveBeenCalled();
  });

  // An app page's Check for updates reads this: a store left on its old catalog must not read as checked.
  it('reports a store that could not be pulled, and still pulls the rest', async () => {
    appStoreRepository.getEnabledAppStores.mockResolvedValue([
      { id: 2, name: 'CI Marketplace', url: 'http://portal/api', slug: 'ci-marketplace', enabled: true, type: 'ci_cloud_api' } as any,
      { id: 1, name: 'Main', url: 'http://test', slug: 'main', enabled: true, type: 'git' } as any,
    ]);
    repoHelpers.pullRepo
      .mockResolvedValueOnce({ success: false, message: 'connect ECONNREFUSED' })
      .mockResolvedValueOnce({ success: true, message: '' });

    await expect(service.pullRepositories()).resolves.toEqual({ success: false });
    expect(repoHelpers.pullRepo).toHaveBeenCalledTimes(2);
    expect(marketplaceCacheBus.invalidate).toHaveBeenCalled();
  });

  // Settings shows this key, so a person reads that Portal is down rather than a bare "failed".
  it.each([
    ['refused or unresolved', PORTAL_UNREACHABLE_CODE],
    ['silent past the timeout', PORTAL_TIMEOUT_CODE],
  ])('says Portal could not be reached when CI Marketplace is %s', async (_label, errorCode) => {
    appStoreRepository.getEnabledAppStores.mockResolvedValue([
      { id: 2, name: 'CI Marketplace', url: 'http://portal/api', slug: 'ci-marketplace', enabled: true, type: 'ci_cloud_api' } as any,
    ]);
    repoHelpers.pullRepo.mockResolvedValue({ success: false, message: 'connect ECONNREFUSED 192.0.2.10:443', errorCode });

    await expect(service.pullRepositories()).resolves.toEqual({ success: false, message: 'APP_STORES_UPDATE_PORTAL_UNREACHABLE' });
  });

  it('names no reason when Portal answered with an error', async () => {
    appStoreRepository.getEnabledAppStores.mockResolvedValue([
      { id: 2, name: 'CI Marketplace', url: 'http://portal/api', slug: 'ci-marketplace', enabled: true, type: 'ci_cloud_api' } as any,
    ]);
    repoHelpers.pullRepo.mockResolvedValue({ success: false, message: 'Failed: 500', errorCode: PORTAL_HTTP_ERROR_CODE });

    await expect(service.pullRepositories()).resolves.toEqual({ success: false });
  });

  it('reports success when every store was pulled', async () => {
    appStoreRepository.getEnabledAppStores.mockResolvedValue([
      { id: 1, name: 'Main', url: 'http://test', slug: 'main', enabled: true, type: 'git' } as any,
    ]);
    repoHelpers.pullRepo.mockResolvedValue({ success: true, message: '' });

    await expect(service.pullRepositories()).resolves.toEqual({ success: true });
  });

  // The job `AppService` schedules at startup is the one regular sync. A second one here only asked Portal more often.
  it('syncs no store by itself, however long it runs', async () => {
    vi.useFakeTimers();
    try {
      appStoreRepository.getEnabledAppStores.mockResolvedValue([
        { id: 2, name: 'CI Marketplace', url: 'http://portal/api', slug: 'ci-marketplace', enabled: true, type: 'ci_cloud_api' } as any,
      ]);

      (service as Partial<OnApplicationBootstrap>).onApplicationBootstrap?.();
      await vi.advanceTimersByTimeAsync(24 * 60 * 60_000);

      expect(repoHelpers.pullRepo).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('should register cloud app store if configured', async () => {
    appStoreRepository.getAppStoreBySlug.mockResolvedValue(null as any);
    appStoreRepository.getAllAppStores.mockResolvedValue([] as any); // Mock getAllAppStores
    await service.registerCloudAppStore();
    expect(appStoreRepository.createAppStore).toHaveBeenCalledWith(
      expect.objectContaining({
        slug: 'ci-marketplace',
        url: 'cloud-url/api',
      }),
    );
  });

  it('rejects a user store whose name slugifies to the reserved ci-marketplace slug', async () => {
    // Provenance guard: a git store named "CI Marketplace" slugifies to
    // 'ci-marketplace' and would id-squat the official store (→ memory-provider
    // trust + forward-auth secret). createAppStore must reject it on the derived
    // slug, before any repo write.
    await expect(service.createAppStore({ url: 'http://evil.example/repo.git', name: 'CI Marketplace' })).rejects.toThrow(
      'SERVER_ERROR_APP_STORE_NAME_RESERVED',
    );
    expect(appStoreRepository.createAppStore).not.toHaveBeenCalled();
  });

  describe('store slugs are never trusted as paths', () => {
    it.each(['..', '.', '../state', '%2e%2e', 'nope'])('refuses to delete %j when no such store exists', async (slug) => {
      appStoreRepository.getAllAppStores.mockResolvedValue([{ slug: 'ci-marketplace' } as any, { slug: 'mine' } as any]);

      await expect(service.deleteAppStore(slug)).rejects.toThrow('SERVER_ERROR_APP_STORE_NOT_FOUND');

      expect(appStoreRepository.removeAppStoreEntity).not.toHaveBeenCalled();
      expect(repoHelpers.deleteRepo).not.toHaveBeenCalled();
    });

    it('deletes a store that exists', async () => {
      appStoreRepository.getAllAppStores.mockResolvedValue([{ slug: 'ci-marketplace' } as any, { slug: 'mine' } as any]);
      appStoreRepository.getAppCountForStore.mockResolvedValue({ count: 0 } as any);

      await expect(service.deleteAppStore('mine')).resolves.toEqual({ success: true });

      expect(appStoreRepository.removeAppStoreEntity).toHaveBeenCalledWith('mine');
      expect(repoHelpers.deleteRepo).toHaveBeenCalledWith('mine');
    });

    it.each(['..', '.', '...', '../..', '/', '', '   ', '-', '###'])('refuses to create a store named %j', async (name) => {
      await expect(service.createAppStore({ url: 'https://example.com/repo.git', name })).rejects.toThrow('SERVER_ERROR_APP_STORE_INVALID_NAME');

      expect(appStoreRepository.createAppStore).not.toHaveBeenCalled();
      expect(repoHelpers.cloneRepo).not.toHaveBeenCalled();
    });

    it.each([
      ['My Store', 'my-store'],
      ['store_two', 'store_two'],
      ['Store (beta) v1.2', 'store-beta-v12'],
    ])('derives the slug for %j as %j', async (name, slug) => {
      repoHelpers.getRepoHash.mockReturnValue('hash');
      appStoreRepository.getAppStoreByHash.mockResolvedValue(undefined as any);
      appStoreRepository.getAppStoreBySlug.mockResolvedValue(undefined as any);
      appStoreRepository.createAppStore.mockResolvedValue({ slug } as any);
      repoHelpers.cloneRepo.mockResolvedValue({ success: true, message: '' });

      await service.createAppStore({ url: 'https://example.com/repo.git', name });

      expect(appStoreRepository.createAppStore).toHaveBeenCalledWith(expect.objectContaining({ slug }));
    });
  });

  it('should prevent deleting last app store', async () => {
    appStoreRepository.getAllAppStores.mockResolvedValue([{ slug: 'only-one' } as any]);
    await expect(service.deleteAppStore('only-one')).rejects.toThrow('APP_STORE_DELETE_ERROR_LAST_STORE');
  });

  it('should handle update_all queue event for all enabled stores', async () => {
    const reply = vi.fn();
    appStoreRepository.getEnabledAppStores.mockResolvedValue([
      { id: 1, url: 'http://test', slug: 'main', enabled: true, type: 'git' } as any,
      { id: 2, url: 'http://portal/api', slug: 'ci-marketplace', enabled: true, type: 'ci_cloud_api' } as any,
    ]);
    repoHelpers.pullRepo.mockResolvedValue({ success: true, message: '' });

    await capturedQueueCallback({ command: 'update_all' }, reply);

    expect(repoHelpers.pullRepo).toHaveBeenCalledWith('http://test', 'main', 'git');
    expect(repoHelpers.pullRepo).toHaveBeenCalledWith('http://portal/api', 'ci-marketplace', 'ci_cloud_api');
    expect(marketplaceCacheBus.invalidate).toHaveBeenCalled();
    expect(reply).toHaveBeenCalledWith({ success: true, message: 'All repos updated' });
  });

  it('should proxy store listings from CI Cloud', async () => {
    const mockApps = [{ id: 'app1', title: 'App One' }];
    portalClient.fetchStoreListings.mockResolvedValue(mockApps);

    const result = await service.fetchCiCloudStoreListings({ tags: 'featured' });

    expect(portalClient.fetchStoreListings).toHaveBeenCalledWith({ tags: 'featured' });
    expect(result).toEqual(mockApps);
  });
});
