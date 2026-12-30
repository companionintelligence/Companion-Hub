import { Test, type TestingModule } from '@nestjs/testing';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { mock, type MockProxy } from 'vitest-mock-extended';
import axios from 'axios';
import { LoggerService } from '@/core/logger/logger.service';
import { ConfigurationService } from '@/core/config/configuration.service';
import { InferenceEnvResolver } from '../inference-env-resolver';
import { ModelRegistryService } from '../model-registry.service';
import { HardwareInspectorService } from '../hardware-inspector.service';
import { InferenceBackendRegistry } from '../backends/backend-registry';
import { OllamaBackend } from '../backends/ollama.backend';
import { VllmBackend } from '../backends/vllm.backend';
import { LemonadeBackend } from '../backends/lemonade.backend';
import { OmlxBackend } from '../backends/omlx.backend';
import { CloudFallbackService } from '../cloud-fallback.service';
import { InferenceEndpointService } from '../inference-endpoint.service';
import { KeptChatModelsService } from '../kept-chat-models.service';
import { HubPoolPeerService } from '@/modules/hub-pool/hub-pool-peer.service';
import type { CloudProviderConfig, CuratedModel, HardwareProfile, InferenceBackendType, TrackedModel } from '@ci-hub/common/types';
import type { HubPoolPeer } from '@/core/database/drizzle/types';

const OLLAMA_BASE_URL = 'http://host.docker.internal:11434';

const makeLlm = (id: string, backendModelId: string, vision = false, backend = 'ollama'): CuratedModel =>
  ({
    id,
    backend,
    backendModelId,
    modality: 'llm',
    purpose: 'general',
    displayName: id,
    description: '',
    requirements: {
      minVramMb: 0,
      recommendedVramMb: 0,
      minRamMb: 0,
      diskMb: 0,
      gpuVendors: ['nvidia', 'cpu'],
      npuRequired: false,
      minTier: 'cpu-only',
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
    metadata: {
      capabilities: {
        vision,
      },
    },
    tiers: { high: 'recommended', medium: 'available', low: 'available', cpuOnly: 'available' },
  }) as unknown as CuratedModel;

const makeCapableLlm = (id: string, backendModelId: string, options: { tools: boolean; contextWindow: number }): CuratedModel => {
  const base = makeLlm(id, backendModelId);
  return {
    ...base,
    runtime: { ...base.runtime, contextWindow: options.contextWindow },
    metadata: { capabilities: { tools: options.tools } },
  } as CuratedModel;
};

const POOL_DIRECTIONS_ON = { outbound: { enabled: true, disabledBy: null }, inbound: { enabled: true, disabledBy: null } };

const makePeer = (name: string, modelsLoaded: string[], capabilities: Record<string, unknown> = {}): HubPoolPeer =>
  ({
    id: `peer-${name}`,
    nodeFqdn: `${name}.tailnet.ts.net`,
    displayName: name,
    status: 'connected',
    enabled: true,
    lastCapabilities: { hardwareTier: 'high', backends: [{ type: 'ollama', healthy: true, modelsLoaded }], ...capabilities },
  }) as unknown as HubPoolPeer;

const makeEmbedding = (id: string, backendModelId: string, backend: CuratedModel['backend'] = 'ollama'): CuratedModel =>
  ({
    id,
    backend,
    backendModelId,
    modality: 'embedding',
    purpose: 'general',
    displayName: id,
    description: '',
    requirements: {
      minVramMb: 0,
      recommendedVramMb: 0,
      minRamMb: 0,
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
    tiers: { high: 'recommended', medium: 'available', low: 'available', cpuOnly: 'available' },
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

describe('InferenceEnvResolver', () => {
  let service: InferenceEnvResolver;
  let config: MockProxy<ConfigurationService>;
  let logger: MockProxy<LoggerService>;
  let modelRegistry: MockProxy<ModelRegistryService>;
  let hardwareInspector: MockProxy<HardwareInspectorService>;
  let ollamaBackend: MockProxy<OllamaBackend>;
  let vllmBackend: MockProxy<VllmBackend>;
  let lemonadeBackend: MockProxy<LemonadeBackend>;
  let omlxBackend: MockProxy<OmlxBackend>;
  let cloudFallback: MockProxy<CloudFallbackService>;
  let hubPoolPeerService: MockProxy<HubPoolPeerService>;
  let kept: KeptChatModelsService;

  beforeEach(async () => {
    config = mock<ConfigurationService>();
    logger = mock<LoggerService>();
    modelRegistry = mock<ModelRegistryService>();
    hardwareInspector = mock<HardwareInspectorService>();
    ollamaBackend = mock<OllamaBackend>();
    vllmBackend = mock<VllmBackend>();
    lemonadeBackend = mock<LemonadeBackend>();
    omlxBackend = mock<OmlxBackend>();
    cloudFallback = mock<CloudFallbackService>();
    hubPoolPeerService = mock<HubPoolPeerService>();
    kept = new KeptChatModelsService(config);
    // No connected peers by default — every existing test asserts the pre-pooling env shape, so
    // the pool override must be a no-op unless a test opts in explicitly. The always-on routing
    // switch is pinned OFF here for the same reason; its own cases below turn it back on.
    hubPoolPeerService.hasConnectedPeers.mockResolvedValue(false);
    config.getHubPoolPreferences.mockReturnValue({ poolRouteAppsAlways: false } as never);

    config.getInferencePreferences.mockReturnValue({
      preferredBackend: null,
      preferredModel: null,
      preferredEmbeddingModel: null,
      preferredVisionModel: null,
      maxNumCtx: null,
    } as never);
    hardwareInspector.getProfile.mockResolvedValue(baseProfile);
    ollamaBackend.healthCheck.mockResolvedValue({ running: true, healthy: true, modelsLoaded: [] });
    ollamaBackend.getBaseUrl.mockReturnValue(OLLAMA_BASE_URL);
    cloudFallback.getEnabledProviders.mockReturnValue([]);
    modelRegistry.getRecommendedModelsForHardware.mockReturnValue([makeLlm('hermes4-70b', 'hermes4:70b')]);
    modelRegistry.getRecommendedEmbeddingModel.mockReturnValue(makeEmbedding('nomic-embed-text', 'nomic-embed-text'));
    modelRegistry.getRecommendedVisionModel.mockReturnValue(makeLlm('gemma4-27b', 'gemma4:27b', true));
    modelRegistry.getCuratedModel.mockImplementation((id) => {
      if (id === 'preferred-llm') return makeLlm('preferred-llm', 'preferred:latest');
      if (id === 'preferred-embed') return makeEmbedding('preferred-embed', 'preferred-embed:latest');
      if (id === 'vision-capable') return makeLlm('vision-capable', 'vision:latest', true);
      if (id === 'not-vision') return makeLlm('not-vision', 'text-only:latest');
      return undefined;
    });

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        InferenceEnvResolver,
        { provide: LoggerService, useValue: logger },
        { provide: ConfigurationService, useValue: config },
        { provide: ModelRegistryService, useValue: modelRegistry },
        { provide: HardwareInspectorService, useValue: hardwareInspector },
        { provide: OllamaBackend, useValue: ollamaBackend },
        { provide: VllmBackend, useValue: vllmBackend },
        { provide: LemonadeBackend, useValue: lemonadeBackend },
        { provide: OmlxBackend, useValue: omlxBackend },
        InferenceBackendRegistry,
        { provide: CloudFallbackService, useValue: cloudFallback },
        { provide: HubPoolPeerService, useValue: hubPoolPeerService },
        // The real endpoint helper, not a mock: it is the shared code this resolver and
        // AppCredentialsService both delegate to, so stubbing it would stop these tests from
        // covering the backend/pool decisions at all.
        InferenceEndpointService,
        { provide: KeptChatModelsService, useFactory: () => kept },
      ],
    }).compile();

    service = module.get(InferenceEnvResolver);
  });

  it('returns local Ollama variables when Ollama is reachable', async () => {
    const env = await service.resolve();

    expect(env).toEqual({
      CI_LLM_BASE_URL: `${OLLAMA_BASE_URL}/v1`,
      CI_LLM_API_KEY: 'ollama',
      CI_CHAT_MODEL: 'hermes4:70b',
      // Nothing smaller is installed beside it, so background calls go to the chat model too.
      CI_UTILITY_MODEL: 'hermes4:70b',
      CI_EMBEDDING_MODEL: 'nomic-embed-text',
      CI_VISION_MODEL: 'gemma4:27b',
      OLLAMA_HOST: OLLAMA_BASE_URL,
      CI_OLLAMA_EMBED_HOST: OLLAMA_BASE_URL,
      CI_EMBEDDING_BASE_URL: `${OLLAMA_BASE_URL}/v1`,
      // 24576 MB inference budget, zero-footprint test model, 131072 window → top tier.
      CI_LLM_NUM_CTX: '65536',
      CI_INFERENCE_BACKEND: 'ollama',
    });
  });

  describe('the model for images', () => {
    /** The app chats with `id`, and the tier's best for images is gemma4:27b. */
    const resolveWith = async (options: { chatSeesImages: boolean; installed: string[] }) => {
      modelRegistry.getRecommendedModelsForHardware.mockReturnValue([makeLlm('chat', 'chat:4b', options.chatSeesImages)]);
      ollamaBackend.healthCheck.mockResolvedValue({ running: true, healthy: true, modelsLoaded: options.installed });
      const env = await service.resolve();
      expect(env.CI_CHAT_MODEL).toBe('chat:4b');
      return env.CI_VISION_MODEL;
    };

    // A 16 GB laptop chats with a 4B model and was told to use a 12B one for images, which it did not have.
    it('is the chat model when that sees images and the recommended one is not on this computer', async () => {
      expect(await resolveWith({ chatSeesImages: true, installed: ['chat:4b'] })).toBe('chat:4b');
    });

    it('is the recommended one once this computer has it', async () => {
      expect(await resolveWith({ chatSeesImages: true, installed: ['chat:4b', 'gemma4:27b'] })).toBe('gemma4:27b');
    });

    it('is the recommended one when the chat model sees no images', async () => {
      expect(await resolveWith({ chatSeesImages: false, installed: ['chat:4b'] })).toBe('gemma4:27b');
    });
  });

  it('emits a hardware-aware num_ctx scaled to the inference memory budget', async () => {
    hardwareInspector.getProfile.mockResolvedValue(cardOf(4096));

    const env = await service.resolve();

    // 4096 MB budget → 16384 tier (model window 131072 does not cap it).
    expect(env.CI_LLM_NUM_CTX).toBe('16384');
  });

  it('raises num_ctx to an app-specific minContextLength floor when given', async () => {
    // 4096 MB budget → 16384 tier, but the caller (e.g. hermes-agent) requires 64K.
    hardwareInspector.getProfile.mockResolvedValue(cardOf(4096));

    const env = await service.resolve({ minContextLength: 64_000 });

    // Floored up to 64000 (model window 131072 leaves room).
    expect(env.CI_LLM_NUM_CTX).toBe('64000');
  });

  it('does not apply any floor when minContextLength is omitted (default behavior)', async () => {
    hardwareInspector.getProfile.mockResolvedValue(cardOf(4096));

    const env = await service.resolve();

    expect(env.CI_LLM_NUM_CTX).toBe('16384');
  });

  it('omits all inference variables when Ollama is unavailable and no cloud provider is configured', async () => {
    ollamaBackend.healthCheck.mockResolvedValueOnce({ running: false, healthy: false, modelsLoaded: [] });

    const env = await service.resolve();

    expect(env).toEqual({});
    expect(ollamaBackend.getBaseUrl).not.toHaveBeenCalled();
    expect(hardwareInspector.getProfile).not.toHaveBeenCalled();
    expect(modelRegistry.getRecommendedModelsForHardware).not.toHaveBeenCalled();
  });

  it('uses the first cloud provider as primary when the local backend is unavailable', async () => {
    const provider: CloudProviderConfig = {
      provider: 'openai',
      enabled: true,
      apiKey: 'sk-test',
      baseUrl: 'https://api.openai.com/v1',
      defaultModel: 'gpt-4o',
    };
    ollamaBackend.healthCheck.mockResolvedValue({ running: false, healthy: false, modelsLoaded: [] });
    cloudFallback.getEnabledProviders.mockReturnValue([provider]);

    // Fail-closed by default when CI_HUB_ALLOW_CLOUD_FALLBACK is not 'true'
    expect(await service.resolve({ cloudKeyProviders: ['openai'] })).toEqual({});

    process.env.CI_HUB_ALLOW_CLOUD_FALLBACK = 'true';
    try {
      const env = await service.resolve({ cloudKeyProviders: ['openai', 'anthropic'] });

      expect(env).toMatchObject({
        CI_LLM_BASE_URL: 'https://api.openai.com/v1',
        CI_LLM_API_KEY: 'sk-test',
        CI_CHAT_MODEL: 'gpt-4o',
        CI_INFERENCE_BACKEND: 'cloud',
      });
      expect(env.cloudProviderEnv).toEqual({
        CI_CLOUD_OPENAI_API_KEY: 'sk-test',
        CI_CLOUD_OPENAI_BASE_URL: 'https://api.openai.com/v1',
        CI_CLOUD_OPENAI_MODEL: 'gpt-4o',
      });
      expect(env.CI_EMBEDDING_MODEL).toBeUndefined();
      expect(env.OLLAMA_HOST).toBeUndefined();
    } finally {
      delete process.env.CI_HUB_ALLOW_CLOUD_FALLBACK;
    }
  });

  it('keeps the local backend as primary and attaches every cloud provider', async () => {
    const provider: CloudProviderConfig = {
      provider: 'anthropic',
      enabled: true,
      apiKey: 'sk-ant',
      baseUrl: 'https://api.anthropic.com/v1',
      defaultModel: 'claude-opus-4',
    };
    cloudFallback.getEnabledProviders.mockReturnValue([provider]);

    process.env.CI_HUB_ALLOW_CLOUD_FALLBACK = 'true';
    try {
      const env = await service.resolve({ cloudKeyProviders: ['openai', 'anthropic'] });

      expect(env.CI_INFERENCE_BACKEND).toBe('ollama');
      expect(env.CI_LLM_API_KEY).toBe('ollama');
      expect(env.cloudProviderEnv).toEqual({
        CI_CLOUD_ANTHROPIC_API_KEY: 'sk-ant',
        CI_CLOUD_ANTHROPIC_BASE_URL: 'https://api.anthropic.com/v1',
        CI_CLOUD_ANTHROPIC_MODEL: 'claude-opus-4',
        ANTHROPIC_API_KEY: 'sk-ant',
      });
    } finally {
      delete process.env.CI_HUB_ALLOW_CLOUD_FALLBACK;
    }
  });

  describe('an app that may not have the saved cloud keys', () => {
    const openai: CloudProviderConfig = {
      provider: 'openai',
      enabled: true,
      apiKey: 'sk-oai-secret',
      baseUrl: 'https://api.openai.com/v1',
      defaultModel: 'gpt-4o',
    };
    const anthropic: CloudProviderConfig = {
      provider: 'anthropic',
      enabled: true,
      apiKey: 'sk-ant-secret',
      baseUrl: 'https://api.anthropic.com/v1',
      defaultModel: 'claude-opus-4',
    };

    beforeEach(() => {
      process.env.CI_HUB_ALLOW_CLOUD_FALLBACK = 'true';
      cloudFallback.getEnabledProviders.mockReturnValue([openai, anthropic]);
    });
    afterEach(() => {
      delete process.env.CI_HUB_ALLOW_CLOUD_FALLBACK;
    });

    it('gets local AI and no key when it asks for none', async () => {
      const env = await service.resolve({ appSlug: 'open-webui' });

      expect(env.CI_INFERENCE_BACKEND).toBe('ollama');
      expect(env.cloudProviderEnv).toBeUndefined();
      expect(JSON.stringify(env)).not.toContain('secret');
    });

    it('is not pointed at a cloud provider, key and all, while local AI is down', async () => {
      ollamaBackend.healthCheck.mockResolvedValue({ running: false, healthy: false, modelsLoaded: [] });

      expect(await service.resolve({ appSlug: 'open-webui' })).toEqual({});
    });

    it('gets only the provider it asks for, also as its main one while local AI is down', async () => {
      const up = await service.resolve({ cloudKeyProviders: ['anthropic'] });
      expect(up.cloudProviderEnv).toMatchObject({ CI_CLOUD_ANTHROPIC_API_KEY: 'sk-ant-secret' });
      expect(JSON.stringify(up)).not.toContain('sk-oai');

      ollamaBackend.healthCheck.mockResolvedValue({ running: false, healthy: false, modelsLoaded: [] });
      const down = await service.resolve({ cloudKeyProviders: ['anthropic'] });
      expect(down).toMatchObject({ CI_INFERENCE_BACKEND: 'cloud', CI_LLM_API_KEY: 'sk-ant-secret' });
      expect(JSON.stringify(down)).not.toContain('sk-oai');
    });
  });

  it('prefers an installed recommended model over an unpulled higher-ranked one', async () => {
    modelRegistry.getRecommendedModelsForHardware.mockReturnValue([makeLlm('hermes4-70b', 'hermes4:70b'), makeLlm('gemma4-31b', 'gemma4:31b')]);
    ollamaBackend.healthCheck.mockResolvedValue({ running: true, healthy: true, modelsLoaded: ['gemma4:31b'] });

    const env = await service.resolve();

    expect(env.CI_CHAT_MODEL).toBe('gemma4:31b');
  });

  // `ollama rm` leaves the registry's entry behind until the Hub restarts, and app.env named the
  // removed model.
  it('names a model Ollama has, not one the registry still lists after ollama rm', async () => {
    modelRegistry.getRecommendedModelsForHardware.mockReturnValue([makeLlm('hermes4-70b', 'hermes4:70b'), makeLlm('gemma4-31b', 'gemma4:31b')]);
    modelRegistry.getTrackedModel.mockImplementation((id) =>
      id === 'hermes4-70b'
        ? ({ catalogId: 'hermes4-70b', backend: 'ollama', backendModelId: 'hermes4:70b', state: 'pulled' } as TrackedModel)
        : undefined,
    );
    ollamaBackend.healthCheck.mockResolvedValue({ running: true, healthy: true, modelsLoaded: ['gemma4:31b'] });

    const env = await service.resolve();

    expect(env.CI_CHAT_MODEL).toBe('gemma4:31b');
  });

  it('falls back from an unpulled preferred model to an installed recommended one', async () => {
    config.getInferencePreferences.mockReturnValue({
      preferredBackend: null,
      preferredModel: 'preferred-llm',
      preferredEmbeddingModel: null,
      preferredVisionModel: null,
    });
    modelRegistry.getRecommendedModelsForHardware.mockReturnValue([makeLlm('hermes4-70b', 'hermes4:70b'), makeLlm('gemma4-31b', 'gemma4:31b')]);
    ollamaBackend.healthCheck.mockResolvedValue({ running: true, healthy: true, modelsLoaded: ['gemma4:31b'] });

    const env = await service.resolve();

    expect(env.CI_CHAT_MODEL).toBe('gemma4:31b');
  });

  it('uses the preferred model when it is installed', async () => {
    config.getInferencePreferences.mockReturnValue({
      preferredBackend: null,
      preferredModel: 'preferred-llm',
      preferredEmbeddingModel: null,
      preferredVisionModel: null,
    });
    modelRegistry.getRecommendedModelsForHardware.mockReturnValue([makeLlm('hermes4-70b', 'hermes4:70b')]);
    ollamaBackend.healthCheck.mockResolvedValue({ running: true, healthy: true, modelsLoaded: ['preferred:latest', 'hermes4:70b'] });

    const env = await service.resolve();

    expect(env.CI_CHAT_MODEL).toBe('preferred:latest');
  });

  it('passes OMLX_API_KEY, never the saved main key, to apps using oMLX', async () => {
    const savedOmlxKey = process.env.OMLX_API_KEY;
    process.env.OMLX_API_KEY = 'managed-omlx-key';
    onTestFinished(() => {
      if (savedOmlxKey === undefined) delete process.env.OMLX_API_KEY;
      else process.env.OMLX_API_KEY = savedOmlxKey;
    });
    const omlxModel = makeLlm('qwen-omlx', 'mlx-community/Qwen3-8B-4bit', false, 'omlx');
    config.getInferencePreferences.mockReturnValue({
      preferredBackend: 'omlx',
      preferredModel: null,
      preferredEmbeddingModel: null,
      preferredVisionModel: null,
    });
    omlxBackend.getBaseUrl.mockReturnValue('http://host.docker.internal:8000');
    omlxBackend.getApiKey.mockReturnValue('saved-main-key');
    omlxBackend.healthCheck.mockResolvedValue({ running: true, healthy: true, modelsLoaded: ['Qwen3-8B-4bit'] });
    modelRegistry.getRecommendedModelsForHardware.mockReturnValue([omlxModel]);
    modelRegistry.getRecommendedVisionModel.mockReturnValue(undefined);

    const env = await service.resolve();

    expect(env.CI_LLM_API_KEY).toBe('managed-omlx-key');
    expect(JSON.stringify(env)).not.toContain('saved-main-key');

    // Through this Hub's proxy the same app gets the placeholder: the proxy authenticates apps by
    // origin, so OMLX_API_KEY would only be copied into the container.
    config.getHubPoolPreferences.mockReturnValue({ poolRouteAppsAlways: true } as never);
    const pooled = await service.resolve();
    expect(pooled.CI_LLM_BASE_URL).toMatch(/\/api\/inference\/pool\/v1$/);
    expect(pooled.CI_LLM_API_KEY).toBe('omlx');
  });

  // oMLX does not list the catalog's `mlx-community/<name>` (0.7.3.dev1, measured on /v1/models): a model directory is
  // listed by its own name, the Hugging Face cache by `<org>--<name>`, the one name the cache answers to.
  describe('chat model on oMLX', () => {
    // Sized so the smaller one is a utility model beside the bigger chat model (`pickUtilityModel`).
    const sized = (model: CuratedModel, recommendedVramMb: number, parameterScale: number): CuratedModel =>
      ({ ...model, parameterScale, requirements: { ...model.requirements, recommendedVramMb } }) as CuratedModel;
    const qwen = sized(makeLlm('qwen-omlx', 'mlx-community/Qwen3-8B-4bit', false, 'omlx'), 5000, 8);
    const llama = sized(makeLlm('llama-omlx', 'mlx-community/Llama-3.2-3B-Instruct-4bit', false, 'omlx'), 2000, 3);

    beforeEach(() => {
      config.getInferencePreferences.mockReturnValue({
        preferredBackend: 'omlx',
        preferredModel: 'qwen-omlx',
        preferredEmbeddingModel: null,
        preferredVisionModel: null,
      });
      omlxBackend.getBaseUrl.mockReturnValue('http://host.docker.internal:8000');
      modelRegistry.getCuratedModel.mockImplementation((id) => [qwen, llama].find((model) => model.id === id));
      modelRegistry.getCatalog.mockReturnValue([llama, qwen]);
      modelRegistry.getRecommendedModelsForHardware.mockReturnValue([llama, qwen]);
      modelRegistry.getRecommendedVisionModel.mockReturnValue(undefined);
    });

    it.each([
      ['a model directory', 'Qwen3-8B-4bit'],
      ['the Hugging Face cache', 'mlx-community--Qwen3-8B-4bit'],
    ])("hands the operator's model out by the name oMLX lists it under, from %s", async (_layout, listed) => {
      // Listed first, which is what a handout that did not recognise the model would fall back to.
      omlxBackend.healthCheck.mockResolvedValue({
        running: true,
        healthy: true,
        modelsLoaded: ['LiquidAI--LFM2.5-1.2B-Instruct-MLX-bf16', listed],
      });

      const env = await service.resolve();

      expect(env.CI_CHAT_MODEL).toBe(listed);
    });

    it('names the utility model by the name oMLX lists it under too', async () => {
      // One model from the Hugging Face cache and one from a model directory.
      omlxBackend.healthCheck.mockResolvedValue({
        running: true,
        healthy: true,
        modelsLoaded: ['mlx-community--Qwen3-8B-4bit', 'Llama-3.2-3B-Instruct-4bit'],
      });

      const env = await service.resolve();

      expect(env.CI_CHAT_MODEL).toBe('mlx-community--Qwen3-8B-4bit');
      expect(env.CI_UTILITY_MODEL).toBe('Llama-3.2-3B-Instruct-4bit');
    });

    it('falls back to the first model oMLX lists when it lists none of the catalog rows, not to a lookalike of the preferred one', async () => {
      // Another build, and another publisher's of the same name, listed behind a model the catalog does not know:
      // either would come out in its place if the handout took it for the preferred model.
      omlxBackend.healthCheck.mockResolvedValue({
        running: true,
        healthy: true,
        modelsLoaded: ['LiquidAI--LFM2.5-1.2B-Instruct-MLX-bf16', 'Qwen3-8B-8bit', 'lmstudio-community--Qwen3-8B-4bit'],
      });

      const env = await service.resolve();

      expect(env.CI_CHAT_MODEL).toBe('LiquidAI--LFM2.5-1.2B-Instruct-MLX-bf16');
    });
  });

  it('falls back to Ollama when the stored preference names a backend that does not exist', async () => {
    // settings.json is read off disk and typed by assertion, never validated, so a retired or
    // mistyped `inferenceBackend` arrives here intact — and `?? 'ollama'` only ever covered the
    // *absent* case. The registry used to hand back undefined behind a non-optional type and the
    // failure surfaced at `.healthCheck()`; it now throws, so this resolver branches on tryGet.
    // Every app install/start runs through here, so one bad character in a hand-edited file must
    // not stop every installed app from getting its CI_* env.
    config.getInferencePreferences.mockReturnValue({
      preferredBackend: 'tensorrt-llm' as InferenceBackendType,
      preferredModel: null,
      preferredEmbeddingModel: null,
      preferredVisionModel: null,
    });

    const env = await service.resolve();

    // Asserting the whole Ollama shape, not merely that it did not throw: the fallback has to move
    // the backend *type* as well as the instance. `backendType` feeds BACKEND_API_KEY, the catalog
    // filter, and CI_INFERENCE_BACKEND, so leaving 'tensorrt-llm' in place would hand apps an undefined
    // API key and a filter no curated model can match.
    expect(env.CI_INFERENCE_BACKEND).toBe('ollama');
    expect(env.CI_LLM_BASE_URL).toBe(`${OLLAMA_BASE_URL}/v1`);
    expect(env.CI_LLM_API_KEY).toBe('ollama');
    expect(env.OLLAMA_HOST).toBe(OLLAMA_BASE_URL);
    expect(env.CI_CHAT_MODEL).toBe('hermes4:70b');
    // The operator only finds the typo if the log names it. Error, not warn: this silently
    // re-points every installed app's inference backend, API key, and catalog filter.
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining("'tensorrt-llm'"));
  });

  describe('vLLM backend with split-backend embeddings (the catalog ships no vLLM embedder)', () => {
    const VLLM_BASE_URL = 'http://ci-hub-vllm:8000';

    beforeEach(() => {
      config.getInferencePreferences.mockReturnValue({
        preferredBackend: 'vllm',
        preferredModel: null,
        preferredEmbeddingModel: null,
        preferredVisionModel: null,
      });
      vllmBackend.healthCheck.mockResolvedValue({ running: true, healthy: true, modelsLoaded: ['Qwen/Qwen3-8B'] });
      vllmBackend.getBaseUrl.mockReturnValue(VLLM_BASE_URL);
      modelRegistry.getRecommendedModelsForHardware.mockReturnValue([makeLlm('qwen3-8b-vllm', 'Qwen/Qwen3-8B', false, 'vllm')]);
      // Realistic catalog: embedders exist on Ollama only.
      modelRegistry.getRecommendedEmbeddingModel.mockImplementation((_tier, backend) =>
        backend === 'ollama' ? makeEmbedding('nomic-embed-text', 'nomic-embed-text') : undefined,
      );
      modelRegistry.getRecommendedVisionModel.mockReturnValue(undefined);
    });

    it('emits vLLM chat env plus the Ollama embed host + embedder when Ollama is healthy', async () => {
      const env = await service.resolve();

      expect(env.CI_LLM_BASE_URL).toBe(`${VLLM_BASE_URL}/v1`);
      expect(env.CI_LLM_API_KEY).toBe('vllm');
      expect(env.CI_CHAT_MODEL).toBe('Qwen/Qwen3-8B');
      // Chat runs on vLLM, so the native-Ollama chat host stays unset…
      expect(env.OLLAMA_HOST).toBeUndefined();
      // …but vLLM has no embedder to hand out, so embeddings borrow the healthy Ollama: its host + its embedder.
      expect(env.CI_OLLAMA_EMBED_HOST).toBe(OLLAMA_BASE_URL);
      expect(env.CI_EMBEDDING_MODEL).toBe('nomic-embed-text');
    });

    it('uses a custom vLLM API key from Hub settings when set', async () => {
      config.getInferencePreferences.mockReturnValue({
        preferredBackend: 'vllm',
        preferredModel: null,
        preferredEmbeddingModel: null,
        preferredVisionModel: null,
        preferredVllmApiKey: 'vllm-local',
      });

      const env = await service.resolve();

      expect(env.CI_LLM_API_KEY).toBe('vllm-local');
    });

    // The vLLM key belongs to the vLLM server. It used to be written into CI_LLM_API_KEY whatever
    // CI_LLM_BASE_URL ended up as: through the pool proxy, which never reads it, and to a decode
    // override's server, which it does not belong to.
    describe('which bearer CI_LLM_API_KEY carries', () => {
      const keyed = (overrides: Record<string, unknown> = {}) =>
        config.getInferencePreferences.mockReturnValue({
          preferredBackend: 'vllm',
          preferredModel: null,
          preferredEmbeddingModel: null,
          preferredVisionModel: null,
          preferredVllmApiKey: 'vllm-secret',
          preferredDecodeEndpoint: null,
          ...overrides,
        } as never);

      beforeEach(() => {
        keyed();
        hubPoolPeerService.directions.mockReturnValue(POOL_DIRECTIONS_ON);
        hubPoolPeerService.listConnectedPeers.mockResolvedValue([]);
      });

      it('carries the key for an app pointed straight at vLLM', async () => {
        const env = await service.resolve();

        expect(env.CI_LLM_BASE_URL).toBe(`${VLLM_BASE_URL}/v1`);
        expect(env.CI_LLM_API_KEY).toBe('vllm-secret');
      });

      it('carries the placeholder once connected peers route the app through the pool', async () => {
        hubPoolPeerService.hasConnectedPeers.mockResolvedValue(true);

        const env = await service.resolve();

        expect(env.CI_LLM_BASE_URL).toMatch(/\/api\/inference\/pool\/v1$/);
        expect(env.CI_LLM_API_KEY).toBe('vllm');
      });

      it('carries the placeholder when poolRouteAppsAlways fronts this node own vLLM with no peer', async () => {
        config.getHubPoolPreferences.mockReturnValue({ poolRouteAppsAlways: true } as never);

        const env = await service.resolve();

        expect(env.CI_LLM_BASE_URL).toMatch(/\/api\/inference\/pool\/v1$/);
        expect(env.CI_LLM_API_KEY).toBe('vllm');
      });

      it('keeps VLLM_API_KEY from the environment out of a pooled app too', async () => {
        keyed({ preferredVllmApiKey: null });
        vllmBackend.getApiKey.mockReturnValue('env-vllm-key');
        hubPoolPeerService.hasConnectedPeers.mockResolvedValue(true);

        const env = await service.resolve();

        expect(env.CI_LLM_API_KEY).toBe('vllm');
      });

      it('does not send the vLLM key to a decode override on another server', async () => {
        keyed({ preferredDecodeEndpoint: 'http://decode-box:9000/v1' });

        const env = await service.resolve();

        expect(env.CI_LLM_BASE_URL).toBe('http://decode-box:9000/v1');
        expect(env.CI_LLM_API_KEY).toBe('vllm');
      });

      it('keeps the key for a decode override that names the vLLM server itself, however it is spelled', async () => {
        keyed({ preferredDecodeEndpoint: 'HTTP://CI-HUB-VLLM:8000/v1/' });

        const env = await service.resolve();

        expect(env.CI_LLM_API_KEY).toBe('vllm-secret');
      });

      it('lets pool routing win over a decode override, and hands the placeholder', async () => {
        keyed({ preferredDecodeEndpoint: `${VLLM_BASE_URL}/v1` });
        hubPoolPeerService.hasConnectedPeers.mockResolvedValue(true);

        const env = await service.resolve();

        expect(env.CI_LLM_BASE_URL).toMatch(/\/api\/inference\/pool\/v1$/);
        expect(env.CI_LLM_API_KEY).toBe('vllm');
      });
    });

    it('omits the embed host and embedding model when no Ollama is reachable', async () => {
      ollamaBackend.healthCheck.mockResolvedValue({ running: false, healthy: false, modelsLoaded: [] });

      const env = await service.resolve();

      expect(env.CI_CHAT_MODEL).toBe('Qwen/Qwen3-8B');
      expect(env.CI_OLLAMA_EMBED_HOST).toBeUndefined();
      expect(env.CI_EMBEDDING_BASE_URL).toBeUndefined();
      expect(env.CI_EMBEDDING_MODEL).toBeUndefined();
    });

    // vLLM serves a model at the one window it was started with (`--max-model-len`) and refuses a
    // request above it with a 400. The handout was sized from memory alone and promised more.
    it('hands an app no more than the max_model_len vLLM serves the model at', async () => {
      const realVllm = new VllmBackend(mock<LoggerService>(), config);
      const get = vi.spyOn(axios, 'get').mockResolvedValue({
        data: { object: 'list', data: [{ id: 'Qwen/Qwen3-8B', owned_by: 'vllm', max_model_len: 8192 }] },
      });
      vllmBackend.servedContextLength.mockImplementation((id) => realVllm.servedContextLength(id));

      try {
        const env = await service.resolve();

        // Sized from the 24576 MB budget alone this would be 65536.
        expect(env.CI_LLM_NUM_CTX).toBe('8192');
        expect(vllmBackend.servedContextLength).toHaveBeenCalledWith('Qwen/Qwen3-8B');
        expect(get).toHaveBeenCalledWith(expect.stringContaining('/v1/models'), expect.any(Object));
      } finally {
        get.mockRestore();
      }
    });

    // An operator's own `vllm serve` of a model the catalog has no row for: the app is handed that model,
    // so the window to respect is the one vLLM serves it at, not the catalog row's.
    it('caps an app at the window vLLM serves the model it is handed, when that is not the catalog model', async () => {
      vllmBackend.healthCheck.mockResolvedValue({ running: true, healthy: true, modelsLoaded: ['meta-llama/Llama-3.1-8B-Instruct'] });
      const realVllm = new VllmBackend(mock<LoggerService>(), config);
      const get = vi.spyOn(axios, 'get').mockResolvedValue({
        data: { object: 'list', data: [{ id: 'meta-llama/Llama-3.1-8B-Instruct', owned_by: 'vllm', max_model_len: 8192 }] },
      });
      vllmBackend.servedContextLength.mockImplementation((id) => realVllm.servedContextLength(id));

      try {
        const env = await service.resolve();

        expect(env.CI_CHAT_MODEL).toBe('meta-llama/Llama-3.1-8B-Instruct');
        expect(env.CI_LLM_NUM_CTX).toBe('8192');
        expect(vllmBackend.servedContextLength).toHaveBeenCalledWith('meta-llama/Llama-3.1-8B-Instruct');
      } finally {
        get.mockRestore();
      }
    });
  });

  describe('Lemonade backend embeddings: host and model always name the same engine', () => {
    const LEMONADE_BASE_URL = 'http://host.docker.internal:13305';

    beforeEach(() => {
      config.getInferencePreferences.mockReturnValue({
        preferredBackend: 'lemonade',
        preferredModel: null,
        preferredEmbeddingModel: null,
        preferredVisionModel: null,
      });
      lemonadeBackend.healthCheck.mockResolvedValue({ running: true, healthy: true, modelsLoaded: ['Qwen3.8-27B-GGUF'] });
      lemonadeBackend.getBaseUrl.mockReturnValue(LEMONADE_BASE_URL);
      modelRegistry.getRecommendedModelsForHardware.mockReturnValue([makeLlm('qwen3-8-27b-lemonade', 'Qwen3.8-27B-GGUF', false, 'lemonade')]);
      modelRegistry.getRecommendedEmbeddingModel.mockImplementation((_tier, backend) =>
        backend === 'ollama'
          ? makeEmbedding('nomic-embed-text', 'nomic-embed-text')
          : backend === 'lemonade'
            ? makeEmbedding('nomic-embed-text-v1-5-lemonade', 'nomic-embed-text-v1.5-GGUF', 'lemonade')
            : undefined,
      );
      modelRegistry.getRecommendedVisionModel.mockReturnValue(undefined);
    });

    // Lemonade's embedder is the same nomic v1.5 weights as Ollama's, so the chat engine embeds for
    // itself and the two engines never split one card. Until 2026-09-30 a healthy Ollama took the
    // embedder instead, and a Lemonade 27B pinned at boot pushed it — and Ollama's chat model — onto
    // the CPU.
    it("embeds on Lemonade itself, with Lemonade's host and embedder, even when a healthy Ollama runs beside it", async () => {
      const env = await service.resolve();

      expect(env.CI_CHAT_MODEL).toBe('Qwen3.8-27B-GGUF');
      expect(env.CI_OLLAMA_EMBED_HOST).toBe(LEMONADE_BASE_URL);
      // The generic name for the same server, as the OpenAI-style base Memory reads.
      expect(env.CI_EMBEDDING_BASE_URL).toBe(`${LEMONADE_BASE_URL}/v1`);
      expect(env.CI_EMBEDDING_MODEL).toBe('nomic-embed-text-v1.5-GGUF');
      // Ollama is not even asked: nothing about it changes the answer.
      expect(ollamaBackend.healthCheck).not.toHaveBeenCalled();
    });

    it('hands out a smaller installed model for background calls when it fits beside the chat model, else the chat model', async () => {
      const chat = {
        ...makeLlm('qwen3-8-27b-lemonade', 'Qwen3.8-27B-GGUF', false, 'lemonade'),
        parameterScale: 27,
        requirements: { minVramMb: 18000, recommendedVramMb: 18000, minRamMb: 0, diskMb: 0 },
      } as CuratedModel;
      const small = {
        ...makeLlm('gemma-4-e4b-lemonade', 'Gemma-4-E4B-it-GGUF', false, 'lemonade'),
        parameterScale: 4,
        requirements: { minVramMb: 3500, recommendedVramMb: 3500, minRamMb: 0, diskMb: 0 },
      } as CuratedModel;
      modelRegistry.getRecommendedModelsForHardware.mockReturnValue([chat, small]);
      modelRegistry.getCatalog.mockReturnValue([chat, small]);
      lemonadeBackend.healthCheck.mockResolvedValue({ running: true, healthy: true, modelsLoaded: ['Qwen3.8-27B-GGUF', 'Gemma-4-E4B-it-GGUF'] });

      const env = await service.resolve();

      expect(env.CI_CHAT_MODEL).toBe('Qwen3.8-27B-GGUF');
      expect(env.CI_UTILITY_MODEL).toBe('Gemma-4-E4B-it-GGUF');

      // The small model is in the catalog but not on this Lemonade: the chat model does the work.
      lemonadeBackend.healthCheck.mockResolvedValue({ running: true, healthy: true, modelsLoaded: ['Qwen3.8-27B-GGUF'] });
      await expect(service.resolve()).resolves.toMatchObject({ CI_UTILITY_MODEL: 'Qwen3.8-27B-GGUF' });
    });

    // Lemonade runs on the graphics in a Ryzen processor, which address half of the computer's memory.
    it('counts what the graphics can address, not the free memory, for two models on Lemonade', async () => {
      const row = (id: string, tag: string, parameterScale: number, recommendedVramMb: number) =>
        ({
          ...makeLlm(id, tag, false, 'lemonade'),
          parameterScale,
          requirements: { minVramMb: recommendedVramMb, recommendedVramMb, minRamMb: 0, diskMb: 0 },
        }) as CuratedModel;
      const installed = [row('qwen3-8-27b-lemonade', 'Qwen3.8-27B-GGUF', 27, 18_000), row('gemma-4-e4b-lemonade', 'Gemma-4-E4B-it-GGUF', 4, 3_500)];
      modelRegistry.getRecommendedModelsForHardware.mockReturnValue(installed);
      modelRegistry.getCatalog.mockReturnValue(installed);
      lemonadeBackend.healthCheck.mockResolvedValue({ running: true, healthy: true, modelsLoaded: ['Qwen3.8-27B-GGUF', 'Gemma-4-E4B-it-GGUF'] });
      const ryzen = (vramMb: number): HardwareProfile => ({
        ...baseProfile,
        gpu: { ...baseProfile.gpu, vendor: 'amd', model: 'Radeon 780M Graphics', unifiedMemory: true, vramMb },
        cpu: { ...baseProfile.cpu, model: 'AMD Ryzen 7 7840U w/ Radeon 780M Graphics' },
        effectiveInferenceMemoryMb: 40_000,
      });

      hardwareInspector.getProfile.mockResolvedValue(ryzen(32_112));
      await expect(service.resolve()).resolves.toMatchObject({ CI_UTILITY_MODEL: 'Gemma-4-E4B-it-GGUF' });

      hardwareInspector.getProfile.mockResolvedValue(ryzen(20_000));
      await expect(service.resolve()).resolves.toMatchObject({ CI_UTILITY_MODEL: 'Qwen3.8-27B-GGUF' });
    });

    it('uses the downloaded file the operator saved instead of another catalog model on the same server', async () => {
      const file = 'Qwen3-Coder-30B-A3B-Instruct-GGUF-Qwen3-Coder-30B-A3B-Instruct-Q6_K.gguf';
      config.getInferencePreferences.mockReturnValue({
        preferredBackend: 'lemonade',
        preferredModel: file,
        preferredEmbeddingModel: null,
        preferredVisionModel: null,
      });
      lemonadeBackend.healthCheck.mockResolvedValue({
        running: true,
        healthy: true,
        modelsLoaded: ['Qwen3.8-27B-GGUF', 'nomic-embed-text-v1.5-GGUF', file],
      });
      lemonadeBackend.servedContextLength.mockResolvedValue(262144);

      const env = await service.resolve();

      expect(env.CI_CHAT_MODEL).toBe(file);
      expect(env.CI_LLM_NUM_CTX).toBe('262144');
    });

    it("embeds on Lemonade itself when there is no Ollama (Lemonade serves Ollama's /api/embed)", async () => {
      ollamaBackend.healthCheck.mockResolvedValue({ running: false, healthy: false, modelsLoaded: [] });

      const env = await service.resolve();

      expect(env.CI_OLLAMA_EMBED_HOST).toBe(LEMONADE_BASE_URL);
      expect(env.CI_EMBEDDING_MODEL).toBe('nomic-embed-text-v1.5-GGUF');
    });

    // Lemonade serves one saved ctx_size per model to every caller. When the card could not hold an
    // app's floor, the Hub saved less — and Hermes was still told 64000, to fail once its
    // conversation outgrew the saved window.
    it('hands an app no more than the window Lemonade serves the model at, and says so under its floor', async () => {
      lemonadeBackend.servedContextLength.mockResolvedValue(8192);

      const env = await service.resolve({ minContextLength: 64_000 });

      expect(env.CI_LLM_NUM_CTX).toBe('8192');
      expect(lemonadeBackend.servedContextLength).toHaveBeenCalledWith('Qwen3.8-27B-GGUF');
      expect(logger.warn).toHaveBeenCalledWith(expect.stringMatching(/serves Qwen3\.8-27B-GGUF at ctx_size 8192.*under its 64000-token floor/));
    });

    it('leaves the handout as sized when Lemonade serves at least that much, or has no saved window', async () => {
      lemonadeBackend.servedContextLength.mockResolvedValue(65_536);
      expect((await service.resolve({ minContextLength: 64_000 })).CI_LLM_NUM_CTX).toBe('65536');

      lemonadeBackend.servedContextLength.mockResolvedValue(null);
      expect((await service.resolve({ minContextLength: 64_000 })).CI_LLM_NUM_CTX).toBe('65536');
      expect(logger.warn).not.toHaveBeenCalledWith(expect.stringContaining('ctx_size'));
    });

    // Lemonade 10.2.0 lists and serves a Hub-registered model only as `user.<id>` and answers the
    // bare id with "Model not found", so the bare id left Memory unable to embed anything.
    it('hands out the spelling Lemonade lists the registered embedder under', async () => {
      ollamaBackend.healthCheck.mockResolvedValue({ running: false, healthy: false, modelsLoaded: [] });
      lemonadeBackend.healthCheck.mockResolvedValue({
        running: true,
        healthy: true,
        modelsLoaded: ['Qwen3.8-27B-GGUF', 'user.nomic-embed-text-v1.5-GGUF'],
      });

      const env = await service.resolve();

      expect(env.CI_EMBEDDING_MODEL).toBe('user.nomic-embed-text-v1.5-GGUF');
      expect(env.CI_OLLAMA_EMBED_HOST).toBe(LEMONADE_BASE_URL);
    });

    it('asks Lemonade for its own name for an embedder it has not listed yet', async () => {
      ollamaBackend.healthCheck.mockResolvedValue({ running: false, healthy: false, modelsLoaded: [] });
      lemonadeBackend.engineModelId.mockImplementation((id) => `user.${id}`);

      const env = await service.resolve();

      expect(env.CI_EMBEDDING_MODEL).toBe('user.nomic-embed-text-v1.5-GGUF');
    });

    // Until #1679 the Lemonade default was v1, a different vector space at the same 768 dimensions.
    it('keeps a host that embedded with v1 on v1 instead of mixing v1.5 vectors into its index', async () => {
      ollamaBackend.healthCheck.mockResolvedValue({ running: false, healthy: false, modelsLoaded: [] });
      lemonadeBackend.healthCheck.mockResolvedValue({ running: true, healthy: true, modelsLoaded: ['Qwen3.8-27B-GGUF', 'nomic-embed-text-v1-GGUF'] });
      modelRegistry.getCuratedModel.mockImplementation((id) =>
        id === 'nomic-embed-text-v1-lemonade' ? makeEmbedding('nomic-embed-text-v1-lemonade', 'nomic-embed-text-v1-GGUF', 'lemonade') : undefined,
      );

      const env = await service.resolve();

      expect(env.CI_EMBEDDING_MODEL).toBe('nomic-embed-text-v1-GGUF');
    });
  });

  it('honors preferred chat and embedding models and falls back for non-vision preferences', async () => {
    config.getInferencePreferences.mockReturnValue({
      preferredBackend: null,
      preferredModel: 'preferred-llm',
      preferredEmbeddingModel: 'preferred-embed',
      preferredVisionModel: 'not-vision',
    });

    const env = await service.resolve();

    expect(env.CI_CHAT_MODEL).toBe('preferred:latest');
    expect(env.CI_EMBEDDING_MODEL).toBe('preferred-embed:latest');
    expect(env.CI_VISION_MODEL).toBe('gemma4:27b');
  });

  describe('preferred backend not running', () => {
    // The counterpart of the AppCredentialsService suite of the same name — both go through
    // InferenceEndpointService.resolveActiveBackend, so a regression in either shows up in both.
    const VLLM_BASE_URL = 'http://ci-hub-vllm:8000';

    beforeEach(() => {
      config.getInferencePreferences.mockReturnValue({
        preferredBackend: 'vllm',
        preferredModel: null,
        preferredEmbeddingModel: null,
        preferredVisionModel: null,
      });
      vllmBackend.getBaseUrl.mockReturnValue(VLLM_BASE_URL);
      vllmBackend.healthCheck.mockResolvedValue({ running: false, healthy: false, modelsLoaded: [] });
      ollamaBackend.healthCheck.mockResolvedValue({ running: true, healthy: true, modelsLoaded: ['hermes4:70b'] });
    });

    it('does not strip every AI variable when a healthy Ollama is on the same host', async () => {
      // This is the regression. With no cloud provider configured, an unavailable preferred backend
      // took the `return {}` branch: every app on the node was generated with no CI_* inference env
      // at all, silently, with a working Ollama alongside it.
      const env = await service.resolve();

      expect(env.CI_INFERENCE_BACKEND).toBe('ollama');
      expect(env.CI_LLM_BASE_URL).toBe(`${OLLAMA_BASE_URL}/v1`);
      expect(env.CI_LLM_API_KEY).toBe('ollama');
      expect(env.OLLAMA_HOST).toBe(OLLAMA_BASE_URL);
      // The catalog filter follows the backend type, so the fallback has to move the type as well
      // as the instance, or nothing in the ollama catalog matches.
      expect(env.CI_CHAT_MODEL).toBe('hermes4:70b');
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("'vllm'"));
    });

    it('prefers the healthy local Ollama over a configured cloud provider', async () => {
      const provider: CloudProviderConfig = {
        provider: 'openai',
        enabled: true,
        apiKey: 'sk-test',
        baseUrl: 'https://api.openai.com/v1',
        defaultModel: 'gpt-4o',
      };
      cloudFallback.getEnabledProviders.mockReturnValue([provider]);

      process.env.CI_HUB_ALLOW_CLOUD_FALLBACK = 'true';
      try {
        const env = await service.resolve({ cloudKeyProviders: ['openai', 'anthropic'] });

        expect(env.CI_INFERENCE_BACKEND).toBe('ollama');
        expect(env.CI_LLM_BASE_URL).toBe(`${OLLAMA_BASE_URL}/v1`);
        // Cloud stays attached as a secondary; it just stops being primary.
        expect(env.cloudProviderEnv).toMatchObject({ CI_CLOUD_OPENAI_API_KEY: 'sk-test' });
      } finally {
        delete process.env.CI_HUB_ALLOW_CLOUD_FALLBACK;
      }
    });

    it('still routes the fallback backend through the pool when peers are connected', async () => {
      hubPoolPeerService.hasConnectedPeers.mockResolvedValue(true);

      const env = await service.resolve();

      expect(env.CI_LLM_BASE_URL).toMatch(/\/api\/inference\/pool\/v1$/);
      expect(env.OLLAMA_HOST).toMatch(/\/api\/inference\/pool$/);
    });

    it('falls through to cloud only when nothing local is running at all', async () => {
      ollamaBackend.healthCheck.mockResolvedValue({ running: false, healthy: false, modelsLoaded: [] });
      const provider: CloudProviderConfig = {
        provider: 'openai',
        enabled: true,
        apiKey: 'sk-test',
        baseUrl: 'https://api.openai.com/v1',
        defaultModel: 'gpt-4o',
      };
      cloudFallback.getEnabledProviders.mockReturnValue([provider]);

      process.env.CI_HUB_ALLOW_CLOUD_FALLBACK = 'true';
      try {
        const env = await service.resolve({ cloudKeyProviders: ['openai', 'anthropic'] });

        expect(env.CI_INFERENCE_BACKEND).toBe('cloud');
        expect(env.CI_LLM_BASE_URL).toBe('https://api.openai.com/v1');
      } finally {
        delete process.env.CI_HUB_ALLOW_CLOUD_FALLBACK;
      }
    });
  });

  describe('multi-Hub pooling', () => {
    beforeEach(() => {
      hubPoolPeerService.directions.mockReturnValue(POOL_DIRECTIONS_ON);
      hubPoolPeerService.listConnectedPeers.mockResolvedValue([]);
    });

    it('routes CI_LLM_BASE_URL and OLLAMA_HOST through the pool proxy once a peer is connected', async () => {
      hubPoolPeerService.hasConnectedPeers.mockResolvedValue(true);
      ollamaBackend.healthCheck.mockResolvedValue({ running: true, healthy: true, modelsLoaded: ['hermes4:70b'] });
      modelRegistry.getCatalog.mockReturnValue([makeLlm('hermes4-70b', 'hermes4:70b')]);

      const env = await service.resolve();

      expect(env.CI_LLM_BASE_URL).toMatch(/\/api\/inference\/pool\/v1$/);
      expect(env.OLLAMA_HOST).toMatch(/\/api\/inference\/pool$/);
      expect(env.CI_OLLAMA_EMBED_HOST).toMatch(/\/api\/inference\/pool$/);
      expect(env.CI_EMBEDDING_BASE_URL).toMatch(/\/api\/inference\/pool\/v1$/);
      expect(env.CI_CHAT_MODEL).toBe('hermes4:70b');
    });

    it('names the model a peer serves when this node only holds one the app cannot use (core-4, 2026-09-17)', async () => {
      // The app.env counterpart of the credentials handout fix: the model used to be chosen from
      // this node's own inventory and the URL rewritten afterwards, so ci-memory and hermes-agent
      // were baked gemma3:1b while core-6 served qwen3-coder:30b over the same proxy.
      const gemma1b = makeCapableLlm('gemma3-1b', 'gemma3:1b', { tools: false, contextWindow: 32768 });
      const qwenCoder = makeCapableLlm('qwen3-coder-30b', 'qwen3-coder:30b', { tools: true, contextWindow: 262144 });
      hubPoolPeerService.hasConnectedPeers.mockResolvedValue(true);
      hubPoolPeerService.listConnectedPeers.mockResolvedValue([makePeer('core-6', ['qwen3-coder:30b'])]);
      ollamaBackend.healthCheck.mockResolvedValue({ running: true, healthy: true, modelsLoaded: ['gemma3:1b'] });
      modelRegistry.getRecommendedModelsForHardware.mockReturnValue([gemma1b]);
      modelRegistry.getCatalog.mockReturnValue([gemma1b, qwenCoder]);

      const env = await service.resolve({ appSlug: 'hermes-agent', minContextLength: 64_000 });

      expect(env.CI_CHAT_MODEL).toBe('qwen3-coder:30b');
      expect(env.CI_LLM_NUM_CTX).toBe('64000');
      expect(env.CI_INFERENCE_ERROR).toBeUndefined();
    });

    it('hands pooled apps an env instead of nothing when this node backend is down but a peer serves', async () => {
      // `inference-env-resolver` returned {} whenever the local backend was not ready, so an app
      // regenerated during a local Ollama restart lost its inference env although the pool was healthy.
      hubPoolPeerService.hasConnectedPeers.mockResolvedValue(true);
      hubPoolPeerService.listConnectedPeers.mockResolvedValue([makePeer('core-6', ['hermes4:70b'])]);
      ollamaBackend.healthCheck.mockResolvedValue({ running: false, healthy: false, modelsLoaded: [] });
      modelRegistry.getCatalog.mockReturnValue([makeLlm('hermes4-70b', 'hermes4:70b')]);

      const env = await service.resolve();

      expect(env.CI_LLM_BASE_URL).toMatch(/\/api\/inference\/pool\/v1$/);
      expect(env.CI_CHAT_MODEL).toBe('hermes4:70b');
      expect(env.CI_INFERENCE_BACKEND).toBe('ollama');
    });

    it('carries CI_INFERENCE_ERROR, not a model, when nothing in the pool meets the app', async () => {
      const gemma1b = makeCapableLlm('gemma3-1b', 'gemma3:1b', { tools: false, contextWindow: 32768 });
      hubPoolPeerService.hasConnectedPeers.mockResolvedValue(true);
      hubPoolPeerService.listConnectedPeers.mockResolvedValue([makePeer('core-6', ['gemma3:1b'])]);
      ollamaBackend.healthCheck.mockResolvedValue({ running: true, healthy: true, modelsLoaded: ['gemma3:1b'] });
      modelRegistry.getCatalog.mockReturnValue([gemma1b]);

      const env = await service.resolve({ appSlug: 'openclaw' });

      expect(env.CI_CHAT_MODEL).toBeUndefined();
      expect(env.CI_LLM_NUM_CTX).toBeUndefined();
      expect(env.CI_INFERENCE_ERROR).toContain('gemma3:1b (no tool calling)');
    });

    it('leaves CI_LLM_BASE_URL pointed directly at the backend when there are no connected peers and always-on routing is off', async () => {
      hubPoolPeerService.hasConnectedPeers.mockResolvedValue(false);

      const env = await service.resolve();

      expect(env.CI_LLM_BASE_URL).toBe(`${OLLAMA_BASE_URL}/v1`);
    });
  });

  describe('routing every app through this Hub (poolRouteAppsAlways)', () => {
    it('hands the app the proxy with no peer connected when the switch is on', async () => {
      config.getHubPoolPreferences.mockReturnValue({ poolRouteAppsAlways: true } as never);
      hubPoolPeerService.hasConnectedPeers.mockResolvedValue(false);

      const env = await service.resolve();

      expect(env.CI_LLM_BASE_URL).toMatch(/\/api\/inference\/pool\/v1$/);
      expect(env.OLLAMA_HOST).toMatch(/\/api\/inference\/pool$/);
      expect(env.CI_OLLAMA_EMBED_HOST).toMatch(/\/api\/inference\/pool$/);
      expect(env.CI_EMBEDDING_BASE_URL).toMatch(/\/api\/inference\/pool\/v1$/);
      // Transport only: the model and window are what the direct path would have said.
      expect(env.CI_CHAT_MODEL).toBe('hermes4:70b');
      // The peer state is still read: it is what decides whether the pool inventory reaches past
      // this node, and so whether routing changes the model as well as the transport. With no peer
      // it does not, which is what the two assertions above pin.
    });

    it('treats a configuration that cannot answer as the default, which is on', async () => {
      config.getHubPoolPreferences.mockReturnValue(undefined as never);

      const env = await service.resolve();

      expect(env.CI_LLM_BASE_URL).toMatch(/\/api\/inference\/pool\/v1$/);
    });
  });

  describe('the engine-runtime context cap (core-2, 2026-09-20)', () => {
    // core-2's Ollama runs OLLAMA_NUM_PARALLEL=4 at OLLAMA_CONTEXT_LENGTH=16384; the memory ladder
    // alone hands apps 65536, and the first app turn reloaded qwen3-coder:30b at 4 x 64k.
    const qwenCoder = makeCapableLlm('qwen3-coder-30b', 'qwen3-coder:30b', { tools: true, contextWindow: 262144 });
    const setCap = (maxNumCtx: number | null) =>
      config.getInferencePreferences.mockReturnValue({
        preferredBackend: null,
        preferredModel: null,
        preferredEmbeddingModel: null,
        preferredVisionModel: null,
        maxNumCtx,
      } as never);

    beforeEach(() => {
      ollamaBackend.healthCheck.mockResolvedValue({ running: true, healthy: true, modelsLoaded: ['qwen3-coder:30b'] });
      modelRegistry.getRecommendedModelsForHardware.mockReturnValue([qwenCoder]);
      modelRegistry.getCatalog.mockReturnValue([qwenCoder]);
    });

    it('caps CI_LLM_NUM_CTX at the configured cap on the direct path', async () => {
      setCap(16_384);

      const env = await service.resolve({ appSlug: 'openclaw' });

      expect(env.CI_LLM_NUM_CTX).toBe('16384');
    });

    it('lets the cap win over an app floor, and warns that the app may refuse to start', async () => {
      setCap(16_384);

      const env = await service.resolve({ appSlug: 'hermes-agent' });

      expect(env.CI_LLM_NUM_CTX).toBe('16384');
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('hermes-agent: the context cap (16384) is below its 64000-token floor'));
    });

    it("sizes the window against the chat model's own ceiling, asked of its own engine", async () => {
      setCap(null);
      const memoryManager = {
        modelCeilingMb: vi.fn().mockResolvedValue(1_000),
        footprintSighting: vi.fn().mockResolvedValue(null),
      };
      Object.assign(service, { memoryManager });

      const env = await service.resolve({ appSlug: 'openclaw' });

      expect(memoryManager.modelCeilingMb).toHaveBeenCalledWith(baseProfile, 'ollama', 'qwen3-coder:30b');
      // 1 GB holds no 30B window: the handout falls to the floor, where the node's 24 GB gave 65536.
      expect(env.CI_LLM_NUM_CTX).toBe('4096');
    });

    it('sizes exactly as before when no cap is set — the default is the old behaviour', async () => {
      setCap(null);

      const env = await service.resolve({ appSlug: 'openclaw' });

      expect(env.CI_LLM_NUM_CTX).toBe('65536');
      expect(logger.warn).not.toHaveBeenCalledWith(expect.stringContaining('context cap'));
    });

    it('warns, without changing the handout, when Ollama holds the model at a different window than it hands out', async () => {
      // No cap set: the ladder says 65536, /api/ps says the model is loaded at the daemon's 16384.
      // Handing out 65536 reloads it, and the next 16384 request reloads it back — the flip.
      ollamaBackend.residentContextLength.mockResolvedValue(16_384);

      const env = await service.resolve({ appSlug: 'openclaw' });

      expect(env.CI_LLM_NUM_CTX).toBe('65536');
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining('openclaw: ollama holds qwen3-coder:30b at a 16384-token window and the handout is 65536'),
      );
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('OLLAMA_CONTEXT_LENGTH'));
    });

    it('is quiet once the cap matches what the engine holds the model at', async () => {
      setCap(16_384);
      ollamaBackend.residentContextLength.mockResolvedValue(16_384);

      const env = await service.resolve({ appSlug: 'openclaw' });

      expect(env.CI_LLM_NUM_CTX).toBe('16384');
      expect(logger.warn).not.toHaveBeenCalled();
    });

    it('does not ask Ollama about residency for a model only a peer serves', async () => {
      hubPoolPeerService.directions.mockReturnValue(POOL_DIRECTIONS_ON);
      hubPoolPeerService.hasConnectedPeers.mockResolvedValue(true);
      hubPoolPeerService.listConnectedPeers.mockResolvedValue([makePeer('core-6', ['qwen3-coder:30b'])]);
      ollamaBackend.healthCheck.mockResolvedValue({ running: true, healthy: true, modelsLoaded: [] });

      await service.resolve({ appSlug: 'openclaw' });

      expect(ollamaBackend.residentContextLength).not.toHaveBeenCalled();
      expect(ollamaBackend.contextCostForModel).not.toHaveBeenCalled();
    });

    /**
     * The bill-co fleet, 2026-09-21: core-17 (4×16384, prompt ceiling 14000) advertised 16384, and
     * the old pool-wide MINIMUM handed ci-hermes on core-2 — an uncapped node serving the model at
     * 65536 — `HERMES_NUM_CTX=16384`, below Hermes's 64000 floor. The proxy now keeps a 65536
     * request off core-17, so the handout is bound by the largest serving cap, or by none.
     */
    describe('through the pool', () => {
      beforeEach(() => {
        hubPoolPeerService.directions.mockReturnValue(POOL_DIRECTIONS_ON);
        hubPoolPeerService.hasConnectedPeers.mockResolvedValue(true);
      });

      it('caps at the LARGEST cap among the nodes serving the model — placement keeps the request off the smaller ones', async () => {
        setCap(65_536);
        hubPoolPeerService.listConnectedPeers.mockResolvedValue([
          makePeer('core-17', ['qwen3-coder:30b'], { maxNumCtx: 16_384 }),
          makePeer('beta-max', ['qwen3-coder:30b'], { maxNumCtx: 32_768 }),
        ]);

        const env = await service.resolve({ appSlug: 'openclaw' });

        expect(env.CI_LLM_BASE_URL).toMatch(/\/api\/inference\/pool\/v1$/);
        expect(env.CI_LLM_NUM_CTX).toBe('65536');
      });

      it('is not capped at all when a serving node has no cap: core-2 hands its Hermes 65536, not core-17 16384', async () => {
        setCap(null);
        hubPoolPeerService.listConnectedPeers.mockResolvedValue([
          makePeer('core-17', ['qwen3-coder:30b'], { maxNumCtx: 16_384 }),
          makePeer('beta-max', ['qwen3-coder:30b'], { maxNumCtx: 32_768 }),
        ]);

        const env = await service.resolve({ appSlug: 'hermes-agent' });

        expect(env.CI_LLM_NUM_CTX).toBe('65536');
        expect(logger.warn).not.toHaveBeenCalledWith(expect.stringContaining('context cap'));
      });

      it('still binds a peer-served model to the largest cap among the peers that serve it', async () => {
        setCap(null);
        ollamaBackend.healthCheck.mockResolvedValue({ running: false, healthy: false, modelsLoaded: [] });
        hubPoolPeerService.listConnectedPeers.mockResolvedValue([
          makePeer('core-17', ['qwen3-coder:30b'], { maxNumCtx: 16_384 }),
          makePeer('beta-max', ['qwen3-coder:30b'], { maxNumCtx: 32_768 }),
        ]);

        const env = await service.resolve({ appSlug: 'hermes-agent' });

        // Peer-served: the 64000 floor before the cap, beta-max's 32768 after it — and a warning,
        // since no node serving the model has a window Hermes accepts.
        expect(env.CI_LLM_NUM_CTX).toBe('32768');
        expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('hermes-agent: the context cap (32768) is below its 64000-token floor'));
      });

      it('ignores the cap of a node that serves a different model', async () => {
        hubPoolPeerService.listConnectedPeers.mockResolvedValue([makePeer('beta-red', ['gemma3:1b'], { maxNumCtx: 4096 })]);

        const env = await service.resolve({ appSlug: 'openclaw' });

        expect(env.CI_LLM_NUM_CTX).toBe('65536');
      });

      it('does not fall back to this node cap for a model only an uncapped peer serves: the request runs there, not here', async () => {
        setCap(16_384);
        ollamaBackend.healthCheck.mockResolvedValue({ running: false, healthy: false, modelsLoaded: [] });
        hubPoolPeerService.listConnectedPeers.mockResolvedValue([makePeer('core-6', ['qwen3-coder:30b'])]);

        const env = await service.resolve({ appSlug: 'openclaw' });

        // Peer-served default, uncapped: this node's 16384 says nothing about core-6's engine.
        expect(env.CI_LLM_NUM_CTX).toBe('32768');
      });

      it('lets this node cap bind when this node serves the model and every peer serving it is capped no higher', async () => {
        setCap(16_384);
        hubPoolPeerService.listConnectedPeers.mockResolvedValue([makePeer('core-17', ['qwen3-coder:30b'], { maxNumCtx: 16_384 })]);

        const env = await service.resolve({ appSlug: 'openclaw' });

        expect(env.CI_LLM_NUM_CTX).toBe('16384');
      });

      it('says a handout above this node own cap is placed on other nodes, rather than warning of a reload here', async () => {
        // beta-max: its engine runs 32768 and holds the model there; the agent tier is uncapped.
        setCap(32_768);
        ollamaBackend.residentContextLength.mockResolvedValue(32_768);
        hubPoolPeerService.listConnectedPeers.mockResolvedValue([makePeer('core-2', ['qwen3-coder:30b'])]);

        const env = await service.resolve({ appSlug: 'hermes-agent' });

        expect(env.CI_LLM_NUM_CTX).toBe('65536');
        expect(logger.warn).toHaveBeenCalledWith(
          expect.stringContaining("hermes-agent: handed 65536 for qwen3-coder:30b, above this node's own cap (32768)"),
        );
        expect(logger.warn).not.toHaveBeenCalledWith(expect.stringContaining('its first request reloads'));
      });

      it('reads a peer cap the way the wire is read: an unbelievable value is no cap', async () => {
        ollamaBackend.healthCheck.mockResolvedValue({ running: false, healthy: false, modelsLoaded: [] });
        hubPoolPeerService.listConnectedPeers.mockResolvedValue([makePeer('core-6', ['qwen3-coder:30b'], { maxNumCtx: '16384' })]);

        const env = await service.resolve({ appSlug: 'openclaw' });

        expect(env.CI_LLM_NUM_CTX).toBe('32768');
      });
    });
  });

  /*
   * Until someone chooses a model, apps run on the model the setup wizard marks Default: of the models
   * the engine has, the highest on the wizard's recommended list, else the first in catalog order. A
   * Hub restored after pairing skips the wizard. Before #2113 the Default was the first in catalog
   * order, which made Qwen 3.5 0.8B the Default over the recommended Qwen 3.5 4B.
   */
  describe('with no model chosen', () => {
    const minimax = makeCapableLlm('minimax-m2-community-230b', 'gabegoodhart/minimax-m2:230b', { tools: true, contextWindow: 196608 });
    const qwen = makeCapableLlm('qwen3-6-35b', 'qwen3.6:35b', { tools: true, contextWindow: 262144 });
    const gemmaE2b = makeCapableLlm('gemma4-e2b', 'gemma4:e2b', { tools: true, contextWindow: 131072 });
    const gemmaE4b = makeCapableLlm('gemma4-e4b', 'gemma4:e4b', { tools: true, contextWindow: 131072 });
    const unifiedAmd: HardwareProfile = {
      gpu: { available: true, vendor: 'amd', model: 'Radeon 8060S', vramMb: 0, unifiedMemory: true, driverVersion: '', runtimeAvailable: true },
      npu: { available: false, model: '' },
      ram: { totalMb: 125747, availableMb: 110000 },
      cpu: { arch: 'x86_64', cores: 32, model: 'AMD Ryzen AI Max+ 395' },
      effectiveInferenceMemoryMb: 88000,
      tier: 'high',
    };

    beforeEach(() => {
      hardwareInspector.getProfile.mockResolvedValue(unifiedAmd);
      modelRegistry.getRecommendedModelsForHardware.mockReturnValue([minimax, qwen]);
      // Catalog order, which is the order the wizard falls back to among what the engine has.
      modelRegistry.getModelsForHardware.mockReturnValue([gemmaE2b, gemmaE4b, qwen, minimax]);
      ollamaBackend.healthCheck.mockResolvedValue({ running: true, healthy: true, modelsLoaded: ['qwen3.6:35b', 'gemma4:e4b'] });
    });

    it("hands out the installed model highest on the wizard's list, not the first in catalog order", async () => {
      const env = await service.resolve({ appSlug: 'ci-memory' });

      expect(env.CI_CHAT_MODEL).toBe('qwen3.6:35b');
      expect(modelRegistry.getModelsForHardware).toHaveBeenCalledWith('high', unifiedAmd, { includeRemoteHostBackends: true });
      expect(logger.info).toHaveBeenCalledWith(
        "[InferenceEnvResolver] ci-memory: no chat model chosen yet; handing out the setup wizard's default qwen3.6:35b",
      );
    });

    it('hands out MiniMax M2 on 128 GB once the engine has it, ahead of a Gemma 4 E4B the list leaves out', async () => {
      ollamaBackend.healthCheck.mockResolvedValue({ running: true, healthy: true, modelsLoaded: ['gabegoodhart/minimax-m2:230b', 'gemma4:e4b'] });

      const env = await service.resolve({ appSlug: 'ci-memory' });

      expect(env.CI_CHAT_MODEL).toBe('gabegoodhart/minimax-m2:230b');
    });

    it('hands out the first installed model in catalog order when the engine has none of the recommended ones', async () => {
      ollamaBackend.healthCheck.mockResolvedValue({ running: true, healthy: true, modelsLoaded: ['gemma4:e4b', 'gemma4:e2b'] });

      const env = await service.resolve({ appSlug: 'ci-memory' });

      expect(env.CI_CHAT_MODEL).toBe('gemma4:e2b');
    });

    it('passes over a default the app cannot use for the next model in the same order', async () => {
      const qwenNoTools = makeCapableLlm('qwen3-6-35b', 'qwen3.6:35b', { tools: false, contextWindow: 262144 });
      modelRegistry.getRecommendedModelsForHardware.mockReturnValue([minimax, qwenNoTools]);
      modelRegistry.getModelsForHardware.mockReturnValue([gemmaE2b, gemmaE4b, qwenNoTools, minimax]);

      const env = await service.resolve({ appSlug: 'openclaw' });

      expect(env.CI_CHAT_MODEL).toBe('gemma4:e4b');
    });

    it('ranks by the list the wizard shows, read at the onboarding tier, on a card the container runtime cannot reach yet', async () => {
      const laptop: HardwareProfile = {
        gpu: {
          available: true,
          vendor: 'nvidia',
          model: 'RTX 3080 Mobile',
          vramMb: 8192,
          unifiedMemory: false,
          driverVersion: '580',
          runtimeAvailable: false,
        },
        npu: { available: false, model: '' },
        ram: { totalMb: 63180, availableMb: 33000 },
        cpu: { arch: 'x86_64', cores: 16, model: 'Intel Core i7-10875H' },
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
      ollamaBackend.healthCheck.mockResolvedValue({ running: true, healthy: true, modelsLoaded: ['qwen3.5:0.8b', 'qwen3.5:4b', 'qwen3:8b'] });

      const env = await service.resolve({ appSlug: 'ci-memory' });

      expect(env.CI_CHAT_MODEL).toBe('qwen3.5:4b');
      expect(modelRegistry.getRecommendedModelsForHardware).toHaveBeenCalledWith('medium', laptop);
    });

    it('keeps the recommendation list when the engine has none of the models the wizard could mark', async () => {
      ollamaBackend.healthCheck.mockResolvedValue({ running: true, healthy: true, modelsLoaded: ['gabegoodhart/minimax-m2:230b'] });
      modelRegistry.getModelsForHardware.mockReturnValue([gemmaE2b, gemmaE4b]);

      const env = await service.resolve({ appSlug: 'ci-memory' });

      expect(env.CI_CHAT_MODEL).toBe('gabegoodhart/minimax-m2:230b');
    });

    it('hands out the model someone chose', async () => {
      config.getInferencePreferences.mockReturnValue({
        preferredBackend: null,
        preferredModel: 'qwen3-6-35b',
        preferredEmbeddingModel: null,
        preferredVisionModel: null,
      });
      modelRegistry.getCuratedModel.mockImplementation((id) => (id === 'qwen3-6-35b' ? qwen : undefined));

      const env = await service.resolve({ appSlug: 'ci-memory' });

      expect(env.CI_CHAT_MODEL).toBe('qwen3.6:35b');
    });
  });

  // #2662: the setup wizard or Settings saved Gemma 4 12B while it downloaded, and the download failed.
  describe('a chat model an app kept when the chosen one did not download', () => {
    const gemma270m = makeCapableLlm('gemma3-270m', 'gemma3:270m', { tools: false, contextWindow: 32768 });
    const qwen35b = makeCapableLlm('qwen3-6-35b', 'qwen3.6:35b', { tools: true, contextWindow: 262144 });
    const gemma12b = makeCapableLlm('gemma4-12b', 'gemma4:12b', { tools: true, contextWindow: 131072 });

    beforeEach(() => {
      config.getInferencePreferences.mockReturnValue({ preferredBackend: null, preferredModel: 'gemma4-12b' } as never);
      modelRegistry.getCuratedModel.mockImplementation((id) => [gemma270m, qwen35b, gemma12b].find((m) => m.id === id));
      modelRegistry.getRecommendedModelsForHardware.mockReturnValue([qwen35b, gemma12b]);
      modelRegistry.getCatalog.mockReturnValue([gemma270m, qwen35b, gemma12b]);
      ollamaBackend.healthCheck.mockResolvedValue({ running: true, healthy: true, modelsLoaded: ['gemma3:270m', 'qwen3.6:35b'] });
      kept.keep('ci-memory', 'gemma3:270m', 'gemma4-12b');
    });

    it('hands that app the model it kept instead of the fallback, and other apps the fallback', async () => {
      expect((await service.resolve({ appSlug: 'ci-memory' })).CI_CHAT_MODEL).toBe('gemma3:270m');
      expect((await service.resolve({ appSlug: 'open-webui' })).CI_CHAT_MODEL).toBe('qwen3.6:35b');
    });

    it('keeps it when the chosen model is dropped, and lets go when the person picks another', async () => {
      config.getInferencePreferences.mockReturnValue({ preferredBackend: null, preferredModel: null } as never);
      expect((await service.resolve({ appSlug: 'ci-memory' })).CI_CHAT_MODEL).toBe('gemma3:270m');

      config.getInferencePreferences.mockReturnValue({ preferredBackend: null, preferredModel: 'qwen3-6-35b' } as never);
      expect((await service.resolve({ appSlug: 'ci-memory' })).CI_CHAT_MODEL).toBe('qwen3.6:35b');
    });

    it('hands out the chosen model once it is installed, and a fallback once the kept one is gone', async () => {
      ollamaBackend.healthCheck.mockResolvedValue({ running: true, healthy: true, modelsLoaded: ['gemma3:270m', 'gemma4:12b'] });
      expect((await service.resolve({ appSlug: 'ci-memory' })).CI_CHAT_MODEL).toBe('gemma4:12b');

      ollamaBackend.healthCheck.mockResolvedValue({ running: true, healthy: true, modelsLoaded: ['qwen3.6:35b'] });
      expect((await service.resolve({ appSlug: 'ci-memory' })).CI_CHAT_MODEL).toBe('qwen3.6:35b');
    });

    it('does not keep a model the app cannot run', async () => {
      kept.keep('openclaw', 'gemma3:270m', 'gemma4-12b');

      expect((await service.resolve({ appSlug: 'openclaw' })).CI_CHAT_MODEL).toBe('qwen3.6:35b');
    });

    it('keeps it through the pool while a node serves it', async () => {
      hubPoolPeerService.directions.mockReturnValue(POOL_DIRECTIONS_ON);
      hubPoolPeerService.hasConnectedPeers.mockResolvedValue(true);
      hubPoolPeerService.listConnectedPeers.mockResolvedValue([makePeer('core-6', ['gemma3:270m'])]);
      ollamaBackend.healthCheck.mockResolvedValue({ running: true, healthy: true, modelsLoaded: ['qwen3.6:35b'] });
      // Ranked first among what the pool serves, so it is the fallback.
      modelRegistry.getCatalog.mockReturnValue([qwen35b, gemma12b, gemma270m]);
      expect((await service.resolve({ appSlug: 'open-webui' })).CI_CHAT_MODEL).toBe('qwen3.6:35b');

      const env = await service.resolve({ appSlug: 'ci-memory' });

      expect(env.CI_LLM_BASE_URL).toMatch(/\/api\/inference\/pool\/v1$/);
      expect(env.CI_CHAT_MODEL).toBe('gemma3:270m');
    });
  });

  describe('app requirements without pooling', () => {
    it('skips an installed model the app cannot use and emits the next suitable one', async () => {
      const gemma1b = makeCapableLlm('gemma3-1b', 'gemma3:1b', { tools: false, contextWindow: 32768 });
      const qwen8b = makeCapableLlm('qwen3-8b', 'qwen3:8b', { tools: true, contextWindow: 40960 });
      ollamaBackend.healthCheck.mockResolvedValue({ running: true, healthy: true, modelsLoaded: ['gemma3:1b', 'qwen3:8b'] });
      modelRegistry.getRecommendedModelsForHardware.mockReturnValue([gemma1b, qwen8b]);

      const env = await service.resolve({ appSlug: 'openclaw' });

      expect(env.CI_CHAT_MODEL).toBe('qwen3:8b');
    });

    // #2538: the agents' listings map CI_CHAT_MODEL into their app.env, which stands until bootstrap.env names a
    // model. The bootstrap.env pre-pull fetches the smallest suitable recommendation,
    // so naming the top one here pointed Hermes at MiniMax M2 230B, which nothing downloads.
    describe('when the chosen model is missing or does not suit the app', () => {
      const sized = (model: CuratedModel, diskMb: number) => ({ ...model, requirements: { ...model.requirements, diskMb } }) as CuratedModel;
      const minimax = sized(
        makeCapableLlm('minimax-m2-community-230b', 'gabegoodhart/minimax-m2:230b', { tools: true, contextWindow: 196608 }),
        53759,
      );
      const gemma12b = sized(makeCapableLlm('gemma4-12b', 'gemma4:12b', { tools: true, contextWindow: 256000 }), 7650);
      const gemma270m = sized(makeCapableLlm('gemma3-270m', 'gemma3:270m', { tools: false, contextWindow: 32768 }), 292);
      // Off the recommended list, so the setup wizard shows it under Other Models.
      const coder = sized(makeCapableLlm('qwen3-coder-30b', 'qwen3-coder:30b', { tools: true, contextWindow: 262144 }), 18556);

      beforeEach(() => {
        config.getInferencePreferences.mockReturnValue({
          preferredBackend: 'ollama',
          preferredModel: 'gemma3-270m',
          preferredEmbeddingModel: null,
          preferredVisionModel: null,
        } as never);
        modelRegistry.getRecommendedModelsForHardware.mockReturnValue([minimax, gemma12b, gemma270m]);
        modelRegistry.getModelsForHardware.mockReturnValue([gemma270m, gemma12b, coder, minimax]);
        modelRegistry.getCuratedModel.mockImplementation((id) => [minimax, gemma12b, gemma270m, coder].find((model) => model.id === id));
      });

      it('names the smallest suitable recommendation while the engine has nothing the app can use', async () => {
        ollamaBackend.healthCheck.mockResolvedValue({ running: true, healthy: true, modelsLoaded: ['gemma3:270m'] });

        const env = await service.resolve({ appSlug: 'ci-hermes', minContextLength: 64_000 });

        expect(env.CI_CHAT_MODEL).toBe('gemma4:12b');
      });

      it('hands out a model ticked under Other Models that the engine has', async () => {
        ollamaBackend.healthCheck.mockResolvedValue({ running: true, healthy: true, modelsLoaded: ['gemma3:270m', 'qwen3-coder:30b'] });

        const env = await service.resolve({ appSlug: 'ci-hermes', minContextLength: 64_000 });

        expect(env.CI_CHAT_MODEL).toBe('qwen3-coder:30b');
      });

      // Only the agents changed. An app with no requirements still waits for the model that was chosen.
      it('hands an agent an installed Other Models model while the chosen one downloads but no other app', async () => {
        config.getInferencePreferences.mockReturnValue({
          preferredBackend: 'ollama',
          preferredModel: 'gemma4-12b',
          preferredEmbeddingModel: null,
          preferredVisionModel: null,
        } as never);
        ollamaBackend.healthCheck.mockResolvedValue({ running: true, healthy: true, modelsLoaded: ['qwen3-coder:30b'] });

        expect((await service.resolve({ appSlug: 'ci-hermes', minContextLength: 64_000 })).CI_CHAT_MODEL).toBe('qwen3-coder:30b');
        expect((await service.resolve({ appSlug: 'ci-memory' })).CI_CHAT_MODEL).toBe('gemma4:12b');
      });
    });

    it('keeps handing an app with no requirements the top installed model, whatever its capabilities', async () => {
      const gemma1b = makeCapableLlm('gemma3-1b', 'gemma3:1b', { tools: false, contextWindow: 32768 });
      ollamaBackend.healthCheck.mockResolvedValue({ running: true, healthy: true, modelsLoaded: ['gemma3:1b'] });
      modelRegistry.getRecommendedModelsForHardware.mockReturnValue([gemma1b]);

      const env = await service.resolve({ appSlug: 'ci-memory' });

      expect(env.CI_CHAT_MODEL).toBe('gemma3:1b');
      expect(env.CI_INFERENCE_ERROR).toBeUndefined();
    });
  });
});
