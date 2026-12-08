import { LoggerService } from '@/core/logger/logger.service';
import { AppFilesManager } from '@/modules/apps/app-files-manager';
import { AppHelpers } from '@/modules/apps/app.helpers';
import { DockerService } from '@/modules/docker/docker.service';
import { TraefikConfigService } from '@/modules/docker/traefik-config.service';
import type { AppEventFormInput } from '@/modules/queue/entities/app-events';
import type { AppUrn } from '@ci-hub/common/types';
import { isPortExposeApp } from '@ci-hub/common/schemas';
import { AppLifecycleCommand } from './command';

export class StopAppCommand extends AppLifecycleCommand {
  public async execute(appUrn: AppUrn, form: AppEventFormInput) {
    const logger = this.moduleRef.get(LoggerService, { strict: false });
    const appFilesManager = this.moduleRef.get(AppFilesManager, { strict: false });
    const dockerService = this.moduleRef.get(DockerService, { strict: false });
    const appHelpers = this.moduleRef.get(AppHelpers, { strict: false });
    const traefikConfigService = this.moduleRef.get(TraefikConfigService, { strict: false });

    try {
      const config = await appFilesManager.getInstalledAppInfo(appUrn);

      // With its folder gone `compose down` has nothing to run from, while containers an older Hub
      // made can still be running. They go by their labels, as `down` would take them. A container
      // Docker keeps fails the stop.
      if (!config) {
        const { containers: removed } = await dockerService.removeAppContainersByLabel(appUrn);
        if (removed.length === 0) {
          return { success: true, message: `App ${appUrn} has no files and no containers. Nothing to stop` };
        }
        // The app is stopped by now, so a network left behind is no reason to say it isn't.
        await dockerService.removeAppNetworks(appUrn).catch((error: unknown) => {
          logger.warn(`Could not remove the networks of ${appUrn}: ${error instanceof Error ? error.message : String(error)}`);
        });
        await traefikConfigService.regenerateTraefikConfig(0);
        logger.warn(`App ${appUrn} has no files, so its containers were stopped and removed by their labels: ${removed.join(', ')}`);
        return { success: true, message: `App ${appUrn} stopped successfully` };
      }

      if (isPortExposeApp(config)) {
        const { PortExposeService } = await import('../../custom-apps/port-expose.service');
        const portExposeService = this.moduleRef.get(PortExposeService, { strict: false });
        await portExposeService?.syncPortExposeRoutes();
        logger.info(`Port-expose workload ${appUrn} stopped`);
        return { success: true, message: `App ${appUrn} stopped successfully` };
      }

      logger.info(`Stopping app ${appUrn}`);

      // Stopping never needs volume folders, and making them could block a pending store data copy (#2198).
      // Nor does it start anything, so an app whose mounts nest (installed before the Hub refused that) can still be stopped.
      await this.ensureAppDir(appUrn, form, { createVolumeDirs: false, forTeardown: true });

      if (!form.skipEnv) {
        logger.info(`Regenerating app.env file for app ${appUrn}`);
        await appHelpers.generateEnvFile(appUrn, form);
      }

      await dockerService.composeApp(appUrn, 'down --remove-orphans');

      // Regenerate Traefik file-based config after the app stops. Its own routes go with the
      // containers while its route to the Hub's "is stopped" page stays (APP_DOWN_KEPT_STATUSES).
      const effectiveExposure = form.exposureMode || (form.exposedLocal ? 'cloudflare' : 'local');
      if (effectiveExposure !== 'local') {
        logger.debug(`Regenerating Traefik config after stopping exposed app ${appUrn}`);
        await traefikConfigService.regenerateTraefikConfig(1000); // Wait 1s for container to fully stop
      }

      logger.info(`App ${appUrn} stopped successfully`);

      return { success: true, message: `App ${appUrn} stopped successfully` };
    } catch (err) {
      return this.handleAppError(err, appUrn, 'stop');
    }
  }
}
