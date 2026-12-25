import type { Request } from 'express';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ConfigurationService } from '@/core/config/configuration.service';
import { AppFilesManager } from '@/modules/apps/app-files-manager';
import { DockerReadFacade } from '@/modules/docker/docker-read.facade';
import { EnvUtils } from '@/modules/env/env.utils';
import { TailscaleService } from '@/modules/tailscale/tailscale.service';
import { MemoryConnectController } from '../memory-connect.controller';
import { MemoryConnectService } from '../memory-connect.service';
import { MemoryProviderResolver } from '../memory-provider.resolver';
import { PendingConnectStore } from '../pending-connect.store';

/**
 * Connect Memory in the desktop window, or in a browser on the Hub's own computer (Companion-Hub#2715).
 * It needed the Hub's public address there, and a second sign-in at it.
 *
 * The real controller, service and resolver run on a desktop install: INTERNAL_IP is listen-all, so the
 * Hub knows no LAN address. The app rows, CI Memory's app.env, the tunnel and Tailscale are stand-ins.
 */
const APP = 'ci-openclaw:ci-marketplace';
const PUBLIC = 'https://hub-laptop-acme.example.org';
const TAILNET = 'https://laptop.tail1234.ts.net';
const MEMORY_PUBLIC = 'https://ci-memory-ci-marketplace-laptop-acme.example.org';
const MEMORY_TAILNET = 'https://laptop.tail1234.ts.net:8642';
const MEMORY_HERE = 'http://127.0.0.1:8642';

/** What the Hub writes for CI Memory when it publishes itself on `port`. */
const returnList = (port = 5002) => [PUBLIC, TAILNET, `http://127.0.0.1:${port}`, `http://localhost:${port}`, `http://[::1]:${port}`].join(',');

type MemoryOn = 'This machine only' | 'Private VPN' | 'Public web';
const MODES: Record<MemoryOn, { exposureMode: string; address: string }> = {
  'This machine only': { exposureMode: 'local', address: MEMORY_HERE },
  'Private VPN': { exposureMode: 'tailscale', address: MEMORY_TAILNET },
  'Public web': { exposureMode: 'cloudflare', address: MEMORY_PUBLIC },
};

interface HubOptions {
  memoryOn?: MemoryOn;
  tunnel?: 'up' | 'down' | 'unknown';
  /** The port this Hub is published on now. */
  port?: number;
  /** `CI_HUB_ORIGINS` in the app.env CI Memory was started with; null for none. */
  origins?: string | null;
  /** The operator opened CI Memory's port on the network. */
  portOnNetwork?: boolean;
  registered?: boolean;
  /** The Hub's LAN address, when the person entered one in its settings. */
  internalIp?: string;
  /** Where the connecting app itself opens. */
  appUrl?: string;
}

function makeHub(options: HubOptions = {}) {
  const { exposureMode, address } = MODES[options.memoryOn ?? 'This machine only'];
  const config = { exposureMode, portOnNetwork: options.portOnNetwork === true };
  const origins = options.origins === undefined ? returnList(options.port) : options.origins;
  const getAppEnv = vi.fn().mockResolvedValue({ path: '/data/app.env', content: origins === null ? 'PORT=8642\n' : `CI_HUB_ORIGINS=${origins}\n` });
  const getConfig = vi.fn().mockReturnValue({
    domain: 'example.org',
    localDomain: 'ci.lan',
    publishedPort: options.port ?? 5002,
    userSettings: { internalIp: options.internalIp ?? '0.0.0.0', port: 80 },
  });
  const moduleRef = {
    get: vi.fn((token: unknown) =>
      token === AppFilesManager
        ? { getAppEnv }
        : token === ConfigurationService
          ? { getConfig }
          : token === DockerReadFacade
            ? { getServiceAddressOnAppNetwork: vi.fn().mockResolvedValue('10.128.11.2') }
            : token === TailscaleService
              ? { getStatusCached: vi.fn().mockResolvedValue({ connected: true, httpsAvailable: true, nodeFqdn: 'laptop.tail1234.ts.net' }) }
              : undefined,
    ),
  };
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
  const resolver = new MemoryProviderResolver(
    {
      getInstalledAppsLite: vi
        .fn()
        .mockResolvedValue([{ appName: 'ci-memory', appStoreSlug: 'ci-marketplace', status: 'running', customDomain: null, exposureMode, config }]),
      getInstalledApps: vi.fn().mockResolvedValue([{ info: { id: 'ci-memory', urn: 'ci-memory:ci-marketplace' }, app: { config } }]),
      getApp: vi.fn().mockResolvedValue({
        info: { name: 'OpenClaw', hub_integration: { memory: { url_env: 'CI_SERVER_URL', token_env: 'CI_SERVER_TOKEN' } } },
      }),
    } as never,
    {
      checkAppAvailability: vi.fn(async (urn: string) => ({
        available: true,
        appUrl: urn === 'ci-memory:ci-marketplace' ? address : (options.appUrl ?? 'http://127.0.0.1:18789'),
      })),
      publicAddressRefusalFor: vi.fn().mockResolvedValue(null),
    } as never,
    logger as never,
    moduleRef as never,
  );
  const pending = new PendingConnectStore();
  const service = new MemoryConnectService(
    resolver,
    {} as never,
    {
      getState: vi.fn().mockResolvedValue('unconfigured'),
      getRow: vi.fn().mockResolvedValue({ state: 'unconfigured', keyExpiresAt: null }),
      getActiveConnection: vi.fn().mockResolvedValue(undefined),
      credsFromRow: vi.fn().mockReturnValue(null),
    } as never,
    pending,
    {
      getFirstDeviceRegistration: vi.fn().mockResolvedValue(options.registered === false ? null : { hubSubdomain: 'hub-laptop-acme' }),
    } as never,
    { getConfig } as never,
    logger as never,
    { getAppByUrn: vi.fn().mockResolvedValue({ status: 'running' }) } as never,
    { getHealth: vi.fn().mockReturnValue(options.tunnel ?? 'up'), invalidate: vi.fn() } as never,
    moduleRef as never,
    { getUserDtoById: vi.fn() } as never,
  );
  const controller = new MemoryConnectController(service, logger as never, {} as never, { getAppEnv } as never, new EnvUtils(), {
    assertSessionAction: vi.fn().mockResolvedValue(undefined),
  } as never);
  const create = vi.spyOn(pending, 'create');

  return {
    /** What the app's page in the Hub reads before the button is pressed. */
    status: (request: Request) => controller.status(APP, request),
    /** What the app's own server reads for the screen it shows first. `clientHost` is where its browser has the app open. */
    state: (clientHost: string) => controller.state(APP, clientHost, { headers: { host: 'ci-hub:5002' } } as unknown as Request),
    /** The Hub page's request that starts the flow: where the browser is sent, and where it comes back to. */
    async start(request: Request, next?: string) {
      const { url } = await controller.start({ app: APP, next }, request);
      const consent = url.startsWith('/') ? null : new URL(url);

      return { url, consentPage: consent && `${consent.origin}${consent.pathname}`, returnTo: consent?.searchParams.get('return') ?? null };
    },
    /** Where the browser ends once the app is connected. */
    landing: () => create.mock.calls.at(-1)?.[1],
    getAppEnv,
  };
}

/** A request from a Hub page open at `page`. `host` differs when something in between rewrote it. */
const from = (page: string, host = new URL(page).host) =>
  ({ hubPrincipal: 'session', user: { id: 7 }, headers: { host, origin: page } }) as unknown as Request;

const launcherOn = (hub: string) => `${hub}/api/memory-connect/start?app=ci-openclaw%3Aci-marketplace`;
const callbackOn = (hub: string) => `${hub}/api/memory-connect/callback`;

/** Every loopback spelling, in anything a browser could be sent to. */
const LOOPBACK = /127\.0\.0\.1|localhost|\[::1\]/;

beforeEach(() => vi.clearAllMocks());

describe('Connect Memory on the computer the Hub runs on (Companion-Hub#2715)', () => {
  describe.each(['http://127.0.0.1:5002', 'http://localhost:5002', 'http://[::1]:5002'])('with the Hub open at %s', (here) => {
    it.each(['up', 'down', 'unknown'] as const)(
      'runs the whole flow there while CI Memory is on This machine only and the public address is %s',
      async (tunnel) => {
        const hub = makeHub({ memoryOn: 'This machine only', tunnel });

        // The desktop window opens this link in the browser, so it must not be the public address: `start` refuses it.
        expect(await hub.status(from(here))).toMatchObject({
          connectable: true,
          reason: null,
          connectUrl: null,
          connectUrlLocal: launcherOn(here),
        });
        // The Hub session in the browser is on this address only, name and port, so anywhere else asks for a sign-in.
        expect(await hub.start(from(here))).toMatchObject({ consentPage: `${MEMORY_HERE}/api/connect`, returnTo: callbackOn(here) });
      },
    );

    it('needs no public address for a CI Memory on Private VPN either', async () => {
      const hub = makeHub({ memoryOn: 'Private VPN', tunnel: 'down' });

      expect(await hub.status(from(here))).toMatchObject({ connectable: true, connectUrl: null, connectUrlLocal: launcherOn(here) });
      expect(await hub.start(from(here))).toMatchObject({ consentPage: `${MEMORY_TAILNET}/api/connect`, returnTo: callbackOn(here) });
    });

    it.each(['Private VPN', 'Public web'] as const)(
      'comes back to it, not to the public address and its sign-in, with CI Memory on %s',
      async (memoryOn) => {
        const hub = makeHub({ memoryOn });

        // The desktop window still opens the public address, where its one-time ticket signs the browser in.
        expect(await hub.status(from(here))).toMatchObject({ connectable: true, connectUrl: launcherOn(PUBLIC) });
        expect(await hub.start(from(here))).toMatchObject({
          consentPage: `${MODES[memoryOn].address}/api/connect`,
          returnTo: callbackOn(here),
        });
      },
    );
  });

  describe('on a Hub that has a LAN address too, with the public address down', () => {
    const LAN = '192.168.1.20';
    const here = 'http://127.0.0.1:5002';

    it("stays on this computer's address, because the browser has no Hub session on the LAN one", async () => {
      const hub = makeHub({ memoryOn: 'Private VPN', tunnel: 'down', internalIp: LAN });

      expect(await hub.status(from(here))).toMatchObject({ connectable: true, connectUrl: null, connectUrlLocal: launcherOn(here) });
    });

    it('still offers the LAN address while CI Memory does not know this one', async () => {
      const hub = makeHub({ memoryOn: 'Private VPN', tunnel: 'down', internalIp: LAN, origins: `${PUBLIC},http://${LAN}` });

      expect(await hub.status(from(here))).toMatchObject({ connectable: true, connectUrl: null, connectUrlLocal: launcherOn(`http://${LAN}`) });
    });
  });

  // CI Memory on Public web signs a browser in at its public address only, which is down with the tunnel.
  it('says the public address is unreachable while CI Memory itself is behind it', async () => {
    const status = await makeHub({ memoryOn: 'Public web', tunnel: 'down' }).status(from('http://127.0.0.1:5002'));

    expect(status).toMatchObject({ connectable: false, reason: 'hub_unreachable', connectUrl: null, connectUrlLocal: null });
  });

  it('works on the port the Hub is published on, whichever that is', async () => {
    const hub = makeHub({ port: 5012 });

    expect((await hub.status(from('http://127.0.0.1:5012'))).connectUrlLocal).toBe(launcherOn('http://127.0.0.1:5012'));
    expect((await hub.start(from('http://127.0.0.1:5012'))).returnTo).toBe(callbackOn('http://127.0.0.1:5012'));
  });

  // The Hub's page starts the flow at its own address, and CI Memory returns a browser to a listed one only.
  it("goes on needing the public address for a page at another port, where the flow can't end", async () => {
    const forwarded = 'http://127.0.0.1:7777';

    for (const memoryOn of ['This machine only', 'Private VPN'] as const) {
      const up = makeHub({ memoryOn });

      expect(await up.status(from(forwarded))).toMatchObject({ connectable: true, connectUrl: launcherOn(PUBLIC) });
      expect((await up.start(from(forwarded))).returnTo).toBe(callbackOn(PUBLIC));
      expect(await makeHub({ memoryOn, tunnel: 'down' }).status(from(forwarded))).toMatchObject({ connectable: false, reason: 'hub_unreachable' });
    }
  });

  it("offers it on the app's own first screen too, to a browser that has the app open on this computer", async () => {
    for (const name of ['127.0.0.1', 'localhost']) {
      for (const tunnel of ['up', 'down'] as const) {
        expect(await makeHub({ tunnel }).state(`${name}:18789`)).toMatchObject({
          connectable: true,
          connectUrl: null,
          connectUrlLocal: launcherOn(`http://${name}:5002`),
        });
      }
    }
  });

  describe('where the browser ends', () => {
    const here = 'http://127.0.0.1:5002';

    it('keeps the page the person started from', async () => {
      const hub = makeHub();

      await hub.start(from(here), `${here}/apps/ci-marketplace/ci-openclaw`);

      expect(hub.landing()).toBe(`${here}/apps/ci-marketplace/ci-openclaw`);
    });

    it("opens an app that is on this computer, and the app's page in the Hub for one that isn't", async () => {
      const onThisComputer = makeHub();
      const onPublicWeb = makeHub({ appUrl: 'https://ci-openclaw-laptop-acme.example.org' });

      await onThisComputer.start(from(here));
      await onPublicWeb.start(from(here));

      expect(onThisComputer.landing()).toBe('http://127.0.0.1:18789');
      expect(onPublicWeb.landing()).toBe(`${here}/apps/ci-marketplace/ci-openclaw`);
    });

    it('is never a page on another local port that a link asked for', async () => {
      const hub = makeHub();

      await hub.start(from(here), 'http://127.0.0.1:9999/collect');

      expect(hub.landing()).toBe('http://127.0.0.1:18789');
    });
  });
});

/** CI Memory reads its return addresses when it starts, so the Hub goes by the list it was started with. */
describe('a CI Memory that does not know these addresses yet', () => {
  it.each([
    ['an older Hub started it', { origins: `${PUBLIC},${TAILNET}` }],
    ["the Hub's port changed since", { port: 5012, origins: returnList(5002) }],
  ])('asks for its restart when %s, and never returns a browser to an address it would refuse', async (_when, options) => {
    const hub = makeHub(options);
    const here = `http://127.0.0.1:${options.port ?? 5002}`;

    expect(await hub.status(from(here))).toMatchObject({
      connectable: false,
      reason: 'memory_restart_needed',
      connectUrl: null,
      connectUrlLocal: null,
    });
    expect((await hub.start(from(here))).returnTo).toBe(callbackOn(PUBLIC));
  });

  it('asks a browser on this computer only', async () => {
    const hub = makeHub({ origins: `${PUBLIC},${TAILNET}`, portOnNetwork: true });

    expect(await hub.status(from('http://192.168.1.20:5002'))).toMatchObject({ connectable: true, reason: null });
  });

  it('keeps the public address when there is no list to go by', async () => {
    const none = makeHub({ origins: null });
    const unreadable = makeHub();
    unreadable.getAppEnv.mockRejectedValue(new Error('EACCES'));

    for (const hub of [none, unreadable]) {
      expect(await hub.status(from('http://127.0.0.1:5002'))).toMatchObject({ connectable: true, connectUrl: launcherOn(PUBLIC) });
      expect((await hub.start(from('http://127.0.0.1:5002'))).returnTo).toBe(callbackOn(PUBLIC));
    }
  });
});

describe('a browser that is not on this computer, or does not say so', () => {
  const elsewhere = [
    ["the Hub's public address", PUBLIC],
    ["the Hub's Private VPN address", TAILNET],
    ["the Hub's LAN address", 'http://192.168.1.20:5002'],
    ['a LAN name', 'http://hubbox:5002'],
    ['a local-domain name', 'https://hub-laptop-acme.ci.lan'],
  ] as const;

  it.each(elsewhere)('is never sent to its own computer from %s', async (_label, page) => {
    for (const memoryOn of ['This machine only', 'Private VPN', 'Public web'] as const) {
      for (const tunnel of ['up', 'down'] as const) {
        for (const portOnNetwork of [false, true]) {
          const hub = makeHub({ memoryOn, tunnel, portOnNetwork });
          const status = await hub.status(from(page));
          const started = await hub.start(from(page));

          expect(`${status.connectUrl} ${status.connectUrlLocal} ${started.url} ${hub.landing()}`).not.toMatch(LOOPBACK);
        }
      }
    }
  });

  it.each(elsewhere)("is not offered this computer's address on the app's own first screen at %s", async (_label, page) => {
    for (const tunnel of ['up', 'down'] as const) {
      const state = await makeHub({ tunnel }).state(new URL(page).host);

      expect(`${state.connectUrl} ${state.connectUrlLocal}`).not.toMatch(LOOPBACK);
    }
  });

  // Here `Host` alone would pass it for a browser on this computer.
  it.each(elsewhere)('is never sent to its own computer from %s behind a proxy that puts loopback in Host', async (_label, page) => {
    for (const memoryOn of ['This machine only', 'Private VPN', 'Public web'] as const) {
      for (const tunnel of ['up', 'down'] as const) {
        for (const portOnNetwork of [false, true]) {
          const hub = makeHub({ memoryOn, tunnel, portOnNetwork });
          const { url } = await hub.start(from(page, '127.0.0.1:5002'), 'http://127.0.0.1:18789/chat');

          expect(`${url} ${hub.landing()}`).not.toMatch(LOOPBACK);
        }
      }
    }
  });

  it('is told where to connect instead, behind such a proxy or on a page that hides its address', async () => {
    const hidden = { ...from(PUBLIC), headers: { host: '127.0.0.1:5002', origin: 'null' } } as unknown as Request;

    for (const request of [from(PUBLIC, '127.0.0.1:5002'), hidden]) {
      expect((await makeHub().start(request)).url).toBe('/?memoryConnect=hub_computer_only');
    }
  });

  // The name in `Host` can be one a proxy in front of the Hub dials. The browser's own word for where it is counts.
  it.each([
    ['a proxy put the loopback address in Host', from(PUBLIC, '127.0.0.1:5002')],
    ['the page hides its address', { ...from(PUBLIC), headers: { host: '127.0.0.1:5002', origin: 'null' } } as unknown as Request],
    ['the request names no page', { ...from(PUBLIC), headers: { host: '127.0.0.1:5002' } } as unknown as Request],
  ])('comes back to the public address when %s', async (_when, request) => {
    expect((await makeHub({ memoryOn: 'Public web' }).start(request)).returnTo).toBe(callbackOn(PUBLIC));
  });

  it.each([
    ['another program on this computer', 'http://127.0.0.1:9999'],
    ['a second Hub on this computer', 'http://127.0.0.1:5003'],
    ['the same port over https', 'https://127.0.0.1:5002'],
  ])('never comes back to %s', async (_label, page) => {
    for (const memoryOn of ['This machine only', 'Public web'] as const) {
      const { url, returnTo } = await makeHub({ memoryOn }).start(from(page, '127.0.0.1:5002'));

      expect(returnTo).toBe(callbackOn(PUBLIC));
      expect(url).not.toContain(encodeURIComponent(page));
    }
  });

  it.each([
    ['another loopback address', 'http://127.0.0.2:5002'],
    ['a name that only starts like this computer', 'http://127.0.0.1.evil.example:5002'],
  ])('neither comes back to %s nor takes it for this computer', async (_label, page) => {
    const request = from(page, '127.0.0.1:5002');

    expect((await makeHub({ memoryOn: 'Public web' }).start(request)).returnTo).toBe(callbackOn(PUBLIC));
    expect((await makeHub().start(request)).url).toBe('/?memoryConnect=hub_computer_only');
  });
});
