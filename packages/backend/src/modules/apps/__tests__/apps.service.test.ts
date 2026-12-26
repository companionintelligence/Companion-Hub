// Mock modules to break circular dependency chain:
// AppsService → RegistrationService → CloudflareClientService → DockerService → AppsService
vi.mock('../../docker/docker.service', () => ({
  DockerService: vi.fn().mockImplementation(() => ({})),
}));

vi.mock('../../app-lifecycle/app-lifecycle.service', () => ({
  AppLifecycleService: class AppLifecycleService {},
}));

const mockAxiosGet = vi.fn();
vi.mock('axios', () => ({
  default: { get: (...args: any[]) => mockAxiosGet(...args) },
}));

vi.mock('../../registration/public-reachability', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../registration/public-reachability')>();
  return {
    ...actual,
    resolveAtZoneNameservers: vi.fn(async () => {
      throw new Error('zone lookup is stubbed');
    }),
    httpsGetExcerpt: vi.fn(),
  };
});

// The target a Serve entry forwards a Private VPN port to is dialled over the Docker network. Tests set what it does.
vi.mock('../app-port-probe', () => ({ probeAppPort: vi.fn() }));

import { LoggerService } from '@/core/logger/logger.service';
import { ConfigurationService } from '@/core/config/configuration.service';
import { Test, TestingModule } from '@nestjs/testing';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { mock, type MockProxy } from 'vitest-mock-extended';
import type { AppUrn } from '@ci-hub/common/types';
import { probeAppPort } from '../app-port-probe';
import { AppsReadService } from '../apps-read.service';
import { AppsService } from '../apps.service';
import { InstallPipelineTracker } from '../install-pipeline.tracker';
import { AppFilesManager } from '../app-files-manager';
import { AppsRepository } from '../apps.repository';
import { MarketplaceService } from '../../marketplace/marketplace.service';
import { RegistrationService } from '../../registration/registration.service';
import { PortAllocationRepository } from '../../network/port-allocation.repository';
import { ModuleRef } from '@nestjs/core';
import { CloudflareClientService } from '../../cloudflare/cloudflare-client.service';
import { TailscaleService } from '../../tailscale/tailscale.service';
import { LifecycleJobService } from '../../app-lifecycle/lifecycle-job.service';
import { SSEService } from '@/core/sse/sse.service';

describe('AppsService', () => {
  let service: AppsService;
  let appsRepository: MockProxy<AppsRepository>;
  let appFilesManager: MockProxy<AppFilesManager>;
  let _logger: MockProxy<LoggerService>;
  let marketplaceService: MockProxy<MarketplaceService>;
  let configService: MockProxy<ConfigurationService>;
  let registrationService: MockProxy<RegistrationService>;
  let moduleRef: MockProxy<ModuleRef>;
  let lifecycleJobService: MockProxy<LifecycleJobService>;
  let installPipelineTracker: InstallPipelineTracker;

  beforeEach(async () => {
    mockAxiosGet.mockReset();
    vi.mocked(probeAppPort).mockReset();
    installPipelineTracker = new InstallPipelineTracker();
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        AppsReadService,
        AppsService,
        { provide: AppsRepository, useValue: mock<AppsRepository>() },
        { provide: AppFilesManager, useValue: mock<AppFilesManager>() },
        { provide: LoggerService, useValue: mock<LoggerService>() },
        { provide: MarketplaceService, useValue: mock<MarketplaceService>() },
        { provide: ConfigurationService, useValue: mock<ConfigurationService>() },
        { provide: PortAllocationRepository, useValue: mock<PortAllocationRepository>() },
        { provide: InstallPipelineTracker, useValue: installPipelineTracker },
        { provide: RegistrationService, useValue: mock<RegistrationService>() },
        { provide: LifecycleJobService, useValue: mock<LifecycleJobService>() },
        { provide: ModuleRef, useValue: mock<ModuleRef>() },
      ],
    }).compile();

    service = module.get<AppsService>(AppsService);
    appsRepository = module.get(AppsRepository);
    appFilesManager = module.get(AppFilesManager);
    _logger = module.get(LoggerService);
    marketplaceService = module.get(MarketplaceService);
    configService = module.get(ConfigurationService);
    registrationService = module.get(RegistrationService);
    lifecycleJobService = module.get(LifecycleJobService);
    moduleRef = module.get(ModuleRef);
    moduleRef.get.mockImplementation((token: unknown) => {
      if (token === LifecycleJobService) {
        return lifecycleJobService;
      }
      if (token === CloudflareClientService) {
        return { getTunnelToken: () => 'token' } as any;
      }
      if (token === TailscaleService) {
        return {
          getStatus: vi.fn().mockResolvedValue({
            installed: true,
            connected: true,
            hostname: 'hub-tailscale-1',
            nodeFqdn: 'hub-tailscale-1.example.ts.net',
            tailnet: 'example.ts.net',
            supportsServices: true,
            httpsAvailable: true,
          }),
          getServePermission: vi.fn().mockReturnValue({ denied: false, remedy: null, deniedSince: null }),
          getServeStatus: vi.fn().mockResolvedValue({ entries: [] }),
        } as any;
      }
      return undefined as any;
    });

    marketplaceService.resolveAppDescription.mockImplementation(async (_urn, info) => info);
    marketplaceService.getPortalIconUrl.mockResolvedValue(null);
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  describe('getInstalledApps', () => {
    it('should return populated app info for installed apps', async () => {
      // Arrange
      const mockApp = {
        id: 1,
        appName: 'test-app',
        appStoreSlug: 'test-store',
        localSubdomain: 'test',
        port: 8080,
      };

      const mockApps = [mockApp];
      appsRepository.getApps.mockResolvedValue(mockApps as any);

      const mockAppInfo = {
        id: 'test-store/test-app',
        version: '1.0.0',
        name: 'Test App',
      };
      appFilesManager.getInstalledAppInfo.mockResolvedValue(mockAppInfo as any);

      const mockUpdateInfo = { latestVersion: '1.1.0', latestDockerVersion: '1.1.0' };
      marketplaceService.getAppUpdateInfo.mockResolvedValue(mockUpdateInfo as any);

      appFilesManager.getDockerComposeJson.mockResolvedValue({ content: 'version: "3"' } as any);

      // Act
      const result = await service.getInstalledApps();

      // Assert
      expect(result).toHaveLength(1);
      expect(result[0]?.app).toEqual(mockApp);
      expect(result[0]?.info).toEqual(mockAppInfo);
      expect(result[0]?.metadata).toMatchObject({
        latestVersion: '1.1.0',
        localSubdomain: 'test',
      });
    });

    // The settings dialog opens with this list, before `getApp` answers.
    it('shows each setting as the app gets it, not its quoted text in app.env', async () => {
      const config = { ADMIN_PASSWORD: "'pa$word #1'", openPort: true };
      appsRepository.getApps.mockResolvedValue([{ id: 1, appName: 'test-app', appStoreSlug: 'test-store', config }] as any);
      appFilesManager.getInstalledAppInfo.mockResolvedValue({ form_fields: [{ type: 'password', env_variable: 'ADMIN_PASSWORD' }] } as any);
      appFilesManager.getAppEnv.mockResolvedValue({ path: 'app.env', content: "ADMIN_PASSWORD='pa$word #1'\n" });
      appFilesManager.getDockerComposeJson.mockResolvedValue({ content: null } as any);
      marketplaceService.getAppUpdateInfo.mockResolvedValue({ latestVersion: 1, latestDockerVersion: '1' } as any);

      const result = await service.getInstalledApps();

      expect(result[0]?.app.config).toEqual({ ADMIN_PASSWORD: 'pa$word #1', openPort: true });
    });

    it('falls back to marketplace info while app files are not on disk yet', async () => {
      const mockApp = {
        id: 2,
        appName: 'plane',
        appStoreSlug: 'ci-marketplace',
        localSubdomain: 'plane',
        port: 8080,
        status: 'installing',
      };

      appsRepository.getApps.mockResolvedValue([mockApp] as any);
      appFilesManager.getInstalledAppInfo.mockResolvedValue(null);
      const storeInfo = { id: 'plane', name: 'Plane', version: '1.0.0' };
      marketplaceService.getAppInfoFromAppStore.mockResolvedValue(storeInfo as any);
      marketplaceService.getAppUpdateInfo.mockResolvedValue({ latestVersion: 0, latestDockerVersion: '0.0.0' } as any);
      appFilesManager.getDockerComposeJson.mockResolvedValue({ content: '' } as any);

      const result = await service.getInstalledApps();

      expect(result).toHaveLength(1);
      expect(result[0]?.info).toEqual(storeInfo);
      expect(result[0]?.app.status).toBe('installing');
    });
  });

  describe('getInstallQueueState', () => {
    it('returns active pipeline app and queued installers', async () => {
      appsRepository.getAppsByStatus.mockResolvedValue([
        { id: 1, appName: 'plane', appStoreSlug: 'ci-marketplace', status: 'installing' },
        { id: 2, appName: 'cloudreve', appStoreSlug: 'ci-marketplace', status: 'installing' },
      ] as any);
      installPipelineTracker.setActive('plane:ci-marketplace' as AppUrn);
      appFilesManager.getInstalledAppInfo.mockResolvedValue(null);
      marketplaceService.getAppInfoFromAppStore.mockImplementation(async (urn: AppUrn) => {
        if (urn === 'plane:ci-marketplace') return { name: 'Plane' } as any;
        return { name: 'Cloudreve' } as any;
      });

      const result = await service.getInstallQueueState();

      expect(result.active).toEqual({ urn: 'plane:ci-marketplace', name: 'Plane' });
      expect(result.queued).toEqual([{ urn: 'cloudreve:ci-marketplace', name: 'Cloudreve' }]);
    });

    it('lists all installers as queued when the pipeline is idle', async () => {
      appsRepository.getAppsByStatus.mockResolvedValue([
        { id: 1, appName: 'plane', appStoreSlug: 'ci-marketplace', status: 'installing' },
        { id: 2, appName: 'cloudreve', appStoreSlug: 'ci-marketplace', status: 'installing' },
      ] as any);
      appFilesManager.getInstalledAppInfo.mockResolvedValue(null);
      marketplaceService.getAppInfoFromAppStore.mockImplementation(async (urn: AppUrn) => {
        if (urn === 'plane:ci-marketplace') return { name: 'Plane' } as any;
        return { name: 'Cloudreve' } as any;
      });

      const result = await service.getInstallQueueState();

      expect(result.active).toBeNull();
      expect(result.queued).toEqual([
        { urn: 'plane:ci-marketplace', name: 'Plane' },
        { urn: 'cloudreve:ci-marketplace', name: 'Cloudreve' },
      ]);
    });

    it('resolves active install from LifecycleJobService when pipeline tracker is idle', async () => {
      appsRepository.getAppsByStatus.mockResolvedValue([
        { id: 1, appName: 'plane', appStoreSlug: 'ci-marketplace', status: 'installing' },
        { id: 2, appName: 'cloudreve', appStoreSlug: 'ci-marketplace', status: 'installing' },
      ] as any);
      appFilesManager.getInstalledAppInfo.mockResolvedValue(null);
      marketplaceService.getAppInfoFromAppStore.mockImplementation(async (urn: AppUrn) => {
        if (urn === 'plane:ci-marketplace') return { name: 'Plane' } as any;
        return { name: 'Cloudreve' } as any;
      });

      lifecycleJobService.listJobs.mockResolvedValue([{ appUrn: 'plane:ci-marketplace' } as any]);

      const result = await service.getInstallQueueState();

      expect(result.active).toEqual({ urn: 'plane:ci-marketplace', name: 'Plane' });
      expect(result.queued).toEqual([{ urn: 'cloudreve:ci-marketplace', name: 'Cloudreve' }]);
    });
  });

  describe('getApp', () => {
    it('should return details for a specific app', async () => {
      // Arrange
      const appUrn = 'test-store/test-app' as AppUrn;
      const mockApp = {
        id: 1,
        appName: 'test-app',
        appStoreSlug: 'test-store',
      };
      appsRepository.getAppByUrn.mockResolvedValue(mockApp as any);

      marketplaceService.getAppUpdateInfo.mockResolvedValue({ latestVersion: 0, latestDockerVersion: '0.0.0' } as any);
      marketplaceService.resolveAppDescription.mockImplementation(async (_urn, info) => info);
      marketplaceService.getPortalIconUrl.mockResolvedValue(null);

      const mockAppInfo = {
        id: appUrn,
        description: 'Test Description',
      };
      appFilesManager.getInstalledAppInfo.mockResolvedValue(mockAppInfo as any);
      appFilesManager.getUserComposeFile.mockResolvedValue({ content: '' } as any);
      appFilesManager.getUserEnv.mockResolvedValue({ content: '' } as any);

      // Act
      const result = await service.getApp(appUrn);

      // Assert
      expect(result.info).toEqual(mockAppInfo);
      expect(result.app).toEqual(mockApp);
    });
  });

  describe('checkAppAvailability', () => {
    const appUrn = 'test-store/test-app' as AppUrn;

    function setupApp(overrides: Record<string, any> = {}) {
      const app = {
        id: 1,
        appName: 'test-app',
        appStoreSlug: 'test-store',
        status: 'running',
        localSubdomain: 'myapp',
        port: 8080,
        exposureMode: 'local',
        ...overrides,
      };
      appsRepository.getAppByUrn.mockResolvedValue(app as any);
      appFilesManager.getInstalledAppInfo.mockResolvedValue({ id: appUrn, url_suffix: '' } as any);
      marketplaceService.getAppUpdateInfo.mockResolvedValue({ latestVersion: 0, latestDockerVersion: '0.0.0' } as any);
      appFilesManager.getUserComposeFile.mockResolvedValue({ content: '' } as any);
      appFilesManager.getUserEnv.mockResolvedValue({ content: '' } as any);
      configService.getConfig.mockReturnValue({
        userSettings: { internalIp: '192.168.1.100', sslPort: 443, domain: 'example.com' },
      } as any);
      registrationService.getDeviceRegistrationInfo.mockResolvedValue({ slug: 'myorg', hubSubdomain: 'hub-device1-myorg' } as any);
      return app;
    }

    it('MUST return {available: false} when app is not running', async () => {
      setupApp({ status: 'stopped' });
      const result = await service.checkAppAvailability(appUrn);
      expect(result.available).toBe(false);
    });

    it('MUST construct local URL (http://internalIp:port) when exposureMode is local and the port is open on the network', async () => {
      setupApp({ exposureMode: 'local', openPort: true, port: 8080, config: { exposureMode: 'local', openPort: true, portOnNetwork: true } });
      mockAxiosGet.mockResolvedValue({ status: 200, data: 'OK' });
      const result = await service.checkAppAvailability(appUrn);
      expect(result.available).toBe(true);
      expect(result.appUrl).toBe('http://192.168.1.100:8080');
    });

    it('MUST construct HTTPS local URLs for apps that declare HTTPS access', async () => {
      setupApp({ exposureMode: 'local', openPort: true, port: 6901, config: { exposureMode: 'local', openPort: true, portOnNetwork: true } });
      appFilesManager.getInstalledAppInfo.mockResolvedValue({ id: appUrn, url_suffix: '', https: true } as any);
      const result = await service.checkAppAvailability(appUrn);
      expect(result.available).toBe(true);
      expect(result.appUrl).toBe('https://192.168.1.100:6901');
    });

    it('MUST fall back to the local URL when exposureMode is cloudflare but no tunnel token exists and a host port is published', async () => {
      setupApp({
        exposureMode: 'cloudflare',
        exposedLocal: true,
        openPort: false,
        port: 8080,
        config: { exposureMode: 'cloudflare', exposedLocal: true, openPort: false, portOnNetwork: true },
      });
      moduleRef.get.mockReturnValue({ getTunnelToken: () => null } as any);
      const result = await service.checkAppAvailability(appUrn);
      expect(result.available).toBe(true);
      expect(result.appUrl).toBe('http://192.168.1.100:8080');
      expect(mockAxiosGet).not.toHaveBeenCalled();
    });

    it('MUST fall back to an HTTPS local URL for cloudflare apps that declare HTTPS access', async () => {
      setupApp({
        exposureMode: 'cloudflare',
        exposedLocal: true,
        openPort: false,
        port: 6901,
        config: { exposureMode: 'cloudflare', exposedLocal: true, openPort: false, portOnNetwork: true },
      });
      appFilesManager.getInstalledAppInfo.mockResolvedValue({ id: appUrn, url_suffix: '', https: true } as any);
      moduleRef.get.mockReturnValue({ getTunnelToken: () => null } as any);
      const result = await service.checkAppAvailability(appUrn);
      expect(result.available).toBe(true);
      expect(result.appUrl).toBe('https://192.168.1.100:6901');
      expect(mockAxiosGet).not.toHaveBeenCalled();
    });

    it('MUST map 0.0.0.0 internal IP to 127.0.0.1 for local URLs', async () => {
      setupApp({ exposureMode: 'local', openPort: true, port: 8080 });
      configService.getConfig.mockReturnValue({
        localDomain: 'ci.lan',
        userSettings: { internalIp: '0.0.0.0', sslPort: 443, domain: 'example.com', localDomain: 'ci.lan' },
      } as any);
      const result = await service.checkAppAvailability(appUrn);
      expect(result.appUrl).toBe('http://127.0.0.1:8080');
    });

    it('MUST bracket IPv6 internal IPs for local URLs', async () => {
      setupApp({ exposureMode: 'local', openPort: true, port: 8080, config: { exposureMode: 'local', openPort: true, portOnNetwork: true } });
      configService.getConfig.mockReturnValue({
        localDomain: 'ci.lan',
        userSettings: { internalIp: '::1', sslPort: 443, domain: 'example.com', localDomain: 'ci.lan' },
      } as any);
      const result = await service.checkAppAvailability(appUrn);
      expect(result.appUrl).toBe('http://[::1]:8080');
    });

    // The port is on 127.0.0.1 unless the operator opened it on the network, so the LAN address refuses the connection.
    it('MUST use 127.0.0.1, not the LAN address, for a port the operator did not open on the network', async () => {
      setupApp({ exposureMode: 'local', openPort: true, port: 8080, config: { exposureMode: 'local', openPort: true } });
      const result = await service.checkAppAvailability(appUrn);
      expect(result.appUrl).toBe('http://127.0.0.1:8080');
      expect(result.localUrl).toBeUndefined();
    });

    it('MUST construct public URL with deviceSlug when exposureMode is cloudflare', async () => {
      setupApp({ exposureMode: 'cloudflare' });
      registrationService.getDeviceRegistrationInfo.mockResolvedValue({
        slug: 'myorg',
        hubSubdomain: 'hub-device1-myorg',
      } as any);
      mockAxiosGet.mockResolvedValue({ status: 200, data: 'OK' });
      const result = await service.checkAppAvailability(appUrn);
      expect(result.available).toBe(true);
      expect(result.appUrl).toBe('https://myapp-device1-myorg.example.com');
    });

    it('MUST include device slug in public URL when hubSubdomain provides one', async () => {
      setupApp({ exposureMode: 'cloudflare' });
      registrationService.getDeviceRegistrationInfo.mockResolvedValue({
        slug: 'myorg',
        hubSubdomain: 'hub-test1-myorg',
      } as any);
      mockAxiosGet.mockResolvedValue({ status: 200, data: 'OK' });
      const result = await service.checkAppAvailability(appUrn);
      expect(result.available).toBe(true);
      expect(result.appUrl).toBe('https://myapp-test1-myorg.example.com');
    });

    it('MUST omit duplicate device slug when it equals org slug', async () => {
      setupApp({ exposureMode: 'cloudflare' });
      registrationService.getDeviceRegistrationInfo.mockResolvedValue({
        slug: 'myorg',
        hubSubdomain: 'hub-myorg-myorg',
      } as any);
      mockAxiosGet.mockResolvedValue({ status: 200, data: 'OK' });
      const result = await service.checkAppAvailability(appUrn);
      expect(result.appUrl).toBe('https://myapp-myorg.example.com');
    });

    it('MUST return appUrl in response when available', async () => {
      setupApp({ exposureMode: 'local' });
      mockAxiosGet.mockResolvedValue({ status: 200, data: 'OK' });
      const result = await service.checkAppAvailability(appUrn);
      expect(result.appUrl).toBeDefined();
    });

    it("MUST return errorCode 'CF_TUNNEL_NOT_FOUND' for Cloudflare 1033 error", async () => {
      setupApp({ exposureMode: 'cloudflare' });
      mockAxiosGet.mockResolvedValue({
        status: 530,
        data: '<html>Cloudflare Ray ID abc Error 1033 cf-error-details</html>',
      });
      const result = await service.checkAppAvailability(appUrn);
      expect(result.errorCode).toBe('CF_TUNNEL_NOT_FOUND');
    });

    it("MUST return errorCode 'CF_UPSTREAM_ERROR' for Cloudflare 502/503/504", async () => {
      setupApp({ exposureMode: 'cloudflare' });
      mockAxiosGet.mockResolvedValue({
        status: 502,
        data: '<html>Cloudflare Ray ID abc Error 502</html>',
      });
      const result = await service.checkAppAvailability(appUrn);
      expect(result.errorCode).toBe('CF_UPSTREAM_ERROR');
    });

    it("MUST return errorCode 'CF_ORIGIN_DOWN' for Cloudflare 521", async () => {
      setupApp({ exposureMode: 'cloudflare' });
      mockAxiosGet.mockResolvedValue({
        status: 521,
        data: '<html>Cloudflare Ray ID abc Error 521</html>',
      });
      const result = await service.checkAppAvailability(appUrn);
      expect(result.errorCode).toBe('CF_ORIGIN_DOWN');
    });

    it("MUST return errorCode 'CF_TIMEOUT' for Cloudflare 522/524", async () => {
      setupApp({ exposureMode: 'cloudflare' });
      mockAxiosGet.mockResolvedValue({
        status: 522,
        data: '<html>Cloudflare Ray ID abc Error 522</html>',
      });
      const result = await service.checkAppAvailability(appUrn);
      expect(result.errorCode).toBe('CF_TIMEOUT');
    });

    it("MUST return errorCode 'DNS_NOT_FOUND' for ENOTFOUND errors", async () => {
      setupApp({ exposureMode: 'cloudflare' });
      mockAxiosGet.mockRejectedValue(new Error('getaddrinfo ENOTFOUND myapp-myorg.example.com'));
      const result = await service.checkAppAvailability(appUrn);
      expect(result.errorCode).toBe('DNS_NOT_FOUND');
    });

    it("MUST return errorCode 'CONNECTION_REFUSED' for ECONNREFUSED", async () => {
      setupApp({ exposureMode: 'cloudflare' });
      mockAxiosGet.mockRejectedValue(new Error('connect ECONNREFUSED 192.168.1.100:8080'));
      const result = await service.checkAppAvailability(appUrn);
      expect(result.errorCode).toBe('CONNECTION_REFUSED');
    });

    it("MUST return errorCode 'CONNECTION_TIMEOUT' for ETIMEDOUT", async () => {
      setupApp({ exposureMode: 'cloudflare' });
      mockAxiosGet.mockRejectedValue(new Error('connect ETIMEDOUT'));
      const result = await service.checkAppAvailability(appUrn);
      expect(result.errorCode).toBe('CONNECTION_TIMEOUT');
    });

    it('MUST return resolvable: true for DNS_NOT_FOUND', async () => {
      setupApp({ exposureMode: 'cloudflare' });
      mockAxiosGet.mockRejectedValue(new Error('ENOTFOUND'));
      const result = await service.checkAppAvailability(appUrn);
      expect(result.errorCode).toBe('DNS_NOT_FOUND');
      expect(result.resolvable).toBe(true);
    });

    it('MUST NOT call an app available when its public route answers a 5xx of its own', async () => {
      setupApp({ exposureMode: 'cloudflare' });
      mockAxiosGet.mockResolvedValue({ status: 502, data: '<html>Bad Gateway</html>' });
      const result = await service.checkAppAvailability(appUrn);
      expect(result.available).toBe(false);
      expect(result.errorCode).toBe('CF_UPSTREAM_ERROR');
      expect(result.httpStatus).toBe(502);
    });

    it('SHOULD return exposure-mode-specific detail for DNS_NOT_FOUND', async () => {
      setupApp({ exposureMode: 'cloudflare' });
      mockAxiosGet.mockRejectedValue(new Error('ENOTFOUND'));
      const cfResult = await service.checkAppAvailability(appUrn);
      expect(cfResult.detail).toContain('Cloudflare');

      setupApp({ exposureMode: 'tailscale' });
      registrationService.getDeviceRegistrationInfo.mockResolvedValue({
        slug: 'myorg',
        hubSubdomain: 'hub-device1-myorg',
      } as any);
      mockAxiosGet.mockRejectedValue(new Error('ENOTFOUND'));
      const tsResult = await service.checkAppAvailability(appUrn);
      expect(tsResult.detail).toContain('Tailscale');
    });
  });

  describe('resolveAppAvailability', () => {
    const appUrn = 'test-store/test-app' as AppUrn;

    function setupForResolve(axiosBehavior: 'ok' | 'dns' | 'proxy502' | 'connrefused' | 'timeout', appOverrides: Record<string, any> = {}) {
      const app = {
        id: 1,
        appName: 'test-app',
        appStoreSlug: 'test-store',
        status: 'running',
        localSubdomain: 'myapp',
        port: 8080,
        exposureMode: 'cloudflare',
        ...appOverrides,
      };
      appsRepository.getAppByUrn.mockResolvedValue(app as any);
      appFilesManager.getInstalledAppInfo.mockResolvedValue({ id: appUrn, url_suffix: '' } as any);
      marketplaceService.getAppUpdateInfo.mockResolvedValue({ latestVersion: 0, latestDockerVersion: '0.0.0' } as any);
      appFilesManager.getUserComposeFile.mockResolvedValue({ content: '' } as any);
      appFilesManager.getUserEnv.mockResolvedValue({ content: '' } as any);
      configService.getConfig.mockReturnValue({
        userSettings: { internalIp: '192.168.1.100', sslPort: 443, domain: 'example.com' },
      } as any);
      registrationService.getDeviceRegistrationInfo.mockResolvedValue({ slug: 'myorg', hubSubdomain: 'hub-device1-myorg' } as any);

      if (axiosBehavior === 'ok') mockAxiosGet.mockResolvedValue({ status: 200, data: 'OK' });
      else if (axiosBehavior === 'dns') mockAxiosGet.mockRejectedValue(new Error('ENOTFOUND'));
      else if (axiosBehavior === 'proxy502') mockAxiosGet.mockRejectedValue(new Error('connect ECONNREFUSED 127.0.0.1:80'));
      else if (axiosBehavior === 'connrefused') mockAxiosGet.mockRejectedValue(new Error('ECONNREFUSED'));
      else if (axiosBehavior === 'timeout') mockAxiosGet.mockRejectedValue(new Error('ETIMEDOUT'));
    }

    it('MUST return success:true when app is already available', async () => {
      setupForResolve('ok');
      const result = await service.resolveAppAvailability(appUrn);
      expect(result.success).toBe(true);
      expect(result.action).toBe('none');
    });

    it('MUST return success:false when error is not resolvable', async () => {
      setupForResolve('timeout');
      const result = await service.resolveAppAvailability(appUrn);
      expect(result.success).toBe(false);
    });

    it('MUST call syncExposurePublic for CF/DNS errors', async () => {
      const mockSync = vi.fn().mockResolvedValue(undefined);
      moduleRef.get.mockImplementation((() => ({ syncExposurePublic: mockSync, restartContainer: vi.fn(), getTunnelToken: () => 'token' })) as any);

      setupForResolve('dns');
      await service.resolveAppAvailability(appUrn);
      expect(mockSync).toHaveBeenCalled();
    }, 30_000);

    it('MUST attempt container restart for PROXY_UPSTREAM_ERROR', async () => {
      const mockRestart = vi.fn().mockResolvedValue(undefined);
      moduleRef.get.mockImplementation((() => ({
        getRoutedContainerNames: vi.fn().mockResolvedValue(['test-app_test-store-web-1']),
        restartContainer: mockRestart,
        assertBindMountsSafe: vi.fn().mockResolvedValue(undefined),
        syncExposurePublic: vi.fn(),
        getTunnelToken: () => 'token',
      })) as any);

      setupForResolve('proxy502');
      const result = await service.resolveAppAvailability(appUrn);
      expect(mockRestart).toHaveBeenCalledWith('test-app_test-store-web-1');
      expect(result.detail).toContain('Restarted container: test-app_test-store-web-1');
    });

    it('MUST NOT restart a container whose bind mounts the sandbox refuses, and says why', async () => {
      const mockRestart = vi.fn().mockResolvedValue(undefined);
      moduleRef.get.mockImplementation((() => ({
        getRoutedContainerNames: vi.fn().mockResolvedValue(['test-app_test-store-web-1']),
        restartContainer: mockRestart,
        assertBindMountsSafe: vi.fn().mockRejectedValue(new Error('"data/db" in its data folder is a symbolic link')),
        syncExposurePublic: vi.fn(),
        getTunnelToken: () => 'token',
      })) as any);

      setupForResolve('proxy502');
      const result = await service.resolveAppAvailability(appUrn);
      expect(mockRestart).not.toHaveBeenCalled();
      expect(result.detail).toContain('symbolic link');
    });

    it('MUST say so instead of restarting a guessed name when the app has no routed container', async () => {
      const mockRestart = vi.fn().mockResolvedValue(undefined);
      moduleRef.get.mockImplementation((() => ({
        getRoutedContainerNames: vi.fn().mockResolvedValue([]),
        restartContainer: mockRestart,
        assertBindMountsSafe: vi.fn().mockResolvedValue(undefined),
        syncExposurePublic: vi.fn(),
        getTunnelToken: () => 'token',
      })) as any);

      setupForResolve('proxy502');
      const result = await service.resolveAppAvailability(appUrn);
      expect(mockRestart).not.toHaveBeenCalled();
      expect(result.detail).toContain('no container found');
      expect(result.success).toBe(false);
    });

    it('MUST go on to the next container when one restart fails', async () => {
      const mockRestart = vi
        .fn()
        .mockRejectedValueOnce(new Error('Failed to restart container test-app_test-store-web-1'))
        .mockResolvedValue(undefined);
      moduleRef.get.mockImplementation((() => ({
        getRoutedContainerNames: vi.fn().mockResolvedValue(['test-app_test-store-web-1', 'test-app_test-store-sidecar-1']),
        restartContainer: mockRestart,
        assertBindMountsSafe: vi.fn().mockResolvedValue(undefined),
        syncExposurePublic: vi.fn(),
        getTunnelToken: () => 'token',
      })) as any);

      setupForResolve('proxy502');
      const result = await service.resolveAppAvailability(appUrn);

      expect(mockRestart).toHaveBeenCalledWith('test-app_test-store-sidecar-1');
      expect(result.success).toBe(true);
      expect(result.detail).toContain('Restarted container: test-app_test-store-sidecar-1');
      expect(result.detail).toContain('Failed to restart container test-app_test-store-web-1');
    });

    it('SHOULD call syncExposurePublic for tailscale + CONNECTION_REFUSED', async () => {
      const mockSync = vi.fn().mockResolvedValue(undefined);
      moduleRef.get.mockImplementation(((token: unknown) => {
        if (token === TailscaleService) {
          return {
            getStatus: vi.fn().mockResolvedValue({
              installed: true,
              connected: true,
              hostname: 'hub-tailscale-1',
              nodeFqdn: 'hub-tailscale-1.example.ts.net',
              tailnet: 'example.ts.net',
              supportsServices: true,
              httpsAvailable: true,
            }),
            getServePermission: vi.fn().mockReturnValue({ denied: false, remedy: null, deniedSince: null }),
            getServeStatus: vi.fn().mockResolvedValue({ entries: [] }),
          };
        }
        if ((token as { name?: string } | undefined)?.name === 'AppLifecycleService') {
          return {
            syncExposurePublic: mockSync,
          };
        }
        return {
          getRoutedContainerNames: vi.fn().mockResolvedValue(['test-app_test-store-web-1']),
          restartContainer: vi.fn().mockResolvedValue(undefined),
        };
      }) as any);

      setupForResolve('connrefused', { exposureMode: 'tailscale' });
      await service.resolveAppAvailability(appUrn);
      expect(mockSync).toHaveBeenCalled();
    });

    describe('tailscale + CONNECTION_REFUSED', () => {
      function wireTailscaleResolve(downContainers: string[], serveEntries: Record<string, unknown>[] = []) {
        const calls: string[] = [];
        const getRoutedContainerNames = vi.fn().mockResolvedValue(downContainers);
        const restartContainer = vi.fn(async (name: string) => {
          calls.push(`restart:${name}`);
        });
        const syncExposurePublic = vi.fn(async () => {
          calls.push('sync');
        });
        moduleRef.get.mockImplementation(((token: unknown) => {
          if (token === TailscaleService) {
            return {
              getStatus: vi.fn().mockResolvedValue({
                installed: true,
                connected: true,
                nodeFqdn: 'hub-tailscale-1.example.ts.net',
                supportsServices: true,
                httpsAvailable: true,
              }),
              getServePermission: vi.fn().mockReturnValue({ denied: false, remedy: null, deniedSince: null }),
              getServeStatus: vi.fn().mockResolvedValue({ entries: serveEntries }),
            };
          }
          if ((token as { name?: string } | undefined)?.name === 'AppLifecycleService') {
            return { syncExposurePublic };
          }
          return { getRoutedContainerNames, restartContainer, assertBindMountsSafe: vi.fn().mockResolvedValue(undefined) };
        }) as any);
        return { calls, getRoutedContainerNames, restartContainer };
      }

      // With no Serve entry for the port, a refusal over the Private VPN means nothing is published, whatever the app is doing.
      it('MUST leave a running app alone and only re-sync', async () => {
        const { getRoutedContainerNames, restartContainer } = wireTailscaleResolve([]);

        setupForResolve('connrefused', { exposureMode: 'tailscale' });
        const result = await service.resolveAppAvailability(appUrn);

        expect(getRoutedContainerNames).toHaveBeenCalledWith(appUrn, { downOnly: true });
        expect(restartContainer).not.toHaveBeenCalled();
        expect(result.detail).toContain('Re-synced Private VPN publishing');
        expect(result.detail).not.toContain('no container found');
      });

      it('MUST restart a stopped container before re-syncing, because the sync skips an app with none running', async () => {
        const { calls } = wireTailscaleResolve(['test-app_test-store-web-1']);

        setupForResolve('connrefused', { exposureMode: 'tailscale' });
        await service.resolveAppAvailability(appUrn);

        expect(calls).toEqual(['restart:test-app_test-store-web-1', 'sync']);
      });

      // tailscaled binds its Serve listeners to the tailscale device, so the Hub is refused at an address every
      // peer reaches. `tailscale serve status` shows what the port forwards to, and the probe asks that. Only an
      // answer changes the verdict, so for any other outcome the repair stays what it was.
      describe('when Serve forwards the port to an app', () => {
        const servedEntry = {
          service: '8080',
          proto: 'https',
          mountPoint: '/',
          dest: 'http://172.22.0.8:8080',
          listenPort: 8080,
          host: 'hub-tailscale-1.example.ts.net',
        };

        it('MUST change nothing for an app that answers behind it, since only the Hub failed to dial the address', async () => {
          const { calls, getRoutedContainerNames } = wireTailscaleResolve([], [servedEntry]);
          vi.mocked(probeAppPort).mockResolvedValue('answered');

          setupForResolve('connrefused', { exposureMode: 'tailscale' });
          const result = await service.resolveAppAvailability(appUrn);

          expect(result).toEqual({ success: true, action: 'none', detail: 'App is already available.' });
          expect(calls).toEqual([]);
          expect(getRoutedContainerNames).not.toHaveBeenCalled();
        });

        it('MUST restart a stopped container and then re-sync when the app behind it does not answer', async () => {
          const { calls, getRoutedContainerNames } = wireTailscaleResolve(['test-app_test-store-web-1'], [servedEntry]);
          vi.mocked(probeAppPort).mockResolvedValue('refused');

          setupForResolve('connrefused', { exposureMode: 'tailscale' });
          const result = await service.resolveAppAvailability(appUrn);

          expect(getRoutedContainerNames).toHaveBeenCalledWith(appUrn, { downOnly: true });
          expect(calls).toEqual(['restart:test-app_test-store-web-1', 'sync']);
          expect(result.success).toBe(true);
        });

        // Restarting it publishes nothing and would cut off an app that is still starting.
        it.each<[string, 'refused' | 'silent']>([
          ['refuses', 'refused'],
          ['takes the connection and never answers', 'silent'],
        ])('MUST leave a running app alone and only re-sync when the target %s', async (_name, answer) => {
          const { calls, restartContainer } = wireTailscaleResolve([], [servedEntry]);
          vi.mocked(probeAppPort).mockResolvedValue(answer);

          setupForResolve('connrefused', { exposureMode: 'tailscale' });
          const result = await service.resolveAppAvailability(appUrn);

          expect(restartContainer).not.toHaveBeenCalled();
          expect(calls).toEqual(['sync']);
          expect(result.detail).toContain('Re-synced Private VPN publishing');
        });
      });
    });
  });

  // #2422: a guest dashboard switch in Settings. A save through the app's Settings dialog rewrites its
  // routing and can restart it; this changes only what the guest list and that dialog read.
  describe('setGuestVisibility', () => {
    it('saves through the one statement that merges the key, and nothing else', async () => {
      appsRepository.setGuestVisibility.mockResolvedValue(true);

      await service.setGuestVisibility('immich:ci-marketplace' as AppUrn, true);

      expect(appsRepository.setGuestVisibility).toHaveBeenCalledWith('immich:ci-marketplace', true);
      expect(appsRepository.updateAppById).not.toHaveBeenCalled();
    });

    it('says the app is not found when it is not installed', async () => {
      appsRepository.setGuestVisibility.mockResolvedValue(false);

      await expect(service.setGuestVisibility('nope:ci-marketplace' as AppUrn, false)).rejects.toThrow('APP_ERROR_APP_NOT_FOUND');
    });
  });

  // The page may have loaded before the regular sync brought a newer release; the skip is for the one it showed.
  it('skips the release the page showed, not a newer one the catalog has since', async () => {
    appsRepository.getAppByUrn.mockResolvedValue({ id: 3, appName: 'uptime-kuma', appStoreSlug: 'ci-marketplace' } as any);
    marketplaceService.getAppUpdateInfo.mockResolvedValue({ latestVersion: 6, latestDockerVersion: '2026.12.3' } as any);

    await service.ignoreAppVersion('uptime-kuma:ci-marketplace' as AppUrn, { latestVersion: 5, latestDockerVersion: '2026.11.26' });

    expect(appsRepository.updateAppById).toHaveBeenCalledWith(3, { ignoredVersion: 5, ignoredDockerVersion: '2026.11.26' });
    expect(marketplaceService.getAppUpdateInfo).not.toHaveBeenCalled();
  });

  it('skips a release whose catalog entry has no image version by its counter alone', async () => {
    appsRepository.getAppByUrn.mockResolvedValue({ id: 3, appName: 'uptime-kuma', appStoreSlug: 'ci-marketplace' } as any);
    marketplaceService.getAppUpdateInfo.mockResolvedValue({ latestVersion: 5 } as any);

    await service.ignoreAppVersion('uptime-kuma:ci-marketplace' as AppUrn);

    expect(appsRepository.updateAppById).toHaveBeenCalledWith(3, { ignoredVersion: 5, ignoredDockerVersion: null });
  });

  // CI-Hub#2376: an ignore left the update in Home's "Update all" for the cached count's minute, and
  // another tab, or an ignore through the MCP tool, never heard of it. A skip records the image version
  // beside the counter: a release that raised both stayed an update.
  describe.each([
    { method: 'ignoreAppVersion', saved: { ignoredVersion: 5, ignoredDockerVersion: '2026.11.26' } },
    { method: 'unignoreAppVersion', saved: { ignoredVersion: null, ignoredDockerVersion: null } },
  ] as const)('$method', ({ method, saved }) => {
    const appUrn = 'uptime-kuma:ci-marketplace' as AppUrn;
    let sseService: MockProxy<SSEService>;
    let readService: AppsReadService;

    beforeEach(() => {
      sseService = mock<SSEService>();
      const others = moduleRef.get.getMockImplementation();
      moduleRef.get.mockImplementation(((token: unknown, options: unknown) =>
        token === SSEService ? sseService : others?.(token as never, options as never)) as never);
      readService = (service as unknown as { appsReadService: AppsReadService }).appsReadService;
      appsRepository.getAppByUrn.mockResolvedValue({ id: 3, appName: 'uptime-kuma', appStoreSlug: 'ci-marketplace' } as any);
      marketplaceService.getAppUpdateInfo.mockResolvedValue({ latestVersion: 5, latestDockerVersion: '2026.11.26' } as any);
    });

    it('saves the ignored version, drops the cached update count and tells every page', async () => {
      const count = vi.spyOn(readService, 'countUpdatesAvailable').mockResolvedValueOnce(1).mockResolvedValueOnce(0);
      await service.getUpdatesAvailableCached();

      await service[method](appUrn);

      expect(appsRepository.updateAppById).toHaveBeenCalledWith(3, saved);
      await expect(service.getUpdatesAvailableCached()).resolves.toBe(0);
      expect(count).toHaveBeenCalledTimes(2);
      expect(sseService.emit).toHaveBeenCalledWith('app', { event: 'ignored_version_changed', appUrn });
    });

    it('announces nothing for an app that is not installed', async () => {
      appsRepository.getAppByUrn.mockResolvedValue(undefined as any);

      await expect(service[method](appUrn)).rejects.toThrow('APP_ERROR_APP_NOT_FOUND');

      expect(sseService.emit).not.toHaveBeenCalled();
    });

    it('still succeeds when the event cannot be sent, since the change is saved', async () => {
      sseService.emit.mockImplementation(() => {
        throw new Error('no topic');
      });

      await expect(service[method](appUrn)).resolves.toBeUndefined();
      expect(appsRepository.updateAppById).toHaveBeenCalledWith(3, saved);
    });
  });
});
