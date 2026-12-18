#!/usr/bin/env node
// Sign a desktop release's manifest.json twice, writing manifest.json.sig and
// manifest.json.slh-dsa.sig beside it.
//
// The desktop app downloads an installer only from a manifest its pinned keys signed, and it needs
// both signatures (packages/desktop/src-tauri/src/update_signature.rs,
// docs/adr/003-post-quantum-update-signing.md):
//   - Ed25519 over 'companion-hub desktop update manifest v1\n' followed by the manifest's exact
//     bytes, written as 128 hex characters.
//   - SLH-DSA-SHA2-128s, empty context, over
//     'companion-hub desktop update manifest slh-dsa-sha2-128s v1\n' followed by the manifest's
//     exact bytes, written as 15,712 hex characters.
//
// Refuses to sign with a key that file does not list for the environment: the binaries of this
// release were built from the same source, so they would refuse the manifest, and every desktop on
// the release would be stuck on it. Writes neither file unless both signatures verify.
//
// Usage: sign-desktop-manifest.mjs <manifest.json> <production|dev> [update_signature.rs]
// Env:   DESKTOP_UPDATE_SIGNING_KEY: the Ed25519 private key, PKCS#8 PEM
//        (`openssl genpkey -algorithm ed25519`).
//        DESKTOP_UPDATE_SIGNING_KEY_SLH_DSA: the SLH-DSA-SHA2-128s private key, PKCS#8 PEM
//        (docs/DESKTOP-RELEASE-SIGNING.md says how to make one).
// Needs Node 26 or newer: older Node cannot make SLH-DSA signatures.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** The two signatures, in the order the app checks them. */
export const ALGORITHMS = [
  {
    name: 'Ed25519',
    keyType: 'ed25519',
    secret: 'DESKTOP_UPDATE_SIGNING_KEY',
    lists: { production: 'PRODUCTION_UPDATE_KEYS', dev: 'DEV_UPDATE_KEYS' },
    prefix: 'companion-hub desktop update manifest v1\n',
    suffix: '.sig',
    spkiPrefix: '302a300506032b6570032100',
  },
  {
    name: 'SLH-DSA-SHA2-128s',
    keyType: 'slh-dsa-sha2-128s',
    secret: 'DESKTOP_UPDATE_SIGNING_KEY_SLH_DSA',
    lists: { production: 'PRODUCTION_UPDATE_KEYS_SLH_DSA', dev: 'DEV_UPDATE_KEYS_SLH_DSA' },
    prefix: 'companion-hub desktop update manifest slh-dsa-sha2-128s v1\n',
    suffix: '.slh-dsa.sig',
    spkiPrefix: '3030300b0609608648016503040314032100',
  },
];
const DEFAULT_KEYS_FILE = path.join(path.dirname(fileURLToPath(import.meta.url)), '../../packages/desktop/src-tauri/src/update_signature.rs');

function fail(message) {
  console.error(`::error::${message}`);
  process.exit(1);
}

/** The hex keys `update_signature.rs` lists in `constName`. */
export function listedKeys(source, constName) {
  const match = source.match(new RegExp(`const ${constName}:\\s*&\\[&str\\]\\s*=\\s*&\\[([^\\]]*)\\];`));
  if (!match) throw new Error(`${constName} not found in update_signature.rs`);
  return [...match[1].matchAll(/"([0-9a-fA-F]{64})"/g)].map(([, key]) => key.toLowerCase());
}

/** The signing key's public half, as the 64 hex characters update_signature.rs lists. Both
 * algorithms' public keys are 32 bytes, at the end of the SPKI encoding. */
export function publicKeyHex(privateKey) {
  const der = crypto.createPublicKey(privateKey).export({ format: 'der', type: 'spki' });
  return der.subarray(der.length - 32).toString('hex');
}

function algorithmFor(key) {
  const algorithm = ALGORITHMS.find(({ keyType }) => keyType === key.asymmetricKeyType);
  if (!algorithm) throw new Error(`no update signature uses ${key.asymmetricKeyType} keys`);
  return algorithm;
}

/** The signature `privateKey` makes over `manifest`, as hex. The prefix follows the key's type. */
export function signManifest(manifest, privateKey) {
  const message = Buffer.concat([Buffer.from(algorithmFor(privateKey).prefix), manifest]);
  return crypto.sign(null, message, privateKey).toString('hex');
}

/** Whether `signatureHex` is the signature of the listed public key `publicHex` over `manifest`. */
export function verifyManifest(manifest, signatureHex, publicHex, algorithm) {
  const publicKey = crypto.createPublicKey({
    key: Buffer.concat([Buffer.from(algorithm.spkiPrefix, 'hex'), Buffer.from(publicHex, 'hex')]),
    format: 'der',
    type: 'spki',
  });
  const message = Buffer.concat([Buffer.from(algorithm.prefix), manifest]);
  return crypto.verify(null, message, publicKey, Buffer.from(signatureHex, 'hex'));
}

function canSignSlhDsa() {
  try {
    crypto.generateKeyPairSync('slh-dsa-sha2-128s');
    return true;
  } catch {
    return false;
  }
}

function main() {
  const [manifestPath, environment, keysFile = DEFAULT_KEYS_FILE] = process.argv.slice(2);
  if (!manifestPath || !['production', 'dev'].includes(environment)) {
    fail('usage: sign-desktop-manifest.mjs <manifest.json> <production|dev> [update_signature.rs]');
  }
  if (!canSignSlhDsa()) {
    fail(`Node ${process.version} cannot make SLH-DSA signatures. Sign with Node 26 or newer.`);
  }
  const source = fs.readFileSync(keysFile, 'utf8');
  const manifest = fs.readFileSync(manifestPath);
  const signed = [];
  for (const algorithm of ALGORITHMS) {
    const { name, keyType, secret, lists, suffix } = algorithm;
    const pem = process.env[secret];
    if (!pem?.trim()) {
      fail(
        `${secret} is not set on the '${environment}-update-signing' GitHub Environment. ` +
          'Desktop apps install no update without both signatures; see docs/DESKTOP-RELEASE-SIGNING.md.',
      );
    }
    let privateKey;
    try {
      privateKey = crypto.createPrivateKey(pem);
    } catch (error) {
      fail(`${secret} is not a PEM private key: ${error.message}`);
    }
    if (privateKey.asymmetricKeyType !== keyType) {
      fail(`${secret} is an ${privateKey.asymmetricKeyType} key; it must be ${name}.`);
    }

    const publicHex = publicKeyHex(privateKey);
    const list = lists[environment];
    if (!listedKeys(source, list).includes(publicHex)) {
      fail(
        `The ${environment} ${name} signing key (public key ${publicHex}) is not in ${list} in ` +
          "update_signature.rs, so this release's own binaries would refuse its manifest. Add the key there first.",
      );
    }
    const signature = signManifest(manifest, privateKey);
    // Checked as the app checks it, against the listed public key, before anything is written.
    if (!verifyManifest(manifest, signature, publicHex, algorithm)) {
      fail(`The manifest's ${name} signature did not verify against its own public key.`);
    }
    signed.push({ name, publicHex, file: `${manifestPath}${suffix}`, signature });
  }
  for (const { name, publicHex, file, signature } of signed) {
    fs.writeFileSync(file, `${signature}\n`);
    console.log(`Signed ${manifestPath} with the ${environment} ${name} key ${publicHex}: ${file}`);
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  main();
}
