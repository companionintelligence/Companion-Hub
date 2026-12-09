/**
 * What `POST /api/app-lifecycle/rehydrate` answers, as `code` with `success: false`, while the Hub's app
 * catalog is still downloading. The restore waits a minute for the download, then gives up for that
 * pass. The Hub's own restore after pairing tries again at its next pass. Nothing was restored yet and
 * nothing failed, so the restore page waits for that restore rather than reporting a failure.
 *
 * Shared because both ends of one contract need it: the route answers with it and the restore page
 * waits on it.
 */
export const REHYDRATE_CATALOG_DOWNLOADING = 'CATALOG_DOWNLOADING';
