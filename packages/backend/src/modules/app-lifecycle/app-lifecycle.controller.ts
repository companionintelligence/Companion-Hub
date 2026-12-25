import { TranslatableError } from '@/common/error/translatable-error';
import { castAppUrn } from '@/common/helpers/app-helpers';
import { Body, Controller, Delete, Get, HttpStatus, Param, Patch, Post, Put, Req, UseGuards } from '@nestjs/common';
import type { Request } from 'express';
import { REHYDRATE_CATALOG_DOWNLOADING, type McpAccessChoice } from '@ci-hub/common/types';
import { MarketplaceWhoIsService } from '@/core/portal/marketplace-whois.service';
import { AuthGuard } from '../auth/auth.guard';
import { HubManagerGuard } from '../auth/hub-manager.guard';
import { assertMayGrantFullCapability } from '../api-keys/may-grant-full';
import { LoggerService } from '@/core/logger/logger.service';
import { AppLifecycleService } from './app-lifecycle.service';
import { HubAccessService } from './hub-access.service';
import { AppRehydrationService } from './app-rehydration.service';
import { CatalogStillDownloadingError } from './app-rehydration';
import { PairingAppRestoreService } from './pairing-app-restore.service';
import {
  AcknowledgeRestoreResponseDto,
  AppFormBody,
  CancelOperationBody,
  CancelOperationResponseDto,
  DataInUseBody,
  DataInUseResponseDto,
  LifecycleRequestDto,
  McpAccessBody,
  RehydrateStatusDto,
  ResetAppBody,
  UninstallAppBody,
  UpdateAppBody,
  ValidateConfigResultDto,
} from './dto/app-lifecycle.dto';
import { ApiBody, ApiResponse } from '@nestjs/swagger';

interface RehydrateBody {
  force?: boolean;
  source?: 'restore';
}

@UseGuards(AuthGuard)
@Controller('app-lifecycle')
export class AppLifecycleController {
  constructor(
    private readonly appLifecycleService: AppLifecycleService,
    private readonly appRehydrationService: AppRehydrationService,
    private readonly hubAccessService: HubAccessService,
    private readonly whois: MarketplaceWhoIsService,
    private readonly pairingAppRestore: PairingAppRestoreService,
    private readonly logger: LoggerService,
  ) {}

  @Get('rehydrate/plan')
  async getRehydratePlan() {
    return this.appRehydrationService.buildPlan();
  }

  /**
   * What the next sign-in should open, from the Hub's own record of this pairing's restore rather than
   * anything a browser kept. `noticePending` is only for someone who may manage the Hub: a member is
   * not offered the setup wizard either (`AppController.getAppContext`) and may not acknowledge.
   */
  @Get('rehydrate/status')
  @ApiResponse({ type: RehydrateStatusDto })
  async getRehydrateStatus(@Req() req: Request) {
    const { state, summary, ...status } = await this.appRehydrationService.getRestoreStatus(() => this.whois.hubManageHint(req));

    if (status.checking) {
      // Someone is waiting on the answer, so ask now rather than at the next 15 s pass. The service
      // spaces these out, so a page polling this does not ask the Portal on every poll.
      this.pairingAppRestore.requestCheck();
    }

    return RehydrateStatusDto.parse({ ...status, ...(state ? { state } : {}), ...(summary ? { summary } : {}) }, { reportOnly: true });
  }

  /**
   * The person who saw this pairing's restore moves on. The next sign-in opens the Hub.
   *
   * ⚠ IT ASKS THE ROLE STORED AT SIGN-IN, AS `noticePending` DOES. The status route decides from
   * `hubManageHint` who the restore page holds, so the same person must be able to let go of it.
   * `HubManagerGuard` asks the Portal again: with the Portal unreachable the page could then neither be
   * acknowledged nor left. Every Continue went to Home and straight back.
   */
  @Post('rehydrate/acknowledge')
  @ApiResponse({ type: AcknowledgeRestoreResponseDto })
  async acknowledgeRestore(@Req() req: Request) {
    if (!(await this.whois.hubManageHint(req))) {
      throw new TranslatableError('HUB_MANAGE_ROLE_REQUIRED', {}, HttpStatus.FORBIDDEN);
    }
    await this.appRehydrationService.acknowledgeRestore();
    return AcknowledgeRestoreResponseDto.parse({ success: true }, { reportOnly: true });
  }

  /**
   * ⚠ A CATALOG STILL DOWNLOADING IS NOT A FAILED RESTORE. The restore waits a minute for the download
   * (`CATALOG_DOWNLOAD_WAIT_MS`) and gives up for this pass if it is still going. The restore after
   * pairing tries again at its next pass. Passed on as an error, it read "App restore failed" on the
   * restore page while the Hub restored the apps seconds later. So it is answered with a code. The page
   * then waits for the Hub's own restore to finish. It does not ask for another run: one it started
   * would install as the person on the page, not as the Hub.
   */
  @Post('rehydrate')
  async executeRehydrate(@Body() body: RehydrateBody, @Req() req: Request) {
    try {
      return await this.appRehydrationService.executeRehydrate({
        force: body.force,
        source: body.source,
        operatorUserId: req.user?.id,
        actor: this.whois.lifecycleActor(req, 'install'),
      });
    } catch (error) {
      if (error instanceof CatalogStillDownloadingError) {
        return { success: false, code: REHYDRATE_CATALOG_DOWNLOADING, message: error.message };
      }
      throw error;
    }
  }

  /** Hub-provisioned trust material held by this app (managed key prefix, forward-auth state). */
  @Get(':urn/hub-access')
  async getHubAccess(@Param('urn') urn: string, @Req() req: Request) {
    const appUrn = castAppUrn(urn);
    await this.whois.assertSessionAction(req, appUrn, 'view');
    return this.hubAccessService.getStatus(appUrn);
  }

  /** Rotate the app's Hub trust material: revoke + clear, then restart to re-provision fresh values. */
  @Post(':urn/hub-access/rotate')
  async rotateHubAccess(@Param('urn') urn: string, @Req() req: Request) {
    const appUrn = castAppUrn(urn);
    /*
     * ⚠ THIS ROTATES AN APP'S CREDENTIALS. Every install/start/stop verb beside
     * it asserts a grant and this asserted nothing, so a caller with no standing
     * over an app could revoke its managed key and forward-auth state — and the
     * app stays broken until it is restarted and re-provisioned.
     */
    await this.whois.assertSessionAction(req, appUrn, 'configure');
    return this.hubAccessService.rotate(appUrn);
  }

  /**
   * Answer an app's request for the Hub's MCP tools (`hub_integration.mcp_client`): `none`, or the
   * level its own MCP key reaches the apps beside it at.
   *
   * ⚠ A PERSON ANSWERS THIS, NEVER A KEY. The key it grants reaches other apps, so it takes what minting
   * any key takes (`HubManagerGuard`, a person's session), `configure` on this app, and for `full` an
   * organization owner or admin, as raising any key to `full` does. An app's own key may change its own
   * app, which is why this is a route of its own and not a field of the settings it could save.
   */
  /**
   * An installer granting the app's MCP key access needs what `PUT :urn/hub-access/mcp` needs: the right
   * to manage the Hub, and for `full` an organization owner or admin. Refusing (`none`) needs nothing more.
   */
  private async assertMayGrantMcpAccess(req: Request, access: McpAccessChoice | undefined): Promise<void> {
    if (access === undefined || access === 'none') {
      return;
    }
    await this.whois.assertSessionMayManageHub(req);
    if (access === 'full') {
      await assertMayGrantFullCapability(req, this.whois, this.logger);
    }
  }

  @Put(':urn/hub-access/mcp')
  @UseGuards(HubManagerGuard)
  async setMcpAccess(@Param('urn') urn: string, @Body() body: McpAccessBody, @Req() req: Request) {
    const appUrn = castAppUrn(urn);
    await this.whois.assertSessionAction(req, appUrn, 'configure');
    if (body.access === 'full') {
      await assertMayGrantFullCapability(req, this.whois, this.logger);
    }
    return this.hubAccessService.setMcpAccess(appUrn, body.access);
  }

  @Post(':urn/install')
  @ApiResponse({ type: LifecycleRequestDto })
  async installApp(@Param('urn') urn: string, @Body() body: AppFormBody, @Req() req: Request) {
    const appUrn = castAppUrn(urn);
    // No `assertSessionAction` here: `installApp` asks the same question of the same actor before it
    // does anything else, and asking twice cost an install a second WhoIs round trip to the Portal.
    await this.assertMayGrantMcpAccess(req, body.mcpAccess);
    const res = await this.appLifecycleService.installApp({ appUrn, form: body, actor: this.whois.lifecycleActor(req, 'install') });
    return LifecycleRequestDto.parse(res, { reportOnly: true });
  }

  @Post(':urn/validate-config')
  @ApiResponse({ type: ValidateConfigResultDto })
  async validateConfig(@Param('urn') urn: string, @Body() body: AppFormBody, @Req() req: Request) {
    const appUrn = castAppUrn(urn);
    await this.whois.assertSessionAction(req, appUrn, 'configure');
    const res = await this.appLifecycleService.validateAppConfig(appUrn, body);
    return ValidateConfigResultDto.parse(res, { reportOnly: true });
  }

  /**
   * Dry-run preview of `POST :urn/install`: the same guard checks, none of the mutation. Lets a
   * caller (UI pre-flight, future CLI `--dry-run`) show what would happen before committing.
   */
  @Post(':urn/install/plan')
  async planInstall(@Param('urn') urn: string, @Body() body: AppFormBody, @Req() req: Request) {
    const appUrn = castAppUrn(urn);
    await this.whois.assertSessionAction(req, appUrn, 'install');
    return this.appLifecycleService.buildInstallPlan(appUrn, body);
  }

  @Post(':urn/start')
  @ApiResponse({ type: LifecycleRequestDto })
  async startApp(@Param('urn') urn: string, @Req() req: Request) {
    const appUrn = castAppUrn(urn);
    await this.whois.assertSessionAction(req, appUrn, 'start');
    const res = await this.appLifecycleService.startApp({ appUrn, actor: this.whois.lifecycleActor(req, 'start') });
    return LifecycleRequestDto.parse(res, { reportOnly: true });
  }

  @Post(':urn/stop')
  @ApiResponse({ type: LifecycleRequestDto })
  async stopApp(@Param('urn') urn: string, @Req() req: Request) {
    const appUrn = castAppUrn(urn);
    await this.whois.assertSessionAction(req, appUrn, 'stop');
    const res = await this.appLifecycleService.stopApp({ appUrn, actor: this.whois.lifecycleActor(req, 'stop') });
    return LifecycleRequestDto.parse(res, { reportOnly: true });
  }

  @Post(':urn/force-stop')
  @ApiResponse({ type: LifecycleRequestDto })
  async forceStopApp(@Param('urn') urn: string, @Req() req: Request) {
    const appUrn = castAppUrn(urn);
    await this.whois.assertSessionAction(req, appUrn, 'stop');
    const res = await this.appLifecycleService.forceStopApp({ appUrn });
    return LifecycleRequestDto.parse(res, { reportOnly: true });
  }

  @Post(':urn/restart')
  @ApiResponse({ type: LifecycleRequestDto })
  async restartApp(@Param('urn') urn: string, @Req() req: Request) {
    const appUrn = castAppUrn(urn);
    await this.whois.assertSessionAction(req, appUrn, 'restart');
    const res = await this.appLifecycleService.restartApp({ appUrn, actor: this.whois.lifecycleActor(req, 'restart') });
    return LifecycleRequestDto.parse(res, { reportOnly: true });
  }

  /**
   * Has an app whose data was found in two places go on with the other data. Nothing is deleted, but the
   * app's data is another from then on, as after a restore, so it takes that grant.
   */
  @Put(':urn/data-in-use')
  @ApiResponse({ type: DataInUseResponseDto })
  async setDataInUse(@Param('urn') urn: string, @Body() body: DataInUseBody, @Req() req: Request) {
    const appUrn = castAppUrn(urn);
    await this.whois.assertSessionAction(req, appUrn, 'restore');
    return DataInUseResponseDto.parse(await this.appLifecycleService.useData(appUrn, body.data), { reportOnly: true });
  }

  @Delete(':urn/uninstall')
  @ApiResponse({ type: LifecycleRequestDto })
  async uninstallApp(@Param('urn') urn: string, @Body() body: UninstallAppBody, @Req() req: Request) {
    const appUrn = castAppUrn(urn);
    await this.whois.assertSessionAction(req, appUrn, 'uninstall');
    const res = await this.appLifecycleService.uninstallApp({
      appUrn,
      deleteAllData: body.deleteAllData,
      force: body.force,
      actor: this.whois.lifecycleActor(req, 'uninstall'),
    });
    return LifecycleRequestDto.parse(res, { reportOnly: true });
  }

  @Post(':urn/reset')
  @ApiResponse({ type: LifecycleRequestDto })
  // The route historically took no body and the schema defaults `force`, so the body is optional.
  @ApiBody({ type: ResetAppBody, required: false })
  async resetApp(@Param('urn') urn: string, @Body() body: ResetAppBody, @Req() req: Request) {
    const appUrn = castAppUrn(urn);
    await this.whois.assertSessionAction(req, appUrn, 'reset');
    const res = await this.appLifecycleService.resetApp({ appUrn, force: body.force, actor: this.whois.lifecycleActor(req, 'reset') });
    return LifecycleRequestDto.parse(res, { reportOnly: true });
  }

  @Patch(':urn/update')
  @ApiResponse({ type: LifecycleRequestDto })
  async updateApp(@Param('urn') urn: string, @Body() body: UpdateAppBody, @Req() req: Request) {
    const appUrn = castAppUrn(urn);
    await this.whois.assertSessionAction(req, appUrn, 'update');
    const res = await this.appLifecycleService.updateApp({
      appUrn,
      performBackup: body.performBackup,
      actor: this.whois.lifecycleActor(req, 'update'),
    });
    return LifecycleRequestDto.parse(res, { reportOnly: true });
  }

  @Patch(':urn/update-config')
  @ApiResponse({ type: LifecycleRequestDto })
  async updateAppConfig(@Param('urn') urn: string, @Body() body: AppFormBody, @Req() req: Request) {
    const appUrn = castAppUrn(urn);
    await this.whois.assertSessionAction(req, appUrn, 'configure');
    const res = await this.appLifecycleService.updateAppConfig({ appUrn, form: body, actor: this.whois.lifecycleActor(req, 'configure') });
    return LifecycleRequestDto.parse(res, { reportOnly: true });
  }

  /**
   * Cancel the in-progress (or queued) operation for an app. Returns the cancellation outcome; the
   * resulting `*_cancelled` SSE event arrives asynchronously once any compensating cleanup completes.
   * The optional `requestId` guards against cancelling a newer operation for the same app.
   */
  @Post(':urn/cancel')
  @ApiResponse({ type: CancelOperationResponseDto })
  async cancelOperation(@Param('urn') urn: string, @Body() body: CancelOperationBody, @Req() req: Request) {
    const appUrn = castAppUrn(urn);
    // Aborting somebody else's install or update is a lifecycle action like any
    // other on this controller; `stop` is the verb whose weight it matches
    // (`force-stop` next to it asserts the same one).
    await this.whois.assertSessionAction(req, appUrn, 'stop');
    const res = await this.appLifecycleService.cancelOperation({ appUrn, requestId: body.requestId, actor: this.whois.lifecycleActor(req, 'stop') });
    return CancelOperationResponseDto.parse(res, { reportOnly: true });
  }

  /*
   * Every lifecycle call names its actor through `lifecycleActor`, which refuses
   * an unrecognised principal, and the SERVICE decides from it (CI-Hub#1397).
   * The session assertions above stay — they are no longer the only check.
   */
  @Patch('update-all')
  async updateAllApps(@Req() req: Request) {
    return this.appLifecycleService.updateAllApps(this.whois.lifecycleActor(req, 'update'));
  }

  @Post('start-all')
  async startAllApps(@Req() req: Request) {
    return this.appLifecycleService.startAllApps(this.whois.lifecycleActor(req, 'start'));
  }

  @Post('stop-all')
  async stopAllApps(@Req() req: Request) {
    return this.appLifecycleService.stopAllApps(this.whois.lifecycleActor(req, 'stop'));
  }

  @Post('restart-all')
  async restartAllApps(@Req() req: Request) {
    return this.appLifecycleService.restartAllApps(this.whois.lifecycleActor(req, 'restart'));
  }
}
