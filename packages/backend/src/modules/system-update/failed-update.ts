import fs from 'node:fs';
import path from 'node:path';
import * as semver from 'semver';
import { DATA_DIR } from '@/common/constants';

/**
 * Where the updater container leaves an update it gave up on, for the Hub that runs afterwards. The
 * container writes it (stack-updater.ts), because the new version may never have come up to do so.
 */
export const FAILED_UPDATE_PATH = path.join(DATA_DIR, 'state', 'hub-update-failed.json');

/** The version that did not work on this Hub, and why, in a sentence for the person who runs it. */
export interface FailedUpdate {
  version: string;
  reason: string;
  /** Whether that version ran here at all. False when the update ended before that, for example on a full disk. */
  tried: boolean;
}

/** Whether `version` is newer than the running one. Only then does the Hub say how an update to it ended. */
export function isNewer(version: string, runningVersion: string | null): boolean {
  return semver.valid(version) !== null && (semver.valid(runningVersion) === null || semver.gt(version, runningVersion as string));
}

/** The last update that did not work, for as long as the Hub runs an older version than that one. */
export function readFailedUpdate(runningVersion: string | null): FailedUpdate | null {
  let record: Partial<FailedUpdate> | null;
  try {
    record = JSON.parse(fs.readFileSync(FAILED_UPDATE_PATH, 'utf8'));
  } catch {
    // The last update worked, or a full disk cut the file short.
    return null;
  }
  if (typeof record?.version !== 'string' || typeof record.reason !== 'string') return null;
  // Not newer: the Hub got there after all, slowly, or from the desktop app or the command line.
  if (!isNewer(record.version, runningVersion)) return null;
  return { version: record.version, reason: record.reason, tried: record.tried !== false };
}

/** Whether `version` is the one that did not work here, or an older one. Only a newer one is news. */
export function didNotWorkHere(version: string, failed: FailedUpdate | null): boolean {
  return failed !== null && !semver.gt(version, failed.version);
}

/**
 * For an update that ended while this Hub still runs. Throws when it can't be written, on a full disk for one,
 * and the record from before then stays.
 *
 * Renamed into place, because a record that the updater left belongs to root. The Hub may not write into that
 * file, but the folder is its own, so it can put another file there.
 */
export function writeFailedUpdate(failed: FailedUpdate): void {
  const temporary = `${FAILED_UPDATE_PATH}.tmp`;
  fs.writeFileSync(temporary, `${JSON.stringify(failed)}\n`);
  fs.renameSync(temporary, FAILED_UPDATE_PATH);
}

/** For an update that somebody else takes over, so the outcome of an older one is not mistaken for its own. */
export function forgetFailedUpdate(): void {
  try {
    fs.rmSync(FAILED_UPDATE_PATH, { force: true });
  } catch {
    // It is no reason to fail an update that has started. A Hub that gets to that version ignores the record.
  }
}
