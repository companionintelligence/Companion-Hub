import { Inject, Injectable } from '@nestjs/common';
import { and, count, desc, eq, getTableColumns, inArray, sql } from 'drizzle-orm';
import { DATABASE, type Database } from '@/core/database/database.module';
import { apiKey, user } from '@/core/database/drizzle/schema';
import type { ApiKeyScope } from './api-key.scopes';

/** A stored API key row. Only the SHA-256 `hashedKey` is persisted — never the raw key. */
export interface ApiKeyRow {
  id: number;
  scopes: string[];
  /** 'read' | 'write' | 'full' — validated on read via coerceApiKeyCapability, since the column is
   *  a plain varchar and a row could hold anything a future/rolled-back writer put there. */
  capability: string;
  name: string;
  prefix: string;
  hashedKey: string;
  managed: boolean;
  ownerAppUrn: string | null;
  /** Free-text client attribution for unmanaged keys ("opencode@liambook"); `null` when unlabeled. */
  ownerLabel: string | null;
  /** The Hub person who created the key; `null` when nobody is recorded (see the column). */
  createdByUserId: number | null;
  expiresAt: string | null;
  lastUsedAt: string | null;
  createdAt: string;
}

/** A row as the admin listing reads it: with the creator's username joined in. */
export type ApiKeyListRow = ApiKeyRow & { createdByUsername: string | null };

/** Insertable columns (id/lastUsedAt/createdAt are DB-generated). */
export type NewApiKeyRow = Omit<ApiKeyRow, 'id' | 'lastUsedAt' | 'createdAt'>;

/**
 * Data access for the shared `api_key` table (SEC-MCP-8 lineage). One table serves every inbound
 * key surface; which surfaces accept a key is expressed by its `scopes` array, checked by
 * {@link ApiKeyService} after a hash lookup.
 */
@Injectable()
export class ApiKeyRepository {
  constructor(@Inject(DATABASE) private readonly db: Database) {}

  async insert(row: NewApiKeyRow): Promise<ApiKeyRow> {
    const [result] = await this.db.insert(apiKey).values(row).returning().execute();
    return result as ApiKeyRow;
  }

  /** Insert unless the hash already exists — returns undefined when it does. Makes bootstrap
   *  seeding idempotent under a double-start race (both would insert the same derived key; the
   *  loser's plain insert would violate the unique index and kill its boot). */
  async insertIfHashAbsent(row: NewApiKeyRow): Promise<ApiKeyRow | undefined> {
    const [result] = await this.db.insert(apiKey).values(row).onConflictDoNothing().returning().execute();
    return result as ApiKeyRow | undefined;
  }

  /**
   * Look up a key by hash alone. Which surfaces the key opens is a property of the row (`scopes`),
   * not of the lookup — the service enforces scope membership after resolution, so a key minted for
   * one surface still can't authenticate another.
   */
  async findByHash(hashedKey: string): Promise<ApiKeyRow | undefined> {
    return this.db.query.apiKey.findFirst({
      where: eq(apiKey.hashedKey, hashedKey),
    }) as Promise<ApiKeyRow | undefined>;
  }

  /** The managed key owned by an app, if any — the owner-indexed read matching deleteByOwnerAppUrn. */
  async findManagedByOwnerAppUrn(ownerAppUrn: string): Promise<ApiKeyRow | undefined> {
    return this.db.query.apiKey.findFirst({
      where: and(eq(apiKey.ownerAppUrn, ownerAppUrn), eq(apiKey.managed, true)),
    }) as Promise<ApiKeyRow | undefined>;
  }

  /**
   * All keys, newest first — the hub-wide admin listing — each with the username of the person who
   * created it, so the listing can say whose authority a key carries. A left join: a managed key,
   * and one minted by the CLI or before creators were recorded, has no creator.
   */
  async list(): Promise<ApiKeyListRow[]> {
    return this.db
      .select({ ...getTableColumns(apiKey), createdByUsername: user.username })
      .from(apiKey)
      .leftJoin(user, eq(apiKey.createdByUserId, user.id))
      .orderBy(desc(apiKey.createdAt))
      .execute() as Promise<ApiKeyListRow[]>;
  }

  async countAll(): Promise<number> {
    const [res] = await this.db.select({ count: count() }).from(apiKey);
    return res?.count ?? 0;
  }

  /** Count keys carrying a scope, via a filtered SQL count (`scope = ANY(scopes)`) rather than
   *  reading every row into memory — this runs on each MCP status poll. The parameterised `sql`
   *  operand keeps the scope value bound, not interpolated. */
  async countByScope(scope: ApiKeyScope): Promise<number> {
    const [res] = await this.db.select({ count: count() }).from(apiKey).where(sql`${scope} = ANY(${apiKey.scopes})`);
    return res?.count ?? 0;
  }

  async deleteById(id: number): Promise<number> {
    const result = await this.db.delete(apiKey).where(eq(apiKey.id, id)).returning().execute();
    return result.length;
  }

  async deleteByOwnerAppUrn(ownerAppUrn: string): Promise<number> {
    const result = await this.db.delete(apiKey).where(eq(apiKey.ownerAppUrn, ownerAppUrn)).returning().execute();
    return result.length;
  }

  /** Delete the unmanaged keys a person created. Managed app keys belong to their app and stay. */
  async deleteUnmanagedByCreator(userId: number): Promise<number> {
    const result = await this.db
      .delete(apiKey)
      .where(and(eq(apiKey.createdByUserId, userId), eq(apiKey.managed, false)))
      .returning({ id: apiKey.id })
      .execute();
    return result.length;
  }

  /**
   * Delete the unmanaged keys of everyone whose access is revoked, in one statement. The status is
   * read by the same statement, so a person let back in since the caller last looked keeps their keys.
   */
  async deleteUnmanagedOfRevokedCreators(): Promise<number> {
    const revoked = this.db.select({ id: user.id }).from(user).where(eq(user.accessStatus, 'revoked'));
    const result = await this.db
      .delete(apiKey)
      .where(and(eq(apiKey.managed, false), inArray(apiKey.createdByUserId, revoked)))
      .returning({ id: apiKey.id })
      .execute();
    return result.length;
  }

  /** Rewrite a key's scopes in place, leaving the secret untouched. */
  async updateScopes(id: number, scopes: string[]): Promise<void> {
    await this.db.update(apiKey).set({ scopes }).where(eq(apiKey.id, id)).execute();
  }

  /** Change what a key may do, leaving the secret and its scopes untouched — so tightening or
   *  widening a key never forces the holder to be re-issued one. Returns the number of rows hit so
   *  the caller can tell "changed" from "no such key". */
  async updateCapability(id: number, capability: string): Promise<number> {
    const result = await this.db.update(apiKey).set({ capability }).where(eq(apiKey.id, id)).returning().execute();
    return result.length;
  }

  async findById(id: number): Promise<ApiKeyRow | undefined> {
    return this.db.query.apiKey.findFirst({ where: eq(apiKey.id, id) }) as Promise<ApiKeyRow | undefined>;
  }

  async touchLastUsed(id: number, whenIso: string): Promise<void> {
    await this.db.update(apiKey).set({ lastUsedAt: whenIso }).where(eq(apiKey.id, id)).execute();
  }
}
