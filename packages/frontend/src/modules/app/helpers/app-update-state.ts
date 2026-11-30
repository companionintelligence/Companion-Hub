import { compareAppVersions, hasUpdateAvailable } from '@ci-hub/common/validation';
import type { AppInfo, AppMetadata } from '@/types/app.types';

/** The app record's fields this reads. The API sends null for a skip there is not; the generated type says otherwise. */
type AppVersionRecord = {
  version?: number | string | null;
  ignoredVersion?: number | string | null;
  ignoredDockerVersion?: string | null;
  status?: string | null;
};

/** What an app page says about the app's next version. The header tag and the action row read the same one. */
export interface AppUpdateState {
  /** An update is waiting: the Update button and the "is ready" tag show. */
  updateAvailable: boolean;
  /** The newest version was skipped with "Skip this version", and nothing newer is out. */
  versionIsSkipped: boolean;
  /** "Skip this version" can hide the waiting update. */
  canSkip: boolean;
  /** The newest version's name, for "Update to 2026.11.26". Null when the catalog gives none, or the same as the installed one. */
  latestVersionName: string | null;
}

const NO_UPDATE: AppUpdateState = { updateAvailable: false, versionIsSkipped: false, canSkip: false, latestVersionName: null };

export function appUpdateState(
  app: AppVersionRecord | null | undefined,
  info: Pick<AppInfo, 'version'>,
  metadata: Pick<NonNullable<AppMetadata>, 'latestVersion' | 'latestDockerVersion'> | null | undefined,
): AppUpdateState {
  // An app that is updating is on its way to the newest version, as the update-all sweep reads it too:
  // "is ready" beside its progress read as if the update had not started.
  if (!app || app.status === 'updating') {
    return NO_UPDATE;
  }

  // The one definition the update-all sweep and Home's update count use too.
  const versions = {
    installedCounter: app.version ?? 0,
    latestCounter: metadata?.latestVersion,
    installedVersion: info.version,
    latestVersion: metadata?.latestDockerVersion,
  };
  const updateAvailable = hasUpdateAvailable({ ...versions, ignoredCounter: app.ignoredVersion, ignoredVersion: app.ignoredDockerVersion });
  // Skipped: there would be an update but for the skip. A skip of an older release says nothing here.
  const versionIsSkipped = !updateAvailable && hasUpdateAvailable(versions);

  const latest = metadata?.latestDockerVersion?.trim();
  // Compared as versions, so `v2026.11.2` installed and `2026.11.2` in the catalog name no new version.
  const comparison = compareAppVersions(latest, info.version);
  const sameAsInstalled = comparison === null ? latest === info.version?.trim() : comparison === 0;
  const latestVersionName = latest && !sameAsInstalled ? latest : null;

  // A skip records the newest counter and image version, so it can hide any waiting update.
  return { updateAvailable, versionIsSkipped, canSkip: updateAvailable, latestVersionName };
}
