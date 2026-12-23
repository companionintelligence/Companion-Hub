/**
 * Verifying a Portal token signed with ML-DSA-65 (RFC 9964), the post-quantum signature Portal adds
 * beside Ed25519 (docs/adr/004-post-quantum-login-tokens.md).
 *
 * jose 6 verifies ML-DSA through WebCrypto, which Node has only from 24.7. This was written while the Hub ran Node 22.
 * So the signature is checked with `@noble/post-quantum`, which behaves the same on every Node.
 * jose still does the rest: its remote key set fetches and caches the JWKS, and `UnsecuredJWT.decode`
 * runs the claim checks `jwtVerify` runs (`exp`, `nbf`, `iss`, `aud`) on the payload this function has
 * already authenticated. Companion Memory's `domains/auth/utils/portalMlDsa.ts` is the same check.
 */

import { ml_dsa65 } from '@noble/post-quantum/ml-dsa.js';
import { errors, type JSONWebKeySet, type JWTPayload, type JWTVerifyOptions, UnsecuredJWT } from 'jose';

/** The JWS `alg` (RFC 9964) of Portal's post-quantum tokens. */
export const PORTAL_ML_DSA_ALG = 'ML-DSA-65';

/** FIPS 204 sizes for ML-DSA-65, checked before noble is called. */
const PUBLIC_KEY_BYTES = 1952;
const SIGNATURE_BYTES = 3309;

/** The part of jose's remote key set this reads: the cached key set, and a way to refresh it. */
export interface PortalKeySource {
  jwks(): JSONWebKeySet | undefined;
  reload(): Promise<void>;
  readonly fresh: boolean;
  readonly coolingDown: boolean;
}

interface MlDsaJwk {
  kty: 'AKP';
  alg: typeof PORTAL_ML_DSA_ALG;
  kid?: string;
  pub: string;
  use?: string;
  key_ops?: string[];
}

const UNSECURED_HEADER = Buffer.from(JSON.stringify({ alg: 'none' })).toString('base64url');

/** Strict base64url, as RFC 7515 requires: no padding, no other alphabet. */
const BASE64URL = /^[A-Za-z0-9_-]*$/;

function decodeSegment(segment: string, what: string): Buffer {
  if (!BASE64URL.test(segment)) {
    throw new errors.JWSInvalid(`${what} is not base64url`);
  }
  return Buffer.from(segment, 'base64url');
}

/** The protected header's `alg`, or null when the token has no readable header. Reads nothing else. */
export function portalTokenAlg(token: string): string | null {
  const [segment] = token.split('.');
  if (!segment || !BASE64URL.test(segment)) {
    return null;
  }
  try {
    const header = JSON.parse(Buffer.from(segment, 'base64url').toString('utf8')) as { alg?: unknown };
    return typeof header?.alg === 'string' ? header.alg : null;
  } catch {
    return null;
  }
}

/** The keys that may check a token with this `kid`: ML-DSA-65 verification keys, as jose selects them. */
function candidates(keySet: JSONWebKeySet | undefined, kid: string | undefined): MlDsaJwk[] {
  return (keySet?.keys ?? []).filter((key): key is MlDsaJwk & typeof key => {
    const k = key as Partial<MlDsaJwk>;
    return (
      k.kty === 'AKP' &&
      k.alg === PORTAL_ML_DSA_ALG &&
      typeof k.pub === 'string' &&
      (kid === undefined || k.kid === kid) &&
      (k.use === undefined || k.use === 'sig') &&
      (k.key_ops === undefined || (Array.isArray(k.key_ops) && k.key_ops.includes('verify')))
    );
  });
}

/**
 * The one key that verifies this token. Like jose's remote key set, it refreshes a stale cache first,
 * and refreshes again for an unknown `kid` unless it is cooling down. More than one match is refused.
 */
async function selectKey(source: PortalKeySource, kid: string | undefined): Promise<MlDsaJwk> {
  if (!source.fresh || source.jwks() === undefined) {
    await source.reload();
  }
  let found = candidates(source.jwks(), kid);
  if (found.length === 0 && !source.coolingDown) {
    await source.reload();
    found = candidates(source.jwks(), kid);
  }
  if (found.length === 0) {
    throw new errors.JWKSNoMatchingKey();
  }
  if (found.length > 1) {
    throw new errors.JWKSMultipleMatchingKeys();
  }
  return found[0] as MlDsaJwk;
}

/**
 * Verify an ML-DSA-65 Portal token and return its claims, as `jwtVerify` returns them. Throws a jose
 * error when the token is malformed, no key matches, the signature fails, or a claim check fails.
 */
export async function verifyPortalMlDsaJwt(
  token: string,
  source: PortalKeySource,
  options: Pick<JWTVerifyOptions, 'issuer' | 'audience'>,
): Promise<{ payload: JWTPayload }> {
  const parts = token.split('.');
  if (parts.length !== 3) {
    throw new errors.JWSInvalid('Compact JWS must have three parts');
  }
  const [headerSegment, payloadSegment, signatureSegment] = parts as [string, string, string];

  let header: unknown;
  try {
    header = JSON.parse(decodeSegment(headerSegment, 'Protected header').toString('utf8'));
  } catch (error) {
    throw error instanceof errors.JOSEError ? error : new errors.JWSInvalid('Protected header is not JSON');
  }
  if (typeof header !== 'object' || header === null || Array.isArray(header)) {
    throw new errors.JWSInvalid('Protected header must be an object');
  }
  const fields = header as Record<string, unknown>;
  if (fields.alg !== PORTAL_ML_DSA_ALG) {
    throw new errors.JOSEAlgNotAllowed('"alg" (Algorithm) Header Parameter value not allowed');
  }
  // Portal never sets either. jose refuses a `crit` it does not understand and verifies `b64: false`
  // differently; refusing both keeps this no more permissive than jose.
  if ('crit' in fields || 'b64' in fields) {
    throw new errors.JWSInvalid('Unsupported JWS header parameter');
  }
  if (fields.kid !== undefined && typeof fields.kid !== 'string') {
    throw new errors.JWSInvalid('"kid" must be a string');
  }

  const key = await selectKey(source, fields.kid as string | undefined);
  const publicKey = decodeSegment(key.pub, 'JWK "pub"');
  const signature = decodeSegment(signatureSegment, 'Signature');
  const signingInput = Buffer.from(`${headerSegment}.${payloadSegment}`, 'ascii');

  let valid = false;
  if (publicKey.length === PUBLIC_KEY_BYTES && signature.length === SIGNATURE_BYTES) {
    try {
      // FIPS 204 pure ML-DSA with an empty context, as RFC 9964 requires.
      valid = ml_dsa65.verify(signature, signingInput, publicKey);
    } catch {
      valid = false;
    }
  }
  if (!valid) {
    throw new errors.JWSSignatureVerificationFailed();
  }

  // The signature is good, so the payload is Portal's. Hand it to jose's claim checks as an unsecured
  // JWT: the same validation `jwtVerify` applies, without a second signature check it cannot do here.
  const { payload } = UnsecuredJWT.decode(`${UNSECURED_HEADER}.${payloadSegment}.`, options);
  return { payload };
}
