// spec/pool/index.md, "Fail closed when local and pool backends are down and cloud fallback is off"
// spec/pool/index.md, "Unverified LAN discoveries and unreachable or disabled peers never receive work"

// Runs under the frontend's vitest, like every other `*.test.ts` here.
import assert from 'node:assert/strict';

import { test } from 'vitest';
import {
  isServablePeer,
  isUnverifiedCandidate,
  mergePoolModels,
  type DiscoverablePoolPeer,
  type PoolPeer,
  type PoolStatus,
} from '../../helpers/hub-pool-shared.ts';
import {
  assessReadiness,
  canUnpair,
  chooseInitialStep,
  classifyPairFailure,
  countPoolModels,
  needsPolling,
  peerProgress,
  poolInvitation,
  selectPairable,
  type TailscaleSetupStatus,
} from './pool-setup-model.ts';

function makePeer(overrides: Partial<PoolPeer> = {}): PoolPeer {
  return {
    id: 'peer-1',
    nodeFqdn: 'peer-1.example.ts.net',
    displayName: 'Peer One',
    direction: 'outbound',
    status: 'connected',
    enabled: true,
    consecutiveFailures: 0,
    probeFailure: null,
    lastSeenAt: '2026-10-01T10:00:00.000Z',
    lastCapabilities: {
      hardwareTier: 'high',
      updatedAt: '2026-10-01T10:00:00.000Z',
      backends: [{ type: 'ollama', healthy: true, modelsLoaded: ['qwen3:8b'] }],
    },
    inFlightRequests: 0,
    ...overrides,
  };
}

function makePoolStatus(overrides: Partial<PoolStatus> = {}): PoolStatus {
  return {
    enabled: true,
    disabledBy: null,
    directions: {
      outbound: { enabled: true, disabledBy: null },
      inbound: { enabled: true, disabledBy: null },
    },
    reason: 'active',
    routingActive: true,
    settings: {
      poolEnabled: true,
      poolOutboundEnabled: true,
      poolInboundEnabled: true,
      poolLocalAffinity: 0.7,
      poolHealthPollSeconds: 15,
      poolRequireSignedPeers: false,
    },
    tailscaleAdminApiConfigured: false,
    localNode: {
      nodeFqdn: 'hub-local.example.ts.net',
      tailnet: 'example.ts.net',
      tailscaleConnected: true,
      inFlightRequests: 0,
      hardwareTier: 'high',
      backends: [{ type: 'ollama', healthy: true, modelsLoaded: ['llama3.2:3b'] }],
      capabilitiesError: null,
    },
    peers: [],
    peerCounts: { total: 0, connected: 0, pending: 0, unreachable: 0, disabled: 0 },
    routing: { recorded: 0, capacity: 100, served: 0, failed: 0, failovers: 0, lastAt: null },
    ...overrides,
  };
}

function makeTailscale(overrides: Partial<TailscaleSetupStatus> = {}): TailscaleSetupStatus {
  return {
    installed: true,
    connected: true,
    nodeFqdn: 'hub-local.example.ts.net',
    hostname: 'hub-local',
    httpsAvailable: true,
    servePermission: { denied: false },
    peers: [],
    ...overrides,
  };
}

test('assessReadiness fails closed when pooling or Tailscale prerequisites are missing', () => {
  const missingTs = assessReadiness({ ts: undefined, pool: makePoolStatus() });
  assert.equal(missingTs.level, 'blocked');
  assert.equal(missingTs.checks.find((c) => c.id === 'tailscale')?.state, 'blocked');

  const envDisabled = assessReadiness({
    ts: makeTailscale(),
    pool: makePoolStatus({ enabled: false, disabledBy: 'env' }),
  });
  assert.equal(envDisabled.level, 'blocked');
  assert.equal(envDisabled.checks.find((c) => c.id === 'pooling')?.action, undefined);

  const outboundOff = assessReadiness({
    ts: makeTailscale({ httpsAvailable: false }),
    pool: makePoolStatus({
      directions: {
        outbound: { enabled: false, disabledBy: null },
        inbound: { enabled: true, disabledBy: null },
      },
    }),
  });
  assert.equal(outboundOff.level, 'warn');
  assert.equal(chooseInitialStep({ peerCount: 0, readiness: outboundOff }), 'ready');
  assert.equal(chooseInitialStep({ peerCount: 1, readiness: missingTs }), 'approve');
});

test('selectPairable excludes unverified mDNS and verified=false candidates', () => {
  const portalCandidate: DiscoverablePoolPeer = {
    tailscaleDeviceId: 'd1',
    nodeFqdn: 'hub-a.example.ts.net',
    hostname: 'hub-a',
    source: 'portal',
    verified: true,
  };
  const mdnsCandidate: DiscoverablePoolPeer = {
    tailscaleDeviceId: 'd2',
    nodeFqdn: 'mdns.example.ts.net',
    hostname: 'mdns',
    source: 'mdns',
    address: '192.0.2.10:443',
  };
  const unverifiedCandidate: DiscoverablePoolPeer = {
    tailscaleDeviceId: 'd3',
    nodeFqdn: 'unverified.example.ts.net',
    hostname: 'unverified',
    verified: false,
  };

  const { pairable, unverifiedCount } = selectPairable([portalCandidate, mdnsCandidate, unverifiedCandidate]);
  assert.deepEqual(
    pairable.map((d) => d.nodeFqdn),
    ['hub-a.example.ts.net'],
  );
  assert.equal(unverifiedCount, 2);
  assert.equal(isUnverifiedCandidate(portalCandidate), false);
  assert.equal(isUnverifiedCandidate(mdnsCandidate), true);
  assert.equal(isUnverifiedCandidate(unverifiedCandidate), true);
});

test('mergePoolModels and countPoolModels exclude unreachable peers, disabled peers, and unhealthy backends', () => {
  const connectedHealthy = makePeer({ id: 'p-ok' });
  const unreachablePeer = makePeer({
    id: 'p-down',
    nodeFqdn: 'down.example.ts.net',
    status: 'unreachable',
    lastCapabilities: {
      hardwareTier: 'high',
      updatedAt: '2026-10-01T10:00:00.000Z',
      backends: [{ type: 'ollama', healthy: true, modelsLoaded: ['stale-only'] }],
    },
  });
  const disabledPeer = makePeer({
    id: 'p-off',
    nodeFqdn: 'off.example.ts.net',
    enabled: false,
    lastCapabilities: {
      hardwareTier: 'high',
      updatedAt: '2026-10-01T10:00:00.000Z',
      backends: [{ type: 'ollama', healthy: true, modelsLoaded: ['disabled-only'] }],
    },
  });
  const unhealthyBackendPeer = makePeer({
    id: 'p-bad-backend',
    nodeFqdn: 'bad-backend.example.ts.net',
    lastCapabilities: {
      hardwareTier: 'high',
      updatedAt: '2026-10-01T10:00:00.000Z',
      backends: [{ type: 'vllm', healthy: false, modelsLoaded: ['down-model'] }],
    },
  });

  assert.equal(isServablePeer(connectedHealthy), true);
  assert.equal(isServablePeer(unreachablePeer), false);
  assert.equal(isServablePeer(disabledPeer), false);

  const status = makePoolStatus({
    peers: [connectedHealthy, unreachablePeer, disabledPeer, unhealthyBackendPeer],
  });
  const merged = mergePoolModels(status, 'local');
  assert.deepEqual(merged, [
    { model: 'llama3.2:3b', nodes: ['local'] },
    { model: 'qwen3:8b', nodes: ['Peer One'] },
  ]);
  assert.equal(countPoolModels(status), 2);
});

test('peerProgress, needsPolling, classifyPairFailure, and poolInvitation enforce fail-closed states', () => {
  const halfPaired = makePeer({
    direction: 'inbound',
    status: 'connected',
    lastSeenAt: null,
    lastCapabilities: null,
    consecutiveFailures: 2,
    probeFailure: { kind: 'unreachable', action: null, httpStatus: 403 },
  });
  const unauthorized = makePeer({
    status: 'unreachable',
    probeFailure: { kind: 'unauthorized', action: 'Re-pair', httpStatus: 401 },
  });
  const pendingInbound = makePeer({
    id: 'p-in',
    direction: 'inbound',
    status: 'pending',
    displayName: 'Untrusted Self-Chosen Name',
  });

  assert.equal(peerProgress(halfPaired), 'half_paired');
  assert.equal(peerProgress(unauthorized), 'needs_credentials');
  assert.equal(canUnpair('half_paired'), true);
  assert.equal(canUnpair('unreachable'), false);

  assert.equal(needsPolling(makePoolStatus({ peers: [halfPaired, unauthorized] })), false);
  assert.equal(needsPolling(makePoolStatus({ peers: [pendingInbound] })), true);

  assert.equal(classifyPairFailure(400, 'HUB_POOL_PAIR_ERROR_PIN_REFUSED'), 'pin');
  assert.equal(classifyPairFailure(400, 'invalid name'), 'invalid');
  assert.equal(classifyPairFailure(409), 'already');
  assert.equal(classifyPairFailure(502), 'unreachable');

  assert.deepEqual(poolInvitation({ registered: false, demoMode: false, dismissed: true, status: makePoolStatus({ peers: [pendingInbound] }) }), {
    kind: 'review',
    requests: [{ id: 'p-in', label: 'peer-1.example.ts.net' }],
  });
  assert.deepEqual(poolInvitation({ registered: true, demoMode: true, dismissed: false, status: makePoolStatus({ peers: [pendingInbound] }) }), {
    kind: 'none',
  });
});
