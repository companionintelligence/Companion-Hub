import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useModelPullOrchestrator } from '@/lib/hooks/use-model-pull-orchestrator';

const { fetchOllamaInstallStatus, fetchVllmInstallStatus, fetchOmlxInstallStatus, fetchLemonadeInstallStatus, cancelInferenceModelPull } = vi.hoisted(
  () => ({
    fetchOllamaInstallStatus: vi.fn(),
    fetchVllmInstallStatus: vi.fn(),
    fetchOmlxInstallStatus: vi.fn(),
    fetchLemonadeInstallStatus: vi.fn(),
    cancelInferenceModelPull: vi.fn(),
  }),
);

const { fetchTrackedModels, ensurePullStarted } = vi.hoisted(() => ({
  fetchTrackedModels: vi.fn(),
  ensurePullStarted: vi.fn(),
}));

const { toastInfo } = vi.hoisted(() => ({ toastInfo: vi.fn() }));

vi.mock('sonner', () => ({ toast: { info: toastInfo } }));

vi.mock('@/lib/inference/inference-api', () => ({
  fetchOllamaInstallStatus,
  fetchVllmInstallStatus,
  fetchOmlxInstallStatus,
  fetchLemonadeInstallStatus,
  cancelInferenceModelPull,
}));

vi.mock('@/lib/inference/tracked-models', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/inference/tracked-models')>();
  return {
    ...actual,
    fetchTrackedModels,
    ensurePullStarted,
  };
});

describe('useModelPullOrchestrator', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    fetchOllamaInstallStatus.mockResolvedValue({ ready: true, running: true });
    fetchVllmInstallStatus.mockResolvedValue({ ready: false, running: false });
    fetchOmlxInstallStatus.mockResolvedValue({ ready: true, running: true });
    fetchLemonadeInstallStatus.mockResolvedValue({ ready: true, running: true });
    ensurePullStarted.mockResolvedValue({ status: 'queued', reason: null });
    cancelInferenceModelPull.mockResolvedValue({ catalogId: 'gemma3-270m', outcome: 'stopped' });
    fetchTrackedModels.mockResolvedValue([{ catalogId: 'phi-4-mini', state: 'pulling', pullProgress: 42 }] as never);
  });

  describe('a model unticked while it downloads', () => {
    const props = (selectedModelIds: string[], installedCatalogIds: string[] = []) => ({
      selectedModelIds,
      installedCatalogIds,
      enabled: true,
      bestEffort: true,
    });

    it('asks the Hub to stop its download and no other', async () => {
      const { rerender } = renderHook((p) => useModelPullOrchestrator(p), { initialProps: props(['phi-4-mini', 'gemma3-270m']) });
      await waitFor(() => expect(ensurePullStarted).toHaveBeenCalledWith('gemma3-270m', true));

      rerender(props(['phi-4-mini']));

      await waitFor(() => expect(cancelInferenceModelPull).toHaveBeenCalledWith('gemma3-270m'));
      expect(cancelInferenceModelPull).toHaveBeenCalledTimes(1);
    });

    it('asks for the stop only once the Hub has answered the start, which would otherwise queue it after the stop', async () => {
      let started: (value: unknown) => void = () => undefined;
      ensurePullStarted.mockImplementation((modelId: string) =>
        modelId === 'gemma3-270m'
          ? new Promise((resolve) => {
              started = resolve;
            })
          : Promise.resolve({ status: 'queued', reason: null }),
      );
      const { rerender } = renderHook((p) => useModelPullOrchestrator(p), { initialProps: props(['phi-4-mini', 'gemma3-270m']) });
      await waitFor(() => expect(ensurePullStarted).toHaveBeenCalledWith('gemma3-270m', true));

      rerender(props(['phi-4-mini']));
      await act(async () => {
        await new Promise((r) => setTimeout(r, 20));
      });
      expect(cancelInferenceModelPull).not.toHaveBeenCalled();

      await act(async () => {
        started({ status: 'queued', reason: null });
      });
      await waitFor(() => expect(cancelInferenceModelPull).toHaveBeenCalledWith('gemma3-270m'));
    });

    it('leaves a download alone that someone else queued, which the Hub answered as already in progress', async () => {
      let started: (value: unknown) => void = () => undefined;
      ensurePullStarted.mockImplementation((modelId: string) =>
        modelId === 'gemma3-270m'
          ? new Promise((resolve) => {
              started = resolve;
            })
          : Promise.resolve({ status: 'queued', reason: null }),
      );
      const { rerender } = renderHook((p) => useModelPullOrchestrator(p), { initialProps: props(['phi-4-mini', 'gemma3-270m']) });
      await waitFor(() => expect(ensurePullStarted).toHaveBeenCalledWith('gemma3-270m', true));

      // Unticked before the Hub answers that a bootstrap pre-pull or a Settings save had queued it.
      rerender(props(['phi-4-mini']));
      await act(async () => {
        started({ status: 'in_progress', reason: null });
        await new Promise((r) => setTimeout(r, 20));
      });

      expect(cancelInferenceModelPull).not.toHaveBeenCalled();
    });

    it('asks again on the next change when the stop did not reach the Hub but not once it has', async () => {
      cancelInferenceModelPull.mockRejectedValueOnce(new Error('Failed to fetch'));
      const { rerender } = renderHook((p) => useModelPullOrchestrator(p), { initialProps: props(['phi-4-mini', 'gemma3-270m', 'qwen3-0-6b']) });
      await waitFor(() => expect(ensurePullStarted).toHaveBeenCalledWith('qwen3-0-6b', true));

      rerender(props(['phi-4-mini', 'qwen3-0-6b']));
      await waitFor(() => expect(cancelInferenceModelPull).toHaveBeenCalledTimes(1));

      rerender(props(['phi-4-mini']));
      await waitFor(() => expect(cancelInferenceModelPull).toHaveBeenCalledTimes(3));
      expect(cancelInferenceModelPull.mock.calls.map(([id]) => id).sort()).toEqual(['gemma3-270m', 'gemma3-270m', 'qwen3-0-6b']);

      rerender(props([]));
      await waitFor(() => expect(cancelInferenceModelPull).toHaveBeenCalledWith('phi-4-mini'));
      expect(cancelInferenceModelPull).toHaveBeenCalledTimes(4);
    });

    it("shows the Hub's message when it cannot stop a download its engine has begun", async () => {
      const message = 'Lemonade cannot stop a download it has started, so gemma3-270m downloads to the end.';
      cancelInferenceModelPull.mockResolvedValue({ catalogId: 'gemma3-270m', outcome: 'refused', message });
      const { rerender } = renderHook((p) => useModelPullOrchestrator(p), { initialProps: props(['phi-4-mini', 'gemma3-270m']) });
      await waitFor(() => expect(ensurePullStarted).toHaveBeenCalledWith('gemma3-270m', true));

      rerender(props(['phi-4-mini']));

      await waitFor(() => expect(toastInfo).toHaveBeenCalledWith(message, expect.anything()));
      // Asking again would only be refused again.
      rerender(props([]));
      await waitFor(() => expect(cancelInferenceModelPull).toHaveBeenCalledWith('phi-4-mini'));
      expect(cancelInferenceModelPull.mock.calls.filter(([id]) => id === 'gemma3-270m')).toHaveLength(1);
    });

    it('leaves a model it never downloaded alone, such as one already installed', async () => {
      const { rerender } = renderHook((p) => useModelPullOrchestrator(p), { initialProps: props(['qwen3-8b', 'phi-4-mini'], ['qwen3-8b']) });
      await waitFor(() => expect(ensurePullStarted).toHaveBeenCalledWith('phi-4-mini', true));

      rerender(props(['phi-4-mini'], ['qwen3-8b']));
      await act(async () => {
        await new Promise((r) => setTimeout(r, 20));
      });

      expect(cancelInferenceModelPull).not.toHaveBeenCalled();
    });

    it('starts it again when it is ticked again, once the Hub has stopped it', async () => {
      let stopped: (value: unknown) => void = () => undefined;
      cancelInferenceModelPull.mockReturnValue(
        new Promise((resolve) => {
          stopped = resolve;
        }),
      );
      const { rerender } = renderHook((p) => useModelPullOrchestrator(p), { initialProps: props(['phi-4-mini', 'gemma3-270m']) });
      await waitFor(() => expect(ensurePullStarted).toHaveBeenCalledWith('gemma3-270m', true));
      rerender(props(['phi-4-mini']));
      await waitFor(() => expect(cancelInferenceModelPull).toHaveBeenCalledWith('gemma3-270m'));
      ensurePullStarted.mockClear();

      rerender(props(['phi-4-mini', 'gemma3-270m']));
      await act(async () => {
        await new Promise((r) => setTimeout(r, 20));
      });
      // Started now, the stop that is still on its way would end the new download.
      expect(ensurePullStarted).not.toHaveBeenCalledWith('gemma3-270m', true);

      await act(async () => {
        stopped({ catalogId: 'gemma3-270m', outcome: 'stopped' });
      });
      await waitFor(() => expect(ensurePullStarted).toHaveBeenCalledWith('gemma3-270m', true));
    });
  });

  it('starts pulls when selection changes and ollama is ready', async () => {
    const { rerender } = renderHook((props) => useModelPullOrchestrator(props), {
      initialProps: {
        selectedModelIds: [] as string[],
        installedCatalogIds: [] as string[],
        enabled: true,
        bestEffort: true,
      },
    });

    rerender({
      selectedModelIds: ['phi-4-mini'],
      installedCatalogIds: [],
      enabled: true,
      bestEffort: true,
    });

    await waitFor(() => {
      expect(ensurePullStarted).toHaveBeenCalledWith('phi-4-mini', true);
    });
  });

  it('does not start pulls when ollama is not ready', async () => {
    fetchOllamaInstallStatus.mockResolvedValue({ ready: false, running: false });

    renderHook(() =>
      useModelPullOrchestrator({
        selectedModelIds: ['phi-4-mini'],
        installedCatalogIds: [],
        enabled: true,
        bestEffort: true,
      }),
    );

    await act(async () => {
      await Promise.resolve();
    });

    expect(ensurePullStarted).not.toHaveBeenCalled();
  });

  it('reports progress from tracked models', async () => {
    const { result } = renderHook(() =>
      useModelPullOrchestrator({
        selectedModelIds: ['phi-4-mini'],
        installedCatalogIds: [],
        enabled: true,
        bestEffort: true,
      }),
    );

    await waitFor(() => {
      expect(result.current.progressById['phi-4-mini']).toBe(42);
    });
  });

  // Regression: the hook's readiness gate used to be resolved with Ollama's probe regardless of the
  // selected backend, because the only production caller never passed `inferenceBackend`. That was
  // inert while vLLM was the only alternative (the Hub cannot pull vLLM models at all), but
  // omlx IS Hub-loadable, so an operator with omlx up and Ollama down had their model
  // silently never load.
  it('gates readiness on omlx, not Ollama, when omlx is the selected backend', async () => {
    fetchOllamaInstallStatus.mockResolvedValue({ ready: false, running: false });
    fetchOmlxInstallStatus.mockResolvedValue({ ready: true, running: true });

    renderHook(() =>
      useModelPullOrchestrator({
        selectedModelIds: ['qwen3-8b-omlx'],
        installedCatalogIds: [],
        enabled: true,
        inferenceBackend: 'omlx',
        backendUrl: 'http://192.168.1.50:8080',
      }),
    );

    await waitFor(() => expect(ensurePullStarted).toHaveBeenCalledWith('qwen3-8b-omlx', expect.anything()));
    // The operator's unsaved endpoint must reach the probe — onboarding collects it before
    // install-step persists it, so the Hub default would be the wrong server to ask.
    expect(fetchOmlxInstallStatus).toHaveBeenCalledWith('http://192.168.1.50:8080');
  });

  it('does not start pulls when the selected backend is down, even if Ollama is up', async () => {
    fetchOllamaInstallStatus.mockResolvedValue({ ready: true, running: true });
    fetchOmlxInstallStatus.mockResolvedValue({ ready: false, running: false });

    renderHook(() =>
      useModelPullOrchestrator({
        selectedModelIds: ['qwen3-8b-omlx'],
        installedCatalogIds: [],
        enabled: true,
        inferenceBackend: 'omlx',
      }),
    );

    await act(async () => {
      await new Promise((r) => setTimeout(r, 50));
    });
    expect(ensurePullStarted).not.toHaveBeenCalled();
  });

  it('passes the selected omlx endpoint to the readiness probe', async () => {
    fetchOmlxInstallStatus.mockResolvedValue({ ready: true, running: true });

    renderHook(() =>
      useModelPullOrchestrator({
        selectedModelIds: ['qwen3-8b-omlx'],
        installedCatalogIds: [],
        enabled: true,
        inferenceBackend: 'omlx',
        backendUrl: 'http://192.168.1.50:8001',
      }),
    );

    await waitFor(() => expect(fetchOmlxInstallStatus).toHaveBeenCalledWith('http://192.168.1.50:8001'));
  });
});
