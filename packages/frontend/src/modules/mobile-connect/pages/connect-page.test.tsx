import { resetActiveFetch, setActiveFetch } from '@/lib/runtime-fetch';
import { render, screen, userEvent as user } from '@/tests/test-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MemoryRouter } from 'react-router';
import { OidcCancelledError } from '../oidc';
import type { HubDevice, HubSessionResult } from '../portal-client';
import ConnectPage, { clientLoader } from './connect-page';

const navigate = vi.fn();
vi.mock('react-router', async (orig) => ({ ...(await orig<typeof import('react-router')>()), useNavigate: () => navigate }));

const { setHubConnection, toastError, initMobileConnection, isMobileClient } = vi.hoisted(() => ({
  setHubConnection: vi.fn(async () => {}),
  toastError: vi.fn(),
  initMobileConnection: vi.fn(async () => ({ isMobile: true, hubBaseUrl: null as string | null })),
  isMobileClient: vi.fn(() => true),
}));

vi.mock('@/lib/mobile-connection', () => ({
  isTauriMobileSync: () => true,
  isMobileClient,
  usesCloudConnect: () => isMobileClient(),
  getHubBaseUrlSync: () => null,
  initMobileConnection,
  setHubConnection,
}));
vi.mock('@/lib/hub-runtime-mode', () => ({
  isTauriDesktopApp: () => false,
}));

vi.mock('sonner', () => ({ toast: { error: toastError, success: vi.fn() } }));
vi.mock('@tauri-apps/api/event', () => ({
  listen: vi.fn(async () => () => {}),
}));
/** What the phone's native HTTP client reaches, for the tests that let `probeHub` really ask. */
const nativeNetwork = vi.hoisted(() => vi.fn<(url: string) => Promise<Response>>());
vi.mock('@tauri-apps/plugin-http', () => ({ fetch: (input: unknown) => nativeNetwork(String(input)) }));

const listHubDevices = vi.fn();
const probeHub = vi.fn<(...args: unknown[]) => Promise<boolean>>(async () => true);
const NO_ANSWER: HubSessionResult = { failure: { messageKey: 'MOBILE_CONNECT_HUB_SIGNIN_NO_ANSWER' } };
const establishHubSessionFromPortal = vi.fn<(...args: unknown[]) => Promise<HubSessionResult>>(async () => NO_ANSWER);
vi.mock('../portal-client', async (orig) => ({
  ...(await orig<typeof import('../portal-client')>()),
  listHubDevices: (...a: unknown[]) => listHubDevices(...a),
  probeHub: (...a: unknown[]) => probeHub(...a),
  establishHubSessionFromPortal: (...a: unknown[]) => establishHubSessionFromPortal(...a),
}));

const signInToPortal = vi.fn();
const resumePendingPortalSignIn = vi.fn<(...args: unknown[]) => Promise<import('../oidc').PortalSignInCode | null>>(async () => null);
const exchangePortalSignIn = vi.fn<(...args: unknown[]) => Promise<import('../oidc').OidcTokens>>();
vi.mock('../oidc', async (orig) => ({
  ...(await orig<typeof import('../oidc')>()),
  signInToPortal: (...a: unknown[]) => signInToPortal(...a),
  resumePendingPortalSignIn: (...a: unknown[]) => resumePendingPortalSignIn(...a),
  exchangePortalSignIn: (...a: unknown[]) => exchangePortalSignIn(...a),
}));

/** A finished Portal sign-in, its code not spent yet. */
const SIGN_IN = { portal: 'https://hub.ci.computer', code: 'code-1', verifier: 'verifier-1' };
/** What the picker lists with: the unspent code, never a token. */
const CODE_AUTH = { token: null, cookie: null, kind: 'code', signInCode: { code: 'code-1', verifier: 'verifier-1' } };
const tokens = (idToken: string | null) => ({ accessToken: 'AT', idToken, tokenType: 'Bearer', expiresIn: 3600 });

const devices: HubDevice[] = [
  { id: 'reg-1', name: 'Apple Hub', status: 'active', hubUrl: 'https://hub-apple.ci.computer', resource: 'urn:ci:device:dev-apple' },
  { id: 'reg-2', name: 'Pending Hub', status: 'pending', hubUrl: null },
];

function renderPage() {
  return render(
    <MemoryRouter>
      <ConnectPage />
    </MemoryRouter>,
  );
}

beforeEach(() => {
  navigate.mockClear();
  listHubDevices.mockReset();
  probeHub.mockReset();
  probeHub.mockResolvedValue(true);
  establishHubSessionFromPortal.mockReset();
  establishHubSessionFromPortal.mockResolvedValue(NO_ANSWER);
  signInToPortal.mockReset();
  resumePendingPortalSignIn.mockReset();
  resumePendingPortalSignIn.mockResolvedValue(null);
  exchangePortalSignIn.mockReset();
  exchangePortalSignIn.mockResolvedValue(tokens(null));
  setHubConnection.mockClear();
  toastError.mockClear();
  initMobileConnection.mockReset();
  initMobileConnection.mockResolvedValue({ isMobile: true, hubBaseUrl: null });
  isMobileClient.mockReturnValue(true);
  localStorage.clear();
  sessionStorage.clear();
});

describe('ConnectPage clientLoader (connect ↔ /login handoff guard)', () => {
  it('renders the connect screen on mobile when no Hub is chosen yet', async () => {
    initMobileConnection.mockResolvedValue({ isMobile: true, hubBaseUrl: null });
    expect(await clientLoader()).toBeNull();
  });

  it('bounces off /connect once a Hub is already chosen (avoids stranding the picker)', async () => {
    initMobileConnection.mockResolvedValue({ isMobile: true, hubBaseUrl: 'https://hub-x.ci.computer' });
    const res = (await clientLoader()) as Response;
    expect(res.status).toBe(302);
    expect(res.headers.get('Location')).toBe('/login');
  });

  it('redirects web/desktop away from the mobile-only connect screen', async () => {
    initMobileConnection.mockResolvedValue({ isMobile: false, hubBaseUrl: null });
    isMobileClient.mockReturnValue(false);
    const res = (await clientLoader()) as Response;
    expect(res.status).toBe(302);
    expect(res.headers.get('Location')).toBe('/');
  });

  it('keeps the connect screen on a phone UA even when Tauri is not detected yet', async () => {
    initMobileConnection.mockResolvedValue({ isMobile: false, hubBaseUrl: null });
    isMobileClient.mockReturnValue(true);
    expect(await clientLoader()).toBeNull();
  });
});

describe('ConnectPage', () => {
  it('shows the Hub mark, Log in, and Advanced — not email or a URL field', () => {
    const { container } = renderPage();
    expect(container.querySelector('img')).toHaveAttribute('src', '/hub-mark.svg');
    expect(screen.getByTestId('oidc-login-btn')).toHaveTextContent('Log in');
    expect(screen.getByTestId('advanced-link')).toBeInTheDocument();
    expect(screen.queryByPlaceholderText('you@example.com')).not.toBeInTheDocument();
    expect(screen.queryByPlaceholderText('Password')).not.toBeInTheDocument();
    expect(screen.queryByLabelText('Companion URL')).not.toBeInTheDocument();
  });

  it('Advanced opens the advanced screen', async () => {
    renderPage();
    await user.click(screen.getByTestId('advanced-link'));
    expect(navigate).toHaveBeenCalledWith('/connect/advanced');
  });

  it('resolves every i18n key (no raw MOBILE_CONNECT_* leaks through)', () => {
    const { container } = renderPage();
    expect(screen.getByText('Log in')).toBeInTheDocument();
    expect(container.textContent).not.toMatch(/MOBILE_CONNECT_/);
  });

  it('resumes a cold-start OIDC callback on mount and shows the Hub picker', async () => {
    resumePendingPortalSignIn.mockResolvedValue(SIGN_IN);
    listHubDevices.mockResolvedValue(devices);
    renderPage();

    expect(await screen.findByText('Apple Hub')).toBeInTheDocument();
    expect(listHubDevices).toHaveBeenCalledWith(CODE_AUTH, expect.any(String));
  });

  it('resumes a stored Portal sign-in after a reload and shows the Hub picker', async () => {
    sessionStorage.setItem('ci-hub.portalAuth', JSON.stringify({ token: 'sess', cookie: null, kind: 'session' }));
    listHubDevices.mockResolvedValue(devices);
    renderPage();

    expect(await screen.findByText('Apple Hub')).toBeInTheDocument();
    expect(listHubDevices).toHaveBeenCalledWith({ token: 'sess', cookie: null, kind: 'session' }, expect.any(String));
  });

  it('a cancelled Log in stays on Log in, even with an earlier Portal sign-in stored', async () => {
    sessionStorage.setItem('ci-hub.portalAuth', JSON.stringify({ token: 'old', cookie: null, kind: 'oauth' }));
    listHubDevices.mockResolvedValue(devices);
    renderPage();
    await user.click(await screen.findByRole('button', { name: /^back$/i }));
    listHubDevices.mockClear();
    signInToPortal.mockRejectedValue(new OidcCancelledError());

    await user.click(screen.getByTestId('oidc-login-btn'));
    // Coming back from the browser fires the resume effect.
    document.dispatchEvent(new Event('visibilitychange'));

    await vi.waitFor(() => expect(signInToPortal).toHaveBeenCalled());
    expect(screen.getByTestId('oidc-login-btn')).toBeInTheDocument();
    expect(listHubDevices).not.toHaveBeenCalled();
    expect(sessionStorage.getItem('ci-hub.portalAuth')).toBeNull();
  });

  it('Back from the Hub picker forgets the Portal sign-in', async () => {
    signInToPortal.mockResolvedValue(SIGN_IN);
    listHubDevices.mockResolvedValue(devices);
    renderPage();
    await user.click(screen.getByTestId('oidc-login-btn'));
    await screen.findByText('Apple Hub');
    expect(sessionStorage.getItem('ci-hub.portalAuth')).not.toBeNull();

    await user.click(screen.getByRole('button', { name: /^back$/i }));

    expect(screen.getByTestId('oidc-login-btn')).toBeInTheDocument();
    expect(sessionStorage.getItem('ci-hub.portalAuth')).toBeNull();
  });

  it('choosing a Hub forgets the Portal sign-in', async () => {
    signInToPortal.mockResolvedValue(SIGN_IN);
    listHubDevices.mockResolvedValue(devices);
    renderPage();
    await user.click(screen.getByTestId('oidc-login-btn'));
    await user.click(await screen.findByTestId('hub-row-reg-1'));

    await vi.waitFor(() => expect(navigate).toHaveBeenCalledWith('/login', expect.objectContaining({ replace: true })));
    expect(sessionStorage.getItem('ci-hub.portalAuth')).toBeNull();
  });

  it('OIDC sign-in remembers the Portal email from the id_token', async () => {
    const payload = btoa(JSON.stringify({ email: 'user@example.com' }))
      .replace(/\+/g, '-')
      .replace(/\//g, '_')
      .replace(/=+$/, '');
    signInToPortal.mockResolvedValue(SIGN_IN);
    exchangePortalSignIn.mockResolvedValue(tokens(`hdr.${payload}.sig`));
    listHubDevices.mockResolvedValue(devices);
    renderPage();

    await user.click(screen.getByTestId('oidc-login-btn'));
    await user.click(await screen.findByTestId('hub-row-reg-1'));

    await vi.waitFor(() => expect(localStorage.getItem('ci-hub.portalAccountEmail')).toBe('user@example.com'));
  });

  it('OIDC sign-in success loads the Hub picker', async () => {
    signInToPortal.mockResolvedValue(SIGN_IN);
    listHubDevices.mockResolvedValue(devices);
    renderPage();

    await user.click(screen.getByTestId('oidc-login-btn'));

    expect(await screen.findByText('Apple Hub')).toBeInTheDocument();
    expect(listHubDevices).toHaveBeenCalledWith(CODE_AUTH, expect.any(String));
  });

  it('connecting to a reachable Hub applies the connection then hands off to /login', async () => {
    signInToPortal.mockResolvedValue(SIGN_IN);
    listHubDevices.mockResolvedValue(devices);
    renderPage();
    await user.click(screen.getByTestId('oidc-login-btn'));
    const row = await screen.findByTestId('hub-row-reg-1');
    await vi.waitFor(() => expect(row).toHaveTextContent('online'));
    const listingProbes = probeHub.mock.calls.length;
    await user.click(row);

    expect(setHubConnection).toHaveBeenCalledWith('https://hub-apple.ci.computer');
    expect(navigate).toHaveBeenCalledWith('/login', expect.objectContaining({ replace: true }));
    // Asked again on the pick, and saved only after that answer.
    expect(probeHub.mock.calls.length).toBe(listingProbes + 1);
    expect(probeHub.mock.calls.at(-1)).toEqual(['https://hub-apple.ci.computer']);
    expect(probeHub.mock.invocationCallOrder.at(-1)).toBeLessThan(setHubConnection.mock.invocationCallOrder[0] ?? 0);
  });

  it('calls a Hub online only once it has answered', async () => {
    let answer: (answers: boolean) => void = () => undefined;
    probeHub.mockImplementation(
      () =>
        new Promise<boolean>((resolve) => {
          answer = resolve;
        }),
    );
    signInToPortal.mockResolvedValue(SIGN_IN);
    listHubDevices.mockResolvedValue(devices);
    renderPage();
    await user.click(screen.getByTestId('oidc-login-btn'));

    const row = await screen.findByTestId('hub-row-reg-1');
    expect(row).toHaveTextContent('checking');
    expect(row).not.toHaveTextContent(/active|online/);
    // A Hub with no address is never asked.
    expect(screen.getByTestId('hub-row-reg-2')).toHaveTextContent('unreachable');
    expect(probeHub).toHaveBeenCalledTimes(1);

    answer(true);
    await vi.waitFor(() => expect(row).toHaveTextContent('online'));
  });

  it('says a Hub is not answering when it does not, and still lets the person try it', async () => {
    probeHub.mockResolvedValue(false);
    signInToPortal.mockResolvedValue(SIGN_IN);
    listHubDevices.mockResolvedValue(devices);
    renderPage();
    await user.click(screen.getByTestId('oidc-login-btn'));

    const row = await screen.findByTestId('hub-row-reg-1');
    await vi.waitFor(() => expect(row).toHaveTextContent('not answering'));
    expect(row).toBeEnabled();
  });

  it('saves nothing, spends nothing and says why when the Hub does not answer', async () => {
    probeHub.mockResolvedValue(false);
    signInToPortal.mockResolvedValue(SIGN_IN);
    listHubDevices.mockResolvedValue(devices);
    renderPage();
    await user.click(screen.getByTestId('oidc-login-btn'));
    await user.click(await screen.findByTestId('hub-row-reg-1'));

    expect(await screen.findByTestId('connect-hub-error')).toHaveTextContent('Apple Hub is not answering');
    expect(toastError).toHaveBeenCalledWith(expect.stringContaining('Apple Hub is not answering'));
    expect(setHubConnection).not.toHaveBeenCalled();
    expect(exchangePortalSignIn).not.toHaveBeenCalled();
    expect(navigate).not.toHaveBeenCalled();
    // The sign-in stays, so the person can try this Hub again or pick another.
    expect(sessionStorage.getItem('ci-hub.portalAuth')).not.toBeNull();
    expect(screen.getByTestId('hub-row-reg-1')).toBeEnabled();
  });

  it('connects on the next try once the Hub answers', async () => {
    let up = false;
    probeHub.mockImplementation(async () => up);
    signInToPortal.mockResolvedValue(SIGN_IN);
    listHubDevices.mockResolvedValue(devices);
    renderPage();
    await user.click(screen.getByTestId('oidc-login-btn'));
    await user.click(await screen.findByTestId('hub-row-reg-1'));
    await screen.findByTestId('connect-hub-error');

    up = true;
    await user.click(screen.getByTestId('hub-row-reg-1'));

    await vi.waitFor(() => expect(setHubConnection).toHaveBeenCalledWith('https://hub-apple.ci.computer'));
    expect(screen.queryByTestId('connect-hub-error')).not.toBeInTheDocument();
  });

  describe('a Hub listed with a LAN address', () => {
    const LAN = 'http://192.168.1.50:5002';
    const TUNNEL = 'https://hub-apple.ci.computer';
    const live = () => new Response('{"status":"ok"}', { status: 200 });
    /** What anything else holding that private address can say: a router's or a captive portal's page, with a 200. */
    const someWebPage = () => new Response('<!doctype html><title>Sign in to this network</title>', { status: 200 });

    /** Both probes really ask, over a network where each address answers as `answer` says. */
    async function onNetwork(answer: (url: string) => Response) {
      const real = await vi.importActual<typeof import('../portal-client')>('../portal-client');
      probeHub.mockImplementation((address) => real.probeHub(address as string));
      nativeNetwork.mockImplementation(async (url) => answer(url));
      setActiveFetch(async (input) => answer(String(input)));
      signInToPortal.mockResolvedValue(SIGN_IN);
      listHubDevices.mockResolvedValue([{ ...(devices[0] as HubDevice), lanIp: '192.168.1.50' }]);
      renderPage();
      await user.click(screen.getByTestId('oidc-login-btn'));
      return screen.findByTestId('hub-row-reg-1');
    }
    afterEach(resetActiveFetch);

    it('is reached over its tunnel when something else answers at the LAN address', async () => {
      const row = await onNetwork((url) => (url.startsWith(LAN) ? someWebPage() : live()));
      await vi.waitFor(() => expect(row).toHaveTextContent('online'));

      await user.click(row);

      await vi.waitFor(() => expect(setHubConnection).toHaveBeenCalledWith(TUNNEL));
      expect(setHubConnection).toHaveBeenCalledTimes(1);
      expect(screen.queryByTestId('connect-hub-error')).not.toBeInTheDocument();
    });

    it('is reached over the LAN when the Hub itself answers there', async () => {
      const row = await onNetwork(() => live());
      await vi.waitFor(() => expect(row).toHaveTextContent('online'));

      await user.click(row);

      await vi.waitFor(() => expect(setHubConnection).toHaveBeenCalledWith(LAN));
    });

    it('is not saved when neither address is the Hub', async () => {
      const row = await onNetwork((url) => (url.startsWith(LAN) ? someWebPage() : new Response('Bad gateway', { status: 502 })));
      await vi.waitFor(() => expect(row).toHaveTextContent('not answering'));

      await user.click(row);

      expect(await screen.findByTestId('connect-hub-error')).toHaveTextContent('Apple Hub is not answering');
      expect(setHubConnection).not.toHaveBeenCalled();
    });
  });

  it('spends the cloud-connect id_token on the chosen Hub instead of asking for a second login', async () => {
    signInToPortal.mockResolvedValue(SIGN_IN);
    exchangePortalSignIn.mockResolvedValue(tokens('id.tok'));
    establishHubSessionFromPortal.mockResolvedValue({ sessionId: 'sid-1', redirectPath: '/home' });
    const assign = vi.fn();
    const originalLocation = window.location;
    Object.defineProperty(window, 'location', { value: { ...originalLocation, assign }, writable: true, configurable: true });
    listHubDevices.mockResolvedValue(devices);
    renderPage();
    await user.click(screen.getByTestId('oidc-login-btn'));
    await user.click(await screen.findByTestId('hub-row-reg-1'));

    // The code is spent for this Hub only, so the id_token Portal mints is addressed to it.
    expect(exchangePortalSignIn).toHaveBeenCalledTimes(1);
    expect(exchangePortalSignIn).toHaveBeenCalledWith(expect.objectContaining({ code: 'code-1', verifier: 'verifier-1' }), 'urn:ci:device:dev-apple');
    expect(establishHubSessionFromPortal).toHaveBeenCalledWith('https://hub-apple.ci.computer', 'id.tok');
    expect(assign).toHaveBeenCalledWith('/home');
    expect(navigate).not.toHaveBeenCalled();
    Object.defineProperty(window, 'location', { value: originalLocation, writable: true, configurable: true });
  });

  it.each<[string, HubDevice[], () => void, string]>([
    [
      'Portal lists the Hub with no address',
      [{ ...(devices[0] as HubDevice), resource: null }],
      () => undefined,
      'MOBILE_CONNECT_HUB_SIGNIN_NOT_ADDRESSED',
    ],
    [
      'the code can no longer be spent (it expired at the picker)',
      devices,
      () => {
        exchangePortalSignIn.mockRejectedValue(new Error('invalid_grant'));
      },
      'MOBILE_CONNECT_HUB_SIGNIN_EXPIRED',
    ],
    [
      'Portal refuses the exchange',
      devices,
      () => {
        exchangePortalSignIn.mockRejectedValue(new Error('access_denied'));
      },
      'MOBILE_CONNECT_HUB_SIGNIN_NOT_ISSUED',
    ],
    [
      'Portal returns no id_token',
      devices,
      () => {
        exchangePortalSignIn.mockResolvedValue(tokens(null));
      },
      'MOBILE_CONNECT_HUB_SIGNIN_NO_TOKEN',
    ],
  ])("falls back to the Hub's own sign-in when %s, spends no id_token and says why", async (_label, listed, arrange, messageKey) => {
    arrange();
    signInToPortal.mockResolvedValue(SIGN_IN);
    listHubDevices.mockResolvedValue(listed);
    renderPage();
    await user.click(screen.getByTestId('oidc-login-btn'));
    await user.click(await screen.findByTestId('hub-row-reg-1'));

    await vi.waitFor(() =>
      expect(navigate).toHaveBeenCalledWith('/login', { replace: true, state: { hubSignInFailure: expect.objectContaining({ messageKey }) } }),
    );
    expect(establishHubSessionFromPortal).not.toHaveBeenCalled();
  });

  it("hands the Hub's refusal to its sign-in page", async () => {
    signInToPortal.mockResolvedValue(SIGN_IN);
    exchangePortalSignIn.mockResolvedValue(tokens('id.tok'));
    establishHubSessionFromPortal.mockResolvedValue({ failure: { messageKey: 'AUTH_ERROR_NOT_ORG_MEMBER' } });
    listHubDevices.mockResolvedValue(devices);
    renderPage();
    await user.click(screen.getByTestId('oidc-login-btn'));
    await user.click(await screen.findByTestId('hub-row-reg-1'));

    await vi.waitFor(() =>
      expect(navigate).toHaveBeenCalledWith('/login', { replace: true, state: { hubSignInFailure: { messageKey: 'AUTH_ERROR_NOT_ORG_MEMBER' } } }),
    );
    // It answered, so it was saved: the person signs in on it.
    expect(setHubConnection).toHaveBeenCalledWith('https://hub-apple.ci.computer');
  });

  it('OIDC failure (not a cancel) surfaces an error toast', async () => {
    signInToPortal.mockRejectedValue(new Error('Token exchange failed (400)'));
    renderPage();

    await user.click(screen.getByTestId('oidc-login-btn'));

    await vi.waitFor(() => expect(toastError).toHaveBeenCalledWith('Token exchange failed (400)'));
    expect(await screen.findByTestId('oidc-login-btn')).toBeInTheDocument();
    expect(screen.queryByTestId('hub-row-reg-1')).not.toBeInTheDocument();
  });

  it('OIDC flow shows a cancel affordance and aborts cleanly', async () => {
    signInToPortal.mockImplementation(
      (_url: string, opts: { signal: AbortSignal }) =>
        new Promise((_resolve, reject) => {
          opts.signal.addEventListener('abort', () => reject(new OidcCancelledError()));
        }),
    );
    renderPage();

    await user.click(screen.getByTestId('oidc-login-btn'));
    const cancel = await screen.findByTestId('cancel-oidc-btn');
    expect(cancel).toBeInTheDocument();
    expect(screen.queryByTestId('advanced-link')).not.toBeInTheDocument();

    await user.click(cancel);

    expect(await screen.findByTestId('oidc-login-btn')).toBeInTheDocument();
    expect(screen.queryByTestId('cancel-oidc-btn')).not.toBeInTheDocument();
    expect(toastError).not.toHaveBeenCalled();
  });
});
