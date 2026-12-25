import { describe, expect, it } from 'vitest';
import { mock } from 'vitest-mock-extended';
import { type BackendResidency, defaultChatModelId, type HardwareProfile, type InferenceBackendType } from '@ci-hub/common/types';
import type { ConfigurationService } from '@/core/config/configuration.service';
import type { FilesystemService } from '@/core/filesystem/filesystem.service';
import type { LoggerService } from '@/core/logger/logger.service';
import type { HubPoolPeerService } from '@/modules/hub-pool/hub-pool-peer.service';
import type { HostMetricsService } from '@/modules/system/host-metrics.service';
import { AppCredentialsService } from '../app-credentials.service';
import { InferenceBackendRegistry } from '../backends/backend-registry';
import { CURATED_MODELS } from '../catalog/curated-models';
import type { CloudFallbackService } from '../cloud-fallback.service';
import { onboardingTier } from '../default-chat-model-handout';
import type { GpuProcessSamplerService } from '../gpu-process-sampler.service';
import { HardwareInspectorService } from '../hardware-inspector.service';
import { InferenceEndpointService } from '../inference-endpoint.service';
import { InferenceRouterService } from '../inference-router.service';
import { MemoryManagerService } from '../memory-manager.service';
import { ModelPullerService } from '../model-puller.service';
import { ModelRegistryService } from '../model-registry.service';
import { ModelResidencyService } from '../model-residency.service';

/**
 * The first model on a laptop with a graphics card, end to end: the real catalog, suggestions, download check, load
 * check, and app handout over an Ollama that puts what fits on the card and the rest in ordinary memory.
 *
 * Each of those sizes a model for itself, so they have to agree on where it goes. A suggestion made for ordinary
 * memory and a download check that still looks at a 2 GB card refuse the model the Hub itself suggested.
 */

const MIB = 1024 * 1024;
/** What laptops sold with this much memory report. */
const RAM_MB: Record<number, number> = { 16: 16_077, 32: 31_900 };

const inspector = new HardwareInspectorService(mock<LoggerService>(), mock<FilesystemService>(), mock<HostMetricsService>());

/** A Linux laptop with an NVIDIA card Docker cannot use, which Ollama still can. A `cardGb` of 0 is no card. */
function laptop(cardGb: number, ramGb: number, freeMb = Math.floor((RAM_MB[ramGb] ?? 0) * 0.65)): HardwareProfile {
  const gpu: HardwareProfile['gpu'] = {
    available: cardGb > 0,
    vendor: cardGb > 0 ? 'nvidia' : 'none',
    model: cardGb > 0 ? `GeForce ${cardGb} GB` : '',
    vramMb: cardGb * 1024,
    unifiedMemory: false,
    driverVersion: cardGb > 0 ? '580.82' : '',
    runtimeAvailable: false,
    hostNvidiaAvailable: cardGb > 0,
  };
  const ram = { totalMb: RAM_MB[ramGb] ?? 0, availableMb: freeMb, sampledAt: '2026-12-24T12:00:00.000Z' };
  return {
    gpu,
    npu: { available: false, model: '' },
    ram,
    cpu: { arch: 'x86_64', cores: 8, model: 'Core i7' },
    // Not read here: with a live RAM sample every ceiling comes from `ram`.
    effectiveInferenceMemoryMb: 0,
    tier: inspector.computeTier(gpu, ram),
  };
}

/** The same laptop with a card of another kind. */
function laptopWith(card: Pick<HardwareProfile['gpu'], 'vendor' | 'model' | 'vramMb'>, ramGb: number): HardwareProfile {
  const plain = laptop(0, ramGb);
  const gpu = { ...plain.gpu, ...card, available: true };
  return { ...plain, gpu, tier: inspector.computeTier(gpu, plain.ram) };
}

function hub(profile: HardwareProfile, installed: string[] = []) {
  const logger = mock<LoggerService>();
  const onDisk = new Set(installed);
  const resident = new Map<string, { totalMb: number; cardMb: number; window: number }>();
  const ollama = {
    type: 'ollama',
    getBaseUrl: () => 'http://fake-ollama:11434',
    getApiKey: () => undefined,
    healthCheck: async () => ({ running: true, healthy: true, modelsLoaded: [...onDisk] }),
    isModelLoaded: async (id: string) => resident.has(id),
    residentContextLength: async () => null,
    loadModel: async (id: string, options?: { contextLength?: number }) => {
      const window = options?.contextLength ?? 4096;
      const weightsMb = CURATED_MODELS.find((model) => model.backend === 'ollama' && model.backendModelId === id)?.runtime.memoryFootprintMb ?? 0;
      const totalMb = weightsMb + window / 32;
      resident.set(id, { totalMb, cardMb: Math.min(totalMb, Math.max(0, profile.gpu.vramMb - 1024)), window });
    },
    listResident: async (): Promise<BackendResidency> => ({
      backend: 'ollama',
      source: 'measured',
      models: [...resident].map(([id, model]) => ({
        id,
        engineGpuBytes: model.cardMb * MIB,
        totalBytes: model.totalMb * MIB,
        expiresAt: null,
        contextLength: model.window,
        quantization: null,
      })),
    }),
  };
  const silent = (type: InferenceBackendType) => ({ type, healthCheck: async () => ({ running: false, healthy: false, modelsLoaded: [] }) });

  const registry = new ModelRegistryService(logger);
  const backends = new InferenceBackendRegistry(ollama as never, silent('vllm') as never, silent('lemonade') as never, silent('omlx') as never);
  const sampler = mock<GpuProcessSamplerService>();
  sampler.sampleVramByProcess.mockResolvedValue([]);
  const memory = new MemoryManagerService(logger, registry, backends, new ModelResidencyService(backends, logger), sampler);
  const hardware = {
    getProfile: async () => structuredClone(profile),
    computeTier: inspector.computeTier.bind(inspector),
  } as unknown as HardwareInspectorService;
  const metrics = mock<HostMetricsService>();
  metrics.readHostSection.mockResolvedValue({ diskTotalGb: 500, diskUsedGb: 100 } as never);
  metrics.getDisplayLoad.mockResolvedValue({ diskSize: 500, diskUsed: 100 } as never);
  const puller = new ModelPullerService(logger, registry, hardware, memory, metrics, backends);
  const cloud = mock<CloudFallbackService>();
  cloud.getEnabledProviders.mockReturnValue([]);
  cloud.toAppEnv.mockReturnValue({});
  const config = mock<ConfigurationService>();
  config.getInferencePreferences.mockReturnValue({ preferredBackend: null, preferredModel: null, maxNumCtx: null } as never);
  config.getHubPoolPreferences.mockReturnValue({ poolRouteAppsAlways: false } as never);
  const peers = mock<HubPoolPeerService>();
  peers.hasConnectedPeers.mockResolvedValue(false);
  const endpoints = new InferenceEndpointService(logger, backends, ollama as never, peers, config);
  const apps = new AppCredentialsService(logger, hardware, registry, puller, cloud, ollama as never, config, endpoints, memory);
  const router = new InferenceRouterService(logger, hardware, registry, memory, cloud, backends, puller, config);

  return {
    puller,
    router,
    /** The model setup marks Default on Ollama. */
    firstModel: () => {
      const tier = onboardingTier(profile, hardware.computeTier);
      return defaultChatModelId({
        backend: 'ollama',
        availableModels: registry.getModelsForHardware(tier, profile, { includeRemoteHostBackends: true }),
        recommendedModels: registry.getRecommendedModelsForHardware(tier, profile),
        candidateIds: [],
      });
    },
    /** What an agent app is handed, and what it would make the Hub download. */
    agentApp: async () => {
      const { env, prePull } = await apps.previewCredentials('openclaw');
      return { model: env.DEFAULT_MODEL, window: env.CI_LLM_NUM_CTX, download: prePull.find(({ kind, pull }) => kind === 'chat' && pull)?.catalogId };
    },
    loadedAt: (id: string) => resident.get(id)?.window,
  };
}

describe('the first model on a laptop with an NVIDIA card', () => {
  // A 4 GB card and larger keeps the models it had. Under that, the laptop starts on what it starts on without the card.
  it.each([
    [0, 16, 'qwen3-5-4b', 'qwen3-5-4b'],
    [2, 16, 'qwen3-5-4b', 'qwen3-5-4b'],
    [3, 16, 'qwen3-5-4b', 'qwen3-5-4b'],
    [4, 16, 'nemotron-3-nano-4b', 'qwen3-5-0-8b'],
    [6, 16, 'qwen3-5-4b', 'qwen3-4b'],
    [8, 16, 'qwen3-5-4b', 'qwen3-5-4b'],
    [0, 32, 'gemma4-12b', 'qwen3-5-4b'],
    [2, 32, 'gemma4-12b', 'qwen3-5-4b'],
    [3, 32, 'gemma4-12b', 'qwen3-5-4b'],
    [4, 32, 'nemotron-3-nano-4b', 'qwen3-5-0-8b'],
    [6, 32, 'qwen3-5-4b', 'qwen3-4b'],
    [8, 32, 'qwen3-5-4b', 'qwen3-5-4b'],
  ])('with a %i GB card and %i GB of memory is %s, and an agent app downloads %s', async (cardGb, ramGb, first, download) => {
    const laptopHub = hub(laptop(cardGb, ramGb));

    expect(laptopHub.firstModel()).toBe(first);
    expect((await laptopHub.agentApp()).download).toBe(download);
  });

  describe.each([2, 3])('beside a %i GB card and 16 GB of memory', (cardGb) => {
    it('can be downloaded, loaded, and pinned', async () => {
      await expect(hub(laptop(cardGb, 16)).puller.evaluatePull('qwen3-5-4b')).resolves.toMatchObject({ alreadyInstalled: false, canPull: true });

      const { router, loadedAt } = hub(laptop(cardGb, 16), ['qwen3.5:4b']);
      await expect(router.loadTrackedModel('qwen3-5-4b', { origin: 'operator' })).resolves.toEqual({ loaded: true });
      expect(loadedAt('qwen3.5:4b')).toBe(32_768);
      await expect(router.pinTrackedModel('qwen3-5-4b', { origin: 'operator' })).resolves.toEqual({ pinned: true });
    });

    it('is handed to apps with the window they get without the card', async () => {
      const withCard = await hub(laptop(cardGb, 16), ['qwen3.5:4b']).agentApp();

      expect(withCard).toEqual(await hub(laptop(0, 16), ['qwen3.5:4b']).agentApp());
      expect(withCard).toEqual({ model: 'qwen3.5:4b', window: '32768', download: undefined });
    });

    // Hubs that already run: the update must not fetch a second model beside one the app can use.
    it('is not downloaded for an app that has a model it can use', async () => {
      const { model, download } = await hub(laptop(cardGb, 16), ['deepseek-r1:1.5b']).agentApp();

      expect(model).toBe('deepseek-r1:1.5b');
      expect(download).toBeUndefined();
    });

    // Without a card such a request fails with a 503. Beside one, it always went to Ollama, which found room for it.
    it('is still left to Ollama when the memory is short', async () => {
      const { router } = hub(laptop(cardGb, 16, 5_000), ['qwen3.5:4b']);

      const outcome = await router.loadTrackedModel('qwen3-5-4b', { origin: 'request', numCtx: null });

      expect(outcome).toMatchObject({ loaded: false });
      expect(outcome).not.toHaveProperty('systemMemory');
      await expect(router.prepareTrackedModel('qwen3.5:4b')).resolves.toBeNull();
    });
  });
});

// The suggestions leave these cards out and go by the memory of the computer. The checks looked at the card, so the Hub
// refused to download the model it had just suggested.
describe.each([
  { name: 'a 4 GB Arc', card: { vendor: 'intel', model: 'DG2 [Arc A310]', vramMb: 4_096 }, pinned: true },
  // The Hub can't read the size of an NVIDIA card without NVIDIA's driver, and pins nothing beside a card like that.
  { name: 'a card of unknown size', card: { vendor: 'nvidia', model: 'TU117 [GeForce GTX 1650]', vramMb: 0 }, pinned: false },
] as const)('the first model beside $name', ({ card, pinned }) => {
  it.each([
    [16, 'qwen3-5-4b', 'qwen3.5:4b', 32_768],
    [32, 'gemma4-12b', 'gemma4:12b', 65_536],
  ])('and %i GB of memory is %s, and can be downloaded and loaded', async (ramGb, first, tag, window) => {
    const profile = laptopWith(card, ramGb);
    const fresh = hub(profile);
    expect(fresh.firstModel()).toBe(first);
    await expect(fresh.puller.evaluatePull(first)).resolves.toMatchObject({ alreadyInstalled: false, canPull: true });

    const { router, loadedAt } = hub(profile, [tag]);
    await expect(router.loadTrackedModel(first, { origin: 'operator' })).resolves.toEqual({ loaded: true });
    expect(loadedAt(tag)).toBe(window);
    await expect(router.pinTrackedModel(first, { origin: 'operator' })).resolves.toMatchObject({ pinned });
  });

  it('is handed to apps with the window they get without the card', async () => {
    expect(await hub(laptopWith(card, 16), ['qwen3.5:4b']).agentApp()).toEqual({ model: 'qwen3.5:4b', window: '32768', download: undefined });
  });

  it('is still left to Ollama when the memory is short', async () => {
    const profile = laptopWith(card, 16);
    const { router } = hub({ ...profile, ram: { ...profile.ram, availableMb: 5_000 } }, ['qwen3.5:4b']);

    const outcome = await router.loadTrackedModel('qwen3-5-4b', { origin: 'request', numCtx: null });

    expect(outcome).toMatchObject({ loaded: false });
    expect(outcome).not.toHaveProperty('systemMemory');
  });
});
