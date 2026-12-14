import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  arrivedThroughTunnel,
  callerSourceIp,
  carriesTunnelMarker,
  DEFAULT_POOL_PRESSURE_WEIGHT,
  MAX_POOL_PRESSURE_WEIGHT,
  MAX_PRESSURE_BAND,
  MIN_POOL_PRESSURE_WEIGHT,
  UNKNOWN_PRESSURE,
  HUB_POOL_MAX_PROMPT_TOKENS_ENV_VAR,
  MAX_POOL_MAX_PROMPT_TOKENS,
  MIN_POOL_MAX_PROMPT_TOKENS,
  clampContainerRollup,
  clampPressureBand,
  clampPromptCeiling,
  describeHubPoolDisabled,
  describeHubPoolInboundRefused,
  effectivePeerPressureBand,
  isCapabilitiesSnapshotFresh,
  inventoryListsModel,
  isHubPoolEnabled,
  isMdnsPeerName,
  isNameOnTailnet,
  normalizePeerFqdn,
  sameModelId,
  TUNNEL_MARKER_HEADERS,
  resolveHubPoolDirections,
  resolveHubPoolEnabled,
  resolvePoolMaxPromptTokens,
  type HubPoolDisabledBy,
} from '../hub-pool';

describe('normalizePeerFqdn', () => {
  it('accepts and canonicalizes a MagicDNS name', () => {
    expect(normalizePeerFqdn('hub-demo.tailxyz.ts.net')).toBe('hub-demo.tailxyz.ts.net');
    expect(normalizePeerFqdn('  Hub-Demo.TailXYZ.TS.NET  ')).toBe('hub-demo.tailxyz.ts.net');
    expect(normalizePeerFqdn('hub-demo.tailxyz.ts.net.')).toBe('hub-demo.tailxyz.ts.net');
  });

  it.each([
    ['a scheme', 'https://evil.example.com'],
    ['a scheme-relative host', '//evil.example.com'],
    ['embedded credentials', 'peer.ts.net@evil.example.com'],
    ['a port', 'peer.ts.net:8443'],
    ['a path', 'peer.ts.net/../../attacker'],
    ['a query', 'peer.ts.net?x=1'],
    ['a fragment', 'peer.ts.net#frag'],
    ['percent-encoding', 'peer%2ets%2enet'],
    ['whitespace inside', 'peer .ts.net'],
    ['an empty label', 'peer..ts.net'],
    ['a leading dot', '.peer.ts.net'],
    ['a leading hyphen', '-peer.ts.net'],
    ['a single label', 'localhost'],
    ['an IPv4 literal', '10.0.0.1'],
    ['a bracketed IPv6 literal', '[::1]'],
    ['an IPv6 literal', 'fd7a:115c:a1e0::1'],
    ['an empty string', '   '],
  ])('rejects %s', (_case, value) => {
    expect(normalizePeerFqdn(value)).toBeNull();
  });

  it('rejects a name longer than the DNS maximum', () => {
    const label = 'a'.repeat(63);
    expect(normalizePeerFqdn(`${label}.${label}.${label}.${label}.net`)).toBeNull();
  });
});

describe('isMdnsPeerName', () => {
  it.each(['core-9.local', 'CORE-9.Local', 'core-9.local.', '  core-9.local  ', 'a.b.local', 'local'])('treats %j as an mDNS name', (name) => {
    expect(isMdnsPeerName(name)).toBe(true);
  });

  // A tailnet name that merely contains the word, and the loopback domain, are not mDNS names.
  it.each(['core-9.tailxyz.ts.net', 'local.tailxyz.ts.net', 'core-9.localhost', 'core-9.locals', 'my-local', '192.168.1.42'])(
    'leaves %j alone',
    (name) => {
      expect(isMdnsPeerName(name)).toBe(false);
    },
  );
});

describe('isNameOnTailnet', () => {
  it.each(['tailxyz.ts.net', '.TailXYZ.ts.net.'])('accepts a name under the suffix when the tailnet reads %j', (tailnet) => {
    expect(isNameOnTailnet('peer.tailxyz.ts.net', tailnet)).toBe(true);
  });

  // Another tailnet, the suffix followed by more labels, and a label that only ends in the suffix's text.
  it.each(['peer.other.ts.net', 'tailxyz.ts.net.evil.com', 'evil-tailxyz.ts.net'])('refuses %j', (name) => {
    expect(isNameOnTailnet(name, 'tailxyz.ts.net')).toBe(false);
  });

  it.each([null, undefined, '', '  ', '.'])('accepts any name when this Hub has no tailnet (%j), as the inbound check does', (tailnet) => {
    expect(isNameOnTailnet('hub.example.com', tailnet)).toBe(true);
    expect(isNameOnTailnet('peer.other.ts.net', tailnet)).toBe(true);
  });
});

describe('carriesTunnelMarker', () => {
  function lookup(headers: Record<string, string | string[]>): (name: string) => string | string[] | undefined {
    return (name) => headers[name.toLowerCase()];
  }

  it.each(TUNNEL_MARKER_HEADERS.map((header) => [header]))('is true for a request carrying %s', (header) => {
    expect(carriesTunnelMarker(lookup({ [header]: 'edge-value' }))).toBe(true);
    expect(carriesTunnelMarker(lookup({ [header]: ['edge-value'] }))).toBe(true);
  });

  it('is false for x-forwarded-for alone, which any caller can send', () => {
    expect(carriesTunnelMarker(lookup({ 'x-forwarded-for': '203.0.113.9' }))).toBe(false);
  });

  it('is false for a request with no headers, and for an empty marker value', () => {
    expect(carriesTunnelMarker(lookup({}))).toBe(false);
    expect(carriesTunnelMarker(lookup({ 'cf-ray': '', 'cf-connecting-ip': [] }))).toBe(false);
  });
});

describe('resolveHubPoolEnabled', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('is on when neither switch says otherwise, including before the setting has ever been written', () => {
    expect(resolveHubPoolEnabled(undefined)).toEqual({ enabled: true, disabledBy: null });
    expect(resolveHubPoolEnabled(true)).toEqual({ enabled: true, disabledBy: null });
  });

  it('reports the persisted setting as the reason when only it is off', () => {
    expect(resolveHubPoolEnabled(false)).toEqual({ enabled: false, disabledBy: 'setting' });
  });

  it('lets HUB_POOL_USER_DISABLED override a setting that says on', () => {
    // The whole point of the env switch: an operator-of-the-box decision a UI toggle cannot undo.
    vi.stubEnv('HUB_POOL_USER_DISABLED', 'true');

    expect(resolveHubPoolEnabled(true)).toEqual({ enabled: false, disabledBy: 'env' });
    expect(isHubPoolEnabled(true)).toBe(false);
  });

  it('attributes the env switch even when the setting is also off, so the UI names the one that must be changed', () => {
    vi.stubEnv('HUB_POOL_USER_DISABLED', 'true');

    expect(resolveHubPoolEnabled(false).disabledBy).toBe('env');
  });

  it('only treats the exact string "true" as disabled', () => {
    vi.stubEnv('HUB_POOL_USER_DISABLED', 'false');
    expect(resolveHubPoolEnabled(undefined).enabled).toBe(true);

    vi.stubEnv('HUB_POOL_USER_DISABLED', '1');
    expect(resolveHubPoolEnabled(undefined).enabled).toBe(true);
  });

  it('names the switch actually in force, so an operator does not go editing the wrong file', () => {
    expect(describeHubPoolDisabled('env')).toContain('HUB_POOL_USER_DISABLED');
    expect(describeHubPoolDisabled('setting')).toContain('Settings');
    expect(describeHubPoolDisabled('setting')).not.toContain('HUB_POOL_USER_DISABLED');
  });
});

describe('resolveHubPoolDirections', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  /**
   * The whole precedence, one row per reachable combination of the four inputs that bear on a
   * direction. Written out rather than derived, because this is the only place the rules live and a
   * loop that re-implements them would agree with a bug.
   *
   * Columns: the master env flag, the persisted master, the direction's own env flag, the
   * direction's persisted flag → the effective state of THAT direction.
   */
  type Row = [
    masterEnv: boolean,
    masterSetting: boolean | undefined,
    directionEnv: boolean,
    directionSetting: boolean | undefined,
    expected: { enabled: boolean; disabledBy: HubPoolDisabledBy | null },
  ];

  const ON = { enabled: true, disabledBy: null } as const;
  const OFF_ENV = { enabled: false, disabledBy: 'env' } as const;
  const OFF_SETTING = { enabled: false, disabledBy: 'setting' } as const;

  const TRUTH_TABLE: Row[] = [
    // Master env off wins over everything, including a direction that is explicitly on.
    [true, undefined, false, undefined, OFF_ENV],
    [true, undefined, false, false, OFF_ENV],
    [true, undefined, true, undefined, OFF_ENV],
    [true, undefined, true, false, OFF_ENV],
    [true, true, false, undefined, OFF_ENV],
    [true, false, false, undefined, OFF_ENV],
    // Master setting off: both directions off, attributed to the setting.
    [false, false, false, undefined, OFF_SETTING],
    [false, false, false, false, OFF_SETTING],
    // ...but the direction's own env flag does NOT get the credit — the master is what must change.
    [false, false, true, undefined, OFF_SETTING],
    [false, false, true, false, OFF_SETTING],
    // Master on: the direction's env flag wins over its persisted value.
    [false, undefined, true, undefined, OFF_ENV],
    [false, true, true, true, OFF_ENV],
    [false, true, true, false, OFF_ENV],
    // Master on, no direction env: the persisted direction flag decides, opt-out.
    [false, undefined, false, false, OFF_SETTING],
    [false, true, false, false, OFF_SETTING],
    // Everything on, including the untouched-settings.json case that must reproduce today exactly.
    [false, undefined, false, undefined, ON],
    [false, true, false, true, ON],
  ];

  it.each(TRUTH_TABLE)(
    'master env=%s setting=%s, direction env=%s setting=%s',
    (masterEnv, masterSetting, directionEnv, directionSetting, expected) => {
      if (masterEnv) vi.stubEnv('HUB_POOL_USER_DISABLED', 'true');
      if (directionEnv) vi.stubEnv('HUB_POOL_OUTBOUND_DISABLED', 'true');

      const directions = resolveHubPoolDirections({
        poolEnabled: masterSetting as boolean,
        poolOutboundEnabled: directionSetting as boolean,
        poolInboundEnabled: true,
      });

      expect(directions.outbound).toEqual(expected);
    },
  );

  it('is on in both directions when nothing says otherwise — the untouched-appliance case', () => {
    // The regression fence for "a single-node Hub is completely unaffected": absent settings and an
    // absent .env must resolve to exactly what the build before these switches did.
    expect(resolveHubPoolDirections({ poolEnabled: undefined as unknown as boolean } as never)).toEqual({
      outbound: { enabled: true, disabledBy: null },
      inbound: { enabled: true, disabledBy: null },
    });
  });

  it('switches one direction without touching the other', () => {
    const outboundOff = resolveHubPoolDirections({ poolEnabled: true, poolOutboundEnabled: false, poolInboundEnabled: true });
    expect(outboundOff.outbound.enabled).toBe(false);
    expect(outboundOff.inbound.enabled).toBe(true);

    vi.stubEnv('HUB_POOL_INBOUND_DISABLED', 'true');
    const inboundOff = resolveHubPoolDirections({ poolEnabled: true, poolOutboundEnabled: true, poolInboundEnabled: true });
    expect(inboundOff.inbound).toEqual({ enabled: false, disabledBy: 'env' });
    expect(inboundOff.outbound.enabled).toBe(true);
  });

  it('only treats the exact string "true" as disabled, like the master switch', () => {
    vi.stubEnv('HUB_POOL_OUTBOUND_DISABLED', '1');
    expect(resolveHubPoolDirections({ poolEnabled: true, poolOutboundEnabled: true, poolInboundEnabled: true }).outbound.enabled).toBe(true);
  });

  it('describes an inbound refusal without blaming the master switch, which means something else', () => {
    // The master switch means "I have left the pool" and 503s the capability probe; these two mean
    // "still here, just not serving", so the copy must not send an operator to the same place.
    expect(describeHubPoolInboundRefused('inbound_disabled')).toContain('inbound pooling');
    expect(describeHubPoolInboundRefused('peer_disabled')).toContain('this peer');
    expect(describeHubPoolInboundRefused('inbound_disabled')).not.toContain('HUB_POOL_USER_DISABLED');
  });
});

describe('arrivedThroughTunnel', () => {
  it.each(['cf-ray', 'cf-connecting-ip', 'cf-visitor', 'true-client-ip'])('reads %s as the tunnel', (header) => {
    expect(arrivedThroughTunnel({ headers: { [header]: 'x' } })).toBe(true);
  });

  it('reads no marker, an empty marker and a missing request as not the tunnel', () => {
    expect(arrivedThroughTunnel({ headers: {} })).toBe(false);
    expect(arrivedThroughTunnel({ headers: { 'cf-ray': '' } })).toBe(false);
    expect(arrivedThroughTunnel(undefined)).toBe(false);
  });
});

describe('callerSourceIp — the only address a per-source limiter may key on', () => {
  /** A request as Express hands it over: `ip` already resolved, headers as received. */
  function req(ip: string | undefined, headers: Record<string, string> = {}) {
    return { ip, headers };
  }

  it('returns the address when nothing sat in front of the request', () => {
    // The LAN / tailnet case, which is how pool peers actually arrive.
    expect(callerSourceIp(req('100.64.0.7'), undefined)).toBe('100.64.0.7');
  });

  it('refuses the address when the request came through the Cloudflare tunnel', () => {
    // `req.ip` here is the tunnel's own private address — the SAME value for every caller on earth,
    // so keying a "per-source" cooldown on it would silently make it a global one.
    expect(callerSourceIp(req('172.18.0.4', { 'cf-ray': 'abc123-LHR' }), undefined)).toBeUndefined();
    expect(callerSourceIp(req('172.18.0.4', { 'cf-connecting-ip': '203.0.113.9' }), undefined)).toBeUndefined();
  });

  it('refuses the address when any proxy forwarded the request', () => {
    expect(callerSourceIp(req('172.18.0.4', { 'x-forwarded-for': '203.0.113.9' }), undefined)).toBeUndefined();
  });

  it('trusts the address once HUB_TRUST_PROXY is set, because Express has then resolved the chain', () => {
    // The whole point of the variable: with it set, `req.ip` IS the client, and the IP key becomes
    // the meaningful defence-in-depth it was always meant to be.
    expect(callerSourceIp(req('203.0.113.9', { 'x-forwarded-for': '203.0.113.9, 172.18.0.4' }), '1')).toBe('203.0.113.9');
  });

  it('returns nothing when there is no address at all, rather than a bucket named "undefined"', () => {
    expect(callerSourceIp(req(undefined), undefined)).toBeUndefined();
  });

  it('tolerates a request object with no headers', () => {
    expect(callerSourceIp({ ip: '100.64.0.7' }, undefined)).toBe('100.64.0.7');
  });
});

describe('clampContainerRollup', () => {
  const sane = { running: 3, stopped: 1, total: 4, cpuPercent: 42.5, memoryBytes: 1_073_741_824 };

  it('passes a believable rollup through unchanged', () => {
    expect(clampContainerRollup(sane)).toEqual(sane);
  });

  it('keeps a genuine all-zero rollup, which is a claim and not an absence', () => {
    // "Nothing is running on this box" is a real, reportable state. Rejecting it here would erase
    // the only difference between an idle peer and one that cannot tell us anything.
    const idle = { running: 0, stopped: 0, total: 0, cpuPercent: 0, memoryBytes: 0 };

    expect(clampContainerRollup(idle)).toEqual(idle);
  });

  it('accepts a fractional cpuPercent, which is what a real sample looks like', () => {
    expect(clampContainerRollup({ ...sane, cpuPercent: 0.37 })?.cpuPercent).toBe(0.37);
  });

  it.each([
    ['a missing key', undefined],
    ['null', null],
    ['an array', [1, 2, 3]],
    ['a number', 4],
    ['a string', '4 containers'],
    ['true', true],
    ['an empty object', {}],
    ['a negative count', { ...sane, running: -1 }],
    ['a fractional count', { ...sane, total: 4.5 }],
    ['an absurd count', { ...sane, running: 0, stopped: 0, total: 10_001 }],
    ['a negative cpu figure', { ...sane, cpuPercent: -12 }],
    ['an absurd cpu figure', { ...sane, cpuPercent: 1e9 }],
    ['a negative memory figure', { ...sane, memoryBytes: -1 }],
    ['an absurd memory figure', { ...sane, memoryBytes: 2 ** 60 }],
    ['NaN', { ...sane, cpuPercent: Number.NaN }],
    ['Infinity', { ...sane, memoryBytes: Number.POSITIVE_INFINITY }],
    ['a numeric string', { ...sane, total: '4' }],
    ['a word', { ...sane, running: 'lots' }],
    ['a nested object', { ...sane, memoryBytes: { bytes: 1 } }],
    ['more running than exist', { ...sane, running: 9, total: 4 }],
    ['more stopped than exist', { ...sane, stopped: 9, total: 4 }],
  ])('rejects %s', (_label, raw) => {
    // Everything here arrives inside `last_capabilities`: free-form jsonb written by a remote
    // machine, on rows that can predate any write-side check. The clamp has to live on the READ
    // path, exactly like `clampPressureBand`.
    expect(clampContainerRollup(raw)).toBeNull();
  });

  it('rejects the whole rollup when one field is bad, rather than rendering a half-truth', () => {
    // A count that survived beside a memory figure that did not is a number an operator would read
    // as measured. There is no honest value to substitute, so the answer is "not reported".
    expect(clampContainerRollup({ ...sane, memoryBytes: -1 })).toBeNull();
  });

  it('never maps a rejected value to zeros, which would draw a hostile peer as an idle one', () => {
    expect(clampContainerRollup({ ...sane, running: -1 })).not.toEqual({ running: 0, stopped: 0, total: 0, cpuPercent: 0, memoryBytes: 0 });
    expect(clampContainerRollup('idle')).toBeNull();
  });
});

describe('GPU-pressure helpers', () => {
  describe('clampPressureBand', () => {
    it.each([0, 1, 2, 3])('accepts the in-range band %i', (band) => {
      expect(clampPressureBand(band)).toBe(band);
    });

    it.each([
      ['a negative band', -1],
      ['a large negative band', -5],
      ['an out-of-range band', 4],
      ['a wildly out-of-range band', 99],
      ['a fraction', 1.5],
      ['a numeric string', '2'],
      ['a word', 'low'],
      ['null', null],
      ['undefined', undefined],
      ['NaN', Number.NaN],
      ['Infinity', Number.POSITIVE_INFINITY],
      ['an object', { band: 0 }],
      ['an array', [0]],
      ['true', true],
    ])('rejects %s', (_label, raw) => {
      // These arrive inside `last_capabilities`, which is jsonb a paired peer fully controls, and
      // rows can predate any write-side check — so the clamp has to live on the READ path.
      expect(clampPressureBand(raw)).toBeNull();
    });

    it('never maps a rejected value to 0, which would make it the most attractive candidate', () => {
      expect(clampPressureBand(-5)).not.toBe(0);
      expect(clampPressureBand('idle')).not.toBe(0);
    });
  });

  describe('UNKNOWN_PRESSURE', () => {
    it('is mid-band, not idle — an unmeasured node must never outrank one known to be idle', () => {
      expect(UNKNOWN_PRESSURE).toBe(1);
      expect(UNKNOWN_PRESSURE).toBeGreaterThan(0);
      expect(UNKNOWN_PRESSURE).toBeLessThan(MAX_PRESSURE_BAND);
    });
  });

  describe('isCapabilitiesSnapshotFresh', () => {
    const now = Date.parse('2026-09-07T12:00:00.000Z');

    it('accepts a snapshot inside the window', () => {
      expect(isCapabilitiesSnapshotFresh(new Date(now - 10_000).toISOString(), 90_000, now)).toBe(true);
    });

    it('rejects one past the window', () => {
      expect(isCapabilitiesSnapshotFresh(new Date(now - 91_000).toISOString(), 90_000, now)).toBe(false);
    });

    it('rejects a peer that has never been seen', () => {
      expect(isCapabilitiesSnapshotFresh(null, 90_000, now)).toBe(false);
    });

    it('rejects an unparseable timestamp rather than treating it as now', () => {
      expect(isCapabilitiesSnapshotFresh('not a date', 90_000, now)).toBe(false);
    });
  });

  describe('effectivePeerPressureBand', () => {
    it('returns a fresh, valid band unchanged', () => {
      expect(effectivePeerPressureBand({ reported: 2, snapshotFresh: true, forwardedInFlight: 0 })).toBe(2);
    });

    it('returns null when the peer reported nothing and we have forwarded nothing', () => {
      const band = effectivePeerPressureBand({ reported: undefined, snapshotFresh: true, forwardedInFlight: 0 });

      // Callers turn this into UNKNOWN_PRESSURE. Returning 0 here is the single defect that would
      // make silence the winning strategy for every node in the pool.
      expect(band).toBeNull();
      expect(band).not.toBe(0);
    });

    it('returns a measured 0, which is a claim and not an absence', () => {
      expect(effectivePeerPressureBand({ reported: 0, snapshotFresh: true, forwardedInFlight: 0 })).toBe(0);
    });

    it('discards the claim of a stale snapshot', () => {
      expect(effectivePeerPressureBand({ reported: 0, snapshotFresh: false, forwardedInFlight: 0 })).toBeNull();
    });

    it('floors the band by what we have forwarded, so a peer cannot pin itself at 0', () => {
      // Mirrors `peerLoad`'s max(): what we handed the peer is the one part of its load we observe
      // ourselves, and a peer running two of our requests is not idle whatever it claims.
      expect(effectivePeerPressureBand({ reported: 0, snapshotFresh: true, forwardedInFlight: 2 })).toBe(2);
    });

    it('keeps the floor even when the snapshot is stale, exactly as peerLoad does', () => {
      expect(effectivePeerPressureBand({ reported: 0, snapshotFresh: false, forwardedInFlight: 3 })).toBe(3);
    });

    it('takes the larger of claim and floor rather than their sum', () => {
      // Both numbers describe the same work from different vantage points; adding them would
      // double-count and drive an ordinary two-request peer straight to saturated.
      expect(effectivePeerPressureBand({ reported: 3, snapshotFresh: true, forwardedInFlight: 1 })).toBe(3);
    });

    it('caps the floor at the top band rather than running off the scale', () => {
      expect(effectivePeerPressureBand({ reported: 0, snapshotFresh: true, forwardedInFlight: 50 })).toBe(MAX_PRESSURE_BAND);
    });

    it.each([-5, 99, 1.5, 'low', null, Number.NaN])('ignores the hostile claim %s while honouring the floor', (hostile) => {
      expect(effectivePeerPressureBand({ reported: hostile, snapshotFresh: true, forwardedInFlight: 0 })).toBeNull();
      expect(effectivePeerPressureBand({ reported: hostile, snapshotFresh: true, forwardedInFlight: 2 })).toBe(2);
    });
  });

  describe('DEFAULT_POOL_PRESSURE_WEIGHT', () => {
    it('is 0, which is what removes the key from the comparator entirely', () => {
      // The default is not "small enough not to matter" — it is arithmetically absent, which is why
      // a fresh Hub ranks byte-identically to the build before this feature existed.
      expect(DEFAULT_POOL_PRESSURE_WEIGHT).toBe(0);
      expect(MIN_POOL_PRESSURE_WEIGHT).toBe(0);
      expect(MAX_POOL_PRESSURE_WEIGHT).toBe(MAX_PRESSURE_BAND);
    });
  });
});

// Ollama folds the implicit `:latest` tag; apps and engines disagree about spelling it out. Every
// app is handed `EMBEDDINGS_MODEL=nomic-embed-text`; every engine lists `nomic-embed-text:latest`.
describe('sameModelId / inventoryListsModel', () => {
  it('treats an untagged id and its :latest as the same model, in either direction', () => {
    expect(sameModelId('nomic-embed-text', 'nomic-embed-text:latest')).toBe(true);
    expect(sameModelId('nomic-embed-text:latest', 'nomic-embed-text')).toBe(true);
    expect(sameModelId('gemma3:1b', 'gemma3:1b')).toBe(true);
  });

  it('keeps every other comparison verbatim and case-sensitive', () => {
    expect(sameModelId('gemma3:1b', 'gemma3:4b')).toBe(false);
    expect(sameModelId('gemma3:1b', 'gemma3')).toBe(false);
    expect(sameModelId('Gemma3:1b', 'gemma3:1b')).toBe(false);
    expect(sameModelId('Qwen/Qwen3.5-9B', 'Qwen/Qwen3.5-9B')).toBe(true);
    expect(sameModelId('Qwen/Qwen3.5-9B', 'Qwen/Qwen3.5-9B:latest')).toBe(true);
  });

  it('reads the tag as the part after the last colon that follows the last slash', () => {
    // A colon inside a registry host is not a tag.
    expect(sameModelId('host:5000/ns/model', 'host:5000/ns/model:latest')).toBe(true);
    expect(sameModelId('host:5000/ns/model:v2', 'host:5000/ns/model')).toBe(false);
  });

  it('matches an inventory on the folded id and tolerates a missing list', () => {
    expect(inventoryListsModel(['gemma3:1b', 'nomic-embed-text:latest'], 'nomic-embed-text')).toBe(true);
    expect(inventoryListsModel(['gemma3:1b'], 'nomic-embed-text')).toBe(false);
    expect(inventoryListsModel(undefined, 'gemma3:1b')).toBe(false);
  });
});

describe('prompt ceiling helpers', () => {
  describe('clampPromptCeiling', () => {
    it('believes an in-range integer, including both bounds', () => {
      expect(clampPromptCeiling(16_000)).toBe(16_000);
      expect(clampPromptCeiling(MIN_POOL_MAX_PROMPT_TOKENS)).toBe(MIN_POOL_MAX_PROMPT_TOKENS);
      expect(clampPromptCeiling(MAX_POOL_MAX_PROMPT_TOKENS)).toBe(MAX_POOL_MAX_PROMPT_TOKENS);
    });

    it.each([
      ['absent, which is every older build', undefined],
      ['null', null],
      ['zero', 0],
      ['negative', -16_000],
      ['below the floor', MIN_POOL_MAX_PROMPT_TOKENS - 1],
      ['above the bound', MAX_POOL_MAX_PROMPT_TOKENS + 1],
      ['fractional', 16_000.5],
      ['NaN', Number.NaN],
      ['Infinity', Number.POSITIVE_INFINITY],
      ['a numeric string', '16000'],
      ['an object', { tokens: 16_000 }],
    ])('reads %s as no ceiling, so a malformed advertisement can never exclude its node', (_label, raw) => {
      expect(clampPromptCeiling(raw)).toBeNull();
    });
  });

  describe('resolvePoolMaxPromptTokens', () => {
    it('is no ceiling when neither the setting nor the env names one', () => {
      expect(resolvePoolMaxPromptTokens(null, undefined)).toEqual({ maxPromptTokens: null, setBy: null });
      expect(resolvePoolMaxPromptTokens(undefined, '')).toEqual({ maxPromptTokens: null, setBy: null });
    });

    it('applies the stored setting and says it came from there', () => {
      expect(resolvePoolMaxPromptTokens(16_000, undefined)).toEqual({ maxPromptTokens: 16_000, setBy: 'setting' });
    });

    it('lets the env override win over the setting, and says so, like every other HUB_POOL_* override', () => {
      expect(resolvePoolMaxPromptTokens(16_000, ' 8000 ')).toEqual({ maxPromptTokens: 8_000, setBy: 'env' });
      expect(resolvePoolMaxPromptTokens(null, '8000')).toEqual({ maxPromptTokens: 8_000, setBy: 'env' });
    });

    it.each([['sixteen thousand'], ['16k'], ['0'], ['-1'], ['99999999']])(
      'ignores an unusable env value %s rather than excluding this node on a .env typo',
      (envValue) => {
        expect(resolvePoolMaxPromptTokens(16_000, envValue)).toEqual({ maxPromptTokens: 16_000, setBy: 'setting' });
        expect(resolvePoolMaxPromptTokens(null, envValue)).toEqual({ maxPromptTokens: null, setBy: null });
      },
    );

    it('reads the real environment variable when no value is passed', () => {
      vi.stubEnv(HUB_POOL_MAX_PROMPT_TOKENS_ENV_VAR, '12000');
      try {
        expect(resolvePoolMaxPromptTokens(null)).toEqual({ maxPromptTokens: 12_000, setBy: 'env' });
      } finally {
        vi.unstubAllEnvs();
      }
    });
  });
});
