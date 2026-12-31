import { act, createEvent, fireEvent, render, screen, userEvent, waitFor } from '@/tests/test-utils';
import type React from 'react';
import { MemoryRouter } from 'react-router';
import { describe, expect, it, vi } from 'vitest';
import { LoginForm } from './login-form';

const openAuthSession = vi.fn(async (_url?: string) => {});
vi.mock('@/lib/helpers/open-auth-browser', () => ({
  openAuthSession: (url: string) => openAuthSession(url),
  AuthSessionCancelledError: class AuthSessionCancelledError extends Error {
    constructor() {
      super('Sign-in cancelled');
      this.name = 'AuthSessionCancelledError';
    }
  },
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, fallbackOrOptions?: string | Record<string, unknown>) => (typeof fallbackOrOptions === 'string' ? fallbackOrOptions : key),
  }),
}));

vi.mock('react-tooltip', () => ({
  Tooltip: () => null,
}));

describe('LoginForm', () => {
  it('says in words that the email address is not valid, instead of the validator message', async () => {
    const onSubmit = vi.fn();
    render(
      <MemoryRouter>
        <LoginForm loading={false} loginType="your local admin account" onSubmit={onSubmit} />
      </MemoryRouter>,
    );

    // The browser accepts an address without a dot in its domain; the form's own check does not.
    await userEvent.type(screen.getByLabelText('AUTH_FORM_EMAIL'), 'admin@localhost');
    await userEvent.type(screen.getByLabelText('COMMON_PASSWORD'), 'secret');
    await userEvent.click(screen.getByRole('button', { name: 'COMMON_LOGIN' }));

    expect(await screen.findByText('SETTINGS_SECURITY_CHANGE_USERNAME_FORM_INVALID_USERNAME')).toBeInTheDocument();
    // Zod's own wording ("Invalid email address") is English only.
    expect(screen.queryByText(/invalid email/i)).not.toBeInTheDocument();
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it('toggles the password field visibility', async () => {
    render(
      <MemoryRouter>
        <LoginForm loading={false} loginType="your local admin account" onSubmit={vi.fn()} />
      </MemoryRouter>,
    );

    const passwordInput = screen.getByLabelText('COMMON_PASSWORD') as HTMLInputElement;
    expect(passwordInput.type).toBe('password');

    // The toggle carries the name of the field it controls, so forms with more than one
    // password field do not end up with several identically-named buttons.
    await userEvent.click(screen.getByRole('button', { name: 'APP_INSTALL_FORM_SHOW_PASSWORD: COMMON_PASSWORD' }));
    expect(passwordInput.type).toBe('text');

    await userEvent.click(screen.getByRole('button', { name: 'APP_INSTALL_FORM_HIDE_PASSWORD: COMMON_PASSWORD' }));
    expect(passwordInput.type).toBe('password');
  });

  it('renders the portal sign-in link with button styling', () => {
    render(
      <MemoryRouter>
        <LoginForm loading={false} loginType="your local admin account" onSubmit={vi.fn()} portalSsoHref="https://portal.example.com" />
      </MemoryRouter>,
    );

    expect(screen.getByRole('link', { name: 'AUTH_LOGIN_COMPANION_ACCOUNT_BUTTON' })).toHaveClass('h-10', 'w-full', 'font-medium');
    // This is the <a href> branch — browser-hub-sso, a plain browser already on
    // the Hub, which navigates in place — so the hint must be the in-app one and
    // not the "opens in your browser" line that belongs to the native shells.
    expect(screen.getByText('AUTH_LOGIN_COMPANION_ACCOUNT_HINT_IN_APP')).toBeInTheDocument();
    expect(screen.queryByText('AUTH_LOGIN_COMPANION_ACCOUNT_HINT')).not.toBeInTheDocument();
    expect(screen.queryByText('AUTH_LOGIN_COMPANION_ACCOUNT_NEEDS_INTERNET')).not.toBeInTheDocument();
  });

  it('explains that Companion Account SSO needs Portal when the Hub is offline', () => {
    render(
      <MemoryRouter>
        <LoginForm
          loading={false}
          loginType="your local admin account"
          onSubmit={vi.fn()}
          portalSsoHref="https://portal.example.com"
          portalReachable={false}
        />
      </MemoryRouter>,
    );

    expect(screen.getByText('AUTH_LOGIN_COMPANION_ACCOUNT_NEEDS_INTERNET')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'AUTH_LOGIN_COMPANION_ACCOUNT_BUTTON' })).toBeDisabled();
  });

  it('shows a personalized portal sign-in label when an account email is known', () => {
    render(
      <MemoryRouter>
        <LoginForm
          loading={false}
          loginType="your local admin account"
          onSubmit={vi.fn()}
          portalSsoHref="https://portal.example.com"
          portalAccountEmail="operator@example.com"
        />
      </MemoryRouter>,
    );

    expect(screen.getByRole('link', { name: 'AUTH_LOGIN_COMPANION_ACCOUNT_BUTTON_AS' })).toBeInTheDocument();
    expect(screen.getByLabelText('AUTH_FORM_EMAIL')).toHaveValue('operator@example.com');
  });

  it('offers an account switcher when a Portal email is known', async () => {
    const onSwitchAccount = vi.fn(async () => true);
    render(
      <MemoryRouter>
        <LoginForm
          loading={false}
          loginType="your local admin account"
          onSubmit={vi.fn()}
          portalSsoHref="https://portal.example.com"
          portalAccountEmail="hello@lifescope.io"
          onSwitchAccount={onSwitchAccount}
        />
      </MemoryRouter>,
    );

    await userEvent.click(screen.getByTestId('login-switch-account'));
    expect(onSwitchAccount).toHaveBeenCalled();
  });

  it('on the phone keeps the in-app sheet and drops the password form even when Portal looks down', async () => {
    openAuthSession.mockClear();
    render(
      <MemoryRouter>
        <LoginForm
          loading={false}
          loginType="your local admin account"
          onSubmit={vi.fn()}
          portalSsoHref="https://hub.example.com/api/auth/portal/start?desktop=1"
          openPortalSsoExternally
          portalReachable={false}
          portalAccountEmail="demo-1@lifescope.io"
          allowPasswordLogin={false}
        />
      </MemoryRouter>,
    );

    expect(screen.queryByLabelText('AUTH_FORM_EMAIL')).not.toBeInTheDocument();
    expect(screen.queryByText('AUTH_LOGIN_COMPANION_ACCOUNT_NEEDS_INTERNET')).not.toBeInTheDocument();
    expect(screen.getByText('AUTH_LOGIN_COMPANION_ACCOUNT_HINT_IN_APP')).toBeInTheDocument();
    const button = screen.getByRole('button', { name: 'AUTH_LOGIN_COMPANION_ACCOUNT_BUTTON_AS' });
    expect(button).toBeEnabled();
    await userEvent.click(button);
    // The start URL, plus the challenge that binds the code it ends with to this app (deep-link-app-binding).
    await waitFor(() =>
      expect(openAuthSession).toHaveBeenCalledWith(
        expect.stringMatching(/^https:\/\/hub\.example\.com\/api\/auth\/portal\/start\?desktop=1&app_challenge=[A-Za-z0-9_-]{43}$/),
      ),
    );
  });

  it('opens Companion Account SSO through openAuthSession so the native webview stays mounted', async () => {
    openAuthSession.mockClear();
    render(
      <MemoryRouter>
        <LoginForm
          loading={false}
          loginType="your local admin account"
          onSubmit={vi.fn()}
          portalSsoHref="http://localhost:5005/api/auth/portal/start?desktop=1"
          openPortalSsoExternally
        />
      </MemoryRouter>,
    );

    await userEvent.click(screen.getByRole('button', { name: 'AUTH_LOGIN_COMPANION_ACCOUNT_BUTTON' }));

    // The start URL, plus the challenge that binds the code it ends with to this app (deep-link-app-binding).
    await waitFor(() =>
      expect(openAuthSession).toHaveBeenCalledWith(
        expect.stringMatching(/^http:\/\/localhost:5005\/api\/auth\/portal\/start\?desktop=1&app_challenge=[A-Za-z0-9_-]{43}$/),
      ),
    );
    expect(screen.queryByRole('link', { name: 'AUTH_LOGIN_COMPANION_ACCOUNT_BUTTON' })).not.toBeInTheDocument();
  });
});

// The Hub, Portal and the Hub again all answer before the browser shows a new page. That took seconds
// with nothing on the page changing, which looked like a frozen button.
describe('LoginForm while a Portal sign-in runs', () => {
  const renderForm = (props: Partial<React.ComponentProps<typeof LoginForm>> = {}) =>
    render(
      <MemoryRouter>
        <LoginForm loading={false} loginType="admin" onSubmit={vi.fn()} portalSsoHref="https://hub.example.com/api/auth/portal/start" {...props} />
      </MemoryRouter>,
    );
  const link = () => screen.getByRole('link', { name: /^AUTH_LOGIN_COMPANION_ACCOUNT_BUTTON/ });
  const button = () => screen.getByRole('button', { name: /^AUTH_LOGIN_COMPANION_ACCOUNT_BUTTON/ });
  const spinner = () => screen.queryByTestId('portal-sign-in-spinner');

  it('shows it is working as soon as the browser link is followed, and keeps the link usable', () => {
    renderForm();
    expect(spinner()).not.toBeInTheDocument();
    expect(link()).not.toHaveAttribute('aria-busy');

    const click = createEvent.click(link());
    fireEvent(link(), click);

    expect(click.defaultPrevented).toBe(false);
    expect(spinner()).toBeInTheDocument();
    expect(link()).toHaveAttribute('aria-busy', 'true');
    expect(link()).toHaveAttribute('href', 'https://hub.example.com/api/auth/portal/start');
    expect(screen.getByRole('status')).toHaveTextContent('AUTH_LOGIN_COMPANION_ACCOUNT_SIGNING_IN');
  });

  it.each([{ ctrlKey: true }, { metaKey: true }, { shiftKey: true }])('stays as it was when the link opens elsewhere: %o', (modifier) => {
    renderForm();
    fireEvent.click(link(), modifier);
    expect(spinner()).not.toBeInTheDocument();
  });

  it('stops when Back restores the page as it was left', () => {
    renderForm();
    fireEvent.click(link());
    const restored = new Event('pageshow');
    Object.defineProperty(restored, 'persisted', { value: true });
    act(() => void window.dispatchEvent(restored));
    expect(spinner()).not.toBeInTheDocument();
  });

  it('shows it for "not this account" too', async () => {
    renderForm({ portalAccountEmail: 'someone@example.com', onSwitchAccount: async () => true });
    await userEvent.click(screen.getByTestId('login-switch-account'));
    expect(spinner()).toBeInTheDocument();
  });

  it('in an app, waits for the browser, can be pressed again, and stops only when the newest attempt ends', async () => {
    const finish: Array<() => void> = [];
    openAuthSession.mockImplementation(() => new Promise<void>((resolve) => finish.push(resolve)));
    renderForm({ openPortalSsoExternally: true });

    await userEvent.click(button());
    await waitFor(() => expect(finish).toHaveLength(1));
    expect(spinner()).toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent('AUTH_LOGIN_COMPANION_ACCOUNT_WAITING_FOR_BROWSER');
    expect(button()).toBeEnabled();

    await userEvent.click(button());
    await waitFor(() => expect(finish).toHaveLength(2));
    await act(async () => finish[0]?.());
    expect(spinner()).toBeInTheDocument();

    await act(async () => finish[1]?.());
    await waitFor(() => expect(spinner()).not.toBeInTheDocument());
    expect(screen.getByRole('status')).toHaveTextContent('AUTH_LOGIN_COMPANION_ACCOUNT_HINT');
  });

  it('in an app, stops when the sign-in fails', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    openAuthSession.mockRejectedValue(new Error('no browser'));
    renderForm({ openPortalSsoExternally: true });
    await userEvent.click(button());
    await waitFor(() => expect(spinner()).not.toBeInTheDocument());
  });
});
