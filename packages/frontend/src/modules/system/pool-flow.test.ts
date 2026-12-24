import { describe, expect, it } from 'vitest';

import { type FlowReadAt, hasOpenPeerRow, isPoolQuiet, mayMove, poolFlow } from './pool-flow';
import { type PoolNodeCard, poolNodeCards } from './pool-node-series';
import type { PoolPeerSummary, RoutingLogEntry } from './use-dashboard-data';

/*
 * What the pool drawing may say is running. Two readings have to agree before it says anything, so
 * most of these are about what it must NOT say.
 */

const NOW = Date.parse('2026-12-23T10:00:00Z');
const address = (name: string) => `${name}.example-tailnet.ts.net`;

/** This Hub and its peers, each with how much work this Hub has out there. `here` is this Hub's own engines. */
function pool(
  work: Record<string, number | undefined>,
  { here = 0, extras = {} }: { here?: number; extras?: Partial<PoolPeerSummary> } = {},
): PoolNodeCard[] {
  const peers = Object.entries(work).map(
    ([name, inFlightRequests]): PoolPeerSummary => ({
      id: `id-${name}`,
      nodeFqdn: address(name),
      displayName: name,
      status: 'connected',
      enabled: true,
      inFlightRequests,
      lastCapabilities: { backends: [{ type: 'ollama', healthy: true, modelsLoaded: ['gemma3:1b'] }] },
      ...extras,
    }),
  );

  return poolNodeCards({ nodeFqdn: address('hub'), backends: [], inFlightRequests: here }, peers, {
    localLabel: 'This Hub',
    localContainers: null,
    now: NOW,
  });
}

const row = (extras: Partial<RoutingLogEntry>): RoutingLogEntry => ({
  at: '2026-12-23T09:59:58Z',
  direction: 'outbound',
  path: '/v1/chat/completions',
  outcome: 'served',
  status: 200,
  totalMs: null,
  ...extras,
});
/** A request this Hub sent whose reply is still arriving. */
const sentTo = (name: string, extras: Partial<RoutingLogEntry> = {}) => row({ node: address(name), peerId: `id-${name}`, ...extras });
/** A request another Hub sent that this one is still answering. */
const receivedFrom = (name: string, extras: Partial<RoutingLogEntry> = {}) =>
  row({ direction: 'inbound', node: address(name), peerId: null, ...extras });
const notAnswered = { outcome: 'pending', status: null } as const;

const COUNTERS_NEWER: FlowReadAt = { counters: NOW, log: NOW - 4000 };
const LOG_NEWER: FlowReadAt = { counters: NOW - 4000, log: NOW };

const flows = (cards: PoolNodeCard[], entries: RoutingLogEntry[], readAt = COUNTERS_NEWER) => Object.fromEntries(poolFlow(cards, entries, readAt));

describe('poolFlow', () => {
  it('tells a reply that is arriving from a request nobody has answered yet', () => {
    expect(flows(pool({ den: 1, garage: 1, studio: 0 }), [sentTo('den'), sentTo('garage', notAnswered)])).toEqual({
      'id-den': { sent: 'replying', serving: false },
      'id-garage': { sent: 'waiting', serving: false },
    });
  });

  it('says replying when one request on a link is answered and another waits', () => {
    expect(flows(pool({ den: 2 }), [sentTo('den', notAnswered), sentTo('den')])).toEqual({ 'id-den': { sent: 'replying', serving: false } });
  });

  it('says only that work is out there when the log has no open row for it', () => {
    const ended = sentTo('den', { totalMs: 4200 });

    expect(flows(pool({ den: 1 }), [])).toEqual({ 'id-den': { sent: 'busy', serving: false } });
    expect(flows(pool({ den: 1 }), [ended])).toEqual({ 'id-den': { sent: 'busy', serving: false } });
    // A Hub that predates `totalMs` never says whether a reply is still arriving.
    expect(flows(pool({ den: 1 }), [sentTo('den', { totalMs: undefined })])).toEqual({ 'id-den': { sent: 'busy', serving: false } });
  });

  it('believes a log read after the counter that the request has ended', () => {
    const ended = sentTo('den', { totalMs: 4200 });

    expect(flows(pool({ den: 1 }), [ended], LOG_NEWER)).toEqual({});
    // It may even show the next one already, at another Hub that had nothing when the counters were read.
    expect(flows(pool({ den: 1, garage: 0 }), [ended, sentTo('garage')], LOG_NEWER)).toEqual({});
    // A row that is still open agrees with the counter, whichever was read last.
    expect(flows(pool({ den: 1 }), [sentTo('den')], LOG_NEWER)).toEqual({ 'id-den': { sent: 'replying', serving: false } });
    expect(flows(pool({ den: 1 }), [sentTo('den', notAnswered)], LOG_NEWER)).toEqual({ 'id-den': { sent: 'waiting', serving: false } });
  });

  it('does not light a link on the log alone: an open row with nothing in flight has just started, just ended, or never closed', () => {
    expect(flows(pool({ den: 0 }), [sentTo('den'), sentTo('den', notAnswered)])).toEqual({});
    expect(flows(pool({ den: undefined }), [sentTo('den')])).toEqual({});
    expect(flows(pool({ den: 0 }, { here: 0 }), [receivedFrom('den')])).toEqual({});
  });

  it('finds the Hub using this one by its address, which is all an inbound row says about it', () => {
    expect(flows(pool({ den: 0, garage: 0 }, { here: 1 }), [receivedFrom('garage')])).toEqual({ 'id-garage': { sent: null, serving: true } });
    // Nobody paired here, or nobody named: no link to light.
    expect(flows(pool({ den: 0 }, { here: 1 }), [receivedFrom('attic'), receivedFrom('den', { node: null })])).toEqual({});
    expect(flows(pool({ den: 0 }, { here: 1, extras: { nodeFqdn: undefined } }), [receivedFrom('den', { node: null })])).toEqual({});
  });

  it('keeps the two directions of one link apart', () => {
    expect(flows(pool({ den: 1 }, { here: 1 }), [sentTo('den'), receivedFrom('den')])).toEqual({ 'id-den': { sent: 'replying', serving: true } });
  });

  it('puts work on this Hub itself on no link', () => {
    expect(
      flows(pool({ den: 0 }, { here: 2 }), [row({ node: 'local', peerId: null }), row({ node: 'local', peerId: null, ...notAnswered })]),
    ).toEqual({});
  });

  it('ignores a model lookup and a request that failed', () => {
    const lookup = { path: '/api/show' };
    // A failed row that relayed no body never gets a `totalMs`.
    const failed = { outcome: 'failed', status: 503 };

    expect(flows(pool({ den: 0 }, { here: 1 }), [receivedFrom('den', lookup), receivedFrom('den', failed)])).toEqual({});
    expect(flows(pool({ den: 1 }), [sentTo('den', failed)])).toEqual({ 'id-den': { sent: 'busy', serving: false } });
  });

  it('still shows the work a Hub holds after it was switched off here', () => {
    const cards = pool({ den: 1 }, { extras: { enabled: false } });

    expect(cards.find((card) => !card.local)?.status).toBe('disabled');
    expect(flows(cards, [sentTo('den')])).toEqual({ 'id-den': { sent: 'replying', serving: false } });
  });
});

describe('isPoolQuiet', () => {
  it('is quiet only when both readings say so', () => {
    expect(isPoolQuiet(pool({ den: 0, garage: 0 }), [sentTo('den', { totalMs: 900 }), receivedFrom('garage', { totalMs: 900 })])).toBe(true);
    expect(isPoolQuiet(pool({ den: 1 }), [])).toBe(false);
    expect(isPoolQuiet(pool({ den: 0 }), [sentTo('den')])).toBe(false);
    expect(isPoolQuiet(pool({ den: 0 }), [receivedFrom('den')])).toBe(false);
  });

  it('does not take a counter nobody reported for a zero', () => {
    expect(isPoolQuiet(pool({ den: 0, garage: undefined }), [])).toBe(false);
  });

  it("is not sure while this Hub's engines are working, because that may be for another Hub", () => {
    const own = row({ node: 'local', peerId: null });

    // A peer's request has no row before its first word.
    expect(isPoolQuiet(pool({ den: 0 }, { here: 1 }), [])).toBe(false);
    // Nor is the one that was counted this one: it can have begun since the counters were read.
    expect(isPoolQuiet(pool({ den: 0 }, { here: 1 }), [own])).toBe(false);
  });

  it("does not take a request of this Hub's own apps for one between Hubs", () => {
    const own = { node: 'local', peerId: null };

    expect(isPoolQuiet(pool({ den: 0 }), [row(own), row({ ...own, ...notAnswered })])).toBe(true);
  });
});

describe('hasOpenPeerRow', () => {
  it('is true only while a request to or from another Hub has not ended', () => {
    expect(hasOpenPeerRow([sentTo('den')])).toBe(true);
    expect(hasOpenPeerRow([sentTo('den', notAnswered)])).toBe(true);
    expect(hasOpenPeerRow([receivedFrom('den')])).toBe(true);

    expect(hasOpenPeerRow([])).toBe(false);
    expect(hasOpenPeerRow([row({ node: 'local', peerId: null })])).toBe(false);
    expect(hasOpenPeerRow([sentTo('den', { totalMs: 1 }), receivedFrom('den', { totalMs: 1 }), receivedFrom('den', { path: '/api/show' })])).toBe(
      false,
    );
  });
});

describe('mayMove', () => {
  const healthy = { status: 'connected', concern: null } as const;

  it('lets a light cross a link that carries work', () => {
    expect(mayMove(healthy, 'sent', null)).toBe(true);
    expect(mayMove(healthy, 'serving', null)).toBe(true);
    // Its probes fail, but routing still uses it and its spoke is still solid.
    expect(mayMove({ status: 'connected', concern: 'probe' }, 'sent', null)).toBe(true);
  });

  it('keeps it off every spoke the drawing breaks', () => {
    for (const status of ['unreachable', 'pending', 'disabled'] as const) expect(mayMove({ status, concern: null }, 'sent', null)).toBe(false);
    for (const concern of ['unreported', 'declining'] as const) expect(mayMove({ status: 'connected', concern }, 'sent', null)).toBe(false);
  });

  it('follows what is switched off here: sending only, or all of it', () => {
    expect(mayMove(healthy, 'sent', 'outbound')).toBe(false);
    expect(mayMove(healthy, 'serving', 'outbound')).toBe(true);
    expect(mayMove(healthy, 'sent', 'pool')).toBe(false);
    expect(mayMove(healthy, 'serving', 'pool')).toBe(false);
  });
});
