import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { abortError, isAbortError, throwIfAborted } from '@/common/abort';
import { getAppDataHostPath, resolveAppDataHostRoot } from '@/common/helpers/app-data-path.helper';
import { createAppUrn, extractAppUrn } from '@/common/helpers/app-helpers';
import { securityGrantsFor } from '@/modules/apps/security-grants';
import { firstLinkOnTheWay, NestedBindMountsError, parseComposeConfigBindMounts, segmentsInside } from './bind-mount-guard';
import {
  DEFAULT_APP_COMPOSE_INACTIVITY_TIMEOUT_MS,
  DEFAULT_APP_COMPOSE_TIMEOUT_MINUTES,
  DEFAULT_APP_IMAGE_PULL_FIRST_EVENT_TIMEOUT_MS,
  DEFAULT_APP_IMAGE_PULL_INACTIVITY_TIMEOUT_MS,
  DEFAULT_APP_IMAGE_PULL_TIMEOUT_MINUTES,
  DEFAULT_HUB_CONTAINER_NAME,
  HUB_CONTAINER_NAMES,
  HUB_MANAGED_LABEL,
  HUB_NETWORK_NAMES,
  LEGACY_HUB_CONTAINER_NAME,
  LEGACY_HUB_MANAGED_LABEL,
  appUrnFromLabels,
  hubContainerName,
} from '@/common/constants';
import { ConfigurationService } from '@/core/config/configuration.service';
import { FilesystemService } from '@/core/filesystem/filesystem.service';
import { LoggerService } from '@/core/logger/logger.service';
import { Injectable, InternalServerErrorException, Inject } from '@nestjs/common';
import type { AppCommandDeadline } from '@/common/helpers/app-command-deadline';
import { type DataProgressListener, type DataProgressSample, withDataProgress } from '@/common/helpers/data-progress';
import type { AppUrn } from '@ci-hub/common/types';
import type Dockerode from 'dockerode';
import { AppFilesManager } from '../apps/app-files-manager';
import { AppsRepository } from '../apps/apps.repository';
import { appIdOf } from '../apps/app-id.helpers';
import { collectComposeOverrideViolations, composeServiceLabels, describeComposeOverrideViolations } from '../apps/compose-override-sandbox';
import { APPLE_CONTAINER_ENGINE_NOTICE, isSocktainerVersion } from './container-engine';
import { DOCKERODE } from './constants';
import { ensureTunnelOrigin } from './tunnel-origin';
import { DockerReadFacade, type ManagedAppContainerVerification } from './docker-read.facade';
import {
  APP_CAME_UP_TIMING,
  APP_CAME_UP_TIMING_AFTER_UPDATE,
  AppCameUpWatch,
  type AppCameUpTiming,
  type AppContainerLook,
  describeAppServiceFailure,
} from './managed-app-containers';
import { appUrnLabelSets, listContainersMatchingAnyLabelSets, managedAppLabelSets } from './hub-container-query';
import { removeComposeProjectVolumes, removeContainers } from './app-container-removal';
import { appComposeEnvironment } from './app-compose-environment';
import { isForPlatform, parseComposeConfigImages } from './compose-config-images';
import { composeMaySignInToDockerHub, repairHubDockerConfig } from './docker-credential-helpers';
import { isDockerHubRateLimitError } from './docker-hub-rate-limit';
import {
  applyLayerEvent,
  type DockerPullLayerSnapshot,
  type DockerPullStage,
  imageSizeKnown,
  isDownloadPhase,
  isLayerEvent,
  shortLayerId,
  summarizePullLayers,
} from './pull-progress';
import { resolveEdgeHopAddress } from '../network/edge-hops';
import { traefikAddressOnAppSubnet } from '../network/app-network-addresses';
import {
  APP_LINK_NETWORK_PREFIX,
  DEFAULT_HUB_EDGE_TRAEFIK_IP,
  HUB_EDGE_NETWORK_NAME,
  TAILSCALE_SIDECAR_CONTAINER_NAME,
  TRAEFIK_CONTAINER_NAME,
} from '../network/network-constants';
import {
  type BindMountRef,
  bindSourceKey,
  describeNestedBindMounts,
  findNestedBindMounts,
  HUB_INFRASTRUCTURE_NETWORK_NAMES,
} from '@ci-hub/common/schemas';

export type { AppContainerRuntimeStats, AppNetworkTarget, ManagedAppContainerVerification } from './docker-read.facade';

/**
 * Where pre-update snapshots are written, under `<dataDir>/backups/`.
 *
 * Not `<dataDir>/snapshots`: the Hub's `/data` is root-owned in the image and only its subfolders are
 * mounted from the host (see docker-compose.prod.yml), so a Hub running as the host user on native
 * Linux could not create a new folder directly under it. `backups` is mounted everywhere and owned by
 * that user. The leading dot keeps the backup lister from reading it as an app store.
 */
export const PRE_UPDATE_SNAPSHOT_DIRNAME = '.pre-update-snapshots';

/**
 * Where the backup or the restore of app data the Hub cannot read is put together for the root helper,
 * under `<dataDir>/backups/` for the same reasons as {@link PRE_UPDATE_SNAPSHOT_DIRNAME}.
 */
export const BACKUP_STAGING_DIRNAME = '.backup-staging';

export interface PreUpdateVolumeSnapshotResult {
  appUrn: AppUrn;
  snapshotId: string;
  timestamp: string;
  /** The folder holding everything this snapshot wrote, so it can be removed as one. */
  snapshotBaseDir?: string;
  snapshotPath?: string;
  /**
   * The data folder was copied by a privileged helper because the Hub could not read it (a database's
   * files belong to the user its container ran as). The copy keeps those owners, so it is also restored
   * and removed through a helper, never by the Hub itself.
   */
  dataSnapshotCopiedAsRoot?: boolean;
  /** Snapshot of the app's installed dir (docker-compose.yml, config.json, etc.) as it stood before the update overwrote it. */
  appFilesSnapshotPath?: string;
  volumes: Array<{
    name?: string;
    type: 'bind' | 'volume';
    source: string;
    destination?: string;
    snapshotTarget?: string;
  }>;
  success: boolean;
  error?: string;
}

export interface ContainerHealthProbeDetail {
  id: string;
  name: string;
  /** The compose service the container belongs to, when it says so. */
  service?: string;
  status: string;
  state: string;
  healthStatus: string | null;
  hasHealthCheck: boolean;
  exitCode: number | null;
  failingStreak?: number;
  log?: string[];
}

export interface ContainerHealthProbeResult {
  ok: boolean;
  healthy: boolean;
  containers: ContainerHealthProbeDetail[];
  message: string;
  /** Set when the probe stopped because its `signal` was aborted, before it had an answer. */
  cancelled?: boolean;
}

const HUB_APP_NETWORK_GAP = 'Not attaching the Hub, Traefik and the VPN sidecar to app networks';
const HUB_APP_NETWORK_CONSEQUENCE =
  'An app is reachable only from the containers its compose file starts it with, so its services cannot resolve ci-hub and Traefik cannot route to it until the containers are recreated.';
const SHARED_NETWORK_GAP = 'Not taking app containers off the shared Hub network';
const SHARED_NETWORK_CONSEQUENCE = 'Each app leaves it at its next start, when its containers are recreated.';
/** What an app loses while one member is not on its network. */
const APP_NETWORK_MEMBER_CONSEQUENCE: Record<AppNetworkMember['role'], string> = {
  hub: `Services of the app cannot resolve ${DEFAULT_HUB_CONTAINER_NAME} until this succeeds.`,
  traefik: 'Traefik cannot route to the app until this succeeds.',
  vpn: 'The app is not reachable at its Private VPN address until this succeeds.',
};

/** How long {@link DockerService.removeAppLeftovers} gives the engine to finish a container create before it looks again. */
const APP_LEFTOVER_SETTLE_MS = 2_000;
/** How many times it waits and looks again before its last removal. */
const APP_LEFTOVER_LOOKS = 3;
/**
 * The most it may take, its waits included. The dockerode client has no timeout of its own. A cancel must still answer
 * when the engine stops answering. The waits come to 6 seconds; the rest is room for a slow engine.
 */
const APP_LEFTOVER_TIMEOUT_MS = 30_000;

// What Docker uses for a health check that leaves these unset.
const DOCKER_DEFAULT_HEALTH_INTERVAL_MS = 30_000;
const DOCKER_DEFAULT_HEALTH_TIMEOUT_MS = 30_000;
const DOCKER_DEFAULT_HEALTH_RETRIES = 3;
// The least and the most time a health probe that waits for `starting` containers gives one of them.
const HEALTH_STARTING_MIN_WAIT_MS = 2 * 60_000;
const HEALTH_STARTING_MAX_WAIT_MS = 15 * 60_000;

/**
 * How long a container may report `starting` before a health probe stops waiting for it.
 *
 * Docker counts no failed check during the health check's start period. After it, Docker reports the
 * container `unhealthy` only once `retries` checks in a row have failed. Each check starts an interval
 * after the one before it ended and may run for up to its timeout. Until then Docker says `starting`,
 * so an app that declares a start period of three minutes is not broken at ten seconds. The wait is
 * that start period plus `retries` times an interval and a timeout, at least two minutes (which is
 * what a health check without a start period gets) and at most fifteen.
 */
function healthStartingWaitMs(healthcheck: Dockerode.HealthConfig | undefined): number {
  // Docker reports these durations in nanoseconds; 0 means "use the default".
  const toMs = (ns: number | undefined) => (ns && ns > 0 ? ns / 1_000_000 : 0);
  const startPeriodMs = toMs(healthcheck?.StartPeriod);
  const intervalMs = toMs(healthcheck?.Interval) || DOCKER_DEFAULT_HEALTH_INTERVAL_MS;
  const timeoutMs = toMs(healthcheck?.Timeout) || DOCKER_DEFAULT_HEALTH_TIMEOUT_MS;
  const retries = healthcheck?.Retries && healthcheck.Retries > 0 ? healthcheck.Retries : DOCKER_DEFAULT_HEALTH_RETRIES;

  return Math.min(Math.max(startPeriodMs + retries * (intervalMs + timeoutMs), HEALTH_STARTING_MIN_WAIT_MS), HEALTH_STARTING_MAX_WAIT_MS);
}

/** Wait `ms`, or less when `signal` is aborted first. */
function pause(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener('abort', done, { once: true });
  });
}

const formatSeconds = (ms: number) => `${Math.round(ms / 100) / 10} s`;

/** Grace period between SIGTERM and SIGKILL for a canceled Compose child process. */
const COMPOSE_CANCEL_SIGKILL_GRACE_MS = 5_000;

/** The compose subcommands that download or run what an app's user config names, so it is checked first. */
const USER_CONFIG_COMPOSE_VERBS = new Set(['pull', 'up', 'create', 'run']);

/**
 * The compose subcommands that start containers. Docker sets up a container's bind mounts on every
 * start, following any symbolic link in their sources, so each of these re-checks them first
 * (`assertBindMountsSafe`).
 */
const CONTAINER_STARTING_COMPOSE_VERBS = new Set(['up', 'create', 'run', 'start', 'restart']);

/**
 * The compose subcommands that only need the containers an app already has. They run without a user config the app sandbox
 * refuses (`getBaseComposeArgsApp`).
 */
const EXISTING_CONTAINER_COMPOSE_VERBS = new Set(['stop', 'down', 'rm', 'port']);

/** Timezone files every app may mount read-only from the host; never another app's folder. */
const HOST_TIMEZONE_FILES = new Set(['/etc/localtime', '/etc/timezone']);

// Every privileged helper walks a whole data folder (a database, a media library): deleting, copying or
// archiving it. Uninstall, Reset, a restore and an update rollback all wait on one, so they get the same
// bound, which also covers pulling the helper image on a Hub that does not have it yet.
const PRIVILEGED_DATA_TIMEOUT_MS = 30 * 60_000;
// Checking that the helper image is there, or pulling it, before an app is stopped for a backup.
const PRIVILEGED_IMAGE_CHECK_TIMEOUT_MS = 120_000;
// `pre-update-<app>-<epoch ms>`, as createPreUpdateVolumeSnapshot names a snapshot.
const SNAPSHOT_ID_PATTERN = /^pre-update-[A-Za-z0-9][A-Za-z0-9._-]*-\d+$/;
// `backup-<app>-<epoch ms>`, as createBackupStagingDir names a staging folder.
const BACKUP_STAGING_ID_PATTERN = /^backup-[A-Za-z0-9][A-Za-z0-9._-]*-\d+$/;
// The reserved per-user store every custom app lives in (`RESERVED_APP_STORE_SLUGS`). Its leading `_` fails the
// segment pattern the privileged helpers apply, so it is accepted by name; no other store is.
const USER_APP_STORE_SLUG = '_user';
const isSafeSegment = (segment: string) => /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(segment);
const isSafeStoreSegment = (segment: string) => segment === USER_APP_STORE_SLUG || isSafeSegment(segment);

/** A folder under `backups/` that the privileged helpers may write one app's copy into and how its entries are named. */
type PrivilegedCopyArea = { dirname: string; idPattern: RegExp; tag: string };
const SNAPSHOT_AREA: PrivilegedCopyArea = { dirname: PRE_UPDATE_SNAPSHOT_DIRNAME, idPattern: SNAPSHOT_ID_PATTERN, tag: '[pre-update-snapshot]' };
const BACKUP_STAGING_AREA: PrivilegedCopyArea = { dirname: BACKUP_STAGING_DIRNAME, idPattern: BACKUP_STAGING_ID_PATTERN, tag: '[backup]' };

/**
 * Run as root over a restored data folder: device nodes, pipes and sockets go (the checks refuse them;
 * a device node owned by a user on the host opens a disk to that user), and setuid and setgid bits come
 * off files (an uploaded archive could otherwise plant a root-owned setuid program). Sets `status=1`
 * when a step fails.
 */
const STRIP_RESTORED_SPECIAL_FILES = [
  'find /x/app-data \\( -type b -o -type c -o -type p -o -type s \\) -delete || status=1',
  'find /x/app-data -type f \\( -perm -4000 -o -perm -2000 \\) -exec chmod ug-s {} + || status=1',
].join('; ');

/**
 * Run as root over an app's data folder with pairs of paths: renames each first to its second. An empty
 * folder in the way goes, as for a rename the Hub does itself. Anything else there ends the script, and
 * so does a path on another disk, where `mv` would copy and then delete.
 */
const RENAME_PAIRS_SCRIPT = [
  'set -e',
  'while [ $# -gt 1 ]; do',
  'mkdir -p "$(dirname "$2")"',
  'if [ -d "$2" ] && [ ! -L "$2" ]; then rmdir "$2"; fi',
  'if [ -e "$2" ] || [ -L "$2" ]; then exit 1; fi',
  '[ "$(stat -c %d "$1")" = "$(stat -c %d "$(dirname "$2")")" ]',
  'mv "$1" "$2"',
  'shift 2',
  'done',
].join('\n');

/** The image every privileged helper runs. */
const privilegedHelperImage = () => process.env.CI_HUB_CLEANUP_IMAGE || 'alpine:3.20';

/** A `docker` CLI call that ran past its time limit and was killed. */
class DockerCliTimeoutError extends Error {}

/**
 * Bounds `docker compose up <service>`.
 *
 * Compose can pull an image on demand according to `pull_policy`, so the limit
 * must accommodate a cold pull on a new host. Kill and retry a stalled pull
 * instead of blocking provisioning indefinitely. Cached images start without a
 * registry request and remain well below this limit.
 */
const COMPOSE_UP_TIMEOUT_MS = 300_000;
/** Allows one retry after the bounded `up` process stalls or fails. */
const COMPOSE_OP_MAX_ATTEMPTS = 2;
/** Unblocks the caller if a child remains after the SIGKILL grace period. */
const PROCESS_EXIT_BACKSTOP_MS = 5_000;

/** Returns whether Docker failed because the container network endpoint is stale. */
/**
 * When `ensureTraefikRunning` tries to start a stopped Traefik: at once, then on a backoff to about a
 * quarter of an hour, for a data folder that is mounted at login or by hand after Docker started.
 */
const TRAEFIK_START_RETRY_DELAYS_MS: readonly number[] = [0, 2_000, 5_000, 10_000, 30_000, ...Array<number>(14).fill(60_000)];

function isStaleContainerNetworkError(error: unknown): boolean {
  const msg = error instanceof Error ? error.message : String(error);
  return /network .+ not found/i.test(msg) || /failed to set up container networking/i.test(msg);
}

/**
 * Neither `docker compose` nor the standalone `docker-compose` binary runs, so a Hub stack service
 * can be neither created nor brought back to its compose definition.
 */
export class ComposeCliUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ComposeCliUnavailableError';
  }
}

/**
 * The operator-facing text for {@link ComposeCliUnavailableError}.
 *
 * It names the symptom operators actually search for. A docker CLI without the compose plugin
 * parses `compose` as an unknown command and rejects the first flag after it, so the Hub logged
 * `docker compose up cloudflared failed (exit 125): unknown flag: --env-file` on beta-ms-a2 and
 * beta-red (2026-09-17), which reads like a Hub argument bug rather than a missing plugin.
 */
export function describeComposeCliUnavailable(input: { service: string; pluginDetail: string; standaloneDetail: string }): string {
  return (
    `Cannot start ${input.service}: no Docker Compose CLI works in this Hub. ` +
    `"docker compose version" failed (${input.pluginDetail}) and "docker-compose version" failed (${input.standaloneDetail}). ` +
    'A docker CLI without the compose plugin rejects every compose flag, which is what "unknown flag: --env-file" means. ' +
    'Install the Docker Compose v2 plugin where the Hub runs (the Hub image ships it at /usr/local/libexec/docker/cli-plugins/docker-compose), then restart the Hub.'
  );
}

interface DockerPullProgressDetail {
  current?: number;
  total?: number;
  /** Set when the counts are not bytes, such as `s` while the containerd store extracts. */
  units?: string;
}

interface DockerPullProgressEventMessage {
  id?: string;
  status?: string;
  progressDetail?: DockerPullProgressDetail;
  /** Set on the line that ends a pull Docker gave up on after it had opened the stream. */
  error?: string;
}

/** How often a running pull logs where its layers are, so a stalled one shows in the log. */
const PULL_STATUS_LOG_INTERVAL_MS = 30_000;

const secondsSince = (startedAt: number) => `${((Date.now() - startedAt) / 1000).toFixed(1)}s`;
const megabytes = (bytes: number) => (bytes / (1024 * 1024)).toFixed(1);
const imagePullError = (image: string, error: unknown) =>
  new Error(`Failed to pull image ${image}: ${error instanceof Error ? error.message : String(error)}`);

export interface DockerPullProgressEvent {
  activeImage: string;
  completedBytes: number;
  totalBytes: number;
  /**
   * Whether `totalBytes` is final. It is not while some layer has neither reported its size nor
   * had one read from the manifest. A total shown then only grows (CI-Hub#2177).
   */
  totalBytesKnown: boolean;
  completedImages: number;
  totalImages: number;
  stage: DockerPullStage;
}

/** The slice of a Docker network listing this Hub needs to join or leave an app network. */
interface AppProjectNetwork {
  Id?: string;
  Name?: string;
  Labels?: Record<string, string> | null;
}

/** A container the Hub joins to every app network, with the networks it is on now. */
interface AppNetworkMember {
  name: string;
  role: 'hub' | 'traefik' | 'vpn';
  aliases: string[];
  networks: Set<string>;
}

/** The file a root helper keeps its progress in, as `<bytes done> <bytes it has to do>`. */
const HELPER_PROGRESS_FILE = 'progress';
/** The folder for it where a helper's output folder is not otherwise writable: the extract of a restore. */
const HELPER_PROGRESS_DIRNAME = 'progress-out';

/**
 * Shell that sets `$c` to the first child of the process in `$pid`, if it has one yet: the gzip a
 * `tar -z` starts. From the kernel's list of children where it keeps one, else from every process's parent.
 */
const FIND_COMPRESSOR =
  'c=$(cut -d" " -f1 "/proc/$pid/task/$pid/children" 2>/dev/null); if [ -z "$c" ]; then for s in /proc/[0-9]*/stat; do read -r p _ _ pp _ < "$s" 2>/dev/null && [ "$pp" = "$pid" ] && c=$p && break; done; fi';

/**
 * Shell that follows the tar in `$pid` from the background, writing how much has passed through it to
 * `file` every couple of seconds. It ends with the tar, and nothing it does can fail the helper's own work.
 * Replaced whole each time, so the Hub never reads half a line. Ends in `&`: the caller's `wait` follows.
 *
 * `reader` is whose count to give. A tar that unpacks reads what gzip hands it, so its own count is the
 * data. A tar that archives reads the files themselves, and the kernel's count of that is no measure:
 * on the Hub's own computer it ran at twice the data for files read from disk and once for files
 * already in memory, so a backup's figure reached its total halfway through and stood there. The gzip
 * it starts reads only what tar hands it, which is the data and tar's headers.
 */
const followTarProgress = (file: string, total: string, reader: 'tar' | 'compressor' = 'tar') => {
  const measure =
    reader === 'tar'
      ? 'r=$(sed -n "s/^rchar: //p" "/proc/$pid/io" 2>/dev/null) || r=""'
      : `[ -n "$c" ] || { ${FIND_COMPRESSOR}; }; r=""; if [ -n "$c" ]; then r=$(sed -n "s/^rchar: //p" "/proc/$c/io" 2>/dev/null) || r=""; fi`;

  return `( ${reader === 'tar' ? '' : 'c=""; '}while kill -0 "$pid" 2>/dev/null; do ${measure}; if [ -n "$r" ]; then echo "$r ${total}" > "${file}.tmp" && mv -f "${file}.tmp" "${file}"; fi; sleep 2; done ) >/dev/null 2>&1 &`;
};

/** What a root helper last wrote with {@link followTarProgress}, `null` until it has written anything. */
const readHelperProgress = async (file: string): Promise<DataProgressSample | null> => {
  const text = await fs.promises.readFile(file, 'utf8').catch(() => null);
  const match = text === null ? null : /^(\d+) (\d+)\s*$/.exec(text);

  if (!match) return null;

  const totalBytes = Number(match[2]);

  return { doneBytes: Number(match[1]), ...(totalBytes > 0 ? { totalBytes } : {}) };
};

@Injectable()
export class DockerService {
  /** Whether the engine is Apple container, once probed. Fixed for the process: DOCKERODE is built once. */
  private appleContainerEngine: boolean | undefined;
  private readonly appNetworkListeners = new Set<(appUrn: AppUrn | null) => Promise<void> | void>();
  /** Gaps already warned about, so a periodic caller logs each once. */
  private readonly warnedAppleContainerGaps = new Set<string>();

  constructor(
    private readonly logger: LoggerService,
    private readonly config: ConfigurationService,
    private readonly appFilesManager: AppFilesManager,
    private readonly filesystem: FilesystemService,
    private readonly appsRepository: AppsRepository,
    @Inject(DOCKERODE) private readonly docker: Dockerode,
    private readonly dockerReadFacade: DockerReadFacade,
  ) {}

  /**
   * Derives the Docker Compose project name for an app URN.
   *
   * @param appUrn App URN, such as `my-app:store`.
   * @returns Project name used for labels and `docker compose --project-name`.
   */
  private getComposeProjectName(appUrn: AppUrn): string {
    return this.dockerReadFacade.getComposeProjectName(appUrn);
  }

  /**
   * Returns whether a Docker API error indicates a missing resource.
   *
   * @param error Error from Dockerode or command execution.
   */
  private isResourceMissingError(error: unknown): boolean {
    if (!(error instanceof Error)) {
      return false;
    }

    const message = error.message.toLowerCase();
    return message.includes('no such') || message.includes('not found') || message.includes('404');
  }

  /**
   * Returns whether a Docker API error indicates active resource references.
   *
   * @param error Error from Dockerode or command execution.
   */
  private isResourceInUseError(error: unknown): boolean {
    if (!(error instanceof Error)) {
      return false;
    }

    const message = error.message.toLowerCase();
    return message.includes('is being used') || message.includes('in use') || message.includes('has active endpoints');
  }

  /**
   * Whether Docker refused to remove an image because something still holds it: a container that uses it, or
   * another tag of the same image (`must be forced`). Removal is never forced, so these are the refusals to expect.
   *
   * @param error Error from Dockerode.
   */
  private isImageHeldError(error: unknown): boolean {
    if (this.isResourceInUseError(error)) {
      return true;
    }

    return error instanceof Error && /conflict|must be forced/i.test(error.message);
  }

  public getAppRuntimeStats(...args: Parameters<DockerReadFacade['getAppRuntimeStats']>) {
    return this.dockerReadFacade.getAppRuntimeStats(...args);
  }

  public getHubRuntimeStats(...args: Parameters<DockerReadFacade['getHubRuntimeStats']>) {
    return this.dockerReadFacade.getHubRuntimeStats(...args);
  }

  public getAppNetworkTarget(...args: Parameters<DockerReadFacade['getAppNetworkTarget']>) {
    return this.dockerReadFacade.getAppNetworkTarget(...args);
  }

  public getServiceAddressOnAppNetwork(...args: Parameters<DockerReadFacade['getServiceAddressOnAppNetwork']>) {
    return this.dockerReadFacade.getServiceAddressOnAppNetwork(...args);
  }

  public isContainerRunning(...args: Parameters<DockerReadFacade['isContainerRunning']>) {
    return this.dockerReadFacade.isContainerRunning(...args);
  }

  public getRoutedContainerNames(...args: Parameters<DockerReadFacade['getRoutedContainerNames']>) {
    return this.dockerReadFacade.getRoutedContainerNames(...args);
  }

  public diagnoseAppContainers(...args: Parameters<DockerReadFacade['diagnoseAppContainers']>) {
    return this.dockerReadFacade.diagnoseAppContainers(...args);
  }

  public async forceStopApp(appUrn: AppUrn, graceSeconds = 10): Promise<{ stopped: string[]; killed: string[] }> {
    const projectName = this.getComposeProjectName(appUrn);
    const containers = await this.docker.listContainers({
      all: true,
      filters: { label: [`com.docker.compose.project=${projectName}`] },
    });

    const stopped: string[] = [];
    const killed: string[] = [];

    for (const container of containers) {
      const dockerContainer = this.docker.getContainer(container.Id);
      const name = container.Names?.[0]?.replace(/^\//, '') || container.Id.slice(0, 12);

      if (container.State !== 'running') {
        continue;
      }

      try {
        await dockerContainer.stop({ t: graceSeconds });
        stopped.push(name);
      } catch (error) {
        this.logger.warn(`Graceful stop failed for ${name} (${appUrn}), escalating to kill: ${error}`);
        await dockerContainer.kill().catch((killError) => {
          throw new Error(`Failed to kill container ${name}: ${killError instanceof Error ? killError.message : String(killError)}`);
        });
        killed.push(name);
      }
    }

    return { stopped, killed };
  }

  /**
   * Takes an app's containers down by their labels, its compose project's and the Hub's app label,
   * and with `removeVolumes` its compose project's volumes too: what `compose down` (with `-v`) does,
   * for when compose has nothing to run from. Compose runs from the app's folder, so once that folder
   * is gone `down` fails while the containers go on running. Returns the names of the containers
   * removed and of the volumes Docker kept because another container still uses them. Throws when
   * Docker keeps any container, or a volume for another reason.
   */
  public async removeAppContainersByLabel(
    appUrn: AppUrn,
    options: { removeVolumes?: boolean } = {},
  ): Promise<{ containers: string[]; volumesInUse: string[] }> {
    const projectName = this.getComposeProjectName(appUrn);
    const containers = await listContainersMatchingAnyLabelSets(this.docker, [
      [`com.docker.compose.project=${projectName}`],
      ...appUrnLabelSets(appUrn),
    ]);
    const removed = await removeContainers(this.docker, containers, { removeAnonymousVolumes: options.removeVolumes });
    if (!options.removeVolumes) {
      return { containers: removed, volumesInUse: [] };
    }
    const volumes = await removeComposeProjectVolumes(this.docker, projectName);
    if (volumes.removed.length > 0) {
      this.logger.info(`Removed the volumes of ${appUrn} by their labels: ${volumes.removed.join(', ')}`);
    }
    if (volumes.inUse.length > 0) {
      this.logger.warn(`Docker kept the volumes of ${appUrn} that another container still uses: ${volumes.inUse.join(', ')}`);
    }
    return { containers: removed, volumesInUse: volumes.inUse };
  }

  /**
   * Removes the images an uninstalled app brought onto this computer, and the images its own compose build made.
   *
   * `appImageIds` are the IDs an install, an update, a start or a restart recorded when it brought the image in for
   * this app, or for an app that handed it over on its way out (`AppFilesManager.readPulledImages`). Nothing else is
   * removed: an image that was on the computer before any app stays. Removal is never forced, so Docker refuses an image
   * that a container, running or stopped, still uses. Missing or held images do not fail the uninstall.
   *
   * ⚠ DOCKER DOES NOT REFUSE ONE TAG. Removing by ID takes an image with a single tag and its digest names. It asks
   * nothing about that tag. Store apps pin `name:tag@digest`, which leaves no tag at all, so `docker pull name:tag` by
   * hand after the install gives the image a tag the app never asked for. So a recorded image with a tag that isn't in
   * `appImageTags` stays. So does one whose tags can't be read.
   *
   * @param appUrn App URN being uninstalled.
   * @param appImageIds Image IDs the app's installs, updates, starts and restarts brought in for it and handed-over ones.
   * @param appImageTags The tags those images had when they arrived.
   */
  public async removeAppImages(appUrn: AppUrn, appImageIds: string[] = [], appImageTags: string[] = []): Promise<void> {
    const projectName = this.getComposeProjectName(appUrn);

    const labeledImages = await this.docker.listImages({ filters: { label: [`com.docker.compose.project=${projectName}`] } }).catch((error) => {
      this.logger.warn(`Failed to list labeled images for ${appUrn}: ${error}`);
      return [];
    });

    const builtImageIds = labeledImages.map((image) => image.Id).filter(Boolean);
    const ownTags = new Set(appImageTags);
    const recordedImageIds: string[] = [];
    for (const imageId of new Set(appImageIds)) {
      try {
        const otherTags = (await this.imageTagsLocally(imageId)).filter((tag) => !ownTags.has(tag));
        if (otherTags.length === 0) {
          recordedImageIds.push(imageId);
        } else if (!builtImageIds.includes(imageId)) {
          this.logger.warn(`Keeping image ${imageId} (${appUrn}): it has a tag this app did not bring in (${otherTags.join(', ')})`);
        }
      } catch (error) {
        if (!this.isResourceMissingError(error)) {
          this.logger.warn(`Keeping image ${imageId} (${appUrn}): could not read its tags: ${error}`);
        }
      }
    }

    // The app's recorded pulls and its own compose builds. Never forced: an image another container uses stays.
    const imageIds = new Set<string>([...recordedImageIds, ...builtImageIds]);

    for (const imageId of imageIds) {
      try {
        await this.docker.getImage(imageId).remove();
      } catch (error) {
        // Missing or held images must not block the remaining uninstall cleanup.
        if (this.isResourceMissingError(error) || this.isImageHeldError(error)) {
          this.logger.warn(`Skipping image removal for ${imageId} (${appUrn}): ${error}`);
          continue;
        }

        this.logger.warn(`Failed to remove image ${imageId} for ${appUrn}: ${error}`);
      }
    }
  }

  /**
   * Removes app-owned Docker networks that remain after Compose teardown.
   *
   * Preserve the shared Companion Hub network and external Compose networks to
   * protect infrastructure and user-managed resources. Missing or in-use network
   * errors remain nonfatal.
   *
   * @param appUrn App URN being uninstalled.
   */
  public async removeAppNetworks(appUrn: AppUrn): Promise<void> {
    // The Hub joins each app network so every container can resolve `ci-hub`. That endpoint keeps
    // the network alive through `compose down`, so drop it before deleting the network ourselves.
    await this.detachHubFromAppNetworks(appUrn);

    const projectName = this.getComposeProjectName(appUrn);

    const networks = await this.docker.listNetworks({ filters: { label: [`com.docker.compose.project=${projectName}`] } }).catch((error) => {
      this.logger.warn(`Failed to list networks for ${appUrn}: ${error}`);
      return [];
    });

    for (const network of networks) {
      const networkName = network.Name;
      // Preserve the shared Hub network during app-specific teardown.
      if (!networkName || HUB_NETWORK_NAMES.includes(networkName as (typeof HUB_NETWORK_NAMES)[number])) {
        continue;
      }

      const isExternal = network.Labels?.['com.docker.compose.network.external'] === 'true';
      // Preserve external networks because users or the host manage them.
      if (isExternal) {
        continue;
      }

      try {
        await this.docker.getNetwork(network.Id).remove();
      } catch (error) {
        if (this.isResourceMissingError(error) || this.isResourceInUseError(error)) {
          this.logger.warn(`Skipping network removal for ${networkName} (${appUrn}): ${error}`);
          continue;
        }

        this.logger.warn(`Failed to remove network ${networkName} for ${appUrn}: ${error}`);
      }
    }
  }

  /**
   * Removes the containers of an app's Compose project that are still on the engine after `compose down`. With
   * `volumes` it removes the project's volumes too.
   *
   * Killing `compose up` stops the client, not the engine. A container create it had already sent finishes after
   * `down` has listed the project. `down` misses that container. The volume it mounts stays with it.
   *
   * Containers go in every state, with their anonymous volumes. The project's volumes go only with `volumes`: the
   * caller passes it when the app had none before.
   *
   * Every sweep waits {@link APP_LEFTOVER_SETTLE_MS} at least once, even when the first look finds nothing, since a
   * create still under way shows up only later. Each pass removes what the last look found, waits and looks again.
   * The sweep ends at the first empty look after a wait. After {@link APP_LEFTOVER_LOOKS} passes it removes what the
   * last look found and looks once more without waiting.
   *
   * The whole sweep stops after {@link APP_LEFTOVER_TIMEOUT_MS}, or sooner when `deadline` has less left. It then
   * removes nothing more: the app may be installing again by the time a hung engine answers.
   *
   * @returns The names of what the final look still lists. Throws when Docker cannot be asked or the time runs out.
   */
  public async removeAppLeftovers(
    appUrn: AppUrn,
    { volumes, deadline }: { volumes: boolean; deadline?: AppCommandDeadline },
  ): Promise<{ containers: string[]; volumes: string[] }> {
    if (deadline?.expired) {
      throw new Error(`no time left: its command has used up its ${deadline.describe()}`);
    }

    // One signal ends the Docker call or the wait under way. Docker drops the request. Every await below races the
    // signal too, so a call that ignores it cannot hold the sweep.
    const limitMs = deadline ? Math.min(APP_LEFTOVER_TIMEOUT_MS, deadline.remainingMs()) : APP_LEFTOVER_TIMEOUT_MS;
    const outOfTime = new Error(`Docker did not finish within ${Math.ceil(limitMs / 1000)} seconds`);
    const stop = new AbortController();
    const abortSignal = stop.signal;
    const timedOut = new Promise<never>((_, reject) => abortSignal.addEventListener('abort', () => reject(outOfTime), { once: true }));
    timedOut.catch(() => undefined);
    const inTime = <T>(work: Promise<T>): Promise<T> => Promise.race([work, timedOut]);
    const timer = globalThis.setTimeout(() => stop.abort(outOfTime), limitMs);
    timer.unref?.();

    const filters = { label: [`com.docker.compose.project=${this.getComposeProjectName(appUrn)}`] };
    const nameOf = (container: Dockerode.ContainerInfo) => container.Names?.[0]?.replace(/^\//, '') || container.Id.slice(0, 12);
    const look = async () => ({
      containers: await inTime(this.docker.listContainers({ all: true, filters, abortSignal })),
      volumes: volumes ? ((await inTime(this.docker.listVolumes({ filters, abortSignal }))).Volumes ?? []) : [],
    });
    const remove = async (found: Awaited<ReturnType<typeof look>>) => {
      // Containers first: a volume a container still mounts cannot be removed.
      for (const container of found.containers) {
        const name = nameOf(container);
        try {
          await inTime(this.docker.getContainer(container.Id).remove({ force: true, v: true, abortSignal }));
          this.logger.info(`Removed container ${name} (${container.State}) of ${appUrn}, left after compose down`);
        } catch (error) {
          if (abortSignal.aborted) throw outOfTime;
          if (!this.isResourceMissingError(error)) {
            this.logger.warn(`Could not remove container ${name} of ${appUrn}: ${error}`);
          }
        }
      }
      for (const volume of found.volumes) {
        try {
          await inTime(this.docker.getVolume(volume.Name).remove({ abortSignal }));
          this.logger.info(`Removed volume ${volume.Name} of ${appUrn}, left after compose down`);
        } catch (error) {
          if (abortSignal.aborted) throw outOfTime;
          if (!this.isResourceMissingError(error)) {
            this.logger.warn(`Could not remove volume ${volume.Name} of ${appUrn}: ${error}`);
          }
        }
      }
    };

    try {
      let left = await look();
      for (let pass = 0; pass < APP_LEFTOVER_LOOKS; pass++) {
        await remove(left);
        await inTime(new Promise((resolve) => globalThis.setTimeout(resolve, APP_LEFTOVER_SETTLE_MS)));
        left = await look();
        if (left.containers.length === 0 && left.volumes.length === 0) {
          return { containers: [], volumes: [] };
        }
      }

      // Nothing has tried to remove what the last look found yet.
      await remove(left);
      left = await look();
      return {
        containers: left.containers.map(nameOf),
        volumes: left.volumes.map((volume) => volume.Name),
      };
    } finally {
      globalThis.clearTimeout(timer);
    }
  }

  /**
   * Empties an app data directory through a short-lived root helper container.
   *
   * The non-root Hub process cannot delete files that an app created as root,
   * such as MinIO's `.minio.sys`. The root Docker daemon can remove those files
   * through a temporary container, after which the Hub removes the empty directory.
   *
   * The privileged deletion uses these safeguards:
   *
   * - Recompute the target from `appUrn` with {@link getAppDataHostPath}; never
   *   accept a caller-supplied path. Require the exact
   *   `{app-data-root}/{store}/{app}` structure with safe path segments.
   * - Bind-mount only that app's directory, never a parent containing sibling
   *   apps, and remove only its contents with `find -mindepth 1 -delete`.
   * - Use `--rm`, `--network none`, `--user 0:0`, argument arrays without a
   *   shell, and a hard timeout.
   *
   * @returns Whether the helper succeeded. A failure returns `false` so the
   * caller can provide a manual cleanup command.
   */
  public async removeAppDataDirAsRoot(appUrn: AppUrn, deadline?: AppCommandDeadline): Promise<boolean> {
    const config = this.config.getConfig();
    const inputs = {
      ciHubAppDataPath: process.env.CI_HUB_APP_DATA_PATH,
      appDataPath: config.userSettings.appDataPath,
      rootFolderHost: config.rootFolderHost,
    };

    let hostAppDataDir: string;
    let appDataRoot: string;
    try {
      hostAppDataDir = getAppDataHostPath(appUrn, inputs);
      appDataRoot = resolveAppDataHostRoot(inputs);
    } catch (err) {
      this.logger.error(`[app-data-cleanup] cannot resolve host app-data path for ${appUrn}: ${err instanceof Error ? err.message : String(err)}`);
      return false;
    }

    const { appName, appStoreId } = extractAppUrn(appUrn);
    const p = path.posix;
    const expected = p.join(appDataRoot, appStoreId, appName);

    // Require the exact `{app-data-root}/{store}/{app}` path to confine the
    // privileged deletion to one app directory.
    if (
      !isSafeStoreSegment(appStoreId) ||
      !isSafeSegment(appName) ||
      p.normalize(appDataRoot) === '/' ||
      p.normalize(hostAppDataDir) !== p.normalize(expected) ||
      p.basename(hostAppDataDir) !== appName ||
      p.basename(p.dirname(hostAppDataDir)) !== appStoreId ||
      hostAppDataDir.split('/').filter(Boolean).length < 3
    ) {
      this.logger.error(`[app-data-cleanup] refusing privileged delete for ${appUrn}: resolved path ${hostAppDataDir} failed validation`);
      return false;
    }

    // Mount only this app directory and preserve the mount point itself.
    return this.runPrivilegedSnapshotHelper(
      [`${hostAppDataDir}:/target:rw`],
      ['find', '/target', '-mindepth', '1', '-delete'],
      PRIVILEGED_DATA_TIMEOUT_MS,
      `emptying root-owned remnant in ${hostAppDataDir}`,
      '[app-data-cleanup]',
      deadline,
    );
  }

  /**
   * Empties an app's user config folder, `{ROOT_FOLDER_HOST}/user-config/{store}/{app}` on the host, through the
   * same root helper and with the same safeguards as {@link removeAppDataDirAsRoot}, for a file in it the Hub's
   * user cannot delete. The path is worked out from `appUrn` and the Hub's root folder on the host, never taken
   * from a caller.
   *
   * @returns Whether the helper succeeded.
   */
  public async removeUserConfigDirAsRoot(appUrn: AppUrn, deadline?: AppCommandDeadline): Promise<boolean> {
    const { rootFolderHost } = this.config.getConfig();
    const { appName, appStoreId } = extractAppUrn(appUrn);
    const p = path.posix;

    if (
      !rootFolderHost ||
      !p.isAbsolute(rootFolderHost) ||
      p.normalize(rootFolderHost) === '/' ||
      !isSafeStoreSegment(appStoreId) ||
      !isSafeSegment(appName)
    ) {
      this.logger.error(
        `[user-config-cleanup] refusing privileged delete for ${appUrn}: root folder ${rootFolderHost || 'unset'} or the app's name failed validation`,
      );
      return false;
    }

    // The Hub's own delete removes a link itself, but the helper's mount would follow one on the host and root
    // would empty its target. So root only ever gets a real folder.
    if (!(await this.appFilesManager.isUserConfigDirPlainFolder(appUrn))) {
      this.logger.error(
        `[user-config-cleanup] refusing privileged delete for ${appUrn}: its user config folder or its store's is a link, is not a folder or could not be checked`,
      );
      return false;
    }

    const hostUserConfigDir = p.join(rootFolderHost, 'user-config', appStoreId, appName);
    return this.runPrivilegedSnapshotHelper(
      [`${hostUserConfigDir}:/target:rw`],
      ['find', '/target', '-mindepth', '1', '-delete'],
      PRIVILEGED_DATA_TIMEOUT_MS,
      `emptying root-owned remnant in ${hostUserConfigDir}`,
      '[user-config-cleanup]',
      deadline,
    );
  }

  /**
   * Resolves the two host folders a privileged snapshot helper touches, refusing anything that is not
   * exactly `{app-data-root}/{store}/{app}` and `{root}/backups/.pre-update-snapshots/{store}/{app}/{snapshotId}`
   * (or `.backup-staging` for a backup's copy). Both are recomputed from the app URN and the id, never
   * taken from a caller. Every segment must be a plain name, so the helper can only ever read one
   * app's data and write one copy of it.
   *
   * @returns the host paths, or `null` (already logged) when anything fails validation.
   */
  private resolveSnapshotHostPaths(
    appUrn: AppUrn,
    snapshotId: string,
    action: string,
    area: PrivilegedCopyArea = SNAPSHOT_AREA,
  ): { hostAppDataDir: string; hostSnapshotDir: string } | null {
    const config = this.config.getConfig();
    const inputs = {
      ciHubAppDataPath: process.env.CI_HUB_APP_DATA_PATH,
      appDataPath: config.userSettings.appDataPath,
      rootFolderHost: config.rootFolderHost,
    };
    const p = path.posix;

    try {
      const { appName, appStoreId } = extractAppUrn(appUrn);
      const hostAppDataDir = getAppDataHostPath(appUrn, inputs);
      const appDataRoot = resolveAppDataHostRoot(inputs);
      const rootFolderHost = inputs.rootFolderHost;

      if (!rootFolderHost || !p.isAbsolute(rootFolderHost) || p.normalize(rootFolderHost) === '/') {
        throw new Error(`the Hub's root folder on the host is not an absolute path (${rootFolderHost || 'unset'})`);
      }

      const hostSnapshotDir = p.join(rootFolderHost, 'backups', area.dirname, appStoreId, appName, snapshotId);

      if (
        !isSafeStoreSegment(appStoreId) ||
        !isSafeSegment(appName) ||
        !area.idPattern.test(snapshotId) ||
        p.normalize(appDataRoot) === '/' ||
        p.normalize(hostAppDataDir) !== p.normalize(p.join(appDataRoot, appStoreId, appName)) ||
        hostAppDataDir.split('/').filter(Boolean).length < 3
      ) {
        throw new Error(`resolved paths failed validation (${hostAppDataDir}, ${hostSnapshotDir})`);
      }

      return { hostAppDataDir, hostSnapshotDir };
    } catch (err) {
      this.logger.error(`${area.tag} refusing privileged ${action} for ${appUrn}: ${err instanceof Error ? err.message : String(err)}`);
      return null;
    }
  }

  /**
   * Runs one privileged, no-network, `--rm` helper container as root. The caller supplies the exact
   * argument list after the image, so no value is ever passed through a shell by this method.
   *
   * The container is named, so a helper that outlives its time limit is removed with `docker rm -f`:
   * killing the CLI alone leaves the container running, still deleting or writing app data that the
   * caller has already given up on.
   *
   * With a `deadline`, the helper gets what is left of the command's budget (at most `timeoutMs`), and
   * none at all once the budget is used up: the helpers of one restore share it, so the command still
   * answers the queue in time.
   */
  private async runPrivilegedSnapshotHelper(
    mounts: string[],
    command: string[],
    timeoutMs: number,
    what: string,
    tag = SNAPSHOT_AREA.tag,
    deadline?: AppCommandDeadline,
  ): Promise<boolean> {
    if (deadline?.expired) {
      this.logger.error(`${tag} no time left for ${what}: the ${deadline.describe()} its command has for root helpers are used up`);
      return false;
    }

    const limitMs = deadline ? Math.min(timeoutMs, deadline.remainingMs()) : timeoutMs;
    const image = privilegedHelperImage();
    const name = `ci-hub-helper-${crypto.randomBytes(6).toString('hex')}`;
    const args = ['run', '--rm', '--name', name, '--network', 'none', '--user', '0:0', ...mounts.flatMap((m) => ['-v', m]), image, ...command];

    this.logger.warn(`${tag} ${what} via a privileged ${image} helper`);
    try {
      await this.runDockerCliCommand(args, limitMs);
      return true;
    } catch (err) {
      this.logger.error(`${tag} privileged helper failed (${what}): ${err instanceof Error ? err.message : String(err)}`);
      if (err instanceof DockerCliTimeoutError) {
        await this.runDockerCliCommand(['rm', '-f', name], PRIVILEGED_IMAGE_CHECK_TIMEOUT_MS).catch((rmErr) =>
          this.logger.error(
            `${tag} could not remove the helper container ${name} after its time limit: ${rmErr instanceof Error ? rmErr.message : String(rmErr)}`,
          ),
        );
      }
      return false;
    }
  }

  /**
   * Whether a privileged helper can run now: the image is here or can be pulled. Asked before an app is
   * stopped for a backup that will need one, so a Hub that cannot run it (offline, no image) refuses the
   * backup while the app is still up instead of after.
   */
  public async privilegedHelperAvailable(appUrn?: AppUrn): Promise<boolean> {
    const image = privilegedHelperImage();

    // The helper mounts host folders worked out from the settings. When they cannot be worked out for this
    // app (a root folder on the host that is not an absolute path), no image makes the backup possible.
    if (appUrn && !this.resolveSnapshotHostPaths(appUrn, this.newBackupStagingId(appUrn), 'backup', BACKUP_STAGING_AREA)) {
      return false;
    }

    try {
      await this.runDockerCliCommand(['image', 'inspect', image], PRIVILEGED_IMAGE_CHECK_TIMEOUT_MS);
      return true;
    } catch {
      // Not here yet: what the first helper run would do anyway.
    }

    try {
      await this.runDockerCliCommand(['pull', image], PRIVILEGED_IMAGE_CHECK_TIMEOUT_MS);
      return true;
    } catch (err) {
      this.logger.warn(`The privileged helper image ${image} is not available: ${err instanceof Error ? err.message : String(err)}`);
      return false;
    }
  }

  /**
   * Copies an app's data folder into its pre-update snapshot as root, keeping owners and modes, for
   * data the Hub itself cannot read (a database's files). `cp -a` rather than `fs.cp`, so the copy is
   * a faithful image that {@link restoreAppDataDirAsRoot} can put back unchanged.
   *
   * With a `deadline` (an update's), the copy gets what is left of it instead of its own 30 minutes.
   */
  public async copyAppDataDirAsRoot(appUrn: AppUrn, snapshotId: string, deadline?: AppCommandDeadline): Promise<boolean> {
    const paths = this.resolveSnapshotHostPaths(appUrn, snapshotId, 'copy');
    if (!paths) return false;

    return this.runPrivilegedSnapshotHelper(
      [`${paths.hostAppDataDir}:/src:ro`, `${paths.hostSnapshotDir}/app-data:/dest:rw`],
      ['cp', '-a', '/src/.', '/dest/'],
      PRIVILEGED_DATA_TIMEOUT_MS,
      `copying ${paths.hostAppDataDir} into ${paths.hostSnapshotDir}`,
      SNAPSHOT_AREA.tag,
      deadline,
    );
  }

  /**
   * Renames entries of an app's data folder as root, for the data moves of a listing: the Hub's own user
   * can't move a folder of another user into another one. The paths are relative to the data folder, and
   * the caller has checked that no link is on the way.
   *
   * Only renames: nothing is copied, and what already has files in it is never replaced.
   */
  public async renameInAppDataDirAsRoot(appUrn: AppUrn, renames: readonly (readonly [from: string, to: string])[]): Promise<boolean> {
    // Checked as for a backup of this app, whose staging folder is then not made.
    const paths = this.resolveSnapshotHostPaths(appUrn, this.newBackupStagingId(appUrn), 'data move', BACKUP_STAGING_AREA);
    if (!paths) return false;

    // The script is fixed and the paths are its arguments, so none of them is read as shell code.
    return this.runPrivilegedSnapshotHelper(
      [`${paths.hostAppDataDir}:/data:rw`],
      ['sh', '-c', RENAME_PAIRS_SCRIPT, 'sh', ...renames.flat().map((relative) => `/data/${relative}`)],
      PRIVILEGED_IMAGE_CHECK_TIMEOUT_MS,
      `moving ${renames.length} entries in ${paths.hostAppDataDir}`,
      '[app-data-moves]',
    );
  }

  /**
   * Makes a staging folder under `backups/.backup-staging/<store>/<app>/` for a backup whose data the
   * Hub cannot read. The Hub writes the parts it can read into `stage/` (`app/`, `user-config/`,
   * `volumes/`, the owners marker), then {@link archiveBackupAsRoot} archives them together with the
   * app's data. Both folders are made by the Hub, so Docker mounts them instead of creating them as root.
   *
   * @returns the staging folder as the Hub sees it and its id, or `null` (already logged).
   */
  public async createBackupStagingDir(appUrn: AppUrn): Promise<{ id: string; dir: string } | null> {
    const id = this.newBackupStagingId(appUrn);

    if (!this.resolveSnapshotHostPaths(appUrn, id, 'backup', BACKUP_STAGING_AREA)) return null;

    const dir = this.backupStagingDir(appUrn, id);

    if (
      !(await this.filesystem.createDirectory(path.join(dir, 'stage', 'app-data'))) ||
      !(await this.filesystem.createDirectory(path.join(dir, 'out')))
    ) {
      return null;
    }

    return { id, dir };
  }

  /**
   * Archives a staged backup as root, with the app's live data in it as `app-data/`: numeric owners and
   * modes as the app left them, so a restore of it ({@link extractBackupAppDataAsRoot}) puts back a
   * database owned by its own user rather than by the Hub. The archive has the layout of every other
   * backup. Left out of the data, as the Hub's own copy leaves them out: folders named exactly `backups`,
   * and device nodes, pipes and sockets, which hold no data and which a restore refuses. A device node
   * in particular must never travel: restored, it would open a host disk to its owner.
   *
   * Data with hard links fails the backup. tar keeps them as links, which a restore refuses, so the
   * backup could never be restored. The archive is 600: it holds data its owners kept from other users.
   *
   * @returns the archive as the Hub sees it, given to the Hub's user, or `null` (already logged).
   */
  public async archiveBackupAsRoot(
    appUrn: AppUrn,
    stagingId: string,
    deadline?: AppCommandDeadline,
    onProgress?: DataProgressListener,
  ): Promise<string | null> {
    const owner = this.hubOwner();

    if (!owner) {
      this.logger.error(`[backup] cannot archive the data of ${appUrn} as root: this platform has no uid for the Hub`);
      return null;
    }

    const paths = this.resolveSnapshotHostPaths(appUrn, stagingId, 'backup archive', BACKUP_STAGING_AREA);
    if (!paths) return null;

    const outDir = path.join(this.backupStagingDir(appUrn, stagingId), 'out');
    const archive = path.join(outDir, 'backup.tar.gz');
    const progressFile = path.join(outDir, HELPER_PROGRESS_FILE);

    const archived = await withDataProgress(
      onProgress,
      'archiving',
      () => readHelperProgress(progressFile),
      () =>
        this.runPrivilegedSnapshotHelper(
          [`${paths.hostSnapshotDir}/stage:/stage:ro`, `${paths.hostAppDataDir}:/stage/app-data:ro`, `${paths.hostSnapshotDir}/out:/out:rw`],
          [
            'sh',
            '-c',
            [
              'set -e',
              'cd /stage',
              'if [ -n "$(find ./app-data -mindepth 1 -type d -name backups -prune -o \\( -type f -o -type l \\) -links +1 -print | head -n 1)" ]; then echo "the data holds hard links, which a restore refuses" >&2; exit 3; fi',
              // BusyBox tar reads one path per line. A newline could silently turn a file into two
              // other entries. Refuse that archive before converting the NUL-separated list for tar.
              '{ find . -path ./app-data -prune -o -print0; find ./app-data -type d -name backups -prune -o ! -type b ! -type c ! -type p ! -type s -print0; } > /tmp/entries0',
              'if ! tr -d "\\n" < /tmp/entries0 | cmp -s /tmp/entries0 -; then echo "cannot archive a filename with a newline" >&2; exit 3; fi',
              'tr "\\000" "\\n" < /tmp/entries0 > /tmp/entries',
              // What tar will read, for the progress figure. Worth no failure: the backup goes on without a total.
              "total=$(find ./app-data -mindepth 1 -type d -name backups -prune -o -type f -exec stat -c %s {} + | awk '{s+=$1} END {print s+0}') || total=0",
              'tar -czf /out/backup.tar.gz --numeric-owner --no-recursion -T /tmp/entries & pid=$!',
              `${followTarProgress(`/out/${HELPER_PROGRESS_FILE}`, '$total', 'compressor')} wait "$pid"`,
              'chown "$1" /out/backup.tar.gz',
              'chmod 600 /out/backup.tar.gz',
            ].join('; '),
            'sh',
            owner,
          ],
          PRIVILEGED_DATA_TIMEOUT_MS,
          `archiving ${paths.hostAppDataDir} for a backup`,
          BACKUP_STAGING_AREA.tag,
          deadline,
        ),
    );

    return archived ? archive : null;
  }

  /**
   * Makes a staging folder under `backups/.backup-staging/<store>/<app>/` for restoring a backup made
   * with its owners. The caller puts the archive it is about to check at `archive`, as a hard link or a
   * copy, and {@link extractBackupAppDataAsRoot} reads it from there.
   *
   * Root reads the archive again only after the live data is gone. Read by its name in the backups
   * folder, it would not have to be the file the Hub checked: a member can delete that name and upload
   * another archive under it while the restore runs, and retention can delete it. Here only the Hub writes.
   *
   * @returns the staging folder as the Hub sees it, its id and where the archive goes, or `null` (already logged).
   */
  public async createRestoreStagingDir(appUrn: AppUrn): Promise<{ id: string; dir: string; archive: string } | null> {
    const id = this.newBackupStagingId(appUrn);

    if (!this.resolveSnapshotHostPaths(appUrn, id, 'restore', BACKUP_STAGING_AREA)) return null;

    const dir = this.backupStagingDir(appUrn, id);

    if (!(await this.filesystem.createDirectory(path.join(dir, 'in')))) return null;
    // Where the extract as root says how far it has got: the only folder it may write outside the data.
    if (!(await this.filesystem.createDirectory(path.join(dir, HELPER_PROGRESS_DIRNAME)))) return null;

    return { id, dir, archive: path.join(dir, 'in', 'backup.tar.gz') };
  }

  /**
   * Puts the `app-data` of a backup made by {@link archiveBackupAsRoot} into the app's (empty) data
   * folder as root, with the numeric owners and modes it was archived with. It reads the archive the
   * caller put in a folder from {@link createRestoreStagingDir}, after the Hub listed and extracted that
   * same file and it passed every restore check, and extracts only the data member.
   *
   * Setuid and setgid bits come off files: an uploaded archive could otherwise plant a root-owned setuid
   * program in a folder an app container runs things from. Device nodes, pipes and sockets go too, as
   * a second line behind the checks, which refuse them: a device node owned by a user on the host opens
   * a disk to that user. Both run even when tar fails part-way, since a failed restore leaves what it
   * extracted in place. Without `-z`, tar finds out itself whether the file is compressed, as the Hub's
   * own extract does: an uploaded backup can be a plain tar.
   *
   * The data folder itself is the Hub's, not the app's, so it goes to this Hub's user whatever the archive
   * says: a backup from a Hub with another uid, or an uploaded one that gives it to root, would otherwise
   * leave the Hub unable to make a folder in it, or to remove the `app.env` an older backup has there.
   *
   * @param stagingId the id {@link createRestoreStagingDir} returned
   * @param member the data folder's name exactly as the archive lists it (`app-data` or `./app-data`)
   */
  public async extractBackupAppDataAsRoot(
    appUrn: AppUrn,
    stagingId: string,
    member: string,
    deadline?: AppCommandDeadline,
    progress?: { onProgress: DataProgressListener; totalBytes: number | undefined },
  ): Promise<boolean> {
    if (!/^(\.\/)*app-data$/.test(member)) {
      this.logger.error(`[restore] refusing privileged extract for ${appUrn}: ${member} is not the data folder of a backup`);
      return false;
    }

    const owner = this.hubOwner();

    if (!owner) {
      this.logger.error(`[restore] cannot restore the data of ${appUrn} as root: this platform has no uid for the Hub`);
      return false;
    }

    const paths = this.resolveSnapshotHostPaths(appUrn, stagingId, 'restore', BACKUP_STAGING_AREA);
    if (!paths) return false;

    // An extract that never starts (no budget left) writes nothing, so it needs no strip afterwards.
    const startsInTime = !deadline?.expired;
    const progressFile = path.join(this.backupStagingDir(appUrn, stagingId), HELPER_PROGRESS_DIRNAME, HELPER_PROGRESS_FILE);
    const extracted = await withDataProgress(
      progress?.onProgress,
      'restoring_data',
      () => readHelperProgress(progressFile),
      () =>
        this.runPrivilegedSnapshotHelper(
          [
            `${paths.hostSnapshotDir}/in:/in:ro`,
            `${paths.hostAppDataDir}:/x/app-data:rw`,
            `${paths.hostSnapshotDir}/${HELPER_PROGRESS_DIRNAME}:/p:rw`,
          ],
          [
            'sh',
            '-c',
            [
              'tar -C /x -xpf /in/backup.tar.gz --numeric-owner "$1" & pid=$!',
              `${followTarProgress(`/p/${HELPER_PROGRESS_FILE}`, '$3')} wait "$pid"; status=$?`,
              STRIP_RESTORED_SPECIAL_FILES,
              'chown "$2" /x/app-data || status=1',
              'exit $status',
            ].join('; '),
            'sh',
            member,
            owner,
            String(progress?.totalBytes ?? 0),
          ],
          PRIVILEGED_DATA_TIMEOUT_MS,
          `restoring ${paths.hostAppDataDir} from ${paths.hostSnapshotDir}/in/backup.tar.gz with its owners`,
          '[restore]',
          deadline,
        ),
    );

    // Stopped at the budget's end, the extract never reached its own strip, and what it wrote stays until
    // the next restore. The bits and the special files go now, in a short helper of their own that the
    // used-up budget does not stop: it runs in the time the budget keeps back for the reply.
    if (startsInTime && !extracted && deadline?.expired) {
      await this.runPrivilegedSnapshotHelper(
        [`${paths.hostAppDataDir}:/x/app-data:rw`],
        ['sh', '-c', `status=0; ${STRIP_RESTORED_SPECIAL_FILES}; exit $status`],
        PRIVILEGED_IMAGE_CHECK_TIMEOUT_MS,
        `removing setuid and setgid bits and special files from the part of ${paths.hostAppDataDir} restored in time`,
        '[restore]',
      );
    }

    return extracted;
  }

  /** A new staging id, `backup-<app>-<epoch ms>`, the shape {@link BACKUP_STAGING_ID_PATTERN} accepts. */
  private newBackupStagingId(appUrn: AppUrn): string {
    return `backup-${extractAppUrn(appUrn).appName}-${Date.now()}`;
  }

  /** `<dataDir>/backups/.backup-staging/<store>/<app>/<id>`, as the Hub sees it. */
  private backupStagingDir(appUrn: AppUrn, id: string): string {
    const { appName, appStoreId } = extractAppUrn(appUrn);
    return path.join(this.config.get('directories').dataDir, 'backups', BACKUP_STAGING_DIRNAME, appStoreId, appName, id);
  }

  /** The Hub's own `uid:gid`, for a root helper to hand files back to, or `null` where the platform has none. */
  private hubOwner(): string | null {
    const uid = process.getuid?.();
    const gid = process.getgid?.();

    return uid !== undefined && gid !== undefined && Number.isInteger(uid) && Number.isInteger(gid) ? `${uid}:${gid}` : null;
  }

  /**
   * Puts a snapshot made by {@link copyAppDataDirAsRoot} back over the app's data folder, as root, emptying it first.
   *
   * ⚠ WITHIN THE UPDATE'S TIME. A rollback passes the update's `deadline`. The helper gets what is
   * left of it instead of its own 30 minutes: a copy that ran on past the reply went on writing data
   * after the page already showed the update as failed. Stopped for time, the data folder may be only
   * partly restored and this says so; the snapshot stays where it is.
   */
  public async restoreAppDataDirAsRoot(appUrn: AppUrn, snapshotId: string, deadline?: AppCommandDeadline): Promise<boolean> {
    const paths = this.resolveSnapshotHostPaths(appUrn, snapshotId, 'restore');
    if (!paths) return false;

    const restored = await this.runPrivilegedSnapshotHelper(
      [`${paths.hostSnapshotDir}/app-data:/src:ro`, `${paths.hostAppDataDir}:/dest:rw`],
      ['sh', '-c', 'find /dest -mindepth 1 -delete && cp -a /src/. /dest/'],
      PRIVILEGED_DATA_TIMEOUT_MS,
      `restoring ${paths.hostAppDataDir} from ${paths.hostSnapshotDir}`,
      SNAPSHOT_AREA.tag,
      deadline,
    );

    if (!restored && deadline?.expired) {
      this.logger.error(
        `${SNAPSHOT_AREA.tag} ran out of time restoring ${paths.hostAppDataDir} for ${appUrn}: the data folder may be only partly restored. ` +
          `The snapshot is kept at ${paths.hostSnapshotDir}.`,
      );
    }

    return restored;
  }

  /**
   * Empties a snapshot folder as root. Its data copy keeps the owners of the original, so the Hub
   * cannot delete it; the Hub removes the emptied folder itself afterwards.
   *
   * With a `deadline` (inside an update), the helper gets what is left of it instead of its own 30
   * minutes; a snapshot not emptied in time is left where it is and its path logged.
   */
  public async removeSnapshotDirAsRoot(appUrn: AppUrn, snapshotId: string, deadline?: AppCommandDeadline): Promise<boolean> {
    const paths = this.resolveSnapshotHostPaths(appUrn, snapshotId, 'removal');
    if (!paths) return false;

    const removed = await this.runPrivilegedSnapshotHelper(
      [`${paths.hostSnapshotDir}:/target:rw`],
      ['find', '/target', '-mindepth', '1', '-delete'],
      PRIVILEGED_DATA_TIMEOUT_MS,
      `emptying ${paths.hostSnapshotDir}`,
      SNAPSHOT_AREA.tag,
      deadline,
    );

    if (!removed && deadline?.expired) {
      this.logger.warn(`${SNAPSHOT_AREA.tag} no time left to empty ${paths.hostSnapshotDir} for ${appUrn}; it is left on disk`);
    }

    return removed;
  }

  /**
   * Runs a one-time `docker <args>` command without a shell.
   *
   * Arguments must already be split so no value receives shell interpretation.
   * The promise rejects on a nonzero exit or timeout.
   */
  private async runDockerCliCommand(args: string[], timeoutMs: number): Promise<void> {
    await repairHubDockerConfig(this.logger);
    return new Promise((resolve, reject) => {
      const child = spawn('docker', args, { stdio: 'pipe' });
      const stderr: string[] = [];
      let settled = false;
      const finish = (fn: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        fn();
      };
      const timer = setTimeout(() => {
        child.kill('SIGKILL');
        finish(() => reject(new DockerCliTimeoutError(`docker ${args[0]} timed out after ${timeoutMs}ms`)));
      }, timeoutMs);
      child.stderr?.on('data', (chunk) => stderr.push(String(chunk)));
      child.on('error', (err) => finish(() => reject(err)));
      child.on('close', (code) =>
        finish(() => (code === 0 ? resolve() : reject(new Error(`docker ${args[0]} exited ${code}: ${stderr.join('').trim()}`)))),
      );
    });
  }

  /**
   * Builds the base Docker Compose arguments for an app.
   *
   * @param appUrn App URN.
   * @param options.existingContainers Whether the command only needs the containers the app already has. If the app sandbox
   *   refuses the app's user config, compose then gets the project's name and no file. It finds the containers, networks and
   *   volumes by their labels, so what the override added is included. The Hub's own file alone would leave that behind.
   */
  public getBaseComposeArgsApp = async (appUrn: AppUrn, options: { existingContainers?: boolean } = {}) => {
    if (options.existingContainers && (await this.isUserConfigRefused(appUrn))) {
      this.logger.warn(`Leaving out the user config of ${appUrn}, which the app sandbox doesn't allow: compose goes by the project's name`);
      // An empty env file: a real one can name more compose files, and without the flag compose reads the `.env` it finds.
      return { args: ['--env-file', os.devNull, '--project-name', this.getComposeProjectName(appUrn)], isCustomConfig: false };
    }

    let isCustomConfig = false;

    const appEnv = await this.appFilesManager.getAppEnv(appUrn);
    const args: string[] = ['--env-file', appEnv.path];

    // Read the database directly to avoid a Docker-to-Marketplace import cycle
    // through `AppsReadService`.
    const app = await this.appsRepository.getAppByUrn(appUrn);
    const userConfigEnabled = app?.userConfigEnabled ?? true;

    // Include user environment overrides only when custom configuration is enabled.
    const userEnvFile = await this.appFilesManager.getUserEnv(appUrn);
    if (userEnvFile.content && userConfigEnabled) {
      isCustomConfig = true;
      args.push('--env-file', userEnvFile.path);
    }

    args.push('--project-name', this.getComposeProjectName(appUrn));

    const composeFile = await this.appFilesManager.getDockerComposeYaml(appUrn);
    args.push('-f', composeFile.path);

    // Include user Compose overrides only when custom configuration is enabled.
    const userComposeFile = await this.appFilesManager.getUserComposeFile(appUrn);
    if (userComposeFile.content && userConfigEnabled) {
      isCustomConfig = true;
      args.push('--file', userComposeFile.path);
    }

    return { args, isCustomConfig };
  };

  /**
   * Refuses a user config the app sandbox doesn't allow, before an app's containers are created from it and before a
   * start, a restart or an update touches a running app. A save is checked too, but a config allowed then can be refused
   * later, by a newer Hub or after the app's address changed. Stopping and removing an app need no refusal: they leave
   * such a config out (`getBaseComposeArgsApp`).
   */
  public async assertUserConfigInSandbox(appUrn: AppUrn): Promise<void> {
    const violations = await this.userConfigViolations(appUrn);
    if (violations.length > 0) {
      throw new Error(
        `App "${extractAppUrn(appUrn).appName}" has a user config the app sandbox doesn't allow: ${describeComposeOverrideViolations(violations)}. ` +
          'Remove the setting, or turn the user config off, and try again.',
      );
    }
  }

  /** What the app sandbox refuses in an app's user config. Nothing when there is none or it is turned off. */
  public async userConfigViolations(appUrn: AppUrn) {
    const app = await this.appsRepository.getAppByUrn(appUrn);
    if (!(app?.userConfigEnabled ?? true)) {
      return [];
    }
    const [userCompose, userEnv] = await Promise.all([this.appFilesManager.getUserComposeFile(appUrn), this.appFilesManager.getUserEnv(appUrn)]);
    if (!userCompose.content && !userEnv.content) {
      return [];
    }
    const installedApps = await this.appsRepository.getApps();
    return collectComposeOverrideViolations(userCompose.content ?? '', userEnv.content ?? '', {
      appUrn,
      knownAppIds: installedApps.map((installed) => appIdOf(installed.appName, installed.appStoreSlug)),
      hubServiceLabels: composeServiceLabels((await this.appFilesManager.getDockerComposeYaml(appUrn)).content),
    });
  }

  /** Whether the app sandbox refuses the app's user config. One that can't be checked counts too, or it could keep the app from being stopped. */
  private async isUserConfigRefused(appUrn: AppUrn): Promise<boolean> {
    try {
      return (await this.userConfigViolations(appUrn)).length > 0;
    } catch (error) {
      this.logger.warn(`Could not check the user config of ${appUrn}: ${String(error)}`);
      return true;
    }
  }

  /**
   * Refuses to start an app's containers when a bind mount could be redirected out of the app's own
   * folders. Docker follows symbolic links in a mount's source on every container start, so:
   *
   * - no source may sit inside another source the app can write to (`findNestedBindMounts`): code in
   *   the container could replace it with a link, and Docker's own restart would mount the target;
   * - no source in the app's data folder may run through a link already there (a restored backup, or
   *   a link a store's `data/` folder brought in with the copy);
   * - a host folder the operator gave this app may not overlap one another installed app can write to,
   *   for the same reason as the first rule, across apps.
   *
   * Read from `docker compose config`, so the user override and every `${...}` are already applied.
   */
  public async assertBindMountsSafe(appUrn: AppUrn, signal?: AbortSignal): Promise<void> {
    const mounts = await this.readAppBindMounts(appUrn, signal);
    if (mounts.length === 0) {
      return;
    }
    const { appName } = extractAppUrn(appUrn);
    const grantedHostPaths = securityGrantsFor(appUrn).hostPaths ?? [];

    const nested = findNestedBindMounts(mounts, { grantedHostPaths });
    if (nested.length > 0) {
      throw new NestedBindMountsError(
        `App "${appName}" mounts a folder inside another folder it can write to: ${describeNestedBindMounts(nested)}. ` +
          'Code in the app could replace the inner folder with a link to anywhere on this computer, and Docker would mount that instead. ' +
          'Give each mount a folder of its own, side by side.',
      );
    }

    const hostAppDataDir = this.hostAppDataDirOf(appUrn);
    const { appDataDir } = this.appFilesManager.getAppPaths(appUrn);
    const operatorFolders: BindMountRef[] = [];
    for (const mount of mounts) {
      const segments = segmentsInside(hostAppDataDir, mount.source);
      if (segments === null) {
        if (!HOST_TIMEZONE_FILES.has(mount.source) && !grantedHostPaths.includes(mount.source)) {
          operatorFolders.push({ ...mount, service: `${appName}/${mount.service}` });
        }
        continue;
      }
      const link = await firstLinkOnTheWay(appDataDir, segments);
      if (link !== null) {
        throw new Error(
          `App "${appName}" can't start: "${link}" in its data folder is a symbolic link, and the mount of "${mount.source}" (${mount.service}) passes through it. ` +
            'Docker would mount wherever the link points. Replace the link with a folder, or restore the app, and start it again.',
        );
      }
    }

    if (operatorFolders.length > 0) {
      await this.assertNoSharedFolderNesting(appUrn, operatorFolders, signal);
    }
  }

  /** `assertBindMountsSafe`'s rule across apps: this app's own host folders against every other app's. */
  private async assertNoSharedFolderNesting(appUrn: AppUrn, own: BindMountRef[], signal?: AbortSignal): Promise<void> {
    const others: BindMountRef[] = [];
    const notStarted: BindMountRef[] = [];
    for (const installed of await this.appsRepository.getApps()) {
      const otherUrn = createAppUrn(installed.appName, installed.appStoreSlug);
      if (otherUrn === appUrn) {
        continue;
      }
      // An app that was never started has no app.env yet (its first start writes it). Compose can't read
      // its file and Docker has no container of it to restart. Its data folder stands in for its mounts:
      // its own start checks any host folder it was given, but not the folders in there. A missing app.env
      // alone doesn't prove that (someone may have deleted it), so an app with any container left, or whose
      // containers can't be listed, is read as every other app is.
      if (!(await this.appFilesManager.getAppEnv(otherUrn)).content && !(await this.hasComposeContainers(otherUrn, signal))) {
        const dataFolder = { service: `${installed.appName}/(not started yet)`, source: this.hostAppDataDirOf(otherUrn), readOnly: false };
        others.push(dataFolder);
        notStarted.push(dataFolder);
        continue;
      }
      // Refused when another app's mounts can't be read: an app that can't be checked is not cleared.
      const theirs = await this.readAppBindMounts(otherUrn, signal).catch((error: unknown) => {
        throw new Error(
          `App "${extractAppUrn(appUrn).appName}" shares host folders with other apps, and the mounts of "${installed.appName}" could not be read to check them: ${String(error)}`,
        );
      });
      // A host path an app is granted outright already gives it everything under it (falco's `/etc`, say).
      const granted = new Set(securityGrantsFor(otherUrn).hostPaths ?? []);
      others.push(
        ...theirs.filter((mount) => !granted.has(mount.source)).map((mount) => ({ ...mount, service: `${installed.appName}/${mount.service}` })),
      );
    }
    const appOf = (mount: BindMountRef) => mount.service.split('/')[0];
    const ownSet = new Set(own);
    // The same folder is not nesting, but a data folder only stands in for the mounts inside it. Writing
    // to that folder itself reaches every one of them, so it is refused too.
    const intoDataFolder = notStarted.flatMap((dataFolder) =>
      own
        .filter((mount) => !mount.readOnly && bindSourceKey(mount.source) === bindSourceKey(dataFolder.source))
        .map((mount) => ({ outer: mount, inner: dataFolder })),
    );
    const crossing = [
      ...findNestedBindMounts([...own, ...others]).filter(
        ({ outer, inner }) => appOf(outer) !== appOf(inner) && (ownSet.has(outer) || ownSet.has(inner)),
      ),
      ...intoDataFolder,
    ];
    if (crossing.length > 0) {
      throw new Error(
        `App "${extractAppUrn(appUrn).appName}" mounts a host folder that overlaps one another app can write to: ${describeNestedBindMounts(crossing)}. ` +
          'Code in one app could replace the inner folder with a link, and Docker would mount the target in the other. Use folders that do not sit inside each other.',
      );
    }
  }

  /** Whether the app has any container, stopped ones included. `true` when Docker can't be asked. */
  private async hasComposeContainers(appUrn: AppUrn, signal?: AbortSignal): Promise<boolean> {
    const projectName = this.getComposeProjectName(appUrn);
    try {
      const containers = await this.docker.listContainers({
        all: true,
        filters: { label: [`com.docker.compose.project=${projectName}`] },
        ...(signal ? { abortSignal: signal } : {}),
      });
      return containers.length > 0;
    } catch (error) {
      throwIfAborted(signal);
      if (isAbortError(error)) {
        throw error;
      }
      this.logger.warn(`Could not list the containers of ${appUrn}, so its mounts are read from its compose: ${String(error)}`);
      return true;
    }
  }

  /** The app's bind mounts as `docker compose config` resolves them. Public so tests can stand it in. */
  public async readAppBindMounts(appUrn: AppUrn, signal?: AbortSignal): Promise<BindMountRef[]> {
    return parseComposeConfigBindMounts(await this.readAppComposeConfig(appUrn, signal));
  }

  /**
   * The app's services by whether the image each one runs is on this computer. Judged as `up --pull missing`
   * does: with the user config merged in, and an image for another platform than the service asks for is missing.
   */
  public async servicesByImageHere(appUrn: AppUrn, signal?: AbortSignal): Promise<{ here: string[]; missing: string[] }> {
    // `config` loads every file an override names, so a user config the sandbox refuses must not get that far.
    await this.assertUserConfigInSandbox(appUrn);
    const here: string[] = [];
    const missing: string[] = [];
    for (const { service, image, platform } of parseComposeConfigImages(await this.readAppComposeConfig(appUrn, signal))) {
      const local = await this.docker
        .getImage(image)
        .inspect()
        .catch((error: unknown) => {
          if (this.isResourceMissingError(error)) {
            return null;
          }
          throw error;
        });
      (local && (!platform || isForPlatform(local.Architecture, platform)) ? here : missing).push(service);
    }
    return { here, missing };
  }

  /** What `docker compose config` prints for the app. It holds the app's secrets, so it must not reach a log. */
  private async readAppComposeConfig(appUrn: AppUrn, signal?: AbortSignal): Promise<string> {
    const { args } = await this.getBaseComposeArgsApp(appUrn);
    const composeFile = await this.appFilesManager.getDockerComposeYaml(appUrn);
    let command: string[];
    try {
      await this.assertComposePluginAvailable();
      command = ['docker', 'compose', ...args, 'config'];
    } catch (error) {
      if (isAbortError(error)) {
        throw error;
      }
      command = ['docker-compose', ...args, 'config'];
    }
    return this.captureComposeOutput(command, path.dirname(composeFile.path), signal);
  }

  /**
   * Runs a short compose command and returns its stdout as written. Not `runDockerCompose`: that one
   * trims each chunk, which can drop a space from a path that falls on a chunk boundary.
   */
  private captureComposeOutput(command: string[], cwd: string, signal?: AbortSignal): Promise<string> {
    const [bin, ...rest] = command;
    if (!bin) {
      return Promise.reject(new Error('Command is empty'));
    }
    throwIfAborted(signal);
    return new Promise((resolve, reject) => {
      const child = spawn(bin, rest, { cwd, env: appComposeEnvironment(), signal });
      const stdout: Buffer[] = [];
      const stderr: Buffer[] = [];
      const timer = globalThis.setTimeout(() => child.kill('SIGKILL'), 120_000);
      timer.unref?.();
      child.stdout?.on('data', (chunk: Buffer) => stdout.push(Buffer.from(chunk)));
      child.stderr?.on('data', (chunk: Buffer) => stderr.push(Buffer.from(chunk)));
      child.on('error', (error) => {
        globalThis.clearTimeout(timer);
        reject(error);
      });
      child.on('close', (code) => {
        globalThis.clearTimeout(timer);
        if (code === 0) {
          resolve(Buffer.concat(stdout).toString('utf8'));
        } else {
          reject(new Error(`${command.slice(0, 2).join(' ')} config failed (${code}): ${Buffer.concat(stderr).toString('utf8').trim()}`));
        }
      });
    });
  }

  /** The app's data folder as the host (and so Docker) names it. */
  private hostAppDataDirOf(appUrn: AppUrn): string {
    const config = this.config.getConfig();
    return getAppDataHostPath(appUrn, {
      ciHubAppDataPath: process.env.CI_HUB_APP_DATA_PATH,
      appDataPath: config.userSettings.appDataPath,
      rootFolderHost: config.rootFolderHost,
    });
  }

  public getBaseComposeArgsHub = async () => {
    const { dataDir } = this.config.get('directories');
    const args: string[] = ['--env-file', path.join(dataDir, '.env')];
    const composeProjectName = process.env.CI_HUB_COMPOSE_PROJECT_NAME || 'ci-hub';

    args.push('--project-name', composeProjectName);

    const composeFile = path.join(dataDir, 'docker-compose.yml');
    args.push('-f', composeFile);

    // Support the current and legacy filenames for user Compose overrides.
    const hubComposeFile = path.join(dataDir, 'user-config', 'hub-compose.yml');
    const legacyComposeFile = path.join(dataDir, 'user-config', 'cihub-compose.yml');
    const userComposeFile = (await this.filesystem.pathExists(hubComposeFile)) ? hubComposeFile : legacyComposeFile;
    if (await this.filesystem.pathExists(userComposeFile)) {
      args.push('--file', userComposeFile);
    }

    return { args };
  };

  /**
   * Runs a Docker Compose subcommand for an app.
   *
   * When `signal` aborts, terminate the child with SIGTERM, escalate to SIGKILL
   * after the grace period, and reject with an `AbortError`.
   *
   * @param appUrn App URN.
   * @param command Compose subcommand, such as `up --detach`.
   * @param signal Optional signal that cancels the Compose process.
   */
  public async composeApp(appUrn: AppUrn, command: string, signal?: AbortSignal) {
    const verb = command.trim().split(/\s+/)[0];
    if (verb && USER_CONFIG_COMPOSE_VERBS.has(verb)) {
      await this.assertUserConfigInSandbox(appUrn);
    }
    if (verb && CONTAINER_STARTING_COMPOSE_VERBS.has(verb)) {
      await this.assertBindMountsSafe(appUrn, signal);
    }
    // Detach first. `compose down` with the Hub still attached exits 0, logs "Resource is still in
    // use", and leaves the network behind.
    if (verb === 'down') {
      await this.detachHubFromAppNetworks(appUrn);
    }

    await repairHubDockerConfig(this.logger);
    let { args, isCustomConfig } = await this.getBaseComposeArgsApp(appUrn, { existingContainers: EXISTING_CONTAINER_COMPOSE_VERBS.has(verb ?? '') });
    args.push(...command.split(' '));
    args = args.filter(Boolean);

    // Run from the Compose file directory so relative paths resolve correctly.
    const composeFile = await this.appFilesManager.getDockerComposeYaml(appUrn);
    const composeDir = path.dirname(composeFile.path);

    this.logger.info(`Running docker compose with args ${args.join(' ')} from directory ${composeDir}`);

    // Prefer the Docker Compose v2 plugin and fall back to the v1 binary for
    // compatibility with hosts that do not provide the plugin. The probe is the only thing this
    // catch owns: a compose failure after a working plugin must surface as itself, not as a second
    // attempt with the v1 binary.
    let composeCommand: string[];
    try {
      await this.assertComposePluginAvailable();
      this.logger.debug('docker compose plugin is available, using it');
      composeCommand = ['docker', 'compose', ...args];
    } catch (_error) {
      // Propagate cancellation instead of starting the fallback binary.
      if (isAbortError(_error)) {
        throw _error;
      }
      this.logger.warn('docker compose plugin not available, falling back to docker-compose binary');
      composeCommand = ['docker-compose', ...args];
    }

    const result = await this.runDockerCompose(composeCommand, composeDir, isCustomConfig, signal).catch((fallbackError: unknown) => {
      if (composeCommand[0] === 'docker') {
        throw fallbackError;
      }
      if (isAbortError(fallbackError)) {
        throw fallbackError;
      }
      const err = fallbackError as Error & { code?: string };
      throw new Error(`Both docker compose and docker-compose failed: ${err.message || String(fallbackError)}`);
    });
    if (verb === 'up') {
      await this.attachHubToAppNetworks(appUrn);
      this.notifyAppNetworksSettled(appUrn);
    }
    return result;
  }

  /** Read-only cache lookup — never pulls. Also used by install plan preview (no mutation). */
  async imageExistsLocally(image: string): Promise<boolean> {
    try {
      await this.docker.getImage(image).inspect();
      return true;
    } catch (error) {
      if (this.isResourceMissingError(error)) {
        return false;
      }
      throw error;
    }
  }

  /**
   * The ID of the image `image` names on this computer, or `null` when it is not here. Read-only, never pulls.
   * An install, an update, a start or a restart compares it before and after a pull to tell the images the pull brought in.
   */
  async imageIdLocally(image: string): Promise<string | null> {
    try {
      const info = await this.docker.getImage(image).inspect();
      return info.Id || null;
    } catch (error) {
      if (this.isResourceMissingError(error)) {
        return null;
      }
      throw error;
    }
  }

  /** The IDs of the images on this computer, under any name. Read-only, never pulls. */
  async imageIdsLocally(): Promise<Set<string>> {
    return new Set((await this.docker.listImages()).map((image) => image.Id));
  }

  /** The tags the image with this ID has. A digest name is not a tag, though the containerd image store lists it among them. */
  async imageTagsLocally(imageId: string): Promise<string[]> {
    const info = await this.docker.getImage(imageId).inspect();
    return (info.RepoTags ?? []).filter((tag) => !tag.includes('@'));
  }

  public async pullImages(
    imageRefs: string[],
    options: {
      forcePull?: boolean;
      onProgress?: (event: DockerPullProgressEvent) => void;
      /**
       * Each image's compressed layer sizes for this Hub's platform, by layer digest, read from its
       * registry. Asked for once per image as its pull starts and never waited on: until it answers,
       * or if it answers `null`, sizes come from Docker's events alone. `signal` fires if the pull is
       * cancelled or times out.
       */
      layerSizes?: (image: string, signal: AbortSignal) => Promise<ReadonlyMap<string, number> | null | undefined>;
      signal?: AbortSignal;
      inactivityTimeoutMs?: number;
      firstEventTimeoutMs?: number;
      timeoutMs?: number;
    } = {},
  ): Promise<void> {
    const { signal } = options;
    const uniqueImages = [...new Set(imageRefs.map((image) => image.trim()).filter(Boolean))];

    if (uniqueImages.length === 0) {
      return;
    }

    throwIfAborted(signal);

    // Report timeouts as ordinary errors so installation records a failure rather
    // than a user cancellation.
    const controller = new AbortController();
    type PullTimeoutReason = 'inactivity' | 'overall' | 'not-started';
    let timeoutReason: PullTimeoutReason | null = null;
    // The image whose pull got no event at all, for the `not-started` message.
    let notStartedImage = '';

    const inactivityTimeoutMs = options.inactivityTimeoutMs ?? DEFAULT_APP_IMAGE_PULL_INACTIVITY_TIMEOUT_MS;
    const firstEventTimeoutMs = options.firstEventTimeoutMs ?? DEFAULT_APP_IMAGE_PULL_FIRST_EVENT_TIMEOUT_MS;
    const overallTimeoutMs = options.timeoutMs ?? DEFAULT_APP_IMAGE_PULL_TIMEOUT_MINUTES * 60 * 1000;

    let inactivityTimer: ReturnType<typeof globalThis.setTimeout> | undefined;
    const armInactivityTimer = () => {
      if (inactivityTimer) {
        globalThis.clearTimeout(inactivityTimer);
      }
      inactivityTimer = globalThis.setTimeout(() => {
        if (!controller.signal.aborted) {
          timeoutReason = 'inactivity';
          this.logger.warn(`[pull-timeout] no progress for ${Math.round(inactivityTimeoutMs / 60000)}m — aborting pull`);
          controller.abort();
        }
      }, inactivityTimeoutMs);
      inactivityTimer.unref?.();
    };

    const overallTimer = globalThis.setTimeout(() => {
      if (!controller.signal.aborted) {
        timeoutReason = 'overall';
        this.logger.warn(`[pull-timeout] exceeded ${Math.round(overallTimeoutMs / 60000)}m overall budget — aborting pull`);
        controller.abort();
      }
    }, overallTimeoutMs);
    overallTimer.unref?.();

    const onCallerAbort = () => {
      if (!controller.signal.aborted) {
        controller.abort();
      }
    };
    if (signal?.aborted) {
      onCallerAbort();
    } else {
      signal?.addEventListener('abort', onCallerAbort, { once: true });
    }

    const pullSignal = controller.signal;
    armInactivityTimer();

    const completedImages = new Set<string>();
    const layerSnapshots = new Map<string, DockerPullLayerSnapshot>();
    // Per image being downloaded: the layers Docker announced, whether its downloads have begun and
    // its layer sizes from the manifest once they arrive. Together they say when the total is final.
    const downloadingImages = new Set<string>();
    const imageLayerIds = new Map<string, Set<string>>();
    const imageDownloadStarted = new Set<string>();
    const manifestSizes = new Map<string, ReadonlyMap<string, number>>();
    // Every manifest's sizes in one map, by short layer id, added to as each manifest arrives.
    const expectedLayerSizes = new Map<string, number>();
    // Set once this call has returned or thrown. When one image fails the others are not aborted,
    // and one still waiting on Docker must not later report a timeout for a pull that is over.
    let pullEnded = false;

    const pullStartedAt = Date.now();
    const statusLogTimer = globalThis.setInterval(() => {
      const { completedBytes, totalBytes, layersDone, layersSeen } = summarizePullLayers(layerSnapshots, expectedLayerSizes);
      this.logger.info(
        `[pull] after ${secondsSince(pullStartedAt)}: ${completedImages.size} of ${uniqueImages.length} images done, ${layersDone} of ${layersSeen} layers, ${megabytes(completedBytes)} of ${megabytes(totalBytes)} MB`,
      );
    }, PULL_STATUS_LOG_INTERVAL_MS);
    statusLogTimer.unref?.();

    const reportProgress = (activeImage: string, stageOverride?: DockerPullProgressEvent['stage']) => {
      if (!options.onProgress) {
        return;
      }

      const summary = summarizePullLayers(layerSnapshots, expectedLayerSizes);
      // An image still being looked for locally may yet need a download, so it isn't known either.
      const totalBytesKnown = uniqueImages.every(
        (image) =>
          completedImages.has(image) ||
          (downloadingImages.has(image) &&
            imageSizeKnown({
              layerIds: imageLayerIds.get(image) ?? new Set(),
              layers: layerSnapshots,
              expected: manifestSizes.get(image),
              downloadStarted: imageDownloadStarted.has(image),
              complete: false,
            })),
      );
      options.onProgress({
        activeImage,
        completedBytes: summary.completedBytes,
        totalBytes: summary.totalBytes,
        totalBytesKnown,
        completedImages: completedImages.size,
        totalImages: uniqueImages.length,
        stage: stageOverride ?? summary.stage,
      });
    };

    // An event from Docker: the pull is alive.
    const emitProgress = (activeImage: string, stageOverride?: DockerPullProgressEvent['stage']) => {
      armInactivityTimer();
      reportProgress(activeImage, stageOverride);
    };

    try {
      await Promise.all(
        uniqueImages.map(async (image) => {
          throwIfAborted(pullSignal);

          if (!options.forcePull && (await this.imageExistsLocally(image))) {
            completedImages.add(image);
            emitProgress(image, 'complete');
            return;
          }
          // An abort during the lookup above has already fired, so the listener below would never hear it.
          throwIfAborted(pullSignal);
          downloadingImages.add(image);

          // The registry's layer sizes give the download its full size before Docker reports them. Not
          // waited on, so a slow registry never holds the pull up; and not a sign of life from Docker, so
          // it doesn't arm the stall timer.
          if (options.layerSizes) {
            const lookupStartedAt = Date.now();
            void Promise.resolve()
              .then(() => options.layerSizes?.(image, pullSignal))
              .then(
                (sizes) => {
                  if (!sizes || sizes.size === 0 || pullEnded || completedImages.has(image)) {
                    return;
                  }
                  const byLayerId = new Map([...sizes].map(([digest, size]) => [shortLayerId(digest), size]));
                  manifestSizes.set(image, byLayerId);
                  for (const [id, size] of byLayerId) expectedLayerSizes.set(id, size);
                  this.logger.info(`[pull] ${image}: ${sizes.size} layer sizes from the registry after ${secondsSince(lookupStartedAt)}`);
                  reportProgress(image);
                },
                (error) => {
                  if (!pullEnded && !pullSignal.aborted) {
                    this.logger.warn(`[pull] ${image}: no layer sizes from the registry (${error instanceof Error ? error.message : String(error)})`);
                  }
                },
              )
              .catch((error) => {
                this.logger.warn(`[pull] ${image}: progress update failed (${error instanceof Error ? error.message : String(error)})`);
              });
          }

          // A pull Docker never starts would otherwise wait out the whole inactivity timeout.
          const imageStartedAt = Date.now();
          let streamOpened = false;
          let firstEventSeen = false;
          // Docker can refuse an image after it opened the stream, which docker-modem tells only the progress
          // callback. Docker Hub's limit then fails the pull, or an update would stop the app without its new
          // image. Any other error is left to `compose up`, which can still get an image for another platform.
          let rateLimited: string | undefined;
          this.logger.info(`[pull] ${image}: pull started`);
          const firstEventTimer = globalThis.setTimeout(() => {
            if (!controller.signal.aborted && !pullEnded) {
              timeoutReason = 'not-started';
              notStartedImage = image;
              this.logger.warn(
                `[pull-timeout] ${image}: no event from Docker after ${secondsSince(imageStartedAt)} (${streamOpened ? 'it accepted the pull' : 'it never answered the pull request'}), aborting pull`,
              );
              controller.abort();
            }
          }, firstEventTimeoutMs);
          firstEventTimer.unref?.();

          await new Promise<void>((resolve, reject) => {
            // Until Docker answers there is no stream to destroy, but a cancel or a timeout must still end the pull.
            const onAbortBeforeAnswer = () => reject(abortError());
            pullSignal.addEventListener('abort', onAbortBeforeAnswer, { once: true });

            this.docker.pull(image, (pullError: Error | null, stream?: NodeJS.ReadableStream) => {
              pullSignal.removeEventListener('abort', onAbortBeforeAnswer);
              if (pullError) {
                reject(pullError);
                return;
              }

              if (!stream) {
                reject(new Error(`Docker did not provide a pull stream for ${image}`));
                return;
              }
              streamOpened = true;

              const onAbort = () => {
                this.logger.warn(`[pull-cancel] destroying pull stream for ${image}`);
                (stream as NodeJS.ReadableStream & { destroy?: (err?: Error) => void }).destroy?.(abortError());
                reject(abortError());
              };
              if (pullSignal.aborted) {
                onAbort();
                return;
              }
              pullSignal.addEventListener('abort', onAbort, { once: true });
              const cleanupAbort = () => pullSignal.removeEventListener('abort', onAbort);

              const modem = (
                this.docker as Dockerode & {
                  modem?: {
                    followProgress?: (
                      stream: NodeJS.ReadableStream,
                      onFinished: (error: Error | null, output: unknown[]) => void,
                      onProgress?: (event: DockerPullProgressEventMessage) => void,
                    ) => void;
                  };
                }
              ).modem;

              if (!modem?.followProgress) {
                cleanupAbort();
                reject(new Error('Docker pull progress tracking is unavailable'));
                return;
              }

              modem.followProgress(
                stream,
                (followError) => {
                  cleanupAbort();
                  if (followError || rateLimited) {
                    reject(followError ?? new Error(rateLimited));
                    return;
                  }

                  completedImages.add(image);
                  this.logger.info(`[pull] ${image}: done after ${secondsSince(imageStartedAt)}`);
                  emitProgress(image, 'complete');
                  resolve();
                },
                (event) => {
                  if (event?.error && isDockerHubRateLimitError(imagePullError(image, event.error))) {
                    rateLimited = event.error;
                  }

                  if (!firstEventSeen) {
                    firstEventSeen = true;
                    globalThis.clearTimeout(firstEventTimer);
                    this.logger.info(`[pull] ${image}: first event after ${secondsSince(imageStartedAt)} (${event?.status ?? 'no status'})`);
                  }

                  if (event?.id) {
                    const status = event.status ?? '';
                    if (isLayerEvent(status)) {
                      const ids = imageLayerIds.get(image) ?? new Set<string>();
                      ids.add(event.id);
                      imageLayerIds.set(image, ids);
                      if (isDownloadPhase(status)) {
                        imageDownloadStarted.add(image);
                      }
                    }
                    layerSnapshots.set(event.id, applyLayerEvent(layerSnapshots.get(event.id), event));
                  }

                  emitProgress(image);
                },
              );
            });
          })
            .catch(async (error) => {
              if (isAbortError(error)) {
                throw error;
              }
              // A sign-in has a limit of its own. Compose sends it, this download doesn't.
              if (rateLimited && (await composeMaySignInToDockerHub())) {
                this.logger.warn(
                  `[pull] ${image}: Docker Hub refused it without a sign-in, so it is left to Compose, which may have one: ${rateLimited}`,
                );
                completedImages.add(image);
                emitProgress(image, 'complete');
                return;
              }
              throw imagePullError(image, error);
            })
            .finally(() => globalThis.clearTimeout(firstEventTimer));
        }),
      );
    } catch (error) {
      if (timeoutReason === 'not-started') {
        throw new Error(
          `The download of ${notStartedImage} hasn't started: Docker sent nothing for ${Math.round(firstEventTimeoutMs / 60000)} minutes after the pull began. Check Docker/registry connectivity and retry.`,
        );
      }
      if (timeoutReason === 'inactivity') {
        throw new Error(
          `Image pull stalled with no progress for ${Math.round(inactivityTimeoutMs / 60000)} minutes. Check Docker/registry connectivity and retry.`,
        );
      }
      if (timeoutReason === 'overall') {
        throw new Error(
          `Image pull exceeded the ${Math.round(overallTimeoutMs / 60000)}-minute budget. Check Docker/registry connectivity and retry.`,
        );
      }
      throw error;
    } finally {
      if (inactivityTimer) {
        globalThis.clearTimeout(inactivityTimer);
      }
      globalThis.clearTimeout(overallTimer);
      globalThis.clearInterval(statusLogTimer);
      pullEnded = true;
      signal?.removeEventListener('abort', onCallerAbort);
    }
  }

  // Cache plugin availability because it does not change during the process, and
  // avoid spawning a probe for every Compose operation.
  private composePluginAvailable?: Promise<void>;

  private assertComposePluginAvailable(): Promise<void> {
    if (!this.composePluginAvailable) {
      this.composePluginAvailable = new Promise<void>((resolve, reject) => {
        const testCmd = spawn('docker', ['compose', 'version'], { stdio: 'pipe' });
        testCmd.on('close', (code) => {
          if (code === 0) {
            resolve();
          } else {
            reject(new Error(`docker compose not available (exit code: ${code})`));
          }
        });
        testCmd.on('error', reject);
      });
      // Clear failed probes so a later call can detect a recovered plugin.
      this.composePluginAvailable.catch(() => {
        this.composePluginAvailable = undefined;
      });
    }
    return this.composePluginAvailable;
  }

  private async runDockerCompose(command: string[], cwd: string, isCustomConfig: boolean, signal?: AbortSignal) {
    // Include the complete command in diagnostics.
    this.logger.debug(`Executing: ${command[0]} ${command.slice(1).join(' ')}`);

    if (!command[0]) {
      throw new Error('Command is empty');
    }

    // Avoid spawning a child for an operation that is already canceled.
    throwIfAborted(signal);

    // Use an internal signal so a stalled Compose command can time out without
    // being misclassified as a user cancellation. Otherwise, an unresponsive
    // daemon or stuck volume or network operation can leave the app in a
    // transitional state and hold `INSTALL_PIPELINE_MUTEX_KEY` indefinitely.
    // See `DEFAULT_APP_COMPOSE_TIMEOUT_MINUTES`.
    const controller = new AbortController();
    type ComposeTimeoutReason = 'inactivity' | 'overall';
    let timeoutReason: ComposeTimeoutReason | null = null;

    const inactivityTimeoutMs = DEFAULT_APP_COMPOSE_INACTIVITY_TIMEOUT_MS;
    const overallTimeoutMs = DEFAULT_APP_COMPOSE_TIMEOUT_MINUTES * 60 * 1000;

    let inactivityTimer: ReturnType<typeof globalThis.setTimeout> | undefined;
    const armInactivityTimer = () => {
      if (inactivityTimer) {
        globalThis.clearTimeout(inactivityTimer);
      }
      inactivityTimer = globalThis.setTimeout(() => {
        if (!controller.signal.aborted) {
          timeoutReason = 'inactivity';
          this.logger.warn(`[compose-timeout] '${command.join(' ')}' produced no output for ${Math.round(inactivityTimeoutMs / 60000)}m — aborting`);
          controller.abort();
        }
      }, inactivityTimeoutMs);
      inactivityTimer.unref?.();
    };

    const overallTimer = globalThis.setTimeout(() => {
      if (!controller.signal.aborted) {
        timeoutReason = 'overall';
        this.logger.warn(`[compose-timeout] '${command.join(' ')}' exceeded ${Math.round(overallTimeoutMs / 60000)}m — aborting`);
        controller.abort();
      }
    }, overallTimeoutMs);
    overallTimer.unref?.();

    const onCallerAbort = () => {
      if (!controller.signal.aborted) {
        controller.abort();
      }
    };
    if (signal?.aborted) {
      onCallerAbort();
    } else {
      signal?.addEventListener('abort', onCallerAbort, { once: true });
    }
    armInactivityTimer();

    const composeSignal = controller.signal;

    // Passing `signal` makes Node send SIGTERM to the child on abort. The Compose
    // plugin can outlive its Docker CLI wrapper, so add explicit SIGKILL
    // escalation to terminate the process tree after cancellation or timeout.
    const cmd = spawn(command[0], command.slice(1), {
      cwd, // Set working directory to compose file's directory
      signal: composeSignal,
      // Only an app's compose comes through here, and it must not expand the Hub's secrets.
      env: appComposeEnvironment(),
    });
    const stdout: string[] = [];
    const stderr: string[] = [];

    // Track the `close` event because `cmd.killed` indicates only that Node sent a
    // signal. It becomes true before the process exits and cannot gate escalation.
    let closed = false;
    let abortHandled = false;
    let sigkillTimer: ReturnType<typeof setTimeout> | undefined;
    const onAbort = () => {
      // Keep this idempotent because the abort event and post-registration check
      // can both invoke it.
      if (abortHandled) {
        return;
      }
      abortHandled = true;
      // Node has already sent SIGTERM through `{ signal }`. Escalate if the
      // Compose process tree remains after the grace period.
      this.logger.warn(
        `[compose-cancel] aborting '${command.join(' ')}' (pid=${cmd.pid}); SIGTERM sent, escalating to SIGKILL in ${COMPOSE_CANCEL_SIGKILL_GRACE_MS}ms if needed`,
      );
      sigkillTimer = setTimeout(() => {
        if (!closed) {
          this.logger.warn(`[compose-cancel] SIGKILL '${command.join(' ')}' (pid=${cmd.pid})`);
          cmd.kill('SIGKILL');
        }
      }, COMPOSE_CANCEL_SIGKILL_GRACE_MS);
    };
    composeSignal.addEventListener('abort', onAbort, { once: true });
    // If the signal aborts between `spawn()` and listener registration, the event
    // has already fired. Start escalation explicitly to close that race.
    if (composeSignal.aborted) {
      onAbort();
    }

    try {
      // Preserve a `null` exit code for signal termination so the process cannot
      // be mistaken for a successful zero exit.
      const exitCode = await new Promise<number | null>((resolve, reject) => {
        cmd.on('error', (error: NodeJS.ErrnoException) => {
          // Ignore only the `AbortError` emitted by `spawn({ signal })`. The
          // `close` handler settles cancellation with the SIGKILL backstop;
          // rejecting here would let `finally` cancel escalation too early. Reject
          // every other error, including during abort, because a process that
          // never started emits no `close` event and would leave the promise pending.
          if (isAbortError(error)) {
            return;
          }
          this.logger.error(`Failed to spawn ${command[0]}: ${error.message}`);
          if (error.code === 'ENOEXEC') {
            this.logger.error(`${command[0]} binary cannot be executed. This usually means the binary is corrupted or for the wrong architecture.`);
          }
          reject(error);
        });
        cmd.stdout.on('data', (data: Buffer | string) => {
          armInactivityTimer();
          this.logger.debug(`${command[0]}: ${String(data).trim()}`);
          stdout.push(String(data).trim());
        });
        cmd.stderr.on('data', (data: Buffer | string) => {
          armInactivityTimer();
          this.logger.debug(`${command[0]}: ${String(data).trim()}`);
          stderr.push(String(data).trim());
        });
        cmd.on('close', (code: number | null) => {
          closed = true;
          resolve(code);
        });
      });

      if (composeSignal.aborted) {
        // Report internal stall and budget timeouts as failures so installation
        // records `install_failed` and releases the pipeline mutex instead of
        // treating them as user cancellations.
        if (timeoutReason === 'inactivity') {
          throw new Error(
            `'${command.join(' ')}' produced no output for ${Math.round(inactivityTimeoutMs / 60000)} minutes and was aborted. Check Docker daemon/network connectivity and retry.`,
          );
        }
        if (timeoutReason === 'overall') {
          throw new Error(
            `'${command.join(' ')}' exceeded the ${Math.round(overallTimeoutMs / 60000)}-minute budget and was aborted. Check Docker daemon/network connectivity and retry.`,
          );
        }
        // A nonzero exit caused by the caller's relayed SIGTERM or SIGKILL is a
        // cancellation, not a configuration failure.
        throw abortError();
      }

      if (exitCode !== 0) {
        this.logger.info(`${command[0]} exited with code ${exitCode}`);
        if (isCustomConfig) {
          this.logger.warn('User-config detected, please make sure your configuration is correct before opening an issue');
        }
        // Signal termination and stdout-only tools can leave stderr empty. Fall
        // back to the command and exit code instead of throwing an empty error.
        const stderrMessage = stderr.pop();
        throw new Error(stderrMessage || `${command.join(' ')} exited with code ${exitCode}`);
      }

      return { success: true, stdout: stdout.join(''), stderr: stderr.join('') };
    } finally {
      if (sigkillTimer) {
        clearTimeout(sigkillTimer);
      }
      composeSignal.removeEventListener('abort', onAbort);
      if (inactivityTimer) {
        globalThis.clearTimeout(inactivityTimer);
      }
      globalThis.clearTimeout(overallTimer);
      signal?.removeEventListener('abort', onCallerAbort);
    }
  }

  public getLogsStream = async (maxLines: number, appUrn?: AppUrn) => {
    try {
      const { args } = appUrn ? await this.getBaseComposeArgsApp(appUrn, { existingContainers: true }) : await this.getBaseComposeArgsHub();

      const logArgs = ['logs', '--follow', '-n', maxLines.toString()];
      if (!appUrn) {
        logArgs.push(hubContainerName());
      }
      args.push(...logArgs);

      const canUseDockerComposePlugin = await this.isDockerComposePluginAvailable();
      if (!canUseDockerComposePlugin) {
        this.logger.warn('docker compose plugin not available for logs, falling back to docker-compose binary');
      }

      // An app's compose must not expand the Hub's secrets (`appComposeEnvironment`); the Hub's own keeps its environment.
      const spawnOptions = appUrn ? { stdio: 'pipe' as const, env: appComposeEnvironment() } : { stdio: 'pipe' as const };
      const logs = canUseDockerComposePlugin ? spawn('docker', ['compose', ...args], spawnOptions) : spawn('docker-compose', args, spawnOptions);

      logs.on('error', (error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOEXEC') {
          this.logger.error('docker-compose binary cannot be executed. Please ensure docker compose plugin is available.');
        }
      });

      logs.on('error', () => {
        logs.kill('SIGINT');
      });

      if (!logs.stdout) {
        throw new InternalServerErrorException('Docker output stream not available');
      }

      return {
        on: logs.stdout.on.bind(logs.stdout),
        kill: () => logs.kill('SIGINT'),
      };
    } catch (error) {
      this.logger.error('Error getting log stream', error);
      throw new InternalServerErrorException('Error getting log stream');
    }
  };

  private async isDockerComposePluginAvailable() {
    const probe = spawn('docker', ['compose', 'version'], { stdio: 'ignore' });

    return await new Promise<boolean>((resolve) => {
      probe.on('close', (code) => {
        resolve(code === 0);
      });
      probe.on('error', () => {
        resolve(false);
      });
    });
  }

  public getLogsDownloadStream = async (appUrn?: AppUrn) => {
    try {
      const { args } = appUrn ? await this.getBaseComposeArgsApp(appUrn, { existingContainers: true }) : await this.getBaseComposeArgsHub();

      const logArgs = ['logs', '--no-color'];
      if (!appUrn) {
        logArgs.push(hubContainerName());
      }
      args.push(...logArgs);

      const canUseDockerComposePlugin = await this.isDockerComposePluginAvailable();
      if (!canUseDockerComposePlugin) {
        this.logger.warn('docker compose plugin not available for log download, falling back to docker-compose binary');
      }

      // An app's compose must not expand the Hub's secrets (`appComposeEnvironment`); the Hub's own keeps its environment.
      const spawnOptions = appUrn ? { stdio: 'pipe' as const, env: appComposeEnvironment() } : { stdio: 'pipe' as const };
      const logs = canUseDockerComposePlugin ? spawn('docker', ['compose', ...args], spawnOptions) : spawn('docker-compose', args, spawnOptions);

      logs.on('error', (error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOEXEC') {
          this.logger.error('docker-compose binary cannot be executed. Please ensure docker compose plugin is available.');
        }
      });

      logs.on('error', () => {
        logs.kill('SIGINT');
      });

      if (!logs.stdout || !logs.stderr) {
        throw new InternalServerErrorException('Docker output stream not available');
      }

      return {
        stdout: logs.stdout,
        stderr: logs.stderr,
        kill: () => logs.kill('SIGINT'),
      };
    } catch (error) {
      this.logger.error('Error getting log download stream', error);
      throw new InternalServerErrorException('Error getting log download stream');
    }
  };

  /**
   * Returns exposed host ports for an app's containers.
   *
   * Docker Compose resolves dynamically assigned port mappings when the manifest
   * or app environment does not provide a concrete host port.
   *
   * @param appUrn App URN.
   */
  public async getExposedPorts(appUrn: AppUrn): Promise<number[]> {
    try {
      // Preserve the existing app configuration read before inspecting its Compose file.
      await this.getBaseComposeArgsApp(appUrn);
      const composeFile = await this.appFilesManager.getDockerComposeYaml(appUrn);
      const _composeDir = path.dirname(composeFile.path);

      // Read service declarations to discover their port mappings.
      const composeJson = await this.appFilesManager.getDockerComposeJson(appUrn);
      if (!composeJson.content) {
        this.logger.warn(`No compose JSON found for ${appUrn}`);
        return [];
      }

      const composeContent = composeJson.content as { services?: Record<string, { ports?: string[] }> };
      const services = composeContent.services || {};

      const exposedPorts: number[] = [];

      // Resolve each declared mapping to a concrete host port.
      for (const [serviceName, serviceConfig] of Object.entries(services)) {
        if (!serviceConfig.ports || serviceConfig.ports.length === 0) {
          continue;
        }

        // Port mappings use `hostPort:containerPort` or `${VAR}:containerPort`.
        for (const portMapping of serviceConfig.ports) {
          const [hostPortStr, containerPort] = portMapping.split(':');

          // Ignore mappings without an explicit host-side segment.
          if (!hostPortStr) {
            continue;
          }

          // Resolve either a numeric port or an environment reference.
          let hostPort: number | null = null;

          // Numeric host ports need no environment lookup.
          const parsedPort = Number.parseInt(hostPortStr, 10);
          if (!Number.isNaN(parsedPort)) {
            hostPort = parsedPort;
          } else if (hostPortStr.startsWith('${') && hostPortStr.endsWith('}')) {
            // Resolve variable mappings, such as `${APP_PORT}`, from `app.env`.
            const varName = hostPortStr.slice(2, -1);
            const appEnv = await this.appFilesManager.getAppEnv(appUrn);
            const envLines = appEnv.content?.split('\n') || [];

            for (const line of envLines) {
              const match = line.match(new RegExp(`^${varName}=(.+)$`));
              if (match?.[1]) {
                const value = match[1].trim();
                const portValue = Number.parseInt(value, 10);
                if (!Number.isNaN(portValue)) {
                  hostPort = portValue;
                  break;
                }
              }
            }
          }

          // Ask Compose for the runtime mapping when static resolution is insufficient.
          if (hostPort === null && containerPort) {
            try {
              // Compose reports the host address and dynamically assigned port.
              const portResult = await this.composeApp(appUrn, `port ${serviceName} ${containerPort}`);
              const portOutput = portResult.stdout.trim();

              // Parse address formats such as `0.0.0.0:32768` and `::1:32768`.
              if (portOutput) {
                const parts = portOutput.split(':');
                if (parts.length > 0) {
                  const lastPart = parts[parts.length - 1];
                  if (lastPart) {
                    const resolvedPort = Number.parseInt(lastPart, 10);
                    if (!Number.isNaN(resolvedPort)) {
                      hostPort = resolvedPort;
                    }
                  }
                }
              }
            } catch (error) {
              // A container that has not started yet has no runtime port mapping.
              this.logger.debug(`Could not get port for service ${serviceName} (container may not be running): ${error}`);
            }
          }

          if (hostPort !== null && !exposedPorts.includes(hostPort)) {
            exposedPorts.push(hostPort);
          }
        }
      }

      return exposedPorts.sort((a, b) => a - b);
    } catch (error) {
      this.logger.error(`Error getting exposed ports for ${appUrn}:`, error);
      return [];
    }
  }

  /** Restarts a named container through the system Docker CLI. */
  public async restartContainer(containerName: string): Promise<void> {
    this.logger.info(`Restarting container: ${containerName}`);
    // Do not time-box `docker restart`. It honors each container's
    // `stop_grace_period`, which some apps set to 60–120 seconds, and callers such
    // as `AppsService.resolveAppAvailability` restart arbitrary containers. A
    // short limit would reject healthy restarts while the daemon completes them.
    return new Promise((resolve, reject) => {
      const cmd = spawn('docker', ['restart', containerName]);

      cmd.on('close', (code) => {
        if (code === 0) {
          this.logger.info(`Container ${containerName} restarted successfully`);
          resolve();
        } else {
          this.logger.error(`Failed to restart container ${containerName}, exit code: ${code}`);
          reject(new Error(`Failed to restart container ${containerName}`));
        }
      });

      cmd.on('error', (err) => {
        this.logger.error(`Error spawning docker restart command: ${err}`);
        reject(err);
      });
    });
  }

  /** Called only by a paired appliance. Local source runs must never migrate an installed connector. */
  public async ensureHubTunnel(composeFile: string, running: boolean, forceRecreate: boolean): Promise<void> {
    await ensureTunnelOrigin(this.docker, hubContainerName(), composeFile, running && !forceRecreate, async (overlay) => {
      await this.ensureContainerRunning('cloudflared', { composeFile, profile: 'cloudflare', forceRecreate, overlay });
    });
    await this.ensureTraefikOnEdgeNetwork();
  }

  /**
   * Brings a Hub stack service to its current compose definition and makes sure it runs.
   *
   * `compose up <service>` runs first, not `docker restart`. Compose compares the container's
   * `com.docker.compose.config-hash` label with the file, so it leaves an unchanged running
   * container alone, starts a stopped one, and replaces one created from an older definition.
   * `docker restart` only restarts whatever exists. On beta-max (2026-09-17) the cloudflared
   * container had been created on 2026-09-08 with its token mount at `<data dir>/tunnel`; the
   * compose file has since moved that mount to `<data dir>/../tunnel`, where the Hub writes the
   * token. The Hub boot logged "Container cloudflared restarted successfully", and the container
   * kept exiting 255 on "Failed to read token file" (restart count 46 when inspected) while the
   * public hostname returned 530.
   *
   * Pass `forceRecreate` after rewriting a file the service reads only at startup, such as the
   * tunnel token. The definition is unchanged in that case, so compose alone would keep the old
   * process.
   *
   * If stale networking blocks startup, remove the container and force-create it. If no compose
   * CLI works at all, restart the existing container so a stopped tunnel still comes back, and
   * log why its definition could not be checked.
   */
  public async ensureContainerRunning(
    containerName: string,
    opts: { composeFile: string; profile?: string; forceRecreate?: boolean; overlay?: string },
  ): Promise<void> {
    try {
      await this.composeUpService(containerName, opts);
    } catch (upError) {
      if (upError instanceof ComposeCliUnavailableError) {
        this.logger.error(upError.message);
        try {
          await this.restartContainer(containerName);
        } catch {
          // A missing container cannot be restarted; the compose diagnosis is the useful error.
          throw upError;
        }
        this.logger.warn(`Restarted the existing ${containerName} container without checking it against the compose file.`);
        return;
      }
      // After `compose down` recreates a network, an exited container can retain
      // the deleted network ID. Remove and force-create that container when plain
      // `compose up` fails with a stale-network error.
      if (!isStaleContainerNetworkError(upError)) {
        throw upError;
      }
      this.logger.warn(
        `compose up ${containerName} failed with stale networking (${upError instanceof Error ? upError.message : String(upError)}); removing container and force-recreating...`,
      );
      // A failed removal still lets the force-recreate below report the real error.
      await this.removeContainer(containerName);
      await this.composeUpService(containerName, { ...opts, forceRecreate: true });
    }
  }

  /**
   * Joins the Hub, Traefik and the Private VPN sidecar to an app's own networks after a successful `up`.
   *
   * Each app is on a network of its own and on no network another app is on (see "App networks" in
   * docs/system/backend.md), so these three reach it there:
   *
   * - The Hub, under the aliases `ci-hub` and `ci-os-hub`, because apps are handed inference and the
   *   Hub API at `http://ci-hub:<port>/...`, from any of their services.
   * - Traefik, at the subnet's last host address (`traefikAddressOnAppSubnet`), to route to the app.
   *   The app is told that address as the one hop it may trust (`HUB_TRUSTED_PROXY_CIDRS`).
   * - The Private VPN sidecar, when it runs, because `tailscale serve` there proxies to the app's
   *   container address on this network (`getAppNetworkTarget`).
   *
   * None of them looks anything up by name on these networks. On a container with several networks
   * Docker answers a name from whichever network claims it first, and an app names its own services:
   * the Hub's own services and the Hub itself are pinned in /etc/hosts (`extra_hosts` in the compose
   * file), and the Hub reaches an app's services by address (`DockerReadFacade.getAppServiceAddress`).
   *
   * `GwPriority: -1` keeps each container's default route on the network it booted with. A network
   * connected to a running container otherwise takes the route over when it sorts first (Docker 29.8),
   * and its own calls would then leave from the app subnet.
   *
   * An `internal` app network is left alone: that flag is complete isolation, and joining it would give
   * those containers a path out.
   *
   * Never throws. A failed join is logged; it must not fail the `up` that just succeeded.
   */
  public async attachHubToAppNetworks(appUrn: AppUrn): Promise<void> {
    if (await this.skipsNetworkHotAttach(HUB_APP_NETWORK_GAP, HUB_APP_NETWORK_CONSEQUENCE)) {
      return;
    }
    await this.joinAppNetworkMembers(await this.listComposeProjectNetworks(appUrn));
  }

  /**
   * Whether Hub runs on Apple container (socktainer) rather than Docker, read from `GET /version`.
   *
   * An unreachable daemon is not an answer: this returns false without remembering it, so the next
   * call asks again instead of pinning the wrong engine for the life of the process.
   */
  public async isAppleContainerEngine(): Promise<boolean> {
    if (this.appleContainerEngine !== undefined) {
      return this.appleContainerEngine;
    }
    let apple: boolean;
    try {
      apple = isSocktainerVersion(await this.docker.version());
    } catch {
      return false;
    }
    // Two first calls can both reach here; the first to resume records the answer and warns.
    if (this.appleContainerEngine === undefined) {
      this.appleContainerEngine = apple;
      if (apple) {
        this.logger.warn(APPLE_CONTAINER_ENGINE_NOTICE);
      }
    }
    return this.appleContainerEngine;
  }

  /**
   * True, with one warning per `gap`, when the engine cannot attach a running container to a network.
   *
   * socktainer answers `network connect` and `disconnect` with success and changes nothing: Apple
   * container fixes a container's networks when it is created. Calling it anyway would log
   * "Attached …" for a join that never happened.
   */
  private async skipsNetworkHotAttach(gap: string, consequence: string): Promise<boolean> {
    if (!(await this.isAppleContainerEngine())) {
      return false;
    }
    if (!this.warnedAppleContainerGaps.has(gap)) {
      this.warnedAppleContainerGaps.add(gap);
      this.logger.warn(`${gap}: Apple container cannot attach or detach a running container's networks. ${consequence}`);
    }
    return true;
  }

  /**
   * Re-joins every app network after the Hub, Traefik or the VPN sidecar is recreated, then takes any
   * app container still on a shared Hub network off it.
   *
   * An update that replaces one of those containers drops every network connected in place. Running
   * apps are not composed again, so without this they would go unreachable, or back to
   * `ENOTFOUND ci-hub`, until their next `up`. An app container composed before apps stopped sharing a
   * network is still on `ci-hub_network` until its next `up`; {@link moveAppsOffSharedNetworks} takes
   * it off now rather than then.
   *
   * Returns the apps taken off a shared network. Each must be recreated: its containers still carry the
   * `traefik.docker.network` label naming the network they left, and Traefik then routes to whichever
   * network they are on first, which can be a link network Traefik is not on. Their env also still
   * holds the Memory URL and trusted Traefik hop from the shared network.
   */
  public async ensureHubOnAppNetworks(): Promise<AppUrn[]> {
    if (await this.skipsNetworkHotAttach(HUB_APP_NETWORK_GAP, HUB_APP_NETWORK_CONSEQUENCE)) {
      return [];
    }
    const [current, legacy] = await Promise.all([
      this.listNetworksSafe({ filters: { label: [`${HUB_MANAGED_LABEL}=true`] } }),
      this.listNetworksSafe({ filters: { label: [`${LEGACY_HUB_MANAGED_LABEL}=true`] } }),
    ]);
    const byId = new Map<string, AppProjectNetwork>();
    for (const network of [...current, ...legacy]) {
      if (network.Id) {
        byId.set(network.Id, network);
      }
    }
    await this.joinAppNetworkMembers([...byId.values()]);
    const moved = await this.moveAppsOffSharedNetworks();
    this.notifyAppNetworksSettled(null);
    return moved;
  }

  /**
   * Called after an app's containers come up and the Hub, Traefik and the VPN sidecar have joined its
   * network (`appUrn`), or after every app network was re-joined at boot (`null`). `AppLinkService`
   * listens, to put the app's new containers back on the networks linking it to other apps. A listener
   * runs in the background; one that throws is logged. Returns the function that stops listening.
   */
  public onAppNetworksSettled(listener: (appUrn: AppUrn | null) => Promise<void> | void): () => void {
    this.appNetworkListeners.add(listener);
    return () => {
      this.appNetworkListeners.delete(listener);
    };
  }

  private notifyAppNetworksSettled(appUrn: AppUrn | null): void {
    for (const listener of this.appNetworkListeners) {
      void Promise.resolve()
        .then(() => listener(appUrn))
        .catch((error: unknown) => {
          this.logger.warn(`App network listener failed for ${appUrn ?? 'every app'}: ${error instanceof Error ? error.message : String(error)}`);
        });
    }
  }

  /**
   * Disconnects every app container from the shared Hub networks (`ci-hub_network`, `ci-os-hub_network`).
   *
   * Every app's main container used to join them, where any other app could reach it without the Hub
   * login and claim a name other containers looked up. The compose builder no longer puts an app there,
   * but a container keeps the networks it was created with until its next `up`. The Hub, Traefik and the
   * VPN sidecar are on the app's own network by now (see {@link ensureHubOnAppNetworks}), so the app
   * stays reachable; whatever reached it over the shared network from another app no longer does.
   *
   * Only containers that carry an app URN label are touched. Returns the apps that had one, to be
   * recreated (see {@link ensureHubOnAppNetworks}). Never throws.
   */
  public async moveAppsOffSharedNetworks(): Promise<AppUrn[]> {
    const moved = new Set<AppUrn>();
    if (await this.skipsNetworkHotAttach(SHARED_NETWORK_GAP, SHARED_NETWORK_CONSEQUENCE)) {
      return [];
    }
    for (const networkName of HUB_NETWORK_NAMES) {
      let containers: Array<{ Id?: string; Names?: string[]; Labels?: Record<string, string> }>;
      try {
        containers = await this.docker.listContainers({ all: true, filters: { network: [networkName] } });
      } catch (error) {
        this.logger.warn(`Could not list the containers on ${networkName}: ${error instanceof Error ? error.message : String(error)}`);
        continue;
      }
      for (const container of containers ?? []) {
        const appUrn = appUrnFromLabels(container.Labels) as AppUrn | undefined;
        if (!container.Id || !appUrn) {
          continue;
        }
        moved.add(appUrn);
        const name = container.Names?.[0]?.replace(/^\//, '') || container.Id;
        try {
          await this.docker.getNetwork(networkName).disconnect({ Container: container.Id, Force: true });
          this.logger.info(`Took ${name} off ${networkName}: apps no longer share a network`);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          if (/not connected|no such/i.test(message)) {
            continue;
          }
          this.logger.warn(`Could not take ${name} off ${networkName}: ${message}. Other apps can reach it there until its next start.`);
        }
      }
    }
    return [...moved];
  }

  /**
   * Leaves an app's networks before `down` or before the Hub deletes them, for the Hub, Traefik and the
   * VPN sidecar alike, a stopped Traefik or sidecar included: one left on a network that is then deleted
   * cannot be started again (see {@link appNetworkMembers}).
   *
   * Compose treats an extra container on the network as "still in use" and keeps the network.
   * Infrastructure networks (the Hub's own, the edge) are never disconnected. External networks a user
   * compose file brought in are left too: they were never joined.
   *
   * Never throws.
   */
  public async detachHubFromAppNetworks(appUrn: AppUrn): Promise<void> {
    // Nothing was joined on Apple container, so there is nothing to leave. No warning: attach already
    // said so once, and an uninstall is not the moment to repeat it.
    if (await this.isAppleContainerEngine()) {
      return;
    }
    const members = await this.appNetworkMembers();
    if (members.length === 0) {
      return;
    }

    for (const network of await this.listComposeProjectNetworks(appUrn)) {
      const id = network.Id;
      const name = network.Name;
      if (!id || !name || this.isInfrastructureNetwork(name) || network.Labels?.['com.docker.compose.network.external'] === 'true') {
        continue;
      }
      for (const member of members) {
        if (!member.networks.has(name)) {
          continue;
        }
        try {
          await this.docker.getNetwork(id).disconnect({ Container: member.name, Force: true });
          this.logger.info(`Detached ${member.name} from ${name}`);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          if (/not connected/i.test(message)) {
            continue;
          }
          this.logger.warn(
            `Could not detach ${member.name} from ${name}: ${message}. The app network may survive compose down while this container is still on it.`,
          );
        }
      }
    }
  }

  private async joinAppNetworkMembers(networks: AppProjectNetwork[]): Promise<void> {
    const members = await this.appNetworkMembers();
    if (!members.some((member) => member.role === 'hub')) {
      this.logger.debug('Hub container is not running; not joining app networks');
      return;
    }

    for (const network of networks) {
      const id = network.Id;
      const name = network.Name;
      if (!id || !name || this.isInfrastructureNetwork(name) || network.Labels?.['com.docker.compose.network.external'] === 'true') {
        continue;
      }
      if (members.every((member) => member.networks.has(name))) {
        continue;
      }

      let inspected: { Internal?: boolean; IPAM?: { Config?: Array<{ Subnet?: string }> | null } } | undefined;
      try {
        inspected = await this.docker.getNetwork(id).inspect();
      } catch (error) {
        this.logger.warn(`Could not inspect ${name} before joining it: ${error instanceof Error ? error.message : String(error)}`);
        continue;
      }
      if (inspected?.Internal === true) {
        this.logger.info(`Not joining ${name}: it is an internal network, so containers on it stay cut off from the Hub`);
        continue;
      }
      const subnet = inspected?.IPAM?.Config?.find((config) => config.Subnet && !config.Subnet.includes(':'))?.Subnet;

      for (const member of members) {
        if (member.networks.has(name)) {
          continue;
        }
        if (await this.connectAppNetworkMember(id, name, member, subnet)) {
          member.networks.add(name);
        }
      }
    }
  }

  /** Connects one member to one app network. True when it is on it afterwards. */
  private async connectAppNetworkMember(id: string, name: string, member: AppNetworkMember, subnet: string | undefined): Promise<boolean> {
    const fixed = member.role === 'traefik' ? traefikAddressOnAppSubnet(subnet) : null;
    // `GwPriority` is newer than the dockerode typings (Engine API 1.48).
    const endpoint = (address: string | null) => ({
      ...(address ? { IPAMConfig: { IPv4Address: address } } : {}),
      Aliases: member.aliases,
      GwPriority: -1,
    });
    try {
      await this.docker.getNetwork(id).connect({ Container: member.name, EndpointConfig: endpoint(fixed) } as never);
      this.logger.info(`Attached ${member.name} to ${name}${fixed ? ` at ${fixed}` : ''}`);
      return true;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (/already exists/i.test(message)) {
        return true;
      }
      if (fixed) {
        // An app container holds the address (see `traefikAddressOnAppSubnet`). Reachable beats trusted:
        // join where Docker says, and the app trusts no Traefik hop until its network is recreated.
        this.logger.warn(
          `Could not attach ${member.name} to ${name} at ${fixed}: ${message}. Joining at an address Docker picks; ` +
            'the app will not trust the client address Traefik forwards until its network is recreated (uninstall keeps data; a reinstall does it).',
        );
        try {
          await this.docker.getNetwork(id).connect({ Container: member.name, EndpointConfig: endpoint(null) } as never);
          this.logger.info(`Attached ${member.name} to ${name}`);
          return true;
        } catch (retryError) {
          this.logger.warn(`Could not attach ${member.name} to ${name}: ${retryError instanceof Error ? retryError.message : String(retryError)}`);
          return false;
        }
      }
      this.logger.warn(`Could not attach ${member.name} to ${name}: ${message}. ${APP_NETWORK_MEMBER_CONSEQUENCE[member.role]}`);
      return false;
    }
  }

  private isInfrastructureNetwork(name: string): boolean {
    return HUB_INFRASTRUCTURE_NETWORK_NAMES.includes(name) || name.startsWith(APP_LINK_NETWORK_PREFIX);
  }

  private async listComposeProjectNetworks(appUrn: AppUrn): Promise<AppProjectNetwork[]> {
    const projectName = this.getComposeProjectName(appUrn);
    return this.listNetworksSafe({ filters: { label: [`com.docker.compose.project=${projectName}`] } });
  }

  private async listNetworksSafe(options: Parameters<Dockerode['listNetworks']>[0]): Promise<AppProjectNetwork[]> {
    try {
      const listed = await this.docker.listNetworks(options);
      return Array.isArray(listed) ? listed : [];
    } catch (error) {
      this.logger.warn(`Failed to list Docker networks: ${error instanceof Error ? error.message : String(error)}`);
      return [];
    }
  }

  /**
   * The containers that join every app network, each with the networks it is on now: the running Hub
   * (under whichever name this process was started with), and Traefik and the Private VPN sidecar
   * whether they are running or not.
   *
   * Stopped ones count. Docker lets a stopped container join and leave networks; it applies them at its
   * next start. Counting only running ones left a Traefik that was down (it failed its bind mount at
   * boot, when the host's data folder mounted a second after Docker started) off every network an app
   * created meanwhile, and still on the ones `compose down` deleted: Docker then refused to start it
   * ("network <id> not found"), and every tunnelled hostname stayed dead until it was recreated by hand.
   *
   * An image-only update can still run the Hub as `ci-os-hub`. Apps are given the name `hubContainerName`
   * returns, and the Hub is connected under both names.
   */
  private async appNetworkMembers(): Promise<AppNetworkMember[]> {
    const members: AppNetworkMember[] = [];
    const hubName = await this.runningHubContainerName();
    if (hubName) {
      const networks = await this.containerNetworkNames(hubName);
      if (networks) {
        members.push({ name: hubName, role: 'hub', aliases: [DEFAULT_HUB_CONTAINER_NAME, LEGACY_HUB_CONTAINER_NAME], networks });
      }
    }
    for (const [name, role] of [
      [TRAEFIK_CONTAINER_NAME, 'traefik'],
      [TAILSCALE_SIDECAR_CONTAINER_NAME, 'vpn'],
    ] as const) {
      // Absent is ordinary (no VPN sidecar on most Hubs), so not worth a warning.
      const networks = await this.containerNetworkNames(name, { absentIsQuiet: true });
      if (networks) {
        // No alias: nothing on an app network needs to reach either by name.
        members.push({ name, role, aliases: [], networks });
      }
    }
    return members;
  }

  /** The networks a container is on, or null when it cannot be inspected (quietly, with `absentIsQuiet`). */
  private async containerNetworkNames(name: string, { absentIsQuiet = false }: { absentIsQuiet?: boolean } = {}): Promise<Set<string> | null> {
    try {
      const info = await this.docker.getContainer(name).inspect();
      return new Set(Object.keys(info?.NetworkSettings?.Networks ?? {}));
    } catch (error) {
      if (!absentIsQuiet) {
        this.logger.warn(`Could not inspect ${name} to see which app networks it is on: ${error instanceof Error ? error.message : String(error)}`);
      }
      return null;
    }
  }

  /** The running Hub container, under whichever name this process was started with. */
  private async runningHubContainerName(): Promise<string | null> {
    const names = [...new Set([hubContainerName(), ...HUB_CONTAINER_NAMES])];
    for (const name of names) {
      try {
        const info = await this.docker.getContainer(name).inspect();
        if (info?.State?.Running) {
          return (info.Name ?? `/${name}`).replace(/^\//, '');
        }
      } catch {
        // The other historical name may be the one that is running.
      }
    }
    return null;
  }

  /**
   * Puts a running Traefik on the edge network, at its fixed address, when it is not there yet.
   *
   * cloudflared shares only the edge network with Traefik, so the tunnel's `traefik:80` resolves only while
   * Traefik is there too. The two are created together by a full `up`, but not always: a Hub rolled
   * with `up -d ci-hub` against the new compose file keeps the Traefik created before the edge
   * network existed, and when this Hub then recreates cloudflared (a re-pair, a recovered token, a
   * crash-looping tunnel at boot) compose creates the network for cloudflared alone, and every app
   * hostname returns 502 until someone runs a full `up`.
   *
   * Connected in place rather than recreated: recreating Traefik from inside the Hub would take the
   * Hub's compose and env file (see `ensureCloudflaredRunning` on the config hashes they disagree
   * on), not the host's `.env.dev`, which alone holds the fleet's HTTPS_PORT. `GwPriority: -1` keeps
   * its default route where it was: a network connected to a running container otherwise takes it
   * over when it sorts first (Docker 29.8), and Traefik's own connections to the host would then
   * leave from the edge subnet, outside what fleet firewalls admit from Docker bridges.
   *
   * Does nothing when the edge network does not exist (a compose file from before it, where
   * cloudflared shares the Hub network with Traefik) or Traefik is not running. Never throws: a
   * failure is logged with the command that fixes it.
   */
  public async ensureTraefikOnEdgeNetwork(): Promise<'attached' | 'present' | 'skipped' | 'failed'> {
    let traefikNetworks: Record<string, unknown>;
    try {
      await this.docker.getNetwork(HUB_EDGE_NETWORK_NAME).inspect();
      const traefik = await this.docker.getContainer(TRAEFIK_CONTAINER_NAME).inspect();
      if (!traefik?.State?.Running) {
        return 'skipped';
      }
      traefikNetworks = traefik.NetworkSettings?.Networks ?? {};
    } catch {
      return 'skipped';
    }

    if (traefikNetworks[HUB_EDGE_NETWORK_NAME]) {
      return 'present';
    }

    // A Traefik created with the edge network by a full `up` is 'present' above. One that predates
    // it cannot be joined in place here, so say what recreates it rather than log a join that did not happen.
    if (
      await this.skipsNetworkHotAttach(
        `Not attaching ${TRAEFIK_CONTAINER_NAME} to ${HUB_EDGE_NETWORK_NAME}`,
        'Tunnelled app hostnames cannot reach Traefik until it is recreated from the current compose file ' +
          "(`cihub up`, or `docker compose up -d traefik` with the stack's env file).",
      )
    ) {
      return 'failed';
    }

    const address = resolveEdgeHopAddress(process.env.HUB_EDGE_TRAEFIK_IP, DEFAULT_HUB_EDGE_TRAEFIK_IP);
    try {
      // `GwPriority` is newer than the dockerode typings (Engine API 1.48).
      const endpoint = { IPAMConfig: { IPv4Address: address }, Aliases: [TRAEFIK_CONTAINER_NAME], GwPriority: -1 };
      await this.docker.getNetwork(HUB_EDGE_NETWORK_NAME).connect({ Container: TRAEFIK_CONTAINER_NAME, EndpointConfig: endpoint } as never);
      this.logger.info(`Attached ${TRAEFIK_CONTAINER_NAME} to ${HUB_EDGE_NETWORK_NAME} at ${address}, where cloudflared reaches it`);
      return 'attached';
    } catch (error) {
      this.logger.warn(
        `Could not attach ${TRAEFIK_CONTAINER_NAME} to ${HUB_EDGE_NETWORK_NAME} at ${address}: ${error instanceof Error ? error.message : String(error)}. ` +
          'Tunnelled app hostnames cannot reach Traefik until it is recreated from the current compose file ' +
          "(`cihub up`, or `docker compose up -d traefik` with the stack's env file).",
      );
      return 'failed';
    }
  }

  /**
   * Starts Traefik when its container exists but is not running.
   *
   * Docker starts an `unless-stopped` container again when the daemon starts, and does not retry one
   * that fails then. Traefik bind-mounts single files from the Hub's data folder, so when that folder
   * is mounted after Docker starts (an encrypted home that unlocks at login, an encrypted or external
   * drive, a network share) its first start fails ("not a directory: Are you trying to mount a
   * directory onto a file?") and it stays down. The Hub, on named volumes, is healthy meanwhile, and
   * every tunnelled and LAN app hostname is dead. Tried again on a backoff for about a quarter of an
   * hour, so a folder that is mounted at login is picked up.
   *
   * A start refused for a network that no longer exists is answered by taking Traefik off that network
   * and trying again; the Hub joins it to the app networks that do exist (see
   * {@link appNetworkMembers}). Started in place, never recreated (see
   * {@link ensureTraefikOnEdgeNetwork} on why the Hub does not recreate Traefik).
   *
   * `absent` when there is no Traefik container to start. Never throws: a Traefik that still cannot
   * start is logged with the command that recreates it.
   */
  public async ensureTraefikRunning(
    retryDelaysMs: readonly number[] = TRAEFIK_START_RETRY_DELAYS_MS,
  ): Promise<'running' | 'started' | 'absent' | 'failed'> {
    let lastError = 'it was not running';
    for (const [attempt, delayMs] of retryDelaysMs.entries()) {
      if (delayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, delayMs));
      }

      let state: { Running?: boolean; Restarting?: boolean; Status?: string; Error?: string } | undefined;
      try {
        state = (await this.docker.getContainer(TRAEFIK_CONTAINER_NAME).inspect())?.State;
      } catch (error) {
        if (this.isResourceMissingError(error)) {
          return 'absent';
        }
        lastError = error instanceof Error ? error.message : String(error);
        continue;
      }
      // Running, or started by someone else between two attempts.
      if (state?.Running || state?.Restarting) {
        return 'running';
      }
      if (attempt === 0) {
        this.logger.warn(
          `${TRAEFIK_CONTAINER_NAME} is not running (${state?.Status ?? 'unknown'}${state?.Error ? `: ${state.Error}` : ''}); starting it`,
        );
      }

      try {
        await this.docker.getContainer(TRAEFIK_CONTAINER_NAME).start();
        this.logger.info(`Started ${TRAEFIK_CONTAINER_NAME}${attempt > 0 ? ` on attempt ${attempt + 1}` : ''}`);
        return 'started';
      } catch (error) {
        if ((error as { statusCode?: number }).statusCode === 304) {
          return 'running';
        }
        lastError = error instanceof Error ? error.message : String(error);
        if (isStaleContainerNetworkError(error)) {
          await this.leaveDeletedNetworks(TRAEFIK_CONTAINER_NAME);
        }
      }
    }

    this.logger.error(
      `Could not start ${TRAEFIK_CONTAINER_NAME}: ${lastError}. App hostnames, tunnelled and on the LAN, do not answer until it runs. ` +
        "Recreate it from the stack's compose file (`cihub up`, or `docker compose up -d --force-recreate traefik` with the stack's env file).",
    );
    return 'failed';
  }

  /**
   * Takes a stopped container off each network it is on that no longer exists, so Docker will start it.
   *
   * Docker refuses to start a container that names a deleted network ("network <id> not found"), and a
   * deleted network can still be left by its name with `Force`. One that was deleted and created again
   * under the same name is not touched: Docker finds it by name at start. Never throws.
   */
  private async leaveDeletedNetworks(containerName: string): Promise<void> {
    let networks: Record<string, { NetworkID?: string } | undefined>;
    try {
      networks = (await this.docker.getContainer(containerName).inspect())?.NetworkSettings?.Networks ?? {};
    } catch {
      return;
    }
    for (const [name, endpoint] of Object.entries(networks)) {
      try {
        await this.docker.getNetwork(name).inspect();
        continue;
      } catch (error) {
        if (!this.isResourceMissingError(error)) {
          continue;
        }
      }
      try {
        await this.docker.getNetwork(name).disconnect({ Container: containerName, Force: true });
        // A stopped container's endpoint often carries no network id, so show one only when there is one.
        const id = endpoint?.NetworkID ? ` (${endpoint.NetworkID.slice(0, 12)})` : '';
        this.logger.info(`Took ${containerName} off ${name}${id}, a network that no longer exists`);
      } catch (error) {
        this.logger.warn(
          `Could not take ${containerName} off ${name}, a network that no longer exists: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  }

  /**
   * Stops and removes a container, treating one that does not exist as removed.
   *
   * Returns false when Docker could not remove it, so a caller that needs the container gone can
   * try again later. Never throws.
   */
  public async removeContainer(containerName: string): Promise<boolean> {
    try {
      await this.runProcessBounded('docker', ['rm', '-f', containerName], {}, 30_000, `docker rm -f ${containerName}`);
      this.logger.info(`Removed container ${containerName}`);
      return true;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      // Older Docker CLIs exit non-zero from `rm -f` when there is nothing to remove.
      if (/no such container/i.test(message)) {
        return true;
      }
      this.logger.warn(`Could not remove container ${containerName}: ${message}`);
      return false;
    }
  }

  /**
   * Spawns a process and rejects if it exceeds `timeoutMs`.
   *
   * On timeout, send SIGTERM and then SIGKILL after a grace period so a stalled
   * `docker` or `docker compose` process cannot block its caller indefinitely.
   *
   * Normally, wait for the child's `close` event before rejecting so a retry does
   * not overlap a process that is still shutting down. A hard backstop unblocks
   * the caller if the child never exits. In that rare case, Docker serializes
   * overlapping daemon work by image or container name.
   *
   * Like `runDockerCompose`, this method kills only the Docker CLI, not its
   * process group. Pull and create work can continue in `dockerd`, where the
   * daemon deduplicates it and lets a retry attach safely.
   */
  private runProcessBounded(
    command: string,
    commandArgs: string[],
    spawnOptions: { cwd?: string; env?: NodeJS.ProcessEnv },
    timeoutMs: number,
    label: string,
  ): Promise<void> {
    return new Promise((resolve, reject) => {
      // Drain both default pipe streams so a verbose child cannot block on a full
      // buffer until the timeout.
      const cmd = spawn(command, commandArgs, spawnOptions);

      let stderr = '';
      let settled = false;
      let timedOut = false;
      let sigkillTimer: ReturnType<typeof setTimeout> | undefined;
      let backstopTimer: ReturnType<typeof setTimeout> | undefined;

      const timer = setTimeout(() => {
        if (settled) {
          return;
        }
        timedOut = true;
        this.logger.error(`${label} exceeded ${timeoutMs}ms — terminating (SIGTERM)`);
        cmd.kill('SIGTERM');
        sigkillTimer = setTimeout(() => {
          if (!settled) {
            cmd.kill('SIGKILL');
          }
        }, COMPOSE_CANCEL_SIGKILL_GRACE_MS);
        sigkillTimer.unref?.();
        backstopTimer = setTimeout(() => {
          if (settled) {
            return;
          }
          settled = true;
          this.logger.error(`${label}: child did not exit after SIGKILL`);
          reject(new Error(`${label} timed out after ${timeoutMs}ms`));
        }, COMPOSE_CANCEL_SIGKILL_GRACE_MS + PROCESS_EXIT_BACKSTOP_MS);
        backstopTimer.unref?.();
      }, timeoutMs);
      timer.unref?.();

      const clearTimers = () => {
        clearTimeout(timer);
        if (sigkillTimer) {
          clearTimeout(sigkillTimer);
        }
        if (backstopTimer) {
          clearTimeout(backstopTimer);
        }
      };

      // A `data` listener puts stdout in flowing mode. Capture stderr while also
      // draining it so neither pipe can stall the child.
      cmd.stdout?.on('data', () => undefined);
      cmd.stderr?.on('data', (data: Buffer) => {
        stderr += data.toString();
      });

      cmd.on('close', (code) => {
        clearTimers();
        if (settled) {
          return;
        }
        settled = true;
        if (code === 0) {
          // Honor a clean exit even if the timeout just sent SIGTERM. The process
          // completed successfully, so reporting a timeout would cause an
          // unnecessary retry.
          resolve();
        } else if (timedOut) {
          reject(new Error(`${label} timed out after ${timeoutMs}ms`));
        } else {
          reject(new Error(`${label} failed (exit ${code})${stderr.trim() ? `: ${stderr.trim()}` : ''}`));
        }
      });

      cmd.on('error', (err) => {
        clearTimers();
        if (settled) {
          return;
        }
        settled = true;
        reject(err);
      });
    });
  }

  /** Runs `fn` at least once and rejects with the final error after all attempts. */
  private async retryAsync(fn: () => Promise<void>, attempts: number, label: string): Promise<void> {
    const total = Math.max(1, attempts);
    let lastError: unknown;
    for (let attempt = 1; attempt <= total; attempt += 1) {
      try {
        await fn();
        return;
      } catch (error) {
        lastError = error;
        this.logger.warn(`${label} attempt ${attempt}/${total} failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    throw lastError instanceof Error ? lastError : new Error(`${label} failed after ${total} attempts`);
  }

  /**
   * Runs `<command> <args>` to completion and reports whether it exited 0, with the first line
   * of stderr (or the spawn error) as the reason when it did not.
   */
  private probeCommand(command: string, args: string[]): Promise<{ ok: boolean; detail: string }> {
    return new Promise((resolve) => {
      const probe = spawn(command, args, { stdio: 'pipe' });
      let stderr = '';
      probe.stderr?.on('data', (chunk) => {
        stderr += String(chunk);
      });
      probe.on('close', (code) => {
        const firstLine = stderr.trim().split('\n')[0]?.trim();
        resolve({ ok: code === 0, detail: firstLine || `exit ${code}` });
      });
      probe.on('error', (err) => resolve({ ok: false, detail: err.message }));
    });
  }

  /**
   * Picks the compose CLI for a Hub stack service the same way {@link composeApp} does for apps:
   * the `docker compose` plugin when it answers, otherwise the standalone `docker-compose` binary.
   *
   * The fallback is what kept apps working while cloudflared did not. The Hub image links its
   * bundled binary into `$DOCKER_CONFIG/cli-plugins` at start, and `ln` cannot create that
   * directory. On beta-ms-a2, beta-red, and beta-max (2026-09-17) `/data/.docker` existed without
   * `cli-plugins`, so `docker compose version` failed while `/usr/local/bin/docker-compose` was
   * present. Apps went through the fallback; this path hard-coded `docker compose` and failed
   * with "unknown flag: --env-file".
   */
  private async resolveComposeCli(serviceName: string): Promise<{ command: string; prefix: string[] }> {
    try {
      await this.assertComposePluginAvailable();
      return { command: 'docker', prefix: ['compose'] };
    } catch (pluginError) {
      const standalone = await this.probeCommand('docker-compose', ['version']);
      if (standalone.ok) {
        this.logger.warn(`docker compose plugin not available; using the docker-compose binary for ${serviceName}`);
        return { command: 'docker-compose', prefix: [] };
      }
      // Probed again only to put the plugin's own error text in the message.
      const plugin = await this.probeCommand('docker', ['compose', 'version']);
      throw new ComposeCliUnavailableError(
        describeComposeCliUnavailable({
          service: serviceName,
          pluginDetail: plugin.ok ? (pluginError instanceof Error ? pluginError.message : String(pluginError)) : plugin.detail,
          standaloneDetail: standalone.detail,
        }),
      );
    }
  }

  private async composeUpService(
    serviceName: string,
    opts: { composeFile: string; profile?: string; forceRecreate?: boolean; overlay?: string },
  ): Promise<void> {
    await repairHubDockerConfig(this.logger);
    const { command, prefix } = await this.resolveComposeCli(serviceName);
    const baseArgs = [...prefix];
    const runtimeComposeFile = path.join(this.config.get('directories').dataDir, 'docker-compose.yml');
    const spawnOptions: { cwd: string; env?: NodeJS.ProcessEnv } = { cwd: path.dirname(opts.composeFile) };

    if (opts.composeFile === runtimeComposeFile) {
      const envFilePath = this.config.get('envFilePath');
      baseArgs.push('--env-file', envFilePath);
      // Match the project name used by `start.ts` and package scripts so Compose
      // attaches to the running stack instead of creating another stack.
      const composeProjectName = process.env.CI_HUB_COMPOSE_PROJECT_NAME || 'ci-hub';
      baseArgs.push('--project-name', composeProjectName);

      // Inside the Hub container, Compose resolves relative bindings such as
      // `./tunnel` against `/data`. The host daemon would then interpret `/data`
      // on the host, not the Hub data directory. Set the host project directory
      // so bindings resolve below `ROOT_FOLDER_HOST`.
      const hostProjectDir = process.env.ROOT_FOLDER_HOST?.trim();
      if (hostProjectDir) {
        baseArgs.push('--project-directory', hostProjectDir);
      }

      // Use only the filename in `ENV_FILE` so Compose resolves `env_file`
      // correctly inside the container.
      spawnOptions.env = { ...process.env, ENV_FILE: path.basename(envFilePath) };
    }

    baseArgs.push('-f', opts.composeFile);
    if (opts.overlay) baseArgs.push('-f', opts.overlay);

    if (opts.profile) {
      baseArgs.push('--profile', opts.profile);
    }

    // Bound and retry service startup. Compose `pull_policy` downloads only an
    // image that is not already present, so cached images need no registry request
    // while cold pulls run within `COMPOSE_UP_TIMEOUT_MS`. Kill and retry a
    // stalled operation; completed image layers remain available across attempts.
    const upArgs = [...baseArgs, 'up', serviceName, '-d', '--no-build', '--no-deps'];
    if (opts.forceRecreate) {
      upArgs.push('--force-recreate');
    }
    const cli = [command, ...prefix].join(' ');
    this.logger.info(`Running: ${command} ${upArgs.join(' ')}`);
    await this.retryAsync(
      () => this.runProcessBounded(command, upArgs, spawnOptions, COMPOSE_UP_TIMEOUT_MS, `${cli} up ${serviceName}`),
      COMPOSE_OP_MAX_ATTEMPTS,
      `up ${serviceName}`,
    );
    this.logger.info(`Service ${serviceName} is up via ${cli}`);
  }

  /**
   * Whether an app came up after `compose up`: the one check install, retry, start and restart share.
   * Looks at the containers until {@link AppCameUpWatch} has an answer. A look Docker did not answer
   * says nothing, so the watch goes on. It throws only once Docker has not answered for its whole window.
   */
  public async waitForManagedAppContainersReady(
    appUrn: AppUrn,
    timing: AppCameUpTiming = APP_CAME_UP_TIMING,
  ): Promise<ManagedAppContainerVerification> {
    const startedAtMs = Date.now();
    const watch = new AppCameUpWatch(startedAtMs, timing, await this.appFilesManager.getOneShotServiceNames(appUrn));

    for (;;) {
      const look = await this.dockerReadFacade.lookAtManagedAppContainers(appUrn).catch((error: unknown) => {
        if (Date.now() - startedAtMs >= timing.settleWithinMs) {
          throw error;
        }
        return null;
      });
      const verdict = look && watch.judge(look, Date.now());
      if (verdict?.outcome === 'up') {
        if (verdict.failedOneShots.length > 0) {
          const { message, errorDetail } = await this.dockerReadFacade.describeAppCameUpFailure({
            outcome: 'failed',
            kind: 'exited',
            containers: verdict.failedOneShots,
            containersSeen: verdict.failedOneShots.length,
          });
          this.logger.warn(`[AppDiag] ${appUrn} came up, but a one-shot service failed: ${message}\n${errorDetail ?? ''}`);
        }
        return { ok: true, message: 'All containers came up' };
      }
      if (verdict?.outcome === 'failed') {
        return this.dockerReadFacade.describeAppCameUpFailure(verdict);
      }
      await new Promise((resolve) => setTimeout(resolve, timing.lookEveryMs));
    }
  }

  /**
   * Creates a pre-update snapshot of the app's volumes and data directory before an update begins.
   *
   * Discovers the app's host data directory, project containers, and Docker named volumes,
   * creating a snapshot copy of the host data directory and cataloging all volumes.
   *
   * @param appUrn App URN to snapshot.
   * @returns Snapshot result including snapshotted paths and volumes.
   */
  public async createPreUpdateVolumeSnapshot(
    appUrn: AppUrn,
    options: { includeData?: boolean; deadline?: AppCommandDeadline } = {},
  ): Promise<PreUpdateVolumeSnapshotResult> {
    const includeData = options.includeData ?? true;
    const projectName = this.getComposeProjectName(appUrn);
    const { appName, appStoreId } = extractAppUrn(appUrn);
    const timestamp = new Date().toISOString();
    const snapshotId = `pre-update-${appName}-${Date.now()}`;
    let snapshotBaseDir: string | undefined;
    let dataCopiedAsRoot = false;

    try {
      const { appDataDir, appInstalledDir } = this.appFilesManager.getAppPaths(appUrn);
      const { dataDir } = this.config.get('directories');
      snapshotBaseDir = path.join(dataDir, 'backups', PRE_UPDATE_SNAPSHOT_DIRNAME, appStoreId, appName, snapshotId);

      const snapshottedVolumes: PreUpdateVolumeSnapshotResult['volumes'] = [];

      // The data folder is by far the largest part. A caller that has just taken a backup already has
      // it in a restorable form and asks for the installed files only.
      const appDataExists = includeData && (await this.filesystem.pathExists(appDataDir));
      let snapshotPath: string | undefined;

      if (appDataExists) {
        snapshotPath = path.join(snapshotBaseDir, 'app-data');
        this.logger.info(`[pre-update-snapshot] Snapshotting ${appDataDir} to ${snapshotPath}`);
        await this.filesystem.createDirectory(snapshotPath);
        // `copyDirectoryDetailed` reports a full disk or a permission error by returning, not throwing.
        // A snapshot that is only part of the data and says it is whole would later be restored over the real thing.
        const copy = await this.filesystem.copyDirectoryDetailed(appDataDir, snapshotPath);
        if (!copy.copied) {
          // A database's files belong to the user its container ran as, and the Hub (a plain user on a
          // native Linux host) cannot read them. Copy as root through the same hardened helper that
          // uninstall uses; a failure that is not a permission one is not something root would fix.
          if (copy.permissionDenied && (await this.copyAppDataDirAsRoot(appUrn, snapshotId, options.deadline))) {
            dataCopiedAsRoot = true;
          } else {
            throw new Error(`Could not copy ${appDataDir} into the snapshot`);
          }
        }
        snapshottedVolumes.push({
          type: 'bind',
          source: appDataDir,
          snapshotTarget: snapshotPath,
        });
      }

      // Also snapshot the installed app files (docker-compose.yml, config.json) — the update
      // is about to delete and replace this whole directory with the new version's files, and
      // without this, a rollback can only restore data, never the previous compose/version.
      const appFilesExist = await this.filesystem.pathExists(appInstalledDir);
      let appFilesSnapshotPath: string | undefined;

      if (appFilesExist) {
        appFilesSnapshotPath = path.join(snapshotBaseDir, 'app-files');
        this.logger.info(`[pre-update-snapshot] Snapshotting ${appInstalledDir} to ${appFilesSnapshotPath}`);
        await this.filesystem.createDirectory(appFilesSnapshotPath);
        if ((await this.filesystem.copyDirectory(appInstalledDir, appFilesSnapshotPath)) === false) {
          throw new Error(`Could not copy ${appInstalledDir} into the snapshot`);
        }
      }

      const containers = await this.docker
        .listContainers({
          all: true,
          filters: { label: [`com.docker.compose.project=${projectName}`] },
        })
        .catch((err) => {
          this.logger.warn(`Failed to list containers for ${appUrn} snapshot: ${err}`);
          return [];
        });

      const volumeList = await this.docker
        .listVolumes({
          filters: { label: [`com.docker.compose.project=${projectName}`] },
        })
        .catch((err) => {
          this.logger.warn(`Failed to list docker volumes for ${appUrn} snapshot: ${err}`);
          return { Volumes: [] };
        });

      for (const vol of volumeList.Volumes ?? []) {
        if (!snapshottedVolumes.some((v) => v.name === vol.Name)) {
          snapshottedVolumes.push({
            name: vol.Name,
            type: 'volume',
            source: vol.Mountpoint || vol.Name,
          });
        }
      }

      for (const container of containers) {
        for (const mount of container.Mounts ?? []) {
          if (!snapshottedVolumes.some((v) => v.source === mount.Source || (mount.Name && v.name === mount.Name))) {
            snapshottedVolumes.push({
              name: mount.Name,
              type: mount.Type === 'volume' ? 'volume' : 'bind',
              source: mount.Source,
              destination: mount.Destination,
            });
          }
        }
      }

      this.logger.info(`[pre-update-snapshot] Created volume snapshot ${snapshotId} for ${appUrn} (${snapshottedVolumes.length} volumes recorded)`);

      return {
        appUrn,
        snapshotId,
        timestamp,
        snapshotBaseDir,
        snapshotPath,
        dataSnapshotCopiedAsRoot: dataCopiedAsRoot || undefined,
        appFilesSnapshotPath,
        volumes: snapshottedVolumes,
        success: true,
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.logger.error(`[pre-update-snapshot] Failed to create volume snapshot for ${appUrn}: ${message}`);

      // Whatever was written is not a snapshot, only disk space. A data copy made as root keeps its
      // owners and the Hub cannot delete it, so a helper empties it first.
      if (snapshotBaseDir) {
        if (dataCopiedAsRoot) {
          await this.removeSnapshotDirAsRoot(appUrn, snapshotId, options.deadline).catch(() => false);
        }
        await this.filesystem.removeDirectory(snapshotBaseDir).catch(() => undefined);
      }

      return {
        appUrn,
        snapshotId,
        timestamp,
        volumes: [],
        success: false,
        error: message,
      };
    }
  }

  /**
   * Verifies health probe status for all containers in an app's Compose project.
   *
   * Containers with a health check defined in Docker/Compose must be in 'healthy' status.
   * Containers without a health check must be running or have exited 0. A one-shot service
   * (see `oneShotServiceNames`) that exited 0 passes with or without a health check.
   *
   * The probe checks up to `maxAttempts` times, `delayMs` apart. It fails if anything is still not
   * healthy then. With `waitWhileStarting`, a running container whose health check Docker still
   * reports as `starting` does not count as failing until its own start period has had time to pass
   * (see {@link healthStartingWaitMs}). The probe goes on checking for as long as every container
   * that is not healthy yet is such a one. It fails as soon as one turns `unhealthy`, one exits
   * (a one-shot that exits 0 has passed instead) or that time runs out.
   *
   * `waitWhileStarting` also watches a container without a health check past the attempts, until
   * {@link AppCameUpWatch} says whether it keeps running. One look finds a container that crashes over
   * and over `running` too. It may crash at first, as one does that starts before its database, as long
   * as it settles (see {@link APP_CAME_UP_TIMING_AFTER_UPDATE}). Its time to settle begins once the probe
   * no longer waits for a container that is `starting`.
   *
   * `waitUntil` (epoch ms) ends either wait sooner when the caller has to be done by then. An aborted
   * `signal` stops the probe at once with `cancelled` set.
   *
   * @param appUrn App URN.
   * @param options Optional retry options (maxAttempts, delayMs, waitWhileStarting, waitUntil, signal).
   */
  public async verifyContainerHealthProbe(
    appUrn: AppUrn,
    options?: { maxAttempts?: number; delayMs?: number; waitWhileStarting?: boolean; waitUntil?: number; signal?: AbortSignal },
  ): Promise<ContainerHealthProbeResult> {
    const projectName = this.getComposeProjectName(appUrn);
    const maxAttempts = options?.maxAttempts ?? 1;
    const delayMs = options?.delayMs ?? 1000;
    const waitWhileStarting = options?.waitWhileStarting ?? false;
    const signal = options?.signal;
    const probeStartedAt = Date.now();
    // How long the caller can let a container stay `starting`, whatever its own health check allows.
    const callerWaitMs = options?.waitUntil === undefined ? Number.POSITIVE_INFINITY : Math.max(0, options.waitUntil - probeStartedAt);
    let announcedStartingWait = false;
    // Looks in a row that Docker did not answer.
    let unansweredLooks = 0;
    const { settleWithinMs, upAfterCrashMs } = APP_CAME_UP_TIMING_AFTER_UPDATE;
    const watchFrom = (nowMs: number) =>
      new AppCameUpWatch(nowMs, {
        ...APP_CAME_UP_TIMING_AFTER_UPDATE,
        // A run after a crash that is under way when this time ends is still let finish, and that has to fit in too.
        settleWithinMs: Math.max(0, Math.min(settleWithinMs, probeStartedAt + callerWaitMs - nowMs - upAfterCrashMs)),
      });
    let cameUpWatch = watchFrom(probeStartedAt);
    // Read from the installed files, which during an update are already the new version's.
    const oneShotServices = await this.appFilesManager.getOneShotServiceNames(appUrn);

    for (let attempt = 1; ; attempt++) {
      if (signal?.aborted) {
        return { ok: false, healthy: false, cancelled: true, containers: [], message: `Health probe for ${appUrn} was cancelled` };
      }

      const elapsedMs = Date.now() - probeStartedAt;
      let containers = await this.docker
        .listContainers({
          all: true,
          filters: { label: [`com.docker.compose.project=${projectName}`] },
        })
        .then((listed) => {
          unansweredLooks = 0;
          return listed;
        })
        .catch((err) => {
          this.logger.warn(`Failed to list containers for health probe ${appUrn}: ${err}`);
          unansweredLooks += 1;
          return [];
        });

      if (containers.length === 0) {
        containers = await listContainersMatchingAnyLabelSets(this.docker, managedAppLabelSets(appUrn)).catch(() => []);
      }

      if (containers.length === 0) {
        const noContainers: ContainerHealthProbeResult = {
          ok: false,
          healthy: false,
          containers: [],
          message: `No containers found for app ${appUrn}`,
        };
        // A look Docker did not answer says nothing about the app, so it takes several in a row to end a longer wait.
        if (attempt >= maxAttempts && (unansweredLooks === 0 || unansweredLooks >= maxAttempts)) {
          return noContainers;
        }
        await pause(delayMs, signal);
        continue;
      }

      const containerDetails: ContainerHealthProbeDetail[] = [];
      const watchedContainers: AppContainerLook[] = [];
      const startingWaitMs = new Map<string, number>();

      for (const container of containers) {
        const dockerContainer = this.docker.getContainer(container.Id);
        let inspect: Dockerode.ContainerInspectInfo | undefined;
        try {
          inspect = await dockerContainer.inspect();
        } catch (inspectErr) {
          this.logger.warn(`Failed to inspect container ${container.Id} for health probe: ${inspectErr}`);
        }

        const name = container.Names?.[0]?.replace(/^\//, '') || container.Id.slice(0, 12);
        const state = inspect?.State?.Status || container.State || 'unknown';
        const health = inspect?.State?.Health;
        // Podman's Docker-compatible API returns an empty Health record even when no
        // health check is configured. A configured check with unavailable status still fails.
        const configuredHealthCheck = inspect?.Config?.Healthcheck?.Test?.[0];
        const hasHealthCheck = Boolean(health?.Status) || (configuredHealthCheck != null && configuredHealthCheck !== 'NONE');
        const healthStatus = health?.Status || null;
        const failingStreak = health?.FailingStreak;
        const log = health?.Log?.map((entry) => entry.Output || '').filter(Boolean);
        const status = container.Status || state;
        const exitCode = inspect?.State?.Running ? null : (inspect?.State?.ExitCode ?? (/Exited \(0\)/.test(status) ? 0 : null));

        containerDetails.push({
          id: container.Id,
          name,
          service: container.Labels?.['com.docker.compose.service'],
          status,
          state,
          healthStatus,
          hasHealthCheck,
          exitCode,
          failingStreak,
          log,
        });
        startingWaitMs.set(container.Id, Math.min(healthStartingWaitMs(inspect?.Config?.Healthcheck), callerWaitMs));
        if (waitWhileStarting && !hasHealthCheck && (state === 'running' || state === 'restarting')) {
          const startedAtMs = Date.parse(inspect?.State?.StartedAt ?? '');
          watchedContainers.push({
            id: container.Id,
            service: container.Labels?.['com.docker.compose.service'] ?? name,
            containerName: name,
            state,
            exitCode: inspect?.State?.ExitCode ?? null,
            restartCount: inspect?.RestartCount ?? null,
            startedAtMs: Number.isNaN(startedAtMs) ? null : startedAtMs,
            health: null,
          });
        }
      }

      // Docker has not made up its mind about a running container whose health check still says
      // `starting`; while its start period lasts, that is no reason to fail the probe.
      const isStarting = (c: ContainerHealthProbeDetail) =>
        waitWhileStarting && c.hasHealthCheck && c.healthStatus === 'starting' && c.state === 'running';
      const waitingFor = containerDetails.filter((c) => isStarting(c) && elapsedMs < (startingWaitMs.get(c.id) ?? HEALTH_STARTING_MIN_WAIT_MS));

      // A worker can crash for as long as the server it needs is starting, so its time to settle begins after that.
      if (waitingFor.length > 0) {
        cameUpWatch = watchFrom(Date.now());
      }
      const cameUp = watchedContainers.length > 0 ? cameUpWatch.judge(watchedContainers, Date.now()) : undefined;
      const isWatched = (c: ContainerHealthProbeDetail) => watchedContainers.some(({ id }) => id === c.id);
      const keepsRestarting = (c: ContainerHealthProbeDetail) =>
        cameUp?.outcome === 'failed' && cameUp.containers.some(({ containerName }) => containerName === c.name);

      // A container without a health check must be running UNLESS it exited cleanly (code 0) —
      // that's a completed one-shot init job (migrate-database, setup-secrets, fix-db-permissions,
      // etc.), not a crashed long-running service. Mirrors the running+exitZero convention that
      // app-status-sync.service.ts / managed-app-containers.ts already use to decide app status.
      const unhealthyContainers = containerDetails.filter((c) => {
        if (waitingFor.includes(c)) {
          return false;
        }
        // Docker marks every stopped container that has a health check `unhealthy`, and a setup or
        // migration container inherits its image's. A one-shot that succeeded is done all the same.
        if (c.state === 'exited' && c.exitCode === 0 && oneShotServices.has(c.service ?? '')) {
          return false;
        }
        if (c.hasHealthCheck) {
          return c.healthStatus !== 'healthy';
        }
        if (c.state === 'running' || isWatched(c)) {
          return keepsRestarting(c);
        }
        return !(c.state === 'exited' && c.exitCode === 0);
      });

      if (unhealthyContainers.length === 0 && waitingFor.length === 0 && cameUp?.outcome !== 'waiting') {
        return {
          ok: true,
          healthy: true,
          containers: containerDetails,
          message: `All containers for ${appUrn} passed health probes after ${formatSeconds(elapsedMs)}`,
        };
      }

      if (attempt >= maxAttempts) {
        if (unhealthyContainers.length > 0) {
          const describe = (c: ContainerHealthProbeDetail) =>
            isStarting(c) ? `${c.name} (still starting after ${formatSeconds(elapsedMs)})` : `${c.name} (${c.healthStatus || c.state})`;
          const reasons = unhealthyContainers.filter((c) => !keepsRestarting(c)).map(describe);
          // One that is crashing when another fails its health check is named as well, since it can be the cause.
          const crashing = cameUp?.outcome === 'failed' ? cameUp.containers : watchedContainers.filter(({ state }) => state === 'restarting');
          if (crashing.length > 0) {
            const { message, errorDetail, serviceFailure } = await this.dockerReadFacade.describeAppCameUpFailure({
              outcome: 'failed',
              kind: 'restarting',
              containers: crashing,
              containersSeen: containers.length,
            });
            // This answer reaches every signed-in session and the error reports, so it doesn't quote the app's log.
            reasons.push(serviceFailure ? describeAppServiceFailure({ ...serviceFailure, logLine: undefined }) : message);
            // Undoing the update removes these containers and their logs with them, so the Hub's log keeps the last lines.
            this.logger.warn(`[AppDiag] ${appUrn} did not come up: ${message}\n${errorDetail ?? ''}`);
          }

          return {
            ok: false,
            healthy: false,
            containers: containerDetails,
            message: `Health probe failed for ${appUrn}: ${reasons.join(', ')}`,
          };
        }

        if (waitingFor.length > 0 && !announcedStartingWait) {
          announcedStartingWait = true;
          const waitMs = Math.max(...waitingFor.map((c) => startingWaitMs.get(c.id) ?? HEALTH_STARTING_MIN_WAIT_MS));
          this.logger.info(
            `${appUrn} is still starting after ${formatSeconds(elapsedMs)} (${waitingFor.map((c) => c.name).join(', ')}); ` +
              `waiting up to ${formatSeconds(waitMs)} for its health check to pass${waitMs === callerWaitMs ? ', all the time the update has left' : ''}`,
          );
        }
      }

      await pause(delayMs, signal);
    }
  }
}
