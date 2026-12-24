import { randomUUID } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import type { InferenceBackendType } from '@ci-hub/common/types';
import type { PoolPinMode, PoolPinScope, PoolPinTargetKind } from '@/common/helpers/hub-pool';
import type { CLIENT_ERROR_SIGNATURE, PoolRequestErrorSignature } from './hub-pool-request-error';
import { POOL_OUTPUT_FAULTS, type PoolOutputFault } from './hub-pool-output-check';

/**
 * The default ring size, and the default page `GET routing-log` returns when no `limit` is given.
 *
 * Kept as the default page even when `HUB_POOL_ROUTING_LOG_SIZE` raises the ring: the dashboard polls
 * this route every 15 s without a limit (every 5 s while its AI pool tab follows a request between
 * Hubs), and a row is ~540 bytes of JSON, so serving a 10,000-row ring by default would put 5 MB on
 * every poll. A caller that wants more asks for it.
 */
export const ROUTING_LOG_CAPACITY = 200;

/**
 * Largest ring `HUB_POOL_ROUTING_LOG_SIZE` may ask for. Measured: a settled outbound row with usage
 * and a one-hop failover is 539 bytes of JSON and ~0.8 KB of heap, so 10,000 rows is ~8 MB — enough
 * for a fleet QA run to page an hour of agent traffic, and small enough that a typo cannot make the
 * Hub hold hundreds of megabytes of metadata.
 */
export const MAX_ROUTING_LOG_CAPACITY = 10_000;

/**
 * The ring size for this process, from `HUB_POOL_ROUTING_LOG_SIZE`.
 *
 * Never below the default: 200 rows is already under 200 KB, so a smaller ring saves nothing worth
 * having, and it would silently stop the dashboard's "window may be partial" caveat (which fires at
 * a full 200-row page) from ever appearing. Anything unparseable is the default, not an error — this
 * is read once at boot, and a Hub that refused to start over an observability knob would be worse
 * than one that ignored it.
 */
export function resolveRoutingLogCapacity(raw: string | undefined): number {
  const parsed = Number(raw);
  if (!raw || !Number.isFinite(parsed)) {
    return ROUTING_LOG_CAPACITY;
  }
  return Math.min(MAX_ROUTING_LOG_CAPACITY, Math.max(ROUTING_LOG_CAPACITY, Math.floor(parsed)));
}

/**
 * What happened to a request the proxy tried to route. `pending` is a request that has been placed
 * on a candidate and is waiting for its first byte — for an agent turn on a self-hosted engine that
 * wait is minutes, and until it was recorded the operator saw nothing at all.
 *
 * `served` is a node answering with what was asked for: a status below 400. A node that answered
 * with an error the proxy relays rather than fails over — a 4xx, or an engine's 500 that proved the
 * request bad — is `failed`, with the node and status it answered with. It used to be `served`, and
 * every reader that counts `served` as success, or times it as a first byte, was wrong about it.
 */
export type PoolRoutingOutcome = 'served' | 'failed' | 'pending';

/**
 * One routing decision. Metadata only — never the request body, the prompt, the response, or any
 * header — because this is read back over an operator endpoint and inference payloads are the most
 * sensitive thing passing through the Hub.
 */
export interface PoolRoutingRecord {
  /**
   * The request's id, and the value of `X-Hub-Pool-Request-Id` on its response.
   *
   * On an `outbound` row this Hub minted it; on an `inbound` row it is the id the sending peer
   * minted for the same request, carried on the `/local/*` forward, so the two nodes' rows for one
   * call join on equality. Before this, fleet QA attributed an agent turn's calls by matching rows
   * to a time window on the entry Hub's clock, which cannot tell two concurrent calls for the same
   * model apart. An inbound row from a peer that sent no usable id gets a fresh one here: it still
   * needs a key, and an older peer is the normal case in a mixed-version fleet.
   */
  id: string;
  at: string;
  /**
   * When anything on this row last changed: placement, a failover moving it to the next candidate,
   * settling, or usage arriving. `?since=` filters on this rather than `at`, because the row a
   * poller most needs to see again is the one it last saw `pending` — placed minutes before it
   * settles, so a cursor on `at` would never return it.
   */
  updatedAt: string;
  /** 'outbound' = an app on this Hub asked us to route; 'inbound' = a peer forwarded work to our engines. */
  direction: 'outbound' | 'inbound';
  /** The upstream path (`/v1/chat/completions`, …), not the pool route the app called. */
  path: string;
  /**
   * The model routed for. On an `inbound` row, the one the sending peer named in `X-Hub-Pool-Model`,
   * or else the forwarded body's own `model`; `null` only when neither said. It used to be `null` on
   * every inbound row, so a leaf could not say which of its models its peers were using.
   */
  model: string | null;
  /**
   * The other end of the decision: for `outbound`, the node that served it (`'local'` for this one,
   * `null` when nothing did); for `inbound`, the peer that sent us the work (`null` if it did not
   * identify itself).
   */
  node: string | null;
  peerId: string | null;
  backend: InferenceBackendType | null;
  /** How many candidates the ranking produced for this request. 1 for inbound (a peer forward is never re-routed). */
  candidates: number;
  /**
   * 1-based position of the serving candidate in that ranked list; >1 means earlier candidates were
   * tried and rejected. One past `candidates` when this node's engine, passed over because the Hub
   * refused to load the model there, was tried again after every other candidate had failed.
   */
  attempt: number;
  /** Nodes tried before this one, in order. Non-empty exactly when this was a failover. */
  failedOverFrom: string[];
  /**
   * Why each of those nodes was passed over, in the same order: the status it answered, or the error
   * or deadline it failed on. `failedOverFrom` named the nodes and nothing else, so beta-1's 500s that
   * sent qwen3.8:27b turns on to core-17 on 2026-09-29 left a row reading `requestError: null` on the
   * entry Hub, a bare 500 on beta-1, and no log line on either. Empty when nothing was passed over.
   */
  attempts: PoolRoutingAttempt[];
  /**
   * Why the Hub refused to load this request's model on this node's engine, on a row whose request
   * was sent to that engine anyway: no other candidate was left to take it, so the engine loads the
   * model on its own terms, as every local request did before a refused load failed over. `null`
   * when the load was not refused or not needed, and when the refusal passed the request on to
   * another candidate — `attempts` records that one as `local load refused: …`. Always `null` on
   * `inbound` rows: a peer's forward is never arbitrated here.
   *
   * Without it a row served locally reads the same whether the Hub made room for the model or said
   * it could not, and only the second can overcommit the card or spill the model into system memory.
   */
  localLoadRefused: string | null;
  /**
   * The operator pin that shaped this decision's candidate order, or `null`.
   *
   * Without it an operator watching everything land on one node cannot tell a pin from the ranker
   * doing its job — which is the single question this log exists to answer. Always `null` on
   * `inbound` rows: a pin is this Hub's policy for work it originates, and a peer's forward is
   * never re-routed.
   */
  pin: PoolRoutingPin | null;
  /**
   * What the prompt ceiling did to this decision, or `null` when no candidate had a ceiling at all.
   *
   * The pin's twin, for the same question: when a long prompt skips fzzy, an operator has to be able
   * to tell "its ceiling excluded it" from "the ranker preferred another node". Present (with an
   * empty `excluded`) whenever some candidate carried a ceiling, so the estimate is visible for the
   * requests that stayed under it too. Always `null` on `inbound` rows — the ceiling is applied by
   * the node that chooses, and a peer's forward is never re-routed.
   */
  promptCeiling: PoolRoutingPromptCeiling | null;
  /**
   * What the nodes' context caps did to this decision, or `null` when no candidate had a cap at all.
   *
   * The ceiling's twin for the context window: when an agent turn carrying `num_ctx: 65536` skips
   * core-17, an operator has to be able to tell "its 16384 cap excluded it" from "the ranker
   * preferred another node". Present (with an empty `excluded`) whenever some candidate carried a
   * cap, so the window the request asked for is visible for the requests every node could take
   * too. Always `null` on `inbound` rows — the cap is applied by the node that chooses.
   */
  contextCap: PoolRoutingContextCap | null;
  /**
   * What measured prefill rates did to this decision, or `null` when no candidate had a measurement
   * that applies to a prompt this size — which is every request on a fleet nothing has been timed on.
   * The ceiling's twin for the automatic case: it answers "why did the long turn skip fzzy" with the
   * numbers. Always `null` on `inbound` rows, for the same reason.
   */
  throughput: PoolRoutingThroughput | null;
  /**
   * What prefix affinity did to this decision, or `null` when affinity is off
   * (`poolPrefixAffinityMaxInFlight: 0`), the route is not one it judges, or the body had nothing to
   * key on. The third companion to `pin` and `promptCeiling`: when every turn of an agent session
   * lands on one node, an operator has to be able to tell "it followed its prefix" from the ranker
   * or a pin deciding the same thing — and when a turn re-prefilled cold, whether affinity missed,
   * stood aside for a queue, or was overruled. Always `null` on `inbound` rows, like the others.
   */
  affinity: PoolRoutingAffinity | null;
  /**
   * What slot-aware placement did to this decision, or `null` when it is off
   * (`poolSlotAwareness: 0`) or no candidate advertised a slot count. The fourth companion: when a
   * burst lands on the 4-slot nodes and skips a 2-slot node that scored better, an operator has to be
   * able to tell "its slots were full" from the ranker or a pin. Present (with an empty `demoted`)
   * whenever some candidate carried a slot count, so the figures are visible for the requests that
   * found a free slot too. Always `null` on `inbound` rows, like the others.
   */
  slots: PoolRoutingSlots | null;
  /**
   * What local-engine contention did to this decision, or `null` when no local engine was busy with
   * work this request could not join (or the route is not a generation, or no peer could have gone
   * ahead). The slots twin for the case a queue depth cannot show: when a turn skips a local engine
   * that looks barely busy, an operator has to be able to tell "it would have had to reload behind,
   * or share the engine with, another turn" from the ranker or a pin. Always `null` on `inbound`
   * rows, like the others.
   */
  contention: PoolRoutingContention | null;
  outcome: PoolRoutingOutcome;
  /**
   * `true` when this row stopped because the CALLER went away, not because routing failed: the app
   * closed its connection before any candidate had answered. The proxy does not fail such a request
   * over — nobody is left to read the answer — so it settles as `failed` with no status, exactly
   * like a request every candidate rejected.
   *
   * Which is why the flag exists. The two are otherwise the same row, and an operator scanning
   * `cihub pool log` reads "failed, no status" as the pool being unable to place the work. Beta-max,
   * 2026-09-21: four rows reading `-` in the NODE column at ~30 s were read as placement returning
   * no candidate and timing out, when placement had ranked fourteen and the caller had given up on
   * the first. `node` now names the candidate that was still working — this says why it stopped.
   */
  clientClosed: boolean;
  /**
   * Why the walk stopped at a candidate that answered with an error about the REQUEST, so the caller
   * got that answer instead of the next candidate getting the request: an engine's body proved it
   * bad, or it was a 4xx, which the proxy has always passed through on its status alone. `null` on
   * every other row.
   *
   * The row is `failed` with the engine's status and the node that said it, which on its own reads
   * like that node failing. core-2, 2026-09-26: one turn with no user message was walked across nine
   * nodes for 307 s, because each one's `500 no user query found in messages` was taken for the node
   * breaking. This says which it was. Always `null` on `inbound` rows: the walk is the entry node's,
   * and so is the account of it — an inbound row's `node` is the peer that SENT the work, and a label
   * on it would read, to any reader of this field, as that peer refusing. An inbound row says why it
   * failed in `reason`.
   *
   * With `basis: 'node'` it is the opposite verdict, carried in the same field so every reader that
   * already stops at a `requestError` stops here too: the node answered 200 with output that was
   * cut off or degenerate (see `hub-pool-output-check.ts`), which is the node's fault and not the
   * request's. Readers that tell the app to fix its request must skip that basis.
   */
  requestError: PoolRoutingRequestError | null;
  /**
   * Why a failed row failed, in a few words: the status or error its node answered with, the output
   * fault, or — for a walk that ran out — the last candidate's. The engine's own message is never
   * here: some quote the prompt. `null` on a served row, and on a failed row `clientClosed` explains.
   */
  reason: string | null;
  /** Upstream status once headers arrived; `null` when no candidate ever answered. */
  status: number | null;
  /**
   * Time from the proxy receiving the request to response headers — including failed attempts — not
   * the streamed generation, which continues afterwards. `null` while the request is `pending`. The
   * dashboard's first-byte figures and the over-budget count read it as exactly that, so its meaning
   * stays; the whole response's time is `totalMs`.
   */
  durationMs: number | null;
  /**
   * Time from the proxy receiving the request to the end of the response body relayed to the caller,
   * however that ended: finished, cut by the upstream, or abandoned by the caller. `null` until then,
   * and on a row that relayed no body at all. On a streamed row `durationMs` stops at the first
   * headers; this is the rest of the generation too.
   */
  totalMs: number | null;
  /**
   * Token counts, attached separately from `settle()` — settling happens at response headers, but
   * a token count does not exist until generation finishes. `null` until then, and stays `null`
   * forever when the backend's response never carried a usage frame (see `response-usage-tap.ts`:
   * not every dialect reports one, and this is never estimated from `durationMs` or byte counts).
   */
  usage: PoolRoutingUsage | null;
  /**
   * Whether the request asked for a streamed response — which decides what its deadline measures:
   * the wait for the first frame, or the whole completion. `null` on a row recorded before the body
   * was looked at: an `auto` this Hub could not resolve, or a peer forward refused at the door.
   */
  stream: boolean | null;
  /**
   * UTF-8 size of the request body as forwarded. The first-byte budget is sized from the prompt, so
   * without this a 900 s wait and a 300 s wait look like the same kind of row. `null` as for `stream`.
   */
  bodyBytes: number | null;
  /**
   * The header deadline this request was given, in ms, computed by the same function the forward's
   * timer uses — so a row that failed at exactly this number failed on the deadline, not the network.
   * `null` as for `stream`. Once the walk reaches this node's own engine with no candidate after it,
   * the longer budget that forward runs under (`lastLocalBudgetMs`, #2310).
   */
  budgetMs: number | null;
}

/** Token counts as a backend reported them. Any field the response omitted is `null`, not summed around. */
export interface PoolRoutingUsage {
  promptTokens: number | null;
  completionTokens: number | null;
  totalTokens: number | null;
}

/** A pin as the routing log records it: shape only, never the model or the peer id — the record already has both. */
export interface PoolRoutingPin {
  scope: PoolPinScope;
  mode: PoolPinMode;
  targetKind: PoolPinTargetKind;
}

/**
 * What a caller hands `record()`/`open()`. The service owns `updatedAt` and mints `id` when none is
 * given; the request-shape fields default to `null`, so a path that has no body to describe (a
 * refusal, an unresolvable alias) does not have to invent one.
 */
export type PoolRoutingRecordInput = Omit<
  PoolRoutingRecord,
  'id' | 'updatedAt' | 'stream' | 'bodyBytes' | 'budgetMs' | 'clientClosed' | 'requestError' | 'attempts' | 'localLoadRefused' | 'reason' | 'totalMs'
> &
  Partial<
    Pick<
      PoolRoutingRecord,
      'id' | 'stream' | 'bodyBytes' | 'budgetMs' | 'clientClosed' | 'requestError' | 'attempts' | 'localLoadRefused' | 'reason' | 'totalMs'
    >
  >;

/** One candidate the walk passed over, and why. Status and a short reason only — never an engine's message. */
export interface PoolRoutingAttempt {
  /** The node, as `failedOverFrom` names it: `'local'` or the peer's FQDN. */
  node: string;
  backend: InferenceBackendType;
  /** What it answered, or `null` when it never answered: a deadline, a refused connection. */
  status: number | null;
  /** `HTTP 503`, `No response headers within 327000ms`, `fetch failed (ECONNREFUSED)`, `degenerate-output`, … */
  reason: string;
}

/** The request-error half of a routing decision. A label for the engine's message, never the message: some quote the prompt. */
export interface PoolRoutingRequestError {
  /**
   * The engine message matched, or `client-error` for a 4xx, whose body is never read — or, with
   * basis `node`, what was wrong with a 200's output.
   */
  signature: PoolRequestErrorSignature | typeof CLIENT_ERROR_SIGNATURE | PoolOutputFault;
  /**
   * `definitive`: returned from the first candidate that said it, because no node could have
   * answered the request otherwise. `confirmed`: a verdict one candidate could not vouch for,
   * returned once a second candidate answered the same. `last-candidate`: such a verdict, returned
   * unconfirmed because no candidate was left to ask. `status`: a 4xx, passed through on its status
   * as the proxy always has — no claim about the body is made.
   *
   * `node`: not a verdict on the request at all. The node answered 200 with output that was cut off
   * (`truncated-upstream`) or placeholder tokens only (`degenerate-output`); the request was fine.
   */
  basis: 'definitive' | 'confirmed' | 'last-candidate' | 'status' | 'node';
  /** For `confirmed`, the node whose answer this one agreed with (`'local'` for this node); `null` for every other basis. */
  confirms: string | null;
}

/** Whether a row's `requestError` blames the request, as every basis but `node` does. */
export function blamesRequest(requestError: PoolRoutingRequestError | null): boolean {
  return requestError !== null && requestError.basis !== 'node';
}

/**
 * Whether a row failed on its node's output: `requestError` basis `node` on an outbound row, and on an
 * inbound row, which never carries a `requestError`, a `reason` naming the fault.
 */
export function isOutputFault(entry: Pick<PoolRoutingRecord, 'requestError' | 'reason'>): boolean {
  return entry.requestError?.basis === 'node' || (entry.reason !== null && (POOL_OUTPUT_FAULTS as ReadonlySet<string>).has(entry.reason));
}

/** The prompt-ceiling half of a routing decision. Sizes and node names only — never any of the prompt it measured. */
export interface PoolRoutingPromptCeiling {
  /** bytes / 4 of the forwarded payload: the same estimate `firstByteBudgetMs` sizes the header wait from. */
  estimatedTokens: number;
  /**
   * Nodes whose ceiling was below the estimate, in ranked order; `'local'` for this node. They were
   * moved behind every node under its ceiling, not removed, so failover can still reach them.
   */
  excluded: PoolRoutingCeilingExclusion[];
  /**
   * `true` when the request was placed on one of those nodes anyway: every candidate was over its
   * ceiling, or every candidate under one failed first. A slow answer beats none.
   */
  overridden: boolean;
}

export interface PoolRoutingCeilingExclusion {
  node: string;
  maxPromptTokens: number;
}

/** The context-cap half of a routing decision. Sizes and node names only — never any of the prompt. */
export interface PoolRoutingContextCap {
  /**
   * The window the request needs: its `options.num_ctx` when it carried one, else the prompt
   * estimate (`bytes / 4`, the same figure the ceiling judges), since an engine runs a request
   * without `num_ctx` at its own default window and a prompt over that window is truncated.
   */
  numCtx: number;
  /** `request`: the body carried `options.num_ctx`. `estimated`: it did not, so its prompt estimate stood in. */
  source: 'request' | 'estimated';
  /**
   * Nodes whose cap was below `numCtx`, in ranked order; `'local'` for this node. They were moved
   * behind every node that can take the window, not removed, so failover can still reach them.
   */
  excluded: PoolRoutingContextCapExclusion[];
  /**
   * `true` when the request was placed on one of those nodes anyway: every candidate was capped
   * below it, or every candidate that was not failed first. A reload or a truncation beats a 502.
   */
  overridden: boolean;
}

export interface PoolRoutingContextCapExclusion {
  node: string;
  /** `null` means this node did not advertise a context cap, which is ineligible for a strict tier. */
  maxNumCtx: number | null;
}

/** The throughput half of a routing decision. Rates, sizes and node names only. */
export interface PoolRoutingThroughput {
  /** bytes / 4 of the forwarded payload, as for the ceiling and the budget. */
  estimatedTokens: number;
  /** The deadline this request was placed under: the header wait if streamed, the whole completion otherwise. */
  budgetMs: number;
  /** Every candidate with applicable evidence, in ranked order. Unmeasured candidates are absent: the ones that gave way are in `unmeasured`. */
  estimates: PoolRoutingThroughputEstimate[];
  /**
   * Every candidate with no applicable evidence that gave way to one measured to meet the budget, in
   * ranked order — see `applyThroughputPlacement`. Empty when none did, which includes every prompt
   * small enough to explore an unmeasured node with: one that kept its place is not listed.
   */
  unmeasured: PoolRoutingThroughputUnmeasured[];
  /**
   * Every candidate that was about to go first, in its group, and went behind candidates predicted to
   * be much faster and no busier, or one request busier on a node with a slot free for it — see
   * `applySlowerPlacement`. In the order the
   * moves were made. Empty when none moved, which includes every prompt under the size the rule applies
   * from and every group led by a pinned node or the engine prefix affinity holds.
   */
  slowerDemoted: PoolRoutingThroughputSlowerDemotion[];
  /**
   * `true` when the request was placed on a `slow` candidate anyway: every candidate was predicted to
   * miss the budget, or every one that was not failed first.
   */
  overridden: boolean;
}

export interface PoolRoutingThroughputEstimate {
  node: string;
  backend: InferenceBackendType;
  /** The rate as measured, before any growth: comparable with the engine's own figure. */
  tokensPerSec: number;
  /** The prompt size that measurement was taken at. */
  fromPromptTokens: number;
  /** `true` when a smaller measurement was read forward to this prompt's size, so `predictedMs` includes the growth factor. */
  extrapolated: boolean;
  /** Time to a first byte this node is expected to need for a prompt this size. */
  predictedMs: number;
  /** `observed`: this Hub timed it. `advertised`: the node reported it. The slower of the two is used. */
  source: 'observed' | 'advertised';
  /** The evidence is a request that ran out of its deadline, so `predictedMs` is a lower bound. */
  deadline: boolean;
  /** Predicted to miss `budgetMs`, so moved behind every candidate that was not. */
  slow: boolean;
}

/** An unmeasured candidate moved behind the candidates measured to meet the budget. Still ahead of every `slow` one. */
export interface PoolRoutingThroughputUnmeasured {
  node: string;
  backend: InferenceBackendType;
  /**
   * What it was judged on, from the hardware tier it advertised. `unknown`: nothing said how fast it
   * reads a prompt, so it went behind the measured candidates only. `cpu-only`: it said inference has
   * no GPU to use, so it went behind the other unmeasured candidates too.
   */
  prior: 'unknown' | 'cpu-only';
}

/**
 * A measured candidate that was about to go first and went behind one predicted to be much faster.
 * Both predictions are real evidence, in `estimates`; this names the pair the rule compared.
 */
export interface PoolRoutingThroughputSlowerDemotion {
  node: string;
  backend: InferenceBackendType;
  /** Its predicted time to a first byte, as in `estimates`. */
  predictedMs: number;
  /** Its queue depth as the ranker read it. */
  inFlight: number;
  /** The candidate that went ahead of it: the first, in ranked order, of those that did. */
  fasterNode: string;
  fasterBackend: InferenceBackendType;
  fasterMs: number;
  /**
   * Never more than `inFlight`, nor than the in-flight count of the node the ranker put first, except by
   * `SLOWER_PLACEMENT_MAX_EXTRA_IN_FLIGHT` (1) on a node that advertised a slot free for the request.
   */
  fasterInFlight: number;
}

/**
 * The prefix-affinity half of a routing decision. Node names and counts only — never the session
 * key, which is either an app's own identifier or a digest of its prompt.
 */
export interface PoolRoutingAffinity {
  /** Where the key came from: the app's `X-Hub-Pool-Session` header, or a digest of the prompt's head. */
  key: 'header' | 'hashed';
  /**
   * `hit`: the remembered node and engine are the first candidate. `skipped`: it is a candidate but
   * was not placed first — see `qualified` for which kind. `miss`: nothing is remembered for this
   * prefix, or the remembered node and engine can no longer serve the model.
   *
   * A `hit` says where the session landed, not who put it there: read `qualified` for that.
   */
  outcome: 'hit' | 'miss' | 'skipped';
  /**
   * Whether the remembered engine passed affinity's own test: its queue was under `maxInFlight`, or
   * within `affinityMargin` of `leastLoadedInFlight`. It says the test passed, not that passing moved
   * anything: a `hit` the ranker would have made anyway is `true` too. On a `hit`, `false` means the
   * ranker put it first on its own and affinity stood aside — the fleet test of 2026-09-29, at
   * `maxInFlight` 1, margin 0 and one in flight there, logged a `hit` that affinity had no part in. On
   * a `skipped`, `true` means a later step — a ceiling, a throughput demotion, a pin, or local-engine
   * contention on an engine the session's prefix could no longer be warm on — put another node first,
   * and `false` that the remembered engine was too busy to qualify. Always `false` on a `miss`.
   */
  qualified: boolean;
  /** The node remembered for this prefix, `'local'` for this one; `null` when nothing was. */
  remembered: string | null;
  /** The remembered node's queue depth at the decision, `null` when it was not a candidate. */
  inFlight: number | null;
  /**
   * The lowest queue depth among the other candidates at the decision — the figure the margin is
   * measured from, so a margin decision can be checked from the row alone. `null` when the remembered
   * node was not a candidate, or was the only one.
   */
  leastLoadedInFlight: number | null;
  /** The `poolPrefixAffinityMaxInFlight` in force, counting the request being placed. */
  maxInFlight: number;
  /** The `poolPrefixAffinityMargin` in force. */
  affinityMargin?: number;
}

/**
 * The slot-awareness half of a routing decision. Node names and counts only.
 */
export interface PoolRoutingSlots {
  /**
   * Candidates whose known queue depth had reached their advertised slots, in ranked order;
   * `'local'` for this node. They were moved behind every candidate with a free slot, not removed,
   * so failover can still reach them.
   */
  demoted: PoolRoutingSlotDemotion[];
  /**
   * `true` when the request was placed on one of those anyway: every candidate was full, every one
   * with a free slot failed first, or a prompt ceiling put every free one behind it. A queued
   * answer beats none.
   */
  overridden: boolean;
}

export interface PoolRoutingSlotDemotion {
  node: string;
  backend: InferenceBackendType;
  /** The queue depth the ranker knew at the decision — the same figure it sorted on. */
  inFlight: number;
  /** The slot count the node advertised. */
  slots: number;
}

/** The local-engine-contention half of a routing decision. Model names, windows and node names only. */
export interface PoolRoutingContention {
  /** The window the request asked for (`options.num_ctx` on a native route); `null` when it named none, so it runs at the engine default. */
  numCtx: number | null;
  /**
   * Local engines that were generating for work this request could not join, in ranked order. Each
   * gave up the local head start and moved behind the candidates after it that were no busier, never
   * removed, so failover can still reach it — unless prefix affinity held it (`overriddenBy`).
   */
  demoted: PoolRoutingContentionDemotion[];
  /** `true` when the request was placed on one of those anyway: nothing it gave way to answered, or it gave way to nothing. */
  overridden: boolean;
}

export interface PoolRoutingContentionDemotion {
  node: string;
  backend: InferenceBackendType;
  /**
   * The generations this Hub had in flight on that engine that the request could not join: another
   * model's at any window, or this model's at a window other than `runsAt` (on Ollama, which reloads
   * per window). Each window is as the engine runs it — the request's `num_ctx`, else the default
   * this node states for the engine — and `null` when it named none and this node states no default.
   */
  busyWith: { model: string; numCtx: number | null }[];
  /** The window this request would have run at there, resolved the same way. */
  runsAt: number | null;
  /** The nodes it was moved behind, in order; empty when it kept its place: every candidate after it was busier, or another step had put them behind it. */
  behind: string[];
  /**
   * `'affinity'` when this engine would have given way but did not, because it holds the request's
   * session prefix and prefix affinity qualified it (see `PoolRoutingAffinity.qualified`): a warm
   * prefix beside another model's turn beats a cold prefill on a node that is merely no busier.
   * `behind` is then empty. `null` whenever contention decided alone — affinity off, standing aside,
   * or remembering another engine; the prefix unable to be warm there, because `busyWith` holds this
   * model at another window or the engine does not show it resident — and when the engine would
   * have kept its place anyway.
   */
  overriddenBy: 'affinity' | null;
}

export interface PoolRoutingSummary {
  recorded: number;
  capacity: number;
  served: number;
  failed: number;
  /**
   * The subset of `failed` that ended because the caller hung up — see `PoolRoutingRecord.clientClosed`.
   * Counted inside `failed`, not beside it: the request did not get an answer, which is what `failed`
   * has always meant, and moving it out would change a number every existing reader compares over time.
   * It is reported separately so that "4 failed" can be read as "4 callers left", which is a caller's
   * patience against this fleet's prefill, not a pool that cannot place work.
   */
  clientClosed: number;
  /**
   * The subset of `failed` an engine refused as a bad request — see `PoolRoutingRecord.requestError`.
   * Inside `failed` and beside it, for `clientClosed`'s reason: "3 failed" reads as a pool that cannot
   * place work, when these are an app sending something no node will run. Outbound rows only, as the
   * field is; a peer's request this node's engine refused is in `failed` with its 4xx `status`. Never
   * a row whose `requestError` has basis `node`: that is the node's output, counted in `outputFaults`.
   */
  requestErrors: number;
  /**
   * The subset of `failed` a node answered 200 for with output that was cut off or degenerate — see
   * `PoolRoutingRecord.requestError` with basis `node`, and `reason` on an inbound row. Inside
   * `failed`, like the two above. core-2's summary read `failed=0` over 167 such rows on 2026-09-29.
   */
  outputFaults: number;
  /** Placed on a candidate and still waiting for its first byte. */
  pending: number;
  /** Records with a non-empty `failedOverFrom`, i.e. requests that a candidate rejected before one answered. */
  failovers: number;
  lastAt: string | null;
  /**
   * Placement time of the oldest row still in the ring. A poller whose cursor is older than this may
   * have missed rows: the ring evicts by placement, silently.
   */
  oldestAt: string | null;
  /** Rows recorded since this process started, evicted or not. `totalRecorded - recorded` is how many the ring has dropped. */
  totalRecorded: number;
  /**
   * Random per process. The log is in memory, so a restart empties it; a poller that sees this change
   * knows its cursor now points into a different log, rather than reading "no new rows" as "no traffic".
   */
  bootId: string;
  /** When this process's log began. */
  startedAt: string;
}

/** One page of the log plus what a poller needs to ask for the next one. */
export interface PoolRoutingQueryResult {
  /** Newest placement first, at most `limit` rows. */
  entries: PoolRoutingRecord[];
  /**
   * How many rows matched `since` before `limit` cut the page. `matched > entries.length` means the
   * page is truncated. With `since`, what was left out is the NEWER changes, and `nextSince` resumes
   * at them; without it, what was left out is older placements, which a caller asking for "the
   * latest" did not want.
   */
  matched: number;
  /**
   * Pass it back as `since`. With `since`, the largest `updatedAt` on this page; without, the largest
   * in the whole ring, so a first call can start tailing from now. `since` is inclusive, so the row
   * carrying it comes back once more; take the newest copy of each `id`. Inclusive because a row can
   * change twice inside one millisecond (settled, then usage attached), and an exclusive cursor would
   * lose the second change. `null` when nothing matched: keep the cursor you had.
   *
   * A full page whose `nextSince` equals the `since` you sent means more than `limit` rows changed in
   * that one millisecond; the cursor cannot move past them until you ask with a larger `limit`.
   */
  nextSince: string | null;
}

/** The latest `updatedAt` among `rows`, or `null` for none. */
function latestUpdatedAt(rows: readonly PoolRoutingRecord[]): string | null {
  let latest: string | null = null;
  for (const row of rows) {
    if (latest === null || Date.parse(row.updatedAt) > Date.parse(latest)) {
      latest = row.updatedAt;
    }
  }
  return latest;
}

/**
 * A bounded, in-memory log of recent pool routing decisions.
 *
 * Nothing else in the module records which node served a request: the proxy copies upstream headers
 * verbatim and adds none of its own, and its failover warnings go to `@nestjs/common` Logger
 * (stdout), not the winston file log — so "read it from the logs" is not something an operator or
 * the UI can actually do. This is the answer to "where did that request go, and did it fail over".
 *
 * In-memory and process-local by design, matching the `ModelRegistryService` precedent: a
 * per-request database write on the inference hot path would cost more than the observability is
 * worth, and a routing decision has no value once the process that made it is gone. `bootId` and
 * `startedAt` exist so that a reader can at least tell a restart apart from a quiet pool.
 */
@Injectable()
export class HubPoolRoutingLogService {
  private readonly entries: PoolRoutingRecord[] = [];
  private readonly capacity = resolveRoutingLogCapacity(process.env.HUB_POOL_ROUTING_LOG_SIZE);
  private readonly bootId = randomUUID();
  private readonly startedAt = new Date().toISOString();
  private totalRecorded = 0;

  /** Append a finished row. Returns the stored row, so a caller can answer with its `id`. */
  record(entry: PoolRoutingRecordInput): PoolRoutingRecord {
    const row: PoolRoutingRecord = {
      stream: null,
      bodyBytes: null,
      budgetMs: null,
      // Defaulted rather than required of every caller: a request ends this way at exactly one
      // place in the proxy, and the other dozen record sites should not have to say "not that".
      clientClosed: false,
      // Likewise: set only where the proxy settles a row on an engine's verdict about the request.
      requestError: null,
      attempts: [],
      // Set by the proxy only when it sends a request to this node's engine past a refused load.
      localLoadRefused: null,
      reason: null,
      totalMs: null,
      ...entry,
      id: entry.id ?? randomUUID(),
      updatedAt: new Date().toISOString(),
    };
    this.entries.push(row);
    this.totalRecorded += 1;
    if (this.entries.length > this.capacity) {
      this.entries.splice(0, this.entries.length - this.capacity);
    }
    return row;
  }

  /**
   * Record a request the moment it is placed, as `pending`, and hand back the row so the proxy can
   * keep it current through failovers and settle it when headers arrive. The row is the same object
   * the ring holds, so every later `list()` reflects the update without a second entry — a request
   * that fails over three times is still one line, as before. If the ring has already evicted the
   * row by the time it settles, the mutation is harmless.
   */
  open(entry: Omit<PoolRoutingRecordInput, 'outcome' | 'status' | 'durationMs' | 'usage'>): PoolRoutingRecord {
    return this.record({ ...entry, outcome: 'pending', status: null, durationMs: null, usage: null });
  }

  /**
   * Change a row that is still `pending` — the proxy moving it to its next candidate. Through here
   * rather than `Object.assign` on the row so `updatedAt` moves with it: a poller watching a long
   * failover walk sees each hop, not just the last.
   */
  update(row: PoolRoutingRecord, patch: Partial<Omit<PoolRoutingRecord, 'id' | 'updatedAt'>>): void {
    Object.assign(row, patch);
    row.updatedAt = new Date().toISOString();
  }

  /** Move a row out of `pending`. Fields not given keep what the placement wrote. */
  settle(row: PoolRoutingRecord, patch: Partial<Omit<PoolRoutingRecord, 'id' | 'updatedAt'>> & { outcome: 'served' | 'failed' }): void {
    this.update(row, patch);
  }

  /**
   * Attach token usage once the backend's response finishes, well after `settle()` already
   * recorded the outcome at headers time. Same object-reference mutation as `settle()`, and the
   * same tolerance for a row the ring has already evicted — a slow generation can outlive its own
   * row's place in the buffer, and that is not a bug in this method.
   */
  attachUsage(row: PoolRoutingRecord, usage: PoolRoutingUsage): void {
    this.update(row, { usage });
  }

  /** Newest first, so a UI showing only the first page shows the most recent decisions. */
  list(limit = ROUTING_LOG_CAPACITY): PoolRoutingRecord[] {
    return this.query({ limit }).entries;
  }

  /**
   * A page of the log, optionally only the rows placed or changed at or after `since`.
   *
   * `since` is compared as a time, not as a string, so a caller may send any ISO form (an offset
   * rather than `Z`, no milliseconds). An unparseable `since` is rejected by the DTO before this runs.
   */
  query(options: { limit?: number; since?: string } = {}): PoolRoutingQueryResult {
    const limit = options.limit ?? ROUTING_LOG_CAPACITY;
    if (options.since === undefined) {
      return { entries: this.entries.slice(-limit).reverse(), matched: this.entries.length, nextSince: latestUpdatedAt(this.entries) };
    }
    const sinceMs = Date.parse(options.since);
    const matching = this.entries.filter((entry) => Date.parse(entry.updatedAt) >= sinceMs);
    // A cursor page that `limit` cuts keeps the OLDEST changes and leaves the newer ones for the next
    // call. Cutting by newest placement, as the page without a cursor does, and then handing back the
    // newest `updatedAt` of everything matched, made a poller that follows `nextSince` skip every row
    // the cut dropped: a burst of 500 rows between two `limit=200` polls lost 300 of them, while
    // `matched` said 500 and nothing else did. Stable sort, so rows that changed in the same
    // millisecond keep placement order and the ones past the cut come back next time (`since` is
    // inclusive).
    let page = matching;
    if (matching.length > limit) {
      const kept = new Set([...matching].sort((a, b) => Date.parse(a.updatedAt) - Date.parse(b.updatedAt)).slice(0, limit));
      page = matching.filter((entry) => kept.has(entry));
    }
    return { entries: [...page].reverse(), matched: matching.length, nextSince: latestUpdatedAt(page) };
  }

  summary(): PoolRoutingSummary {
    let served = 0;
    let pending = 0;
    let failovers = 0;
    let clientClosed = 0;
    let requestErrors = 0;
    let outputFaults = 0;
    for (const entry of this.entries) {
      if (entry.outcome === 'served') served += 1;
      if (entry.outcome === 'pending') pending += 1;
      if (entry.failedOverFrom.length > 0) failovers += 1;
      if (entry.clientClosed) clientClosed += 1;
      if (blamesRequest(entry.requestError)) requestErrors += 1;
      if (entry.outcome === 'failed' && isOutputFault(entry)) outputFaults += 1;
    }
    return {
      recorded: this.entries.length,
      capacity: this.capacity,
      served,
      failed: this.entries.length - served - pending,
      clientClosed,
      requestErrors,
      outputFaults,
      pending,
      failovers,
      lastAt: this.entries[this.entries.length - 1]?.at ?? null,
      oldestAt: this.entries[0]?.at ?? null,
      totalRecorded: this.totalRecorded,
      bootId: this.bootId,
      startedAt: this.startedAt,
    };
  }
}
