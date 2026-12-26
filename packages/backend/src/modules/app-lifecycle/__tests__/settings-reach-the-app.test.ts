import { createAppUrn } from '@/common/helpers/app-helpers';
import { ConfigurationService } from '@/core/config/configuration.service';
import { FilesystemService } from '@/core/filesystem/filesystem.service';
import type { LifecycleActor } from '@/core/portal/lifecycle-actor';
import { AppFilesManager } from '@/modules/apps/app-files-manager';
import { AppHelpers } from '@/modules/apps/app.helpers';
import { AppsReadService } from '@/modules/apps/apps-read.service';
import { AppsRepository } from '@/modules/apps/apps.repository';
import { AppsService } from '@/modules/apps/apps.service';
import { InstallPipelineTracker } from '@/modules/apps/install-pipeline.tracker';
import { EnvUtils } from '@/modules/env/env.utils';
import { ImageSizeService } from '@/modules/marketplace/image-size.service';
import { MarketplaceService } from '@/modules/marketplace/marketplace.service';
import { AppEventsQueue } from '@/modules/queue/entities/app-events';
import { environmentFromCompose, hasCompose } from '@/tests/utils/real-compose';
import { APP_ASYNC_MUTEX } from '@/utils/mutex/mutex.module';
import type { AppInfo } from '@ci-hub/common/schemas';
import { Test } from '@nestjs/testing';
import { fromPartial } from '@total-typescript/shoehorn';
import { describe, expect, it, vi } from 'vitest';
import { mock } from 'vitest-mock-extended';
import { AppLifecycleService } from '../app-lifecycle.service';
import { AppOperationRegistry } from '../app-operation-registry';

const URN = createAppUrn('notes', 'some-store');
const ACTOR: LifecycleActor = { kind: 'exempt', principal: 'cli' };

const field = (type: string, name: string, more: object = {}) => ({ type, env_variable: name, label: name, required: false, ...more });
const INFO = fromPartial<AppInfo>({
  id: 'notes',
  urn: URN,
  name: 'Notes',
  port: 8080,
  cihub_app_version: 1,
  exposable: true,
  form_fields: [
    field('text', 'SITE_NAME', { default: 'Notes' }),
    field('password', 'ADMIN_PASSWORD', { min: 8, max: 12 }),
    field('text', 'MOTTO'),
    field('password', 'DB_PASSWORD'),
    field('text', 'SMTP_HOST', { default: '' }),
    field('random', 'SECRET_KEY', { min: 32 }),
    field('text', 'CHANNEL', { default: '$APP_PORT # notes' }),
    field('password', 'SYNC_PASSWORD'),
    field('app_base_url', 'NOTES_URL'),
  ],
} as never);

type Settings = Record<string, unknown>;
type Row = { id: number; appName: string; appStoreSlug: string; status: string; config: Settings } & Record<string, unknown>;

/**
 * A Hub with one app. Its row and its `app.env` are in memory. The services that take, save, write and
 * show the settings are the real ones, and a queued command writes `app.env` as the worker does.
 */
async function hub(app: { config?: Settings | null; status?: string; appEnv?: string; newerListing?: unknown[] } = {}) {
  let appEnv = app.appEnv ?? '';
  let row: Row | undefined =
    app.config === undefined
      ? undefined
      : {
          id: 1,
          appName: 'notes',
          appStoreSlug: 'some-store',
          port: 8080,
          exposureMode: 'local',
          status: app.status ?? 'stopped',
          config: app.config as Settings,
        };

  const queue = mock<AppEventsQueue>();
  const files = mock<AppFilesManager>();
  files.getAppEnv.mockImplementation(async () => ({ path: '/app.env', content: appEnv }));
  files.writeAppEnv.mockImplementation(async (_urn, content) => {
    appEnv = content;
  });
  files.getInstalledAppInfo.mockResolvedValue(INFO);
  files.getUserComposeFile.mockResolvedValue({ path: '', content: null });
  files.getUserEnv.mockResolvedValue({ path: '', content: null });
  files.getDockerComposeJson.mockResolvedValue({ path: '', content: null });

  const repository = mock<AppsRepository>();
  repository.getAppByUrn.mockImplementation(async () => row as never);
  repository.getApps.mockImplementation(async () => (row ? [row] : []) as never);
  repository.getAppsByDomain.mockResolvedValue([]);
  repository.getAppsByLocalSubdomain.mockResolvedValue([]);
  repository.getAppsByPort.mockResolvedValue([]);
  repository.createApp.mockImplementation(async (created) => {
    row = { id: 1, ...created } as unknown as Row;
    return row as never;
  });
  repository.updateAppById.mockImplementation(async (_id, patch) => {
    row = { ...(row as Row), ...patch };
    return row as never;
  });

  const config = mock<ConfigurationService>();
  config.getConfig.mockReturnValue(
    fromPartial({
      architecture: 'amd64',
      internalIp: '127.0.0.1',
      envFilePath: '/data/.env',
      rootFolderHost: '/opt/ci-hub',
      userSettings: { appDataPath: '/opt/ci-hub', localDomain: 'lan' },
    }),
  );

  const marketplace = mock<MarketplaceService>();
  marketplace.getAppInfoFromAppStoreOrInstalled.mockResolvedValue({ ...INFO, form_fields: (app.newerListing as never) ?? INFO.form_fields });
  marketplace.resolveAppDescription.mockImplementation(async (_urn, info) => info as never);
  marketplace.getAppUpdateInfo.mockResolvedValue({ latestVersion: 1, latestDockerVersion: '1.0.0' } as never);
  const images = mock<ImageSizeService>();
  images.verifyAppArchitecture.mockResolvedValue(null);
  const filesystem = mock<FilesystemService>();
  filesystem.readTextFile.mockResolvedValue('');
  const appsService = mock<AppsService>();
  appsService.getInstallQueueState.mockResolvedValue({ active: null, queued: [] } as never);

  const module = await Test.createTestingModule({
    providers: [
      AppLifecycleService,
      AppsReadService,
      AppHelpers,
      EnvUtils,
      AppOperationRegistry,
      InstallPipelineTracker,
      { provide: AppEventsQueue, useValue: queue },
      { provide: AppFilesManager, useValue: files },
      { provide: AppsRepository, useValue: repository },
      { provide: ConfigurationService, useValue: config },
      { provide: MarketplaceService, useValue: marketplace },
      { provide: ImageSizeService, useValue: images },
      { provide: FilesystemService, useValue: filesystem },
      { provide: AppsService, useValue: appsService },
      { provide: APP_ASYNC_MUTEX, useValue: { acquire: async () => () => undefined } },
    ],
  })
    .useMocker(() => mock())
    .compile();
  const service = module.get(AppLifecycleService);
  const helpers = module.get(AppHelpers);

  // `installApp` answers before its command has run, so a test waits for it here.
  let command: Promise<void> = Promise.resolve();
  queue.publish.mockImplementation(async (event) => {
    command = helpers.generateEnvFile(URN, (event as { form: Settings }).form as never);
    await command;
    return { success: true, message: 'OK' } as never;
  });

  return {
    install: async (form: Settings) => {
      await service.installApp({ appUrn: URN, form, actor: ACTOR });
      await command;
    },
    saveSettings: (form: Settings) => service.updateAppConfig({ appUrn: URN, form, actor: ACTOR }),
    /** Once the new version is in, an update applies the saved settings again. */
    update: async () => {
      await service.updateApp({ appUrn: URN, performBackup: false, actor: ACTOR });
      await vi.waitFor(() => expect(row?.status).not.toBe('updating'));
    },
    /** What the settings page opens with. */
    settings: async () => (await module.get(AppsReadService).getApp(URN)).app?.config as Settings,
    /** As every start, restart, app update and Hub update does. */
    rewriteAppEnv: () => helpers.generateEnvFile(URN, row?.config as never),
    line: (name: string) => appEnv.split('\n').find((line) => line.startsWith(`${name}=`)),
    appEnv: () => appEnv,
    commands: () => queue.publish.mock.calls.map(([event]) => event.command),
  };
}

/** A setting of an app that an older Hub installed: saved as it was typed, and written the same way. */
async function hubWithOlderApp(config: Settings, status?: string) {
  const older = await hub({ config, status });
  await older.rewriteAppEnv();
  return older;
}

const ENTERED = {
  dollar: 'pa$word1x',
  'dollar in braces': '${HOME}',
  'two dollars': 'pa$$word',
  hash: 'pass #word',
  'double quotes': '"quoted"',
  'single quotes': "'quoted'",
  'one quote': '"half',
  'both quotes': `it's "$five"`,
  backslash: 'back\\slash $x\\',
  'spaces at the ends': '  spaces  ',
  'non-ASCII letters': ' größe-日本-$ü ',
  'line breaks': 'one\n$two\r\nthree',
};

describe.skipIf(!hasCompose)('a setting as a real Docker Compose hands it to the app', () => {
  it.each(Object.entries(ENTERED))('is exact after an install: %s', async (_, entered) => {
    const app = await hub();
    await app.install({ SITE_NAME: entered, DB_PASSWORD: entered });

    const environment = environmentFromCompose(app.appEnv(), ['SITE_NAME', 'DB_PASSWORD', 'APP_PORT']);
    const exact = { SITE_NAME: entered, DB_PASSWORD: entered, APP_PORT: '8080' };
    expect(environment).toEqual({ fromFile: exact, fromName: exact });
    expect(await app.settings()).toMatchObject({ SITE_NAME: entered, DB_PASSWORD: entered });
  });

  it.each(Object.entries(ENTERED))('is exact after a change in the settings: %s', async (_, entered) => {
    const app = await hubWithOlderApp({ DB_PASSWORD: 'plain' });
    await app.saveSettings({ ...(await app.settings()), DB_PASSWORD: entered });

    expect(environmentFromCompose(app.appEnv(), ['DB_PASSWORD']).fromFile).toEqual({ DB_PASSWORD: entered });
    expect(await app.settings()).toMatchObject({ DB_PASSWORD: entered });
  });

  it('shows the value an older Hub shortened, which is what the app runs on', async () => {
    const app = await hubWithOlderApp({ SITE_NAME: 'Tom #1', ADMIN_PASSWORD: 'pa$word1x', DB_PASSWORD: '$SITE_NAME "db"' });
    const { fromFile } = environmentFromCompose(app.appEnv(), ['SITE_NAME', 'ADMIN_PASSWORD', 'DB_PASSWORD']);

    expect(fromFile).toEqual({ SITE_NAME: 'Tom', ADMIN_PASSWORD: 'pa', DB_PASSWORD: 'Tom "db"' });
    expect(await app.settings()).toMatchObject(fromFile);
  });
});

describe.skipIf(!hasCompose)('an app whose password took in the lines below it in app.env', () => {
  const names = ['SITE_NAME', 'ADMIN_PASSWORD', 'MOTTO', 'DB_PASSWORD'];

  it('keeps what a real Docker Compose gives it when another setting is saved', async () => {
    const app = await hubWithOlderApp({ SITE_NAME: 'Tom', ADMIN_PASSWORD: "'secret", MOTTO: 'Hello', DB_PASSWORD: "'secret" });
    const before = environmentFromCompose(app.appEnv(), names).fromFile;
    await app.saveSettings({ ...(await app.settings()), SITE_NAME: 'Jo' });

    expect(before).toEqual({ SITE_NAME: 'Tom', ADMIN_PASSWORD: 'secret\nMOTTO=Hello\nDB_PASSWORD=' });
    expect(environmentFromCompose(app.appEnv(), names).fromFile).toEqual({ ...before, SITE_NAME: 'Jo' });
  });

  it('keeps it too when a generated password is among those lines and the page shows only the text', async () => {
    const app = await hubWithOlderApp({ SITE_NAME: 'Tom', DB_PASSWORD: "'secret", SYNC_PASSWORD: "'secret" });
    const before = environmentFromCompose(app.appEnv(), names).fromFile;
    const shown = await app.settings();
    await app.saveSettings({ ...shown, SITE_NAME: 'Jo' });

    expect(before.DB_PASSWORD).toMatch(/^secret\nSMTP_HOST=\nSECRET_KEY=\w{32}/);
    expect(shown.DB_PASSWORD).toBe("'secret");
    expect(environmentFromCompose(app.appEnv(), names).fromFile).toEqual({ ...before, SITE_NAME: 'Jo' });
  });
});

describe('app settings in app.env', () => {
  it('keep a plain value as it was written before, byte for byte', async () => {
    const plain = { SITE_NAME: "Tom's site: 100% größer", ADMIN_PASSWORD: 'Tr0ub4dor&3', DB_PASSWORD: 'a\\b#c=d "e"', CHANNEL: '', openPort: true };
    const app = await hub();
    await app.install(plain);

    // A Hub without this change saved a setting as it was entered.
    expect(app.appEnv()).toBe((await hubWithOlderApp(plain)).appEnv());
    expect(app.appEnv()).toContain('\nSITE_NAME=Tom\'s site: 100% größer\nADMIN_PASSWORD=Tr0ub4dor&3\nDB_PASSWORD=a\\b#c=d "e"\n');
  });

  it("keep a listing's own default as its author wrote it", async () => {
    const [leftOut, sent] = [await hub(), await hub()];
    await leftOut.install({});
    await sent.install({ CHANNEL: '$APP_PORT # notes' });

    expect(leftOut.line('CHANNEL')).toBe('CHANNEL=$APP_PORT # notes');
    expect(sent.line('CHANNEL')).toBe('CHANNEL=$APP_PORT # notes');
  });

  it("write a base address as older Hubs did, because the Hub compares it with the app's own", async () => {
    const app = await hub();
    await app.install({ NOTES_URL: 'https://notes.example/$team/' });

    expect(app.line('NOTES_URL')).toBe('NOTES_URL=https://notes.example/$team');
  });

  it("are checked against a field's rules as they were entered, not as they are saved", async () => {
    const app = await hub();
    const entered = `12 '$letters`;
    await app.install({ ADMIN_PASSWORD: entered });

    expect(app.line('ADMIN_PASSWORD')).toBe(`ADMIN_PASSWORD="12 '\\$letters"`);
    await expect(app.install({ ADMIN_PASSWORD: `${entered}s` })).rejects.toThrow('APP_INSTALL_FORM_ERROR_INVALID');
  });
});

describe('an app installed by an older Hub', () => {
  const OLD = { SITE_NAME: 'Tom #1', ADMIN_PASSWORD: 'pa$word1x', DB_PASSWORD: '"quoted"', openPort: true };

  it('keeps its app.env byte for byte when the Hub writes it again', async () => {
    const app = await hubWithOlderApp(OLD);
    const before = app.appEnv();
    await app.rewriteAppEnv();

    expect(app.appEnv()).toBe(before);
    expect(before).toContain('\nSITE_NAME=Tom #1\nADMIN_PASSWORD=pa$word1x\nDB_PASSWORD="quoted"\n');
  });

  it('changes nothing when its settings are saved as they are', async () => {
    const app = await hubWithOlderApp({ ...OLD, MOTTO: ' Be kind ' }, 'running');
    const before = app.appEnv();
    await app.saveSettings(await app.settings());

    expect(app.commands()).toEqual([]);
    expect(app.appEnv()).toBe(before);
  });

  it('changes nothing when an app update applies its saved settings again', async () => {
    const app = await hubWithOlderApp(OLD);
    const before = app.appEnv();
    await app.update();

    expect(app.commands()).toEqual(['update']);
    expect(app.appEnv()).toBe(before);
    expect(await app.settings()).toMatchObject({ ADMIN_PASSWORD: 'pa' });
  });

  it('keeps every other line when one setting changes', async () => {
    const app = await hubWithOlderApp(OLD);
    const before = app.appEnv();
    await app.saveSettings({ ...(await app.settings()), SITE_NAME: 'Tom & Jo #2' });

    expect(app.appEnv()).toBe(before.replace('SITE_NAME=Tom #1', "SITE_NAME='Tom & Jo #2'"));
  });

  it('keeps an empty password when that is all Docker Compose left of it', async () => {
    const app = await hubWithOlderApp({ ...OLD, DB_PASSWORD: '$ecretWord1' });
    const shown = await app.settings();
    await app.saveSettings({ ...shown, SITE_NAME: 'Tom' });

    expect(shown.DB_PASSWORD).toBe('');
    expect(app.line('DB_PASSWORD')).toBe('DB_PASSWORD=$ecretWord1');
  });

  it('never shows a password that a text setting names, or a generated one that any setting names', async () => {
    const taking = { MOTTO: 'tom:$ADMIN_PASSWORD', CHANNEL: '$SITE_NAME, ${SECRET_KEY}', SYNC_PASSWORD: '$SECRET_KEY' };
    const app = await hubWithOlderApp({ ...OLD, SITE_NAME: 'Tom', ...taking });
    const before = app.appEnv();
    const shown = await app.settings();
    await app.saveSettings(shown);

    expect(shown).toMatchObject(taking);
    expect(app.appEnv()).toBe(before);
    expect(await (await hubWithOlderApp({ SITE_NAME: 'Tom', CHANNEL: '$SITE_NAME #1' })).settings()).toMatchObject({ CHANNEL: 'Tom' });
  });

  it('never shows the passwords that an open quote in a text setting took in', async () => {
    const app = await hubWithOlderApp({ ...OLD, SITE_NAME: "'Tom", CHANNEL: "'Tom" });
    const shown = await app.settings();
    await app.saveSettings(shown);

    expect(shown).toMatchObject({ SITE_NAME: "'Tom", CHANNEL: undefined });
    expect(await app.settings()).toMatchObject({ SITE_NAME: "'Tom" });
  });

  it('shows a setting that names an emptied one with the default the app gets for it', async () => {
    const app = await hubWithOlderApp({ SITE_NAME: '', MOTTO: 'Welcome to $SITE_NAME' });

    expect(app.line('SITE_NAME')).toBe('SITE_NAME=Notes');
    expect(await app.settings()).toMatchObject({ SITE_NAME: '', MOTTO: 'Welcome to Notes' });
  });

  it('shows a setting as it is saved when it names a line further down', async () => {
    // Read by its name such a setting has a gap, and from `env_file` it hasn't.
    const app = await hubWithOlderApp({ SITE_NAME: 'https://$APP_DOMAIN/', ADMIN_PASSWORD: '${SECRET_KEY}1', MOTTO: 'Hello' });
    const before = app.appEnv();
    const shown = await app.settings();
    await app.saveSettings({ ...shown, MOTTO: 'Bye' });

    expect(shown).toMatchObject({ SITE_NAME: 'https://$APP_DOMAIN/', ADMIN_PASSWORD: '${SECRET_KEY}1' });
    expect(app.appEnv()).toBe(before.replace('MOTTO=Hello', 'MOTTO=Bye'));
  });

  it('keeps a setting that needs another line when a different one is saved', async () => {
    const app = await hubWithOlderApp({ SITE_NAME: 'port ${APP_PORT:?needed}', MOTTO: 'Hello' });
    const before = app.appEnv();
    await app.saveSettings({ ...(await app.settings()), MOTTO: 'Bye' });

    expect(app.appEnv()).toBe(before.replace('MOTTO=Hello', 'MOTTO=Bye'));
  });

  it('gets the exact value once it is entered again in the settings', async () => {
    const app = await hubWithOlderApp(OLD);
    await app.saveSettings({ ...(await app.settings()), ADMIN_PASSWORD: 'pa$word1x' });

    expect(app.line('ADMIN_PASSWORD')).toBe("ADMIN_PASSWORD='pa$word1x'");
  });

  it('starts again after a save, when Docker Compose refused its app.env', async () => {
    const app = await hubWithOlderApp({ ...OLD, DB_PASSWORD: '"half' });
    const shown = await app.settings();
    await app.saveSettings({ ...shown, SITE_NAME: 'Tom' });

    expect(shown.DB_PASSWORD).toBe('"half');
    expect(app.line('DB_PASSWORD')).toBe("DB_PASSWORD='\"half'");
  });

  it('keeps the password its data was set up with when a failed install is tried again', async () => {
    const app = await hubWithOlderApp(OLD, 'install_failed');
    const before = app.appEnv();
    // The Retry button sends what the Hub shows: `pa`, although the field asks for 8 characters.
    await app.install(await app.settings());

    expect(app.appEnv()).toBe(before);
  });

  it('is not held to the rules of a field when an install that failed before it wrote app.env is tried again', async () => {
    const app = await hub({ config: OLD, status: 'install_failed' });
    await app.install(await app.settings());

    expect(app.line('ADMIN_PASSWORD')).toBe('ADMIN_PASSWORD=pa$word1x');
  });

  it('keeps a text that is entered in the same way when a failed install is tried again', async () => {
    const app = await hubWithOlderApp({ DB_PASSWORD: ' pa$word1x ' }, 'install_failed');
    const before = app.appEnv();
    await app.install({ DB_PASSWORD: ' pa$word1x ' });

    expect(app.appEnv()).toBe(before);
  });

  it('keeps the password its data was set up with when it is installed again over that data', async () => {
    const entered = { ...OLD, DB_PASSWORD: ' pa$word\nline two ' };
    const { appEnv } = await hubWithOlderApp(entered);
    const app = await hub({ appEnv: appEnv() });
    await app.install({ ...entered, SITE_NAME: 'New #1' });

    // The Hub reads a line back without the spaces at its ends, which Docker Compose drops too.
    const before = appEnv().replace('DB_PASSWORD= pa$word line two \n', 'DB_PASSWORD=pa$word line two\n');
    expect(app.appEnv()).toBe(before.replace('SITE_NAME=Tom #1', "SITE_NAME='New #1'"));
  });
});

describe('a failed install that is tried again', () => {
  it.each([
    ['spaces at the ends', 'secret', '  secret  '],
    ['line breaks', 'one two', 'one\ntwo'],
  ])('takes a new entry that differs only in %s', async (_, first, second) => {
    const app = await hubWithOlderApp({ DB_PASSWORD: first }, 'install_failed');
    await app.install({ DB_PASSWORD: second });

    expect(await app.settings()).toMatchObject({ DB_PASSWORD: second });
  });

  it('gets past an entry that Docker Compose refused', async () => {
    const app = await hubWithOlderApp({ DB_PASSWORD: '"half' }, 'install_failed');
    await app.install({ DB_PASSWORD: '"half' });

    expect(app.line('DB_PASSWORD')).toBe("DB_PASSWORD='\"half'");
  });

  it('gets an entry that never reached the app, because an open quote above took it in', async () => {
    const entered = { ADMIN_PASSWORD: "'secret12", DB_PASSWORD: "'secret12" };
    const app = await hubWithOlderApp(entered, 'install_failed');
    await app.install(entered);

    expect(await app.settings()).toMatchObject(entered);
    expect(app.line('DB_PASSWORD')).toBe(`DB_PASSWORD="'secret12"`);
  });
});

describe('an app that is installed again while it is there', () => {
  // It keeps its own listing until it is updated.
  it.each([
    ['no longer has', []],
    ['generates', [field('random', 'DB_PASSWORD')]],
  ])("keeps a password the store's newer listing %s", async (_, newerListing) => {
    const app = await hub({ config: { DB_PASSWORD: "'pa$word1x'" }, newerListing });
    await app.install(await app.settings());

    expect(app.line('DB_PASSWORD')).toBe("DB_PASSWORD='pa$word1x'");
  });
});

describe('an app without any saved settings', () => {
  it('has none to show', async () => {
    expect(await (await hub({ config: null })).settings()).toBeNull();
  });
});
