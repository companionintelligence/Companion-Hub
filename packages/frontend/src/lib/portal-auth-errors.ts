/**
 * Sign-in refusals the Hub words itself (backend `TranslatableError`s): every way in shows the same sentence.
 * Anything else a sign-in route answers is shown as a generic failure.
 */
export const HUB_WORDED_SIGN_IN_REFUSALS: ReadonlySet<string> = new Set([
  'AUTH_ERROR_NOT_ORG_MEMBER',
  'AUTH_ERROR_ORG_CHECK_UNAVAILABLE',
  'AUTH_ERROR_PORTAL_REJECTED_HUB',
]);

/** The translation key in an error body's `message` when it is one of {@link HUB_WORDED_SIGN_IN_REFUSALS}, else null. */
export function hubWordedSignInRefusal(message: unknown): string | null {
  return typeof message === 'string' && HUB_WORDED_SIGN_IN_REFUSALS.has(message) ? message : null;
}

export function portalErrorTranslationKey(portalError: string): string {
  switch (portalError) {
    case 'account_mismatch':
      return 'AUTH_PORTAL_ERROR_ACCOUNT_MISMATCH';
    case 'not_org_member':
      return 'AUTH_PORTAL_ERROR_NOT_ORG_MEMBER';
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
