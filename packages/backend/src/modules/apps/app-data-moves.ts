import fs from 'node:fs';
import path from 'node:path';
import type { DataMove } from '@ci-hub/common/schemas';
import { firstLinkOnTheWay } from '@/modules/docker/bind-mount-guard';
import {
  type DataSide,
  defaultDataSide,
  everyFile,
  isSetAsideName,
  lastChange,
  madeAt,
  otherSide,
  type PlaceWithNewData,
  setAsideFolders,
  setAsideName,
  USE_AT_NEXT_START,
} from './app-data-two-places';

/** The Hub's own files in an app's data folder, which a move from `.` never takes along. */
const HUB_OWNED_ROOT_ENTRIES = ['app.env', 'backups'];

/** What a file manager leaves in a folder someone opened in it. No app's data, and often in the old and the new place alike. */
const FILE_MANAGER_ENTRIES = ['.DS_Store', '.directory', 'desktop.ini', 'Thumbs.db'];

/** A move that cannot run. Stops the start that asked for it. The message is shown on the app's page, `cause` is the system's own error. */
export class AppDataMoveError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'AppDataMoveError';
  }
}

/** A rename in an app's data folder, as two paths below it. */
export type DataRename = readonly [from: string, to: string];

/**
 * Does renames the Hub's own user may not: only root or its owner can move a folder into another one,
 * and many containers write theirs as root. Answers whether all of them were done.
 */
export type RenameAsRoot = (renames: readonly DataRename[]) => Promise<boolean>;

/** What the app's page says about an app whose data was found in two places. */
export interface DataInTwoPlaces {
  inUse: DataSide;
  /** Where the data not in use is, below the app's data folder (`.` = that folder itself). */
  otherPath: string;
  /** The person asked for the other data: the app changes over when it next starts. */
  changesAtNextStart: boolean;
  /** False until the Hub has set the other data aside, which it does at a start. It still lies in its old place then. */
  canChange: boolean;
}

interface AppDataLayout {
  appName: string;
  /** The app's data folder, as the Hub sees it. */
  appDataDir: string;
  moves: readonly DataMove[];
  /**
   * The new version's bind-mount sources inside the data folder, relative to it: a move of a folder's
   * contents leaves what holds one of them where it is.
   */
  keepSources: readonly string[];
}

/** A folder with data the Hub set aside. */
interface SetAside {
  name: string;
  side: DataSide;
  /** The places it holds data of. */
  places: string[];
  /** The person asked for this data on the app's page. */
  asked: boolean;
}

const segmentsOf = (relative: string) => (relative === '.' ? [] : relative.split('/'));

const isDenied = (error: unknown) => ['EACCES', 'EPERM'].includes((error as NodeJS.ErrnoException).code ?? '');

async function lstatOrNull(target: string): Promise<fs.Stats | null> {
  return fs.promises.lstat(target).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') {
      return null;
    }
    throw error;
  });
}

/**
 * Carries out a listing's data moves in one app's data folder, and settles data found in two places.
 * Every step is a rename. Nothing is copied, overwritten or deleted but an empty folder, and a start cut
 * off at any point is continued by the next one.
 */
class AppDataFolder {
  /** The renames of this run, so that a failure can take them back. */
  private done: DataRename[] = [];
  /** The renames of this run that a later failure leaves as they are. */
  private readonly kept: DataRename[] = [];
  private readonly places: string[];

  constructor(
    private readonly layout: AppDataLayout,
    private readonly renameAsRoot?: RenameAsRoot,
  ) {
    this.places = [...new Set(layout.moves.map((move) => this.placeOf(move)))];
  }

  private at(relative: string): string {
    return path.join(this.layout.appDataDir, ...segmentsOf(relative));
  }

  /**
   * Where a move's data ends up as a whole: the outermost folder the listing moves it to. Two moves can
   * end in one (`.` → `data/app`, then `data` → `data/app/data`), and a later one can take it further.
   */
  private placeOf(move: DataMove): string {
    const { moves } = this.layout;
    let place = move.to;
    for (const later of moves.slice(moves.indexOf(move) + 1)) {
      place = later.from === place ? later.to : place;
    }
    const around = moves.map(({ to }) => to).filter((to) => place.startsWith(`${to}/`));
    return around.sort((a, b) => a.length - b.length)[0] ?? place;
  }

  /** For a move into a folder inside its own source, whether an entry of the source stays. Otherwise null: the source moves as a whole. */
  private stays(move: DataMove): ((entry: string) => boolean) | null {
    const from = segmentsOf(move.from);
    const to = segmentsOf(move.to);
    const isBelowFrom = (segments: string[]) => segments.length > from.length && from.every((segment, index) => segments[index] === segment);
    if (!isBelowFrom(to)) {
      return null;
    }
    // The first part of `to` below `from`, and of every other mount source below it.
    const kept = [to, ...this.layout.keepSources.map(segmentsOf).filter(isBelowFrom)].map((segments) => segments[from.length] as string);
    const names = new Set([...kept, ...FILE_MANAGER_ENTRIES, ...(from.length === 0 ? HUB_OWNED_ROOT_ENTRIES : [])].map((name) => name.toLowerCase()));
    return (entry) => names.has(entry.toLowerCase()) || (from.length === 0 && isSetAsideName(entry));
  }

  /** What a move still has to take from its old place. */
  private async pending(move: DataMove): Promise<DataRename[]> {
    const stays = this.stays(move);
    if (!stays) {
      return [[move.from, move.to]];
    }
    if (!(await lstatOrNull(this.at(move.from)))?.isDirectory()) {
      return [];
    }
    const entries = (await fs.promises.readdir(this.at(move.from))).sort();
    return entries.filter((entry) => !stays(entry)).map((entry) => [[...segmentsOf(move.from), entry].join('/'), `${move.to}/${entry}`]);
  }

  /** What a folder holds, or nothing when it is closed to the Hub. */
  private async entriesOf(relative: string): Promise<string[]> {
    return fs.promises.readdir(this.at(relative)).catch((error: unknown) => {
      if (isDenied(error)) {
        return [];
      }
      throw error;
    });
  }

  /**
   * Whether there is data at a path. An empty folder is none: the Hub makes a version's mount folders
   * ahead of its start. A folder closed to the Hub is one an app keeps its files in.
   */
  private async holdsFiles(relative: string): Promise<boolean> {
    try {
      const stat = await lstatOrNull(this.at(relative));
      return stat !== null && !(stat.isDirectory() && (await fs.promises.readdir(this.at(relative))).length === 0);
    } catch (error) {
      if (isDenied(error)) {
        return true;
      }
      throw error;
    }
  }

  /** Refuses a path whose existing parts run through a symbolic link: a rename would act wherever it points. */
  private async refuseLinks(...paths: string[]): Promise<void> {
    for (const relative of paths) {
      const link = await firstLinkOnTheWay(this.layout.appDataDir, segmentsOf(relative));
      if (link !== null) {
        throw new AppDataMoveError(
          `Can't move the data of "${this.layout.appName}": "${link}" in its data folder is a symbolic link. Put the real folder in its place, then start the app again.`,
        );
      }
    }
  }

  /** The first of a move's renames that would have to put old data over new. */
  private async firstInTwo(move: DataMove): Promise<DataRename | undefined> {
    for (const rename of await this.pending(move)) {
      if ((await this.holdsFiles(rename[0])) && (await this.holdsFiles(rename[1]))) {
        return rename;
      }
    }
    return undefined;
  }

  /** The places with data in both the old and the new place, each with the old place. */
  private async placesInTwo(moves: readonly DataMove[]): Promise<Map<string, string>> {
    const found = new Map<string, string>();
    for (const move of moves) {
      const place = this.placeOf(move);
      if (!found.has(place) && (await this.firstInTwo(move))) {
        found.set(place, move.from);
      }
    }
    return found;
  }

  /** The folders with data set aside, newest first. One that holds none of this listing's places is not offered. */
  private async setAside(): Promise<SetAside[]> {
    const found: SetAside[] = [];
    for (const folder of await setAsideFolders(this.layout.appDataDir)) {
      const places = [];
      for (const place of this.places) {
        if (await this.holdsFiles(`${folder.name}/${place}`)) {
          places.push(place);
        }
      }
      if (places.length > 0) {
        found.push({ ...folder, places, asked: (await lstatOrNull(this.at(`${folder.name}/${USE_AT_NEXT_START}`))) !== null });
      }
    }
    return found;
  }

  /** The set-aside data the app's page speaks of. */
  private async offered(): Promise<SetAside | undefined> {
    const folders = await this.setAside();
    return folders.find((folder) => folder.asked) ?? folders[0];
  }

  /** The folder to set data aside in: the last one for that side while it has none of `paths` (a start was cut off), or a new one. */
  private async folderFor(side: DataSide, paths: readonly string[]): Promise<string> {
    const last = (await setAsideFolders(this.layout.appDataDir)).find((folder) => folder.side === side);
    if (last) {
      const taken = await Promise.all(paths.map((relative) => lstatOrNull(this.at(`${last.name}/${relative}`))));
      if (taken.every((stat) => stat === null)) {
        return last.name;
      }
    }
    for (let count = 1; ; count++) {
      const name = setAsideName(side, count);
      if (!(await lstatOrNull(this.at(name)))) {
        return name;
      }
    }
  }

  private moveError([from, to]: DataRename, error: unknown): AppDataMoveError {
    const { code, message } = error as NodeJS.ErrnoException;
    const reason =
      code === 'EXDEV'
        ? "the two places are on different disks, which a move here can't cross. Move it there yourself, then start the app again."
        : isDenied(error)
          ? "it belongs to another user, and the Hub couldn't move it as root either. The Hub's log says why."
          : code === 'ENOSPC'
            ? 'the disk is full. Free some space, then start the app again.'
            : message;
    return new AppDataMoveError(`Can't move "${from}" to "${to}" for "${this.layout.appName}": ${reason}`, { cause: error });
  }

  /** Puts each `from` where its `to` is. Skips one that isn't there. Never replaces anything but an empty folder. */
  private async rename(renames: readonly DataRename[]): Promise<void> {
    const denied: DataRename[] = [];
    let denial: unknown;
    for (const rename of renames) {
      const [from, to] = rename;
      if (!(await lstatOrNull(this.at(from)))) {
        continue;
      }
      await this.refuseLinks(path.posix.dirname(from), path.posix.dirname(to));
      const destination = await lstatOrNull(this.at(to));
      if (destination && (await this.holdsFiles(to))) {
        if (await this.holdsFiles(from)) {
          throw new AppDataMoveError(`Can't move "${from}" to "${to}" for "${this.layout.appName}": both places hold files.`);
        }
        await fs.promises.rmdir(this.at(from)).catch(() => undefined);
        continue;
      }
      try {
        if (destination) {
          await fs.promises.rmdir(this.at(to));
        }
        await fs.promises.mkdir(path.dirname(this.at(to)), { recursive: true });
        await fs.promises.rename(this.at(from), this.at(to));
        this.done.push(rename);
      } catch (error) {
        if (!isDenied(error) || !this.renameAsRoot) {
          throw this.moveError(rename, error);
        }
        denied.push(rename);
        denial = error;
      }
    }
    if (denied.length === 0) {
      return;
    }
    // One helper container for all of them. Whatever it says, only what lies in its new place counts.
    await this.renameAsRoot?.(denied);
    const left: DataRename[] = [];
    for (const rename of denied) {
      ((await lstatOrNull(this.at(rename[0]))) === null ? this.done : left).push(rename);
    }
    if (left[0]) {
      throw this.moveError(left[0], denial);
    }
  }

  /** A later failure takes back only what comes after this. */
  private keep(): void {
    this.kept.push(...this.done);
    this.done = [];
  }

  /** Undoes this run's renames, last first. Whether everything is back where it was. */
  private async takeBack(): Promise<boolean> {
    const renames = this.done.reverse().map(([from, to]) => [to, from] as const);
    try {
      for (const rename of renames) {
        await this.rename([rename]);
      }
      return true;
    } catch {
      return false;
    } finally {
      this.done = [];
      await this.tidySetAside();
    }
  }

  private async dropNote(folder: string): Promise<void> {
    await fs.promises.rm(this.at(`${folder}/${USE_AT_NEXT_START}`), { force: true }).catch(() => undefined);
  }

  /** Removes set-aside folders without data, and the note in them: one just emptied, or made for data that could then not be moved into it. */
  private async tidySetAside(): Promise<void> {
    const withData = new Set((await this.setAside()).map(({ name }) => name));
    for (const { name } of await setAsideFolders(this.layout.appDataDir)) {
      if (withData.has(name)) {
        continue;
      }
      await this.dropNote(name);
      for (const place of this.places) {
        if (await firstLinkOnTheWay(this.layout.appDataDir, [name, ...segmentsOf(place)])) {
          continue;
        }
        for (let segments = [name, ...segmentsOf(place)]; segments.length > 0; segments = segments.slice(0, -1)) {
          // `rmdir` takes only an empty folder. One that isn't there, or isn't empty, stays as it is.
          await fs.promises.rmdir(this.at(segments.join('/'))).catch(() => undefined);
        }
      }
    }
  }

  /** For the app's page. Reads only. */
  async inTwoPlaces(): Promise<DataInTwoPlaces | null> {
    const folder = await this.offered();
    if (folder) {
      return { inUse: otherSide(folder.side), otherPath: folder.name, changesAtNextStart: folder.asked, canChange: true };
    }
    const [oldPlace] = (await this.placesInTwo(this.layout.moves)).values();
    return oldPlace === undefined ? null : { inUse: 'newer', otherPath: oldPlace, changesAtNextStart: false, canChange: false };
  }

  /**
   * Notes that the app is to go on with `use` from its next start. Moves nothing: the app may be running.
   *
   * @returns whether a start has something to change now, or null when there is no other data any more
   */
  async askFor(use: DataSide): Promise<boolean | null> {
    const folder = await this.offered();
    if (!folder) {
      return null;
    }
    const note = this.at(`${folder.name}/${USE_AT_NEXT_START}`);
    if (folder.side !== use) {
      await fs.promises.rm(note, { force: true });
      return false;
    }
    if (!folder.asked) {
      // `wx` never writes through a link an app may have put there.
      await fs.promises.writeFile(note, '', { flag: 'wx' });
    }
    return true;
  }

  /** Changes over to the data the person asked for on the app's page, and sets aside what was in use. */
  private async changeOver(asked: SetAside): Promise<void> {
    try {
      for (const place of asked.places) {
        await this.refuseLinks(`${asked.name}/${place}`);
        // Not there when an earlier start was cut off between the two renames.
        if (await this.holdsFiles(place)) {
          await this.rename([[place, `${await this.folderFor(otherSide(asked.side), [place])}/${place}`]]);
        }
        await this.rename([[`${asked.name}/${place}`, place]]);
      }
    } catch (error) {
      // Asked for once and not possible: the next start goes on with the data the app had.
      if (await this.takeBack()) {
        await this.dropNote(asked.name);
      }
      throw error;
    }
    await this.tidySetAside();
    this.keep();
  }

  /**
   * What an earlier refused start has to give back. A Hub from before this moved the old entries one by
   * one, in order, and refused to start the app at the first that was in both places. Those it had moved
   * by then lie among the newer data, made before the folder they are in.
   *
   * So does all of a folder whose move went through. There, the entry now in both places was moved too,
   * some entry comes after it, or one was changed since the folder was made. Nothing goes back then.
   */
  private async movedByARefusedStart(): Promise<DataRename[]> {
    const back: DataRename[] = [];
    for (const move of this.layout.moves) {
      const inTwo = await this.firstInTwo(move);
      const stays = this.stays(move);
      const made = stays && (await madeAt(this.at(move.to)));
      if (stays && made) {
        for (const entry of await this.entriesOf(move.to)) {
          const now = `${move.to}/${entry}`;
          const before = [...segmentsOf(move.from), entry].join('/');
          const { birthtimeMs } = await fs.promises.lstat(this.at(now));
          if (birthtimeMs === 0 || birthtimeMs >= made || stays(entry)) {
            continue;
          }
          if ((inTwo && before >= inTwo[0]) || !(await everyFile(this.at(now), (stat) => lastChange(stat) < made))) {
            return [];
          }
          back.push([now, before]);
        }
      }
      if (inTwo) {
        // The refused start got no further than this.
        break;
      }
    }
    return back;
  }

  /** Which data the app goes on with, asked once for the whole listing: its places belong together. */
  private async decide(inTwo: Map<string, string>): Promise<DataSide> {
    await this.rename(await this.movedByARefusedStart());
    // The app never ran with these among its newer data. Put back there, it would run on a mix of the two.
    this.keep();
    const withNewData: PlaceWithNewData[] = [];
    for (const place of this.places) {
      if (await this.holdsFiles(place)) {
        const oldPlace = inTwo.get(place);
        withNewData.push({ newer: this.at(place), older: oldPlace === undefined ? null : this.at(oldPlace) });
      }
    }
    return defaultDataSide(withNewData);
  }

  /** @returns what was moved, as `from → to` lines */
  async apply(warn: (message: string) => void): Promise<string[]> {
    const { moves, appName } = this.layout;
    await this.refuseLinks(...moves.flatMap(({ from, to }) => [from, to]));
    await this.tidySetAside();
    const asked = (await this.setAside()).find((folder) => folder.asked);
    if (asked) {
      await this.changeOver(asked);
    }

    // Where older data is set aside, or the person just asked for the newer, the app goes on with the newer: anything
    // still in the old place belongs to the older.
    const settled = await this.offered();
    const goOnWithNewer = new Set([...(settled?.side === 'older' ? settled.places : []), ...(asked?.side === 'newer' ? asked.places : [])]);
    let foundInTwo = false;
    let use: DataSide | undefined;
    try {
      for (const [index, move] of moves.entries()) {
        // This move and the later ones, so that nothing is moved into a place before all is known about it.
        const inTwo = await this.placesInTwo(moves.slice(index));
        if (inTwo.size > 0) {
          foundInTwo = true;
          use ??= goOnWithNewer.size > 0 ? 'newer' : await this.decide(inTwo);
        }
        for (const place of inTwo.keys()) {
          if (use === 'newer') {
            goOnWithNewer.add(place);
          } else {
            await this.rename([[place, `${await this.folderFor('newer', [place])}/${place}`]]);
          }
        }
        const pending = await this.pending(move);
        if (goOnWithNewer.has(this.placeOf(move))) {
          const older = await this.asideFor(pending);
          foundInTwo ||= older.length > 0;
          await this.rename(older);
        } else {
          await this.rename(pending);
        }
      }
    } catch (error) {
      if (!foundInTwo) {
        throw error;
      }
      // The app ran with the newer data until now, so it can go on with it. Not with a mix of the two.
      if (!(await this.takeBack()) && use === 'older') {
        throw error;
      }
      const reason = error instanceof Error ? error.message : String(error);
      warn(`The data of "${appName}" is in two places, and the Hub could not set one aside. It goes on with the newer data. ${reason}`);
    }
    return [...this.kept, ...this.done].map(([from, to]) => `${from} → ${to}`);
  }

  /** The renames that set aside what a move still finds in its old place. */
  private async asideFor(pending: readonly DataRename[]): Promise<DataRename[]> {
    const withFiles: DataRename[] = [];
    for (const rename of pending) {
      if (await this.holdsFiles(rename[0])) {
        withFiles.push(rename);
      }
    }
    const aside = await this.folderFor(
      'older',
      withFiles.map(([, to]) => to),
    );
    return withFiles.map(([from, to]) => [from, `${aside}/${to}`]);
  }
}

/**
 * Carries out a listing's data moves (`data_moves`, see dataMoveSchema) in the app's data folder, in
 * order. Each moves only what is still in its old place, so running them again does nothing. Data that
 * is in both the old and the new place is never merged: the app goes on with one of them
 * (`defaultDataSide`, or what the person chose since) and the other is set aside in the data folder.
 *
 * Call it only while none of the app's containers run.
 *
 * @returns what was moved, as `from → to` lines
 */
export async function applyAppDataMoves(
  params: AppDataLayout & { renameAsRoot?: RenameAsRoot; warn?: (message: string) => void },
): Promise<string[]> {
  try {
    return await new AppDataFolder(params, params.renameAsRoot).apply(params.warn ?? (() => undefined));
  } catch (error) {
    if (error instanceof AppDataMoveError) {
      throw error;
    }
    throw new AppDataMoveError(`Can't move the data of "${params.appName}": ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** Whether an app's data is in two places, and which of the two it uses. Reads only. */
export async function readDataInTwoPlaces(layout: AppDataLayout): Promise<DataInTwoPlaces | null> {
  return new AppDataFolder(layout).inTwoPlaces();
}

/** See {@link AppDataFolder.askFor}. */
export async function askForAppData(layout: AppDataLayout, use: DataSide): Promise<boolean | null> {
  return new AppDataFolder(layout).askFor(use);
}
