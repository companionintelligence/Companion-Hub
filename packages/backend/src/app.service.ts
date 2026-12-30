import { randomInt } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Inject, Injectable, type OnApplicationShutdown } from '@nestjs/common';
import { isPortExposeApp } from '@ci-hub/common/schemas';
import type { AppUrn } from '@ci-hub/common/types';
import { APP_DATA_DIR, appUrnFromLabels, DATA_DIR, HUB_MANAGED_LABEL, HUB_STACK_REGISTRY_REPO } from './common/constants';
import { TranslatableError } from './common/error/translatable-error';
import { createAppUrn } from './common/helpers/app-helpers';
import { redactSecretsForLog } from './common/helpers/log-privacy';
import { fillHubContainerName } from './common/helpers/traefik-hub-address';
import { withTimeout } from './common/helpers/with-timeout';
import { detectHubContainer } from './modules/inference/backends/host-url.util';
import { CacheService, ONE_DAY_IN_SECONDS } from './core/cache/cache.service';
import { resolveHubBuildInfo, runningHubVersion } from './core/build-info/hub-build-info';
import { ConfigurationService, newHubLocalKey } from './core/config/configuration.service';
import { DatabaseService } from './core/database/database.service';
import { FilesystemService } from './core/filesystem/filesystem.service';
import { LoggerService } from './core/logger/logger.service';
import { SSEService } from './core/sse/sse.service';
import { AppLifecycleService, STATUSES_A_HUB_RESTART_INTERRUPTS } from './modules/app-lifecycle/app-lifecycle.service';
import { AppStatusSyncService } from './modules/app-lifecycle/app-status-sync.service';
import { AppStoreService } from './modules/app-stores/app-store.service';
import { MarketplaceService } from './modules/marketplace/marketplace.service';
import { RepoEventsQueue } from './modules/queue/entities/repo-events';
import { SystemEventsQueue } from './modules/queue/entities/system-events';
import { repairHubDockerConfig } from './modules/docker/docker-credential-helpers';
import { DOCKERODE } from './modules/docker/docker.module';
import { listContainersMatchingAnyLabelSets, managedAppLabelSets } from './modules/docker/hub-container-query';
import Dockerode from 'dockerode';
import { RegistryService } from './utils/registry/registry.service';
import { PortManagerService } from './modules/network/port-manager.service';
import { pruneIdleManagedNetworks } from './modules/network/prune-idle-managed-networks';
import { AppsRepository } from './modules/apps/apps.repository';
import { APP_SESSION_KEY_PREFIX, SESSION_KEY_PREFIX } from './modules/auth/session.manager';
import { fillEdgeHopAddresses } from './modules/network/edge-hops';
import { TRAEFIK_CONTAINER_NAME } from './modules/network/network-constants';

/** How long the boot waits for Docker to list the app containers before it skips the recreate. */
const BOOT_CONTAINER_LIST_TIMEOUT_MS = 15_000;

/**
 * How long a boot start the queue refused waits for the queue before it is tried once more. RabbitMQ
 * has answered several minutes after the Hub booted.
 */
const BOOT_START_QUEUE_WAIT_MS = 10 * 60_000;
const BOOT_START_QUEUE_POLL_MS = 2_000;

/**
 * Cron pattern for every 15 minutes from a random second on, for the jobs that ask Portal. On the usual
 * pattern every Hub asks at :00, :15, :30, and :45 of its clock, all of them in the same second.
 */
function everyQuarterHour(): string {
  const minute = randomInt(15);
  return `${randomInt(60)} ${[0, 15, 30, 45].map((quarter) => quarter + minute).join(',')} * * * *`;
}

/** How long the boot waits on each Docker call that starts Traefik after its ACME store was recreated. */
const BOOT_TRAEFIK_START_TIMEOUT_MS = 15_000;

@Injectable()
export class AppService implements OnApplicationShutdown {
  /**
   * The host-local credential `cihub` presents on the box (claim, doctor, pool). Minted once into
   * `state/settings.json` and never rotated here — an operator who wants it rotated deletes the key
   * from the file and restarts. It replaced the Portal DEVICE key in that role, which is also held by
   * first-party Memory (`AppHelpers`) and so could not stay a Hub credential. See AuthMiddleware.
   */
  private async ensureHubLocalKey(): Promise<void> {
    if (this.configuration.getConfig().hubLocalKey) {
      return;
    }
    try {
      await this.configuration.setFileOnlySettings({ hubLocalKey: newHubLocalKey() });
      this.logger.info('Minted the host-local key into state/settings.json');
    } catch (error) {
      // Boot goes on: `cihub` on the box reports a missing key with the paths it checked.
      this.logger.warn(`Could not mint the host-local key: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private isDockerBootstrapPermissionIssue(error: unknown): boolean {
    if (!(error instanceof Error)) return false;

    const err = error as NodeJS.ErrnoException;
    const message = error.message.toLowerCase();
    return (
      err.code === 'EACCES' ||
      err.code === 'EPERM' ||
      message.includes('connect eacces') ||
      message.includes('permission denied') ||
      message.includes('docker.sock')
    );
  }

  constructor(
    private readonly cache: CacheService,
    private readonly configuration: ConfigurationService,
    private readonly logger: LoggerService,
    private readonly repoQueue: RepoEventsQueue,
    private readonly systemEventsQueue: SystemEventsQueue,
    private readonly filesystem: FilesystemService,
    private readonly appStoreService: AppStoreService,
    private readonly marketplaceService: MarketplaceService,
    private readonly databaseService: DatabaseService,
    private readonly appLifecycleService: AppLifecycleService,
    private readonly appStatusSync: AppStatusSyncService,
    private readonly sseService: SSEService,
    private readonly registryService: RegistryService,
    private readonly portManager: PortManagerService,
    private readonly appsRepository: AppsRepository,
    @Inject(DOCKERODE) private docker: Dockerode,
  ) {}

  onApplicationShutdown() {
    this.logger.stopPeriodicFlush();
  }

  public async bootstrap() {
    try {
      this.logger.info('Starting bootstrap...');
      await repairHubDockerConfig(this.logger);
      // #933: wait for Postgres before touching it. `depends_on: service_healthy` only gates the
      // FIRST stack start — a Hub container restarting alone (update, crash, OOM) races a DB that
      // may itself be restarting or waiting on Docker DNS. Bounded wait, then fail loudly.
      await this.databaseService.waitUntilReady();
      await this.databaseService.migrate();

      await this.ensureHubLocalKey();
      this.logger.info('Database migration completed');

      // No key is seeded at boot. Every MCP key is created deliberately by an operator (Settings →
      // Security) or provisioned to an app; the appliance ships with none. The previous "Default"
      // key was derived from the appliance seed, which made it the one credential here that could
      // not be rotated and that anyone with read access to the state directory already held.

      // Validate data directory integrity
      await this.validateDataDirectories();

      // Do not block listen on Docker prune — a hung dockerode call on Desktop can
      // starve the event loop before /api/health/live is reachable.
      //
      // Filtered on the managed label, never a bare prune. Docker's `/networks/prune`
      // counts only RUNNING containers as "in use", so an unfiltered prune at boot
      // deleted the network of every stopped compose stack on the host — a developer's
      // ci-server worktree, anything the operator runs beside the Hub — and their
      // stopped containers then failed to start with "network <id> not found". The
      // Hub owns only what it created; networks it did not label (including app
      // networks written before the label existed) are left to the orphan reconcile
      // job, which checks stopped containers too.
      //
      // And not Docker's prune even for the Hub's own networks: Stop Hub keeps every app
      // container stopped to start it again, so their networks have only stopped users
      // when the Hub boots (#2313). pruneIdleManagedNetworks counts stopped containers.
      void withTimeout(pruneIdleManagedNetworks(this.docker, HUB_MANAGED_LABEL), 15_000, 'Docker network prune timed out after 15s')
        .then(({ removed, failed }) => {
          this.logger.info(removed.length > 0 ? `Docker networks pruned: ${removed.join(', ')}` : 'Docker networks pruned');
          for (const { networkName, message } of failed) {
            this.logger.warn(`Docker network prune could not remove ${networkName}: ${message}`);
          }
        })
        .catch((error) => {
          if (this.isDockerBootstrapPermissionIssue(error)) {
            this.logger.warn(
              `Skipping Docker network prune during bootstrap because the Docker socket is not accessible yet: ${
                error instanceof Error ? error.message : String(error)
              }`,
            );
            return;
          }
          this.logger.warn(`Docker network prune skipped: ${error instanceof Error ? error.message : String(error)}`);
        });

      const { version, __prod__ } = this.configuration.getConfig();
      const config = this.configuration.getConfig();
      this.logger.info('Log level', config.userSettings.logLevel);
      // Never the raw object: it holds the database and queue passwords, both signing secrets and the
      // Portal keys, and Settings → Logs hands this log to whoever asks for it (#1724).
      this.logger.debug('Starting with configuration', redactSecretsForLog(config));

      await this.logger.flush();
      this.logger.startPeriodicFlush();
      this.logger.info('Logger flushed, daily rotation scheduled');

      // The build, from the image stamp — not `CI_HUB_VERSION`, which comes from the install's env
      // file and was wrong on 10 of 16 fleet Hubs. Both are logged: when they disagree, this line is
      // where an operator reading container logs finds out which number they have been trusting.
      // Same facts as `GET /api/hub/build`.
      const build = resolveHubBuildInfo();
      this.logger.info(`Running build: ${build.summary}${build.imageRef ? ` from ${build.imageRef}` : ''}`);
      this.logger.info(`Env file declares CI_HUB_VERSION=${build.declaredVersion ?? '(unset)'}`);

      const buster = this.cache.get('buster');
      if (buster !== version) {
        this.logger.info('Clearing cache...');
        // Sessions live in the same store but are not cache: wiping them here signed
        // every user out of every device on each upgrade (#944), and wiping app sessions
        // sends every open app tab back through edge SSO. The prefixes come from the
        // session store itself so a change to its key shape cannot silently
        // re-introduce that.
        this.cache.clear([SESSION_KEY_PREFIX, APP_SESSION_KEY_PREFIX]);
        this.cache.set('buster', version, ONE_DAY_IN_SECONDS * 365);
        this.logger.info('Cache cleared');
      }

      await this.appStoreService.registerCloudAppStore();

      this.logger.info('Initializing marketplace...');
      await this.marketplaceService.initialize();
      this.logger.info('Marketplace initialized');

      // Refresh app store catalogs in the background so CI Marketplace and legacy
      // git stores pick up newly published versions without waiting for the cron job.
      void this.appStoreService
        .pullRepositories()
        .then(() => this.marketplaceService.initialize())
        .catch((error) => {
          this.logger.warn(`Background app store catalog sync failed: ${error instanceof Error ? error.message : String(error)}`);
        });

      // The one regular sync of the app stores
      this.logger.info('Setting up repeatable repo update job...');
      this.repoQueue.publishRepeatable({ command: 'update_all' }, everyQuarterHour());
      this.logger.info('Repo update job scheduled');

      this.logger.info('Setting up repeatable orphan network reconcile job...');
      this.systemEventsQueue.publishRepeatable({ command: 'reconcile_orphan_networks' }, '*/30 * * * *');
      this.logger.info('Orphan network reconcile job scheduled');

      // Keeps CI_HUB_STATUS.md current for fleet auditing. The file carries its own
      // generatedAt, so a Hub that stops writing is visible as a stale timestamp
      // rather than as a file that quietly describes a machine it no longer matches.
      // It checks in with Portal, and reading the installed apps refreshes the catalog from there.
      this.logger.info('Setting up repeatable status report job...');
      this.systemEventsQueue.publishRepeatable({ command: 'write_status_report' }, everyQuarterHour());
      this.logger.info('Status report job scheduled');

      this.logger.info('Copying assets...');
      await this.copyAssets();
      this.logger.info('Assets copied');

      // Backfill port allocations for apps installed before the port manager
      await this.migrateExistingPortAllocations();

      // Not a blanket recreate: compose replaces only the app services whose definition this
      // version changed (see AppLifecycleService.restartRunningApps).
      if (__prod__ && (buster !== version || version === 'nightly')) {
        this.logger.info('Restarting running apps...');
        await this.appLifecycleService.restartRunningApps();
        this.logger.info('Finished restarting running apps');
      } else if (__prod__) {
        await this.startAppsLeftDownAtBoot();
      }

      // Only now, so the first sync finds an app started above `starting`, not `running` with no
      // containers, which it reports as a crash.
      this.logger.info('Setting up repeatable app status sync job...');
      this.systemEventsQueue.publishRepeatable({ command: 'sync_app_statuses' }, '*/5 * * * *');
      this.logger.info('App status sync job scheduled');

      this.logger.info('Bootstrap completed successfully');
    } catch (e) {
      this.logger.error('Bootstrap error:', e);
      throw e; // Re-throw to ensure startup fails if bootstrap fails
    }
  }

  private static readonly VERSION_TTL_MS = 30_000;
  private static readonly VERSION_LOOKUP_TIMEOUT_MS = 2_500;
  private versionCache: {
    value: { current: string; latest: string; body: string; releases: { version: string; body: string }[] };
    at: number;
  } | null = null;
  private versionInFlight: Promise<{ current: string; latest: string; body: string; releases: { version: string; body: string }[] }> | null = null;

  /** The running version plus any already-fetched latest. Never hits the network. */
  public peekLocalVersion() {
    const currentVersion = runningHubVersion(this.configuration.getConfig().version);
    if (this.versionCache) {
      return { ...this.versionCache.value, current: currentVersion };
    }
    return {
      current: currentVersion,
      latest: currentVersion,
      body: '',
      releases: [] as { version: string; body: string }[],
    };
  }

  /** Warm the version cache without blocking bootstrap. */
  public refreshVersionInBackground() {
    void this.getVersion().catch(() => undefined);
  }

  public async getVersion() {
    const now = Date.now();
    if (this.versionCache && now - this.versionCache.at < AppService.VERSION_TTL_MS) {
      return this.versionCache.value;
    }
    if (this.versionInFlight) {
      return this.versionInFlight;
    }

    this.versionInFlight = (async () => {
      const local = this.peekLocalVersion();
      const lookup = this.registryService.getTagsSinceWithHubFallback(HUB_STACK_REGISTRY_REPO, local.current);
      try {
        const { tags, error } = await withTimeout(lookup, AppService.VERSION_LOOKUP_TIMEOUT_MS, 'version lookup timed out');
        if (error !== null) {
          // Unknown is not "no release": a release found earlier stays.
          this.versionCache = { value: local, at: Date.now() };
          return local;
        }
        return this.keepVersion(local.current, tags);
      } catch {
        this.versionCache = { value: local, at: Date.now() };
        // The page stops waiting, the lookup doesn't (RegistryService ends it). On a slow link it lands
        // later and its release then replaces this answer. Settings reads it again after Check for
        // updates and would otherwise be told there is no release for the next 30 s.
        void lookup
          .then(({ tags, error }) => {
            if (error === null && this.versionCache?.value === local) {
              this.keepVersion(local.current, tags);
            }
          })
          .catch(() => undefined);
        return local;
      }
    })().finally(() => {
      this.versionInFlight = null;
    });

    return this.versionInFlight;
  }

  private keepVersion(current: string, tags: string[]) {
    const releases = tags.map((tag) => ({
      version: tag,
      body: `Release ${tag}`,
    }));
    const value = {
      current,
      latest: releases[0]?.version ?? current,
      body: '',
      releases,
    };
    this.versionCache = { value, at: Date.now() };
    return value;
  }

  public async copyAssets() {
    const { directories } = this.configuration.getConfig();
    const { dataDir, appDataDir } = directories;

    // Create base folders
    this.logger.info('Creating base folders');
    await this.filesystem.createDirectories([
      path.join(dataDir, 'apps'),
      path.join(dataDir, 'state'),
      path.join(dataDir, 'repos'),
      path.join(dataDir, 'backups'),
      path.join(appDataDir),
      path.join(dataDir, 'state', 'traefik', 'config'),
      path.join(dataDir, 'state', 'traefik', 'dynamic'),
      path.join(dataDir, 'state', 'traefik', 'tls'),
    ]);

    // Before traefik.yml, whose rewrite can restart Traefik: that restart fails too while the store is missing.
    const acmeStorage = await this.ensureTraefikAcmeStorage(dataDir);

    // Copy Traefik config files from assets to shared location
    try {
      this.logger.info('Copying Traefik config files...');
      const assetsTraefikDir = path.join(process.cwd(), 'assets', 'traefik');
      const traefikConfigDest = path.join(dataDir, 'state', 'traefik', 'config');

      // Ensure config directory exists
      await this.filesystem.createDirectory(traefikConfigDest);

      const staticConfig = await this.copyTraefikConfigFile(
        path.join(assetsTraefikDir, 'traefik.yml'),
        path.join(traefikConfigDest, 'traefik.yml'),
        (content) => {
          // Prefer operator email; avoid example.com (LetsEncrypt rejects it). localhost is for local ACME only.
          let next = content.replace('{{ACME_EMAIL}}', process.env.ACME_EMAIL ?? 'admin@localhost');
          // The edge hops Traefik trusts forwarded headers from: the same
          // HUB_EDGE_CLOUDFLARED_IP / HUB_EDGE_TAILSCALE_IP the compose file pins
          // those containers to, so the two cannot disagree. By address, never
          // the edge subnet, whose gateway is how the host reaches Traefik. See
          // `resolveEdgeHops` and ProxyTrustService.
          next = fillEdgeHopAddresses(next);
          // SECURITY: the Traefik dashboard/API is shipped fail-closed (`insecure: false`
          // in assets/traefik/traefik.yml). Only opt back into the unauthenticated
          // dashboard for explicit local development — never in production/staging/test,
          // where the prod compose publishes :8080 to the host.
          if (process.env.NODE_ENV === 'development') {
            next = next.replace(/^(\s*)insecure:\s*false\s*$/m, '$1insecure: true');
          }
          return next;
        },
      );
      // Traefik reads traefik.yml only when it starts, and on an upgrade it has usually started
      // already, from the file the previous Hub wrote: compose recreates it as soon as this
      // container has started, well before bootstrap reaches here. Without this, a change here (the
      // edge hops' `trustedIPs`, say) waited for Traefik's next restart for some other reason.
      if (staticConfig === 'replaced') {
        if (acmeStorage === 'missing') {
          // A restart would stop a Traefik that is serving and then fail to start it without the store.
          this.logger.warn('traefik.yml changed, but Traefik is not restarted: it could not start again without its ACME store');
        } else {
          await this.restartTraefikForStaticConfig();
        }
      }

      // Copy dynamic config
      const dynamicDestDir = path.join(dataDir, 'state', 'traefik', 'dynamic');
      await this.filesystem.createDirectory(dynamicDestDir);
      // The desktop app writes this file as shipped on every launch, so on the default container name
      // the Hub must leave it exactly as shipped too. See fillHubContainerName.
      await this.copyTraefikConfigFile(path.join(assetsTraefikDir, 'dynamic', 'dynamic.yml'), path.join(dynamicDestDir, 'dynamic.yml'), (content) =>
        fillHubContainerName(content),
      );
    } catch (error) {
      this.logger.warn(`Failed to copy Traefik config files: ${error instanceof Error ? error.message : error}. Traefik may not start correctly.`);
    }

    // After the config files, so a Traefik started here reads the ones this boot wrote.
    if (acmeStorage === 'created') {
      await this.startTraefikAfterAcmeStorageRepair();
    }

    // Create media folders (with timeout to prevent hanging)
    this.logger.info('Creating media folders');
    try {
      await Promise.race([
        this.filesystem.createDirectories([
          path.join(dataDir, 'media', 'torrents', 'watch'),
          path.join(dataDir, 'media', 'torrents', 'complete'),
          path.join(dataDir, 'media', 'torrents', 'incomplete'),
          path.join(dataDir, 'media', 'usenet', 'watch'),
          path.join(dataDir, 'media', 'usenet', 'complete'),
          path.join(dataDir, 'media', 'usenet', 'incomplete'),
          path.join(dataDir, 'media', 'downloads', 'watch'),
          path.join(dataDir, 'media', 'downloads', 'complete'),
          path.join(dataDir, 'media', 'downloads', 'incomplete'),
          path.join(dataDir, 'media', 'data', 'books'),
          path.join(dataDir, 'media', 'data', 'comics'),
          path.join(dataDir, 'media', 'data', 'movies'),
          path.join(dataDir, 'media', 'data', 'music'),
          path.join(dataDir, 'media', 'data', 'tv'),
          path.join(dataDir, 'media', 'data', 'podcasts'),
          path.join(dataDir, 'media', 'data', 'images'),
          path.join(dataDir, 'media', 'data', 'roms'),
        ]),
        new Promise((_, reject) => setTimeout(() => reject(new Error('Media folder creation timed out after 10 seconds')), 10000)),
      ]);
      this.logger.info('Media folders created successfully');
    } catch (error) {
      // Don't fail startup if media folder creation times out or fails
      // They'll be created on-demand when needed
      this.logger.warn(`Media folder creation failed or timed out: ${error instanceof Error ? error.message : error}. Continuing startup...`);
    }
  }

  /**
   * Writes `dest` from the asset at `src`. Returns `replaced` when a previous file with different
   * content was overwritten, `unchanged` when it already matched, `created` when there was no file
   * before, and `failed` when nothing was written.
   */
  private async copyTraefikConfigFile(
    src: string,
    dest: string,
    transform?: (content: string) => string,
  ): Promise<'created' | 'replaced' | 'unchanged' | 'failed'> {
    const fileName = path.basename(dest);

    if (!(await this.filesystem.pathExists(src))) {
      this.logger.warn(`Traefik config file not found at ${src}`);
      return 'failed';
    }

    let previous: string | null = null;
    if (await this.filesystem.pathExists(dest)) {
      if (await this.filesystem.isDirectory(dest)) {
        this.logger.warn(`Traefik config destination is a directory, removing it before rewriting ${fileName}: ${dest}`);
        const removed = await this.filesystem.removeDirectory(dest);
        if (!removed) {
          this.logger.warn(`Failed to remove directory at Traefik config destination ${dest}. ${fileName} was not restored.`);
          return 'failed';
        }
      } else {
        previous = await this.filesystem.readTextFile(dest);
      }
    }

    const rawContent = await this.filesystem.readTextFile(src);
    if (rawContent == null) {
      this.logger.warn(`Failed to read Traefik config source file at ${src}`);
      return 'failed';
    }

    const content = transform ? transform(rawContent) : rawContent;
    const wrote = await this.filesystem.writeTextFile(dest, content);

    if (wrote) {
      this.logger.info(`Copied ${fileName}`);
      if (previous == null) {
        return 'created';
      }
      // Trailing whitespace aside: the write appends a newline, and the CLI seeds the file without one.
      return previous.trimEnd() === content.trimEnd() ? 'unchanged' : 'replaced';
    }

    this.logger.warn(`Failed to copy ${fileName} to ${dest}`);
    return 'failed';
  }

  /**
   * Restarts a running Traefik so it reads the traefik.yml just written. Only after a real change,
   * so an ordinary boot leaves it alone. A Traefik that is not running reads the new file when it
   * starts, and one that cannot be restarted keeps its old static config until it next restarts,
   * which is what always happened before; neither stops the boot.
   */
  private async restartTraefikForStaticConfig(): Promise<void> {
    try {
      const traefik = this.docker.getContainer(TRAEFIK_CONTAINER_NAME);
      const info = await traefik.inspect();
      if (!info?.State?.Running) {
        this.logger.debug('traefik.yml changed and Traefik is not running; it reads the new file when it starts');
        return;
      }
      this.logger.info('traefik.yml changed; restarting Traefik, which reads it only at startup');
      await traefik.restart();
    } catch (error) {
      this.logger.warn(
        `Could not restart Traefik after rewriting traefik.yml: ${error instanceof Error ? error.message : String(error)}. ` +
          'It keeps its previous static config until it next restarts.',
      );
    }
  }

  /**
   * The compose file mounts Traefik's ACME store as a file with `create_host_path: false`, so Traefik
   * cannot start while it is missing. `cihub up` and the desktop app create it before they start the
   * stack, but a Hub started any other way never put it back. A data dir that lost it kept working
   * only until Traefik next restarted (CI-Hub#2055).
   *
   * A directory at that path is left alone. A Traefik container that ran with one has a directory at its
   * mount point. Docker will not bind a file onto it ("Are you trying to mount a directory onto a file"),
   * so swapping in a file here would keep that container from starting at all. `missing` means the store
   * could not be created.
   */
  private async ensureTraefikAcmeStorage(dataDir: string): Promise<'present' | 'created' | 'directory' | 'missing'> {
    const acmeStorage = path.join(dataDir, 'state', 'traefik', 'acme_storage.json');

    if (await this.filesystem.isFile(acmeStorage)) {
      return 'present';
    }

    if (await this.filesystem.isDirectory(acmeStorage)) {
      this.logger.warn(
        `Traefik's ACME store is a directory, so Traefik cannot get certificates: ${acmeStorage}. ` +
          `To fix it, run docker rm -f ${TRAEFIK_CONTAINER_NAME}, delete the directory, then run cihub up or relaunch the desktop app`,
      );
      return 'directory';
    }

    // Traefik drops its ACME resolver when the store's group or others have any access ("too open, please use 600").
    const result = await this.filesystem.createFileIfMissing(acmeStorage, '{}', 0o600);
    if (result === 'exists') {
      return 'present';
    }
    if (result === 'failed') {
      this.logger.warn(`Failed to create Traefik's ACME store at ${acmeStorage}. Traefik cannot start until it exists.`);
      return 'missing';
    }
    this.logger.warn(`Traefik's ACME store was missing; created an empty one at ${acmeStorage}`);
    return 'created';
  }

  /**
   * Starts a Traefik that is down after the Hub had to recreate its ACME store. Docker does not retry a
   * container whose bind mount was missing, restart policy or not, so after a reboot it stays exited
   * until something starts it. A Traefik in any other state is left alone. A failure does not stop
   * the boot. Each Docker call is bounded because the Hub does not listen until the boot is done.
   */
  private async startTraefikAfterAcmeStorageRepair(): Promise<void> {
    // A backend run from source on the host has no Traefik of its own: one named `traefik` belongs to an installed Hub.
    if (!detectHubContainer()) {
      this.logger.debug('Not starting Traefik: this backend does not run in the Hub container');
      return;
    }
    const seconds = BOOT_TRAEFIK_START_TIMEOUT_MS / 1000;
    try {
      const traefik = this.docker.getContainer(TRAEFIK_CONTAINER_NAME);
      const info = await withTimeout(traefik.inspect(), BOOT_TRAEFIK_START_TIMEOUT_MS, `Docker did not inspect Traefik within ${seconds}s`);
      const status = info?.State?.Status;
      if (status !== 'exited' && status !== 'created') {
        return;
      }
      this.logger.info(`Starting Traefik (${status}), which could not start while its ACME store was missing`);
      await withTimeout(traefik.start(), BOOT_TRAEFIK_START_TIMEOUT_MS, `Docker did not start Traefik within ${seconds}s`);
    } catch (error) {
      const statusCode = (error as { statusCode?: number } | undefined)?.statusCode;
      if (statusCode === 404) {
        this.logger.debug('No Traefik container to start after recreating its ACME store');
        return;
      }
      // Compose or Docker started it between the inspect and this start.
      if (statusCode === 304) {
        this.logger.debug('Traefik was already started');
        return;
      }
      this.logger.warn(
        `Could not start Traefik after recreating its ACME store: ${error instanceof Error ? error.message : String(error)}. ` +
          `Start it with: docker start ${TRAEFIK_CONTAINER_NAME}`,
      );
    }
  }

  /**
   * Validate that critical data directories exist and are writable.
   * Creates missing directories and logs warnings for potential data loss.
   */
  private async validateDataDirectories(): Promise<void> {
    // Bind-mounted subtrees must be writable; /data itself is often root-owned in the image.
    const criticalDirs = [
      { name: 'app-data', path: APP_DATA_DIR },
      { name: 'cache', path: path.join(DATA_DIR, 'cache') },
      { name: 'state', path: path.join(DATA_DIR, 'state') },
      { name: 'apps', path: path.join(DATA_DIR, 'apps') },
      { name: 'user-config', path: path.join(DATA_DIR, 'user-config') },
    ];

    for (const dir of criticalDirs) {
      try {
        await fs.promises.access(dir.path, fs.constants.F_OK);
      } catch {
        this.logger.warn(`Critical directory missing: ${dir.path} — creating it`);
        await fs.promises.mkdir(dir.path, { recursive: true });
      }

      try {
        await fs.promises.access(dir.path, fs.constants.W_OK);
      } catch {
        this.logger.error(`Critical directory not writable: ${dir.path}`);
      }
    }

    // Check for data loss: sentinel file in app-data
    const sentinelPath = path.join(APP_DATA_DIR, '.ci-hub-initialized');
    try {
      await fs.promises.access(sentinelPath);
      this.logger.info('Data integrity check passed — app-data volume intact');
    } catch {
      // Check if this is a fresh install or data loss
      const appsDir = path.join(DATA_DIR, 'apps');
      try {
        const entries = await fs.promises.readdir(appsDir);
        if (entries.length > 0) {
          this.logger.error(
            'POTENTIAL DATA LOSS: App definitions exist but app-data sentinel is missing. ' +
              'This may indicate the app-data volume was recreated. ' +
              'Check that app databases and configs are intact.',
          );
        }
      } catch {
        // apps dir empty or missing — fresh install
      }

      // Create sentinel for future checks
      try {
        await fs.promises.writeFile(
          sentinelPath,
          JSON.stringify({
            createdAt: new Date().toISOString(),
            version: process.env.CI_HUB_VERSION || 'unknown',
          }),
        );
        this.logger.info('Created app-data sentinel file (first run or volume reset)');
      } catch (err) {
        this.logger.error(`Failed to create sentinel file: ${err}`);
      }
    }

    this.logger.info('Data directory validation completed');
  }

  /**
   * Backfill port allocations for apps that were installed before the port manager existed.
   * Scans all installed apps and creates port_allocation records for any that are missing.
   *
   * Corrects the main allocation of an app whose row names another port, too. A save and a reinstall
   * left the table behind until they learned to keep it in step, so such records exist on Hubs today.
   * An exposed port's save still does. The row is what the app publishes. A port another app holds
   * stays as it is: a start refused on it moves the app (`moveMainPortOffHostConflict`).
   */
  private async migrateExistingPortAllocations() {
    try {
      const apps = await this.appsRepository.getApps();
      let migrated = 0;

      for (const installedApp of apps) {
        if (!installedApp.port) continue;

        const appUrn = `${installedApp.appName}:${installedApp.appStoreSlug}` as import('@ci-hub/common/types').AppUrn;
        try {
          await this.portManager.migrateExistingApp(appUrn, installedApp.port, installedApp.port);
          if (!(await this.portManager.setMainPort(appUrn, installedApp.port))) {
            this.logger.warn(`Port ${installedApp.port} of ${appUrn} is already allocated, so its main allocation stays as it was`);
          }
          migrated++;
        } catch (err) {
          this.logger.warn(`Failed to migrate port allocation for ${appUrn}: ${err}`);
        }
      }

      if (migrated > 0) {
        this.logger.info(`Port allocation migration: checked ${apps.length} apps, backfilled ${migrated}`);
      }
    } catch (err) {
      this.logger.warn(`Port allocation migration failed (non-fatal): ${err}`);
    }
  }

  /**
   * Starts each app whose row says `running` but that has no container at all, and each app left
   * `starting` or `restarting`, on a boot that keeps the version and so skips `restartRunningApps`.
   * Uninstalling the desktop app with its data kept removes every app container and leaves the cache,
   * so after a reinstall of the same version those apps stayed down and the first status sync reported
   * each one as a crash.
   *
   * An app the Hub went down in the middle of starting or restarting is started again whatever
   * containers it has: nothing else finishes that command, and its status stays `starting` or
   * `restarting` until it is settled (see `STATUSES_A_HUB_RESTART_INTERRUPTS`). It comes back as a
   * start, so a restart the Hub went down on before its `down` leaves unchanged containers running.
   *
   * A stopped app stays stopped. So does a running app with any container left, running or not: the
   * desktop's Stop Hub leaves exited containers, and the status sync reads what they say. When Docker
   * does not list the containers in time, no running app is started, but an app left `starting` or
   * `restarting` still is: it needs no listing. A start the queue refuses because it is not up yet is
   * tried once more when it is. A start that fails otherwise, or again, settles the app as `stopped`,
   * or as `running` if Docker still has all of it up, so the next boot does not try it again.
   */
  private async startAppsLeftDownAtBoot() {
    let candidates: Awaited<ReturnType<AppsRepository['getApps']>>;
    try {
      candidates = (await this.appsRepository.getApps()).filter(
        (app) => (app.status === 'running' || STATUSES_A_HUB_RESTART_INTERRUPTS.has(app.status)) && !isPortExposeApp(app.config),
      );
    } catch (error) {
      this.logger.warn(`Could not look for apps to start at boot: ${error instanceof Error ? error.message : String(error)}`);
      return;
    }
    if (candidates.length === 0) return;

    // Undefined when Docker did not answer: then no running app is started, since none can be told apart.
    let withContainers: Set<string | undefined> | undefined;
    if (candidates.some((app) => app.status === 'running')) {
      try {
        // Bounded like the network prune above: the boot waits on this before it listens, and a
        // dockerode call that hangs on Desktop would keep /api/health/live down.
        const containers = await withTimeout(
          listContainersMatchingAnyLabelSets(this.docker, managedAppLabelSets()),
          BOOT_CONTAINER_LIST_TIMEOUT_MS,
          `Docker did not list the app containers within ${BOOT_CONTAINER_LIST_TIMEOUT_MS / 1000}s`,
        );
        withContainers = new Set(containers.map((container) => appUrnFromLabels(container.Labels)));
      } catch (error) {
        this.logger.warn(`Could not look for running apps without containers at boot: ${error instanceof Error ? error.message : String(error)}`);
      }
    }

    const refused: Array<{ id: number; appUrn: AppUrn }> = [];
    for (const app of candidates) {
      const appUrn = createAppUrn(app.appName, app.appStoreSlug);
      if (app.status === 'running') {
        if (!withContainers || withContainers.has(appUrn)) continue;
        this.logger.warn(`App ${appUrn} is marked running but has no containers; starting it so compose creates them again`);
      } else {
        this.logger.warn(`App ${appUrn} was ${app.status} when the Hub stopped; starting it again so the command finishes`);
      }
      try {
        // Not left `running`: a start the queue never took puts back the status it read, and the
        // status sync reports a `running` app with no containers as a crash.
        if (!(await this.appsRepository.updateAppByIdIfStatus(app.id, app.status, { status: 'starting' }))) continue;
        await this.startAppAtBoot(appUrn);
      } catch (error) {
        if (error instanceof TranslatableError && error.message === 'APP_ERROR_QUEUE_UNAVAILABLE') {
          refused.push({ id: app.id, appUrn });
          continue;
        }
        await this.markBootStartFailed(app.id, appUrn, error);
      }
    }

    if (refused.length > 0) {
      void this.startRefusedAppsOnceQueueIsUp(refused);
    }
  }

  /**
   * Tries each boot start the queue refused once more, as soon as the queue is up, or after
   * BOOT_START_QUEUE_WAIT_MS. The apps stay `starting` meanwhile. The status sync runs on the same
   * connection, so it cannot read them before the queue is up.
   */
  private async startRefusedAppsOnceQueueIsUp(apps: Array<{ id: number; appUrn: AppUrn }>) {
    this.logger.info(`Waiting for the queue to start ${apps.map(({ appUrn }) => appUrn).join(', ')}`);
    // Every queue shares one connection, so the system queue is up when the app queue is.
    let waited = 0;
    while (waited < BOOT_START_QUEUE_WAIT_MS && this.systemEventsQueue.unavailableReason() !== undefined) {
      await new Promise((resolve) => setTimeout(resolve, BOOT_START_QUEUE_POLL_MS));
      waited += BOOT_START_QUEUE_POLL_MS;
    }

    for (const { id, appUrn } of apps) {
      try {
        await this.startAppAtBoot(appUrn);
      } catch (error) {
        await this.markBootStartFailed(id, appUrn, error);
      }
    }
  }

  private async startAppAtBoot(appUrn: AppUrn) {
    await this.appLifecycleService.startApp({
      appUrn,
      skipPull: true,
      onlyRecreateChanged: true,
      actor: { kind: 'system', reason: 'bootstrap-recreate' },
    });
  }

  /** Settles the app as a failed start does. The Hub may have gone down before the command it was in touched a container. */
  private async markBootStartFailed(appId: number, appUrn: AppUrn, error: unknown) {
    const status = await this.appStatusSync.statusAfterFailure(appUrn, 'stopped');
    this.logger.error(`Could not start ${appUrn}; it is ${status}: ${error instanceof Error ? error.message : String(error)}`);
    const settled = await this.appsRepository.updateAppByIdIfStatus(appId, 'starting', { status }).catch((updateError: unknown) => {
      this.logger.warn(`Could not mark ${appUrn} ${status}: ${updateError instanceof Error ? updateError.message : String(updateError)}`);
      return false;
    });
    if (settled) {
      this.sseService.emit('app', { event: 'status_change', appUrn, appStatus: status });
    }
  }
}
