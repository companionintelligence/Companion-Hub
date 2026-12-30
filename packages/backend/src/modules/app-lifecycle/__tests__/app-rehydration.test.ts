import { vol } from 'memfs';
import { afterEach, describe, expect, it } from 'vitest';
import type { AppUrn } from '@ci-hub/common/types';
import {
  buildRehydrationPlan,
  buildRestoreInstallForm,
  defaultLocalSubdomain,
  EXPOSED_PORT_OUTSIDE_RESTORE_REASON,
  exposedPortTarget,
  filterLocalEntriesForPortalUrns,
  planExposedPorts,
  resolvePortalAppToUrn,
  scanLocalAppData,
  slugMatchesPortalApp,
  type PortalDeviceApplication,
} from '../app-rehydration';

describe('app-rehydration', () => {
  afterEach(() => {
    vol.reset();
  });

  it('scanLocalAppData discovers data and app.env folders', () => {
    vol.fromJSON({
      '/app-data/official/nextcloud/data/.keep': '',
      '/app-data/official/immich/app.env': 'DEVICE_ID=abc',
      '/app-data/official/jellyfin/library/.keep': '',
      '/data/state/app-env/official/jellyfin/app.env': 'DEVICE_ID=abc',
    });

    const entries = scanLocalAppData('/app-data', '/data/state/app-env');
    expect(entries).toHaveLength(3);

    const nextcloud = entries.find((entry) => entry.appName === 'nextcloud');
    expect(nextcloud).toMatchObject({ storeId: 'official', hasDataDir: true, hasAppEnv: false });

    const immich = entries.find((entry) => entry.appName === 'immich');
    expect(immich).toMatchObject({ storeId: 'official', hasDataDir: false, hasAppEnv: true });
    expect(entries.find((entry) => entry.appName === 'jellyfin')).toMatchObject({ hasDataDir: false, hasAppEnv: true });
  });

  it('slugMatchesPortalApp accepts bare name and store-suffixed subdomain', () => {
    expect(slugMatchesPortalApp('nextcloud', 'nextcloud', 'official')).toBe(true);
    expect(slugMatchesPortalApp('nextcloud-official', 'nextcloud', 'official')).toBe(true);
    expect(defaultLocalSubdomain('nextcloud', 'official')).toBe('nextcloud-official');
    expect(slugMatchesPortalApp('other', 'nextcloud', 'official')).toBe(false);
  });

  it('resolvePortalAppToUrn prefers store with existing data volume', () => {
    const portalApp: PortalDeviceApplication = {
      id: '1',
      name: 'nextcloud',
      slug: 'nextcloud-official',
      port: 8080,
      publicDomain: null,
    };
    const localEntries = [
      { storeId: 'community', appName: 'nextcloud', hasDataDir: false, hasAppEnv: false },
      { storeId: 'official', appName: 'nextcloud', hasDataDir: true, hasAppEnv: true },
    ];

    expect(resolvePortalAppToUrn(portalApp, ['community', 'official'], localEntries)).toBe('nextcloud:official');
  });

  it('returns null when slug and local data provide no store match', () => {
    expect(resolvePortalAppToUrn({ id: '1', name: 'foo', slug: 'foo-unknown', port: 8080, publicDomain: null }, ['official'], [])).toBeNull();
  });

  it('buildRestoreInstallForm maps cloudflare vs local exposure', () => {
    const localForm = buildRestoreInstallForm({
      id: '1',
      name: 'app',
      slug: 'app-official',
      port: 9000,
      publicDomain: null,
    });
    expect(localForm).toMatchObject({
      localSubdomain: 'app-official',
      exposureMode: 'local',
      exposedLocal: false,
      openPort: true,
    });

    const publicForm = buildRestoreInstallForm({
      id: '2',
      name: 'app',
      slug: 'app-official',
      port: 9000,
      publicDomain: 'app.example.com',
    });
    expect(publicForm).toMatchObject({
      publicDomain: 'app.example.com',
      exposureMode: 'cloudflare',
      exposedLocal: true,
      openPort: false,
    });
  });

  it('returns null when slug does not match even if local data exists', () => {
    const localEntries = [{ storeId: 'official', appName: 'nextcloud', hasDataDir: true, hasAppEnv: true }];

    expect(
      resolvePortalAppToUrn(
        { id: '1', name: 'nextcloud', slug: 'nextcloud-wrong-store', port: 8080, publicDomain: null },
        ['official'],
        localEntries,
      ),
    ).toBeNull();
  });

  it('filterLocalEntriesForPortalUrns keeps only Portal-listed app folders', () => {
    const localEntries = [
      { storeId: 'official', appName: 'plane', hasDataDir: true, hasAppEnv: false },
      { storeId: 'official', appName: 'immich', hasDataDir: true, hasAppEnv: false },
      { storeId: 'official', appName: 'nextcloud', hasDataDir: true, hasAppEnv: true },
    ];

    const filtered = filterLocalEntriesForPortalUrns(localEntries, new Set(['nextcloud:official']));

    expect(filtered).toHaveLength(1);
    expect(filtered[0]?.appName).toBe('nextcloud');
  });

  it('buildRehydrationPlan only queues Portal apps, not every local volume', () => {
    const portalApps: PortalDeviceApplication[] = [{ id: '1', name: 'plane', slug: 'plane-official', port: 8080, publicDomain: null }];

    const plan = buildRehydrationPlan({
      portalApps,
      storeSlugs: ['official'],
      localEntries: [
        { storeId: 'official', appName: 'plane', hasDataDir: true, hasAppEnv: false },
        { storeId: 'official', appName: 'immich', hasDataDir: true, hasAppEnv: false },
        { storeId: 'official', appName: 'nextcloud', hasDataDir: true, hasAppEnv: true },
        { storeId: 'community', appName: 'vaultwarden', hasDataDir: true, hasAppEnv: false },
      ],
      installedComposeUrns: new Set(),
      dbAppsByUrn: new Map(),
    });

    expect(plan.items).toHaveLength(1);
    expect(plan.items[0]?.portalApp.name).toBe('plane');
    expect(plan.items[0]?.action).toBe('install');
    expect(plan.localAppDataCount).toBe(1);
  });

  it('buildRehydrationPlan queues install, start, and skip actions', () => {
    const portalApps: PortalDeviceApplication[] = [
      { id: '1', name: 'fresh', slug: 'fresh-official', port: 8080, publicDomain: null },
      { id: '2', name: 'stopped', slug: 'stopped-official', port: 8081, publicDomain: null },
      { id: '3', name: 'running', slug: 'running-official', port: 8082, publicDomain: null },
      { id: '4', name: 'missing', slug: 'missing-wrong-store', port: 8083, publicDomain: null },
    ];

    const plan = buildRehydrationPlan({
      portalApps,
      storeSlugs: ['official'],
      localEntries: [{ storeId: 'official', appName: 'fresh', hasDataDir: true, hasAppEnv: false }],
      installedComposeUrns: new Set(['stopped:official']),
      dbAppsByUrn: new Map([
        ['stopped:official', { status: 'stopped' }],
        ['running:official', { status: 'running' }],
      ]),
    });

    const byName = Object.fromEntries(plan.items.map((item) => [item.portalApp.name, item.action]));
    expect(byName.fresh).toBe('install');
    expect(byName.stopped).toBe('start');
    expect(byName.running).toBe('skip_running');
    expect(byName.missing).toBe('skip_unresolved');
    expect(plan.items.find((item) => item.portalApp.name === 'fresh')?.hasExistingData).toBe(true);
  });

  it('buildRehydrationPlan leaves an app with an operation under way to that operation', () => {
    // A retry of an unfinished restore plans again while the last run's installs are still going, and
    // re-installing one of them hands it to `startApp` mid-install.
    const inFlight = ['installing', 'starting', 'stopping', 'restarting', 'updating', 'uninstalling', 'resetting', 'backing_up', 'restoring'];
    const statuses = [...inFlight, 'install_failed', 'missing'];
    const nameOf = (status: string) => status.replace('_', '');

    const plan = buildRehydrationPlan({
      portalApps: statuses.map((status, i) => ({
        id: String(i),
        name: nameOf(status),
        slug: `${nameOf(status)}-official`,
        port: 8080 + i,
        publicDomain: null,
      })),
      storeSlugs: ['official'],
      localEntries: [],
      installedComposeUrns: new Set(),
      dbAppsByUrn: new Map(statuses.map((status) => [`${nameOf(status)}:official` as AppUrn, { status }])),
    });

    const byName = Object.fromEntries(plan.items.map((item) => [item.portalApp.name, item.action]));
    for (const status of inFlight) {
      expect(byName[nameOf(status)], status).toBe('skip_busy');
    }
    // Not under way: a failed install and missing files are what a restore is for.
    expect(byName.installfailed).toBe('install');
    expect(byName.missing).toBe('install');
  });

  /*
   * The restore after a pairing publishes a program on this machine on the Portal's word (#2131), so
   * each detail is held to what the Portal route that wrote it can have written.
   */
  describe('exposedPortTarget', () => {
    const publicGame: PortalDeviceApplication = {
      id: 'id-game',
      name: 'game',
      slug: 'game',
      port: 80,
      publicDomain: 'ci0.pw',
      pinned: false,
      kind: 'port-expose',
      upstreamPort: 3080,
      exposureMode: 'cloudflare',
    };
    const vpnNotes: PortalDeviceApplication = {
      ...publicGame,
      name: 'notes',
      slug: 'notes',
      publicDomain: null,
      pinned: true,
      exposureMode: 'tailscale',
    };

    it('puts a public port back public, on the domain it had', () => {
      expect(exposedPortTarget(publicGame)).toEqual({ port: 3080, exposureMode: 'cloudflare', localSubdomain: 'game', publicDomain: 'ci0.pw' });
    });

    it('puts a This Machine Only or Private VPN port back where it was', () => {
      expect(exposedPortTarget(vpnNotes)).toEqual({ port: 3080, exposureMode: 'tailscale', localSubdomain: 'notes' });
      expect(exposedPortTarget({ ...vpnNotes, exposureMode: 'local' })).toMatchObject({ exposureMode: 'local' });
    });

    it('takes only a public mode from a row the tunnel sync wrote and only a private one from the registry', () => {
      expect(exposedPortTarget({ ...publicGame, pinned: true })).toBeNull();
      expect(exposedPortTarget({ ...vpnNotes, pinned: false })).toBeNull();
      expect(exposedPortTarget({ ...publicGame, pinned: undefined })).toBeNull();
    });

    // The registry keeps where a store app this Hub put off the public web is reached, with no kind.
    it('is no exposed port for a store app the registry recorded on the Private VPN or This Machine Only', () => {
      const memory: PortalDeviceApplication = { ...vpnNotes, name: 'ci-memory', slug: 'ci-memory', port: 10000, kind: null, upstreamPort: null };

      expect(exposedPortTarget(memory)).toBeNull();
      expect(exposedPortTarget({ ...memory, exposureMode: 'local' })).toBeNull();
      // Even with the upstream port an older Portal could have kept: only the kind makes an exposed port.
      expect(exposedPortTarget({ ...memory, upstreamPort: 10000 })).toBeNull();
    });

    it('is no exposed port to a Portal that predates the details, or for anything else', () => {
      const { kind: _kind, upstreamPort: _port, exposureMode: _mode, pinned: _pinned, ...olderPortal } = publicGame;
      expect(exposedPortTarget(olderPortal)).toBeNull();
      expect(exposedPortTarget({ ...publicGame, kind: 'compose' })).toBeNull();
      expect(exposedPortTarget({ ...publicGame, exposureMode: 'somewhere' })).toBeNull();
    });

    it('refuses a port Expose a port would refuse', () => {
      for (const upstreamPort of [80, 1023, 65536, 3080.5, null]) {
        expect(exposedPortTarget({ ...publicGame, upstreamPort })).toBeNull();
      }
    });

    // The name is the app's id, so one that derives to another id would come back as a different app.
    it('refuses a name that is not its own id, or a reserved route', () => {
      expect(exposedPortTarget({ ...publicGame, name: 'My Game' })).toBeNull();
      expect(exposedPortTarget({ ...publicGame, name: 'expose' })).toBeNull();
      expect(exposedPortTarget({ ...publicGame, slug: '...' })).toBeNull();
    });

    // Its hostname is the subdomain: `hub` or `hub-…` there would open as the Hub in the desktop app.
    it('refuses a hub or hub-… subdomain, but not a port called hub on another one', () => {
      expect(exposedPortTarget({ ...publicGame, slug: 'hub' })).toBeNull();
      expect(exposedPortTarget({ ...publicGame, slug: 'Hub-Admin' })).toBeNull();
      expect(exposedPortTarget({ ...publicGame, name: 'hub', slug: 'my-hub' })).toEqual(expect.objectContaining({ localSubdomain: 'my-hub' }));
    });
  });

  describe('planExposedPorts', () => {
    const target = { port: 3080, exposureMode: 'cloudflare' as const, localSubdomain: 'game' };
    const exposed = [{ portalApp: { id: 'id-game', name: 'game', slug: 'game', port: 80, publicDomain: null }, target }];

    it('exposes a missing port again only in the restore after a pairing', () => {
      expect(planExposedPorts({ exposed, dbAppsByUrn: new Map(), restore: true })).toMatchObject([
        { action: 'expose', appUrn: 'game:_user', exposedPort: target },
      ]);
      expect(planExposedPorts({ exposed, dbAppsByUrn: new Map(), restore: false })).toMatchObject([
        { action: 'skip_unresolved', reason: EXPOSED_PORT_OUTSIDE_RESTORE_REASON },
      ]);
    });

    it('leaves a port this Hub already has alone', () => {
      expect(planExposedPorts({ exposed, dbAppsByUrn: new Map([['game:_user', { status: 'running' }]]), restore: true })).toMatchObject([
        { action: 'skip_running' },
      ]);
      expect(planExposedPorts({ exposed, dbAppsByUrn: new Map([['game:_user', { status: 'uninstalling' }]]), restore: true })).toMatchObject([
        { action: 'skip_busy' },
      ]);
    });
  });
});
