import { Test, TestingModule } from '@nestjs/testing';
import { PortExposeService } from '../port-expose.service';
import { FilesystemService } from '@/core/filesystem/filesystem.service';
import { ConfigurationService } from '@/core/config/configuration.service';
import { AppsRepository } from '@/modules/apps/apps.repository';
import { AppFilesManager } from '@/modules/apps/app-files-manager';
import { TraefikConfigService } from '@/modules/docker/traefik-config.service';
import { ExposureSyncService } from '@/modules/app-lifecycle/exposure-sync.service';
import { PortalClientService } from '@/core/portal/portal-client.service';
import { DeviceRegistrationRepository } from '@/modules/registration/device-registration.repository';
import { CloudflareClientService } from '@/modules/cloudflare/cloudflare-client.service';
import { LoggerService } from '@/core/logger/logger.service';
import { PORT_EXPOSE_KIND } from '@ci-hub/common/schemas';
import { mock, MockProxy } from 'vitest-mock-extended';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { TranslatableError } from '@/common/error/translatable-error';

vi.mock('../port-expose-reachability', () => ({
  assertHubCanReachPort: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('@/modules/app-lifecycle/registration-recovery-state', () => ({
  hasPairingAppCheck: vi.fn().mockResolvedValue(false),
  hasRestoreIntent: vi.fn().mockResolvedValue(false),
  readRehydrationState: vi.fn().mockResolvedValue(null),
}));

import { assertHubCanReachPort } from '../port-expose-reachability';
import { hasPairingAppCheck, hasRestoreIntent, readRehydrationState } from '@/modules/app-lifecycle/registration-recovery-state';

describe('PortExposeService', () => {
  let service: PortExposeService;
  let filesystem: MockProxy<FilesystemService>;
  let configService: MockProxy<ConfigurationService>;
  let appsRepository: MockProxy<AppsRepository>;
  let appFilesManager: MockProxy<AppFilesManager>;
  let traefikConfigService: MockProxy<TraefikConfigService>;
  let exposureSyncService: MockProxy<ExposureSyncService>;
  let portalClient: MockProxy<PortalClientService>;
  let deviceRegistrationRepository: MockProxy<DeviceRegistrationRepository>;
  let cloudflareClient: MockProxy<CloudflareClientService>;
  let logger: MockProxy<LoggerService>;

  beforeEach(async () => {
    filesystem = mock<FilesystemService>();
    configService = mock<ConfigurationService>();
    appsRepository = mock<AppsRepository>();
    appFilesManager = mock<AppFilesManager>();
    traefikConfigService = mock<TraefikConfigService>();
    exposureSyncService = mock<ExposureSyncService>();
    portalClient = mock<PortalClientService>();
    deviceRegistrationRepository = mock<DeviceRegistrationRepository>();
    cloudflareClient = mock<CloudflareClientService>();
    logger = mock<LoggerService>();

    configService.get.mockImplementation((key) => {
      if (key === 'directories') return { dataDir: '/data', appDataDir: '/app-data' } as any;
      if (key === 'demoMode') return false;
      return null;
    });
    configService.getConfig.mockReturnValue({
      userSettings: { localDomain: 'local.test' },
      localDomain: 'local.test',
    } as any);

    filesystem.createDirectory.mockResolvedValue(true);
    filesystem.createDirectories.mockResolvedValue(true);
    filesystem.writeJsonFile.mockResolvedValue(true);
    filesystem.writeTextFile.mockResolvedValue(true);
    appsRepository.getAppByUrn.mockResolvedValue(null as any);
    appsRepository.getAppsByPort.mockResolvedValue([]);
    appsRepository.getAppsByLocalSubdomain.mockResolvedValue([]);
    appsRepository.getApps.mockResolvedValue([]);
    deviceRegistrationRepository.getFirstDeviceRegistration.mockResolvedValue(null as any);
    traefikConfigService.syncPortExposeRoutes.mockResolvedValue(undefined);
    exposureSyncService.syncExposurePublic.mockResolvedValue(undefined);

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        PortExposeService,
        { provide: FilesystemService, useValue: filesystem },
        { provide: ConfigurationService, useValue: configService },
        { provide: AppsRepository, useValue: appsRepository },
        { provide: AppFilesManager, useValue: appFilesManager },
        { provide: TraefikConfigService, useValue: traefikConfigService },
        { provide: ExposureSyncService, useValue: exposureSyncService },
        { provide: PortalClientService, useValue: portalClient },
        { provide: DeviceRegistrationRepository, useValue: deviceRegistrationRepository },
        { provide: CloudflareClientService, useValue: cloudflareClient },
        { provide: LoggerService, useValue: logger },
      ],
    }).compile();

    service = module.get<PortExposeService>(PortExposeService);
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  describe('syncPortExposeRoutes', () => {
    it('puts the Hub login on each route unless the app has it switched off', async () => {
      appsRepository.getApps.mockResolvedValue([
        { appName: 'on', appStoreSlug: '_user', status: 'running', exposureMode: 'local', localSubdomain: 'on', enableAuth: true, port: 8080 },
        { appName: 'off', appStoreSlug: '_user', status: 'running', exposureMode: 'local', localSubdomain: 'off', enableAuth: false, port: 8081 },
      ] as any);
      appFilesManager.getInstalledAppInfo.mockImplementation(
        async (urn) => ({ kind: PORT_EXPOSE_KIND, port: urn.startsWith('on') ? 8080 : 8081 }) as any,
      );

      await service.syncPortExposeRoutes();

      expect(traefikConfigService.syncPortExposeRoutes).toHaveBeenCalledWith([
        expect.objectContaining({ appUrn: 'on:_user', requireLogin: true }),
        expect.objectContaining({ appUrn: 'off:_user', requireLogin: false }),
      ]);
    });
  });

  describe('createPortExposeApp', () => {
    it('creates a local port-expose workload with kind in persisted config', async () => {
      const result = await service.createPortExposeApp({
        name: 'my-workload',
        port: 8080,
        exposureMode: 'local',
      });

      expect(result.appUrn).toBe('my-workload:_user');
      expect(filesystem.createDirectories).toHaveBeenCalledWith(['/data/apps/_user/my-workload', '/app-data/_user/my-workload']);
      expect(appsRepository.createApp).toHaveBeenCalledWith(
        expect.objectContaining({
          config: expect.objectContaining({
            kind: PORT_EXPOSE_KIND,
            port: 8080,
            exposureMode: 'local',
          }),
          // It once wrote `false`: the route had no Hub login.
          enableAuth: true,
        }),
      );
      expect(traefikConfigService.syncPortExposeRoutes).toHaveBeenCalled();
    });

    it('creates it with the Hub login switched off when the operator asks', async () => {
      await service.createPortExposeApp({ name: 'hook', port: 8080, exposureMode: 'local', enableAuth: false });

      expect(appsRepository.createApp).toHaveBeenCalledWith(expect.objectContaining({ enableAuth: false }));
    });

    it('derives a URL-safe slug from a free-form display name', async () => {
      const result = await service.createPortExposeApp({
        name: 'Adguard Home Sync',
        port: 8080,
        exposureMode: 'local',
      });

      expect(result.appUrn).toBe('adguard-home-sync:_user');
      expect(result.appName).toBe('adguard-home-sync');
      expect(appsRepository.createApp).toHaveBeenCalledWith(expect.objectContaining({ appName: 'adguard-home-sync' }));
    });

    it('throws when the display name has no slug-able characters', async () => {
      await expect(
        service.createPortExposeApp({
          name: '///',
          port: 8080,
          exposureMode: 'local',
        }),
      ).rejects.toMatchObject({ message: 'CUSTOM_APP_NAME_NO_SLUG' });
    });

    it('throws when the derived slug is reserved', async () => {
      await expect(
        service.createPortExposeApp({
          name: 'Create',
          port: 8080,
          exposureMode: 'local',
        }),
      ).rejects.toMatchObject({ message: 'CUSTOM_APP_NAME_RESERVED' });
    });

    /*
     * Companion Portal files the port under `hub`, which is the Hub's own entry there. Taking it
     * cleared the Hub's route, so its public address answered 404 (CI-Portal#1091).
     */
    it.each(['local', 'tailscale'] as const)('refuses a port named Hub on %s before anything is written or sent', async (exposureMode) => {
      deviceRegistrationRepository.getFirstDeviceRegistration.mockResolvedValue({ id: 'org-1' } as any);

      const refusal = service.createPortExposeApp({ name: 'Hub', port: 8080, exposureMode });

      await expect(refusal).rejects.toBeInstanceOf(TranslatableError);
      await expect(refusal).rejects.toMatchObject({
        message: 'APP_SUBDOMAIN_RESERVED_FOR_HUB',
        response: expect.objectContaining({ intlParams: { subdomain: 'hub' } }),
      });
      expect(filesystem.createDirectories).not.toHaveBeenCalled();
      expect(appsRepository.createApp).not.toHaveBeenCalled();
      expect(portalClient.postDeviceApplicationsRegistry).not.toHaveBeenCalled();
    });

    it('refuses the subdomain hub on Public Web, whatever the name', async () => {
      await expect(
        service.createPortExposeApp({ name: 'Grafana', port: 8080, exposureMode: 'cloudflare', localSubdomain: 'HUB' }),
      ).rejects.toMatchObject({ message: 'APP_SUBDOMAIN_RESERVED_FOR_HUB' });
      expect(appsRepository.createApp).not.toHaveBeenCalled();
    });

    // The DTO lets "-" through. It sanitizes to nothing, so the row and the registry fall back to the name.
    it('refuses a port named Hub whose subdomain sanitizes to nothing', async () => {
      await expect(service.createPortExposeApp({ name: 'Hub', port: 8080, exposureMode: 'local', localSubdomain: '-' })).rejects.toMatchObject({
        message: 'APP_SUBDOMAIN_RESERVED_FOR_HUB',
      });
      expect(appsRepository.createApp).not.toHaveBeenCalled();
    });

    it.each(['local', 'tailscale'] as const)('refuses a port named hub-… on %s, whose address it would be', async (exposureMode) => {
      await expect(service.createPortExposeApp({ name: 'Hub Admin', port: 8080, exposureMode })).rejects.toMatchObject({
        message: 'APP_INSTALL_FORM_ERROR_LOCAL_SUBDOMAIN_HUB',
      });
      expect(appsRepository.createApp).not.toHaveBeenCalled();
    });

    it('refuses a hub-… subdomain on Public Web', async () => {
      await expect(
        service.createPortExposeApp({ name: 'Grafana', port: 8080, exposureMode: 'cloudflare', localSubdomain: 'hub-grafana' }),
      ).rejects.toMatchObject({ message: 'APP_INSTALL_FORM_ERROR_LOCAL_SUBDOMAIN_HUB' });
    });

    it('lets a port called Hub on Public Web take another subdomain', async () => {
      await service.createPortExposeApp({ name: 'Hub', port: 8080, exposureMode: 'cloudflare', localSubdomain: 'my-hub' });

      expect(appsRepository.createApp).toHaveBeenCalledWith(expect.objectContaining({ appName: 'hub', localSubdomain: 'my-hub' }));
    });

    it('throws when cloudflare mode is missing a subdomain', async () => {
      await expect(
        service.createPortExposeApp({
          name: 'my-workload',
          port: 8080,
          exposureMode: 'cloudflare',
        }),
      ).rejects.toMatchObject({ message: 'PORT_EXPOSE_SUBDOMAIN_REQUIRED' });
    });

    it('throws when app name already exists', async () => {
      appsRepository.getAppByUrn.mockResolvedValue({ id: 1 } as any);

      await expect(
        service.createPortExposeApp({
          name: 'my-workload',
          port: 8080,
          exposureMode: 'local',
        }),
      ).rejects.toMatchObject({ message: 'CUSTOM_APP_ERROR_DUPLICATE_NAME' });
    });

    // `my-workload` here is `my-workload-_user`, the id of app `my` from a store `workload-_user`.
    it('refuses a name whose app id an installed app already has, before anything is written', async () => {
      appsRepository.getApps.mockResolvedValue([{ appName: 'my', appStoreSlug: 'workload-_user' }] as any);

      await expect(service.createPortExposeApp({ name: 'my-workload', port: 8080, exposureMode: 'local' })).rejects.toMatchObject({
        message: 'APP_ERROR_APP_ID_IN_USE',
      });
      expect(filesystem.createDirectories).not.toHaveBeenCalled();
      expect(appsRepository.createApp).not.toHaveBeenCalled();
    });

    it('does not publish a port the Hub cannot open', async () => {
      vi.mocked(assertHubCanReachPort).mockRejectedValueOnce(
        new TranslatableError('PORT_EXPOSE_PORT_UNREACHABLE', { port: '18765', host: 'host.docker.internal' }, 400),
      );

      await expect(
        service.createPortExposeApp({
          name: 'QA Probe',
          port: 18765,
          exposureMode: 'local',
        }),
      ).rejects.toMatchObject({ message: 'PORT_EXPOSE_PORT_UNREACHABLE' });

      expect(appsRepository.createApp).not.toHaveBeenCalled();
      expect(traefikConfigService.syncPortExposeRoutes).not.toHaveBeenCalled();
    });
  });

  describe('updatePortExposeApp', () => {
    const existingApp = {
      id: 7,
      appName: 'my-workload',
      appStoreSlug: '_user',
      exposureMode: 'local',
      port: 8080,
      localSubdomain: 'my-workload',
      config: { kind: PORT_EXPOSE_KIND, port: 8080, exposureMode: 'local' },
    };

    beforeEach(() => {
      appsRepository.getAppByUrn.mockResolvedValue(existingApp as any);
      appFilesManager.getInstalledAppInfo.mockResolvedValue({ kind: PORT_EXPOSE_KIND, port: 8080, upstreamPort: 8080 } as any);
      filesystem.readJsonFile.mockResolvedValue({ kind: PORT_EXPOSE_KIND, port: 8080, upstreamPort: 8080 } as any);
      appsRepository.updateAppById.mockResolvedValue(existingApp as any);
    });

    it('updates port and exposure settings for an existing workload', async () => {
      await service.updatePortExposeApp('my-workload:_user', {
        port: 9090,
        exposureMode: 'local',
      });

      expect(filesystem.writeJsonFile).toHaveBeenCalledWith(
        expect.stringContaining('config.json'),
        expect.objectContaining({ port: 9090, upstreamPort: 9090 }),
      );
      expect(appsRepository.updateAppById).toHaveBeenCalledWith(
        7,
        expect.objectContaining({
          port: 9090,
          exposureMode: 'local',
          status: 'running',
        }),
      );
      expect(traefikConfigService.syncPortExposeRoutes).toHaveBeenCalled();
      expect(exposureSyncService.syncExposurePublic).toHaveBeenCalled();
    });

    it.each([
      ['purges', { exposureMode: 'cloudflare', enableAuth: false }, { exposureMode: 'cloudflare', enableAuth: true }, true],
      ['purges nothing', { exposureMode: 'cloudflare', enableAuth: true }, { exposureMode: 'cloudflare', enableAuth: true }, false],
      ['purges nothing', { exposureMode: 'local', enableAuth: false }, { exposureMode: 'cloudflare', enableAuth: true }, false],
    ] as const)("%s Cloudflare's copies when the save goes from %o to %o", async (_label, before, after, purged) => {
      appsRepository.getAppByUrn.mockResolvedValue({ ...existingApp, ...before } as any);
      appsRepository.getAppsByLocalSubdomain.mockResolvedValue([]);

      await service.updatePortExposeApp('my-workload:_user', { port: 8080, localSubdomain: 'my-workload', ...after });

      if (purged) {
        expect(exposureSyncService.purgeEdgeCache).toHaveBeenCalledWith('my-workload:_user');
      } else {
        expect(exposureSyncService.purgeEdgeCache).not.toHaveBeenCalled();
      }
    });

    it('keeps the Hub login as it is when the update leaves it out', async () => {
      await service.updatePortExposeApp('my-workload:_user', { port: 9090, exposureMode: 'local' });

      expect(appsRepository.updateAppById.mock.calls.at(-1)?.[1]).not.toHaveProperty('enableAuth');
    });

    it('switches the Hub login off for a webhook that others call without signing in', async () => {
      await service.updatePortExposeApp('my-workload:_user', { port: 9090, exposureMode: 'local', enableAuth: false });

      expect(appsRepository.updateAppById).toHaveBeenCalledWith(7, expect.objectContaining({ enableAuth: false }));
    });

    it('throws when cloudflare mode is missing a subdomain', async () => {
      await expect(
        service.updatePortExposeApp('my-workload:_user', {
          port: 8080,
          exposureMode: 'cloudflare',
        }),
      ).rejects.toMatchObject({ message: 'PORT_EXPOSE_SUBDOMAIN_REQUIRED' });
    });

    it('says how to fix a port already named Hub, whose settings have no subdomain to change', async () => {
      appsRepository.getAppByUrn.mockResolvedValue({ ...existingApp, appName: 'hub', localSubdomain: 'hub' } as any);

      await expect(service.updatePortExposeApp('hub:_user', { port: 8081, exposureMode: 'local' })).rejects.toMatchObject({
        message: 'PORT_EXPOSE_NAME_RESERVED_FOR_HUB',
      });
      expect(appsRepository.updateAppById).not.toHaveBeenCalled();
    });

    it('says how to fix a port named Hub when the subdomain sent sanitizes to nothing', async () => {
      appsRepository.getAppByUrn.mockResolvedValue({ ...existingApp, appName: 'hub', localSubdomain: 'hub' } as any);

      await expect(service.updatePortExposeApp('hub:_user', { port: 8081, exposureMode: 'local', localSubdomain: '-' })).rejects.toMatchObject({
        message: 'PORT_EXPOSE_NAME_RESERVED_FOR_HUB',
      });
      expect(appsRepository.updateAppById).not.toHaveBeenCalled();
    });

    it('refuses to move a port onto a hub-… subdomain, changing nothing', async () => {
      await expect(
        service.updatePortExposeApp('my-workload:_user', { port: 8080, exposureMode: 'cloudflare', localSubdomain: 'hub-x' }),
      ).rejects.toMatchObject({ message: 'APP_INSTALL_FORM_ERROR_LOCAL_SUBDOMAIN_HUB' });
      expect(appsRepository.updateAppById).not.toHaveBeenCalled();
    });

    it("refuses to move a port onto the Hub's own subdomain, changing nothing", async () => {
      await expect(
        service.updatePortExposeApp('my-workload:_user', { port: 8080, exposureMode: 'tailscale', localSubdomain: 'hub' }),
      ).rejects.toMatchObject({ message: 'APP_SUBDOMAIN_RESERVED_FOR_HUB' });
      expect(appsRepository.updateAppById).not.toHaveBeenCalled();
      expect(portalClient.postDeviceApplicationsRegistry).not.toHaveBeenCalled();
    });

    it('throws when another app already uses the port', async () => {
      appsRepository.getAppsByPort.mockResolvedValue([{ appName: 'other-app' }] as any);

      await expect(
        service.updatePortExposeApp('my-workload:_user', {
          port: 9090,
          exposureMode: 'local',
        }),
      ).rejects.toMatchObject({ message: 'APP_ERROR_PORT_ALREADY_IN_USE' });
    });

    /*
     * Switching to Public Web under the same subdomain: the tunnel sync claims the very row the registry
     * pinned, so a registry `remove` sent after it released the row and the record the sync had just
     * made (#2144). The old entry has to go first.
     */
    it('removes the This Machine Only entry before the public sync claims its name', async () => {
      deviceRegistrationRepository.getFirstDeviceRegistration.mockResolvedValue({ id: 'org-1' } as any);

      await service.updatePortExposeApp('my-workload:_user', {
        port: 8080,
        exposureMode: 'cloudflare',
        localSubdomain: 'my-workload',
        publicDomain: 'example.com',
      });

      expect(portalClient.postDeviceApplicationsRegistry).toHaveBeenCalledTimes(1);
      expect(portalClient.postDeviceApplicationsRegistry).toHaveBeenCalledWith({
        organizationId: 'org-1',
        apps: [{ name: 'my-workload', slug: 'my-workload', port: 8080, publicDomain: undefined, remove: true }],
      });
      expect(portalClient.postDeviceApplicationsRegistry.mock.invocationCallOrder[0]).toBeLessThan(
        exposureSyncService.syncExposurePublic.mock.invocationCallOrder[0] ?? 0,
      );
    });

    // Built from the updated row, the `remove` named the new subdomain and the old entry stayed (#2144).
    it('removes the old entry under its old subdomain when the switch picks a new one', async () => {
      deviceRegistrationRepository.getFirstDeviceRegistration.mockResolvedValue({ id: 'org-1' } as any);
      const updatedApp = { ...existingApp, exposureMode: 'cloudflare', localSubdomain: 'my-workload-web', publicDomain: 'example.com' };
      appsRepository.getAppByUrn.mockResolvedValueOnce(existingApp as any).mockResolvedValue(updatedApp as any);

      await service.updatePortExposeApp('my-workload:_user', {
        port: 8080,
        exposureMode: 'cloudflare',
        localSubdomain: 'my-workload-web',
        publicDomain: 'example.com',
      });

      const posted = portalClient.postDeviceApplicationsRegistry.mock.calls.map(([payload]) => payload.apps[0]);
      expect(posted).toEqual([expect.objectContaining({ slug: 'my-workload', remove: true })]);
    });

    // The registry removes by slug, so a public app on the old subdomain would lose its address with it.
    it('leaves the old entry alone when a public app here still serves on its subdomain', async () => {
      deviceRegistrationRepository.getFirstDeviceRegistration.mockResolvedValue({ id: 'org-1' } as any);
      appsRepository.getAppByUrn.mockResolvedValueOnce(existingApp as any).mockResolvedValue({ ...existingApp, localSubdomain: 'renamed' } as any);
      appsRepository.getAppsByLocalSubdomain.mockResolvedValue([{ appName: 'public-app' }] as any);

      await service.updatePortExposeApp('my-workload:_user', { port: 8080, exposureMode: 'local', localSubdomain: 'renamed' });

      expect(appsRepository.getAppsByLocalSubdomain).toHaveBeenCalledWith('my-workload', 7);
      const posted = portalClient.postDeviceApplicationsRegistry.mock.calls.map(([payload]) => payload.apps[0]);
      expect(posted).toEqual([expect.objectContaining({ slug: 'renamed', exposureMode: 'local' })]);
    });

    // A subdomain that sanitizes to nothing is stored empty and registered under the app's name.
    it('removes nothing when the subdomain sanitizes to nothing and the entry keeps the app name', async () => {
      deviceRegistrationRepository.getFirstDeviceRegistration.mockResolvedValue({ id: 'org-1' } as any);
      const unnamedApp = { ...existingApp, localSubdomain: '' };
      appsRepository.getAppByUrn.mockResolvedValue(unnamedApp as any);

      await service.updatePortExposeApp('my-workload:_user', { port: 8080, exposureMode: 'local', localSubdomain: '---' });

      expect(portalClient.postDeviceApplicationsRegistry).toHaveBeenCalledTimes(1);
      expect(portalClient.postDeviceApplicationsRegistry).toHaveBeenCalledWith(
        expect.objectContaining({ apps: [expect.objectContaining({ slug: 'my-workload', exposureMode: 'local' })] }),
      );
    });

    it('updates the entry in place when a This Machine Only port moves to the Private VPN', async () => {
      deviceRegistrationRepository.getFirstDeviceRegistration.mockResolvedValue({ id: 'org-1' } as any);
      appsRepository.getAppByUrn.mockResolvedValueOnce(existingApp as any).mockResolvedValue({ ...existingApp, exposureMode: 'tailscale' } as any);

      await service.updatePortExposeApp('my-workload:_user', { port: 8080, exposureMode: 'tailscale' });

      expect(portalClient.postDeviceApplicationsRegistry).toHaveBeenCalledTimes(1);
      expect(portalClient.postDeviceApplicationsRegistry).toHaveBeenCalledWith({
        organizationId: 'org-1',
        apps: [{ name: 'my-workload', slug: 'my-workload', port: 8080, publicDomain: undefined, kind: PORT_EXPOSE_KIND, exposureMode: 'tailscale' }],
      });
    });

    it('moves the entry when a This Machine Only port changes subdomain', async () => {
      deviceRegistrationRepository.getFirstDeviceRegistration.mockResolvedValue({ id: 'org-1' } as any);
      appsRepository.getAppByUrn.mockResolvedValueOnce(existingApp as any).mockResolvedValue({ ...existingApp, localSubdomain: 'renamed' } as any);

      await service.updatePortExposeApp('my-workload:_user', { port: 8080, exposureMode: 'local', localSubdomain: 'renamed' });

      const posted = portalClient.postDeviceApplicationsRegistry.mock.calls.map(([payload]) => payload.apps[0]);
      expect(posted).toEqual([
        expect.objectContaining({ slug: 'my-workload', remove: true }),
        expect.objectContaining({ slug: 'renamed', exposureMode: 'local' }),
      ]);
    });

    // Public to This Machine Only: the sync releases the public row, then the registry pins the new one.
    it('registers a public port that moves to This Machine Only after the sync, removing nothing', async () => {
      deviceRegistrationRepository.getFirstDeviceRegistration.mockResolvedValue({ id: 'org-1' } as any);
      const publicApp = { ...existingApp, exposureMode: 'cloudflare', localSubdomain: 'my-workload', publicDomain: 'example.com' };
      appsRepository.getAppByUrn.mockResolvedValueOnce(publicApp as any).mockResolvedValue(existingApp as any);

      await service.updatePortExposeApp('my-workload:_user', { port: 8080, exposureMode: 'local' });

      expect(portalClient.postDeviceApplicationsRegistry).toHaveBeenCalledTimes(1);
      expect(portalClient.postDeviceApplicationsRegistry).toHaveBeenCalledWith(
        expect.objectContaining({ apps: [expect.not.objectContaining({ remove: true })] }),
      );
      expect(exposureSyncService.syncExposurePublic.mock.invocationCallOrder[0]).toBeLessThan(
        portalClient.postDeviceApplicationsRegistry.mock.invocationCallOrder[0] ?? 0,
      );
    });
  });

  describe('beforePortExposeUninstall', () => {
    it('syncs portal registry removal for local workloads identified by config kind', async () => {
      appsRepository.getAppByUrn.mockResolvedValue({
        id: 1,
        exposureMode: 'local',
        config: { kind: PORT_EXPOSE_KIND },
      } as any);
      appFilesManager.getInstalledAppInfo.mockResolvedValue(null as any);
      deviceRegistrationRepository.getFirstDeviceRegistration.mockResolvedValue({ id: 'org-1' } as any);

      await service.beforePortExposeUninstall('my-workload:_user');

      expect(portalClient.postDeviceApplicationsRegistry).toHaveBeenCalledWith(
        expect.objectContaining({
          organizationId: 'org-1',
          apps: [expect.objectContaining({ remove: true })],
        }),
      );
    });
  });

  /*
   * A port exposed This Machine Only or on the Private VPN reaches Companion Portal only through the
   * registry, so that is where its kind and mode go for a reinstalled Hub to put it back (#2131).
   */
  describe('registry entries for exposed ports', () => {
    const portExposeRow = (appName: string, exposureMode: string, port: number | null = 8091, extra: Record<string, unknown> = {}) =>
      ({
        appName,
        appStoreSlug: '_user',
        localSubdomain: appName,
        exposureMode,
        port,
        publicDomain: null,
        config: { kind: PORT_EXPOSE_KIND },
        ...extra,
      }) as any;

    beforeEach(() => {
      deviceRegistrationRepository.getFirstDeviceRegistration.mockResolvedValue({ id: 'org-1' } as any);
    });

    it('says so when the Portal did not keep a port just exposed This Machine Only', async () => {
      appsRepository.getAppByUrn.mockResolvedValueOnce(null as any).mockResolvedValue(portExposeRow('old-test', 'local', 8092));
      portalClient.postDeviceApplicationsRegistry.mockResolvedValue({
        success: true,
        refused: [{ app: 'old-test', slug: 'old-test', reason: 'subdomain_quota_exceeded' }],
      });

      await service.createPortExposeApp({ name: 'old-test', port: 8092, exposureMode: 'local' });

      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('did not keep exposed port old-test (subdomain_quota_exceeded)'));
    });

    it('sends the kind and mode when a This Machine Only port is exposed', async () => {
      appsRepository.getAppByUrn.mockResolvedValueOnce(null as any).mockResolvedValue(portExposeRow('notes', 'local'));

      await service.createPortExposeApp({ name: 'notes', port: 8091, exposureMode: 'local' });

      expect(portalClient.postDeviceApplicationsRegistry).toHaveBeenCalledWith({
        organizationId: 'org-1',
        apps: [{ name: 'notes', slug: 'notes', port: 8091, publicDomain: undefined, kind: PORT_EXPOSE_KIND, exposureMode: 'local' }],
      });
    });

    it('names the row and nothing more when it removes one', async () => {
      appsRepository.getAppByUrn.mockResolvedValue(portExposeRow('notes', 'tailscale'));
      appFilesManager.getInstalledAppInfo.mockResolvedValue(null as any);

      await service.beforePortExposeUninstall('notes:_user');

      expect(portalClient.postDeviceApplicationsRegistry).toHaveBeenCalledWith({
        organizationId: 'org-1',
        apps: [{ name: 'notes', slug: 'notes', port: 8091, publicDomain: undefined, remove: true }],
      });
    });

    it('sends every This Machine Only and Private VPN port at once and nothing else', async () => {
      appsRepository.getApps.mockResolvedValue([
        portExposeRow('notes', 'tailscale'),
        portExposeRow('dev', 'local', 8092),
        portExposeRow('game', 'cloudflare', 3080),
        portExposeRow('broken', 'local', null),
        // Its entry was removed when the uninstall began. Sent again, it would stay pinned once the app is gone.
        portExposeRow('gone', 'local', 8093, { status: 'uninstalling' }),
        { ...portExposeRow('wordpress', 'local', 8080), appStoreSlug: 'ci-marketplace', config: {} },
      ]);

      await service.syncAllPortalRegistryEntries();

      expect(portalClient.postDeviceApplicationsRegistry).toHaveBeenCalledTimes(1);
      expect(portalClient.postDeviceApplicationsRegistry).toHaveBeenCalledWith({
        organizationId: 'org-1',
        apps: [
          { name: 'notes', slug: 'notes', port: 8091, publicDomain: undefined, kind: PORT_EXPOSE_KIND, exposureMode: 'tailscale' },
          { name: 'dev', slug: 'dev', port: 8092, publicDomain: undefined, kind: PORT_EXPOSE_KIND, exposureMode: 'local' },
        ],
      });
    });

    // A save through the generic config route rewrites the stored form without `kind`.
    it('finds an exposed port by its config.json when its stored form lost the kind', async () => {
      appsRepository.getApps.mockResolvedValue([{ ...portExposeRow('notes', 'tailscale'), config: {} }]);
      appFilesManager.getInstalledAppInfo.mockResolvedValue({ kind: PORT_EXPOSE_KIND } as any);

      await service.syncAllPortalRegistryEntries();

      expect(appFilesManager.getInstalledAppInfo).toHaveBeenCalledWith('notes:_user');
      expect(portalClient.postDeviceApplicationsRegistry).toHaveBeenCalledWith(
        expect.objectContaining({ apps: [expect.objectContaining({ name: 'notes', kind: PORT_EXPOSE_KIND, exposureMode: 'tailscale' })] }),
      );
    });

    // The Portal answers 200 for an entry over the organization's public address allowance and keeps
    // nothing. A reinstall then had no record of the port. Nothing on the Hub said why (#2553).
    it('names each port the Portal answered for but did not keep', async () => {
      appsRepository.getApps.mockResolvedValue([portExposeRow('notes', 'tailscale'), portExposeRow('dev', 'local', 8092)]);
      portalClient.postDeviceApplicationsRegistry.mockResolvedValue({
        success: true,
        refused: [{ app: 'dev', slug: 'dev', reason: 'subdomain_quota_exceeded', message: 'Your plan includes 3 public subdomains' }],
      });

      await service.syncAllPortalRegistryEntries();

      expect(logger.warn).toHaveBeenCalledTimes(1);
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining('did not keep exposed port dev (subdomain_quota_exceeded): Your plan includes 3'),
      );
    });

    it('skips a malformed refusal and names a port by its slug when the name is empty', async () => {
      appsRepository.getApps.mockResolvedValue([portExposeRow('dev', 'local', 8092)]);
      portalClient.postDeviceApplicationsRegistry.mockResolvedValue({
        success: true,
        refused: [null, 'dev', { app: '', slug: 'dev', reason: 'subdomain_quota_exceeded', message: 'Remove an app to publish another.' }] as any,
      });

      await expect(service.syncAllPortalRegistryEntries()).resolves.toBeUndefined();

      expect(logger.warn).toHaveBeenCalledTimes(1);
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining('did not keep exposed port dev (subdomain_quota_exceeded): Remove an app to publish another. It is not'),
      );
    });

    it('says nothing when the Portal kept every entry', async () => {
      appsRepository.getApps.mockResolvedValue([portExposeRow('dev', 'local', 8092)]);
      portalClient.postDeviceApplicationsRegistry.mockResolvedValue({ success: true, refused: [] });

      await service.syncAllPortalRegistryEntries();

      expect(logger.warn).not.toHaveBeenCalled();
    });

    /*
     * A port named Hub before the refusal holds the Hub's own slug. On a Portal row whose Hub kind it
     * already cleared, a `remove` released the Hub's DNS record with the row (CI-Portal#1091).
     */
    it("sends no removal under the Hub's own slug when a port named Hub is removed", async () => {
      appsRepository.getAppByUrn.mockResolvedValue(portExposeRow('hub', 'local'));
      appFilesManager.getInstalledAppInfo.mockResolvedValue(null as any);

      await service.beforePortExposeUninstall('hub:_user');

      expect(portalClient.postDeviceApplicationsRegistry).not.toHaveBeenCalled();
    });

    it('leaves a port named Hub out of the entries sent at start', async () => {
      appsRepository.getApps.mockResolvedValue([portExposeRow('hub', 'local'), portExposeRow('notes', 'tailscale', 8092)]);

      await service.syncAllPortalRegistryEntries();

      expect(portalClient.postDeviceApplicationsRegistry).toHaveBeenCalledWith({
        organizationId: 'org-1',
        apps: [{ name: 'notes', slug: 'notes', port: 8092, publicDomain: undefined, kind: PORT_EXPOSE_KIND, exposureMode: 'tailscale' }],
      });
    });

    it('sends nothing when there is nothing to send, or the Hub is not registered', async () => {
      await service.syncAllPortalRegistryEntries();

      deviceRegistrationRepository.getFirstDeviceRegistration.mockResolvedValue(null as any);
      appsRepository.getApps.mockResolvedValue([portExposeRow('notes', 'tailscale')]);
      await service.syncAllPortalRegistryEntries();

      expect(portalClient.postDeviceApplicationsRegistry).not.toHaveBeenCalled();
    });
  });

  /*
   * The tunnel sync never releases a row the registry pinned, so after a reinstall the entry for a port
   * the restore could not bring back stayed on the Portal for good (#2134).
   */
  describe('releaseUnrestoredRegistryEntries', () => {
    const portalEntry = (name: string, extra: Record<string, unknown> = {}) =>
      ({ id: `id-${name}`, name, slug: name, port: 8091, publicDomain: null, pinned: true, ...extra }) as any;

    beforeEach(() => {
      deviceRegistrationRepository.getFirstDeviceRegistration.mockResolvedValue({ id: 'org-1' } as any);
    });

    it('removes the pinned entries this Hub has no app for, in one request', async () => {
      appsRepository.getApps.mockResolvedValue([{ appName: 'wordpress', appStoreSlug: 'ci-marketplace', localSubdomain: null } as any]);

      const released = await service.releaseUnrestoredRegistryEntries([
        portalEntry('notes'),
        portalEntry('old', { port: 8092 }),
        portalEntry('game', { pinned: false }),
        portalEntry('legacy', { pinned: undefined }),
      ]);

      expect(released).toEqual(['notes', 'old']);
      expect(portalClient.postDeviceApplicationsRegistry).toHaveBeenCalledWith({
        organizationId: 'org-1',
        apps: [
          { name: 'notes', slug: 'notes', port: 8091, remove: true },
          { name: 'old', slug: 'old', port: 8092, remove: true },
        ],
      });
    });

    // A port named Hub could leave the Hub's own row pinned (CI-Portal#1091).
    it("never removes the Hub's own row", async () => {
      appsRepository.getApps.mockResolvedValue([]);

      const released = await service.releaseUnrestoredRegistryEntries([portalEntry('hub'), portalEntry('notes')]);

      expect(released).toEqual(['notes']);
      expect(portalClient.postDeviceApplicationsRegistry).toHaveBeenCalledWith({
        organizationId: 'org-1',
        apps: [{ name: 'notes', slug: 'notes', port: 8091, remove: true }],
      });
    });

    // The registry removes by slug. A public app on the same subdomain shares the row: removing it would take that app's address.
    it('leaves an entry whose name or slug an app here uses', async () => {
      appsRepository.getApps.mockResolvedValue([
        { appName: 'notes', appStoreSlug: '_user', localSubdomain: 'notes' } as any,
        { appName: 'blog', appStoreSlug: 'ci-marketplace', localSubdomain: 'myblog' } as any,
        { appName: 'wiki', appStoreSlug: 'ci-marketplace', localSubdomain: null } as any,
      ]);

      const released = await service.releaseUnrestoredRegistryEntries([
        portalEntry('notes'),
        portalEntry('blogpin', { slug: 'myblog' }),
        portalEntry('wikipin', { slug: 'wiki-ci-marketplace' }),
      ]);

      expect(released).toEqual([]);
      expect(portalClient.postDeviceApplicationsRegistry).not.toHaveBeenCalled();
    });

    // A factory reset that stopped waiting for its removal wipes the registration row meanwhile. The
    // removal then sent nothing and said it had released the apps.
    it('sends for the organization it is given once the registration row is gone', async () => {
      deviceRegistrationRepository.getFirstDeviceRegistration.mockResolvedValue(null as any);
      appsRepository.getApps.mockResolvedValue([]);

      const released = await service.releaseUnrestoredRegistryEntries([portalEntry('notes')], 'org-1');

      expect(released).toEqual(['notes']);
      expect(portalClient.postDeviceApplicationsRegistry).toHaveBeenCalledWith({
        organizationId: 'org-1',
        apps: [{ name: 'notes', slug: 'notes', port: 8091, remove: true }],
      });
    });

    it('sends nothing without a registration row or an organization', async () => {
      deviceRegistrationRepository.getFirstDeviceRegistration.mockResolvedValue(null as any);

      await expect(service.releaseUnrestoredRegistryEntries([portalEntry('notes')])).resolves.toEqual([]);
      expect(portalClient.postDeviceApplicationsRegistry).not.toHaveBeenCalled();
    });
  });
  /*
   * The Portal's list of Private VPN apps was sent only on an app's stop, and what the Hub had sent lived
   * only in memory, so after a restart an uninstalled app's row was never removed (#2667).
   */
  describe('syncTailnetRegistry', () => {
    const tailnetApp = (appName: string, extra: Record<string, unknown> = {}) =>
      ({ appName, appStoreSlug: 'ci-marketplace', localSubdomain: appName, exposureMode: 'tailscale', port: 18850, ...extra }) as any;
    const portalRow = (name: string, extra: Record<string, unknown> = {}) =>
      ({
        id: `id-${name}`,
        name,
        slug: name,
        port: 18850,
        publicDomain: null,
        pinned: true,
        kind: PORT_EXPOSE_KIND,
        exposureMode: 'tailscale',
        ...extra,
      }) as any;
    // A store app carries the mode and no kind, so a reinstalled Hub installs it from its store.
    const listed = (name: string, port = 18850) => ({ name, slug: name, port, storeAppUrn: `${name}:ci-marketplace`, exposureMode: 'tailscale' });
    const removed = (name: string, port = 18850) => ({ name, slug: name, port, remove: true });
    // A port made with "Expose a port", in the `_user` store the Hub keeps them in, and its entry.
    const exposedPort = (appName: string, extra: Record<string, unknown> = {}) =>
      tailnetApp(appName, { appStoreSlug: '_user', port: 8091, config: { kind: PORT_EXPOSE_KIND }, ...extra });
    const listedWithKind = (name: string, port = 8091) => ({ name, slug: name, port, kind: PORT_EXPOSE_KIND, exposureMode: 'tailscale' });

    beforeEach(() => {
      deviceRegistrationRepository.getFirstDeviceRegistration.mockResolvedValue({ id: 'org-1', tunnelId: 'tunnel-1' } as any);
      cloudflareClient.getDeviceApplications.mockResolvedValue([]);
      portalClient.postDeviceApplicationsRegistry.mockResolvedValue({ success: true });
      vi.mocked(hasPairingAppCheck).mockResolvedValue(false);
      vi.mocked(hasRestoreIntent).mockResolvedValue(false);
      vi.mocked(readRehydrationState).mockResolvedValue(null);
    });

    it('lists an app installed on the Private VPN, and removes it once it is uninstalled', async () => {
      appsRepository.getApps.mockResolvedValue([tailnetApp('cyberchef')]);
      await service.syncTailnetRegistry();

      appsRepository.getApps.mockResolvedValue([]);
      await service.syncTailnetRegistry({ removalsOnly: true });

      expect(portalClient.postDeviceApplicationsRegistry).toHaveBeenNthCalledWith(1, { organizationId: 'org-1', apps: [listed('cyberchef')] });
      expect(portalClient.postDeviceApplicationsRegistry).toHaveBeenNthCalledWith(2, { organizationId: 'org-1', apps: [removed('cyberchef')] });
    });

    /*
     * Sent with the port-expose kind, CI Memory's Portal row read as a hand-exposed port to a reinstalled
     * Hub, which put a forward to port 10000 back in place of the app. A port made with "Expose a port"
     * keeps the kind, and a custom app in the same `_user` store does not get it.
     */
    it('sends only a port made with Expose a port with the port-expose kind', async () => {
      appsRepository.getApps.mockResolvedValue([
        tailnetApp('ci-memory', { port: 10000 }),
        exposedPort('notes'),
        exposedPort('wiki', { port: 8092, config: {} }),
      ]);
      appFilesManager.getInstalledAppInfo.mockResolvedValue({ port: 8092 } as any);

      await service.syncTailnetRegistry();

      expect(portalClient.postDeviceApplicationsRegistry).toHaveBeenCalledWith({
        organizationId: 'org-1',
        apps: [listed('ci-memory', 10000), listedWithKind('notes'), { ...listed('wiki', 8092), storeAppUrn: 'wiki:_user' }],
      });
    });

    // A save through the generic config route rewrites the stored form without `kind`.
    it('finds a port exposed on the Private VPN by its config.json when its stored form lost the kind', async () => {
      appsRepository.getApps.mockResolvedValue([exposedPort('notes', { config: {} })]);
      appFilesManager.getInstalledAppInfo.mockResolvedValue({ kind: PORT_EXPOSE_KIND } as any);

      await service.syncTailnetRegistry();

      expect(appFilesManager.getInstalledAppInfo).toHaveBeenCalledWith('notes:_user');
      expect(portalClient.postDeviceApplicationsRegistry).toHaveBeenCalledWith({ organizationId: 'org-1', apps: [listedWithKind('notes')] });
    });

    it('reads no config.json for an app off the Private VPN, nor in the pass before the tunnel sync', async () => {
      appsRepository.getApps.mockResolvedValue([tailnetApp('blog', { exposureMode: 'cloudflare' }), tailnetApp('wiki', { exposureMode: 'local' })]);
      await service.syncTailnetRegistry();

      appsRepository.getApps.mockResolvedValue([tailnetApp('cyberchef')]);
      await service.syncTailnetRegistry({ removalsOnly: true });

      expect(appFilesManager.getInstalledAppInfo).not.toHaveBeenCalled();
    });

    // A send queued before a factory reset began must not remove the rows of the apps the reset deleted.
    it('sends nothing while a factory reset runs', async () => {
      exposureSyncService.isHeldForFactoryReset.mockReturnValue(true);
      appsRepository.getApps.mockResolvedValue([tailnetApp('cyberchef')]);

      await service.syncTailnetRegistry();

      expect(portalClient.postDeviceApplicationsRegistry).not.toHaveBeenCalled();
    });

    it('removes a row the Portal kept from before a restart when no app here answers to it', async () => {
      appsRepository.getApps.mockResolvedValue([tailnetApp('wiki', { port: 18848 })]);
      cloudflareClient.getDeviceApplications.mockResolvedValue([portalRow('cyberchef'), portalRow('wiki', { port: 18848, kind: null })]);

      await service.syncTailnetRegistry();
      await service.syncTailnetRegistry();

      expect(portalClient.postDeviceApplicationsRegistry).toHaveBeenCalledTimes(1);
      expect(portalClient.postDeviceApplicationsRegistry).toHaveBeenCalledWith({
        organizationId: 'org-1',
        apps: [removed('cyberchef'), listed('wiki', 18848)],
      });
      expect(cloudflareClient.getDeviceApplications).toHaveBeenCalledTimes(1);
    });

    // The row a store app's entry leaves: pinned, on the Private VPN, and no kind.
    it("removes a store app's row the Portal kept from before a restart, which has the mode and no kind", async () => {
      appsRepository.getApps.mockResolvedValue([]);
      cloudflareClient.getDeviceApplications.mockResolvedValue([portalRow('cyberchef', { kind: null })]);

      await service.syncTailnetRegistry();

      expect(portalClient.postDeviceApplicationsRegistry).toHaveBeenCalledWith({ organizationId: 'org-1', apps: [removed('cyberchef')] });
    });

    // Until then a reinstall would put a port forward back in place of the app.
    it('sends a store app an older Hub listed with the port-expose kind again, without it', async () => {
      appsRepository.getApps.mockResolvedValue([tailnetApp('cyberchef')]);
      cloudflareClient.getDeviceApplications.mockResolvedValue([portalRow('cyberchef')]);

      await service.syncTailnetRegistry();

      expect(portalClient.postDeviceApplicationsRegistry).toHaveBeenCalledWith({ organizationId: 'org-1', apps: [listed('cyberchef')] });
    });

    // The Portal's list doesn't say which app a row is, and the Portal needs to know which one is Memory.
    it('sends a store app the Portal already lists once after a start, and an exposed port not at all', async () => {
      appsRepository.getApps.mockResolvedValue([tailnetApp('cyberchef'), exposedPort('notes')]);
      cloudflareClient.getDeviceApplications.mockResolvedValue([portalRow('cyberchef', { kind: null }), portalRow('notes', { port: 8091 })]);

      await service.syncTailnetRegistry();
      await service.syncTailnetRegistry();

      expect(portalClient.postDeviceApplicationsRegistry).toHaveBeenCalledTimes(1);
      expect(portalClient.postDeviceApplicationsRegistry).toHaveBeenCalledWith({ organizationId: 'org-1', apps: [listed('cyberchef')] });
    });

    it("leaves the Portal's other rows alone: not pinned, of a kind the registry never sends, not on the Private VPN, or held by an app here", async () => {
      appsRepository.getApps.mockResolvedValue([tailnetApp('blog', { exposureMode: 'cloudflare' })]);
      cloudflareClient.getDeviceApplications.mockResolvedValue([
        portalRow('wordpress', { pinned: false, kind: null, exposureMode: 'cloudflare' }),
        portalRow('notes', { exposureMode: 'local' }),
        portalRow('memory', { kind: 'another-kind' }),
        portalRow('blog'),
      ]);

      await service.syncTailnetRegistry();

      expect(portalClient.postDeviceApplicationsRegistry).not.toHaveBeenCalled();
    });

    it('does not read the Portal in the pass before the tunnel sync', async () => {
      appsRepository.getApps.mockResolvedValue([]);
      cloudflareClient.getDeviceApplications.mockResolvedValue([portalRow('cyberchef')]);

      await service.syncTailnetRegistry({ removalsOnly: true });
      expect(cloudflareClient.getDeviceApplications).not.toHaveBeenCalled();

      await service.syncTailnetRegistry();
      expect(portalClient.postDeviceApplicationsRegistry).toHaveBeenCalledWith({ organizationId: 'org-1', apps: [removed('cyberchef')] });
    });

    it('still sends what it can when the Portal cannot be read, and reads it again next time', async () => {
      appsRepository.getApps.mockResolvedValue([tailnetApp('cyberchef')]);
      cloudflareClient.getDeviceApplications.mockRejectedValueOnce(new Error('Portal down')).mockResolvedValue([portalRow('old')]);

      await service.syncTailnetRegistry();
      await service.syncTailnetRegistry();

      expect(portalClient.postDeviceApplicationsRegistry).toHaveBeenNthCalledWith(1, { organizationId: 'org-1', apps: [listed('cyberchef')] });
      expect(portalClient.postDeviceApplicationsRegistry).toHaveBeenNthCalledWith(2, { organizationId: 'org-1', apps: [removed('old')] });
      expect(logger.debug).toHaveBeenCalledWith(expect.stringContaining('Could not read the Private VPN apps'));
    });

    // Until a pairing's restore has run, the Portal's rows are the apps to bring back.
    it.each([
      ['a pairing apps check stands', () => vi.mocked(hasPairingAppCheck).mockResolvedValue(true)],
      ['a restore has not finished', () => vi.mocked(hasRestoreIntent).mockResolvedValue(true)],
    ])('sends and reads nothing while %s', async (_label, hold) => {
      hold();
      appsRepository.getApps.mockResolvedValue([]);
      cloudflareClient.getDeviceApplications.mockResolvedValue([portalRow('cyberchef')]);

      await service.syncTailnetRegistry();

      expect(cloudflareClient.getDeviceApplications).not.toHaveBeenCalled();
      expect(portalClient.postDeviceApplicationsRegistry).not.toHaveBeenCalled();
    });

    it('starts over for another registration, so no removal goes to another device', async () => {
      appsRepository.getApps.mockResolvedValue([tailnetApp('cyberchef')]);
      await service.syncTailnetRegistry();

      deviceRegistrationRepository.getFirstDeviceRegistration.mockResolvedValue({ id: 'org-2', tunnelId: 'tunnel-2' } as any);
      appsRepository.getApps.mockResolvedValue([]);
      await service.syncTailnetRegistry();

      expect(portalClient.postDeviceApplicationsRegistry).toHaveBeenCalledTimes(1);
      expect(cloudflareClient.getDeviceApplications).toHaveBeenCalledTimes(2);
    });

    // A factory reset that took the apps off the Portal, then a pairing back onto the same device.
    it('starts over after a new pairing onto the same device, so an app installed again is listed', async () => {
      deviceRegistrationRepository.getFirstDeviceRegistration.mockResolvedValue({
        id: 'org-1',
        tunnelId: 'tunnel-1',
        createdAt: '2026-12-01T00:00:00.000Z',
      } as any);
      appsRepository.getApps.mockResolvedValue([tailnetApp('cyberchef')]);
      await service.syncTailnetRegistry();

      deviceRegistrationRepository.getFirstDeviceRegistration.mockResolvedValue({
        id: 'org-1',
        tunnelId: 'tunnel-1',
        createdAt: '2026-12-02T00:00:00.000Z',
      } as any);
      await service.syncTailnetRegistry();

      expect(portalClient.postDeviceApplicationsRegistry).toHaveBeenCalledTimes(2);
      expect(portalClient.postDeviceApplicationsRegistry).toHaveBeenLastCalledWith({ organizationId: 'org-1', apps: [listed('cyberchef')] });
      expect(cloudflareClient.getDeviceApplications).toHaveBeenCalledTimes(2);
    });

    it('keeps what it had when the send fails, so the next sync sends it again', async () => {
      appsRepository.getApps.mockResolvedValue([tailnetApp('cyberchef')]);
      portalClient.postDeviceApplicationsRegistry.mockRejectedValueOnce(new Error('socket hang up'));

      await service.syncTailnetRegistry();
      await service.syncTailnetRegistry();

      expect(portalClient.postDeviceApplicationsRegistry).toHaveBeenCalledTimes(2);
      expect(portalClient.postDeviceApplicationsRegistry).toHaveBeenLastCalledWith({ organizationId: 'org-1', apps: [listed('cyberchef')] });
    });

    it('does not hold the pass before the tunnel sync behind a slow read of the Portal', async () => {
      let answer: (rows: any[]) => void = () => undefined;
      cloudflareClient.getDeviceApplications
        .mockRejectedValueOnce(new Error('Portal down'))
        .mockReturnValue(new Promise((resolve) => (answer = resolve)));
      appsRepository.getApps.mockResolvedValue([tailnetApp('cyberchef')]);
      await service.syncTailnetRegistry();
      portalClient.postDeviceApplicationsRegistry.mockClear();

      const full = service.syncTailnetRegistry();
      appsRepository.getApps.mockResolvedValue([]);
      await service.syncTailnetRegistry({ removalsOnly: true });

      expect(portalClient.postDeviceApplicationsRegistry).toHaveBeenCalledWith({ organizationId: 'org-1', apps: [removed('cyberchef')] });
      answer([]);
      await full;
    });

    it('runs one send at a time', async () => {
      appsRepository.getApps.mockResolvedValue([tailnetApp('cyberchef')]);

      await Promise.all([service.syncTailnetRegistry(), service.syncTailnetRegistry()]);

      expect(portalClient.postDeviceApplicationsRegistry).toHaveBeenCalledTimes(1);
    });
  });
});
