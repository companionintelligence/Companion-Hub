import { beforeEach, describe, expect, it, vi } from 'vitest';
import { LoggerService } from '@/core/logger/logger.service';
import { AppFilesManager } from '@/modules/apps/app-files-manager';
import { AppHelpers } from '@/modules/apps/app.helpers';
import { DockerService } from '@/modules/docker/docker.service';
import { TraefikConfigService } from '@/modules/docker/traefik-config.service';
import type { AppUrn } from '@ci-hub/common/types';
import { StopAppCommand } from '../stop-app-command';

describe('StopAppCommand', () => {
  const appUrn = 'ci-openclaw:ci-marketplace' as AppUrn;
  let command: StopAppCommand;
  let dockerService: {
    composeApp: ReturnType<typeof vi.fn>;
    removeAppContainersByLabel: ReturnType<typeof vi.fn>;
    removeAppNetworks: ReturnType<typeof vi.fn>;
  };
  let appFilesManager: { getInstalledAppInfo: ReturnType<typeof vi.fn> };
  let traefikConfigService: { regenerateTraefikConfig: ReturnType<typeof vi.fn> };

  beforeEach(() => {
    dockerService = {
      composeApp: vi.fn().mockResolvedValue(undefined),
      removeAppContainersByLabel: vi.fn().mockResolvedValue({ containers: [], volumesInUse: [] }),
      removeAppNetworks: vi.fn().mockResolvedValue(undefined),
    };
    appFilesManager = { getInstalledAppInfo: vi.fn().mockResolvedValue({ id: 'ci-openclaw' }) };
    traefikConfigService = { regenerateTraefikConfig: vi.fn().mockResolvedValue(undefined) };
    const services = new Map<unknown, unknown>([
      [LoggerService, { info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() }],
      [AppFilesManager, appFilesManager],
      [DockerService, dockerService],
      [AppHelpers, { generateEnvFile: vi.fn().mockResolvedValue(undefined) }],
      [TraefikConfigService, traefikConfigService],
    ]);
    const moduleRef = { get: (token: unknown) => services.get(token) };
    command = new StopAppCommand(moduleRef as never, {} as never);
  });

  /*
   * An app installed from a listing that nested one folder inside another it can write to, before the
   * Hub refused that. Its compose is written only to run `down`, so the nesting doesn't stop the stop;
   * the next start checks the mounts again.
   */
  it("writes the app's compose for its teardown only, then takes it down", async () => {
    const ensureAppDir = vi.fn().mockResolvedValue(undefined);
    (command as unknown as { ensureAppDir: typeof ensureAppDir }).ensureAppDir = ensureAppDir;

    const result = await command.execute(appUrn, { exposureMode: 'local' } as never);

    expect(result.success).toBe(true);
    expect(ensureAppDir).toHaveBeenCalledWith(appUrn, expect.anything(), { createVolumeDirs: false, forTeardown: true });
    expect(dockerService.composeApp).toHaveBeenCalledWith(appUrn, 'down --remove-orphans');
    expect(dockerService.removeAppContainersByLabel).not.toHaveBeenCalled();
  });

  /*
   * An app whose folder an update deleted while its containers, made by an older Hub, went on
   * running. Compose has nothing to run `down` from. The stop used to say it worked anyway.
   */
  describe("with the app's folder gone", () => {
    beforeEach(() => {
      appFilesManager.getInstalledAppInfo.mockResolvedValue(null);
    });

    it('takes its containers down by their labels and rebuilds the routes', async () => {
      dockerService.removeAppContainersByLabel.mockResolvedValue({
        containers: ['wordpress_ci-marketplace-wordpress-1', 'wordpress_ci-marketplace-wordpress-db-1'],
        volumesInUse: [],
      });

      const result = await command.execute(appUrn, { exposureMode: 'cloudflare' } as never);

      expect(result).toEqual({ success: true, message: `App ${appUrn} stopped successfully` });
      expect(dockerService.removeAppContainersByLabel).toHaveBeenCalledWith(appUrn);
      expect(dockerService.composeApp).not.toHaveBeenCalled();
      expect(dockerService.removeAppNetworks).toHaveBeenCalledWith(appUrn);
      expect(traefikConfigService.regenerateTraefikConfig).toHaveBeenCalledTimes(1);
      expect(dockerService.removeAppContainersByLabel.mock.invocationCallOrder[0]).toBeLessThan(
        traefikConfigService.regenerateTraefikConfig.mock.invocationCallOrder[0] ?? 0,
      );
    });

    it('fails when Docker keeps a container, so the app does not read Stopped while it runs', async () => {
      dockerService.removeAppContainersByLabel.mockRejectedValue(new Error('Docker did not remove container wordpress-1 (conflict)'));

      const result = await command.execute(appUrn, { exposureMode: 'cloudflare' } as never);

      expect(result.success).toBe(false);
      expect(result.message).toContain('wordpress-1');
    });

    it('still stops when a network of the app stays behind', async () => {
      dockerService.removeAppContainersByLabel.mockResolvedValue({ containers: ['wordpress-1'], volumesInUse: [] });
      dockerService.removeAppNetworks.mockRejectedValue(new Error('network in use'));

      const result = await command.execute(appUrn, { exposureMode: 'local' } as never);

      expect(result.success).toBe(true);
      expect(traefikConfigService.regenerateTraefikConfig).toHaveBeenCalledTimes(1);
    });

    it('has nothing to do when no container is left either', async () => {
      const result = await command.execute(appUrn, { exposureMode: 'cloudflare' } as never);

      expect(result.success).toBe(true);
      expect(dockerService.removeAppContainersByLabel).toHaveBeenCalledWith(appUrn);
      expect(traefikConfigService.regenerateTraefikConfig).not.toHaveBeenCalled();
    });
  });
});
