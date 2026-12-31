import { bindSignInToThisApp } from '@/lib/deep-link-app-binding';
import { signInDesktopWithPortal } from '@/lib/desktop-portal-sign-in';
import { AuthSessionCancelledError, openAuthSession } from '@/lib/helpers/open-auth-browser';
import { isTauriDesktopApp } from '@/lib/hub-runtime-mode';
import type { LegacyTranslate } from '@/lib/i18n/legacy-translate';
import { desktopSignInFailure } from '@/lib/portal-auth-errors';
import { SignInCancelledError } from '@/vendor/ci-common/native/index';
import { toast } from 'sonner';

/**
 * Open CI Account sign-in outside this window: the system browser on desktop, the in-app sheet on a phone.
 *
 * Do not discard the rejection. openAuthSession THROWS on an opener ACL or plugin failure. A bare
 * `void` turned that into a dead button with no toast, no console line and no UI change, which is
 * what made the desktop sign-in button look broken.
 *
 * The desktop does not open the Hub's start URL. It runs its own PKCE sign-in (desktop-portal-sign-in),
 * so its token never travels through a deep link. `portalSsoHref` stays for browsers and phones.
 *
 * A refusal the Hub words itself is toasted in its words, as the browser's `portal_error` redirect is. A refusal by
 * the Hub or the Portal without such words is toasted with who refused and the code. Anything else gets
 * `COMMON_AN_ERROR_OCCURRED`.
 *
 * Settles when the attempt is over, and never rejects. True means it worked and this page is being
 * replaced, so whatever shows that a sign-in is running should stay up.
 */
export function openPortalSignInOutsideApp(portalSsoHref: string, t: LegacyTranslate): Promise<boolean> {
  const errorMessage = t('COMMON_AN_ERROR_OCCURRED');
  if (isTauriDesktopApp()) {
    return signInDesktopWithPortal()
      .then(({ redirectPath }) => {
        // A hard navigation, as the Hub's own sign-in does, so the new session is read on load.
        window.location.assign(redirectPath);
        return true;
      })
      .catch((error: unknown) => {
        if (error instanceof SignInCancelledError) {
          return false;
        }
        console.error('login: the desktop Portal sign-in failed', error);
        const failure = desktopSignInFailure(error);
        toast.error(failure ? t(failure.key, failure.values) : errorMessage);
        return false;
      });
  }

  // The code this sign-in ends with is redeemable only with the secret kept here (deep-link-app-binding).
  // Not "true" when it opens: Android may only have opened a tab, which says nothing if it is closed again.
  return bindSignInToThisApp(portalSsoHref)
    .then((href) => openAuthSession(href))
    .then(() => false)
    .catch((error: unknown) => {
      if (error instanceof AuthSessionCancelledError) {
        return false;
      }
      console.error('login: the system opener refused the SSO URL', error);
      toast.error(errorMessage);
      return false;
    });
}
