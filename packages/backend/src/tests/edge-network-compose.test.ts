import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { mock } from 'vitest-mock-extended';
import YAML from 'yaml';
import type { LoggerService } from '../core/logger/logger.service';
import { AuthRateLimiter } from '../modules/auth/auth-rate-limiter';
import { legacyOriginOverlay, originMode } from '../modules/docker/tunnel-origin';
import { ProxyTrustService } from '../modules/network/proxy-trust.service';

// The shared test setup mocks `fs`; these assertions are ABOUT the real files on disk.
const { readFileSync } = await vi.importActual<typeof import('node:fs')>('node:fs');

const REPO_ROOT = path.join(__dirname, '../../../..');
const COMPOSE_COPIES = ['docker-compose.prod.yml', 'packages/desktop/src-tauri/resources/docker-compose.prod.yml'];

type ComposeNetwork = { name?: string; internal?: boolean; enable_ipv6?: boolean } | null;
type ServiceNetworks = string[] | Record<string, { gw_priority?: number } | null>;
type Compose = {
  services: Record<string, { networks?: ServiceNetworks }>;
  networks: Record<string, ComposeNetwork>;
};

/** The networks a service joins, by compose key, with the `gw_priority` it gives each (Docker's default is 0). */
function joinedNetworks(networks: ServiceNetworks | undefined): { key: string; gwPriority: number }[] {
  if (!networks) return [];
  if (Array.isArray(networks)) return networks.map((key) => ({ key, gwPriority: 0 }));
  return Object.entries(networks).map(([key, config]) => ({ key, gwPriority: config?.gw_priority ?? 0 }));
}

/**
 * The Docker network a service's own outbound connections leave through, picked the way Docker
 * picks a container's default gateway: never an `internal` network, which has no gateway, and
 * among the rest the highest `gw_priority`, then a dual-stack one, then the name that sorts first.
 */
function defaultRouteNetwork(compose: Compose, service: string): string | undefined {
  const candidates = joinedNetworks(compose.services[service].networks).flatMap(({ key, gwPriority }) => {
    const network = compose.networks[key];
    return network?.internal ? [] : [{ name: network?.name ?? key, gwPriority, dualStack: network?.enable_ipv6 === true }];
  });
  candidates.sort(
    (a, b) => b.gwPriority - a.gwPriority || Number(b.dualStack) - Number(a.dualStack) || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0),
  );
  return candidates[0]?.name;
}

/*
 * Traefik trusts the forwarded client address from two fixed addresses on the edge network, so the
 * network's shape is part of the security boundary, in every copy of the stack file.
 */
describe.each(COMPOSE_COPIES)('%s edge network', (relativePath) => {
  const compose = YAML.parse(readFileSync(path.join(REPO_ROOT, relativePath), 'utf-8'));

  it('leaves Docker no address to hand out on it, so nothing can join at a hop address', () => {
    // Measured on Docker 29.8: with this range a container joining without a fixed address
    // (`network_mode: ci-hub_edge`) is refused, while the fixed members start.
    expect(compose.networks.ci_hub_edge.ipam.config).toEqual([
      { subnet: '${HUB_EDGE_SUBNET:-10.128.0.0/29}', ip_range: '${HUB_EDGE_IP_RANGE:-10.128.0.0/31}' },
    ]);
    expect(compose.services.traefik.networks.ci_hub_edge).toEqual({ ipv4_address: '${HUB_EDGE_TRAEFIK_IP:-10.128.0.2}' });
    expect(compose.services.cloudflared.networks).toEqual({
      ci_hub_edge: { ipv4_address: '${HUB_EDGE_CLOUDFLARED_IP:-10.128.0.3}' },
      ...legacyOriginOverlay.services.cloudflared.networks,
    });
    expect(compose.services['hub-tailscale'].networks.ci_hub_edge).toEqual({ ipv4_address: '${HUB_EDGE_TAILSCALE_IP:-10.128.0.4}' });
  });

  it('pins the Hub’s names to its edge address wherever a container on app networks looks them up', () => {
    const pinned = ['ci-hub:${HUB_EDGE_HUB_IP:-10.128.0.5}', 'ci-os-hub:${HUB_EDGE_HUB_IP:-10.128.0.5}'];
    expect(compose.services['ci-hub'].networks.ci_hub_edge).toEqual({ ipv4_address: '${HUB_EDGE_HUB_IP:-10.128.0.5}' });
    expect(compose.services.traefik.extra_hosts).toEqual(expect.arrayContaining(pinned));
    expect(compose.services['hub-tailscale'].extra_hosts).toEqual(pinned);
  });

  it('gives ci-hub the networks the login-start script puts it back on after a failed boot', () => {
    type Endpoint = { gw_priority?: number; aliases?: string[]; ipv4_address?: string } | null;
    const expected = Object.entries(compose.services['ci-hub'].networks as Record<string, Endpoint>)
      // `ensureTunnelOrigin` puts the Hub back on this one itself.
      .filter(([key]) => key !== 'ci_hub_origin')
      .map(([key, endpoint]) =>
        [
          compose.networks[key].name,
          ...(endpoint?.gw_priority ? ['--gw-priority', endpoint.gw_priority] : []),
          ...['ci-hub', ...(endpoint?.aliases ?? [])].flatMap((alias) => ['--alias', alias]),
          ...(endpoint?.ipv4_address ? ['--ip', endpoint.ipv4_address.replace(/^\$\{\w+:-(.+)\}$/, '$1')] : []),
        ].join(' '),
      );
    const script = readFileSync(path.join(REPO_ROOT, 'scripts/login-start/companion-hub-login-start.sh'), 'utf-8');
    const listed = /<<EOF\n([\s\S]*?)\nEOF\n/.exec(script)?.[1]?.split('\n');
    expect(listed?.sort()).toEqual(expected.sort());
  });

  it('keeps the Hub origin private and the host publish independent of the tunnel', () => {
    expect(originMode(compose)).toBe('private');
    expect(compose.services['ci-hub'].ports).toEqual(['127.0.0.1:${API_PORT:-5002}:5002', '${HUB_TAILNET_IP:-127.0.0.1}:${API_PORT:-5002}:5002']);
    expect(compose.networks.ci_hub_origin).toEqual(legacyOriginOverlay.networks.ci_hub_origin);
    expect(compose.networks.ci_hub_origin.internal).toBe(true);
    const members = Object.keys(compose.services).filter((key) => compose.services[key].networks?.ci_hub_origin);
    expect(members.sort()).toEqual(['ci-hub', 'cloudflared']);
    const hubIp = compose.services['ci-hub'].networks.ci_hub_origin.ipv4_address;
    expect(hubIp).toBe(legacyOriginOverlay.services.cloudflared.extra_hosts['host.docker.internal']);
    expect(compose.services.cloudflared.extra_hosts).toEqual([`host.docker.internal:${hubIp}`]);
    expect(defaultRouteNetwork(compose, 'cloudflared')).toBe('ci-hub_edge');
  });

  it('keeps the Hub network as the gateway for Traefik and the sidecar, not the edge that sorts first', () => {
    // Otherwise their connections to the host leave from 10.128.0.0/29, which fleet ufw rules
    // (172.16.0.0/12 from Docker bridges) drop: a port-expose app's upstream hangs to a 504.
    expect(compose.services.traefik.networks.ci_hub_network).toEqual({ gw_priority: 1 });
    expect(compose.services['hub-tailscale'].networks.ci_hub_network).toEqual({ gw_priority: 1 });
  });

  it('keeps the Hub network as the gateway for the Hub itself, not ci-hub_internal that sorts first', () => {
    // 0.2.77 moved the Hub's default route to ci-hub_internal, a bridge numbered when it was
    // created. Where a VPN or an accepted Tailscale route also claims that range, the Hub could
    // no longer reach the Portal while everything else on the computer could (#1763).
    expect(compose.services['ci-hub'].networks.ci_hub_network).toEqual({
      gw_priority: 1,
      aliases: ['ci-os-hub', 'host.docker.internal'],
    });
    expect(compose.services['ci-hub'].networks).toHaveProperty('ci_hub_internal');
  });

  it('routes every service on the Hub network through it, whatever network it also joins', () => {
    // A network added later that sorts before `ci-hub_network` takes the default route of every
    // service that joins both, unless the Hub network outranks it: the edge did that to Traefik and
    // the sidecar, and ci-hub_internal did it to the Hub.
    const onHubNetwork = Object.keys(compose.services).filter((service) =>
      joinedNetworks(compose.services[service].networks).some(({ key }) => key === 'ci_hub_network'),
    );
    expect(onHubNetwork).toEqual(expect.arrayContaining(['ci-hub', 'traefik', 'hub-tailscale']));
    for (const service of onHubNetwork) {
      expect(defaultRouteNetwork(compose, service), service).toBe('ci-hub_network');
    }
  });

  it('tells the Hub every edge address it needs', () => {
    const environment = compose.services['ci-hub'].environment;
    expect(environment.HUB_EDGE_TRAEFIK_IP).toBe('${HUB_EDGE_TRAEFIK_IP:-10.128.0.2}');
    expect(environment.HUB_EDGE_CLOUDFLARED_IP).toBe('${HUB_EDGE_CLOUDFLARED_IP:-10.128.0.3}');
    expect(environment.HUB_EDGE_TAILSCALE_IP).toBe('${HUB_EDGE_TAILSCALE_IP:-10.128.0.4}');
  });
});

/*
 * The sign-in limit believes a visitor's address only from where the connector dials the Hub. When the stack file moved
 * the connector to its own bridge and the limit was not told, every visitor of the public address became one client, and
 * ten wrong passwords a minute refused sign-in to all of them. So the route is read from the file here, not repeated.
 */
describe('the sign-in limit tells visitors of the public address apart', () => {
  type Addressed = {
    services: Record<string, { networks: Record<string, { ipv4_address?: string } | null>; extra_hosts?: string[] | Record<string, string> }>;
    networks: Record<string, { name?: string } | null>;
  };
  const withDefaults = (value: string | undefined) => value?.replace(/\$\{\w+:-([^}]*)\}/g, '$1');

  const read = (file: string) => YAML.parse(readFileSync(path.join(REPO_ROOT, file), 'utf-8')) as Addressed;
  /** An installed file from before the bridge, with what the Hub merges into it. */
  const upgraded = (): Addressed => {
    const { services, networks } = read(COMPOSE_COPIES[0]);
    const { ci_hub_origin: _bridge, ...older } = services.cloudflared.networks;
    const overlay = legacyOriginOverlay as unknown as Addressed;
    const cloudflared = { ...overlay.services.cloudflared, networks: { ...older, ...overlay.services.cloudflared.networks } };
    return { services: { ...services, cloudflared }, networks: { ...networks, ...overlay.networks } };
  };

  it.each([...COMPOSE_COPIES.map((file) => [file, () => read(file)] as const), ['an older file and the overlay', upgraded] as const])(
    'in %s',
    async (_name, stack) => {
      const { services, networks } = stack();
      const hosts = services.cloudflared.extra_hosts ?? {};
      const dialled = withDefaults(
        Array.isArray(hosts) ? hosts.find((host) => host.startsWith('host.docker.internal:'))?.split(/:(.*)/)[1] : hosts['host.docker.internal'],
      );
      const [bridge] = Object.entries(services['ci-hub'].networks).find(([, at]) => withDefaults(at?.ipv4_address) === dialled) ?? [];
      const arrivesFrom = withDefaults(services.cloudflared.networks[bridge ?? '']?.ipv4_address);
      expect(arrivesFrom).toMatch(/^\d+\.\d+\.\d+\.\d+$/);

      const addresses = Object.entries(services.cloudflared.networks).map(([key, at]) => [
        networks[key]?.name ?? key,
        { IPAddress: withDefaults(at?.ipv4_address) },
      ]);
      const docker = {
        getNetwork: () => ({ inspect: async () => ({}) }),
        getContainer: (name: string) => ({
          inspect: async () => ({ NetworkSettings: { Networks: name === 'cloudflared' ? Object.fromEntries(addresses) : {} } }),
        }),
      };
      const proxies = new ProxyTrustService(docker as never, mock<LoggerService>());
      await proxies.refresh();
      const limiter = new AuthRateLimiter(proxies);
      const visit = (visitor: string) =>
        limiter.admitRequest('login', { ip: arrivesFrom, socket: { remoteAddress: arrivesFrom }, headers: { 'cf-connecting-ip': visitor } });

      for (let i = 0; i < 10; i++) visit('203.0.113.7');

      expect(() => visit('203.0.113.7')).toThrow('AUTH_ERROR_RATE_LIMITED');
      expect(() => visit('198.51.100.20')).not.toThrow();
    },
  );
});

describe('defaultRouteNetwork', () => {
  const compose = (networks: ServiceNetworks, declared: Record<string, ComposeNetwork>): Compose => ({
    services: { app: { networks } },
    networks: declared,
  });

  it('breaks a tie by network name, the way Docker does', () => {
    expect(defaultRouteNetwork(compose(['b_key', 'a_key'], { a_key: { name: 'zz' }, b_key: { name: 'aa' } }), 'app')).toBe('aa');
    expect(defaultRouteNetwork(compose({ one: null, two: null }, { one: null, two: null }), 'app')).toBe('one');
  });

  it('lets gw_priority outrank the name, and never picks an internal network', () => {
    const declared = { first: { name: 'a' }, second: { name: 'b' } };
    expect(defaultRouteNetwork(compose({ first: null, second: { gw_priority: 1 } }, declared), 'app')).toBe('b');
    const firstInternal = { ...declared, first: { name: 'a', internal: true } };
    expect(defaultRouteNetwork(compose({ first: { gw_priority: 1 }, second: null }, firstInternal), 'app')).toBe('b');
    expect(defaultRouteNetwork(compose(['first'], firstInternal), 'app')).toBeUndefined();
  });

  it('prefers a dual-stack network at equal priority', () => {
    expect(
      defaultRouteNetwork(compose({ first: null, second: null }, { first: { name: 'a' }, second: { name: 'b', enable_ipv6: true } }), 'app'),
    ).toBe('b');
  });
});
