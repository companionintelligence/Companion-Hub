import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  type KeyObject,
  randomBytes,
  sign as edSign,
  verify as edVerify,
} from 'node:crypto';
import { ml_dsa65 } from '@noble/post-quantum/ml-dsa.js';
import { canonicalBodyHash, joinCanonicalLines } from '@/modules/auth/utils/connect-request-signing';

/**
 * Request signing for peer-to-peer Hub Pool calls.
 *
 * Replaces the directional bearer token with a pinned per-node identity: each Hub holds exactly one
 * secret (its own key set) and, for every peer, only public data. A key set is one Ed25519 key and
 * one ML-DSA-65 key (FIPS 204, RFC 9964), and every request carries both signatures. A receiver
 * refuses it unless both verify, so it is no weaker than Ed25519 alone if ML-DSA is ever broken,
 * and it holds against a quantum computer, which breaks Ed25519. See ADR 005. The framing and
 * the body canonicalization are the ones `connect-request-signing.ts` already uses for the
 * Hub -> CI-Server connect calls — deliberately imported rather than re-derived, because that
 * module's `canonicalizeBody` tracks ancestors only (add before recursing, delete after) so a DAG
 * still serializes fully, and a second hand-rolled key-sort would reintroduce the bug it documents.
 *
 * What is genuinely new here, and nothing else:
 *   - Signatures instead of an HMAC, so the verifier stores no secret at all.
 *   - A sender line, a sender-FQDN line and a RECIPIENT line, so a captured signature is neither
 *     transferable to another peer nor usable to assert a different name.
 *   - A replay cache, because there is no shared secret to rotate if one leaks.
 */

// ── Wire headers ─────────────────────────────────────────────────────────────

/** The sender's stable pool node UUID. Its presence is what selects the signed branch in the guard. */
export const POOL_NODE_HEADER = 'X-Hub-Pool-Node';
/** The sender's own `nodeFqdn`. Pre-dates signing; now also covered by the signature (see {@link buildPoolMessage}). */
export const POOL_PEER_HEADER = 'X-Hub-Pool-Peer';
export const POOL_TIMESTAMP_HEADER = 'X-Hub-Pool-Timestamp';
export const POOL_NONCE_HEADER = 'X-Hub-Pool-Nonce';
export const POOL_SIGNATURE_HEADER = 'X-Hub-Pool-Signature';
/**
 * The recipient UUID the sender has pinned, in the clear, beside the signature that already covers it.
 *
 * It exists so the receiver can say "that is not me" out loud. A signed request carries the
 * recipient only inside the signature, and a node whose database was recreated has neither the
 * sender's key nor its own old UUID. It can only answer 401, and a 401 looks the same as clock skew
 * or a revoked pairing. That happened on beta-max on 2026-09-16: a compose project-name fix created a
 * fresh `ci_hub_pgdata`, so beta-max got a new UUID and key. Every peer kept probing the old identity
 * and logged `capabilities probe ... failed: 401` for 28 hours, with nothing that said "re-pair".
 *
 * Authenticates nothing and changes no trust decision. The receiver compares it with its own UUID and
 * stops there. See {@link POOL_REFUSAL_HEADER}.
 */
export const POOL_RECIPIENT_HEADER = 'X-Hub-Pool-Recipient';
/**
 * Response header on a 401 that says why, for the one refusal that is safe to name.
 *
 * `PoolPeerGuard` answers every other refusal with the same body, because naming the failed check is
 * an oracle. Only {@link POOL_REFUSAL_IDENTITY_MISMATCH} is named. It says one thing: "the UUID you
 * addressed is not mine". Only a caller that already knows a UUID this node once held can learn
 * anything from it, and that caller is a former peer. The node's current UUID is never disclosed.
 *
 * A header rather than a body field, because `MainExceptionFilter` rebuilds every error body and would
 * drop an extra field.
 */
export const POOL_REFUSAL_HEADER = 'X-Hub-Pool-Refusal';
/** {@link POOL_REFUSAL_HEADER} value: the sender addressed a pool identity this node does not hold. */
export const POOL_REFUSAL_IDENTITY_MISMATCH = 'identity-mismatch';

/** The algorithms of a key set, in the order its signatures appear. Stored on both identity tables. */
export const POOL_KEY_ALGORITHM = 'ed25519+ml-dsa-65';
/**
 * `v2.ed25519+ml-dsa-65.<Ed25519 signature>.<ML-DSA-65 signature>`, both base64url. Versioned so a
 * future algorithm change is a parse, not a guess. `v1.ed25519.<signature>` was Ed25519 alone; this
 * build neither sends nor accepts it.
 */
export const POOL_SIGNATURE_PREFIX = `v2.${POOL_KEY_ALGORITHM}.`;
/** First line of every signed message: domain separation against any other signature these keys ever make. */
export const POOL_MESSAGE_PREAMBLE = 'ci-hub-pool-v2';

/** FIPS 204 sizes for ML-DSA-65, in bytes. */
export const ML_DSA_65_PUBLIC_KEY_BYTES = 1952;
export const ML_DSA_65_SIGNATURE_BYTES = 3309;
const ML_DSA_65_SEED_BYTES = 32;
const ED25519_SIGNATURE_BYTES = 64;
/** Length of an ML-DSA-65 public key in standard base64, the form it is stored and sent in. */
export const ML_DSA_65_PUBLIC_KEY_BASE64_LENGTH = Math.ceil(ML_DSA_65_PUBLIC_KEY_BYTES / 3) * 4;

/**
 * Protocol version advertised by `GET /inference/pool/identify` and over mDNS.
 *
 * - 1 (or absent): bearer tokens only.
 * - 2: pins an Ed25519 identity and signs with it (`v1.ed25519.` signatures).
 * - 3: pins an Ed25519 + ML-DSA-65 key set and signs with both (`v2.` signatures). This build.
 *
 * A protocol-2 Hub can no longer pool with this one: its signatures are refused, and its identity
 * claims carry no ML-DSA key to pin. Pairings made with one have to be made again once both run
 * this release (ADR 005, decision 4).
 */
export const POOL_PROTOCOL_VERSION = 3;

/**
 * Lowest protocol version that can be paired with *by address*.
 *
 * Pairing by address needs the far side to answer a PIN-authenticated `pair/request` with its own
 * MagicDNS name — the name `/identify` deliberately no longer discloses. A protocol-1 node ignores
 * the PIN, answers `{ received: true }`, and leaves the initiator with nothing to key a row on, so
 * the probe says so up front instead of letting the operator find out by failing to pair.
 */
export const MIN_PAIR_BY_ADDRESS_PROTOCOL = 3;

/**
 * Accepted clock skew. Deliberately generous: peers are separate machines with no shared NTP
 * guarantee, and the module already refuses to compare a peer's clock to ours anywhere else
 * (`PoolProxyService.reportedPeerLoad`). The single-use nonce, not the window, is what makes a
 * captured request unreplayable.
 */
export const PEER_SIGNATURE_SKEW_MS = 300_000;
/** Nonce cache ceiling across every sender. At the skew window above this is ~133 signed requests/second sustained. */
export const PEER_NONCE_CACHE_MAX = 40_000;
/**
 * Live nonces one sender may hold in the cache: a quarter of {@link PEER_NONCE_CACHE_MAX}, so one
 * peer can never fill the cache for the others. That is about 33 signed requests a second sustained
 * from one peer over the skew window. It sits well above a busy pairing's load because a sender over
 * its share is refused with the same 401 as a bad credential, and the sending Hub then stops routing
 * to this one until a health probe succeeds again.
 */
export const PEER_NONCE_PER_SENDER_MAX = 10_000;
/** How often the nonce cache drops expired entries on its own, independently of traffic. */
export const PEER_NONCE_SWEEP_MS = 30_000;
/**
 * The nonce a receiver accepts: 16 to 64 base64url characters. {@link buildSignedPoolHeaders} sends
 * 16 random bytes, which is 22 characters. The cache ceilings above count entries, so they bound its
 * memory only while each nonce is short.
 */
const POOL_NONCE_PATTERN = /^[A-Za-z0-9_-]{16,64}$/;
/** One base64url signature, unpadded. Checked before decoding, because `Buffer.from` skips characters it does not know. */
const BASE64URL_PATTERN = /^[A-Za-z0-9_-]+$/;

/**
 * Stand-in for the body hash on routes whose body is deliberately not signed. A literal that can
 * never be a sha256 hex digest, so a sender cannot downgrade body binding by claiming it — the
 * receiver decides which form applies from the path alone ({@link poolRequestSignsBody}).
 */
const UNSIGNED_BODY_MARKER = '-';

/**
 * Whether a peer-facing path's body is covered by the signature.
 *
 * Control routes (`/pair/*`, `/pair/upgrade`) carry small bodies that decide trust, so they are
 * bound. `/local/*` is the inference forwarding path: the recipient UUID, the nonce and the
 * timestamp already make a captured request non-replayable, and four object traversals plus three
 * serializations of a megabyte embeddings batch *per hop* is not affordable there.
 *
 * A pure function of the path on BOTH sides. Never negotiated, never taken from a header.
 */
export function poolRequestSignsBody(path: string): boolean {
  return !normalizePath(path).includes('/inference/pool/local/');
}

/**
 * The path form both sides sign: pathname only, query dropped.
 *
 * No peer-facing pool route takes a query string, so dropping it costs nothing and removes an
 * entire class of "the proxy re-encoded a parameter" mismatch. Kept as a single function so the
 * sender (which has a URL) and the receiver (which has an Express request) cannot disagree.
 */
export function normalizePath(rawPath: string): string {
  const withoutQuery = rawPath.split('?')[0] ?? '';
  const withoutFragment = withoutQuery.split('#')[0] ?? '';
  return withoutFragment || '/';
}

// ── Key material ─────────────────────────────────────────────────────────────

export interface PoolKeyPairMaterial {
  /** Ed25519 SPKI DER, base64. Public data — this is what a peer pins. */
  publicKey: string;
  /** Ed25519 PKCS8 DER, base64. Only ever stored through `EncryptionService`. */
  privateKey: string;
  /** ML-DSA-65 public key, raw FIPS 204 encoding, base64. Pinned beside {@link publicKey}. */
  mlDsaPublicKey: string;
  /** The 32-byte ML-DSA-65 seed, base64. The whole private key is derived from it. Stored like {@link privateKey}. */
  mlDsaSeed: string;
}

/** A key set's public half, as a peer pins it and as the fingerprint covers it. */
export interface PoolPublicKeySet {
  /** Ed25519 SPKI DER, base64. */
  publicKey: string;
  /** ML-DSA-65 public key, base64. */
  mlDsaPublicKey: string;
}

/** What signing needs, already parsed: both private keys. */
export interface PoolSigningKeys {
  ed25519: KeyObject;
  /** The expanded ML-DSA-65 secret key, derived once from the seed rather than on every request. */
  mlDsa: Uint8Array;
}

export function generatePoolKeyPair(): PoolKeyPairMaterial {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  return {
    publicKey: publicKey.export({ type: 'spki', format: 'der' }).toString('base64'),
    privateKey: privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64'),
    ...generateMlDsaKeyPair(),
  };
}

/** The ML-DSA-65 half alone, for an identity minted by a build that had only the Ed25519 half. */
export function generateMlDsaKeyPair(): Pick<PoolKeyPairMaterial, 'mlDsaPublicKey' | 'mlDsaSeed'> {
  const seed = randomBytes(ML_DSA_65_SEED_BYTES);
  const { publicKey } = ml_dsa65.keygen(seed);
  return { mlDsaPublicKey: Buffer.from(publicKey).toString('base64'), mlDsaSeed: seed.toString('base64') };
}

/** Expand a stored seed into the ML-DSA-65 secret key. Throws on a seed of the wrong length. */
export function mlDsaSecretKeyFromSeed(seedBase64: string): Uint8Array {
  const seed = Buffer.from(seedBase64, 'base64');
  if (seed.length !== ML_DSA_65_SEED_BYTES) {
    throw new Error(`an ML-DSA-65 seed is ${ML_DSA_65_SEED_BYTES} bytes, not ${seed.length}`);
  }
  return ml_dsa65.keygen(seed).secretKey;
}

export function publicKeyFromBase64(spkiBase64: string): KeyObject {
  return createPublicKey({ key: Buffer.from(spkiBase64, 'base64'), format: 'der', type: 'spki' });
}

export function privateKeyFromBase64(pkcs8Base64: string): KeyObject {
  return createPrivateKey({ key: Buffer.from(pkcs8Base64, 'base64'), format: 'der', type: 'pkcs8' });
}

/**
 * The ML-DSA-65 public key's bytes, or `null` for anything that is not exactly one: wrong length,
 * or not canonical base64 (decoding and re-encoding must give the same text, so two spellings of
 * one key cannot be pinned as different keys).
 */
export function mlDsaPublicKeyBytes(base64: string | null | undefined): Uint8Array | null {
  if (!base64 || base64.length !== ML_DSA_65_PUBLIC_KEY_BASE64_LENGTH) {
    return null;
  }
  const bytes = Buffer.from(base64, 'base64');
  if (bytes.length !== ML_DSA_65_PUBLIC_KEY_BYTES || bytes.toString('base64') !== base64) {
    return null;
  }
  return bytes;
}

/**
 * Short, human-comparable hash of a key set — the first 8 bytes of a SHA-256 over both public keys,
 * colon separated. The operator compares this across two screens when confirming a pairing; the
 * full keys are only ever needed in-process, so it is the fingerprint and not a key that reaches a
 * surface.
 *
 * Hashed: each algorithm name and key, length-prefixed, Ed25519 first. So the fingerprint changes
 * when either key does, and no key can be shifted into the other's bytes.
 *
 * Returns `null` unless both keys parse, so a corrupt row, or one that pins an Ed25519 key alone,
 * renders as "unknown" rather than taking a status page down.
 */
export function keySetFingerprint(keys: Partial<PoolPublicKeySet> | null | undefined): string | null {
  if (!keys?.publicKey) {
    return null;
  }
  const mlDsa = mlDsaPublicKeyBytes(keys.mlDsaPublicKey);
  if (!mlDsa) {
    return null;
  }
  let ed25519: Buffer;
  try {
    ed25519 = publicKeyFromBase64(keys.publicKey).export({ type: 'spki', format: 'der' });
  } catch {
    return null;
  }
  const hash = createHash('sha256');
  for (const part of [Buffer.from('ed25519'), ed25519, Buffer.from('ml-dsa-65'), Buffer.from(mlDsa)]) {
    const length = Buffer.alloc(4);
    length.writeUInt32BE(part.length);
    hash.update(length).update(part);
  }
  const digest = hash.digest('hex').slice(0, 16);
  return (digest.match(/.{2}/g) ?? []).join(':');
}

/**
 * Whether a peer row pins an Ed25519 key without an ML-DSA-65 key beside it: a pairing made with a
 * build before key sets. Nothing it signs is accepted, and neither is its bearer token, because the
 * pairing as a whole has to be made again (ADR 005, decision 4).
 */
export function pinsEd25519Alone(peer: { peerPublicKey: string | null; peerMlDsaPublicKey: string | null }): boolean {
  return Boolean(peer.peerPublicKey) && !peer.peerMlDsaPublicKey;
}

/** Whether `keys` is a whole key set this build can pin: an Ed25519 key that parses and an ML-DSA-65 key of the right size. */
export function isUsableKeySet(keys: Partial<PoolPublicKeySet> | null | undefined): keys is PoolPublicKeySet {
  return keySetFingerprint(keys) !== null;
}

// ── Message, signing, verification ───────────────────────────────────────────

export interface PoolMessageParts {
  method: string;
  /** Path exactly as sent, including the `/api` prefix. Normalized by {@link normalizePath}. */
  path: string;
  senderNodeUuid: string;
  /**
   * The `nodeFqdn` the sender claims for itself. In the signature because "identity beats address":
   * a signed peer that shows up under a new name has MOVED, and acting on that is a write to a
   * UNIQUE column — so the claim has to be authenticated before anything acts on it.
   */
  senderNodeFqdn: string;
  /** The recipient's UUID *as the sender has it pinned*, which is what makes a signature non-transferable. */
  recipientNodeUuid: string;
  timestampMs: number;
  nonce: string;
  body: unknown;
}

export function buildPoolMessage(parts: PoolMessageParts): string {
  const path = normalizePath(parts.path);
  return joinCanonicalLines([
    POOL_MESSAGE_PREAMBLE,
    parts.method.toUpperCase(),
    path,
    parts.senderNodeUuid,
    parts.senderNodeFqdn,
    parts.recipientNodeUuid,
    String(parts.timestampMs),
    parts.nonce,
    poolRequestSignsBody(path) ? canonicalBodyHash(parts.body) : UNSIGNED_BODY_MARKER,
  ]);
}

export type SignedPoolHeaders = Record<string, string>;

/**
 * Produce the headers a signed peer request carries: the five that the signature covers, plus
 * {@link POOL_RECIPIENT_HEADER}. Never emits an `Authorization` header, which is the bearer path.
 *
 * A receiver built before the recipient header ignores it, and a receiver built after it skips the
 * check when the header is missing. So a mixed-version fleet verifies exactly as it did before.
 */
export function buildSignedPoolHeaders(
  keys: PoolSigningKeys,
  parts: Omit<PoolMessageParts, 'timestampMs' | 'nonce'>,
  now: number = Date.now(),
): SignedPoolHeaders {
  const nonce = randomBytes(16).toString('base64url');
  const message = Buffer.from(buildPoolMessage({ ...parts, timestampMs: now, nonce }), 'utf8');
  const ed25519 = edSign(null, message, keys.ed25519).toString('base64url');
  const mlDsa = Buffer.from(ml_dsa65.sign(message, keys.mlDsa)).toString('base64url');
  const signature = `${ed25519}.${mlDsa}`;
  return {
    [POOL_NODE_HEADER]: parts.senderNodeUuid,
    [POOL_PEER_HEADER]: parts.senderNodeFqdn,
    [POOL_TIMESTAMP_HEADER]: String(now),
    [POOL_NONCE_HEADER]: nonce,
    [POOL_SIGNATURE_HEADER]: `${POOL_SIGNATURE_PREFIX}${signature}`,
    [POOL_RECIPIENT_HEADER]: parts.recipientNodeUuid,
  };
}

export type PoolVerifyFailure =
  'missing_headers' | 'bad_nonce' | 'bad_signature_encoding' | 'bad_timestamp' | 'expired' | 'replayed' | 'nonce_cache_full' | 'bad_signature';

export type PoolVerifyResult = { ok: true } | { ok: false; reason: PoolVerifyFailure };

export interface PoolVerifyInput {
  method: string;
  path: string;
  senderNodeUuid: string;
  senderNodeFqdn: string;
  /** THIS node's UUID. A signature naming a different recipient must not verify here. */
  recipientNodeUuid: string;
  timestamp: string | null | undefined;
  nonce: string | null | undefined;
  signature: string | null | undefined;
  body: unknown;
  /** The sender's pinned key set. Both halves are required: a row that pins Ed25519 alone verifies nothing. */
  peerKeys: PoolPublicKeySet;
}

/**
 * Verify a signed peer request, cheapest reject first: malformed, stale and already-seen requests
 * are refused before any signature is checked, then Ed25519 (~50 µs) before ML-DSA-65 (~0.5 ms on
 * Node 22), and nothing is recorded until both verify. Every failure is reported as a reason for the log; the caller answers all of them with
 * the same 401, because telling a caller *which* check it failed is an oracle.
 */
export function verifyPoolSignature(input: PoolVerifyInput, nonces: PeerNonceCache, now: number = Date.now()): PoolVerifyResult {
  const { timestamp, nonce, signature } = input;
  if (!timestamp || !nonce || !signature) {
    return { ok: false, reason: 'missing_headers' };
  }
  if (!POOL_NONCE_PATTERN.test(nonce)) {
    return { ok: false, reason: 'bad_nonce' };
  }
  if (!signature.startsWith(POOL_SIGNATURE_PREFIX)) {
    return { ok: false, reason: 'bad_signature_encoding' };
  }

  const timestampMs = Number(timestamp);
  if (!Number.isFinite(timestampMs) || !Number.isInteger(timestampMs)) {
    return { ok: false, reason: 'bad_timestamp' };
  }
  if (Math.abs(now - timestampMs) > PEER_SIGNATURE_SKEW_MS) {
    return { ok: false, reason: 'expired' };
  }

  // A lookup, not a write: until the signature verifies, the sender UUID is only a claim, so a
  // request that fails must leave the cache as it found it.
  const nonceKey = `${input.senderNodeUuid}:${nonce}`;
  if (nonces.has(nonceKey)) {
    return { ok: false, reason: 'replayed' };
  }

  const halves = signature.slice(POOL_SIGNATURE_PREFIX.length).split('.');
  if (halves.length !== 2 || halves.some((half) => !BASE64URL_PATTERN.test(half))) {
    return { ok: false, reason: 'bad_signature_encoding' };
  }
  const edSignature = Buffer.from(halves[0] ?? '', 'base64url');
  const mlDsaSignature = Buffer.from(halves[1] ?? '', 'base64url');
  if (edSignature.length !== ED25519_SIGNATURE_BYTES || mlDsaSignature.length !== ML_DSA_65_SIGNATURE_BYTES) {
    return { ok: false, reason: 'bad_signature_encoding' };
  }
  const mlDsaKey = mlDsaPublicKeyBytes(input.peerKeys.mlDsaPublicKey);
  let edKey: KeyObject;
  try {
    edKey = publicKeyFromBase64(input.peerKeys.publicKey);
  } catch {
    return { ok: false, reason: 'bad_signature_encoding' };
  }
  if (!mlDsaKey) {
    return { ok: false, reason: 'bad_signature_encoding' };
  }

  const message = buildPoolMessage({
    method: input.method,
    path: input.path,
    senderNodeUuid: input.senderNodeUuid,
    senderNodeFqdn: input.senderNodeFqdn,
    recipientNodeUuid: input.recipientNodeUuid,
    timestampMs,
    nonce,
    body: input.body,
  });

  const messageBytes = Buffer.from(message, 'utf8');
  let verified = false;
  try {
    // Both, and Ed25519 first because it is the cheaper of the two: a request that fails it never
    // costs the ML-DSA check.
    verified = edVerify(null, messageBytes, edKey, edSignature) && ml_dsa65.verify(mlDsaSignature, messageBytes, mlDsaKey);
  } catch {
    // A key of the wrong curve, or a malformed signature that got past the size checks.
    return { ok: false, reason: 'bad_signature' };
  }
  if (!verified) {
    return { ok: false, reason: 'bad_signature' };
  }

  // Recorded only now, under the sender the signature verified for. The function is synchronous,
  // so nothing runs between the lookup above and this write, and two copies of one request cannot
  // both pass. The +1 keeps the entry one millisecond past the last instant the skew check still
  // accepts this timestamp.
  const remembered = nonces.remember(nonceKey, timestampMs + PEER_SIGNATURE_SKEW_MS + 1, now, input.senderNodeUuid);
  if (remembered !== 'ok') {
    return { ok: false, reason: remembered === 'replay' ? 'replayed' : 'nonce_cache_full' };
  }
  return { ok: true };
}

/**
 * Bounded, single-use nonce memory.
 *
 * Two ceilings, and both fail CLOSED: rather than evict a nonce that is still inside its window it
 * refuses the new one, because evicting one is exactly what re-opens the replay it exists to stop.
 * {@link PEER_NONCE_CACHE_MAX} bounds the whole cache. {@link PEER_NONCE_PER_SENDER_MAX} bounds
 * each scope within it (the pool signer passes the sender UUID the signature verified for), so a
 * sender at its share is refused while every other sender is not. An entry stored without a scope
 * counts against the whole-cache ceiling only. Expired entries are dropped first, so "full" means
 * real sustained load — at {@link PEER_NONCE_CACHE_MAX} over the {@link PEER_SIGNATURE_SKEW_MS}
 * window, an order of magnitude more signed traffic than a pool of Hubs produces.
 *
 * Swept on its own short interval as well as on insert, so a burst followed by silence releases the
 * memory instead of holding it until the next request.
 */
export class PeerNonceCache {
  private readonly seen = new Map<string, { expiresAt: number; scope: string | undefined }>();
  /** Live entries per scope. A scope is deleted when its count reaches zero, so the map stays as small as `seen`. */
  private readonly perScope = new Map<string, number>();
  private sweeper: NodeJS.Timeout | null = null;

  constructor(
    private readonly max: number = PEER_NONCE_CACHE_MAX,
    private readonly sweepIntervalMs: number = PEER_NONCE_SWEEP_MS,
    private readonly perScopeMax: number = PEER_NONCE_PER_SENDER_MAX,
  ) {}

  /** Whether `key` is held. A lookup only: it records nothing and prunes nothing. */
  has(key: string): boolean {
    return this.seen.has(key);
  }

  remember(key: string, expiresAt: number, now: number = Date.now(), scope?: string): 'ok' | 'replay' | 'full' {
    if (this.seen.has(key)) {
      return 'replay';
    }
    if (this.seen.size >= this.max || this.scopeIsFull(scope)) {
      this.prune(now);
      if (this.seen.size >= this.max || this.scopeIsFull(scope)) {
        return 'full';
      }
    }
    this.seen.set(key, { expiresAt, scope });
    if (scope !== undefined) {
      this.perScope.set(scope, (this.perScope.get(scope) ?? 0) + 1);
    }
    // Armed by the first nonce, not by module init. The overwhelming majority of Hubs have no pool
    // peer and therefore never reach this line, and a timer that only ever sweeps an empty map is a
    // cost every one of them would otherwise pay forever for a feature they do not use.
    this.startSweeper();
    return 'ok';
  }

  /**
   * Drop entries whose replay window has closed, and release their scope's share. Cheap, and the
   * only thing the sweeper does.
   *
   * Disarms itself once the map is empty: with no entries there is nothing to expire, and the next
   * {@link remember} re-arms it. That is what keeps a Hub whose peers went quiet from holding a
   * timer open for the rest of the process's life.
   */
  prune(now: number = Date.now()): void {
    for (const [key, entry] of this.seen) {
      if (entry.expiresAt <= now) {
        this.seen.delete(key);
        this.releaseScope(entry.scope);
      }
    }
    if (this.seen.size === 0) {
      this.stopSweeper();
    }
  }

  size(): number {
    return this.seen.size;
  }

  /** Whether the periodic sweep is currently armed. For tests that pin what a peerless Hub costs. */
  isSweeping(): boolean {
    return this.sweeper !== null;
  }

  /**
   * Start the periodic sweep. `unref()`d so it can never be the reason a process refuses to exit —
   * this cache is an optimisation over pruning on insert, not a service anything waits for.
   */
  startSweeper(intervalMs: number = this.sweepIntervalMs): void {
    if (this.sweeper) {
      return;
    }
    this.sweeper = setInterval(() => this.prune(), intervalMs);
    this.sweeper.unref?.();
  }

  stopSweeper(): void {
    if (this.sweeper) {
      clearInterval(this.sweeper);
      this.sweeper = null;
    }
  }

  private scopeIsFull(scope: string | undefined): boolean {
    return scope !== undefined && (this.perScope.get(scope) ?? 0) >= this.perScopeMax;
  }

  private releaseScope(scope: string | undefined): void {
    if (scope === undefined) {
      return;
    }
    const left = (this.perScope.get(scope) ?? 0) - 1;
    if (left > 0) {
      this.perScope.set(scope, left);
    } else {
      this.perScope.delete(scope);
    }
  }
}
