import { Button } from '@/components/ui/Button';
import { asLegacyTranslate } from '@/lib/i18n/legacy-translate';
import { Loader2 } from 'lucide-react';
import type React from 'react';
import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { openPortalSignInOutsideApp } from '../helpers/open-portal-sign-in';

interface IProps {
  portalSsoHref: string;
  portalAccountEmail?: string | null;
  /** Native app: keep this window mounted and finish SSO via cihub:// / cihub-dev://. */
  openPortalSsoExternally?: boolean;
  /** Clear the sticky Portal hint and let another family member sign in. True when this page is being replaced. */
  onSwitchAccount?: () => Promise<boolean>;
  /** False when this Hub cannot reach CI Portal. OIDC needs WAN; the password form does not. */
  portalReachable?: boolean;
  /**
   * An email and password form follows the button. The button is then the
   * outlined alternative. It is disabled while Portal is unreachable and ends in a
   * divider. Phones have no form: the in-app sheet is the only way in.
   */
  withPasswordForm?: boolean;
  /**
   * The hint under a disabled button while Portal is unreachable. The default sends people to the
   * sign-in form below, which works offline for anyone who has signed in here before.
   */
  unreachableHintKey?: string;
}

/** True for a click that leaves this page, false for one that opens the link in another tab or window. */
const opensHere = (event: React.MouseEvent) => !(event.ctrlKey || event.metaKey || event.shiftKey || event.altKey);

/**
 * Whether a sign-in started here is still running.
 *
 * A browser keeps showing this page until the Hub, Portal and the Hub again have all answered, which
 * takes seconds and used to look like a button that did nothing.
 */
function useSignInProgress() {
  const [signingIn, setSigningIn] = useState(false);
  const latestAttempt = useRef(0);

  // Back from Portal can restore this page exactly as it was left, spinner included.
  useEffect(() => {
    const onPageShow = (event: PageTransitionEvent) => {
      if (event.persisted) {
        setSigningIn(false);
      }
    };
    window.addEventListener('pageshow', onPageShow);
    return () => window.removeEventListener('pageshow', onPageShow);
  }, []);

  /** Shows progress until `attempt` ends. One that ends in a new page keeps showing it until that page loads. */
  const track = async (attempt: Promise<boolean>) => {
    latestAttempt.current += 1;
    const thisAttempt = latestAttempt.current;
    setSigningIn(true);
    const pageIsLeaving = await attempt;
    if (!pageIsLeaving && thisAttempt === latestAttempt.current) {
      setSigningIn(false);
    }
  };

  return { signingIn, track };
}

/** The "Sign in using your CI Account" button, its hint and the account switcher. */
export const PortalSignInSection: React.FC<IProps> = ({
  portalSsoHref,
  portalAccountEmail,
  openPortalSsoExternally = false,
  onSwitchAccount,
  portalReachable = true,
  withPasswordForm = true,
  unreachableHintKey = 'AUTH_LOGIN_COMPANION_ACCOUNT_NEEDS_INTERNET',
}) => {
  const { t } = useTranslation();
  const { signingIn, track } = useSignInProgress();
  const text = portalAccountEmail
    ? t('AUTH_LOGIN_COMPANION_ACCOUNT_BUTTON_AS', { email: portalAccountEmail })
    : t('AUTH_LOGIN_COMPANION_ACCOUNT_BUTTON');
  // Not the Button's own `loading`, which disables it: someone who closed the browser tab, or stopped
  // the page from loading, has to be able to press it again.
  const label = (
    <>
      {signingIn ? (
        <Loader2 aria-hidden data-testid="portal-sign-in-spinner" className="me-ci-icon-gap size-ci-icon-size shrink-0 animate-spin" />
      ) : null}
      {text}
    </>
  );

  return (
    <div className="mb-4">
      {openPortalSsoExternally ? (
        <Button
          type="button"
          variant={withPasswordForm ? 'outline' : undefined}
          intent={withPasswordForm ? undefined : 'primary'}
          className="h-10 w-full text-sm font-medium"
          disabled={withPasswordForm && !portalReachable}
          aria-busy={signingIn || undefined}
          onClick={() => void track(openPortalSignInOutsideApp(portalSsoHref, asLegacyTranslate(t)))}
        >
          {label}
        </Button>
      ) : (
        <Button
          asChild={portalReachable || !withPasswordForm}
          variant="outline"
          className="h-10 w-full text-sm font-medium"
          disabled={withPasswordForm && !portalReachable}
        >
          {portalReachable ? (
            <a
              href={portalSsoHref}
              aria-busy={signingIn || undefined}
              onClick={(event) => {
                if (opensHere(event)) {
                  void track(Promise.resolve(true));
                }
              }}
            >
              {label}
            </a>
          ) : (
            label
          )}
        </Button>
      )}
      {/* The hint has to follow the branch above: the <a href> branch is a
          plain browser already ON the Hub, which navigates in place. Every
          native shell takes the button branch, phone and desktop alike.
          Phones present an in-app browser sheet. Desktop opens the system browser. */}
      <div role="status" className="text-xs text-muted-foreground text-center mt-2">
        {t(
          signingIn
            ? openPortalSsoExternally && withPasswordForm
              ? 'AUTH_LOGIN_COMPANION_ACCOUNT_WAITING_FOR_BROWSER'
              : 'AUTH_LOGIN_COMPANION_ACCOUNT_SIGNING_IN'
            : withPasswordForm
              ? portalReachable
                ? openPortalSsoExternally
                  ? 'AUTH_LOGIN_COMPANION_ACCOUNT_HINT'
                  : 'AUTH_LOGIN_COMPANION_ACCOUNT_HINT_IN_APP'
                : unreachableHintKey
              : 'AUTH_LOGIN_COMPANION_ACCOUNT_HINT_IN_APP',
        )}
      </div>
      {portalAccountEmail && onSwitchAccount ? (
        <button
          type="button"
          data-testid="login-switch-account"
          className="mx-auto mt-1 block py-0 leading-tight text-sm text-muted-foreground underline"
          onClick={() => void track(onSwitchAccount())}
        >
          {t('AUTH_LOGIN_NOT_THIS_ACCOUNT', { email: portalAccountEmail })}
        </button>
      ) : null}
      {withPasswordForm ? <div className="my-4 h-px bg-border" /> : null}
    </div>
  );
};
