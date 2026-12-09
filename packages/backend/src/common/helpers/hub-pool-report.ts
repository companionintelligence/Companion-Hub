/**
 * Whatever can tell the Portal check-in how this Hub's pool stands, so Portal's Home can show it: the
 * devices this Hub is paired with, and the models it offers them.
 *
 * `HubPoolPortalReportService` is the only implementation and lives in `HubPoolModule`, which already
 * reaches `RegistrationModule` through `PortalModule`. The check-in resolves this token through
 * `ModuleRef` with `strict: false`, as it does `HOST_RESOURCES_READER`, instead of closing that cycle.
 *
 * A leaf helper with no imports, so naming the token loads nothing.
 */
export const HUB_POOL_REPORT_READER = 'HUB_POOL_REPORT_READER';

/** One device this Hub is paired with, named by the id Portal knows it by. */
export interface HubPoolReportPeer {
  /** The peer's Portal device id, as Portal's own list of this organization's devices gives it. */
  deviceId: string;
  /** What this Hub's pool row for the peer reads: its health checks reach the peer, or they do not. */
  status: 'connected' | 'unreachable';
}

export interface HubPoolReport {
  /** This Hub's approved, switched-on pairings, by Portal device id. */
  peers: HubPoolReportPeer[];
  /**
   * The names of the models this Hub offers its peers. Absent when it offers them none (no pairing, or
   * inbound pooling off) or could not read its own list in time; `[]` when its engines hold none.
   */
  models?: string[];
  /**
   * How fast this Hub last wrote a reply, and with which model, in the engine's tokens per second.
   * Absent until it has served one since it started.
   */
  speed?: { model: string; tokensPerSec: number };
}

export interface HubPoolReportReader {
  /**
   * `peers: []` IS AN ANSWER: there is no such pairing, or pooling is off. `null` is no answer:
   * Portal's device list could not be read, or it names none of the peers. The check-in then says
   * nothing about the pool, and Portal keeps what it last heard until that report goes stale.
   */
  readPoolReport(): Promise<HubPoolReport | null>;
}
