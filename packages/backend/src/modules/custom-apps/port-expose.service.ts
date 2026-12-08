import { TranslatableError } from '@/common/error/translatable-error';
import { createAppUrn, extractAppUrn } from '@/common/helpers/app-helpers';
import { describeNetworkError } from '@/common/helpers/network-error';
import { ConfigurationService } from '@/core/config/configuration.service';
import { FilesystemService } from '@/core/filesystem/filesystem.service';
import { LoggerService } from '@/core/logger/logger.service';
import { PortalClientService } from '@/core/portal/portal-client.service';
import { HttpStatus, Injectable } from '@nestjs/common';
import type { AppUrn } from '@ci-hub/common/types';
import {
  buildOriginServerName,
  deriveAppSlug,
  isHubHostLabel,
  isHubReservedSubdomain,
  PORT_EXPOSE_DEFAULT_SHORT_DESC,
  RESERVED_APP_NAMES,
  sanitizeAppSubdomain,
} from '@ci-hub/common/types';
import { isPortExposeApp, PORT_EXPOSE_KIND, requiresHubLogin, type AppInfo } from '@ci-hub/common/schemas';
import path from 'node:path';
import { AppsRepository } from '../apps/apps.repository';
import { assertAppIdFree } from '../apps/app-id.helpers';
import { AppFilesManager } from '../apps/app-files-manager';
import { publishesCloudflarePublicRoute } from '../apps/app-public-routing.helpers';
import { ExposureSyncService } from '../app-lifecycle/exposure-sync.service';
import { DeviceRegistrationRepository } from '../registration/device-registration.repository';
import type { PortalDeviceApplication } from '../cloudflare/cloudflare-client.service';
import { TraefikConfigService, type PortExposeRoute } from '../docker/traefik-config.service';
import { CloudflareClientService } from '../cloudflare/cloudflare-client.service';
import { hasPairingAppCheck, hasRestoreIntent, readRehydrationState } from '../app-lifecycle/registration-recovery-state';
import { planTailnetRegistry, seedTailnetRegistry, type TailnetCandidate, type TailnetRegistryEntry } from './tailnet-registry';
import type { CreatePortExposeAppDto, UpdatePortExposeAppDto } from './dto/custom-apps.dto';
import { assertHubCanReachPort } from './port-expose-reachability';

const APPS_FOLDER = '_user';

type AppFromDb = Awaited<ReturnType<AppsRepository['getApps']>>[number];

@Injectable()
export class PortExposeService {
  constructor(
    private readonly logger: LoggerService,
    private readonly filesystem: FilesystemService,
    private readonly configService: ConfigurationService,
    private readonly appsRepository: AppsRepository,
    private readonly appFilesManager: AppFilesManager,
    private readonly traefikConfigService: TraefikConfigService,
    private readonly exposureSyncService: ExposureSyncService,
    private readonly portalClient: PortalClientService,
    private readonly deviceRegistrationRepository: DeviceRegistrationRepository,
    private readonly cloudflareClientService: CloudflareClientService,
  ) {}

  /** What the Portal registry holds for the Private VPN apps, as this Hub sent it or read it back (`seedTailnetRegistry`). */
  private tailnetRegistry = new Map<string, TailnetRegistryEntry>();
  /** The registration `tailnetRegistry` was built for. Another one starts it over, so no removal goes to another device. */
  private tailnetRegistryFor: string | null = null;
  /** `tailnetRegistry` holds what Companion Portal listed for this registration. Read once per start. */
  private tailnetRegistrySeeded = false;
  /** One registry send at a time, each from the apps as they are when it runs. */
  private tailnetRegistryQueue: Promise<void> = Promise.resolve();

  async createPortExposeApp(dto: CreatePortExposeAppDto): Promise<{ appUrn: AppUrn; appName: string; storeId: string }> {
    if (this.configService.get('demoMode')) {
      throw new TranslatableError('SERVER_ERROR_NOT_ALLOWED_IN_DEMO');
    }

    const { name, port, exposureMode, localSubdomain, publicDomain } = dto;

    const displayName = name.trim();
    // Derive a URL-safe slug from the free-form display name. The slug is the
    // app identifier (URN, on-disk directory, routing subdomain); the display
    // name is preserved verbatim for the UI.
    const slug = deriveAppSlug(displayName);
    if (!slug) {
      throw new TranslatableError('CUSTOM_APP_NAME_NO_SLUG', undefined, HttpStatus.BAD_REQUEST);
    }
    // Only the UI routes here: whether a name is the Hub's is decided on the address it gets, below.
    if (RESERVED_APP_NAMES.includes(slug)) {
      throw new TranslatableError('CUSTOM_APP_NAME_RESERVED', undefined, HttpStatus.BAD_REQUEST);
    }

    if (exposureMode === 'cloudflare' && !localSubdomain?.trim()) {
      throw new TranslatableError('PORT_EXPOSE_SUBDOMAIN_REQUIRED', undefined, HttpStatus.BAD_REQUEST);
    }

    // Every mode: This Machine Only and Private VPN reach Companion Portal through the registry under this name too.
    // Checked as stored: a subdomain that sanitizes to nothing ("-") leaves the row on the name.
    const hostLabel = sanitizeAppSubdomain(localSubdomain?.trim() || slug) || slug;
    assertNotHubSubdomain(hostLabel);
    assertNotHubHostLabel(hostLabel);

    await assertHubCanReachPort(port);

    const appUrn = createAppUrn(slug, APPS_FOLDER);
    const existingApp = await this.appsRepository.getAppByUrn(appUrn);
    if (existingApp) {
      throw new TranslatableError('CUSTOM_APP_ERROR_DUPLICATE_NAME', { name: displayName }, HttpStatus.CONFLICT);
    }
    // Its Traefik router and service are named by its id too (`syncPortExposeRoutes`).
    assertAppIdFree(appUrn, await this.appsRepository.getApps());

    const appsWithSamePort = await this.appsRepository.getAppsByPort(port);
    if (appsWithSamePort.length > 0) {
      throw new TranslatableError('APP_ERROR_PORT_ALREADY_IN_USE', { port: port.toString(), id: appsWithSamePort[0]?.appName });
    }

    const routingSubdomain = sanitizeAppSubdomain(localSubdomain?.trim() || slug);
    if (exposureMode === 'cloudflare') {
      const appsWithSameLocalSubdomain = await this.appsRepository.getAppsByLocalSubdomain(routingSubdomain);
      if (appsWithSameLocalSubdomain.length > 0) {
        throw new TranslatableError('APP_ERROR_LOCAL_SUBDOMAIN_ALREADY_IN_USE', {
          subdomain: routingSubdomain,
          id: appsWithSameLocalSubdomain[0]?.appName,
        });
      }
    }

    try {
      await this.createAppDirectories(appUrn);
      await this.writePortExposeConfig(appUrn);
      await this.createAppInfo(appUrn, displayName, port);

      const exposedLocal = exposureMode === 'cloudflare';
      const openPort = exposureMode === 'local' || exposedLocal;

      await this.appsRepository.createApp({
        appStoreSlug: APPS_FOLDER,
        appName: slug,
        config: {
          kind: PORT_EXPOSE_KIND,
          port,
          exposureMode,
          localSubdomain: routingSubdomain,
          publicDomain: exposureMode === 'cloudflare' ? publicDomain : undefined,
          exposedLocal,
          openPort,
        },
        status: 'running',
        port,
        exposed: false,
        exposedLocal,
        exposureMode,
        openPort,
        localSubdomain: routingSubdomain,
        publicDomain: exposureMode === 'cloudflare' ? (publicDomain ?? null) : null,
        // Behind the Hub login like any app unless the operator switched it off (`requiresHubLogin`).
        // This once wrote `false` for every exposed port.
        enableAuth: dto.enableAuth ?? true,
        isVisibleOnGuestDashboard: false,
      });

      await this.syncPortExposeRoutes();
      await this.exposureSyncService.syncExposurePublic();

      if (exposureMode !== 'cloudflare') {
        await this.syncPortalRegistry(appUrn, 'upsert');
      }

      this.logger.info(`Port-expose workload ${displayName} (${slug}) created on port ${port} (${exposureMode})`);

      return { appUrn, appName: slug, storeId: APPS_FOLDER };
    } catch (error) {
      this.logger.error(`Failed to create port-expose workload ${slug}:`, error);
      await this.cleanupAppDirectories(appUrn).catch(() => undefined);
      if (error instanceof TranslatableError) {
        throw error;
      }
      throw new TranslatableError('CUSTOM_APP_ERROR_CREATION_FAILED', { name: displayName }, HttpStatus.INTERNAL_SERVER_ERROR);
    }
  }

  async updatePortExposeApp(appUrn: AppUrn, dto: UpdatePortExposeAppDto): Promise<void> {
    if (this.configService.get('demoMode')) {
      throw new TranslatableError('SERVER_ERROR_NOT_ALLOWED_IN_DEMO');
    }

    const app = await this.appsRepository.getAppByUrn(appUrn);
    if (!app) {
      throw new TranslatableError('APP_ERROR_APP_NOT_FOUND', { id: appUrn }, HttpStatus.NOT_FOUND);
    }

    const info = await this.appFilesManager.getInstalledAppInfo(appUrn);
    if (!isPortExposeApp(info) && !isPortExposeApp(app.config)) {
      throw new TranslatableError('APP_ERROR_APP_NOT_FOUND', { id: appUrn }, HttpStatus.BAD_REQUEST);
    }

    const { port, exposureMode, localSubdomain, publicDomain } = dto;
    const previousExposureMode = app.exposureMode;

    if (exposureMode === 'cloudflare' && !localSubdomain?.trim()) {
      throw new TranslatableError('PORT_EXPOSE_SUBDOMAIN_REQUIRED', undefined, HttpStatus.BAD_REQUEST);
    }

    // Outside Public Web the settings dialog has no subdomain field, so the name decides. A name can't be changed.
    // A subdomain that sanitizes to nothing ("-") leaves the row on the name as well.
    const requestedSubdomain = sanitizeAppSubdomain(localSubdomain?.trim() ?? '');
    assertNotHubSubdomain(requestedSubdomain || extractAppUrn(appUrn).appName, requestedSubdomain ? 'subdomain' : 'existing-name');
    // A new subdomain only: a `hub-…` name made before this check still saves, rather than being stuck.
    if (requestedSubdomain) assertNotHubHostLabel(requestedSubdomain);

    const appsWithSamePort = await this.appsRepository.getAppsByPort(port, app.id);
    if (appsWithSamePort.length > 0) {
      throw new TranslatableError('APP_ERROR_PORT_ALREADY_IN_USE', { port: port.toString(), id: appsWithSamePort[0]?.appName });
    }

    const { appName } = extractAppUrn(appUrn);
    const routingSubdomain = sanitizeAppSubdomain(localSubdomain?.trim() || appName);
    // The entry CI Portal holds for this port now, if it is This Machine Only or Private VPN. Read
    // before the row changes: built afterwards, it names the new subdomain, not the one registered.
    const previousRegistryRemoval = portExposeNeedsPortalRegistry(previousExposureMode) ? registryRemovalFor(app) : null;
    if (exposureMode === 'cloudflare') {
      const appsWithSameLocalSubdomain = await this.appsRepository.getAppsByLocalSubdomain(routingSubdomain, app.id);
      if (appsWithSameLocalSubdomain.length > 0) {
        throw new TranslatableError('APP_ERROR_LOCAL_SUBDOMAIN_ALREADY_IN_USE', {
          subdomain: routingSubdomain,
          id: appsWithSameLocalSubdomain[0]?.appName,
        });
      }
    }

    await assertHubCanReachPort(port);

    try {
      await this.updatePortExposeConfigJson(appUrn, port);

      const exposedLocal = exposureMode === 'cloudflare';
      const openPort = exposureMode === 'local' || exposedLocal;
      const config = {
        kind: PORT_EXPOSE_KIND,
        port,
        exposureMode,
        localSubdomain: routingSubdomain,
        publicDomain: exposureMode === 'cloudflare' ? publicDomain : undefined,
        exposedLocal,
        openPort,
      };

      await this.appsRepository.updateAppById(app.id, {
        config,
        port,
        exposedLocal,
        exposureMode,
        openPort,
        localSubdomain: routingSubdomain,
        publicDomain: exposureMode === 'cloudflare' ? (publicDomain ?? null) : null,
        // An update that leaves the login out keeps it as it is.
        ...(dto.enableAuth === undefined ? {} : { enableAuth: dto.enableAuth }),
        status: 'running',
      });

      /*
       * ⚠ THE OLD REGISTRY ENTRY GOES FIRST, UNDER THE NAME IT WAS REGISTERED WITH (#2144).
       *
       * Switched to Public Web under the same subdomain, the tunnel sync claims the row the registry
       * pinned. A `remove` sent after it released that row with the DNS record the sync had just made.
       * Built from the updated row, a `remove` named the new subdomain and the old entry stayed.
       *
       * Right after the row changes: a later save reads the new row and can no longer name the old entry.
       */
      const nextNeedsPortal = portExposeNeedsPortalRegistry(exposureMode);
      if (previousRegistryRemoval && (!nextNeedsPortal || previousRegistryRemoval.slug !== (routingSubdomain || appName))) {
        // A public app here on the same subdomain shares the row: the remove would take its address down.
        const publicAppsOnSlug = await this.appsRepository.getAppsByLocalSubdomain(previousRegistryRemoval.slug, app.id);
        if (publicAppsOnSlug.length === 0) {
          await this.postPortalRegistry(appUrn, previousRegistryRemoval);
        }
      }

      await this.syncPortExposeRoutes();
      await this.exposureSyncService.syncExposurePublic();

      // The login on a Public web port now covers what Cloudflare may have cached without it. The
      // route is in port-expose.yml, which Traefik has just reloaded, so the purge goes now.
      if (previousExposureMode === 'cloudflare' && exposureMode === 'cloudflare' && app.enableAuth === false && dto.enableAuth === true) {
        void this.exposureSyncService.purgeEdgeCache(appUrn);
      }

      if (nextNeedsPortal) {
        await this.syncPortalRegistry(appUrn, 'upsert');
      }

      this.logger.info(`Port-expose workload ${appName} updated (port ${port}, ${exposureMode})`);
    } catch (error) {
      this.logger.error(`Failed to update port-expose workload ${appUrn}:`, error);
      if (error instanceof TranslatableError) {
        throw error;
      }
      throw new TranslatableError('PORT_EXPOSE_UPDATE_ERROR', { name: appName }, HttpStatus.INTERNAL_SERVER_ERROR);
    }
  }

  async beforePortExposeUninstall(appUrn: AppUrn): Promise<void> {
    const app = await this.appsRepository.getAppByUrn(appUrn);
    if (!app) {
      return;
    }

    const info = await this.appFilesManager.getInstalledAppInfo(appUrn);
    if (!isPortExposeApp(info) && !isPortExposeApp(app.config)) {
      return;
    }

    if (app.exposureMode !== 'cloudflare') {
      await this.syncPortalRegistry(appUrn, 'remove');
    }
  }

  async afterPortExposeUninstall(): Promise<void> {
    await this.syncPortExposeRoutes();
  }

  /** @deprecated Use beforePortExposeUninstall + afterPortExposeUninstall from uninstall flow */
  async removePortExposeApp(appUrn: AppUrn): Promise<void> {
    await this.beforePortExposeUninstall(appUrn);
    await this.afterPortExposeUninstall();
    await this.exposureSyncService.syncExposurePublic();
  }

  async syncPortExposeRoutes(): Promise<void> {
    const apps = await this.appsRepository.getApps();
    const org = await this.deviceRegistrationRepository.getFirstDeviceRegistration();
    const { userSettings, localDomain: configLocalDomain } = this.configService.getConfig();
    const localDomain = userSettings.localDomain || configLocalDomain;

    const routes: PortExposeRoute[] = [];

    for (const app of apps) {
      if (!['running', 'starting', 'restarting'].includes(app.status)) {
        continue;
      }

      const info = await this.appFilesManager.getInstalledAppInfo(`${app.appName}:${app.appStoreSlug}` as AppUrn);
      if (!info || !isPortExposeApp(info)) {
        continue;
      }

      const upstreamPort = info.upstreamPort ?? info.port ?? app.port;
      if (!upstreamPort) {
        continue;
      }

      const exposureMode = app.exposureMode || 'local';
      if (exposureMode === 'tailscale') {
        continue;
      }

      const appSubdomain = app.localSubdomain || app.appName;
      const traefikHost = buildOriginServerName({
        appSubdomain,
        hubSubdomain: org?.hubSubdomain,
        orgSlug: org?.slug,
        localDomain,
      });

      routes.push({
        appUrn: `${app.appName}:${app.appStoreSlug}` as AppUrn,
        traefikHost,
        upstreamPort,
        requireLogin: requiresHubLogin(app),
      });
    }

    await this.traefikConfigService.syncPortExposeRoutes(routes);
  }

  /**
   * Keeps the Portal's registry in step with the installed apps exposed on the Private VPN (#2667).
   * `ExposureSyncService` runs it on every exposure sync, so an install, an uninstall, a move on or off
   * the Private VPN and the periodic pass all reach Companion Portal. It sends `removalsOnly` before the
   * tunnel sync and the rest after it. A removal sent after the tunnel sync published an app moved to
   * Public web would take that app's row with it, and a pinned entry sent before the tunnel sync let go
   * of an app moved off Public web would keep its public record.
   *
   * Only what changed is sent. A failed send keeps the old state, so the next sync retries it, and it is
   * logged rather than raised: the registry never holds up the change that triggered it.
   */
  async syncTailnetRegistry(options: { removalsOnly?: boolean } = {}): Promise<void> {
    // Read before joining the queue, and never for the pass before the tunnel sync: a slow Portal must
    // not hold up the removals that sync waits on. The rows it removes share no row with a public app
    // (`seedTailnetRegistry`), so removing them after the tunnel sync is safe.
    const portalRows = options.removalsOnly ? undefined : await this.readTailnetPortalRows();
    const run = this.tailnetRegistryQueue.then(() => this.sendTailnetRegistry(options, portalRows));
    this.tailnetRegistryQueue = run.catch(() => undefined);
    return run;
  }

  /** Companion Portal's rows for this device, while they have not been read for this registration. */
  private async readTailnetPortalRows(): Promise<{ registration: string; rows: PortalDeviceApplication[] } | undefined> {
    const org = await this.deviceRegistrationRepository.getFirstDeviceRegistration();
    if (!org?.id) {
      return undefined;
    }
    const registration = registrationKey(org);
    if ((this.tailnetRegistrySeeded && this.tailnetRegistryFor === registration) || (await registryHeldForPairing())) {
      return undefined;
    }
    try {
      return { registration, rows: await this.cloudflareClientService.getDeviceApplications() };
    } catch (error) {
      // The client logs the failure. Read again on the next sync; until then only what this Hub sent
      // since it started can be removed.
      this.logger.debug(
        `[Portal] Could not read the Private VPN apps Companion Portal lists for this device: ${error instanceof Error ? error.message : String(error)}`,
      );
      return undefined;
    }
  }

  private async sendTailnetRegistry(
    { removalsOnly = false }: { removalsOnly?: boolean },
    portalRows?: { registration: string; rows: PortalDeviceApplication[] },
  ): Promise<void> {
    // Checked again here: a send queued behind a slow one can run after a factory reset began, and it
    // would remove the rows of the apps the reset has deleted so far, which the person chose to keep.
    if (this.exposureSyncService.isHeldForFactoryReset()) {
      return;
    }

    const org = await this.deviceRegistrationRepository.getFirstDeviceRegistration();
    if (!org?.id) {
      return;
    }

    // Held like the tunnel sync (`ExposureSyncService.triggerCloudflareSync`): until a pairing's apps check
    // has restored what the Portal lists, those rows are the apps to bring back, not leftovers to remove.
    if (await registryHeldForPairing()) {
      return;
    }

    const registration = registrationKey(org);
    if (this.tailnetRegistryFor !== registration) {
      this.tailnetRegistryFor = registration;
      this.tailnetRegistry = new Map();
      this.tailnetRegistrySeeded = false;
    }

    // The pass before the tunnel sync sends only removals, which carry no kind, so it reads no config.json.
    const apps = removalsOnly ? await this.appsRepository.getApps() : await this.tailnetCandidates();
    if (!this.tailnetRegistrySeeded && portalRows?.registration === registration) {
      this.tailnetRegistry = seedTailnetRegistry(this.tailnetRegistry, portalRows.rows, apps);
      this.tailnetRegistrySeeded = true;
    }

    const plan = planTailnetRegistry(this.tailnetRegistry, apps, { removalsOnly });
    if (plan.changes.length === 0) {
      return;
    }

    try {
      const refused = this.warnAboutRefusedEntries(
        await this.portalClient.postDeviceApplicationsRegistry({ organizationId: org.id, apps: plan.changes }),
      );
      this.tailnetRegistry = plan.next;
      this.logger.info(
        `[Portal] Updated the Private VPN apps Companion Portal lists for this device: ${plan.changes
          .map((entry) => {
            // A removal by its slug only: a subdomain change sends the old slug's removal under the same name as the new entry.
            const wasRefused = refused.has(entry.slug.toLowerCase()) || (!entry.remove && refused.has(entry.name.toLowerCase()));
            return `${entry.name} (${wasRefused ? 'not kept' : entry.remove ? 'removed' : 'listed'})`;
          })
          .join(', ')}`,
      );
    } catch (error) {
      this.logger.warn(`[Portal] Failed to sync tailnet apps to the registry: ${describeNetworkError(error)}`);
    }
  }

  /** The installed apps, each marked when it is a port made with "Expose a port": only its entry carries the kind. */
  private async tailnetCandidates(): Promise<TailnetCandidate[]> {
    const candidates: TailnetCandidate[] = [];
    for (const app of await this.appsRepository.getApps()) {
      // Asked only for an app the plan can register: the answer may read its config.json.
      candidates.push({ ...app, portExpose: app.exposureMode === 'tailscale' && (await this.isPortExposeWorkload(app)) });
    }
    return candidates;
  }

  /** Whether `app` is a port made with "Expose a port". */
  private async isPortExposeWorkload(app: AppFromDb): Promise<boolean> {
    // A save through the generic config route rewrites the stored form without `kind`, so config.json is asked too.
    return (
      isPortExposeApp(app.config) || isPortExposeApp(await this.appFilesManager.getInstalledAppInfo(createAppUrn(app.appName, app.appStoreSlug)))
    );
  }

  private async syncPortalRegistry(appUrn: AppUrn, action: 'upsert' | 'remove'): Promise<void> {
    const app = await this.appsRepository.getAppByUrn(appUrn);
    if (!app) {
      return;
    }

    await this.postPortalRegistry(appUrn, action === 'remove' ? registryRemovalFor(app) : registryEntryFor(app));
  }

  /** Posts one registry entry for `appUrn`. A failure is logged: the registry never holds up the change that wrote it. */
  private async postPortalRegistry(appUrn: AppUrn, entry: RegistryEntry): Promise<void> {
    /*
     * Never under the Hub's own slug (CI-Portal#1091). A port named Hub before the refusal still holds
     * it. On a Portal row whose Hub kind that port already cleared, a `remove` released the Hub's DNS
     * record with the row. Removing the port is what PORT_EXPOSE_NAME_RESERVED_FOR_HUB asks for.
     */
    if (entry.slug && isHubReservedSubdomain(entry.slug)) {
      this.logger.warn(
        `[Portal] Not sending the workload registry ${entry.remove ? 'removal' : 'entry'} for ${appUrn}: "${entry.slug}" is the Hub's own entry in Companion Portal`,
      );
      return;
    }

    const org = await this.deviceRegistrationRepository.getFirstDeviceRegistration();
    if (!org?.id) {
      this.logger.debug('[Portal] Skipping workload registry sync: device not registered');
      return;
    }

    try {
      this.warnAboutRefusedEntries(await this.portalClient.postDeviceApplicationsRegistry({ organizationId: org.id, apps: [entry] }));
    } catch (error) {
      this.logger.warn(
        `[Portal] Failed to ${entry.remove ? 'remove' : 'upsert'} workload registry entry for ${appUrn}: ${describeNetworkError(error)}`,
      );
    }
  }

  /**
   * Sends Companion Portal every port this Hub exposes This Machine Only or on the Private VPN, in one
   * request. `ExposureSyncService` calls it once per start, after its first sync the Portal answered.
   *
   * The registry is otherwise written only when such a port is created or changed. A port exposed
   * before the registry carried its kind and mode would never get them. A reinstall could not put it
   * back (#2131).
   *
   * Not a port being uninstalled. Its entry was removed before the uninstall began
   * (`beforePortExposeUninstall`) but its row goes only once the uninstall ends. Sent in between, it
   * was pinned again for good.
   */
  async syncAllPortalRegistryEntries(): Promise<void> {
    const org = await this.deviceRegistrationRepository.getFirstDeviceRegistration();
    if (!org?.id) {
      return;
    }

    const apps: AppFromDb[] = [];
    for (const app of await this.appsRepository.getApps()) {
      if (app.status === 'uninstalling' || !portExposeNeedsPortalRegistry(app.exposureMode) || !isRegistryPort(app.port)) {
        continue;
      }
      // A port named Hub before the refusal: its entry would land on the Hub's own row (CI-Portal#1091).
      if (app.appName && isHubReservedSubdomain(registryEntryFor(app).slug)) {
        continue;
      }
      if (await this.isPortExposeWorkload(app)) {
        apps.push(app);
      }
    }
    if (apps.length === 0) {
      return;
    }

    this.warnAboutRefusedEntries(
      await this.portalClient.postDeviceApplicationsRegistry({ organizationId: org.id, apps: apps.map((app) => registryEntryFor(app)) }),
    );
  }

  /**
   * Names each port Companion Portal answered for but did not keep. The Portal lists only what it kept,
   * so a reinstall can't put such a port back. Before this nothing on the Hub said so (#2553).
   */
  private warnAboutRefusedEntries(answer: Awaited<ReturnType<PortalClientService['postDeviceApplicationsRegistry']>> | undefined): Set<string> {
    const refusedNames = new Set<string>();
    for (const refusal of Array.isArray(answer?.refused) ? answer.refused : []) {
      // A malformed entry must not throw. The post itself succeeded, so a throw here would read as a failed sync.
      if (!refusal || typeof refusal !== 'object') {
        continue;
      }
      for (const value of [refusal.app, refusal.slug]) {
        if (typeof value === 'string' && value.trim() !== '') {
          refusedNames.add(value.trim().toLowerCase());
        }
      }
      const name = [refusal.app, refusal.slug].find((value) => typeof value === 'string' && value.trim() !== '') ?? 'unknown';
      const reason = typeof refusal.reason === 'string' && refusal.reason ? ` (${refusal.reason})` : '';
      // The Portal's message ends in its own full stop ("...Remove an app to publish another.").
      const message = typeof refusal.message === 'string' ? refusal.message.trim().replace(/\.+$/, '') : '';
      this.logger.warn(
        `[Portal] Companion Portal did not keep exposed port ${name}${reason}${message ? `: ${message}` : ''}. ` +
          'It is not in the list a reinstalled Hub restores from.',
      );
    }
    return refusedNames;
  }

  /**
   * Removes Companion Portal's entries for ports exposed This Machine Only or on the Private VPN that
   * this Hub does not have. Returns their names (#2134). `PairingAppRestoreService` calls it once
   * the restore after a pairing has settled, with the device's apps read from the Portal after it.
   *
   * ⚠ ONLY THE HUB CAN DO THIS. The tunnel sync releases every row of the device it does not name,
   * except the pinned ones the registry writes, so an entry for a port the restore could not bring back
   * stayed on the Portal's home page and held a public subdomain until the device was deleted.
   *
   * ⚠ NOT A ROW ANY APP HERE NAMES. The registry removes by slug. A public app that took the same
   * subdomain shares the row: the tunnel sync never clears `pinned`. An entry whose name or slug any app
   * here uses is left alone.
   *
   * `organizationId` is for a caller that read the registration before it began, so the request still
   * goes out once the row is gone. Without it the row is read here.
   */
  async releaseUnrestoredRegistryEntries(portalApps: ReadonlyArray<PortalDeviceApplication>, organizationId?: string): Promise<string[]> {
    const orgId = organizationId ?? (await this.deviceRegistrationRepository.getFirstDeviceRegistration())?.id;
    if (!orgId) {
      return [];
    }

    const heldNames = new Set<string>();
    for (const app of await this.appsRepository.getApps()) {
      heldNames.add(app.appName.toLowerCase());
      heldNames.add(`${app.appName}-${app.appStoreSlug}`.toLowerCase());
      if (app.localSubdomain) {
        heldNames.add(app.localSubdomain.toLowerCase());
      }
    }

    // Never the Hub's own row, which a port named Hub could leave pinned (CI-Portal#1091).
    const leftovers = portalApps.filter(
      (entry) =>
        entry.pinned === true &&
        isRegistryPort(entry.port) &&
        !isHubReservedSubdomain(entry.slug) &&
        !heldNames.has(entry.name.toLowerCase()) &&
        !heldNames.has(entry.slug.toLowerCase()),
    );
    if (leftovers.length === 0) {
      return [];
    }

    await this.portalClient.postDeviceApplicationsRegistry({
      organizationId: orgId,
      apps: leftovers.map((entry) => ({ name: entry.name, slug: entry.slug, port: entry.port, remove: true })),
    });

    return leftovers.map((entry) => entry.name);
  }

  private async createAppDirectories(appUrn: AppUrn): Promise<void> {
    const { appName, appStoreId } = extractAppUrn(appUrn);
    const { dataDir, appDataDir } = this.configService.get('directories');

    // App definitions live under dataDir/apps; runtime data uses the dedicated appDataDir mount
    // (/app-data), not dataDir/app-data (which is not writable / does not exist in the container).
    const appPath = path.join(dataDir, 'apps', appStoreId, appName);
    const dataPath = path.join(appDataDir, appStoreId, appName);

    const ok = await this.filesystem.createDirectories([appPath, dataPath]);
    if (!ok) {
      throw new Error(`Failed to create app directories at ${appPath} and ${dataPath}`);
    }
  }

  private async writePortExposeConfig(appUrn: AppUrn): Promise<void> {
    const { appName, appStoreId } = extractAppUrn(appUrn);
    const { dataDir } = this.configService.get('directories');
    const configPath = path.join(dataDir, 'apps', appStoreId, appName, 'docker-compose.json');
    const configContent = JSON.stringify({ schemaVersion: 2, services: [] }, null, 2);
    const ok = await this.filesystem.writeTextFile(configPath, configContent);
    if (!ok) {
      throw new Error(`Failed to write docker-compose config at ${configPath}`);
    }
  }

  private async updatePortExposeConfigJson(appUrn: AppUrn, upstreamPort: number): Promise<void> {
    const { appName, appStoreId } = extractAppUrn(appUrn);
    const { dataDir } = this.configService.get('directories');
    const infoPath = path.join(dataDir, 'apps', appStoreId, appName, 'config.json');

    const existing = await this.filesystem.readJsonFile<AppInfo>(infoPath);
    if (!existing) {
      throw new Error(`Failed to read app info at ${infoPath}`);
    }

    const updatedInfo = {
      ...existing,
      port: upstreamPort,
      upstreamPort,
      updated_at: Date.now(),
    } satisfies AppInfo;

    const ok = await this.filesystem.writeJsonFile(infoPath, updatedInfo);
    if (!ok) {
      throw new Error(`Failed to write app info at ${infoPath}`);
    }
  }

  private async createAppInfo(appUrn: AppUrn, name: string, upstreamPort: number): Promise<void> {
    const { appName, appStoreId } = extractAppUrn(appUrn);
    const { dataDir } = this.configService.get('directories');
    const infoPath = path.join(dataDir, 'apps', appStoreId, appName, 'config.json');

    const appInfo = {
      id: appName,
      name,
      urn: appUrn,
      available: true,
      port: upstreamPort,
      upstreamPort,
      kind: PORT_EXPOSE_KIND,
      categories: ['utilities'],
      description: `Port-exposed workload: ${name}`,
      short_desc: PORT_EXPOSE_DEFAULT_SHORT_DESC,
      replaces: [],
      author: 'User',
      source: '',
      website: '',
      exposable: true,
      no_gui: false,
      supported_architectures: ['amd64', 'arm64'],
      cihub_app_version: 1,
      version: '1.0.0',
      dynamic_config: false,
      deprecated: false,
      force_expose: false,
      generate_vapid_keys: false,
      form_fields: [],
      https: false,
      created_at: Date.now(),
      updated_at: Date.now(),
      force_pull: false,
      data_moves: [],
    } satisfies AppInfo;

    const descriptionPath = path.join(dataDir, 'apps', appStoreId, appName, 'metadata', 'description.md');
    // JSON.stringify produces a valid double-quoted YAML scalar, keeping the
    // frontmatter well-formed for free-form names (e.g. containing a colon).
    const descriptionContent = `---\nname: ${JSON.stringify(name)}\nshort_desc: ${PORT_EXPOSE_DEFAULT_SHORT_DESC}\nversion: 1.0.0\n---\n\n# ${name}\n\nThis workload is exposed via a host port on your Hub.\n`;

    const ok = await this.filesystem.writeJsonFile(infoPath, appInfo);
    if (!ok) {
      throw new Error(`Failed to write app info at ${infoPath}`);
    }

    const metadataDir = path.join(dataDir, 'apps', appStoreId, appName, 'metadata');
    await this.filesystem.createDirectory(metadataDir);
    await this.filesystem.writeTextFile(descriptionPath, descriptionContent);
  }

  private async cleanupAppDirectories(appUrn: AppUrn): Promise<void> {
    const { appName, appStoreId } = extractAppUrn(appUrn);
    const { dataDir, appDataDir } = this.configService.get('directories');
    const appPath = path.join(dataDir, 'apps', appStoreId, appName);
    const dataPath = path.join(appDataDir, appStoreId, appName);
    await Promise.all([this.filesystem.removeDirectory(appPath), this.filesystem.removeDirectory(dataPath)]);
  }
}

/**
 * Refuses the subdomain Companion Portal gives the Hub itself (CI-Portal#1091). The registry and the
 * tunnel sync both key the Portal's entry by this name, so a port called "Hub" landed on the Hub's
 * own entry and took its public address down.
 */
function assertNotHubSubdomain(subdomain: string, from: 'subdomain' | 'existing-name' = 'subdomain'): void {
  if (isHubReservedSubdomain(subdomain)) {
    throw new TranslatableError(
      from === 'existing-name' ? 'PORT_EXPOSE_NAME_RESERVED_FOR_HUB' : 'APP_SUBDOMAIN_RESERVED_FOR_HUB',
      { subdomain: sanitizeAppSubdomain(subdomain) },
      HttpStatus.BAD_REQUEST,
    );
  }
}

/**
 * Refuses a `hub-…` address as well as `hub` ({@link assertNotHubSubdomain}): the desktop app opens any `hub`
 * or `hub-…` host under the Hub's domains in its own window, with its IPC, as the Hub (`isHubHostLabel`).
 */
function assertNotHubHostLabel(label: string): void {
  if (isHubHostLabel(label)) {
    throw new TranslatableError('APP_INSTALL_FORM_ERROR_LOCAL_SUBDOMAIN_HUB', undefined, HttpStatus.BAD_REQUEST);
  }
}

export function portExposeNeedsPortalRegistry(exposureMode: string | null | undefined): boolean {
  return exposureMode === 'local' || exposureMode === 'tailscale';
}

/**
 * The registration what the registry holds belongs to. Another one is another device's list. A new
 * pairing writes a new row, so pairing back onto the same device after a factory reset (which may have
 * released every row) starts over too, and reads the Portal again.
 */
function registrationKey(org: { id: string; tunnelId?: string | null; createdAt?: string | null }): string {
  return `${org.id}/${org.tunnelId ?? ''}/${org.createdAt ?? ''}`;
}

/** A pairing's apps check stands, or the restore it started has not finished. */
async function registryHeldForPairing(): Promise<boolean> {
  if (await hasPairingAppCheck()) {
    return true;
  }
  return (await hasRestoreIntent()) && !(await readRehydrationState())?.completedAt;
}

/** A port the registry takes: it refuses the whole request over one outside 1 to 65535. */
function isRegistryPort(port: number | null | undefined): port is number {
  return typeof port === 'number' && Number.isInteger(port) && port >= 1 && port <= 65535;
}

type RegistryApp = Pick<AppFromDb, 'appName' | 'localSubdomain' | 'port' | 'publicDomain' | 'exposureMode'>;
type RegistryEntry = Parameters<PortalClientService['postDeviceApplicationsRegistry']>[0]['apps'][number];

/**
 * One app's registry entry. An upsert for a port exposed This Machine Only or on the Private VPN carries
 * its kind and mode, so Companion Portal can tell a reinstalled Hub to put it back there (#2131). A
 * removal names the row and nothing more.
 */
function registryEntryFor(app: RegistryApp, { withKind = true }: { withKind?: boolean } = {}): RegistryEntry {
  const exposureMode: RegistryEntry['exposureMode'] =
    withKind && (app.exposureMode === 'local' || app.exposureMode === 'tailscale') ? app.exposureMode : undefined;
  return {
    name: app.appName,
    slug: app.localSubdomain || app.appName,
    port: app.port ?? 0,
    publicDomain: app.publicDomain ?? undefined,
    ...(exposureMode ? { kind: PORT_EXPOSE_KIND, exposureMode } : {}),
  };
}

/** The entry that removes `app`'s row. */
function registryRemovalFor(app: RegistryApp): RegistryEntry {
  return { ...registryEntryFor(app, { withKind: false }), remove: true };
}

export function portExposePublishesCloudflare(exposureMode: string | null | undefined): boolean {
  return publishesCloudflarePublicRoute({ exposureMode: exposureMode as 'local' | 'cloudflare' | 'tailscale' });
}
