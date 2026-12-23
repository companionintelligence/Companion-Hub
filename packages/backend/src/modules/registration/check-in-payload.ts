/**
 * The Companion Hub → Companion Portal check-in wire payload.
 *
 * The check-in exists to ask Portal one question — "is this device still active?" — and it is
 * the only thing this appliance sends Portal on a schedule. Portal's org status report has to
 * answer a second question for a member looking at a fleet: "is my stuff working, and if not,
 * why?" Portal can see when a Hub last checked in, but nothing it stores explains a Hub that
 * checks in happily while its public route is down. Only the Hub knows that. So the facts that
 * answer "why" ride along on the request that is already being made, rather than on a second
 * endpoint with a second schedule and a second failure mode.
 *
 * Two rules govern this shape, and both exist because Hub and Portal deploy independently and
 * field Hubs update late — version skew here is permanent, not transitional.
 *
 * 1. **Every field but `device_id` is optional, and absent means "no report this time, keep
 *    whatever you have".** It never means "the value is gone". A Hub whose Tailscale daemon is
 *    briefly wedged, or whose tunnel probe has not run yet, must not read at Portal as a Hub
 *    that lost its tailnet or lost its tunnel. The same absent-vs-blank contract already governs
 *    `tailscale_dns` on both sides; this extends it rather than inventing a second convention.
 *    It also protects the second caller of this endpoint: registration drift detection posts a
 *    bare `{ device_id }` probe, and that probe must not wipe a device's reported status.
 * 2. **Nothing is sent that the Hub does not genuinely know.** There is no "assume up" default
 *    and no placeholder. In a status report a missing field is honest and a guessed one is a
 *    lie that costs somebody an afternoon.
 *
 * Forward compatibility is free in the other direction: Portal parses the check-in with a strict
 * schema that strips keys it does not recognise, so a Hub that sends these fields to a Portal
 * that predates them gets a normal 200 and the fields are simply dropped.
 */

import type { HostResources } from '../../common/helpers/host-resources';
import type { HubPoolReport, HubPoolReportPeer } from '../../common/helpers/hub-pool-report';
import type { AcceptedPortalTokenAlgs } from '../../common/helpers/portal-token-algs';
import type { TunnelHealth } from '../cloudflare/tunnel-health.service';
import type { PortalPushKeyCheckInFields } from './portal-push-key.service';
import type { DegradedReason, ProvisioningPhase } from './registration-state';

/**
 * The check-in request body exactly as it goes on the wire.
 *
 * Keys are snake_case because that is what the existing endpoint speaks (`device_id`,
 * `tailscale_dns`); the Hub's own camelCase stops at this boundary.
 */
export interface CheckInPayload {
  device_id: string;
  tailscale_dns?: string;
  hub_version?: string;
  phase?: ProvisioningPhase;
  degraded_reasons?: DegradedReason[];
  /**
   * Deliberately excludes `'unknown'`. That value is {@link TunnelHealth}'s way of saying "no
   * probe has produced a conclusive result yet" — which is the state a cold Hub is in at exactly
   * the moment it sends its first check-in. Putting it on the wire would hand Portal a fourth
   * state to render and invite it to draw a warning for a tunnel nobody has measured yet.
   */
  tunnel_health?: Exclude<TunnelHealth, 'unknown'>;
  tailscale_connected?: boolean;
  /**
   * The system the host runs, so Portal can draw each device with that system's mark. `platform` is
   * Node's word for it ('linux', 'darwin', 'win32'), `name` the system's own ('Ubuntu', 'Companion
   * OS', 'macOS'), and `version` its version or codename, `''` when there is none to report.
   */
  host_os?: { platform: string; name: string; version: string };
  /**
   * How busy the host is right now, for the small CPU, storage and GPU meters on Portal's Home. One
   * reading: Portal replaces the last one with it whole, so a part missing here is unknown until the
   * next check-in, never zero. `gpu: null` is an answer (no GPU); a GPU memory figure that cannot be
   * measured is left out.
   */
  host_resources?: CheckInHostResources;
  /**
   * This Hub's view of Hub Pool, for Portal's Home: each approved, switched-on pairing by the peer's
   * Portal device id, link state and, where waiting will not bring the link back, why, and the names of
   * the models this Hub offers them. Portal replaces the last report whole. `peers: []` is an answer (no
   * such pairing, or pooling is off); see `HubPoolReportReader`.
   */
  ai_pool?: CheckInAiPool;
  /** See `PortalPushKeyService`: the fingerprint always, the key itself only until Portal confirms. */
  hub_push_key_prefix?: string;
  hub_push_key?: string;
  /**
   * Which signatures this Hub (`ci-hub`) and its Memory (`ci-server`) accept on a Portal token, so Portal
   * may sign the tokens addressed to this Hub with ML-DSA-65 (`common/helpers/portal-token-algs.ts`).
   * Portal stops counting a report an hour after it arrives, so it is sent on every check-in.
   */
  accepted_token_algs?: AcceptedPortalTokenAlgs;
}

/** {@link CheckInPayload.ai_pool}. */
export interface CheckInAiPool {
  peers: { device_id: string; status: HubPoolReportPeer['status']; reason?: HubPoolReportPeer['reason'] }[];
  models?: string[];
  speed?: { model: string; tokens_per_sec: number };
}

/** {@link CheckInPayload.host_resources}: CPU load in percent, storage in GB, GPU memory in MB. */
export interface CheckInHostResources {
  cpu?: { load_percent: number; cores: number; model?: string };
  storage?: { used_gb: number; total_gb: number };
  gpu?: { name: string; memory_total_mb?: number; memory_used_mb?: number; unified_memory: boolean } | null;
}

/**
 * What the Hub knows, in the Hub's own vocabulary, before any of it is translated to the wire.
 *
 * Every optional member accepts `null` and `undefined` alike so callers can pass a best-effort
 * read straight through without pre-normalising it: a service that is not wired up, a cache that
 * has no answer, and a probe that failed all mean the same thing here — omit the field.
 */
export interface CheckInFacts {
  deviceId: string;
  /**
   * This node's Tailscale MagicDNS name. Predates the status report: it feeds the Portal leg of
   * Hub Pool discovery, which reads it back out of Portal in `hub-pool-discovery.service.ts`.
   */
  nodeFqdn?: string | null;
  /** Whether the Tailscale daemon reports itself connected to the tailnet right now. */
  tailscaleConnected?: boolean | null;
  /**
   * The version the running image was built as (`CI_HUB_BUILD_VERSION`, see
   * `core/build-info/hub-build-info.ts`), so a fleet view can spot a Hub that never updated.
   */
  buildVersion?: string | null;
  /**
   * `CI_HUB_VERSION` from the install's env file. Reported only for an image with no build stamp,
   * because not every update rewrites it: `cihub pool update` repins `CI_HUB_IMAGE` alone.
   */
  hubVersion?: string | null;
  /** The in-memory provisioning phase. Always known, so always reported. */
  phase: ProvisioningPhase;
  /** Reasons behind a `degraded` phase; meaningless in any other phase. */
  degradedReasons?: readonly DegradedReason[];
  /** Cached liveness of the public origin, or `'unknown'`/nullish when nothing conclusive. */
  tunnelHealth?: TunnelHealth | null;
  /**
   * The host's operating system, nullish when the Hub cannot tell it apart from its own container's.
   * See `HardwareInspectorService.knownHostOs`.
   */
  hostOs?: { platform: string; name: string; version: string } | null;
  /** One reading of the host's CPU, storage and GPU, nullish when it could not be taken in time. */
  hostResources?: HostResources | null;
  /** The pool pairings and offered models, nullish when they could not be established this time. */
  aiPool?: HubPoolReport | null;
  /** `null` when the push key could not be prepared this time; the next check-in retries. */
  pushKey?: PortalPushKeyCheckInFields | null;
  /** The signatures this Hub and its Memory accept, nullish when they could not be read this time. */
  acceptedTokenAlgs?: AcceptedPortalTokenAlgs | null;
}

/**
 * Translates what the Hub knows into the check-in body, dropping everything it does not.
 *
 * Kept as a pure function rather than an object literal inside the service so the omission rules
 * above — the part that is easy to get wrong and expensive to get wrong — can be asserted field
 * by field without standing up a Portal or mocking HTTP.
 */
export function buildCheckInPayload(facts: CheckInFacts): CheckInPayload {
  const payload: CheckInPayload = { device_id: facts.deviceId };

  if (facts.nodeFqdn) {
    payload.tailscale_dns = facts.nodeFqdn;
  }

  // The image stamp names the build that is running. The env file's `CI_HUB_VERSION` can name the
  // build before: after `cihub pool update` moved Hubs to 0.3.18, Portal still showed 0.3.17. It
  // stands in only when the image carries no stamp (dev shells, tests, a local `docker build`), and
  // configuration leaves it undefined where `CI_HUB_VERSION` was never set. An empty string is not
  // a version, so it is omitted rather than reported as one.
  const hubVersion = facts.buildVersion || facts.hubVersion;
  if (hubVersion) {
    payload.hub_version = hubVersion;
  }

  // The phase is held in memory and is the single most useful field here: it is what turns
  // "last seen four minutes ago" into "the tunnel token is missing, re-pair this Hub". There is
  // no failure mode that leaves it unknown, so it is unconditional.
  payload.phase = facts.phase;

  // Mirror `buildRegistrationStatus`: reasons only mean something alongside a `degraded` phase,
  // and stale reasons attached to a healthy Hub would read as a fault that has already cleared.
  // An empty array is omitted too — it asserts nothing that `phase` has not already said.
  if (facts.phase === 'degraded' && facts.degradedReasons && facts.degradedReasons.length > 0) {
    payload.degraded_reasons = [...facts.degradedReasons];
  }

  // See `CheckInPayload.tunnel_health`: `'unknown'` is the absence of an opinion, and the wire
  // already has a way to express that.
  if (facts.tunnelHealth && facts.tunnelHealth !== 'unknown') {
    payload.tunnel_health = facts.tunnelHealth;
  }

  // Only a real boolean is reported. `undefined` here means the Tailscale service is absent or
  // gave no answer, which is not the same claim as "this node is disconnected from its tailnet"
  // — and on a Hub that does not use Tailscale at all, a hard `false` would look like a fault.
  if (typeof facts.tailscaleConnected === 'boolean') {
    payload.tailscale_connected = facts.tailscaleConnected;
  }

  // A blank name or platform names no system, so it is a missing answer, not one to report. A blank
  // version is a real answer: a macOS host seen through Docker Desktop, or Arch, has none.
  const hostOsPlatform = facts.hostOs?.platform.trim();
  const hostOsName = facts.hostOs?.name.trim();
  if (facts.hostOs && hostOsPlatform && hostOsName) {
    payload.host_os = { platform: hostOsPlatform, name: hostOsName, version: facts.hostOs.version.trim() };
  }

  const hostResources = describeHostResources(facts.hostResources);
  if (hostResources) {
    payload.host_resources = hostResources;
  }

  // An empty peer list is sent, not dropped: it is how a Hub that unpaired its last peer says so.
  if (facts.aiPool) {
    payload.ai_pool = describeAiPool(facts.aiPool);
  }

  // The push key rides on the check-in because the device key already authenticates it — the one
  // Hub→Portal channel there is. The raw key is present only while undelivered.
  if (facts.pushKey) {
    payload.hub_push_key_prefix = facts.pushKey.hub_push_key_prefix;
    if (facts.pushKey.hub_push_key) {
      payload.hub_push_key = facts.pushKey.hub_push_key;
    }
  }

  // Only a report that names something: an empty one would say nothing Portal does not assume already.
  if (facts.acceptedTokenAlgs && Object.keys(facts.acceptedTokenAlgs).length > 0) {
    payload.accepted_token_algs = facts.acceptedTokenAlgs;
  }

  return payload;
}

/** Most pool peers and model names sent, and the longest model name: Portal keeps no more. */
const POOL_PEERS_MAX = 64;
const POOL_MODELS_MAX = 200;
const POOL_MODEL_NAME_MAX = 160;

/** The report as it goes on the wire. A name too long to keep is left out, since a cut one names nothing. */
function describeAiPool({ peers, models, speed }: HubPoolReport): CheckInAiPool {
  const wire: CheckInAiPool = {
    peers: peers.slice(0, POOL_PEERS_MAX).map(({ deviceId, status, reason }) => ({ device_id: deviceId, status, ...(reason && { reason }) })),
  };
  if (models) {
    wire.models = models.filter((name) => name.length <= POOL_MODEL_NAME_MAX).slice(0, POOL_MODELS_MAX);
  }
  // A rate under a tenth of a token a second rounds to none, which is not a speed.
  if (speed && speed.tokensPerSec > 0 && speed.model.length <= POOL_MODEL_NAME_MAX) {
    wire.speed = { model: speed.model, tokens_per_sec: speed.tokensPerSec };
  }
  return wire;
}

/** Longest CPU or GPU name sent; Portal keeps no more. Names longer than this are vendor noise. */
const RESOURCE_NAME_MAX = 120;

/**
 * The reading as it goes on the wire, or `undefined` when no part of it is worth sending.
 *
 * Each part stands alone and is dropped alone: a load that is not a number, a disk with no size or a
 * GPU with no name says nothing, and a figure out of range is pulled into range instead of passed on
 * (a used figure above its total is the total). Figures are rounded to what a meter can show.
 */
function describeHostResources(resources: HostResources | null | undefined): CheckInHostResources | undefined {
  if (!resources) {
    return undefined;
  }

  const wire: CheckInHostResources = {};

  const cpu = resources.cpu;
  if (cpu && isFiniteNumber(cpu.loadPercent) && isFiniteNumber(cpu.cores) && cpu.cores >= 1) {
    const model = cpu.model?.trim().slice(0, RESOURCE_NAME_MAX);
    wire.cpu = { load_percent: Math.round(clamp(cpu.loadPercent, 0, 100)), cores: Math.round(cpu.cores), ...(model ? { model } : {}) };
  }

  const storage = resources.storage;
  if (storage && isFiniteNumber(storage.totalGb) && storage.totalGb > 0 && isFiniteNumber(storage.usedGb)) {
    wire.storage = { used_gb: roundTenth(clamp(storage.usedGb, 0, storage.totalGb)), total_gb: roundTenth(storage.totalGb) };
  }

  const gpu = resources.gpu;
  if (gpu === null) {
    wire.gpu = null;
  } else if (gpu) {
    const name = gpu.name?.trim().slice(0, RESOURCE_NAME_MAX);
    if (name) {
      const totalMb = isFiniteNumber(gpu.memoryTotalMb) && gpu.memoryTotalMb > 0 ? Math.round(gpu.memoryTotalMb) : undefined;
      const usedMb = totalMb !== undefined && isFiniteNumber(gpu.memoryUsedMb) ? Math.round(clamp(gpu.memoryUsedMb, 0, totalMb)) : undefined;
      wire.gpu = {
        name,
        ...(totalMb === undefined ? {} : { memory_total_mb: totalMb }),
        ...(usedMb === undefined ? {} : { memory_used_mb: usedMb }),
        unified_memory: gpu.unifiedMemory === true,
      };
    }
  }

  return Object.keys(wire).length > 0 ? wire : undefined;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}

function roundTenth(value: number): number {
  return Math.round(value * 10) / 10;
}
