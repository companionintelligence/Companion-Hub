/**
 * Whatever can tell the Portal check-in which devices this Hub shares models with, so Portal's Home
 * can show who is pooled with whom.
 *
 * `HubPoolPortalReportService` is the only implementation and lives in `HubPoolModule`, which already
 * reaches `RegistrationModule` through `PortalModule`. The check-in resolves this token through
 * `ModuleRef` with `strict: false`, as it does `HOST_RESOURCES_READER`, instead of closing that cycle.
 *
 * A leaf helper with no imports, so naming the token loads nothing.
 */
export const POOL_PEER_REPORT_READER = 'POOL_PEER_REPORT_READER';

/** One device this Hub is paired with, named by the id Portal knows it by. */
export interface PoolPeerReportEntry {
  /** The peer's Portal device id, as Portal's own list of this organization's devices gives it. */
  deviceId: string;
  /** Whether this Hub's health checks reach the peer: its pool row reads connected, not unreachable. */
  reachable: boolean;
}

export interface PoolPeerReportReader {
  /**
   * This Hub's approved, switched-on pairings, by Portal device id.
   *
   * `[]` IS AN ANSWER: there is no such pairing, or pooling is off. `null` is no answer: Portal's
   * device list could not be read, or it names none of the peers. The check-in then says nothing
   * about the pool, and Portal keeps what it last heard until that report goes stale.
   */
  readPoolPeers(): Promise<PoolPeerReportEntry[] | null>;
}
