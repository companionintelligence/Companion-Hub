import { beforeEach, describe, expect, it, vi } from 'vitest';
import { TokenRequestError } from '@companionintelligence/auth/token';
import { DesktopSignInError } from '@/lib/desktop-sign-in-error';
import { SignInCancelledError } from '@/vendor/ci-common/native/index';
import { openPortalSignInOutsideApp } from './open-portal-sign-in';

const { signInDesktopWithPortal, toastError } = vi.hoisted(() => ({ signInDesktopWithPortal: vi.fn(), toastError: vi.fn() }));

vi.mock('@/lib/desktop-portal-sign-in', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/desktop-portal-sign-in')>()),
  signInDesktopWithPortal,
}));
vi.mock('@/lib/hub-runtime-mode', () => ({ isTauriDesktopApp: () => true }));
vi.mock('sonner', () => ({ toast: { error: toastError } }));

/** Names the key and its values, so a test sees what the toast was asked to say. */
const t = (key: string, vars?: Record<string, unknown>) => (vars && Object.keys(vars).length ? `${key} ${JSON.stringify(vars)}` : key);

/** Lets the sign-in's promise chain settle. */
const settled = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('openPortalSignInOutsideApp on the desktop', () => {
  beforeEach(() => {
    signInDesktopWithPortal.mockReset();
    toastError.mockReset();
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  // The desktop app is how most Windows Hubs are signed in to. This used to say only that something went wrong.
  it('says why when the Hub refuses the sign-in in its own words', async () => {
    signInDesktopWithPortal.mockRejectedValue(
      new DesktopSignInError('The Hub did not accept the Portal sign-in (503).', 503, 'AUTH_ERROR_PORTAL_REJECTED_HUB'),
    );

    openPortalSignInOutsideApp('https://hub.example.test/api/auth/portal/start', t);
    await settled();

    // With the command handed in: it stays out of the translations, so no translation can change it.
    expect(toastError).toHaveBeenCalledWith('AUTH_ERROR_PORTAL_REJECTED_HUB {"command":"cihub register --code <code>"}');
  });

  // The browser has just said the sign-in worked, so "an error occurred" left nobody to ask and nothing to look for.
  it.each([
    [
      'the Hub, in a refusal it does not word',
      new DesktopSignInError('The Hub did not accept the Portal sign-in (401).', 401, null, true),
      'AUTH_PORTAL_ERROR_HUB_REFUSED {"detail":"HTTP 401"}',
    ],
    [
      'the Portal, with its code',
      new TokenRequestError('token endpoint returned HTTP 400 (invalid_target)', { status: 400, oauthError: 'invalid_target' }),
      'AUTH_PORTAL_ERROR_TOKEN_REFUSED {"detail":"HTTP 400, invalid_target"}',
    ],
    [
      'the Portal, without a code',
      new TokenRequestError('token endpoint returned HTTP 502', { status: 502 }),
      'AUTH_PORTAL_ERROR_TOKEN_REFUSED {"detail":"HTTP 502"}',
    ],
  ])('names who refused the sign-in: %s', async (_label, error, toasted) => {
    signInDesktopWithPortal.mockRejectedValue(error);

    openPortalSignInOutsideApp('https://hub.example.test/api/auth/portal/start', t);
    await settled();

    expect(toastError).toHaveBeenCalledWith(toasted);
  });

  it.each([
    ['nothing answered', new TokenRequestError('token request failed before a response arrived')],
    ['the Hub has no Portal', new DesktopSignInError('This Hub has no Portal to sign in with.', 500)],
    ['the shell failed', new Error('begin_loopback failed')],
  ])('says something went wrong when nobody refused the sign-in: %s', async (_label, error) => {
    signInDesktopWithPortal.mockRejectedValue(error);

    openPortalSignInOutsideApp('https://hub.example.test/api/auth/portal/start', t);
    await settled();

    expect(toastError).toHaveBeenCalledWith('COMMON_AN_ERROR_OCCURRED');
  });

  it('says nothing when the person cancels', async () => {
    signInDesktopWithPortal.mockRejectedValue(new SignInCancelledError());

    await expect(openPortalSignInOutsideApp('https://hub.example.test/api/auth/portal/start', t)).resolves.toBe(false);

    expect(toastError).not.toHaveBeenCalled();
  });

  // The button keeps showing progress on true: the page it is on is being replaced.
  it('answers true once signed in, and false when refused', async () => {
    const assign = vi.fn();
    vi.stubGlobal('location', { ...window.location, assign });
    try {
      signInDesktopWithPortal.mockResolvedValue({ redirectPath: '/home' });
      await expect(openPortalSignInOutsideApp('https://hub.example.test/api/auth/portal/start', t)).resolves.toBe(true);
      expect(assign).toHaveBeenCalledWith('/home');

      signInDesktopWithPortal.mockRejectedValue(new Error('refused'));
      await expect(openPortalSignInOutsideApp('https://hub.example.test/api/auth/portal/start', t)).resolves.toBe(false);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
