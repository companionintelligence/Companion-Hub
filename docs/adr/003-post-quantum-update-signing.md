# ADR 003: A post-quantum signature on desktop app updates

## Status

Accepted (2026-12-17): SLH-DSA-SHA2-128s. Companion Hub's part is built; Memory Desktop's follows.

## Context

Two desktop apps update themselves the same way:

- **Companion Hub desktop**, from this repo ([`update_signature.rs`](../../packages/desktop/src-tauri/src/update_signature.rs), [DESKTOP-RELEASE-SIGNING.md](../DESKTOP-RELEASE-SIGNING.md)).
- **Memory Desktop**, from CI-Server (`frontend/apps/desktop/src-tauri/src/update_signature.rs`, `frontend/apps/desktop/SELF-UPDATE.md`). Its updater is a copy of this one, with keys of its own and its own message prefix, so a manifest signed for one app never verifies in the other.

Each app installs an update only from a `manifest.json` signed by a key it carries. The manifest names each installer and its SHA-256. Memory Desktop's also names the server images it pulls, so its signature decides which containers run as well. The download server is not trusted, so that signature is what stands between whoever can write to the bucket and code running on every desktop. On Linux it is the only check; on macOS and Windows the platform's code signature is a second one, for the installer only.

Both signatures are Ed25519. Two things changed in December 2026:

- Mozilla said it understands there has been "a substantial advance in classical cryptanalysis of at least one widely deployed public-key cryptosystem", without naming it. Classical means it needs no quantum computer. Browsers are dropping P-256 certificate authorities by 2027-03-15, and Mozilla is considering moving its own components off Curve25519.
- NSA told national security systems to move to post-quantum cryptography "immediately". Its December 2 advisory names re-signing firmware and software as one of six priorities, because a signing key built into installed software is the hardest thing to change later.

Nothing public says Ed25519 is broken. But the update keys are the most valuable keys these projects have, and replacing it takes a release cycle plus the time installs take to update. So the second key should be in place before it is needed.

Two other facts shape the design:

- A new trusted key reaches an install only through an update that the old key signed. Any install that has not taken that release still trusts Ed25519 alone.
- The signing jobs cannot make post-quantum signatures today. Companion Hub's `sign-manifest` runs the runner's default Node; Memory Desktop's `update-manifest` sets up Node 22. Node 22 and OpenSSL 3.0 cannot; Node 26 (OpenSSL 3.5) can.

## Decision

Each point applies to both apps. Where a name differs, Memory Desktop's is given after Companion Hub's.

1. **Sign every manifest twice, and require both.** Ed25519 as today, plus **SLH-DSA-SHA2-128s** (FIPS 205). An app that knows the second key accepts a manifest only if **both** signatures verify. Forging an update then takes breaking both algorithms or stealing both keys. Either signature alone is refused, so an attacker cannot strip the new one.
2. **Keep `manifest.json.sig` as it is.** Installs from before this change read only that file. The new signature goes beside it as `manifest.json.slh-dsa.sig`: 7,856 bytes, written as hex like the first.
3. **Sign a message of its own.** SLH-DSA signs `companion-hub desktop update manifest slh-dsa-sha2-128s v1\n` (Memory Desktop: `companion-memory desktop update manifest slh-dsa-sha2-128s v1\n`) followed by the manifest's exact bytes, with an empty context. No signature is valid as any other: not across algorithms, and not across the two apps.
4. **Keys per app and per environment, as today.** Four new key pairs: production and dev for each app. Each `update_signature.rs` gets `PRODUCTION_UPDATE_KEYS_SLH_DSA` and `DEV_UPDATE_KEYS_SLH_DSA` (32-byte public keys, hex). The private keys are secrets beside the Ed25519 ones: `DESKTOP_UPDATE_SIGNING_KEY_SLH_DSA` on each of this repo's `<environment>-update-signing` Environments, and `MEMORY_DESKTOP_UPDATE_SIGNING_KEY_SLH_DSA` / `MEMORY_DESKTOP_UPDATE_SIGNING_KEY_SLH_DSA_DEV` in CI-Server's. The apps never share a key.
5. **Same guards as Ed25519.** Every build job fails if a list for its environment is empty. Each repo's `sign-desktop-manifest.mjs` refuses a key that is not listed, checks each signature against the listed public key before anything is uploaded, and fails if either secret is missing.
6. **Both signing jobs use Node 26**, set up with `actions/setup-node`. So do the CI tests that make an SLH-DSA signature; on older Node they fail rather than skip.
7. **Verify in Rust with RustCrypto's `slh-dsa` crate.** It is pure Rust, so nothing changes in the Windows, macOS or Linux builds. In each repo, a test vector made by the release script is checked by the Rust tests, as `matches_the_release_workflow_signer` does for Ed25519 in Companion Hub today.
8. **Build it once, the same way in both apps.** The verifier and the signing script are already copies of each other, and stay that way: same file names, same checks, same tests, different prefixes and keys. Companion Hub's change goes first; Memory Desktop's copies it, as it did with the updater.

### Why SLH-DSA and not ML-DSA

Both are NIST standards, and both work here: on 2026-12-17 a signature made by Node 26 verified with RustCrypto's `slh-dsa` 0.2 and `ml-dsa` 0.1, and a changed message was refused by each.

| | SLH-DSA-SHA2-128s | ML-DSA-65 |
|---|---|---|
| Security rests on | SHA-256 only | Module lattices |
| Public key | 32 bytes | 1,952 bytes |
| Signature | 7,856 bytes | 3,309 bytes |
| Signing time (Node 26, this machine) | about 0.2 s | about 1 ms |

Each update key signs a few manifests a month and is checked once per update, so size and signing speed do not matter here. What matters is how likely the algorithm is to fail during the key's life. SLH-DSA depends only on the hash function, which the manifest already depends on for its installer hashes. Lattices are newer, and new lattice cryptanalysis was published in November 2026. NSA's CNSA 2.0 also picks hash-based signatures for software and firmware signing.

This is a choice for update keys, not for every key. Where something is signed often and the signature travels with every request, as with login tokens, ML-DSA's faster signing and smaller signatures win: an SLH-DSA signature in a token would exceed common 8 KB header limits. Where a public key is itself an identifier, SLH-DSA's 32-byte key wins. Each use needs its own decision.

### Rollout

Each app rolls out on its own release schedule; neither waits for the other.

1. **Make the keys.** On a trusted machine with Node 26, generate the four SLH-DSA key pairs, store each private key as its secret, keep an offline backup, and delete the local copies, as for Ed25519.
2. **Release N** of an app ships a build that lists its SLH-DSA keys and requires both signatures. The same run signs N's manifest with both keys.
3. **Installs older than N** update to N on Ed25519 alone, as they do today. From then on they require both.
4. **Rotating either key** follows the existing procedure, list by list: add the new public key beside the old one, release, switch the secret, and remove the old key a release later.

### What this does not cover

- **The first install.** Someone downloading an app from the website for the first time is protected by the platform's code signature on macOS and Windows, and by nothing on Linux. This change protects updates after that.
- **The platform signatures.** Apple Developer ID and Microsoft Authenticode are classical. Their post-quantum plans are Apple's and Microsoft's to make.
- **The download connection.** `dl.ci.computer` is served by Cloudflare, which already uses post-quantum key exchange. That protects privacy in transit, not the release's authenticity, which the manifest signature provides.
- **`cihub` self-update and Hub image updates.** Neither checked a publisher signature when this was decided. They trusted GitHub and GHCR over TLS. [ADR 006](006-signed-catalog-and-install.md) closes that, with the manifest that this decision signs. Memory Desktop's server images are not in this gap: its signed manifest names them.

## Consequences

- Each release uploads about 16 KB more: the 7,856-byte signature, written as hex.
- One more secret per signing environment, in each repo. The two keys of an app sit in the same Environment, so a theft of that Environment's secrets gets both. The second signature protects against an algorithm break, not against key theft. Separate Environments with separate reviewers would cover theft too, at the cost of a second approval for every release.
- Installs that never take release N stay on Ed25519 alone for updates. That is unavoidable: the new key can only arrive through an update.
- If SLH-DSA is ever found broken, it can be dropped in a later release with Ed25519 still checked. The same holds the other way round.

## Tests

In each repo:

- Rust: accepts a manifest with both valid signatures, and refuses Ed25519 alone, SLH-DSA alone, the two signature files swapped, a signature over a changed manifest, a malformed or truncated signature, and a build with an empty list.
- Rust: the release script's test vector verifies.
- Script: refuses an unlisted key, a missing secret, and a key of the wrong type, for each algorithm.
- Workflow guard: a build fails when an SLH-DSA list is empty.
- End to end: a dev release on `dl-dev.ci.computer` (Memory Desktop: `dl-dev.ci.computer/memory`), and a dev build that updates from it, then refuses the same manifest with either signature removed.
- Across apps: each app refuses a manifest signed for the other, with both signatures present.

## Alternatives considered

- **ML-DSA-65 or ML-DSA-87 instead of SLH-DSA.** Smaller signatures and fast signing, but resting on lattices. Neither advantage matters for this key.
- **LMS or XMSS** (stateful hash-based signatures, which NSA prefers for firmware). The signer must never reuse a one-time key, so its state would have to survive across GitHub Actions runs. One mistake there allows forgery. SLH-DSA has no state.
- **Accept either signature.** Easier to roll out, but an attacker who breaks one algorithm just uses that one. Rejected.
- **Replace Ed25519.** Gains nothing over keeping both, and the post-quantum algorithms have less history in deployment. Rejected for now.

## Related

- [DESKTOP-RELEASE-SIGNING.md](../DESKTOP-RELEASE-SIGNING.md)
- [`update_signature.rs`](../../packages/desktop/src-tauri/src/update_signature.rs), [`sign-desktop-manifest.mjs`](../../.github/scripts/sign-desktop-manifest.mjs)
- CI-Server: `frontend/apps/desktop/src-tauri/src/update_signature.rs`, `scripts/release/sign-desktop-manifest.mjs`, `frontend/apps/desktop/SELF-UPDATE.md`
- Mozilla, [post-quantum transition](https://blog.mozilla.org/en/mozilla/post-quantum-transition/) (2026-12-03)
- NIST FIPS 205 (SLH-DSA) and FIPS 204 (ML-DSA)
