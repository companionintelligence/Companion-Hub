import axios from 'axios';
import { mock } from 'vitest-mock-extended';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LoggerService } from '@/core/logger/logger.service';
import type { MemoryProviderResolver } from '@/modules/memory-connect/memory-provider.resolver';
import { PortalTokenAlgsService } from '../portal-token-algs.service';

vi.mock('axios', () => ({ default: { get: vi.fn() } }));

const get = vi.mocked(axios.get);
const BOTH = ['EdDSA', 'ML-DSA-65'];

function setup(internalUrl: string | null = 'http://gateway:8642') {
  const providers = mock<MemoryProviderResolver>();
  providers.findProvider.mockResolvedValue(internalUrl === null ? null : { appUrn: 'ci-memory:ci-marketplace' as never, internalUrl });
  return { service: new PortalTokenAlgsService(providers, mock<LoggerService>()), providers };
}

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

  it("uses the Memory's last answer for an hour when it cannot answer, then leaves it out", async () => {
    const { service } = setup();
    memoryAnswers(200, { portalTokenAlgs: BOTH });
    await service.readAcceptedTokenAlgs();

    get.mockRejectedValue(new Error('connect ECONNREFUSED'));
    vi.advanceTimersByTime(59 * 60 * 1000);
    await expect(service.readAcceptedTokenAlgs()).resolves.toEqual({ 'ci-hub': BOTH, 'ci-server': BOTH });

    memoryAnswers(503);
    vi.advanceTimersByTime(2 * 60 * 1000);
    await expect(service.readAcceptedTokenAlgs()).resolves.toEqual({ 'ci-hub': BOTH });
  });

  it('does not carry an answer over to a Memory at another address', async () => {
    const { service, providers } = setup();
    memoryAnswers(200, { portalTokenAlgs: BOTH });
    await service.readAcceptedTokenAlgs();

    providers.findProvider.mockResolvedValue({ appUrn: 'ci-memory:ci-marketplace' as never, internalUrl: 'http://10.0.0.9:8642' });
    memoryAnswers(502);

    await expect(service.readAcceptedTokenAlgs()).resolves.toEqual({ 'ci-hub': BOTH });
  });
});
