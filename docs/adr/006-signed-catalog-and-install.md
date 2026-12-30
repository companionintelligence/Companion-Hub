# ADR 006: Sign the app catalog and the Hub's own install

## Status

Accepted (2026-12-29). All three stores serve signed lists, and the Hub refuses an official app that fails the check; see [Rollout](#rollout).

## Context

ADR 003 signs desktop app updates. It named a larger gap and left it open: two other ways that code reaches a Hub check no publisher signature at all.

**Apps.** When someone installs or updates an app, the Hub asks Portal for the app's files and writes whatever comes back (`downloadAppFiles` in [`repos.helpers.ts`](../../packages/backend/src/modules/app-stores/repos.helpers.ts)). The compose file decides which images run and what they can reach on the host. So whoever controls Portal, its database, its storage, or its admin key can run code on every Hub that installs or updates an app. TLS does not help: it proves that the answer came from Portal, not that the answer is what Companion Intelligence published.

**The Hub itself.** `scripts/install.sh` downloaded the `cihub` program from GitHub and ran it as root. `cihub self-update` did the same later, and the Hub's own update pulled its image by tag. Each trusted GitHub or its container registry alone.

Three facts shape the design:

- Portal changes an app on the way through. `GET /api/store/:id/install` merges the database row into `config.json`, and it decodes every file under `data/` as text, which damages a file that is not text (four images in the OpenEMR listing today). A signature over the original files cannot match that answer.
- A catalog deploy uploads apps one at a time and takes minutes. For that long, some apps have their new version and some have the old one.
- Portal also serves apps from outside developers. Companion Intelligence does not build or review their files, so it cannot vouch for them.

## Decision

### Part 1: the catalog

1. **Marketplace signs, not Portal.** Each deploy makes one list of every app that the environment's store may serve. For each app, it has the update number (`cihub_app_version`) and the SHA-256 of every file that a Hub installs: `config.json`, `docker-compose.json`, and everything under `data/`. The signing keys never reach Portal, so breaking into Portal is not enough to change an app.
2. **Two signatures, both required**, as in ADR 003 and for the same reasons: Ed25519 over `companion-marketplace catalog list v1\n` followed by the list's exact bytes, and SLH-DSA-SHA2-128s over `companion-marketplace catalog list slh-dsa-sha2-128s v1\n` followed by the same bytes.
3. **Keys per environment.** Dev, staging, and production each have their own two keys. The list also names its environment, so a dev list never passes for a production one. Each pair is stored on a GitHub Environment of its own, `<environment>-catalog-signing`. The job that uses it has no Portal key and installs no packages, and the job that uploads has no signing key.
4. **Portal passes the list and the original bytes on unchanged.** `GET /api/store/signed-list` serves what `POST /api/store/signed-list` (admin key) stored. The install answer gains the app's files exactly as they were deployed, in Base64, and Portal's own fields move beside `config.json` instead of into it.
5. **The Hub checks before it writes anything.** It refuses an official app when:
   - either signature is missing or was not made by a key that the Hub carries for that environment;
   - the list is for another environment. A list older than the newest one this Hub has accepted is ignored, and the newer one is used;
   - a file is missing, extra, or different from every version in the list that is still allowed;
   - the update number is lower than that of the signed version installed.

   Files that pass go into a folder of their own (`repos/<store>/signed/<app>/`), and an install or update copies them from there. The catalog sync writes an app's `config.json` and compose file every 15 minutes, unchecked, so its copy is used only for the store page and the checks before an install.
6. **The list goes up first, and names the replaced version too.** Each app has the version being deployed, and any version that it replaced in the past seven days, with the time (`until`) after which a Hub refuses it. So a Hub can install an app at any point during a deploy, and a deploy that failed partway can be repeated without an outage. After `until`, an attacker can no longer offer the old version.
7. **Every image is pinned by digest.** The list covers an image only through the compose file that names it, and a tag can be moved. The signer refuses a published app with an image that has no digest.
8. **Outside developers' apps stay allowed, and are marked** "not signed by Companion Intelligence" before install and on the app's page. An app that is in the signed list, or that is installed from it, is never accepted as an outside app: otherwise Portal could drop an app's signature by calling it someone else's. Portal names an outside developer's app `<app>_<organization>`, and none of ours has a `_`, so a name without one that the list does not have is refused as well: the Hub trusts some apps with more than others by name. For the same reason an outside developer's app never gets what the Hub gives only its own apps.
9. **Every change to a store goes through Marketplace.** Memory's release stops writing its listing to the dev store directly.

### Part 2: installing and updating the Hub

10. **The Hub's signed release manifest covers more.** The manifest that ADR 003 signs with both keys also lists the six `cihub` program files, with their SHA-256, and the Hub image by digest.
11. **Each release has its own `install.sh`** on `dl.ci.computer`, with that release's checksums written into it. It refuses a download that does not match.
12. **`cihub self-update` and the Hub's own update check the signed manifest**, and pull the image by digest. So does everything else that downloads a released Hub image: `cihub up`, `cihub pool update` (and `cihub fleet update`, which runs it on each node), `scripts/updater/update.sh` through `cihub pull-image`, and the desktop app.
13. **Companion OS checks the manifest** before it builds a Hub into its image.

## Rollout

1. Portal stores and serves the list and the original bytes. Hubs that do not know about them see no difference.
2. The three key pairs are made, one environment at a time, dev first. From the commit that lists an environment's public keys, its deploys are signed and cannot run unsigned.
3. The Hub carries each environment's public keys as they are made (`SIGNED_STORES` in [`signed-catalog.ts`](../../packages/backend/src/modules/app-stores/signed-catalog.ts)). It then checks that store's apps, installs the signed files when they pass, and marks apps that nobody signed. Up to Hub v0.3.29, an app that fails is installed as before, with a warning in the log. All three stores have served signed lists since 2026-12-29, so the release after it sets `refuses` for each and starts to refuse.
4. Part 2 ships in a Hub release of its own. An installed `cihub` that is older updates to that release the old way, and checks every update after it.

To change a key, add the new public key beside the old one in Marketplace and in the Hub, release the Hub, change the secret, and remove the old key a release later.

## What this does not cover

- **Stolen signing keys.** Both keys of an environment are on the same GitHub Environment, so a theft there gets both. As in ADR 003, the second signature guards against a broken algorithm.
- **A bad change that is merged and deployed.** The signature proves that an app came from the Marketplace repository. Review and the promotion gates decide what belongs in it.
- **The first `install.sh`.** Someone who runs it for the first time relies on HTTPS, unless they compare its checksum by hand.
- **Development images.** `:dev` and `:staging` move with every deploy, and only a release makes a signed manifest. They are pulled by tag, and `cihub` says that nothing checks them.
- **A Hub image that is already on the computer.** When the signed one can't be checked or downloaded, `cihub up` and the desktop app start the copy they have, so that a Hub without internet still starts.
- **A download server that withholds news.** `latest.json` on it says which release is the newest `cihub` and which one `:latest` is. It isn't signed, so whoever controls that server can name an older signed release there. A `cihub` doesn't go back to an older one without being asked.
- **The production lab draft.** Glasses Bridge can be staged for lab devices on the production Portal without being published. It isn't in the production list, so those devices see it as not signed.
- **What the store shows.** Descriptions and pictures are not in the list. They are never installed or run.
- **A Portal that withholds news.** Portal can keep serving the last list and not mention a newer one. It cannot serve one older than a Hub has already accepted. A list has no expiry date, because an appliance has to keep working when no deploy happens for months.
- **An old list shown to the signer.** The signer learns which version it is replacing from the live store. A Portal that shows it an older signed list can get that older version, one that Companion Intelligence did publish, allowed for seven more days. A Hub that already has a newer version still refuses it.

## Consequences

- The list is about 370 KB for 1,363 apps, signatures included. A Hub fetches it when it installs or updates an app.
- An unpinned image, or an update number that goes down, stops a deploy. Both used to be reported only by tests, some of which run on request.
- Portal's `config.json` stops being the place where Portal and the Hub share fields. Each field that the Hub reads from there has to be found and moved.
- Making SLH-DSA signatures needs Node 26, so signing runs in Node beside a deploy that runs in Deno.

## Alternatives considered

- **Portal signs.** It would need no change to the bytes that Portal sends, but the keys would sit in the place that the signature is meant to protect against. Rejected.
- **One signature for each app.** A Hub would fetch less. But a missing app, a withdrawn app, and an old version would all look valid, and an SLH-DSA signature for each of 1,363 apps takes minutes and adds 21 MB. Rejected.
- **An expiry date on the list.** It would limit how long Portal can withhold news, but installs would stop whenever nobody deployed in time. Rejected for now.
- **Sigstore** (`cosign`) for images. It moves the trust to GitHub's identity service and adds a verifier to the Hub. Digests in a signed list already decide which images run.

## Tests

- Marketplace: a list opens only with both signatures by listed keys and for its own environment; the signer refuses the wrong branch, a missing, unlisted, or wrong-type key, an unpinned image, and a lower update number; the deploy uploads the list before any app and refuses a list that does not match its files.
- Portal: the list and the files come back byte for byte, including a file that is not text.
- Hub: refuses a changed, missing, or extra file, a missing signature, an older list, another environment's list, an expired version, and a lower update number, and in each case leaves the installed app as it was.
- Hub release: the manifest names every `cihub` program and the image, and is not made without the digest; `install.sh`, run against stub commands, runs nothing that differs from its release; `cihub` and the Hub refuse a release that is unsigned, changed, or signed by another server's keys, before they write or pull anything.
- End to end: a real install and update on a dev Hub, during a deploy and after it.

## Related

- [ADR 003](003-post-quantum-update-signing.md), [DESKTOP-RELEASE-SIGNING.md](../DESKTOP-RELEASE-SIGNING.md), and [hub-stack-self-update.md](../hub-stack-self-update.md)
- CI-Marketplace: `scripts/lib/signed-list.js`, `scripts/sign-catalog.js`, and `docs/CATALOG-SIGNING.md`
