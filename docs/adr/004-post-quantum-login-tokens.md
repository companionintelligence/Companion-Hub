# ADR 004: A post-quantum signature on Portal login tokens

## Status

Proposed (2026-12-18). The algorithm is chosen: ML-DSA-65 alone. The rest is open for review.

Merged:
- CI-Portal #1159: step 2, rules 1 to 4, and the confirmations decision 4 starts from.
- CI-Hub #2810: step 1, rule 2's report, and decision 4.
- CI-Server #3976: the same, for a self-hosted Memory.
- The six capture clients' asking half of decision 6 (CI-Browser-Extension #159, CI-Applet #116, Companion-Atlas #131, CI-Spatial-Web-Meta #34, CI-Even-Realities #84, CI-Mentra #48).

Built, not merged:

- Rule 5 (amendment of 2026-12-21), CI-Portal `feat/ml-dsa-capture-tokens`.
- Decision 6's required lists, listing every capture client by default: CI-Hub and CI-Server `feat/ml-dsa-capture-clients-required`.

- Amendment of 2026-12-22 to decision 4 (Memory refuses for itself, and no claim leads out of the requirement): CI-Hub `fix/memory-requires-ml-dsa` and CI-Server `fix/hub-memory-requires-ml-dsa`.

Until those ship in a Memory and a Hub release, every capture client is still taken with Ed25519, and so is a forged token at the paths the amendment closes.

Checked end to end on a dev Hub on 2026-12-21: Hub and Memory sign-ins are ML-DSA-65; a real Ed25519 token Portal signed for the Hub is refused, also with the ML-DSA key taken out of a mocked JWKS and across a restart; two ML-DSA-65 tokens in headers (about 10 KB) pass the Cloudflare tunnel, whose limit there is Node's 16 KB of headers; the browser extension sends ML-DSA-65 tokens to a Memory in a Hub once it renews its id_token.

## Context

Companion Portal signs every login token it issues, and the services that receive one check that signature against Portal's public keys at `/api/auth/jwks`. Those tokens are:

- **id_tokens**, from every OIDC sign-in: a Memory's (`ci-server`), a Hub's (`ci-hub`), and any marketplace app that signs in through Portal.
- **JWT access tokens** for the clients in `JWT_ACCESS_TOKEN_CLIENTS` (Portal `jwtAccessToken.ts`): Companion Atlas, Scan, Mentra, Even, Photo Time Machine, the device apps, and Hub access tokens (`hubAccessToken.ts`, `deviceAccessToken.ts`).

Every one is signed with Ed25519 (`alg: EdDSA`), better-auth's default.

Who checks them:

- **Companion Memory**: `PortalTokenService.ts`, with jose on Node 26. It accepts any algorithm in `PORTAL_JWS_ALGS` (EdDSA, ES*, RS*, PS*) and nothing else.
- **Companion Hub**: `portal-token.ts`, with jose on Node 22.
- **Partner servers**: the Scan server, Mentra's local server, and the Even bridge plus Hub ingress, each against Portal's JWKS.
- **Marketplace apps** that Hub configures for Portal OIDC (`app.helpers.ts`), using whatever OIDC library they ship. We do not control these.

A forged token for someone's account opens their Memory. Tokens live for at most an hour, so unlike an update key (ADR 003), nothing recorded today can be forged later. The risk is that someone forges tokens *now*, using the unnamed classical advance described in ADR 003. Moving the signature off Ed25519 closes that, but only on the services that stop accepting Ed25519.

### Measured on 2026-12-18

With a typical addressed id_token (about 760 characters before signing):

| | Token | Sign (Node 26) | Verify (Node 26) | JWKS entry |
|---|---|---|---|---|
| EdDSA (today) | 765 chars | 0.03 ms | — | ~100 chars |
| ML-DSA-44 | 3,911 chars | 0.4 ms | 0.08 ms | 1,750 chars |
| **ML-DSA-65** | **5,096 chars** | **0.6 ms** | **0.12 ms** | **2,603 chars** |
| ML-DSA-87 | 6,854 chars | 0.8 ms | 0.21 ms | 3,456 chars |
| ML-DSA-44 + Ed25519 composite | 4,007 chars | — | — | — |

Other facts that shape the design:

- **Cloudflare Workers cannot make an ML-DSA signature.** Under `wrangler dev` 4.145, WebCrypto reports `Unrecognized key generation algorithm "ML-DSA-65"`, and `node:crypto` accepts only rsa, ec, ed25519, x25519 and dh. `@noble/post-quantum` 0.8 (pure JavaScript, audited) runs there, and on Node 22 it signs in under 1 ms. Its signatures verify with Node 26's `node:crypto`, and Node's verify with it.
- **jose verifies ML-DSA-65 on Node 26 and not on Node 22.** On Node 22, jose 6.2 fails with `Unrecognized algorithm name`. Memory runs Node 26.15; Hub runs Node 22.
- **An ML-DSA key in the JWKS does not disturb an old verifier.** jose 6.2, on Node 22 and on Node 26, still verifies an EdDSA token, with or without a `kid`, when the JWKS also lists an `AKP` key.
- **Header room:** Memory's gateway is nginx with the default 8 KB request-header line. `Authorization: Bearer` plus a 5.1 KB token fits. No Portal token travels in a cookie or a URL: Hub's Portal sign-in cookie holds a binding value, not a token.

## Decision

### 1. ML-DSA-65 alone (RFC 9964)

Post-quantum tokens are signed with **ML-DSA-65**, `alg: "ML-DSA-65"`, with keys published as RFC 9964 `kty: "AKP"` JWKs (`pub`, and a private key stored as its 32-byte seed). The signature is not combined with Ed25519.

Why, and what was given up:

- It is a finished standard, and jose already verifies it. On Memory the change is one entry in `PORTAL_JWS_ALGS`, not a verifier of our own. The composite ML-DSA-44 + Ed25519 algorithm is still an IETF draft (`draft-ietf-jose-pq-composite-sigs-07`), and it would have needed hand-written verification in every service.
- It is NIST category 3, against category 2 for the only Ed25519 composite. If the classical break turns out to be against Curve25519, a composite would have been left with ML-DSA-44 alone anyway.
- **Given up:** security now rests on lattices alone. If ML-DSA is broken, these tokens can be forged until Portal and the verifiers switch algorithm. That is recoverable faster than for update keys: tokens last at most an hour, and Portal can change keys without a release. What does need a release is the verifiers' list of accepted algorithms.

### 2. Portal signs with noble, and keeps Ed25519 beside it

- Portal holds one ML-DSA-65 key per environment as a Worker secret, `PORTAL_ML_DSA_SIGNING_KEY`: the 32-byte seed, base64url. It is not a `jwks` row, because better-auth's jwt plugin signs with the newest row and cannot use an ML-DSA key; as a secret, it also stays out of D1 exports. `PORTAL_ML_DSA_SIGNING_KEY_PREVIOUS` is published but never signs, for a rotation. The `kid` is the key's RFC 7638 thumbprint.
- `/api/auth/jwks` lists the ML-DSA-65 key beside the Ed25519 key, added by an after-hook.
- better-auth still mints every token with Ed25519. For a token that should be ML-DSA-65, Portal signs the same payload segment again, byte for byte, under an ML-DSA-65 header. The claims cannot differ between the two forms. Signing uses `@noble/post-quantum` until Workers can sign ML-DSA natively.
- The Ed25519 key stays. Many verifiers will not understand ML-DSA for a long time, and some never will.

### 3. Each token is signed for its recipient

An old verifier refuses an ML-DSA-65 token, so Portal cannot simply switch. It signs ML-DSA-65 only when it knows the service that will check the token accepts it, and Ed25519 otherwise. It knows this in one of five ways:

1. **The verifier exchanges the code.** For a Memory's or a Hub's own sign-in, or a partner server's web sign-in, the party that exchanges the code is also the one that checks the token. It sends `ci_token_alg=ML-DSA-65` on the token request: the code exchange and every refresh. Nothing is stored with the grant. Portal answers any other value with `invalid_request`, before the code is spent. Asking for Ed25519 is not a downgrade attack, because a verifier that requires ML-DSA-65 refuses the token either way.
2. **The token is addressed to an appliance** (`aud` includes `urn:ci:device:<id>`; see `applianceAudience.ts`). These are the tokens a Memory or a Hub checks offline: phone and desktop sign-ins, device-app access tokens and Hub access tokens. The app that brings one does not know what the appliance accepts, so the appliance tells Portal:
   - **A Hub** sends `accepted_token_algs` on every check-in: its own algorithms under `ci-hub`, and under `ci-server` those its Memory lists in `GET /api/health` (`portalTokenAlgs`). Portal stores the report with its arrival time (`device.accepted_token_algs`, migration 0104) and stops counting it after an hour. So a Hub moved back to a build that does not report gets Ed25519 again, instead of tokens it cannot check.
   - **A self-hosted Memory** has no other link to Portal. It sends `token_algs` on its "Add to my Companion account" link. Portal stores them (`self_hosted_memory.accepted_token_algs`) and hands what it kept back on the callback. When Portal holds fewer than the Memory now accepts, the Memory's settings page offers "Add again".

   Several programs can check one token on a Hub. A Memory inside a Hub shares the Hub's device id, and most requests to it pass the Hub's gateway first, which checks the token too. So Portal signs ML-DSA-65 only when every program that checks that client's token has reported it. That is the Hub alone for the Hub's own apps and Hub access tokens, and the Hub and its Memory for the Memory app and device apps. A client whose token some other program checks is not decided by reports: Companion Scan's, which the Hub's Scan app checks itself, is under rule 3.
3. **A partner client**: one listed in Portal's `ML_DSA_TOKEN_CLIENTS` (`mlDsaTokens.ts`), once that partner's server is released with ML-DSA-65. Companion Scan's is the one listed. Atlas, Mentra and Even ask for themselves (rule 1). (Amendment of 2026-12-23.)
4. **Any other OIDC client**: Ed25519, unless its registration says `id_token_signed_response_alg: "ML-DSA-65"` (OIDC Dynamic Client Registration metadata). Portal checks the value when the client registers (`invalid_client_metadata` for one it does not sign with), keeps it in the client's metadata, and signs that client's id_tokens ML-DSA-65 while it has a key. Discovery lists ML-DSA-65 among the id_token algorithms while it has a key.
5. **A capture client's unaddressed token** (amendment of 2026-12-21; see decision 6): the browser extension's and Companion Capture's. Portal signs ML-DSA-65 when every Memory the person can send captures to has reported it under rule 2: each Hub in their organizations that runs a Memory app (the Hub and its Memory, as for a token addressed to that Memory) and each self-hosted Memory they added. A person with no Memory, or one Memory that has not reported, or a Hub whose report is over an hour old, gets Ed25519. Portal finds the Memories by the same app names `/me/apps` answers the client with (`MEMORY_APP_SLUGS`).

Every token goes through one Portal step last, `TokenSigner.finish` (`mlDsaTokens.ts`). It applies rules 1, 3, 4, 2 and 5, in that order, and re-signs with `resignWithMlDsa`. Rule 5 reads the person's Memories only with a key, and a failed read signs Ed25519 rather than failing the sign-in. It is used by the id_token after-hook, by `jwtAccessTokenPlugin` and `deviceAccessTokenPlugin` (which store the ML-DSA form, so that userinfo and revocation still find the token), and by `signHubAccessToken`. Without a key, Portal signs Ed25519. It logs a warning only when rule 1 or 3 asked.

### 4. Updated verifiers stop accepting Ed25519

Accepting ML-DSA-65 on top of Ed25519 protects nothing: someone who can forge Ed25519 just sends an Ed25519 token. So a verifier moves through three states:

- **Accepts both.** It has been released, and has told Portal so (rule 3.2), but Portal has not yet said it signs ML-DSA-65 for it.
- **Requires ML-DSA-65.** Portal says, explicitly, which tokens it now signs ML-DSA-65 for this appliance, and says it only while it has a key. A Hub hears it in the check-in answer, `ml_dsa_token_clients`: the clients whose tokens addressed to it are ML-DSA-65. A self-hosted Memory hears it on the add callback, `token_alg=ML-DSA-65`: every client's token addressed to it. (Companion Scan's are ML-DSA-65 by rule 3, and Memory takes none; see the amendments below.) From then on:
  - an Ed25519 token addressed to the appliance from one of those clients is refused, like any bad signature, and the refusal is logged;
  - so is any token without Portal's addressing stamp (`ci_appliance_binding`). Only a Portal from before addressing made one, and someone who can forge Ed25519 could otherwise leave the stamp off and be taken for such a Portal. A Hub access token carries no stamp by design, and is covered by the first rule.

  A Memory inside a Hub is told by the Hub, and applies the rule itself (amendment below).
- **Sticky.** What Portal confirmed is kept, and only ever added to: in the Hub's settings.json (`portalMlDsaClients`), and on a self-hosted Memory's registration (`ml_dsa_required`). A Memory inside a Hub keeps the Hub's last word (`ci.hub_portal_token_requirement`), which is sticky because the Hub's is. A later answer without it, or a key set without the ML-DSA key, does not bring Ed25519 back. Undoing it is an operator's act: `PORTAL_ML_DSA_REQUIRED=off` on a Hub, and removing then adding the Memory again on a self-hosted Memory. Both refusals log how. Start fresh on a Hub forgets it, with the Portal it was confirmed by.

Tokens issued just before the switch are Ed25519, and are refused from then on. That costs one refresh or one sign-in, once.

One way back to Ed25519 stays on Portal's side: a Hub report counts for an hour, so a Hub whose check-ins fail for longer gets Ed25519 tokens, which it then refuses. Its Memory's last answer is kept and reported while the Memory cannot answer, so a busy or restarting Memory does not cause this. A Hub that cannot check in for an hour is already failing, and the refusal says what to do.

**Amendment (2026-12-22): Memory refuses for itself, and no claim leads out of the requirement.** As first built, someone who can forge Ed25519 could still get past decision 4 on an appliance that required ML-DSA-65:

- **Through Memory's public paths.** The Hub's gateway passes `/api/keys` and `/api/authenticate` to Memory without reading a token, and a LAN port or a tailnet address of Memory's own never reaches the gateway. A forged token addressed to the Hub minted a permanent, full-access key there.
- **As Companion Scan.** Portal keeps Scan's token on Ed25519, because Scan's own server checks it. Memory listed Scan's client among those that read history, and exempted it from the rule, so a forged Scan token read the person's history.
- **As a client nobody confirmed.** The Hub looked up the client the token *claims* (`azp`) in the confirmed list, so a made-up `azp` beside a `ci-hub` or `ci-server` audience was not refused, and the gateway signed identity headers for it. So did the retired `ci-import-tools`, still accepted by default though Portal issues no token for it.

So:

- **The Hub tells Memory** whether its tokens are ML-DSA-65: `POST /api/connect/portal-token-requirement`, `{ "mlDsaRequired": boolean }`, signed like its other calls to Memory. It is sent at every check-in, changed or not, so a Memory that was reinstalled or restored hears it within 15 minutes. `PORTAL_ML_DSA_REQUIRED=off` sends `false`. A Memory that cannot be told never fails the check-in; the Hub logs it.
- **Memory keeps that and refuses** every Ed25519 token addressed to it, whichever client it names, service accounts included, and every token without the stamp, on whatever path the request came.
- **Memory takes no Companion Scan token**, self-hosted or not. No Scan app sends one to a Memory. The gateway refuses it at the Memory's address (403) and still passes it to the Hub's Scan app.
- **The Hub refuses an Ed25519 token** from a confirmed client whether or not it is addressed, and from any client the check at hand does not accept. While no Memory has ever answered the Hub, `ci-server` is required along with `ci-hub`: Portal never confirms it on such a Hub, and signs no such token for it.

What stays Ed25519 on a Hub is Scan's token, at the Hub's Scan app only, until Scan's server checks ML-DSA-65 (rule 3).

**Amendment (2026-12-23): the partner servers require ML-DSA-65 too.** Atlas's server, the Glasses Bridge, Mentra's server, the Scan server and Photo Time Machine's server each accepted Ed25519 beside ML-DSA-65, or Ed25519 alone, so each was still open to a forged Ed25519 token.

- **Each refuses an Ed25519 token by default.** None can hear Portal's confirmation, so there is no waiting state. `PORTAL_ML_DSA_REQUIRED=off` on that server takes Ed25519 again, for a Portal without an ML-DSA key.
- **Atlas's server asks at every sign-in**, since it exchanges the code itself (rule 1).
- **The Bridge and Mentra's server list only what they take** where their apps read it: `ML-DSA-65` alone. An app that sees that always asks for it, and never falls back to Ed25519 (decision 6, **Asking**, step 2): there a 401 has another cause, such as an account that is not the owner's, and a day of Ed25519 would lock the person out. After an Ed25519 token is refused, the app reads the list again and retries once.
- **Scan goes in three steps**, because its apps do not ask: its server accepts both; Portal lists `companion-unity-scan` (rule 3) and names it in `ml_dsa_token_clients`, so the Hub's gateway refuses Ed25519 for it; then its server requires ML-DSA-65. A Scan server from before the first step refuses every Portal token once Portal takes the second.
- **Scan's browser sign-in keeps only the token's claims in its cookie**, sealed by the server and checked again on each request. An ML-DSA-65 token is larger than a browser lets a cookie be.
- **Photo Time Machine goes in the same three steps**, because its viewer does not ask either: Portal lists `ci-photo-time-machine` (rule 3) between them. Its tokens are addressed to no appliance, so Portal does not name it in `ml_dsa_token_clients`, and a Hub hears nothing about it. Its server is Python, and checks the signature with `cryptography` 48 or later (`server/app/portal_ml_dsa.py` in CI-Spatial-Photo).

### 5. Hub verifies with noble

Hub's Portal-token checks run on Node 22, where jose cannot verify ML-DSA. So Hub checks ML-DSA-65 with `@noble/post-quantum` (`portal-ml-dsa.ts`), as Memory does, and keeps jose for key selection and claim checks. Every Portal-token check in Hub goes through `verifyPortalIdToken`, so one change covers them all. Moving to Node 24.7 or later, due anyway before Node 22 leaves maintenance in April 2027, would let jose do the signature too, but nothing waits on it.

### 6. Capture clients ask for ML-DSA-65 themselves

Proposed 2026-12-18. Asking built and merged 2026-12-20. Amended 2026-12-21: Portal signs the first token for two of them (rule 5). Requiring built, for every capture client by default.

The capture clients that send a Portal token to a Memory are the browser extension (`ci-browser-extension`), Companion Capture (`ci-applet`), Companion Scan Quest (`ci-meta`) and Atlas (`companion-atlas`). When one sends to a Memory that runs in a Hub, its token is addressed to no appliance. Portal cannot tell who will check it, so rule 2 and decision 4 do not reach it. (When the extension or Companion Capture names the person's own self-hosted Memory, the token is addressed, and rule 2 already covers it.)

Even (`ci-even`) and Mentra (`ci-mentra`) are also in Memory's `auth.portal.captureClients`, but their apps send the Portal token only to their own server: the Glasses Bridge and the Mentra server. Those servers reach Memory with their own API key. The same rule applies with that server in the Memory's place: it lists `portalTokenAlgs` in its own health answer, and the app reads it there.

**Asking.** Each client uses rule 1 itself:

1. Before it signs in, and again when it refreshes after a restart, the client reads the health answer of the server that checks its token: `GET /api/health` on a Memory. If `portalTokenAlgs` lists `ML-DSA-65`, it sends `ci_token_alg=ML-DSA-65` on the code exchange and on every refresh. A server that does not list it, or does not answer, gets an Ed25519 token, as today. A client first learns which Memory it sends to from Portal, after it signs in, so it cannot ask at its first sign-in (see **Amendment** below).
2. A Memory in a Hub is reached through the Hub's gateway, which checks the token too. An older Hub refuses an ML-DSA-65 token even when its Memory lists ML-DSA-65, and the health answer cannot show that: the gateway passes `/api/health` through without looking at it. So if a fresh ML-DSA-65 token is refused with 401, the client marks that Memory Ed25519-only for 24 hours and gets an Ed25519 token. Portal's refresh grant does not issue a new id_token, and the id_token is what most of these clients send, so in practice the Ed25519 token comes from the next sign-in or silent code exchange, not from a refresh.

Falling back is not a downgrade attack, for the reason in rule 1: a verifier that requires ML-DSA-65 refuses the Ed25519 token anyway. It only stops a client from cutting itself off from an older Hub.

Atlas and Scan Quest read the health answer from a web page on their own origin. So Memory lets any page read `GET /api/health`. It needs no sign-in and says nothing about anyone; its other routes keep the narrow CORS list.

**Amendment (2026-12-21): Portal signs the first token.** A client that cannot ask at sign-in got Ed25519 until its id_token was renewed, and signing out clears the Memory it learned, so every sign-in started Ed25519. The extension showed it on a dev Hub: its first id_token was Ed25519, and only after a silent renewal did it send ML-DSA-65. Once a client is on a required list, its first captures after each sign-in would be refused. Portal knows the person's Memories and what each reported, so it signs that first token itself: rule 5 in decision 3.

Rule 5 covers the extension and Companion Capture, whose tokens go only to the person's Memories. It does not cover Atlas or Scan Quest: their tokens also reach their own servers, which do not report, so they keep asking for themselves. Asking stays in every client: it covers a Memory Portal does not know of yet, and the 401 fallback still covers an older Hub gateway, which a Hub's report rules out but a stale record of an application might not.

The safety argument is rule 2's: capture tokens go only to the person's own Memories, and each one, Hub gateway included, has said it checks ML-DSA-65. One that has not said keeps every capture token Ed25519, which all of them accept. Rule 5 errs toward more Memories, never fewer. The cost is one D1 read per capture-client token, only when Portal has a key.

**Requiring.** Each verifier gets a list of capture clients whose Ed25519 tokens it refuses:

- **Memory:** `auth.portal.mlDsaCaptureClients` (env `PORTAL_OIDC_ML_DSA_CAPTURE_CLIENTS`), beside `captureClients`. It applies to a self-hosted Memory, and to a Memory in a Hub as a second check behind the gateway.
- **Hub:** the same list for its gateway, `PORTAL_ML_DSA_CAPTURE_CLIENTS`, read with the rest of decision 4. Like `PORTAL_ML_DSA_REQUIRED=off`, setting it empty is the way back.

Both list every capture client by default: the extension, Companion Capture, Even, Mentra, Atlas and Scan Quest. This was first planned as a list that grew one client at a time, each added once most installs ran a version that asks, because adding one cuts off that client's older versions until they update. When it was built (2026-12-21) these clients had no installs to carry over, so the transition was dropped: a Memory and a Hub require ML-DSA-65 of all of them from the release that brings the lists.

That release must follow, not precede:

- Portal signing ML-DSA-65 in each environment its Memories use (#1159 on staging and production, and the key set);
- rule 5 deployed, for the extension and Companion Capture;
- a released version of each client that asks.

A Memory released ahead of its Hub can strand a client for a day: an older gateway refuses the ML-DSA-65 token, the client falls back to Ed25519 for 24 hours (**Asking**, step 2), and Memory refuses that. Memory and Hub ship together.

The way back is to set the list empty (or `PORTAL_ML_DSA_REQUIRED=off` on a Hub): for a Portal without its ML-DSA key, or a test setup.

### Rollout

1. **Verifiers accept ML-DSA-65.** Memory and Hub check it with noble, and report it (rule 2). Partners update their verifiers. Nothing is required yet, and with nothing signed in ML-DSA, nothing changes.
2. **Portal adds the key**, publishes it in the JWKS, and starts honouring the rules. Without a request, a listed partner or a report, it still signs Ed25519.

The order of steps 1 and 2 does not matter for rule 2: Portal signs ML-DSA-65 for an appliance only after that appliance reported it, and only a build that checks ML-DSA-65 reports it. For a self-hosted Memory, Portal should ship before Memory's release. Otherwise "Add again" shows for every registration, and adding again cannot clear it until Portal keeps the list.
3. **Verifiers require ML-DSA-65** once Portal confirms it signs for them (decision 4). This needs no release of its own: the release from step 1 starts refusing Ed25519 by itself when Portal's check-in answer or add callback says so.
4. **Later**, once installs that predate step 1 are gone, Ed25519 is left only for third-party OIDC clients that have not opted in.

## What this does not cover

- **Refresh tokens and session cookies.** These are random strings that Portal looks up in its database, not signatures, so they have nothing to switch.
- **Hub's own session tokens and Memory's API keys.** These need no change (decided 2026-12-21, see **Credentials an appliance issues itself** below).
- **The TLS that carries the tokens.** Cloudflare already uses hybrid post-quantum key exchange. The certificate chain is tracked separately: hub.ci.computer chains to a P-256 CA, and Cloudflare is due to reissue by 2027-01-15.
- **Peer and device keys** (SLH-DSA identity keys, ML-DSA device keys). Those are a separate design.
- **The unaddressed tokens of capture clients on a Memory or Hub from before decision 6's required lists**, or where an operator has emptied them. Those take them with Ed25519, at capture scope: someone who can forge Ed25519 can add captures to a person's Memory there, and no more.
- **Atlas history tokens on their own**, and other tokens addressed to no appliance, stay Ed25519 for the same reason.

### Credentials an appliance issues itself

Everything an appliance issues and checks for itself uses a secret only that appliance holds, not a key pair:

- **Memory's API keys** are 32 random bytes, stored only as a SHA-256 hash (`ApiKeyService`).
- **Memory's session, refresh, device-access and service tokens** are HS256 JWTs under `AUTH_TOKEN_SECRET`, a random secret each install provides (its secrets file, or the Hub's generated passwords). In production Memory refuses to start with the repository's placeholder (`committedSecrets.ts`).
- **Hub session tokens** (`<id>.<HMAC-SHA256>`, `session-token.ts`) and **forward-auth identity headers** (`forward-auth-signing.ts`) are keyed from the Hub's `JWT_SECRET`, 64 random bytes generated at install.

A quantum computer breaks the public-key signatures this ADR replaces (Shor's algorithm). Against a random secret, a hash or an HMAC it gains only a square-root speed-up (Grover's algorithm): a 256-bit secret keeps about 128 bits of security, which is enough. So none of these change.

What they do depend on is the secret staying secret on the wire. An API key or a session token travels in a request, and a recording of that traffic could be decrypted later if its key exchange was classical. That is covered by the transport, not here: Cloudflare's edge already uses a hybrid post-quantum key exchange, Tailscale does from 1.106, and so does Node's own TLS in both apps. On 2026-12-21, Memory (Node 26.15, OpenSSL 3.5.10) negotiated `X25519MLKEM768` with hub.ci.computer by default, and the Hub (Node 22.21.1, OpenSSL 3.5.4) connected when `X25519MLKEM768` was the only group it was allowed. Outside that is a Memory or Hub reached over TLS that negotiates a classical key exchange: an old client, or an operator's own reverse proxy. (Plain HTTP on a LAN is not encrypted at all, quantum computer or not.)

Ed25519 is still used by an appliance for its own identity, in the Hub's pool identity key and its sign-in with a DID, and Memory's DIDComm agrees keys with X25519 and P-256. Those are key pairs and are vulnerable. They are a separate decision: [ADR 005](005-post-quantum-identity-keys.md).

## Consequences

- Tokens grow from about 0.8 KB to about 5.1 KB, and each request that carries one sends about 4.3 KB more. That is fine for the 8 KB header limit. It may not be fine for a partner that puts tokens in URLs or cookies; check each partner before switching it on.
- The JWKS document grows by about 2.6 KB per ML-DSA key.
- Portal does one more signature per token, in JavaScript, about 1 ms.
- Portal carries pure-JavaScript post-quantum code (`@noble/post-quantum`) until Workers supports ML-DSA. It goes on the dependency list, and its version is pinned.
- Verifiers that never update keep receiving Ed25519 tokens, and remain exposed to an Ed25519 break. That cannot be avoided without breaking them.

## Tests

- **Portal**:
  - A token signed for each rule in decision 3 carries the expected `alg` and `kid`.
  - The check-in answer and the add callback name ML-DSA-65 only with a key and a fresh report.
  - A registration with an `id_token_signed_response_alg` Portal does not sign with is refused before anything is made.
  - An addressed token is ML-DSA-65 only when every program that checks it reported ML-DSA-65, and a Hub's report older than an hour no longer counts.
  - A malformed report never refuses a check-in or an add.
  - An unknown `ci_token_alg` value is refused, never silently downgraded.
  - A refresh keeps its grant's algorithm.
  - The JWKS lists both keys.
  - An ML-DSA-65 `id_token_hint` at `/oauth2/endsession` gets the same answer as an Ed25519 one. Today better-auth ignores every hint: it checks the hint against Portal's own URL as the audience, and no id_token has that audience. Portal checks no other token of its own by signature.
- **Memory and Hub**:
  - In the accepts-both state, both algorithms pass.
  - In the required state, Ed25519 is refused, ML-DSA-65 passes, and any other algorithm is refused.
  - The required state persists across a restart and across a JWKS without the ML-DSA key.
  - Only Portal's explicit answer starts it; a later answer without it does not end it; the operator's setting does.
  - A token without the addressing stamp is refused once anything is required.
  - An Ed25519 token is refused whatever its claims say: an unknown `azp`, no address, an old stamp, a device app's or Scan's client, a service account.
  - The Hub tells its Memory at every check-in, `false` when the operator turned the requirement off, and a Memory that cannot be told does not fail the check-in.
  - A JWKS with an AKP key does not break Ed25519 verification.
  - Tokens made by Portal's noble signer verify, checked with a test vector, as ADR 003 does.
  - Hub's check-in reports its own algorithms and its Memory's, and leaves the Memory out when it cannot say.
- **End to end, on dev**: sign in to a Memory, a Hub, and a device app with ML-DSA-65 tokens, then strip the ML-DSA key from a mocked JWKS and check that sign-in still requires it.

## Alternatives considered

- **Composite ML-DSA-44 + Ed25519.** Both signatures required, and the smallest token (about 4.0 KB). Rejected on 2026-12-18: the format is a draft, every verifier would need custom code, and the post-quantum half would be category 2.
- **ML-DSA-87.** Larger (about 6.9 KB, close to the 8 KB header limit) for a margin that one-hour tokens do not need.
- **SLH-DSA.** The 7,856-byte signature alone, as base64, comes to more than 10 KB, which is over the header limit (ADR 003).
- **Switch every token at once.** Every Memory, Hub, partner server and marketplace app that has not updated would refuse every sign-in.
- **Accept ML-DSA-65 without ever refusing Ed25519.** Simpler, and protects nothing (decision 4).
- **A second, ML-DSA-only header next to the Ed25519 token.** Every client would need to change, not just the verifiers. Rejected.

## Related

- [ADR 003](./003-post-quantum-update-signing.md): post-quantum update signing, and why ML-DSA suits tokens.
- Portal: `jwtAccessToken.ts`, `applianceAudience.ts`, `deviceAccessToken.ts`, `hubAccessToken.ts`, `createAuth.ts` (`jwt()` plugin).
- Memory: `backend/apps/api/src/domains/auth/services/PortalTokenService.ts`.
- Hub: [`portal-token.ts`](../../packages/backend/src/modules/auth/portal-token.ts).
- RFC 9964 (ML-DSA for JOSE and COSE, May 2026); FIPS 204; `draft-ietf-jose-pq-composite-sigs-07`.
