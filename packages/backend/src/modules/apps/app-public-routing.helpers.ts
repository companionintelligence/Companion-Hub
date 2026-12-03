import { extractAppUrn } from '@/common/helpers/app-helpers';
import { requiresHubLogin, servedOpenPort } from '@ci-hub/common/schemas';
import {
  type AppUrn,
  buildOriginServerName,
  buildPublicWebIdentity,
  normalizeStoredHostname,
  publishesPublicWebRoute,
  resolveRoutingSubdomain,
  sanitizeAppSubdomain,
  storedExposureForm,
} from '@ci-hub/common/types';
import type { AppFormHostPortFields } from './app-exposure.helpers';

export type AppPublicRoutingSnapshot = AppFormHostPortFields & {
  localSubdomain?: string | null;
  publicDomain?: string | null;
  exposed?: boolean | null;
  domain?: string | null;
};

/**
 * True when this app should participate in Companion Portal tunnel/DNS sync.
 *
 * The same rule compose builds the tunnel router under (`publishesPublicWebRoute`). Judge an
 * installed app by {@link publicRoutingSnapshotOf}, not by its row columns.
 */
export function publishesCloudflarePublicRoute(snapshot: AppFormHostPortFields): boolean {
  return publishesPublicWebRoute(snapshot);
}

type HubLoginFields = { enableAuth?: boolean | null; publicPaths?: readonly string[] | null } | null | undefined;

/**
 * Whether a save makes the Hub login cover something it left open before: the login switched back
 * on, or a path taken off the login-free list (`publicPaths`) while it stays on. What the app's
 * public address served without the login may still sit in Cloudflare's cache, so the caller has it
 * purged (`ExposureSyncService.purgeEdgeCache`).
 */
export function hubLoginCoversMore(before: HubLoginFields, after: HubLoginFields): boolean {
  if (!requiresHubLogin(after)) {
    return false;
  }
  if (!requiresHubLogin(before)) {
    return true;
  }
  const trim = (path: string) => path.replace(/\/+$/, '');
  // An exempt path lets everything under it through, so a path widened to its parent stays open.
  const stillOpen = (after?.publicPaths ?? []).map(trim);
  return (before?.publicPaths ?? []).map(trim).some((path) => !stillOpen.some((open) => path === open || path.startsWith(`${open}/`)));
}

/**
 * The Host the tunnel sends an app's requests to Traefik with, which Traefik's router for it names and
 * passes on to the app: `<app>-<device>-<org>.<local domain>`. Undefined when the app has no tunnel
 * route ({@link publishesCloudflarePublicRoute}).
 *
 * One function for both places that need it, so they cannot disagree: compose writes the router from
 * it, and the app's env lists it among the Hosts its gateway answers (`gatewayAllowedHosts`).
 */
export function cloudflareOriginHostnameFor(
  form: AppPublicRoutingSnapshot,
  appUrn: AppUrn,
  org: { hubSubdomain?: string | null; slug?: string | null } | null | undefined,
  localDomain: string,
): string | undefined {
  if (!publishesCloudflarePublicRoute(form)) {
    return undefined;
  }
  const { appName, appStoreId } = extractAppUrn(appUrn);
  return buildOriginServerName({
    appSubdomain: form.localSubdomain || `${appName}-${appStoreId}`,
    hubSubdomain: org?.hubSubdomain,
    orgSlug: org?.slug,
    localDomain,
  });
}

/**
 * An app row with its exposure read from the stored install form, which compose is generated
 * from. The row's `exposed_local` defaults to true for an exposable app installed without
 * exposure settings, so judging the row itself published a route that compose never built.
 */
export function publicRoutingSnapshotOf<T extends AppPublicRoutingSnapshot & { config?: unknown }>(app: T): T {
  return { ...app, ...storedExposureForm(app) };
}

/**
 * The address a guest can open an app on from anywhere, or `null` when it has none.
 *
 * Worked out here because the guest dashboard cannot: it is signed out, so it has neither the
 * organization and Hub names the hostname is built from nor the stored install form, which is
 * withheld from it. Same order as the app page: a custom hostname Companion Portal has wired, then
 * the name the tunnel sync publishes. An app with its own `exposed` domain keeps the entry the
 * dashboard already gives it.
 *
 * `platformNameRefused` says the last sync refused that published name. A custom hostname has its
 * own ingress rule and can go on serving through a refusal, so it is still offered.
 */
export function guestPublicUrl(
  app: Parameters<typeof storedExposureForm>[0] & {
    appName: string;
    appStoreSlug: string;
    localSubdomain?: string | null;
    publicDomain?: string | null;
    customDomain?: string | null;
    exposed?: boolean | null;
    domain?: string | null;
  },
  info: { exposable?: boolean },
  hub: { orgSlug?: string | null; hubSubdomain?: string | null; domain?: string | null },
  platformNameRefused = false,
): string | null {
  // First, so a custom hostname left on the row of an app that moved off Public web is not offered: no tunnel route serves it.
  if (!info.exposable || !publishesPublicWebRoute(storedExposureForm(app))) {
    return null;
  }

  const customDomain = normalizeStoredHostname(app.customDomain);
  if (customDomain) {
    return `https://${customDomain}`;
  }

  if ((app.exposed && app.domain) || platformNameRefused) {
    return null;
  }

  // No `hubSubdomain` is not a reason to stop: a registration without one is published as `<app>-<org>`.
  const publicDomainRoot = app.publicDomain?.trim() || hub.domain?.trim();
  if (!hub.orgSlug || !publicDomainRoot) {
    return null;
  }

  return buildPublicWebIdentity({
    appSubdomain: resolveRoutingSubdomain(app.localSubdomain, app.appName, app.appStoreSlug),
    hubSubdomain: hub.hubSubdomain,
    orgSlug: hub.orgSlug,
    publicDomainRoot,
  }).publicUrl;
}

// Defined in @ci-hub/common so the install form's edit dialog shows what this builder serves.
export { requiresHubLogin };

/**
 * True when this app will actually EMIT a public identity into its compose env.
 *
 * Deliberately narrower than {@link publishesCloudflarePublicRoute}, which is
 * about what gets sent to Companion Portal. `generateEnvFile` only sets `isExposed` (and
 * therefore only writes `APP_PUBLIC_URL` / `APP_PUBLIC_HOSTNAME`, and only
 * applies a custom-domain override) for `exposedLocal && !openPort`. An app on
 * an open host port, which a form with no `openPort` is, still gets its tunnel
 * router (`prepareAppComposeDir`), but its env names the LAN address, so it never
 * learns a custom hostname.
 *
 * Binding a custom domain to an app outside this set would store the hostname,
 * raise a "restart required" badge, and then change nothing on the restart,
 * while the UI advertised an address the container had never been told about.
 */
export function canServeOnCustomDomain(snapshot: AppFormHostPortFields): boolean {
  return Boolean(snapshot.exposedLocal) && !servedOpenPort(snapshot);
}

// Defined in @ci-hub/common so the frontend builds the same hostname the tunnel sync publishes.
export { resolveRoutingSubdomain };

/**
 * The label Companion Portal files an app under. A name someone set is read the way a save stores it
 * (`normalizeSubmittedForm`), so a row written before saves did that is not a move. The routing name is
 * left as it is because the Portal keeps the underscore in a custom app's `<app>-_user`.
 */
function publishedLabel(localSubdomain: string | null | undefined, appName: string, appStoreSlug: string): string {
  const name = resolveRoutingSubdomain(localSubdomain, appName, appStoreSlug);
  return localSubdomain?.trim() ? sanitizeAppSubdomain(name) : name;
}

/**
 * Returns true when a config save changes the public hostname/subdomain Companion Portal
 * publishes, so the previous DNS record must be released before the new one is created.
 *
 * `defaultPublicDomain` is the domain the tunnel sync publishes a row with no stored one on. A save
 * that names that domain, as the Settings form does, leaves the app where it is.
 */
export function didPublicRoutingIdentityChange(
  before: AppPublicRoutingSnapshot,
  after: AppPublicRoutingSnapshot,
  appName: string,
  appStoreSlug: string,
  defaultPublicDomain: string,
): boolean {
  const wasPublished = publishesCloudflarePublicRoute(before);
  const willPublish = publishesCloudflarePublicRoute(after);

  if (!wasPublished && !willPublish) {
    return false;
  }

  if (wasPublished !== willPublish) {
    return true;
  }

  const oldSubdomain = publishedLabel(before.localSubdomain, appName, appStoreSlug);
  const newSubdomain = publishedLabel(after.localSubdomain, appName, appStoreSlug);
  const oldPublicDomain = before.publicDomain?.trim() || defaultPublicDomain;
  const newPublicDomain = after.publicDomain?.trim() || defaultPublicDomain;

  return oldSubdomain !== newSubdomain || oldPublicDomain !== newPublicDomain;
}
