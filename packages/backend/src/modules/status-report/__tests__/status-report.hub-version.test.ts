import { afterEach, describe, expect, it, vi } from 'vitest';
import type { HardwareInspectorService } from '../../inference/hardware-inspector.service';
import type { SystemInspectorService } from '../../system/system-inspector.service';
import { StatusReportService } from '../status-report.service';

/**
 * The Hub version `buildReport` writes. The service reads the image stamp when it is constructed,
 * so each call builds a fresh one after the test has set the environment. The other services
 * reject, which costs only their own sections.
 */
async function reportedHubVersion(): Promise<string | null> {
  const unread = new Proxy({}, { get: () => vi.fn().mockRejectedValue(new Error('not in this test')) });
  const hardware: Pick<HardwareInspectorService, 'getProfile'> = { getProfile: vi.fn().mockResolvedValue({ tier: 'cpu-only' }) };
  const systemInspector: Pick<SystemInspectorService, 'getSystemHealth'> = { getSystemHealth: vi.fn().mockResolvedValue({}) };
  const service = new StatusReportService(
    { warn: vi.fn() } as never,
    unread as never,
    hardware as never,
    unread as never,
    unread as never,
    unread as never,
    systemInspector as never,
    unread as never,
  );
  return (await service.buildReport(new Date('2026-12-03T00:00:00.000Z'))).hubVersion;
}

describe('the status report Hub version', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("names the version the image was built as, not the env file's older CI_HUB_VERSION", async () => {
    vi.stubEnv('CI_HUB_BUILD_VERSION', '0.3.18');
    vi.stubEnv('CI_HUB_VERSION', '0.3.17');

    expect(await reportedHubVersion()).toBe('0.3.18');
  });

  it('falls back to the env file for an image with no build stamp', async () => {
    vi.stubEnv('CI_HUB_BUILD_VERSION', '');
    vi.stubEnv('CI_HUB_VERSION', '0.3.17');

    expect(await reportedHubVersion()).toBe('0.3.17');
  });
});
