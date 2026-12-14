import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { BadRequestException, forwardRef, Inject, Injectable, Optional } from '@nestjs/common';
import { LoggerService } from '@/core/logger/logger.service';
import { isNameOnTailnet, normalizePeerFqdn } from '@/common/helpers/hub-pool';
import { isPoolProbeTarget } from '@/common/helpers/ip-address';
import { describeNetworkError } from '@/common/helpers/network-error';
import { formatProbeAuthority, parseProbeTarget, poolProbePortCandidates, type PoolProbeTarget } from '@/common/helpers/hub-pool-probe';
import { TailscaleService } from '@/modules/tailscale/tailscale.service';
import { PortalClientService } from '@/core/portal/portal-client.service';
import type { HubPoolPeer } from '@/core/database/drizzle/types';
import { HubPoolPeerService } from './hub-pool-peer.service';
import { MIN_PAIR_BY_ADDRESS_PROTOCOL } from './hub-pool-peer-auth';
import type { DiscoverablePoolPeer, PoolProbeResult } from './hub-pool.types';
import { HubPoolMdnsService, hostLabelOf } from './hub-pool-mdns.service';

/** Matches `DISCOVERY_PROBE_TIMEOUT_MS` in `hub-pool-peer.service.ts` — the same probe, over a different route. */
const PROBE_TIMEOUT_MS = 5_000;

/**
 * Candidate discovery, plus pairing with a Hub found at an operator-typed address.
 *
 * Two directories can name a candidate, and both are authenticated: the Tailscale Admin API (via
 * `HubPoolPeerService.listDiscoverableDevices`) and — when this Hub is registered — the CI Portal
 * device registry. Neither is required; a Hub with no Tailscale credential and no Portal
 * registration still pairs perfectly well by address.
 *
 * The point of the address half is that pairing no longer *requires* a Tailscale OAuth client. Two
 * Hubs on one LAN and one tailnet can already reach each other perfectly; until now the only way to
 * enumerate them was a credential the operator had to go and create. Typing `192.168.1.42` once,
 * with the PIN from the other Hub's screen, replaces that.
 *
 * **What an address is, and is not.** It is a way to reach the pairing handshake, and nothing more.
 * The probe cannot name the node — `GET /identify` is unauthenticated and published through the
 * Cloudflare tunnel, so it answers `{ isCiHub, poolProtocol }` and deliberately not this Hub's
 * MagicDNS name. The name is disclosed in the reply to a PIN-authenticated `pair/request`. That one
 * request goes to whichever origin answered `/identify`, plain HTTP first, so on the LAN API port
 * the PIN and the pairing token travel unencrypted. From the reply on, the address is discarded:
 * pairing callbacks, health polling and every proxied request go to `https://<fqdn>`, with the same
 * TLS check and the same credentials on the same WireGuard transport. That is why
 * `normalizePeerFqdn` can go on refusing IP literals for anything that gets stored, and why an
 * address appears in {@link DiscoverablePoolPeer} only on an unverified mDNS row, for the operator
 * to read.
 *
 * A third, unauthenticated source — LAN mDNS — contributes rows only when the operator has turned it
 * on, and only as `verified: false` rows nobody can pair from; see {@link mergePoolCandidates}.
 */
@Injectable()
export class HubPoolDiscoveryService {
  constructor(
    private readonly logger: LoggerService,
    private readonly peerService: HubPoolPeerService,
    // Both appended last, and both optional, for the reason `HubPoolController` states about its own
    // constructor: every pool test file builds this service positionally, so a new parameter
    // anywhere else silently re-binds the existing ones. Optional is also honest about deployment —
    // a Hub with no Portal registration has no `PortalClientService` to inject, and Portal discovery
    // is then simply one fewer source, not a boot failure.
    @Optional()
    private readonly tailscaleService?: TailscaleService,
    @Optional()
    @Inject(forwardRef(() => PortalClientService))
    private readonly portalClient?: PortalClientService,
    @Optional()
    private readonly mdnsService?: HubPoolMdnsService,
  ) {}

  /**
   * Probe one operator-typed address and report what is there.
   *
   * The answer is deliberately thin — reachable, is it a CI-Hub, what protocol — because that is
   * everything an unauthenticated `/identify` will say. It is a diagnostic that tells the operator
   * whether {@link pairAtAddress} is worth trying, not a directory lookup that names a node.
   *
   * SSRF containment: the host is resolved up front and EVERY resolved address must be a private or
   * CGNAT one ({@link isPoolProbeTarget}), so a name that resolves to a public address is refused
   * rather than fetched. There is a residual rebinding window between the check and the fetch; it is
   * not closed, because this route is operator-authenticated, carries no credential outbound, and
   * only a boolean and a small integer survive from the response. That is a stated limit, not an
   * oversight.
   */
  async probeAddress(rawAddress: string): Promise<PoolProbeResult> {
    const { target, address } = await this.resolveProbeTarget(rawAddress);

    const answer = await this.fetchIdentify(target);
    if (!answer) {
      return { address, isCiHub: false, poolProtocol: null, pairable: false, reason: 'unreachable' };
    }
    if (!answer.isCiHub) {
      return { address, isCiHub: false, poolProtocol: answer.poolProtocol, pairable: false, reason: 'not_a_hub' };
    }
    // A protocol-1 Hub ignores a PIN and answers `{ received: true }`, so it can never tell this
    // node its name — pairing with it has to go the tailnet-name route. Saying so here beats letting
    // the operator discover it from a failed pairing.
    if ((answer.poolProtocol ?? 1) < MIN_PAIR_BY_ADDRESS_PROTOCOL) {
      return { address, isCiHub: true, poolProtocol: answer.poolProtocol, pairable: false, reason: 'protocol_too_old' };
    }

    return { address, isCiHub: true, poolProtocol: answer.poolProtocol, pairable: true, reason: null };
  }

  /**
   * Pair with the Hub at an operator-typed address, using the PIN minted on its own screen.
   *
   * The address is re-resolved and re-probed here rather than trusted from an earlier probe: the
   * private-address check has to hold for the request that actually carries this node's pairing
   * token, and the port ladder has to be walked again anyway to know which authority answers.
   * `HubPoolPeerService` does the rest — it is the owner of every peer row and of the handshake.
   */
  async pairAtAddress(rawAddress: string, displayName: string | undefined, pin: string): Promise<HubPoolPeer> {
    const { target, address } = await this.resolveProbeTarget(rawAddress);

    const answer = await this.fetchIdentify(target);
    if (!answer?.isCiHub) {
      throw new BadRequestException(
        answer
          ? `Something answered at ${address}, but it is not a CI-Hub.`
          : `Nothing answered at ${address}. Check the Hub is running, and name its published port if it moved: <address>:<port>.`,
      );
    }

    return this.peerService.initiatePairingAtAddress(`${answer.https ? 'https' : 'http'}://${answer.authority}`, displayName, pin);
  }

  /**
   * Every candidate this node can offer to pair with **by name**, from every directory that can
   * attest one, deduplicated.
   *
   * "By name" is the whole contract: this list is consumed by handing an entry's `nodeFqdn` to
   * `POST peers/pair`, so a source that cannot produce a name cannot contribute here. That rules out
   * the unauthenticated probe — a Hub found at an address is paired with through
   * {@link pairAtAddress} instead. Adding unnamed rows would mean a second identity space alongside
   * `node_fqdn`, keyed on something an unauthenticated responder chose, which is precisely what the
   * peer table refuses to do anywhere else.
   *
   * The one exception is marked as such: with LAN discovery switched on, Hubs heard over mDNS are
   * listed after every attested row as `verified: false`, and are never to be handed to
   * `peers/pair` — the frontend and CLI show them without a Pair action. Every row without that
   * mark came from the tailnet or Portal.
   *
   * **This is not free, and it is not cheap enough to poll.** Both sources probe. The tailnet half
   * enumerates candidates from the local Tailscale daemon's peer map *and* from the Admin API when a
   * credential exists, then spends one `/identify` per unpaired candidate; the Portal half spends a
   * dispatch-API call plus one `/identify` per named device. Only a Hub that is all three of
   * disconnected from its tailnet, without an Admin API credential, and without a Portal client
   * issues zero network calls here — a tailnet-connected Hub pays a probe per tailnet peer even with
   * no credential configured at all. That cost is why `getPoolStatus` never calls this, and why
   * nothing on a polling path may start to.
   */
  async listDiscoverableNodes(): Promise<DiscoverablePoolPeer[]> {
    const [tailscale, portal, mdns] = await Promise.all([
      this.peerService.listDiscoverableDevices(),
      this.listPortalCandidates(),
      this.listMdnsCandidates(),
    ]);
    return mergePoolCandidates(tailscale, [...portal, ...mdns]);
  }

  /**
   * Hubs heard announcing `_cihub._tcp` on the LAN, as UNVERIFIED rows (`source: 'mdns'`,
   * `verified: false`). Nothing when LAN discovery is off, which is the default — the socket is
   * closed then, so there is nothing to scan with and nothing heard.
   *
   * These rows are information, not candidates: every field came from an unauthenticated datagram,
   * so they carry no Pair action and {@link mergePoolCandidates} lets them touch nothing attested.
   * A Hub that is really on this node's tailnet is already listed, verified, by the tailnet half.
   */
  private async listMdnsCandidates(): Promise<DiscoverablePoolPeer[]> {
    if (!this.mdnsService?.isActive()) return [];
    try {
      this.mdnsService.scan();
      const known = new Set((await this.peerService.listPeers()).map((peer) => candidateKey(peer.nodeFqdn)));
      return this.mdnsService.getDiscoverableCandidates(known);
    } catch (error) {
      this.logger.debug(`[HubPool] mDNS candidate scan failed: ${error instanceof Error ? error.message : String(error)}`);
      return [];
    }
  }

  /**
   * Discovery candidates from the CI Portal dispatch API: the other devices in this Hub's own
   * organization that reported a MagicDNS name at check-in (CI-Portal `GET /api/devices/pool-peers`;
   * nothing when this device is registered to no organization or to more than one).
   *
   * Portal is a directory, not a transport, and it **does not extend reachability**. It contributes a
   * second *name* source for nodes that must still be reachable over this node's own tailnet, because
   * the name it supplies is a MagicDNS name and everything downstream dials it: the `/identify` below,
   * and then `initiatePairing`'s `https://<fqdn>`. While this node knows its tailnet, a name that is
   * not on it is dropped before the probe, so a self-reported name, which Portal does not verify, is
   * not dialled — listing it would only move the failure to the pairing call. With no tailnet to
   * compare against, every name is probed, the same degrade {@link isNameOnTailnet} gives pairing.
   * Pooling across networks would be a transport change (probe and pair over `hubUrl`), not a
   * discovery one, which is why `hubUrl` and `lanUrl` are read from neither this method nor the row
   * it builds.
   *
   * What that leaves Portal genuinely adding is a tailnet node the local daemon peer map does not
   * name — the two sources overlap heavily by design, and {@link mergePoolCandidates} keeps the
   * tailnet entry when they do.
   *
   * A device Portal knows only by LAN address is skipped for a different reason: `tailscaleDns` is
   * the only field read, so a row without one is dropped before anything is normalized — `lanIp`,
   * `lanUrl` and `tailscaleIp` are never consulted. `normalizePeerFqdn` is the second net, refusing
   * an IP literal should Portal ever put one in that field, because such a name could not survive
   * the `peers/pair` this row exists to feed, and an unnamed candidate is exactly the second
   * identity space this module refuses to open. That Hub is paired with by address and PIN through
   * {@link pairAtAddress}, which does learn a name.
   *
   * Fixed 2026-09-08 (CI-Portal `GET /api/devices/pool-peers`, migration `0053_device_tailscale_dns`)
   * — until then this leg returned nothing for two independent reasons, worth knowing if a fleet
   * node still reports empty Portal candidates: `fetchDispatchDevices` called `GET
   * <portal>/api/devices`, which is Portal's *session*-authenticated `ListDevices` (a device key is
   * not a session, so every call 401ed and the failure was swallowed silently); and even past that,
   * CI-Portal's `device` row had no field to carry a MagicDNS name in at all, so every row would
   * have been dropped here regardless. `tailscaleDns` on a Portal-sourced row is now that device's
   * own self-report from `CheckIn.ts` — Portal is a directory here, never an authority, which is why
   * `tryIdentify` below still probes it exactly like a Tailscale-sourced candidate rather than
   * trusting the name outright.
   */
  private async listPortalCandidates(): Promise<DiscoverablePoolPeer[]> {
    if (!this.portalClient) return [];
    try {
      const devices = await this.portalClient.fetchDispatchDevices();
      if (devices.length === 0) return [];

      const selfStatus = await this.tailscaleService?.getStatusCached();
      const selfFqdn = selfStatus?.nodeFqdn ? normalizePeerFqdn(selfStatus.nodeFqdn) : null;
      const tailnet = selfStatus?.tailnet;
      const known = new Set((await this.peerService.listPeers()).map((peer) => candidateKey(peer.nodeFqdn)));

      const probed = await Promise.all(
        devices.map(async (device): Promise<DiscoverablePoolPeer | null> => {
          const nodeFqdn = device.tailscaleDns ? normalizePeerFqdn(device.tailscaleDns) : null;
          if (!nodeFqdn || nodeFqdn === selfFqdn || known.has(nodeFqdn)) return null;
          if (!isNameOnTailnet(nodeFqdn, tailnet)) {
            this.logger.debug(`[HubPool] dropping Portal candidate ${nodeFqdn}: not a name on this tailnet`);
            return null;
          }

          const answer = await this.tryIdentify(nodeFqdn, true);
          if (!answer?.isCiHub) return null;
          return {
            tailscaleDeviceId: device.id,
            nodeFqdn,
            hostname: device.name || (nodeFqdn.split('.')[0] as string),
            source: 'portal',
          };
        }),
      );
      return probed.filter((candidate): candidate is DiscoverablePoolPeer => candidate !== null);
    } catch (error) {
      this.logger.debug(`[HubPool] Portal discovery failed: ${describeNetworkError(error)}`);
      return [];
    }
  }

  /** Parse the operator's input and prove every address it resolves to is one this node may dial. */
  private async resolveProbeTarget(rawAddress: string): Promise<{ target: PoolProbeTarget; address: string }> {
    const target = parseProbeTarget(rawAddress);
    if (!target) {
      throw new BadRequestException('Enter an address like 192.168.1.42, 192.168.1.42:5002, or a hostname');
    }
    await this.assertProbeTargetIsPrivate(target.host);
    return { target, address: target.port === null ? target.host : formatProbeAuthority(target, target.port) };
  }

  /** Every address the host resolves to must be private or CGNAT — one public answer refuses the whole probe. */
  private async assertProbeTargetIsPrivate(host: string): Promise<void> {
    let addresses: string[];
    if (isIP(host)) {
      addresses = [host];
    } else {
      try {
        addresses = (await lookup(host, { all: true })).map((entry) => entry.address);
      } catch (error) {
        throw new BadRequestException(`Could not resolve ${host}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }

    if (addresses.length === 0 || !addresses.every((address) => isPoolProbeTarget(address))) {
      throw new BadRequestException('Pool peers are reached over a private network — enter a LAN or tailnet address');
    }
  }

  /** Walks the port candidates, plain HTTP first (the published API port is plain on the LAN), then HTTPS with normal certificate validation. */
  private async fetchIdentify(target: PoolProbeTarget): Promise<IdentifyAnswer | null> {
    for (const port of poolProbePortCandidates(target.port)) {
      const authority = formatProbeAuthority(target, port);
      for (const https of [false, true]) {
        const answer = await this.tryIdentify(authority, https);
        if (answer) {
          return { ...answer, authority, https };
        }
      }
    }
    return null;
  }

  private async tryIdentify(authority: string, https: boolean): Promise<{ isCiHub: boolean; poolProtocol: number | null } | null> {
    const url = `${https ? 'https' : 'http'}://${authority}/api/inference/pool/identify`;
    try {
      // `NODE_TLS_REJECT_UNAUTHORIZED` is never touched: an appliance that cannot present a valid
      // certificate on its LAN address is still findable over plain HTTP, which is the honest
      // outcome — silently accepting an unverified certificate would be worse than not using TLS.
      const response = await fetch(url, { signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) });
      if (!response.ok) return null;
      const body = (await response.json()) as { isCiHub?: unknown; poolProtocol?: unknown };
      return {
        isCiHub: body.isCiHub === true,
        // A protocol-1 Hub omits the field entirely; `null` is "it did not say", which the caller
        // reads as pre-2 rather than guessing a number for it.
        poolProtocol: typeof body.poolProtocol === 'number' && Number.isInteger(body.poolProtocol) ? body.poolProtocol : null,
      };
    } catch (error) {
      this.logger.debug(`[HubPool] manual probe of ${url} failed: ${error instanceof Error ? error.message : String(error)}`);
      return null;
    }
  }
}

interface IdentifyAnswer {
  isCiHub: boolean;
  poolProtocol: number | null;
  authority: string;
  https: boolean;
}

/** The identity a candidate is folded on. Falls back to a plain casefold so an unparseable name is still its own row, never everyone else's. */
function candidateKey(nodeFqdn: string): string {
  return normalizePeerFqdn(nodeFqdn) ?? nodeFqdn.trim().toLowerCase();
}

/**
 * Fold every candidate source into one list, so a node two directories both know is offered once.
 *
 * **The merge key is the normalized `nodeFqdn`, and only that.** Not a UUID the far side told us
 * about: `/identify` is unauthenticated, so anything reachable on the network can claim any UUID it
 * likes, and keying on one would hand a hostile box a peer-suppression primitive (claim a real
 * node's UUID, and that node stops appearing in the operator's list). The FQDN is a name the tailnet
 * control plane also attests, and the Tailscale entry's copy of it wins on a merge because it is the
 * name the authenticated transport will actually dial.
 *
 * The *authenticated* UUID — `hub_pool_peer.peer_node_uuid`, learned from a guarded
 * `/capabilities` response — is a different value with a different trust story, and the two must
 * never meet. That is why {@link DiscoverablePoolPeer.claimedNodeUuid} is typed apart from it.
 *
 * **Unverified rows never touch attested ones.** An mDNS row (`source: 'mdns'` or `verified: false`)
 * is folded in only after every tailnet and Portal row, and only where it collides with none of
 * them — by key, or by host label, since an mDNS row has no real name to compare. On a collision the
 * mDNS row is simply dropped: it neither replaces nor back-fills a single field. Before this rule a
 * datagram claiming a tailnet node's FQDN had its own address copied onto that node's attested row,
 * and an mDNS-only row carried a Pair button that dialled whatever name the packet held — so one
 * announcement from any container on the Hub's bridge could collect this Hub's name, a fresh peer
 * token and a typed PIN. A collision now only ever hides the sender's own row.
 *
 * Pure and exported so the dedupe rules are testable with no I/O.
 */
export function mergePoolCandidates(tailscale: DiscoverablePoolPeer[], others: DiscoverablePoolPeer[]): DiscoverablePoolPeer[] {
  const merged = new Map<string, DiscoverablePoolPeer>();
  const attestedHostLabels = new Set<string>();
  const unverified: DiscoverablePoolPeer[] = [];

  for (const candidate of [...tailscale, ...others]) {
    if (!isAttestedCandidate(candidate)) {
      unverified.push(candidate);
      continue;
    }
    attestedHostLabels.add(hostLabelOf(candidate.nodeFqdn));
    attestedHostLabels.add(hostLabelOf(candidate.hostname));

    const key = candidateKey(candidate.nodeFqdn);
    const existing = merged.get(key);
    if (!existing) {
      merged.set(key, candidate);
      continue;
    }
    // Tailscale entries are inserted first, so an existing entry always wins on identity. Between two
    // attested directories, only the device id is worth back-filling, and only when the winner lacks one.
    if (!existing.tailscaleDeviceId && candidate.tailscaleDeviceId) {
      merged.set(key, { ...existing, tailscaleDeviceId: candidate.tailscaleDeviceId });
    }
  }

  for (const candidate of unverified) {
    const key = candidateKey(candidate.nodeFqdn);
    if (merged.has(key) || attestedHostLabels.has(hostLabelOf(candidate.hostname)) || attestedHostLabels.has(hostLabelOf(candidate.nodeFqdn))) {
      continue;
    }
    // Stamped here rather than trusted from the producer, so no source can emit an mDNS row that
    // reads as verified.
    merged.set(key, { ...candidate, verified: false });
  }

  return [...merged.values()];
}

/** A row a directory named: the tailnet or Portal. See {@link DiscoverablePoolPeer.verified}. */
export function isAttestedCandidate(candidate: DiscoverablePoolPeer): boolean {
  return candidate.source !== 'mdns' && candidate.verified !== false;
}
