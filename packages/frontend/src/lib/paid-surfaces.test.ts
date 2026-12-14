import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TranslatableError } from '@/types/error.types';
import { formatApiError } from './format-api-error';
import { paidSurfacesVisible, visibleCopyKey } from './paid-surfaces';

const PAYMENT_REQUIRED = 'APP_INSTALL_PORTAL_DOWNLOAD_PAYMENT_REQUIRED';

describe('paid surfaces', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  describe('builds that leave the flag unset: web, desktop and Android', () => {
    it('shows every surface and every copy key', () => {
      expect(paidSurfacesVisible()).toBe(true);
      expect(visibleCopyKey(PAYMENT_REQUIRED)).toBe(PAYMENT_REQUIRED);
    });

    it.each(['', 'false'])('still shows every surface when the flag is %j', (value) => {
      vi.stubEnv('VITE_HUB_HIDE_PAID_SURFACES', value);

      expect(paidSurfacesVisible()).toBe(true);
      expect(visibleCopyKey(PAYMENT_REQUIRED)).toBe(PAYMENT_REQUIRED);
    });

    it('shows the copy with the sale through formatApiError', () => {
      const t = vi.fn((key: string) => `copy:${key}`);

      expect(formatApiError(new TranslatableError(PAYMENT_REQUIRED), t)).toBe(`copy:${PAYMENT_REQUIRED}`);
    });
  });

  describe('the iOS build, which sets VITE_HUB_HIDE_PAID_SURFACES=true', () => {
    beforeEach(() => {
      vi.stubEnv('VITE_HUB_HIDE_PAID_SURFACES', 'true');
    });

    it('hides the paid surfaces', () => {
      expect(paidSurfacesVisible()).toBe(false);
    });

    it('swaps each copy key that sells or upsells for the same fact without the sale', () => {
      expect(visibleCopyKey(PAYMENT_REQUIRED)).toBe('APP_INSTALL_PORTAL_DOWNLOAD_UNAVAILABLE_PAID_HIDDEN');
      expect(visibleCopyKey('APP_INSTALL_PORTAL_DOWNLOAD_ASK_ADMIN')).toBe('APP_INSTALL_PORTAL_DOWNLOAD_UNAVAILABLE_PAID_HIDDEN');
      expect(visibleCopyKey('APP_ERROR_PUBLIC_DNS_QUOTA_EXCEEDED')).toBe('APP_ERROR_PUBLIC_DNS_QUOTA_EXCEEDED_PAID_HIDDEN');
      expect(visibleCopyKey('APP_ACTION_ERROR_PUBLIC_ADDRESS_QUOTA_EXCEEDED')).toBe('APP_ACTION_ERROR_PUBLIC_ADDRESS_QUOTA_EXCEEDED_PAID_HIDDEN');
    });

    it('leaves every other key as it is, including a plain message that is no key', () => {
      expect(visibleCopyKey('APP_INSTALL_PORTAL_DOWNLOAD_FORBIDDEN')).toBe('APP_INSTALL_PORTAL_DOWNLOAD_FORBIDDEN');
      expect(visibleCopyKey('constructor')).toBe('constructor');
    });

    it('shows the copy without the sale through formatApiError', () => {
      const t = vi.fn((key: string) => `copy:${key}`);

      expect(formatApiError(new TranslatableError(PAYMENT_REQUIRED), t)).toBe('copy:APP_INSTALL_PORTAL_DOWNLOAD_UNAVAILABLE_PAID_HIDDEN');
    });
  });
});
