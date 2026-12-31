import { Test, type TestingModule } from '@nestjs/testing';
import { mock, type MockProxy } from 'vitest-mock-extended';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { BadRequestException, NotFoundException } from '@nestjs/common';
import { AppFilesManager } from '@/modules/apps/app-files-manager';
import { AppsRepository } from '@/modules/apps/apps.repository';
import { AppCredentialsService } from '../app-credentials.service';
import { HardwareInspectorService } from '../hardware-inspector.service';
import { ModelRegistryService } from '../model-registry.service';
import { ModelPullerService } from '../model-puller.service';
import { CloudFallbackService } from '../cloud-fallback.service';
import { InferenceBackendRegistry } from '../backends/backend-registry';
import { OllamaBackend } from '../backends/ollama.backend';
import { VllmBackend } from '../backends/vllm.backend';
import { OmlxBackend } from '../backends/omlx.backend';
import { LemonadeBackend } from '../backends/lemonade.backend';
import { InferenceEndpointService } from '../inference-endpoint.service';
import { KeptChatModelsService } from '../kept-chat-models.service';
import { HubPoolPeerService } from '@/modules/hub-pool/hub-pool-peer.service';
import { LoggerService } from '@/core/logger/logger.service';
import { ConfigurationService } from '@/core/config/configuration.service';
import type { CloudProviderConfig, CuratedModel, HardwareProfile, InferenceBackendType, TrackedModel } from '@ci-hub/common/types';
import type { HubPoolPeer } from '@/core/database/drizzle/types';
import { cloudProviderManagedKeys } from '../cloud-provider-env';
import { differingHandoutKeys, HANDOUT_RECORDS_PATH, type RecordedHandout } from '../app-handout-record';
import fs from 'node:fs';

const OLLAMA_BASE_URL = 'http://ci-hub-ollama:11434';
/** This Hub's proxy, which apps are handed in place of an engine's own address. */
const PROXY_URL = 'http://ci-hub:3000/api/inference/pool';
const POOL_DIRECTIONS_ON = { outbound: { enabled: true, disabledBy: null }, inbound: { enabled: true, disabledBy: null } };

/** A connected peer row as the health poll leaves it: its last capability snapshot cached on the row. */
const makePeer = (
  name: string,
  modelsLoaded: string[],
  overrides: Partial<HubPoolPeer> = {},
  capabilities: Record<string, unknown> = {},
): HubPoolPeer =>
  ({
    id: `peer-${name}`,
    nodeFqdn: `${name}.tailnet.ts.net`,
    displayName: name,
    direction: 'outbound',
    status: 'connected',
    enabled: true,
    consecutiveFailures: 0,
    lastSeenAt: new Date().toISOString(),
    lastCapabilities: { hardwareTier: 'high', backends: [{ type: 'ollama', healthy: true, modelsLoaded }], ...capabilities },
    ...overrides,
  }) as unknown as HubPoolPeer;

const makeLlm = (id: string, backendModelId: string, minVramMb = 0, minRamMb = 0, backend: CuratedModel['backend'] = 'ollama'): CuratedModel =>
  ({
    id,
    backend,
    backendModelId,
    modality: 'llm',
    purpose: 'general',
    displayName: id,
    description: '',
    requirements: {
      minVramMb,
      recommendedVramMb: minVramMb,
      minRamMb,
      diskMb: 0,
      gpuVendors: ['nvidia', 'cpu'],
      npuRequired: false,
      minTier: 'high',
    },
    runtime: {
      contextWindow: 131072,
      maxTokens: 8192,
      reasoning: false,
      input: ['text'],
      quantization: 'q4_K_M',
      pinnedByDefault: false,
      memoryFootprintMb: 0,
    },
    // Both apps this service serves call tools, so a row without the flag is one the handout must
    // refuse. Every real catalog LLM row sets it explicitly; the fixture does the same.
    metadata: { capabilities: { tools: true } },
    tiers: { high: 'recommended', medium: 'available', low: 'available', cpuOnly: 'available' },
  }) as unknown as CuratedModel;

/** A catalog LLM row with the capability flags and window that decide whether an app may be handed it. */
const makeCapableLlm = (
  id: string,
  backendModelId: string,
  options: { tools: boolean; contextWindow: number; intelligenceIndex?: number; diskMb?: number },
): CuratedModel => {
  const base = makeLlm(id, backendModelId);
  return {
    ...base,
    requirements: { ...base.requirements, diskMb: options.diskMb ?? base.requirements.diskMb },
    runtime: { ...base.runtime, contextWindow: options.contextWindow },
    metadata: { intelligenceIndex: options.intelligenceIndex, capabilities: { tools: options.tools } },
  } as CuratedModel;
};

const makeEmbedding = (id: string, backendModelId: string): CuratedModel =>
  ({
    id,
    backend: 'ollama',
    backendModelId,
    modality: 'embedding',
    purpose: 'general',
    displayName: id,
    description: '',
    requirements: {
      minVramMb: 0,
      recommendedVramMb: 0,
      minRamMb: 2048,
      diskMb: 0,
      gpuVendors: ['nvidia', 'cpu'],
      npuRequired: false,
      minTier: 'cpu-only',
    },
    runtime: {
      contextWindow: 8192,
      maxTokens: 0,
      reasoning: false,
      input: ['text'],
      quantization: 'q4_K_M',
      pinnedByDefault: false,
      memoryFootprintMb: 0,
    },
    tiers: { high: 'available', medium: 'available', low: 'available', cpuOnly: 'available' },
  }) as unknown as CuratedModel;

const baseProfile: HardwareProfile = {
  gpu: { available: true, vendor: 'nvidia', model: 'RTX 4090', vramMb: 24576, unifiedMemory: false, driverVersion: '550.0', runtimeAvailable: true },
  npu: { available: false, model: '' },
  ram: { totalMb: 65536, availableMb: 60000 },
  cpu: { arch: 'x86_64', cores: 16, model: 'Test CPU' },
  effectiveInferenceMemoryMb: 24576,
  tier: 'high',
};

/**
 * A discrete card whose model budget is `budgetMb`: the handout is sized against what a load may use,
 * the card less its 512 MB display reserve (`modelMemoryCeilingMb`), not the card itself.
 */
const cardOf = (budgetMb: number): HardwareProfile => ({
  ...baseProfile,
  gpu: { ...baseProfile.gpu, vramMb: budgetMb + 512 },
  effectiveInferenceMemoryMb: budgetMb + 512,
});

const openAiKey = (apiKey: string): CloudProviderConfig => ({ provider: 'openai', apiKey, enabled: true, defaultModel: 'gpt-4o' });

describe('AppCredentialsService', () => {
  let service: AppCredentialsService;
  let logger: MockProxy<LoggerService>;
  let hardwareInspector: MockProxy<HardwareInspectorService>;
  let modelRegistry: MockProxy<ModelRegistryService>;
  let modelPuller: MockProxy<ModelPullerService>;
  let cloudFallback: MockProxy<CloudFallbackService>;
  let ollamaBackend: MockProxy<OllamaBackend>;
  let vllmBackend: MockProxy<VllmBackend>;
  let lemonadeBackend: MockProxy<LemonadeBackend>;
  let omlxBackend: MockProxy<OmlxBackend>;
  let configurationService: MockProxy<ConfigurationService>;
  let hubPoolPeerService: MockProxy<HubPoolPeerService>;
  let kept: KeptChatModelsService;
  let appsRepository: MockProxy<AppsRepository>;
  let appFilesManager: MockProxy<AppFilesManager>;
  /** Installed apps, and the cloud providers each listing asks for (null: its listing cannot be read). */
  let listings: Map<string, string[] | null>;
  let testingModule: TestingModule;

  beforeEach(async () => {
    logger = mock<LoggerService>();
    hardwareInspector = mock<HardwareInspectorService>();
    modelRegistry = mock<ModelRegistryService>();
    modelPuller = mock<ModelPullerService>();
    cloudFallback = mock<CloudFallbackService>();
    ollamaBackend = mock<OllamaBackend>();
    vllmBackend = mock<VllmBackend>();
    lemonadeBackend = mock<LemonadeBackend>();
    omlxBackend = mock<OmlxBackend>();
    configurationService = mock<ConfigurationService>();
    hubPoolPeerService = mock<HubPoolPeerService>();
    kept = new KeptChatModelsService(configurationService);
    appsRepository = mock<AppsRepository>();
    appFilesManager = mock<AppFilesManager>();
    // No connected peers by default — every existing case asserts the direct-backend shape, so the
    // pool override must be a no-op unless a test opts in explicitly. The always-on routing switch
    // is pinned OFF for the same reason; its own cases below turn it on.
    hubPoolPeerService.hasConnectedPeers.mockResolvedValue(false);
    configurationService.getHubPoolPreferences.mockReturnValue({ poolRouteAppsAlways: false } as never);

    configurationService.getInferencePreferences.mockReturnValue({
      preferredBackend: null,
      preferredModel: null,
      preferredEmbeddingModel: null,
      preferredVisionModel: null,
      maxNumCtx: null,
    } as never);
    modelPuller.evaluatePull.mockResolvedValue({
      catalogId: 'hermes4-70b',
      alreadyInstalled: false,
      canPull: true,
      requiredDiskMb: 0,
      requiredMemoryMb: 0,
      availableDiskMb: 100000,
      availableMemoryMb: 100000,
    });
    ollamaBackend.getBaseUrl.mockReturnValue(OLLAMA_BASE_URL);
    ollamaBackend.healthCheck.mockResolvedValue({ running: true, healthy: true, modelsLoaded: [] });
    hardwareInspector.getProfile.mockResolvedValue(baseProfile);
    modelRegistry.getRecommendedModelsForHardware.mockReturnValue([
      makeLlm('hermes4-70b', 'hermes4:70b', 42000, 126000),
      makeLlm('hermes4-8b', 'hermes4:8b', 4800, 14400),
    ]);
    modelRegistry.getRecommendedEmbeddingModel.mockReturnValue(null);
    modelRegistry.getTrackedModel.mockReturnValue(undefined);
    modelRegistry.getCuratedModel.mockImplementation((id) => {
      if (id === 'hermes4-70b') return makeLlm('hermes4-70b', 'hermes4:70b');
      if (id === 'nomic-embed-text') return makeEmbedding('nomic-embed-text', 'nomic-embed-text');
      return undefined;
    });
    modelPuller.startPull.mockResolvedValue({ catalogId: 'hermes4-70b', status: 'queued' });
    modelPuller.waitForPullCompletion.mockResolvedValue(undefined);
    cloudFallback.getEnabledProviders.mockReturnValue([]);
    // The official-store copies are installed, and their listings ask for the OpenAI key.
    listings = new Map([
      ['openclaw:ci-marketplace', ['openai']],
      ['hermes-agent:ci-marketplace', ['openai']],
    ]);
    appsRepository.getAppByUrn.mockImplementation(async (urn) => (listings.has(urn) ? ({ appName: urn } as never) : undefined));
    appFilesManager.getInstalledAppInfo.mockImplementation(async (urn) => {
      const asked = listings.get(urn);
      return asked ? ({ urn, hub_integration: { cloud_ai_keys: asked } } as never) : null;
    });

    testingModule = await Test.createTestingModule({
      providers: [
        AppCredentialsService,
        { provide: LoggerService, useValue: logger },
        { provide: HardwareInspectorService, useValue: hardwareInspector },
        { provide: ModelRegistryService, useValue: modelRegistry },
        { provide: ModelPullerService, useValue: modelPuller },
        { provide: CloudFallbackService, useValue: cloudFallback },
        { provide: OllamaBackend, useValue: ollamaBackend },
        { provide: VllmBackend, useValue: vllmBackend },
        { provide: LemonadeBackend, useValue: lemonadeBackend },
        { provide: OmlxBackend, useValue: omlxBackend },
        InferenceBackendRegistry,
        { provide: ConfigurationService, useValue: configurationService },
        { provide: HubPoolPeerService, useValue: hubPoolPeerService },
        // The real endpoint helper, not a mock: it is the shared code this service and
        // InferenceEnvResolver both delegate to, so stubbing it would stop these tests from
        // covering the backend/pool decisions at all.
        InferenceEndpointService,
        { provide: KeptChatModelsService, useFactory: () => kept },
        { provide: AppsRepository, useValue: appsRepository },
        { provide: AppFilesManager, useValue: appFilesManager },
      ],
    }).compile();

    service = testingModule.get<AppCredentialsService>(AppCredentialsService);
  });

  afterEach(async () => {
    // Drain handout-record writes so one test's file cannot land after the next test resets the volume.
    await service.onApplicationShutdown();
  });

  /*
   * Until someone chooses a model, an agent runs on the model the setup wizard marks Default: of the
   * models the engine has, the highest on the wizard's recommended list, else the first in catalog
   * order. A Hub restored after pairing skips the wizard. Before #2113 the Default was the first in
   * catalog order, which handed OpenClaw Qwen 3.5 0.8B over the recommended Qwen 3.5 4B.
   */
  describe('with no model chosen', () => {
    const minimax = makeCapableLlm('minimax-m2-community-230b', 'gabegoodhart/minimax-m2:230b', {
      tools: true,
      contextWindow: 196608,
      intelligenceIndex: 18.6,
    });
    const qwen = makeCapableLlm('qwen3-6-35b', 'qwen3.6:35b', { tools: true, contextWindow: 262144, intelligenceIndex: 18.2 });
    const gemmaE2b = makeCapableLlm('gemma4-e2b', 'gemma4:e2b', { tools: true, contextWindow: 131072 });
    const gemmaE4b = makeCapableLlm('gemma4-e4b', 'gemma4:e4b', { tools: true, contextWindow: 131072 });

    beforeEach(() => {
      modelRegistry.getRecommendedModelsForHardware.mockReturnValue([minimax, qwen]);
      // Catalog order, which is the order the wizard falls back to among what the engine has.
      modelRegistry.getModelsForHardware.mockReturnValue([gemmaE2b, gemmaE4b, qwen, minimax]);
      modelRegistry.getCuratedModel.mockImplementation((id) => [minimax, qwen, gemmaE2b, gemmaE4b].find((model) => model.id === id));
      service.invalidateCache();
    });

    it("hands an agent the installed model highest on the wizard's list, not the first in catalog order", async () => {
      ollamaBackend.healthCheck.mockResolvedValue({ running: true, healthy: true, modelsLoaded: ['qwen3.6:35b', 'gemma4:e4b'] });

      const config = await service.getCredentials('openclaw');

      expect(config.env.DEFAULT_MODEL).toBe('qwen3.6:35b');
      expect(config.prePull.find((d) => d.kind === 'chat')).toMatchObject({ catalogId: 'qwen3-6-35b', pull: false });
      expect(logger.info).toHaveBeenCalledWith(
        "[AppCredentials] openclaw: no chat model chosen yet; handing out the setup wizard's default qwen3.6:35b",
      );
    });

    it('hands out MiniMax M2 on 128 GB once the engine has it, ahead of a Gemma 4 E4B the list leaves out', async () => {
      ollamaBackend.healthCheck.mockResolvedValue({ running: true, healthy: true, modelsLoaded: ['gabegoodhart/minimax-m2:230b', 'gemma4:e4b'] });

      const config = await service.getCredentials('openclaw');

      expect(config.env.DEFAULT_MODEL).toBe('gabegoodhart/minimax-m2:230b');
    });

    it('hands out the first installed model in catalog order when the engine has none of the recommended ones', async () => {
      ollamaBackend.healthCheck.mockResolvedValue({ running: true, healthy: true, modelsLoaded: ['gemma4:e4b', 'gemma4:e2b'] });

      const config = await service.getCredentials('openclaw');

      expect(config.env.DEFAULT_MODEL).toBe('gemma4:e2b');
    });

    it('passes over a recommended model the app cannot use', async () => {
      const qwenNoTools = makeCapableLlm('qwen3-6-35b', 'qwen3.6:35b', { tools: false, contextWindow: 262144 });
      modelRegistry.getRecommendedModelsForHardware.mockReturnValue([minimax, qwenNoTools]);
      modelRegistry.getModelsForHardware.mockReturnValue([gemmaE2b, gemmaE4b, qwenNoTools, minimax]);
      ollamaBackend.healthCheck.mockResolvedValue({ running: true, healthy: true, modelsLoaded: ['qwen3.6:35b', 'gemma4:e4b'] });

      const config = await service.getCredentials('openclaw');

      expect(config.env.DEFAULT_MODEL).toBe('gemma4:e4b');
    });

    it('ranks by the list the wizard shows, read at the onboarding tier, on a card the container runtime cannot reach yet', async () => {
      const laptop: HardwareProfile = {
        ...baseProfile,
        gpu: {
          available: true,
          vendor: 'nvidia',
          model: 'RTX 3080 Mobile',
          vramMb: 8192,
          unifiedMemory: false,
          driverVersion: '580',
          runtimeAvailable: false,
        },
        effectiveInferenceMemoryMb: 7680,
        tier: 'cpu-only',
      };
      const qwen08b = makeCapableLlm('qwen3-5-0-8b', 'qwen3.5:0.8b', { tools: true, contextWindow: 262144 });
      const qwen4b = makeCapableLlm('qwen3-5-4b', 'qwen3.5:4b', { tools: true, contextWindow: 262144 });
      const qwen8b = makeCapableLlm('qwen3-8b', 'qwen3:8b', { tools: true, contextWindow: 40960 });
      hardwareInspector.getProfile.mockResolvedValue(laptop);
      hardwareInspector.computeTier.mockReturnValue('medium');
      modelRegistry.getRecommendedModelsForHardware.mockImplementation((tier) => (tier === 'medium' ? [qwen4b, qwen8b] : [qwen8b, qwen4b]));
      modelRegistry.getModelsForHardware.mockReturnValue([qwen08b, qwen4b, qwen8b]);
      modelRegistry.getCuratedModel.mockImplementation((id) => [qwen08b, qwen4b, qwen8b].find((model) => model.id === id));
      ollamaBackend.healthCheck.mockResolvedValue({ running: true, healthy: true, modelsLoaded: ['qwen3.5:0.8b', 'qwen3.5:4b', 'qwen3:8b'] });

      const config = await service.getCredentials('openclaw');

      expect(config.env.DEFAULT_MODEL).toBe('qwen3.5:4b');
      expect(modelRegistry.getRecommendedModelsForHardware).toHaveBeenCalledWith('medium', laptop);
    });

    it('keeps the recommendation list when the engine has none of the models the wizard could mark', async () => {
      ollamaBackend.healthCheck.mockResolvedValue({ running: true, healthy: true, modelsLoaded: ['gabegoodhart/minimax-m2:230b'] });
      modelRegistry.getModelsForHardware.mockReturnValue([gemmaE2b, gemmaE4b]);

      const config = await service.getCredentials('openclaw');

      expect(config.env.DEFAULT_MODEL).toBe('gabegoodhart/minimax-m2:230b');
    });

    it('hands out the model someone chose', async () => {
      configurationService.getInferencePreferences.mockReturnValue({ preferredBackend: null, preferredModel: 'qwen3-6-35b' } as never);
      ollamaBackend.healthCheck.mockResolvedValue({ running: true, healthy: true, modelsLoaded: ['qwen3.6:35b', 'gemma4:e4b'] });

      const config = await service.getCredentials('openclaw');

      expect(config.env.DEFAULT_MODEL).toBe('qwen3.6:35b');
    });
  });

  describe('getCredentials — local path', () => {
    it('throws NotFoundException for unknown slugs', async () => {
      await expect(service.getCredentials('unknown-app')).rejects.toThrow(NotFoundException);
    });

    it('treats companion-memory as unsupported because it is no longer a Hub-managed bootstrap client', async () => {
      await expect(service.getCredentials('companion-memory')).rejects.toThrow(NotFoundException);
    });

    it("points hermes-agent at this Hub's proxy with the NATIVE chat model id", async () => {
      ollamaBackend.healthCheck.mockResolvedValue({ running: true, healthy: true, modelsLoaded: ['hermes4:70b'] });
      service.invalidateCache();
      const config = await service.getCredentials('hermes-agent');

      expect(config.app).toBe('hermes-agent');
      expect(config.provider).toBe('ollama');
      expect(config.endpointUrl).toBe(`${PROXY_URL}/v1`);
      // chat model is the NATIVE backend id, not the catalog id
      expect(config.chatModelId).toBe('hermes4:70b');
      expect(config.env).toEqual({
        HERMES_OPENAI_BASE_URL: `${PROXY_URL}/v1`,
        HERMES_OPENAI_API_KEY: 'ollama',
        HERMES_DEFAULT_MODEL: 'hermes4:70b',
        OLLAMA_HOST: PROXY_URL,
        // 24576 MB budget, zero-footprint test model, 131072 window → top tier.
        HERMES_NUM_CTX: '65536',
        CI_INFERENCE_BACKEND: 'ollama',
      });
    });

    it("points openclaw at this Hub's proxy keyed with OPENAI_API_* and native DEFAULT_MODEL", async () => {
      ollamaBackend.healthCheck.mockResolvedValue({ running: true, healthy: true, modelsLoaded: ['hermes4:70b'] });
      service.invalidateCache();
      const config = await service.getCredentials('openclaw');

      expect(config.app).toBe('openclaw');
      expect(config.env).toEqual({
        OPENAI_API_BASE: `${PROXY_URL}/v1`,
        OPENAI_API_KEY: 'ollama',
        DEFAULT_MODEL: 'hermes4:70b',
        OLLAMA_HOST: PROXY_URL,
        CI_LLM_NUM_CTX: '65536',
        CI_INFERENCE_BACKEND: 'ollama',
      });
    });

    it("points ci-mentra at this Hub's proxy keyed with LLM_* names", async () => {
      ollamaBackend.healthCheck.mockResolvedValue({ running: true, healthy: true, modelsLoaded: ['hermes4:70b'] });
      modelRegistry.getRecommendedEmbeddingModel.mockReturnValue(makeEmbedding('nomic-embed-text', 'nomic-embed-text'));
      service.invalidateCache();
      const config = await service.getCredentials('ci-mentra');

      expect(config.app).toBe('ci-mentra');
      expect(config.env).toEqual({
        LLM_API_BASE: `${PROXY_URL}/v1`,
        LLM_API_KEY: 'ollama',
        LLM_DEFAULT_CHAT_MODEL: 'hermes4:70b',
        LLM_DEFAULT_EMBEDDING_MODEL: 'nomic-embed-text',
        OLLAMA_HOST: PROXY_URL,
        LLM_NUM_CTX: '65536',
        CI_INFERENCE_BACKEND: 'ollama',
      });
    });

    it('floors hermes-agent context to its 64K minimum on memory-constrained hardware, but not openclaw', async () => {
      // ~12 GiB inference budget → memory ladder picks the 32768 tier. Hermes
      // declares a 64000-token minimum (it aborts below that), so its value is
      // floored up; openclaw has no minimum and keeps the ladder value.
      hardwareInspector.getProfile.mockResolvedValue(cardOf(12288));
      ollamaBackend.healthCheck.mockResolvedValue({ running: true, healthy: true, modelsLoaded: ['hermes4:70b'] });
      service.invalidateCache();

      const hermes = await service.getCredentials('hermes-agent');
      expect(hermes.env.HERMES_NUM_CTX).toBe('64000');

      const openclaw = await service.getCredentials('openclaw');
      expect(openclaw.env.CI_LLM_NUM_CTX).toBe('32768');
    });

    it('caps the handed-out context at the engine-runtime cap on both apps, and warns where it undercuts a floor (core-2, 2026-09-20)', async () => {
      // core-2: 24 GB budget sizes the window to 65536 while its Ollama runs OLLAMA_CONTEXT_LENGTH=16384.
      // The uncapped handout reloaded the 30B at 4 x 64k; the cap hands out what the engine runs.
      configurationService.getInferencePreferences.mockReturnValue({
        preferredBackend: null,
        preferredModel: null,
        preferredEmbeddingModel: null,
        preferredVisionModel: null,
        maxNumCtx: 16_384,
      } as never);
      ollamaBackend.healthCheck.mockResolvedValue({ running: true, healthy: true, modelsLoaded: ['hermes4:70b'] });
      service.invalidateCache();

      const openclaw = await service.getCredentials('openclaw');
      expect(openclaw.env.CI_LLM_NUM_CTX).toBe('16384');

      const hermes = await service.getCredentials('hermes-agent');
      expect(hermes.env.HERMES_NUM_CTX).toBe('16384');
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('hermes-agent: the context cap (16384) is below its 64000-token floor'));
    });

    it('warns when Ollama holds the model at a window other than the handout, since the first request reloads it', async () => {
      ollamaBackend.healthCheck.mockResolvedValue({ running: true, healthy: true, modelsLoaded: ['hermes4:70b'] });
      ollamaBackend.residentContextLength.mockResolvedValue(16_384);
      service.invalidateCache();

      const openclaw = await service.getCredentials('openclaw');

      expect(openclaw.env.CI_LLM_NUM_CTX).toBe('65536');
      expect(ollamaBackend.residentContextLength).toHaveBeenCalledWith('hermes4:70b');
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining('openclaw: ollama holds hermes4:70b at a 16384-token window and the handout is 65536'),
      );
    });

    it('hands hermes-agent no model rather than one below its 64K minimum, and says why in CI_INFERENCE_ERROR', async () => {
      // This used to cap num_ctx to the model's 32K window, log "hermes-agent may refuse to start",
      // and hand the model out anyway — and Hermes then refused to start. An explicit error in a
      // 200 body is the only thing the bootstrap script will actually write into the app's env.
      const smallModel = {
        ...makeLlm('small-1b', 'small:1b', 1024, 2048),
        runtime: { ...makeLlm('small-1b', 'small:1b').runtime, contextWindow: 32768 },
      } as unknown as CuratedModel;
      ollamaBackend.healthCheck.mockResolvedValue({ running: true, healthy: true, modelsLoaded: ['small:1b'] });
      modelRegistry.getRecommendedModelsForHardware.mockReturnValue([smallModel]);
      modelRegistry.getCuratedModel.mockImplementation((id) => (id === 'small-1b' ? smallModel : undefined));
      service.invalidateCache();

      const config = await service.getCredentials('hermes-agent');
      await new Promise((resolve) => setImmediate(resolve));

      expect(config.chatModelId).toBeNull();
      expect(config.env.HERMES_DEFAULT_MODEL).toBeUndefined();
      expect(config.env.HERMES_NUM_CTX).toBeUndefined();
      expect(config.env.CI_INFERENCE_ERROR).toContain('small:1b');
      expect(config.env.CI_INFERENCE_ERROR).toContain('32768-token window (needs 64000)');
      expect(config.chatModelError).toBe(config.env.CI_INFERENCE_ERROR);
      // Managed even though unset, so the bootstrap script strips a model left from an earlier run.
      expect(config.managedKeys).toEqual(expect.arrayContaining(['HERMES_DEFAULT_MODEL', 'CI_INFERENCE_ERROR']));
      // Pulling a model the app would refuse spends the disk for nothing.
      expect(modelPuller.startPull).not.toHaveBeenCalledWith('small-1b', expect.anything());
    });

    it('hands openclaw no model that lacks tool calling, even when it is the only one installed', async () => {
      const noTools = makeCapableLlm('gemma3-1b', 'gemma3:1b', { tools: false, contextWindow: 32768 });
      ollamaBackend.healthCheck.mockResolvedValue({ running: true, healthy: true, modelsLoaded: ['gemma3:1b'] });
      modelRegistry.getRecommendedModelsForHardware.mockReturnValue([noTools]);
      modelRegistry.getCuratedModel.mockImplementation((id) => (id === 'gemma3-1b' ? noTools : undefined));
      service.invalidateCache();

      const config = await service.getCredentials('openclaw');

      expect(config.env.DEFAULT_MODEL).toBeUndefined();
      expect(config.env.CI_INFERENCE_ERROR).toContain('gemma3:1b (no tool calling)');
    });

    it('always includes OLLAMA_HOST even when no model is runnable', async () => {
      modelRegistry.getRecommendedModelsForHardware.mockReturnValue([]);
      modelRegistry.getRecommendedEmbeddingModel.mockReturnValue(null);

      const config = await service.getCredentials('openclaw');

      expect(config.chatModelId).toBeNull();
      expect(config.embeddingsModelId).toBeNull();
      expect(config.env).toEqual({
        OPENAI_API_BASE: `${PROXY_URL}/v1`,
        OPENAI_API_KEY: 'ollama',
        OLLAMA_HOST: PROXY_URL,
        CI_INFERENCE_BACKEND: 'ollama',
      });
    });

    it('does not emit an embeddings key when no embedding model is recommended', async () => {
      modelRegistry.getRecommendedEmbeddingModel.mockReturnValue(null);

      const config = await service.getCredentials('openclaw');

      expect(config.embeddingsModelId).toBeNull();
      expect(config.env.EMBEDDINGS_MODEL).toBeUndefined();
    });

    it('emits the native embeddings model id and pre-pulls it when one is recommended', async () => {
      modelRegistry.getRecommendedEmbeddingModel.mockReturnValue(makeEmbedding('nomic-embed-text', 'nomic-embed-text'));

      const config = await service.getCredentials('openclaw');
      await new Promise((resolve) => setImmediate(resolve));

      expect(config.embeddingsModelId).toBe('nomic-embed-text');
      expect(config.env.EMBEDDINGS_MODEL).toBe('nomic-embed-text');
      expect(modelPuller.startPull).toHaveBeenCalledWith('nomic-embed-text', { bestEffort: true });
    });

    it('picks the first (biggest) recommended model and uses its native id', async () => {
      ollamaBackend.healthCheck.mockResolvedValue({ running: true, healthy: true, modelsLoaded: ['family:700b', 'family:70b', 'family:8b'] });
      modelRegistry.getRecommendedModelsForHardware.mockReturnValue([
        makeLlm('biggest-700b', 'family:700b'),
        makeLlm('mid-70b', 'family:70b'),
        makeLlm('small-8b', 'family:8b'),
      ]);

      const config = await service.getCredentials('hermes-agent');

      expect(config.chatModelId).toBe('family:700b');
    });

    it('does not emit DEFAULT_MODEL when the recommended model is not present in Ollama', async () => {
      ollamaBackend.healthCheck.mockResolvedValue({ running: true, healthy: true, modelsLoaded: [] });
      service.invalidateCache();

      const config = await service.getCredentials('openclaw');

      expect(config.chatModelId).toBeNull();
      expect(config.env.DEFAULT_MODEL).toBeUndefined();
    });

    it('falls back to Ollama when the stored preference names a backend that does not exist', async () => {
      // settings.json is read off disk and typed by assertion, never validated, so a retired or
      // mistyped `inferenceBackend` reaches the registry intact — `?? 'ollama'` only ever covered
      // the *absent* case. The registry used to return undefined behind a non-optional type and die
      // at `.healthCheck()`; it now throws, so this service branches on tryGet instead. Every
      // installed app fetches its credentials through here, so a stale settings.json must not take
      // credential resolution down Hub-wide.
      configurationService.getInferencePreferences.mockReturnValue({
        preferredBackend: 'tensorrt-llm' as InferenceBackendType,
        preferredModel: null,
        preferredEmbeddingModel: null,
        preferredVisionModel: null,
      });
      ollamaBackend.healthCheck.mockResolvedValue({ running: true, healthy: true, modelsLoaded: ['hermes4:70b'] });
      service.invalidateCache();

      const config = await service.getCredentials('hermes-agent');

      // The fallback moves the backend *type*, not just the instance: `provider` is reported to the
      // app, and the same value indexes BACKEND_API_KEY, so leaving 'tensorrt-llm' in place would ship
      // an undefined HERMES_OPENAI_API_KEY.
      expect(config.provider).toBe('ollama');
      expect(config.endpointUrl).toBe(`${PROXY_URL}/v1`);
      expect(config.env.HERMES_OPENAI_API_KEY).toBe('ollama');
      expect(config.chatModelId).toBe('hermes4:70b');
      // The operator only finds the typo if the log names it.
      expect(logger.error).toHaveBeenCalledWith(expect.stringContaining("'tensorrt-llm'"));
    });
  });

  // #2662: Gemma 4 12B was saved as the chat model while it downloaded, and the download failed.
  describe('a chat model an app kept when the chosen one did not download', () => {
    beforeEach(() => {
      configurationService.getInferencePreferences.mockReturnValue({ preferredBackend: null, preferredModel: 'gemma4-12b' } as never);
      modelRegistry.getCatalog.mockReturnValue([makeLlm('hermes4-70b', 'hermes4:70b'), makeLlm('hermes4-8b', 'hermes4:8b')]);
      ollamaBackend.healthCheck.mockResolvedValue({ running: true, healthy: true, modelsLoaded: ['hermes4:70b', 'hermes4:8b'] });
    });

    it('hands the app the model it kept instead of the fallback, while the engine lists it', async () => {
      expect((await service.previewCredentials('ci-mentra')).chatModelId).toBe('hermes4:70b');

      kept.keep('ci-mentra', 'hermes4:8b', 'gemma4-12b');
      expect((await service.previewCredentials('ci-mentra')).chatModelId).toBe('hermes4:8b');
      expect((await service.previewCredentials('openclaw')).chatModelId).toBe('hermes4:70b');

      ollamaBackend.healthCheck.mockResolvedValue({ running: true, healthy: true, modelsLoaded: ['hermes4:70b'] });
      expect((await service.previewCredentials('ci-mentra')).chatModelId).toBe('hermes4:70b');
    });

    it('lets go once the person picks another chat model', async () => {
      kept.keep('ci-mentra', 'hermes4:8b', 'gemma4-12b');
      configurationService.getInferencePreferences.mockReturnValue({ preferredBackend: null, preferredModel: 'hermes4-70b' } as never);

      expect((await service.previewCredentials('ci-mentra')).chatModelId).toBe('hermes4:70b');
    });
  });

  describe('getCredentials — vLLM backend', () => {
    const VLLM_BASE_URL = 'http://host.docker.internal:8000';

    beforeEach(() => {
      configurationService.getInferencePreferences.mockReturnValue({
        preferredBackend: 'vllm',
        preferredModel: 'qwen-vllm',
        preferredEmbeddingModel: null,
        preferredVisionModel: null,
        preferredVllmApiKey: 'vllm-local',
        preferredVllmUrl: VLLM_BASE_URL,
      });
      vllmBackend.getBaseUrl.mockReturnValue(VLLM_BASE_URL);
      vllmBackend.healthCheck.mockResolvedValue({
        running: true,
        healthy: true,
        modelsLoaded: ['Qwen/Qwen2.5-7B-Instruct'],
      });
      ollamaBackend.healthCheck.mockResolvedValue({ running: true, healthy: true, modelsLoaded: ['nomic-embed-text'] });
      modelRegistry.getRecommendedModelsForHardware.mockReturnValue([makeLlm('qwen-vllm', 'Qwen/Qwen2.5-7B-Instruct', 8000, 16000, 'vllm')]);
      modelRegistry.getCuratedModel.mockImplementation((id) => {
        if (id === 'qwen-vllm') return makeLlm('qwen-vllm', 'Qwen/Qwen2.5-7B-Instruct', 8000, 16000, 'vllm');
        if (id === 'nomic-embed-text') return makeEmbedding('nomic-embed-text', 'nomic-embed-text');
        return undefined;
      });
      modelRegistry.getTrackedModel.mockReturnValue(undefined);
      service.invalidateCache();
    });

    it('hands openclaw the model id vLLM serves, not a stale Ollama tag', async () => {
      const config = await service.getCredentials('openclaw');

      expect(config.provider).toBe('vllm');
      expect(config.endpointUrl).toBe(`${PROXY_URL}/v1`);
      expect(config.chatModelId).toBe('Qwen/Qwen2.5-7B-Instruct');
      expect(config.env).toEqual({
        OPENAI_API_BASE: `${PROXY_URL}/v1`,
        OPENAI_API_KEY: 'vllm',
        DEFAULT_MODEL: 'Qwen/Qwen2.5-7B-Instruct',
        OLLAMA_HOST: PROXY_URL,
        CI_LLM_NUM_CTX: '65536',
        CI_INFERENCE_BACKEND: 'vllm',
      });
    });

    it('falls back to the first served vLLM model when the preferred catalog model is absent', async () => {
      vllmBackend.healthCheck.mockResolvedValue({
        running: true,
        healthy: true,
        modelsLoaded: ['meta/custom-model'],
      });
      modelRegistry.getRecommendedModelsForHardware.mockReturnValue([]);
      modelRegistry.getCuratedModel.mockReturnValue(undefined);
      modelRegistry.getModelsForTier.mockReturnValue([]);
      service.invalidateCache();

      const config = await service.getCredentials('openclaw');

      expect(config.chatModelId).toBe('meta/custom-model');
    });

    it('does not pre-pull chat models through Ollama when the backend is vLLM', async () => {
      await service.getCredentials('openclaw');
      await new Promise((resolve) => setImmediate(resolve));
      expect(modelPuller.startPull).not.toHaveBeenCalledWith('qwen-vllm', expect.anything());
    });

    // The vLLM key is the credential for one server. Once pool routing points the app at this
    // Hub, which admits apps by origin and never reads the bearer, handing it out only copied it
    // into every app container and data dir.
    describe('which bearer the app is handed', () => {
      const routeThroughPool = (peers: boolean) => {
        hubPoolPeerService.hasConnectedPeers.mockResolvedValue(peers);
        hubPoolPeerService.directions.mockReturnValue(POOL_DIRECTIONS_ON);
        hubPoolPeerService.listConnectedPeers.mockResolvedValue([]);
        configurationService.getHubPoolPreferences.mockReturnValue({ poolRouteAppsAlways: !peers } as never);
        service.invalidateCache();
      };

      it.each([
        ['openclaw', 'OPENAI_API_BASE', 'OPENAI_API_KEY'],
        ['hermes-agent', 'HERMES_OPENAI_BASE_URL', 'HERMES_OPENAI_API_KEY'],
        ['ci-mentra', 'LLM_API_BASE', 'LLM_API_KEY'],
      ] as const)('hands %s the placeholder, not the vLLM key, once peers route it through the pool', async (slug, baseKey, apiKey) => {
        routeThroughPool(true);

        const config = await service.getCredentials(slug);

        expect(config.env[baseKey]).toMatch(/\/api\/inference\/pool\/v1$/);
        expect(config.env[apiKey]).toBe('vllm');
        expect(Object.values(config.env)).not.toContain('vllm-local');
        // Still declared, so the bootstrap scripts overwrite a key an older Hub wrote.
        expect(config.managedKeys).toContain(apiKey);
      });

      it('hands the placeholder when poolRouteAppsAlways puts a peerless Hub in front of its own vLLM', async () => {
        routeThroughPool(false);

        const config = await service.getCredentials('openclaw');

        expect(config.endpointUrl).toMatch(/\/api\/inference\/pool\/v1$/);
        expect(config.env.OPENAI_API_KEY).toBe('vllm');
      });

      it('never sends VLLM_API_KEY from the environment through the proxy either', async () => {
        configurationService.getInferencePreferences.mockReturnValue({
          preferredBackend: 'vllm',
          preferredModel: 'qwen-vllm',
          preferredEmbeddingModel: null,
          preferredVisionModel: null,
          preferredVllmApiKey: null,
          preferredVllmUrl: VLLM_BASE_URL,
        } as never);
        vllmBackend.getApiKey.mockReturnValue('env-vllm-key');
        routeThroughPool(true);

        const config = await service.getCredentials('openclaw');

        expect(config.env.OPENAI_API_KEY).toBe('vllm');
      });
    });
  });

  // oMLX does not list the catalog's `mlx-community/<name>` (0.7.3.dev1, measured on /v1/models): a model directory is
  // listed by its own name, the Hugging Face cache by `<org>--<name>`, the one name the cache answers to.
  describe('getCredentials — host-served oMLX', () => {
    const savedOmlxKey = process.env.OMLX_API_KEY;

    afterEach(() => {
      if (savedOmlxKey === undefined) delete process.env.OMLX_API_KEY;
      else process.env.OMLX_API_KEY = savedOmlxKey;
    });

    const omlxApp = async () => {
      const model = makeLlm('qwen-omlx', 'mlx-community/Qwen3-8B-4bit', 8000, 16000, 'omlx');
      configurationService.getInferencePreferences.mockReturnValue({
        preferredBackend: 'omlx',
        preferredModel: 'qwen-omlx',
        preferredEmbeddingModel: null,
        preferredVisionModel: null,
      });
      omlxBackend.getBaseUrl.mockReturnValue('http://host.docker.internal:8000');
      // The key saved in Settings: oMLX's main key, which also opens its admin API.
      omlxBackend.getApiKey.mockReturnValue('saved-main-key');
      omlxBackend.healthCheck.mockResolvedValue({ running: true, healthy: true, modelsLoaded: ['Qwen3-8B-4bit'] });
      modelRegistry.getRecommendedModelsForHardware.mockReturnValue([model]);
      modelRegistry.getCuratedModel.mockImplementation((id) => (id === model.id ? model : undefined));
      service.invalidateCache();
      return service.getCredentials('openclaw');
    };

    it("never hands an app the saved key, which is oMLX's main key", async () => {
      delete process.env.OMLX_API_KEY;

      const config = await omlxApp();

      expect(config.env.OPENAI_API_KEY).toBe('omlx');
      expect(JSON.stringify(config)).not.toContain('saved-main-key');
    });

    it('keeps OMLX_API_KEY out of an app the pool proxy fronts', async () => {
      const model = makeLlm('qwen-omlx', 'mlx-community/Qwen3-8B-4bit', 8000, 16000, 'omlx');
      configurationService.getInferencePreferences.mockReturnValue({
        preferredBackend: 'omlx',
        preferredModel: 'qwen-omlx',
        preferredEmbeddingModel: null,
        preferredVisionModel: null,
      } as never);
      configurationService.getHubPoolPreferences.mockReturnValue({ poolRouteAppsAlways: true } as never);
      omlxBackend.getBaseUrl.mockReturnValue('http://host.docker.internal:8000');
      omlxBackend.getApiKey.mockReturnValue('managed-omlx-key');
      omlxBackend.healthCheck.mockResolvedValue({ running: true, healthy: true, modelsLoaded: ['Qwen3-8B-4bit'] });
      modelRegistry.getRecommendedModelsForHardware.mockReturnValue([model]);
      modelRegistry.getCuratedModel.mockImplementation((id) => (id === model.id ? model : undefined));
      service.invalidateCache();

      const config = await service.getCredentials('hermes-agent');

      expect(config.routedThroughPool).toBe(true);
      expect(config.env.HERMES_OPENAI_API_KEY).toBe('omlx');
    });

    it.each([
      ['a model directory', 'Qwen3-8B-4bit'],
      ['the Hugging Face cache', 'mlx-community--Qwen3-8B-4bit'],
    ])("hands the operator's model out by the name oMLX lists it under, from %s", async (_layout, listed) => {
      const preferred = makeLlm('qwen-omlx', 'mlx-community/Qwen3-8B-4bit', 8000, 16000, 'omlx');
      configurationService.getInferencePreferences.mockReturnValue({
        preferredBackend: 'omlx',
        preferredModel: 'qwen-omlx',
        preferredEmbeddingModel: null,
        preferredVisionModel: null,
      });
      omlxBackend.getBaseUrl.mockReturnValue('http://host.docker.internal:8000');
      // Listed first, so a handout that did not recognise the model would fall back to it.
      omlxBackend.healthCheck.mockResolvedValue({
        running: true,
        healthy: true,
        modelsLoaded: ['LiquidAI--LFM2.5-1.2B-Instruct-MLX-bf16', listed],
      });
      modelRegistry.getRecommendedModelsForHardware.mockReturnValue([preferred]);
      modelRegistry.getCuratedModel.mockImplementation((id) => (id === preferred.id ? preferred : undefined));
      service.invalidateCache();

      const config = await service.getCredentials('openclaw');

      expect(config.chatModelId).toBe(listed);
      expect(config.chatModelReady).toBe(true);
      // The window is sized from the catalog row, which the handout still recognises under the listed name.
      expect(config.env.CI_LLM_NUM_CTX).toMatch(/^\d+$/);
    });

    it('does not credit a catalog model oMLX does not list, and falls back to the first one it does', async () => {
      const preferred = makeLlm('qwen-omlx', 'mlx-community/Qwen3-8B-4bit', 8000, 16000, 'omlx');
      configurationService.getInferencePreferences.mockReturnValue({
        preferredBackend: 'omlx',
        preferredModel: 'qwen-omlx',
        preferredEmbeddingModel: null,
        preferredVisionModel: null,
      });
      omlxBackend.getBaseUrl.mockReturnValue('http://host.docker.internal:8000');
      // What the fallback hands out is the first one listed. A lookalike behind it, another build or another
      // publisher's of the same name, would come out instead if the handout took it for the preferred model.
      omlxBackend.healthCheck.mockResolvedValue({
        running: true,
        healthy: true,
        modelsLoaded: ['LiquidAI--LFM2.5-1.2B-Instruct-MLX-bf16', 'Qwen3-8B-8bit', 'lmstudio-community--Qwen3-8B-4bit'],
      });
      modelRegistry.getRecommendedModelsForHardware.mockReturnValue([preferred]);
      modelRegistry.getModelsForHardware.mockReturnValue([preferred]);
      modelRegistry.getCuratedModel.mockImplementation((id) => (id === preferred.id ? preferred : undefined));
      service.invalidateCache();

      const config = await service.getCredentials('openclaw');

      expect(config.chatModelId).toBe('LiquidAI--LFM2.5-1.2B-Instruct-MLX-bf16');
    });
  });

  describe('getCredentials — Lemonade behind the pool', () => {
    it('hands the placeholder, never LEMONADE_API_KEY, whether or not every app is routed', async () => {
      configurationService.getInferencePreferences.mockReturnValue({
        preferredBackend: 'lemonade',
        preferredModel: null,
        preferredEmbeddingModel: null,
        preferredVisionModel: null,
      } as never);
      lemonadeBackend.getBaseUrl.mockReturnValue('http://ci-hub-lemonade:13305');
      lemonadeBackend.getApiKey.mockReturnValue('lemonade-secret');
      lemonadeBackend.healthCheck.mockResolvedValue({ running: true, healthy: true, modelsLoaded: [] });

      const switchedOff = await service.getCredentials('openclaw');
      expect(switchedOff.env.OPENAI_API_KEY).toBe('lemonade');

      configurationService.getHubPoolPreferences.mockReturnValue({ poolRouteAppsAlways: true } as never);
      service.invalidateCache();
      const pooled = await service.getCredentials('openclaw');
      expect(pooled.env.OPENAI_API_KEY).toBe('lemonade');
    });

    // Lemonade serves one saved ctx_size per model to every caller; Hermes was told 64000 while it
    // had saved 32768 (24 GB) or 16384 (12 GB), and would have failed once a conversation outgrew it.
    it('hands Hermes the window Lemonade serves its model at when that is below its handout, and warns about the floor', async () => {
      configurationService.getInferencePreferences.mockReturnValue({
        preferredBackend: 'lemonade',
        preferredModel: null,
        preferredEmbeddingModel: null,
        preferredVisionModel: null,
      } as never);
      const gemma = makeLlm('gemma4-e4b-lemonade', 'Gemma-4-E4B-it-GGUF', 0, 0, 'lemonade');
      modelRegistry.getRecommendedModelsForHardware.mockReturnValue([gemma]);
      lemonadeBackend.getBaseUrl.mockReturnValue('http://ci-hub-lemonade:13305');
      lemonadeBackend.healthCheck.mockResolvedValue({ running: true, healthy: true, modelsLoaded: ['Gemma-4-E4B-it-GGUF'] });
      lemonadeBackend.servedContextLength.mockResolvedValue(16_384);

      const hermes = await service.getCredentials('hermes-agent');

      expect(hermes.env.HERMES_DEFAULT_MODEL).toBe('Gemma-4-E4B-it-GGUF');
      expect(hermes.env.HERMES_NUM_CTX).toBe('16384');
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringMatching(/hermes-agent: lemonade serves Gemma-4-E4B-it-GGUF at ctx_size 16384.*64000-token floor/),
      );
    });
  });

  // The bootstrap credentials used to hand every app Ollama's `nomic-embed-text` even on a node where
  // only Lemonade runs, while the app.env resolver handed out Lemonade's embedder there: two apps on
  // one node, two embedders, one of them served by nothing.
  describe('getCredentials — Lemonade-only node', () => {
    const lemonadeEmbedder = {
      ...makeEmbedding('nomic-embed-text-v1-5-lemonade', 'nomic-embed-text-v1.5-GGUF'),
      backend: 'lemonade',
    } as CuratedModel;
    const lemonadeChat = makeLlm('gemma4-e4b-lemonade', 'Gemma-4-E4B-it-GGUF', 0, 0, 'lemonade');

    beforeEach(() => {
      configurationService.getInferencePreferences.mockReturnValue({
        preferredBackend: 'lemonade',
        preferredModel: null,
        preferredEmbeddingModel: null,
        preferredVisionModel: null,
      } as never);
      ollamaBackend.healthCheck.mockResolvedValue({ running: false, healthy: false, modelsLoaded: [] });
      lemonadeBackend.getBaseUrl.mockReturnValue('http://host.docker.internal:13305');
      lemonadeBackend.healthCheck.mockResolvedValue({
        running: true,
        healthy: true,
        modelsLoaded: ['Gemma-4-E4B-it-GGUF', 'user.nomic-embed-text-v1.5-GGUF'],
      });
      modelRegistry.getRecommendedModelsForHardware.mockReturnValue([lemonadeChat]);
      modelRegistry.getRecommendedEmbeddingModel.mockImplementation((_tier, backend) =>
        backend === 'lemonade' ? lemonadeEmbedder : backend === 'ollama' ? makeEmbedding('nomic-embed-text', 'nomic-embed-text') : null,
      );
      modelRegistry.getCuratedModel.mockImplementation((id) =>
        id === lemonadeEmbedder.id ? lemonadeEmbedder : id === lemonadeChat.id ? lemonadeChat : undefined,
      );
    });

    it("hands out Lemonade's embedder under the spelling Lemonade lists, the same one the app.env resolver hands out", async () => {
      const config = await service.getCredentials('hermes-agent');

      expect(config.embeddingsModelId).toBe('user.nomic-embed-text-v1.5-GGUF');
      expect(config.env.HERMES_EMBEDDINGS_MODEL).toBe('user.nomic-embed-text-v1.5-GGUF');
      // Already on Lemonade under that name, so nothing re-registers it after a Hub restart.
      expect(config.prePull.find((d) => d.kind === 'embeddings')).toMatchObject({ catalogId: lemonadeEmbedder.id, pull: false });
    });

    it('pre-pulls the embedder through Lemonade when it is not there yet', async () => {
      lemonadeBackend.healthCheck.mockResolvedValue({ running: true, healthy: true, modelsLoaded: ['Gemma-4-E4B-it-GGUF'] });
      lemonadeBackend.engineModelId.mockImplementation((id) => `user.${id}`);

      const config = await service.getCredentials('hermes-agent');

      expect(config.embeddingsModelId).toBe('user.nomic-embed-text-v1.5-GGUF');
      expect(config.prePull.find((d) => d.kind === 'embeddings')).toMatchObject({ catalogId: lemonadeEmbedder.id, pull: true });
    });

    it('hands OpenClaw the downloaded file the operator saved, not another catalog model on the same server', async () => {
      const file = 'Qwen3-Coder-30B-A3B-Instruct-GGUF-Qwen3-Coder-30B-A3B-Instruct-Q6_K.gguf';
      configurationService.getInferencePreferences.mockReturnValue({
        preferredBackend: 'lemonade',
        preferredModel: file,
        preferredEmbeddingModel: null,
        preferredVisionModel: null,
      } as never);
      lemonadeBackend.healthCheck.mockResolvedValue({
        running: true,
        healthy: true,
        modelsLoaded: ['Gemma-4-E4B-it-GGUF', 'nomic-embed-text-v1.5-GGUF', file],
      });
      lemonadeBackend.servedContextLength.mockResolvedValue(262144);
      service.invalidateCache();

      const config = await service.getCredentials('openclaw');

      expect(config.env.DEFAULT_MODEL).toBe(file);
      expect(config.env.CI_LLM_NUM_CTX).toBe('262144');
    });

    it("keeps Lemonade's embedder when a healthy Ollama runs beside Lemonade: one engine, one card", async () => {
      ollamaBackend.healthCheck.mockResolvedValue({ running: true, healthy: true, modelsLoaded: ['nomic-embed-text:latest'] });

      const config = await service.getCredentials('hermes-agent');

      expect(config.embeddingsModelId).toBe('user.nomic-embed-text-v1.5-GGUF');
    });

    it('never pre-pulls a chat model the connected Lemonade does not list', async () => {
      lemonadeBackend.healthCheck.mockResolvedValue({ running: true, healthy: true, modelsLoaded: [] });
      lemonadeBackend.offersModel.mockReturnValue(false);

      const config = await service.getCredentials('hermes-agent');
      await new Promise((resolve) => setImmediate(resolve));

      expect(config.prePull.find((d) => d.kind === 'chat')).toMatchObject({ catalogId: lemonadeChat.id, pull: false });
      expect(modelPuller.startPull).not.toHaveBeenCalledWith(lemonadeChat.id, expect.anything());
    });
  });

  describe('getCredentials — cloud providers', () => {
    const cloudProvider: CloudProviderConfig = {
      provider: 'openai',
      apiKey: 'sk-operator-key',
      enabled: true,
      baseUrl: 'https://api.openai.com/v1',
      defaultModel: 'gpt-4o',
    };

    it('keeps the local backend as primary and attaches cloud provider env only when CI_HUB_ALLOW_CLOUD_FALLBACK=true', async () => {
      cloudFallback.getEnabledProviders.mockReturnValue([cloudProvider]);

      const defaultConfig = await service.getCredentials('hermes-agent');
      expect(defaultConfig.provider).toBe('ollama');
      expect(defaultConfig.env.CI_CLOUD_OPENAI_API_KEY).toBeUndefined();

      service.invalidateCache();
      process.env.CI_HUB_ALLOW_CLOUD_FALLBACK = 'true';
      try {
        const config = await service.getCredentials('hermes-agent');

        expect(config.provider).toBe('ollama');
        expect(config.env.HERMES_OPENAI_API_KEY).toBe('ollama');
        expect(config.env.CI_INFERENCE_BACKEND).toBe('ollama');
        expect(config.env.CI_CLOUD_OPENAI_API_KEY).toBe('sk-operator-key');
        expect(config.env.OLLAMA_HOST).toBe(PROXY_URL);
      } finally {
        delete process.env.CI_HUB_ALLOW_CLOUD_FALLBACK;
      }
    });

    it('uses the first cloud provider as primary when the local backend is down and CI_HUB_ALLOW_CLOUD_FALLBACK=true', async () => {
      ollamaBackend.healthCheck.mockResolvedValue({ running: false, healthy: false, modelsLoaded: [] });
      cloudFallback.getEnabledProviders.mockReturnValue([cloudProvider]);

      const defaultConfig = await service.getCredentials('openclaw');
      expect(defaultConfig.provider).toBe('ollama');
      expect(defaultConfig.env.OPENAI_API_KEY).not.toBe('sk-operator-key');

      service.invalidateCache();
      process.env.CI_HUB_ALLOW_CLOUD_FALLBACK = 'true';
      try {
        const config = await service.getCredentials('openclaw');

        expect(config.provider).toBe('cloud');
        expect(config.env.OPENAI_API_BASE).toBe('https://api.openai.com/v1');
        expect(config.env.OPENAI_API_KEY).toBe('sk-operator-key');
        expect(config.env.CI_CLOUD_OPENAI_API_KEY).toBe('sk-operator-key');
        expect(config.env.OLLAMA_HOST).toBe(PROXY_URL);
      } finally {
        delete process.env.CI_HUB_ALLOW_CLOUD_FALLBACK;
      }
    });

    describe('which keys an app is given', () => {
      const anthropic: CloudProviderConfig = {
        provider: 'anthropic',
        apiKey: 'sk-ant-secret',
        enabled: true,
        baseUrl: 'https://api.anthropic.com/v1',
        defaultModel: 'claude-opus-4',
      };
      const cloudKeysOf = (env: Record<string, string>) => Object.keys(env).filter((key) => key.endsWith('_API_KEY') && env[key]?.startsWith('sk-'));

      beforeEach(() => {
        process.env.CI_HUB_ALLOW_CLOUD_FALLBACK = 'true';
        cloudFallback.getEnabledProviders.mockReturnValue([cloudProvider, anthropic]);
      });
      afterEach(() => {
        delete process.env.CI_HUB_ALLOW_CLOUD_FALLBACK;
      });

      it('gives none to an app whose listing asks for none, and keeps it on local AI when that is down', async () => {
        listings.set('hermes-agent:ci-marketplace', []);
        expect(cloudKeysOf((await service.getCredentials('hermes-agent')).env)).toEqual([]);

        service.invalidateCache();
        ollamaBackend.healthCheck.mockResolvedValue({ running: false, healthy: false, modelsLoaded: [] });
        const down = await service.getCredentials('hermes-agent');
        expect(down.provider).toBe('ollama');
        expect(cloudKeysOf(down.env)).toEqual([]);
      });

      it('gives only the providers the listing names', async () => {
        listings.set('openclaw:ci-marketplace', ['anthropic']);
        ollamaBackend.healthCheck.mockResolvedValue({ running: false, healthy: false, modelsLoaded: [] });

        const config = await service.getCredentials('openclaw');

        expect(config.env.OPENAI_API_KEY).toBe('sk-ant-secret');
        expect(JSON.stringify(config)).not.toContain('sk-operator-key');
      });

      it('still names the cloud variables as managed, so an app drops a key it held before', async () => {
        listings.set('openclaw:ci-marketplace', []);

        expect((await service.getCredentials('openclaw')).managedKeys).toEqual(
          expect.arrayContaining(['CI_CLOUD_OPENAI_API_KEY', 'ANTHROPIC_API_KEY']),
        );
      });

      it.each([
        ['cannot be read', null],
        ['asks for none', [] as string[]],
      ])('gives none when a second copy is installed under the same slug and its listing %s', async (_label, second) => {
        listings.set('ci-openclaw:ci-marketplace', second);

        expect(cloudKeysOf((await service.getCredentials('openclaw')).env)).toEqual([]);
      });

      it('gives none while no copy from the official store is installed', async () => {
        listings.clear();
        listings.set('openclaw:someone-else', ['openai']);

        expect(cloudKeysOf((await service.getCredentials('openclaw')).env)).toEqual([]);
      });

      it('answers an updated listing at once, not from what the older one allowed', async () => {
        // A finished pre-pull empties the cache, which would hide an answer kept from the older listing.
        modelPuller.waitForPullCompletion.mockReturnValue(new Promise(() => undefined));
        expect(cloudKeysOf((await service.getCredentials('openclaw')).env)).toEqual(['CI_CLOUD_OPENAI_API_KEY']);

        listings.set('openclaw:ci-marketplace', []);

        expect(cloudKeysOf((await service.getCredentials('openclaw')).env)).toEqual([]);
        expect(cloudKeysOf((await service.previewCredentials('openclaw')).env)).toEqual([]);
      });
    });
  });

  describe('getCredentials — multi-Hub pooling', () => {
    // The generated-app.env path (InferenceEnvResolver) has routed through the pool since pooling
    // shipped; this endpoint did not. Apps that bootstrap their inference config over HTTP rather
    // than from app.env — CI-OpenClaw and CI-Hermes, the only two slugs this endpoint serves — were
    // therefore the one class of app that never used the pool, on every pooled node. Both paths now
    // call InferenceEndpointService.resolvePoolRouting, so these assertions and the resolver's own
    // pooling block are pinning a single implementation.
    beforeEach(() => {
      ollamaBackend.healthCheck.mockResolvedValue({ running: true, healthy: true, modelsLoaded: ['hermes4:70b'] });
      hubPoolPeerService.hasConnectedPeers.mockResolvedValue(true);
      hubPoolPeerService.directions.mockReturnValue(POOL_DIRECTIONS_ON);
      hubPoolPeerService.listConnectedPeers.mockResolvedValue([]);
      modelRegistry.getCatalog.mockReturnValue([makeLlm('hermes4-70b', 'hermes4:70b'), makeLlm('hermes4-8b', 'hermes4:8b')]);
      service.invalidateCache();
    });

    it('points the app at this Hub pool proxy once a peer is connected', async () => {
      const config = await service.getCredentials('openclaw');

      expect(config.endpointUrl).toMatch(/\/api\/inference\/pool\/v1$/);
      expect(config.env.OPENAI_API_BASE).toBe(config.endpointUrl);
      expect(config.env.OLLAMA_HOST).toMatch(/\/api\/inference\/pool$/);
      expect(config.routedThroughPool).toBe(true);
      // This node serves the model itself, so its own memory still sizes the context window.
      expect(config.chatModelId).toBe('hermes4:70b');
      expect(config.chatModelServedBy).toEqual(['this Hub']);
      expect(config.env.DEFAULT_MODEL).toBe('hermes4:70b');
      expect(config.provider).toBe('ollama');
      expect(config.env.CI_INFERENCE_BACKEND).toBe('ollama');
      expect(config.env.CI_LLM_NUM_CTX).toBe('65536');
    });

    it('serves the same pooled endpoint to hermes-agent under its own env keys', async () => {
      const config = await service.getCredentials('hermes-agent');

      expect(config.env.HERMES_OPENAI_BASE_URL).toMatch(/\/api\/inference\/pool\/v1$/);
      expect(config.env.OLLAMA_HOST).toMatch(/\/api\/inference\/pool$/);
    });

    it('hands the app the proxy with no peer connected when poolRouteAppsAlways is on (the default)', async () => {
      hubPoolPeerService.hasConnectedPeers.mockResolvedValue(false);
      configurationService.getHubPoolPreferences.mockReturnValue({ poolRouteAppsAlways: true } as never);
      service.invalidateCache();

      const config = await service.getCredentials('openclaw');

      expect(config.endpointUrl).toMatch(/\/api\/inference\/pool\/v1$/);
      expect(config.env.OLLAMA_HOST).toMatch(/\/api\/inference\/pool$/);
      expect(config.env.DEFAULT_MODEL).toBe('hermes4:70b');
    });

    it('SECURITY: hands the app the proxy with no peer connected and the switch off, never the engine', async () => {
      hubPoolPeerService.hasConnectedPeers.mockResolvedValue(false);
      service.invalidateCache();

      const config = await service.getCredentials('openclaw');

      expect(config.endpointUrl).toBe(`${PROXY_URL}/v1`);
      expect(JSON.stringify(config.env)).not.toContain(OLLAMA_BASE_URL);
    });

    it('hands an app that may manage models the engine as its native host, once every installed listing under the slug may', async () => {
      const allowed = new Set(['openclaw:ci-marketplace']);
      appFilesManager.getInstalledAppInfo.mockImplementation(async (urn) => ({ urn, hub_integration: { manage_models: allowed.has(urn) } }) as never);

      const config = await service.getCredentials('openclaw');
      expect(config.env.OLLAMA_HOST).toBe(OLLAMA_BASE_URL);
      expect(config.env.OPENAI_API_BASE).toBe(`${PROXY_URL}/v1`);

      // Its listing drops the request: the cached answer does not outlive it.
      allowed.clear();
      expect((await service.getCredentials('openclaw')).env.OLLAMA_HOST).toBe(PROXY_URL);

      allowed.add('openclaw:ci-marketplace');
      listings.set('ci-openclaw:ci-marketplace', []);
      expect((await service.getCredentials('openclaw')).env.OLLAMA_HOST).toBe(PROXY_URL);
    });

    it('does not put the pool in front of a cloud-primary endpoint', async () => {
      // Matching the resolver: a cloud answer means this node has no local inference to pool with,
      // and the app already holds a working endpoint. Routing an api.openai.com base URL through
      // the local pool proxy would break it outright.
      ollamaBackend.healthCheck.mockResolvedValue({ running: false, healthy: false, modelsLoaded: [] });
      cloudFallback.getEnabledProviders.mockReturnValue([
        { provider: 'openai', apiKey: 'sk-operator-key', enabled: true, baseUrl: 'https://api.openai.com/v1', defaultModel: 'gpt-4o' },
      ] as CloudProviderConfig[]);
      service.invalidateCache();

      process.env.CI_HUB_ALLOW_CLOUD_FALLBACK = 'true';
      try {
        const config = await service.getCredentials('openclaw');

        expect(config.provider).toBe('cloud');
        expect(config.env.OPENAI_API_BASE).toBe('https://api.openai.com/v1');
      } finally {
        delete process.env.CI_HUB_ALLOW_CLOUD_FALLBACK;
      }
    });
  });

  describe('getCredentials — pooled handout chooses from what the pool serves (core-4, 2026-09-17)', () => {
    // core-4's own Ollama held only gemma3:1b (no tools, 32K window). Its one peer, core-6, served
    // qwen3-coder:30b (tools, 262K). The operator's preferred model was qwen3-coder-30b. Both
    // bootstrap.env handouts named gemma3:1b with HERMES_NUM_CTX=32000, and the next fetch queued a
    // ~21 GB pull of qwen3-coder:30b onto core-4.
    const gemma1b = makeCapableLlm('gemma3-1b', 'gemma3:1b', { tools: false, contextWindow: 32768, intelligenceIndex: 4.8 });
    const qwenCoder = makeCapableLlm('qwen3-coder-30b', 'qwen3-coder:30b', { tools: true, contextWindow: 262144, intelligenceIndex: 9.6 });
    const core6 = makePeer('core-6', ['qwen3-coder:30b', 'qwen3-coder-30b', 'nomic-embed-text:latest']);

    beforeEach(() => {
      ollamaBackend.healthCheck.mockResolvedValue({ running: true, healthy: true, modelsLoaded: ['gemma3:1b'] });
      hardwareInspector.getProfile.mockResolvedValue({ ...baseProfile, effectiveInferenceMemoryMb: 6144, tier: 'low' });
      configurationService.getInferencePreferences.mockReturnValue({
        preferredBackend: 'ollama',
        preferredModel: 'qwen3-coder-30b',
        preferredEmbeddingModel: null,
        preferredVisionModel: null,
      });
      // The recommender lists the preferred model for this hardware, which is what made the old
      // handout queue a pull of it.
      modelRegistry.getRecommendedModelsForHardware.mockReturnValue([qwenCoder, gemma1b]);
      modelRegistry.getCatalog.mockReturnValue([gemma1b, qwenCoder, makeEmbedding('nomic-embed-text', 'nomic-embed-text')]);
      modelRegistry.getCuratedModel.mockImplementation((id) => [gemma1b, qwenCoder].find((m) => m.id === id));
      modelRegistry.getRecommendedEmbeddingModel.mockReturnValue(makeEmbedding('nomic-embed-text', 'nomic-embed-text'));
      hubPoolPeerService.hasConnectedPeers.mockResolvedValue(true);
      hubPoolPeerService.directions.mockReturnValue(POOL_DIRECTIONS_ON);
      hubPoolPeerService.listConnectedPeers.mockResolvedValue([core6]);
      service.invalidateCache();
    });

    it('hands openclaw and hermes-agent the model core-6 serves, not the local gemma3:1b', async () => {
      const openclaw = await service.getCredentials('openclaw');
      const hermes = await service.getCredentials('hermes-agent');

      for (const config of [openclaw, hermes]) {
        expect(config.routedThroughPool).toBe(true);
        expect(config.chatModelId).toBe('qwen3-coder:30b');
        expect(config.chatModelServedBy).toEqual(['core-6']);
        expect(config.chatModelReady).toBe(true);
        expect(config.chatModelError).toBeNull();
      }
      expect(openclaw.env.DEFAULT_MODEL).toBe('qwen3-coder:30b');
      expect(hermes.env.HERMES_DEFAULT_MODEL).toBe('qwen3-coder:30b');
    });

    it('sizes num_ctx for the peer that serves the model, not from core-4 memory, and still floors hermes-agent at 64000', async () => {
      const openclaw = await service.getCredentials('openclaw');
      const hermes = await service.getCredentials('hermes-agent');

      // core-4's 6 GB budget would have produced 16384; the model runs on core-6.
      expect(openclaw.env.CI_LLM_NUM_CTX).toBe('32768');
      expect(hermes.env.HERMES_NUM_CTX).toBe('64000');
    });

    it('caps num_ctx at the cap the serving peer advertises, not at this node cap, since the request runs there', async () => {
      // core-6 runs OLLAMA_CONTEXT_LENGTH=16384 and says so; core-4's own cap is looser and does not
      // apply to a model only core-6 serves.
      configurationService.getInferencePreferences.mockReturnValue({
        preferredBackend: 'ollama',
        preferredModel: 'qwen3-coder-30b',
        preferredEmbeddingModel: null,
        preferredVisionModel: null,
        maxNumCtx: 65_536,
      } as never);
      hubPoolPeerService.listConnectedPeers.mockResolvedValue([makePeer('core-6', ['qwen3-coder:30b'], {}, { maxNumCtx: 16_384 })]);
      service.invalidateCache();

      const openclaw = await service.getCredentials('openclaw');

      expect(openclaw.chatModelServedBy).toEqual(['core-6']);
      expect(openclaw.env.CI_LLM_NUM_CTX).toBe('16384');
      // Only the local engine can be asked what it holds; core-6's residency is not measurable from here.
      expect(ollamaBackend.residentContextLength).not.toHaveBeenCalled();
    });

    /**
     * The bill-co fleet, 2026-09-21: ci-hermes on core-2 (an uncapped agent-tier node serving
     * qwen3-coder:30b at 65536) was handed `HERMES_NUM_CTX=16384` — core-17's cap, the pool-wide
     * minimum — and refused tool use ("Hermes needs at least 64,000"). Set to 65536 by hand the task
     * succeeded in 54 s, served entirely on core-2.
     */
    describe('one small node no longer caps the whole fleet (core-2 and core-17, 2026-09-21)', () => {
      const core2Serves = () => {
        ollamaBackend.healthCheck.mockResolvedValue({ running: true, healthy: true, modelsLoaded: ['qwen3-coder:30b'] });
        hardwareInspector.getProfile.mockResolvedValue({ ...baseProfile, effectiveInferenceMemoryMb: 65_536, tier: 'high' });
        hubPoolPeerService.listConnectedPeers.mockResolvedValue([
          makePeer('core-17', ['qwen3-coder:30b'], {}, { maxNumCtx: 16_384 }),
          makePeer('beta-max', ['qwen3-coder:30b'], {}, { maxNumCtx: 32_768 }),
        ]);
        service.invalidateCache();
      };

      it('hands hermes-agent on an uncapped node its full window, not the smallest peer cap', async () => {
        core2Serves();

        const hermes = await service.getCredentials('hermes-agent');

        expect(hermes.chatModelServedBy).toEqual(['this Hub', 'core-17', 'beta-max']);
        expect(hermes.env.HERMES_NUM_CTX).toBe('65536');
        expect(logger.warn).not.toHaveBeenCalledWith(expect.stringContaining('context cap'));
      });

      it('binds to the largest cap when every serving node has one', async () => {
        core2Serves();
        configurationService.getInferencePreferences.mockReturnValue({
          preferredBackend: 'ollama',
          preferredModel: 'qwen3-coder-30b',
          preferredEmbeddingModel: null,
          preferredVisionModel: null,
          maxNumCtx: 65_536,
        } as never);
        hubPoolPeerService.listConnectedPeers.mockResolvedValue([
          makePeer('core-17', ['qwen3-coder:30b'], {}, { maxNumCtx: 16_384 }),
          makePeer('beta-max', ['qwen3-coder:30b'], {}, { maxNumCtx: 32_768 }),
        ]);
        service.invalidateCache();

        const hermes = await service.getCredentials('hermes-agent');
        expect(hermes.env.HERMES_NUM_CTX).toBe('65536');

        // With core-2 itself at 32768 the largest window anywhere is 32768, and Hermes is told so.
        configurationService.getInferencePreferences.mockReturnValue({
          preferredBackend: 'ollama',
          preferredModel: 'qwen3-coder-30b',
          preferredEmbeddingModel: null,
          preferredVisionModel: null,
          maxNumCtx: 32_768,
        } as never);
        service.invalidateCache();
        const capped = await service.getCredentials('hermes-agent');
        expect(capped.env.HERMES_NUM_CTX).toBe('32768');
        expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('hermes-agent: the context cap (32768) is below its 64000-token floor'));
      });
    });

    it('does not queue a pull of a model the pool already serves when a credentials GET arrives', async () => {
      const config = await service.getCredentials('openclaw');
      await new Promise((resolve) => setImmediate(resolve));

      expect(modelPuller.startPull).not.toHaveBeenCalledWith('qwen3-coder-30b', expect.anything());
      const chat = config.prePull.find((decision) => decision.kind === 'chat');
      expect(chat).toEqual({ kind: 'chat', catalogId: 'qwen3-coder-30b', pull: false, reason: 'already served by pool node(s) core-6' });
      expect(logger.info).toHaveBeenCalledWith(expect.stringContaining('pre-pull decision slug=openclaw chat=qwen3-coder-30b pull=false'));
      // The embedder core-6 lists under its implicit :latest tag is not pulled either.
      expect(modelPuller.startPull).not.toHaveBeenCalledWith('nomic-embed-text', expect.anything());
    });

    it('skips a preferred model that fails the app and hands out the best one that meets it', async () => {
      configurationService.getInferencePreferences.mockReturnValue({
        preferredBackend: 'ollama',
        preferredModel: 'gemma3-1b',
        preferredEmbeddingModel: null,
        preferredVisionModel: null,
      });
      hubPoolPeerService.listConnectedPeers.mockResolvedValue([makePeer('core-6', ['qwen3-coder:30b', 'gemma3:1b'])]);
      service.invalidateCache();

      const config = await service.getCredentials('openclaw');

      expect(config.chatModelId).toBe('qwen3-coder:30b');
    });

    it('honours a preferred model the pool serves over a higher-ranked one', async () => {
      const qwen8b = makeCapableLlm('qwen3-8b', 'qwen3:8b', { tools: true, contextWindow: 40960, intelligenceIndex: 5 });
      modelRegistry.getCatalog.mockReturnValue([gemma1b, qwenCoder, qwen8b]);
      modelRegistry.getModelsForHardware.mockReturnValue([gemma1b, qwenCoder, qwen8b]);
      modelRegistry.getCuratedModel.mockImplementation((id) => [gemma1b, qwenCoder, qwen8b].find((m) => m.id === id));
      configurationService.getInferencePreferences.mockReturnValue({
        preferredBackend: 'ollama',
        preferredModel: 'qwen3-8b',
        preferredEmbeddingModel: null,
        preferredVisionModel: null,
      });
      hubPoolPeerService.listConnectedPeers.mockResolvedValue([makePeer('core-6', ['qwen3-coder:30b', 'qwen3:8b'])]);
      service.invalidateCache();

      const config = await service.getCredentials('openclaw');

      expect(config.chatModelId).toBe('qwen3:8b');
    });

    it('hands out an explicit error, not gemma3:1b, when no pool node serves a model the app can use', async () => {
      hubPoolPeerService.listConnectedPeers.mockResolvedValue([makePeer('core-6', ['gemma3:1b'])]);
      service.invalidateCache();

      const config = await service.getCredentials('openclaw');
      const dotenv = service.serializeAsDotenv(config);

      expect(config.chatModelId).toBeNull();
      expect(config.env.DEFAULT_MODEL).toBeUndefined();
      expect(config.env.CI_INFERENCE_ERROR).toContain("No chat model served by this Hub's pool meets openclaw's requirements (tool calling)");
      expect(config.env.CI_INFERENCE_ERROR).toContain('gemma3:1b (no tool calling)');
      expect(dotenv).toMatch(/^CI_INFERENCE_ERROR="No chat model/m);
      expect(config.managedKeys).toEqual(expect.arrayContaining(['DEFAULT_MODEL', 'CI_INFERENCE_ERROR']));
    });

    it('ignores peers the proxy would not send work to: outbound off, peer disabled, or not accepting work', async () => {
      const cases: Array<{ label: string; setup: () => void }> = [
        {
          label: 'outbound off',
          setup: () => hubPoolPeerService.directions.mockReturnValue({ ...POOL_DIRECTIONS_ON, outbound: { enabled: false, disabledBy: 'setting' } }),
        },
        { label: 'peer disabled', setup: () => hubPoolPeerService.listConnectedPeers.mockResolvedValue([{ ...core6, enabled: false }]) },
        {
          label: 'not accepting work',
          setup: () =>
            hubPoolPeerService.listConnectedPeers.mockResolvedValue([makePeer('core-6', ['qwen3-coder:30b'], {}, { acceptingWork: false })]),
        },
      ];
      for (const { label, setup } of cases) {
        hubPoolPeerService.directions.mockReturnValue(POOL_DIRECTIONS_ON);
        hubPoolPeerService.listConnectedPeers.mockResolvedValue([core6]);
        setup();
        service.invalidateCache();

        const config = await service.getCredentials('openclaw');

        expect({ label, model: config.chatModelId }).toEqual({ label, model: null });
      }
    });

    it('serves the pool instead of cloud when this node backend is down but a peer serves the app', async () => {
      ollamaBackend.healthCheck.mockResolvedValue({ running: false, healthy: false, modelsLoaded: [] });
      cloudFallback.getEnabledProviders.mockReturnValue([
        { provider: 'openai', apiKey: 'sk-operator-key', enabled: true, baseUrl: 'https://api.openai.com/v1', defaultModel: 'gpt-4o' },
      ] as CloudProviderConfig[]);
      service.invalidateCache();

      const config = await service.getCredentials('openclaw');

      expect(config.provider).toBe('ollama');
      expect(config.endpointUrl).toMatch(/\/api\/inference\/pool\/v1$/);
      expect(config.endpointReady).toBe(true);
      expect(config.chatModelId).toBe('qwen3-coder:30b');
    });

    it("does not pull this node's hardware recommendation for an app the pool already serves when no model was chosen", async () => {
      const qwen36 = makeCapableLlm('qwen3-6-27b', 'qwen3.6:27b', { tools: true, contextWindow: 262144, intelligenceIndex: 9 });
      modelRegistry.getCatalog.mockReturnValue([gemma1b, qwenCoder, qwen36]);
      configurationService.getInferencePreferences.mockReturnValue({
        preferredBackend: 'ollama',
        preferredModel: null,
        preferredEmbeddingModel: null,
        preferredVisionModel: null,
      });
      hubPoolPeerService.listConnectedPeers.mockResolvedValue([makePeer('core-6', ['qwen3.6:27b', 'nomic-embed-text:latest'])]);
      service.invalidateCache();

      const config = await service.getCredentials('openclaw');
      await new Promise((resolve) => setImmediate(resolve));

      expect(config.chatModelId).toBe('qwen3.6:27b');
      expect(config.prePull.find((d) => d.kind === 'chat')).toMatchObject({ catalogId: 'qwen3-coder-30b', pull: false });
      expect(modelPuller.startPull).not.toHaveBeenCalled();
    });

    it('still pulls when neither this node nor any pool node serves the recommended model', async () => {
      hubPoolPeerService.listConnectedPeers.mockResolvedValue([]);
      ollamaBackend.healthCheck.mockResolvedValue({ running: true, healthy: true, modelsLoaded: [] });
      service.invalidateCache();

      const config = await service.getCredentials('openclaw');
      await new Promise((resolve) => setImmediate(resolve));

      expect(config.prePull.find((d) => d.kind === 'chat')).toMatchObject({ catalogId: 'qwen3-coder-30b', pull: true });
      expect(modelPuller.startPull).toHaveBeenCalledWith('qwen3-coder-30b', { bestEffort: true });
    });
  });

  describe('previewCredentials and lastHandout', () => {
    it('previews without pulling, caching, or recording a handout', async () => {
      const preview = await service.previewCredentials('openclaw');
      await new Promise((resolve) => setImmediate(resolve));

      // The same default setup makes getCredentials pre-pull hermes4-70b (see the pre-pull suite).
      expect(preview.prePull.find((d) => d.kind === 'chat')).toMatchObject({ catalogId: 'hermes4-70b', pull: true });
      expect(modelPuller.startPull).not.toHaveBeenCalled();
      expect(await service.lastHandout('openclaw')).toBeNull();

      await service.getCredentials('openclaw');
      expect(hardwareInspector.getProfile).toHaveBeenCalledTimes(2);
    });

    it('records what each app was actually served, including cache hits', async () => {
      const served = await service.getCredentials('openclaw');
      const first = await service.lastHandout('openclaw');
      expect(first).toMatchObject({ chatModelId: served.chatModelId, routedThroughPool: true, endpointUrl: served.endpointUrl });

      await service.getCredentials('openclaw');
      expect((await service.lastHandout('openclaw'))?.envDigests).toEqual(first?.envDigests);
      expect(await service.lastHandout('hermes-agent')).toBeNull();
    });

    it('still knows what an app holds after the Hub restarts, without writing its keys to disk', async () => {
      // App containers keep running through a Hub restart and fetch bootstrap.env only when they
      // start. A record lost with the process made every such app read as stale, and the next
      // refresh restarted it for nothing.
      process.env.CI_HUB_ALLOW_CLOUD_FALLBACK = 'true';
      try {
        cloudFallback.getEnabledProviders.mockReturnValue([openAiKey('sk-operator-secret')]);
        const served = await service.getCredentials('openclaw');
        await service.onApplicationShutdown();

        const restarted = new AppCredentialsService(
          logger,
          hardwareInspector,
          modelRegistry,
          modelPuller,
          cloudFallback,
          ollamaBackend,
          configurationService,
          testingModule.get(InferenceEndpointService),
          appsRepository,
          appFilesManager,
        );
        const record = await restarted.lastHandout('openclaw');

        expect(record).toMatchObject({ chatModelId: served.chatModelId, endpointUrl: served.endpointUrl });
        expect(differingHandoutKeys(record as RecordedHandout, await restarted.previewCredentials('openclaw'))).toEqual([]);
        expect(await fs.promises.readFile(HANDOUT_RECORDS_PATH, 'utf8')).not.toContain('sk-operator-secret');

        cloudFallback.getEnabledProviders.mockReturnValue([openAiKey('sk-rotated')]);
        expect(differingHandoutKeys(record as RecordedHandout, await restarted.previewCredentials('openclaw'))).toEqual(['CI_CLOUD_OPENAI_API_KEY']);
      } finally {
        delete process.env.CI_HUB_ALLOW_CLOUD_FALLBACK;
      }
    });

    // A factory reset removes the apps. The records stayed and the next app to fetch wrote them back.
    it('forgets every record (in memory and on disk) with the credentials it cached', async () => {
      process.env.CI_HUB_ALLOW_CLOUD_FALLBACK = 'true';
      try {
        cloudFallback.getEnabledProviders.mockReturnValue([openAiKey('sk-before-the-reset')]);
        await service.getCredentials('openclaw');
        expect((await service.getCredentials('hermes-agent')).env).toHaveProperty('CI_CLOUD_OPENAI_API_KEY', 'sk-before-the-reset');
        await service.onApplicationShutdown();
        expect(fs.existsSync(HANDOUT_RECORDS_PATH)).toBe(true);

        await service.forgetHandouts();

        expect(await service.lastHandout('openclaw')).toBeNull();
        expect(fs.existsSync(HANDOUT_RECORDS_PATH)).toBe(false);

        // Resolved again rather than served from the cache, which held the key from before the reset.
        cloudFallback.getEnabledProviders.mockReturnValue([]);
        expect((await service.getCredentials('hermes-agent')).env).not.toHaveProperty('CI_CLOUD_OPENAI_API_KEY');
        await service.onApplicationShutdown();
        expect(Object.keys(JSON.parse(await fs.promises.readFile(HANDOUT_RECORDS_PATH, 'utf8')))).toEqual(['hermes-agent']);
      } finally {
        delete process.env.CI_HUB_ALLOW_CLOUD_FALLBACK;
      }
    });

    // A fetch still resolving at the reset read the old Hub's keys. Cached, they went to the next app for 30 s.
    it('resolves again a fetch that was under way when the handouts were forgotten', async () => {
      let release: () => void = () => undefined;
      hardwareInspector.getProfile.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            release = () => resolve(baseProfile);
          }),
      );
      cloudFallback.getEnabledProviders.mockReturnValueOnce([openAiKey('sk-before-the-reset')]).mockReturnValue([]);
      const fetching = service.getCredentials('openclaw');

      await service.forgetHandouts();
      release();

      expect((await fetching).env).not.toHaveProperty('CI_CLOUD_OPENAI_API_KEY');
      expect((await service.getCredentials('openclaw')).env).not.toHaveProperty('CI_CLOUD_OPENAI_API_KEY');
      expect(hardwareInspector.getProfile).toHaveBeenCalledTimes(2);
    });

    // The forget waited behind a write still reading the file, then cleared the record of an app that fetched after the reset.
    it('keeps the record of an app that fetched after the forget while an older write was still queued', async () => {
      let release: () => void = () => undefined;
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      const readFile = fs.promises.readFile;
      const read = vi.spyOn(fs.promises, 'readFile').mockImplementationOnce(async (...args: Parameters<typeof readFile>) => {
        await held;
        return readFile(...args);
      });

      await service.getCredentials('openclaw');
      await vi.waitFor(() => expect(read).toHaveBeenCalled());
      const forgetting = service.forgetHandouts();
      await service.getCredentials('hermes-agent');
      release();
      await forgetting;
      await service.onApplicationShutdown();

      expect(await service.lastHandout('openclaw')).toBeNull();
      expect(await service.lastHandout('hermes-agent')).not.toBeNull();
      expect(Object.keys(JSON.parse(await fs.promises.readFile(HANDOUT_RECORDS_PATH, 'utf8')))).toEqual(['hermes-agent']);
    });
  });

  describe('getCredentials — preferred backend not running', () => {
    // A preference is a preference, not a veto. `inferenceBackend: "vllm"` with no vLLM process
    // running used to mean "this node has no local inference": the app was handed the dead vLLM URL
    // (or a cloud endpoint) and no chat model, while a healthy Ollama with models pulled sat on the
    // same host and was never even probed.
    beforeEach(() => {
      configurationService.getInferencePreferences.mockReturnValue({
        preferredBackend: 'vllm',
        preferredModel: null,
        preferredEmbeddingModel: null,
        preferredVisionModel: null,
      });
      vllmBackend.getBaseUrl.mockReturnValue('http://host.docker.internal:8000');
      vllmBackend.healthCheck.mockResolvedValue({ running: false, healthy: false, modelsLoaded: [] });
      ollamaBackend.healthCheck.mockResolvedValue({ running: true, healthy: true, modelsLoaded: ['hermes4:70b'] });
      service.invalidateCache();
    });

    it('falls back to the healthy local Ollama rather than to the dead preferred backend', async () => {
      const config = await service.getCredentials('openclaw');

      expect(config.provider).toBe('ollama');
      expect(config.endpointUrl).toBe(`${PROXY_URL}/v1`);
      expect(config.endpointReady).toBe(true);
      expect(config.env.CI_INFERENCE_BACKEND).toBe('ollama');
      // The catalog filter follows the backend type, so the fallback has to move the type as well
      // as the instance — leaving 'vllm' in place matches no curated ollama model and the app ends
      // up with no chat model at all.
      expect(config.chatModelId).toBe('hermes4:70b');
      expect(config.chatModelReady).toBe(true);
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("'vllm'"));
    });

    it('does not hand the app a cloud endpoint when a working local backend is available', async () => {
      cloudFallback.getEnabledProviders.mockReturnValue([
        { provider: 'openai', apiKey: 'sk-operator-key', enabled: true, baseUrl: 'https://api.openai.com/v1', defaultModel: 'gpt-4o' },
      ] as CloudProviderConfig[]);
      service.invalidateCache();

      process.env.CI_HUB_ALLOW_CLOUD_FALLBACK = 'true';
      try {
        const config = await service.getCredentials('openclaw');

        expect(config.provider).toBe('ollama');
        expect(config.env.OPENAI_API_BASE).toBe(`${PROXY_URL}/v1`);
        // The cloud provider stays attached as a secondary when explicitly opted in.
        expect(config.env.CI_CLOUD_OPENAI_API_KEY).toBe('sk-operator-key');
      } finally {
        delete process.env.CI_HUB_ALLOW_CLOUD_FALLBACK;
      }
    });

    it('falls through to cloud only when nothing local is running at all and CI_HUB_ALLOW_CLOUD_FALLBACK=true', async () => {
      ollamaBackend.healthCheck.mockResolvedValue({ running: false, healthy: false, modelsLoaded: [] });
      cloudFallback.getEnabledProviders.mockReturnValue([
        { provider: 'openai', apiKey: 'sk-operator-key', enabled: true, baseUrl: 'https://api.openai.com/v1', defaultModel: 'gpt-4o' },
      ] as CloudProviderConfig[]);
      service.invalidateCache();

      const defaultConfig = await service.getCredentials('openclaw');
      expect(defaultConfig.provider).not.toBe('cloud');

      service.invalidateCache();
      process.env.CI_HUB_ALLOW_CLOUD_FALLBACK = 'true';
      try {
        const config = await service.getCredentials('openclaw');

        expect(config.provider).toBe('cloud');
        expect(config.env.OPENAI_API_BASE).toBe('https://api.openai.com/v1');
      } finally {
        delete process.env.CI_HUB_ALLOW_CLOUD_FALLBACK;
      }
    });
  });

  describe('serializeAsDotenv', () => {
    it('emits KEY=VALUE lines with no quoting for simple values', async () => {
      ollamaBackend.healthCheck.mockResolvedValue({ running: true, healthy: true, modelsLoaded: ['hermes4:70b'] });
      service.invalidateCache();
      const config = await service.getCredentials('openclaw');
      const dotenv = service.serializeAsDotenv(config);

      expect(dotenv).toContain(`OPENAI_API_BASE=${PROXY_URL}/v1`);
      expect(dotenv).toContain('OPENAI_API_KEY=ollama');
      expect(dotenv).toContain('DEFAULT_MODEL=hermes4:70b');
      expect(dotenv).toContain(`OLLAMA_HOST=${PROXY_URL}`);
      expect(dotenv.endsWith('\n')).toBe(true);
    });

    it('quotes values containing whitespace, quotes, or = signs', () => {
      const config = {
        app: 'openclaw' as const,
        apiVersion: 1 as const,
        endpointUrl: '',
        endpointReady: false,
        chatModelId: null,
        embeddingsModelId: null,
        chatModelReady: false,
        provider: 'ollama' as const,
        routedThroughPool: false,
        chatModelServedBy: [],
        chatModelError: null,
        prePull: [],
        env: {
          SIMPLE: 'plain',
          WITH_SPACES: 'foo bar',
          WITH_QUOTE: 'has"quote',
          WITH_EQ: 'a=b',
        },
        managedKeys: ['SIMPLE', 'WITH_SPACES', 'WITH_QUOTE', 'WITH_EQ'],
      };
      const dotenv = service.serializeAsDotenv(config);

      expect(dotenv).toContain('SIMPLE=plain');
      expect(dotenv).toContain('WITH_SPACES="foo bar"');
      expect(dotenv).toContain('WITH_QUOTE="has\\"quote"');
      expect(dotenv).toContain('WITH_EQ="a=b"');
    });
  });

  describe('isSupported', () => {
    it('recognizes supported slugs', () => {
      expect(service.isSupported('hermes-agent')).toBe(true);
      expect(service.isSupported('openclaw')).toBe(true);
    });

    it('rejects unknown slugs', () => {
      expect(service.isSupported('something-else')).toBe(false);
    });

    it('reports endpointReady from ollamaBackend.healthCheck', async () => {
      ollamaBackend.healthCheck.mockResolvedValueOnce({ running: false, healthy: false, modelsLoaded: [] });
      service.invalidateCache();
      const config = await service.getCredentials('openclaw');
      expect(config.endpointReady).toBe(false);
    });

    it('exposes managedKeys covering env keys plus the always-managed num_ctx and error keys', async () => {
      // Default setup has no loaded model, so neither is emitted — but each must still be declared
      // managed so header consumers drop a stale value.
      const config = await service.getCredentials('hermes-agent');
      expect(config.env.HERMES_NUM_CTX).toBeUndefined();
      expect(config.env.HERMES_DEFAULT_MODEL).toBeUndefined();
      expect(config.managedKeys).toContain('HERMES_NUM_CTX');
      for (const k of Object.keys(config.env)) {
        expect(config.managedKeys).toContain(k);
      }
      const expected = [...new Set([...Object.keys(config.env), 'HERMES_NUM_CTX', 'CI_INFERENCE_ERROR', ...cloudProviderManagedKeys()])];
      expect(config.managedKeys.sort()).toEqual(expected.sort());
    });

    it("leaves an app's last model in place when the container starts before Ollama is up", async () => {
      // Declaring DEFAULT_MODEL managed here would make bootstrap-from-hub.sh strip a model that works
      // as soon as Ollama finishes starting, and the app would run with none until its next restart.
      ollamaBackend.healthCheck.mockResolvedValue({ running: false, healthy: false, modelsLoaded: [] });
      service.invalidateCache();

      const config = await service.getCredentials('openclaw');

      expect(config.chatModelId).toBeNull();
      expect(config.managedKeys).not.toContain('DEFAULT_MODEL');
      expect(config.managedKeys).toEqual(expect.arrayContaining(['CI_LLM_NUM_CTX', 'CI_INFERENCE_ERROR']));
    });

    it('strips the stale model once a running backend has judged every installed model unsuitable', async () => {
      const gemma1b = makeCapableLlm('gemma3-1b', 'gemma3:1b', { tools: false, contextWindow: 32000 });
      modelRegistry.getRecommendedModelsForHardware.mockReturnValue([gemma1b]);
      ollamaBackend.healthCheck.mockResolvedValue({ running: true, healthy: true, modelsLoaded: ['gemma3:1b'] });
      service.invalidateCache();

      const config = await service.getCredentials('openclaw');

      expect(config.chatModelId).toBeNull();
      expect(config.chatModelError).toContain('gemma3:1b (no tool calling)');
      expect(config.managedKeys).toContain('DEFAULT_MODEL');
    });

    it('always defaults apiVersion to 1', async () => {
      const config = await service.getCredentials('openclaw');
      expect(config.apiVersion).toBe(1);
    });
  });

  describe('parseApiVersion', () => {
    it('defaults to 1 when undefined', () => {
      expect(service.parseApiVersion(undefined)).toBe(1);
    });
    it('defaults to 1 when empty string', () => {
      expect(service.parseApiVersion('')).toBe(1);
    });
    it('accepts the version 1 literal', () => {
      expect(service.parseApiVersion('1')).toBe(1);
    });
    it('takes the first value of an array (query string repeats)', () => {
      expect(service.parseApiVersion(['1', '99'])).toBe(1);
    });
    it('rejects unknown versions with BadRequestException', () => {
      expect(() => service.parseApiVersion('99')).toThrow(BadRequestException);
    });
    it('rejects non-numeric values', () => {
      expect(() => service.parseApiVersion('latest')).toThrow(BadRequestException);
    });
  });

  describe('caching', () => {
    it('returns the cached value on a second call within TTL without re-querying hardware', async () => {
      // A finished pre-pull empties the cache, so this one stays under way.
      modelPuller.waitForPullCompletion.mockReturnValue(new Promise(() => undefined));
      await service.getCredentials('openclaw');
      const probes = ollamaBackend.healthCheck.mock.calls.length;
      await service.getCredentials('openclaw');
      expect(hardwareInspector.getProfile).toHaveBeenCalledTimes(1);
      expect(ollamaBackend.healthCheck).toHaveBeenCalledTimes(probes);
    });

    it('keeps the cache separate per slug', async () => {
      await service.getCredentials('hermes-agent');
      await service.getCredentials('openclaw');
      expect(hardwareInspector.getProfile).toHaveBeenCalledTimes(2);
    });

    it('invalidateCache() forces a fresh resolve', async () => {
      await service.getCredentials('openclaw');
      service.invalidateCache();
      await service.getCredentials('openclaw');
      expect(hardwareInspector.getProfile).toHaveBeenCalledTimes(2);
    });
  });

  describe('pre-pull', () => {
    it('fires an async pull for the recommended chat model when Ollama is reachable and not yet pulled', async () => {
      await service.getCredentials('openclaw');
      await new Promise((resolve) => setImmediate(resolve));
      expect(modelPuller.startPull).toHaveBeenCalledWith('hermes4-70b', { bestEffort: true });
    });

    it('does not pull when Ollama endpoint is unreachable', async () => {
      ollamaBackend.healthCheck.mockResolvedValueOnce({ running: false, healthy: false, modelsLoaded: [] });
      service.invalidateCache();
      await service.getCredentials('openclaw');
      await new Promise((resolve) => setImmediate(resolve));
      expect(modelPuller.startPull).not.toHaveBeenCalled();
    });

    it('does not pull when the model is already loaded in Ollama (modelsLoaded includes backendModelId)', async () => {
      ollamaBackend.healthCheck.mockResolvedValueOnce({ running: true, healthy: true, modelsLoaded: ['hermes4:70b'] });
      service.invalidateCache();
      const config = await service.getCredentials('openclaw');
      await new Promise((resolve) => setImmediate(resolve));
      expect(config.chatModelReady).toBe(true);
      expect(modelPuller.startPull).not.toHaveBeenCalled();
    });

    // `ollama rm` leaves the registry's entry behind until the Hub restarts. Believed over Ollama's
    // own list, it handed OpenClaw the removed model (every request a 404) and logged it as
    // "already installed on this node".
    it('hands out a model Ollama has, not one the registry still lists after ollama rm', async () => {
      modelRegistry.getTrackedModel.mockImplementation((id) =>
        id === 'hermes4-70b'
          ? ({ catalogId: 'hermes4-70b', backend: 'ollama', backendModelId: 'hermes4:70b', state: 'pulled' } as TrackedModel)
          : undefined,
      );
      ollamaBackend.healthCheck.mockResolvedValue({ running: true, healthy: true, modelsLoaded: ['hermes4:8b'] });
      service.invalidateCache();

      const config = await service.getCredentials('openclaw');
      await new Promise((resolve) => setImmediate(resolve));

      expect(config.env.DEFAULT_MODEL).toBe('hermes4:8b');
      // Nobody chose hermes4-70b. The app runs on hermes4:8b, so the removed model stays removed.
      expect(config.prePull.find((decision) => decision.kind === 'chat')).toMatchObject({ catalogId: 'hermes4-70b', pull: false });
      expect(modelPuller.startPull).not.toHaveBeenCalledWith('hermes4-70b', expect.anything());
    });

    // No substitute download comes along to make this true later, so the tag Ollama lists has to.
    it('reports a tag the operator named and Ollama lists as ready without pulling a substitute', async () => {
      configurationService.getInferencePreferences.mockReturnValue({
        preferredBackend: 'ollama',
        preferredModel: 'qwen3:32b-q6_K',
        preferredEmbeddingModel: null,
        preferredVisionModel: null,
      } as never);
      ollamaBackend.healthCheck.mockResolvedValue({ running: true, healthy: true, modelsLoaded: ['qwen3:32b-q6_K'] });
      service.invalidateCache();

      const config = await service.getCredentials('openclaw');
      await new Promise((resolve) => setImmediate(resolve));

      expect(config.env.DEFAULT_MODEL).toBe('qwen3:32b-q6_K');
      expect(config.chatModelReady).toBe(true);
      expect(config.prePull.find((decision) => decision.kind === 'chat')).toMatchObject({ catalogId: 'hermes4-70b', pull: false });
      expect(modelPuller.startPull).not.toHaveBeenCalled();
    });

    // #2538: a preferred gemma3-270m fails OpenClaw, so the recommender named MiniMax M2 230B and the
    // Hub pulled 56 GB of it, while the same resolve handed OpenClaw the qwen3.6:35b Ollama already had.
    describe('when the preferred model does not suit the app', () => {
      const minimax = makeCapableLlm('minimax-m2-community-230b', 'gabegoodhart/minimax-m2:230b', {
        tools: true,
        contextWindow: 196608,
        diskMb: 53759,
      });
      const qwen = makeCapableLlm('qwen3-6-35b', 'qwen3.6:35b', { tools: true, contextWindow: 262144, diskMb: 21573 });
      const gemma12b = makeCapableLlm('gemma4-12b', 'gemma4:12b', { tools: true, contextWindow: 256000, diskMb: 7650 });
      const gemma270m = makeCapableLlm('gemma3-270m', 'gemma3:270m', { tools: false, contextWindow: 32768, diskMb: 292 });
      // Off the recommended list, so the setup wizard shows it under Other Models.
      const coder = makeCapableLlm('qwen3-coder-30b', 'qwen3-coder:30b', { tools: true, contextWindow: 262144, diskMb: 18556 });
      const prefer = (preferredModel: string | null) =>
        configurationService.getInferencePreferences.mockReturnValue({
          preferredBackend: 'ollama',
          preferredModel,
          preferredEmbeddingModel: null,
          preferredVisionModel: null,
        } as never);

      beforeEach(() => {
        modelRegistry.getRecommendedModelsForHardware.mockReturnValue([minimax, qwen, gemma12b, gemma270m]);
        modelRegistry.getModelsForHardware.mockReturnValue([gemma270m, gemma12b, coder, qwen, minimax]);
        modelRegistry.getCuratedModel.mockImplementation((id) => [minimax, qwen, gemma12b, gemma270m, coder].find((model) => model.id === id));
        service.invalidateCache();
      });

      it('does not pull a substitute when the app already runs on a model this node has', async () => {
        prefer('gemma3-270m');
        ollamaBackend.healthCheck.mockResolvedValue({ running: true, healthy: true, modelsLoaded: ['gemma3:270m', 'qwen3.6:35b'] });

        const config = await service.getCredentials('openclaw');
        await new Promise((resolve) => setImmediate(resolve));

        expect(config.env.DEFAULT_MODEL).toBe('qwen3.6:35b');
        expect(config.chatModelReady).toBe(true);
        expect(config.prePull.find((d) => d.kind === 'chat')).toEqual({
          kind: 'chat',
          catalogId: 'qwen3-6-35b',
          pull: false,
          reason: 'already installed on this node',
        });
        expect(modelPuller.startPull).not.toHaveBeenCalled();
      });

      // The top suitable model was MiniMax M2 230B: 52.5 GB downloaded for OpenClaw with nothing on
      // screen saying so. The setup wizard now names the smallest one with its size. That is the one the Hub pulls.
      it('pulls the smallest suitable recommendation when no model on this node suits the app', async () => {
        prefer('gemma3-270m');
        ollamaBackend.healthCheck.mockResolvedValue({ running: true, healthy: true, modelsLoaded: ['gemma3:270m'] });

        const config = await service.getCredentials('openclaw');
        await new Promise((resolve) => setImmediate(resolve));

        expect(config.chatModelId).toBeNull();
        expect(config.prePull.find((d) => d.kind === 'chat')).toMatchObject({ catalogId: 'gemma4-12b', pull: true });
        expect(modelPuller.startPull).toHaveBeenCalledWith('gemma4-12b', { bestEffort: true });
        expect(modelPuller.startPull).not.toHaveBeenCalledWith('minimax-m2-community-230b', expect.anything());
      });

      it('pulls the smallest suitable recommendation with no model chosen and none here the app can use', async () => {
        prefer(null);
        ollamaBackend.healthCheck.mockResolvedValue({ running: true, healthy: true, modelsLoaded: ['gemma3:270m'] });

        const config = await service.getCredentials('hermes-agent');
        await new Promise((resolve) => setImmediate(resolve));

        expect(config.prePull.find((d) => d.kind === 'chat')).toMatchObject({ catalogId: 'gemma4-12b', pull: true });
        expect(modelPuller.startPull).toHaveBeenCalledWith('gemma4-12b', { bestEffort: true });
      });

      // On a card the container runtime cannot reach yet the wizard lists models for a higher tier. The
      // model it names as the download has to be the one the Hub pulls.
      it("pulls the smallest model of the wizard's list, read at the onboarding tier", async () => {
        prefer('gemma3-270m');
        hardwareInspector.getProfile.mockResolvedValue({
          ...baseProfile,
          gpu: {
            available: true,
            vendor: 'nvidia',
            model: 'RTX 3080 Mobile',
            vramMb: 8192,
            unifiedMemory: false,
            driverVersion: '580',
            runtimeAvailable: false,
          },
          tier: 'cpu-only',
        });
        hardwareInspector.computeTier.mockReturnValue('medium');
        modelRegistry.getRecommendedModelsForHardware.mockImplementation((tier) =>
          tier === 'medium' ? [qwen, gemma12b, gemma270m] : [qwen, gemma270m],
        );
        ollamaBackend.healthCheck.mockResolvedValue({ running: true, healthy: true, modelsLoaded: ['gemma3:270m'] });

        const config = await service.getCredentials('openclaw');
        await new Promise((resolve) => setImmediate(resolve));

        expect(config.prePull.find((d) => d.kind === 'chat')).toMatchObject({ catalogId: 'gemma4-12b', pull: true });
      });

      // The wizard names the ticked model highest on its own list (`agentModelPlan`). On this card the
      // Hub's own list leaves Gemma 4 12B out, and catalog order alone put Qwen3 Coder first.
      it('waits for the downloading model the wizard ranks highest, read at the onboarding tier', async () => {
        prefer('gemma3-270m');
        hardwareInspector.getProfile.mockResolvedValue({
          ...baseProfile,
          gpu: {
            available: true,
            vendor: 'nvidia',
            model: 'RTX 3080 Mobile',
            vramMb: 8192,
            unifiedMemory: false,
            driverVersion: '580',
            runtimeAvailable: false,
          },
          tier: 'cpu-only',
        });
        hardwareInspector.computeTier.mockReturnValue('medium');
        modelRegistry.getRecommendedModelsForHardware.mockImplementation((tier) =>
          tier === 'medium' ? [qwen, gemma12b, gemma270m] : [qwen, gemma270m],
        );
        modelRegistry.getModelsForHardware.mockReturnValue([gemma270m, coder, gemma12b, qwen, minimax]);
        ollamaBackend.healthCheck.mockResolvedValue({ running: true, healthy: true, modelsLoaded: ['gemma3:270m'] });
        modelPuller.isPullPending.mockImplementation((id) => id === 'qwen3-coder-30b' || id === 'gemma4-12b');
        modelPuller.startPull.mockResolvedValue({ catalogId: 'gemma4-12b', status: 'in_progress' });

        const config = await service.getCredentials('openclaw');
        await new Promise((resolve) => setImmediate(resolve));

        expect(config.prePull.find((d) => d.kind === 'chat')).toMatchObject({ catalogId: 'gemma4-12b', pull: true });
      });

      it('hands out a model ticked under Other Models that this node has and pulls nothing', async () => {
        prefer('gemma3-270m');
        ollamaBackend.healthCheck.mockResolvedValue({ running: true, healthy: true, modelsLoaded: ['gemma3:270m', 'qwen3-coder:30b'] });

        const config = await service.getCredentials('openclaw');
        await new Promise((resolve) => setImmediate(resolve));

        expect(config.env.DEFAULT_MODEL).toBe('qwen3-coder:30b');
        expect(config.chatModelReady).toBe(true);
        expect(config.prePull.find((d) => d.kind === 'chat')).toMatchObject({ catalogId: 'qwen3-coder-30b', pull: false });
        expect(modelPuller.startPull).not.toHaveBeenCalled();
      });

      it('points the pre-pull at a model ticked under Other Models while it downloads', async () => {
        prefer('gemma3-270m');
        ollamaBackend.healthCheck.mockResolvedValue({ running: true, healthy: true, modelsLoaded: ['gemma3:270m'] });
        modelPuller.isPullPending.mockImplementation((id) => id === 'qwen3-coder-30b');
        modelPuller.startPull.mockResolvedValue({ catalogId: 'qwen3-coder-30b', status: 'in_progress' });

        const config = await service.getCredentials('openclaw');
        await new Promise((resolve) => setImmediate(resolve));

        expect(config.prePull.find((d) => d.kind === 'chat')).toMatchObject({ catalogId: 'qwen3-coder-30b', pull: true });
        expect(modelPuller.startPull).toHaveBeenCalledTimes(1);
        expect(modelPuller.startPull).toHaveBeenCalledWith('qwen3-coder-30b', { bestEffort: true });
      });

      it('points the pre-pull at a suitable model already downloading, not at the top of the list', async () => {
        prefer('gemma3-270m');
        ollamaBackend.healthCheck.mockResolvedValue({ running: true, healthy: true, modelsLoaded: ['gemma3:270m'] });
        modelPuller.isPullPending.mockImplementation((id) => id === 'qwen3-6-35b');
        modelPuller.startPull.mockResolvedValue({ catalogId: 'qwen3-6-35b', status: 'in_progress' });

        const config = await service.getCredentials('openclaw');
        await new Promise((resolve) => setImmediate(resolve));

        expect(config.prePull.find((d) => d.kind === 'chat')).toMatchObject({ catalogId: 'qwen3-6-35b', pull: true });
        expect(modelPuller.startPull).not.toHaveBeenCalledWith('minimax-m2-community-230b', expect.anything());
      });

      it('keeps the top suitable model when this node has it, whatever else is downloading', async () => {
        prefer('gemma3-270m');
        ollamaBackend.healthCheck.mockResolvedValue({
          running: true,
          healthy: true,
          modelsLoaded: ['gemma3:270m', 'gabegoodhart/minimax-m2:230b'],
        });
        modelPuller.isPullPending.mockImplementation((id) => id === 'qwen3-6-35b');

        const config = await service.getCredentials('openclaw');
        await new Promise((resolve) => setImmediate(resolve));

        expect(config.env.DEFAULT_MODEL).toBe('gabegoodhart/minimax-m2:230b');
        expect(config.chatModelReady).toBe(true);
        expect(config.prePull.find((d) => d.kind === 'chat')).toMatchObject({
          catalogId: 'minimax-m2-community-230b',
          pull: false,
          reason: 'already installed on this node',
        });
      });

      it('still pulls the preferred model while the app runs on another one meanwhile', async () => {
        prefer('minimax-m2-community-230b');
        ollamaBackend.healthCheck.mockResolvedValue({ running: true, healthy: true, modelsLoaded: ['qwen3.6:35b'] });

        const config = await service.getCredentials('openclaw');
        await new Promise((resolve) => setImmediate(resolve));

        expect(config.env.DEFAULT_MODEL).toBe('qwen3.6:35b');
        expect(config.prePull.find((d) => d.kind === 'chat')).toMatchObject({ catalogId: 'minimax-m2-community-230b', pull: true });
        expect(modelPuller.startPull).toHaveBeenCalledWith('minimax-m2-community-230b', { bestEffort: true });
      });
    });

    it('still counts a model the registry has as pulled while Ollama cannot be asked', async () => {
      modelRegistry.getTrackedModel.mockReturnValue({
        catalogId: 'hermes4-70b',
        backend: 'ollama',
        backendModelId: 'hermes4:70b',
        state: 'pulled',
      } as TrackedModel);
      ollamaBackend.healthCheck.mockResolvedValue({ running: false, healthy: false, modelsLoaded: [] });
      service.invalidateCache();

      const config = await service.getCredentials('openclaw');

      expect(config.chatModelId).toBe('hermes4:70b');
      expect(config.chatModelReady).toBe(true);
    });

    it('de-dupes concurrent pre-pull requests for the same model via startPull in_progress', async () => {
      modelPuller.startPull
        .mockResolvedValueOnce({ catalogId: 'hermes4-70b', status: 'queued' })
        .mockResolvedValueOnce({ catalogId: 'hermes4-70b', status: 'in_progress' });
      await service.getCredentials('openclaw');
      service.invalidateCache();
      await service.getCredentials('openclaw');
      await new Promise((resolve) => setImmediate(resolve));
      expect(modelPuller.startPull).toHaveBeenCalledTimes(2);
    });

    it('still pre-pulls local chat models when cloud providers are also configured', async () => {
      cloudFallback.getEnabledProviders.mockReturnValue([
        { provider: 'openai', apiKey: 'sk-test', enabled: true, defaultModel: 'gpt-4o', baseUrl: 'https://api.openai.com/v1' },
      ] as CloudProviderConfig[]);
      service.invalidateCache();
      await service.getCredentials('openclaw');
      await new Promise((resolve) => setImmediate(resolve));
      expect(modelPuller.startPull).toHaveBeenCalledWith('hermes4-70b', { bestEffort: true });
    });

    it('skips pre-pull when startPull reports blocked download', async () => {
      modelPuller.startPull.mockResolvedValueOnce({
        catalogId: 'hermes4-70b',
        status: 'skipped',
        reason: 'Not enough disk',
      });
      service.invalidateCache();
      await service.getCredentials('openclaw');
      await new Promise((resolve) => setImmediate(resolve));
      expect(modelPuller.startPull).toHaveBeenCalledWith('hermes4-70b', { bestEffort: true });
    });
  });
});
