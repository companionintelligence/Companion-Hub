import { act } from '@testing-library/react';
import { render, screen, userEvent } from '@/tests/test-utils';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import LoginPage from './login-page';

const {
  mockUseUserContext,
  mockUseMutation,
  mockNavigate,
  mockSearchParams,
  mockLocation,
  mockLoginForm,
  mockClientGetConfig,
  mockToastError,
  mockToastSuccess,
  mockIsMobile,
  mockHubUrl,
  mockResolveHint,
  mockIsTauriDesktopApp,
  mockDidChallenge,
  mockDidVerify,
} = vi.hoisted(() => ({
  mockUseUserContext: vi.fn(),
  mockUseMutation: vi.fn(),
  mockNavigate: vi.fn(),
  mockSearchParams: vi.fn(),
  mockLocation: vi.fn(() => ({ state: null as unknown })),
  mockLoginForm: vi.fn(({ loginType }: { loginType: string }) => <div data-testid="login-type">{loginType}</div>),
  mockClientGetConfig: vi.fn(),
  mockToastError: vi.fn(),
  mockToastSuccess: vi.fn(),
  mockIsMobile: vi.fn(() => false),
  mockHubUrl: vi.fn((): string | null => null),
  mockResolveHint: vi.fn(
    async (): Promise<{ email: string | null; portalBaseUrl: string | null; source: string | null; portalReachable: boolean }> => ({
      email: null,
      portalBaseUrl: null,
      source: null,
      portalReachable: true,
    }),
  ),
  mockIsTauriDesktopApp: vi.fn(() => false),
  mockDidChallenge: vi.fn(),
  mockDidVerify: vi.fn(),
}));

vi.mock('@/lib/hub-runtime-mode', () => ({
  isTauriDesktopApp: () => mockIsTauriDesktopApp(),
}));

vi.mock('@/lib/mobile-connection', () => ({
  isMobileClient: () => mockIsMobile(),
  usesCloudConnect: () => mockIsMobile(),
  getHubBaseUrlSync: () => mockHubUrl(),
  clearHubConnection: vi.fn(async () => {}),
}));

vi.mock('@/lib/portal-session-hint', () => ({
  resolvePortalSessionHint: () => mockResolveHint(),
  forgetPortalAccountEmail: vi.fn(),
}));

vi.mock('@/api-client', () => ({
  userContext: vi.fn(),
  didChallenge: (options: unknown) => mockDidChallenge(options),
  didVerify: (options: unknown) => mockDidVerify(options),
}));

vi.mock('@/api-client/@tanstack/react-query.gen', () => ({
  loginMutation: vi.fn(() => ({})),
  verifyTotpMutation: vi.fn(() => ({})),
}));

vi.mock('@/api-client/client.gen', () => ({
  client: {
    getConfig: () => mockClientGetConfig(),
  },
}));

vi.mock('@/lib/api-fetch', () => ({
  apiFetch: vi.fn(),
  markHubSessionIssuedAt: vi.fn(),
  setTauriSessionId: vi.fn(),
}));

vi.mock('@/lib/safe-redirect', () => ({
  followSafeRedirect: vi.fn(() => false),
}));

vi.mock('@/lib/deep-link-auth', () => ({
  takePendingDesktopPortalAuth: vi.fn(async () => null),
}));

vi.mock('@tauri-apps/api/event', () => ({
  listen: vi.fn(async () => vi.fn()),
}));

vi.mock('@/context/user-context', () => ({
  useUserContext: () => mockUseUserContext(),
}));

vi.mock('@tanstack/react-query', () => ({
  useMutation: (options?: unknown) => mockUseMutation(options),
}));

vi.mock('sonner', () => ({
  toast: {
    error: mockToastError,
    success: mockToastSuccess,
  },
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    // Values follow the key, so a test sees what a message was given. A key given none reads as itself.
    t: (key: string, vars?: Record<string, unknown>) => (vars && Object.keys(vars).length ? `${key} ${JSON.stringify(vars)}` : key),
  }),
}));

vi.mock('react-router', async () => {
  const actual = await vi.importActual<typeof import('react-router')>('react-router');
  return {
    ...actual,
    Navigate: ({ to }: { to: string }) => <div data-testid="navigate">{to}</div>,
    useNavigate: () => mockNavigate,
    useSearchParams: () => mockSearchParams(),
    useLocation: () => mockLocation(),
  };
});

// Reads the registration status with react-query, which this file mocks down to `useMutation`. Its own test covers it.
vi.mock('../components/portal-rejected-sign-in-notice', () => ({
  PortalRejectedSignInNotice: () => <div data-testid="login-portal-rejected-slot" />,
}));

vi.mock('../components/login-form', () => ({
  LoginForm: (props: { loginType: string }) => mockLoginForm(props),
}));

vi.mock('../components/totp-form/totp-form', () => ({
  TotpForm: ({ onBack }: { onBack?: () => void }) => (
    <div data-testid="totp-form">
      <button type="button" onClick={onBack}>
        COMMON_BACK
      </button>
    </div>
  ),
}));

describe('LoginPage', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockIsTauriDesktopApp.mockReturnValue(false);
    mockClientGetConfig.mockReturnValue({ baseUrl: 'http://localhost:5002' });
    mockUseUserContext.mockReturnValue({
      isLoggedIn: false,
      isConfigured: true,
      refreshUserContext: vi.fn(),
      setUserContext: vi.fn(),
    });
    mockUseMutation.mockReturnValue({
      mutate: vi.fn(),
      isPending: false,
    });
    mockSearchParams.mockReturnValue([new URLSearchParams(), vi.fn()]);
    mockLocation.mockReturnValue({ state: null });
    mockIsMobile.mockReturnValue(false);
    mockHubUrl.mockReturnValue(null);
    mockResolveHint.mockResolvedValue({ email: null, portalBaseUrl: null, source: null, portalReachable: true });
  });

  it('has room for the note on a Hub whose pairing Portal refuses, above the form', () => {
    render(<LoginPage />);

    const slot = screen.getByTestId('login-portal-rejected-slot');
    expect(slot.compareDocumentPosition(screen.getByTestId('login-type')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('defaults the login heading to the local admin account copy', () => {
    render(<LoginPage />);

    expect(screen.getByTestId('login-type')).toHaveTextContent('AUTH_LOGIN_LOCAL_ADMIN_ACCOUNT');
  });

  it('surfaces the reason the client signed itself out, then strips it from the URL', () => {
    // A password or username change revokes every session, so its confirmation cannot be
    // shown where it was triggered — the page reloads into a signed-out state. It rides
    // the URL to here instead.
    const setSearchParams = vi.fn();
    mockSearchParams.mockReturnValue([new URLSearchParams('signed_out=password_changed'), setSearchParams]);

    render(<LoginPage />);

    expect(mockToastSuccess).toHaveBeenCalledWith('SETTINGS_SECURITY_PASSWORD_CHANGE_SUCCESS');
    const strip = setSearchParams.mock.calls[0]?.[0] as (prev: URLSearchParams) => URLSearchParams;
    expect(strip(new URLSearchParams('signed_out=password_changed')).has('signed_out')).toBe(false);
  });

  // The command stays out of the translations, so no translation can change what a person types. Every way
  // this page shows the refusal hands it in.
  describe('a Hub whose pairing CI Portal no longer accepts', () => {
    const REFUSAL_WITH_COMMAND = 'AUTH_ERROR_PORTAL_REJECTED_HUB {"command":"cihub register --code <code>"}';
    /** The options the page handed to `useMutation` for the email and password sign-in on its latest render. */
    const loginOptions = () =>
      mockUseMutation.mock.calls.at(-2)?.[0] as { onError?: (error: { message: string; intlParams?: Record<string, string> }) => void };

    it('names the command in the CI Account button refusal', () => {
      mockSearchParams.mockReturnValue([new URLSearchParams('portal_error=portal_rejected'), vi.fn()]);

      render(<LoginPage />);

      expect(mockToastError).toHaveBeenCalledWith(REFUSAL_WITH_COMMAND);
    });

    it('names the command in the email and password refusal', () => {
      render(<LoginPage />);

      act(() => {
        loginOptions().onError?.({ message: 'AUTH_ERROR_PORTAL_REJECTED_HUB' });
      });

      expect(mockToastError).toHaveBeenCalledWith(REFUSAL_WITH_COMMAND);
    });

    it("names the command when the phone's cloud sign-in was refused for it", () => {
      mockLocation.mockReturnValue({ state: { hubSignInFailure: { messageKey: 'AUTH_ERROR_PORTAL_REJECTED_HUB' } } });

      render(<LoginPage />);

      expect(screen.getByTestId('login-hub-signin-failure')).toHaveTextContent(REFUSAL_WITH_COMMAND);
    });

    it('gives any other refusal only the values the Hub sent with it', () => {
      render(<LoginPage />);

      act(() => {
        loginOptions().onError?.({ message: 'AUTH_ERROR_ORG_CHECK_UNAVAILABLE' });
        loginOptions().onError?.({ message: 'SOME_ERROR', intlParams: { seconds: '30' } });
      });

      expect(mockToastError).toHaveBeenCalledWith('AUTH_ERROR_ORG_CHECK_UNAVAILABLE');
      expect(mockToastError).toHaveBeenCalledWith('SOME_ERROR {"seconds":"30"}');
    });
  });

  it("says why the phone's cloud sign-in did not carry over to this Hub", () => {
    mockLocation.mockReturnValue({ state: { hubSignInFailure: { messageKey: 'AUTH_ERROR_NOT_ORG_MEMBER' } } });

    render(<LoginPage />);

    expect(screen.getByTestId('login-hub-signin-failure')).toHaveTextContent('AUTH_ERROR_NOT_ORG_MEMBER');
  });

  it('says nothing about the phone sign-in on a plain visit', () => {
    render(<LoginPage />);

    expect(screen.queryByTestId('login-hub-signin-failure')).not.toBeInTheDocument();
  });

  it('says nothing for an unrecognised sign-out reason', () => {
    mockSearchParams.mockReturnValue([new URLSearchParams('signed_out=nonsense'), vi.fn()]);

    render(<LoginPage />);

    expect(mockToastSuccess).not.toHaveBeenCalled();
  });

  describe('two-factor step', () => {
    type MutationOptions = { onSuccess?: (data: unknown) => void; onError?: (error: { message: string; intlParams?: object }) => void };

    /** The options the page handed to `useMutation` on its latest render: sign-in first, then the code check. */
    function mutationOptions() {
      const calls = mockUseMutation.mock.calls.map(([options]) => options as MutationOptions);
      return { login: calls[calls.length - 2] as MutationOptions, verifyTotp: calls[calls.length - 1] as MutationOptions };
    }

    function reachCodeForm() {
      mockUseMutation.mockImplementation(() => ({ mutate: vi.fn(), isPending: false }));
      render(<LoginPage />);
      act(() => {
        void mutationOptions().login.onSuccess?.({ success: true, totpSessionId: 'pending-1' });
      });
      expect(screen.getByTestId('totp-form')).toBeInTheDocument();
    }

    it('shows the code form after a password that needs a second factor', () => {
      reachCodeForm();
    });

    it.each(['AUTH_ERROR_TOTP_SESSION_NOT_FOUND', 'AUTH_ERROR_TOTP_TOO_MANY_ATTEMPTS'])(
      'goes back to the password form when the server says %s, because the pending sign-in is over',
      (code) => {
        reachCodeForm();

        act(() => {
          mutationOptions().verifyTotp.onError?.({ message: code });
        });

        expect(screen.queryByTestId('totp-form')).not.toBeInTheDocument();
        expect(screen.getByTestId('login-type')).toBeInTheDocument();
        expect(mockToastError).toHaveBeenCalledWith(code);
      },
    );

    it('returns to the password form when the person leaves the code step', async () => {
      reachCodeForm();

      await userEvent.click(screen.getByRole('button', { name: 'COMMON_BACK' }));

      expect(screen.queryByTestId('totp-form')).not.toBeInTheDocument();
      expect(screen.getByTestId('login-type')).toBeInTheDocument();
    });

    it('stays on the code form after a wrong code, so the user can try again', () => {
      reachCodeForm();

      act(() => {
        mutationOptions().verifyTotp.onError?.({ message: 'AUTH_ERROR_TOTP_INVALID_CODE' });
      });

      expect(screen.getByTestId('totp-form')).toBeInTheDocument();
    });
  });

  it('uses the local backend desktop callback flow in Tauri', () => {
    mockIsTauriDesktopApp.mockReturnValue(true);
    mockClientGetConfig.mockReturnValue({ baseUrl: 'http://localhost:5002' });

    render(<LoginPage />);

    expect(mockLoginForm).toHaveBeenCalledWith(
      expect.objectContaining({
        portalSsoHref: 'http://localhost:5002/api/auth/portal/start?desktop=1&desktop_channel=dev',
        openPortalSsoExternally: true,
      }),
    );
  });

  it('starts Companion Account SSO on the Vite origin during local:desktop, not a leftover :5002 Hub', () => {
    mockIsTauriDesktopApp.mockReturnValue(true);
    mockClientGetConfig.mockReturnValue({ baseUrl: 'http://localhost:5002' });
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: { ...window.location, origin: 'http://localhost:5005', port: '5005' },
    });

    render(<LoginPage />);

    expect(mockLoginForm).toHaveBeenCalledWith(
      expect.objectContaining({
        portalSsoHref: 'http://localhost:5005/api/auth/portal/start?desktop=1&desktop_channel=dev',
        openPortalSsoExternally: true,
      }),
    );
  });

  it('keeps browser Hub login on the page origin without a cihub:// handoff', () => {
    render(<LoginPage />);

    expect(mockLoginForm).toHaveBeenCalledWith(
      expect.objectContaining({
        portalSsoHref: `${window.location.origin}/api/auth/portal/start`,
        openPortalSsoExternally: false,
      }),
    );
  });

  it('points Portal SSO at the chosen remote Hub on iOS/Android (not localhost:5002)', () => {
    Object.defineProperty(window, '__TAURI_INTERNALS__', {
      value: {},
      configurable: true,
    });
    mockIsMobile.mockReturnValue(true);
    mockHubUrl.mockReturnValue('https://hub-core3-bc.companionintelligence.com');

    render(<LoginPage />);

    expect(mockLoginForm).toHaveBeenCalledWith(
      expect.objectContaining({
        portalSsoHref: 'https://hub-core3-bc.companionintelligence.com/api/auth/portal/start?desktop=1',
        openPortalSsoExternally: true,
      }),
    );
    expect(screen.getByTestId('login-switch-hub-btn')).toBeInTheDocument();

    delete (window as Window & { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__;
  });

  it('labels Companion Account with the Portal user, not the Hub operator', async () => {
    mockIsMobile.mockReturnValue(true);
    mockHubUrl.mockReturnValue('https://hub-core3-bc.companionintelligence.com');
    mockResolveHint.mockResolvedValue({
      email: 'user@example.com',
      portalBaseUrl: 'https://hub.ci.computer',
      source: 'remembered',
      portalReachable: true,
    });

    render(<LoginPage />);

    await vi.waitFor(() => {
      expect(mockLoginForm).toHaveBeenCalledWith(
        expect.objectContaining({
          portalAccountEmail: 'user@example.com',
        }),
      );
    });
  });

  it('hides the did:key sign-in option when didAuthEnabled is false or absent', () => {
    render(<LoginPage />);

    expect(screen.queryByTestId('did-sign-in-panel')).not.toBeInTheDocument();
  });

  it('renders did:key sign-in when didAuthEnabled is true and completes SIOPv2 sign-in', async () => {
    const refreshUserContext = vi.fn();
    const setUserContext = vi.fn();
    mockUseUserContext.mockReturnValue({
      isLoggedIn: false,
      isConfigured: true,
      didAuthEnabled: true,
      refreshUserContext,
      setUserContext,
    });
    mockDidChallenge.mockResolvedValue({
      data: {
        challengeId: '11111111-1111-1111-1111-111111111111',
        nonce: 'nonce-abc',
        audience: 'urn:ci-hub:test',
        purpose: 'sign-in',
        expiresAt: Date.now() + 60_000,
      },
    });
    mockDidVerify.mockResolvedValue({
      data: { success: true },
    });

    render(<LoginPage />);

    await userEvent.click(screen.getByTestId('did-sign-in-toggle'));
    await userEvent.click(screen.getByTestId('did-sign-in-challenge-btn'));

    expect(mockDidChallenge).toHaveBeenCalledWith({ body: { purpose: 'sign-in' } });
    await userEvent.type(await screen.findByTestId('did-sign-in-idtoken-input'), 'eyJhbGciOiJFZERTQSJ9.e30.c2ln');
    await userEvent.click(screen.getByTestId('did-sign-in-submit-btn'));

    expect(mockDidVerify).toHaveBeenCalledWith({
      body: {
        challengeId: '11111111-1111-1111-1111-111111111111',
        idToken: 'eyJhbGciOiJFZERTQSJ9.e30.c2ln',
      },
    });
    expect(setUserContext).toHaveBeenCalledWith({ isLoggedIn: true });
    expect(mockNavigate).toHaveBeenCalledWith('/home');
  });
});
