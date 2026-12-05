import { forwardRef, Inject, Injectable, Optional } from '@nestjs/common';
import { normalizePeerFqdn } from '@/common/helpers/hub-pool';
import type { PoolPeerReportEntry, PoolPeerReportReader } from '@/common/helpers/hub-pool-report';
import { describeNetworkError } from '@/common/helpers/network-error';
import { ConfigurationService } from '@/core/config/configuration.service';
import type { HubPoolPeer } from '@/core/database/drizzle/types';
import { LoggerService } from '@/core/logger/logger.service';
import { PortalClientService, type PortalDispatchDevice } from '@/core/portal/portal-client.service';
import { HubPoolPeerService } from './hub-pool-peer.service';

/** How long Portal's list of this organization's devices is reused while it still names every peer. */
const DEVICE_LIST_REUSE_MS = 60 * 60 * 1000;
/** Budget for reading that list. It sits inside the deadline the check-in gives this whole report. */
const DEVICE_LIST_TIMEOUT_MS = 2_000;

/**
 * What this Hub tells Portal about its pool on the check-in: which devices of its organization it is
 * paired with, and whether it reaches each one. No tailnet names, keys, models, or load leave the Hub
 * this way.
 *
 * A peer row is keyed by its tailnet name and holds no Portal device id. So the names are matched here
 * against the list Portal already gives this Hub for pool discovery (`GET /devices/pool-peers`), and
 * only ids that Portal issued go back. A peer the list does not name is left out.
 */
@Injectable()
export class HubPoolPortalReportService implements PoolPeerReportReader {
  /** The last device list read, tied to the device key it was read with: a new pairing starts over. */
  private deviceList: { deviceKey: string; readAt: number; idsByName: Map<string, string> } | null = null;

  constructor(
    private readonly logger: LoggerService,
    private readonly configuration: ConfigurationService,
    private readonly peerService: HubPoolPeerService,
    // Optional, as in `HubPoolDiscoveryService`: a Hub with no Portal client has nobody to tell.
    @Optional()
    @Inject(forwardRef(() => PortalClientService))
    private readonly portalClient?: PortalClientService,
  ) {}

  async readPoolPeers(): Promise<PoolPeerReportEntry[] | null> {
    const { inbound, outbound } = this.peerService.directions();
    if (!inbound.enabled && !outbound.enabled) {
      return [];
    }

    const pooled = (await this.peerService.listPeers()).filter(isPooled);
    if (pooled.length === 0) {
      return [];
    }

    const idsByName = await this.deviceIdsFor(pooled);
    if (!idsByName) {
      return null;
    }

    const named = pooled.flatMap((peer) => {
      const deviceId = idsByName.get(peerName(peer));
      return deviceId ? [{ deviceId, reachable: peer.status === 'connected' }] : [];
    });

    // Peers that Portal names none of are not "no peers": saying `[]` would unpool a Hub that is pooled.
    return named.length > 0 ? named : null;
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
