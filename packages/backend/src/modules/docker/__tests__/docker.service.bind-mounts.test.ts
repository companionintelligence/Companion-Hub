import os from 'node:os';
import path from 'node:path';
import type { BindMountRef } from '@ci-hub/common/schemas';
import type { AppUrn } from '@ci-hub/common/types';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Real folders and links, which the check walks with lstat.
vi.unmock('node:fs');
vi.unmock('fs');

const fs = (await import('node:fs')).default;
const { DockerService } = await import('../docker.service');
type DockerService = InstanceType<typeof DockerService>;

const HOST = '/host/hub/app-data/ci-marketplace/web';
const APP = 'web:ci-marketplace' as AppUrn;

/**
 * `assertBindMountsSafe` with only what it reads stood in: the mounts Compose resolves per app, where
 * the app's data folder is on the host and in the Hub, and the installed apps.
 */
function guardFor(
  mountsByApp: Record<string, BindMountRef[]>,
  appDataDir: string,
  installed: { appName: string; appStoreSlug: string }[] = [],
  neverStarted: string[] = [],
  withContainers: string[] = [],
) {
  const service = Object.create(DockerService.prototype) as DockerService & Record<string, unknown>;
  const dataDirOf = (urn: AppUrn) => (urn === APP ? appDataDir : `/hub/app-data/${urn}`);
  service.appFilesManager = { getAppPaths: (urn: AppUrn) => ({ appDataDir: dataDirOf(urn), appInstalledDir: '/unused' }) };
  service.appsRepository = { getApps: vi.fn().mockResolvedValue(installed) };
  // Every app has an app.env but the ones never started.
  service.filesystem = { pathExists: async (file: string) => !neverStarted.some((urn) => file === path.join(dataDirOf(urn as AppUrn), 'app.env')) };
  // Compose projects are named by URN here; only the apps in `withContainers` have any, stopped ones counted.
  service.dockerReadFacade = { getComposeProjectName: (urn: AppUrn) => urn };
  service.logger = { warn: vi.fn() };
  service.docker = {
    listContainers: vi.fn(async ({ all, filters }: { all?: boolean; filters: { label: string[] } }) =>
      all && withContainers.some((urn) => filters.label.includes(`com.docker.compose.project=${urn}`)) ? [{ Id: urn }] : [],
    ),
  };
  vi.spyOn(service, 'readAppBindMounts').mockImplementation(async (urn: AppUrn) => {
    const mounts = mountsByApp[urn];
    if (!mounts) {
      throw new Error(`no compose for ${urn}`);
    }
    return mounts;
  });
  (service as unknown as { hostAppDataDirOf: (urn: AppUrn) => string }).hostAppDataDirOf = (urn) =>
    urn === APP ? HOST : `/host/hub/app-data/${urn}`;
  return service;
}

const rw = (service: string, source: string): BindMountRef => ({ service, source, readOnly: false });
const ro = (service: string, source: string): BindMountRef => ({ service, source, readOnly: true });

describe('DockerService.assertBindMountsSafe', () => {
  let appDataDir: string;
  beforeEach(() => {
    appDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bind-mounts-'));
  });
  afterEach(() => {
    fs.rmSync(appDataDir, { recursive: true, force: true });
  });

  it('starts an app whose mounts sit side by side', async () => {
    fs.mkdirSync(path.join(appDataDir, 'data', 'app'), { recursive: true });
    const guard = guardFor({ [APP]: [rw('web', `${HOST}/data/app`), rw('db', `${HOST}/data/db`), ro('web', '/etc/localtime')] }, appDataDir);
    await expect(guard.assertBindMountsSafe(APP)).resolves.toBeUndefined();
  });

  it('refuses a folder inside another the app can write to, as Compose resolved it', async () => {
    const guard = guardFor({ [APP]: [rw('web', `${HOST}/data`), rw('db', `${HOST}/data/db`)] }, appDataDir);
    await expect(guard.assertBindMountsSafe(APP)).rejects.toThrow(
      /"web" mounts a folder inside another folder it can write to: ".*\/data\/db" \(db\) is inside/,
    );
  });

  it('refuses a mount that runs through a link in the data folder, and names it', async () => {
    fs.mkdirSync(path.join(appDataDir, 'data'));
    fs.symlinkSync('/', path.join(appDataDir, 'data', 'db'));
    const guard = guardFor({ [APP]: [rw('db', `${HOST}/data/db`)] }, appDataDir);
    await expect(guard.assertBindMountsSafe(APP)).rejects.toThrow(/"data\/db" in its data folder is a symbolic link/);
  });

  it('refuses an operator folder inside one another app can write to, either way round', async () => {
    const installed = [
      { appName: 'web', appStoreSlug: 'ci-marketplace' },
      { appName: 'sonarr', appStoreSlug: '_user' },
    ];
    const inner = guardFor({ [APP]: [ro('web', '/srv/media/tv')], 'sonarr:_user': [rw('sonarr', '/srv/media')] }, appDataDir, installed);
    await expect(inner.assertBindMountsSafe(APP)).rejects.toThrow(
      /overlaps one another app can write to: "\/srv\/media\/tv" \(web\/web\) is inside "\/srv\/media", which sonarr\/sonarr/,
    );

    const outer = guardFor({ [APP]: [rw('web', '/srv/media')], 'sonarr:_user': [ro('sonarr', '/srv/media/tv')] }, appDataDir, installed);
    await expect(outer.assertBindMountsSafe(APP)).rejects.toThrow(/overlaps one another app can write to/);
  });

  it('lets two apps share the same folder, and leaves other apps alone when the app has no operator folders', async () => {
    const installed = [{ appName: 'sonarr', appStoreSlug: '_user' }];
    const shared = guardFor({ [APP]: [rw('web', '/srv/media')], 'sonarr:_user': [rw('sonarr', '/srv/media')] }, appDataDir, installed);
    await expect(shared.assertBindMountsSafe(APP)).resolves.toBeUndefined();

    const own = guardFor({ [APP]: [rw('web', `${HOST}/data`)] }, appDataDir, installed);
    await expect(own.assertBindMountsSafe(APP)).resolves.toBeUndefined();
    expect(own.readAppBindMounts).toHaveBeenCalledTimes(1);
  });

  it("refuses rather than skips when another app's mounts can't be read", async () => {
    const guard = guardFor({ [APP]: [rw('web', '/srv/media')] }, appDataDir, [{ appName: 'broken', appStoreSlug: '_user' }]);
    await expect(guard.assertBindMountsSafe(APP)).rejects.toThrow(/mounts of "broken" could not be read/);
  });

  it('checks an app that was never started by its data folder, without reading its compose', async () => {
    const installed = [{ appName: 'idle', appStoreSlug: '_user' }];
    const elsewhere = guardFor({ [APP]: [rw('web', '/tmp/probe')] }, appDataDir, installed, ['idle:_user']);
    await expect(elsewhere.assertBindMountsSafe(APP)).resolves.toBeUndefined();
    expect(elsewhere.readAppBindMounts).toHaveBeenCalledTimes(1);

    const inside = guardFor({ [APP]: [rw('web', '/host/hub/app-data/idle:_user/data')] }, appDataDir, installed, ['idle:_user']);
    await expect(inside.assertBindMountsSafe(APP)).rejects.toThrow(
      /overlaps one another app can write to: ".*idle:_user\/data" \(web\/web\) is inside ".*idle:_user", which idle\/\(not started yet\)/,
    );
  });

  it('reads an app that has no app.env but still has containers, and refuses when it cannot', async () => {
    const installed = [{ appName: 'emptied', appStoreSlug: '_user' }];
    const guard = guardFor({ [APP]: [rw('web', '/srv/media/tv')] }, appDataDir, installed, ['emptied:_user'], ['emptied:_user']);
    await expect(guard.assertBindMountsSafe(APP)).rejects.toThrow(/mounts of "emptied" could not be read/);

    const read = guardFor(
      { [APP]: [rw('web', '/srv/media/tv')], 'emptied:_user': [rw('emptied', '/srv/media')] },
      appDataDir,
      installed,
      ['emptied:_user'],
      ['emptied:_user'],
    );
    await expect(read.assertBindMountsSafe(APP)).rejects.toThrow(/is inside "\/srv\/media", which emptied\/emptied/);
  });

  it("refuses a writable mount of a never-started app's data folder itself, or of a folder around it", async () => {
    const installed = [{ appName: 'idle', appStoreSlug: '_user' }];
    const same = guardFor({ [APP]: [rw('web', '/host/hub/app-data/idle:_user/')] }, appDataDir, installed, ['idle:_user']);
    await expect(same.assertBindMountsSafe(APP)).rejects.toThrow(
      /".*idle:_user" \(idle\/\(not started yet\)\) is inside ".*idle:_user\/", which web\/web/,
    );

    const readOnly = guardFor({ [APP]: [ro('web', '/host/hub/app-data/idle:_user')] }, appDataDir, installed, ['idle:_user']);
    await expect(readOnly.assertBindMountsSafe(APP)).resolves.toBeUndefined();

    const around = guardFor({ [APP]: [rw('web', '/host/hub/app-data')] }, appDataDir, installed, ['idle:_user']);
    await expect(around.assertBindMountsSafe(APP)).rejects.toThrow(
      /".*idle:_user" \(idle\/\(not started yet\)\) is inside "\/host\/hub\/app-data", which web\/web/,
    );
  });

  it("reads an app with no app.env when Docker can't list its containers, and stops when the start is cancelled", async () => {
    const installed = [{ appName: 'idle', appStoreSlug: '_user' }];
    const unreachable = guardFor({ [APP]: [rw('web', '/tmp/probe')] }, appDataDir, installed, ['idle:_user']);
    (unreachable.docker as unknown as { listContainers: ReturnType<typeof vi.fn> }).listContainers.mockRejectedValue(new Error('connect ENOENT'));
    await expect(unreachable.assertBindMountsSafe(APP)).rejects.toThrow(/mounts of "idle" could not be read/);
    expect((unreachable.logger as unknown as { warn: ReturnType<typeof vi.fn> }).warn).toHaveBeenCalledWith(expect.stringMatching(/connect ENOENT/));

    const controller = new AbortController();
    const cancelled = guardFor({ [APP]: [rw('web', '/tmp/probe')] }, appDataDir, installed, ['idle:_user']);
    (cancelled.docker as unknown as { listContainers: ReturnType<typeof vi.fn> }).listContainers.mockImplementation(async () => {
      controller.abort();
      throw Object.assign(new Error('The operation was aborted'), { name: 'AbortError' });
    });
    await expect(cancelled.assertBindMountsSafe(APP, controller.signal)).rejects.toMatchObject({ name: 'AbortError' });
    expect(cancelled.readAppBindMounts).toHaveBeenCalledTimes(1);
  });
});
