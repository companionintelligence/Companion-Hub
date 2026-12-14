import { randomUUID, sign } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  buildPoolMessage,
  buildSignedPoolHeaders,
  generatePoolKeyPair,
  normalizePath,
  PeerNonceCache,
  PEER_NONCE_CACHE_MAX,
  PEER_NONCE_PER_SENDER_MAX,
  PEER_NONCE_SWEEP_MS,
  PEER_SIGNATURE_SKEW_MS,
  POOL_NODE_HEADER,
  POOL_NONCE_HEADER,
  POOL_SIGNATURE_HEADER,
  POOL_SIGNATURE_PREFIX,
  POOL_TIMESTAMP_HEADER,
  poolRequestSignsBody,
  privateKeyFromBase64,
  publicKeyFingerprint,
  verifyPoolSignature,
  type PoolKeyPairMaterial,
  type PoolMessageParts,
} from '../hub-pool-peer-auth';

const SELF_UUID = '11111111-1111-4111-8111-111111111111';
const PEER_UUID = '22222222-2222-4222-8222-222222222222';
const CONTROL_PATH = '/api/inference/pool/pair/upgrade';
const FORWARD_PATH = '/api/inference/pool/local/v1/chat/completions';

const keys = generatePoolKeyPair();

function parts(overrides: Partial<PoolMessageParts> = {}): Omit<PoolMessageParts, 'timestampMs' | 'nonce'> {
  return {
    method: 'POST',
    path: CONTROL_PATH,
    senderNodeUuid: PEER_UUID,
    senderNodeFqdn: 'hub-b.example-tailnet.ts.net',
    recipientNodeUuid: SELF_UUID,
    body: { nodeUuid: PEER_UUID, publicKey: keys.publicKey },
    ...overrides,
  };
}

/** Sign (by default as PEER_UUID's key), then hand the pieces back in the shape the verifier takes them. */
function signed(overrides: Partial<PoolMessageParts> = {}, now = Date.now(), signer: PoolKeyPairMaterial = keys) {
  const built = buildSignedPoolHeaders(privateKeyFromBase64(signer.privateKey), parts(overrides), now);
  const source = parts(overrides);
  return {
    method: source.method,
    path: source.path,
    senderNodeUuid: source.senderNodeUuid,
    senderNodeFqdn: source.senderNodeFqdn,
    recipientNodeUuid: source.recipientNodeUuid,
    body: source.body,
    timestamp: built[POOL_TIMESTAMP_HEADER] as string,
    nonce: built[POOL_NONCE_HEADER] as string,
    signature: built[POOL_SIGNATURE_HEADER] as string,
    peerPublicKey: signer.publicKey,
    headers: built,
  };
}

/** {@link signed}, but with a nonce of the caller's choosing, which `buildSignedPoolHeaders` never takes. */
function signedWithNonce(nonce: string, now = Date.now()) {
  const message = buildPoolMessage({ ...parts(), timestampMs: now, nonce });
  const signature = sign(null, Buffer.from(message, 'utf8'), privateKeyFromBase64(keys.privateKey)).toString('base64url');
  return { ...signed({}, now), timestamp: String(now), nonce, signature: `${POOL_SIGNATURE_PREFIX}${signature}` };
}

/** A signature header in the versioned form that no key produced. */
const JUNK_SIGNATURE = `${POOL_SIGNATURE_PREFIX}AAAA`;

describe('hub pool peer signing', () => {
  describe('the canonical message', () => {
    it('is byte-stable across key insertion order, which is what stops two Hubs disagreeing about the same body', () => {
      const a = buildPoolMessage({ ...parts({ body: { z: 1, a: { d: 4, c: 3 } } }), timestampMs: 1, nonce: 'n' });
      const b = buildPoolMessage({ ...parts({ body: { a: { c: 3, d: 4 }, z: 1 } }), timestampMs: 1, nonce: 'n' });

      expect(a).toBe(b);
    });

    it('treats a missing body and an empty one identically, so a GET signs the same on both sides', () => {
      const withUndefined = buildPoolMessage({ ...parts({ method: 'GET', body: undefined }), timestampMs: 1, nonce: 'n' });
      const withEmpty = buildPoolMessage({ ...parts({ method: 'GET', body: {} }), timestampMs: 1, nonce: 'n' });

      // Express hands the guard `{}` for a bodyless GET while the sender passes nothing at all.
      expect(withUndefined).toBe(withEmpty);
    });

    it('binds the body on control routes and deliberately does not on the forwarding path', () => {
      expect(poolRequestSignsBody(CONTROL_PATH)).toBe(true);
      expect(poolRequestSignsBody(FORWARD_PATH)).toBe(false);

      const one = buildPoolMessage({ ...parts({ path: FORWARD_PATH, body: { prompt: 'a' } }), timestampMs: 1, nonce: 'n' });
      const two = buildPoolMessage({ ...parts({ path: FORWARD_PATH, body: { prompt: 'b' } }), timestampMs: 1, nonce: 'n' });
      expect(one).toBe(two);
    });

    it('strips the query and any fragment, so the two sides cannot disagree about re-encoding', () => {
      expect(normalizePath('/api/inference/pool/capabilities?x=1#frag')).toBe('/api/inference/pool/capabilities');
      expect(normalizePath('')).toBe('/');
    });
  });

  describe('verification', () => {
    it('accepts a signature it produced', () => {
      expect(verifyPoolSignature(signed(), new PeerNonceCache())).toEqual({ ok: true });
    });

    it.each([
      ['method', { method: 'GET' }],
      ['path', { path: '/api/inference/pool/pair/confirm' }],
      ['sender uuid', { senderNodeUuid: randomUUID() }],
      ['sender fqdn', { senderNodeFqdn: 'hub-z.example-tailnet.ts.net' }],
      ['recipient uuid', { recipientNodeUuid: randomUUID() }],
      ['body', { body: { nodeUuid: PEER_UUID, publicKey: 'a-different-key' } }],
    ])('rejects a signature presented with a different %s', (_label, override) => {
      const original = signed();

      const result = verifyPoolSignature({ ...original, ...override }, new PeerNonceCache());

      expect(result).toEqual({ ok: false, reason: 'bad_signature' });
    });

    it('rejects a signature made by a different key', () => {
      const other = generatePoolKeyPair();

      expect(verifyPoolSignature({ ...signed(), peerPublicKey: other.publicKey }, new PeerNonceCache())).toEqual({
        ok: false,
        reason: 'bad_signature',
      });
    });

    it('accepts the skew window to its exact edge and rejects one millisecond past it', () => {
      const now = Date.now();

      expect(verifyPoolSignature(signed({}, now - PEER_SIGNATURE_SKEW_MS), new PeerNonceCache(), now)).toEqual({ ok: true });
      expect(verifyPoolSignature(signed({}, now + PEER_SIGNATURE_SKEW_MS), new PeerNonceCache(), now)).toEqual({ ok: true });
      expect(verifyPoolSignature(signed({}, now - PEER_SIGNATURE_SKEW_MS - 1), new PeerNonceCache(), now)).toEqual({
        ok: false,
        reason: 'expired',
      });
    });

    it.each([
      ['no timestamp', { timestamp: null }],
      ['no nonce', { nonce: null }],
      ['no signature', { signature: null }],
    ])('rejects a request with %s before doing any curve work', (_label, override) => {
      expect(verifyPoolSignature({ ...signed(), ...override }, new PeerNonceCache())).toEqual({ ok: false, reason: 'missing_headers' });
    });

    it('refuses a nonce that is not 16 to 64 base64url characters, even under a valid signature, and records nothing', () => {
      const nonces = new PeerNonceCache();
      // What every sender emits: 16 random bytes, base64url.
      const ordinary = signed();
      expect(ordinary.nonce).toHaveLength(22);
      expect(verifyPoolSignature(ordinary, nonces)).toEqual({ ok: true });

      for (const nonce of ['a'.repeat(65), 'a'.repeat(15), `${'a'.repeat(21)}=`, `${'a'.repeat(21)}+`, `${'a'.repeat(21)}.`]) {
        expect(verifyPoolSignature(signedWithNonce(nonce), nonces)).toEqual({ ok: false, reason: 'bad_nonce' });
      }
      expect(nonces.size()).toBe(1);

      // Both ends of the range verify, so the refusals above are the nonce's and not the signature's.
      expect(verifyPoolSignature(signedWithNonce('a'.repeat(16)), nonces)).toEqual({ ok: true });
      expect(verifyPoolSignature(signedWithNonce('b'.repeat(64)), nonces)).toEqual({ ok: true });
      nonces.stopSweeper();
    });

    it('rejects a signature that is not the versioned form, and a non-integer timestamp', () => {
      expect(verifyPoolSignature({ ...signed(), signature: 'deadbeef' }, new PeerNonceCache())).toEqual({
        ok: false,
        reason: 'bad_signature_encoding',
      });
      expect(verifyPoolSignature({ ...signed(), timestamp: 'not-a-number' }, new PeerNonceCache())).toEqual({ ok: false, reason: 'bad_timestamp' });
    });

    it('rejects a replay of a signature it has already accepted', () => {
      const nonces = new PeerNonceCache();
      const request = signed();

      expect(verifyPoolSignature(request, nonces)).toEqual({ ok: true });
      expect(verifyPoolSignature(request, nonces)).toEqual({ ok: false, reason: 'replayed' });
    });

    it('keys the nonce per sender, so one peer cannot spend another peer’s nonce ahead of it', () => {
      const nonces = new PeerNonceCache();
      const request = signed();
      expect(verifyPoolSignature(request, nonces)).toEqual({ ok: true });

      // Same nonce string, different sender. Keyed per sender, so the lookup does not call it a
      // replay: it gets as far as the signature, which covers the sender's own nonce, not this one.
      const other = generatePoolKeyPair();
      const otherUuid = randomUUID();
      const otherHeaders = buildSignedPoolHeaders(privateKeyFromBase64(other.privateKey), parts({ senderNodeUuid: otherUuid }));
      expect(
        verifyPoolSignature(
          {
            ...signed({ senderNodeUuid: otherUuid }),
            timestamp: otherHeaders[POOL_TIMESTAMP_HEADER] as string,
            nonce: request.nonce,
            signature: otherHeaders[POOL_SIGNATURE_HEADER] as string,
            peerPublicKey: other.publicKey,
          },
          nonces,
        ),
      ).toEqual({ ok: false, reason: 'bad_signature' });
      // A request that fails verification records nothing: only the first request's nonce is held.
      expect(nonces.size()).toBe(1);
    });

    it('records nothing for a request whose signature does not verify', () => {
      // Smaller than the run of forgeries, so a forgery that took a slot would turn up below as
      // nonce_cache_full instead of bad_signature.
      const nonces = new PeerNonceCache(3);
      const now = Date.now();

      for (let i = 0; i < 5; i += 1) {
        const forged = { ...signed({}, now), timestamp: String(now + 299_000), nonce: `forged-request-nonce-${i}`, signature: JUNK_SIGNATURE };
        expect(verifyPoolSignature(forged, nonces, now)).toEqual({ ok: false, reason: 'bad_signature' });
      }

      expect(nonces.size()).toBe(0);
      expect(nonces.isSweeping()).toBe(false);
      expect(verifyPoolSignature(signed({ senderNodeUuid: randomUUID() }, now, generatePoolKeyPair()), nonces, now)).toEqual({ ok: true });
      nonces.stopSweeper();
    });

    it('a forged request carrying a real peer’s unseen nonce does not spend it', () => {
      const nonces = new PeerNonceCache();
      const real = signed();

      // The forgery arrives first, under the real sender's UUID and with its nonce, but with a
      // signature that sender never made.
      expect(verifyPoolSignature({ ...real, signature: JUNK_SIGNATURE }, nonces)).toEqual({ ok: false, reason: 'bad_signature' });

      expect(verifyPoolSignature(real, nonces)).toEqual({ ok: true });
      nonces.stopSweeper();
    });

    it('a sender over its share is refused while another sender is not', () => {
      const nonces = new PeerNonceCache(10, PEER_NONCE_SWEEP_MS, 2);

      expect(verifyPoolSignature(signed(), nonces)).toEqual({ ok: true });
      expect(verifyPoolSignature(signed(), nonces)).toEqual({ ok: true });
      expect(verifyPoolSignature(signed(), nonces)).toEqual({ ok: false, reason: 'nonce_cache_full' });

      expect(verifyPoolSignature(signed({ senderNodeUuid: randomUUID() }, Date.now(), generatePoolKeyPair()), nonces)).toEqual({ ok: true });
      expect(nonces.size()).toBe(3);
      // The default share is a quarter of the whole cache.
      expect(PEER_NONCE_PER_SENDER_MAX * 4).toBe(PEER_NONCE_CACHE_MAX);
      nonces.stopSweeper();
    });

    it('still refuses a replay at the last instant the skew check accepts, even after a sweep at that instant', () => {
      const nonces = new PeerNonceCache();
      const timestampMs = Date.now();
      const request = signed({}, timestampMs);
      const edge = timestampMs + PEER_SIGNATURE_SKEW_MS;

      expect(verifyPoolSignature(request, nonces, edge)).toEqual({ ok: true });
      // The entry expires one millisecond after `edge`, so a sweep at `edge` keeps it.
      nonces.prune(edge);
      expect(verifyPoolSignature(request, nonces, edge)).toEqual({ ok: false, reason: 'replayed' });
      nonces.stopSweeper();
    });

    it('emits the headers under their documented names, with the versioned signature prefix', () => {
      const { headers } = signed();

      expect(headers[POOL_NODE_HEADER]).toBe(PEER_UUID);
      expect(headers[POOL_SIGNATURE_HEADER]).toMatch(new RegExp(`^${POOL_SIGNATURE_PREFIX.replace(/\./g, '\\.')}`));
      // The bearer credential must never ride along with a signature.
      expect(headers).not.toHaveProperty('Authorization');
    });
  });

  describe('the nonce cache', () => {
    it('drops expired entries before declaring itself full, so ordinary traffic never hits the ceiling', () => {
      const cache = new PeerNonceCache(2);
      const now = 1_000;

      expect(cache.remember('a', now + 10, now)).toBe('ok');
      expect(cache.remember('b', now + 10, now)).toBe('ok');
      // Both windows have closed by now, so the third insert reclaims rather than refusing.
      expect(cache.remember('c', now + 1_000, now + 100)).toBe('ok');
      expect(cache.size()).toBe(1);
    });

    it('fails CLOSED when it is genuinely full of live entries', () => {
      const cache = new PeerNonceCache(2);
      const now = 1_000;
      cache.remember('a', now + 10_000, now);
      cache.remember('b', now + 10_000, now);

      // Evicting a live nonce is exactly what re-opens the replay this cache exists to stop, so the
      // request is refused instead. The default ceiling is an order of magnitude above real traffic.
      expect(cache.remember('c', now + 10_000, now)).toBe('full');
      expect(PEER_NONCE_CACHE_MAX).toBeGreaterThan(1_000);
    });

    it('reports a full cache as its own reason, not as a bad signature', () => {
      const cache = new PeerNonceCache(0);

      expect(verifyPoolSignature(signed(), cache)).toEqual({ ok: false, reason: 'nonce_cache_full' });
    });

    it('answers has() without recording anything', () => {
      const cache = new PeerNonceCache();

      expect(cache.has('a')).toBe(false);
      expect(cache.size()).toBe(0);
      expect(cache.isSweeping()).toBe(false);
      expect(cache.remember('a', 10_000, 0)).toBe('ok');
      expect(cache.has('a')).toBe(true);
      cache.stopSweeper();
    });

    it('refuses only the scope at its share, and gives the share back when prune drops its entries', () => {
      const cache = new PeerNonceCache(10, PEER_NONCE_SWEEP_MS, 2);
      expect(cache.remember('a', 100, 0, 'peer-b')).toBe('ok');
      expect(cache.remember('b', 100, 0, 'peer-b')).toBe('ok');
      expect(cache.remember('c', 10_000, 0, 'peer-b')).toBe('full');
      expect(cache.remember('d', 10_000, 0, 'peer-c')).toBe('ok');

      cache.prune(200);

      // At now = 50 a prune inside remember() frees nothing, so this passes only because the prune
      // above gave peer-b's share back.
      expect(cache.remember('c', 10_000, 50, 'peer-b')).toBe('ok');
      cache.stopSweeper();
    });
  });

  describe('fingerprints', () => {
    it('renders a stable colon-separated short hash of the key, never the key itself', () => {
      const fingerprint = publicKeyFingerprint(keys.publicKey);

      expect(fingerprint).toMatch(/^([0-9a-f]{2}:){7}[0-9a-f]{2}$/);
      expect(fingerprint).toBe(publicKeyFingerprint(keys.publicKey));
      expect(fingerprint).not.toBe(publicKeyFingerprint(generatePoolKeyPair().publicKey));
    });

    it('answers null for absent or unparseable material rather than throwing a status page over', () => {
      expect(publicKeyFingerprint(null)).toBeNull();
      expect(publicKeyFingerprint(undefined)).toBeNull();
      expect(publicKeyFingerprint('not-a-key')).toBeNull();
    });
  });
});

describe('PeerNonceCache sweeper lifecycle', () => {
  /**
   * The cache owns its own timer, rather than `PoolPeerGuard` arming one at module init.
   *
   * That inversion is what makes the cost proportional to use: a Hub with no pool peers never
   * receives a signed request, so it never stores a nonce, so it never holds an interval. The
   * previous shape swept an empty map every 30s on every appliance in the fleet, forever.
   */
  it('is disarmed until a nonce is stored, and disarms itself once the last one expires', () => {
    const cache = new PeerNonceCache();
    expect(cache.isSweeping()).toBe(false);

    expect(cache.remember('nonce-1', 1_000, 0)).toBe('ok');
    expect(cache.isSweeping()).toBe(true);

    cache.prune(2_000);

    expect(cache.size()).toBe(0);
    expect(cache.isSweeping()).toBe(false);
    cache.stopSweeper();
  });

  it('stays armed while any nonce is still inside its replay window', () => {
    const cache = new PeerNonceCache();
    cache.remember('expiring', 1_000, 0);
    cache.remember('still-live', 9_000, 0);

    cache.prune(2_000);

    expect(cache.size()).toBe(1);
    expect(cache.isSweeping()).toBe(true);
    cache.stopSweeper();
  });

  it('still rejects a replay after a sweep cycle has come and gone', () => {
    const cache = new PeerNonceCache();
    cache.remember('nonce-1', 10_000, 0);

    // Lazy arming must not weaken the guarantee the cache exists for.
    expect(cache.remember('nonce-1', 10_000, 1_000)).toBe('replay');
    cache.stopSweeper();
  });
});
