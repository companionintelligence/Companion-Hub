# ADR 005: Post-quantum keys for Hubs and Memories that trust each other

## Status

Accepted (2026-12-21). Rollout steps 1 (the Hub pool, #2815), 2 (Memory peers, CI-Server #3989) and 3 (the push change, CI-Server #3990, and #2816 here) are merged. Step 4 deletes the unused code in both apps. Decided with it: both signatures are required (decision 1), and existing pairings and links are made again rather than upgraded (decision 4).

Covers Companion Hub (this repo) and Companion Memory (CI-Server). ADR 003 covered update signing, and ADR 004 covered Portal's login tokens and found that the credentials an appliance issues itself need no change. This ADR covers what is left: the key pairs two appliances use to trust each other.

## Context

A quantum computer that can run Shor's algorithm breaks every key pair below. It breaks them in two different ways, and the difference sets the order of the work:

- **Key agreement** (encryption): traffic recorded today can be decrypted once such a computer exists. Waiting is the risk.
- **Signatures**: a signature can only be forged once such a computer exists. Old signatures are not at risk. But a key that is pinned today has to still be trusted on that day, and changing a pinned key needs both sides to take part. The cheapest time to change one is before anyone has pinned it.

Both apps were checked on 2026-12-21: Hub `dev` 6bc75c31a and Memory `main` 5965f623c.

### Live key agreement: transport only, already hybrid

No live feature in either app does key agreement of its own, except Web Push (below). Everything travels over TLS or the tailnet, and both already use a hybrid post-quantum key exchange:

- **Node's TLS, measured on 2026-12-21** against `hub.ci.computer`. Memory (Node 26.15, OpenSSL 3.5.10) negotiated `X25519MLKEM768` by default. The Hub (Node 22.21.1, OpenSSL 3.5.4) connects when `X25519MLKEM768` is the only group it is allowed. Its default connection reports the same as that forced one: Node 22 gives no name for that group, while a classical X25519 connection is reported as X25519. A Hub image built on a Node 22 older than the OpenSSL 3.5 update would not have it.
- **Cloudflare's edge** negotiates the same hybrid.
- **The tailnet** (Hub pool traffic, and most Memory access) uses Tailscale's post-quantum key exchange from 1.106.

**Web Push** is the exception. Memory's reminders (`WebPushService`), and apps the Hub creates VAPID keys for (`generate_vapid_keys`), encrypt each payload with ECDH P-256 (RFC 8291), and sign with ES256 (RFC 8292). Browsers and push services accept nothing else. Memory's payload carries the reminder's title and body, so a recording of push traffic would show them once P-256 falls.

### Live signatures

1. **Hub pool** (on by default; `hubPoolEnabled` is opt-out). Every request one Hub sends another in its pool is signed with Ed25519: pairing, `/capabilities`, and forwarded inference (`/local/*`). The header is `X-Hub-Pool-Signature: v1.ed25519.<signature>` (`hub-pool-peer-auth.ts`). The key is made the first time the pool needs it, kept encrypted in `hub_pool_identity`, and pinned by each peer in `hub_pool_peer.peer_public_key`. That table has no algorithm column. Pairing is vouched for by a 6-digit PIN or TLS to the MagicDNS name. `rotate()` breaks every existing pairing.
2. **Memory peer links** (on with the `ask` feature, once people link Companions). Each person has an Ed25519 identity key (`PeerIdentityService`, `ci.peer_identity_keys`), named by its `did:key`. It signs:
   - every peer request, with RFC 9421 HTTP Message Signatures, `alg` fixed to `ed25519` (`httpSignature.ts`; `peers.requireHttpSignature` is true by default);
   - the identity proof (`GET /agent/v1/identity/<did:key>?challenge=`);
   - key-rotation notices. The request is signed by the old key and the proof inside it by the new one, so a link never moves to a key its holder cannot sign with.

   The other box pins the key in `ci.peer_links`. Invite codes (`cmi1.`, at most 2,000 characters) carry the `did:key`, and safety codes hash both people's `did:key`s.
3. **Memory's box key** (`peers.signingKeyJwk`, empty by default): legacy box-level peer signing and Trust Tasks proofs (`eddsa-jcs-2022`). Live only where an admin sets it.

### Off by default, or unused

- **Memory:** DIDComm (`didcomm.messaging`: X25519/P-256 ECDH-ES and ECDH-1PU, Ed25519 JWS; keys made in memory, never stored), PWS (`pws.storage`), VTC credentials (`vtc.credentials`), Trust Tasks (`trust.tasks`), Local.Pub discovery (`peers.localPubEnabled`). IdentiKey (`auth.identikey`) already signs hybrid with ML-DSA-44/65/87.
- **Hub:** sign-in with a DID (`CI_HUB_DID_AUTH`; Ed25519 `did:key`, with a security review still open in `TODO.md`), the KERI module (frozen, `FROZEN.md`).
- **Unused:** Memory's `common/crypto/capabilityToken.ts` (Ed25519 chained tokens: exported, never called), and the Hub's offline entitlement tokens (`portal-client.service.ts`: Ed25519, no caller outside the file).

No phone, desktop or browser app holds a key pair of its own. Device credentials are random secrets in the OS keychain or Android Keystore (AES), which ADR 004 already settled.

### Libraries

Both apps already pin `@noble/post-quantum` 0.8.0 and use its ML-DSA-65 (`portal-ml-dsa.ts` in the Hub; `portalMlDsa.ts` and `identikey/crypto/mlDsa.ts` in Memory). Node 22 has no ML-DSA. Node 24.7 and later have it in `node:crypto`, so once the Hub moves to Node 24 or 26 (planned), both apps can sign and verify with Node itself, and the noble code becomes a fallback or goes. Nothing in this ADR depends on that: noble works on every version either app runs. The package also has ML-KEM and SLH-DSA, unused so far.

### Why now

There are no installs of either app outside development (2026-11-23), so no pool pairing and no peer link has to be carried over. Each link made from now on pins a key for years. Changing the format now costs a re-pair on a dev Hub. Changing it later costs a coordinated upgrade across every pair of boxes.

## Decision

### 1. Identity keys sign with Ed25519 and ML-DSA-65, and both are required

A Hub's pool key and a person's peer identity key become a **key set**: one Ed25519 key and one ML-DSA-65 key (RFC 9964). Everything they sign carries both signatures, and a verifier refuses a message unless both verify.

- **Why both, when ADR 004 used ML-DSA-65 alone:** a Portal token lives an hour, and Portal can switch algorithms on its own whenever it likes. An identity key is pinned by someone else for years, and changing it needs the other side. If a flaw is found in ML-DSA, a key that also needs Ed25519 is no weaker than today's. ADR 003 chose both for the same reason.
- **Why ML-DSA-65 and not SLH-DSA:** these keys sign every request, including forwarded inference. SLH-DSA signs far more slowly, and its signatures are 7.8 kB at the smallest level. ML-DSA-65 adds 3,309 bytes per signature and about 1.9 kB per pinned public key, which is acceptable for requests between two servers.
- **Private keys** are stored as their seeds: 32 bytes for each, encrypted as today (`AUTH_FIELD_ENCRYPTION_KEY` in Memory, `EncryptionService` in the Hub).

### 2. A key set is named by a hash, not by its key

A `did:key` for ML-DSA-65 would be about 2.7 kB, longer than an invite code may be, and its multicodec is only provisional. So a key set is named by a hash of both public keys:

- **Memory:** a new key id, `ck1:<base64url SHA-256 of the key set>`, beside `did:key` and `did:keri:D…` in `selfCertifyingKeyId.ts`. The hashed bytes are the algorithm names and public keys, length-prefixed, in a fixed order.
- **Invite codes and safety codes** carry and hash that id, so both stay short. The public keys themselves come from the identity proof, which already exists and proves possession. A box pins the keys only once their hash matches the id it was given.
- **Hub pool:** pairing already exchanges keys directly, so it stores the key set as it is (see 3).

### 3. Wire formats get a new version, and the old one is refused

- **Hub pool:** `X-Hub-Pool-Signature: v2.ed25519+ml-dsa-65.<ed25519 signature>.<ml-dsa signature>`, over the same signed text with a new preamble (`ci-hub-pool-v2`). Changes:
  - `hub_pool_peer` gains an algorithm column and the ML-DSA public key.
  - `hub_pool_identity.algorithm` becomes `ed25519+ml-dsa-65`.
  - A v2 Hub signs and accepts v2 only.
- **Memory peers:** each request carries two RFC 9421 signatures, labelled `sig-ed` with `alg="ed25519"` and `sig-pq` with `alg="ml-dsa-65"`, over the same covered components. RFC 9421 allows several signatures on one message. It has no registered ML-DSA algorithm, but its `alg` parameter is free-form. Changes:
  - The identity proof and rotation notices are signed by both keys.
  - A request missing either signature is refused.

### 4. Existing pairings and links are made again, not upgraded

The release that brings key sets is a clean break. Nothing pinned under an Ed25519 key alone is carried over:

- **Hub pool:** on its first start with the release, a Hub adds an ML-DSA-65 key to its identity, keeping its UUID and Ed25519 key. A pairing that pins a v1 key is kept but used for nothing: it sends no traffic, and its signatures and its bearer token are both refused. The pool settings list it as needing to be paired again, with the PIN prompt pairing already has. A Hub on an older release can no longer pair with it.
- **Hub pool bearer tokens stay (noted 2026-12-21, while building this).** This ADR first said protocol 1's bearer tokens would go too, on the belief that only older Hubs used them. They have a second use: a pairing made without a PIN uses the token to authenticate the approval callback and the first identity exchange, before it moves to signatures. Removing them means redesigning that flow. They are random secrets compared by SHA-256, which a quantum computer does not break (see ADR 004, **Credentials an appliance issues itself**), so they stay until that flow is redesigned. That is a separate change, not part of this ADR.
- **Memory peers:** each person's Ed25519 key is retired and a key set made in its place. Links that pin an Ed25519 key stop being used, and the links page says to link again with a new invite code. Invites still open from before the release are cancelled, because they carry a `did:key`.

**Why:** on 2026-12-21 there were no installs of either app outside development, no pool between real users' Hubs and no link between people on separate Memories. A clean break then costs only re-pairing dev boxes. In exchange, neither app has a time when it must check both formats, nothing has to be built to move a pin, and the Ed25519-only signing paths are deleted outright.

**Later key changes still have a path.** Memory's ordinary key rotation moves a link from one key set to another: the request is signed by the old key set, and the proof inside it by the new one. So the next change of keys or algorithms, once real links exist, moves them without re-linking. The Hub pool has no rotation that keeps pairings, and re-pairing stays its way, since a pool is one owner's own Hubs.

### 5. Push notifications stop carrying content

Web Push cannot move off P-256. Instead, Memory's push payload carries no reminder text: only a notice that something is due, and the reminder's id. The service worker then fetches the text over the app's own connection, which uses the hybrid TLS above, and shows it. Apps on a Hub that ask for VAPID keys are their own business. The Hub documents this pattern beside `generate_vapid_keys`.

### 6. Features that are off stay off until they are post-quantum

None of these may be turned on by default, or recommended to operators, until it uses this ADR's key set or a post-quantum standard of its own:

- **DIDComm.** It needs a post-quantum key agreement (ML-KEM, likely as X25519MLKEM768 through HPKE). JOSE has no registered identifier for one yet. Revisit when one is registered.
- **PWS, VTC credentials, Trust Tasks and Memory's box key.** Each depends on an outside format (`did:key` Ed25519, `eddsa-jcs-2022`) that has no post-quantum version yet. Revisit when the W3C Data Integrity post-quantum cryptosuites are final.
- **The Hub's sign-in with a DID.** Local.Pub keys are Ed25519, and the browser signer uses WebCrypto, which has no post-quantum signature. Its open security review should also cover this.
- **IdentiKey.** It already signs hybrid. When it ships, its ML-DSA signature must be required, not optional.

**Unused code is deleted:** Memory's `capabilityToken.ts`, and the Hub's offline entitlement tokens. The KERI module stays frozen.

### Rollout

1. **Hub pool first.** Ship v2 signing in one Hub release, and re-pair the dev Hubs' pools. Pool peers are always Hubs, so nothing else needs to change.
2. **Memory peers next:** key sets, `ck1:` ids, the two signatures, invite and safety codes on the new id, and rotation between key sets. Re-link any dev links.
3. **The push change.** It is independent and can ship any time.
4. **Deleting the unused code.** Any time.

Each step ships in its own app's release. Neither depends on Portal.

## What this does not cover

- **Login tokens and update signing:** ADR 004 and ADR 003.
- **Transport:** TLS and the tailnet are handled by Node/OpenSSL, Cloudflare and Tailscale. Their certificates are tracked separately: hub.ci.computer chains to a P-256 CA, and Cloudflare is due to reissue it by 2027-01-15.
- **Platform signing** (Android upload keys, Apple distribution identities, the Play API's service-account JWT) belongs to Google and Apple.
- **Third-party apps** on a Hub, including how they use Web Push.

## Consequences

- Pool and peer requests grow by about 4.5 kB of headers. Each one takes an ML-DSA-65 sign and verify in noble (single-digit milliseconds), small next to forwarded inference.
- A pinned key set is about 2 kB, not 32 bytes.
- `did:key` stops being how a person's peer identity is shown, for links made from this release on.
- Every existing pool pairing and peer link has to be made again once, and an updated box cannot pool or link with one that has not updated.
- Push notifications need a fetch before they can show text. If the app cannot reach Memory, they say only that a reminder is due.

## Tests

To be written with the code. At least:

- A v2 message with either signature missing, or with either one wrong, is refused.
- A rotation moves a pin only under the old key set's signatures, and only to a key set that signed its own proof.
- An identity proof whose keys do not hash to the `ck1:` id is refused.
- A v1 message, or a pairing or link that pins an Ed25519 key alone, is refused after the release.
- Invite codes stay under 2,000 characters.
- A push payload carries no reminder text.

## Alternatives considered

- **ML-DSA-65 alone,** as in ADR 004. Rejected for keys pinned for years; see decision 1.
- **SLH-DSA for identity keys.** Too slow and too large for signing every request.
- **A post-quantum `did:key`.** Too long for invite codes, and its multicodec is not final.
- **Waiting for the standards** (an RFC 9421 algorithm, Data Integrity cryptosuites). Their wire formats are not final. But the cost of changing pinned keys only grows with the number of links, and today there are none.
- **Moving existing pins by an upgrade signed with the old key,** reusing Memory's rotation and the Hub's `/pair/upgrade`. Links would survive, but both apps would have to accept both formats for a while, and the Hub's upgrade step would need real changes. With nothing real to carry over, it was not worth it.

## Related

- ADR 003, post-quantum update signing; ADR 004, post-quantum login tokens.
- [`docs/hub-pool.md`](../hub-pool.md), "Peer identity: PIN pairing and signed requests".
- CI-Server `docs/peer-federation.md`, "Linking by invite".
- CI-Engineering ADR-0016 (Local.Pub alongside KERI), for sign-in with a DID. Not read for this ADR.
