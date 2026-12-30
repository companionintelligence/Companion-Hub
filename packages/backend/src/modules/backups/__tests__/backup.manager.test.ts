import fs from 'node:fs';
import path from 'node:path';
import { mock, type MockProxy } from 'vitest-mock-extended';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AppUrn } from '@ci-hub/common/types';
import { ArchiveService } from '@/core/archive/archive.service';
import { ConfigurationService } from '@/core/config/configuration.service';
import { FilesystemService } from '@/core/filesystem/filesystem.service';
import { LoggerService } from '@/core/logger/logger.service';
import { appEnvPath } from '@/common/helpers/app-env-file';
import { AppFilesManager } from '@/modules/apps/app-files-manager';
import type { AppVolumeArchiveService } from '@/modules/docker/app-volume-archive.service';
import type { DockerService } from '@/modules/docker/docker.service';
import { BackupManager } from '../backup.manager';

describe('BackupManager.enforceRetentionAllApps', () => {
  let manager: BackupManager;
  let filesystem: MockProxy<FilesystemService>;

  // Backups are laid out `backups/<appStoreId>/<appName>`, but an app URN is the inverse
  // order — `<appName>:<appStoreId>` (see extractAppUrn). Composing the URN in directory
  // order silently inverted the halves, so every lookup resolved to a path that never
  // exists and this sweep pruned nothing at all.
  const dataDir = '/data';
  const store = 'ci-marketplace';
  const app = 'plane';

  beforeEach(() => {
    vi.restoreAllMocks();
    vi.spyOn(fs, 'existsSync').mockReturnValue(true);

    const config = mock<ConfigurationService>();
    config.get.mockImplementation((key: string) => {
      if (key === 'directories') return { dataDir } as never;
      if (key === 'userSettings') return { maxBackups: 2 } as never;
      return undefined as never;
    });

    filesystem = mock<FilesystemService>();
    // The sweep walks backups/ -> <store>/ -> <app>/
    filesystem.listFiles.mockImplementation(async (dir: string) => {
      if (dir === `${dataDir}/backups`) return [store];
      if (dir === `${dataDir}/backups/${store}`) return [app];
      // Archives, only under the CORRECT store/app path.
      if (dir === `${dataDir}/backups/${store}/${app}`) {
        return ['plane-1000.tar.gz', 'plane-2000.tar.gz', 'plane-3000.tar.gz', 'plane-4000.tar.gz'];
      }
      return [];
    });
    filesystem.getStats.mockImplementation(
      async (p: string) =>
        ({
          isDirectory: () => !p.endsWith('.tar.gz'),
          size: 10,
          mtime: new Date(Number(p.match(/-(\d+)\.tar\.gz$/)?.[1] ?? 0)),
        }) as never,
    );
    // Only the correctly-ordered path exists; an inverted URN must resolve to a miss.
    filesystem.pathExists.mockImplementation(async (p: string) => p.startsWith(`${dataDir}/backups/${store}/${app}`));
    filesystem.getSafeFilePath.mockImplementation((p: string) => p);
    filesystem.removeFile.mockResolvedValue(undefined as never);

    manager = new BackupManager(
      mock<ArchiveService>(),
      mock<LoggerService>(),
      config,
      filesystem,
      mock<AppFilesManager>(),
      mock<AppVolumeArchiveService>(),
      mock<DockerService>(),
    );
    manager.onApplicationShutdown(); // stop the constructor's weekly interval
  });

  it('derives the app URN in URN order, not directory order, so the sweep actually finds the backups', async () => {
    const listSpy = vi.spyOn(manager, 'listBackupsByAppId');

    await manager.enforceRetentionAllApps();

    // Directory order would yield `ci-marketplace:plane`, which resolves to
    // backups/plane/ci-marketplace — a path that never exists — making the sweep a no-op.
    expect(listSpy).toHaveBeenCalledWith(`${app}:${store}`);
    await expect(listSpy.mock.results[0]?.value).resolves.toHaveLength(4);
  });

  // The pre-update snapshots live beside the backups, under backups/.pre-update-snapshots/<store>/<app>/<id>.
  // Read as an app store, that folder would turn every snapshot id into an "app" and the sweep would go
  // looking for archives in folders that are not backups.
  it('does not read the pre-update snapshot folder as an app store', async () => {
    const baseList = filesystem.listFiles.getMockImplementation() as (dir: string) => Promise<string[]>;
    filesystem.listFiles.mockImplementation(async (dir: string) => {
      if (dir === `${dataDir}/backups`) return ['.pre-update-snapshots', store];
      if (dir === `${dataDir}/backups/.pre-update-snapshots`) return [store];
      return baseList(dir);
    });
    const listSpy = vi.spyOn(manager, 'listBackupsByAppId');

    await manager.enforceRetentionAllApps();

    expect(filesystem.listFiles).not.toHaveBeenCalledWith(`${dataDir}/backups/.pre-update-snapshots`);
    expect(listSpy).toHaveBeenCalledTimes(1);
    expect(listSpy).toHaveBeenCalledWith(`${app}:${store}`);
  });

  it('prunes only the archives beyond maxBackups, keeping the newest', async () => {
    await manager.enforceRetentionAllApps();

    // maxBackups = 2, so the two OLDEST of the four are removed.
    const removed = filesystem.removeFile.mock.calls.map(([p]) => String(p).split('/').pop()).sort();
    expect(removed).toEqual(['plane-1000.tar.gz', 'plane-2000.tar.gz']);
  });
});

describe('BackupManager.getAppBackupsHostDir', () => {
  const build = (rootFolderHost: unknown) => {
    const config = mock<ConfigurationService>();
    config.get.mockImplementation((key: string) => {
      if (key === 'rootFolderHost') return rootFolderHost as never;
      if (key === 'directories') return { dataDir: '/data' } as never;
      return undefined as never;
    });

    const manager = new BackupManager(
      mock<ArchiveService>(),
      mock<LoggerService>(),
      config,
      mock<FilesystemService>(),
      mock<AppFilesManager>(),
      mock<AppVolumeArchiveService>(),
      mock<DockerService>(),
    );
    manager.onApplicationShutdown();
    return manager;
  };

  it('maps the URN onto the host backups directory in directory order', () => {
    // Host path, never the in-container /data one — it is pasted into a `sudo rm`.
    // Backups deliberately hang off ROOT_FOLDER_HOST rather than the app-data base,
    // which the operator can relocate independently via CI_HUB_APP_DATA_PATH.
    expect(build('/srv/hub').getAppBackupsHostDir('plane:ci-marketplace')).toBe('/srv/hub/backups/ci-marketplace/plane');
  });

  it('keeps Windows separators consistent for a drive-letter host root', () => {
    expect(build('C:\\hub').getAppBackupsHostDir('plane:ci-marketplace')).toBe('C:\\hub\\backups\\ci-marketplace\\plane');
  });

  it('returns undefined rather than throwing when the host root is unusable', () => {
    // Best-effort guidance: a misconfigured root must degrade to a generic warning,
    // never turn an otherwise-successful uninstall into a failure.
    expect(build('relative/path').getAppBackupsHostDir('plane:ci-marketplace')).toBeUndefined();
    expect(build('').getAppBackupsHostDir('plane:ci-marketplace')).toBeUndefined();
    expect(build(undefined).getAppBackupsHostDir('plane:ci-marketplace')).toBeUndefined();
  });
});

describe('BackupManager.uploadBackup', () => {
  const dataDir = '/data';
  let manager: BackupManager;
  let filesystem: MockProxy<FilesystemService>;

  beforeEach(() => {
    const config = mock<ConfigurationService>();
    config.get.mockImplementation((key: string) => (key === 'directories' ? ({ dataDir } as never) : (undefined as never)));
    filesystem = mock<FilesystemService>();
    filesystem.createDirectory.mockResolvedValue(true);
    filesystem.writeBinaryFile.mockResolvedValue(true);
    filesystem.restrictToOwner.mockResolvedValue(true);
    manager = new BackupManager(
      mock<ArchiveService>(),
      mock<LoggerService>(),
      config,
      filesystem,
      mock<AppFilesManager>(),
      mock<AppVolumeArchiveService>(),
      mock<DockerService>(),
    );
    manager.onApplicationShutdown();
  });

  it('refuses a name that is already taken with a translatable 409, not a bare 500', async () => {
    filesystem.pathExists.mockResolvedValue(true);

    const failure = await manager.uploadBackup('app:store' as never, 'taken.tar.gz', Buffer.from('x')).catch((error) => error);

    expect(failure).toMatchObject({ message: 'APP_BACKUP_UPLOAD_ALREADY_EXISTS', status: 409 });
    expect(filesystem.writeBinaryFile).not.toHaveBeenCalled();
  });

  it('writes a new backup', async () => {
    filesystem.pathExists.mockResolvedValue(false);

    await expect(manager.uploadBackup('app:store' as never, 'fresh.tar.gz', Buffer.from('x'))).resolves.toBeUndefined();

    expect(filesystem.writeBinaryFile).toHaveBeenCalledWith('/data/backups/store/app/fresh.tar.gz', expect.any(Buffer));
  });

  it('makes an uploaded backup owner-only, as one the Hub makes itself is', async () => {
    filesystem.pathExists.mockResolvedValue(false);

    await manager.uploadBackup('app:store' as never, 'fresh.tar.gz', Buffer.from('x'));

    expect(filesystem.restrictToOwner).toHaveBeenCalledWith('/data/backups/store/app/fresh.tar.gz');
    expect(filesystem.restrictToOwner.mock.invocationCallOrder[0]).toBeGreaterThan(filesystem.writeBinaryFile.mock.invocationCallOrder[0]);
  });

  it('does not keep an uploaded backup it could not make owner-only', async () => {
    filesystem.pathExists.mockResolvedValue(false);
    filesystem.restrictToOwner.mockResolvedValue(false);

    await expect(manager.uploadBackup('app:store' as never, 'fresh.tar.gz', Buffer.from('x'))).rejects.toThrow('owner-only');

    expect(filesystem.removeFile).toHaveBeenCalledWith('/data/backups/store/app/fresh.tar.gz');
  });
});

/**
 * On a Windows Hub the app-data folder cannot carry file ownership, so most apps keep their database
 * in a named Docker volume instead of the data folder, and a backup of the folders alone left it out.
 * These run the real BackupManager and FilesystemService over the in-memory filesystem. `tar` and
 * Docker are stand-ins that keep what they are given, so a test can say what went into the archive
 * and what came back out of it.
 */
describe('BackupManager: named Docker volumes', () => {
  const appUrn = 'wordpress:ci-marketplace' as AppUrn;
  const database = 'wordpress_ci-marketplace_data-mariadb';
  const appDataDir = path.join('/app-data', 'ci-marketplace', 'wordpress');
  const appInstalledDir = path.join('/data', 'apps', 'ci-marketplace', 'wordpress');
  const userConfigDir = path.join('/data', 'user-config', 'ci-marketplace', 'wordpress');
  const backupDir = path.join('/data', 'backups', 'ci-marketplace', 'wordpress');
  const appEnv = appEnvPath('/data', 'ci-marketplace', 'wordpress');
  const readAppEnv = () => fs.promises.readFile(appEnv, 'utf8');
  const writeAppEnv = (content: string) => fs.promises.writeFile(appEnv, content);

  let manager: BackupManager;
  let archive: MockProxy<ArchiveService>;
  let appVolumes: MockProxy<AppVolumeArchiveService>;
  /** The Docker volumes on the engine, by name: the key compose gave each one, and its files. */
  let engine: Map<string, { key: string; files: Record<string, string> }>;
  /** What was in the folder `tar` was last asked to archive, at that moment. */
  let archived: Record<string, string | null>;

  /** Every file (with its text) and folder (`null`) under `root`, by its path relative to `root`. */
  const readTree = async (root: string) => {
    const tree: Record<string, string | null> = {};
    const walk = async (dir: string) => {
      for (const entry of await fs.promises.readdir(dir, { withFileTypes: true })) {
        const full = path.join(dir, String(entry.name));
        const relative = path.relative(root, full).split(path.sep).join('/');
        if (entry.isDirectory()) {
          tree[`${relative}/`] = null;
          await walk(full);
        } else {
          tree[relative] = await fs.promises.readFile(full, 'utf8');
        }
      }
    };
    await walk(root);
    return tree;
  };

  const writeTree = async (root: string, tree: Record<string, string | null>) => {
    for (const [relative, content] of Object.entries(tree)) {
      const target = path.join(root, relative);
      if (content === null) {
        await fs.promises.mkdir(target, { recursive: true });
      } else {
        await fs.promises.mkdir(path.dirname(target), { recursive: true });
        await fs.promises.writeFile(target, content);
      }
    }
  };

  beforeEach(async () => {
    for (const [dir, file, content] of [
      [appDataDir, 'posts.txt', 'hello'],
      [path.dirname(appEnv), 'app.env', 'DB_PASSWORD=secret'],
      [appInstalledDir, 'docker-compose.yml', 'services: {}'],
      [userConfigDir, 'app.env', 'EXTRA=1'],
    ] as const) {
      await fs.promises.mkdir(dir, { recursive: true });
      await fs.promises.writeFile(path.join(dir, file), content);
    }

    const config = mock<ConfigurationService>();
    config.get.mockImplementation((key: string) => (key === 'directories' ? ({ dataDir: '/data' } as never) : ({ maxBackups: 0 } as never)));
    config.getConfig.mockReturnValue({
      directories: { dataDir: '/data', appDataDir: '/app-data' },
      rootFolderHost: '/opt/hub',
      userSettings: {},
    } as never);

    const filesystem = new FilesystemService(mock<LoggerService>());
    const appFilesManager = new AppFilesManager(config, filesystem, mock<LoggerService>());
    let temps = 0;
    vi.spyOn(filesystem, 'createTempDirectory').mockImplementation(async () => {
      const dir = path.join('/data', 'tmp', `work-${++temps}`);
      await fs.promises.mkdir(dir, { recursive: true });
      return dir;
    });

    // `tar` writes the folder it is given as JSON, so the archive holds exactly what the folder did.
    archived = {};
    archive = mock<ArchiveService>();
    archive.createTarGz.mockImplementation(async (sourceDir, destinationFile) => {
      archived = await readTree(sourceDir);
      await fs.promises.writeFile(destinationFile, JSON.stringify(archived));
      return { stdout: '', stderr: '', exitCode: 0 };
    });
    archive.listTarGz.mockImplementation(async (file) => {
      const tree = JSON.parse(await fs.promises.readFile(file, 'utf8')) as Record<string, string | null>;
      return [
        { path: './', type: 'd' },
        ...Object.entries(tree).map(([entry, content]) => ({ path: `./${entry}`, type: content === null ? 'd' : '-' })),
      ];
    });
    archive.extractTarGz.mockImplementation(async (file, destinationDir) => {
      await writeTree(destinationDir, JSON.parse(await fs.promises.readFile(file, 'utf8')));
      return { stdout: '', stderr: '', exitCode: 0 };
    });
    // A volume's archive is its files as JSON, so one that does not parse is one tar cannot read.
    archive.verifyPlainTar.mockImplementation(async (file) => {
      JSON.parse(await fs.promises.readFile(file, 'utf8'));
    });

    // Docker keeps volumes in a map, and a volume's archive is its files as JSON.
    engine = new Map();
    appVolumes = mock<AppVolumeArchiveService>();
    appVolumes.listAppVolumes.mockImplementation(async () => [...engine].map(([name, { key }]) => ({ name, key })));
    appVolumes.exportVolume.mockImplementation(async (name, file) => {
      await fs.promises.writeFile(file, JSON.stringify(engine.get(name)?.files));
    });
    appVolumes.restoreTargets.mockImplementation(async (_appUrn, keys) =>
      keys.map((key) => {
        const name = [...engine].find(([, volume]) => volume.key === key)?.[0];
        return { name: name ?? `wordpress_ci-marketplace_${key}`, key, create: !name };
      }),
    );
    appVolumes.importVolume.mockImplementation(async (_appUrn, target, file) => {
      engine.set(target.name, { key: target.key, files: JSON.parse(await fs.promises.readFile(file, 'utf8')) });
    });

    manager = new BackupManager(archive, mock<LoggerService>(), config, filesystem, appFilesManager, appVolumes, mock<DockerService>());
    manager.onApplicationShutdown();
  });

  it("brings back an app's database kept in a named volume", async () => {
    engine.set(database, { key: 'data-mariadb', files: { ibdata1: 'posts and users' } });

    const { filename } = await manager.backupApp(appUrn);
    // Resetting the app leaves an empty database volume.
    engine.set(database, { key: 'data-mariadb', files: {} });
    await manager.restoreApp(appUrn, filename);

    expect(engine.get(database)?.files).toEqual({ ibdata1: 'posts and users' });
  });

  it('puts each named volume in the archive as volumes/<key>.tar', async () => {
    engine.set(database, { key: 'data-mariadb', files: { ibdata1: 'posts and users' } });

    await manager.backupApp(appUrn);

    expect(archived['volumes/data-mariadb.tar']).toBe(JSON.stringify({ ibdata1: 'posts and users' }));
  });

  it('archives the data, the installed files, the user config and the settings of an app without named volumes', async () => {
    await manager.backupApp(appUrn);

    expect(Object.keys(archived).sort()).toEqual([
      'app-data/',
      'app-data/posts.txt',
      'app.env',
      'app/',
      'app/docker-compose.yml',
      'user-config/',
      'user-config/app.env',
    ]);
    expect(appVolumes.exportVolume).not.toHaveBeenCalled();
  });

  it('does not report a backup when a volume could not be copied', async () => {
    engine.set(database, { key: 'data-mariadb', files: { ibdata1: 'posts and users' } });
    appVolumes.exportVolume.mockRejectedValue(new Error('docker run exited 1: tar: write error: No space left on device'));

    await expect(manager.backupApp(appUrn)).rejects.toThrow('No space left on device');

    await expect(fs.promises.readdir(backupDir).catch(() => [])).resolves.toEqual([]);
  });

  it("refuses a restore before it touches the app's files when a volume cannot go back", async () => {
    engine.set(database, { key: 'data-mariadb', files: { ibdata1: 'posts and users' } });
    const { filename } = await manager.backupApp(appUrn);
    await writeAppEnv('DB_PASSWORD=changed');
    appVolumes.restoreTargets.mockRejectedValue(new Error('Volume wordpress_ci-marketplace_data-mariadb belongs to another app'));

    await expect(manager.restoreApp(appUrn, filename)).rejects.toThrow('belongs to another app');

    await expect(readAppEnv()).resolves.toBe('DB_PASSWORD=changed');
    expect(appVolumes.importVolume).not.toHaveBeenCalled();
  });

  it('refuses a volume archive cut short before it empties the volume or touches the app files', async () => {
    engine.set(database, { key: 'data-mariadb', files: { ibdata1: 'live' } });
    appVolumes.exportVolume.mockImplementation(async (_name, file) => {
      await fs.promises.writeFile(file, '{"ibdata1": "posts an');
    });
    const { filename } = await manager.backupApp(appUrn);
    await writeAppEnv('DB_PASSWORD=changed');

    await expect(manager.restoreApp(appUrn, filename)).rejects.toThrow();

    await expect(readAppEnv()).resolves.toBe('DB_PASSWORD=changed');
    expect(appVolumes.importVolume).not.toHaveBeenCalled();
    expect(engine.get(database)?.files).toEqual({ ibdata1: 'live' });
  });

  it('leaves the backup archive readable by its owner alone', async () => {
    const { filename } = await manager.backupApp(appUrn);

    expect((await fs.promises.stat(path.join(backupDir, filename))).mode & 0o777).toBe(0o600);
  });

  it('keeps no backup whose archive could not be made owner-only', async () => {
    // The first call restricts the archive before the copy; the second restricts the copy in the backups folder.
    const restrict = vi.spyOn(FilesystemService.prototype, 'restrictToOwner').mockResolvedValueOnce(true).mockResolvedValueOnce(false);

    try {
      await expect(manager.backupApp(appUrn)).rejects.toThrow('owner-only');

      await expect(fs.promises.readdir(backupDir).catch(() => [])).resolves.toEqual([]);
    } finally {
      restrict.mockRestore();
    }
  });

  // A backup can be uploaded by anyone allowed to back the app up, and its `app` folder is a manifest
  // the Hub did not install. A restore used to put it, and the archive's operator overrides, in place.
  it("restores the app's data but keeps its live manifest and user config", async () => {
    const { filename } = await manager.backupApp(appUrn);
    await fs.promises.writeFile(path.join(appInstalledDir, 'docker-compose.yml'), 'services: {live: {}}');
    await fs.promises.writeFile(path.join(userConfigDir, 'app.env'), 'EXTRA=live');
    await writeAppEnv('DB_PASSWORD=changed');

    await manager.restoreApp(appUrn, filename);

    await expect(readAppEnv()).resolves.toMatch(/^DB_PASSWORD=secret$/m);
    await expect(fs.promises.readFile(path.join(appInstalledDir, 'docker-compose.yml'), 'utf8')).resolves.toBe('services: {live: {}}');
    await expect(fs.promises.readFile(path.join(userConfigDir, 'app.env'), 'utf8')).resolves.toBe('EXTRA=live');
  });

  describe('the settings in a backup', () => {
    /** A backup as an older Hub made it, with the settings in the app's data. */
    const putOldBackup = async (settings: string) => {
      await fs.promises.mkdir(backupDir, { recursive: true });
      const tree = { 'app-data/': null, 'app-data/app.env': settings, 'app-data/posts.txt': 'old', 'app/': null, 'app/docker-compose.yml': '' };
      await fs.promises.writeFile(path.join(backupDir, 'old.tar.gz'), JSON.stringify(tree));
      return 'old.tar.gz';
    };

    it("takes them from the data of an older Hub's backup, and leaves none there", async () => {
      await manager.restoreApp(appUrn, await putOldBackup('DB_PASSWORD=older'));

      await expect(readAppEnv()).resolves.toMatch(/^DB_PASSWORD=older$/m);
      await expect(readTree(appDataDir)).resolves.toEqual({ 'posts.txt': 'old' });
    });

    it("does not let one say which folders are the app's: anyone who may back the app up can upload it", async () => {
      await manager.restoreApp(appUrn, await putOldBackup('DB_PASSWORD=older\nAPP_DATA_DIR=/opt/hub/app-data/ci-marketplace/ci-memory'));

      await expect(readAppEnv()).resolves.toMatch(/^APP_DATA_DIR=\/opt\/hub\/app-data\/ci-marketplace\/wordpress$/m);
      await expect(readAppEnv()).resolves.not.toContain('ci-memory');
    });

    it('keeps those the app has when the restore fails', async () => {
      const name = await putOldBackup('DB_PASSWORD=older');
      vi.spyOn(FilesystemService.prototype, 'copyDirectory').mockResolvedValueOnce(false);

      await expect(manager.restoreApp(appUrn, name)).rejects.toThrow('Failed to restore');
      await expect(readAppEnv()).resolves.toBe('DB_PASSWORD=secret');
    });
  });

  it("puts the backup's app files back for the update rollback, which restores the Hub's own backup", async () => {
    const { filename, sha256 } = await manager.backupAppForRollback(appUrn);
    await fs.promises.writeFile(path.join(appInstalledDir, 'docker-compose.yml'), 'services: {updated: {}}');
    await fs.promises.writeFile(path.join(userConfigDir, 'app.env'), 'EXTRA=updated');

    await manager.restoreApp(appUrn, filename, undefined, { appFiles: 'from-backup', sha256 });

    await expect(fs.promises.readFile(path.join(appInstalledDir, 'docker-compose.yml'), 'utf8')).resolves.toBe('services: {}');
    await expect(fs.promises.readFile(path.join(userConfigDir, 'app.env'), 'utf8')).resolves.toBe('EXTRA=1');
  });

  it('refuses to go back to a file that is no longer the backup the Hub made, and changes nothing', async () => {
    const { filename: older } = await manager.backupApp(appUrn);
    await fs.promises.writeFile(path.join(appInstalledDir, 'docker-compose.yml'), 'services: {current: {}}');
    const { filename, sha256 } = await manager.backupAppForRollback(appUrn);
    await fs.promises.copyFile(path.join(backupDir, older), path.join(backupDir, filename));

    await expect(manager.restoreApp(appUrn, filename, undefined, { appFiles: 'from-backup', sha256 })).rejects.toThrow('not the one the Hub made');

    await expect(fs.promises.readFile(path.join(appInstalledDir, 'docker-compose.yml'), 'utf8')).resolves.toBe('services: {current: {}}');
  });

  it('never tidies away the backup an update may go back to, whatever dates the other files carry', async () => {
    const { filename } = await manager.backupAppForRollback(appUrn);
    await fs.promises.writeFile(path.join(backupDir, 'copied-in.tar.gz'), '');
    await fs.promises.utimes(path.join(backupDir, 'copied-in.tar.gz'), new Date('2100-01-01'), new Date('2100-01-01'));

    await manager.cleanupOldBackups(appUrn, 1, filename);

    await expect(fs.promises.readdir(backupDir)).resolves.toContain(filename);
  });

  it('restores a backup that has no volumes without asking Docker about them', async () => {
    const { filename } = await manager.backupApp(appUrn);
    engine.set(database, { key: 'data-mariadb', files: { ibdata1: 'live' } });
    await writeAppEnv('DB_PASSWORD=changed');

    await manager.restoreApp(appUrn, filename);

    await expect(readAppEnv()).resolves.toMatch(/^DB_PASSWORD=secret$/m);
    expect(engine.get(database)?.files).toEqual({ ibdata1: 'live' });
    expect(appVolumes.restoreTargets).not.toHaveBeenCalled();
  });
});
