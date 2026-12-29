import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { notEmpty, pLimit } from '@/common/helpers/file-helpers';
import { describeNetworkError } from '@/common/helpers/network-error';
import { ConfigurationService } from '@/core/config/configuration.service';
import { FilesystemService } from '@/core/filesystem/filesystem.service';
import { LoggerService } from '@/core/logger/logger.service';
import { MarketplaceWhoIsService } from '@/core/portal/marketplace-whois.service';
import {
  PORTAL_HTTP_ERROR_CODE,
  PORTAL_STORE_LISTING_TIMEOUT_MS,
  type PortalRequestErrorCode,
  portalErrorCodeFor,
  portalOrganizationRefusal,
} from '@/core/portal/portal.constants';
import { readSavedStoreList, type StoreListRow, writeSavedStoreList } from '@/core/portal/saved-store-list';
import { HttpStatus, Injectable, Inject, forwardRef } from '@nestjs/common';
import axios, { type AxiosHeaderValue, type AxiosRequestConfig, type AxiosResponse } from 'axios';
import git from 'isomorphic-git';
import http from 'isomorphic-git/http/node';
import { RegistrationService } from '../registration/registration.service';
import { buildCatalogSnapshotIndex, catalogSnapshotIndexPath, isSafeCatalogSlug } from './catalog-snapshot-index';
import { type CatalogWithdrawnApps, catalogWithdrawnPath, parseCatalogWithdrawnSlugs } from './catalog-withdrawn-apps';
import { fileWithin, readAcceptedList, readSignatureRecord, removeSignedBundle, saveAcceptedList, writeSignedBundle } from './signed-bundle';
import { type AppFilesVerdict, checkAppFiles, openSignedList, type SignedList, type SignedStore, signedStoreFor } from './signed-catalog';

/**
 * Outcome of a repo or Portal operation. On failure `message` is either a translation key the
 * caller may show as-is (Portal 401/402/403, or a refusal about the organization) or the plain
 * reason. `errorCode` names the cause when the operation was a Portal request so callers do not
 * have to parse the message.
 */
export type RepoOperationResult = { success: true; message: string } | { success: false; message: string; errorCode?: PortalRequestErrorCode };

/** Portal's install endpoint saying it has no such app, rather than any other 404 on the way there. */
const isNoSuchPortalApp = (response: { status: number; data?: unknown }) =>
  response.status === 404 && (response.data as { error?: unknown } | null | undefined)?.error === 'App not found';

@Injectable()
export class ReposHelpers {
  /** CI Marketplace catalog downloads under way (`fetchCiCloudRepo`); see `isDownloadingCatalog`. */
  private catalogDownloads = 0;
  /** Callers of `waitForCatalogDownloads` to tell once none is under way. */
  private catalogDownloadWaiters: Array<() => void> = [];

  constructor(
    private readonly logger: LoggerService,
    private readonly configuration: ConfigurationService,
    private readonly filesystem: FilesystemService,
    @Inject(forwardRef(() => RegistrationService)) private readonly registrationService: RegistrationService,
    private readonly whois: MarketplaceWhoIsService,
  ) {}

  /**
   * The folder a store's repo lives in, `<dataDir>/repos/<id>`.
   *
   * ⚠ `id` IS A STORE SLUG, WHICH HAS BEEN USER-SUPPLIED, AND THE FILESYSTEM FENCE DOES NOT
   * HELP HERE: `FilesystemService.getSafeFilePath` accepts anything under `DATA_DIR`, so
   * `repos/..` — the data directory itself — passes it and `removeDirectory` then deletes
   * everything. The id must therefore be exactly one segment below `repos/`.
   */
  private getRepoPath(id: string): string {
    const { dataDir } = this.configuration.get('directories');
    const reposDir = path.resolve(dataDir, 'repos');
    const repoPath = path.resolve(reposDir, id);

    if (!id || path.dirname(repoPath) !== reposDir) {
      throw new Error(`Invalid repo id: ${id}`);
    }

    return repoPath;
  }

  /**
   * Given a repo url, return a hash of it to be used as a folder name
   *
   * @param {string} repoUrl
   */
  public getRepoHash(repoUrl: string) {
    const hash = crypto.createHash('sha256');
    hash.update(repoUrl);
    return hash.digest('hex');
  }

  /**
   * Extracts the base URL and branch from a repository URL.
   * @param repoUrl The repository URL.
   * @returns An array containing the base URL and branch, or just the base URL if no branch is found.
   */
  private getRepoBaseUrlAndBranch(repoUrl: string) {
    const treeIndex = repoUrl.indexOf('/tree/');

    if (treeIndex !== -1) {
      const baseUrl = repoUrl.substring(0, treeIndex);
      const branch = repoUrl.substring(treeIndex + '/tree/'.length);
      return [baseUrl, branch];
    }

    return [repoUrl, undefined];
  }

  /**
   * Error handler for repo operations
   * @param {unknown} err
   */
  private handleRepoError(err: unknown): RepoOperationResult {
    // A Portal request that failed below HTTP is told by why it failed: its message is empty when no
    // address of the Portal answered, and its stack is only axios's own frames.
    if (axios.isAxiosError(err)) {
      const message = describeNetworkError(err);
      this.logger.error(`CI Cloud request failed: ${message}`);
      return { success: false, message, errorCode: portalErrorCodeFor(err) };
    }

    if (err instanceof Error) {
      this.logger.error(err);
      return { success: false, message: err.message };
    }

    return { success: false, message: `An error occurred: ${String(err)}` };
  }

  /**
   * Ensure directory exists and has correct permissions
   * @param {string} dirPath
   */
  private async ensureDirectoryWithPermissions(dirPath: string): Promise<void> {
    if (!(await this.filesystem.pathExists(dirPath))) {
      await fs.promises.mkdir(dirPath, { recursive: true });
    }

    if (process.platform !== 'win32') {
      await fs.promises.chmod(dirPath, 0o755);
    }

    // Only mark real git repositories as safe directories.
    // Companion Portal marketplace app folders are plain directories and adding each
    // one to global git config can stall startup under lock contention.
    const isGitRepo = await this.filesystem.pathExists(path.join(dirPath, '.git'));
    if (!isGitRepo) {
      return;
    }

    try {
      execFileSync('git', ['config', '--global', '--add', 'safe.directory', dirPath], {
        stdio: 'ignore',
        timeout: 2000,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);

      if (message.includes('could not lock config file') || message.includes('.gitconfig.lock')) {
        this.logger.warn(`Skipping git safe.directory registration for "${dirPath}" because global git config is locked: ${message}`);
        return;
      }

      this.logger.warn(`Failed to add "${dirPath}" as a git safe.directory. Git may not be installed or available in PATH: ${message}`);
    }
  }

  private async requestCiCloud<T>(config: AxiosRequestConfig, retries = 2): Promise<AxiosResponse<T>> {
    let attempt = 0;
    let lastError: unknown;

    while (attempt <= retries) {
      try {
        const response = await axios.request<T>({
          timeout: 15_000,
          responseType: 'json',
          validateStatus: () => true,
          ...config,
        });

        if ((response.status >= 200 && response.status < 300) || response.status === HttpStatus.NOT_MODIFIED) {
          return response;
        }

        const shouldRetryStatus = response.status === 408 || response.status === 429 || response.status >= 500;
        const message = `CI Cloud request failed: ${config.method ?? 'GET'} ${config.url} -> ${response.status} ${response.statusText}`;
        if (!shouldRetryStatus) {
          throw new Error(message);
        }
        const retryableError = new Error(message) as Error & { retryable?: boolean };
        retryableError.retryable = true;
        throw retryableError;
      } catch (error) {
        lastError = error;
        // A request that used up its whole timeout is not retried: the store listing waits up to 45s,
        // and back-to-back attempts held a manual Check for Updates for ~135s on a Portal that does not
        // answer. Refused or reset connections, and 408/429/5xx answers, still retry.
        const timedOut = axios.isAxiosError(error) && (error.code === 'ECONNABORTED' || error.code === 'ETIMEDOUT');
        const retryableTransportError = axios.isAxiosError(error) && !error.response && !timedOut;
        const retryableHttpError = error instanceof Error && 'retryable' in error && error.retryable === true;
        if (!retryableTransportError && !retryableHttpError) {
          throw error;
        }
        if (attempt >= retries) {
          throw error;
        }
        this.logger.warn(
          `Retrying CI Cloud request (${attempt + 1}/${retries + 1}): ${config.method ?? 'GET'} ${config.url} — ${describeNetworkError(error)}`,
        );
      }
      attempt++;
    }

    throw lastError instanceof Error ? lastError : new Error(String(lastError));
  }

  private getHeaderValue(value: AxiosHeaderValue | undefined): string {
    if (Array.isArray(value)) {
      const first = value[0];
      return typeof first === 'string' ? first : typeof first === 'number' || typeof first === 'boolean' ? String(first) : '';
    }

    return typeof value === 'string' ? value : typeof value === 'number' || typeof value === 'boolean' ? String(value) : '';
  }

  private isAcceptedDescriptionContentType(contentTypeHeader: AxiosHeaderValue | undefined): boolean {
    const contentType = this.getHeaderValue(contentTypeHeader).split(';')[0]?.trim().toLowerCase() ?? '';

    if (!contentType) {
      return true;
    }

    if (contentType === 'text/markdown' || contentType === 'text/x-markdown' || contentType === 'text/plain') {
      return true;
    }

    if (contentType === 'text/html' || contentType.startsWith('image/')) {
      return false;
    }

    return false;
  }

  /**
   * Given a repo url, clone it to the repos folder if it doesn't exist
   *
   * @param {string} url
   */
  public async cloneRepo(url: string, id: string, type = 'git') {
    try {
      const repoPath = this.getRepoPath(id);

      if (await this.filesystem.pathExists(repoPath)) {
        await this.ensureDirectoryWithPermissions(path.dirname(repoPath));
        this.logger.debug(`Repo ${url} already exists`);
        return { success: true, message: '' };
      }

      if (type === 'ci_cloud_api') {
        return this.fetchCiCloudRepo(url, id, repoPath);
      }

      // Validate URL before attempting to clone
      // Skip invalid URLs (like "migrated" from old migrations) gracefully
      if (!url || url.trim() === '' || (!url.startsWith('http://') && !url.startsWith('https://') && !url.startsWith('git@'))) {
        this.logger.warn(`Skipping invalid repo URL for ${id}: ${url || '(empty)'}`);
        return { success: false, message: `Invalid repo URL: ${url || '(empty)'}` };
      }

      const [repoUrl, branch] = this.getRepoBaseUrlAndBranch(url);

      if (!repoUrl) {
        this.logger.warn(`Invalid repo URL format for ${id}: ${url}`);
        return { success: false, message: `Invalid repo URL: ${url}` };
      }

      this.logger.debug(`Cloning repo ${repoUrl}${branch ? ` on branch ${branch}` : ''} to ${repoPath}`);

      await this.ensureDirectoryWithPermissions(path.dirname(repoPath));
      await git.clone({
        fs,
        http,
        dir: repoPath,
        url: repoUrl,
        singleBranch: true,
        depth: 1,
        ref: branch || undefined,
      });

      this.logger.info(`Cloned repo ${repoUrl} to ${repoPath}`);
      return { success: true, message: '' };
    } catch (err) {
      return this.handleRepoError(err);
    }
  }

  /**
   * True when the locally synced catalog copy already reflects the published
   * store entry, so the periodic sync can skip re-downloading description/icon.
   *
   * Version + availability alone are not enough: marketplace edits often change
   * compose/config (architectures, runtime_platform, form fields, etc.) while
   * leaving `version` / `cihub_app_version` unchanged. Also compare `updated_at`,
   * compose body, and a few config fields that affect install/runtime.
   */
  private async isCiCloudAppUpToDate(appDir: string, app: { [key: string]: unknown }): Promise<boolean> {
    try {
      const raw = await fs.promises.readFile(path.join(appDir, 'config.json'), 'utf-8');
      const existing = JSON.parse(raw) as {
        cihub_app_version?: unknown;
        version?: unknown;
        available?: unknown;
        updated_at?: unknown;
        supported_architectures?: unknown;
        runtime_platform?: unknown;
        hub_integration?: unknown;
        form_fields?: unknown;
        exposable?: unknown;
        port?: unknown;
      };

      const incomingAppVersion =
        typeof app.cihub_app_version === 'number' ? app.cihub_app_version : typeof app.cihub_version === 'number' ? app.cihub_version : 1;
      const incomingDockerVersion = typeof app.version === 'string' ? app.version : '0.0.1';
      const incomingAvailable = typeof app.available === 'boolean' ? app.available : true;

      if (
        existing.cihub_app_version !== incomingAppVersion ||
        existing.version !== incomingDockerVersion ||
        existing.available !== incomingAvailable
      ) {
        return false;
      }

      const incomingUpdatedAt = typeof app.updated_at === 'number' ? app.updated_at : undefined;
      if (incomingUpdatedAt !== undefined && existing.updated_at !== incomingUpdatedAt) {
        return false;
      }

      if (JSON.stringify(existing.supported_architectures ?? null) !== JSON.stringify(app.supported_architectures ?? null)) {
        return false;
      }
      if ((existing.runtime_platform ?? null) !== (app.runtime_platform ?? null)) {
        return false;
      }
      if (JSON.stringify(existing.hub_integration ?? null) !== JSON.stringify(app.hub_integration ?? null)) {
        return false;
      }
      if (JSON.stringify(existing.form_fields ?? null) !== JSON.stringify(app.form_fields ?? null)) {
        return false;
      }
      if (typeof app.exposable === 'boolean' && existing.exposable !== app.exposable) {
        return false;
      }
      if (typeof app.port === 'number' && existing.port !== app.port) {
        return false;
      }

      if (typeof app.compose === 'string') {
        try {
          const localCompose = await fs.promises.readFile(path.join(appDir, 'docker-compose.json'), 'utf-8');
          if (localCompose !== app.compose) {
            return false;
          }
        } catch {
          return false;
        }
      }

      return true;
    } catch {
      // Missing or unreadable local config — do a full sync for this app.
      return false;
    }
  }

  /**
   * Whether a CI Marketplace catalog download is under way. Until it ends, the catalog on disk is half
   * written: it writes the apps' folders a dozen at a time, so the apps it has not reached yet are not
   * there. An app missing from it reads as one the catalog does not list.
   */
  public isDownloadingCatalog(): boolean {
    return this.catalogDownloads > 0;
  }

  /** Wait until no CI Marketplace catalog download is under way. False when one still is after `timeoutMs`. */
  public waitForCatalogDownloads(timeoutMs: number): Promise<boolean> {
    if (this.catalogDownloads === 0) {
      return Promise.resolve(true);
    }

    return new Promise((resolve) => {
      const waiter = () => {
        clearTimeout(timer);
        resolve(true);
      };
      const timer = setTimeout(() => {
        this.catalogDownloadWaiters = this.catalogDownloadWaiters.filter((other) => other !== waiter);
        resolve(false);
      }, timeoutMs);
      this.catalogDownloadWaiters.push(waiter);
    });
  }

  private async fetchCiCloudRepo(url: string, id: string, repoPath: string) {
    this.catalogDownloads += 1;
    try {
      return await this.downloadCiCloudCatalog(url, id, repoPath);
    } finally {
      this.catalogDownloads -= 1;
      if (this.catalogDownloads === 0) {
        const waiters = this.catalogDownloadWaiters;
        this.catalogDownloadWaiters = [];
        for (const waiter of waiters) {
          waiter();
        }
      }
    }
  }

  private async downloadCiCloudCatalog(url: string, id: string, repoPath: string) {
    try {
      this.logger.debug(`Fetching CI Cloud Repo from ${url} to ${repoPath}`);

      if (!(await this.filesystem.pathExists(repoPath))) {
        await this.ensureDirectoryWithPermissions(repoPath);
      }

      const appsPath = path.join(repoPath, 'apps');
      await this.ensureDirectoryWithPermissions(appsPath);

      // Fetch metadata list, or hear that the one an earlier sync saved is still current. The rest of the sync
      // is the same either way, so an app that failed last time is tried again.
      const storeUrl = `${url}/store`;
      const saved = await readSavedStoreList(repoPath, url);
      this.logger.debug(`Fetching store metadata from ${storeUrl}`);
      const response = await this.requestCiCloud<StoreListRow[]>({
        method: 'GET',
        url: storeUrl,
        headers: { 'Cache-Control': 'no-cache', Pragma: 'no-cache', ...(saved ? { 'If-None-Match': saved.etag } : {}) },
        timeout: PORTAL_STORE_LISTING_TIMEOUT_MS,
      });
      const unchanged = response.status === HttpStatus.NOT_MODIFIED;
      const apps = unchanged ? saved?.apps : response.data;
      if (!Array.isArray(apps)) {
        throw new Error(`CI Cloud store listing is not an array: GET ${storeUrl}`);
      }
      const etag = this.getHeaderValue(response.headers?.etag);
      if (!unchanged && etag) {
        await writeSavedStoreList(repoPath, { source: url, etag, apps }).catch((error: unknown) => {
          this.logger.warn(`Failed to save the CI Marketplace listing: ${error instanceof Error ? error.message : String(error)}`);
        });
      }

      // The app pages read from it which apps nobody signed. An install asks for the list again.
      const signedStore = signedStoreFor(url);
      if (signedStore && (!unchanged || !(await readAcceptedList(repoPath, signedStore)))) {
        await this.currentSignedList(url, repoPath, signedStore);
      }

      const limit = pLimit(12);
      // Settle every app instead of stopping at the first failure, so the index can still name the apps
      // that synced. Each resolves to whether its folder now matches this listing.
      const outcomes = await Promise.allSettled(
        apps.map((app) =>
          limit(async (): Promise<boolean> => {
            const appSlug = app.slug || app.id;
            // The slug names a folder under `apps/`. One that could leave it (`../`) would write this
            // listing's config and compose over another path, such as an installed app's folder.
            if (!isSafeCatalogSlug(appSlug)) {
              this.logger.warn(`Skipping CI Cloud app with an unsafe slug: ${JSON.stringify(appSlug)}`);
              return false;
            }
            const appDir = path.join(appsPath, appSlug);

            // Incremental sync: this runs every 15 minutes, so skip apps whose
            // local config already matches the published version instead of
            // re-downloading every description and icon on each pass.
            if (await this.isCiCloudAppUpToDate(appDir, app)) {
              return true;
            }

            await this.ensureDirectoryWithPermissions(appDir);

            let markdownDescription: string | null = null;
            try {
              const descriptionUrl = `${url}/store/${appSlug}/metadata/description.md`;
              const descriptionRes = await axios.get<string>(descriptionUrl, {
                timeout: 15_000,
                responseType: 'text',
                validateStatus: () => true,
              });
              if (descriptionRes.status >= 200 && descriptionRes.status < 300) {
                const contentTypeHeader = descriptionRes.headers['content-type'];

                if (this.isAcceptedDescriptionContentType(contentTypeHeader)) {
                  const descriptionText = typeof descriptionRes.data === 'string' ? descriptionRes.data : '';
                  if (descriptionText.trim().length > 0) {
                    markdownDescription = descriptionText;
                    const metadataDir = path.join(appDir, 'metadata');
                    await this.ensureDirectoryWithPermissions(metadataDir);
                    await fs.promises.writeFile(path.join(metadataDir, 'description.md'), descriptionText);
                  }
                } else {
                  this.logger.warn(
                    `Skipping marketplace description for ${appSlug}: unsupported content-type ${this.getHeaderValue(contentTypeHeader) || '(missing)'}`,
                  );
                }
              }
            } catch {
              // Non-fatal: description will fall back to API payload/config.
            }

            // Enrich app metadata with default required fields if missing
            const enrichedApp = {
              ...app,
              urn: `urn:app:${appSlug}`,
              name: typeof app.name === 'string' ? app.name : typeof app.title === 'string' ? app.title : appSlug,
              author: typeof app.author === 'string' ? app.author : 'Unknown Author',
              available: typeof app.available === 'boolean' ? app.available : true,
              short_desc:
                typeof app.short_desc === 'string'
                  ? app.short_desc
                  : (typeof app.shortDescription === 'string' ? app.shortDescription : null) ||
                    (app.description as string) ||
                    'No description provided',
              title: typeof app.title === 'string' ? app.title : (app.name as string) || appSlug,
              description: markdownDescription ?? (typeof app.description === 'string' ? app.description : 'No full description.'),
              categories: (() => {
                const cats = new Set<string>();
                if (Array.isArray(app.categories)) {
                  for (const c of app.categories) {
                    if (typeof c === 'string') cats.add(c);
                  }
                }
                if (Array.isArray(app.tags)) {
                  for (const t of app.tags) {
                    if (typeof t === 'string') cats.add(t);
                  }
                }
                return cats.size > 0 ? [...cats] : ['utilities'];
              })(),
              port: typeof app.port === 'number' ? app.port : 8080,
              version: typeof app.version === 'string' ? app.version : '0.0.1',
              cihub_app_version:
                typeof app.cihub_app_version === 'number' ? app.cihub_app_version : typeof app.cihub_version === 'number' ? app.cihub_version : 1,
              source: typeof app.source === 'string' ? app.source : 'https://github.com/example/repo',
              supported_architectures: Array.isArray(app.supported_architectures) ? app.supported_architectures : ['amd64', 'arm64'],
            };

            await fs.promises.writeFile(path.join(appDir, 'config.json'), JSON.stringify(enrichedApp, null, 2));

            // Write docker-compose.json if available
            if (typeof app.compose === 'string') {
              await fs.promises.writeFile(path.join(appDir, 'docker-compose.json'), app.compose);
            }

            // Download app icon so getAppImage can serve it from metadata/logo.*
            const iconUrl = typeof app.icon === 'string' ? app.icon : null;
            if (iconUrl) {
              try {
                const fullIconUrl = iconUrl.startsWith('http') ? iconUrl : `${url}${iconUrl}`;
                const iconRes = await axios.get<ArrayBuffer>(fullIconUrl, {
                  timeout: 15_000,
                  responseType: 'arraybuffer',
                  validateStatus: () => true,
                });
                if (iconRes.status >= 200 && iconRes.status < 300) {
                  const contentTypeHeader = iconRes.headers['content-type'];
                  const contentType = typeof contentTypeHeader === 'string' ? contentTypeHeader : 'image/png';
                  const extMap: Record<string, string> = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/svg+xml': 'svg' };
                  const ext = extMap[contentType.split(';')[0]?.trim() ?? ''] ?? 'png';
                  const metadataDir = path.join(appDir, 'metadata');
                  await this.ensureDirectoryWithPermissions(metadataDir);
                  const buffer = Buffer.from(iconRes.data);
                  await fs.promises.writeFile(path.join(metadataDir, `logo.${ext}`), buffer);
                }
              } catch {
                // Non-fatal: logo will fall back to generic thumbnail
              }
            }
            return true;
          }),
        ),
      );

      // Index the listed apps whose folders now match this listing, even when others failed. The local
      // catalog fallback reads nothing else. Waiting for a sync where every app succeeds would keep an
      // older index, naming apps Portal has since withdrawn, for as long as one app keeps failing; a
      // failed app is left out rather than served from a stale folder.
      await this.writeCatalogSnapshotIndex(
        repoPath,
        url,
        apps.filter((_, index) => {
          const outcome = outcomes[index];
          return outcome?.status === 'fulfilled' && outcome.value;
        }),
      );

      await this.recordWithdrawnApps(url, id, repoPath, apps);

      const failure = outcomes.find((outcome): outcome is PromiseRejectedResult => outcome.status === 'rejected');
      if (failure) {
        return this.handleRepoError(failure.reason);
      }

      return { success: true, message: 'CI Cloud Repo updated' };
    } catch (err) {
      return this.handleRepoError(err);
    }
  }

  private async writeCatalogSnapshotIndex(repoPath: string, source: string, apps: Array<{ id?: unknown; slug?: unknown }>) {
    const indexPath = catalogSnapshotIndexPath(repoPath);
    // Syncs can overlap (the 15-minute job, the one at startup, a manual pull). A shared temp name would
    // let one sync rename or remove the file another is still writing.
    const tmpPath = `${indexPath}.${crypto.randomUUID()}.tmp`;
    try {
      await fs.promises.writeFile(tmpPath, JSON.stringify(buildCatalogSnapshotIndex(source, apps)));
      await fs.promises.rename(tmpPath, indexPath);
    } catch (error) {
      // A stale index could still name apps Portal has since withdrawn; without one the fallback
      // serves nothing, which is the safe side. The next sync that fetches the listing writes a fresh index.
      this.logger.warn(`Failed to write CI Marketplace catalog index: ${error instanceof Error ? error.message : String(error)}`);
      await Promise.allSettled([fs.promises.rm(tmpPath, { force: true }), fs.promises.rm(indexPath, { force: true })]);
    }
  }

  /**
   * Mark the installed apps the listing lacks and Portal has no such app for, so the newer revision an
   * earlier sync left behind is no longer offered as an update (`catalog-withdrawn-apps.ts`).
   *
   * The listing alone is not proof: it can come back short, and it is asked for without the device
   * key, so it lacks any app Portal offers only to particular devices. So each such app is asked for
   * as an update would ask. Only "no such app" marks it, and no answer (an outage, a refused key)
   * leaves its mark as it was.
   */
  private async recordWithdrawnApps(url: string, storeId: string, repoPath: string, listed: Array<{ id?: unknown; slug?: unknown }>) {
    // An empty catalog is likelier a Portal that cannot read its own than every app withdrawn at once.
    if (listed.length === 0) {
      return;
    }

    const markPath = catalogWithdrawnPath(repoPath);
    const tmpPath = `${markPath}.${crypto.randomUUID()}.tmp`;
    try {
      const installedPath = path.join(this.configuration.get('directories').dataDir, 'apps', storeId);
      const installed = (await this.filesystem.pathExists(installedPath)) ? await this.filesystem.listFiles(installedPath) : [];
      const offered = new Set(listed.map((app) => app.slug || app.id));
      const marked = new Set(parseCatalogWithdrawnSlugs(await this.filesystem.readJsonFile(markPath), url));

      const limit = pLimit(4);
      const checked = await Promise.all(
        installed
          .filter((slug) => isSafeCatalogSlug(slug) && !offered.has(slug))
          .map((slug) =>
            limit(async () => {
              try {
                const response = await this.requestInstallBundle(url, slug);
                if (isNoSuchPortalApp(response)) {
                  return slug;
                }
                // Offered after all. A 402 names a price, so there is an app to buy.
                if (response.status === 402 || (response.status >= 200 && response.status < 300)) {
                  return null;
                }
              } catch (error) {
                this.logger.debug(`Could not ask Portal whether it still offers ${slug}: ${describeNetworkError(error)}`);
              }
              return marked.has(slug) ? slug : null;
            }),
          ),
      );

      const slugs = checked.filter(notEmpty);
      if (slugs.length === marked.size && slugs.every((slug) => marked.has(slug))) {
        return;
      }
      for (const slug of slugs.filter((slug) => !marked.has(slug))) {
        this.logger.info(`${slug} is no longer offered by the ${storeId} store, so no update is offered for it`);
      }

      const mark: CatalogWithdrawnApps = { version: 1, source: url, slugs };
      await fs.promises.writeFile(tmpPath, JSON.stringify(mark));
      await fs.promises.rename(tmpPath, markPath);
    } catch (error) {
      // Never fails the sync. The previous mark stays, and a listed app is offered whatever it says.
      this.logger.warn(`Failed to record withdrawn apps: ${error instanceof Error ? error.message : String(error)}`);
      await Promise.allSettled([fs.promises.rm(tmpPath, { force: true })]);
    }
  }

  /** The request an install or update makes for an app's files, as this device. */
  private async requestInstallBundle(repoUrl: string, appSlug: string) {
    const deviceId = await this.registrationService.getDeviceId();
    const ciHubApiKey = this.configuration.getConfig().ciHubApiKey;
    const headers: Record<string, string> = {
      'x-device-id': deviceId,
    };
    if (typeof ciHubApiKey === 'string' && ciHubApiKey) {
      headers.Authorization = `Bearer ${ciHubApiKey}`;
      headers['x-device-key'] = ciHubApiKey;
    }
    const organizationId = await this.whois.deviceOrganizationId();
    return axios.get<{ files?: Record<string, string>; deployed?: unknown; code?: unknown }>(`${repoUrl}/store/${appSlug}/install`, {
      timeout: 20_000,
      validateStatus: () => true,
      headers,
      ...(organizationId ? { params: { organizationId } } : {}),
    });
  }

  /**
   * The newest signed list this Hub can have: Portal's, or the one accepted before when Portal sends
   * none, an older one, or one that is not signed by `store`'s keys. Null when there is neither.
   */
  private async currentSignedList(repoUrl: string, repoPath: string, store: SignedStore): Promise<SignedList | null> {
    const accepted = await readAcceptedList(repoPath, store);
    try {
      const response = await axios.get<unknown>(`${repoUrl}/store/signed-list`, { timeout: 20_000, validateStatus: () => true });
      if (response.status !== 200) {
        throw new Error(`Portal answered ${response.status}`);
      }
      const list = openSignedList(response.data, store);
      if (accepted && Date.parse(list.issued_at) < Date.parse(accepted.issued_at)) {
        throw new Error(`it is from ${list.issued_at}, older than the one from ${accepted.issued_at} this Hub has`);
      }
      if (list.issued_at !== accepted?.issued_at) {
        await saveAcceptedList(repoPath, response.data).catch((error: unknown) => {
          this.logger.warn(`Failed to save the signed app list: ${error instanceof Error ? error.message : String(error)}`);
        });
      }
      return list;
    } catch (error) {
      const reason = axios.isAxiosError(error) ? describeNetworkError(error) : error instanceof Error ? error.message : String(error);
      this.logger.warn(`Did not accept the signed app list from ${repoUrl}: ${reason}`);
      return accepted;
    }
  }

  /** Check an app's files against the signed list, and keep them for the install when they pass. */
  private async checkSignature(
    store: SignedStore,
    { repoUrl, repoPath, repoSlug, appSlug, deployed }: { repoUrl: string; repoPath: string; repoSlug: string; appSlug: string; deployed: unknown },
  ): Promise<AppFilesVerdict> {
    // Asked for after the files: a deploy publishes its list first, so this list has the version they came from.
    const list = await this.currentSignedList(repoUrl, repoPath, store);
    if (!list) {
      return { kind: 'refused', reason: 'there is no signed app list to check it against' };
    }
    const installedPath = path.join(this.configuration.get('directories').dataDir, 'apps', repoSlug, appSlug);
    const installed = await readSignatureRecord(installedPath);
    const verdict = checkAppFiles(list, appSlug, deployed, { installed: installed?.environment === store.environment ? installed : null });
    if (verdict.kind === 'signed') {
      await writeSignedBundle(repoPath, appSlug, { ...verdict, list });
    }
    return verdict;
  }

  public async downloadAppFiles(repoUrl: string, repoSlug: string, appSlug: string): Promise<RepoOperationResult> {
    try {
      const repoPath = this.getRepoPath(repoSlug);
      const appPath = path.join(repoPath, 'apps', appSlug);

      this.logger.debug(`Downloading app files for ${appSlug} from ${repoUrl}`);

      // Fetch full install data
      const response = await this.requestInstallBundle(repoUrl, appSlug);
      if (response.status < 200 || response.status >= 300) {
        // Ahead of the plain 403 below: this one says what to do about it.
        const organizationRefusal = portalOrganizationRefusal(response.status, response.data?.code);
        if (organizationRefusal) {
          return { success: false, message: organizationRefusal.messageKey };
        }
        if (response.status === 402) {
          return { success: false, message: 'APP_INSTALL_PORTAL_DOWNLOAD_PAYMENT_REQUIRED' };
        }
        if (response.status === 401) {
          return { success: false, message: 'APP_INSTALL_PORTAL_DOWNLOAD_UNAUTHORIZED' };
        }
        if (response.status === 403) {
          return { success: false, message: 'APP_INSTALL_PORTAL_DOWNLOAD_FORBIDDEN' };
        }
        if (isNoSuchPortalApp(response)) {
          return { success: false, message: 'APP_ERROR_WITHDRAWN_FROM_MARKETPLACE' };
        }
        // Portal answered; the status is the whole story, and it is Portal's to explain. Named
        // so Sentry groups "Portal said 500" apart from "Portal never answered".
        const message = `Failed to fetch app files: ${response.status} ${response.statusText}`;
        this.logger.error(`CI Cloud request failed: ${message}`);
        return { success: false, message, errorCode: PORTAL_HTTP_ERROR_CODE };
      }

      const data = response.data;
      const signedStore = signedStoreFor(repoUrl);
      const verdict = signedStore && (await this.checkSignature(signedStore, { repoUrl, repoPath, repoSlug, appSlug, deployed: data.deployed }));

      if (signedStore && verdict?.kind === 'refused') {
        if (signedStore.refuses) {
          this.logger.error(`Refused the files Portal sent for ${appSlug}: ${verdict.reason}`);
          return { success: false, message: 'APP_INSTALL_SIGNATURE_REFUSED' };
        }
        this.logger.warn(
          `The files Portal sent for ${appSlug} did not pass the signature check, which will refuse them once it is on: ${verdict.reason}`,
        );
      }

      await this.ensureDirectoryWithPermissions(appPath);

      let files: Record<string, string | Buffer> = data.files || {};
      if (verdict?.kind === 'signed') {
        // The install takes its files from the signed bundle. These two are for the checks before it, which read the store's copy.
        files = Object.fromEntries([...verdict.files].filter(([name]) => name === 'config.json' || name === 'docker-compose.json'));
      } else {
        // One left from an earlier download must not be installed in place of these files.
        await removeSignedBundle(repoPath, appSlug);
      }

      if (Object.keys(files).length > 0) {
        for (const [filename, content] of Object.entries(files)) {
          const filePath = fileWithin(appPath, filename);
          await fs.promises.mkdir(path.dirname(filePath), { recursive: true });
          await fs.promises.writeFile(filePath, typeof content === 'string' || Buffer.isBuffer(content) ? content : JSON.stringify(content, null, 2));
        }
      } else {
        this.logger.warn(`No app files found in response for ${appSlug}`);
      }

      return { success: true, message: 'App files downloaded' };
    } catch (err) {
      return this.handleRepoError(err);
    }
  }

  /**
   * Given a repo url, pull it to the repos folder if it exists
   *
   * @param {string} repoUrl
   */
  public async pullRepo(repoUrl: string, slug: string, type = 'git') {
    try {
      if (type === 'ci_cloud_api') {
        const repoPath = this.getRepoPath(slug);
        return this.fetchCiCloudRepo(repoUrl, slug, repoPath);
      }

      await this.cloneRepo(repoUrl, slug, type);

      const [remoteUrl] = this.getRepoBaseUrlAndBranch(repoUrl);

      const repoPath = this.getRepoPath(slug);

      if (!(await this.filesystem.pathExists(repoPath))) {
        this.logger.info(`Repo ${repoUrl} does not exist`);
        return { success: false, message: `Repo ${repoUrl} does not exist` };
      }

      this.logger.debug(`Pulling repo ${repoUrl} to ${repoPath}`);

      const currentBranch = await git.currentBranch({
        fs,
        dir: repoPath,
        fullname: false,
      });
      if (!currentBranch) {
        this.logger.warn(`No current branch found for repo ${repoUrl}. Re-cloning.`);
        return this.replaceRepo(repoUrl, slug);
      }
      const remoteBranchRef = `origin/${currentBranch}`;

      const fetchResult = await git.fetch({
        fs,
        http,
        dir: repoPath,
        url: remoteUrl,
        ref: currentBranch,
        depth: 1,
        singleBranch: true,
        tags: false,
      });
      this.logger.debug('Fetch result:', fetchResult, 'Current branch:', currentBranch);
      const targetSha = await git.resolveRef({
        fs,
        dir: repoPath,
        ref: remoteBranchRef,
      });
      this.logger.debug('Target SHA:', targetSha);
      await git.branch({
        fs,
        dir: repoPath,
        ref: currentBranch,
        object: targetSha,
        force: true,
      });
      await git.checkout({
        fs,
        dir: repoPath,
        ref: currentBranch,
        force: true,
      });

      this.logger.debug(`Pulled repo ${repoUrl} to ${repoPath}`);
      return { success: true, message: '' };
    } catch (error) {
      if (!this.configuration.get('__prod__')) {
        return this.cloneRepo(repoUrl, slug);
      }
      this.logger.warn(`Could not pull ${slug}, cloning it again: ${error instanceof Error ? error.message : String(error)}`);
      return this.replaceRepo(repoUrl, slug);
    }
  }

  /**
   * Clone a git store again beside its folder, and swap the two only once the clone is complete. A
   * store that cannot be reached keeps its last catalog: without it the pages of its installed apps
   * have nothing to show.
   */
  private async replaceRepo(url: string, id: string): Promise<RepoOperationResult> {
    const repoPath = this.getRepoPath(id);
    const incomingId = `.incoming-${crypto.randomUUID()}`;
    const incomingPath = this.getRepoPath(incomingId);

    try {
      const cloned = await this.cloneRepo(url, incomingId);
      if (!cloned.success) {
        return cloned;
      }
      await this.deleteRepo(id);
      await fs.promises.rename(incomingPath, repoPath);
      return cloned;
    } catch (err) {
      return this.handleRepoError(err);
    } finally {
      if (await this.filesystem.pathExists(incomingPath)) {
        await this.filesystem.removeDirectory(incomingPath);
      }
    }
  }

  /**
   * Given a repo id, delete it from the repos folder
   */
  public async deleteRepo(id: string) {
    try {
      const repoPath = this.getRepoPath(id);

      if (!(await this.filesystem.pathExists(repoPath))) {
        this.logger.info(`Repo ${id} does not exist`);
        return { success: false, message: `Repo ${id} does not exist` };
      }

      this.logger.info(`Deleting repo ${id} from ${repoPath}`);
      await this.filesystem.removeDirectory(repoPath);

      this.logger.info(`Deleted repo ${id} from ${repoPath}`);
      return { success: true, message: '' };
    } catch (err) {
      return this.handleRepoError(err);
    }
  }

  public async deleteAllRepos() {
    const { dataDir } = this.configuration.get('directories');
    const repos = await this.filesystem.listFiles(path.join(dataDir, 'repos'));

    for (const repo of repos) {
      await this.deleteRepo(repo);
    }

    return { success: true, message: '' };
  }
}
