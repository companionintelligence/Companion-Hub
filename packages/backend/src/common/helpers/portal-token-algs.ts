/**
 * Which signatures this Hub, and the Companion Memory it runs, accept on a Portal token, as the check-in
 * reports them (`accepted_token_algs`). Portal signs a token addressed to this Hub with ML-DSA-65, the
 * post-quantum signature, only when every program here that checks it has said it accepts ML-DSA-65
 * (CI-Portal `mlDsaTokens.ts`, docs/adr/004-post-quantum-login-tokens.md). The phone, desktop and
 * device apps that bring those tokens here do not know what the Hub accepts, so the Hub tells Portal.
 */

/** Resolved lazily by the check-in, as {@link HUB_POOL_REPORT_READER} is: optional, and cycle-free. */
export const PORTAL_TOKEN_ALGS_READER = 'PORTAL_TOKEN_ALGS_READER';

/**
 * Keyed by Portal's names for the programs: `ci-hub` for this Hub, `ci-server` for its Memory. A program
 * that could not say is left out, and Portal signs Ed25519 for anything it checks.
 */
export type AcceptedPortalTokenAlgs = Partial<Record<'ci-hub' | 'ci-server', string[]>>;

export interface PortalTokenAlgsReader {
  readAcceptedTokenAlgs(): Promise<AcceptedPortalTokenAlgs>;
  /**
   * Read Portal's answer to a check-in: `ml_dsa_token_clients` names the clients whose tokens addressed
   * to this Hub Portal signs ML-DSA-65 from now on. This Hub refuses Ed25519 for them from then on.
   */
  acknowledgeCheckIn(body: unknown): Promise<void>;
  /** This Hub left its Portal: what that Portal confirmed no longer holds. */
  forget(): Promise<void>;
}
