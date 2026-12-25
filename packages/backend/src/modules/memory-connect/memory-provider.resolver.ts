import { Injectable } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import { type AppInfo, hostPortStaysOnLoopback } from '@ci-hub/common/schemas';
import { type AppUrn, normalizeStoredHostname, storedMainPortOnNetwork } from '@ci-hub/common/types';
import { createAppUrn } from '@/common/helpers/app-helpers';
import { buildHubOwnComputerOrigins } from '@/common/helpers/hub-origin';
import { ConfigurationService } from '@/core/config/configuration.service';
import type { AppStatus } from '@/core/database/drizzle/types';
import { LoggerService } from '@/core/logger/logger.service';
import { AppFilesManager } from '@/modules/apps/app-files-manager';
import { AppsReadService } from '@/modules/apps/apps-read.service';
import { AppsService } from '@/modules/apps/apps.service';
import { DockerReadFacade } from '@/modules/docker/docker-read.facade';
import { EnvUtils } from '@/modules/env/env.utils';
import type { PublicDnsFailureReason } from '@/modules/cloudflare/cloudflare-client.service';
import { memoryConsumerUrl } from './memory-consumer-url';
import { isMemoryProviderApp } from './memory-provider.predicate';

/** Fallbacks when ci-memory's manifest omits an explicit provider descriptor. */
const DEFAULT_PROVIDER_SERVICE = 'gateway';
const DEFAULT_PROVIDER_PORT = 8642;

/**
 * Verdicts of `checkAppAvailability` that mean the public route answered and said ci-memory is not behind
 * it: the tunnel has no connector, Cloudflare reached no origin, or the Hub's side answered a 5xx or a
 * missing-route 404. Sending the browser there only shows it that error.
 */
const ROUTE_DOWN_ERROR_CODES: ReadonlySet<string> = new Set(['CF_TUNNEL_NOT_FOUND', 'CF_ORIGIN_DOWN', 'CF_UPSTREAM_ERROR']);

/** Where the Hub can reach an installed Companion Memory, both internally and for the browser. */
export interface ResolvedMemoryProvider {
  /** URN of the installed ci-memory app. */
  appUrn: AppUrn;
  /**
   * Where the Hub itself reaches ci-memory's gateway (the connect exchange, key checks): the gateway
   * container's address on ci-memory's own network. Null while that container is not running.
   *
   * ⚠ NEVER THE SERVICE NAME. The Hub is on every app's network, and Docker answers a name from
   * whichever network claims it first; any app with a service called `gateway` answered the exchange
   * and was handed the user's new Memory key (see `mainServiceAddressOf`).
   */
  internalUrl: string | null;
  /**
   * The address a consumer app is given (its `url_env`): `http://ci-memory:<port>`. The name exists
   * only on the network that links that consumer to ci-memory's gateway (`AppLinkService`), where the
   * Hub connects the gateway under it, so nothing else can answer for it there.
   */
  consumerUrl: string;
  /** Browser-reachable public URL (base of the consent flow), unless the probe saw that route answer without ci-memory. */
  publicUrl?: string;
  /**
   * Whether ci-memory's host port is published on loopback only: unless the operator opened it on the
   * network (`storedMainPortOnNetwork`). When it is not, the port answers on every interface, so a browser
   * that reached the Hub machine directly reaches ci-memory on that host.
   */
  hostPortOnLoopback?: boolean;
  /** As in {@link MemoryProviderRuntimeInfo}, whatever ci-memory's own address is. Read with `withPublicUrl` only. */
  ownComputerOrigins?: readonly string[];
}

/** The env-var names a consumer app reads its memory URL + token from. */
export interface MemoryConsumerEnv {
  urlEnv: string;
  tokenEnv: string;
}

/**
 * Coarse readiness of the installed Companion Memory provider, derived from the
 * ci-memory app's lifecycle status — what the Hub UI and the wrapper connect gates
 * key on to decide whether a connect can actually succeed:
 *   `ready`    — running; a connect will work now.
 *   `starting` — installing / booting / mid-maintenance; it's on its way up, so hold off.
 *   `offline`  — installed but down (stopped, install_failed, …); a connect can't work.
 *   `absent`   — not installed at all.
 *
 * The distinction matters because a mere DB row exists from the moment an install
 * BEGINS — long before ci-memory is reachable — so "installed" must not read as "ready".
 */
export type MemoryProviderRuntimeStatus = 'ready' | 'starting' | 'offline' | 'absent';

/** What {@link MemoryProviderResolver.getProviderRuntimeInfo} reads for the status poll. */
export interface MemoryProviderRuntimeInfo {
  status: MemoryProviderRuntimeStatus;
  localOnly: boolean;
  /**
   * Whether ci-memory's consent page is its host-port address (`exposureMode` local). On a listen-all
   * Hub that address is 127.0.0.1, which only a browser on the Hub machine can open as written.
   */
  onHostPort?: boolean;
  /**
   * Set when ci-memory's consent page is its host-port address and that port answers on 127.0.0.1 only,
   * because the operator didn't open it on the network (`storedMainPortOnNetwork`). Only a browser on the
   * Hub's own computer opens it then, whatever address the Hub has.
   */
  hostPortOnLoopback?: boolean;
  /**
   * The Hub's addresses on its own computer (`buildHubOwnComputerOrigins`) that this ci-memory returns a
   * browser to: the ones in the `CI_HUB_ORIGINS` it was started with. Empty for one started by an older Hub,
   * or before the Hub's port changed, until its next restart writes that list again. Undefined when it has
   * no list, or none could be read, and on Public web, where it signs a browser in at its public address only.
   */
  ownComputerOrigins?: readonly string[];
  publicAddressRefusal?: PublicDnsFailureReason;
}

/**
 * App statuses in which ci-memory is booting / coming up (not reachable yet, but on
 * its way). Typed against `AppStatus` — like the sibling `DOWN_APP_STATUSES` — so a
 * typo or a value newly added to the enum is a compile error here rather than a
 * silent fall-through to "offline".
 */
const PROVIDER_STARTING_STATUSES: ReadonlySet<AppStatus> = new Set<AppStatus>([
  'installing',
  'starting',
  'restarting',
  'updating',
  'restoring',
  'backing_up',
  'resetting',
]);

/**
 * Resolves the installed Companion Memory provider and classifies memory
 * consumer apps, from the `hub_integration.memory` manifest declarations.
 *
 * This is the one piece the earlier plan under-specified: the Hub has no
 * generic "internal address of installed app X" helper, so ci-memory's manifest
 * carries `provider: { service, port }`, from which the Hub reads that
 * service's address on ci-memory's own network (falling back to the historical
 * `gateway:8642`).
 */
@Injectable()
export class MemoryProviderResolver {
  constructor(
    private readonly appsReadService: AppsReadService,
    private readonly appsService: AppsService,
    private readonly logger: LoggerService,
    private readonly moduleRef: ModuleRef,
  ) {}

  /** Whether an app is a memory consumer (declares both url + token env names). */
  isConsumer(info: AppInfo): boolean {
    return this.consumerEnv(info) !== null;
  }

  /**
   * The browser-reachable public URL of an installed app, or undefined when it
   * can't be resolved (not running / no public route). Used to allowlist the
   * post-connect redirect destination.
   */
  async getAppPublicUrl(appUrn: AppUrn): Promise<string | undefined> {
    return (await this.getAppAccessUrls(appUrn)).publicUrl;
  }

  /**
   * Every browser-reachable URL for an installed app: its primary route
   * (`publicUrl` — the public tunnel address, or the LAN address for a
   * locally-exposed app) and its direct LAN address (`localUrl`) when one exists.
   *
   * Both are needed because the post-connect landing allowlist has to accept the
   * origin the user actually started on. Allowlisting only the primary route is
   * what silently relocated a LAN user of a Cloudflare-exposed app onto the public
   * origin at the end of the flow (CI-Engineering#75, Problem 5).
   *
   * Fails soft: an unresolvable app yields empty fields rather than throwing, so a
   * transient availability failure degrades the allowlist instead of breaking the
   * connect flow outright.
   */
  async getAppAccessUrls(appUrn: AppUrn): Promise<{ publicUrl?: string; localUrl?: string; primaryAvailable?: boolean }> {
    try {
      const availability = await this.appsService.checkAppAvailability(appUrn);

      return { publicUrl: availability.appUrl, localUrl: availability.localUrl, primaryAvailable: availability.available };
    } catch (err) {
      this.logger.warn(`[MemoryConnect] could not resolve access URLs for ${appUrn}: ${err instanceof Error ? err.message : String(err)}`);

      return {};
    }
  }

  /**
   * The display name of an installed app (for the consent page's friendly
   * label), or undefined when it can't be resolved.
   */
  async getAppName(appUrn: AppUrn): Promise<string | undefined> {
    try {
      const { info } = await this.appsReadService.getApp(appUrn);

      return info.name;
    } catch {
      return undefined;
    }
  }

  /**
   * Whether the installed app at `appUrn` is a memory consumer. Resolves the
   * app's info; returns false if the app can't be found.
   */
  async isConsumerApp(appUrn: AppUrn): Promise<boolean> {
    try {
      const { info } = await this.appsReadService.getApp(appUrn);

      return this.isConsumer(info);
    } catch {
      return false;
    }
  }

  /** The consumer env-var mapping for an app, or null if it is not a consumer. */
  consumerEnv(info: AppInfo): MemoryConsumerEnv | null {
    const mem = info.hub_integration?.memory;

    if (mem?.url_env && mem?.token_env) {
      return { urlEnv: mem.url_env, tokenEnv: mem.token_env };
    }

    return null;
  }

  /**
   * Coarse runtime status of Companion Memory. Uses the DB-only lite listing (no
   * per-app manifest/compose fan-out that {@link findProvider} pays via
   * `getInstalledApps`), so the frequently-polled callers — the wrapper connect
   * gate and the app-detail badge — don't do filesystem work per installed app.
   *
   * Keyed on the ci-memory row's lifecycle `status`, because connecting only works
   * once it is actually `running`: a row in `installing` / `stopped` must resolve to
   * a not-`ready` value so those surfaces don't offer a connect that dead-ends on
   * startConnect's "not reachable yet" 400. Reconstructs the urn from the DB row
   * (`<appName>:<appStoreSlug>`).
   */
  async getProviderRuntimeStatus(): Promise<MemoryProviderRuntimeStatus> {
    return (await this.getProviderRuntimeInfo()).status;
  }

  /**
   * {@link getProviderRuntimeStatus} plus whether ci-memory is reachable ONLY on
   * the local network.
   *
   * A provider that is not publicly tunnelled publishes its consent page at an
   * address a public browser cannot reach — `http://<ip>:<port>` for a
   * LAN-exposed provider, a tailnet-only MagicDNS name for a Tailscale one — so an
   * off-network caller cannot complete the ceremony no matter which Hub launcher
   * it starts from. Read from the app row's `exposureMode` — the same DB-only
   * listing the status check already loads, so this costs nothing extra and never
   * triggers the heavy availability probe.
   *
   * "Local-only" is therefore anything that is NOT `cloudflare`: `local`,
   * `tailscale`, and a missing/empty value (pre-`exposureMode` installs, treated
   * as local to match the conservative fallback used everywhere else). Only a
   * Cloudflare-tunnelled provider is reachable by an arbitrary public browser.
   *
   * `publicAddressRefusal` is why the last sync says the Portal refused ci-memory's address on Public web,
   * so its consent page may have no address a browser can reach (#2309). Read from memory, like the rest
   * of this status poll. A custom hostname keeps it unset: the refusal names the platform
   * hostname and the connect flow goes to the custom one, which the Portal can keep serving after a DNS
   * write for the platform name fails.
   */
  async getProviderRuntimeInfo(): Promise<MemoryProviderRuntimeInfo> {
    const installed = await this.appsReadService.getInstalledAppsLite();

    const row = installed.find((r) => isMemoryProviderApp({ urn: createAppUrn(r.appName, r.appStoreSlug) }));

    if (!row) {
      return { status: 'absent', localOnly: false };
    }

    const exposureMode = row.exposureMode || 'local';
    const localOnly = exposureMode !== 'cloudflare';
    const onHostPort = exposureMode === 'local';
    // DB-only, so without the manifest: ci-memory's listing doesn't keep its port on loopback and `start`
    // asks again with the manifest (`findProvider`).
    const loopback = onHostPort && !storedMainPortOnNetwork(row, false) ? { hostPortOnLoopback: true } : {};

    if (row.status === 'running') {
      const appUrn = createAppUrn(row.appName, row.appStoreSlug);
      const publicAddressRefusal =
        !localOnly && !normalizeStoredHostname(row.customDomain) ? await this.appsService.publicAddressRefusalFor(appUrn) : null;
      const ownComputerOrigins = localOnly ? await this.ownComputerOriginsOf(appUrn) : undefined;
      return publicAddressRefusal
        ? { status: 'ready', localOnly, onHostPort, ...loopback, publicAddressRefusal }
        : { status: 'ready', localOnly, onHostPort, ...loopback, ownComputerOrigins };
    }

    return { status: PROVIDER_STARTING_STATUSES.has(row.status) ? 'starting' : 'offline', localOnly, onHostPort, ...loopback };
  }

  /** {@link MemoryProviderRuntimeInfo.ownComputerOrigins}. Read from app.env, which is only rewritten together with a restart. */
  private async ownComputerOriginsOf(appUrn: AppUrn): Promise<string[] | undefined> {
    try {
      const { content } = await this.moduleRef.get(AppFilesManager, { strict: false }).getAppEnv(appUrn);
      const listed = new EnvUtils().envStringToMap(content).get('CI_HUB_ORIGINS')?.split(',');
      const { publishedPort } = this.moduleRef.get(ConfigurationService, { strict: false }).getConfig();

      return listed && buildHubOwnComputerOrigins(publishedPort).filter((origin) => listed.includes(origin));
    } catch (err) {
      this.logger.debug(`[MemoryConnect] could not read ci-memory's return origins: ${err instanceof Error ? err.message : String(err)}`);

      return undefined;
    }
  }

  /**
   * Find the installed Companion Memory provider, or null when ci-memory is not
   * installed (in which case connecting is not offered).
   *
   * `withPublicUrl` resolves the browser-reachable URL via a `checkAppAvailability`
   * probe — a heavy multi-I/O call. Only the browser leg (`startConnect`) needs
   * it; every other caller (rotation sweep, disconnect, uninstall, status polls)
   * uses only the internal S2S URL, so the probe is skipped by default.
   */
  async findProvider(opts: { withPublicUrl?: boolean } = {}): Promise<ResolvedMemoryProvider | null> {
    const installed = await this.appsReadService.getInstalledApps();

    // Trust is pinned to the reserved ci-memory id — NOT to a manifest-declared
    // provider role, which any app could set to be selected here.
    const provider = installed.find(({ info }) => isMemoryProviderApp(info));

    if (!provider) {
      return null;
    }

    const descriptor = provider.info.hub_integration?.memory?.provider;
    const service = descriptor?.service ?? DEFAULT_PROVIDER_SERVICE;
    const port = descriptor?.port ?? provider.info.port ?? DEFAULT_PROVIDER_PORT;
    const appUrn = provider.info.urn as AppUrn;

    // Public URL is best-effort — the browser leg needs it, but the internal
    // exchange does not, so a provider is still "found" without it.
    let publicUrl: string | undefined;
    if (opts.withPublicUrl) {
      try {
        const availability = await this.appsService.checkAppAvailability(appUrn);
        // Not an address the tunnel said ci-memory does not answer at. A failed verdict still names the
        // address, and the browser sent there landed on a bare 404 while ci-memory's containers were down.
        // Any other failure keeps the address, as before: a probe that got no answer at all says more about
        // the Hub's own network than about what the browser will reach.
        const routeDown = Boolean(availability.errorCode && ROUTE_DOWN_ERROR_CODES.has(availability.errorCode));
        // Asked as the status poll asks, so a page opened before the refusal can't reach the address the button
        // now hides, whichever reason the Portal gave. An address that answers wins over a remembered refusal.
        const refused = !availability.available && Boolean((await this.getProviderRuntimeInfo()).publicAddressRefusal);
        if (routeDown || refused) {
          this.logger.info(`[MemoryConnect] ci-memory does not answer at its public address (${availability.errorCode ?? 'refused'})`);
        } else {
          publicUrl = availability.appUrl;
        }
      } catch (err) {
        this.logger.warn(`[MemoryConnect] could not resolve ci-memory public URL: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    const address = await this.moduleRef
      .get(DockerReadFacade, { strict: false })
      .getServiceAddressOnAppNetwork(appUrn, service)
      .catch((err: unknown) => {
        this.logger.warn(`[MemoryConnect] could not read ci-memory's ${service} address: ${err instanceof Error ? err.message : String(err)}`);
        return null;
      });

    return {
      appUrn,
      internalUrl: address ? `http://${address}:${port}` : null,
      consumerUrl: memoryConsumerUrl(port),
      publicUrl,
      hostPortOnLoopback: !storedMainPortOnNetwork(provider.app, hostPortStaysOnLoopback(provider.info)),
      ownComputerOrigins: opts.withPublicUrl ? await this.ownComputerOriginsOf(appUrn) : undefined,
    };
  }
}
