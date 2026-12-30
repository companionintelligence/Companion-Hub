/**
 * The desktop update manifest: built from the release artifacts, signed by two keys the app pins
 * (Ed25519 and SLH-DSA), and uploaded as it was signed. The app refuses anything else
 * (update_signature.rs), so a slip in any of the three leaves every desktop on its release.
 *
 * Making an SLH-DSA signature needs Node 26 or newer. On older Node the tests that make one are
 * skipped, except where CI_REQUIRE_SLH_DSA is set, as CI does.
 */
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ALGORITHMS, listedKeys, publicKeyHex, signManifest } from '../../.github/scripts/sign-desktop-manifest.mjs';
import { openSignedRelease, RELEASE_SERVERS } from '../../packages/common/src/release/signed-release.js';

const repoRoot = path.resolve(import.meta.dirname, '../..');
const BUILD = path.join(repoRoot, '.github/scripts/build-desktop-manifest.mjs');
const SIGN = path.join(repoRoot, '.github/scripts/sign-desktop-manifest.mjs');
const UPLOAD = path.join(repoRoot, '.github/scripts/upload-desktop-r2.sh');
const KEYS_FILE = path.join(repoRoot, 'packages/desktop/src-tauri/src/update_signature.rs');
const PREFIX = 'companion-hub desktop update manifest v1\n';
const SLH_DSA_PREFIX = 'companion-hub desktop update manifest slh-dsa-sha2-128s v1\n';
/** The SLH-DSA test vector, a signature `signManifest` made; update_signature.rs checks it too. */
const SLH_DSA_VECTOR = path.join(repoRoot, 'packages/desktop/src-tauri/testdata/update-manifest-vector.slh-dsa.sig');
const IMAGE = { repository: 'ghcr.io/companionintelligence/ci-hub', digest: `sha256:${'d'.repeat(64)}` };
const VECTOR_MANIFEST = '{"version":"0.3.14","platforms":{}}';

const canSignSlhDsa = (() => {
  try {
    crypto.generateKeyPairSync('slh-dsa-sha2-128s');
    return true;
  } catch {
    return false;
  }
})();

/** The SLH-DSA test key update_signature.rs's `test_key` derives from seeds 7, 8 and 9: its secret
 * key is those three 16-byte seeds and the public root. */
const SLH_DSA_TEST_SECRET = `${'07'.repeat(16)}${'08'.repeat(16)}${'09'.repeat(16)}44edf54d899bbbe92b1f041eb358f860`;
const SLH_DSA_TEST_PUBLIC = `${'09'.repeat(16)}44edf54d899bbbe92b1f041eb358f860`;

function slhDsaTestKey() {
  return crypto.createPrivateKey({
    key: Buffer.concat([Buffer.from('3052020100300b06096086480165030403140440', 'hex'), Buffer.from(SLH_DSA_TEST_SECRET, 'hex')]),
    format: 'der',
    type: 'pkcs8',
  });
}

function slhDsaKey() {
  return crypto.generateKeyPairSync('slh-dsa-sha2-128s').privateKey;
}

function verifySlhDsa(manifest: Buffer, signatureHex: string, publicHex: string) {
  const publicKey = crypto.createPublicKey({
    key: Buffer.concat([Buffer.from('3030300b0609608648016503040314032100', 'hex'), Buffer.from(publicHex, 'hex')]),
    format: 'der',
    type: 'spki',
  });
  return crypto.verify(null, Buffer.concat([Buffer.from(SLH_DSA_PREFIX), manifest]), publicKey, Buffer.from(signatureHex, 'hex'));
}

const pem = (key: crypto.KeyObject) => key.export({ format: 'pem', type: 'pkcs8' }).toString();

/** An Ed25519 key from a 32-byte seed, as the Rust tests make theirs. */
function seededKey(seedByte: number) {
  const pkcs8 = Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), Buffer.alloc(32, seedByte)]);
  return crypto.createPrivateKey({ key: pkcs8, format: 'der', type: 'pkcs8' });
}

function verify(manifest: Buffer, signatureHex: string, publicHex: string) {
  const publicKey = crypto.createPublicKey({
    key: Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), Buffer.from(publicHex, 'hex')]),
    format: 'der',
    type: 'spki',
  });
  return crypto.verify(null, Buffer.concat([Buffer.from(PREFIX), manifest]), publicKey, Buffer.from(signatureHex, 'hex'));
}

let dir: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'desktop-manifest-'));
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

function writeArtifact(relative: string, contents: string) {
  const file = path.join(dir, 'artifacts', relative);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, contents);
  return crypto.createHash('sha256').update(contents).digest('hex');
}

function runBuild(env: Record<string, string> = {}) {
  return spawnSync('node', [BUILD, path.join(dir, 'artifacts'), path.join(dir, 'manifest.json')], {
    env: {
      ...process.env,
      RELEASE_TAG: 'v0.3.14',
      DOWNLOAD_BASE_URL: 'https://dl.ci.computer/',
      HUB_IMAGE_REPO: IMAGE.repository,
      HUB_IMAGE_DIGEST: IMAGE.digest,
      DATE: '2026-11-18T00:00:00Z',
      ...env,
    },
    encoding: 'utf8',
  });
}

function buildManifest() {
  const result = runBuild();
  expect(result.status, result.stderr).toBe(0);
  return path.join(dir, 'manifest.json');
}

/** update_signature.rs with `ed25519` and `slhDsa` as the only production keys. */
function keysFileListing(ed25519: string, slhDsa: string) {
  const file = path.join(dir, 'update_signature.rs');
  fs.writeFileSync(
    file,
    `pub(crate) const PRODUCTION_UPDATE_KEYS: &[&str] = &[\n    "${ed25519}",\n];\npub(crate) const DEV_UPDATE_KEYS: &[&str] = &[];\n` +
      `pub(crate) const PRODUCTION_UPDATE_KEYS_SLH_DSA: &[&str] = &["${slhDsa}"];\npub(crate) const DEV_UPDATE_KEYS_SLH_DSA: &[&str] = &[];\n`,
  );
  return file;
}

function sign(manifest: string, environment: string, keysFile: string, keys: { ed25519?: string; slhDsa?: string }) {
  return spawnSync(process.execPath, [SIGN, manifest, environment, keysFile], {
    env: { ...process.env, DESKTOP_UPDATE_SIGNING_KEY: keys.ed25519 ?? '', DESKTOP_UPDATE_SIGNING_KEY_SLH_DSA: keys.slhDsa ?? '' },
    encoding: 'utf8',
  });
}

describe('build-desktop-manifest.mjs', () => {
  it("lists each installer's URL, size and SHA-256, Windows at its space-free name", () => {
    const deb = writeArtifact('release-x86_64-unknown-linux-gnu/Companion Hub_0.3.14_amd64.deb', 'deb bytes');
    const msi = writeArtifact('release-x86_64-pc-windows-msvc/Companion Hub_0.3.14_x64_en-US.msi', 'msi bytes');

    const manifest = JSON.parse(fs.readFileSync(buildManifest(), 'utf8'));

    expect(manifest).toMatchObject({ version: '0.3.14', date: '2026-11-18T00:00:00Z' });
    expect(manifest.platforms['linux-x86_64'].deb).toEqual({
      url: 'https://dl.ci.computer/v0.3.14/linux/deb/x64/Companion%20Hub_0.3.14_amd64.deb',
      size: 9,
      sha256: deb,
    });
    expect(manifest.platforms['windows-x86_64'].msi).toEqual({
      url: 'https://dl.ci.computer/v0.3.14/windows/x64/Companion.Hub_0.3.14_x64_en-US.msi',
      size: 9,
      sha256: msi,
    });
    expect(manifest.image).toEqual(IMAGE);
    expect(manifest.cihub).toEqual({});
    // No Linux programs, so there is nothing for an install script to install.
    expect(fs.existsSync(path.join(dir, 'install.sh'))).toBe(false);
  });

  it('lists every cihub program, and writes the install script of this release', () => {
    const x64 = writeArtifact('release-x86_64-unknown-linux-gnu/cihub-linux-x64', 'x64 program');
    const arm64 = writeArtifact('release-aarch64-unknown-linux-gnu/cihub-linux-arm64', 'arm64 program');
    writeArtifact('release-x86_64-pc-windows-msvc/cihub-windows-x64.exe', 'windows program');

    const manifest = JSON.parse(fs.readFileSync(buildManifest(), 'utf8'));

    expect(Object.keys(manifest.cihub).sort()).toEqual(['cihub-linux-arm64', 'cihub-linux-x64', 'cihub-windows-x64.exe']);
    expect(manifest.cihub['cihub-linux-x64']).toEqual({
      url: 'https://github.com/companionintelligence/Companion-Hub/releases/download/v0.3.14/cihub-linux-x64',
      size: 11,
      sha256: x64,
    });
    // The program is not an installer.
    expect(manifest.platforms['windows-x86_64']).toBeUndefined();
    const script = fs.readFileSync(path.join(dir, 'install.sh'), 'utf8');
    expect(script).toContain('\nRELEASE_TAG="v0.3.14"\nDOWNLOAD_BASE_URL="https://dl.ci.computer"\n');
    expect(script).toContain(`\nCIHUB_LINUX_X64_SHA256="${x64}"\nCIHUB_LINUX_ARM64_SHA256="${arm64}"\n`);
    expect(manifest.install_script).toEqual({
      url: 'https://dl.ci.computer/v0.3.14/install.sh',
      size: Buffer.byteLength(script),
      sha256: crypto.createHash('sha256').update(script).digest('hex'),
    });
  });

  it('refuses to describe a release without its image by digest, as when the image job reports none', () => {
    writeArtifact('release-x86_64-unknown-linux-gnu/hub.deb', 'deb bytes');
    for (const env of [{ HUB_IMAGE_DIGEST: '' }, { HUB_IMAGE_DIGEST: 'latest' }, { HUB_IMAGE_REPO: '' }] as Record<string, string>[]) {
      const result = runBuild(env);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain('must name the Hub image by digest');
    }
    expect(fs.existsSync(path.join(dir, 'manifest.json'))).toBe(false);
  });
});

describe('sign-desktop-manifest.mjs on this Node', () => {
  it('can make an SLH-DSA signature where CI requires it', () => {
    if (process.env.CI_REQUIRE_SLH_DSA) {
      expect(canSignSlhDsa, `Node ${process.version} cannot make SLH-DSA signatures`).toBe(true);
    }
  });

  it('refuses to sign on a Node that cannot make SLH-DSA signatures', () => {
    if (canSignSlhDsa) return;
    writeArtifact('release-x86_64-unknown-linux-gnu/hub.deb', 'deb bytes');
    const result = sign(buildManifest(), 'production', keysFileListing('a'.repeat(64), 'b'.repeat(64)), {});
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('Sign with Node 26 or newer');
  });
});

describe.runIf(canSignSlhDsa)('sign-desktop-manifest.mjs', () => {
  /** A manifest, the two keys it is signed with, and an update_signature.rs that lists them. */
  function setUp() {
    writeArtifact('release-x86_64-unknown-linux-gnu/hub.deb', 'deb bytes');
    const manifest = buildManifest();
    const ed25519 = seededKey(1);
    const slhDsa = slhDsaTestKey();
    const keysFile = keysFileListing(publicKeyHex(ed25519), publicKeyHex(slhDsa));
    return { manifest, ed25519, slhDsa, keysFile, pems: { ed25519: pem(ed25519), slhDsa: pem(slhDsa) } };
  }

  it('signs with both keys update_signature.rs lists, as the app verifies them', () => {
    const { manifest, ed25519, slhDsa, keysFile, pems } = setUp();

    const result = sign(manifest, 'production', keysFile, pems);

    expect(result.status, result.stderr).toBe(0);
    const bytes = fs.readFileSync(manifest);
    const signature = fs.readFileSync(`${manifest}.sig`, 'utf8');
    expect(signature).toMatch(/^[0-9a-f]{128}\n$/);
    expect(verify(bytes, signature.trim(), publicKeyHex(ed25519))).toBe(true);
    const slhDsaSignature = fs.readFileSync(`${manifest}.slh-dsa.sig`, 'utf8');
    expect(slhDsaSignature).toMatch(/^[0-9a-f]{15712}\n$/);
    expect(verifySlhDsa(bytes, slhDsaSignature.trim(), publicKeyHex(slhDsa))).toBe(true);
    // The Hub and cihub check it with code of their own.
    const server = { base: '', ed25519: [publicKeyHex(ed25519)], slhDsa: [publicKeyHex(slhDsa)] };
    expect(openSignedRelease(bytes, { ed25519: signature, slhDsa: slhDsaSignature }, server)).toEqual({
      version: '0.3.14',
      cihub: new Map(),
      image: IMAGE,
    });
    // Neither is valid as the other's message.
    expect(verify(bytes, slhDsaSignature.trim(), publicKeyHex(ed25519))).toBe(false);
  });

  it("refuses a key the environment's list lacks, for either signature, and writes neither file", () => {
    const { manifest, keysFile, pems } = setUp();

    // Another key, and the production keys used for dev.
    for (const [environment, keys] of [
      ['production', { ...pems, ed25519: pem(seededKey(2)) }],
      ['production', { ...pems, slhDsa: pem(slhDsaKey()) }],
      ['dev', pems],
    ] as const) {
      const result = sign(manifest, environment, keysFile, keys);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain('is not in');
    }
    expect(fs.existsSync(`${manifest}.sig`)).toBe(false);
    expect(fs.existsSync(`${manifest}.slh-dsa.sig`)).toBe(false);
  });

  it('refuses to run without both keys, or with a key of the wrong type', () => {
    const { manifest, keysFile, pems } = setUp();

    expect(sign(manifest, 'production', keysFile, { slhDsa: pems.slhDsa }).stderr).toContain('DESKTOP_UPDATE_SIGNING_KEY is not set');
    expect(sign(manifest, 'production', keysFile, { ed25519: pems.ed25519 }).stderr).toContain('DESKTOP_UPDATE_SIGNING_KEY_SLH_DSA is not set');
    const { privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const ec = sign(manifest, 'production', keysFile, { ...pems, ed25519: pem(privateKey) });
    expect(ec.status).toBe(1);
    expect(ec.stderr).toContain('must be Ed25519');
    // The two keys each in the other's secret.
    const swapped = sign(manifest, 'production', keysFile, { ed25519: pems.slhDsa, slhDsa: pems.ed25519 });
    expect(swapped.status).toBe(1);
    expect(swapped.stderr).toContain('must be Ed25519');
    const mlDsa = sign(manifest, 'production', keysFile, { ...pems, slhDsa: pem(crypto.generateKeyPairSync('ml-dsa-65').privateKey) });
    expect(mlDsa.stderr).toContain('must be SLH-DSA-SHA2-128s');
    expect(fs.existsSync(`${manifest}.sig`)).toBe(false);
  });

  it('makes the SLH-DSA signature the Rust tests check (update_signature.rs, matches_the_release_workflow_signer)', () => {
    const key = slhDsaTestKey();
    expect(publicKeyHex(key)).toBe(SLH_DSA_TEST_PUBLIC);
    const manifest = Buffer.from(VECTOR_MANIFEST);
    // SLH-DSA signing is randomized, so the vector is one signature this signer made, not the only one.
    expect(verifySlhDsa(manifest, signManifest(manifest, key), SLH_DSA_TEST_PUBLIC)).toBe(true);
    expect(verifySlhDsa(manifest, fs.readFileSync(SLH_DSA_VECTOR, 'utf8').trim(), SLH_DSA_TEST_PUBLIC)).toBe(true);
  });
});

describe('sign-desktop-manifest.mjs key lists and the Ed25519 vector', () => {
  it('makes the Ed25519 signature the Rust tests check (update_signature.rs, matches_the_release_workflow_signer)', () => {
    const key = seededKey(7);
    expect(publicKeyHex(key)).toBe('ea4a6c63e29c520abef5507b132ec5f9954776aebebe7b92421eea691446d22c');
    expect(signManifest(Buffer.from(VECTOR_MANIFEST), key)).toBe(
      '14247a3a3e967fd14ed154b28a750a59f48f2aa80332a87b17c3751298b220e05038e6c87e358473d94017bc28b088dda8bb1cfc5dc8147af1ca5bc7cf31e60c',
    );
  });

  it('reads all four key lists from the real update_signature.rs, one key in each', () => {
    const source = fs.readFileSync(KEYS_FILE, 'utf8');
    for (const { lists } of ALGORITHMS) {
      for (const list of Object.values(lists)) {
        expect(listedKeys(source, list), list).toHaveLength(1);
      }
    }
  });

  it('gives the Hub and cihub the same keys as the desktop app', () => {
    const source = fs.readFileSync(KEYS_FILE, 'utf8');
    for (const environment of ['production', 'dev'] as const) {
      const [ed25519, slhDsa] = ALGORITHMS.map(({ lists }) => listedKeys(source, lists[environment]));
      expect(RELEASE_SERVERS[environment]).toMatchObject({ ed25519, slhDsa });
    }
  });

  it('reads a list rustfmt has wrapped onto several lines, or with several keys, and not a longer name', () => {
    const [a, b] = ['a'.repeat(64), 'B'.repeat(64)];
    const wrapped = `pub(crate) const PRODUCTION_UPDATE_KEYS: &[&str] =\n    &["${a}"];\n`;
    expect(listedKeys(wrapped, 'PRODUCTION_UPDATE_KEYS')).toEqual([a]);
    const several = `pub(crate) const DEV_UPDATE_KEYS: &[&str] = &[\n    "${a}",\n    "${b}",\n];\n`;
    expect(listedKeys(several, 'DEV_UPDATE_KEYS')).toEqual([a, b.toLowerCase()]);
    // PRODUCTION_UPDATE_KEYS must not read the SLH-DSA list that starts with the same name.
    const onlySlhDsa = `pub(crate) const PRODUCTION_UPDATE_KEYS_SLH_DSA: &[&str] = &["${a}"];\n`;
    expect(() => listedKeys(onlySlhDsa, 'PRODUCTION_UPDATE_KEYS')).toThrow('not found');
  });
});

describe('upload-desktop-r2.sh', () => {
  const TOKEN = 'cf-test-token-value';
  const TOKEN_ID = '0123456789abcdef0123456789abcdef';

  /**
   * Runs the upload with an `aws` that records what it would put and a `curl` that answers
   * tokens/verify, and returns the R2 paths plus the credentials and endpoint `aws` was handed.
   */
  function upload(env: Record<string, string> = {}, verifyStatus = 'active') {
    const bin = path.join(dir, 'bin');
    const log = path.join(dir, 'aws.log');
    const creds = path.join(dir, 'aws.creds');
    fs.mkdirSync(bin, { recursive: true });
    fs.rmSync(log, { force: true });
    fs.rmSync(creds, { force: true });
    fs.writeFileSync(
      path.join(bin, 'aws'),
      `#!/bin/sh
for a in "$@"; do case "$a" in s3://*) echo "\${a#s3://}" >> "${log}";; esac; done
prev=""; for a in "$@"; do [ "$prev" = "--endpoint-url" ] && ep="$a"; prev="$a"; done
echo "$AWS_ACCESS_KEY_ID $AWS_SECRET_ACCESS_KEY $AWS_DEFAULT_REGION $ep" > "${creds}"
`,
      { mode: 0o755 },
    );
    fs.writeFileSync(
      path.join(bin, 'curl'),
      `#!/bin/sh
case "$*" in *"Bearer ${TOKEN}"*"/accounts/acct123/tokens/verify"*) ;; *) exit 22;; esac
echo '{"success":true,"result":{"id":"${TOKEN_ID}","status":"${verifyStatus}"}}'
`,
      { mode: 0o755 },
    );
    const result = spawnSync('bash', [UPLOAD], {
      cwd: dir,
      env: {
        ...process.env,
        PATH: `${bin}:${process.env.PATH}`,
        R2_BUCKET: 'dl-dev',
        DOWNLOAD_BASE_URL: 'https://dl-dev.ci.computer',
        RELEASE_TAG: 'v0.3.14',
        MANIFEST_DIR: dir,
        CLOUDFLARE_API_TOKEN: TOKEN,
        CLOUDFLARE_ACCOUNT_ID: 'acct123',
        R2_ACCESS_KEY_ID: '',
        R2_SECRET_ACCESS_KEY: '',
        ...env,
      },
      encoding: 'utf8',
    });
    const paths = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n') : [];
    const [keyId, secret, region, endpoint] = fs.existsSync(creds) ? fs.readFileSync(creds, 'utf8').trim().split(' ') : [];
    return { result, paths, keyId, secret, region, endpoint };
  }

  it('uploads the signed manifest as it is, its signatures before it', () => {
    writeArtifact('release-x86_64-unknown-linux-gnu/hub.deb', 'deb bytes');
    const manifest = buildManifest();
    fs.writeFileSync(`${manifest}.sig`, `${'ab'.repeat(64)}\n`);
    fs.writeFileSync(`${manifest}.slh-dsa.sig`, `${'ab'.repeat(7856)}\n`);

    const { result, paths } = upload();

    expect(result.status, result.stderr).toBe(0);
    const signatureAt = paths.indexOf('dl-dev/v0.3.14/manifest.json.sig');
    expect(signatureAt).toBeGreaterThan(-1);
    const slhDsaAt = paths.indexOf('dl-dev/v0.3.14/manifest.json.slh-dsa.sig');
    expect(slhDsaAt).toBeGreaterThan(-1);
    expect(paths.indexOf('dl-dev/v0.3.14/manifest.json')).toBeGreaterThan(Math.max(signatureAt, slhDsaAt));
    expect(paths.at(-1)).toBe('dl-dev/latest.json');
  });

  it('uploads nothing without a signature, or when the manifest names a file not being uploaded', () => {
    writeArtifact('release-x86_64-unknown-linux-gnu/hub.deb', 'deb bytes');
    const manifest = buildManifest();

    const unsigned = upload();
    expect(unsigned.result.status).toBe(1);
    expect(unsigned.result.stdout + unsigned.result.stderr).toContain('unsigned manifest');
    expect(unsigned.paths).toEqual([]);

    fs.writeFileSync(`${manifest}.sig`, `${'ab'.repeat(64)}\n`);
    const ed25519Only = upload();
    expect(ed25519Only.result.status).toBe(1);
    expect(ed25519Only.result.stdout + ed25519Only.result.stderr).toContain('need both signatures');
    expect(ed25519Only.paths).toEqual([]);

    fs.writeFileSync(`${manifest}.sig`, `${'ab'.repeat(64)}\n`);
    fs.writeFileSync(`${manifest}.slh-dsa.sig`, `${'ab'.repeat(7856)}\n`);
    writeArtifact('release-x86_64-unknown-linux-gnu/hub.deb', 'different bytes');
    const mismatched = upload();
    expect(mismatched.result.status).toBe(1);
    expect(mismatched.result.stderr).toContain('not among the artifacts');
    expect(mismatched.paths).toEqual([]);
  });

  it('uploads install.sh for its release and as the newest one, and refuses one the manifest does not name', () => {
    writeArtifact('release-x86_64-unknown-linux-gnu/cihub-linux-x64', 'x64 program');
    const manifest = buildManifest();
    fs.writeFileSync(`${manifest}.sig`, `${'ab'.repeat(64)}\n`);
    fs.writeFileSync(`${manifest}.slh-dsa.sig`, `${'ab'.repeat(7856)}\n`);

    const { result, paths } = upload();
    expect(result.status, result.stderr).toBe(0);
    expect(paths).toContain('dl-dev/v0.3.14/install.sh');
    expect(paths.slice(-2)).toEqual(['dl-dev/install.sh', 'dl-dev/latest.json']);

    // A production run without every platform leaves the newest release as it is.
    const partial = upload({ R2_BUCKET: 'dl-prod' });
    expect(partial.paths).toContain('dl-prod/v0.3.14/install.sh');
    expect(partial.paths).not.toContain('dl-prod/install.sh');

    fs.appendFileSync(path.join(dir, 'install.sh'), 'echo changed\n');
    const changed = upload();
    expect(changed.result.status).toBe(1);
    expect(changed.result.stderr).toContain('names install.sh');
    expect(changed.paths).toEqual([]);
  });

  it("writes through R2's S3 endpoint with the token's S3 credentials, its secret masked", () => {
    writeArtifact('release-x86_64-unknown-linux-gnu/hub.deb', 'deb bytes');
    const manifest = buildManifest();
    fs.writeFileSync(`${manifest}.sig`, `${'ab'.repeat(64)}\n`);
    fs.writeFileSync(`${manifest}.slh-dsa.sig`, `${'ab'.repeat(7856)}\n`);

    const { result, keyId, secret, region, endpoint } = upload();

    expect(result.status, result.stderr).toBe(0);
    const derived = crypto.createHash('sha256').update(TOKEN).digest('hex');
    expect(keyId).toBe(TOKEN_ID);
    expect(secret).toBe(derived);
    expect(region).toBe('auto');
    expect(endpoint).toBe('https://acct123.r2.cloudflarestorage.com');
    expect(result.stdout).toContain(`::add-mask::${derived}`);
  });

  it('uses R2_ACCESS_KEY_ID and R2_SECRET_ACCESS_KEY as they are when both are set', () => {
    writeArtifact('release-x86_64-unknown-linux-gnu/hub.deb', 'deb bytes');
    const manifest = buildManifest();
    fs.writeFileSync(`${manifest}.sig`, `${'ab'.repeat(64)}\n`);
    fs.writeFileSync(`${manifest}.slh-dsa.sig`, `${'ab'.repeat(7856)}\n`);

    const { result, keyId, secret } = upload({
      CLOUDFLARE_API_TOKEN: '',
      R2_ACCESS_KEY_ID: 'explicit-id',
      R2_SECRET_ACCESS_KEY: 'explicit-secret',
    });

    expect(result.status, result.stderr).toBe(0);
    expect(keyId).toBe('explicit-id');
    expect(secret).toBe('explicit-secret');
  });

  it('uploads nothing when Cloudflare rejects the token or reports it inactive', () => {
    writeArtifact('release-x86_64-unknown-linux-gnu/hub.deb', 'deb bytes');
    const manifest = buildManifest();
    fs.writeFileSync(`${manifest}.sig`, `${'ab'.repeat(64)}\n`);
    fs.writeFileSync(`${manifest}.slh-dsa.sig`, `${'ab'.repeat(7856)}\n`);

    const rejected = upload({ CLOUDFLARE_API_TOKEN: 'some-other-token' });
    expect(rejected.result.status).toBe(1);
    expect(rejected.result.stdout).toContain('tokens/verify failed');
    expect(rejected.paths).toEqual([]);

    const expired = upload({}, 'expired');
    expect(expired.result.status).toBe(1);
    expect(expired.result.stdout).toContain('not active');
    expect(expired.paths).toEqual([]);
  });
});
