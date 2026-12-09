import { describe, expect, it } from 'vitest';
import { hubWordedSignInRefusal, portalErrorTranslationKey } from './portal-auth-errors';

describe('portalErrorTranslationKey', () => {
  it('maps known portal error codes to translation keys', () => {
    expect(portalErrorTranslationKey('account_mismatch')).toBe('AUTH_PORTAL_ERROR_ACCOUNT_MISMATCH');
    expect(portalErrorTranslationKey('not_org_member')).toBe('AUTH_PORTAL_ERROR_NOT_ORG_MEMBER');
    expect(portalErrorTranslationKey('state_expired')).toBe('AUTH_PORTAL_ERROR_STATE_EXPIRED');
    expect(portalErrorTranslationKey('not_configured')).toBe('AUTH_PORTAL_ERROR_NOT_CONFIGURED');
    expect(portalErrorTranslationKey('org_check_unavailable')).toBe('AUTH_PORTAL_ERROR_ORG_CHECK_UNAVAILABLE');
  });

  it('keeps a Portal outage distinct from a genuine non-member', () => {
    // Both deny the login, but they tell the person to do opposite things: retry vs go get invited.
    expect(portalErrorTranslationKey('org_check_unavailable')).not.toBe(portalErrorTranslationKey('not_org_member'));
  });

  it('names a pairing Portal refuses, rather than calling it a connection problem', () => {
    expect(portalErrorTranslationKey('portal_rejected')).toBe('AUTH_ERROR_PORTAL_REJECTED_HUB');
    expect(portalErrorTranslationKey('portal_rejected')).not.toBe(portalErrorTranslationKey('org_check_unavailable'));
  });

  it('falls back to the generic callback error key', () => {
    expect(portalErrorTranslationKey('callback_error')).toBe('AUTH_PORTAL_ERROR_CALLBACK_ERROR');
    expect(portalErrorTranslationKey('unknown')).toBe('AUTH_PORTAL_ERROR_CALLBACK_ERROR');
  });
});

describe('hubWordedSignInRefusal', () => {
  it('passes on the refusals the Hub words itself', () => {
    expect(hubWordedSignInRefusal('AUTH_ERROR_PORTAL_REJECTED_HUB')).toBe('AUTH_ERROR_PORTAL_REJECTED_HUB');
    expect(hubWordedSignInRefusal('AUTH_ERROR_ORG_CHECK_UNAVAILABLE')).toBe('AUTH_ERROR_ORG_CHECK_UNAVAILABLE');
    expect(hubWordedSignInRefusal('AUTH_ERROR_NOT_ORG_MEMBER')).toBe('AUTH_ERROR_NOT_ORG_MEMBER');
  });

  it('passes on nothing else, so no other text from a response body becomes a translation key', () => {
    expect(hubWordedSignInRefusal('Portal sign-in could not be used on this Hub')).toBeNull();
    expect(hubWordedSignInRefusal('INTERNAL_SERVER_ERROR')).toBeNull();
    expect(hubWordedSignInRefusal(undefined)).toBeNull();
    expect(hubWordedSignInRefusal({ message: 'AUTH_ERROR_PORTAL_REJECTED_HUB' })).toBeNull();
  });
});
