import { getPhaseOptions } from '@/api-client/@tanstack/react-query.gen';
import { Alert, AlertDescription, AlertHeading, AlertIcon } from '@/components/ui/Alert/Alert';
import { isPortalRejected, PORTAL_RE_PAIR_COMMAND, type RegistrationStatus } from '@/lib/registration-status';
import { useQuery } from '@tanstack/react-query';
import { AlertTriangle } from 'lucide-react';
import { useTranslation } from 'react-i18next';

/** Anyone who can reach `/login` can open it, so it asks every half minute rather than every few seconds. */
export const SIGN_IN_PAGE_STATUS_POLL_MS = 30_000;

/**
 * The sign-in page's notice for a Hub whose device key Portal keeps refusing (`portal_rejected`).
 *
 * The Hub-wide banner says the same, but only behind the sign-in. The people this state stops are
 * the ones still on this page: nobody new can sign in, because the Hub cannot ask Portal who is in its
 * organization. The status it reads needs no sign-in, so the note and the way out are here too. Whoever
 * reads it may not be an owner, so it names who has to act as well as what they run.
 *
 * It reads `GET /api/registration/phase`, not `status`. A `status` read past its 30-second throttle sends
 * Portal a check-in, so an open `/login` checked in about 120 times an hour. `phase` reads the Hub's memory
 * and sends nothing. Sign-in reads the same phase to word its refusal, so the note and the refusal agree.
 * A pairing sets that phase as it finishes, so the note goes at the next poll after a re-pair.
 */
export function PortalRejectedSignInNotice() {
  const { t } = useTranslation();
  const { data: status } = useQuery({
    ...getPhaseOptions(),
    select: (data) => data as RegistrationStatus,
    refetchInterval: SIGN_IN_PAGE_STATUS_POLL_MS,
  });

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
