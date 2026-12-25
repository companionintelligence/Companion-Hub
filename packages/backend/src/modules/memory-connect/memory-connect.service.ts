import { createHash } from 'node:crypto';
import net from 'node:net';
import { BadRequestException, HttpStatus, Injectable, type OnApplicationBootstrap, type OnModuleDestroy } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import type { AppUrn } from '@ci-hub/common/types';
import { TranslatableError } from '@/common/error/translatable-error';
import { extractAppUrn } from '@/common/helpers/app-helpers';
import { resolveBrowserHost } from '@/common/helpers/browser-host';
import { parseDbTimestampMs } from '@/common/helpers/db-timestamp';
import {
  buildHubLocalOrigin,
  buildHubOwnComputerOrigins,
  buildHubPublicOrigin,
  buildHubTailnetOrigin,
  isPrivateHostname,
  isTailnetHostname,
  isUntrustedLoopbackOrigin,
} from '@/common/helpers/hub-origin';
import { ConfigurationService } from '@/core/config/configuration.service';
import type { AppStatus } from '@/core/database/drizzle/types';
import { LoggerService } from '@/core/logger/logger.service';
import { AppLifecycleService, type HeldApp } from '@/modules/app-lifecycle/app-lifecycle.service';
import { AppsRepository } from '@/modules/apps/apps.repository';
import type { PublicDnsFailureReason } from '@/modules/cloudflare/cloudflare-client.service';
import { TunnelHealthService } from '@/modules/cloudflare/tunnel-health.service';
import { DeviceRegistrationRepository } from '@/modules/registration/device-registration.repository';
import { UserRepository } from '@/modules/user/user.repository';
import { AsyncMutex } from '@/utils/mutex/async-mutex';
import { INSTALL_GLOBAL_HUB_USER_ID, type MemoryConnectionRow, type MemoryConnectionState } from './memory-connection.repository';
import { MemoryConnectionService, normalizeHubUserId } from './memory-connection.service';
import { type MemoryConnectTarget, MemoryExchangeClient } from './memory-exchange.client';
import { isMemoryProviderApp } from './memory-provider.predicate';
import { type MemoryProviderRuntimeInfo, MemoryProviderResolver, type MemoryProviderRuntimeStatus } from './memory-provider.resolver';
import { PendingConnectStore } from './pending-connect.store';

/** Must remain below CI-Server's CONNECT_KEY_TTL_DAYS so apps rotate before their credentials expire. */
const ROTATE_KEY_AFTER_MS = 60 * 24 * 60 * 60 * 1000;
const ROTATE_SWEEP_INTERVAL_MS = 12 * 60 * 60 * 1000;
/** Delay before the first sweep so rotation never slows Hub startup. */
const ROTATE_INITIAL_DELAY_MS = 60 * 1000;

/**
 * Maintenance states restore their previous run state, so credential updates must not restart them.
 * Starting apps remain eligible because a queued restart prevents use of a key CI-Server has retired.
 * The `AppStatus` type forces new statuses to be classified here.
 */
const DOWN_APP_STATUSES: readonly AppStatus[] = [
  'stopped',
  'stopping',
  'missing',
  'installing',
  'install_failed',
  'uninstalling',
  'backing_up',
  'restoring',
  'updating',
  'resetting',
];

type ApplyOutcome = 'restarted' | 'restarting' | 'deferred' | 'failed';

/**
 * What a connect decided under the connection lock: where the person lands, and the restart that
 * applies it, which runs after the lock is let go.
 */
interface ConnectOutcome {
  next: string;
  error?: true;
  /** `finish`: connected, so restart and show the interstitial. `apply`: failed after keys were revoked, so restart to drop them. */
  restart?: 'finish' | 'apply';
}

type ActiveConnection = Awaited<ReturnType<MemoryConnectionService['getActiveConnection']>>;

/** Rows hold `normalizeHubUserId` of the id they were written with, so ids compare the same way. */
function isSameHubUser(a: string | number | null | undefined, b: string | number | null | undefined): boolean {
  return normalizeHubUserId(a) === normalizeHubUserId(b);
}

/**
 * A connection with no Hub person on it (`hub_user_id` 0), from before connections were per person.
 * It is nobody's, so it reads as the app's connection for everyone and anyone may disconnect it.
 */
function isInstallGlobal(row: Pick<MemoryConnectionRow, 'hubUserId'>): boolean {
  return normalizeHubUserId(row.hubUserId) === INSTALL_GLOBAL_HUB_USER_ID;
}

/** Whether `row` belongs to a Hub person other than `hubUserId`. */
function isAnotherPersons(row: Pick<MemoryConnectionRow, 'hubUserId'>, hubUserId: string | number | null | undefined): boolean {
  return !isInstallGlobal(row) && !isSameHubUser(row.hubUserId, hubUserId);
}

/** Stands in for a failed provider lookup, which withholds launchers instead of failing the independent state poll. */
const PROVIDER_INFO_UNKNOWN: MemoryProviderRuntimeInfo = { status: 'absent', localOnly: false };

/** Where a callback lands when the connect failed after another person's connection was revoked. */
const PREVIOUS_CONNECTION_REMOVED_REDIRECT = '/?memoryConnect=previous_removed';

/** Where a callback lands when the person no longer holds the grant that connecting takes. */
const CONNECT_DENIED_REDIRECT = '/?memoryConnect=denied';

/** Where a callback lands when another operation holds the app: nothing was revoked or exchanged. */
function connectBusyRedirect(appUrn: AppUrn): string {
  return `/?${new URLSearchParams({ memoryConnect: 'busy', app: appUrn }).toString()}`;
}

/**
 * Where a callback lands when the connect failed after consent: the app's page in the Hub, which
 * says so and offers Connect Memory again (#2544). The app's own address said nothing, so a person
 * whose Hub sign-in outlasted CI Memory's one-minute code landed there still not connected. A
 * custom app's page (`/apps/<name>`) reads no marker, so that one ends on Home with the message.
 */
function connectFailedRedirect(appUrn: AppUrn): string {
  let parts: { appName: string; appStoreId: string };

  try {
    parts = extractAppUrn(appUrn);
  } catch {
    return '/?memoryConnect=error';
  }

  if (parts.appStoreId === '_user') {
    return '/?memoryConnect=error';
  }

  return `/apps/${encodeURIComponent(parts.appStoreId)}/${encodeURIComponent(parts.appName)}?memoryConnect=error`;
}

/** Machine-readable reasons let the UI explain a disabled Connect button. */
export type ConnectBlockedReason =
  /** ci-memory is not installed; there is nothing to connect to. */
  | 'memory_absent'
  /** ci-memory is installing / booting; a connect would 400 until it is up. */
  | 'memory_starting'
  /** ci-memory is installed but down (stopped, install_failed, …). */
  | 'memory_offline'
  /** This appliance has no public origin at all (unregistered / placeholder domain). */
  | 'hub_not_provisioned'
  /** The Hub's public origin is down and this caller cannot reach the LAN route either. */
  | 'hub_unreachable'
  /** ci-memory only has a LAN address and this caller is off-network. */
  | 'provider_local_only'
  /**
   * ci-memory's address is the Hub machine's loopback (a listen-all Hub with a local-only ci-memory), and
   * this caller reached the Hub on a host that can't stand in for it, so its consent page has no address
   * this browser can open.
   */
  | 'memory_loopback_only'
  /**
   * ci-memory's consent page is its host-port address. That port answers on 127.0.0.1 only because the
   * operator didn't open it on the network, so only a browser on the Hub's own computer can open it.
   */
  | 'memory_hub_computer_only'
  /**
   * `memory_hub_computer_only` for a caller on the Hub's tailnet name. A browser on the Hub's own computer
   * is refused there too, so the reason must not send it to that computer: what works from a tailnet name
   * is ci-memory on Private VPN.
   */
  | 'memory_hub_computer_only_tailnet'
  /**
   * This browser is on the Hub's own computer, and ci-memory was started before it could return a browser
   * to the Hub's address there. Its next restart changes that.
   */
  | 'memory_restart_needed'
  /** The Portal refused ci-memory a public address, so its consent page has no address to reach. */
  | 'memory_address_refused';

/** Launcher availability is caller-scoped because a LAN route is not reachable from every browser. */
export interface ConnectLaunchers {
  /** Public launcher, or null when there is no working public route. */
  connectUrl: string | null;
  /** Launcher on the Hub's LAN address, or on its own computer's for a browser there. Null when this caller can use neither. */
  connectUrlLocal: string | null;
  /** Whether either launcher above is usable by this caller. */
  connectable: boolean;
  /** Why not, when `connectable` is false; null otherwise. */
  reason: ConnectBlockedReason | null;
}

/** State + the browser-reachable launcher URLs a wrapper needs to render its gate. */
export interface MemoryConnectStatus extends ConnectLaunchers {
  state: MemoryConnectionState;
  /**
   * The app runs with another Hub person's connection. `state` is the caller's own, so a page or
   * gate can say so instead of calling the app unconnected; connecting replaces that person's key.
   */
  connectedByOther: boolean;
}

/** Preserves the request origin so the flow does not move across cookie scopes. */
export interface RequestOriginContext {
  /** Host header of the incoming request (`192.168.1.5:80`, `hub-x.example.com`). */
  host?: string;
  /**
   * The address the Hub page that sent the request is open at, as its browser names it (`Origin`, sent with
   * every POST). A proxy in front of the Hub may put the loopback address it dials in `Host`, never here.
   */
  page?: string;
}

/** Richer status for the Hub app-detail UI. */
export interface MemoryConnectUiStatus extends MemoryConnectStatus {
  /** Whether this app is a memory consumer at all (else the UI shows nothing). */
  applicable: boolean;
  /** Whether CI Memory is installed (a row exists) — installing/stopped included. */
  memoryInstalled: boolean;
  /** Whether CI Memory is actually running, i.e. a connect can succeed right now. */
  memoryReady: boolean;
  /** Coarse provider lifecycle, so the UI can say WHY it isn't ready (starting vs offline). */
  providerStatus: MemoryProviderRuntimeStatus;
  /** The UI uses expiry only as a fallback because connected keys rotate automatically. */
  keyExpiresAt: string | null;
  /**
   * Whose connection `connectedByOther` is about: their username, or null when it is false or the Hub
   * no longer has that person. Not part of the state an app reads about itself.
   */
  connectedByUsername: string | null;
}

/**
 * AppLifecycleService is resolved lazily because a static dependency would create a cycle through AppsModule.
 */
/** Loopback names a browser resolves to its own machine. Takes a bare hostname (IPv6 without brackets). */
function isLoopbackHostname(hostname: string | null | undefined): boolean {
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1';
}

/**
 * Whether a browser that opened the Hub on this name is on the Hub's own computer: a loopback name, or a
 * name under `.localhost`, which browsers resolve to loopback too (RFC 6761). Such a browser opens a port
 * published on 127.0.0.1.
 */
function namesOwnComputer(hostname: string | null | undefined): boolean {
  return isLoopbackHostname(hostname) || Boolean(hostname?.toLowerCase().endsWith('.localhost'));
}

/**
 * `start` refused because ci-memory's consent page has no address this browser can open. The controller
 * lands the browser on the Hub with its own marker rather than the generic "not ready yet" one.
 */
export class MemoryConsentUnreachableException extends BadRequestException {
  /** ci-memory's port answers on the Hub's own computer only, so no other computer can open its consent page. */
  readonly hubComputerOnly: boolean;

  constructor(hubComputerOnly = false) {
    super(
      hubComputerOnly
        ? "CI Memory's port is open on this Hub machine only and this browser is on another computer"
        : 'CI Memory is only reachable on this Hub machine and its local network. This browser reached the Hub another way',
    );
    this.hubComputerOnly = hubComputerOnly;
  }
}

@Injectable()
export class MemoryConnectService implements OnApplicationBootstrap, OnModuleDestroy {
  private rotationTimer: ReturnType<typeof setInterval> | null = null;
  private initialRotationTimer: ReturnType<typeof setTimeout> | null = null;
  /** Guards against a slow sweep (each rotation restarts an app) overlapping itself. */
  private rotating = false;
  /**
   * Per app, so two people finishing Connect at once cannot both find nobody else connected and
   * both mint a key. A Disconnect cannot revoke a key minted after its ownership check. A
   * rotation cannot store its key over a connection that changed meanwhile. Its own instance:
   * the lifecycle mutex is keyed by app URN too and the restarts run under it.
   *
   * Always taken inside the app's hold ({@link AppLifecycleService.withAppHeld}) and let go before
   * the restart, so nothing waits for the app while holding it. Taking the two the other way round
   * let a Connect callback and a Disconnect each hold what the other waited for.
   */
  private readonly connectionMutex = new AsyncMutex();

  constructor(
    private readonly resolver: MemoryProviderResolver,
    private readonly exchange: MemoryExchangeClient,
    private readonly connections: MemoryConnectionService,
    private readonly pending: PendingConnectStore,
    private readonly deviceRegistration: DeviceRegistrationRepository,
    private readonly config: ConfigurationService,
    private readonly logger: LoggerService,
    private readonly apps: AppsRepository,
    private readonly tunnelHealth: TunnelHealthService,
    private readonly moduleRef: ModuleRef,
    private readonly users: UserRepository,
  ) {}

  /** The delayed initial sweep covers Hubs that restart before the first rotation interval. */
  onApplicationBootstrap(): void {
    this.initialRotationTimer = setTimeout(() => {
      void this.rotateDueKeys();
    }, ROTATE_INITIAL_DELAY_MS);

    this.rotationTimer = setInterval(() => {
      void this.rotateDueKeys();
    }, ROTATE_SWEEP_INTERVAL_MS);
  }

  onModuleDestroy(): void {
    if (this.initialRotationTimer) {
      clearTimeout(this.initialRotationTimer);
      this.initialRotationTimer = null;
    }

    if (this.rotationTimer) {
      clearInterval(this.rotationTimer);
      this.rotationTimer = null;
    }
  }

  /**
   * Rotation retires the old key, so each due app must restart after storing its replacement.
   * Failures remain isolated so one app cannot stop the sweep.
   */
  async rotateDueKeys(): Promise<void> {
    if (this.rotating) {
      return;
    }

    this.rotating = true;

    try {
      const connected = await this.connections.listConnected();

      if (connected.length === 0) {
        return;
      }

      const provider = await this.resolver.findProvider();

      if (!provider) {
        this.logger.warn('[MemoryConnect] rotation sweep skipped: CI Memory not resolvable');

        return;
      }

      const cutoff = Date.now() - ROTATE_KEY_AFTER_MS;

      for (const row of connected) {
        // updatedAt is when the current key was last stored; skip still-fresh keys.
        if (parseDbTimestampMs(row.updatedAt) > cutoff) {
          continue;
        }

        const appUrn = row.appUrn as AppUrn;

        try {
          // Rotating a down app would retire its working key without applying the replacement.
          // Leaving `updatedAt` untouched lets the next sweep retry as soon as the app returns.
          if (await this.isAppDown(appUrn)) {
            this.logger.debug(`[MemoryConnect] skipping key rotation for ${appUrn}: app is not running`);

            continue;
          }

          // Held before the old key is retired. Rotating and then waiting for an app busy with another
          // operation left it on the retired key for as long as that lasted. A busy app keeps its key,
          // and its untouched `updatedAt` lets the next sweep try again.
          const held = await this.lifecycle().withAppHeldUnlessBusy(appUrn, async (app) => {
            // CI Memory rotates by app. Only the connection the app runs with may rotate, checked again
            // under the lock: a Connect or Disconnect that finished after the list was read would
            // otherwise see its key replaced and handed to the person it replaced.
            const rotated = await this.withConnectionLock(appUrn, async () => {
              const active = await this.connections.getActiveConnection(appUrn);

              if (!active || active.id !== row.id || active.encryptedKey !== row.encryptedKey) {
                return false;
              }

              const fresh = await this.exchange.rotate(provider, appUrn);
              await this.connections.storeConnected(appUrn, provider.consumerUrl, fresh.key, fresh.expiresAt, row.hubUserId);

              return true;
            });

            // A running container uses the retired key until its environment is regenerated.
            return rotated ? this.applyConnection(appUrn, 'await', app) : ('changed' as const);
          });

          if ('busy' in held) {
            this.logger.info(`[MemoryConnect] key rotation for ${appUrn} left to the next sweep: a ${held.busy} is under way`);

            continue;
          }

          const applied = held.result;

          if (applied === 'changed') {
            this.logger.debug(`[MemoryConnect] skipping key rotation for ${appUrn}: its connection changed since the sweep began`);

            continue;
          }

          // Retry once, then log loudly because the fresh `updatedAt` delays another rotation attempt.
          // The retry claims the app afresh: the hold ended when the first restart settled.
          let outcome = applied;

          if (outcome === 'failed') {
            const retry = await this.applyConnection(appUrn, 'await');

            // A failed restart marks the app stopped, so a deferred retry still represents a rotation failure.
            outcome = retry === 'deferred' ? 'failed' : retry;
          }

          if (outcome === 'restarted') {
            this.logger.info(`[MemoryConnect] rotated memory key for ${appUrn}`);
          } else if (outcome === 'deferred') {
            // The app went down after the liveness check, but its next start will use the rewritten environment.
            this.logger.info(`[MemoryConnect] rotated memory key for ${appUrn} (app went down; applies on next start)`);
          } else {
            this.logger.error(
              `[MemoryConnect] rotated ${appUrn} but could not restart it to apply the new key; it is DOWN or running on the retired key until it is started again`,
            );
          }
        } catch (err) {
          this.logger.warn(`[MemoryConnect] key rotation failed for ${appUrn}: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    } catch (err) {
      this.logger.error('[MemoryConnect] rotation sweep failed', err);
    } finally {
      this.rotating = false;
    }
  }

  async startConnect(appUrn: AppUrn, next: string | undefined, userId: string, request?: RequestOriginContext): Promise<string> {
    const origin = this.withBrowserHost(request);
    // Only the browser leg needs the public consent URL, so only this path pays for an availability probe.
    const provider = await this.resolver.findProvider({ withPublicUrl: true });

    if (!provider) {
      throw new BadRequestException('CI Memory is not installed');
    }

    if (!provider.publicUrl) {
      throw new BadRequestException('CI Memory is not reachable yet; try again once it is running');
    }

    // A local-only ci-memory on a listen-all Hub is addressed as 127.0.0.1, which is this browser's own
    // machine unless the browser is on the Hub. Never send it there from anywhere else.
    const consentOrigin = this.consentOriginFor(provider.publicUrl, provider.hostPortOnLoopback === true, origin?.host);

    if (!consentOrigin) {
      this.logger.warn(
        `[MemoryConnect] ${appUrn}: CI Memory answers only on this machine's loopback, which a browser on ${this.hostnameOf(origin?.host) ?? 'an unknown host'} cannot open`,
      );

      throw new MemoryConsentUnreachableException(provider.hostPortOnLoopback === true);
    }

    // Keep the callback, interstitial, and session cookie on one origin to avoid a second login.
    const hubOrigin = await this.resolveFlowOrigin(origin, provider.ownComputerOrigins);

    if (!hubOrigin) {
      throw new BadRequestException('This Hub has no origin to return to');
    }

    // Restrict `next` to trusted origins so consent cannot become a phishing handoff.
    const safeNext = await this.resolveSafeNext(next, appUrn, hubOrigin, origin);

    const state = this.pending.create(appUrn, safeNext, userId);
    const callbackUrl = `${hubOrigin}/api/memory-connect/callback`;
    const consentUrl = new URL('/api/connect', consentOrigin);

    consentUrl.searchParams.set('app', appUrn);
    consentUrl.searchParams.set('state', state);
    consentUrl.searchParams.set('return', callbackUrl);

    // A display name keeps the consent prompt from exposing an internal URN.
    const appName = await this.resolver.getAppName(appUrn);
    if (appName) {
      consentUrl.searchParams.set('app_name', appName);
    }

    this.logger.info(`[MemoryConnect] starting connect for ${appUrn}`);

    return consentUrl.toString();
  }

  /**
   * The callback schedules rather than awaits the restart so browser navigation cannot time out.
   * Same-code replays reuse the recorded redirect, while foreign users receive an indistinguishable failure to prevent login CSRF and code injection.
   * Once the owner resolves the state, a downstream failure lands on the app's page in the Hub, which says so and offers Connect Memory again.
   *
   * `mayConnect` asks again for the grant `/start` checked. The callback is what restarts the app and
   * ends another person's connection, and a grant can be taken away in the minutes consent takes.
   */
  async handleCallback(
    code: string,
    state: string,
    currentUserId: string,
    mayConnect?: (appUrn: AppUrn) => Promise<boolean>,
  ): Promise<{ next: string; error?: boolean }> {
    const attempt = this.pending.consume(state, currentUserId, this.hashCode(code));

    if (attempt.outcome === 'unknown') {
      throw new BadRequestException('Invalid or expired connect state');
    }

    if (attempt.outcome === 'foreign') {
      this.logger.error(`[MemoryConnect] callback user mismatch: state not owned by user ${currentUserId}`);

      // Match the unknown-state landing so a non-initiator cannot probe state ownership or the app.
      return { next: '/?memoryConnect=error', error: true };
    }

    if (attempt.outcome === 'replayed') {
      this.logger.info(`[MemoryConnect] callback replayed for ${attempt.appUrn}; skipping exchange`);

      // Reuse the recorded redirect rather than assuming the replayed attempt succeeded.
      return { next: attempt.redirect };
    }

    // Refused before the exchange, so CI Memory never mints a key and nobody's connection is touched.
    if (mayConnect && !(await this.recordFailureIfThrows(state, attempt.appUrn, () => mayConnect(attempt.appUrn)))) {
      this.logger.warn(`[MemoryConnect] connect refused at the callback for ${attempt.appUrn}: the restart grant is gone`);
      this.pending.recordOutcome(state, CONNECT_DENIED_REDIRECT);

      return { next: CONNECT_DENIED_REDIRECT, error: true };
    }

    // Held before anything is revoked or exchanged, and before the connection lock. A busy app sends
    // the person back with `busy` at once: nothing is revoked and the request never waits for the
    // app. The single-use code is spent, so connecting again goes through consent again.
    const held = await this.recordFailureIfThrows(state, attempt.appUrn, () =>
      this.lifecycle().withAppHeldUnlessBusy(attempt.appUrn, (app) => this.connectHeld(app, attempt.appUrn, attempt.next, code, currentUserId)),
    );

    if ('busy' in held) {
      this.logger.info(`[MemoryConnect] connect refused at the callback for ${attempt.appUrn}: a ${held.busy} is under way`);
      const busy = connectBusyRedirect(attempt.appUrn);
      this.pending.recordOutcome(state, busy);

      return { next: busy, error: true };
    }

    // Recording every outcome makes a replay preserve success, failure, and deferral.
    this.pending.recordOutcome(state, held.result.next);

    return held.result;
  }

  /**
   * Runs a step of a consumed callback. The code is spent, so a step that throws records the failure
   * landing first. Without it a refresh replays the state's default redirect, the app's own address,
   * which says nothing about the failure.
   */
  private async recordFailureIfThrows<T>(state: string, appUrn: AppUrn, step: () => Promise<T>): Promise<T> {
    try {
      return await step();
    } catch (err) {
      this.pending.recordOutcome(state, connectFailedRedirect(appUrn));

      throw err;
    }
  }

  /** A connect with the app held: its locked part, then the restart that applies it, under the hold and after the lock. */
  private async connectHeld(app: HeldApp, appUrn: AppUrn, next: string, code: string, hubUserId: string): Promise<{ next: string; error?: boolean }> {
    const outcome = await this.withConnectionLock(appUrn, () => this.completeConnect(appUrn, next, code, hubUserId));
    const landing = outcome.error ? { next: outcome.next, error: true } : { next: outcome.next };

    if (!outcome.restart) {
      return landing;
    }

    const applied = await this.applyConnection(appUrn, 'schedule', app);

    // Without a scheduled restart, the interstitial has nothing to watch.
    return outcome.restart === 'finish' && applied === 'restarting' ? { next: this.buildFinishingPath(appUrn, outcome.next) } : landing;
  }

  private async completeConnect(appUrn: AppUrn, next: string, code: string, hubUserId: string): Promise<ConnectOutcome> {
    const provider = await this.resolver.findProvider();

    if (!provider) {
      this.logger.error(`[MemoryConnect] callback with no resolvable provider for ${appUrn}`);

      return { next: connectFailedRedirect(appUrn), error: true };
    }

    const released = await this.releaseOtherConnections(appUrn, provider, hubUserId);

    if (released === 'failed') {
      return { next: connectFailedRedirect(appUrn), error: true };
    }

    let exchanged: { appUrn: string; key: string; expiresAt: string };

    try {
      exchanged = await this.exchange.exchange(provider, code);
    } catch (err) {
      this.logger.error(`[MemoryConnect] exchange failed for ${appUrn}`, err);

      return this.failConnect(appUrn, hubUserId, released);
    }

    // Defense in depth: the code must be for the same app the flow started for.
    if (exchanged.appUrn !== appUrn) {
      this.logger.error(`[MemoryConnect] app mismatch on exchange: expected ${appUrn}, got ${exchanged.appUrn}`);

      // Revoke a mismatched exchange so its unmanaged key does not remain valid.
      await this.exchange.revoke(provider, exchanged.appUrn);

      return this.failConnect(appUrn, hubUserId, released);
    }

    try {
      // The container shares the Hub's internal network, so it stores the internal provider URL.
      await this.connections.storeConnected(appUrn, provider.consumerUrl, exchanged.key, exchanged.expiresAt, hubUserId);
    } catch (err) {
      // Nothing holds the new key, so revoke it rather than leave a valid key nobody can rotate or
      // revoke from here. The exchange also replaced this person's own earlier key, if they had one.
      this.logger.error(`[MemoryConnect] could not store the new key for ${appUrn}; revoking it`, err);
      if (!(await this.exchange.revoke(provider, appUrn))) {
        this.logger.error(`[MemoryConnect] ${appUrn}: the unstored key could not be revoked either; it stays valid on CI Memory until it expires`);
      }

      return this.failConnect(appUrn, hubUserId, released, true);
    }

    return { next, restart: 'finish' };
  }

  /**
   * Ends a connect that failed. When another person's connection was already revoked for it, that
   * connection is gone and cannot be brought back (CI Memory revokes by app), so the person lands on
   * the dashboard with a message that says so instead of back on the app as if nothing happened.
   * Otherwise the person lands on the app's page in the Hub, which says the connect failed. The
   * app is restarted after the lock so it stops presenting a key CI Memory no longer accepts.
   */
  private async failConnect(appUrn: AppUrn, hubUserId: string, released: 'none' | 'released', keyDropped = false): Promise<ConnectOutcome> {
    const restart = released === 'released' || keyDropped ? 'apply' : undefined;

    if (restart) {
      // Those revokes were by app, so they also took this person's own earlier key. Left connected,
      // that row would be the newest connected one and the restart would hand its dead key back.
      try {
        const own = (await this.connections.listConnected(appUrn)).filter((row) => isSameHubUser(row.hubUserId, hubUserId));
        await this.clearRevokedConnections(appUrn, own);
      } catch (err) {
        this.logger.error(`[MemoryConnect] ${appUrn}: could not clear the revoked connection of Hub user ${hubUserId}`, err);
      }
    }

    if (released === 'released') {
      this.logger.warn(`[MemoryConnect] ${appUrn}: connect failed after the previous connection was revoked; the app has no Memory connection now`);

      return { next: PREVIOUS_CONNECTION_REMOVED_REDIRECT, error: true, restart };
    }

    return { next: connectFailedRedirect(appUrn), error: true, restart };
  }

  /**
   * Connecting replaces the connection the app runs with now. CI Memory revokes by app, not by
   * person, so another person's key has to go before this person's is minted. Revoking afterwards
   * would take the new key too. Keeping both leaves CI Memory two owners for one app, which its
   * key rotation refuses. Their rows are cleared so their view stops claiming a connection.
   */
  private async releaseOtherConnections(appUrn: AppUrn, provider: MemoryConnectTarget, hubUserId: string): Promise<'none' | 'released' | 'failed'> {
    const others = (await this.connections.listConnected(appUrn)).filter((row) => !isSameHubUser(row.hubUserId, hubUserId));

    if (others.length === 0) {
      return 'none';
    }

    if (!(await this.exchange.revoke(provider, appUrn))) {
      this.logger.error(`[MemoryConnect] could not revoke the current key for ${appUrn}; the existing connection stays`);

      return 'failed';
    }

    // The key is gone on CI Memory now, so a row that fails to clear must not abort the connect.
    await this.clearRevokedConnections(appUrn, others);

    this.logger.info(
      `[MemoryConnect] ${appUrn}: Hub user ${hubUserId} replaces the connection of Hub user ${others.map((row) => row.hubUserId).join(', ')}`,
    );

    return 'released';
  }

  /**
   * Clears connected rows whose key CI Memory already revoked. A row that fails to clear is logged,
   * not thrown: the rotation sweep skips it and its owner's next status read finds the dead key.
   */
  private async clearRevokedConnections(appUrn: AppUrn, rows: readonly MemoryConnectionRow[]): Promise<void> {
    for (const row of rows) {
      try {
        await this.connections.clear(appUrn, row.hubUserId);
      } catch (err) {
        this.logger.error(`[MemoryConnect] ${appUrn}: could not clear the revoked connection of Hub user ${row.hubUserId}`, err);
      }
    }
  }

  /** Runs `work` while holding this app's connection lock (see {@link connectionMutex}). */
  private async withConnectionLock<T>(appUrn: AppUrn, work: () => Promise<T>): Promise<T> {
    const release = await this.connectionMutex.acquire(appUrn);

    try {
      return await work();
    } finally {
      release();
    }
  }

  /** Tombstones make deny redirects refresh-safe, while foreign users learn neither the state nor app URL. */
  abandonConnect(state: string | undefined, currentUserId: string, error?: string): string {
    const attempt = this.pending.consume(state, currentUserId);

    if (attempt.outcome === 'unknown' || attempt.outcome === 'foreign') {
      // Preserve the provider error so the dashboard can distinguish denial from authentication failure.
      return error ? `/?memoryConnect=${encodeURIComponent(error)}` : '/';
    }

    if (error) {
      this.logger.warn(`[MemoryConnect] connect abandoned for ${attempt.appUrn}: provider reported '${error}'`);
    } else {
      this.logger.info(`[MemoryConnect] connect declined by the user for ${attempt.appUrn}`);
    }

    return attempt.redirect;
  }

  /** Hashing distinguishes a replay from a fresh grant without retaining the raw one-time code. */
  private hashCode(code: string): string {
    return createHash('sha256').update(code).digest('hex');
  }

  /**
   * Null launchers keep the wrapper from blocking an app on a connect flow that would fail.
   * The provider check stays DB-only because this method runs on the status-poll path.
   */
  async getStatus(appUrn: AppUrn, origin?: RequestOriginContext, hubUserId?: string | null): Promise<MemoryConnectStatus> {
    // Read-only for other people's connections: whoever looks last must not take the app's key
    // away from the person who connected it (Companion-Hub#2080). Only a finished connect replaces it.
    const [ownState, active, providerInfo] = await Promise.all([
      this.connections.getState(appUrn, hubUserId),
      hubUserId ? this.connections.getActiveConnection(appUrn) : Promise.resolve(undefined),
      this.resolver.getProviderRuntimeInfo().catch(() => PROVIDER_INFO_UNKNOWN),
    ]);

    // A gate that knows someone else connected the app can say so rather than ask again.
    const nobodysConnection = ownState !== 'connected' && ownState !== 'manual' && !!active && isInstallGlobal(active);
    const state = nobodysConnection ? 'connected' : ownState;
    const connectedByOther = state !== 'connected' && !!hubUserId && !!active && isAnotherPersons(active, hubUserId);

    const launchers = await this.resolveLaunchers({
      appUrn,
      providerStatus: providerInfo.status,
      providerLocalOnly: providerInfo.localOnly,
      providerOnHostPort: providerInfo.onHostPort,
      providerPortOnLoopback: providerInfo.hostPortOnLoopback,
      providerAddressRefusal: providerInfo.publicAddressRefusal,
      ownComputerOrigins: providerInfo.ownComputerOrigins,
      origin,
    });

    // This blocking gate fails open for app access while retaining a reason for diagnostics.
    return { state, connectedByOther, ...launchers };
  }

  async getUiStatus(appUrn: AppUrn, origin?: RequestOriginContext, hubUserId?: string | null): Promise<MemoryConnectUiStatus> {
    // Most apps are not memory consumers, so avoid provider and connection lookups for them.
    if (!(await this.resolver.isConsumerApp(appUrn))) {
      return {
        applicable: false,
        memoryInstalled: false,
        memoryReady: false,
        providerStatus: 'absent',
        state: 'unconfigured',
        connectUrl: null,
        connectUrlLocal: null,
        connectable: false,
        reason: null,
        keyExpiresAt: null,
        connectedByOther: false,
        connectedByUsername: null,
      };
    }

    // Read-only for other people's connections, as in getStatus. A provider row that is still
    // installing must not read as ready.
    const [providerInfo, row, active] = await Promise.all([
      this.resolver.getProviderRuntimeInfo().catch(() => PROVIDER_INFO_UNKNOWN),
      this.connections.getRow(appUrn, hubUserId),
      this.connections.getActiveConnection(appUrn),
    ]);

    const providerStatus = providerInfo.status;

    const memoryInstalled = providerStatus !== 'absent';
    const memoryReady = providerStatus === 'ready';

    // The caller's own row decides, except that a connection with no person on it is the app's for everyone.
    const shown = row?.state !== 'connected' && active && isInstallGlobal(active) ? active : row;

    let effectiveState = shown?.state ?? 'unconfigured';
    // Safari rejects Postgres's space-separated timestamp, so never expose the raw value.
    let keyExpiresAt = this.toIsoInstant(shown?.keyExpiresAt);

    // Validate keys only while CI Memory is ready; otherwise every poll would pay a network timeout.
    // A rejected key is cleared so the app prompts again instead of silently using dead credentials.
    if (effectiveState === 'connected' && memoryReady) {
      const provider = await this.resolver.findProvider();
      // Decrypt from the row already loaded above — avoids a second findByAppUrn.
      const creds = this.connections.credsFromRow(shown);
      if (shown && provider && creds && !(await this.exchange.isKeyValid(provider.internalUrl, creds.token))) {
        // Held before the lock, so a status poll never waits behind another operation: on a busy app a
        // later poll clears the key.
        const held = await this.lifecycle().withAppHeldUnlessBusy(appUrn, async (app) => {
          const cleared = await this.clearRejectedKey(appUrn, shown);
          // Restarting removes the injected dead credential immediately instead of waiting for an unrelated restart.
          if (cleared === 'cleared-active') {
            await this.applyConnection(appUrn, 'await', app);
          }

          return cleared;
        });

        if (!('busy' in held) && held.result !== 'changed') {
          effectiveState = 'unconfigured';
          keyExpiresAt = null;
          this.logger.info(`[MemoryConnect] cleared stale key for ${appUrn} (ci-memory rejected it)`);
        }
      }
    }

    // This non-blocking surface keeps Connect visible and uses `reason` to explain why it is disabled.
    const launchers = await this.resolveLaunchers({
      appUrn,
      providerStatus,
      providerLocalOnly: providerInfo.localOnly,
      providerOnHostPort: providerInfo.onHostPort,
      providerPortOnLoopback: providerInfo.hostPortOnLoopback,
      providerAddressRefusal: providerInfo.publicAddressRefusal,
      ownComputerOrigins: providerInfo.ownComputerOrigins,
      onHubPage: true,
      origin,
    });

    const connectedByOther = effectiveState !== 'connected' && !!hubUserId && !!active && isAnotherPersons(active, hubUserId);

    return {
      applicable: true,
      memoryInstalled,
      memoryReady,
      providerStatus,
      state: effectiveState,
      ...launchers,
      keyExpiresAt,
      connectedByOther,
      connectedByUsername: connectedByOther ? ((await this.users.getUserDtoById(active.hubUserId))?.username ?? null) : null,
    };
  }

  /**
   * Clears a row whose key CI Memory rejected, under the app's lock and only if it still holds that
   * key: a Connect that finished after the check stored a fresh one, which must not be wiped. Says
   * whether the cleared row was the one the app runs with, so the caller knows to restart it. The
   * restart itself runs after the lock, as in Disconnect, so nothing waits for the app under it.
   */
  private async clearRejectedKey(appUrn: AppUrn, rejected: MemoryConnectionRow): Promise<'cleared-active' | 'cleared' | 'changed'> {
    return this.withConnectionLock(appUrn, async () => {
      const current = await this.connections.getRow(appUrn, rejected.hubUserId);

      if (current?.state !== 'connected' || current.encryptedKey !== rejected.encryptedKey) {
        return 'changed';
      }

      const active = await this.connections.getActiveConnection(appUrn);
      await this.connections.clear(appUrn, rejected.hubUserId);

      return active?.id === current.id ? 'cleared-active' : 'cleared';
    });
  }

  /** Record that the user chose not to connect (do not re-prompt). */
  async skip(appUrn: AppUrn, hubUserId?: string | null): Promise<void> {
    // A skip with no Hub person on it lands on the install-global row. If that row is the app's
    // connection, "Not now" would unplug it for everyone on the next restart.
    if ((await this.connections.getRow(appUrn, normalizeHubUserId(hubUserId)))?.state === 'connected') {
      return;
    }

    await this.connections.markSkipped(appUrn, hubUserId);
  }

  /**
   * Keep the local connection when revocation fails so the UI cannot claim a still-valid key is disconnected.
   * If the provider no longer exists, clearing locally is sufficient.
   *
   * In this order: whose connection it is, read without taking anything; the app's hold, refused with
   * the usual 409 while another operation holds the app; the connection lock, for the revoke and the
   * clear; then the restart, under the hold and after the lock. The key is never revoked while the app
   * can't be restarted onto the change, and nothing waits for the app under the lock.
   */
  async disconnect(appUrn: AppUrn, hubUserId?: string | null): Promise<void> {
    this.assertMayDisconnect(await this.connections.getActiveConnection(appUrn), hubUserId);

    await this.lifecycle().withAppHeld(appUrn, async (app) => {
      await this.withConnectionLock(appUrn, async () => {
        // Asked again under the lock: a Connect may have finished since the read above.
        this.assertMayDisconnect(await this.connections.getActiveConnection(appUrn), hubUserId);

        const provider = await this.resolver.findProvider();

        if (provider) {
          const revoked = await this.exchange.revoke(provider, appUrn);
          if (!revoked) {
            throw new TranslatableError('MEMORY_CONNECT_DISCONNECT_NOT_CONFIRMED', {}, HttpStatus.SERVICE_UNAVAILABLE);
          }
        }

        await this.connections.clear(appUrn, hubUserId);

        // The revoke took every key of the app. Another person's connected row left over from a
        // replace whose clear failed is dead too. The restart below would give its key to the app.
        const leftover = (await this.connections.listConnected(appUrn)).filter((row) => !isSameHubUser(row.hubUserId, hubUserId));
        await this.clearRevokedConnections(appUrn, leftover);
      });

      await this.applyConnection(appUrn, 'await', app);
    });
  }

  /**
   * CI Memory revokes by app, so a disconnect would take the key of whoever connected it. A connection
   * with no person on it is nobody's, so anyone who can open the app page may disconnect it. A request
   * with no Hub person on it owns nobody's connection, so it is refused too.
   */
  private assertMayDisconnect(active: ActiveConnection, hubUserId?: string | null): void {
    if (active && isAnotherPersons(active, hubUserId)) {
      throw new TranslatableError('MEMORY_CONNECT_DISCONNECT_REFUSED', {}, HttpStatus.FORBIDDEN);
    }
  }

  /**
   * The provider and stale app rows do not count as installed consumers.
   * Only malformed URNs are skipped; DB and resolver errors propagate so destructive guards fail closed.
   */
  async listConnectedConsumers(): Promise<Array<{ appUrn: string; name: string }>> {
    const rows = await this.connections.listConnected();
    const consumers: Array<{ appUrn: string; name: string }> = [];

    for (const row of rows) {
      const urn = row.appUrn as AppUrn;

      // Parse separately so later DB and resolver failures can still fail the guard closed.
      let fallbackName: string;
      try {
        fallbackName = extractAppUrn(urn).appName;
      } catch (err) {
        this.logger.warn(`[MemoryConnect] skipping unparseable connection row ${row.appUrn}: ${err instanceof Error ? err.message : String(err)}`);
        continue;
      }

      if (isMemoryProviderApp({ urn })) {
        continue;
      }

      if (!(await this.apps.getAppByUrn(urn))) {
        continue;
      }

      const name = (await this.resolver.getAppName(urn)) ?? fallbackName;
      consumers.push({ appUrn: row.appUrn, name });
    }

    return consumers;
  }

  /** Revocation is best-effort during uninstall because a failure must not block app removal. */
  async handleUninstall(appUrn: AppUrn): Promise<void> {
    const provider = await this.resolver.findProvider();

    if (provider) {
      const revoked = await this.exchange.revoke(provider, appUrn);
      if (!revoked) {
        this.logger.error(`[MemoryConnect] uninstall of ${appUrn}: key revocation failed; it stays valid on CI-Server until its TTL expires`);
      }
    }

    await this.connections.remove(appUrn);

    // Removing the provider bypasses lazy key validation, so clear consumers now instead of leaving dead credentials.
    if (isMemoryProviderApp({ urn: appUrn })) {
      await this.clearConsumersAfterProviderUninstall(appUrn);
    }
  }

  /** Consumer cleanup is best-effort because no provider remains to revoke against. */
  private async clearConsumersAfterProviderUninstall(providerUrn: AppUrn): Promise<void> {
    const connected = await this.connections.listConnected();
    const consumers = connected.filter((row) => row.appUrn !== providerUrn);

    // Parallel dispatch bounds cleanup to the slowest restart, and allSettled prevents one failure from stranding the rest (#906).
    await Promise.allSettled(
      consumers.map(async (row) => {
        const consumerUrn = row.appUrn as AppUrn;

        try {
          await this.connections.clear(consumerUrn, row.hubUserId);
          await this.applyConnection(consumerUrn, 'await');
          this.logger.info(`[MemoryConnect] cleared ${consumerUrn}: CI Memory was uninstalled`);
        } catch (err) {
          this.logger.error(`[MemoryConnect] failed to clear ${consumerUrn} after CI Memory uninstall`, err);
        }
      }),
    );
  }

  /** Must match the `CI_HUB_ORIGINS` value that AppHelpers injects because CI Memory allowlists return URLs. */
  private async hubOrigin(): Promise<string | null> {
    const org = await this.deviceRegistration.getFirstDeviceRegistration();
    const domain = this.config.getConfig().domain;

    return buildHubPublicOrigin({ hubSubdomain: org?.hubSubdomain, domain });
  }

  /**
   * The LAN fallback must also appear in `CI_HUB_ORIGINS` so CI Memory accepts its callback. A loopback one
   * is no address of the Hub (`isUntrustedLoopbackOrigin`), so a flow is never returned to it.
   */
  private hubLocalOrigin(): string | null {
    const { userSettings } = this.config.getConfig();

    return buildHubLocalOrigin({ internalIp: userSettings.internalIp, port: userSettings.port });
  }

  /**
   * The tailnet origin must appear in `CI_HUB_ORIGINS` so CI Memory accepts its callback.
   * Lazy resolution avoids an AppsModule cycle, and cached status avoids an exec on every poll.
   */
  private async hubTailnetOrigin(): Promise<string | null> {
    try {
      const { TailscaleService } = await import('../tailscale/tailscale.service');
      const tailscale = this.moduleRef.get(TailscaleService, { strict: false });

      if (!tailscale) {
        return null;
      }

      const status = await tailscale.getStatusCached();

      return buildHubTailnetOrigin({ connected: status.connected, httpsAvailable: status.httpsAvailable, nodeFqdn: status.nodeFqdn });
    } catch (err) {
      // VPN failure withholds only the tailnet launcher, but remains traceable for diagnostics.
      this.logger.debug(`[MemoryConnect] tailnet origin unavailable: ${err instanceof Error ? err.message : String(err)}`);

      return null;
    }
  }

  /**
   * Only ready providers get launchers, and confirmed remote callers cannot use a local-only provider.
   * Tailnet callers stay on their own origin (CI-Engineering#78); otherwise public is preferred and LAN is limited to confirmed local callers.
   * Provider locality comes from the DB so status polling stays cheap.
   */
  private async resolveLaunchers(input: {
    appUrn: AppUrn;
    providerStatus: MemoryProviderRuntimeStatus;
    origin?: RequestOriginContext;
    providerLocalOnly?: boolean;
    providerOnHostPort?: boolean;
    providerPortOnLoopback?: boolean;
    providerAddressRefusal?: PublicDnsFailureReason;
    ownComputerOrigins?: readonly string[];
    onHubPage?: boolean;
  }): Promise<ConnectLaunchers> {
    const blocked = (reason: ConnectBlockedReason): ConnectLaunchers => ({
      connectUrl: null,
      connectUrlLocal: null,
      connectable: false,
      reason,
    });

    if (input.providerStatus !== 'ready') {
      return blocked(
        input.providerStatus === 'absent' ? 'memory_absent' : input.providerStatus === 'starting' ? 'memory_starting' : 'memory_offline',
      );
    }

    // ci-memory's consent page is on its public address, so with none the flow ends on a browser error. A zone
    // refusal is left to the probe in startConnect: Cloudflare refusing the Portal's token on a zone leaves records
    // already published in place and this poll can't tell those from a name that never existed.
    if (input.providerAddressRefusal && input.providerAddressRefusal !== 'zone_unreachable') {
      return blocked('memory_address_refused');
    }

    // Block only confirmed remote callers; an ambiguous rewritten host may belong to a valid LAN visitor.
    const locality = this.callerLocality(input.origin?.host);
    const callerIsLocal = locality === 'local';

    if (input.providerLocalOnly && locality === 'remote') {
      this.logger.warn(
        `[MemoryConnect] ${input.appUrn}: CI Memory is exposed on the local network only; an off-network caller cannot reach its consent page`,
      );

      return blocked('provider_local_only');
    }

    // ci-memory's port answers on 127.0.0.1 unless the operator opened it on the network, so its consent page
    // opens in a browser on the Hub's own computer and nowhere else. Sent anywhere else, the browser ends on
    // a dead address: its own machine, or the Hub's LAN or tailnet name on a port nothing listens on.
    if (input.providerOnHostPort && input.providerPortOnLoopback && !namesOwnComputer(this.hostnameOf(input.origin?.host))) {
      this.logger.warn(
        `[MemoryConnect] ${input.appUrn}: CI Memory's port is open on this machine only; a caller on ${this.hostnameOf(input.origin?.host) ?? 'an unknown host'} cannot open its consent page`,
      );

      // A tailnet name never names the Hub's own computer, even in a browser on it, so "connect from the Hub's
      // computer" would send that browser where it already is.
      return blocked(locality === 'tailnet' ? 'memory_hub_computer_only_tailnet' : 'memory_hub_computer_only');
    }

    // On a listen-all Hub a local-only ci-memory is addressed as 127.0.0.1. `start` can stand the caller's
    // own host in for it when that host names the Hub machine (see consentOriginFor), now that the port is
    // open on the network. A remote caller was refused above; one with no usable host (the wrappers' state
    // poll) would be sent to its own machine.
    if (input.providerOnHostPort && this.hubAddressIsLoopback() && !this.callerReachesHubMachine(input.origin?.host)) {
      this.logger.warn(
        `[MemoryConnect] ${input.appUrn}: CI Memory answers only on this machine's loopback; a caller on ${this.hostnameOf(input.origin?.host) ?? 'an unknown host'} cannot open its consent page`,
      );

      return blocked('memory_loopback_only');
    }

    // A browser that opened the Hub on this computer opens ci-memory's port as well, so the whole flow runs
    // here, public address or not. It has to start here too: the Hub can't tell that a browser on its public
    // address is on this computer, and `start` refuses it (Companion-Hub#2715).
    if (input.providerOnHostPort) {
      const onThisComputer = this.ownComputerLaunchers(input);

      if (onThisComputer) {
        return onThisComputer;
      }
    }

    // Resolve VPN status only for tailnet callers so other polls avoid the extra read.
    if (locality === 'tailnet') {
      const tailnetOrigin = await this.hubTailnetOrigin();

      if (tailnetOrigin) {
        return {
          connectUrl: this.launcherFor(tailnetOrigin, input.appUrn),
          connectUrlLocal: null,
          connectable: true,
          reason: null,
        };
      }

      this.logger.warn(
        `[MemoryConnect] ${input.appUrn}: caller arrived on a tailnet host but the Private VPN reports no usable origin; falling back to the public route`,
      );
    }

    const publicOrigin = await this.hubOrigin();
    const localOrigin = this.hubLocalOrigin();
    const health = this.tunnelHealth.getHealth();

    // Treat unknown tunnel health as usable so a cold Hub does not suppress its public route.
    const publicUsable = Boolean(publicOrigin) && health !== 'down';

    if (publicUsable && publicOrigin) {
      return {
        connectUrl: this.launcherFor(publicOrigin, input.appUrn),
        // Keep LAN available to local clients that need to pin their origin.
        connectUrlLocal:
          callerIsLocal && localOrigin && this.localOriginReachableBy(localOrigin, input.origin?.host)
            ? this.launcherFor(localOrigin, input.appUrn)
            : null,
        connectable: true,
        reason: null,
      };
    }

    // ci-memory on Private VPN isn't behind the tunnel either, so this computer connects without it as well. It
    // does so on the Hub's address here: on the LAN one below, the browser would have to sign in again.
    const onThisComputer = this.ownComputerLaunchers(input);

    if (onThisComputer?.connectable) {
      return onThisComputer;
    }

    // Never offer the LAN fallback to a caller that cannot route to it. A loopback LAN origin is no fallback
    // either: `start` never returns there (CI Memory doesn't trust it), so the flow would end on the public
    // origin this branch just found unusable, or on "no origin to return to" (CI-Hub#2655).
    if (callerIsLocal && localOrigin && !isUntrustedLoopbackOrigin(localOrigin) && this.localOriginReachableBy(localOrigin, input.origin?.host)) {
      this.logger.info(
        `[MemoryConnect] ${input.appUrn}: public origin unusable (tunnel ${health}); offering the LAN launcher ${localOrigin} to a local caller`,
      );

      return { connectUrl: null, connectUrlLocal: this.launcherFor(localOrigin, input.appUrn), connectable: true, reason: null };
    }

    return onThisComputer ?? blocked(publicOrigin ? 'hub_unreachable' : 'hub_not_provisioned');
  }

  /**
   * What a browser on the Hub's own computer gets when the whole flow can run on the Hub's address there.
   * Null for any other caller, and for a ci-memory on Public web, whose sign-in needs its public address.
   */
  private ownComputerLaunchers(input: {
    appUrn: AppUrn;
    origin?: RequestOriginContext;
    ownComputerOrigins?: readonly string[];
    onHubPage?: boolean;
  }): ConnectLaunchers | null {
    const callerHostname = this.hostnameOf(input.origin?.host);

    if (!input.ownComputerOrigins || !isLoopbackHostname(callerHostname)) {
      return null;
    }

    // A web page of the Hub starts the flow at its own address, not at the launcher's. Open at another port, a
    // forwarded one say, it can't end there (`resolveFlowOrigin`). An app's server names the app's own port instead.
    if (input.onHubPage && !buildHubOwnComputerOrigins(this.config.getConfig().publishedPort).includes(`http://${input.origin?.host}`)) {
      return null;
    }

    const hubOrigin = input.ownComputerOrigins.find((own) => this.hostnameOf(own) === callerHostname);

    if (!hubOrigin) {
      this.logger.warn(
        `[MemoryConnect] ${input.appUrn}: CI Memory does not know the Hub's address on this computer yet; it does after its next restart`,
      );

      return { connectUrl: null, connectUrlLocal: null, connectable: false, reason: 'memory_restart_needed' };
    }

    return { connectUrl: null, connectUrlLocal: this.launcherFor(hubOrigin, input.appUrn), connectable: true, reason: null };
  }

  private launcherFor(origin: string, appUrn: AppUrn): string {
    return `${origin}/api/memory-connect/start?app=${encodeURIComponent(appUrn)}`;
  }

  /**
   * Locality needs four states because unsafe launcher choices fail in opposite directions.
   * A rewritten local-domain host is ambiguous, so `unknown` withholds LAN without blocking a potentially local caller.
   * Private IP literals and loopback remain trustworthy because the tunnel does not synthesize them.
   */
  private callerLocality(callerHost: string | undefined): 'tailnet' | 'local' | 'remote' | 'unknown' {
    const hostname = this.hostnameOf(callerHost);

    if (!hostname) {
      return 'unknown';
    }

    // Tailscale ranges must be classified before private hosts to avoid LAN launchers for VPN callers (CI-Engineering#78).
    if (isTailnetHostname(hostname)) {
      return 'tailnet';
    }

    // Match AppHelpers precedence so routing and app environments agree on the rewritten suffix.
    const config = this.config.getConfig();
    const localDomain = (config.userSettings?.localDomain || config.localDomain)?.trim().toLowerCase();
    const candidate = hostname.toLowerCase();

    if (localDomain && (candidate === localDomain || candidate.endsWith(`.${localDomain}`))) {
      return 'unknown';
    }

    // A single-label name (`core-5`, `hubbox`) only resolves through local DNS, search domains or
    // MagicDNS; a public tunnel always forwards a dotted hostname.
    if (net.isIP(candidate) === 0 && !candidate.includes('.')) {
      return 'local';
    }

    return isPrivateHostname(hostname) ? 'local' : 'remote';
  }

  /**
   * A wildcard bind resolves to loopback, which points non-loopback visitors at their own machine.
   * Therefore, loopback origins are offered only to callers on the Hub's own computer, a `.localhost`
   * name included, as in `consentOriginFor`.
   */
  private localOriginReachableBy(localOrigin: string, callerHost: string | undefined): boolean {
    const localHostname = this.hostnameOf(localOrigin);

    if (localHostname !== '127.0.0.1' && localHostname !== '::1') {
      return true;
    }

    return namesOwnComputer(this.hostnameOf(callerHost));
  }

  /** Whether the Hub writes its own address as loopback: INTERNAL_IP unset, listen-all, or loopback itself. */
  private hubAddressIsLoopback(): boolean {
    return isLoopbackHostname(this.hostnameOf(resolveBrowserHost(this.config.getConfig().userSettings?.internalIp)));
  }

  /**
   * Whether the host this caller opened the Hub on names the Hub machine itself: loopback, a LAN or tailnet
   * address or name, or a name under the local domain. Only a confirmed remote host, or none, does not. The
   * tunnel also forwards a local-domain Host, and a remote visitor can't resolve that name, but the loopback
   * address was no better for them; for a visitor on the network it is the name they reached the Hub by.
   */
  private callerReachesHubMachine(callerHost: string | undefined): boolean {
    const hostname = this.hostnameOf(callerHost);

    if (!hostname) {
      return false;
    }

    return isLoopbackHostname(hostname) || this.callerLocality(callerHost) !== 'remote';
  }

  /**
   * The request with the host its browser has the Hub open at. A proxy in front of the Hub may put the loopback
   * address it dials in `Host`. A browser on another computer would then pass for one on this computer and be
   * sent to its own, so a page that is open elsewhere counts more than that `Host`.
   */
  private withBrowserHost(origin?: RequestOriginContext): RequestOriginContext | undefined {
    if (!origin?.page || !namesOwnComputer(this.hostnameOf(origin.host)) || namesOwnComputer(this.hostnameOf(origin.page))) {
      return origin;
    }

    // `null`, from a page that hides its address, names no host.
    return { ...origin, host: URL.canParse(origin.page) ? new URL(origin.page).host : undefined };
  }

  /**
   * The origin to send this browser to for ci-memory's consent page, or null when it has none the browser
   * can open. Only a loopback provider address is ever changed. A browser on the Hub machine keeps it. A
   * browser that reached the Hub machine directly gets the same host it used for the Hub, on ci-memory's
   * port, when the operator opened that port on the network: otherwise it is published on 127.0.0.1 only
   * (`hostPortOnLoopback`).
   */
  private consentOriginFor(providerUrl: string, hostPortOnLoopback: boolean, callerHost: string | undefined): string | null {
    let consent: URL;

    try {
      consent = new URL(providerUrl);
    } catch {
      return null;
    }

    if (!isLoopbackHostname(this.hostnameOf(consent.origin))) {
      return consent.origin;
    }

    const callerHostname = this.hostnameOf(callerHost);

    // A `.localhost` name is the browser's own computer too, so it opens 127.0.0.1 as written.
    if (namesOwnComputer(callerHostname)) {
      return consent.origin;
    }

    if (hostPortOnLoopback || !callerHostname || !this.callerReachesHubMachine(callerHost)) {
      return null;
    }

    consent.hostname = net.isIP(callerHostname) === 6 ? `[${callerHostname}]` : callerHostname;

    return consent.origin;
  }

  /**
   * Invalid values fail toward withholding a LAN launcher.
   * Bare IPv6 normalization keeps loopback checks consistent with browser-origin construction.
   */
  private hostnameOf(hostOrUrl: string | null | undefined): string | null {
    // Repeated query keys can arrive as arrays, so reject non-strings before calling `.trim`.
    if (typeof hostOrUrl !== 'string') {
      return null;
    }

    const value = hostOrUrl.trim();

    if (!value) {
      return null;
    }

    try {
      const url = new URL(value.includes('://') ? value : `http://${value}`);

      // Embedded userinfo can disguise a private hostname and bypass locality checks.
      if (url.username || url.password) {
        return null;
      }

      const hostname = url.hostname;

      return hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1) : hostname;
    } catch {
      return null;
    }
  }

  /** Restrict `next` to the Hub and connecting app origins to prevent an open redirect after consent. */
  private async resolveSafeNext(next: string | undefined, appUrn: AppUrn, hubOrigin: string, origin?: RequestOriginContext): Promise<string> {
    const appAccessUrls = await this.resolver.getAppAccessUrls(appUrn);
    // An app whose host port stays on loopback (OpenClaw, Hermes) is addressed as 127.0.0.1. For any
    // browser but one on the Hub machine that is its own machine, so it is neither allowed nor a default.
    const reachable = (url: string | undefined): string | undefined => (url && this.localOriginReachableBy(url, origin?.host) ? url : undefined);
    const appPublicUrl = reachable(appAccessUrls.publicUrl);
    const appLocalUrl = reachable(appAccessUrls.localUrl);
    // Allow both Hub and app origins so a LAN flow is not relocated to a different cookie scope.
    // The memory provider is not a valid landing page.
    const allowedOrigins = new Set<string>([hubOrigin]);
    const localHubOrigin = this.hubLocalOrigin();
    // A loopback LAN origin is unsafe for non-loopback callers because it redirects them to their own machine.
    if (localHubOrigin && this.localOriginReachableBy(localHubOrigin, origin?.host)) {
      allowedOrigins.add(localHubOrigin);
    }

    // A tailnet origin cannot collapse to attacker-controlled loopback.
    const tailnetHubOrigin = await this.hubTailnetOrigin();
    if (tailnetHubOrigin) {
      allowedOrigins.add(tailnetHubOrigin);
    }

    for (const candidate of [appPublicUrl, appLocalUrl]) {
      if (!candidate) {
        continue;
      }

      try {
        allowedOrigins.add(new URL(candidate).origin);
      } catch {
        /* ignore unparseable */
      }
    }

    if (next) {
      try {
        if (allowedOrigins.has(new URL(next).origin)) {
          return next;
        }
      } catch {
        /* fall through to a safe default */
      }
    }

    // A flow on the Hub's own computer ends there too. The app's public address may be down, and would ask
    // this browser to sign in again.
    if (isLoopbackHostname(this.hostnameOf(hubOrigin))) {
      const onThisComputer = [appPublicUrl, appLocalUrl].find((url) => isLoopbackHostname(this.hostnameOf(url)));

      return onThisComputer ?? this.hubAppPage(hubOrigin, appUrn);
    }

    // Prefer a serving primary route, but let local callers fall back to LAN.
    // A remote caller keeps the public URL because a private fallback can never become reachable for it.
    const callerIsRemote = this.callerLocality(origin?.host) === 'remote';

    if (appPublicUrl && (appAccessUrls.primaryAvailable !== false || callerIsRemote)) {
      return appPublicUrl;
    }

    const appUrl = appLocalUrl ?? appPublicUrl;

    if (appUrl) {
      return appUrl;
    }

    // Nothing of the app's own is reachable from here, or it was only a loopback address: end on the
    // app's page in the Hub, on the flow's origin, rather than on a page this browser can't open.
    return appAccessUrls.publicUrl || appAccessUrls.localUrl ? this.hubAppPage(hubOrigin, appUrn) : hubOrigin;
  }

  /** The app's page in the Hub (`/apps/<store>/<app>`), on the given Hub origin. */
  private hubAppPage(hubOrigin: string, appUrn: AppUrn): string {
    const [appName, storeSlug] = appUrn.split(':');

    if (!appName || !storeSlug) {
      return hubOrigin;
    }

    return `${hubOrigin}/apps/${encodeURIComponent(storeSlug)}/${encodeURIComponent(appName)}`;
  }

  /** Normalize Postgres timestamps because Safari rejects their space-separated representation. */
  private toIsoInstant(value: string | null | undefined): string | null {
    if (!value) {
      return null;
    }

    const date = new Date(value);

    return Number.isNaN(date.getTime()) ? null : date.toISOString();
  }

  /**
   * Preserve the browser's origin only when it matches one the Hub serves, preventing a spoofed Host from becoming a redirect.
   * LAN remains the fallback so an unregistered appliance can complete the flow locally.
   *
   * A browser on the Hub's own computer (`127.0.0.1:5002`, the desktop app's own address) keeps the address
   * its Hub page is open at, name and port, when CI Memory returns browsers there. Its Hub session is on
   * that address only, and it works without the public one (Companion-Hub#2715). `Host` alone doesn't put a
   * browser on this computer, so it isn't enough to return one to loopback. An address CI Memory doesn't
   * list goes through the public origin: CI Memory would refuse the return with "not from a trusted source"
   * (CI-Hub#2655).
   */
  private async resolveFlowOrigin(origin?: RequestOriginContext, ownComputerOrigins?: readonly string[]): Promise<string | null> {
    if (origin?.page && ownComputerOrigins?.includes(origin.page)) {
      return origin.page;
    }

    const publicOrigin = await this.hubOrigin();
    const lanOrigin = this.hubLocalOrigin();
    const localOrigin = lanOrigin && !isUntrustedLoopbackOrigin(lanOrigin) ? lanOrigin : null;
    const requestHostname = this.hostnameOf(origin?.host);
    // Resolve VPN status only when the request host indicates a tailnet caller.
    const tailnetOrigin = requestHostname && isTailnetHostname(requestHostname) ? await this.hubTailnetOrigin() : null;

    for (const candidate of [publicOrigin, localOrigin, tailnetOrigin]) {
      if (candidate && requestHostname && this.hostnameOf(candidate) === requestHostname) {
        return candidate;
      }
    }

    return publicOrigin ?? localOrigin;
  }

  /** A relative path keeps the callback and interstitial on the same Hub origin. */
  private buildFinishingPath(appUrn: AppUrn, next: string): string {
    return `/memory-connect/finishing?${new URLSearchParams({ app: appUrn, next }).toString()}`;
  }

  /**
   * Down apps get a rewritten environment without a restart, preserving user intent while removing stale credentials.
   * Live apps restart; background callers await the real outcome, while browser callbacks return once restart is scheduled.
   * Every path skips pulls because this change needs only the existing image and must not depend on registry availability.
   * With `held`, the caller holds the app already and the restart runs under that claim. Without it, the restart waits
   * for an operation under way, so it must never run under the connection lock.
   */
  private async applyConnection(appUrn: AppUrn, restart: 'await', held?: HeldApp): Promise<'restarted' | 'deferred' | 'failed'>;
  private async applyConnection(appUrn: AppUrn, restart: 'schedule', held: HeldApp): Promise<'restarting' | 'deferred' | 'failed'>;
  private async applyConnection(appUrn: AppUrn, restart: 'await' | 'schedule', held?: HeldApp): Promise<ApplyOutcome> {
    try {
      const lifecycle = this.lifecycle();

      if (await this.isAppDown(appUrn)) {
        const applied = await lifecycle.regenerateAppEnv(appUrn);

        if (!applied) {
          this.logger.error(`[MemoryConnect] could not rewrite ${appUrn}'s env while it is down; its creds are stale on disk`);

          return 'failed';
        }

        this.logger.debug(`[MemoryConnect] ${appUrn} is not running — env rewritten in place; it applies on next start`);

        return 'deferred';
      }

      if (restart === 'schedule' && held) {
        await held.restart({ skipPull: true, reason: 'memory-connect' });

        return 'restarting';
      }

      const restarted = held
        ? await held.restartAndWait({ skipPull: true })
        : await lifecycle.restartAppAndWait({ appUrn, skipPull: true, waitForApp: true });

      return restarted ? 'restarted' : 'failed';
    } catch (err) {
      this.logger.error(`[MemoryConnect] failed to apply the connection change to ${appUrn}`, err);

      return 'failed';
    }
  }

  /** Through ModuleRef, as this service has always reached it. */
  private lifecycle(): AppLifecycleService {
    return this.moduleRef.get(AppLifecycleService, { strict: false });
  }

  private async isAppDown(appUrn: AppUrn): Promise<boolean> {
    const app = await this.apps.getAppByUrn(appUrn);

    if (!app) {
      return true;
    }

    return DOWN_APP_STATUSES.includes(app.status);
  }
}
