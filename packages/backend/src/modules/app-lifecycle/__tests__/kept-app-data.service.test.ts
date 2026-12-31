import os from 'node:os';
import path from 'node:path';
import { mock, type MockProxy } from 'vitest-mock-extended';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ConfigurationService } from '@/core/config/configuration.service';
import type { LoggerService } from '@/core/logger/logger.service';
import type { SSEService } from '@/core/sse/sse.service';
import type { AppStoreRepository } from '@/modules/app-stores/app-store.repository';
import type { AppsRepository } from '@/modules/apps/apps.repository';
import type { AppVolumeArchiveService } from '@/modules/docker/app-volume-archive.service';
import type { AppUrn } from '@ci-hub/common/types';

// Real files: what matters is where they are afterwards.
vi.unmock('node:fs');
vi.unmock('fs');

const fs = (await import('node:fs')).default;
const { FilesystemService } = await import('@/core/filesystem/filesystem.service');
const { AppFilesManager } = await import('@/modules/apps/app-files-manager');
const { KeptAppDataService, storeIdentity } = await import('../kept-app-data.service');

const git = (url: string, slug = 'community') => ({ slug, type: 'git', url });

describe('storeIdentity', () => {
  it('tells two stores of one slug apart by their address', () => {
    expect(storeIdentity(git('https://git.example/a/apps'))).not.toBe(storeIdentity(git('https://git.example/b/apps')));
  });

  it('is the same for one address however it was typed, and holds no password', () => {
    const plain = storeIdentity(git('https://git.example/a/apps'));

    expect(storeIdentity(git('https://me:secret@git.example/a/apps.git'))).toBe(plain);
    expect(storeIdentity(git('https://git.example/a/apps/'))).toBe(plain);
    expect(plain).not.toContain('secret');
  });

  it('stays the same for the official store when the Hub moves to another Portal', () => {
    const official = (url: string) => storeIdentity({ slug: 'ci-marketplace', type: 'ci_cloud_api', url });

    expect(official('https://hub.ci.computer/api')).toBe(official('https://dev.example/api'));
    expect(storeIdentity(git('https://git.example/a/apps', 'ci-marketplace'))).toBeNull();
  });
});

describe('KeptAppDataService', () => {
  const appUrn = 'notes:community' as AppUrn;
  const stores = new Map<string, { slug: string; type: string; url: string }>();
  let scratch: string;
  let appStores: MockProxy<AppStoreRepository>;
  let appsRepository: MockProxy<AppsRepository>;
  let volumes: MockProxy<AppVolumeArchiveService>;
  let sse: MockProxy<SSEService>;
  let service: InstanceType<typeof KeptAppDataService>;

  const inData = (...parts: string[]) => path.join(scratch, 'data', ...parts);
  const appData = (urn: AppUrn) => path.join(scratch, 'app-data', ...urn.split(':').reverse());

  const write = async (file: string, text: string) => {
    await fs.promises.mkdir(path.dirname(file), { recursive: true });
    await fs.promises.writeFile(file, text);
  };
  /** What an uninstall without Delete all data leaves of an app. */
  const leaveDataOf = async (urn: AppUrn) => {
    const [name, store] = urn.split(':') as [string, string];
    await write(path.join(appData(urn), 'data', 'notes.db'), 'private notes');
    await write(inData('state', 'app-env', store, name, 'app.env'), 'DB_PASSWORD=old');
    await write(inData('user-config', store, name, 'docker-compose.yml'), 'services: {}');
  };
  const exists = (file: string) => fs.existsSync(file);

  beforeEach(async () => {
    scratch = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'kept-app-data-'));
    stores.clear();
    stores.set('community', git('https://git.example/first/apps'));
    stores.set('ci-marketplace', { slug: 'ci-marketplace', type: 'ci_cloud_api', url: 'https://hub.ci.computer/api' });

    const logger = mock<LoggerService>();
    const configuration = mock<ConfigurationService>();
    configuration.getConfig.mockReturnValue({
      directories: { dataDir: inData(), appDataDir: path.join(scratch, 'app-data') },
      rootFolderHost: '/srv/hub',
      userSettings: {},
    } as never);
    const filesystem = new FilesystemService(logger);
    appStores = mock<AppStoreRepository>();
    appStores.getAppStoreBySlug.mockImplementation((async (slug: string) => stores.get(slug)) as never);
    appsRepository = mock<AppsRepository>();
    appsRepository.getApps.mockResolvedValue([]);
    volumes = mock<AppVolumeArchiveService>();
    volumes.setAsideVolumes.mockResolvedValue([]);
    sse = mock<SSEService>();
    service = new KeptAppDataService(
      logger,
      configuration,
      filesystem,
      appsRepository,
      appStores,
      new AppFilesManager(configuration, filesystem, logger),
      volumes,
      sse,
    );
  });

  afterEach(async () => {
    await fs.promises.rm(scratch, { recursive: true, force: true });
  });

  it('gives an app its data back when it is installed again from the same store', async () => {
    await service.record(appUrn);
    await leaveDataOf(appUrn);

    await expect(service.claimForInstall(appUrn)).resolves.toEqual([]);

    expect(exists(path.join(appData(appUrn), 'data', 'notes.db'))).toBe(true);
    expect(exists(inData('user-config', 'community', 'notes', 'docker-compose.yml'))).toBe(true);
    expect(volumes.setAsideVolumes).not.toHaveBeenCalled();
    expect(sse.emit).not.toHaveBeenCalled();
  });

  it('keeps the old data aside, and starts the app empty, when another store has taken the slug', async () => {
    await service.record(appUrn);
    await leaveDataOf(appUrn);
    stores.set('community', git('https://git.example/second/apps'));
    volumes.setAsideVolumes.mockResolvedValue(['set-aside_notes_community_db']);

    const places = await service.claimForInstall(appUrn);

    expect(exists(appData(appUrn))).toBe(false);
    expect(exists(inData('state', 'app-env', 'community', 'notes'))).toBe(false);
    expect(exists(inData('user-config', 'community', 'notes'))).toBe(false);

    const [aside] = await fs.promises.readdir(path.dirname(appData(appUrn)));
    expect(aside).toMatch(/^\.set-aside-notes-/);
    expect(await fs.promises.readFile(path.join(path.dirname(appData(appUrn)), aside as string, 'data', 'notes.db'), 'utf8')).toBe('private notes');
    expect(await fs.promises.readFile(inData('state', 'app-env', 'community', aside as string, 'app.env'), 'utf8')).toBe('DB_PASSWORD=old');
    expect(exists(inData('user-config', 'community', aside as string, 'docker-compose.yml'))).toBe(true);

    expect(places).toEqual([
      `/srv/hub/user-config/community/${aside}`,
      inData('state', 'app-env', 'community', aside as string),
      `/srv/hub/app-data/community/${aside}`,
      'Docker volume set-aside_notes_community_db',
    ]);
    expect(sse.emit).toHaveBeenCalledWith('app', { event: 'earlier_data_set_aside', appUrn, warningDetail: places.join('\n') });
  });

  it('does not hand the second store’s data to the first one when it comes back', async () => {
    await service.record(appUrn);
    stores.set('community', git('https://git.example/second/apps'));
    await service.claimForInstall(appUrn);
    await leaveDataOf(appUrn);
    stores.set('community', git('https://git.example/first/apps'));

    await expect(service.claimForInstall(appUrn)).resolves.toHaveLength(3);
  });

  it('never gives a custom app the data of an earlier one, which nothing shows to be the same', async () => {
    const custom = 'notes:_user' as AppUrn;
    stores.set('_user', git('', '_user'));
    await service.record(custom);
    await leaveDataOf(custom);

    await expect(service.claimForInstall(custom)).resolves.toHaveLength(3);
    expect(exists(appData(custom))).toBe(false);
  });

  it.each([
    ['our own app of the official store', 'notes:ci-marketplace', 0],
    ["an outside developer's app of the official store", 'notes_acme:ci-marketplace', 3],
    ['an app of another store', 'notes:community', 3],
  ])('data with no record, from before records were kept: %s', async (_what, urn, setAside) => {
    await leaveDataOf(urn as AppUrn);

    await expect(service.claimForInstall(urn as AppUrn)).resolves.toHaveLength(setAside);
  });

  it('gives a retried install back what its first attempt wrote', async () => {
    await service.claimForInstall(appUrn);
    await leaveDataOf(appUrn);

    await expect(service.claimForInstall(appUrn)).resolves.toEqual([]);
  });

  it('sees that another app had the same Compose project', async () => {
    const other = 'a:b_community' as AppUrn;
    stores.set('b_community', git('https://git.example/b/apps', 'b_community'));
    await service.record(other);

    await service.claimForInstall('a_b:community' as AppUrn);

    expect(volumes.setAsideVolumes).toHaveBeenCalledWith('a_b:community', expect.any(String));
  });

  it('records the apps that were installed before records were kept', async () => {
    appsRepository.getApps.mockResolvedValue([{ appName: 'notes', appStoreSlug: 'community' }] as never);
    await service.onApplicationBootstrap();
    await leaveDataOf(appUrn);

    await expect(service.claimForInstall(appUrn)).resolves.toEqual([]);
  });

  it('stops the install when a volume can’t be moved aside, with every folder still in place', async () => {
    await leaveDataOf(appUrn);
    volumes.setAsideVolumes.mockRejectedValue(new Error('no space left'));

    await expect(service.claimForInstall(appUrn)).rejects.toThrow('no space left');

    expect(exists(path.join(appData(appUrn), 'data', 'notes.db'))).toBe(true);
  });
});
