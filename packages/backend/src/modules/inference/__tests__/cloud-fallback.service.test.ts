import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mock } from 'vitest-mock-extended';
import { PassThrough } from 'node:stream';
import { BadRequestException, InternalServerErrorException } from '@nestjs/common';
import axios from 'axios';
import type { CloudProviderConfig } from '@ci-hub/common/types';
import { CloudFallbackService, isCloudFallbackAllowed } from '../cloud-fallback.service';
import { buildCloudProviderEnv } from '../cloud-provider-env';
import { MASKED_API_KEY } from '../inference.dto';
import { LoggerService } from '@/core/logger/logger.service';
import { ConfigurationService } from '@/core/config/configuration.service';
import { COMPLETION_TIMEOUT_MS, CONNECT_TIMEOUT_MS, firstByteBudgetMs } from '@/modules/hub-pool/hub-pool-budget';

// Only `post` is faked; `isAxiosError` stays real.
vi.mock('axios', async (importOriginal) => {
  const actual = await importOriginal<typeof import('axios')>();
  return { default: { ...actual.default, post: vi.fn() } };
});

describe('CloudFallbackService.setProvider', () => {
  let service: CloudFallbackService;
  let configuration: ReturnType<typeof mock<ConfigurationService>>;

  beforeEach(() => {
    configuration = mock<ConfigurationService>();
    configuration.getInferenceCloudProviders.mockReturnValue([]);
    configuration.setInferenceCloudProviders.mockResolvedValue([]);
    service = new CloudFallbackService(mock<LoggerService>(), configuration);
    service.onModuleInit();
  });

  it('backfills the canonical base URL when none is provided (onboarding path)', () => {
    // Onboarding POSTs only provider/apiKey/enabled (+ a defaulted model) — no baseUrl.
    service.setProvider({ provider: 'openai', apiKey: 'sk-test', enabled: true, defaultModel: 'gpt-4o' });

    const provider = service.getProvider('openai');
    expect(provider?.baseUrl).toBe('https://api.openai.com/v1');
    expect(provider?.defaultModel).toBe('gpt-4o');
  });

  it('respects an explicitly provided base URL', () => {
    service.setProvider({
      provider: 'anthropic',
      apiKey: 'sk-ant',
      enabled: true,
      defaultModel: 'claude-opus-4',
      baseUrl: 'https://proxy.internal/v1',
    });

    expect(service.getProvider('anthropic')?.baseUrl).toBe('https://proxy.internal/v1');
  });

  it('backfills a default model when one is missing', () => {
    service.setProvider({ provider: 'google', apiKey: 'key', enabled: true, defaultModel: '' });

    const provider = service.getProvider('google');
    expect(provider?.defaultModel).toBe('gemini-2.5-pro');
    expect(provider?.baseUrl).toBe('https://generativelanguage.googleapis.com/v1beta/openai');
  });

  it('keeps the stored API key when a later save omits it (masked Settings field)', () => {
    service.setProvider({ provider: 'openai', apiKey: 'sk-live', enabled: true, defaultModel: 'gpt-4o' });
    service.setProvider({ provider: 'openai', enabled: false, defaultModel: 'gpt-4o' });

    expect(service.getProvider('openai')?.apiKey).toBe('sk-live');
    expect(service.getProvider('openai')?.enabled).toBe(false);
  });

  // An API client that saves back what Settings > AI shows must not store the dots as the key.
  it('keeps the stored API key when a later save sends the mask back', () => {
    service.setProvider({ provider: 'openai', apiKey: 'sk-live', enabled: true, defaultModel: 'gpt-4o' });
    service.setProvider({ provider: 'openai', apiKey: MASKED_API_KEY, enabled: true, defaultModel: 'gpt-4o' });

    expect(service.getProvider('openai')?.apiKey).toBe('sk-live');
  });

  // A stored key belongs to the server it was saved for, as the vLLM key does.
  describe('a save that changes the base URL', () => {
    const OTHER_SERVER = 'https://proxy.example.test/v1';

    it.each([
      ['leaves the key out', undefined],
      ['sends an empty key', ''],
      ['sends a blank key', '   '],
      ['sends the mask back', MASKED_API_KEY],
    ])('drops the stored key when it moves to another server and %s', async (_label, apiKey) => {
      await service.setProvider({ provider: 'openai', apiKey: 'sk-live', enabled: true, defaultModel: 'gpt-4o' });

      await service.setProvider({ provider: 'openai', apiKey, enabled: true, baseUrl: OTHER_SERVER, defaultModel: 'gpt-4o' });

      const provider = service.getProvider('openai');
      expect(provider?.baseUrl).toBe(OTHER_SERVER);
      expect(provider?.apiKey).toBeUndefined();
      // Not configured, so no fallback and no app env. settings.json no longer holds the key either.
      expect(service.hasCloudFallback()).toBe(false);
      expect(buildCloudProviderEnv(service.getEnabledProviders())).toEqual({});
      const saved = configuration.setInferenceCloudProviders.mock.lastCall?.[0];
      expect(saved?.map((p) => [p.provider, p.apiKey])).toEqual([['openai', undefined]]);
    });

    it('stores the key a save sends with the new URL', async () => {
      await service.setProvider({ provider: 'openai', apiKey: 'sk-live', enabled: true, defaultModel: 'gpt-4o' });

      await service.setProvider({ provider: 'openai', apiKey: 'sk-proxy', enabled: true, baseUrl: OTHER_SERVER, defaultModel: 'gpt-4o' });

      expect(service.getProvider('openai')).toMatchObject({ baseUrl: OTHER_SERVER, apiKey: 'sk-proxy' });
    });

    it.each(['https://proxy.example.test/v1/', 'https://PROXY.example.test:443/v1', 'https://proxy.example.test'])(
      'keeps the stored key when the save names the same server as %s',
      async (sameServer) => {
        await service.setProvider({ provider: 'openai', apiKey: 'sk-proxy', enabled: true, baseUrl: OTHER_SERVER, defaultModel: 'gpt-4o' });

        await service.setProvider({ provider: 'openai', enabled: false, baseUrl: sameServer, defaultModel: 'gpt-4o' });

        expect(service.getProvider('openai')).toMatchObject({ baseUrl: sameServer, apiKey: 'sk-proxy', enabled: false });
      },
    );

    it('keeps the stored key on a custom server when the save leaves the URL out', async () => {
      await service.setProvider({ provider: 'openai', apiKey: 'sk-proxy', enabled: true, baseUrl: OTHER_SERVER, defaultModel: 'gpt-4o' });

      await service.setProvider({ provider: 'openai', apiKey: MASKED_API_KEY, enabled: false, defaultModel: 'gpt-4o' });

      expect(service.getProvider('openai')).toMatchObject({ baseUrl: OTHER_SERVER, apiKey: 'sk-proxy', enabled: false });
    });

    it('reads a blank base URL as leaving the URL out', async () => {
      await service.setProvider({ provider: 'openai', apiKey: 'sk-proxy', enabled: true, baseUrl: OTHER_SERVER, defaultModel: 'gpt-4o' });

      await service.setProvider({ provider: 'openai', apiKey: '', enabled: false, baseUrl: '   ', defaultModel: 'gpt-4o' });

      expect(service.getProvider('openai')).toMatchObject({ baseUrl: OTHER_SERVER, apiKey: 'sk-proxy', enabled: false });
    });

    it('logs the dropped key, since the save itself still succeeds', async () => {
      const logger = mock<LoggerService>();
      const logged = new CloudFallbackService(logger, configuration);
      await logged.setProvider({ provider: 'openai', apiKey: 'sk-live', enabled: true, defaultModel: 'gpt-4o' });
      expect(logger.warn).not.toHaveBeenCalled();

      await logged.setProvider({ provider: 'openai', enabled: true, baseUrl: OTHER_SERVER, defaultModel: 'gpt-4o' });

      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('Dropped the stored openai key'));
    });

    it('logs the base URL a save names, without the user name, password or query in it', async () => {
      const logger = mock<LoggerService>();
      const logged = new CloudFallbackService(logger, configuration);

      await logged.setProvider({
        provider: 'openai',
        apiKey: 'sk-proxy',
        enabled: true,
        baseUrl: 'https://proxyuser:pw-in-url@proxy.example.test/v1?token=tok-in-query',
        defaultModel: 'gpt-4o',
      });

      const lines = logger.info.mock.calls.map(([line]) => String(line)).join('\n');
      // The path stays, so a missing or extra `/v1` shows in the log.
      expect(lines).toContain('baseUrl: https://proxy.example.test/v1)');
      expect(lines).not.toMatch(/proxyuser|pw-in-url|tok-in-query/);
    });

    // settings.json can hold a provider without a base URL. Its server is then the provider's default,
    // which is also where Anthropic's own request path posts.
    it.each([
      ['openai', 'https://api.openai.com/v1'],
      ['anthropic', 'https://api.anthropic.com/v1'],
      ['google', 'https://generativelanguage.googleapis.com/v1beta/openai'],
      ['github-copilot', 'https://api.githubcopilot.com'],
    ] as const)('treats the %s default URL, sent explicitly, as the server the key was saved for', async (provider, defaultUrl) => {
      configuration.getInferenceCloudProviders.mockReturnValue([{ provider, apiKey: 'sk-saved', enabled: true, defaultModel: 'm' }]);
      const booted = new CloudFallbackService(mock<LoggerService>(), configuration);
      booted.onModuleInit();

      await booted.setProvider({ provider, apiKey: '', enabled: true, baseUrl: defaultUrl, defaultModel: 'm' });
      expect(booted.getProvider(provider)?.apiKey).toBe('sk-saved');

      await booted.setProvider({ provider, apiKey: '', enabled: true, baseUrl: OTHER_SERVER, defaultModel: 'm' });
      expect(booted.getProvider(provider)?.apiKey).toBeUndefined();
    });
  });

  // Neither the POST nor the MCP tool checks the body at runtime.
  describe('a save the settings file could not hold', () => {
    it.each([
      ['baseUrl', 42],
      ['baseUrl', { host: 'proxy.example.test' }],
      ['apiKey', 42],
      ['defaultModel', 42],
      ['enabled', 'yes'],
      ['provider', 'mistral'],
      ['provider', 'constructor'],
    ])('refuses a save whose %s is the wrong type or value (%j) and keeps what was stored', async (field, value) => {
      await service.setProvider({ provider: 'openai', apiKey: 'sk-live', enabled: true, defaultModel: 'gpt-4o' });
      configuration.setInferenceCloudProviders.mockClear();

      const save = { provider: 'openai', enabled: true, defaultModel: 'gpt-4o', [field]: value } as unknown as CloudProviderConfig;
      await expect(service.setProvider(save)).rejects.toThrow(BadRequestException);

      expect(service.getProvider('openai')).toMatchObject({ apiKey: 'sk-live', baseUrl: 'https://api.openai.com/v1' });
      expect(configuration.setInferenceCloudProviders).not.toHaveBeenCalled();
    });

    // settings.json requires `enabled` on every entry (see `parsePersistedSettings`). The POST and the MCP
    // tool both copy the field across, so a body without it arrives as `enabled: undefined`.
    it('keeps the stored enabled flag when a save leaves it out', async () => {
      await service.setProvider({ provider: 'openai', apiKey: 'sk-live', enabled: true, defaultModel: 'gpt-4o' });

      const save = { provider: 'openai', apiKey: 'sk-new', enabled: undefined, defaultModel: 'gpt-4o' } as unknown as CloudProviderConfig;
      await service.setProvider(save);

      expect(service.getProvider('openai')).toMatchObject({ apiKey: 'sk-new', enabled: true });
      expect(configuration.setInferenceCloudProviders.mock.lastCall?.[0]).toEqual([expect.objectContaining({ provider: 'openai', enabled: true })]);
    });

    it('saves a new provider whose save leaves enabled out as off', async () => {
      const save = { provider: 'google', apiKey: 'g-key', enabled: undefined, defaultModel: 'gemini-2.5-pro' } as unknown as CloudProviderConfig;
      await service.setProvider(save);

      expect(configuration.setInferenceCloudProviders.mock.lastCall?.[0]).toEqual([expect.objectContaining({ provider: 'google', enabled: false })]);
    });
  });

  it('answers only once the provider is in settings.json', async () => {
    // Settings > AI sends the preferences as soon as this answers, and both rewrite settings.json.
    let finishWrite = () => {};
    configuration.setInferenceCloudProviders.mockReturnValue(
      new Promise<CloudProviderConfig[]>((resolve) => {
        finishWrite = () => resolve([]);
      }),
    );
    let answered = false;

    const saving = (async () => {
      await service.setProvider({ provider: 'openai', enabled: true, defaultModel: 'gpt-4o' });
      answered = true;
    })();
    await new Promise((resolve) => setImmediate(resolve));
    expect(answered).toBe(false);

    finishWrite();
    await saving;
    expect(answered).toBe(true);
  });

  it('fails when the provider could not be saved, instead of answering as if it had been', async () => {
    configuration.setInferenceCloudProviders.mockRejectedValue(new InternalServerErrorException('Failed to set user settings'));

    await expect(service.setProvider({ provider: 'openai', apiKey: 'sk-live', enabled: true, defaultModel: 'gpt-4o' })).rejects.toThrow(
      'Failed to set user settings',
    );
    // Not handed to apps either, after a request that reported it was not saved.
    expect(service.getProvider('openai')).toBeUndefined();
  });

  it('keeps the provider it had when a change to it could not be saved', async () => {
    await service.setProvider({ provider: 'openai', apiKey: 'sk-live', enabled: true, defaultModel: 'gpt-4o' });
    configuration.setInferenceCloudProviders.mockRejectedValue(new InternalServerErrorException('Failed to set user settings'));

    await expect(service.setProvider({ provider: 'openai', apiKey: 'sk-other', enabled: false, defaultModel: 'gpt-4o' })).rejects.toThrow(
      'Failed to set user settings',
    );

    expect(service.getProvider('openai')).toMatchObject({ apiKey: 'sk-live', enabled: true });
  });

  it('reloads persisted providers on boot', () => {
    configuration.getInferenceCloudProviders.mockReturnValue([
      { provider: 'anthropic', apiKey: 'sk-ant', enabled: true, defaultModel: 'claude-opus-4', baseUrl: 'https://api.anthropic.com/v1' },
    ]);
    const booted = new CloudFallbackService(mock<LoggerService>(), configuration);
    booted.onModuleInit();

    expect(booted.getEnabledProviders()).toHaveLength(1);
    expect(booted.getProvider('anthropic')?.apiKey).toBe('sk-ant');
  });

  it('emits additive env for every enabled provider', () => {
    service.setProvider({ provider: 'openai', apiKey: 'sk-oai', enabled: true, defaultModel: 'gpt-4o' });
    service.setProvider({ provider: 'anthropic', apiKey: 'sk-ant', enabled: true, defaultModel: 'claude-opus-4' });
    service.setProvider({ provider: 'google', apiKey: 'g-key', enabled: false, defaultModel: 'gemini-2.5-pro' });

    expect(buildCloudProviderEnv(service.getEnabledProviders())).toEqual({
      CI_CLOUD_OPENAI_API_KEY: 'sk-oai',
      CI_CLOUD_OPENAI_BASE_URL: 'https://api.openai.com/v1',
      CI_CLOUD_OPENAI_MODEL: 'gpt-4o',
      CI_CLOUD_ANTHROPIC_API_KEY: 'sk-ant',
      CI_CLOUD_ANTHROPIC_BASE_URL: 'https://api.anthropic.com/v1',
      CI_CLOUD_ANTHROPIC_MODEL: 'claude-opus-4',
      ANTHROPIC_API_KEY: 'sk-ant',
    });
  });
});

// A blank `apiKey` keeps the stored key (the masked Settings field relies on that), and nothing else
// could take one away: a cleared field saved as "AI settings saved" while the Hub kept sending
// unknown models and AI apps to that provider with the old key.
describe('CloudFallbackService.removeProvider', () => {
  let service: CloudFallbackService;
  let configuration: ReturnType<typeof mock<ConfigurationService>>;

  beforeEach(() => {
    configuration = mock<ConfigurationService>();
    configuration.getInferenceCloudProviders.mockReturnValue([]);
    configuration.setInferenceCloudProviders.mockResolvedValue([]);
    service = new CloudFallbackService(mock<LoggerService>(), configuration);
    service.onModuleInit();
  });

  it('deletes the key: no app gets it, no unknown model goes to the provider, and settings no longer hold it', async () => {
    service.setProvider({ provider: 'openai', apiKey: 'sk-live', enabled: true, defaultModel: 'gpt-4o' });

    await expect(service.removeProvider('openai')).resolves.toBe(true);

    expect(service.getProvider('openai')).toBeUndefined();
    expect(service.hasCloudFallback()).toBe(false);
    expect(buildCloudProviderEnv(service.getEnabledProviders())).toEqual({});
    expect(service.resolveProvider('no-such-model')).toBeUndefined();
    expect(configuration.setInferenceCloudProviders).toHaveBeenLastCalledWith([]);
  });

  it('keeps the other providers', async () => {
    service.setProvider({ provider: 'openai', apiKey: 'sk-live', enabled: true, defaultModel: 'gpt-4o' });
    service.setProvider({ provider: 'anthropic', apiKey: 'sk-ant', enabled: true, defaultModel: 'claude-opus-4' });

    await service.removeProvider('openai');

    expect(service.listProviders().map((provider) => provider.provider)).toEqual(['anthropic']);
    expect(configuration.setInferenceCloudProviders).toHaveBeenLastCalledWith([expect.objectContaining({ provider: 'anthropic', apiKey: 'sk-ant' })]);
  });

  it('answers false and writes nothing for a provider with nothing stored', async () => {
    await expect(service.removeProvider('google')).resolves.toBe(false);

    expect(configuration.setInferenceCloudProviders).not.toHaveBeenCalled();
  });

  // Forgotten in memory first, the key stayed in settings.json after a failed write, and a second
  // DELETE found nothing to remove: the key came back with the next restart.
  it('keeps the key when settings.json cannot be written, so removing it again works', async () => {
    configuration.getInferenceCloudProviders.mockReturnValue([{ provider: 'openai', apiKey: 'sk-live', enabled: true, defaultModel: 'gpt-4o' }]);
    const booted = new CloudFallbackService(mock<LoggerService>(), configuration);
    booted.onModuleInit();
    configuration.setInferenceCloudProviders.mockRejectedValueOnce(new Error('EROFS: read-only file system'));

    await expect(booted.removeProvider('openai')).rejects.toThrow('EROFS');
    expect(booted.getProvider('openai')?.apiKey).toBe('sk-live');

    await expect(booted.removeProvider('openai')).resolves.toBe(true);
    expect(configuration.setInferenceCloudProviders).toHaveBeenLastCalledWith([]);
  });

  // Settings saves the providers in order and a save does not wait for its write. A save's write that
  // finished after the removal's put the removed key back in settings.json.
  it('leaves the removal on disk when a save was still writing', async () => {
    let disk: CloudProviderConfig[] = [];
    let finishSlowWrite: (() => void) | undefined;
    configuration.setInferenceCloudProviders.mockImplementationOnce(
      (providers) =>
        new Promise((resolve) => {
          finishSlowWrite = () => {
            disk = providers;
            resolve(providers);
          };
        }),
    );
    configuration.setInferenceCloudProviders.mockImplementation(async (providers) => {
      disk = providers;
      return providers;
    });

    service.setProvider({ provider: 'openai', apiKey: 'sk-live', enabled: true, defaultModel: 'gpt-4o' });
    const removal = service.removeProvider('openai');
    await vi.waitFor(() => expect(finishSlowWrite).toBeDefined());
    finishSlowWrite?.();
    await removal;

    expect(disk).toEqual([]);
  });
});

describe('CloudFallbackService.forgetProviders', () => {
  // A factory reset has just written `{}` to settings.json, and the next save writes the whole list.
  it('drops every key from memory and writes nothing, so the next save holds only its own provider', async () => {
    const configuration = mock<ConfigurationService>();
    configuration.getInferenceCloudProviders.mockReturnValue([
      { provider: 'openai', apiKey: 'sk-live', enabled: true, defaultModel: 'gpt-4o' },
      { provider: 'anthropic', apiKey: 'sk-ant', enabled: true, defaultModel: 'claude-opus-4' },
    ]);
    configuration.setInferenceCloudProviders.mockResolvedValue([]);
    const service = new CloudFallbackService(mock<LoggerService>(), configuration);
    service.onModuleInit();

    service.forgetProviders();

    expect(service.listProviders()).toEqual([]);
    expect(buildCloudProviderEnv(service.getEnabledProviders())).toEqual({});
    expect(configuration.setInferenceCloudProviders).not.toHaveBeenCalled();

    await service.setProvider({ provider: 'google', apiKey: 'g-key', enabled: true, defaultModel: 'gemini-2.5-pro' });

    expect(configuration.setInferenceCloudProviders).toHaveBeenLastCalledWith([expect.objectContaining({ provider: 'google', apiKey: 'g-key' })]);
  });
});

// ─── How long a cloud request may wait ───────────────
// Streamed cloud requests had axios's `timeout: 120000`. With axios's default follow-redirects
// transport that is also a socket idle timeout never cleared after the headers, so a reasoning
// model that went quiet for two minutes between frames lost a stream that had already answered
// 200. They now get the local path's treatment: `timeout: 0` and a header deadline, the pool's
// first-byte budget, cleared the moment the provider answers.
describe('CloudFallbackService — request budgets', () => {
  let service: CloudFallbackService;
  const post = vi.mocked(axios.post);
  const openai: CloudProviderConfig = {
    provider: 'openai',
    apiKey: 'sk-test',
    enabled: true,
    baseUrl: 'https://api.openai.com/v1',
    defaultModel: 'o3',
  };
  const anthropic: CloudProviderConfig = {
    provider: 'anthropic',
    apiKey: 'sk-ant',
    enabled: true,
    baseUrl: 'https://api.anthropic.com/v1',
    defaultModel: 'claude-opus-4',
  };
  const streamedTurn = { model: 'o3', stream: true, messages: [{ role: 'user', content: 'think hard' }] };

  beforeEach(() => {
    post.mockReset();
    const configuration = mock<ConfigurationService>();
    configuration.getInferenceCloudProviders.mockReturnValue([]);
    service = new CloudFallbackService(mock<LoggerService>(), configuration);
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  /** A provider that never answers: the request settles only when its signal aborts it. */
  function providerThatNeverAnswers(): { signal: () => AbortSignal | undefined } {
    let signal: AbortSignal | undefined;
    post.mockImplementationOnce((_url, _body, config) => {
      signal = config?.signal as AbortSignal;
      return new Promise((_resolve, reject) => signal?.addEventListener('abort', () => reject(new Error('canceled'))));
    });
    return { signal: () => signal };
  }

  /** A provider that answers after `headersAfterMs` with `upstream` as the body; returns the config it was sent. */
  function providerAnsweringAfter(headersAfterMs: number, upstream: PassThrough): () => { signal?: AbortSignal; timeout?: number } | undefined {
    let config: { signal?: AbortSignal; timeout?: number } | undefined;
    post.mockImplementationOnce(async (_url, _body, cfg) => {
      config = cfg as typeof config;
      await new Promise((resolve) => setTimeout(resolve, headersAfterMs));
      return { data: upstream, headers: {} };
    });
    return () => config;
  }

  it.each([
    ['an OpenAI-compatible provider', openai],
    ['Anthropic', anthropic],
  ])('never cuts a stream from %s that pauses longer than the old 120 s mid-generation', async (_label, provider) => {
    const upstream = new PassThrough();
    const sent = providerAnsweringAfter(30_000, upstream);

    const pending = service.proxyChatCompletion(provider, streamedTurn);
    await vi.advanceTimersByTimeAsync(30_000);
    const result = await pending;
    expect(result.stream).toBeDefined();

    // Forty minutes of generation with a ten-minute silence between frames: a reasoning model thinking.
    for (let minute = 0; minute < 40; minute += 10) {
      upstream.write('data: {"type":"content_block_delta","delta":{"text":"."}}\n\n');
      await vi.advanceTimersByTimeAsync(600_000);
    }
    expect(sent()?.timeout).toBe(0);
    expect(sent()?.signal?.aborted).toBe(false);
    expect(upstream.destroyed).toBe(false);
    // Nothing left armed that could fire later.
    expect(vi.getTimerCount()).toBe(0);
  });

  it('gives a streamed cloud request the pool first-byte budget, and aborts it when no headers arrive within it', async () => {
    const budget = firstByteBudgetMs(Buffer.byteLength(JSON.stringify(streamedTurn)));
    const provider = providerThatNeverAnswers();

    const outcome = service.proxyChatCompletion(openai, streamedTurn).catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(0);
    expect(post).toHaveBeenCalledWith(
      'https://api.openai.com/v1/chat/completions',
      streamedTurn,
      expect.objectContaining({ responseType: 'stream', timeout: 0, signal: expect.any(AbortSignal) }),
    );

    // Past the old 120 s, still waiting.
    await vi.advanceTimersByTimeAsync(121_000);
    expect(provider.signal()?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(budget - 121_000);
    expect(provider.signal()?.aborted).toBe(true);

    const err = await outcome;
    expect((err as Error).message).toBe(
      `cloud provider openai sent no response headers within ${budget}ms (HUB_POOL_FIRST_BYTE_TIMEOUT_MS / HUB_POOL_MIN_PREFILL_TOKENS_PER_SEC size this budget)`,
    );
  });

  it('puts a streamed Anthropic request under the same header deadline', async () => {
    const provider = providerThatNeverAnswers();

    const outcome = service.proxyChatCompletion(anthropic, streamedTurn).catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(0);
    expect(post).toHaveBeenCalledWith(
      'https://api.anthropic.com/v1/messages',
      expect.objectContaining({ stream: true }),
      expect.objectContaining({ responseType: 'stream', timeout: 0, signal: expect.any(AbortSignal) }),
    );
    await vi.advanceTimersByTimeAsync(CONNECT_TIMEOUT_MS);
    expect(provider.signal()?.aborted).toBe(true);
    expect((await outcome) as Error).toBeInstanceOf(Error);
  });

  // The only thing that used to close a stream whose client had left was the 120 s idle timeout this
  // took out. The client-closed signal replaces it, so it has to outlive the header deadline.
  // `upstream-stream.test.ts` shows the same over real sockets.
  it.each([
    ['an OpenAI-compatible provider', openai],
    ['Anthropic', anthropic],
  ])('abandons a request to %s when its client leaves: armed past the headers on a stream, as is on a whole answer', async (_label, provider) => {
    const clientClosed = new AbortController();
    const sent = providerAnsweringAfter(1_000, new PassThrough());
    const pending = service.proxyChatCompletion(provider, streamedTurn, clientClosed.signal);
    await vi.advanceTimersByTimeAsync(1_000);
    await pending;

    post.mockResolvedValueOnce({ data: { content: [], id: 'x', model: 'm', stop_reason: 'end_turn' }, headers: {} });
    await service.proxyChatCompletion(provider, { ...streamedTurn, stream: false }, clientClosed.signal);
    expect(post.mock.calls[1]?.[2]).toMatchObject({ signal: clientClosed.signal });

    expect(sent()?.signal?.aborted).toBe(false);
    clientClosed.abort();
    expect(sent()?.signal?.aborted).toBe(true);
  });

  it('relays a provider refusal as the axios error it is, not as our own deadline', async () => {
    const refusal = Object.assign(new Error('Request failed with status code 429'), { isAxiosError: true, response: { status: 429 } });
    post.mockRejectedValueOnce(refusal);

    await expect(service.proxyChatCompletion(openai, streamedTurn)).rejects.toBe(refusal);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([
    ['an OpenAI-compatible provider', openai, 'https://api.openai.com/v1/chat/completions'],
    ['Anthropic', anthropic, 'https://api.anthropic.com/v1/messages'],
  ])('gives a non-streamed request to %s the pool completion budget for the whole answer', async (_label, provider, url) => {
    post.mockResolvedValueOnce({ data: { content: [], id: 'x', model: 'm', stop_reason: 'end_turn' }, headers: {} });

    await service.proxyChatCompletion(provider, { ...streamedTurn, stream: false });

    expect(post).toHaveBeenCalledWith(url, expect.anything(), expect.objectContaining({ timeout: COMPLETION_TIMEOUT_MS }));
    expect(COMPLETION_TIMEOUT_MS).toBeGreaterThanOrEqual(300_000);
    expect(post.mock.calls[0]?.[2]).not.toHaveProperty('responseType', 'stream');
  });
});

describe('isCloudFallbackAllowed & CloudFallbackService.resolveProvider', () => {
  const originalFlag = process.env.CI_HUB_ALLOW_CLOUD_FALLBACK;

  afterEach(() => {
    if (originalFlag === undefined) {
      delete process.env.CI_HUB_ALLOW_CLOUD_FALLBACK;
    } else {
      process.env.CI_HUB_ALLOW_CLOUD_FALLBACK = originalFlag;
    }
  });

  it('requires CI_HUB_ALLOW_CLOUD_FALLBACK strictly equal to "true"', () => {
    delete process.env.CI_HUB_ALLOW_CLOUD_FALLBACK;
    expect(isCloudFallbackAllowed()).toBe(false);

    for (const falsy of ['', 'false', '0', '1', 'TRUE', 'yes']) {
      process.env.CI_HUB_ALLOW_CLOUD_FALLBACK = falsy;
      expect(isCloudFallbackAllowed()).toBe(false);
    }

    process.env.CI_HUB_ALLOW_CLOUD_FALLBACK = 'true';
    expect(isCloudFallbackAllowed()).toBe(true);
  });

  it('fails closed on named cloud models and the configured defaultModel unless the flag is true, and routes them as before when it is', async () => {
    delete process.env.CI_HUB_ALLOW_CLOUD_FALLBACK;
    const configuration = mock<ConfigurationService>();
    configuration.getInferenceCloudProviders.mockReturnValue([]);
    configuration.setInferenceCloudProviders.mockResolvedValue([]);
    const service = new CloudFallbackService(mock<LoggerService>(), configuration);
    service.onModuleInit();

    await service.setProvider({ provider: 'openai', apiKey: 'sk-oai', enabled: true, defaultModel: 'custom-oai-ft' });
    await service.setProvider({ provider: 'anthropic', apiKey: 'sk-ant', enabled: true, defaultModel: 'claude-opus-4' });
    await service.setProvider({ provider: 'google', apiKey: 'g-key', enabled: true, defaultModel: 'gemini-2.5-pro' });

    // Flag unset: explicit provider model prefixes and the configured defaultModel are refused, like any other model
    expect(service.resolveProvider('gpt-4o')).toBeUndefined();
    expect(service.resolveProvider('o3-mini')).toBeUndefined();
    expect(service.resolveProvider('claude-sonnet-4')).toBeUndefined();
    expect(service.resolveProvider('gemini-2.5-flash')).toBeUndefined();
    expect(service.resolveProvider('custom-oai-ft')).toBeUndefined();
    expect(service.resolveProvider('qwen3:30b')).toBeUndefined();

    // A value other than the exact string 'true' is still closed
    process.env.CI_HUB_ALLOW_CLOUD_FALLBACK = 'false';
    expect(service.resolveProvider('gpt-4o')).toBeUndefined();
    expect(service.resolveProvider('llama3.2:latest')).toBeUndefined();

    // Flag 'true': explicit provider model prefixes and the configured defaultModel match their provider, as before
    process.env.CI_HUB_ALLOW_CLOUD_FALLBACK = 'true';
    expect(service.resolveProvider('gpt-4o')?.provider).toBe('openai');
    expect(service.resolveProvider('o3-mini')?.provider).toBe('openai');
    expect(service.resolveProvider('claude-sonnet-4')?.provider).toBe('anthropic');
    expect(service.resolveProvider('gemini-2.5-flash')?.provider).toBe('google');
    expect(service.resolveProvider('custom-oai-ft')?.provider).toBe('openai');

    // Only an unrecognized model falls back to the first enabled provider, and only when the flag is true
    expect(service.resolveProvider('qwen3:30b')?.provider).toBe('openai');
  });
});
