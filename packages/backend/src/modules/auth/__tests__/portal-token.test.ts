import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  applianceAudienceRefusal,
  applianceAudiencesOf,
  COMPANION_SCAN_DEVICE_CLIENT,
  DEFAULT_PORTAL_BEARER_AUDIENCES,
  DEVICE_APP_BEARER_AUDIENCES,
  extractBearerToken,
  isAddressedToAppliance,
  isIssuedToClient,
  portalClaimsIdentity,
  resetPortalJwksCacheForTests,
  setPortalTokenRequirement,
  verifyPortalIdToken,
} from '../portal-token';

afterEach(() => {
  resetPortalJwksCacheForTests();
  vi.unstubAllEnvs();
});

/** Verify a token whose verified payload is `payload`, with jose and the JWKS stubbed out and no `PORTAL_OIDC_AUDIENCE` override. */
async function verifyPayload(payload: Record<string, unknown>, audiences?: string[]) {
  vi.stubEnv('PORTAL_OIDC_AUDIENCE', '');
  const verify = vi.fn().mockResolvedValue({ payload: { sub: 'user-1', iss: 'https://hub.ci.computer', ...payload } });
  const claims = await verifyPortalIdToken('tok', {
    publicCiCloudUrl: 'https://hub.ci.computer',
    audiences,
    verify: verify as never,
    createJwks: vi.fn().mockReturnValue({}) as never,
  });
  return { claims, verify };
}

describe('extractBearerToken', () => {
  it('reads a Bearer token', () => {
    expect(extractBearerToken('Bearer abc.def.ghi')).toBe('abc.def.ghi');
    expect(extractBearerToken('bearer xyz')).toBe('xyz');
  });

  it('returns null for missing or non-Bearer auth', () => {
    expect(extractBearerToken(undefined)).toBeNull();
    expect(extractBearerToken('Basic abc')).toBeNull();
    expect(extractBearerToken('')).toBeNull();
  });
});

describe('portalClaimsIdentity', () => {
  it('prefers email over sub', () => {
    expect(portalClaimsIdentity({ sub: 's1', email: 'a@b.c', name: null })).toBe('a@b.c');
    expect(portalClaimsIdentity({ sub: 's1', email: null, name: null })).toBe('s1');
  });

  it('lower-cases the email so Bearer and cookie traffic sign the SAME X-CI-Hub-User', () => {
    // Local usernames are lower-cased on insert, so the cookie path always signs the lower-cased
    // address. A raw `Owner@Example.com` here made the same person two users to the app.
    expect(portalClaimsIdentity({ sub: 's1', email: 'Owner@Example.com', name: null })).toBe('owner@example.com');
  });

  it('trims the claim as well as folding it, because `normalizeUsername` trims', () => {
    // A padded claim that is only lower-cased is still a different string from the stored username,
    // and would put raw whitespace inside the signed header value.
    expect(portalClaimsIdentity({ sub: 's1', email: '  Owner@Example.com  ', name: null })).toBe('owner@example.com');
    expect(portalClaimsIdentity({ sub: 's1', email: '   ', name: null })).toBe('s1');
  });
});

describe('verifyPortalIdToken', () => {
  describe('with capture clients that must sign ML-DSA-65 (decision 6)', () => {
    const b64 = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
    const signedWith = (alg: string) => `${b64({ alg, kid: 'k1' })}.${b64({})}.sig`;
    const extensionToken = { sub: 'user-1', aud: 'ci-browser-extension', azp: 'ci-browser-extension', ci_appliance_binding: 2 };

    afterEach(() => setPortalTokenRequirement(null));

    async function verifyAs(alg: string, onRefused = vi.fn()) {
      setPortalTokenRequirement(() => ({ mlDsaClients: new Set(), mlDsaCaptureClients: new Set(['ci-browser-extension']), onRefused }));
      const claims = await verifyPortalIdToken(signedWith(alg), {
        publicCiCloudUrl: 'https://hub.ci.computer',
        verify: vi.fn().mockResolvedValue({ payload: extensionToken }) as never,
        createJwks: vi.fn().mockReturnValue({}) as never,
      });
      return { claims, onRefused };
    }

    it("refuses the listed client's Ed25519 token, and says why", async () => {
      const { claims, onRefused } = await verifyAs('EdDSA');

      expect(claims).toBeNull();
      expect(onRefused).toHaveBeenCalledWith({ reason: 'ed25519-capture-client', client: 'ci-browser-extension', alg: 'EdDSA' });
    });

    it('takes its ML-DSA-65 token', async () => {
      const { claims, onRefused } = await verifyAs('ML-DSA-65');

      expect(claims).toMatchObject({ sub: 'user-1', client: 'ci-browser-extension' });
      expect(onRefused).not.toHaveBeenCalled();
    });
  });

  // Someone who can forge Ed25519 writes every claim, so no claim may talk its way out of the requirement.
  describe('an Ed25519 token once Portal signs ML-DSA-65 for this Hub (decision 4)', () => {
    const b64 = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
    const signedWith = (alg: string) => `${b64({ alg, kid: 'k1' })}.${b64({})}.sig`;
    const HUB = 'urn:ci:device:hub-1';

    afterEach(() => setPortalTokenRequirement(null));

    async function verifyAs(
      payload: Record<string, unknown>,
      { alg = 'EdDSA', audiences, onRefused = vi.fn() }: { alg?: string; audiences?: string[]; onRefused?: ReturnType<typeof vi.fn> } = {},
    ) {
      vi.stubEnv('PORTAL_OIDC_AUDIENCE', '');
      setPortalTokenRequirement(() => ({
        mlDsaClients: new Set(['ci-hub', 'companion-hub-client', 'ci-server']),
        mlDsaCaptureClients: new Set(['ci-browser-extension', 'ci-applet', 'ci-even']),
        onRefused,
      }));
      const claims = await verifyPortalIdToken(signedWith(alg), {
        publicCiCloudUrl: 'https://hub.ci.computer',
        audiences,
        verify: vi.fn().mockResolvedValue({ payload: { sub: 'user-1', ci_appliance_binding: 2, ...payload } }) as never,
        createJwks: vi.fn().mockReturnValue({}) as never,
      });
      return { claims, onRefused };
    }

    it.each([
      ['names a client nobody knows in azp', { aud: ['ci-server', HUB], azp: 'made-up' }, 'ed25519-unlisted-client'],
      ['names a client this check does not take in azp', { aud: ['ci-hub', HUB], azp: 'companion-unity-scan' }, 'ed25519-unlisted-client'],
      ['names two accepted clients and no azp', { aud: ['ci-hub', 'ci-server', HUB] }, 'ed25519-unlisted-client'],
      ['is addressed to no appliance', { aud: 'ci-hub' }, 'ed25519-after-ml-dsa'],
      ['is addressed to none and stamped by an older contract', { aud: 'ci-hub', ci_appliance_binding: 1 }, 'ed25519-after-ml-dsa'],
      ['is addressed and stamped by an older contract', { aud: ['ci-hub', HUB], ci_appliance_binding: 1 }, 'ed25519-after-ml-dsa'],
      ['says it is a Hub access token', { aud: ['ci-hub', HUB], ci_use: 'hub-access', ci_appliance_binding: undefined }, 'ed25519-after-ml-dsa'],
      ['carries no stamp', { aud: ['ci-hub', HUB], ci_appliance_binding: undefined }, 'unstamped'],
    ])('is refused when it %s', async (_name, payload, reason) => {
      const { claims, onRefused } = await verifyAs(payload);

      expect(claims).toBeNull();
      expect(onRefused).toHaveBeenCalledWith(expect.objectContaining({ reason, alg: 'EdDSA' }));
    });

    it('is refused for the retired importer, which Portal issues no token for', async () => {
      expect(DEFAULT_PORTAL_BEARER_AUDIENCES).not.toContain('ci-import-tools');
      expect((await verifyAs({ aud: ['ci-import-tools', HUB], azp: 'ci-import-tools' })).claims).toBeNull();
    });

    it("is still taken from Companion Scan, whose own server checks it, where the caller takes device apps' tokens", async () => {
      const scan = { aud: ['companion-unity-scan', HUB], azp: 'companion-unity-scan' };

      expect((await verifyAs(scan, { audiences: [...DEVICE_APP_BEARER_AUDIENCES] })).claims).toMatchObject({ client: 'companion-unity-scan' });
    });

    it('leaves the ML-DSA-65 tokens Portal signs alone', async () => {
      for (const payload of [{ aud: ['ci-hub', HUB], azp: 'ci-hub' }, { aud: ['ci-server', HUB], azp: 'ci-server' }, { aud: 'ci-hub' }]) {
        expect((await verifyAs(payload, { alg: 'ML-DSA-65' })).claims).toMatchObject({ sub: 'user-1' });
      }
    });
  });

  it('excludes device grant clients from the default audiences even when configured', async () => {
    vi.stubEnv('PORTAL_OIDC_AUDIENCE', 'ci-applet,companion-atlas-history');
    const verify = vi.fn().mockResolvedValue({ payload: { sub: 'user-1', aud: 'ci-applet' } });

    await verifyPortalIdToken('tok', {
      publicCiCloudUrl: 'https://hub.ci.computer',
      verify: verify as never,
      createJwks: vi.fn().mockReturnValue({}) as never,
    });

    expect(verify).toHaveBeenCalledWith('tok', {}, expect.objectContaining({ audience: ['ci-applet'] }));
  });

  it('refuses a default audience setting containing only a device grant client', async () => {
    vi.stubEnv('PORTAL_OIDC_AUDIENCE', 'companion-atlas-history');
    const verify = vi.fn();

    expect(
      await verifyPortalIdToken('tok', {
        publicCiCloudUrl: 'https://hub.ci.computer',
        verify: verify as never,
        createJwks: vi.fn().mockReturnValue({}) as never,
      }),
    ).toBeNull();
    expect(verify).not.toHaveBeenCalled();
  });

  // Portal's addressing contract: the client id first in `aud`, the appliance after it, and the stamp.
  it('reads the appliance Portal addressed the token to, and the contract version it was minted under', async () => {
    const verify = vi.fn().mockResolvedValue({
      payload: { sub: 'user-1', aud: ['ci-hub', 'urn:ci:device:dev-1'], ci_appliance_binding: 2, email_verified: true },
    });
    resetPortalJwksCacheForTests();

    const claims = await verifyPortalIdToken('tok', {
      publicCiCloudUrl: 'https://hub.ci.computer',
      verify: verify as never,
      createJwks: vi.fn().mockReturnValue({}) as never,
    });

    expect(claims).toMatchObject({ audiences: ['ci-hub', 'urn:ci:device:dev-1'], applianceBinding: 2 });
  });

  // A device app's access token (Portal's `applianceClaims`): the client first in `aud`, `azp` the client.
  it('reads the client a token was issued to from `azp`, exactly as it was signed', async () => {
    const verifyWith = async (payload: Record<string, unknown>) => {
      resetPortalJwksCacheForTests();
      return verifyPortalIdToken('tok', {
        publicCiCloudUrl: 'https://hub.ci.computer',
        verify: vi.fn().mockResolvedValue({ payload: { sub: 'user-1', ...payload } }) as never,
        createJwks: vi.fn().mockReturnValue({}) as never,
      });
    };

    expect(await verifyWith({ aud: ['companion-unity-scan', 'urn:ci:device:dev-1'], azp: 'companion-unity-scan' })).toMatchObject({
      authorizedParty: 'companion-unity-scan',
    });
    // Not trimmed or folded: a client id decides which app a token may reach.
    expect(await verifyWith({ azp: ' companion-unity-scan ' })).toMatchObject({ authorizedParty: ' companion-unity-scan ' });
    // Portal stamps none on a token it addresses to no appliance, and a non-string is no client.
    expect(await verifyWith({ aud: 'companion-unity-scan' })).toMatchObject({ authorizedParty: null });
    expect(await verifyWith({ azp: '' })).toMatchObject({ authorizedParty: null });
    expect(await verifyWith({ azp: ['companion-unity-scan'] })).toMatchObject({ authorizedParty: null });
    expect(await verifyWith({ azp: 7 })).toMatchObject({ authorizedParty: null });
  });

  it('returns claims when jose verifies the token', async () => {
    const verify = vi.fn().mockResolvedValue({
      payload: { sub: 'user-1', iss: 'https://hub.ci.computer', aud: 'ci-applet', email: 'op@example.com', email_verified: true, name: 'Op' },
    });
    const createJwks = vi.fn().mockReturnValue({});

    const claims = await verifyPortalIdToken('tok', {
      publicCiCloudUrl: 'https://hub.ci.computer',
      verify: verify as never,
      createJwks: createJwks as never,
    });

    expect(claims).toEqual({
      sub: 'user-1',
      email: 'op@example.com',
      name: 'Op',
      emailVerified: true,
      issuer: 'https://hub.ci.computer',
      audiences: ['ci-applet'],
      client: 'ci-applet',
      applianceBinding: null,
      authorizedParty: null,
      alg: null,
    });
    expect(verify).toHaveBeenCalledWith(
      'tok',
      {},
      expect.objectContaining({
        issuer: 'https://hub.ci.computer',
        audience: expect.arrayContaining(['ci-applet', 'ci-hub']),
      }),
    );
  });

  it('returns null when verification fails', async () => {
    const verify = vi.fn().mockRejectedValue(new Error('ERR_JWT_EXPIRED'));
    const claims = await verifyPortalIdToken('tok', {
      publicCiCloudUrl: 'https://hub.ci.computer',
      verify: verify as never,
      createJwks: vi.fn().mockReturnValue({}) as never,
    });
    expect(claims).toBeNull();
  });

  it('preserves a verified expiration for bridge-specific policy', async () => {
    const claims = (await verifyPayload({ aud: 'ci-even', exp: 1_800_000_000, client_id: 'ci-even' })).claims;
    expect(claims?.expiresAt).toBe(1_800_000_000);
    expect(claims?.clientId).toBe('ci-even');
    expect((await verifyPayload({ aud: 'ci-even' })).claims?.expiresAt).toBeUndefined();
  });

  it('returns null when CI_CLOUD_URL is empty', async () => {
    const claims = await verifyPortalIdToken('tok', { publicCiCloudUrl: '' });
    expect(claims).toBeNull();
  });

  it('returns every aud value, for a string aud and for an array aud', async () => {
    expect((await verifyPayload({ aud: 'ci-hub' })).claims?.audiences).toEqual(['ci-hub']);
    expect((await verifyPayload({ aud: ['ci-server', 'urn:ci:device:box-1'] })).claims?.audiences).toEqual(['ci-server', 'urn:ci:device:box-1']);
  });

  it('takes the client from azp when the token names one', async () => {
    const { claims } = await verifyPayload({ aud: ['ci-server', 'ci-hub'], azp: 'ci-server' });

    expect(claims?.client).toBe('ci-server');
  });

  it('takes the client from the single accepted aud value when there is no azp', async () => {
    // The appliance audience is not a client id, so only `ci-hub` is in the accepted list.
    const { claims } = await verifyPayload({ aud: ['ci-hub', 'urn:ci:device:box-1'] });

    expect(claims?.client).toBe('ci-hub');
  });

  it('names no client for two accepted audiences and no azp', async () => {
    const { claims } = await verifyPayload({ aud: ['ci-hub', 'ci-server'] });

    expect(claims?.client).toBeNull();
  });

  it('reports the appliance binding only when the token carries ci_appliance_binding as a number', async () => {
    expect((await verifyPayload({ aud: 'ci-hub', ci_appliance_binding: 1 })).claims?.applianceBinding).toBe(1);
    expect((await verifyPayload({ aud: 'ci-hub' })).claims?.applianceBinding).toBeNull();
    expect((await verifyPayload({ aud: 'ci-hub', ci_appliance_binding: 'two' })).claims?.applianceBinding).toBeNull();
  });

  it('passes the audiences a caller names to jose, instead of the default list', async () => {
    const { verify } = await verifyPayload({ aud: 'ci-hub' }, ['ci-hub']);

    expect(verify).toHaveBeenCalledWith('tok', {}, expect.objectContaining({ audience: ['ci-hub'] }));
  });

  it('accepts, by default, only clients Portal signs ML-DSA-65 for', async () => {
    const { verify } = await verifyPayload({ aud: 'ci-hub' });

    expect([...DEFAULT_PORTAL_BEARER_AUDIENCES]).toEqual(['ci-applet', 'ci-hub', 'ci-browser-extension', 'ci-server', 'ci-even']);
    expect(verify).toHaveBeenCalledWith('tok', {}, expect.objectContaining({ audience: [...DEFAULT_PORTAL_BEARER_AUDIENCES] }));
  });
});

describe('applianceAudiencesOf', () => {
  it('keeps only the urn:ci:device: values', () => {
    const claims = { sub: 's1', email: null, name: null };

    expect(applianceAudiencesOf({ ...claims, audiences: ['ci-server', 'urn:ci:device:box-1', 'urn:ci:other:x', 'urn:ci:device:box-2'] })).toEqual([
      'urn:ci:device:box-1',
      'urn:ci:device:box-2',
    ]);
    expect(applianceAudiencesOf({ ...claims, audiences: ['ci-hub'] })).toEqual([]);
    expect(applianceAudiencesOf(claims)).toEqual([]);
  });
});

describe('isAddressedToAppliance', () => {
  const claims = (audiences: string[] | undefined, applianceBinding: number | null = 2) => ({
    sub: 's',
    email: null,
    name: null,
    audiences,
    applianceBinding,
  });

  it('takes only a token that names this Hub', () => {
    expect(isAddressedToAppliance(claims(['companion-unity-compass', 'urn:ci:device:me']), 'me')).toBe(true);
    expect(isAddressedToAppliance(claims(['companion-unity-compass', 'urn:ci:device:other']), 'me')).toBe(false);
  });

  it('never takes an unaddressed token, even an unstamped one that applianceAudienceRefusal lets through', () => {
    expect(applianceAudienceRefusal(claims(['companion-unity-compass'], null), 'me')).toBeNull();
    expect(isAddressedToAppliance(claims(['companion-unity-compass'], null), 'me')).toBe(false);
    expect(isAddressedToAppliance(claims(undefined, null), 'me')).toBe(false);
  });

  it('never takes the address of a Hub with no device id', () => {
    expect(isAddressedToAppliance(claims(['companion-unity-compass', 'urn:ci:device:']), '')).toBe(false);
    expect(isAddressedToAppliance(claims(['companion-unity-compass', 'urn:ci:device:null']), null)).toBe(false);
  });
});

describe('isIssuedToClient', () => {
  const claims = (authorizedParty: string | null | undefined, audiences: string[] = []) => ({
    sub: 's',
    email: null,
    name: null,
    audiences,
    authorizedParty,
  });

  it('takes a token issued to the client by `azp`', () => {
    expect(isIssuedToClient(claims('companion-unity-scan'), COMPANION_SCAN_DEVICE_CLIENT)).toBe(true);
  });

  it("never takes another client's token, whatever else its `aud` names", () => {
    expect(isIssuedToClient(claims('companion-unity-compass'), COMPANION_SCAN_DEVICE_CLIENT)).toBe(false);
    expect(isIssuedToClient(claims('companion-unity-avatar', ['companion-unity-avatar', 'companion-unity-scan']), COMPANION_SCAN_DEVICE_CLIENT)).toBe(
      false,
    );
  });

  it('never takes a token with no `azp`, or one that only looks like the client', () => {
    expect(isIssuedToClient(claims(null, ['companion-unity-scan']), COMPANION_SCAN_DEVICE_CLIENT)).toBe(false);
    expect(isIssuedToClient(claims(undefined, ['companion-unity-scan']), COMPANION_SCAN_DEVICE_CLIENT)).toBe(false);
    expect(isIssuedToClient(claims(' companion-unity-scan'), COMPANION_SCAN_DEVICE_CLIENT)).toBe(false);
    expect(isIssuedToClient(claims('Companion-Unity-Scan'), COMPANION_SCAN_DEVICE_CLIENT)).toBe(false);
  });

  it('never takes any token for an empty client', () => {
    expect(isIssuedToClient(claims(''), '')).toBe(false);
    expect(isIssuedToClient(claims(null), '')).toBe(false);
  });
});

describe('DEVICE_APP_BEARER_AUDIENCES', () => {
  it("lists Companion Scan's client, so its token verifies at the edge at all", () => {
    expect(COMPANION_SCAN_DEVICE_CLIENT).toBe('companion-unity-scan');
    expect(DEVICE_APP_BEARER_AUDIENCES).toContain(COMPANION_SCAN_DEVICE_CLIENT);
  });

  it('accepts the separately approved Atlas history client at the edge', () => {
    expect(DEVICE_APP_BEARER_AUDIENCES).toContain('companion-atlas-history');
    expect(DEFAULT_PORTAL_BEARER_AUDIENCES).not.toContain('companion-atlas-history');
  });
});

describe('applianceAudienceRefusal', () => {
  const claims = (audiences: string[], applianceBinding: number | null = 2) => ({ sub: 's', email: null, name: null, audiences, applianceBinding });

  it('takes a token Portal addressed to this Hub, whatever else it names', () => {
    expect(applianceAudienceRefusal(claims(['ci-hub', 'urn:ci:device:me']), 'me')).toBeNull();
    expect(applianceAudienceRefusal(claims(['ci-hub', 'urn:ci:device:other', 'urn:ci:device:me']), 'me')).toBeNull();
  });

  it('refuses one addressed to another Hub, stamped or not', () => {
    expect(applianceAudienceRefusal(claims(['ci-hub', 'urn:ci:device:other']), 'me')).toBe('addressed-elsewhere');
    expect(applianceAudienceRefusal(claims(['ci-hub', 'urn:ci:device:other'], null), 'me')).toBe('addressed-elsewhere');
  });

  it('refuses a stamped one addressed to no Hub, and takes an unstamped one from an older Portal', () => {
    expect(applianceAudienceRefusal(claims(['ci-hub'], 2), 'me')).toBe('unaddressed');
    expect(applianceAudienceRefusal(claims(['ci-hub'], 3), 'me')).toBe('unaddressed');
    expect(applianceAudienceRefusal(claims(['ci-hub'], 1), 'me')).toBeNull();
    expect(applianceAudienceRefusal(claims(['ci-hub'], null), 'me')).toBeNull();
    expect(applianceAudienceRefusal({ sub: 's', email: null, name: null }, 'me')).toBeNull();
  });

  it('never takes the address of a Hub with no device id', () => {
    expect(applianceAudienceRefusal(claims(['ci-hub', 'urn:ci:device:']), '')).toBe('addressed-elsewhere');
  });
});
