import { ml_dsa65 } from '@noble/post-quantum/ml-dsa.js';
import { createLocalJWKSet, exportJWK, generateKeyPair, type JSONWebKeySet, type JWK, SignJWT } from 'jose';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { PORTAL_ML_DSA_ALG, type PortalKeySource, portalTokenAlg, verifyPortalMlDsaJwt } from '../portal-ml-dsa';
import { resetPortalJwksCacheForTests, setPortalTokenRequirement, verifyPortalIdToken } from '../portal-token';
import portalVector from './fixtures/portal-ml-dsa-65-token.json';

const ISSUER = 'https://hub.test';
const OPTIONS = { issuer: ISSUER, audience: ['ci-hub'] };

const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
const now = () => Math.floor(Date.now() / 1000);

function keyFromSeed(byte: number) {
  const { publicKey, secretKey } = ml_dsa65.keygen(new Uint8Array(32).fill(byte));
  return { publicKey, sign: (message: Uint8Array) => ml_dsa65.sign(message, secretKey) };
}

const portalKey = keyFromSeed(1);
const otherKey = keyFromSeed(2);

const jwk = (key: { publicKey: Uint8Array }, extra: Partial<JWK> = {}): JWK =>
  ({ kty: 'AKP', alg: PORTAL_ML_DSA_ALG, kid: 'pq-1', pub: Buffer.from(key.publicKey).toString('base64url'), ...extra }) as JWK;

const claims = (extra: Record<string, unknown> = {}) => ({
  iss: ISSUER,
  aud: 'ci-hub',
  sub: 'portal-sub-1',
  iat: now(),
  exp: now() + 3600,
  ...extra,
});

function sign(
  payload: Record<string, unknown>,
  { key = portalKey, header = { alg: PORTAL_ML_DSA_ALG, kid: 'pq-1' } as Record<string, unknown> } = {},
) {
  const input = `${b64(header)}.${b64(payload)}`;
  return `${input}.${Buffer.from(key.sign(Buffer.from(input, 'ascii'))).toString('base64url')}`;
}

/** A key source like jose's remote set: `sets` are what each successive reload fetches. */
function source(sets: JSONWebKeySet[], { fresh = true, coolingDown = false } = {}) {
  let current: JSONWebKeySet | undefined = sets[0];
  let next = 1;
  const reload = vi.fn(async () => {
    current = sets[Math.min(next, sets.length - 1)];
    next += 1;
  });
  return { jwks: () => current, reload, fresh, coolingDown } satisfies PortalKeySource;
}

const keySet = (...keys: JWK[]): JSONWebKeySet => ({ keys });

describe('verifyPortalMlDsaJwt', () => {
  it('returns the claims of a token Portal signed', async () => {
    const { payload } = await verifyPortalMlDsaJwt(sign(claims()), source([keySet(jwk(portalKey))]), OPTIONS);
    expect(payload).toMatchObject({ iss: ISSUER, sub: 'portal-sub-1' });
  });

  it('verifies a token made by Portal’s own signer (fixtures/portal-ml-dsa-65-token.json)', async () => {
    const { payload } = await verifyPortalMlDsaJwt(portalVector.token, source([keySet(jwk(portalKey, { kid: portalVector.kid }))]), {
      issuer: ISSUER,
      audience: ['ci-server'],
    });
    expect(payload).toMatchObject({ sub: 'portal-sub-1', ci_appliance_binding: 2 });
  });

  it('accepts a token addressed to this Hub as a second audience', async () => {
    const token = sign(claims({ aud: ['ci-hub', 'urn:ci:device:hub-1'], azp: 'ci-hub' }));
    const { payload } = await verifyPortalMlDsaJwt(token, source([keySet(jwk(portalKey))]), { issuer: ISSUER, audience: ['ci-hub'] });
    expect(payload.aud).toEqual(['ci-hub', 'urn:ci:device:hub-1']);
  });

  describe('the signature', () => {
    it('refuses a changed payload', async () => {
      const [header, , signature] = sign(claims()).split('.');
      const forged = `${header}.${b64(claims({ sub: 'someone-else' }))}.${signature}`;
      await expect(verifyPortalMlDsaJwt(forged, source([keySet(jwk(portalKey))]), OPTIONS)).rejects.toMatchObject({
        code: 'ERR_JWS_SIGNATURE_VERIFICATION_FAILED',
      });
    });

    it('refuses a token signed by a key Portal does not list, under a listed kid', async () => {
      await expect(verifyPortalMlDsaJwt(sign(claims(), { key: otherKey }), source([keySet(jwk(portalKey))]), OPTIONS)).rejects.toMatchObject({
        code: 'ERR_JWS_SIGNATURE_VERIFICATION_FAILED',
      });
    });

    it('refuses a truncated signature', async () => {
      await expect(verifyPortalMlDsaJwt(sign(claims()).slice(0, -10), source([keySet(jwk(portalKey))]), OPTIONS)).rejects.toMatchObject({
        code: 'ERR_JWS_SIGNATURE_VERIFICATION_FAILED',
      });
    });

    it('refuses a key of the wrong size', async () => {
      const short = { ...jwk(portalKey), pub: Buffer.from(portalKey.publicKey.slice(0, 100)).toString('base64url') } as JWK;
      await expect(verifyPortalMlDsaJwt(sign(claims()), source([keySet(short)]), OPTIONS)).rejects.toMatchObject({
        code: 'ERR_JWS_SIGNATURE_VERIFICATION_FAILED',
      });
    });
  });

  describe('the header', () => {
    it.each(['EdDSA', 'ML-DSA-44', 'ML-DSA-87', 'none'])('refuses alg %s', async (alg) => {
      await expect(
        verifyPortalMlDsaJwt(sign(claims(), { header: { alg, kid: 'pq-1' } }), source([keySet(jwk(portalKey))]), OPTIONS),
      ).rejects.toMatchObject({
        code: 'ERR_JOSE_ALG_NOT_ALLOWED',
      });
    });

    it.each([
      ['crit', { crit: ['exp'], exp: 1 }],
      ['b64', { b64: false }],
      ['a kid that is not a string', { kid: 7 }],
    ])('refuses %s', async (_name, extra) => {
      const token = sign(claims(), { header: { alg: PORTAL_ML_DSA_ALG, kid: 'pq-1', ...extra } });
      await expect(verifyPortalMlDsaJwt(token, source([keySet(jwk(portalKey))]), OPTIONS)).rejects.toMatchObject({ code: 'ERR_JWS_INVALID' });
    });
  });

  describe('choosing the key', () => {
    it.each([
      ['an ML-DSA-44 key', { alg: 'ML-DSA-44' }],
      ['an encryption key', { use: 'enc' }],
      ['a key not for verifying', { key_ops: ['sign'] }],
      ['another kid', { kid: 'pq-2' }],
    ])('does not use %s', async (_name, extra) => {
      await expect(verifyPortalMlDsaJwt(sign(claims()), source([keySet(jwk(portalKey, extra as Partial<JWK>))]), OPTIONS)).rejects.toMatchObject({
        code: 'ERR_JWKS_NO_MATCHING_KEY',
      });
    });

    it('fetches the key set again for an unknown kid, and uses the new key', async () => {
      const keys = source([keySet(), keySet(jwk(portalKey))]);
      await expect(verifyPortalMlDsaJwt(sign(claims()), keys, OPTIONS)).resolves.toBeTruthy();
      expect(keys.reload).toHaveBeenCalledTimes(1);
    });

    it('does not fetch again for an unknown kid while cooling down', async () => {
      const keys = source([keySet(), keySet(jwk(portalKey))], { coolingDown: true });
      await expect(verifyPortalMlDsaJwt(sign(claims()), keys, OPTIONS)).rejects.toMatchObject({ code: 'ERR_JWKS_NO_MATCHING_KEY' });
      expect(keys.reload).not.toHaveBeenCalled();
    });

    it('refuses when two keys match, as jose does', async () => {
      await expect(verifyPortalMlDsaJwt(sign(claims()), source([keySet(jwk(portalKey), jwk(otherKey))]), OPTIONS)).rejects.toMatchObject({
        code: 'ERR_JWKS_MULTIPLE_MATCHING_KEYS',
      });
    });
  });

  describe('the claims, checked as jwtVerify checks them', () => {
    it('refuses an expired token', async () => {
      const token = sign(claims({ iat: now() - 7200, exp: now() - 3600 }));
      await expect(verifyPortalMlDsaJwt(token, source([keySet(jwk(portalKey))]), OPTIONS)).rejects.toMatchObject({ code: 'ERR_JWT_EXPIRED' });
    });

    it.each([
      ['another issuer', { iss: 'https://elsewhere.test' }],
      ['another audience', { aud: 'ci-server' }],
    ])('refuses %s', async (_name, extra) => {
      await expect(verifyPortalMlDsaJwt(sign(claims(extra)), source([keySet(jwk(portalKey))]), OPTIONS)).rejects.toMatchObject({
        code: 'ERR_JWT_CLAIM_VALIDATION_FAILED',
      });
    });
  });
});

describe('portalTokenAlg', () => {
  it.each([
    [`${b64({ alg: 'ML-DSA-65' })}.e30.sig`, 'ML-DSA-65'],
    [`${b64({ alg: 'EdDSA' })}.e30.sig`, 'EdDSA'],
    ['not-a-jwt', null],
    [`${b64({ typ: 'JWT' })}.e30.sig`, null],
    ['+++.e30.sig', null],
  ])('%s → %s', (token, alg) => {
    expect(portalTokenAlg(token)).toBe(alg);
  });
});

describe('verifyPortalIdToken with ML-DSA-65', () => {
  afterEach(() => {
    resetPortalJwksCacheForTests();
    vi.unstubAllEnvs();
  });

  /** jose's local key set, with the remote set's cache surface, standing in for the Portal's JWKS. */
  async function portalJwks() {
    const ed = await generateKeyPair('EdDSA', { extractable: true });
    const keys: JSONWebKeySet = { keys: [{ ...(await exportJWK(ed.publicKey)), kid: 'ed-1', alg: 'EdDSA', use: 'sig' }, jwk(portalKey)] };
    const local = createLocalJWKSet(keys);
    const remote = Object.assign((...args: Parameters<typeof local>) => local(...args), {
      jwks: () => keys,
      reload: async () => {},
      fresh: true,
      coolingDown: false,
    });
    const edToken = await new SignJWT({ email: 'mia@example.com' })
      .setProtectedHeader({ alg: 'EdDSA', kid: 'ed-1' })
      .setIssuer(ISSUER)
      .setAudience('ci-hub')
      .setSubject('portal-sub-1')
      .setIssuedAt()
      .setExpirationTime('1h')
      .sign(ed.privateKey);
    const signEd = (payload: Record<string, unknown>) =>
      new SignJWT(payload)
        .setProtectedHeader({ alg: 'EdDSA', kid: 'ed-1' })
        .setIssuer(ISSUER)
        .setSubject('portal-sub-1')
        .setIssuedAt()
        .setExpirationTime('1h')
        .sign(ed.privateKey);
    return { createJwks: vi.fn().mockReturnValue(remote), edToken, signEd };
  }

  const verifyOptions = (createJwks: unknown) => ({
    publicCiCloudUrl: ISSUER,
    issuer: ISSUER,
    audiences: ['ci-hub'],
    createJwks: createJwks as never,
  });

  it('verifies an ML-DSA-65 token from the Portal JWKS', async () => {
    const { createJwks } = await portalJwks();
    const claimsSeen = await verifyPortalIdToken(sign(claims({ email: 'mia@example.com', email_verified: true })), verifyOptions(createJwks));
    expect(claimsSeen).toMatchObject({ sub: 'portal-sub-1', email: 'mia@example.com', emailVerified: true, client: 'ci-hub' });
  });

  it('still verifies an Ed25519 token when the JWKS also lists an ML-DSA key', async () => {
    const { createJwks, edToken } = await portalJwks();
    await expect(verifyPortalIdToken(edToken, verifyOptions(createJwks))).resolves.toMatchObject({ sub: 'portal-sub-1' });
  });

  it('refuses an ML-DSA-65 token signed by any other key', async () => {
    const { createJwks } = await portalJwks();
    await expect(verifyPortalIdToken(sign(claims(), { key: otherKey }), verifyOptions(createJwks))).resolves.toBeNull();
  });

  it('refuses an Ed25519 signature relabelled as ML-DSA-65', async () => {
    const { createJwks, edToken } = await portalJwks();
    const [, payload, signature] = edToken.split('.');
    await expect(
      verifyPortalIdToken(`${b64({ alg: 'ML-DSA-65', kid: 'pq-1' })}.${payload}.${signature}`, verifyOptions(createJwks)),
    ).resolves.toBeNull();
  });

  describe('once Portal has confirmed it signs ML-DSA-65 for a client (ADR 004, decision 4)', () => {
    const addressed = { aud: ['ci-hub', 'urn:ci:device:hub-1'], azp: 'ci-hub', ci_appliance_binding: 2, email: 'mia@example.com' };
    const refused: unknown[] = [];

    beforeEach(() => {
      refused.length = 0;
      setPortalTokenRequirement(() => ({ mlDsaClients: new Set(['ci-hub']), onRefused: (refusal) => refused.push(refusal) }));
    });

    afterEach(() => {
      setPortalTokenRequirement(null);
    });

    it('refuses an Ed25519 token addressed to an appliance for that client, and says why', async () => {
      const { createJwks, signEd } = await portalJwks();

      await expect(verifyPortalIdToken(await signEd(addressed), verifyOptions(createJwks))).resolves.toBeNull();
      expect(refused).toEqual([{ reason: 'ed25519-after-ml-dsa', client: 'ci-hub', alg: 'EdDSA' }]);
    });

    it('takes the same token signed ML-DSA-65, and says which signature it carried', async () => {
      const { createJwks } = await portalJwks();

      await expect(verifyPortalIdToken(sign(claims(addressed)), verifyOptions(createJwks))).resolves.toMatchObject({
        sub: 'portal-sub-1',
        alg: 'ML-DSA-65',
      });
      expect(refused).toEqual([]);
    });

    it('refuses a token without the addressing stamp, which only a Portal from before addressing made', async () => {
      const { createJwks, edToken } = await portalJwks();

      await expect(verifyPortalIdToken(edToken, verifyOptions(createJwks))).resolves.toBeNull();
      expect(refused).toEqual([{ reason: 'unstamped', client: 'ci-hub', alg: 'EdDSA' }]);
    });

    it('still takes an Ed25519 token from an accepted client Portal has not confirmed', async () => {
      const { createJwks, signEd } = await portalJwks();
      const token = await signEd({ ...addressed, aud: ['ci-server', 'urn:ci:device:hub-1'], azp: 'ci-server' });

      await expect(verifyPortalIdToken(token, { ...verifyOptions(createJwks), audiences: ['ci-hub', 'ci-server'] })).resolves.toMatchObject({
        alg: 'EdDSA',
      });
    });

    it('refuses a real Ed25519 signature under a client name it does not know, or with no address', async () => {
      const { createJwks, signEd } = await portalJwks();

      for (const forged of [
        { ...addressed, azp: 'made-up' },
        { ...addressed, aud: 'ci-hub' },
      ]) {
        await expect(verifyPortalIdToken(await signEd(forged), verifyOptions(createJwks))).resolves.toBeNull();
      }
      expect(refused).toEqual([
        { reason: 'ed25519-unlisted-client', client: 'made-up', alg: 'EdDSA' },
        { reason: 'ed25519-after-ml-dsa', client: 'ci-hub', alg: 'EdDSA' },
      ]);
    });
  });
});
