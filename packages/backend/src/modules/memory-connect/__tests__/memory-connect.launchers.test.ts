import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { PublicDnsFailureReason } from '@/modules/cloudflare/cloudflare-client.service';
import { MemoryConnectService } from '../memory-connect.service';

/**
 * Regression cover for CI-Engineering#75: the launcher contract.
 *
 * The bug class these lock down is "the Hub hands out a URL it cannot keep" —
 * a launcher pointing at a dead public origin, or at a LAN address the caller
 * cannot route to. The two status endpoints deliberately fail in OPPOSITE
 * directions, so each is asserted separately.
 */
const PUBLIC_HOST = 'hub-core2-acme.companionintelligence.com';
const LAN_HOST = '192.168.1.9';
const APP = 'ci-openclaw:ci-marketplace';

const PUBLIC_LAUNCHER = `https://${PUBLIC_HOST}/api/memory-connect/start?app=ci-openclaw%3Aci-marketplace`;
const LOCAL_LAUNCHER = `http://${LAN_HOST}/api/memory-connect/start?app=ci-openclaw%3Aci-marketplace`;

function makeService(
  options: {
    tunnelHealth?: string;
    providerLocalOnly?: boolean;
    providerOnHostPort?: boolean;
    providerPortOnLoopback?: boolean;
    providerAddressRefusal?: PublicDnsFailureReason;
    providerStatus?: string;
    internalIp?: string;
    hubSubdomain?: string;
    /** Private VPN status the lazily-resolved TailscaleService reports; omit for "no VPN available". */
    tailscale?: { connected: boolean; httpsAvailable: boolean; nodeFqdn: string | null };
  } = {},
) {
  const resolver = {
    findProvider: vi.fn(),
    getProviderRuntimeInfo: vi.fn().mockResolvedValue({
      status: options.providerStatus ?? 'ready',
      localOnly: options.providerLocalOnly ?? false,
      onHostPort: options.providerOnHostPort ?? false,
      hostPortOnLoopback: options.providerPortOnLoopback,
      publicAddressRefusal: options.providerAddressRefusal,
    }),
    getProviderRuntimeStatus: vi.fn().mockResolvedValue(options.providerStatus ?? 'ready'),
    getAppPublicUrl: vi.fn().mockResolvedValue('https://app.example.org'),
    getAppAccessUrls: vi.fn().mockResolvedValue({ publicUrl: 'https://app.example.org', localUrl: 'http://192.168.1.9:8080' }),
    isConsumerApp: vi.fn().mockResolvedValue(true),
    getAppName: vi.fn().mockResolvedValue('OpenClaw'),
  };
  const connections = {
    getState: vi.fn().mockResolvedValue('unconfigured'),
    getRow: vi.fn().mockResolvedValue({ state: 'unconfigured', keyExpiresAt: null }),
    getActiveConnection: vi.fn().mockResolvedValue(undefined),
    credsFromRow: vi.fn().mockReturnValue(null),
  };
  const deviceRegistration = {
    getFirstDeviceRegistration: vi.fn().mockResolvedValue({ hubSubdomain: options.hubSubdomain ?? 'hub-core2-acme' }),
  };
  const config = {
    getConfig: vi.fn().mockReturnValue({
      domain: 'companionintelligence.com',
      localDomain: 'ci.lan',
      userSettings: { internalIp: options.internalIp ?? LAN_HOST, port: 80 },
    }),
  };
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
  const tunnelHealth = { getHealth: vi.fn().mockReturnValue(options.tunnelHealth ?? 'up'), invalidate: vi.fn() };
  // The service resolves TailscaleService lazily through ModuleRef; returning
  // undefined models a Hub with no Private VPN wired at all.
  const moduleRef = {
    get: vi.fn().mockReturnValue(options.tailscale ? { getStatusCached: vi.fn().mockResolvedValue(options.tailscale) } : undefined),
  };

  const service = new MemoryConnectService(
    resolver as never,
    {} as never,
    connections as never,
    { create: vi.fn().mockReturnValue('state-nonce'), consume: vi.fn(), recordOutcome: vi.fn() } as never,
    deviceRegistration as never,
    config as never,
    logger as never,
    { getAppByUrn: vi.fn().mockResolvedValue({ status: 'running' }) } as never,
    tunnelHealth as never,
    moduleRef as never,
    { getUserDtoById: vi.fn() } as never,
  );

  return { service, resolver, logger, tunnelHealth, connections };
}

beforeEach(() => vi.clearAllMocks());

describe('launcher selection — healthy public route', () => {
  it('offers the public launcher to a remote caller', async () => {
    const { service } = makeService();

    const status = await service.getStatus(APP, { host: PUBLIC_HOST });

    expect(status.connectUrl).toBe(PUBLIC_LAUNCHER);
    expect(status.connectable).toBe(true);
    expect(status.reason).toBeNull();
  });

  it('keeps the public launcher as the default for a LAN caller, but advertises the local one too', async () => {
    const { service } = makeService();

    const status = await service.getStatus(APP, { host: LAN_HOST });

    // "Fallback only": a working public route stays the default even on the LAN,
    // so today's behaviour is unchanged for every healthy install.
    expect(status.connectUrl).toBe(PUBLIC_LAUNCHER);
    expect(status.connectUrlLocal).toBe(LOCAL_LAUNCHER);
  });

  it('withholds the local launcher from a remote caller who could not route to it', async () => {
    const { service } = makeService();

    const status = await service.getStatus(APP, { host: PUBLIC_HOST });

    expect(status.connectUrlLocal).toBeNull();
  });

  it('treats an unknown (cold) tunnel reading as usable rather than suppressing', async () => {
    const { service } = makeService({ tunnelHealth: 'unknown' });

    const status = await service.getStatus(APP, { host: PUBLIC_HOST });

    // A Hub that has not finished its first probe must behave exactly as before.
    expect(status.connectUrl).toBe(PUBLIC_LAUNCHER);
    expect(status.connectable).toBe(true);
  });
});

describe('launcher selection — public route down', () => {
  it('falls back to the LAN launcher for a caller on the local network', async () => {
    const { service } = makeService({ tunnelHealth: 'down' });

    const status = await service.getStatus(APP, { host: LAN_HOST });

    expect(status.connectUrl).toBeNull();
    expect(status.connectUrlLocal).toBe(LOCAL_LAUNCHER);
    expect(status.connectable).toBe(true);
  });

  it('reports hub_unreachable to a remote caller instead of a dead public launcher', async () => {
    const { service } = makeService({ tunnelHealth: 'down' });

    const status = await service.getStatus(APP, { host: PUBLIC_HOST });

    // The whole point of #75: never hand out a URL that lands on a Cloudflare
    // error page with no way back.
    expect(status.connectUrl).toBeNull();
    expect(status.connectUrlLocal).toBeNull();
    expect(status.connectable).toBe(false);
    expect(status.reason).toBe('hub_unreachable');
  });

  it('reports hub_not_provisioned when there is no public origin at all', async () => {
    const { service } = makeService({ tunnelHealth: 'disabled', hubSubdomain: '' });
    // An unregistered appliance reached from somewhere non-local.
    const status = await service.getStatus(APP, { host: 'someone.example.com' });

    expect(status.connectable).toBe(false);
    expect(status.reason).toBe('hub_not_provisioned');
  });

  it('still serves a LAN caller on an unregistered appliance', async () => {
    const { service } = makeService({ tunnelHealth: 'disabled', hubSubdomain: '' });

    const status = await service.getStatus(APP, { host: LAN_HOST });

    expect(status.connectUrlLocal).toBe(LOCAL_LAUNCHER);
    expect(status.connectable).toBe(true);
  });
});

describe('launcher selection — caller on the Private VPN (CI-Engineering#78)', () => {
  const TS_HOST = 'hub-x.example.ts.net';
  const VPN = { connected: true, httpsAvailable: true, nodeFqdn: TS_HOST };
  const TAILNET_LAUNCHER = `https://${TS_HOST}/api/memory-connect/start?app=ci-openclaw%3Aci-marketplace`;

  it('keeps a tailnet caller on the tailnet origin instead of the public one', async () => {
    // The #78 report verbatim: apps load on the ts.net host, but connect handed
    // out the remembered Cloudflare origin.
    const { service } = makeService({ tailscale: VPN });

    const status = await service.getStatus(APP, { host: `${TS_HOST}:18789` });

    expect(status.connectUrl).toBe(TAILNET_LAUNCHER);
    expect(status.connectUrlLocal).toBeNull();
    expect(status.connectable).toBe(true);
  });

  it('serves a tailnet caller even with the tunnel confirmed down', async () => {
    // The VPN-only deployment: the tailnet origin, like the LAN one, does not
    // depend on tunnel health.
    const { service } = makeService({ tunnelHealth: 'down', tailscale: VPN });

    const status = await service.getStatus(APP, { host: TS_HOST });

    expect(status.connectUrl).toBe(TAILNET_LAUNCHER);
    expect(status.connectable).toBe(true);
    expect(status.reason).toBeNull();
  });

  it('classifies a raw Tailscale (CGNAT) IP as tailnet, not LAN', async () => {
    // 100.64/10 is inside the private set, but a VPN caller may be nowhere near
    // the appliance's LAN — a 192.168.x.x launcher could strand it.
    const { service } = makeService({ tunnelHealth: 'down', tailscale: VPN });

    const status = await service.getStatus(APP, { host: '100.64.0.1' });

    expect(status.connectUrl).toBe(TAILNET_LAUNCHER);
    expect(status.connectUrlLocal).toBeNull();
  });

  it('does not block a tailnet caller from a locally-exposed ci-memory', async () => {
    // A tailnet caller is inside the private network by definition — the
    // provider_local_only guard exists for confirmed REMOTE callers.
    const { service } = makeService({ providerLocalOnly: true, tailscale: VPN });

    const status = await service.getStatus(APP, { host: TS_HOST });

    expect(status.connectable).toBe(true);
    expect(status.connectUrl).toBe(TAILNET_LAUNCHER);
  });

  it('falls back to the ordinary rules when the VPN reports no usable origin', async () => {
    // A spoofed/stale ts.net Host must degrade, not dead-end: with no tailnet
    // origin to offer, the healthy public route stays the answer.
    const { service } = makeService({ tailscale: { connected: false, httpsAvailable: false, nodeFqdn: null } });

    const status = await service.getStatus(APP, { host: TS_HOST });

    expect(status.connectUrl).toBe(PUBLIC_LAUNCHER);
    expect(status.connectable).toBe(true);
  });

  it('withholds the tailnet launcher when tailnet HTTPS is unavailable — Serve cannot publish it', async () => {
    const { service } = makeService({ tailscale: { connected: true, httpsAvailable: false, nodeFqdn: TS_HOST } });

    const status = await service.getStatus(APP, { host: TS_HOST });

    expect(status.connectUrl).toBe(PUBLIC_LAUNCHER);
  });
});

describe('caller locality — the tunnel rewrites Host to the local domain', () => {
  // buildOriginServerName makes the Cloudflare tunnel send `<app>.ci.lan` to
  // Traefik, so a REMOTE visitor reaches the app carrying a private-looking host.
  // Trusting it would hand them an unroutable 192.168.x.x launcher.
  const TUNNELLED_HOST = 'openclaw-hub-core2-acme.ci.lan';

  it('does not treat a local-domain host as local, because a remote visitor arrives with one', async () => {
    const { service } = makeService({ tunnelHealth: 'down' });

    const status = await service.getStatus(APP, { host: TUNNELLED_HOST });

    expect(status.connectUrlLocal).toBeNull();
    expect(status.connectable).toBe(false);
    expect(status.reason).toBe('hub_unreachable');
  });

  it('does not advertise the LAN launcher to a local-domain caller even when the tunnel is healthy', async () => {
    const { service } = makeService();

    const status = await service.getStatus(APP, { host: TUNNELLED_HOST });

    expect(status.connectUrl).toBe(PUBLIC_LAUNCHER);
    expect(status.connectUrlLocal).toBeNull();
  });

  it('does NOT block a local-domain caller from a LAN-only ci-memory', async () => {
    // The mirror image of the two cases above, and the reason locality is
    // tri-state. `.ci.lan` means "cannot tell", and the two decisions keyed off
    // it fail in opposite directions: withholding the LAN launcher costs a remote
    // visitor nothing, but blocking here would refuse the connect to every LAN
    // user of a local-only appliance — the one deployment where a LAN-only
    // ci-memory is the normal configuration.
    const { service } = makeService({ providerLocalOnly: true });

    const status = await service.getStatus(APP, { host: TUNNELLED_HOST });

    expect(status.connectable).toBe(true);
    expect(status.connectUrl).toBe(PUBLIC_LAUNCHER);
    expect(status.reason).toBeNull();
  });

  // The flow's consent page is on Memory's public address. A refused one has no DNS record, so every caller
  // would end on a browser error (#2309).
  it('blocks Connect with a reason when the Portal refused ci-memory its public address', async () => {
    const { service } = makeService({ providerAddressRefusal: 'subdomain_quota_exceeded' });

    const status = await service.getStatus(APP, { host: 'hub-core2-acme.companionintelligence.com' });

    expect(status.connectable).toBe(false);
    expect(status.reason).toBe('memory_address_refused');
    expect(status.connectUrl).toBeNull();
    expect(status.connectUrlLocal).toBeNull();
  });

  // Cloudflare refusing the Portal's token on a zone leaves a published record live, so Connect is left to the probe at /start.
  it('keeps Connect on a zone refusal, which may leave the address serving', async () => {
    const { service } = makeService({ providerAddressRefusal: 'zone_unreachable' });

    const status = await service.getStatus(APP, { host: 'hub-core2-acme.companionintelligence.com' });

    expect(status.connectable).toBe(true);
    expect(status.reason).toBeNull();
  });

  it('still blocks a CONFIRMED remote caller from a LAN-only ci-memory', async () => {
    const { service } = makeService({ providerLocalOnly: true });

    const status = await service.getStatus(APP, { host: 'hub-core2-acme.companionintelligence.com' });

    expect(status.connectable).toBe(false);
    expect(status.reason).toBe('provider_local_only');
  });

  it('still trusts a private IP literal — nothing rewrites a Host into one', async () => {
    const { service } = makeService({ tunnelHealth: 'down' });

    const status = await service.getStatus(APP, { host: `${LAN_HOST}:8080` });

    expect(status.connectUrlLocal).toBe(LOCAL_LAUNCHER);
    expect(status.connectable).toBe(true);
  });
});

describe('launcher selection — loopback guard', () => {
  it('withholds a loopback LAN launcher from a caller who reached us on a real LAN address', async () => {
    // INTERNAL_IP unset/listen-all collapses the local origin to 127.0.0.1. On a
    // visitor's own machine that points at THEIR computer, so offering it would
    // swap one dead link for another.
    const { service } = makeService({ tunnelHealth: 'down', internalIp: '0.0.0.0' });

    const status = await service.getStatus(APP, { host: LAN_HOST });

    expect(status.connectUrlLocal).toBeNull();
    expect(status.connectable).toBe(false);
    expect(status.reason).toBe('hub_unreachable');
  });

  // `start` never returns a flow to a loopback origin, which CI_HUB_ORIGINS leaves out, so with the tunnel
  // down a loopback launcher could only end on the dead public origin (CI-Hub#2655).
  it('offers no loopback launcher as the fallback while the tunnel is down, even to a loopback caller', async () => {
    const { service } = makeService({ tunnelHealth: 'down', internalIp: '0.0.0.0' });

    const status = await service.getStatus(APP, { host: 'localhost:8080' });

    expect(status.connectUrlLocal).toBeNull();
    expect(status.connectable).toBe(false);
    expect(status.reason).toBe('hub_unreachable');
  });

  it('catches an IPv6 loopback origin too, which URL.hostname reports bracketed', async () => {
    // `new URL('http://[::1]').hostname` is '[::1]', never '::1'. Comparing the
    // raw value silently defeats this guard for every IPv6 appliance.
    const { service } = makeService({ tunnelHealth: 'down', internalIp: '::1' });

    const status = await service.getStatus(APP, { host: LAN_HOST });

    expect(status.connectUrlLocal).toBeNull();
    expect(status.connectable).toBe(false);
  });
});

describe('caller Host hardening — the Host is attacker-controlled', () => {
  it('does not classify a userinfo-spoofed Host as local', async () => {
    // `new URL('http://evil.com@192.168.1.9').hostname` is 192.168.1.9. Trusting
    // that would let a remote caller forge a private host, bypass the remote
    // block, and be handed (or told) the appliance's LAN launcher.
    const { service } = makeService({ tunnelHealth: 'down' });

    const status = await service.getStatus(APP, { host: 'evil.com@192.168.1.9' });

    expect(status.connectUrlLocal).toBeNull();
    expect(status.connectable).toBe(false);
    expect(status.reason).toBe('hub_unreachable');
  });

  it('does not crash when a repeated query key makes the Host an array', async () => {
    // Express yields string[] for `?clientHost=a&clientHost=b`; hostnameOf must
    // reject it rather than throw an uncaught TypeError and 500 the /state poll.
    const { service } = makeService({ tunnelHealth: 'down' });

    const status = await service.getStatus(APP, { host: ['192.168.1.9', 'evil.com'] as unknown as string });

    expect(status.connectable).toBe(false);
    expect(status.connectUrlLocal).toBeNull();
  });
});

describe('launcher selection — provider reachability (Problem 2)', () => {
  it('blocks a remote caller when ci-memory is exposed on the LAN only', async () => {
    const { service, logger } = makeService({ providerLocalOnly: true });

    const status = await service.getStatus(APP, { host: PUBLIC_HOST });

    // No Hub launcher can rescue this caller — the consent hop itself lands on a
    // private address, which used to just hang on an unroutable IP.
    expect(status.connectable).toBe(false);
    expect(status.reason).toBe('provider_local_only');
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('local network only'));
  });

  it('allows a LAN caller to connect to a LAN-only ci-memory', async () => {
    const { service } = makeService({ providerLocalOnly: true });

    const status = await service.getStatus(APP, { host: LAN_HOST });

    expect(status.connectable).toBe(true);
  });
});

/**
 * A listen-all Hub addresses a local-only ci-memory as 127.0.0.1. `start` stands in the host the caller
 * reached the Hub on, so only a caller with no usable host (the wrappers' state poll) has nowhere to go.
 */
describe('launcher selection — ci-memory addressed as loopback (listen-all Hub)', () => {
  const listenAll = { providerLocalOnly: true, providerOnHostPort: true, internalIp: '0.0.0.0' };

  it.each([
    ['a LAN address', `${LAN_HOST}:5002`],
    ['a single-label LAN name', 'hubbox:5002'],
    ['a local-domain name', 'hub.ci.lan'],
    ['loopback', '127.0.0.1:5002'],
  ])('keeps Connect for a caller on %s', async (_label, host) => {
    const { service } = makeService(listenAll);

    const status = await service.getStatus(APP, { host });

    expect(status.connectable).toBe(true);
    expect(status.reason).toBeNull();
  });

  it('blocks a caller with no usable host instead of offering a flow that ends on its own machine', async () => {
    const { service } = makeService(listenAll);

    const status = await service.getStatus(APP);

    expect(status.connectable).toBe(false);
    expect(status.reason).toBe('memory_loopback_only');
    expect(status.connectUrl).toBeNull();
  });

  it('still says provider_local_only to a confirmed remote caller', async () => {
    const { service } = makeService(listenAll);

    const status = await service.getStatus(APP, { host: PUBLIC_HOST });

    expect(status.reason).toBe('provider_local_only');
  });

  it('does not apply when the Hub has a real LAN address', async () => {
    const { service } = makeService({ ...listenAll, internalIp: LAN_HOST });

    const status = await service.getStatus(APP);

    expect(status.connectable).toBe(true);
  });

  it('does not apply to a Private VPN ci-memory, whose address is its tailnet name', async () => {
    const { service } = makeService({ ...listenAll, providerOnHostPort: false });

    const status = await service.getStatus(APP);

    expect(status.connectable).toBe(true);
  });
});

/**
 * ci-memory's port is published on 127.0.0.1 unless the operator opened it on the network. Its consent page then
 * opens in a browser on the Hub's own computer and nowhere else: a LAN or tailnet host stood in for its address
 * names a port nothing listens on.
 */
describe("launcher selection: ci-memory's port on 127.0.0.1 only", () => {
  const hubComputerOnly = { providerLocalOnly: true, providerOnHostPort: true, providerPortOnLoopback: true };

  it.each([
    ['a LAN address', `${LAN_HOST}:5002`, 'memory_hub_computer_only'],
    ['a tailnet name', 'hub.tailnet-abc.ts.net', 'memory_hub_computer_only_tailnet'],
    ['a local-domain name', 'hub.ci.lan', 'memory_hub_computer_only'],
  ])('blocks a caller on %s, on a listen-all Hub or one with a LAN address', async (_label, host, reason) => {
    for (const internalIp of ['0.0.0.0', LAN_HOST]) {
      const { service } = makeService({ ...hubComputerOnly, internalIp });

      const status = await service.getStatus(APP, { host });

      expect(status.connectable).toBe(false);
      expect(status.reason).toBe(reason);
      expect(status.connectUrl).toBeNull();
      expect(status.connectUrlLocal).toBeNull();
    }
  });

  // A tailnet name never counts as the Hub's own computer, even in a browser on it. "Connect from a browser on the
  // Hub's computer" sent that browser where it already was, so a tailnet caller gets its own reason.
  it("gives a tailnet caller its own reason, which doesn't send it to the Hub's computer", async () => {
    const { service } = makeService({
      ...hubComputerOnly,
      internalIp: '0.0.0.0',
      tailscale: { connected: true, httpsAvailable: true, nodeFqdn: 'hub.tailnet-abc.ts.net' },
    });

    const tailnet = await service.getUiStatus(APP, { host: 'hub.tailnet-abc.ts.net' });
    const lan = await service.getUiStatus(APP, { host: `${LAN_HOST}:5002` });

    expect(tailnet.reason).toBe('memory_hub_computer_only_tailnet');
    expect(tailnet.connectable).toBe(false);
    expect(lan.reason).toBe('memory_hub_computer_only');
  });

  it('keeps Connect for a browser on the Hub itself', async () => {
    const { service } = makeService({ ...hubComputerOnly, internalIp: '0.0.0.0' });

    for (const host of ['127.0.0.1:5002', 'localhost:5002']) {
      const status = await service.getStatus(APP, { host });

      expect(status.connectable).toBe(true);
      expect(status.reason).toBeNull();
    }
  });

  // Browsers resolve every `.localhost` name to loopback, so that browser is on the Hub's computer too.
  it('keeps Connect for a browser on a .localhost name', async () => {
    const { service } = makeService({ ...hubComputerOnly, internalIp: '0.0.0.0' });

    const status = await service.getStatus(APP, { host: 'hub.localhost' });

    expect(status.connectable).toBe(true);
    expect(status.reason).toBeNull();
    // The Hub's loopback origin opens there as well, as it does for 127.0.0.1.
    expect(status.connectUrlLocal).toBe('http://127.0.0.1/api/memory-connect/start?app=ci-openclaw%3Aci-marketplace');
  });

  it('still says provider_local_only to a confirmed remote caller', async () => {
    const { service } = makeService(hubComputerOnly);

    const status = await service.getStatus(APP, { host: PUBLIC_HOST });

    expect(status.reason).toBe('provider_local_only');
  });

  it('does not apply once the operator opened the port on the network', async () => {
    const { service } = makeService({ ...hubComputerOnly, providerPortOnLoopback: false, internalIp: '0.0.0.0' });

    const status = await service.getStatus(APP, { host: `${LAN_HOST}:5002` });

    expect(status.connectable).toBe(true);
  });
});

describe('caller locality — single-label names', () => {
  it('treats a single-label host as on the network, which a public tunnel never forwards', async () => {
    const { service } = makeService({ providerLocalOnly: true });

    const status = await service.getStatus(APP, { host: 'hubbox:5002' });

    expect(status.connectable).toBe(true);
    expect(status.reason).toBeNull();
  });
});

describe('launcher selection — provider lifecycle', () => {
  it.each([
    ['absent', 'memory_absent'],
    ['starting', 'memory_starting'],
    ['offline', 'memory_offline'],
  ])('reports %s as %s with no launcher', async (providerStatus, reason) => {
    const { service } = makeService({ providerStatus });

    const status = await service.getStatus(APP, { host: LAN_HOST });

    expect(status.connectUrl).toBeNull();
    expect(status.connectUrlLocal).toBeNull();
    expect(status.connectable).toBe(false);
    expect(status.reason).toBe(reason);
  });
});

describe('opposite fail directions for the two endpoints', () => {
  it('/state hands the wrapper null URLs so a blocking gate stands down', async () => {
    const { service } = makeService({ tunnelHealth: 'down' });

    const status = await service.getStatus(APP, { host: PUBLIC_HOST });

    expect(status.connectUrl).toBeNull();
    expect(status.connectUrlLocal).toBeNull();
  });

  it('/status still reports applicable + a reason so the Hub button can explain itself', async () => {
    const { service } = makeService({ tunnelHealth: 'down' });

    const status = await service.getUiStatus(APP, { host: PUBLIC_HOST });

    // Non-blocking surface: keep showing the action, disabled, with a reason —
    // rather than hiding it and making the feature look absent.
    expect(status.applicable).toBe(true);
    expect(status.memoryReady).toBe(true);
    expect(status.connectable).toBe(false);
    expect(status.reason).toBe('hub_unreachable');
  });
});

describe('flow origin', () => {
  it('runs the ceremony on the LAN origin when the user started there', async () => {
    const { service, resolver } = makeService();
    resolver.findProvider.mockResolvedValue({
      appUrn: 'ci-memory:ci-marketplace',
      internalUrl: 'http://gateway:8642',
      publicUrl: 'https://memory.example.org',
    });

    const consentUrl = new URL(await service.startConnect(APP as never, undefined, 'user-1', { host: LAN_HOST }));

    // The callback must come back to the origin the user is actually on: their
    // Hub session cookie does not exist on the public origin.
    expect(consentUrl.searchParams.get('return')).toBe(`http://${LAN_HOST}/api/memory-connect/callback`);
  });

  // A listen-all Hub (every desktop install) writes its LAN origin as loopback, which CI_HUB_ORIGINS leaves
  // out. Returning there ended on CI Memory's "not from a trusted source" (CI-Hub#2655).
  it.each(['127.0.0.1:5002', '[::1]:5002'])(
    'runs the ceremony on the public origin for a browser on %s, whose loopback origin CI Memory does not trust',
    async (host) => {
      const { service, resolver } = makeService({ internalIp: host.startsWith('[') ? '::1' : '0.0.0.0' });
      resolver.findProvider.mockResolvedValue({
        appUrn: 'ci-memory:ci-marketplace',
        internalUrl: 'http://gateway:8642',
        publicUrl: 'https://memory.example.org',
      });

      const consentUrl = new URL(await service.startConnect(APP as never, undefined, 'user-1', { host }));

      expect(consentUrl.searchParams.get('return')).toBe(`https://${PUBLIC_HOST}/api/memory-connect/callback`);
    },
  );

  it('starts no flow it cannot finish when a loopback origin is all the Hub has', async () => {
    const { service, resolver } = makeService({ internalIp: '0.0.0.0', hubSubdomain: '' });
    resolver.findProvider.mockResolvedValue({
      appUrn: 'ci-memory:ci-marketplace',
      internalUrl: 'http://gateway:8642',
      publicUrl: 'https://memory.example.org',
    });

    await expect(service.startConnect(APP as never, undefined, 'user-1', { host: '127.0.0.1:5002' })).rejects.toThrow(
      'This Hub has no origin to return to',
    );
  });

  it('falls back to the public origin for an unrecognised Host rather than echoing it', async () => {
    const { service, resolver } = makeService();
    resolver.findProvider.mockResolvedValue({
      appUrn: 'ci-memory:ci-marketplace',
      internalUrl: 'http://gateway:8642',
      publicUrl: 'https://memory.example.org',
    });

    const consentUrl = new URL(await service.startConnect(APP as never, undefined, 'user-1', { host: 'attacker.example.com' }));

    // Echoing an unvalidated Host into a redirect target would be an open redirect.
    expect(consentUrl.searchParams.get('return')).toBe(`https://${PUBLIC_HOST}/api/memory-connect/callback`);
  });
});

describe('post-connect landing allowlist (Problem 5)', () => {
  it('preserves a LAN `next` instead of relocating the user to the public origin', async () => {
    const { service, resolver } = makeService();
    resolver.findProvider.mockResolvedValue({
      appUrn: 'ci-memory:ci-marketplace',
      internalUrl: 'http://gateway:8642',
      publicUrl: 'https://memory.example.org',
    });
    const pending = { create: vi.fn().mockReturnValue('state-nonce'), consume: vi.fn(), recordOutcome: vi.fn() };
    // Re-wire the pending store so the stored `next` can be asserted.
    (service as unknown as { pending: typeof pending }).pending = pending;

    await service.startConnect(APP as never, 'http://192.168.1.9:8080/settings', 'user-1', { host: LAN_HOST });

    expect(pending.create).toHaveBeenCalledWith(APP, 'http://192.168.1.9:8080/settings', 'user-1');
  });

  it('still rejects an off-origin `next`', async () => {
    const { service, resolver } = makeService();
    resolver.findProvider.mockResolvedValue({
      appUrn: 'ci-memory:ci-marketplace',
      internalUrl: 'http://gateway:8642',
      publicUrl: 'https://memory.example.org',
    });
    const pending = { create: vi.fn().mockReturnValue('state-nonce'), consume: vi.fn(), recordOutcome: vi.fn() };
    (service as unknown as { pending: typeof pending }).pending = pending;

    await service.startConnect(APP as never, 'https://evil.example.com/phish', 'user-1', { host: LAN_HOST });

    expect(pending.create).toHaveBeenCalledWith(APP, 'https://app.example.org', 'user-1');
  });
});

describe('post-connect landing — the LAN fallback is gated on caller locality', () => {
  const downPrimary = { publicUrl: 'https://app.example.org', localUrl: 'http://192.168.1.9:8080', primaryAvailable: false };

  function withProvider() {
    const { service, resolver } = makeService();
    resolver.findProvider.mockResolvedValue({
      appUrn: 'ci-memory:ci-marketplace',
      internalUrl: 'http://gateway:8642',
      publicUrl: 'https://memory.example.org',
    });
    resolver.getAppAccessUrls.mockResolvedValue(downPrimary);
    const pending = { create: vi.fn().mockReturnValue('state-nonce'), consume: vi.fn(), recordOutcome: vi.fn() };
    (service as unknown as { pending: typeof pending }).pending = pending;
    return { service, pending };
  }

  it('lands a LOCAL caller on the app LAN address when the public route is down', async () => {
    const { service, pending } = withProvider();

    await service.startConnect(APP as never, undefined, 'user-1', { host: LAN_HOST });

    expect(pending.create).toHaveBeenCalledWith(APP, 'http://192.168.1.9:8080', 'user-1');
  });

  it('lands a REMOTE caller on the public URL even when it is down — the LAN address is dead to them', async () => {
    // Without the locality gate, a remote desktop user connecting while the app's
    // DNS is merely propagating would be redirected to an unroutable 192.168.x
    // address post-connect and stranded.
    const { service, pending } = withProvider();

    await service.startConnect(APP as never, undefined, 'user-1', { host: PUBLIC_HOST });

    expect(pending.create).toHaveBeenCalledWith(APP, 'https://app.example.org', 'user-1');
  });
});
