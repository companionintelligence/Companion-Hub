/**
 * End-to-end mobile LOGIN JOURNEY tests.
 *
 * Unlike the unit tests (connect-page / portal-client / oidc / mobile-connection),
 * these drive the *routed* flow with react-router's `createRoutesStub`: the real
 * `ConnectPage` + its `clientLoader` + real `useNavigate` navigation across the
 * `/connect` → `/login` handoff. Only the external boundaries are mocked — the
 * Portal HTTP client, the OIDC browser round-trip, and the mobile-connection
 * store — so no real credentials or network are involved and the whole thing
 * runs in the normal CI test job.
 *
 * The mobile-connection mock is *stateful* (a chosen Hub URL + a native-fetch
 * flag) so the journeys assert real state-driven routing and prove the exact
 * regression that broke live login: after picking a Hub, the native fetch must
 * be active before the `/login` handoff.
 */
import { render, screen, userEvent as user } from '@/tests/test-utils';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createRoutesStub, useLocation } from 'react-router';
import ConnectPage, { clientLoader as connectLoader } from './pages/connect-page';
import ConnectAdvancedPage, { clientLoader as advancedLoader } from './pages/connect-advanced-page';
import { type HubDevice, readHubSignInFailure } from './portal-client';

// ── Stateful mobile-connection boundary ────────────────────────────────────
const conn = vi.hoisted(() => ({ mobile: true, hubUrl: null as string | null, nativeFetchActive: false }));
const mc = vi.hoisted(() => ({
  setHub: vi.fn(async (url: string) => {
    conn.hubUrl = url;
    conn.nativeFetchActive = true; // setHubConnection must ensure native fetch (the fixed bug)
  }),
  clearHub: vi.fn(async () => {
    conn.hubUrl = null;
  }),
  init: vi.fn(async () => ({ isMobile: conn.mobile, hubBaseUrl: conn.hubUrl })),
}));
vi.mock('@tauri-apps/api/event', () => ({
  listen: vi.fn(async () => () => {}),
}));
vi.mock('@/lib/mobile-connection', () => ({
  isTauriMobileSync: () => conn.mobile,
  isMobileClient: () => conn.mobile,
  usesCloudConnect: () => conn.mobile,
  getHubBaseUrlSync: () => conn.hubUrl,
  setHubConnection: (url: string) => mc.setHub(url),
  clearHubConnection: () => mc.clearHub(),
  initMobileConnection: () => mc.init(),
}));

// ── Portal + OIDC boundaries ───────────────────────────────────────────────
const listHubDevices = vi.fn();
const probeHub = vi.fn<(...args: unknown[]) => Promise<boolean>>(async () => true);
vi.mock('./portal-client', async (orig) => ({
  ...(await orig<typeof import('./portal-client')>()),
  listHubDevices: (...a: unknown[]) => listHubDevices(...a),
  probeHub: (...a: unknown[]) => probeHub(...a),
}));

// Sign-in stops at the unspent code; the picker lists Hubs with it (CODE_AUTH).
const SIGN_IN = { portal: 'https://hub.ci.computer', code: 'code-1', verifier: 'verifier-1' };
const CODE_AUTH = { token: null, cookie: null, kind: 'code', signInCode: { code: 'code-1', verifier: 'verifier-1' } };
const signInToPortal = vi.fn();
const resumePendingPortalSignIn = vi.fn<(...args: unknown[]) => Promise<null>>(async () => null);
vi.mock('./oidc', async (orig) => ({
  ...(await orig<typeof import('./oidc')>()),
  signInToPortal: (...a: unknown[]) => signInToPortal(...a),
  resumePendingPortalSignIn: (...a: unknown[]) => resumePendingPortalSignIn(...a),
}));

const { toastError } = vi.hoisted(() => ({ toastError: vi.fn() }));
vi.mock('sonner', () => ({ toast: { error: toastError, success: vi.fn() } }));

const DEVICES: HubDevice[] = [
  { id: 'reg-1', name: 'Apple Hub', status: 'active', hubUrl: 'https://hub-apple.ci.computer' },
  { id: 'reg-2', name: 'Pending Hub', status: 'pending', hubUrl: null },
];

// A tiny stand-in for the Hub's own /login screen the connect flow hands off to.
function HubLoginScreen() {
  const failure = readHubSignInFailure(useLocation().state);
  return (
    <div data-testid="hub-login-screen">
      Hub sign-in
      {failure ? <span data-testid="hub-login-reason">{failure.messageKey}</span> : null}
    </div>
  );
}
function HomeScreen() {
  return <div data-testid="home-screen">Home</div>;
}

function renderJourney(initial = '/connect') {
  const Stub = createRoutesStub([
    { path: '/connect', Component: ConnectPage, loader: connectLoader },
    { path: '/connect/advanced', Component: ConnectAdvancedPage, loader: advancedLoader },
    { path: '/login', Component: HubLoginScreen },
    { path: '/', Component: HomeScreen },
  ]);
  return render(<Stub initialEntries={[initial]} />);
}

beforeEach(() => {
  conn.mobile = true;
  conn.hubUrl = null;
  conn.nativeFetchActive = false;
  mc.setHub.mockClear();
  mc.clearHub.mockClear();
  mc.init.mockClear();
  listHubDevices.mockReset();
  probeHub.mockReset();
  probeHub.mockResolvedValue(true);
  signInToPortal.mockReset();
  resumePendingPortalSignIn.mockReset();
  resumePendingPortalSignIn.mockResolvedValue(null);
  toastError.mockClear();
  localStorage.clear();
  sessionStorage.clear();
});

describe('mobile login journey', () => {
  it('OIDC → Portal → pick Hub → hands off to /login with native fetch active', async () => {
    signInToPortal.mockResolvedValue(SIGN_IN);
    listHubDevices.mockResolvedValue(DEVICES);
    renderJourney();

    await user.click(await screen.findByTestId('oidc-login-btn'));

    // The OIDC access token is forwarded to the Portal device listing.
    expect(await screen.findByText('Apple Hub')).toBeInTheDocument();
    expect(listHubDevices).toHaveBeenCalledWith(CODE_AUTH, expect.any(String));

    await user.click(screen.getByTestId('hub-row-reg-1'));
    expect(await screen.findByTestId('hub-login-screen')).toBeInTheDocument();
    // The exact regression guard: the connection + native fetch are established
    // before the /login POST would fire.
    expect(mc.setHub).toHaveBeenCalledWith('https://hub-apple.ci.computer');
    expect(conn.hubUrl).toBe('https://hub-apple.ci.computer');
    expect(conn.nativeFetchActive).toBe(true);
    // This Hub was listed without a sign-in address, and its sign-in page is told so.
    expect(screen.getByTestId('hub-login-reason')).toHaveTextContent('MOBILE_CONNECT_HUB_SIGNIN_NOT_ADDRESSED');
  });

  it('a Hub that does not answer is not saved, and the person stays on the picker', async () => {
    probeHub.mockResolvedValue(false);
    signInToPortal.mockResolvedValue(SIGN_IN);
    listHubDevices.mockResolvedValue(DEVICES);
    renderJourney();

    await user.click(await screen.findByTestId('oidc-login-btn'));
    await user.click(await screen.findByTestId('hub-row-reg-1'));

    expect(await screen.findByTestId('connect-hub-error')).toBeInTheDocument();
    expect(mc.setHub).not.toHaveBeenCalled();
    expect(conn.hubUrl).toBeNull();
    expect(screen.queryByTestId('hub-login-screen')).not.toBeInTheDocument();
  });

  it('Advanced offers the Companion URL only, and returns to Log in', async () => {
    renderJourney();

    await user.click(await screen.findByTestId('advanced-link'));
    expect(await screen.findByLabelText('Companion URL')).toBeInTheDocument();
    expect(screen.queryByPlaceholderText('you@example.com')).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /^save url$/i }));
    expect(await screen.findByTestId('oidc-login-btn')).toBeInTheDocument();
  });

  it('an already-connected device is routed off /connect to the app (not stranded on the picker)', async () => {
    conn.hubUrl = 'https://hub-apple.ci.computer'; // returning user with a chosen Hub
    renderJourney('/connect');
    // clientLoader sees a chosen Hub → redirects to that Hub's /login.
    expect(await screen.findByTestId('hub-login-screen')).toBeInTheDocument();
    expect(screen.queryByTestId('oidc-login-btn')).not.toBeInTheDocument();
  });

  it('web/desktop never see the mobile-only connect screen', async () => {
    conn.mobile = false;
    renderJourney('/connect');
    expect(await screen.findByTestId('home-screen')).toBeInTheDocument();
  });

  it('a failed sign-in surfaces an error and keeps the user on the connect screen', async () => {
    signInToPortal.mockRejectedValue(new Error('Invalid credentials'));
    renderJourney();

    await user.click(await screen.findByTestId('oidc-login-btn'));

    await vi.waitFor(() => expect(toastError).toHaveBeenCalledWith('Invalid credentials'));
    expect(listHubDevices).not.toHaveBeenCalled();
    expect(screen.queryByTestId('hub-login-screen')).not.toBeInTheDocument();
    expect(screen.getByTestId('oidc-login-btn')).toBeInTheDocument();
    expect(mc.setHub).not.toHaveBeenCalled();
  });

  it('an unreachable Hub cannot be connected (row disabled, no handoff)', async () => {
    signInToPortal.mockResolvedValue(SIGN_IN);
    listHubDevices.mockResolvedValue(DEVICES);
    renderJourney();

    await user.click(await screen.findByTestId('oidc-login-btn'));

    const unreachable = await screen.findByTestId('hub-row-reg-2');
    expect(unreachable).toBeDisabled();
    await user.click(unreachable); // no-op
    expect(mc.setHub).not.toHaveBeenCalled();
    expect(screen.queryByTestId('hub-login-screen')).not.toBeInTheDocument();
  });
});
