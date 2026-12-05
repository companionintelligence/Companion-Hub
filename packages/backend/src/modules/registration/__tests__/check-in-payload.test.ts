import { describe, expect, it } from 'vitest';
import { buildCheckInPayload, type CheckInFacts } from '../check-in-payload';
import type { HostResources } from '../../../common/helpers/host-resources';

/**
 * These tests are the wire contract, not implementation detail.
 *
 * Portal reads this body to answer "is my stuff working?" for a whole org, so the expensive
 * mistake here is not a missing field — it is a *present* field asserting something the Hub does
 * not actually know. Every case below therefore pins an omission: absent means "no report this
 * time, keep what you have", never "the value is gone".
 */
describe('buildCheckInPayload', () => {
  it('always carries the device id and the provisioning phase', () => {
    // The phase is held in memory and never unknown, so it is the one field beyond `device_id`
    // that is unconditional — and it is what turns "last seen four minutes ago" into a reason.
    expect(buildCheckInPayload({ deviceId: 'device-1', phase: 'publicly_ready' })).toEqual({
      device_id: 'device-1',
      phase: 'publicly_ready',
    });
  });

  /*
   * `tunnel_unreachable`, NOT `tunnel_token_missing`, and the difference is
   * reachability rather than taste.
   *
   * A check-in only happens inside `validateRegistrationWithCloud`, which
   * returns at its own `if (!this.hasTunnelToken())` guard — setting
   * `degraded` / `tunnel_token_missing` — BEFORE it ever posts. So that pairing
   * cannot appear on the wire, and a test asserting it would be pinning a state
   * Portal can never observe.
   *
   * `degraded` itself is reachable: `isOperational('degraded')` is true, so a
   * Hub degraded elsewhere still checks in. `tunnel_unreachable` is set on the
   * health path outside this function and survives to the next check-in, which
   * makes it the honest example.
   */
  it('reports degraded reasons alongside a degraded phase', () => {
    const payload = buildCheckInPayload({
      deviceId: 'device-1',
      phase: 'degraded',
      degradedReasons: ['tunnel_unreachable'],
    });

    expect(payload.degraded_reasons).toEqual(['tunnel_unreachable']);
  });

  it('drops degraded reasons when the phase is not degraded, so a cleared fault cannot linger', () => {
    // `setPhase` already clears reasons on recovery; this mirrors `buildRegistrationStatus` so a
    // caller that hands over stale reasons cannot make a healthy Hub look broken at Portal.
    const payload = buildCheckInPayload({
      deviceId: 'device-1',
      phase: 'publicly_ready',
      degradedReasons: ['tunnel_unreachable'],
    });

    expect(payload).not.toHaveProperty('degraded_reasons');
  });

  it('omits an empty degraded-reason list rather than sending "degraded, no reason"', () => {
    const payload = buildCheckInPayload({ deviceId: 'device-1', phase: 'degraded', degradedReasons: [] });

    expect(payload).not.toHaveProperty('degraded_reasons');
  });

  it('copies the degraded reasons so a later mutation of the service array cannot reach the wire', () => {
    const reasons: ('tunnel_unreachable' | 'cloud_validation_failed')[] = ['tunnel_unreachable'];
    const payload = buildCheckInPayload({ deviceId: 'device-1', phase: 'degraded', degradedReasons: reasons });

    reasons.push('cloud_validation_failed');

    expect(payload.degraded_reasons).toEqual(['tunnel_unreachable']);
  });

  it('reports a conclusive tunnel health', () => {
    expect(buildCheckInPayload({ deviceId: 'device-1', phase: 'locally_ready', tunnelHealth: 'down' }).tunnel_health).toBe('down');
    expect(buildCheckInPayload({ deviceId: 'device-1', phase: 'locally_ready', tunnelHealth: 'disabled' }).tunnel_health).toBe('disabled');
  });

  it('omits an unknown tunnel health, because a cold Hub has not probed its own route yet', () => {
    // `getHealth()` answers `unknown` until its first background probe lands — which is exactly
    // the state of the Hub that sends the first check-in after a boot. Sending it would give
    // Portal a fourth state to render for a tunnel nobody has measured.
    const payload = buildCheckInPayload({ deviceId: 'device-1', phase: 'locally_ready', tunnelHealth: 'unknown' });

    expect(payload).not.toHaveProperty('tunnel_health');
  });

  it('omits tunnel health entirely when nothing produced a reading', () => {
    expect(buildCheckInPayload({ deviceId: 'device-1', phase: 'locally_ready', tunnelHealth: null })).not.toHaveProperty('tunnel_health');
    expect(buildCheckInPayload({ deviceId: 'device-1', phase: 'locally_ready' })).not.toHaveProperty('tunnel_health');
  });

  it('reports tailscale connectivity in both directions when the daemon actually answered', () => {
    expect(buildCheckInPayload({ deviceId: 'device-1', phase: 'locally_ready', tailscaleConnected: true }).tailscale_connected).toBe(true);
    // A real `false` is a genuine fact and belongs on the wire; only a non-answer is dropped.
    expect(buildCheckInPayload({ deviceId: 'device-1', phase: 'locally_ready', tailscaleConnected: false }).tailscale_connected).toBe(false);
  });

  it('omits tailscale connectivity when the daemon gave no answer, rather than claiming disconnected', () => {
    // A Hub that does not use Tailscale at all, and a Hub whose daemon is briefly wedged, both
    // land here. Reporting `false` for either would look like a fault that does not exist.
    expect(buildCheckInPayload({ deviceId: 'device-1', phase: 'locally_ready', tailscaleConnected: null })).not.toHaveProperty('tailscale_connected');
    expect(buildCheckInPayload({ deviceId: 'device-1', phase: 'locally_ready' })).not.toHaveProperty('tailscale_connected');
  });

  it("reports the version the image was built as, over the env file's older CI_HUB_VERSION", () => {
    // `cihub pool update` repins the image and leaves CI_HUB_VERSION alone, so after an update the
    // env file can still name the build before. The stamp is the build that is running.
    const stamped = { deviceId: 'device-1', phase: 'locally_ready' as const, buildVersion: '0.3.18' };
    expect(buildCheckInPayload({ ...stamped, hubVersion: '0.3.17' }).hub_version).toBe('0.3.18');
    expect(buildCheckInPayload(stamped).hub_version).toBe('0.3.18');
  });

  it('falls back to CI_HUB_VERSION for an image with no build stamp, and omits a version neither gives', () => {
    const unstamped = { deviceId: 'device-1', phase: 'locally_ready' as const };
    expect(buildCheckInPayload({ ...unstamped, hubVersion: '0.2.67' }).hub_version).toBe('0.2.67');
    expect(buildCheckInPayload({ ...unstamped, buildVersion: null, hubVersion: '0.2.67' }).hub_version).toBe('0.2.67');
    expect(buildCheckInPayload({ ...unstamped, buildVersion: '', hubVersion: '0.2.67' }).hub_version).toBe('0.2.67');
    expect(buildCheckInPayload({ ...unstamped, buildVersion: '', hubVersion: '' })).not.toHaveProperty('hub_version');
    expect(buildCheckInPayload(unstamped)).not.toHaveProperty('hub_version');
  });

  it('keeps the existing tailscale_dns behaviour unchanged', () => {
    expect(buildCheckInPayload({ deviceId: 'device-1', phase: 'locally_ready', nodeFqdn: 'hub.tailnet.ts.net' }).tailscale_dns).toBe(
      'hub.tailnet.ts.net',
    );
    expect(buildCheckInPayload({ deviceId: 'device-1', phase: 'locally_ready', nodeFqdn: null })).not.toHaveProperty('tailscale_dns');
  });

  it("reports the host's system with exactly the platform, name and version Portal stores", () => {
    const payload = buildCheckInPayload({
      deviceId: 'device-1',
      phase: 'locally_ready',
      hostOs: { platform: 'linux', name: 'Ubuntu', version: '26.04 LTS' },
    });

    expect(payload.host_os).toEqual({ platform: 'linux', name: 'Ubuntu', version: '26.04 LTS' });
  });

  it('trims the host system, and keeps a blank version, which a macOS host seen through Docker Desktop has', () => {
    expect(
      buildCheckInPayload({
        deviceId: 'device-1',
        phase: 'locally_ready',
        hostOs: { platform: ' linux ', name: ' Companion OS\n', version: ' 1.4 ' },
      }).host_os,
    ).toEqual({ platform: 'linux', name: 'Companion OS', version: '1.4' });
    expect(
      buildCheckInPayload({ deviceId: 'device-1', phase: 'locally_ready', hostOs: { platform: 'darwin', name: 'macOS', version: '' } }).host_os,
    ).toEqual({ platform: 'darwin', name: 'macOS', version: '' });
  });

  it('omits host_os when the Hub cannot tell its host from its own container', () => {
    // Inside the Hub image the obvious reading is the image's own "Alpine Linux". The inspector
    // answers null then, and the field stays off the wire so Portal keeps what it already has.
    expect(buildCheckInPayload({ deviceId: 'device-1', phase: 'locally_ready', hostOs: null })).not.toHaveProperty('host_os');
    expect(buildCheckInPayload({ deviceId: 'device-1', phase: 'locally_ready', hostOs: undefined })).not.toHaveProperty('host_os');
    expect(buildCheckInPayload({ deviceId: 'device-1', phase: 'locally_ready' })).not.toHaveProperty('host_os');
  });

  it('omits host_os rather than report a system with a blank name or platform', () => {
    expect(
      buildCheckInPayload({ deviceId: 'device-1', phase: 'locally_ready', hostOs: { platform: 'linux', name: '', version: '26.04 LTS' } }),
    ).not.toHaveProperty('host_os');
    expect(
      buildCheckInPayload({ deviceId: 'device-1', phase: 'locally_ready', hostOs: { platform: 'linux', name: '   ', version: '' } }),
    ).not.toHaveProperty('host_os');
    expect(
      buildCheckInPayload({ deviceId: 'device-1', phase: 'locally_ready', hostOs: { platform: ' ', name: 'Ubuntu', version: '' } }),
    ).not.toHaveProperty('host_os');
  });

  it('sends nothing but the device id and phase when the Hub knows nothing else', () => {
    // The floor of the contract: a Portal that predates these fields strips what it does not
    // recognise, and a Hub that cannot measure anything still makes a valid check-in.
    const payload = buildCheckInPayload({
      deviceId: 'device-1',
      phase: 'locally_ready',
      nodeFqdn: null,
      tailscaleConnected: null,
      buildVersion: null,
      hubVersion: null,
      tunnelHealth: 'unknown',
      degradedReasons: [],
      hostOs: null,
      hostResources: null,
      poolPeers: null,
    });

    expect(payload).toEqual({ device_id: 'device-1', phase: 'locally_ready' });
  });
  it('carries the push key fingerprint always, and the key itself only while undelivered', () => {
    const delivered = buildCheckInPayload({ deviceId: 'dev', phase: 'locally_ready', pushKey: { hub_push_key_prefix: 'abcdef01' } });
    expect(delivered.hub_push_key_prefix).toBe('abcdef01');
    expect(delivered).not.toHaveProperty('hub_push_key');

    const pending = buildCheckInPayload({
      deviceId: 'dev',
      phase: 'locally_ready',
      pushKey: { hub_push_key_prefix: 'abcdef01', hub_push_key: `abcdef01${'c'.repeat(56)}` },
    });
    expect(pending.hub_push_key).toBe(`abcdef01${'c'.repeat(56)}`);
  });

  it('sends nothing about the push key when it could not be prepared', () => {
    const payload = buildCheckInPayload({ deviceId: 'dev', phase: 'locally_ready', pushKey: null });
    expect(payload).not.toHaveProperty('hub_push_key_prefix');
    expect(payload).not.toHaveProperty('hub_push_key');
  });
});

describe('buildCheckInPayload host_resources', () => {
  const withResources = (hostResources: HostResources | null | undefined) =>
    buildCheckInPayload({ deviceId: 'device-1', phase: 'publicly_ready', hostResources });

  it('reports CPU, storage and GPU in the units Portal stores, rounded to what a meter shows', () => {
    const payload = withResources({
      cpu: { loadPercent: 37.6, cores: 16, model: ' AMD Ryzen 9 7950X ' },
      storage: { usedGb: 412.345, totalGb: 1863.02 },
      gpu: { name: 'NVIDIA GeForce RTX 4090', memoryTotalMb: 24564.4, memoryUsedMb: 9120.6, unifiedMemory: false },
    });

    expect(payload.host_resources).toEqual({
      cpu: { load_percent: 38, cores: 16, model: 'AMD Ryzen 9 7950X' },
      storage: { used_gb: 412.3, total_gb: 1863 },
      gpu: { name: 'NVIDIA GeForce RTX 4090', memory_total_mb: 24564, memory_used_mb: 9121, unified_memory: false },
    });
  });

  it('pulls a figure out of range back into range instead of passing it on', () => {
    expect(withResources({ cpu: { loadPercent: 140, cores: 4, model: '' } }).host_resources?.cpu?.load_percent).toBe(100);
    expect(withResources({ cpu: { loadPercent: -3, cores: 4, model: '' } }).host_resources?.cpu?.load_percent).toBe(0);
    expect(withResources({ storage: { usedGb: 600, totalGb: 500 } }).host_resources?.storage).toEqual({ used_gb: 500, total_gb: 500 });
    expect(withResources({ gpu: { name: 'Radeon', memoryTotalMb: 8192, memoryUsedMb: 9000, unifiedMemory: false } }).host_resources?.gpu).toEqual({
      name: 'Radeon',
      memory_total_mb: 8192,
      memory_used_mb: 8192,
      unified_memory: false,
    });
  });

  it('reports "no GPU" as null, which is an answer, unlike an absent gpu', () => {
    expect(withResources({ gpu: null }).host_resources).toEqual({ gpu: null });
    expect(withResources({ cpu: { loadPercent: 5, cores: 2, model: 'x' } }).host_resources).not.toHaveProperty('gpu');
  });

  it('leaves out a GPU memory figure that could not be measured, and a used figure with no total', () => {
    expect(
      withResources({ gpu: { name: 'Apple M4 Max', memoryTotalMb: 98304, memoryUsedMb: null, unifiedMemory: true } }).host_resources?.gpu,
    ).toEqual({ name: 'Apple M4 Max', memory_total_mb: 98304, unified_memory: true });
    expect(withResources({ gpu: { name: 'Intel Arc', memoryTotalMb: null, memoryUsedMb: 512, unifiedMemory: false } }).host_resources?.gpu).toEqual({
      name: 'Intel Arc',
      unified_memory: false,
    });
  });

  it('drops each part that says nothing, alone', () => {
    const payload = withResources({
      cpu: { loadPercent: Number.NaN, cores: 8, model: 'x' },
      storage: { usedGb: 10, totalGb: 0 },
      gpu: { name: '  ', memoryTotalMb: 1, memoryUsedMb: 1, unifiedMemory: false },
    });
    expect(payload).not.toHaveProperty('host_resources');

    expect(withResources({ cpu: { loadPercent: 20, cores: 0, model: 'x' }, storage: { usedGb: 1, totalGb: 2 } }).host_resources).toEqual({
      storage: { used_gb: 1, total_gb: 2 },
    });
  });

  it('omits host_resources when no reading was taken', () => {
    expect(withResources(null)).not.toHaveProperty('host_resources');
    expect(withResources(undefined)).not.toHaveProperty('host_resources');
    expect(withResources({})).not.toHaveProperty('host_resources');
  });

  it('caps a CPU or GPU name at 120 characters, and leaves a blank CPU model out', () => {
    const long = 'x'.repeat(300);
    const payload = withResources({
      cpu: { loadPercent: 1, cores: 1, model: '   ' },
      gpu: { name: long, memoryTotalMb: null, memoryUsedMb: null, unifiedMemory: false },
    });
    expect(payload.host_resources?.cpu).toEqual({ load_percent: 1, cores: 1 });
    expect(payload.host_resources?.gpu?.name).toHaveLength(120);
  });
});

describe('buildCheckInPayload pool_peers', () => {
  const withPool = (poolPeers: CheckInFacts['poolPeers']) => buildCheckInPayload({ deviceId: 'device-1', phase: 'locally_ready', poolPeers });

  it('names each pooled peer by its Portal device id, with whether this Hub reaches it', () => {
    const payload = withPool([
      { deviceId: 'peer-a', reachable: true },
      { deviceId: 'peer-b', reachable: false },
    ]);

    expect(payload.pool_peers).toEqual([
      { device_id: 'peer-a', reachable: true },
      { device_id: 'peer-b', reachable: false },
    ]);
  });

  it('copies the id and reach alone, so nothing else a reader holds about a peer reaches the wire', () => {
    const entry = { deviceId: 'peer-a', reachable: true, nodeFqdn: 'peer-a.example-tailnet.ts.net' };

    expect(withPool([entry]).pool_peers).toStrictEqual([{ device_id: 'peer-a', reachable: true }]);
  });

  it('sends an empty list, which says this Hub is pooled with nobody', () => {
    expect(withPool([]).pool_peers).toEqual([]);
  });

  it('omits pool_peers when the pool could not be established, so Portal keeps what it has', () => {
    expect(withPool(null)).not.toHaveProperty('pool_peers');
    expect(withPool(undefined)).not.toHaveProperty('pool_peers');
  });

  it('sends no more entries than Portal keeps', () => {
    const many = Array.from({ length: 70 }, (_, index) => ({ deviceId: `peer-${index}`, reachable: true }));

    expect(withPool(many).pool_peers).toHaveLength(64);
  });
});
