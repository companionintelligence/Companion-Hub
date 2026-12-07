import fs from 'node:fs';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { DATA_DIR } from '@/common/constants';
import { TelemetryConfigController } from './telemetry-config.controller';
import { CONSENT_CACHE_TTL_MS, resetUserConsentCache, settingsFilePath } from './telemetry-consent';

// The saved choice is read from a settings file in the in-memory data folder, never from the real one.
const consentFile = vi.hoisted(() => ({ path: '' }));

vi.mock('./telemetry-consent', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./telemetry-consent')>();

  return {
    ...actual,
    currentUserConsent: (now?: number) => actual.currentUserConsent(now, consentFile.path),
  };
});

let dataDir = '';

beforeAll(() => {
  dataDir = path.join(DATA_DIR, 'error-report-consent');
  consentFile.path = settingsFilePath(dataDir);
});

afterAll(() => {
  fs.rmSync(dataDir, { recursive: true, force: true });
});

/** Write the saved choice the way `state/settings.json` holds it, and forget the memoised answer. */
function saveChoice(allowErrorMonitoring: unknown): void {
  fs.mkdirSync(path.dirname(consentFile.path), { recursive: true });
  fs.writeFileSync(consentFile.path, JSON.stringify({ allowErrorMonitoring }));
  resetUserConsentCache();
}

const answer = () => new TelemetryConfigController().telemetry();

describe('TelemetryConfigController', () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    delete process.env.CI_TELEMETRY;
    delete process.env.CI_LOCAL_ONLY;
    delete process.env.ALLOW_ERROR_MONITORING;
    fs.rmSync(consentFile.path, { force: true });
    resetUserConsentCache();
  });

  afterEach(() => {
    vi.useRealTimers();
    process.env = { ...originalEnv };
  });

  it('permits reporting when the saved choice is on', () => {
    saveChoice(true);

    expect(answer()).toEqual({ enabled: true, reason: null });
  });

  it('refuses when the saved choice is off', () => {
    saveChoice(false);

    expect(answer()).toEqual({ enabled: false, reason: 'user-disabled' });
  });

  it('refuses when no choice has been saved', () => {
    expect(answer()).toEqual({ enabled: false, reason: 'user-disabled' });
  });

  it('does not let ALLOW_ERROR_MONITORING=true turn reporting on', () => {
    process.env.ALLOW_ERROR_MONITORING = 'true';

    expect(answer()).toEqual({ enabled: false, reason: 'user-disabled' });
  });

  it('refuses under the fleet kill switches, even with the saved choice on', () => {
    saveChoice(true);

    process.env.CI_TELEMETRY = 'off';
    expect(answer()).toEqual({ enabled: false, reason: 'opt-out' });

    delete process.env.CI_TELEMETRY;
    process.env.CI_LOCAL_ONLY = 'true';
    expect(answer()).toEqual({ enabled: false, reason: 'local-only' });
  });

  it('never answers no-dsn: the browser and desktop shell carry their own', () => {
    saveChoice(true);
    delete process.env.SENTRY_DSN;

    expect(answer()).toEqual({ enabled: true, reason: null });
  });

  it('never leaks the DSN', () => {
    saveChoice(true);
    process.env.SENTRY_DSN = 'https://public@o1.ingest.sentry.io/2';

    const body = JSON.stringify(answer());

    expect(body).not.toContain('sentry.io');
    expect(Object.keys(answer()).sort()).toEqual(['enabled', 'reason']);
  });

  it('answers off once a saved choice is damaged mid-run and the cache has lapsed', () => {
    vi.useFakeTimers();
    saveChoice(true);
    expect(answer()).toEqual({ enabled: true, reason: null });

    fs.writeFileSync(consentFile.path, '{"allowErrorMonitoring": tr');

    // Inside the cache window the answer still holds the choice read a moment ago.
    expect(answer()).toEqual({ enabled: true, reason: null });

    vi.advanceTimersByTime(CONSENT_CACHE_TTL_MS);
    expect(answer()).toEqual({ enabled: false, reason: 'settings-unreadable' });
  });

  it('answers off when a saved choice vanishes mid-run', () => {
    vi.useFakeTimers();
    saveChoice(true);
    expect(answer()).toEqual({ enabled: true, reason: null });

    fs.rmSync(consentFile.path);
    vi.advanceTimersByTime(CONSENT_CACHE_TTL_MS);

    expect(answer()).toEqual({ enabled: false, reason: 'settings-unreadable' });
  });
});
