import path from 'node:path';
import { isSafeCatalogSlug } from './catalog-snapshot-index';

/**
 * Installed apps a `ci_cloud_api` store no longer offers, written by the store sync next to
 * `repos/<store>/apps/`.
 *
 * The sync never prunes, so a withdrawn app keeps its synced folder, and a newer revision left in it
 * reads as an update that can only fail. The mark stops that offer and nothing else: no folder is
 * changed or removed, and the next sync that finds the app offered again drops the mark.
 */
export const CATALOG_WITHDRAWN_FILE = 'catalog-withdrawn.json';

export type CatalogWithdrawnApps = {
  version: 1;
  /** The app store URL that answered (`<portal>/api`). A mark another Portal made does not apply. */
  source: string;
  slugs: string[];
};

export function catalogWithdrawnPath(repoPath: string): string {
  return path.join(repoPath, CATALOG_WITHDRAWN_FILE);
}

/** The slugs `source` was found to no longer offer. None for a missing or unreadable file. */
export function parseCatalogWithdrawnSlugs(raw: unknown, source: string): string[] {
  const value = (raw ?? {}) as Partial<Record<keyof CatalogWithdrawnApps, unknown>>;
  if (value.version !== 1 || value.source !== source || !Array.isArray(value.slugs)) {
    return [];
  }
  return value.slugs.filter(isSafeCatalogSlug);
}
