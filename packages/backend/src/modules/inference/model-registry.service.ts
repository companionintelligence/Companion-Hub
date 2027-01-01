import { Injectable, type OnModuleInit, Optional } from '@nestjs/common';
import { LoggerService } from '@/core/logger/logger.service';
import {
  cardTooSmallForModels,
  type CuratedModel,
  type HardwareProfile,
  type HardwareTier,
  type HostPlatform,
  type InferenceBackendType,
  isRyzenAiMax,
  type ModelModality,
  type ModelState,
  type TrackedModel,
} from '@ci-hub/common/types';
import { sameModelId } from '@/common/helpers/hub-pool';
import { omlxModelsMatch } from '@/common/helpers/omlx-model-id';
import { CURATED_MODELS } from './catalog/curated-models';
import { isRefusalAblated } from './catalog/refusal-ablated';
import { isServedModelForCatalog } from './model-availability.util';
// Value imports: Nest reads the constructor's parameter types from emitted decorator metadata.
import { LemonadeBackend } from './backends/lemonade.backend';
import { OllamaBackend } from './backends/ollama.backend';
import { readPinnedModels, removePinnedModels, writePinnedModels } from './pinned-models-record';

// ─── Hardware-fit selection tuning ──────────────────────────────────────────
// The curated catalog (CURATED_MODELS) is the single source of truth for model sizing.
// Hardware recommendations are *computed* by fitting each model's real memory footprint into a
// budget derived from the hardware profile — not picked from a hand-maintained model-ID table,
// which drifts from the generated catalog and mis-sizes consumer/workstation hardware.

type GpuVendorKey = CuratedModel['requirements']['gpuVendors'][number]; // 'nvidia' | 'amd' | 'intel' | 'apple' | 'cpu'

// Vendors Ollama can actually offload to. Anything else (e.g. Intel) falls back to CPU inference.
const GPU_INFERENCE_VENDORS = new Set<HardwareProfile['gpu']['vendor']>(['nvidia', 'amd', 'apple']);

const HOST_SERVED_BACKENDS = new Set<InferenceBackendType>(['vllm', 'omlx']);

// Fraction of each memory pool a model may occupy, leaving headroom for the OS, the app container,
// KV-cache/context growth, and (for shared pools) everything else running on the machine.
const VRAM_BUDGET_FRACTION = 0.9; // dedicated discrete-GPU VRAM
const UNIFIED_MEMORY_BUDGET_FRACTION = 0.7; // Apple Silicon: GPU shares system RAM with the OS/apps
const SYSTEM_RAM_BUDGET_FRACTION = 0.7; // CPU-only inference or an x86 APU, out of ordinary system RAM

// The most a model may take of ordinary system RAM on a computer with 16 GB or less, which also runs the Hub and its
// apps. Footprints here are weights, and a loaded model takes 1 to 3 GB more: 70% of a 16 GB laptop let in Gemma 4 12B,
// whose weights are 7.7 or 8.4 GB depending on the engine, and which takes 10 to 11 GB once it is running.
const SMALL_COMPUTER_MAX_RAM_MB = 16 * 1024;
const SMALL_COMPUTER_MODEL_BUDGET_MB = 7 * 1024;

function ordinaryRamBudgetMb(totalRamMb: number): number {
  const share = Math.floor(totalRamMb * SYSTEM_RAM_BUDGET_FRACTION);
  return totalRamMb <= SMALL_COMPUTER_MAX_RAM_MB ? Math.min(share, SMALL_COMPUTER_MODEL_BUDGET_MB) : share;
}

// What stays free beside a model's weights where Ollama leaves out the graphics in an AMD processor: 8 GB for the system, the
// Hub, and its apps, and about 2 GB that the model takes once it is running. 70% of a 32 GB computer that sets 4 GB aside for
// its graphics let in Gemma 4 26B, which left 4 GB for everything else.
const ROOM_BESIDE_MODEL_WEIGHTS_MB = 10 * 1024;

// CPU inference of large models is impractically slow, so cap CPU-only picks to small/fast models.
const CPU_ONLY_MAX_PARAMETER_SCALE = 14; // billions of parameters

// How many distinct LLMs to surface as "recommended" (best first). App bootstrap installs index 0.
const MAX_RECOMMENDED_LLMS = 5;

// Quant preference between equal-size models: q8 is effectively lossless, fp16 is wasteful for no
// real gain, sub-q4 (q2 or q3) is a last resort. Higher = preferred.
const QUANT_QUALITY_RANK: Record<string, number> = {
  q8_0: 6,
  q6_K: 5,
  q5_K_M: 4,
  q4_K_M: 3,
  q4_K_S: 3,
  iq4_NL: 3,
  fp16: 2,
  q3_K_M: 1,
  q2_0: 0,
  iq2_XXS: 0,
};
const SUB_Q4_QUANTS = new Set(['q3_K_M', 'q2_0', 'iq2_XXS']);
const QUANT_SUFFIX_RE = /-(fp16|q8_0|q6_K|q5_K_M|q4_K_M|q4_K_S|iq4_NL|q3_K_M|q2_0|iq2_XXS)$/;

// Size classes (billions of params) so the recommended list can span small/medium/large instead of
// clustering at the top end — the installer should surface a useful range the hardware can run.
type ModelSizeClass = 'small' | 'medium' | 'large';
const SIZE_CLASS_SMALL_MAX_PARAMS = 14; // ≤14B = small
const SIZE_CLASS_MEDIUM_MAX_PARAMS = 70; // 15–70B = medium; >70B = large
const SIZE_CLASS_ORDER: ModelSizeClass[] = ['large', 'medium', 'small'];

function sizeClassOf(model: CuratedModel): ModelSizeClass {
  const params = model.parameterScale ?? 0;
  if (params <= SIZE_CLASS_SMALL_MAX_PARAMS) return 'small';
  if (params <= SIZE_CLASS_MEDIUM_MAX_PARAMS) return 'medium';
  return 'large';
}

// On a memory-bandwidth-constrained shared-memory GPU — an x86 APU (AMD/Intel) whose
// "VRAM" is ordinary system RAM — the per-token bottleneck is bandwidth ∝ ACTIVE
// params, not capacity. A large dense model "fits" the big shared budget but must
// stream all its weights every token, so it is bandwidth-bound (measured: a dense 27B
// managed ~11 tok/s on a Radeon 8060S APU while a 3B-active MoE managed ~70). Cap the
// active size so selection there prefers MoE / smaller-dense models. NOT applied to
// Apple Silicon: its unified memory is high-bandwidth and runs large dense models well.
// Heuristic — tune as more hardware data lands.
const APU_MAX_ACTIVE_PARAMS_B = 14;

/** Active (per-token) parameter count in billions; dense models fall back to total params. */
function activeParamsOf(model: CuratedModel): number {
  return model.activeParameterScale ?? model.parameterScale ?? Number.POSITIVE_INFINITY;
}

/**
 * A `:cloud`-tagged catalog row (e.g. `glm-5.2:cloud`) proxies inference through Ollama Cloud rather
 * than running on the user's own hardware. Its catalog `gb`/footprint is a nominal placeholder, not a
 * real local memory cost, so it must never compete for "best local model that fits this hardware" —
 * that comparison is only meaningful between models that actually run on the box being sized. Per
 * product decision, this tool exists to find the best model a user's own hardware can run, so a
 * cloud-proxied model must never even be *shown* — not just excluded from the recommendation — which is
 * why `getModelsForTier()` (the tier gate every browsing path filters through, before the optional
 * host-platform gate below) excludes it too.
 */
function isCloudProxyModel(model: CuratedModel): boolean {
  return model.backendModelId.endsWith(':cloud');
}

function isHostPlatform(platform: string | undefined): platform is HostPlatform {
  return platform === 'darwin' || platform === 'linux' || platform === 'win32';
}

/**
 * Order LLM candidates best-first. The primary key is the Artificial Analysis Intelligence Index
 * (higher = smarter) so the best-fit default is the most capable model that fits the hardware — not
 * merely the largest. Models without a measured index score 0 (we can't claim intelligence we haven't
 * measured), so a scored model is preferred over an unscored one of any size. Remaining ties fall back
 * to the prior heuristics: q4+ before sub-q4, then bigger parameter count, then higher-fidelity quant.
 */
export function compareLlmCandidates(a: CuratedModel, b: CuratedModel): number {
  const intel = (b.metadata?.intelligenceIndex ?? 0) - (a.metadata?.intelligenceIndex ?? 0);
  if (intel !== 0) return intel;
  const aSubQ4 = SUB_Q4_QUANTS.has(a.runtime.quantization ?? '') ? 1 : 0;
  const bSubQ4 = SUB_Q4_QUANTS.has(b.runtime.quantization ?? '') ? 1 : 0;
  if (aSubQ4 !== bSubQ4) return aSubQ4 - bSubQ4;
  const params = (b.parameterScale ?? 0) - (a.parameterScale ?? 0);
  if (params !== 0) return params;
  return (QUANT_QUALITY_RANK[b.runtime.quantization ?? ''] ?? 0) - (QUANT_QUALITY_RANK[a.runtime.quantization ?? ''] ?? 0);
}

/**
 * The order among rows that already FIT a machine, which is where `pickBestFittingLlms` uses it: a row the curators prefer
 * (`metadata.preferredDefault`) before any other, then {@link compareLlmCandidates}, and a tie that survives that goes to the
 * row whose files hold the model's MTP head (`runtime.speculativeDecoding`), so a build that can draft beats one that cannot.
 * It is a separate function on purpose. `getRecommendedVisionModel` sorts with `compareLlmCandidates` and no fit check of its
 * own, so a preference put there would hand a 37 GB model to a 16 GB card, and the MTP tie-break would move the vision model
 * to a tag the node may not hold.
 */
function compareFitCandidates(a: CuratedModel, b: CuratedModel): number {
  return (
    Number(b.metadata?.preferredDefault === true) - Number(a.metadata?.preferredDefault === true) ||
    compareLlmCandidates(a, b) ||
    Number(b.runtime.speculativeDecoding === 'mtp') - Number(a.runtime.speculativeDecoding === 'mtp')
  );
}

/** Usable memory budget for inference, derived from the hardware profile. */
interface InferenceBudget {
  /** Memory a model may occupy (MB): discrete VRAM, usable unified RAM, or usable system RAM. */
  budgetMb: number;
  /** True when inference runs on the CPU out of system RAM (no GPU Ollama can offload to). */
  cpuOnly: boolean;
  /** GPU vendor key for catalog requirement matching ('cpu' when there is no usable GPU). */
  vendor: GpuVendorKey;
  /**
   * True on a memory-bandwidth-constrained shared-memory GPU — an x86 APU whose "VRAM"
   * is system RAM. There per-token speed is bound by active params, so selection caps
   * active size to prefer MoE / smaller-dense models. False for discrete VRAM, CPU, and
   * Apple Silicon (whose unified memory is high-bandwidth and runs dense models well).
   */
  bandwidthConstrained: boolean;
}

@Injectable()
export class ModelRegistryService implements OnModuleInit {
  /**
   * Tracked model states. In memory only: what is pulled or loaded is re-read from the engines, which
   * are the authority on it. The one thing here only the operator can say — which models are pinned —
   * is persisted apart, in {@link pins}.
   */
  private readonly trackedModels = new Map<string, TrackedModel>();

  /**
   * The tracked models this Hub loaded itself ({@link markHubLoaded}), as opposed to ones the
   * registry only found resident (an app's request made Ollama load it, and `GET /models/tracked`
   * reconciled it to `loaded`). `loaded` says the model is in memory; this says whose load it was,
   * and the request path may unload only the Hub's own ({@link getEvictionCandidates}).
   */
  private readonly hubLoaded = new Set<string>();

  /**
   * The catalog ids the operator pinned, whether or not the model is tracked or in memory right now,
   * persisted to `inference-pinned-models.json` (see `pinned-models-record.ts`) and read back at boot.
   * A model tracked while its id is here is tracked pinned, so a pin survives the Hub restarting, the
   * model being unloaded and loaded again, and the registry forgetting it in between.
   */
  private readonly pins = new Set<string>();
  /** The read of the persisted pins at boot; every write waits for it, so the file is never replaced before it is read. */
  private pinsRead: Promise<void> = Promise.resolve();
  /** Writes in the order they were asked for, each of the whole set as it stands when it runs. */
  private pinsWrite: Promise<void> = Promise.resolve();
  /** Bumped by {@link forgetPins}. See {@link currentPinGeneration}. */
  private pinGeneration = 0;

  /**
   * `@Optional()` so the many tests that build a registry from the logger alone keep working; with no
   * Lemonade or Ollama backend nothing is filtered, as before. See {@link engineOffers}.
   */
  constructor(
    private readonly logger: LoggerService,
    @Optional() private readonly lemonade?: LemonadeBackend,
    @Optional() private readonly ollama?: OllamaBackend,
  ) {}

  async onModuleInit(): Promise<void> {
    this.logger.info(`[ModelRegistry] Loaded ${CURATED_MODELS.length} curated models`);
    await this.restorePins();
  }

  /**
   * Reads the pins the last Hub process persisted. Awaited at boot (`onModuleInit`), before
   * anything tracks a model, so a pinned model is tracked pinned from the first time this process sees
   * it; `InferenceRouterService.readoptPinnedModels` then finds the ones an engine still holds. A file
   * that cannot be read costs the restored pins, never the boot.
   */
  restorePins(): Promise<void> {
    this.pinsRead = readPinnedModels()
      .then((record) => {
        if (!record || record.pinned.length === 0) return;
        for (const catalogId of record.pinned) {
          this.pins.add(catalogId);
          const tracked = this.trackedModels.get(catalogId);
          if (tracked) this.markPinned(tracked);
        }
        this.logger.info(`[ModelRegistry] Restored ${record.pinned.length} pinned model(s): ${record.pinned.join(', ')}`);
      })
      .catch((error) => {
        this.logger.warn(`[ModelRegistry] Could not read the persisted pins: ${error instanceof Error ? error.message : String(error)}`);
      });
    return this.pinsRead;
  }

  /**
   * Unpin every model and remove the persisted pins, for a factory reset. Without it the reset Hub
   * read the old pins back at its next boot and pinned them again. Returns the catalog ids it unpinned.
   * The models stay in memory, as after an unpin. `InferenceRouterService.forgetPinnedModels` unloads
   * them from their engines.
   */
  async forgetPins(): Promise<string[]> {
    this.pinGeneration++;
    // A boot still reading the file would add the old pins back after they were cleared.
    await this.pinsRead;
    const forgotten = new Set(this.pins);
    if (this.pins.size > 0) {
      this.logger.info(`[ModelRegistry] Unpinned ${this.pins.size} model(s) for the factory reset: ${[...this.pins].join(', ')}`);
    }
    this.pins.clear();
    for (const [catalogId, tracked] of this.trackedModels) {
      if (tracked.pinned) {
        forgotten.add(catalogId);
        tracked.pinned = false;
        if (tracked.state === 'pinned') tracked.state = 'loaded';
      }
    }
    // Behind the writes already queued, so none of them puts the old pins back afterwards.
    this.pinsWrite = this.pinsWrite
      .then(() => removePinnedModels())
      .catch((error) => {
        this.logger.warn(`[ModelRegistry] Could not remove the persisted pins: ${error instanceof Error ? error.message : String(error)}`);
      });
    await this.pinsWrite;
    return [...forgotten];
  }

  /**
   * Read when a pin is asked for and compared before it lands. A pin whose model was still loading
   * when a factory reset forgot the pins would otherwise pin it again on the reset Hub.
   */
  currentPinGeneration(): number {
    return this.pinGeneration;
  }

  /** Resolves once every pin change made so far has been written (or failed to be). */
  pinsPersisted(): Promise<void> {
    return this.pinsWrite;
  }

  /** Queues a write of the pins as they stand when it runs. Never throws. */
  private persistPins(): void {
    this.pinsWrite = this.pinsWrite
      .then(() => this.pinsRead)
      .then(() => writePinnedModels({ pinned: [...this.pins] }))
      .catch((error) => {
        this.logger.warn(`[ModelRegistry] Could not persist the pinned models: ${error instanceof Error ? error.message : String(error)}`);
      });
  }

  /** Pinned, and `pinned` as its state when it is in memory: a pinned model never reads as merely `loaded`. */
  private markPinned(tracked: TrackedModel): void {
    tracked.pinned = true;
    if (tracked.state === 'loaded') tracked.state = 'pinned';
  }

  /** Get the curated catalog */
  getCatalog(): CuratedModel[] {
    return CURATED_MODELS;
  }

  /**
   * Every backend id in the catalog, for the longest-match rule in
   * `model-availability.util` (`isOllamaTagForCatalogModel`). Callers that test a single
   * curated model against Ollama's tag list pass this so a tag naming a more specific
   * row (`qwen3.8:27b-mtp-q4_K_M`) is not also credited to the shorter one (`qwen3.8:27b`).
   */
  getCatalogBackendModelIds(): string[] {
    return CURATED_MODELS.map((model) => model.backendModelId);
  }

  /**
   * Filter catalog by hardware tier. Platform-specific filtering is applied by getModelsForHardware.
   * Also drops a row its engine's server has said it cannot supply ({@link engineOffers}); every
   * browsing, recommendation and pull-evaluation path goes through here, so none of them offers it.
   *
   * Leaves out a refusal-ablated build (`isRefusalAblated`) unless `includeAblated` is set, so no picker, default or
   * recommendation reads one. Only the pull check asks for it, when a person names the build.
   */
  getModelsForTier(tier: HardwareTier, options?: { includeAblated?: boolean }): CuratedModel[] {
    const tierKey = tier === 'cpu-only' ? 'cpuOnly' : tier;
    if (tier === 'insufficient') return [];
    return CURATED_MODELS.filter((m) => {
      if (isCloudProxyModel(m)) return false;
      if (options?.includeAblated !== true && isRefusalAblated(m)) return false;
      if (!this.engineOffers(m)) return false;
      const rec = m.tiers[tierKey as keyof typeof m.tiers];
      return rec === 'recommended' || rec === 'available';
    });
  }

  /**
   * False only when the model's engine has said it cannot supply the model.
   *
   * The Lemonade rows name models in lemonade-server 2026.39.1's registry, but a host runs whatever
   * Lemonade it has — every fleet Lemonade node runs the 10.2.0 apt package, which lacks 13 of the 41
   * rows, among them every default the recommender picked for a Lemonade node (Gemma-4-12B-it-GGUF on
   * a 3080, Qwen3.8-27B-GGUF on a 7900 XTX, Qwen3.6-35B-A3B-GGUF on Strix Halo). Offering, recommending
   * or pre-pulling those ends in a failed download. An Ollama older than a row's `minEngineVersion` is
   * refused that row's download by Ollama's registry (HTTP 412): Settings > AI offered Gemma 4 E2B to
   * Ollama 0.30.8, which needs 0.30.9. An engine that has not been read (or cannot say) filters nothing,
   * and a model the engine already has stays offered.
   */
  private engineOffers(model: CuratedModel): boolean {
    if (model.backend === 'lemonade') return this.lemonade?.offersModel(model.backendModelId) !== false;
    if (model.backend === 'ollama') return this.ollama?.offersModel(model.backendModelId) !== false;
    return true;
  }

  /**
   * Filter the tier catalog against the detected host platform. A missing or unknown platform is
   * treated as legacy/unknown data and keeps the historical tier-only behavior. Host-served rows
   * can optionally remain visible because their endpoint may be on another machine; they are never
   * included in automatic local recommendations unless the platform matches.
   */
  getModelsForHardware(
    tier: HardwareTier,
    profile: HardwareProfile,
    options?: { includeRemoteHostBackends?: boolean; includeAblated?: boolean },
  ): CuratedModel[] {
    const models = this.getModelsForTier(tier, { includeAblated: options?.includeAblated });
    const platform = profile.os?.platform;
    if (!isHostPlatform(platform)) return models;

    return models.filter(
      (model) =>
        model.requirements.supportedPlatforms?.includes(platform) !== false ||
        (options?.includeRemoteHostBackends === true && HOST_SERVED_BACKENDS.has(model.backend)),
    );
  }

  /** Get recommended models for a tier (default pulls) */
  getRecommendedModels(tier: HardwareTier, profile?: HardwareProfile): CuratedModel[] {
    const tierKey = tier === 'cpu-only' ? 'cpuOnly' : tier;
    if (tier === 'insufficient') return [];
    const models = profile ? this.getModelsForHardware(tier, profile) : this.getModelsForTier(tier);
    return models.filter((m) => m.tiers[tierKey as keyof typeof m.tiers] === 'recommended');
  }

  /**
   * Get hardware-aware recommendations: the best-fit LLMs for every locally runnable backend computed from the catalog (best
   * first; index 0 is what app bootstrap auto-installs), followed by the tier's recommended non-LLM
   * models (voice/STT). LLM sizing is derived from each model's real footprint vs. the hardware
   * budget, so it stays consistent with the catalog instead of a parallel hand-maintained table.
   */
  getRecommendedModelsForHardware(tier: HardwareTier, profile: HardwareProfile): CuratedModel[] {
    if (tier === 'insufficient') return [];
    const nonLlmRecommended = this.getRecommendedModels(tier, profile).filter((m) => m.modality !== 'llm');
    return [...this.selectLlmsForHardware(profile, tier), ...nonLlmRecommended];
  }

  /**
   * The default embedding model recommended for the tier, on a given backend (default
   * 'ollama'; Lemonade's is `nomic-embed-text-v1-5-lemonade`, the same v1.5 weights, so
   * vectors from either engine search the same index). Picked independently of
   * the chat LLM so memory/RAG consumers (e.g. the companion-memory app's pgvector
   * store) always receive a usable embeddings model. Returns null for an insufficient
   * tier, or when no embedding model is recommended for that backend — callers must
   * handle that gracefully (e.g. a Lemonade-only host with no Ollama installed) rather
   * than falling back to a different backend's model ID, which would be unreachable.
   */
  getRecommendedEmbeddingModel(tier: HardwareTier, backend: InferenceBackendType = 'ollama', profile?: HardwareProfile): CuratedModel | null {
    if (tier === 'insufficient') return null;
    return this.getRecommendedModels(tier, profile).find((m) => m.modality === 'embedding' && m.backend === backend) ?? null;
  }

  /**
   * The default vision-capable LLM recommended for the tier, on a given backend (default
   * 'ollama'). Vision models are standard LLMs with image input support — they're picked
   * from the LLM catalog entries that have `metadata.capabilities.vision === true` and
   * match the requested backend. Returns null when no vision model is available for the
   * tier on that backend.
   */
  getRecommendedVisionModel(tier: HardwareTier, backend: InferenceBackendType = 'ollama', profile?: HardwareProfile): CuratedModel | null {
    if (tier === 'insufficient') return null;
    const candidates = (profile ? this.getModelsForHardware(tier, profile) : this.getModelsForTier(tier)).filter(
      (m) =>
        m.modality === 'llm' && m.backend === backend && m.metadata?.capabilities?.vision === true && !isCloudProxyModel(m) && !isRefusalAblated(m),
    );
    if (candidates.length === 0) return null;
    candidates.sort(compareLlmCandidates);
    return candidates[0] ?? null;
  }

  /** Get default models to pin for a tier */
  getDefaultPinnedModels(tier: HardwareTier): CuratedModel[] {
    return this.getRecommendedModels(tier).filter((m) => m.runtime.pinnedByDefault);
  }

  /** Derive the usable inference memory budget (and target device) from the hardware profile. */
  private computeInferenceBudget(profile: HardwareProfile): InferenceBudget {
    const totalRamMb = profile.ram.totalMb;
    if (profile.gpu.unifiedMemory && GPU_INFERENCE_VENDORS.has(profile.gpu.vendor)) {
      // Shared-memory GPU (Apple Silicon, or an AMD APU): the GPU draws from system RAM
      // shared with the OS and apps. Only an x86 UMA APU is bandwidth-bound per token —
      // its "VRAM" is ordinary DDR/LPDDR system RAM. ARM unified-memory parts (Apple
      // Silicon, NVIDIA Grace) are purpose-built high-bandwidth and run dense models
      // well, so gate on the CPU arch rather than vendor (which also excludes them).
      const ordinaryRam = profile.cpu.arch === 'x86_64';
      const roomMb = isRyzenAiMax(profile) ? totalRamMb : Math.max(SMALL_COMPUTER_MODEL_BUDGET_MB, totalRamMb - ROOM_BESIDE_MODEL_WEIGHTS_MB);
      return {
        budgetMb: ordinaryRam ? Math.min(ordinaryRamBudgetMb(totalRamMb), roomMb) : Math.floor(totalRamMb * UNIFIED_MEMORY_BUDGET_FRACTION),
        cpuOnly: false,
        vendor: profile.gpu.vendor as GpuVendorKey,
        bandwidthConstrained: ordinaryRam,
      };
    }
    if (profile.gpu.available && profile.gpu.vramMb > 0 && GPU_INFERENCE_VENDORS.has(profile.gpu.vendor) && !cardTooSmallForModels(profile)) {
      // Discrete GPU (nvidia/amd): the model must fit in dedicated VRAM.
      return {
        budgetMb: Math.floor(profile.gpu.vramMb * VRAM_BUDGET_FRACTION),
        cpuOnly: false,
        vendor: profile.gpu.vendor as GpuVendorKey,
        bandwidthConstrained: false,
      };
    }
    // No GPU Ollama can offload to (none, or unsupported like Intel), or one too small to be worth it: run on the CPU
    // out of system RAM.
    return { budgetMb: ordinaryRamBudgetMb(totalRamMb), cpuOnly: true, vendor: 'cpu', bandwidthConstrained: false };
  }

  /**
   * Compute the best-fit LLMs for the hardware, best first, across every backend represented in the
   * LLM catalog (currently 'ollama', 'vllm', 'lemonade', and 'omlx') — not just Ollama. Each backend's picks are
   * computed independently (its own best-fit ranking, size-spanning selection) and concatenated, so
   * `getRecommendedModelsForHardware`'s result naturally contains a per-backend recommendation without
   * callers needing to ask for one explicitly; a caller resolving a specific active backend (see
   * InferenceEnvResolver / AppCredentialsService) filters this list down to `m.backend === active`.
   * Adding a backend with no catalog rows yet is a no-op here — it simply contributes nothing.
   */
  private selectLlmsForHardware(profile: HardwareProfile, tier = profile.tier): CuratedModel[] {
    const tierAllowedIds = new Set(this.getModelsForHardware(tier, profile).map((m) => m.id));
    const budget = this.computeInferenceBudget(profile);
    const backends = new Set(CURATED_MODELS.filter((m) => m.modality === 'llm').map((m) => m.backend));

    return Array.from(backends).flatMap((backend) => {
      const picks = this.pickBestFittingLlms(budget, tierAllowedIds, backend);
      if (picks.length > 0 || budget.cpuOnly) {
        return picks;
      }
      // A discrete GPU too small to hold any of this engine's models: fall back to CPU inference out of
      // system RAM so a tiny-GPU box still gets a usable, size-capped pick.
      return this.pickBestFittingLlms(
        {
          budgetMb: ordinaryRamBudgetMb(profile.ram.totalMb),
          cpuOnly: true,
          vendor: 'cpu',
          bandwidthConstrained: false,
        },
        tierAllowedIds,
        backend,
      );
    });
  }

  /**
   * Rank a given backend's catalog LLMs that fit a budget and return a short, best-first list that
   * spans small/medium/large size classes. Index 0 is always that backend's single best model: a row the
   * curators prefer (`metadata.preferredDefault`) if one fits, else the highest-scoring (see
   * {@link compareFitCandidates}). App bootstrap downloads it only for an app that has no suitable model on this node and
   * nothing suitable already downloading (`decideModelPrePull`). The remaining slots cover a useful
   * range of smaller options.
   */
  private pickBestFittingLlms(budget: InferenceBudget, tierAllowedIds: Set<string>, backend: InferenceBackendType): CuratedModel[] {
    const fitting = CURATED_MODELS.filter(
      (m) =>
        tierAllowedIds.has(m.id) &&
        m.backend === backend &&
        m.modality === 'llm' &&
        !isCloudProxyModel(m) &&
        !isRefusalAblated(m) &&
        m.requirements.gpuVendors.includes(budget.vendor) &&
        m.runtime.memoryFootprintMb <= budget.budgetMb &&
        (!budget.cpuOnly || (m.parameterScale ?? Number.POSITIVE_INFINITY) <= CPU_ONLY_MAX_PARAMETER_SCALE) &&
        // On a bandwidth-constrained APU, exclude high-active-param models: a large
        // dense model "fits" the shared budget but is too slow per token, so prefer
        // MoE / smaller-dense by active size.
        (!budget.bandwidthConstrained || activeParamsOf(m) <= APU_MAX_ACTIVE_PARAMS_B),
    );
    fitting.sort(compareFitCandidates);

    // Collapse quant variants of the same model down to one best entry per model, best first.
    const distinct: CuratedModel[] = [];
    const seenBaseIds = new Set<string>();
    for (const model of fitting) {
      const baseId = model.id.replace(QUANT_SUFFIX_RE, '');
      if (seenBaseIds.has(baseId)) continue;
      seenBaseIds.add(baseId);
      distinct.push(model);
    }
    if (distinct.length <= MAX_RECOMMENDED_LLMS) return distinct;

    // Build a size-spanning selection: the overall best, then the best of each size class present,
    // then fill remaining slots with the next-best models. Re-sorted best-first so index 0 stays
    // the single best model for auto-install.
    const selected: CuratedModel[] = [];
    const selectedIds = new Set<string>();
    const add = (model: CuratedModel | undefined) => {
      if (model && !selectedIds.has(model.id)) {
        selected.push(model);
        selectedIds.add(model.id);
      }
    };

    add(distinct[0]);
    for (const sizeClass of SIZE_CLASS_ORDER) {
      if (selected.length >= MAX_RECOMMENDED_LLMS) break;
      add(distinct.find((m) => sizeClassOf(m) === sizeClass));
    }
    for (const model of distinct) {
      if (selected.length >= MAX_RECOMMENDED_LLMS) break;
      add(model);
    }

    selected.sort(compareFitCandidates);
    return selected;
  }

  /** Get models by modality */
  getModelsByModality(modality: ModelModality): CuratedModel[] {
    return CURATED_MODELS.filter((m) => m.modality === modality);
  }

  /** Get models for a specific backend */
  getModelsByBackend(backend: InferenceBackendType): CuratedModel[] {
    return CURATED_MODELS.filter((m) => m.backend === backend);
  }

  /** Look up a curated model by ID */
  getCuratedModel(modelId: string): CuratedModel | undefined {
    return CURATED_MODELS.find((m) => m.id === modelId);
  }

  // ─── Tracked Model State ──────────────────────────────────────────────

  /** Get all tracked models */
  getTrackedModels(): TrackedModel[] {
    return Array.from(this.trackedModels.values());
  }

  /** Get a specific tracked model */
  getTrackedModel(catalogId: string): TrackedModel | undefined {
    return this.trackedModels.get(catalogId);
  }

  /**
   * Track a model (when pulling or loading). A model the operator pinned is tracked pinned, and
   * `loaded` is recorded as `pinned` for it (see {@link updateModelState}).
   */
  trackModel(catalogId: string, state: ModelState, backendModelId?: string): TrackedModel {
    const curated = this.getCuratedModel(catalogId);
    const existing = this.trackedModels.get(catalogId);
    const pinned = existing?.pinned === true || this.pins.has(catalogId);

    const tracked: TrackedModel = {
      catalogId,
      backend: curated?.backend ?? existing?.backend ?? 'ollama',
      backendModelId: backendModelId ?? curated?.backendModelId ?? catalogId,
      state: pinned && state === 'loaded' ? 'pinned' : state,
      pinned,
      memoryUsedMb: existing?.memoryUsedMb ?? curated?.runtime.memoryFootprintMb ?? 0,
      lastUsedAt: existing?.lastUsedAt,
      requestCount: existing?.requestCount ?? 0,
      pullProgress: state === 'pulling' ? (existing?.pullProgress ?? 0) : undefined,
    };

    this.trackedModels.set(catalogId, tracked);
    return tracked;
  }

  /**
   * Track as `pulled` the catalog model a request for `model` names, when it is not tracked yet and
   * its engine lists it as installed. A pull check of an installed model tracks it the same way
   * (`ModelPullerService.markAlreadyInstalled`). `listed` is what each engine that answered lists. A
   * row is named by its catalog id or its engine tag, `name` and `name:latest` alike. With
   * `omlxSpellings` it is also named by any name oMLX gives it, as the caller's own lookup of a
   * tracked model finds one.
   *
   * An Ollama row counts only when Ollama lists its own tag, which is what the Hub's load of it asks
   * for. A pull check is looser: it also credits the row with a tag that only starts with it
   * (`qwen3.8:27b-q8_0` for `qwen3.8:27b`). Tracked that way, a request would have the Hub unload
   * models for a load that then fails.
   *
   * The tracker lives in memory and a request's load is weighed only for a model it holds. Right
   * after a restart a model on disk that nothing has used yet is not tracked, so a request for it
   * went to the engine unweighed and Ollama loaded it where the Hub would have refused (#2539).
   *
   * Undefined, with nothing tracked, for a model the catalog does not know (a custom Ollama tag,
   * which the Hub never tracks) and for one no engine lists. Undefined too for a row it tracks
   * already, which it leaves as it is: a caller that waited for `listed` looks the model up again.
   */
  trackInstalledModel(
    model: string,
    listed: ReadonlyArray<{ backend: InferenceBackendType; models: readonly string[] }>,
    options: { omlxSpellings: boolean },
  ): TrackedModel | undefined {
    const row = CURATED_MODELS.find((candidate) => {
      if (this.trackedModels.has(candidate.id)) return false;
      const named =
        candidate.id === model ||
        sameModelId(candidate.backendModelId, model) ||
        (options.omlxSpellings && candidate.backend === 'omlx' && omlxModelsMatch(candidate.backendModelId, model));
      const models = named ? listed.find((entry) => entry.backend === candidate.backend)?.models : undefined;
      if (!models) return false;
      return candidate.backend === 'ollama'
        ? models.some((tag) => sameModelId(tag, candidate.backendModelId))
        : isServedModelForCatalog(candidate, [...models]);
    });
    if (!row) return undefined;
    this.logger.info(`[ModelRegistry] Tracking ${row.id}: ${row.backend} lists it and this Hub had not used it since it started`);
    return this.trackModel(row.id, 'pulled');
  }

  /**
   * Update model state. `loaded` on a pinned model records `pinned`: the pin is the operator's, and a
   * load that finds the model already in memory (`InferenceRouterService.adoptIfResident`, including a
   * request queued behind the pin of that very model) or loads it again after an unload must not show
   * it unpinned. The Hub UI reads `state === 'pinned'`; the `pinned` flag alone kept it out of eviction
   * while the UI said it was not pinned.
   */
  updateModelState(catalogId: string, state: ModelState, errorMessage?: string): void {
    const tracked = this.trackedModels.get(catalogId);
    if (tracked) {
      tracked.state = tracked.pinned && state === 'loaded' ? 'pinned' : state;
      // Out of memory, or on its way: whatever loads it next is a new load, and says whose it was.
      if (state !== 'loaded' && state !== 'pinned') this.hubLoaded.delete(catalogId);
      // Only this error's reason: Settings > AI shows it on the model's card, where an older failure's
      // reason would describe something that no longer holds.
      if (errorMessage) tracked.errorMessage = errorMessage;
      else delete tracked.errorMessage;
      if (state === 'pinned') this.pinModel(catalogId);
      if (state === 'loaded' || state === 'pinned') {
        tracked.lastUsedAt = Date.now();
      }
    }
  }

  /**
   * Record that this Hub loaded the model it tracks, which is what makes it an eviction candidate for
   * the request path. Only a load the Hub made calls this: `ModelPullerService.loadModel`. Adopting a
   * resident model or reconciling the registry with the engines (`updateModelState(…, 'loaded')`) does
   * not, because the model was loaded by whoever used the engine, who is likely to use it again.
   */
  markHubLoaded(catalogId: string): void {
    if (this.trackedModels.has(catalogId)) this.hubLoaded.add(catalogId);
  }

  /** Update pull progress */
  updatePullProgress(catalogId: string, progress: number): void {
    const tracked = this.trackedModels.get(catalogId);
    if (tracked) {
      tracked.pullProgress = progress;
    }
  }

  /** Pin a tracked model, and persist the pin so it outlives a Hub restart. An untracked id is not pinned. */
  pinModel(catalogId: string): void {
    const tracked = this.trackedModels.get(catalogId);
    if (tracked) {
      tracked.pinned = true;
      tracked.state = 'pinned';
      if (!this.pins.has(catalogId)) {
        this.pins.add(catalogId);
        this.persistPins();
      }
    }
  }

  /** Unpin a model, persisted pin included, whether or not it is tracked right now. */
  unpinModel(catalogId: string): void {
    const tracked = this.trackedModels.get(catalogId);
    if (tracked) {
      tracked.pinned = false;
      if (tracked.state === 'pinned') {
        tracked.state = 'loaded';
      }
    }
    if (this.pins.delete(catalogId)) {
      this.persistPins();
    }
  }

  /**
   * Whether the operator pinned `catalogId`: persisted, so true after a Hub restart for a model this
   * process has not tracked yet. What eviction consults for a resident model the registry has no entry
   * for (`MemoryManagerService.planEviction`).
   */
  isPinned(catalogId: string): boolean {
    return this.pins.has(catalogId) || this.trackedModels.get(catalogId)?.pinned === true;
  }

  /** Every catalog id the operator pinned, tracked or not, in the order they were pinned. */
  getPinnedCatalogIds(): string[] {
    return [...this.pins];
  }

  /** Record a model usage (for LRU eviction) */
  recordUsage(catalogId: string): void {
    const tracked = this.trackedModels.get(catalogId);
    if (tracked) {
      tracked.lastUsedAt = Date.now();
      tracked.requestCount++;
    }
  }

  /**
   * Eviction candidates sorted by score (worst first): the unpinned models in memory that this Hub
   * loaded itself ({@link markHubLoaded}). A model that is merely `loaded` in the registry because an
   * engine holds it is not one: it is evictable by an operator only, through the engines' own residency.
   */
  getEvictionCandidates(): TrackedModel[] {
    return Array.from(this.trackedModels.values())
      .filter((m) => !m.pinned && m.state === 'loaded' && this.hubLoaded.has(m.catalogId))
      .sort((a, b) => {
        // Score: lower = evict first
        const aLru = a.lastUsedAt ?? 0;
        const bLru = b.lastUsedAt ?? 0;
        // Oldest last used first
        if (aLru !== bLru) return aLru - bLru;
        // Fewest requests first
        return a.requestCount - b.requestCount;
      });
  }

  /** Remove a tracked model */
  removeTrackedModel(catalogId: string): void {
    this.trackedModels.delete(catalogId);
    this.hubLoaded.delete(catalogId);
  }

  /** Get all pinned models */
  getPinnedModels(): TrackedModel[] {
    return Array.from(this.trackedModels.values()).filter((m) => m.pinned);
  }

  /** Get loaded models (loaded + pinned) */
  getLoadedModels(): TrackedModel[] {
    return Array.from(this.trackedModels.values()).filter((m) => m.state === 'loaded' || m.state === 'pinned');
  }
}
