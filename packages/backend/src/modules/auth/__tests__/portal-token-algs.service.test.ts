import axios from 'axios';
import { mock } from 'vitest-mock-extended';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ConfigurationService } from '@/core/config/configuration.service';
import type { LoggerService } from '@/core/logger/logger.service';
import type { MemoryProviderResolver } from '@/modules/memory-connect/memory-provider.resolver';
import { portalTokenRequirementRefusal, setPortalTokenRequirement, type PortalTokenRequirement } from '../portal-token';
import { PORTAL_ML_DSA_REQUIRED_ENV, PortalTokenAlgsService } from '../portal-token-algs.service';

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
  return { service: new PortalTokenAlgsService(providers, config, logger), providers, settings, config, logger };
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
  const addressed = ['ci-hub', 'urn:ci:device:hub-1'];
  const token = (over: Partial<Parameters<typeof portalTokenRequirementRefusal>[1]> = {}) => ({
    alg: 'EdDSA',
    client: 'ci-hub',
    audiences: addressed,
    applianceBinding: 2,
    use: undefined,
    ...over,
  });

  it('refuses an Ed25519 token addressed to an appliance for a required client', () => {
    expect(portalTokenRequirementRefusal(requirement, token())).toBe('ed25519-after-ml-dsa');
    expect(portalTokenRequirementRefusal(requirement, token({ alg: 'ML-DSA-65' }))).toBeNull();
  });

  it('leaves other clients, and unaddressed tokens, as they were', () => {
    expect(portalTokenRequirementRefusal(requirement, token({ client: 'ci-server' }))).toBeNull();
    expect(portalTokenRequirementRefusal(requirement, token({ audiences: ['ci-hub'] }))).toBeNull();
  });

  it('refuses an unstamped token once anything is required, except a Hub access token', () => {
    expect(portalTokenRequirementRefusal(requirement, token({ applianceBinding: null, audiences: ['ci-hub'] }))).toBe('unstamped');
    expect(
      portalTokenRequirementRefusal(
        requirement,
        token({ applianceBinding: null, alg: 'ML-DSA-65', client: 'companion-hub-client', audiences: ['urn:ci:device:hub-1'], use: 'hub-access' }),
      ),
    ).toBeNull();
  });

  it('refuses nothing while nothing is required', () => {
    expect(portalTokenRequirementRefusal(null, token({ applianceBinding: null }))).toBeNull();
    expect(portalTokenRequirementRefusal({ mlDsaClients: new Set() }, token({ applianceBinding: null }))).toBeNull();
  });
});
