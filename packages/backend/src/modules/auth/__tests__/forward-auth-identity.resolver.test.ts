import { beforeEach, describe, expect, it, vi } from 'vitest';
import { mock, type MockProxy } from 'vitest-mock-extended';
import { SessionUserCache } from '@/core/cache/session-user.cache';
import type { LoggerService } from '@/core/logger/logger.service';
import type { MarketplaceWhoIsService } from '@/core/portal/marketplace-whois.service';
import type { FederatedIdentityRepository } from '@/modules/user/federated-identity.repository';
import type { UserRepository } from '@/modules/user/user.repository';
import { ForwardAuthIdentityResolver } from '../forward-auth-identity.resolver';

const DIRECTORY_ID = '6f1c2a4e-2f3b-4c5d-8e9f-0a1b2c3d4e5f';
const PUBLIC_ID = '0192a3b4-c5d6-7e8f-9a0b-1c2d3e4f5a6b';
const NEW_DIRECTORY_ID = '7a2d3b5f-3a4c-4d6e-9fa0-1b2c3d4e5f60';
const NEW_PUBLIC_ID = '0293b4c5-d6e7-4f80-8b1c-2d3e4f5a6b7c';
const PORTAL = 'https://hub.ci.computer';

function stableIdentity(publicId = PUBLIC_ID, directoryId = DIRECTORY_ID) {
  return { issuer: `urn:ci-hub:${directoryId}`, userId: publicId };
}

/** A drizzle client answering only the two statements the resolver issues for the directory. */
function fakeDb({ failInsert = 0, directory = (): string => DIRECTORY_ID } = {}) {
  let failuresLeft = failInsert;
  const insert = vi.fn(() => ({
    values: () => ({
      onConflictDoNothing: async () => {
        if (failuresLeft > 0) {
          failuresLeft -= 1;
          throw new Error('ci-hub-db went away');
        }
      },
    }),
  }));
  const select = vi.fn(() => ({ from: () => ({ where: async () => [{ directoryId: directory() }] }) }));

  return { insert, select };
}

describe('ForwardAuthIdentityResolver', () => {
  let users: MockProxy<UserRepository>;
  let federated: MockProxy<FederatedIdentityRepository>;
  let logger: MockProxy<LoggerService>;
  let whois: MockProxy<MarketplaceWhoIsService>;

  const make = (db: ReturnType<typeof fakeDb>) =>
    new ForwardAuthIdentityResolver(db as never, users, federated, new SessionUserCache(), logger, whois);

  beforeEach(() => {
    users = mock<UserRepository>();
    federated = mock<FederatedIdentityRepository>();
    logger = mock<LoggerService>();
    whois = mock<MarketplaceWhoIsService>();
    users.getPublicId.mockResolvedValue(PUBLIC_ID);
  });

  describe('hubRoleFor', () => {
    it.each([
      ['allowed', 'admin'],
      ['refused', 'member'],
      // Memory's first account can't be taken back, so a role that can't be read never counts as admin.
      ['unknown', 'member'],
    ] as const)('reads a stored verdict of %s as %s', async (verdict, role) => {
      whois.storedHubManageVerdictFor.mockResolvedValue(verdict);

      await expect(make(fakeDb()).hubRoleFor(7)).resolves.toBe(role);
      expect(whois.storedHubManageVerdictFor).toHaveBeenCalledWith(7);
    });

    it('reads each person once a minute, and one whose role could not be read after ten seconds', async () => {
      vi.useFakeTimers();
      try {
        whois.storedHubManageVerdictFor.mockImplementation(async (userId) => (userId === 7 ? 'allowed' : 'unknown'));
        const resolver = make(fakeDb());
        const readsOf = (id: number) => whois.storedHubManageVerdictFor.mock.calls.filter(([userId]) => userId === id).length;
        const askBoth = async () => [await resolver.hubRoleFor(7), await resolver.hubRoleFor(8)];

        await expect(askBoth()).resolves.toEqual(['admin', 'member']);
        await askBoth();
        expect([readsOf(7), readsOf(8)]).toEqual([1, 1]);

        vi.advanceTimersByTime(11_000);
        await askBoth();
        expect([readsOf(7), readsOf(8)]).toEqual([1, 2]);

        vi.advanceTimersByTime(50_000);
        whois.storedHubManageVerdictFor.mockResolvedValue('refused');
        await expect(resolver.hubRoleFor(7)).resolves.toBe('member');
      } finally {
        vi.useRealTimers();
      }
    });

    it('forgets every role with a factory reset, a read under way included', async () => {
      let release: (verdict: 'allowed') => void = () => undefined;
      whois.storedHubManageVerdictFor.mockImplementationOnce(() => new Promise((resolve) => (release = resolve)));
      const resolver = make(fakeDb());
      const reading = resolver.hubRoleFor(1);

      resolver.forget();
      release('allowed');
      await reading;
      whois.storedHubManageVerdictFor.mockResolvedValue('refused');
      await expect(resolver.hubRoleFor(1)).resolves.toBe('member');

      resolver.forget();
      whois.storedHubManageVerdictFor.mockResolvedValue('allowed');
      await expect(resolver.hubRoleFor(1)).resolves.toBe('admin');
    });
  });

  describe('hubIssuer', () => {
    it("is this Hub's own issuer, urn:ci-hub:<directory id>: the audience a DID proof must name", async () => {
      await expect(make(fakeDb()).hubIssuer()).resolves.toBe(`urn:ci-hub:${DIRECTORY_ID}`);
    });

    it('is the issuer forward auth signs people under, so one name stands for this Hub everywhere', async () => {
      const resolver = make(fakeDb());

      await expect(resolver.hubIssuer()).resolves.toBe((await resolver.stableIdFor(7))?.issuer);
    });

    it('may WRITE: it inserts the user_directory row, before reading it, as the first forward-auth call does', async () => {
      const db = fakeDb();

      await make(db).hubIssuer();

      expect(db.insert).toHaveBeenCalledTimes(1);
      expect(db.select).toHaveBeenCalledTimes(1);
      expect(db.insert.mock.invocationCallOrder[0]).toBeLessThan(db.select.mock.invocationCallOrder[0] as number);
    });

    it('reads the directory once however often it is asked: the challenge route is anonymous', async () => {
      const db = fakeDb();
      const resolver = make(db);

      await Promise.all([resolver.hubIssuer(), resolver.hubIssuer(), resolver.hubIssuer()]);
      await resolver.hubIssuer();

      expect(db.insert).toHaveBeenCalledTimes(1);
      expect(db.select).toHaveBeenCalledTimes(1);
    });

    it('rejects when the directory cannot be read, remembers nothing of it, and answers on the next call', async () => {
      const resolver = make(fakeDb({ failInsert: 1 }));

      await expect(resolver.hubIssuer()).rejects.toThrow('ci-hub-db went away');
      await expect(resolver.hubIssuer()).resolves.toBe(`urn:ci-hub:${DIRECTORY_ID}`);
    });

    it('rejects when there is still no row after the insert', async () => {
      const db = { ...fakeDb(), select: vi.fn(() => ({ from: () => ({ where: async () => [] }) })) };

      await expect(make(db).hubIssuer()).rejects.toThrow('user_directory has no row');
    });

    it('names the new directory after forget, as a factory reset replaces it', async () => {
      let directoryId: string = DIRECTORY_ID;
      const resolver = make(fakeDb({ directory: () => directoryId }));
      await expect(resolver.hubIssuer()).resolves.toBe(`urn:ci-hub:${DIRECTORY_ID}`);

      directoryId = NEW_DIRECTORY_ID;
      resolver.forget();

      await expect(resolver.hubIssuer()).resolves.toBe(`urn:ci-hub:${NEW_DIRECTORY_ID}`);
    });
  });

  it('names a user by their public id under this Hub directory', async () => {
    await expect(make(fakeDb()).stableIdFor(7)).resolves.toEqual(stableIdentity());
  });

  // A hash of the issuer and the id is no key and names no one, but a `did:keri:` string made of it
  // reads as proof of a key. The AID fields are reserved until a persisted key event log supplies them.
  it('carries the issuer and the id only: no key-derived identifier of any kind', async () => {
    const stableId = await make(fakeDb()).stableIdFor(7);

    expect(Object.keys(stableId ?? {}).sort()).toEqual(['issuer', 'userId']);
    expect(JSON.stringify(stableId)).not.toContain('did:keri');
  });

  it('reads the directory once and each public id once: forward auth runs on every request', async () => {
    const db = fakeDb();
    const resolver = make(db);

    await resolver.stableIdFor(7);
    await resolver.stableIdFor(7);
    await resolver.stableIdFor(7);

    expect(db.select).toHaveBeenCalledTimes(1);
    expect(users.getPublicId).toHaveBeenCalledTimes(1);
  });

  it('signs the username alone when the directory cannot be read, and recovers on the next request', async () => {
    const resolver = make(fakeDb({ failInsert: 1 }));

    await expect(resolver.stableIdFor(7)).resolves.toBeNull();
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('signing the username alone'));

    // The failure is not remembered.
    await expect(resolver.stableIdFor(7)).resolves.toEqual(stableIdentity());
  });

  it('names nobody by id for a user with no row', async () => {
    users.getPublicId.mockResolvedValue(undefined);

    await expect(make(fakeDb()).stableIdFor(404)).resolves.toBeNull();
  });

  it("names a Portal subject's Hub person by their Hub username, not their Portal email", async () => {
    federated.findByIssuerSubject.mockResolvedValue({ userId: 7 } as never);
    users.getUserDtoById.mockResolvedValue({ id: 7, username: 'owner@example.com', accessStatus: 'active' } as never);

    await expect(make(fakeDb()).personForPortalSubject(PORTAL, 'portal-sub')).resolves.toEqual({
      userId: 7,
      username: 'owner@example.com',
      stableId: stableIdentity(),
    });
    expect(federated.findByIssuerSubject).toHaveBeenCalledWith(PORTAL, 'portal-sub');
  });

  it('names nobody for a revoked Hub person', async () => {
    federated.findByIssuerSubject.mockResolvedValue({ userId: 7 } as never);
    users.getUserDtoById.mockResolvedValue({ id: 7, username: 'gone@example.com', accessStatus: 'revoked' } as never);

    await expect(make(fakeDb()).personForPortalSubject(PORTAL, 'portal-sub')).resolves.toBeNull();
  });

  it('does not remember that a subject has no Hub person: they can be admitted at any moment', async () => {
    federated.findByIssuerSubject.mockResolvedValueOnce(undefined).mockResolvedValueOnce({ userId: 7 } as never);
    users.getUserDtoById.mockResolvedValue({ id: 7, username: 'new@example.com', accessStatus: 'active' } as never);
    const resolver = make(fakeDb());

    await expect(resolver.personForPortalSubject(PORTAL, 'portal-sub')).resolves.toBeNull();
    await expect(resolver.personForPortalSubject(PORTAL, 'portal-sub')).resolves.toMatchObject({ username: 'new@example.com' });
  });

  it('falls back to the Portal claims, never an error, when the lookup fails', async () => {
    federated.findByIssuerSubject.mockRejectedValue(new Error('ci-hub-db went away'));

    await expect(make(fakeDb()).personForPortalSubject(PORTAL, 'portal-sub')).resolves.toBeNull();
    expect(logger.warn).toHaveBeenCalled();
  });

  // A factory reset empties `user` and `user_directory`. `RESTART IDENTITY` hands id 1 to the next
  // account. The cached public id was then signed for that new person until a restart.
  it('reads the directory and each public id again after forget', async () => {
    let directoryId = DIRECTORY_ID;
    const resolver = make(fakeDb({ directory: () => directoryId }));
    await expect(resolver.stableIdFor(1)).resolves.toEqual(stableIdentity());

    directoryId = NEW_DIRECTORY_ID;
    users.getPublicId.mockResolvedValue(NEW_PUBLIC_ID);
    resolver.forget();

    await expect(resolver.stableIdFor(1)).resolves.toEqual(stableIdentity(NEW_PUBLIC_ID, NEW_DIRECTORY_ID));
  });

  it('forgets which Hub person a Portal subject was', async () => {
    federated.findByIssuerSubject.mockResolvedValueOnce({ userId: 1 } as never).mockResolvedValueOnce(undefined);
    users.getUserDtoById.mockResolvedValue({ id: 1, username: 'owner@example.com', accessStatus: 'active' } as never);
    const resolver = make(fakeDb());
    await expect(resolver.personForPortalSubject(PORTAL, 'portal-sub')).resolves.toMatchObject({ username: 'owner@example.com' });

    resolver.forget();

    // Bound to nobody after the reset, although id 1 now belongs to someone.
    await expect(resolver.personForPortalSubject(PORTAL, 'portal-sub')).resolves.toBeNull();
  });

  it('does not keep a public id read before forget', async () => {
    let release: (id: string) => void = () => undefined;
    users.getPublicId.mockImplementationOnce(() => new Promise<string>((resolve) => (release = resolve)));
    const resolver = make(fakeDb());
    const reading = resolver.stableIdFor(1);

    resolver.forget();
    release(PUBLIC_ID);
    await reading;
    users.getPublicId.mockResolvedValue(NEW_PUBLIC_ID);

    await expect(resolver.stableIdFor(1)).resolves.toMatchObject({ userId: NEW_PUBLIC_ID });
  });

  it('keeps the directory read after forget when a read from before it fails late', async () => {
    const db = fakeDb();
    let fail: () => void = () => undefined;
    db.insert.mockImplementationOnce(() => ({
      values: () => ({
        onConflictDoNothing: () =>
          new Promise<void>((_, reject) => {
            fail = () => reject(new Error('ci-hub-db went away'));
          }),
      }),
    }));
    const resolver = make(db);
    const before = resolver.stableIdFor(7);

    resolver.forget();
    await resolver.stableIdFor(7);
    fail();
    await before;
    await resolver.stableIdFor(7);

    expect(db.select).toHaveBeenCalledTimes(1);
  });
});
