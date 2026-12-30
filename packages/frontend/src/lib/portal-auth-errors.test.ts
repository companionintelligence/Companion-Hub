import i18next from 'i18next';
import { describe, expect, it } from 'vitest';
import en from '@ci-hub/common/i18n/translations/en.json';
import enUS from '@ci-hub/common/i18n/translations/en-US.json';
import { PORTAL_RE_PAIR_COMMAND } from './registration-status';
import { hubWordedSignInRefusal, portalErrorTranslationKey, signInRefusalValues } from './portal-auth-errors';

describe('portalErrorTranslationKey', () => {
  it('maps known portal error codes to translation keys', () => {
    expect(portalErrorTranslationKey('account_mismatch')).toBe('AUTH_PORTAL_ERROR_ACCOUNT_MISMATCH');
    expect(portalErrorTranslationKey('not_org_member')).toBe('AUTH_PORTAL_ERROR_NOT_ORG_MEMBER');
    expect(portalErrorTranslationKey('state_expired')).toBe('AUTH_PORTAL_ERROR_STATE_EXPIRED');
    expect(portalErrorTranslationKey('not_configured')).toBe('AUTH_PORTAL_ERROR_NOT_CONFIGURED');
    expect(portalErrorTranslationKey('org_check_unavailable')).toBe('AUTH_PORTAL_ERROR_ORG_CHECK_UNAVAILABLE');
    expect(portalErrorTranslationKey('email_in_use')).toBe('AUTH_ERROR_EMAIL_BELONGS_TO_ANOTHER_OPERATOR');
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
    expect(hubWordedSignInRefusal('AUTH_ERROR_EMAIL_BELONGS_TO_ANOTHER_OPERATOR')).toBe('AUTH_ERROR_EMAIL_BELONGS_TO_ANOTHER_OPERATOR');
  });

  it('passes on nothing else, so no other text from a response body becomes a translation key', () => {
    expect(hubWordedSignInRefusal('Portal sign-in could not be used on this Hub')).toBeNull();
    expect(hubWordedSignInRefusal('INTERNAL_SERVER_ERROR')).toBeNull();
    expect(hubWordedSignInRefusal(undefined)).toBeNull();
    expect(hubWordedSignInRefusal({ message: 'AUTH_ERROR_PORTAL_REJECTED_HUB' })).toBeNull();
  });
});

describe('signInRefusalValues', () => {
  it('hands the re-pair command to the refusal that names it, with any values the caller has', () => {
    expect(signInRefusalValues('AUTH_ERROR_PORTAL_REJECTED_HUB')).toEqual({ command: PORTAL_RE_PAIR_COMMAND });
    expect(signInRefusalValues('AUTH_ERROR_PORTAL_REJECTED_HUB', { extra: 'x' })).toEqual({ command: PORTAL_RE_PAIR_COMMAND, extra: 'x' });
  });

  it('leaves every other message with the values it came with', () => {
    expect(signInRefusalValues('AUTH_ERROR_ORG_CHECK_UNAVAILABLE')).toEqual({});
    expect(signInRefusalValues('MOBILE_CONNECT_HUB_SIGNIN_ERROR', { status: 502 })).toEqual({ status: 502 });
  });

  // The command is what a person types, so it lives in code and no translation holds a copy that could drift.
  it.each([
    ['en.json', en],
    ['en-US.json', enUS],
  ])('keeps the command out of %s', (_file, translations) => {
    const message = (translations as Record<string, string>).AUTH_ERROR_PORTAL_REJECTED_HUB;
    expect(message).toContain('{{command}}');
    expect(message).not.toContain('cihub');
  });

  it.each([
    ['en.json', en],
    ['en-US.json', enUS],
  ])('has the sentences for a desktop sign-in somebody refused, with room for the code, in %s', (_file, translations) => {
    for (const key of ['AUTH_PORTAL_ERROR_TOKEN_REFUSED', 'AUTH_PORTAL_ERROR_HUB_REFUSED']) {
      expect((translations as Record<string, string>)[key]).toContain('{{detail}}');
    }
  });

  it('renders the command into the sentence', () => {
    const sentence = i18next.t('AUTH_ERROR_PORTAL_REJECTED_HUB', signInRefusalValues('AUTH_ERROR_PORTAL_REJECTED_HUB'));

    expect(sentence).toContain(`again with \`${PORTAL_RE_PAIR_COMMAND}\`.`);
    expect(sentence).not.toContain('{{');
  });
});
