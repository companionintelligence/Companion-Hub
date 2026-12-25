import { Injectable, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { extractAppUrn } from '@/common/helpers/app-helpers';
import { ConfigurationService } from '@/core/config/configuration.service';
import { LoggerService } from '@/core/logger/logger.service';
import type { AppUrn } from '@ci-hub/common/types';
import { inventoryListsModel, sameModelId } from '@/common/helpers/hub-pool';
import { type InferenceEnvStaleness, InferenceEnvStalenessService } from '../apps/inference-env-staleness.service';
import { DockerReadFacade } from '../docker/docker-read.facade';
import { AppCredentialsService } from '../inference/app-credentials.service';
import { appInferenceRequirements, checkModelRequirements } from '../inference/app-inference-requirements';
import type { PoolInventory } from '../inference/app-model-handout';
import { InferenceEndpointService } from '../inference/inference-endpoint.service';
import { KeptChatModelsService } from '../inference/kept-chat-models.service';
import { ModelPullerService, type PullOutcome } from '../inference/model-puller.service';
import { ModelRegistryService } from '../inference/model-registry.service';
import { AppLifecycleService } from './app-lifecycle.service';

/**
 * `settings.json` keys that change what the Hub hands AI apps for inference.
 *
 * Two routes write them. `PATCH /api/inference/preferences` used to restart every AI app, and
 * `PATCH /api/user-settings` restarted none, so the same preference change had a different effect
 * depending on which screen saved it. Both now call {@link AiAppInferenceRefreshService.requestRefresh}.
 * The two pool switches are here because they change routing and the pool's inventory; the other
 * pool knobs (affinity, pressure weight, pins, and the per-node prompt ceiling added by #1480) only
 * reorder candidates per request, so they change nothing an app holds in its env.
 */
export const INFERENCE_ENV_SETTING_KEYS = [
  'inferenceBackend',
  'inferenceModel',
  'inferenceEmbeddingModel',
  'inferenceVisionModel',
  'inferenceVllmApiKey',
  'inferenceVllmUrl',
  'inferenceOmlxUrl',
  'inferenceOmlxApiKey',
  'inferenceMaxNumCtx',
  'inferenceCloudProviders',
  'hubPoolEnabled',
  'hubPoolOutboundEnabled',
] as const;

/**
 * The inference-relevant keys a settings write actually changes.
 *
 * Carrying a key is not changing it. The General settings form submits every value it was loaded
 * with, and it is loaded from `userSettings`, which holds `inferenceModel`, `inferenceBackend` and
 * the pool switches too. Keyed on presence alone, saving a new time zone would sweep every AI app.
 */
export function changedInferenceEnvSettings(before: object | null | undefined, body: object | null | undefined): string[] {
  if (!body) return [];
  const previous = (before ?? {}) as Record<string, unknown>;
  const next = body as Record<string, unknown>;
  return INFERENCE_ENV_SETTING_KEYS.filter((key) => Object.hasOwn(next, key) && !sameSettingValue(previous[key], next[key]));
}

/** Structural equality for settings.json values; an absent key and an explicit null are the same setting. */
function sameSettingValue(a: unknown, b: unknown): boolean {
  return JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
}

/**
 * Debounce for bursts of writes. A Settings save that POSTs four cloud providers and then PATCHes
 * preferences is five requests inside a second; they should produce one sweep, not five.
 */
export const REFRESH_DEBOUNCE_MS = 1_500;

/**
 * Consecutive polls a new pool membership must hold before apps are restarted for it.
 *
 * The source is already debounced for disconnects — a peer only turns `unreachable` after three
 * failed 30 s capability probes — so this guards the other direction: a single read that lands
 * mid-update, or a pairing that is approved and immediately removed. Two polls is 30–60 s after a
 * change at the default cadence, which is also how long a new peer's inventory takes to arrive.
 */
export const MEMBERSHIP_SETTLE_POLLS = 2;

/**
 * How long after this service restarts an app it may not restart that app again on its own.
 *
 * The settle window stops a single bad read, not a peer that flaps. A peer drops to `unreachable`
 * after three failed 30 s probes and comes back on one success, so a wedged node (core-4's
 * JWT_SECRET wedge, 2026-09-14) can move membership every few minutes for hours, and each move
 * that holds two polls would restart every pooled agent on every node that pairs with it. An
 * OpenClaw turn of 47k tokens takes about 300 s to its first byte on the fleet, so an agent
 * restarted more often than that never finishes a turn. Inside the cooldown a stale app is left
 * running and checked again when it ends, so the last membership still reaches it. An operator's
 * own change is not held back.
 */
export const AUTOMATIC_RESTART_COOLDOWN_MS = 10 * 60_000;

interface PendingReason {
  reason: string;
  /** Raised by the membership watcher or after a Hub update rather than by an operator's write. */
  automatic: boolean;
  /** Restart a stale app even inside {@link AUTOMATIC_RESTART_COOLDOWN_MS}. */
  ignoreCooldown: boolean;
  /** The chosen chat model whose download failed: apps it held keep the chat model they have. */
  failedChoice?: string;
}

/** One app's outcome from a sweep, for logs and tests. */
export interface AiAppRefreshDecision {
  appUrn: AppUrn;
  restart: boolean;
  why: string;
}

/**
 * The one code path that brings running AI apps' inference config up to date.
 *
 * Triggers: an operator changing an inference setting (either route), pool membership changing (a
 * peer paired, unpaired, lost, or back), and the first start of another Hub version
 * (`syncInferenceAppsAfterHubUpgrade`). Before this, pairing and unpairing never regenerated
 * anything: `hasConnectedPeers()` is read when an app's env is generated, so core-4's apps kept the
 * direct Ollama URL after core-6 paired until someone restarted them by hand.
 *
 * A sweep restarts only the apps whose env is actually stale (see InferenceEnvStalenessService).
 * The preferences route used to restart every AI app, including Companion Memory, on any change,
 * even one that left its env byte-identical.
 */
@Injectable()
export class AiAppInferenceRefreshService implements OnModuleInit, OnModuleDestroy {
  private debounceTimer: NodeJS.Timeout | null = null;
  private pending: PendingReason[] = [];
  private sweep: Promise<AiAppRefreshDecision[]> | null = null;
  private sweepAgain = false;
  /** When this service last restarted each app, for {@link AUTOMATIC_RESTART_COOLDOWN_MS}. */
  private lastRestartAt = new Map<AppUrn, number>();
  private recheckTimer: NodeJS.Timeout | null = null;
  private recheckAt = 0;
  private stopListeningForPulls: (() => void) | null = null;

  private watchTimer: NodeJS.Timeout | null = null;
  private stopped = false;
  /** The membership apps were last brought in line with; null until the first observation. */
  private observed: { signature: string; description: string } | null = null;
  private candidate: { signature: string; description: string; seen: number } | null = null;

  constructor(
    private readonly logger: LoggerService,
    private readonly appLifecycle: AppLifecycleService,
    private readonly staleness: InferenceEnvStalenessService,
    private readonly appCredentials: AppCredentialsService,
    private readonly endpoints: InferenceEndpointService,
    private readonly configuration: ConfigurationService,
    private readonly dockerRead: DockerReadFacade,
    private readonly modelPuller: ModelPullerService,
    private readonly modelRegistry: ModelRegistryService,
    private readonly keptChatModels: KeptChatModelsService,
  ) {}

  onModuleInit(): void {
    this.scheduleMembershipPoll();
    this.stopListeningForPulls = this.modelPuller.onPullEnded((catalogId, outcome) => this.chosenModelEnded(catalogId, outcome));
  }

  onModuleDestroy(): void {
    this.stopped = true;
    this.stopListeningForPulls?.();
    this.stopListeningForPulls = null;
    for (const timer of [this.watchTimer, this.debounceTimer, this.recheckTimer]) {
      if (timer) clearTimeout(timer);
    }
    this.watchTimer = null;
    this.debounceTimer = null;
    this.recheckTimer = null;
  }

  /**
   * Ask for a sweep. Returns immediately; the sweep runs after {@link REFRESH_DEBOUNCE_MS} of quiet.
   * The credentials cache is dropped now rather than then, so an app that bootstraps inside the
   * debounce window already gets the new answer.
   */
  requestRefresh(reason: string, options?: { automatic?: boolean; ignoreCooldown?: boolean; failedChoice?: string }): void {
    this.appCredentials.invalidateCache();
    this.pending.push({
      reason,
      automatic: options?.automatic === true,
      ignoreCooldown: options?.ignoreCooldown === true,
      ...(options?.failedChoice ? { failedChoice: options.failedChoice } : {}),
    });
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
    }
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null;
      void this.flush();
    }, REFRESH_DEBOUNCE_MS);
    this.debounceTimer.unref?.();
  }

  /** Run whatever is pending now. Single-flight: a request that arrives mid-sweep runs once it ends. */
  async flush(): Promise<AiAppRefreshDecision[]> {
    if (this.sweep) {
      this.sweepAgain = true;
      return this.sweep;
    }
    const batch = this.pending;
    this.pending = [];
    if (batch.length === 0) {
      return [];
    }
    this.sweep = this.runSweep(batch).finally(() => {
      this.sweep = null;
      if (this.sweepAgain) {
        this.sweepAgain = false;
        void this.flush();
      }
    });
    return this.sweep;
  }

  private async runSweep(batch: PendingReason[]): Promise<AiAppRefreshDecision[]> {
    const trigger = [...new Set(batch.map((entry) => entry.reason))].join('; ');
    // Any operator write in the batch makes it an operator sweep: they asked for the change.
    const automatic = batch.every((entry) => entry.automatic);
    const cooldown = automatic && !batch.some((entry) => entry.ignoreCooldown);
    // Two failed downloads can share a batch when the person picked again in between: the one still
    // saved is the one its apps keep a model for, else (a save of none) the latest.
    const failures = batch.flatMap((entry) => (entry.failedChoice ? [entry.failedChoice] : []));
    const preferredNow = failures.length > 0 ? this.configuration.getInferencePreferences().preferredModel : null;
    const failedChoice = failures.find((choice) => choice === preferredNow) ?? failures[failures.length - 1] ?? null;
    const decisions: AiAppRefreshDecision[] = [];
    // Read once per sweep: restartAiApps asks about every running AI app at once, and each read
    // probes every local engine and the peer table. A failed read is not kept, so the next app tries again.
    let inventory: Promise<PoolInventory> | null = null;
    const readInventory = () =>
      (inventory ??= this.endpoints.poolInventory('InferenceRefresh').catch((err: unknown) => {
        inventory = null;
        throw err;
      }));

    await this.appLifecycle.restartAiApps({
      trigger,
      shouldRestart: async (appUrn) => {
        const decision = await this.decide(appUrn, { automatic, cooldown, failedChoice }, readInventory);
        decisions.push(decision);
        if (decision.restart) {
          this.lastRestartAt.set(appUrn, Date.now());
        }
        this.logger.info(
          `[InferenceRefresh] ${appUrn}: ${decision.restart ? 'restarting' : 'leaving running'} — ${decision.why} (trigger: ${trigger})`,
        );
        return decision.restart;
      },
    });
    return decisions;
  }

  private async decide(
    appUrn: AppUrn,
    sweep: { automatic: boolean; cooldown: boolean; failedChoice: string | null },
    readInventory: () => Promise<PoolInventory>,
  ): Promise<AiAppRefreshDecision> {
    const { automatic, cooldown, failedChoice } = sweep;
    try {
      let result = await this.staleness.check(appUrn);
      if (!result.aiApp) {
        return { appUrn, restart: false, why: 'the Hub hands it no inference config' };
      }
      if (!result.stale) {
        // The env can already name the saved model while OpenClaw's picker still holds an
        // older downloaded row. An operator save puts that agent back on Hub Auto. An
        // automatic sweep leaves the pick until the next start.
        if (!automatic) {
          const picker = await this.openClawLocalPicker(appUrn);
          if (picker) {
            return { appUrn, ...picker };
          }
        }
        return { appUrn, restart: false, why: 'its inference config is already current' };
      }
      const downloading = await this.chosenChatModelDownloading(appUrn, result, readInventory);
      if (downloading) {
        return {
          appUrn,
          restart: false,
          why: `stale (${result.reasons.join('; ') || 'stale'}), but the chosen chat model ${downloading} is still downloading; keeping the model it has until it lands`,
        };
      }
      // The download it was held for failed: it keeps its chat model and takes the rest of the save.
      const keeps = failedChoice ? await this.keepsChatModelAfterFailure(appUrn, result, failedChoice, readInventory) : null;
      if (keeps && failedChoice) {
        this.keptChatModels.keep(extractAppUrn(appUrn).appName, keeps, failedChoice);
        this.appCredentials.invalidateCache();
        result = await this.staleness.check(appUrn);
        if (!result.stale) {
          return {
            appUrn,
            restart: false,
            why: `the chosen chat model ${failedChoice} did not download; it keeps chat model ${keeps} and nothing else changed`,
          };
        }
      }
      if (automatic && (result.wouldRemoveEndpoint || result.wouldRemoveChatModel)) {
        const loses = result.wouldRemoveEndpoint ? 'its inference endpoint' : 'its chat model';
        return { appUrn, restart: false, why: `stale (${result.reasons.join('; ')}), but regenerating now would remove ${loses}` };
      }
      const kept = keeps !== null && result.current?.chatModel === keeps;
      const why = (result.reasons.join('; ') || 'stale') + (kept ? `; keeping chat model ${keeps}, since ${failedChoice} did not download` : '');
      const last = this.lastRestartAt.get(appUrn);
      // An app the failed download held takes the rest of its save now, as a landing would have moved it.
      // Every other stale app in that sweep waits out the cooldown as on any automatic sweep.
      const waitMs = cooldown && keeps === null && last !== undefined ? last + AUTOMATIC_RESTART_COOLDOWN_MS - Date.now() : 0;
      if (waitMs > 0) {
        this.scheduleRecheck(waitMs);
        const ago = Math.round((Date.now() - (last ?? 0)) / 1000);
        return {
          appUrn,
          restart: false,
          why: `stale (${why}), but restarted for inference ${ago} s ago; checking again in ${Math.ceil(waitMs / 1000)} s`,
        };
      }
      return { appUrn, restart: true, why };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      // An operator changed a setting and expects apps to pick it up, which is what a restart did
      // unconditionally before this check existed. Nobody asked for an automatic one.
      return automatic
        ? { appUrn, restart: false, why: `staleness check failed (${message}); not restarting automatically` }
        : { appUrn, restart: true, why: `staleness check failed (${message}); restarting because a setting changed` };
    }
  }

  /**
   * The chosen chat model's catalog id when it is still downloading and a restart would move this app
   * off the chat model it runs on (see {@link movesOffItsModel}). The app keeps its model, and
   * {@link chosenModelEnded} moves it once the download is done.
   */
  private async chosenChatModelDownloading(
    appUrn: AppUrn,
    result: InferenceEnvStaleness,
    readInventory: () => Promise<PoolInventory>,
  ): Promise<string | null> {
    const chosen = this.configuration.getInferencePreferences().preferredModel;
    if (!chosen || !this.modelPuller.isPullPending(chosen)) return null;
    return (await this.movesOffItsModel(appUrn, result, chosen, readInventory)) ? chosen : null;
  }

  /**
   * The chat model this app keeps after the download of `failedChoice` failed: the one it has, when a
   * restart would move it off that model, as {@link chosenChatModelDownloading} held it for. Not once
   * the person has picked another chat model, and not while the same model downloads again. A save of
   * none is not a pick: the setup wizard drops a chat model whose download failed that way.
   */
  private async keepsChatModelAfterFailure(
    appUrn: AppUrn,
    result: InferenceEnvStaleness,
    failedChoice: string,
    readInventory: () => Promise<PoolInventory>,
  ): Promise<string | null> {
    const preferred = this.configuration.getInferencePreferences().preferredModel;
    if ((preferred && preferred !== failedChoice) || this.modelPuller.isPullPending(failedChoice)) return null;
    return (await this.movesOffItsModel(appUrn, result, failedChoice, readInventory)) ? (result.generated?.chatModel ?? null) : null;
  }

  /**
   * Whether a restart would move this app from the chat model it runs on to another one that is not
   * `chosen`, which can only be a fallback: a model the person may have unticked, and one the app's
   * first request then loads into memory. Not for an app with no chat model, which is better off with
   * the fallback than with nothing, and not for a move to the chosen model itself where the new route
   * already serves it (a pool peer has it). With no Ollama model installed that the resolver ranks,
   * it names the chosen one before it lands, and an app moved there gets a 404 for every request until
   * then. Not when the route changes either, nor when the model the app has is no longer served (its
   * peer left, or it was deleted): keeping it would leave the app failing every request. And not for
   * an app whose requirements the chosen model does not meet, which would never be moved to it.
   */
  private async movesOffItsModel(
    appUrn: AppUrn,
    result: InferenceEnvStaleness,
    chosen: string,
    readInventory: () => Promise<PoolInventory>,
  ): Promise<boolean> {
    const { generated, current } = result;
    if (!generated?.chatModel || !current || current.chatModel === generated.chatModel) return false;
    if (generated.routedThroughPool !== current.routedThroughPool) return false;
    const curated = this.modelRegistry.getCuratedModel(chosen);
    const target = current.chatModel;
    const movesToChosen = target !== null && (target === chosen || (curated !== undefined && sameModelId(target, curated.backendModelId)));
    if (movesToChosen && (await this.stillServed(target, current.routedThroughPool, readInventory))) return false;
    if (checkModelRequirements(curated, appInferenceRequirements(extractAppUrn(appUrn).appName)).verdict === 'fails') return false;
    return this.stillServed(generated.chatModel, generated.routedThroughPool, readInventory);
  }

  /** Whether the route an app holds still reaches `model`: this node's backends, plus its peers' when it goes through the pool. */
  private async stillServed(model: string, routedThroughPool: boolean, readInventory: () => Promise<PoolInventory>): Promise<boolean> {
    try {
      const inventory = await readInventory();
      return inventory.backends.some((backend) => (routedThroughPool || backend.local) && inventoryListsModel(backend.models, model));
    } catch (err) {
      this.logger.debug(`[InferenceRefresh] could not read what this node serves: ${err instanceof Error ? err.message : String(err)}`);
      return false;
    }
  }

  /**
   * A model the person chose finished downloading. Nothing else would move the apps to it: the sweep
   * their save started ran while it was still on its way, and handed out what was on disk or kept a
   * held app where it was. It is that save taking effect, so the cooldown does not hold it back.
   * Otherwise it sweeps as an automatic one does: a landing is not a save, so it does not take back
   * an OpenClaw pick or restart an app whose staleness check failed.
   *
   * When the chosen chat model's download fails instead, the apps it held keep the chat model they
   * have (KeptChatModelsService) and take the rest of that save, such as a new embedding model.
   * Without this the next sweep, automatic or not, handed them the fallback the hold kept them off.
   *
   * A download someone stopped (the setup wizard unticked the model) is neither: nothing landed and
   * nothing failed that the apps should give up on.
   */
  private chosenModelEnded(catalogId: string, outcome: PullOutcome): void {
    if (this.stopped || outcome === 'stopped') return;
    const preferences = this.configuration.getInferencePreferences();
    if (outcome === 'failed') {
      if (catalogId === preferences.preferredModel) {
        // Not ignoreCooldown: a bootstrap.env pre-pull queues the saved model again on an app's next
        // fetch, so a download that keeps failing would otherwise lift the cooldown for every stale app
        // each time. The apps the failure releases skip it in `decide`.
        this.requestRefresh(`chosen chat model ${catalogId} did not download`, {
          automatic: true,
          failedChoice: catalogId,
        });
      }
      return;
    }
    const role =
      catalogId === preferences.preferredModel
        ? 'chat'
        : catalogId === preferences.preferredEmbeddingModel
          ? 'embedding'
          : catalogId === preferences.preferredVisionModel
            ? 'vision'
            : null;
    if (role === 'chat') {
      this.keptChatModels.forget();
    }
    if (role) {
      this.requestRefresh(`chosen ${role} model ${catalogId} finished downloading`, {
        automatic: true,
        ignoreCooldown: true,
      });
    }
  }

  /**
   * OpenClaw stores a click on a downloaded model as `ollama/<tag>`. That is not the
   * Hub handout, so the env comparison stays current and Save would leave the old row
   * selected. Returns a restart when an operator save should take the default back, or
   * when the config couldn't be read: like a failed staleness check, an operator who
   * saved gets the restart a save always did before these checks existed.
   *
   * The config is read out of the running container, not from the app-data folder. Where
   * that folder can't hold POSIX permissions (a Windows drive), OpenClaw's `/data` is a
   * named volume, and the folder holds no config, or an old one OpenClaw no longer writes.
   */
  private async openClawLocalPicker(appUrn: AppUrn): Promise<Pick<AiAppRefreshDecision, 'restart' | 'why'> | null> {
    if (extractAppUrn(appUrn).appName !== 'ci-openclaw') {
      return null;
    }
    const unchecked = (message: string) => ({
      restart: true,
      why: `its inference env is current, but OpenClaw's model picker could not be checked (${message}); restarting in case it holds a downloaded model`,
    });
    let raw: string | null;
    try {
      raw = await this.dockerRead.readRunningAppFile(appUrn, '/data', '/data/.openclaw/openclaw.json');
    } catch (err) {
      return unchecked(err instanceof Error ? err.message : String(err));
    }
    // Not running, or no config written yet: there is no pick to take back.
    if (raw === null) {
      return null;
    }
    let config: { agents?: { defaults?: { model?: { primary?: unknown } } } } | null;
    try {
      config = JSON.parse(raw);
    } catch {
      // Not the parser's message: V8 quotes the text around the fault, and this file holds OpenClaw's gateway token.
      return unchecked('openclaw.json is not valid JSON');
    }
    const primary = config?.agents?.defaults?.model?.primary;
    if (typeof primary === 'string' && primary.startsWith('ollama/')) {
      return { restart: true, why: `chat default left the Hub model (${primary}); returning it to Hub Auto` };
    }
    return null;
  }

  /** One automatic sweep once the earliest pending cooldown ends; a later request never delays an earlier one. */
  private scheduleRecheck(delayMs: number): void {
    const at = Date.now() + delayMs;
    if (this.recheckTimer && this.recheckAt <= at) {
      return;
    }
    if (this.recheckTimer) {
      clearTimeout(this.recheckTimer);
    }
    this.recheckAt = at;
    this.recheckTimer = setTimeout(() => {
      this.recheckTimer = null;
      if (!this.stopped) {
        this.requestRefresh('restart cooldown ended for an app with a stale inference config', { automatic: true });
      }
    }, delayMs);
    this.recheckTimer.unref?.();
  }

  /** One membership observation. Public so tests can drive the watcher without timers. */
  async observePoolMembership(): Promise<void> {
    const { signature, description } = await this.endpoints.poolMembership('InferenceRefresh');
    if (signature === null) {
      return;
    }
    if (this.observed === null) {
      // The first reading is the baseline. Apps started before it were generated against whatever
      // the Hub saw at their start; the Hub-upgrade sync, not this watcher, owns that case.
      this.observed = { signature, description };
      return;
    }
    if (signature === this.observed.signature) {
      this.candidate = null;
      return;
    }
    if (this.candidate?.signature === signature) {
      this.candidate.seen += 1;
    } else {
      this.candidate = { signature, description, seen: 1 };
    }
    if (this.candidate.seen < MEMBERSHIP_SETTLE_POLLS) {
      return;
    }
    const previous = this.observed;
    this.observed = { signature, description };
    this.candidate = null;
    this.requestRefresh(`pool membership changed: ${previous.description} -> ${description}`, { automatic: true });
  }

  private scheduleMembershipPoll(): void {
    const seconds = this.configuration.getHubPoolPreferences().poolHealthPollSeconds;
    this.watchTimer = setTimeout(() => {
      void (async () => {
        try {
          await this.observePoolMembership();
        } catch (err) {
          this.logger.warn(`[InferenceRefresh] pool membership check failed: ${err instanceof Error ? err.message : String(err)}`);
        }
        if (!this.stopped) {
          this.scheduleMembershipPoll();
        }
      })();
    }, Math.max(5, seconds) * 1000);
    this.watchTimer.unref?.();
  }
}
