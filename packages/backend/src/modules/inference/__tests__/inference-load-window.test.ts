/**
 * The load path's context window, end to end on fleet numbers: the real router, memory manager,
 * residency service and catalog, against engines that behave as the fleet's do.
 *
 * Every scenario here was refused, mis-sized or double-loaded by the build that merged #1679
 * (dev 6c064c85d), as the audit of that PR reproduced against these same numbers:
 *
 * - beta-1 (RX 7900 XTX, 24,560 MB; 24,048 for models): an empty card refused qwen3.8:27b at 24,371 MB
 *   because the window was sized against the whole card and checked against the budget.
 * - beta-red (RTX 3080, 10,240 MB) and beta-3-glass (RTX 3070, 8,192 MB): gemma4:e4b, the fleet's
 *   default app model, was refused at the catalog's 10,813 MB while beta-red served it in 5,550 MiB.
 * - Lemonade saved a window below Hermes' 64000 floor while Hermes was still told 64000.
 * - An Ollama load the Hub made for a `/v1` request was at the Hub's window, so that very request
 *   reloaded it at Ollama's default.
 * - Lemonade's speech models were loaded with an 8192 ctx_size and charged 2 GB of KV cache.
 * - On unified memory, an eviction that worked was reported as a refusal: the re-measure reused
 *   the MemAvailable read before the unload.
 *
 * And, from the review of the fix itself:
 *
 * - gemma4:e4b still could not be pinned or loaded on a fresh 8 or 10 GB card: a measurement of it
 *   lived only in memory, so every Hub restart put the catalog's 10,813 MB back, and a card that had
 *   never served it could not get one.
 * - A Lemonade load sized its window to what was free beside an idle Ollama model, so beta-1 saved a
 *   window below Hermes' floor that an empty card holds.
 *
 * Since #1688 the catalog carries gemma4:e4b's measured footprint (4,362 MB, not the 10,813 derived
 * from its download), so a fresh 8 or 10 GB card now fits it on the catalog alone and loads it like
 * any other model. The trial load for a model only the catalog puts over the card is exercised where
 * the catalog still does: gemma4:e4b on a 6 GB card, and qwen3.8:27b, which no 8 or 10 GB card holds.
 *
 * Geometry is `/api/show` `model_info` and sizes `/api/tags`, `/api/ps` and nvidia-smi/rocm-smi as
 * read on the fleet 2026-09-29 (Ollama 0.34.0).
 */
import { describe, expect, it, vi } from 'vitest';
import { mock } from 'vitest-mock-extended';
import { KvCacheLoadError } from '../backends/lemonade-kv-cache.util';
import type { BackendResidency, CuratedModel, HardwareProfile, InferenceBackendType } from '@ci-hub/common/types';
import { LoggerService } from '@/core/logger/logger.service';
import { CacheService } from '@/core/cache/cache.service';
import { SessionUserCache } from '@/core/cache/session-user.cache';
import { ConfigurationService } from '@/core/config/configuration.service';
import { FilesystemService } from '@/core/filesystem/filesystem.service';
import { RegistrationService } from '@/modules/registration/registration.service';
import { FactoryResetService } from '@/modules/system/factory-reset.service';
import type { AppsRepository } from '@/modules/apps/apps.repository';
import { HubPoolLoadService, LOCAL_CANDIDATE_KEY } from '@/modules/hub-pool/hub-pool-load.service';
import { handoutContextLength } from '../app-model-handout';
import { InferenceBackendRegistry } from '../backends/backend-registry';
import type { InferenceBackend } from '../backends/backend.interface';
import type { CloudFallbackService } from '../cloud-fallback.service';
import { probeLocalSizing } from '../context-cost.util';
import type { GpuProcessSamplerService } from '../gpu-process-sampler.service';
import type { HardwareInspectorService } from '../hardware-inspector.service';
import { InferenceRouterService } from '../inference-router.service';
import { MemoryManagerService, modelMemoryCeilingMb } from '../memory-manager.service';
import { estimateContextCost, parseModelGeometry } from '../model-geometry.util';
import type { ModelPullerService } from '../model-puller.service';
import { ModelRegistryService } from '../model-registry.service';
import { ModelResidencyService } from '../model-residency.service';

// These scenarios pin the floor and eviction arithmetic to the context ladder, which a Lemonade model
// with no measured cost used to fall back to. The header-derived cost (`catalog/kv-geometry.generated.ts`)
// makes most of them fit trivially, so it is off here unless a test puts a row in.
const ggufTable = vi.hoisted(() => ({}) as Record<string, unknown>);
vi.mock('../catalog/kv-geometry.generated', () => ({ GGUF_KV_GEOMETRY: ggufTable }));

const MiB = 1024 * 1024;

/** `/api/show` `model_info` for gemma4:e4b, as the fleet's Ollama 0.34.0 returns it. */
const GEMMA4_E4B_INFO = {
  'general.architecture': 'gemma4',
  'gemma4.attention.head_count': 8,
  'gemma4.attention.head_count_kv': 2,
  'gemma4.attention.key_length': 512,
  'gemma4.attention.key_length_swa': 256,
  'gemma4.attention.shared_kv_layers': 18,
  'gemma4.attention.sliding_window': 512,
  'gemma4.attention.value_length': 512,
  'gemma4.attention.value_length_swa': 256,
  'gemma4.block_count': 42,
  'gemma4.context_length': 131072,
  'gemma4.embedding_length': 2560,
};
/** `/api/show` `model_info` for qwen3.8:27b (a `qwen35`: Ollama runs it on one slot). */
const QWEN38_27B_INFO = {
  'general.architecture': 'qwen35',
  'qwen35.attention.head_count': 24,
  'qwen35.attention.head_count_kv': 4,
  'qwen35.attention.key_length': 256,
  'qwen35.attention.value_length': 256,
  'qwen35.block_count': 65,
  'qwen35.context_length': 262144,
  'qwen35.embedding_length': 5120,
  'qwen35.full_attention_interval': 4,
};
const OLLAMA_MODELS: Record<string, { info: Record<string, unknown>; tagBytes: number }> = {
  'gemma4:e4b': { info: GEMMA4_E4B_INFO, tagBytes: 9_608_350_718 },
  'qwen3.8:27b': { info: QWEN38_27B_INFO, tagBytes: 17_741_872_154 },
};

/** `gpuMb` below `psMb` is a model Ollama put partly in system RAM (`size_vram` < `size`). */
type Resident = { id: string; ctx: number; psMb: number; processMb: number; gpuMb?: number };

/**
 * Ollama as the scheduler behaves: a load with no `num_ctx` runs at `OLLAMA_CONTEXT_LENGTH`, and a
 * request at any other window than the resident one reloads the model (`num_ctx` is a load
 * parameter). Sizes of what the Hub loads come from `sizeOf`; what the fleet was measured holding
 * is put in place with `hold`.
 */
class FakeOllama {
  readonly type = 'ollama' as const;
  resident = new Map<string, Resident>();
  /** What `/api/tags` lists: on disk, loaded or not. */
  readonly installed = new Set(Object.keys(OLLAMA_MODELS));
  loads: { id: string; ctx: number }[] = [];
  /** The factory reset's unloads, at the address the Hub is configured with. */
  configuredUnloads: { id: string; embedding: boolean }[] = [];
  /** The configured address does not answer, as with a Hub whose Ollama is down. */
  configuredDown = false;

  constructor(
    private readonly defaultWindow: number,
    private readonly sizeOf: (id: string, ctx: number) => { psMb: number; processMb: number; gpuMb?: number } = () => ({
      psMb: 1000,
      processMb: 1500,
    }),
  ) {}

  hold(id: string, ctx: number, psMb: number, processMb: number): void {
    this.resident.set(id, { id, ctx, psMb, processMb });
  }

  /** An app's request reaching the engine: true when it had to (re)load the model. */
  request(id: string, numCtx: number | null): boolean {
    const runsAt = numCtx ?? this.defaultWindow;
    if (this.resident.get(id)?.ctx === runsAt) return false;
    this.load(id, runsAt);
    return true;
  }

  private load(id: string, ctx: number): void {
    this.loads.push({ id, ctx });
    this.resident.set(id, { id, ctx, ...this.sizeOf(id, ctx) });
  }

  processRows(): { pid: number; processName: string; vramMb: number }[] {
    return [...this.resident.values()].map((model, index) => ({
      pid: 1000 + index,
      processName: '/usr/local/lib/ollama/llama-server',
      vramMb: model.processMb,
    }));
  }

  backend(): Record<string, unknown> {
    return {
      type: this.type,
      getBaseUrl: () => 'http://fake-ollama:11434',
      healthCheck: async () => ({ running: true, healthy: true, modelsLoaded: [...this.installed] }),
      // As `OllamaBackend.matchesModel` does: a prefix counts, so nomic-embed-text-v2-moe reads as nomic-embed-text.
      isModelLoaded: async (id: string) => [...this.resident.keys()].some((name) => name === id || name.startsWith(id)),
      loadModel: async (id: string, options?: { contextLength?: number }) => this.load(id, options?.contextLength ?? this.defaultWindow),
      unloadModel: async (id: string) => {
        this.resident.delete(id);
      },
      residentAtConfiguredEndpoint: async () => (this.configuredDown ? null : [...this.resident.keys()]),
      unloadAtConfiguredEndpoint: async (id: string, options?: { embedding?: boolean }) => {
        this.configuredUnloads.push({ id, embedding: options?.embedding === true });
        this.resident.delete(id);
      },
      contextCostForModel: async (id: string) => {
        const model = OLLAMA_MODELS[id];
        return model ? estimateContextCost({ geometry: parseModelGeometry(model.info), weightBytes: model.tagBytes }) : null;
      },
      listResident: async (): Promise<BackendResidency> => ({
        backend: 'ollama',
        source: 'measured',
        models: [...this.resident.values()].map((model) => ({
          id: model.id,
          engineGpuBytes: (model.gpuMb ?? model.psMb) * MiB,
          totalBytes: model.psMb * MiB,
          expiresAt: null,
          contextLength: model.ctx,
          quantization: null,
        })),
      }),
    };
  }
}

/**
 * Lemonade: one saved window per model, no window per request, no per-model sizes. Its inventory lists
 * the models these cases load as downloaded, so a load reaches the fit check rather than the
 * not-downloaded refusal that comes first.
 */
class FakeLemonade {
  readonly type = 'lemonade' as const;
  /** `provisional` only when the load said its window is not to replace a larger saved one. */
  loads: { id: string; ctx: number | undefined; provisional?: true }[] = [];
  /** The KV cache each load asked for, beside `loads`. */
  caches: (string | undefined)[] = [];
  /** Models marked unable to run a quantized cache (`markKvCacheUnsupported`). */
  marked: string[] = [];

  /**
   * `offersQ8`: whether this Lemonade offers q8_0 for its llama.cpp models (2026.x does, 10.2.0 does
   * not). `failsQ8`: a q8_0 load throws as a model without flash attention would; a 16-bit one, the
   * same model loaded the old way, still works unless `failsAll`. `offersQ4` adds q4_0 after q8_0, as
   * the Hub's Lemonade backend offers it; `failsQ4` fails a q4_0 load as `failsQ8` does a q8_0 one.
   */
  constructor(private readonly opts: { offersQ8?: boolean; offersQ4?: boolean; failsQ8?: boolean; failsQ4?: boolean; failsAll?: boolean } = {}) {}

  backend(): Record<string, unknown> {
    return {
      type: this.type,
      getBaseUrl: () => 'http://fake-lemonade:13305',
      healthCheck: async () => ({
        running: true,
        healthy: true,
        modelsLoaded: ['Gemma-4-E4B-it-GGUF', 'Qwen3.8-27B-GGUF', 'kokoro-v1', 'Whisper-Base', 'Whisper-Large-v3-Turbo'],
      }),
      isModelLoaded: async () => false,
      loadModel: async (id: string, options?: { contextLength?: number; provisionalWindow?: boolean; kvCacheType?: string }) => {
        if (options?.kvCacheType === 'q8_0' && this.opts.failsQ8) {
          throw new KvCacheLoadError('q8_0', new Error('V cache quantization requires flash_attn'));
        }
        if (options?.kvCacheType === 'q4_0' && this.opts.failsQ4) {
          throw new KvCacheLoadError('q4_0', new Error('V cache quantization requires flash_attn'));
        }
        if (this.opts.failsAll) throw new Error('llama-server exited with code 1');
        this.loads.push({ id, ctx: options?.contextLength, ...(options?.provisionalWindow ? { provisional: true as const } : {}) });
        this.caches.push(options?.kvCacheType);
      },
      kvCacheTypesFor: (model: CuratedModel) =>
        (this.opts.offersQ8 || this.opts.offersQ4) && model.modality === 'llm' && !this.marked.includes(model.backendModelId)
          ? this.opts.offersQ4
            ? ['q8_0', 'q4_0']
            : ['q8_0']
          : [],
      markKvCacheUnsupported: (model: CuratedModel) => {
        this.marked.push(model.backendModelId);
      },
      unloadModel: async () => undefined,
      weightsOnDiskMb: async () => null,
      listResident: async (): Promise<BackendResidency> => ({ backend: 'lemonade', source: 'measured', models: [] }),
    };
  }
}

const dead = (type: InferenceBackendType) => ({
  type,
  getBaseUrl: () => '',
  healthCheck: async () => ({ running: false, healthy: false, modelsLoaded: [] }),
});

const discrete = (vendor: HardwareProfile['gpu']['vendor'], model: string, vramMb: number): HardwareProfile => ({
  gpu: { available: true, vendor, model, vramMb, unifiedMemory: false, driverVersion: '', runtimeAvailable: true },
  npu: { available: false, model: '' },
  ram: { totalMb: 32_000, availableMb: 29_000, sampledAt: '2026-09-29T00:00:00.000Z' },
  cpu: { arch: 'x86_64', cores: 16, model: 'x' },
  effectiveInferenceMemoryMb: vramMb,
  tier: 'high',
});

const BETA_1 = discrete('amd', 'Radeon RX 7900 XTX', 24_560);
const BETA_RED = discrete('nvidia', 'GeForce RTX 3080', 10_240);
const BETA_3_GLASS = discrete('nvidia', 'GeForce RTX 3070', 8_192);
/**
 * No fleet node has one. It is the card the catalog still puts gemma4:e4b over at the smallest
 * window: 4,362 MB, 384 of KV at 4096, the 1,024 MB margin and the 1,024 MB vision reserve come to
 * 6,794 against the 5,632 it gives a model, while the engine holds the model there in about 4,662.
 */
const SIX_GB_CARD = discrete('nvidia', '6 GB card', 6_144);

/**
 * What Ollama holds for gemma4:e4b at `ctx` tokens on four slots, from beta-red's reading at 16384
 * (nvidia-smi 5,550 MiB: 1,184 of KV, 320 of compute, 4,046 of weights, encoders and runtime), with
 * the KV scaled to the window. `/api/ps` reported 3,209 there whatever the process held.
 */
const gemma4E4bHeld = (_id: string, ctx: number) => ({ psMb: 3209, processMb: 4_046 + Math.round((ctx * 1_184) / 16_384) + 320 });

function world(opts: {
  profile: HardwareProfile;
  ollama?: FakeOllama;
  lemonade?: FakeLemonade;
  ollamaSlots?: number | null;
  /** The operator's `inferenceOllamaKvCacheType`. */
  ollamaKvCacheType?: 'f16' | 'q8_0' | 'q4_0' | null;
  installedApps?: string[];
  /** Unified memory: MemAvailable with nothing resident; the live reading subtracts what the engines hold. */
  freeWithNothingLoadedMb?: number;
}) {
  const logger = mock<LoggerService>();
  const ollama = opts.ollama ?? new FakeOllama(32_768);
  const lemonade = opts.lemonade ?? new FakeLemonade();
  const backends = new InferenceBackendRegistry(ollama.backend() as never, dead('vllm') as never, lemonade.backend() as never, dead('omlx') as never);
  const registry = new ModelRegistryService(logger);
  const sampler = { sampleVramByProcess: async () => ollama.processRows() } as unknown as GpuProcessSamplerService;
  const memoryManager = new MemoryManagerService(logger, registry, backends, new ModelResidencyService(backends, logger), sampler);

  // The inspector's live RAM sample is rate-limited: a caller gets the last sample unless it asks for a fresh one.
  const sampleRam = (): HardwareProfile => {
    const profile = structuredClone(opts.profile);
    if (opts.freeWithNothingLoadedMb !== undefined) {
      const held = [...ollama.resident.values()].reduce((sum, model) => sum + model.psMb, 0);
      profile.ram = { ...profile.ram, availableMb: opts.freeWithNothingLoadedMb - held, sampledAt: new Date().toISOString() };
      profile.effectiveInferenceMemoryMb = profile.ram.availableMb;
    }
    return profile;
  };
  let lastSample = sampleRam();
  const hardwareInspector = {
    getProfile: vi.fn(async (options?: { freshRam?: boolean }) => {
      if (options?.freshRam) lastSample = sampleRam();
      return structuredClone(lastSample);
    }),
  } as unknown as HardwareInspectorService;

  const engines = { ollama, lemonade } as const;
  const puller = {
    loadModel: vi.fn(async (catalogId: string, options?: { contextLength?: number; provisionalWindow?: boolean; kvCacheType?: 'f16' | 'q8_0' }) => {
      const curated = registry.getCuratedModel(catalogId);
      if (!curated) throw new Error(`no ${catalogId}`);
      if (registry.getTrackedModel(catalogId)) registry.updateModelState(catalogId, 'loading');
      else registry.trackModel(catalogId, 'loading');
      const backend = backends.get(curated.backend);
      await backend.loadModel(curated.backendModelId, {
        embedding: curated.modality === 'embedding',
        contextLength: options?.contextLength,
        ...(options?.provisionalWindow ? { provisionalWindow: true } : {}),
        // As ModelPullerService: the cache the plan sized the window for, for a text model.
        ...(curated.modality !== 'embedding' && options?.kvCacheType && { kvCacheType: options.kvCacheType }),
      });
      registry.updateModelState(catalogId, 'loaded');
    }),
    unloadModel: vi.fn(async (catalogId: string) => {
      const curated = registry.getCuratedModel(catalogId);
      if (!curated) throw new Error(`no ${catalogId}`);
      await backends.get(curated.backend).unloadModel(curated.backendModelId);
      registry.updateModelState(catalogId, 'pulled');
    }),
  } as unknown as ModelPullerService;
  const configuration = {
    getInferencePreferences: () => ({
      maxNumCtx: null,
      ollamaSlots: opts.ollamaSlots ?? null,
      ollamaKvCacheType: opts.ollamaKvCacheType ?? null,
      preferredModel: null,
    }),
  } as unknown as ConfigurationService;
  const apps = { getApps: async () => (opts.installedApps ?? []).map((appName) => ({ appName })) } as unknown as AppsRepository;
  // The pool's real record of what is in flight, which the eviction plan (and so the floor decision) reads.
  const poolLoad = new HubPoolLoadService();

  const router = new InferenceRouterService(
    logger,
    hardwareInspector,
    registry,
    memoryManager,
    mock<CloudFallbackService>(),
    backends,
    puller,
    configuration,
    poolLoad,
    apps,
  );
  vi.spyOn(router as unknown as { delay: (ms: number) => Promise<void> }, 'delay').mockResolvedValue(undefined);
  return { router, registry, memoryManager, logger, engines, hardwareInspector, poolLoad, puller };
}

describe('the load window on the fleet', () => {
  it('loads qwen3.8:27b on an empty beta-1 at 16384 instead of refusing it', async () => {
    const ollama = new FakeOllama(65_536);
    const { router } = world({ profile: BETA_1, ollama });

    await expect(router.loadTrackedModel('qwen3-8-27b', { origin: 'operator' })).resolves.toEqual({ loaded: true });

    // 32768 is 24,371 MB with the vision reserve, over the 24,048 the card has for models; 16384 is 23,347.
    expect(ollama.loads).toEqual([{ id: 'qwen3.8:27b', ctx: 16_384 }]);
  });

  describe('a measurement taken at a larger window than the one being loaded (retest 2026-10-01)', () => {
    it('steps gemma4:e4b down from its 65536 sighting on beta-red instead of charging it at every smaller window', async () => {
      const ollama = new FakeOllama(16_384, gemma4E4bHeld);
      const { router, memoryManager } = world({ profile: BETA_RED, ollama, ollamaSlots: 4 });
      // Seen at 65536 in 9,102 MiB (4,046 + 4,736 of KV + 320), then unloaded: the sighting is all that is left.
      ollama.hold('gemma4:e4b', 65_536, 3209, 9_102);
      await memoryManager.footprintSighting(BETA_RED, 'ollama', 'gemma4:e4b');
      ollama.resident.clear();
      memoryManager.invalidateObservation();

      await expect(router.loadTrackedModel('gemma4-e4b', { origin: 'operator' })).resolves.toEqual({ loaded: true });

      // 65536 is 10,126 MB with the vision reserve against the 9,728 the card gives models; charged unscaled
      // that was every window's price, and the load fell through to 4096. 32768 is 7,054.
      expect(ollama.loads).toEqual([{ id: 'gemma4:e4b', ctx: 32_768 }]);
    });

    it('loads qwen3.8:27b on beta-1 beside a resident gemma4 without unloading it, because both cards are budgeted', async () => {
      const twoCards: HardwareProfile = {
        ...BETA_1,
        gpu: { ...BETA_1.gpu, deviceCount: 2, poolVramMb: 49_120 },
        effectiveInferenceMemoryMb: 49_120,
      };
      const ollama = new FakeOllama(65_536);
      const { router } = world({ profile: twoCards, ollama });
      ollama.hold('gemma4:e4b', 65_536, 4_897, 4_897);

      await expect(router.loadTrackedModel('qwen3-8-27b', { origin: 'operator' })).resolves.toEqual({ loaded: true });

      expect(ollama.loads).toEqual([{ id: 'qwen3.8:27b', ctx: 65_536 }]);
      expect(ollama.resident.has('gemma4:e4b')).toBe(true);
    });
  });

  describe('a node whose Ollama slot count nothing states (beta-red ran four, 2026-10-01)', () => {
    const slotsWarnings = (logger: ReturnType<typeof world>['logger']) =>
      logger.warn.mock.calls.filter(([message]) => String(message).includes('OLLAMA_NUM_PARALLEL'));

    it('says so once, with the command that states it, instead of sizing for one slot in silence', async () => {
      const ollama = new FakeOllama(16_384, gemma4E4bHeld);
      const { router, logger } = world({ profile: BETA_RED, ollama });

      await router.loadTrackedModel('gemma4-e4b', { origin: 'operator' });
      await router.loadTrackedModel('gemma4-e4b', { origin: 'operator' });

      expect(slotsWarnings(logger)).toHaveLength(1);
      expect(String(slotsWarnings(logger)[0]?.[0])).toContain('cihub pool slots');
    });

    it('is quiet once the slots are stated', async () => {
      const ollama = new FakeOllama(16_384, gemma4E4bHeld);
      const { router, logger } = world({ profile: BETA_RED, ollama, ollamaSlots: 4 });

      await router.loadTrackedModel('gemma4-e4b', { origin: 'operator' });

      expect(slotsWarnings(logger)).toHaveLength(0);
    });
  });

  describe('gemma4:e4b, the fleet default app model, on 8 and 10 GB cards', () => {
    // beta-red, 2026-09-29: /api/ps 3,364,754,553 bytes at 16384; nvidia-smi 5,550 MiB; four slots.
    const servedOnBetaRed = (ollama: FakeOllama) => ollama.hold('gemma4:e4b', 16_384, 3209, 5550);

    it('loads on beta-red from the 5,550 MiB it was measured serving in, whatever the catalog says', async () => {
      const ollama = new FakeOllama(16_384);
      const { router, memoryManager } = world({ profile: BETA_RED, ollama, ollamaSlots: 4 });
      servedOnBetaRed(ollama);

      // Already resident: the load path takes it as it is.
      await expect(router.loadTrackedModel('gemma4-e4b', { origin: 'operator' })).resolves.toEqual({ loaded: true });
      expect(ollama.loads).toEqual([]);
      // The sighting outranks the catalog's figure for the pin too: even the 10,813 MB the row carried
      // before its footprint was measured, which refused the operator's pin before it reached the load path.
      await expect(memoryManager.canPinModel(BETA_RED, 10_813, { backend: 'ollama', backendModelId: 'gemma4:e4b' })).resolves.toEqual({
        canPin: true,
      });

      // It expires; the operator loads it again. Measured at 5,550 MiB at 16384, 32768 is charged
      // 5,550 + 16,384 × 0.09375 (gemma4's one-slot geometry already covers all four slots: core-2
      // holds it at 65536 on four in 3.4 GB) + the 1,024 MB vision reserve = 8,110, inside 9,728.
      ollama.resident.clear();
      memoryManager.invalidateObservation();
      await expect(router.loadTrackedModel('gemma4-e4b', { origin: 'operator' })).resolves.toEqual({ loaded: true });
      expect(ollama.loads).toEqual([{ id: 'gemma4:e4b', ctx: 32_768 }]);
    });

    // Nothing resident, nothing measured, the Hub just started: the case every fleet roll produced.
    // The catalog's derived 10,813 MB was over either card, so only a trial load at 4096 could admit
    // the model. Its measured 4,362 MB fits both, and the load is sized like any other, at the largest
    // window the estimate fits: 32768 on beta-red (9,482 MB of 9,728), 8192 on beta-3-glass (7,178 of
    // 7,680; 16384 would be 7,946).
    it.each([
      ['beta-red', BETA_RED, 32_768],
      ['beta-3-glass', BETA_3_GLASS, 8_192],
    ])('pins on a fresh %s on the catalog alone, at the window its fit check sizes, with no trial load', async (_node, profile, window) => {
      const ollama = new FakeOllama(16_384, gemma4E4bHeld);
      const { router, registry, memoryManager, logger } = world({ profile, ollama, ollamaSlots: 4 });

      await expect(router.pinTrackedModel('gemma4-e4b', { origin: 'operator' })).resolves.toEqual({ pinned: true });

      expect(ollama.loads).toEqual([{ id: 'gemma4:e4b', ctx: window }]);
      expect(registry.getTrackedModel('gemma4-e4b')?.state).toBe('pinned');
      expect(logger.warn).not.toHaveBeenCalledWith(expect.stringContaining('has never been measured'));
      // Measured as it landed all the same, so the next fit check, pin and handout use what it holds.
      await expect(memoryManager.footprintSighting(profile, 'ollama', 'gemma4:e4b')).resolves.toEqual({
        footprintMb: gemma4E4bHeld('gemma4:e4b', window).processMb,
        contextLength: window,
        source: 'process',
      });
    });

    // The setup wizard asks for every pin again when its install screen reloads or it runs a second
    // time. The pinned total held the model already. The check added it again: 9,916 MB of 7,680.
    it('pins it again on beta-3-glass, as the setup wizard asks after a reload, without counting it twice', async () => {
      const ollama = new FakeOllama(16_384, gemma4E4bHeld);
      const { router, registry } = world({ profile: BETA_3_GLASS, ollama, ollamaSlots: 4 });
      await expect(router.pinTrackedModel('gemma4-e4b', { origin: 'operator' })).resolves.toEqual({ pinned: true });

      await expect(router.pinTrackedModel('gemma4-e4b', { origin: 'operator' })).resolves.toEqual({ pinned: true });

      expect(ollama.loads).toEqual([{ id: 'gemma4:e4b', ctx: 8_192 }]);
      expect(registry.getTrackedModel('gemma4-e4b')?.state).toBe('pinned');
    });

    it("loads on a fresh beta-3-glass through /models/load and an operator's MCP hub_load_model, which share the load path", async () => {
      const ollama = new FakeOllama(16_384, gemma4E4bHeld);
      const { router } = world({ profile: BETA_3_GLASS, ollama, ollamaSlots: 4 });

      await expect(router.loadTrackedModel('gemma4-e4b', { origin: 'operator' })).resolves.toEqual({ loaded: true });
      expect([...ollama.resident.keys()]).toEqual(['gemma4:e4b']);
    });

    // An agent's key may not try a load (see below), but it needs none here: the catalog fits it.
    it("loads on a fresh beta-3-glass for an agent's MCP key too, which could not before the catalog was measured", async () => {
      const ollama = new FakeOllama(16_384, gemma4E4bHeld);
      const { router } = world({ profile: BETA_3_GLASS, ollama, ollamaSlots: 4 });

      await expect(router.loadTrackedModel('gemma4-e4b', { origin: 'agent' })).resolves.toEqual({ loaded: true });
      expect(ollama.loads).toEqual([{ id: 'gemma4:e4b', ctx: 8_192 }]);
    });
  });

  // A model never measured on this node, which the catalog alone says no empty card here holds, is
  // tried by an operator's Ollama load instead of refused: Ollama places it itself, and what it takes
  // is measured at once. Neither 8 nor 10 GB is such a card for gemma4:e4b any more (see above).
  describe('a load only the catalog refuses', () => {
    it('pins gemma4:e4b on a fresh 6 GB card, which the catalog puts it over even at 4096: the load is tried and measured', async () => {
      const ollama = new FakeOllama(16_384, gemma4E4bHeld);
      const { router, registry, memoryManager, logger } = world({ profile: SIX_GB_CARD, ollama, ollamaSlots: 4 });

      await expect(router.pinTrackedModel('gemma4-e4b', { origin: 'operator' })).resolves.toEqual({ pinned: true });

      // At the smallest window, since the estimate fits no window at all; nothing was evicted for it.
      expect(ollama.loads).toEqual([{ id: 'gemma4:e4b', ctx: 4_096 }]);
      expect(registry.getTrackedModel('gemma4-e4b')?.state).toBe('pinned');
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('gemma4-e4b has never been measured on this node'));
      // Measured as it landed, so the next fit check, pin and handout use 4,662 and not the estimate's 6,794.
      await expect(memoryManager.footprintSighting(SIX_GB_CARD, 'ollama', 'gemma4:e4b')).resolves.toEqual({
        footprintMb: 4_662,
        contextLength: 4_096,
        source: 'process',
      });
    });

    // Ollama makes room for a trial load itself, among runners apps loaded too: an operator may have
    // those unloaded, an agent's key may not (#1684), so an agent's load is refused on the catalog as before.
    it("does not try one for an agent's MCP key, whose loads may not unload what apps loaded", async () => {
      const ollama = new FakeOllama(16_384, gemma4E4bHeld);
      const { router } = world({ profile: SIX_GB_CARD, ollama, ollamaSlots: 4 });

      await expect(router.loadTrackedModel('gemma4-e4b', { origin: 'agent' })).resolves.toMatchObject({ loaded: false });
      await expect(router.pinTrackedModel('gemma4-e4b', { origin: 'agent' })).resolves.toMatchObject({ pinned: false });
      expect(ollama.loads).toEqual([]);
    });

    // beta-3-glass, 2026-09-30: qwen3.8:27b at 16384 on one slot, /api/ps 18,968,320,405 bytes of which
    // 4,798,839,519 on the card, nvidia-smi 6,104 MiB. The model is 16,920 MiB of weights; no 8 GB card holds it.
    it('keeps a tried model loaded but does not pin it when Ollama could not put it wholly on the card', async () => {
      const ollama = new FakeOllama(16_384, () => ({ psMb: 18_090, processMb: 6_104, gpuMb: 4_577 }));
      const { router, registry } = world({ profile: BETA_3_GLASS, ollama, ollamaSlots: 4 });

      const outcome = await router.pinTrackedModel('qwen3-8-27b', { origin: 'operator' });

      expect(ollama.loads).toEqual([{ id: 'qwen3.8:27b', ctx: 4_096 }]);
      expect(outcome).toMatchObject({ pinned: false, reason: expect.stringContaining('qwen3-8-27b is loaded, but not pinned') });
      expect(registry.getTrackedModel('qwen3-8-27b')?.state).toBe('loaded');
    });

    // The control for the two pin cases below: with nothing pinned, the same load on the same card is tried,
    // at 4096 because the catalog fits no window. If the catalog comes to fit this model on beta-red, as
    // #1688's measurement did for gemma4:e4b, this fails and the pin cases below no longer reach the trial.
    it('tries one on beta-red when the operator has pinned nothing, which the two cases below withhold', async () => {
      const ollama = new FakeOllama(16_384, () => ({ psMb: 18_090, processMb: 6_104, gpuMb: 4_577 }));
      const { router } = world({ profile: BETA_RED, ollama, ollamaSlots: 4 });

      await expect(router.loadTrackedModel('qwen3-8-27b', { origin: 'operator' })).resolves.toEqual({ loaded: true });
      expect(ollama.loads).toEqual([{ id: 'qwen3.8:27b', ctx: 4_096 }]);
    });

    it('does not try one while the operator has pinned another model on that Ollama, which could make room by unloading it', async () => {
      const ollama = new FakeOllama(16_384, () => ({ psMb: 18_090, processMb: 6_104, gpuMb: 4_577 }));
      const { router, registry } = world({ profile: BETA_RED, ollama, ollamaSlots: 4 });
      registry.trackModel('gemma3-1b', 'loaded');
      registry.pinModel('gemma3-1b');

      await expect(router.loadTrackedModel('qwen3-8-27b', { origin: 'operator' })).resolves.toMatchObject({ loaded: false });
      expect(ollama.loads).toEqual([]);
    });

    // PIN-2: after a Hub restart the pin is read back before this process has tracked the model, and
    // Ollama may still hold it; a trial load could have Ollama unload it to make room.
    // qwen3.8:27b, because only a model the catalog puts over beta-red reaches the trial: gemma4:e4b,
    // which this case used, has fit there since #1688, so it loaded whether or not the pin was honoured.
    it('does not try one after a Hub restart either, while the pin is persisted but the model not yet re-marked', async () => {
      const before = world({ profile: BETA_RED, ollama: new FakeOllama(16_384), ollamaSlots: 4 });
      before.registry.trackModel('gemma3-1b', 'loaded');
      before.registry.pinModel('gemma3-1b');
      await before.registry.pinsPersisted();

      const ollama = new FakeOllama(16_384, () => ({ psMb: 18_090, processMb: 6_104, gpuMb: 4_577 }));
      const { router, registry } = world({ profile: BETA_RED, ollama, ollamaSlots: 4 });
      await registry.onModuleInit();
      expect(registry.getTrackedModel('gemma3-1b')).toBeUndefined();

      await expect(router.loadTrackedModel('qwen3-8-27b', { origin: 'operator' })).resolves.toMatchObject({ loaded: false });
      expect(ollama.loads).toEqual([]);
    });

    it('still refuses on the catalog where the engine would not place the model itself (Lemonade)', async () => {
      // gemma4-e4b-lemonade: 6,724 MB, the ladder's 0.25 MB/token and the vision reserve: 8,772 at 4096.
      const lemonade = new FakeLemonade();
      const { router } = world({ profile: BETA_3_GLASS, lemonade });

      await expect(router.loadTrackedModel('gemma4-e4b-lemonade', { origin: 'operator' })).resolves.toMatchObject({ loaded: false });
      expect(lemonade.loads).toEqual([]);
    });

    it('on the request path, forwards a never-measured model to the engine rather than trying the load itself', async () => {
      // Ollama's own default window below 24 GiB of VRAM: no OLLAMA_CONTEXT_LENGTH on this node.
      const ollama = new FakeOllama(4_096, gemma4E4bHeld);
      const { router, registry, memoryManager, logger } = world({ profile: SIX_GB_CARD, ollama, ollamaSlots: 4 });
      registry.trackModel('gemma4-e4b', 'pulled');

      // Never seen here: only the catalog is known, and it charges 6,794 MB at 4096, over the 5,632 a
      // 6 GB card has. Refused on the request path, with nothing unloaded; the app's own request then
      // loads it, at the window it runs at, which a load by the Hub could only have guessed.
      await expect(router.prepareTrackedModel('gemma4:e4b', { numCtx: null })).resolves.toBeNull();
      expect(ollama.loads).toEqual([]);
      ollama.request('gemma4:e4b', null);
      memoryManager.invalidateObservation();
      await memoryManager.calculateBudget(SIX_GB_CARD);

      // Measured now, at 4,662 MB. Expired, and loaded again by the operator: the reserves charged on
      // top of the measurement are still over the card, but the model was seen serving in what is free,
      // so it loads at the window it was seen at, with a warning, rather than being refused.
      ollama.resident.clear();
      memoryManager.invalidateObservation();
      await expect(router.loadTrackedModel('gemma4-e4b', { origin: 'operator' })).resolves.toEqual({ loaded: true });
      expect(ollama.loads.at(-1)).toEqual({ id: 'gemma4:e4b', ctx: 4_096 });
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('was measured serving it here at 4096 in 4662 MB'));
    });
  });

  describe('what was measured survives a Hub restart', () => {
    it('sizes gemma4:e4b on beta-red from the measurement the last Hub process took, not from the catalog', async () => {
      const ollama = new FakeOllama(16_384, () => ({ psMb: 3209, processMb: 5550 }));
      ollama.hold('gemma4:e4b', 16_384, 3209, 5550);
      const before = world({ profile: BETA_RED, ollama, ollamaSlots: 4 });
      await before.memoryManager.calculateBudget(BETA_RED);
      await before.memoryManager.sightingsPersisted();

      // A fleet roll: a new Hub process, and the model expired from Ollama meanwhile.
      ollama.resident.clear();
      const after = world({ profile: BETA_RED, ollama, ollamaSlots: 4 });
      const fit = vi.spyOn(after.memoryManager, 'canFitModel');

      await expect(after.memoryManager.footprintSighting(BETA_RED, 'ollama', 'gemma4:e4b')).resolves.toEqual({
        footprintMb: 5550,
        contextLength: 16_384,
        source: 'process',
      });
      await expect(after.router.pinTrackedModel('gemma4-e4b', { origin: 'operator' })).resolves.toEqual({ pinned: true });
      // The catalog's measured row gives beta-red the same 32768, so the window alone cannot tell the
      // two apart. What the load is charged can: the measurement plus the KV above its window and the
      // vision reserve (see above), 8,110 MB, where the catalog would charge 9,482.
      expect(ollama.loads).toEqual([{ id: 'gemma4:e4b', ctx: 32_768 }]);
      expect(fit.mock.calls.map(([, footprintMb]) => footprintMb)).toEqual([8_110]);
    });

    it('does not carry a measurement over to other hardware', async () => {
      const ollama = new FakeOllama(16_384);
      ollama.hold('gemma4:e4b', 16_384, 3209, 5550);
      const before = world({ profile: BETA_RED, ollama, ollamaSlots: 4 });
      await before.memoryManager.calculateBudget(BETA_RED);
      await before.memoryManager.sightingsPersisted();

      ollama.resident.clear();
      const after = world({ profile: BETA_3_GLASS, ollama, ollamaSlots: 4 });
      await expect(after.memoryManager.footprintSighting(BETA_3_GLASS, 'ollama', 'gemma4:e4b')).resolves.toBeNull();
    });
  });

  describe("Lemonade's one saved window and Hermes' 64000-token floor", () => {
    it('loads gemma4-e4b-lemonade at 64000 on a 24 GB card with Hermes installed, where the handout alone said 32768', async () => {
      const lemonade = new FakeLemonade();
      const { router } = world({ profile: BETA_1, lemonade, installedApps: ['ci-hermes', 'ci-openclaw'] });

      await expect(router.loadTrackedModel('gemma4-e4b-lemonade', { origin: 'operator' })).resolves.toEqual({ loaded: true });

      expect(lemonade.loads).toEqual([{ id: 'Gemma-4-E4B-it-GGUF', ctx: 64_000 }]);
    });

    // 2026-11-10 on this card: the 27B's 16-bit cache holds 32768, so Hermes refused; with q8_0 it holds 65536.
    // Ollama runs one cache for every model (OLLAMA_KV_CACHE_TYPE), which the Hub cannot set: it sizes at
    // what the operator stated and says which setting would reach an app's floor. gemma4:e4b here costs
    // Ollama's own 0.09375 MB a token (the header table is stubbed out in this file).
    describe("Ollama's server-wide KV cache", () => {
      it('recommends the 8-bit cache where 16-bit falls short of Hermes floor and 8-bit reaches it', async () => {
        const { router, registry } = world({ profile: BETA_RED, installedApps: ['ci-hermes'] });
        const plan = await router.contextPlanFor(registry.getCuratedModel('gemma4-e4b') as CuratedModel, BETA_RED);

        expect(plan).toMatchObject({ kvCacheType: 'f16', kvCacheSetBy: 'server', floor: { minContextLength: 64_000, met: false } });
        expect(plan?.window).toBeLessThan(64_000);
        expect(plan?.kvCacheAdvice).toMatchObject({ type: 'q8_0', setting: 'OLLAMA_KV_CACHE_TYPE=q8_0' });
        expect(plan?.kvCacheAdvice?.window).toBeGreaterThanOrEqual(64_000);
      });

      it('sizes at the cache the operator stated, and has nothing to advise once it reaches the floor', async () => {
        const { router, registry } = world({ profile: BETA_RED, installedApps: ['ci-hermes'], ollamaKvCacheType: 'q8_0' });
        const plan = await router.contextPlanFor(registry.getCuratedModel('gemma4-e4b') as CuratedModel, BETA_RED);

        expect(plan).toMatchObject({ kvCacheType: 'q8_0', kvCacheSetBy: 'server', kvCacheAdvice: null, floor: { met: true } });
      });

      it('advises nothing where no cache reaches the floor, or no installed app has one', async () => {
        const small = world({ profile: BETA_3_GLASS, installedApps: ['ci-hermes'] });
        await expect(small.router.contextPlanFor(small.registry.getCuratedModel('gemma4-e4b') as CuratedModel, BETA_3_GLASS)).resolves.toMatchObject({
          kvCacheAdvice: null,
          floor: { met: false },
        });
        const noFloor = world({ profile: BETA_RED, installedApps: ['ci-openclaw'] });
        await expect(noFloor.router.contextPlanFor(noFloor.registry.getCuratedModel('gemma4-e4b') as CuratedModel, BETA_RED)).resolves.toMatchObject({
          kvCacheAdvice: null,
          floor: null,
        });
      });

      it('says which setting to use when it loads the model, once', async () => {
        const { router, logger } = world({ profile: BETA_RED, installedApps: ['ci-hermes'] });
        await router.loadTrackedModel('gemma4-e4b', { origin: 'operator' });
        await new Promise((resolve) => setTimeout(resolve, 20));
        await router.loadTrackedModel('gemma4-e4b', { origin: 'operator' });
        await new Promise((resolve) => setTimeout(resolve, 20));

        const advice = logger.warn.mock.calls.filter(([message]) => String(message).includes('OLLAMA_KV_CACHE_TYPE=q8_0'));
        expect(advice).toHaveLength(1);
        expect(String(advice[0]?.[0])).toContain('"ollamaKvCacheType":"q8_0"');
      });
    });

    describe('a KV cache sized to the floor', () => {
      it('plans the 27B with a q8_0 cache when 16-bit cannot reach Hermes floor on the card', async () => {
        const lemonade = new FakeLemonade({ offersQ8: true });
        const { router } = world({ profile: BETA_1, lemonade, installedApps: ['ci-hermes'] });

        await expect(router.loadTrackedModel('qwen3-8-27b-lemonade', { origin: 'operator' })).resolves.toEqual({ loaded: true });

        // Its own handout at q8_0 is 65536, above the floor, so the load takes that: what this card runs now.
        expect(lemonade.loads).toEqual([{ id: 'Qwen3.8-27B-GGUF', ctx: 65_536 }]);
        expect(lemonade.caches).toEqual(['q8_0']);
      });

      // A card a little short of what the 27B needs for Hermes' 64000 at q8_0 (18,473 MB, 1,024 kept free,
      // 1,024 for its vision encoder, 0.0667 MB a token at 34/64): 4-bit reaches it, so 4-bit is used.
      const SHORT_FOR_Q8 = discrete('amd', '22 GB card', 22_784);

      it('plans q4_0 only where q8_0 cannot reach the floor and q4_0 can', async () => {
        const lemonade = new FakeLemonade({ offersQ4: true });
        const { router, registry } = world({ profile: SHORT_FOR_Q8, lemonade, installedApps: ['ci-hermes'] });

        await expect(router.loadTrackedModel('qwen3-8-27b-lemonade', { origin: 'operator' })).resolves.toEqual({ loaded: true });
        expect(lemonade.caches).toEqual(['q4_0']);
        expect(lemonade.loads[0]?.ctx).toBeGreaterThanOrEqual(64_000);
        await expect(router.contextPlanFor(registry.getCuratedModel('qwen3-8-27b-lemonade') as CuratedModel, SHORT_FOR_Q8)).resolves.toMatchObject({
          kvCacheType: 'q4_0',
          kvCacheMeasured: false,
          floor: { minContextLength: 64_000, met: true },
        });
      });

      it('keeps q8_0 where it reaches the floor though q4_0 is offered, and q8_0 where neither does', async () => {
        const beta1 = new FakeLemonade({ offersQ4: true });
        await world({ profile: BETA_1, lemonade: beta1, installedApps: ['ci-hermes'] }).router.loadTrackedModel('qwen3-8-27b-lemonade', {
          origin: 'operator',
        });
        expect(beta1.caches).toEqual(['q8_0']);

        // On a 21 GB card the 27B loads but not even 4-bit reaches 64000: the floor is missed either way,
        // and the more precise cache is kept.
        const small = new FakeLemonade({ offersQ4: true });
        await world({ profile: discrete('amd', '21 GB card', 21_504), lemonade: small, installedApps: ['ci-hermes'] }).router.loadTrackedModel(
          'qwen3-8-27b-lemonade',
          { origin: 'operator' },
        );
        expect(small.caches).toEqual(['q8_0']);
      });

      it('falls back to 16-bit when q4_0 fails to load, and marks the model', async () => {
        const lemonade = new FakeLemonade({ offersQ4: true, failsQ4: true });
        const { router } = world({ profile: SHORT_FOR_Q8, lemonade, installedApps: ['ci-hermes'] });

        await expect(router.loadTrackedModel('qwen3-8-27b-lemonade', { origin: 'operator' })).resolves.toEqual({ loaded: true });
        expect(lemonade.caches).toEqual(['f16']);
        expect(lemonade.marked).toEqual(['Qwen3.8-27B-GGUF']);
      });

      it('keeps 16-bit where it reaches the floor, and where no installed app has one', async () => {
        const gemma = new FakeLemonade({ offersQ8: true });
        await world({ profile: BETA_1, lemonade: gemma, installedApps: ['ci-hermes'] }).router.loadTrackedModel('gemma4-e4b-lemonade', {
          origin: 'operator',
        });
        expect(gemma.caches).toEqual(['f16']);

        const noFloor = new FakeLemonade({ offersQ8: true });
        await world({ profile: BETA_1, lemonade: noFloor, installedApps: ['ci-openclaw'] }).router.loadTrackedModel('qwen3-8-27b-lemonade', {
          origin: 'operator',
        });
        expect(noFloor.caches).toEqual(['f16']);
      });

      it('stays 16-bit, under the floor and saying so, on a Lemonade that cannot set the cache', async () => {
        const lemonade = new FakeLemonade({ offersQ8: false });
        const { router, logger } = world({ profile: BETA_1, lemonade, installedApps: ['ci-hermes'] });

        await expect(router.loadTrackedModel('qwen3-8-27b-lemonade', { origin: 'operator' })).resolves.toEqual({ loaded: true });

        expect(lemonade.caches).toEqual(['f16']);
        expect(lemonade.loads[0]?.ctx).toBeLessThan(64_000);
        expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('below the 64000-token floor of ci-hermes'));
      });

      it('retries at 16-bit when the q8_0 load fails, and only then marks the model unable to use it', async () => {
        const lemonade = new FakeLemonade({ offersQ8: true, failsQ8: true });
        const { router, logger } = world({ profile: BETA_1, lemonade, installedApps: ['ci-hermes'] });

        await expect(router.loadTrackedModel('qwen3-8-27b-lemonade', { origin: 'operator' })).resolves.toEqual({ loaded: true });

        expect(lemonade.caches).toEqual(['f16']);
        expect(lemonade.loads[0]?.ctx).toBeLessThan(64_000);
        expect(lemonade.marked).toEqual(['Qwen3.8-27B-GGUF']);
        expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('loading it again with the 16-bit KV cache'));
      });

      // The model picker reads this, so it must say what the load above does.
      it('tells the picker what the 27B gets here: 65536 with a q8_0 cache, measured, meeting Hermes floor', async () => {
        const lemonade = new FakeLemonade({ offersQ8: true });
        const { router, registry } = world({ profile: BETA_1, lemonade, installedApps: ['ci-hermes'] });
        const model = registry.getCuratedModel('qwen3-8-27b-lemonade') as CuratedModel;

        await expect(router.contextPlanFor(model, BETA_1)).resolves.toEqual({
          window: 65_536,
          kvCacheType: 'q8_0',
          kvCacheSetBy: 'hub',
          kvCacheAdvice: null,
          basis: 'measured',
          kvCacheMeasured: true,
          floor: { minContextLength: 64_000, apps: ['ci-hermes'], met: true },
        });
      });

      it('tells the picker plainly when a model cannot meet the floor here', async () => {
        const lemonade = new FakeLemonade({ offersQ8: false });
        const { router, registry } = world({ profile: BETA_1, lemonade, installedApps: ['ci-hermes'] });
        const plan = await router.contextPlanFor(registry.getCuratedModel('qwen3-8-27b-lemonade') as CuratedModel, BETA_1);

        expect(plan).toMatchObject({ kvCacheType: 'f16', floor: { minContextLength: 64_000, met: false } });
        expect(plan?.window).toBeLessThan(64_000);
      });

      it('keeps a model that reaches the floor at 16-bit in the picker too, and plans nothing for an embedder', async () => {
        const lemonade = new FakeLemonade({ offersQ8: true });
        const { router, registry } = world({ profile: BETA_1, lemonade, installedApps: ['ci-hermes'] });

        await expect(router.contextPlanFor(registry.getCuratedModel('gemma4-e4b-lemonade') as CuratedModel, BETA_1)).resolves.toMatchObject({
          kvCacheType: 'f16',
          floor: { met: true },
        });
        const embedder = registry.getCuratedModel('nomic-embed-text-v1-5-lemonade') as CuratedModel;
        await expect(router.contextPlanFor(embedder, BETA_1)).resolves.toBeNull();
      });

      // The case that started it: with no measured cost, Qwen 3.5 27B was charged the ladder's 0.25 MB a
      // token and offered 8k on this card. Its file says 16 of 64 layers keep a cache, 0.0625 MB a token.
      it('plans an unmeasured Lemonade model from its file header: Qwen 3.5 27B gets 32k at 16-bit, 64k at 8-bit', async () => {
        const { GGUF_KV_GEOMETRY } = await vi.importActual<typeof import('../catalog/kv-geometry.generated')>('../catalog/kv-geometry.generated');
        ggufTable['qwen3-5-27b-lemonade'] = GGUF_KV_GEOMETRY['qwen3-5-27b-lemonade'];
        try {
          // The registry was built from the stubbed table, so the file-based footprint the catalog gives it is put back here.
          const row = GGUF_KV_GEOMETRY['qwen3-5-27b-lemonade'];
          const model = () => {
            const m = registry().getCuratedModel('qwen3-5-27b-lemonade') as CuratedModel;
            return { ...m, runtime: { ...m.runtime, memoryFootprintMb: Math.ceil((row?.fileBytes ?? 0) / 1024 ** 2 + 768) } };
          };
          let registry: () => { getCuratedModel(id: string): unknown };
          {
            const w = world({ profile: BETA_1, lemonade: new FakeLemonade({ offersQ8: false }) });
            registry = () => w.registry;
            await expect(w.router.contextPlanFor(model(), BETA_1)).resolves.toMatchObject({ window: 32_768, kvCacheType: 'f16', basis: 'estimated' });
          }
          {
            const w = world({ profile: BETA_1, lemonade: new FakeLemonade({ offersQ8: true }), installedApps: ['ci-hermes'] });
            registry = () => w.registry;
            await expect(w.router.contextPlanFor(model(), BETA_1)).resolves.toMatchObject({
              window: 65_536,
              kvCacheType: 'q8_0',
              floor: { minContextLength: 64_000, met: true },
            });
          }
        } finally {
          delete ggufTable['qwen3-5-27b-lemonade'];
        }
      });

      it('marks nothing when the 16-bit retry fails too, and gives both reasons', async () => {
        const lemonade = new FakeLemonade({ offersQ8: true, failsQ8: true, failsAll: true });
        const { router } = world({ profile: BETA_1, lemonade, installedApps: ['ci-hermes'] });

        const outcome = await router.loadTrackedModel('qwen3-8-27b-lemonade', { origin: 'operator' });

        expect(outcome).toMatchObject({ loaded: false, reason: expect.stringMatching(/q8_0 KV cache failed.*at 16-bit: .*exited with code 1/) });
        expect(lemonade.marked).toEqual([]);
      });
    });

    it('says so when the card cannot hold the floor, and loads at what it can', async () => {
      const lemonade = new FakeLemonade();
      const { router, logger } = world({ profile: discrete('nvidia', '12 GB card', 12_288), lemonade, installedApps: ['ci-hermes'] });

      await expect(router.loadTrackedModel('gemma4-e4b-lemonade', { origin: 'operator' })).resolves.toEqual({ loaded: true });

      // 64000, 32768 and 16384 are over the 11,776 MB; 8192 fits. That is this card's limit, not a
      // passing state, so the window is saved (no `provisional`): a larger one would not load here.
      expect(lemonade.loads).toEqual([{ id: 'Gemma-4-E4B-it-GGUF', ctx: 8_192 }]);
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('below the 64000-token floor of ci-hermes'));
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('an empty card here holds at most 8192 tokens of it'));
    });

    // beta-1, 2026-09-29: Ollama held gemma4:e4b idle at 16384 in 5,963 MiB (rocm-smi) while Lemonade
    // was asked for its own copy. What was free beside it held 32768 (15,940 MB of 17,408 free), and
    // that is what was saved, although the empty card holds 64000 (23,748 of 24,048).
    it('keeps the floor on beta-1 when an idle Ollama model holds the memory, and unloads that model for it', async () => {
      // Ollama's figure for it equals its process here, so the eviction plan can see what unloading it frees.
      const ollama = new FakeOllama(65_536);
      ollama.hold('gemma4:e4b', 16_384, 5963, 5963);
      const lemonade = new FakeLemonade();
      const { router, logger } = world({ profile: BETA_1, ollama, lemonade, installedApps: ['ci-hermes'] });

      await expect(router.loadTrackedModel('gemma4-e4b-lemonade', { origin: 'operator' })).resolves.toEqual({ loaded: true });

      expect(lemonade.loads).toEqual([{ id: 'Gemma-4-E4B-it-GGUF', ctx: 64_000 }]);
      expect([...ollama.resident.keys()]).toEqual([]);
      expect(logger.warn).not.toHaveBeenCalledWith(expect.stringContaining('below the 64000-token floor'));
    });

    it('goes below the floor only when what holds the card cannot be unloaded for it, and says that is why', async () => {
      const ollama = new FakeOllama(65_536);
      ollama.hold('gemma4:e4b', 16_384, 5963, 5963);
      const lemonade = new FakeLemonade();
      const { router, registry, logger } = world({ profile: BETA_1, ollama, lemonade, installedApps: ['ci-hermes'] });
      // The operator pinned the Ollama copy: nothing may unload it.
      registry.trackModel('gemma4-e4b', 'loaded');
      registry.pinModel('gemma4-e4b');

      await expect(router.loadTrackedModel('gemma4-e4b-lemonade', { origin: 'operator' })).resolves.toEqual({ loaded: true });

      // For this residency only (L3): a larger window Lemonade has saved stays for its next load.
      expect(lemonade.loads).toEqual([{ id: 'Gemma-4-E4B-it-GGUF', ctx: 32_768, provisional: true }]);
      expect([...ollama.resident.keys()]).toEqual(['gemma4:e4b']);
      const warning = logger.warn.mock.calls.map(([message]) => String(message)).find((message) => message.includes('64000-token floor'));
      expect(warning).toContain('an empty card here would hold the floor, but of the 5963 MB in use');
      expect(warning).toContain('a larger window Lemonade already has saved for it is kept for its next load');
      expect(warning).not.toContain('all this node has room for');
    });

    // The floor decision asks the eviction plan the load then executes, with this load's own scope. An
    // app's request may unload only the Hub's own idle loads (#1684), so beside an idle model an app
    // loaded it must not keep a floor its eviction could not pay for: it would size the load at 64000,
    // find it does not fit, refuse, and leave the request to Lemonade's own load at its old window.
    it("on an app's request, steps below the floor rather than keep one only an operator could free", async () => {
      const ollama = new FakeOllama(65_536);
      ollama.hold('gemma4:e4b', 16_384, 5963, 5963);
      const lemonade = new FakeLemonade();
      const { router, registry, logger } = world({ profile: BETA_1, ollama, lemonade, installedApps: ['ci-hermes'] });
      registry.trackModel('gemma4-e4b-lemonade', 'pulled');

      await expect(router.prepareTrackedModel('Gemma-4-E4B-it-GGUF', { numCtx: null })).resolves.not.toBeNull();

      // L3: a brief condition (an app's idle model beside the card) must not lower the saved window
      // for every later load and app, so the window is marked for this residency only.
      expect(lemonade.loads).toEqual([{ id: 'Gemma-4-E4B-it-GGUF', ctx: 32_768, provisional: true }]);
      // The app's Ollama copy stays: the request scope may not unload it.
      expect([...ollama.resident.keys()]).toEqual(['gemma4:e4b']);
      const warning = logger.warn.mock.calls.map(([message]) => String(message)).find((message) => message.includes('64000-token floor'));
      expect(warning).toContain('unloading every idle model the Hub loaded itself would free 0 MB');
      expect(warning).toContain("an operator's load of this model may unload the models apps loaded");
    });

    it('keeps an operator load below the floor while the model holding the card is serving a request, and names it', async () => {
      const ollama = new FakeOllama(65_536);
      ollama.hold('gemma4:e4b', 16_384, 5963, 5963);
      const lemonade = new FakeLemonade();
      const { router, logger, poolLoad } = world({ profile: BETA_1, ollama, lemonade, installedApps: ['ci-hermes'] });
      // Hermes is mid-turn on the Ollama copy, through the pool.
      const turn = { backend: 'ollama' as const, model: 'gemma4:e4b', numCtx: 16_384 };
      poolLoad.acquire(LOCAL_CANDIDATE_KEY, turn);

      await expect(router.loadTrackedModel('gemma4-e4b-lemonade', { origin: 'operator' })).resolves.toEqual({ loaded: true });
      poolLoad.release(LOCAL_CANDIDATE_KEY, turn);

      expect(lemonade.loads).toEqual([{ id: 'Gemma-4-E4B-it-GGUF', ctx: 32_768, provisional: true }]);
      expect([...ollama.resident.keys()]).toEqual(['gemma4:e4b']);
      const warning = logger.warn.mock.calls.map(([message]) => String(message)).find((message) => message.includes('64000-token floor'));
      expect(warning).toContain('gemma4:e4b is serving a request and will not be unloaded');
    });

    it('applies no floor when no installed app has one', async () => {
      const lemonade = new FakeLemonade();
      const { router } = world({ profile: BETA_1, lemonade, installedApps: ['ci-openclaw'] });

      await router.loadTrackedModel('gemma4-e4b-lemonade', { origin: 'operator' });

      expect(lemonade.loads).toEqual([{ id: 'Gemma-4-E4B-it-GGUF', ctx: 32_768 }]);
    });
  });

  describe('a load an app request triggered', () => {
    // beta-max: Strix Halo, 114,701 MB free, OLLAMA_CONTEXT_LENGTH=32768, four slots. The Hub's own
    // window for gemma4:e4b there is 65536, so a load at it was reloaded by the next /v1 request.
    const BETA_MAX: HardwareProfile = {
      gpu: { available: true, vendor: 'amd', model: 'Radeon 8060S', vramMb: 124_124, unifiedMemory: true, driverVersion: '', runtimeAvailable: true },
      npu: { available: false, model: '' },
      ram: { totalMb: 124_124, availableMb: 114_701, sampledAt: '2026-09-29T00:00:00.000Z' },
      cpu: { arch: 'x86_64', cores: 32, model: 'AMD RYZEN AI MAX+ 395' },
      effectiveInferenceMemoryMb: 114_701,
      tier: 'high',
    };

    it('is made at the window the /v1 request runs at, so the request does not load it a second time', async () => {
      const ollama = new FakeOllama(32_768);
      const { router, registry } = world({ profile: BETA_MAX, ollama, ollamaSlots: 4 });
      registry.trackModel('gemma4-e4b', 'pulled');

      await expect(router.prepareTrackedModel('gemma4:e4b', { numCtx: null })).resolves.not.toBeNull();
      expect(ollama.request('gemma4:e4b', null)).toBe(false);

      expect(ollama.loads).toEqual([{ id: 'gemma4:e4b', ctx: 32_768 }]);
    });

    it("is made at a native request's own num_ctx", async () => {
      const ollama = new FakeOllama(32_768);
      const { router, registry } = world({ profile: BETA_MAX, ollama, ollamaSlots: 4 });
      registry.trackModel('gemma4-e4b', 'pulled');

      await router.prepareTrackedModel('gemma4:e4b', { numCtx: 16_384 });
      expect(ollama.request('gemma4:e4b', 16_384)).toBe(false);

      expect(ollama.loads).toEqual([{ id: 'gemma4:e4b', ctx: 16_384 }]);
    });

    it("keeps the Hub's own window for an operator's load, which no request names", async () => {
      const ollama = new FakeOllama(32_768);
      const { router } = world({ profile: BETA_MAX, ollama, ollamaSlots: 4 });

      await router.loadTrackedModel('gemma4-e4b', { origin: 'operator' });

      expect(ollama.loads).toEqual([{ id: 'gemma4:e4b', ctx: 65_536 }]);
    });
  });

  it("sends Lemonade's speech models no window and charges them no context", async () => {
    const lemonade = new FakeLemonade();
    const { router, memoryManager } = world({ profile: BETA_RED, lemonade });
    const fit = vi.spyOn(memoryManager, 'canFitModel');

    for (const id of ['kokoro-v1', 'whisper-base', 'whisper-large-v3-turbo']) {
      await expect(router.loadTrackedModel(id, { origin: 'operator' })).resolves.toEqual({ loaded: true });
    }

    expect(lemonade.loads.map((load) => load.ctx)).toEqual([undefined, undefined, undefined]);
    // Their catalog footprints, and nothing on top.
    expect(fit.mock.calls.map(([, footprintMb]) => footprintMb)).toEqual([350, 200, 1500]);
  });

  // Sized against the budget and charged per slot, the windows apps are handed on the unified-memory
  // nodes must not move: core-2 hands Hermes and OpenClaw 65536 for gemma4:e4b today.
  it.each([
    ['core-2', 103_309, 4],
    ['beta-max', 114_701, 4],
    ['core-7', 89_914, 2],
  ])('still hands out 65536 for gemma4:e4b and qwen3.8:27b on %s', async (_node, freeMb, slots) => {
    const profile: HardwareProfile = {
      gpu: { available: true, vendor: 'amd', model: 'Radeon 8060S', vramMb: 128_000, unifiedMemory: true, driverVersion: '', runtimeAvailable: true },
      npu: { available: false, model: '' },
      ram: { totalMb: 128_000, availableMb: freeMb, sampledAt: '2026-09-29T00:00:00.000Z' },
      cpu: { arch: 'x86_64', cores: 32, model: 'x' },
      effectiveInferenceMemoryMb: freeMb,
      tier: 'high',
    };
    const backend = new FakeOllama(65_536).backend() as unknown as InferenceBackend;
    const registry = new ModelRegistryService(mock<LoggerService>());
    for (const id of ['gemma4-e4b', 'qwen3-8-27b']) {
      const model = registry.getCuratedModel(id);
      if (!model) throw new Error(id);
      const sizing = await probeLocalSizing({ backendType: 'ollama', backend, model, profile, statedOllamaSlots: slots });
      const numCtx = handoutContextLength({ model, servedLocally: true, effectiveInferenceMemoryMb: modelMemoryCeilingMb(profile), ...sizing });
      expect({ id, numCtx }).toEqual({ id, numCtx: 65_536 });
    }
  });

  // gemma4's geometry counts its sliding-window layers as global: 6,144 MB of KV at 65536 for ONE slot,
  // while core-2 holds it at 65536 on four slots in 3.4 GB in all. Multiplied by four more, beta-1's
  // handout for it fell from 65536 to 16384 once the node stated its slots.
  it('still hands out 65536 for gemma4:e4b on beta-1 with four slots stated', async () => {
    const backend = new FakeOllama(65_536).backend() as unknown as InferenceBackend;
    const model = new ModelRegistryService(mock<LoggerService>()).getCuratedModel('gemma4-e4b');
    if (!model) throw new Error('gemma4-e4b');
    const sizing = await probeLocalSizing({ backendType: 'ollama', backend, model, profile: BETA_1, statedOllamaSlots: 4 });
    expect(sizing.kvSlots).toBe(1);
    expect(handoutContextLength({ model, servedLocally: true, effectiveInferenceMemoryMb: modelMemoryCeilingMb(BETA_1), ...sizing })).toBe(65_536);
  });

  it('on unified memory, re-measures free RAM after an eviction instead of reporting a successful one as a refusal', async () => {
    // core-7 (125,781 MB, CPU), with other processes holding enough that MemAvailable is 20 GB beside
    // opencode's qwen3.8:27b (17,406 MB). qwen3.8:27b can go; the new model needs it gone.
    const ollama = new FakeOllama(32_768, () => ({ psMb: 21_000, processMb: 0 }));
    ollama.hold('qwen3.8:27b', 65_536, 17_406, 0);
    const cpu: HardwareProfile = {
      gpu: { available: false, vendor: 'none', model: '', vramMb: 0, unifiedMemory: false, driverVersion: '', runtimeAvailable: false },
      npu: { available: false, model: '' },
      ram: { totalMb: 125_781, availableMb: 0, sampledAt: '2026-09-29T00:00:00.000Z' },
      cpu: { arch: 'x86_64', cores: 32, model: 'x' },
      effectiveInferenceMemoryMb: 0,
      tier: 'high',
    };
    const { router, registry, engines } = world({ profile: cpu, ollama, freeWithNothingLoadedMb: 20_000 + 17_406 });
    // Pulled by the Hub, and so on Ollama's disk: the load gets past the not-downloaded refusal that
    // comes before any eviction.
    registry.trackModel('qwen3-coder-30b', 'pulled');
    ollama.installed.add('qwen3-coder:30b');

    // qwen3-coder-30b: 20,951 MB, no geometry here (the ladder), text only. The qwen3.8:27b it evicts
    // was loaded by an app, which only an operator's load may unload.
    await expect(router.loadTrackedModel('qwen3-coder-30b', { origin: 'operator' })).resolves.toEqual({ loaded: true });

    expect([...engines.ollama.resident.keys()]).toEqual(['qwen3-coder:30b']);
  });
});

// A factory reset forgets every pin while a pin may still be loading its model. That pin landed once the
// load finished, so the reset Hub pinned the old Hub's model again and wrote it back to the pins file.
describe('a factory reset while a pin is still loading its model', () => {
  it('leaves the model loaded but not pinned', async () => {
    const ollama = new FakeOllama(16_384, gemma4E4bHeld);
    const { router, registry, puller } = world({ profile: BETA_RED, ollama, ollamaSlots: 4 });
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const load = vi.mocked(puller.loadModel).getMockImplementation();
    vi.mocked(puller.loadModel).mockImplementationOnce(async (...args) => {
      await held;
      return load?.(...args);
    });

    const pinning = router.pinTrackedModel('gemma4-e4b', { origin: 'operator' });
    await vi.waitFor(() => expect(puller.loadModel).toHaveBeenCalled());
    await registry.forgetPins();
    release();

    await expect(pinning).resolves.toEqual({ pinned: false, reason: expect.stringContaining('a factory reset ran before this pin finished') });
    expect(registry.getPinnedCatalogIds()).toEqual([]);
    expect(registry.getTrackedModel('gemma4-e4b')).toMatchObject({ state: 'loaded', pinned: false });
    expect([...ollama.resident.keys()]).toEqual(['gemma4:e4b']);
  });

  it('pins as before when no reset came in between', async () => {
    const { router, registry } = world({ profile: BETA_RED, ollama: new FakeOllama(16_384, gemma4E4bHeld), ollamaSlots: 4 });
    await registry.forgetPins();

    await expect(router.pinTrackedModel('gemma4-e4b', { origin: 'operator' })).resolves.toEqual({ pinned: true });
    expect(registry.getPinnedCatalogIds()).toEqual(['gemma4-e4b']);
  });

  /** The pin of a model already in memory tells Ollama to keep it (`setResidentKeepAlive`), which the fake has no hook for. */
  const withKeepAlive = (router: InferenceRouterService, keepAlive: (modelId: string, keep: 'pinned' | 'default') => Promise<string>) => {
    const backend = (router as unknown as { backends: { get: (type: string) => Record<string, unknown> } }).backends.get('ollama');
    const setResidentKeepAlive = vi.fn(keepAlive);
    backend.setResidentKeepAlive = setResidentKeepAlive;
    return setResidentKeepAlive;
  };

  // A reset that came while the pin waited for the lock: the model keeps the keep_alive it had.
  it('asks Ollama nothing for a pin a reset overtook before it reached the model', async () => {
    const { router, registry } = world({ profile: BETA_RED, ollama: new FakeOllama(16_384, gemma4E4bHeld), ollamaSlots: 4 });
    await router.loadTrackedModel('gemma4-e4b', { origin: 'operator' });
    const keepAlive = withKeepAlive(router, async () => 'set');

    const pinning = router.pinTrackedModel('gemma4-e4b', { origin: 'operator' });
    await registry.forgetPins();

    await expect(pinning).resolves.toEqual({ pinned: false, reason: expect.stringContaining('a factory reset ran before this pin finished') });
    expect(keepAlive).not.toHaveBeenCalled();
    expect(registry.getPinnedCatalogIds()).toEqual([]);
  });

  // A reset that came while Ollama was asked to keep the model: the pin must not land after it.
  it('refuses a pin when a reset ran while Ollama was asked to keep the model', async () => {
    const { router, registry } = world({ profile: BETA_RED, ollama: new FakeOllama(16_384, gemma4E4bHeld), ollamaSlots: 4 });
    await router.loadTrackedModel('gemma4-e4b', { origin: 'operator' });
    const keepAlive = withKeepAlive(router, async () => {
      await registry.forgetPins();
      return 'set';
    });

    await expect(router.pinTrackedModel('gemma4-e4b', { origin: 'operator' })).resolves.toEqual({
      pinned: false,
      reason: expect.stringContaining('a factory reset ran before this pin finished'),
    });
    expect(keepAlive).toHaveBeenCalledWith('gemma4:e4b', 'pinned', expect.anything());
    expect(registry.getPinnedCatalogIds()).toEqual([]);
    expect(registry.getTrackedModel('gemma4-e4b')).toMatchObject({ pinned: false });
  });
});

// The Hub loads a model at keep_alive -1, so a model the reset only unpinned stayed in Ollama for good.
describe('a factory reset unloads the models it unpins', () => {
  it('unloads each pinned model the engine still holds and asks nothing of one it no longer holds', async () => {
    const ollama = new FakeOllama(16_384, gemma4E4bHeld);
    const { router, registry, puller } = world({ profile: BETA_RED, ollama, ollamaSlots: 4 });
    await expect(router.pinTrackedModel('gemma4-e4b', { origin: 'operator' })).resolves.toEqual({ pinned: true });
    // Pinned too, but the engine dropped it: an unload naming it would make Ollama load it first.
    registry.trackModel('gemma3-1b', 'pulled');
    registry.pinModel('gemma3-1b');
    expect([...ollama.resident.keys()]).toEqual(['gemma4:e4b']);
    const loadsBefore = [...ollama.loads];

    await (await router.forgetPinnedModels()).unloads;

    expect(registry.getPinnedCatalogIds()).toEqual([]);
    expect([...ollama.resident.keys()]).toEqual([]);
    expect(ollama.configuredUnloads).toEqual([{ id: 'gemma4:e4b', embedding: false }]);
    // Not through the usual path, which may resolve to a fallback address.
    expect(puller.unloadModel).not.toHaveBeenCalled();
    expect(ollama.loads).toEqual(loadsBefore);
    expect(registry.getTrackedModel('gemma4-e4b')).toMatchObject({ state: 'pulled', pinned: false });
  });

  // Ollama's own match takes a prefix, so the reset sent `/api/embed {model: nomic-embed-text, keep_alive: 0}`
  // with only nomic-embed-text-v2-moe in memory, which loads nomic-embed-text first. A 26 to 35B sibling
  // loaded that way would evict whatever else the engine held.
  it('takes no other model for a pinned one that shares its name as a prefix', async () => {
    const ollama = new FakeOllama(16_384);
    const { router, registry, puller } = world({ profile: BETA_RED, ollama, ollamaSlots: 4 });
    for (const catalogId of ['gemma4-26b', 'qwen3-8-27b', 'qwen3-6-35b', 'nomic-embed-text']) {
      registry.trackModel(catalogId, 'pulled');
      registry.pinModel(catalogId);
    }
    for (const sibling of [
      'gemma4:26b-a4b-it-mtp-q4_K_M',
      'qwen3.8:27b-mtp-q4_K_M',
      'qwen3.6:35b-a3b-mtp-q4_K_M',
      'nomic-embed-text-v2-moe:latest',
    ]) {
      ollama.hold(sibling, 16_384, 1000, 1500);
    }

    await (await router.forgetPinnedModels()).unloads;

    expect(ollama.configuredUnloads).toEqual([]);
    expect(puller.unloadModel).not.toHaveBeenCalled();
    expect(ollama.loads).toEqual([]);
    expect(ollama.resident.size).toBe(4);
    expect(registry.getPinnedCatalogIds()).toEqual([]);
  });

  it('unloads a pinned model the engine lists as <name>:latest, under that name', async () => {
    const ollama = new FakeOllama(16_384);
    const { router, registry } = world({ profile: BETA_RED, ollama, ollamaSlots: 4 });
    registry.trackModel('nomic-embed-text', 'loaded');
    registry.pinModel('nomic-embed-text');
    ollama.hold('nomic-embed-text:latest', 2_048, 300, 500);
    ollama.hold('nomic-embed-text-v2-moe:latest', 2_048, 300, 500);

    await (await router.forgetPinnedModels()).unloads;

    expect(ollama.configuredUnloads).toEqual([{ id: 'nomic-embed-text:latest', embedding: true }]);
    expect([...ollama.resident.keys()]).toEqual(['nomic-embed-text-v2-moe:latest']);
  });

  // Not resident yet, so skipped, then loaded at keep_alive -1 once the reset had passed: gemma3:1b stayed.
  it('waits for a pin still loading and unloads its model once it has loaded', async () => {
    const ollama = new FakeOllama(16_384, gemma4E4bHeld);
    const { router, registry, puller } = world({ profile: BETA_RED, ollama, ollamaSlots: 4 });
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const load = vi.mocked(puller.loadModel).getMockImplementation();
    vi.mocked(puller.loadModel).mockImplementationOnce(async (...args) => {
      await held;
      return load?.(...args);
    });

    const pinning = router.pinTrackedModel('gemma4-e4b', { origin: 'operator' });
    await vi.waitFor(() => expect(puller.loadModel).toHaveBeenCalled());
    const forgetting = router.forgetPinnedModels();
    release();

    await expect(pinning).resolves.toMatchObject({ pinned: false });
    await (await forgetting).unloads;
    expect(ollama.configuredUnloads).toEqual([{ id: 'gemma4:e4b', embedding: false }]);
    expect([...ollama.resident.keys()]).toEqual([]);
    expect(registry.getPinnedCatalogIds()).toEqual([]);
  });

  // A fallback address (host.docker.internal, the docker0 gateway, localhost) can be another Ollama.
  it('unloads nothing when the configured address does not answer and says so', async () => {
    const ollama = new FakeOllama(16_384, gemma4E4bHeld);
    const { router, registry, puller, logger } = world({ profile: BETA_RED, ollama, ollamaSlots: 4 });
    await router.pinTrackedModel('gemma4-e4b', { origin: 'operator' });
    ollama.configuredDown = true;

    await (await router.forgetPinnedModels()).unloads;

    expect(registry.getPinnedCatalogIds()).toEqual([]);
    expect(ollama.configuredUnloads).toEqual([]);
    expect(puller.unloadModel).not.toHaveBeenCalled();
    expect([...ollama.resident.keys()]).toEqual(['gemma4:e4b']);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('did not answer at the address the Hub is configured with'));
  });

  it('still unpins everything when the engine refuses the unload', async () => {
    const ollama = new FakeOllama(16_384, gemma4E4bHeld);
    const { router, registry, logger, engines } = world({ profile: BETA_RED, ollama, ollamaSlots: 4 });
    await router.pinTrackedModel('gemma4-e4b', { origin: 'operator' });
    vi.spyOn(engines.ollama.configuredUnloads, 'push').mockImplementationOnce(() => {
      throw new Error('connect ECONNREFUSED');
    });

    await expect((await router.forgetPinnedModels()).unloads).resolves.toBeUndefined();

    expect(registry.getPinnedCatalogIds()).toEqual([]);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('could not unload gemma4-e4b'));
  });

  // The page polls while the reset runs, and the reset has signed it out: a reset that waited for a model
  // load sent it to /login before the answer came, so the page never cleared what it keeps of the old Hub.
  it('resolves while a model load holds the lock and unloads once that load is done', async () => {
    const ollama = new FakeOllama(16_384, gemma4E4bHeld);
    const { router, registry, puller } = world({ profile: BETA_RED, ollama, ollamaSlots: 4 });
    registry.trackModel('qwen3-8-27b', 'loaded');
    registry.pinModel('qwen3-8-27b');
    ollama.hold('qwen3.8:27b', 16_384, 1000, 1500);
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const load = vi.mocked(puller.loadModel).getMockImplementation();
    vi.mocked(puller.loadModel).mockImplementationOnce(async (...args) => {
      await held;
      return load?.(...args);
    });
    const pinning = router.pinTrackedModel('gemma4-e4b', { origin: 'operator' });
    await vi.waitFor(() => expect(puller.loadModel).toHaveBeenCalled());

    // Answered with the load still holding the lock, and nothing unloaded yet.
    const { unloads } = await router.forgetPinnedModels();
    expect(registry.getPinnedCatalogIds()).toEqual([]);
    expect(ollama.configuredUnloads).toEqual([]);

    release();
    await expect(pinning).resolves.toMatchObject({ pinned: false });
    await unloads;
    expect(ollama.configuredUnloads).toEqual([
      { id: 'qwen3.8:27b', embedding: false },
      { id: 'gemma4:e4b', embedding: false },
    ]);
  });

  it('stops waiting for a load that does not end and unloads what is in memory', async () => {
    const ollama = new FakeOllama(16_384, gemma4E4bHeld);
    const { router, registry, puller, logger } = world({ profile: BETA_RED, ollama, ollamaSlots: 4 });
    registry.trackModel('qwen3-8-27b', 'loaded');
    registry.pinModel('qwen3-8-27b');
    ollama.hold('qwen3.8:27b', 16_384, 1000, 1500);
    vi.mocked(puller.loadModel).mockImplementationOnce(() => new Promise<void>(() => undefined));
    void router.pinTrackedModel('gemma4-e4b', { origin: 'operator' });
    await vi.waitFor(() => expect(puller.loadModel).toHaveBeenCalled());
    const cap = Object.getOwnPropertyDescriptor(InferenceRouterService, 'FACTORY_RESET_LOCK_WAIT_MS');
    Object.defineProperty(InferenceRouterService, 'FACTORY_RESET_LOCK_WAIT_MS', { value: 20, configurable: true });
    try {
      await (await router.forgetPinnedModels()).unloads;
    } finally {
      if (cap) Object.defineProperty(InferenceRouterService, 'FACTORY_RESET_LOCK_WAIT_MS', cap);
    }

    // The pin that never loaded has nothing in memory to unload.
    expect(ollama.configuredUnloads).toEqual([{ id: 'qwen3.8:27b', embedding: false }]);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('for a model load ahead of it; unloading what is in memory now'));
  });
  // The whole reset, with the real router: it answers while the load holds the lock, and the pinned
  // model is unloaded once that load is done.
  it('lets a factory reset answer while a model load holds the lock', async () => {
    const ollama = new FakeOllama(16_384, gemma4E4bHeld);
    const { router, registry, puller } = world({ profile: BETA_RED, ollama, ollamaSlots: 4 });
    registry.trackModel('qwen3-8-27b', 'loaded');
    registry.pinModel('qwen3-8-27b');
    ollama.hold('qwen3.8:27b', 16_384, 1000, 1500);
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    vi.mocked(puller.loadModel).mockImplementationOnce(async () => held);
    const pinning = router.pinTrackedModel('gemma4-e4b', { origin: 'operator' });
    await vi.waitFor(() => expect(puller.loadModel).toHaveBeenCalled());
    const forget = vi.spyOn(router, 'forgetPinnedModels');

    const logger = mock<LoggerService>();
    const configuration = Object.assign(Object.create(ConfigurationService.prototype) as ConfigurationService, {
      logger,
      config: { demoMode: false, rootFolderHost: '/opt/ci-hub', directories: { dataDir: '/data' }, userSettings: {} },
    });
    const registration = mock<RegistrationService>();
    registration.resetRegistration.mockResolvedValue(undefined);
    const reset = new FactoryResetService(
      { execute: vi.fn(async () => undefined), query: { app: { findMany: async () => [] } } } as never,
      {} as never,
      { get: (token: unknown) => (token === InferenceRouterService ? router : undefined) } as never,
      new FilesystemService(logger),
      configuration,
      mock<CacheService>(),
      new SessionUserCache(),
      logger,
      registration,
    );

    await expect(reset.execute()).resolves.toMatchObject({ success: true });
    expect(ollama.configuredUnloads).toEqual([]);

    release();
    await pinning;
    await (await forget.mock.results[0].value).unloads;
    expect(ollama.configuredUnloads).toEqual([{ id: 'qwen3.8:27b', embedding: false }]);
  });
});
