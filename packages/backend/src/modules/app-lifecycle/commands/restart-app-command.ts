import { LoggerService } from '@/core/logger/logger.service';
import { AppFilesManager } from '@/modules/apps/app-files-manager';
import { getEffectiveExposureMode } from '@/modules/apps/app-exposure.helpers';
import { AppHelpers } from '@/modules/apps/app.helpers';
import { DockerService } from '@/modules/docker/docker.service';
import { TraefikConfigService } from '@/modules/docker/traefik-config.service';
import type { AppEventFormInput } from '@/modules/queue/entities/app-events';
import type { HostPortMove } from '@ci-hub/common/schemas';
import type { AppUrn } from '@ci-hub/common/types';
import { createAppFilesMissingError } from './app-lifecycle-errors';
import { AppLifecycleCommand, type CommandExecutionContext } from './command';
import { hostPortMoveOf } from './main-host-port';

export class RestartAppCommand extends AppLifecycleCommand {
  public async execute(
    appUrn: AppUrn,
    form: AppEventFormInput,
    ctx?: CommandExecutionContext,
  ): Promise<{ success: boolean; message: string; movedHostPort?: HostPortMove; warningCode?: string; rolledBack?: boolean; cancelled?: boolean }> {
    const logger = this.moduleRef.get(LoggerService, { strict: false });
    const appFilesManager = this.moduleRef.get(AppFilesManager, { strict: false });
    const dockerService = this.moduleRef.get(DockerService, { strict: false });
    const appHelpers = this.moduleRef.get(AppHelpers, { strict: false });
    const traefikConfigService = this.moduleRef.get(TraefikConfigService, { strict: false });
    const portOnRestart = form.port;
    const refusedHostPorts = new Set<number>();

    try {
      const config = await appFilesManager.getInstalledAppInfo(appUrn);

      // With its folder gone there is no compose to bring the app back up from, so it isn't taken down
      // either. The restart is refused. The containers it has keep running as they were.
      if (!config) {
        return { ...(await this.handleAppError(createAppFilesMissingError(appUrn, 'restart'), appUrn, 'restart')), rolledBack: true };
      }

      const forcePull = !form.skipPull && config.force_pull;
      let warningCode: string | undefined;

      // Host-device preflight — a device present at install time (e.g. /dev/kfd for ROCm)
      // can be gone by the time the app is restarted (driver not loaded yet at boot, host
      // reconfigured). Catch that here with friendly guidance instead of letting Docker's
      // raw device-attach error reach the user unclassified.
      try {
        await this.assertRequiredHostDevices(appUrn);

        await this.ensureAppDir(appUrn, form);

        if (forcePull) {
          // Compose can't read the app without an app.env. One that is there is rewritten only once the app is down:
          // a restart refused here would leave the containers with settings the Hub no longer has on file.
          if (!form.skipEnv && !(await appFilesManager.getAppEnv(appUrn)).content) {
            await appHelpers.generateEnvFile(appUrn, form);
          }
          warningCode = await this.fetchImagesFirst(appUrn, 'restart', ctx);
        }
      } catch (err) {
        // Before `down`: the containers still run, so the app keeps the status it had rather than "stopped".
        return await this.endedBeforeTouching(err, appUrn, 'restart', ctx);
      }

      // `up` refuses a user config the sandbox doesn't allow too, but by then `down` has removed the running app. The
      // sandbox compares it with the compose file, so this comes after `ensureAppDir`.
      try {
        await dockerService.assertUserConfigInSandbox(appUrn);
      } catch (err) {
        return { ...(await this.handleAppError(err, appUrn, 'restart')), rolledBack: true };
      }

      // Not `form.exposedLocal`, which a Private VPN app leaves off: its routes go through Traefik too.
      const exposedThroughTraefik = getEffectiveExposureMode(form) !== 'local';

      logger.info(`Stopping app ${appUrn}`);

      await dockerService.composeApp(appUrn, 'down --remove-orphans').catch((err) => {
        logger.error(`Failed to stop app ${appUrn}:`, err);
      });

      // TODO(#244): revisit on next Traefik upgrade
      // apps.yml still sends the app's routes to the addresses its old containers had, and a route
      // whose middlewares all live in the file provider (a Private VPN one, say) outlives them. Rebuilt
      // now, only the app's routes to the starting page stay (CI-Hub#1944) until compose up is done.
      if (exposedThroughTraefik) {
        await traefikConfigService.regenerateTraefikConfig(0);
      }
      await this.ensureAppDir(appUrn, form);

      if (!form.skipEnv) {
        logger.info(`Regenerating app.env file for app ${appUrn}`);
        await appHelpers.generateEnvFile(appUrn, form);
      }

      // Another program can hold the port the app restarts on. Move the app off it, as install does, rather than fail.
      await this.composeUpRecordingPulls(
        appUrn,
        form,
        `up --detach --force-recreate --remove-orphans ${forcePull ? '--pull missing' : ''}`,
        3,
        undefined,
        {
          recoverHostPortConflict: (error) => this.moveMainPortOffConflict(appUrn, form, error, refusedHostPorts),
        },
      ).catch((error: unknown) => this.failComposeUp(appUrn, form, error));

      // `compose up` returning says nothing about a service that crashes as soon as it starts.
      const notUp = await this.appCameUpErrorAfterStart(appUrn, form);

      if (notUp) {
        await this.rebuildRoutesAfterFailure(appUrn, form);
        throw notUp;
      }

      // TODO(#244): revisit on next Traefik upgrade
      // Regenerate Traefik file-based config after app restarts (workaround for Docker API version issue).
      // The check above is the wait for them to start.
      if (exposedThroughTraefik) {
        logger.debug(`Regenerating Traefik config for restarted exposed app ${appUrn}`);
        await traefikConfigService.regenerateTraefikConfig(0);
      }

      logger.info(`App ${appUrn} restarted`);

      return {
        success: true,
        message: `App ${appUrn} restarted successfully`,
        movedHostPort: hostPortMoveOf(form, refusedHostPorts, portOnRestart),
        warningCode,
      };
    } catch (err) {
      // The row, config and app.env stay on a port the run moved to, whatever failed after the move.
      return { ...(await this.handleAppError(err, appUrn, 'restart')), movedHostPort: hostPortMoveOf(form, refusedHostPorts, portOnRestart) };
    }
  }
}
