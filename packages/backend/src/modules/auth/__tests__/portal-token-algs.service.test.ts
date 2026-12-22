import axios from 'axios';
import { mock } from 'vitest-mock-extended';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ConfigurationService } from '@/core/config/configuration.service';
import type { LoggerService } from '@/core/logger/logger.service';
import type { MemoryExchangeClient } from '@/modules/memory-connect/memory-exchange.client';
import type { MemoryProviderResolver } from '@/modules/memory-connect/memory-provider.resolver';
import { PORTAL_CAPTURE_CLIENTS, portalTokenRequirementRefusal, setPortalTokenRequirement, type PortalTokenRequirement } from '../portal-token';
import { PORTAL_ML_DSA_CAPTURE_CLIENTS_ENV, PORTAL_ML_DSA_REQUIRED_ENV, PortalTokenAlgsService } from '../portal-token-algs.service';

vi.mock('axios', () => ({ default: { get: vi.fn() } }));

const get = vi.mocked(axios.get);
const BOTH = ['EdDSA', 'ML-DSA-65'];

/** settings.json, as `ConfigurationService` reads and writes the two keys. */
function fakeConfig(initial: Record<string, string> = {}) {
  const settings: Record<string, string | null> = { ...initial };
  const config = {
    get: (key: string) => settings[key] || null,
    setFileOnlySettings: vi.fn(async (values: Record<string, string>) => {
      for (const [key, value] of Object.entries(values)) {
        settings[key] = value || null;
      }
    }),
  };
  return { settings, config: config as unknown as ConfigurationService & { setFileOnlySettings: typeof config.setFileOnlySettings } };
}

function setup(internalUrl: string | null = 'http://gateway:8642', initial: Record<string, string> = {}) {
  const providers = mock<MemoryProviderResolver>();
  providers.findProvider.mockResolvedValue(internalUrl === null ? null : { appUrn: 'ci-memory:ci-marketplace' as never, internalUrl });
  const { settings, config } = fakeConfig(initial);
  const logger = mock<LoggerService>();
  const memory = mock<MemoryExchangeClient>();
  return { service: new PortalTokenAlgsService(providers, config, logger, memory), providers, settings, config, logger, memory };
}

/** What `verifyPortalIdToken` reads, once the service has installed it. */
let installed: (() => PortalTokenRequirement | null) | null = null;

function requirementOf(service: PortalTokenAlgsService): PortalTokenRequirement | null {
  service.onModuleInit();
  return installed?.() ?? null;
}

vi.mock('../portal-token', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../portal-token')>();
  return {
    ...actual,
    setPortalTokenRequirement: vi.fn((read: (() => PortalTokenRequirement | null) | null) => {
      installed = read;
      actual.setPortalTokenRequirement(read);
    }),
  };
});

function memoryAnswers(status: number, data?: unknown) {
  get.mockResolvedValue({ status, data } as never);
}

describe('PortalTokenAlgsService', () => {
  beforeEach(() => {
    get.mockReset();
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    delete process.env[PORTAL_ML_DSA_REQUIRED_ENV];
    delete process.env[PORTAL_ML_DSA_CAPTURE_CLIENTS_ENV];
    setPortalTokenRequirement(null);
    installed = null;
  });

  it("reports this Hub's signatures and the ones its Memory lists in /api/health", async () => {
    const { service } = setup();
    memoryAnswers(200, { status: 'ok', portalTokenAlgs: BOTH });

    await expect(service.readAcceptedTokenAlgs()).resolves.toEqual({ 'ci-hub': BOTH, 'ci-server': BOTH });
    expect(get).toHaveBeenCalledWith('http://gateway:8642/api/health', expect.objectContaining({ timeout: expect.any(Number) }));
  });

  it('takes a Memory that answers without the list for one that accepts Ed25519 alone', async () => {
    const { service } = setup();
    memoryAnswers(200, { status: 'ok', apiVersion: 3 });

    await expect(service.readAcceptedTokenAlgs()).resolves.toEqual({ 'ci-hub': BOTH, 'ci-server': ['EdDSA'] });
  });

  it('keeps only names that look like signatures, once each', async () => {
    const { service } = setup();
    memoryAnswers(200, { portalTokenAlgs: ['EdDSA', 'ML-DSA-65', 'EdDSA', 7, 'bad name', 'x'.repeat(33)] });

    await expect(service.readAcceptedTokenAlgs()).resolves.toEqual({ 'ci-hub': BOTH, 'ci-server': BOTH });
  });

  it('leaves the Memory out when none is installed or its gateway is not running', async () => {
    for (const url of [null, '']) {
      const { service } = setup(url);

      await expect(service.readAcceptedTokenAlgs()).resolves.toEqual({ 'ci-hub': BOTH });
    }
    expect(get).not.toHaveBeenCalled();
  });

  it("reports the Memory's last answer while it cannot answer, across a restart, until it answers again", async () => {
    const { service, settings } = setup();
    memoryAnswers(200, { portalTokenAlgs: BOTH });
    await service.readAcceptedTokenAlgs();

    // A new process, with what the last one saved: Memory is still starting.
    const restarted = setup('http://gateway:8642', { portalMemoryAlgs: settings.portalMemoryAlgs ?? '' });
    get.mockRejectedValue(new Error('connect ECONNREFUSED'));
    vi.advanceTimersByTime(24 * 60 * 60 * 1000);
    await expect(restarted.service.readAcceptedTokenAlgs()).resolves.toEqual({ 'ci-hub': BOTH, 'ci-server': BOTH });

    // An older Memory answers for itself.
    memoryAnswers(200, { status: 'ok' });
    await expect(restarted.service.readAcceptedTokenAlgs()).resolves.toEqual({ 'ci-hub': BOTH, 'ci-server': ['EdDSA'] });
  });

  it('writes the answer only when it changes', async () => {
    const { service, config } = setup();
    memoryAnswers(200, { portalTokenAlgs: BOTH });
    await service.readAcceptedTokenAlgs();
    await service.readAcceptedTokenAlgs();

    expect(config.setFileOnlySettings).toHaveBeenCalledTimes(1);
  });

  it('does not carry an answer over to a Memory at another address', async () => {
    const { service, providers } = setup();
    memoryAnswers(200, { portalTokenAlgs: BOTH });
    await service.readAcceptedTokenAlgs();

    providers.findProvider.mockResolvedValue({ appUrn: 'ci-memory:ci-marketplace' as never, internalUrl: 'http://10.0.0.9:8642' });
    memoryAnswers(502);

    await expect(service.readAcceptedTokenAlgs()).resolves.toEqual({ 'ci-hub': BOTH });
  });

  describe("Portal's confirmation, and the requirement it starts", () => {
    it('requires ML-DSA-65 for the clients Portal names, adding to them and never taking any away', async () => {
      const { service, settings } = setup();

      await service.acknowledgeCheckIn({ status: 'OK', ml_dsa_token_clients: ['ci-hub', 'companion-hub-client'] });
      expect(settings.portalMlDsaClients).toBe('ci-hub,companion-hub-client');

      await service.acknowledgeCheckIn({ status: 'OK', ml_dsa_token_clients: ['ci-server'] });
      await service.acknowledgeCheckIn({ status: 'OK', ml_dsa_token_clients: [] });
      await service.acknowledgeCheckIn({ status: 'OK' });

      expect(settings.portalMlDsaClients).toBe('ci-hub,companion-hub-client,ci-server');
      expect([...(requirementOf(service)?.mlDsaClients ?? [])]).toEqual(['ci-hub', 'companion-hub-client', 'ci-server']);
    });

    it('drops names that are not client ids', async () => {
      const { service, settings } = setup();

      await service.acknowledgeCheckIn({ ml_dsa_token_clients: ['ci-hub', 7, 'bad name', 'ci-hub'] });

      expect(settings.portalMlDsaClients).toBe('ci-hub');
    });

    it('requires nothing, and forgets what it held, while the operator has turned it off', async () => {
      const { service, settings } = setup('http://gateway:8642', { portalMlDsaClients: 'ci-hub' });
      process.env[PORTAL_ML_DSA_REQUIRED_ENV] = 'off';

      expect(requirementOf(service)).toBeNull();
      await service.acknowledgeCheckIn({ ml_dsa_token_clients: ['ci-hub'] });

      expect(settings.portalMlDsaClients).toBeNull();
    });

    it('forgets both when the Hub leaves its Portal', async () => {
      const { service, settings } = setup('http://gateway:8642', {
        portalMlDsaClients: 'ci-hub',
        portalMemoryAlgs: '{"url":"http://gateway:8642","algs":["EdDSA"]}',
      });

      await service.forget();

      expect(settings).toEqual({ portalMlDsaClients: null, portalMemoryAlgs: null });
    });

    describe('telling Memory, which its public paths and its own ports reach without the gateway', () => {
      const MEMORY = { appUrn: 'ci-memory:ci-marketplace', internalUrl: 'http://gateway:8642' };

      it('tells it as soon as Portal confirms its client, and again at every check-in after', async () => {
        const { service, memory } = setup();

        await service.acknowledgeCheckIn({ ml_dsa_token_clients: ['ci-hub'] });
        expect(memory.setPortalTokenRequirement).toHaveBeenLastCalledWith(MEMORY, false);

        await service.acknowledgeCheckIn({ ml_dsa_token_clients: ['ci-hub', 'ci-server'] });
        expect(memory.setPortalTokenRequirement).toHaveBeenLastCalledWith(MEMORY, true);

        // An answer without it does not take it back.
        await service.acknowledgeCheckIn({ status: 'OK' });
        expect(memory.setPortalTokenRequirement).toHaveBeenLastCalledWith(MEMORY, true);
        expect(memory.setPortalTokenRequirement).toHaveBeenCalledTimes(3);
      });

      it('tells it to stop while the operator has turned the requirement off', async () => {
        const { service, memory } = setup('http://gateway:8642', { portalMlDsaClients: 'ci-hub,ci-server' });
        process.env[PORTAL_ML_DSA_REQUIRED_ENV] = 'off';

        await service.acknowledgeCheckIn({ ml_dsa_token_clients: ['ci-hub', 'ci-server'] });

        expect(memory.setPortalTokenRequirement).toHaveBeenCalledWith(MEMORY, false);
      });

      it('calls nothing while no Memory is running', async () => {
        for (const url of [null, '']) {
          const { service, memory } = setup(url, { portalMlDsaClients: 'ci-hub,ci-server' });

          await service.acknowledgeCheckIn({ status: 'OK' });

          expect(memory.setPortalTokenRequirement).not.toHaveBeenCalled();
        }
      });

      it('does not fail the check-in when Memory cannot be told, and logs the same reason once', async () => {
        const { service, memory, logger, settings } = setup();
        memory.setPortalTokenRequirement.mockRejectedValue(new Error('Request failed with status code 404'));

        await service.acknowledgeCheckIn({ ml_dsa_token_clients: ['ci-hub'] });
        expect(logger.warn).not.toHaveBeenCalled();

        await service.acknowledgeCheckIn({ ml_dsa_token_clients: ['ci-hub', 'ci-server'] });
        await service.acknowledgeCheckIn({ ml_dsa_token_clients: ['ci-hub', 'ci-server'] });

        expect(settings.portalMlDsaClients).toBe('ci-hub,ci-server');
        expect(logger.warn).toHaveBeenCalledTimes(1);
        expect(String(logger.warn.mock.calls[0]?.[0])).toContain('404');
      });
    });

    it("requires it of Memory's client too while no Memory has ever answered, and leaves an Ed25519-only Memory alone", () => {
      const clientsOf = (initial: Record<string, string>) => [...(requirementOf(setup('http://gateway:8642', initial).service)?.mlDsaClients ?? [])];

      expect(clientsOf({ portalMlDsaClients: 'ci-hub' })).toEqual(['ci-hub', 'ci-server']);
      expect(clientsOf({ portalMlDsaClients: 'ci-hub', portalMemoryAlgs: '{"url":"http://gateway:8642","algs":["EdDSA"]}' })).toEqual(['ci-hub']);
      expect(clientsOf({})).toEqual([]);
    });

    describe('capture clients the operator lists (PORTAL_ML_DSA_CAPTURE_CLIENTS, decision 6)', () => {
      it('requires ML-DSA-65 of the capture clients listed, and of nothing else', () => {
        process.env[PORTAL_ML_DSA_CAPTURE_CLIENTS_ENV] = ' ci-browser-extension, ci-applet ,ci-hub,,bad name';
        const { service, logger } = setup();

        const requirement = requirementOf(service);

        expect([...(requirement?.mlDsaCaptureClients ?? [])]).toEqual(['ci-browser-extension', 'ci-applet']);
        expect(requirement?.mlDsaClients.size).toBe(0);
        expect(String(logger.warn.mock.calls[0]?.[0])).toContain('ci-hub');
      });

      it('requires it of every capture client while unset, and of none once set empty', () => {
        const { service } = setup();
        const requirement = requirementOf(service);
        expect([...(requirement?.mlDsaCaptureClients ?? [])].sort()).toEqual([...PORTAL_CAPTURE_CLIENTS].sort());

        process.env[PORTAL_ML_DSA_CAPTURE_CLIENTS_ENV] = 'ci-applet';
        expect([...(installed?.()?.mlDsaCaptureClients ?? [])]).toEqual(['ci-applet']);
        process.env[PORTAL_ML_DSA_CAPTURE_CLIENTS_ENV] = '';
        expect(installed?.()?.mlDsaCaptureClients?.size).toBe(0);
      });

      it('says at start which capture clients it requires it of', () => {
        const { service, logger } = setup();

        requirementOf(service);

        expect(String(logger.info.mock.calls.at(-1)?.[0])).toContain('ci-browser-extension');
      });

      it('is turned off with the rest by PORTAL_ML_DSA_REQUIRED=off', () => {
        process.env[PORTAL_ML_DSA_CAPTURE_CLIENTS_ENV] = 'ci-applet';
        process.env[PORTAL_ML_DSA_REQUIRED_ENV] = 'off';

        expect(requirementOf(setup().service)).toBeNull();
      });

      it('names the setting when it refuses one', () => {
        process.env[PORTAL_ML_DSA_CAPTURE_CLIENTS_ENV] = 'ci-applet';
        const { service, logger } = setup();

        requirementOf(service)?.onRefused?.({ reason: 'ed25519-capture-client', client: 'ci-applet', alg: 'EdDSA' });

        expect(String(logger.warn.mock.calls.at(-1)?.[0])).toContain(PORTAL_ML_DSA_CAPTURE_CLIENTS_ENV);
      });
    });

    it('is what verifyPortalIdToken applies, and logs a refusal once a minute per client', () => {
      const { service, logger } = setup('http://gateway:8642', { portalMlDsaClients: 'ci-hub' });
      const requirement = requirementOf(service);

      requirement?.onRefused?.({ reason: 'ed25519-after-ml-dsa', client: 'ci-hub', alg: 'EdDSA' });
      requirement?.onRefused?.({ reason: 'ed25519-after-ml-dsa', client: 'ci-hub', alg: 'EdDSA' });
      vi.advanceTimersByTime(61_000);
      requirement?.onRefused?.({ reason: 'ed25519-after-ml-dsa', client: 'ci-hub', alg: 'EdDSA' });

      expect(logger.warn).toHaveBeenCalledTimes(2);
      expect(String(logger.warn.mock.calls[0]?.[0])).toContain(PORTAL_ML_DSA_REQUIRED_ENV);
    });
  });
});

describe('portalTokenRequirementRefusal', () => {
  const requirement: PortalTokenRequirement = { mlDsaClients: new Set(['ci-hub', 'companion-hub-client']) };
  const accepted = ['ci-hub', 'ci-server', 'ci-applet', 'ci-browser-extension'];
  const token = (over: Partial<Parameters<typeof portalTokenRequirementRefusal>[1]> = {}) => ({
    alg: 'EdDSA',
    client: 'ci-hub',
    accepted,
    applianceBinding: 2,
    use: undefined,
    ...over,
  });

  it('refuses an Ed25519 token from a required client', () => {
    expect(portalTokenRequirementRefusal(requirement, token())).toBe('ed25519-after-ml-dsa');
    expect(portalTokenRequirementRefusal(requirement, token({ alg: 'ML-DSA-65' }))).toBeNull();
  });

  it('leaves the other clients the check takes as they were, and refuses any other name', () => {
    expect(portalTokenRequirementRefusal(requirement, token({ client: 'ci-server' }))).toBeNull();
    expect(portalTokenRequirementRefusal(requirement, token({ client: 'made-up' }))).toBe('ed25519-unlisted-client');
    expect(portalTokenRequirementRefusal(requirement, token({ client: null }))).toBe('ed25519-unlisted-client');
    expect(portalTokenRequirementRefusal(requirement, token({ client: 'made-up', alg: 'ML-DSA-65' }))).toBeNull();
  });

  describe('capture clients that must sign ML-DSA-65 (decision 6)', () => {
    const capture: PortalTokenRequirement = { mlDsaClients: new Set(), mlDsaCaptureClients: new Set(['ci-browser-extension']) };
    const extension = (over: Partial<Parameters<typeof portalTokenRequirementRefusal>[1]> = {}) => token({ client: 'ci-browser-extension', ...over });

    it('refuses an Ed25519 token from a listed capture client', () => {
      expect(portalTokenRequirementRefusal(capture, extension())).toBe('ed25519-capture-client');
    });

    it('takes its ML-DSA-65 token, and Ed25519 from clients not listed', () => {
      expect(portalTokenRequirementRefusal(capture, extension({ alg: 'ML-DSA-65' }))).toBeNull();
      expect(portalTokenRequirementRefusal(capture, extension({ client: 'ci-applet' }))).toBeNull();
    });

    it('does not start decision 4 by itself: an unstamped token from another client still passes', () => {
      expect(portalTokenRequirementRefusal(capture, token({ applianceBinding: null }))).toBeNull();
    });
  });

  it('refuses an unstamped token once anything is required, except a Hub access token', () => {
    expect(portalTokenRequirementRefusal(requirement, token({ applianceBinding: null }))).toBe('unstamped');
    expect(
      portalTokenRequirementRefusal(
        requirement,
        token({ applianceBinding: null, alg: 'ML-DSA-65', client: 'companion-hub-client', accepted: ['urn:ci:device:hub-1'], use: 'hub-access' }),
      ),
    ).toBeNull();
  });

  it('refuses nothing while nothing is required', () => {
    expect(portalTokenRequirementRefusal(null, token({ applianceBinding: null }))).toBeNull();
    expect(portalTokenRequirementRefusal({ mlDsaClients: new Set() }, token({ applianceBinding: null }))).toBeNull();
  });
});
