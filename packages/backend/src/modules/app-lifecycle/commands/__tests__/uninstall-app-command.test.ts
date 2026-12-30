import { describe, it, expect, vi, beforeEach } from 'vitest';
import { mock, mockDeep, type DeepMockProxy, type MockProxy } from 'vitest-mock-extended';
import type { ModuleRef } from '@nestjs/core';
import type Dockerode from 'dockerode';
import { AppCommandDeadline } from '@/common/helpers/app-command-deadline';
import { LoggerService } from '@/core/logger/logger.service';
import { AppFilesManager } from '@/modules/apps/app-files-manager';
import { AppsRepository } from '@/modules/apps/apps.repository';
import { DockerService } from '@/modules/docker/docker.service';
import { TraefikConfigService } from '@/modules/docker/traefik-config.service';
import { PortManagerService } from '@/modules/network/port-manager.service';
import { McpBridgeService } from '@/modules/mcp/agents/mcp-bridge.service';
import { PORT_EXPOSE_KIND } from '@ci-hub/common/schemas';
import type { AppUrn } from '@ci-hub/common/types';
import { KeptAppDataService } from '../../kept-app-data.service';
import { UninstallAppCommand } from '../uninstall-app-command';

describe('UninstallAppCommand', () => {
  const appUrn = 'test-app:store' as AppUrn;

  let command: UninstallAppCommand;
  let logger: DeepMockProxy<LoggerService>;
  let dockerService: {
    composeApp: ReturnType<typeof vi.fn>;
    removeAppContainersByLabel: ReturnType<typeof vi.fn>;
    removeAppImages: ReturnType<typeof vi.fn>;
    removeAppNetworks: ReturnType<typeof vi.fn>;
    removeAppDataDirAsRoot: ReturnType<typeof vi.fn>;
    removeUserConfigDirAsRoot: ReturnType<typeof vi.fn>;
    imageIdLocally: ReturnType<typeof vi.fn>;
    imageTagsLocally: ReturnType<typeof vi.fn>;
  };
  let appsRepository: { getApps: ReturnType<typeof vi.fn> };
  let appFilesManager: MockProxy<AppFilesManager>;
  let portManager: MockProxy<PortManagerService>;
  let traefikConfigService: MockProxy<TraefikConfigService>;
  let mcpBridge: { dropApp: ReturnType<typeof vi.fn> };
  let keptAppData: MockProxy<KeptAppDataService>;

  // Single token-dispatch map for every command built in this suite, so a new
  // constructor dependency only has to be added here.
  const makeModuleRef = () =>
    ({
      get: vi.fn((token: unknown) => {
        if (token === LoggerService) return logger;
        if (token === AppFilesManager) return appFilesManager;
        if (token === DockerService) return dockerService;
        if (token === PortManagerService) return portManager;
        if (token === TraefikConfigService) return traefikConfigService;
        if (token === AppsRepository) return appsRepository;
        if (token === McpBridgeService) return mcpBridge;
        if (token === KeptAppDataService) return keptAppData;
        return null;
      }),
    }) as unknown as ModuleRef;

  beforeEach(() => {
    logger = mockDeep<LoggerService>();
    appFilesManager = mock<AppFilesManager>();
    appFilesManager.deleteAppFolder.mockResolvedValue(true);
    appFilesManager.deleteAppDataDir.mockResolvedValue(true);
    appFilesManager.deleteAppDataDirDetailed.mockResolvedValue({ removed: true, permissionDenied: false });
    appFilesManager.getAppDataHostDir.mockReturnValue('/srv/app-data/store/test-app');
    appFilesManager.deleteUserConfigDir.mockResolvedValue(true);
    appFilesManager.deleteUserConfigDirDetailed.mockResolvedValue({ removed: true, permissionDenied: false });
    appFilesManager.getUserConfigHostDir.mockReturnValue('/srv/user-config/store/test-app');
    appFilesManager.readPulledImages.mockResolvedValue({ imageIds: ['sha256:a'], imageTags: [] });
    appFilesManager.deletePulledImages.mockResolvedValue(undefined);
    appFilesManager.addPulledImages.mockResolvedValue(true);

    appsRepository = { getApps: vi.fn().mockResolvedValue([{ appName: 'test-app', appStoreSlug: 'store' }]) };

    portManager = mock<PortManagerService>();
    portManager.releaseAll.mockResolvedValue(1);

    traefikConfigService = mock<TraefikConfigService>();
    traefikConfigService.regenerateTraefikConfig.mockResolvedValue();

    mcpBridge = { dropApp: vi.fn() };
    keptAppData = mock<KeptAppDataService>();
    keptAppData.record.mockResolvedValue();
    keptAppData.forget.mockResolvedValue();

    dockerService = {
      composeApp: vi.fn().mockResolvedValue({ success: true }),
      removeAppContainersByLabel: vi.fn().mockResolvedValue({ containers: [], volumesInUse: [] }),
      removeAppImages: vi.fn().mockResolvedValue(undefined),
      imageIdLocally: vi.fn().mockResolvedValue(null),
      imageTagsLocally: vi.fn().mockResolvedValue([]),
      removeAppNetworks: vi.fn().mockResolvedValue(undefined),
      removeAppDataDirAsRoot: vi.fn().mockResolvedValue(true),
      removeUserConfigDirAsRoot: vi.fn().mockResolvedValue(true),
    };

    command = new UninstallAppCommand(makeModuleRef(), mock<Dockerode>(), true);
  });

  it('runs compose down with --rmi local and removes only the images the app recorded pulling', async () => {
    const result = await command.execute(appUrn);

    expect(result).toEqual({ success: true, message: `App ${appUrn} uninstalled successfully` });
    expect(appFilesManager.readPulledImages).toHaveBeenCalledWith(appUrn);
    expect(dockerService.composeApp).toHaveBeenCalledWith(appUrn, 'down --remove-orphans -v --rmi local');
    expect(dockerService.removeAppImages).toHaveBeenCalledWith(appUrn, ['sha256:a'], []);
    expect(dockerService.removeAppNetworks).toHaveBeenCalledWith(appUrn);
    expect(appFilesManager.deletePulledImages).toHaveBeenCalledWith(appUrn);
    expect(appFilesManager.deleteAppFolder).toHaveBeenCalledWith(appUrn);
    expect(appFilesManager.deleteAppDataDirDetailed).toHaveBeenCalledWith(appUrn);
    expect(appFilesManager.deleteAppEnv).toHaveBeenCalledWith(appUrn);
    // Clean delete → no privileged escalation.
    expect(dockerService.removeAppDataDirAsRoot).not.toHaveBeenCalled();

    const readOrder = appFilesManager.readPulledImages.mock.invocationCallOrder[0];
    const downOrder = dockerService.composeApp.mock.invocationCallOrder[0];
    const removeImagesOrder = dockerService.removeAppImages.mock.invocationCallOrder[0];
    const removeNetworksOrder = dockerService.removeAppNetworks.mock.invocationCallOrder[0];
    const forgetImagesOrder = appFilesManager.deletePulledImages.mock.invocationCallOrder[0];
    const deleteFolderOrder = appFilesManager.deleteAppFolder.mock.invocationCallOrder[0];

    // Read after compose down, which can take minutes: another uninstall can hand this app an image in that time.
    expect(downOrder).toBeLessThan(readOrder);
    expect(readOrder).toBeLessThan(removeImagesOrder);
    expect(removeImagesOrder).toBeLessThan(removeNetworksOrder);
    expect(removeNetworksOrder).toBeLessThan(forgetImagesOrder);
    expect(forgetImagesOrder).toBeLessThan(deleteFolderOrder);
  });

  it('records whose data stays when the data is kept, and forgets it when the data goes', async () => {
    await new UninstallAppCommand(makeModuleRef(), mock<Dockerode>(), false).execute(appUrn);

    expect(keptAppData.record).toHaveBeenCalledWith(appUrn);
    expect(keptAppData.forget).not.toHaveBeenCalled();

    await command.execute(appUrn);

    expect(keptAppData.forget).toHaveBeenCalledWith(appUrn);
  });

  it('keeps the record while some of the data could not be deleted', async () => {
    appFilesManager.deleteAppDataDirDetailed.mockResolvedValue({ removed: false, permissionDenied: false });

    await command.execute(appUrn);

    expect(keptAppData.forget).not.toHaveBeenCalled();
  });

  it('stops the MCP server the bridge started for the app', async () => {
    await command.execute(appUrn);

    expect(mcpBridge.dropApp).toHaveBeenCalledWith(appUrn);
  });

  it('still uninstalls when stopping the MCP bridge throws', async () => {
    mcpBridge.dropApp.mockImplementation(() => {
      throw new Error('boom');
    });

    const result = await command.execute(appUrn);

    expect(result).toEqual({ success: true, message: `App ${appUrn} uninstalled successfully` });
    expect(logger.warn).toHaveBeenCalledWith(`Failed to stop the MCP bridge for ${appUrn}: Error: boom`);
  });

  it('removes no pulled image when the app recorded none', async () => {
    appFilesManager.readPulledImages.mockResolvedValue({ imageIds: [], imageTags: [] });

    const result = await command.execute(appUrn);

    expect(result).toEqual({ success: true, message: `App ${appUrn} uninstalled successfully` });
    expect(dockerService.removeAppImages).toHaveBeenCalledWith(appUrn, [], []);
    expect(dockerService.composeApp).toHaveBeenCalledWith(appUrn, 'down --remove-orphans -v --rmi local');
  });

  it('passes on the tags the record holds, so an image with any other tag stays', async () => {
    appFilesManager.readPulledImages.mockResolvedValue({ imageIds: ['sha256:a'], imageTags: ['app:1'] });

    await command.execute(appUrn);

    expect(dockerService.removeAppImages).toHaveBeenCalledWith(appUrn, ['sha256:a'], ['app:1']);
  });

  describe('an image another installed app names', () => {
    const otherUrn = 'other-app:store';
    const composeNaming = (image: string) => ({ schemaVersion: 2, services: [{ name: 'web', image, isMain: true, internalPort: 80 }] });

    beforeEach(() => {
      appsRepository.getApps.mockResolvedValue([
        { appName: 'test-app', appStoreSlug: 'store' },
        { appName: 'other-app', appStoreSlug: 'store' },
      ]);
      appFilesManager.getDockerComposeJson.mockImplementation(async (urn: AppUrn) => ({
        path: '/tmp',
        content: urn === otherUrn ? composeNaming('postgres:16-alpine@sha256:d') : composeNaming('app:1'),
      }));
    });

    it('stays even when that app is stopped and no container holds it, while the record goes', async () => {
      dockerService.imageIdLocally.mockImplementation(async (ref: string) => (ref === 'postgres:16-alpine@sha256:d' ? 'sha256:a' : null));
      appFilesManager.readPulledImages.mockResolvedValue({ imageIds: ['sha256:a', 'sha256:b'], imageTags: [] });

      await command.execute(appUrn);

      expect(dockerService.removeAppImages).toHaveBeenCalledWith(appUrn, ['sha256:b'], []);
      expect(appFilesManager.addPulledImages).toHaveBeenCalledWith(otherUrn, { imageIds: ['sha256:a'], imageTags: [] });
      expect(appFilesManager.deletePulledImages).toHaveBeenCalledWith(appUrn);
    });

    it("goes when only the app's own compose names it", async () => {
      dockerService.imageIdLocally.mockImplementation(async (ref: string) => (ref === 'app:1' ? 'sha256:a' : null));

      await command.execute(appUrn);

      expect(dockerService.removeAppImages).toHaveBeenCalledWith(appUrn, ['sha256:a'], []);
    });

    it('leaves every image in place and goes on with the uninstall when the other apps cannot be listed', async () => {
      appsRepository.getApps.mockRejectedValue(new Error('database went away'));

      const result = await command.execute(appUrn);

      expect(result.success).toBe(true);
      expect(dockerService.removeAppImages).toHaveBeenCalledWith(appUrn, [], []);
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('leaves its images in place'));
    });

    it("leaves every image in place when another app's image cannot be looked up, and names that app", async () => {
      dockerService.imageIdLocally.mockRejectedValue(new Error('invalid reference format'));

      await command.execute(appUrn);

      expect(dockerService.removeAppImages).toHaveBeenCalledWith(appUrn, [], []);
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining('other-app:store names postgres:16-alpine@sha256:d: invalid reference format'),
      );
    });

    it("leaves every image in place when another app's compose cannot be read", async () => {
      appFilesManager.getDockerComposeJson.mockResolvedValue({ path: '/tmp', content: { services: 'not services' } });

      await command.execute(appUrn);

      expect(dockerService.removeAppImages).toHaveBeenCalledWith(appUrn, [], []);
    });

    // `getDockerComposeJson` gives no content for a file that is cut short or can't be opened, as for one that isn't there.
    it("leaves every image in place when another app's compose gives no content", async () => {
      appFilesManager.getDockerComposeJson.mockImplementation(async (urn: AppUrn) => ({
        path: '/tmp',
        content: urn === otherUrn ? null : composeNaming('app:1'),
      }));

      await command.execute(appUrn);

      expect(dockerService.removeAppImages).toHaveBeenCalledWith(appUrn, [], []);
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('leaves its images in place'));
    });

    // Its compose is `{ services: [] }`, which the parser refuses. It must not cost every other uninstall its images.
    it('still removes the images when the other app is a port expose', async () => {
      appFilesManager.getDockerComposeJson.mockResolvedValue({ path: '/tmp', content: { schemaVersion: 2, services: [] } });
      appsRepository.getApps.mockResolvedValue([
        { appName: 'test-app', appStoreSlug: 'store' },
        { appName: 'by-config', appStoreSlug: 'store', config: { kind: PORT_EXPOSE_KIND } },
        { appName: 'by-manifest', appStoreSlug: '_user' },
      ]);
      appFilesManager.getInstalledAppInfo.mockImplementation(async (urn: AppUrn) =>
        urn === 'by-manifest:_user' ? ({ kind: PORT_EXPOSE_KIND } as never) : null,
      );

      await command.execute(appUrn);

      expect(dockerService.removeAppImages).toHaveBeenCalledWith(appUrn, ['sha256:a'], []);
    });

    it('looks up a reference once however many apps name it', async () => {
      appsRepository.getApps.mockResolvedValue([
        { appName: 'test-app', appStoreSlug: 'store' },
        { appName: 'other-app', appStoreSlug: 'store' },
        { appName: 'third-app', appStoreSlug: 'store' },
      ]);
      appFilesManager.getDockerComposeJson.mockResolvedValue({ path: '/tmp', content: composeNaming('postgres:16-alpine') });

      await command.execute(appUrn);

      expect(dockerService.imageIdLocally).toHaveBeenCalledTimes(1);
    });

    it('reads nothing about the other apps when the app recorded no image', async () => {
      appFilesManager.readPulledImages.mockResolvedValue({ imageIds: [], imageTags: [] });

      await command.execute(appUrn);

      expect(appsRepository.getApps).not.toHaveBeenCalled();
    });
  });

  it('preserves Docker volumes when deleteAllData is false', async () => {
    const preserveDataCommand = new UninstallAppCommand(makeModuleRef(), mock<Dockerode>(), false);

    const result = await preserveDataCommand.execute(appUrn);

    expect(result).toEqual({ success: true, message: `App ${appUrn} uninstalled successfully` });
    expect(dockerService.composeApp).toHaveBeenCalledWith(appUrn, 'down --remove-orphans --rmi local');
    expect(appFilesManager.deleteAppFolder).toHaveBeenCalledWith(appUrn);
    expect(appFilesManager.deleteAppDataDirDetailed).not.toHaveBeenCalled();
    // They hold the password of the database that stays.
    expect(appFilesManager.deleteAppEnv).not.toHaveBeenCalled();
  });

  it("removes the images the app pulled with Delete all data off too, since an image is not the app's data", async () => {
    const preserveDataCommand = new UninstallAppCommand(makeModuleRef(), mock<Dockerode>(), false);

    await preserveDataCommand.execute(appUrn);

    expect(dockerService.removeAppImages).toHaveBeenCalledWith(appUrn, ['sha256:a'], []);
    expect(appFilesManager.deletePulledImages).toHaveBeenCalledWith(appUrn);
  });

  it("keeps the app's settings while any of its data is left", async () => {
    appFilesManager.deleteAppDataDirDetailed.mockResolvedValue({ removed: false, permissionDenied: false });

    await command.execute(appUrn);

    expect(appFilesManager.deleteAppEnv).not.toHaveBeenCalled();
  });

  it('reports the remnant with the host path when app-data deletion fails without a permission error (#907)', async () => {
    // A non-permission failure: not worth escalating to root, so surface it directly.
    appFilesManager.deleteAppDataDirDetailed.mockResolvedValue({ removed: false, permissionDenied: false });

    const result = await command.execute(appUrn);

    expect(result).toEqual({
      success: true,
      message: `App ${appUrn} uninstalled, but its app data could not be fully removed and may leave a remnant on disk.`,
      warningCode: 'APP_UNINSTALL_PARTIAL_REMNANT',
      appDataLeft: true,
      warningDetail: '/srv/app-data/store/test-app',
    });
    expect(dockerService.removeAppDataDirAsRoot).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('could not be fully removed'));
  });

  it('still reports a (warning) success — never a fatal error — when the host path cannot be resolved (#918 review)', async () => {
    // getAppDataHostDir is only used to build the manual-cleanup command; if it throws
    // (e.g. a misconfigured non-absolute ROOT_FOLDER_HOST) the uninstall must degrade to a
    // generic remnant warning, NOT flip an already-successful teardown into an error.
    appFilesManager.deleteAppDataDirDetailed.mockResolvedValue({ removed: false, permissionDenied: false });
    appFilesManager.getAppDataHostDir.mockImplementation(() => {
      throw new Error('App data host path must be absolute, got: relative/path');
    });

    const result = await command.execute(appUrn);

    expect(result).toEqual({
      success: true,
      message: `App ${appUrn} uninstalled, but its app data could not be fully removed and may leave a remnant on disk.`,
      warningCode: 'APP_UNINSTALL_PARTIAL_REMNANT',
      appDataLeft: true,
      // No warningDetail: the path was unavailable, so no manual command is offered.
    });
    expect(dockerService.removeAppDataDirAsRoot).not.toHaveBeenCalled();
  });

  it('escalates to a privileged cleanup on a permission error, then reports a clean uninstall (#907)', async () => {
    appFilesManager.deleteAppDataDirDetailed.mockResolvedValue({ removed: false, permissionDenied: true });
    dockerService.removeAppDataDirAsRoot.mockResolvedValue(true);
    appFilesManager.deleteAppDataDir.mockResolvedValue(true); // re-check after the helper empties it

    const result = await command.execute(appUrn);

    expect(dockerService.removeAppDataDirAsRoot).toHaveBeenCalledWith(appUrn, undefined);
    expect(result).toEqual({ success: true, message: `App ${appUrn} uninstalled successfully` });
  });

  it('surfaces a manual cleanup command when even the privileged cleanup fails (#907)', async () => {
    appFilesManager.deleteAppDataDirDetailed.mockResolvedValue({ removed: false, permissionDenied: true });
    dockerService.removeAppDataDirAsRoot.mockResolvedValue(false);

    const result = await command.execute(appUrn);

    expect(dockerService.removeAppDataDirAsRoot).toHaveBeenCalledWith(appUrn, undefined);
    expect(result).toEqual({
      success: true,
      message: `App ${appUrn} uninstalled, but its app data could not be fully removed and may leave a remnant on disk.`,
      warningCode: 'APP_UNINSTALL_PARTIAL_REMNANT',
      appDataLeft: true,
      warningDetail: '/srv/app-data/store/test-app',
    });
  });

  it('reports the remnant when the app folder deletion fails (no host path — folder is Hub-owned) (#907)', async () => {
    appFilesManager.deleteAppFolder.mockResolvedValue(false);

    const result = await command.execute(appUrn);

    expect(result).toEqual({
      success: true,
      message: `App ${appUrn} uninstalled, but its app folder could not be fully removed and may leave a remnant on disk.`,
      warningCode: 'APP_UNINSTALL_PARTIAL_REMNANT',
      appDataLeft: true,
    });
  });

  it('lists both remnants when the app folder AND app data deletion fail (#907)', async () => {
    appFilesManager.deleteAppFolder.mockResolvedValue(false);
    appFilesManager.deleteAppDataDirDetailed.mockResolvedValue({ removed: false, permissionDenied: false });

    const result = await command.execute(appUrn);

    expect(result).toEqual({
      success: true,
      message: `App ${appUrn} uninstalled, but its app folder and app data could not be fully removed and may leave a remnant on disk.`,
      warningCode: 'APP_UNINSTALL_PARTIAL_REMNANT',
      appDataLeft: true,
      warningDetail: '/srv/app-data/store/test-app',
    });
  });

  it('does not flag app data as a remnant when data deletion is skipped (deleteAllData=false)', async () => {
    appFilesManager.deleteAppDataDirDetailed.mockResolvedValue({ removed: false, permissionDenied: true }); // never called

    const preserveDataCommand = new UninstallAppCommand(makeModuleRef(), mock<Dockerode>(), false);

    const result = await preserveDataCommand.execute(appUrn);

    expect(result).toEqual({ success: true, message: `App ${appUrn} uninstalled successfully` });
    expect(appFilesManager.deleteAppDataDirDetailed).not.toHaveBeenCalled();
    expect(dockerService.removeAppDataDirAsRoot).not.toHaveBeenCalled();
  });

  // A later app with the same name, a reinstall or a new custom app, would start with the old overrides switched on (#2628).
  describe("the app's user config", () => {
    it('goes with Delete all data', async () => {
      const result = await command.execute(appUrn);

      expect(result).toEqual({ success: true, message: `App ${appUrn} uninstalled successfully` });
      expect(appFilesManager.deleteUserConfigDirDetailed).toHaveBeenCalledWith(appUrn);
      expect(dockerService.removeUserConfigDirAsRoot).not.toHaveBeenCalled();
    });

    it('stays when the data is kept, so a reinstall gets it back', async () => {
      const preserveDataCommand = new UninstallAppCommand(makeModuleRef(), mock<Dockerode>(), false);

      const result = await preserveDataCommand.execute(appUrn);

      expect(result).toEqual({ success: true, message: `App ${appUrn} uninstalled successfully` });
      expect(appFilesManager.deleteUserConfigDirDetailed).not.toHaveBeenCalled();
      expect(appFilesManager.deleteUserConfigDir).not.toHaveBeenCalled();
      expect(dockerService.removeUserConfigDirAsRoot).not.toHaveBeenCalled();
    });

    it('is emptied as root when the Hub may not delete a file in it, then removed by the Hub', async () => {
      appFilesManager.deleteUserConfigDirDetailed.mockResolvedValue({ removed: false, permissionDenied: true });

      const result = await command.execute(appUrn);

      expect(dockerService.removeUserConfigDirAsRoot).toHaveBeenCalledWith(appUrn, undefined);
      expect(appFilesManager.deleteUserConfigDir).toHaveBeenCalledWith(appUrn);
      expect(result).toEqual({ success: true, message: `App ${appUrn} uninstalled successfully` });
    });

    // Two root helpers of up to 30 minutes each would outlast the queue's wait for the reply.
    it("gives both root helpers the command's one time limit", async () => {
      appFilesManager.deleteAppDataDirDetailed.mockResolvedValue({ removed: false, permissionDenied: true });
      appFilesManager.deleteUserConfigDirDetailed.mockResolvedValue({ removed: false, permissionDenied: true });
      const deadline = AppCommandDeadline.after(60_000);

      await command.execute(appUrn, undefined, { signal: new AbortController().signal, setPhase: vi.fn(), deadline });

      expect(dockerService.removeAppDataDirAsRoot).toHaveBeenCalledWith(appUrn, deadline);
      expect(dockerService.removeUserConfigDirAsRoot).toHaveBeenCalledWith(appUrn, deadline);
    });

    it('is reported with its host path when even root cannot remove it', async () => {
      appFilesManager.deleteUserConfigDirDetailed.mockResolvedValue({ removed: false, permissionDenied: true });
      dockerService.removeUserConfigDirAsRoot.mockResolvedValue(false);

      const result = await command.execute(appUrn);

      expect(result).toEqual({
        success: true,
        message: `App ${appUrn} uninstalled, but its user config could not be fully removed and may leave a remnant on disk.`,
        warningCode: 'APP_UNINSTALL_PARTIAL_REMNANT',
        warningDetail: '/srv/user-config/store/test-app',
        // The data went, so its backups can go too.
        appDataLeft: false,
      });
    });

    it('is reported without asking root when the failure is not about permissions', async () => {
      appFilesManager.deleteUserConfigDirDetailed.mockResolvedValue({ removed: false, permissionDenied: false });

      const result = await command.execute(appUrn);

      expect(dockerService.removeUserConfigDirAsRoot).not.toHaveBeenCalled();
      expect(result).toMatchObject({ warningCode: 'APP_UNINSTALL_PARTIAL_REMNANT', warningDetail: '/srv/user-config/store/test-app' });
    });

    it('is named with the data when both are left and the page gets both paths, one per line', async () => {
      appFilesManager.deleteAppDataDirDetailed.mockResolvedValue({ removed: false, permissionDenied: false });
      appFilesManager.deleteUserConfigDirDetailed.mockResolvedValue({ removed: false, permissionDenied: false });

      const result = await command.execute(appUrn);

      expect(result).toEqual({
        success: true,
        message: `App ${appUrn} uninstalled, but its app data and user config could not be fully removed and may leave a remnant on disk.`,
        warningCode: 'APP_UNINSTALL_PARTIAL_REMNANT',
        warningDetail: '/srv/app-data/store/test-app\n/srv/user-config/store/test-app',
        appDataLeft: true,
      });
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('at /srv/app-data/store/test-app and /srv/user-config/store/test-app'));
    });

    it('is reported as left with its host path, not as a failed uninstall, when removing it throws', async () => {
      appFilesManager.deleteUserConfigDirDetailed.mockRejectedValue(new Error('EIO'));

      const result = await command.execute(appUrn);

      expect(result).toEqual({
        success: true,
        message: `App ${appUrn} uninstalled, but its user config could not be fully removed and may leave a remnant on disk.`,
        warningCode: 'APP_UNINSTALL_PARTIAL_REMNANT',
        warningDetail: '/srv/user-config/store/test-app',
        appDataLeft: false,
      });
      expect(logger.warn).toHaveBeenCalledWith(`Removing the user config of ${appUrn} failed: EIO`);
    });
  });

  it('continues uninstall when compose down fails and cleanup helpers remain non-fatal', async () => {
    appFilesManager.readPulledImages.mockResolvedValueOnce({ imageIds: [], imageTags: [] });
    dockerService.composeApp.mockRejectedValueOnce(new Error('compose failed'));

    const result = await command.execute(appUrn);

    expect(result).toEqual({ success: true, message: `App ${appUrn} uninstalled successfully` });
    expect(dockerService.removeAppImages).toHaveBeenCalledWith(appUrn, [], []);
    expect(dockerService.removeAppNetworks).toHaveBeenCalledWith(appUrn);
    expect(appFilesManager.deleteAppFolder).toHaveBeenCalledWith(appUrn);
  });

  it('looks for no container by label when compose down worked', async () => {
    await command.execute(appUrn);

    expect(dockerService.removeAppContainersByLabel).not.toHaveBeenCalled();
  });

  /*
   * An app whose folder an update deleted while its containers, made by an older Hub, went on running.
   * Compose is spawned from that folder and fails (`spawn docker ENOENT`). The uninstall used to say it
   * worked and leave the containers running and the database volume for the next install to pick up.
   */
  describe("with the app's folder gone", () => {
    beforeEach(() => {
      dockerService.composeApp.mockRejectedValue(Object.assign(new Error('spawn docker ENOENT'), { code: 'ENOENT' }));
    });

    it('removes its containers and volumes by their labels, then the rest as before', async () => {
      dockerService.removeAppContainersByLabel.mockResolvedValue({
        containers: ['wordpress_ci-marketplace-wordpress-1', 'wordpress_ci-marketplace-wordpress-db-1'],
        volumesInUse: [],
      });

      const result = await command.execute(appUrn);

      expect(result).toEqual({ success: true, message: `App ${appUrn} uninstalled successfully` });
      expect(dockerService.removeAppContainersByLabel).toHaveBeenCalledWith(appUrn, { removeVolumes: true });
      expect(dockerService.removeAppContainersByLabel.mock.invocationCallOrder[0]).toBeLessThan(
        traefikConfigService.regenerateTraefikConfig.mock.invocationCallOrder[0] ?? 0,
      );
      expect(appFilesManager.deleteAppFolder).toHaveBeenCalledWith(appUrn);
    });

    it('keeps the volumes when the data stays', async () => {
      command = new UninstallAppCommand(makeModuleRef(), mock<Dockerode>(), false);

      await command.execute(appUrn);

      expect(dockerService.removeAppContainersByLabel).toHaveBeenCalledWith(appUrn, { removeVolumes: false });
    });

    it('fails when Docker keeps a container, deleting none of its files and giving back none of its ports', async () => {
      dockerService.removeAppContainersByLabel.mockRejectedValue(new Error('Docker did not remove container wordpress-1 (conflict)'));

      const result = await command.execute(appUrn);

      expect(result.success).toBe(false);
      expect(result.message).toContain('wordpress-1');
      expect(appFilesManager.deleteAppFolder).not.toHaveBeenCalled();
      expect(appFilesManager.deleteAppDataDirDetailed).not.toHaveBeenCalled();
      expect(portManager.releaseAll).not.toHaveBeenCalled();
    });

    // Another project's container still uses the volume. `compose down -v` used to leave it and go on too.
    it('finishes and reports a volume Docker keeps in use as left behind', async () => {
      dockerService.removeAppContainersByLabel.mockResolvedValue({
        containers: ['wordpress_ci-marketplace-wordpress-db-1'],
        volumesInUse: ['wordpress_ci-marketplace_db_data'],
      });

      const result = await command.execute(appUrn);

      expect(result).toEqual({
        success: true,
        message: `App ${appUrn} uninstalled, but its Docker volumes could not be fully removed and may leave a remnant on disk.`,
        warningCode: 'APP_UNINSTALL_PARTIAL_REMNANT',
        // The data in the volume is still there, so its backups stay.
        appDataLeft: true,
      });
      expect(appFilesManager.deleteAppFolder).toHaveBeenCalledWith(appUrn);
      expect(appFilesManager.deleteAppDataDirDetailed).toHaveBeenCalledWith(appUrn);
      expect(portManager.releaseAll).toHaveBeenCalledWith(appUrn);
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('Docker kept wordpress_ci-marketplace_db_data'));
    });

    it('gives back its ports once its containers are gone', async () => {
      await command.execute(appUrn);

      expect(portManager.releaseAll).toHaveBeenCalledWith(appUrn);
      expect(dockerService.removeAppContainersByLabel.mock.invocationCallOrder[0]).toBeLessThan(
        portManager.releaseAll.mock.invocationCallOrder[0] ?? 0,
      );
    });
  });

  // apps.yml keeps a route to the starting page for each app router while the app's containers are
  // gone (CI-Hub#1944). A removed app must not keep it, so the routes are rebuilt after compose down.
  it('rebuilds the Traefik routes after compose down, so the removed app keeps none', async () => {
    await command.execute(appUrn);

    expect(traefikConfigService.regenerateTraefikConfig).toHaveBeenCalledTimes(1);
    expect(dockerService.composeApp.mock.invocationCallOrder[0]).toBeLessThan(
      traefikConfigService.regenerateTraefikConfig.mock.invocationCallOrder[0] ?? 0,
    );
  });

  it('rebuilds the Traefik routes even when compose down fails', async () => {
    dockerService.composeApp.mockRejectedValueOnce(new Error('compose failed'));

    await command.execute(appUrn);

    expect(traefikConfigService.regenerateTraefikConfig).toHaveBeenCalledTimes(1);
  });

  it('rebuilds the Traefik routes before the image and network cleanup, which can throw', async () => {
    dockerService.removeAppImages.mockRejectedValueOnce(new Error('image in use'));

    await command.execute(appUrn);

    expect(traefikConfigService.regenerateTraefikConfig).toHaveBeenCalledTimes(1);
  });

  it('still uninstalls when the Traefik routes cannot be rebuilt', async () => {
    // ModuleRef.get throws for a provider it cannot resolve.
    const moduleRef = makeModuleRef();
    const resolve = moduleRef.get as unknown as ReturnType<typeof vi.fn>;
    const fallback = resolve.getMockImplementation();
    resolve.mockImplementation((token: unknown) => {
      if (token === TraefikConfigService) throw new Error('Nest could not find TraefikConfigService element');
      return fallback?.(token);
    });
    command = new UninstallAppCommand(moduleRef, mock<Dockerode>(), true);

    const result = await command.execute(appUrn);

    expect(result).toEqual({ success: true, message: `App ${appUrn} uninstalled successfully` });
    expect(dockerService.removeAppNetworks).toHaveBeenCalledWith(appUrn);
    expect(appFilesManager.deleteAppFolder).toHaveBeenCalledWith(appUrn);
  });
});
