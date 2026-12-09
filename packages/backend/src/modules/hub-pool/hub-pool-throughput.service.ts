import { Injectable } from '@nestjs/common';
import { INFERENCE_BACKEND_TYPES, type InferenceBackendType } from '@ci-hub/common/types';
import { canonicalModelId } from '@/common/helpers/hub-pool';
import type { PoolDecodeEstimate, PoolPrefillEstimate, PoolThroughputEstimate } from './hub-pool.types';
import type { PromptRead } from './response-usage-tap';

/**
 * How fast each engine has read prompts and written tokens, per (node, backend, model), for
 * throughput-aware placement.
 *
 * Queue depth and hardware tier cannot tell a GPU node from one serving the same model on CPU, and
 * for a long prompt that is the whole difference. Measured on the fleet, 2026-09-17, with
 * `qwen3-coder:30b`: core-6 (GPU) prefilled a 184 KB (~48k-token) streamed turn at ~496 tok/s and
 * answered in 268 s; fzzy (CPU, `size_vram` 0) read a 10.6k-token turn at ~123 tok/s but produced no
 * first byte for a ~46k-token one inside its 922 s budget, because CPU attention cost grows with the
 * context. Earlier, `qwen3.6:27b` prefilled at ~300 tok/s on GPU nodes and 27–37 tok/s on fzzy and
 * core-7.
 *
 * The evidence is kept pessimistically, because the mistake this exists to avoid costs a whole
 * budget (15 minutes for that turn) while the opposite mistake costs a reorder:
 *
 * - **By prompt size.** A prefill rate is a rate at a size, so evidence sits in bands that double
 *   from {@link THROUGHPUT_MIN_PROMPT_TOKENS}, and a band's point is applied to prompts of that size
 *   and larger only. A node too slow for a smaller prompt is too slow for a larger one; a larger
 *   prompt's rate says little about a smaller one. Reading a smaller measurement forward costs a
 *   growth factor — see {@link MAX_PREFILL_GROWTH}.
 * - **Slower evidence wins at once.** Most agent turns share a cached prefix with the previous one
 *   and reach their first byte in seconds. Averaged in, they would make a CPU node look fast between
 *   the cold turns that time out. So a band keeps its slowest standing evidence and the latest faster
 *   sample apart. The slow evidence holds outright for {@link THROUGHPUT_HOLD_MS}, then gives way to
 *   the faster sample as it decays — however many fast samples arrive. Everything is forgotten after
 *   {@link THROUGHPUT_FORGET_AFTER_MS}, which is also how a demoted node gets tried again.
 * - **Missed deadlines count.** A request that ran out of its budget with no first byte carries no
 *   usage frame, and it is exactly the failure placement exists to avoid repeating, so it is recorded
 *   as "at least this slow".
 * - **A cache hit is not a read.** When the engine says how much of the prompt it reused, a turn's time
 *   is charged to the part it read, and a turn that read fewer than {@link PREFILL_MIN_READ_TOKENS} is
 *   not evidence at all — see {@link promptReadShare}. Keeping the slow evidence apart bounds how long a
 *   cache hit can hide a slow read, not whether it can: once the slow evidence is forgotten a band reads
 *   as its latest faster sample alone, and a node whose only samples were cache hits timed against the
 *   whole prompt reads as fast as the cache. That is what would put a turn read cold on a CPU node
 *   because it answered warm turns in milliseconds. The threshold is a count of tokens read, not a share
 *   of the prompt, so the appends that make up an agent session keep the node that serves it measured.
 *   An engine that does not say keeps being timed as before.
 *
 * Rates are in estimated tokens (`bytes / 4` of the forwarded body), the unit the budget is sized in.
 * In memory and process-local, like the load counter and the routing log: a restart forgets it.
 */

/**
 * The smallest prompt that counts as prefill evidence, and that placement judges. Below it a wait is
 * mostly fixed cost (a cold model load, the hop), and the 300 s minimum budget is only missed below
 * ~14 tok/s, which no measured fleet node is.
 */
export const THROUGHPUT_MIN_PROMPT_TOKENS = 4096;
/** Size bands double from {@link THROUGHPUT_MIN_PROMPT_TOKENS}; the last one (~524k and up) is open-ended. */
export const THROUGHPUT_PREFILL_BANDS = 8;
/**
 * How long slow evidence is believed outright. It has to hold rather than decay from the first second
 * because a missed deadline is recorded AT its budget — it is a lower bound — so any blending at all
 * would read it back as just inside the budget it missed.
 */
export const THROUGHPUT_HOLD_MS = 30 * 60_000;
/**
 * After the hold, how fast evidence loses its weight. Short on purpose: Ollama decides at load time how
 * much of a model fits in free VRAM, so the same model on the same node can be CPU-bound now and on
 * the GPU after something else unloads.
 */
export const THROUGHPUT_HALF_LIFE_MS = 30 * 60_000;
/** After this, evidence is gone and the node is unmeasured again for that band. */
export const THROUGHPUT_FORGET_AFTER_MS = THROUGHPUT_HOLD_MS + 3 * THROUGHPUT_HALF_LIFE_MS;
/**
 * The most a per-token prefill cost is assumed to grow when a measurement is read forward to a larger
 * prompt, and the whole reason the FIRST long turn can be placed correctly rather than after a miss.
 *
 * Per-token cost rises with the context, because attention is quadratic in the prompt: cost per token
 * grows in proportion to the prompt in the worst case, which is where CPU-served models live. So a
 * measurement at `n` predicts `N` at `min(N / n, MAX_PREFILL_GROWTH)` times its per-token cost — the
 * physical worst case, refusing to extrapolate more than threefold however much further the prompt is.
 *
 * Both halves come from the fleet, 2026-09-17. fzzy serves `qwen3-coder:30b` on CPU: measured at
 * ~123 tok/s on a 10.6k-token turn, it could not start a ~46k-token one inside 922 s, so its per-token
 * cost more than doubled over 4.3x the prompt. The cap is what keeps that inference off GPU nodes,
 * where the same curve is nearly flat — beta-max's `qwen3.6:27b` fell only from 192 to 157 tok/s over
 * 47k tokens. The rule this produces: a node is demoted for a much larger prompt when it was measured
 * below about 150 tok/s, three times the 50 tok/s floor the budget is sized from. Every GPU node
 * measured on this fleet is above that (157-496 tok/s, and higher at the short prompts this reads
 * forward from); every CPU-served one is below it.
 */
export const MAX_PREFILL_GROWTH = 3;

/**
 * The smallest prompt for which a peer engine with no applicable measurement gives way to one measured
 * to meet the budget — see `applyThroughputPlacement`. Below it an unmeasured engine keeps the place
 * the ranker gave it, which is how it gets measured at all.
 *
 * Exploring buys the same thing at any size in the first band, because a point there is read forward
 * to every larger prompt (see {@link predictPrefill}), and costs a first byte in proportion to the
 * prompt. So it is kept to the smallest prompts that measure anything: the lower half of that band,
 * from {@link THROUGHPUT_MIN_PROMPT_TOKENS}. That leaves agent traffic a window to measure a node in,
 * while holding what one exploration costs an engine that turns out to read on CPU (27–45 tok/s on
 * this fleet) to ~135–230 s. The upper half is where the turn that showed the cost landed. Fleet,
 * 2026-09-29: a 7,731-token opencode turn went to core-7, which nothing had timed, and waited 169.8 s
 * for its first byte from an engine reading the prompt on CPU, while the GPU peers ranked beside it,
 * measured and idle, were predicted at ~32–36 s.
 */
export const UNMEASURED_DEFER_MIN_PROMPT_TOKENS = 6144;

/**
 * How many times slower than another candidate the one placed first must be predicted to be before
 * the faster one goes ahead of it — see `applySlowerPlacement`. `HUB_POOL_SLOWER_PLACEMENT_RATIO`
 * overrides it.
 *
 * Meeting the budget is a low bar: the budget is sized from a 50 tok/s floor so that a GPU node
 * working through a large prompt is never mistaken for a dead one, and a CPU node can clear it too.
 * On the fleet re-bank of 2026-09-30 core-7, reading on CPU, was placed first for a 35,809-token
 * OpenClaw turn at a predicted 162,910 ms while beta-1 was predicted at 22,080 ms (7.4x faster),
 * beta-max at 34,651 ms and beta-red at 38,973 ms, all as idle. GPU nodes on this fleet measured
 * 157–496 tok/s and CPU-served ones 27–45, so a CPU read is 3.5–18x a GPU one, while two GPU nodes
 * are three times apart only at the two ends of their range. Three therefore catches the CPU case
 * and leaves the ranker's order among GPU nodes that are merely faster than each other.
 */
export const SLOWER_PLACEMENT_RATIO = 3;

/**
 * How much longer, in milliseconds, the first candidate must be predicted to take than the faster
 * one, as well as {@link SLOWER_PLACEMENT_RATIO} times as long — see `applySlowerPlacement`.
 * `HUB_POOL_SLOWER_PLACEMENT_FLOOR_MS` overrides it.
 *
 * A ratio alone would move a turn over seconds: 6 s against 2 s is three times as long. A prediction
 * is of a cold read, and most agent turns share a cached prefix with the turn before and answer in
 * seconds on the node that read it, so a move is worth making only when the cold read it avoids is
 * long enough to outweigh giving up the ranker's choice, which carries the local head start. Twenty
 * seconds is under half of what the Hermes turn of 2026-09-30 lost on core-7: 54,854 ms predicted,
 * 57 s to its first byte, against beta-1's 8,959 ms.
 */
export const SLOWER_PLACEMENT_FLOOR_MS = 20_000;

/**
 * How many more requests in flight than the first candidate a faster one may have and still go ahead
 * of it — see `applySlowerPlacement` — and only when its node advertises a slot free for the request.
 * One lets the rule act where the ranker put a CPU node first because the faster node has a single
 * request in flight that it can serve beside this one. Without a free slot that is a bet that the
 * request is nearly done, and on this fleet's `-np 1` engines it can be a whole turn, ~300 s for a
 * large one: two large turns in a row would both go to the one fast node, the second queued behind the
 * first, while the slower node sat idle. So a node that states no slot count, or whose slots its queue
 * already fills, goes ahead only when it is no busier. More than one is a queue, and queue depth stays
 * the ranker's to judge.
 *
 * A free slot is only as good as the statement it is read from. `ollamaSlots` is what the operator
 * says the daemon runs, not a probe, and Ollama 0.34 forces a single slot for some model lineages
 * whatever `OLLAMA_NUM_PARALLEL` says (see `inference-ollama-slots.ts`). On a node stated at four slots
 * serving such a model, one request in flight reads as a slot free, and the turn can still wait behind
 * a whole turn. Slot placement reads the same statement and has the same limit.
 *
 * Counted from the node the ranker put first, not from whichever node the last move put there, so
 * moves cannot add up: after one move put a node one request busier first, a second must not put one
 * two busier there.
 */
export const SLOWER_PLACEMENT_MAX_EXTRA_IN_FLIGHT = 1;

/**
 * What placement assumes about a peer engine it has no applicable measurement for, from the one hint
 * about its hardware a peer advertises (`hardwareTier`).
 *
 * - `cpu-only`: the node says inference has no GPU to use — `cpu-only`, or `insufficient`, which is
 *   the same with less memory. Its prefill is a CPU's, 27–45 tok/s on this fleet against 157–496 on
 *   GPU, so among the unmeasured candidates that give way it goes last.
 * - `unknown`: everything else. A GPU tier is not read as fast: core-7 and fzzy advertised `high` in
 *   the fleet capture of 2026-09-27, yet their Ollama reads prompts on CPU because a vLLM container of
 *   their own holds the GPU. A tier says what the machine has, not where the engine put the model.
 *
 * A hint orders the unmeasured candidates that give way; it never decides whether one is explored,
 * because it can be wrong in both directions — beta-nas advertised `cpu-only` with a working GPU
 * until the tier learned to read the host's driver.
 */
export type UnmeasuredPrior = 'unknown' | 'cpu-only';

/** The prior for a peer that advertised `hardwareTier`. The value is the peer's to write, so anything unrecognised is `unknown`. */
export function unmeasuredPriorOf(hardwareTier: unknown): UnmeasuredPrior {
  return hardwareTier === 'cpu-only' || hardwareTier === 'insufficient' ? 'cpu-only' : 'unknown';
}

/**
 * The fewest prompt tokens an engine must have read itself, rather than taken from its prompt cache,
 * for the time a turn took to count as prefill evidence — see {@link promptReadShare}.
 *
 * A turn that read a handful of tokens times fixed costs, not the hardware: a batch far from full, the
 * first token, and for a turn timed to its first byte, the hop. The probe behind
 * `extractPromptReadFromParsedJson` repeated a 7,615-token prompt and read 1 token of it in 19 ms. From
 * a thousand tokens on, what the engine read is a rate for this hardware at this context: on the same
 * Ollama 0.34.4, a turn appended to an 11,820-token history read 1,484 tokens in 427 ms. That rate is
 * pessimistic, because the tokens read are the end of the prompt, where attention costs the most per
 * token, and some fixed cost is still in it. Pessimistic is the safe side: it reads a CPU node slower,
 * never faster, than a cold read would.
 *
 * A count and not a share of the prompt, because agent traffic is nearly all appends: each turn adds a
 * few hundred to a few thousand tokens to a history the engine holds, and a new session of the same
 * agent shares its system and tool prefix. Requiring half the prompt read dropped every one of those
 * turns, so a GPU node serving a long session recorded nothing. Once its cold read was forgotten
 * ({@link THROUGHPUT_FORGET_AFTER_MS}) it was unmeasured, and for a new large turn it gave way to a CPU
 * node whose cold reads were recent: the core-7 placement `applySlowerPlacement` exists to undo, which
 * that rule cannot undo, since it never moves an unmeasured node forward. A node whose turns all read
 * fewer than this, a session of one-line messages on a warm cache, still records nothing, and once its
 * older evidence is forgotten it gives way as any unmeasured node does.
 */
export const PREFILL_MIN_READ_TOKENS = THROUGHPUT_MIN_PROMPT_TOKENS / 4;

/**
 * The share of a prompt of `estimatedTokens` that the engine read rather than reused, from what it said
 * about it (see `extractPromptReadFromParsedJson`): the share of the prompt a turn's time is charged
 * to. `null` when the engine read fewer than {@link PREFILL_MIN_READ_TOKENS} itself, and the turn is
 * not evidence. `1` when it said nothing, so an engine that does not report its cache is timed exactly
 * as before.
 *
 * With both counts the share is the engine's own `evaluated / (evaluated + cached)`, in its own tokens,
 * and the pool's estimate does not enter into it. That matters because the estimate is `bytes / 4` of
 * the forwarded JSON and the engine counts after its template and tokenizer: the same probe was 5,033
 * estimated tokens and 7,615 real ones. With only the part read (a llama-server that predates
 * `cache_n`), it is the part read against the estimate, capped at the whole prompt. A prompt the
 * estimate overcounts, such as base64 images or heavily escaped tool JSON, then comes out partly read
 * even when it was read cold, which charges its time to fewer tokens: slower, the safe side, and still
 * evidence.
 */
export function promptReadShare(read: PromptRead | null | undefined, estimatedTokens: number): number | null {
  if (!read) {
    return 1;
  }
  if (read.evaluated < PREFILL_MIN_READ_TOKENS) {
    return null;
  }
  if (read.cached !== null) {
    return read.evaluated / (read.evaluated + read.cached);
  }
  return estimatedTokens > 0 ? Math.min(1, read.evaluated / estimatedTokens) : 1;
}

/** How many (backend, model) entries a node advertises, and how many of a peer's a reader accepts. */
export const MAX_ADVERTISED_THROUGHPUT = 32;

const MIN_DECODE_TOKENS = 32;
const MIN_DECODE_MS = 500;
const MAX_TRACKED = 512;
const MAX_MODEL_LENGTH = 256;
const MAX_PROMPT_TOKENS = 2 ** 24;
const MAX_TOKENS_PER_SEC = 1_000_000;

export type ThroughputSource = 'observed' | 'advertised';

/** Which engine, on which node, serving which model. `nodeKey` is `local` or a peer row id. */
export interface ThroughputTarget {
  nodeKey: string;
  backend: InferenceBackendType;
  model: string;
}

/** One piece of prefill evidence, or a band's effective reading of it. `at` is this process's clock. */
export interface PrefillPoint {
  msPerToken: number;
  promptTokens: number;
  deadline: boolean;
  at: number;
}

/** What a band remembers: its slowest standing evidence, and the latest faster sample since. */
export interface PrefillBandEvidence {
  slow: PrefillPoint;
  recent: PrefillPoint | null;
}

export interface SourcedPrefillPoint extends PrefillPoint {
  source: ThroughputSource;
}

/** A decayed mean: `tokensPerSecSum / weight`, both decayed together. */
export interface DecodeMean {
  weight: number;
  tokensPerSecSum: number;
  at: number;
}

export interface PrefillPrediction {
  /** Estimated time to the first byte, grown from the measured size to the requested one. A lower bound on it for a deadline point. */
  predictedMs: number;
  /** The rate as MEASURED, before any growth, so the figure can be compared with an engine's own log. */
  tokensPerSec: number;
  /** The prompt size that measurement was taken at. */
  fromPromptTokens: number;
  /** `true` when the prediction reads a smaller measurement forward: {@link MAX_PREFILL_GROWTH} applied. */
  extrapolated: boolean;
  deadline: boolean;
  source: ThroughputSource;
}

/** The band a prompt of `estimatedTokens` falls in, or `null` below the smallest one. */
export function prefillBand(estimatedTokens: number): number | null {
  if (!Number.isFinite(estimatedTokens) || estimatedTokens < THROUGHPUT_MIN_PROMPT_TOKENS) {
    return null;
  }
  return Math.min(THROUGHPUT_PREFILL_BANDS - 1, Math.floor(Math.log2(estimatedTokens / THROUGHPUT_MIN_PROMPT_TOKENS)));
}

export function prefillBandFloor(band: number): number {
  return THROUGHPUT_MIN_PROMPT_TOKENS * 2 ** band;
}

/** How much slow prefill evidence still counts: all of it through {@link THROUGHPUT_HOLD_MS}, then halving every {@link THROUGHPUT_HALF_LIFE_MS}. */
export function evidenceWeight(at: number, now: number): number {
  return 0.5 ** (Math.max(0, now - at - THROUGHPUT_HOLD_MS) / THROUGHPUT_HALF_LIFE_MS);
}

export function isForgotten(at: number, now: number): boolean {
  return now - at >= THROUGHPUT_FORGET_AFTER_MS;
}

/**
 * Fold a new sample into a band. Evidence at least as slow as the band currently reads replaces it
 * outright. A faster sample only becomes `recent`, replacing any earlier one, so ten cache-hit turns
 * weigh exactly what the last of them does.
 */
export function mergePrefillEvidence(stored: PrefillBandEvidence | undefined, next: PrefillPoint, now: number): PrefillBandEvidence {
  const current = stored ? effectivePrefillPoint(stored, now) : null;
  if (!stored || !current || next.msPerToken >= current.msPerToken) {
    return { slow: next, recent: null };
  }
  return { slow: stored.slow, recent: next };
}

/**
 * What a band reads as now: the slow evidence, blended toward `recent` by how far it has decayed —
 * all of it through the hold, half one half-life later — then `recent` alone once the slow evidence
 * is forgotten, and nothing once both are. The point keeps the slow evidence's size, flag and age, since
 * that is what it mostly still describes.
 */
export function effectivePrefillPoint(evidence: PrefillBandEvidence, now: number): PrefillPoint | null {
  const { slow, recent } = evidence;
  const liveRecent = recent && !isForgotten(recent.at, now) ? recent : null;
  if (isForgotten(slow.at, now)) {
    return liveRecent;
  }
  if (!liveRecent) {
    return slow;
  }
  const weight = evidenceWeight(slow.at, now);
  return { ...slow, msPerToken: weight * slow.msPerToken + (1 - weight) * liveRecent.msPerToken };
}

export function mergeDecode(stored: DecodeMean | undefined, tokensPerSec: number, now: number): DecodeMean {
  if (!stored || isForgotten(stored.at, now)) {
    return { weight: 1, tokensPerSecSum: tokensPerSec, at: now };
  }
  // A mean, not a bound, so it decays from the first second: no hold.
  const decay = 0.5 ** (Math.max(0, now - stored.at) / THROUGHPUT_HALF_LIFE_MS);
  return { weight: stored.weight * decay + 1, tokensPerSecSum: stored.tokensPerSecSum * decay + tokensPerSec, at: now };
}

/**
 * The time to a first byte for a prompt of `estimatedTokens`, or `null` when nothing applies —
 * unmeasured, which placement treats as neither fast nor slow.
 *
 * Two readings of the live evidence, and the slower wins:
 *
 * 1. **The floor.** The slowest point measured at this size or smaller, flat. Per-token cost never
 *    falls as a prompt grows, so a node already this slow on a smaller prompt is at least this slow
 *    here. This is a bound, not a guess.
 * 2. **The reading-forward.** The measurement nearest the requested size, its per-token cost grown by
 *    how much further the prompt is (see {@link MAX_PREFILL_GROWTH}). This is what lets the FIRST long
 *    turn be placed on a node that can answer it, instead of after one has run out of its budget.
 *
 * Only the nearest measurement is ever grown. Growing every point would let a small, slow reading
 * dominate a large, direct one, and would turn each new measurement into a wilder extrapolation
 * rather than a better-supported one — the opposite of what more evidence should do.
 */
export function predictPrefill(points: readonly SourcedPrefillPoint[], estimatedTokens: number, now: number): PrefillPrediction | null {
  const band = prefillBand(estimatedTokens);
  if (band === null) {
    return null;
  }
  let slowest: SourcedPrefillPoint | null = null;
  let nearest: SourcedPrefillPoint | null = null;
  for (const point of points) {
    const pointBand = prefillBand(point.promptTokens);
    if (pointBand === null || pointBand > band || isForgotten(point.at, now)) {
      continue;
    }
    if (!slowest || point.msPerToken > slowest.msPerToken || (point.msPerToken === slowest.msPerToken && point.deadline && !slowest.deadline)) {
      slowest = point;
    }
    // Nearest from below, and the slower of two at the same size: the best-supported reading.
    if (
      !nearest ||
      point.promptTokens > nearest.promptTokens ||
      (point.promptTokens === nearest.promptTokens && point.msPerToken > nearest.msPerToken)
    ) {
      nearest = point;
    }
  }
  if (!slowest || !nearest) {
    return null;
  }
  // At or below the measured size there is nothing to read forward, so this is 1 and the floor stands.
  const growth = Math.min(Math.max(estimatedTokens / nearest.promptTokens, 1), MAX_PREFILL_GROWTH);
  const grownMsPerToken = nearest.msPerToken * growth;
  const extrapolated = grownMsPerToken > slowest.msPerToken;
  const binding = extrapolated ? nearest : slowest;
  return {
    // Whole milliseconds, so a deadline point replayed at its own size lands exactly on its budget
    // rather than a float's width either side of it.
    predictedMs: Math.round(estimatedTokens * Math.max(grownMsPerToken, slowest.msPerToken)),
    tokensPerSec: floorTenth(1000 / binding.msPerToken),
    fromPromptTokens: binding.promptTokens,
    extrapolated: extrapolated && growth > 1,
    deadline: binding.deadline,
    source: binding.source,
  };
}

/**
 * Whether a prediction says the node will not reach a first byte within `budgetMs`. A deadline point
 * is a strict lower bound — that request had not started answering when its budget ran out — so
 * reaching the budget exactly already counts as missing it.
 */
export function missesBudget(prediction: PrefillPrediction, budgetMs: number): boolean {
  return prediction.deadline ? prediction.predictedMs >= budgetMs : prediction.predictedMs > budgetMs;
}

/** An advertised or reported estimate turned back into points for {@link predictPrefill}. */
export function prefillPointsOf(estimate: PoolThroughputEstimate, source: ThroughputSource, now: number): SourcedPrefillPoint[] {
  return estimate.prefill.map((point) => ({
    msPerToken: 1000 / point.tokensPerSec,
    promptTokens: point.promptTokens,
    deadline: point.deadline,
    at: now - point.ageMs,
    source,
  }));
}

/**
 * A peer's `throughput` capability as this build will believe it. The jsonb is the peer's to write,
 * so anything malformed is dropped rather than guessed at, band edges are recomputed from the prompt
 * size rather than taken from the wire, and the snapshot's own age is added so evidence ages on our
 * clock between polls.
 *
 * There is no anti-gaming concern that needs more than this: an advertised rate is only ever combined
 * with what this node timed itself by taking the slower, so a peer can make itself look slow (which
 * `acceptingWork: false` already allows) but not faster than it was timed here. A peer this node has
 * not timed can, by advertising a rate, count as measured, and so be placed ahead of the unmeasured
 * peers the ranker scored the same for a large prompt — never ahead of an idler one; that is the trust
 * its self-reported queue depth already carries in the ranker.
 */
export function readAdvertisedThroughput(raw: unknown, snapshotAgeMs: number): PoolThroughputEstimate[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const extraAgeMs = Number.isFinite(snapshotAgeMs) ? Math.max(0, snapshotAgeMs) : THROUGHPUT_FORGET_AFTER_MS;
  const estimates: PoolThroughputEstimate[] = [];
  for (const item of raw.slice(0, MAX_ADVERTISED_THROUGHPUT)) {
    if (!isRecord(item)) continue;
    const { model, backend } = item;
    if (typeof model !== 'string' || model.length === 0 || model.length > MAX_MODEL_LENGTH) continue;
    if (!(INFERENCE_BACKEND_TYPES as readonly unknown[]).includes(backend)) continue;
    const bands = new Map<number, PoolPrefillEstimate>();
    for (const rawPoint of Array.isArray(item.prefill) ? item.prefill.slice(0, THROUGHPUT_PREFILL_BANDS) : []) {
      const point = readPrefillPoint(rawPoint, extraAgeMs);
      if (!point) continue;
      const band = prefillBand(point.promptTokens) as number;
      const existing = bands.get(band);
      if (!existing || point.tokensPerSec < existing.tokensPerSec) {
        bands.set(band, point);
      }
    }
    const decode = readDecode(item.decode, extraAgeMs);
    if (bands.size === 0 && decode === null) continue;
    estimates.push({
      model,
      backend: backend as InferenceBackendType,
      prefill: [...bands.entries()].sort(([a], [b]) => a - b).map(([, point]) => point),
      decode,
    });
  }
  return estimates;
}

function readPrefillPoint(raw: unknown, extraAgeMs: number): PoolPrefillEstimate | null {
  if (!isRecord(raw)) return null;
  const { promptTokens, tokensPerSec, ageMs } = raw;
  if (typeof promptTokens !== 'number' || !Number.isInteger(promptTokens) || promptTokens > MAX_PROMPT_TOKENS) return null;
  const band = prefillBand(promptTokens);
  if (band === null || !isRate(tokensPerSec) || !isAge(ageMs)) return null;
  const age = ageMs + extraAgeMs;
  if (age >= THROUGHPUT_FORGET_AFTER_MS) return null;
  return { fromTokens: prefillBandFloor(band), promptTokens, tokensPerSec, deadline: raw.deadline === true, ageMs: Math.round(age) };
}

function readDecode(raw: unknown, extraAgeMs: number): PoolDecodeEstimate | null {
  if (!isRecord(raw) || !isRate(raw.tokensPerSec) || !isAge(raw.ageMs)) return null;
  const age = raw.ageMs + extraAgeMs;
  return age >= THROUGHPUT_FORGET_AFTER_MS ? null : { tokensPerSec: raw.tokensPerSec, ageMs: Math.round(age) };
}

function isRate(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 && value <= MAX_TOKENS_PER_SEC;
}

function isAge(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Rounded down, so a rate that crossed the wire can only read slower than the one measured. The epsilon absorbs `1000 / (1000 / x)`. */
function floorTenth(value: number): number {
  return Math.floor(value * 10 + 1e-9) / 10;
}

interface TrackedThroughput {
  target: ThroughputTarget;
  prefill: (PrefillBandEvidence | undefined)[];
  decode: DecodeMean | undefined;
}

@Injectable()
export class HubPoolThroughputService {
  /** Insertion order is recency order: every write re-inserts, so the first key is the one to evict. */
  private readonly tracked = new Map<string, TrackedThroughput>();

  /**
   * A prompt of `promptTokens` reached its first byte after `ms` — or, with `deadline`, had not after
   * `ms`. `read` is what the engine said about its prompt cache, if anything: a sample whose engine read
   * fewer than {@link PREFILL_MIN_READ_TOKENS} itself is dropped, and the time of any other is charged
   * to the part it read — see {@link promptReadShare}. The band stays the whole prompt's, since the
   * part read was read at that context.
   */
  recordPrefill(
    target: ThroughputTarget,
    sample: { promptTokens: number; ms: number; deadline: boolean; read?: PromptRead | null },
    now = Date.now(),
  ): void {
    const band = prefillBand(sample.promptTokens);
    if (band === null || !Number.isFinite(sample.ms) || sample.ms <= 0) {
      return;
    }
    // A missed deadline produced no answer, so no engine said anything about its cache: it stands whole.
    const share = sample.deadline ? 1 : promptReadShare(sample.read, sample.promptTokens);
    if (share === null) {
      return;
    }
    const entry = this.touch(target, now);
    entry.prefill[band] = mergePrefillEvidence(
      entry.prefill[band],
      { msPerToken: sample.ms / (sample.promptTokens * share), promptTokens: sample.promptTokens, deadline: sample.deadline, at: now },
      now,
    );
  }

  /** `tokens` engine tokens were generated over `ms`. Too short a generation measures scheduling, not decode, and is ignored. */
  recordDecode(target: ThroughputTarget, sample: { tokens: number; ms: number }, now = Date.now()): void {
    if (!Number.isFinite(sample.tokens) || !Number.isFinite(sample.ms) || sample.tokens < MIN_DECODE_TOKENS || sample.ms < MIN_DECODE_MS) {
      return;
    }
    const entry = this.touch(target, now);
    entry.decode = mergeDecode(entry.decode, (sample.tokens / sample.ms) * 1000, now);
  }

  /** Live prefill points this node has timed for one engine and model. */
  prefillPoints(target: ThroughputTarget, now = Date.now()): SourcedPrefillPoint[] {
    const entry = this.tracked.get(keyOf(target));
    if (!entry) {
      return [];
    }
    return entry.prefill.flatMap((evidence) => {
      const point = evidence ? effectivePrefillPoint(evidence, now) : null;
      return point ? [{ ...point, source: 'observed' as const }] : [];
    });
  }

  /** Everything timed for one node, as status and the capability advert report it. Newest-touched first, capped at {@link MAX_ADVERTISED_THROUGHPUT}. */
  estimatesFor(nodeKey: string, now = Date.now()): PoolThroughputEstimate[] {
    const estimates: PoolThroughputEstimate[] = [];
    for (const entry of [...this.tracked.values()].reverse()) {
      if (entry.target.nodeKey !== nodeKey) continue;
      const estimate = describe(entry, now);
      if (estimate) estimates.push(estimate);
      if (estimates.length === MAX_ADVERTISED_THROUGHPUT) break;
    }
    return estimates;
  }

  /**
   * The generation rate of the model this node last timed, for display. Unlike
   * {@link estimatesFor} it does not forget with age: a rate is a fact about the hardware that a quiet
   * afternoon does not change, and nothing is placed on this one.
   */
  latestDecode(nodeKey: string): { model: string; tokensPerSec: number } | null {
    let latest: { model: string; decode: DecodeMean } | null = null;
    for (const { target, decode } of this.tracked.values()) {
      if (target.nodeKey === nodeKey && decode && (!latest || decode.at >= latest.decode.at)) {
        latest = { model: target.model, decode };
      }
    }
    return latest && { model: latest.model, tokensPerSec: floorTenth(latest.decode.tokensPerSecSum / latest.decode.weight) };
  }

  private touch(target: ThroughputTarget, now: number): TrackedThroughput {
    const key = keyOf(target);
    const existing = this.tracked.get(key);
    if (existing) {
      this.tracked.delete(key);
      this.tracked.set(key, existing);
      return existing;
    }
    // Room is made before the new entry goes in, so eviction can never pick the one being written.
    if (this.tracked.size >= MAX_TRACKED) {
      this.evict(now);
    }
    const entry: TrackedThroughput = { target: { ...target, model: canonicalModelId(target.model) }, prefill: [], decode: undefined };
    this.tracked.set(key, entry);
    return entry;
  }

  /** Dead entries first (an unpaired peer's, a model no longer served), then the least recently measured. */
  private evict(now: number): void {
    for (const [key, entry] of this.tracked) {
      if (!describe(entry, now)) this.tracked.delete(key);
    }
    for (const key of this.tracked.keys()) {
      if (this.tracked.size < MAX_TRACKED) break;
      this.tracked.delete(key);
    }
  }
}

function keyOf(target: ThroughputTarget): string {
  return `${target.nodeKey} ${target.backend} ${canonicalModelId(target.model)}`;
}

function describe(entry: TrackedThroughput, now: number): PoolThroughputEstimate | null {
  const prefill = entry.prefill.flatMap((evidence, band): PoolPrefillEstimate[] => {
    const point = evidence ? effectivePrefillPoint(evidence, now) : null;
    return point
      ? [
          {
            fromTokens: prefillBandFloor(band),
            promptTokens: point.promptTokens,
            tokensPerSec: floorTenth(1000 / point.msPerToken),
            deadline: point.deadline,
            ageMs: Math.round(now - point.at),
          },
        ]
      : [];
  });
  const decode =
    entry.decode && !isForgotten(entry.decode.at, now)
      ? { tokensPerSec: floorTenth(entry.decode.tokensPerSecSum / entry.decode.weight), ageMs: Math.round(now - entry.decode.at) }
      : null;
  if (prefill.length === 0 && decode === null) {
    return null;
  }
  return { model: entry.target.model, backend: entry.target.backend, prefill, decode };
}
