import { ForbiddenException, ServiceUnavailableException } from '@nestjs/common';
import { GUARDS_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { mock, type MockProxy } from 'vitest-mock-extended';
import type { Request, Response } from 'express';
import type { HubPoolPeer } from '@/core/database/drizzle/types';
import { ConfigurationService } from '@/core/config/configuration.service';
import { TailscaleService } from '@/modules/tailscale/tailscale.service';
import { HubPoolPeerService } from '../hub-pool-peer.service';
import { HubPoolRoutingLogService } from '../hub-pool-routing-log.service';
import { PoolProxyService } from '../hub-pool-proxy.service';
import { HubPoolDiscoveryService } from '../hub-pool-discovery.service';
import { HubPoolPinService } from '../hub-pool-pin.service';
import { HubPoolController } from '../hub-pool.controller';
import type { ModuleRef } from '@nestjs/core';
import { INFERENCE_ENV_REFRESHER } from '@/common/helpers/inference-env-refresh';
import type { PoolStatus } from '../hub-pool.types';
import { InferenceAccessGuard } from '@/modules/auth/inference-access.guard';
import { PoolPeerGuard } from '../guards/pool-peer.guard';
import { PoolPeerTransportGuard } from '../guards/pool-peer-transport.guard';
import { generatePoolKeyPair, keySetFingerprint } from '../hub-pool-peer-auth';

function poolStatus(overrides: Partial<PoolStatus> = {}): PoolStatus {
  return {
    enabled: true,
    disabledBy: null,
    reason: 'no_peers',
    routingActive: false,
    directions: { outbound: { enabled: true, disabledBy: null }, inbound: { enabled: true, disabledBy: null } },
    settings: {
      poolEnabled: true,
      poolOutboundEnabled: true,
      poolInboundEnabled: true,
      poolLocalAffinity: 1,
      poolHealthPollSeconds: 30,
      poolPins: [],
      poolPressureWeight: 0,
    },
    tailscaleAdminApiConfigured: false,
    localNode: {
      nodeFqdn: 'self-hub.example-tailnet.ts.net',
      tailnet: 'example-tailnet.ts.net',
      tailscaleConnected: true,
      inFlightRequests: 0,
      hardwareTier: 'high',
      backends: [],
      capabilitiesError: null,
    },
    peers: [],
    peerCounts: { total: 0, connected: 0, pending: 0, unreachable: 0, disabled: 0 },
    pins: [],
    ...overrides,
  };
}

/** The guard-resolved row a peer-facing handler reads, plus the header the caller supplied. */
function peerRequest(peer: Partial<HubPoolPeer> | undefined, headers: Record<string, string> = {}): Request {
  return {
    poolPeer: peer,
    header: (name: string) => headers[name.toLowerCase()],
  } as unknown as Request;
}

function mockResponse(): Response {
  const res = { status: vi.fn(), json: vi.fn() } as unknown as Response;
  vi.mocked(res.status).mockReturnValue(res);
  return res;
}

describe('HubPoolController', () => {
  let peerService: MockProxy<HubPoolPeerService>;
  let proxyService: MockProxy<PoolProxyService>;
  let configuration: MockProxy<ConfigurationService>;
  let routingLog: HubPoolRoutingLogService;
  let discoveryService: MockProxy<HubPoolDiscoveryService>;
  let pinService: MockProxy<HubPoolPinService>;
  let controller: HubPoolController;

  beforeEach(() => {
    peerService = mock<HubPoolPeerService>();
    proxyService = mock<PoolProxyService>();
    configuration = mock<ConfigurationService>();
    // The default for every test that is not about the switches: this node serves the caller.
    peerService.inboundRefusal.mockReturnValue(null);
    routingLog = new HubPoolRoutingLogService();
    discoveryService = mock<HubPoolDiscoveryService>();
    pinService = mock<HubPoolPinService>();
    controller = new HubPoolController(peerService, proxyService, mock<TailscaleService>(), configuration, routingLog, discoveryService, pinService);
  });

  describe('manual peer entry', () => {
    it('serves only named candidates — an address has no name to offer', async () => {
      // The discoverable list is consumed by handing `nodeFqdn` to `peers/pair`, so every entry has
      // to have one. A probed address does not: `/identify` discloses no name. Those are paired with
      // through the address form of `peers/pair` instead.
      discoveryService.listDiscoverableNodes.mockResolvedValue([
        { tailscaleDeviceId: 'ts-1', nodeFqdn: 'remote.tailxyz.ts.net', hostname: 'remote' },
      ]);

      const result = await controller.listDiscoverable();

      expect(result).toEqual([{ tailscaleDeviceId: 'ts-1', nodeFqdn: 'remote.tailxyz.ts.net', hostname: 'remote' }]);
      expect(peerService.listDiscoverableDevices).not.toHaveBeenCalled();
    });

    it('probes an operator-typed address and reports reachability and protocol, not a name', async () => {
      discoveryService.probeAddress.mockResolvedValue({
        address: '192.168.1.42',
        isCiHub: true,
        poolProtocol: 2,
        pairable: true,
        reason: null,
      });

      const result = await controller.probePeerAddress({ address: '192.168.1.42' });

      expect(discoveryService.probeAddress).toHaveBeenCalledWith('192.168.1.42');
      expect(result).toEqual({ address: '192.168.1.42', isCiHub: true, poolProtocol: 2, pairable: true, reason: null });
    });

    it('pairs by address through the PIN-gated exchange, which is what learns the name', async () => {
      discoveryService.pairAtAddress.mockResolvedValue({ nodeFqdn: 'lan-box.tailxyz.ts.net' } as never);

      await controller.pairPeer({ address: '192.168.1.42:5002', pin: '123456', displayName: 'LAN box' } as never);

      expect(discoveryService.pairAtAddress).toHaveBeenCalledWith('192.168.1.42:5002', 'LAN box', '123456');
      expect(peerService.initiatePairing).not.toHaveBeenCalled();
    });

    it('leaves the by-name pairing path exactly as it was', async () => {
      peerService.initiatePairing.mockResolvedValue({ nodeFqdn: 'lan-box.tailxyz.ts.net' } as never);

      await controller.pairPeer({ nodeFqdn: 'lan-box.tailxyz.ts.net' } as never);

      // Third argument is the optional pairing PIN (Group C); a by-name pairing need not supply one.
      expect(peerService.initiatePairing).toHaveBeenCalledWith('lan-box.tailxyz.ts.net', undefined, undefined);
      expect(discoveryService.pairAtAddress).not.toHaveBeenCalled();
    });
  });

  describe('GET status', () => {
    it('answers the whole operator question in one payload, routing summary included', async () => {
      peerService.getPoolStatus.mockResolvedValue(poolStatus({ reason: 'active', routingActive: true }));
      routingLog.record({
        at: new Date().toISOString(),
        direction: 'outbound',
        path: '/v1/chat/completions',
        model: 'llama3.2:3b',
        node: 'local',
        peerId: null,
        backend: 'ollama',
        candidates: 2,
        attempt: 1,
        failedOverFrom: [],
        outcome: 'served',
        status: 200,
        durationMs: 8,
        usage: null,
      });

      const status = await controller.poolStatus();

      expect(status).toMatchObject({ reason: 'active', routingActive: true });
      expect(status.routing).toMatchObject({ recorded: 1, served: 1, failed: 0, failovers: 0 });
    });
  });

  describe('GET peers', () => {
    it('carries each row’s key fingerprint, so the CLI can show it before an approval', async () => {
      const { publicKey, mlDsaPublicKey } = generatePoolKeyPair();
      peerService.listPeers.mockResolvedValue([
        { id: 'unpinned', nodeFqdn: 'hub-b.example-tailnet.ts.net', peerPublicKey: null } as HubPoolPeer,
        { id: 'pinned', nodeFqdn: 'hub-c.example-tailnet.ts.net', peerPublicKey: publicKey, peerMlDsaPublicKey: mlDsaPublicKey } as HubPoolPeer,
      ]);

      const rows = await controller.listPeers();

      // No key pinned (a request that carried no PIN) reads as null, never as an empty string.
      expect(rows[0]?.peerKeyFingerprint).toBeNull();
      // The same value `/pool/status` reports, in the colon-separated form an operator compares.
      expect(rows[1]?.peerKeyFingerprint).toBe(keySetFingerprint({ publicKey, mlDsaPublicKey }));
      // The fingerprint covers the ML-DSA-65 key, so the 2.6 kB key itself stays off the polled list.
      expect(rows[1]).not.toHaveProperty('peerMlDsaPublicKey');
      expect(rows[1]?.peerKeyFingerprint).toMatch(/^[0-9a-f]{2}(:[0-9a-f]{2}){7}$/);
    });
  });

  describe('settings', () => {
    it('reads the persisted preferences without touching the peer table', async () => {
      const stored = {
        poolEnabled: false,
        poolOutboundEnabled: true,
        poolInboundEnabled: false,
        poolLocalAffinity: 3,
        poolHealthPollSeconds: 45,
        poolPressureWeight: 0,
      };
      configuration.getHubPoolPreferences.mockReturnValue(stored);

      await expect(controller.getPoolSettings()).resolves.toEqual(stored);
    });

    it('passes a partial PATCH straight through, so an omitted field stays unchanged', async () => {
      configuration.setHubPoolPreferences.mockResolvedValue({
        poolEnabled: true,
        poolOutboundEnabled: true,
        poolInboundEnabled: true,
        poolLocalAffinity: 0,
        poolHealthPollSeconds: 30,
        poolPressureWeight: 0,
      });

      await controller.updatePoolSettings({ poolLocalAffinity: 0 });

      expect(configuration.setHubPoolPreferences).toHaveBeenCalledWith({ poolLocalAffinity: 0 });
    });

    it('round-trips a single directional switch without resending the rest', async () => {
      configuration.setHubPoolPreferences.mockResolvedValue({
        poolEnabled: true,
        poolOutboundEnabled: true,
        poolInboundEnabled: false,
        poolLocalAffinity: 1,
        poolHealthPollSeconds: 30,
        poolPressureWeight: 0,
      });

      await controller.updatePoolSettings({ poolInboundEnabled: false });

      expect(configuration.setHubPoolPreferences).toHaveBeenCalledWith({ poolInboundEnabled: false });
    });

    describe('AI app refresh', () => {
      const prefs = {
        poolEnabled: true,
        poolOutboundEnabled: true,
        poolInboundEnabled: true,
        poolLocalAffinity: 1,
        poolHealthPollSeconds: 30,
        poolPressureWeight: 0,
      };
      let refresher: { requestRefresh: ReturnType<typeof vi.fn> };

      beforeEach(() => {
        refresher = { requestRefresh: vi.fn() };
        const moduleRef = { get: vi.fn((token: string) => (token === INFERENCE_ENV_REFRESHER ? refresher : undefined)) } as unknown as ModuleRef;
        controller = new HubPoolController(
          peerService,
          proxyService,
          mock<TailscaleService>(),
          configuration,
          routingLog,
          discoveryService,
          pinService,
          moduleRef,
        );
        configuration.getHubPoolPreferences.mockReturnValue(prefs as never);
      });

      it('refreshes AI apps when the master or outbound switch moves, since apps are handed models from what the pool serves', async () => {
        // This is the route Settings > Network > Hub Pool saves the switches through.
        configuration.setHubPoolPreferences.mockResolvedValue({ ...prefs, poolOutboundEnabled: false } as never);

        await controller.updatePoolSettings({ poolOutboundEnabled: false });

        expect(refresher.requestRefresh).toHaveBeenCalledWith('pool settings changed: poolOutboundEnabled');
      });

      it('leaves AI apps alone for tuning that only reorders candidates, the inbound switch, or a switch resubmitted unchanged', async () => {
        configuration.setHubPoolPreferences.mockResolvedValue({ ...prefs, poolLocalAffinity: 3, poolInboundEnabled: false } as never);
        await controller.updatePoolSettings({ poolLocalAffinity: 3, poolInboundEnabled: false });

        configuration.setHubPoolPreferences.mockResolvedValue(prefs as never);
        await controller.updatePoolSettings({ poolEnabled: true });

        expect(refresher.requestRefresh).not.toHaveBeenCalled();
      });
    });
  });

  describe('GET routing-log', () => {
    it('honours the limit and returns newest first alongside the summary', async () => {
      for (const model of ['a', 'b', 'c']) {
        routingLog.record({
          at: new Date().toISOString(),
          direction: 'outbound',
          path: '/v1/chat/completions',
          model,
          node: 'local',
          peerId: null,
          backend: 'ollama',
          candidates: 1,
          attempt: 1,
          failedOverFrom: [],
          outcome: 'served',
          status: 200,
          durationMs: 1,
        });
      }

      const result = await controller.getPoolRoutingLog({ limit: 2 });

      expect(result.entries.map((e) => e.model)).toEqual(['c', 'b']);
      expect(result.summary.recorded).toBe(3);
      // The page was cut by `limit`, and the response says so rather than looking like the whole log.
      expect(result.matched).toBe(3);
    });

    /**
     * A poller that re-read the whole ring every time could not tell a burst that overflowed it from
     * a quiet pool. `since` + `nextSince` is the cursor; the row that settles after the poller last saw
     * it `pending` must come back, because that settle is the thing the poller is waiting for.
     */
    it('returns only rows placed or changed since the cursor, including a pending row that settled', async () => {
      vi.useFakeTimers();
      try {
        vi.setSystemTime(new Date('2026-09-17T10:00:00.000Z'));
        const slow = routingLog.open({
          at: new Date().toISOString(),
          direction: 'outbound',
          path: '/v1/chat/completions',
          model: 'qwen3.6:27b',
          node: 'local',
          peerId: null,
          backend: 'ollama',
          candidates: 1,
          attempt: 1,
          failedOverFrom: [],
          pin: null,
        });
        const first = await controller.getPoolRoutingLog({});
        expect(first.nextSince).toBe('2026-09-17T10:00:00.000Z');

        vi.setSystemTime(new Date('2026-09-17T10:02:11.800Z'));
        routingLog.settle(slow, { outcome: 'served', status: 200, durationMs: 131_800 });
        const second = await controller.getPoolRoutingLog({ since: '2026-09-17T10:00:00.001Z' });

        expect(second.entries).toHaveLength(1);
        expect(second.entries[0]).toMatchObject({ id: slow.id, outcome: 'served', durationMs: 131_800 });
        expect(second.nextSince).toBe('2026-09-17T10:02:11.800Z');
        // Nothing newer: an empty page, and no cursor to move to.
        const third = await controller.getPoolRoutingLog({ since: '2026-09-17T10:02:11.801Z' });
        expect(third).toMatchObject({ entries: [], matched: 0, nextSince: null });
      } finally {
        vi.useRealTimers();
      }
    });
  });

  describe('GET capabilities', () => {
    it('refuses a peer probe outright when pooling is off, rather than answering "I have nothing"', async () => {
      // Answering emptily would be cached by the peer as this node's capabilities; a hard failure
      // is what correctly marks us unreachable to it.
      peerService.enabledState.mockReturnValue({ enabled: false, disabledBy: 'setting' });

      await expect(controller.capabilities({ poolPeer: { status: 'connected' } } as unknown as Request)).rejects.toThrow(ServiceUnavailableException);
      expect(peerService.getOwnCapabilities).not.toHaveBeenCalled();
    });

    it('refuses a peer whose row is pending, even though the guard admitted its token', async () => {
      peerService.enabledState.mockReturnValue({ enabled: true, disabledBy: null });

      // PoolPeerGuard deliberately admits a pending row so /pair/confirm can use it, so this handler
      // is the only thing standing between a half-finished pairing and this node's inventory.
      await expect(controller.capabilities(peerRequest({ status: 'pending' }))).rejects.toThrow(ForbiddenException);
      expect(peerService.getOwnCapabilities).not.toHaveBeenCalled();
    });

    /**
     * The regression that wedged core-2 and beta-max in the field.
     *
     * `unreachable` is our stale OUTBOUND opinion, not a statement about the pairing — and this
     * route is the sole way out of it. Refusing here is self-reinforcing: two nodes that strike out
     * on each other at the same time answer each other 403 forever, and every subsequent probe then
     * fails because of the refusal rather than the network.
     */
    it('serves a peer we have marked unreachable, because answering is the only way it recovers', async () => {
      peerService.enabledState.mockReturnValue({ enabled: true, disabledBy: null });

      await controller.capabilities(peerRequest({ status: 'unreachable' }));

      // Reaching the inventory at all is the assertion: the refusal branch throws before this.
      expect(peerService.getOwnCapabilities).toHaveBeenCalled();
    });

    /**
     * The asymmetry between the master switch and the two finer ones, asserted on both sides.
     * Master-off means "I have left the pool" and must keep failing the probe outright; inbound-off
     * and a per-peer disable mean "still here, not serving", and a 503 there would show a healthy
     * machine as unreachable on both dashboards and cost three polls to come back from.
     */
    it.each([
      ['inbound pooling is off', 'inbound_disabled'],
      ['this peer is disabled here', 'peer_disabled'],
    ] as const)('answers 200 with acceptingWork: false when %s', async (_label, refusal) => {
      peerService.enabledState.mockReturnValue({ enabled: true, disabledBy: null });
      peerService.inboundRefusal.mockReturnValue(refusal);

      await controller.capabilities(peerRequest({ status: 'connected' }));

      // The argument, not the return: `getOwnCapabilities(false)` is what empties the inventory and
      // sets the flag, and the peer's health poll still succeeds.
      expect(peerService.getOwnCapabilities).toHaveBeenCalledWith(false);
    });

    it('serves the real inventory when nothing is refusing', async () => {
      peerService.enabledState.mockReturnValue({ enabled: true, disabledBy: null });
      peerService.inboundRefusal.mockReturnValue(null);

      await controller.capabilities(peerRequest({ status: 'connected' }));

      expect(peerService.getOwnCapabilities).toHaveBeenCalledWith(true);
    });

    it('keeps the 503 for the master switch, ahead of any inbound refusal', async () => {
      peerService.enabledState.mockReturnValue({ enabled: false, disabledBy: 'env' });
      peerService.inboundRefusal.mockReturnValue('inbound_disabled');

      await expect(controller.capabilities(peerRequest({ status: 'connected' }))).rejects.toThrow(ServiceUnavailableException);
      expect(peerService.getOwnCapabilities).not.toHaveBeenCalled();
    });
  });

  /**
   * The peer-facing forward. It never re-enters candidate selection — that is what stops a request
   * being relayed through a third node — so everything it refuses, it has to refuse here.
   */
  describe('peer-facing local forward', () => {
    const body = { model: 'llama3.2:3b' };

    it('forwards to the backend the caller named, attributed to the peer the guard authenticated', async () => {
      const res = mockResponse();
      const peer = { nodeFqdn: 'hub-b.example-tailnet.ts.net', status: 'connected' };

      await controller.localOllamaChat(
        peerRequest(peer, { 'x-hub-pool-backend': 'ollama', 'x-hub-pool-peer': 'spoofed.example-tailnet.ts.net' }),
        body,
        res,
      );

      // The FQDN comes from the row, not the header: the routing log has to record who was
      // authenticated, not who claimed to call.
      expect(proxyService.forwardToLocalBackendAndRespond).toHaveBeenCalledWith(
        'ollama',
        '/api/chat',
        'POST',
        body,
        res,
        'hub-b.example-tailnet.ts.net',
        undefined,
        undefined,
      );
    });

    it('passes the model header through so the peer forward can be credited to a model', async () => {
      const res = mockResponse();
      const peer = { nodeFqdn: 'hub-b.example-tailnet.ts.net', status: 'connected' };

      await controller.localOllamaChat(peerRequest(peer, { 'x-hub-pool-backend': 'ollama', 'x-hub-pool-model': 'llama3.2:3b' }), body, res);

      expect(proxyService.forwardToLocalBackendAndRespond).toHaveBeenCalledWith(
        'ollama',
        '/api/chat',
        'POST',
        body,
        res,
        'hub-b.example-tailnet.ts.net',
        'llama3.2:3b',
        undefined,
      );
    });

    // A sender whose `auto` resolved to a model only this node holds asks this node to describe it;
    // without the route, OpenClaw on that sender reads the 404 as "model not found" and sends no chat.
    it('describes a model for a peer through the same guarded forward as a chat', async () => {
      const res = mockResponse();
      const peer = { nodeFqdn: 'hub-b.example-tailnet.ts.net', status: 'connected' };

      await controller.localOllamaShow(
        peerRequest(peer, { 'x-hub-pool-backend': 'ollama', 'x-hub-pool-model': 'qwen3.6:27b' }),
        { model: 'qwen3.6:27b' },
        res,
      );

      expect(proxyService.forwardToLocalBackendAndRespond).toHaveBeenCalledWith(
        'ollama',
        '/api/show',
        'POST',
        { model: 'qwen3.6:27b' },
        res,
        'hub-b.example-tailnet.ts.net',
        'qwen3.6:27b',
        // #1486's sender request id: absent here, because `describeFromPeer` opens no routing-log
        // row and so sends no id for this node's inbound row to join to.
        undefined,
      );
    });

    /**
     * The id is what joins the sender's outbound row to this node's inbound row for the same call.
     * Before it, fleet QA matched the two by time window on each Hub's own clock, which cannot tell two
     * concurrent calls for one model apart.
     */
    it('passes the sender request id through, so this node logs the same id the sender did', async () => {
      const res = mockResponse();
      const id = '0b7c2d4e-8f7a-4a51-9d0e-3c5f6a7b8c9d';

      await controller.localOllamaChat(
        peerRequest(
          { nodeFqdn: 'hub-b.example-tailnet.ts.net', status: 'connected' },
          { 'x-hub-pool-backend': 'ollama', 'x-hub-pool-request-id': id },
        ),
        body,
        res,
      );

      expect(vi.mocked(proxyService.forwardToLocalBackendAndRespond).mock.calls[0]?.[7]).toBe(id);
    });

    it.each([
      ['a value with spaces and quotes', 'id" OR "1"="1'],
      ['a value longer than 64 characters', 'a'.repeat(65)],
      ['a value with a newline that would split a log line', 'abc\nNODE forged'],
    ])('drops %s instead of writing it into the routing log', async (_label, id) => {
      await controller.localOllamaChat(
        peerRequest(
          { nodeFqdn: 'hub-b.example-tailnet.ts.net', status: 'connected' },
          { 'x-hub-pool-backend': 'ollama', 'x-hub-pool-request-id': id },
        ),
        body,
        mockResponse(),
      );

      // Undefined, so the inbound row gets a fresh id of this node's own rather than the forward failing.
      expect(vi.mocked(proxyService.forwardToLocalBackendAndRespond).mock.calls[0]?.[7]).toBeUndefined();
    });

    it('refuses a pending peer with 403 without touching a backend', async () => {
      const res = mockResponse();

      await controller.localOllamaChat(peerRequest({ nodeFqdn: 'hub-b.example-tailnet.ts.net', status: 'pending' }), body, res);

      expect(res.status).toHaveBeenCalledWith(403);
      expect(proxyService.forwardToLocalBackendAndRespond).not.toHaveBeenCalled();
    });

    /**
     * Same rule as `GET capabilities`, for the same reason plus one of its own: the sender's
     * `noteRejectedCandidate` reads 403 as "it no longer considers us paired" and drops the cached
     * capabilities of a pairing that is entirely intact. Our own stale view of the peer's health is
     * not grounds for invalidating it.
     */
    it('serves a peer we have marked unreachable, rather than invalidating a live pairing', async () => {
      const res = mockResponse();

      await controller.localOllamaChat(
        peerRequest({ nodeFqdn: 'hub-b.example-tailnet.ts.net', status: 'unreachable' }, { 'x-hub-pool-backend': 'ollama' }),
        body,
        res,
      );

      expect(res.status).not.toHaveBeenCalledWith(403);
      expect(proxyService.forwardToLocalBackendAndRespond).toHaveBeenCalled();
    });

    /**
     * 503, never 403. `shouldFailover` retries a >= 500 on the sender's next candidate, whereas
     * `noteRejectedCandidate` reads 401/403 as "this peer no longer considers us paired" and drops
     * its cached capabilities — which would make a temporary local policy decision look like a
     * broken pairing and invalidate a healthy one on every request.
     */
    it.each([
      ['inbound pooling is off', 'inbound_disabled'],
      ['the peer is disabled here', 'peer_disabled'],
    ] as const)('answers a forward with 503 when %s, so the sender fails over', async (_label, refusal) => {
      const res = mockResponse();
      peerService.inboundRefusal.mockReturnValue(refusal);

      await controller.localOllamaChat(
        peerRequest({ nodeFqdn: 'hub-b.example-tailnet.ts.net', status: 'connected' }, { 'x-hub-pool-backend': 'ollama' }),
        body,
        res,
      );

      expect(res.status).toHaveBeenCalledWith(503);
      expect(res.status).not.toHaveBeenCalledWith(403);
      expect(proxyService.forwardToLocalBackendAndRespond).not.toHaveBeenCalled();
    });

    it.each([
      ['a refusal', 'inbound_disabled' as const, 503, { nodeFqdn: 'hub-b.example-tailnet.ts.net', status: 'connected' }],
      ['an unconnected peer', null, 403, { nodeFqdn: 'hub-b.example-tailnet.ts.net', status: 'pending' }],
    ])('records %s in the routing log, so the serving side can say why a peer got nothing', async (_label, refusal, status, peer) => {
      peerService.inboundRefusal.mockReturnValue(refusal);

      await controller.localOllamaChat(
        peerRequest(peer, { 'x-hub-pool-backend': 'ollama', 'x-hub-pool-request-id': 'req-from-sender' }),
        body,
        mockResponse(),
      );

      // With the sender's id: a refusal is the other half of the sender's failover row, and the id is
      // the only thing that says which row.
      expect(proxyService.recordRefusedInboundForward).toHaveBeenCalledWith(
        expect.objectContaining({ path: '/api/chat', fromPeerFqdn: 'hub-b.example-tailnet.ts.net', status, requestId: 'req-from-sender' }),
      );
    });

    it.each([
      ['no backend header', {}],
      ['a backend this build does not have', { 'x-hub-pool-backend': 'not-a-backend' }],
      ['an empty backend header', { 'x-hub-pool-backend': '' }],
    ])('refuses %s with 400 rather than guessing an engine', async (_label, headers) => {
      const res = mockResponse();

      await controller.localOllamaChat(peerRequest({ nodeFqdn: 'hub-b.example-tailnet.ts.net', status: 'connected' }, headers), body, res);

      expect(res.status).toHaveBeenCalledWith(400);
      expect(proxyService.forwardToLocalBackendAndRespond).not.toHaveBeenCalled();
    });
  });

  describe('app-facing proxy', () => {
    it.each([
      ['/api/chat', (c: HubPoolController, b: Record<string, unknown>, r: Response) => c.proxyOllamaChat(b, r)],
      ['/api/embed', (c: HubPoolController, b: Record<string, unknown>, r: Response) => c.proxyOllamaEmbed(b, r)],
      ['/api/embeddings', (c: HubPoolController, b: Record<string, unknown>, r: Response) => c.proxyOllamaEmbeddings(b, r)],
      ['/api/generate', (c: HubPoolController, b: Record<string, unknown>, r: Response) => c.proxyOllamaGenerate(b, r)],
      ['/v1/chat/completions', (c: HubPoolController, b: Record<string, unknown>, r: Response) => c.proxyChatCompletions(b, r)],
      ['/v1/completions', (c: HubPoolController, b: Record<string, unknown>, r: Response) => c.proxyCompletions(b, r)],
      ['/v1/embeddings', (c: HubPoolController, b: Record<string, unknown>, r: Response) => c.proxyEmbeddings(b, r)],
    ])('routes %s across the pool on the body’s model', async (path, invoke) => {
      // Apps get OLLAMA_HOST pointed here as well as CI_LLM_BASE_URL, so a native missing from this
      // list is a 404 for every app on the node the moment a peer connects.
      await invoke(controller, { model: 'llama3.2:3b' }, mockResponse());

      expect(proxyService.proxyRequest).toHaveBeenCalledWith(expect.objectContaining({ path, method: 'POST', model: 'llama3.2:3b' }));
    });

    it.each(['1', '89500', '90000'])('caps non-streaming chat at the requested %s ms across the candidate walk', async (timeout) => {
      const body = { model: 'llama3.2:3b' };
      await controller.proxyChatCompletions(body, mockResponse(), 'room', timeout);
      expect(proxyService.proxyRequest).toHaveBeenCalledWith(
        expect.objectContaining({ callerBudgetMs: Number(timeout), sessionHeader: 'room', body }),
      );
    });

    it.each(['', '0', '-1', '1.5', '90s', '1e3', '90001', '100000', '10, 20', ['10', '20']])(
      'rejects an ambiguous or invalid chat timeout %j before dispatch',
      async (timeout) => {
        const res = mockResponse();
        await controller.proxyChatCompletions({ model: 'llama3.2:3b' }, res, undefined, timeout);
        expect(res.status).toHaveBeenCalledWith(400);
        expect(proxyService.proxyRequest).not.toHaveBeenCalled();
      },
    );

    it('keeps existing budgets for streaming and for clients which do not opt in', async () => {
      await controller.proxyChatCompletions({ model: 'llama3.2:3b', stream: true }, mockResponse(), undefined, '5');
      await controller.proxyChatCompletions({ model: 'llama3.2:3b', stream: false }, mockResponse());
      expect(proxyService.proxyRequest).toHaveBeenCalledTimes(2);
      for (const [request] of proxyService.proxyRequest.mock.calls) expect(request.callerBudgetMs).toBeUndefined();
    });

    it('400s a body with no model instead of ranking candidates for undefined', async () => {
      const res = mockResponse();

      await controller.proxyChatCompletions({ messages: [] }, res);

      expect(res.status).toHaveBeenCalledWith(400);
      expect(proxyService.proxyRequest).not.toHaveBeenCalled();
    });

    it.each([
      ['/api/tags', (c: HubPoolController, r: Response) => c.proxyOllamaTags(r)],
      ['/api/ps', (c: HubPoolController, r: Response) => c.proxyOllamaPs(r)],
      ['/api/version', (c: HubPoolController, r: Response) => c.proxyOllamaVersion(r)],
      ['/v1/models', (c: HubPoolController, r: Response) => c.proxyOpenAiModelsList(r)],
    ])('serves %s from this node alone, since it carries no model to route on', async (path, invoke) => {
      await invoke(controller, mockResponse());

      expect(proxyService.proxyLocalOnlyRequest).toHaveBeenCalledWith(path, 'GET', undefined, expect.anything());
      expect(proxyService.proxyRequest).not.toHaveBeenCalled();
    });

    it('SECURITY: refuses the calls that change which models the Hub has, and says so', () => {
      const res = mockResponse();

      controller.refuseModelManagement(res);

      expect(res.status).toHaveBeenCalledWith(403);
      expect(res.json).toHaveBeenCalledWith({ error: expect.stringContaining('not download, delete, change or unload') });
      expect(Reflect.getMetadata(PATH_METADATA, HubPoolController.prototype.refuseModelManagement)).toEqual(
        expect.arrayContaining(['api/pull', 'api/push', 'api/create', 'api/copy', 'api/delete', 'api/blobs/:digest']),
      );
    });

    // Regression guard for the exact failure mode in #1460: a live fleet repro found
    // `GET /api/version` and `GET /api/tags` 404ing on the pool proxy while the sibling
    // `GET /v1/models` succeeded. That can happen even with the handlers above correctly wired to
    // `proxyLocalOnlyRequest`, if the *route* itself silently moves — e.g. the controller's own
    // `@Controller('inference/pool')` prefix changes, or a method's path segment drifts. Asserting
    // the composed path directly off Nest's own route metadata (rather than only invoking the
    // handler in isolation, as the tests above do) catches that class of regression, which apps
    // reach at `http://<hub>:<API_PORT>/api/inference/pool/...` per `InferenceEndpointService`.
    it.each([
      ['proxyOllamaVersion', 'api/version'],
      ['proxyOllamaTags', 'api/tags'],
      ['proxyOpenAiModelsList', 'v1/models'],
    ] as const)('mounts %s at inference/pool/%s, not somewhere the app-facing proxy base URL cannot reach', (method, expectedPath) => {
      expect(Reflect.getMetadata(PATH_METADATA, HubPoolController)).toBe('inference/pool');
      expect(Reflect.getMetadata(PATH_METADATA, HubPoolController.prototype[method])).toBe(expectedPath);
    });
  });

  /**
   * `PoolPeerGuard` and `PoolPeerTransportGuard` refuse a request carrying a Cloudflare edge header, because
   * a peer arrives over the tailnet or the LAN. An editor, an app on a phone or a member's `pool` key
   * (`POST /api/pool-access/key`) reaches the app-facing proxy routes through the public hostname, and
   * must keep doing so: those routes sit behind `InferenceAccessGuard` alone, which decides by origin or by key.
   */
  describe('which guard each route family sits behind', () => {
    const handlers = Object.getOwnPropertyNames(HubPoolController.prototype)
      .filter((name) => name !== 'constructor')
      .map((name) => ({
        name,
        path: Reflect.getMetadata(PATH_METADATA, HubPoolController.prototype[name as keyof HubPoolController]) as string | string[] | undefined,
        guards: Reflect.getMetadata(GUARDS_METADATA, HubPoolController.prototype[name as keyof HubPoolController]) as unknown[] | undefined,
      }))
      .flatMap(({ path, ...handler }) => [path ?? []].flat().map((each) => ({ ...handler, path: each })));
    const appFacing = handlers.filter((handler) => /^(v1|api)\//.test(handler.path as string));
    const peerForwarded = handlers.filter((handler) => (handler.path as string).startsWith('local/'));

    it('finds both families, so the two checks below cannot pass on an empty list', () => {
      expect(appFacing.map((handler) => handler.path)).toEqual(expect.arrayContaining(['v1/chat/completions', 'v1/models', 'api/chat', 'api/tags']));
      expect(peerForwarded.map((handler) => handler.path)).toEqual(expect.arrayContaining(['local/v1/chat/completions', 'local/api/tags']));
    });

    it('puts every app-facing proxy route behind InferenceAccessGuard alone', () => {
      for (const handler of appFacing) {
        expect({ route: handler.path, guards: handler.guards }).toEqual({ route: handler.path, guards: [InferenceAccessGuard] });
      }
    });

    it('puts every peer-forwarded route behind PoolPeerGuard alone', () => {
      for (const handler of peerForwarded) {
        expect({ route: handler.path, guards: handler.guards }).toEqual({ route: handler.path, guards: [PoolPeerGuard] });
      }
    });
  });

  describe('peer identity routes', () => {
    it('answers identify with the protocol version and nothing else', async () => {
      // Published through the Cloudflare tunnel. It used to return this node's full MagicDNS name,
      // which nothing consumed; the UUID and public key deliberately live behind PoolPeerGuard on
      // `GET capabilities`, because a UUID that survives renames is a durable correlator.
      expect(await controller.identify()).toEqual({ isCiHub: true, poolProtocol: 3 });
    });

    it('returns the PIN digits exactly once, alongside the fingerprint the far side will show', async () => {
      peerService.mintPairingPin.mockReturnValue({ pin: '123456', expiresAt: '2026-01-01T00:10:00.000Z' });
      peerService.identitySummary.mockResolvedValue({ nodeUuid: 'self-uuid', publicKeyFingerprint: 'aa:bb', identityError: null });

      expect(await controller.mintPairingPin()).toEqual({
        pin: '123456',
        expiresAt: '2026-01-01T00:10:00.000Z',
        nodeUuid: 'self-uuid',
        publicKeyFingerprint: 'aa:bb',
        identityError: null,
      });
      // Minting must not pay for this node's whole model inventory.
      expect(peerService.getPoolStatus).not.toHaveBeenCalled();
    });

    it('cancels an outstanding PIN', async () => {
      expect(await controller.cancelPairingPin()).toEqual({ cancelled: true });
      expect(peerService.cancelPairingPin).toHaveBeenCalled();
    });

    it('passes the operator’s PIN through to the pairing call', async () => {
      peerService.initiatePairing.mockResolvedValue({ id: 'peer-1', nodeFqdn: 'hub-b.example-tailnet.ts.net' } as HubPoolPeer);

      await controller.pairPeer({ nodeFqdn: 'hub-b.example-tailnet.ts.net', displayName: 'Beta', pin: '123456' } as never);

      expect(peerService.initiatePairing).toHaveBeenCalledWith('hub-b.example-tailnet.ts.net', 'Beta', '123456');
    });

    it('reports the source IP on an inbound pairing request, so the cooldown has something to key on', async () => {
      peerService.receivePairingRequest.mockResolvedValue({});
      const req = { ip: '100.64.0.7' } as unknown as Request;

      const answer = await controller.handlePairingRequest(req, {
        fromNodeFqdn: 'hub-b.example-tailnet.ts.net',
        token: 'a'.repeat(32),
        pin: '123456',
        fromNodeUuid: 'peer-uuid',
        fromPublicKey: 'peer-key',
      } as never);

      expect(answer).toEqual({ received: true });
      expect(peerService.receivePairingRequest).toHaveBeenCalledWith('hub-b.example-tailnet.ts.net', undefined, 'a'.repeat(32), {
        fromNodeUuid: 'peer-uuid',
        fromPublicKey: 'peer-key',
        pin: '123456',
        source: { ip: '100.64.0.7' },
      });
    });

    it('folds this node’s identity into the pairing answer when the PIN verified', async () => {
      peerService.receivePairingRequest.mockResolvedValue({ nodeUuid: 'self-uuid', publicKey: 'self-key' });

      const answer = await controller.handlePairingRequest(
        { ip: '100.64.0.7' } as unknown as Request,
        {
          fromNodeFqdn: 'hub-b.example-tailnet.ts.net',
          token: 'a'.repeat(32),
          pin: '123456',
        } as never,
      );

      expect(answer).toEqual({ received: true, nodeUuid: 'self-uuid', publicKey: 'self-key' });
    });

    it('puts PoolPeerTransportGuard on pair/request', () => {
      // The route takes no credential, so the transport guard is what keeps the public hostname away
      // from the pairing PIN and the pending-request slots. The refusal itself is covered in
      // pool-peer-transport.guard.test.ts. An exact match, because toContain on a missing list passes.
      expect(Reflect.getMetadata(GUARDS_METADATA, HubPoolController.prototype.handlePairingRequest)).toEqual([PoolPeerTransportGuard]);
    });

    it.each([
      ['signed', 'signed'],
      ['bearer', 'bearer'],
      // Unset is read as the stricter branch: a pinned pairing then refuses the confirm.
      [undefined, 'bearer'],
    ] as const)('hands confirmPairing the branch the guard admitted the confirm on (%s)', async (admittedBy, expected) => {
      peerService.confirmPairing.mockResolvedValue({ nodeUuid: 'self-uuid', publicKey: 'self-key' });
      const req = peerRequest({ id: 'peer-1', direction: 'outbound', status: 'pending' });
      req.poolPeerAuth = admittedBy;

      const answer = await controller.handlePairingConfirm(req, {
        token: 'b'.repeat(64),
        fromNodeUuid: 'peer-uuid',
        fromPublicKey: 'peer-key',
      } as never);

      expect(answer).toEqual({ confirmed: true, nodeUuid: 'self-uuid', publicKey: 'self-key' });
      expect(peerService.confirmPairing).toHaveBeenCalledWith(
        req.poolPeer,
        'b'.repeat(64),
        { fromNodeUuid: 'peer-uuid', fromPublicKey: 'peer-key' },
        expected,
      );
    });

    it('refuses an upgrade the guard did not resolve a peer for', async () => {
      const req = { poolPeer: undefined } as unknown as Request;

      await expect(controller.handlePairingUpgrade(req, { nodeUuid: 'u', publicKey: 'k' } as never)).rejects.toThrow(ForbiddenException);
    });

    it('answers an upgrade with this node’s identity', async () => {
      peerService.handleUpgradeRequest.mockResolvedValue({ nodeUuid: 'self-uuid', publicKey: 'self-key' });
      const req = peerRequest({ id: 'peer-1', status: 'connected' });

      const answer = await controller.handlePairingUpgrade(req, { nodeUuid: 'peer-uuid', publicKey: 'peer-key' } as never);

      expect(answer).toEqual({ nodeUuid: 'self-uuid', publicKey: 'self-key' });
      expect(peerService.handleUpgradeRequest).toHaveBeenCalledWith(req.poolPeer, { nodeUuid: 'peer-uuid', publicKey: 'peer-key' });
    });

    it('names the peers a rotation could not reach', async () => {
      peerService.rotateIdentity.mockResolvedValue({
        nodeUuid: 'self-uuid',
        publicKeyFingerprint: 'cc:dd',
        unpaired: ['hub-b.example-tailnet.ts.net'],
        unreachable: ['hub-c.example-tailnet.ts.net'],
      });

      await expect(controller.rotateIdentity()).resolves.toMatchObject({ unreachable: ['hub-c.example-tailnet.ts.net'] });
    });
  });

  /**
   * The two pin routes are thin on purpose — every decision is in `HubPoolPinService` — so these
   * assert the wiring the service tests cannot: that the model is passed through verbatim, and that
   * a DELETE is addressed by query rather than by a path parameter a model id would break.
   */
  describe('routing pins', () => {
    it('passes an upsert straight through and answers with the stored list', async () => {
      const pins = [{ scope: 'model' as const, model: 'hf.co/org/repo:Q4_K_M', targetKind: 'local' as const, mode: 'prefer' as const }];
      pinService.upsert.mockResolvedValue(pins);

      const body = { scope: 'model', model: 'hf.co/org/repo:Q4_K_M', targetKind: 'local' } as never;
      await expect(controller.upsertPoolPin(body)).resolves.toEqual({ pins });
      expect(pinService.upsert).toHaveBeenCalledWith(body);
    });

    it('removes the pin named by the query, model ids with slashes included', async () => {
      pinService.remove.mockResolvedValue([]);

      await expect(controller.deletePoolPin({ scope: 'model', model: 'hf.co/org/repo:Q4_K_M' } as never)).resolves.toEqual({ pins: [] });
      expect(pinService.remove).toHaveBeenCalledWith('model', 'hf.co/org/repo:Q4_K_M');
    });

    it('removes the pool-wide pin when the query names no model', async () => {
      pinService.remove.mockResolvedValue([]);

      await controller.deletePoolPin({ scope: 'default' } as never);

      expect(pinService.remove).toHaveBeenCalledWith('default', undefined);
    });
  });
});
