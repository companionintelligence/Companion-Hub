import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AccountDeletionError } from '@/modules/mobile-connect/portal-client';
import { accountDeletionEnabled, type DeletionStep, deletionErrorKey, emailMatches, endSessionOnThisPhone } from './delete-account-flow';

const sdk = vi.hoisted(() => ({ logout: vi.fn() }));
vi.mock('@/api-client/sdk.gen', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/api-client/sdk.gen')>()),
  logout: () => sdk.logout(),
}));

const hub = vi.hoisted(() => ({ clearHubConnection: vi.fn(async () => undefined), clearClientHubState: vi.fn() }));
vi.mock('@/lib/mobile-connection', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/mobile-connection')>()),
  clearHubConnection: () => hub.clearHubConnection(),
}));
vi.mock('@/lib/clear-client-hub-state', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/clear-client-hub-state')>()),
  clearClientHubState: () => hub.clearClientHubState(),
}));

const assign = vi.hoisted(() => vi.fn());

beforeEach(() => {
  vi.unstubAllEnvs();
  sdk.logout.mockReset().mockResolvedValue({});
  hub.clearHubConnection.mockClear();
  hub.clearClientHubState.mockClear();
  assign.mockClear();
  Object.defineProperty(window, 'location', { value: { ...window.location, assign }, writable: true, configurable: true });
});

describe('accountDeletionEnabled', () => {
  it('is off unless the build sets the flag to true', () => {
    expect(accountDeletionEnabled()).toBe(false);

    vi.stubEnv('VITE_MOBILE_ACCOUNT_DELETION', 'yes');
    expect(accountDeletionEnabled()).toBe(false);

    vi.stubEnv('VITE_MOBILE_ACCOUNT_DELETION', 'true');
    expect(accountDeletionEnabled()).toBe(true);
  });
});

describe('emailMatches', () => {
  it('matches the address ignoring case and surrounding spaces', () => {
    expect(emailMatches(' Owner@Example.test ', 'owner@example.test')).toBe(true);
    expect(emailMatches('owner@example.test.', 'owner@example.test')).toBe(false);
  });

  it('never matches an empty address', () => {
    expect(emailMatches('', '')).toBe(false);
    expect(emailMatches('   ', 'owner@example.test')).toBe(false);
  });
});

describe('deletionErrorKey', () => {
  it.each<[DeletionStep, unknown, string]>([
    ['sign-in', new Error('Token exchange failed (500)'), 'SETTINGS_COMPANION_ACCOUNT_DELETE_ERROR_SIGN_IN'],
    ['preview', new AccountDeletionError(401, 'UNAUTHORIZED'), 'SETTINGS_COMPANION_ACCOUNT_DELETE_ERROR_SESSION'],
    ['preview', new AccountDeletionError(503, null), 'SETTINGS_COMPANION_ACCOUNT_DELETE_ERROR_NO_ANSWER'],
    ['preview', new AccountDeletionError(null, null), 'SETTINGS_COMPANION_ACCOUNT_DELETE_ERROR_NO_ANSWER'],
    ['delete', new AccountDeletionError(400, 'CONFIRMATION_MISMATCH'), 'SETTINGS_COMPANION_ACCOUNT_DELETE_ERROR_MISMATCH'],
    ['delete', new AccountDeletionError(401, 'UNAUTHORIZED'), 'SETTINGS_COMPANION_ACCOUNT_DELETE_ERROR_SESSION'],
    ['delete', new AccountDeletionError(null, null), 'SETTINGS_COMPANION_ACCOUNT_DELETE_ERROR_UNCONFIRMED'],
    ['delete', new AccountDeletionError(500, null), 'SETTINGS_COMPANION_ACCOUNT_DELETE_ERROR_FAILED'],
    ['delete', new Error('unexpected'), 'SETTINGS_COMPANION_ACCOUNT_DELETE_ERROR_FAILED'],
  ])('maps a %s failure to its message', (step, error, key) => {
    expect(deletionErrorKey(error, step)).toBe(key);
  });
});

describe('endSessionOnThisPhone', () => {
  it('ends the Hub session, forgets the Hub, and returns to the connect screen', async () => {
    await endSessionOnThisPhone();

    expect(sdk.logout).toHaveBeenCalledTimes(1);
    expect(hub.clearClientHubState).toHaveBeenCalledTimes(1);
    expect(hub.clearHubConnection).toHaveBeenCalledTimes(1);
    expect(assign).toHaveBeenCalledWith('/connect');
  });

  it('still signs the phone out when the Hub cannot take the logout', async () => {
    sdk.logout.mockRejectedValue(new TypeError('offline'));

    await endSessionOnThisPhone();

    expect(hub.clearClientHubState).toHaveBeenCalledTimes(1);
    expect(assign).toHaveBeenCalledWith('/connect');
  });
});
