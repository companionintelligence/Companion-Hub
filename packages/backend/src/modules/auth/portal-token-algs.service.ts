import { Injectable } from '@nestjs/common';
import axios from 'axios';

import type { AcceptedPortalTokenAlgs, PortalTokenAlgsReader } from '@/common/helpers/portal-token-algs';
import { LoggerService } from '@/core/logger/logger.service';
import { GATEWAY_API_PREFIX } from '@/modules/memory-connect/memory-exchange.client';
import { MemoryProviderResolver } from '@/modules/memory-connect/memory-provider.resolver';

import { HUB_ACCEPTED_PORTAL_TOKEN_ALGS } from './portal-token';

/** Memory's liveness route answers at once; anything slower is Memory in trouble. */
const REQUEST_TIMEOUT_MS = 2_000;

/**
 * How long Memory's last answer stands in for one it could not give. Longer than a check-in or two, so a
 * Memory that misses one check-in does not flip its tokens back to Ed25519, and short enough that an
 * answer from before Memory was moved back to an older build does not outlive it by much.
 */
const LAST_ANSWER_TTL_MS = 60 * 60 * 1000;

/** Names a Memory may give; anything else in its answer is dropped. */
const ALG_NAME = /^[A-Za-z0-9-]{1,32}$/;

/**
 * What the check-in reports in `accepted_token_algs` ({@link PortalTokenAlgsReader}): this Hub's own
 * signatures ({@link HUB_ACCEPTED_PORTAL_TOKEN_ALGS}), and those its Companion Memory lists in
 * `GET /api/health` (`portalTokenAlgs`). A Memory that answers without the field is from before
 * post-quantum tokens and accepts Ed25519 alone. No Memory installed: `ci-server` is left out.
 */
@Injectable()
export class PortalTokenAlgsService implements PortalTokenAlgsReader {
  private lastMemoryAnswer: { url: string; algs: string[]; at: number } | null = null;

  constructor(
    private readonly providers: MemoryProviderResolver,
    private readonly logger: LoggerService,
  ) {}

  async readAcceptedTokenAlgs(): Promise<AcceptedPortalTokenAlgs> {
    const memory = await this.memoryAlgs();

    return { 'ci-hub': [...HUB_ACCEPTED_PORTAL_TOKEN_ALGS], ...(memory ? { 'ci-server': memory } : {}) };
  }

  private async memoryAlgs(): Promise<string[] | null> {
    let url: string | null;
    try {
      url = (await this.providers.findProvider())?.internalUrl?.replace(/\/+$/, '') ?? null;
    } catch {
      url = null;
    }

    if (!url) {
      // Not installed, or its gateway is not running: nothing here checks a Memory token.
      this.lastMemoryAnswer = null;
      return null;
    }

    try {
      const response = await axios.get(`${url}${GATEWAY_API_PREFIX}/health`, { timeout: REQUEST_TIMEOUT_MS, validateStatus: () => true });
      if (response.status === 200 && response.data && typeof response.data === 'object') {
        const listed = (response.data as { portalTokenAlgs?: unknown }).portalTokenAlgs;
        const algs = Array.isArray(listed)
          ? [...new Set(listed.filter((alg): alg is string => typeof alg === 'string' && ALG_NAME.test(alg)))].slice(0, 8)
          : ['EdDSA'];
        this.lastMemoryAnswer = { url, algs, at: Date.now() };
        return algs;
      }
      this.logger.debug(`[PortalTokenAlgs] Memory health answered ${response.status}`);
    } catch (error) {
      this.logger.debug(`[PortalTokenAlgs] Memory health unavailable: ${error instanceof Error ? error.message : String(error)}`);
    }

    const last = this.lastMemoryAnswer;
    return last && last.url === url && Date.now() - last.at < LAST_ANSWER_TTL_MS ? last.algs : null;
  }
}
