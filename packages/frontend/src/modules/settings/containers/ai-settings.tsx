import { asLegacyTranslate } from '@/lib/i18n/legacy-translate';
import {
  type CloudFallbackPolicy,
  cancelInferenceModelPull,
  fetchCloudFallbackPolicy,
  fetchConfiguredCloudProviders,
  fetchInferenceOnboardingProfile,
  fetchInferencePreferences,
  fetchInferenceRuntimeModels,
  fetchInferenceTrackedModels,
  fetchLemonadeInstallStatus,
  fetchOllamaInstallStatus,
  fetchOmlxInstallStatus,
  fetchVllmInstallStatus,
  loadInferenceModel,
  pinInferenceModel,
  removeCloudProviderConfig,
  rescanInferenceHardware,
  saveCloudProviderConfig,
  saveInferencePreferences,
  saveOmlxApiKey,
  unloadInferenceModel,
  unpinInferenceModel,
} from '@/lib/inference/inference-api';
import { backendDisplayName } from '@/lib/inference/backend-names';
import { MASKED_KEY, isMaskedKey } from '@/lib/inference/masked-key';
import { POLLING } from '@/lib/polling-budget';
import { describePullStartError, ensurePullsStarted, waitForModelPulls } from '@/lib/inference/tracked-models';
import { Button } from '@/components/ui/Button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/Dialog';
import { Skeleton } from '@/components/ui/Skeleton/Skeleton';
import { RefreshCw, Loader2 } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useSearchParams } from 'react-router';
import { toast } from 'sonner';
import type { CloudProviderInput, HardwareProfileResponse, RuntimeModelInfo } from '@/modules/onboarding/helpers/ai-setup-types';
import type { CuratedModel, InferenceBackendType, ModelState, TrackedModel } from '@ci-hub/common/types';
import { SystemOverview } from '@/modules/onboarding/components/ai-setup/system-overview';
import { BackendSelectionCard } from '@/modules/onboarding/components/ai-setup/backend-selection-card';
import { CloudProviderCard } from '@/modules/onboarding/components/ai-setup/cloud-provider-card';
import { ResourceSummaryBar } from '@/modules/onboarding/components/ai-setup/resource-summary-bar';
import { inferenceMemoryMb } from '@/modules/onboarding/helpers/onboarding-model-selection';
import { ModelCard } from '@/modules/onboarding/components/ai-setup/primitives';
import { ModelContextNote } from '@/modules/onboarding/components/ai-setup/model-context-note';
import { ModelIcon } from '@/modules/onboarding/components/ai-setup/icons';
import { modelTags, modelMeta, modelScores } from '@/modules/onboarding/components/ai-setup/model-selection-card';
import { OtherModelsSection } from '@/modules/onboarding/components/ai-setup/model-selection-card';
import { VllmSetupCard } from '@/modules/onboarding/components/ai-setup/vllm-setup-card';
import { OmlxSetupCard } from '@/modules/onboarding/components/ai-setup/omlx-setup-card';
import { ManualEndpointsCard } from '@/modules/onboarding/components/ai-setup/manual-endpoints-card';
import { LemonadeSetupCard } from '@/modules/onboarding/components/ai-setup/lemonade-setup-card';
import { LocalAiExposureNotice } from '@/modules/onboarding/components/ai-setup/local-ai-exposure-notice';
import { OllamaSetupCard } from '@/modules/onboarding/components/ai-setup/ollama-setup-card';
import type { LemonadeStatus, OmlxStatus, OllamaStatus, VllmStatus } from '@/modules/onboarding/helpers/ai-setup-types';
import {
  EMBEDDING_INFERENCE_BACKEND,
  hubDownloadSelection,
  isHubLoadableBackend,
  hiddenInferenceBackends,
  recommendedInferenceBackend,
  unavailableInferenceBackends,
} from '@/modules/onboarding/helpers/inference-backend-availability';
import { useTranslation } from 'react-i18next';

// Role classifiers — mirror the onboarding AI-setup step so settings resolves the same defaults.
// Only LLMs can be the agent default; embeddings / speech models must never become the chat model.
const isAgentModel = (model: CuratedModel) => model.modality === 'llm';
const isEmbeddingModel = (model: CuratedModel) => model.modality === 'embedding';
const isVisionModel = (model: CuratedModel) => model.modality === 'llm' && model.metadata?.capabilities?.vision === true;

// Tracked states that mean "this model is on its way in, or already here". Typed against the state
// union so a state added to `ModelState` has to be considered here rather than silently excluded.
const TRACKED_SELECTED_STATES: ModelState[] = ['pulling', 'pulled', 'loading', 'loaded', 'pinned'];

// Share backend compatibility between saving and confirmation so the dialog cannot
// describe a different outcome. vLLM chat continues to use Ollama embeddings.
const isCompatibleWithBackend = (model: CuratedModel, backend: InferenceBackendType) =>
  model.backend === backend || (model.backend === EMBEDDING_INFERENCE_BACKEND && isEmbeddingModel(model));

type ModelIndex = Map<string, CuratedModel>;

const indexAvailableModels = (profile: HardwareProfileResponse): ModelIndex => new Map(profile.availableModels.map((model) => [model.id, model]));

const compatibleSelection = (availableModelById: ModelIndex, backend: InferenceBackendType, selectedIds: string[]): string[] =>
  selectedIds.filter((modelId) => {
    const model = availableModelById.get(modelId);
    return model ? isCompatibleWithBackend(model, backend) : false;
  });

// Limit confirmation and unpinning to Hub-loadable models so the dialog does not
// promise to remove pins that Save leaves untouched.
const unpinnablePins = (availableModelById: ModelIndex, pinnedIds: Iterable<string>): string[] =>
  [...pinnedIds].filter((modelId) => isHubLoadableBackend(availableModelById.get(modelId)?.backend));

// The Hub lost its connection to the engine. That doesn't say the engine is down: a running Ollama bound to
// loopback refuses the Docker bridge and a firewall drops it. Keep this in step with the patterns in
// ollama-host-bridge.ts on the Hub; `aborted` is Node's word for a stream cut off mid-download.
const ENGINE_UNREACHABLE =
  /ECONNREFUSED|ECONNRESET|ECONNABORTED|EHOSTUNREACH|ENETUNREACH|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|UND_ERR_CONNECT_TIMEOUT|ConnectTimeoutError|network unreachable|socket hang up|fetch failed|\baborted\b|timeout of \d+ms exceeded/;

/** The engine whose embedders Save ranks for `backend`: itself on Ollama, else the shared embedding engine. */
const embeddingBackendFor = (backend: InferenceBackendType): InferenceBackendType => (backend === 'ollama' ? backend : EMBEDDING_INFERENCE_BACKEND);

/**
 * The catalog model an id names: its catalog id, its engine id, Lemonade's `user.` spelling of that, or
 * Ollama's `name:latest` for a model pulled without a tag, which the catalog spells `name`. Taken for an
 * unknown chat model, `nomic-embed-text:latest` became the chat model the next Save wrote, and a page
 * that read it back as a stored choice kept writing it.
 */
const catalogModelFor = (models: Iterable<CuratedModel>, id: string): CuratedModel | undefined => {
  const untagged = id.endsWith(':latest') ? id.slice(0, -':latest'.length) : null;
  let folded: CuratedModel | undefined;
  for (const model of models) {
    if (model.id === id || model.backendModelId === id || `user.${model.backendModelId}` === id) return model;
    if (!folded && untagged && model.backendModelId === untagged) folded = model;
  }
  return folded;
};

/**
 * The catalog id of a stored model when it runs on `backend` and can fill the role (`match`), else
 * null. Save keeps it in that role while it stays checked; ranking the checked models instead
 * replaced a default of Llama 3.2 3B with Gemma 4 E2B, as chat and vision model, on a save that
 * changed nothing.
 */
const storedRoleModelId = (
  profile: HardwareProfileResponse,
  backend: InferenceBackendType,
  storedId: string | null | undefined,
  match: (model: CuratedModel) => boolean,
): string | null => {
  if (!storedId) return null;
  const model = catalogModelFor(profile.availableModels, storedId);
  return model && model.backend === backend && match(model) ? model.id : null;
};

/** The saved preferences Save keeps per role, from the last preferences read. */
interface StoredRoleModels {
  /** The engine the preferences were read for. */
  backend: InferenceBackendType | null;
  chat: string | null;
  vision: string | null;
  embedding: string | null;
}

/**
 * The saved chat model Save keeps on `backend`. One the engine downloaded under its own name is not
 * in the catalog, so it stays the choice only on the engine it was saved for.
 */
const storedChatModelId = (profile: HardwareProfileResponse, backend: InferenceBackendType, stored: StoredRoleModels): string | null => {
  if (stored.chat && stored.backend === backend && !catalogModelFor(profile.availableModels, stored.chat)) return stored.chat;
  return storedRoleModelId(profile, backend, stored.chat, isAgentModel);
};

// A null match does not clear the stored preference because serialization drops the
// undefined field. Preference-clearing UI must wait until the API carries explicit null.
const resolvePreferredModelId = (
  profile: HardwareProfileResponse,
  backend: InferenceBackendType,
  match: (model: CuratedModel) => boolean,
  selectedIds: string[],
): string | null => {
  const selectedSet = new Set(selectedIds);
  const recommended = profile.recommendedModels.find((m) => m.backend === backend && match(m) && selectedSet.has(m.id));
  if (recommended) return recommended.id;
  return profile.availableModels.find((m) => m.backend === backend && match(m) && selectedSet.has(m.id))?.id ?? null;
};

export const AiSettingsContainer = () => {
  const { t } = useTranslation();
  const [searchParams] = useSearchParams();
  const rocmSectionRef = useRef<HTMLDivElement>(null);
  const [loading, setLoading] = useState(true);
  const [rescanning, setRescanning] = useState(false);
  const [saving, setSaving] = useState(false);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [profile, setProfile] = useState<HardwareProfileResponse | null>(null);
  const [selectedModelIds, setSelectedModelIds] = useState<string[]>([]);
  const [selectedBackend, setSelectedBackend] = useState<InferenceBackendType>('ollama');
  const [cloudProviders, setCloudProviders] = useState<CloudProviderInput[]>([]);
  const [cloudPolicy, setCloudPolicy] = useState<CloudFallbackPolicy | null>(null);
  const [pinnedModelIds, setPinnedModelIds] = useState<Set<string>>(new Set());
  const [trackedModels, setTrackedModels] = useState<Record<string, TrackedModel>>({});
  const [runtimeModels, setRuntimeModels] = useState<RuntimeModelInfo[]>([]);
  const [runtimeModelsLoading, setRuntimeModelsLoading] = useState(false);
  const [runtimeDiscoveryUnavailable, setRuntimeDiscoveryUnavailable] = useState(false);
  const [vllmApiKey, setVllmApiKey] = useState('');
  const [vllmUrl, setVllmUrl] = useState('');
  const [omlxUrl, setOmlxUrl] = useState('');
  const [omlxApiKey, setOmlxApiKey] = useState('');
  const [decodeEndpoint, setDecodeEndpoint] = useState('');
  const [encodeEndpoint, setEncodeEndpoint] = useState('');
  const [ollamaStatus, setOllamaStatus] = useState<OllamaStatus | null>(null);
  const [vllmStatus, setVllmStatus] = useState<VllmStatus | null>(null);
  const [omlxStatus, setOmlxStatus] = useState<OmlxStatus | null>(null);
  const [lemonadeStatus, setLemonadeStatus] = useState<LemonadeStatus | null>(null);
  const [checkingOllama, setCheckingOllama] = useState(false);
  const [checkingVllm, setCheckingVllm] = useState(false);
  const [checkingOmlx, setCheckingOmlx] = useState(false);
  const [checkingLemonade, setCheckingLemonade] = useState(false);
  // Backend the backend-switch effect has already refetched for (set by fetchProfile too, since it
  // fetches profile + runtime models itself); prevents a duplicate fetch right after mount.
  const lastHandledBackendRef = useRef<InferenceBackendType | null>(null);
  // Mirrors for values the stable callbacks / effects below need without retriggering on change.
  const vllmUrlRef = useRef('');
  vllmUrlRef.current = vllmUrl;
  const vllmApiKeyRef = useRef('');
  vllmApiKeyRef.current = vllmApiKey;
  // A stored key shows as the mask, and any edit replaces it whole. A key typed after the dots would
  // still start with them, and the save would keep the stored key.
  const handleVllmApiKeyChange = useCallback((value: string) => {
    setVllmApiKey((current) => (isMaskedKey(current) && value !== current ? value.replace(/•/g, '') : value));
  }, []);
  // The vLLM URL and whether a key is stored, as the Hub last reported them. The Hub sends a stored
  // key only to the server it was saved for, and a save that moves vLLM elsewhere drops it. So the
  // mask leaves the field while the URL differs, and comes back if the URL returns unchanged.
  const [savedVllm, setSavedVllm] = useState({ url: '', keyStored: false });
  const handleVllmUrlChange = useCallback(
    (value: string) => {
      setVllmUrl(value);
      if (!savedVllm.keyStored) return;
      const moved = value.trim() !== savedVllm.url;
      setVllmApiKey((current) => {
        if (moved && isMaskedKey(current)) return '';
        if (!moved && !current) return MASKED_KEY;
        return current;
      });
    },
    [savedVllm],
  );
  const vllmApiKeyNotice =
    savedVllm.keyStored && vllmUrl.trim() !== savedVllm.url && !vllmApiKey.trim() ? t('AI_SETTINGS_VLLM_KEY_NEW_URL') : undefined;
  const omlxUrlRef = useRef('');
  omlxUrlRef.current = omlxUrl;
  const omlxApiKeyRef = useRef('');
  omlxApiKeyRef.current = omlxApiKey;
  // The oMLX key follows the vLLM key's rules: the mask stands for the stored key, any edit replaces
  // it whole, and the stored key belongs to the URL it was saved with.
  const handleOmlxApiKeyChange = useCallback((value: string) => {
    setOmlxApiKey((current) => (isMaskedKey(current) && value !== current ? value.replace(/•/g, '') : value));
  }, []);
  const [savedOmlx, setSavedOmlx] = useState({ url: '', keyStored: false });
  const handleOmlxUrlChange = useCallback(
    (value: string) => {
      setOmlxUrl(value);
      if (!savedOmlx.keyStored) return;
      const moved = value.trim() !== savedOmlx.url;
      setOmlxApiKey((current) => {
        if (moved && isMaskedKey(current)) return '';
        if (!moved && !current) return MASKED_KEY;
        return current;
      });
    },
    [savedOmlx],
  );
  // The key the desktop app just gave oMLX, stored at once: the field then shows the mask, as for a key
  // the Hub already had. The Hub stores it for the saved URL, so while the URL field names another one
  // the field keeps the key itself: a mask would read as the saved URL's key, which Save deletes.
  const handleOmlxAdminKeySet = useCallback(
    async (apiKey: string) => {
      await saveOmlxApiKey(apiKey, selectedBackend);
      setSavedOmlx((saved) => ({ ...saved, keyStored: true }));
      setOmlxApiKey(omlxUrlRef.current.trim() === savedOmlx.url ? MASKED_KEY : apiKey);
    },
    [selectedBackend, savedOmlx.url],
  );
  const omlxApiKeyNotice =
    savedOmlx.keyStored && omlxUrl.trim() !== savedOmlx.url && !omlxApiKey.trim() ? t('AI_SETTINGS_OMLX_KEY_NEW_URL') : undefined;
  const decodeEndpointRef = useRef('');
  decodeEndpointRef.current = decodeEndpoint;
  const encodeEndpointRef = useRef('');
  encodeEndpointRef.current = encodeEndpoint;
  const trackedModelsRef = useRef<TrackedModel[]>([]);
  // The chat, vision and embedding models the Hub has saved, as the last preferences read reported them.
  const storedRoleModelsRef = useRef<StoredRoleModels>({ backend: null, chat: null, vision: null, embedding: null });
  // The saved vision and embedding models Save writes back, each until a checkbox of its role
  // changes. The chat model's equivalent is `chosenChatModelId`, which the page also shows.
  const keptRoleModelsRef = useRef<Pick<StoredRoleModels, 'vision' | 'embedding'>>({ vision: null, embedding: null });
  // Share one catalog index between Save and confirmation so they cannot disagree or
  // rebuild it independently.
  const availableModelById = useMemo<ModelIndex>(() => (profile ? indexAvailableModels(profile) : new Map()), [profile]);

  const applyTrackedModels = useCallback((tracked: TrackedModel[]) => {
    const trackedById = Object.fromEntries(tracked.map((model) => [model.catalogId, model]));
    const pinned = new Set<string>();

    for (const model of tracked) {
      if (model.state === 'pinned') {
        pinned.add(model.catalogId);
      }
    }

    trackedModelsRef.current = tracked;
    setTrackedModels(trackedById);
    setPinnedModelIds(pinned);
  }, []);

  /**
   * Seeds model selection from backend-installed and actively tracked models. The tracked
   * registry is process-local and misses externally loaded models (#1106).
   */
  const seedSelectedModelIds = useCallback((data: HardwareProfileResponse, backend: InferenceBackendType, tracked: TrackedModel[]) => {
    const installed = new Set(data.installedCatalogIds ?? []);
    // Same predicate the save uses. Seeding on a narrower rule would leave a model that the save
    // still acts on permanently unselected, which is the destructive shape this fix exists to close.
    const selected = new Set(
      data.availableModels.filter((model) => installed.has(model.id) && isCompatibleWithBackend(model, backend)).map((model) => model.id),
    );
    for (const model of tracked) {
      if (TRACKED_SELECTED_STATES.includes(model.state)) selected.add(model.catalogId);
    }
    setSelectedModelIds([...selected]);
  }, []);

  const fetchTrackedModels = useCallback(async () => {
    const tracked = await fetchInferenceTrackedModels();
    applyTrackedModels(tracked);
    return tracked;
  }, [applyTrackedModels]);

  const fetchRuntimeModels = useCallback(async (backend: InferenceBackendType) => {
    setRuntimeModelsLoading(true);
    try {
      const runtimeData = await fetchInferenceRuntimeModels(backend);
      setRuntimeModels(runtimeData.models);
      setRuntimeDiscoveryUnavailable(runtimeData.discoveryUnavailable);
    } catch {
      setRuntimeModels([]);
      setRuntimeDiscoveryUnavailable(true);
    } finally {
      setRuntimeModelsLoading(false);
    }
  }, []);

  /** Keeps the saved vision and embedding models for Save when they run on the engine shown. */
  const keepStoredRoleModels = useCallback((data: HardwareProfileResponse, backend: InferenceBackendType) => {
    const stored = storedRoleModelsRef.current;
    keptRoleModelsRef.current = {
      vision: storedRoleModelId(data, backend, stored.vision, isVisionModel),
      embedding: storedRoleModelId(data, embeddingBackendFor(backend), stored.embedding, isEmbeddingModel),
    };
  }, []);

  const fetchProfile = async (isRescan = false, backendOverride?: InferenceBackendType) => {
    if (!isRescan) setLoading(true);
    setError(null);
    try {
      // Load preferences first because the profile's hardware fallback can compute installed
      // models for a backend other than the one shown in settings.
      const prefData = await fetchInferencePreferences();
      if (prefData) {
        setSavedVllm({ url: prefData.preferredVllmUrl?.trim() ?? '', keyStored: Boolean(prefData.preferredVllmApiKey) });
      }
      if (prefData?.preferredVllmApiKey) {
        setVllmApiKey(prefData.preferredVllmApiKey);
      } else if (prefData) {
        // A mask left from an earlier load stands for a key the Hub no longer holds (a save on another
        // engine clears it). Left in the field it reads as stored, and the next save keeps nothing.
        setVllmApiKey((current) => (isMaskedKey(current) ? '' : current));
      }
      if (prefData?.preferredVllmUrl) {
        setVllmUrl(prefData.preferredVllmUrl);
      }
      if (prefData?.preferredOmlxUrl) {
        setOmlxUrl(prefData.preferredOmlxUrl);
      }
      if (prefData) {
        setSavedOmlx({ url: prefData.preferredOmlxUrl?.trim() ?? '', keyStored: Boolean(prefData.preferredOmlxApiKey) });
        setOmlxApiKey((current) => (prefData.preferredOmlxApiKey ? prefData.preferredOmlxApiKey : isMaskedKey(current) ? '' : current));
      }
      if (prefData?.preferredDecodeEndpoint) {
        setDecodeEndpoint(prefData.preferredDecodeEndpoint);
      }
      if (prefData?.preferredEncodeEndpoint) {
        setEncodeEndpoint(prefData.preferredEncodeEndpoint);
      }
      const requestedBackend = backendOverride ?? prefData?.preferredBackend ?? undefined;
      let data = await fetchInferenceOnboardingProfile(requestedBackend);
      // Nothing saved: show an engine that answers. Asked about no engine, the endpoint described
      // the hardware's pick, so ask again when the one shown is different. Settings installs no
      // runner, even in the desktop window, so the desktop's keep-the-pick rule does not apply here.
      const preferredBackend = requestedBackend ?? recommendedInferenceBackend(data, false);
      if (!requestedBackend && preferredBackend !== data.backends.recommended) {
        data = await fetchInferenceOnboardingProfile(preferredBackend);
      }
      setProfile(data);

      // fetchProfile handles initial runtime model fetch to avoid duplicate effect calls.
      lastHandledBackendRef.current = preferredBackend;
      setSelectedBackend(preferredBackend);

      const tracked = await fetchTrackedModels();
      seedSelectedModelIds(data, preferredBackend, tracked);
      const storedPreferred = prefData?.preferredModel;
      storedRoleModelsRef.current = {
        backend: preferredBackend,
        chat: storedPreferred ?? null,
        vision: prefData?.preferredVisionModel ?? null,
        embedding: prefData?.preferredEmbeddingModel ?? null,
      };
      const downloadedChoice = storedPreferred && !catalogModelFor(data.availableModels, storedPreferred) ? storedPreferred : null;
      setChosenChatModelId(storedChatModelId(data, preferredBackend, storedRoleModelsRef.current));
      keepStoredRoleModels(data, preferredBackend);
      if (downloadedChoice) {
        setSelectedModelIds((prev) =>
          prev.filter((id) => {
            const model = data.availableModels.find((candidate) => candidate.id === id);
            return model?.modality !== 'llm' || model.backend !== preferredBackend;
          }),
        );
      }
      await fetchRuntimeModels(preferredBackend);
      void checkOllamaStatus();
      if (preferredBackend === 'vllm') {
        void checkVllmStatus();
      } else if (preferredBackend === 'omlx') {
        void checkOmlxStatus();
      } else if (preferredBackend === 'lemonade') {
        void checkLemonadeStatus();
      }

      const [configured, policy] = await Promise.all([fetchConfiguredCloudProviders(), fetchCloudFallbackPolicy()]);
      if (configured.length > 0) {
        setCloudProviders(configured);
      }
      setCloudPolicy(policy);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      if (!isRescan) setLoading(false);
      setRescanning(false);
    }
  };

  const checkOllamaStatus = async () => {
    setCheckingOllama(true);
    try {
      const data = (await fetchOllamaInstallStatus()) as OllamaStatus;
      setOllamaStatus(data);
      return data;
    } catch {
      setOllamaStatus({ ready: false, running: false, endpointUrl: '' });
      return null;
    } finally {
      setCheckingOllama(false);
    }
  };

  // Same stale-profile defect as the vLLM path (#1105): a model pulled outside the Hub only
  // surfaces after the profile's installedCatalogIds are recomputed.
  const handleRecheckOllama = async () => {
    const status = await checkOllamaStatus();
    if (status?.ready) {
      const data = await fetchInferenceOnboardingProfile(
        selectedBackend,
        selectedBackend === 'vllm' ? vllmUrlRef.current : undefined,
        selectedBackend === 'vllm' ? vllmApiKeyRef.current : undefined,
        selectedBackend === 'omlx' ? omlxUrlRef.current : undefined,
        selectedBackend === 'omlx' ? omlxApiKeyRef.current : undefined,
      );
      setProfile(data);
      seedSelectedModelIds(data, selectedBackend, trackedModelsRef.current);
    }
  };

  const checkVllmStatus = useCallback(async () => {
    setCheckingVllm(true);
    try {
      const data = (await fetchVllmInstallStatus(vllmUrlRef.current, vllmApiKeyRef.current)) as VllmStatus;
      setVllmStatus(data);
      return data;
    } catch {
      setVllmStatus({ ready: false, running: false, endpointUrl: '' });
      return null;
    } finally {
      setCheckingVllm(false);
    }
  }, []);

  // Refresh the profile because only its endpoint recomputes `installedCatalogIds`; a
  // status probe alone misses models served after page load (#1105).
  const handleRecheckVllm = useCallback(async () => {
    const status = await checkVllmStatus();
    if (status?.ready) {
      const data = await fetchInferenceOnboardingProfile('vllm', vllmUrlRef.current, vllmApiKeyRef.current);
      setProfile(data);
      seedSelectedModelIds(data, 'vllm', trackedModelsRef.current);
    }
  }, [checkVllmStatus, seedSelectedModelIds]);

  const checkOmlxStatus = useCallback(async () => {
    setCheckingOmlx(true);
    try {
      const data = (await fetchOmlxInstallStatus(omlxUrlRef.current, omlxApiKeyRef.current)) as OmlxStatus;
      setOmlxStatus(data);
      return data;
    } catch {
      setOmlxStatus({ ready: false, running: false, endpointUrl: '' });
      return null;
    } finally {
      setCheckingOmlx(false);
    }
  }, []);

  const handleRecheckOmlx = useCallback(async () => {
    const status = await checkOmlxStatus();
    if (status?.ready) {
      const data = await fetchInferenceOnboardingProfile('omlx', undefined, undefined, omlxUrlRef.current, omlxApiKeyRef.current);
      setProfile(data);
      seedSelectedModelIds(data, 'omlx', trackedModelsRef.current);
    }
  }, [checkOmlxStatus, seedSelectedModelIds]);

  const checkLemonadeStatus = useCallback(async () => {
    setCheckingLemonade(true);
    try {
      const data = await fetchLemonadeInstallStatus();
      setLemonadeStatus(data);
      return data;
    } catch {
      setLemonadeStatus({ ready: false, running: false, endpointUrl: '' });
      return null;
    } finally {
      setCheckingLemonade(false);
    }
  }, []);

  const handleRecheckLemonade = useCallback(async () => {
    const status = await checkLemonadeStatus();
    if (status?.ready) {
      const data = await fetchInferenceOnboardingProfile('lemonade');
      setProfile(data);
      seedSelectedModelIds(data, 'lemonade', trackedModelsRef.current);
      await fetchRuntimeModels('lemonade');
    }
  }, [checkLemonadeStatus, fetchRuntimeModels, seedSelectedModelIds]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: only on mount
  useEffect(() => {
    fetchProfile();
  }, []);

  useEffect(() => {
    if (searchParams.get('section') !== 'rocm' || loading) return;
    rocmSectionRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }, [loading, searchParams]);

  const handleRescan = async () => {
    setRescanning(true);
    try {
      await rescanInferenceHardware();
      await fetchProfile(true);
    } catch (e) {
      toast.error(t('AI_SETTINGS_RESCAN_FAILED', { error: (e as Error).message }));
      setRescanning(false);
    }
  };

  const handleToggleModel = (modelId: string) => {
    const model = availableModelById.get(modelId);
    if (model?.modality === 'llm') setChosenChatModelId(null);
    if (model && isVisionModel(model)) keptRoleModelsRef.current.vision = null;
    if (model && isEmbeddingModel(model)) keptRoleModelsRef.current.embedding = null;
    setSelectedModelIds((prev) => (prev.includes(modelId) ? prev.filter((id) => id !== modelId) : [...prev, modelId]));
  };

  /** Catalog id for an engine id, including Lemonade's `user.` spelling. */
  const catalogIdForEngineModel = (engineId: string): string | null => catalogModelFor(availableModelById.values(), engineId)?.id ?? null;

  // Unload is the one memory action the page offers directly, because nothing else reaches it:
  // deselect + Save only unpins (bookkeeping), and select + Save pins through a load that skips a
  // model already resident. So an engine running a model with stale load options — the Lemonade
  // embedder without its batch flags, 2026-09-30 — could not be made to pick up new ones from here.
  // After an unload the model is tracked as `pulled`, so the next Save pins (loads) it again.
  const [unloadingModelId, setUnloadingModelId] = useState<string | null>(null);
  const [loadingModelId, setLoadingModelId] = useState<string | null>(null);
  /**
   * The chat model Save writes instead of the first checked recommended model: the saved one, or one
   * chosen from Downloaded Models. A catalog id, or an engine id the catalog does not have, so a file
   * Lemonade downloaded under its own name stays the model the apps restart with.
   */
  const [chosenChatModelId, setChosenChatModelId] = useState<string | null>(null);
  // One button for both places a resident model appears. It lives inside a `<label>` on the
  // recommended cards, so the click must not reach the label — that would toggle the selection.
  // `outline`, not `ghost`: ghost's hover is the accent fill, which on the dark card background is
  // almost invisible, so the button read as inert text. A border at rest and a clear fill on hover
  // says it can be clicked.
  const unloadButton = (modelId: string) => (
    <Button
      variant="outline"
      size="sm"
      className="hover:border-primary/60 hover:bg-primary/10 hover:text-primary"
      onClick={(event) => {
        event.preventDefault();
        event.stopPropagation();
        void handleUnloadModel(modelId);
      }}
      loading={unloadingModelId === modelId}
      disabled={unloadingModelId !== null || saving}
      data-testid={`unload-model-${modelId}`}
    >
      {t('AI_SETTINGS_UNLOAD')}
    </Button>
  );

  // A failed download keeps its Error chip until the model downloads or the chip is dismissed here.
  const dismissButton = (modelId: string) => (
    <Button
      variant="outline"
      size="sm"
      className="hover:border-primary/60 hover:bg-primary/10 hover:text-primary"
      onClick={(event) => {
        event.preventDefault();
        event.stopPropagation();
        void handleDismissFailedDownload(modelId);
      }}
      disabled={saving}
      data-testid={`dismiss-model-error-${modelId}`}
    >
      {t('AI_SETTINGS_DISMISS_ERROR')}
    </Button>
  );

  // Only the failed download is forgotten: a retry of it waiting in the Hub's queue still runs.
  const handleDismissFailedDownload = async (modelId: string) => {
    try {
      await cancelInferenceModelPull(modelId, { onlyFailed: true });
      await fetchTrackedModels();
    } catch (e) {
      toast.error(t('AI_SETTINGS_DISMISS_ERROR_FAILED', { error: describePullStartError(e) }));
    }
  };

  const handleUnloadModel = async (modelId: string) => {
    setUnloadingModelId(modelId);
    try {
      await unloadInferenceModel(modelId, selectedBackend);
      await fetchTrackedModels();
      await fetchRuntimeModels(selectedBackend);
      toast.success(t('AI_SETTINGS_UNLOADED', { model: availableModelById.get(modelId)?.displayName ?? modelId }));
    } catch (e) {
      toast.error(t('AI_SETTINGS_UNLOAD_FAILED', { error: (e as Error).message }));
    } finally {
      setUnloadingModelId(null);
    }
  };

  // Keep `profile` out of the dependency list because the effect replaces it with a fresh
  // object; adding it causes an unbounded refetch loop (#1109).
  const hasProfileRef = useRef(false);
  hasProfileRef.current = profile !== null;

  // Refresh profile + runtime models whenever user changes inference backend in settings.
  useEffect(() => {
    if (!hasProfileRef.current) return;
    if (lastHandledBackendRef.current === selectedBackend) return;
    lastHandledBackendRef.current = selectedBackend;
    void fetchInferenceOnboardingProfile(
      selectedBackend,
      selectedBackend === 'vllm' ? vllmUrlRef.current : undefined,
      selectedBackend === 'vllm' ? vllmApiKeyRef.current : undefined,
      selectedBackend === 'omlx' ? omlxUrlRef.current : undefined,
      selectedBackend === 'omlx' ? omlxApiKeyRef.current : undefined,
    )
      .then((data) => {
        // A reply for an engine the page has since left would seed its models and choices over the
        // engine now shown.
        if (lastHandledBackendRef.current !== selectedBackend) return;
        setProfile(data);
        // Re-seed the checkboxes for the new backend from server truth (see seedSelectedModelIds).
        seedSelectedModelIds(data, selectedBackend, trackedModelsRef.current);
        // A model chosen on one engine is no choice on another.
        setChosenChatModelId(storedChatModelId(data, selectedBackend, storedRoleModelsRef.current));
        keepStoredRoleModels(data, selectedBackend);
      })
      .catch((e: Error) => {
        toast.error(t('AI_SETTINGS_LOAD_FAILED', { error: e.message }));
      });
    fetchRuntimeModels(selectedBackend);
    if (selectedBackend === 'vllm') {
      void checkVllmStatus();
    } else if (selectedBackend === 'omlx') {
      void checkOmlxStatus();
    } else if (selectedBackend === 'lemonade') {
      void checkLemonadeStatus();
    }
  }, [selectedBackend, fetchRuntimeModels, checkVllmStatus, checkOmlxStatus, checkLemonadeStatus, seedSelectedModelIds, keepStoredRoleModels, t]);

  const hasActiveTransfers = Object.values(trackedModels).some((model) => ['pulling', 'loading', 'unloading'].includes(model.state));

  useEffect(() => {
    if (!saving && !hasActiveTransfers) return;

    void fetchTrackedModels();
    const intervalId = window.setInterval(() => {
      void fetchTrackedModels();
    }, POLLING.MODEL_PULL_MS);

    return () => {
      window.clearInterval(intervalId);
    };
  }, [fetchTrackedModels, hasActiveTransfers, saving]);

  const handleLoadModel = async (engineId: string) => {
    setLoadingModelId(engineId);
    try {
      await loadInferenceModel(engineId, selectedBackend);
      const catalogId = catalogIdForEngineModel(engineId);
      const curated = catalogId ? availableModelById.get(catalogId) : undefined;
      // An embedder (or any catalog model that does not chat) is only loaded, under whichever name the
      // engine lists it (see catalogModelFor).
      const chatModel = !curated || curated.modality === 'llm';
      if (chatModel) {
        const chatId = catalogId ?? engineId;
        setChosenChatModelId(chatId);
        setSelectedModelIds((prev) => {
          const withoutOtherLlms = prev.filter((id) => {
            const model = availableModelById.get(id);
            return model?.modality !== 'llm' || model.backend !== selectedBackend;
          });
          return catalogId ? [...withoutOtherLlms, catalogId] : withoutOtherLlms;
        });
      }
      await fetchRuntimeModels(selectedBackend);
      await fetchTrackedModels();
      toast.success(
        chatModel
          ? t('AI_SETTINGS_LOADED', { model: curated?.displayName ?? engineId })
          : t('AI_SETTINGS_LOADED_NOT_CHAT', { model: curated.displayName }),
      );
    } catch (e) {
      toast.error(t('AI_SETTINGS_MODEL_LOAD_FAILED', { error: (e as Error).message }));
    } finally {
      setLoadingModelId(null);
    }
  };

  const handleSave = async () => {
    setSaving(true);
    try {
      if (!profile) {
        toast.error(t('AI_SETTINGS_PROFILE_NOT_READY'));
        return;
      }

      const compatibleSelectedModelIds = compatibleSelection(availableModelById, selectedBackend, selectedModelIds);

      const checkboxPreferred = resolvePreferredModelId(profile, selectedBackend, isAgentModel, compatibleSelectedModelIds);
      // A kept model that is no longer checked (Load in Downloaded Models unchecks the other LLMs, a
      // Re-check drops one the engine stopped serving) is ranked again like the rest.
      const kept = (modelId: string | null) => (modelId && compatibleSelectedModelIds.includes(modelId) ? modelId : null);
      // An engine id the catalog does not have has no checkbox, so only a catalog chat model must be checked.
      const preferredModel =
        (chosenChatModelId && availableModelById.has(chosenChatModelId) ? kept(chosenChatModelId) : chosenChatModelId) ?? checkboxPreferred;
      const preferredEmbeddingModel =
        kept(keptRoleModelsRef.current.embedding) ??
        resolvePreferredModelId(profile, embeddingBackendFor(selectedBackend), isEmbeddingModel, compatibleSelectedModelIds);
      const preferredVisionModel =
        kept(keptRoleModelsRef.current.vision) ?? resolvePreferredModelId(profile, selectedBackend, isVisionModel, compatibleSelectedModelIds);

      // Cloud keys first so the debounced AI-app restart (from preferences) sees them.
      // Masked keys (`••••`) omit apiKey so the Hub keeps the stored secret. A stored key whose field
      // was cleared is deleted: sent as a blank key, the Hub would keep it. So is a provider removed
      // while it had a URL and no key, which a save cannot reset to the provider's own server.
      for (const cp of cloudProviders) {
        if ((cp.stored && !cp.apiKey.trim()) || cp.removed) {
          await removeCloudProviderConfig(cp.provider);
          // The refetch after the save keeps the old list when no provider is left, so drop it here.
          setCloudProviders((prev) => prev.filter((other) => other.provider !== cp.provider));
        } else if (cp.apiKey.trim() && !isMaskedKey(cp.apiKey)) {
          await saveCloudProviderConfig({ provider: cp.provider, apiKey: cp.apiKey, enabled: cp.enabled });
        } else if (isMaskedKey(cp.apiKey)) {
          await saveCloudProviderConfig({ provider: cp.provider, enabled: cp.enabled });
        }
      }

      await saveInferencePreferences({
        backend: selectedBackend,
        model: preferredModel,
        embeddingModel: preferredEmbeddingModel,
        visionModel: preferredVisionModel,
        // A field still showing the mask is left out, and the Hub keeps the key it has stored.
        vllmApiKey: selectedBackend === 'vllm' ? (isMaskedKey(vllmApiKey) ? undefined : vllmApiKey.trim() || null) : null,
        vllmUrl: selectedBackend === 'vllm' ? vllmUrl.trim() || null : null,
        omlxUrl: selectedBackend === 'omlx' ? omlxUrl.trim() || null : null,
        // Left out when another engine is saved, so the stored key stays for the default oMLX URL. A
        // custom oMLX URL is cleared above, and the Hub drops the key with it: a key belongs to its server.
        omlxApiKey: selectedBackend === 'omlx' ? (isMaskedKey(omlxApiKey) ? undefined : omlxApiKey.trim() || null) : undefined,
        decodeEndpoint: decodeEndpoint.trim() || null,
        encodeEndpoint: encodeEndpoint.trim() || null,
      });

      // Include every backend the Hub downloads for, so a saved preference cannot point to a selected
      // model that was never downloaded. Only Ollama and Lemonade models are pinned after: oMLX loads
      // a model on its first request.
      const backendOf = (modelId: string) => availableModelById.get(modelId)?.backend;
      const pullableSelectedModelIds = hubDownloadSelection(compatibleSelectedModelIds, backendOf);
      const installedIds = new Set(profile.installedCatalogIds ?? []);
      const compatiblePinnedModelIds = unpinnablePins(availableModelById, pinnedModelIds);
      const modelOperationErrors: string[] = [];
      const pullFailureMessage = (modelId: string, reason: string) =>
        ENGINE_UNREACHABLE.test(reason)
          ? t('AI_SETTINGS_ENGINE_UNREACHABLE', {
              engine: backendDisplayName(availableModelById.get(modelId)?.backend ?? selectedBackend),
              model: modelId,
              reason,
            })
          : `Failed to pull ${modelId}: ${reason}`;
      // An oMLX model oMLX already lists needs nothing: there is no pin to follow the download.
      const requestedPulls = pullableSelectedModelIds.filter(
        (modelId) => !compatiblePinnedModelIds.includes(modelId) && (isHubLoadableBackend(backendOf(modelId)) || !installedIds.has(modelId)),
      );

      if (requestedPulls.length > 0) {
        // Report a refusal now; waiting on it would only run out the ten-minute timeout.
        const refusedById = await ensurePullsStarted(requestedPulls, false);
        for (const [modelId, reason] of Object.entries(refusedById)) {
          modelOperationErrors.push(pullFailureMessage(modelId, reason));
        }
        const modelsToPull = requestedPulls.filter((modelId) => !refusedById[modelId]);

        const pullResult = await waitForModelPulls(modelsToPull, profile.installedCatalogIds ?? [], { timeoutMs: 600_000 });
        for (const [modelId, message] of Object.entries(pullResult.errorsById)) {
          modelOperationErrors.push(pullFailureMessage(modelId, message));
        }

        for (const modelId of modelsToPull) {
          if (pullResult.errorsById[modelId]) continue;
          if (!pullResult.pulledIds.has(modelId) && pullResult.progressById[modelId] !== 100) {
            modelOperationErrors.push(`Failed to pull ${modelId}: timed out`);
            continue;
          }
          if (!isHubLoadableBackend(backendOf(modelId))) continue;

          try {
            await pinInferenceModel(modelId);
          } catch (e) {
            modelOperationErrors.push(`Failed to pin ${modelId}: ${(e as Error).message}`);
          }
        }
      }

      // Unpin models that were deselected
      for (const modelId of compatiblePinnedModelIds) {
        if (!compatibleSelectedModelIds.includes(modelId)) {
          try {
            await unpinInferenceModel(modelId);
          } catch (e) {
            modelOperationErrors.push(`Failed to unpin ${modelId}: ${(e as Error).message}`);
          }
        }
      }

      if (modelOperationErrors.length > 0) {
        // The reasons are the useful part (why a model did not download), so show them and keep the
        // toast up until dismissed rather than flashing a bare count.
        toast.warning(t('AI_SETTINGS_SAVED_WITH_ISSUES', { count: modelOperationErrors.length }), {
          description: modelOperationErrors.join('\n'),
          duration: Number.POSITIVE_INFINITY,
          closeButton: true,
        });
      } else {
        toast.success(t('AI_SETTINGS_SAVED'));
      }
      // Refresh to show updated state
      await fetchProfile(true);
    } catch (e) {
      toast.error(t('AI_SETTINGS_SAVE_FAILED', { message: (e as Error).message }));
    } finally {
      setSaving(false);
    }
  };

  if (loading) {
    return (
      <div className="min-w-0 space-y-5">
        <div className="rounded-lg border border-border bg-card p-5 shadow-sm sm:p-6">
          <div className="flex flex-col items-center gap-4 py-4 text-center">
            <Loader2 role="img" aria-label={t('COMMON_LOADING')} className="h-8 w-8 animate-spin text-primary" />
            <p className="text-sm text-muted-foreground">{t('COMMON_DETECTING_HARDWARE')}</p>
          </div>
          <div className="space-y-4 mt-2">
            <Skeleton className="h-40 w-full rounded-md" />
            <div className="grid min-w-0 grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3 [&>*]:min-w-0">
              {Array.from({ length: 3 }).map((_, i) => (
                // biome-ignore lint/suspicious/noArrayIndexKey: static skeleton count never changes
                <Skeleton key={`sk-${i}`} className="h-40 w-full rounded-md" />
              ))}
            </div>
          </div>
        </div>
      </div>
    );
  }

  if (error || !profile) {
    return (
      <div className="min-w-0 space-y-5">
        <div className="rounded-lg border border-border bg-card p-5 shadow-sm sm:p-6 text-center py-8">
          <p className="text-destructive mb-4">{t('AI_SETTINGS_LOAD_FAILED', { error: String(error) })}</p>
          <Button variant="outline" onClick={() => fetchProfile()}>
            <RefreshCw className="mr-2" size={16} />
            {t('COMMON_RETRY')}
          </Button>
        </div>
      </div>
    );
  }

  const isInsufficient = profile.tier === 'insufficient';
  // The Hub ignores cloud keys until its operator turns cloud fallback on, so the key box stays away until then. A key
  // saved earlier still shows, so that it can be removed.
  const showCloudProviders = cloudPolicy?.allowCloudFallback === true || cloudProviders.length > 0;
  const backendCompatibleRecommendedModels = profile.recommendedModels.filter((model) => isCompatibleWithBackend(model, selectedBackend));
  const backendAvailableModels = profile.availableModels.filter((model) => isCompatibleWithBackend(model, selectedBackend));
  const selectedModels = backendAvailableModels.filter((model) => selectedModelIds.includes(model.id));
  const availableStorageMb = profile.resourceEstimate.availableDiskMb ?? 0;
  const inferenceMemory = inferenceMemoryMb(profile);
  const installedCatalogIds = profile.installedCatalogIds ?? [];

  // The unpin warning applies only when Save will unpin every managed model.
  // A null preferred model clears that stored default on its own, and unmanaged pins stay.
  const saveUnpinsEveryModel =
    compatibleSelection(availableModelById, selectedBackend, selectedModelIds).length === 0 &&
    unpinnablePins(availableModelById, pinnedModelIds).length > 0;

  // Picked as a pair so the heading can never describe a different save than the body.
  const confirmCopy = saveUnpinsEveryModel
    ? { title: 'AI_SETTINGS_CONFIRM_UNPIN_TITLE', description: 'AI_SETTINGS_CONFIRM_UNPIN_DESCRIPTION' }
    : { title: 'AI_SETTINGS_CONFIRM_TITLE', description: 'AI_SETTINGS_CONFIRM_DESCRIPTION' };

  return (
    <div className="min-w-0 space-y-5">
      {/* Hardware overview — same component as FTUE */}
      <div ref={rocmSectionRef}>
        <SystemOverview
          hardware={profile.hardware}
          tier={profile.tier}
          onRescan={handleRescan}
          rescanning={rescanning}
          availableDiskMb={profile.resourceEstimate.availableDiskMb}
          diskTotalMb={profile.resourceEstimate.diskTotalMb}
        />
      </div>

      {!isInsufficient && (
        <>
          {/* Recommended Models — FTUE ModelCard grid */}
          <section className="rounded-lg border border-border bg-card p-5 shadow-sm sm:p-6">
            <h2 className="text-base font-medium  ">{t('COMMON_RECOMMENDED_MODELS')}</h2>
            <p className="text-xs sm:text-sm text-muted-foreground mt-0.5 mb-5">{t('AI_SETTINGS_RECOMMENDED_MODELS_SUBTITLE')}</p>

            {backendCompatibleRecommendedModels.length === 0 ? (
              <p className="text-sm text-muted-foreground">{t('AI_SETTINGS_NO_RECOMMENDED_MODELS')}</p>
            ) : (
              <div className="grid min-w-0 grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3 [&>*]:min-w-0">
                {backendCompatibleRecommendedModels.map((model) => {
                  const isSelected = selectedModelIds.includes(model.id);
                  const tracked = trackedModels[model.id];
                  const statusBadge = (() => {
                    if (!tracked) return null;
                    if (tracked.state === 'pulling' && typeof tracked.pullProgress === 'number')
                      return {
                        text: t('AI_SETTINGS_DOWNLOADING_PROGRESS', { progress: tracked.pullProgress }),
                        cls: 'border-warning/30 bg-warning/10 text-warning',
                      };
                    if (tracked.state === 'pinned')
                      return { text: t('AI_SETTINGS_PINNED_BADGE'), cls: 'border-primary/30 bg-primary/10 text-primary' };
                    if (tracked.state === 'pulled' || tracked.state === 'loaded')
                      return {
                        text: t('AI_SETTINGS_DOWNLOADED_BADGE'),
                        cls: 'border-success/30 bg-success/10 text-success',
                      };
                    if (tracked.state === 'error')
                      return {
                        text: t('AI_SETTINGS_ERROR_BADGE'),
                        cls: 'border-destructive/30 bg-destructive/10 text-destructive',
                      };
                    return {
                      text: tracked.state.charAt(0).toUpperCase() + tracked.state.slice(1),
                      cls: 'border-border bg-foreground/5 text-muted-foreground',
                    };
                  })();
                  const resident = tracked?.state === 'loaded' || tracked?.state === 'pinned';
                  // The Hub keeps the engine's reason with a failed download or load; the save toast shows it once.
                  const failure = tracked?.state === 'error' ? tracked.errorMessage : undefined;
                  return (
                    <ModelCard
                      key={model.id}
                      testId={`model-row-${model.id}`}
                      checkboxTestId={`recommended-model-checkbox-${model.id}`}
                      title={model.displayName}
                      icon={<ModelIcon model={model} />}
                      tags={modelTags(model, asLegacyTranslate(t))}
                      selected={isSelected}
                      onToggle={() => handleToggleModel(model.id)}
                      meta={modelMeta(model)}
                      contextNote={<ModelContextNote plan={profile.contextPlans?.[model.id]} />}
                      scores={modelScores(model)}
                      footer={
                        statusBadge || resident ? (
                          <>
                            {statusBadge && failure ? (
                              <span className="flex min-w-0 flex-col items-start gap-1" title={failure}>
                                <span className={`text-[10px] px-1.5 py-0.5 rounded-md border font-medium ${statusBadge.cls}`}>
                                  {statusBadge.text}
                                </span>
                                <span
                                  className="line-clamp-3 break-words text-[10px] leading-snug text-destructive"
                                  data-testid={`model-error-${model.id}`}
                                >
                                  {failure}
                                </span>
                              </span>
                            ) : statusBadge ? (
                              <span className={`text-[10px] px-1.5 py-0.5 rounded-md border font-medium ${statusBadge.cls}`}>{statusBadge.text}</span>
                            ) : (
                              <span />
                            )}
                            {resident && unloadButton(model.id)}
                            {/* Not for a model on disk: its error is a failed load or pin. Forgetting it drops what the Hub tracks for the model. */}
                            {tracked?.state === 'error' && !installedCatalogIds.includes(model.id) && dismissButton(model.id)}
                          </>
                        ) : undefined
                      }
                    />
                  );
                })}
              </div>
            )}

            {/* Other installable models */}
            {backendAvailableModels.length > backendCompatibleRecommendedModels.length && (
              <div className="mt-4">
                <OtherModelsSection
                  recommendedModels={backendCompatibleRecommendedModels}
                  availableModels={backendAvailableModels}
                  installedCatalogIds={installedCatalogIds}
                  selectedModelIds={selectedModelIds}
                  onToggleModel={handleToggleModel}
                />
              </div>
            )}
          </section>

          {/* Downloaded Models */}
          <section className="rounded-lg border border-border bg-card p-5 shadow-sm sm:p-6">
            <h2 className="text-base font-medium   mb-0.5">{t('AI_SETTINGS_DOWNLOADED_MODELS')}</h2>
            <p className="text-xs text-muted-foreground mb-4">{t('AI_SETTINGS_DOWNLOADED_MODELS_SUBTITLE')}</p>

            {runtimeModelsLoading && <p className="text-sm text-muted-foreground">{t('SETTINGS_NETWORK_LOADING')}</p>}

            {!runtimeModelsLoading && runtimeDiscoveryUnavailable && (
              <div className="rounded-md border border-warning/30 bg-warning/10 px-3 py-2.5 text-xs text-warning">
                {t('AI_SETTINGS_RUNTIME_DISCOVERY_UNAVAILABLE')}
              </div>
            )}

            {!runtimeModelsLoading && !runtimeDiscoveryUnavailable && runtimeModels.length === 0 && (
              <p className="text-sm text-muted-foreground">{t('AI_SETTINGS_NO_ACTIVE_MODELS')}</p>
            )}

            {!runtimeModelsLoading && runtimeModels.length > 0 && (
              <div className="grid min-w-0 grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3 [&>*]:min-w-0">
                {runtimeModels.map((model) => {
                  // A model the engine lists is a catalog model when its id is the catalog's engine
                  // id (or Lemonade's `user.` spelling of it). That id is what the Hub loads and unloads.
                  const catalogId = catalogIdForEngineModel(model.id);
                  const trackedState = catalogId ? trackedModels[catalogId]?.state : undefined;
                  const resident = model.resident === true || trackedState === 'loaded' || trackedState === 'pinned';
                  const actionId = catalogId ?? model.id;
                  const chosen = chosenChatModelId != null && (chosenChatModelId === catalogId || chosenChatModelId === model.id);
                  return (
                    <div
                      key={model.id}
                      className={`flex min-w-0 items-center gap-3 rounded-md border bg-foreground/[0.015] p-4 ${chosen ? 'border-primary' : 'border-border'}`}
                    >
                      <span className="flex-shrink-0 text-foreground/60 [&>*]:size-8">
                        <ModelIcon model={{ id: model.id, displayName: model.name, modality: 'llm', metadata: undefined }} />
                      </span>
                      <div className="min-w-0 flex-1">
                        <div className="text-sm font-medium truncate">{model.name}</div>
                        <div className="text-[11px] text-muted-foreground   truncate">{model.id}</div>
                      </div>
                      {resident ? (
                        unloadButton(actionId)
                      ) : (
                        <Button
                          variant="outline"
                          size="sm"
                          className="hover:border-primary/60 hover:bg-primary/10 hover:text-primary"
                          onClick={() => void handleLoadModel(model.id)}
                          loading={loadingModelId === model.id}
                          disabled={loadingModelId !== null || unloadingModelId !== null || saving}
                          data-testid={`load-model-${model.id}`}
                        >
                          {t('AI_SETTINGS_LOAD')}
                        </Button>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </section>

          <BackendSelectionCard
            recommended={recommendedInferenceBackend(profile, false)}
            available={profile.backends.available}
            selected={selectedBackend}
            onSelect={setSelectedBackend}
            unavailableTypes={profile ? unavailableInferenceBackends(profile) : []}
            hiddenTypes={profile ? hiddenInferenceBackends(profile) : []}
          />

          {/* Ollama's own setup, as onboarding shows it: with Ollama the engine, Settings had no
              card for it, so after onboarding nothing here offered to install it or said it was
              missing. */}
          {selectedBackend === 'ollama' && (
            <section className="rounded-lg border border-border bg-card p-5 shadow-sm sm:p-6 space-y-4" data-testid="ollama-backend-setup">
              <div>
                <h2 className="text-base font-medium">{t('ONBOARDING_OLLAMA_SECTION_TITLE')}</h2>
                <p className="text-xs sm:text-sm text-muted-foreground mt-0.5">{t('ONBOARDING_OLLAMA_SECTION_DESC')}</p>
              </div>
              <OllamaSetupCard status={ollamaStatus} checking={checkingOllama} onRecheck={handleRecheckOllama} />
            </section>
          )}

          {selectedBackend === 'vllm' && (
            <section className="rounded-lg border border-border bg-card p-5 shadow-sm sm:p-6 space-y-4">
              <div>
                <h2 className="text-base font-medium  ">{t('ONBOARDING_VLLM_SECTION_TITLE')}</h2>
                <p className="text-xs sm:text-sm text-muted-foreground mt-0.5">{t('ONBOARDING_VLLM_SECTION_DESC')}</p>
              </div>
              <VllmSetupCard
                status={vllmStatus}
                checking={checkingVllm}
                onRecheck={handleRecheckVllm}
                apiKey={vllmApiKey}
                onApiKeyChange={handleVllmApiKeyChange}
                apiKeyNotice={vllmApiKeyNotice}
                endpointUrl={vllmUrl}
                onEndpointUrlChange={handleVllmUrlChange}
              />
              <div>
                <h3 className="text-sm font-medium">{t('ONBOARDING_EMBEDDINGS_OLLAMA_SECTION_TITLE')}</h3>
                <p className="text-xs text-muted-foreground mt-0.5 mb-3">{t('ONBOARDING_EMBEDDINGS_OLLAMA_SECTION_DESC')}</p>
                <OllamaSetupCard status={ollamaStatus} checking={checkingOllama} onRecheck={handleRecheckOllama} />
              </div>
            </section>
          )}

          {selectedBackend === 'omlx' && (
            <section className="rounded-lg border border-border bg-card p-5 shadow-sm sm:p-6 space-y-4">
              <div>
                <h2 className="text-base font-medium  ">{t('ONBOARDING_OMLX_SECTION_TITLE')}</h2>
                <p className="text-xs sm:text-sm text-muted-foreground mt-0.5">{t('ONBOARDING_OMLX_SECTION_DESC')}</p>
              </div>
              <OmlxSetupCard
                status={omlxStatus}
                checking={checkingOmlx}
                onRecheck={handleRecheckOmlx}
                endpointUrl={omlxUrl}
                onEndpointUrlChange={handleOmlxUrlChange}
                apiKey={omlxApiKey}
                onApiKeyChange={handleOmlxApiKeyChange}
                apiKeyNotice={omlxApiKeyNotice}
                hubHasApiKey={savedOmlx.keyStored || Boolean(omlxApiKey.trim())}
                onAdminKeySet={handleOmlxAdminKeySet}
              />
            </section>
          )}

          {selectedBackend === 'lemonade' && (
            <section className="space-y-4 rounded-lg border border-border bg-card p-5 shadow-sm sm:p-6">
              <div>
                <h2 className="text-base font-medium  ">{t('ONBOARDING_LEMONADE_SECTION_TITLE')}</h2>
                <p className="mt-0.5 text-xs text-muted-foreground sm:text-sm">{t('ONBOARDING_LEMONADE_SECTION_DESC')}</p>
              </div>
              <LemonadeSetupCard status={lemonadeStatus} checking={checkingLemonade} onRecheck={handleRecheckLemonade} />
              <div>
                <h3 className="text-sm font-medium">{t('ONBOARDING_EMBEDDINGS_OLLAMA_SECTION_TITLE')}</h3>
                <p className="text-xs text-muted-foreground mt-0.5 mb-3">{t('ONBOARDING_EMBEDDINGS_OLLAMA_SECTION_DESC')}</p>
                <OllamaSetupCard status={ollamaStatus} checking={checkingOllama} onRecheck={handleRecheckOllama} />
              </div>
            </section>
          )}

          <LocalAiExposureNotice />

          <ManualEndpointsCard
            decodeEndpoint={decodeEndpoint}
            encodeEndpoint={encodeEndpoint}
            onDecodeEndpointChange={setDecodeEndpoint}
            onEncodeEndpointChange={setEncodeEndpoint}
          />

          <ResourceSummaryBar
            selectedModels={selectedModels}
            installedCatalogIds={installedCatalogIds}
            availableStorageMb={availableStorageMb}
            totalMemoryMb={inferenceMemory.totalMb}
            availableMemoryMb={inferenceMemory.freeMb}
          />
        </>
      )}

      {cloudPolicy && (
        <div
          className={`rounded-lg border p-4 text-xs ${
            cloudPolicy.allowCloudFallback ? 'border-warning/40 bg-warning/10 text-foreground' : 'border-border bg-muted/30 text-muted-foreground'
          }`}
          data-testid="cloud-fallback-policy-banner"
        >
          <div className="font-medium text-foreground">
            {cloudPolicy.allowCloudFallback
              ? 'Cloud Inference Fallback Enabled (CI_HUB_ALLOW_CLOUD_FALLBACK=true)'
              : 'Cloud Inference Boundary: Fail-Closed Local Routing (CI_HUB_ALLOW_CLOUD_FALLBACK=false)'}
          </div>
          <p className="mt-1">
            {cloudPolicy.allowCloudFallback
              ? 'Automatic failover to enabled cloud providers is permitted when local engines are unreachable.'
              : 'Hub never forwards local inference prompts to external cloud APIs automatically when local engines are unavailable, and apps are not given any saved cloud key.'}
          </p>
        </div>
      )}

      {showCloudProviders && (
        <CloudProviderCard
          providers={cloudProviders}
          keysUsed={cloudPolicy?.allowCloudFallback !== false}
          insufficientHardware={isInsufficient}
          onUpdate={setCloudProviders}
        />
      )}

      <div className="flex justify-end">
        <Button intent="primary" onClick={() => setConfirmOpen(true)} loading={saving} data-testid="ai-settings-save-btn">
          {t('AI_SETTINGS_SAVE')}
        </Button>
      </div>

      <Dialog open={confirmOpen} onOpenChange={setConfirmOpen}>
        <DialogContent size="sm">
          <DialogHeader>
            <DialogTitle>{t(confirmCopy.title)}</DialogTitle>
          </DialogHeader>
          <DialogDescription data-testid="ai-settings-confirm-description">{t(confirmCopy.description)}</DialogDescription>
          <DialogFooter>
            <Button variant="outline" onClick={() => setConfirmOpen(false)} data-testid="ai-settings-cancel-btn">
              {t('COMMON_CANCEL')}
            </Button>
            <Button
              intent="primary"
              onClick={() => {
                setConfirmOpen(false);
                void handleSave();
              }}
              data-testid="ai-settings-confirm-btn"
            >
              {t('COMMON_CONTINUE')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
};
