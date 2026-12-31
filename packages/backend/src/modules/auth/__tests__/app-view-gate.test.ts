import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mock, type MockProxy } from 'vitest-mock-extended';
import type { AppUrn } from '@ci-hub/common/types';
import { LoggerService } from '@/core/logger/logger.service';
import { type AppViewVerdict, MarketplaceWhoIsService } from '@/core/portal/marketplace-whois.service';
import { AppViewGate } from '../app-view-gate';

const NOTES = 'notes:ci-marketplace' as AppUrn;
const viewer = { userId: 7 };

describe('AppViewGate', () => {
  let whois: MockProxy<MarketplaceWhoIsService>;
  let gate: AppViewGate;

  beforeEach(() => {
    vi.useFakeTimers();
    whois = mock<MarketplaceWhoIsService>();
    whois.isViewGranted.mockReturnValue(true);
    whois.storedAppView.mockResolvedValue('unknown');
    gate = new AppViewGate(whois, mock<LoggerService>());
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  const portalSays = (verdict: AppViewVerdict) => whois.appView.mockResolvedValue(verdict);

  it('asks nothing about an app whose view takes no grant', async () => {
    whois.isViewGranted.mockReturnValue(false);

    await expect(gate.mayOpen(viewer, 'notes:_user' as AppUrn)).resolves.toBe(true);
    expect(whois.appView).not.toHaveBeenCalled();
  });

  it('asks once for a burst of requests, and once more a minute later without holding any up', async () => {
    portalSays('allowed');
    await expect(Promise.all([gate.mayOpen(viewer, NOTES), gate.mayOpen(viewer, NOTES)])).resolves.toEqual([true, true]);
    await gate.mayOpen(viewer, NOTES);
    expect(whois.appView).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(61_000);
    whois.appView.mockReturnValue(new Promise(() => {}));
    await expect(gate.mayOpen(viewer, NOTES)).resolves.toBe(true);
    expect(whois.appView).toHaveBeenCalledTimes(2);
  });

  it('closes the app within a minute of the grant going, and opens it soon after it is back', async () => {
    portalSays('allowed');
    await gate.mayOpen(viewer, NOTES);
    portalSays('refused');
    vi.advanceTimersByTime(61_000);
    await gate.mayOpen(viewer, NOTES);
    await vi.advanceTimersByTimeAsync(0);
    await expect(gate.mayOpen(viewer, NOTES)).resolves.toBe(false);

    portalSays('allowed');
    vi.advanceTimersByTime(11_000);
    await expect(gate.mayOpen(viewer, NOTES)).resolves.toBe(true);
  });

  it('waits for the answer when the last yes is old', async () => {
    portalSays('allowed');
    await gate.mayOpen(viewer, NOTES);
    portalSays('refused');
    vi.advanceTimersByTime(6 * 60_000);

    await expect(gate.mayOpen(viewer, NOTES)).resolves.toBe(false);
  });

  it('keeps the people and the apps apart', async () => {
    portalSays('refused');
    await gate.mayOpen(viewer, NOTES);
    portalSays('allowed');

    await expect(gate.mayOpen({ userId: 8 }, NOTES)).resolves.toBe(true);
    await expect(gate.mayOpen({ subject: '7' }, NOTES)).resolves.toBe(true);
    await expect(gate.mayOpen(viewer, 'photos:ci-marketplace' as AppUrn)).resolves.toBe(true);
    await expect(gate.mayOpen(viewer, NOTES)).resolves.toBe(false);
  });

  it('lets people in when nobody can say, and keeps a no through an outage', async () => {
    portalSays('unknown');
    await expect(gate.mayOpen(viewer, NOTES)).resolves.toBe(true);

    portalSays('refused');
    vi.advanceTimersByTime(11_000);
    await gate.mayOpen(viewer, NOTES);
    await vi.advanceTimersByTimeAsync(0);
    await expect(gate.mayOpen(viewer, NOTES)).resolves.toBe(false);
    whois.appView.mockRejectedValue(new Error('db down'));
    vi.advanceTimersByTime(60 * 60_000);
    await expect(gate.mayOpen(viewer, NOTES)).resolves.toBe(false);
  });

  it('stops waiting for a slow Portal after three seconds and goes by the stored answer', async () => {
    whois.appView.mockReturnValue(new Promise(() => {}));
    const allowed = gate.mayOpen(viewer, NOTES);
    await vi.advanceTimersByTimeAsync(3_000);
    await expect(allowed).resolves.toBe(true);

    whois.storedAppView.mockResolvedValue('refused');
    const refused = gate.mayOpen(viewer, NOTES);
    await vi.advanceTimersByTimeAsync(3_000);
    await expect(refused).resolves.toBe(false);
  });

  it('forgets everyone after a factory reset, an answer still on its way included', async () => {
    let settle: (verdict: AppViewVerdict) => void = () => {};
    whois.appView.mockReturnValueOnce(
      new Promise((resolve) => {
        settle = resolve;
      }),
    );
    const before = gate.mayOpen(viewer, NOTES);
    gate.clear();
    settle('refused');
    await before;

    portalSays('allowed');
    await expect(gate.mayOpen(viewer, NOTES)).resolves.toBe(true);
  });
});
