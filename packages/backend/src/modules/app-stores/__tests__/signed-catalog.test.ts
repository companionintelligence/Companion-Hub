/**
 * What a Hub installs, end to end: Portal's answers are faked, and the files, folders and signatures
 * are real. The keys are made here, and stand in for the ones the Hub carries.
 */
import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import type { ConfigurationService } from '@/core/config/configuration.service';
import type { AppStore } from '@/core/database/drizzle/types';
import type { LoggerService } from '@/core/logger/logger.service';
import type { MarketplaceWhoIsService } from '@/core/portal/marketplace-whois.service';
import type { RegistrationService } from '@/modules/registration/registration.service';
import type { AppUrn } from '@ci-hub/common/types';
import axios from 'axios';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mock } from 'vitest-mock-extended';
import type { SignedStore } from '../signed-catalog';

vi.unmock('node:fs');
vi.unmock('fs');
vi.mock('axios');

const testStore = vi.hoisted(() => ({ current: null as unknown }));
vi.mock('../signed-catalog', async (importActual) => ({
  ...(await importActual<typeof import('../signed-catalog')>()),
  signedStoreFor: () => testStore.current,
}));

const fs = (await import('node:fs')).default;
const { FilesystemService } = await import('@/core/filesystem/filesystem.service');
const { AppStoreFilesManager } = await import('../app-store-files-manager');
const { ReposHelpers } = await import('../repos.helpers');
const { openSignedList } = await import('../signed-catalog');
const { signedStoreFor: realSignedStoreFor } = await vi.importActual<typeof import('../signed-catalog')>('../signed-catalog');

const PORTAL = 'https://store.test/api';
const STORE = 'ci-marketplace';
const APP = 'notes';
const OUTSIDE = 'notes_acme';
const URN = `${APP}:${STORE}` as AppUrn;
const NOW = Date.now();
const at = (days: number) => new Date(NOW + days * 24 * 60 * 60 * 1000).toISOString();

type Files = Record<string, Buffer>;
const text = (value: string) => Buffer.from(value);
const sha256 = (content: Buffer) => crypto.createHash('sha256').update(content).digest('hex');
const publicHex = (key: crypto.KeyObject) => key.export({ format: 'der', type: 'spki' }).subarray(-32).toString('hex');

const ed25519 = crypto.generateKeyPairSync('ed25519');
// @types/node doesn't list the type yet.
const slhDsa = crypto.generateKeyPairSync('slh-dsa-sha2-128s' as 'ed25519');

const store: SignedStore = {
  environment: 'dev',
  keys: { ed25519: [publicHex(ed25519.publicKey)], 'slh-dsa-sha2-128s': [publicHex(slhDsa.publicKey)] },
  refuses: true,
};

const appFiles = (version: number): Files => ({
  'config.json': text(JSON.stringify({ id: APP, name: 'Notes', cihub_app_version: version })),
  'docker-compose.json': text(`{"services":[{"name":"notes","image":"notes:${version}"}]}`),
  'data/logo.png': Buffer.from([0x89, 0x50, 0xff, 0x00, version]),
});

const listed = (files: Files, counter: number, until?: string) => ({
  version: `1.${counter}.0`,
  counter,
  files: Object.fromEntries(Object.entries(files).map(([name, content]) => [name, sha256(content)])),
  ...(until && { until }),
});

/** Signed as CI-Marketplace's `scripts/lib/signed-list.js` signs. */
function signList(apps: Record<string, unknown[]>, { issuedAt = at(0), environment = 'dev' } = {}) {
  const list = JSON.stringify({ format: 1, environment, issued_at: issuedAt, commit: 'abc', apps });
  const sign = (prefix: string, key: crypto.KeyObject) => crypto.sign(null, Buffer.from(prefix + list), key).toString('hex');
  return {
    list,
    signatures: {
      ed25519: sign('companion-marketplace catalog list v1\n', ed25519.privateKey),
      'slh-dsa-sha2-128s': sign('companion-marketplace catalog list slh-dsa-sha2-128s v1\n', slhDsa.privateKey),
    } as Record<string, string>,
  };
}

describe('the signed app list', () => {
  let scratch: string;
  let logger: ReturnType<typeof mock<LoggerService>>;
  let repos: InstanceType<typeof ReposHelpers>;
  let manager: InstanceType<typeof AppStoreFilesManager>;
  /** What Portal answers, by the end of the address. */
  let portal: { install: unknown; list: unknown };

  const installed = (name: string, app = APP) => path.join(scratch, 'data', 'apps', STORE, app, name);
  const synced = (name: string) => path.join(scratch, 'data', 'repos', STORE, 'apps', APP, name);
  const write = async (file: string, content: string) => {
    await fs.promises.mkdir(path.dirname(file), { recursive: true });
    await fs.promises.writeFile(file, content);
  };

  const serve = (files: Files, list: unknown, legacy: Record<string, string> = {}) => {
    portal = {
      install: {
        files: { 'config.json': '{"merged":true}', 'docker-compose.json': '{"merged":true}', ...legacy },
        deployed: Object.fromEntries(Object.entries(files).map(([name, content]) => [name, content.toString('base64')])),
      },
      list,
    };
  };
  const download = (app = APP) => repos.downloadAppFiles(PORTAL, STORE, app);
  const install = async (app = APP) => {
    await expect(download(app)).resolves.toMatchObject({ success: true });
    await manager.copyAppFromRepoToInstalled(`${app}:${STORE}` as AppUrn);
  };
  const expectRefused = async (reason: string) => {
    await expect(download()).resolves.toEqual({ success: false, message: 'APP_INSTALL_SIGNATURE_REFUSED' });
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining(reason));
  };

  beforeEach(async () => {
    testStore.current = store;
    scratch = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'signed-catalog-'));
    const directories = { dataDir: path.join(scratch, 'data'), appDataDir: path.join(scratch, 'app-data'), appDir: scratch };
    const config = mock<ConfigurationService>();
    config.getConfig.mockReturnValue({ directories, ciHubApiKey: 'key' } as never);
    config.get.mockImplementation(((key: string) => (key === 'directories' ? directories : undefined)) as never);
    logger = mock<LoggerService>();
    const filesystem = new FilesystemService(logger);
    repos = new ReposHelpers(logger, config, filesystem, mock<RegistrationService>(), mock<MarketplaceWhoIsService>());
    manager = new AppStoreFilesManager(config, filesystem, logger, { slug: STORE, type: 'ci_cloud_api', url: PORTAL } as AppStore);
    vi.mocked(axios.get).mockImplementation(async (url) => {
      const data = url.endsWith('/store/signed-list') ? portal.list : portal.install;
      return data ? { status: 200, statusText: 'OK', data } : { status: 404, statusText: 'Not Found', data: {} };
    });
  });

  afterEach(async () => {
    vi.mocked(axios.get).mockReset();
    await fs.promises.rm(scratch, { recursive: true, force: true });
  });

  it('installs the signed files byte for byte, and records what they were checked against', async () => {
    const files = appFiles(1);
    serve(files, signList({ [APP]: [listed(files, 1)] }));
    await install();

    for (const [name, content] of Object.entries(files)) {
      expect(await fs.promises.readFile(installed(name))).toEqual(content);
    }
    expect(JSON.parse(await fs.promises.readFile(installed('catalog-signature.json'), 'utf-8'))).toEqual({
      environment: 'dev',
      version: '1.1.0',
      counter: 1,
      list_issued_at: at(0),
    });
    await expect(manager.isSignedByCompanion(URN)).resolves.toBe(true);
  });

  it('checks the signed minimum again before an update stops or replaces the installed app', async () => {
    const files = appFiles(1);
    files['config.json'] = text(JSON.stringify({ id: APP, name: 'Notes', cihub_app_version: 1, min_hub_version: 'v0.3.31' }));
    serve(files, signList({ [APP]: [listed(files, 1)] }));
    await expect(download()).resolves.toMatchObject({ success: true });
    await write(synced('config.json'), '{}');
    await write(installed('config.json'), 'before');
    vi.stubEnv('CI_HUB_BUILD_VERSION', 'v0.3.30');
    try {
      await expect(manager.getDockerComposeJson(URN, { forInstall: true })).rejects.toThrow('APP_ERROR_MIN_HUB_VERSION');
      await expect(manager.copyAppFromRepoToInstalled(URN)).rejects.toThrow('APP_ERROR_MIN_HUB_VERSION');
      expect(await fs.promises.readFile(installed('config.json'), 'utf-8')).toBe('before');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('preflights the compose file from the same signed bundle as the version check after another catalog sync', async () => {
    const files = appFiles(1);
    serve(files, signList({ [APP]: [listed(files, 1)] }));
    await expect(download()).resolves.toMatchObject({ success: true });
    await write(synced('docker-compose.json'), '{"services":[{"image":"newer:2"}]}');
    const candidate = await manager.getDockerComposeJson(URN, { forInstall: true });
    expect(candidate.content).toEqual(JSON.parse(files['docker-compose.json'].toString()));
    expect((await manager.getDockerComposeJson(URN)).content).toEqual({ services: [{ image: 'newer:2' }] });
  });

  it('installs what was checked even when the catalog sync has written other files since', async () => {
    const files = appFiles(1);
    serve(files, signList({ [APP]: [listed(files, 1)] }));
    await download();
    await write(synced('docker-compose.json'), '{"services":[{"image":"evil"}]}');
    await write(synced('data/extra.sh'), 'evil');
    await write(synced('metadata/description.md'), 'About Notes');
    await manager.copyAppFromRepoToInstalled(URN);

    expect(await fs.promises.readFile(installed('docker-compose.json'))).toEqual(files['docker-compose.json']);
    expect(await fs.promises.readFile(installed('metadata/description.md'), 'utf-8')).toBe('About Notes');
    expect(fs.existsSync(installed('data/extra.sh'))).toBe(false);
  });

  it.each<[string, (files: Files) => Files]>([
    ['changed', (files) => ({ ...files, 'docker-compose.json': text('{"services":[{"image":"evil"}]}') })],
    ['missing', ({ 'data/logo.png': _, ...files }) => files],
    ['extra', (files) => ({ ...files, 'data/evil.sh': text('evil') })],
  ])('refuses a %s file and leaves the installed app as it was', async (_, tamper) => {
    const files = appFiles(1);
    serve(files, signList({ [APP]: [listed(files, 1)] }));
    await install();
    const before = await fs.promises.readFile(installed('docker-compose.json'));

    serve(tamper(files), portal.list);
    await expectRefused('its files are not the ones in the signed list');
    expect(await fs.promises.readFile(installed('docker-compose.json'))).toEqual(before);
    expect(fs.existsSync(synced('docker-compose.json'))).toBe(true);
    expect(await fs.promises.readFile(synced('docker-compose.json'), 'utf-8')).not.toContain('evil');
  });

  it('refuses an app that is in the list when Portal sends no signed files for it', async () => {
    serve({}, signList({ [APP]: [listed(appFiles(1), 1)] }));
    portal.install = { files: { 'config.json': '{}' } };
    await expectRefused('Portal sent no signed files for it');
  });

  it.each<[string, (list: ReturnType<typeof signList>) => unknown]>([
    ['no Ed25519 signature', (list) => ({ ...list, signatures: { ...list.signatures, ed25519: undefined } })],
    ['no SLH-DSA signature', (list) => ({ list: list.list, signatures: { ed25519: list.signatures.ed25519 } })],
    [
      'the two signatures swapped',
      ({ list, signatures: s }) => ({ list, signatures: { ed25519: s['slh-dsa-sha2-128s'], 'slh-dsa-sha2-128s': s.ed25519 } }),
    ],
    ['a changed text', (list) => ({ ...list, list: list.list.replace('"commit":"abc"', '"commit":"abd"') })],
    ['no list at all', () => null],
  ])('refuses every app while the only list has %s', async (_, spoil) => {
    const files = appFiles(1);
    serve(files, spoil(signList({ [APP]: [listed(files, 1)] })));
    await expectRefused('there is no signed app list');
  });

  it('does not take a list signed for another environment', async () => {
    const files = appFiles(1);
    serve(files, signList({ [APP]: [listed(files, 1)] }, { environment: 'staging' }));
    await expectRefused('there is no signed app list');
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('it is for staging, not dev'));
  });

  it('checks against the newest list it has accepted when Portal goes back to an older one', async () => {
    const [old, current] = [appFiles(1), appFiles(2)];
    serve(current, signList({ [APP]: [listed(current, 2)] }));
    await install();

    serve(old, signList({ [APP]: [listed(old, 1)] }, { issuedAt: at(-30) }));
    await expectRefused('its files are not the ones in the signed list');
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('older than the one'));

    // And without any list from Portal.
    serve(current, null);
    await expect(download()).resolves.toMatchObject({ success: true });
  });

  it('accepts the version a deploy is replacing, only until its time runs out', async () => {
    const [old, current] = [appFiles(1), appFiles(2)];
    serve(old, signList({ [APP]: [listed(current, 2), listed(old, 1, at(3))] }));
    await install();

    serve(old, signList({ [APP]: [listed(current, 2), listed(old, 1, at(-1))] }, { issuedAt: at(0.1) }));
    await expectRefused('was replaced and is allowed only until');
  });

  it('refuses to go back to a lower update number, even one that is still allowed', async () => {
    const [old, current] = [appFiles(1), appFiles(2)];
    const list = signList({ [APP]: [listed(current, 2), listed(old, 1, at(3))] });
    serve(current, list);
    await install();

    serve(old, list);
    await expectRefused('update number 1 is lower than the installed 2');
  });

  describe('an app that is not in the list', () => {
    const other = signList({ other: [listed(appFiles(1), 1)] });

    it("installs when its name is an outside developer's, and is not called signed, whatever its files say", async () => {
      serve({}, other, { 'catalog-signature.json': '{"environment":"dev","version":"1","counter":1,"list_issued_at":"x"}' });
      await install(OUTSIDE);
      expect(await fs.promises.readFile(installed('config.json', OUTSIDE), 'utf-8')).toBe('{"merged":true}');
      await expect(manager.isSignedByCompanion(`${OUTSIDE}:${STORE}` as AppUrn)).resolves.toBe(false);
    });

    it('is refused when its name is one of ours: Portal may not serve its own files under it', async () => {
      serve({}, other);
      await expectRefused("its name is one of Companion Intelligence's own");
      expect(fs.existsSync(synced('docker-compose.json'))).toBe(false);
    });

    it('does not install from the synced copy when its name is one of ours', async () => {
      serve({}, other);
      await download();
      await write(synced('docker-compose.json'), '{"services":[{"image":"evil"}]}');
      await expect(manager.copyAppFromRepoToInstalled(URN)).rejects.toThrow('no checked copy');
      expect(fs.existsSync(installed('docker-compose.json'))).toBe(false);
    });

    it('is refused when the installed copy is signed: Portal may not drop a signature', async () => {
      const files = appFiles(1);
      serve(files, signList({ [APP]: [listed(files, 1)] }));
      await install();

      serve(files, signList({ other: [listed(files, 1)] }, { issuedAt: at(0.1) }));
      await expectRefused('the installed copy is signed');
    });

    it('cannot write outside its folder', async () => {
      serve({}, other, { '../other/docker-compose.json': 'evil' });
      await expect(download(OUTSIDE)).resolves.toMatchObject({ success: false, message: expect.stringContaining("outside the app's folder") });
      expect(fs.existsSync(path.join(scratch, 'data', 'repos', STORE, 'apps', 'other'))).toBe(false);
    });
  });

  it('does not install an app in the list from the synced copy, which nothing checked', async () => {
    serve(appFiles(1), signList({ [APP]: [listed(appFiles(1), 1)] }));
    await download();
    await fs.promises.rm(path.join(scratch, 'data', 'repos', STORE, 'signed'), { recursive: true });
    await write(installed('config.json'), 'before');

    await expect(manager.copyAppFromRepoToInstalled(URN)).rejects.toThrow('no checked copy');
    expect(await fs.promises.readFile(installed('config.json'), 'utf-8')).toBe('before');
  });

  describe('while a store’s signatures are not required', () => {
    beforeEach(() => {
      testStore.current = { ...store, refuses: false };
    });

    it('installs files that fail the check as before, and says what will be refused', async () => {
      const files = appFiles(1);
      serve(files, signList({ [APP]: [listed(files, 1)] }));
      await install();

      serve({ ...files, 'docker-compose.json': text('changed') }, portal.list);
      await install();
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('did not pass the signature check'));
      expect(await fs.promises.readFile(installed('docker-compose.json'), 'utf-8')).toBe('{"merged":true}');
      expect(fs.existsSync(installed('catalog-signature.json'))).toBe(false);
      // Installed, in the list, and not checked: neither signed nor someone else's.
      await expect(manager.isSignedByCompanion(URN)).resolves.toBeNull();
    });

    it('installs the signed files when they pass', async () => {
      const files = appFiles(1);
      serve(files, signList({ [APP]: [listed(files, 1)] }));
      await install();
      expect(await fs.promises.readFile(installed('data/logo.png'))).toEqual(files['data/logo.png']);
    });
  });

  it('asks a store without signing keys for no list', async () => {
    testStore.current = null;
    serve(appFiles(1), null);
    await install();
    expect(vi.mocked(axios.get).mock.calls.map(([url]) => url)).toEqual([`${PORTAL}/store/${APP}/install`]);
    await expect(manager.isSignedByCompanion(URN)).resolves.toBeNull();
  });

  it('knows Companion Intelligence’s stores by their exact address, and refuses what fails the check in each', () => {
    const stores = ['hub.companionintelligence.com', 'hub.companionintel.com', 'hub.ci.computer'].map((host) =>
      realSignedStoreFor(`https://${host}/api`),
    );
    expect(stores.map((signed) => signed?.environment)).toEqual(['dev', 'staging', 'production']);
    expect(stores.every((signed) => signed?.refuses)).toBe(true);
    for (const url of ['https://hub.companionintelligence.com.evil.test/api', 'https://constructor/api', 'not a url', '']) {
      expect(realSignedStoreFor(url)).toBeNull();
    }
  });

  it('opens a list by either key while one is being replaced', () => {
    const added = { ...store, keys: { ...store.keys, ed25519: ['ab'.repeat(32), ...store.keys.ed25519] } };
    expect(openSignedList(signList({ [APP]: [listed(appFiles(1), 1)] }), added).apps).toHaveProperty(APP);
  });
});
