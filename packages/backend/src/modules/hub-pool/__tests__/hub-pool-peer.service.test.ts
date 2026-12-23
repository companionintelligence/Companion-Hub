import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mock, type MockProxy } from 'vitest-mock-extended';
import { TranslatableError } from '@/common/error/translatable-error';
import { LoggerService } from '@/core/logger/logger.service';
import { EncryptionService } from '@/core/encryption/encryption.service';
import { TailscaleService } from '@/modules/tailscale/tailscale.service';
import { TailscaleAdminApiService } from '@/modules/tailscale/tailscale-admin-api.service';
import { InferenceRouterService } from '@/modules/inference/inference-router.service';
import type { InferenceStatus } from '@ci-hub/common/types';
import type { HubPoolPeer } from '@/core/database/drizzle/types';
import { ConfigurationService } from '@/core/config/configuration.service';
import {
  DEFAULT_POOL_HEALTH_POLL_SECONDS,
  DEFAULT_POOL_LOCAL_AFFINITY,
  DEFAULT_POOL_PRESSURE_WEIGHT,
  DEFAULT_POOL_PREFIX_AFFINITY_MAX_IN_FLIGHT,
  DEFAULT_POOL_PROBE_SNAPSHOT_TTL_MS,
  DEFAULT_POOL_SLOT_AWARENESS,
  POOL_CONTAINER_SAMPLER,
  type HubPoolPreferences,
  type PoolContainerSampler,
} from '@/common/helpers/hub-pool';
import { ModuleRef } from '@nestjs/core';
import { HubPoolPressureService } from '../hub-pool-pressure.service';
import { HubPoolPeerRepository } from '../hub-pool-peer.repository';
import { HubPoolPeerService } from '../hub-pool-peer.service';
import { HubPoolLoadService, LOCAL_CANDIDATE_KEY } from '../hub-pool-load.service';
import { HubPoolIdentityService } from '../hub-pool-identity.service';
import { HubPoolPairingPinService } from '../hub-pool-pairing-pin.service';
import { HubPoolThroughputService, THROUGHPUT_FORGET_AFTER_MS } from '../hub-pool-throughput.service';
import { generatePoolKeyPair, mlDsaSecretKeyFromSeed, type PoolKeyPairMaterial, privateKeyFromBase64 } from '../hub-pool-peer-auth';

/** A key set's public half, as a claim or an identity carries it. */
function claimOf(keys: PoolKeyPairMaterial) {
  return { publicKey: keys.publicKey, mlDsaPublicKey: keys.mlDsaPublicKey };
}

/** The key-set columns of a peer row that has pinned `keys`. */
function pinned(keys: PoolKeyPairMaterial) {
  return { peerPublicKey: keys.publicKey, peerMlDsaPublicKey: keys.mlDsaPublicKey, peerKeyAlgorithm: 'ed25519+ml-dsa-65' };
}

/** Both private keys, as a loaded identity holds them. */
function signingKeysOf(keys: PoolKeyPairMaterial) {
  return { ed25519: privateKeyFromBase64(keys.privateKey), mlDsa: mlDsaSecretKeyFromSeed(keys.mlDsaSeed) };
}

function mockPeer(overrides: Partial<HubPoolPeer> = {}): HubPoolPeer {
  return {
    id: 'peer-1',
    tailscaleDeviceId: null,
    nodeFqdn: 'peer-hub.tailxyz.ts.net',
    displayName: 'Peer Hub',
    direction: 'inbound',
    status: 'pending',
    enabled: true,
    consecutiveFailures: 0,
    lastSeenAt: null,
    lastCapabilities: null,
    verifyTokenHash: null,
    presentTokenEncrypted: 'ENC:peer-token',
    peerNodeUuid: null,
    peerPublicKey: null,
    peerMlDsaPublicKey: null,
    peerKeyAlgorithm: null,
    bearerGraceUntil: null,
    signedSeenAt: null,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    ...overrides,
  };
}

describe('HubPoolPeerService', () => {
  let repo: MockProxy<HubPoolPeerRepository>;
  let tailscaleService: MockProxy<TailscaleService>;
  let tailscaleAdminApi: MockProxy<TailscaleAdminApiService>;
  let encryption: MockProxy<EncryptionService>;
  let inferenceRouter: MockProxy<InferenceRouterService>;
  let configuration: MockProxy<ConfigurationService>;
  let loadService: HubPoolLoadService;
  let identity: MockProxy<HubPoolIdentityService>;
  let pairingPins: HubPoolPairingPinService;
  let pressureService: MockProxy<HubPoolPressureService>;
  let containerSampler: MockProxy<PoolContainerSampler>;
  let moduleRef: MockProxy<ModuleRef>;
  // Real: what the status card and the advert say has to be what the proxy recorded.
  let throughput: HubPoolThroughputService;
  let service: HubPoolPeerService;

  /** Repoint the persisted settings, as a settings PATCH would. */
  function setPoolPreferences(overrides: Partial<HubPoolPreferences>): void {
    configuration.getHubPoolPreferences.mockReturnValue({
      poolEnabled: true,
      poolOutboundEnabled: true,
      poolInboundEnabled: true,
      poolLocalAffinity: DEFAULT_POOL_LOCAL_AFFINITY,
      poolHealthPollSeconds: DEFAULT_POOL_HEALTH_POLL_SECONDS,
      poolPins: [],
      poolRequireSignedPeers: false,
      poolShareContainerStats: true,
      poolPressureWeight: DEFAULT_POOL_PRESSURE_WEIGHT,
      poolMaxPromptTokens: null,
      poolProbeSnapshotTtlMs: DEFAULT_POOL_PROBE_SNAPSHOT_TTL_MS,
      poolPrefixAffinityMaxInFlight: DEFAULT_POOL_PREFIX_AFFINITY_MAX_IN_FLIGHT,
      poolSlotAwareness: DEFAULT_POOL_SLOT_AWARENESS,
      ...overrides,
    });
  }

  beforeEach(() => {
    repo = mock<HubPoolPeerRepository>();
    tailscaleService = mock<TailscaleService>();
    tailscaleAdminApi = mock<TailscaleAdminApiService>();
    encryption = mock<EncryptionService>();
    inferenceRouter = mock<InferenceRouterService>();
    configuration = mock<ConfigurationService>();
    setPoolPreferences({});

    encryption.encrypt.mockImplementation((data: string) => `ENC:${data}`);
    encryption.decrypt.mockImplementation((data: string) => data.replace(/^ENC:/, ''));
    repo.listByStatus.mockResolvedValue([]);
    tailscaleService.getStatusCached.mockResolvedValue({
      installed: true,
      connected: true,
      version: '1.90.0',
      hostname: 'self-hub',
      nodeFqdn: 'self-hub.tailxyz.ts.net',
      tailnet: 'tailxyz.ts.net',
      ip: '100.64.0.1',
      supportsServices: true,
      httpsAvailable: true,
      backendState: 'Running',
      authUrl: null,
    });

    loadService = new HubPoolLoadService();
    identity = mock<HubPoolIdentityService>();
    // Default: this node has no usable identity, so every existing assertion still exercises the
    // bearer path byte-for-byte. The signed tests opt in with `giveSelfAnIdentity()`.
    identity.get.mockResolvedValue(null);
    identity.canSign.mockResolvedValue(false);
    identity.summary.mockResolvedValue({ nodeUuid: null, publicKeyFingerprint: null, identityError: null });
    identity.takeObservedPeerFqdn.mockReturnValue(undefined);
    pairingPins = new HubPoolPairingPinService(mock<LoggerService>());
    pressureService = mock<HubPoolPressureService>();
    // Unmeasured is the DEFAULT here on purpose: it is what every non-AMD node reports, so the
    // whole existing suite exercises the neutral path unless a test opts into a band.
    pressureService.band.mockReturnValue(null);
    pressureService.source.mockReturnValue(null);
    containerSampler = mock<PoolContainerSampler>();
    // No sample is the DEFAULT here, for the same reason the pressure band is: it is what a Hub
    // reports before its first collection lands, so the rest of the suite exercises the omitted-key
    // path unless a test opts into a rollup.
    containerSampler.containerRollup.mockReturnValue(null);
    moduleRef = mock<ModuleRef>();
    moduleRef.get.mockImplementation((token: unknown) => {
      if (token === POOL_CONTAINER_SAMPLER) {
        return containerSampler as never;
      }
      // What Nest actually does with an unknown token: it throws rather than returning undefined.
      throw new Error(`Nest could not find ${String(token)}`);
    });
    throughput = new HubPoolThroughputService();
    service = new HubPoolPeerService(
      mock<LoggerService>(),
      repo,
      tailscaleService,
      tailscaleAdminApi,
      encryption,
      inferenceRouter,
      loadService,
      configuration,
      identity,
      pairingPins,
      pressureService,
      moduleRef,
      throughput,
    );
    global.fetch = vi.fn();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  describe('initiatePairing', () => {
    it('creates an outbound pending row and sends the raw token to the peer', async () => {
      repo.findByNodeFqdn.mockResolvedValue(undefined);
      repo.create.mockImplementation(async (data) => mockPeer(data as Partial<HubPoolPeer>));
      vi.mocked(global.fetch).mockResolvedValue(new Response('{}', { status: 200 }));

      await service.initiatePairing('peer-hub.tailxyz.ts.net', 'Peer Hub');

      expect(repo.create).toHaveBeenCalledWith(
        expect.objectContaining({ nodeFqdn: 'peer-hub.tailxyz.ts.net', direction: 'outbound', status: 'pending' }),
      );
      const [url, init] = vi.mocked(global.fetch).mock.calls[0] as [string, RequestInit];
      expect(url).toContain('peer-hub.tailxyz.ts.net/api/inference/pool/pair/request');
      expect(JSON.parse(init.body as string)).toMatchObject({ fromNodeFqdn: 'self-hub.tailxyz.ts.net' });
    });

    it('refuses a node FQDN that is not a bare hostname', async () => {
      await expect(service.initiatePairing('https://evil.example.com/x')).rejects.toThrow(BadRequestException);

      expect(repo.create).not.toHaveBeenCalled();
      expect(global.fetch).not.toHaveBeenCalled();
    });

    it('refuses a .local name before creating a row or dialling anything, whatever the caller skipped', async () => {
      // The DTO refuses one too; this is the method that sends the token and the PIN, so it re-checks.
      repo.findByNodeFqdn.mockResolvedValue(undefined);

      const attempt = service.initiatePairing('Core-9.local', 'LAN box', '123456');
      await expect(attempt).rejects.toThrow(BadRequestException);
      await expect(attempt).rejects.toThrow(/tailnet name/);

      expect(repo.create).not.toHaveBeenCalled();
      expect(global.fetch).not.toHaveBeenCalled();
    });

    it.each(['peer.other-tailnet.ts.net', 'hub.example.com'])(
      'refuses %s, a name off this Hub’s tailnet, before creating a row or dialling it',
      async (name) => {
        // The rule the receiving Hub applies inbound, applied to where this Hub sends a fresh token and the PIN.
        repo.findByNodeFqdn.mockResolvedValue(undefined);

        const attempt = service.initiatePairing(name, 'Somewhere', '123456');
        await expect(attempt).rejects.toThrow(BadRequestException);
        await expect(attempt).rejects.toThrow("not a name on this Hub's tailnet (tailxyz.ts.net)");

        expect(repo.create).not.toHaveBeenCalled();
        expect(global.fetch).not.toHaveBeenCalled();
      },
    );

    it.each(['peer.other-tailnet.ts.net', 'hub.example.com'])(
      'pairs with %s when this Hub reports no tailnet, as the inbound check does',
      async (name) => {
        tailscaleService.getStatusCached.mockResolvedValue({
          installed: true,
          connected: true,
          version: '1.90.0',
          hostname: 'self-hub',
          nodeFqdn: 'self-hub.tailxyz.ts.net',
          tailnet: null,
          ip: '100.64.0.1',
          supportsServices: true,
          httpsAvailable: true,
          backendState: 'Running',
          authUrl: null,
        });
        repo.findByNodeFqdn.mockResolvedValue(undefined);
        repo.create.mockImplementation(async (data) => mockPeer(data as Partial<HubPoolPeer>));
        vi.mocked(global.fetch).mockResolvedValue(new Response('{}', { status: 200 }));

        await service.initiatePairing(name);

        expect(repo.create).toHaveBeenCalledWith(expect.objectContaining({ nodeFqdn: name, direction: 'outbound', status: 'pending' }));
        expect(vi.mocked(global.fetch).mock.calls[0]?.[0]).toBe(`https://${name}/api/inference/pool/pair/request`);
      },
    );

    it('rolls back the local row when the peer rejects the request', async () => {
      repo.findByNodeFqdn.mockResolvedValue(undefined);
      const created = mockPeer({ id: 'rollback-me' });
      repo.create.mockResolvedValue(created);
      vi.mocked(global.fetch).mockResolvedValue(new Response('nope', { status: 400 }));

      await expect(service.initiatePairing('peer-hub.tailxyz.ts.net')).rejects.toThrow();

      expect(repo.delete).toHaveBeenCalledWith('rollback-me');
    });

    /**
     * What the page gets back when the other Hub says no. A plain Error became a bare 500
     * `INTERNAL_SERVER_ERROR`, so the card could only say that pairing failed. Each refusal now has a
     * status below 500 or a 502 and a key the card can put under its own message.
     */
    describe('when the other Hub refuses', () => {
      let logger: MockProxy<LoggerService>;
      beforeEach(() => {
        logger = mock<LoggerService>();
        (service as unknown as { logger: LoggerService }).logger = logger;
      });

      const refusal = async (pin: string | undefined, answer: Response) => {
        repo.findByNodeFqdn.mockResolvedValue(undefined);
        repo.create.mockResolvedValue(mockPeer({ id: 'refused-row' }));
        vi.mocked(global.fetch).mockResolvedValue(answer);
        const error = await service.initiatePairing('peer-hub.tailxyz.ts.net', undefined, pin).then(
          () => null,
          (thrown: unknown) => thrown,
        );
        expect(error).toBeInstanceOf(TranslatableError);
        expect(repo.delete).toHaveBeenCalledWith('refused-row');
        const translatable = error as TranslatableError;
        return { status: translatable.getStatus(), body: translatable.getResponse() };
      };

      it('answers a PIN the peer refused with 401 as a 400 that says to generate a new one', async () => {
        const answer = new Response(JSON.stringify({ statusCode: 401, message: 'Invalid or expired pairing PIN' }), { status: 401 });

        // Not 401: the page reads a 401 from its own Hub as a lapsed session and signs the operator out.
        expect(await refusal('000000', answer)).toEqual({ status: 400, body: { message: 'HUB_POOL_PAIR_ERROR_PIN_REFUSED' } });
        // The filter logs only 500s, so the service keeps the operator's log line itself.
        expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('refused the pairing PIN'));
      });

      // The peer checks the tailnet after it has taken the PIN, so a fresh PIN would get the same 403.
      it("reads the peer's 403 as a declined request with its reason, not as a refused PIN", async () => {
        const answer = new Response(JSON.stringify({ statusCode: 403, message: 'Pairing requests are only accepted from devices on this tailnet' }), {
          status: 403,
        });

        expect(await refusal('000000', answer)).toEqual({
          status: 502,
          body: {
            message: 'HUB_POOL_PAIR_ERROR_PEER_DECLINED_REASON',
            intlParams: { status: '403', detail: 'Pairing requests are only accepted from devices on this tailnet' },
          },
        });
      });

      it("drops a reason that is the peer's own translation key, which would show as the raw key", async () => {
        const answer = new Response(JSON.stringify({ statusCode: 500, message: 'INTERNAL_SERVER_ERROR' }), { status: 500 });

        expect(await refusal(undefined, answer)).toEqual({
          status: 502,
          body: { message: 'HUB_POOL_PAIR_ERROR_PEER_DECLINED', intlParams: { status: '500' } },
        });
      });

      it("passes the peer's own reason on, as a 502, when it gave one", async () => {
        const answer = new Response(
          JSON.stringify({ statusCode: 503, message: 'Too many pairing requests are already awaiting approval on this node' }),
          {
            status: 503,
          },
        );

        expect(await refusal(undefined, answer)).toEqual({
          status: 502,
          body: {
            message: 'HUB_POOL_PAIR_ERROR_PEER_DECLINED_REASON',
            intlParams: { status: '503', detail: 'Too many pairing requests are already awaiting approval on this node' },
          },
        });
      });

      it('names only the status when the peer gave no reason', async () => {
        expect(await refusal(undefined, new Response('nope', { status: 404 }))).toEqual({
          status: 502,
          body: { message: 'HUB_POOL_PAIR_ERROR_PEER_DECLINED', intlParams: { status: '404' } },
        });
      });

      it('reads a lockout after too many wrong PINs as a declined request, since a new PIN will not lift it', async () => {
        const answer = new Response(
          JSON.stringify({ statusCode: 429, message: 'Too many failed pairing attempts from this source; try again shortly' }),
          {
            status: 429,
          },
        );

        expect(await refusal('000000', answer)).toMatchObject({
          status: 502,
          body: { message: 'HUB_POOL_PAIR_ERROR_PEER_DECLINED_REASON', intlParams: { status: '429' } },
        });
      });
    });
  });

  describe('initiatePairingAtAddress', () => {
    const keys = generatePoolKeyPair();
    let logger: MockProxy<LoggerService>;

    /** The far side's answer to a PIN-carrying pair/request: its name and its identity. */
    function answerNaming(nodeFqdn: string): Response {
      return new Response(JSON.stringify({ nodeFqdn, nodeUuid: '33333333-3333-4333-8333-333333333333', ...claimOf(keys) }), {
        status: 200,
      });
    }

    function warnedAboutPlainHttp(): boolean {
      return logger.warn.mock.calls.some(([line]) => String(line).includes('over plain HTTP'));
    }

    beforeEach(() => {
      logger = mock<LoggerService>();
      (service as unknown as { logger: LoggerService }).logger = logger;
      repo.findByNodeFqdn.mockResolvedValue(undefined);
      repo.create.mockImplementation(async (data) => mockPeer(data as Partial<HubPoolPeer>));
      repo.update.mockImplementation(async (_id, data) => mockPeer(data as Partial<HubPoolPeer>));
    });

    it('refuses an answer naming a host off this tailnet, and creates no row', async () => {
      // Whatever answered at the address chose the name, so it is held to the rule a typed name is.
      vi.mocked(global.fetch).mockResolvedValue(answerNaming('evil.example.com'));

      const attempt = service.initiatePairingAtAddress('http://192.168.1.42:5002', 'LAN box', '123456');
      await expect(attempt).rejects.toThrow(BadRequestException);
      await expect(attempt).rejects.toThrow('answered with evil.example.com');

      expect(repo.findByNodeFqdn).not.toHaveBeenCalled();
      expect(repo.create).not.toHaveBeenCalled();
      expect(repo.update).not.toHaveBeenCalled();
    });

    it('keys the row on an answer naming a host on this tailnet, and pins the identity it carried', async () => {
      vi.mocked(global.fetch).mockResolvedValue(answerNaming('lan-box.tailxyz.ts.net'));

      await service.initiatePairingAtAddress('http://192.168.1.42:5002', 'LAN box', '123456');

      expect(repo.create).toHaveBeenCalledWith(
        expect.objectContaining({ nodeFqdn: 'lan-box.tailxyz.ts.net', direction: 'outbound', status: 'pending' }),
      );
      expect(repo.update).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({ peerNodeUuid: '33333333-3333-4333-8333-333333333333', ...pinned(keys) }),
      );
    });

    it.each(['http://192.168.1.42:5002', 'http://[fd00::42]:5002', 'http://core-2.lan:5002'])(
      'warns before sending the PIN over plain HTTP to %s',
      async (origin) => {
        vi.mocked(global.fetch).mockResolvedValue(answerNaming('lan-box.tailxyz.ts.net'));

        await service.initiatePairingAtAddress(origin, undefined, '123456');

        expect(warnedAboutPlainHttp()).toBe(true);
      },
    );

    it.each(['http://100.64.0.5:5002', 'http://[fd7a:115c:a1e0::5]:5002', 'https://192.168.1.42:5002'])(
      'does not warn for %s, which WireGuard or TLS covers',
      async (origin) => {
        vi.mocked(global.fetch).mockResolvedValue(answerNaming('lan-box.tailxyz.ts.net'));

        await service.initiatePairingAtAddress(origin, undefined, '123456');

        expect(warnedAboutPlainHttp()).toBe(false);
      },
    );
  });

  describe('receivePairingRequest', () => {
    it('stores an inbound pending row with the encrypted presented token', async () => {
      repo.findByNodeFqdn.mockResolvedValue(undefined);

      await service.receivePairingRequest('requester.tailxyz.ts.net', 'Requester Hub', 'raw-token-value');

      expect(repo.create).toHaveBeenCalledWith(
        expect.objectContaining({
          nodeFqdn: 'requester.tailxyz.ts.net',
          direction: 'inbound',
          status: 'pending',
          presentTokenEncrypted: 'ENC:raw-token-value',
        }),
      );
    });

    it('ignores a duplicate request when a relationship already exists', async () => {
      repo.findByNodeFqdn.mockResolvedValue(mockPeer());

      await service.receivePairingRequest('peer-hub.tailxyz.ts.net', undefined, 'raw-token-value');

      expect(repo.create).not.toHaveBeenCalled();
    });

    it.each([
      'https://evil.example.com',
      'peer.tailxyz.ts.net@evil.example.com',
      'peer.tailxyz.ts.net:8443',
      'peer.tailxyz.ts.net/../attacker',
      '203.0.113.10',
    ])('refuses %s — the FQDN becomes the host of every later handshake call', async (fqdn) => {
      repo.findByNodeFqdn.mockResolvedValue(undefined);

      await expect(service.receivePairingRequest(fqdn, undefined, 'raw-token-value')).rejects.toThrow(BadRequestException);

      expect(repo.create).not.toHaveBeenCalled();
    });

    it('stores the canonicalized name so a case-shifted retry cannot squat a second row', async () => {
      repo.findByNodeFqdn.mockResolvedValue(undefined);

      await service.receivePairingRequest('Requester.TailXYZ.TS.NET.', undefined, 'raw-token-value');

      expect(repo.create).toHaveBeenCalledWith(expect.objectContaining({ nodeFqdn: 'requester.tailxyz.ts.net' }));
    });

    it('refuses intake when the node is disabled by the kill switch', async () => {
      vi.stubEnv('HUB_POOL_USER_DISABLED', 'true');
      repo.findByNodeFqdn.mockResolvedValue(undefined);

      await expect(service.receivePairingRequest('requester.tailxyz.ts.net', undefined, 'raw-token-value')).rejects.toThrow(
        ServiceUnavailableException,
      );

      expect(repo.create).not.toHaveBeenCalled();
    });

    it('refuses intake when the operator turned pooling off in Settings, naming that switch and not the env one', async () => {
      setPoolPreferences({ poolEnabled: false });
      repo.findByNodeFqdn.mockResolvedValue(undefined);

      await expect(service.receivePairingRequest('requester.tailxyz.ts.net', undefined, 'raw-token-value')).rejects.toThrow(/Settings/);

      expect(repo.create).not.toHaveBeenCalled();
    });

    it('refuses a new request once the pending-approval list is full', async () => {
      repo.findByNodeFqdn.mockResolvedValue(undefined);
      repo.listByStatus.mockResolvedValue(
        Array.from({ length: 20 }, (_, i) => mockPeer({ id: `pending-${i}`, nodeFqdn: `squat-${i}.tailxyz.ts.net`, direction: 'inbound' })),
      );

      await expect(service.receivePairingRequest('requester.tailxyz.ts.net', undefined, 'raw-token-value')).rejects.toThrow(
        ServiceUnavailableException,
      );

      expect(repo.create).not.toHaveBeenCalled();
    });

    it('does not count operator-created outbound rows against the inbound cap', async () => {
      repo.findByNodeFqdn.mockResolvedValue(undefined);
      repo.listByStatus.mockResolvedValue(
        Array.from({ length: 20 }, (_, i) => mockPeer({ id: `pending-${i}`, nodeFqdn: `mine-${i}.tailxyz.ts.net`, direction: 'outbound' })),
      );

      // `{}` rather than `undefined`: the handler now answers with this node's identity on a
      // PIN-verified request, and with an empty object on every protocol-1 one.
      await expect(service.receivePairingRequest('requester.tailxyz.ts.net', undefined, 'raw-token-value')).resolves.toEqual({});

      expect(repo.create).toHaveBeenCalled();
    });

    it('refuses a requester that is not a device on this tailnet', async () => {
      repo.findByNodeFqdn.mockResolvedValue(undefined);
      tailscaleAdminApi.isConfigured.mockReturnValue(true);
      tailscaleAdminApi.listDevices.mockResolvedValue([{ name: 'someone-else.tailxyz.ts.net' } as never]);

      await expect(service.receivePairingRequest('requester.tailxyz.ts.net', undefined, 'raw-token-value')).rejects.toThrow(ForbiddenException);

      expect(repo.create).not.toHaveBeenCalled();
    });

    it('accepts the request when the Admin API confirms the requester', async () => {
      repo.findByNodeFqdn.mockResolvedValue(undefined);
      tailscaleAdminApi.isConfigured.mockReturnValue(true);
      tailscaleAdminApi.listDevices.mockResolvedValue([{ name: 'Requester.TailXYZ.TS.NET' } as never]);

      await service.receivePairingRequest('requester.tailxyz.ts.net', undefined, 'raw-token-value');

      expect(repo.create).toHaveBeenCalled();
    });

    it('accepts the request when the Admin API is unreachable — the credential is optional, so it must not gate pairing', async () => {
      repo.findByNodeFqdn.mockResolvedValue(undefined);
      tailscaleAdminApi.isConfigured.mockReturnValue(true);
      tailscaleAdminApi.listDevices.mockRejectedValue(new Error('502 from control plane'));

      await service.receivePairingRequest('requester.tailxyz.ts.net', undefined, 'raw-token-value');

      expect(repo.create).toHaveBeenCalled();
    });

    it('refuses a name outside this tailnet even with NO Admin API credential configured', async () => {
      // The check that matters now that peers can be found without a Tailscale OAuth client.
      // Previously `assertTailnetMember` returned immediately when the Admin API was unconfigured,
      // so the credential-less configuration — the exact one manual peer entry exists to serve —
      // had no membership check on either side of the handshake. `TailscaleStatus.tailnet` comes
      // from the local CLI and needs no credential at all.
      repo.findByNodeFqdn.mockResolvedValue(undefined);
      tailscaleAdminApi.isConfigured.mockReturnValue(false);

      await expect(service.receivePairingRequest('impostor.evil-tailnet.ts.net', undefined, 'raw-token-value')).rejects.toThrow(ForbiddenException);

      expect(repo.create).not.toHaveBeenCalled();
    });

    it('accepts a name on this tailnet with no Admin API credential configured', async () => {
      repo.findByNodeFqdn.mockResolvedValue(undefined);
      tailscaleAdminApi.isConfigured.mockReturnValue(false);

      await service.receivePairingRequest('requester.tailxyz.ts.net', undefined, 'raw-token-value');

      expect(repo.create).toHaveBeenCalled();
    });

    it('does not refuse a suffix look-alike by accident', async () => {
      // `evil-tailxyz.ts.net` ends with the same characters as `tailxyz.ts.net` but is a different
      // tailnet — the check is on a dot-anchored suffix, not a substring.
      repo.findByNodeFqdn.mockResolvedValue(undefined);
      tailscaleAdminApi.isConfigured.mockReturnValue(false);

      await expect(service.receivePairingRequest('impostor.evil-tailxyz.ts.net', undefined, 'raw-token-value')).rejects.toThrow(ForbiddenException);
    });

    it('still accepts pairing on a Hub that has no tailnet of its own', async () => {
      // A Hub that never joined a tailnet has nothing to compare against. Refusing there would
      // break a configuration that works today, so the check degrades to a no-op.
      repo.findByNodeFqdn.mockResolvedValue(undefined);
      tailscaleAdminApi.isConfigured.mockReturnValue(false);
      tailscaleService.getStatusCached.mockResolvedValue({
        installed: false,
        connected: false,
        version: null,
        hostname: null,
        nodeFqdn: null,
        tailnet: null,
        ip: null,
        supportsServices: false,
        httpsAvailable: false,
        backendState: null,
        authUrl: null,
      });

      await service.receivePairingRequest('requester.some-other.ts.net', undefined, 'raw-token-value');

      expect(repo.create).toHaveBeenCalled();
    });
  });

  describe('pending request expiry', () => {
    const sweep = (s: HubPoolPeerService) => (s as unknown as { sweepExpiredPendingRequests: () => Promise<void> }).sweepExpiredPendingRequests();

    it('deletes inbound pending rows older than the TTL', async () => {
      const stale = new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString();
      repo.listByStatus.mockResolvedValue([
        mockPeer({ id: 'stale', direction: 'inbound', createdAt: stale }),
        mockPeer({ id: 'fresh', direction: 'inbound', createdAt: new Date().toISOString() }),
      ]);

      await sweep(service);

      expect(repo.delete).toHaveBeenCalledWith('stale');
      expect(repo.delete).not.toHaveBeenCalledWith('fresh');
    });

    /**
     * This previously asserted the opposite — that an outbound row is the operator's to retire —
     * on the reasoning that the peer's reject callback or Unpair would clean it up. That holds only
     * if the far side can ever answer. `approvePairing` confirms back over `https://<fqdn>`, so a
     * peer with no `tailscale serve` on 443 leaves the initiator holding a pending row nothing will
     * ever resolve, which then answers 409 "already paired or pairing" on every retry. Observed on
     * a real fleet; Unpair was the only way out.
     */
    it('deletes outbound pending rows older than the TTL, so a never-answered pairing unsticks itself', async () => {
      const stale = new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString();
      repo.listByStatus.mockResolvedValue([
        mockPeer({ id: 'stranded', direction: 'outbound', createdAt: stale }),
        mockPeer({ id: 'recent', direction: 'outbound', createdAt: new Date().toISOString() }),
      ]);

      await sweep(service);

      expect(repo.delete).toHaveBeenCalledWith('stranded');
      // An outbound request still inside the TTL is a pairing the far operator may yet approve.
      expect(repo.delete).not.toHaveBeenCalledWith('recent');
    });
  });

  describe('approvePairing', () => {
    it('connects the row and confirms the pairing to the peer', async () => {
      const pending = mockPeer({ id: 'approve-me', direction: 'inbound', status: 'pending', presentTokenEncrypted: 'ENC:their-token' });
      repo.findById.mockResolvedValue(pending);
      repo.update.mockResolvedValue({ ...pending, status: 'connected' });
      vi.mocked(global.fetch).mockResolvedValue(new Response('{}', { status: 200 }));

      await service.approvePairing('approve-me');

      expect(repo.update).toHaveBeenCalledWith('approve-me', expect.objectContaining({ status: 'connected' }));
      const [url, init] = vi.mocked(global.fetch).mock.calls[0] as [string, RequestInit];
      expect(url).toContain('/api/inference/pool/pair/confirm');
      expect((init.headers as Record<string, string>).Authorization).toBe('Bearer their-token');
    });

    it('does not throw when the confirm callback to the peer fails — approval already happened locally', async () => {
      const pending = mockPeer({ id: 'approve-me', direction: 'inbound', status: 'pending' });
      repo.findById.mockResolvedValue(pending);
      repo.update.mockResolvedValue({ ...pending, status: 'connected' });
      vi.mocked(global.fetch).mockRejectedValue(new Error('network down'));

      await expect(service.approvePairing('approve-me')).resolves.toMatchObject({ status: 'connected' });
    });

    it('rejects when there is no matching pending inbound row', async () => {
      repo.findById.mockResolvedValue(mockPeer({ status: 'connected' }));

      await expect(service.approvePairing('already-connected')).rejects.toThrow();
    });
  });

  describe('rejectPairing', () => {
    it('proves the exchange to the peer with the token that peer issued us', async () => {
      const pending = mockPeer({ id: 'reject-me', direction: 'inbound', status: 'pending', presentTokenEncrypted: 'ENC:their-token' });
      repo.findById.mockResolvedValue(pending);
      vi.mocked(global.fetch).mockResolvedValue(new Response('{}', { status: 200 }));

      await service.rejectPairing('reject-me');

      expect(repo.delete).toHaveBeenCalledWith('reject-me');
      const [url, init] = vi.mocked(global.fetch).mock.calls[0] as [string, RequestInit];
      expect(url).toContain('/api/inference/pool/pair/reject');
      const headers = init.headers as Record<string, string>;
      expect(headers.Authorization).toBe('Bearer their-token');
      expect(headers['X-Hub-Pool-Peer']).toBe('self-hub.tailxyz.ts.net');
      // The peer resolves us from the guarded headers, so a body naming a node would just be a second, forgeable claim.
      expect(init.body).toBeUndefined();
    });
  });

  describe('handleRemoteReject', () => {
    it('drops the pending outbound row the guard resolved', async () => {
      await service.handleRemoteReject(mockPeer({ id: 'ours', direction: 'outbound', status: 'pending' }));

      expect(repo.delete).toHaveBeenCalledWith('ours');
    });

    it('leaves a connected pairing alone — reject only retires a request that never completed', async () => {
      await service.handleRemoteReject(mockPeer({ id: 'ours', direction: 'outbound', status: 'connected' }));

      expect(repo.delete).not.toHaveBeenCalled();
    });
  });

  describe('confirmPairing', () => {
    it('connects an outbound pending row and stores the peer-issued token', async () => {
      const pending = mockPeer({ id: 'confirm-me', direction: 'outbound', status: 'pending', nodeFqdn: 'peer-hub.tailxyz.ts.net' });

      await service.confirmPairing(pending, 'new-raw-token', {}, 'bearer');

      expect(repo.update).toHaveBeenCalledWith(
        'confirm-me',
        expect.objectContaining({ status: 'connected', presentTokenEncrypted: 'ENC:new-raw-token' }),
      );
    });

    it('rejects when the row is not an outbound pending request', async () => {
      const alreadyConnected = mockPeer({ direction: 'outbound', status: 'connected' });

      await expect(service.confirmPairing(alreadyConnected, 'token', {}, 'bearer')).rejects.toThrow();
    });

    describe('on a row that pinned the far side’s key from its answer to a PIN request', () => {
      const PEER_UUID = '33333333-3333-4333-8333-333333333333';
      const keys = generatePoolKeyPair();
      const claim = { fromNodeUuid: PEER_UUID, fromPublicKey: keys.publicKey, fromMlDsaPublicKey: keys.mlDsaPublicKey };
      const pinnedPending = (overrides: Partial<HubPoolPeer> = {}) =>
        mockPeer({
          id: 'confirm-me',
          direction: 'outbound',
          status: 'pending',
          verifyTokenHash: 'issued-token-hash',
          presentTokenEncrypted: null,
          peerNodeUuid: PEER_UUID,
          ...pinned(keys),
          ...overrides,
        });

      it('refuses a confirm the bearer branch admitted, and leaves the row pending', async () => {
        // That answer, and the token this Hub sent, can cross plain HTTP when pairing by address.
        await expect(service.confirmPairing(pinnedPending(), 'new-raw-token', claim, 'bearer')).rejects.toThrow(UnauthorizedException);

        expect(repo.update).not.toHaveBeenCalled();
      });

      it('refuses a signed confirm that claims a different identity', async () => {
        const other = generatePoolKeyPair();

        await expect(
          service.confirmPairing(
            pinnedPending(),
            'new-raw-token',
            { fromNodeUuid: '44444444-4444-4444-8444-444444444444', fromPublicKey: other.publicKey, fromMlDsaPublicKey: other.mlDsaPublicKey },
            'signed',
          ),
        ).rejects.toThrow(ConflictException);

        expect(repo.update).not.toHaveBeenCalled();
      });

      it('connects on a signed confirm with the pinned identity, and leaves the grace window closed', async () => {
        // As the guard hands the row over after a signed admission: seen signing, no grace window.
        const admitted = pinnedPending({ signedSeenAt: new Date().toISOString(), bearerGraceUntil: null });

        await service.confirmPairing(admitted, 'new-raw-token', claim, 'signed');

        // One write, and it does not re-pin: re-pinning would open the grace window again.
        expect(repo.update).toHaveBeenCalledTimes(1);
        expect(repo.update).toHaveBeenCalledWith('confirm-me', { status: 'connected', presentTokenEncrypted: 'ENC:new-raw-token' });
      });
    });
  });

  describe('handleUpgradeRequest on a row that already holds a pinned key', () => {
    const PEER_UUID = '33333333-3333-4333-8333-333333333333';
    const keys = generatePoolKeyPair();
    const selfKeys = generatePoolKeyPair();
    const pinnedRow = (overrides: Partial<HubPoolPeer> = {}) =>
      mockPeer({ id: 'upgrade-me', direction: 'inbound', status: 'connected', peerNodeUuid: PEER_UUID, ...pinned(keys), ...overrides });

    beforeEach(() => {
      identity.get.mockResolvedValue({
        nodeUuid: '11111111-1111-4111-8111-111111111111',
        ...claimOf(selfKeys),
        privateKey: signingKeysOf(selfKeys),
      });
      repo.update.mockImplementation(async (_id, data) => pinnedRow(data as Partial<HubPoolPeer>));
    });

    it.each([
      ['seen signing', new Date().toISOString()],
      ['not yet seen signing', null],
    ])('refuses a different identity with 409 and leaves the row unchanged (%s)', async (_label, signedSeenAt) => {
      const other = generatePoolKeyPair();

      await expect(
        service.handleUpgradeRequest(pinnedRow({ signedSeenAt }), { nodeUuid: '44444444-4444-4444-8444-444444444444', ...claimOf(other) }),
      ).rejects.toThrow(ConflictException);

      expect(repo.update).not.toHaveBeenCalled();
    });

    it('answers the same identity without a write once the peer has been seen signing', async () => {
      const answer = await service.handleUpgradeRequest(pinnedRow({ signedSeenAt: new Date().toISOString() }), {
        nodeUuid: PEER_UUID,
        ...claimOf(keys),
      });

      expect(answer).toEqual({ nodeUuid: '11111111-1111-4111-8111-111111111111', ...claimOf(selfKeys) });
      expect(repo.update).not.toHaveBeenCalled();
    });

    it('re-pins the same identity with a grace window while the peer has not been seen signing', async () => {
      await service.handleUpgradeRequest(pinnedRow({ signedSeenAt: null }), { nodeUuid: PEER_UUID, ...claimOf(keys) });

      expect(repo.update).toHaveBeenCalledWith(
        'upgrade-me',
        expect.objectContaining({ peerNodeUuid: PEER_UUID, ...pinned(keys), bearerGraceUntil: expect.any(String) }),
      );
    });
  });

  describe('peer health (unreachable threshold)', () => {
    it('marks a connected peer unreachable after 3 consecutive failed capability probes', async () => {
      const peer = mockPeer({ status: 'connected', consecutiveFailures: 2, presentTokenEncrypted: 'ENC:token' });
      vi.mocked(global.fetch).mockRejectedValue(new Error('timeout'));

      // refreshOnePeer is private — this is the pure logic the plan's testing section asks to cover.
      await (service as unknown as { refreshOnePeer: (p: HubPoolPeer) => Promise<void> }).refreshOnePeer(peer);

      expect(repo.update).toHaveBeenCalledWith(peer.id, expect.objectContaining({ consecutiveFailures: 3, status: 'unreachable' }));
    });

    it('resets the failure count and caches capabilities on a successful probe', async () => {
      const peer = mockPeer({ status: 'connected', consecutiveFailures: 2, presentTokenEncrypted: 'ENC:token' });
      const capabilities = { hardwareTier: 'high', backends: [], updatedAt: new Date().toISOString() };
      vi.mocked(global.fetch).mockResolvedValue(new Response(JSON.stringify(capabilities), { status: 200 }));

      await (service as unknown as { refreshOnePeer: (p: HubPoolPeer) => Promise<void> }).refreshOnePeer(peer);

      expect(repo.update).toHaveBeenCalledWith(peer.id, expect.objectContaining({ consecutiveFailures: 0 }));
    });

    it("notes how many forwards were in flight to the peer when its report arrived, so the proxy can take them out of that report's count", async () => {
      const peer = mockPeer({ status: 'connected', presentTokenEncrypted: 'ENC:token' });
      const capabilities = { hardwareTier: 'high', backends: [], updatedAt: new Date().toISOString(), inFlightRequests: 3 };
      vi.mocked(global.fetch).mockResolvedValue(new Response(JSON.stringify(capabilities), { status: 200 }));
      loadService.acquire(peer.id);

      await (service as unknown as { refreshOnePeer: (p: HubPoolPeer) => Promise<void> }).refreshOnePeer(peer);
      // Finished since: the report still counts it, and the live counter no longer does.
      loadService.release(peer.id);

      expect(loadService.externalLoad(peer.id, 3)).toBe(2);
    });

    it('notes nothing for a probe that failed, and forgets the peers it no longer polls', async () => {
      const gone = mockPeer({ id: 'gone', status: 'connected', presentTokenEncrypted: 'ENC:token' });
      const failing = mockPeer({ id: 'failing', status: 'connected', presentTokenEncrypted: 'ENC:token' });
      loadService.noteReport(gone.id, 2);
      repo.listByStatuses.mockResolvedValue([failing]);
      vi.mocked(global.fetch).mockRejectedValue(new Error('timeout'));
      loadService.acquire(failing.id);

      await (service as unknown as { refreshPeerHealth: () => Promise<void> }).refreshPeerHealth();

      expect(loadService.externalLoad(gone.id, 2)).toBe(2);
      expect(loadService.externalLoad(failing.id, 1)).toBe(1);
    });

    it('keeps polling unreachable rows, not just connected ones', async () => {
      repo.listByStatuses.mockResolvedValue([]);

      await (service as unknown as { refreshPeerHealth: () => Promise<void> }).refreshPeerHealth();

      expect(repo.listByStatuses).toHaveBeenCalledWith(['connected', 'unreachable']);
    });

    it('still probes a switched-off peer but warns only about peers in use', async () => {
      const logger = mock<LoggerService>();
      (service as unknown as { logger: LoggerService }).logger = logger;
      // Through the poll, not `refreshOnePeer`: the poll is what decides a switched-off peer is still probed.
      const poll = (service as unknown as { refreshPeerHealth: () => Promise<void> }).refreshPeerHealth.bind(service);
      vi.mocked(global.fetch).mockRejectedValue(new Error('fetch failed'));

      repo.listByStatuses.mockResolvedValue([
        mockPeer({ status: 'unreachable', consecutiveFailures: 18966, enabled: false, presentTokenEncrypted: 'ENC:token' }),
      ]);
      await poll();

      expect(global.fetch).toHaveBeenCalledTimes(1);
      expect(logger.warn).not.toHaveBeenCalled();
      expect(logger.debug).toHaveBeenCalledWith(expect.stringContaining('capabilities probe'));

      repo.listByStatuses.mockResolvedValue([
        mockPeer({ status: 'unreachable', consecutiveFailures: 4, enabled: true, presentTokenEncrypted: 'ENC:token' }),
      ]);
      await poll();

      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('capabilities probe'));
    });

    it('drives a peer to unreachable and back to connected once it answers again', async () => {
      const capabilities = { hardwareTier: 'high', backends: [], updatedAt: new Date().toISOString() };
      const peer = mockPeer({ status: 'connected', consecutiveFailures: 2, presentTokenEncrypted: 'ENC:token' });
      const refresh = (service as unknown as { refreshOnePeer: (p: HubPoolPeer) => Promise<void> }).refreshOnePeer.bind(service);

      vi.mocked(global.fetch).mockRejectedValueOnce(new Error('timeout'));
      await refresh(peer);
      expect(repo.update).toHaveBeenLastCalledWith(peer.id, expect.objectContaining({ status: 'unreachable' }));

      // The recovery half: the same row, now unreachable, is re-probed and answers.
      vi.mocked(global.fetch).mockResolvedValueOnce(new Response(JSON.stringify(capabilities), { status: 200 }));
      await refresh({ ...peer, status: 'unreachable', consecutiveFailures: 3 });

      expect(repo.update).toHaveBeenLastCalledWith(peer.id, expect.objectContaining({ status: 'connected', consecutiveFailures: 0 }));
    });
  });

  describe('a peer that refuses us: classification, backoff and the operator action', () => {
    const STALE_UUID = 'aaaaaaaa-0000-4000-8000-000000000001';

    function refresh(peer: HubPoolPeer): Promise<void> {
      return (service as unknown as { refreshOnePeer: (p: HubPoolPeer) => Promise<void> }).refreshOnePeer(peer);
    }

    function poll(): Promise<void> {
      return (service as unknown as { refreshPeerHealth: () => Promise<void> }).refreshPeerHealth();
    }

    function refusal(refusalHeader?: string): Response {
      return new Response(JSON.stringify({ statusCode: 401, message: 'Invalid pool peer credentials' }), {
        status: 401,
        headers: refusalHeader ? { 'X-Hub-Pool-Refusal': refusalHeader } : {},
      });
    }

    /** beta-max as its peers held it on 2026-09-16: connected, pinned, and about to be recreated. */
    function stalePeer(overrides: Partial<HubPoolPeer> = {}): HubPoolPeer {
      return mockPeer({
        id: 'beta-max',
        nodeFqdn: 'beta-max.tailxyz.ts.net',
        direction: 'outbound',
        status: 'connected',
        presentTokenEncrypted: 'ENC:token',
        peerNodeUuid: STALE_UUID,
        ...overrides,
      });
    }

    afterEach(() => {
      vi.useRealTimers();
    });

    it('reports a peer whose identity changed as identity_changed, with the exact re-pair commands', async () => {
      const peer = stalePeer();
      repo.listAll.mockResolvedValue([peer]);
      vi.mocked(global.fetch).mockResolvedValue(refusal('identity-mismatch'));

      await refresh(peer);
      const [reported] = (await service.getPoolStatus()).peers;

      expect(reported?.probeFailure).toMatchObject({ kind: 'identity_changed', httpStatus: 401, attempts: 1 });
      expect(reported?.probeFailure?.action).toContain('cihub pool unpair beta-max.tailxyz.ts.net');
      expect(reported?.probeFailure?.action).toContain('cihub pool approve self-hub.tailxyz.ts.net');
      // The identity is never re-pinned from a refusal: the row keeps the UUID the operator approved.
      expect(repo.update).not.toHaveBeenCalledWith(peer.id, expect.objectContaining({ peerNodeUuid: expect.anything() }));
      expect(repo.update).not.toHaveBeenCalledWith(peer.id, expect.objectContaining({ peerPublicKey: expect.anything() }));
    });

    it('takes a changed identity out of routing on the first strike instead of waiting for three', async () => {
      const peer = stalePeer({ consecutiveFailures: 0 });
      vi.mocked(global.fetch).mockResolvedValue(refusal('identity-mismatch'));

      await refresh(peer);

      expect(repo.update).toHaveBeenCalledWith(peer.id, expect.objectContaining({ consecutiveFailures: 1, status: 'unreachable' }));
    });

    describe('a pairing that pins an Ed25519 key alone, from a release before key sets', () => {
      const v1Keys = generatePoolKeyPair();
      const v1Peer = (overrides: Partial<HubPoolPeer> = {}) =>
        stalePeer({
          peerPublicKey: v1Keys.publicKey,
          peerMlDsaPublicKey: null,
          peerKeyAlgorithm: null,
          signedSeenAt: new Date().toISOString(),
          ...overrides,
        });

      beforeEach(() => {
        const selfKeys = generatePoolKeyPair();
        identity.get.mockResolvedValue({
          nodeUuid: '11111111-1111-4111-8111-111111111111',
          ...claimOf(selfKeys),
          privateKey: signingKeysOf(selfKeys),
        });
      });

      it('sends no probe, reports key_retired with the steps for both Hubs, and leaves routing at once', async () => {
        const peer = v1Peer({ consecutiveFailures: 0 });
        repo.listAll.mockResolvedValue([peer]);

        await refresh(peer);
        const [reported] = (await service.getPoolStatus()).peers;

        expect(global.fetch).not.toHaveBeenCalled();
        expect(reported?.probeFailure).toMatchObject({ kind: 'key_retired', httpStatus: null, attempts: 1 });
        // Both rows are stale, so the far side has to unpair too before a new pairing can exist.
        expect(reported?.probeFailure?.action).toContain('on beta-max.tailxyz.ts.net (cihub pool unpair self-hub.tailxyz.ts.net)');
        expect(reported?.probeFailure?.action).toContain('cihub pool unpair beta-max.tailxyz.ts.net');
        expect(repo.update).toHaveBeenCalledWith(peer.id, expect.objectContaining({ consecutiveFailures: 1, status: 'unreachable' }));
        // Kept, not deleted, so the operator can see which Hub it was.
        expect(repo.delete).not.toHaveBeenCalled();
      });

      it('neither signs nor falls back to the bearer token for it', async () => {
        await expect(
          service.peerAuthHeaders(v1Peer({ presentTokenEncrypted: 'ENC:token' }), 'GET', '/api/inference/pool/capabilities'),
        ).rejects.toThrow(/pins an Ed25519 key alone/);
        expect(encryption.decrypt).not.toHaveBeenCalled();
      });

      it('tells the Portal report it needs pairing again, from the row alone, before any probe', () => {
        expect(service.rePairReason(v1Peer({ status: 'connected' }))).toBe('key_retired');
        expect(service.rePairReason(v1Peer({ status: 'unreachable' }))).toBe('key_retired');
      });

      it('shows no key fingerprint for it, since half a key set is not one', async () => {
        repo.listAll.mockResolvedValue([v1Peer()]);

        const [reported] = (await service.getPoolStatus()).peers;

        expect(reported?.peerKeyFingerprint).toBeNull();
        expect(reported?.authMode).toBe('bearer');
      });
    });

    it('does not pin an identity claim that carries no ML-DSA-65 key, and says why', async () => {
      const logger = mock<LoggerService>();
      (service as unknown as { logger: LoggerService }).logger = logger;
      const keys = generatePoolKeyPair();
      repo.findByNodeFqdn.mockResolvedValue(undefined);
      repo.create.mockImplementation(async (data) => mockPeer(data as Partial<HubPoolPeer>));
      const { pin } = service.mintPairingPin();

      await service.receivePairingRequest('requester.tailxyz.ts.net', undefined, 'raw-token-value', {
        pin,
        fromNodeUuid: '22222222-2222-4222-8222-222222222222',
        fromPublicKey: keys.publicKey,
      });

      expect(repo.update).not.toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ peerPublicKey: expect.anything() }));
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('offered an Ed25519 key alone'));
    });

    it('keeps a bare 401 on the three-strike rule, since one can be a restart racing its identity load', async () => {
      const peer = stalePeer({ consecutiveFailures: 0 });
      vi.mocked(global.fetch).mockResolvedValue(refusal());

      await refresh(peer);

      expect(repo.update).toHaveBeenCalledWith(peer.id, expect.objectContaining({ consecutiveFailures: 1, status: 'connected' }));
    });

    it('stops probing a peer that refuses us on every poll, which is what logged 3,169 failures', async () => {
      vi.useFakeTimers({ now: new Date('2026-09-16T12:00:00Z') });
      const peer = stalePeer({ status: 'unreachable', consecutiveFailures: 3 });
      repo.listByStatuses.mockResolvedValue([peer]);
      vi.mocked(global.fetch).mockResolvedValue(refusal('identity-mismatch'));

      await poll();
      expect(global.fetch).toHaveBeenCalledTimes(1);

      // The next regular poll, 30 s later: still inside the backoff, so nothing is sent.
      vi.setSystemTime(new Date('2026-09-16T12:00:30Z'));
      await poll();
      expect(global.fetch).toHaveBeenCalledTimes(1);

      // Past the window, it is probed again, and the window after that is longer.
      vi.setSystemTime(new Date('2026-09-16T12:01:01Z'));
      await poll();
      expect(global.fetch).toHaveBeenCalledTimes(2);
      repo.listAll.mockResolvedValue([peer]);
      const [reported] = (await service.getPoolStatus()).peers;
      expect(reported?.probeFailure).toMatchObject({ attempts: 2, since: '2026-09-16T12:00:00.000Z', nextProbeAt: '2026-09-16T12:03:01.000Z' });
    });

    it('never backs off an unreachable peer, so a node that comes back rejoins on the next poll', async () => {
      vi.useFakeTimers({ now: new Date('2026-09-16T12:00:00Z') });
      const peer = stalePeer({ status: 'unreachable', consecutiveFailures: 3 });
      repo.listByStatuses.mockResolvedValue([peer]);
      vi.mocked(global.fetch).mockRejectedValue(new TypeError('fetch failed'));

      await poll();
      vi.setSystemTime(new Date('2026-09-16T12:00:30Z'));
      await poll();

      expect(global.fetch).toHaveBeenCalledTimes(2);
      repo.listAll.mockResolvedValue([peer]);
      expect((await service.getPoolStatus()).peers[0]?.probeFailure).toMatchObject({ kind: 'unreachable', nextProbeAt: null, action: null });
    });

    it('clears the failure once the peer answers again, so status stops telling the operator to re-pair', async () => {
      const peer = stalePeer();
      repo.listAll.mockResolvedValue([peer]);
      vi.mocked(global.fetch).mockResolvedValueOnce(refusal('identity-mismatch'));
      await refresh(peer);

      vi.mocked(global.fetch).mockResolvedValue(
        new Response(JSON.stringify({ hardwareTier: 'high', backends: [], updatedAt: new Date().toISOString() }), { status: 200 }),
      );
      await refresh(peer);

      expect((await service.getPoolStatus()).peers[0]?.probeFailure).toBeNull();
    });

    it('starts a new run when the kind changes, so a peer that stops refusing is not left backed off', async () => {
      const peer = stalePeer();
      repo.listAll.mockResolvedValue([peer]);
      vi.mocked(global.fetch).mockResolvedValueOnce(refusal('identity-mismatch'));
      await refresh(peer);
      vi.mocked(global.fetch).mockRejectedValueOnce(new TypeError('fetch failed'));
      await refresh(peer);

      expect((await service.getPoolStatus()).peers[0]?.probeFailure).toMatchObject({ kind: 'unreachable', attempts: 1, nextProbeAt: null });
    });

    it('forgets the failure when the operator unpairs, so a re-pair under the same id starts clean', async () => {
      const peer = stalePeer();
      vi.mocked(global.fetch).mockResolvedValueOnce(refusal('identity-mismatch'));
      await refresh(peer);
      repo.findById.mockResolvedValue(peer);
      vi.mocked(global.fetch).mockResolvedValue(refusal());

      await service.removePeer(peer.id);
      repo.listAll.mockResolvedValue([peer]);

      expect((await service.getPoolStatus()).peers[0]?.probeFailure).toBeNull();
    });

    it.each([
      ['identity-mismatch', 'identity_changed'],
      [undefined, 'unauthorized'],
    ])('tells the Portal report a refused link needs pairing again only once the row is unreachable (%s)', async (header, kind) => {
      const peer = stalePeer();
      vi.mocked(global.fetch).mockResolvedValue(refusal(header));

      await refresh(peer);
      await refresh(peer);

      expect(service.rePairReason(peer)).toBeUndefined();
      expect(service.rePairReason({ ...peer, status: 'unreachable' })).toBe(kind);
    });

    it('tells the Portal report a changed identity at the first refusal, and a bare 401 only at the second', async () => {
      // Both rows were already `unreachable`, as a peer that is restarting is. One 401 from it can be that restart.
      const recreated = stalePeer({ id: 'recreated', status: 'unreachable', consecutiveFailures: 3 });
      const restarting = stalePeer({ id: 'restarting', status: 'unreachable', consecutiveFailures: 3 });
      vi.mocked(global.fetch).mockResolvedValueOnce(refusal('identity-mismatch')).mockResolvedValueOnce(refusal()).mockResolvedValueOnce(refusal());

      await refresh(recreated);
      await refresh(restarting);

      expect(service.rePairReason(recreated)).toBe('identity_changed');
      expect(service.rePairReason(restarting)).toBeUndefined();

      await refresh(restarting);

      expect(service.rePairReason(restarting)).toBe('unauthorized');
    });

    it('gives the Portal report no reason for a peer that simply does not answer', async () => {
      const peer = stalePeer({ status: 'unreachable', consecutiveFailures: 3 });
      vi.mocked(global.fetch).mockRejectedValue(new TypeError('fetch failed'));

      await refresh(peer);

      expect(service.rePairReason(peer)).toBeUndefined();
    });

    it.each([
      ['identity-mismatch', 'identity_changed'],
      [undefined, 'unauthorized'],
    ])('keeps warning when a switched-off peer refuses this Hub (%s)', async (header, kind) => {
      const logger = mock<LoggerService>();
      (service as unknown as { logger: LoggerService }).logger = logger;
      const peer = stalePeer({ enabled: false, status: 'unreachable', consecutiveFailures: 3 });
      repo.listAll.mockResolvedValue([peer]);
      vi.mocked(global.fetch).mockResolvedValue(refusal(header));

      await refresh(peer);

      expect((await service.getPoolStatus()).peers[0]?.probeFailure?.kind).toBe(kind);
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('cihub pool unpair beta-max.tailxyz.ts.net'));
      expect(logger.debug).not.toHaveBeenCalledWith(expect.stringContaining('capabilities probe'));
    });

    it('warns when a PIN pairing request is swallowed by the stale row it is meant to replace', async () => {
      const logger = mock<LoggerService>();
      (service as unknown as { logger: LoggerService }).logger = logger;
      const peer = stalePeer({ nodeFqdn: 'peer-hub.tailxyz.ts.net' });
      vi.mocked(global.fetch).mockResolvedValueOnce(refusal('identity-mismatch'));
      await refresh(peer);
      repo.findByNodeFqdn.mockResolvedValue(peer);

      await service.receivePairingRequest('peer-hub.tailxyz.ts.net', undefined, 'a'.repeat(64));

      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('Run cihub pool unpair peer-hub.tailxyz.ts.net here first'));
    });

    it('warns about a PIN pairing request from a new identity at a paired name even after a restart forgot the probe verdict', async () => {
      // The recreated node is the one following the re-pair steps from its side. No probe has failed
      // in this process yet, but the PIN proves the claimed UUID, and it is not the pinned one.
      const logger = mock<LoggerService>();
      (service as unknown as { logger: LoggerService }).logger = logger;
      repo.findByNodeFqdn.mockResolvedValue(stalePeer({ nodeFqdn: 'peer-hub.tailxyz.ts.net' }));
      const { pin } = pairingPins.mint();

      await service.receivePairingRequest('peer-hub.tailxyz.ts.net', undefined, 'a'.repeat(64), {
        pin,
        fromNodeUuid: 'bbbbbbbb-0000-4000-8000-000000000002',
      });

      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('Run cihub pool unpair peer-hub.tailxyz.ts.net here first'));
    });

    it('does not claim a stale pairing for an unauthenticated request or the identity already pinned', async () => {
      const logger = mock<LoggerService>();
      (service as unknown as { logger: LoggerService }).logger = logger;
      repo.findByNodeFqdn.mockResolvedValue(stalePeer({ nodeFqdn: 'peer-hub.tailxyz.ts.net' }));

      // Without a PIN the claimed UUID is anyone's to write, so it proves nothing.
      await service.receivePairingRequest('peer-hub.tailxyz.ts.net', undefined, 'a'.repeat(64), {
        fromNodeUuid: 'bbbbbbbb-0000-4000-8000-000000000002',
      });
      await service.receivePairingRequest('peer-hub.tailxyz.ts.net', undefined, 'a'.repeat(64), {
        pin: pairingPins.mint().pin,
        fromNodeUuid: STALE_UUID,
      });

      expect(logger.warn).not.toHaveBeenCalledWith(expect.stringContaining('stale pairing'));
    });
  });

  describe('removePeer', () => {
    it('deletes the row and tells the peer to drop its half of the pairing', async () => {
      const peer = mockPeer({ id: 'remove-me', status: 'connected', presentTokenEncrypted: 'ENC:their-token' });
      repo.findById.mockResolvedValue(peer);
      vi.mocked(global.fetch).mockResolvedValue(new Response('{}', { status: 200 }));

      await service.removePeer('remove-me');

      expect(repo.delete).toHaveBeenCalledWith('remove-me');
      const [url, init] = vi.mocked(global.fetch).mock.calls[0] as [string, RequestInit];
      expect(url).toContain('peer-hub.tailxyz.ts.net/api/inference/pool/pair/unpair');
      expect((init.headers as Record<string, string>).Authorization).toBe('Bearer their-token');
    });

    it('still removes the row when the unpair callback fails', async () => {
      const peer = mockPeer({ id: 'remove-me', status: 'connected', presentTokenEncrypted: 'ENC:their-token' });
      repo.findById.mockResolvedValue(peer);
      vi.mocked(global.fetch).mockRejectedValue(new Error('network down'));

      await expect(service.removePeer('remove-me')).resolves.toBeUndefined();

      expect(repo.delete).toHaveBeenCalledWith('remove-me');
    });
  });

  describe('getOwnCapabilities', () => {
    /** Held so a test can vary one field of the status without restating the whole shape. */
    let ownStatus: InferenceStatus;

    beforeEach(() => {
      ownStatus = {
        hardwareTier: 'high',
        backends: [{ type: 'ollama', running: true, healthy: true, url: 'http://ollama:11434', modelsLoaded: 1 }],
        models: [],
        memoryBudget: {
          totalVramMb: 24576,
          totalRamMb: 65536,
          systemReservedRamMb: 8192,
          dockerOverheadMb: 2048,
          appContainerBudgetMb: 8192,
          modelBudgetVramMb: 20480,
          modelBudgetRamMb: 32768,
          modelUsedVramMb: 0,
          modelUsedRamMb: 0,
          pinnedVramMb: 0,
          pinnedRamMb: 0,
        },
        cloudProviders: [],
      };
      inferenceRouter.getStatus.mockResolvedValue(ownStatus);
      inferenceRouter.listModels.mockResolvedValue([
        {
          id: 'llama3.2:3b',
          object: 'model',
          created: 0,
          owned_by: 'local:ollama',
          state: 'loaded',
          backend: 'ollama',
          modality: ['text'],
          local: true,
        },
      ]);
    });

    it('publishes the queue depth peers rank this node on', async () => {
      loadService.acquire(LOCAL_CANDIDATE_KEY);
      loadService.acquire(LOCAL_CANDIDATE_KEY);

      const capabilities = await service.getOwnCapabilities();

      // Without this a node saturated by its own apps is indistinguishable from an idle one: the
      // polling peer can only count the work it forwarded itself.
      expect(capabilities.inFlightRequests).toBe(2);
      expect(capabilities.backends).toEqual([{ type: 'ollama', healthy: true, modelsLoaded: ['llama3.2:3b'] }]);
    });

    it('advertises a model the Hub has tracked once, under the id its engine knows it by', async () => {
      const row = {
        object: 'model',
        created: 0,
        owned_by: 'local:ollama',
        state: 'loaded',
        backend: 'ollama',
        modality: ['text'],
        local: true,
      } as const;
      inferenceRouter.listModels.mockResolvedValue([
        { ...row, id: 'gemma3-270m', backend_model_id: 'gemma3:270m' },
        { ...row, id: 'gemma3:270m' },
        // `:latest` is the same model to Ollama, so these two are one as well.
        { ...row, id: 'nomic-embed-text', backend_model_id: 'nomic-embed-text' },
        { ...row, id: 'nomic-embed-text:latest' },
        // The engine doesn't list this one, so the catalog id is all there is to advertise.
        { ...row, id: 'qwen3-5-9b', backend_model_id: 'qwen3.5:9b', state: 'pulled' },
      ]);

      const capabilities = await service.getOwnCapabilities();

      expect(capabilities.backends).toEqual([
        { type: 'ollama', healthy: true, modelsLoaded: ['gemma3:270m', 'nomic-embed-text:latest', 'qwen3-5-9b'] },
      ]);
    });

    it("treats Lemonade's user. namespace as the same model when it advertises a tracked one", async () => {
      inferenceRouter.getStatus.mockResolvedValue({
        ...ownStatus,
        backends: [{ ...ownStatus.backends[0], type: 'lemonade' }],
      });
      const row = {
        object: 'model',
        created: 0,
        owned_by: 'local:lemonade',
        state: 'loaded',
        backend: 'lemonade',
        modality: ['text'],
        local: true,
      } as const;
      inferenceRouter.listModels.mockResolvedValue([
        { ...row, id: 'nomic-embed-text-v1-5-lemonade', backend_model_id: 'nomic-embed-text-v1.5-GGUF' },
        { ...row, id: 'user.nomic-embed-text-v1.5-GGUF' },
      ]);

      const capabilities = await service.getOwnCapabilities();

      expect(capabilities.backends).toEqual([{ type: 'lemonade', healthy: true, modelsLoaded: ['user.nomic-embed-text-v1.5-GGUF'] }]);
    });

    // oMLX does not list the catalog's `mlx-community/<name>` that a tracked row carries (0.7.3.dev1, measured): a
    // model directory is listed by its own name, the Hugging Face cache by `<org>--<name>`.
    it("treats oMLX's own spellings as the same model when it advertises a tracked one", async () => {
      inferenceRouter.getStatus.mockResolvedValue({
        ...ownStatus,
        backends: [{ ...ownStatus.backends[0], type: 'omlx' }],
      });
      const row = {
        object: 'model',
        created: 0,
        owned_by: 'local:omlx',
        state: 'loaded',
        backend: 'omlx',
        modality: ['text'],
        local: true,
      } as const;
      inferenceRouter.listModels.mockResolvedValue([
        { ...row, id: 'qwen3-8b-mlx', backend_model_id: 'mlx-community/Qwen3-8B-4bit' },
        { ...row, id: 'Qwen3-8B-4bit' },
        { ...row, id: 'llama3-2-3b-mlx', backend_model_id: 'mlx-community/Llama-3.2-3B-Instruct-4bit' },
        { ...row, id: 'mlx-community--Llama-3.2-3B-Instruct-4bit' },
        // oMLX does not list this one, so the catalog id is all there is to advertise.
        { ...row, id: 'gemma4-e4b-mlx', backend_model_id: 'mlx-community/gemma-4-e4b-it-4bit', state: 'pulled' },
      ]);

      const capabilities = await service.getOwnCapabilities();

      expect(capabilities.backends).toEqual([
        { type: 'omlx', healthy: true, modelsLoaded: ['Qwen3-8B-4bit', 'mlx-community--Llama-3.2-3B-Instruct-4bit', 'gemma4-e4b-mlx'] },
      ]);
    });

    it('keeps a model when both of its spellings are tracked rows', async () => {
      const row = {
        object: 'model',
        created: 0,
        owned_by: 'local:ollama',
        state: 'loaded',
        backend: 'ollama',
        modality: ['text'],
        local: true,
      } as const;
      inferenceRouter.listModels.mockResolvedValue([
        { ...row, id: 'embedder', backend_model_id: 'embedder' },
        { ...row, id: 'embedder:latest', backend_model_id: 'embedder:latest' },
      ]);

      const capabilities = await service.getOwnCapabilities();

      expect(capabilities.backends[0]?.modelsLoaded).toEqual(['embedder', 'embedder:latest']);
    });

    it('does not advertise a model the local engine has been unable to serve', async () => {
      inferenceRouter.getStatus.mockResolvedValue({
        ...ownStatus,
        backends: ownStatus.backends.map((b) => ({ ...b, unservableModels: ['llama3.2:3b'] })),
      });

      const capabilities = await service.getOwnCapabilities();

      // This snapshot is what every peer ranks us on. Advertising a model that fails on arrival
      // sends us other nodes' work for it, and unlike a local mis-route the peer cannot find out
      // until it has already handed the request over.
      expect(capabilities.backends).toEqual([{ type: 'ollama', healthy: true, modelsLoaded: [] }]);
    });

    it('reports an idle node as zero rather than omitting the figure', async () => {
      // `undefined` is the wire signal for "this build cannot measure it", and peers rank that as
      // mid-load — an idle node must not be handed that penalty.
      await expect(service.getOwnCapabilities()).resolves.toMatchObject({ inFlightRequests: 0 });
    });

    it('builds the model inventory once for concurrent callers instead of fanning out twice', async () => {
      // getStatus + listModels are twelve uncached backend health checks between them; a peer probe
      // arriving alongside an operator status poll must not pay for it twice.
      await Promise.all([service.getOwnCapabilities(), service.getOwnCapabilities()]);

      expect(inferenceRouter.getStatus).toHaveBeenCalledTimes(1);
      expect(inferenceRouter.listModels).toHaveBeenCalledTimes(1);
    });

    it('reuses the cached inventory but re-reads the queue depth on every call', async () => {
      await service.getOwnCapabilities();
      loadService.acquire(LOCAL_CANDIDATE_KEY);

      const second = await service.getOwnCapabilities();

      expect(inferenceRouter.getStatus).toHaveBeenCalledTimes(1);
      // A cached load figure would tell a ranking peer we are idle while our engines are busy.
      expect(second.inFlightRequests).toBe(1);
    });

    /**
     * The regression that evicted a healthy node from a live pool.
     *
     * The caller most likely to find an expired entry is a peer's health probe, and the rebuild it
     * would otherwise wait on measured 10.0s on a loaded appliance against a 15s budget — three
     * overruns and the peer is `unreachable`. A stale entry must therefore be SERVED, not awaited.
     */
    it('serves a stale inventory immediately and refreshes behind the caller', async () => {
      vi.useFakeTimers();
      try {
        await service.getOwnCapabilities();
        expect(inferenceRouter.getStatus).toHaveBeenCalledTimes(1);

        // Past the TTL, well inside the staleness ceiling — the window every 30s peer probe lands in.
        vi.advanceTimersByTime(25_000);

        // A rebuild that never settles: if the read awaited it, this call could not resolve at all.
        inferenceRouter.getStatus.mockReturnValue(new Promise(() => {}) as never);

        const stale = await service.getOwnCapabilities();

        expect(stale.backends).toBeDefined();
        // Served from cache, and the refresh was still kicked off for the next caller.
        expect(inferenceRouter.getStatus).toHaveBeenCalledTimes(2);
      } finally {
        vi.useRealTimers();
      }
    });
  });

  /**
   * The install-time defect fence.
   *
   * `hasConnectedPeers()` is consulted ONCE per app, at install time, by
   * `inference-env-resolver.ts` when it decides whether that app's `CI_LLM_BASE_URL` points at the
   * pool proxy or straight at a backend. If either kill switch reached `listConnectedPeers()`, an
   * app created while the switch was off would be pointed away from the pool permanently, and
   * turning the switch back on would not bring it back. The routing filter lives in
   * `PoolProxyService.buildCandidateList` instead.
   */
  describe('listConnectedPeers is not a routing decision', () => {
    it('returns a disabled peer, because the row is still a connected peer', async () => {
      repo.listByStatus.mockResolvedValue([mockPeer({ id: 'p1', status: 'connected', enabled: false })]);

      expect((await service.listConnectedPeers()).map((p) => p.id)).toEqual(['p1']);
    });

    it('keeps hasConnectedPeers true with outbound off, so no app is repointed at a backend URL', async () => {
      repo.listByStatus.mockResolvedValue([mockPeer({ id: 'p1', status: 'connected' })]);
      setPoolPreferences({ poolOutboundEnabled: false });

      expect(await service.hasConnectedPeers()).toBe(true);
    });

    it('keeps hasConnectedPeers true when every peer is disabled, for the same reason', async () => {
      repo.listByStatus.mockResolvedValue([mockPeer({ id: 'p1', status: 'connected', enabled: false })]);

      expect(await service.hasConnectedPeers()).toBe(true);
    });

    it('still goes false under the MASTER switch, which is the documented "this Hub has left the pool"', async () => {
      repo.listByStatus.mockResolvedValue([mockPeer({ id: 'p1', status: 'connected' })]);
      setPoolPreferences({ poolEnabled: false });

      expect(await service.hasConnectedPeers()).toBe(false);
    });
  });

  describe('inboundRefusal', () => {
    it('serves normally at the defaults', () => {
      expect(service.inboundRefusal(mockPeer({ status: 'connected' }))).toBeNull();
    });

    it('names the per-peer switch ahead of the direction, since that is the one to flip', () => {
      setPoolPreferences({ poolInboundEnabled: false });

      expect(service.inboundRefusal(mockPeer({ enabled: false }))).toBe('peer_disabled');
    });

    it('refuses every peer when inbound pooling is off', () => {
      setPoolPreferences({ poolInboundEnabled: false });

      expect(service.inboundRefusal(mockPeer({ enabled: true }))).toBe('inbound_disabled');
    });

    it('is unaffected by the OUTBOUND switch — a node that stops sending still serves', () => {
      setPoolPreferences({ poolOutboundEnabled: false });

      expect(service.inboundRefusal(mockPeer({ enabled: true }))).toBeNull();
    });
  });

  describe('container counts on the wire and in the status payload', () => {
    const rollup = { running: 4, stopped: 1, total: 5, cpuPercent: 37.5, memoryBytes: 2_147_483_648 };

    beforeEach(() => {
      inferenceRouter.getStatus.mockResolvedValue({
        hardwareTier: 'high',
        backends: [{ type: 'ollama', running: true, healthy: true, url: 'http://ollama:11434', modelsLoaded: 1 }],
        models: [],
        memoryBudget: { totalVramMb: 24576, totalRamMb: 65536, systemReservedRamMb: 8192, dockerOverheadMb: 2048, availableForModelsMb: 20480 },
      } as unknown as InferenceStatus);
      inferenceRouter.listModels.mockResolvedValue([] as never);
    });

    describe('getOwnCapabilities', () => {
      it('publishes the counts and totals the local monitor already sampled', async () => {
        containerSampler.containerRollup.mockReturnValue(rollup);

        const capabilities = await service.getOwnCapabilities();

        expect(capabilities.containers).toEqual(rollup);
      });

      it('OMITS the key entirely when the operator opted out, rather than publishing zeros', async () => {
        setPoolPreferences({ poolShareContainerStats: false });
        containerSampler.containerRollup.mockReturnValue(rollup);

        const capabilities = await service.getOwnCapabilities();

        // Opting out and running an older build are deliberately the same thing on the wire: both
        // mean "we cannot tell you". Zeros would mean "this box is idle", which is a different
        // claim and, here, a false one — five containers are running.
        expect(capabilities).not.toHaveProperty('containers');
      });

      it('does not ask the sampler at all once sharing is off', async () => {
        setPoolPreferences({ poolShareContainerStats: false });

        await service.getOwnCapabilities();

        expect(containerSampler.containerRollup).not.toHaveBeenCalled();
      });

      it('OMITS the key when the local monitor has no recent sample', async () => {
        containerSampler.containerRollup.mockReturnValue(null);

        const capabilities = await service.getOwnCapabilities();

        // Nothing measured yet, or measurement failing. Either way this node has no claim to make,
        // and a peer must read "not reported" rather than an idle machine.
        expect(capabilities).not.toHaveProperty('containers');
      });

      it('OMITS the key when no sampler is wired up at all', async () => {
        // The failure mode of reaching AppsModule lazily: a token that never resolves. It has to
        // degrade to "not reported" rather than to zeros or to a thrown capabilities probe, which
        // would take the node out of the pool entirely.
        moduleRef.get.mockImplementation(() => {
          throw new Error('Nest could not find POOL_CONTAINER_SAMPLER');
        });

        const capabilities = await service.getOwnCapabilities();

        expect(capabilities).not.toHaveProperty('containers');
        expect(capabilities.hardwareTier).toBe('high');
      });

      it('publishes an all-zero rollup, which is a claim and not an absence', async () => {
        const idle = { running: 0, stopped: 0, total: 0, cpuPercent: 0, memoryBytes: 0 };
        containerSampler.containerRollup.mockReturnValue(idle);

        const capabilities = await service.getOwnCapabilities();

        // The one case that must NOT be omitted: the monitor looked and found nothing running.
        expect(capabilities.containers).toEqual(idle);
      });

      it('is not swallowed by the inventory cache — a moving count moves inside the TTL', async () => {
        containerSampler.containerRollup.mockReturnValue({ ...rollup, running: 1, stopped: 0, total: 1 });
        const first = await service.getOwnCapabilities();

        containerSampler.containerRollup.mockReturnValue({ ...rollup, running: 6, stopped: 0, total: 6 });
        const second = await service.getOwnCapabilities();

        expect(first.containers?.total).toBe(1);
        expect(second.containers?.total).toBe(6);
        expect(inferenceRouter.getStatus).toHaveBeenCalledTimes(1);
      });

      it('stays honest while refusing inbound work', async () => {
        containerSampler.containerRollup.mockReturnValue(rollup);

        const capabilities = await service.getOwnCapabilities(false);

        // Container counts are a HEALTH signal, not an offer of work, so they follow
        // `inFlightRequests` and not `backends`. Blanking them would draw a loaded machine as an
        // idle one at the exact moment an operator is looking to find out why it stopped taking work.
        expect(capabilities.backends).toEqual([]);
        expect(capabilities.acceptingWork).toBe(false);
        expect(capabilities.containers).toEqual(rollup);
        expect(capabilities.inFlightRequests).toBe(0);
      });
    });

    describe('getPoolStatus', () => {
      function peerWith(id: string, capabilities: Record<string, unknown>, lastSeenAt = new Date().toISOString()): HubPoolPeer {
        return mockPeer({ id, status: 'connected', lastSeenAt, lastCapabilities: capabilities as unknown as Record<string, unknown> });
      }

      const baseCapabilities = { hardwareTier: 'high', backends: [], updatedAt: new Date().toISOString() };

      it('reports a peer rollup that survived the clamp', async () => {
        repo.listAll.mockResolvedValue([peerWith('p1', { ...baseCapabilities, containers: rollup })]);

        const status = await service.getPoolStatus();

        expect(status.peers[0]?.containers).toEqual(rollup);
      });

      it('reports a peer genuine zeros as zeros', async () => {
        const idle = { running: 0, stopped: 0, total: 0, cpuPercent: 0, memoryBytes: 0 };
        repo.listAll.mockResolvedValue([peerWith('p1', { ...baseCapabilities, containers: idle })]);

        const status = await service.getPoolStatus();

        expect(status.peers[0]?.containers).toEqual(idle);
      });

      it('shows null for a peer that reported nothing — an older build, or one opted out', async () => {
        repo.listAll.mockResolvedValue([peerWith('p1', baseCapabilities)]);

        const status = await service.getPoolStatus();

        expect(status.peers[0]?.containers).toBeNull();
      });

      it('shows null for a stale snapshot rather than an hour-old count drawn as current', async () => {
        const stale = peerWith('p1', { ...baseCapabilities, containers: rollup }, new Date(Date.now() - 10 * 60_000).toISOString());
        repo.listAll.mockResolvedValue([stale]);

        const status = await service.getPoolStatus();

        expect(status.peers[0]?.containers).toBeNull();
      });

      it.each([
        ['negative counts', { running: -3, stopped: -1, total: -4, cpuPercent: -1, memoryBytes: -1 }],
        ['an absurd count', { running: 999_999_999, stopped: 0, total: 999_999_999, cpuPercent: 0, memoryBytes: 0 }],
        ['non-finite figures', { running: 1, stopped: 0, total: 1, cpuPercent: Number.NaN, memoryBytes: Number.POSITIVE_INFINITY }],
        ['wrong types', { running: '4', stopped: 'one', total: [5], cpuPercent: {}, memoryBytes: null }],
        ['a bare string', 'lots of them'],
        ['an array', [1, 2, 3]],
        ['more running than exist', { running: 40, stopped: 0, total: 4, cpuPercent: 1, memoryBytes: 1 }],
      ])('shows null for the hostile payload %s', async (_label, hostile) => {
        repo.listAll.mockResolvedValue([peerWith('p1', { ...baseCapabilities, containers: hostile })]);

        const status = await service.getPoolStatus();

        // A peer is a remote machine and `last_capabilities` is jsonb it fully controls. A number
        // routing (or an operator) would not believe must not reach the card at all, and it must
        // never be replaced with a plausible-looking zero.
        expect(status.peers[0]?.containers).toBeNull();
      });
    });
  });

  describe('prompt ceiling on the wire and in the status payload', () => {
    beforeEach(() => {
      inferenceRouter.getStatus.mockResolvedValue({
        hardwareTier: 'cpu-only',
        backends: [{ type: 'ollama', running: true, healthy: true, url: 'http://ollama:11434', modelsLoaded: 1 }],
        models: [],
        memoryBudget: { totalVramMb: 0, totalRamMb: 65536, systemReservedRamMb: 8192, dockerOverheadMb: 2048, availableForModelsMb: 20480 },
      } as unknown as InferenceStatus);
      inferenceRouter.listModels.mockResolvedValue([] as never);
    });

    afterEach(() => {
      vi.unstubAllEnvs();
    });

    describe('getOwnCapabilities', () => {
      it('advertises the ceiling so the entry node can route a long prompt elsewhere', async () => {
        setPoolPreferences({ poolMaxPromptTokens: 16_000 });

        const capabilities = await service.getOwnCapabilities();

        expect(capabilities.maxPromptTokens).toBe(16_000);
      });

      it('OMITS the key when there is no ceiling, which is exactly what an older build sends', async () => {
        const capabilities = await service.getOwnCapabilities();

        expect(capabilities).not.toHaveProperty('maxPromptTokens');
      });

      it('advertises the env override rather than the stored setting', async () => {
        setPoolPreferences({ poolMaxPromptTokens: 32_000 });
        vi.stubEnv('HUB_POOL_MAX_PROMPT_TOKENS', '16000');

        const capabilities = await service.getOwnCapabilities();

        expect(capabilities.maxPromptTokens).toBe(16_000);
      });

      it('keeps advertising it while refusing inbound work, so a peer card does not see it flicker', async () => {
        setPoolPreferences({ poolMaxPromptTokens: 16_000 });

        const capabilities = await service.getOwnCapabilities(false);

        expect(capabilities.acceptingWork).toBe(false);
        expect(capabilities.maxPromptTokens).toBe(16_000);
      });

      it('advertises the handout context cap, and omits the key when there is none, like the ceiling', async () => {
        configuration.getInferencePreferences.mockReturnValue({ maxNumCtx: 16_384 } as never);
        expect((await service.getOwnCapabilities()).maxNumCtx).toBe(16_384);
        // Refusing inbound work does not blank it: it describes the engine, not an offer of work.
        expect((await service.getOwnCapabilities(false)).maxNumCtx).toBe(16_384);

        configuration.getInferencePreferences.mockReturnValue({ maxNumCtx: null } as never);
        expect(await service.getOwnCapabilities()).not.toHaveProperty('maxNumCtx');
      });

      it('advertises the Ollama slot count, and omits the key when none is stated, like the cap', async () => {
        configuration.getInferencePreferences.mockReturnValue({ ollamaSlots: 4 } as never);
        expect((await service.getOwnCapabilities()).ollamaSlots).toBe(4);
        // Refusing inbound work does not blank it: it describes the daemon, not an offer of work.
        expect((await service.getOwnCapabilities(false)).ollamaSlots).toBe(4);

        configuration.getInferencePreferences.mockReturnValue({ ollamaSlots: null } as never);
        expect(await service.getOwnCapabilities()).not.toHaveProperty('ollamaSlots');
      });

      it('picks up a settings change on the next poll, not the next restart', async () => {
        const before = await service.getOwnCapabilities();
        setPoolPreferences({ poolMaxPromptTokens: 16_000 });
        const after = await service.getOwnCapabilities();

        expect(before).not.toHaveProperty('maxPromptTokens');
        expect(after.maxPromptTokens).toBe(16_000);
        // The inventory is cached; the ceiling is not part of what that cache may pin.
        expect(inferenceRouter.getStatus).toHaveBeenCalledTimes(1);
      });
    });

    describe('getPoolStatus', () => {
      function peerWith(id: string, capabilities: Record<string, unknown>): HubPoolPeer {
        return mockPeer({ id, status: 'connected', lastCapabilities: capabilities as unknown as Record<string, unknown> });
      }
      const baseCapabilities = { hardwareTier: 'high', backends: [], updatedAt: new Date().toISOString() };

      it("shows this node's effective ceiling and that the setting put it there", async () => {
        repo.listAll.mockResolvedValue([]);
        setPoolPreferences({ poolMaxPromptTokens: 16_000 });

        const status = await service.getPoolStatus();

        expect(status.localNode).toMatchObject({ maxPromptTokens: 16_000, maxPromptTokensSetBy: 'setting' });
        // `settings` stays the stored value, which is what a form renders.
        expect(status.settings.poolMaxPromptTokens).toBe(16_000);
      });

      it('says when the .env sets the ceiling, so a PATCH that changes nothing is explained', async () => {
        repo.listAll.mockResolvedValue([]);
        vi.stubEnv('HUB_POOL_MAX_PROMPT_TOKENS', '8000');

        const status = await service.getPoolStatus();

        expect(status.localNode).toMatchObject({ maxPromptTokens: 8_000, maxPromptTokensSetBy: 'env' });
        expect(status.settings.poolMaxPromptTokens).toBeNull();
      });

      it('reports no ceiling as null, not as an absent field', async () => {
        repo.listAll.mockResolvedValue([]);

        const status = await service.getPoolStatus();

        expect(status.localNode.maxPromptTokens).toBeNull();
        expect(status.localNode.maxPromptTokensSetBy).toBeNull();
      });

      it("shows each peer's advertised ceiling as routing reads it: set, absent (older build), or unbelievable", async () => {
        repo.listAll.mockResolvedValue([
          peerWith('fzzy', { ...baseCapabilities, maxPromptTokens: 16_000 }),
          peerWith('old-build', baseCapabilities),
          peerWith('garbled', { ...baseCapabilities, maxPromptTokens: 'sixteen thousand' }),
        ]);

        const status = await service.getPoolStatus();

        expect(status.peers.map((peer) => [peer.id, peer.maxPromptTokens])).toEqual([
          ['fzzy', 16_000],
          ['old-build', null],
          ['garbled', null],
        ]);
      });

      /**
       * `/pool/peers` lists the fleet; `/pool/status` draws the card. A cap decides which nodes a
       * large window may be placed on, so the two must not disagree about it — and neither may be
       * left to read the raw jsonb, which the peer writes.
       */
      it('reports the same clamped cap to the status card and to the peers list, for every reading', async () => {
        const rows = [
          peerWith('core-17', { ...baseCapabilities, maxNumCtx: 16_384 }),
          peerWith('old-build', baseCapabilities),
          peerWith('garbled', { ...baseCapabilities, maxNumCtx: 'sixteen k' }),
          peerWith('never-probed', null as unknown as Record<string, unknown>),
        ];
        repo.listAll.mockResolvedValue(rows);

        const status = await service.getPoolStatus();

        expect(status.peers.map((peer) => [peer.id, peer.maxNumCtx])).toEqual([
          ['core-17', 16_384],
          ['old-build', null],
          ['garbled', null],
          ['never-probed', null],
        ]);
        // The helper `/pool/peers` calls, on the same rows, with the same answers.
        expect(rows.map((peer) => service.peerContextCap(peer))).toEqual([16_384, null, null, null]);
      });
    });
  });

  describe('throughput on the wire and in the status payload', () => {
    const MODEL = 'qwen3-coder:30b';
    const LOCAL = { nodeKey: LOCAL_CANDIDATE_KEY, backend: 'ollama', model: MODEL } as const;

    beforeEach(() => {
      inferenceRouter.getStatus.mockResolvedValue({
        hardwareTier: 'cpu-only',
        backends: [{ type: 'ollama', running: true, healthy: true, url: 'http://ollama:11434', modelsLoaded: 1 }],
        models: [],
        memoryBudget: { totalVramMb: 0, totalRamMb: 65536, systemReservedRamMb: 8192, dockerOverheadMb: 2048, availableForModelsMb: 20480 },
      } as unknown as InferenceStatus);
      inferenceRouter.listModels.mockResolvedValue([] as never);
    });

    describe('getOwnCapabilities', () => {
      it("advertises what this node's own engines were timed at, so an entry node that never sent it a long prompt still knows", async () => {
        throughput.recordPrefill(LOCAL, { promptTokens: 46_000, ms: 922_000, deadline: true });

        const capabilities = await service.getOwnCapabilities();

        expect(capabilities.throughput).toEqual([
          {
            model: MODEL,
            backend: 'ollama',
            prefill: [expect.objectContaining({ fromTokens: 32_768, promptTokens: 46_000, deadline: true })],
            decode: null,
          },
        ]);
      });

      it('OMITS the key when nothing has been timed, which is exactly what an older build sends', async () => {
        expect(await service.getOwnCapabilities()).not.toHaveProperty('throughput');
      });

      it("never advertises what it timed about a peer — only a node's own engines", async () => {
        throughput.recordPrefill({ ...LOCAL, nodeKey: 'peer-1' }, { promptTokens: 46_000, ms: 922_000, deadline: true });

        expect(await service.getOwnCapabilities()).not.toHaveProperty('throughput');
      });

      it('keeps advertising while refusing inbound work, like the ceiling', async () => {
        throughput.recordPrefill(LOCAL, { promptTokens: 46_000, ms: 922_000, deadline: true });

        const capabilities = await service.getOwnCapabilities(false);

        expect(capabilities.acceptingWork).toBe(false);
        expect(capabilities.throughput).toHaveLength(1);
      });
    });

    describe('getPoolStatus', () => {
      it("shows this node's own estimates, and an empty list rather than nothing when there are none", async () => {
        repo.listAll.mockResolvedValue([]);
        expect((await service.getPoolStatus()).localNode.throughput).toEqual([]);

        throughput.recordPrefill(LOCAL, { promptTokens: 10_600, ms: 86_000, deadline: false });
        throughput.recordDecode(LOCAL, { tokens: 600, ms: 50_000 });

        expect((await service.getPoolStatus()).localNode.throughput).toEqual([
          {
            model: MODEL,
            backend: 'ollama',
            prefill: [expect.objectContaining({ fromTokens: 8_192, promptTokens: 10_600, tokensPerSec: 123.2, deadline: false })],
            decode: expect.objectContaining({ tokensPerSec: 12 }),
          },
        ]);
      });

      it('shows what this node timed of each peer beside what the peer advertised, both as routing reads them', async () => {
        const advertised = [
          {
            model: MODEL,
            backend: 'ollama',
            prefill: [{ fromTokens: 32_768, promptTokens: 46_000, tokensPerSec: 49.8, deadline: true, ageMs: 1_000 }],
            decode: null,
          },
          {
            model: MODEL,
            backend: 'not-an-engine',
            prefill: [{ fromTokens: 32_768, promptTokens: 46_000, tokensPerSec: 1, deadline: true, ageMs: 0 }],
            decode: null,
          },
        ];
        repo.listAll.mockResolvedValue([
          mockPeer({
            id: 'fzzy',
            status: 'connected',
            lastSeenAt: new Date(Date.now() - 10_000).toISOString(),
            lastCapabilities: { hardwareTier: 'cpu-only', backends: [], throughput: advertised, updatedAt: new Date().toISOString() },
          }),
          mockPeer({
            id: 'stale',
            nodeFqdn: 'stale.tailxyz.ts.net',
            status: 'connected',
            lastSeenAt: new Date(Date.now() - THROUGHPUT_FORGET_AFTER_MS).toISOString(),
            lastCapabilities: { hardwareTier: 'cpu-only', backends: [], throughput: advertised, updatedAt: new Date().toISOString() },
          }),
        ]);
        throughput.recordPrefill({ ...LOCAL, nodeKey: 'fzzy' }, { promptTokens: 46_000, ms: 922_000, deadline: true });

        const [fzzy, stale] = (await service.getPoolStatus()).peers;

        expect(fzzy?.throughput?.observed).toEqual([
          expect.objectContaining({ model: MODEL, prefill: [expect.objectContaining({ deadline: true })] }),
        ]);
        // The unknown engine is dropped, and the snapshot's own age is added to the advert's.
        expect(fzzy?.throughput?.advertised).toHaveLength(1);
        expect(fzzy?.throughput?.advertised[0]?.prefill[0]?.ageMs).toBeGreaterThanOrEqual(11_000);
        expect(stale?.throughput).toEqual({ observed: [], advertised: [] });
      });
    });
  });

  describe('GPU pressure on the wire and in the status payload', () => {
    beforeEach(() => {
      inferenceRouter.getStatus.mockResolvedValue({
        hardwareTier: 'high',
        backends: [{ type: 'ollama', running: true, healthy: true, url: 'http://ollama:11434', modelsLoaded: 1 }],
        models: [],
        memoryBudget: { totalVramMb: 24576, totalRamMb: 65536, systemReservedRamMb: 8192, dockerOverheadMb: 2048, availableForModelsMb: 20480 },
      } as unknown as InferenceStatus);
      inferenceRouter.listModels.mockResolvedValue([
        {
          id: 'llama3.2:3b',
          object: 'model',
          created: 0,
          owned_by: 'local:ollama',
          state: 'loaded',
          backend: 'ollama',
          modality: ['text'],
          local: true,
        },
      ] as never);
    });

    describe('getOwnCapabilities', () => {
      it('publishes the band and the source that produced it when this node measured one', async () => {
        pressureService.band.mockReturnValue(2);
        pressureService.source.mockReturnValue('amd-drm');

        const capabilities = await service.getOwnCapabilities();

        expect(capabilities.gpuPressure).toBe(2);
        expect(capabilities.gpuPressureSource).toBe('amd-drm');
      });

      it('OMITS the keys entirely when unmeasured, rather than publishing 0', async () => {
        pressureService.band.mockReturnValue(null);
        pressureService.source.mockReturnValue(null);

        const capabilities = await service.getOwnCapabilities();

        // Absence and idleness must not share an encoding on the wire either. A peer reading a
        // missing key applies UNKNOWN_PRESSURE; it would have taken a literal 0 at face value and
        // ranked this node as the most attractive candidate in the pool.
        expect(capabilities).not.toHaveProperty('gpuPressure');
        expect(capabilities).not.toHaveProperty('gpuPressureSource');
      });

      it('publishes a measured band of 0, which is a claim and not an absence', async () => {
        pressureService.band.mockReturnValue(0);
        pressureService.source.mockReturnValue('amd-drm');

        const capabilities = await service.getOwnCapabilities();

        expect(capabilities.gpuPressure).toBe(0);
      });

      it('is not swallowed by the inventory cache — a moving band moves inside the TTL', async () => {
        pressureService.band.mockReturnValue(0);
        pressureService.source.mockReturnValue('amd-drm');
        const first = await service.getOwnCapabilities();

        pressureService.band.mockReturnValue(3);
        const second = await service.getOwnCapabilities();

        // Same guarantee `inFlightRequests` already has: only the expensive inventory is cached,
        // because a stale load figure is the one thing that actually mis-routes work.
        expect(first.gpuPressure).toBe(0);
        expect(second.gpuPressure).toBe(3);
        expect(inferenceRouter.getStatus).toHaveBeenCalledTimes(1);
      });

      it('still publishes the band while refusing inbound work', async () => {
        pressureService.band.mockReturnValue(1);
        pressureService.source.mockReturnValue('amd-drm');

        const capabilities = await service.getOwnCapabilities(false);

        // The refusal empties the inventory, not the live counters: the peer must keep seeing a
        // healthy machine so its health poll keeps succeeding.
        expect(capabilities.backends).toEqual([]);
        expect(capabilities.gpuPressure).toBe(1);
      });
    });

    describe('getPoolStatus', () => {
      function peerWith(id: string, capabilities: Record<string, unknown>, lastSeenAt = new Date().toISOString()): HubPoolPeer {
        return mockPeer({ id, status: 'connected', lastSeenAt, lastCapabilities: capabilities as unknown as Record<string, unknown> });
      }

      const baseCapabilities = { hardwareTier: 'high', backends: [], updatedAt: new Date().toISOString() };

      it('reports this node own band and source', async () => {
        pressureService.band.mockReturnValue(2);
        pressureService.source.mockReturnValue('host-file');
        repo.listAll.mockResolvedValue([]);

        const status = await service.getPoolStatus();

        expect(status.localNode.gpuPressure).toBe(2);
        expect(status.localNode.gpuPressureSource).toBe('host-file');
      });

      it('still reports the band when the local inventory could not be built', async () => {
        pressureService.band.mockReturnValue(3);
        pressureService.source.mockReturnValue('amd-drm');
        inferenceRouter.getStatus.mockRejectedValue(new Error('ollama is down'));
        repo.listAll.mockResolvedValue([]);

        const status = await service.getPoolStatus();

        // A down backend must not take the pressure reading with it — during an incident that
        // number is one of the few things on the card still worth reading.
        expect(status.localNode.capabilitiesError).toContain('ollama is down');
        expect(status.localNode.gpuPressure).toBe(3);
      });

      it('reports a peer effective band, not the raw jsonb', async () => {
        repo.listAll.mockResolvedValue([peerWith('p1', { ...baseCapabilities, gpuPressure: 2 })]);

        const status = await service.getPoolStatus();

        expect(status.peers[0]?.gpuPressure).toBe(2);
      });

      it('shows null for a peer that reported nothing', async () => {
        repo.listAll.mockResolvedValue([peerWith('p1', baseCapabilities)]);

        const status = await service.getPoolStatus();

        expect(status.peers[0]?.gpuPressure).toBeNull();
        expect(status.peers[0]?.gpuPressure).not.toBe(0);
      });

      it('shows null for a stale snapshot, matching what routing would do with it', async () => {
        const stale = peerWith('p1', { ...baseCapabilities, gpuPressure: 0 }, new Date(Date.now() - 10 * 60_000).toISOString());
        repo.listAll.mockResolvedValue([stale]);

        const status = await service.getPoolStatus();

        expect(status.peers[0]?.gpuPressure).toBeNull();
      });

      it.each([-5, 99, 1.5, 'low', null])('shows null for the hostile value %s', async (hostile) => {
        repo.listAll.mockResolvedValue([peerWith('p1', { ...baseCapabilities, gpuPressure: hostile })]);

        const status = await service.getPoolStatus();

        expect(status.peers[0]?.gpuPressure).toBeNull();
      });

      it('shows the forwarded-work floor rather than the peer own optimistic 0', async () => {
        repo.listAll.mockResolvedValue([peerWith('p1', { ...baseCapabilities, gpuPressure: 0 })]);
        loadService.acquire('p1');
        loadService.acquire('p1');

        const status = await service.getPoolStatus();

        // The same floor `PoolProxyService` applies. If the card showed 0 while routing believed 2,
        // an operator debugging a hot node would be reading a number nothing acts on.
        expect(status.peers[0]?.gpuPressure).toBe(2);
      });
    });
  });

  describe('setPeerEnabled', () => {
    it('writes only the flag, leaving the pairing and both tokens untouched', async () => {
      repo.update.mockResolvedValue(mockPeer({ id: 'p1', enabled: false }));

      await service.setPeerEnabled('p1', false);

      expect(repo.update).toHaveBeenCalledWith('p1', { enabled: false });
    });

    it('404s a peer that is gone rather than reporting a silent success', async () => {
      repo.update.mockResolvedValue(undefined);

      await expect(service.setPeerEnabled('missing', true)).rejects.toThrow(NotFoundException);
    });
  });

  describe('getOwnCapabilities under an inbound refusal', () => {
    beforeEach(() => {
      inferenceRouter.getStatus.mockResolvedValue({
        hardwareTier: 'high',
        backends: [{ type: 'ollama', running: true, healthy: true, url: 'http://ollama:11434', modelsLoaded: 1 }],
      } as unknown as InferenceStatus);
      inferenceRouter.listModels.mockResolvedValue([
        {
          id: 'llama3.2:3b',
          object: 'model',
          created: 0,
          owned_by: 'local:ollama',
          state: 'loaded',
          backend: 'ollama',
          modality: ['text'],
          local: true,
        },
      ] as never);
    });

    it('publishes an empty inventory and acceptingWork: false, while staying honest about tier and load', async () => {
      loadService.acquire(LOCAL_CANDIDATE_KEY);

      const capabilities = await service.getOwnCapabilities(false);

      // Both halves matter: a current peer skips on the flag, an older one on the empty list. The
      // live figures keep the peer's health poll succeeding, so it does NOT mark this node down.
      expect(capabilities).toMatchObject({ acceptingWork: false, backends: [], hardwareTier: 'high', inFlightRequests: 1 });
    });

    it('advertises the real inventory when it is serving, which is the default', async () => {
      const capabilities = await service.getOwnCapabilities();

      expect(capabilities.acceptingWork).toBe(true);
      expect(capabilities.backends[0]?.modelsLoaded).toEqual(['llama3.2:3b']);
    });
  });

  describe('getPoolStatus', () => {
    beforeEach(() => {
      inferenceRouter.getStatus.mockRejectedValue(new Error('ollama unreachable'));
      inferenceRouter.listModels.mockRejectedValue(new Error('ollama unreachable'));
      tailscaleAdminApi.isConfigured.mockReturnValue(false);
      repo.listAll.mockResolvedValue([]);
    });

    it('reports no_peers when pooling is on but nothing is paired', async () => {
      const status = await service.getPoolStatus();

      expect(status).toMatchObject({
        enabled: true,
        disabledBy: null,
        reason: 'no_peers',
        routingActive: false,
        tailscaleAdminApiConfigured: false,
        peerCounts: { total: 0, connected: 0, pending: 0, unreachable: 0 },
      });
    });

    it('separates a .env override from an in-product one so the UI can name the right switch', async () => {
      setPoolPreferences({ poolEnabled: true });
      vi.stubEnv('HUB_POOL_USER_DISABLED', 'true');

      const fromEnv = await service.getPoolStatus();
      expect(fromEnv).toMatchObject({ enabled: false, disabledBy: 'env', reason: 'disabled_by_env' });
      // The persisted value is reported unchanged, so the settings form still shows what is stored.
      expect(fromEnv.settings.poolEnabled).toBe(true);

      vi.unstubAllEnvs();
      setPoolPreferences({ poolEnabled: false });

      expect(await service.getPoolStatus()).toMatchObject({ enabled: false, disabledBy: 'setting', reason: 'disabled_by_setting' });
    });

    it('is only routingActive when pooling is enabled AND a peer is connected', async () => {
      repo.listAll.mockResolvedValue([mockPeer({ id: 'p1', status: 'connected', direction: 'outbound' })]);

      expect(await service.getPoolStatus()).toMatchObject({ reason: 'active', routingActive: true });

      setPoolPreferences({ poolEnabled: false });

      expect(await service.getPoolStatus()).toMatchObject({ reason: 'disabled_by_setting', routingActive: false });
    });

    it('carries every peer with its live queue depth, counted by status', async () => {
      repo.listAll.mockResolvedValue([
        mockPeer({ id: 'p-connected', nodeFqdn: 'a.example-tailnet.ts.net', status: 'connected' }),
        mockPeer({ id: 'p-pending', nodeFqdn: 'b.example-tailnet.ts.net', status: 'pending' }),
        mockPeer({ id: 'p-down', nodeFqdn: 'c.example-tailnet.ts.net', status: 'unreachable', consecutiveFailures: 3 }),
      ]);
      loadService.acquire('p-connected');
      loadService.acquire('p-connected');

      const status = await service.getPoolStatus();

      expect(status.peerCounts).toEqual({ total: 3, connected: 1, pending: 1, unreachable: 1, disabled: 0 });
      expect(status.peers.map((p) => [p.id, p.inFlightRequests])).toEqual([
        ['p-connected', 2],
        ['p-pending', 0],
        ['p-down', 0],
      ]);
      expect(status.peers[2]).toMatchObject({ status: 'unreachable', consecutiveFailures: 3 });
    });

    it('reports a peer as signed only once it has been seen signing, with no grace window open', async () => {
      // `cihub pool require-signed` waits for `signed` on every peer, so a key pinned moments ago,
      // which the peer may not yet be able to answer, has to read `bearer`.
      const pinnedColumns = { peerNodeUuid: '33333333-3333-4333-8333-333333333333', ...pinned(generatePoolKeyPair()) };
      const seenAt = new Date().toISOString();
      repo.listAll.mockResolvedValue([
        mockPeer({ id: 'pinned-unseen', nodeFqdn: 'a.tailxyz.ts.net', status: 'connected', ...pinnedColumns, signedSeenAt: null }),
        mockPeer({
          id: 'seen-signing',
          nodeFqdn: 'b.tailxyz.ts.net',
          status: 'connected',
          ...pinnedColumns,
          peerNodeUuid: '44444444-4444-4444-8444-444444444444',
          signedSeenAt: seenAt,
          bearerGraceUntil: null,
        }),
        mockPeer({
          id: 'grace-open',
          nodeFqdn: 'c.tailxyz.ts.net',
          status: 'connected',
          ...pinnedColumns,
          peerNodeUuid: '55555555-5555-4555-8555-555555555555',
          signedSeenAt: seenAt,
          bearerGraceUntil: new Date(Date.now() + 600_000).toISOString(),
        }),
      ]);

      const status = await service.getPoolStatus();

      expect(status.peers.map((peer) => [peer.id, peer.authMode])).toEqual([
        ['pinned-unseen', 'bearer'],
        ['seen-signing', 'signed'],
        ['grace-open', 'bearer'],
      ]);
    });

    it('never exposes the token columns, whatever a peer row holds', async () => {
      repo.listAll.mockResolvedValue([mockPeer({ verifyTokenHash: 'secret-hash', presentTokenEncrypted: 'ENC:secret-token' })]);

      const status = await service.getPoolStatus();

      expect(status.peers[0]).not.toHaveProperty('verifyTokenHash');
      expect(status.peers[0]).not.toHaveProperty('presentTokenEncrypted');
      expect(JSON.stringify(status)).not.toContain('secret-hash');
      expect(JSON.stringify(status)).not.toContain('secret-token');
    });

    it('still answers while the local backends are down, saying why the inventory is empty', async () => {
      const status = await service.getPoolStatus();

      // The pairing and kill-switch halves of this payload are exactly what an operator needs
      // while inference is broken, so a dead backend must not 500 the whole card.
      expect(status.localNode).toMatchObject({ hardwareTier: null, backends: [], capabilitiesError: 'ollama unreachable' });
      expect(status.localNode.nodeFqdn).toBe('self-hub.tailxyz.ts.net');
    });

    it('reports each direction and what is holding it off, so the UI can name the right switch', async () => {
      setPoolPreferences({ poolOutboundEnabled: false });
      vi.stubEnv('HUB_POOL_INBOUND_DISABLED', 'true');

      const status = await service.getPoolStatus();

      expect(status.directions).toEqual({
        outbound: { enabled: false, disabledBy: 'setting' },
        inbound: { enabled: false, disabledBy: 'env' },
      });
      // The MASTER switch is untouched by either — it is a different question with different copy.
      expect(status).toMatchObject({ enabled: true, disabledBy: null });
    });

    it('refuses to call itself active when a direction is off', async () => {
      // A node with inbound off serves nothing; "active" there is the lie an operator would spend
      // an hour debugging.
      repo.listAll.mockResolvedValue([mockPeer({ id: 'p1', status: 'connected' })]);
      setPoolPreferences({ poolInboundEnabled: false });

      const status = await service.getPoolStatus();

      expect(status.reason).toBe('partially_disabled');
      // Outbound is still on and a usable peer exists, so this Hub IS routing its own work.
      expect(status.routingActive).toBe(true);
    });

    it('is not routingActive when outbound is off, even with a connected peer', async () => {
      repo.listAll.mockResolvedValue([mockPeer({ id: 'p1', status: 'connected' })]);
      setPoolPreferences({ poolOutboundEnabled: false });

      expect(await service.getPoolStatus()).toMatchObject({ reason: 'partially_disabled', routingActive: false });
    });

    it('counts disabled peers and stops calling itself active when every connected peer is off', async () => {
      repo.listAll.mockResolvedValue([
        mockPeer({ id: 'p1', nodeFqdn: 'a.example-tailnet.ts.net', status: 'connected', enabled: false }),
        mockPeer({ id: 'p2', nodeFqdn: 'b.example-tailnet.ts.net', status: 'pending', enabled: false }),
      ]);

      const status = await service.getPoolStatus();

      // `disabled` deliberately overlaps the lifecycle counts: it is a routing decision, not a status.
      expect(status.peerCounts).toEqual({ total: 2, connected: 1, pending: 1, unreachable: 0, disabled: 2 });
      expect(status).toMatchObject({ reason: 'partially_disabled', routingActive: false });
    });

    it('still says no_peers, not partially_disabled, when nothing is paired at all', async () => {
      expect(await service.getPoolStatus()).toMatchObject({ reason: 'no_peers', routingActive: false });
    });

    it('says peers_unreachable, not no_peers, when the only paired Hub is unreachable', async () => {
      // The card printed "no Hub is paired yet" right above a list showing the paired Hub.
      repo.listAll.mockResolvedValue([mockPeer({ id: 'p1', status: 'unreachable', consecutiveFailures: 5 })]);

      const status = await service.getPoolStatus();

      expect(status).toMatchObject({ reason: 'peers_unreachable', routingActive: false });
      expect(status.peerCounts).toMatchObject({ total: 1, connected: 0, unreachable: 1 });
    });

    it('keeps no_peers while the only row is a pairing request nobody has answered', async () => {
      repo.listAll.mockResolvedValue([mockPeer({ id: 'p1', status: 'pending' })]);

      expect(await service.getPoolStatus()).toMatchObject({ reason: 'no_peers', routingActive: false });
    });

    it('says partially_disabled, not peers_unreachable, when the only unreachable Hub is one the operator disabled', async () => {
      // Its row reads "Disabled", and it does not rejoin routing on its next good check.
      repo.listAll.mockResolvedValue([mockPeer({ id: 'p1', status: 'unreachable', consecutiveFailures: 5, enabled: false })]);

      expect(await service.getPoolStatus()).toMatchObject({ reason: 'partially_disabled', routingActive: false });
    });

    it('says peers_unreachable while one unreachable Hub is still enabled beside a disabled one', async () => {
      repo.listAll.mockResolvedValue([
        mockPeer({ id: 'p1', nodeFqdn: 'a.example-tailnet.ts.net', status: 'unreachable', enabled: false }),
        mockPeer({ id: 'p2', nodeFqdn: 'b.example-tailnet.ts.net', status: 'unreachable' }),
      ]);

      expect(await service.getPoolStatus()).toMatchObject({ reason: 'peers_unreachable', routingActive: false });
    });

    it('says active, not peers_unreachable, while any paired Hub is still connected', async () => {
      repo.listAll.mockResolvedValue([
        mockPeer({ id: 'p1', nodeFqdn: 'a.example-tailnet.ts.net', status: 'connected' }),
        mockPeer({ id: 'p2', nodeFqdn: 'b.example-tailnet.ts.net', status: 'unreachable' }),
      ]);

      expect(await service.getPoolStatus()).toMatchObject({ reason: 'active', routingActive: true });
    });

    it('reports the master switch, not partially_disabled, when both are in play', async () => {
      // The operator has one thing to change; naming the finer state would send them to the wrong control.
      repo.listAll.mockResolvedValue([mockPeer({ id: 'p1', status: 'connected' })]);
      setPoolPreferences({ poolEnabled: false, poolInboundEnabled: false });

      expect(await service.getPoolStatus()).toMatchObject({ reason: 'disabled_by_setting', routingActive: false });
    });

    it('never triggers peer discovery, which probes every unpaired candidate and is not pollable', async () => {
      await service.getPoolStatus();

      expect(tailscaleAdminApi.listDevices).not.toHaveBeenCalled();
      expect(global.fetch).not.toHaveBeenCalled();
    });
  });

  describe('peerAuthHeaders — the single place either credential is attached', () => {
    const SELF_UUID = '11111111-1111-4111-8111-111111111111';
    const PEER_UUID = '22222222-2222-4222-8222-222222222222';
    const keys = generatePoolKeyPair();

    /** Give this node a usable identity, as a booted Hub would have. */
    function giveSelfAnIdentity(): void {
      identity.get.mockResolvedValue({ nodeUuid: SELF_UUID, ...claimOf(keys), privateKey: signingKeysOf(keys) });
      identity.canSign.mockResolvedValue(true);
    }

    it('signs for a pinned peer, and never sends a bearer token alongside a signature', async () => {
      giveSelfAnIdentity();
      const peer = mockPeer({ status: 'connected', peerNodeUuid: PEER_UUID, ...pinned(keys) });

      const headers = await service.peerAuthHeaders(peer, 'GET', '/api/inference/pool/capabilities');

      expect(headers['X-Hub-Pool-Node']).toBe(SELF_UUID);
      expect(headers['X-Hub-Pool-Signature']).toMatch(/^v2\.ed25519\+ml-dsa-65\.[\w-]+\.[\w-]+$/);
      expect(headers).not.toHaveProperty('Authorization');
    });

    it('falls back to the bearer token for a peer that has not been pinned yet', async () => {
      giveSelfAnIdentity();

      const headers = await service.peerAuthHeaders(mockPeer({ status: 'connected' }), 'GET', '/api/inference/pool/capabilities');

      expect(headers.Authorization).toBe('Bearer peer-token');
      expect(headers).not.toHaveProperty('X-Hub-Pool-Signature');
    });

    it('falls back to the bearer token when this node cannot sign, which keeps a broken JWT_SECRET routing', async () => {
      // `privateKey: null` is a regenerated `.env` over a retained volume — an ordinary reinstall.
      identity.get.mockResolvedValue({ nodeUuid: SELF_UUID, ...claimOf(keys), privateKey: null });
      const peer = mockPeer({ status: 'connected', peerNodeUuid: PEER_UUID, ...pinned(keys) });

      const headers = await service.peerAuthHeaders(peer, 'GET', '/api/inference/pool/capabilities');

      expect(headers.Authorization).toBe('Bearer peer-token');
    });

    it('keeps presenting the bearer token while the grace window is live', async () => {
      giveSelfAnIdentity();
      // The side that learned the peer's key from a REQUEST cannot know its own reply arrived, so
      // the peer may still be on tokens — signing at it would strand the pairing.
      const peer = mockPeer({
        status: 'connected',
        peerNodeUuid: PEER_UUID,
        ...pinned(keys),
        bearerGraceUntil: new Date(Date.now() + 600_000).toISOString(),
      });

      const headers = await service.peerAuthHeaders(peer, 'GET', '/api/inference/pool/capabilities');

      expect(headers.Authorization).toBe('Bearer peer-token');
    });

    it('signs once the grace window has closed', async () => {
      giveSelfAnIdentity();
      const peer = mockPeer({
        status: 'connected',
        peerNodeUuid: PEER_UUID,
        ...pinned(keys),
        bearerGraceUntil: new Date(Date.now() - 1).toISOString(),
      });

      const headers = await service.peerAuthHeaders(peer, 'GET', '/api/inference/pool/capabilities');

      expect(headers['X-Hub-Pool-Signature']).toMatch(/^v2\.ed25519\+ml-dsa-65\.[\w-]+\.[\w-]+$/);
    });

    describe('the pairing confirm callback', () => {
      /** An inbound PIN request just pinned WITH grace — the state `approvePairing` confirms from. */
      const pinnedPending = () =>
        mockPeer({
          id: 'approve-me',
          direction: 'inbound',
          status: 'pending',
          presentTokenEncrypted: 'ENC:their-token',
          peerNodeUuid: PEER_UUID,
          ...pinned(keys),
          bearerGraceUntil: new Date(Date.now() + 600_000).toISOString(),
        });
      const headersOf = (call: number) =>
        (vi.mocked(global.fetch).mock.calls[call]?.[1] as RequestInit | undefined)?.headers as Record<string, string>;

      beforeEach(() => {
        giveSelfAnIdentity();
        repo.findById.mockResolvedValue(pinnedPending());
        repo.update.mockResolvedValue({ ...pinnedPending(), status: 'connected' });
      });

      it('signs first, even inside the grace window — the joiner pinned our key from the PIN response', async () => {
        // A joiner requiring signed peers refuses the bearer the grace window would send, and this
        // callback is never retried: core-3 stayed `pending` on both hubs until this changed.
        vi.mocked(global.fetch).mockResolvedValue(new Response('{}', { status: 200 }));

        await service.approvePairing('approve-me');

        expect(global.fetch).toHaveBeenCalledTimes(1);
        expect(headersOf(0)['X-Hub-Pool-Signature']).toMatch(/^v2\.ed25519\+ml-dsa-65\.[\w-]+\.[\w-]+$/);
        expect(headersOf(0).Authorization).toBeUndefined();
      });

      it('falls back to the bearer once when the joiner refuses the signature and this node allows one', async () => {
        vi.mocked(global.fetch)
          .mockResolvedValueOnce(new Response('unknown key', { status: 401 }))
          .mockResolvedValueOnce(new Response('{}', { status: 200 }));

        await service.approvePairing('approve-me');

        expect(global.fetch).toHaveBeenCalledTimes(2);
        expect(headersOf(1).Authorization).toBe('Bearer their-token');
        expect(headersOf(1)['X-Hub-Pool-Signature']).toBeUndefined();
      });

      it('never falls back to a bearer when this node requires signed peers', async () => {
        setPoolPreferences({ poolRequireSignedPeers: true });
        vi.mocked(global.fetch).mockResolvedValue(new Response('unknown key', { status: 401 }));

        await expect(service.approvePairing('approve-me')).resolves.toMatchObject({ status: 'connected' });

        expect(global.fetch).toHaveBeenCalledTimes(1);
        expect(headersOf(0).Authorization).toBeUndefined();
      });
    });

    it('signs inside the grace window when this node requires signed peers, rather than refusing', async () => {
      // A PIN pairing's approve pins the peer WITH grace, then immediately sends the confirm
      // callback. Holding the signature back for a bearer that is forbidden anyway made every such
      // callback throw — and it is never retried — so the joining node stayed `pending` for good.
      setPoolPreferences({ poolRequireSignedPeers: true });
      giveSelfAnIdentity();
      const peer = mockPeer({
        status: 'connected',
        peerNodeUuid: PEER_UUID,
        ...pinned(keys),
        bearerGraceUntil: new Date(Date.now() + 600_000).toISOString(),
      });

      const headers = await service.peerAuthHeaders(peer, 'POST', '/api/inference/pool/pair/confirm', { token: 'x' });

      expect(headers['X-Hub-Pool-Signature']).toMatch(/^v2\.ed25519\+ml-dsa-65\.[\w-]+\.[\w-]+$/);
      expect(headers.Authorization).toBeUndefined();
    });

    it('refuses to emit a bearer token at all when this node requires signed peers', async () => {
      setPoolPreferences({ poolRequireSignedPeers: true });

      // The client half of the no-downgrade switch: the guard refuses to ACCEPT one, and this
      // refuses to SEND one, so the two rules cannot drift apart.
      await expect(service.peerAuthHeaders(mockPeer({ status: 'connected' }), 'GET', '/api/inference/pool/capabilities')).rejects.toThrow(
        ForbiddenException,
      );
    });
  });

  describe('pairing PIN gating', () => {
    it('refuses to mint a PIN while pooling is switched off', () => {
      setPoolPreferences({ poolEnabled: false });

      expect(() => service.mintPairingPin()).toThrow(ServiceUnavailableException);
    });

    it('rejects a pairing request carrying a wrong PIN before creating anything', async () => {
      repo.findByNodeFqdn.mockResolvedValue(undefined);
      service.mintPairingPin();

      await expect(service.receivePairingRequest('requester.tailxyz.ts.net', undefined, 'raw-token-value', { pin: '000000' })).rejects.toThrow(
        UnauthorizedException,
      );

      // Nothing created, nothing looked up: the PIN check runs ahead of both, so a wrong guess
      // cannot even reveal whether a row for that name already exists.
      expect(repo.create).not.toHaveBeenCalled();
      expect(repo.findByNodeFqdn).not.toHaveBeenCalled();
    });

    it('pins the caller’s identity and answers with its own once the PIN verifies', async () => {
      const keys = generatePoolKeyPair();
      identity.get.mockResolvedValue({
        nodeUuid: '11111111-1111-4111-8111-111111111111',
        ...claimOf(keys),
        privateKey: signingKeysOf(keys),
      });
      repo.findByNodeFqdn.mockResolvedValue(undefined);
      repo.create.mockImplementation(async (data) => mockPeer(data as Partial<HubPoolPeer>));
      repo.update.mockImplementation(async (_id, data) => mockPeer(data as Partial<HubPoolPeer>));
      const { pin } = service.mintPairingPin();

      const answer = await service.receivePairingRequest('requester.tailxyz.ts.net', undefined, 'raw-token-value', {
        pin,
        fromNodeUuid: '22222222-2222-4222-8222-222222222222',
        fromPublicKey: keys.publicKey,
        fromMlDsaPublicKey: keys.mlDsaPublicKey,
      });

      // Pending, not connected: a PIN authenticates the request, not the operator's decision.
      expect(repo.create).toHaveBeenCalledWith(expect.objectContaining({ status: 'pending', direction: 'inbound' }));
      expect(repo.update).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({ peerNodeUuid: '22222222-2222-4222-8222-222222222222', ...pinned(keys) }),
      );
      // The name is in here, and this is the only route that discloses it: `GET /identify` is
      // unauthenticated and no longer does. Without it a Hub found by address could never be named,
      // and `POST peers/pair { address, pin }` would have nothing to key a row on.
      expect(answer).toEqual({
        nodeFqdn: 'self-hub.tailxyz.ts.net',
        nodeUuid: '11111111-1111-4111-8111-111111111111',
        ...claimOf(keys),
      });
    });

    it('discloses nothing at all to a pairing request that carried no PIN', async () => {
      repo.findByNodeFqdn.mockResolvedValue(undefined);
      repo.create.mockImplementation(async (data) => mockPeer(data as Partial<HubPoolPeer>));

      const answer = await service.receivePairingRequest('requester.tailxyz.ts.net', undefined, 'raw-token-value', {});

      // The PIN is the disclosure boundary for this node's MagicDNS name, not merely the trigger for
      // pinning an identity. An anonymous caller gets today's bare acknowledgement.
      expect(answer).toEqual({});
    });

    it('stores no identity claim on a request that carried no PIN', async () => {
      repo.findByNodeFqdn.mockResolvedValue(undefined);
      repo.create.mockImplementation(async (data) => mockPeer(data as Partial<HubPoolPeer>));

      await service.receivePairingRequest('requester.tailxyz.ts.net', undefined, 'raw-token-value', {
        fromNodeUuid: '22222222-2222-4222-8222-222222222222',
        fromPublicKey: 'whatever-the-caller-said',
      });

      // An unauthenticated identity claim is exactly the anonymous write the PIN exists to close;
      // the legacy flow pins on `pair/confirm` instead, which PoolPeerGuard has authenticated.
      expect(repo.update).not.toHaveBeenCalled();
    });
  });

  /**
   * Group E's `HubPoolNodeIdentityService` derived a *second* node UUID for the same node, from
   * `resolveDeviceId`. Unified onto `HubPoolIdentityService`, which owns `hub_pool_identity` and
   * the keypair: one node, one UUID, and trust and discovery agree on it. These are E's assertions
   * re-pointed at the surviving service — the behaviour they pin down is what mattered, not which
   * class produced it.
   */
  describe('stable node identity, as peers and the operator see it', () => {
    const SELF_UUID = '11111111-1111-4111-8111-111111111111';
    const PEER_UUID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
    const keys = generatePoolKeyPair();

    /** The capabilities body a peer answers with. */
    function capabilitiesResponse(body: Record<string, unknown> = {}): Response {
      return new Response(JSON.stringify({ hardwareTier: 'high', backends: [], updatedAt: new Date().toISOString(), ...body }), { status: 200 });
    }

    function refresh(peer: HubPoolPeer): Promise<void> {
      return (service as unknown as { refreshOnePeer: (p: HubPoolPeer) => Promise<void> }).refreshOnePeer(peer);
    }

    function giveSelfAnIdentity(): void {
      identity.get.mockResolvedValue({ nodeUuid: SELF_UUID, ...claimOf(keys), privateKey: signingKeysOf(keys) });
      identity.canSign.mockResolvedValue(true);
      identity.summary.mockResolvedValue({ nodeUuid: SELF_UUID, publicKeyFingerprint: 'ab:cd', identityError: null });
    }

    beforeEach(() => {
      inferenceRouter.getStatus.mockResolvedValue({ hardwareTier: 'high', backends: [] } as unknown as InferenceStatus);
      inferenceRouter.listModels.mockResolvedValue([]);
    });

    it("tells peers this node's UUID — the persisted one, the same value the guard verifies against", async () => {
      giveSelfAnIdentity();

      expect((await service.getOwnCapabilities()).nodeUuid).toBe(SELF_UUID);
    });

    it('omits nodeUuid entirely when this node has no usable identity, which is every pre-identity build', async () => {
      // `identity.get` resolves null by default — a Hub whose identity could not be established
      // tells peers no UUID, learns none from them, and reports none. Byte-for-byte the old shape.
      repo.listAll.mockResolvedValue([]);

      expect(await service.getOwnCapabilities()).not.toHaveProperty('nodeUuid');
      expect((await service.getPoolStatus()).localNode.identity).toEqual({
        nodeUuid: null,
        publicKeyFingerprint: null,
        identityError: null,
      });
    });

    it('surfaces the identity through pool status without triggering any discovery I/O', async () => {
      giveSelfAnIdentity();
      repo.listAll.mockResolvedValue([]);

      const status = await service.getPoolStatus();

      expect(status.localNode.identity).toEqual({ nodeUuid: SELF_UUID, publicKeyFingerprint: 'ab:cd', identityError: null });
      expect(tailscaleAdminApi.listDevices).not.toHaveBeenCalled();
      expect(global.fetch).not.toHaveBeenCalled();
    });

    it("learns a peer's UUID from the authenticated capabilities response, never from /identify", async () => {
      giveSelfAnIdentity();
      const peer = mockPeer({ status: 'connected', presentTokenEncrypted: 'ENC:token' });
      repo.update.mockImplementation(async (_id, data) => mockPeer(data as Partial<HubPoolPeer>));
      vi.mocked(global.fetch)
        .mockResolvedValueOnce(capabilitiesResponse({ nodeUuid: PEER_UUID }))
        .mockResolvedValue(new Response(JSON.stringify({ nodeUuid: PEER_UUID, ...claimOf(keys) }), { status: 200 }));

      await refresh(peer);

      // Pinned together with the public key, which is the only shape `peer_node_uuid` ever holds:
      // the guard resolves a row by UUID and then verifies with the key beside it.
      expect(repo.update).toHaveBeenCalledWith(peer.id, expect.objectContaining({ peerNodeUuid: PEER_UUID, ...pinned(keys) }));
    });

    it('does not attempt an upgrade for a peer whose key it already holds', async () => {
      giveSelfAnIdentity();
      const peer = mockPeer({ status: 'connected', presentTokenEncrypted: 'ENC:token', peerNodeUuid: PEER_UUID, ...pinned(keys) });
      vi.mocked(global.fetch).mockResolvedValue(capabilitiesResponse({ nodeUuid: PEER_UUID }));

      await refresh(peer);

      // One call: the capabilities probe. No second round trip to `pair/upgrade`.
      expect(vi.mocked(global.fetch)).toHaveBeenCalledTimes(1);
    });

    it('ignores a peer that reports no UUID, which is every pre-identity build', async () => {
      giveSelfAnIdentity();
      const peer = mockPeer({ status: 'connected', presentTokenEncrypted: 'ENC:token' });
      vi.mocked(global.fetch).mockResolvedValue(capabilitiesResponse());

      await refresh(peer);

      expect(vi.mocked(global.fetch)).toHaveBeenCalledTimes(1);
      expect(repo.update).toHaveBeenCalledTimes(1);
    });

    it('warns rather than merging when the same machine is paired twice under two names', async () => {
      giveSelfAnIdentity();
      const peer = mockPeer({ id: 'peer-1', status: 'connected', presentTokenEncrypted: 'ENC:token' });
      repo.findByNodeUuid.mockResolvedValue(mockPeer({ id: 'peer-2', nodeFqdn: 'same-box-renamed.tailxyz.ts.net' }));
      repo.update.mockImplementation(async (_id, data) => mockPeer(data as Partial<HubPoolPeer>));
      vi.mocked(global.fetch)
        .mockResolvedValueOnce(capabilitiesResponse({ nodeUuid: PEER_UUID }))
        .mockResolvedValue(new Response(JSON.stringify({ nodeUuid: PEER_UUID, ...claimOf(keys) }), { status: 200 }));

      await refresh(peer);

      // Both rows may hold live tokens; silently deleting an operator's pairing is not this poll's
      // decision to make.
      expect(repo.update).not.toHaveBeenCalledWith('peer-1', expect.objectContaining({ peerNodeUuid: expect.anything() }));
      expect(repo.delete).not.toHaveBeenCalled();
    });

    it('writes the UUID separately from the health write, so a unique violation cannot mark a healthy peer unreachable', async () => {
      // `peer_node_uuid` carries a partial UNIQUE index (migration 0059). Folding the pin into the
      // health write would send a 23505 into the failure branch, and three ticks later a perfectly
      // healthy peer would be `unreachable` because of a uniqueness conflict.
      giveSelfAnIdentity();
      const peer = mockPeer({ id: 'peer-1', status: 'connected', consecutiveFailures: 0, presentTokenEncrypted: 'ENC:token' });
      repo.update.mockImplementation(async (_id, data) =>
        'peerNodeUuid' in data ? Promise.reject(new Error('duplicate key value violates unique constraint')) : mockPeer(data as Partial<HubPoolPeer>),
      );
      vi.mocked(global.fetch)
        .mockResolvedValueOnce(capabilitiesResponse({ nodeUuid: PEER_UUID }))
        .mockResolvedValue(new Response(JSON.stringify({ nodeUuid: PEER_UUID, ...claimOf(keys) }), { status: 200 }));

      await refresh(peer);

      expect(repo.update).toHaveBeenCalledWith(peer.id, expect.objectContaining({ status: 'connected', consecutiveFailures: 0 }));
      expect(repo.update).not.toHaveBeenCalledWith(peer.id, expect.objectContaining({ status: 'unreachable' }));
    });

    it('keeps a peer’s name when it signs under a name off this tailnet', async () => {
      // A signed rename moves this Hub's pool traffic, so it is held to the rule pairing applies.
      const peer = mockPeer({ status: 'connected', nodeFqdn: 'peer-hub.tailxyz.ts.net', peerNodeUuid: PEER_UUID, ...pinned(keys) });
      identity.takeObservedPeerFqdn.mockReturnValueOnce('peer-hub.elsewhere.example');
      vi.mocked(global.fetch).mockResolvedValue(capabilitiesResponse());

      await refresh(peer);

      expect(repo.update).not.toHaveBeenCalledWith(peer.id, expect.objectContaining({ nodeFqdn: expect.anything() }));
      expect(vi.mocked(global.fetch).mock.calls[0]?.[0]).toBe('https://peer-hub.tailxyz.ts.net/api/inference/pool/capabilities');
    });

    it('follows a peer that signs under a new name on this tailnet', async () => {
      const peer = mockPeer({ status: 'connected', nodeFqdn: 'peer-hub.tailxyz.ts.net', peerNodeUuid: PEER_UUID, ...pinned(keys) });
      identity.takeObservedPeerFqdn.mockReturnValueOnce('peer-hub-2.tailxyz.ts.net');
      repo.update.mockImplementation(async (_id, data) => mockPeer({ ...peer, ...(data as Partial<HubPoolPeer>) }));
      vi.mocked(global.fetch).mockResolvedValue(capabilitiesResponse());

      await refresh(peer);

      expect(repo.update).toHaveBeenCalledWith(peer.id, { nodeFqdn: 'peer-hub-2.tailxyz.ts.net' });
      expect(vi.mocked(global.fetch).mock.calls[0]?.[0]).toBe('https://peer-hub-2.tailxyz.ts.net/api/inference/pool/capabilities');
    });
  });

  describe('listDiscoverableDevices', () => {
    const SELF_FQDN = 'self-hub.tailxyz.ts.net';

    type TailnetPeer = NonNullable<Awaited<ReturnType<TailscaleService['getStatusCached']>>['peers']>[number];

    /** A device in the local daemon's peer map. `online` and `os` are left off unless the test names them: the daemon omits what it does not know. */
    const daemonPeer = (name: string, overrides: Partial<TailnetPeer> = {}): TailnetPeer => ({
      id: `daemon-${name}`,
      nodeFqdn: `${name}.tailxyz.ts.net`,
      hostname: name,
      ip: '100.64.0.9',
      ...overrides,
    });

    const useTailnet = (peers: TailnetPeer[]) => {
      tailscaleService.getStatusCached.mockResolvedValue({
        installed: true,
        connected: true,
        version: '1.90.0',
        hostname: 'self-hub',
        nodeFqdn: SELF_FQDN,
        tailnet: 'tailxyz.ts.net',
        ip: '100.64.0.1',
        supportsServices: true,
        httpsAvailable: true,
        backendState: 'Running',
        authUrl: null,
        peers,
      });
    };

    /** Every device whose name starts with `hub-` answers /identify as a Hub; anything else answers as not one. */
    const identifyHubsByName = () => {
      vi.mocked(global.fetch).mockImplementation(async (input) => {
        const host = new URL(String(input)).hostname;
        return new Response(JSON.stringify({ isCiHub: host.startsWith('hub-') }), { status: 200 });
      });
    };

    const discoverByName = async () => {
      const found = await service.listDiscoverableDevices();
      return new Map(found.map((device) => [device.hostname, device]));
    };

    beforeEach(() => {
      repo.listAll.mockResolvedValue([]);
      tailscaleAdminApi.isConfigured.mockReturnValue(false);
      identifyHubsByName();
    });

    it('carries the OS and the online flag from the local daemon peer map onto each Hub that answers /identify', async () => {
      useTailnet([daemonPeer('hub-b', { os: 'linux', online: true }), daemonPeer('hub-c', { os: 'macOS', online: false })]);

      const found = await discoverByName();

      expect(found.get('hub-b')).toEqual({
        tailscaleDeviceId: 'daemon-hub-b',
        nodeFqdn: 'hub-b.tailxyz.ts.net',
        hostname: 'hub-b',
        os: 'linux',
        online: true,
      });
      expect(found.get('hub-c')).toMatchObject({ os: 'macOS', online: false });
    });

    it('keeps online: false, because a device the tailnet calls offline is a fact and not an absence', async () => {
      useTailnet([daemonPeer('hub-b', { os: 'windows', online: false })]);

      const found = await discoverByName();

      expect(found.get('hub-b')).toHaveProperty('online', false);
    });

    it('omits os and online entirely, not as null or empty, when the tailnet reported neither', async () => {
      useTailnet([daemonPeer('hub-b')]);

      const found = await discoverByName();
      const hub = found.get('hub-b');

      expect(hub).toBeDefined();
      expect(hub).not.toHaveProperty('os');
      expect(hub).not.toHaveProperty('online');
      expect(Object.keys(hub ?? {}).sort()).toEqual(['hostname', 'nodeFqdn', 'tailscaleDeviceId']);
    });

    it('omits an OS the daemon reported as null or empty, while still carrying a known online flag', async () => {
      useTailnet([daemonPeer('hub-b', { os: null, online: true }), daemonPeer('hub-c', { os: '', online: true })]);

      const found = await discoverByName();

      for (const name of ['hub-b', 'hub-c']) {
        expect(found.get(name), name).not.toHaveProperty('os');
        expect(found.get(name), name).toHaveProperty('online', true);
      }
    });

    it('carries os and online per device, so one Hub is never described with another Hub’s values', async () => {
      useTailnet([daemonPeer('hub-b', { os: 'linux', online: true }), daemonPeer('hub-c'), daemonPeer('hub-d', { os: 'windows', online: false })]);

      const found = await discoverByName();

      expect(found.get('hub-b')).toMatchObject({ os: 'linux', online: true });
      expect(found.get('hub-c')).not.toHaveProperty('os');
      expect(found.get('hub-c')).not.toHaveProperty('online');
      expect(found.get('hub-d')).toMatchObject({ os: 'windows', online: false });
    });

    it('keeps the daemon’s os and online when the Tailscale Admin API lists the same device, while taking the Admin API’s id and hostname', async () => {
      useTailnet([daemonPeer('hub-b', { os: 'linux', online: true })]);
      tailscaleAdminApi.isConfigured.mockReturnValue(true);
      tailscaleAdminApi.listDevices.mockResolvedValue([
        {
          id: 'admin-id-b',
          nodeId: 'node-b',
          hostname: 'hub-b',
          name: 'hub-b.tailxyz.ts.net',
          addresses: ['100.64.0.9'],
          // Spelled differently on purpose: the daemon's value is what survives, and the Admin API row carries no presence at all.
          os: 'Linux',
          clientVersion: '1.90.0',
          lastSeen: null,
          tags: [],
        },
      ]);

      const found = await discoverByName();

      expect(found.get('hub-b')).toEqual({
        tailscaleDeviceId: 'admin-id-b',
        nodeFqdn: 'hub-b.tailxyz.ts.net',
        hostname: 'hub-b',
        os: 'linux',
        online: true,
      });
      expect(tailscaleAdminApi.listDevices).toHaveBeenCalledWith('tailxyz.ts.net');
    });

    it('keeps the daemon’s online: false when the Admin API row for the same device overwrites the map entry', async () => {
      useTailnet([daemonPeer('hub-b', { os: 'macOS', online: false })]);
      tailscaleAdminApi.isConfigured.mockReturnValue(true);
      tailscaleAdminApi.listDevices.mockResolvedValue([
        {
          id: 'admin-id-b',
          nodeId: 'node-b',
          hostname: 'hub-b',
          name: 'hub-b.tailxyz.ts.net',
          addresses: [],
          os: '',
          clientVersion: '',
          lastSeen: null,
          tags: [],
        },
      ]);

      const found = await discoverByName();

      expect(found.get('hub-b')).toMatchObject({ tailscaleDeviceId: 'admin-id-b', os: 'macOS', online: false });
    });

    it('reports no online flag for a device only the Admin API knows, because the Admin API has no presence to report', async () => {
      useTailnet([]);
      tailscaleAdminApi.isConfigured.mockReturnValue(true);
      tailscaleAdminApi.listDevices.mockResolvedValue([
        {
          id: 'admin-id-e',
          nodeId: 'node-e',
          hostname: 'hub-e',
          name: 'hub-e.tailxyz.ts.net',
          addresses: [],
          os: '',
          clientVersion: '',
          lastSeen: null,
          tags: [],
        },
      ]);

      const found = await discoverByName();

      expect(found.get('hub-e')).toBeDefined();
      expect(found.get('hub-e')).not.toHaveProperty('online');
    });

    it('still returns the daemon’s os and online when the Admin API call fails', async () => {
      useTailnet([daemonPeer('hub-b', { os: 'linux', online: true })]);
      tailscaleAdminApi.isConfigured.mockReturnValue(true);
      tailscaleAdminApi.listDevices.mockRejectedValue(new Error('403 forbidden'));

      const found = await discoverByName();

      expect(found.get('hub-b')).toMatchObject({ os: 'linux', online: true });
    });

    it('still leaves out a device that does not answer as a Hub, a Hub that is already paired, and this Hub itself', async () => {
      useTailnet([
        daemonPeer('hub-b', { os: 'linux', online: true }),
        daemonPeer('printer', { os: 'other', online: true }),
        daemonPeer('hub-paired', { os: 'linux', online: true }),
        { id: 'self', nodeFqdn: SELF_FQDN, hostname: 'self-hub', ip: '100.64.0.1', os: 'macOS', online: true },
      ]);
      repo.listAll.mockResolvedValue([mockPeer({ nodeFqdn: 'hub-paired.tailxyz.ts.net' })]);

      const found = await service.listDiscoverableDevices();

      expect(found.map((device) => device.hostname)).toEqual(['hub-b']);
    });

    it('returns nothing, and probes nothing, when Tailscale is not connected and no Admin API credential is set', async () => {
      tailscaleService.getStatusCached.mockResolvedValue({
        installed: true,
        connected: false,
        version: null,
        hostname: null,
        nodeFqdn: null,
        tailnet: null,
        ip: null,
        supportsServices: false,
        httpsAvailable: false,
        backendState: 'Stopped',
        authUrl: null,
        peers: [daemonPeer('hub-b', { os: 'linux', online: true })],
      });

      await expect(service.listDiscoverableDevices()).resolves.toEqual([]);
      expect(global.fetch).not.toHaveBeenCalled();
    });
  });

  describe('the local node on a Hub that holds the host Tailscale CLI but cannot reach tailscaled', () => {
    const cannotReach = (socketProblem?: 'socket-folder-replaced' | 'socket-not-found') => ({
      installed: false,
      connected: false,
      version: null,
      hostname: null,
      nodeFqdn: null,
      tailnet: null,
      ip: null,
      supportsServices: false,
      httpsAvailable: false,
      backendState: null,
      authUrl: null,
      ...(socketProblem && { socketProblem }),
    });

    beforeEach(() => {
      repo.listAll.mockResolvedValue([]);
    });

    it('reports why, and which container to restart', async () => {
      tailscaleService.getStatusCached.mockResolvedValue(cannotReach('socket-folder-replaced'));

      const { localNode } = await service.getPoolStatus();

      expect(localNode).toMatchObject({ tailscaleConnected: false, tailscaleProblem: 'socket-folder-replaced', hubContainer: 'ci-hub' });
    });

    it("names the older compose file's container when that is the one this Hub runs in", async () => {
      vi.stubEnv('HUB_CONTAINER_NAME', 'ci-os-hub');
      tailscaleService.getStatusCached.mockResolvedValue(cannotReach('socket-not-found'));

      const { localNode } = await service.getPoolStatus();

      expect(localNode).toMatchObject({ tailscaleProblem: 'socket-not-found', hubContainer: 'ci-os-hub' });
    });

    it('names no container, and no problem, when the Hub has nothing to diagnose', async () => {
      tailscaleService.getStatusCached.mockResolvedValue(cannotReach());

      const { localNode } = await service.getPoolStatus();

      expect(localNode.tailscaleProblem).toBeNull();
      expect(localNode).not.toHaveProperty('hubContainer');
    });
  });
});
