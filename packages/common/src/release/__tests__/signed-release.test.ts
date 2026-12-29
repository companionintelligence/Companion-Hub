import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { slh_dsa_sha2_128s } from '@noble/post-quantum/slh-dsa.js';
import { describe, expect, it } from 'vitest';
import { openSignedRelease, readSignedRelease, RELEASE_SERVERS, type ReleaseServer } from '../signed-release.js';

/** dl.ci.computer's own files for 0.3.27. Not named .json, or the commit hook would reformat what was signed. */
const fixture = (suffix: string) => fs.readFileSync(path.join(import.meta.dirname, `fixtures/v0.3.27-manifest.signed${suffix}`));

const ed25519 = crypto.generateKeyPairSync('ed25519');
const slhDsa = slh_dsa_sha2_128s.keygen();
const server: ReleaseServer = {
  base: 'https://dl.test',
  ed25519: [ed25519.publicKey.export({ format: 'der', type: 'spki' }).subarray(-32).toString('hex')],
  slhDsa: [Buffer.from(slhDsa.publicKey).toString('hex')],
};

const SHA = 'a'.repeat(64);
const DIGEST = `sha256:${'b'.repeat(64)}`;
const RELEASE = {
  version: '0.3.28',
  platforms: {},
  cihub: { 'cihub-linux-x64': { url: 'https://x', size: 1, sha256: SHA } },
  image: { repository: 'ghcr.io/companionintelligence/ci-hub', digest: DIGEST },
};

function signed(body: unknown) {
  const manifest = Buffer.from(JSON.stringify(body));
  return {
    manifest,
    ed25519: crypto
      .sign(null, Buffer.concat([Buffer.from('companion-hub desktop update manifest v1\n'), manifest]), ed25519.privateKey)
      .toString('hex'),
    slhDsa: Buffer.from(
      slh_dsa_sha2_128s.sign(
        Buffer.concat([Buffer.from('companion-hub desktop update manifest slh-dsa-sha2-128s v1\n'), manifest]),
        slhDsa.secretKey,
      ),
    ).toString('hex'),
  };
}

const good = signed(RELEASE);

/** A download server that holds these files at `version`, and nothing else. */
const serving =
  (files: { manifest?: Buffer; ed25519?: string; slhDsa?: string }, version = '0.3.28') =>
  async (url: string) => {
    const at = `https://dl.test/v${version}/manifest.json`;
    const file = { [at]: files.manifest, [`${at}.sig`]: files.ed25519, [`${at}.slh-dsa.sig`]: files.slhDsa }[url];
    return file === undefined ? null : Buffer.from(file);
  };

describe('openSignedRelease', () => {
  it('opens a release that was really published, with the production keys only', () => {
    const signatures = { ed25519: fixture('.sig').toString(), slhDsa: fixture('.slh-dsa.sig').toString() };

    // 0.3.27 is from before `cihub` and the image were listed.
    expect(openSignedRelease(fixture(''), signatures, RELEASE_SERVERS.production)).toEqual({ version: '0.3.27', cihub: new Map(), image: null });
    expect(() => openSignedRelease(fixture(''), signatures, RELEASE_SERVERS.dev)).toThrow(/Ed25519 signature is missing or not by/);
  });

  it('names the cihub programs and the image', () => {
    expect(openSignedRelease(good.manifest, good, server)).toEqual({
      version: '0.3.28',
      cihub: new Map([['cihub-linux-x64', SHA]]),
      image: RELEASE.image,
    });
  });

  it('refuses a changed manifest, and either signature alone, malformed, or in the place of the other', () => {
    const changed = Buffer.from(good.manifest.toString().replace(DIGEST, `sha256:${'c'.repeat(64)}`));
    expect(() => openSignedRelease(changed, good, server)).toThrow(/signature/);
    expect(() => openSignedRelease(good.manifest, { ...good, slhDsa: '' }, server)).toThrow(/SLH-DSA signature/);
    expect(() => openSignedRelease(good.manifest, { ...good, ed25519: '' }, server)).toThrow(/Ed25519 signature/);
    expect(() => openSignedRelease(good.manifest, { ...good, slhDsa: `${good.slhDsa.slice(0, -2)}zz` }, server)).toThrow(/SLH-DSA signature/);
    expect(() => openSignedRelease(good.manifest, { ed25519: good.slhDsa, slhDsa: good.ed25519 }, server)).toThrow(/signature/);
  });

  it('refuses everything when a key list is empty', () => {
    expect(() => openSignedRelease(good.manifest, good, { ...server, slhDsa: [] })).toThrow(/SLH-DSA signature/);
    expect(() => openSignedRelease(good.manifest, good, { ...server, ed25519: [] })).toThrow(/Ed25519 signature/);
  });

  it('refuses a signed manifest whose image or cihub entry pins nothing', () => {
    const tagged = signed({ ...RELEASE, image: { repository: 'ghcr.io/companionintelligence/ci-hub', digest: 'latest' } });
    expect(() => openSignedRelease(tagged.manifest, tagged, server)).toThrow(/no Hub image by digest/);
    const unhashed = signed({ ...RELEASE, cihub: { 'cihub-linux-x64': { url: 'https://x' } } });
    expect(() => openSignedRelease(unhashed.manifest, unhashed, server)).toThrow(/no SHA-256 for cihub-linux-x64/);
  });
});

describe('readSignedRelease', () => {
  it('reads the three files, for a version with or without its v', async () => {
    expect((await readSignedRelease('0.3.28', server, serving(good)))?.image?.digest).toBe(DIGEST);
    expect((await readSignedRelease('v0.3.28', server, serving(good)))?.version).toBe('0.3.28');
  });

  it('is null when the server has no such release, and refuses one without its signatures', async () => {
    expect(await readSignedRelease('0.3.28', server, serving({}))).toBeNull();
    await expect(readSignedRelease('0.3.28', server, serving({ manifest: good.manifest }))).rejects.toThrow(
      /manifest of release 0\.3\.28 was refused: its Ed25519 signature/,
    );
  });

  it("refuses another release's manifest, though it is genuine", async () => {
    await expect(readSignedRelease('0.3.29', server, serving(good, '0.3.29'))).rejects.toThrow(/0\.3\.29 was refused: it is for 0\.3\.28/);
  });
});
