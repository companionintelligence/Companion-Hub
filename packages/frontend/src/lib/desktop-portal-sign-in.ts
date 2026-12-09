/**
 * Sign the desktop app in to Companion Account from the app itself.
 *
 * The app runs the Portal's authorization-code flow with PKCE S256 and a loopback redirect on
 * 127.0.0.1, through the vendored native sign-in runtime. It opens the authorize URL in the system
 * browser and exchanges the code at Portal as the public client `ci-hub`, with no secret. It then
 * sends the Portal access token to this Hub in an Authorization header, with the id_token from the same
 * exchange in `X-Portal-Id-Token`, and the Hub answers with its own session id, which goes to the
 * keychain (desktop-session.ts). No token goes into a URL.
 *
 * The id_token is what tells the Hub the sign-in was for its own client: an access token does not say
 * which Portal client it was issued to. The vendored runtime keeps only the access token, so the
 * id_token is read off the token reply as it passes through this module's fetch.
 */
import type { FetchLike } from '@companionintelligence/auth/token';
import { createTauriSignInDriver, runSignIn, type InvokeFn } from '@/vendor/ci-common/native/index';
import { apiFetch, setTauriSessionId } from '@/lib/api-fetch';
import { DESKTOP_PORTAL_CLIENT_ID, desktopSecureStore } from '@/lib/desktop-session';
import { openAuthInSystemBrowser } from '@/lib/helpers/open-auth-browser';
import { getTauriInvoke } from '@/lib/helpers/tauri-invoke';
import { hubWordedSignInRefusal } from '@/lib/portal-auth-errors';

/** `email` is what admits the account: the Hub refuses an address Portal has not verified. */
const DESKTOP_PORTAL_SCOPES = ['openid', 'email', 'profile'] as const;

export class DesktopSignInError extends Error {
  readonly status: number | null;
  /**
   * The Hub's own sentence for why it refused the sign-in, as a translation key (one of
   * `HUB_WORDED_SIGN_IN_REFUSALS`). Null for every other failure.
   */
  readonly messageKey: string | null;

  constructor(message: string, status: number | null = null, messageKey: string | null = null) {
    super(message);
    this.name = 'DesktopSignInError';
    this.status = status;
    this.messageKey = messageKey;
  }
}

/**
 * The Portal origin the Hub checks tokens against, as the Hub itself is configured, and the device id
 * Portal knows the Hub by (null from a Hub too old to say).
 */
async function fetchDesktopPortalConfig(): Promise<{ portalUrl: string; deviceId: string | null }> {
  const res = await apiFetch('/api/auth/portal/desktop-config');
  if (!res.ok) {
    throw new DesktopSignInError('This Hub has no Portal to sign in with.', res.status);
  }
  const body = (await res.json()) as { portalUrl?: string | null; deviceId?: string | null };
  const portalUrl = body.portalUrl?.trim();
  if (!portalUrl) {
    throw new DesktopSignInError('This Hub has no Portal to sign in with.');
  }
  return { portalUrl, deviceId: body.deviceId?.trim() || null };
}

/**
 * `fetch` for the token exchange that names this Hub as `resource` on the code exchange, so Portal
 * addresses the id_token to it (`urn:ci:device:<id>`, Portal's `applianceAudience.ts`). Every Hub signs
 * people in as `ci-hub`, so an id_token addressed to no Hub is one any Hub could turn into a session as
 * this person, and the Hub refuses it. Only the code exchange takes `resource`: Portal refuses it on a
 * refresh.
 */
export function addressingHub(fetch: FetchLike, deviceId: string): FetchLike {
  return (input, init) => {
    const body = typeof init?.body === 'string' ? init.body : null;
    if (body === null || new URLSearchParams(body).get('grant_type') !== 'authorization_code') {
      return fetch(input, init);
    }
    const params = new URLSearchParams(body);
    params.set('resource', `urn:ci:device:${deviceId}`);
    return fetch(input, { ...init, body: params.toString() });
  };
}

/**
 * Run the desktop sign-in and make this window's session the Hub session that comes back.
 * Resolves with the path to open next. Rejects with SignInCancelledError when the person cancels.
 */
/** What `portal_token_request_command` (desktop `src/portal_token.rs`) answers. */
interface NativeTokenResponse {
  status: number;
  body: string;
}

/**
 * The token request's `fetch`, sent by the desktop app instead of the WebView.
 *
 * ⚠ THE WEBVIEW CANNOT SEND IT. Portal's API answers CORS for its own UI origin only, so a token
 * POST from `http://127.0.0.1:5002`, `tauri://localhost` or any other origin the Hub UI runs on
 * failed as "token request failed before a response arrived" after a sign-in that had succeeded
 * in the browser. The native command sends exactly this request to this desktop's own Portal and
 * nothing else; see its module docs.
 */
export function nativeTokenFetch(invoke: InvokeFn): FetchLike {
  return async (input, init) => {
    const signal = init?.signal ?? undefined;
    if (signal?.aborted) {
      throw signal.reason ?? new DOMException('Aborted', 'AbortError');
    }
    const request = invoke<NativeTokenResponse>('portal_token_request_command', {
      endpoint: String(input),
      body: typeof init?.body === 'string' ? init.body : String(init?.body ?? ''),
    });
    const answer = await (signal
      ? Promise.race([request, new Promise<never>((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }))])
      : request);
    if (!Number.isInteger(answer.status) || answer.status < 200 || answer.status > 599) {
      throw new TypeError('the token request got no usable response');
    }
    // A null-body status takes no body at all (`new Response` throws on one).
    const body = [204, 205, 304].includes(answer.status) ? null : answer.body;
    return new Response(body, { status: answer.status, headers: { 'content-type': 'application/json' } });
  };
}

/** `fetch` for the token exchange that also hands `onIdToken` the reply's id_token, if it has one. */
export function capturingIdToken(fetch: FetchLike, onIdToken: (idToken: string) => void): FetchLike {
  return async (input, init) => {
    const response = await fetch(input, init);
    if (response.ok) {
      try {
        const body = (await response.clone().json()) as { id_token?: unknown };
        if (typeof body?.id_token === 'string' && body.id_token) {
          onIdToken(body.id_token);
        }
      } catch {
        // Not JSON: the token request's own parsing reports it.
      }
    }
    return response;
  };
}

export async function signInDesktopWithPortal(options: { signal?: AbortSignal } = {}): Promise<{ redirectPath: string }> {
  const invoke = getTauriInvoke();
  const store = desktopSecureStore();
  if (!invoke || !store) {
    throw new DesktopSignInError('Signing in to the Portal needs the desktop app.');
  }

  const { portalUrl, deviceId } = await fetchDesktopPortalConfig();
  let idToken: string | null = null;
  const tokenFetch = nativeTokenFetch(invoke as InvokeFn);
  const session = await runSignIn({
    config: { clientId: DESKTOP_PORTAL_CLIENT_ID, issuer: portalUrl, scopes: DESKTOP_PORTAL_SCOPES },
    driver: createTauriSignInDriver({ invoke: invoke as InvokeFn, openUrl: openAuthInSystemBrowser }),
    store,
    signal: options.signal,
    fetch: capturingIdToken(deviceId ? addressingHub(tokenFetch, deviceId) : tokenFetch, (token) => {
      idToken = token;
    }),
  });
  if (!idToken) {
    throw new DesktopSignInError('The Portal sign-in came back without an ID token, which this Hub needs.');
  }

  const res = await apiFetch('/api/auth/portal/desktop-session', {
    method: 'POST',
    headers: { Authorization: `Bearer ${session.accessToken}`, 'X-Portal-Id-Token': idToken },
  });
  if (!res.ok) {
    // A refusal the Hub words itself says whether trying again can help. A pairing Portal no longer
    // accepts (503 `AUTH_ERROR_PORTAL_REJECTED_HUB`) never clears by itself.
    const refusal = (await res.json().catch(() => null)) as { message?: unknown } | null;
    throw new DesktopSignInError(`The Hub did not accept the Portal sign-in (${res.status}).`, res.status, hubWordedSignInRefusal(refusal?.message));
  }
  const body = (await res.json()) as { sessionId: string; redirectPath?: string };
  setTauriSessionId(body.sessionId);
  return { redirectPath: body.redirectPath || '/home' };
}
