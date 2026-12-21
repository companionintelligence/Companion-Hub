import { randomUUID } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { EncryptionService } from '@/core/encryption/encryption.service';
import { LoggerService } from '@/core/logger/logger.service';
import { HubPoolIdentityRepository, type HubPoolIdentityRow } from './hub-pool-identity.repository';
import {
  generateMlDsaKeyPair,
  generatePoolKeyPair,
  keySetFingerprint,
  mlDsaSecretKeyFromSeed,
  POOL_KEY_ALGORITHM,
  type PoolSigningKeys,
  privateKeyFromBase64,
} from './hub-pool-peer-auth';
import type { PoolIdentitySummary } from './hub-pool.types';

/**
 * How long to wait before retrying a failed identity load. Long enough that a persistently broken
 * `JWT_SECRET` costs one query a minute rather than one per request, short enough that an operator
 * who fixes the `.env` and restarts nothing sees the Hub recover on its own.
 */
const IDENTITY_RETRY_MS = 60_000;

/**
 * This node's pool identity, loaded lazily and never fatally.
 *
 * `privateKey` is `null` when the stored key exists but could not be decrypted. That case is
 * deliberately NOT collapsed into "no identity": `node_uuid` and `public_key` are stored in the
 * clear, so a Hub whose `JWT_SECRET` changed can still *verify* its peers' signed requests (which
 * needs only their public keys and this node's own UUID) even though it can no longer *sign*. It
 * cannot fall back to the bearer token either — `present_token_encrypted` is sealed with the same
 * key — so its pairings have to be redone after `rotate()`; see docs/hub-pool.md "Failure modes".
 */
export interface LoadedPoolIdentity {
  nodeUuid: string;
  /** Ed25519 SPKI DER, base64. */
  publicKey: string;
  /** ML-DSA-65 public key, base64. Every identity has one after its first load on a build with key sets. */
  mlDsaPublicKey: string;
  /** `null` when either private key could not be decrypted — verify still works, signing does not. */
  privateKey: PoolSigningKeys | null;
}

/**
 * Owns `hub_pool_identity`: this node's stable UUID and its key set (Ed25519 + ML-DSA-65), plus the "identity
 * beats address" bookkeeping that goes with them.
 *
 * THE LOAD CONTRACT, which is the single most consequential rule in this service: **establishing an
 * identity must never be able to fail a caller that did not ask for one.** `EncryptionService`
 * derives its key from the `JWT_SECRET` environment variable, and a regenerated `.env` over a
 * retained Postgres volume is an ordinary reinstall — not an exotic failure. A throw out of the
 * load would take down whatever touched it first, on every appliance running this build, including
 * single-node Hubs that have never had a peer and never will. So the load is lazy, memoized,
 * retried on a timer, and every failure degrades to `identityError` on `/pool/status` exactly the
 * way a down inference backend already degrades to `capabilitiesError`.
 *
 * The second rule: an undecryptable row is **never** silently re-minted. Re-minting would hand this
 * node a new public key while every peer still has the old one pinned, turning a recoverable
 * "fix your .env" into an unrecoverable fleet-wide unpair.
 *
 * The third rule, and the reason there is deliberately no `onModuleInit` here: **a Hub with no
 * peers does none of this work at all.** An earlier revision warmed the cache at boot with a
 * fire-and-forget `get()`, on the theory that it cost nothing. It does not. `EncryptionService`
 * derives its AES key with `pbkdf2Sync(..., 100_000, ...)` — measured at **42.8 ms** on the
 * reference appliance — and every boot paid it: the first for the encrypt behind the mint, every
 * later one for the decrypt in {@link materialize}. That is a synchronous 43 ms hold on the event
 * loop, during startup, on single-node Hubs that have never had a peer and never will, for a
 * subsystem they do not use.
 *
 * So the load is purely demand-driven. Every caller is already async and already awaits something
 * slower: `peerAuthHeaders` is about to make a network request, `getOwnCapabilities` already fans
 * out to the inference router, `PoolPeerGuard` is authenticating a request that crossed a WAN, and
 * `summary()` is a UI poll. Each pays the 43 ms once, on the first call, off the boot path — and a
 * Hub whose Hub Pool settings page is never opened and whose peers list is empty never mints an
 * identity in the first place.
 */
@Injectable()
export class HubPoolIdentityService {
  private cached: LoadedPoolIdentity | null = null;
  private loading: Promise<LoadedPoolIdentity | null> | null = null;
  private retryAfter = 0;
  private lastError: string | null = null;
  /** Bumped by {@link forget}, so a load that began before it does not cache the identity it forgot. */
  private generation = 0;

  /**
   * FQDNs observed on *verified* signed requests that disagree with the peer row's `node_fqdn`.
   *
   * Lives here rather than in the guard because "which name is this identity at now" is an identity
   * question, and because the rewrite itself must not happen on the request path: `node_fqdn` is
   * UNIQUE, so a collision there would turn an authenticated hot-path request into a 500. The health
   * tick drains this and does the write, wrapped.
   */
  private readonly observedFqdns = new Map<string, string>();

  constructor(
    private readonly logger: LoggerService,
    private readonly repo: HubPoolIdentityRepository,
    private readonly encryption: EncryptionService,
  ) {}

  /** The loaded identity, or `null` when it could not be established. Never rejects. */
  async get(): Promise<LoadedPoolIdentity | null> {
    if (this.cached) {
      return this.cached;
    }
    if (this.loading) {
      return this.loading;
    }
    if (Date.now() < this.retryAfter) {
      return null;
    }

    const generation = this.generation;
    const loading: Promise<LoadedPoolIdentity | null> = this.load()
      .then((identity) => {
        if (generation === this.generation) {
          this.cached = identity;
        }
        return identity;
      })
      .catch((error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        // A load from before a {@link forget} failing late must not hold off the next Hub's mint for a minute.
        if (generation === this.generation) {
          this.lastError = message;
          this.retryAfter = Date.now() + IDENTITY_RETRY_MS;
        }
        this.logger.warn(`[HubPool] pool identity unavailable; peers will keep using the bearer token: ${message}`);
        return null;
      })
      .finally(() => {
        if (this.loading === loading) {
          this.loading = null;
        }
      });
    this.loading = loading;

    return loading;
  }

  /**
   * Drop the identity this process loaded, for a factory reset that emptied `hub_pool_identity`. The
   * next {@link get} mints a new one. Until then the reset Hub went on signing with the key its old
   * peers had pinned.
   */
  forget(): void {
    this.generation++;
    this.cached = null;
    this.loading = null;
    this.retryAfter = 0;
    this.lastError = null;
    this.observedFqdns.clear();
  }

  /** True when this node can actually produce a signature right now. */
  async canSign(): Promise<boolean> {
    return (await this.get())?.privateKey != null;
  }

  /**
   * What the operator surfaces show. Cheap enough for `/pool/status` to poll: after the first load
   * this is a cache read, and a Hub whose identity is broken pays one query a minute at most
   * ({@link IDENTITY_RETRY_MS}).
   *
   * Note that recovering from an undecryptable key needs a restart either way — `jwtSecret` is read
   * from the configuration loaded at boot — so the retry timer is there to survive a transient
   * database failure, not to pick up a corrected `.env` in place.
   */
  async summary(): Promise<PoolIdentitySummary> {
    const identity = await this.get();
    return {
      nodeUuid: identity?.nodeUuid ?? null,
      publicKeyFingerprint: keySetFingerprint(identity),
      identityError: identity?.privateKey ? null : this.lastError,
    };
  }

  /**
   * This node's pool UUID if it already has one, or null. Unlike {@link summary} it never mints an
   * identity or decrypts a key, so a reader that runs on every Hub (the quarter-hourly status file)
   * keeps the rule above: a Hub that never used Hub Pool never gets an identity.
   */
  async existingNodeUuid(): Promise<string | null> {
    if (this.cached) {
      return this.cached.nodeUuid;
    }
    return (await this.repo.get())?.nodeUuid ?? null;
  }

  /**
   * Replace the key set, both keys, keeping the UUID.
   *
   * Destructive by design, and the caller (`HubPoolPeerService.rotateIdentity`) is responsible for
   * telling every peer *before* this runs — once the key is gone there is no way to sign the
   * message that would have told them.
   */
  async rotate(): Promise<LoadedPoolIdentity> {
    const generation = this.generation;
    const existing = await this.repo.get();
    if (!existing) {
      throw new Error('This node has no pool identity to rotate');
    }
    const material = generatePoolKeyPair();
    await this.repo.replaceKeys(
      {
        publicKey: material.publicKey,
        privateKeyEncrypted: this.encryption.encrypt(material.privateKey, existing.nodeUuid),
        mlDsaPublicKey: material.mlDsaPublicKey,
        mlDsaSeedEncrypted: this.encryption.encrypt(material.mlDsaSeed, existing.nodeUuid),
        algorithm: POOL_KEY_ALGORITHM,
      },
      existing.nodeUuid,
    );
    const rotated: LoadedPoolIdentity = {
      nodeUuid: existing.nodeUuid,
      publicKey: material.publicKey,
      mlDsaPublicKey: material.mlDsaPublicKey,
      privateKey: { ed25519: privateKeyFromBase64(material.privateKey), mlDsa: mlDsaSecretKeyFromSeed(material.mlDsaSeed) },
    };
    // A rotation that a factory reset overtook would cache the node UUID the reset forgot.
    if (generation === this.generation) {
      this.cached = rotated;
      this.lastError = null;
      this.retryAfter = 0;
    }
    this.logger.info(`[HubPool] pool identity key rotated; node UUID ${existing.nodeUuid} is unchanged`);
    return rotated;
  }

  /** Record a verified sender FQDN that disagrees with the stored row. Drained by the health tick. */
  noteObservedPeerFqdn(peerId: string, nodeFqdn: string): void {
    this.observedFqdns.set(peerId, nodeFqdn);
  }

  /** Take and forget the pending FQDN sighting for a peer, if any. */
  takeObservedPeerFqdn(peerId: string): string | undefined {
    const observed = this.observedFqdns.get(peerId);
    this.observedFqdns.delete(peerId);
    return observed;
  }

  private async load(): Promise<LoadedPoolIdentity> {
    const existing = await this.repo.get();
    if (existing) {
      return this.materialize(await this.withMlDsaKey(existing));
    }

    const nodeUuid = randomUUID();
    const material = generatePoolKeyPair();
    // Salted with the UUID rather than the FQDN (the salt `presentTokenEncrypted` uses), because the
    // whole point of the UUID is that it survives a rename — a salt that did not would make every
    // MagicDNS change an undecryptable private key.
    await this.repo.insertIfAbsent({
      nodeUuid,
      publicKey: material.publicKey,
      privateKeyEncrypted: this.encryption.encrypt(material.privateKey, nodeUuid),
      mlDsaPublicKey: material.mlDsaPublicKey,
      mlDsaSeedEncrypted: this.encryption.encrypt(material.mlDsaSeed, nodeUuid),
      algorithm: POOL_KEY_ALGORITHM,
    });

    // Re-read rather than trusting the insert: under the ON CONFLICT race the row that survived may
    // be the other boot's, and this node must use whichever key actually landed.
    const stored = await this.repo.get();
    if (!stored) {
      throw new Error('pool identity row disappeared immediately after insert');
    }
    if (stored.nodeUuid === nodeUuid) {
      this.logger.info(`[HubPool] minted this node's pool identity (${nodeUuid})`);
    }
    return this.materialize(stored);
  }

  /**
   * An identity minted before key sets has its Ed25519 key only. It gets its ML-DSA-65 key here, on
   * its first load with this build, and keeps its UUID and Ed25519 key. Every pairing made with the
   * old identity has to be made again anyway (ADR 005, decision 4), because those peers pinned the
   * Ed25519 key alone.
   *
   * Only when the Ed25519 key still decrypts: a node whose `JWT_SECRET` changed cannot sign either
   * way, and the "never re-mint" rule below applies to half a key set as much as to a whole one.
   */
  private async withMlDsaKey(row: HubPoolIdentityRow): Promise<HubPoolIdentityRow> {
    if (row.mlDsaPublicKey && row.mlDsaSeedEncrypted) {
      return row;
    }
    try {
      this.encryption.decrypt(row.privateKeyEncrypted, row.nodeUuid);
    } catch {
      return row;
    }
    const material = generateMlDsaKeyPair();
    await this.repo.addMlDsaKeyIfAbsent(
      {
        mlDsaPublicKey: material.mlDsaPublicKey,
        mlDsaSeedEncrypted: this.encryption.encrypt(material.mlDsaSeed, row.nodeUuid),
        algorithm: POOL_KEY_ALGORITHM,
      },
      row.nodeUuid,
    );
    const stored = await this.repo.get();
    if (!stored) {
      throw new Error('pool identity row disappeared while adding its ML-DSA-65 key');
    }
    if (stored.mlDsaPublicKey === material.mlDsaPublicKey) {
      this.logger.info(
        `[HubPool] added an ML-DSA-65 key to this node's pool identity (${row.nodeUuid}). Pairings made before this release have to be made again.`,
      );
    }
    return stored;
  }

  private materialize(row: HubPoolIdentityRow): LoadedPoolIdentity {
    const { nodeUuid, publicKey } = row;
    // Empty only when the Ed25519 key would not decrypt either (see withMlDsaKey), in which case the
    // decrypt below fails first and this node verifies but does not sign, as before.
    const mlDsaPublicKey = row.mlDsaPublicKey ?? '';
    try {
      const ed25519 = privateKeyFromBase64(this.encryption.decrypt(row.privateKeyEncrypted, nodeUuid));
      if (!row.mlDsaSeedEncrypted) {
        throw new Error('the identity has no ML-DSA-65 key');
      }
      const mlDsa = mlDsaSecretKeyFromSeed(this.encryption.decrypt(row.mlDsaSeedEncrypted, nodeUuid));
      this.lastError = null;
      return { nodeUuid, publicKey, mlDsaPublicKey, privateKey: { ed25519, mlDsa } };
    } catch (error) {
      // Deliberately NOT a re-mint. The public half is what every peer pinned; replacing it here
      // would unpair the whole fleet to work around a recoverable environment problem. Verification
      // still works — it needs only this UUID and the peers' own public keys.
      const message = error instanceof Error ? error.message : String(error);
      this.lastError = `stored pool private key could not be decrypted (JWT_SECRET changed?): ${message}`;
      this.logger.warn(`[HubPool] ${this.lastError}; this node can verify peers but cannot sign, and falls back to the bearer token`);
      return { nodeUuid, publicKey, mlDsaPublicKey, privateKey: null };
    }
  }
}
