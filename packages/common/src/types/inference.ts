import type { HostPlatform } from './host-metrics.js';

// ─── Hardware Detection ─────────────────────────────────────────────────────

export interface HardwareProfile {
  gpu: {
    available: boolean;
    vendor: 'nvidia' | 'amd' | 'intel' | 'apple' | 'none';
    model: string;
    /** VRAM of the largest single card, in MB. See {@link poolVramMb} for what models can spread over. */
    vramMb: number;
    /**
     * How many discrete cards models are spread over, when more than one (Ollama splits a model that does
     * not fit one card across all of them). Linux AMD only, counted from sysfs; absent means one.
     */
    deviceCount?: number;
    /** Those cards' VRAM summed, in MB — the pool the process-memory figures are counted in. Absent means {@link vramMb}. */
    poolVramMb?: number;
    unifiedMemory: boolean;
    driverVersion: string;
    /** Container GPU runtime (e.g. ROCm/NVIDIA device passthrough). Optional on older profiles. */
    runtimeAvailable: boolean;
    /** Host ROCm stack detected via init-gpu-runtime probe. Linux AMD only; optional on older profiles. */
    hostRocmAvailable?: boolean;
    /** Host /dev/kfd is available for ROCm container apps (ComfyUI, etc.). Optional on older profiles. */
    hostRocmKfdAvailable?: boolean;
    /**
     * The HOST's NVIDIA driver answers `nvidia-smi`: init-gpu-runtime's `nvidia.json` probe named
     * the card and was written during the current host boot, or the host GPU-process timer wrote
     * a fresh `gpu_processes.json` for the nvidia vendor. The inference engine on the host uses
     * the card either way, so the tier follows this even while `runtimeAvailable` is false — that
     * flag stays the container's own view (no nvidia runtime means no CUDA for container apps).
     * NVIDIA only; optional on older profiles.
     */
    hostNvidiaAvailable?: boolean;
    /**
     * Which Docker backend the daemon is (from `docker info` OS/kernel). Drives GPU
     * setup guidance: Docker Desktop manages the container GPU runtime itself, a
     * native engine inside WSL2 needs nvidia-container-toolkit installed in the
     * distro, and native Linux needs it on the host. `apple-container` is Apple's `container`
     * runtime behind socktainer's Docker-compatible socket (experimental; no container GPU).
     * Optional on older profiles.
     */
    containerHostKind?: 'docker-desktop' | 'wsl-engine' | 'native-linux' | 'apple-container' | 'unknown';
  };
  npu: {
    available: boolean;
    model: string;
  };
  ram: {
    totalMb: number;
    /**
     * MemAvailable, read live (sampled every few seconds) on a Linux host; a boot-time snapshot
     * from the desktop host probe on macOS/Windows, where the container only sees the VM.
     */
    availableMb: number;
    /** `totalMb - availableMb` at the same sample. Optional — absent on older profiles / test fixtures. */
    usedMb?: number;
    /**
     * ISO time of the live MemAvailable sample behind `availableMb`. Absent when the figure is
     * a host-probe snapshot (macOS/Windows) or on older profiles — admission control caps on a
     * live figure only, since a snapshot cannot be trusted to have recovered.
     */
    sampledAt?: string;
  };
  cpu: {
    arch: 'x86_64' | 'arm64';
    cores: number;
    model: string;
  };
  /** Host operating system. Optional — absent on older profiles / test fixtures. */
  os?: {
    /** Node platform: 'darwin' | 'linux' | 'win32'. */
    platform: string;
    /** Friendly OS name, e.g. 'macOS', 'Ubuntu', 'Windows'. */
    name: string;
    /** Release codename when known (e.g. 'Tahoe', 'Sequoia'), else the numeric release. */
    version: string;
  };
  effectiveInferenceMemoryMb: number;
  tier: HardwareTier;
}

export type HardwareTier = 'high' | 'medium' | 'low' | 'cpu-only' | 'insufficient';

// ─── Memory Management ─────────────────────────────────────────────────────

export interface MemoryBudget {
  totalVramMb: number;
  totalRamMb: number;
  systemReservedRamMb: number;
  dockerOverheadMb: number;
  appContainerBudgetMb: number;
  modelBudgetVramMb: number;
  modelBudgetRamMb: number;
  /**
   * What every engine on this node holds right now, summed from {@link usage} — NOT what the
   * Hub's own router loaded. A model loaded by pool traffic, by an app calling the engine
   * directly, or by an out-of-band vLLM the operator started by hand is in here. Measured on
   * beta-red before this: the router had loaded nothing, so the budget read 0 of 10G while
   * nvidia-smi showed 9G held by vLLM and an Ollama runner.
   */
  modelUsedVramMb: number;
  modelUsedRamMb: number;
  /** Pinned figures are the Hub's own bookkeeping: only the router pins, so only it knows. */
  pinnedVramMb: number;
  pinnedRamMb: number;
  usage: ModelMemoryUsage;
}

/**
 * How one engine's share of `modelUsedVramMb` / `modelUsedRamMb` was established, in order of
 * preference: `process` is the only measurement, and the others stand in when there is none.
 */
export type ModelMemoryUsageSource =
  /**
   * The engine's process as the vendor tool sees it (`nvidia-smi` / `rocm-smi` per-process VRAM),
   * whether the Hub ran the tool itself or read the host probe's file of its output — on a
   * Docker-deployed Hub only the file can answer, and without one every engine is `engine` or
   * `unmeasured` here.
   */
  | 'process'
  /**
   * The engine's own accounting — Ollama `/api/ps` (`size_vram` on a discrete GPU, `size`
   * elsewhere). A plan, not a reading: on beta-red it said 1,533 MiB for a runner nvidia-smi
   * held at 2,926 MiB, the CUDA context and compute buffers being real VRAM it does not count.
   */
  | 'engine'
  /** The Hub's bookkeeping of models its own router loaded — used only when the engine cannot be asked. */
  | 'registry'
  /** The engine holds a model, but nothing on this node can size it. It contributes 0 and says so. */
  | 'unmeasured';

export interface ModelMemoryUsageEntry {
  backend: InferenceBackendType;
  /** Engine-native ids the engine holds in memory — or serves, for an engine started with its model. */
  models: string[];
  /** The pool the figure was counted against (`modelPoolFor`). */
  pool: 'vram' | 'ram';
  /** MB added to the pool's used figure. `null`, never 0, when `source` is `unmeasured`. */
  usedMb: number | null;
  source: ModelMemoryUsageSource;
}

/**
 * Where the budget's used figures came from, engine by engine.
 *
 * An `unmeasured` entry means the used figures are a floor, not the total: the engine is
 * holding a model this node has no way to size, so a reader that treats the remainder as free
 * will over-admit. The dashboard says so; so should any other consumer.
 */
export interface ModelMemoryUsage {
  sampledAt: string;
  /**
   * One entry per engine holding a model. An engine with nothing resident is absent, not zero. Beside a card too
   * small for models (`cardTooSmallForModels`) an engine has a `ram` entry and one for what it put on the card.
   */
  backends: ModelMemoryUsageEntry[];
}

// ─── Model Registry ─────────────────────────────────────────────────────────

/**
 * Every local inference backend, in the order status/listing endpoints report them.
 *
 * The single source of truth: {@link InferenceBackendType} is *derived* from this tuple rather than
 * declared beside it, so the union and the list cannot drift. Callers that need to walk every
 * backend must iterate this instead of writing their own literal array — the hand-maintained copies
 * this replaced were all typed `InferenceBackendType[]` (or built from injected instances), which
 * accepts a *subset* without complaint, so a newly added backend silently vanished from
 * `getStatus().backends`, the discovered-model list, `hub_list_inference_backends`, and pool
 * candidate selection with no compile error anywhere.
 */
export const INFERENCE_BACKEND_TYPES = ['ollama', 'vllm', 'lemonade', 'omlx', 'localai'] as const;

export type InferenceBackendType = (typeof INFERENCE_BACKEND_TYPES)[number];

export type ModelModality = 'llm' | 'tts' | 'stt' | 'image-gen' | 'embedding';
export type ModelPurpose = 'general' | 'coding' | 'reasoning' | 'fast' | 'voice' | 'transcription' | 'image' | 'embedding';

export type ModelState = 'available' | 'pulling' | 'pulled' | 'loading' | 'loaded' | 'pinned' | 'unloading' | 'error';

export type TierRecommendation = 'recommended' | 'available' | 'not-recommended';

/**
 * What the Hub would load a text model at on this node's empty card, for the model picker: the window,
 * the KV cache it would use for it, and whether that meets the context floors of the installed apps
 * it could serve. From the same arithmetic as the load itself (`InferenceRouterService.contextPlanFor`),
 * so the picker cannot promise a window the load will not give.
 */
export interface ModelContextPlan {
  /** Tokens. Null when not even the smallest window (4096) fits an empty card here. */
  window: number | null;
  /** Quantized only when the 16-bit cache cannot reach an installed app's floor and the engine offers it: `q8_0`, or `q4_0` when only it reaches the floor. */
  kvCacheType: 'f16' | 'q8_0' | 'q4_0';
  /**
   * Who sets the cache: `hub` (Lemonade, per model, as the Hub plans) or `server` (Ollama, one setting for
   * every model, `OLLAMA_KV_CACHE_TYPE`, as the operator stated it to the Hub).
   */
  kvCacheSetBy: 'hub' | 'server';
  /**
   * For an Ollama model short of an installed app's floor: the server cache setting that would reach it,
   * and the window it would give. The Hub cannot change it; the operator sets it on the daemon and states
   * it (`inferenceOllamaKvCacheType`). Null when nothing is short, or nothing more compact would reach it.
   */
  kvCacheAdvice: { type: 'q8_0' | 'q4_0'; window: number; setting: string } | null;
  /** `measured`: the per-token cost is measured (catalog or engine). `estimated`: a fixed assumption stood in. */
  basis: 'measured' | 'estimated';
  /** The model's catalog row was measured running with q8_0 (`runtime.kvCacheType`). */
  kvCacheMeasured: boolean;
  /** The largest floor among installed apps this model could serve, and whether `window` reaches it; null when none has one. */
  floor: { minContextLength: number; apps: string[]; met: boolean } | null;
}

export interface CuratedModel {
  id: string;
  backend: InferenceBackendType;
  backendModelId: string;
  modality: ModelModality;
  purpose: ModelPurpose;
  displayName: string;
  description: string;
  /**
   * Approximate parameter count in billions. Drives hardware-fit ranking
   * (bigger = more capable) and the CPU-only size cap. Set for LLMs; omitted
   * for non-sized modalities like TTS/STT.
   */
  parameterScale?: number;
  /**
   * Approximate ACTIVE parameter count in billions — the parameters actually read
   * per token. For dense models this equals `parameterScale`; for Mixture-of-Experts
   * (MoE) models it is the active-expert size (e.g. Qwen3-30B-A3B → 3), which is far
   * smaller than the total and is what governs per-token memory bandwidth on
   * shared-memory GPUs (Apple unified memory / AMD-Intel APUs). Falls back to
   * `parameterScale` when unspecified.
   */
  activeParameterScale?: number;
  requirements: {
    minVramMb: number;
    recommendedVramMb: number;
    minRamMb: number;
    diskMb: number;
    gpuVendors: ('nvidia' | 'amd' | 'intel' | 'apple' | 'cpu')[];
    /** Host platforms on which this backend/model combination is runnable locally. */
    supportedPlatforms?: HostPlatform[];
    npuRequired: boolean;
    minTier: HardwareTier;
    /**
     * The oldest engine release that can download this build, where the engine's registry says so:
     * Ollama's answers an older client with HTTP 412 ("requires a newer version of Ollama"), from the
     * `requires` field of the build's config blob. Absent when the build names none.
     */
    minEngineVersion?: string;
  };
  runtime: {
    contextWindow: number;
    maxTokens: number;
    reasoning: boolean;
    input: ('text' | 'image' | 'audio')[];
    quantization?: string;
    pinnedByDefault: boolean;
    memoryFootprintMb: number;
    /**
     * True when `memoryFootprintMb` was measured on a running engine (what its process held, less its
     * KV cache and compute buffers) instead of derived from the download. Context sizing then takes it
     * as the base and does not raise it to the file size: a gemma4 E2B/E4B download is mostly a
     * per-layer embedding table the engine leaves memory-mapped on the host, so the file is about twice
     * what the model holds on the card.
     */
    footprintMeasured?: boolean;
    /**
     * Measured MB of memory one token of context costs this model on its engine, for engines that
     * cannot report the model's geometry (Lemonade) or report it wrongly (Ollama drops a per-layer
     * `head_count_kv`). Absent: the engine's own figure, else the context ladder's assumption.
     */
    kvMbPerToken?: number;
    /**
     * A quantized KV cache type this model was MEASURED to run well with: `q8_0`, 34 bytes per 32 values
     * against 64, so twice the window in the same memory (Qwen 3.8 27B holds 65536 tokens on a 24 GiB
     * card where its 16-bit cache holds 32768). Informational: the Hub offers q8_0 to every llama.cpp
     * model on Lemonade when 16-bit cannot reach an installed app's floor, measured or not, and falls
     * back to 16-bit for one that fails to load with it (`InferenceBackend.kvCacheTypesFor`). The model
     * picker says which are measured. `kvMbPerToken` stays the 16-bit figure either way.
     */
    kvCacheType?: 'q8_0';
    /**
     * `mtp` when the build's files hold the model's trained multi-token-prediction head (`nextn_predict_layers`
     * of 1 in a GGUF header, `mtp.*` tensors in MLX safetensors). The engine drafts from it and verifies, so the
     * output is unchanged and decoding is faster. It says the head is there, not that the engine uses it:
     * Ollama's Qwen 4 tag sets `draft_num_predict` in its parameters and drafts unasked, while oMLX has a
     * per-model MTP switch that the Hub cannot set. The recommender prefers it between two otherwise equal rows.
     */
    speculativeDecoding?: 'mtp';
  };
  tiers: {
    high: TierRecommendation;
    medium: TierRecommendation;
    low: TierRecommendation;
    cpuOnly: TierRecommendation;
  };
  /**
   * Reference metadata sourced from the Artificial Analysis open-weights leaderboard
   * (artificialanalysis.ai, snapshot 2026-05). Optional: `creator`/`capabilities` are set for every
   * catalog LLM; `intelligenceIndex` and `perf` only for models present on the leaderboard. `perf`
   * figures are AA's cloud-hosted measurements — indicative only, since local speed depends on the
   * user's own hardware and quantization.
   */
  metadata?: {
    /** Model creator / lab, e.g. "Meta", "Alibaba", "DeepSeek". */
    creator?: string;
    /** Artificial Analysis Intelligence Index (higher = more capable). */
    intelligenceIndex?: number;
    capabilities?: {
      reasoning?: boolean;
      vision?: boolean;
      tools?: boolean;
      audio?: boolean;
    };
    perf?: {
      /** Median output tokens/second (AA cloud reference). */
      tokensPerSec?: number;
      /** Median latency to first chunk, seconds (AA cloud reference). */
      firstChunkSeconds?: number;
      /** Median end-to-end response time, seconds (AA cloud reference). */
      totalResponseSeconds?: number;
    };
    /**
     * A product choice by the catalog's curators, not a measurement: among the rows that fit a machine, the
     * recommender ranks a preferred one before the others, whatever their Intelligence Index. Fit, tier and the
     * engine's own listing still decide first whether a row is a candidate at all, so this never recommends
     * a model a machine cannot hold.
     */
    preferredDefault?: boolean;
    /**
     * Set only on a build somebody changed after its vendor released it. A row that carries this is never a default:
     * it is left out of the tier lists the pickers and the recommender read, and out of every automatic choice (the
     * recommender, `auto`, an app's default model, a utility model). A person gets it by naming it, as a pull by catalog id.
     */
    provenance?: {
      /** What was done to the weights. */
      modification: 'refusal-ablated';
      /** The Hugging Face repo the files come from. */
      sourceRepo: string;
      /** The commit of that repo the sizes and the card's facts were read at. */
      revision: string;
      license: string;
      /** The vendor model it was made from, and the steps between. */
      baseModel: string;
      /** Who vouches for the build, and how far. */
      review: string;
      /** The weight files a download holds, with their sizes in bytes. */
      files: ReadonlyArray<{ name: string; bytes: number }>;
    };
  };
}

export interface TrackedModel {
  catalogId: string;
  backend: InferenceBackendType;
  backendModelId: string;
  state: ModelState;
  pinned: boolean;
  pullProgress?: number;
  memoryUsedMb: number;
  lastUsedAt?: number;
  requestCount: number;
  errorMessage?: string;
}

// ─── Inference Router ───────────────────────────────────────────────────────

export type CloudProviderType = 'openai' | 'anthropic' | 'google' | 'github-copilot';

export interface CloudProviderConfig {
  provider: CloudProviderType;
  apiKey?: string;
  baseUrl?: string;
  defaultModel: string;
  enabled: boolean;
}

/** A cloud provider as `GET /api/inference/cloud-providers` reports it. The key itself is never sent. */
export interface CloudProviderStatus {
  provider: CloudProviderType;
  enabled: boolean;
  /** Whether the Hub holds a key for the provider. */
  configured: boolean;
  defaultModel: string;
  /** Where the provider's requests go. Present only when that is another server than the provider's own. */
  baseUrl?: string;
}

export interface InferenceModelInfo {
  id: string;
  object: 'model';
  created: number;
  owned_by: string;
  state: ModelState | 'available';
  backend: InferenceBackendType | 'cloud';
  modality: string[];
  local: boolean;
  context_window?: number;
  max_tokens?: number;
  /** The id the engine knows this model by, on a model the Hub tracks. `id` is then its catalog id. */
  backend_model_id?: string;
}

export interface InferenceStatus {
  hardwareTier: HardwareTier;
  backends: Array<{
    type: InferenceBackendType;
    running: boolean;
    healthy: boolean;
    url: string;
    modelsLoaded: number;
    /**
     * Models this backend is currently withholding because it was observed unable to serve them
     * (see `BackendHealthStatus.unservableModels`). Carried in BOTH id spaces — the engine-native
     * id and, where it maps onto the catalog, the catalog id — because the consumers hold one or
     * the other and none of them has a lookup table. Absent when nothing is withheld.
     */
    unservableModels?: string[];
  }>;
  models: InferenceModelInfo[];
  memoryBudget: MemoryBudget;
  cloudProviders: Array<{
    provider: CloudProviderType;
    enabled: boolean;
    configured: boolean;
  }>;
}

// ─── Backend Interface ──────────────────────────────────────────────────────

export interface BackendHealthStatus {
  running: boolean;
  healthy: boolean;
  /**
   * The backend's model *inventory* — what it has on disk and would accept a request for. It is
   * NOT proof that any of them can be served: Ollama's `/api/tags` happily lists a model whose
   * every `/api/generate` answers `model failed to load`. Read {@link unservableModels} alongside
   * it before routing work anywhere.
   */
  modelsLoaded: string[];
  /**
   * Ids from {@link modelsLoaded} the backend has actually been observed failing to serve, and is
   * withholding until that observation decays. Absent (rather than empty) when nothing is
   * withheld, so the common case is byte-identical to what this type carried before.
   *
   * This is the serving-capability half of the health contract, deliberately kept apart from
   * `modelsLoaded`: the inventory drives "is it installed" questions (the model puller, the
   * catalog's installed badge) that must keep seeing a model that is on disk but currently
   * unloadable, while routing must not.
   */
  unservableModels?: string[];
  error?: string;
}

/**
 * One model the engine says is IN MEMORY right now — not on disk.
 *
 * This type exists because `BackendHealthStatus.modelsLoaded` does not mean what its name
 * says (see its doc): it is inventory. Every field here is nullable on purpose, because
 * engines differ in what they will admit to, and a null that means "the engine did not
 * say" must never be rendered as a zero.
 */
export interface ResidentModel {
  id: string;
  /**
   * Bytes the engine's scheduler assigned to its GPU BACKEND. This is not a GPU memory
   * reading and must never be labelled VRAM.
   *
   * Measured on beta-max (Strix Halo, unified memory): the card's total VRAM is 2048 MB,
   * and ollama reported 7674223656 (7319 MiB) for a single 9B model — 3.5x the whole card.
   * Most of that allocation lives in host RAM reached through GTT. Calling this "bytes in
   * VRAM" would repeat, one level down, the exact mistake this type exists to correct:
   * "loaded means on disk" becoming "in VRAM means in host RAM".
   *
   * `null` when the engine reports residency but not size — most of them do not.
   */
  engineGpuBytes: number | null;
  /**
   * Total bytes the engine attributes to the model. Do NOT infer CPU offload from
   * `totalBytes - engineGpuBytes` on unified memory: on every node in the current fleet those two are equal
   * while up to 83% of the allocation is physically in host RAM, so the difference is a
   * scheduler bookkeeping artefact, not a placement measurement. Beside a discrete card the difference is what
   * the engine kept in RAM, the split `ollama ps` shows.
   */
  totalBytes: number | null;
  /** When the engine will evict it unless used again. `null` when it does not expire or does not say. */
  expiresAt: string | null;
  /**
   * The context window the model was actually loaded WITH, which is not necessarily the one
   * the catalog advertises — an engine short on memory will load a smaller window silently,
   * and that is a thing an operator debugging a truncated prompt needs to see.
   */
  contextLength: number | null;
  /** e.g. `Q4_K_M`. `null` when the engine does not report it. */
  quantization: string | null;
}

/**
 * What one backend can tell us about residency, and — as importantly — how it knows.
 *
 * `source` is not decoration. A caller must be able to tell "the engine was asked and said
 * nothing is loaded" from "this engine has no notion of loading", because the first is a
 * fact about the machine and the second is a fact about the software. Conflating them is
 * exactly the class of error that made `modelsLoaded` mean the wrong thing.
 */
export type ResidencySource =
  /** The engine was queried and answered — the only source that can report an empty list as a fact. */
  | 'measured'
  /** The engine serves exactly the model(s) it was started with, so its inventory IS its residency. */
  | 'implicit'
  /** The engine exposes no residency concept. `models` is null; it is not empty. */
  | 'unsupported'
  /** The engine could not be reached. `models` is null. */
  | 'unreachable';

export interface BackendResidency {
  backend: InferenceBackendType;
  source: ResidencySource;
  /** `null` whenever `source` is `unsupported` or `unreachable` — never an empty array in those cases. */
  models: ResidentModel[] | null;
  error?: string;
}

export interface ResidencyReport {
  backends: BackendResidency[];
  /** Models resident across all backends that could answer. */
  residentCount: number;
  sampledAt: string;
}

export interface BackendModelInfo {
  id: string;
  name: string;
  size: number;
  loaded: boolean;
}

export interface PullProgress {
  status: string;
  digest?: string;
  total?: number;
  completed?: number;
  percent: number;
}
