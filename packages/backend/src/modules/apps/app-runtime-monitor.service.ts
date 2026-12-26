import { LoggerService } from '@/core/logger/logger.service';
import { withTimeout } from '@/common/helpers/with-timeout';
import { ConfigurationService } from '@/core/config/configuration.service';
import { Injectable, NotFoundException, OnModuleDestroy, OnModuleInit, Optional } from '@nestjs/common';
import { parseInstalledComposeJson } from '@ci-hub/common/schemas';
import type { AppUrn } from '@ci-hub/common/types';
import type { App } from '@/core/database/drizzle/types';
import si from 'systeminformation';
import { AppFilesManager } from './app-files-manager';
import { type AppReadiness, normalizeReadinessBody, unknownReadiness } from './app-readiness.helpers';
import { type AppPortProbeResult, probeAppPort } from './app-port-probe';
import { AppsRepository } from './apps.repository';
import { AppsService } from './apps.service';
import { valuesOfAppEnv } from '../env/compose-env-text';
import { EnvUtils } from '../env/env.utils';
import { DockerReadFacade, type AppContainerRuntimeStats } from '../docker/docker-read.facade';
import { HostTelemetryService } from '../system/host-telemetry.service';
import type { PoolContainerRollup, PoolContainerSampler } from '@/common/helpers/hub-pool';
import { HardwareInspectorService } from '@/modules/inference/hardware-inspector.service';
import { type GpuProcessSampleSource, GpuProcessSamplerService } from '@/modules/inference/gpu-process-sampler.service';
import { parseDbTimestampMs } from '@/common/helpers/db-timestamp';
import { mergeArchitectureOverrides } from '@/common/helpers/compose-helpers';
import { HUB_RUNTIME_URN } from './constants';

const HIGH_CPU_THRESHOLD_PERCENT = 90;
const HIGH_CPU_SAMPLE_COUNT = 3;
const MONITOR_INTERVAL_MS = 60_000;
/**
 * How long CPU must stay at or above the threshold to count as sustained: the span three of the
 * monitor's own one-minute samples cover. The app page's 15 s poll and other readers add samples in
 * between, so counting samples alone let a burst right after a start read as sustained in seconds.
 */
const SUSTAINED_HIGH_CPU_MS = (HIGH_CPU_SAMPLE_COUNT - 1) * MONITOR_INTERVAL_MS;
/** Caps the samples kept per app when several pages poll at once. */
const MAX_RUNTIME_SAMPLES = 120;
const MONITOR_HISTORY_LIMIT = 24;
const SNAPSHOT_CACHE_TTL_MS = 30_000;
const SNAPSHOT_COLLECTION_DEADLINE_MS = 30_000;
const PROCESS_SCAN_TIMEOUT_MS = 3_000;
const STOPPING_GRACE_MS = 30_000;
const AVAILABILITY_PROBE_CACHE_TTL_MS = 60_000;
/** The same budget `apps.service.ts` gives a probe of an app's public route. */
const LOCAL_APP_PROBE_TIMEOUT_MS = 5_000;
/**
 * Upstream Hermes's own dashboard probe uses 1 s, and the first authenticated call on a cold
 * gateway can exceed it; 2 s tolerates that without letting one slow app hold the tick.
 */
const READINESS_PROBE_TIMEOUT_MS = 2_000;
/**
 * How old the last successful sample may be and still be published to pool peers.
 *
 * Two monitor intervals: one missed tick is a slow Docker call, two is a monitor that has stopped
 * producing. Past it {@link AppRuntimeMonitorService.containerRollup} returns `null` and the pool
 * omits the key, because a figure that old is not "what this box is running", it is what it was
 * running. Deliberately keyed off MONITOR_INTERVAL_MS — the thing that actually refreshes the
 * sample — and not off the pool's own inventory TTL, which governs a different cache entirely.
 */
const CONTAINER_ROLLUP_MAX_AGE_MS = 2 * MONITOR_INTERVAL_MS;
/**
 * Marks the synthetic entry {@link AppRuntimeMonitorService.collectHubRuntimeHealth} adds for the
 * backend's own Node process on a Hub that is not itself containerised. It is a process, not a
 * container, so anything counting containers must exclude it.
 */
const PROCESS_RUNTIME_ID_PREFIX = 'pid:';

type RuntimeSample = {
  sampledAtMs: number;
  cpuPercent: number;
  responsive: boolean;
};

type AvailabilityProbeCacheEntry = {
  sampledAtMs: number;
  responsive: boolean;
  reason: string | null;
};

/** One run of an app: the row as its last start, stop, restart, update or reset wrote it, and the containers seen since. */
type AppRun = {
  rowKey: string;
  containerIds: Set<string>;
};

export type AppRuntimeHealth = {
  appUrn: string;
  appName: string;
  status: string;
  cpuPercent: number;
  memoryUsageBytes: number;
  memoryLimitBytes: number;
  highCpu: boolean;
  sustainedHighCpu: boolean;
  responsive: boolean;
  degraded: boolean;
  forceStopEligible: boolean;
  reason: string | null;
  cpuLimit: string | null;
  usesDefaultCpuLimit: boolean;
  sampledAt: string;
  containers: AppContainerRuntimeStats[];
  /**
   * VRAM held by this workload's own containers, summed, in MB — real per-process data (see
   * `gpu-process-sampler.service.ts`), attributed by container via `docker top` (see
   * `DockerReadFacade.mapPidsToContainers`). `null`, never `0`: the underlying tools are a
   * presence list, not a per-container gauge, so there is no way to positively confirm "measured
   * and definitely zero" — `null` covers both "nothing found for this workload" and "the sampler
   * had no source at all", which look identical from here either way. Whether a source existed
   * is on the snapshot as {@link AppRuntimeMonitorSnapshot.gpuVramSource}, once per tick rather
   * than once per row. Compute UTILIZATION per workload is not represented anywhere — see
   * `workload-coverage.tsx`.
   */
  gpuVramMb: number | null;
  /**
   * What the app's own readiness endpoint said this sample (`hub_integration.readiness`,
   * CI-Hub#1556): per-subsystem checks the Hub has no other view of, such as whether the model
   * endpoint it handed out is reachable from inside the agent. `null` when the app declares no
   * endpoint, or is not `running` so nothing was probed — the badge is hidden, not "unknown".
   * A probe that ran but produced nothing readable is `status: 'unknown'`, never `degraded`.
   */
  readiness: AppReadiness | null;
};

export type AppRuntimeHistoryPoint = {
  appUrn: string;
  appName: string;
  status: string;
  cpuPercent: number;
  memoryUsageBytes: number;
  containerCount: number;
  /** Same field, same `null`-means-nothing-found rule, as {@link AppRuntimeHealth.gpuVramMb}. */
  gpuVramMb: number | null;
};

export type AppRuntimeHistorySample = {
  sampledAt: string;
  apps: AppRuntimeHistoryPoint[];
};

/** GPU VRAM this sample found but could not attribute to any tracked workload — see {@link AppRuntimeMonitorService.attributeGpuVram}. */
export type UnattributedGpuProcess = {
  processName: string;
  vramMb: number;
};

export type AppRuntimeMonitorSnapshot = {
  sampledAt: string;
  apps: AppRuntimeHealth[];
  history: AppRuntimeHistorySample[];
  /**
   * GPU VRAM held by processes this sample found but could not match to any tracked workload's
   * containers — a bare host process (Ollama, normally: it runs outside Docker on this fleet, see
   * `packages/backend/src/modules/inference/backends/ollama-host-bridge.ts`) most commonly, or a
   * container started outside this Hub's own compose projects. `null` when the GPU sampler found
   * nothing unattributed this tick — including when it did not run at all.
   */
  unattributedGpu: UnattributedGpuProcess[] | null;
  /**
   * Where this tick's per-process VRAM came from: the host probe file, the vendor tool run by
   * this process, or `absent` — nothing on this node could answer, so every `gpuVramMb` above is
   * `null` for want of a measurement rather than for want of a workload. `null` only on the empty
   * snapshot, when the collection itself did not happen. A client must read `absent` as "not
   * measured" rather than as "nothing holds VRAM".
   */
  gpuVramSource: GpuProcessSampleSource | 'absent' | null;
};

/**
 * Whether the samples, oldest first, end in a run of high CPU that has lasted {@link SUSTAINED_HIGH_CPU_MS}
 * over at least {@link HIGH_CPU_SAMPLE_COUNT} samples. The run starts after the newest sample below the
 * threshold, so a single low sample starts the count again.
 */
function isSustainedHighCpu(samples: readonly RuntimeSample[]): boolean {
  const newest = samples.at(-1);
  if (!newest) {
    return false;
  }
  let streakStartMs = newest.sampledAtMs;
  let streakLength = 0;
  for (let index = samples.length - 1; index >= 0; index--) {
    const sample = samples[index];
    if (!sample || sample.cpuPercent < HIGH_CPU_THRESHOLD_PERCENT) {
      break;
    }
    streakStartMs = sample.sampledAtMs;
    streakLength++;
  }
  return streakLength >= HIGH_CPU_SAMPLE_COUNT && newest.sampledAtMs - streakStartMs >= SUSTAINED_HIGH_CPU_MS;
}

@Injectable()
export class AppRuntimeMonitorService implements OnModuleInit, OnModuleDestroy, PoolContainerSampler {
  private readonly samples = new Map<string, RuntimeSample[]>();
  private readonly availabilityProbeCache = new Map<string, AvailabilityProbeCacheEntry>();
  /** The probe running for each app and the run it was started for. A concurrent caller joins it instead of dialling again. */
  private readonly availabilityProbeInFlight = new Map<string, { run: AppRun | undefined; probe: Promise<AvailabilityProbeCacheEntry> }>();
  /** What each This Machine Only app's own port did last time, and at which address. See `probeLocalApp`. */
  private readonly lastLocalPortProbe = new Map<string, { address: string; result: AppPortProbeResult }>();
  /** Which run of each app the samples and the cached probe verdict above belong to (see {@link startNewRunIfChanged}). */
  private readonly runs = new Map<string, AppRun>();
  /** Apps already warned about a readiness `service` their compose does not declare — once, not every tick. */
  private readonly readinessServiceWarned = new Set<string>();
  private readonly history: AppRuntimeHistorySample[] = [];
  private intervalHandle: NodeJS.Timeout | null = null;
  private latestSnapshot: AppRuntimeMonitorSnapshot | null = null;
  private latestSnapshotAtMs = 0;
  private summaryInFlight = false;
  /** The collection currently running, which every concurrent caller joins — see {@link collectRuntimeMonitorSnapshot}. */
  private collectionInFlight: Promise<AppRuntimeMonitorSnapshot> | null = null;

  constructor(
    private readonly logger: LoggerService,
    private readonly config: ConfigurationService,
    private readonly appsRepository: AppsRepository,
    private readonly appsService: AppsService,
    private readonly dockerReadFacade: DockerReadFacade,
    private readonly hardwareInspector: HardwareInspectorService,
    private readonly gpuSampler: GpuProcessSamplerService,
    private readonly appFilesManager: AppFilesManager,
    private readonly envUtils: EnvUtils,
    @Optional() private readonly telemetry?: HostTelemetryService,
  ) {}

  onModuleInit() {
    void this.hydrateHistoryFromDatabase()
      .then(() => this.collectRuntimeMonitorSnapshot(true))
      .catch((error) => {
        this.logger.warn(`App runtime monitor warmup failed: ${error instanceof Error ? error.message : String(error)}`);
      });

    this.intervalHandle = setInterval(() => {
      if (this.summaryInFlight) {
        return;
      }

      this.summaryInFlight = true;
      void this.logRuntimeSummary().finally(() => {
        this.summaryInFlight = false;
      });
    }, MONITOR_INTERVAL_MS);
  }

  onModuleDestroy() {
    if (this.intervalHandle) {
      clearInterval(this.intervalHandle);
      this.intervalHandle = null;
    }
  }

  async getRuntimeMonitorSnapshot(): Promise<AppRuntimeMonitorSnapshot> {
    await this.hydrateHistoryFromDatabase();
    return this.collectRuntimeMonitorSnapshot();
  }

  /**
   * The last collected sample reduced to counts and totals, for the Hub pool's capability payload,
   * or `null` when there is nothing recent enough to publish.
   *
   * Cache-only and synchronous, and that is the whole point: this answers every paired peer's 30s
   * health poll, which runs under a 15s budget, and three overruns mark a healthy node
   * `unreachable`. {@link getRuntimeMonitorSnapshot} is not usable there — it awaits a database
   * hydrate and then, on a cold cache, a full Docker fan-out bounded at 30s. So this reads only
   * what the {@link MONITOR_INTERVAL_MS} timer has already collected and never probes anything.
   *
   * Reading a sampled value is a feature here rather than a compromise: peers poll every 30s and
   * the monitor samples every 60s, so a rollup is at most one sampling cycle behind, which is the
   * right resolution for "how loaded is that box" and costs the poll path nothing.
   *
   * `null` — never zeros — for every way this can fail to know, and each one is a real state:
   *   - nothing sampled yet (the warmup after boot has not finished)
   *   - the last sample is older than {@link CONTAINER_ROLLUP_MAX_AGE_MS}, so collection is failing
   *
   * Judged on `latestSnapshot.sampledAt`, which is stamped only where a collection SUCCEEDED, and
   * pointedly not on `latestSnapshotAtMs`, which `collectRuntimeMonitorSnapshot` bumps on the
   * failure path while handing back old data — that field would report an hour-dead Docker as
   * current. `latestSnapshot` itself is never assigned from `emptySnapshot()`, so a total failure
   * with no prior sample stays `null` here instead of arriving as a believable "0 containers".
   */
  /**
   * Whether the most recent collection actually READ Docker, as opposed to completing without
   * having reached it.
   *
   * {@link collectHubRuntimeHealth} catches every Docker error and returns `null`, which the
   * collector cannot tell from "this Hub has no containerised entity". On a node with no
   * non-missing apps there is no second Docker call left to throw, so a collection with Docker
   * flat on its back still stamps a fresh `sampledAt` and an empty `apps` array — and a rollup
   * taken from it would publish `running: 0, total: 0` to every peer as a MEASUREMENT.
   *
   * That is the one encoding this payload may never produce for an unknown, so the rollup is
   * withheld unless this says the sample was genuinely observed.
   */
  private lastCollectionObservedDocker = false;

  containerRollup(now: number = Date.now()): PoolContainerRollup | null {
    const snapshot = this.latestSnapshot;
    if (!snapshot) {
      return null;
    }

    // A snapshot that exists but was never actually read off Docker is not a zero, it is a blank.
    // A snapshot that exists but was never actually read off Docker is not a zero, it is a blank.
    if (!this.lastCollectionObservedDocker) {
      return null;
    }

    const sampledAtMs = Date.parse(snapshot.sampledAt);
    if (!Number.isFinite(sampledAtMs) || now - sampledAtMs > CONTAINER_ROLLUP_MAX_AGE_MS) {
      return null;
    }

    // Leaf containers, not the per-app aggregates: the Hub entity folds the synthetic Node-process
    // entry into its own cpuPercent, so summing app totals would count a process the container
    // count excludes and put the two halves of this payload on different populations.
    const containers = snapshot.apps
      .flatMap((app) => app.containers)
      .filter((container) => !container.containerId.startsWith(PROCESS_RUNTIME_ID_PREFIX));
    const running = containers.filter((container) => container.state === 'running').length;

    return {
      running,
      // Everything that exists and is not running. Docker's state enum is wider than two values, so
      // this bucket also holds `paused`, `created` and `restarting`; that is stated on
      // `PoolContainerRollup` and is what keeps `running + stopped === total` true.
      stopped: containers.length - running,
      total: containers.length,
      cpuPercent: Number(containers.reduce((sum, container) => sum + container.cpuPercent, 0).toFixed(2)),
      memoryBytes: containers.reduce((sum, container) => sum + container.memoryUsageBytes, 0),
    };
  }

  private emptySnapshot(): AppRuntimeMonitorSnapshot {
    return {
      sampledAt: new Date().toISOString(),
      apps: [],
      history: [...this.history],
      unattributedGpu: null,
      gpuVramSource: null,
    };
  }

  /**
   * The cached snapshot, or a fresh one — and ONE fresh one however many callers ask at once.
   *
   * The 60s timer and a dashboard GET both land here, and a cold collection is seconds of Docker
   * fan-out (3.4s measured on core-2). With nothing coalescing them, a GET arriving while the timer's
   * collection was still running found the cache stale and started its own, and each appended a
   * history sample: core-2 served samples at 18:00:49.803 and 18:00:50.491. The page charts history
   * by index, so those two were drawn a full slot apart, and with a dashboard open the history filled
   * with irregular near-duplicates that shortened its 24-sample window. Joining the running collection
   * also halves the Docker load at exactly the moment it is already busy.
   *
   * `force` still joins: a forced caller wants a sample newer than the cache, and one already being
   * taken is exactly that.
   */
  private collectRuntimeMonitorSnapshot(force = false): Promise<AppRuntimeMonitorSnapshot> {
    if (!force && this.latestSnapshot && Date.now() - this.latestSnapshotAtMs < SNAPSHOT_CACHE_TTL_MS) {
      return Promise.resolve(this.latestSnapshot);
    }
    if (this.collectionInFlight) {
      return this.collectionInFlight;
    }

    const collection = this.collectWithDeadline().finally(() => {
      this.collectionInFlight = null;
    });
    this.collectionInFlight = collection;
    return collection;
  }

  private async collectWithDeadline(): Promise<AppRuntimeMonitorSnapshot> {
    try {
      return await withTimeout(
        this.collectRuntimeMonitorSnapshotInner(),
        SNAPSHOT_COLLECTION_DEADLINE_MS,
        'App runtime monitor snapshot collection timed out',
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.logger.warn(`App runtime monitor snapshot failed: ${message}`);
      if (this.latestSnapshot) {
        this.latestSnapshotAtMs = Date.now();
        return this.latestSnapshot;
      }
      return this.emptySnapshot();
    }
  }

  private async collectRuntimeMonitorSnapshotInner(): Promise<AppRuntimeMonitorSnapshot> {
    const sampledAt = new Date().toISOString();
    const apps = await this.appsRepository.getApps();
    this.forgetRemovedApps(new Set(apps.map((app) => `${app.appName}:${app.appStoreSlug}`)));
    const snapshots = await Promise.all(apps.filter((app) => app.status !== 'missing').map((app) => this.collectAppRuntimeHealthForApp(app)));
    const hubRuntime = await this.collectHubRuntimeHealth(sampledAt);
    const entities = hubRuntime ? [...snapshots, hubRuntime] : snapshots;

    const gpu = await this.attributeGpuVram(entities);
    for (const entity of entities) {
      entity.gpuVramMb = gpu.byAppUrn.get(entity.appUrn) ?? null;
    }

    const historySample: AppRuntimeHistorySample = {
      sampledAt,
      apps: entities.map((app) => ({
        appUrn: app.appUrn,
        appName: app.appName,
        status: app.status,
        cpuPercent: app.cpuPercent,
        memoryUsageBytes: app.memoryUsageBytes,
        containerCount: app.containers.length,
        gpuVramMb: app.gpuVramMb,
      })),
    };

    this.history.push(historySample);
    while (this.history.length > MONITOR_HISTORY_LIMIT) {
      this.history.shift();
    }

    void this.telemetry?.recordRuntimeApps(sampledAt, historySample.apps);

    this.latestSnapshot = {
      sampledAt,
      apps: entities.sort((a, b) => b.cpuPercent - a.cpuPercent || a.appName.localeCompare(b.appName)),
      history: [...this.history],
      unattributedGpu: gpu.unattributed.length > 0 ? gpu.unattributed : null,
      gpuVramSource: gpu.source ?? 'absent',
    };
    this.latestSnapshotAtMs = Date.now();
    return this.latestSnapshot;
  }

  /**
   * Sums real per-process GPU VRAM (see `gpu-process-sampler.service.ts`) onto whichever tracked
   * workload owns the container holding it, via `docker top`-based PID attribution (see
   * `DockerReadFacade.mapPidsToContainers`). Never throws: a GPU-sampling failure must not take
   * down CPU/memory monitoring it rides alongside on the same 60s tick, so every entity simply
   * gets no GPU figure this round, same as a host with no source at all — and `source` says
   * which of the two it was.
   *
   * PIDs match across the two sources by construction: the host probe writes host-namespace
   * PIDs, and `docker top` over the mounted socket reports host-namespace PIDs too.
   */
  private async attributeGpuVram(
    entities: AppRuntimeHealth[],
  ): Promise<{ byAppUrn: Map<string, number>; unattributed: UnattributedGpuProcess[]; source: GpuProcessSampleSource | null }> {
    const byAppUrn = new Map<string, number>();
    const unattributed: UnattributedGpuProcess[] = [];
    let source: GpuProcessSampleSource | null = null;
    try {
      const hardware = await this.hardwareInspector.getProfile();
      const observation = await this.gpuSampler.observeVramByProcess(hardware.gpu?.vendor);
      // Recorded before the early return: a source that answered "nothing holds VRAM" is still a
      // source, and the difference between that and "no source" is what the dashboard reports.
      source = observation.source;
      const samples = observation.samples;
      if (samples.length === 0) {
        return { byAppUrn, unattributed, source };
      }

      const pidToContainer = await this.dockerReadFacade.mapPidsToContainers(samples.map((sample) => sample.pid));
      const containerNameToAppUrn = new Map<string, string>();
      for (const entity of entities) {
        for (const container of entity.containers) {
          containerNameToAppUrn.set(container.name, entity.appUrn);
        }
      }

      for (const sample of samples) {
        const containerName = pidToContainer.get(sample.pid);
        const appUrn = containerName ? containerNameToAppUrn.get(containerName) : undefined;
        if (appUrn) {
          byAppUrn.set(appUrn, (byAppUrn.get(appUrn) ?? 0) + sample.vramMb);
        } else {
          unattributed.push({ processName: sample.processName, vramMb: sample.vramMb });
        }
      }
    } catch (error) {
      this.logger.warn(`GPU VRAM attribution failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    return { byAppUrn, unattributed, source };
  }

  private async collectHubRuntimeHealth(sampledAt: string): Promise<AppRuntimeHealth | null> {
    try {
      const hubContainers = await this.dockerReadFacade.getHubRuntimeStats();
      // Reached Docker and got an answer. Set HERE, on the call itself, rather than at the end of
      // the collection: everything after this is arithmetic, and a later unrelated throw must not
      // retract a read that genuinely happened.
      this.lastCollectionObservedDocker = true;
      const backendProcess = this.isCurrentProcessRepresentedByHubContainers(hubContainers)
        ? null
        : await withTimeout(
            si.processes().then((processList) => processList.list.find((entry) => entry.pid === process.pid)),
            PROCESS_SCAN_TIMEOUT_MS,
            'Process scan timed out',
          ).catch((error) => {
            this.logger.warn(`Skipping backend process metrics: ${error instanceof Error ? error.message : String(error)}`);
            return undefined;
          });
      if (!backendProcess && hubContainers.length === 0) {
        return null;
      }

      const processRuntime: AppContainerRuntimeStats[] = backendProcess
        ? [
            {
              containerId: `${PROCESS_RUNTIME_ID_PREFIX}${process.pid}`,
              name: 'backend-api',
              state: backendProcess.state || 'running',
              status: 'Node process',
              health: null,
              exitCode: null,
              cpuPercent: Number((backendProcess.cpu ?? 0).toFixed(2)),
              memoryUsageBytes: Math.max(Math.round((backendProcess.memRss ?? 0) * 1024), 0),
              memoryLimitBytes: 0,
            },
          ]
        : [];

      const containers = [...hubContainers, ...processRuntime];
      const cpuPercent = Number(containers.reduce((sum, container) => sum + container.cpuPercent, 0).toFixed(2));
      const memoryUsageBytes = containers.reduce((sum, container) => sum + container.memoryUsageBytes, 0);
      const memoryLimitBytes = containers.reduce((sum, container) => sum + container.memoryLimitBytes, 0);
      const recentSamples = this.rememberSample(HUB_RUNTIME_URN, {
        sampledAtMs: Date.now(),
        cpuPercent,
        responsive: true,
      });
      const sustainedHighCpu = isSustainedHighCpu(recentSamples);

      return {
        appUrn: HUB_RUNTIME_URN,
        appName: 'CI Hub',
        status: 'running',
        cpuPercent,
        memoryUsageBytes,
        memoryLimitBytes,
        highCpu: cpuPercent >= HIGH_CPU_THRESHOLD_PERCENT,
        sustainedHighCpu,
        responsive: true,
        degraded: false,
        forceStopEligible: false,
        reason: null,
        cpuLimit: null,
        usesDefaultCpuLimit: false,
        sampledAt,
        containers,
        // Overwritten right after `entities` is assembled, by `attributeGpuVram` — see
        // `collectRuntimeMonitorSnapshotInner`. Every constructor here starts `null` because GPU
        // attribution needs the full entity list (to match container names) and so can only run
        // once, after every entity already exists.
        gpuVramMb: null,
        readiness: null,
      };
    } catch (error) {
      // Records that this collection did NOT reach Docker. Without it the empty result below is
      // indistinguishable from a genuinely idle box — see `lastCollectionObservedDocker`.
      this.lastCollectionObservedDocker = false;
      this.logger.warn(`Failed to collect Hub runtime metrics: ${error instanceof Error ? error.message : String(error)}`);
      return null;
    }
  }

  private isCurrentProcessRepresentedByHubContainers(containers: AppContainerRuntimeStats[]): boolean {
    const hostname = process.env.HOSTNAME?.trim().toLowerCase();
    if (!hostname) {
      return false;
    }

    return containers.some((container) => {
      const containerId = container.containerId.toLowerCase();
      const containerName = container.name.toLowerCase();
      return containerId === hostname || containerId.startsWith(hostname) || containerName === hostname;
    });
  }

  async getAppRuntimeHealth(appUrn: AppUrn): Promise<AppRuntimeHealth> {
    const app = await this.appsRepository.getAppByUrn(appUrn);
    if (!app) {
      throw new NotFoundException(`App ${appUrn} not found`);
    }

    return this.collectAppRuntimeHealthForApp(app);
  }

  /** Keeps the samples that can still decide {@link isSustainedHighCpu}: the window, and one monitor interval before it. */
  private rememberSample(appUrn: string, sample: RuntimeSample) {
    const existing = this.samples.get(appUrn) ?? [];
    const keepFromMs = sample.sampledAtMs - SUSTAINED_HIGH_CPU_MS - MONITOR_INTERVAL_MS;
    const next = [...existing, sample].filter((entry) => entry.sampledAtMs >= keepFromMs).slice(-MAX_RUNTIME_SAMPLES);
    this.samples.set(appUrn, next);
    return next;
  }

  private getCachedAvailabilityProbe(appUrn: string): AvailabilityProbeCacheEntry | null {
    const cached = this.availabilityProbeCache.get(appUrn);
    if (!cached) {
      return null;
    }

    if (Date.now() - cached.sampledAtMs > AVAILABILITY_PROBE_CACHE_TTL_MS) {
      this.availabilityProbeCache.delete(appUrn);
      return null;
    }

    return cached;
  }

  private async getAvailabilityForSuspiciousApp(app: App, appUrn: AppUrn): Promise<AvailabilityProbeCacheEntry> {
    const cached = this.getCachedAvailabilityProbe(appUrn);
    if (cached) {
      return cached;
    }

    // The 60 s tick, the detail page's poll and a Force stop request can all miss the cache at once.
    // They share one dial, because each silent dial of a hung app also takes a slot in its accept queue.
    const run = this.runs.get(appUrn);
    const inFlight = this.availabilityProbeInFlight.get(appUrn);
    if (inFlight && inFlight.run === run) {
      return inFlight.probe;
    }
    if (inFlight) {
      // A dial for the run before this one is still open. This run's dial waits for it to end rather
      // than open a second connection beside it, then asks afresh: that dial's verdict isn't kept.
      const askAgain = () => this.getAvailabilityForSuspiciousApp(app, appUrn);
      return inFlight.probe.then(askAgain, askAgain);
    }

    // A verdict for a run that ended while it was being taken describes processes that are gone.
    const probe = this.probeAvailability(app, appUrn, run)
      .then((nextEntry) => {
        if (this.runs.get(appUrn) === run) {
          this.availabilityProbeCache.set(appUrn, nextEntry);
        }
        return nextEntry;
      })
      .finally(() => {
        if (this.availabilityProbeInFlight.get(appUrn)?.probe === probe) {
          this.availabilityProbeInFlight.delete(appUrn);
        }
      });
    this.availabilityProbeInFlight.set(appUrn, { run, probe });
    return probe;
  }

  private async probeAvailability(app: App, appUrn: AppUrn, run: AppRun | undefined): Promise<AvailabilityProbeCacheEntry> {
    // `checkAppAvailability` reports a This Machine Only app as available without contacting it, which
    // made such an app responsive whatever it did. It is asked at its own port instead.
    const localVerdict = (app.exposureMode || 'local') === 'local' ? await this.probeLocalApp(appUrn, run) : null;
    return localVerdict ?? (await this.probeAppRoute(appUrn));
  }

  private async probeAppRoute(appUrn: AppUrn): Promise<AvailabilityProbeCacheEntry> {
    const availability = await this.appsService.checkAppAvailability(appUrn);
    // The probe reads the app's public route. A verdict read from an answer that came back through the
    // tunnel (a Cloudflare error, the Hub's "is starting" page, the app's own 5xx) arrived in time, and
    // says as much about the tunnel or a model still loading as about a hung app. Only a probe that got
    // no answer at all counts against the app here. A Tailscale refusal is answered before any probe is
    // made, so it says nothing about the app either (#2273).
    const responsive = availability.available || availability.reason === 'CLOUDFLARE' || availability.reason === 'TAILSCALE_REFUSED';
    return {
      sampledAtMs: Date.now(),
      responsive,
      reason: responsive ? null : availability.detail || availability.errorCode || 'App availability probe failed',
    };
  }

  /**
   * Asks a This Machine Only app's main container directly, at its address on the Hub's app network
   * and the port its compose gives the main service, which is what the host port forwards to. Dialling
   * the host port would miss apps whose port stays on loopback, as the Hub's own container can't
   * reach the host's loopback. Only a connection the app took and never answered counts against it,
   * which is the rule the proxied routes follow: an app that answers while it is busy is doing its
   * work, not hanging. Null when the probe can't tell (no main service port, no address on the
   * network, no route to it). The route verdict then decides as before.
   */
  private async probeLocalApp(appUrn: AppUrn, run: AppRun | undefined): Promise<AvailabilityProbeCacheEntry | null> {
    try {
      const services = await this.readComposeServices(appUrn);
      if (!services) {
        return null;
      }
      const main = services.find((entry) => entry.isMain) ?? (services.length === 1 ? services[0] : undefined);
      const port = Number(main?.internalPort);
      if (!main || !Number.isInteger(port) || port < 1 || port > 65535) {
        return null;
      }

      const address = await this.dockerReadFacade.getServiceAddressOnAppNetwork(appUrn, main.name);
      if (!address) {
        return null;
      }

      const probed = await probeAppPort(address, port, LOCAL_APP_PROBE_TIMEOUT_MS);
      // A listener that never accepts keeps every connection an earlier probe left in its queue. Once the
      // queue is full the kernel drops new connection attempts, so the next dial never opens. At the same
      // address right after a silent dial, that is the same hung app and not a lost route.
      const previous = this.lastLocalPortProbe.get(appUrn);
      const queueFull = probed === 'unreachable' && previous?.address === address && previous.result === 'silent';
      const result = queueFull ? 'silent' : probed;
      if (this.runs.get(appUrn) === run) {
        this.lastLocalPortProbe.set(appUrn, { address, result });
      }

      const sampledAtMs = Date.now();
      switch (result) {
        case 'silent':
          return {
            sampledAtMs,
            responsive: false,
            reason: queueFull
              ? `The app stopped taking connections on port ${port} after leaving earlier ones unanswered.`
              : `The app accepted a connection on port ${port} but did not answer within ${LOCAL_APP_PROBE_TIMEOUT_MS / 1000} seconds.`,
          };
        // A port nobody listens on yet is an app still starting (loading a model, running migrations)
        // as often as a dead one. A proxied route gets the Hub's "is starting" page in that case,
        // which doesn't count against the app either.
        case 'answered':
        case 'refused':
          return { sampledAtMs, responsive: true, reason: null };
        default:
          return null;
      }
    } catch (error) {
      this.logger.debug(`Local availability probe for ${appUrn} failed: ${error instanceof Error ? error.message : String(error)}`);
      return null;
    }
  }

  /**
   * Forgets the CPU samples, the cached probe verdict and the last port result an app gathered in
   * an earlier run. Every start, stop, restart, update or reset writes the
   * app's row, which moves `updatedAt`, and a recreated container has a new id; either one means the
   * samples and the verdict describe processes that are gone. Kept, they let an app that was fixed
   * and started again inside the probe cache's minute keep the "degraded" verdict and Force Stop,
   * and a newly broken one keep the healthy verdict.
   *
   * Only a container id the run hasn't seen starts a new one. A container can drop out of a single
   * sample (`getAppRuntimeStats` skips one whose inspect timed out, which a busy host makes more
   * likely), and that must not reset "sustained" for a hung app.
   */
  private startNewRunIfChanged(appUrn: string, app: App, containers: AppContainerRuntimeStats[]) {
    const rowKey = `${app.status}|${app.updatedAt}`;
    const containerIds = containers.map((container) => container.containerId);
    const current = this.runs.get(appUrn);
    if (current?.rowKey === rowKey && containerIds.every((id) => current.containerIds.has(id))) {
      return;
    }

    this.runs.set(appUrn, { rowKey, containerIds: new Set(containerIds) });
    if (current) {
      // A probe still dialling for the old run is left to finish: its verdict isn't kept, and the new
      // run's first dial waits for it (see getAvailabilityForSuspiciousApp).
      this.samples.delete(appUrn);
      this.availabilityProbeCache.delete(appUrn);
      this.lastLocalPortProbe.delete(appUrn);
    }
  }

  /** Drops what the monitor holds for apps that are no longer installed, so the per-app maps don't grow with every uninstall. */
  private forgetRemovedApps(installedAppUrns: ReadonlySet<string>) {
    const perApp: Map<string, unknown>[] = [
      this.samples,
      this.availabilityProbeCache,
      this.availabilityProbeInFlight,
      this.lastLocalPortProbe,
      this.runs,
    ];
    for (const map of perApp) {
      for (const appUrn of map.keys()) {
        if (appUrn !== HUB_RUNTIME_URN && !installedAppUrns.has(appUrn)) {
          map.delete(appUrn);
        }
      }
    }
  }

  private async collectAppRuntimeHealthForApp(app: App): Promise<AppRuntimeHealth> {
    const appUrn = `${app.appName}:${app.appStoreSlug}` as AppUrn;

    const sampledAt = new Date().toISOString();
    const containers = await this.dockerReadFacade.getAppRuntimeStats(appUrn);
    this.startNewRunIfChanged(appUrn, app, containers);
    const cpuPercent = Number(containers.reduce((sum, container) => sum + container.cpuPercent, 0).toFixed(2));
    const memoryUsageBytes = containers.reduce((sum, container) => sum + container.memoryUsageBytes, 0);
    const memoryLimitBytes = containers.reduce((sum, container) => sum + container.memoryLimitBytes, 0);
    const healthUnhealthy = containers.some((container) => container.health === 'unhealthy');
    const highCpu = cpuPercent >= HIGH_CPU_THRESHOLD_PERCENT;

    let responsive = true;
    let reason: string | null = null;

    const shouldProbeAvailability =
      (app.status === 'running' || app.status === 'restarting') && (highCpu || healthUnhealthy || app.status === 'restarting');

    if (shouldProbeAvailability) {
      const availability = await this.getAvailabilityForSuspiciousApp(app, appUrn);
      responsive = availability.responsive;
      reason = availability.reason;
    } else if (app.status === 'stopping' && containers.some((container) => container.state === 'running')) {
      const updatedAtMs = app.updatedAt ? parseDbTimestampMs(app.updatedAt) : 0;
      const stopTimedOut = updatedAtMs > 0 && Date.now() - updatedAtMs >= STOPPING_GRACE_MS;
      responsive = !stopTimedOut;
      reason = stopTimedOut ? 'App stop exceeded the graceful timeout window' : null;
    }

    if (healthUnhealthy) {
      responsive = false;
      reason = reason || 'One or more containers are unhealthy';
    }

    const recentSamples = this.rememberSample(appUrn, {
      sampledAtMs: Date.now(),
      cpuPercent,
      responsive,
    });
    const sustainedHighCpu = isSustainedHighCpu(recentSamples);
    const degraded = sustainedHighCpu && !responsive;

    // Only a running app is asked: a stopped or restarting one has nothing to say about its
    // subsystems, and an `unknown` badge on it would read as a fault.
    const readiness = app.status === 'running' ? await this.probeReadiness(appUrn, sampledAt) : null;

    const appCpuLimit = typeof app.config?.cpuLimit === 'string' && app.config.cpuLimit.trim() ? app.config.cpuLimit.trim() : null;
    const defaultCpuLimit =
      typeof (this.config.get('userSettings') as Record<string, unknown>).defaultAppCpuLimit === 'string'
        ? ((this.config.get('userSettings') as Record<string, unknown>).defaultAppCpuLimit as string).trim() || null
        : null;

    return {
      appUrn,
      appName: app.appName,
      status: app.status,
      cpuPercent,
      memoryUsageBytes,
      memoryLimitBytes,
      highCpu,
      sustainedHighCpu,
      responsive,
      degraded,
      forceStopEligible: degraded && highCpu,
      reason,
      cpuLimit: appCpuLimit ?? defaultCpuLimit,
      usesDefaultCpuLimit: !appCpuLimit && Boolean(defaultCpuLimit),
      sampledAt,
      containers,
      // See the identical comment in `collectHubRuntimeHealth` — filled in by `attributeGpuVram`.
      gpuVramMb: null,
      readiness,
    };
  }

  /**
   * Dials the app's declared readiness endpoint the way `agent-notify.service.ts` dials its
   * wake hook: `http://<compose service>:<port><path>` on the shared network, with the bearer
   * read from the app's generated env when the manifest names one. `null` when the app declares
   * no endpoint; `unknown` for every way the probe can fail (see `AppReadiness.status`).
   *
   * The bearer is the app's own API key (`APP_SEED` for Hermes). It goes into the header and
   * nowhere else: no log line here carries the URL's response body, the header, or the env.
   * And it only ever goes to the app's own containers: `service` is checked against the app's
   * installed compose before anything is dialled, because marketplace manifests are not all
   * first-party and a bare hostname here would otherwise hand this app's key to whatever it
   * named — another app on the shared network, `host.docker.internal`, or the internet.
   */
  private async probeReadiness(appUrn: AppUrn, sampledAt: string): Promise<AppReadiness | null> {
    // Never throws: an unreadable manifest is `null` from `getInstalledAppInfo`, and no endpoint.
    const descriptor = (await this.appFilesManager.getInstalledAppInfo(appUrn))?.hub_integration?.readiness;
    if (!descriptor) {
      return null;
    }

    try {
      if (!(await this.isOwnComposeService(appUrn, descriptor.service))) {
        if (!this.readinessServiceWarned.has(appUrn)) {
          this.readinessServiceWarned.add(appUrn);
          this.logger.warn(
            `Readiness probe for ${appUrn} skipped: "${descriptor.service}" is not a service in this app's docker-compose.json, so it will not be dialled`,
          );
        }
        return unknownReadiness(sampledAt);
      }
      // A later reinstall or edit may break it again; warn again then.
      this.readinessServiceWarned.delete(appUrn);

      // The service's address on the app's own network, not its name: another app could answer for the
      // name, and this request carries the app's bearer (see `mainServiceAddressOf`).
      const address = await this.dockerReadFacade.getServiceAddressOnAppNetwork(appUrn, descriptor.service);
      if (!address) {
        return unknownReadiness(sampledAt);
      }
      const url = `http://${address}:${descriptor.port}${descriptor.path}`;
      const headers: Record<string, string> = { Accept: 'application/json' };
      if (descriptor.bearer_env) {
        const appEnv = await this.appFilesManager.getAppEnv(appUrn);
        const bearer = valuesOfAppEnv(this.envUtils.envStringToMap(appEnv.content)).get(descriptor.bearer_env);
        if (bearer) {
          headers.Authorization = `Bearer ${bearer}`;
        } else {
          // Still worth asking: the endpoint may answer unauthenticated, and a 401 reads as
          // `unknown` below either way.
          this.logger.debug(`Readiness probe for ${appUrn}: ${descriptor.bearer_env} is not in the app env; probing without a bearer`);
        }
      }

      const response = await fetch(url, { headers, signal: AbortSignal.timeout(READINESS_PROBE_TIMEOUT_MS) });
      if (!response.ok) {
        this.logger.debug(`Readiness probe for ${appUrn} returned ${response.status} from ${url}`);
        return unknownReadiness(sampledAt);
      }
      return normalizeReadinessBody(await response.json(), sampledAt);
    } catch (error) {
      // Everything from an unparseable compose or app env to a timeout or a non-JSON body lands
      // here, and stays inside this one app's sample: a throw would fail the whole tick's
      // `Promise.all`. An unreadable compose in particular means "not proven to be this app's
      // service", which is the no-fetch branch above, not a reason to dial anyway.
      // Debug, not warn: this runs every tick and every detail-page poll, and a gateway that is
      // down for a while must not fill the log. The badge says `unknown`; that is the signal.
      this.logger.debug(`Readiness probe for ${appUrn} failed: ${error instanceof Error ? error.message : String(error)}`);
      return unknownReadiness(sampledAt);
    }
  }

  /**
   * Whether `service` is one of the services in this app's installed docker-compose.json — the
   * same compose `agent-notify.service.ts` reads to find the main service. Missing or malformed
   * compose is `false` (or a throw the caller treats as `false`): the check exists to prove the
   * target is this app's own container, and "could not read the compose" is not that proof.
   */
  private async isOwnComposeService(appUrn: AppUrn, service: string): Promise<boolean> {
    return (await this.readComposeServices(appUrn))?.some((entry) => entry.name === service) ?? false;
  }

  /**
   * The services of the app's installed docker-compose.json with this Hub's architecture overrides
   * applied, as `compose-preparation.ts` runs them, or null when there is none. Throws when it
   * doesn't parse.
   */
  private async readComposeServices(appUrn: AppUrn) {
    const composeJson = await this.appFilesManager.getDockerComposeJson(appUrn);
    if (!composeJson.content) {
      return null;
    }
    const { services, overrides } = parseInstalledComposeJson(composeJson.content);
    return mergeArchitectureOverrides(services, overrides, this.config.get('architecture'));
  }

  private async hydrateHistoryFromDatabase() {
    if (!this.telemetry || this.history.length > 0) {
      return;
    }
    try {
      const stored = await this.telemetry.getRuntimeHistory(MONITOR_HISTORY_LIMIT);
      for (const sample of stored) {
        this.history.push({ sampledAt: sample.sampledAt, apps: sample.apps });
      }
    } catch (error) {
      this.logger.warn(`App runtime monitor history hydrate failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private async logRuntimeSummary() {
    try {
      const { apps } = await this.collectRuntimeMonitorSnapshot();
      const activeApps = apps.filter((app) => app.status === 'running' || app.status === 'stopping' || app.cpuPercent > 0);
      if (activeApps.length === 0) {
        return;
      }

      const topSummary = activeApps
        .slice(0, 5)
        .map((app) => `${app.appName} ${app.cpuPercent.toFixed(1)}% CPU`)
        .join(', ');
      this.logger.info(`[AppMonitor] CPU summary: ${topSummary}`);

      // Once a tick, by check name only: the names are the app's subsystem vocabulary, while a
      // check's `detail` is free text the app chose and belongs on the page, not in the log.
      for (const app of activeApps) {
        if (app.readiness?.status !== 'degraded') {
          continue;
        }
        const failing = Object.entries(app.readiness.checks)
          .filter(([, check]) => check.status !== 'ok')
          .map(([name]) => name);
        this.logger.warn(`[AppMonitor] ${app.appName} (${app.appUrn}) reports readiness degraded: ${failing.join(', ') || 'no failing check named'}`);
      }

      const degradedApps = activeApps.filter((app) => app.degraded);
      for (const degradedApp of degradedApps) {
        this.logger.warn(
          `[AppMonitor] Hub degraded by ${degradedApp.appName} (${degradedApp.appUrn}): ${degradedApp.cpuPercent.toFixed(1)}% CPU, ${degradedApp.reason ?? 'app unresponsive'}`,
        );
        void this.telemetry?.recordEvent('warn', 'app-monitor', `Hub degraded by ${degradedApp.appName}`, {
          appUrn: degradedApp.appUrn,
          cpuPercent: degradedApp.cpuPercent,
          reason: degradedApp.reason,
        });
      }
    } catch (error) {
      this.logger.warn(`App runtime monitor summary failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}
