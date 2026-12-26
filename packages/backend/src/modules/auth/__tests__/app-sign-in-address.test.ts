import { Test } from '@nestjs/testing';
import { fromPartial } from '@total-typescript/shoehorn';
import type { Request, Response } from 'express';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type MockProxy, mock } from 'vitest-mock-extended';
import { CacheService } from '@/core/cache/cache.service';
import { ConfigurationService } from '@/core/config/configuration.service';
import { LoggerService } from '@/core/logger/logger.service';
import { SSEService } from '@/core/sse/sse.service';
import { ExposureSyncService } from '@/modules/app-lifecycle/exposure-sync.service';
import { AppFilesManager } from '@/modules/apps/app-files-manager';
import { AppsRepository } from '@/modules/apps/apps.repository';
import {
  type AppInfo,
  CloudflareClientService,
  type CloudflareSyncResult,
  type PublicDnsFailure,
} from '@/modules/cloudflare/cloudflare-client.service';
import { DockerReadFacade } from '@/modules/docker/docker-read.facade';
import { EnvUtils } from '@/modules/env/env.utils';
import { DeviceRegistrationRepository } from '@/modules/registration/device-registration.repository';
import { RegistrationService } from '@/modules/registration/registration.service';
import { AuthController } from '../auth.controller';
import { ForwardAuthSecretResolver } from '../forward-auth-secret.resolver';
import { SessionManager } from '../session.manager';

/*
 * Signing in to an app from outside, end to end: what Companion Portal answered to the last sync, the
 * Hub's list of app addresses, and the hops of the edge sign-in (ADR 002). Only Companion Portal, the
 * database and the browser are stand-ins.
 *
 * An app's public address is the one Companion Portal publishes. That is not always the one the app
 * asks for: a refused new name leaves the app at its old address.
 */

vi.mock('@/modules/app-lifecycle/registration-recovery-state', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/modules/app-lifecycle/registration-recovery-state')>()),
  hasPairingAppCheck: vi.fn(async () => false),
  hasRestoreIntent: vi.fn(async () => false),
}));

const DOMAIN = 'example.org';
const HUB = `hub-box-acme.${DOMAIN}`;
/** The public address of an app called `name` on this Hub. */
const at = (name: string) => `${name}-box-acme.${DOMAIN}`;

type AppRow = Awaited<ReturnType<AppsRepository['getApps']>>[number];
type Pairing = NonNullable<Awaited<ReturnType<DeviceRegistrationRepository['getFirstDeviceRegistration']>>>;

/** Refusals that come from the address's record. Companion Portal has given the app the new name by then. */
const RECORD_REFUSALS: ReadonlySet<string> = new Set(['conflict', 'api_error']);

/**
 * Companion Portal and its tunnel, as a browser meets them: which addresses lead to this Hub, and
 * under which internal Host. An app whose name is refused keeps the address it has, if any.
 */
class StandInPortal {
  /** What the addresses it builds end with. */
  suffix = 'box-acme';
  /** What it answers for an address it does not publish. */
  readonly refusals = new Map<string, Omit<PublicDnsFailure, 'app'>>();
  /** The platform addresses it publishes. */
  readonly routes = new Map<string, { app: string; originHost: string }>();
  /** Customers' own domains, and the app each one is for. */
  readonly ownDomains = new Map<string, string>();
  /** The platform name it ties each app's own domain to. */
  private readonly targets = new Map<string, string>();
  reachable = true;

  /** Where the tunnel sends an address. */
  routeOf(hostname: string) {
    const app = this.ownDomains.get(hostname);
    return app ? [...this.routes.values()].find((route) => route.app === app) : this.routes.get(hostname);
  }

  answer(entries: AppInfo[]): CloudflareSyncResult {
    if (!this.reachable) {
      return { ok: false, failed: [], failures: [], synced: 0, transient: true };
    }

    const failures: PublicDnsFailure[] = [];

    for (const entry of entries.filter(({ privilegedKind }) => privilegedKind !== 'hub')) {
      const asked = `${entry.subdomain}-${this.suffix}.${entry.publicDomain}`;
      const route = { app: String(entry.storeAppUrn), originHost: String(entry.originServerName) };
      const held = [...this.routes].filter(([, { app }]) => app === route.app).map(([hostname]) => hostname);
      const refusal = this.refusals.get(asked);

      // An own domain moves to a new name with the app, whatever becomes of the name's record.
      if (!refusal || RECORD_REFUSALS.has(refusal.reason)) this.targets.set(route.app, asked);

      if (refusal) {
        failures.push({ app: entry.name, hostname: asked, ...refusal });
        // The route to the old address already carries the app's new internal Host.
        for (const hostname of held) this.routes.set(hostname, route);
        continue;
      }

      for (const hostname of held) this.routes.delete(hostname);
      this.routes.set(asked, route);
    }

    const customDomains = [...this.ownDomains].map(([domain, app]) => ({
      domain,
      targetHostname: String(this.targets.get(app)),
      applyRequested: false,
    }));

    return { ok: true, failed: failures.map(({ app }) => app), failures, synced: 1, customDomains };
  }
}

describe('signing in to an app from outside', () => {
  let portal: StandInPortal;
  let cloudflare: MockProxy<CloudflareClientService>;
  let app: AppRow;
  let pairing: Pairing;
  let registration: MockProxy<RegistrationService>;
  let logger: MockProxy<LoggerService>;
  let sync: ExposureSyncService;
  let controller: AuthController;
  let sessions: SessionManager;

  beforeEach(async () => {
    vi.useFakeTimers();

    portal = new StandInPortal();
    app = fromPartial<AppRow>({
      id: 1,
      appName: 'photos',
      appStoreSlug: 'ci-marketplace',
      status: 'running',
      localSubdomain: 'photos',
      publicDomain: null,
      customDomain: null,
      domain: null,
      exposedLocal: true,
      openPort: false,
      config: { exposureMode: 'cloudflare' },
    });
    pairing = fromPartial({ id: 'org-1', slug: 'acme', hubSubdomain: 'hub-box-acme', tunnelId: 'tunnel-1', servedHostnames: null });

    const config = mock<ConfigurationService>();
    config.getConfig.mockReturnValue(fromPartial({ domain: DOMAIN, localDomain: 'ci.lan', userSettings: {} }));

    const apps = mock<AppsRepository>();
    apps.getApps.mockImplementation(async () => [{ ...app }]);
    apps.updateAppByIdIfStatus.mockImplementation(async (_id, _status, change) => {
      Object.assign(app, change);
      return true;
    });

    const pairings = mock<DeviceRegistrationRepository>();
    pairings.getFirstDeviceRegistration.mockImplementation(async () => ({ ...pairing }));

    registration = mock<RegistrationService>();
    registration.getDeviceRegistrationInfo.mockImplementation(async () => ({ ...pairing }));
    registration.updateServedHostnames.mockImplementation(async (_pairing, next) => {
      pairing.servedHostnames = next(pairing.servedHostnames);
    });

    cloudflare = mock<CloudflareClientService>();
    cloudflare.syncState.mockImplementation(async (_organization, entries) => portal.answer(entries));

    const files = mock<AppFilesManager>();
    files.getAppEnv.mockResolvedValue({ path: '/x', content: '' });

    const addresses = new ForwardAuthSecretResolver(apps, files, pairings, new EnvUtils(), config, mock<LoggerService>());

    logger = mock<LoggerService>();
    sync = new ExposureSyncService(
      logger,
      apps,
      config,
      mock<SSEService>(),
      cloudflare,
      registration,
      mock<DockerReadFacade>(),
      fromPartial({ get: (token: unknown) => (token === ForwardAuthSecretResolver ? addresses : undefined) }),
    );

    const cached = new Map<string, string>();
    const cache = mock<CacheService>();
    cache.get.mockImplementation((key) => cached.get(key));
    cache.set.mockImplementation((key, value) => {
      cached.set(key, value);
    });
    cache.del.mockImplementation((key) => {
      cached.delete(key);
    });
    cache.getExpirationAt.mockImplementation(() => Date.now() + 60_000);
    sessions = new SessionManager(cache);

    const module = await Test.createTestingModule({
      controllers: [AuthController],
      providers: [
        { provide: ForwardAuthSecretResolver, useValue: addresses },
        { provide: ConfigurationService, useValue: config },
        { provide: CacheService, useValue: cache },
        { provide: SessionManager, useValue: sessions },
        { provide: DeviceRegistrationRepository, useValue: pairings },
      ],
    })
      .useMocker(() => mock())
      .compile();
    controller = module.get(AuthController);
  });

  afterEach(() => {
    sync.onModuleDestroy();
    vi.useRealTimers();
  });

  /** One sync with Companion Portal, and the time after which the Hub has read its app list again. */
  const syncWithPortal = async () => {
    await sync.triggerCloudflareSync();
    await vi.advanceTimersByTimeAsync(31_000);
  };

  /** What the Hub answers to one request. */
  const ask = async (send: (res: Response) => Promise<unknown>) => {
    const res = mock<Response>();
    for (const chained of ['status', 'type', 'send', 'setHeader', 'clearCookie', 'cookie'] as const) {
      res[chained].mockReturnValue(res);
    }
    await send(res);
    return {
      location: String(res.redirect.mock.lastCall?.[0]),
      url: String(res.json.mock.lastCall?.[0]?.url),
      cookies: res.cookie.mock.calls.map(([name]) => name),
    };
  };

  /** A request to one of the app's addresses: the tunnel replaces the Host with the app's internal one. */
  const throughTunnel = (originHost: string, uri: string) =>
    ask((res) =>
      controller.traefik(
        fromPartial<Request>({
          headers: { 'cf-ray': 'ray', 'x-forwarded-host': originHost, 'x-forwarded-proto': 'http', 'x-forwarded-uri': uri },
          cookies: {},
        }),
        res,
      ),
    );

  const hubRequest = (hubSessionId?: string) =>
    fromPartial<Request>({
      hubSessionId,
      get: () => undefined,
      headers: { 'cf-ray': 'ray', 'x-forwarded-host': HUB, 'x-forwarded-proto': 'http' },
      cookies: {},
    } as never);

  /** Whether the Hub signs people in to an app at this address. */
  const signsInAt = (hostname: string) =>
    ask((res) => controller.edgeSso(`https://${hostname}/`, hubRequest(), res)).then(
      () => true,
      () => false,
    );

  /**
   * Somebody signed in to the Hub opens an app at `hostname` and is not signed in to the app yet.
   * Follows every redirect, and says which address it ends at and whether the app knows them there.
   */
  const open = async (hostname: string): Promise<{ endsAt: string; signedIn: boolean }> => {
    const route = portal.routeOf(hostname);
    if (!route) throw new Error(`${hostname} does not lead to this Hub`);

    const toHub = new URL((await throughTunnel(route.originHost, '/albums?sort=new')).location);
    const target = toHub.searchParams.get('redirect');
    if (toHub.pathname !== '/api/auth/edge-sso' || !target) {
      return { endsAt: toHub.hostname, signedIn: false };
    }

    const toPage = new URL((await ask((res) => controller.edgeSso(target, hubRequest(), res))).location);
    const hubSession = await sessions.createSession(1);
    const minted = await ask((res) => controller.mintEdgeSsoTicket({ redirect: toPage.searchParams.get('redirect') }, hubRequest(hubSession), res));

    const back = new URL(minted.url);
    const routeBack = portal.routeOf(back.hostname);
    if (!routeBack) {
      return { endsAt: back.hostname, signedIn: false };
    }

    const landed = await throughTunnel(routeBack.originHost, `${back.pathname}${back.search}`);
    return { endsAt: new URL(landed.location).hostname, signedIn: landed.cookies.includes('ci-hub-app-sid') };
  };

  const rename = (name: string) => {
    app.localSubdomain = name;
  };

  it('keeps the old address of a renamed app while the new name is refused', async () => {
    await syncWithPortal();
    portal.refusals.set(at('gallery'), { reason: 'conflict' });

    rename('gallery');
    await syncWithPortal();

    expect(await open(at('photos'))).toEqual({ endsAt: at('photos'), signedIn: true });
    expect(await signsInAt(at('photos'))).toBe(true);
    expect(await signsInAt(at('gallery'))).toBe(false);

    // And on every later sync that is refused the same way.
    await syncWithPortal();
    expect(await open(at('photos'))).toEqual({ endsAt: at('photos'), signedIn: true });
    expect(await signsInAt(at('gallery'))).toBe(false);
  });

  it('signs in at the old address as soon as the new name is refused', async () => {
    await syncWithPortal();
    portal.refusals.set(at('gallery'), { reason: 'conflict' });
    await open(at('photos'));

    // The tunnel now asks for the app under its new internal name, which the Hub has not read yet.
    rename('gallery');
    await sync.triggerCloudflareSync();

    expect(await open(at('photos'))).toEqual({ endsAt: at('photos'), signedIn: true });
  });

  it('moves to the new address of a renamed app once the new name is accepted', async () => {
    await syncWithPortal();

    rename('gallery');
    await vi.advanceTimersByTimeAsync(31_000);
    // Companion Portal has not answered yet.
    expect(await signsInAt(at('photos'))).toBe(true);
    expect(await signsInAt(at('gallery'))).toBe(false);

    await sync.triggerCloudflareSync();

    // At once, and not only when the Hub would have read its app list again.
    expect(await open(at('gallery'))).toEqual({ endsAt: at('gallery'), signedIn: true });
    expect(await signsInAt(at('gallery'))).toBe(true);
    expect(await signsInAt(at('photos'))).toBe(false);
  });

  it('follows an app that is renamed twice', async () => {
    await syncWithPortal();
    portal.refusals.set(at('gallery'), { reason: 'conflict' });
    portal.refusals.set(at('pictures'), { reason: 'api_error' });

    rename('gallery');
    await syncWithPortal();
    rename('pictures');
    await syncWithPortal();

    // Refused twice: the first address still works.
    expect(await open(at('photos'))).toEqual({ endsAt: at('photos'), signedIn: true });
    expect(await signsInAt(at('gallery'))).toBe(false);
    expect(await signsInAt(at('pictures'))).toBe(false);

    // The second name goes through on a later sync.
    portal.refusals.delete(at('pictures'));
    await syncWithPortal();

    expect(await open(at('pictures'))).toEqual({ endsAt: at('pictures'), signedIn: true });
    expect(await signsInAt(at('photos'))).toBe(false);
    expect(await signsInAt(at('gallery'))).toBe(false);
  });

  it('uses the address of an app that was never renamed for as long as it has one', async () => {
    // Before the first answer the Hub knows only the name it asks for.
    expect(await signsInAt(at('photos'))).toBe(true);

    await syncWithPortal();
    expect(await open(at('photos'))).toEqual({ endsAt: at('photos'), signedIn: true });

    // Cloudflare not answering for a moment changes nothing.
    portal.refusals.set(at('photos'), { reason: 'api_error' });
    await syncWithPortal();
    expect(await open(at('photos'))).toEqual({ endsAt: at('photos'), signedIn: true });

    // The app has lost its name.
    portal.refusals.set(at('photos'), { reason: 'conflict' });
    await syncWithPortal();
    expect(await signsInAt(at('photos'))).toBe(false);
  });

  describe('an app on its own domain', () => {
    const own = 'photos.example.net';

    beforeEach(async () => {
      portal.ownDomains.set(own, 'photos:ci-marketplace');
      await syncWithPortal();
    });

    it('sends people back there, also from its platform address', async () => {
      expect(await open(own)).toEqual({ endsAt: own, signedIn: true });
      expect(await open(at('photos'))).toEqual({ endsAt: own, signedIn: true });
    });

    it.each(['conflict', 'api_error'] as const)('stays there while the new name is refused: %s', async (reason) => {
      portal.refusals.set(at('gallery'), { reason });

      rename('gallery');
      await syncWithPortal();

      expect(await open(own)).toEqual({ endsAt: own, signedIn: true });
      expect(await open(at('photos'))).toEqual({ endsAt: own, signedIn: true });
      expect(await signsInAt(at('photos'))).toBe(true);
      expect(await signsInAt(at('gallery'))).toBe(false);
    });

    it('signs people in at its old platform address while the Portal has not taken up the new name', async () => {
      portal.refusals.set(at('gallery'), { reason: 'zone_unreachable', hostname: undefined });

      rename('gallery');
      await syncWithPortal();

      // The Hub takes the app off its own domain here, because the Portal still ties that to the old name.
      expect(app.customDomain).toBeNull();
      expect(await open(own)).toEqual({ endsAt: at('photos'), signedIn: true });
      expect(await open(at('photos'))).toEqual({ endsAt: at('photos'), signedIn: true });
      expect(await signsInAt(at('gallery'))).toBe(false);

      portal.refusals.clear();
      await syncWithPortal();

      expect(await open(own)).toEqual({ endsAt: own, signedIn: true });
      expect(await open(at('gallery'))).toEqual({ endsAt: own, signedIn: true });
      expect(await signsInAt(at('photos'))).toBe(false);
    });
  });

  it('takes a visitor to the Hub when it does not know which address the app has', async () => {
    // The app was at `photos` and its new name already stood refused when this Hub learned to ask.
    await syncWithPortal();
    pairing.servedHostnames = null;
    portal.refusals.set(at('gallery'), { reason: 'conflict' });

    rename('gallery');
    await syncWithPortal();

    expect(await open(at('photos'))).toEqual({ endsAt: HUB, signedIn: false });
    expect(await signsInAt(at('gallery'))).toBe(false);
  });

  it('uses the name Companion Portal files a custom app under', async () => {
    // Installed without a public name of its own. The Portal keeps the underscore in the store's name.
    app = fromPartial<AppRow>({ ...app, appName: 'tool', appStoreSlug: '_user', localSubdomain: null });
    await syncWithPortal();

    expect(await open(at('tool-_user'))).toEqual({ endsAt: at('tool-_user'), signedIn: true });
    expect(await signsInAt(at('tool-user'))).toBe(false);
  });

  it('uses the name Companion Portal gives an app when the device is called like its organization', async () => {
    portal.suffix = 'acme-acme';
    pairing.hubSubdomain = 'hub-acme-acme';
    await syncWithPortal();

    expect(await open(`photos-acme-acme.${DOMAIN}`)).toEqual({ endsAt: `photos-acme-acme.${DOMAIN}`, signedIn: true });
    expect(await signsInAt(`photos-acme.${DOMAIN}`)).toBe(false);
  });

  it('uses no address once an app has lost its own to a domain that takes no new names', async () => {
    await syncWithPortal();

    // Companion Portal leaves the app out, names no address, and takes the old one back.
    app.publicDomain = 'example.net';
    portal.refusals.set('photos-box-acme.example.net', { reason: 'zone_unreachable', hostname: undefined });
    await syncWithPortal();

    expect(await signsInAt(at('photos'))).toBe(false);
    expect(await signsInAt('photos-box-acme.example.net')).toBe(false);
  });

  it('does not use a new name while Companion Portal does not answer', async () => {
    await syncWithPortal();
    portal.reachable = false;

    rename('gallery');
    await syncWithPortal();

    expect(await signsInAt(at('photos'))).toBe(true);
    expect(await signsInAt(at('gallery'))).toBe(false);

    portal.reachable = true;
    await syncWithPortal();
    expect(await open(at('gallery'))).toEqual({ endsAt: at('gallery'), signedIn: true });
  });

  it('ignores an answer that comes after the one to a newer sync', async () => {
    await syncWithPortal();
    let answerLate: () => void = () => undefined;
    cloudflare.syncState.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          answerLate = () => resolve({ ok: true, failed: [], failures: [], synced: 1 });
        }),
    );
    // This sync has read the app under its old name.
    const older = sync.triggerCloudflareSync();
    await vi.advanceTimersByTimeAsync(0);

    rename('gallery');
    await syncWithPortal();
    answerLate();
    await older;
    await vi.advanceTimersByTimeAsync(31_000);

    expect(await open(at('gallery'))).toEqual({ endsAt: at('gallery'), signedIn: true });
    expect(await signsInAt(at('photos'))).toBe(false);
  });

  it('finishes the sync when the addresses cannot be stored, and stores them on the next one', async () => {
    await syncWithPortal();
    registration.updateServedHostnames.mockRejectedValueOnce(new Error('connection lost'));

    rename('gallery');
    await syncWithPortal();

    expect(logger.warn).toHaveBeenCalledWith("[Cloudflare] Could not store the apps' public addresses: connection lost");
    expect(logger.info).toHaveBeenCalledWith(expect.stringContaining(at('gallery')));
    expect(await signsInAt(at('gallery'))).toBe(false);

    await syncWithPortal();
    expect(await signsInAt(at('gallery'))).toBe(true);
  });

  it('stores the addresses with the pairing the sync was for', async () => {
    await syncWithPortal();

    expect(registration.updateServedHostnames).toHaveBeenCalledWith({ id: 'org-1', tunnelId: 'tunnel-1' }, expect.any(Function));
    expect(pairing.servedHostnames).toEqual({ 'photos:ci-marketplace': at('photos') });
  });
});
