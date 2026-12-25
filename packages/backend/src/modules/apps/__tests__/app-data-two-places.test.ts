import os from 'node:os';
import path from 'node:path';
import type { AppUrn } from '@ci-hub/common/types';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mock } from 'vitest-mock-extended';
import type { ConfigurationService } from '@/core/config/configuration.service';
import type { FilesystemService } from '@/core/filesystem/filesystem.service';
import type { LoggerService } from '@/core/logger/logger.service';

// Real folders, links and renames: the suite's memfs mock is not what the moves act on.
vi.unmock('node:fs');
vi.unmock('fs');

const fs = (await import('node:fs')).default;
const { applyAppDataMoves, AppDataMoveError, askForAppData, readDataInTwoPlaces } = await import('../app-data-moves');
const { AppFilesManager } = await import('../app-files-manager');

type Files = Record<string, string>;

const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;
/** When the older Hub updated the app, and the new version made its folder. */
const UPDATED = Date.UTC(2026, 10, 1);
const TODAY = '2026-12-24';

/** Listings of the store, each with files of its old version and what the new one writes at its first start. */
const LISTINGS = [
  {
    appName: 'ci-openclaw',
    moves: [{ from: 'data', to: 'data/app' }],
    keepSources: ['data/app', 'data/linuxbrew'],
    old: {
      'data/.cache/a': 'old',
      'data/.openclaw/openclaw.json': 'mine',
      'data/.openclaw/workspace/notes.md': 'notes',
      'data/linuxbrew/bin/brew': 'brew',
    },
    moved: { 'data/app/.cache/a': 'old', 'data/app/.openclaw/openclaw.json': 'mine', 'data/app/.openclaw/workspace/notes.md': 'notes' },
    fresh: { 'data/app/.cache/a': 'new', 'data/app/.npm/b': 'new', 'data/app/.openclaw/openclaw.json': 'empty' },
    shared: { 'data/linuxbrew/bin/brew': 'brew' },
  },
  {
    appName: 'inventree',
    moves: [
      { from: 'data/inventree/data/static', to: 'data/inventree/static' },
      { from: 'data/inventree/data/media', to: 'data/inventree/media' },
    ],
    keepSources: ['data/inventree/postgres', 'data/inventree/data', 'data/inventree/static', 'data/inventree/media'],
    old: { 'data/inventree/data/static/app.css': 'old', 'data/inventree/data/media/part.png': 'mine', 'data/inventree/data/config.yaml': 'config' },
    moved: { 'data/inventree/static/app.css': 'old', 'data/inventree/media/part.png': 'mine' },
    fresh: { 'data/inventree/static/app.css': 'new', 'data/inventree/media/readme': 'new' },
    shared: { 'data/inventree/data/config.yaml': 'config' },
  },
  {
    appName: 'slskd',
    moves: [
      { from: '.', to: 'data/app' },
      { from: 'data', to: 'data/app/data' },
    ],
    keepSources: ['data/app', 'downloads', 'incomplete', 'shared'],
    old: {
      'slskd.yml': 'mine',
      'logs/a.log': 'old',
      'data/search.db': 'old',
      'data/transfers.db': 'old',
      'downloads/song.flac': 'song',
      'app.env': 'K=V',
    },
    moved: { 'data/app/slskd.yml': 'mine', 'data/app/logs/a.log': 'old', 'data/app/data/search.db': 'old', 'data/app/data/transfers.db': 'old' },
    fresh: { 'data/app/slskd.yml': 'default', 'data/app/data/transfers.db': 'new' },
    shared: { 'downloads/song.flac': 'song', 'app.env': 'K=V' },
  },
];

describe('app data in two places', () => {
  let root: string;
  /** What the disk says of a file's times, by inode. A test can't set when a file was made. */
  const times = new Map<number, { made: number; changed: number }>();

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date(`${TODAY}T12:00:00`) });
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'data-two-places-'));
    const lstat = fs.promises.lstat.bind(fs.promises);
    vi.spyOn(fs.promises, 'lstat').mockImplementation((async (target: string) => {
      const stat = await lstat(target);
      const known = times.get(stat.ino);
      return known ? Object.assign(stat, { birthtimeMs: known.made, mtimeMs: known.changed, ctimeMs: Date.now() }) : stat;
    }) as typeof fs.promises.lstat);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    times.clear();
    fs.rmSync(root, { recursive: true, force: true });
  });

  /** Writes `files` under the root. Folders and files that are new were made at `made`, and the files last changed at `changed`. */
  function plant(files: Files, made: number, changed = made) {
    const { ino } = fs.statSync(root);
    times.set(ino, times.get(ino) ?? { made, changed });
    for (const [file, content] of Object.entries(files)) {
      const segments = file.split('/');
      for (const [index] of segments.entries()) {
        const current = path.join(root, ...segments.slice(0, index + 1));
        const isFile = index === segments.length - 1;
        if (!isFile && fs.existsSync(current)) continue;
        if (isFile) fs.writeFileSync(current, content);
        else fs.mkdirSync(current);
        times.set(fs.statSync(current).ino, { made, changed: isFile ? changed : made });
      }
    }
  }

  /** Every file under a folder, with its content. */
  function read(folder = ''): Files {
    const out: Files = {};
    const walk = (dir: string) => {
      for (const entry of fs.readdirSync(path.join(root, folder, dir), { withFileTypes: true })) {
        const relative = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(relative);
        else
          out[relative] = entry.isSymbolicLink()
            ? `-> ${fs.readlinkSync(path.join(root, folder, relative))}`
            : fs.readFileSync(path.join(root, folder, relative), 'utf8');
      }
    };
    walk('');
    return out;
  }

  const inFolder = (folder: string, files: Files): Files =>
    Object.fromEntries(Object.entries(files).map(([file, content]) => [`${folder}/${file}`, content]));
  const layout = (listing: { appName: string; moves: { from: string; to: string }[]; keepSources: string[] }) => ({ ...listing, appDataDir: root });
  const start = (listing: Parameters<typeof layout>[0], more: Partial<Parameters<typeof applyAppDataMoves>[0]> = {}) =>
    applyAppDataMoves({ ...layout(listing), ...more });
  const page = (listing: Parameters<typeof layout>[0]) => readDataInTwoPlaces(layout(listing));

  /** Lets `count` changes to the disk through and fails every later one, as when the power goes. Returns how to end it. */
  function cutPowerAfter(count: number) {
    let left = count;
    const spies = (['rename', 'mkdir', 'rmdir', 'rm', 'writeFile'] as const).map((name) => {
      const original = (fs.promises[name] as (...args: unknown[]) => Promise<unknown>).bind(fs.promises);
      return vi.spyOn(fs.promises, name).mockImplementation((async (...args: unknown[]) => {
        if (left <= 0) throw new Error('power cut');
        left -= 1;
        return original(...args);
      }) as never);
    });
    const restore = () => {
      for (const spy of spies) {
        spy.mockRestore();
      }
    };
    return { restore, ranOut: () => left <= 0 };
  }

  describe.each(LISTINGS)('$appName', (listing) => {
    const { old, moved, fresh, shared } = listing;
    const olderInUse = { ...moved, ...shared, ...inFolder(`newer-data-${TODAY}`, fresh) };
    const newerInUse = { ...fresh, ...shared, ...inFolder(`older-data-${TODAY}`, moved) };

    const plantOld = () => plant(old, UPDATED - 30 * DAY, UPDATED - DAY);

    it('moves the data when only the old place has any', async () => {
      plantOld();
      await start(listing);
      expect(read()).toEqual({ ...moved, ...shared });
      expect(await page(listing)).toBeNull();
      expect(await start(listing)).toEqual([]);
    });

    it('leaves the data when only the new place has any', async () => {
      plant({ ...fresh, ...shared }, UPDATED, UPDATED + 20 * DAY);
      expect(await start(listing)).toEqual([]);
      expect(read()).toEqual({ ...fresh, ...shared });
      expect(await page(listing)).toBeNull();
    });

    it('goes back to the older data when the new place holds only the first start, and keeps that', async () => {
      plantOld();
      plant(fresh, UPDATED, UPDATED + 50 * 60_000);
      expect(await page(listing)).toMatchObject({ inUse: 'newer', canChange: false });

      await start(listing);

      expect(read()).toEqual(olderInUse);
      expect(await page(listing)).toEqual({ inUse: 'older', otherPath: `newer-data-${TODAY}`, changesAtNextStart: false, canChange: true });
      expect(await start(listing)).toEqual([]);
    });

    it('goes on with the newer data when the new place was used since, and keeps the older', async () => {
      plantOld();
      plant(fresh, UPDATED, UPDATED + 20 * DAY);
      await start(listing);

      expect(read()).toEqual(newerInUse);
      expect(await page(listing)).toEqual({ inUse: 'newer', otherPath: `older-data-${TODAY}`, changesAtNextStart: false, canChange: true });
      expect(await start(listing)).toEqual([]);
    });

    it('changes over to the other data and back, as often as asked', async () => {
      plantOld();
      plant(fresh, UPDATED, UPDATED + 20 * DAY);
      await start(listing);
      for (const [use, files] of [
        ['older', olderInUse],
        ['newer', newerInUse],
        ['older', olderInUse],
      ] as const) {
        const before = read();
        expect(await askForAppData(layout(listing), use)).toBe(true);
        // The app may be running: until it starts again, only the note is new.
        expect(Object.keys(read()).filter((file) => !(file in before))).toEqual([
          expect.stringMatching(/^(older|newer)-data-[\d-]+\/use-at-next-start$/),
        ]);
        expect(await page(listing)).toMatchObject({ inUse: use === 'older' ? 'newer' : 'older', changesAtNextStart: true });

        await start(listing);

        expect(read()).toEqual(files);
        expect(await page(listing)).toMatchObject({ inUse: use, changesAtNextStart: false });
      }
    });

    it.each([
      ['going back to the older data', UPDATED, olderInUse, false],
      ['setting the older data aside', UPDATED + 20 * DAY, newerInUse, false],
      ['changing over', UPDATED + 20 * DAY, olderInUse, true],
    ])('finishes %s when a start was cut off anywhere', async (_, changed, expected, ask) => {
      for (let count = 0, done = false; !done; count++) {
        fs.rmSync(root, { recursive: true, force: true });
        fs.mkdirSync(root);
        times.clear();
        plantOld();
        plant(fresh, UPDATED, changed);
        if (ask) {
          await start(listing);
          await askForAppData(layout(listing), 'older');
        }
        const power = cutPowerAfter(count);
        await start(listing).catch(() => undefined);
        done = !power.ranOut();
        power.restore();

        await start(listing);
        expect(read(), `cut off after ${count} changes`).toEqual(expected);
      }
    });

    it('changes over to the newer data also when the start before was cut off on its way to the older', async () => {
      for (let count = 0, done = false; !done; count++) {
        fs.rmSync(root, { recursive: true, force: true });
        fs.mkdirSync(root);
        times.clear();
        plantOld();
        plant(fresh, UPDATED);
        const power = cutPowerAfter(count);
        await start(listing).catch(() => undefined);
        done = !power.ranOut();
        power.restore();

        // Nothing to ask for while nothing was set aside yet.
        if (await askForAppData(layout(listing), 'newer')) {
          await start(listing);
          expect(read(), `cut off after ${count} changes`).toEqual(newerInUse);
        }
      }
    });
  });

  const [openclaw, , slskd] = LISTINGS as [(typeof LISTINGS)[number], (typeof LISTINGS)[number], (typeof LISTINGS)[number]];
  const plantBoth = (changed = UPDATED) => {
    plant(openclaw.old, UPDATED - 30 * DAY, UPDATED - DAY);
    plant(openclaw.fresh, UPDATED, changed);
  };
  const denied = (what: string) => Object.assign(new Error(`EACCES: permission denied, ${what}`), { code: 'EACCES' });

  // An earlier Hub moved one entry after the other and refused to start the app at the first that was in both places.
  describe('after a start an earlier Hub refused half way', () => {
    it.each([
      ['older', UPDATED],
      ['newer', UPDATED + 20 * DAY],
    ] as const)('keeps the older data together, with the %s in use', async (use, changed) => {
      plantBoth(changed);
      plant({ 'data/.aws/key': 'mine' }, UPDATED - 30 * DAY, UPDATED - DAY);
      fs.renameSync(path.join(root, 'data/.aws'), path.join(root, 'data/app/.aws'));

      await start(openclaw);

      const older = { ...openclaw.moved, 'data/app/.aws/key': 'mine' };
      expect(read()).toEqual(
        use === 'older'
          ? { ...older, ...openclaw.shared, ...inFolder(`newer-data-${TODAY}`, openclaw.fresh) }
          : { ...openclaw.fresh, ...openclaw.shared, ...inFolder(`older-data-${TODAY}`, older) },
      );
    });

    it('also when a whole step of the listing had gone through before', async () => {
      const fresh = { 'data/app/data/transfers.db': 'new' };
      plant(slskd.old, UPDATED - 30 * DAY, UPDATED - DAY);
      plant(fresh, UPDATED);
      for (const [from, to] of [
        ['logs', 'data/app/logs'],
        ['slskd.yml', 'data/app/slskd.yml'],
        ['data/search.db', 'data/app/data/search.db'],
      ] as const) {
        fs.renameSync(path.join(root, from), path.join(root, to));
      }
      await start(slskd);
      expect(read()).toEqual({ ...slskd.moved, ...slskd.shared, ...inFolder(`newer-data-${TODAY}`, fresh) });
    });

    it('takes nothing out of the new place once the move had gone through', async () => {
      plant(openclaw.old, UPDATED - 30 * DAY, UPDATED - DAY);
      await start(openclaw);
      plant({ 'data/.openclaw/stray': 'stray' }, UPDATED + 40 * DAY);

      await start(openclaw);

      expect(read()).toEqual({ ...openclaw.moved, ...openclaw.shared, [`older-data-${TODAY}/data/app/.openclaw/stray`]: 'stray' });
    });
  });

  describe('when the file times say nothing', () => {
    it.each([
      ['the disk keeps no time a file was made', () => 0],
      ['a restored backup made both places at once', () => UPDATED + 9 * DAY],
      ['the app was updated within an hour of its install', (made: number) => Math.max(made, UPDATED - HOUR / 2)],
    ])('goes on with the newer data: %s', async (_, madeInstead) => {
      plantBoth();
      for (const [ino, time] of times) {
        times.set(ino, { ...time, made: madeInstead(time.made) });
      }
      await start(openclaw);
      expect(await page(openclaw)).toMatchObject({ inUse: 'newer', otherPath: `older-data-${TODAY}` });
    });

    it('goes on with the newer data when its folder is closed to the Hub', async () => {
      plantBoth();
      const readdir = fs.promises.readdir.bind(fs.promises);
      vi.spyOn(fs.promises, 'readdir').mockImplementation((async (target: string, options?: object) => {
        if (target.startsWith(path.join(root, 'data/app'))) throw denied(`scandir '${target}'`);
        return readdir(target, options as never);
      }) as never);
      await start(openclaw);
      expect(await page(openclaw)).toMatchObject({ inUse: 'newer', otherPath: `older-data-${TODAY}` });
    });

    it('goes on with the newer data rather than hold up the start with a long look', async () => {
      plantBoth();
      const lstat = vi.mocked(fs.promises.lstat).getMockImplementation() as typeof fs.promises.lstat;
      vi.spyOn(fs.promises, 'lstat').mockImplementation((async (target: string) => {
        if (target.startsWith(path.join(root, 'data/app/'))) {
          vi.setSystemTime(Date.now() + 4000);
        }
        return lstat(target);
      }) as typeof fs.promises.lstat);
      await start(openclaw);
      expect(await page(openclaw)).toMatchObject({ inUse: 'newer', otherPath: `older-data-${TODAY}` });
    });

    it('does not count an empty file the app touches again and again', async () => {
      plantBoth();
      plant({ 'data/app/.openclaw/.pending': '' }, UPDATED, UPDATED + 20 * DAY);
      await start(openclaw);
      expect(await page(openclaw)).toMatchObject({ inUse: 'older' });
    });
  });

  describe('files of another user', () => {
    /** As for a folder of another user: only root may move it into another folder. */
    const forbidRenames = (of: RegExp) => {
      const rename = fs.promises.rename.bind(fs.promises);
      vi.spyOn(fs.promises, 'rename').mockImplementation(async (from, to) => {
        if (of.test(path.relative(root, String(from)))) throw denied(`rename '${from}' -> '${to}'`);
        return rename(from, to);
      });
    };
    const asRoot = vi.fn(async (renames: readonly (readonly [string, string])[]) => {
      for (const [from, to] of renames) fs.renameSync(path.join(root, from), path.join(root, to));
      return true;
    });
    beforeEach(() => {
      asRoot.mockClear();
    });

    it('moves them as root, all of a step at once', async () => {
      plantBoth();
      forbidRenames(/^data\//);
      await start(openclaw, { renameAsRoot: asRoot });
      expect(read()).toEqual({ ...openclaw.moved, ...openclaw.shared, ...inFolder(`newer-data-${TODAY}`, openclaw.fresh) });
      expect(asRoot.mock.calls.map(([renames]) => renames.length)).toEqual([1, 2]);
    });

    it.each([
      ['neither can', async () => false],
      ['root says it did', async () => true],
    ])('goes on with the newer data, everything where it was, when they stay put: %s', async (_, renameAsRoot) => {
      plantBoth();
      const before = read();
      forbidRenames(/^data\/\.openclaw/);
      const warn = vi.fn();
      await start(openclaw, { renameAsRoot, warn });
      expect(read()).toEqual(before);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('goes on with the newer data'));
      expect(await page(openclaw)).toEqual({ inUse: 'newer', otherPath: 'data', changesAtNextStart: false, canChange: false });
    });

    it('goes on with the newer data also when a start was cut off and only the rest of the older stays put', async () => {
      plant({ [`older-data-${TODAY}/data/app/.cache/a`]: 'old', 'data/notes/plan.md': 'only in the older' }, UPDATED - 30 * DAY);
      plant(openclaw.fresh, UPDATED, UPDATED + 20 * DAY);
      const before = read();
      forbidRenames(/^data\/notes/);
      const warn = vi.fn();
      await start(openclaw, { renameAsRoot: async () => false, warn });
      expect(read()).toEqual(before);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('goes on with the newer data'));
      expect(await page(openclaw)).toMatchObject({ inUse: 'newer', otherPath: `older-data-${TODAY}` });
    });

    it('refuses to start the app without its data when only the old place has any', async () => {
      plant(openclaw.old, UPDATED - 30 * DAY);
      forbidRenames(/^data\/\.openclaw/);
      await expect(start(openclaw, { renameAsRoot: async () => false })).rejects.toMatchObject({
        message: expect.stringMatching(/"data\/\.openclaw" to "data\/app\/\.openclaw".*belongs to another user/),
        cause: { code: 'EACCES' },
      });
    });
  });

  describe('a full disk', () => {
    beforeEach(() => {
      vi.spyOn(fs.promises, 'mkdir').mockImplementation(async (folder) => {
        // One that is there already takes no room.
        if (fs.existsSync(folder)) return undefined;
        throw Object.assign(new Error(`ENOSPC: no space left on device, mkdir '${folder}'`), { code: 'ENOSPC' });
      });
    });

    it.each([UPDATED, UPDATED + 20 * DAY])('leaves everything where it was and lets the app go on with the newer data', async (changed) => {
      plantBoth(changed);
      const before = read();
      const warn = vi.fn();
      await start(openclaw, { warn });
      expect(read()).toEqual(before);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('the disk is full'));
    });

    it.each([UPDATED, UPDATED + 20 * DAY])('leaves no older data among the newer after a start an earlier Hub refused half way', async (changed) => {
      plantBoth(changed);
      plant({ 'data/.aws/key': 'mine' }, UPDATED - 30 * DAY, UPDATED - DAY);
      const before = read();
      fs.renameSync(path.join(root, 'data/.aws'), path.join(root, 'data/app/.aws'));
      await start(openclaw);
      expect(read()).toEqual(before);
    });

    it('refuses to start the app without its data when only the old place has any', async () => {
      plant(openclaw.old, UPDATED - 30 * DAY);
      await expect(start(openclaw)).rejects.toMatchObject({
        message: expect.stringContaining('the disk is full. Free some space, then start the app again.'),
        cause: { code: 'ENOSPC' },
      });
    });
  });

  describe('links', () => {
    let elsewhere: string;
    beforeEach(() => {
      elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), 'data-two-places-elsewhere-'));
      fs.writeFileSync(path.join(elsewhere, 'theirs'), 'theirs');
    });
    afterEach(() => {
      expect(fs.readdirSync(elsewhere)).toEqual(['theirs']);
      expect(fs.readFileSync(path.join(elsewhere, 'theirs'), 'utf8')).toBe('theirs');
      fs.rmSync(elsewhere, { recursive: true, force: true });
    });

    it('moves a link among the data as a link', async () => {
      plantBoth();
      fs.symlinkSync(elsewhere, path.join(root, 'data/library'));
      await start(openclaw);
      expect(read()['data/app/library']).toBe(`-> ${elsewhere}`);
    });

    it('refuses when the place itself is a link, and moves nothing', async () => {
      plant(openclaw.old, UPDATED - 30 * DAY);
      fs.symlinkSync(elsewhere, path.join(root, 'data/app'));
      const before = read();
      await expect(start(openclaw)).rejects.toThrow(AppDataMoveError);
      await expect(start(openclaw)).rejects.toThrow(/"data\/app" in its data folder is a symbolic link/);
      expect(read()).toEqual(before);
    });

    it('never sets data aside through a link', async () => {
      plantBoth(UPDATED + 20 * DAY);
      fs.mkdirSync(path.join(root, 'older-data-2026-12-01'));
      fs.symlinkSync(elsewhere, path.join(root, 'older-data-2026-12-01/data'));
      const before = read();
      const warn = vi.fn();
      await start(openclaw, { warn });
      expect(read()).toEqual(before);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('symbolic link'));
    });

    it('takes no folder that is a link for one it set aside', async () => {
      plantBoth(UPDATED + 20 * DAY);
      fs.symlinkSync(elsewhere, path.join(root, `older-data-${TODAY}`));
      await start(openclaw);
      expect(await page(openclaw)).toMatchObject({ inUse: 'newer', otherPath: `older-data-${TODAY}-2` });
    });
  });

  it('leaves alone what a file manager put in both places', async () => {
    plant(openclaw.fresh, UPDATED);
    plant({ 'data/.DS_Store': 'a', 'data/app/.DS_Store': 'b' }, UPDATED + DAY);
    const before = read();
    expect(await start(openclaw)).toEqual([]);
    expect(read()).toEqual(before);
    expect(await page(openclaw)).toBeNull();
  });

  it('keeps the data in use when the other is no longer wanted before the next start, or gone', async () => {
    plantBoth(UPDATED + 20 * DAY);
    await start(openclaw);
    const settled = read();
    await askForAppData(layout(openclaw), 'older');
    expect(await askForAppData(layout(openclaw), 'newer')).toBe(false);
    expect(await start(openclaw)).toEqual([]);
    expect(read()).toEqual(settled);

    fs.rmSync(path.join(root, `older-data-${TODAY}`), { recursive: true });
    expect(await page(openclaw)).toBeNull();
    expect(await askForAppData(layout(openclaw), 'older')).toBeNull();
  });

  it('goes on with the data it had when the other cannot be put in its place, and says why once', async () => {
    plantBoth(UPDATED + 20 * DAY);
    await start(openclaw);
    const settled = read();
    await askForAppData(layout(openclaw), 'older');
    const rename = fs.promises.rename.bind(fs.promises);
    const spy = vi.spyOn(fs.promises, 'rename').mockImplementation(async (from, to) => {
      if (path.relative(root, String(from)).startsWith('older-data')) throw denied('rename');
      return rename(from, to);
    });
    await expect(start(openclaw)).rejects.toThrow(/belongs to another user/);
    spy.mockRestore();
    expect(read()).toEqual(settled);
    expect(await start(openclaw)).toEqual([]);
  });

  it('acts on the installed listing and its mounts through the files manager', async () => {
    const logger = { info: vi.fn(), warn: vi.fn() };
    const manager = new AppFilesManager(mock<ConfigurationService>(), mock<FilesystemService>(), logger as unknown as LoggerService);
    const urn = 'ci-openclaw:ci-marketplace' as AppUrn;
    const listing = vi.spyOn(manager, 'getInstalledAppInfo').mockResolvedValue({ data_moves: openclaw.moves } as never);
    vi.spyOn(manager, 'getAppPaths').mockReturnValue({ appDataDir: root } as never);
    vi.spyOn(manager, 'getAppDataBindMounts' as never).mockResolvedValue(
      openclaw.keepSources.map((source) => ({ target: path.join(root, source) })) as never,
    );
    plantBoth(UPDATED + 20 * DAY);

    await manager.applyDataMoves(urn);
    expect(read()).toEqual({ ...openclaw.fresh, ...openclaw.shared, ...inFolder(`older-data-${TODAY}`, openclaw.moved) });
    expect(logger.info).toHaveBeenCalledWith(expect.stringContaining(`data/.openclaw → older-data-${TODAY}/data/app/.openclaw`));

    expect(await manager.askForData(urn, 'older')).toBe(true);
    await manager.applyDataMoves(urn);
    expect(await manager.getDataInTwoPlaces(urn)).toMatchObject({ inUse: 'older', otherPath: `newer-data-${TODAY}` });

    listing.mockResolvedValue({} as never);
    expect(await manager.applyDataMoves(urn)).toEqual([]);
    expect(await manager.getDataInTwoPlaces(urn)).toBeNull();
    expect(await manager.askForData(urn, 'newer')).toBeNull();
  });
});
