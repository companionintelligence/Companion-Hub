import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DesktopSignInError } from '@/lib/desktop-portal-sign-in';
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

  it('says something went wrong for a failure the Hub did not word', async () => {
    signInDesktopWithPortal.mockRejectedValue(new DesktopSignInError('The Hub did not accept the Portal sign-in (401).', 401));

    openPortalSignInOutsideApp('https://hub.example.test/api/auth/portal/start', t);
    await settled();

    expect(toastError).toHaveBeenCalledWith('COMMON_AN_ERROR_OCCURRED');
  });

  it('says nothing when the person cancels', async () => {
    signInDesktopWithPortal.mockRejectedValue(new SignInCancelledError());

    openPortalSignInOutsideApp('https://hub.example.test/api/auth/portal/start', t);
    await settled();

    expect(toastError).not.toHaveBeenCalled();
  });
});
