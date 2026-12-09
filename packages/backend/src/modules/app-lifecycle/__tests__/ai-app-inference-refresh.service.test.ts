import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mock, type MockProxy } from 'vitest-mock-extended';
import type { AppUrn } from '@ci-hub/common/types';
import { ConfigurationService } from '@/core/config/configuration.service';
import { LoggerService } from '@/core/logger/logger.service';
import type { InferenceEnvStaleness } from '@/modules/apps/inference-env-staleness.service';
import type { DockerReadFacade } from '@/modules/docker/docker-read.facade';

// The lifecycle service drags in the queue, Docker and Portal graphs; this suite only needs the
// one method the refresh calls, so the module is replaced with an empty class and mocked per test.
vi.mock('../app-lifecycle.service', () => ({ AppLifecycleService: class AppLifecycleService {} }));
vi.mock('@/modules/apps/inference-env-staleness.service', () => ({ InferenceEnvStalenessService: class InferenceEnvStalenessService {} }));

import { AppLifecycleService } from '../app-lifecycle.service';
import { InferenceEnvStalenessService } from '@/modules/apps/inference-env-staleness.service';
import { AppCredentialsService } from '@/modules/inference/app-credentials.service';
import { InferenceEndpointService } from '@/modules/inference/inference-endpoint.service';
import { KeptChatModelsService } from '@/modules/inference/kept-chat-models.service';
import { ModelPullerService } from '@/modules/inference/model-puller.service';
import { ModelRegistryService } from '@/modules/inference/model-registry.service';
import { settingsSchema } from '@/app.dto';
import {
  AUTOMATIC_RESTART_COOLDOWN_MS,
  AiAppInferenceRefreshService,
  changedInferenceEnvSettings,
  INFERENCE_ENV_SETTING_KEYS,
  MEMBERSHIP_SETTLE_POLLS,
  REFRESH_DEBOUNCE_MS,
} from '../ai-app-inference-refresh.service';

const HERMES = 'hermes-agent:ci-marketplace' as AppUrn;
const OPENCLAW = 'openclaw:ci-marketplace' as AppUrn;
const CI_OPENCLAW = 'ci-openclaw:ci-marketplace' as AppUrn;
const MEMORY = 'ci-memory:ci-marketplace' as AppUrn;

const staleness = (appUrn: AppUrn, overrides: Partial<InferenceEnvStaleness>): InferenceEnvStaleness => ({
  appUrn,
  aiApp: true,
  stale: false,
  basis: ['app-env'],
  differences: [],
  reasons: [],
  generated: null,
  current: null,
  wouldRemoveEndpoint: false,
  wouldRemoveChatModel: false,
  checkedAt: '2026-09-17T10:00:00.000Z',
  ...overrides,
});

/** OpenClaw's `openclaw.json` with `primary` as the chat default its model picker last chose. */
const openClawConfig = (primary: string) => JSON.stringify({ agents: { defaults: { model: { primary } } } });

describe('AiAppInferenceRefreshService', () => {
  let service: AiAppInferenceRefreshService;
  let lifecycle: MockProxy<AppLifecycleService>;
  let stalenessService: MockProxy<InferenceEnvStalenessService>;
  let credentials: MockProxy<AppCredentialsService>;
  let endpoints: MockProxy<InferenceEndpointService>;
  let configuration: MockProxy<ConfigurationService>;
  let dockerRead: MockProxy<DockerReadFacade>;
  let modelPuller: MockProxy<ModelPullerService>;
  let modelRegistry: MockProxy<ModelRegistryService>;
  let kept: KeptChatModelsService;
  let restarted: AppUrn[];
  let results: Map<AppUrn, InferenceEnvStaleness | Error>;

  beforeEach(() => {
    lifecycle = mock<AppLifecycleService>();
    stalenessService = mock<InferenceEnvStalenessService>();
    credentials = mock<AppCredentialsService>();
    endpoints = mock<InferenceEndpointService>();
    configuration = mock<ConfigurationService>();
    configuration.getHubPoolPreferences.mockReturnValue({ poolHealthPollSeconds: 30 } as never);
    dockerRead = mock<DockerReadFacade>();
    dockerRead.readRunningAppFile.mockResolvedValue(null);
    configuration.getInferencePreferences.mockReturnValue({
      preferredModel: null,
      preferredEmbeddingModel: null,
      preferredVisionModel: null,
    } as never);
    modelPuller = mock<ModelPullerService>();
    modelPuller.isPullPending.mockReturnValue(false);
    modelRegistry = mock<ModelRegistryService>();
    modelRegistry.getCuratedModel.mockImplementation((id) =>
      id === 'gemma4-12b'
        ? ({ id, backendModelId: 'gemma4:12b', runtime: { contextWindow: 131_072 }, metadata: { capabilities: { tools: false } } } as never)
        : undefined,
    );

    kept = new KeptChatModelsService(configuration);

    restarted = [];
    results = new Map();
    // Stands in for restartAiApps' loop over running AI apps: ask, then restart on a yes.
    lifecycle.restartAiApps.mockImplementation(async (options) => {
      for (const appUrn of [HERMES, OPENCLAW, CI_OPENCLAW, MEMORY]) {
        if (!options?.shouldRestart || (await options.shouldRestart(appUrn))) restarted.push(appUrn);
      }
    });
    stalenessService.check.mockImplementation(async (appUrn) => {
      const result = results.get(appUrn) ?? staleness(appUrn, {});
      if (result instanceof Error) throw result;
      return result;
    });

    service = new AiAppInferenceRefreshService(
      mock<LoggerService>(),
      lifecycle,
      stalenessService,
      credentials,
      endpoints,
      configuration,
      dockerRead,
      modelPuller,
      modelRegistry,
      kept,
    );
  });

  afterEach(() => {
    service.onModuleDestroy();
    vi.useRealTimers();
  });

  describe('a sweep', () => {
    it('restarts only the apps whose inference env is stale, leaving Companion Memory running when its env did not change', async () => {
      results.set(HERMES, staleness(HERMES, { stale: true, reasons: ['chat model: gemma3:1b -> qwen3-coder:30b'] }));
      results.set(OPENCLAW, staleness(OPENCLAW, { stale: true, basis: ['app-env', 'bootstrap-handout'] }));

      service.requestRefresh('inference preferences changed');
      const decisions = await service.flush();

      expect(restarted).toEqual([HERMES, OPENCLAW]);
      expect(decisions.find((d) => d.appUrn === MEMORY)).toEqual({ appUrn: MEMORY, restart: false, why: 'its inference config is already current' });
      expect(lifecycle.restartAiApps).toHaveBeenCalledWith(expect.objectContaining({ trigger: 'inference preferences changed' }));
    });

    it('drops the credentials cache the moment a refresh is requested, not when the debounced sweep runs', () => {
      service.requestRefresh('settings changed: inferenceModel');

      expect(credentials.invalidateCache).toHaveBeenCalledTimes(1);
      expect(lifecycle.restartAiApps).not.toHaveBeenCalled();
    });

    it('collapses a burst of writes into one sweep', async () => {
      vi.useFakeTimers();
      results.set(HERMES, staleness(HERMES, { stale: true }));

      service.requestRefresh('cloud provider openai changed');
      service.requestRefresh('cloud provider anthropic changed');
      service.requestRefresh('inference preferences changed');
      await vi.advanceTimersByTimeAsync(REFRESH_DEBOUNCE_MS);

      expect(lifecycle.restartAiApps).toHaveBeenCalledTimes(1);
      expect(restarted).toEqual([HERMES]);
    });

    it('does not restart automatically when regenerating would remove an app endpoint, but does when an operator asked', async () => {
      results.set(HERMES, staleness(HERMES, { stale: true, wouldRemoveEndpoint: true, reasons: ['routing: pool -> direct'] }));

      service.requestRefresh('pool membership changed', { automatic: true });
      await service.flush();
      expect(restarted).toEqual([]);

      service.requestRefresh('inference preferences changed');
      await service.flush();
      expect(restarted).toEqual([HERMES]);
    });

    it('does not restart automatically into a config with no chat model, but does when an operator asked', async () => {
      // A peer that served the only model an agent can use drops for two polls: restarting the agent
      // mid-turn to hand it nothing is worse than leaving it on a model that may be back next poll.
      results.set(OPENCLAW, staleness(OPENCLAW, { stale: true, wouldRemoveChatModel: true, reasons: ['chat model: qwen3-coder:30b -> none'] }));

      service.requestRefresh('pool membership changed', { automatic: true });
      const decisions = await service.flush();
      expect(restarted).toEqual([]);
      expect(decisions.find((d) => d.appUrn === OPENCLAW)?.why).toContain('would remove its chat model');

      service.requestRefresh('inference preferences changed');
      await service.flush();
      expect(restarted).toEqual([OPENCLAW]);
    });

    it('does not restart an app again automatically while a flapping peer keeps moving membership, and catches up when the cooldown ends', async () => {
      vi.useFakeTimers();
      results.set(OPENCLAW, staleness(OPENCLAW, { stale: true, reasons: ['routing: direct -> pool'] }));

      service.requestRefresh('pool membership changed: core-6 connected', { automatic: true });
      await service.flush();
      expect(restarted).toEqual([OPENCLAW]);

      // core-6 drops and returns four minutes later; OpenClaw is mid-turn on a 300 s prefill.
      await vi.advanceTimersByTimeAsync(4 * 60_000);
      service.requestRefresh('pool membership changed: core-6 unreachable', { automatic: true });
      const held = await service.flush();
      expect(restarted).toEqual([OPENCLAW]);
      expect(held.find((d) => d.appUrn === OPENCLAW)?.why).toContain('checking again in 360 s');

      // An operator's change is never held back.
      service.requestRefresh('inference preferences changed');
      await service.flush();
      expect(restarted).toEqual([OPENCLAW, OPENCLAW]);

      // Still stale when the cooldown from that restart ends: the recheck picks it up without another event.
      await vi.advanceTimersByTimeAsync(AUTOMATIC_RESTART_COOLDOWN_MS + REFRESH_DEBOUNCE_MS);
      expect(restarted).toEqual([OPENCLAW, OPENCLAW, OPENCLAW]);
    });

    it('restarts ci-openclaw on an operator save when the picker left a downloaded model selected', async () => {
      dockerRead.readRunningAppFile.mockResolvedValue(openClawConfig('ollama/Qwen3-0.6B-GGUF:latest'));
      results.set(CI_OPENCLAW, staleness(CI_OPENCLAW, { stale: false }));

      service.requestRefresh('inference preferences changed');
      const decisions = await service.flush();
      expect(restarted).toEqual([CI_OPENCLAW]);
      expect(decisions.find((decision) => decision.appUrn === CI_OPENCLAW)?.why).toContain('returning it to Hub Auto');
      expect(dockerRead.readRunningAppFile).toHaveBeenCalledWith(CI_OPENCLAW, '/data', '/data/.openclaw/openclaw.json');

      restarted.length = 0;
      service.requestRefresh('pool membership changed', { automatic: true });
      await service.flush();
      expect(restarted).toEqual([]);
    });

    describe('while the chosen chat model is still downloading', () => {
      // The setup wizard saves Gemma 4 12B as the chat model once its download starts. Until it lands, a
      // regeneration hands Companion Memory the installed Qwen 3.6 35B the person unticked.
      const swap = (overrides: Partial<InferenceEnvStaleness> = {}) =>
        staleness(MEMORY, {
          stale: true,
          differences: ['LLM_DEFAULT_CHAT_MODEL'],
          reasons: ['chat model: gemma3:270m -> qwen3.6:35b'],
          generated: { routedThroughPool: false, chatModel: 'gemma3:270m', error: null },
          current: { routedThroughPool: false, chatModel: 'qwen3.6:35b', error: null },
          ...overrides,
        });

      beforeEach(() => {
        configuration.getInferencePreferences.mockReturnValue({
          preferredModel: 'gemma4-12b',
          preferredEmbeddingModel: 'nomic-embed-text',
          preferredVisionModel: null,
        } as never);
        modelPuller.isPullPending.mockImplementation((id) => id === 'gemma4-12b');
        endpoints.poolInventory.mockResolvedValue({
          backends: [{ node: 'this Hub', local: true, backend: 'ollama', models: ['gemma3:270m', 'qwen3.6:35b'] }],
        });
      });

      it('keeps an app on the chat model it has instead of moving it to a fallback, even on an operator save', async () => {
        results.set(MEMORY, swap());

        service.requestRefresh('inference preferences changed');
        const decisions = await service.flush();

        expect(restarted).toEqual([]);
        expect(decisions.find((d) => d.appUrn === MEMORY)?.why).toContain('the chosen chat model gemma4-12b is still downloading');
      });

      it('still hands a model to an app that has none, and still restarts one whose chat model stays', async () => {
        results.set(
          MEMORY,
          swap({ generated: { routedThroughPool: false, chatModel: null, error: null }, reasons: ['chat model: none -> qwen3.6:35b'] }),
        );
        results.set(HERMES, staleness(HERMES, { stale: true, differences: ['CI_VISION_MODEL'], reasons: ['1 inference setting(s) changed'] }));

        service.requestRefresh('inference preferences changed');
        await service.flush();

        expect(restarted).toEqual([HERMES, MEMORY]);
      });

      it('holds an app the pool proxy routes on this node too, as long as the model it would get is not the chosen one', async () => {
        const routed = { routedThroughPool: true, error: null };
        results.set(MEMORY, swap({ generated: { ...routed, chatModel: 'gemma3:270m' }, current: { ...routed, chatModel: 'qwen3.6:35b' } }));

        service.requestRefresh('inference preferences changed');
        await service.flush();

        expect(restarted).toEqual([]);
      });

      it('moves an app whose model is no longer served', async () => {
        endpoints.poolInventory.mockResolvedValue({ backends: [{ node: 'this Hub', local: true, backend: 'ollama', models: ['qwen3.6:35b'] }] });
        results.set(MEMORY, swap());

        service.requestRefresh('inference preferences changed');
        await service.flush();

        expect(restarted).toEqual([MEMORY]);
      });

      it('moves an app whose route changes, since the route it has may be gone', async () => {
        // The peer that served it left: the pool proxy it points at has nothing to send its model to.
        results.set(
          MEMORY,
          swap({
            generated: { routedThroughPool: true, chatModel: 'gemma3:270m', error: null },
            reasons: ['routing: pool -> direct', 'chat model: gemma3:270m -> qwen3.6:35b'],
          }),
        );

        service.requestRefresh('pool membership changed', { automatic: true });
        await service.flush();

        expect(restarted).toEqual([MEMORY]);
      });

      it('moves an app the chosen model cannot serve, since it would never be moved to it', async () => {
        results.set(CI_OPENCLAW, swap());

        service.requestRefresh('inference preferences changed');
        await service.flush();

        expect(restarted).toEqual([CI_OPENCLAW]);
      });

      it('moves an app to the chosen model when a pool peer already serves it', async () => {
        endpoints.poolInventory.mockResolvedValue({
          backends: [
            { node: 'this Hub', local: true, backend: 'ollama', models: ['gemma3:270m', 'qwen3.6:35b'] },
            { node: 'core-6', local: false, backend: 'ollama', models: ['gemma4:12b'] },
          ],
        });
        const routed = { routedThroughPool: true, error: null };
        results.set(
          MEMORY,
          swap({
            generated: { ...routed, chatModel: 'gemma3:270m' },
            current: { ...routed, chatModel: 'gemma4:12b' },
            reasons: ['chat model: gemma3:270m -> gemma4:12b'],
          }),
        );

        service.requestRefresh('inference preferences changed');
        await service.flush();

        expect(restarted).toEqual([MEMORY]);
      });

      it('keeps an app on its model when the handout names the chosen one before this node has it', async () => {
        // With no ranked Ollama model on disk, the resolver emits the chosen tag early: "apps will 404 until it is pulled".
        results.set(MEMORY, swap({ current: { routedThroughPool: false, chatModel: 'gemma4:12b', error: null } }));

        service.requestRefresh('inference preferences changed');
        await service.flush();

        expect(restarted).toEqual([]);
      });

      it('reads what the pool serves once per sweep, however many apps it asks about', async () => {
        results.set(MEMORY, swap());
        results.set(HERMES, swap({ current: { routedThroughPool: false, chatModel: 'gemma4:12b', error: null } }));

        service.requestRefresh('inference preferences changed');
        await service.flush();

        expect(restarted).toEqual([HERMES]);
        expect(endpoints.poolInventory).toHaveBeenCalledTimes(1);
      });

      it('moves the app once the chosen model lands, without waiting out an automatic restart cooldown', async () => {
        vi.useFakeTimers();
        service.onModuleInit();
        const ended = modelPuller.onPullEnded.mock.calls[0]?.[0];
        expect(ended).toBeTypeOf('function');

        // An automatic sweep restarted Companion Memory a minute ago, for something else.
        results.set(MEMORY, staleness(MEMORY, { stale: true, reasons: ['routing: pool -> direct'] }));
        service.requestRefresh('pool membership changed', { automatic: true });
        await service.flush();
        expect(restarted).toEqual([MEMORY]);
        await vi.advanceTimersByTimeAsync(60_000);

        // Still on its own model, and the chosen one has landed.
        modelPuller.isPullPending.mockReturnValue(false);
        results.set(
          MEMORY,
          swap({ reasons: ['chat model: gemma3:270m -> gemma4:12b'], current: { routedThroughPool: false, chatModel: 'gemma4:12b', error: null } }),
        );
        ended?.('gemma4-12b', 'landed');
        await vi.advanceTimersByTimeAsync(REFRESH_DEBOUNCE_MS);

        expect(restarted).toEqual([MEMORY, MEMORY]);
        expect(lifecycle.restartAiApps).toHaveBeenLastCalledWith(
          expect.objectContaining({ trigger: 'chosen chat model gemma4-12b finished downloading' }),
        );
      });

      it('does not take back an OpenClaw pick when a chosen model lands', async () => {
        service.onModuleInit();
        const ended = modelPuller.onPullEnded.mock.calls[0]?.[0];
        modelPuller.isPullPending.mockReturnValue(false);
        dockerRead.readRunningAppFile.mockResolvedValue(openClawConfig('ollama/qwen3.6:35b'));
        results.set(CI_OPENCLAW, staleness(CI_OPENCLAW, { stale: false }));

        ended?.('gemma4-12b', 'landed');
        await service.flush();

        expect(restarted).toEqual([]);
      });

      it('sweeps for a chosen embedding or vision model too, and not for a model nobody chose', async () => {
        service.onModuleInit();
        const ended = modelPuller.onPullEnded.mock.calls[0]?.[0];

        ended?.('qwen3-1-7b', 'landed');
        expect(credentials.invalidateCache).not.toHaveBeenCalled();

        ended?.('nomic-embed-text', 'landed');
        await service.flush();
        expect(lifecycle.restartAiApps).toHaveBeenCalledWith(
          expect.objectContaining({ trigger: 'chosen embedding model nomic-embed-text finished downloading' }),
        );
      });

      it('stops listening when the module goes down', () => {
        const stop = vi.fn();
        modelPuller.onPullEnded.mockReturnValue(stop);
        service.onModuleInit();
        service.onModuleDestroy();
        expect(stop).toHaveBeenCalledTimes(1);
      });

      describe('when the chosen chat model does not download', () => {
        // The save that held Companion Memory also changed the embedding model. Once a keep is recorded,
        // the resolver hands Memory the model it has, so only the embedding is left to differ.
        const heldAndEmbedding = () =>
          swap({
            differences: ['LLM_DEFAULT_CHAT_MODEL', 'LLM_DEFAULT_EMBEDDING_MODEL'],
            reasons: ['chat model: gemma3:270m -> qwen3.6:35b'],
          });
        const keptAndEmbedding = () =>
          staleness(MEMORY, {
            stale: true,
            differences: ['LLM_DEFAULT_EMBEDDING_MODEL'],
            reasons: ['1 inference setting(s) changed'],
            generated: { routedThroughPool: false, chatModel: 'gemma3:270m', error: null },
            current: { routedThroughPool: false, chatModel: 'gemma3:270m', error: null },
          });

        let ended: ((catalogId: string, outcome: 'landed' | 'failed' | 'stopped') => void) | undefined;
        beforeEach(() => {
          service.onModuleInit();
          ended = modelPuller.onPullEnded.mock.calls[0]?.[0];
          stalenessService.check.mockImplementation(async (appUrn) => {
            if (appUrn === MEMORY) return kept.keptFor('ci-memory') ? keptAndEmbedding() : heldAndEmbedding();
            return results.get(appUrn) ?? staleness(appUrn, {});
          });
        });

        it('restarts a held app with the rest of the save and keeps its chat model', async () => {
          modelPuller.isPullPending.mockReturnValue(false);
          ended?.('gemma4-12b', 'failed');
          const decisions = await service.flush();

          expect(kept.keptFor('ci-memory')).toEqual({ engineId: 'gemma3:270m', choice: 'gemma4-12b' });
          expect(restarted).toEqual([MEMORY]);
          expect(decisions.find((d) => d.appUrn === MEMORY)?.why).toBe(
            '1 inference setting(s) changed; keeping chat model gemma3:270m, since gemma4-12b did not download',
          );
          expect(lifecycle.restartAiApps).toHaveBeenCalledWith(expect.objectContaining({ trigger: 'chosen chat model gemma4-12b did not download' }));
        });

        it('restarts the app it held inside the automatic cooldown, while another stale app waits it out', async () => {
          results.set(OPENCLAW, staleness(OPENCLAW, { stale: true, reasons: ['routing: direct -> pool'] }));
          modelPuller.isPullPending.mockReturnValue(false);
          service.requestRefresh('pool membership changed', { automatic: true });
          await service.flush();
          expect(restarted).toEqual([OPENCLAW, MEMORY]);

          ended?.('gemma4-12b', 'failed');
          const decisions = await service.flush();

          expect(restarted).toEqual([OPENCLAW, MEMORY, MEMORY]);
          expect(decisions.find((d) => d.appUrn === OPENCLAW)?.why).toContain('checking again in');
        });

        it('keeps a model for the failed choice that is still saved when two failures share a sweep', async () => {
          modelPuller.isPullPending.mockReturnValue(false);
          configuration.getInferencePreferences.mockReturnValue({ preferredModel: 'qwen3-1-7b' } as never);
          ended?.('qwen3-1-7b', 'failed');
          configuration.getInferencePreferences.mockReturnValue({ preferredModel: 'gemma4-12b' } as never);
          ended?.('gemma4-12b', 'failed');
          await service.flush();

          expect(kept.keptFor('ci-memory')).toEqual({ engineId: 'gemma3:270m', choice: 'gemma4-12b' });
        });

        it('leaves an app running when its chat model was all that changed', async () => {
          stalenessService.check.mockImplementation(async (appUrn) =>
            appUrn === MEMORY && !kept.keptFor('ci-memory') ? swap() : staleness(appUrn, {}),
          );
          modelPuller.isPullPending.mockReturnValue(false);
          ended?.('gemma4-12b', 'failed');
          const decisions = await service.flush();

          expect(restarted).toEqual([]);
          expect(decisions.find((d) => d.appUrn === MEMORY)?.why).toBe(
            'the chosen chat model gemma4-12b did not download; it keeps chat model gemma3:270m and nothing else changed',
          );
        });

        it('keeps the model through later automatic sweeps, and through a save that drops the failed choice', async () => {
          modelPuller.isPullPending.mockReturnValue(false);
          ended?.('gemma4-12b', 'failed');
          await service.flush();

          // The setup wizard saves no chat model once the download has failed.
          configuration.getInferencePreferences.mockReturnValue({ preferredModel: null, preferredEmbeddingModel: 'nomic-embed-text' } as never);
          expect(kept.keptFor('ci-memory')?.engineId).toBe('gemma3:270m');

          ended?.('nomic-embed-text', 'landed');
          await service.flush();
          expect(kept.keptFor('ci-memory')?.engineId).toBe('gemma3:270m');
        });

        it('lets go once the person picks another chat model, or the chosen one lands after all', async () => {
          modelPuller.isPullPending.mockReturnValue(false);
          ended?.('gemma4-12b', 'failed');
          await service.flush();
          expect(kept.keptFor('ci-memory')).not.toBeNull();

          ended?.('gemma4-12b', 'landed');
          expect(kept.keptFor('ci-memory')).toBeNull();

          ended?.('gemma4-12b', 'failed');
          await service.flush();
          configuration.getInferencePreferences.mockReturnValue({ preferredModel: 'qwen3-1-7b' } as never);
          expect(kept.keptFor('ci-memory')).toBeNull();
        });

        it('neither keeps a model nor restarts anything when someone stopped the download of the chosen one', async () => {
          modelPuller.isPullPending.mockReturnValue(false);
          ended?.('gemma4-12b', 'stopped');
          await service.flush();

          expect(kept.keptFor('ci-memory')).toBeNull();
          expect(restarted).toEqual([]);
          expect(lifecycle.restartAiApps).not.toHaveBeenCalled();
        });

        it('keeps nothing for a model nobody chose, or while the chosen one downloads again', async () => {
          ended?.('qwen3-1-7b', 'failed');
          expect(credentials.invalidateCache).not.toHaveBeenCalled();

          // A retry already queued: the sweep holds the app again instead.
          ended?.('gemma4-12b', 'failed');
          const decisions = await service.flush();
          expect(kept.keptFor('ci-memory')).toBeNull();
          expect(restarted).toEqual([]);
          expect(decisions.find((d) => d.appUrn === MEMORY)?.why).toContain('is still downloading');
        });
      });
    });

    describe('when OpenClaw keeps /data in a named volume (an app-data folder that cannot hold POSIX permissions)', () => {
      let appDataDir: string;
      const hostConfig = () => path.join(appDataDir, 'ci-marketplace', 'ci-openclaw', 'data', '.openclaw', 'openclaw.json');

      beforeEach(async () => {
        appDataDir = await mkdtemp(path.join(tmpdir(), 'openclaw-picker-'));
        configuration.getConfig.mockReturnValue({ directories: { appDataDir } } as never);
        results.set(CI_OPENCLAW, staleness(CI_OPENCLAW, { stale: false }));
      });

      afterEach(async () => {
        await rm(appDataDir, { recursive: true, force: true });
      });

      it('finds the downloaded-model pick in the container although the app-data folder has no openclaw.json', async () => {
        dockerRead.readRunningAppFile.mockResolvedValue(openClawConfig('ollama/gemma3:1b'));

        service.requestRefresh('inference preferences changed');
        const decisions = await service.flush();

        expect(restarted).toEqual([CI_OPENCLAW]);
        expect(decisions.find((decision) => decision.appUrn === CI_OPENCLAW)?.why).toBe(
          'chat default left the Hub model (ollama/gemma3:1b); returning it to Hub Auto',
        );
      });

      it('ignores an old openclaw.json an earlier install left in the app-data folder', async () => {
        await mkdir(path.dirname(hostConfig()), { recursive: true });
        await writeFile(hostConfig(), openClawConfig('ollama/gemma3:1b'));

        // In the config OpenClaw reads, it is back on the Hub's model.
        dockerRead.readRunningAppFile.mockResolvedValue(openClawConfig('ci-hub/auto'));
        service.requestRefresh('inference preferences changed');
        await service.flush();
        expect(restarted).toEqual([]);

        // OpenClaw is not running.
        dockerRead.readRunningAppFile.mockResolvedValue(null);
        service.requestRefresh('inference preferences changed');
        const decisions = await service.flush();
        expect(restarted).toEqual([]);
        expect(decisions.find((decision) => decision.appUrn === CI_OPENCLAW)?.why).toBe('its inference config is already current');
      });

      it('restarts OpenClaw on an operator save when Docker cannot read the file, and says the picker could not be checked', async () => {
        // The operator saved and expects OpenClaw back on Hub Auto, as with a failed staleness check.
        dockerRead.readRunningAppFile.mockRejectedValue(new Error('(HTTP code 500) server error - mount failed'));

        service.requestRefresh('inference preferences changed');
        const decisions = await service.flush();

        expect(restarted).toEqual([CI_OPENCLAW]);
        expect(decisions.find((decision) => decision.appUrn === CI_OPENCLAW)?.why).toBe(
          "its inference env is current, but OpenClaw's model picker could not be checked ((HTTP code 500) server error - mount failed); " +
            'restarting in case it holds a downloaded model',
        );

        // An automatic sweep never reads the picker, so a failing read can't restart OpenClaw on its own.
        restarted.length = 0;
        dockerRead.readRunningAppFile.mockClear();
        service.requestRefresh('pool membership changed', { automatic: true });
        await service.flush();
        expect(restarted).toEqual([]);
        expect(dockerRead.readRunningAppFile).not.toHaveBeenCalled();
      });

      it('keeps the text of an openclaw.json that is not valid JSON out of the log line', async () => {
        // openclaw.json holds the gateway token, and V8's parse error quotes the text around the fault.
        dockerRead.readRunningAppFile.mockResolvedValue('{"gateway":{"auth":{"token":tok_0123456789abcdef}}}');

        service.requestRefresh('inference preferences changed');
        const decisions = await service.flush();

        const why = decisions.find((decision) => decision.appUrn === CI_OPENCLAW)?.why;
        expect(why).toContain("OpenClaw's model picker could not be checked (openclaw.json is not valid JSON)");
        expect(why).not.toContain('tok_');
        expect(restarted).toEqual([CI_OPENCLAW]);
      });
    });

    it('restarts on a failed staleness check only when an operator changed a setting', async () => {
      results.set(HERMES, new Error('app.env unreadable'));

      service.requestRefresh('pool membership changed', { automatic: true });
      await service.flush();
      expect(restarted).toEqual([]);

      service.requestRefresh('settings changed: inferenceModel');
      await service.flush();
      expect(restarted).toEqual([HERMES]);
    });
  });

  describe('pool membership watcher', () => {
    const membership = (signature: string | null, description = signature ?? 'unreadable') => ({ signature, description });

    it('takes the first reading as a baseline and restarts nothing for it', async () => {
      endpoints.poolMembership.mockResolvedValue(membership('direct'));

      await service.observePoolMembership();
      await service.observePoolMembership();

      expect(credentials.invalidateCache).not.toHaveBeenCalled();
    });

    it('requests an automatic refresh once a new membership has held for the settle window', async () => {
      const requested = vi.spyOn(service, 'requestRefresh');
      endpoints.poolMembership.mockResolvedValueOnce(membership('direct', 'no connected pool peers'));
      await service.observePoolMembership();

      endpoints.poolMembership.mockResolvedValue(membership('pool;outbound=true;peers=id-core-6', 'routing through the pool with core-6'));
      for (let poll = 1; poll < MEMBERSHIP_SETTLE_POLLS; poll++) {
        await service.observePoolMembership();
        expect(requested).not.toHaveBeenCalled();
      }
      await service.observePoolMembership();

      expect(requested).toHaveBeenCalledTimes(1);
      expect(requested).toHaveBeenCalledWith('pool membership changed: no connected pool peers -> routing through the pool with core-6', {
        automatic: true,
      });

      // Holding steady afterwards is not another change.
      await service.observePoolMembership();
      expect(requested).toHaveBeenCalledTimes(1);
    });

    it('ignores a one-poll flicker and an unreadable peer table', async () => {
      const requested = vi.spyOn(service, 'requestRefresh');
      endpoints.poolMembership.mockResolvedValueOnce(membership('pool;outbound=true;peers=id-core-6'));
      await service.observePoolMembership();

      endpoints.poolMembership.mockResolvedValueOnce(membership('direct'));
      await service.observePoolMembership();
      endpoints.poolMembership.mockResolvedValueOnce(membership(null));
      await service.observePoolMembership();
      endpoints.poolMembership.mockResolvedValueOnce(membership('pool;outbound=true;peers=id-core-6'));
      await service.observePoolMembership();
      endpoints.poolMembership.mockResolvedValueOnce(membership('direct'));
      await service.observePoolMembership();

      expect(requested).not.toHaveBeenCalled();
    });
  });

  describe('changedInferenceEnvSettings', () => {
    it('names the inference and pool-routing keys a settings write changes, and nothing else', () => {
      expect(changedInferenceEnvSettings({}, { inferenceModel: 'qwen3-coder-30b', themeColor: 'blue', hubPoolEnabled: false })).toEqual([
        'inferenceModel',
        'hubPoolEnabled',
      ]);
      expect(changedInferenceEnvSettings({}, { themeColor: 'blue', hubPoolLocalAffinity: 1 })).toEqual([]);
      // The context cap changes CI_LLM_NUM_CTX in every AI app's env, so a PATCH of it sweeps them too.
      expect(changedInferenceEnvSettings({ inferenceMaxNumCtx: 65_536 }, { inferenceMaxNumCtx: 16_384 })).toEqual(['inferenceMaxNumCtx']);
    });

    it('names an oMLX URL change, which reaches an AI app as its engine address', () => {
      expect(changedInferenceEnvSettings({}, { inferenceOmlxUrl: 'http://mac-studio.lan:8000' })).toEqual(['inferenceOmlxUrl']);
      expect(
        changedInferenceEnvSettings({ inferenceOmlxUrl: 'http://mac-studio.lan:8000' }, { inferenceOmlxUrl: 'http://mac-mini.lan:8000' }),
      ).toEqual(['inferenceOmlxUrl']);
    });

    it('lists only settings keys the Hub still has, so a retired engine cannot hold a place a live one needs', () => {
      // dspark and mtplx were retired (2026-09-28): their URL keys sat here while oMLX's was missing.
      const known = new Set(Object.keys(settingsSchema.shape));
      expect(INFERENCE_ENV_SETTING_KEYS.filter((key) => !known.has(key))).toEqual([]);
    });

    it('ignores inference keys a write carries with the values they already had', () => {
      // The General settings form submits everything it was loaded with, inference keys included.
      const stored = {
        inferenceModel: 'qwen3-coder-30b',
        inferenceCloudProviders: [{ provider: 'openai', apiKey: 'sk-x', enabled: true }],
        hubPoolEnabled: true,
      };

      expect(changedInferenceEnvSettings(stored, { ...structuredClone(stored), timeZone: 'Europe/Berlin' })).toEqual([]);
      expect(changedInferenceEnvSettings({}, { inferenceVllmUrl: null })).toEqual([]);
      expect(changedInferenceEnvSettings(stored, { ...stored, inferenceCloudProviders: [] })).toEqual(['inferenceCloudProviders']);
    });
  });
});
