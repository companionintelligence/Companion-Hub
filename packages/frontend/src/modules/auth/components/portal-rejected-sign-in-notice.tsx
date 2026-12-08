import { Alert, AlertDescription, AlertHeading, AlertIcon } from '@/components/ui/Alert/Alert';
import { useRegistrationStatus } from '@/lib/hooks/use-registration-status';
import { isPortalRejected, PORTAL_RE_PAIR_COMMAND } from '@/lib/registration-status';
import { AlertTriangle } from 'lucide-react';
import { useTranslation } from 'react-i18next';

/** Anyone who can reach `/login` can open it, so it asks every half minute rather than every few seconds. */
export const SIGN_IN_PAGE_STATUS_POLL_MS = 30_000;

/**
 * The sign-in page's notice for a Hub whose device key Portal keeps refusing (`portal_rejected`).
 *
 * The Hub-wide banner says the same, but only behind the sign-in, and the people this state stops are
 * the ones still on this page: nobody new can sign in, because the Hub cannot ask Portal who is in its
 * organization. The status it reads needs no sign-in, so the note and the way out are here too. Whoever
 * reads it may not be an owner, so it names who has to act as well as what they run.
 */
export function PortalRejectedSignInNotice() {
  const { t } = useTranslation();
  const { data: status } = useRegistrationStatus({ pollMs: SIGN_IN_PAGE_STATUS_POLL_MS });

  if (!status || !isPortalRejected(status)) {
    return null;
  }

  return (
    <Alert variant="warning" role="status" aria-live="polite" data-testid="login-portal-rejected" className="mb-4">
      <AlertIcon>
        <AlertTriangle aria-hidden />
      </AlertIcon>
      <div>
        <AlertHeading>{t('AUTH_LOGIN_PORTAL_REJECTED_TITLE')}</AlertHeading>
        <AlertDescription>
          {t('AUTH_LOGIN_PORTAL_REJECTED_MESSAGE')}
          <code className="mt-1 block select-all rounded bg-muted px-2 py-1 font-mono text-xs">{PORTAL_RE_PAIR_COMMAND}</code>
        </AlertDescription>
      </div>
    </Alert>
  );
}
