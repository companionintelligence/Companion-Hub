/**
 * Which releases' `cihub` programs this build installs. The signatures themselves are checked in
 * packages/common/src/release/__tests__/signed-release.test.ts; this is what `cihub` does with the answer.
 */
import crypto from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { publicKeyHex } from '../../.github/scripts/sign-desktop-manifest.mjs';
import { RELEASE_SERVERS, type ReleaseServer } from '../../packages/common/src/release/signed-release.js';
import { newestSignedRelease, signedCihubSha256, signedRelease, trustedReleaseServers, UnsignedReleaseError } from '../lib/signed-cihub.js';

const SHA = 'a'.repeat(64);

function server(base: string) {
  const ed25519 = crypto.generateKeyPairSync('ed25519');
  const slhDsa = crypto.generateKeyPairSync('slh-dsa-sha2-128s');
  const trusted: ReleaseServer = {
    base,
    ed25519: [publicKeyHex(ed25519.privateKey)],
    slhDsa: [publicKeyHex(slhDsa.privateKey)],
  };
  const publish = (version: string, body: object) => {
    const manifest = Buffer.from(JSON.stringify({ version, platforms: {}, ...body }));
    const url = `${base}/v${version}/manifest.json`;
    const sign = (prefix: string, key: crypto.KeyObject) =>
      Buffer.from(crypto.sign(null, Buffer.concat([Buffer.from(prefix), manifest]), key).toString('hex'));
    return {
      [url]: manifest,
      [`${url}.sig`]: sign('companion-hub desktop update manifest v1\n', ed25519.privateKey),
      [`${url}.slh-dsa.sig`]: sign('companion-hub desktop update manifest slh-dsa-sha2-128s v1\n', slhDsa.privateKey),
    };
  };
  return { trusted, publish };
}

const production = server('https://dl.test');
const dev = server('https://dl-dev.test');
const files: Record<string, Buffer> = {
  ...production.publish('0.3.30', { cihub: { 'cihub-linux-x64': { sha256: SHA } } }),
  ...production.publish('0.3.28', {}),
  ...dev.publish('0.3.29-1', { cihub: { 'cihub-linux-x64': { sha256: SHA } } }),
};
const read = async (url: string) => files[url] ?? null;
const both = { servers: [production.trusted, dev.trusted], read };

describe('trustedReleaseServers', () => {
  it('takes only production releases in a production build, and dev ones too in any other', () => {
    expect(trustedReleaseServers('production')).toEqual([RELEASE_SERVERS.production]);
    for (const environment of ['dev', '', undefined]) {
      expect(trustedReleaseServers(environment)).toEqual([RELEASE_SERVERS.production, RELEASE_SERVERS.dev]);
    }
  });
});

describe('newestSignedRelease', () => {
  const latest = (body: string) => async (url: string) => (url === 'https://dl.test/latest.json' ? Buffer.from(body) : read(url));

  it('opens the signed manifest of the release that latest.json names', async () => {
    const release = await newestSignedRelease({ server: production.trusted, read: latest('{"version":"v0.3.30"}') });
    expect(release.version).toBe('0.3.30');
  });

  // latest.json is not signed, so what it says is only ever the name of a release.
  it('takes no release from a file that names none, or one that nobody signed', async () => {
    for (const body of ['<html>', '{}', 'null', '{"version":"../v0.3.30"}']) {
      await expect(newestSignedRelease({ server: production.trusted, read: latest(body) }), body).rejects.toThrow(/names no release/);
    }
    await expect(newestSignedRelease({ server: production.trusted, read })).rejects.toThrow(/names no release/);
    await expect(newestSignedRelease({ server: production.trusted, read: latest('{"version":"0.3.31"}') })).rejects.toBeInstanceOf(
      UnsignedReleaseError,
    );
  });
});

describe('signedCihubSha256', () => {
  it('finds the release on whichever trusted server has it', async () => {
    expect(signedCihubSha256(await signedRelease('v0.3.30', both), 'cihub-linux-x64')).toBe(SHA);
    expect(signedCihubSha256(await signedRelease('v0.3.29-1', both), 'cihub-linux-x64')).toBe(SHA);
    await expect(signedRelease('v0.3.29-1', { servers: [production.trusted], read })).rejects.toThrow(
      /v0\.3\.29-1 has no signed manifest at https:\/\/dl\.test\. It may still be being published/,
    );
  });

  it('refuses a release whose signed manifest does not name the program, as every one up to 0.3.28', async () => {
    const release = await signedRelease('v0.3.28', both);
    expect(() => signedCihubSha256(release, 'cihub-linux-x64')).toThrow(UnsignedReleaseError);
    expect(() => signedCihubSha256(release, 'cihub-linux-x64')).toThrow(
      /does not name cihub-linux-x64: that release is from before cihub was signed/,
    );
  });

  it("refuses a manifest by another server's keys, and does not go on to the next server", async () => {
    const servers = [{ ...production.trusted, ed25519: dev.trusted.ed25519 }, dev.trusted];
    await expect(signedRelease('v0.3.30', { servers, read })).rejects.toBeInstanceOf(UnsignedReleaseError);
  });
});
