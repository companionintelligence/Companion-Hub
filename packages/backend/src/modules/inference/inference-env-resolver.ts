import { Injectable, Optional } from '@nestjs/common';
import { probeLocalSizing } from './context-cost.util';
import { LoggerService } from '@/core/logger/logger.service';
import { ConfigurationService } from '@/core/config/configuration.service';
import { ModelRegistryService } from './model-registry.service';
import { HardwareInspectorService } from './hardware-inspector.service';
import { OllamaBackend } from './backends/ollama.backend';
import { omlxAppApiKey } from './backends/omlx.backend';
import { CloudFallbackService } from './cloud-fallback.service';
import { cloudProvidersForApp } from './cloud-key-permission';
import { buildCloudProviderEnv } from './cloud-provider-env';
import { InferenceEndpointService } from './inference-endpoint.service';
import { KeptChatModelsService } from './kept-chat-models.service';
import { sameModelId } from '@/common/helpers/hub-pool';
import { handoutIdForCatalogModel, isCatalogModelInstalled, isServedModelForCatalog, trackedPullCounts } from './model-availability.util';
import {
  appInferenceRequirements,
  checkModelRequirements,
  hasInferenceRequirements,
  type AppInferenceRequirements,
} from './app-inference-requirements';
import {
  capHandoutAtServedWindow,
  describeContextHandout,
  describeNoSuitableChatModel,
  handoutContextLength,
  selectPoolChatModel,
} from './app-model-handout';
import { handoutCeilingMb, MemoryManagerService, modelMemoryCeilingMb } from './memory-manager.service';
import { appBearerFor } from './engine-credential-scope';
import { catalogEmbedsOn, embedderEngineId, embeddingBackendFor, pickEmbeddingModel } from './embedder-handout';
import { pickUtilityModel } from './utility-handout';
import { installedDefaultChatModel, onboardingTier } from './default-chat-model-handout';
import { type CloudProviderType, type CuratedModel, type InferenceBackendType, sharedGraphicsLimitMb, smallestDownload } from '@ci-hub/common/types';

/**
 * Standardized AI environment variables injected into an app's `app.env` when
 * that app opts in via `hub_integration.inference`.
 *
 * These follow a `CI_` prefix convention so apps can discover inference
 * capabilities uniformly — regardless of whether the Hub is using a local
 * Ollama instance or a cloud provider.
 */
export interface StandardizedAiEnv {
  /** OpenAI-compatible base URL (Ollama `/v1`, the pool proxy, or a cloud provider). */
  CI_LLM_BASE_URL?: string;
  /**
   * API key for the base URL. The engine's key only when the base URL is that engine; the backend's
   * placeholder (`"ollama"`, `"vllm"`, …) when it is this Hub's proxy or a decode override on
   * another server. See `appBearerFor`.
   */
  CI_LLM_API_KEY?: string;
  /** Default chat/general LLM backend model ID, if available. */
  CI_CHAT_MODEL?: string;
  /** Default embedding model backend ID, if available. */
  CI_EMBEDDING_MODEL?: string;
  /** Default vision-capable LLM backend model ID, if available. */
  CI_VISION_MODEL?: string;
  /**
   * The model for an app's background calls (extraction, classification, titling): a smaller
   * installed model of at least 2B that fits beside the chat model, else the chat model itself. See
   * `pickUtilityModel`. Always set when a chat model is.
   */
  CI_UTILITY_MODEL?: string;
  /** Native Ollama URL (not OpenAI-compatible — for direct Ollama API calls). */
  OLLAMA_HOST?: string;
  /**
   * The embedding endpoint as an OpenAI-style base (`…/v1`), the sibling of CI_LLM_BASE_URL: the
   * engine that embeds for the app (see `embeddingBackendFor`), or the pool proxy. Emitted
   * whenever an embedder is. Companion Memory reads it as LLM_EMBEDDING_API_BASE.
   */
  CI_EMBEDDING_BASE_URL?: string;
  /**
   * The same server as CI_EMBEDDING_BASE_URL, as its root without `/v1` — the shape the native
   * Ollama `/api/embed` route hangs off. The name is from when only Ollama embedded; the value has
   * named Lemonade and the pool since. Kept for manifests that still map `ollama_embed_host`;
   * new manifests should map `embedding_base_url`.
   */
  CI_OLLAMA_EMBED_HOST?: string;
  /**
   * Hardware-aware default context window (num_ctx) for the chat model, in
   * tokens, as a string. Scaled to the host's memory, capped by the model's
   * window so apps don't inherit Ollama's oversized memory-based default, and
   * capped by the operator's `inferenceMaxNumCtx` — the engine's own context —
   * so an app never asks for a window that reloads the model. Through the pool
   * the cap is the largest among the nodes serving the model, and the proxy
   * places a request only on nodes whose cap can take its window.
   */
  CI_LLM_NUM_CTX?: string;
  /** Active inference backend (`ollama` | `vllm` | `lemonade` | `omlx` | `cloud`). */
  CI_INFERENCE_BACKEND?: string;
  /** Why no chat model was emitted, when the app declares requirements no available model meets. */
  CI_INFERENCE_ERROR?: string;
  /** The cloud providers the app may use (CI_CLOUD_* + conventional aliases). Additive. */
  cloudProviderEnv?: Record<string, string>;
}

export interface InferenceEnvResolveOptions {
  /**
   * The app the env is for. Selects its entry in the requirement table, so a model it would refuse
   * (no tool calling, a window below its floor) is never emitted as `CI_CHAT_MODEL`.
   */
  appSlug?: string | null;
  /**
   * App-specific floor for the recommended context window (tokens). Overrides the table's value
   * when set. Omit for apps with no minimum — the pure hardware ladder is used.
   */
  minContextLength?: number;
  /**
   * The cloud providers whose keys this app may be given (`cloudKeyProvidersFor`). None when omitted:
   * the app then gets no cloud key, and is not pointed at a cloud provider while local AI is down.
   */
  cloudKeyProviders?: readonly CloudProviderType[];
}

/**
 * Resolves the standardized `CI_*` AI environment variables that the Hub
 * injects into an app's `app.env` when that app opts in via
 * `hub_integration.inference` and `generateEnvFile`.
 *
 * Resolution order per variable:
 *   1. Hub-wide user preference (settings.json)
 *   2. Hardware-aware recommendation from the model registry
 *   3. Omitted (app must handle the variable being absent gracefully)
 */
@Injectable()
export class InferenceEnvResolver {
  constructor(
    private readonly logger: LoggerService,
    private readonly config: ConfigurationService,
    private readonly modelRegistry: ModelRegistryService,
    private readonly hardwareInspector: HardwareInspectorService,
    private readonly ollamaBackend: OllamaBackend,
    private readonly cloudFallback: CloudFallbackService,
    private readonly endpoints: InferenceEndpointService,
    // Optional and last, so a resolver built without it sizes from the catalog as before: it only
    // contributes what a model was measured occupying here (see `probeLocalSizing`).
    @Optional() private readonly memoryManager?: MemoryManagerService,
    // Optional for the same reason: a resolver built without it never keeps a model for an app.
    @Optional() private readonly keptChatModels?: KeptChatModelsService,
  ) {}

  async resolve(options?: InferenceEnvResolveOptions): Promise<StandardizedAiEnv> {
    const requirements = resolveRequirements(options);
    const appLabel = options?.appSlug || 'this app';
    const cloudProviders = cloudProvidersForApp(this.cloudFallback, options?.cloudKeyProviders ?? []);
    const cloudProviderEnv = buildCloudProviderEnv(cloudProviders);
    const fallbackCloud = cloudProviders[0];

    const preferences = this.config.getInferencePreferences();
    // The chat model this app keeps because the one chosen for it did not download (#2662).
    const kept = options?.appSlug ? (this.keptChatModels?.keptFor(options.appSlug) ?? null) : null;
    // Shared with the credentials.env path: resolves an unknown *or* an unavailable
    // `inferenceBackend` preference down to a healthy local Ollama before anyone considers cloud.
    const {
      backendType,
      backend,
      health: backendHealth,
      ready: backendReady,
    } = await this.endpoints.resolveActiveBackend(preferences.preferredBackend, 'InferenceEnvResolver');
    // Whose model list `backendHealth` is, when the engine answered: see `trackedPullCounts`.
    const listedBy = backendReady ? backendType : null;

    // Multi-Hub pooling: once any peer is connected, the app's requests go through this Hub's pool
    // proxy, so the chat model comes from what the pool serves — see selectPoolChatModel. Decided
    // before the "backend not ready" exit, because a node whose own backend is down but whose
    // peers are healthy used to hand its apps no inference env at all.
    const poolRouting = await this.endpoints.resolvePoolRouting('InferenceEnvResolver');
    const poolChoice = poolRouting?.spansPeers
      ? selectPoolChatModel({
          appSlug: appLabel,
          inventory: poolRouting.inventory,
          catalog: this.modelRegistry.getCatalog() ?? [],
          preferredId: preferences.preferredModel,
          keptId: kept?.engineId ?? null,
          requirements,
        })
      : null;

    // `spansPeers`, not `poolRouting`: with `poolRouteAppsAlways` on and no peer connected the
    // proxy fronts this node's own backends, so a local backend that is down leaves the pool with
    // nothing to serve either — bail exactly as a peerless Hub did before.
    if (!backendReady && !poolChoice?.engineId && (fallbackCloud || !poolRouting?.spansPeers)) {
      if (fallbackCloud) {
        const env: StandardizedAiEnv = {
          CI_INFERENCE_BACKEND: 'cloud',
          cloudProviderEnv,
        };
        if (fallbackCloud.baseUrl) env.CI_LLM_BASE_URL = fallbackCloud.baseUrl;
        if (fallbackCloud.apiKey) env.CI_LLM_API_KEY = fallbackCloud.apiKey;
        if (fallbackCloud.defaultModel) env.CI_CHAT_MODEL = fallbackCloud.defaultModel;
        this.logger.info(
          `[InferenceEnvResolver] ${backendType} unavailable; using cloud ${fallbackCloud.provider} as primary ` +
            `(${cloudProviders.length} provider(s) provisioned)`,
        );
        return env;
      }
      this.logger.warn(`[InferenceEnvResolver] ${backendType} unavailable and ${appLabel} has no cloud provider to use; omitting AI env.`);
      return {};
    }

    const backendBaseUrl = backend.getBaseUrl();
    const profile = await this.hardwareInspector.getProfile();

    // ── Base URL + API key ────────────────────────────────────────────────
    const decodeOverride = preferences.preferredDecodeEndpoint?.trim();
    const decodeOrigin = decodeOverride?.replace(/\/$/, '').replace(/\/v1$/, '');
    const baseUrl = decodeOrigin ? `${decodeOrigin}/v1` : `${backendBaseUrl}/v1`;
    // The engine's own credential. It goes into the env only if the app ends up talking to the
    // engine directly, which is decided after pool routing below.
    const configuredVllmKey = preferences.preferredVllmApiKey?.trim();
    const engineKey = (backendType === 'vllm' && configuredVllmKey) || (backendType === 'omlx' ? omlxAppApiKey() : backend.getApiKey?.()?.trim());

    // ── Chat model ────────────────────────────────────────────────────────
    let chatCurated: CuratedModel | undefined;
    let chatModel: string | undefined;
    let chatServedLocally = true;
    let chatError: string | undefined;
    if (poolChoice) {
      chatCurated = poolChoice.model ?? undefined;
      chatModel = poolChoice.engineId ?? undefined;
      chatServedLocally = poolChoice.servedLocally;
      chatError = poolChoice.error ?? undefined;
      this.logger.info(
        `[InferenceEnvResolver] ${appLabel}: pool chat=${chatModel ?? 'none'} source=${poolChoice.source} ` +
          `servedBy=${poolChoice.servedBy.join(',') || 'none'}${poolChoice.preferredNote ? ` (${poolChoice.preferredNote})` : ''}`,
      );
    } else {
      const local = this.resolveLocalChatModel(
        backendType,
        backendHealth.modelsLoaded ?? [],
        listedBy,
        preferences.preferredModel,
        profile,
        requirements,
        appLabel,
        kept,
      );
      chatCurated = local.curated;
      chatModel = local.engineId;
      chatError = local.error;
    }

    // ── Embedding model + dedicated embed host ────────────────────────────
    // The chat engine embeds for itself when the catalog gives it an embedder, so
    // the app's chat host and embed host name one engine and one card budget. Only
    // an engine with no embedder (vLLM, oMLX) borrows a healthy Ollama — probed
    // here only in that case. The host and the model must name the same engine:
    // with chat on Lemonade and Ollama healthy, this used to emit Ollama's host
    // with Lemonade's embedder id. The choice is `embeddingBackendFor`, shared
    // with the bootstrap credentials.
    const encodeOverride = preferences.preferredEncodeEndpoint?.trim();
    const activeEmbeds = catalogEmbedsOn(this.modelRegistry, { backend: backendType, preferredId: preferences.preferredEmbeddingModel, profile });
    const ollamaHealth =
      activeEmbeds || backendType === 'ollama'
        ? null
        : await this.ollamaBackend.healthCheck().catch((err) => {
            const message = err instanceof Error ? err.message : String(err);
            this.logger.warn(`[InferenceEnvResolver] ollama (embeddings fallback) health check failed: ${message}`);
            return { running: false, healthy: false, modelsLoaded: [] as string[] };
          });
    const embedBackend = embeddingBackendFor(backendType, {
      activeEmbeds,
      ollamaHealthy:
        backendType === 'ollama' ? backendHealth.running && backendHealth.healthy : Boolean(ollamaHealth?.running && ollamaHealth.healthy),
    });
    const embedOnOllama = embedBackend === 'ollama' && backendType !== 'ollama';
    const embedServed = (embedOnOllama ? ollamaHealth?.modelsLoaded : backendHealth.modelsLoaded) ?? [];
    const embedder = embedBackend
      ? pickEmbeddingModel(this.modelRegistry, {
          backend: embedBackend,
          preferredId: preferences.preferredEmbeddingModel,
          profile,
          served: embedServed,
        })
      : null;
    // The id the engine serves it under: Lemonade 10.x lists a Hub-registered embedder as `user.<id>`.
    const embeddingModel = embedder ? embedderEngineId(embedder, embedServed, embedOnOllama ? this.ollamaBackend : backend) : undefined;
    let embedHost: string | undefined;
    if (embedOnOllama) {
      embedHost = this.ollamaBackend.getBaseUrl();
    } else if (embedBackend) {
      embedHost = backendBaseUrl;
    }
    if (encodeOverride) {
      embedHost = encodeOverride.replace(/\/$/, '').replace(/\/v1$/, '');
    }

    // ── Vision model ──────────────────────────────────────────────────────
    let visionModel: string | undefined;
    if (preferences.preferredVisionModel) {
      const curated = this.modelRegistry.getCuratedModel(preferences.preferredVisionModel);
      if (curated?.backend === backendType && curated?.metadata?.capabilities?.vision) {
        visionModel = curated.backendModelId;
      }
    }
    if (!visionModel) {
      const recommended = this.modelRegistry.getRecommendedVisionModel(profile.tier, backendType, profile);
      const isHere = recommended && this.isInstalled(recommended, backendHealth.modelsLoaded ?? [], listedBy);
      // The recommended one is the best for the tier, whether or not this computer has it or has room for it: a 16 GB laptop
      // chats with a 4B model and was told to use a 12B one for images. The chat model is there, so it takes them if it can.
      const chatSeesImages = chatServedLocally && chatCurated?.backend === backendType && chatCurated.metadata?.capabilities?.vision;
      visionModel = !isHere && chatSeesImages ? chatModel : recommended?.backendModelId;
    }

    const env: StandardizedAiEnv = {
      CI_LLM_BASE_URL: baseUrl,
      CI_INFERENCE_BACKEND: backendType,
    };
    // OLLAMA_HOST is Ollama's native (non-OpenAI-compatible) protocol URL — only meaningful,
    // and only ever populated, when Ollama is the active backend.
    if (backendType === 'ollama') env.OLLAMA_HOST = backendBaseUrl;
    // The embeddings host names the engine that embeds: the chat engine itself when
    // the catalog gives it an embedder, else the Ollama it borrows one from.
    if (embedHost) {
      env.CI_OLLAMA_EMBED_HOST = embedHost;
      env.CI_EMBEDDING_BASE_URL = `${embedHost.replace(/\/$/, '')}/v1`;
    }
    if (chatModel) env.CI_CHAT_MODEL = chatModel;
    else if (chatError) env.CI_INFERENCE_ERROR = chatError;
    // Only a model this node serves can be judged to fit beside the chat model; a pool-served chat
    // model runs on a peer whose memory this node cannot see, so the app gets the chat model.
    if (chatModel) {
      const utility =
        chatCurated && chatServedLocally
          ? pickUtilityModel({
              chat: chatCurated,
              installed: (this.modelRegistry.getCatalog() ?? []).filter(
                (m) => m.modality === 'llm' && m.backend === backendType && this.isInstalled(m, backendHealth.modelsLoaded ?? [], listedBy),
              ),
              profile: { effectiveInferenceMemoryMb: Math.min(profile.effectiveInferenceMemoryMb, sharedGraphicsLimitMb(profile, backendType)) },
            })
          : undefined;
      env.CI_UTILITY_MODEL =
        utility && utility.id !== chatCurated?.id ? handoutIdForCatalogModel(utility, backendHealth.modelsLoaded ?? []) : chatModel;
      if (env.CI_UTILITY_MODEL !== chatModel) {
        this.logger.info(`[InferenceEnvResolver] ${appLabel}: utility=${env.CI_UTILITY_MODEL} beside chat=${chatModel}`);
      }
    }
    if (embeddingModel) env.CI_EMBEDDING_MODEL = embeddingModel;
    if (visionModel) env.CI_VISION_MODEL = visionModel;

    // Context window for the chat model, so apps don't inherit Ollama's oversized memory-based
    // default (e.g. 262144 on unified-memory APUs). Sized from this node's memory only when this
    // node serves the model, and capped at what the engine that will serve it runs at; see
    // handoutContextLength.
    if (chatCurated && chatModel) {
      // What a token of context costs THIS model, on how many slots, and what it was last measured
      // occupying here, before falling back to the fixed ladder and the catalog (see
      // `probeLocalSizing`). Only a model this node serves can be measured: a peer's is not
      // measurable from here, so a pool-served model keeps the heuristic. The load path reads the
      // same three sources against the same ceiling; it differs by the app's floor and cap, and it
      // asks the model's own engine where this asks the active one.
      const askOllama = chatServedLocally && backendType === 'ollama';
      const [sizing, residentContextLength, servedContextLength, ceilingMb] = await Promise.all([
        chatServedLocally
          ? probeLocalSizing({
              backendType,
              backend,
              model: chatCurated,
              profile,
              statedOllamaSlots: preferences.ollamaSlots,
              sightings: this.memoryManager,
            })
          : null,
        askOllama ? this.ollamaBackend.residentContextLength(chatCurated.backendModelId) : null,
        // Asked for the id the app is handed: a host-managed engine may serve a model the catalog row
        // does not name (the runtime fallback above, or a --served-model-name alias).
        chatServedLocally ? Promise.resolve(backend.servedContextLength?.(chatModel) ?? null).catch(() => null) : null,
        // Not counting what the model itself holds now, or a resident model is sized against itself.
        // Asked of the model's own engine: a pool model served here need not be on the active one.
        chatServedLocally ? handoutCeilingMb(this.memoryManager, profile, chatCurated) : modelMemoryCeilingMb(profile),
      ]);
      // Through the pool, the largest cap among the nodes serving the model — the proxy places a
      // request only on nodes whose cap can take its window, so no smaller node binds (see
      // `poolContextCap`); this node's own cap on the direct path.
      const localContextCap = this.endpoints.localContextCap();
      const maxContextLength = poolChoice ? poolChoice.contextCap : localContextCap;
      const sized = handoutContextLength({
        model: chatCurated,
        servedLocally: chatServedLocally,
        effectiveInferenceMemoryMb: ceilingMb,
        minContextLength: requirements.minContextLength,
        kvMbPerToken: sizing?.kvMbPerToken ?? null,
        fixedKvMb: sizing?.fixedKvMb ?? null,
        weightMb: sizing?.weightMb ?? null,
        kvSlots: sizing?.kvSlots ?? null,
        sighting: sizing?.sighting ?? null,
        maxContextLength,
      });
      // Never above the one window Lemonade or vLLM serves this model at to every caller.
      const served = capHandoutAtServedWindow({
        appSlug: appLabel,
        engineId: chatModel,
        backendType,
        numCtx: sized,
        servedContextLength: servedContextLength ?? null,
        minContextLength: requirements.minContextLength,
      });
      const numCtx = served.numCtx;
      env.CI_LLM_NUM_CTX = String(numCtx);
      for (const note of served.notes) {
        this.logger.warn(`[InferenceEnvResolver] ${note}`);
      }
      for (const note of describeContextHandout({
        appSlug: appLabel,
        engineId: chatModel,
        numCtx,
        maxContextLength,
        minContextLength: requirements.minContextLength,
        residentContextLength: residentContextLength ?? null,
        ...(poolChoice && chatServedLocally ? { localContextCap } : {}),
      })) {
        this.logger.warn(`[InferenceEnvResolver] ${note}`);
      }
    } else if (chatModel && chatServedLocally && !chatCurated) {
      const servedContextLength = await Promise.resolve(backend.servedContextLength?.(chatModel) ?? null).catch(() => null);
      if (servedContextLength && servedContextLength > 0) {
        env.CI_LLM_NUM_CTX = String(servedContextLength);
      }
    }

    if (Object.keys(cloudProviderEnv).length > 0) {
      env.cloudProviderEnv = cloudProviderEnv;
    }

    const routed = this.endpoints.applyPoolRouting(
      { openAiBaseUrl: env.CI_LLM_BASE_URL, ollamaHost: env.OLLAMA_HOST, ollamaEmbedHost: env.CI_OLLAMA_EMBED_HOST },
      poolRouting,
      'InferenceEnvResolver',
    );
    env.CI_LLM_BASE_URL = routed.openAiBaseUrl;
    if (env.OLLAMA_HOST) env.OLLAMA_HOST = routed.ollamaHost;
    if (env.CI_OLLAMA_EMBED_HOST && routed.ollamaEmbedHost) {
      env.CI_OLLAMA_EMBED_HOST = routed.ollamaEmbedHost;
      env.CI_EMBEDDING_BASE_URL = `${routed.ollamaEmbedHost.replace(/\/$/, '')}/v1`;
    }
    // Against the URL the app is actually handed: through the pool proxy, or to a decode override
    // on another server, the engine key would reach a server it does not belong to.
    env.CI_LLM_API_KEY = appBearerFor({ endpointUrl: env.CI_LLM_BASE_URL, backendType, engineUrl: backendBaseUrl, engineKey });

    this.logger.info(
      `[InferenceEnvResolver] backend=${backendType} chat=${chatModel ?? 'none'} embedding=${embeddingModel ?? 'none'} ` +
        `vision=${visionModel ?? 'none'} baseUrl=${env.CI_LLM_BASE_URL} backendReady=${backendReady} pool=${poolRouting !== null} ` +
        `cloudProviders=${cloudProviders.length}${chatError && !chatModel ? ` error="${chatError}"` : ''}`,
    );

    return env;
  }

  /**
   * The chat model when the app talks to this node's backend directly.
   *
   * Prefer a model that is actually present on the active backend: this env is written into an
   * app's app.env with no pre-pull on this path, so naming a merely-recommended (but unpulled) model
   * would 404 on the app's first request. Resolution: preference-if-installed → best installed
   * recommended model → preference, then top recommendation, as a last resort when nothing on this
   * backend is pulled yet. Every step skips a model the app's requirements rule out.
   */
  private resolveLocalChatModel(
    backendType: InferenceBackendType,
    modelsLoaded: string[],
    listedBy: InferenceBackendType | null,
    preferredId: string | null,
    profile: Awaited<ReturnType<HardwareInspectorService['getProfile']>>,
    requirements: AppInferenceRequirements,
    appLabel: string,
    kept: { engineId: string; choice: string } | null,
  ): { curated?: CuratedModel; engineId?: string; error?: string } {
    const rejected: Array<{ engineId: string; unmet: string[] }> = [];
    const suitable = (model: CuratedModel | undefined): model is CuratedModel => {
      if (!model) return false;
      const check = checkModelRequirements(model, requirements);
      if (check.verdict === 'fails') {
        if (this.isInstalled(model, modelsLoaded, listedBy) && !rejected.some((r) => r.engineId === model.backendModelId)) {
          rejected.push({ engineId: model.backendModelId, unmet: check.unmet });
        }
        return false;
      }
      return true;
    };

    const preferredCurated = preferredId ? this.modelRegistry.getCuratedModel(preferredId) : undefined;
    if (preferredId && modelsLoaded.includes(preferredId)) {
      const catalogChatHere = preferredCurated?.backend === backendType && preferredCurated.modality === 'llm';
      const nonChat = (preferredCurated != null && preferredCurated.modality !== 'llm') || /embed/i.test(preferredId);
      // Same rule as the credentials handout: a file the operator saved, which the catalog has no
      // chat row for, is the chat model. A recommended catalog model on the same disk is not.
      if (!catalogChatHere && !nonChat && this.servedModelVerdict(preferredId, backendType, requirements) !== 'fails') {
        return { engineId: preferredId };
      }
    }
    const backendPreferredCurated = preferredCurated?.backend === backendType ? preferredCurated : undefined;
    const llmCandidates = this.modelRegistry
      .getRecommendedModelsForHardware(profile.tier, profile)
      .filter((m) => m.modality === 'llm' && m.backend === backendType);

    let chatCurated: CuratedModel | undefined;
    if (backendPreferredCurated && this.isInstalled(backendPreferredCurated, modelsLoaded, listedBy) && suitable(backendPreferredCurated)) {
      chatCurated = backendPreferredCurated;
    } else {
      // Before any fallback: the model this app kept when the chosen one did not download, while this
      // engine still has it. A fallback is a model the person may have unticked (#2662).
      const keptChat = kept ? this.keptLocalChat(kept.engineId, backendType, modelsLoaded, requirements) : null;
      if (kept && keptChat) {
        this.logger.info(
          `[InferenceEnvResolver] ${appLabel}: keeping chat model ${kept.engineId}; the chosen chat model ${kept.choice} did not download`,
        );
        return keptChat;
      }
      /*
       * ⚠ WITH NO MODEL CHOSEN, THE SETUP WIZARD'S DEFAULT, RANKED BY THE LIST THE WIZARD SHOWS.
       * `llmCandidates` is read at `profile.tier` while the wizard reads the onboarding tier: for a card
       * the container runtime cannot reach yet, those differ. A Hub restored after pairing skips the
       * wizard, so its apps run on what the wizard would have marked (`installedDefaultChatModel`).
       * For an app with requirements it also leads when the chosen model is missing or the app cannot run
       * it, as on the bootstrap.env path (`AppCredentialsService`), so a model ticked under Other Models
       * counts here too (#2538). Every other app keeps waiting for the chosen model, as before.
       */
      const wizardDefault =
        preferredId && !hasInferenceRequirements(requirements)
          ? undefined
          : this.wizardDefault(backendType, modelsLoaded, listedBy, profile, suitable);
      if (wizardDefault && !preferredId) {
        this.logger.info(
          `[InferenceEnvResolver] ${appLabel}: no chat model chosen yet; handing out the setup wizard's default ${wizardDefault.backendModelId}`,
        );
      }
      chatCurated = wizardDefault ?? llmCandidates.find((m) => this.isInstalled(m, modelsLoaded, listedBy) && suitable(m));
    }
    if (!chatCurated) {
      // An app with requirements gets the model the bootstrap.env pre-pull fetches for it, which is the
      // one the setup wizard names: the smallest suitable recommendation, read at the wizard's tier (#2538).
      // Naming the top one left Hermes on MiniMax M2 230B, which nothing downloads.
      const wizardTier = onboardingTier(profile, (gpu, ram) => this.hardwareInspector.computeTier(gpu, ram));
      const smallestSuitable = () =>
        smallestDownload(
          (this.modelRegistry.getRecommendedModelsForHardware(wizardTier, profile) ?? []).filter(
            (m) => m.modality === 'llm' && m.backend === backendType && suitable(m),
          ),
        );
      chatCurated =
        backendPreferredCurated && suitable(backendPreferredCurated)
          ? backendPreferredCurated
          : hasInferenceRequirements(requirements)
            ? smallestSuitable()
            : llmCandidates.find((m) => suitable(m));
      if (chatCurated) {
        this.logger.warn(
          `[InferenceEnvResolver] no recommended ${backendType} chat model is pulled yet; ` +
            `emitting ${chatCurated.backendModelId} — apps will 404 until it is pulled.`,
        );
      }
    }
    // The engine's own spelling when it lists the model under another name (oMLX does not list the
    // catalog's), which is also what the `includes` below must look for.
    let engineId = chatCurated ? handoutIdForCatalogModel(chatCurated, modelsLoaded) : undefined;
    // Host-managed vLLM/Lemonade can serve models outside the Hub catalog (e.g. an
    // operator's existing `vllm serve` on :8000). When nothing catalog-shaped matches
    // but the backend reports loaded models, emit the first runtime id so apps get a
    // working default instead of omitting CI_CHAT_MODEL entirely.
    const runtimeFallback = () => modelsLoaded.find((id) => this.servedModelVerdict(id, backendType, requirements) !== 'fails');
    if (engineId && modelsLoaded.length > 0 && backendType !== 'ollama' && !modelsLoaded.includes(engineId)) {
      const runtimeModel = runtimeFallback();
      if (runtimeModel) {
        this.logger.info(`[InferenceEnvResolver] catalog chat model ${engineId} is not loaded on ${backendType}; using runtime ${runtimeModel}`);
        engineId = runtimeModel;
      }
    } else if (!engineId && modelsLoaded.length > 0 && backendType !== 'ollama') {
      engineId = runtimeFallback();
      if (engineId) this.logger.info(`[InferenceEnvResolver] no catalog ${backendType} chat model matched runtime; using ${engineId}`);
    }

    if (!engineId && rejected.length > 0) {
      return { error: describeNoSuitableChatModel({ appSlug: appLabel, requirements, rejected, scope: 'local' }) };
    }
    return { curated: chatCurated, engineId };
  }

  /** `engineId`, which an app kept (KeptChatModelsService), while this engine lists it and the app can run it. */
  private keptLocalChat(
    engineId: string,
    backendType: InferenceBackendType,
    modelsLoaded: string[],
    requirements: AppInferenceRequirements,
  ): { curated?: CuratedModel; engineId: string } | null {
    if (!modelsLoaded.some((id) => sameModelId(id, engineId))) return null;
    // Matched as the presence check above is, so `gemma3` still meets the `gemma3:latest` row's requirements check.
    const row = (this.modelRegistry.getCatalog() ?? []).find(
      (m) => m.backend === backendType && m.modality === 'llm' && (isServedModelForCatalog(m, [engineId]) || sameModelId(m.backendModelId, engineId)),
    );
    if (checkModelRequirements(row ?? null, requirements).verdict === 'fails') return null;
    return { curated: row, engineId };
  }

  /** The setup wizard's Default among the models this backend has, skipping ones `suitable` rules out. */
  private wizardDefault(
    backendType: InferenceBackendType,
    modelsLoaded: string[],
    listedBy: InferenceBackendType | null,
    profile: Awaited<ReturnType<HardwareInspectorService['getProfile']>>,
    suitable: (model: CuratedModel) => boolean,
  ): CuratedModel | undefined {
    return installedDefaultChatModel({
      registry: this.modelRegistry,
      profile,
      computeTier: (gpu, ram) => this.hardwareInspector.computeTier(gpu, ram),
      backend: backendType,
      isInstalled: (model) => this.isInstalled(model, modelsLoaded, listedBy),
      accept: suitable,
    });
  }

  /** The catalog's verdict on a host-served engine id, or `unverified` when no catalog row matches it. */
  private servedModelVerdict(engineId: string, backendType: InferenceBackendType, requirements: AppInferenceRequirements) {
    const row = (this.modelRegistry.getCatalog() ?? []).find(
      (m) => m.backend === backendType && m.modality === 'llm' && isServedModelForCatalog(m, [engineId]),
    );
    return checkModelRequirements(row ?? null, requirements).verdict;
  }

  /**
   * True when the model is on disk on the active backend, or tracked as pulled/loaded/pinned where
   * that still counts: `listedBy` names the engine whose answer `modelsLoaded` is (see `trackedPullCounts`).
   */
  private isInstalled(model: CuratedModel, modelsLoaded: string[], listedBy: InferenceBackendType | null): boolean {
    const trackedPulled = trackedPullCounts(this.modelRegistry.getTrackedModel(model.id), listedBy);
    if (model.backend === 'vllm' || model.backend === 'omlx') {
      return trackedPulled || isServedModelForCatalog(model, modelsLoaded);
    }
    return isCatalogModelInstalled(model, modelsLoaded, trackedPulled, this.modelRegistry.getCatalogBackendModelIds());
  }
}

/** The table's requirements for `appSlug`, with an explicit `minContextLength` taking precedence. */
function resolveRequirements(options: InferenceEnvResolveOptions | undefined): AppInferenceRequirements {
  const fromTable = appInferenceRequirements(options?.appSlug);
  if (options?.minContextLength === undefined) {
    return fromTable;
  }
  return { ...fromTable, minContextLength: options.minContextLength };
}
