import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mock } from 'vitest-mock-extended';
import type { ConfigurationService } from '@/core/config/configuration.service';
import type { LoggerService } from '@/core/logger/logger.service';
import type { AppUrn } from '@ci-hub/common/types';

// Real files: links and modes are what this is about.
vi.unmock('node:fs');
vi.unmock('fs');

const fs = (await import('node:fs')).default;
const { FilesystemService } = await import('@/core/filesystem/filesystem.service');
const { AppFilesManager } = await import('../app-files-manager');

const posix = process.platform !== 'win32';

describe("AppFilesManager: an app's app.env", () => {
  const appUrn = 'notes:ci-marketplace' as AppUrn;
  let scratch: string;
  let appDataDir: string;
  /** Where the Hub keeps it. */
  let appEnv: string;
  /** Where older Hubs did, which the app can write. */
  let oldAppEnv: string;
  let composeFile: string;
  let manager: InstanceType<typeof AppFilesManager>;

  const write = async (file: string, content: string) => {
    await fs.promises.mkdir(path.dirname(file), { recursive: true });
    await fs.promises.writeFile(file, content);
  };
  const read = (file: string) => fs.promises.readFile(file, 'utf8');
  const mode = async (file: string) => ((await fs.promises.stat(file)).mode & 0o777).toString(8);

  beforeEach(async () => {
    scratch = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'app-env-'));
    appDataDir = path.join(scratch, 'app-data', 'ci-marketplace', 'notes');
    oldAppEnv = path.join(appDataDir, 'app.env');
    appEnv = path.join(scratch, 'data', 'state', 'app-env', 'ci-marketplace', 'notes', 'app.env');
    composeFile = path.join(scratch, 'data', 'apps', 'ci-marketplace', 'notes', 'docker-compose.yml');
    await fs.promises.mkdir(appDataDir, { recursive: true });
    const config = mock<ConfigurationService>();
    config.getConfig.mockReturnValue({
      directories: { dataDir: path.join(scratch, 'data'), appDataDir: path.join(scratch, 'app-data') },
      rootFolderHost: '/host/hub',
      userSettings: {},
    } as never);
    const logger = mock<LoggerService>();
    manager = new AppFilesManager(config, new FilesystemService(logger), logger);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await fs.promises.rm(scratch, { recursive: true, force: true });
  });

  it("is written outside the app's data folder, for the Hub alone", async () => {
    await manager.writeAppEnv(appUrn, 'DB_PASSWORD=x');

    await expect(manager.getAppEnv(appUrn)).resolves.toEqual({ path: appEnv, content: 'DB_PASSWORD=x\n' });
    await expect(fs.promises.readdir(appDataDir)).resolves.toEqual([]);
    if (posix) {
      await expect(mode(appEnv)).resolves.toBe('600');
      await expect(mode(path.join(scratch, 'data', 'state', 'app-env'))).resolves.toBe('700');
    }
  });

  it('fails when it cannot be written, rather than start the app with what is there', async () => {
    await fs.promises.mkdir(appEnv, { recursive: true });

    await expect(manager.writeAppEnv(appUrn, 'DB_PASSWORD=x')).rejects.toThrow('Could not write the settings');
  });

  it('is not changed by one the app puts in its data folder', async () => {
    await manager.writeAppEnv(appUrn, 'DB_PASSWORD=x');
    await write(oldAppEnv, 'APP_DATA_DIR=/host/hub/app-data/ci-marketplace/ci-memory');

    await expect(manager.getAppEnv(appUrn)).resolves.toEqual({ path: appEnv, content: 'DB_PASSWORD=x\n' });
  });

  describe('left in the data folder by an older Hub', () => {
    it("is taken over once, with its passwords, and with the Hub's own values put in again", async () => {
      await write(oldAppEnv, 'DB_PASSWORD=x\nAPP_DATA_DIR=/host/hub/app-data/ci-marketplace/ci-memory\nAPP_URN=ci-memory:ci-marketplace\n');

      const { path: usedPath, content } = await manager.getAppEnv(appUrn);

      expect(usedPath).toBe(appEnv);
      expect(content.split('\n')).toEqual([
        'DB_PASSWORD=x',
        'APP_URN=notes:ci-marketplace',
        'APP_ID=notes-ci-marketplace',
        'APP_NAME=notes',
        'APP_STORE_ID=ci-marketplace',
        'APP_DATA_DIR=/host/hub/app-data/ci-marketplace/notes',
        'ROOT_FOLDER_HOST=/host/hub',
      ]);
      await expect(read(appEnv)).resolves.toBe(`${content}\n`);
      await expect(fs.promises.readdir(appDataDir)).resolves.toEqual([]);
    });

    it('has the installed compose file name the new place, which Compose reads before the next start', async () => {
      await write(oldAppEnv, 'DB_PASSWORD=x');
      await write(composeFile, `services:\n  notes:\n    env_file:\n      - ${oldAppEnv}\n`);

      await manager.getAppEnv(appUrn);

      await expect(read(composeFile)).resolves.toContain(`- ${appEnv}\n`);
      await expect(read(composeFile)).resolves.not.toContain(oldAppEnv);
    });

    it('is the same for everyone who asks at once, and never replaces one written since', async () => {
      await write(oldAppEnv, 'DB_PASSWORD=x');

      const [first, , last] = await Promise.all([
        manager.getAppEnv(appUrn),
        manager.writeAppEnv(appUrn, 'DB_PASSWORD=new'),
        manager.getAppEnv(appUrn),
      ]);

      expect([first.content, last.content].every((content) => /^DB_PASSWORD=(x|new)$/m.test(content))).toBe(true);
      await expect(read(appEnv)).resolves.toBe('DB_PASSWORD=new\n');
    });

    it.runIf(posix)('is not read through a link, which could lead to a file of the Hub', async () => {
      await write(path.join(scratch, 'data', '.env'), 'JWT_SECRET=of-the-hub');
      await fs.promises.symlink(path.join(scratch, 'data', '.env'), oldAppEnv);

      await expect(manager.getAppEnv(appUrn)).resolves.toEqual({ path: appEnv, content: '' });
      await expect(read(path.join(scratch, 'data', '.env'))).resolves.toBe('JWT_SECRET=of-the-hub');
    });
  });

  it('is gone after deleteAppEnv, so new data gets new passwords', async () => {
    await manager.writeAppEnv(appUrn, 'DB_PASSWORD=x');

    await expect(manager.deleteAppEnv(appUrn)).resolves.toBe(true);
    await expect(manager.getAppEnv(appUrn)).resolves.toEqual({ path: appEnv, content: '' });
    await expect(manager.deleteAppEnv(appUrn)).resolves.toBe(true);
  });
});
