import { LoggerService } from '@/core/logger/logger.service';
import { SSEService } from '@/core/sse/sse.service';
import { Inject, Injectable, Optional } from '@nestjs/common';
import { type AppUrn, servedExposureMode } from '@ci-hub/common/types';
import type Dockerode from 'dockerode';
import { DOCKERODE } from '../docker/constants';
import { removeContainers } from '../docker/app-container-removal';
import { hubRouterNames, routersWithoutHubLogin } from '../docker/builders/traefik-labels.builder';
import { TraefikConfigService } from '../docker/traefik-config.service';
import { DockerReadFacade } from '../docker/docker-read.facade';
import { AppFilesManager } from '../apps/app-files-manager';
import { AppsRepository } from '../apps/apps.repository';
import { appIdOf } from '../apps/app-id.helpers';
import { composeOverrideRouters } from '../apps/compose-override-sandbox';
import { InstallPipelineTracker } from '../apps/install-pipeline.tracker';
import type { AppStatus } from '@/core/database/drizzle/types';
import { StatusReportService } from '../status-report/status-report.service';
import { SystemEventsQueue } from '../queue/entities/system-events';
import { appUrnFromLabels } from '@/common/constants';
import { listContainersMatchingAnyLabelSets, managedAppLabelSets } from '../docker/hub-container-query';
import { ConfigurationService } from '@/core/config/configuration.service';
import { AgentNotifyService } from '../agent-notify/agent-notify.service';
import { ErrorReportingService } from '@/core/error-reporting/error-reporting.service';
import { NetworkDiagnosticsService } from '../network/network-diagnostics.service';
import { isPortExposeApp, requiresHubLogin } from '@ci-hub/common/schemas';
import { AppOperationRegistry, operationLiveSince, operationStaleAfterMs } from './app-operation-registry';
import { ExposureSyncService } from './exposure-sync.service';
import { parseDbTimestampMs } from '@/common/helpers/db-timestamp';
import { withTimeout } from '@/common/helpers/with-timeout';

const LONG_RUNNING_TRANSITIONAL_STATES: AppStatus[] = ['installing', 'updating'];

type AppRow = Awaited<ReturnType<AppsRepository['getApps']>>[number];

/** A container Traefik can send requests to: running, or between two crashes. */
function isUp(container: Dockerode.ContainerInfo): boolean {
  return container.State === 'running' || container.State === 'restarting';
}

/**
 * What {@link AppStatusSyncService.takeDownIfRoutedWithoutLogin} did: nothing to do (or another operation
 * holds the app), took the app down, or Docker kept a container of it.
 */
type TakedownOutcome = 'left' | 'taken_down' | 'failed';

interface DockerAppStatus {
  running: number;
  exitZero: number;
  total: number;
  startedJustNow: boolean;
  /** The compose services of the containers that exited with an error. */
  failedServices: string[];
}

/**
 * Docker's `Status` for a container that started under a minute ago. A service that crashes every few
 * seconds reads `running` between crashes and always reads like this.
 */
const STARTED_UNDER_A_MINUTE_AGO = /^Up (less than a second|\d+ seconds?)/i;

/** How long reading one app's containers may take, such as what a failed command left behind. */
const CONTAINER_LIST_TIMEOUT_MS = 5_000;

/** How often, and how many times, an app Docker may still bring back is looked at. See {@link AppStatusSyncService.watchForRecovery}. */
const RECOVERY_LOOK_EVERY_MS = 60_000;
const RECOVERY_LOOKS = 10;

/** An app's containers, counted by what Docker says of each. */
function countContainers(containers: Dockerode.ContainerInfo[]): DockerAppStatus {
  const status: DockerAppStatus = { running: 0, exitZero: 0, total: containers.length, startedJustNow: false, failedServices: [] };
  for (const container of containers) {
    if (container.State === 'running') {
      status.running++;
      status.startedJustNow ||= STARTED_UNDER_A_MINUTE_AGO.test(container.Status);
    }
    if (container.State === 'exited') {
      if (/Exited \(0\)/.test(container.Status)) status.exitZero++;
      else status.failedServices.push(container.Labels?.['com.docker.compose.service'] ?? '');
    }
  }
  return status;
}

const TRANSITIONAL_STATES: AppStatus[] = [
  'installing',
  'uninstalling',
  'stopping',
  'starting',
  'updating',
  'resetting',
  'restarting',
  'backing_up',
  'restoring',
];

/** The Docker socket is missing, refusing connections, or not readable by the Hub's user. */
function isDockerSocketUnavailable(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const { code, address, message } = error as { code?: unknown; address?: unknown; message?: unknown };
  const names = [address, message].some((value) => typeof value === 'string' && value.includes('docker.sock'));
  return names && ['EACCES', 'EPERM', 'ENOENT', 'ECONNREFUSED'].includes(String(code));
}

/** A Docker call the read-only proxy in front of the socket refused: docker-modem's "(HTTP code 403) ..." error, with the status as `statusCode`. */
function isReadOnlyDockerProxyRefusal(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const { statusCode, message } = error as { statusCode?: unknown; message?: unknown };
  return statusCode === 403 && typeof message === 'string' && message.includes('blocked by the read-only test proxy');
}

@Injectable()
export class AppStatusSyncService {
  /** Untracked app URNs already warned about, so the five-minute sync does not repeat itself. */
  private readonly reportedUntrackedApps = new Set<string>();

  /** The user config routers without the Hub login already logged for each app, so the sync does not repeat itself. */
  private readonly loggedUserConfigRouters = new Map<string, string>();

  /** The next look at each app that is being watched for its recovery. */
  private readonly recoveryLooks = new Map<AppUrn, NodeJS.Timeout>();

  constructor(
    private readonly logger: LoggerService,
    private readonly appRepository: AppsRepository,
    private readonly sseService: SSEService,
    private readonly systemEventsQueue: SystemEventsQueue,
    private readonly configuration: ConfigurationService,
    @Inject(DOCKERODE) private readonly docker: Dockerode,
    private readonly installPipelineTracker: InstallPipelineTracker,
    private readonly operationRegistry: AppOperationRegistry,
    @Optional() private readonly agentNotifyService?: AgentNotifyService,
    @Optional() private readonly errorReportingService?: ErrorReportingService,
    @Optional() private readonly networkDiagnostics?: NetworkDiagnosticsService,
    @Optional() private readonly dockerReadFacade?: DockerReadFacade,
    @Optional() private readonly statusReportService?: StatusReportService,
    @Optional() private readonly appFilesManager?: AppFilesManager,
    @Optional() private readonly traefikConfigService?: TraefikConfigService,
    @Optional() private readonly exposureSyncService?: ExposureSyncService,
  ) {
    if (this.configuration.get('userSettings').eventsTimeout > 5) {
      const eventsTimeout = this.configuration.get('userSettings').eventsTimeout;
      this.logger.warn(
        `You have set a high events timeout of ${eventsTimeout} minutes. Consider lowering if app status syncs are not occurring as expected.`,
      );
      this.errorReportingService?.captureWarning(
        'App status sync configured with a high events timeout',
        { eventsTimeoutMinutes: eventsTimeout },
        { debounceKey: 'app-status-sync:high-events-timeout', debounceMs: 60 * 60_000 },
      );
    }

    this.systemEventsQueue.onEvent(async (data, reply) => {
      if (data.command === 'sync_app_statuses') {
        const result = await this.syncAllAppStatuses();
        await reply(result);
        return;
      }

      if (data.command === 'write_status_report') {
        if (!this.statusReportService) {
          await reply({ success: false, message: 'Status report unavailable' });
          return;
        }

        try {
          const written = await this.statusReportService.writeReport();
          await reply({ success: true, message: `Status report written to ${written}` });
        } catch (error) {
          await reply({ success: false, message: error instanceof Error ? error.message : String(error) });
        }
        return;
      }

      if (data.command === 'reconcile_orphan_networks') {
        if (!this.networkDiagnostics) {
          await reply({ success: false, message: 'Network diagnostics unavailable' });
          return;
        }

        const result = await this.networkDiagnostics.reconcileOrphanNetworks();
        await reply(result);
      }
    });
  }

  /** How many of an app's containers that exited with an error are one-shots, which don't make the app stopped. */
  private async failedOneShotCount(appUrn: AppUrn, { failedServices }: Pick<DockerAppStatus, 'failedServices'>): Promise<number> {
    if (failedServices.length === 0) {
      return 0;
    }
    const oneShots = await this.appFilesManager?.getOneShotServiceNames(appUrn);
    return failedServices.filter((service) => oneShots?.has(service)).length;
  }

  /**
   * Whether an app is up: a container runs, and every other one is a one-shot that has ended. A clean exit
   * counts only beside a running container: that is a one-shot init service that finished. Every container
   * exited 0 is an app stopped with `docker stop`, such as by the desktop's Stop Hub. A one-shot that exited
   * with an error counts here too: the app is running and the page shows Needs attention for that container.
   */
  private async isAppUp(appUrn: AppUrn, status: DockerAppStatus): Promise<boolean> {
    return status.running > 0 && status.running + status.exitZero + (await this.failedOneShotCount(appUrn, status)) === status.total;
  }

  /**
   * The status an app settles on when a command on it failed: `running` while Docker has all of it up,
   * `stopped` when nothing of it is. The failure alone does not tell. It can come before the command touched
   * a container, from a `down` that did not work, or from a wait that ended while the command ran on, and an
   * app that kept running then read Stopped (CI-Hub#2376).
   *
   * `implied`, the status the failure points to, stands when Docker cannot settle it: no answer in time, only
   * some containers up, or one that started under a minute ago, which a crash loop reads as between two
   * crashes. It stands too for a port-expose app, which has no containers, and for a failed install, which
   * keeps its message and Retry install. Docker may still bring back an app left down, so it is watched.
   */
  async statusAfterFailure(appUrn: AppUrn, implied: AppStatus): Promise<AppStatus> {
    if (implied === 'install_failed') {
      this.watchForRecovery(appUrn);
      return implied;
    }
    try {
      const app = await this.appRepository.getAppByUrn(appUrn);
      if (!app || isPortExposeApp(app.config)) {
        return implied;
      }
      const containers = await this.containersOf(appUrn);
      if (!containers.some(isUp)) {
        return 'stopped';
      }
      const status = countContainers(containers);
      if (!status.startedJustNow && (await this.isAppUp(appUrn, status))) {
        return 'running';
      }
    } catch (error) {
      this.logger.warn(`Could not read what ${appUrn} is after a failure: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (implied === 'stopped') {
      this.watchForRecovery(appUrn);
    }
    return implied;
  }

  private containersOf(appUrn: AppUrn): Promise<Dockerode.ContainerInfo[]> {
    return withTimeout(
      listContainersMatchingAnyLabelSets(this.docker, managedAppLabelSets(appUrn)),
      CONTAINER_LIST_TIMEOUT_MS,
      `Docker did not list its containers within ${CONTAINER_LIST_TIMEOUT_MS / 1000}s`,
    );
  }

  /**
   * Looks once a minute whether an app that failed to start or install has come up after all. The Hub leaves
   * a crashing app to Docker's restarts when nobody asked for the start, as after Start all, and an app they
   * brought back read Stopped until the five-minute sync came round (CI-Hub#2376). That sync also passes over
   * an app that is only just up. Ends when the app is up, when none of its containers is, when something else
   * set its status, or after `looks`.
   */
  watchForRecovery(appUrn: AppUrn, looks = RECOVERY_LOOKS): void {
    clearTimeout(this.recoveryLooks.get(appUrn));
    const timer = setTimeout(() => {
      this.recoveryLooks.delete(appUrn);
      void this.lookForRecovery(appUrn, looks - 1);
    }, RECOVERY_LOOK_EVERY_MS);
    timer.unref();
    this.recoveryLooks.set(appUrn, timer);
  }

  private async lookForRecovery(appUrn: AppUrn, looksLeft: number): Promise<void> {
    try {
      const app = await this.appRepository.getAppByUrn(appUrn);
      if (app?.status !== 'stopped' && app?.status !== 'install_failed') {
        return;
      }
      const containers = await this.containersOf(appUrn);
      if (!containers.some(isUp)) {
        return;
      }
      const status = countContainers(containers);
      if (!status.startedJustNow && (await this.isAppUp(appUrn, status))) {
        if (await this.appRepository.updateAppByIdIfStatus(app.id, app.status, { status: 'running' })) {
          this.sseService.emit('app', { event: 'status_change', appUrn, appStatus: 'running' });
          this.logger.info(`${appUrn} came up after all: '${app.status}' -> 'running'`);
        }
        return;
      }
    } catch (error) {
      this.logger.warn(`Could not look whether ${appUrn} came up after all: ${error instanceof Error ? error.message : String(error)}`);
    }
    // Not up yet, or no answer: Docker is at its slowest just when every app starts at once.
    if (looksLeft > 0) {
      this.watchForRecovery(appUrn, looksLeft);
    }
  }

  async syncAllAppStatuses() {
    try {
      this.logger.debug('Starting app status sync');

      const apps = await this.appRepository.getApps();
      const containers = await listContainersMatchingAnyLabelSets(this.docker, managedAppLabelSets());

      const containersByApp = new Map<string, Dockerode.ContainerInfo[]>();

      for (const container of containers) {
        const appUrn = appUrnFromLabels(container.Labels);
        if (!appUrn) continue;
        containersByApp.set(appUrn, [...(containersByApp.get(appUrn) ?? []), container]);
      }

      let syncedCount = 0;
      let skippedCount = 0;
      const { eventsTimeoutMs, queueTimeoutMs } = this.getGraceWindowsMs();

      for (const app of apps) {
        const appUrn: AppUrn = `${app.appName}:${app.appStoreSlug}` as AppUrn;

        const isTransitional = TRANSITIONAL_STATES.includes(app.status);
        const transitionalGraceMs = LONG_RUNNING_TRANSITIONAL_STATES.includes(app.status) ? queueTimeoutMs : eventsTimeoutMs;
        if (isTransitional) {
          // A restart, backup, or restore takes the containers down before it brings them back, so
          // Docker cannot say whether one is still running. The registry can, for as long as the queue
          // waits for the command. Past that the caller has given up on it, and an entry that never
          // clears, such as a force stop hung on Docker, must not hold the app forever.
          const operation = this.operationRegistry.get(appUrn);
          if (operation && Date.now() - operationLiveSince(operation) < queueTimeoutMs) {
            this.logger.debug(`Skipping ${appUrn} - '${app.status}' operation still in progress`);
            skippedCount++;
            continue;
          }
          const timeSinceUpdate = Date.now() - parseDbTimestampMs(app.updatedAt);
          if (timeSinceUpdate < transitionalGraceMs) {
            this.logger.debug(`Skipping ${appUrn} - in recent transitional state '${app.status}'`);
            skippedCount++;
            continue;
          }
          const minutesStuck = Math.round(timeSinceUpdate / 60000);
          this.logger.warn(`App ${appUrn} stuck in '${app.status}' for ${minutesStuck} minutes`);
          this.errorReportingService?.captureWarning(
            `App ${appUrn} stuck in '${app.status}'`,
            { appUrn, status: app.status, minutesStuck },
            { debounceKey: `app-status-sync:stuck:${appUrn}:${app.status}`, debounceMs: 30 * 60_000 },
          );
        }

        // Port-expose workloads are not Docker-managed; keep them running so Traefik
        // and Cloudflare exposure sync continue to treat them as available.
        if (isPortExposeApp(app.config)) {
          if (app.status === 'uninstalling') {
            skippedCount++;
            continue;
          }

          if (app.status === 'running') {
            skippedCount++;
          } else {
            await this.appRepository.updateAppById(app.id, { status: 'running' });
            this.sseService.emit('app', { event: 'status_change', appUrn, appStatus: 'running' });
            this.logger.info(`Synced ${appUrn}: '${app.status}' -> 'running' (port-expose)`);
            syncedCount++;
          }
          continue;
        }

        const takedown = await this.takeDownIfRoutedWithoutLogin(app, appUrn, containersByApp.get(appUrn) ?? []);
        if (takedown === 'taken_down') {
          syncedCount++;
          continue;
        }
        // Some containers may be gone by now, so what Docker listed above no longer holds. The next pass reads it again.
        if (takedown === 'failed') {
          skippedCount++;
          continue;
        }

        const dockerStatus = countContainers(containersByApp.get(appUrn) ?? []);
        let newStatus: AppStatus;
        let everyContainerExitedCleanly = false;

        if (dockerStatus.total === 0) {
          if (app.status === 'install_failed') {
            skippedCount++;
            continue;
          }

          if (app.status === 'installing') {
            const timeSinceUpdate = Date.now() - parseDbTimestampMs(app.updatedAt);
            const stillLive = this.installPipelineTracker.getActive() === appUrn || Boolean(this.operationRegistry.get(appUrn));
            if (timeSinceUpdate < transitionalGraceMs || stillLive) {
              skippedCount++;
              continue;
            }

            const applied = await this.appRepository.updateAppByIdIfStatus(app.id, 'installing', { status: 'install_failed' });
            if (!applied) {
              skippedCount++;
              continue;
            }

            const message = `Install stalled with no containers after ${Math.round(timeSinceUpdate / 60000)} minutes. Retry the install.`;
            this.sseService.emit('app', {
              event: 'install_error',
              appUrn,
              appStatus: 'install_failed',
              error: message,
            });
            this.logger.warn(`Healed stranded install ${appUrn}: 'installing' -> 'install_failed'`);
            this.agentNotifyService?.notify('install_error', { appUrn }, 'high');
            this.errorReportingService?.reportAppFailure({
              appUrn,
              phase: 'install',
              message,
            });
            syncedCount++;
            continue;
          }

          // Installed row + no containers means the app is stopped (compose down),
          // not uninstalled. Keep "missing" for install verification / SSE uninstall
          // events — never as the durable status of an installed app.
          newStatus = 'stopped';
        } else if (await this.isAppUp(appUrn, dockerStatus)) {
          // An app that failed to come up gets back to `running` by itself once its containers do, but
          // one look at a crash loop can land between two crashes. It gets another look in a minute then.
          if ((app.status === 'install_failed' || app.status === 'stopped') && dockerStatus.startedJustNow) {
            if (!this.recoveryLooks.has(appUrn)) {
              this.watchForRecovery(appUrn, 1);
            }
            skippedCount++;
            continue;
          }
          newStatus = 'running';
        } else if (app.status === 'install_failed') {
          // Containers left by a failed install, crash-looping or stuck in `Created`, do not make it a
          // stopped app. `stopped` lost the failure message and Retry install. It also sent the next
          // try through Start, past install's port handling (#2041).
          skippedCount++;
          continue;
        } else {
          newStatus = 'stopped';
          everyContainerExitedCleanly = dockerStatus.exitZero === dockerStatus.total;
          if (dockerStatus.running > 0) {
            this.logger.warn(`App ${appUrn} has mixed container states: ${dockerStatus.running}/${dockerStatus.total} running`);
            this.errorReportingService?.captureWarning(
              `App ${appUrn} has mixed container states`,
              { appUrn, runningContainers: dockerStatus.running, totalContainers: dockerStatus.total },
              { debounceKey: `app-status-sync:mixed:${appUrn}`, debounceMs: 30 * 60_000 },
            );
          }
        }

        if (app.status !== newStatus) {
          const applied = await this.appRepository.updateAppByIdIfStatus(app.id, app.status, { status: newStatus });
          if (!applied) {
            this.logger.debug(`Skipped ${appUrn}: status changed since sync snapshot ('${app.status}' -> '${newStatus}')`);
            skippedCount++;
            continue;
          }

          this.sseService.emit('app', { event: 'status_change', appUrn, appStatus: newStatus });
          this.logger.info(`Synced ${appUrn}: '${app.status}' -> '${newStatus}'`);

          // Detect crash: running → stopped (containers gone or unhealthy)
          // Not when every container exited 0: something stopped the app on purpose, such as
          // `docker stop` or the desktop's Stop Hub, and a stop from the Hub reports no crash either.
          if (app.status === 'running' && newStatus === 'stopped' && !everyContainerExitedCleanly) {
            this.agentNotifyService?.notify('app.crashed', { appUrn, previousStatus: app.status, newStatus }, 'high');
            await this.reportAppCrash(appUrn, app.status, newStatus);
          }
          syncedCount++;
        }
      }

      this.reportUntrackedAppContainers(containers, new Set(apps.map((app) => `${app.appName}:${app.appStoreSlug}`)));

      this.logger.debug(`App status sync completed: ${syncedCount} synced, ${skippedCount} skipped`);

      return {
        success: true,
        message: `Synced ${syncedCount} apps`,
        syncedCount,
        skippedCount,
        totalApps: apps.length,
      };
    } catch (error) {
      if (isDockerSocketUnavailable(error)) {
        // Every pass fails the same way until the socket is readable, so one warning an hour says so.
        this.logger.warn(`App status sync skipped: the Docker socket is not reachable. ${String(error)}`);
        this.errorReportingService?.captureWarning(
          'App status sync cannot reach the Docker socket',
          { surface: 'app-status-sync' },
          { debounceKey: 'app-status-sync:docker-socket', debounceMs: 60 * 60_000 },
        );
      } else if (isReadOnlyDockerProxyRefusal(error)) {
        // The proxy refuses the same listing on every pass, so one warning an hour says so.
        this.logger.warn(`App status sync refused by the read-only Docker proxy. ${String(error)}`);
        this.errorReportingService?.captureWarning(
          'App status sync was refused by the read-only Docker proxy',
          { surface: 'app-status-sync' },
          { debounceKey: 'app-status-sync:docker-proxy-refused', debounceMs: 60 * 60_000 },
        );
      } else {
        this.logger.error('Error during app status sync:', error);
        // Status sync is what detects app crashes. If the loop itself dies and we
        // only log locally, crash detection goes dark with no Sentry signal.
        this.errorReportingService?.captureException(error, { surface: 'app-status-sync' });
      }

      return {
        success: false,
        message: `Error during sync: ${String(error)}`,
        syncedCount: 0,
        skippedCount: 0,
        totalApps: 0,
      };
    }
  }

  /**
   * Takes an app down when Traefik routes any of its running containers without the Hub login while
   * the app has it on (`requiresHubLogin`). Compose puts the login on every route of such an app
   * (`withHubLoginOnEveryRouter`), so a route without it is on a container made without the login and
   * never rebuilt: by an older Hub, as when the app's folder is gone, or before the login was turned on
   * and its restart failed. Traefik reads those routes from the container's labels, so only taking the
   * container away closes them.
   *
   * A router the app's enabled user config declares, or whose middlewares it sets, is the operator's
   * own and is left as they wrote it (`composeOverrideRouters`). It is logged once. One of the Hub's own
   * routers for the app that the user config only changes otherwise (its priority, say) still gets the
   * login from the Hub, so without it that router counts.
   *
   * Every container of the app goes by the IDs this sync listed. The app's network stays. The app reads
   * Stopped. A Start builds it again with the login or says its files are missing. Left alone while an
   * operation holds the app or has claimed it. The takedown claims the app as a stop itself, so a
   * command sent meanwhile is refused instead of racing the removal. A removal Docker refuses leaves
   * the status for the next pass, which reads Docker again.
   */
  private async takeDownIfRoutedWithoutLogin(app: AppRow, appUrn: AppUrn, containers: Dockerode.ContainerInfo[]): Promise<TakedownOutcome> {
    const unguarded = requiresHubLogin(app)
      ? [...new Set(containers.filter(isUp).flatMap((container) => routersWithoutHubLogin(container.Labels)))]
      : [];
    if (unguarded.length === 0) {
      this.loggedUserConfigRouters.delete(appUrn);
      return 'left';
    }
    const isOperatorRouter = await this.userConfigRouterTest(app, appUrn);
    this.logUserConfigRouters(appUrn, unguarded.filter(isOperatorRouter));
    const routers = unguarded.filter((router) => !isOperatorRouter(router));
    if (routers.length === 0) {
      return 'left';
    }
    const claim = this.operationRegistry.claim(appUrn, 'stop');
    if (!claim.claimed) {
      return 'left';
    }
    try {
      return await this.takeDown(app, appUrn, containers, routers);
    } finally {
      this.operationRegistry.releaseClaim(appUrn, claim.token);
    }
  }

  /**
   * Whether a router is the operator's, from the app's user config while it is on: one it sets the
   * middlewares of, or one it names that isn't the Hub's own. None is when the user config is off,
   * missing or can't be read. Then every router without the login counts.
   */
  private async userConfigRouterTest(app: AppRow, appUrn: AppUrn): Promise<(router: string) => boolean> {
    if (app.userConfigEnabled === false || !this.appFilesManager) {
      return () => false;
    }
    let operators: ReturnType<typeof composeOverrideRouters>;
    try {
      operators = composeOverrideRouters((await this.appFilesManager.getUserComposeFile(appUrn)).content);
    } catch (error) {
      this.logger.debug(`Could not read the user config of ${appUrn}: ${error instanceof Error ? error.message : String(error)}`);
      return () => false;
    }
    const hubRouters = hubRouterNames(appIdOf(app.appName, app.appStoreSlug));
    return (router) => {
      const name = router.toLowerCase();
      const set = operators.get(name);
      return set !== undefined && (set.setsMiddlewares || !hubRouters.has(name));
    };
  }

  /** Logs the user config routers without the Hub login once for each set an app has. */
  private logUserConfigRouters(appUrn: AppUrn, routers: string[]): void {
    const key = routers.join(',');
    if (routers.length === 0) {
      this.loggedUserConfigRouters.delete(appUrn);
      return;
    }
    if (this.loggedUserConfigRouters.get(appUrn) === key) {
      return;
    }
    this.loggedUserConfigRouters.set(appUrn, key);
    this.logger.info(
      `App ${appUrn} has the Hub login on while its user config routes ${routers.join(', ')} without it. The status sync leaves them as configured.`,
    );
  }

  /** {@link takeDownIfRoutedWithoutLogin} with the app claimed. */
  private async takeDown(app: AppRow, appUrn: AppUrn, containers: Dockerode.ContainerInfo[], routers: string[]): Promise<TakedownOutcome> {
    let removed: string[];
    try {
      removed = await removeContainers(this.docker, containers);
    } catch (error) {
      this.logger.error(
        `App ${appUrn} is routed without the Hub login it has on (${routers.join(', ')}). Taking it down failed: ${error instanceof Error ? error.message : String(error)}`,
      );
      this.errorReportingService?.captureWarning(
        'Could not take down an app routed without its Hub login',
        { appUrn, routers },
        { debounceKey: `app-status-sync:routed-without-login-failed:${appUrn}`, debounceMs: 60 * 60_000 },
      );
      return 'failed';
    }

    this.logger.warn(
      `App ${appUrn} was routed without the Hub login it has on (${routers.join(', ')}), from containers made without it by an older Hub or before the login was turned on. ` +
        `Took them down: ${removed.join(', ')}. Start the app to run it with the login.`,
    );
    this.errorReportingService?.captureWarning(
      'Took down an app routed without its Hub login',
      { appUrn, routers },
      { debounceKey: `app-status-sync:routed-without-login:${appUrn}`, debounceMs: 24 * 60 * 60_000 },
    );

    // A failed install keeps its message and Retry install.
    if (app.status !== 'stopped' && app.status !== 'install_failed') {
      if (await this.appRepository.updateAppByIdIfStatus(app.id, app.status, { status: 'stopped' })) {
        this.sseService.emit('app', { event: 'status_change', appUrn, appStatus: 'stopped' });
        this.logger.info(`Synced ${appUrn}: '${app.status}' -> 'stopped'`);
      }
    }
    // apps.yml copied the routes from those containers. Rebuilt, it keeps only the app's "stopped" page.
    await this.traefikConfigService?.regenerateTraefikConfig(0);
    // Cloudflare may hold copies of what the public address served without the login. Nothing serves it now.
    if (servedExposureMode(app) === 'cloudflare') {
      void this.exposureSyncService?.purgeEdgeCache(appUrn);
    }
    return 'taken_down';
  }

  /**
   * Warns about containers labelled as a Hub app whose app has no row. The Hub cannot restart,
   * reconfigure, expose, or uninstall them, and the apps page does not list them. A database wiped
   * or restored while its apps kept running leaves exactly this, for example a `cihub reset` from a
   * CLI older than #1485, which did not remove apps. Reported, not removed: the containers may hold
   * data the operator wants back.
   *
   * Containers with no Hub label at all, such as the four started with `docker run` on beta-max
   * (2026-09-22), are not seen here; `cihub reset` removes those from the Hub network instead.
   */
  private reportUntrackedAppContainers(containers: Dockerode.ContainerInfo[], trackedUrns: Set<string>): void {
    const untracked = new Map<string, string[]>();
    for (const container of containers) {
      const appUrn = appUrnFromLabels(container.Labels);
      if (!appUrn || trackedUrns.has(appUrn)) continue;
      const name = (container.Names?.[0] ?? container.Id ?? 'unnamed').replace(/^\//, '');
      untracked.set(appUrn, [...(untracked.get(appUrn) ?? []), name]);
    }
    // Forget URNs that were fixed, so they are reported again if they come back.
    for (const appUrn of this.reportedUntrackedApps) {
      if (!untracked.has(appUrn)) this.reportedUntrackedApps.delete(appUrn);
    }
    for (const [appUrn, names] of untracked) {
      if (this.reportedUntrackedApps.has(appUrn)) continue;
      this.reportedUntrackedApps.add(appUrn);
      this.logger.warn(
        `Containers labelled as app ${appUrn} run without an app record, so this Hub cannot manage them: ${names.join(', ')}. ` +
          'Remove them with `docker rm -f`, or install the app again.',
      );
      this.errorReportingService?.captureWarning(
        'Hub app containers without an app record',
        { appUrn, containers: names },
        { debounceKey: `app-status-sync:untracked:${appUrn}`, debounceMs: 24 * 60 * 60_000 },
      );
    }
  }

  /**
   * Report a marketplace app crash. The report names the unhealthy containers and their states.
   * Container logs are not attached: app-controlled output can carry private data, so the report
   * says which containers failed and how, and nothing from inside them.
   */
  private async reportAppCrash(appUrn: AppUrn, previousStatus: AppStatus, newStatus: AppStatus): Promise<void> {
    let containers: Array<{ name: string; state: string; logs?: string }> | undefined;
    let message = `App transitioned from ${previousStatus} to ${newStatus} during status sync`;

    if (this.dockerReadFacade) {
      try {
        const diag = await this.dockerReadFacade.diagnoseAppContainers(appUrn);
        if (diag.unhealthy.length > 0) {
          containers = diag.unhealthy.map(({ name, state }) => ({ name, state }));
          const containerSummary = diag.unhealthy.map((container) => `${container.name} (${container.state})`).join('\n');
          message = `${message}\n${containerSummary}`;
        }
      } catch (diagError) {
        this.logger.warn(`Failed to diagnose containers for crashed app ${appUrn}: ${String(diagError)}`);
      }
    }

    this.errorReportingService?.reportAppFailure({
      appUrn,
      phase: 'crash',
      message,
      containers,
    });
  }

  /**
   * How long an app in a transitional state is left alone. While the registry lists its operation,
   * the app-events queue's own timeout for a command (see QueueModule), counted from the entry's
   * creation. A row the registry does not list, as after a backend restart, gets `eventsTimeout`
   * from its last update, or the queue timeout for `installing` and `updating`, whose image pulls
   * take longer. Apart from an install and an uninstall that goes through, a command RabbitMQ hands to
   * the new process writes no status when it ends, so this sync is what settles that row, and a longer
   * window only keeps it spinning.
   */
  private getGraceWindowsMs(): { eventsTimeoutMs: number; queueTimeoutMs: number } {
    const eventsTimeoutMinutes = this.configuration.get('userSettings').eventsTimeout;
    return {
      eventsTimeoutMs: eventsTimeoutMinutes * 60 * 1000,
      queueTimeoutMs: operationStaleAfterMs(eventsTimeoutMinutes),
    };
  }
}
