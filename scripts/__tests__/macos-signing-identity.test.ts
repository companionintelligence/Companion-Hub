/**
 * Desktop Release signs the macOS build with the identity macos-signing-identity.sh picks. The
 * script runs here against a stub `security` and made-up certificates, with the real openssl.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const repoRoot = path.resolve(import.meta.dirname, '../..');
const script = path.join(repoRoot, '.github/scripts/macos-signing-identity.sh');
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-signing-identity-'));
afterAll(() => fs.rmSync(scratch, { recursive: true, force: true }));

const developerId = 'Developer ID Application: Example Holder (ABCDE12345)';
const development = 'Apple Development: someone@example.com (ZZZZZ99999)';
const pems: Record<string, string> = {};

function openssl(args: string[]) {
  const result = spawnSync('openssl', args, { cwd: scratch, encoding: 'utf8' });
  expect(result.status, result.stderr).toBe(0);
}

/** A leaf certificate whose issuer has the given OU, as Apple's two Developer ID authorities do. */
function certificate(label: string, issuerUnit: string) {
  openssl([
    'req',
    '-x509',
    '-newkey',
    'rsa:2048',
    '-nodes',
    '-keyout',
    `${label}-ca.key`,
    '-out',
    `${label}-ca.pem`,
    '-days',
    '2',
    '-subj',
    `/CN=Developer ID Certification Authority/OU=${issuerUnit}/O=Apple Inc./C=US`,
  ]);
  openssl([
    'req',
    '-newkey',
    'rsa:2048',
    '-nodes',
    '-keyout',
    `${label}.key`,
    '-out',
    `${label}.csr`,
    '-subj',
    `/CN=${developerId}/OU=ABCDE12345/O=Example Holder/C=US`,
  ]);
  openssl([
    'x509',
    '-req',
    '-in',
    `${label}.csr`,
    '-CA',
    `${label}-ca.pem`,
    '-CAkey',
    `${label}-ca.key`,
    '-CAcreateserial',
    '-out',
    `${label}.pem`,
    '-days',
    '2',
  ]);
  return path.join(scratch, `${label}.pem`);
}

beforeAll(() => {
  pems.g2 = certificate('g2', 'G2');
  pems.old = certificate('old', 'Apple Certification Authority');
  const bin = path.join(scratch, 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(
    path.join(bin, 'security'),
    [
      '#!/bin/sh',
      'case "$1" in',
      '  find-identity) cat "$STUB_LISTING" ;;',
      '  find-certificate) [ -n "$STUB_PEM" ] && cat "$STUB_PEM" ;;',
      '  *) exit 2 ;;',
      'esac',
      '',
    ].join('\n'),
    { mode: 0o755 },
  );
});

function listing(identities: string[]) {
  const lines = identities.map((name, i) => `  ${i + 1}) ${String(i + 1).repeat(40)} "${name}"`);
  return [...lines, `     ${identities.length} valid identities found`, ''].join('\n');
}

let counter = 0;
function run(options: { identities: string[]; pem?: string; secret?: string }) {
  const dir = path.join(scratch, `run-${counter++}`);
  fs.mkdirSync(dir);
  const listingFile = path.join(dir, 'listing');
  const githubEnv = path.join(dir, 'github-env');
  fs.writeFileSync(listingFile, listing(options.identities));
  fs.writeFileSync(githubEnv, '');
  const result = spawnSync('/bin/bash', [script, path.join(dir, 'keychain')], {
    encoding: 'utf8',
    env: {
      PATH: `${path.join(scratch, 'bin')}${path.delimiter}${process.env.PATH}`,
      GITHUB_ENV: githubEnv,
      STUB_LISTING: listingFile,
      STUB_PEM: options.pem ?? '',
      APPLE_SIGNING_IDENTITY_SECRET: options.secret ?? '',
    },
  });
  return { status: result.status, out: result.stdout + result.stderr, env: fs.readFileSync(githubEnv, 'utf8') };
}

describe('macos-signing-identity.sh', () => {
  it('prefers a Developer ID identity and masks every identity and holder before naming one', () => {
    const result = run({ identities: [development, developerId], pem: pems.g2 });
    expect(result.status, result.out).toBe(0);
    expect(result.env).toBe(`APPLE_SIGNING_IDENTITY=${developerId}\n`);
    const used = result.out.indexOf('Using Apple signing identity:');
    expect(used).toBeGreaterThan(-1);
    for (const masked of [developerId, development, 'Example Holder', 'someone@example.com']) {
      const mask = result.out.indexOf(`::add-mask::${masked}\n`);
      expect(mask, masked).toBeGreaterThan(-1);
      expect(mask, masked).toBeLessThan(used);
    }
    expect(result.out).toContain("comes from Apple's G2 Developer ID authority");
    expect(result.out).not.toContain('::warning::');
  });

  it('warns, and still signs, with a certificate from the old authority', () => {
    const result = run({ identities: [developerId], pem: pems.old });
    expect(result.status, result.out).toBe(0);
    expect(result.env).toBe(`APPLE_SIGNING_IDENTITY=${developerId}\n`);
    expect(result.out).toMatch(/::warning::The signing certificate was not issued by Apple's G2 Developer ID authority.*2027-02-01/);
  });

  it('uses the identity the secret names when the keychain holds it', () => {
    const result = run({ identities: [developerId, development], secret: development });
    expect(result.status, result.out).toBe(0);
    expect(result.env).toBe(`APPLE_SIGNING_IDENTITY=${development}\n`);
    expect(result.out).toContain('not a Developer ID Application certificate');
  });

  it('falls back to the Developer ID identity when the secret names none in the keychain', () => {
    const result = run({ identities: [development, developerId], secret: 'Developer ID Application: Gone (QQQQQ00000)', pem: pems.g2 });
    expect(result.status, result.out).toBe(0);
    expect(result.out).toContain('::warning::APPLE_SIGNING_IDENTITY secret does not match any imported identity');
    expect(result.env).toBe(`APPLE_SIGNING_IDENTITY=${developerId}\n`);
  });

  it('keeps signing when the certificate cannot be read', () => {
    const result = run({ identities: [developerId] });
    expect(result.status, result.out).toBe(0);
    expect(result.out).toContain('the Developer ID G2 check did not run');
  });

  it('fails on a keychain with no identity, printing only the count', () => {
    const result = run({ identities: [] });
    expect(result.status).toBe(1);
    expect(result.out).toContain('::error::No codesigning identities found');
    expect(result.out).toContain('0 valid identities found');
    expect(result.env).toBe('');
  });
});

describe('desktop-release.yml macOS signing', () => {
  const workflow = fs.readFileSync(path.join(repoRoot, '.github/workflows/desktop-release.yml'), 'utf8');

  it('takes the identity from the script, which masks it', () => {
    expect(workflow).toContain('bash .github/scripts/macos-signing-identity.sh "${APPLE_KEYCHAIN_PATH:-$RUNNER_TEMP/app-signing.keychain-db}"');
    expect(workflow).not.toContain('find-identity');
  });

  it('keeps the key listing that set-key-partition-list prints out of the public log', () => {
    expect(workflow).toMatch(/security set-key-partition-list [^\n]* >\/dev\/null\n/);
  });
});
