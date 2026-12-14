import { afterEach, describe, expect, it, vi } from 'vitest';
import { hidesPaidCatalogueApps, isPaidCatalogueApp, listedCatalogueApps } from './paid-catalogue-apps';

const FREE = { id: 'ci-memory', priceModel: 'free' };
const PAID = { id: 'paid-app', priceModel: 'paid' };
const SUBSCRIPTION = { id: 'subscription-app', priceModel: 'subscription' };
const PAY_WHAT_YOU_WANT = { id: 'pwyw-app', priceModel: 'pwyw' };
const UNPRICED: { id: string; priceModel?: string } = { id: 'local-app' };

describe('paid catalogue apps', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('counts every price model but free as paid, and a listing with no price model as not paid', () => {
    expect([FREE, PAID, SUBSCRIPTION, PAY_WHAT_YOU_WANT, UNPRICED].map(isPaidCatalogueApp)).toEqual([false, true, true, true, false]);
  });

  it('lists every app in a build that keeps the paid surfaces', () => {
    expect(hidesPaidCatalogueApps()).toBe(false);
    expect(listedCatalogueApps([FREE, PAID, SUBSCRIPTION, UNPRICED])).toEqual([FREE, PAID, SUBSCRIPTION, UNPRICED]);
  });

  it('leaves the paid apps out of a build that hides them', () => {
    vi.stubEnv('VITE_HUB_HIDE_PAID_SURFACES', 'true');

    expect(hidesPaidCatalogueApps()).toBe(true);
    expect(listedCatalogueApps([FREE, PAID, SUBSCRIPTION, PAY_WHAT_YOU_WANT, UNPRICED])).toEqual([FREE, UNPRICED]);
  });

  it('hides nothing unless the flag is exactly "true"', () => {
    vi.stubEnv('VITE_HUB_HIDE_PAID_SURFACES', 'false');

    expect(listedCatalogueApps([PAID])).toEqual([PAID]);
  });
});
