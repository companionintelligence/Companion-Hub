/**
 * Restoring a backup deletes the app's live data and then writes the archive's. The archive may be
 * one a user uploaded, so these tests drive the real `tar` over real archives — including hostile
 * ones built byte by byte — and check the property that matters: a rejected archive leaves the live
 * data exactly as it was, and nothing it contained ever reaches a path outside the restore.
 */
import { execFileSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { mock } from 'vitest-mock-extended';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ConfigurationService } from '@/core/config/configuration.service';
import type { LoggerService } from '@/core/logger/logger.service';
import type { AppFilesManager } from '@/modules/apps/app-files-manager';
import type { AppVolumeArchiveService } from '@/modules/docker/app-volume-archive.service';
import type { DockerService } from '@/modules/docker/docker.service';
import type { AppUrn } from '@ci-hub/common/types';

vi.unmock('node:fs');
vi.unmock('fs');

const fs = (await import('node:fs')).default;
const { ArchiveService } = await import('@/core/archive/archive.service');
const { FilesystemService } = await import('@/core/filesystem/filesystem.service');
const { BackupManager } = await import('../backup.manager');
const { AppCommandDeadline } = await import('@/common/helpers/app-command-deadline');
const { sha256OfFile } = await import('@/common/helpers/file-digest');

// root ignores permission bits and Windows has none to speak of; there the Hub can delete anything.
const canEnforcePermissions = process.platform !== 'win32' && typeof process.getuid === 'function' && process.getuid() !== 0;

const hasTar = (() => {
  try {
    execFileSync('tar', ['--version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();

type TarEntry = { name: string; type?: '0' | '1' | '2' | '5'; content?: string; linkname?: string };

/** A ustar archive written by hand, so any name and entry type can be put in it whatever the host's tar would allow. */
function makeTarGz(entries: TarEntry[]): Buffer {
  const blocks: Buffer[] = [];

  for (const entry of entries) {
    const type = entry.type ?? '0';
    const data = type === '0' ? Buffer.from(entry.content ?? '') : Buffer.alloc(0);
    const header = Buffer.alloc(512);
    header.write(entry.name, 0, 100, 'utf8');
    header.write(type === '5' ? '0000755\0' : '0000644\0', 100);
    header.write('0000000\0', 108);
    header.write('0000000\0', 116);
    header.write(`${data.length.toString(8).padStart(11, '0')}\0`, 124);
    header.write('00000000000\0', 136);
    header.write('        ', 148); // checksum placeholder: eight spaces
    header.write(type, 156);
    if (entry.linkname) header.write(entry.linkname, 157, 100, 'utf8');
    header.write('ustar\0', 257);
    header.write('00', 263);

    let sum = 0;
    for (const byte of header) sum += byte;
    header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148);

    blocks.push(header);
    if (data.length > 0) {
      blocks.push(data, Buffer.alloc((512 - (data.length % 512)) % 512));
    }
  }

  blocks.push(Buffer.alloc(1024));
  return zlib.gzipSync(Buffer.concat(blocks));
}

/** Give the owner back write access everywhere under `dir`, as root would not need, so it can be deleted. */
async function loosen(dir: string): Promise<void> {
  const stat = await fs.promises.lstat(dir).catch(() => null);
  if (!stat?.isDirectory()) return;
  await fs.promises.chmod(dir, 0o755).catch(() => undefined);
  for (const name of await fs.promises.readdir(dir).catch(() => [] as string[])) {
    await loosen(path.join(dir, name));
  }
}

const VALID_ENTRIES: TarEntry[] = [
  { name: './', type: '5' },
  { name: './app-data/', type: '5' },
  { name: './app-data/data.txt', content: 'restored-data' },
  { name: './app/', type: '5' },
  { name: './app/docker-compose.json', content: '{"restored":true}' },
  { name: './user-config/', type: '5' },
  { name: './user-config/app.env', content: 'RESTORED=true\n' },
];

describe.skipIf(!hasTar)('BackupManager (real filesystem and tar)', () => {
  const appUrn = 'test-app:test-store' as AppUrn;

  let scratch: string;
  let dataDir: string;
  let appDataDir: string;
  let appInstalledDir: string;
  let userConfigDir: string;
  let backupDir: string;
  let tempDirs: string[];
  let filesystem: InstanceType<typeof FilesystemService>;
  let archive: InstanceType<typeof ArchiveService>;
  let logger: ReturnType<typeof mock<LoggerService>>;
  let appFilesManager: ReturnType<typeof mock<AppFilesManager>>;
  let docker: ReturnType<typeof mock<DockerService>>;
  let manager: InstanceType<typeof BackupManager>;

  const putArchive = async (name: string, bytes: Buffer | string) => {
    await fs.promises.mkdir(backupDir, { recursive: true });
    await fs.promises.writeFile(path.join(backupDir, name), bytes);
    return name;
  };

  const readLive = async () => ({
    data: await fs.promises.readFile(path.join(appDataDir, 'data.txt'), 'utf8'),
    compose: await fs.promises.readFile(path.join(appInstalledDir, 'docker-compose.json'), 'utf8'),
    env: await fs.promises.readFile(path.join(userConfigDir, 'app.env'), 'utf8'),
  });

  const expectLiveUntouched = async () => {
    await expect(readLive()).resolves.toEqual({ data: 'live-data', compose: '{"live":true}', env: 'LIVE=true\n' });
  };

  beforeEach(async () => {
    scratch = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'restore-'));
    dataDir = path.join(scratch, 'data');
    appDataDir = path.join(scratch, 'app-data', 'test-store', 'test-app');
    appInstalledDir = path.join(dataDir, 'apps', 'test-store', 'test-app');
    userConfigDir = path.join(dataDir, 'user-config', 'test-store', 'test-app');
    backupDir = path.join(dataDir, 'backups', 'test-store', 'test-app');

    for (const [dir, file, content] of [
      [appDataDir, 'data.txt', 'live-data'],
      [appInstalledDir, 'docker-compose.json', '{"live":true}'],
      [userConfigDir, 'app.env', 'LIVE=true\n'],
    ] as const) {
      await fs.promises.mkdir(dir, { recursive: true });
      await fs.promises.writeFile(path.join(dir, file), content);
    }

    logger = mock<LoggerService>();
    const config = mock<ConfigurationService>();
    config.get.mockImplementation(((key: string) => (key === 'directories' ? { dataDir } : { maxBackups: 0 })) as never);
    appFilesManager = mock<AppFilesManager>();
    appFilesManager.getAppPaths.mockReturnValue({ appDataDir, appInstalledDir } as never);
    appFilesManager.getAppEnv.mockResolvedValue({ path: path.join(dataDir, 'state', 'app.env'), content: 'DB_PASSWORD=live' });

    filesystem = new FilesystemService(logger);
    tempDirs = [];
    const createTempDirectory = filesystem.createTempDirectory.bind(filesystem);
    vi.spyOn(filesystem, 'createTempDirectory').mockImplementation(async (prefix: string) => {
      const dir = await createTempDirectory(prefix);
      if (dir) tempDirs.push(dir);
      return dir;
    });

    archive = new ArchiveService(logger);
    // An app with no named Docker volumes, which is every app outside a Windows Hub.
    const appVolumes = mock<AppVolumeArchiveService>();
    appVolumes.listAppVolumes.mockResolvedValue([]);
    docker = mock<DockerService>();
    manager = new BackupManager(archive, logger, config, filesystem, appFilesManager, appVolumes, docker);
    manager.onApplicationShutdown(); // stop the constructor's weekly interval
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await loosen(scratch);
    await fs.promises.rm(scratch, { recursive: true, force: true });
    await Promise.all(tempDirs.map((dir) => fs.promises.rm(dir, { recursive: true, force: true })));
  });

  it('replaces the live data with the backup', async () => {
    const name = await putArchive('good.tar.gz', makeTarGz(VALID_ENTRIES));

    await manager.restoreApp(appUrn, name);

    await expect(readLive()).resolves.toEqual({ data: 'restored-data', compose: '{"live":true}', env: 'LIVE=true\n' });
  });

  it('restores a backup written by the real backupApp tar invocation', async () => {
    const stage = path.join(scratch, 'stage');
    await fs.promises.mkdir(path.join(stage, 'app-data', 'nested'), { recursive: true });
    await fs.promises.mkdir(path.join(stage, 'app'), { recursive: true });
    await fs.promises.writeFile(path.join(stage, 'app-data', 'nested', 'file with spaces.txt'), 'nested-ok');
    await fs.promises.writeFile(path.join(stage, 'app', 'docker-compose.json'), '{"from":"tar"}');
    await fs.promises.mkdir(backupDir, { recursive: true });
    execFileSync('tar', ['-czpf', path.join(backupDir, 'real.tar.gz'), '-C', stage, '.']);

    // As the update rollback restores, so the app files from the archive are put back too.
    await manager.restoreApp(appUrn, 'real.tar.gz', undefined, {
      appFiles: 'from-backup',
      sha256: await sha256OfFile(path.join(backupDir, 'real.tar.gz')),
    });

    await expect(fs.promises.readFile(path.join(appDataDir, 'nested', 'file with spaces.txt'), 'utf8')).resolves.toBe('nested-ok');
    await expect(fs.promises.readFile(path.join(appInstalledDir, 'docker-compose.json'), 'utf8')).resolves.toBe('{"from":"tar"}');
    // A backup without a user-config folder leaves an empty one, as before.
    await expect(fs.promises.readdir(userConfigDir)).resolves.toEqual([]);
  });

  it('removes its temporary folder after a successful restore', async () => {
    const name = await putArchive('good.tar.gz', makeTarGz(VALID_ENTRIES));

    await manager.restoreApp(appUrn, name);

    expect(tempDirs).toHaveLength(1);
    await expect(fs.promises.access(tempDirs[0] as string)).rejects.toThrow();
  });

  const HOSTILE: Array<[string, TarEntry[], string]> = [
    ['a symlink in user-config', [...VALID_ENTRIES, { name: './user-config/leak', type: '2', linkname: '/etc/passwd' }], 'unsupported file types'],
    ['a symlink in app-data', [...VALID_ENTRIES, { name: './app-data/leak', type: '2', linkname: '/' }], 'unsupported file types'],
    ['a symlink in app', [...VALID_ENTRIES, { name: './app/leak', type: '2', linkname: 'docker-compose.json' }], 'unsupported file types'],
    [
      'a symlink at the top of app-data, where an older Hub had app.env',
      [...VALID_ENTRIES, { name: './app-data/app.env', type: '2', linkname: '/etc/passwd' }],
      'unsupported file types',
    ],
    ['a hard link', [...VALID_ENTRIES, { name: './app-data/twin', type: '1', linkname: './app-data/data.txt' }], 'unsupported file types'],
    ['a parent-directory path', [...VALID_ENTRIES, { name: '../escaped.txt', content: 'x' }], 'unsupported file types'],
    ['a ./-prefixed parent-directory path', [...VALID_ENTRIES, { name: './../escaped.txt', content: 'x' }], 'unsupported file types'],
    [
      'a path that climbs out of a backup folder',
      [...VALID_ENTRIES, { name: './app-data/../../escaped.txt', content: 'x' }],
      'unsupported file types',
    ],
    ['an absolute path', [...VALID_ENTRIES, { name: '/tmp/restore-escaped.txt', content: 'x' }], 'unsupported file types'],
    ['a top-level folder that is not part of a backup', [...VALID_ENTRIES, { name: './etc/cron.d/job', content: 'x' }], 'unsupported file types'],
    ['a top-level file', [...VALID_ENTRIES, { name: './.env', content: 'x' }], 'unsupported file types'],
    ['no app-data folder', VALID_ENTRIES.filter((e) => !e.name.startsWith('./app-data')), 'missing required folders'],
    ['no app folder', VALID_ENTRIES.filter((e) => !e.name.startsWith('./app/')), 'missing required folders'],
  ];

  it.each(HOSTILE)('rejects an archive with %s and leaves the live data alone', async (_name, entries, message) => {
    const name = await putArchive('bad.tar.gz', makeTarGz(entries));

    await expect(manager.restoreApp(appUrn, name)).rejects.toThrow(message);

    await expectLiveUntouched();
    // Whatever it tried to write outside the restore is not there.
    await expect(fs.promises.access(path.join(scratch, 'escaped.txt'))).rejects.toThrow();
    await expect(fs.promises.access('/tmp/restore-escaped.txt')).rejects.toThrow();
  });

  it.each(HOSTILE)('cleans up its temporary folder after rejecting an archive with %s', async (_name, entries) => {
    const name = await putArchive('bad.tar.gz', makeTarGz(entries));

    await expect(manager.restoreApp(appUrn, name)).rejects.toThrow();

    expect(tempDirs).toHaveLength(1);
    await expect(fs.promises.access(tempDirs[0] as string)).rejects.toThrow();
  });

  describe('symbolic links inside the app data folder', () => {
    const WITH_LINKS: TarEntry[] = [
      ...VALID_ENTRIES,
      { name: './app-data/data/', type: '5' },
      { name: './app-data/data/real.txt', content: 'target-content' },
      { name: './app-data/data/alias', type: '2', linkname: 'real.txt' },
      { name: './app-data/data/python', type: '2', linkname: '/usr/bin/python3' },
    ];

    it('restores them as links, with their targets as written', async () => {
      const name = await putArchive('links.tar.gz', makeTarGz(WITH_LINKS));

      await manager.restoreApp(appUrn, name);

      await expect(fs.promises.readlink(path.join(appDataDir, 'data', 'alias'))).resolves.toBe('real.txt');
      await expect(fs.promises.readlink(path.join(appDataDir, 'data', 'python'))).resolves.toBe('/usr/bin/python3');
      await expect(fs.promises.readFile(path.join(appDataDir, 'data', 'alias'), 'utf8')).resolves.toBe('target-content');
    });

    it('refuses an entry written through a link, whichever comes first in the archive', async () => {
      const outside = path.join(scratch, 'outside');
      await fs.promises.mkdir(outside);
      const link: TarEntry = { name: './app-data/data/hole', type: '2', linkname: outside };
      const through: TarEntry = { name: './app-data/data/hole/pwned.txt', content: 'x' };

      for (const order of [
        [link, through],
        [through, link],
      ]) {
        const name = await putArchive('through.tar.gz', makeTarGz([...VALID_ENTRIES, { name: './app-data/data/', type: '5' }, ...order]));

        await expect(manager.restoreApp(appUrn, name)).rejects.toThrow('unsupported file types');

        await expect(fs.promises.access(path.join(outside, 'pwned.txt'))).rejects.toThrow();
        await expectLiveUntouched();
      }
    });

    it('says which entry it refused, in the log', async () => {
      const name = await putArchive(
        'named.tar.gz',
        makeTarGz([...VALID_ENTRIES, { name: './user-config/leak', type: '2', linkname: '/etc/passwd' }]),
      );

      await expect(manager.restoreApp(appUrn, name)).rejects.toThrow('unsupported file types');

      expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('user-config/leak'));
    });
  });

  describe('progress for the app page', () => {
    it('names each step of a backup, then of its restore, in the order they happen', async () => {
      const backupSteps: string[] = [];
      const { filename } = await manager.backupApp(appUrn, undefined, ({ step }) => {
        if (backupSteps.at(-1) !== step) backupSteps.push(step);
      });

      expect(backupSteps).toEqual(['copying_data', 'archiving', 'saving_backup']);

      const restoreSteps: string[] = [];
      await manager.restoreApp(appUrn, filename, undefined, {
        onProgress: ({ step }) => {
          if (restoreSteps.at(-1) !== step) restoreSteps.push(step);
        },
      });

      expect(restoreSteps).toEqual(['checking_backup', 'unpacking_backup', 'removing_data', 'restoring_data']);
    });

    it('does the same work when nobody is listening', async () => {
      const { filename } = await manager.backupApp(appUrn);

      await expect(manager.restoreApp(appUrn, filename)).resolves.toBeUndefined();
    });
  });

  describe('backupApp', () => {
    it('writes a backup that restores, links included, with a relative target kept relative', async () => {
      await fs.promises.mkdir(path.join(appDataDir, 'data'), { recursive: true });
      await fs.promises.writeFile(path.join(appDataDir, 'data', 'real.txt'), 'before-backup');
      await fs.promises.symlink('real.txt', path.join(appDataDir, 'data', 'alias'));

      const { filename } = await manager.backupApp(appUrn);
      await fs.promises.rm(appDataDir, { recursive: true, force: true });
      await manager.restoreApp(appUrn, filename);

      await expect(fs.promises.readlink(path.join(appDataDir, 'data', 'alias'))).resolves.toBe('real.txt');
      await expect(fs.promises.readFile(path.join(appDataDir, 'data', 'alias'), 'utf8')).resolves.toBe('before-backup');
    });

    it('leaves no temporary folder or stray archive behind', async () => {
      const { filename } = await manager.backupApp(appUrn);

      // The copy's folder, and the owner-only folder the archive is written in: every folder the backup made is gone.
      expect(tempDirs.length).toBeGreaterThan(0);
      for (const dir of tempDirs) {
        await expect(fs.promises.access(dir)).rejects.toThrow();
      }
      await expect(fs.promises.readdir(backupDir)).resolves.toContain(filename);
    });

    // POSIX folder modes mean nothing on Windows, where this check would prove nothing.
    it.skipIf(process.platform === 'win32')(
      'writes the archive into a folder only its owner can open, not beside the copy in the shared temp folder',
      async () => {
        const tar = archive.createTarGz.bind(archive);
        let archiveFolder: string | undefined;
        let archiveFolderMode: number | undefined;
        vi.spyOn(archive, 'createTarGz').mockImplementation(async (sourceDir, destinationFile) => {
          archiveFolder = path.dirname(destinationFile);
          archiveFolderMode = (await fs.promises.stat(archiveFolder)).mode & 0o777;
          return tar(sourceDir, destinationFile);
        });

        await manager.backupApp(appUrn);

        // The shared temp folder is world-writable and readable; a folder made for this archive alone is 0700.
        expect(archiveFolder).not.toBe(os.tmpdir());
        expect(archiveFolderMode).toBe(0o700);
      },
    );

    it('does not report a backup when tar failed, and cleans up', async () => {
      vi.spyOn(archive, 'createTarGz').mockResolvedValue({ stdout: '', stderr: 'tar: No space left on device', exitCode: 2 });

      await expect(manager.backupApp(appUrn)).rejects.toThrow('Failed to create the backup archive: tar: No space left on device');

      // Nothing was moved into the backups folder, so there is no file for the name to refer to.
      await expect(fs.promises.access(backupDir)).rejects.toThrow();
      await expect(fs.promises.access(tempDirs[0] as string)).rejects.toThrow();
    });

    it('does not report a backup when the app files could not be copied', async () => {
      vi.spyOn(filesystem, 'copyDirectory').mockResolvedValue(false);

      await expect(manager.backupApp(appUrn)).rejects.toThrow('Failed to copy the app files for the backup');
      await expect(fs.promises.access(tempDirs[0] as string)).rejects.toThrow();
    });

    it('backs up an app whose data folder sits under a path containing "backups"', async () => {
      const mounted = path.join(scratch, 'mnt', 'backups', 'data');
      await fs.promises.mkdir(mounted, { recursive: true });
      await fs.promises.writeFile(path.join(mounted, 'file.txt'), 'on-the-backups-volume');
      appFilesManager.getAppPaths.mockReturnValue({ appDataDir: mounted, appInstalledDir } as never);

      const { filename } = await manager.backupApp(appUrn);
      await fs.promises.rm(mounted, { recursive: true, force: true });
      await manager.restoreApp(appUrn, filename);

      await expect(fs.promises.readFile(path.join(mounted, 'file.txt'), 'utf8')).resolves.toBe('on-the-backups-volume');
    });

    it('round trips files and folders containing "backups" while pruning only actual backups directories', async () => {
      const kept = ['photos/backups-from-phone.jpg', 'client/my-backups/notes.txt', 'client/backups'];
      for (const relative of [...kept, 'photos/backups/old.tar.gz']) {
        const file = path.join(appDataDir, relative);
        await fs.promises.mkdir(path.dirname(file), { recursive: true });
        await fs.promises.writeFile(file, relative);
      }

      const { filename } = await manager.backupApp(appUrn);
      await fs.promises.rm(appDataDir, { recursive: true, force: true });
      await manager.restoreApp(appUrn, filename);

      for (const relative of kept) {
        await expect(fs.promises.readFile(path.join(appDataDir, relative), 'utf8')).resolves.toBe(relative);
      }
      await expect(fs.promises.access(path.join(appDataDir, 'photos/backups'))).rejects.toMatchObject({ code: 'ENOENT' });
    });

    it('still leaves out a backups folder inside the data folder', async () => {
      await fs.promises.mkdir(path.join(appDataDir, 'backups'), { recursive: true });
      await fs.promises.writeFile(path.join(appDataDir, 'backups', 'old.tar.gz'), 'x');

      const { filename } = await manager.backupApp(appUrn);
      await fs.promises.rm(appDataDir, { recursive: true, force: true });
      await manager.restoreApp(appUrn, filename);

      await expect(fs.promises.access(path.join(appDataDir, 'backups', 'old.tar.gz'))).rejects.toThrow();
      await expect(fs.promises.readFile(path.join(appDataDir, 'data.txt'), 'utf8')).resolves.toBe('live-data');
    });

    /*
     * MariaDB keeps its files under uid 999 with its folders at 700, so a Hub running as uid 1000 cannot
     * read them and every manual backup of Kimai failed with EACCES. A file at 000 stands in for them.
     */
    /*
     * MariaDB keeps its files under uid 999 with its folders at 700, so a Hub running as uid 1000 cannot
     * read them and every manual backup of Kimai failed with EACCES. A file at 000 stands in for them. The
     * test cannot be root, so the helper's part (archive the staged parts and the live data with their
     * owners) is done here with the test's own tar; what is checked is everything the Hub does around it.
     */
    describe.skipIf(!canEnforcePermissions)('data the Hub cannot read', () => {
      const secret = () => path.join(appDataDir, 'data', 'db', 'mysql', 'ibdata1');
      const stagingFor = (id: string) => path.join(dataDir, 'backups', '.backup-staging', 'test-store', 'test-app', id);

      beforeEach(async () => {
        await fs.promises.mkdir(path.dirname(secret()), { recursive: true });
        await fs.promises.writeFile(secret(), 'database rows');
        await fs.promises.chmod(secret(), 0o000);

        docker.createBackupStagingDir.mockImplementation(async () => {
          const dir = stagingFor('backup-test-app-1');
          await fs.promises.mkdir(path.join(dir, 'stage', 'app-data'), { recursive: true });
          await fs.promises.mkdir(path.join(dir, 'out'), { recursive: true });
          return { id: 'backup-test-app-1', dir };
        });
        // What the helper does as root: the staged parts, with the live data mounted as app-data/.
        docker.archiveBackupAsRoot.mockImplementation(async (_urn, id) => {
          const dir = stagingFor(id);
          await fs.promises.chmod(secret(), 0o644);
          await fs.promises.cp(appDataDir, path.join(dir, 'stage', 'app-data'), { recursive: true });
          await fs.promises.chmod(secret(), 0o000);
          execFileSync('tar', ['-czf', path.join(dir, 'out', 'backup.tar.gz'), '-C', path.join(dir, 'stage'), '.']);
          return path.join(dir, 'out', 'backup.tar.gz');
        });
      });

      afterEach(async () => {
        await fs.promises.chmod(secret(), 0o644).catch(() => undefined);
      });

      it('has root archive it with its owners, marked so a restore puts them back, and cleans up the staging', async () => {
        const { filename } = await manager.backupApp(appUrn);

        expect(docker.archiveBackupAsRoot).toHaveBeenCalledWith(appUrn, 'backup-test-app-1', expect.any(AppCommandDeadline), undefined);
        const listing = execFileSync('tar', ['-tzf', path.join(backupDir, filename)], { encoding: 'utf8' }).split('\n');
        expect(listing).toContain('./app-data.owners');
        expect(listing).toContain('./app/docker-compose.json');
        expect(listing).toContain('./user-config/app.env');
        expect(execFileSync('tar', ['-xzOf', path.join(backupDir, filename), './app.env'], { encoding: 'utf8' })).toBe('DB_PASSWORD=live\n');
        expect(execFileSync('tar', ['-xzOf', path.join(backupDir, filename), './app-data/data/db/mysql/ibdata1'], { encoding: 'utf8' })).toBe(
          'database rows',
        );
        await expect(fs.promises.access(stagingFor('backup-test-app-1'))).rejects.toThrow();
      });

      it('says the backup ran out of time when the archive uses up its budget', async () => {
        docker.archiveBackupAsRoot.mockImplementation(async () => {
          await new Promise((resolve) => setTimeout(resolve, 1_100));
          return null;
        });

        await expect(manager.backupApp(appUrn, AppCommandDeadline.after(1_000))).rejects.toThrow(
          `Backing up ${appUrn} ran out of time: the root helpers it needs get 1 second in all`,
        );
        await expect(fs.promises.access(backupDir)).rejects.toThrow();
      }, 30_000);

      it('does not report a backup when root cannot archive it either, and cleans up the staging', async () => {
        docker.archiveBackupAsRoot.mockResolvedValue(null);

        await expect(manager.backupApp(appUrn)).rejects.toThrow('Failed to create the backup archive');
        await expect(fs.promises.access(backupDir)).rejects.toThrow();
        await expect(fs.promises.access(stagingFor('backup-test-app-1'))).rejects.toThrow();
      });

      it('says before anything is stopped that it cannot back up, when the helper cannot run', async () => {
        docker.privilegedHelperAvailable.mockResolvedValue(false);

        await expect(manager.assertBackupPossible(appUrn)).rejects.toThrow(`Cannot back up ${appUrn}`);
        await expect(manager.assertBackupPossible(appUrn)).rejects.toThrow('Nothing was stopped');
      });

      it('lets the backup go ahead when the helper can run', async () => {
        docker.privilegedHelperAvailable.mockResolvedValue(true);

        await expect(manager.assertBackupPossible(appUrn)).resolves.toBeUndefined();
        expect(docker.privilegedHelperAvailable).toHaveBeenCalledWith(appUrn);
      });

      // The Hub's copy would stop at the database's first file, after copying everything before it.
      it('does not start a Hub copy of data it already knows it cannot read', async () => {
        const copy = vi.spyOn(filesystem, 'copyDirectoryDetailed');

        await manager.backupApp(appUrn);

        expect(copy).not.toHaveBeenCalled();
        expect(docker.archiveBackupAsRoot).toHaveBeenCalled();
      });
    });

    it.skipIf(!canEnforcePermissions)('checks the helper before stopping for unreadable files with backups in their names', async () => {
      const file = path.join(appDataDir, 'backups-from-phone.jpg');
      await fs.promises.writeFile(file, 'keep me');
      await fs.promises.chmod(file, 0o000);
      docker.privilegedHelperAvailable.mockResolvedValue(false);

      await expect(manager.assertBackupPossible(appUrn)).rejects.toThrow('Nothing was stopped');
      expect(docker.privilegedHelperAvailable).toHaveBeenCalledWith(appUrn);
    });

    it.skipIf(!canEnforcePermissions)('does not ask about the helper for unreadable files a backup leaves out', async () => {
      const skipped = path.join(appDataDir, 'data', 'backups', 'old.db');
      await fs.promises.mkdir(path.dirname(skipped), { recursive: true });
      await fs.promises.writeFile(skipped, 'old rows');
      await fs.promises.chmod(skipped, 0o000);

      await expect(manager.assertBackupPossible(appUrn)).resolves.toBeUndefined();

      expect(docker.privilegedHelperAvailable).not.toHaveBeenCalled();
    });

    it('does not ask about the helper when the Hub can read everything', async () => {
      await expect(manager.assertBackupPossible(appUrn)).resolves.toBeUndefined();

      expect(docker.privilegedHelperAvailable).not.toHaveBeenCalled();
    });

    it('does not ask the root helper when the Hub can read everything', async () => {
      await manager.backupApp(appUrn);

      expect(docker.createBackupStagingDir).not.toHaveBeenCalled();
      expect(docker.archiveBackupAsRoot).not.toHaveBeenCalled();
    });

    // The next two tests write and tar real files. Under the parallel test run they can exceed the 5 s
    // default, so they get a longer timeout.
    it('clears what an earlier backup left in staging', async () => {
      const leftover = path.join(dataDir, 'backups', '.backup-staging', 'test-store', 'test-app', 'backup-test-app-9', 'out');
      await fs.promises.mkdir(leftover, { recursive: true });
      await fs.promises.writeFile(path.join(leftover, 'backup.tar.gz'), 'half an archive');

      await manager.backupApp(appUrn);

      await expect(fs.promises.access(path.join(dataDir, 'backups', '.backup-staging', 'test-store', 'test-app'))).rejects.toThrow();
    }, 30_000);

    it('gives an app with no data folder an empty one in the archive, so the backup can be restored', async () => {
      await fs.promises.rm(appDataDir, { recursive: true, force: true });

      const { filename } = await manager.backupApp(appUrn);
      await manager.restoreApp(appUrn, filename);

      await expect(fs.promises.readdir(appDataDir)).resolves.toEqual([]);
    }, 30_000);
  });

  it('rejects a file that is not an archive, rather than "extracting" nothing and wiping the app', async () => {
    const name = await putArchive('junk.tar.gz', 'this is not an archive');

    await expect(manager.restoreApp(appUrn, name)).rejects.toThrow('Invalid backup archive');

    await expectLiveUntouched();
  });

  it('rejects a truncated archive', async () => {
    const whole = makeTarGz([...VALID_ENTRIES, { name: './app-data/big.bin', content: 'z'.repeat(200_000) }]);
    const name = await putArchive('cut.tar.gz', whole.subarray(0, Math.floor(whole.length / 2)));

    await expect(manager.restoreApp(appUrn, name)).rejects.toThrow('Invalid backup archive');

    await expectLiveUntouched();
  });

  it('rejects an empty file', async () => {
    const name = await putArchive('empty.tar.gz', '');

    await expect(manager.restoreApp(appUrn, name)).rejects.toThrow();

    await expectLiveUntouched();
  });

  it('does not treat a symlink in the backups folder as a backup', async () => {
    const elsewhere = path.join(scratch, 'elsewhere.tar.gz');
    await fs.promises.writeFile(elsewhere, makeTarGz(VALID_ENTRIES));
    await fs.promises.mkdir(backupDir, { recursive: true });
    await fs.promises.symlink(elsewhere, path.join(backupDir, 'linked.tar.gz'));

    await expect(manager.restoreApp(appUrn, 'linked.tar.gz')).rejects.toThrow('The backup file does not exist');

    await expectLiveUntouched();
    await expect(manager.getBackupPath(appUrn, 'linked.tar.gz')).rejects.toThrow('The backup file does not exist');
  });

  // Data the Hub deletes and copies itself needs no root helper, so a used-up budget does not stop it.
  it('restores data the Hub can delete itself whatever is left of the budget', async () => {
    const name = await putArchive('good.tar.gz', makeTarGz(VALID_ENTRIES));

    await manager.restoreApp(appUrn, name, AppCommandDeadline.after(0));

    await expect(readLive()).resolves.toEqual({ data: 'restored-data', compose: '{"live":true}', env: 'LIVE=true\n' });
  });

  it('reports a restore that could not write the data, instead of "succeeding"', async () => {
    const name = await putArchive('good.tar.gz', makeTarGz(VALID_ENTRIES));
    vi.spyOn(filesystem, 'copyDirectory').mockResolvedValue(false);

    await expect(manager.restoreApp(appUrn, name)).rejects.toThrow('Failed to restore the backup files');
  });

  /*
   * A container that runs as root writes files the Hub cannot delete. Uptime Kuma after Reset app
   * re-creates `data/` as root:root 755 with `kuma.db` in it; the Hub (uid 1000) can read them but
   * not unlink them, so the restore used to fail half-way with EACCES and "Failed to restore the
   * backup files". Here a folder the test cannot write stands in for the root-owned one.
   */
  describe.skipIf(!canEnforcePermissions)('data the Hub cannot delete', () => {
    const KUMA_ENTRIES: TarEntry[] = [
      ...VALID_ENTRIES,
      { name: './app-data/data/', type: '5' },
      { name: './app-data/data/kuma.db', content: 'backed-up-db' },
    ];

    beforeEach(async () => {
      docker.privilegedHelperAvailable.mockResolvedValue(true);
      const data = path.join(appDataDir, 'data');
      await fs.promises.mkdir(path.join(data, 'docker-tls'), { recursive: true });
      await fs.promises.writeFile(path.join(data, 'kuma.db'), 'reset-db');
      await fs.promises.writeFile(path.join(data, 'docker-tls', 'ca.pem'), 'cert');
      await fs.promises.chmod(path.join(data, 'docker-tls'), 0o555);
      await fs.promises.chmod(data, 0o555);
    });

    // A restore's root helpers share one budget that ends while the app queue still waits for the
    // reply. Here the delete uses it all up.
    it('fails with a clear message when the root helpers use up the restore budget', async () => {
      docker.removeAppDataDirAsRoot.mockImplementation(async () => {
        await new Promise((resolve) => setTimeout(resolve, 1_100));
        return false;
      });
      const name = await putArchive('kuma.tar.gz', makeTarGz(KUMA_ENTRIES));

      await expect(manager.restoreApp(appUrn, name, AppCommandDeadline.after(1_000))).rejects.toThrow(
        `Restoring ${appUrn} ran out of time: the root helpers it needs get 1 second in all`,
      );
      // Nothing of the backup went in, and the installed files were not touched.
      await expect(fs.promises.readFile(path.join(appInstalledDir, 'docker-compose.json'), 'utf8')).resolves.toBe('{"live":true}');
    });

    // The checks before the delete use the same budget. Used up there, the Hub would delete its own part of
    // the data (app.env, data.txt) and only then have the root helper refuse to start.
    it('changes nothing when the checks used up the budget before the root delete', async () => {
      const name = await putArchive('kuma.tar.gz', makeTarGz(KUMA_ENTRIES));

      await expect(manager.restoreApp(appUrn, name, AppCommandDeadline.after(0))).rejects.toThrow(
        /^Restoring test-app:test-store ran out of time: .* Nothing was changed\.$/,
      );

      await expect(fs.promises.readFile(path.join(appDataDir, 'data.txt'), 'utf8')).resolves.toBe('live-data');
      await expect(fs.promises.readFile(path.join(appDataDir, 'data', 'kuma.db'), 'utf8')).resolves.toBe('reset-db');
      await expect(fs.promises.readFile(path.join(appInstalledDir, 'docker-compose.json'), 'utf8')).resolves.toBe('{"live":true}');
      expect(docker.removeAppDataDirAsRoot).not.toHaveBeenCalled();
    });

    it('checks the helper can run before it deletes anything', async () => {
      docker.privilegedHelperAvailable.mockResolvedValue(false);
      const name = await putArchive('kuma.tar.gz', makeTarGz(KUMA_ENTRIES));

      await expect(manager.restoreApp(appUrn, name)).rejects.toThrow('Nothing was changed');

      // The Hub used to delete what it could (data.txt, app.env) and only then find out root could not help.
      await expect(fs.promises.readFile(path.join(appDataDir, 'data.txt'), 'utf8')).resolves.toBe('live-data');
      await expect(fs.promises.readFile(path.join(appDataDir, 'data', 'kuma.db'), 'utf8')).resolves.toBe('reset-db');
      expect(docker.removeAppDataDirAsRoot).not.toHaveBeenCalled();
    });

    it('empties it through the root helper, then restores the backup', async () => {
      // What `find /target -mindepth 1 -delete` does as root: the contents go, the folder stays.
      docker.removeAppDataDirAsRoot.mockImplementation(async () => {
        await loosen(appDataDir);
        for (const name of await fs.promises.readdir(appDataDir)) {
          await fs.promises.rm(path.join(appDataDir, name), { recursive: true, force: true });
        }
        return true;
      });
      const name = await putArchive('kuma.tar.gz', makeTarGz(KUMA_ENTRIES));

      await manager.restoreApp(appUrn, name);

      expect(docker.removeAppDataDirAsRoot).toHaveBeenCalledWith(appUrn, expect.any(AppCommandDeadline));
      await expect(fs.promises.readFile(path.join(appDataDir, 'data', 'kuma.db'), 'utf8')).resolves.toBe('backed-up-db');
      await expect(fs.promises.access(path.join(appDataDir, 'data', 'docker-tls'))).rejects.toThrow();
      await expect(readLive()).resolves.toEqual({ data: 'restored-data', compose: '{"live":true}', env: 'LIVE=true\n' });
    });

    it('stops before copying anything when the helper cannot empty it either', async () => {
      docker.removeAppDataDirAsRoot.mockResolvedValue(false);
      const name = await putArchive('kuma.tar.gz', makeTarGz(KUMA_ENTRIES));

      await expect(manager.restoreApp(appUrn, name)).rejects.toThrow(`Could not remove the current data of ${appUrn} to restore the backup`);

      // Nothing of the backup was mixed into what is left and the installed files were not touched.
      await expect(fs.promises.readFile(path.join(appDataDir, 'data', 'kuma.db'), 'utf8')).resolves.toBe('reset-db');
      await expect(fs.promises.readFile(path.join(appInstalledDir, 'docker-compose.json'), 'utf8')).resolves.toBe('{"live":true}');
    });
  });

  describe('a backup made with its owners', () => {
    const OWNED_ENTRIES: TarEntry[] = [...VALID_ENTRIES, { name: './app-data.owners', content: '' }];
    let stagingDir: string;

    beforeEach(() => {
      stagingDir = path.join(dataDir, 'backups', '.backup-staging', 'test-store', 'test-app', 'backup-test-app-1');
      docker.createRestoreStagingDir.mockImplementation(async () => {
        await fs.promises.mkdir(path.join(stagingDir, 'in'), { recursive: true });
        return { id: 'backup-test-app-1', dir: stagingDir, archive: path.join(stagingDir, 'in', 'backup.tar.gz') };
      });
      docker.privilegedHelperAvailable.mockResolvedValue(true);
    });

    /** What the helper does as root: extract the data member of the staged archive over the emptied data folder. */
    const extractAsRoot = async (member: string) => {
      const out = await fs.promises.mkdtemp(path.join(scratch, 'x-'));
      execFileSync('tar', ['-C', out, '-xzf', path.join(stagingDir, 'in', 'backup.tar.gz'), member]);
      await fs.promises.cp(path.join(out, 'app-data'), appDataDir, { recursive: true });
      return true;
    };

    it('has root put its data back from the archive, not the Hub copy without owners', async () => {
      docker.extractBackupAppDataAsRoot.mockImplementation(async (_urn, _id, member) => extractAsRoot(member));
      const copy = vi.spyOn(filesystem, 'copyDirectory');
      const name = await putArchive('owned.tar.gz', makeTarGz(OWNED_ENTRIES));

      await manager.restoreApp(appUrn, name);

      expect(docker.extractBackupAppDataAsRoot).toHaveBeenCalledWith(
        appUrn,
        'backup-test-app-1',
        './app-data',
        expect.any(AppCommandDeadline),
        undefined,
      );
      expect(copy).not.toHaveBeenCalledWith(expect.stringContaining('app-data'), appDataDir, expect.anything());
      await expect(readLive()).resolves.toEqual({ data: 'restored-data', compose: '{"live":true}', env: 'LIVE=true\n' });
      // The staged archive goes with the restore.
      await expect(fs.promises.access(stagingDir)).rejects.toThrow();
    });

    it('SECURITY: root reads the archive the Hub checked, even when its name is deleted and uploaded again during the restore', async () => {
      const name = await putArchive('owned.tar.gz', makeTarGz(OWNED_ENTRIES));
      docker.extractBackupAppDataAsRoot.mockImplementation(async (_urn, _id, member) => {
        // A member deletes the backup and uploads another under the same name, after every check.
        await fs.promises.rm(path.join(backupDir, name));
        await putArchive(
          name,
          makeTarGz([
            { name: './app-data/', type: '5' },
            { name: './app-data/data.txt', content: 'swapped-in' },
            { name: './app-data.owners', content: '' },
          ]),
        );
        return extractAsRoot(member);
      });

      await manager.restoreApp(appUrn, name);

      await expect(fs.promises.readFile(path.join(appDataDir, 'data.txt'), 'utf8')).resolves.toBe('restored-data');
    });

    it('changes nothing when the checks used up the budget, since root has to put the data back', async () => {
      const name = await putArchive('owned.tar.gz', makeTarGz(OWNED_ENTRIES));

      await expect(manager.restoreApp(appUrn, name, AppCommandDeadline.after(0))).rejects.toThrow('ran out of time');

      await expectLiveUntouched();
      expect(docker.extractBackupAppDataAsRoot).not.toHaveBeenCalled();
    });

    it('gives the delete and the extract one budget, 40 minutes unless the caller has its own', async () => {
      docker.extractBackupAppDataAsRoot.mockResolvedValue(false);
      const name = await putArchive('owned.tar.gz', makeTarGz(OWNED_ENTRIES));
      const deadline = AppCommandDeadline.after(5 * 60_000);

      await expect(manager.restoreApp(appUrn, name, deadline)).rejects.toThrow();
      expect(docker.extractBackupAppDataAsRoot.mock.calls[0]?.[3]).toBe(deadline);

      await expect(manager.restoreApp(appUrn, name)).rejects.toThrow();
      const own = docker.extractBackupAppDataAsRoot.mock.calls[1]?.[3] as InstanceType<typeof AppCommandDeadline> | undefined;
      expect(own?.budgetMs).toBe(40 * 60_000);
    });

    it('reports a restore whose data root could not put back', async () => {
      docker.extractBackupAppDataAsRoot.mockResolvedValue(false);
      const name = await putArchive('owned.tar.gz', makeTarGz(OWNED_ENTRIES));

      await expect(manager.restoreApp(appUrn, name)).rejects.toThrow('Failed to restore the backup files');
    });

    // The helper writes to the host path it works out from the settings, which can be another folder.
    it('reports a restore whose data root put somewhere the Hub does not look', async () => {
      docker.extractBackupAppDataAsRoot.mockResolvedValue(true);
      const name = await putArchive('owned.tar.gz', makeTarGz(OWNED_ENTRIES));

      await expect(manager.restoreApp(appUrn, name)).rejects.toThrow('Failed to restore the backup files');
      expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('does not hold data.txt'));
    });

    it('refuses before the live data is touched when the root helper cannot run', async () => {
      docker.privilegedHelperAvailable.mockResolvedValue(false);
      const name = await putArchive('owned.tar.gz', makeTarGz(OWNED_ENTRIES));

      await expect(manager.restoreApp(appUrn, name)).rejects.toThrow('Nothing was changed');

      expect(docker.extractBackupAppDataAsRoot).not.toHaveBeenCalled();
      await expectLiveUntouched();
      await expect(fs.promises.access(stagingDir)).rejects.toThrow();
    });

    it('refuses before the live data is touched when the archive cannot be staged for root', async () => {
      docker.createRestoreStagingDir.mockResolvedValue(null);
      const name = await putArchive('owned.tar.gz', makeTarGz(OWNED_ENTRIES));

      await expect(manager.restoreApp(appUrn, name)).rejects.toThrow('Nothing was changed');

      expect(docker.extractBackupAppDataAsRoot).not.toHaveBeenCalled();
      await expectLiveUntouched();
    });

    it('restores a backup without the marker the way it always did', async () => {
      const name = await putArchive('good.tar.gz', makeTarGz(VALID_ENTRIES));

      await manager.restoreApp(appUrn, name);

      expect(docker.extractBackupAppDataAsRoot).not.toHaveBeenCalled();
      expect(docker.createRestoreStagingDir).not.toHaveBeenCalled();
    });

    it.each([
      ['a folder', { name: './app-data.owners/', type: '5' as const }],
      ['a symbolic link', { name: './app-data.owners', type: '2' as const, linkname: '/etc/passwd' }],
      ['a settings file that is a folder', { name: './app.env/', type: '5' as const }],
      ['a settings file that is a symbolic link', { name: './app.env', type: '2' as const, linkname: '/etc/passwd' }],
    ])('refuses a marker that is %s', async (_name, marker) => {
      const name = await putArchive('bad-marker.tar.gz', makeTarGz([...VALID_ENTRIES, marker]));

      await expect(manager.restoreApp(appUrn, name)).rejects.toThrow('unsupported file types');
      await expectLiveUntouched();
    });
  });

  it('makes the bind-mount folders the backup did not hold as the Hub, rather than leave them to Docker', async () => {
    const name = await putArchive('good.tar.gz', makeTarGz(VALID_ENTRIES));

    await manager.restoreApp(appUrn, name);

    expect(appFilesManager.createVolumeHostDirs).toHaveBeenCalledWith(appUrn);
  });

  it('does not touch the folders when it refuses the archive', async () => {
    const name = await putArchive('bad.tar.gz', 'this is not an archive');

    await expect(manager.restoreApp(appUrn, name)).rejects.toThrow();

    expect(appFilesManager.createVolumeHostDirs).not.toHaveBeenCalled();
  });

  it('does not call the root helper when the Hub can delete the data itself', async () => {
    const name = await putArchive('good.tar.gz', makeTarGz(VALID_ENTRIES));

    await manager.restoreApp(appUrn, name);

    expect(docker.removeAppDataDirAsRoot).not.toHaveBeenCalled();
  });

  it('refuses a filename that is not a single segment before creating anything', async () => {
    await expect(manager.restoreApp(appUrn, '../../../etc/passwd')).rejects.toThrow('Invalid backup filename');

    expect(tempDirs).toHaveLength(0);
  });

  it('refuses a backup that does not exist before creating anything', async () => {
    await expect(manager.restoreApp(appUrn, 'nope.tar.gz')).rejects.toThrow('The backup file does not exist');

    expect(tempDirs).toHaveLength(0);
  });
});
