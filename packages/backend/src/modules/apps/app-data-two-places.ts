import fs from 'node:fs';
import path from 'node:path';

/**
 * An app's data can be in two places. A listing moved its data folder (`data_moves`), and a Hub from
 * before the moves existed updated the app without carrying them out: the app started empty in the new
 * place, with everything it had still in the old one (#2597). `older` is the data from before that
 * update, `newer` what the app has written since. The Hub uses one and keeps the other beside it.
 */
export const DATA_SIDES = ['older', 'newer'] as const;
export type DataSide = (typeof DATA_SIDES)[number];

export const otherSide = (side: DataSide): DataSide => (side === 'older' ? 'newer' : 'older');

/** A place the new version keeps data in, as full paths. */
export interface PlaceWithNewData {
  newer: string;
  /** Where its data was before, or `null` when nothing is left there. */
  older: string | null;
}

/** What the new version writes into its new folder this long after the folder was made still counts as its first start. */
const FIRST_START_MS = 60 * 60_000;

/** A look through a folder stops here: a longer one would hold up the app's start. */
const LOOK_AT_MOST_MS = 10_000;

/**
 * THE DEFAULT, in one place: which data an app goes on with when the Hub finds it in two.
 *
 * The older data, if the new folder holds only what the new version wrote by itself at its first start.
 * The file times show that: everything with content in it was made after the folder, and nothing changed
 * later than an hour after it. At most that hour is then set aside, against all from before the update.
 *
 * The newer data in every other case. A later change may be the person's work or the app's own (some
 * rewrite a settings file at every start), and nothing the Hub records tells the two apart. The app
 * then goes on as it last ran. Older data put in its place unasked would hide that work, and old jobs
 * and messages in it could run again. The app's page says where the older data is and changes over with
 * one button.
 */
export async function defaultDataSide(places: readonly PlaceWithNewData[]): Promise<DataSide> {
  for (const place of places) {
    if (!(await holdsOnlyTheFirstStart(place))) {
      return 'newer';
    }
  }
  return 'older';
}

async function holdsOnlyTheFirstStart({ older, newer }: PlaceWithNewData): Promise<boolean> {
  const newerMade = await madeAt(newer);
  if (newerMade === null) {
    return false;
  }
  if (older !== null) {
    const olderMade = await madeAt(older);
    // A restored backup makes both sides at once, and then the times say nothing about the app's update.
    if (olderMade === null || olderMade + FIRST_START_MS > newerMade) {
      return false;
    }
  }
  return everyFile(newer, (stat) => stat.birthtimeMs >= newerMade && lastChange(stat) <= newerMade + FIRST_START_MS);
}

/** When a file or folder was made, or `null` where the disk doesn't say. A rename keeps it. */
export async function madeAt(target: string): Promise<number | null> {
  const stat = await fs.promises.lstat(target).catch(() => null);
  // Where the disk has no such time, Node answers 0 or the time of the last change.
  return stat && stat.birthtimeMs > 0 && stat.birthtimeMs < stat.ctimeMs ? stat.birthtimeMs : null;
}

export const lastChange = (stat: fs.Stats): number => Math.max(stat.mtimeMs, stat.birthtimeMs);

/**
 * Whether `test` holds for every file with content at or below `target`. False as well when that can't
 * be told: a folder the Hub can't look into, or a look that takes too long. An empty file is left out.
 * It holds nobody's work, and an app may touch a marker or a lock again and again.
 */
export async function everyFile(target: string, test: (stat: fs.Stats) => boolean): Promise<boolean> {
  const lookUntil = Date.now() + LOOK_AT_MOST_MS;
  const look = async (current: string): Promise<boolean> => {
    if (Date.now() > lookUntil) {
      return false;
    }
    const stat = await fs.promises.lstat(current);
    if (!stat.isDirectory()) {
      return stat.size === 0 || test(stat);
    }
    for (const entry of await fs.promises.readdir(current)) {
      if (!(await look(path.join(current, entry)))) {
        return false;
      }
    }
    return true;
  };
  return look(target).catch(() => false);
}

/** `older-data-2026-12-24`, and `older-data-2026-12-24-2` for a second one that day. */
const SET_ASIDE_NAME = /^(older|newer)-data-(\d{4}-\d{2}-\d{2})(?:-(\d+))?$/;

/** The empty file in a set-aside folder whose data the person asked for on the app's page. */
export const USE_AT_NEXT_START = 'use-at-next-start';

/** Whether an entry of an app's data folder is data the Hub set aside there: no move and no permission sweep touches it. */
export const isSetAsideName = (name: string): boolean => SET_ASIDE_NAME.test(name);

/** The folders with data set aside in an app's data folder, newest first. A link by such a name is not the Hub's. */
export async function setAsideFolders(appDataDir: string): Promise<{ name: string; side: DataSide }[]> {
  const entries = await fs.promises.readdir(appDataDir, { withFileTypes: true }).catch(() => []);
  return entries
    .flatMap((entry) => {
      const [, side, date, count] = (entry.isDirectory() && SET_ASIDE_NAME.exec(entry.name)) || [];
      return side && date ? [{ name: entry.name, side: side as DataSide, date, count: Number(count ?? 1) }] : [];
    })
    .sort((a, b) => b.date.localeCompare(a.date) || b.count - a.count)
    .map(({ name, side }) => ({ name, side }));
}

/** The `count`th name for data of `side` set aside today, by the Hub's clock and time zone. */
export function setAsideName(side: DataSide, count: number, now = new Date()): string {
  const date = [now.getFullYear(), now.getMonth() + 1, now.getDate()].map((part) => String(part).padStart(2, '0')).join('-');
  return `${side}-data-${date}${count > 1 ? `-${count}` : ''}`;
}
