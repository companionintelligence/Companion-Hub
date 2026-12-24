import type { PoolNodeCard } from '@/modules/system/pool-node-series';
import type { ReachPeer, ReachRoutingOff } from '@/modules/system/pool-reach';
import type { RoutingLogEntry } from '@/modules/system/use-dashboard-data';

/*
 * POOL FLOW — what was running on each link when this Hub last read its routing log.
 *
 * The drawing lights a link only on evidence, and two independent readings have to agree before it
 * does: a routing-log row that has not ended, and the counter behind the badge saying work is out
 * there. So the badge, the words and the light can never contradict each other, and a row that for
 * some reason never closed cannot leave a link lit for good.
 *
 * They are not read at the same moment, so when only one of them speaks this says less rather than
 * guessing. A row with no counter is a request that has just started or just ended. A counter with no
 * row is work nobody can describe (`busy`), but only while the counter is the newer of the two: a log
 * read after it already knows that the request has ended.
 */

/** What this Hub asked of a peer: its reply is arriving, it has not started one, or the log does not say which. */
export type SentFlow = 'replying' | 'waiting' | 'busy';

export interface LinkFlow {
  sent: SentFlow | null;
  /** This Hub is answering a request the peer sent it. */
  serving: boolean;
}

/** When the browser got each reading: the in-flight counters of `/pool/status`, and the routing log. */
export interface FlowReadAt {
  counters: number;
  log: number;
}

/** A model lookup, which the serving Hub logs like a request: it takes no engine slot and is over in milliseconds. */
const METADATA_PATH = '/api/show';

function isOpen(entry: RoutingLogEntry): boolean {
  if (entry.outcome === 'pending') return true;

  // `null` is a reply still arriving. `undefined` is a Hub that predates the field, which is not.
  return entry.outcome === 'served' && entry.totalMs === null;
}

/** Whether a row is work between this Hub and another one, in either direction, and has not ended. */
function isOpenPeerRow(entry: RoutingLogEntry): boolean {
  return entry.path !== METADATA_PATH && isOpen(entry) && (entry.direction === 'inbound' || Boolean(entry.peerId));
}

/** Whether anything is running between this Hub and another one, which is when the log is worth reading more often. */
export function hasOpenPeerRow(entries: RoutingLogEntry[]): boolean {
  return entries.some(isOpenPeerRow);
}

/** What is running on each link, by card key. A link with nothing on it has no entry. */
export function poolFlow(cards: PoolNodeCard[], entries: RoutingLogEntry[], readAt: FlowReadAt): Map<string, LinkFlow> {
  const open = entries.filter(isOpenPeerRow);
  // The Hub's own counter covers the work its engines do for others.
  const enginesBusy = (cards.find((card) => card.local)?.inFlight ?? 0) > 0;
  const flows = new Map<string, LinkFlow>();

  const sentTo = (card: PoolNodeCard): SentFlow | null => {
    if ((card.inFlight ?? 0) === 0) return null;
    const rows = open.filter((entry) => entry.direction === 'outbound' && entry.peerId === card.key);
    if (rows.some((entry) => entry.outcome === 'served')) return 'replying';
    if (rows.length > 0) return 'waiting';

    return readAt.log > readAt.counters ? null : 'busy';
  };

  for (const card of cards) {
    if (card.local) continue;
    const sent = sentTo(card);
    // An inbound row carries no peer id. Its `node` is the address of the peer the Hub authenticated.
    const serving =
      enginesBusy &&
      card.fqdn !== null &&
      open.some((entry) => entry.direction === 'inbound' && entry.outcome === 'served' && entry.node === card.fqdn);
    if (sent !== null || serving) flows.set(card.key, { sent, serving });
  }

  return flows;
}

/**
 * Whether both readings say nothing is running between this Hub and the others. An unreported counter is unknown, not zero.
 *
 * Any work on this Hub's own engines leaves it open, because that may be a peer's: such a request is
 * counted from the start, and has no row until the engine answers. This Hub's own rows do not settle
 * it either. One of them may have begun since the counters were read.
 */
export function isPoolQuiet(cards: PoolNodeCard[], entries: RoutingLogEntry[]): boolean {
  return cards.every((card) => card.inFlight === 0) && !hasOpenPeerRow(entries);
}

/**
 * Whether a light may cross a link. Only where the drawing itself says work can travel: a light on a
 * broken spoke would contradict the line under it.
 */
export function mayMove(peer: Pick<ReachPeer, 'status' | 'concern'>, way: 'sent' | 'serving', routingOff: ReachRoutingOff): boolean {
  if (peer.status !== 'connected' || peer.concern === 'unreported' || peer.concern === 'declining') return false;

  return routingOff === null || (routingOff === 'outbound' && way === 'serving');
}
