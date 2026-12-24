import { forwardRef, Inject, Injectable, Optional } from '@nestjs/common';
import { normalizePeerFqdn } from '@/common/helpers/hub-pool';
import type { HubPoolReport, HubPoolReportPeer, HubPoolReportReader } from '@/common/helpers/hub-pool-report';
import { describeNetworkError } from '@/common/helpers/network-error';
import { withTimeout } from '@/common/helpers/with-timeout';
import { ConfigurationService } from '@/core/config/configuration.service';
import type { HubPoolPeer } from '@/core/database/drizzle/types';
import { LoggerService } from '@/core/logger/logger.service';
import { PortalClientService, type PortalDispatchDevice } from '@/core/portal/portal-client.service';
import { LOCAL_CANDIDATE_KEY } from './hub-pool-load.service';
import { HubPoolPeerService } from './hub-pool-peer.service';
import { HubPoolThroughputService } from './hub-pool-throughput.service';

/** How long Portal's list of this organization's devices is reused while it still names every peer. */
const DEVICE_LIST_REUSE_MS = 60 * 60 * 1000;
/** Budget for reading that list. It sits inside the deadline the check-in gives this whole report. */
const DEVICE_LIST_TIMEOUT_MS = 2_000;
/** Budget for reading this Hub's own models, beside that list. Past it the peers are reported without them. */
const MODEL_LIST_TIMEOUT_MS = 2_000;

/**
 * What this Hub tells Portal about its pool on the check-in: which devices of its organization it is
 * paired with, whether it reaches each one and, for one that waiting will not bring back, why, the
 * names of the models it offers them, and how fast it last wrote a reply. No tailnet names, keys,
 * hardware, load, or anything said leave the Hub this way.
 *
 * A peer row is keyed by its tailnet name and holds no Portal device id. So the names are matched here
 * against the list Portal already gives this Hub for pool discovery (`GET /devices/pool-peers`), and
 * only ids that Portal issued go back. A peer the list does not name is left out.
 */
@Injectable()
export class HubPoolPortalReportService implements HubPoolReportReader {
  /** The last device list read, tied to the device key it was read with: a new pairing starts over. */
  private deviceList: { deviceKey: string; readAt: number; idsByName: Map<string, string> } | null = null;

  constructor(
    private readonly logger: LoggerService,
    private readonly configuration: ConfigurationService,
    private readonly peerService: HubPoolPeerService,
    private readonly throughput: HubPoolThroughputService,
    // Optional, as in `HubPoolDiscoveryService`: a Hub with no Portal client has nobody to tell.
    @Optional()
    @Inject(forwardRef(() => PortalClientService))
    private readonly portalClient?: PortalClientService,
  ) {}

  async readPoolReport(): Promise<HubPoolReport | null> {
    const { inbound, outbound } = this.peerService.directions();
    if (!inbound.enabled && !outbound.enabled) {
      return { peers: [] };
    }

    const pooled = (await this.peerService.listPeers()).filter(isPooled);
    if (pooled.length === 0) {
      return { peers: [] };
    }

    // With inbound pooling off this Hub serves its peers nothing, so it names no models either.
    const [idsByName, models] = await Promise.all([this.deviceIdsFor(pooled), inbound.enabled ? this.offeredModels() : undefined]);
    if (!idsByName) {
      return null;
    }

    const peers = pooled.flatMap((peer): HubPoolReportPeer[] => {
      const deviceId = idsByName.get(peerName(peer));
      if (!deviceId) {
        return [];
      }
      const reason = this.peerService.rePairReason(peer);
      // A retired pairing carries nothing, even where no poll has said so since the upgrade.
      const status = peer.status === 'connected' && !reason ? 'connected' : 'unreachable';
      return [{ deviceId, status, ...(reason && { reason }) }];
    });

    // Peers that Portal names none of are not "no peers": an empty list would unpool a Hub that is pooled.
    if (peers.length === 0) {
      return null;
    }

    const speed = this.throughput.latestDecode(LOCAL_CANDIDATE_KEY);
    return { peers, ...(models && { models }), ...(speed && { speed }) };
  }

  /**
   * The names of the models this Hub offers its peers: what its healthy engines hold, as it tells them
   * on `GET /inference/pool/capabilities`. `undefined` when that cannot be read in time.
   */
  private async offeredModels(): Promise<string[] | undefined> {
    try {
      const { backends } = await withTimeout(this.peerService.getOwnCapabilities(), MODEL_LIST_TIMEOUT_MS, 'model list timed out');
      return [...new Set(backends.flatMap((backend) => (backend.healthy ? backend.modelsLoaded : [])))].sort();
    } catch (error) {
      this.logger.debug(`[HubPool] could not read this node's models for the check-in: ${error instanceof Error ? error.message : String(error)}`);
      return undefined;
    }
  }

  /** Portal's device ids by tailnet name, or `null` when the list cannot be read. */
  private async deviceIdsFor(peers: HubPoolPeer[]): Promise<Map<string, string> | null> {
    const deviceKey = this.configuration.get('ciHubApiKey');
    if (!this.portalClient || !deviceKey) {
      return null;
    }

    const held = this.deviceList;
    const stillGood =
      held &&
      held.deviceKey === deviceKey &&
      Date.now() - held.readAt < DEVICE_LIST_REUSE_MS &&
      peers.every((peer) => held.idsByName.has(peerName(peer)));
    if (stillGood) {
      return held.idsByName;
    }

    try {
      const devices = await this.portalClient.requestDispatchDevices({ timeoutMs: DEVICE_LIST_TIMEOUT_MS });
      const idsByName = indexByName(devices);
      this.deviceList = { deviceKey, readAt: Date.now(), idsByName };
      return idsByName;
    } catch (error) {
      this.logger.debug(`[HubPool] could not read Portal's device list for the check-in: ${describeNetworkError(error)}`);
      return null;
    }
  }
}

/** An approved pairing that the operator has not switched off. A pending request is not a pool yet. */
function isPooled(peer: HubPoolPeer): boolean {
  return (peer.status === 'connected' || peer.status === 'unreachable') && peer.enabled !== false;
}

function peerName(peer: HubPoolPeer): string {
  return normalizePeerFqdn(peer.nodeFqdn) ?? peer.nodeFqdn;
}

/**
 * A name two devices report is matched only when exactly one of them is not `inactive`. Otherwise
 * there is no telling which device the peer is, and a guess would pool the wrong one.
 */
function indexByName(devices: PortalDispatchDevice[]): Map<string, string> {
  const namesakes = new Map<string, PortalDispatchDevice[]>();
  for (const device of devices) {
    const name = device.tailscaleDns ? normalizePeerFqdn(device.tailscaleDns) : null;
    if (name && device.id) {
      namesakes.set(name, [...(namesakes.get(name) ?? []), device]);
    }
  }

  const idsByName = new Map<string, string>();
  for (const [name, sharing] of namesakes) {
    const candidates = sharing.length > 1 ? sharing.filter((device) => device.status !== 'inactive') : sharing;
    const [only] = candidates;
    if (only && candidates.length === 1) {
      idsByName.set(name, only.id);
    }
  }
  return idsByName;
}
