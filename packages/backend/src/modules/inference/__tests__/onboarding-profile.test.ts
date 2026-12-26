import { LoggerService } from '@/core/logger/logger.service';
import { Test } from '@nestjs/testing';
import { HttpException, HttpStatus } from '@nestjs/common';
import { beforeEach, describe, expect, it } from 'vitest';
import { mock, type MockProxy } from 'vitest-mock-extended';
import { InferenceController } from '../inference.controller';
import { InferenceRouterService } from '../inference-router.service';
import { HardwareInspectorService } from '../hardware-inspector.service';
import { PoolProxyService } from '@/modules/hub-pool/hub-pool-proxy.service';
import { HubPoolPeerService } from '@/modules/hub-pool/hub-pool-peer.service';
import { MemoryManagerService } from '../memory-manager.service';
import { ModelRegistryService } from '../model-registry.service';
import { ModelPullerService } from '../model-puller.service';
import { CloudFallbackService } from '../cloud-fallback.service';
import { OllamaInstallerService } from '../ollama-installer.service';
import { RocmInstallerService } from '../rocm-installer.service';
import { AppCredentialsService } from '../app-credentials.service';
import type { HardwareProfile, InferenceStatus, TrackedModel } from '@ci-hub/common/types';
import { ConfigurationService } from '@/core/config/configuration.service';
import { InferenceBackendRegistry } from '../backends/backend-registry';
import { ModelResidencyService } from '../model-residency.service';
import { BackendObserverService } from '../supervision/backend-observer.service';
import { OllamaBackend } from '../backends/ollama.backend';
import { VllmBackend } from '../backends/vllm.backend';
import { LemonadeBackend } from '../backends/lemonade.backend';
import { OmlxBackend } from '../backends/omlx.backend';
import { HostMetricsService } from '@/modules/system/host-metrics.service';
import { ApiKeyService } from '@/modules/api-keys/api-key.service';
import { DockerReadFacade } from '@/modules/docker/docker-read.facade';

describe('InferenceController — onboarding-profile', () => {
  let controller: InferenceController;
  let hardwareInspector: MockProxy<HardwareInspectorService>;
  let modelRegistry: MockProxy<ModelRegistryService>;
  let memoryManager: MockProxy<MemoryManagerService>;
  let router: MockProxy<InferenceRouterService>;
  let hostMetrics: MockProxy<HostMetricsService>;
  let ollamaBackend: MockProxy<OllamaBackend>;
  let vllmBackend: MockProxy<VllmBackend>;
  let omlxBackend: MockProxy<OmlxBackend>;
  let lemonadeBackend: MockProxy<LemonadeBackend>;

  const fakeProfile: HardwareProfile = {
    gpu: {
      available: true,
      vendor: 'nvidia',
      model: 'RTX 4090',
      vramMb: 24576,
      unifiedMemory: false,
      driverVersion: '550.0',
      runtimeAvailable: true,
    },
    npu: { available: false, model: '' },
    ram: { totalMb: 32768, availableMb: 24000 },
    cpu: { arch: 'x86_64', cores: 16, model: 'AMD Ryzen 9' },
    effectiveInferenceMemoryMb: 24576,
    tier: 'high',
  };

  const fakeStatus: InferenceStatus = {
    hardwareTier: 'high',
    backends: [
      { type: 'ollama', running: true, healthy: true, url: 'http://localhost:11434', modelsLoaded: 0 },
      { type: 'vllm', running: false, healthy: false, url: 'http://localhost:8000', modelsLoaded: 0 },
    ],
    models: [],
    memoryBudget: {
      totalVramMb: 24576,
      totalRamMb: 32768,
      systemReservedRamMb: 2048,
      dockerOverheadMb: 0,
      appContainerBudgetMb: 0,
      modelBudgetVramMb: 24064,
      modelBudgetRamMb: 30720,
      modelUsedVramMb: 0,
      modelUsedRamMb: 0,
      pinnedVramMb: 0,
      pinnedRamMb: 0,
      usage: { sampledAt: '2026-09-20T00:00:00.000Z', backends: [] },
    },
    cloudProviders: [],
  };

  beforeEach(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [InferenceController],
      providers: [
        { provide: InferenceRouterService, useValue: mock<InferenceRouterService>() },
        { provide: HardwareInspectorService, useValue: mock<HardwareInspectorService>() },
        { provide: MemoryManagerService, useValue: mock<MemoryManagerService>() },
        { provide: ModelRegistryService, useValue: mock<ModelRegistryService>() },
        { provide: ModelPullerService, useValue: mock<ModelPullerService>() },
        { provide: CloudFallbackService, useValue: mock<CloudFallbackService>() },
        { provide: OllamaInstallerService, useValue: mock<OllamaInstallerService>() },
        { provide: RocmInstallerService, useValue: mock<RocmInstallerService>() },
        { provide: AppCredentialsService, useValue: mock<AppCredentialsService>() },
        // AppContainerOriginGuard (on the bootstrap-handout routes) is built with the controller.
        { provide: DockerReadFacade, useValue: mock<DockerReadFacade>() },
        { provide: HostMetricsService, useValue: mock<HostMetricsService>() },
        { provide: ConfigurationService, useValue: mock<ConfigurationService>() },
        { provide: OllamaBackend, useValue: mock<OllamaBackend>() },
        { provide: VllmBackend, useValue: mock<VllmBackend>() },
        { provide: LemonadeBackend, useValue: mock<LemonadeBackend>() },
        { provide: OmlxBackend, useValue: mock<OmlxBackend>() },
        InferenceBackendRegistry,
        // The controller exposes GET inference/models/resident, which reads this service's
        // report. Mocked here: nothing in these suites exercises residency.
        { provide: ModelResidencyService, useValue: mock<ModelResidencyService>() },
        // The controller exposes GET inference/supervision, which reads this service's in-memory
        // report. Mocked here: nothing in these suites exercises observation.
        { provide: BackendObserverService, useValue: mock<BackendObserverService>() },
        { provide: PoolProxyService, useValue: mock<PoolProxyService>() },
        { provide: HubPoolPeerService, useValue: mock<HubPoolPeerService>() },
        { provide: LoggerService, useValue: mock<LoggerService>() },
        // `@UseGuards(InferenceAccessGuard)` on the v1 routes registers the guard as an injectable
        // of this module, and its key leg takes ApiKeyService. Mocked here: nothing in these suites
        // dispatches through a guard.
        { provide: ApiKeyService, useValue: mock<ApiKeyService>() },
      ],
    }).compile();

    controller = moduleRef.get(InferenceController);
    hardwareInspector = moduleRef.get(HardwareInspectorService);
    modelRegistry = moduleRef.get(ModelRegistryService);
    memoryManager = moduleRef.get(MemoryManagerService);
    router = moduleRef.get(InferenceRouterService);
    hostMetrics = moduleRef.get(HostMetricsService);
    ollamaBackend = moduleRef.get(OllamaBackend);
    vllmBackend = moduleRef.get(VllmBackend);
    lemonadeBackend = moduleRef.get(LemonadeBackend);
    omlxBackend = moduleRef.get(OmlxBackend);
    ollamaBackend.healthCheck.mockResolvedValue({ running: true, healthy: true, modelsLoaded: ['phi4-mini'] });
    vllmBackend.healthCheck.mockResolvedValue({ running: false, healthy: false, modelsLoaded: [] });
    omlxBackend.healthCheck.mockResolvedValue({ running: false, healthy: false, modelsLoaded: [] });
    lemonadeBackend.healthCheck.mockResolvedValue({ running: false, healthy: false, modelsLoaded: [] });
    modelRegistry.getCatalog.mockReturnValue([{ id: 'phi-4-mini', backendModelId: 'phi4-mini', backend: 'ollama' }] as any);
    modelRegistry.getModelsForHardware.mockImplementation((tier) => modelRegistry.getModelsForTier(tier));
    modelRegistry.getTrackedModel.mockReturnValue(undefined);
    hostMetrics.readHostSection.mockResolvedValue(null);
    hostMetrics.getDisplayLoad.mockResolvedValue({
      diskSize: 0,
      diskUsed: 0,
      percentUsed: 0,
      cpuLoad: 0,
      cpuCores: 0,
      memoryTotal: 0,
      memoryUsed: 0,
      percentUsedMemory: 0,
      hasVmWedge: false,
      runtimeKind: 'container-only',
    });
  });

  it('should be defined', () => {
    expect(controller).toBeDefined();
  });

  it('should return aggregated onboarding profile', async () => {
    hardwareInspector.getProfile.mockResolvedValue(fakeProfile);
    modelRegistry.getRecommendedModelsForHardware.mockReturnValue([]);
    modelRegistry.getModelsForTier.mockReturnValue([]);
    memoryManager.calculateBudget.mockResolvedValue(fakeStatus.memoryBudget);
    router.getStatus.mockResolvedValue(fakeStatus);

    const result = await controller.getOnboardingProfile({ backend: 'ollama' });

    expect(result.hardware).toEqual(fakeProfile);
    expect(result.tier).toBe('high');
    expect(result.backends.recommended).toBe('vllm');
    expect(result.backends.available).toHaveLength(2);
    expect(result.resourceEstimate.availableMemoryMb).toBeGreaterThanOrEqual(0);
    expect(result.installedCatalogIds).toEqual(['phi-4-mini']);
  });

  it('does not recommend vLLM when Docker lists the runtime but the NVIDIA driver does not answer', async () => {
    hardwareInspector.getProfile.mockResolvedValue({
      ...fakeProfile,
      gpu: { ...fakeProfile.gpu, vendor: 'nvidia', runtimeAvailable: true, hostNvidiaAvailable: false, driverVersion: '' },
    });
    modelRegistry.getRecommendedModelsForHardware.mockReturnValue([]);
    modelRegistry.getModelsForTier.mockReturnValue([]);
    memoryManager.calculateBudget.mockResolvedValue(fakeStatus.memoryBudget);
    router.getStatus.mockResolvedValue(fakeStatus);

    const result = await controller.getOnboardingProfile({ backend: 'ollama' });

    expect(result.backends.recommended).toBe('ollama');
  });

  // Settings > AI seeds its ticked models from this list. A model removed with `ollama rm` stayed
  // ticked while the registry remembered pulling it, and a Save then downloaded it again.
  it('leaves out a model the registry still lists as pulled once Ollama no longer has it', async () => {
    hardwareInspector.getProfile.mockResolvedValue(fakeProfile);
    modelRegistry.getRecommendedModelsForHardware.mockReturnValue([]);
    modelRegistry.getModelsForTier.mockReturnValue([]);
    memoryManager.calculateBudget.mockResolvedValue(fakeStatus.memoryBudget);
    router.getStatus.mockResolvedValue(fakeStatus);
    ollamaBackend.healthCheck.mockResolvedValue({ running: true, healthy: true, modelsLoaded: [] });
    modelRegistry.getTrackedModel.mockReturnValue({
      catalogId: 'phi-4-mini',
      backend: 'ollama',
      backendModelId: 'phi4-mini',
      state: 'pulled',
    } as TrackedModel);

    const result = await controller.getOnboardingProfile({ backend: 'ollama' });

    expect(result.installedCatalogIds).toEqual([]);
  });

  it('says how many models each engine has, so setup can start on one that already has some', async () => {
    hardwareInspector.getProfile.mockResolvedValue(fakeProfile);
    modelRegistry.getRecommendedModelsForHardware.mockReturnValue([]);
    modelRegistry.getModelsForTier.mockReturnValue([]);
    memoryManager.calculateBudget.mockResolvedValue(fakeStatus.memoryBudget);
    router.getStatus.mockResolvedValue({
      ...fakeStatus,
      backends: [
        { type: 'ollama', running: true, healthy: true, url: 'http://localhost:11434', modelsLoaded: 4 },
        { type: 'vllm', running: false, healthy: false, url: 'http://localhost:8000', modelsLoaded: 0 },
      ],
    });

    const result = await controller.getOnboardingProfile({ backend: 'ollama' });

    expect(result.backends.available).toEqual([
      { type: 'ollama', running: true, healthy: true, modelsLoaded: 4 },
      { type: 'vllm', running: false, healthy: false, modelsLoaded: 0 },
    ]);
  });

  it('maps vLLM served models and Ollama embeddings when backend=vllm', async () => {
    hardwareInspector.getProfile.mockResolvedValue(fakeProfile);
    modelRegistry.getRecommendedModelsForHardware.mockReturnValue([]);
    modelRegistry.getModelsForTier.mockReturnValue([]);
    memoryManager.calculateBudget.mockResolvedValue(fakeStatus.memoryBudget);
    router.getStatus.mockResolvedValue(fakeStatus);
    ollamaBackend.healthCheck.mockResolvedValue({ running: true, healthy: true, modelsLoaded: ['nomic-embed-text:latest'] });
    vllmBackend.healthCheck.mockResolvedValue({ running: true, healthy: true, modelsLoaded: ['Qwen/Qwen2.5-7B-Instruct'] });
    modelRegistry.getCatalog.mockReturnValue([
      { id: 'phi-4-mini', backendModelId: 'phi4-mini', backend: 'ollama', modality: 'llm' },
      { id: 'nomic-embed-text', backendModelId: 'nomic-embed-text', backend: 'ollama', modality: 'embedding' },
      { id: 'qwen-vllm', backendModelId: 'Qwen/Qwen2.5-7B-Instruct', backend: 'vllm', modality: 'llm' },
    ] as any);

    const result = await controller.getOnboardingProfile({ backend: 'vllm' });

    expect(result.installedCatalogIds).toEqual(expect.arrayContaining(['qwen-vllm', 'nomic-embed-text']));
  });

  // oMLX does not list the catalog's `mlx-community/<name>` (oMLX 0.7.3.dev1, measured on /v1/models): a model
  // directory is listed by its own name, the Hugging Face cache by `<org>--<name>`.
  it.each([
    ['a model directory', 'Qwen3-8B-4bit'],
    ['the Hugging Face cache', 'mlx-community--Qwen3-8B-4bit'],
  ])('maps oMLX served models when backend=omlx, listed from %s', async (_layout, listed) => {
    hardwareInspector.getProfile.mockResolvedValue(fakeProfile);
    modelRegistry.getRecommendedModelsForHardware.mockReturnValue([]);
    modelRegistry.getModelsForTier.mockReturnValue([]);
    memoryManager.calculateBudget.mockResolvedValue(fakeStatus.memoryBudget);
    router.getStatus.mockResolvedValue(fakeStatus);
    ollamaBackend.healthCheck.mockResolvedValue({ running: true, healthy: true, modelsLoaded: ['nomic-embed-text:latest'] });
    omlxBackend.healthCheck.mockResolvedValue({ running: true, healthy: true, modelsLoaded: [listed] });
    modelRegistry.getCatalog.mockReturnValue([
      { id: 'phi-4-mini', backendModelId: 'phi4-mini', backend: 'ollama', modality: 'llm' },
      { id: 'nomic-embed-text', backendModelId: 'nomic-embed-text', backend: 'ollama', modality: 'embedding' },
      { id: 'qwen3-8b-mlx', backendModelId: 'mlx-community/Qwen3-8B-4bit', backend: 'omlx', modality: 'llm' },
      { id: 'qwen3-8b-8bit-mlx', backendModelId: 'mlx-community/Qwen3-8B-8bit', backend: 'omlx', modality: 'llm' },
    ] as any);

    const result = await controller.getOnboardingProfile({ backend: 'omlx' });

    expect(result.installedCatalogIds).toEqual(expect.arrayContaining(['qwen3-8b-mlx']));
    expect(result.installedCatalogIds).not.toContain('qwen3-8b-8bit-mlx');
  });

  it('maps Lemonade models served through its Hub-managed API when backend=lemonade', async () => {
    hardwareInspector.getProfile.mockResolvedValue(fakeProfile);
    modelRegistry.getRecommendedModelsForHardware.mockReturnValue([]);
    modelRegistry.getModelsForTier.mockReturnValue([]);
    memoryManager.calculateBudget.mockResolvedValue(fakeStatus.memoryBudget);
    router.getStatus.mockResolvedValue(fakeStatus);
    lemonadeBackend.healthCheck.mockResolvedValue({ running: true, healthy: true, modelsLoaded: ['Qwen3-8B-GGUF'] });
    modelRegistry.getCatalog.mockReturnValue([
      { id: 'nomic-embed-text', backendModelId: 'nomic-embed-text', backend: 'ollama', modality: 'embedding' },
      { id: 'qwen3-8b-lemonade', backendModelId: 'Qwen3-8B-GGUF', backend: 'lemonade', modality: 'llm' },
    ] as any);

    const result = await controller.getOnboardingProfile({ backend: 'lemonade' });

    expect(result.installedCatalogIds).toEqual(['qwen3-8b-lemonade']);
  });

  it('should recommend ollama (not vllm) for AMD GPU with runtime — vLLM has no maintained ROCm image', async () => {
    const amdProfile = { ...fakeProfile, gpu: { ...fakeProfile.gpu, vendor: 'amd' as const } };
    hardwareInspector.getProfile.mockResolvedValue(amdProfile);
    modelRegistry.getRecommendedModelsForHardware.mockReturnValue([]);
    modelRegistry.getModelsForTier.mockReturnValue([]);
    memoryManager.calculateBudget.mockResolvedValue(fakeStatus.memoryBudget);
    router.getStatus.mockResolvedValue(fakeStatus);

    const result = await controller.getOnboardingProfile();
    expect(result.backends.recommended).toBe('ollama');
  });

  it('should recommend ollama for AMD GPU without runtime (Vulkan fallback, no ROCm passthrough)', async () => {
    const amdProfile = { ...fakeProfile, gpu: { ...fakeProfile.gpu, vendor: 'amd' as const, runtimeAvailable: false } };
    hardwareInspector.getProfile.mockResolvedValue(amdProfile);
    modelRegistry.getRecommendedModelsForHardware.mockReturnValue([]);
    modelRegistry.getModelsForTier.mockReturnValue([]);
    memoryManager.calculateBudget.mockResolvedValue(fakeStatus.memoryBudget);
    router.getStatus.mockResolvedValue(fakeStatus);

    const result = await controller.getOnboardingProfile();
    expect(result.backends.recommended).toBe('ollama');
  });

  it('should recommend oMLX for Apple Silicon', async () => {
    const appleProfile = { ...fakeProfile, gpu: { ...fakeProfile.gpu, vendor: 'apple' as const, unifiedMemory: true, runtimeAvailable: false } };
    hardwareInspector.getProfile.mockResolvedValue(appleProfile);
    modelRegistry.getRecommendedModelsForHardware.mockReturnValue([]);
    modelRegistry.getModelsForTier.mockReturnValue([]);
    memoryManager.calculateBudget.mockResolvedValue(fakeStatus.memoryBudget);
    router.getStatus.mockResolvedValue(fakeStatus);

    const result = await controller.getOnboardingProfile();
    expect(result.backends.recommended).toBe('omlx');
  });

  it('should recommend ollama for nvidia without runtime', async () => {
    const noRuntimeProfile = { ...fakeProfile, gpu: { ...fakeProfile.gpu, runtimeAvailable: false } };
    hardwareInspector.getProfile.mockResolvedValue(noRuntimeProfile);
    modelRegistry.getRecommendedModelsForHardware.mockReturnValue([]);
    modelRegistry.getModelsForTier.mockReturnValue([]);
    memoryManager.calculateBudget.mockResolvedValue(fakeStatus.memoryBudget);
    router.getStatus.mockResolvedValue(fakeStatus);

    const result = await controller.getOnboardingProfile();
    expect(result.backends.recommended).toBe('ollama');
  });

  // vLLM serves only from the card, and has no model for one this small.
  it('should recommend ollama beside an NVIDIA card too small for models, although Docker can use it', async () => {
    hardwareInspector.getProfile.mockResolvedValue({ ...fakeProfile, gpu: { ...fakeProfile.gpu, vramMb: 2048 }, tier: 'cpu-only' });
    modelRegistry.getRecommendedModelsForHardware.mockReturnValue([]);
    modelRegistry.getModelsForTier.mockReturnValue([]);
    memoryManager.calculateBudget.mockResolvedValue({ ...fakeStatus.memoryBudget, modelBudgetVramMb: 1536 });
    router.getStatus.mockResolvedValue(fakeStatus);

    const result = await controller.getOnboardingProfile();

    expect(result.backends.recommended).toBe('ollama');
    // What setup shows as free for models: the memory, not the card.
    expect(result.resourceEstimate.availableMemoryMb).toBe(30720);
  });

  it('should keep a GPU tier for Ollama onboarding when host GPU VRAM is available but container runtime is not', async () => {
    const noRuntimeProfile: HardwareProfile = {
      ...fakeProfile,
      gpu: { ...fakeProfile.gpu, runtimeAvailable: false },
      tier: 'cpu-only',
    };

    hardwareInspector.getProfile.mockResolvedValue(noRuntimeProfile);
    hardwareInspector.computeTier.mockReturnValue('high');
    modelRegistry.getRecommendedModelsForHardware.mockReturnValue([]);
    modelRegistry.getModelsForTier.mockReturnValue([]);
    memoryManager.calculateBudget.mockResolvedValue(fakeStatus.memoryBudget);
    router.getStatus.mockResolvedValue(fakeStatus);

    const result = await controller.getOnboardingProfile();

    expect(result.backends.recommended).toBe('ollama');
    expect(result.tier).toBe('high');
    expect(hardwareInspector.computeTier).toHaveBeenCalledWith(
      expect.objectContaining({ runtimeAvailable: true, vramMb: 24576 }),
      noRuntimeProfile.ram,
    );
    expect(modelRegistry.getRecommendedModelsForHardware).toHaveBeenCalledWith('high', noRuntimeProfile);
    expect(modelRegistry.getModelsForTier).toHaveBeenCalledWith('high');
    expect(result.resourceEstimate.availableMemoryMb).toBe(fakeStatus.memoryBudget.modelBudgetVramMb - fakeStatus.memoryBudget.modelUsedVramMb);
  });

  it('should use display disk metrics when legacy host probe has no disk total', async () => {
    hardwareInspector.getProfile.mockResolvedValue(fakeProfile);
    modelRegistry.getRecommendedModelsForHardware.mockReturnValue([]);
    modelRegistry.getModelsForTier.mockReturnValue([]);
    memoryManager.calculateBudget.mockResolvedValue(fakeStatus.memoryBudget);
    router.getStatus.mockResolvedValue(fakeStatus);
    hostMetrics.readHostSection.mockResolvedValue({
      totalRamMb: 98304,
      availableRamMb: 83558,
      cpuCores: 24,
      diskTotalGb: 0,
      diskUsedGb: 0,
      diskMount: '/',
    });
    hostMetrics.getDisplayLoad.mockResolvedValue({
      diskSize: 100,
      diskUsed: 40,
      percentUsed: 40,
      cpuLoad: 0,
      cpuCores: 24,
      memoryTotal: 96,
      memoryUsed: 14,
      percentUsedMemory: 15,
      hasVmWedge: true,
      runtimeKind: 'docker-desktop-vm',
    });

    const result = await controller.getOnboardingProfile();

    expect(hostMetrics.getDisplayLoad).toHaveBeenCalledWith(0, 0);
    expect(result.resourceEstimate.diskTotalMb).toBe(102400);
    expect(result.resourceEstimate.availableDiskMb).toBe(61440);
  });

  it('should calculate resource estimates from recommended models', async () => {
    const fakeModels = [
      { id: 'm1', runtime: { memoryFootprintMb: 4096 }, requirements: { diskMb: 3000 } },
      { id: 'm2', runtime: { memoryFootprintMb: 2048 }, requirements: { diskMb: 1500 } },
    ] as any;

    hardwareInspector.getProfile.mockResolvedValue(fakeProfile);
    modelRegistry.getRecommendedModelsForHardware.mockReturnValue(fakeModels);
    modelRegistry.getModelsForTier.mockReturnValue(fakeModels);
    memoryManager.calculateBudget.mockResolvedValue(fakeStatus.memoryBudget);
    router.getStatus.mockResolvedValue(fakeStatus);

    const result = await controller.getOnboardingProfile();
    expect(result.resourceEstimate.totalMemoryMb).toBe(6144);
    expect(result.resourceEstimate.totalDiskMb).toBe(4500);
  });

  it('should use RAM budget for unified memory systems', async () => {
    const unifiedProfile: HardwareProfile = {
      ...fakeProfile,
      gpu: { ...fakeProfile.gpu, unifiedMemory: true },
    };
    hardwareInspector.getProfile.mockResolvedValue(unifiedProfile);
    modelRegistry.getRecommendedModelsForHardware.mockReturnValue([]);
    modelRegistry.getModelsForTier.mockReturnValue([]);
    memoryManager.calculateBudget.mockResolvedValue(fakeStatus.memoryBudget);
    router.getStatus.mockResolvedValue(fakeStatus);

    const result = await controller.getOnboardingProfile();
    expect(result.resourceEstimate.availableMemoryMb).toBe(fakeStatus.memoryBudget.modelBudgetRamMb - fakeStatus.memoryBudget.modelUsedRamMb);

    // By the engine being set up: Lemonade uses the graphics in a Ryzen processor, and Ollama doesn't.
    lemonadeBackend.healthCheck.mockResolvedValue({ running: true, healthy: true, modelsLoaded: [] });
    await controller.getOnboardingProfile({ backend: 'lemonade' } as never);
    expect(memoryManager.calculateBudget).toHaveBeenLastCalledWith(unifiedProfile, 'lemonade');
  });

  it('should propagate rescan HttpException from hardware inspector', async () => {
    const err = new HttpException('rescan unavailable', HttpStatus.SERVICE_UNAVAILABLE);
    hardwareInspector.rescan.mockRejectedValue(err);

    await expect(controller.rescanHardware()).rejects.toBe(err);
    expect(hardwareInspector.rescan).toHaveBeenCalledOnce();
  });

  // The Lemonade card used to print one Linux recipe for every failure. The status now says what
  // failed and what the host runs, so the card can show the fix for this host.
  describe('lemonade/status', () => {
    const probe = (platform: 'linux' | 'darwin', firewall?: { kind: 'ufw' | 'none'; active: boolean }) =>
      ({ schemaVersion: 1, platform, cpuArch: 'x64', source: 'host', probedAt: '2026-09-29T00:00:00.000Z', host: {}, firewall }) as never;

    it('reports a key Lemonade refused as an auth failure, with no rebind or firewall step', async () => {
      lemonadeBackend.getBaseUrl.mockReturnValue('http://host.docker.internal:13305');
      lemonadeBackend.getApiKey.mockReturnValue('stale-key');
      lemonadeBackend.healthCheck.mockResolvedValue({
        running: false,
        healthy: false,
        modelsLoaded: [],
        error: 'Request failed with status code 401',
      });
      hostMetrics.readHostProbe.mockResolvedValue(probe('linux', { kind: 'ufw', active: true }));

      const status = await controller.getLemonadeStatus();

      expect(status).toMatchObject({ ready: false, failureMode: 'auth', hostPlatform: 'linux', apiKeyConfigured: true, firewallCommands: [] });
      expect(status.hint).toContain("refused the Hub's API key");
    });

    it('names the host platform and gives no firewall commands where the host firewall is off', async () => {
      lemonadeBackend.getBaseUrl.mockReturnValue('http://127.0.0.1:13305');
      lemonadeBackend.getApiKey.mockReturnValue(undefined);
      lemonadeBackend.healthCheck.mockResolvedValue({
        running: false,
        healthy: false,
        modelsLoaded: [],
        error: 'connect ECONNREFUSED 127.0.0.1:13305',
      });
      hostMetrics.readHostProbe.mockResolvedValue(probe('darwin', { kind: 'none', active: false }));

      const status = await controller.getLemonadeStatus();

      expect(status).toMatchObject({ ready: false, hostPlatform: 'darwin', apiKeyConfigured: false, firewallCommands: [] });
    });

    it('says only what is needed once Lemonade answers', async () => {
      lemonadeBackend.getBaseUrl.mockReturnValue('http://host.docker.internal:13305');
      lemonadeBackend.healthCheck.mockResolvedValue({ running: true, healthy: true, modelsLoaded: ['Gemma-4-E4B-it-GGUF'] });

      const status = await controller.getLemonadeStatus();

      expect(status).toMatchObject({ ready: true, displayEndpoint: 'http://host.docker.internal:13305/v1', loadedModels: ['Gemma-4-E4B-it-GGUF'] });
      expect(hostMetrics.readHostProbe).not.toHaveBeenCalled();
    });

    it('lists a resident chat model ahead of the embedder', async () => {
      lemonadeBackend.getBaseUrl.mockReturnValue('http://host.docker.internal:13305');
      lemonadeBackend.healthCheck.mockResolvedValue({
        running: true,
        healthy: true,
        modelsLoaded: ['nomic-embed-text-v1.5-GGUF', 'Qwen3-Coder-30B'],
      });
      lemonadeBackend.listResident.mockResolvedValue({
        backend: 'lemonade',
        source: 'measured',
        models: [
          { id: 'nomic-embed-text-v1.5-GGUF', engineGpuBytes: null, totalBytes: null, expiresAt: null, contextLength: 8192, quantization: null },
          { id: 'Qwen3-Coder-30B', engineGpuBytes: null, totalBytes: null, expiresAt: null, contextLength: 262144, quantization: null },
        ],
      });

      const status = await controller.getLemonadeStatus();

      expect(status.residentModels?.[0]).toBe('Qwen3-Coder-30B');
    });
  });
});
