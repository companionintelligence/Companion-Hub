#!/usr/bin/env node
// Make a desktop update signing key: a private key file for a GitHub secret, and the public key to
// list in packages/desktop/src-tauri/src/update_signature.rs. Run it on a trusted machine; see
// docs/DESKTOP-RELEASE-SIGNING.md.
//
// Usage: new-desktop-update-key.mjs <ed25519|slh-dsa> <production|dev> <out.pem>
// SLH-DSA needs Node 26 or newer.
import crypto from 'node:crypto';
import fs from 'node:fs';
import { ALGORITHMS, publicKeyHex } from './sign-desktop-manifest.mjs';

const TYPES = { ed25519: 'ed25519', 'slh-dsa': 'slh-dsa-sha2-128s' };
const [type, environment, out] = process.argv.slice(2);
const algorithm = ALGORITHMS.find(({ keyType }) => keyType === TYPES[type]);
if (!algorithm || !['production', 'dev'].includes(environment) || !out) {
  console.error('usage: new-desktop-update-key.mjs <ed25519|slh-dsa> <production|dev> <out.pem>');
  process.exit(1);
}
let privateKey;
try {
  ({ privateKey } = crypto.generateKeyPairSync(algorithm.keyType));
} catch (error) {
  console.error(`Node ${process.version} cannot make ${algorithm.name} keys (${error.message}). Use Node 26 or newer.`);
  process.exit(1);
}
try {
  // `wx`: never overwrite a key file that is already there.
  fs.writeFileSync(out, privateKey.export({ format: 'pem', type: 'pkcs8' }), { mode: 0o600, flag: 'wx' });
} catch (error) {
  console.error(error.code === 'EEXIST' ? `${out} already exists; it was left as it is.` : error.message);
  process.exit(1);
}
console.log(`Wrote the ${environment} ${algorithm.name} private key to ${out}.`);
console.log(`  1. Store its whole contents as the secret ${algorithm.secret} on the '${environment}-update-signing' GitHub Environment.`);
console.log(`  2. Add this public key to ${algorithm.lists[environment]} in update_signature.rs:`);
console.log(`     ${publicKeyHex(privateKey)}`);
console.log('  3. Keep an offline backup of the file, then delete it here.');
