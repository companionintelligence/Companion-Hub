import { getAppListing, getInstalledApps, installApp } from '@/api-client/sdk.gen';
import { formatApiError } from '@/lib/format-api-error';
import { asLegacyTranslate } from '@/lib/i18n/legacy-translate';
import { fetchInferencePreferences, pinInferenceModel, saveCloudProviderConfig, saveInferencePreferences } from '@/lib/inference/inference-api';
import {
  automaticRunnersForBackend,
  installAndStartInferenceRunners,
  type AutomaticInferenceRunnerResult,
} from '@/lib/inference/auto-inference-runners';
import { isTauriDesktopApp } from '@/lib/hub-runtime-mode';
import { sdkResult } from '@/lib/sdk-unwrap';
import { describePullStartError, ensurePullsStarted, fetchTrackedModels, parsePullProgress, preferenceModelId } from '@/lib/inference/tracked-models';
import { claimOnboardingInstallUrn, onboardingInstallUrnClaimed, releaseOnboardingInstallUrn } from '../helpers/install-session';
import type { TrackedModel } from '@ci-hub/common/types';
import { Button } from '@/components/ui/Button';
import { useEffect, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { getInstalledAppsQueryKey, appContextQueryKey } from '@/api-client/@tanstack/react-query.gen';
import { InstallDialog } from '@/modules/app/components/dialogs/install-dialog/install-dialog';
import { isInstallFormValid } from '@/modules/app/components/install-form/form-validators';
import { addOptimisticInstalledApp, removeOptimisticInstalledApp } from '@/modules/app/helpers/optimistic-installed-apps';
import type { AppInfo } from '@/types/app.types';
import { TranslatableError } from '@/types/error.types';
import { Download, Loader2 } from 'lucide-react';
import { FailureLog } from './ai-setup/failure-log';
import { isLocalOmlxUrl } from './ai-setup/omlx-admin-key-prompt';
import { OnboardingAppIcon } from './onboarding-app-icon';
import { WizardCard } from './wizard-ui';
import type { OnboardingApp, AppInstallStatus, InstallSummary, AiSetupConfig } from '../helpers/types';
import { useTranslation } from 'react-i18next';

interface InstallStepProps {
  apps: OnboardingApp[];
  /** Exposure mode to use for all onboarding installs. Defaults to 'cloudflare'. */
  defaultExposureMode?: 'cloudflare' | 'tailscale' | 'local';
  /** Operator email/username used for sensible app-specific install defaults. */
  operatorUsername?: string;
  /** AI setup configuration from the previous step. */
  aiSetupConfig?: AiSetupConfig;
  onComplete: (summary: InstallSummary) => void;
  /**
   * When `false`, the install is deferred and this renders as a live review of the current
   * selection (no progress, no Continue button) until the parent flips it to `true`. Defaults
   * to `true` so existing callers auto-run on mount.
   */
  start?: boolean;
  /**
   * A reload of an install already underway. Cloud keys and runner setup already ran; asking
   * again would blank a saved key or start a second runner install.
   */
  resume?: boolean;
  /**
   * Downloads the Hub refused to start, by model id, as the onboarding page heard them. A refused download is
   * never tracked, so without this the row reads "Downloading..." for good and the pins never finish.
   */
  pullErrorsById?: Record<string, string>;
}

interface AppInstallState {
  app: OnboardingApp;
  status: AppInstallStatus;
  error?: string;
  /** The app's listing, which the install dialog opens on. Set once the app turned out to need answers. */
  info?: AppInfo;
}

/** What the install dialog reports about the row it was opened for. */
interface AnswerEvents {
  requested: (index: number) => void;
  refused: (index: number, error: unknown) => void;
}

function buildSummary(states: AppInstallState[], continuedInBackground = false): InstallSummary {
  return {
    results: states.map((s) => ({ app: s.app, status: s.status, error: s.error })),
    running: states.filter((s) => s.status === 'running').length,
    incomplete: states.filter((s) => s.status === 'incomplete').length,
    failed: states.filter((s) => s.status === 'failed').length,
    total: states.length,
    continuedInBackground,
  };
}

/** How often the step asks the Hub about the downloads and the apps. */
const POLL_INTERVAL_MS = 1000;
/**
 * How often it asks once an app is past the confirm window, or the downloads have run past SLOW_POLL_AFTER_MS.
 * The installed-apps list builds store details for every app and can take seconds on a busy Hub.
 */
const SLOW_POLL_INTERVAL_MS = 5000;
const SLOW_POLL_AFTER_MS = 120_000;
/** An app still installing after this long reads "Not yet confirmed". The step keeps asking about it. */
const APP_CONFIRM_WINDOW_MS = 120_000;
/**
 * When the install dialog's request got no answer, the Hub may be installing the app all the same. It lists an app only
 * once it has downloaded the app's files and checked its images, so the step looks for it this long before it asks again.
 */
const LOST_ANSWER_WINDOW_MS = 60_000;
/**
 * Statuses an app rests in that are not on the way to Running. Past the confirm window an app in one of them, or one
 * the Hub does not list, is no longer followed: it would hold the step open for good.
 */
const RESTING_APP_STATUSES = new Set(['stopped', 'stopping', 'missing', 'uninstalling', 'uninstalled']);
/**
 * A chosen model that has not started downloading after this long, while nothing else downloads either, is marked failed.
 * The Hub tracks neither a pull it refused once the model's turn came nor one it lost in a restart.
 */
const DOWNLOAD_START_WINDOW_MS = 60_000;
/** A status request that hangs must not stop the polling, so the step stops waiting for it after this long. */
const REQUEST_TIMEOUT_MS = 15_000;

function withTimeout<T>(request: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`No answer within ${ms} ms`)), ms);
    request.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

/**
 * The defaults the step stores. Each is the chosen id, or null while that model is not usable. Undefined
 * leaves it out of the save, which keeps the stored one.
 */
interface PreferenceModels {
  model: string | null | undefined;
  embeddingModel: string | null | undefined;
  visionModel: string | null | undefined;
}

const samePreferences = (a: PreferenceModels, b: PreferenceModels) =>
  a.model === b.model && a.embeddingModel === b.embeddingModel && a.visionModel === b.visionModel;

type InstalledStatus = 'running' | 'installing' | 'install_failed' | 'resting';

type AiPhaseStatus = 'pending' | 'installing-runners' | 'configuring-cloud' | 'pulling-models' | 'pinning-models' | 'done' | 'skipped';

interface AiPhaseState {
  status: AiPhaseStatus;
  cloudConfigured: boolean;
  modelProgress: Record<string, number>; // modelId -> 0-100
  modelErrors: Record<string, string>;
  modelsDone: boolean;
  runnerResults: AutomaticInferenceRunnerResult[];
  /**
   * Each chosen model that was not pinned, with the reason. Set when the first pin fails, and again once every
   * download has settled and its pin has run. Absent when the step ended before it got to the pins, which is not a
   * pin that happened either.
   */
  pinFailures?: Record<string, string>;
  /**
   * Set when the Hub refused more than one model and gave each the same reason, which is then said once above the
   * list. A GPU whose memory the Hub does not know refuses every pin with one long sentence.
   */
  pinRefusal?: string;
  error?: string;
}

export const InstallStep = ({
  apps,
  defaultExposureMode = 'cloudflare',
  operatorUsername,
  aiSetupConfig,
  onComplete,
  start = true,
  resume = false,
  pullErrorsById,
}: InstallStepProps) => {
  const { t } = useTranslation();
  const [states, setStates] = useState<AppInstallState[]>(apps.map((app) => ({ app, status: 'queued' })));
  const [done, setDone] = useState(false);
  const [aiPhase, setAiPhase] = useState<AiPhaseState>({
    status: aiSetupConfig && !aiSetupConfig.skipped ? 'pending' : 'skipped',
    cloudConfigured: false,
    // A model the engine already had is done before the first poll.
    modelProgress: Object.fromEntries((aiSetupConfig?.installedCatalogIds ?? []).map((id) => [id, 100])),
    modelErrors: {},
    modelsDone: false,
    runnerResults: [],
  });
  // The row whose questions the install dialog shows, or showed last: it stays mounted to animate out.
  const [answering, setAnswering] = useState<{ index: number; app: OnboardingApp; info: AppInfo; open: boolean } | null>(null);
  // The run owns the rows, so it takes what the dialog reports. Null until the AI settings are saved, as an app is
  // installed with those.
  const [answerEvents, setAnswerEvents] = useState<AnswerEvents | null>(null);
  const started = useRef(false);
  // Set only when the step goes away. A prop change must not stop the run: `started` keeps the
  // effect from starting another, so the step would sit on its spinners for good.
  const unmounted = useRef(false);
  const onCompleteRef = useRef(onComplete);
  onCompleteRef.current = onComplete;
  // The install effect runs once, and the page hears about refused downloads after it started.
  const pullErrorsRef = useRef(pullErrorsById);
  pullErrorsRef.current = pullErrorsById;
  const queryClient = useQueryClient();
  // The phone app is a Tauri webview too, but it has no runner installer.
  const canAutoInstallRunners = isTauriDesktopApp();

  const exposureModeOf = (app: OnboardingApp) => app.exposureMode ?? defaultExposureMode;

  const buildInstallBody = (app: OnboardingApp) => {
    const mode = exposureModeOf(app);
    const body: Record<string, unknown> = {
      localSubdomain: app.localSubdomain || app.appSlug,
      exposureMode: mode,
      exposedLocal: mode === 'cloudflare',
      openPort: mode === 'local',
    };

    if (app.appSlug === 'ci-hermes' && operatorUsername?.trim()) {
      body.GATEWAY_ALLOWED_USERS = operatorUsername.trim();
    }

    return body;
  };

  // While the install is deferred (start === false), mirror the live selection so the
  // review list below the app picker reflects what the user has chosen.
  useEffect(() => {
    if (started.current) return;
    setStates(apps.map((app) => ({ app, status: 'queued' as AppInstallStatus })));
  }, [apps]);

  useEffect(() => {
    unmounted.current = false;
    return () => {
      // The claims stay: a run underway still sends its requests, so a remount must not send them again.
      unmounted.current = true;
    };
  }, []);

  // biome-ignore lint/correctness/useExhaustiveDependencies: queryClient is stable from useQueryClient
  useEffect(() => {
    if (started.current) return;
    if (!start) return;
    started.current = true;

    const preexistingClaims = new Set(apps.flatMap((app) => (app.urn && onboardingInstallUrnClaimed(app.urn) ? [app.urn] : [])));
    for (const app of apps) {
      if (!app.urn || preexistingClaims.has(app.urn)) continue;
      claimOnboardingInstallUrn(app.urn);
    }

    // True once the step is gone. It stops the polling and the pinning, not the requests before
    // them. Continue says the setup carries on in the background, and an unsent request is lost.
    const cancelled = () => unmounted.current;

    const installAll = async () => {
      const minDelay = (ms: number) => new Promise((r) => setTimeout(r, ms));
      const installedCatalogIds = aiSetupConfig?.installedCatalogIds ?? [];
      const availablePreferenceModelIds = new Set(installedCatalogIds);
      // The Hub pins Ollama and Lemonade models, and downloads those and oMLX's. A session saved before
      // the two lists were split has only the first, which was both.
      const pinSelected = aiSetupConfig?.ollamaSelectedModelIds ?? aiSetupConfig?.selectedModels ?? [];
      const downloadSelected = aiSetupConfig?.downloadModelIds ?? pinSelected;
      const modelsToPull = downloadSelected.filter((id) => !availablePreferenceModelIds.has(id));
      // Downloads the Hub refused when this step asked for them after saving the preferences, with the
      // reason. A refused download is never tracked, so the download polling reads these (see takeRound).
      // Filled as the answers arrive, so one that comes after the step stopped waiting still counts.
      const pullRefusals: Record<string, string> = {};
      // The saved defaults every save leaves alone. Set before the first save (see `AiSetupConfig.keepSavedModels`).
      const keepSaved = { model: false, embeddingModel: !!aiSetupConfig?.keepSavedEmbeddingModel, visionModel: false };
      const preferenceModels = (tracked: TrackedModel[]): PreferenceModels => ({
        model: keepSaved.model ? undefined : preferenceModelId(aiSetupConfig?.preferredModelId, availablePreferenceModelIds, tracked),
        embeddingModel: keepSaved.embeddingModel
          ? undefined
          : preferenceModelId(aiSetupConfig?.preferredEmbeddingModelId, availablePreferenceModelIds, tracked),
        visionModel: keepSaved.visionModel
          ? undefined
          : preferenceModelId(aiSetupConfig?.preferredVisionModelId, availablePreferenceModelIds, tracked),
      });
      const finalStates: AppInstallState[] = apps.map((app) => ({ app, status: 'queued' as AppInstallStatus }));
      const stateAt = (index: number, app: OnboardingApp): AppInstallState => finalStates[index] ?? { app, status: 'queued' };

      // Null when the Hub did not answer, which says nothing about any app.
      const readInstalledStatuses = async (): Promise<Map<string, InstalledStatus> | null> => {
        try {
          const installedResult = await withTimeout(sdkResult(getInstalledApps()), REQUEST_TIMEOUT_MS);
          if (!installedResult.ok) return null;
          const data = (installedResult.data ?? {}) as { installed?: Array<{ info?: { urn?: string }; app?: { status?: string } }> };
          const installed = data.installed || [];
          const statusMap = new Map<string, InstalledStatus>();
          for (const item of installed) {
            const urn = item.info?.urn;
            if (!urn) continue;
            const appStatus = item.app?.status ?? '';
            if (appStatus === 'running') {
              statusMap.set(urn, 'running');
            } else if (appStatus === 'install_failed') {
              statusMap.set(urn, 'install_failed');
            } else if (RESTING_APP_STATUSES.has(appStatus)) {
              statusMap.set(urn, 'resting');
            } else {
              statusMap.set(urn, 'installing');
            }
          }
          return statusMap;
        } catch {
          return null;
        }
      };

      // ─── App Questions ────────────────────────────────────────────────
      // The wizard asks none of an app's own questions, and the Hub refuses an install that leaves a required one
      // without an answer, such as a password to choose. The install dialog asks those.

      // Null when the Hub did not answer. The install is then asked for as it is, and the Hub checks it.
      const readListing = async (urn: string): Promise<AppInfo | null> => {
        try {
          const listing = await withTimeout(sdkResult(getAppListing({ path: { urn } })), REQUEST_TIMEOUT_MS);
          const { info } = (listing.data ?? {}) as { info?: AppInfo };
          return listing.ok && info ? info : null;
        } catch {
          return null;
        }
      };

      const waitForAnswers = (index: number, app: OnboardingApp, info: AppInfo, error?: string) => {
        // Nothing is installing, so a reload has to look at this app again instead of following it.
        if (app.urn) releaseOnboardingInstallUrn(app.urn);
        finalStates[index] = { ...stateAt(index, app), status: 'needs-answers', info, error };
        setStates([...finalStates]);
      };

      // Setup can run again on a Hub that has some of the apps. Those have their answers. Read once an app has a question.
      let installedAtStart: ReturnType<typeof readInstalledStatuses> | undefined;

      // Read beside the AI setup below, which can take minutes, so the row says so before someone presses Continue.
      const needsAnswers = apps.map(async (app, index) => {
        if (!app.urn || preexistingClaims.has(app.urn)) return false;
        const info = await readListing(app.urn);
        // As the Hub checks it, which takes the port from the listing too.
        if (!info || isInstallFormValid({ ...buildInstallBody(app), port: info.port }, info.form_fields ?? [])) return false;
        installedAtStart ??= readInstalledStatuses();
        if ((await installedAtStart)?.has(app.urn)) return false;
        waitForAnswers(index, app, info);
        return true;
      });

      // What the last save stored, so the download polling can correct it.
      let savedModels: PreferenceModels | null = null;
      // The tracked-models read before the installs. The download polling takes it as its first round.
      let trackedBeforeInstalls: TrackedModel[] | null = null;

      // ─── AI Setup Phase ───────────────────────────────────────────────
      // Runners, cloud keys, and preferences go before the app installs, because an AI app gets its
      // inference config when its install starts. The downloads are waited on after the installs
      // are requested. Waiting first left the apps unrequested when someone pressed Continue.
      if (aiSetupConfig && !aiSetupConfig.skipped) {
        let automaticRunnerUrls = new Map<string, string>();
        let automaticRunnerKeys = new Map<string, string>();
        let automaticOmlxKey: string | undefined;
        const automaticRunners = automaticRunnersForBackend(aiSetupConfig.backend);

        // A reload already ran runner setup and cloud keys. Doing either again would install
        // the runners twice, or overwrite a saved key with the blank this session stores.
        if (!resume) {
          // Native runner setup belongs in the desktop shell. It is deliberately
          // best-effort: unsupported hardware or one failed install must not
          // prevent cloud configuration, model pulls, or app installation. The
          // Apple Silicon default is a deliberate two-runner pair: oMLX serves
          // chat and Ollama supplies embeddings.
          if (canAutoInstallRunners) {
            setAiPhase((prev) => ({ ...prev, status: 'installing-runners' }));
            try {
              const runnerResults = await installAndStartInferenceRunners(automaticRunners);
              setAiPhase((prev) => ({ ...prev, runnerResults }));
              automaticRunnerUrls = new Map(
                runnerResults.filter((result) => result.endpointUrl).map((result) => [result.runner, result.endpointUrl as string]),
              );
              automaticRunnerKeys = new Map(
                runnerResults.filter((result) => result.apiKey).map((result) => [result.runner, result.apiKey as string]),
              );
              automaticOmlxKey = runnerResults.find((result) => result.runner === 'omlx')?.apiKey?.trim() || undefined;
            } catch (error) {
              setAiPhase((prev) => ({
                ...prev,
                error: `${t('ONBOARDING_INFERENCE_RUNNERS_FAILED')} ${describePullStartError(error)}`,
              }));
            }
          }

          // Configure cloud providers
          if (aiSetupConfig.cloudProviders.length > 0) {
            setAiPhase((prev) => ({ ...prev, status: 'configuring-cloud' }));
            for (const cp of aiSetupConfig.cloudProviders) {
              try {
                await saveCloudProviderConfig({ provider: cp.provider, apiKey: cp.apiKey, enabled: cp.enabled });
              } catch {
                setAiPhase((prev) => ({
                  ...prev,
                  error: t('ONBOARDING_INSTALL_FAILED_CONFIGURE_PROVIDER', { provider: cp.provider, status: 0 }),
                }));
              }
            }
            setAiPhase((prev) => ({ ...prev, cloudConfigured: true }));
          }
        }

        let latestTracked: TrackedModel[] = [];
        if (modelsToPull.length > 0) {
          // A chosen model that has arrived, or is still arriving, is kept as a default; one that
          // failed or never started is not (see preferenceModelId).
          try {
            latestTracked = await withTimeout(fetchTrackedModels(), REQUEST_TIMEOUT_MS);
            trackedBeforeInstalls = latestTracked;
          } catch {
            // Decide from what is installed. A failed read must not hold up the installs.
          }
          for (const id of parsePullProgress(modelsToPull, installedCatalogIds, latestTracked).pulledIds) {
            availablePreferenceModelIds.add(id);
          }
        }

        const configuredOrAutomaticUrl = (configured: string | undefined, runner: string) =>
          configured?.trim() || automaticRunnerUrls.get(runner) || null;

        try {
          // Left out of the save, which keeps what is stored (see `AiSetupConfig.keepSavedModels`). Only
          // on the engine they were saved for: kept across a switch, another engine's model is handed out.
          // A Hub that does not say which engine it has keeps them. Embedders come from Ollama whatever
          // the chat engine, so `keepSavedEmbeddingModel` holds across a switch.
          const keepChatEngineModels = aiSetupConfig.keepSavedModels || aiSetupConfig.keepSavedChatModel || aiSetupConfig.keepSavedVisionModel;
          const savedBackend = keepChatEngineModels
            ? ((await withTimeout(fetchInferencePreferences(), REQUEST_TIMEOUT_MS).catch(() => null))?.preferredBackend ?? null)
            : null;
          const sameEngine = savedBackend === null || savedBackend === aiSetupConfig.backend;
          const keepModels = !!aiSetupConfig.keepSavedModels && sameEngine;
          keepSaved.model = keepModels || (!!aiSetupConfig.keepSavedChatModel && sameEngine);
          keepSaved.visionModel = keepModels || (!!aiSetupConfig.keepSavedVisionModel && sameEngine);
          keepSaved.embeddingModel ||= keepModels;
          const models = preferenceModels(latestTracked);
          await saveInferencePreferences({
            backend: aiSetupConfig.backend,
            ...models,
            // A resumed session stored these blank. Passing null would clear the key the first
            // pass already saved. Leaving them out keeps what is on disk.
            // The key that goes with the saved URL: the person's own for a URL they gave, else the one
            // the desktop started vLLM with.
            vllmApiKey: resume
              ? undefined
              : aiSetupConfig.vllmUrl?.trim()
                ? (aiSetupConfig.vllmApiKey ?? null)
                : (automaticRunnerKeys.get('vllm') ?? aiSetupConfig.vllmApiKey ?? null),
            vllmUrl: resume ? undefined : configuredOrAutomaticUrl(aiSetupConfig.vllmUrl, 'vllm'),
            omlxUrl: resume ? undefined : configuredOrAutomaticUrl(aiSetupConfig.omlxUrl, 'omlx'),
            // The key in oMLX's own settings, as the desktop app read or set it, else one typed in the
            // card. With neither, the stored key stays. The desktop app's key is this Mac's oMLX, so it
            // is never stored for an oMLX URL on another machine, which would send it there.
            omlxApiKey: resume
              ? undefined
              : (isLocalOmlxUrl(aiSetupConfig.omlxUrl) ? automaticOmlxKey : undefined) || aiSetupConfig.omlxApiKey?.trim() || undefined,
            decodeEndpoint: resume ? undefined : (aiSetupConfig.decodeEndpoint ?? null),
            encodeEndpoint: resume ? undefined : (aiSetupConfig.encodeEndpoint ?? null),
          });
          savedModels = models;
        } catch {
          setAiPhase((prev) => ({ ...prev, error: t('ONBOARDING_INSTALL_FAILED_SAVE_PREFERRED_BACKEND', { status: 0 }) }));
        }

        // Start the downloads now that the engines are installed and the Hub holds their URLs and
        // keys. The wizard starts the Ollama and Lemonade ones sooner when the engine already
        // answers, and the Hub ignores a second request for a download it runs. oMLX's start here:
        // oMLX refuses a download without the key this save just stored.
        if (modelsToPull.length > 0) {
          // A Hub that does not answer must not hold up the app installs. The polling still follows
          // whatever it started.
          Object.assign(
            pullRefusals,
            await withTimeout(ensurePullsStarted(modelsToPull, true, pullRefusals), REQUEST_TIMEOUT_MS).catch(() => undefined),
          );
        }
      }

      // ─── App Install Phase ────────────────────────────────────────────
      const alreadyInstalled = (await readInstalledStatuses()) ?? (await installedAtStart) ?? new Map<string, InstalledStatus>();

      const enqueueApp = async (index: number, app: OnboardingApp) => {
        if (!app.urn) {
          finalStates[index] = { ...stateAt(index, app), status: 'failed', error: t('ONBOARDING_APP_NOT_AVAILABLE_IN_STORE') };
          setStates([...finalStates]);
          return;
        }

        const waitsForAnswers = await needsAnswers[index];
        const known = alreadyInstalled.get(app.urn);
        // Claimed on an earlier load, or already on the Hub. Asking again starts a second install,
        // or a start, of the one that is already underway.
        if (known || preexistingClaims.has(app.urn)) {
          const status = known === 'running' ? 'running' : known === 'install_failed' ? 'failed' : 'installing';
          finalStates[index] = {
            ...stateAt(index, app),
            status,
            error: status === 'failed' ? t('ONBOARDING_INSTALL_FAILED_RETRY_MY_APPS') : undefined,
          };
          setStates([...finalStates]);
          return;
        }
        if (waitsForAnswers) return;

        finalStates[index] = { ...stateAt(index, app), status: 'installing' };
        setStates([...finalStates]);

        try {
          addOptimisticInstalledApp(queryClient, {
            urn: app.urn,
            // The dashboard's name, not the wizard's: `app.name` can be an onboarding-only override,
            // and using it here makes the tile rename itself once the real row lands.
            name: app.storeName ?? app.name,
            slug: app.appSlug,
            localSubdomain: app.localSubdomain,
          });
        } catch (_e) {
          // Non-fatal; proceed without optimistic cache
        }

        try {
          const installBody = buildInstallBody(app);
          const installResult = await sdkResult(
            installApp({
              path: { urn: app.urn },
              body: installBody,
            } as Parameters<typeof installApp>[0]),
          );

          if (!installResult.ok) {
            throw installResult.error ?? new Error(`HTTP ${installResult.status}`);
          }
        } catch (e) {
          // The listing was not read, or the Hub has since downloaded a newer version of the app that asks for more.
          const missesAnswers = (e as Error).message === 'APP_INSTALL_FORM_ERROR_INVALID';
          const askedFor = missesAnswers ? await readListing(app.urn) : null;
          if (askedFor) {
            waitForAnswers(index, app, askedFor);
          } else {
            releaseOnboardingInstallUrn(app.urn);
            const error = missesAnswers ? t('ONBOARDING_INSTALL_QUESTIONS_NOT_LOADED') : formatApiError(e, asLegacyTranslate(t));
            finalStates[index] = { ...stateAt(index, app), status: 'failed', error };
            setStates([...finalStates]);
          }
          // The app never made it into the database, so retract the row we invented for it. Left in
          // the cache it renders on the dashboard as a spinner for an app that will never exist.
          removeOptimisticInstalledApp(queryClient, app.urn);
          try {
            await queryClient.invalidateQueries({ queryKey: getInstalledAppsQueryKey() });
            await queryClient.invalidateQueries({ queryKey: appContextQueryKey() });
          } catch (_e) {
            // ignore
          }
        }
      };

      // ─── Model Downloads ──────────────────────────────────────────────
      // Followed for as long as the step is open. A large model takes longer than any fixed wait, and a
      // download the step stopped watching read "Queued" and then failed its pin.
      const downloadAndPin = async (setup: AiSetupConfig) => {
        const modelErrors: Record<string, string> = {};
        const modelProgress: Record<string, number> = Object.fromEntries(installedCatalogIds.map((id) => [id, 100]));
        const pinFailures: Record<string, string> = {};
        const hubRefusals = new Map<string, string>();
        const pinsAsked = new Set<string>();
        let pins = Promise.resolve();

        const publishPins = () => {
          const ordered: Record<string, string> = {};
          for (const id of pinSelected) {
            const reason = pinFailures[id];
            if (reason) ordered[id] = reason;
          }
          const refusals = [...hubRefusals.values()];
          const pinRefusal = refusals.length > 1 && new Set(refusals).size === 1 ? refusals[0] : undefined;
          setAiPhase((prev) => ({ ...prev, pinFailures: ordered, pinRefusal }));
        };

        // One pin at a time, in the order the downloads land, because the Hub checks each against the
        // pinned-model budget the earlier ones used. A slow pin holds up the next pin, not the polling.
        const pin = (modelId: string) => {
          if (pinsAsked.has(modelId)) return;
          pinsAsked.add(modelId);
          delete pinFailures[modelId];
          pins = pins.then(async () => {
            if (cancelled()) return;
            try {
              await pinInferenceModel(modelId);
            } catch (pinError) {
              const refusal = (pinError as Error)?.message;
              if (refusal) hubRefusals.set(modelId, refusal);
              pinFailures[modelId] = refusal || t('ONBOARDING_PIN_FAILED');
              publishPins();
            }
          });
        };

        /*
         * ⚠ A MODEL THE ENGINE HAS IS PINNABLE WHETHER OR NOT THIS HUB TRACKS IT. The Hub tracks a
         * model once it pulls or loads one, in memory. After a reset, a reinstall or a restart that
         * list is empty while every model is still in Ollama, so pinning only tracked models pinned
         * nothing. The row showed its check mark anyway. `availablePreferenceModelIds` starts as the
         * engine's own list from when the wizard opened, and each download that lands is added to it.
         * The Hub's pin loads a model that is on disk but untracked (`InferenceRouterService.pinTrackedModel`).
         */
        const pinLanded = () => {
          for (const modelId of pinSelected) {
            if (availablePreferenceModelIds.has(modelId)) pin(modelId);
          }
        };

        // Mid-way, a failed save is not tried again with the same models, so a Hub that refuses it is not asked
        // every second. The final save is skipped only when the last try stored exactly these models: one that
        // failed is asked again, and one that timed out may have landed after all.
        let lastTried = savedModels;
        const savePreferences = async (next: PreferenceModels, final = false) => {
          if (!savedModels) return;
          const isSaved = samePreferences(next, savedModels);
          const wasTried = lastTried !== null && samePreferences(next, lastTried);
          if (final ? isSaved && wasTried : isSaved || wasTried) return;
          lastTried = next;
          try {
            // Only the defaults: leaving the URLs and keys out keeps what the first save stored.
            await withTimeout(saveInferencePreferences({ backend: setup.backend, ...next }), REQUEST_TIMEOUT_MS);
            savedModels = next;
          } catch {
            // The last save stands.
          }
        };

        // Since when no chosen model has been on its way while one has yet to start. Null while something downloads.
        let idleSince: number | null = null;

        // Returns the tracked list once every download has landed or failed, otherwise null.
        const takeRound = async (tracked: TrackedModel[]): Promise<TrackedModel[] | null> => {
          const parsed = parsePullProgress(modelsToPull, installedCatalogIds, tracked);
          const stateOf = (id: string) => tracked.find((m) => m.catalogId === id)?.state;
          const arriving = (id: string) => stateOf(id) === 'pulling' || stateOf(id) === 'loading';
          const landed = (id: string) => availablePreferenceModelIds.has(id) || parsed.pulledIds.has(id);
          const failedNow: Record<string, string> = {};
          for (const id of modelsToPull) {
            // A model that landed has finished its download. An error after that is its pin failing to load it.
            if (landed(id)) continue;
            // A download the Hub refused to start is never tracked. This step heard the refusal when it
            // asked after saving the preferences, or the onboarding page heard it.
            const failure = parsed.errorsById[id] ?? (stateOf(id) ? undefined : (pullRefusals[id] ?? pullErrorsRef.current?.[id]));
            if (failure) failedNow[id] = failure;
          }

          const notStarted = modelsToPull.filter((id) => !landed(id) && !failedNow[id] && !arriving(id));
          if (notStarted.length === 0 || tracked.some((m) => m.state === 'pulling')) {
            idleSince = null;
          } else if (idleSince === null) {
            idleSince = Date.now();
          } else if (Date.now() - idleSince >= DOWNLOAD_START_WINDOW_MS) {
            for (const id of notStarted) failedNow[id] = t('ONBOARDING_INSTALL_DOWNLOAD_NOT_RUNNING');
          }

          // A model seen downloading again, after a Hub restart or a retry from Settings, has not failed.
          let recovered = false;
          for (const id of Object.keys(modelErrors)) {
            if (failedNow[id] || !(landed(id) || arriving(id))) continue;
            delete modelErrors[id];
            if (!pinsAsked.has(id)) delete pinFailures[id];
            recovered = true;
          }
          const newlyFailed = Object.keys(failedNow).filter((id) => !modelErrors[id]);
          Object.assign(modelProgress, parsed.progressById);
          Object.assign(modelErrors, failedNow);
          const failed = Object.keys(modelErrors).length;
          setAiPhase((prev) => ({
            ...prev,
            modelProgress: { ...modelProgress },
            modelErrors: { ...modelErrors },
            ...(newlyFailed.length > 0 ? { error: t('ONBOARDING_INSTALL_MODEL_DOWNLOADS_FAILED', { count: failed }) } : {}),
          }));
          for (const modelId of newlyFailed) {
            if (!pinsAsked.has(modelId) && !pinFailures[modelId]) pinFailures[modelId] = t('ONBOARDING_PIN_NOT_DOWNLOADED');
          }
          if (newlyFailed.length > 0 || recovered) publishPins();
          for (const id of parsed.pulledIds) {
            availablePreferenceModelIds.add(id);
          }
          pinLanded();

          if (modelsToPull.every((id) => availablePreferenceModelIds.has(id) || failedNow[id])) return tracked;

          /*
           * The Hub pulls one model at a time and tracks the rest only when their turn comes, so the save
           * before the installs dropped a choice still queued. Store it once it is pulling. A choice is only
           * ever added here: one whose download failed is dropped once the downloads have settled.
           */
          if (savedModels) {
            const now = preferenceModels(tracked);
            await savePreferences({
              model: savedModels.model ?? now.model,
              embeddingModel: savedModels.embeddingModel ?? now.embeddingModel,
              visionModel: savedModels.visionModel ?? now.visionModel,
            });
          }
          return null;
        };

        setAiPhase((prev) => ({ ...prev, status: modelsToPull.length > 0 ? 'pulling-models' : 'pinning-models' }));
        pinLanded();

        const watchStart = Date.now();
        // The read before the installs is the first round. The next one waits an interval.
        let tracked: TrackedModel[] | null = trackedBeforeInstalls;
        let settled: TrackedModel[] | null = null;
        while (modelsToPull.length > 0) {
          if (!tracked) {
            try {
              tracked = await withTimeout(fetchTrackedModels(), REQUEST_TIMEOUT_MS);
            } catch {
              // Asked again next round. A Hub that restarts mid-download answers once it is back.
            }
            if (cancelled()) return;
          }
          if (tracked) {
            settled = await takeRound(tracked);
            if (cancelled()) return;
            if (settled) break;
          }
          tracked = null;
          await minDelay(Date.now() - watchStart >= SLOW_POLL_AFTER_MS ? SLOW_POLL_INTERVAL_MS : POLL_INTERVAL_MS);
          if (cancelled()) return;
        }

        // Store what the downloads ended as, which drops a choice whose download failed.
        if (settled) await savePreferences(preferenceModels(settled), true);

        setAiPhase((prev) => ({ ...prev, status: 'pinning-models' }));
        // The loop ends only once every download landed or failed, so a chosen model the step never pinned failed
        // its download. It is named, so the row does not check a pin that did not happen.
        for (const modelId of pinSelected) {
          if (!pinsAsked.has(modelId) && !pinFailures[modelId]) pinFailures[modelId] = t('ONBOARDING_PIN_NOT_DOWNLOADED');
        }
        await pins;
        if (cancelled()) return;
        publishPins();
      };

      const followModels = async () => {
        if (!aiSetupConfig || aiSetupConfig.skipped || cancelled()) return;
        try {
          if (aiSetupConfig.selectedModels.length > 0) await downloadAndPin(aiSetupConfig);
        } catch {
          // Only something unexpected lands here. The pin row then says the pins were not attempted.
        }
        if (cancelled()) return;
        setAiPhase((prev) => ({ ...prev, status: 'done', modelsDone: true }));
      };

      // ─── App Status ───────────────────────────────────────────────────
      const refreshInstalledApps = () => {
        try {
          queryClient.invalidateQueries({ queryKey: getInstalledAppsQueryKey() });
          queryClient.invalidateQueries({ queryKey: appContextQueryKey() });
        } catch (_e) {
          // ignore
        }
      };
      // Apps past the confirm window that the Hub lists as resting, or does not list. Nothing more is coming for them.
      const givenUp = new Set<number>();
      const unsettled = (state: AppInstallState, index: number) =>
        !givenUp.has(index) && !!state.app.urn && (state.status === 'installing' || state.status === 'incomplete');
      // An app's confirm window runs from when the install dialog asked for it, or from when the Hub had answered the
      // requests for all the others.
      const answeredAt = new Map<number, number>();
      let othersAskedAt: number | undefined;
      // The dialog's requests that got no answer from the Hub, with the error.
      const lostAnswers = new Map<number, unknown>();

      let modelsFollowed = false;
      // The title says Installation Complete once every app is running or failed and every download has settled.
      const finish = () => {
        if (!cancelled() && modelsFollowed && !finalStates.some(unsettled)) setDone(true);
      };

      let followingApps = false;
      // Followed for as long as the step is open. On a slow machine (Docker Desktop on a Mac) an app can
      // outlast the confirm window, and its row still has to turn Running or Failed when the Hub says so.
      // An app the install dialog asks for joins the loop underway, or starts another.
      const followApps = async () => {
        if (followingApps) return;
        followingApps = true;
        while (finalStates.some(unsettled)) {
          const statusMap = await readInstalledStatuses();
          if (cancelled()) return;
          const now = Date.now();
          const waited = (index: number) => now - (answeredAt.get(index) ?? othersAskedAt ?? now);
          const isOverdue = (index: number) => waited(index) >= APP_CONFIRM_WINDOW_MS;
          let changed = false;
          let settledNow = false;

          for (let index = 0; index < finalStates.length; index++) {
            const state = finalStates[index];
            if (!state?.app.urn || !unsettled(state, index)) continue;
            const overdue = isOverdue(index);
            const confirmed = statusMap?.get(state.app.urn);
            if (confirmed === 'running') {
              finalStates[index] = { ...state, status: 'running', error: undefined };
              settledNow = true;
            } else if (confirmed === 'install_failed') {
              finalStates[index] = { ...state, status: 'failed', error: t('ONBOARDING_INSTALL_FAILED_RETRY_MY_APPS') };
              settledNow = true;
            } else if (state.info && lostAnswers.has(index) && statusMap && !confirmed && waited(index) >= LOST_ANSWER_WINDOW_MS) {
              waitForAnswers(index, state.app, state.info, formatApiError(lostAnswers.get(index), asLegacyTranslate(t)));
            } else if (overdue && statusMap && (confirmed === undefined || confirmed === 'resting')) {
              givenUp.add(index);
              finalStates[index] = { ...state, status: 'incomplete', error: t('ONBOARDING_INSTALL_STARTED_NOT_CONFIRMED') };
            } else if (overdue && state.status === 'installing') {
              finalStates[index] = { ...state, status: 'incomplete', error: t('ONBOARDING_INSTALL_STARTED_NOT_CONFIRMED') };
            } else {
              continue;
            }
            changed = true;
          }

          if (changed) setStates([...finalStates]);
          if (!finalStates.some(unsettled)) break;
          if (settledNow) refreshInstalledApps();
          // An app past the confirm window can take many minutes more, so it is asked about less often.
          const allOverdue = finalStates.every((state, index) => !unsettled(state, index) || isOverdue(index));
          await minDelay(allOverdue ? SLOW_POLL_INTERVAL_MS : POLL_INTERVAL_MS);
          if (cancelled()) return;
        }
        followingApps = false;
        refreshInstalledApps();
        finish();
      };

      setAnswerEvents({
        requested: (index) => {
          const state = finalStates[index];
          if (!state?.app.urn) return;
          claimOnboardingInstallUrn(state.app.urn);
          answeredAt.set(index, Date.now());
          lostAnswers.delete(index);
          givenUp.delete(index);
          finalStates[index] = { ...state, status: 'installing', error: undefined };
          setStates([...finalStates]);
          setDone(false);
          void followApps();
        },
        refused: (index, error) => {
          const state = finalStates[index];
          if (!state?.info) return;
          if (error instanceof TranslatableError && error.http) {
            waitForAnswers(index, state.app, state.info, formatApiError(error, asLegacyTranslate(t)));
          } else {
            // No answer is no refusal. Asked again at once, someone could give an app the Hub did install another
            // password than the one it was set up with. followApps asks again if the Hub turns out not to have it.
            lostAnswers.set(index, error);
            // It has stopped by now if the request took longer than the confirm window to fail.
            givenUp.delete(index);
            void followApps();
          }
        },
      });

      // Enqueue every other selected app immediately; the backend serializes Docker pulls.
      await Promise.all(apps.map((app, index) => enqueueApp(index, app)));
      othersAskedAt = Date.now();

      void followApps();
      await followModels();
      modelsFollowed = true;
      finish();
    };

    void installAll();
  }, [apps, defaultExposureMode, operatorUsername, resume, start]);

  const statusIcon = (status: AppInstallStatus) => {
    switch (status) {
      case 'queued':
        return (
          <span className="text-muted-foreground" data-testid="status-queued">
            ○
          </span>
        );
      case 'needs-answers':
        return (
          <span className="text-warning" data-testid="status-needs-answers">
            ?
          </span>
        );
      case 'installing':
        return <Loader2 className="w-4 h-4 animate-spin text-primary" data-testid="status-installing" />;
      case 'running':
        return (
          <span className="text-success" data-testid="status-running">
            ✓
          </span>
        );
      case 'incomplete':
        return (
          <span className="text-warning" data-testid="status-incomplete">
            ⏳
          </span>
        );
      case 'failed':
        return (
          <span className="text-destructive" data-testid="status-failed">
            ✕
          </span>
        );
    }
  };

  const aiStatusLabel = (state: 'waiting' | 'working' | 'done' | 'failed') => {
    switch (state) {
      case 'failed':
        return t('COMMON_FAILED');
      case 'done':
        return t('COMMON_RUNNING');
      case 'working':
        return t('ONBOARDING_INSTALL_STATUS_INSTALLING');
      case 'waiting':
        return t('ONBOARDING_INSTALL_STATUS_QUEUED');
    }
  };

  const aiMark = (state: 'waiting' | 'working' | 'done' | 'failed', label = aiStatusLabel(state)) => (
    <span className="inline-flex items-center gap-1.5">
      <span aria-hidden="true" className="w-4 text-center">
        {state === 'failed' ? '✕' : state === 'done' ? '✓' : state === 'working' ? '●' : '○'}
      </span>
      <span className="text-xs text-muted-foreground">{label}</span>
    </span>
  );

  const modelMark = (modelId: string): 'waiting' | 'working' | 'done' | 'failed' =>
    aiPhase.modelErrors[modelId]
      ? 'failed'
      : (aiPhase.modelProgress[modelId] ?? 0) >= 100
        ? 'done'
        : aiPhase.status === 'pulling-models'
          ? 'working'
          : 'waiting';

  // "Running" fits a runner. A model row says where its download is.
  const modelLabel = (state: 'waiting' | 'working' | 'done' | 'failed') =>
    state === 'done'
      ? t('ONBOARDING_INSTALL_STATUS_DOWNLOADED')
      : state === 'working'
        ? t('ONBOARDING_INSTALL_STATUS_DOWNLOADING')
        : aiStatusLabel(state);

  const statusLabel = (status: AppInstallStatus) => {
    switch (status) {
      case 'queued':
        return t('ONBOARDING_INSTALL_STATUS_QUEUED');
      case 'needs-answers':
        return t('ONBOARDING_INSTALL_STATUS_NEEDS_ANSWERS');
      case 'installing':
        return t('ONBOARDING_INSTALL_STATUS_INSTALLING');
      case 'running':
        return t('COMMON_RUNNING');
      case 'incomplete':
        return t('ONBOARDING_INSTALL_STATUS_NOT_CONFIRMED');
      case 'failed':
        return t('COMMON_FAILED');
    }
  };

  const runningCount = states.filter((s) => s.status === 'running').length;
  const failedCount = states.filter((s) => s.status === 'failed').length;
  const incompleteCount = states.filter((s) => s.status === 'incomplete').length;
  const needsAnswersCount = states.filter((s) => s.status === 'needs-answers').length;
  const processedCount = runningCount + failedCount + incompleteCount;
  const progress = apps.length > 0 ? Math.round((processedCount / apps.length) * 100) : 0;
  const hasAiWork = aiPhase.status !== 'skipped';
  // The models the pin step asks for. A host-served model (vLLM, oMLX) is the server's to keep loaded.
  const pinnableSelection = aiSetupConfig?.ollamaSelectedModelIds ?? aiSetupConfig?.selectedModels ?? [];
  const pinFailureEntries = Object.entries(aiPhase.pinFailures ?? {});
  // A check mark only for pins that happened: a step that ended before the pins, or a pin that was
  // refused or skipped, is marked failed and says which model and why. Each model is pinned when its
  // download lands, so the row is in progress until the last download settles.
  const pinMark: 'waiting' | 'working' | 'done' | 'failed' =
    aiPhase.status === 'pulling-models' || aiPhase.status === 'pinning-models'
      ? 'working'
      : aiPhase.status === 'done'
        ? aiPhase.pinFailures && pinFailureEntries.length === 0
          ? 'done'
          : 'failed'
        : 'waiting';
  const aiInProgress = hasAiWork && aiPhase.status !== 'done';
  const unavailableRunners = aiPhase.runnerResults.filter((result) => result.state === 'failed' || result.state === 'skipped');
  const unavailableRunnerCount = unavailableRunners.length;

  const summaryParts: string[] = [];
  if (runningCount > 0) summaryParts.push(t('ONBOARDING_COMPLETE_RUNNING_COUNT', { count: runningCount }));
  if (incompleteCount > 0) summaryParts.push(t('ONBOARDING_INSTALL_NOT_CONFIRMED_COUNT', { count: incompleteCount }));
  if (failedCount > 0) summaryParts.push(t('ONBOARDING_COMPLETE_FAILED_COUNT', { count: failedCount }));
  if (needsAnswersCount > 0) summaryParts.push(t('ONBOARDING_INSTALL_NEEDS_ANSWERS_COUNT', { count: needsAnswersCount }));

  const progressText = (() => {
    if (!start) {
      if (apps.length === 0) return t('ONBOARDING_CHOOSE_APPS_THEN_FINISH');
      return t('ONBOARDING_APPS_READY_TO_INSTALL', { count: apps.length });
    }

    if (done) {
      if (apps.length === 0) {
        return hasAiWork ? t('ONBOARDING_AI_SETUP_COMPLETE_NO_APPS') : t('ONBOARDING_NO_APPS_SELECTED_FOR_INSTALL');
      }
      return summaryParts.length > 0 ? `${summaryParts.join(', ')}.` : t('ONBOARDING_NO_APP_INSTALLS_NEEDED');
    }

    if (apps.length === 0) {
      return aiInProgress ? t('ONBOARDING_CONFIGURING_AI_SETUP') : t('ONBOARDING_NO_APPS_SELECTED_FOR_INSTALL');
    }

    if (processedCount + needsAnswersCount < apps.length) {
      return t('ONBOARDING_INSTALLING_PROGRESS', { current: processedCount + 1, total: apps.length });
    }

    // Each app is past "Installing", and the step still waits on a download or on an app not yet confirmed.
    return `${summaryParts.join(', ')}.`;
  })();

  const hasAppWork = !done && states.some((s) => s.status === 'queued' || s.status === 'installing' || s.status === 'incomplete');
  const continueButtonLabel = done
    ? t('COMMON_CONTINUE')
    : hasAppWork && aiInProgress
      ? t('ONBOARDING_CONTINUE_APPS_AI_BACKGROUND')
      : hasAppWork
        ? t('ONBOARDING_CONTINUE_APPS_BACKGROUND')
        : aiInProgress
          ? t('ONBOARDING_CONTINUE_AI_BACKGROUND')
          : t('COMMON_CONTINUE');

  return (
    <WizardCard>
      <div className="mb-5 flex items-center gap-3">
        <span className="text-primary [&_svg]:h-6 [&_svg]:w-6">
          <Download />
        </span>
        <div>
          <h2 className="text-lg font-medium tracking-tight sm:text-xl">
            {apps.length === 0
              ? t('ONBOARDING_NO_APPS_SELECTED_TITLE')
              : start
                ? done
                  ? needsAnswersCount > 0
                    ? t('ONBOARDING_INSTALL_NEEDS_ANSWERS_TITLE')
                    : t('ONBOARDING_INSTALLATION_COMPLETE')
                  : t('ONBOARDING_INSTALLING_APPS')
                : t('ONBOARDING_REVIEW_APPS')}
          </h2>
          <p className="mt-0.5 text-sm text-muted-foreground" data-testid="install-progress-text">
            {progressText}
          </p>
        </div>
      </div>

      {start && apps.length > 0 && (
        <div className="mb-4 h-2 w-full overflow-hidden rounded-full bg-muted">
          <div
            className="h-2 rounded-full bg-primary transition-[color,background-color,border-color,box-shadow,opacity,transform] duration-500 ease-out"
            style={{ width: `${progress}%` }}
          />
        </div>
      )}

      {/* AI Setup Phase */}
      {start && aiPhase.status !== 'skipped' && (
        <div className="mb-4 space-y-1" data-testid="ai-phase-section">
          <div className="text-xs font-medium text-muted-foreground   mb-2">{t('ONBOARDING_AI_SETUP')}</div>
          {canAutoInstallRunners && (
            <div className="flex items-center gap-2 px-3 py-1.5 text-sm" data-testid="inference-runners-phase">
              {aiMark(
                aiPhase.runnerResults.length > 0
                  ? aiPhase.runnerResults.some((result) => result.state === 'failed')
                    ? 'failed'
                    : 'done'
                  : aiPhase.status === 'installing-runners'
                    ? 'working'
                    : 'waiting',
              )}
              <span className="flex-1">{t('ONBOARDING_INFERENCE_RUNNERS')}</span>
              {unavailableRunnerCount > 0 && (
                <span className="text-xs text-warning">{t('ONBOARDING_INFERENCE_RUNNERS_UNAVAILABLE', { count: unavailableRunnerCount })}</span>
              )}
            </div>
          )}
          {canAutoInstallRunners &&
            unavailableRunners
              .filter((result) => result.detail)
              .map((result) => (
                <FailureLog
                  key={result.runner}
                  text={result.detail as string}
                  className="px-3 pb-1 pl-9 text-xs text-warning"
                  testId="inference-runner-reason"
                />
              ))}
          {canAutoInstallRunners &&
            aiPhase.runnerResults
              .filter((result) => result.warning && result.state !== 'failed' && result.state !== 'skipped')
              .map((result) => (
                <FailureLog
                  key={`${result.runner}-warning`}
                  text={result.warning as string}
                  className="px-3 pb-1 pl-9 text-xs text-warning"
                  testId="inference-runner-warning"
                />
              ))}
          {aiSetupConfig?.cloudProviders && aiSetupConfig.cloudProviders.length > 0 && (
            <div className="flex items-center gap-2 px-3 py-1.5 text-sm">
              {aiMark(aiPhase.cloudConfigured ? 'done' : aiPhase.status === 'configuring-cloud' ? 'working' : 'waiting')}
              <span>{t('ONBOARDING_CLOUD_PROVIDERS_CONFIGURED')}</span>
            </div>
          )}
          {aiSetupConfig?.selectedModels.map((modelId) => (
            <div key={modelId} className="flex items-center gap-2 px-3 py-1.5 text-sm" data-testid={`model-row-${modelId}`}>
              {aiMark(modelMark(modelId), modelLabel(modelMark(modelId)))}
              <span className="flex-1">
                {modelId}
                {modelId === aiSetupConfig.preferredModelId && <span className="ml-2 text-xs text-primary">{t('ONBOARDING_AGENT_DEFAULT')}</span>}
              </span>
              {aiPhase.modelErrors[modelId] ? (
                <span className="text-xs text-destructive max-w-[200px] truncate" title={aiPhase.modelErrors[modelId]}>
                  {t('ONBOARDING_SKIPPED')}
                </span>
              ) : (
                modelMark(modelId) === 'working' &&
                (aiPhase.modelProgress[modelId] ?? 0) > 0 && (
                  <span className="text-xs text-muted-foreground">{`${aiPhase.modelProgress[modelId]}%`}</span>
                )
              )}
            </div>
          ))}
          {aiPhase.error && (
            <div className="px-3 py-1 text-xs text-warning" data-testid="ai-phase-warning">
              {aiPhase.error}
            </div>
          )}
          {pinnableSelection.length > 0 && (
            <div className="px-3 py-1.5 text-sm" data-testid="pin-models-row">
              <div className="flex items-center gap-2">
                {aiMark(pinMark)}
                <span>{t('ONBOARDING_PIN_MODELS')}</span>
              </div>
              {pinFailureEntries.length > 0 && (
                <div className="ml-6 mt-1 space-y-0.5 text-xs text-destructive" data-testid="pin-models-failures">
                  {aiPhase.pinRefusal && <p data-testid="pin-models-refusal">{aiPhase.pinRefusal}</p>}
                  <ul className="space-y-0.5">
                    {pinFailureEntries.map(([modelId, reason]) => (
                      <li key={modelId}>
                        {reason === aiPhase.pinRefusal
                          ? t('ONBOARDING_PIN_NOT_PINNED_SAME_REASON', { model: modelId })
                          : t('ONBOARDING_PIN_NOT_PINNED', { model: modelId, reason })}
                      </li>
                    ))}
                  </ul>
                </div>
              )}
              {pinMark === 'failed' && !aiPhase.pinFailures && (
                <p className="ml-6 mt-1 text-xs text-destructive" data-testid="pin-models-failures">
                  {t('ONBOARDING_PIN_NOT_ATTEMPTED')}
                </p>
              )}
            </div>
          )}
          {aiPhase.status !== 'done' && aiPhase.status !== 'pending' && <div className="h-px bg-border my-2" />}
        </div>
      )}

      {/* App Install Phase */}
      <div className="space-y-1 max-h-[350px] overflow-y-auto pr-2" data-testid="install-app-list">
        {states.map((state, index) => (
          <div
            key={state.app.appSlug}
            className="flex items-center gap-3 px-3 py-2 rounded-lg transition-colors"
            data-testid={`install-row-${state.app.appSlug}`}
          >
            <span className="w-5 h-5 flex items-center justify-center text-sm font-medium">{statusIcon(state.status)}</span>
            <OnboardingAppIcon app={state.app} size={36} />
            {/* On a window as narrow as a phone's, the button goes below the text. */}
            <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-3 gap-y-2">
              <div className="min-w-[10rem] flex-1">
                <div className="text-sm font-medium">{state.app.name}</div>
                <div className="text-xs text-muted-foreground">
                  {state.status === 'needs-answers' && !answerEvents && hasAiWork
                    ? t('ONBOARDING_INSTALL_STATUS_NEEDS_ANSWERS_LATER')
                    : statusLabel(state.status)}
                </div>
                {state.error && <div className="text-xs text-destructive">{state.error}</div>}
              </div>
              {state.status === 'needs-answers' && (
                <Button
                  variant="outline"
                  size="sm"
                  className="shrink-0"
                  disabled={!answerEvents}
                  aria-label={t('ONBOARDING_INSTALL_ANSWER_NAMED', { name: state.app.name })}
                  onClick={() => {
                    if (state.info) setAnswering({ index, app: state.app, info: state.info, open: true });
                  }}
                  data-testid={`install-answer-${state.app.appSlug}`}
                >
                  {t('ONBOARDING_INSTALL_ANSWER')}
                </Button>
              )}
            </div>
          </div>
        ))}
      </div>

      {answering && (
        // Keyed, so an app whose request is still out keeps its own when the next app's questions open.
        <InstallDialog
          key={answering.info.urn}
          info={answering.info}
          isOpen={answering.open}
          onClose={() => setAnswering({ ...answering, open: false })}
          retryExposureMode={exposureModeOf(answering.app)}
          onRequested={() => answerEvents?.requested(answering.index)}
          onRefused={(error) => answerEvents?.refused(answering.index, error)}
        />
      )}

      {start && (
        <div className="mt-6 flex flex-wrap items-center justify-end gap-3 border-t border-border pt-5">
          {needsAnswersCount > 0 && (
            <p className="min-w-[14rem] flex-1 text-sm text-muted-foreground" data-testid="install-needs-answers-hint">
              {t('ONBOARDING_INSTALL_NEEDS_ANSWERS_HINT')}
            </p>
          )}
          <Button
            intent="primary"
            onClick={() => {
              const continuedInBackground = hasAppWork || aiInProgress;
              onCompleteRef.current(buildSummary(states, continuedInBackground));
            }}
            data-testid="install-continue-btn"
          >
            {continueButtonLabel}
          </Button>
        </div>
      )}
    </WizardCard>
  );
};
