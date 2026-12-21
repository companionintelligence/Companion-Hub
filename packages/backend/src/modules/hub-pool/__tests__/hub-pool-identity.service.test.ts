import { beforeEach, describe, expect, it, vi } from 'vitest';
import { mock, type MockProxy } from 'vitest-mock-extended';
import { LoggerService } from '@/core/logger/logger.service';
import { EncryptionService } from '@/core/encryption/encryption.service';
import { HubPoolIdentityRepository, type HubPoolIdentityRow } from '../hub-pool-identity.repository';
import { HubPoolIdentityService } from '../hub-pool-identity.service';
import { generatePoolKeyPair, keySetFingerprint } from '../hub-pool-peer-auth';

/** In-memory `hub_pool_identity`, with `insertIfAbsent` genuinely no-op'ing when the row is taken. */
class FakeIdentityRepository {
  row: HubPoolIdentityRow | undefined;
  inserts = 0;

  async get(): Promise<HubPoolIdentityRow | undefined> {
    return this.row;
  }

  async insertIfAbsent(values: Omit<HubPoolIdentityRow, 'id' | 'createdAt' | 'rotatedAt'>): Promise<void> {
    this.inserts += 1;
    this.row ??= { id: 'self', createdAt: new Date().toISOString(), rotatedAt: null, ...values };
  }

  async replaceKeys(keys: Parameters<HubPoolIdentityRepository['replaceKeys']>[0], nodeUuid?: string): Promise<void> {
    if (this.row && (nodeUuid === undefined || this.row.nodeUuid === nodeUuid)) {
      this.row = { ...this.row, ...keys, rotatedAt: new Date().toISOString() };
    }
  }

  mlDsaAdds = 0;

  async addMlDsaKeyIfAbsent(keys: Parameters<HubPoolIdentityRepository['addMlDsaKeyIfAbsent']>[0], nodeUuid: string): Promise<void> {
    this.mlDsaAdds += 1;
    if (this.row && this.row.nodeUuid === nodeUuid && !this.row.mlDsaPublicKey) {
      this.row = { ...this.row, ...keys };
    }
  }
}

describe('HubPoolIdentityService', () => {
  let repo: FakeIdentityRepository;
  let encryption: MockProxy<EncryptionService>;
  let logger: MockProxy<LoggerService>;

  function build(): HubPoolIdentityService {
    return new HubPoolIdentityService(logger, repo as unknown as HubPoolIdentityRepository, encryption);
  }

  beforeEach(() => {
    repo = new FakeIdentityRepository();
    logger = mock<LoggerService>();
    encryption = mock<EncryptionService>();
    encryption.encrypt.mockImplementation((data: string, salt: string) => `ENC(${salt}):${data}`);
    encryption.decrypt.mockImplementation((data: string, salt: string) => {
      const prefix = `ENC(${salt}):`;
      if (!data.startsWith(prefix)) throw new Error('Unsupported state or unable to authenticate data');
      return data.slice(prefix.length);
    });
  });

  it('does no work at all until something asks for an identity', () => {
    // The peerless-Hub contract. `EncryptionService.encrypt`/`decrypt` each run
    // `pbkdf2Sync(..., 100_000, ...)` — measured at 42.8 ms — so a warm at construction time would
    // hold the event loop for 43 ms on every boot of every appliance, pooling or not. There is
    // deliberately no `onModuleInit`; a Hub with no peers, whose Hub Pool page is never opened,
    // never mints an identity and never touches the KDF.
    build();

    expect(repo.inserts).toBe(0);
    expect(repo.row).toBeUndefined();
    expect(encryption.encrypt).not.toHaveBeenCalled();
    expect(encryption.decrypt).not.toHaveBeenCalled();
  });

  it('mints one identity and reuses it across a restart', async () => {
    const first = await build().get();
    expect(first?.nodeUuid).toMatch(/^[0-9a-f-]{36}$/);
    expect(first?.privateKey).not.toBeNull();

    // A "restart" is a fresh service over the same table.
    const second = await build().get();

    expect(second?.nodeUuid).toBe(first?.nodeUuid);
    expect(second?.publicKey).toBe(first?.publicKey);
  });

  it('yields exactly one identity when two boots race, which is what ON CONFLICT DO NOTHING buys', async () => {
    // The desktop wrapper can double-start the backend during an upgrade; two identities would mean
    // two public keys on a node every peer has pinned exactly one of.
    const [a, b] = await Promise.all([build().get(), build().get()]);

    expect(repo.inserts).toBe(2);
    expect(a?.nodeUuid).toBe(b?.nodeUuid);
  });

  it('caches after the first load, so /pool/status polling costs no query', async () => {
    const service = build();
    await service.get();
    const getSpy = vi.spyOn(repo, 'get');

    await service.get();
    await service.summary();

    expect(getSpy).not.toHaveBeenCalled();
  });

  describe('existingNodeUuid', () => {
    it('reads the stored UUID without minting or touching the key, for readers that run on every Hub', async () => {
      const minted = await build().get();
      encryption.decrypt.mockClear();

      // A "restart": a fresh service over the same table, asked by the status file before anything else.
      expect(await build().existingNodeUuid()).toBe(minted?.nodeUuid);
      expect(encryption.decrypt).not.toHaveBeenCalled();
    });

    it('answers null on a Hub that never used Hub Pool and leaves it without an identity', async () => {
      expect(await build().existingNodeUuid()).toBeNull();

      expect(repo.inserts).toBe(0);
      expect(repo.row).toBeUndefined();
      expect(encryption.encrypt).not.toHaveBeenCalled();
    });
  });

  it('salts the private key with the node UUID, so a rename never makes it undecryptable', async () => {
    const identity = await build().get();

    // The FQDN salt the peer tokens use would break on exactly the event the UUID exists to survive.
    expect(encryption.encrypt).toHaveBeenCalledWith(expect.any(String), identity?.nodeUuid);
  });

  describe('when the stored private key cannot be decrypted', () => {
    /** A regenerated `.env` over a retained Postgres volume — an ordinary reinstall, not an exotic failure. */
    async function withUndecryptableKey(): Promise<HubPoolIdentityService> {
      await build().get();
      const stored = repo.row as HubPoolIdentityRow;
      repo.row = { ...stored, privateKeyEncrypted: 'ENC(some-other-secret):garbage' };
      return build();
    }

    it('never rejects out of get() — a throw here would take down peerless Hubs too', async () => {
      const service = await withUndecryptableKey();

      await expect(service.get()).resolves.not.toBeNull();
    });

    it('keeps verifying while refusing to sign, so peers can still authenticate to this node', async () => {
      const service = await withUndecryptableKey();

      const identity = await service.get();

      // `node_uuid` and `public_key` are stored in the clear, and verification needs only this
      // node's UUID plus the peers' own public keys — so inbound authentication survives.
      expect(identity?.nodeUuid).toBe(repo.row?.nodeUuid);
      expect(identity?.privateKey).toBeNull();
      await expect(service.canSign()).resolves.toBe(false);
    });

    it('reports it as identityError, exactly the way a down backend reports capabilitiesError', async () => {
      const service = await withUndecryptableKey();

      const summary = await service.summary();

      expect(summary.identityError).toMatch(/could not be decrypted/);
      expect(summary.nodeUuid).toBe(repo.row?.nodeUuid);
    });

    it('NEVER re-mints — that would unpair the whole fleet to work around a recoverable env problem', async () => {
      const service = await withUndecryptableKey();
      const beforeUuid = repo.row?.nodeUuid;
      const beforePublicKey = repo.row?.publicKey;

      await service.get();

      expect(repo.row?.nodeUuid).toBe(beforeUuid);
      expect(repo.row?.publicKey).toBe(beforePublicKey);
    });
  });

  it('degrades to null rather than throwing when the table itself is unreadable', async () => {
    repo.get = async () => {
      throw new Error('connection terminated');
    };
    const service = build();

    await expect(service.get()).resolves.toBeNull();
    await expect(service.summary()).resolves.toMatchObject({ nodeUuid: null, identityError: expect.stringContaining('connection terminated') });
  });

  it('rotate replaces the key, preserves the node UUID, and clears the error', async () => {
    const service = build();
    const before = await service.get();

    const after = await service.rotate();

    expect(after.nodeUuid).toBe(before?.nodeUuid);
    expect(after.publicKey).not.toBe(before?.publicKey);
    expect(after.mlDsaPublicKey).not.toBe(before?.mlDsaPublicKey);
    expect(keySetFingerprint(after)).not.toBe(keySetFingerprint(before));
    expect(repo.row?.algorithm).toBe('ed25519+ml-dsa-65');
    expect(repo.row?.rotatedAt).not.toBeNull();
    await expect(service.summary()).resolves.toMatchObject({ nodeUuid: after.nodeUuid, identityError: null });
  });

  it('mints a whole key set, and can sign with both keys', async () => {
    const identity = await build().get();

    expect(keySetFingerprint(identity)).not.toBeNull();
    expect(identity?.privateKey?.ed25519).toBeDefined();
    expect(identity?.privateKey?.mlDsa).toBeInstanceOf(Uint8Array);
    expect(repo.row).toMatchObject({ algorithm: 'ed25519+ml-dsa-65', mlDsaSeedEncrypted: expect.stringMatching(/^ENC\(/) });
  });

  describe('an identity minted before key sets', () => {
    function ed25519Only(): HubPoolIdentityRow {
      const material = generatePoolKeyPair();
      const nodeUuid = '33333333-3333-4333-8333-333333333333';
      return {
        id: 'self',
        nodeUuid,
        publicKey: material.publicKey,
        privateKeyEncrypted: `ENC(${nodeUuid}):${material.privateKey}`,
        mlDsaPublicKey: null,
        mlDsaSeedEncrypted: null,
        algorithm: 'ed25519',
        createdAt: new Date().toISOString(),
        rotatedAt: null,
      };
    }

    it('gets its ML-DSA-65 key on its first load, keeping its UUID and Ed25519 key', async () => {
      const old = ed25519Only();
      repo.row = old;

      const identity = await build().get();

      expect(identity?.nodeUuid).toBe(old.nodeUuid);
      expect(identity?.publicKey).toBe(old.publicKey);
      expect(identity?.privateKey?.mlDsa).toBeInstanceOf(Uint8Array);
      expect(repo.row).toMatchObject({ algorithm: 'ed25519+ml-dsa-65', mlDsaPublicKey: identity?.mlDsaPublicKey });
      expect(keySetFingerprint(identity)).not.toBeNull();
    });

    it('uses the key another boot added first, never its own', async () => {
      const old = ed25519Only();
      repo.row = old;
      const winner = generatePoolKeyPair();
      // The other boot's write lands between this one's read and its conditional update.
      const get = repo.get.bind(repo);
      vi.spyOn(repo, 'get').mockImplementationOnce(async () => {
        const row = await get();
        repo.row = {
          ...old,
          mlDsaPublicKey: winner.mlDsaPublicKey,
          mlDsaSeedEncrypted: `ENC(${old.nodeUuid}):${winner.mlDsaSeed}`,
          algorithm: 'ed25519+ml-dsa-65',
        };
        return row;
      });

      const identity = await build().get();

      expect(identity?.mlDsaPublicKey).toBe(winner.mlDsaPublicKey);
      expect(repo.row?.mlDsaPublicKey).toBe(winner.mlDsaPublicKey);
    });

    it('is left alone when its Ed25519 key does not decrypt: verify-only, and no half key set minted', async () => {
      const old = { ...ed25519Only(), privateKeyEncrypted: 'ENC(some-other-secret):garbage' };
      repo.row = old;
      const service = build();

      const identity = await service.get();

      expect(identity?.privateKey).toBeNull();
      expect(repo.mlDsaAdds).toBe(0);
      expect(repo.row?.mlDsaPublicKey).toBeNull();
      await expect(service.canSign()).resolves.toBe(false);
    });
  });

  it('refuses to rotate a node that has no identity yet', async () => {
    await expect(build().rotate()).rejects.toThrow(/no pool identity/);
  });

  it('hands each observed peer name to exactly one reader, so the health tick cannot act on it twice', () => {
    const service = build();
    service.noteObservedPeerFqdn('peer-1', 'hub-new.example-tailnet.ts.net');

    expect(service.takeObservedPeerFqdn('peer-1')).toBe('hub-new.example-tailnet.ts.net');
    expect(service.takeObservedPeerFqdn('peer-1')).toBeUndefined();
  });

  // A factory reset empties the table. Until a restart the reset Hub signed with the key its old peers pinned.
  it('mints a new identity after forget, once the table is emptied', async () => {
    const service = build();
    const before = await service.get();
    service.noteObservedPeerFqdn('peer-1', 'hub-new.example-tailnet.ts.net');

    repo.row = undefined;
    service.forget();
    const after = await service.get();

    expect(after?.nodeUuid).toMatch(/^[0-9a-f-]{36}$/);
    expect(after?.nodeUuid).not.toBe(before?.nodeUuid);
    expect(after?.publicKey).not.toBe(before?.publicKey);
    expect(repo.row?.nodeUuid).toBe(after?.nodeUuid);
    expect(service.takeObservedPeerFqdn('peer-1')).toBeUndefined();
  });

  it('does not keep the identity a load still under way at the forget read', async () => {
    const service = build();
    await build().get();
    const old = repo.row;
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    // The first read of the row returns the old one, but only after the reset.
    vi.spyOn(repo, 'get').mockImplementationOnce(async () => {
      await held;
      return old;
    });

    const loading = service.get();
    repo.row = undefined;
    service.forget();
    release();
    await loading;

    expect((await service.get())?.nodeUuid).not.toBe(old?.nodeUuid);
  });

  // The failure of a load from before the reset used to set the one-minute retry wait the reset had cleared.
  it('mints at once after forget when a load from before it fails late', async () => {
    const service = build();
    let fail: () => void = () => undefined;
    vi.spyOn(repo, 'get').mockImplementationOnce(
      () =>
        new Promise((_, reject) => {
          fail = () => reject(new Error('connection terminated'));
        }),
    );

    const loading = service.get();
    service.forget();
    fail();
    await expect(loading).resolves.toBeNull();

    const after = await service.get();
    expect(after?.nodeUuid).toMatch(/^[0-9a-f-]{36}$/);
    await expect(service.summary()).resolves.toMatchObject({ nodeUuid: after?.nodeUuid, identityError: null });
  });

  // A rotation still writing its key when the reset ran cached the old node UUID over the forget.
  it('does not keep a rotation that a forget overtook', async () => {
    const service = build();
    const before = await service.get();
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const replaceKeys = repo.replaceKeys.bind(repo);
    vi.spyOn(repo, 'replaceKeys').mockImplementationOnce(async (keys: Parameters<HubPoolIdentityRepository['replaceKeys']>[0], nodeUuid?: string) => {
      await held;
      await replaceKeys(keys, nodeUuid);
    });

    const rotating = service.rotate();
    await vi.waitFor(() => expect(repo.replaceKeys).toHaveBeenCalled());
    repo.row = undefined;
    service.forget();
    release();
    await rotating;

    expect((await service.get())?.nodeUuid).not.toBe(before?.nodeUuid);
  });

  // The reset Hub minted its identity while the rotation still held its key, salted with the old UUID.
  it('does not write an overtaken rotation over the identity minted after a forget', async () => {
    const service = build();
    await service.get();
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const replaceKeys = repo.replaceKeys.bind(repo);
    vi.spyOn(repo, 'replaceKeys').mockImplementationOnce(async (keys: Parameters<HubPoolIdentityRepository['replaceKeys']>[0], nodeUuid?: string) => {
      await held;
      await replaceKeys(keys, nodeUuid);
    });

    const rotating = service.rotate();
    await vi.waitFor(() => expect(repo.replaceKeys).toHaveBeenCalled());
    repo.row = undefined;
    service.forget();
    const minted = await service.get();
    const mintedRow = repo.row;
    release();
    await rotating;

    expect(repo.row).toEqual(mintedRow);
    expect((await service.get())?.publicKey).toBe(minted?.publicKey);
  });
});
