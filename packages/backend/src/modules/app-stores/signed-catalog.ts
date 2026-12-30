/**
 * Checks that an app's files are the ones Companion Intelligence published.
 *
 * Each Marketplace deploy signs a list of every app its store may serve, with the SHA-256 of every
 * file a Hub installs. Portal passes the list and the files on, and holds no signing key, so whoever
 * controls Portal cannot change what a Hub runs (docs/adr/006-signed-catalog-and-install.md). The
 * signer is CI-Marketplace's `scripts/lib/signed-list.js`; the formats here have to match it.
 */
import crypto from 'node:crypto';
import { z } from 'zod';
import { isOutsideListingName } from '@/core/portal/portal.constants';

/** Both signatures are required: SLH-DSA rests on SHA-256 alone, so it holds if a quantum computer breaks Ed25519. */
const ALGORITHMS = [
  {
    name: 'Ed25519',
    field: 'ed25519',
    prefix: 'companion-marketplace catalog list v1\n',
    spkiPrefix: '302a300506032b6570032100',
    signatureBytes: 64,
  },
  {
    name: 'SLH-DSA-SHA2-128s',
    field: 'slh-dsa-sha2-128s',
    prefix: 'companion-marketplace catalog list slh-dsa-sha2-128s v1\n',
    spkiPrefix: '3030300b0609608648016503040314032100',
    signatureBytes: 7856,
  },
] as const;

export type SignedStore = {
  environment: 'dev' | 'staging' | 'production';
  /** Public keys, in hex. Two are listed while a key is being replaced. */
  keys: Record<(typeof ALGORITHMS)[number]['field'], readonly string[]>;
  /**
   * Whether files that fail the check are refused. While false they are installed anyway and the log
   * says what would have been refused, which is how a store starts out until its deploys are signed.
   */
  refuses: boolean;
};

/**
 * Companion Intelligence's stores, by host. The keys are the ones in CI-Marketplace's
 * `catalog-signing-keys.json`; a store without any is not checked.
 */
const SIGNED_STORES: Record<string, SignedStore> = {
  'hub.companionintelligence.com': {
    environment: 'dev',
    keys: {
      ed25519: ['f1274d5689292a46686e442acfe2976e4e4c9538d274d4ed8b55cb9e6d81d981'],
      'slh-dsa-sha2-128s': ['5ed925f50fa0d2b342eb21c6d076c6a2c54e428c6250dda459fb4c8b9cc9a720'],
    },
    refuses: true,
  },
  'hub.companionintel.com': {
    environment: 'staging',
    keys: {
      ed25519: ['723bf3a6695aecdb445e7924da015a4602add8542626088897893576a819102a'],
      'slh-dsa-sha2-128s': ['66e15ed6a0cf580ada45cdb121b647e85ac314d90745846557166cbff8567ec8'],
    },
    refuses: true,
  },
  'hub.ci.computer': {
    environment: 'production',
    keys: {
      ed25519: ['d231de0b4f1fc2ba155b77c1e2cf71060dc438133ae9056712fba0a1d7973edb'],
      'slh-dsa-sha2-128s': ['d96fbc3dcb834ef4693dac9430949ac9bc97991a5670b39b0b4a86995f5c1920'],
    },
    refuses: true,
  },
};

/** The signed store at `url`, or null when the store there signs nothing. */
export function signedStoreFor(url: string): SignedStore | null {
  if (!URL.canParse(url)) {
    return null;
  }
  const { hostname } = new URL(url);
  const store = Object.hasOwn(SIGNED_STORES, hostname) ? SIGNED_STORES[hostname] : undefined;
  return store && ALGORITHMS.every(({ field }) => store.keys[field].length > 0) ? store : null;
}

const listedVersionSchema = z.object({
  version: z.string(),
  counter: z.number().int(),
  files: z.record(z.string(), z.string().regex(/^[0-9a-f]{64}$/)),
  /** Set on a version that a deploy has replaced: when a Hub stops accepting it. */
  until: z.iso.datetime().optional(),
});

const signedListSchema = z.object({
  format: z.literal(1),
  environment: z.string(),
  issued_at: z.iso.datetime(),
  apps: z.record(z.string(), z.array(listedVersionSchema).min(1)),
});

export type ListedVersion = z.output<typeof listedVersionSchema>;
export type SignedList = z.output<typeof signedListSchema>;

const envelopeSchema = z.object({ list: z.string(), signatures: z.record(z.string(), z.string()) });

function verifies(algorithm: (typeof ALGORITHMS)[number], list: string, signature: string | undefined, publicKey: string): boolean {
  if (!signature || !new RegExp(`^[0-9a-f]{${algorithm.signatureBytes * 2}}$`).test(signature)) {
    return false;
  }
  const key = crypto.createPublicKey({ key: Buffer.from(algorithm.spkiPrefix + publicKey, 'hex'), format: 'der', type: 'spki' });
  return crypto.verify(null, Buffer.from(algorithm.prefix + list), key, Buffer.from(signature, 'hex'));
}

/** The list inside what Portal sent. Throws unless both signatures are by `store`'s keys and it is `store`'s list. */
export function openSignedList(envelope: unknown, store: SignedStore): SignedList {
  const parsed = envelopeSchema.safeParse(envelope);
  if (!parsed.success) {
    throw new Error('it is not a signed list');
  }
  const { list: text, signatures } = parsed.data;
  for (const algorithm of ALGORITHMS) {
    if (!store.keys[algorithm.field].some((key) => verifies(algorithm, text, signatures[algorithm.field], key))) {
      throw new Error(`its ${algorithm.name} signature is missing or not by a key this Hub trusts`);
    }
  }
  // Only now is it worth reading.
  const list = signedListSchema.parse(JSON.parse(text));
  if (list.environment !== store.environment) {
    throw new Error(`it is for ${list.environment}, not ${store.environment}`);
  }
  return list;
}

export function listedVersions(list: SignedList, slug: string): ListedVersion[] | null {
  return (Object.hasOwn(list.apps, slug) ? list.apps[slug] : undefined) ?? null;
}

/** An app's files as Portal passes them on: path below the app's folder, to Base64. */
const deployedFilesSchema = z.record(z.string(), z.string());

export type AppFilesVerdict =
  | { kind: 'signed'; version: ListedVersion; files: Map<string, Buffer> }
  /** Not one of Companion Intelligence's apps: an outside developer's, which nobody signs. */
  | { kind: 'outside' }
  | { kind: 'refused'; reason: string };

/**
 * Whether `deployed` is a version of `slug` that `list` still allows, whole and unchanged.
 *
 * `installed` is the signed version on this Hub, if any. An app that is in the list, or was installed
 * from it, is never taken for an outside one: otherwise Portal could drop an app's signature by
 * calling it someone else's. Nor is one with a name of ours that the list does not have (see
 * {@link isOutsideListingName}): the Hub trusts a few apps with more than others by that name, listed
 * or not, so Portal could otherwise serve its own files under it.
 */
export function checkAppFiles(
  list: SignedList,
  slug: string,
  deployed: unknown,
  { installed, now = new Date() }: { installed: { counter: number } | null; now?: Date },
): AppFilesVerdict {
  const versions = listedVersions(list, slug);
  if (!versions) {
    if (installed) {
      return { kind: 'refused', reason: 'the installed copy is signed, but the signed list no longer has this app' };
    }
    return isOutsideListingName(slug)
      ? { kind: 'outside' }
      : { kind: 'refused', reason: "its name is one of Companion Intelligence's own, but the signed list does not have it" };
  }

  const parsed = deployedFilesSchema.safeParse(deployed);
  if (!parsed.success) {
    return { kind: 'refused', reason: 'Portal sent no signed files for it' };
  }
  const files = new Map(Object.entries(parsed.data).map(([name, content]) => [name, Buffer.from(content, 'base64')]));
  const hashes = new Map([...files].map(([name, content]) => [name, crypto.createHash('sha256').update(content).digest('hex')]));

  const version = versions.find(
    ({ files: listed }) =>
      Object.keys(listed).length === hashes.size && [...hashes].every(([name, hash]) => Object.hasOwn(listed, name) && listed[name] === hash),
  );
  if (!version) {
    return { kind: 'refused', reason: 'its files are not the ones in the signed list' };
  }
  if (version.until && Date.parse(version.until) <= now.getTime()) {
    return { kind: 'refused', reason: `version ${version.version} was replaced and is allowed only until ${version.until}` };
  }
  if (installed && version.counter < installed.counter) {
    return { kind: 'refused', reason: `update number ${version.counter} is lower than the installed ${installed.counter}` };
  }
  return { kind: 'signed', version, files };
}
