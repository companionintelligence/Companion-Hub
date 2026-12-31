import { LoggerService } from '@/core/logger/logger.service';
import { AppFilesManager } from '@/modules/apps/app-files-manager';
import { CloudflareClientService } from '@/modules/cloudflare/cloudflare-client.service';
import { DockerService } from '@/modules/docker/docker.service';
import { TraefikConfigService } from '@/modules/docker/traefik-config.service';
import { PortManagerService } from '@/modules/network/port-manager.service';
import { AgentNotifyService } from '@/modules/agent-notify/agent-notify.service';
import { ApiKeyService } from '@/modules/api-keys/api-key.service';
import { McpBridgeService } from '@/modules/mcp/agents/mcp-bridge.service';
import type { AppEventFormInput } from '@/modules/queue/entities/app-events';
import type { AppUrn } from '@ci-hub/common/types';
import { isPortExposeApp } from '@ci-hub/common/schemas';
import { AppLifecycleCommand, type CommandExecutionContext } from './command';
import { handOverKeptImages, sortImagesByOtherApps } from './pull-app-images';
import { describeLeftovers, removeAppDataWithPrivilegedFallback, removeUserConfigWithPrivilegedFallback } from './remove-app-data';
import { AppLinkService } from '@/modules/app-links/app-link.service';
import { KeptAppDataService } from '../kept-app-data.service';

export class UninstallAppCommand extends AppLifecycleCommand {
  constructor(
    moduleRef: ConstructorParameters<typeof AppLifecycleCommand>[0],
    docker: ConstructorParameters<typeof AppLifecycleCommand>[1],
    // No default: each caller says whether the app's data goes (the queued event, the factory reset).
    private readonly deleteAllData: boolean,
  ) {
    super(moduleRef, docker);
  }

  public async execute(
    appUrn: AppUrn,
    _form?: AppEventFormInput,
    ctx?: CommandExecutionContext,
  ): Promise<{ success: boolean; message: string; warningCode?: string; warningDetail?: string; appDataLeft?: boolean }> {
    // The root helpers of the data and the user config share the command's one time limit, so two of them
    // can't run past the queue's wait for the reply.
    const deadline = ctx?.deadline;
    const logger = this.moduleRef.get(LoggerService, { strict: false });
    const appFilesManager = this.moduleRef.get(AppFilesManager, { strict: false });
    const dockerService = this.moduleRef.get(DockerService, { strict: false });

    try {
      logger.info(`Uninstalling app ${appUrn}`);

      const config = await appFilesManager.getInstalledAppInfo(appUrn);
      const isPortExpose = config && isPortExposeApp(config);

      let composeDownFailed = false;
      try {
        if (!isPortExpose) {
          // `local` removes only the images compose built for this app; the pulled ones are removed by ID below.
          const downCommand = this.deleteAllData ? 'down --remove-orphans -v --rmi local' : 'down --remove-orphans --rmi local';
          await dockerService.composeApp(appUrn, downCommand);
          logger.info(`Successfully cleaned up all Docker resources for ${appUrn}`);
        }
      } catch (err) {
        composeDownFailed = true;
        logger.warn('Error taking down app', appUrn, err);
      }

      // Compose runs from the app's folder. With that gone `down` fails while the containers go on
      // running and, with Delete all data, the volumes stay for the next install to pick up. They go by
      // their labels instead. A container Docker keeps fails the uninstall, so the app isn't dropped from
      // the Hub while it still runs. A volume another container still uses stays, as with `down -v`: no
      // retry would free it, so the uninstall goes on and reports it with what else it left.
      let volumesInUse: string[] = [];
      if (composeDownFailed) {
        const removed = await dockerService.removeAppContainersByLabel(appUrn, { removeVolumes: this.deleteAllData });
        if (removed.containers.length > 0) {
          logger.info(`Removed the containers of ${appUrn} by their labels: ${removed.containers.join(', ')}`);
        }
        volumesInUse = removed.volumesInUse;
      }

      // Only once its containers are gone. An uninstall that fails above leaves the app installed and
      // maybe running. It keeps its ports then, so no other app is given them.
      try {
        const portManager = this.moduleRef.get(PortManagerService, { strict: false });
        if (portManager) {
          const released = await portManager.releaseAll(appUrn);
          if (released > 0) {
            logger.info(`Released ${released} port allocation(s) for ${appUrn}`);
          }
        }
      } catch (err) {
        logger.warn(`Failed to release ports for ${appUrn}: ${err}`);
      }

      if (!isPortExpose) {
        // apps.yml keeps a route to the starting page for each app router while its containers are
        // gone (CI-Hub#1944), so rebuild it now, as Stop does; until then the removed app's address
        // would still answer with that page instead of a 404. Straight after compose down, which has
        // already removed the containers, and before the cleanup below, which can throw. ModuleRef.get
        // throws for a provider it cannot resolve, and the containers are gone by now, so that must
        // not fail the uninstall.
        try {
          await this.moduleRef.get(TraefikConfigService, { strict: false })?.regenerateTraefikConfig(0);
        } catch (err) {
          logger.warn(`Failed to rebuild the Traefik routes after removing ${appUrn}: ${err}`);
        }

        // The images this app's installs, updates and starts pulled for it, as recorded when each brought them in, and
        // any another app handed over. Only these are removed, with Delete all data on or off, since an image is not the
        // app's data. An image that was on the computer before any app stays. So does one a container still uses and one
        // another installed app names, which goes on that app's record. All of this runs after compose down, which can
        // take minutes: another uninstall or an install in that time changes the answer and a stale one removes too much.
        const pulledImages = await appFilesManager.readPulledImages(appUrn);
        const { removable, keptFor } = await sortImagesByOtherApps(this.moduleRef, appUrn, pulledImages.imageIds);

        // Explicit post-down cleanup is a safety net for partial teardown states.
        await dockerService.removeAppImages(appUrn, removable, pulledImages.imageTags);
        await dockerService.removeAppNetworks(appUrn);
        await handOverKeptImages(this.moduleRef, appUrn, keptFor, pulledImages.imageTags);
      }

      // Sync Cloudflare state (app removal will be reflected)
      try {
        const cloudflareService = this.moduleRef.get(CloudflareClientService, { strict: false });
        if (cloudflareService) {
          // Ideally we trigger a full sync here which will notice the app is gone
          // For now, we just log.
          logger.info(`[Cloudflare] App ${appUrn} removed. Ideally triggering state sync now.`);
        }
      } catch (error) {
        logger.warn(`Failed to sync Cloudflare state for ${appUrn}: ${error}`);
        // Don't fail the uninstallation if Cloudflare sync fails
      }

      // Forget the operator's link approvals naming this app and take its link networks down, so a later
      // install of an app of the same id asks again.
      try {
        await this.moduleRef.get(AppLinkService, { strict: false })?.forgetApp(appUrn);
      } catch {
        // AppLinkService may not be available; the next reconcile removes the networks anyway.
      }

      // Deregister agent webhook if registered (R-HOOK-3)
      try {
        const agentNotifyService = this.moduleRef.get(AgentNotifyService, { strict: false });
        if (agentNotifyService) {
          agentNotifyService.unregisterWebhook(appUrn);
        }
      } catch {
        // AgentNotifyService may not be available
      }

      // A host_docker MCP listing's server is a `docker run` the bridge started itself, outside the
      // compose project removed above, with the app's credentials in its environment. Stop it and
      // forget the app's tools.
      try {
        this.moduleRef.get(McpBridgeService, { strict: false })?.dropApp(appUrn);
      } catch (error) {
        logger.warn(`Failed to stop the MCP bridge for ${appUrn}: ${error}`);
      }

      // SEC-MCP-8: revoke the app's managed key (all scopes) so its Hub access dies with the app.
      try {
        const apiKeyService = this.moduleRef.get(ApiKeyService, { strict: false });
        await apiKeyService?.revokeManagedByApp(appUrn);
      } catch (error) {
        logger.warn(`Failed to revoke managed key for ${appUrn}: ${error}`);
      }

      // Whatever stays below is this app's: the next install of its name gets it only if it is the same app.
      const keptAppData = this.moduleRef.get(KeptAppDataService, { strict: false });
      await keptAppData.record(appUrn).catch((err: unknown) => {
        logger.warn(`${appUrn} would not get its data back after a reinstall, which starts empty and sets it aside: ${err}`);
      });

      const folderRemoved = await appFilesManager.deleteAppFolder(appUrn);

      // A recursive delete can fail on a container-created root-owned path the Hub
      // process can't remove (e.g. MinIO's `.minio.sys`). Try to self-heal via a
      // privileged (root) cleanup; only if that ALSO fails do we surface a remnant.
      let dataRemoved = true;
      let userConfigRemoved = true;
      let dataRemnantHostPath: string | undefined;
      let userConfigRemnantHostPath: string | undefined;
      if (this.deleteAllData) {
        const outcome = await removeAppDataWithPrivilegedFallback(appFilesManager, dockerService, logger, appUrn, deadline);
        dataRemoved = outcome.removed;
        dataRemnantHostPath = outcome.hostPath;

        // The app's own overrides go with its data. Left behind, a later app with the same name, a reinstall of
        // this one or a new custom app, starts with them switched on (#2628). With the data kept they stay too, so
        // a reinstall picks up where the app was. The app is gone by now, so a throw here only leaves the folder.
        const userConfig = await removeUserConfigWithPrivilegedFallback(appFilesManager, dockerService, logger, appUrn, deadline).catch(
          (err): { removed: boolean; hostPath?: string } => {
            logger.warn(`Removing the user config of ${appUrn} failed: ${err instanceof Error ? err.message : String(err)}`);
            // Still named in the manual `rm`: without it, a command for the data alone would leave the overrides.
            let hostPath: string | undefined;
            try {
              hostPath = appFilesManager.getUserConfigHostDir(appUrn);
            } catch {
              hostPath = undefined;
            }
            return { removed: false, hostPath };
          },
        );
        userConfigRemoved = userConfig.removed;
        userConfigRemnantHostPath = userConfig.hostPath;
      }

      // The app IS uninstalled — containers, images and networks are gone and the DB
      // record will be dropped — but if a wipe is still only partial (even root
      // couldn't remove it), report success WITHOUT claiming a clean removal and carry
      // the host path so the user can be shown a manual cleanup command (#907).
      const volumesLeft = volumesInUse.length > 0;
      if (!folderRemoved || !dataRemoved || !userConfigRemoved || volumesLeft) {
        const leftover = describeLeftovers({ folderRemoved, dataRemoved, userConfigRemoved, volumesLeft });
        const remnantPaths = [dataRemnantHostPath, userConfigRemnantHostPath].filter((hostPath): hostPath is string => Boolean(hostPath));
        const filesLeft = !folderRemoved || !dataRemoved || !userConfigRemoved;

        logger.warn(
          `App ${appUrn} uninstalled, but its ${leftover} could not be fully removed.` +
            (filesLeft
              ? ` A disk remnant may remain${remnantPaths.length > 0 ? ` at ${remnantPaths.join(' and ')}` : ''} (see the filesystem error above, often a container-created root-owned path).`
              : '') +
            (volumesLeft ? ` Docker kept ${volumesInUse.join(', ')}, which another container still uses.` : ''),
        );

        // One path per line: the page puts each one in its `rm` command. A volume is not a path, so it has none.
        const warningDetail = remnantPaths.join('\n');
        return {
          success: true,
          message: `App ${appUrn} uninstalled, but its ${leftover} could not be fully removed and may leave a remnant on disk.`,
          warningCode: 'APP_UNINSTALL_PARTIAL_REMNANT',
          ...(warningDetail ? { warningDetail } : {}),
          // The backups stay with data that is still on disk, a volume Docker kept included. A user config left on its
          // own doesn't keep them.
          appDataLeft: !folderRemoved || !dataRemoved || volumesLeft,
        };
      }

      if (this.deleteAllData) {
        await keptAppData.forget(appUrn).catch(() => undefined);
      }

      return { success: true, message: `App ${appUrn} uninstalled successfully` };
    } catch (err) {
      return this.handleAppError(err, appUrn, 'uninstall');
    }
  }
}
