import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MemoryRouter } from 'react-router';
import { resetMobileClientCacheForTests } from '@/lib/mobile-connection';
import { TranslatableError } from '@/types/error.types';
import { AiSettingsContainer } from '../ai-settings';
import { toast } from 'sonner';

const {
  fetchInferenceOnboardingProfile,
  fetchInferencePreferences,
  fetchInferenceTrackedModels,
  fetchInferenceRuntimeModels,
  fetchCloudFallbackPolicy,
  fetchConfiguredCloudProviders,
  fetchOllamaInstallStatus,
  fetchVllmInstallStatus,
  fetchLemonadeInstallStatus,
  fetchOmlxInstallStatus,
  saveInferencePreferences,
  saveOmlxApiKey,
  rescanInferenceHardware,
  pinInferenceModel,
  saveCloudProviderConfig,
  removeCloudProviderConfig,
  ensurePullsStarted,
  unpinInferenceModel,
  unloadInferenceModel,
  loadInferenceModel,
  cancelInferenceModelPull,
} = vi.hoisted(() => ({
  fetchInferenceOnboardingProfile: vi.fn(),
  fetchInferencePreferences: vi.fn(),
  fetchInferenceTrackedModels: vi.fn(),
  fetchInferenceRuntimeModels: vi.fn(),
  fetchCloudFallbackPolicy: vi.fn(),
  fetchConfiguredCloudProviders: vi.fn(),
  fetchOllamaInstallStatus: vi.fn(),
  fetchVllmInstallStatus: vi.fn(),
  fetchLemonadeInstallStatus: vi.fn(),
  fetchOmlxInstallStatus: vi.fn(),
  saveInferencePreferences: vi.fn(),
  saveOmlxApiKey: vi.fn(),
  rescanInferenceHardware: vi.fn(),
  pinInferenceModel: vi.fn(),
  saveCloudProviderConfig: vi.fn(),
  removeCloudProviderConfig: vi.fn(),
  ensurePullsStarted: vi.fn(),
  unpinInferenceModel: vi.fn(),
  unloadInferenceModel: vi.fn(),
  loadInferenceModel: vi.fn(),
  cancelInferenceModelPull: vi.fn(),
}));

vi.mock('@/lib/inference/inference-api', () => ({
  fetchInferenceOnboardingProfile,
  fetchInferencePreferences,
  fetchInferenceTrackedModels,
  fetchInferenceRuntimeModels,
  fetchCloudFallbackPolicy,
  fetchConfiguredCloudProviders,
  fetchOllamaInstallStatus,
  fetchVllmInstallStatus,
  fetchLemonadeInstallStatus,
  fetchOmlxInstallStatus,
  saveInferencePreferences,
  saveOmlxApiKey,
  rescanInferenceHardware,
  pinInferenceModel,
  saveCloudProviderConfig,
  removeCloudProviderConfig,
  // ai-settings imports and calls this on the deselection path; without it here that path throws
  // `unpinInferenceModel is not a function` into handleSave's catch and reports a failed save.
  unpinInferenceModel,
  unloadInferenceModel,
  loadInferenceModel,
  cancelInferenceModelPull,
}));

vi.mock('@/lib/inference/tracked-models', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/inference/tracked-models')>();
  return {
    ...actual,
    ensurePullsStarted,
    waitForModelPulls: vi.fn().mockResolvedValue({ errorsById: {}, pulledIds: new Set(), progressById: {}, allDone: true }),
  };
});

vi.mock('sonner', () => ({
  toast: {
    success: vi.fn(),
    error: vi.fn(),
    warning: vi.fn(),
  },
}));

vi.mock('@/components/ui/Button', () => ({
  Button: ({ children, onClick, loading: _loading, ...props }: any) => (
    <button onClick={onClick} {...props}>
      {children}
    </button>
  ),
}));

vi.mock('@/components/ui/Card', () => ({
  Card: ({ children }: any) => <div>{children}</div>,
  CardHeader: ({ children }: any) => <div>{children}</div>,
  CardContent: ({ children }: any) => <div>{children}</div>,
  CardTitle: ({ children }: any) => <div>{children}</div>,
  CardDescription: ({ children }: any) => <div>{children}</div>,
}));

vi.mock('@/components/ui/Skeleton/Skeleton', () => ({
  Skeleton: () => <div data-testid="skeleton" />,
}));

vi.mock('@/modules/onboarding/components/ai-setup/system-overview', () => ({
  SystemOverview: ({ onRescan }: { onRescan: () => Promise<void> }) => (
    <div data-testid="hardware-profile-card">
      <button type="button" data-testid="rescan-btn" onClick={() => void onRescan()}>
        Rescan
      </button>
    </div>
  ),
}));

vi.mock('@/modules/onboarding/components/ai-setup/model-selection-card', () => ({
  modelTags: () => [],
  modelMeta: () => null,
  modelScores: () => ({}),
  RecommendedModels: () => <div data-testid="model-selection-card" />,
  OtherModelsSection: () => null,
}));

vi.mock('@/modules/onboarding/components/ai-setup/primitives', () => ({
  // The status chip and the Unload button ride in the card's footer slot, so the double renders it.
  ModelCard: ({ title, checkboxTestId, selected, onToggle, footer }: any) => (
    <div data-testid={`model-card-${title}`}>
      <input type="checkbox" data-testid={checkboxTestId} checked={selected} onChange={onToggle} readOnly />
      {title}
      {footer}
    </div>
  ),
}));

vi.mock('@/modules/onboarding/components/ai-setup/icons', () => ({
  ModelIcon: () => null,
  LemonadeIcon: () => null,
}));

vi.mock('@/modules/onboarding/components/ai-setup/backend-selection-card', () => ({
  BackendSelectionCard: ({ selected, recommended, onSelect }: any) => (
    <div>
      <div data-testid="selected-backend">{selected}</div>
      <div data-testid="recommended-backend">{recommended}</div>
      <button type="button" data-testid="select-lemonade" onClick={() => onSelect('lemonade')}>
        select lemonade
      </button>
      <button type="button" data-testid="select-vllm" onClick={() => onSelect('vllm')}>
        select vllm
      </button>
    </div>
  ),
}));

vi.mock('@/modules/onboarding/components/ai-setup/cloud-provider-card', () => ({
  // Clearing a field is the card's own job (cloud-provider-card.test.tsx); this double only hands
  // the container what a cleared field reports.
  CloudProviderCard: ({ providers, keysUsed, onUpdate }: any) => (
    <div data-testid="cloud-provider-card" data-keys-used={String(keysUsed)}>
      <span data-testid="cloud-providers-held">{providers.map((provider: any) => provider.provider).join(',')}</span>
      <button
        type="button"
        data-testid="clear-cloud-keys"
        onClick={() => onUpdate(providers.map((provider: any) => ({ ...provider, apiKey: '', enabled: false })))}
      >
        clear
      </button>
      <button
        type="button"
        data-testid="remove-cloud-urls"
        onClick={() => onUpdate(providers.map((provider: any) => (provider.baseUrl ? { ...provider, removed: true } : provider)))}
      >
        remove
      </button>
    </div>
  ),
}));

vi.mock('@/modules/onboarding/components/ai-setup/resource-summary-bar', () => ({
  ResourceSummaryBar: () => <div data-testid="resource-summary-bar" />,
}));

const profile = {
  hardware: {
    gpu: { available: true, vendor: 'nvidia', model: 'RTX', vramMb: 8192, unifiedMemory: false, driverVersion: '1', runtimeAvailable: true },
    npu: { available: false, model: '' },
    ram: { totalMb: 16384, availableMb: 12000 },
    cpu: { arch: 'x86_64', cores: 8, model: 'CPU' },
    effectiveInferenceMemoryMb: 8192,
    tier: 'medium',
  },
  tier: 'medium',
  recommendedModels: [{ id: 'm1', backend: 'vllm', displayName: 'Model 1', runtime: { memoryFootprintMb: 1024 }, requirements: { diskMb: 1000 } }],
  availableModels: [{ id: 'm1', backend: 'vllm', displayName: 'Model 1', runtime: { memoryFootprintMb: 1024 }, requirements: { diskMb: 1000 } }],
  memoryBudget: {
    totalVramMb: 8192,
    totalRamMb: 16384,
    systemReservedRamMb: 2048,
    dockerOverheadMb: 0,
    appContainerBudgetMb: 0,
    modelBudgetVramMb: 7000,
    modelBudgetRamMb: 12000,
    modelUsedVramMb: 0,
    modelUsedRamMb: 0,
    pinnedVramMb: 0,
    pinnedRamMb: 0,
  },
  backends: {
    recommended: 'ollama',
    available: [{ type: 'ollama', running: true, healthy: true }],
  },
  resourceEstimate: {
    totalDiskMb: 1000,
    totalMemoryMb: 1024,
    availableMemoryMb: 7000,
  },
};

// `m1` as an LLM the agent can actually default to, plus a second installed model. `modality` is
// what `isAgentModel` keys off, so without it every role resolves to null regardless of selection.
const llm = (id: string, backend = 'vllm') => ({
  id,
  backend,
  backendModelId: id,
  modality: 'llm',
  displayName: `Model ${id}`,
  runtime: { memoryFootprintMb: 1024 },
  requirements: { diskMb: 1000 },
});

/** A tracked entry the unpin loop would act on — Ollama-backed, since that is all the Hub pins. */
const pinnedTracked = (catalogId: string, backend = 'ollama') => ({
  catalogId,
  backend,
  backendModelId: catalogId,
  state: 'pinned',
  pinned: true,
  memoryUsedMb: 1024,
  requestCount: 0,
});

/** A profile where the backend reports models installed — what the Hub is actually serving. */
const profileWithInstalled = (installedCatalogIds: string[], models = [llm('m1')]) =>
  ({
    ...profile,
    recommendedModels: models,
    availableModels: models,
    installedCatalogIds,
  }) as never;

function renderAiSettings(initialEntry = '/settings?tab=ai') {
  return render(
    <MemoryRouter initialEntries={[initialEntry]}>
      <AiSettingsContainer />
    </MemoryRouter>,
  );
}

describe('AiSettingsContainer', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    fetchInferenceOnboardingProfile.mockResolvedValue(profile);
    fetchInferencePreferences.mockResolvedValue({ preferredBackend: 'vllm' });
    fetchInferenceTrackedModels.mockResolvedValue([]);
    fetchInferenceRuntimeModels.mockResolvedValue({
      backend: 'vllm',
      discoveryUnavailable: false,
      models: [{ id: 'llama3.2:latest', name: 'llama3.2:latest', state: 'loaded' }],
    });
    fetchConfiguredCloudProviders.mockResolvedValue([]);
    fetchCloudFallbackPolicy.mockResolvedValue({ allowCloudFallback: false, hasCloudFallback: false, envFlag: 'CI_HUB_ALLOW_CLOUD_FALLBACK' });
    fetchOllamaInstallStatus.mockResolvedValue({ ready: true, running: true, endpointUrl: 'http://localhost:11434' });
    fetchVllmInstallStatus.mockResolvedValue({ ready: true, running: true, endpointUrl: 'http://localhost:8000' });
    fetchLemonadeInstallStatus.mockResolvedValue({ ready: true, running: true, endpointUrl: 'http://localhost:13305' });
    fetchOmlxInstallStatus.mockResolvedValue({ ready: true, running: true, endpointUrl: 'http://host.docker.internal:8000' });
    saveInferencePreferences.mockResolvedValue(undefined);
    rescanInferenceHardware.mockResolvedValue(undefined);
    removeCloudProviderConfig.mockResolvedValue(undefined);
    ensurePullsStarted.mockResolvedValue({});
  });

  it('loads preferred backend from preferences endpoint', async () => {
    renderAiSettings();

    await waitFor(() => {
      expect(screen.getByTestId('selected-backend')).toHaveTextContent('vllm');
    });

    await waitFor(() => {
      expect(fetchInferenceRuntimeModels).toHaveBeenCalledWith('vllm');
    });
  });

  it('asks the profile endpoint for the stored backend rather than the hardware recommendation', async () => {
    // Asked about no backend, the endpoint answers for whatever it recommends — so
    // `installedCatalogIds` would describe a backend this panel is not showing.
    renderAiSettings();

    await waitFor(() => expect(screen.getByTestId('selected-backend')).toHaveTextContent('vllm'));
    expect(fetchInferenceOnboardingProfile).toHaveBeenCalledWith('vllm');
  });

  it('shows an engine that answers when nothing is saved and the recommended one does not', async () => {
    // An NVIDIA PC with Ollama running and no vLLM, on a Hub that never saved an engine.
    fetchInferencePreferences.mockResolvedValue({});
    fetchInferenceOnboardingProfile.mockImplementation(async (backend?: string) => ({
      ...profile,
      recommendedModels: [llm('m1', 'ollama')],
      availableModels: [llm('m1', 'ollama')],
      installedCatalogIds: backend === 'ollama' ? ['m1'] : [],
      backends: {
        recommended: 'vllm',
        available: [
          { type: 'ollama', running: true, healthy: true, modelsLoaded: 4 },
          { type: 'vllm', running: false, healthy: false, modelsLoaded: 0 },
        ],
      },
    }));

    renderAiSettings();

    await waitFor(() => expect(screen.getByTestId('selected-backend')).toHaveTextContent('ollama'));
    expect(screen.getByTestId('recommended-backend')).toHaveTextContent('ollama');
    // Asked about no engine, the endpoint answered for vLLM; the list shown must be Ollama's.
    expect(fetchInferenceOnboardingProfile).toHaveBeenCalledWith('ollama');
    await waitFor(() => expect(screen.getByTestId('recommended-model-checkbox-m1')).toBeChecked());
    await waitFor(() => expect(fetchInferenceRuntimeModels).toHaveBeenCalledWith('ollama'));
    expect(fetchInferenceRuntimeModels).not.toHaveBeenCalledWith('vllm');
  });

  it('shows an engine that answers in the phone app too, which installs none itself', async () => {
    // The iOS and Android app is a Tauri webview as well, so a Tauri check alone would treat it as the desktop app.
    const tauriWindow = window as Window & { __TAURI_INTERNALS__?: { invoke: () => Promise<unknown> } };
    const userAgent = navigator.userAgent;
    resetMobileClientCacheForTests();
    Object.defineProperty(navigator, 'userAgent', { configurable: true, value: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)' });
    tauriWindow.__TAURI_INTERNALS__ = { invoke: vi.fn().mockResolvedValue(undefined) };
    try {
      fetchInferencePreferences.mockResolvedValue({});
      fetchInferenceOnboardingProfile.mockResolvedValue({
        ...profile,
        backends: {
          recommended: 'vllm',
          available: [
            { type: 'ollama', running: true, healthy: true, modelsLoaded: 4 },
            { type: 'vllm', running: false, healthy: false, modelsLoaded: 0 },
          ],
        },
      });

      renderAiSettings();

      await waitFor(() => expect(screen.getByTestId('selected-backend')).toHaveTextContent('ollama'));
      expect(screen.getByTestId('recommended-backend')).toHaveTextContent('ollama');
    } finally {
      delete tauriWindow.__TAURI_INTERNALS__;
      Object.defineProperty(navigator, 'userAgent', { configurable: true, value: userAgent });
      resetMobileClientCacheForTests();
    }
  });

  it('shows an engine that answers in the desktop window too, because Settings installs none', async () => {
    // The desktop window keeps the hardware's pick in setup, where it installs that engine. Settings never does.
    const tauriWindow = window as Window & { __TAURI_INTERNALS__?: { invoke: () => Promise<unknown> } };
    const userAgent = navigator.userAgent;
    resetMobileClientCacheForTests();
    Object.defineProperty(navigator, 'userAgent', { configurable: true, value: 'Mozilla/5.0 (X11; Linux x86_64)' });
    tauriWindow.__TAURI_INTERNALS__ = { invoke: vi.fn().mockResolvedValue(undefined) };
    try {
      fetchInferencePreferences.mockResolvedValue({});
      fetchInferenceOnboardingProfile.mockResolvedValue({
        ...profile,
        backends: {
          recommended: 'vllm',
          available: [
            { type: 'ollama', running: true, healthy: true, modelsLoaded: 4 },
            { type: 'vllm', running: false, healthy: false, modelsLoaded: 0 },
          ],
        },
      });

      renderAiSettings();

      await waitFor(() => expect(screen.getByTestId('selected-backend')).toHaveTextContent('ollama'));
      expect(screen.getByTestId('recommended-backend')).toHaveTextContent('ollama');
    } finally {
      delete tauriWindow.__TAURI_INTERNALS__;
      Object.defineProperty(navigator, 'userAgent', { configurable: true, value: userAgent });
      resetMobileClientCacheForTests();
    }
  });

  it('persists backend changes on save', async () => {
    const user = userEvent.setup();
    renderAiSettings();

    await waitFor(() => {
      expect(screen.getByTestId('selected-backend')).toHaveTextContent('vllm');
    });

    await user.click(screen.getByTestId('select-lemonade'));
    expect(screen.getByTestId('ai-settings-save-btn')).toHaveTextContent('Save AI Settings');
    await user.click(screen.getByTestId('ai-settings-save-btn'));
    // Saving now goes through a confirmation modal before patching preferences.
    await user.click(screen.getByTestId('ai-settings-confirm-btn'));

    await waitFor(() => {
      expect(saveInferencePreferences).toHaveBeenCalledWith({
        backend: 'lemonade',
        model: null,
        embeddingModel: null,
        visionModel: null,
        vllmApiKey: null,
        vllmUrl: null,
        omlxUrl: null,
        decodeEndpoint: null,
        encodeEndpoint: null,
      });
    });
  });

  // The Hub reports a stored vLLM key as the mask. Saving with the field untouched keeps that key.
  it('keeps the stored vLLM key when its masked field is saved untouched', async () => {
    fetchInferencePreferences.mockResolvedValue({ preferredBackend: 'vllm', preferredVllmApiKey: '••••••••' });
    const user = userEvent.setup();
    renderAiSettings();

    await waitFor(() => expect(screen.getByTestId('selected-backend')).toHaveTextContent('vllm'));
    await user.click(screen.getByTestId('ai-settings-save-btn'));
    await user.click(screen.getByTestId('ai-settings-confirm-btn'));

    await waitFor(() => expect(saveInferencePreferences).toHaveBeenCalled());
    const body = saveInferencePreferences.mock.calls[0]?.[0] as { backend: string; vllmApiKey?: string | null };
    expect(body.backend).toBe('vllm');
    // Left out, not null: null would clear the key.
    expect(body).not.toHaveProperty('vllmApiKey', null);
    expect(body.vllmApiKey).toBeUndefined();
  });

  // The field is a password input, so the mask looks like any key. Typing after the dots enters a new
  // key; read as the mask, the save would have kept the old one.
  it('saves a key typed into the masked field in place of the mask', async () => {
    fetchInferencePreferences.mockResolvedValue({ preferredBackend: 'vllm', preferredVllmApiKey: '••••••••' });
    const user = userEvent.setup();
    renderAiSettings();

    const field = await screen.findByTestId('vllm-api-key-input');
    await waitFor(() => expect(field).toHaveValue('••••••••'));
    await user.type(field, 'sk-new');
    expect(field).toHaveValue('sk-new');

    await user.click(screen.getByTestId('ai-settings-save-btn'));
    await user.click(screen.getByTestId('ai-settings-confirm-btn'));

    await waitFor(() => expect(saveInferencePreferences).toHaveBeenCalled());
    expect(saveInferencePreferences.mock.calls[0]?.[0]).toMatchObject({ backend: 'vllm', vllmApiKey: 'sk-new' });
  });

  // A save on another engine clears the stored vLLM key. The mask still in the field stood for it, and
  // a later vLLM save left the key out, so the field showed a key the Hub no longer had.
  it('drops the mask once the Hub reports no stored vLLM key', async () => {
    fetchInferencePreferences
      .mockResolvedValueOnce({ preferredBackend: 'vllm', preferredVllmApiKey: '••••••••' })
      .mockResolvedValue({ preferredBackend: 'lemonade', preferredVllmApiKey: null });
    const user = userEvent.setup();
    renderAiSettings();

    await waitFor(() => expect(screen.getByTestId('vllm-api-key-input')).toHaveValue('••••••••'));
    await user.click(screen.getByTestId('select-lemonade'));
    await user.click(screen.getByTestId('ai-settings-save-btn'));
    await user.click(screen.getByTestId('ai-settings-confirm-btn'));
    await waitFor(() => expect(fetchInferencePreferences).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.getByTestId('ai-settings-save-btn')).not.toBeDisabled());

    await user.click(screen.getByTestId('select-vllm'));
    expect(await screen.findByTestId('vllm-api-key-input')).toHaveValue('');
  });

  it('keeps the mask when the preferences cannot be read', async () => {
    fetchInferencePreferences.mockResolvedValueOnce({ preferredBackend: 'vllm', preferredVllmApiKey: '••••••••' }).mockResolvedValue(null);
    const user = userEvent.setup();
    renderAiSettings();

    await waitFor(() => expect(screen.getByTestId('vllm-api-key-input')).toHaveValue('••••••••'));
    await user.click(screen.getByTestId('rescan-btn'));
    await waitFor(() => expect(fetchInferencePreferences).toHaveBeenCalledTimes(2));
    // With no preferences the panel shows the recommended engine, so come back to vLLM to read the field.
    await waitFor(() => expect(fetchConfiguredCloudProviders).toHaveBeenCalledTimes(2));
    await user.click(screen.getByTestId('select-vllm'));

    expect(await screen.findByTestId('vllm-api-key-input')).toHaveValue('••••••••');
  });

  // The Hub sends a stored vLLM key only to the server it was saved for, and drops it when a save
  // moves vLLM elsewhere. The field shows that before the save instead of a key that won't be used.
  describe('the masked vLLM key when the URL changes', () => {
    const savedUrl = 'http://192.168.1.50:8000';

    beforeEach(() => {
      fetchInferencePreferences.mockResolvedValue({ preferredBackend: 'vllm', preferredVllmApiKey: '••••••••', preferredVllmUrl: savedUrl });
    });

    async function typeVllmUrl(user: ReturnType<typeof userEvent.setup>, url: string) {
      const field = screen.getByTestId('vllm-endpoint-url-input');
      await user.clear(field);
      await user.type(field, url);
    }

    async function save(user: ReturnType<typeof userEvent.setup>) {
      await user.click(screen.getByTestId('ai-settings-save-btn'));
      await user.click(screen.getByTestId('ai-settings-confirm-btn'));
      await waitFor(() => expect(saveInferencePreferences).toHaveBeenCalled());
      return saveInferencePreferences.mock.calls[0]?.[0] as { vllmUrl?: string | null; vllmApiKey?: string | null };
    }

    it('empties the key field, says the saved key goes, and saves without it', async () => {
      const user = userEvent.setup();
      renderAiSettings();
      await waitFor(() => expect(screen.getByTestId('vllm-api-key-input')).toHaveValue('••••••••'));
      expect(screen.queryByTestId('vllm-api-key-notice')).not.toBeInTheDocument();

      await typeVllmUrl(user, 'http://192.168.1.99:8000');

      expect(screen.getByTestId('vllm-api-key-input')).toHaveValue('');
      expect(screen.getByTestId('vllm-api-key-notice')).toHaveTextContent('The saved key was for the previous URL');
      expect(await save(user)).toMatchObject({ vllmUrl: 'http://192.168.1.99:8000', vllmApiKey: null });
    });

    it('saves a key typed for the new URL', async () => {
      const user = userEvent.setup();
      renderAiSettings();
      await waitFor(() => expect(screen.getByTestId('vllm-api-key-input')).toHaveValue('••••••••'));

      await typeVllmUrl(user, 'http://192.168.1.99:8000');
      await user.type(screen.getByTestId('vllm-api-key-input'), 'new-server-key');

      expect(screen.queryByTestId('vllm-api-key-notice')).not.toBeInTheDocument();
      expect(await save(user)).toMatchObject({ vllmUrl: 'http://192.168.1.99:8000', vllmApiKey: 'new-server-key' });
    });

    it('shows the mask again when the URL goes back to the saved one, and keeps the key', async () => {
      const user = userEvent.setup();
      renderAiSettings();
      await waitFor(() => expect(screen.getByTestId('vllm-api-key-input')).toHaveValue('••••••••'));

      await typeVllmUrl(user, 'http://192.168.1.99:8000');
      await typeVllmUrl(user, savedUrl);

      expect(screen.getByTestId('vllm-api-key-input')).toHaveValue('••••••••');
      expect(screen.queryByTestId('vllm-api-key-notice')).not.toBeInTheDocument();
      const body = await save(user);
      expect(body.vllmUrl).toBe(savedUrl);
      expect(body.vllmApiKey).toBeUndefined();
    });
  });

  // #1109: the backend-switch effect listed `profile` in its dependency array while writing it
  // with a freshly-fetched object, so every switch started an unbounded refetch loop (165 requests
  // in 400ms). The shared-fixture mock used elsewhere hides this — React bails out on identical
  // references — so this probe must return a distinct object per call.
  it('does not loop profile refetches after a backend switch', async () => {
    fetchInferenceOnboardingProfile.mockImplementation(() => Promise.resolve({ ...profile }));

    const user = userEvent.setup();
    renderAiSettings();

    await waitFor(() => {
      expect(screen.getByTestId('selected-backend')).toHaveTextContent('vllm');
    });

    const before = fetchInferenceOnboardingProfile.mock.calls.length;
    await user.click(screen.getByTestId('select-lemonade'));
    await new Promise((resolve) => setTimeout(resolve, 400));

    // Exactly one profile refetch for the new backend — not one per render.
    expect(fetchInferenceOnboardingProfile.mock.calls.length).toBe(before + 1);
  });

  it('says so when the profile for the engine switched to cannot be loaded, because the Hub stopped answering', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);

    try {
      const user = userEvent.setup();
      renderAiSettings();
      await waitFor(() => expect(screen.getByTestId('selected-backend')).toHaveTextContent('vllm'));

      fetchInferenceOnboardingProfile.mockRejectedValueOnce(new TypeError('Failed to fetch'));
      await user.click(screen.getByTestId('select-lemonade'));

      await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Failed to load AI settings: Failed to fetch'));
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('re-seeds the selection for the backend it switches to', async () => {
    // `installedCatalogIds` is scoped to the backend the profile was fetched for, so carrying the
    // previous backend's ids across a switch leaves everything the new backend serves unticked —
    // and a save from there acts on a selection describing a backend that is no longer on screen.
    fetchInferenceOnboardingProfile.mockImplementation(async (backend?: string) =>
      backend === 'lemonade' ? profileWithInstalled(['m2'], [llm('m2', 'lemonade')]) : profileWithInstalled(['m1']),
    );

    const user = userEvent.setup();
    renderAiSettings();
    await waitFor(() => expect(screen.getByTestId('recommended-model-checkbox-m1')).toBeChecked());

    await user.click(screen.getByTestId('select-lemonade'));

    await waitFor(() => expect(screen.getByTestId('recommended-model-checkbox-m2')).toBeChecked());
    expect(screen.queryByTestId('recommended-model-checkbox-m1')).not.toBeInTheDocument();
  });

  it('keeps runtime models read-only', async () => {
    renderAiSettings();

    await waitFor(() => {
      expect(screen.getByText('Recommended Models')).toBeInTheDocument();
    });

    expect(screen.getByTestId('recommended-model-checkbox-m1')).toBeInTheDocument();
    expect(screen.queryByTestId('runtime-model-checkbox-llama3.2:latest')).not.toBeInTheDocument();
    expect(screen.getByTestId('load-model-llama3.2:latest')).toBeInTheDocument();
    expect(
      screen.getByText('Models downloaded on the selected backend. Load one to use it, then save so your apps restart with it.'),
    ).toBeInTheDocument();
  });

  it('keeps curated model selection independent of runtime model discovery', async () => {
    fetchInferenceTrackedModels.mockResolvedValue([
      { catalogId: 'm1', backend: 'ollama', backendModelId: 'qwen3:8b', state: 'pinned', pinned: true, memoryUsedMb: 1024, requestCount: 0 },
    ] as never);

    renderAiSettings();

    await waitFor(() => {
      expect(screen.getByTestId('recommended-model-checkbox-m1')).toBeChecked();
    });
  });

  it('shows tracked download progress for recommended models', async () => {
    fetchInferenceTrackedModels.mockResolvedValue([
      {
        catalogId: 'm1',
        backend: 'ollama',
        backendModelId: 'qwen3:8b',
        state: 'pulling',
        pinned: false,
        pullProgress: 42,
        memoryUsedMb: 1024,
        requestCount: 0,
      },
    ] as never);

    renderAiSettings();

    await waitFor(() => {
      expect(screen.getByText('Downloading 42%')).toBeInTheDocument();
    });
  });

  it('says on the model card why its download failed, not only in the save toast', async () => {
    const reason =
      'pull model manifest: 412: The model you are attempting to pull requires a newer version of Ollama. Please download the latest version at: https://ollama.com/download';
    fetchInferenceOnboardingProfile.mockResolvedValue(profileWithInstalled([], [llm('o1', 'ollama')]));
    fetchInferencePreferences.mockResolvedValue({ preferredBackend: 'ollama' });
    fetchInferenceTrackedModels.mockResolvedValue([
      {
        catalogId: 'o1',
        backend: 'ollama',
        backendModelId: 'o1',
        state: 'error',
        errorMessage: reason,
        pinned: false,
        memoryUsedMb: 0,
        requestCount: 0,
      },
    ] as never);

    renderAiSettings();

    const card = await screen.findByTestId('model-card-Model o1');
    await waitFor(() => expect(within(card).getByText('Error')).toBeInTheDocument());
    expect(within(card).getByTestId('model-error-o1')).toHaveTextContent(reason);
  });

  it('only pulls models compatible with the selected backend', async () => {
    ensurePullsStarted.mockResolvedValue({});
    fetchInferenceOnboardingProfile.mockResolvedValue({
      ...profile,
      recommendedModels: [
        { id: 'm1', backend: 'vllm', displayName: 'Model 1', runtime: { memoryFootprintMb: 1024 }, requirements: { diskMb: 1000 } },
        {
          id: 'whisper-base',
          backend: 'lemonade',
          displayName: 'Whisper Base',
          runtime: { memoryFootprintMb: 512 },
          requirements: { diskMb: 500 },
        },
      ],
      availableModels: [
        { id: 'm1', backend: 'vllm', displayName: 'Model 1', runtime: { memoryFootprintMb: 1024 }, requirements: { diskMb: 1000 } },
        {
          id: 'whisper-base',
          backend: 'lemonade',
          displayName: 'Whisper Base',
          runtime: { memoryFootprintMb: 512 },
          requirements: { diskMb: 500 },
        },
      ],
    } as never);
    fetchInferenceTrackedModels.mockResolvedValue([
      { catalogId: 'm1', backend: 'vllm', backendModelId: 'model-1', state: 'pinned', pinned: true, memoryUsedMb: 1024, requestCount: 0 },
      {
        catalogId: 'whisper-base',
        backend: 'lemonade',
        backendModelId: 'whisper-base',
        state: 'pinned',
        pinned: true,
        memoryUsedMb: 512,
        requestCount: 0,
      },
    ] as never);

    const user = userEvent.setup();
    renderAiSettings();

    await waitFor(() => {
      expect(screen.getByTestId('recommended-model-checkbox-m1')).toBeChecked();
    });

    await user.click(screen.getByTestId('ai-settings-save-btn'));
    await user.click(screen.getByTestId('ai-settings-confirm-btn'));

    await waitFor(() => {
      expect(saveInferencePreferences).toHaveBeenCalled();
    });

    expect(ensurePullsStarted).not.toHaveBeenCalledWith(['whisper-base'], expect.anything());
  });

  it('reports a refused download at once instead of waiting for it to time out', async () => {
    const { waitForModelPulls } = await import('@/lib/inference/tracked-models');
    const reason = 'Model requires 21176 MB disk but only 1024 MB is available.';
    fetchInferencePreferences.mockResolvedValue({ preferredBackend: 'lemonade' });
    fetchInferenceOnboardingProfile.mockResolvedValue(profileWithInstalled([], [llm('q27', 'lemonade')]));
    ensurePullsStarted.mockResolvedValue({ q27: reason });

    const user = userEvent.setup();
    renderAiSettings();

    await user.click(await screen.findByTestId('recommended-model-checkbox-q27'));
    await user.click(screen.getByTestId('ai-settings-save-btn'));
    await user.click(screen.getByTestId('ai-settings-confirm-btn'));

    await waitFor(() => expect(toast.warning).toHaveBeenCalled());
    expect(ensurePullsStarted).toHaveBeenCalledWith(['q27'], false);
    expect(waitForModelPulls).toHaveBeenCalledWith([], [], expect.anything());
    expect(toast.warning).toHaveBeenCalledWith(
      'AI settings saved with 1 model issue(s).',
      expect.objectContaining({ description: `Failed to pull q27: ${reason}` }),
    );
    expect(pinInferenceModel).not.toHaveBeenCalled();
  });

  // A running Ollama bound to loopback refuses the Docker bridge and a firewall times it out, so
  // none of these can be reported as "isn't running". The failure itself stays in the message.
  it.each([
    'connect ECONNREFUSED 172.17.0.1:11434',
    'connect EHOSTUNREACH 172.17.0.1:11434',
    'connect ETIMEDOUT 172.17.0.1:11434',
    'getaddrinfo EAI_AGAIN host.docker.internal',
    'timeout of 5000ms exceeded',
    'socket hang up',
    'aborted',
    'ConnectTimeoutError: Connect Timeout Error',
  ])('says the Hub cannot reach the engine when a download fails with %s', async (reason) => {
    fetchInferencePreferences.mockResolvedValue({ preferredBackend: 'ollama' });
    fetchInferenceOnboardingProfile.mockResolvedValue(profileWithInstalled([], [llm('q27', 'ollama')]));
    ensurePullsStarted.mockResolvedValue({ q27: reason });

    const user = userEvent.setup();
    renderAiSettings();

    await user.click(await screen.findByTestId('recommended-model-checkbox-q27'));
    await user.click(screen.getByTestId('ai-settings-save-btn'));
    await user.click(screen.getByTestId('ai-settings-confirm-btn'));

    await waitFor(() => expect(toast.warning).toHaveBeenCalled());
    expect(toast.warning).toHaveBeenCalledWith(
      'AI settings saved with 1 model issue(s).',
      expect.objectContaining({
        description: `The Hub can't reach Ollama, so q27 couldn't download (${reason}). Check that Ollama is running and accepts connections from the Hub, then save again.`,
      }),
    );
  });

  describe('on oMLX', () => {
    it('downloads a ticked oMLX model through the Hub, and does not pin it: oMLX loads it on the first request', async () => {
      const { waitForModelPulls } = await import('@/lib/inference/tracked-models');
      vi.mocked(waitForModelPulls).mockResolvedValueOnce({ errorsById: {}, pulledIds: new Set(['q8']), progressById: { q8: 100 }, allDone: true });
      fetchInferencePreferences.mockResolvedValue({ preferredBackend: 'omlx' });
      fetchInferenceOnboardingProfile.mockResolvedValue(profileWithInstalled([], [llm('q8', 'omlx')]));

      const user = userEvent.setup();
      renderAiSettings();

      await user.click(await screen.findByTestId('recommended-model-checkbox-q8'));
      await user.click(screen.getByTestId('ai-settings-save-btn'));
      await user.click(screen.getByTestId('ai-settings-confirm-btn'));

      await waitFor(() => expect(ensurePullsStarted).toHaveBeenCalledWith(['q8'], false));
      await waitFor(() => expect(toast.success).toHaveBeenCalled());
      expect(pinInferenceModel).not.toHaveBeenCalled();
    });

    it('asks for nothing for a model oMLX already lists', async () => {
      fetchInferencePreferences.mockResolvedValue({ preferredBackend: 'omlx', preferredModel: 'q8' });
      fetchInferenceOnboardingProfile.mockResolvedValue(profileWithInstalled(['q8'], [llm('q8', 'omlx')]));

      const user = userEvent.setup();
      renderAiSettings();

      await waitFor(() => expect(screen.getByTestId('recommended-model-checkbox-q8')).toBeChecked());
      await user.click(screen.getByTestId('ai-settings-save-btn'));
      await user.click(screen.getByTestId('ai-settings-confirm-btn'));

      await waitFor(() => expect(saveInferencePreferences).toHaveBeenCalled());
      expect(ensurePullsStarted).not.toHaveBeenCalled();
      expect(pinInferenceModel).not.toHaveBeenCalled();
    });

    it("keeps oMLX's stored key while its masked field is untouched, and saves one typed in its place", async () => {
      fetchInferencePreferences.mockResolvedValue({ preferredBackend: 'omlx', preferredOmlxApiKey: '••••••••' });
      const user = userEvent.setup();
      renderAiSettings();

      const field = await screen.findByTestId('omlx-api-key-input');
      await waitFor(() => expect(field).toHaveValue('••••••••'));
      await user.click(screen.getByTestId('ai-settings-save-btn'));
      await user.click(screen.getByTestId('ai-settings-confirm-btn'));
      await waitFor(() => expect(saveInferencePreferences).toHaveBeenCalled());
      expect((saveInferencePreferences.mock.calls[0]?.[0] as { omlxApiKey?: string | null } | undefined)?.omlxApiKey).toBeUndefined();

      saveInferencePreferences.mockClear();
      await user.type(field, 'omlx-new-key');
      expect(field).toHaveValue('omlx-new-key');
      await user.click(screen.getByTestId('ai-settings-save-btn'));
      await user.click(screen.getByTestId('ai-settings-confirm-btn'));
      await waitFor(() => expect(saveInferencePreferences).toHaveBeenCalled());
      expect(saveInferencePreferences.mock.calls[0]?.[0]).toMatchObject({ backend: 'omlx', omlxApiKey: 'omlx-new-key' });
    });

    describe('the key the desktop app can give oMLX', () => {
      type TauriWindow = Window & { __TAURI_INTERNALS__?: { invoke: (command: string) => Promise<unknown> } };
      afterEach(() => {
        delete (window as TauriWindow).__TAURI_INTERNALS__;
      });
      const desktopApp = () => {
        const invoke = vi.fn(async (command: string) => {
          if (command === 'omlx_admin_key_status_command') return { keySet: false };
          if (command === 'omlx_setup_admin_key_command') return { apiKey: 'ci-hub-new-key' };
          return null;
        });
        (window as TauriWindow).__TAURI_INTERNALS__ = { invoke };
        return invoke;
      };

      it('is offered while the Hub has no oMLX key, and stores the one it sets', async () => {
        desktopApp();
        saveOmlxApiKey.mockResolvedValue(undefined);
        fetchInferencePreferences.mockResolvedValue({ preferredBackend: 'omlx' });
        const user = userEvent.setup();
        renderAiSettings();

        await user.click(await screen.findByTestId('omlx-admin-key-set-btn'));

        await waitFor(() => expect(screen.getByTestId('omlx-admin-key-value')).toHaveTextContent('ci-hub-new-key'));
        expect(saveOmlxApiKey).toHaveBeenCalledWith('ci-hub-new-key', 'omlx');
        expect(screen.getByTestId('omlx-api-key-input')).toHaveValue('••••••••');
      });

      it('keeps the new key in the field, so Save stores it, while the URL field names another server than the saved one', async () => {
        desktopApp();
        saveOmlxApiKey.mockResolvedValue(undefined);
        fetchInferencePreferences.mockResolvedValue({ preferredBackend: 'omlx', preferredOmlxUrl: 'http://studio.lan:8000' });
        const user = userEvent.setup();
        renderAiSettings();

        const url = await screen.findByTestId('omlx-endpoint-url-input');
        await waitFor(() => expect(url).toHaveValue('http://studio.lan:8000'));
        await user.clear(url);
        await user.type(url, 'http://localhost:8000');
        await user.click(await screen.findByTestId('omlx-admin-key-set-btn'));

        await waitFor(() => expect(screen.getByTestId('omlx-api-key-input')).toHaveValue('ci-hub-new-key'));
        await user.click(screen.getByTestId('ai-settings-save-btn'));
        await user.click(screen.getByTestId('ai-settings-confirm-btn'));
        await waitFor(() => expect(saveInferencePreferences).toHaveBeenCalled());
        expect(saveInferencePreferences.mock.calls[0]?.[0]).toMatchObject({ omlxUrl: 'http://localhost:8000', omlxApiKey: 'ci-hub-new-key' });
      });

      it('is not offered when the Hub already stores a key', async () => {
        const invoke = desktopApp();
        fetchInferencePreferences.mockResolvedValue({ preferredBackend: 'omlx', preferredOmlxApiKey: '••••••••' });
        renderAiSettings();

        await waitFor(() => expect(screen.getByTestId('omlx-api-key-input')).toHaveValue('••••••••'));
        expect(screen.queryByTestId('omlx-admin-key-prompt')).not.toBeInTheDocument();
        expect(invoke).not.toHaveBeenCalledWith('omlx_admin_key_status_command');
      });
    });

    it("leaves oMLX's key alone when another engine is saved", async () => {
      fetchInferencePreferences.mockResolvedValue({ preferredBackend: 'omlx', preferredOmlxApiKey: '••••••••' });
      const user = userEvent.setup();
      renderAiSettings();

      await waitFor(() => expect(screen.getByTestId('selected-backend')).toHaveTextContent('omlx'));
      await user.click(screen.getByTestId('select-lemonade'));
      await user.click(screen.getByTestId('ai-settings-save-btn'));
      await user.click(screen.getByTestId('ai-settings-confirm-btn'));

      await waitFor(() => expect(saveInferencePreferences).toHaveBeenCalled());
      const body = saveInferencePreferences.mock.calls[0]?.[0] as { backend: string; omlxApiKey?: string | null };
      expect(body.backend).toBe('lemonade');
      expect(body).not.toHaveProperty('omlxApiKey', null);
      expect(body.omlxApiKey).toBeUndefined();
    });
  });

  it('pre-selects models the backend reports installed even when the tracked registry is empty', async () => {
    // The tracked registry lives in memory in the Hub and is never rebuilt, so it is empty after a
    // restart and for any vLLM model (which the Hub never pulls). The backend still serves them.
    fetchInferenceOnboardingProfile.mockResolvedValue(profileWithInstalled(['m1']));
    fetchInferenceTrackedModels.mockResolvedValue([]);

    renderAiSettings();

    await waitFor(() => expect(screen.getByTestId('recommended-model-checkbox-m1')).toBeChecked());
  });

  it('saves an installed model as the agent default instead of clearing the stored preference', async () => {
    fetchInferenceOnboardingProfile.mockResolvedValue(profileWithInstalled(['m1']));
    fetchInferenceTrackedModels.mockResolvedValue([]);

    const user = userEvent.setup();
    renderAiSettings();

    await waitFor(() => expect(screen.getByTestId('recommended-model-checkbox-m1')).toBeChecked());

    await user.click(screen.getByTestId('ai-settings-save-btn'));
    await user.click(screen.getByTestId('ai-settings-confirm-btn'));

    // Seeding from the tracked registry alone left this null, which clears the stored default.
    await waitFor(() => expect(saveInferencePreferences).toHaveBeenCalledWith(expect.objectContaining({ model: 'm1' })));
  });

  it('keeps the saved chat model when Save is pressed with nothing changed', async () => {
    // o2 ranks first among the checked models. Save used to write it over the saved o1, which
    // restarted every app onto another model although nothing on the page was changed.
    fetchInferenceOnboardingProfile.mockResolvedValue(profileWithInstalled(['o1', 'o2'], [llm('o2', 'ollama'), llm('o1', 'ollama')]));
    fetchInferencePreferences.mockResolvedValue({ preferredBackend: 'ollama', preferredModel: 'o1' });

    const user = userEvent.setup();
    renderAiSettings();

    await waitFor(() => expect(screen.getByTestId('recommended-model-checkbox-o2')).toBeChecked());
    expect(screen.getByTestId('recommended-model-checkbox-o1')).toBeChecked();

    await user.click(screen.getByTestId('ai-settings-save-btn'));
    await user.click(screen.getByTestId('ai-settings-confirm-btn'));

    await waitFor(() => expect(saveInferencePreferences).toHaveBeenCalledWith(expect.objectContaining({ backend: 'ollama', model: 'o1' })));
  });

  it('keeps the saved vision and embedding models when Save is pressed with nothing changed', async () => {
    // v2 and e2 rank first among the checked models; the Hub has v1 and e1 saved.
    const seeing = (id: string) => ({ ...llm(id, 'ollama'), metadata: { capabilities: { vision: true } } });
    const embedder = (id: string) => ({ ...llm(id, 'ollama'), modality: 'embedding' });
    fetchInferenceOnboardingProfile.mockResolvedValue(
      profileWithInstalled(['o1', 'v1', 'v2', 'e1', 'e2'], [llm('o1', 'ollama'), seeing('v2'), seeing('v1'), embedder('e2'), embedder('e1')]),
    );
    fetchInferencePreferences.mockResolvedValue({
      preferredBackend: 'ollama',
      preferredModel: 'o1',
      preferredVisionModel: 'v1',
      preferredEmbeddingModel: 'e1',
    });

    const user = userEvent.setup();
    renderAiSettings();

    await waitFor(() => expect(screen.getByTestId('recommended-model-checkbox-v2')).toBeChecked());
    await user.click(screen.getByTestId('ai-settings-save-btn'));
    await user.click(screen.getByTestId('ai-settings-confirm-btn'));

    await waitFor(() =>
      expect(saveInferencePreferences).toHaveBeenCalledWith(expect.objectContaining({ model: 'o1', visionModel: 'v1', embeddingModel: 'e1' })),
    );
  });

  it('ranks the vision models again once one of their checkboxes is changed', async () => {
    const seeing = (id: string) => ({ ...llm(id, 'ollama'), metadata: { capabilities: { vision: true } } });
    fetchInferenceOnboardingProfile.mockResolvedValue(profileWithInstalled(['o1', 'v1', 'v2'], [llm('o1', 'ollama'), seeing('v2'), seeing('v1')]));
    fetchInferencePreferences.mockResolvedValue({ preferredBackend: 'ollama', preferredModel: 'o1', preferredVisionModel: 'v2' });

    const user = userEvent.setup();
    renderAiSettings();

    await waitFor(() => expect(screen.getByTestId('recommended-model-checkbox-v2')).toBeChecked());
    await user.click(screen.getByTestId('recommended-model-checkbox-v2'));
    await user.click(screen.getByTestId('ai-settings-save-btn'));
    await user.click(screen.getByTestId('ai-settings-confirm-btn'));

    await waitFor(() => expect(saveInferencePreferences).toHaveBeenCalledWith(expect.objectContaining({ visionModel: 'v1' })));
  });

  it('ranks the checked models again once a chat model checkbox is changed', async () => {
    fetchInferenceOnboardingProfile.mockResolvedValue(profileWithInstalled(['o1', 'o2'], [llm('o2', 'ollama'), llm('o1', 'ollama')]));
    fetchInferencePreferences.mockResolvedValue({ preferredBackend: 'ollama', preferredModel: 'o1' });

    const user = userEvent.setup();
    renderAiSettings();

    await waitFor(() => expect(screen.getByTestId('recommended-model-checkbox-o1')).toBeChecked());
    await user.click(screen.getByTestId('recommended-model-checkbox-o1'));

    await user.click(screen.getByTestId('ai-settings-save-btn'));
    await user.click(screen.getByTestId('ai-settings-confirm-btn'));

    await waitFor(() => expect(saveInferencePreferences).toHaveBeenCalledWith(expect.objectContaining({ backend: 'ollama', model: 'o2' })));
  });

  it('does not carry the saved chat model over to another engine', async () => {
    fetchInferenceOnboardingProfile.mockResolvedValue(profileWithInstalled(['o1'], [llm('o1', 'ollama')]));
    fetchInferencePreferences.mockResolvedValue({ preferredBackend: 'ollama', preferredModel: 'o1' });

    const user = userEvent.setup();
    renderAiSettings();

    await waitFor(() => expect(screen.getByTestId('recommended-model-checkbox-o1')).toBeChecked());
    await user.click(screen.getByTestId('select-lemonade'));
    await waitFor(() => expect(screen.getByTestId('selected-backend')).toHaveTextContent('lemonade'));

    await user.click(screen.getByTestId('ai-settings-save-btn'));
    await user.click(screen.getByTestId('ai-settings-confirm-btn'));

    await waitFor(() => expect(saveInferencePreferences).toHaveBeenCalledWith(expect.objectContaining({ backend: 'lemonade', model: null })));
  });

  it('keeps a chat model Lemonade downloaded under its own name after switching engines and back', async () => {
    fetchInferenceOnboardingProfile.mockResolvedValue(profileWithInstalled(['l1'], [llm('l1', 'lemonade')]));
    fetchInferencePreferences.mockResolvedValue({ preferredBackend: 'lemonade', preferredModel: 'user.Custom-GGUF' });

    const user = userEvent.setup();
    renderAiSettings();

    await waitFor(() => expect(screen.getByTestId('selected-backend')).toHaveTextContent('lemonade'));
    await user.click(screen.getByTestId('select-vllm'));
    await waitFor(() => expect(screen.getByTestId('selected-backend')).toHaveTextContent('vllm'));
    await user.click(screen.getByTestId('select-lemonade'));
    await waitFor(() => expect(screen.getByTestId('recommended-model-checkbox-l1')).toBeChecked());

    await user.click(screen.getByTestId('ai-settings-save-btn'));
    await user.click(screen.getByTestId('ai-settings-confirm-btn'));

    await waitFor(() =>
      expect(saveInferencePreferences).toHaveBeenCalledWith(expect.objectContaining({ backend: 'lemonade', model: 'user.Custom-GGUF' })),
    );
  });

  it('ranks the chat model again when a Re-check finds the saved one gone', async () => {
    fetchInferenceOnboardingProfile.mockResolvedValue(profileWithInstalled(['l1', 'l2'], [llm('l1', 'lemonade'), llm('l2', 'lemonade')]));
    fetchInferencePreferences.mockResolvedValue({ preferredBackend: 'lemonade', preferredModel: 'l1' });

    const user = userEvent.setup();
    renderAiSettings();

    await waitFor(() => expect(screen.getByTestId('recommended-model-checkbox-l1')).toBeChecked());
    fetchInferenceOnboardingProfile.mockResolvedValue(profileWithInstalled(['l2'], [llm('l1', 'lemonade'), llm('l2', 'lemonade')]));
    await user.click(screen.getByTestId('lemonade-recheck-btn'));
    await waitFor(() => expect(screen.getByTestId('recommended-model-checkbox-l1')).not.toBeChecked());

    await user.click(screen.getByTestId('ai-settings-save-btn'));
    await user.click(screen.getByTestId('ai-settings-confirm-btn'));

    await waitFor(() => expect(saveInferencePreferences).toHaveBeenCalledWith(expect.objectContaining({ backend: 'lemonade', model: 'l2' })));
  });

  it('keeps installed models selected while a pull is in progress', async () => {
    // A tracked transfer starts the poller, which refetches tracked models every few seconds. It
    // must not rewrite the selection: `m2` is installed but was never pulled by this process.
    fetchInferenceOnboardingProfile.mockResolvedValue(profileWithInstalled(['m1', 'm2'], [llm('m1'), llm('m2')]));
    fetchInferenceTrackedModels.mockResolvedValue([
      {
        catalogId: 'm1',
        backend: 'vllm',
        backendModelId: 'model-1',
        state: 'pulling',
        pinned: false,
        pullProgress: 42,
        memoryUsedMb: 1024,
        requestCount: 0,
      },
    ] as never);

    renderAiSettings();

    await waitFor(() => expect(screen.getByTestId('recommended-model-checkbox-m1')).toBeChecked());
    // The poller fires immediately once a transfer is detected, so no timers are needed here. Assert
    // "polled again", not an exact count — the 2s interval keeps running and pinning the count to 2
    // fails whenever the suite is slow enough for one more tick to land before the assertion.
    await waitFor(() => expect(fetchInferenceTrackedModels.mock.calls.length).toBeGreaterThanOrEqual(2));
    expect(screen.getByTestId('recommended-model-checkbox-m2')).toBeChecked();
  });

  it('offers Unload on a resident model, and shows the model as merely downloaded once it is out of memory', async () => {
    // Deselect + Save only unpins and select + Save skips a resident model, so without this button
    // an engine running a model with stale load options could never be made to reload it from here.
    fetchInferenceOnboardingProfile.mockResolvedValue(profileWithInstalled(['o1'], [llm('o1', 'ollama')]));
    fetchInferenceTrackedModels
      .mockResolvedValueOnce([pinnedTracked('o1')] as never)
      .mockResolvedValue([{ ...pinnedTracked('o1'), state: 'pulled', pinned: false }] as never);
    fetchInferencePreferences.mockResolvedValue({ preferredBackend: 'ollama' });
    unloadInferenceModel.mockResolvedValue(undefined);

    const user = userEvent.setup();
    renderAiSettings();

    await waitFor(() => expect(screen.getByTestId('unload-model-o1')).toBeInTheDocument());
    await user.click(screen.getByTestId('unload-model-o1'));

    await waitFor(() => expect(unloadInferenceModel).toHaveBeenCalledWith('o1', 'ollama'));
    // The registry is re-read, and a model that is only on disk has nothing to unload.
    await waitFor(() => expect(screen.queryByTestId('unload-model-o1')).not.toBeInTheDocument());
    // Still selected, so the next Save pins — loads — it again.
    expect(screen.getByTestId('recommended-model-checkbox-o1')).toBeChecked();
  });

  it('clears a failed download from its card with Dismiss, which tells the Hub to forget only the failed download', async () => {
    fetchInferenceOnboardingProfile.mockResolvedValue(profileWithInstalled([], [llm('o1', 'ollama')]));
    fetchInferencePreferences.mockResolvedValue({ preferredBackend: 'ollama' });
    fetchInferenceTrackedModels
      .mockResolvedValueOnce([
        {
          catalogId: 'o1',
          backend: 'ollama',
          backendModelId: 'o1',
          state: 'error',
          errorMessage: 'pull model manifest: 412',
          pinned: false,
          memoryUsedMb: 0,
          requestCount: 0,
        },
      ] as never)
      .mockResolvedValue([] as never);
    cancelInferenceModelPull.mockResolvedValue({ catalogId: 'o1', outcome: 'cleared' });

    const user = userEvent.setup();
    renderAiSettings();

    await user.click(await screen.findByTestId('dismiss-model-error-o1'));

    // Not a plain cancel, which would drop a retry of the model waiting in the queue.
    expect(cancelInferenceModelPull).toHaveBeenCalledWith('o1', { onlyFailed: true });
    await waitFor(() => expect(screen.queryByTestId('dismiss-model-error-o1')).not.toBeInTheDocument());
    // Dismissing is not unticking or ticking: the selection is untouched.
    expect(screen.getByTestId('recommended-model-checkbox-o1')).not.toBeChecked();
  });

  it('says in words why Dismiss failed, not the i18n key the Hub error carries', async () => {
    fetchInferenceOnboardingProfile.mockResolvedValue(profileWithInstalled([], [llm('o1', 'ollama')]));
    fetchInferencePreferences.mockResolvedValue({ preferredBackend: 'ollama' });
    fetchInferenceTrackedModels.mockResolvedValue([
      {
        catalogId: 'o1',
        backend: 'ollama',
        backendModelId: 'o1',
        state: 'error',
        errorMessage: 'pull model manifest: 412',
        pinned: false,
        memoryUsedMb: 0,
        requestCount: 0,
      },
    ] as never);
    cancelInferenceModelPull.mockRejectedValue(new TranslatableError('INTERNAL_SERVER_ERROR'));

    const user = userEvent.setup();
    renderAiSettings();
    await user.click(await screen.findByTestId('dismiss-model-error-o1'));

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Could not dismiss the failed download: Internal server error'));
    expect(screen.getByTestId('dismiss-model-error-o1')).toBeInTheDocument();
  });

  it('offers no Dismiss for a downloaded model whose load failed: forgetting it would drop what the Hub tracks for it', async () => {
    fetchInferenceOnboardingProfile.mockResolvedValue(profileWithInstalled(['o1'], [llm('o1', 'ollama')]));
    fetchInferencePreferences.mockResolvedValue({ preferredBackend: 'ollama' });
    fetchInferenceTrackedModels.mockResolvedValue([
      {
        catalogId: 'o1',
        backend: 'ollama',
        backendModelId: 'o1',
        state: 'error',
        errorMessage: 'model requires more system memory',
        pinned: false,
        memoryUsedMb: 0,
        requestCount: 0,
      },
    ] as never);

    renderAiSettings();

    await waitFor(() => expect(screen.getByTestId('model-card-Model o1')).toHaveTextContent('Error'));
    expect(screen.queryByTestId('dismiss-model-error-o1')).not.toBeInTheDocument();
  });

  it('offers Unload in the Downloaded Models list for a resident catalog model outside the recommended set', async () => {
    // The engine lists what it has; a model the person picked from the full catalog rather than
    // the recommendations shows up only here, and must be unloadable from here.
    fetchInferenceOnboardingProfile.mockResolvedValue(profileWithInstalled(['o1'], [llm('o1', 'ollama')]));
    fetchInferencePreferences.mockResolvedValue({ preferredBackend: 'ollama' });
    fetchInferenceRuntimeModels.mockResolvedValue({
      backend: 'ollama',
      discoveryUnavailable: false,
      models: [
        { id: 'o1', name: 'o1', state: 'available' },
        { id: 'somebody-elses:latest', name: 'somebody-elses', state: 'available' },
      ],
    });
    fetchInferenceTrackedModels.mockResolvedValue([{ ...pinnedTracked('o1'), state: 'loaded', pinned: false }] as never);
    unloadInferenceModel.mockResolvedValue(undefined);

    const user = userEvent.setup();
    renderAiSettings();

    // One per place the model appears: its recommended card and its Downloaded Models row.
    await waitFor(() => expect(screen.getAllByTestId('unload-model-o1')).toHaveLength(2));
    // A model the catalog does not know cannot be unloaded from here and keeps its badge.
    expect(screen.queryByTestId('unload-model-somebody-elses:latest')).not.toBeInTheDocument();

    const inDownloadedList = screen.getAllByTestId('unload-model-o1')[1];
    if (!inDownloadedList) throw new Error('expected a second Unload button');
    await user.click(inDownloadedList);
    await waitFor(() => expect(unloadInferenceModel).toHaveBeenCalledWith('o1', 'ollama'));
  });

  it('loads a downloaded model the catalog does not know and saves that id as the chat model', async () => {
    fetchInferenceOnboardingProfile.mockResolvedValue(profileWithInstalled(['o1'], [llm('o1', 'ollama')]));
    fetchInferencePreferences.mockResolvedValue({ preferredBackend: 'ollama' });
    fetchInferenceRuntimeModels.mockResolvedValue({
      backend: 'ollama',
      discoveryUnavailable: false,
      models: [{ id: 'Qwen3-Coder-30B', name: 'Qwen3-Coder-30B', state: 'available', resident: false }],
    });
    loadInferenceModel.mockResolvedValue(undefined);

    const user = userEvent.setup();
    renderAiSettings();

    await waitFor(() => expect(screen.getByTestId('load-model-Qwen3-Coder-30B')).toBeInTheDocument());
    await user.click(screen.getByTestId('load-model-Qwen3-Coder-30B'));
    await waitFor(() => expect(loadInferenceModel).toHaveBeenCalledWith('Qwen3-Coder-30B', 'ollama'));
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Qwen3-Coder-30B loaded. Save to make it the chat model.'));

    await user.click(screen.getByTestId('ai-settings-save-btn'));
    await user.click(screen.getByTestId('ai-settings-confirm-btn'));

    await waitFor(() =>
      expect(saveInferencePreferences).toHaveBeenCalledWith(expect.objectContaining({ backend: 'ollama', model: 'Qwen3-Coder-30B' })),
    );
  });

  // Ollama lists a model pulled without a tag as `name:latest`. Taken for a chat model the catalog
  // does not know, the embedder became the chat model the next Save wrote.
  it.each([
    ['its catalog name', 'nomic-embed-text'],
    ["Ollama's :latest name", 'nomic-embed-text:latest'],
  ])('loads an embedder listed under %s without making it the chat model', async (_name, engineId) => {
    const nomic = { ...llm('nomic', 'ollama'), backendModelId: 'nomic-embed-text', modality: 'embedding', displayName: 'Nomic Embed Text' };
    fetchInferenceOnboardingProfile.mockResolvedValue(profileWithInstalled(['o1', 'nomic'], [llm('o1', 'ollama'), nomic]));
    fetchInferencePreferences.mockResolvedValue({ preferredBackend: 'ollama', preferredModel: 'o1', preferredEmbeddingModel: 'nomic' });
    fetchInferenceRuntimeModels.mockResolvedValue({
      backend: 'ollama',
      discoveryUnavailable: false,
      models: [{ id: engineId, name: engineId, state: 'available', resident: false }],
    });
    loadInferenceModel.mockResolvedValue(undefined);

    const user = userEvent.setup();
    renderAiSettings();

    await waitFor(() => expect(screen.getByTestId(`load-model-${engineId}`)).toBeInTheDocument());
    await user.click(screen.getByTestId(`load-model-${engineId}`));
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Nomic Embed Text loaded.'));

    await user.click(screen.getByTestId('ai-settings-save-btn'));
    await user.click(screen.getByTestId('ai-settings-confirm-btn'));

    await waitFor(() => expect(saveInferencePreferences).toHaveBeenCalledWith(expect.objectContaining({ model: 'o1', embeddingModel: 'nomic' })));
  });

  it("stops keeping an embedder an earlier Save wrote as the chat model under Ollama's :latest name", async () => {
    const nomic = { ...llm('nomic', 'ollama'), backendModelId: 'nomic-embed-text', modality: 'embedding', displayName: 'Nomic Embed Text' };
    fetchInferenceOnboardingProfile.mockResolvedValue(profileWithInstalled(['o1', 'nomic'], [llm('o1', 'ollama'), nomic]));
    fetchInferencePreferences.mockResolvedValue({
      preferredBackend: 'ollama',
      preferredModel: 'nomic-embed-text:latest',
      preferredEmbeddingModel: 'nomic',
    });
    fetchInferenceRuntimeModels.mockResolvedValue({
      backend: 'ollama',
      discoveryUnavailable: false,
      models: [{ id: 'nomic-embed-text:latest', name: 'nomic-embed-text:latest', state: 'available', resident: false }],
    });

    const user = userEvent.setup();
    renderAiSettings();

    await waitFor(() => expect(screen.getByTestId('load-model-nomic-embed-text:latest')).toBeInTheDocument());
    await user.click(screen.getByTestId('ai-settings-save-btn'));
    await user.click(screen.getByTestId('ai-settings-confirm-btn'));

    await waitFor(() => expect(saveInferencePreferences).toHaveBeenCalledWith(expect.objectContaining({ model: 'o1', embeddingModel: 'nomic' })));
  });

  it('warns that an emptying save unpins every pinned model', async () => {
    fetchInferenceOnboardingProfile.mockResolvedValue(profileWithInstalled(['o1'], [llm('o1', 'ollama')]));
    fetchInferenceTrackedModels.mockResolvedValue([pinnedTracked('o1')] as never);
    fetchInferencePreferences.mockResolvedValue({ preferredBackend: 'ollama' });

    const user = userEvent.setup();
    renderAiSettings();

    await waitFor(() => expect(screen.getByTestId('recommended-model-checkbox-o1')).toBeChecked());
    await user.click(screen.getByTestId('recommended-model-checkbox-o1'));

    await user.click(screen.getByTestId('ai-settings-save-btn'));

    // Still allowed — deselecting everything is a legitimate way to unpin — but the generic
    // "this restarts your apps" copy gave no hint that the pins go with it.
    expect(screen.getByTestId('ai-settings-confirm-description')).toHaveTextContent(/unpins every pinned model/);
  });

  it('keeps the ordinary confirmation copy when the selection is not being emptied', async () => {
    fetchInferenceOnboardingProfile.mockResolvedValue(profileWithInstalled(['o1'], [llm('o1', 'ollama')]));
    fetchInferenceTrackedModels.mockResolvedValue([pinnedTracked('o1')] as never);
    fetchInferencePreferences.mockResolvedValue({ preferredBackend: 'ollama' });

    const user = userEvent.setup();
    renderAiSettings();

    await waitFor(() => expect(screen.getByTestId('recommended-model-checkbox-o1')).toBeChecked());
    await user.click(screen.getByTestId('ai-settings-save-btn'));

    expect(screen.getByTestId('ai-settings-confirm-description')).toHaveTextContent(/restart your apps that use AI models/);
  });

  it('warns when the save would unpin models the panel is not even showing', async () => {
    // The unpin loop is not scoped to the selected backend: on vLLM it still walks the Ollama pins,
    // which are filtered out of the grid and so have no checkbox the operator could have cleared.
    fetchInferenceOnboardingProfile.mockResolvedValue(profileWithInstalled([], [llm('v1'), llm('o1', 'ollama')]));
    fetchInferenceTrackedModels.mockResolvedValue([pinnedTracked('o1')] as never);
    fetchInferencePreferences.mockResolvedValue({ preferredBackend: 'vllm' });

    const user = userEvent.setup();
    renderAiSettings();

    await waitFor(() => expect(screen.getByTestId('recommended-model-checkbox-v1')).toBeInTheDocument());
    expect(screen.queryByTestId('recommended-model-checkbox-o1')).not.toBeInTheDocument();

    await user.click(screen.getByTestId('ai-settings-save-btn'));

    expect(screen.getByTestId('ai-settings-confirm-description')).toHaveTextContent(/unpins every pinned model/);
  });

  it('does not promise to release a pin the save would leave alone', async () => {
    // The unpin loop only walks Ollama-backed pins, so a vLLM pin counts toward `pinnedModelIds`
    // but is never released. Warning about it would describe damage that does not happen.
    fetchInferenceOnboardingProfile.mockResolvedValue(profileWithInstalled([], [llm('v1')]));
    fetchInferenceTrackedModels.mockResolvedValue([pinnedTracked('v1', 'vllm')] as never);
    fetchInferencePreferences.mockResolvedValue({ preferredBackend: 'vllm' });

    const user = userEvent.setup();
    renderAiSettings();

    // Tracked pins seed as selected, so empty the selection to reach the destructive shape.
    await waitFor(() => expect(screen.getByTestId('recommended-model-checkbox-v1')).toBeChecked());
    await user.click(screen.getByTestId('recommended-model-checkbox-v1'));

    await user.click(screen.getByTestId('ai-settings-save-btn'));

    expect(screen.getByTestId('ai-settings-confirm-description')).toHaveTextContent(/restart your apps that use AI models/);
  });

  it('does not warn when an empty selection has no pins to release', async () => {
    // Nothing pinned, so this save does not unpin. Clearing the stored default is a separate
    // effect of the empty selection, and this dialog is only the unpin warning.
    fetchInferenceOnboardingProfile.mockResolvedValue(profileWithInstalled([]));
    fetchInferenceTrackedModels.mockResolvedValue([]);
    fetchInferencePreferences.mockResolvedValue({ preferredBackend: 'vllm', preferredModel: 'm1' });

    const user = userEvent.setup();
    renderAiSettings();

    await waitFor(() => expect(screen.getByTestId('recommended-model-checkbox-m1')).not.toBeChecked());
    await user.click(screen.getByTestId('ai-settings-save-btn'));

    expect(screen.getByTestId('ai-settings-confirm-description')).toHaveTextContent(/restart your apps that use AI models/);
  });

  // Clearing a saved key sent nothing for it: the save said "AI settings saved" and the Hub kept the
  // key, still enabled, so unknown models and AI apps went on using that provider.
  it('deletes a saved cloud key whose field was cleared, before the save restarts AI apps', async () => {
    fetchConfiguredCloudProviders.mockResolvedValue([{ provider: 'openai', apiKey: '••••••••', enabled: true, stored: true }]);

    const user = userEvent.setup();
    renderAiSettings();
    await waitFor(() => expect(screen.getByTestId('cloud-providers-held')).toHaveTextContent('openai'));

    await user.click(screen.getByTestId('clear-cloud-keys'));
    await user.click(screen.getByTestId('ai-settings-save-btn'));
    await user.click(screen.getByTestId('ai-settings-confirm-btn'));

    await waitFor(() => expect(saveInferencePreferences).toHaveBeenCalled());
    expect(removeCloudProviderConfig).toHaveBeenCalledWith('openai');
    expect(saveCloudProviderConfig).not.toHaveBeenCalled();
    // First, as the other cloud saves are: the preferences save is what restarts AI apps.
    expect(removeCloudProviderConfig.mock.invocationCallOrder[0]).toBeLessThan(saveInferencePreferences.mock.invocationCallOrder[0] ?? 0);
  });

  it('keeps a saved cloud key whose field was left alone', async () => {
    fetchConfiguredCloudProviders.mockResolvedValue([{ provider: 'openai', apiKey: '••••••••', enabled: true, stored: true }]);

    const user = userEvent.setup();
    renderAiSettings();
    await waitFor(() => expect(screen.getByTestId('cloud-providers-held')).toHaveTextContent('openai'));

    await user.click(screen.getByTestId('ai-settings-save-btn'));
    await user.click(screen.getByTestId('ai-settings-confirm-btn'));

    await waitFor(() => expect(saveInferencePreferences).toHaveBeenCalled());
    expect(saveCloudProviderConfig).toHaveBeenCalledWith({ provider: 'openai', enabled: true });
    expect(removeCloudProviderConfig).not.toHaveBeenCalled();
  });

  // Settings sends no URL, so a provider set to another server without a key had no way back to the
  // provider's own server short of the API.
  describe('a provider set to another server without a key', () => {
    const keyless = { provider: 'anthropic', apiKey: '', enabled: true, baseUrl: 'https://llm-proxy.example.test/v1' };

    it('is deleted when Remove was pressed', async () => {
      fetchConfiguredCloudProviders.mockResolvedValue([keyless]);

      const user = userEvent.setup();
      renderAiSettings();
      await waitFor(() => expect(screen.getByTestId('cloud-providers-held')).toHaveTextContent('anthropic'));

      await user.click(screen.getByTestId('remove-cloud-urls'));
      await user.click(screen.getByTestId('ai-settings-save-btn'));
      await user.click(screen.getByTestId('ai-settings-confirm-btn'));

      await waitFor(() => expect(saveInferencePreferences).toHaveBeenCalled());
      expect(removeCloudProviderConfig).toHaveBeenCalledWith('anthropic');
      expect(saveCloudProviderConfig).not.toHaveBeenCalled();
    });

    it('is left as it is by a save that did not touch it', async () => {
      fetchConfiguredCloudProviders.mockResolvedValue([keyless]);

      const user = userEvent.setup();
      renderAiSettings();
      await waitFor(() => expect(screen.getByTestId('cloud-providers-held')).toHaveTextContent('anthropic'));

      await user.click(screen.getByTestId('ai-settings-save-btn'));
      await user.click(screen.getByTestId('ai-settings-confirm-btn'));

      await waitFor(() => expect(saveInferencePreferences).toHaveBeenCalled());
      expect(removeCloudProviderConfig).not.toHaveBeenCalled();
      expect(saveCloudProviderConfig).not.toHaveBeenCalled();
    });
  });

  it('shows rescan error toast and skips profile refresh when rescan returns non-OK', async () => {
    rescanInferenceHardware.mockRejectedValue(new Error('HTTP 503'));

    const user = userEvent.setup();
    renderAiSettings();

    await waitFor(() => {
      expect(screen.getByTestId('hardware-profile-card')).toBeInTheDocument();
    });

    await user.click(screen.getByTestId('rescan-btn'));

    await waitFor(() => {
      expect(toast.error).toHaveBeenCalledWith('Rescan failed: HTTP 503');
    });

    expect(fetchInferenceOnboardingProfile).toHaveBeenCalledTimes(1);
  });

  it('shows the fail-closed Cloud Inference Boundary notice when CI_HUB_ALLOW_CLOUD_FALLBACK is false', async () => {
    renderAiSettings();

    const banner = await screen.findByTestId('cloud-fallback-policy-banner');
    expect(banner).toHaveTextContent('Cloud Inference Boundary: Fail-Closed Local Routing (CI_HUB_ALLOW_CLOUD_FALLBACK=false)');
  });

  it('shows the enabled Cloud Inference Fallback warning when CI_HUB_ALLOW_CLOUD_FALLBACK is true', async () => {
    fetchCloudFallbackPolicy.mockResolvedValue({ allowCloudFallback: true, hasCloudFallback: true, envFlag: 'CI_HUB_ALLOW_CLOUD_FALLBACK' });
    renderAiSettings();

    const banner = await screen.findByTestId('cloud-fallback-policy-banner');
    expect(banner).toHaveTextContent('Cloud Inference Fallback Enabled (CI_HUB_ALLOW_CLOUD_FALLBACK=true)');
  });

  // A key entered while cloud fallback is off is saved and never used.
  describe('the cloud key box', () => {
    const POLICY_ON = { allowCloudFallback: true, hasCloudFallback: false, envFlag: 'CI_HUB_ALLOW_CLOUD_FALLBACK' };
    const SAVED_KEY = [{ provider: 'openai', apiKey: '••••••••', enabled: true, stored: true }];

    it('stays away while the Hub uses no cloud keys and none is saved', async () => {
      renderAiSettings();

      await screen.findByTestId('cloud-fallback-policy-banner');
      expect(screen.queryByTestId('cloud-provider-card')).not.toBeInTheDocument();
    });

    it('shows a key saved earlier as one the Hub does not use, and goes once it is removed', async () => {
      fetchConfiguredCloudProviders.mockResolvedValueOnce(SAVED_KEY);
      const user = userEvent.setup();
      renderAiSettings();

      expect(await screen.findByTestId('cloud-provider-card')).toHaveAttribute('data-keys-used', 'false');
      await user.click(screen.getByTestId('clear-cloud-keys'));
      await user.click(screen.getByTestId('ai-settings-save-btn'));
      await user.click(screen.getByTestId('ai-settings-confirm-btn'));

      await waitFor(() => expect(removeCloudProviderConfig).toHaveBeenCalledWith('openai'));
      await waitFor(() => expect(screen.queryByTestId('cloud-provider-card')).not.toBeInTheDocument());
    });

    it('is there once cloud fallback is on', async () => {
      fetchCloudFallbackPolicy.mockResolvedValue(POLICY_ON);
      renderAiSettings();

      expect(await screen.findByTestId('cloud-provider-card')).toHaveAttribute('data-keys-used', 'true');
    });

    it('does not call a saved key unused when the Hub could not say', async () => {
      fetchCloudFallbackPolicy.mockResolvedValue(null);
      fetchConfiguredCloudProviders.mockResolvedValue(SAVED_KEY);
      renderAiSettings();

      expect(await screen.findByTestId('cloud-provider-card')).toHaveAttribute('data-keys-used', 'true');
    });
  });

  // With Ollama the engine, Settings showed no card for it, so after onboarding nothing here offered
  // to install it or said it was missing (seen on Windows on a fresh Hub).
  describe('with Ollama the engine', () => {
    afterEach(() => {
      delete (window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__;
    });

    it('shows Ollama’s setup, which says when Ollama answers', async () => {
      fetchInferencePreferences.mockResolvedValue({ preferredBackend: 'ollama' });
      renderAiSettings();

      const setup = await screen.findByTestId('ollama-backend-setup');
      expect(setup).toHaveTextContent('Set up Ollama');
      await waitFor(() => expect(setup).toHaveTextContent('Ollama detected'));
    });

    it('offers to install Ollama in the desktop window when it is missing, and runs the desktop’s installer', async () => {
      const invoke = vi.fn().mockResolvedValue({ state: 'completed', detail: null });
      (window as unknown as { __TAURI_INTERNALS__: { invoke: typeof invoke } }).__TAURI_INTERNALS__ = { invoke };
      fetchInferencePreferences.mockResolvedValue({ preferredBackend: 'ollama' });
      fetchOllamaInstallStatus.mockResolvedValue({ ready: false, running: false, endpointUrl: 'http://localhost:11434' });
      renderAiSettings();

      const setup = await screen.findByTestId('ollama-backend-setup');
      await waitFor(() => expect(setup).toHaveTextContent('Ollama not detected'));
      await userEvent.click(screen.getByRole('button', { name: /Run this automatically/ }));

      await waitFor(() => expect(invoke).toHaveBeenCalledWith('install_ollama_command'));
    });

    it('is not shown for another engine, whose own setup is shown instead', async () => {
      renderAiSettings();

      await waitFor(() => expect(screen.getByTestId('selected-backend')).toHaveTextContent('vllm'));
      expect(screen.queryByTestId('ollama-backend-setup')).not.toBeInTheDocument();
    });
  });
});
