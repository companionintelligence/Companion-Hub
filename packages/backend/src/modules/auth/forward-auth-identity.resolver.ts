import { SessionUserCache } from '@/core/cache/session-user.cache';
import { DATABASE, type Database } from '@/core/database/database.module';
import { userDirectory } from '@/core/database/drizzle/schema';
import { LoggerService } from '@/core/logger/logger.service';
import { MarketplaceWhoIsService } from '@/core/portal/marketplace-whois.service';
import { FederatedIdentityRepository } from '@/modules/user/federated-identity.repository';
import { UserRepository } from '@/modules/user/user.repository';
import { Inject, Injectable } from '@nestjs/common';
import { eq } from 'drizzle-orm/sql';
import { loadSessionUser } from './auth.middleware';
import { type ForwardAuthHubRole, type ForwardAuthStableId, HUB_ISSUER_PREFIX } from './utils/forward-auth-signing';

/** How long a Portal subject's Hub person is remembered on the Bearer path. */
const PORTAL_SUBJECT_TTL_MS = 60_000;
/** How long a person's role on this Hub is remembered. */
const HUB_ROLE_TTL_MS = 60_000;
/** The same, when it could not be read. */
const HUB_ROLE_RETRY_MS = 10_000;

/**
 * Who forward auth is signing for, for good: the Hub person's stable id, and on the Portal Bearer
 * path, which Hub person a Portal subject is.
 *
 * Forward auth runs on every request an app serves, so nothing here may read a row per request:
 * a person's `public_id` never changes and a row's id is reused only after a factory reset, which
 * calls {@link forget}, so it is read once; the directory is one row until a factory reset too; the
 * Bearer path's person comes through the same short-lived session-user cache the cookie path uses.
 *
 * A failed read never fails the request. It signs the username alone, exactly what forward auth
 * signed before stable ids existed, and an app that keys on the id falls back to the username for
 * that one request.
 */
@Injectable()
export class ForwardAuthIdentityResolver {
  private readonly publicIds = new Map<number, string>();
  private readonly portalSubjects = new Map<string, { userId: number; expiresAt: number }>();
  private readonly hubRoles = new Map<number, { role: ForwardAuthHubRole; expiresAt: number }>();
  private issuer?: Promise<string>;
  /** Bumped by {@link forget}, so a read that began before it does not cache a forgotten person. */
  private generation = 0;

  constructor(
    @Inject(DATABASE) private readonly db: Database,
    private readonly userRepository: UserRepository,
    private readonly federatedIdentities: FederatedIdentityRepository,
    private readonly sessionUserCache: SessionUserCache,
    private readonly logger: LoggerService,
    private readonly whois: MarketplaceWhoIsService,
  ) {}

  /**
   * Forget every person and the directory read so far, for a factory reset that emptied `user` and
   * `user_directory`. `RESTART IDENTITY` hands the next account the id of an old one, so a cached
   * public id would be signed for the wrong person, under the directory the reset replaced.
   */
  public forget(): void {
    this.generation++;
    this.publicIds.clear();
    this.portalSubjects.clear();
    this.hubRoles.clear();
    this.issuer = undefined;
  }

  /**
   * The stable id to sign beside `userId`'s username, or null when it cannot be read.
   *
   * It is the issuer and the id, nothing derived from them. A hash of those two public labels is
   * no key and names no one, yet a `did:keri:` string made of it reads as proof of a key, so the
   * AID fields of {@link ForwardAuthStableId} stay unset until a persisted key event log supplies them.
   */
  public async stableIdFor(userId: number): Promise<ForwardAuthStableId | null> {
    try {
      const [issuer, publicId] = await Promise.all([this.getIssuer(), this.getPublicId(userId)]);
      if (!publicId) {
        return null;
      }
      return { issuer, userId: publicId };
    } catch (error) {
      this.logger.warn(`Forward auth could not read the stable id of user ${userId}; signing the username alone: ${describe(error)}`);
      return null;
    }
  }

  /**
   * What `userId` is on this Hub, for the role header: `admin` for the person who claimed it and for its
   * organization's owners and administrators. Read from the Hub's own records, so no request waits on
   * the Portal, and kept for a minute. A role that can't be read is `member`: an app may give an `admin`
   * rights it can't take back, such as Memory's first account.
   */
  public async hubRoleFor(userId: number): Promise<ForwardAuthHubRole> {
    const cached = this.hubRoles.get(userId);
    if (cached && cached.expiresAt > Date.now()) {
      return cached.role;
    }

    const generation = this.generation;
    const verdict = await this.whois.storedHubManageVerdictFor(userId);
    const role = verdict === 'allowed' ? 'admin' : 'member';
    if (generation === this.generation) {
      this.hubRoles.set(userId, { role, expiresAt: Date.now() + (verdict === 'unknown' ? HUB_ROLE_RETRY_MS : HUB_ROLE_TTL_MS) });
    }
    return role;
  }

  /**
   * The active Hub person a verified Portal subject is bound to, as forward auth should name them:
   * their row's id, Hub username and stable id. Null for a subject no Hub person is bound to (an org member
   * who has never signed in to this Hub), for a revoked person, and when it cannot be read; the
   * Bearer path then names the caller by their Portal claims, as before.
   *
   * Naming the Hub person rather than the Portal email is what makes one person one identity to
   * every app behind Traefik, whichever client they use: a Portal email change reaches the
   * Hub username only at their next sign-in, so the two can differ, and the cookie path has always signed the username.
   */
  public async personForPortalSubject(
    portalIssuer: string,
    subject: string,
  ): Promise<{ userId: number; username: string; stableId: ForwardAuthStableId | null } | null> {
    try {
      const userId = await this.userIdForPortalSubject(portalIssuer, subject);
      if (userId == null) {
        return null;
      }

      const user = await loadSessionUser(this.sessionUserCache, this.userRepository, userId);
      if (!user || user.accessStatus === 'revoked') {
        return null;
      }

      return { userId, username: user.username, stableId: await this.stableIdFor(userId) };
    } catch (error) {
      this.logger.warn(`Forward auth could not resolve the Hub person of a Portal subject; naming them by their claims: ${describe(error)}`);
      return null;
    }
  }

  /**
   * This Hub's own stable issuer, `urn:ci-hub:<directory id>`: the name forward auth signs people
   * under. Additive: it is what a DID sign-in names as its audience, so a token minted for another
   * Hub or for Portal never verifies here.
   *
   * It is not read-only. The first call inserts the `user_directory` row when a restore or a factory
   * reset left none, exactly as the first forward-auth call does; DID sign-in's challenge route is
   * anonymous, so an anonymous request can be the one that creates it. And the value is the Hub's
   * per-install directory id, which that route then hands to every anonymous caller.
   */
  public hubIssuer(): Promise<string> {
    return this.getIssuer();
  }

  private getIssuer(): Promise<string> {
    if (!this.issuer) {
      const reading: Promise<string> = this.readIssuer().catch((error: unknown) => {
        // Not remembered, so the next request can recover. A read from before a {@link forget} that
        // fails late leaves alone the one that replaced it.
        if (this.issuer === reading) {
          this.issuer = undefined;
        }
        throw error;
      });
      this.issuer = reading;
    }
    return this.issuer;
  }

  private async readIssuer(): Promise<string> {
    // Migration 0066 inserted the row. A database restored without it gets one now rather than
    // never naming anyone by id.
    await this.db.insert(userDirectory).values({ id: 'self' }).onConflictDoNothing();
    const [row] = await this.db.select({ directoryId: userDirectory.directoryId }).from(userDirectory).where(eq(userDirectory.id, 'self'));
    if (!row) {
      throw new Error('user_directory has no row');
    }
    return `${HUB_ISSUER_PREFIX}${row.directoryId}`;
  }

  private async getPublicId(userId: number): Promise<string | undefined> {
    const cached = this.publicIds.get(userId);
    if (cached) {
      return cached;
    }

    const generation = this.generation;
    const publicId = await this.userRepository.getPublicId(userId);
    if (publicId && generation === this.generation) {
      this.publicIds.set(userId, publicId);
    }
    return publicId;
  }

  private async userIdForPortalSubject(portalIssuer: string, subject: string): Promise<number | null> {
    const key = `${portalIssuer}\n${subject}`;
    const cached = this.portalSubjects.get(key);
    if (cached && cached.expiresAt > Date.now()) {
      return cached.userId;
    }

    const generation = this.generation;
    const link = await this.federatedIdentities.findByIssuerSubject(portalIssuer, subject);
    if (!link) {
      // Not remembered: the subject can be admitted at any moment.
      this.portalSubjects.delete(key);
      return null;
    }

    if (generation === this.generation) {
      this.portalSubjects.set(key, { userId: link.userId, expiresAt: Date.now() + PORTAL_SUBJECT_TTL_MS });
    }
    return link.userId;
  }
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
