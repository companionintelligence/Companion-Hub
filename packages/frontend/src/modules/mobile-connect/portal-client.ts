/**
 * Minimal client for the CI cloud control plane (the Portal) used by the
 * mobile Hub picker. Cloud connect always starts on production (`hub.ci.computer`).
 * `CI_CLOUD_URL` / `CI_HUB_ENVIRONMENT` belong to the Hub appliance, not the
 * phone — a `cihub up dev` frontend must not silently aim TestFlight / Play /
 * Simulator Sign in at the internal Portal. Advanced can override the Companion
 * URL, to that internal host too. Only a `hub.companionintelligence.com` left
 * behind by an older build is ignored, so old installs migrate to production.
 *
 * All requests go through the Tauri HTTP plugin (`@tauri-apps/plugin-http`)
 * rather than the webview `fetch`, so cross-origin cookie/CORS limitations of a
 * `tauri://localhost` origin don't apply.
 *
 * The Portal is better-auth + Hono on Cloudflare Workers. OIDC PKCE yields an
 * opaque access token that `GET /api/devices` rejects (401) — that token is
 * valid on `GET /api/users/me/apps?slug=hub` (`oauthBearerMiddleware`). The
 * app no longer signs in with email/password itself; `kind: 'session'` is what
 * that path produced, and `/api/devices` is where it listed Hubs.
 */

import { hubWordedSignInRefusal } from '@/lib/portal-auth-errors';

/** Phone cloud-connect Companion URL. Not derived from Hub appliance env. */
export const DEFAULT_PORTAL_URL = 'https://hub.ci.computer';

export interface PortalAuth {
  token: string | null;
  cookie: string | null;
  /**
   * `oauth` = OIDC access token; `session` = email/password cookie/token; `code` = a finished cloud-connect
   * sign-in whose code is not spent yet ({@link signInCode}).
   */
  kind?: 'session' | 'oauth' | 'code';
  /**
   * The cloud-connect sign-in's code and PKCE verifier, kept unspent until a Hub is picked: the Hubs are
   * listed with it (`POST /api/users/me/apps/by-code`), then it is exchanged once with that Hub's
   * `resource`, so Portal addresses the id_token to that Hub and no other Hub can spend it.
   */
  signInCode?: { code: string; verifier: string } | null;
  /**
   * Portal id_token from cloud connect. The Hub the person picks can turn this
   * into a local session, so they are not asked to sign in a second time.
   */
  idToken?: string | null;
}

export interface HubDevice {
  /** Device registration id (stable per appliance). */
  id: string;
  /** Human-friendly label for the list. */
  name: string;
  /** What Portal lists (`active` | `pending` | `inactive`), or `unknown`. Never whether it answers: see {@link probeHub}. */
  status: string;
  /** Fully-qualified appliance Hub URL, e.g. https://hub-cp-apple-acme.ci.computer */
  hubUrl: string | null;
  /** What Portal addresses an id_token to this Hub with (`urn:ci:device:<id>`), as it lists the Hub. */
  resource?: string | null;
  organizationId?: string;
  /** Optional LAN IP address advertised by device or local network discovery. */
  lanIp?: string | null;
  /** Optional direct LAN base URL (e.g. http://192.168.1.50:5002). */
  lanUrl?: string | null;
}

async function nativeFetch(): Promise<typeof fetch> {
  try {
    const http = await import('@tauri-apps/plugin-http');
    if (typeof http.fetch === 'function') {
      return http.fetch as unknown as typeof fetch;
    }
  } catch {
    // ios:dev often has no Tauri HTTP IPC — fall through to window.fetch.
  }
  return globalThis.fetch.bind(globalThis);
}

function normalizePortalUrl(url: string): string {
  return url.trim().replace(/\/+$/, '') || DEFAULT_PORTAL_URL;
}

/**
 * Written by builds that saved whatever the Advanced form held, the internal
 * host included, so a stored internal host here is a leftover, not a choice.
 */
const LEGACY_PORTAL_URL_STORAGE_KEY = 'ci-hub.portalUrl';
/** Only ever written by an explicit Save URL, so whatever it holds is honoured, internal host or not. */
const PORTAL_URL_STORAGE_KEY = 'ci-hub.portalUrl.v2';
const PORTAL_AUTH_STORAGE_KEY = 'ci-hub.portalAuth';

/** Portal Hub URL for the next browser OIDC hop. Independent of the chosen appliance. */
export function readPersistedPortalUrl(): string {
  try {
    if (typeof localStorage === 'undefined') return DEFAULT_PORTAL_URL;

    const chosen = localStorage.getItem(PORTAL_URL_STORAGE_KEY);
    if (chosen) return normalizePortalUrl(chosen);

    const legacy = localStorage.getItem(LEGACY_PORTAL_URL_STORAGE_KEY);
    if (legacy && !legacy.toLowerCase().includes('companionintelligence.com')) {
      return normalizePortalUrl(legacy);
    }
    return DEFAULT_PORTAL_URL;
  } catch {
    return DEFAULT_PORTAL_URL;
  }
}

export function persistPortalUrl(url: string): string {
  const next = normalizePortalUrl(url);
  try {
    localStorage.setItem(PORTAL_URL_STORAGE_KEY, next);
    localStorage.removeItem(LEGACY_PORTAL_URL_STORAGE_KEY);
  } catch {
    /* private mode / quota */
  }
  return next;
}

export function writePortalAuth(auth: PortalAuth): void {
  try {
    sessionStorage.setItem(PORTAL_AUTH_STORAGE_KEY, JSON.stringify(auth));
  } catch {
    /* ignore */
  }
}

/** Forget the Portal sign-in. The next visit to `/connect` starts at Log in. */
export function clearPortalAuth(): void {
  try {
    sessionStorage.removeItem(PORTAL_AUTH_STORAGE_KEY);
  } catch {
    /* ignore */
  }
}

export function readStoredPortalAuth(): PortalAuth | null {
  try {
    const raw = sessionStorage.getItem(PORTAL_AUTH_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as PortalAuth;
    const signInCode = parsed.signInCode;
    if (
      parsed.kind === 'code' &&
      typeof signInCode?.code === 'string' &&
      typeof signInCode.verifier === 'string' &&
      signInCode.code &&
      signInCode.verifier
    ) {
      return { token: null, cookie: null, kind: 'code', signInCode: { code: signInCode.code, verifier: signInCode.verifier } };
    }
    if (!(parsed.token || parsed.cookie)) return null;
    const idToken = typeof parsed.idToken === 'string' && parsed.idToken.trim() ? parsed.idToken : null;
    return {
      token: parsed.token ?? null,
      cookie: parsed.cookie ?? null,
      kind: parsed.kind === 'oauth' ? 'oauth' : 'session',
      ...(idToken ? { idToken } : {}),
    };
  } catch {
    return null;
  }
}

/** Pull the Hub URL out of a device's app list (the privileged "hub" app). */
function hubUrlForDevice(device: { apps?: Array<{ slug?: string; name?: string; url?: string }> }): string | null {
  const apps = device.apps ?? [];
  const hub = apps.find((a) => a.slug === 'hub' || /hub/i.test(a.name ?? ''));
  return hub?.url ?? null;
}

/**
 * The person's Hubs from Portal's app list, asked once per name Portal may list the Hub under. `ask`
 * fetches one slug's list: with an access token (`GET /me/apps`) or with the unspent sign-in code
 * (`POST /me/apps/by-code`, paired Hubs only).
 */
async function listHubsFromApps(ask: (slug: string) => Promise<Response>): Promise<HubDevice[]> {
  // Portal matches application.slug or application.name. The Hub appliance
  // is usually slug `hub`; try the first-party aliases if that is empty.
  const slugs = ['hub', 'ci-hub', 'OS Hub'];
  const seen = new Set<string>();
  const devices: HubDevice[] = [];

  for (const slug of slugs) {
    const res = await ask(slug);
    if (!res.ok) {
      throw new Error(`Could not load your Hubs (${res.status}).`);
    }
    const body = (await res.json()) as {
      apps?: Array<{ slug?: string; url?: string; deviceName?: string; deviceSlug?: string; resource?: string }>;
    };
    for (const app of body.apps ?? []) {
      const key = app.url || app.deviceSlug || app.deviceName;
      if (!key || seen.has(key)) continue;
      seen.add(key);
      devices.push({
        id: app.deviceSlug || app.url || key,
        name: app.deviceName || app.deviceSlug || key,
        // Portal's app list says nothing about whether the Hub is up.
        status: 'unknown',
        hubUrl: app.url ?? null,
        resource: typeof app.resource === 'string' && app.resource.startsWith('urn:ci:device:') ? app.resource : null,
      });
    }
    if (devices.length > 0) break;
  }

  return devices;
}

async function listHubsWithOauthToken(auth: PortalAuth, portal: string, doFetch: typeof fetch): Promise<HubDevice[]> {
  const headers: Record<string, string> = {};
  if (auth.token) headers.Authorization = `Bearer ${auth.token}`;
  return listHubsFromApps((slug) =>
    doFetch(`${portal}/api/users/me/apps?slug=${encodeURIComponent(slug)}`, { method: 'GET', headers, signal: AbortSignal.timeout(15_000) }),
  );
}

/** The Hubs listed with the unspent sign-in code: it stays unspent, for the Hub the person picks. */
async function listHubsWithSignInCode(signInCode: { code: string; verifier: string }, portal: string, doFetch: typeof fetch): Promise<HubDevice[]> {
  return listHubsFromApps((slug) =>
    doFetch(`${portal}/api/users/me/apps/by-code?slug=${encodeURIComponent(slug)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ code: signInCode.code, code_verifier: signInCode.verifier }),
      signal: AbortSignal.timeout(15_000),
    }),
  );
}

/** List the Hub appliances the authenticated user owns. */
export async function listHubDevices(auth: PortalAuth, portalUrl = DEFAULT_PORTAL_URL): Promise<HubDevice[]> {
  const portal = normalizePortalUrl(portalUrl);
  const doFetch = await nativeFetch();

  if (auth.kind === 'code' && auth.signInCode) {
    return listHubsWithSignInCode(auth.signInCode, portal, doFetch);
  }
  if (auth.kind === 'oauth') {
    return listHubsWithOauthToken(auth, portal, doFetch);
  }

  const headers: Record<string, string> = {};
  if (auth.token) headers.Authorization = `Bearer ${auth.token}`;
  if (auth.cookie) headers.Cookie = auth.cookie;

  const res = await doFetch(`${portal}/api/devices`, { method: 'GET', headers, signal: AbortSignal.timeout(15_000) });
  if (!res.ok) {
    throw new Error(`Could not load your Hubs (${res.status}).`);
  }

  const body = (await res.json()) as {
    devices?: Array<{
      id: string;
      name?: string;
      displayName?: string;
      slug?: string;
      status?: string;
      organizationId?: string;
      apps?: Array<{ slug?: string; name?: string; url?: string }>;
    }>;
  };

  return (body.devices ?? []).map((d) => ({
    id: d.id,
    name: d.displayName || d.name || d.slug || d.id,
    status: d.status ?? 'unknown',
    hubUrl: hubUrlForDevice(d),
    organizationId: d.organizationId,
  }));
}

/** How long a Hub has to answer {@link probeHub} before it counts as not answering. */
export const HUB_PROBE_TIMEOUT_MS = 8_000;

/**
 * Whether the Hub at this address answers now. `GET /api/health/live` is the Hub's own liveness route: no sign-in,
 * no dependencies, `{"status":"ok"}`. Only that body counts, because a tunnel with no Hub behind it answers with an
 * error page, and so can anything else that holds the address.
 */
export async function probeHub(hubBaseUrl: string, timeoutMs = HUB_PROBE_TIMEOUT_MS): Promise<boolean> {
  const base = hubBaseUrl.trim().replace(/\/+$/, '');
  if (!base) return false;
  const doFetch = await nativeFetch();
  try {
    const res = await doFetch(`${base}/api/health/live`, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return false;
    const body = (await res.json()) as { status?: unknown } | null;
    return body?.status === 'ok';
  } catch {
    return false;
  }
}

/** Why a finished Portal sign-in did not become a Hub session: a translation key and its values. */
export interface HubSignInFailure {
  messageKey: string;
  values?: Record<string, string | number>;
}

/** The Hub session a cloud-connect id_token became, or why it did not become one. */
export type HubSessionResult = { sessionId: string; redirectPath: string } | { failure: HubSignInFailure };

async function hubRefusal(res: Response): Promise<HubSignInFailure> {
  const body = (await res.json().catch(() => null)) as { message?: unknown } | null;
  // Refusals the Hub words itself: the app shows the same sentence.
  const worded = hubWordedSignInRefusal(body?.message);
  if (worded) return { messageKey: worded };
  if (res.status === 401) return { messageKey: 'MOBILE_CONNECT_HUB_SIGNIN_REFUSED' };
  if (res.status === 404) return { messageKey: 'MOBILE_CONNECT_HUB_SIGNIN_UNSUPPORTED' };
  return { messageKey: 'MOBILE_CONNECT_HUB_SIGNIN_ERROR', values: { status: res.status } };
}

/** Why Portal did not turn the sign-in's code into an id_token for the picked Hub. */
export function portalExchangeFailure(error: unknown): HubSignInFailure {
  const reason = error instanceof Error ? error.message.trim() : '';
  if (!reason) return { messageKey: 'MOBILE_CONNECT_HUB_SIGNIN_NO_TOKEN' };
  if (/invalid.?code|invalid_grant|expired/i.test(reason)) return { messageKey: 'MOBILE_CONNECT_HUB_SIGNIN_EXPIRED' };
  return { messageKey: 'MOBILE_CONNECT_HUB_SIGNIN_NOT_ISSUED', values: { reason } };
}

/** The failure the Hub picker handed to `/login` in the router state, if it handed one over. */
export function readHubSignInFailure(state: unknown): HubSignInFailure | null {
  const failure = (state as { hubSignInFailure?: Partial<HubSignInFailure> } | null)?.hubSignInFailure;
  if (!failure || typeof failure.messageKey !== 'string' || !failure.messageKey) return null;
  return { messageKey: failure.messageKey, ...(failure.values ? { values: failure.values } : {}) };
}

/**
 * Spend the cloud-connect id_token on the Hub the person just picked. When the Hub does not take it (older build,
 * unverified email, no membership, no answer), the result says why, and the caller goes on to the Hub's own
 * sign-in with that reason.
 */
export async function establishHubSessionFromPortal(hubBaseUrl: string, idToken: string): Promise<HubSessionResult> {
  const base = hubBaseUrl.trim().replace(/\/+$/, '');
  if (!base || !idToken) return { failure: { messageKey: 'MOBILE_CONNECT_HUB_SIGNIN_NO_TOKEN' } };
  const doFetch = await nativeFetch();
  let res: Response;
  try {
    res = await doFetch(`${base}/api/auth/portal/mobile-session`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${idToken}`, Accept: 'application/json' },
      signal: AbortSignal.timeout(15_000),
    });
  } catch {
    return { failure: { messageKey: 'MOBILE_CONNECT_HUB_SIGNIN_NO_ANSWER' } };
  }
  if (!res.ok) return { failure: await hubRefusal(res) };
  const data = (await res.json().catch(() => null)) as { sessionId?: unknown; redirectPath?: unknown } | null;
  if (typeof data?.sessionId !== 'string' || !data.sessionId) {
    return { failure: { messageKey: 'MOBILE_CONNECT_HUB_SIGNIN_ERROR', values: { status: res.status } } };
  }
  return {
    sessionId: data.sessionId,
    redirectPath: typeof data.redirectPath === 'string' && data.redirectPath.startsWith('/') ? data.redirectPath : '/home',
  };
}

/** An organization the person is the only owner of. Its ownership must change hands before the account can go. */
export interface BlockingOrganization {
  id: string;
  name: string;
}

/** What Portal says deleting the account would do, read before the person confirms. */
export interface AccountDeletionPreview {
  /** The address the account signs in with. Deleting the account means typing it back. */
  email: string | null;
  blockingOrganizations: BlockingOrganization[];
}

/**
 * A Portal refusal of one account-deletion step, or no answer at all. `status` is null when Portal did not
 * answer, and then the step may or may not have run.
 */
export class AccountDeletionError extends Error {
  readonly status: number | null;
  readonly code: string | null;
  readonly blockingOrganizations: BlockingOrganization[];

  constructor(status: number | null, code: string | null, blockingOrganizations: BlockingOrganization[] = []) {
    super(code ?? (status === null ? 'Companion Portal did not answer' : `Companion Portal answered ${status}`));
    this.name = 'AccountDeletionError';
    this.status = status;
    this.code = code;
    this.blockingOrganizations = blockingOrganizations;
  }
}

function blockingOrganizationsFrom(value: unknown): BlockingOrganization[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item: { id?: unknown; name?: unknown }) =>
    typeof item?.id === 'string' && typeof item.name === 'string' ? [{ id: item.id, name: item.name }] : [],
  );
}

async function accountDeletionFailure(res: Response): Promise<AccountDeletionError> {
  const body = (await res.json().catch(() => null)) as { code?: unknown; blockingOrganizations?: unknown } | null;
  return new AccountDeletionError(
    res.status,
    typeof body?.code === 'string' ? body.code : null,
    blockingOrganizationsFrom(body?.blockingOrganizations),
  );
}

/** Read what deleting the account would do, with the access token of a sign-in to Portal made for this. */
export async function readAccountDeletionPreview(accessToken: string, portalUrl = DEFAULT_PORTAL_URL): Promise<AccountDeletionPreview> {
  const portal = normalizePortalUrl(portalUrl);
  const doFetch = await nativeFetch();
  let res: Response;
  try {
    res = await doFetch(`${portal}/api/users/me/deletion-preview`, {
      method: 'GET',
      headers: { Authorization: `Bearer ${accessToken}`, Accept: 'application/json' },
      signal: AbortSignal.timeout(15_000),
    });
  } catch {
    throw new AccountDeletionError(null, null);
  }
  if (!res.ok) throw await accountDeletionFailure(res);

  const body = (await res.json().catch(() => null)) as { email?: unknown; blockingOrganizations?: unknown } | null;
  return {
    email: typeof body?.email === 'string' && body.email.trim() ? body.email.trim() : null,
    blockingOrganizations: blockingOrganizationsFrom(body?.blockingOrganizations),
  };
}

/**
 * Delete the account the access token belongs to. Portal refuses unless `confirmEmail` is that account's
 * address, and answers 409 while the person is the only owner of an organization.
 */
export async function deleteCompanionAccount(accessToken: string, confirmEmail: string, portalUrl = DEFAULT_PORTAL_URL): Promise<void> {
  const portal = normalizePortalUrl(portalUrl);
  const doFetch = await nativeFetch();
  let res: Response;
  try {
    res = await doFetch(`${portal}/api/users/me`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ confirmEmail }),
      // Deleting revokes grants upstream and removes many rows, so this waits longer than a read does.
      signal: AbortSignal.timeout(60_000),
    });
  } catch {
    throw new AccountDeletionError(null, null);
  }
  if (!res.ok) throw await accountDeletionFailure(res);
}
