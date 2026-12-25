import { LoggerService } from '@/core/logger/logger.service';
import { HostMetricsService } from '@/modules/system/host-metrics.service';
import { Test } from '@nestjs/testing';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { mock, type MockProxy } from 'vitest-mock-extended';
import { HardwareInspectorService } from '../hardware-inspector.service';
import { MemoryManagerService } from '../memory-manager.service';
import { ModelPullerService, weightsFloorMb } from '../model-puller.service';
import { ModelRegistryService } from '../model-registry.service';
import { InferenceBackendRegistry } from '../backends/backend-registry';
import { OllamaBackend } from '../backends/ollama.backend';
import { VllmBackend } from '../backends/vllm.backend';
import { LemonadeBackend } from '../backends/lemonade.backend';
import { OmlxBackend } from '../backends/omlx.backend';
import type { CuratedModel, HardwareProfile, TrackedModel } from '@ci-hub/common/types';

const profile: HardwareProfile = {
  gpu: { available: true, vendor: 'nvidia', model: 'RTX', vramMb: 8192, unifiedMemory: false, driverVersion: '1', runtimeAvailable: true },
  npu: { available: false, model: '' },
  ram: { totalMb: 16384, availableMb: 12000 },
  cpu: { arch: 'x86_64', cores: 8, model: 'CPU' },
  effectiveInferenceMemoryMb: 8192,
  tier: 'medium',
};

const curated: CuratedModel = {
  id: 'phi-4-mini',
  displayName: 'Phi-4 Mini',
  description: '',
  modality: 'llm',
  purpose: 'general',
  backend: 'ollama',
  backendModelId: 'phi4-mini',
  requirements: { diskMb: 3000, gpuVendors: ['nvidia', 'cpu'], minTier: 'medium' },
  runtime: { memoryFootprintMb: 4096, input: ['text'], pinnedByDefault: false },
  tiers: { high: 'available', medium: 'recommended', low: 'available', cpuOnly: 'available' },
} as CuratedModel;

describe('ModelPullerService.evaluatePull', () => {
  let service: ModelPullerService;
  let logger: MockProxy<LoggerService>;
  let memoryManager: MockProxy<MemoryManagerService>;
  let hostMetrics: MockProxy<HostMetricsService>;
  let modelRegistry: MockProxy<ModelRegistryService>;
  let ollamaBackend: MockProxy<OllamaBackend>;
  let lemonadeBackend: MockProxy<LemonadeBackend>;
  let omlxBackend: MockProxy<OmlxBackend>;
  let vllmBackend: MockProxy<VllmBackend>;
  let hardwareInspector: MockProxy<HardwareInspectorService>;

  beforeEach(async () => {
    hardwareInspector = mock<HardwareInspectorService>();
    logger = mock<LoggerService>();
    memoryManager = mock<MemoryManagerService>();
    hostMetrics = mock<HostMetricsService>();
    modelRegistry = mock<ModelRegistryService>();
    ollamaBackend = mock<OllamaBackend>();
    lemonadeBackend = mock<LemonadeBackend>();
    omlxBackend = mock<OmlxBackend>();
    vllmBackend = mock<VllmBackend>();

    hardwareInspector.getProfile.mockResolvedValue(profile);
    memoryManager.calculateBudget.mockResolvedValue({
      totalVramMb: 8192,
      totalRamMb: 16384,
      systemReservedRamMb: 1024,
      dockerOverheadMb: 0,
      appContainerBudgetMb: 0,
      modelBudgetVramMb: 7000,
      modelBudgetRamMb: 15000,
      modelUsedVramMb: 0,
      modelUsedRamMb: 0,
      pinnedVramMb: 0,
      pinnedRamMb: 0,
      usage: { sampledAt: '2026-09-20T00:00:00.000Z', backends: [] },
    });
    memoryManager.canFitModel.mockResolvedValue({ fits: true, availableMb: 7000, requiredMb: 4096 });
    hostMetrics.readHostSection.mockResolvedValue(null);
    hostMetrics.getDisplayLoad.mockResolvedValue({
      diskSize: 100,
      diskUsed: 50,
      percentUsed: 50,
      cpuLoad: 0,
      cpuCores: 8,
      memoryTotal: 16,
      memoryUsed: 8,
      percentUsedMemory: 50,
      hasVmWedge: false,
      runtimeKind: 'container-only',
    });
    modelRegistry.getCuratedModel.mockReturnValue(curated);
    modelRegistry.getModelsForTier.mockReturnValue([curated]);
    modelRegistry.getTrackedModel.mockReturnValue(undefined);
    ollamaBackend.healthCheck.mockResolvedValue({ running: true, healthy: true, modelsLoaded: [] });

    const moduleRef = await Test.createTestingModule({
      providers: [
        ModelPullerService,
        { provide: LoggerService, useValue: logger },
        { provide: ModelRegistryService, useValue: modelRegistry },
        { provide: HardwareInspectorService, useValue: hardwareInspector },
        { provide: MemoryManagerService, useValue: memoryManager },
        { provide: HostMetricsService, useValue: hostMetrics },
        { provide: OllamaBackend, useValue: ollamaBackend },
        { provide: VllmBackend, useValue: vllmBackend },
        { provide: LemonadeBackend, useValue: lemonadeBackend },
        { provide: OmlxBackend, useValue: omlxBackend },
        InferenceBackendRegistry,
      ],
    }).compile();

    service = moduleRef.get(ModelPullerService);
  });

  it('allows pull when disk and memory budgets are sufficient', async () => {
    const result = await service.evaluatePull('phi-4-mini');
    expect(result.canPull).toBe(true);
    expect(result.alreadyInstalled).toBe(false);
  });

  // oMLX does not list the catalog's `mlx-community/<name>` (0.7.3.dev1, measured on /v1/models): a model directory is
  // listed by its own name, the Hugging Face cache by `<org>--<name>`. Matched exactly, every oMLX row read as missing.
  describe('a model oMLX serves', () => {
    const qwen = {
      ...curated,
      id: 'qwen3-8b-mlx',
      backend: 'omlx',
      backendModelId: 'mlx-community/Qwen3-8B-4bit',
    } as CuratedModel;

    beforeEach(() => {
      modelRegistry.getCuratedModel.mockReturnValue(qwen);
    });

    it.each([
      ['a model directory', 'Qwen3-8B-4bit'],
      ['the Hugging Face cache', 'mlx-community--Qwen3-8B-4bit'],
    ])('marks a model oMLX lists from %s as a no-op pull', async (_layout, listed) => {
      omlxBackend.healthCheck.mockResolvedValue({ running: true, healthy: true, modelsLoaded: [listed] });

      const result = await service.evaluatePull('qwen3-8b-mlx');

      expect(result.alreadyInstalled).toBe(true);
    });

    it('does not mark a model oMLX does not list', async () => {
      omlxBackend.healthCheck.mockResolvedValue({ running: true, healthy: true, modelsLoaded: ['Qwen3-8B-8bit'] });

      const result = await service.evaluatePull('qwen3-8b-mlx');

      expect(result.alreadyInstalled).toBe(false);
    });

    it('downloads a model oMLX does not list through oMLX, and marks it pulled only once that succeeds', async () => {
      modelRegistry.getModelsForTier.mockReturnValue([qwen]);
      omlxBackend.healthCheck.mockResolvedValue({ running: true, healthy: true, modelsLoaded: [] });
      omlxBackend.pullModel.mockResolvedValue();

      expect((await service.evaluatePull('qwen3-8b-mlx')).canPull).toBe(true);
      await service.pullModel('qwen3-8b-mlx');

      expect(omlxBackend.pullModel).toHaveBeenCalledWith('mlx-community/Qwen3-8B-4bit', expect.any(Function), expect.any(AbortSignal));
      expect(modelRegistry.updateModelState).toHaveBeenCalledWith('qwen3-8b-mlx', 'pulled');
    });

    it("records oMLX's refusal as the model's error instead of a download", async () => {
      modelRegistry.getModelsForTier.mockReturnValue([qwen]);
      omlxBackend.healthCheck.mockResolvedValue({ running: true, healthy: true, modelsLoaded: [] });
      omlxBackend.pullModel.mockRejectedValue(new Error("oMLX refused to download mlx-community/Qwen3-8B-4bit: its admin API needs oMLX's API key"));
      modelRegistry.getTrackedModel.mockReturnValue({ catalogId: 'qwen3-8b-mlx', backend: 'omlx', state: 'pulling' } as TrackedModel);

      await expect(service.pullModel('qwen3-8b-mlx')).rejects.toThrow('admin API');

      expect(modelRegistry.updateModelState).toHaveBeenCalledWith('qwen3-8b-mlx', 'error', expect.stringContaining('admin API'));
      expect(modelRegistry.updateModelState).not.toHaveBeenCalledWith('qwen3-8b-mlx', 'pulled');
    });
  });

  it('still refuses to download a vLLM model, which the server loads from the host', async () => {
    const vllmRow = { ...curated, id: 'qwen3-vllm', backend: 'vllm', backendModelId: 'Qwen/Qwen3-4B-Instruct-2507' } as CuratedModel;
    modelRegistry.getCuratedModel.mockReturnValue(vllmRow);
    modelRegistry.getModelsForTier.mockReturnValue([vllmRow]);
    vllmBackend.healthCheck.mockResolvedValue({ running: true, healthy: true, modelsLoaded: [] });

    const result = await service.evaluatePull('qwen3-vllm');

    expect(result.canPull).toBe(false);
    expect(result.reason).toContain('loads weights on the host');
  });

  it('marks already-installed models as no-op pulls', async () => {
    ollamaBackend.healthCheck.mockResolvedValue({ running: true, healthy: true, modelsLoaded: ['phi4-mini'] });
    const result = await service.evaluatePull('phi-4-mini');
    expect(result.alreadyInstalled).toBe(true);
    expect(result.canPull).toBe(true);
  });

  // `ollama rm` leaves the registry's entry behind until the Hub restarts. Believed over Ollama's
  // own list, it answered "already installed", so choosing the model again downloaded nothing.
  it('downloads a model the registry still lists as pulled once Ollama no longer has it', async () => {
    modelRegistry.getTrackedModel.mockReturnValue({
      catalogId: 'phi-4-mini',
      backend: 'ollama',
      backendModelId: 'phi4-mini',
      state: 'pulled',
    } as TrackedModel);

    const result = await service.evaluatePull('phi-4-mini');

    expect(result.alreadyInstalled).toBe(false);
    expect(result.canPull).toBe(true);
  });

  it('still counts the registry entry as installed while Ollama cannot be asked', async () => {
    modelRegistry.getTrackedModel.mockReturnValue({
      catalogId: 'phi-4-mini',
      backend: 'ollama',
      backendModelId: 'phi4-mini',
      state: 'pulled',
    } as TrackedModel);
    ollamaBackend.healthCheck.mockResolvedValue({ running: false, healthy: false, modelsLoaded: [] });

    const result = await service.evaluatePull('phi-4-mini');

    expect(result.alreadyInstalled).toBe(true);
  });

  // The stale `pulled` entry is still there while the new download waits in the queue. Read as done,
  // POST /models/pull and MCP hub_pull_model answered "pulled" before anything was downloaded.
  it('waits for the new download of a model the registry still lists as pulled', async () => {
    modelRegistry.getTrackedModel.mockReturnValue({
      catalogId: 'phi-4-mini',
      backend: 'ollama',
      backendModelId: 'phi4-mini',
      state: 'pulled',
    } as TrackedModel);
    let finishPull: (() => void) | undefined;
    ollamaBackend.pullModel.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          finishPull = resolve;
        }),
    );

    await expect(service.startPull('phi-4-mini')).resolves.toMatchObject({ status: 'queued' });
    let done = false;
    const waited = service.waitForPullCompletion('phi-4-mini', 5_000).then(() => {
      done = true;
    });
    await vi.waitFor(() => expect(finishPull).toBeDefined());
    expect(done).toBe(false);

    finishPull?.();
    await waited;
    expect(modelRegistry.updateModelState).toHaveBeenCalledWith('phi-4-mini', 'pulled');
  });

  it('blocks pull when disk is insufficient', async () => {
    hostMetrics.getDisplayLoad.mockResolvedValue({
      diskSize: 10,
      diskUsed: 9,
      percentUsed: 90,
      cpuLoad: 0,
      cpuCores: 8,
      memoryTotal: 16,
      memoryUsed: 8,
      percentUsedMemory: 50,
      hasVmWedge: false,
      runtimeKind: 'container-only',
    });
    const result = await service.evaluatePull('phi-4-mini');
    expect(result.canPull).toBe(false);
    expect(result.reason).toMatch(/disk/i);
  });

  it('allows pull when the model does not fit in free memory right now (loading decides that)', async () => {
    memoryManager.canFitModel.mockResolvedValue({ fits: false, availableMb: 1024, requiredMb: 4096 });
    const result = await service.evaluatePull('phi-4-mini');
    expect(result.canPull).toBe(true);
    expect(result.reason).toBeUndefined();
    expect(memoryManager.canFitModel).not.toHaveBeenCalled();
  });

  // An RTX 3080 (10 GB) reads as tier `medium`, which admits 20+ GB models. A model whose weights
  // alone are larger than the node's whole model budget with nothing loaded is refused by every load
  // and pin, so downloading it only spends the disk. Free memory right now still does not matter (the
  // case above).
  it('refuses a model whose weights alone are bigger than the whole model budget with nothing loaded', async () => {
    modelRegistry.getCuratedModel.mockReturnValue({
      ...curated,
      parameterScale: 31,
      requirements: { ...curated.requirements, diskMb: 20_480 },
      runtime: { ...curated.runtime, memoryFootprintMb: 22_528 },
    } as CuratedModel);

    const result = await service.evaluatePull('phi-4-mini');

    expect(result.canPull).toBe(false);
    // 31B parameters at 4 bits each, not the catalog's 22528 MB footprint.
    expect(result.reason).toMatch(
      /weights need at least 14781 MB, more than the 7000 MB of GPU memory this node has for models with nothing else loaded/,
    );
  });

  it('judges a row with no parameter count by its download size', async () => {
    modelRegistry.getCuratedModel.mockReturnValue({
      ...curated,
      requirements: { ...curated.requirements, diskMb: 9_000 },
      runtime: { ...curated.runtime, memoryFootprintMb: 9_900 },
    } as CuratedModel);

    const result = await service.evaluatePull('phi-4-mini');

    expect(result.canPull).toBe(false);
    expect(result.reason).toMatch(/at least 9000 MB/);
  });

  it('judges a unified-memory node against its RAM budget, not what is free now', async () => {
    hardwareInspector.getProfile.mockResolvedValue({ ...profile, gpu: { ...profile.gpu, unifiedMemory: true } });
    modelRegistry.getCuratedModel.mockReturnValue({ ...curated, runtime: { ...curated.runtime, memoryFootprintMb: 14_000 } } as CuratedModel);
    // 15000 MB of RAM for models, 12000 of it held by something else right now.
    memoryManager.calculateBudget.mockResolvedValue({
      ...(await memoryManager.calculateBudget(profile)),
      modelUsedRamMb: 12_000,
    });

    const result = await service.evaluatePull('phi-4-mini');

    expect(result.canPull).toBe(true);
  });

  // Lemonade uses the graphics in a Ryzen processor and Ollama doesn't, so they don't have the same memory there.
  it.each(['ollama', 'lemonade'] as const)('judges a model for %s by the memory of that engine', async (backend) => {
    modelRegistry.getCuratedModel.mockReturnValue({ ...curated, backend } as CuratedModel);
    lemonadeBackend.healthCheck.mockResolvedValue({ running: true, healthy: true, modelsLoaded: [] });

    await service.evaluatePull('phi-4-mini');

    expect(memoryManager.calculateBudget).toHaveBeenCalledWith(profile, backend);
  });

  it("refuses a Lemonade model the connected server's registry does not list, naming the registry", async () => {
    const lemonadeRow = { ...curated, id: 'qwen3-8-27b-lemonade', backend: 'lemonade', backendModelId: 'Qwen3.8-27B-GGUF' } as CuratedModel;
    modelRegistry.getCuratedModel.mockReturnValue(lemonadeRow);
    lemonadeBackend.healthCheck.mockResolvedValue({ running: true, healthy: true, modelsLoaded: [] });
    lemonadeBackend.offersModel.mockReturnValue(false);

    const result = await service.evaluatePull('qwen3-8-27b-lemonade');

    expect(result.canPull).toBe(false);
    expect(result.reason).toMatch(/lemonade on this node does not list Qwen3\.8-27B-GGUF in its model registry/);
    expect(result.reason).not.toMatch(/hardware tier/);
  });

  // A refusal-ablated build is left out of every tier list a picker or default reads, and downloaded only when a person names it: the pull
  // check is the one caller that asks the registry for those rows too.
  it('asks the registry for refusal-ablated builds as well, because a pull names its model', async () => {
    await service.evaluatePull('phi-4-mini');

    expect(modelRegistry.getModelsForTier).toHaveBeenCalledWith('medium', { includeAblated: true });
  });

  // Ollama 0.30.8 asked for gemma4:e2b got HTTP 412 from Ollama's registry, which a save then showed only in a toast.
  it('refuses an Ollama model this Ollama is too old to download, naming both versions', async () => {
    const gemma = {
      ...curated,
      id: 'gemma4-e2b',
      backendModelId: 'gemma4:e2b',
      requirements: { ...curated.requirements, minEngineVersion: '0.30.9' },
    } as CuratedModel;
    modelRegistry.getCuratedModel.mockReturnValue(gemma);
    modelRegistry.getModelsForTier.mockReturnValue([]);
    ollamaBackend.offersModel.mockReturnValue(false);
    ollamaBackend.serverVersion.mockReturnValue('0.30.8');

    const result = await service.evaluatePull('gemma4-e2b');

    expect(result.canPull).toBe(false);
    expect(result.reason).toBe(
      'Ollama 0.30.8 is too old to download gemma4:e2b, which needs Ollama 0.30.9 or newer. Update Ollama, or choose another model.',
    );
    expect(ollamaBackend.refreshServerVersion).toHaveBeenCalledTimes(1);
  });

  // The refusal above asks the operator to update Ollama. The retry comes within the minute a reading stands.
  it('reads the Ollama version again before refusing and pulls once the update shows', async () => {
    const gemma = {
      ...curated,
      id: 'gemma4-e2b',
      backendModelId: 'gemma4:e2b',
      requirements: { ...curated.requirements, minEngineVersion: '0.30.9' },
    } as CuratedModel;
    modelRegistry.getCuratedModel.mockReturnValue(gemma);
    // The tier list leaves out a row Ollama does not offer, so it must be read after the version is.
    modelRegistry.getModelsForTier.mockImplementation(() => (ollamaBackend.refreshServerVersion.mock.calls.length > 0 ? [gemma] : []));
    ollamaBackend.offersModel.mockReturnValueOnce(false).mockReturnValue(true);
    ollamaBackend.refreshServerVersion.mockResolvedValue();

    const result = await service.evaluatePull('gemma4-e2b');

    expect(ollamaBackend.refreshServerVersion).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ canPull: true, alreadyInstalled: false });
  });

  it('keeps the refusal without reading the version of an Ollama that did not answer', async () => {
    const gemma = {
      ...curated,
      id: 'gemma4-e2b',
      backendModelId: 'gemma4:e2b',
      requirements: { ...curated.requirements, minEngineVersion: '0.30.9' },
    } as CuratedModel;
    modelRegistry.getCuratedModel.mockReturnValue(gemma);
    ollamaBackend.healthCheck.mockResolvedValue({ running: false, healthy: false, modelsLoaded: [] });
    ollamaBackend.offersModel.mockReturnValue(false);
    ollamaBackend.serverVersion.mockReturnValue('0.30.8');

    const result = await service.evaluatePull('gemma4-e2b');

    expect(ollamaBackend.refreshServerVersion).not.toHaveBeenCalled();
    expect(result.canPull).toBe(false);
    expect(result.reason).toMatch(/^Ollama 0\.30\.8 is too old to download gemma4:e2b/);
  });

  it('counts a model Lemonade lists as user.<id> as installed, so a restart does not re-register it', async () => {
    const embedder = {
      ...curated,
      id: 'nomic-embed-text-v1-5-lemonade',
      backend: 'lemonade',
      backendModelId: 'nomic-embed-text-v1.5-GGUF',
      modality: 'embedding',
    } as CuratedModel;
    modelRegistry.getCuratedModel.mockReturnValue(embedder);
    lemonadeBackend.healthCheck.mockResolvedValue({ running: true, healthy: true, modelsLoaded: ['user.nomic-embed-text-v1.5-GGUF'] });

    const result = await service.evaluatePull('nomic-embed-text-v1-5-lemonade');

    expect(result.alreadyInstalled).toBe(true);
  });

  it("passes the cache the router's plan sized the window for, and nothing when the plan names none", async () => {
    const quantized = {
      ...curated,
      id: 'qwen3-8-27b-lemonade',
      backend: 'lemonade',
      backendModelId: 'Qwen3.8-27B-GGUF',
      modality: 'llm',
      runtime: { ...curated.runtime, kvCacheType: 'q8_0' },
    } as CuratedModel;
    modelRegistry.getCuratedModel.mockReturnValue(quantized);
    lemonadeBackend.engineModelId.mockImplementation((id) => id);

    await service.loadModel('qwen3-8-27b-lemonade', { contextLength: 65_536, kvCacheType: 'q8_0' });
    expect(lemonadeBackend.loadModel).toHaveBeenLastCalledWith('Qwen3.8-27B-GGUF', { embedding: false, contextLength: 65_536, kvCacheType: 'q8_0' });

    // The catalog row alone decides nothing: that is the plan's to say.
    await service.loadModel('qwen3-8-27b-lemonade', { contextLength: 32_768 });
    expect(lemonadeBackend.loadModel).toHaveBeenLastCalledWith('Qwen3.8-27B-GGUF', { embedding: false, contextLength: 32_768 });
  });

  it('loads and unloads under the name the engine knows the model by', async () => {
    const embedder = {
      ...curated,
      id: 'nomic-embed-text-v1-5-lemonade',
      backend: 'lemonade',
      backendModelId: 'nomic-embed-text-v1.5-GGUF',
      modality: 'embedding',
    } as CuratedModel;
    modelRegistry.getCuratedModel.mockReturnValue(embedder);
    lemonadeBackend.engineModelId.mockImplementation((id) => `user.${id}`);

    await service.loadModel('nomic-embed-text-v1-5-lemonade');
    await service.unloadModel('nomic-embed-text-v1-5-lemonade');

    expect(lemonadeBackend.loadModel).toHaveBeenCalledWith('user.nomic-embed-text-v1.5-GGUF', { embedding: true, contextLength: undefined });
    expect(lemonadeBackend.unloadModel).toHaveBeenCalledWith('user.nomic-embed-text-v1.5-GGUF', { embedding: true });

    // On an AMD ROCm host the embedder goes to the CPU, so the chat model is the card's only
    // llama-server (ROCm/ROCm#5107: a second one spins the GPU at 100 % while idle).
    hardwareInspector.getProfile.mockResolvedValue({ ...profile, gpu: { ...profile.gpu, vendor: 'amd', hostRocmAvailable: true } });
    await service.loadModel('nomic-embed-text-v1-5-lemonade');
    expect(lemonadeBackend.loadModel).toHaveBeenLastCalledWith('user.nomic-embed-text-v1.5-GGUF', {
      embedding: true,
      contextLength: undefined,
      device: 'cpu',
    });
  });

  it('records its own load as the Hub’s, and drops the cached memory observation after a load and after an unload, failed or not', async () => {
    modelRegistry.getCuratedModel.mockReturnValue(curated);

    await service.loadModel('phi-4-mini');
    expect(modelRegistry.markHubLoaded).toHaveBeenCalledWith('phi-4-mini');
    expect(memoryManager.invalidateObservation).toHaveBeenCalledTimes(1);

    await service.unloadModel('phi-4-mini');
    expect(memoryManager.invalidateObservation).toHaveBeenCalledTimes(2);

    ollamaBackend.unloadModel.mockRejectedValueOnce(new Error('engine busy'));
    await expect(service.unloadModel('phi-4-mini')).rejects.toThrow('engine busy');
    expect(memoryManager.invalidateObservation).toHaveBeenCalledTimes(3);

    ollamaBackend.loadModel.mockRejectedValueOnce(new Error('out of memory'));
    modelRegistry.markHubLoaded.mockClear();
    await expect(service.loadModel('phi-4-mini')).rejects.toThrow('out of memory');
    expect(modelRegistry.markHubLoaded).not.toHaveBeenCalled();
    expect(memoryManager.invalidateObservation).toHaveBeenCalledTimes(4);
  });

  // L3: the router marks a window it stepped below an app's floor for memory it could not free; the
  // engine is the one that decides not to save it, so the mark must reach it.
  it("hands the engine the router's provisional window mark, and adds nothing when there is none", async () => {
    const gemma = {
      ...curated,
      id: 'gemma4-e4b-lemonade',
      backend: 'lemonade',
      backendModelId: 'Gemma-4-E4B-it-GGUF',
      modality: 'llm',
    } as CuratedModel;
    modelRegistry.getCuratedModel.mockReturnValue(gemma);
    lemonadeBackend.engineModelId.mockImplementation((id) => id);

    await service.loadModel('gemma4-e4b-lemonade', { contextLength: 32_768, provisionalWindow: true });
    await service.loadModel('gemma4-e4b-lemonade', { contextLength: 64_000 });

    expect(lemonadeBackend.loadModel.mock.calls).toEqual([
      ['Gemma-4-E4B-it-GGUF', { embedding: false, contextLength: 32_768, provisionalWindow: true }],
      ['Gemma-4-E4B-it-GGUF', { embedding: false, contextLength: 64_000 }],
    ]);
  });

  it('logs pull progress so model downloads appear in hub logs', async () => {
    ollamaBackend.pullModel.mockImplementation(async (_modelId, onProgress) => {
      onProgress?.({ status: 'pulling manifest', total: 100, completed: 1, percent: 1 });
      onProgress?.({ status: 'pulling manifest', total: 100, completed: 5, percent: 5 });
      onProgress?.({ status: 'pulling layers', total: 100, completed: 27, percent: 27 });
      onProgress?.({ status: 'pulling layers', total: 100, completed: 29, percent: 29 });
      onProgress?.({ status: 'verifying sha256 digest', total: 100, completed: 100, percent: 100 });
    });

    await service.pullModel('phi-4-mini');

    expect(logger.info).toHaveBeenCalledWith('[ModelPuller] Pulling phi-4-mini via ollama (backendId: phi4-mini)');
    expect(logger.info).toHaveBeenCalledWith('[ModelPuller] Pull progress phi-4-mini: 1% pulling manifest');
    expect(logger.info).toHaveBeenCalledWith('[ModelPuller] Pull progress phi-4-mini: 5% pulling manifest');
    expect(logger.info).toHaveBeenCalledWith('[ModelPuller] Pull progress phi-4-mini: 27% pulling layers');
    expect(logger.info).toHaveBeenCalledWith('[ModelPuller] Pull progress phi-4-mini: 29% pulling layers');
    expect(logger.info).toHaveBeenCalledWith('[ModelPuller] Pull progress phi-4-mini: 100% verifying sha256 digest');
    expect(logger.info).toHaveBeenCalledWith('[ModelPuller] Successfully pulled phi-4-mini');
  });
});

describe('ModelPullerService.startPull', () => {
  let service: ModelPullerService;
  let logger: MockProxy<LoggerService>;
  let memoryManager: MockProxy<MemoryManagerService>;
  let hostMetrics: MockProxy<HostMetricsService>;
  let modelRegistry: MockProxy<ModelRegistryService>;
  let ollamaBackend: MockProxy<OllamaBackend>;
  let lemonadeBackend: MockProxy<LemonadeBackend>;

  beforeEach(async () => {
    const hardwareInspector = mock<HardwareInspectorService>();
    logger = mock<LoggerService>();
    memoryManager = mock<MemoryManagerService>();
    hostMetrics = mock<HostMetricsService>();
    modelRegistry = mock<ModelRegistryService>();
    ollamaBackend = mock<OllamaBackend>();
    lemonadeBackend = mock<LemonadeBackend>();

    hardwareInspector.getProfile.mockResolvedValue(profile);
    memoryManager.calculateBudget.mockResolvedValue({
      totalVramMb: 8192,
      totalRamMb: 16384,
      systemReservedRamMb: 1024,
      dockerOverheadMb: 0,
      appContainerBudgetMb: 0,
      modelBudgetVramMb: 7000,
      modelBudgetRamMb: 15000,
      modelUsedVramMb: 0,
      modelUsedRamMb: 0,
      pinnedVramMb: 0,
      pinnedRamMb: 0,
      usage: { sampledAt: '2026-09-20T00:00:00.000Z', backends: [] },
    });
    memoryManager.canFitModel.mockResolvedValue({ fits: true, availableMb: 7000, requiredMb: 4096 });
    hostMetrics.readHostSection.mockResolvedValue(null);
    hostMetrics.getDisplayLoad.mockResolvedValue({
      diskSize: 100,
      diskUsed: 50,
      percentUsed: 50,
      cpuLoad: 0,
      cpuCores: 8,
      memoryTotal: 16,
      memoryUsed: 8,
      percentUsedMemory: 50,
      hasVmWedge: false,
      runtimeKind: 'container-only',
    });
    modelRegistry.getCuratedModel.mockReturnValue(curated);
    modelRegistry.getModelsForTier.mockReturnValue([curated]);
    modelRegistry.getTrackedModel.mockReturnValue(undefined);
    ollamaBackend.healthCheck.mockResolvedValue({ running: true, healthy: true, modelsLoaded: [] });
    ollamaBackend.pullModel.mockResolvedValue(undefined);

    const moduleRef = await Test.createTestingModule({
      providers: [
        ModelPullerService,
        { provide: LoggerService, useValue: logger },
        { provide: ModelRegistryService, useValue: modelRegistry },
        { provide: HardwareInspectorService, useValue: hardwareInspector },
        { provide: MemoryManagerService, useValue: memoryManager },
        { provide: HostMetricsService, useValue: hostMetrics },
        { provide: OllamaBackend, useValue: ollamaBackend },
        { provide: VllmBackend, useValue: mock<VllmBackend>() },
        { provide: LemonadeBackend, useValue: lemonadeBackend },
        { provide: OmlxBackend, useValue: mock<OmlxBackend>() },
        InferenceBackendRegistry,
      ],
    }).compile();

    service = moduleRef.get(ModelPullerService);
  });

  // Nest's exception filter turns a plain Error into `INTERNAL_SERVER_ERROR`, so a throw here reached
  // the Settings page as a download that failed for no stated reason.
  it('answers an unknown catalog id with a reason instead of throwing', async () => {
    modelRegistry.getCuratedModel.mockReturnValue(undefined);

    const result = await service.startPull('no-such-model');

    expect(result).toEqual({ catalogId: 'no-such-model', status: 'error', reason: 'Model no-such-model not found in catalog' });
  });

  it('returns already_installed without enqueueing', async () => {
    ollamaBackend.healthCheck.mockResolvedValue({ running: true, healthy: true, modelsLoaded: ['phi4-mini'] });
    const result = await service.startPull('phi-4-mini');
    expect(result.status).toBe('already_installed');
    expect(ollamaBackend.pullModel).not.toHaveBeenCalled();
  });

  it('dedupes concurrent startPull calls', async () => {
    let resolvePull: (() => void) | undefined;
    ollamaBackend.pullModel.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          resolvePull = resolve;
        }),
    );

    expect(service.isPullPending('phi-4-mini')).toBe(false);
    expect(service.anyPullPending()).toBe(false);
    const first = await service.startPull('phi-4-mini');
    const second = await service.startPull('phi-4-mini');

    expect(first.status).toBe('queued');
    expect(second.status).toBe('in_progress');
    expect(service.isPullPending('phi-4-mini')).toBe(true);
    expect(service.anyPullPending()).toBe(true);
    resolvePull?.();
    await new Promise((r) => setTimeout(r, 0));
    expect(service.isPullPending('phi-4-mini')).toBe(false);
    expect(service.anyPullPending()).toBe(false);
  });

  it('skips blocked pulls when bestEffort is true', async () => {
    hostMetrics.getDisplayLoad.mockResolvedValue({
      diskSize: 10,
      diskUsed: 9,
      percentUsed: 90,
      cpuLoad: 0,
      cpuCores: 8,
      memoryTotal: 16,
      memoryUsed: 8,
      percentUsedMemory: 50,
      hasVmWedge: false,
      runtimeKind: 'container-only',
    });
    const result = await service.startPull('phi-4-mini', { bestEffort: true });
    expect(result.status).toBe('skipped');
    expect(result.reason).toMatch(/disk/i);
    expect(ollamaBackend.pullModel).not.toHaveBeenCalled();
  });

  it('queues pulls serially', async () => {
    const order: string[] = [];
    ollamaBackend.pullModel.mockImplementation(async (modelId) => {
      order.push(modelId);
    });

    const secondCurated = { ...curated, id: 'llama3-3-70b', backendModelId: 'llama3.3:70b' };
    modelRegistry.getCuratedModel.mockImplementation((id: string) => (id === 'llama3-3-70b' ? secondCurated : curated));
    modelRegistry.getModelsForTier.mockReturnValue([curated, secondCurated]);

    await service.startPull('phi-4-mini');
    await service.startPull('llama3-3-70b');
    await new Promise((r) => setTimeout(r, 10));

    expect(order).toEqual(['phi4-mini', 'llama3.3:70b']);
  });

  it('tells its listeners how each queued download ended, once the model is no longer pending', async () => {
    const pendingWhenTold: boolean[] = [];
    const ended: string[] = [];
    const stop = service.onPullEnded((catalogId, outcome) => {
      ended.push(`${catalogId} ${outcome}`);
      pendingWhenTold.push(service.isPullPending(catalogId));
    });

    await service.startPull('phi-4-mini');
    await new Promise((r) => setTimeout(r, 10));
    expect(ended).toEqual(['phi-4-mini landed']);

    ollamaBackend.pullModel.mockRejectedValueOnce(new Error('pull model manifest: file does not exist'));
    await service.startPull('phi-4-mini');
    await new Promise((r) => setTimeout(r, 10));
    expect(ended).toEqual(['phi-4-mini landed', 'phi-4-mini failed']);
    expect(pendingWhenTold).toEqual([false, false]);

    stop();
    await service.startPull('phi-4-mini');
    await new Promise((r) => setTimeout(r, 10));
    expect(ended).toHaveLength(2);
  });

  // The setup wizard asks for this when a model is unticked while it downloads.
  describe('cancelPull', () => {
    const settle = () => new Promise((r) => setTimeout(r, 10));
    const tiny = { ...curated, id: 'gemma3-270m', backendModelId: 'gemma3:270m' } as CuratedModel;
    const small = { ...curated, id: 'qwen3-0-6b', backendModelId: 'qwen3:0.6b' } as CuratedModel;
    const lemonadeRow = { ...curated, id: 'qwen3-8-27b-lemonade', backend: 'lemonade', backendModelId: 'Qwen3.8-27B-GGUF' } as CuratedModel;

    beforeEach(() => {
      const rows = [curated, tiny, small, lemonadeRow];
      modelRegistry.getCuratedModel.mockImplementation((id: string) => rows.find((row) => row.id === id));
      modelRegistry.getModelsForTier.mockReturnValue(rows);
      lemonadeBackend.healthCheck.mockResolvedValue({ running: true, healthy: true, modelsLoaded: [] });
    });

    it('drops a model still waiting in the queue, so the ones behind it are not held up', async () => {
      const asked: string[] = [];
      let finishFirst: () => void = () => undefined;
      ollamaBackend.pullModel.mockImplementation(async (modelId) => {
        asked.push(modelId);
        if (modelId === 'phi4-mini') {
          await new Promise<void>((resolve) => {
            finishFirst = resolve;
          });
        }
      });
      const ended: string[] = [];
      service.onPullEnded((catalogId, outcome) => ended.push(`${catalogId} ${outcome}`));
      await service.startPull('phi-4-mini');
      await service.startPull('gemma3-270m');
      await service.startPull('qwen3-0-6b');
      await settle();

      expect(service.cancelPull('gemma3-270m')).toEqual({ catalogId: 'gemma3-270m', outcome: 'dropped' });
      expect(service.isPullPending('gemma3-270m')).toBe(false);
      finishFirst();
      await settle();

      expect(asked).toEqual(['phi4-mini', 'qwen3:0.6b']);
      expect(ended).toEqual(['gemma3-270m stopped', 'phi-4-mini landed', 'qwen3-0-6b landed']);
    });

    it('stops the Ollama download that is running and forgets the model instead of recording an error', async () => {
      ollamaBackend.pullModel.mockImplementation(
        (_modelId, _onProgress, signal) =>
          new Promise<void>((_resolve, reject) => {
            signal?.addEventListener('abort', () => reject(new Error('Stopped downloading phi4-mini')));
          }),
      );
      const ended: string[] = [];
      service.onPullEnded((catalogId, outcome) => ended.push(`${catalogId} ${outcome}`));
      await service.startPull('phi-4-mini');
      await service.startPull('gemma3-270m');
      await settle();

      expect(service.cancelPull('phi-4-mini')).toEqual({ catalogId: 'phi-4-mini', outcome: 'stopped' });
      await settle();

      expect(service.isPullPending('phi-4-mini')).toBe(false);
      expect(modelRegistry.removeTrackedModel).toHaveBeenCalledWith('phi-4-mini');
      expect(modelRegistry.updateModelState).not.toHaveBeenCalledWith('phi-4-mini', 'error', expect.anything());
      expect(ended).toEqual(['phi-4-mini stopped']);
      // The next one in the queue starts at once.
      expect(ollamaBackend.pullModel).toHaveBeenLastCalledWith('gemma3:270m', expect.any(Function), expect.any(AbortSignal));
    });

    it('downloads a model asked for again while the pull it stopped is still checking the model', async () => {
      const healthy = { running: true, healthy: true, modelsLoaded: [] };
      let answerCheck: () => void = () => undefined;
      ollamaBackend.healthCheck
        .mockResolvedValueOnce(healthy)
        .mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              answerCheck = () => resolve(healthy);
            }),
        )
        .mockResolvedValue(healthy);
      const ended: string[] = [];
      service.onPullEnded((catalogId, outcome) => ended.push(`${catalogId} ${outcome}`));
      await service.startPull('phi-4-mini');
      await settle();

      expect(service.cancelPull('phi-4-mini')).toEqual({ catalogId: 'phi-4-mini', outcome: 'stopped' });
      expect((await service.startPull('phi-4-mini')).status).toBe('queued');
      answerCheck();
      await settle();

      expect(ollamaBackend.pullModel).toHaveBeenCalledTimes(1);
      expect(ollamaBackend.pullModel).toHaveBeenCalledWith('phi4-mini', expect.any(Function), expect.any(AbortSignal));
      expect(ended).toEqual(['phi-4-mini landed']);
      expect(service.isPullPending('phi-4-mini')).toBe(false);
    });

    it('reports the end once when the copy asked for again is dropped while the stopped pull still winds down', async () => {
      const healthy = { running: true, healthy: true, modelsLoaded: [] };
      let answerCheck: () => void = () => undefined;
      ollamaBackend.healthCheck
        .mockResolvedValueOnce(healthy)
        .mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              answerCheck = () => resolve(healthy);
            }),
        )
        .mockResolvedValue(healthy);
      const ended: string[] = [];
      service.onPullEnded((catalogId, outcome) => ended.push(`${catalogId} ${outcome}`));
      await service.startPull('phi-4-mini');
      await settle();

      expect(service.cancelPull('phi-4-mini').outcome).toBe('stopped');
      expect((await service.startPull('phi-4-mini')).status).toBe('queued');
      expect((await service.startPull('phi-4-mini')).status).toBe('in_progress');
      expect(service.cancelPull('phi-4-mini').outcome).toBe('dropped');
      expect(ended).toEqual([]);
      expect(service.isPullPending('phi-4-mini')).toBe(true);
      answerCheck();
      await settle();

      expect(ollamaBackend.pullModel).not.toHaveBeenCalled();
      expect(ended).toEqual(['phi-4-mini stopped']);
      expect(service.isPullPending('phi-4-mini')).toBe(false);
    });

    it('leaves a Lemonade download it has handed over running and says so: Lemonade finishes it anyway', async () => {
      let finish: () => void = () => undefined;
      lemonadeBackend.pullModel.mockImplementation(
        () =>
          new Promise<void>((resolve) => {
            finish = resolve;
          }),
      );
      await service.startPull('qwen3-8-27b-lemonade');
      await settle();

      const result = service.cancelPull('qwen3-8-27b-lemonade');

      expect(result.outcome).toBe('refused');
      expect(result.message).toMatch(/Lemonade cannot stop a download/);
      expect(service.isPullPending('qwen3-8-27b-lemonade')).toBe(true);
      finish();
      await settle();
      expect(modelRegistry.updateModelState).toHaveBeenCalledWith('qwen3-8-27b-lemonade', 'pulled');
    });

    it('forgets a download that failed, so its card stops showing the error', () => {
      modelRegistry.getTrackedModel.mockReturnValue({
        catalogId: 'phi-4-mini',
        state: 'error',
        errorMessage: 'pull model manifest: 412',
      } as TrackedModel);

      expect(service.cancelPull('phi-4-mini')).toEqual({ catalogId: 'phi-4-mini', outcome: 'cleared' });
      expect(modelRegistry.removeTrackedModel).toHaveBeenCalledWith('phi-4-mini');
    });

    it('only forgets the failed download when asked to and leaves a retry of it waiting in the queue', async () => {
      const asked: string[] = [];
      let finishFirst: () => void = () => undefined;
      ollamaBackend.pullModel.mockImplementation(async (modelId) => {
        asked.push(modelId);
        if (modelId === 'phi4-mini') {
          await new Promise<void>((resolve) => {
            finishFirst = resolve;
          });
        }
      });
      modelRegistry.getTrackedModel.mockImplementation((id: string) =>
        id === 'gemma3-270m' ? ({ catalogId: 'gemma3-270m', state: 'error', errorMessage: 'pull model manifest: 412' } as TrackedModel) : undefined,
      );
      const ended: string[] = [];
      service.onPullEnded((catalogId, outcome) => ended.push(`${catalogId} ${outcome}`));
      await service.startPull('phi-4-mini');
      expect((await service.startPull('gemma3-270m')).status).toBe('queued');
      await settle();

      expect(service.cancelPull('gemma3-270m', { onlyFailed: true })).toEqual({ catalogId: 'gemma3-270m', outcome: 'cleared' });
      expect(modelRegistry.removeTrackedModel).toHaveBeenCalledWith('gemma3-270m');
      expect(service.isPullPending('gemma3-270m')).toBe(true);
      finishFirst();
      await settle();

      expect(asked).toEqual(['phi4-mini', 'gemma3:270m']);
      expect(ended).toEqual(['phi-4-mini landed', 'gemma3-270m landed']);
    });

    it('leaves a running download alone when asked only to forget a failed one', async () => {
      ollamaBackend.pullModel.mockImplementation(
        (_modelId, _onProgress, signal) =>
          new Promise<void>((_resolve, reject) => {
            signal?.addEventListener('abort', () => reject(new Error('Stopped downloading phi4-mini')));
          }),
      );
      await service.startPull('phi-4-mini');
      await settle();
      modelRegistry.getTrackedModel.mockReturnValue({ catalogId: 'phi-4-mini', state: 'pulling' } as TrackedModel);

      expect(service.cancelPull('phi-4-mini', { onlyFailed: true })).toEqual({ catalogId: 'phi-4-mini', outcome: 'not_found' });
      await settle();

      expect(service.isPullPending('phi-4-mini')).toBe(true);
      expect(modelRegistry.removeTrackedModel).not.toHaveBeenCalled();
    });

    it('leaves a model that is downloaded alone', () => {
      modelRegistry.getTrackedModel.mockReturnValue({ catalogId: 'phi-4-mini', state: 'pulled' } as TrackedModel);

      expect(service.cancelPull('phi-4-mini')).toEqual({ catalogId: 'phi-4-mini', outcome: 'not_found' });
      expect(modelRegistry.removeTrackedModel).not.toHaveBeenCalled();
    });
  });
});

// The real catalog and registry, sized with the fleet's discrete cards. beta-red's figures are its
// live `GET /api/inference/memory` of 2026-09-29, taken while it served gemma4:e4b: an RTX 3080 with
// 10240 MB, 9728 MB of it for models, 5550 MB in use by the runner. Ollama held that model at
// 3,209 MiB on the card (`/api/ps` size equal to size_vram) against the catalog's 10,813 MB.
describe('ModelPullerService download gate on the fleet', () => {
  const discreteNode = (vramMb: number, ramMb: number): HardwareProfile => ({
    gpu: { available: true, vendor: 'nvidia', model: 'RTX', vramMb, unifiedMemory: false, driverVersion: '1', runtimeAvailable: true },
    npu: { available: false, model: '' },
    ram: { totalMb: ramMb, availableMb: ramMb - 3396 },
    cpu: { arch: 'x86_64', cores: 12, model: 'CPU' },
    effectiveInferenceMemoryMb: vramMb,
    tier: 'medium',
  });

  async function pullerOn(vramMb: number, ramMb: number, modelUsedVramMb: number) {
    const hardwareInspector = mock<HardwareInspectorService>();
    const memoryManager = mock<MemoryManagerService>();
    const hostMetrics = mock<HostMetricsService>();
    const ollamaBackend = mock<OllamaBackend>();
    const logger = mock<LoggerService>();
    hardwareInspector.getProfile.mockResolvedValue(discreteNode(vramMb, ramMb));
    memoryManager.calculateBudget.mockResolvedValue({
      totalVramMb: vramMb,
      totalRamMb: ramMb,
      systemReservedRamMb: 2048,
      dockerOverheadMb: 0,
      appContainerBudgetMb: 0,
      modelBudgetVramMb: vramMb - 512,
      modelBudgetRamMb: ramMb - 2048,
      modelUsedVramMb,
      modelUsedRamMb: 0,
      pinnedVramMb: 0,
      pinnedRamMb: 0,
      usage: { sampledAt: '2026-09-29T00:00:00.000Z', backends: [] },
    });
    hostMetrics.readHostSection.mockResolvedValue(null);
    hostMetrics.getDisplayLoad.mockResolvedValue({
      diskSize: 1000,
      diskUsed: 100,
      percentUsed: 10,
      cpuLoad: 0,
      cpuCores: 12,
      memoryTotal: 32,
      memoryUsed: 4,
      percentUsedMemory: 12,
      hasVmWedge: false,
      runtimeKind: 'container-only',
    });
    ollamaBackend.healthCheck.mockResolvedValue({ running: true, healthy: true, modelsLoaded: [] });
    ollamaBackend.pullModel.mockResolvedValue(undefined);

    const moduleRef = await Test.createTestingModule({
      providers: [
        ModelPullerService,
        { provide: LoggerService, useValue: logger },
        { provide: ModelRegistryService, useValue: new ModelRegistryService(mock<LoggerService>()) },
        { provide: HardwareInspectorService, useValue: hardwareInspector },
        { provide: MemoryManagerService, useValue: memoryManager },
        { provide: HostMetricsService, useValue: hostMetrics },
        { provide: OllamaBackend, useValue: ollamaBackend },
        { provide: VllmBackend, useValue: mock<VllmBackend>() },
        { provide: LemonadeBackend, useValue: mock<LemonadeBackend>() },
        { provide: OmlxBackend, useValue: mock<OmlxBackend>() },
        InferenceBackendRegistry,
      ],
    }).compile();
    return { service: moduleRef.get(ModelPullerService), logger, ollamaBackend };
  }

  // gemma4-e4b warned here until its row carried a measured footprint (4,362 MB, not the 10,813
  // derived from its 9.6 GB download), so it now downloads without one.
  it('lets beta-red download gemma4-e4b, the model it serves, without a warning', async () => {
    const { service } = await pullerOn(10_240, 31_017, 5_550);

    const result = await service.evaluatePull('gemma4-e4b');

    expect(result.canPull).toBe(true);
    expect(result.reason).toBeUndefined();
    expect(result.warning).toBeUndefined();
    expect(result.requiredMemoryMb).toBe(4_362);
  });

  it('lets beta-red download a row that only its derived footprint objects to, with a warning', async () => {
    const { service } = await pullerOn(10_240, 31_017, 5_550);

    // qwen3-14b was the example until its footprint came from its files (9,615 MB, inside 9,728).
    const result = await service.evaluatePull('phi4-reasoning-14b');

    expect(result.canPull).toBe(true);
    expect(result.reason).toBeUndefined();
    expect(result.warning).toMatch(/estimates 11371 MB .* more than the 9728 MB of GPU memory .* at least 6675 MB/);
  });

  it('still refuses beta-red a 22.5 GB row such as gemma4-31b', async () => {
    const { service } = await pullerOn(10_240, 31_017, 5_550);

    const result = await service.evaluatePull('gemma4-31b');

    expect(result.canPull).toBe(false);
    expect(result.reason).toMatch(
      /weights need at least 14781 MB, more than the 9728 MB of GPU memory this node has for models with nothing else loaded, so it could never be loaded onto the GPU here/,
    );
  });

  it('lets an 8 GB card (beta-3-glass) download gemma4-e4b', async () => {
    const { service } = await pullerOn(8_192, 31_017, 0);

    const result = await service.evaluatePull('gemma4-e4b');

    expect(result.canPull).toBe(true);
  });

  it('lets a 24 GB card (beta-1) download gemma4-31b without a warning', async () => {
    const { service } = await pullerOn(24_560, 63_000, 0);

    const result = await service.evaluatePull('gemma4-31b');

    expect(result.canPull).toBe(true);
    expect(result.warning).toBeUndefined();
  });

  // App pre-pull (decideModelPrePull -> startPull with bestEffort) is how a fresh node gets its app
  // model, so a refusal there left Hermes and OpenClaw with nothing to run.
  it('queues the app pre-pull of gemma4-e4b on beta-red with nothing to warn about', async () => {
    const { service, logger, ollamaBackend } = await pullerOn(10_240, 31_017, 0);

    const result = await service.startPull('gemma4-e4b', { bestEffort: true });
    await new Promise((r) => setTimeout(r, 10));

    expect(result.status).toBe('queued');
    expect(ollamaBackend.pullModel).toHaveBeenCalledWith('gemma4:e4b', expect.any(Function), expect.any(AbortSignal));
    expect(logger.warn).not.toHaveBeenCalledWith(expect.stringMatching(/The catalog estimates/));
  });

  it('queues an app pre-pull that only the derived footprint objects to, and logs the warning', async () => {
    const { service, logger, ollamaBackend } = await pullerOn(10_240, 31_017, 0);

    const result = await service.startPull('phi4-reasoning-14b', { bestEffort: true });
    await new Promise((r) => setTimeout(r, 10));

    expect(result.status).toBe('queued');
    expect(ollamaBackend.pullModel).toHaveBeenCalledWith('phi4-reasoning:14b', expect.any(Function), expect.any(AbortSignal));
    expect(logger.warn).toHaveBeenCalledWith(expect.stringMatching(/^\[ModelPuller\] phi4-reasoning-14b: The catalog estimates 11371 MB/));
  });

  // The floor may only ever admit more than the catalog footprint did, never refuse a row the
  // footprint admitted.
  it('never puts a catalog row above its own catalog footprint', () => {
    const registry = new ModelRegistryService(mock<LoggerService>());
    const over = registry.getCatalog().filter((m) => weightsFloorMb(m) > m.runtime.memoryFootprintMb);

    expect(over.map((m) => m.id)).toEqual([]);
  });
});
