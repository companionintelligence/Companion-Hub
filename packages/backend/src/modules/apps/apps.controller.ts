import { castAppUrn } from '@/common/helpers/app-helpers';
// The class only, as a ModuleRef token: AppsModule does not import AppLifecycleModule.
import { AppOperationRegistry, type OperationCommand } from '../app-lifecycle/app-operation-registry';
import { Body, Controller, Get, Param, Patch, Post, Req, Res, UseGuards } from '@nestjs/common';
import type { Request, Response } from 'express';
import { ModuleRef } from '@nestjs/core';
import { MarketplaceWhoIsService } from '@/core/portal/marketplace-whois.service';
import { settingsReadAction } from '@/core/portal/local-app-reads';
import { AuthGuard } from '../auth/auth.guard';
import { GuestDashboardGuard } from '../auth/guest-dashboard.guard';
import { ObservabilityRead, ObservabilityReadGuard } from '../auth/observability-read.guard';
import { AppRuntimeMonitorService } from './app-runtime-monitor.service';
import { HUB_RUNTIME_URN } from './constants';
import { appStartingPageHeaders, appStartingPageStatus, renderAppStartingPage } from './app-starting-page';
import { AppStartingPageService } from './app-starting-page.service';
import { AppsReadService } from './apps-read.service';
import { AppsService } from './apps.service';
import { InferenceEnvStalenessService } from './inference-env-staleness.service';
import {
  AppDataListingDto,
  GetAppDto,
  GetComposeDiffDto,
  GetConfigDiffDto,
  GetRandomPortDto,
  GuestAppsDto,
  GuestVisibilityBodyDto,
  IgnoreAppVersionBodyDto,
  InstalledAppUrnsDto,
  MyAppsDto,
  UpdatesAvailableDto,
  pickGuestAppFields,
} from './dto/app.dto';
import { InstallQueueDto } from './dto/install-queue.dto';
import { AppRuntimeHealthDto, AppRuntimeMonitorDto } from './dto/runtime-health.dto';
import { ApiBody, ApiResponse } from '@nestjs/swagger';
import { buildMcpInstallSchema } from '@ci-hub/common/validation';
import type { AppUrn } from '@ci-hub/common/types';

@Controller('apps')
export class AppsController {
  constructor(
    private readonly appsReadService: AppsReadService,
    private readonly appsService: AppsService,
    private readonly runtimeMonitor: AppRuntimeMonitorService,
    private readonly moduleRef: ModuleRef,
    private readonly whois: MarketplaceWhoIsService,
    private readonly inferenceEnvStaleness: InferenceEnvStalenessService,
    private readonly appStartingPage: AppStartingPageService,
  ) {}

  @Get('installed')
  @UseGuards(AuthGuard)
  @ApiResponse({ type: MyAppsDto })
  async getInstalledApps(@Req() req: Request) {
    const installed = await this.appsReadService.getInstalledApps();
    const visible = await this.whois.filterSessionByView(req, installed, (item) => item.info?.urn, 'hub');
    return MyAppsDto.parse({ installed: visible }, { reportOnly: true });
  }

  /** Lightweight URN set for store "installed" badges — no FS/compose populate. */
  @Get('installed-urns')
  @UseGuards(AuthGuard)
  @ApiResponse({ type: InstalledAppUrnsDto })
  async getInstalledAppUrns(@Req() req: Request) {
    const urns = await this.appsReadService.getInstalledAppUrns();
    const visible = await this.whois.filterSessionByView(req, urns, (urn) => urn, 'hub');
    return InstalledAppUrnsDto.parse({ urns: visible }, { reportOnly: true });
  }

  /** Deferred update badge — not on the critical `/api/app-context` path. */
  @Get('updates-available')
  @UseGuards(AuthGuard)
  @ApiResponse({ type: UpdatesAvailableDto })
  async getUpdatesAvailable() {
    const updatesAvailable = await this.appsReadService.getUpdatesAvailableCached();
    return UpdatesAvailableDto.parse({ updatesAvailable }, { reportOnly: true });
  }

  /** Readable by a `qa:read` key: an install journey polls this until its app is running or has failed. */
  @Get('install-queue')
  @UseGuards(ObservabilityReadGuard)
  @ObservabilityRead()
  @ApiResponse({ type: InstallQueueDto })
  async getInstallQueue(@Req() req: Request) {
    const queue = await this.appsReadService.getInstallQueueState();
    // Names and URNs of apps somebody else is installing, on a route that sits
    // between two that already filter. `filterSessionByView` fails open on an
    // unresolved grant, so an outage still shows the queue.
    const entries = queue.active ? [queue.active, ...queue.queued] : queue.queued;
    const visible = new Set(await this.whois.filterSessionByView(req, entries, (entry) => entry.urn, 'hub'));
    return InstallQueueDto.parse(
      {
        active: queue.active && visible.has(queue.active) ? queue.active : null,
        queued: queue.queued.filter((entry) => visible.has(entry)),
      },
      { reportOnly: true },
    );
  }

  @Get('guest')
  @UseGuards(GuestDashboardGuard)
  @ApiResponse({ type: GuestAppsDto })
  async getGuestApps() {
    const guest = await this.appsReadService.getGuestDashboardApps();
    const installed = guest.map(({ app, info, metadata, publicUrl, hostPortOnNetwork, tailscaleServiceLabel }) => ({
      app: { ...pickGuestAppFields(app), publicUrl, hostPortOnNetwork, tailscaleServiceLabel },
      info,
      metadata,
    }));

    return GuestAppsDto.parse({ installed }, { reportOnly: true });
  }

  /**
   * The page Traefik shows instead of its bare 502 or 504 when an app does not answer
   * (CI-Hub#1764): "<app> is starting…", stopped, or not responding.
   *
   * No guard: Traefik's `ci-hub-app-starting` errors middleware fetches it with the visitor's own
   * request headers and `Host`, and nothing that proves a Hub sign-in. That is also why it shows
   * nothing beyond the app's name and status. Declared above `:urn`, which would otherwise take
   * `starting` for an app URN. Traefik answers the visitor with a 503, whatever status this sends.
   */
  @Get('starting')
  async getAppStartingPage(@Req() req: Request, @Res() res: Response) {
    const page = await this.appStartingPage.describe(req.headers.host);
    res.status(appStartingPageStatus(req.query.status)).set(appStartingPageHeaders(page)).type('html').send(renderAppStartingPage(page));
  }

  @Post('random-port')
  @UseGuards(AuthGuard)
  @ApiResponse({ type: GetRandomPortDto })
  async getRandomPort() {
    const port = await this.appsService.getRandomPort();
    return GetRandomPortDto.parse({ port }, { reportOnly: true });
  }

  /**
   * Every app's CPU, memory and containers, filtered to the apps this session may view, as
   * `GET /apps/installed` is. A member who sees two apps on Home sees the same two here, in the
   * snapshot and in every history sample. The Hub's own row ({@link HUB_RUNTIME_URN}) is not an app
   * anyone holds a grant on, so it stays for everyone.
   */
  @Get('resource-monitor')
  @UseGuards(AuthGuard)
  @ApiResponse({ type: AppRuntimeMonitorDto })
  async getResourceMonitor(@Req() req: Request) {
    const snapshot = await this.runtimeMonitor.getRuntimeMonitorSnapshot();
    const apps = await this.whois.filterSessionByView(req, snapshot.apps, (app) => (app.appUrn === HUB_RUNTIME_URN ? undefined : app.appUrn), 'hub');
    const visible = new Set(apps.map((app) => app.appUrn));
    const history = snapshot.history.map((sample) => ({ ...sample, apps: sample.apps.filter((app) => visible.has(app.appUrn)) }));
    return AppRuntimeMonitorDto.parse({ ...snapshot, apps, history }, { reportOnly: true });
  }

  /**
   * Readable by a `qa:read` key, for an app's install status — but without `app.config`.
   *
   * `config` is the form the operator filled in at install: admin passwords, provider API keys,
   * anything a manifest asks for. A test polling for `running` needs none of it, and a leaked test key
   * must not be a way to read every app's secrets, so it is removed for that principal rather than the
   * route being opened as it is. `failure` is left out for the same principal; see `mayReadFailure`.
   */
  @Get(':urn')
  @UseGuards(ObservabilityReadGuard)
  @ObservabilityRead()
  @ApiResponse({ type: GetAppDto })
  async getApp(@Param('urn') urn: string, @Req() req: Request) {
    const appUrn = castAppUrn(urn);
    await this.whois.assertSessionAction(req, appUrn, 'view');
    const res = await this.appsReadService.getApp(appUrn);
    const mcpExtras = await this.buildMcpExtras(appUrn, res.info);
    const app = req.hubPrincipal === 'qa-read' && res.app ? { ...res.app, config: undefined } : res.app;
    const failure = res.failure && (await this.mayReadFailure(req, appUrn)) ? res.failure : null;
    return GetAppDto.parse({ ...res, app, failure, operation: this.operationFor(appUrn), ...mcpExtras }, { reportOnly: true });
  }

  /**
   * A failure can quote the app's own log, so reading it takes what reading that log takes
   * (`settingsReadAction`). A member who may only see a custom app does not get it. A test key has no
   * more business reading it than `config`.
   */
  private async mayReadFailure(req: Request, appUrn: AppUrn): Promise<boolean> {
    if (req.hubPrincipal === 'qa-read') {
      return false;
    }
    const action = settingsReadAction(appUrn);
    // `getApp` has just asserted `view`.
    if (action === 'view') {
      return true;
    }
    return this.whois.assertSessionAction(req, appUrn, action).then(
      () => true,
      () => false,
    );
  }

  /** What the lifecycle has under way for the app, an install still in its checks included. */
  private operationFor(appUrn: AppUrn): { command: OperationCommand } | null {
    let registry: AppOperationRegistry | undefined;
    try {
      registry = this.moduleRef.get(AppOperationRegistry, { strict: false });
    } catch {
      return null;
    }

    const live = registry?.liveOperation(appUrn);
    if (live) {
      return { command: live.command };
    }

    return registry?.isInstallCallUnderWay(appUrn) ? { command: 'install' } : null;
  }

  private async buildMcpExtras(appUrn: AppUrn, info: { mcp?: unknown }) {
    if (!info.mcp) {
      return { mcpInstallSchema: null, mcpRuntime: null };
    }
    // Lazy ModuleRef + dynamic import avoids AppsModule → McpModule Nest import.
    let mcpRuntime: unknown = null;
    try {
      const { McpProbeService } = await import('../mcp/mcp-probe.service');
      const probe = this.moduleRef.get(McpProbeService, { strict: false });
      mcpRuntime = probe?.getCached(appUrn) ?? null;
    } catch {
      mcpRuntime = null;
    }
    return {
      mcpInstallSchema: buildMcpInstallSchema(info as Parameters<typeof buildMcpInstallSchema>[0]),
      mcpRuntime,
    };
  }

  /** Read-only file inventory for the web "Open data folder" dialog. */
  @Get(':urn/data-files')
  @UseGuards(AuthGuard)
  @ApiResponse({ type: AppDataListingDto })
  async getAppDataListing(@Param('urn') urn: string, @Req() req: Request) {
    const appUrn = castAppUrn(urn);
    // Every other `:urn` route on this controller asserts the operator's grant over
    // the named app; this one listed any app's data tree on the AuthGuard alone.
    await this.whois.assertSessionAction(req, appUrn, 'view');
    const res = await this.appsReadService.getAppDataListing(appUrn);
    return AppDataListingDto.parse(res, { reportOnly: true });
  }

  @Get(':urn/compose-diff')
  @UseGuards(AuthGuard)
  @ApiResponse({ type: GetComposeDiffDto })
  async getAppComposeDiff(@Param('urn') urn: string, @Req() req: Request) {
    const appUrn = castAppUrn(urn);
    // A custom app's compose holds its env values, which are its owner's and admins' (`settingsReadAction`).
    await this.whois.assertSessionAction(req, appUrn, settingsReadAction(appUrn));
    const res = await this.appsReadService.getAppComposeDiff(appUrn);
    return GetComposeDiffDto.parse(res, { reportOnly: true });
  }

  @Get(':urn/config-diff')
  @UseGuards(AuthGuard)
  @ApiResponse({ type: GetConfigDiffDto })
  async getAppConfigDiff(@Param('urn') urn: string, @Req() req: Request) {
    const appUrn = castAppUrn(urn);
    await this.whois.assertSessionAction(req, appUrn, 'view');
    const res = await this.appsReadService.getAppConfigDiff(appUrn);
    return GetConfigDiffDto.parse(res, { reportOnly: true });
  }

  @Patch(':urn/ignore-version')
  @UseGuards(AuthGuard)
  // The route took no body until the page named the release it showed; a bodyless call still skips.
  @ApiBody({ type: IgnoreAppVersionBodyDto, required: false })
  async ignoreAppVersion(@Param('urn') urn: string, @Req() req: Request, @Body() body: IgnoreAppVersionBodyDto = {}) {
    const appUrn = castAppUrn(urn);
    // Writes app state: suppressing an update notice is a configuration choice
    // about somebody else's app.
    await this.whois.assertSessionAction(req, appUrn, 'configure');
    return this.appsService.ignoreAppVersion(appUrn, body);
  }

  @Patch(':urn/unignore-version')
  @UseGuards(AuthGuard)
  async unignoreAppVersion(@Param('urn') urn: string, @Req() req: Request) {
    const appUrn = castAppUrn(urn);
    await this.whois.assertSessionAction(req, appUrn, 'configure');
    return this.appsService.unignoreAppVersion(appUrn);
  }

  @Patch(':urn/guest-visibility')
  @UseGuards(AuthGuard)
  async setGuestVisibility(@Param('urn') urn: string, @Body() body: GuestVisibilityBodyDto, @Req() req: Request) {
    const appUrn = castAppUrn(urn);
    // The same grant as the app's Settings dialog, where this switch also lives.
    await this.whois.assertSessionAction(req, appUrn, 'configure');
    return this.appsService.setGuestVisibility(appUrn, body.visible);
  }

  /**
   * Whether the app's inference config is out of date: `stale: true` when regenerating it now would
   * change its routing (direct vs pool), its chat model, or any other inference key. Read-only — it
   * never regenerates, restarts, or starts a model pull.
   */
  @Get(':urn/inference-env')
  @UseGuards(AuthGuard)
  async getInferenceEnvStaleness(@Param('urn') urn: string, @Req() req: Request) {
    const appUrn = castAppUrn(urn);
    await this.whois.assertSessionAction(req, appUrn, 'view');
    return this.inferenceEnvStaleness.check(appUrn);
  }

  @Get(':urn/check-availability')
  @UseGuards(AuthGuard)
  async checkAvailability(@Param('urn') urn: string, @Req() req: Request) {
    const appUrn = castAppUrn(urn);
    await this.whois.assertSessionAction(req, appUrn, 'view');
    return this.appsService.checkAppAvailability(appUrn);
  }

  @Get(':urn/runtime-health')
  @UseGuards(AuthGuard)
  @ApiResponse({ type: AppRuntimeHealthDto })
  async getRuntimeHealth(@Param('urn') urn: string, @Req() req: Request) {
    const appUrn = castAppUrn(urn);
    await this.whois.assertSessionAction(req, appUrn, 'view');
    const snapshot = await this.runtimeMonitor.getAppRuntimeHealth(appUrn);
    return AppRuntimeHealthDto.parse(snapshot, { reportOnly: true });
  }

  @Post(':urn/resolve-availability')
  @UseGuards(AuthGuard)
  async resolveAvailability(@Param('urn') urn: string, @Req() req: Request) {
    const appUrn = castAppUrn(urn);
    await this.whois.assertSessionAction(req, appUrn, 'configure');
    return this.appsService.resolveAppAvailability(appUrn);
  }
}
