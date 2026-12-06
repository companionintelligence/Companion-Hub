import type { AppInfo } from '@ci-hub/common/schemas';
import { extractAppUrn } from '@/common/helpers/app-helpers';
import { isOfficialStoreApp } from './official-store.predicate';

/**
 * The marketplace slug of Companion Scan, the Scan server a person's headset and phone apps sign in
 * to: the app's directory in CI-Marketplace (`apps/ci-web-xr-scan`). The Hub records an installed
 * app under that slug as its `appName`, the first half of its URN (`<appName>:<appStoreSlug>`).
 */
export const COMPANION_SCAN_APP_ID = 'ci-web-xr-scan';

/**
 * Whether an installed app is the official Companion Scan: the one app, besides Memory, that a
 * device app's Portal token may reach through the edge (`AuthController.admitDeviceAppBearer`),
 * and the one whose CORS preflights the edge passes without a login.
 *
 * Keyed on INSTALL PROVENANCE, exactly as `isMemoryProviderApp` is: the app directory is
 * `ci-web-xr-scan` AND the Hub recorded the install as coming from the official CI-Marketplace
 * store. The store segment of the URN is the Hub's own record of where the app came from, not a
 * field of the app's config.json, and no other store can claim the `ci-marketplace` slug. So an app
 * from a third-party store that calls itself `ci-web-xr-scan` installs as `ci-web-xr-scan:<their-slug>`
 * and fails here, and so does a custom app. `id`/`source`/`provider` are manifest fields any app
 * can declare, and are not consulted.
 */
export function isCompanionScanApp(info: Pick<AppInfo, 'urn'>): boolean {
  try {
    return extractAppUrn(info.urn).appName === COMPANION_SCAN_APP_ID && isOfficialStoreApp(info);
  } catch {
    // Malformed / missing URN → no provenance → not Companion Scan.
    return false;
  }
}
