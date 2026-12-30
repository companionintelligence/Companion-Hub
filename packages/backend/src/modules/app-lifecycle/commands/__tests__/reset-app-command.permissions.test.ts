import os from 'node:os';
import path from 'node:path';
import type { ModuleRef } from '@nestjs/core';
import type Dockerode from 'dockerode';
import { mock } from 'vitest-mock-extended';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ConfigurationService } from '@/core/config/configuration.service';
import { LoggerService } from '@/core/logger/logger.service';
import { AppHelpers } from '@/modules/apps/app.helpers';
import { DockerService } from '@/modules/docker/docker.service';
import { EnvUtils } from '@/modules/env/env.utils';
import { MarketplaceService } from '@/modules/marketplace/marketplace.service';
import { AppCommandDeadline } from '@/common/helpers/app-command-deadline';
import type { AppUrn } from '@ci-hub/common/types';

// Real files with real permission bits: the suite's memfs mock cannot refuse a delete, which is how a
// reset that left a root container's data in place and still said "reset successfully" went unnoticed.
vi.unmock('node:fs');
vi.unmock('fs');

const fs = (await import('node:fs')).default;
const { FilesystemService } = await import('@/core/filesystem/filesystem.service');
const { AppFilesManager } = await import('@/modules/apps/app-files-manager');
const { ResetAppCommand } = await import('../reset-app-command');

// root ignores permission bits and Windows has none to speak of; there the Hub can delete anything.
const canEnforcePermissions = process.platform !== 'win32' && typeof process.getuid === 'function' && process.getuid() !== 0;

/** Give the owner back write access everywhere under `dir`, as root would not need, so it can be deleted. */
async function loosen(dir: string): Promise<void> {
  const stat = await fs.promises.lstat(dir).catch(() => null);
  if (!stat?.isDirectory()) return;
  await fs.promises.chmod(dir, 0o755).catch(() => undefined);
  for (const name of await fs.promises.readdir(dir).catch(() => [] as string[])) {
    await loosen(path.join(dir, name));
  }
}

/*
 * After a first Reset, Uptime Kuma's container (it runs as root) re-creates `data/` as root:root 755
 * with `kuma.db` in it. The Hub, a plain user on a native Linux host, cannot delete that, so the next
 * Reset kept the old database and still reported success. A folder the test cannot write stands in
 * for the root-owned one.
 */
describe.skipIf(!canEnforcePermissions)('ResetAppCommand on data the Hub cannot delete', () => {
  const appUrn = 'uptime-kuma:ci-marketplace' as AppUrn;
  let scratch: string;
  let appDataDir: string;
  let docker: ReturnType<typeof mock<DockerService>>;
  let marketplace: ReturnType<typeof mock<MarketplaceService>>;
  let appHelpers: ReturnType<typeof mock<AppHelpers>>;
  let command: InstanceType<typeof ResetAppCommand>;
  let appFilesManager: InstanceType<typeof AppFilesManager>;

  const kumaDb = () => path.join(appDataDir, 'data', 'kuma.db');

  beforeEach(async () => {
    scratch = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'reset-'));
    appDataDir = path.join(scratch, 'app-data', 'ci-marketplace', 'uptime-kuma');
    await fs.promises.mkdir(path.join(appDataDir, 'data', 'docker-tls'), { recursive: true });
    await fs.promises.writeFile(kumaDb(), 'monitors and users');
    await fs.promises.writeFile(path.join(appDataDir, 'data', 'docker-tls', 'ca.pem'), 'cert');
    await fs.promises.chmod(path.join(appDataDir, 'data', 'docker-tls'), 0o555);
    await fs.promises.chmod(path.join(appDataDir, 'data'), 0o555);

    const logger = mock<LoggerService>();
    const configuration = mock<ConfigurationService>();
    configuration.getConfig.mockReturnValue({
      directories: { dataDir: path.join(scratch, 'data'), appDataDir: path.join(scratch, 'app-data') },
    } as never);
    const filesystem = new FilesystemService(logger);
    appFilesManager = new AppFilesManager(configuration, filesystem, logger);
    docker = mock<DockerService>();
    marketplace = mock<MarketplaceService>();
    appHelpers = mock<AppHelpers>();

    const services = new Map<unknown, unknown>([
      [LoggerService, logger],
      [AppFilesManager, appFilesManager],
      [DockerService, docker],
      [MarketplaceService, marketplace],
      [AppHelpers, appHelpers],
      [EnvUtils, new EnvUtils()],
      [FilesystemService, filesystem],
    ]);
    const moduleRef = mock<ModuleRef>();
    moduleRef.get.mockImplementation(((token: unknown) => services.get(token)) as never);

    command = new ResetAppCommand(moduleRef, {} as Dockerode);
    (command as unknown as { ensureAppDir: () => Promise<void> }).ensureAppDir = vi.fn().mockResolvedValue(undefined);
  });

  afterEach(async () => {
    await loosen(scratch);
    await fs.promises.rm(scratch, { recursive: true, force: true });
  });

  it('empties it through the root helper, so the app really starts over', async () => {
    // What `find /target -mindepth 1 -delete` does as root: the contents go, the folder stays.
    docker.removeAppDataDirAsRoot.mockImplementation(async () => {
      await loosen(appDataDir);
      for (const name of await fs.promises.readdir(appDataDir)) {
        await fs.promises.rm(path.join(appDataDir, name), { recursive: true, force: true });
      }
      return true;
    });

    const result = await command.execute(appUrn, {});

    expect(result).toEqual({ success: true, message: `App ${appUrn} reset successfully` });
    expect(docker.removeAppDataDirAsRoot).toHaveBeenCalledWith(appUrn, expect.any(AppCommandDeadline));
    await expect(fs.promises.access(kumaDb())).rejects.toThrow();
    await expect(fs.promises.readdir(appDataDir)).resolves.toEqual([]);
  });

  // Docker would otherwise create `data/` as root again when the app starts, and every later reset,
  // restore or backup of it would need the root helper.
  it('makes the bind-mount folders again as the Hub, so the next reset needs no root helper', async () => {
    const installed = path.join(scratch, 'data', 'apps', 'ci-marketplace', 'uptime-kuma');
    await fs.promises.mkdir(installed, { recursive: true });
    await fs.promises.writeFile(
      path.join(installed, 'docker-compose.json'),
      JSON.stringify({
        schemaVersion: 2,
        services: [
          {
            name: 'uptime-kuma',
            image: 'louislam/uptime-kuma:2',
            isMain: true,
            internalPort: 3001,
            volumes: [{ hostPath: '${APP_DATA_DIR}/data', containerPath: '/app/data' }],
          },
        ],
      }),
    );
    docker.removeAppDataDirAsRoot.mockImplementation(async () => {
      await loosen(appDataDir);
      for (const name of await fs.promises.readdir(appDataDir)) {
        await fs.promises.rm(path.join(appDataDir, name), { recursive: true, force: true });
      }
      return true;
    });

    await expect(command.execute(appUrn, {})).resolves.toMatchObject({ success: true });

    const data = await fs.promises.stat(path.join(appDataDir, 'data'));
    expect(data.isDirectory()).toBe(true);
    expect(data.uid).toBe(process.getuid?.());

    // What the app writes into a folder the Hub owns, the Hub can delete itself.
    await fs.promises.writeFile(kumaDb(), 'written after the reset');
    docker.removeAppDataDirAsRoot.mockClear();
    await expect(command.execute(appUrn, {})).resolves.toMatchObject({ success: true });
    expect(docker.removeAppDataDirAsRoot).not.toHaveBeenCalled();
    await expect(fs.promises.access(kumaDb())).rejects.toThrow();
  });

  it('says the reset failed, rather than that it worked, when the helper cannot remove the data either', async () => {
    docker.removeAppDataDirAsRoot.mockResolvedValue(false);

    const result = await command.execute(appUrn, {});

    expect(result.success).toBe(false);
    expect(result.message).toContain(`Could not delete the data of ${appUrn}, so it was not reset`);
    await expect(fs.promises.readFile(kumaDb(), 'utf8')).resolves.toBe('monitors and users');
  });

  // The containers are already down by then, and the Hub's own app.env went with the part of the data
  // it could delete. Without it the app could not even be started again until the next Start rewrote it.
  it('says the reset ran out of time when the root delete uses up its budget', async () => {
    process.env.CI_HUB_PRIVILEGED_HELPER_BUDGET_SECONDS = '1';
    docker.removeAppDataDirAsRoot.mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 1_100));
      return false;
    });

    try {
      const result = await command.execute(appUrn, {});

      expect(result.success).toBe(false);
      expect(result.message).toContain(`Could not delete the data of ${appUrn} in the 1 second a reset has for it`);
    } finally {
      delete process.env.CI_HUB_PRIVILEGED_HELPER_BUDGET_SECONDS;
    }
  });

  it('puts back what a Start needs when it could not delete the data', async () => {
    docker.removeAppDataDirAsRoot.mockResolvedValue(false);
    await fs.promises.writeFile(path.join(appDataDir, 'app.env'), 'OLD=1\n');

    await command.execute(appUrn, {});

    // Once before the containers go down, once again after the failed delete took the old one.
    expect(appHelpers.generateEnvFile).toHaveBeenCalledTimes(2);
    expect(appHelpers.generateEnvFile.mock.invocationCallOrder[1]).toBeGreaterThan(
      docker.removeAppDataDirAsRoot.mock.invocationCallOrder[0] as number,
    );
  });

  it('does not call the helper when the Hub can delete the data itself', async () => {
    await loosen(appDataDir);
    // As the real one: a password the app has is kept.
    appHelpers.generateEnvFile.mockImplementation(async () => {
      const { content } = await appFilesManager.getAppEnv(appUrn);
      if (!content) await appFilesManager.writeAppEnv(appUrn, "API_KEY='s3$cret #1'");
      return [];
    });
    await appFilesManager.writeAppEnv(appUrn, 'API_KEY=of-the-deleted-data');

    const result = await command.execute(appUrn, {});

    expect(result.success).toBe(true);
    // The store's files are filled in with the secret the app gets, not its quoted text in app.env.
    expect(marketplace.copyDataDir).toHaveBeenCalledWith(appUrn, new Map([['API_KEY', 's3$cret #1']]));
    expect(docker.removeAppDataDirAsRoot).not.toHaveBeenCalled();
    await expect(fs.promises.access(kumaDb())).rejects.toThrow();
  });
});
