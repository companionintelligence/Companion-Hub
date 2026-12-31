import fs from 'node:fs';
import path from 'node:path';
import { createAppUrn, extractAppUrn } from '@/common/helpers/app-helpers';
import { ConfigurationService } from '@/core/config/configuration.service';
import { FilesystemService } from '@/core/filesystem/filesystem.service';
import { LoggerService } from '@/core/logger/logger.service';
import { CI_MARKETPLACE_STORE_SLUG } from '@/core/portal/portal.constants';
import { SSEService } from '@/core/sse/sse.service';
import { AppStoreRepository } from '@/modules/app-stores/app-store.repository';
import { AppFilesManager } from '@/modules/apps/app-files-manager';
import { AppsRepository } from '@/modules/apps/apps.repository';
import { isOfficialStoreApp } from '@/modules/apps/official-store.predicate';
import { AppVolumeArchiveService } from '@/modules/docker/app-volume-archive.service';
import type { AppUrn } from '@ci-hub/common/types';
import { Injectable, type OnApplicationBootstrap } from '@nestjs/common';

/** Whose data an app's folders and volumes hold. */
type AppDataSource = { appUrn: AppUrn; store: string };

const OFFICIAL_STORE = 'official';

/**
 * What tells one store from another that later takes its slug: its address. A user gives a store its
 * name, and with it the slug, so the slug alone says nothing about who wrote the apps in it. The address
 * is taken without a password in it and without the endings Git ignores.
 */
export function storeIdentity(store: { slug: string; type: string | null; url: string } | undefined): string | null {
  if (!store) {
    return null;
  }
  if (store.slug === CI_MARKETPLACE_STORE_SLUG) {
    // Its address follows the Portal the Hub is set to. No other store can have the slug.
    return store.type === 'ci_cloud_api' ? OFFICIAL_STORE : null;
  }
  let address = store.url.trim();
  try {
    const url = new URL(address);
    url.username = '';
    url.password = '';
    url.hash = '';
    address = url.toString();
  } catch {
    // `git@host:owner/repo` is not a URL. It holds no password.
  }
  address = address.replace(/\/+$/, '').replace(/\.git$/, '');
  return address ? `${store.type ?? 'git'} ${address}` : null;
}

/**
 * Decides whether an app that is being installed may have the data an earlier one of its name left.
 *
 * An uninstall without Delete all data keeps the app's data folder, settings, own overrides and Docker
 * volumes under its name and its store's slug. Both can come to mean another app: a store can be removed
 * and another added under the same name, and anybody who may add a custom app picks its name. So the Hub
 * records which store an app's data came from. Only the same app from the same store gets it back. For any
 * other the old data is moved aside, never deleted, and the app starts empty.
 *
 * A custom app has no store and no author the Hub can compare, so it always starts empty.
 */
@Injectable()
export class KeptAppDataService implements OnApplicationBootstrap {
  constructor(
    private readonly logger: LoggerService,
    private readonly config: ConfigurationService,
    private readonly filesystem: FilesystemService,
    private readonly appsRepository: AppsRepository,
    private readonly appStores: AppStoreRepository,
    private readonly appFilesManager: AppFilesManager,
    private readonly volumes: AppVolumeArchiveService,
    private readonly sse: SSEService,
  ) {}

  /** Records the store of every app installed before records were kept, while its store is still the one here. */
  async onApplicationBootstrap(): Promise<void> {
    try {
      for (const app of await this.appsRepository.getApps()) {
        const appUrn = createAppUrn(app.appName, app.appStoreSlug);
        if (!(await this.filesystem.pathExists(this.recordPath(appUrn)))) {
          await this.record(appUrn);
        }
      }
    } catch (error) {
      this.logger.warn(`Could not record which stores the installed apps came from: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /**
   * To be called before an install writes anything. Throws when old data can't be moved aside: the
   * install must not go on to run on it. Returns where the old data went, or nothing when there was none
   * or it is this app's own.
   */
  public async claimForInstall(appUrn: AppUrn): Promise<string[]> {
    const store = await this.storeOf(appUrn);
    const recorded = await this.readRecord(appUrn);
    // Data from before records were kept. Nobody but us could have an app of ours in the official store.
    const isOwn = recorded ? recorded.appUrn === appUrn && recorded.store === store : isOfficialStoreApp({ urn: appUrn });
    const setAside = store !== null && isOwn ? [] : await this.setAside(appUrn);

    await this.writeRecord(appUrn, store);
    return setAside;
  }

  /** Records the store of an installed app. A store can't be removed while it has apps, so it is still the one it came from. */
  public async record(appUrn: AppUrn): Promise<void> {
    await this.writeRecord(appUrn, await this.storeOf(appUrn));
  }

  /** Forgets an app whose data is gone. */
  public async forget(appUrn: AppUrn): Promise<void> {
    await fs.promises.rm(this.recordPath(appUrn), { force: true });
  }

  /** For a factory reset, which deletes every app's data. */
  public async forgetAll(): Promise<void> {
    await fs.promises.rm(this.recordsDir(), { recursive: true, force: true });
  }

  private async setAside(appUrn: AppUrn): Promise<string[]> {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    // The volumes first: copying them is what can fail, and the folders are then still where they were.
    const volumes = await this.volumes.setAsideVolumes(appUrn, stamp);
    const folders = await this.appFilesManager.setAsideAppFolders(appUrn, stamp);
    const places = [...folders, ...volumes.map((volume) => `Docker volume ${volume}`)];

    if (places.length > 0) {
      this.logger.warn(
        `${appUrn} starts empty: an earlier app of that name left data here that is not known to be this app's. It was kept, at ${places.join(', ')}`,
      );
      this.sse.emit('app', { event: 'earlier_data_set_aside', appUrn, warningDetail: places.join('\n') });
    }
    return places;
  }

  private async storeOf(appUrn: AppUrn): Promise<string | null> {
    return storeIdentity(await this.appStores.getAppStoreBySlug(extractAppUrn(appUrn).appStoreId));
  }

  private recordsDir(): string {
    return path.resolve(this.config.getConfig().directories.dataDir, 'state', 'app-data-sources');
  }

  /**
   * One record for each Compose project, which is what the volumes are named by. App `a` of store `b_c`
   * and app `a_b` of store `c` have the same project, so each finds that the other was here.
   */
  private recordPath(appUrn: AppUrn): string {
    return path.join(this.recordsDir(), `${appUrn.replace(':', '_')}.json`);
  }

  private async readRecord(appUrn: AppUrn): Promise<AppDataSource | null> {
    const recordPath = this.recordPath(appUrn);
    if (!(await this.filesystem.pathExists(recordPath))) {
      return null;
    }
    try {
      const { appUrn: recordedUrn, store } = JSON.parse((await this.filesystem.readTextFile(recordPath)) ?? '');
      return { appUrn: recordedUrn, store };
    } catch {
      this.logger.warn(`The record of where the data of ${appUrn} came from can't be read`);
      // Not the same as no record: it matches no store.
      return { appUrn, store: '' };
    }
  }

  private async writeRecord(appUrn: AppUrn, store: string | null): Promise<void> {
    if (store === null) {
      await this.forget(appUrn);
      return;
    }
    if (!(await this.filesystem.writeTextFile(this.recordPath(appUrn), JSON.stringify({ appUrn, store } satisfies AppDataSource, null, 2)))) {
      throw new Error(`Could not record which store ${appUrn} came from`);
    }
  }
}
