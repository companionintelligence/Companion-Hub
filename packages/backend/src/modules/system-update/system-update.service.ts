import { spawn } from 'node:child_process';
import { isIPv4 } from 'node:net';
import path from 'node:path';
import fs from 'node:fs';
import axios from 'axios';
import * as semver from 'semver';
import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  InternalServerErrorException,
  OnApplicationBootstrap,
  type OnApplicationShutdown,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import {
  DATA_DIR,
  DEFAULT_RABBITMQ_PASSWORD,
  HUB_STACK_IMAGE_REPO,
  HUB_STACK_REGISTRY_REPO,
  UPDATE_LISTENER_HOST_FILENAME,
  UPDATE_LISTENER_TOKEN_FILENAME,
  selfContainerCandidates,
} from '@/common/constants';
import { ConfigurationService } from '@/core/config/configuration.service';
import { LoggerService } from '@/core/logger/logger.service';
import { type ReleaseLookup, RegistryService } from '@/utils/registry/registry.service';
import { AgentNotifyService } from '../agent-notify/agent-notify.service';
import { repairHubDockerConfig } from '../docker/docker-credential-helpers';
import {
  channelUpdateRefusal,
  type ComposeUpdatePlan,
  type DockerContainerInspect,
  type DockerImageInspect,
  describeRunningBuild,
  HUB_VERSION_TAG_MESSAGE,
  isHubVersionTag,
  readEnvFileValue,
  resolveComposeUpdatePlan,
  resolveRunningHubBuild,
  type RunningHubBuild,
  selectReleaseTarget,
} from './hub-deployment';
import type { UpdateBlocks } from './dto/update-blocks.dto';
import {
  didNotWorkHere,
  FAILED_UPDATE_PATH,
  type FailedUpdate,
  forgetFailedUpdate,
  isNewer,
  readFailedUpdate,
  writeFailedUpdate,
} from './failed-update';
import { HUB_PAGES, type HubPages } from './hub-pages';
import { HUB_USE, type HubUse } from './hub-use';
import { buildStackUpdaterRunArgs, buildStackUpdaterScript, ENV_RESTORE_VARIABLE, stackUpdaterContainerName } from './stack-updater';
import { readUpdateCheckTimes, UPDATE_CHECK_PATH, type UpdateCheckTimes, writeUpdateCheckTimes } from './update-check-times';

export const HOST_LISTENER_PORT = 17400;
const HOST_LISTENER_PROBE_TIMEOUT_MS = 1500;
const HOST_LISTENER_TRIGGER_TIMEOUT_MS = 10_000;
/** What the listener answers, with a 200, when the desktop app is at the newest version. It then does nothing. */
const HOST_LISTENER_NOTHING_TO_DO = 'already latest';

const MINUTE_MS = 60 * 1000;
const DAY_MS = 24 * 60 * MINUTE_MS;
/**
 * The first look for a newer Hub after a start: a random time between these two. Late, because whoever has
 * just switched the computer on is about to use it. Random, so that Hubs that start together do not all ask
 * at once.
 */
const FIRST_LOOK_MIN_MS = 15 * MINUTE_MS;
const FIRST_LOOK_MAX_MS = 45 * MINUTE_MS;
/** How often the Hub sees whether a day has passed, or whether a waiting update can go ahead. */
const LOOK_EVERY_MS = 5 * MINUTE_MS;

/** How often the Hub sees whether the updater container it started is still there. */
const FOLLOW_UPDATER_EVERY_MS = 5_000;
/**
 * How long the desktop app gets for an update that was handed to it. It stops this Hub when it is ready, and
 * says nothing when it gives up. Longer than a waiting page needs to call an update not confirmed.
 */
const DESKTOP_APP_UPDATE_MS = 15 * MINUTE_MS;

export type StackUpdateState = 'updating' | 'skipped' | 'failed';
/** `skipped`: the desktop app was not asked, because the caller updates the Hub image only. */
export type HostUpdateState = 'started' | 'unavailable' | 'failed' | 'skipped';

export type PerformUpdateResult = {
  success: boolean;
  message: string;
  stack: StackUpdateState;
  host: HostUpdateState;
};

export type UpdateOptions = {
  /**
   * Whether the desktop app may take the update when its listener answers. It then installs its own
   * new version, which can ask for the computer's password, before it restarts the Hub. Defaults to
   * true, for an update started from Settings or the MCP tool. The daily check passes false: nobody
   * may be there to answer.
   */
  includeDesktopApp?: boolean;
  /**
   * With `includeDesktopApp: false`, still let the desktop app take the update when the updater
   * container can't reproduce this Hub's stack, so nothing else can update it: a Windows install, or a
   * compose layout the updater can't pin. A browser on another computer asks for this, so it can still
   * update such a Hub. The daily check doesn't, because nobody may be there to answer a password prompt.
   */
  desktopAppWhenOnlyWay?: boolean;
  /**
   * Asked once the new image is downloaded, before anything is written or stopped. When it says no, the
   * Hub stays as it is and the answer is `stack: 'skipped'`. Without it the update always goes ahead, and
   * counts as one that somebody asked for and waits for: the Hub's pages hear how it goes.
   */
  mayRestart?: () => boolean;
};

/** Hub container probe — `/.dockerenv` plus Podman's containerenv. Not the `/data` heuristic. */
export function detectHubContainer(): boolean {
  try {
    return fs.existsSync('/.dockerenv') || fs.existsSync('/run/.containerenv');
  } catch {
    return false;
  }
}

/**
 * From inside Docker, the desktop listener is on the host, not this container's loopback. That is
 * host.docker.internal, except on the Docker engine inside WSL, where host.docker.internal is the WSL
 * VM and the listener runs on Windows. There the desktop app records the Windows host's address on
 * the WSL adapter in `state/` (CI-Hub#1934).
 */
export function resolveHostListenerBaseUrl(inContainer: boolean = detectHubContainer()): string {
  const host = inContainer ? (readRecordedListenerHost() ?? 'host.docker.internal') : '127.0.0.1';
  return `http://${host}:${HOST_LISTENER_PORT}`;
}

/**
 * The listener address the desktop app recorded, or null. Whatever answers there gets the listener
 * token, so it is read like the token, and only a private (RFC 1918) IPv4 address counts.
 */
function readRecordedListenerHost(): string | null {
  const address = readListenerTokenFile(path.join(DATA_DIR, 'state', UPDATE_LISTENER_HOST_FILENAME));
  return address && isRfc1918Ipv4(address) ? address : null;
}

/**
 * The Windows host's address on the WSL adapter is one of these. `isPrivateOrLocalIp` also takes
 * loopback, link-local (the cloud metadata address among them) and CGNAT (every tailnet peer),
 * none of which is where the listener runs.
 */
function isRfc1918Ipv4(address: string): boolean {
  if (!isIPv4(address)) return false;
  const [a, b = -1] = address.split('.').map(Number);
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

/** The desktop app writes a 48-character token; anything much bigger in its place is not one. */
const MAX_LISTENER_TOKEN_BYTES = 1024;

/**
 * One listener token file, or null. `state/` is a host folder, and whatever the Hub reads here it sends
 * to whoever answers on the listener port, so a symlink is not followed, and only a small regular file
 * holding one printable word counts. O_NONBLOCK, because opening a FIFO put in its place would wait for
 * a writer, on the event loop.
 */
function readListenerTokenFile(tokenPath: string): string | null {
  let fd: number | undefined;
  try {
    fd = fs.openSync(tokenPath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > MAX_LISTENER_TOKEN_BYTES) {
      return null;
    }
    const token = fs.readFileSync(fd, 'utf8').trim();
    return /^[\x21-\x7E]+$/.test(token) ? token : null;
  } catch {
    // Missing, unreadable, or a symlink: try the next location.
    return null;
  } finally {
    if (fd !== undefined) {
      fs.closeSync(fd);
    }
  }
}

/** Whether anything sits at `tokenPath`, even a file the Hub can't read or use. Doesn't follow a symlink. */
function listenerTokenFileExists(tokenPath: string): boolean {
  try {
    fs.lstatSync(tokenPath);
    return true;
  } catch {
    return false;
  }
}

/** GHCR tags are unprefixed (`0.2.56`). A leading `v` makes the pull 404. */
function normalizeHubVersionTag(version: string): string {
  const tag = version.trim();
  if (!isHubVersionTag(tag)) {
    throw new BadRequestException(HUB_VERSION_TAG_MESSAGE);
  }
  return tag.replace(/^v/i, '');
}

const NOT_IN_CONTAINER_MESSAGE =
  'This Hub is not running in a container, so there is no Hub image for the self-updater to replace. Update the checkout or the process that runs it instead.';

/** The updater stays until the new version has proven itself or the old one is back, which can take 20 minutes. */
const UPDATER_RUNNING_MESSAGE = 'The updater is still finishing the last update. Try again in a few minutes.';
const UPDATE_UNDER_WAY_MESSAGE = 'Another update is already under way. Wait until it is done.';

/** Seconds the helper waits before compose stops the Hub, so the HTTP response that started it can leave. */
const HELPER_START_DELAY_SECONDS = 3;

/** A folder that does not exist, so the Docker CLI runs without a config and pulls without signing in. */
const NO_DOCKER_CONFIG = '/nonexistent';

type RunningHub = { container: DockerContainerInspect; image: DockerImageInspect | null; build: RunningHubBuild };

/**
 * `updateBlockedReason` is why this node will not be updated by the Hub, even when a newer release
 * exists. `autoUpdateBlockedReason` is the same answer for the daily auto-update, which never hands
 * the update to the desktop app, so it can be set while the other is not: on a Windows desktop
 * install, for one.
 */
export type UpdateCheckResult = UpdateBlocks & {
  current: string;
  /** `unknown` when the running release or the newest one could not be read. */
  latest: string;
  releases: { version: string; body: string }[];
  updateAvailable: boolean;
  /**
   * Why the newest release could not be looked up, or null when it was. When set, `latest` is
   * `unknown` and no update is offered: the Hub can't tell, which is not the same as being up to date.
   */
  latestLookupError: string | null;
  /** The image, release and commit this Hub is running, read from Docker. Null when it could not be read. */
  build: { reference: string; version: string | null; revision: string | null; channel: RunningHubBuild['channel']['kind'] } | null;
};

function firstLookDelay(): number {
  return FIRST_LOOK_MIN_MS + Math.random() * (FIRST_LOOK_MAX_MS - FIRST_LOOK_MIN_MS);
}

/** A time that is still to come was written by a clock that was wrong, so it counts as long ago. */
function dayHasPassedSince(time: number): boolean {
  const now = Date.now();
  return now < time || now - time >= DAY_MS;
}

/** Every answer is a refusal when the Hub cannot read its own container. */
function blockedEverywhere(reason: string): UpdateBlocks {
  return { updateBlockedReason: reason, autoUpdateBlockedReason: reason, desktopAppUpdatesHub: false, failedUpdate: null };
}

@Injectable()
export class SystemUpdateService implements OnApplicationBootstrap, OnApplicationShutdown {
  private lookTimer: ReturnType<typeof setTimeout> | null = null;
  /** What `state/hub-update-check.json` holds. Kept here too, so a full disk does not make every look a check. */
  private checkTimes: UpdateCheckTimes = { lastCheckAt: null, waitingSince: null };
  /** When this process last checked, or started, by a clock that nobody can set: checks go on if the other one stands still. */
  private checkedAt = 0;
  /**
   * The release agents were last woken about. A check runs whenever someone presses Check for
   * updates and whenever an agent calls `hub_check_for_updates`, so without this an agent that looks
   * into the wake would wake itself again for the same release.
   */
  private announcedUpdate: string | null = null;
  /** Whether an update that somebody asked for is under way. The daily check does not count: nobody waits for that. */
  private askedUpdateUnderWay = false;

  constructor(
    private readonly logger: LoggerService,
    private readonly config: ConfigurationService,
    private readonly registryService: RegistryService,
    @Optional() private readonly agentNotifyService?: AgentNotifyService,
    // Optional only to TypeScript: most tests construct this service without it.
    @Inject(HUB_USE) private readonly hubUse?: HubUse,
    @Inject(HUB_PAGES) private readonly hubPages?: HubPages,
  ) {}

  onApplicationBootstrap() {
    const { __prod__ } = this.config.getConfig();
    if (__prod__) {
      this.checkTimes = readUpdateCheckTimes();
      this.checkedAt = performance.now();
      const firstLook = firstLookDelay();
      this.logger.info(
        `Scheduling daily auto-update check: last one ${this.checkTimes.lastCheckAt === null ? 'unknown' : new Date(this.checkTimes.lastCheckAt).toISOString()}, next one once a day has passed, in ${Math.round(firstLook / MINUTE_MS)} minutes at the earliest`,
      );
      this.lookIn(firstLook);
    }
  }

  onApplicationShutdown() {
    if (this.lookTimer) {
      clearTimeout(this.lookTimer);
      this.lookTimer = null;
    }
  }

  /** Look in `ms`, and from then on every few minutes. */
  private lookIn(ms: number) {
    const expectedAt = Date.now() + ms;
    this.lookTimer = setTimeout(async () => {
      // Timers stand still while the computer sleeps, so one that comes late means it has just woken up. That
      // is like a start: somebody has just sat down. The wait that follows is not repeated, so a clock that
      // keeps jumping can't put the look off for ever.
      const justWoke = ms === LOOK_EVERY_MS && Date.now() - expectedAt > LOOK_EVERY_MS;
      if (!justWoke) {
        await this.look();
      }
      // Null once the Hub shuts down.
      if (this.lookTimer) {
        this.lookIn(justWoke ? firstLookDelay() : LOOK_EVERY_MS);
      }
    }, ms);
  }

  /** Run the daily check when it is time, and install an update that waits when nobody would notice. */
  private async look(): Promise<void> {
    const { lastCheckAt, waitingSince } = this.checkTimes;
    // A day is long enough: a Hub that is never left alone gets its updates too.
    const waitedEnough = waitingSince !== null && dayHasPassedSince(waitingSince);
    const mayRestart = () => !this.askedUpdateUnderWay && !this.hubUse?.appOperationUnderWay() && (waitedEnough || !this.hubUse?.inUse());
    try {
      const dayIsOver = lastCheckAt === null || dayHasPassedSince(lastCheckAt) || performance.now() - this.checkedAt >= DAY_MS;
      if (waitingSince === null ? !dayIsOver : !mayRestart()) return;

      // Written before the check. An update that goes wrong restarts the Hub, which would otherwise check
      // and try again after every start.
      const remembered = this.rememberCheck(null);
      if (await this.autoUpdateCheck(remembered, mayRestart)) {
        this.rememberCheck(waitingSince ?? Date.now());
      }
    } catch (error) {
      this.logger.error('Auto-update check failed', error);
    }
  }

  private rememberCheck(waitingSince: number | null): boolean {
    this.checkedAt = performance.now();
    this.checkTimes = { lastCheckAt: Date.now(), waitingSince };
    return writeUpdateCheckTimes(this.checkTimes);
  }

  /**
   * What this Hub runs and whether the self-updater may move it. `current` comes from the running
   * image, never from `CI_HUB_VERSION` — see hub-deployment.ts for how wrong that value was.
   */
  async checkForUpdates({ includeDesktopApp = true }: UpdateOptions = {}): Promise<UpdateCheckResult> {
    let running: RunningHub;
    try {
      running = await this.inspectRunningHub();
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      return {
        current: 'unknown',
        latest: 'unknown',
        releases: [],
        updateAvailable: false,
        latestLookupError: null,
        build: null,
        ...blockedEverywhere(reason),
      };
    }

    const { build } = running;
    const current = describeRunningBuild(build);
    const blocks = await this.resolveUpdateBlocks(running, includeDesktopApp);
    const lookup: ReleaseLookup = build.version ? await this.publishedReleasesSince(build.version) : { tags: [], error: null };
    const { tags } = lookup;
    const releases = tags.map((tag) => ({ version: tag, body: `Release ${tag}` }));
    const target = build.version ? selectReleaseTarget(build.version, tags) : null;
    const updateAvailable = target !== null && blocks.updateBlockedReason === null;

    // Only a release newer than the announced one wakes agents again. A registry answer that briefly
    // lists fewer tags (a stale mirror, a pulled release) must not wake them about an older one. Nor is one
    // that did not work here news: an agent that installs what it hears about would try it after every start.
    const announcing = updateAvailable && !didNotWorkHere(target, blocks.failedUpdate) ? target : null;
    if (announcing !== null && this.agentNotifyService && (this.announcedUpdate === null || semver.gt(announcing, this.announcedUpdate))) {
      this.announcedUpdate = announcing;
      void this.agentNotifyService
        .notify('system.update_available', { current, latest: announcing }, 'low')
        .catch((error: unknown) => {
          this.logger.warn(`Could not wake agents about Hub ${announcing}: ${error instanceof Error ? error.message : String(error)}`);
          return false;
        })
        .then((woken) => {
          // Nobody heard it (no agent installed yet, below the floor, unreachable): a later check tries again.
          if (!woken && this.announcedUpdate === announcing) {
            this.announcedUpdate = null;
          }
        });
    }

    return {
      current,
      latest: lookup.error === null ? (target ?? current) : 'unknown',
      releases,
      updateAvailable,
      latestLookupError: lookup.error,
      build: { reference: build.reference, version: build.version, revision: build.revision, channel: build.channel.kind },
      ...blocks,
    };
  }

  /**
   * Whether an update would be refused here, and why. Settings asks every time it opens, so this skips
   * what `checkForUpdates` adds on top: the registry lookup and the `system.update_available` wake,
   * which would otherwise reach every connected agent on each visit.
   */
  async getUpdateBlocks(): Promise<UpdateBlocks> {
    let running: RunningHub;
    try {
      running = await this.inspectRunningHub();
    } catch (error) {
      return blockedEverywhere(error instanceof Error ? error.message : String(error));
    }
    return this.resolveUpdateBlocks(running, true);
  }

  // performUpdate refuses a stack it cannot reproduce unless the desktop listener takes the update,
  // which the daily check never lets it do. Without this the daily check and Settings would offer it
  // on core-3 and beta-3-glass (compose read `.env`, the Hub mounts `.env.dev`) and every attempt
  // would end in a 409.
  private async resolveUpdateBlocks(running: RunningHub, includeDesktopApp: boolean): Promise<UpdateBlocks> {
    const failedUpdate = readFailedUpdate(running.build.version);
    const channelRefusal = channelUpdateRefusal(running.build, this.readDeclaredHubImage());
    if (channelRefusal !== null) {
      return { updateBlockedReason: channelRefusal, autoUpdateBlockedReason: channelRefusal, desktopAppUpdatesHub: false, failedUpdate };
    }
    const plan = resolveComposeUpdatePlan(running.container, this.composeMountTargets());
    if (plan.ok) {
      return { updateBlockedReason: null, autoUpdateBlockedReason: null, desktopAppUpdatesHub: false, failedUpdate };
    }
    const desktopAppTakesIt = includeDesktopApp && (await this.probeHostListener());
    return {
      updateBlockedReason: desktopAppTakesIt ? null : plan.reason,
      autoUpdateBlockedReason: plan.reason,
      desktopAppUpdatesHub: plan.updatedByDesktopApp === true,
      failedUpdate,
    };
  }

  /** `CI_HUB_IMAGE` as the operator declared it: the env file first, then what this container was created with. */
  private readDeclaredHubImage(): string | null {
    const content = this.readEnvFile(this.hubEnvFilePath());
    return (content === null ? null : readEnvFileValue(content, 'CI_HUB_IMAGE')) ?? process.env.CI_HUB_IMAGE ?? null;
  }

  private hubEnvFilePath(): string {
    return path.join(this.config.get('directories').dataDir, '.env');
  }

  /** Where the Hub container sees the env file and compose file the updater reads and pins. */
  private composeMountTargets(): { envFile: string; composeFile: string } {
    const { dataDir } = this.config.get('directories');
    return { envFile: path.join(dataDir, '.env'), composeFile: path.join(dataDir, 'docker-compose.yml') };
  }

  private readEnvFile(envFile: string): string | null {
    try {
      return fs.existsSync(envFile) ? fs.readFileSync(envFile, 'utf8') : null;
    } catch {
      return null;
    }
  }

  private upsertEnvLine(lines: string[], key: string, value: string): string[] {
    // A line break would add a line of its own to the Hub .env, which the desktop reads at launch.
    if (/[\r\n]/.test(value)) {
      throw new Error(`Refusing to write ${key} to the Hub .env: the value contains a line break`);
    }
    const line = `${key}=${value}`;
    let replaced = false;
    const next = lines.map((entry) => {
      if (entry.startsWith(`${key}=`)) {
        replaced = true;
        return line;
      }
      return entry;
    });
    if (!replaced) {
      next.push(line);
    }
    return next;
  }

  /**
   * Pin the stack image + reported Hub version so UI and compose agree after restart. Returns the
   * content it replaced, so a failed update can put it back; undefined when there was no file.
   */
  private pinHubStackVersionInEnv(envFile: string, targetVersion: string): string | undefined {
    if (!fs.existsSync(envFile)) {
      return undefined;
    }

    const imageLine = `${HUB_STACK_IMAGE_REPO}:${targetVersion}`;
    const content = fs.readFileSync(envFile, 'utf8');
    let lines = content.split('\n');
    lines = this.upsertEnvLine(lines, 'CI_HUB_IMAGE', imageLine);
    lines = this.upsertEnvLine(lines, 'CI_HUB_VERSION', targetVersion);
    // Companion-Hub#884: the prod compose either falls back to the shared `admin` (older copies) or
    // refuses to start (newer ones) when the env file names no broker password. When this Hub runs with
    // a password other than `admin`, the broker accepts it, so writing it here keeps the recreated Hub
    // on it. A Hub that runs on `admin` writes nothing: `admin` is never written to the file.
    const fileRabbitmqPassword = readEnvFileValue(content, 'RABBITMQ_PASSWORD');
    const runningRabbitmqPassword = process.env.RABBITMQ_PASSWORD;
    if (
      (!fileRabbitmqPassword || fileRabbitmqPassword === DEFAULT_RABBITMQ_PASSWORD) &&
      runningRabbitmqPassword &&
      runningRabbitmqPassword !== DEFAULT_RABBITMQ_PASSWORD
    ) {
      lines = this.upsertEnvLine(lines, 'RABBITMQ_PASSWORD', runningRabbitmqPassword);
      this.logger.info(`Wrote the broker password this Hub runs with to ${envFile}, which had none or the shared default`);
    }
    fs.writeFileSync(envFile, lines.join('\n'));
    this.logger.info(`Pinned stack update in ${envFile}: CI_HUB_IMAGE=${imageLine}, CI_HUB_VERSION=${targetVersion}`);
    return content;
  }

  private restoreEnvFile(envFile: string, previous: string | undefined): void {
    if (previous === undefined) return;
    try {
      fs.writeFileSync(envFile, previous);
      this.logger.info(`Restored the previous Hub stack pin in ${envFile}`);
    } catch (error) {
      this.logger.error(`Could not restore ${envFile} after a failed update; check CI_HUB_IMAGE by hand`, error);
    }
  }

  private stackUpdateLogPath(dataDir: string): string {
    const logsDir = path.join(dataDir, 'logs');
    fs.mkdirSync(logsDir, { recursive: true });
    return path.join(logsDir, 'hub-stack-update.log');
  }

  /**
   * `reachable`: the desktop app answers right now. `desktopApp`: a desktop app runs this Hub at all,
   * open or closed. Only the desktop app writes the listener token, so a `cihub` install has none. A
   * token the Hub can't read or use is still there, so it counts.
   */
  async getHostListenerStatus(): Promise<{ reachable: boolean; desktopApp: boolean }> {
    return { reachable: await this.probeHostListener(), desktopApp: this.hostListenerTokenPaths().some(listenerTokenFileExists) };
  }

  async probeHostListener(): Promise<boolean> {
    const token = this.getHostUpdateListenerToken();
    if (!token) {
      return false;
    }

    try {
      const response = await axios.get(`${resolveHostListenerBaseUrl()}/health`, {
        timeout: HOST_LISTENER_PROBE_TIMEOUT_MS,
        headers: { Authorization: `Bearer ${token}` },
        validateStatus: () => true,
      });
      return response.status === 200;
    } catch {
      return false;
    }
  }

  async triggerHostListener(): Promise<Extract<HostUpdateState, 'started' | 'failed'>> {
    const token = this.getHostUpdateListenerToken();
    if (!token) {
      return 'failed';
    }

    try {
      const response = await axios.post(`${resolveHostListenerBaseUrl()}/update`, null, {
        timeout: HOST_LISTENER_TRIGGER_TIMEOUT_MS,
        headers: { Authorization: `Bearer ${token}` },
        validateStatus: () => true,
      });
      const nothingToDo = String(response.data).trim() === HOST_LISTENER_NOTHING_TO_DO;
      return response.status >= 200 && response.status < 300 && !nothingToDo ? 'started' : 'failed';
    } catch {
      return 'failed';
    }
  }

  /**
   * Move this Hub to another release.
   *
   * Every refusal happens before the env file is written or an image is pulled: a node that is not on
   * a release pin (ConflictException), a release that Companion Intelligence did not sign
   * (ConflictException, or ServiceUnavailableException when that could not be checked), a stack this
   * container cannot reproduce (ConflictException), an updater or another update that is still at work
   * (ConflictException), and a malformed target (BadRequestException). A helper that cannot start puts the old pin back.
   *
   * When `includeDesktopApp` allows it and the desktop app's listener answers, the desktop app takes the
   * update instead: it installs its own new version, then recreates the stack on the new pin.
   */
  async performUpdate(
    targetVersion?: string,
    { includeDesktopApp = true, desktopAppWhenOnlyWay = false, mayRestart }: UpdateOptions = {},
  ): Promise<PerformUpdateResult> {
    const requested = targetVersion === undefined ? undefined : normalizeHubVersionTag(targetVersion);

    const running = await this.inspectRunningHub();
    const refusal = channelUpdateRefusal(running.build, this.readDeclaredHubImage());
    if (refusal) {
      this.logger.warn(`Hub stack update refused: ${refusal}`);
      throw new ConflictException(refusal);
    }

    const pinned = requested ?? (await this.latestReleaseFor(running.build));
    const imageRef = `${HUB_STACK_IMAGE_REPO}:${pinned}`;
    this.logger.info(`Hub stack update initiated from ${running.build.reference} to ${imageRef}`);

    const { dataDir } = this.config.get('directories');
    const mountTargets = this.composeMountTargets();
    const envFile = mountTargets.envFile;
    const planResult = resolveComposeUpdatePlan(running.container, mountTargets);
    if (planResult.ok && (await this.updaterIsRunning(planResult.plan))) {
      this.logger.warn('Hub stack update refused: the updater container of the last update is still running');
      throw new ConflictException(UPDATER_RUNNING_MESSAGE);
    }
    const somebodyAsked = mayRestart === undefined;
    // Before the desktop app is asked, which would stop the Hub in the middle of the first update.
    if (somebodyAsked && this.askedUpdateUnderWay) {
      throw new ConflictException(UPDATE_UNDER_WAY_MESSAGE);
    }

    // Before the desktop app too: it would find the same release unsigned only after it stopped the Hub.
    const signedImage = await this.signedImageOf(pinned);

    const desktopAppMayTakeIt = includeDesktopApp || (desktopAppWhenOnlyWay && !planResult.ok);
    const listenerReachable = desktopAppMayTakeIt && (await this.probeHostListener());
    if (listenerReachable) {
      const previous = this.pinHubStackVersionInEnv(envFile, pinned);
      const host = await this.triggerHostListener();
      if (host === 'started') {
        this.logger.info('Host update listener accepted the update; desktop will stop the stack and pull on relaunch');
        forgetFailedUpdate();
        setTimeout(() => this.hubPages?.announceUpdate(this.askedUpdateUnderWay), DESKTOP_APP_UPDATE_MS).unref();
        return {
          success: true,
          message: 'Update initiated, hub will restart shortly',
          stack: 'skipped',
          host: 'started',
        };
      }
      this.logger.warn('Host update listener trigger failed; falling back to stack-only update');
      // The stack path pins again once it knows it can proceed.
      this.restoreEnvFile(envFile, previous);
    }

    if (!planResult.ok) {
      this.logger.warn(`Hub stack update refused: ${planResult.reason}`);
      throw new ConflictException(planResult.reason);
    }

    if (somebodyAsked) {
      // Another request can have come this far while this one waited for an answer above.
      if (this.askedUpdateUnderWay) {
        throw new ConflictException(UPDATE_UNDER_WAY_MESSAGE);
      }
      this.askedUpdateUnderWay = true;
      // The next greeting tells a waiting page how it ended. When the running version is only installed again,
      // that greeting is the same as before, and the page would go on waiting.
      if (isNewer(pinned, running.build.version)) {
        this.hubPages?.announceUpdate(true);
      }
    }
    try {
      await this.pullHubImage(signedImage, imageRef);
      if (mayRestart && !mayRestart()) {
        return { success: true, message: 'The new version is downloaded. The Hub changes to it later.', stack: 'skipped', host: 'skipped' };
      }
      await this.recreateHubStack(planResult.plan, running.build, imageRef, pinned, envFile, dataDir);
    } catch (error) {
      if (somebodyAsked) {
        this.updateDidNotHappen(pinned, running.build.version, error instanceof Error ? error.message : String(error));
      }
      throw error;
    }
    void this.followUpdater(planResult.plan, pinned, running.build.version);
    let host: HostUpdateState = 'skipped';
    if (includeDesktopApp) {
      host = listenerReachable ? 'failed' : 'unavailable';
    }
    return {
      success: true,
      message: 'Update initiated, hub will restart shortly',
      stack: 'updating',
      host,
    };
  }

  /**
   * The releases above `version` that this Hub could install. A version whose signed manifest is not there
   * yet is left out: its image is up before the rest of the release is. The newest one that is left has a
   * manifest that was checked just now.
   */
  private async publishedReleasesSince(version: string): Promise<ReleaseLookup> {
    const lookup = await this.registryService.getTagsSinceWithHubFallback(HUB_STACK_REGISTRY_REPO, version);
    let { tags } = lookup;
    try {
      for (let target = selectReleaseTarget(version, tags); target !== null; target = selectReleaseTarget(version, tags)) {
        if (await this.registryService.getSignedHubRelease(target)) break;
        const unpublished = target;
        this.logger.debug(`Hub ${unpublished} has no signed manifest yet, so it is not offered`);
        tags = tags.filter((tag) => tag !== unpublished);
      }
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      this.logger.warn(`Could not check who published the newest Hub release: ${reason}`);
      return { tags: [], error: reason };
    }
    return { tags, error: lookup.error };
  }

  /**
   * The image of Hub `version` by digest, from the release's signed manifest. A tag on GHCR can be moved
   * by whoever can push there; the digest can't, and names one image only.
   */
  private async signedImageOf(version: string): Promise<string> {
    let release: Awaited<ReturnType<RegistryService['getSignedHubRelease']>>;
    try {
      release = await this.registryService.getSignedHubRelease(version);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      this.logger.error(`Hub stack update refused: ${reason}`);
      throw new ServiceUnavailableException(`Could not check who published Hub ${version}, so the Hub was not updated. ${reason}`);
    }
    if (release?.image?.repository !== HUB_STACK_IMAGE_REPO) {
      const reason = release
        ? `Hub ${version} is from before releases were signed with their image, so the updater can't install it.`
        : `There is no signed release of Hub ${version}. If it is new, it may still be being published. Try again later.`;
      this.logger.warn(`Hub stack update refused: ${reason}`);
      throw new ConflictException(reason);
    }
    return `${release.image.repository}@${release.image.digest}`;
  }

  /**
   * The newest release above the running one, or the running release itself when none is newer.
   * Refuses when the lookup failed: the running release is then no answer. Reinstalling it would
   * report an update that changed nothing.
   */
  private async latestReleaseFor(build: RunningHubBuild): Promise<string> {
    if (!build.version) {
      // channelUpdateRefusal already refused every build without a version pin; this is the type guard.
      throw new ConflictException('The running Hub release is unknown, so there is no release to update from.');
    }
    const { tags, error } = await this.publishedReleasesSince(build.version);
    if (error !== null) {
      throw new ServiceUnavailableException(`Could not get the latest Hub release, so the Hub was not updated. ${error}`);
    }
    return selectReleaseTarget(build.version, tags) ?? build.version;
  }

  /**
   * Read this Hub's own container and image. Refuses outside a container, and when Docker cannot
   * answer, rather than guess: guessing is what `CI_HUB_VERSION` and the fixed layout were.
   */
  private async inspectRunningHub(): Promise<RunningHub> {
    if (!detectHubContainer()) {
      throw new ConflictException(NOT_IN_CONTAINER_MESSAGE);
    }
    for (const candidate of selfContainerCandidates()) {
      let container: DockerContainerInspect | undefined;
      try {
        container = (JSON.parse(await this.runDockerCapture(['inspect', '--type', 'container', candidate])) as DockerContainerInspect[])[0];
      } catch {
        continue;
      }
      if (!container) continue;
      let image: DockerImageInspect | null = null;
      if (container.Image) {
        try {
          image = (JSON.parse(await this.runDockerCapture(['image', 'inspect', container.Image])) as DockerImageInspect[])[0] ?? null;
        } catch {
          // RepoTags only add a version source; the reference and labels still stand.
        }
      }
      return { container, image, build: resolveRunningHubBuild(container, image) };
    }
    throw new ConflictException('The Hub could not inspect its own container through the Docker socket, so it cannot tell which image it runs.');
  }

  private async updaterIsRunning(plan: ComposeUpdatePlan): Promise<boolean> {
    return (await this.runDockerCapture(['ps', '--quiet', '--filter', `name=^/${stackUpdaterContainerName(plan.container)}$`])).trim() !== '';
  }

  /** An updater that does its work replaces this Hub. So one that is gone while this Hub still runs has given up. */
  private async followUpdater(plan: ComposeUpdatePlan, version: string, runningVersion: string | null): Promise<void> {
    do {
      await new Promise((resolve) => setTimeout(resolve, FOLLOW_UPDATER_EVERY_MS).unref());
      // Without an answer from Docker it counts as running: the next look tells.
    } while (await this.updaterIsRunning(plan).catch(() => true));
    this.updateDidNotHappen(version, runningVersion);
  }

  /**
   * Tell the pages that this Hub is not being replaced after all. `reason` is for an update that ended before
   * the updater ran. The updater writes down its own, unless somebody stopped it.
   */
  private updateDidNotHappen(version: string, runningVersion: string | null, reason?: string): void {
    this.askedUpdateUnderWay = false;
    if (!isNewer(version, runningVersion)) return;
    const last = readFailedUpdate(runningVersion);
    if (reason !== undefined || last === null) {
      const failed: FailedUpdate = {
        version,
        reason: reason ?? 'The updater stopped before it was done.',
        // A version that ran here once and did not work is still one that the daily check leaves alone.
        tried: last?.version === version && last.tried,
      };
      try {
        writeFailedUpdate(failed);
      } catch (error) {
        this.logger.warn(`Could not write ${FAILED_UPDATE_PATH}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    this.hubPages?.announceUpdate(false);
  }

  /**
   * Download the image the release was signed with, and call it `imageRef` on this computer. Compose and
   * the env file go on using the version tag, and neither the updater nor compose asks GHCR for it again.
   */
  private async pullHubImage(signedImage: string, imageRef: string): Promise<void> {
    try {
      // Pull before anything is written: a registry failure leaves the node exactly as it was. The
      // pulled image is also the helper's image, so it is present by construction.
      //
      // Without the Docker config, because the Hub image is public and a sign-in can only get in the way:
      // Docker CLI 29 refuses to pull when the config names a credential helper the image does not have.
      // A Hub that cannot update itself cannot get the fix for that either.
      await this.runDockerCommand(['docker', 'pull', signedImage], { ...process.env, DOCKER_CONFIG: NO_DOCKER_CONFIG });
      await this.runDockerCommand(['docker', 'tag', signedImage, imageRef], process.env);
      this.logger.info(`Successfully pulled ${signedImage} as ${imageRef}`);
    } catch (error) {
      this.logger.error('Failed to pull new Hub image', error);
      const message = error instanceof Error ? error.message : String(error);
      throw new InternalServerErrorException(
        `The new version could not be downloaded. Docker says: ${message.replace(/^docker exited with code \d+: /, '')}`,
      );
    }
  }

  private async recreateHubStack(
    plan: ComposeUpdatePlan,
    running: RunningHubBuild,
    imageRef: string,
    version: string,
    envFile: string,
    dataDir: string,
  ): Promise<void> {
    const updateLogPath = this.stackUpdateLogPath(dataDir);
    fs.appendFileSync(
      updateLogPath,
      `\n[${new Date().toISOString()}] Hub stack update recreate (target=${imageRef}, service=${plan.service}, project=${plan.project}, via updater container)\n`,
    );

    const previousEnv = this.pinHubStackVersionInEnv(envFile, version);
    const envContent = this.readEnvFile(envFile) ?? '';
    const composeEnv: Record<string, string> = {};
    for (const key of ['DOCKER_CONFIG', 'DOCKER_HOST'] as const) {
      const value = process.env[key];
      if (value) composeEnv[key] = value;
    }
    // Absolute host paths: a relative `.env` resolves against the project directory, which is not
    // where the env file lives on a source checkout (core-4, core-14).
    composeEnv.ENV_FILE = plan.envFileHost;
    if (plan.composeFileHost) composeEnv.COMPOSE_FILE_HOST = plan.composeFileHost;
    // ROOT_FOLDER_HOST is `:?`-required by the compose file. When the launcher supplied it from its
    // shell instead of the env file, the value this container was created with is the faithful one.
    if (readEnvFileValue(envContent, 'ROOT_FOLDER_HOST') === null && process.env.ROOT_FOLDER_HOST) {
      composeEnv.ROOT_FOLDER_HOST = process.env.ROOT_FOLDER_HOST;
    }

    const helperName = stackUpdaterContainerName(plan.container);
    const { host, port, username, database } = this.config.get('database');
    const script = buildStackUpdaterScript({
      plan,
      targetImage: imageRef,
      targetVersion: version,
      // Only a release pin gets this far, and that names its version.
      previous: { image: running.reference, version: running.version ?? version },
      database: { host, port, username, database },
      composeEnv,
      logPath: updateLogPath,
      envFilePath: envFile,
      failedUpdatePath: FAILED_UPDATE_PATH,
      startDelaySeconds: HELPER_START_DELAY_SECONDS,
    });
    const runArgs = buildStackUpdaterRunArgs({
      helperName,
      hubContainer: plan.container,
      image: imageRef,
      mirrorPaths: plan.mirrorPaths,
      envKeys: previousEnv === undefined ? [] : [ENV_RESTORE_VARIABLE],
      script,
    });
    const helperEnv: NodeJS.ProcessEnv = { ...process.env };
    if (previousEnv !== undefined) helperEnv[ENV_RESTORE_VARIABLE] = Buffer.from(previousEnv, 'utf8').toString('base64');

    // A leftover from an interrupted run would block the name. Plain `rm` (no `-f`) so a helper
    // that is mid-recreate right now is left alone — the run below then fails on the name
    // conflict, which is the correct answer to "update while an update is running".
    try {
      await this.runDockerCommand(['docker', 'rm', helperName], process.env);
    } catch {
      // Nothing to remove, or it is running — either way the run below decides.
    }

    // The recreate reads the Docker config for its proxies.
    await repairHubDockerConfig(this.logger);
    this.logger.info(`Recreating ${plan.service} from ${imageRef} (logging to ${updateLogPath})...`);
    try {
      await this.runDockerCommand(['docker', ...runArgs], helperEnv);
      this.logger.info(`Stack updater container ${helperName} started; it recreates the Hub from outside this container`);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.logger.error(`Failed to start stack updater container ${helperName}`, error);
      fs.appendFileSync(updateLogPath, `updater container failed to start: ${message}\n`);
      this.restoreEnvFile(envFile, previousEnv);
      throw new InternalServerErrorException(`The stack updater container could not start, so nothing was changed: ${message}`);
    }
  }

  private runDockerCapture(args: string[]): Promise<string> {
    return new Promise((resolve, reject) => {
      const cmd = spawn('docker', args, { stdio: 'pipe', env: process.env });
      const stdout: string[] = [];
      const stderr: string[] = [];
      cmd.stdout.on('data', (data: Buffer) => stdout.push(String(data)));
      cmd.stderr.on('data', (data: Buffer) => stderr.push(String(data)));
      cmd.on('error', reject);
      cmd.on('close', (code) => {
        if (code === 0) resolve(stdout.join(''));
        else reject(new Error(`docker ${args[0]} exited with code ${code}: ${stderr.join('').trim()}`));
      });
    });
  }

  private async runDockerCommand(command: string[], env: NodeJS.ProcessEnv): Promise<void> {
    const [bin, ...args] = command;
    if (!bin) {
      throw new Error('Empty command');
    }
    return new Promise((resolve, reject) => {
      const cmd = spawn(bin, args, { stdio: 'pipe', env });
      const stderr: string[] = [];
      cmd.stderr.on('data', (data: Buffer) => {
        this.logger.debug(`docker: ${String(data).trim()}`);
        stderr.push(String(data).trim());
      });
      cmd.stdout.on('data', (data: Buffer) => {
        this.logger.debug(`docker: ${String(data).trim()}`);
      });
      cmd.on('error', reject);
      cmd.on('close', (code) => {
        if (code === 0) {
          resolve();
        } else {
          reject(new Error(`docker exited with code ${code}: ${stderr.join('\n')}`));
        }
      });
    });
  }

  /**
   * The per-node switch: `autoUpdates` in `<ROOT_FOLDER_HOST>/state/settings.json`, default on. Read
   * from disk at every check, so a hand edit applies without a restart.
   */
  getAutoUpdatesEnabled(): boolean {
    try {
      const settingsPath = path.join(DATA_DIR, 'state', 'settings.json');
      if (fs.existsSync(settingsPath)) {
        const settings = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
        return settings.autoUpdates !== false; // default true
      }
    } catch {
      // ignore
    }
    return true;
  }

  async setAutoUpdatesEnabled(enabled: boolean): Promise<void> {
    // The controller body is not schema-validated, and neither is the MCP input; the reader above
    // treats only a real `false` as off. A stored `"false"` would show the switch as off in the
    // response while auto-update stayed on.
    if (typeof enabled !== 'boolean') {
      throw new BadRequestException('enabled must be true or false');
    }
    // Through the shared settings merge, never a private read-modify-write: see
    // `ConfigurationService.setFileOnlySettings` for what the private one cost.
    await this.config.setFileOnlySettings({ autoUpdates: enabled });
  }

  /**
   * The daily check. `remembered` says whether its time could be written down, and without that nothing is
   * installed. Returns true when a newer Hub is downloaded and only waits for `mayRestart` to say yes.
   */
  private async autoUpdateCheck(remembered: boolean, mayRestart: () => boolean): Promise<boolean> {
    this.logger.info('Running scheduled auto-update check...');
    // Never handed to the desktop app: its installer can ask for the computer's password, and with
    // nobody there to type it the install fails. Settings offers the desktop app update to a person.
    const hubImageOnly: UpdateOptions = { includeDesktopApp: false };
    try {
      const { updateAvailable, latest, current, updateBlockedReason, latestLookupError, failedUpdate } = await this.checkForUpdates(hubImageOnly);
      this.logger.info(`Auto-update check: current=${current}, latest=${latest}, updateAvailable=${updateAvailable}`);

      if (updateBlockedReason) {
        this.logger.info(`Auto-update skipped: ${updateBlockedReason}`);
        return false;
      }
      if (latestLookupError) {
        this.logger.warn(`Auto-update skipped: could not get the latest version. ${latestLookupError}`);
        return false;
      }
      if (!updateAvailable) {
        return false;
      }
      if (!this.getAutoUpdatesEnabled()) {
        this.logger.info(`Auto-update skipped: autoUpdates is off for this node (${latest} is available)`);
        return false;
      }
      if (failedUpdate?.tried && didNotWorkHere(latest, failedUpdate)) {
        this.logger.info(
          `Auto-update skipped: ${failedUpdate.version} did not work on this Hub, so it waits for a newer version than that. ${failedUpdate.reason}`,
        );
        return false;
      }
      if (!remembered) {
        this.logger.warn(`Auto-update skipped: could not write ${UPDATE_CHECK_PATH}, so an update that goes wrong could be tried after every start`);
        return false;
      }
      this.logger.info(`Auto-update: updating the Hub image only, from ${current} to ${latest}; the desktop app update is offered in Settings`);
      const { stack } = await this.performUpdate(latest, { ...hubImageOnly, mayRestart });
      if (stack === 'skipped') {
        this.logger.info(`Auto-update: ${latest} is downloaded. The Hub changes to it when nobody is using it, or in a day at the latest`);
        return true;
      }
    } catch (error) {
      this.logger.error('Auto-update check failed', error);
    }
    return false;
  }

  /**
   * Token for the desktop host update listener (Hub POSTs to host.docker.internal:17400). The desktop
   * keeps it in `state/`, which this container mounts. Older desktop builds wrote it at the data dir's
   * root, which only a Hub running on the host can see, so that file is the fallback.
   */
  private getHostUpdateListenerToken(): string | null {
    for (const tokenPath of this.hostListenerTokenPaths()) {
      const token = readListenerTokenFile(tokenPath);
      if (token) {
        return token;
      }
    }
    return null;
  }

  private hostListenerTokenPaths(): string[] {
    return [path.join(DATA_DIR, 'state', UPDATE_LISTENER_TOKEN_FILENAME), path.join(DATA_DIR, UPDATE_LISTENER_TOKEN_FILENAME)];
  }
}
