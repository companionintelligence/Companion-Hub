import { logout } from '@/api-client/sdk.gen';
import { clearClientHubState } from '@/lib/clear-client-hub-state';
import { clearHubConnection } from '@/lib/mobile-connection';
import { AccountDeletionError, clearPortalAuth } from '@/modules/mobile-connect/portal-client';

/**
 * Whether the phone offers in-app account deletion. Off unless the build sets `VITE_MOBILE_ACCOUNT_DELETION` to
 * `true`, and none may: Portal deletes an account only for its own fresh sign-in, so the button would only fail.
 */
export function accountDeletionEnabled(): boolean {
  return import.meta.env.VITE_MOBILE_ACCOUNT_DELETION === 'true';
}

/** Whether the typed address names the account. Portal compares addresses the same way, trimmed and without case. */
export function emailMatches(typed: string, email: string): boolean {
  const expected = email.trim().toLowerCase();
  return expected !== '' && typed.trim().toLowerCase() === expected;
}

/** The step that failed. A failed `delete` may have run on Portal, so its no-answer case reads differently. */
export type DeletionStep = 'sign-in' | 'preview' | 'delete';

const ERROR_SIGN_IN = 'SETTINGS_COMPANION_ACCOUNT_DELETE_ERROR_SIGN_IN';
const ERROR_NO_ANSWER = 'SETTINGS_COMPANION_ACCOUNT_DELETE_ERROR_NO_ANSWER';
const ERROR_SESSION = 'SETTINGS_COMPANION_ACCOUNT_DELETE_ERROR_SESSION';
const ERROR_MISMATCH = 'SETTINGS_COMPANION_ACCOUNT_DELETE_ERROR_MISMATCH';
const ERROR_UNCONFIRMED = 'SETTINGS_COMPANION_ACCOUNT_DELETE_ERROR_UNCONFIRMED';
const ERROR_FAILED = 'SETTINGS_COMPANION_ACCOUNT_DELETE_ERROR_FAILED';

/** The message key to show for a failed step. A 409 on `delete` is not an error: it lists the blocking organizations. */
export function deletionErrorKey(error: unknown, step: DeletionStep): string {
  if (error instanceof AccountDeletionError) {
    if (error.status === 401) return ERROR_SESSION;
    if (error.status === null) return step === 'delete' ? ERROR_UNCONFIRMED : ERROR_NO_ANSWER;
    if (error.status === 400 && step === 'delete') return ERROR_MISMATCH;
    if (step === 'preview') return ERROR_NO_ANSWER;
    return ERROR_FAILED;
  }
  return step === 'delete' ? ERROR_FAILED : ERROR_SIGN_IN;
}

/**
 * Sign this phone out once the account is gone. The Hub session ends at once instead of waiting for the Hub's
 * next check-in with Portal. If the Hub cannot take that request now, the check-in revokes the session.
 */
export async function endSessionOnThisPhone(): Promise<void> {
  try {
    await logout();
  } catch {
    // Best effort, as above.
  }
  clearPortalAuth();
  clearClientHubState();
  await clearHubConnection();
  window.location.assign('/connect');
}
