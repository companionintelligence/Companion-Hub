import path from 'node:path';
import { Test, TestingModule } from '@nestjs/testing';
import { MarketplaceService } from '../marketplace.service';
import { ConfigurationService } from '@/core/config/configuration.service';
import { FilesystemService } from '@/core/filesystem/filesystem.service';
import { LoggerService } from '@/core/logger/logger.service';
import { AppStoreService } from '../../app-stores/app-store.service';
import { PortalCatalogService } from '@/core/portal/portal-catalog.service';
import { mock, MockProxy } from 'vitest-mock-extended';
import { AppStoreFilesManager } from '../../app-stores/app-store-files-manager';
import { MarketplaceCacheBus } from '../marketplace-cache.bus';
import { vi, describe, it, expect, beforeEach, afterEach } from 'vitest';

vi.mock('../../app-stores/app-store-files-manager');

describe('MarketplaceService', () => {
  let service: MarketplaceService;
  let configService: MockProxy<ConfigurationService>;
  let filesystemService: MockProxy<FilesystemService>;
  let loggerService: MockProxy<LoggerService>;
  let appStoreService: MockProxy<AppStoreService>;
  let portalCatalog: MockProxy<PortalCatalogService>;
  let marketplaceCacheBus: MarketplaceCacheBus;
  let spies: any;

  beforeEach(async () => {
    configService = mock<ConfigurationService>();
    filesystemService = mock<FilesystemService>();
    loggerService = mock<LoggerService>();
    appStoreService = mock<AppStoreService>();
    portalCatalog = mock<PortalCatalogService>();
    marketplaceCacheBus = new MarketplaceCacheBus();
    portalCatalog.warmCacheInBackground.mockReturnValue(undefined);
    portalCatalog.getSearchAliasTextByAppId.mockResolvedValue(new Map());

    configService.getConfig.mockReturnValue({
      architecture: 'amd64', // Default arch
    } as any);

    spies = {
      getAvailableAppUrns: vi.fn(),
      getAppInfoFromAppStore: vi.fn(),
      getAppInfoFromAppStoreLite: vi.fn(),
      getAppImage: vi.fn(),
      hasAppLogo: vi.fn(),
      getAppUpdateInfo: vi.fn(),
      copyAppFromRepoToInstalled: vi.fn(),
      copyDataDir: vi.fn(),
      getDockerComposeJson: vi.fn(),
      getConfigJson: vi.fn(),
      readDescriptionMarkdown: vi.fn().mockResolvedValue(null),
      listLocalScreenshotFilenames: vi.fn().mockResolvedValue([]),
      findDemoVideoPath: vi.fn().mockResolvedValue(null),
      getScreenshot: vi.fn(),
      getDemoVideoFile: vi.fn().mockResolvedValue(null),
    };

    spies.getAvailableAppUrns.mockResolvedValue(['app-1:store-1' as any]);

    // biome-ignore lint/complexity/useArrowFunction: Constructor mock needs a function
    (AppStoreFilesManager as any).mockImplementation(function (_c: any, _f: any, _l: any, config: any) {
      return {
        storeConfig: config,
        getAvailableAppUrns: config.slug === 'store-1' ? spies.getAvailableAppUrns : vi.fn().mockResolvedValue([]),
        getAppInfoFromAppStore: spies.getAppInfoFromAppStore,
        getAppInfoFromAppStoreLite: spies.getAppInfoFromAppStoreLite,
        getAppImage: spies.getAppImage,
        hasAppLogo: spies.hasAppLogo,
        getAppUpdateInfo: spies.getAppUpdateInfo,
        copyAppFromRepoToInstalled: spies.copyAppFromRepoToInstalled,
        copyDataDir: spies.copyDataDir,
        getDockerComposeJson: spies.getDockerComposeJson,
        getConfigJson: spies.getConfigJson,
        readDescriptionMarkdown: spies.readDescriptionMarkdown,
        listLocalScreenshotFilenames: spies.listLocalScreenshotFilenames,
        findDemoVideoPath: spies.findDemoVideoPath,
        getScreenshot: spies.getScreenshot,
        getDemoVideoFile: spies.getDemoVideoFile,
      };
    });

    appStoreService.getAllAppStores.mockResolvedValue([
      { slug: 'store-1', name: 'Store 1', url: 'http://store1.com', enabled: true, type: 'git', branch: 'main' } as any,
    ]);

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        MarketplaceService,
        { provide: ConfigurationService, useValue: configService },
        { provide: FilesystemService, useValue: filesystemService },
        { provide: LoggerService, useValue: loggerService },
        { provide: AppStoreService, useValue: appStoreService },
        { provide: PortalCatalogService, useValue: portalCatalog },
        { provide: MarketplaceCacheBus, useValue: marketplaceCacheBus },
      ],
    }).compile();

    service = module.get<MarketplaceService>(MarketplaceService);
    service.onModuleInit();
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  describe('whenInitialized', () => {
    const settled = async (promise: Promise<void>) => {
      let done = false;
      void promise.then(() => {
        done = true;
      });
      await new Promise((resolve) => setTimeout(resolve, 0));
      return done;
    };

    it('stays pending until the first initialize has loaded the stores', async () => {
      const ready = service.whenInitialized();
      expect(await settled(ready)).toBe(false);

      await service.initialize();

      expect(await settled(ready)).toBe(true);
    });

    // A Hub that can't read the table must not leave every lifecycle command waiting forever.
    it('settles when the first initialize fails', async () => {
      const ready = service.whenInitialized();
      appStoreService.getAllAppStores.mockRejectedValueOnce(new Error('database away'));

      await expect(service.initialize()).rejects.toThrow('database away');

      expect(await settled(ready)).toBe(true);
    });
  });

  describe('initialize', () => {
    it('should initialize stores without blocking catalog sync', async () => {
      await service.initialize();
      expect(appStoreService.getAllAppStores).toHaveBeenCalled();
      expect(AppStoreFilesManager).toHaveBeenCalled();
      expect(portalCatalog.warmCacheInBackground).toHaveBeenCalled();
      expect(appStoreService.pullRepositories).not.toHaveBeenCalled();
    });

    // One runs whenever a catalog download ends, such as the one a factory reset starts. The map was
    // emptied before the table was read. A lookup in between found no store at all.
    it('keeps answering from the stores it had while it reads the table again', async () => {
      await service.initialize();
      let answer: (rows: unknown) => void = () => undefined;
      appStoreService.getAllAppStores.mockReturnValueOnce(
        new Promise((resolve) => {
          answer = resolve;
        }) as never,
      );

      const again = service.initialize();
      await expect(service.getAvailableAppUrns()).resolves.toEqual(['app-1:store-1']);

      answer([{ slug: 'store-1', name: 'Store 1', url: 'http://store1.com', enabled: true, type: 'git', branch: 'main' }]);
      await again;
      await expect(service.getAvailableAppUrns()).resolves.toEqual(['app-1:store-1']);
    });

    // A store added while a download's `initialize` was still reading the table went missing until the next one.
    it('keeps the newer table when an earlier call reads the table last', async () => {
      let answerOlder: (rows: unknown) => void = () => undefined;
      appStoreService.getAllAppStores
        .mockReturnValueOnce(
          new Promise((resolve) => {
            answerOlder = resolve;
          }) as never,
        )
        .mockResolvedValueOnce([]);

      const older = service.initialize();
      await service.initialize();
      answerOlder([{ slug: 'store-1', name: 'Store 1', url: 'http://store1.com', enabled: true, type: 'git', branch: 'main' }]);
      await older;

      await expect(service.getAvailableAppUrns()).resolves.toEqual([]);
    });

    it('drops a store the table no longer has', async () => {
      await service.initialize();
      appStoreService.getAllAppStores.mockResolvedValueOnce([]);

      await service.initialize();

      await expect(service.getAvailableAppUrns()).resolves.toEqual([]);
    });
  });

  // The compose builder checks an app's Traefik names against every app the stores list.
  describe('listedAppUrns', () => {
    const official = { slug: 'ci-marketplace', name: 'CI Marketplace', url: 'https://portal.example.com/api', type: 'ci_cloud_api', branch: 'main' };

    it('lists each enabled store’s apps and the official catalog Portal last returned, without fetching it', async () => {
      appStoreService.getAllAppStores.mockResolvedValue([
        { slug: 'store-1', name: 'Store 1', url: 'http://store1.com', enabled: true, type: 'git', branch: 'main' },
        { ...official, enabled: true },
      ] as any);
      portalCatalog.heldCatalogSlugs.mockReturnValue(['app-new', 'app-1']);
      await service.initialize();

      await expect(service.listedAppUrns()).resolves.toEqual(['app-1:store-1', 'app-new:ci-marketplace', 'app-1:ci-marketplace']);
      expect(portalCatalog.getCatalogEntries).not.toHaveBeenCalled();
    });

    it('leaves out the official catalog when the official store is turned off', async () => {
      appStoreService.getAllAppStores.mockResolvedValue([{ ...official, enabled: false }] as any);
      portalCatalog.heldCatalogSlugs.mockReturnValue(['app-new']);
      await service.initialize();

      await expect(service.listedAppUrns()).resolves.toEqual([]);
    });
  });

  describe('refreshPortalCatalog', () => {
    it('invalidates then awaits a forced portal catalog fetch', async () => {
      await service.initialize();
      portalCatalog.invalidateCache.mockClear();
      portalCatalog.getCatalogEntries.mockClear();
      portalCatalog.getCatalogEntries.mockResolvedValue([]);

      await service.refreshPortalCatalog();

      expect(portalCatalog.invalidateCache).toHaveBeenCalled();
      expect(portalCatalog.getCatalogEntries).toHaveBeenCalledWith(true);
    });
  });

  describe('getAvailableApps', () => {
    it('should return available apps filtered by architecture', async () => {
      await service.initialize();

      spies.getAvailableAppUrns.mockResolvedValue(['app-1:store-1' as any]);
      spies.getAppInfoFromAppStoreLite.mockResolvedValue({
        urn: 'app-1:store-1' as any,
        supported_architectures: ['amd64'],
        name: 'App 1',
        categories: [],
      });

      const result = await service.getAvailableApps();

      expect(result).toHaveLength(1);
      expect(result[0]?.urn).toBe('app-1:store-1' as any);
      expect(spies.getAppInfoFromAppStoreLite).toHaveBeenCalledWith('app-1:store-1' as any);
    });

    it('should keep incompatible architectures listed for browse/install gating', async () => {
      await service.initialize();

      spies.getAvailableAppUrns.mockResolvedValue(['app-arm:store-1']);
      spies.getAppInfoFromAppStoreLite.mockResolvedValue({
        urn: 'app-arm:store-1',
        supported_architectures: ['arm64'], // Config is amd64
        name: 'App ARM',
        categories: [],
      });

      const result = await service.getAvailableApps();
      expect(result).toHaveLength(1);
      expect(result[0]?.urn).toBe('app-arm:store-1');
    });
  });

  describe('searchApps', () => {
    it('should return portal catalog results when populated', async () => {
      await service.initialize();

      portalCatalog.searchCatalog.mockResolvedValue({
        data: [{ id: 'ghost', urn: 'ghost:ci-marketplace', name: 'Ghost', short_desc: '', categories: [], available: true, deprecated: false }],
        total: 1,
        nextCursor: null,
      });

      const result = await service.searchApps({ pageSize: 50 });

      expect(result.data).toHaveLength(1);
      expect(result.data[0]?.id).toBe('ghost');
      expect(spies.getAppInfoFromAppStoreLite).not.toHaveBeenCalled();
    });

    it('does not FS-walk on the request path when portal catalog is empty and local cache is cold', async () => {
      await service.initialize();

      portalCatalog.searchCatalog.mockResolvedValue({ data: [], total: 0, nextCursor: null });
      spies.getAvailableAppUrns.mockResolvedValue(['app-1:store-1' as any]);
      spies.getAppInfoFromAppStoreLite.mockResolvedValue({
        id: 'app-1',
        urn: 'app-1:store-1' as any,
        supported_architectures: ['amd64'],
        name: 'Local App',
        categories: ['utilities'],
        available: true,
        deprecated: false,
        short_desc: '',
      });

      const result = await service.searchApps({ pageSize: 50 });

      expect(result.data).toHaveLength(0);
      expect(result.total).toBe(0);
      // Warm happens in background — not awaited on the request path.
      expect(spies.getAppInfoFromAppStoreLite).not.toHaveBeenCalled();
      expect(portalCatalog.warmCacheInBackground).toHaveBeenCalled();
    });

    it('serves warm local cache when portal is empty', async () => {
      await service.initialize();

      spies.getAvailableAppUrns.mockResolvedValue(['app-1:store-1' as any]);
      spies.getAppInfoFromAppStoreLite.mockResolvedValue({
        id: 'app-1',
        urn: 'app-1:store-1' as any,
        supported_architectures: ['amd64'],
        name: 'Local App',
        categories: ['utilities'],
        available: true,
        deprecated: false,
        short_desc: '',
      });
      await service.getAvailableApps();

      portalCatalog.searchCatalog.mockResolvedValue({ data: [], total: 0, nextCursor: null });

      const result = await service.searchApps({ pageSize: 50 });

      expect(result.data).toHaveLength(1);
      expect(result.data[0]?.urn).toBe('app-1:store-1');
    });

    it('should return search results from warm local store when portal is unavailable', async () => {
      await service.initialize();

      spies.getAvailableAppUrns.mockResolvedValue(['app-1:store-1' as any]);
      spies.getAppInfoFromAppStoreLite.mockResolvedValue({
        urn: 'app-1:store-1' as any,
        supported_architectures: ['amd64'],
        name: 'Search Me',
        categories: ['utility'],
      });
      await service.getAvailableApps();

      portalCatalog.searchCatalog.mockResolvedValue(null);

      const result = await service.searchApps({ search: 'Search' });
      expect(result.data).toHaveLength(1);
      expect(result.total).toBe(1);
    });
  });

  describe('searchApps catalog snapshot fallback', () => {
    const STORE_URL = 'https://portal.example.com/api';
    const REPO = '/data/repos/ci-marketplace';
    const INDEX_PATH = `${REPO}/catalog-index.json`;
    const row = (slug: string, extra: Record<string, unknown> = {}) => ({
      id: slug,
      slug,
      name: slug,
      short_desc: `${slug} app`,
      categories: ['utilities'],
      available: true,
      urn: `urn:app:${slug}`,
      ...extra,
    });
    const urns = (result: { data: Array<{ urn: string }> }) => result.data.map((app) => app.urn);
    const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

    let portalClient: MockProxy<import('@/core/portal/portal-client.service').PortalClientService>;
    let catalog: PortalCatalogService;
    let fallbackService: MarketplaceService;
    let files: Record<string, unknown>;
    let marketplaceStore: Record<string, unknown>;

    const start = async (waitMs = 20) => {
      await fallbackService.initialize();
      (fallbackService as unknown as { liveCatalogWaitMs: number }).liveCatalogWaitMs = waitMs;
    };

    beforeEach(() => {
      configService.getConfig.mockReturnValue({ architecture: 'amd64', directories: { dataDir: '/data' } } as any);
      files = {
        [INDEX_PATH]: {
          version: 1,
          source: STORE_URL,
          syncedAt: 1,
          slugs: ['ci-memory', 'nextcloud', 'cloudflared', 'old-app', 'withdrawn', '../escape'],
        },
        [`${REPO}/apps/ci-memory/config.json`]: row('ci-memory', { categories: ['ai'] }),
        [`${REPO}/apps/nextcloud/config.json`]: row('nextcloud', { categories: ['data'], replaces: ['Google Drive'] }),
        [`${REPO}/apps/cloudflared/config.json`]: row('cloudflared'),
        [`${REPO}/apps/old-app/config.json`]: row('old-app', { deprecated: true }),
        [`${REPO}/apps/withdrawn/config.json`]: row('withdrawn', { available: false }),
        // Written by an install (e.g. a lab-channel app), never part of the synced public listing.
        [`${REPO}/apps/lab-only/config.json`]: row('lab-only'),
        [`${REPO}/escape/config.json`]: row('escape'),
      };
      filesystemService.readJsonFile.mockImplementation((async (filePath: string) => files[filePath] ?? null) as any);

      marketplaceStore = { slug: 'ci-marketplace', name: 'CI Marketplace', url: STORE_URL, enabled: true, type: 'ci_cloud_api', branch: 'main' };
      appStoreService.getAllAppStores.mockResolvedValue([
        marketplaceStore as any,
        { slug: 'store-1', name: 'Store 1', url: 'http://store1.com', enabled: true, type: 'git', branch: 'main' } as any,
      ]);

      portalClient = mock();
      portalClient.fetchStoreAlternatives.mockResolvedValue({});
      catalog = new PortalCatalogService(portalClient, loggerService);
      fallbackService = new MarketplaceService(configService, filesystemService, loggerService, catalog, appStoreService, marketplaceCacheBus);
      fallbackService.onModuleInit();
    });

    it('serves the synced catalog while Portal is slow, then Portal data once it answers', async () => {
      let answerPortal: (value: unknown) => void = () => {};
      portalClient.fetchStoreCatalog.mockReturnValue(new Promise((resolve) => (answerPortal = resolve)));
      await start();

      const fallback = await fallbackService.searchApps({ pageSize: 500 });
      expect(urns(fallback)).toEqual(['ci-memory:ci-marketplace', 'nextcloud:ci-marketplace']);
      expect(fallback.total).toBe(2);

      answerPortal([row('ci-memory'), row('ghost')]);
      await flush();

      const live = await fallbackService.searchApps({ pageSize: 500 });
      expect(urns(live)).toEqual(['ci-memory:ci-marketplace', 'ghost:ci-marketplace']);
      // The slow request was joined and allowed to finish, not abandoned and restarted.
      expect(portalClient.fetchStoreCatalog).toHaveBeenCalledTimes(1);
    });

    it('serves the synced catalog when the Portal fetch fails, and retries Portal in the background', async () => {
      portalClient.fetchStoreCatalog.mockRejectedValue(new Error('timeout of 45000ms exceeded'));
      await start();
      await flush();
      const callsBefore = portalClient.fetchStoreCatalog.mock.calls.length;

      const result = await fallbackService.searchApps({ pageSize: 500 });

      expect(urns(result)).toEqual(['ci-memory:ci-marketplace', 'nextcloud:ci-marketplace']);
      // One attempt on the request, one background retry after answering from the snapshot.
      expect(portalClient.fetchStoreCatalog).toHaveBeenCalledTimes(callsBefore + 2);
    });

    it('prefers Portal data that arrives within the wait', async () => {
      portalClient.fetchStoreCatalog.mockImplementation(() => new Promise((resolve) => setTimeout(() => resolve([row('ghost')]), 5)));
      await start(1_000);

      const result = await fallbackService.searchApps({ pageSize: 500 });

      expect(urns(result)).toEqual(['ghost:ci-marketplace']);
    });

    it('does not answer a search from the snapshot when the Portal catalog simply has no match', async () => {
      portalClient.fetchStoreCatalog.mockImplementation(() => new Promise((resolve) => setTimeout(() => resolve([row('ghost')]), 5)));
      await start(1_000);

      // The snapshot's Nextcloud replaces Google Drive; the live catalog has nothing that does.
      const result = await fallbackService.searchApps({ search: 'google drive', pageSize: 500 });

      expect(result.data).toEqual([]);
    });

    it('keeps Portal data that arrives within the wait even when the cache was invalidated meanwhile', async () => {
      portalClient.fetchStoreCatalog.mockImplementation(() => new Promise((resolve) => setTimeout(() => resolve([row('ghost')]), 5)));
      await start(1_000);

      const pending = fallbackService.searchApps({ pageSize: 500 });
      // e.g. a catalog sync finishing mid-request: the answer is not cached, but it is still Portal's.
      catalog.invalidateCache();

      expect(urns(await pending)).toEqual(['ghost:ci-marketplace']);
    });

    it('keeps the empty answer and background warm when no sync has written an index', async () => {
      delete files[INDEX_PATH];
      portalClient.fetchStoreCatalog.mockRejectedValue(new Error('ECONNREFUSED'));
      await start();
      await flush();

      const result = await fallbackService.searchApps({ pageSize: 500 });

      expect(result).toEqual({ data: [], total: 0, nextCursor: null });
      expect(spies.getAppInfoFromAppStoreLite).not.toHaveBeenCalled();
    });

    it('never serves Hub-managed, deprecated, withdrawn, unindexed or out-of-tree folders, or other stores', async () => {
      portalClient.fetchStoreCatalog.mockRejectedValue(new Error('ECONNREFUSED'));
      spies.getAvailableAppUrns.mockResolvedValue(['app-1:store-1' as any]);
      await start();

      const result = await fallbackService.searchApps({ pageSize: 500 });

      expect(urns(result)).toEqual(['ci-memory:ci-marketplace', 'nextcloud:ci-marketplace']);
      expect(filesystemService.readJsonFile).not.toHaveBeenCalledWith(`${REPO}/apps/lab-only/config.json`);
      expect(filesystemService.readJsonFile).not.toHaveBeenCalledWith(`${REPO}/escape/config.json`);
    });

    it('ignores a snapshot synced from a different Portal', async () => {
      files[INDEX_PATH] = { ...(files[INDEX_PATH] as object), source: 'https://hub.companionintelligence.com/api' };
      portalClient.fetchStoreCatalog.mockRejectedValue(new Error('ECONNREFUSED'));
      await start();

      const result = await fallbackService.searchApps({ pageSize: 500 });

      expect(result.data).toEqual([]);
    });

    it('ignores the snapshot while the CI Marketplace store is disabled', async () => {
      marketplaceStore.enabled = false;
      portalClient.fetchStoreCatalog.mockRejectedValue(new Error('ECONNREFUSED'));
      await start();

      const result = await fallbackService.searchApps({ pageSize: 500 });

      expect(result.data).toEqual([]);
    });

    it('searches, filters and pages the snapshot the way it does the live catalog', async () => {
      portalClient.fetchStoreCatalog.mockRejectedValue(new Error('ECONNREFUSED'));
      await start();

      expect(urns(await fallbackService.searchApps({ search: 'google drive' }))).toEqual(['nextcloud:ci-marketplace']);
      expect(urns(await fallbackService.searchApps({ category: 'ai' }))).toEqual(['ci-memory:ci-marketplace']);
      const firstPage = await fallbackService.searchApps({ pageSize: 1 });
      expect(urns(firstPage)).toEqual(['ci-memory:ci-marketplace']);
      expect(firstPage.nextCursor).toBe('nextcloud:ci-marketplace');
    });

    it('reads the snapshot again after a catalog sync invalidates the marketplace cache', async () => {
      portalClient.fetchStoreCatalog.mockRejectedValue(new Error('ECONNREFUSED'));
      await start();
      expect(urns(await fallbackService.searchApps({ pageSize: 500 }))).toHaveLength(2);

      files[INDEX_PATH] = { version: 1, source: STORE_URL, syncedAt: 2, slugs: ['ci-memory'] };
      marketplaceCacheBus.invalidate();

      expect(urns(await fallbackService.searchApps({ pageSize: 500 }))).toEqual(['ci-memory:ci-marketplace']);
    });

    describe('getStoreAlternatives', () => {
      const alternatives = (nextcloud: Record<string, unknown> = {}) => ({
        data: [
          {
            proprietary: [{ name: 'Google Drive' }],
            alternatives: [{ name: 'Nextcloud', appSlug: 'nextcloud', ...nextcloud }, { name: 'Not in the store' }],
          },
        ],
      });

      beforeEach(() => {
        appStoreService.fetchCiCloudStoreAlternatives.mockResolvedValue(alternatives());
        files[`${REPO}/apps/nextcloud/config.json`] = row('nextcloud', { supported_architectures: ['arm64'] });
      });

      it('says which processors a store app runs on, from the Portal catalog in memory', async () => {
        portalClient.fetchStoreCatalog.mockResolvedValue([row('nextcloud', { supported_architectures: ['amd64'] })]);
        await start();
        await flush();

        await expect(fallbackService.getStoreAlternatives()).resolves.toEqual(alternatives({ supported_architectures: ['amd64'] }));
      });

      it('still says so after a store sync has emptied the memory, without asking Portal for the catalog again', async () => {
        portalClient.fetchStoreCatalog.mockResolvedValue([row('nextcloud', { supported_architectures: ['amd64'] })]);
        await start();
        await flush();
        marketplaceCacheBus.invalidate();
        const callsBefore = portalClient.fetchStoreCatalog.mock.calls.length;

        await expect(fallbackService.getStoreAlternatives()).resolves.toEqual(alternatives({ supported_architectures: ['arm64'] }));
        expect(portalClient.fetchStoreCatalog).toHaveBeenCalledTimes(callsBefore);
      });

      it("passes Portal's answer on while the Hub holds no catalog at all", async () => {
        delete files[INDEX_PATH];
        portalClient.fetchStoreCatalog.mockRejectedValue(new Error('ECONNREFUSED'));
        await start();

        await expect(fallbackService.getStoreAlternatives()).resolves.toEqual(alternatives());
      });
    });
  });

  describe('getAppInfoFromAppStore', () => {
    it('falls back to portal catalog when local ci-marketplace metadata is missing', async () => {
      await service.initialize();

      appStoreService.getAllAppStores.mockResolvedValue([
        { slug: 'ci-marketplace', name: 'CI Marketplace', url: 'http://portal', enabled: true, type: 'ci_cloud_api', branch: 'main' } as any,
      ]);
      await service.initialize();

      portalCatalog.isCiMarketplaceUrn.mockReturnValue(true);
      portalCatalog.getAppInfoForUrn.mockResolvedValue({
        id: 'ghost',
        urn: 'ghost:ci-marketplace',
        name: 'Ghost',
        author: 'Ghost Foundation',
        available: true,
        short_desc: 'Blog',
        description: 'Blog',
        source: 'https://ghost.org',
        categories: ['social'],
      } as any);
      spies.getAppInfoFromAppStore.mockResolvedValue(undefined);
      portalCatalog.fetchDescriptionMarkdown.mockResolvedValue('# Ghost\n\nLong markdown description.');

      const result = await service.getAppInfoFromAppStore('ghost:ci-marketplace' as any);

      expect(portalCatalog.getAppInfoForUrn).toHaveBeenCalledWith('ghost:ci-marketplace');
      expect(portalCatalog.fetchDescriptionMarkdown).toHaveBeenCalledWith('ghost');
      expect(result).toMatchObject({
        name: 'Ghost',
        description: '# Ghost\n\nLong markdown description.',
      });
    });

    it('prefers local description.md over portal catalog config description', async () => {
      await service.initialize();

      appStoreService.getAllAppStores.mockResolvedValue([
        { slug: 'ci-marketplace', name: 'CI Marketplace', url: 'http://portal', enabled: true, type: 'ci_cloud_api', branch: 'main' } as any,
      ]);
      await service.initialize();

      spies.getAppInfoFromAppStore.mockResolvedValue({
        id: 'ghost',
        urn: 'ghost:ci-marketplace',
        name: 'Ghost',
        description: 'Config fallback',
        short_desc: 'Blog',
        categories: ['social'],
      });
      spies.readDescriptionMarkdown.mockResolvedValue('# From description.md');

      const result = await service.getAppInfoFromAppStore('ghost:ci-marketplace' as any);

      expect(portalCatalog.getAppInfoForUrn).not.toHaveBeenCalled();
      expect(result?.description).toBe('# From description.md');
    });

    it('overlays a newer Portal catalog version onto stale local replica metadata', async () => {
      await service.initialize();

      appStoreService.getAllAppStores.mockResolvedValue([
        { slug: 'ci-marketplace', name: 'CI Marketplace', url: 'http://portal', enabled: true, type: 'ci_cloud_api', branch: 'main' } as any,
      ]);
      await service.initialize();

      spies.getAppInfoFromAppStore.mockResolvedValue({
        id: 'ci-memory',
        urn: 'ci-memory:ci-marketplace',
        name: 'Companion Memory',
        version: '2026.8.18',
        cihub_app_version: 1,
        short_desc: 'Memory',
        categories: ['ai'],
      });
      portalCatalog.isCiMarketplaceUrn.mockReturnValue(true);
      portalCatalog.getUpdateInfoForUrn.mockReturnValue({
        latestVersion: 2,
        latestDockerVersion: '2026.8.23',
        minHubVersion: 'v0.3.31',
      });

      const result = await service.getAppInfoFromAppStore('ci-memory:ci-marketplace' as any);

      expect(result).toMatchObject({
        version: '2026.8.23',
        cihub_app_version: 2,
        min_hub_version: 'v0.3.31',
      });
    });
  });

  describe('getAppImage', () => {
    it('should return app image', async () => {
      await service.initialize();

      portalCatalog.isCiMarketplaceUrn.mockReturnValue(false);
      spies.getAppImage.mockResolvedValue({ image: 'buffer', etag: 'etag', contentType: 'image/jpeg' });

      const result = await service.getAppImage('app-1:store-1' as any);

      expect(result).toEqual({ image: 'buffer', etag: 'etag', contentType: 'image/jpeg' });
    });

    it('fetches portal icon when a ci-marketplace app has no local logo', async () => {
      await service.initialize();

      portalCatalog.isCiMarketplaceUrn.mockReturnValue(true);
      portalCatalog.fetchIconImage.mockResolvedValue({
        image: Buffer.from('png'),
        etag: '"portal-icon"',
        contentType: 'image/png',
      });

      const result = await service.getAppImage('ghost:ci-marketplace' as any);

      expect(portalCatalog.fetchIconImage).toHaveBeenCalledWith('ghost:ci-marketplace');
      expect(result.contentType).toBe('image/png');
      expect(spies.getAppImage).not.toHaveBeenCalled();
    });

    it('prefers a synced local logo over the portal icon for ci-marketplace apps', async () => {
      await service.initialize();

      appStoreService.getAllAppStores.mockResolvedValue([
        { slug: 'ci-marketplace', name: 'CI Marketplace', url: 'http://portal', enabled: true, type: 'ci_cloud_api', branch: 'main' } as any,
      ]);
      await service.initialize();

      portalCatalog.isCiMarketplaceUrn.mockReturnValue(true);
      spies.hasAppLogo.mockResolvedValue(true);
      spies.getAppImage.mockResolvedValue({ image: 'local-buffer', etag: 'local', contentType: 'image/png' });

      const result = await service.getAppImage('ghost:ci-marketplace' as any);

      expect(spies.hasAppLogo).toHaveBeenCalledWith('ghost:ci-marketplace');
      expect(portalCatalog.fetchIconImage).not.toHaveBeenCalled();
      expect(result).toEqual({ image: 'local-buffer', etag: 'local', contentType: 'image/png' });
    });
  });

  describe('getAppUpdateInfo', () => {
    it('prefers portal catalog version when newer than local repo config', async () => {
      appStoreService.getAllAppStores.mockResolvedValue([
        { slug: 'ci-marketplace', name: 'CI Marketplace', url: 'http://portal', enabled: true, type: 'ci_cloud_api', branch: 'main' } as any,
      ]);
      await service.initialize();

      portalCatalog.isCiMarketplaceUrn.mockReturnValue(true);
      spies.getAppUpdateInfo.mockResolvedValue({
        latestVersion: 10,
        latestDockerVersion: '2026.7.17',
        minHubVersion: null,
        appRepoDir: '/repo',
      });
      portalCatalog.getUpdateInfoForUrn.mockReturnValue({
        latestVersion: 42,
        latestDockerVersion: '2026.7.17.1',
        minHubVersion: null,
      });

      await expect(service.getAppUpdateInfo('ci-memory:ci-marketplace' as any)).resolves.toMatchObject({
        latestVersion: 42,
        latestDockerVersion: '2026.7.17.1',
      });
    });

    it.each([
      ['v0.3.9', 'v0.3.31', 'v0.3.31'],
      ['v0.3.31', 'v0.3.9', 'v0.3.31'],
      ['v0.3.31', '', ''],
      ['invalid', 'v0.3.31', 'invalid'],
    ])('keeps both constraints on a matching release with local %j and Portal %j', async (local, portal, expected) => {
      appStoreService.getAllAppStores.mockResolvedValue([
        { slug: 'ci-marketplace', name: 'CI Marketplace', url: 'http://portal', enabled: true, type: 'ci_cloud_api', branch: 'main' } as never,
      ]);
      await service.initialize();
      const urn = 'ci-memory:ci-marketplace';
      const version = { latestVersion: 42, latestDockerVersion: '1.0.0' };
      portalCatalog.isCiMarketplaceUrn.mockReturnValue(true);
      portalCatalog.getUpdateInfoForUrn.mockReturnValue({ ...version, minHubVersion: portal });
      spies.getAppUpdateInfo.mockResolvedValue({ ...version, minHubVersion: local });
      spies.getAppInfoFromAppStore.mockResolvedValue({ id: 'ci-memory', urn, cihub_app_version: 42, version: '1.0.0', min_hub_version: local });
      await expect(service.getAppUpdateInfo(urn)).resolves.toMatchObject({ minHubVersion: expected });
      await expect(service.getAppInfoFromAppStore(urn)).resolves.toMatchObject({ min_hub_version: expected });
    });

    it('fills in a missing local minimum from the same version without overriding a present one', async () => {
      appStoreService.getAllAppStores.mockResolvedValue([
        { slug: 'ci-marketplace', name: 'CI Marketplace', url: 'http://portal', enabled: true, type: 'ci_cloud_api', branch: 'main' } as never,
      ]);
      await service.initialize();
      const urn = 'ci-memory:ci-marketplace';
      const version = { latestVersion: 42, latestDockerVersion: '2026.7.17.1' };
      portalCatalog.isCiMarketplaceUrn.mockReturnValue(true);
      portalCatalog.getUpdateInfoForUrn.mockReturnValue({ ...version, minHubVersion: 'v0.3.31' });
      spies.getAppUpdateInfo.mockResolvedValue({ ...version, minHubVersion: null });
      await expect(service.getAppUpdateInfo(urn)).resolves.toMatchObject({ minHubVersion: 'v0.3.31' });
      spies.getAppUpdateInfo.mockResolvedValue({ ...version, minHubVersion: 'v0.3.32' });
      await expect(service.getAppUpdateInfo(urn)).resolves.toMatchObject({ minHubVersion: 'v0.3.32' });
    });

    it('keeps local repo version when portal catalog is not newer', async () => {
      appStoreService.getAllAppStores.mockResolvedValue([
        { slug: 'ci-marketplace', name: 'CI Marketplace', url: 'http://portal', enabled: true, type: 'ci_cloud_api', branch: 'main' } as any,
      ]);
      await service.initialize();

      portalCatalog.isCiMarketplaceUrn.mockReturnValue(true);
      spies.getAppUpdateInfo.mockResolvedValue({
        latestVersion: 42,
        latestDockerVersion: '2026.7.17.1',
        minHubVersion: null,
      });
      portalCatalog.getUpdateInfoForUrn.mockReturnValue({
        latestVersion: 10,
        latestDockerVersion: '2026.7.17',
        minHubVersion: null,
      });

      await expect(service.getAppUpdateInfo('ci-memory:ci-marketplace' as any)).resolves.toMatchObject({
        latestVersion: 42,
        latestDockerVersion: '2026.7.17.1',
      });
    });

    it('overlays a newer Portal docker tag when cihub_app_version is unchanged', async () => {
      appStoreService.getAllAppStores.mockResolvedValue([
        { slug: 'ci-marketplace', name: 'CI Marketplace', url: 'http://portal', enabled: true, type: 'ci_cloud_api', branch: 'main' } as any,
      ]);
      await service.initialize();

      portalCatalog.isCiMarketplaceUrn.mockReturnValue(true);
      spies.getAppUpdateInfo.mockResolvedValue({
        latestVersion: 42,
        latestDockerVersion: '2026.8.18',
        minHubVersion: null,
      });
      portalCatalog.getUpdateInfoForUrn.mockReturnValue({
        latestVersion: 42,
        latestDockerVersion: '2026.8.23',
        minHubVersion: null,
      });

      await expect(service.getAppUpdateInfo('ci-memory:ci-marketplace' as any)).resolves.toMatchObject({
        latestVersion: 42,
        latestDockerVersion: '2026.8.23',
      });
    });

    describe('an app the store sync marked as no longer offered', () => {
      const MARK_PATH = path.join('/data', 'repos', 'ci-marketplace', 'catalog-withdrawn.json');
      // The copy an earlier sync left behind, newer than what is installed.
      const leftBehind = { latestVersion: 12, latestDockerVersion: '2026.12.14', minHubVersion: '0.3.0', appRepoDir: '/repo' };
      const mark = (source: string) =>
        filesystemService.readJsonFile.mockImplementation(async (filePath) =>
          filePath === MARK_PATH ? { version: 1, source, slugs: ['withdrawn-app'] } : null,
        );

      beforeEach(async () => {
        configService.getConfig.mockReturnValue({ architecture: 'amd64', directories: { dataDir: '/data' } } as any);
        appStoreService.getAllAppStores.mockResolvedValue([
          { slug: 'ci-marketplace', name: 'CI Marketplace', url: 'http://portal', enabled: true, type: 'ci_cloud_api', branch: 'main' } as any,
        ]);
        await service.initialize();
        portalCatalog.isCiMarketplaceUrn.mockReturnValue(true);
        portalCatalog.getUpdateInfoForUrn.mockReturnValue(null);
        spies.getAppUpdateInfo.mockResolvedValue(leftBehind);
      });

      it('offers no update from the copy left behind', async () => {
        mark('http://portal');

        const info = await service.getAppUpdateInfo('withdrawn-app:ci-marketplace' as any);

        expect(info).toMatchObject({ latestVersion: 0, latestDockerVersion: undefined, minHubVersion: null, withdrawnFromCatalog: true });
      });

      it('leaves other apps, and marks another Portal made, alone', async () => {
        mark('http://portal');
        await expect(service.getAppUpdateInfo('ci-memory:ci-marketplace' as any)).resolves.toEqual(leftBehind);

        mark('http://another-portal');
        await expect(service.getAppUpdateInfo('withdrawn-app:ci-marketplace' as any)).resolves.toEqual(leftBehind);
      });

      it('offers what Portal lists now over an older mark', async () => {
        mark('http://portal');
        portalCatalog.getUpdateInfoForUrn.mockReturnValue({ latestVersion: 13, latestDockerVersion: '2026.12.23', minHubVersion: null });

        const info = await service.getAppUpdateInfo('withdrawn-app:ci-marketplace' as any);

        expect(info).toMatchObject({ latestVersion: 13, latestDockerVersion: '2026.12.23' });
        expect(info).not.toHaveProperty('withdrawnFromCatalog');
      });
    });
  });

  describe('getAppMedia', () => {
    beforeEach(async () => {
      await service.initialize();
    });

    it('resolves absolute screenshot URLs and hub demo video path', async () => {
      spies.getAppInfoFromAppStore.mockResolvedValue({
        screenshots: ['https://example.com/shot.png', 'screenshots/local.png'],
        demo_video: './metadata/media/demo.mp4',
      });
      spies.findDemoVideoPath.mockResolvedValue('/data/apps/store-1/app-1/metadata/media/demo.mp4');

      await expect(service.getAppMedia('app-1:store-1' as any)).resolves.toEqual({
        screenshots: ['https://example.com/shot.png', '/api/marketplace/apps/app-1%3Astore-1/screenshots/local.png'],
        demoVideoUrl: '/api/marketplace/apps/app-1%3Astore-1/demo-video',
      });
    });

    it('falls back to portal app details when local screenshots are empty', async () => {
      appStoreService.getAllAppStores.mockResolvedValue([
        { slug: 'ci-marketplace', name: 'CI Marketplace', url: 'http://portal', enabled: true, type: 'ci_cloud_api', branch: 'main' } as any,
      ]);
      await service.initialize();

      portalCatalog.isCiMarketplaceUrn.mockReturnValue(true);
      configService.getConfig.mockReturnValue({
        architecture: 'amd64',
        ciCloudUrl: 'https://portal.example.com',
      } as any);
      spies.getAppInfoFromAppStore.mockResolvedValue({ screenshots: [] });
      portalCatalog.fetchStoreAppDetails.mockResolvedValue({
        screenshots: ['https://github.com/user-attachments/assets/abc123'],
      });

      await expect(service.getAppMedia('ci-memory:ci-marketplace' as any)).resolves.toEqual({
        screenshots: ['https://github.com/user-attachments/assets/abc123'],
        demoVideoUrl: null,
      });
    });
  });

  describe('getAppMedia demo video precedence', () => {
    const APP_URN = 'ci-memory:ci-marketplace' as any;
    const PORTAL_VIDEO = 'https://portal.example.com/api/store/ci-memory/demo-video';

    const useCiMarketplaceStore = async () => {
      appStoreService.getAllAppStores.mockResolvedValue([
        { slug: 'ci-marketplace', name: 'CI Marketplace', url: 'http://portal', enabled: true, type: 'ci_cloud_api', branch: 'main' } as any,
      ]);
      await service.initialize();
      portalCatalog.isCiMarketplaceUrn.mockReturnValue(true);
      configService.getConfig.mockReturnValue({ architecture: 'amd64', ciCloudUrl: 'https://portal.example.com' } as any);
    };

    beforeEach(useCiMarketplaceStore);

    // The exact regression: every CI-Marketplace app declares a relative demo_video, but the MP4 is
    // gitignored and is not shipped in the install bundle, so it is absent on a real appliance.
    it('falls through to the portal URL when a relative manifest ref does not resolve locally', async () => {
      spies.getAppInfoFromAppStore.mockResolvedValue({
        screenshots: [],
        demo_video: './metadata/media/ci-memory-landscape.mp4',
      });
      spies.findDemoVideoPath.mockResolvedValue(null);
      portalCatalog.fetchStoreAppDetails.mockResolvedValue({ demo_video: PORTAL_VIDEO });

      await expect(service.getAppMedia(APP_URN)).resolves.toMatchObject({ demoVideoUrl: PORTAL_VIDEO });
    });

    it('prefers a locally resolvable relative ref over the portal URL', async () => {
      spies.getAppInfoFromAppStore.mockResolvedValue({
        screenshots: [],
        demo_video: './metadata/media/ci-memory-landscape.mp4',
      });
      spies.findDemoVideoPath.mockResolvedValue('/data/apps/ci-marketplace/ci-memory/metadata/media/ci-memory-landscape.mp4');
      portalCatalog.fetchStoreAppDetails.mockResolvedValue({ demo_video: PORTAL_VIDEO });

      await expect(service.getAppMedia(APP_URN)).resolves.toMatchObject({
        demoVideoUrl: '/api/marketplace/apps/ci-memory%3Aci-marketplace/demo-video',
      });
      expect(spies.findDemoVideoPath).toHaveBeenCalled();
    });

    it('prefers an absolute manifest ref over the portal URL without touching the disk', async () => {
      spies.getAppInfoFromAppStore.mockResolvedValue({
        screenshots: [],
        demo_video: 'https://cdn.example.com/manifest.mp4',
      });
      portalCatalog.fetchStoreAppDetails.mockResolvedValue({ demo_video: PORTAL_VIDEO });

      await expect(service.getAppMedia(APP_URN)).resolves.toMatchObject({ demoVideoUrl: 'https://cdn.example.com/manifest.mp4' });
      expect(spies.findDemoVideoPath).not.toHaveBeenCalled();
    });

    it('ignores a relative portal demo_video and logs the miss', async () => {
      spies.getAppInfoFromAppStore.mockResolvedValue({ screenshots: [], demo_video: './metadata/media/ci-memory-landscape.mp4' });
      spies.findDemoVideoPath.mockResolvedValue(null);
      portalCatalog.fetchStoreAppDetails.mockResolvedValue({ demo_video: './metadata/media/ci-memory-landscape.mp4' });

      await expect(service.getAppMedia(APP_URN)).resolves.toMatchObject({ demoVideoUrl: null });
      expect(loggerService.warn).toHaveBeenCalledWith(expect.stringContaining('No demo video resolved for ci-memory:ci-marketplace'));
    });

    it('uses the portal URL when the manifest declares no demo video at all', async () => {
      spies.getAppInfoFromAppStore.mockResolvedValue({ screenshots: [] });
      portalCatalog.fetchStoreAppDetails.mockResolvedValue({ demo_video: PORTAL_VIDEO });

      await expect(service.getAppMedia(APP_URN)).resolves.toMatchObject({ demoVideoUrl: PORTAL_VIDEO });
    });

    it('returns null and stays quiet when neither side declares a demo video', async () => {
      spies.getAppInfoFromAppStore.mockResolvedValue({ screenshots: [] });
      portalCatalog.fetchStoreAppDetails.mockResolvedValue({ screenshots: [] });

      await expect(service.getAppMedia(APP_URN)).resolves.toMatchObject({ demoVideoUrl: null });
      expect(loggerService.warn).not.toHaveBeenCalledWith(expect.stringContaining('No demo video resolved'));
    });

    it('still falls back to the portal URL when local resolution throws', async () => {
      spies.getAppInfoFromAppStore.mockResolvedValue({ screenshots: [], demo_video: './metadata/media/ci-memory-landscape.mp4' });
      spies.findDemoVideoPath.mockRejectedValue(new Error('EACCES'));
      portalCatalog.fetchStoreAppDetails.mockResolvedValue({ demo_video: PORTAL_VIDEO });

      await expect(service.getAppMedia(APP_URN)).resolves.toMatchObject({ demoVideoUrl: PORTAL_VIDEO });
      expect(loggerService.warn).toHaveBeenCalledWith(expect.stringContaining('Failed to resolve local demo video'));
    });
  });

  describe('getAppDemoVideo', () => {
    beforeEach(async () => {
      await service.initialize();
    });

    it('returns an on-disk file descriptor rather than buffered bytes', async () => {
      spies.getAppInfoFromAppStore.mockResolvedValue({ demo_video: './metadata/media/demo.mp4' });
      spies.getDemoVideoFile.mockResolvedValue({
        path: '/data/apps/store-1/app-1/metadata/media/demo.mp4',
        size: 52_428_800,
        etag: '"3200000-18f"',
        contentType: 'video/mp4',
      });

      await expect(service.getAppDemoVideo('app-1:store-1' as any)).resolves.toEqual({
        path: '/data/apps/store-1/app-1/metadata/media/demo.mp4',
        size: 52_428_800,
        etag: '"3200000-18f"',
        contentType: 'video/mp4',
      });
    });

    it('does not serve absolute refs from the hub endpoint', async () => {
      spies.getAppInfoFromAppStore.mockResolvedValue({ demo_video: 'https://cdn.example.com/demo.mp4' });

      await expect(service.getAppDemoVideo('app-1:store-1' as any)).resolves.toBeNull();
      expect(spies.getDemoVideoFile).not.toHaveBeenCalled();
    });

    it('warns when a declared local video is missing', async () => {
      spies.getAppInfoFromAppStore.mockResolvedValue({ demo_video: './metadata/media/demo.mp4' });
      spies.getDemoVideoFile.mockResolvedValue(null);

      await expect(service.getAppDemoVideo('app-1:store-1' as any)).resolves.toBeNull();
      expect(loggerService.warn).toHaveBeenCalledWith(expect.stringContaining('no such file exists on disk'));
    });

    it('opens a bounded read stream for a byte range', () => {
      const file = { path: '/data/apps/store-1/app-1/metadata/media/demo.mp4', size: 100, etag: '"x"', contentType: 'video/mp4' };
      service.createDemoVideoStream(file, 10, 49);

      expect(filesystemService.createReadStream).toHaveBeenCalledWith(file.path, { start: 10, end: 49 });
    });
  });
});
