import { Injectable } from '@nestjs/common';
import type { KvCacheChoice } from './backends/lemonade-kv-cache.util';
import { LoggerService } from '@/core/logger/logger.service';
import { HostMetricsService } from '@/modules/system/host-metrics.service';
import {
  type CuratedModel,
  type HardwareProfile,
  type HardwareTier,
  type InferenceBackendType,
  modelPoolFor,
  type PullProgress,
} from '@ci-hub/common/types';
import { embedderRunsOnCpu } from './embedder-placement';
import { ModelRegistryService } from './model-registry.service';
import { HardwareInspectorService } from './hardware-inspector.service';
import { MemoryManagerService } from './memory-manager.service';
import { isCatalogModelInstalled, isPulledState, isServedModelForCatalog, trackedPullCounts } from './model-availability.util';
import type { PullCancelResult, PullEvaluation, PullStartResult } from './pull-evaluation.types';
import { InferenceBackendRegistry } from './backends/backend-registry';
import { ollamaTooOldReason } from './backends/ollama.backend';

/**
 * No quantization the catalog carries stores a weight in fewer bits: q4_0 and the q4_K family keep
 * about 4.5, mxfp4 4.25, q4_1 5, and everything else more.
 */
const MIN_BITS_PER_WEIGHT = 4;

/**
 * How a queued pull ended, for {@link ModelPullerService.onPullEnded}. `stopped` when someone asked
 * for that ({@link ModelPullerService.cancelPull}), which is not a failed download.
 */
export type PullOutcome = 'landed' | 'failed' | 'stopped';

/**
 * The engines whose download stops when the Hub hangs up on it: Ollama cancels a pull whose client
 * goes away. The Hub cannot tell whether Lemonade's `/v1/pull` or oMLX's download task would stop, so
 * a download handed to them runs to the end.
 */
const ENGINES_THAT_STOP_A_DOWNLOAD: ReadonlySet<InferenceBackendType> = new Set(['ollama']);

/** How each engine is named in a message. */
const ENGINE_NAMES: Record<InferenceBackendType, string> = { ollama: 'Ollama', vllm: 'vLLM', lemonade: 'Lemonade', omlx: 'oMLX', localai: 'LocalAI' };

/**
 * The least memory a model's weights can take once an engine has loaded them, in MB: 4 bits per
 * parameter, and never more than the download.
 *
 * The download gate needs a lower bound, not the catalog footprint. For most rows that footprint is
 * the download plus 10 %, and a download can hold far more than the engine puts on the card. gemma4:e4b
 * downloads 9,163 MiB, but most of that is per-layer embedding tables that stay in system RAM:
 * nvidia-smi shows 5,550 MiB for beta-red's whole runner at 16384 tokens, KV cache included. Its
 * footprint was 10,813 MB until the row got a measured one (4,362, `ramGb` in curated-models.ts), and
 * the rows nobody has measured still derive theirs from the download. The row's `params` is the
 * effective 4B, not the 8B Ollama reports, so this floor (1,907 MB) stays below what the card holds.
 *
 * With no parameter count (speech and embedding rows), the download itself is the only size known.
 */
export function weightsFloorMb(model: Pick<CuratedModel, 'parameterScale' | 'requirements'>): number {
  const diskMb = Math.max(0, model.requirements?.diskMb ?? 0);
  const params = model.parameterScale;
  if (typeof params !== 'number' || !Number.isFinite(params) || params <= 0) return diskMb;
  const floorMb = Math.floor((params * 1e9 * MIN_BITS_PER_WEIGHT) / 8 / 1_048_576);
  return diskMb > 0 ? Math.min(diskMb, floorMb) : floorMb;
}

@Injectable()
export class ModelPullerService {
  private readonly pullQueue: string[] = [];
  private readonly pullActiveIds = new Set<string>();
  /** The pull running now, if any, by catalog id: how to stop it and whether its engine would. */
  private readonly runningPulls = new Map<string, { controller: AbortController; engine: InferenceBackendType | null }>();
  private pullWorkerPromise: Promise<void> | null = null;
  private readonly endedListeners = new Set<(catalogId: string, outcome: PullOutcome) => void>();

  constructor(
    private readonly logger: LoggerService,
    private readonly modelRegistry: ModelRegistryService,
    private readonly hardwareInspector: HardwareInspectorService,
    private readonly memoryManager: MemoryManagerService,
    private readonly hostMetrics: HostMetricsService,
    private readonly backends: InferenceBackendRegistry,
  ) {}

  private async getAvailableDiskMb(): Promise<number> {
    const hostSection = await this.hostMetrics.readHostSection();
    const displayLoad = await this.hostMetrics.getDisplayLoad(0, 0);
    const diskTotalGb = hostSection && hostSection.diskTotalGb > 0 ? hostSection.diskTotalGb : displayLoad.diskSize;
    const diskUsedGb = hostSection && hostSection.diskTotalGb > 0 ? hostSection.diskUsedGb : displayLoad.diskUsed;
    return Math.max(0, (diskTotalGb - diskUsedGb) * 1024);
  }

  /**
   * The node's model memory twice over: `availableMb` is what is free right now (reported, never
   * gated on — see evaluatePull), `capacityMb` is the whole budget with nothing loaded, which a model's
   * weights must fit to be loadable here at all. `onGpu` says the budget is a discrete card's. The load
   * check's own rule decides that: by another one, a card of unknown size had 0 MB here, and the Hub
   * refused to download models it would have loaded into RAM.
   */
  private async getModelMemoryMb(
    profile: HardwareProfile,
    backend: InferenceBackendType,
  ): Promise<{ availableMb: number; capacityMb: number; onGpu: boolean }> {
    const budget = await this.memoryManager.calculateBudget(profile, backend);
    if (modelPoolFor(profile) === 'vram') {
      return {
        availableMb: Math.max(0, budget.modelBudgetVramMb - budget.modelUsedVramMb),
        capacityMb: budget.modelBudgetVramMb,
        onGpu: true,
      };
    }
    return { availableMb: Math.max(0, budget.modelBudgetRamMb - budget.modelUsedRamMb), capacityMb: budget.modelBudgetRamMb, onGpu: false };
  }

  /** Evaluate whether a catalog model can be pulled given hardware, disk, and Ollama state. */
  async evaluatePull(catalogId: string, tier?: HardwareTier): Promise<PullEvaluation> {
    const curated = this.modelRegistry.getCuratedModel(catalogId);
    if (!curated) {
      throw new Error(`Model ${catalogId} not found in catalog`);
    }

    const profile = await this.hardwareInspector.getProfile();
    const effectiveTier = tier ?? profile.tier;
    const availableDiskMb = await this.getAvailableDiskMb();
    const { availableMb: availableMemoryMb, capacityMb: memoryCapacityMb, onGpu } = await this.getModelMemoryMb(profile, curated.backend);
    const requiredDiskMb = curated.requirements?.diskMb ?? 0;
    const requiredMemoryMb = curated.runtime.memoryFootprintMb;

    const backend = this.backends.get(curated.backend);
    const health = await backend.healthCheck().catch(() => null);
    const backendModels = health?.modelsLoaded ?? [];

    const trackedPulled = trackedPullCounts(
      this.modelRegistry.getTrackedModel(catalogId),
      health?.running && health.healthy ? curated.backend : null,
    );
    const alreadyInstalled =
      trackedPulled ||
      (curated.backend === 'ollama'
        ? isCatalogModelInstalled(curated, backendModels, false, this.modelRegistry.getCatalogBackendModelIds())
        : isServedModelForCatalog(curated, backendModels));

    if (alreadyInstalled) {
      return {
        catalogId,
        alreadyInstalled: true,
        canPull: true,
        requiredDiskMb,
        requiredMemoryMb,
        availableDiskMb,
        availableMemoryMb,
      };
    }

    // Before the tier check, which would otherwise misreport this as a hardware limit: the registry
    // drops such a row from every tier (ModelRegistryService.engineOffers).
    let offered = backend.offersModel?.(curated.backendModelId);
    if (offered === false && health?.running && backend.refreshServerVersion) {
      // The refusal below tells the operator to update the engine. Read its version again first, so the
      // retry after an update is not refused on a reading up to a minute old. Not when the engine did not
      // answer the health probe just now: a second read would only wait out the same failure.
      await backend.refreshServerVersion();
      offered = backend.offersModel?.(curated.backendModelId);
    }
    if (offered === false) {
      const version = backend.serverVersion?.() ?? null;
      const minimum = curated.requirements.minEngineVersion;
      return {
        catalogId,
        alreadyInstalled: false,
        canPull: false,
        reason:
          curated.backend === 'ollama' && version && minimum
            ? ollamaTooOldReason(version, curated.backendModelId, minimum)
            : `${curated.backend} on this node does not list ${curated.backendModelId} in its model registry, so it cannot download it. ` +
              `Upgrade ${curated.backend}, or choose a model it lists.`,
        requiredDiskMb,
        requiredMemoryMb,
        availableDiskMb,
        availableMemoryMb,
      };
    }

    // Read after the engine's answers above: the tier list leaves out a row its engine does not offer. A refusal-ablated build is
    // left out of every picker and default, and is downloaded only when a person names it, which is this request.
    const tierModels = this.modelRegistry.getModelsForTier(effectiveTier, { includeAblated: true });
    if (!tierModels.some((m) => m.id === catalogId)) {
      return {
        catalogId,
        alreadyInstalled: false,
        canPull: false,
        reason: `Model ${catalogId} is not available for your hardware tier (${effectiveTier}).`,
        requiredDiskMb,
        requiredMemoryMb,
        availableDiskMb,
        availableMemoryMb,
      };
    }

    // oMLX downloads through its admin API (`OmlxBackend.pullModel`). vLLM has no download API.
    if (curated.backend === 'vllm') {
      return {
        catalogId,
        alreadyInstalled: false,
        canPull: false,
        reason: 'This engine loads weights on the host. Download them there, then re-check.',
        requiredDiskMb,
        requiredMemoryMb,
        availableDiskMb,
        availableMemoryMb,
      };
    }

    if (requiredDiskMb > availableDiskMb) {
      return {
        catalogId,
        alreadyInstalled: false,
        canPull: false,
        reason: `Model requires ${requiredDiskMb} MB disk but only ${Math.floor(availableDiskMb)} MB is available.`,
        requiredDiskMb,
        requiredMemoryMb,
        availableDiskMb,
        availableMemoryMb,
      };
    }

    // No free-memory check here: a download writes to disk, not to VRAM. Whether the model fits
    // right now depends on what else is resident, which is the load path's question — the router
    // checks `canFitModel` there and evicts to make room. Gating the download on it refused any
    // large model while another engine held the GPU.
    //
    // The whole budget is a different matter. The tier check above is coarse — an RTX 3080 (10 GB)
    // reads as tier `medium`, which admits 20+ GB models — and a model whose weights alone are bigger
    // than everything this node can give a model with nothing else loaded is refused by every load
    // and pin, so downloading it only spends the disk.
    //
    // The gate compares a lower bound on the weights (weightsFloorMb), never the catalog footprint.
    // The footprint is an estimate that is too high for some models, and nothing has been measured
    // on this node before the download. A download that only the footprint objects to goes ahead
    // with a warning, because the load path judges it again, against measurements once it has any.
    //
    // On a discrete card this is the GPU budget, not GPU plus system RAM. An engine can run a larger
    // model partly from system RAM, but the Hub's load and pin only place a model wholly on the card.
    const capacityMb = Math.floor(memoryCapacityMb);
    const memoryKind = onGpu ? 'GPU memory ' : '';
    const weightsMb = weightsFloorMb(curated);
    if (weightsMb > memoryCapacityMb) {
      return {
        catalogId,
        alreadyInstalled: false,
        canPull: false,
        reason:
          `Model's weights need at least ${weightsMb} MB, more than the ${capacityMb} MB of ${memoryKind}this node has for models ` +
          `with nothing else loaded, so it could never be loaded ${onGpu ? 'onto the GPU ' : ''}here.`,
        requiredDiskMb,
        requiredMemoryMb,
        availableDiskMb,
        availableMemoryMb,
      };
    }

    const warning =
      requiredMemoryMb > memoryCapacityMb
        ? `The catalog estimates ${requiredMemoryMb} MB for this model once loaded, more than the ${capacityMb} MB of ${memoryKind}this node has ` +
          `for models, so a pin or load may be refused. It downloads anyway: its weights need at least ${weightsMb} MB, and the estimate ` +
          'is too high for some models.'
        : undefined;

    return {
      catalogId,
      alreadyInstalled: false,
      canPull: true,
      ...(warning ? { warning } : {}),
      requiredDiskMb,
      requiredMemoryMb,
      availableDiskMb,
      availableMemoryMb,
    };
  }

  private markAlreadyInstalled(catalogId: string): void {
    if (!this.modelRegistry.getTrackedModel(catalogId)) {
      this.modelRegistry.trackModel(catalogId, 'pulled');
    } else if (this.modelRegistry.getTrackedModel(catalogId)?.state === 'error') {
      this.modelRegistry.updateModelState(catalogId, 'pulled');
    }
  }

  /** Enqueue a model pull and return immediately. One Ollama pull runs at a time. */
  async startPull(catalogId: string, options?: { bestEffort?: boolean; tier?: HardwareTier }): Promise<PullStartResult> {
    let evaluation: PullEvaluation;
    try {
      evaluation = await this.evaluatePull(catalogId, options?.tier);
    } catch (err) {
      // A refusal the caller can show, not an HTTP 500: the exception filter replaces a plain Error's
      // message with INTERNAL_SERVER_ERROR, so the UI could only say that a download failed.
      const reason = err instanceof Error ? err.message : String(err);
      this.logger.warn(`[ModelPuller] Pull of ${catalogId} not started: ${reason}`);
      return { catalogId, status: 'error', reason };
    }

    if (evaluation.alreadyInstalled) {
      this.markAlreadyInstalled(catalogId);
      return { catalogId, status: 'already_installed' };
    }

    if (!evaluation.canPull) {
      const reason = evaluation.reason ?? `Pull blocked for ${catalogId}`;
      if (options?.bestEffort) {
        this.logger.warn(`[ModelPuller] Pull skipped ${catalogId}: ${reason}`);
        return { catalogId, status: 'skipped', reason };
      }
      return { catalogId, status: 'error', reason };
    }

    const tracked = this.modelRegistry.getTrackedModel(catalogId);
    // A pull that was stopped but is still winding down (its check of the model or of the engine's
    // address had not returned) is not in progress: this download waits in the queue behind it.
    // Answered `in_progress`, it would never run.
    const stopping = this.runningPulls.get(catalogId)?.controller.signal.aborted === true;
    if (this.pullQueue.includes(catalogId) || (!stopping && (tracked?.state === 'pulling' || this.pullActiveIds.has(catalogId)))) {
      return { catalogId, status: 'in_progress' };
    }

    if (evaluation.warning) {
      this.logger.warn(`[ModelPuller] ${catalogId}: ${evaluation.warning}`);
    }
    this.pullActiveIds.add(catalogId);
    this.pullQueue.push(catalogId);
    void this.drainPullQueue();
    return { catalogId, status: 'queued' };
  }

  private drainPullQueue(): Promise<void> {
    if (this.pullWorkerPromise) {
      return this.pullWorkerPromise;
    }

    this.pullWorkerPromise = (async () => {
      while (this.pullQueue.length > 0) {
        const nextId = this.pullQueue.shift();
        if (!nextId) continue;
        try {
          await this.pullModel(nextId);
        } catch {
          // pullModel logs and updates tracked state on failure
        }
      }
    })().finally(() => {
      this.pullWorkerPromise = null;
      if (this.pullQueue.length > 0) {
        void this.drainPullQueue();
      }
    });

    return this.pullWorkerPromise;
  }

  /**
   * Stop wanting `catalogId`: drop it from the queue, stop its running download or forget a download
   * of it that failed. The setup wizard asks for this when a model is unticked, so a model ticked by
   * mistake does not download in full or hold up the ones behind it. A model already downloaded is
   * left alone. So is a download an engine outside {@link ENGINES_THAT_STOP_A_DOWNLOAD} has begun.
   *
   * With `onlyFailed` (Dismiss on a failed card in Settings) it only forgets the failed download and
   * leaves a retry of it that is queued or running alone.
   */
  cancelPull(catalogId: string, options?: { onlyFailed?: boolean }): PullCancelResult {
    const queuedAt = options?.onlyFailed ? -1 : this.pullQueue.indexOf(catalogId);
    if (queuedAt >= 0) {
      this.pullQueue.splice(queuedAt, 1);
      this.logger.info(`[ModelPuller] Dropped ${catalogId} from the download queue`);
      // Queued again behind a stopped pull that is still winding down: that pull reports the end.
      if (!this.runningPulls.has(catalogId)) {
        this.pullActiveIds.delete(catalogId);
        this.notifyPullEnded(catalogId, 'stopped');
      }
      return { catalogId, outcome: 'dropped' };
    }

    const running = options?.onlyFailed ? undefined : this.runningPulls.get(catalogId);
    if (running) {
      if (running.engine && !ENGINES_THAT_STOP_A_DOWNLOAD.has(running.engine)) {
        return {
          catalogId,
          outcome: 'refused',
          message: `${ENGINE_NAMES[running.engine]} cannot stop a download it has started, so ${catalogId} downloads to the end.`,
        };
      }
      this.logger.info(`[ModelPuller] Stopping the download of ${catalogId}`);
      running.controller.abort();
      return { catalogId, outcome: 'stopped' };
    }

    if (this.modelRegistry.getTrackedModel(catalogId)?.state === 'error') {
      this.modelRegistry.removeTrackedModel(catalogId);
      return { catalogId, outcome: 'cleared' };
    }
    return { catalogId, outcome: 'not_found' };
  }

  /** Whether `catalogId` is queued or downloading right now, from the setup wizard, Settings or a pre-pull. */
  isPullPending(catalogId: string): boolean {
    return (
      this.pullActiveIds.has(catalogId) || this.pullQueue.includes(catalogId) || this.modelRegistry.getTrackedModel(catalogId)?.state === 'pulling'
    );
  }

  /** Whether any model is queued or downloading. The queue is only in memory, so a Hub restart loses it. */
  anyPullPending(): boolean {
    return this.pullActiveIds.size > 0;
  }

  /**
   * Wait until a queued or in-flight pull reaches a terminal tracked state.
   *
   * The state is read only once the pull is no longer queued or running. Until then the entry can
   * be the one from before: a model removed with `ollama rm` is still tracked `pulled` while its new
   * download waits in the queue, and reading that as done answered "pulled" before anything landed.
   */
  async waitForPullCompletion(catalogId: string, timeoutMs = 600_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;

    while (Date.now() < deadline) {
      const tracked = this.modelRegistry.getTrackedModel(catalogId);
      const pending = this.pullActiveIds.has(catalogId) || this.pullQueue.includes(catalogId);
      if (!pending && isPulledState(tracked?.state)) {
        return;
      }
      if (!pending && tracked?.state === 'error') {
        throw new Error(tracked.errorMessage ?? `Pull failed for ${catalogId}`);
      }

      if (!pending && !tracked) {
        const evaluation = await this.evaluatePull(catalogId);
        if (evaluation.alreadyInstalled) {
          this.markAlreadyInstalled(catalogId);
          return;
        }
        throw new Error(`Pull not started for ${catalogId}`);
      }

      if (this.pullWorkerPromise) {
        await Promise.race([this.pullWorkerPromise, new Promise((resolve) => setTimeout(resolve, 500))]);
      } else {
        await new Promise((resolve) => setTimeout(resolve, 500));
      }
    }

    throw new Error(`Pull timed out for ${catalogId}`);
  }

  /** Enqueue a pull and block until it completes (uses the serial queue). */
  async pullAndWait(catalogId: string, options?: { bestEffort?: boolean; tier?: HardwareTier }): Promise<void> {
    const result = await this.startPull(catalogId, options);
    if (result.status === 'already_installed') {
      return;
    }
    if (result.status === 'skipped') {
      if (options?.bestEffort) {
        return;
      }
      throw new Error(result.reason ?? `Pull skipped for ${catalogId}`);
    }
    if (result.status === 'error') {
      throw new Error(result.reason ?? `Pull blocked for ${catalogId}`);
    }
    await this.waitForPullCompletion(catalogId);
  }

  /**
   * Call `listener` each time a queued pull ends, once the model is no longer pending: `landed` when it
   * downloaded or was found already installed when its turn came, `failed` when the engine or the
   * re-check at its turn refused it or the download broke off, `stopped` when {@link cancelPull}
   * dropped or stopped it. Not for a pull `startPull` refused, which was never pending. Returns the
   * unsubscribe.
   */
  onPullEnded(listener: (catalogId: string, outcome: PullOutcome) => void): () => void {
    this.endedListeners.add(listener);
    return () => this.endedListeners.delete(listener);
  }

  private notifyPullEnded(catalogId: string, outcome: PullOutcome): void {
    for (const listener of this.endedListeners) {
      try {
        listener(catalogId, outcome);
      } catch (err) {
        this.logger.warn(`[ModelPuller] a listener for ${catalogId} ending (${outcome}) failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  /** Pull a model by catalog ID — queue worker only; use startPull or pullAndWait externally. */
  async pullModel(catalogId: string, onProgress?: (progress: PullProgress) => void, tier?: HardwareTier): Promise<void> {
    let landed = false;
    // Until the engine has the download, any engine's pull can be stopped: nothing has been asked of it.
    const run = { controller: new AbortController(), engine: null as InferenceBackendType | null };
    this.runningPulls.set(catalogId, run);
    let trackedPulling = false;
    try {
      const curated = this.modelRegistry.getCuratedModel(catalogId);
      if (!curated) {
        throw new Error(`Model ${catalogId} not found in catalog`);
      }
      const evaluation = await this.evaluatePull(catalogId, tier);

      // Before the stop: a model already on disk has nothing to stop. It is recorded as installed.
      if (evaluation.alreadyInstalled) {
        this.markAlreadyInstalled(catalogId);
        this.logger.info(`[ModelPuller] ${catalogId} already installed in ${curated.backend} — skipping download`);
        landed = true;
        return;
      }

      if (run.controller.signal.aborted) {
        throw new Error(`Stopped downloading ${catalogId}`);
      }

      if (!evaluation.canPull) {
        throw new Error(evaluation.reason ?? `Pull blocked for ${catalogId}`);
      }

      const backend = this.backends.get(curated.backend);
      let lastLoggedPercent = -1;
      let lastLoggedStatus = '';

      run.engine = curated.backend;
      this.modelRegistry.trackModel(catalogId, 'pulling');
      trackedPulling = true;
      this.logger.info(`[ModelPuller] Pulling ${catalogId} via ${curated.backend} (backendId: ${curated.backendModelId})`);

      const reportProgress = (progress: PullProgress) => {
        this.modelRegistry.updatePullProgress(catalogId, progress.percent);
        const rawPercent = Number.isFinite(progress.percent) ? Math.max(0, Math.min(100, Math.round(progress.percent))) : null;
        const status = progress.status?.trim() || 'pulling';
        const shouldLogProgress = status !== lastLoggedStatus || (rawPercent !== null && rawPercent > lastLoggedPercent) || rawPercent === 100;

        if (shouldLogProgress) {
          const progressLabel = rawPercent === null ? status : `${rawPercent}% ${status}`;
          this.logger.info(`[ModelPuller] Pull progress ${catalogId}: ${progressLabel}`);
          lastLoggedStatus = status;
          if (rawPercent !== null) {
            lastLoggedPercent = rawPercent;
          }
        }

        onProgress?.(progress);
      };

      await backend.pullModel(curated.backendModelId, reportProgress, run.controller.signal);

      this.modelRegistry.updateModelState(catalogId, 'pulled');
      this.logger.info(`[ModelPuller] Successfully pulled ${catalogId}`);
      landed = true;
    } catch (err) {
      if (run.controller.signal.aborted) {
        // Asked for, not a failure: nothing is left to show for it, so the entry this pull made goes.
        if (trackedPulling) this.modelRegistry.removeTrackedModel(catalogId);
        this.logger.info(`[ModelPuller] Stopped downloading ${catalogId}`);
        throw err;
      }
      if (err instanceof Error && err.message.startsWith('Pull blocked')) {
        throw err;
      }
      const msg = err instanceof Error ? err.message : String(err);
      if (this.modelRegistry.getTrackedModel(catalogId)) {
        this.modelRegistry.updateModelState(catalogId, 'error', msg);
      }
      this.logger.error(`[ModelPuller] Failed to pull ${catalogId}: ${msg}`);
      throw err;
    } finally {
      this.runningPulls.delete(catalogId);
      // Asked for again after it was stopped: that download waits in the queue and reports its own end.
      if (!this.pullQueue.includes(catalogId)) {
        this.pullActiveIds.delete(catalogId);
        this.notifyPullEnded(catalogId, landed ? 'landed' : run.controller.signal.aborted ? 'stopped' : 'failed');
      }
    }
  }

  /**
   * Load a model into memory, at `contextLength` when the caller sized one. Callers outside the
   * inference router should go through `InferenceRouterService.loadTrackedModel`, which makes room
   * and sizes the window first; this only talks to the engine.
   */
  async loadModel(catalogId: string, options?: { contextLength?: number; provisionalWindow?: boolean; kvCacheType?: KvCacheChoice }): Promise<void> {
    const curated = this.modelRegistry.getCuratedModel(catalogId);
    if (!curated) {
      throw new Error(`Model ${catalogId} not found in catalog`);
    }

    const backend = this.backends.get(curated.backend);

    if (this.modelRegistry.getTrackedModel(catalogId)) {
      this.modelRegistry.updateModelState(catalogId, 'loading');
    } else {
      this.modelRegistry.trackModel(catalogId, 'loading');
    }
    this.logger.info(`[ModelPuller] Loading ${catalogId} into memory`);

    try {
      // The engine's spelling: Lemonade 10.x knows a Hub-registered model only as `user.<id>`.
      const engineId = backend.engineModelId?.(curated.backendModelId) ?? curated.backendModelId;
      const embedding = curated.modality === 'embedding';
      const onCpu = embedding && embedderRunsOnCpu(await this.hardwareInspector.getProfile());
      await backend.loadModel(engineId, {
        embedding,
        contextLength: options?.contextLength,
        ...(options?.provisionalWindow ? { provisionalWindow: true } : {}),
        ...(onCpu && { device: 'cpu' }),
        // The cache the router's plan sized the window for (planLoad); absent leaves the model's own.
        ...(!embedding && options?.kvCacheType && { kvCacheType: options.kvCacheType }),
      });
      this.modelRegistry.updateModelState(catalogId, 'loaded');
      this.modelRegistry.markHubLoaded(catalogId);
      this.logger.info(`[ModelPuller] Loaded ${catalogId}`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.modelRegistry.updateModelState(catalogId, 'error', msg);
      throw err;
    } finally {
      // The next plan must see this model's memory, not the reading from before it loaded.
      this.memoryManager.invalidateObservation();
    }
  }

  /** Unload a model from memory */
  async unloadModel(catalogId: string): Promise<void> {
    const curated = this.modelRegistry.getCuratedModel(catalogId);
    if (!curated) {
      throw new Error(`Model ${catalogId} not found in catalog`);
    }

    const backend = this.backends.get(curated.backend);

    this.modelRegistry.updateModelState(catalogId, 'unloading');
    this.logger.info(`[ModelPuller] Unloading ${catalogId} from memory`);

    try {
      const engineId = backend.engineModelId?.(curated.backendModelId) ?? curated.backendModelId;
      await backend.unloadModel(engineId, { embedding: curated.modality === 'embedding' });
      this.modelRegistry.updateModelState(catalogId, 'pulled');
      this.logger.info(`[ModelPuller] Unloaded ${catalogId}`);
    } catch (err) {
      this.logger.error(`[ModelPuller] Failed to unload ${catalogId}: ${err}`);
      throw err;
    } finally {
      // Every unload passes here (the REST and MCP unloads, an eviction), and the observation cached
      // within the last 5 s still lists the model: a pin right after read 1 GB free on an empty card.
      this.memoryManager.invalidateObservation();
    }
  }
}
