import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RegistrationStatus } from './lib/registration-status';

const {
  resolveRegistrationStatus,
  userContext,
  requestUse,
  responseUse,
  setConfig,
  captureHubException,
  loadHubSentryDeviceId,
  refreshHubSessionIfDue,
  clearStaleServerSession,
  setServerSessionRefreshRecommendedAt,
} = vi.hoisted(() => ({
  resolveRegistrationStatus: vi.fn(),
  userContext: vi.fn(),
  requestUse: vi.fn(),
  responseUse: vi.fn(),
  setConfig: vi.fn(),
  captureHubException: vi.fn(),
  loadHubSentryDeviceId: vi.fn(),
  refreshHubSessionIfDue: vi.fn().mockResolvedValue(false),
  clearStaleServerSession: vi.fn().mockResolvedValue(undefined),
  setServerSessionRefreshRecommendedAt: vi.fn(),
}));

vi.mock('./lib/sentry', () => ({
  captureHubException,
  loadHubSentryDeviceId,
}));

vi.mock('./lib/api-fetch', () => ({
  getTauriSessionId: vi.fn(() => null),
  clearStaleServerSession,
}));

vi.mock('./lib/registration-cache', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./lib/registration-cache')>();
  return {
    ...actual,
    resolveRegistrationStatus,
    getCachedRegistrationStatus: vi.fn(() => null),
  };
});

vi.mock('./lib/hub-session-refresh', () => ({
  refreshHubSessionIfDue,
  setServerSessionRefreshRecommendedAt,
}));

const { handleSessionExpired } = vi.hoisted(() => ({ handleSessionExpired: vi.fn() }));

vi.mock('./lib/session-expired', () => ({ handleSessionExpired }));

vi.mock('./api-client', () => ({
  userContext,
}));

vi.mock('./api-client/client.gen', () => ({
  client: {
    interceptors: {
      request: { use: requestUse },
      response: { use: responseUse },
    },
    setConfig,
  },
}));

const { clientLoader, ErrorBoundary, shouldRevalidate, shouldStartBootstrapRevalidation, ROOT_BOOTSTRAP_RUN_LIMIT_MS, ROOT_STARTING_WAIT_MS } =
  await import('./root');
import { cacheRegistrationStatus } from './lib/registration-cache';
import { resetMobileClientCacheForTests } from './lib/mobile-connection';

// Captured at import time: `beforeEach(vi.clearAllMocks)` would otherwise wipe the
// registration call this interceptor arrived on.
const sentWith = (session: string | null) => ({ headers: new Headers(session ? { 'X-CI-Hub-Session': session } : {}) }) as Request;
const onResponse = responseUse.mock.calls[0]?.[0] as (res: Response, request: Request) => Promise<Response>;
const responseInterceptor = (res: Response) => onResponse(res, sentWith('session-1'));

/** The interceptor only reads these, and `Response.url` cannot be set via the constructor. */
const errorResponse = (url: string, status = 401) => ({ status, url, statusText: 'Unauthorized', text: async () => '' }) as unknown as Response;

function makeStatus(phase: RegistrationStatus['phase'], registered = false): RegistrationStatus {
  return {
    phase,
    registered,
    degradedReasons: [],
  };
}

describe('root clientLoader registration gating', () => {
  const desktopUa = 'Mozilla/5.0 (Macintosh; Intel Mac OS X)';
  const iosAppUa = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)';

  function markIosApp() {
    (window as Window & { __TAURI_INTERNALS__?: object }).__TAURI_INTERNALS__ = {};
    Object.defineProperty(navigator, 'userAgent', { configurable: true, value: iosAppUa });
  }

  beforeEach(() => {
    vi.clearAllMocks();
    sessionStorage.clear();
    resetMobileClientCacheForTests();
    delete (window as Window & { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__;
    Object.defineProperty(navigator, 'userAgent', { configurable: true, value: desktopUa });
    userContext.mockResolvedValue({
      data: {
        isConfigured: true,
        isLoggedIn: true,
        isGuestDashboardEnabled: false,
      },
    });
  });

  it('redirects non-registration routes when the Hub is explicitly unregistered', async () => {
    resolveRegistrationStatus.mockResolvedValue(makeStatus('unregistered'));

    const result = (await clientLoader({ request: new Request('http://localhost/app-store') } as never)) as Response;

    expect(result.status).toBe(302);
    expect(result.headers.get('Location')).toBe('/device-registration');
  });

  it('keeps the device-registration route available during paired and provisioning phases', async () => {
    resolveRegistrationStatus.mockResolvedValueOnce(makeStatus('paired')).mockResolvedValueOnce(makeStatus('provisioning'));

    const pairedResult = await clientLoader({ request: new Request('http://localhost/device-registration') } as never);
    const provisioningResult = await clientLoader({ request: new Request('http://localhost/device-registration') } as never);

    expect(pairedResult).toBeNull();
    expect(provisioningResult).toBeNull();
  });

  it('sends root to login when registration status is temporarily unavailable', async () => {
    resolveRegistrationStatus.mockResolvedValue(null);
    userContext.mockRejectedValue(new Error('backend unavailable'));

    const result = (await clientLoader({ request: new Request('http://localhost/') } as never)) as Response;

    expect(result.status).toBe(302);
    expect(result.headers.get('Location')).toBe('/login');
  });

  it('sends a paired Hub with no admin yet to sign-in, not to sign-up (#2061)', async () => {
    resolveRegistrationStatus.mockResolvedValue(makeStatus('locally_ready', true));
    userContext.mockResolvedValue({
      data: {
        isConfigured: false,
        isLoggedIn: false,
        isGuestDashboardEnabled: false,
      },
    });

    const result = (await clientLoader({ request: new Request('http://localhost/') } as never)) as Response;

    expect(result.status).toBe(302);
    expect(result.headers.get('Location')).toBe('/login');
  });

  // The memory-connect callback lands here when a connect failed after another person's
  // connection was revoked for it. The dashboard can only say so if the marker survives this hop.
  it('carries the memory-connect results it knows on to /home, and nothing else', async () => {
    resolveRegistrationStatus.mockResolvedValue(makeStatus('locally_ready', true));
    userContext.mockResolvedValue({ data: { isConfigured: true, isLoggedIn: true, isGuestDashboardEnabled: false } });

    const removed = (await clientLoader({ request: new Request('http://localhost/?memoryConnect=previous_removed') } as never)) as Response;
    const junk = (await clientLoader({ request: new Request('http://localhost/?memoryConnect=%3Cscript%3E') } as never)) as Response;
    const inherited = (await clientLoader({ request: new Request('http://localhost/?memoryConnect=constructor') } as never)) as Response;

    expect(removed.headers.get('Location')).toBe('/home?memoryConnect=previous_removed');

    // `busy` names its app, which goes along when it looks like an app id.
    const busy = (await clientLoader({
      request: new Request('http://localhost/?memoryConnect=busy&app=plane%3Aci-marketplace'),
    } as never)) as Response;
    const busyJunk = (await clientLoader({ request: new Request('http://localhost/?memoryConnect=busy&app=%3Cscript%3E') } as never)) as Response;
    expect(busy.headers.get('Location')).toBe('/home?memoryConnect=busy&app=plane%3Aci-marketplace');
    expect(busyJunk.headers.get('Location')).toBe('/home?memoryConnect=busy');
    expect(junk.headers.get('Location')).toBe('/home');
    expect(inherited.headers.get('Location')).toBe('/home');
  });

  // A refused browser handoff lands at `/?handoff=failed`; the dashboard's toast needs it past this hop.
  it('carries a refused browser handoff on to /home, and no other handoff value', async () => {
    resolveRegistrationStatus.mockResolvedValue(makeStatus('locally_ready', true));
    userContext.mockResolvedValue({ data: { isConfigured: true, isLoggedIn: true, isGuestDashboardEnabled: false } });

    const failed = (await clientLoader({ request: new Request('http://localhost/?handoff=failed') } as never)) as Response;
    const junk = (await clientLoader({ request: new Request('http://localhost/?handoff=%3Cscript%3E') } as never)) as Response;

    expect(failed.headers.get('Location')).toBe('/home?handoff=failed');
    expect(junk.headers.get('Location')).toBe('/home');
  });

  it('keeps a Mac / desktop client on the normal Hub path and never sends it to /connect', async () => {
    resolveRegistrationStatus.mockResolvedValue(makeStatus('locally_ready', true));

    const root = (await clientLoader({ request: new Request('http://localhost:5005/') } as never)) as Response;
    const connect = (await clientLoader({ request: new Request('http://localhost:5005/connect') } as never)) as { data?: { isLoggedIn?: boolean } };

    expect(root.status).toBe(302);
    expect(root.headers.get('Location')).toBe('/home');
    expect(connect.data?.isLoggedIn).toBe(true);
    expect(root.headers.get('Location')).not.toBe('/connect');
  });

  it('keeps iPhone Safari on a live Hub on the normal login path', async () => {
    Object.defineProperty(navigator, 'userAgent', { configurable: true, value: iosAppUa });
    resolveRegistrationStatus.mockResolvedValue(makeStatus('locally_ready', true));

    const result = (await clientLoader({ request: new Request('http://localhost/') } as never)) as Response;

    expect(result.status).toBe(302);
    expect(result.headers.get('Location')).toBe('/home');
    expect(result.headers.get('Location')).not.toBe('/connect');
  });

  it('sends a phone with no Hub API to /connect instead of spinning on local registration', async () => {
    markIosApp();
    resolveRegistrationStatus.mockResolvedValue(null);

    const result = (await clientLoader({ request: new Request('http://localhost/') } as never)) as Response;

    expect(result.status).toBe(302);
    expect(result.headers.get('Location')).toBe('/connect');
    expect(userContext).not.toHaveBeenCalled();
  });

  it('keeps an unconnected phone on /connect without probing the local Hub', async () => {
    markIosApp();

    const result = await clientLoader({ request: new Request('http://localhost/connect') } as never);

    expect(result).toBeNull();
    expect(userContext).not.toHaveBeenCalled();
    expect(resolveRegistrationStatus).not.toHaveBeenCalled();
  });

  it('sends a phone that already chose a Hub to /login without probing registration', async () => {
    const { clearHubConnection, setHubConnection } = await import('./lib/mobile-connection');
    markIosApp();
    await setHubConnection('https://hub-core3-bc.companionintelligence.com');
    try {
      const loginResult = await clientLoader({ request: new Request('http://localhost/login') } as never);
      const rootResult = (await clientLoader({ request: new Request('http://localhost/') } as never)) as Response;

      expect(loginResult).toBeNull();
      expect(rootResult.status).toBe(302);
      expect(rootResult.headers.get('Location')).toBe('/login');
      expect(resolveRegistrationStatus).not.toHaveBeenCalled();
      expect(userContext).not.toHaveBeenCalled();
    } finally {
      await clearHubConnection();
    }
  });

  it('lets a signed-in phone reach /home without waiting on registration', async () => {
    const { clearHubConnection, setHubConnection } = await import('./lib/mobile-connection');
    markIosApp();
    await setHubConnection('https://hub-core3-bc.companionintelligence.com');
    userContext.mockResolvedValue({
      data: { isConfigured: true, isLoggedIn: true, isGuestDashboardEnabled: false },
    });
    try {
      const result = await clientLoader({ request: new Request('http://localhost/home') } as never);
      expect(result).toEqual({
        data: { isConfigured: true, isLoggedIn: true, isGuestDashboardEnabled: false },
      });
      expect(resolveRegistrationStatus).not.toHaveBeenCalled();
    } finally {
      await clearHubConnection();
    }
  });

  it('gives up on a hung user-context fetch instead of sitting on Connecting to local API', async () => {
    vi.useFakeTimers();
    resolveRegistrationStatus.mockResolvedValue(makeStatus('locally_ready', true));
    userContext.mockReturnValue(new Promise(() => undefined));

    const pending = clientLoader({ request: new Request('http://localhost/') } as never);
    await vi.advanceTimersByTimeAsync(8_000);
    const result = (await pending) as Response;

    expect(result.status).toBe(302);
    expect(result.headers.get('Location')).toBe('/login');
    vi.useRealTimers();
  });

  it('keeps login available and sends root there when registration status is temporarily unavailable', async () => {
    resolveRegistrationStatus.mockResolvedValue(null);

    const rootResult = (await clientLoader({ request: new Request('http://localhost/') } as never)) as Response;
    const loginResult = await clientLoader({ request: new Request('http://localhost/login') } as never);

    expect(rootResult.status).toBe(302);
    expect(rootResult.headers.get('Location')).toBe('/login');
    expect(loginResult).toBeNull();
  });

  it('allows login when registration status is temporarily unavailable', async () => {
    resolveRegistrationStatus.mockResolvedValue(null);

    const loginWithPortalError = (await clientLoader({
      request: new Request('http://localhost/login?portal_error=callback_error'),
    } as never)) as Response | null;

    expect(loginWithPortalError).toBeNull();
  });

  // A reset, a removal in the Portal and a factory reset all end the open page's session, which sends
  // it to /login. Nobody can sign in to an unpaired Hub, so /login goes on to pairing (#2555).
  it.each(['unregistered', 'paired', 'provisioning'] as const)('sends /login to pairing while the Hub is %s', async (phase) => {
    resolveRegistrationStatus.mockResolvedValue(makeStatus(phase));

    const result = (await clientLoader({ request: new Request('http://localhost/login') } as never)) as Response;

    expect(result.status).toBe(302);
    expect(result.headers.get('Location')).toBe('/device-registration');
  });

  it('sends /login with a page to come back to on to pairing as well', async () => {
    resolveRegistrationStatus.mockResolvedValue(makeStatus('unregistered'));

    const result = (await clientLoader({ request: new Request('http://localhost/login?redirect_url=%2Fsettings') } as never)) as Response;

    expect(result.status).toBe(302);
    expect(result.headers.get('Location')).toBe('/device-registration');
  });

  it('does not force re-registration when registration status is temporarily unavailable', async () => {
    const userResult = {
      data: {
        isConfigured: true,
        isLoggedIn: true,
        isGuestDashboardEnabled: false,
      },
    };
    resolveRegistrationStatus.mockResolvedValue(null);
    userContext.mockResolvedValue(userResult);

    const result = await clientLoader({ request: new Request('http://localhost/app-store') } as never);

    expect(result).toBe(userResult);
    expect(userContext).toHaveBeenCalledTimes(1);
  });

  // #2590: a Hub that has just started says `starting` until it has read its registration back. Taking
  // that for unpaired sent an open page, or one loaded as the Hub came up, to pairing.
  it('waits on a Hub that is still starting instead of sending the page to pairing', async () => {
    const userResult = {
      data: {
        isConfigured: true,
        isLoggedIn: true,
        isGuestDashboardEnabled: false,
      },
    };
    resolveRegistrationStatus.mockResolvedValue(makeStatus('starting'));
    userContext.mockResolvedValue(userResult);
    vi.useFakeTimers();
    try {
      const load = async (path: string) => {
        const result = clientLoader({ request: new Request(`http://localhost${path}`) } as never);
        await vi.advanceTimersByTimeAsync(ROOT_STARTING_WAIT_MS + 1_000);
        return result;
      };

      const homeResult = await load('/home');
      const loginResult = await load('/login');
      const pairingResult = await load('/device-registration');
      const rootResult = (await load('/')) as Response;

      expect(homeResult).toBe(userResult);
      expect(loginResult).toBeNull();
      expect(pairingResult).toBeNull();
      expect(rootResult.headers.get('Location')).toBe('/login');
    } finally {
      vi.useRealTimers();
    }
  });

  it('asks a starting Hub again and sends the page to pairing once it says it is unpaired', async () => {
    resolveRegistrationStatus.mockResolvedValueOnce(makeStatus('starting')).mockResolvedValue(makeStatus('unregistered'));
    vi.useFakeTimers();
    try {
      const result = clientLoader({ request: new Request('http://localhost/') } as never);
      await vi.advanceTimersByTimeAsync(1_000);

      expect(((await result) as Response).headers.get('Location')).toBe('/device-registration');
      expect(resolveRegistrationStatus).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('redirects away from device registration when the Hub is already operational', async () => {
    resolveRegistrationStatus.mockImplementation(async () => {
      const status = makeStatus('degraded', true);
      cacheRegistrationStatus(status);
      return status;
    });

    const result = (await clientLoader({ request: new Request('http://localhost/device-registration') } as never)) as Response;

    expect(result.status).toBe(302);
    expect(result.headers.get('Location')).toBe('/login');
    expect(sessionStorage.getItem('device-registered')).toBe('true');
  });

  it('does not hijack navigation when only the public tunnel is degraded', async () => {
    const userResult = {
      data: { isConfigured: true, isLoggedIn: true, isGuestDashboardEnabled: false },
    };
    userContext.mockResolvedValue(userResult);
    resolveRegistrationStatus.mockResolvedValue({
      phase: 'degraded',
      registered: true,
      degradedReasons: ['tunnel_token_missing'],
    });

    const result = await clientLoader({ request: new Request('http://localhost/settings') } as never);

    // The Hub is registered and works locally — stay on the requested page
    // instead of redirecting to the re-pair screen.
    expect(result).toBe(userResult);
  });

  it('keeps the re-pair screen reachable when the public tunnel is degraded', async () => {
    const userResult = {
      data: { isConfigured: true, isLoggedIn: true, isGuestDashboardEnabled: false },
    };
    userContext.mockResolvedValue(userResult);
    resolveRegistrationStatus.mockResolvedValue({
      phase: 'degraded',
      registered: true,
      degradedReasons: ['tunnel_token_missing'],
    });

    const result = await clientLoader({ request: new Request('http://localhost/device-registration') } as never);

    // No forced bounce to /login — the user can stay and re-pair.
    expect(result).toBe(userResult);
  });
});

describe('root shouldRevalidate', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    sessionStorage.clear();
    resolveRegistrationStatus.mockResolvedValue(makeStatus('locally_ready', true));
  });

  it('skips revalidation on warm authenticated navigations after bootstrap', async () => {
    userContext.mockResolvedValue({
      data: {
        isConfigured: true,
        isLoggedIn: true,
        isGuestDashboardEnabled: false,
      },
    });

    await clientLoader({ request: new Request('http://localhost/store') } as never);

    expect(
      shouldRevalidate({
        currentUrl: new URL('http://localhost/store'),
        nextUrl: new URL('http://localhost/settings'),
        defaultShouldRevalidate: true,
      }),
    ).toBe(false);
  });

  it('still runs the root loader for a revalidation at / once a run there has marked bootstrap warm', async () => {
    userContext.mockResolvedValue({
      data: {
        isConfigured: true,
        isLoggedIn: true,
        isGuestDashboardEnabled: false,
      },
    });

    // This run returns its redirect to /home. When a newer revalidation cancels that redirect, the page
    // is still at `/` with nothing to show. Only the root loader can send it on.
    await clientLoader({ request: new Request('http://localhost/') } as never);

    // The run did mark bootstrap warm: a warm navigation elsewhere skips the root loader.
    expect(
      shouldRevalidate({
        currentUrl: new URL('http://localhost/store'),
        nextUrl: new URL('http://localhost/settings'),
        defaultShouldRevalidate: true,
      }),
    ).toBe(false);
    expect(
      shouldRevalidate({
        currentUrl: new URL('http://localhost/'),
        nextUrl: new URL('http://localhost/'),
        defaultShouldRevalidate: true,
      }),
    ).toBe(true);
  });

  it('does not wait for the session check when only the query changes, even before bootstrap is warm', async () => {
    // The Hub doesn't answer, so bootstrap stays cold. In the phone app it always does.
    userContext.mockRejectedValue(new Error('offline'));
    await clientLoader({ request: new Request('http://localhost/store') } as never);
    const runsFor = (address: string) =>
      shouldRevalidate({
        currentUrl: new URL('http://localhost/store?category=all'),
        nextUrl: new URL(address, 'http://localhost'),
        defaultShouldRevalidate: true,
      });

    expect(runsFor('/store?category=media')).toBe(false);
    // Another page still runs it, and so does a revalidation, which keeps the address.
    expect(runsFor('/settings?category=media')).toBe(true);
    expect(runsFor('/store?category=all')).toBe(true);
  });

  it('revalidates when navigating to login', async () => {
    userContext.mockResolvedValue({
      data: {
        isConfigured: true,
        isLoggedIn: true,
        isGuestDashboardEnabled: false,
      },
    });

    await clientLoader({ request: new Request('http://localhost/store') } as never);

    expect(
      shouldRevalidate({
        currentUrl: new URL('http://localhost/store'),
        nextUrl: new URL('http://localhost/login'),
        defaultShouldRevalidate: true,
      }),
    ).toBe(true);
  });
});

describe('root clientLoader session continuity', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    sessionStorage.clear();
    resolveRegistrationStatus.mockResolvedValue(makeStatus('locally_ready', true));
  });

  it('refreshes hub session when user is logged in', async () => {
    userContext.mockResolvedValue({
      data: {
        isConfigured: true,
        isLoggedIn: true,
        isGuestDashboardEnabled: false,
        sessionRefreshRecommendedAt: 1_700_000_000_000,
      },
    });

    await clientLoader({ request: new Request('http://localhost/app-store') } as never);

    expect(setServerSessionRefreshRecommendedAt).toHaveBeenCalledWith(1_700_000_000_000);
    expect(refreshHubSessionIfDue).toHaveBeenCalledOnce();
    expect(clearStaleServerSession).not.toHaveBeenCalled();
  });

  it('clears stale server session when user is logged out', async () => {
    userContext.mockResolvedValue({
      data: {
        isConfigured: true,
        isLoggedIn: false,
        isGuestDashboardEnabled: false,
      },
    });

    await clientLoader({ request: new Request('http://localhost/app-store') } as never);

    expect(clearStaleServerSession).toHaveBeenCalledOnce();
    expect(refreshHubSessionIfDue).not.toHaveBeenCalled();
  });

  it('posts the stale-session logout once per document, not once per loader pass', async () => {
    const loggedOut = { data: { isConfigured: true, isLoggedIn: false, isGuestDashboardEnabled: false } };
    const loggedIn = { data: { isConfigured: true, isLoggedIn: true, isGuestDashboardEnabled: false } };

    // A live session arms the clear (module state may carry over from earlier tests).
    userContext.mockResolvedValue(loggedIn);
    await clientLoader({ request: new Request('http://localhost/home') } as never);

    // Cold load of a protected route: the loader runs for the route, then again for /login.
    userContext.mockResolvedValue(loggedOut);
    await clientLoader({ request: new Request('http://localhost/resource-monitor') } as never);
    await clientLoader({ request: new Request('http://localhost/login') } as never);
    expect(clearStaleServerSession).toHaveBeenCalledOnce();

    // Signing in and out again re-arms it, so the next sign-out still clears its cookie.
    userContext.mockResolvedValue(loggedIn);
    await clientLoader({ request: new Request('http://localhost/home') } as never);
    userContext.mockResolvedValue(loggedOut);
    await clientLoader({ request: new Request('http://localhost/login') } as never);
    expect(clearStaleServerSession).toHaveBeenCalledTimes(2);
  });
});

describe('root ErrorBoundary Sentry capture', () => {
  const env = import.meta.env as { DEV: boolean };
  let originalDev: boolean;

  beforeEach(() => {
    vi.clearAllMocks();
    originalDev = env.DEV;
    env.DEV = false;
  });

  afterEach(() => {
    env.DEV = originalDev;
  });

  it('captures route error responses with their HTTP fields instead of [object Object]', () => {
    const routeError = { status: 503, statusText: 'Service Unavailable', internal: false, data: { reason: 'hub down' } };

    ErrorBoundary({ error: routeError } as never);

    expect(captureHubException).toHaveBeenCalledTimes(1);
    const firstCall = captureHubException.mock.calls[0];
    expect(firstCall).toBeDefined();
    if (!firstCall) throw new Error('Expected captureHubException to be called');
    const [capturedError, context] = firstCall;
    expect(capturedError).toBeInstanceOf(Error);
    expect((capturedError as Error).message).toBe('Route error 503: Service Unavailable');
    expect(context).toEqual({ status: 503, statusText: 'Service Unavailable', data: { reason: 'hub down' } });
  });

  it('captures Error instances as-is', () => {
    const thrown = new Error('boom');

    ErrorBoundary({ error: thrown } as never);

    expect(captureHubException).toHaveBeenCalledWith(thrown);
  });

  it('serializes non-error throwables and preserves the raw value as context', () => {
    const thrown = { code: 'WEIRD' };

    ErrorBoundary({ error: thrown } as never);

    const firstCall = captureHubException.mock.calls[0];
    expect(firstCall).toBeDefined();
    if (!firstCall) throw new Error('Expected captureHubException to be called');
    const [capturedError, context] = firstCall;
    expect((capturedError as Error).message).toBe('Non-error thrown in route boundary: {"code":"WEIRD"}');
    expect(context).toEqual({ rawError: thrown });
  });

  it('does not report in dev mode', () => {
    env.DEV = true;

    ErrorBoundary({ error: new Error('dev only') } as never);

    expect(captureHubException).not.toHaveBeenCalled();
  });
});

describe('root response interceptor 401 handling', () => {
  beforeEach(() => {
    handleSessionExpired.mockClear();
  });

  it('signs the client out when a normal request 401s', async () => {
    await expect(responseInterceptor(errorResponse('http://127.0.0.1:5002/api/apps'))).rejects.toThrow();

    expect(handleSessionExpired).toHaveBeenCalledWith('session-1');
  });

  it('attaches HTTP status and URL to thrown TranslatableError for Sentry', async () => {
    const { TranslatableError } = await import('./types/error.types');
    const res = {
      status: 500,
      url: 'http://127.0.0.1:5002/api/store/listings',
      statusText: 'Internal Server Error',
      text: async () => JSON.stringify({ message: 'COMMON_AN_ERROR_OCCURRED' }),
    } as unknown as Response;

    let thrown: unknown;
    try {
      await responseInterceptor(res);
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(TranslatableError);
    const typed = thrown as InstanceType<typeof TranslatableError>;
    expect(typed.message).toBe('COMMON_AN_ERROR_OCCURRED');
    expect(typed.http).toEqual({
      status: 500,
      url: 'http://127.0.0.1:5002/api/store/listings',
      body: 'COMMON_AN_ERROR_OCCURRED',
    });
  });

  it.each([
    'http://127.0.0.1:5002/api/auth/login',
    'http://127.0.0.1:5002/api/auth/logout',
    'http://127.0.0.1:5002/api/auth/session/refresh',
    // The generated SDK client — not `apiFetch` — is what `openExternalWithHubSession`
    // calls, so the fail-open exemption has to hold on THIS path (#944).
    'http://127.0.0.1:5002/api/auth/browser-handoff/mint',
  ])('leaves the session alone when %s 401s', async (url) => {
    await expect(responseInterceptor(errorResponse(url))).rejects.toThrow();

    expect(handleSessionExpired).not.toHaveBeenCalled();
  });
});

describe('root shouldStartBootstrapRevalidation', () => {
  it('starts one when no loader run is in flight', () => {
    expect(shouldStartBootstrapRevalidation(null, 10_000)).toBe(true);
  });

  it('leaves a run in flight alone until it has outlived any real run', () => {
    expect(shouldStartBootstrapRevalidation(10_000, 10_000 + 1_500)).toBe(false);
    expect(shouldStartBootstrapRevalidation(10_000, 10_000 + ROOT_BOOTSTRAP_RUN_LIMIT_MS - 1)).toBe(false);
    expect(shouldStartBootstrapRevalidation(10_000, 10_000 + ROOT_BOOTSTRAP_RUN_LIMIT_MS)).toBe(true);
  });
});
