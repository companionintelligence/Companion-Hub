# Store readiness — Companion Hub mobile

Delivery checklist for shipping `packages/mobile` to the **App Store** and
**Google Play**, from a review of the app against current (2025-26) store
requirements.

**Status (2026-12-04):** `mobile-build.yml` produces a debug APK, an iOS
Simulator app and an unsigned device IPA. `mobile-release.yml` signs the Android
AAB and `mobile-play-upload.yml` uploads it to Play. Signing the iOS IPA waits on the secrets in §1; the
signed and upload paths have not run in CI. App Store Connect and Play Console
submission status must be confirmed by the release owner.

The Companion Portal already has self-serve account deletion in production.
This PR adds a direct account-settings link in the shared Hub settings UI so a
mobile user can reach that flow. App-review access, store metadata, privacy
disclosures, signing, and physical-device validation remain separate gates.

- App: **Companion Hub** · iOS/Tauri id **`computer.ci.app.hub`** · Android Play id **`com.companionintelligence.hub`** · iOS version **1.0.0** (build **20261213**)
- Roadmap for post-v1 capabilities: [`ROADMAP.md`](./ROADMAP.md)

---

## 1. Blockers — you must do these (not code)

| # | Gate | Why | Owner |
|---|------|-----|-------|
| 1 | **Two App Store provisioning profiles** | Register the widget's App ID `computer.ci.app.hub.widgets`, make an App Store profile for it and one for `computer.ci.app.hub` (with Associated Domains), and add them to the production GitHub Environment (table below). Check that the certificate there holds an **Apple Distribution** identity. | Ops |
| 2 | **Play Console account** (use an **organization** account) | Confirm the organization account and listing. New *personal* accounts must run a 14-day / 12-tester closed test before production; org accounts are exempt. `applicationId` is permanent once uploaded. | Ops |
| 3 | ~~**Play upload keystore** + App Signing enrollment~~ | Done 2026-12-02: the upload key (alias `companion-hub-upload`, certificate SHA-1 `DE:E3:8D:5C:...:52:DB:E7`, as Play Console > App integrity lists it) and `PLAY_SERVICE_ACCOUNT_JSON` are in the production Environment. `mobile-release.yml` builds the signed AAB and `mobile-play-upload.yml` uploads it to the internal track. | Ops |
| 4 | **Privacy disclosures** | The published [privacy policy](https://ci.computer/privacy-policy) is live and includes Companion data retention and deletion. Legal/Ops must confirm its mobile disclosures cover email/password authentication, the on-device session, traffic to the user's own Hub appliances, and Sentry diagnostics. | Legal/Ops |
| 5 | **App Review demo access** (Apple 2.1) | ⚠️ **The most likely rejection.** The app is unusable without a CI cloud account *and* a registered Hub appliance — a reviewer with zero devices hits a dead end. See §4. | Product |
| 6 | **Account deletion entry point and Play URL** | Hub Settings links to Companion Portal account settings, where deletion happens. In-app deletion (Settings → Delete your account) is built behind `VITE_MOBILE_ACCOUNT_DELETION=true`, but it can't work: CI-Portal deletes an account only for its own fresh sign-in, never for a Hub's or the phone's (2026-12-30). Leave the flag off. `<portal>/user-settings?delete_account=true` opens the Portal's deletion dialog directly, so the app can link there, and it can be the deletion URL in Play Console. Apple 5.1.1(v) requires the in-app path; Play requires both an in-app entry and an external web resource. | CI-Hub / Portal / Ops |

**Android signing and Play secrets** (used by `mobile-release.yml` and `mobile-play-upload.yml`):
`ANDROID_KEY_BASE64`, `ANDROID_KEY_ALIAS`, `ANDROID_KEY_PASSWORD`, `ANDROID_KEY_STORE_PASSWORD`, `PLAY_SERVICE_ACCOUNT_JSON`

**iOS signing secrets** (GitHub `production` Environment; `ios_release=sign`):

| Secret | What it is |
|---|---|
| `APPLE_CERTIFICATE` | The `.p12` Desktop Release signs macOS with, base64'd (`base64 -i cert.p12`). iOS can use it only if it also holds an Apple Distribution identity |
| `APPLE_CERTIFICATE_PASSWORD` | Password of that `.p12` |
| `APPLE_DISTRIBUTION_CERTIFICATE`, `APPLE_DISTRIBUTION_CERTIFICATE_PASSWORD` | Optional: a separate Apple Distribution `.p12` for iOS, used instead of the two above when set |
| `APPLE_PROVISIONING_PROFILE_BASE64` | App Store profile for `computer.ci.app.hub`, base64'd |
| `APPLE_WIDGET_PROVISIONING_PROFILE_BASE64` | App Store profile for `computer.ci.app.hub.widgets`, base64'd |
| `APPLE_TEAM_ID` | 10-char Team ID from developer.apple.com ▸ Membership |

For `ios_release=sign-and-upload`, also an App Store Connect API key (App Store
Connect ▸ Users and Access ▸ Integrations): `APPSTORE_API_KEY_ID`,
`APPSTORE_API_ISSUER_ID`, `APPSTORE_API_PRIVATE_KEY_BASE64`. Without them,
`ios_release=sign` still leaves the signed `.ipa` as an artifact.

---

## 2. Done in-repo ✅

Fixed as part of this prep — no action needed:

**iOS**
- `PrivacyInfo.xcprivacy` — required-reason APIs (FileTimestamp `C617.1`, SystemBootTime `35F9.1`, UserDefaults `CA92.1`), `NSPrivacyTracking=false`, email+credentials declared app-functionality. Registered as a bundle resource in `project.yml`.
- 1024 marketing icon **alpha flattened** (ASC rejects transparent marketing icons at upload) — both the asset catalog and the `icons/ios` source. Verified in a built bundle 2026-08-03: the 1024 entry is `Opaque: True` with PNG colorType 2 (no alpha channel at all). The *runtime* icons do carry an alpha channel (`Opaque: False` in `assetutil`), but their alpha range is 254–255 — anti-aliasing from the downscale, not real transparency — which is normal and not a rejection cause. Don't "fix" it on the basis of an `assetutil` glance alone.
- `NSLocalNetworkUsageDescription` (the LAN Hub URLs trigger iOS's local-network prompt) and `ITSAppUsesNonExemptEncryption=false` (pre-answers export compliance).
- iOS 16 deployment target; UIScene lifecycle adopted; App Intents shipped.
- **Paid surfaces hidden in the iOS build** (guideline 3.1.1). `VITE_HUB_HIDE_PAID_SURFACES=true` is set on both iOS frontend builds in `mobile-build.yml`. It hides the Core Server banner, the custom-domain picker and the price labels, and swaps the purchase and plan-upgrade copy for `…_PAID_HIDDEN` text (covered by `packages/frontend/src/lib/paid-surfaces.test.ts`). Web, desktop and Android keep every surface. Not hidden: the Hub's own install and address refusals, which come from the server, and two pairing messages that name paid apps. The catalogue does not flag paid apps, so they stay listed, and the Hub refuses an install the organization is not entitled to.

**Android**
- `allowBackup=false` — the Hub session token was riding Google auto-backup.
- Release `signingConfig` loader (`keystore.properties`, gitignored) + a secrets-gated **release AAB** job.
- Adaptive icon (`mipmap-anydpi-v26`) — Android 8+ was masking the legacy PNG.
- `windowSoftInputMode=adjustResize`.
- Already compliant: `targetSdk=36` (Play's floor for new apps and updates as of 31 Aug 2026 is 36), `minSdk=24`, R8 + proguard on release, `usesCleartextTraffic=false` in release, INTERNET-only permissions.
- Sign-in uses Chrome **Auth Tab** (`androidx.browser` 1.9.0), the Play-accepted equivalent of the iOS `ASWebAuthenticationSession` sheet. Custom Tabs is the fallback when the browser has no Auth Tab or the URL is `http`. The manifest `queries` Custom Tabs so Android 11+ can see Chrome.
- 16 KB page size: `useLegacyPackaging = false` plus a `max-page-size=16384` linker flag for the 64-bit ABIs, emitted from `src-tauri/build.rs`. NDK r27 and older still produce a Play rejection without the flag. Play requires it of updates from 2027-02-01, and both workflows check it: Mobile Build runs `zipalign -c -P 16` and `scripts/check-android-16kb.py` (every 64-bit library's ELF LOAD alignment) on the debug APK; Mobile Release runs the script on the bundle and requires `PAGE_ALIGNMENT_16K` in its bundletool config before anything goes to Play.

**Security / UX**
- **Self-updater gated off mobile.** `isTauri()` is true on iOS/Android, so the desktop update checker was mounting there and polling our own release feed from inside a store-shipped app — it can only offer `.dmg`/`.exe` artifacts a phone cannot install, and self-updating outside the store is an App Store rejection (2.4.5 / 3.2.2). It stayed silent only by accident: the mobile Rust shell never registers `get_desktop_release_version_command`, so the invoke rejected. The gate is now explicit (`canSelfUpdate()`) and covered by tests, so adding a version command later can't silently arm it.
- Removed `tauri-plugin-notification` (zero callers, but it added POST_NOTIFICATIONS/RECEIVE_BOOT_COMPLETED/WAKE_LOCK to the manifest).
- CSP: dropped bare `http:` from `img-src`.
- Fixed the infinite "Connecting…" trap when a stored Hub is unreachable.
- Sentry enabled + correctly tagged (`ios-web`/`android-web`) on mobile.
- a11y: input labels, real 44px touch targets, pill contrast.
- Companion Account settings and the published privacy policy are reachable
  from the shared Hub Settings UI; the account link opens the Portal and does
  not delete anything until the user completes the Portal confirmation flow.

---

## 3. Store metadata to fill in

**App Store Connect**
- Privacy labels: *Contact Info → Email Address* (linked, App Functionality) and credentials. **Not** used for tracking → no ATT prompt. Add *Diagnostics* only if you keep Sentry on for store builds (it's now enabled in CI builds — decide, see §4).
- Export compliance: standard TLS → exempt (pre-answered by `ITSAppUsesNonExemptEncryption`).
- Screenshots — **including iPad** (the app currently ships universal; see §4).
- Review notes: demo credentials + the native-capability list from §4.

**Play Console**
- Data safety: Email (collected, required, account management, encrypted in transit, not shared, not sold); password transmitted but never persisted; on-device: Hub URL + session id. No analytics/ads SDKs.
- Content rating (IARC — utility, no UGC, no ads → Everyone/PEGI 3), target audience **18+ / not child-directed**, store listing assets (512 icon, 1024×500 feature graphic, ≥2 phone screenshots).
- Account deletion URL: configure a public web resource that clearly explains
  how to request deletion and links to Companion Account settings. Test it
  while signed out and confirm it remains usable without installing the app.

---

## 4. Decisions to make before submitting

**a) How App Review signs in** (blocker §1.5). Best → worst:
1. **Dedicated review account + an always-on fleet Hub.** `appreview@ci.computer` on the production Portal with one fleet appliance registered to it. Fleet Hubs are already publicly reachable at `hub-<device>-<org>.ci.computer` via the Portal tunnel, so the reviewer needs no LAN access. Mostly ops work — **recommended**.
2. **In-app demo/sandbox Hub mode** (mock device + canned data). More engineering, but permanently removes the hardware dependency from review.
3. Review notes + a demo video — weakest; reviewers routinely reject when they can't drive the app.

**b) Apple 4.2 "minimum functionality."** A Tauri app rendering a React SPA carries **real rejection risk**. Genuine mitigations to cite in review notes: the SPA is **embedded** (not a browser pointed at a website — it's a native client for the user's own appliance), 5 native **App Intents** + AppShortcutsProvider (Siri/Shortcuts/Spotlight/Action Button), `cihub://` deep-link SSO + pairing. A widget or push would harden this further ([`ROADMAP.md`](./ROADMAP.md) phases 2-3).

**c) iPad.** The project ships `TARGETED_DEVICE_FAMILY="1,2"` and declares iPad orientations, so review **will** run it on iPad and iPad screenshots are mandatory — with no tablet layout work done (responsive Tailwind only). Either budget an iPad pass or set iPhone-only. Same question for the Leanback/AndroidTV launcher category in the Android manifest.

**d) Sentry on store builds.** ⚠️ *This decision was already made in code — the
doc previously said the opposite.* `sendDefaultPii` is **`false`**
(`packages/frontend/src/lib/sentry.ts:306`, with the comment "No PII, matching the
rest of the fleet"), so no IP or PII is attached. What still reaches Sentry is
`setUser(device_id)`, **browser tracing** and **Session Replay** (masked text,
blocked media) — see `sentry.ts:296-299`. That is more than "errors only", so the
privacy answers must still declare **Diagnostics**; the open question is only
whether Replay stays on for store builds, not whether PII is sent.

**e) Sign in with Apple (4.8) — currently N/A.** Login is exclusively to our own service (CI-Portal better-auth: email/password + passkey + its own OIDC, **no** social providers). Own-account systems are exempt. ⚠️ If the Portal login page ever gains a third-party social button, 4.8 attaches immediately and Sign in with Apple becomes mandatory.

---

## 5. Release process

```bash
# Android: Desktop Release sends every production release to Play's internal track.
# It needs packages/mobile/play-notes/<version>.txt, the notes Play shows with the build.
# By hand: a dry run builds an unsigned bundle; rehearse=sign signs it;
# rehearse=play-draft also commits a Play draft that reaches nobody:
gh workflow run mobile-release.yml --ref dev -f version_name=0.3.17 -f rehearse=play-draft
# iOS: dry-run (the default) builds an unsigned device IPA; sign needs the §1 secrets;
# sign-and-upload (dev only) also sends it to App Store Connect / TestFlight.
gh workflow run mobile-build.yml --ref dev -f ios_release=sign-and-upload
#   companion-hub-ios-appstore-ipa-attempt<n>
```

- **Versioning:** Android takes the Hub release's version as `versionName` and a version code from the clock (minutes since 2026-01-01), both set by `mobile-release.yml`. For iOS, bump `version` in `tauri.conf.json`; iOS gets it via `scripts/set-ios-version.mjs`, which synchronizes Tauri config, `project.yml` and the app's and the widget's committed `Info.plist`. CI stamps a date + workflow run + attempt build number, then checks every source. Run `node scripts/set-ios-version.mjs --check` to catch drift.

> ⚠️ **Do not use tauri's `--build-number` flag for App Store builds.** It
> *appends* to the app version rather than replacing the build number, so
> `--build-number 4242` yields `CFBundleVersion = 0.1.0.4242`. Apple allows at
> most **three** period-separated integers, so ASC rejects that at upload.
> Verified 2026-08-03 by inspecting the resulting `.xcarchive`. The
> `set-ios-version.mjs` step in the `ios-release` job exists precisely because
> the built-in flag can't be used here.
- **Device-validation caveat:** the current TestFlight build is available to internal testers. Deep links from the system browser (`cihub://auth` SSO), App Intents via Siri, and the local-network prompt still need device testing and feedback before claiming those paths verified.
- **Last simulator verification:** 2026-08-03, Xcode 27.0 / iOS 27.0 sim (iPhone 17 Pro), against `dev` after the mobile PR merged. App installs, launches, stays alive, loads all webview assets over the `tauri://` scheme with no failed loads or JS errors, and boots the SPA (confirmed by the `i18nextLng` key appearing in the app's WebKit `localstorage.sqlite3` — React/i18next only writes it after mount). `cihub` is registered in the built bundle's `CFBundleURLTypes`, and the app survives an incoming `cihub://` deep link. Note `simctl io screenshot` renders the WKWebView layer **black** — that is a simulator capture artifact, not a blank screen; verify via the storage/log evidence above or Safari ▸ Develop.
- **iOS + Xcode 27:** the vendored `swift-rs` workarounds in [`README.md`](./README.md) date from `swift-rs` 1.0.7; 1.0.9 is locked now and has its own Xcode 27 handling. CI builds with Xcode 26 by default; `xcode_version=27.x` has not been run.
- **From April 2027** App Store uploads must be built with the iOS 27 SDK. The project already has a deployment target of 16 (15 is the floor), a launch storyboard key and a UIScene manifest; what is left is a green Mobile Build with `xcode_version=27.x` and then making it the default.
