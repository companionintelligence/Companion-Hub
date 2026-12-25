import { Injectable } from '@nestjs/common';
import type { InferenceBackendType } from '@ci-hub/common/types';
import { canonicalModelId } from '@/common/helpers/hub-pool';

/** Load-map key for this node. Peers are keyed by their `hub_pool_peer.id`. */
export const LOCAL_CANDIDATE_KEY = 'local';

/** A generation (chat or completion) one of this node's own engines is running, and the model and window it asked for. */
export interface LocalGeneration {
  backend: InferenceBackendType;
  model: string;
  /** Its `options.num_ctx`; `null` when it named none, or on a `/v1` request other than a chat completion that names one, so it is counted at the engine's default. A `/v1` chat completion that names none may run at its model's loaded window instead (`PoolProxyService.loadedWindowPlan`), which this doesn't record. */
  numCtx: number | null;
}

/**
 * Work one of this node's engines is doing for a model that is not a generation: an embedding
 * batch. It holds the model's runner exactly as a turn does — Ollama will not unload it until the
 * batch ends — but it has no window and joins no queue of turns, so it is kept out of
 * {@link HubPoolLoadService.localGenerationsOn}, which the contention and throughput judgements read.
 */
export interface LocalModelWork {
  backend: InferenceBackendType;
  model: string;
}

/**
 * Media workload (e.g. ComfyUI image/video diffusion generation) that loads the host GPU.
 * Tracking it in the pool load service prevents text inference from being placed onto
 * a peer whose GPU is saturated by media tasks.
 */
export interface LocalMediaWork {
  kind: 'image' | 'video' | 'comfyui';
  model?: string;
}

/** One model at one window on one engine, and how many of its generations are in flight there. */
interface RunningGenerations {
  model: string;
  numCtx: number | null;
  count: number;
}

/**
 * In-flight inference request counts per pool candidate, used to rank them.
 *
 * Two different quantities share the map, by key: under {@link LOCAL_CANDIDATE_KEY} it is work
 * *this* node's engines are running right now (whether it arrived from a local app or was forwarded
 * by a peer); under a peer id it is work this node has forwarded to that peer and not yet finished
 * reading back.
 *
 * It lives in its own service because both {@link PoolProxyService} (which ranks with it) and
 * `HubPoolPeerService` (which publishes the local figure to peers in the capabilities blob) need
 * it, and the proxy already depends on the peer service — a field on either would close that cycle.
 *
 * Process-local and reset by a restart: a routing hint, never a limit or an accounting record.
 */
@Injectable()
export class HubPoolLoadService {
  private readonly inFlight = new Map<string, number>();
  /**
   * The local generations among that work, per engine, keyed by model and window. Queue depth says
   * how much an engine is doing; this says what, which is what the next request has to know when it
   * cannot join that work — another model's turn, which Ollama must load beside or evict behind, or
   * this model's at another window, which Ollama must reload for (see `applyLocalContention`).
   */
  private readonly generations = new Map<InferenceBackendType, Map<string, RunningGenerations>>();
  /** The local {@link LocalModelWork} among that work, per engine: canonical model id → requests in flight. */
  private readonly otherWork = new Map<InferenceBackendType, Map<string, number>>();
  /**
   * Per peer, how many of the requests this node had forwarded to it were still in flight when its
   * latest self-report was read. The report counts them, so {@link externalLoad} takes them out.
   * Only peers with a non-zero figure have an entry.
   */
  private readonly forwardedAtReport = new Map<string, number>();
  private mediaWorkCount = 0;

  /** Record media generation work on this node (e.g. ComfyUI or diffusion) to reflect GPU occupancy in the pool queue. */
  acquireMedia(_work?: LocalMediaWork): void {
    this.mediaWorkCount += 1;
    this.acquire(LOCAL_CANDIDATE_KEY);
  }

  /** Release previously acquired media generation work. */
  releaseMedia(_work?: LocalMediaWork): void {
    if (this.mediaWorkCount > 0) {
      this.mediaWorkCount -= 1;
    }
    this.release(LOCAL_CANDIDATE_KEY);
  }

  /** Total active media generation jobs running on this node. */
  activeMediaWork(): number {
    return this.mediaWorkCount;
  }

  /**
   * `generation` and `work` are recorded only under {@link LOCAL_CANDIDATE_KEY}: a peer's engines are
   * its own to report. A request passes one or the other, never both.
   */
  acquire(key: string, generation?: LocalGeneration, work?: LocalModelWork): void {
    this.inFlight.set(key, this.get(key) + 1);
    if (work && key === LOCAL_CANDIDATE_KEY) {
      const running = this.otherWork.get(work.backend) ?? new Map<string, number>();
      const model = canonicalModelId(work.model);
      running.set(model, (running.get(model) ?? 0) + 1);
      this.otherWork.set(work.backend, running);
    }
    if (generation && key === LOCAL_CANDIDATE_KEY) {
      const running = this.generations.get(generation.backend) ?? new Map<string, RunningGenerations>();
      const model = canonicalModelId(generation.model);
      const id = generationKey(model, generation.numCtx);
      const entry = running.get(id) ?? { model, numCtx: generation.numCtx, count: 0 };
      entry.count += 1;
      running.set(id, entry);
      this.generations.set(generation.backend, running);
    }
  }

  /** Takes the same `generation` and `work` its `acquire` did. */
  release(key: string, generation?: LocalGeneration, work?: LocalModelWork): void {
    if (work && key === LOCAL_CANDIDATE_KEY) {
      const running = this.otherWork.get(work.backend);
      const model = canonicalModelId(work.model);
      const count = running?.get(model) ?? 0;
      if (count > 1) running?.set(model, count - 1);
      else running?.delete(model);
    }
    if (generation && key === LOCAL_CANDIDATE_KEY) {
      const running = this.generations.get(generation.backend);
      const id = generationKey(canonicalModelId(generation.model), generation.numCtx);
      const entry = running?.get(id);
      if (entry && entry.count > 1) {
        entry.count -= 1;
      } else {
        running?.delete(id);
      }
    }
    const next = this.get(key) - 1;
    if (next <= 0) {
      // Drop the key rather than leaving a 0 behind, so an unpaired peer's entry doesn't outlive it.
      this.inFlight.delete(key);
      return;
    }
    this.inFlight.set(key, next);
  }

  get(key: string): number {
    return this.inFlight.get(key) ?? 0;
  }

  /**
   * Record, when a peer's self-report arrives, how many requests this node had in flight to it. That
   * report counts them, and keeps counting them until the next poll, up to 30 s after they finished.
   */
  noteReport(peerId: string, forwarded: number): void {
    if (forwarded > 0) {
      this.forwardedAtReport.set(peerId, forwarded);
    } else {
      this.forwardedAtReport.delete(peerId);
    }
  }

  /**
   * What a peer's last self-report counted that was not this node's own forwards: its own apps' work
   * and other nodes'. Requests this node sent are counted live by {@link get} instead, so a request
   * that has since finished no longer makes the peer look busy.
   */
  externalLoad(peerId: string, reported: number): number {
    return Math.max(0, reported - (this.forwardedAtReport.get(peerId) ?? 0));
  }

  /** Drop the reports of peers no longer polled, so an unpaired peer's entry does not outlive it. */
  forgetReportsExcept(peerIds: ReadonlySet<string>): void {
    for (const id of this.forwardedAtReport.keys()) {
      if (!peerIds.has(id)) {
        this.forwardedAtReport.delete(id);
      }
    }
  }

  /** Requests this node's own engines are serving — its apps' and its peers' alike. */
  localInFlight(): number {
    return this.get(LOCAL_CANDIDATE_KEY);
  }

  /** Whether any model request passes through this Hub right now, to its own engines or on to a peer. */
  anyInFlight(): boolean {
    return this.inFlight.size > 0;
  }

  /** What `backend` has generations in flight for right now: one entry per canonical model id and window. */
  localGenerationsOn(backend: InferenceBackendType): { model: string; numCtx: number | null }[] {
    return [...(this.generations.get(backend)?.values() ?? [])].map(({ model, numCtx }) => ({ model, numCtx }));
  }

  /**
   * Every model `backend` is doing work for right now, generation or embedding, once each by
   * canonical id: what a load must not evict. An embedding batch is here and not in
   * {@link localGenerationsOn}; evicting the embedder mid-batch only made Memory's next batch reload
   * it cold, the same as a turn's model.
   */
  localBusyModelsOn(backend: InferenceBackendType): { model: string }[] {
    const models = new Set<string>([
      ...[...(this.generations.get(backend)?.values() ?? [])].map(({ model }) => model),
      ...(this.otherWork.get(backend)?.keys() ?? []),
    ]);
    return [...models].map((model) => ({ model }));
  }
}

/** NUL cannot appear in a model id, so no model and window pair can collide with another. */
function generationKey(model: string, numCtx: number | null): string {
  return `${model}\u0000${numCtx ?? ''}`;
}
