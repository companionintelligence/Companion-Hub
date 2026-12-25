import { describe, expect, it } from 'vitest';

import {
  buildHubLocalOrigin,
  buildHubOwnComputerOrigins,
  buildHubPublicOrigin,
  buildHubTailnetOrigin,
  isLocalDevDomain,
  isPrivateHostname,
  isTailnetHostname,
  isUntrustedLoopbackOrigin,
  resolveHubLocalDomainRoot,
  resolveHubPublicDomainRoot,
  resolveHubPublishedPort,
} from '../hub-origin';

/**
 * The origin builders are load-bearing for the memory-connect flow: the public
 * origin must stay byte-identical to what ci-memory allowlists, and
 * `isPrivateHostname` decides whether a caller is offered the LAN launcher — a
 * false positive hands a remote browser an unroutable address.
 */
describe('buildHubPublicOrigin', () => {
  it('builds the tunnel origin from the hub subdomain and domain', () => {
    expect(buildHubPublicOrigin({ hubSubdomain: 'hub-core2-acme', domain: 'companionintelligence.com' })).toBe(
      'https://hub-core2-acme.companionintelligence.com',
    );
  });

  it('returns null for an unregistered appliance (no hub subdomain)', () => {
    expect(buildHubPublicOrigin({ hubSubdomain: undefined, domain: 'companionintelligence.com' })).toBeNull();
  });

  it('returns null for the unprovisioned placeholder domain rather than inventing a host', () => {
    expect(buildHubPublicOrigin({ hubSubdomain: 'hub-x', domain: 'example.com' })).toBeNull();
  });

  it('returns null when the domain is missing or blank', () => {
    expect(buildHubPublicOrigin({ hubSubdomain: 'hub-x', domain: '   ' })).toBeNull();
    expect(buildHubPublicOrigin({ hubSubdomain: 'hub-x', domain: null })).toBeNull();
  });
});

describe('buildHubLocalOrigin', () => {
  it('builds a LAN origin from the internal IP and gateway port', () => {
    expect(buildHubLocalOrigin({ internalIp: '192.168.1.9', port: 8080 })).toBe('http://192.168.1.9:8080');
  });

  it('omits port 80 so the origin matches what a browser reports', () => {
    // A trailing `:80` would make every URL.origin comparison this feeds fail.
    expect(buildHubLocalOrigin({ internalIp: '192.168.1.9', port: 80 })).toBe('http://192.168.1.9');
    expect(buildHubLocalOrigin({ internalIp: '192.168.1.9' })).toBe('http://192.168.1.9');
  });

  it('collapses a listen-all internal IP to loopback', () => {
    // 0.0.0.0 is not connectable from a browser, but the appliance DID report an
    // address — callers gate this on the caller's own host.
    expect(buildHubLocalOrigin({ internalIp: '0.0.0.0', port: 8080 })).toBe('http://127.0.0.1:8080');
    expect(buildHubLocalOrigin({ internalIp: '::', port: 8080 })).toBe('http://127.0.0.1:8080');
  });

  it('yields nothing at all when no internal IP is configured', () => {
    // NOT loopback: "we were never told the LAN address" is a different claim
    // from "the Hub is at 127.0.0.1". Publishing the latter would put a
    // meaningless origin into every app's CI_HUB_ORIGINS allowlist and offer it
    // as a launcher to browsers that are not on this machine.
    expect(buildHubLocalOrigin({ internalIp: undefined, port: 8080 })).toBeNull();
    expect(buildHubLocalOrigin({ internalIp: '   ', port: 8080 })).toBeNull();
  });

  it('brackets an IPv6 literal', () => {
    expect(buildHubLocalOrigin({ internalIp: 'fd00::1', port: 8080 })).toBe('http://[fd00::1]:8080');
  });
});

// CI_HUB_ORIGINS and the connect flow's return origin both go through this one test, so the Hub can't start
// a flow on an origin CI Memory was never told to trust (CI-Hub#2655).
describe('isUntrustedLoopbackOrigin', () => {
  it.each(['http://127.0.0.1', 'http://127.0.0.1:5002', 'http://[::1]', 'http://[::1]:5002', 'http://127.0.0.1/'])('is true for %s', (origin) => {
    expect(isUntrustedLoopbackOrigin(origin)).toBe(true);
  });

  it.each(['http://192.168.1.9', 'https://hub-x.example.com', 'http://127.0.0.10', 'http://127.0.0.1.example.com'])('is false for %s', (origin) => {
    expect(isUntrustedLoopbackOrigin(origin)).toBe(false);
  });
});

describe("the Hub's addresses on its own computer", () => {
  it('names each loopback address a browser can have the Hub open at, on the published port', () => {
    expect(buildHubOwnComputerOrigins(5002)).toEqual(['http://127.0.0.1:5002', 'http://localhost:5002', 'http://[::1]:5002']);
  });

  it('writes them as a browser does, without port 80', () => {
    for (const origin of [...buildHubOwnComputerOrigins(80), ...buildHubOwnComputerOrigins(5002)]) {
      expect(new URL(origin).origin).toBe(origin);
    }
  });

  // Every compose file sets API_PORT to 5002 inside the container, whatever port the host publishes.
  it('takes the published port from the env file before the container', () => {
    expect(resolveHubPublishedPort('5012', '5002')).toBe(5012);
    expect(resolveHubPublishedPort(' "5012" ', '5002')).toBe(5012);
    expect(resolveHubPublishedPort(undefined, '5002')).toBe(5002);
  });

  it.each(['', 'auto', '0', '70000', '50.5'])('does not take %j for a port', (value) => {
    expect(resolveHubPublishedPort(value, '5002')).toBe(5002);
    expect(resolveHubPublishedPort(value, value)).toBe(3000);
  });
});

describe('isPrivateHostname', () => {
  it.each([
    ['localhost', true],
    ['127.0.0.1', true],
    ['10.1.2.3', true],
    ['172.16.0.1', true],
    ['172.31.255.254', true],
    ['192.168.1.9', true],
    ['169.254.10.1', true],
    ['100.64.0.1', true],
    ['hub.local', true],
    ['core-2.lan', true],
    ['gateway.internal', true],
    // `.localhost` is loopback by RFC 6761 and the local/E2E gateway suffix, so a
    // caller there is on-machine and must be offered the LAN launcher.
    ['hub-core2-acme.ci.localhost', true],
    ['::1', true],
    ['fd00::1', true],
    ['fe80::1', true],
  ])('treats %s as private', (host, expected) => {
    expect(isPrivateHostname(host)).toBe(expected);
  });

  it.each([
    ['hub-core2-acme.companionintelligence.com', false],
    ['8.8.8.8', false],
    // 172.32/12 is outside RFC1918 — an off-by-one here would leak the LAN
    // launcher to a public address.
    ['172.32.0.1', false],
    ['172.15.255.255', false],
    ['192.169.1.1', false],
    ['11.0.0.1', false],
    ['', false],
    [null, false],
    [undefined, false],
  ])('treats %s as public', (host, expected) => {
    expect(isPrivateHostname(host as string | null | undefined)).toBe(expected);
  });

  it('ignores case and IPv6 brackets', () => {
    expect(isPrivateHostname('HUB.LOCAL')).toBe(true);
    expect(isPrivateHostname('[::1]')).toBe(true);
  });
});

describe('buildHubTailnetOrigin', () => {
  it('builds an https origin from the node FQDN when the VPN is connected and servable', () => {
    expect(buildHubTailnetOrigin({ connected: true, httpsAvailable: true, nodeFqdn: 'hub-x.example.ts.net' })).toBe('https://hub-x.example.ts.net');
  });

  it('strips the trailing dot MagicDNS reports and lowercases', () => {
    // `tailscale status` returns DNSName with a trailing dot; an origin carrying
    // it would fail every URL.origin comparison it feeds.
    expect(buildHubTailnetOrigin({ connected: true, httpsAvailable: true, nodeFqdn: 'Hub-X.example.ts.net.' })).toBe('https://hub-x.example.ts.net');
  });

  it('returns null when disconnected — a stale FQDN is not an origin', () => {
    expect(buildHubTailnetOrigin({ connected: false, httpsAvailable: true, nodeFqdn: 'hub-x.example.ts.net' })).toBeNull();
  });

  it('returns null without tailnet HTTPS — Serve cannot publish the origin', () => {
    expect(buildHubTailnetOrigin({ connected: true, httpsAvailable: false, nodeFqdn: 'hub-x.example.ts.net' })).toBeNull();
  });

  it('returns null without a node FQDN', () => {
    expect(buildHubTailnetOrigin({ connected: true, httpsAvailable: true, nodeFqdn: '   ' })).toBeNull();
    expect(buildHubTailnetOrigin({ connected: true, httpsAvailable: true, nodeFqdn: null })).toBeNull();
  });
});

describe('isTailnetHostname', () => {
  it.each([
    ['hub-x.example.ts.net', true],
    ['hub-x.example.ts.net.', true],
    ['HUB-X.EXAMPLE.TS.NET', true],
    // Tailscale assigns from the CGNAT range; a caller arriving from it is on
    // the VPN even though isPrivateHostname also claims it.
    ['100.64.0.1', true],
    ['100.64.0.1', true],
    ['100.127.255.254', true],
    // Tailscale's IPv6 assignment range (fd7a:115c:a1e0::/48), including the
    // bracketed form URL.hostname reports for IPv6 literals.
    ['fd7a:115c:a1e0::1', true],
    ['fd7a:115c:a1e0:ab12::2', true],
    ['[fd7a:115c:a1e0::1]', true],
  ])('treats %s as tailnet', (host, expected) => {
    expect(isTailnetHostname(host)).toBe(expected);
  });

  it.each([
    // CGNAT boundaries: 100.63/100.128 are ordinary public space.
    ['100.63.255.255', false],
    ['100.128.0.1', false],
    ['192.168.1.9', false],
    // Generic unique-local IPv6 is private but NOT the tailnet — it stays
    // `local` via isPrivateHostname.
    ['fd00::1', false],
    ['hub-core2-acme.companionintelligence.com', false],
    // Suffix must match as a label boundary tail, not a lookalike domain.
    ['evil-ts.net', false],
    ['', false],
    [null, false],
    [undefined, false],
  ])('treats %s as not tailnet', (host, expected) => {
    expect(isTailnetHostname(host as string | null | undefined)).toBe(expected);
  });
});

describe('isLocalDevDomain', () => {
  it('recognises the local/E2E domain', () => {
    expect(isLocalDevDomain('ci.localhost')).toBe(true);
  });

  it('does not match a real domain', () => {
    expect(isLocalDevDomain('companionintelligence.com')).toBe(false);
    expect(isLocalDevDomain(undefined)).toBe(false);
  });
});

/**
 * Every caller that composes a Hub hostname shares these, so the precedence is the contract:
 * flipping the rungs or dropping a trim would move the Hub's identity at every one of them at
 * once, which is the failure the extraction exists to prevent.
 */
describe('resolveHubPublicDomainRoot', () => {
  it('prefers the operator override over the zone the Portal paired the Hub into', () => {
    expect(resolveHubPublicDomainRoot({ domain: 'companionintelligence.com', userSettings: { domain: 'ops.example' } })).toBe('ops.example');
  });

  it('falls back to the paired zone when no override is set', () => {
    expect(resolveHubPublicDomainRoot({ domain: 'companionintelligence.com', userSettings: {} })).toBe('companionintelligence.com');
    expect(resolveHubPublicDomainRoot({ domain: 'companionintelligence.com', userSettings: null })).toBe('companionintelligence.com');
    expect(resolveHubPublicDomainRoot({ domain: 'companionintelligence.com' })).toBe('companionintelligence.com');
  });

  it('treats a blank or whitespace-only override as no override at all', () => {
    expect(resolveHubPublicDomainRoot({ domain: 'companionintelligence.com', userSettings: { domain: '   ' } })).toBe('companionintelligence.com');
    expect(resolveHubPublicDomainRoot({ domain: 'companionintelligence.com', userSettings: { domain: '' } })).toBe('companionintelligence.com');
  });

  it('trims both rungs, because a padded root builds a hostname nothing resolves', () => {
    expect(resolveHubPublicDomainRoot({ domain: ' companionintelligence.com ' })).toBe('companionintelligence.com');
    expect(resolveHubPublicDomainRoot({ domain: 'companionintelligence.com', userSettings: { domain: ' ops.example ' } })).toBe('ops.example');
  });

  it('returns an empty string rather than undefined when nothing is configured', () => {
    // buildHubPublicOrigin and isSafeHandoffNext both test falsiness, so '' is the safe floor.
    expect(resolveHubPublicDomainRoot({})).toBe('');
    expect(resolveHubPublicDomainRoot({ domain: null, userSettings: { domain: null } })).toBe('');
  });
});

describe('resolveHubLocalDomainRoot', () => {
  it('applies the same precedence as the public root', () => {
    expect(resolveHubLocalDomainRoot({ localDomain: 'ci.lan', userSettings: { localDomain: 'ops.lan' } })).toBe('ops.lan');
    expect(resolveHubLocalDomainRoot({ localDomain: 'ci.lan', userSettings: {} })).toBe('ci.lan');
    expect(resolveHubLocalDomainRoot({ localDomain: ' ci.lan ', userSettings: { localDomain: '   ' } })).toBe('ci.lan');
    expect(resolveHubLocalDomainRoot({})).toBe('');
  });
});
