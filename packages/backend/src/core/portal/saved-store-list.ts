import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/**
 * Portal's whole `/store` listing as the last store sync received it, with the `ETag` it came with, next to
 * `repos/<store>/apps/`.
 *
 * A request that names the `ETag` (`If-None-Match`) is answered with an empty 304 while the listing is
 * unchanged, and this copy stands in for the answer. It holds what Portal sent and nothing about the app
 * folders made from it, so a sync checks every folder after a 304 too.
 */
const SAVED_STORE_LIST_FILE = 'store-list.json';

export type StoreListRow = { id: string; slug?: string; [key: string]: unknown };

type SavedStoreList = {
  version: 1;
  /** The app store URL the listing came from (`<portal>/api`). An `ETag` says nothing to another Portal. */
  source: string;
  etag: string;
  apps: StoreListRow[];
};

function savedStoreListPath(repoPath: string): string {
  return path.join(repoPath, SAVED_STORE_LIST_FILE);
}

/** The listing saved from `source`. Null when there is none to rely on, and the whole listing has to be asked for. */
export async function readSavedStoreList(repoPath: string, source: string): Promise<SavedStoreList | null> {
  try {
    const saved = JSON.parse(await fs.promises.readFile(savedStoreListPath(repoPath), 'utf-8')) as Partial<SavedStoreList> | null;
    if (saved?.version === 1 && saved.source === source && saved.etag && Array.isArray(saved.apps)) {
      return saved as SavedStoreList;
    }
  } catch {
    // Missing or cut off.
  }
  return null;
}

export async function writeSavedStoreList(repoPath: string, list: Omit<SavedStoreList, 'version'>): Promise<void> {
  const filePath = savedStoreListPath(repoPath);
  // Syncs can overlap. Each writes a file of its own and puts it in place whole, so an `ETag` never ends up
  // next to another sync's listing.
  const tmpPath = `${filePath}.${randomUUID()}.tmp`;
  try {
    await fs.promises.writeFile(tmpPath, JSON.stringify({ version: 1, ...list } satisfies SavedStoreList));
    await fs.promises.rename(tmpPath, filePath);
  } catch (error) {
    await fs.promises.rm(tmpPath, { force: true }).catch(() => undefined);
    throw error;
  }
}
