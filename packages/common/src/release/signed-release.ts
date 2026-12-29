/**
 * A Hub release's signed manifest: the installers, the `cihub` programs, `install.sh` and the Hub image
 * that Companion Intelligence published, each with its SHA-256.
 *
 * GitHub, GHCR and the download server pass these files on. None of them holds a signing key, so what
 * they hand out counts only when this manifest names it (docs/adr/006-signed-catalog-and-install.md).
 * `.github/scripts/sign-desktop-manifest.mjs` makes the two signatures. The desktop app checks them in
 * `update_signature.rs`, and the Hub and `cihub` check them here.
 *
 * SLH-DSA is checked with @noble/post-quantum, not node:crypto: the standalone `cihub` runs on Bun,
 * whose node:crypto cannot read an SLH-DSA key.
 */
import crypto from 'node:crypto';
import { slh_dsa_sha2_128s } from '@noble/post-quantum/slh-dsa.js';

export type ReleaseServer = {
  base: string;
  /** Public keys, in hex. Two are listed while a key is being replaced. */
  ed25519: readonly string[];
  slhDsa: readonly string[];
};

/** The keys are the ones in `update_signature.rs`; `desktop-update-manifest.test.ts` holds the two lists together. */
export const RELEASE_SERVERS: Record<'production' | 'dev', ReleaseServer> = {
  production: {
    base: 'https://dl.ci.computer',
    ed25519: ['b5a7554340560b4efc30dfcc0135d93d029bec3c1f12e360537ee711c771ed50'],
    slhDsa: ['d8dd3479eb3ae8fcaa973a6c0bd2b85156efb8bca4e19bfd0245d73089a73b31'],
  },
  dev: {
    base: 'https://dl-dev.ci.computer',
    ed25519: ['1834daee641c654d834e1433089222e1f4d8a21093a3be8a865d650007c737e2'],
    slhDsa: ['4848cf8f788ddc1dd326188ca5d8b0576a31f0517d907bdc8e44199a904fd7a7'],
  },
};

const ED25519_PREFIX = 'companion-hub desktop update manifest v1\n';
const SLH_DSA_PREFIX = 'companion-hub desktop update manifest slh-dsa-sha2-128s v1\n';
const ED25519_SPKI_PREFIX = '302a300506032b6570032100';

export type SignedRelease = {
  version: string;
  /** SHA-256 of each `cihub` program, by its release file name (`cihub-linux-x64`). Empty in a release from before they were listed. */
  cihub: ReadonlyMap<string, string>;
  /** `ghcr.io/…/ci-hub@sha256:…`. Null in a release from before it was listed. */
  image: { repository: string; digest: string } | null;
};

function signatureBytes(file: string, bytes: number): Buffer | null {
  const hex = file.trim();
  return hex.length === bytes * 2 && /^[0-9a-f]+$/i.test(hex) ? Buffer.from(hex, 'hex') : null;
}

/** Throws unless `manifest` carries both signatures, each by one of `server`'s keys. Either one alone is refused. */
function requireBothSignatures(manifest: Uint8Array, ed25519File: string, slhDsaFile: string, server: ReleaseServer): void {
  const ed25519 = signatureBytes(ed25519File, 64);
  const ed25519Message = Buffer.concat([Buffer.from(ED25519_PREFIX), manifest]);
  const ed25519Ok =
    ed25519 !== null &&
    server.ed25519.some((key) =>
      crypto.verify(
        null,
        ed25519Message,
        crypto.createPublicKey({ key: Buffer.from(ED25519_SPKI_PREFIX + key, 'hex'), format: 'der', type: 'spki' }),
        ed25519,
      ),
    );
  const slhDsa = signatureBytes(slhDsaFile, 7856);
  const slhDsaMessage = Buffer.concat([Buffer.from(SLH_DSA_PREFIX), manifest]);
  const slhDsaOk = slhDsa !== null && server.slhDsa.some((key) => slh_dsa_sha2_128s.verify(slhDsa, slhDsaMessage, Buffer.from(key, 'hex')));
  if (!ed25519Ok || !slhDsaOk) {
    throw new Error(`its ${ed25519Ok ? 'SLH-DSA' : 'Ed25519'} signature is missing or not by Companion Intelligence`);
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

/** What a manifest that carries both signatures says. Throws when it doesn't carry them, or can't be read. */
export function openSignedRelease(manifest: Uint8Array, signatures: { ed25519: string; slhDsa: string }, server: ReleaseServer): SignedRelease {
  requireBothSignatures(manifest, signatures.ed25519, signatures.slhDsa, server);
  const body: unknown = JSON.parse(Buffer.from(manifest).toString('utf8'));
  if (!isRecord(body) || typeof body.version !== 'string') {
    throw new Error('it names no version');
  }

  const cihub = new Map<string, string>();
  for (const [name, file] of Object.entries(isRecord(body.cihub) ? body.cihub : {})) {
    if (!isRecord(file) || typeof file.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(file.sha256)) {
      throw new Error(`it has no SHA-256 for ${name}`);
    }
    cihub.set(name, file.sha256);
  }

  let image: SignedRelease['image'] = null;
  if (body.image !== undefined) {
    const { repository, digest } = isRecord(body.image) ? body.image : {};
    if (typeof repository !== 'string' || typeof digest !== 'string' || !/^sha256:[0-9a-f]{64}$/.test(digest)) {
      throw new Error('it names no Hub image by digest');
    }
    image = { repository, digest };
  }
  return { version: body.version, cihub, image };
}

/**
 * The signed manifest of `version` on `server`, or null when the server has none: the release does not
 * exist, or is still being published. The manifest goes up after everything it names.
 *
 * `read` answers with a file's bytes, null for a 404, and throws for anything else.
 */
export async function readSignedRelease(
  version: string,
  server: ReleaseServer,
  read: (url: string) => Promise<Uint8Array | null>,
): Promise<SignedRelease | null> {
  const bare = version.replace(/^v/i, '');
  const url = `${server.base}/v${bare}/manifest.json`;
  const [manifest, ed25519, slhDsa] = await Promise.all([read(url), read(`${url}.sig`), read(`${url}.slh-dsa.sig`)]);
  if (manifest === null) {
    return null;
  }
  const text = (file: Uint8Array | null) => (file === null ? '' : Buffer.from(file).toString('utf8'));
  let release: SignedRelease;
  try {
    release = openSignedRelease(manifest, { ed25519: text(ed25519), slhDsa: text(slhDsa) }, server);
  } catch (error) {
    throw new Error(`The manifest of release ${bare} was refused: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }
  // A manifest that is genuine but another release's would bring back an older version.
  if (release.version !== bare) {
    throw new Error(`The manifest of release ${bare} was refused: it is for ${release.version}`);
  }
  return release;
}
