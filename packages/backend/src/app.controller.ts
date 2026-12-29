import { resolveAppDataHostRoot } from '@/common/helpers/app-data-path.helper';
import { resolveHubLocalDomainRoot, resolveHubPublicDomainRoot } from '@/common/helpers/hub-origin';
import { isTailscaleServeEnabled } from '@/common/helpers/private-vpn';
import { ConfigurationService } from '@/core/config/configuration.service';
import { UserRepository } from '@/modules/user/user.repository';
import { Body, Controller, Get, Patch, Query, Req, UseGuards } from '@nestjs/common';
import type { Request } from 'express';
import { AcknowledgeWelcomeBody, AppContextDto, HubAccessDto, UserSettingsBody, UserContextDto, appContextSettings } from './app.dto';
import { AppService } from './app.service';
import { AppsReadService } from './modules/apps/apps-read.service';
import { AuthGuard } from './modules/auth/auth.guard';
import { DID_AUTH_FLAG } from './modules/auth/did-auth.service';
import { KERI_OOBI_FLAG } from './modules/auth/keri-oobi.guard';
import { HubManagerGuard } from './modules/auth/hub-manager.guard';
import { SESSION_REFRESH_AFTER_SECONDS, SESSION_TTL_SECONDS, SessionManager } from './modules/auth/session.manager';
import { isCloudFallbackAllowed } from './modules/inference/cloud-fallback.service';
import { RegistrationService } from '@/modules/registration/registration.service';
import type { UserDto } from './modules/user/dto/user.dto';
import { ApiOperation, ApiResponse } from '@nestjs/swagger';
import { LoggerService } from '@/core/logger/logger.service';
import { runningHubVersion } from '@/core/build-info/hub-build-info';
import { TranslatableError } from '@/common/error/translatable-error';
import { CloudflareClientService } from './modules/cloudflare/cloudflare-client.service';
import { TailscaleService } from './modules/tailscale/tailscale.service';
import { AppStoreService } from './modules/app-stores/app-store.service';
import { MarketplaceService } from './modules/marketplace/marketplace.service';
import { buildTailscaleNodeFqdn } from '@ci-hub/common/types';
import { AiAppInferenceRefreshService, changedInferenceEnvSettings } from './modules/app-lifecycle/ai-app-inference-refresh.service';
import { MarketplaceWhoIsService } from './core/portal/marketplace-whois.service';

@Controller()
export class AppController {
  constructor(
    private readonly appService: AppService,
    private readonly userRepository: UserRepository,
    private readonly configuration: ConfigurationService,
    private readonly appsReadService: AppsReadService,
    private readonly logger: LoggerService,
    private readonly registrationService: RegistrationService,
    private readonly cloudflareClientService: CloudflareClientService,
    private readonly tailscaleService: TailscaleService,
    private readonly appStoreService: AppStoreService,
    private readonly sessionManager: SessionManager,
    private readonly inferenceRefresh: AiAppInferenceRefreshService,
    private readonly whois: MarketplaceWhoIsService,
    private readonly marketplaceService: MarketplaceService,
  ) {}

  private getSessionMetadata(req: Request): { sessionExpiresAt?: number; sessionRefreshRecommendedAt?: number } {
    if (!req.user) {
      return {};
    }

    const sessionId = req.hubSessionId;
    if (!sessionId) {
      return {};
    }

    const sessionExpiresAt = this.sessionManager.getSessionExpiresAt(sessionId);
    if (!sessionExpiresAt) {
      return {};
    }

    return {
      sessionExpiresAt,
      sessionRefreshRecommendedAt: sessionExpiresAt - (SESSION_TTL_SECONDS - SESSION_REFRESH_AFTER_SECONDS) * 1000,
    };
  }

  private getProtocolPolicyFlags(req: Request): {
    didAuthEnabled: boolean;
    keriOobiEnabled?: boolean;
    allowCloudFallback?: boolean;
  } {
    const didAuthEnabled = process.env[DID_AUTH_FLAG] === 'true';
    if (!req.user) {
      return { didAuthEnabled };
    }

    return {
      didAuthEnabled,
      keriOobiEnabled: process.env[KERI_OOBI_FLAG] === 'true',
      allowCloudFallback: isCloudFallbackAllowed(),
    };
  }

  @Get('/user-context')
  @ApiResponse({ type: UserContextDto })
  async userContext(@Req() req: Request) {
    const configuredLocalDomain = this.configuration.get('localDomain');
    const configuredDomain = this.configuration.get('domain') ?? '';

    // Default values to use if anything fails
    const defaults = {
      isLoggedIn: false,
      isConfigured: false,
      isGuestDashboardEnabled: false,
      isPasswordResetDisabled: true,
      allowErrorMonitoring: false,
      themeColor: 'blue',
      localDomain: configuredLocalDomain,
      domain: configuredDomain,
      sslPort: 443,
      version: {
        current: '0.0.0',
        latest: '0.0.0',
        body: '',
        releases: [] as { version: string; body: string }[],
      },
    };

    try {
      // Try to get user settings
      // biome-ignore lint/suspicious/noExplicitAny: Configuration service returns untyped data
      let userSettings: any;
      try {
        userSettings = this.configuration.get('userSettings');
      } catch (error) {
        this.logger.error('Failed to get userSettings:', error);
        userSettings = {};
      }

      const { guestDashboard, disablePasswordReset, themeColor, allowErrorMonitoring } = userSettings || {};

      // Ensure required fields have defaults (prefer resolved config over hardcoded fallbacks)
      const localDomain = resolveHubLocalDomainRoot({ localDomain: configuredLocalDomain, userSettings });
      const domain = resolveHubPublicDomainRoot({ domain: configuredDomain, userSettings });
      const sslPort = userSettings?.sslPort ?? defaults.sslPort;

      // Version latest is refreshed in the background — never block bootstrap on Companion Portal.
      const version = this.appService.peekLocalVersion();
      this.appService.refreshVersionInBackground();

      // Get operator with error handling (database might not be ready)
      let operator = null;
      try {
        operator = await this.userRepository.getFirstOperator();
      } catch (error) {
        // Database might not be ready yet, return null
        this.logger.error('Failed to get first operator:', error);
      }

      const contextData = {
        isLoggedIn: Boolean(req.user),
        isConfigured: Boolean(operator),
        isGuestDashboardEnabled: guestDashboard ?? defaults.isGuestDashboardEnabled,
        isPasswordResetDisabled: disablePasswordReset ?? defaults.isPasswordResetDisabled,
        allowErrorMonitoring: allowErrorMonitoring ?? defaults.allowErrorMonitoring,
        themeColor: themeColor || defaults.themeColor,
        version,
        localDomain,
        domain,
        sslPort,
        ...this.getSessionMetadata(req),
        ...this.getProtocolPolicyFlags(req),
      };

      // Try to parse with validation, but don't fail if it doesn't match
      try {
        return UserContextDto.parse(contextData, { reportOnly: true });
      } catch (parseError) {
        this.logger.error('Failed to parse UserContextDto, returning raw data:', parseError);
        // Return the data anyway - the frontend can handle it
        return contextData;
      }
    } catch (error) {
      // If everything fails, return minimal context to allow app to load
      this.logger.error('Error in userContext endpoint:', error);

      // Try to get minimal config, but don't fail if it doesn't work
      let currentVersion = defaults.version.current;
      // biome-ignore lint/suspicious/noExplicitAny: Fallback object
      let defaultSettings: any = {};

      try {
        const config = this.configuration.getConfig();
        currentVersion = runningHubVersion(config.version) || defaults.version.current;
      } catch (configError) {
        this.logger.error('Failed to get config:', configError);
      }

      try {
        defaultSettings = this.configuration.get('userSettings') || {};
      } catch (settingsError) {
        this.logger.error('Failed to get userSettings:', settingsError);
      }

      const fallbackData = {
        isLoggedIn: Boolean(req.user),
        isConfigured: false,
        isGuestDashboardEnabled: defaultSettings?.guestDashboard ?? defaults.isGuestDashboardEnabled,
        isPasswordResetDisabled: defaultSettings?.disablePasswordReset ?? defaults.isPasswordResetDisabled,
        allowErrorMonitoring: defaultSettings?.allowErrorMonitoring ?? defaults.allowErrorMonitoring,
        themeColor: defaultSettings?.themeColor || defaults.themeColor,
        version: {
          current: currentVersion,
          latest: currentVersion,
          body: '',
          releases: [],
        },
        localDomain: resolveHubLocalDomainRoot({ localDomain: configuredLocalDomain, userSettings: defaultSettings }),
        domain: resolveHubPublicDomainRoot({ domain: configuredDomain, userSettings: defaultSettings }),
        sslPort: defaultSettings?.sslPort ?? defaults.sslPort,
        ...this.getSessionMetadata(req),
        ...this.getProtocolPolicyFlags(req),
      };

      // Try to parse, but return raw data if parsing fails
      try {
        return UserContextDto.parse(fallbackData, { reportOnly: true });
      } catch (parseError) {
        this.logger.error('Failed to parse fallback UserContextDto, returning raw data:', parseError);
        return fallbackData;
      }
    }
  }

  @Get('store/alternatives')
  @ApiOperation({ summary: 'Open-source app alternatives catalog (proxied from CI Cloud)' })
  @ApiResponse({ status: 200, description: 'Alternatives JSON' })
  @ApiResponse({ status: 503, description: 'CI Cloud unreachable or CI_CLOUD_URL not set' })
  async getStoreAlternatives() {
    return this.marketplaceService.getStoreAlternatives();
  }

  @Get('store/listings')
  @ApiOperation({ summary: 'App store listings (proxied from CI Cloud)' })
  @ApiResponse({ status: 200, description: 'Store apps JSON array' })
  @ApiResponse({ status: 503, description: 'CI Cloud unreachable or CI_CLOUD_URL not set' })
  async getStoreListings(
    @Query('tags') tags?: string,
    @Query('sort') sort?: 'newest' | 'trending',
    @Query('category') category?: string,
    @Query('q') q?: string,
  ) {
    return this.appStoreService.fetchCiCloudStoreListings({ tags, sort, category, q });
  }

  @Get('store/featured-bundle')
  @ApiOperation({ summary: 'Featured store sections in one response (firstParty, featured, trending, newest)' })
  @ApiResponse({ status: 200, description: 'Bundled store listing sections' })
  @ApiResponse({ status: 503, description: 'CI Cloud unreachable or CI_CLOUD_URL not set' })
  async getStoreFeaturedBundle() {
    return this.appStoreService.fetchFeaturedBundle();
  }

  /**
   * Authenticated shell context.
   *
   * Expected Hub API budget for cold `/store` after paint work (PR1–PR2):
   * 1. root bootstrap: registration + user-context (skipped on warm nav via shouldRevalidate)
   * 2. GET /api/app-context — light (cached version TTL; updatesAvailable peek/0, not FS walk)
   * 3. GET /api/apps/installed-urns — DB-only badge set
   * 4. GET /api/store/featured-bundle — one round-trip for four sections
   * Deferred (after paint): GET /api/apps/updates-available
   * AuthMiddleware session-user cache (PR3) keeps per-request DB user lookups cheap under fan-out.
   */
  @Get('/app-context')
  @UseGuards(AuthGuard)
  @ApiResponse({ type: AppContextDto })
  async appContext(@Req() req: Request) {
    const { userSettings, isProduction, rootFolderHost, architecture } = this.configuration.getConfig();

    // Resolve the host path of the root app-data folder so the desktop app can
    // open it in the OS file explorer. Best-effort: never fail the context over it.
    let appDataRootHostPath: string | null = null;
    try {
      appDataRootHostPath = resolveAppDataHostRoot({
        // Mirror the precedence used during compose generation (app.helpers.ts):
        // CI_HUB_APP_DATA_PATH env override → userSettings.appDataPath → ROOT_FOLDER_HOST.
        ciHubAppDataPath: process.env.CI_HUB_APP_DATA_PATH,
        appDataPath: userSettings.appDataPath,
        rootFolderHost,
      });
    } catch (error) {
      this.logger.warn(`Could not resolve app data root host path: ${error}`);
    }

    // Parallelize independent async calls. Update count is deferred: use cached/0
    // here and let GET /api/apps/updates-available fill the badge after paint.
    const [version, org, tailscaleStatus] = await Promise.all([
      this.appService.getVersion(),
      this.registrationService.getDeviceRegistrationInfo(),
      this.tailscaleService.getStatus().catch(() => ({
        installed: false,
        connected: false,
        hostname: null,
        nodeFqdn: null,
        tailnet: null,
        supportsServices: false,
        httpsAvailable: false,
      })),
    ]);

    const updatesAvailableCount = this.appsReadService.peekUpdatesAvailableCached();

    // Extract slug from domain
    const orgSlug = org?.slug;
    const orgLabel = org?.name;
    const deviceSlug = org?.hubSubdomain?.replace(/^hub-/, '').replace(new RegExp(`-${orgSlug}$`), '') || '';

    // Check service availability
    const cloudflareAvailable = Boolean(this.cloudflareClientService.getTunnelToken());
    // A Hub whose operator turned Tailscale Serve off publishes no app on the tailnet, so offering
    // Private VPN there would install apps that stay "Pending" for good.
    const tailscaleAvailable = tailscaleStatus.installed && tailscaleStatus.connected && isTailscaleServeEnabled();
    const tailscaleNodeFqdn = tailscaleAvailable
      ? tailscaleStatus.nodeFqdn || buildTailscaleNodeFqdn(tailscaleStatus.hostname, tailscaleStatus.tailnet)
      : null;

    // Every step of the device wizard changes the whole Hub, which the Hub refuses a member. A member who
    // signs in before the owner finishes it goes to the Hub instead, like a later operator whose wizard ran.
    const user = req.user as UserDto;
    const skipsWizard = Boolean(user) && !user.hasCompletedOnboarding && !(await this.whois.hubManageHint(req));

    return AppContextDto.parse(
      {
        version,
        userSettings: {
          ...appContextSettings(userSettings),
          ciHubOrganizationSlug: orgSlug,
          ciHubOrganizationLabel: orgLabel,
          ciHubDeviceSlug: deviceSlug,
          ciHubHubSubdomain: org?.hubSubdomain ?? undefined,
        },
        appDataRootHostPath,
        architecture,
        user: skipsWizard ? { ...user, hasCompletedOnboarding: true } : user,
        apps: [],
        updatesAvailable: updatesAvailableCount,
        isProduction,
        cloudflareAvailable,
        tailscaleAvailable,
        tailscaleNodeFqdn,
        tailscaleSupportsServices: Boolean(tailscaleStatus.supportsServices),
        tailscaleHttpsEnabled: Boolean(tailscaleStatus.httpsAvailable),
      },
      { reportOnly: true },
    );
  }

  /**
   * Whether the signed-in person may change what applies to the whole Hub, so the UI offers those
   * controls and the Logs tab only to someone who may use them. It answers from the role stored at
   * sign-in (`hubManageHint`); every Hub-wide route asks the Portal fresh and decides.
   */
  @Get('/hub-access')
  @UseGuards(AuthGuard)
  @ApiResponse({ type: HubAccessDto })
  async hubAccess(@Req() req: Request) {
    return HubAccessDto.parse({ manageHub: await this.whois.hubManageHint(req) }, { reportOnly: true });
  }

  @Patch('/user-settings')
  @UseGuards(AuthGuard, HubManagerGuard)
  async updateUserSettings(@Body() body: UserSettingsBody) {
    // Read before the write: `setUserSettings` replaces the object, so this keeps the old values.
    const before = this.configuration.get('userSettings');
    await this.configuration.setUserSettings(body);
    // The same inference preferences are writable through PATCH /api/inference/preferences, which
    // refreshes AI apps; this route used to leave them on the old model until their next restart.
    const inferenceKeys = changedInferenceEnvSettings(before, body);
    if (inferenceKeys.length > 0) {
      this.inferenceRefresh.requestRefresh(`settings changed: ${inferenceKeys.join(', ')}`);
    }
  }

  @Patch('/user-advanced-mode')
  @UseGuards(AuthGuard)
  async updateAdvancedMode(@Req() req: Request, @Body() body: { advancedMode: boolean }) {
    if (!req.user) {
      throw new TranslatableError('SYSTEM_ERROR_YOU_MUST_BE_LOGGED_IN');
    }

    await this.userRepository.updateUser(req.user.id, { advancedMode: Boolean(body.advancedMode) });
  }

  @Patch('/acknowledge-welcome')
  @UseGuards(AuthGuard, HubManagerGuard)
  async acknowledgeWelcome(@Req() req: Request, @Body() body: AcknowledgeWelcomeBody) {
    if (!req.user) {
      return;
    }

    await this.userRepository.markApplianceOnboardingComplete();

    if (this.configuration.get('demoMode')) {
      return;
    }

    await this.configuration.setUserSettings({ allowErrorMonitoring: body.allowErrorMonitoring });
  }

  @Patch('/complete-onboarding')
  @UseGuards(AuthGuard)
  async completeOnboarding(@Req() req: Request) {
    if (!req.user) {
      return;
    }
    await this.userRepository.markApplianceOnboardingComplete();
  }

  /** Re-arm the first-time setup wizard so the user can run it again from Settings. */
  @Patch('/restart-onboarding')
  @UseGuards(AuthGuard)
  async restartOnboarding(@Req() req: Request) {
    if (!req.user) {
      return;
    }
    await this.userRepository.updateUser(req.user.id, { hasCompletedOnboarding: false });
  }
}
