import { Injectable, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import axios from 'axios';

import type { AcceptedPortalTokenAlgs, PortalTokenAlgsReader } from '@/common/helpers/portal-token-algs';
import { ConfigurationService } from '@/core/config/configuration.service';
import { LoggerService } from '@/core/logger/logger.service';
import { GATEWAY_API_PREFIX, MemoryExchangeClient } from '@/modules/memory-connect/memory-exchange.client';
import { MemoryProviderResolver } from '@/modules/memory-connect/memory-provider.resolver';

import { HUB_ACCEPTED_PORTAL_TOKEN_ALGS, PORTAL_CAPTURE_CLIENTS, type PortalTokenRequirement, setPortalTokenRequirement } from './portal-token';

/** Memory's liveness route answers at once; anything slower is Memory in trouble. */
const REQUEST_TIMEOUT_MS = 2_000;

/** Names a Memory may give; anything else in its answer is dropped. */
const ALG_NAME = /^[A-Za-z0-9-]{1,32}$/;

/** Portal client ids Portal may name in `ml_dsa_token_clients`; anything else is dropped. */
const CLIENT_ID = /^[A-Za-z0-9._-]{1,64}$/;

/** At most this many clients are kept: Portal names a handful. */
const MAX_CLIENTS = 32;

/**
 * `PORTAL_ML_DSA_REQUIRED=off` turns the requirement off and forgets what Portal confirmed: the
 * operator's way back when Portal stops signing ML-DSA-65 for this Hub (its key was removed, or the
 * Memory was replaced by an older one). Remove the setting again to go back to requiring it.
 */
export const PORTAL_ML_DSA_REQUIRED_ENV = 'PORTAL_ML_DSA_REQUIRED';

/**
 * `PORTAL_ML_DSA_CAPTURE_CLIENTS`: comma-separated capture clients whose Ed25519 Portal tokens this Hub
 * refuses, addressed or not (docs/adr/004-post-quantum-login-tokens.md, decision 6). Unset means every
 * capture client ({@link PORTAL_CAPTURE_CLIENTS}): a requirement, not a rollout. Set empty, it takes
 * Ed25519 from all of them again, for a Portal that signs no ML-DSA-65 (one without its key) or a test
 * setup. `PORTAL_ML_DSA_REQUIRED=off` turns it off with the rest of decision 4.
 */
export const PORTAL_ML_DSA_CAPTURE_CLIENTS_ENV = 'PORTAL_ML_DSA_CAPTURE_CLIENTS';

/** The Portal client of the Hub's own sign-ins, and the one of its Memory's. */
const HUB_CLIENT = 'ci-hub';
const MEMORY_CLIENT = 'ci-server';

/** How often one client's refused Ed25519 tokens are logged, at most. */
const REFUSAL_LOG_INTERVAL_MS = 60_000;

/**
 * The post-quantum login tokens on this Hub (docs/adr/004-post-quantum-login-tokens.md).
 *
 * - What the check-in reports in `accepted_token_algs` ({@link PortalTokenAlgsReader}): this Hub's own
 *   signatures ({@link HUB_ACCEPTED_PORTAL_TOKEN_ALGS}), and those its Companion Memory lists in
 *   `GET /api/health` (`portalTokenAlgs`). A Memory that answers without the field is from before
 *   post-quantum tokens and accepts Ed25519 alone. No Memory installed: `ci-server` is left out.
 * - What Portal answers (`ml_dsa_token_clients`): the clients whose tokens addressed to this Hub it signs
 *   ML-DSA-65. Kept in settings.json, and only ever added to, so a later answer without them, or a
 *   forged key set, cannot bring Ed25519 back (decision 4). `verifyPortalIdToken` reads it.
 *
 * Memory is told at every check-in whether it must require ML-DSA-65 too ({@link tellMemory}). The Hub's
 * gateway cannot do that for it: it passes Memory's public paths, `/api/keys` among them, without looking
 * at the token, and a LAN port or a tailnet address of Memory's own never reaches the gateway.
 *
 * Memory's last answer is kept in settings.json too, and reported while Memory cannot answer (it is
 * starting, or busy): once Memory's tokens must be ML-DSA-65, a check-in that left Memory out would let
 * Portal go back to Ed25519 for them, which this Hub then refuses.
 */
@Injectable()
export class PortalTokenAlgsService implements PortalTokenAlgsReader, OnModuleInit, OnModuleDestroy {
  private parsed: { raw: string | null; clients: ReadonlySet<string> } = { raw: null, clients: new Set() };
  private parsedCapture: { raw: string | null; clients: ReadonlySet<string> } = { raw: null, clients: new Set() };
  private readonly refusalsLoggedAt = new Map<string, number>();
  /** The last reason Memory could not be told, so the same one is not logged at every check-in. */
  private memoryNotTold: string | null = null;

  constructor(
    private readonly providers: MemoryProviderResolver,
    private readonly config: ConfigurationService,
    private readonly logger: LoggerService,
    private readonly memory: MemoryExchangeClient,
  ) {}

  onModuleInit(): void {
    setPortalTokenRequirement(() => this.requirement());
    if (this.requirementOff()) {
      this.logger.warn(`[PortalTokenAlgs] ${PORTAL_ML_DSA_REQUIRED_ENV}=off: Ed25519 Portal tokens are accepted for every client`);
      return;
    }
    if (this.mlDsaClients().size > 0) {
      this.logger.info(`[PortalTokenAlgs] Portal tokens addressed to this Hub must be ML-DSA-65 for: ${[...this.mlDsaClients()].join(', ')}`);
    }
    const capture = this.mlDsaCaptureClients();
    if (capture.size > 0) {
      this.logger.info(`[PortalTokenAlgs] Capture tokens must be ML-DSA-65 for: ${[...capture].join(', ')}`);
    }
    const ignored = listedClients(process.env[PORTAL_ML_DSA_CAPTURE_CLIENTS_ENV]).filter((client) => !capture.has(client));
    if (ignored.length > 0) {
      this.logger.warn(
        `[PortalTokenAlgs] ${PORTAL_ML_DSA_CAPTURE_CLIENTS_ENV} lists clients that are not capture clients, ignored: ${ignored.join(', ')}`,
      );
    }
  }

  onModuleDestroy(): void {
    setPortalTokenRequirement(null);
  }

  async readAcceptedTokenAlgs(): Promise<AcceptedPortalTokenAlgs> {
    const memory = await this.memoryAlgs();

    return { 'ci-hub': [...HUB_ACCEPTED_PORTAL_TOKEN_ALGS], ...(memory ? { 'ci-server': memory } : {}) };
  }

  async acknowledgeCheckIn(body: unknown): Promise<void> {
    await this.keepConfirmed(body);
    await this.tellMemory();
  }

  private async keepConfirmed(body: unknown): Promise<void> {
    if (this.requirementOff()) {
      if (this.config.get('portalMlDsaClients')) {
        await this.config.setFileOnlySettings({ portalMlDsaClients: '' });
      }
      return;
    }

    const confirmed = confirmedClients(body);
    if (!confirmed) {
      return;
    }

    const held = this.mlDsaClients();
    const added = confirmed.filter((client) => !held.has(client));
    if (added.length === 0) {
      return;
    }

    const clients = [...held, ...added].slice(0, MAX_CLIENTS);
    await this.config.setFileOnlySettings({ portalMlDsaClients: clients.join(',') });
    this.logger.info(
      `[PortalTokenAlgs] Portal signs ML-DSA-65 for ${added.join(', ')}: Ed25519 tokens addressed to this Hub are refused for them from now on`,
    );
  }

  /**
   * Tell this Hub's Memory whether an Ed25519 token addressed to this Hub must be refused there. Told
   * again at every check-in, whatever Portal answered: Memory may have been reinstalled or restored from
   * a backup since. `PORTAL_ML_DSA_REQUIRED=off` reaches it the same way. Never fails the check-in.
   */
  private async tellMemory(): Promise<void> {
    const required = !this.requirementOff() && this.mlDsaClients().has(MEMORY_CLIENT);
    try {
      const provider = await this.providers.findProvider();
      if (!provider?.internalUrl) {
        return;
      }
      await this.memory.setPortalTokenRequirement(provider, required);
      this.memoryNotTold = null;
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      // A Memory from before this route answers 404. While nothing is required, nothing is lost.
      if (required && reason !== this.memoryNotTold) {
        this.logger.warn(
          `[PortalTokenAlgs] Could not tell Companion Memory to refuse Ed25519 Portal tokens (${reason}). Until it is told, it may still take them; update it if this stays`,
        );
        this.memoryNotTold = reason;
      }
    }
  }

  async forget(): Promise<void> {
    if (this.config.get('portalMlDsaClients') || this.config.get('portalMemoryAlgs')) {
      await this.config.setFileOnlySettings({ portalMlDsaClients: '', portalMemoryAlgs: '' });
    }
  }

  private requirementOff(): boolean {
    return (process.env[PORTAL_ML_DSA_REQUIRED_ENV] ?? '').trim().toLowerCase() === 'off';
  }

  private mlDsaClients(): ReadonlySet<string> {
    const raw = this.config.get('portalMlDsaClients') || null;
    if (raw !== this.parsed.raw) {
      this.parsed = { raw, clients: new Set((raw ?? '').split(',').filter((client) => CLIENT_ID.test(client))) };
    }
    return this.parsed.clients;
  }

  /**
   * What Portal confirmed, and Memory's client once the Hub's own is, unless a Memory here has answered.
   * With no Memory, Portal never confirms `ci-server`, and an Ed25519 token naming it would still sign the
   * person in to every other app behind the gateway. A Memory that has answered decides for itself: one
   * that checks only Ed25519 gets such tokens from Portal.
   */
  private requiredClients(): ReadonlySet<string> {
    const confirmed = this.mlDsaClients();
    return confirmed.has(HUB_CLIENT) && !confirmed.has(MEMORY_CLIENT) && !this.lastMemoryAnswer()
      ? new Set([...confirmed, MEMORY_CLIENT])
      : confirmed;
  }

  /** {@link PORTAL_ML_DSA_CAPTURE_CLIENTS_ENV}, read on every token so a restart is all a change needs. */
  private mlDsaCaptureClients(): ReadonlySet<string> {
    const raw = process.env[PORTAL_ML_DSA_CAPTURE_CLIENTS_ENV] ?? PORTAL_CAPTURE_CLIENTS.join(',');
    if (raw !== this.parsedCapture.raw) {
      this.parsedCapture = { raw, clients: new Set(listedClients(raw).filter((client) => PORTAL_CAPTURE_CLIENTS.includes(client))) };
    }
    return this.parsedCapture.clients;
  }

  private requirement(): PortalTokenRequirement | null {
    if (this.requirementOff()) {
      return null;
    }
    return {
      mlDsaClients: this.requiredClients(),
      mlDsaCaptureClients: this.mlDsaCaptureClients(),
      onRefused: ({ reason, client, alg }) => {
        const key = `${reason}:${client ?? ''}`;
        const now = Date.now();
        if (now - (this.refusalsLoggedAt.get(key) ?? 0) < REFUSAL_LOG_INTERVAL_MS) {
          return;
        }
        this.refusalsLoggedAt.set(key, now);
        this.logger.warn(
          reason === 'unstamped'
            ? '[PortalTokenAlgs] Refused a Portal token without the addressing stamp: no current Portal makes one'
            : reason === 'ed25519-capture-client'
              ? `[PortalTokenAlgs] Refused a ${alg ?? 'unsigned'} Portal token from ${client ?? '(no client)'}, a capture client this Hub takes only ML-DSA-65 from. ` +
                `Update the client, or take it off ${PORTAL_ML_DSA_CAPTURE_CLIENTS_ENV}`
              : reason === 'ed25519-unlisted-client'
                ? `[PortalTokenAlgs] Refused a ${alg ?? 'unsigned'} Portal token from ${client ?? '(no single client)'}: not a client whose tokens are taken here`
                : `[PortalTokenAlgs] Refused a ${alg ?? 'unsigned'} Portal token for ${client ?? '(no client)'}: Portal confirmed it signs ML-DSA-65 for it. ` +
                  `If Portal stopped (no key, or the check-in has failed for an hour), set ${PORTAL_ML_DSA_REQUIRED_ENV}=off`,
        );
      },
    };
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
      return null;
    }

    try {
      const response = await axios.get(`${url}${GATEWAY_API_PREFIX}/health`, { timeout: REQUEST_TIMEOUT_MS, validateStatus: () => true });
      if (response.status === 200 && response.data && typeof response.data === 'object') {
        const listed = (response.data as { portalTokenAlgs?: unknown }).portalTokenAlgs;
        const algs = Array.isArray(listed)
          ? [...new Set(listed.filter((alg): alg is string => typeof alg === 'string' && ALG_NAME.test(alg)))].slice(0, 8)
          : ['EdDSA'];
        await this.rememberMemoryAnswer(url, algs);
        return algs;
      }
      this.logger.debug(`[PortalTokenAlgs] Memory health answered ${response.status}`);
    } catch (error) {
      this.logger.debug(`[PortalTokenAlgs] Memory health unavailable: ${error instanceof Error ? error.message : String(error)}`);
    }

    // The same Memory answers as it last did until it says otherwise: only a new build changes that,
    // and a new build answers.
    const last = this.lastMemoryAnswer();
    return last && last.url === url ? last.algs : null;
  }

  private lastMemoryAnswer(): { url: string; algs: string[] } | null {
    const raw = this.config.get('portalMemoryAlgs');
    if (!raw) {
      return null;
    }
    try {
      const parsed = JSON.parse(raw) as { url?: unknown; algs?: unknown };
      return typeof parsed.url === 'string' && Array.isArray(parsed.algs)
        ? { url: parsed.url, algs: parsed.algs.filter((alg): alg is string => typeof alg === 'string' && ALG_NAME.test(alg)) }
        : null;
    } catch {
      return null;
    }
  }

  private async rememberMemoryAnswer(url: string, algs: string[]): Promise<void> {
    const last = this.lastMemoryAnswer();
    if (last && last.url === url && last.algs.join(',') === algs.join(',')) {
      return;
    }
    try {
      await this.config.setFileOnlySettings({ portalMemoryAlgs: JSON.stringify({ url, algs }) });
    } catch {
      // Logged by setFileOnlySettings; the answer is still reported this time.
    }
  }
}

/** A comma-separated list of client ids, without blanks or anything that is not a client id. */
function listedClients(raw: string | undefined): string[] {
  return [
    ...new Set(
      (raw ?? '')
        .split(',')
        .map((client) => client.trim())
        .filter((client) => CLIENT_ID.test(client)),
    ),
  ];
}

/** Portal's `ml_dsa_token_clients`: its client ids, or null when the answer has none (an older Portal). */
function confirmedClients(body: unknown): string[] | null {
  if (!body || typeof body !== 'object') {
    return null;
  }
  const listed = (body as { ml_dsa_token_clients?: unknown }).ml_dsa_token_clients;
  if (!Array.isArray(listed)) {
    return null;
  }
  return [...new Set(listed.filter((client): client is string => typeof client === 'string' && CLIENT_ID.test(client)))].slice(0, MAX_CLIENTS);
}
