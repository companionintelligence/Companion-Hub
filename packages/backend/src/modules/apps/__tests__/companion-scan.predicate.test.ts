import { describe, expect, it } from 'vitest';
import { COMPANION_SCAN_APP_ID, isCompanionScanApp } from '../companion-scan.predicate';

/** An installed app as the Hub records it: the URN is `<appName>:<appStoreSlug>`, the only thing read. */
const installed = (urn: string | undefined) => ({ urn: urn as never });

/**
 * The edge lets a device app's Portal token through to Companion Scan, and a CORS preflight too, so
 * what counts as Scan has to rest on install provenance (the URN the Hub recorded), never on a
 * manifest field any third-party app can declare.
 */
describe('isCompanionScanApp', () => {
  it('names the marketplace slug of Companion Scan', () => {
    expect(COMPANION_SCAN_APP_ID).toBe('ci-web-xr-scan');
  });

  it('accepts ci-web-xr-scan installed from the official ci-marketplace store', () => {
    expect(isCompanionScanApp(installed('ci-web-xr-scan:ci-marketplace'))).toBe(true);
  });

  it('requires BOTH the app directory AND official-store provenance', () => {
    expect(isCompanionScanApp(installed('ci-web-xr-scan:third-party'))).toBe(false); // squatter store
    expect(isCompanionScanApp(installed('ci-web-xr-scan:_user'))).toBe(false); // a custom app
    expect(isCompanionScanApp(installed('ci-memory:ci-marketplace'))).toBe(false); // official, but Memory
    expect(isCompanionScanApp(installed('ci-webxr-time-machine:ci-marketplace'))).toBe(false); // official, another Spatial app
  });

  it('matches the slug exactly, not a name that contains or resembles it', () => {
    for (const appName of ['ci-web-xr-scan-2', 'xci-web-xr-scan', 'CI-Web-XR-Scan', 'ci-web-xr-scan ']) {
      expect(isCompanionScanApp(installed(`${appName}:ci-marketplace`)), appName).toBe(false);
    }
  });

  it('rejects malformed or missing URNs instead of throwing', () => {
    expect(isCompanionScanApp(installed('ci-web-xr-scan'))).toBe(false);
    expect(isCompanionScanApp(installed(':ci-marketplace'))).toBe(false);
    expect(isCompanionScanApp(installed(''))).toBe(false);
    expect(isCompanionScanApp(installed(undefined))).toBe(false);
  });
});
