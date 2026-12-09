import type { CancelModelPullResponseDto } from '@/api-client/types.gen';
import {
  cancelInferenceModelPull,
  fetchLemonadeInstallStatus,
  fetchOllamaInstallStatus,
  fetchOmlxInstallStatus,
  fetchVllmInstallStatus,
} from '@/lib/inference/inference-api';
import {
  describePullStartError,
  ensurePullStarted,
  ensurePullsStarted,
  fetchTrackedModels,
  parsePullProgress,
  waitForModelPulls,
  type ParsedPullProgress,
} from '@/lib/inference/tracked-models';
import type { InferenceBackendType } from '@ci-hub/common/types';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { toast } from 'sonner';

export interface ModelPullOrchestratorResult {
  progressById: Record<string, number>;
  errorsById: Record<string, string>;
  isPulling: boolean;
  activeCount: number;
  completedCount: number;
  /** Average progress (0–100) across models still downloading. */
  averageActiveProgress: number;
}

interface UseModelPullOrchestratorOptions {
  selectedModelIds: string[];
  installedCatalogIds: string[];
  /** When false, no pulls are started and polling is paused. */
  enabled: boolean;
  bestEffort?: boolean;
  /** Chat inference backend — gates readiness on that backend's health probe. */
  inferenceBackend?: InferenceBackendType;
  /**
   * Operator-supplied base URL for a host-run backend that has not been persisted yet (onboarding
   * collects it before install-step saves preferences). Without it the readiness probe checks the
   * Hub's default endpoint rather than the one the operator just typed into the setup card.
   */
  backendUrl?: string;
  /** Only these selected ids are pulled (Ollama-backed models when chat uses vLLM). */
  pullableModelIds?: string[];
}

/**
 * Send `request` for `modelId` once that model's last request to the Hub has been answered. A stop that
 * overtook a start found nothing to stop, so the start queued the model anyway. A start that overtook a
 * stop was ended by it.
 */
function afterLastRequest<T>(requests: Map<string, Promise<unknown>>, modelId: string, request: () => Promise<T>): Promise<T> {
  const next = (requests.get(modelId) ?? Promise.resolve()).then(request);
  const settled = next.catch(() => undefined);
  requests.set(modelId, settled);
  void settled.then(() => {
    if (requests.get(modelId) === settled) requests.delete(modelId);
  });
  return next;
}

function deriveStats(
  modelsNeedingDownload: string[],
  selectedModelIds: string[],
  installedSet: Set<string>,
  parsed: Pick<ParsedPullProgress, 'progressById' | 'errorsById'>,
): Pick<ModelPullOrchestratorResult, 'isPulling' | 'activeCount' | 'completedCount' | 'averageActiveProgress'> {
  const derivedActive = modelsNeedingDownload.filter((id) => {
    if (parsed.errorsById[id]) return false;
    const pct = parsed.progressById[id];
    return pct !== undefined && pct < 100;
  });
  const progressSum = derivedActive.reduce((sum, id) => sum + (parsed.progressById[id] ?? 0), 0);
  return {
    isPulling: derivedActive.length > 0,
    activeCount: derivedActive.length,
    completedCount: selectedModelIds.filter((id) => installedSet.has(id) || parsed.progressById[id] === 100).length,
    averageActiveProgress: derivedActive.length > 0 ? Math.round(progressSum / derivedActive.length) : 0,
  };
}

export function useModelPullOrchestrator({
  selectedModelIds,
  installedCatalogIds,
  enabled,
  bestEffort = true,
  inferenceBackend = 'ollama',
  backendUrl,
  pullableModelIds,
}: UseModelPullOrchestratorOptions): ModelPullOrchestratorResult {
  const [progressById, setProgressById] = useState<Record<string, number>>({});
  const [errorsById, setErrorsById] = useState<Record<string, string>>({});
  const [backendReady, setBackendReady] = useState(false);
  // Downloads the Hub refused to start. They are never tracked, so each poll would otherwise drop them.
  const refusedByIdRef = useRef<Record<string, string>>({});
  // Models this hook asked the Hub to download and has not asked to stop since.
  const askedIdsRef = useRef(new Set<string>());
  // Of those, the ones whose download this hook queued (the Hub answered `queued`). Only these are
  // stopped when unticked: an `in_progress` answer means a bootstrap pre-pull or a Settings save queued
  // it. That download is not the wizard's to stop.
  const queuedIdsRef = useRef(new Set<string>());
  // Each model's last start or stop on its way to the Hub. The next one for that model waits for it.
  const lastRequestByIdRef = useRef(new Map<string, Promise<unknown>>());

  const installedSet = useMemo(() => new Set(installedCatalogIds), [installedCatalogIds]);
  const pullTargets = pullableModelIds ?? selectedModelIds;
  const modelsNeedingDownload = useMemo(() => pullTargets.filter((id) => !installedSet.has(id)), [pullTargets, installedSet]);
  const orchestratorEnabled = enabled && backendReady && modelsNeedingDownload.length > 0;

  useEffect(() => {
    if (!enabled) {
      setBackendReady(false);
      return;
    }

    let cancelled = false;
    void (async () => {
      try {
        if (inferenceBackend === 'vllm') {
          const data = (await fetchVllmInstallStatus(backendUrl)) as { ready?: boolean; running?: boolean };
          if (!cancelled) setBackendReady(!!(data.ready ?? data.running));
          return;
        }
        if (inferenceBackend === 'omlx') {
          const data = (await fetchOmlxInstallStatus(backendUrl)) as { ready?: boolean; running?: boolean };
          if (!cancelled) setBackendReady(!!(data.ready ?? data.running));
          return;
        }
        if (inferenceBackend === 'lemonade') {
          const data = (await fetchLemonadeInstallStatus()) as { ready?: boolean; running?: boolean };
          if (!cancelled) setBackendReady(!!(data.ready ?? data.running));
          return;
        }
        const data = (await fetchOllamaInstallStatus()) as { ready?: boolean; running?: boolean };
        if (!cancelled) setBackendReady(!!(data.ready ?? data.running));
      } catch {
        if (!cancelled) setBackendReady(false);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [enabled, inferenceBackend, backendUrl]);

  const applyParsed = useCallback((parsed: ParsedPullProgress) => {
    setProgressById(parsed.progressById);
    setErrorsById({ ...refusedByIdRef.current, ...parsed.errorsById });
  }, []);

  useEffect(() => {
    if (!orchestratorEnabled) return;

    for (const modelId of modelsNeedingDownload) {
      askedIdsRef.current.add(modelId);
      // The answer is recorded before the next request for this model goes out, so a stop that waits
      // for this start knows whether the download is this hook's.
      const start = async () => {
        const { status, reason } = await ensurePullStarted(modelId, bestEffort);
        if (status === 'queued') queuedIdsRef.current.add(modelId);
        return reason;
      };
      void afterLastRequest(lastRequestByIdRef.current, modelId, start)
        .catch((err: unknown) => describePullStartError(err))
        .then((reason) => {
          const { [modelId]: _previous, ...others } = refusedByIdRef.current;
          refusedByIdRef.current = reason ? { ...others, [modelId]: reason } : others;
          if (reason) setErrorsById((prev) => ({ ...prev, [modelId]: reason }));
        });
    }
  }, [orchestratorEnabled, modelsNeedingDownload, bestEffort]);

  // A model unticked after its download was asked for: the Hub drops it from the queue or stops it, so
  // a model ticked by mistake neither downloads in full nor holds up the ones behind it. A model that
  // has finished downloading stays; the Hub leaves it alone.
  useEffect(() => {
    if (!enabled) return;
    const wanted = new Set(pullTargets);
    for (const modelId of [...askedIdsRef.current]) {
      if (wanted.has(modelId)) continue;
      askedIdsRef.current.delete(modelId);
      const { [modelId]: _refused, ...others } = refusedByIdRef.current;
      refusedByIdRef.current = others;
      const stop = async () => {
        if (!queuedIdsRef.current.has(modelId)) return;
        let reply: CancelModelPullResponseDto;
        try {
          reply = await cancelInferenceModelPull(modelId);
        } catch {
          // Not stopped: the next change to the ticked models asks again.
          askedIdsRef.current.add(modelId);
          return;
        }
        queuedIdsRef.current.delete(modelId);
        // Lemonade and oMLX finish a download they have begun. The Hub says so in `message`.
        if (reply.outcome === 'refused' && reply.message) toast.info(reply.message, { duration: 8000 });
      };
      void afterLastRequest(lastRequestByIdRef.current, modelId, stop);
    }
  }, [enabled, pullTargets]);

  useEffect(() => {
    if (!orchestratorEnabled) return;

    let cancelled = false;

    const poll = async () => {
      try {
        const tracked = await fetchTrackedModels();
        if (cancelled) return;
        applyParsed(parsePullProgress(selectedModelIds, installedCatalogIds, tracked));
      } catch {
        // ignore transient poll failures
      }
    };

    void poll();
    const intervalId = window.setInterval(() => void poll(), 1000);

    return () => {
      cancelled = true;
      window.clearInterval(intervalId);
    };
  }, [orchestratorEnabled, selectedModelIds, installedCatalogIds, applyParsed]);

  const stats = deriveStats(modelsNeedingDownload, selectedModelIds, installedSet, { progressById, errorsById });

  return {
    progressById,
    errorsById,
    ...stats,
  };
}

/** Imperative pull + wait for settings save and other non-hook callers. */
export async function pullAndPinModels(
  modelIds: string[],
  installedCatalogIds: string[],
  options?: { bestEffort?: boolean; timeoutMs?: number },
): Promise<{ errors: string[]; pulledIds: Set<string> }> {
  const requested = modelIds.filter((id) => !installedCatalogIds.includes(id));
  const refusedById = await ensurePullsStarted(requested, options?.bestEffort ?? false);
  const modelsToPull = requested.filter((id) => !refusedById[id]);
  const result = await waitForModelPulls(modelsToPull, installedCatalogIds, {
    timeoutMs: options?.timeoutMs ?? 600_000,
  });
  const errors = Object.entries({ ...refusedById, ...result.errorsById }).map(([id, msg]) => `${id}: ${msg}`);
  return { errors, pulledIds: result.pulledIds };
}
