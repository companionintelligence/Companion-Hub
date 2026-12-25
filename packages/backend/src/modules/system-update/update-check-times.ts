import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR } from '@/common/constants';

/** Where the daily check keeps its times, so they outlast a restart and a computer that is off every night. */
export const UPDATE_CHECK_PATH = path.join(DATA_DIR, 'state', 'hub-update-check.json');

/** In milliseconds since 1970. The file holds them as ISO dates, for whoever reads it. */
export interface UpdateCheckTimes {
  /** When the daily check last looked for a newer Hub. */
  lastCheckAt: number | null;
  /** Since when a newer Hub is downloaded and waits until nobody is using this one. */
  waitingSince: number | null;
}

/** The times from before this start. A file that is missing or cut short counts as a check that never ran. */
export function readUpdateCheckTimes(): UpdateCheckTimes {
  try {
    const { lastCheckAt, waitingSince } = JSON.parse(fs.readFileSync(UPDATE_CHECK_PATH, 'utf8'));
    return { lastCheckAt: toTime(lastCheckAt), waitingSince: toTime(waitingSince) };
  } catch {
    return { lastCheckAt: null, waitingSince: null };
  }
}

/** False when they could not be written, on a full disk for one. */
export function writeUpdateCheckTimes({ lastCheckAt, waitingSince }: UpdateCheckTimes): boolean {
  try {
    fs.writeFileSync(UPDATE_CHECK_PATH, JSON.stringify({ lastCheckAt: toIso(lastCheckAt), waitingSince: toIso(waitingSince) }));
    return true;
  } catch {
    return false;
  }
}

function toTime(iso: unknown): number | null {
  const time = typeof iso === 'string' ? Date.parse(iso) : Number.NaN;
  return Number.isNaN(time) ? null : time;
}

function toIso(time: number | null): string | null {
  return time === null ? null : new Date(time).toISOString();
}
