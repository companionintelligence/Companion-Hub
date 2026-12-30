import crypto from 'node:crypto';
import type { Request } from 'express';
import axios from 'axios';
import { describeNetworkError } from '@/common/helpers/network-error';
import { internalOriginRefusal } from '@/common/helpers/request-origin';
import { isThisHostAddress } from '@/common/helpers/this-host-address';
import {
  buildPortalAxiosConfig,
  readPortalInternalUrlOverride,
  resolveOutboundPortalBaseUrl,
  withPortalAxiosHeaders,
} from '@/common/helpers/portal-url';
import { HUB_FAVICON_LINK_TAG } from './hub-favicon';

export interface PortalSsoState {
  codeVerifier: string;
  redirectUrl: string | null;
  hubOrigin: string;
  desktop: boolean;
  /**
   * Which desktop build started this flow, carried across the browser round trip
   * so the callback can pick the right return scheme. Optional because states
   * issued before this field existed are still in flight; absent reads as
   * 'packaged', which is the safe default (see resolvePortalDesktopDeepLinkScheme).
   */
  desktopChannel?: DesktopChannel;
  /**
   * Ties this sign-in to the browser that started it. `/start` mints this value,
   * stores it here and also drops it as a short-lived httpOnly cookie. `/callback`
   * only completes the sign-in when the request carries the same value back, so a
   * callback opened in a different browser cannot finish this flow or take over the
   * initiating browser's session. Optional because states issued before this field
   * existed may still be in flight; those fail closed at the callback.
   */
  binding?: string;
  /**
   * Ties the one-time desktop/mobile code to the APP that started the sign-in.
   * The app makes a secret, keeps it, and sends only its SHA-256 (base64url)
   * here; `/desktop-exchange` hands out the session only to a caller presenting
   * the secret. The code itself rides a `cihub://` link, which another app can
   * register for and any web page can open, so without this whoever held the
   * link held the session, and a page could sign the phone in as someone else.
   * Optional: an app from before this sends none, and is still served.
   */
  appChallenge?: string;
}

/**
 * Prefix of the httpOnly cookie that binds a Portal sign-in to its initiating browser. Each
 * sign-in gets its own cookie, named after its `state`, so two sign-ins started in one browser
 * (two tabs, or a desktop sign-in button clicked twice, which opens two browser tabs) do not
 * overwrite each other's binding.
 */
const PORTAL_SSO_BINDING_COOKIE_PREFIX = 'ci_hub_portal_sso_';

/** The plain-http name of one sign-in's binding cookie. Only called with a `state` this Hub minted. */
export function portalBindingCookieName(state: string): string {
  return `${PORTAL_SSO_BINDING_COOKIE_PREFIX}${state}`;
}

/**
 * Where the plain-http binding cookie is sent: the callback, the only route that reads it. `/start`
 * may set a cookie for another path, and a wider scope would send every in-flight binding along with
 * the polled `/api/auth/portal/*` routes (session-hint, desktop-handoff-status).
 */
const PORTAL_SSO_COOKIE_PATH = '/api/auth/portal/callback';

/**
 * Name, Path and Secure of one sign-in's binding cookie, for a request that is (`secure`) or is not
 * served over https. `/start` sets it and the callback reads and clears it with the same answer.
 *
 * Over https the cookie is a `__Host-` cookie: Secure, Path=/ and no Domain. A browser stores a
 * cookie with that prefix only when the host that is answering sets it that way, so no other host
 * under the same parent domain (another Hub or app in a shared zone, which can set cookies for that
 * zone) can put one in the browser with this name. The prefix requires Path=/, so over https the
 * cookie goes with every request to this host until the callback clears it or it expires. Plain http
 * cannot use the prefix, because it requires Secure, so there the name is unprefixed and the cookie
 * stays on the callback path.
 *
 * The callback reads only the name its own scheme gives and never falls back to the other one. A
 * `/start` and callback that disagree on the scheme (a proxy that forwards the protocol for one and
 * not the other) therefore find no cookie and are refused like any other mismatch: accepting the
 * plain name on an https callback would accept a cookie that any host under the parent can set.
 */
export function portalBindingCookie(state: string, secure: boolean): { name: string; path: string; secure: boolean } {
  if (secure) {
    return { name: `__Host-${portalBindingCookieName(state)}`, path: '/', secure: true };
  }
  return { name: portalBindingCookieName(state), path: PORTAL_SSO_COOKIE_PATH, secure: false };
}

/** Lifetime of a Portal sign-in state and its binding cookie. Keep both in step. */
export const PORTAL_SSO_STATE_TTL_SECONDS = 10 * 60;

/**
 * Constant-time check that the browser presented the same binding the `/start` state stored.
 * Returns false when either side is missing so a state without a stored binding fails closed.
 * Both sides are `unknown` because cookie-parser turns a `j:`-prefixed cookie into an object.
 */
export function portalBindingMatches(stored: unknown, presented: unknown): boolean {
  if (typeof stored !== 'string' || typeof presented !== 'string' || !stored || !presented) {
    return false;
  }
  const storedBytes = Buffer.from(stored);
  const presentedBytes = Buffer.from(presented);
  if (storedBytes.length !== presentedBytes.length) {
    return false;
  }
  return crypto.timingSafeEqual(storedBytes, presentedBytes);
}

export interface PortalDesktopExchange {
  sessionId: string;
  redirectPath: string;
  userId?: number;
  /** Carried from {@link PortalSsoState.appChallenge}: the exchange needs its secret. */
  appChallenge?: string;
}

/** An S256 challenge: base64url SHA-256, 43 characters. */
export const APP_CHALLENGE_PATTERN = /^[A-Za-z0-9_-]{43}$/;

/** Whether `verifier` is the secret behind `challenge`, compared in constant time. */
export function appVerifierMatches(challenge: string, verifier: string | undefined): boolean {
  if (typeof verifier !== 'string' || verifier.length < 43 || verifier.length > 128) {
    return false;
  }

  const expected = Buffer.from(challenge, 'utf8');
  const actual = Buffer.from(crypto.createHash('sha256').update(verifier).digest('base64url'), 'utf8');

  return expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
}

export function resolveSameOriginRedirectUrl(redirectUrl: string | null | undefined, hubOrigin: string): string | null {
  if (!redirectUrl) {
    return null;
  }

  try {
    const candidate = new URL(redirectUrl);
    const origin = new URL(hubOrigin);
    if (candidate.origin !== origin.origin) {
      return null;
    }
    return candidate.toString();
  } catch {
    return null;
  }
}

export function toDesktopRedirectPath(redirectUrl: string | null | undefined, hubOrigin: string): string {
  const safeRedirect = resolveSameOriginRedirectUrl(redirectUrl, hubOrigin);

  if (!safeRedirect) {
    return '/home';
  }

  const candidate = new URL(safeRedirect);
  return `${candidate.pathname}${candidate.search}${candidate.hash}` || '/home';
}

export type PortalSsoErrorCode =
  | 'callback_error'
  | 'state_expired'
  | 'account_mismatch'
  | 'not_configured'
  | 'not_org_member'
  | 'org_check_unavailable'
  | 'portal_rejected'
  | 'email_in_use';

/** True when Hub OIDC was initiated from a local loopback origin (stack-dev / local desktop). */
export function isLoopbackHubOrigin(hubOrigin: string): boolean {
  try {
    const parsed = new URL(hubOrigin);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return false;
    }
    const hostname = parsed.hostname.toLowerCase();
    return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1';
  } catch {
    return false;
  }
}

/**
 * Whether a request was sent straight to this Hub on a loopback address, the way the desktop app's
 * window reaches it (its UI is served from http://127.0.0.1:<apiPort>).
 *
 * The host name alone proves nothing: the tunnel passes a visitor's own X-Forwarded-Host through,
 * so a request from the internet can name `localhost`. `internalOriginRefusal` rules out anything
 * the tunnel or a public hop carried here.
 */
export function isDirectLoopbackRequest(req: Request): boolean {
  if (internalOriginRefusal(req) !== null) {
    return false;
  }

  try {
    return isLoopbackHubOrigin(resolveHubRequestOrigin(req));
  } catch {
    return false;
  }
}

/**
 * Whether a request came from this Hub's own machine: {@link isDirectLoopbackRequest}, on a socket
 * whose peer is an address the host's own connections arrive from (`isThisHostAddress`).
 *
 * The socket's address is read rather than `req.ip`, which `HUB_TRUST_PROXY` lets a header rewrite.
 * Like the checks it builds on, this places a request by address. It isn't authentication.
 *
 * A browser on this machine sends from the same address whichever page asked it to, so a request
 * the browser doesn't mark as sent by the Hub's own page is refused (`Sec-Fetch-Site`, `Origin`,
 * `Referer`). That includes `Sec-Fetch-Site: none`, a navigation no page started, since nothing
 * opens these routes in a browser. The setup service and `cihub` send none of these headers.
 */
export function isRequestFromThisHost(req: Request): boolean {
  return isDirectLoopbackRequest(req) && !isCrossOriginBrowserRequest(req) && isThisHostAddress(req.socket?.remoteAddress);
}

/**
 * Whether a browser says this request wasn't sent by a page on the origin it names. A browser too
 * old to send `Sec-Fetch-Site` still names the page in `Referer` for a cross-site image or link.
 */
function isCrossOriginBrowserRequest(req: Request): boolean {
  const fetchSite = req.headers['sec-fetch-site'];
  if (typeof fetchSite === 'string' && fetchSite !== 'same-origin') {
    return true;
  }

  for (const sentBy of [req.headers.origin, req.headers.referer]) {
    if (typeof sentBy !== 'string' || !sentBy) {
      continue;
    }

    try {
      if (new URL(sentBy).origin.toLowerCase() !== new URL(resolveHubRequestOrigin(req)).origin.toLowerCase()) {
        return true;
      }
    } catch {
      // `Origin: null` and anything else that isn't a URL.
      return true;
    }
  }

  return false;
}

/**
 * Whether a browser says a page on another site or on a sibling hostname sent this request
 * (`Sec-Fetch-Site`). The Hub's own pages send `same-origin`.
 */
export function isCrossSiteBrowserRequest(req: Request): boolean {
  const fetchSite = req.headers['sec-fetch-site'];
  return fetchSite === 'same-site' || fetchSite === 'cross-site';
}

/**
 * How long the desktop handoff token stays spendable.
 *
 * Short on purpose — it is a bearer credential sitting in a URL the OS hands
 * between processes. The handoff page counts on this number to know when to
 * stop waiting, so the two must not drift apart.
 */
export const PORTAL_DESKTOP_HANDOFF_TTL_SECONDS = 60;

/**
 * How long the "the app took it" marker outlives the token it replaces.
 *
 * Longer than the token, because it exists to answer a question after the fact:
 * a browser tab left open on the handoff page must still be able to learn that
 * the sign-in completed, minutes later, without the answer decaying into
 * "expired" and telling the user the opposite of what happened.
 */
export const PORTAL_DESKTOP_CLAIMED_TTL_SECONDS = 15 * 60;

/** Cache key holding an unspent one-time desktop handoff token. */
export function portalDesktopPendingKey(token: string): string {
  return `portal_sso_desktop:${token}`;
}

/** Cache key marking a handoff token the desktop app has spent. */
export function portalDesktopClaimedKey(token: string): string {
  return `portal_sso_desktop_done:${token}`;
}

/**
 * What the browser tab left behind should say.
 *
 * `'pending'` the app has not taken the login yet · `'claimed'` it has ·
 * `'expired'` the token died unspent.
 *
 * ⚠ CLAIMED IS CHECKED FIRST, and the exchange writes the marker BEFORE it
 * deletes the token. Deleting first would open a window — however short — in
 * which neither key exists, and a poll landing inside it would report `expired`
 * for a sign-in that had just succeeded. Order here and order there are one
 * decision; changing either alone reintroduces the race.
 */
export type PortalDesktopHandoffState = 'pending' | 'claimed' | 'expired';

export function resolvePortalDesktopHandoffState(input: { claimed: boolean; pending: boolean }): PortalDesktopHandoffState {
  if (input.claimed) {
    return 'claimed';
  }

  return input.pending ? 'pending' : 'expired';
}

export const PORTAL_DESKTOP_PRESENCE_CACHE_KEY = 'portal_sso_desktop_present';
export const PORTAL_DESKTOP_PRESENCE_TTL_SECONDS = 10 * 60;

/** The headers the desktop shell sends the challenge's nonce and `desktopSignInWaitProof` in. */
export const DESKTOP_SIGN_IN_WAIT_NONCE_HEADER = 'x-ci-hub-desktop-nonce';
export const DESKTOP_SIGN_IN_WAIT_PROOF_HEADER = 'x-ci-hub-desktop-proof';

/**
 * What the desktop app shows to set the presence flag, which nothing else may set: an HMAC of
 * `desktop-waiting:<nonce>` under the host-local key, for a nonce the Hub just handed out
 * (DesktopWaitingChallenges). `desktop_sign_in_wait.rs` signs the same text. The desktop shell
 * reads the key from `state/settings.json`, which app containers can't read, and sends this from
 * Rust, so no page script holds it. The key itself never goes on the wire, since the shell repeats
 * the request every minute to whatever answers on the API port.
 */
export function desktopSignInWaitProof(hubLocalKey: string, nonce: string): string {
  return crypto.createHmac('sha256', hubLocalKey).update(`desktop-waiting:${nonce}`).digest('hex');
}

/**
 * Whether `presentedProof` is the proof for `nonce` under this Hub's host-local key. Compared in
 * constant time, after a length check so a value of the wrong length is refused rather than thrown on.
 */
export function isDesktopSignInWaitProof(presentedProof: unknown, nonce: string, hubLocalKey: string | null | undefined): boolean {
  if (!hubLocalKey || typeof presentedProof !== 'string') {
    return false;
  }
  const expected = Buffer.from(desktopSignInWaitProof(hubLocalKey, nonce));
  const actual = Buffer.from(presentedProof);
  return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
}

/** The desktop app on this machine is waiting for a sign-in, so a loopback browser sign-in hands off into it. */
export function shouldHandoffPortalLoginToDesktop(input: { desktop: boolean; hubOrigin: string; desktopAppPresent: boolean }): boolean {
  if (input.desktop) {
    return true;
  }
  return isLoopbackHubOrigin(input.hubOrigin) && input.desktopAppPresent;
}

/**
 * Which URL scheme the browser should hand the session back on.
 *
 * THE CLIENT DECLARES THIS. It used to be inferred as "loopback origin ⇒ dev
 * build", which is false in the one case that matters: the PACKAGED desktop app
 * also serves its UI from http://127.0.0.1:<apiPort> (desktop/src-tauri main.rs
 * get_hub_api_url_command, reached via bootstrap.js). So every production sign-in
 * was classified as dev and handed back `cihub-dev://auth?token=…`.
 *
 * cihub-dev is the scheme the DEV shell claims exclusively (scripts/launch-tauri-
 * desktop.ts publishes identifier computer.ci.app.hub.dev declaring only that
 * scheme) and that no installer registers — distribution/chocolatey registers
 * only `cihub`. So the return link either had no OS handler at all, or on a
 * machine with a dev build present was routed to the wrong binary.
 *
 * Defaulting to `cihub` is the safe direction: the packaged app declares BOTH
 * schemes (tauri.conf.json), so a dev shell that fails to pass the flag still
 * gets a link its own binary can handle.
 */
export function resolvePortalDesktopDeepLinkScheme(channel?: DesktopChannel | null): 'cihub' | 'cihub-dev' {
  return channel === 'dev' ? 'cihub-dev' : 'cihub';
}

/** Which desktop build asked for the handoff. Sent by the client, never inferred. */
export type DesktopChannel = 'dev' | 'packaged';

export function parseDesktopChannel(raw?: string | null): DesktopChannel {
  return raw === 'dev' ? 'dev' : 'packaged';
}

export function buildPortalDesktopDeepLink(token: string, channel?: DesktopChannel | null): string {
  const url = new URL(`${resolvePortalDesktopDeepLinkScheme(channel)}://auth`);
  url.searchParams.set('token', token);
  return url.toString();
}

export function buildPortalDesktopErrorDeepLink(errorCode: PortalSsoErrorCode, channel?: DesktopChannel | null): string {
  const url = new URL(`${resolvePortalDesktopDeepLinkScheme(channel)}://auth`);
  url.searchParams.set('error', errorCode);
  return url.toString();
}

export function resolveRequestOriginFallback(req: Request): string {
  try {
    return resolveHubRequestOrigin(req);
  } catch {
    return `${req.protocol}://${req.get('host') ?? 'localhost:5002'}`;
  }
}

export function buildPortalSsoErrorRedirectUrl(input: {
  hubOrigin?: string | null;
  desktop?: boolean;
  desktopChannel?: DesktopChannel | null;
  errorCode: PortalSsoErrorCode;
  fallbackOrigin: string;
}): string {
  if (input.desktop) {
    // The channel, not the origin — see resolvePortalDesktopDeepLinkScheme. An
    // error handed back on an unregistered scheme is as lost as a session is.
    return buildPortalDesktopErrorDeepLink(input.errorCode, input.desktopChannel);
  }

  const base = input.hubOrigin || input.fallbackOrigin;
  const url = new URL('/login', base);
  url.searchParams.set('portal_error', input.errorCode);
  return url.toString();
}

export function resolveHubRequestOrigin(req: Request): string {
  // First hop only, same as `resolveTrustedReturnOrigin` below: a REPEATED forwarded header reaches
  // Node as ONE comma-joined string (only `set-cookie` stays an array), so a request through a
  // second proxy yields `https, http://app.ci.lan, edge.example` — not a URL. Every caller feeds
  // this origin straight into `new URL()`, where that throws and surfaces as a 500.
  const proto = ((req.headers['x-forwarded-proto'] as string | undefined) || req.protocol || 'http').split(',')[0]?.trim() || 'http';
  const host = ((req.headers['x-forwarded-host'] as string | undefined) || req.get('host') || '').split(',')[0]?.trim();

  if (!host) {
    throw new Error('Missing host header');
  }

  return `${proto}://${host}`;
}

function isTrustedReturnHostname(hostname: string, trustedDomains: { domain?: string | null; localDomain?: string | null }): boolean {
  if (hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1') {
    return true;
  }

  for (const candidate of [trustedDomains.domain, trustedDomains.localDomain]) {
    const domain = candidate?.trim().toLowerCase();
    if (domain && (hostname === domain || hostname.endsWith(`.${domain}`))) {
      return true;
    }
  }

  return false;
}

/**
 * Resolve a return origin to forward to Portal (e.g. for password-reset email links)
 * ONLY when the request host matches a trusted domain (configured DOMAIN / LOCAL_DOMAIN
 * or localhost). This prevents host-header injection where a forged Host /
 * X-Forwarded-Host could poison the reset link target (phishing / token theft).
 * Returns `undefined` for untrusted hosts so Portal falls back to its own default origin.
 */
export function resolveTrustedReturnOrigin(
  req: Request,
  trustedDomains: { domain?: string | null; localDomain?: string | null },
): string | undefined {
  const proto = ((req.headers['x-forwarded-proto'] as string | undefined) || req.protocol || 'http').split(',')[0]?.trim() || 'http';
  const rawHost = ((req.headers['x-forwarded-host'] as string | undefined) || req.get('host') || '').split(',')[0]?.trim();

  if (!rawHost) {
    return undefined;
  }

  let hostname: string;
  try {
    hostname = new URL(`http://${rawHost}`).hostname.toLowerCase();
  } catch {
    return undefined;
  }

  if (!isTrustedReturnHostname(hostname, trustedDomains)) {
    return undefined;
  }

  return `${proto}://${rawHost}`;
}

export function resolvePortalCallbackUrl(hubOrigin: string): string {
  return new URL('/api/auth/portal/callback', hubOrigin).toString();
}

/**
 * Portal / a proxy sometimes drops `/api/auth/portal/callback` and lands on Hub `/`
 * with the OAuth query still attached. Bounce those document requests onto the
 * real SSO routes so the browser does not sit on a Nest JSON 500.
 */
export function resolvePortalRootBounce(query: { code?: unknown; state?: unknown; desktop?: unknown }): string | null {
  const code = typeof query.code === 'string' ? query.code.trim() : '';
  const state = typeof query.state === 'string' ? query.state.trim() : '';
  if (code && state) {
    const url = new URL('/api/auth/portal/callback', 'http://hub.local');
    url.searchParams.set('code', code);
    url.searchParams.set('state', state);
    return `${url.pathname}${url.search}`;
  }
  if (query.desktop === '1' || query.desktop === 'true') {
    return '/api/auth/portal/start?desktop=1';
  }
  return null;
}

/**
 * HTML interstitial — some browsers will not follow a 302 to cihub-dev://.
 *
 * THE CONTENT COMES BEFORE THE SCRIPT, and that is the whole point.
 *
 * It used to be `<script>location.replace(...)</script>` first and the text
 * after. Navigating to an external scheme aborts the parse, so the paragraph and
 * its fallback link were never reached: the tab the user is left looking at is
 * blank white, with no title, no explanation, and — when the OS does not pick up
 * the deep link — no way forward at all. The fallback link only helps if it
 * renders, and a manual click carries the user gesture that some browsers want
 * before launching an app anyway.
 *
 * Still ONE automatic navigation. A meta refresh alongside `location.replace`
 * fires twice and hands the app the one-time token twice (first succeeds, second
 * 400s), so the manual link stays the only other route. For the same reason the
 * poll below only ever rewrites text — it must never navigate.
 *
 * ⚠ THE POLL IS ARMED BEFORE THE NAVIGATION, not after. Handing the URL to the
 * OS ends the script's run, so anything scheduled after `location.replace` never
 * gets scheduled at all; a `setTimeout` registered before it survives, because
 * an external-scheme navigation leaves the document loaded.
 *
 * THE NAVIGATION WAITS ONE TASK. WebKit (Safari's engine) loads the tab icon
 * only once the page has finished loading, and with a navigation started while
 * the page was still parsing it never did: the tab stayed iconless even when the
 * browser handed the app scheme to the OS and kept the page. A zero-delay
 * timeout runs after the load completes; Chrome and Firefox open the app the same.
 *
 * `continueHref` is why this page is no longer a dead end. The session cookie is
 * already on this browser before this HTML is written — see the callback — so
 * carrying on here is a plain same-origin link, not a second sign-in, and it
 * costs the desktop app nothing: the one-time token is a separate value only the
 * app can spend.
 *
 * There is deliberately NO auto-close. A tab the OS opened cannot close itself
 * ("Scripts may close only the windows that were opened by them"), with or
 * without extra history entries, so a countdown promising to would simply lie.
 * The page says the tab can be closed and leaves that to the person.
 *
 * Self-contained by necessity: this is served by the API before any session
 * exists, and on a Hub with no frontend bundle mounted there is nothing at
 * `/assets` to link to. No external CSS, fonts or images; the one link is the
 * tab icon, which the API serves itself (see hub-favicon.ts).
 */
export function buildPortalDesktopHandoffHtml(input: {
  deepLink: string;
  /** Same-origin path to carry on in this browser — `toDesktopRedirectPath`. */
  continueHref: string;
  /** Same-origin path this page polls to learn whether the app took the login. */
  statusHref: string;
}): string {
  const escapeAttr = (value: string) => value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');

  const safeHref = escapeAttr(input.deepLink);
  const safeContinue = escapeAttr(input.continueHref);
  // `<` cannot end the inline script early. These are server-generated, so this
  // is belt-and-braces rather than a live hole.
  const scriptLiteral = JSON.stringify(input.deepLink).replace(/</g, '\\u003c');
  const statusLiteral = JSON.stringify(input.statusHref).replace(/</g, '\\u003c');
  // Past the token's own lifetime, so the server gets to say `expired` itself
  // before the client gives up guessing. Only a backstop for a poll that cannot
  // reach the Hub at all.
  const giveUpAfterMs = (PORTAL_DESKTOP_HANDOFF_TTL_SECONDS + 15) * 1000;

  // Palette matches @companionintelligence/tokens (phthalo-mist), so the tab the
  // browser opens looks like the app it is handing back to.
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Signing you in — Companion Hub</title>
${HUB_FAVICON_LINK_TAG}
<meta name="color-scheme" content="dark light">
<style>
:root {
  color-scheme: dark light;
  --bg: #041620;
  --card: #0c323c;
  --fg: #e8f2f4;
  --muted: #a3babf;
  --border: #073038;
  --accent: #c5e8dc;
  --accent-fg: #041620;
}
@media (prefers-color-scheme: light) {
  :root {
    --bg: #f3faf7;
    --card: #f0f9f5;
    --fg: #0a222e;
    --muted: #3a524b;
    --border: #dfece6;
    --accent: #0a6358;
    --accent-fg: #f0fdf4;
  }
}
* { box-sizing: border-box; }
/* .btn sets display:block, which would beat the hidden attribute's UA rule. */
[hidden] { display: none !important; }
body {
  margin: 0;
  min-height: 100vh;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 24px;
  background: var(--bg);
  color: var(--fg);
  font: 16px/1.5 Manrope, ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
}
.card {
  width: 100%;
  max-width: 420px;
  padding: 32px;
  text-align: center;
  background: var(--card);
  border: 1px solid var(--border);
  border-radius: 9px;
}
.spinner {
  width: 34px;
  height: 34px;
  margin: 0 auto 20px;
  border: 3px solid var(--border);
  border-top-color: var(--accent);
  border-radius: 50%;
  animation: spin 900ms linear infinite;
}
.tick {
  width: 34px;
  height: 34px;
  margin: 0 auto 20px;
  color: var(--accent);
}
.tick svg { width: 100%; height: 100%; display: block; }
@keyframes spin { to { transform: rotate(360deg); } }
@media (prefers-reduced-motion: reduce) { .spinner { animation: none; } }
h1 { margin: 0 0 8px; font-size: 20px; font-weight: 600; }
p { margin: 0 0 20px; color: var(--muted); font-size: 14px; }
.btn {
  display: block;
  padding: 10px 16px;
  border-radius: 9px;
  background: var(--accent);
  color: var(--accent-fg);
  font-size: 14px;
  font-weight: 600;
  text-decoration: none;
}
.btn.secondary {
  margin-top: 10px;
  background: transparent;
  color: var(--fg);
  border: 1px solid var(--border);
}
.hint { margin: 16px 0 0; font-size: 12px; }
</style>
</head>
<body>
<main class="card">
<div class="spinner" id="handoff-spinner" aria-hidden="true"></div>
<div class="tick" id="handoff-tick" hidden aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6 9 17l-5-5"/></svg></div>
<div aria-live="polite">
<h1 id="handoff-title">Opening Companion Hub</h1>
<p id="handoff-lede">You are signed in. Handing you back to the app…</p>
</div>
<a class="btn" id="handoff-open" href="${safeHref}">Open Companion Hub</a>
<a class="btn secondary" id="handoff-continue" href="${safeContinue}">Continue in this browser</a>
<p class="hint" id="handoff-hint">If nothing happens, your browser may have blocked the app link — use the button above. You can close this tab once the Hub is open.</p>
</main>
<script>
(function () {
  var statusHref = ${statusLiteral};
  var deadline = Date.now() + ${giveUpAfterMs};

  function el(id) { return document.getElementById(id); }

  function settle(state) {
    var claimed = state === 'claimed';
    var spinner = el('handoff-spinner');
    var tick = el('handoff-tick');
    var open = el('handoff-open');
    var hint = el('handoff-hint');

    if (spinner) { spinner.hidden = true; }
    if (tick) { tick.hidden = !claimed; }
    // The token is spent or dead either way, so the app link can only fail now.
    if (open) { open.hidden = true; }
    if (hint) { hint.hidden = true; }

    el('handoff-title').textContent = claimed
      ? 'Companion Hub is signed in'
      : "Companion Hub didn't open";
    el('handoff-lede').textContent = claimed
      ? 'You can close this tab.'
      : 'The app link went unused. You are still signed in here.';
  }

  function poll() {
    if (Date.now() > deadline) { settle('expired'); return; }

    fetch(statusHref, { credentials: 'same-origin', cache: 'no-store' })
      .then(function (res) { return res.ok ? res.json() : null; })
      .then(function (body) {
        var state = body && body.state;
        if (state === 'claimed' || state === 'expired') { settle(state); return; }
        setTimeout(poll, 1500);
      })
      .catch(function () { setTimeout(poll, 1500); });
  }

  setTimeout(poll, 1500);
  // A task later, not mid-parse: see "THE NAVIGATION WAITS ONE TASK" above.
  setTimeout(function () { location.replace(${scriptLiteral}); }, 0);
})();
</script>
</body>
</html>`;
}

export interface PortalTokenExchangeResult {
  ok: true;
  accessToken: string;
  email: string;
  emailVerified: boolean;
  subject: string | null;
  issuer: string;
}

export interface PortalTokenExchangeFailure {
  ok: false;
  reason: 'token_exchange_failed' | 'missing_access_token' | 'userinfo_failed' | 'missing_email' | 'email_unverified' | 'network_error';
  status?: number;
  /** For `network_error`: why the request got no answer, such as `getaddrinfo ENOTFOUND <host>`. */
  detail?: string;
}

export type PortalOAuthExchangeResult = PortalTokenExchangeResult | PortalTokenExchangeFailure;

export async function probePortalReachable(publicPortalBaseUrl: string): Promise<boolean> {
  const internalOverride = readPortalInternalUrlOverride();
  const portalBaseUrl = resolveOutboundPortalBaseUrl(publicPortalBaseUrl, internalOverride);
  const axiosConfig = buildPortalAxiosConfig(publicPortalBaseUrl, internalOverride);
  const discoveryUrl = new URL('/api/auth/.well-known/openid-configuration', portalBaseUrl).toString();

  try {
    const res = await axios.get(discoveryUrl, {
      ...withPortalAxiosHeaders(axiosConfig, {}),
      validateStatus: () => true,
      timeout: 4_000,
    });
    return res.status < 500;
  } catch {
    return false;
  }
}

export async function fetchPortalSessionEmail(input: { publicPortalBaseUrl: string; cookieHeader?: string }): Promise<string | null> {
  const internalOverride = readPortalInternalUrlOverride();
  const portalBaseUrl = resolveOutboundPortalBaseUrl(input.publicPortalBaseUrl, internalOverride);
  const axiosConfig = buildPortalAxiosConfig(input.publicPortalBaseUrl, internalOverride);
  const sessionUrl = new URL('/api/auth/get-session', portalBaseUrl).toString();

  try {
    const res = await axios.get(sessionUrl, {
      ...withPortalAxiosHeaders(axiosConfig, input.cookieHeader ? { cookie: input.cookieHeader } : {}),
      validateStatus: () => true,
      timeout: 5_000,
    });

    if (res.status < 200 || res.status >= 300) {
      return null;
    }

    const email = (res.data as { user?: { email?: string } } | undefined)?.user?.email;
    return typeof email === 'string' && email.trim() ? email.trim() : null;
  } catch {
    return null;
  }
}

/** What Portal's userinfo endpoint says about an access token, once the Hub has checked it. */
export type PortalUserinfoResult =
  | { ok: true; email: string; subject: string | null; issuer: string | null; status: number }
  | { ok: false; reason: 'userinfo_failed' | 'network_error' | 'missing_email' | 'email_unverified'; status?: number; detail?: string };

/**
 * The shared Portal userinfo check for the browser callback (`exchangePortalAuthorizationCode`) and the
 * desktop session route (`establishPortalDesktopSession`). Both take the operator's address from here, and
 * only when Portal marks it verified, so the two routes cannot disagree about who the operator is.
 */
export async function fetchPortalUserinfo(input: { publicPortalBaseUrl: string; accessToken: string }): Promise<PortalUserinfoResult> {
  const internalOverride = readPortalInternalUrlOverride();
  const portalBaseUrl = resolveOutboundPortalBaseUrl(input.publicPortalBaseUrl, internalOverride);
  const axiosConfig = buildPortalAxiosConfig(input.publicPortalBaseUrl, internalOverride);

  const userinfoUrl = new URL('/api/auth/oauth2/userinfo', portalBaseUrl).toString();
  let userinfoRes: { status: number; data: unknown };

  try {
    userinfoRes = await axios.get(userinfoUrl, {
      ...withPortalAxiosHeaders(axiosConfig, { authorization: `Bearer ${input.accessToken}` }),
      validateStatus: () => true,
      timeout: 15_000,
    });
  } catch (error) {
    return { ok: false, reason: 'network_error', detail: describeNetworkError(error) };
  }

  if (userinfoRes.status < 200 || userinfoRes.status >= 300) {
    return { ok: false, reason: 'userinfo_failed', status: userinfoRes.status };
  }

  const claims = userinfoRes.data as { sub?: string; iss?: string; email?: string; email_verified?: boolean } | undefined;
  const email = claims?.email;
  if (!email) {
    return { ok: false, reason: 'missing_email', status: userinfoRes.status };
  }

  // The Hub decides who its operator is by comparing this address, so an unverified one would let
  // anybody claim a Hub by typing its operator's address into a signup form. The Portal issues the
  // claim whenever the `email` scope is requested, so every sign-in that calls this must request it.
  if (claims?.email_verified !== true) {
    return { ok: false, reason: 'email_unverified', status: userinfoRes.status };
  }

  return {
    ok: true,
    email,
    subject: (typeof claims?.sub === 'string' && claims.sub.trim()) || null,
    issuer: (typeof claims?.iss === 'string' && claims.iss.trim()) || null,
    status: userinfoRes.status,
  };
}

export async function exchangePortalAuthorizationCode(input: {
  publicPortalBaseUrl: string;
  callbackUrl: string;
  code: string;
  codeVerifier: string;
}): Promise<PortalOAuthExchangeResult> {
  const internalOverride = readPortalInternalUrlOverride();
  const portalBaseUrl = resolveOutboundPortalBaseUrl(input.publicPortalBaseUrl, internalOverride);
  const axiosConfig = buildPortalAxiosConfig(input.publicPortalBaseUrl, internalOverride);

  const tokenUrl = new URL('/api/auth/oauth2/token', portalBaseUrl).toString();
  const body = new URLSearchParams();
  body.set('grant_type', 'authorization_code');
  body.set('client_id', 'ci-hub');
  body.set('redirect_uri', input.callbackUrl);
  body.set('code', input.code);
  body.set('code_verifier', input.codeVerifier);

  let tokenRes: { status: number; data: unknown };

  try {
    tokenRes = await axios.post(tokenUrl, body.toString(), {
      ...withPortalAxiosHeaders(axiosConfig, { 'content-type': 'application/x-www-form-urlencoded' }),
      validateStatus: () => true,
      timeout: 15_000,
    });
  } catch (error) {
    return { ok: false, reason: 'network_error', detail: describeNetworkError(error) };
  }

  if (tokenRes.status < 200 || tokenRes.status >= 300) {
    return { ok: false, reason: 'token_exchange_failed', status: tokenRes.status };
  }

  const tokenPayload = tokenRes.data as { access_token?: string; id_token?: string } | undefined;
  const accessToken = tokenPayload?.access_token;
  if (!accessToken) {
    return { ok: false, reason: 'missing_access_token', status: tokenRes.status };
  }

  const userinfo = await fetchPortalUserinfo({ publicPortalBaseUrl: input.publicPortalBaseUrl, accessToken });
  if (!userinfo.ok) {
    return userinfo;
  }

  const idTokenClaims = decodeJwtPayload(tokenPayload?.id_token);
  const subject = userinfo.subject || (typeof idTokenClaims?.sub === 'string' && idTokenClaims.sub.trim()) || null;
  const issuer =
    userinfo.issuer || (typeof idTokenClaims?.iss === 'string' && idTokenClaims.iss.trim()) || input.publicPortalBaseUrl.replace(/\/+$/, '');

  return { ok: true, accessToken, email: userinfo.email, emailVerified: true, subject, issuer };
}

function decodeJwtPayload(token?: string): { sub?: string; iss?: string } | null {
  if (!token) {
    return null;
  }
  const parts = token.split('.');
  if (parts.length < 2 || !parts[1]) {
    return null;
  }
  try {
    const json = Buffer.from(parts[1], 'base64url').toString('utf8');
    return JSON.parse(json) as { sub?: string; iss?: string };
  } catch {
    return null;
  }
}
