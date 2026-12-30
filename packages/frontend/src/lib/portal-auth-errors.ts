import { TokenRequestError } from '@companionintelligence/auth/token';
import { DesktopSignInError } from '@/lib/desktop-sign-in-error';
import { PORTAL_RE_PAIR_COMMAND } from '@/lib/registration-status';

/**
 * Sign-in refusals the Hub words itself (backend `TranslatableError`s): every way in shows the same sentence.
 * Anything else a sign-in route answers is shown as a generic failure.
 */
export const HUB_WORDED_SIGN_IN_REFUSALS: ReadonlySet<string> = new Set([
  'AUTH_ERROR_NOT_ORG_MEMBER',
  'AUTH_ERROR_EMAIL_BELONGS_TO_ANOTHER_OPERATOR',
  'AUTH_ERROR_ORG_CHECK_UNAVAILABLE',
  'AUTH_ERROR_PORTAL_REJECTED_HUB',
]);

/** The translation key in an error body's `message` when it is one of {@link HUB_WORDED_SIGN_IN_REFUSALS}, else null. */
export function hubWordedSignInRefusal(message: unknown): string | null {
  return typeof message === 'string' && HUB_WORDED_SIGN_IN_REFUSALS.has(message) ? message : null;
}

/**
 * The values a sign-in refusal's sentence interpolates, with `values` the caller already has. The re-pair
 * command in `AUTH_ERROR_PORTAL_REJECTED_HUB` is passed in rather than written into the translations, so no
 * translation can change what a person types.
 */
export function signInRefusalValues(messageKey: string, values: Record<string, unknown> = {}): Record<string, unknown> {
  return messageKey === 'AUTH_ERROR_PORTAL_REJECTED_HUB' ? { command: PORTAL_RE_PAIR_COMMAND, ...values } : values;
}

/**
 * What to say when the desktop app's own Portal sign-in fails, as a translation key and its values. It names the side
 * that refused and the code it gave, since the browser has already said the sign-in worked. Null for a failure with
 * no known side, which gets the generic sentence.
 */
export function desktopSignInFailure(error: unknown): { key: string; values: Record<string, unknown> } | null {
  if (error instanceof DesktopSignInError) {
    if (error.messageKey) {
      return { key: error.messageKey, values: signInRefusalValues(error.messageKey) };
    }
    return error.refusedByHub ? { key: 'AUTH_PORTAL_ERROR_HUB_REFUSED', values: { detail: `HTTP ${error.status}` } } : null;
  }
  // `oauthError` is a bare OAuth code: the token client drops anything else in the reply.
  if (error instanceof TokenRequestError && error.status !== undefined) {
    const detail = error.oauthError ? `HTTP ${error.status}, ${error.oauthError}` : `HTTP ${error.status}`;
    return { key: 'AUTH_PORTAL_ERROR_TOKEN_REFUSED', values: { detail } };
  }
  return null;
}

export function portalErrorTranslationKey(portalError: string): string {
  switch (portalError) {
    case 'account_mismatch':
      return 'AUTH_PORTAL_ERROR_ACCOUNT_MISMATCH';
    case 'not_org_member':
      return 'AUTH_PORTAL_ERROR_NOT_ORG_MEMBER';
    case 'email_in_use':
      return 'AUTH_ERROR_EMAIL_BELONGS_TO_ANOTHER_OPERATOR';
    case 'org_check_unavailable':
      return 'AUTH_PORTAL_ERROR_ORG_CHECK_UNAVAILABLE';
    // Portal has gone on refusing this Hub's device key: no retry helps, so say what does.
    case 'portal_rejected':
      return 'AUTH_ERROR_PORTAL_REJECTED_HUB';
    case 'state_expired':
      return 'AUTH_PORTAL_ERROR_STATE_EXPIRED';
    case 'not_configured':
      return 'AUTH_PORTAL_ERROR_NOT_CONFIGURED';
    default:
      return 'AUTH_PORTAL_ERROR_CALLBACK_ERROR';
  }
}
