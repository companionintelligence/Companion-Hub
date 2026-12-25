import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { createServer, type IncomingHttpHeaders } from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mock, type MockProxy } from 'vitest-mock-extended';
import { DATA_DIR } from '@/common/constants';
import type { ConfigurationService } from '@/core/config/configuration.service';
import { FilesystemService } from '@/core/filesystem/filesystem.service';
import type { LoggerService } from '@/core/logger/logger.service';
import { ReposHelpers } from '@/modules/app-stores/repos.helpers';
import type { RegistrationService } from '@/modules/registration/registration.service';
import type { MarketplaceWhoIsService } from '../marketplace-whois.service';
import { PortalClientService } from '../portal-client.service';
import { CI_MARKETPLACE_STORE_SLUG } from '../portal.constants';

const DEVICE_KEY = 'device-key-under-test';
const LAB_KEY = 'lab-device-key-under-test';

const app = (slug: string) => ({ id: slug, slug, name: slug, version: '1.0.0' });

/** A Portal on this machine that serves a store list, marked with an `ETag` the way Portal does it. */
class StandInPortal {
  apps = [app('notes'), app('photos')];
  /** An older Portal sends no `ETag` and takes no notice of `If-None-Match`. */
  knowsEtags = true;
  /** A server that answers 304 whatever it was asked. */
  alwaysUnchanged = false;
  /** Every request for the whole list, oldest first. */
  readonly requests: Array<{ url: string; headers: IncomingHttpHeaders; status: number }> = [];

  private readonly server = createServer((request, reply) => {
    const url = request.url ?? '';
    if (!/^\/api\/store(\?|$)/.test(url)) {
      // Descriptions, and the check whether an app missing from the list is still offered.
      reply.writeHead(404, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: 'App not found' }));
      return;
    }

    // A lab device gets a list of its own, and that one carries no `ETag`.
    const isLab = request.headers['x-device-key'] === LAB_KEY;
    const body = JSON.stringify(isLab ? [...this.apps, app('unreleased')] : this.apps);
    const etag = this.knowsEtags && !isLab ? `W/"${createHash('md5').update(body).digest('hex')}"` : null;
    const status = this.alwaysUnchanged || (etag && request.headers['if-none-match'] === etag) ? 304 : 200;
    this.requests.push({ url, headers: request.headers, status });
    reply.writeHead(status, { 'Content-Type': 'application/json', ...(etag ? { ETag: etag } : {}) }).end(status === 304 ? undefined : body);
  });

  get address(): string {
    return `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  get statuses(): number[] {
    return this.requests.map(({ status }) => status);
  }

  start(): Promise<void> {
    return new Promise((resolve) => this.server.listen(0, '127.0.0.1', resolve));
  }

  stop(): Promise<unknown> {
    this.server.closeAllConnections();
    return new Promise((resolve) => this.server.close(resolve));
  }
}

/**
 * Most of the time Portal's store list is the one the Hub got last time. These run the store sync and the list
 * kept in memory against a Portal on this machine, so what counts is what goes over the wire and lands on disk.
 */
describe('the saved store list', () => {
  let portal: StandInPortal;
  let logger: MockProxy<LoggerService>;

  beforeEach(async () => {
    portal = new StandInPortal();
    await portal.start();
    logger = mock<LoggerService>();
    vi.stubEnv('CI_PORTAL_INTERNAL_URL', '');
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await portal.stop();
  });

  /** A Hub that has just started: nothing in memory, and on disk what earlier ones left there. */
  function startHub({ key = DEVICE_KEY }: { key?: string } = {}) {
    const config = { ciCloudUrl: portal.address, ciHubApiKey: key, directories: { dataDir: DATA_DIR } };
    const configuration = mock<ConfigurationService>();
    configuration.getConfig.mockReturnValue(config as never);
    configuration.get.mockImplementation(((name: keyof typeof config) => config[name]) as never);
    const repos = new ReposHelpers(
      logger,
      configuration,
      new FilesystemService(logger),
      mock<RegistrationService>(),
      mock<MarketplaceWhoIsService>(),
    );
    const client = new PortalClientService(configuration);

    return {
      sync: (address = portal.address, slug: string = CI_MARKETPLACE_STORE_SLUG) => repos.pullRepo(`${address}/api`, slug, 'ci_cloud_api'),
      catalog: () => client.fetchStoreCatalog({ bypassCache: true }),
    };
  }

  const inStore = (...names: string[]) => path.join(DATA_DIR, 'repos', CI_MARKETPLACE_STORE_SLUG, ...names);
  const savedList = inStore('store-list.json');
  const read = (file: string) => fs.promises.readFile(file, 'utf-8') as Promise<string>;
  const indexedApps = async () => (JSON.parse(await read(inStore('catalog-index.json'))) as { slugs: string[] }).slugs;

  describe('the store sync', () => {
    it('downloads the list once and then only asks whether it changed', async () => {
      const hub = startHub();

      await expect(hub.sync()).resolves.toMatchObject({ success: true });
      await expect(hub.sync()).resolves.toMatchObject({ success: true });
      // A restart is no reason to download it again either.
      await expect(startHub().sync()).resolves.toMatchObject({ success: true });

      expect(portal.statuses).toEqual([200, 304, 304]);
      expect(portal.requests[0].headers).not.toHaveProperty('if-none-match');
      expect(portal.requests[2].headers).toMatchObject({ 'cache-control': 'no-cache', pragma: 'no-cache' });
      expect(portal.requests.map(({ url }) => url)).toEqual(['/api/store', '/api/store', '/api/store']);
      expect(await indexedApps()).toEqual(['notes', 'photos']);
    });

    it('takes over a list that lost an app, and keeps to that one', async () => {
      const hub = startHub();
      await hub.sync();
      portal.apps = [app('notes')];

      await hub.sync();
      await hub.sync();

      expect(portal.statuses).toEqual([200, 200, 304]);
      expect(await indexedApps()).toEqual(['notes']);
    });

    it('retries an app that failed, although the list is still the same', async () => {
      const hub = startHub();
      const writeFile = fs.promises.writeFile;
      const fullDisk = vi.spyOn(fs.promises, 'writeFile').mockImplementation((file, ...rest) => {
        return String(file).startsWith(inStore('apps', 'photos')) ? Promise.reject(new Error('ENOSPC')) : writeFile(file, ...rest);
      });
      await expect(hub.sync()).resolves.toMatchObject({ success: false });
      expect(await indexedApps()).toEqual(['notes']);
      fullDisk.mockRestore();

      await expect(hub.sync()).resolves.toMatchObject({ success: true });

      expect(portal.statuses).toEqual([200, 304]);
      expect(await indexedApps()).toEqual(['notes', 'photos']);
      expect(JSON.parse(await read(inStore('apps', 'photos', 'config.json')))).toMatchObject({ slug: 'photos', version: '1.0.0' });
    });

    it('still finds an installed app that is no longer offered', async () => {
      const hub = startHub();
      await hub.sync();
      await fs.promises.mkdir(path.join(DATA_DIR, 'apps', CI_MARKETPLACE_STORE_SLUG, 'gone'), { recursive: true });

      await hub.sync();

      expect(portal.statuses).toEqual([200, 304]);
      expect(JSON.parse(await read(inStore('catalog-withdrawn.json')))).toMatchObject({ slugs: ['gone'] });
    });

    it.each<[string, (list: Record<string, unknown>) => string]>([
      ['was cut off', (list) => JSON.stringify(list).slice(0, -20)],
      ['is empty', () => ''],
      ['is in another format', (list) => JSON.stringify({ ...list, version: 2 })],
      ['came from another address', (list) => JSON.stringify({ ...list, source: 'https://portal.example.com/api' })],
      ['has no ETag', (list) => JSON.stringify({ ...list, etag: undefined })],
      ['has no apps', (list) => JSON.stringify({ ...list, apps: undefined })],
    ])('asks for the whole list when the saved one %s', async (_state, damage) => {
      const hub = startHub();
      await hub.sync();
      await fs.promises.writeFile(savedList, damage(JSON.parse(await read(savedList)) as Record<string, unknown>));

      await expect(hub.sync()).resolves.toMatchObject({ success: true });
      await hub.sync();

      expect(portal.requests[1].headers).not.toHaveProperty('if-none-match');
      // The second one put the saved list right.
      expect(portal.statuses).toEqual([200, 200, 304]);
    });

    it('works with a Portal that knows no ETag', async () => {
      portal.knowsEtags = false;
      const hub = startHub();

      await expect(hub.sync()).resolves.toMatchObject({ success: true });
      await expect(hub.sync()).resolves.toMatchObject({ success: true });

      expect(portal.statuses).toEqual([200, 200]);
      expect(portal.requests[1].headers).not.toHaveProperty('if-none-match');
      expect(await indexedApps()).toEqual(['notes', 'photos']);
    });

    it('follows a Portal that goes back to knowing no ETag', async () => {
      const hub = startHub();
      await hub.sync();
      portal.knowsEtags = false;
      portal.apps = [app('notes'), app('photos'), app('music')];

      await expect(hub.sync()).resolves.toMatchObject({ success: true });

      expect(portal.statuses).toEqual([200, 200]);
      expect(await indexedApps()).toEqual(['notes', 'photos', 'music']);
    });

    it('keeps the lists of two stores apart', async () => {
      const other = new StandInPortal();
      other.apps = [app('garden')];
      await other.start();
      try {
        const hub = startHub();
        for (let round = 0; round < 2; round++) {
          await hub.sync();
          await hub.sync(other.address, 'other-store');
        }

        expect(portal.statuses).toEqual([200, 304]);
        expect(other.statuses).toEqual([200, 304]);
        expect(await indexedApps()).toEqual(['notes', 'photos']);
      } finally {
        await other.stop();
      }
    });

    it('leaves one whole list behind when two run at once', async () => {
      const hub = startHub();

      await Promise.all([hub.sync(), hub.sync()]);
      await hub.sync();

      expect(portal.statuses).toEqual([200, 200, 304]);
      expect((await fs.promises.readdir(inStore())).filter((name) => String(name).endsWith('.tmp'))).toEqual([]);
    });

    it('does not fail because the list could not be saved', async () => {
      const hub = startHub();
      const rename = fs.promises.rename;
      vi.spyOn(fs.promises, 'rename').mockImplementation((from, to) => (to === savedList ? Promise.reject(new Error('EACCES')) : rename(from, to)));

      await expect(hub.sync()).resolves.toMatchObject({ success: true });

      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('EACCES'));
      expect(await indexedApps()).toEqual(['notes', 'photos']);
      expect((await fs.promises.readdir(inStore())).sort()).toEqual(['apps', 'catalog-index.json']);
    });

    it('does not take "nothing has changed" for an empty store when it has no list', async () => {
      portal.alwaysUnchanged = true;

      await expect(startHub().sync()).resolves.toMatchObject({ success: false });

      expect(fs.existsSync(inStore('catalog-index.json'))).toBe(false);
    });
  });

  describe('the list in memory', () => {
    it('comes from the saved one for as long as Portal says it is current', async () => {
      const hub = startHub();
      await hub.sync();

      await expect(hub.catalog()).resolves.toEqual(portal.apps);

      expect(portal.statuses).toEqual([200, 304]);
      expect(portal.requests[1].url).toBe('/api/store');
      expect(portal.requests[1].headers).toMatchObject({ 'x-device-key': DEVICE_KEY, 'cache-control': 'no-cache' });
    });

    it('is the new one once the list changed', async () => {
      const hub = startHub();
      await hub.sync();
      portal.apps = [app('notes'), app('music')];

      await expect(hub.catalog()).resolves.toEqual([app('notes'), app('music')]);

      expect(portal.statuses).toEqual([200, 200]);
    });

    it('is the list of its own that a lab device gets', async () => {
      const hub = startHub({ key: LAB_KEY });
      await hub.sync();

      await expect(hub.catalog()).resolves.toEqual([...portal.apps, app('unreleased')]);
      await hub.sync();

      // The sync asks without the key, so the public list stays the saved one.
      expect(portal.statuses).toEqual([200, 200, 304]);
      expect(await indexedApps()).toEqual(['notes', 'photos']);
    });

    it('is downloaded when nothing was saved yet', async () => {
      await expect(startHub().catalog()).resolves.toEqual(portal.apps);

      expect(portal.statuses).toEqual([200]);
      expect(portal.requests[0].headers).not.toHaveProperty('if-none-match');
    });
  });
});
