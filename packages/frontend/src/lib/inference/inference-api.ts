import {
  cancelPullModel,
  getCloudPolicy,
  getCloudProviders,
  getLemonadeStatus,
  getManualEndpointStatus,
  getOllamaStatus,
  getOmlxStatus,
  getOnboardingProfile,
  getPreferences,
  getRocmStatus,
  getRuntimeModels,
  getTrackedModels,
  getVllmStatus,
  loadModel,
  pinModel,
  removeCloudProvider,
  rescanHardware,
  setCloudProvider,
  startPullModel,
  unloadModel,
  unpinModel,
  updatePreferences,
  updateRocmInstallState,
} from '@/api-client/sdk.gen';
import type { CancelModelPullResponseDto } from '@/api-client/types.gen';
import type { CloudProviderStatus, CloudProviderType, InferenceBackendType, TrackedModel } from '@ci-hub/common/types';
import type {
  CloudProviderInput,
  LemonadeStatus,
  HardwareProfileResponse,
  InferencePreferencesResponse,
  RuntimeModelsResponse,
} from '@/modules/onboarding/helpers/ai-setup-types';
import { unwrapSdk, unwrapSdkOrNull } from '@/lib/sdk-unwrap';
import { MASKED_KEY, isMaskedKey } from './masked-key';

const VLLM_PROBE_API_KEY_HEADER = 'x-ci-vllm-api-key';
const OMLX_PROBE_API_KEY_HEADER = 'x-ci-omlx-api-key';

/** The probe header for a key typed but not saved. A masked field sends none, so the Hub probes with its stored key. */
function probeKeyHeaders(header: string, apiKey: string | undefined): Record<string, string> | undefined {
  return apiKey?.trim() && !isMaskedKey(apiKey) ? { [header]: apiKey.trim() } : undefined;
}

const vllmProbeHeaders = (apiKey: string | undefined) => probeKeyHeaders(VLLM_PROBE_API_KEY_HEADER, apiKey);
const omlxProbeHeaders = (apiKey: string | undefined) => probeKeyHeaders(OMLX_PROBE_API_KEY_HEADER, apiKey);

async function unwrap<T>(promise: Promise<{ data?: T; error?: unknown }>): Promise<T> {
  return unwrapSdk(promise);
}

export async function fetchInferenceOnboardingProfile(
  backend?: InferenceBackendType,
  vllmUrl?: string,
  vllmApiKey?: string,
  omlxUrl?: string,
  omlxApiKey?: string,
): Promise<HardwareProfileResponse> {
  const query: Record<string, string> = {};
  if (backend) query.backend = backend;
  if (backend === 'vllm' && vllmUrl?.trim()) query.vllmUrl = vllmUrl.trim();
  if (backend === 'omlx' && omlxUrl?.trim()) query.omlxUrl = omlxUrl.trim();
  const headers = backend === 'vllm' ? vllmProbeHeaders(vllmApiKey) : backend === 'omlx' ? omlxProbeHeaders(omlxApiKey) : undefined;
  return unwrap(
    getOnboardingProfile({
      query: Object.keys(query).length > 0 ? query : undefined,
      headers,
    } as Parameters<typeof getOnboardingProfile>[0]),
  ) as Promise<HardwareProfileResponse>;
}

export async function fetchInferencePreferences(): Promise<InferencePreferencesResponse | null> {
  try {
    return (await unwrap(getPreferences())) as InferencePreferencesResponse;
  } catch {
    return null;
  }
}

export async function fetchInferenceTrackedModels(): Promise<TrackedModel[]> {
  const tracked = await unwrapSdkOrNull(getTrackedModels());
  return (tracked ?? []) as TrackedModel[];
}

/** `POST /inference/models/pull/start`'s body (`PullStartResult` in the backend). The SDK types it `unknown`. */
export interface PullStartReply {
  status: 'already_installed' | 'queued' | 'in_progress' | 'skipped' | 'error';
  reason?: string;
}

export async function startInferenceModelPull(modelId: string, bestEffort = true): Promise<PullStartReply | null> {
  return ((await unwrap(startPullModel({ body: { modelId, bestEffort } } as Parameters<typeof startPullModel>[0]))) ?? null) as PullStartReply | null;
}

/**
 * Ask the Hub to stop wanting `modelId`: drop it from the download queue, stop its download, or forget
 * a download of it that failed. A model already downloaded is left alone. With `onlyFailed` it only
 * forgets the failed download and leaves a retry of it alone.
 */
export async function cancelInferenceModelPull(modelId: string, options?: { onlyFailed?: boolean }): Promise<CancelModelPullResponseDto> {
  return unwrap(cancelPullModel({ body: { modelId, ...(options?.onlyFailed ? { onlyFailed: true } : {}) } }));
}

export async function fetchRocmInstallStatus<T = unknown>(): Promise<T | null> {
  return unwrapSdkOrNull(getRocmStatus()) as Promise<T | null>;
}

export async function saveRocmInstallState(body: Record<string, unknown>): Promise<void> {
  await unwrap(updateRocmInstallState({ body } as Parameters<typeof updateRocmInstallState>[0]));
}

export async function fetchInferenceRuntimeModels(backend: InferenceBackendType): Promise<RuntimeModelsResponse> {
  return unwrap(getRuntimeModels({ query: { backend } } as Parameters<typeof getRuntimeModels>[0])) as Promise<RuntimeModelsResponse>;
}

/**
 * The providers Settings > AI lists as set up: each that holds a key and each set to another server
 * without one. A key entered for that one goes to its server, so it is listed with the URL.
 */
export async function fetchConfiguredCloudProviders(): Promise<CloudProviderInput[]> {
  try {
    const providers = (await unwrap(getCloudProviders())) as CloudProviderStatus[];
    return providers
      .filter((p) => p.configured || p.baseUrl)
      .map((p) => ({
        provider: p.provider,
        apiKey: p.configured ? MASKED_KEY : '',
        enabled: p.enabled,
        ...(p.configured ? { stored: true } : {}),
        ...(p.baseUrl ? { baseUrl: p.baseUrl } : {}),
      }));
  } catch {
    return [];
  }
}

export interface CloudFallbackPolicy {
  allowCloudFallback: boolean;
  hasCloudFallback: boolean;
  envFlag: string;
}

/**
 * Whether `CI_HUB_ALLOW_CLOUD_FALLBACK=true` allows automatic failover from local engines
 * to configured cloud providers. Returns null if older test mocks stub out the SDK helper.
 */
export async function fetchCloudFallbackPolicy(): Promise<CloudFallbackPolicy | null> {
  try {
    return await unwrapSdkOrNull<CloudFallbackPolicy>(getCloudPolicy());
  } catch {
    return null;
  }
}

export async function rescanInferenceHardware(): Promise<void> {
  await unwrap(rescanHardware());
}

export async function saveInferencePreferences(body: {
  backend: InferenceBackendType;
  model?: string | null;
  embeddingModel?: string | null;
  visionModel?: string | null;
  vllmApiKey?: string | null;
  vllmUrl?: string | null;
  omlxUrl?: string | null;
  omlxApiKey?: string | null;
  decodeEndpoint?: string | null;
  encodeEndpoint?: string | null;
}): Promise<void> {
  await unwrap(
    updatePreferences({
      body: {
        backend: body.backend,
        // `null` clears the stored value. `undefined` is left out of the JSON, and the Hub
        // then keeps what is already on disk. Coercing `null` to `undefined` made a cleared
        // model or vLLM key impossible to remove.
        model: body.model,
        embeddingModel: body.embeddingModel,
        visionModel: body.visionModel,
        vllmApiKey: body.vllmApiKey,
        vllmUrl: body.vllmUrl,
        omlxUrl: body.omlxUrl,
        omlxApiKey: body.omlxApiKey,
        decodeEndpoint: body.decodeEndpoint,
        encodeEndpoint: body.encodeEndpoint,
      },
    } as Parameters<typeof updatePreferences>[0]),
  );
}

/**
 * Store oMLX's API key and change nothing else. A save names a backend, so this sends the one the Hub
 * has (or `fallbackBackend` when it has none yet) and leaves every other field out.
 */
export async function saveOmlxApiKey(apiKey: string, fallbackBackend: InferenceBackendType): Promise<void> {
  const preferences = await fetchInferencePreferences();
  await saveInferencePreferences({ backend: preferences?.preferredBackend ?? fallbackBackend, omlxApiKey: apiKey });
}

export async function fetchVllmInstallStatus(url?: string, apiKey?: string) {
  const query = url?.trim() ? { url: url.trim() } : undefined;
  const headers = vllmProbeHeaders(apiKey);
  return unwrap(getVllmStatus({ query, headers } as Parameters<typeof getVllmStatus>[0]));
}

/** Probe the operator's oMLX server, with a key typed but not saved yet when there is one. */
export async function fetchOmlxInstallStatus(url?: string, apiKey?: string) {
  const query = url?.trim() ? { url: url.trim() } : undefined;
  const headers = omlxProbeHeaders(apiKey);
  return unwrap(getOmlxStatus({ query, headers } as Parameters<typeof getOmlxStatus>[0]));
}

export async function fetchManualEndpointStatus(url: string) {
  return unwrap(getManualEndpointStatus({ query: { url } } as Parameters<typeof getManualEndpointStatus>[0]));
}

/** Probe the configured Lemonade server through its standard /v1/health endpoint. */
export async function fetchLemonadeInstallStatus(): Promise<LemonadeStatus> {
  return unwrap(getLemonadeStatus()) as Promise<LemonadeStatus>;
}

export async function saveCloudProviderConfig(body: { provider: CloudProviderType; apiKey?: string; enabled: boolean }): Promise<void> {
  await unwrap(setCloudProvider({ body } as Parameters<typeof setCloudProvider>[0]));
}

/** Delete the key the Hub holds for `provider`; a save cannot, since a blank key there keeps the stored one. */
export async function removeCloudProviderConfig(provider: CloudProviderType): Promise<void> {
  await unwrap(removeCloudProvider({ path: { provider } }));
}

/**
 * Load a model into the selected backend. A catalog id goes through the Hub's fit and window.
 * An engine id the catalog does not know is loaded by that name, keeping the window saved on the file.
 */
export async function loadInferenceModel(modelId: string, backend: InferenceBackendType): Promise<void> {
  const result = (await unwrap(loadModel({ body: { modelId, backend } }))) as { success?: boolean; message?: string } | undefined;
  if (result?.success === false) {
    throw new Error(result.message ?? `Could not load ${modelId}`);
  }
}

export async function pinInferenceModel(modelId: string): Promise<void> {
  // A refused pin (over the pin budget, or the model cannot be made to fit) is a 201 with
  // `success: false`, not an HTTP error — surface it, or callers report a pin that never happened.
  const result = (await unwrap(pinModel({ body: { modelId } }))) as { success?: boolean; message?: string } | undefined;
  if (result?.success === false) {
    throw new Error(result.message ?? `Could not pin ${modelId}`);
  }
}

export async function unpinInferenceModel(modelId: string): Promise<void> {
  await unwrap(unpinModel({ body: { modelId } }));
}

/**
 * Take a model out of its engine's memory. The Hub then tracks it as `pulled` — pinned no more —
 * so the next Save pins it again through the load path, which is the one way to make the engine
 * pick up new load options: a pin of a model that is already resident reloads nothing.
 */
export async function unloadInferenceModel(modelId: string, backend?: InferenceBackendType): Promise<void> {
  await unwrap(unloadModel({ body: { modelId, ...(backend ? { backend } : {}) } }));
}

export async function fetchOllamaInstallStatus() {
  return unwrap(getOllamaStatus());
}
