import { Inject, Injectable } from '@nestjs/common';
import { and, eq, isNull } from 'drizzle-orm';
import { DATABASE, type Database } from '@/core/database/database.module';
import { hubPoolIdentity } from '@/core/database/drizzle/schema';

/** The one row of `hub_pool_identity`, id `'self'` (a CHECK constraint enforces the singleton). */
export const HUB_POOL_IDENTITY_ID = 'self';

export interface HubPoolIdentityRow {
  id: string;
  nodeUuid: string;
  publicKey: string;
  privateKeyEncrypted: string;
  mlDsaPublicKey: string | null;
  mlDsaSeedEncrypted: string | null;
  algorithm: string;
  createdAt: string;
  rotatedAt: string | null;
}

@Injectable()
export class HubPoolIdentityRepository {
  constructor(@Inject(DATABASE) private readonly db: Database) {}

  async get(): Promise<HubPoolIdentityRow | undefined> {
    return this.db.query.hubPoolIdentity.findFirst({ where: eq(hubPoolIdentity.id, HUB_POOL_IDENTITY_ID) });
  }

  /**
   * Create the identity only if there isn't one, then let the caller re-read.
   *
   * `ON CONFLICT DO NOTHING` rather than a read-then-write: the desktop wrapper can double-start the
   * backend during an upgrade, and two racing boots that both minted would leave this node with two
   * public keys while every peer has pinned exactly one of them.
   */
  async insertIfAbsent(row: Omit<HubPoolIdentityRow, 'id' | 'createdAt' | 'rotatedAt'>): Promise<void> {
    await this.db
      .insert(hubPoolIdentity)
      .values({ id: HUB_POOL_IDENTITY_ID, ...row })
      .onConflictDoNothing()
      .execute();
  }

  /**
   * Replace the keypair while keeping `nodeUuid` — a rotation changes the key, never the identity.
   * Only the row of `nodeUuid`: a factory reset may have replaced it with a new identity meanwhile,
   * whose key this one (encrypted with the old UUID as salt) must not overwrite.
   */
  async replaceKeys(
    keys: Pick<HubPoolIdentityRow, 'publicKey' | 'privateKeyEncrypted' | 'mlDsaPublicKey' | 'mlDsaSeedEncrypted' | 'algorithm'>,
    nodeUuid: string,
  ): Promise<void> {
    await this.db
      .update(hubPoolIdentity)
      .set({ ...keys, rotatedAt: new Date().toISOString() })
      .where(and(eq(hubPoolIdentity.id, HUB_POOL_IDENTITY_ID), eq(hubPoolIdentity.nodeUuid, nodeUuid)))
      .execute();
  }

  /**
   * Give an identity minted before key sets its ML-DSA-65 half, keeping its Ed25519 key and UUID.
   *
   * Only while the row has none, for the same double-start race {@link insertIfAbsent} guards: two
   * boots that both added one would leave peers pinning whichever they happened to read. The caller
   * re-reads and uses whatever landed.
   */
  async addMlDsaKeyIfAbsent(keys: { mlDsaPublicKey: string; mlDsaSeedEncrypted: string; algorithm: string }, nodeUuid: string): Promise<void> {
    await this.db
      .update(hubPoolIdentity)
      .set(keys)
      .where(and(eq(hubPoolIdentity.id, HUB_POOL_IDENTITY_ID), eq(hubPoolIdentity.nodeUuid, nodeUuid), isNull(hubPoolIdentity.mlDsaPublicKey)))
      .execute();
  }
}
