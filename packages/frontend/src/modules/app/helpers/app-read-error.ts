import type { TranslatableError } from '@/types/error.types';

const hasMessage = (error: unknown, message: string) =>
  typeof error === 'object' && error !== null && 'message' in error && error.message === message;

export function isAppNotInstalled(error: unknown): boolean {
  return hasMessage(error, 'APP_ERROR_APP_NOT_FOUND');
}

export function isGrantDenied(error: unknown): error is TranslatableError {
  return hasMessage(error, 'APP_ACTION_GRANT_DENIED');
}

/**
 * Whether a failed read of an app is the Hub's own "not installed" or refusal. Only those mean there is
 * no record to show. A read that failed while the Hub restarts says nothing about the app: dropping the
 * record for it offered Install on an installed app (#2286).
 */
export function saysNoRecord(error: unknown): boolean {
  return isAppNotInstalled(error) || isGrantDenied(error);
}
