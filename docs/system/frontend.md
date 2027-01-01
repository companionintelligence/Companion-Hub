# Frontend system — Companion Hub

> **Purpose:** React SPA — dashboard, app store, settings, hub startup gate, real-time logs.
> **Scope:** `packages/frontend/` — React Router 7, TanStack Query, hub-status, API client.
> **Key paths:** `packages/frontend/src/components/hub-status/`, `packages/frontend/src/modules/`, `packages/frontend/src/lib/`
> **Commands:** `cd packages/frontend && pnpm test`, `pnpm run local` (root, port 5004/5005)
> **Owner persona:** code-quality + maintainability
> **Last updated:** 2027-01-01 (private activities on Home)
> **Related:** docs/system/desktop.md, docs/DESKTOP-UI-ARCHITECTURE.md, docs/system/e2e.md

---

## Layout

```
packages/frontend/
  src/modules/          Page-level features (dashboard, app-store, settings, …)
  src/components/       Shared UI (hub-status, layouts, providers)
  src/lib/              API fetch, tauri probes, session, theme
  src/api-client/       Generated OpenAPI client + TanStack Query hooks (generator-owned)
  routes/               React Router route definitions
```

## Shared controls and spacing

Hub reads the CI Common color schemes, corner radii, type and spacing from the token files pinned in `packages/frontend/ci-common.vendor.json`. Use the vendored `ci-icon-button.css` via `Button size="icon"` and give each control a localized accessible name. Keep all four token entries and the design linter on the same release. Update their refs, then run `node scripts/vendor-ci-common.mjs --from ../CI-Common --package @companionintelligence/tokens` and repeat with `--package @companionintelligence/config`. Run `node scripts/vendor-ci-common.mjs --check` to verify the copies.

Use `CardTitle` with its optional `icon` for section headings. The icon stays decorative and the heading retains its text. Fields share their focus and surface styles in `src/components/ui/field-styles.ts`. The built-in padding on a card responds to the viewport. `src/lib/utils.test.ts` covers how compact overrides combine with these utilities.

Settings keeps its tabs in one scrollable strip. Longer translations can overflow the strip without widening the page. The two personal controls share a row on wider screens, then stack on phones. The tab names, role restrictions and active-tab scrolling are covered in `src/modules/settings/pages/settings-page.test.tsx`.

## Signed-in Home

The header already names the Hub and links to Resources. Home reads CPU, disk and system memory from the same system query as the layout. A measured zero has an accessible progress value. A missing measurement has a dash and any available platform guidance. When a refresh fails, Home shows the previous snapshot with its timestamp and a retry for the failed query. The app list and the system figures can each recover independently.

The grid and list use the same installed apps and keep their search when switching views. Both pair a status label with its icon (`src/modules/dashboard/components/simple-app-tile.test.tsx`). App names, identifiers and reported addresses are searchable. Search changes the displayed apps only. Batch actions keep the full installation scope and confirmation dialog. Setup, pending requests, the install queue and domain restart warnings stay outside search. Guest tiles keep their own layout and address controls.

Private activities appears for signed-in users with a supported official installation. **Check setup** asks the Hub for availability, pool status and cloud policy. It checks each running app’s public `/companion-activities.json` marker for a matching app identifier and protocol version 1, without credentials, redirects or a referrer. Serve that file as JSON and allow cross-origin reads of this public file only. An absent, blocked or old marker leaves that app unavailable. Results expire after one minute and reset when the installation changes.

**Continue in Memory** opens the verified Memory origin at `/places#activities`. No activity data, account token or model prompt travels in that link. The other apps and optional models can each be unavailable while Memory remains usable. Routing information describes Hub settings at the time of the check. It cannot guarantee that a specific model will answer. See `src/modules/dashboard/components/activity-card.test.tsx` for coverage.

## Dashboard scroll

Authenticated pages never scroll the window. `<main>` starts below the fixed header (a margin, not padding, so the header never covers its scrollbar), and its page wrapper is `flex-1 min-h-0`, so a page gets exactly the height below the header and banners. Keep the `min-h-0`: without it the wrapper grows to fit its content, every page's own scroller stops scrolling, and `<main>` scrolls everything instead, including the store sidebar.

Page scrollbars sit at the window's right edge, as in Portal, while content stays in a centred column. `<main>` spans the window and its `dashboard-column` utility (`src/styles/globals.css`) pads the content into the column that `container mx-auto px-2 sm:px-4` used to make. `--page-gutter` is the distance from the window edge to that column.

- A page that has its own scroller (the store pane, Home, Settings, the custom app pages, port expose) marks it `data-page-scroller="<name>"` and makes it `relative`. Without `relative`, absolutely positioned descendants such as Radix's hidden form inputs are placed against `<main>`, overflow it, and make it scroll as well.
- The same scroller takes `page-scroller-edge-<n>`, which stretches it over the gutter to the window edge and pads its content back into the column; `<n>` is its own end padding in spacing units. No element between it and `<main>` may clip overflow (`overflow-hidden` and the like): the scrollbar would be laid out at the window edge but not drawn. `src/components/layouts/dashboard/page-scrollers.test.ts` checks both.
- A page without its own scroller (app details under `/apps`, Resource Monitor) scrolls `<main>`.
- The store sidebar's category list scrolls on its own, with a visible scrollbar, when the window is too short for it.

`usePageScrollRestoration` (`src/lib/hooks/use-page-scroll-restoration.ts`) handles `<main>` and the marked scrollers of the page on screen. The page wrapper carries `data-page-key`, and the hook ignores a page that is still animating out. React Router's `<ScrollRestoration />` only tracks the window, and `<main>` and the store pane outlive their child routes.

- A PUSH or REPLACE that changes the path or query opens at the top.
- Back/forward returns each scroller to where that entry left it, retrying briefly while the page is still loading.
- A same-URL REPLACE (pages syncing their query) leaves the scroll alone, and the entry keeps its saved offsets under its new key.

Offsets are in memory, so a reload starts at the top.

Scrollbars use the tokens package's `::-webkit-scrollbar` styling: an `--accent` thumb on a `--muted` track, with no arrow buttons. `src/styles/globals.css` resets the tokens' `scrollbar-width` / `scrollbar-color` where the webkit pseudo-elements exist. Otherwise Chromium draws a thin native scrollbar with arrows, and WebKitGTK (the Linux desktop app) draws a GTK overlay scrollbar. `src/lib/scrollbar-hover.ts` marks the scroller whose scrollbar is under the pointer (`data-scrollbar-hover`), so the thumb shows faded while the pointer is anywhere on the track. The same rule sets a custom property on the element, because WebKit only repaints a custom scrollbar when the element's own style changes.

## App Store addresses

The address decides what the App Store shows: `category`, `store` and `q`, the search. `useStoreBrowse` (`src/modules/app/helpers/use-store-browse.ts`) reads them for the store page and its sidebar, and its `show()` opens the next address for every click and search. Don't keep a second copy of the view that writes back to the address: with two copies, a click on an app's page went back to Featured.

- An address with neither a category nor a search opens Featured. The full list is `category=all`, so a reload or a link keeps it.
- Featured runs no search. Searching there opens the full list, and choosing Featured empties the search box.
- Featured and Alternatives only ever hold the official store's apps. Choosing another store there opens that store's full list, and so does an address that names only another store.
- A store card's link carries the view to the app's page, where the sidebar starts from it.
- `useAppStoreState` only remembers the last view the store page showed. The cards use it, and so do an app page whose address names no view and the store page while it animates out, when the next page's address is already in place.
- `src/modules/app/pages/__tests__/app-store-browsing.test.tsx` walks through this with the real router.

## Avatar window

**Open neural window** opens the running app at `/?mini=neural`. It appears on
official Avatar Companion installs from `cihub_app_version` 4 and Spatial Companion
installs from 5. Use **Update** to install a compatible image on an older Hub app.
Refreshing the store alone leaves the installed version unchanged. A browser can
open a small window or a tab. Native Hub opens the system browser. The app image
must support this route. The button uses Hub's availability result and passes no
Hub session or camera permission. A local HTTP address can limit camera access.

Tests live in [AppActions](../../packages/frontend/src/modules/app/containers/app-actions/app-actions.test.tsx), under “Avatar neural window”.

## Marketplace compatibility disclosure

The app-details information panel renders the optional `gpu_requirements` block
from the Marketplace manifest. It shows the accelerator type, whether the GPU
is required or optional, supported host platforms, and the declared minimum
VRAM before the user starts an install. This is a disclosure layer; lifecycle
preflight remains the enforcement point for host-device availability.

An app whose listing names processors (`supported_architectures`), but not this Hub's, says **Not
available for this Hub's computer** (`APP_CARD_NOT_AVAILABLE`) on its store card and in the Alternatives
view. It is a label only: nothing is hidden, sorted or blocked by it.

- The rule is `isArchitectureSupported` (`src/modules/app/helpers/architecture-support.ts`), the same one
  that greys out Install on the app's page. The Hub refuses every one of these installs, even where Docker
  could emulate the processor. An app that lists both processors gets no label, also if it runs emulated.
- There is no label for an installed app, for a listing without processors, or while the Hub's processor
  is unknown. Use `useHubArchitecture()` for that last one: the app context says `amd64` until it has loaded.
- Store cards read the processors from the listing. Portal's alternatives don't name them, so
  `MarketplaceService.getStoreAlternatives` adds them from the catalog in memory, or from the last synced one.

## Hub status gate

`packages/frontend/src/components/hub-status/hub-status.tsx` blocks the Tauri UI until the Hub API is healthy. **iOS/Android** (the thin-client app, including `ios:dev` / `android:dev`) skip this local-Hub gate and go to `/connect` until a remote Hub is chosen. **Mac / Linux / Windows** (browser or desktop Tauri) always set up a Hub the normal way — registration, login, onboarding. Do not send those clients to cloud connect.

Key behaviors agents must preserve:

- API probe (`/api/health/live`) is the UI gate — not Docker container state alone
- `sessionStorage` steady-state across reloads
- User-initiated reload uses `revalidate()` instead of `window.location.reload()`
- Optional sidecars (Tailscale, cloudflared) must not block `all_ready` or regress UI to startup screen
- The starting, "hasn't finished starting", stopped and couldn't-start screens are one `StartupScreen` card that must look and read the same as the desktop bootstrap page (`packages/desktop/bootstrap/`), because the app hands over from that page mid-startup. Change both together. `docs/system/desktop.md` describes the data both read from `get_startup_progress_command`.
- The Hub container can be newer or older than the desktop shell, so `readStartupProgress` treats fields an older shell leaves out as false, null, or (for Docker) available.
- Restart Hub needs `restart_hub_command` on the desktop IPC allowlist (`packages/desktop/src-tauri/permissions/allow-hub-page-commands.toml`). On an older shell without it, the screen starts the Hub instead.
- When Docker doesn't answer (`daemon_unavailable` or `error`, not a missing CLI or a refused permission) and the shell reports `docker_engine: wsl-engine`, the Docker screen says WSL stopped the engine and offers **Start engine** (`start_wsl_engine_command`) instead of Docker Desktop's steps. An older shell reports no engine and gets Docker Desktop's steps, as before.
- These screens show while the Hub that serves the page may be down, so `SetupPageShell` inlines its logo into the bundle (`src/assets/hub-logo.png?inline`, the file the bootstrap page ships) instead of loading `/hub.png` from the Hub. Both files, `/hub.png`, and the favicons are mirrors of `packages/frontend/hub-brand/`, the Hub's own mark; `pnpm --filter frontend brand:sync` rewrites them and `brand:check` fails on drift. The `brand/` folder next to it is the vendored Companion Intelligence company logo, not the Hub's.

Tests: `packages/frontend/src/components/hub-status/hub-status.test.tsx`, `packages/frontend/src/components/hub-status/__tests__/hub-status-wsl-engine.test.tsx`

## API client

- Generated from backend OpenAPI: `pnpm run gen:api-client`
- `packages/frontend/src/api-client/` is **generator-owned**: `gen:api-client` wipes the directory and rewrites it from `packages/backend/src/swagger.json` (see `openapi-ts.config.ts`). Never hand-write a file there. A committed one survives only until the next regeneration, then shows up as an unexplained deletion in someone's diff, and restoring it by reflex re-arms the trap. Hand-written wrappers over the generated SDK belong in `src/lib/api-routes/` — for example `named-status-routes.ts`, which names the generator's numbered `getStatusN` operations.
- `pnpm run check:openapi` (CI's "Check OpenAPI drift" step) generates `swagger.json` and then the client into temp folders, and fails when either differs from what is committed. It never writes to the tree. Commit the regenerated client with the `swagger.json` change that caused it.
- Tauri release builds probe local ports via `packages/frontend/src/lib/tauri-hub-probe.ts`
- Session refresh: `packages/frontend/src/lib/hub-session-refresh.ts`
- Local Vite (`:5005`) must probe same-origin `/api/health/live` (the Vite proxy) before a leftover Docker Hub on `:5002`. Do **not** bind the API client to `:5004` or `:5002` — `/api` stays same-origin on `:5005` so the session cookie survives. Binding it was a 401 → full `/login` reload → "Connecting to local API...". HubStatus on `:5005` must ignore Docker compose status (that is the appliance stack). Featured (`GET /api/store/featured-bundle`) is served through that Vite proxy.
- Companion Account flows (`packages/frontend/src/lib/hub-auth-flow.ts` — do not mix):
  - **`mobile-cloud-connect`** — iOS/Android `/connect` only. Portal PKCE (`oidc.ts`) → `openAuthSession` (iOS in-app `ASWebAuthenticationSession` sheet, Android system browser) → `cihub://auth/callback` → `deep-link-oidc`. Not Hub `/portal/start`.
  - **`mobile-hub-sso`** — iOS/Android `/login` after a Hub is chosen. `{remoteHub}/api/auth/portal/start?desktop=1` via `openAuthSession` → `cihub://auth?token=…` → `deep-link-auth`. Never localhost. Button + `openAuthSession` so WKWebView stays mounted and iOS never jumps out to Safari.
  - **`desktop-hub-sso`** — Mac / Linux / Windows Tauri while the Hub is running. Same-origin (Vite `:5005` or packaged `:5002`) `/portal/start?desktop=1` in the system browser → `cihub-dev://` / `cihub://` → desktop-exchange on that Hub. Button + `openAuthInSystemBrowser`, never an `<a href>`: a same-origin anchor is left alone by the Providers link interceptor, so it navigates the app's own webview and unmounts `useDesktopPortalAuth`, the only code that exchanges the one-time token. While the window is signed out, the hook has the shell (`announce_desktop_sign_in_wait_command`) tell the Hub every 60 s that the desktop app is waiting, so a Chrome loopback callback can hand off into Tauri. The shell sends that from Rust with a proof made from the host-local key, so the page never holds it, and only a caller that can read the Hub's `state/settings.json` can set the flag. It does this only for a window on loopback at the Hub's API port, and writes each change in the outcome to `desktop.log`. A signed-in window's `session-hint?desktop=1` heartbeat clears the flag. `session-hint` names an account only to a signed-in caller, so the heartbeat keeps the window's own account in `ci-hub.portalAccountEmail` for the sign-in screen.
  - **`browser-hub-sso`** — any browser on a Hub (including a phone browser). Same-origin `/portal/start` with no `desktop=1`; cookie session. On **loopback**, this is handed to `desktop-hub-sso` while the desktop app is open and signed out (10 min). A sign-in on any other address stays in the browser. Sign the desktop app in, or stop it, to test a real browser cookie session on loopback. Product origin is **`:5002`**; `:5005` is source-dev only — see `docs/system/desktop.md` ("Two stacks — do not mix").

## Desktop app release

Settings → System → **Desktop app** offers the newest desktop installer for the computer you are on. The download servers (`dl.ci.computer` for a `production` build, `dl-dev.ci.computer` for every other build) send no CORS headers, so a browser cannot read them. A plain browser asks its Hub instead: `GET /api/system/update/desktop-release` with the page's build environment, platform, and architecture. The Hub reads only those two servers and reuses an answer for five minutes. A production Hub (`CI_HUB_ENVIRONMENT=production`) reads only `dl.ci.computer`, whatever the page asks, so it never offers a dev build.

- The architecture comes from Chromium's client hints (`getHighEntropyValues(['architecture'])`) where the browser has them, because every Mac browser's user agent says "Intel Mac". Safari and Firefox have none, so a Mac gets the Apple silicon installer there.
- A phone or tablet browser gets no installer and does not ask the Hub. `isMobileUserAgent()` catches iPhone, iPod, Android, and an iPad, including an iPad that reports itself as a Mac (it has touch points). Without that check, an iPhone's user agent passes for macOS and an Android one for Linux.
- A browser on a Hub with no listener token, like a `cihub` install, gets a card with no download or update steps. It says the Hub was installed with `cihub` and tells someone who can manage the Hub to use the Hub stack card or `cihub pool update`. `GET /api/system/update/host-listener` says so with `desktopApp: false` and the card waits for that answer. The desktop window always has the card. See [DESKTOP-AUTO-UPDATE.md](../DESKTOP-AUTO-UPDATE.md).
- The desktop app asks the Rust shell (`check_desktop_update_command`). When that fails it still reads the servers directly, and so does the phone app, which always lands there. Routing that fallback through the Hub would make the phone app offer desktop installers.
- The Rust shell (`check_desktop_update_naming_installer` in `updater.rs`, behind `check_desktop_update_command`) names this computer's own installer for the newest version, whether or not it is newer than the running app: the `.deb` on Debian, Ubuntu and their family, the `.rpm` on Fedora, RHEL and theirs (from `ID` and `ID_LIKE` in `/etc/os-release`). When that file doesn't place the distro, as on Deepin or without the file, the installed package manager decides: `dpkg` with `apt` for the `.deb`, then `rpm` with `dnf` or `yum`. `dpkg` or `rpm` alone doesn't count, since Arch packages both as tools. With neither it wants an AppImage, which releases don't build. It names only that format, for an update too: another format would install a second copy or not at all. Releases build no AppImage, so Arch used to get the `.deb` with `apt` steps. When a newer version has nothing in this computer's format, the Desktop app card says so and opens that version's GitHub release, which lists every installer (`desktopReleasePage` in `update-service.ts`: `/releases/tag/v<version>`, or the releases list without a version; `/releases/latest` would skip pre-releases). Versions compare by semver precedence (`compare_semver` in `hub_env.rs`, shared with the stack image pin), so `0.3.6-rc.1` is older than `0.3.6`. A build ahead of its download server gets none, since that release would downgrade it, and a manifest it can't read only leaves the installer out. It also sends `packageFormat`, which tells the page that it looked. Desktop apps from before that named no installer whenever nothing was newer. For them, the Desktop app card asks the Hub (`checkForUpdates(version, { askHubForInstaller: true })`) when this computer runs the newest version, and keeps the answer only when it is for that version. The Hub picks from every format, so on Fedora it names the `.deb`. It isn't asked when the desktop app sends `packageFormat`. In production the up-to-date card meets only desktop apps of its own release or newer, so that case is left to dev builds. The install step reinstalls the version this computer runs (`apt install --reinstall`, `rpm -U --replacepkgs`), which apt would otherwise skip and rpm refuse, and says it installs that version again. Nothing asks the Hub or the download server about a newer version the shell found no installer for: they could only name another format. A release older than the running app gets no download at all. With nothing to offer, the card says only that the app is up to date. The update notice in `use-update-checker.tsx` doesn't ask the Hub: it also runs on the signed-out pages, where the Hub answers with a 401 and a 401 signs the page out. It looks up no installer for the version already running either, since it only shows a newer one. The CLI, the update listener and `perform_desktop_update_command` call `check_desktop_update`, which skips that manifest read.
- `desktop-release.ts` in `@ci-hub/common/types` holds the server choice, the installer choice, and the URL trust check for both the Hub and the page, so the page accepts the installer the Hub returns.
- The install steps under the button never say to remove the app first. Removing the Linux package runs the installed release's cleanup (deb `postrm` on `remove`/`purge`, rpm `postun` at `0`). That takes the Hub and every app down, and an older release's also deletes the Hub's database, every app's data, and the Hub's folder. The steps install over it: `sudo apt install "./<file>"`, `sudo rpm -U "./<file>"`, or `chmod +x "./<file>"` for an AppImage. `<file>` is the download URL's last segment, decoded (`Companion Hub_0.2.78_amd64.deb`, with a space), and the step shows no command when the name has anything but letters, digits, spaces, `.`, `_`, `+` and `-`.
- In the desktop window, an available update installs in one click: `installDesktopUpdate()` in `update-service.ts` calls the app's `perform_desktop_update_command` and reports `get_update_progress_command`. The updater stops the Hub during the update (older releases before they install, current ones once the update is installed), so `HubStatus` keeps the page while `isDesktopUpdateRunning()`, and a failed call starts the Hub again when its API doesn't answer. Then the card offers the download and the manual steps, unless the app had reported `done` or `relaunch`: the update is installed and only the restart failed, so the card says to quit and reopen the app. See [`DESKTOP-AUTO-UPDATE.md`](../DESKTOP-AUTO-UPDATE.md).
- The card never says the desktop app isn't running. The Hub can't reach the listener of any desktop app up to 0.2.77, so an unreachable listener says nothing about the app. A browser gets where to update instead: Companion Hub on the computer that runs the Hub, or `companion-hub update` there.

## A waiting update

While a newer version waits, Settings carries a dot: on the gear, on the phone's menu button and on Settings inside that menu, and on the **System** tab. The gear then leads to that tab, which has the button. `useWaitingUpdate()` decides, and `UpdateDot` draws it and says the version to a screen reader. There is nothing to close. The dot goes when the version changes.

- It follows the update button on the Hub stack card: only someone who can manage the Hub sees it, by the same version comparison, and not when `GET /api/system/update/blocked` says this Hub refuses the update. A Windows Hub is the exception, because the card then says how the desktop app installs it.
- A version that ran on this Hub and did not work gets no dot (`failedUpdate.tried`). The next one does.
- The page asks for the newest version when it loads, when its tab is shown again after 15 seconds or more, every hour, and when the Hub greets it again after a restart (`hub_hello`).
- In the desktop window it also stands for a newer desktop app, for everyone at that window. `useUpdateChecker()` puts what it found in `useDesktopUpdateStore`.

On Windows the desktop window also shows `DesktopUpdateBanner` at the top of the page, because nothing else updates a Hub there: the daily check leaves it alone. The banner stays until the update is installed or the person chooses **Later**, which holds until the next version. On macOS and Linux the window shows a short notice once per version instead.

The tests are `use-waiting-update.test.tsx`, `header.test.tsx`, `settings-page.test.tsx` and `desktop-update-banner.test.tsx`.

## Product name

The UI calls the app Companion Hub, the desktop app's `productName` in `tauri.conf.json`. `APP_NAME` names it in the desktop title bar (`components/titlebar/titlebar.tsx`), the document title (`root.tsx`, the browser tab) and the startup gate's heading (`components/hub-status/hub-status.tsx`). The desktop bootstrap page (`packages/desktop/bootstrap/`) and the PWA manifest (`public/icons/site.webmanifest`) spell it out themselves. `titlebar.test.tsx` fails when a translation file says "CI Hub" again. Names the backend sends, like the Hub's own row in the resource monitor, still say CI Hub.

## Help links

**Help** in the header, and in the phone menu, opens the docs page on getting help. Guests have it too. Three screens without a menu show the same link as **Get help** (`GetHelpLink`) while they report a problem: the startup screen, the pairing page, and the setup wizard's last step.

Links to the docs take their address from `src/lib/docs-links.ts`. Keep `target="_blank"` on them: in a browser the Hub stays open beside the page, and in the desktop and phone apps the page opens in the person's own browser.

## Toasts on the sign-in pages

Toasts sit at the bottom centre, except on the pages that show the sign-in card (`/login`, `/register`, `/reset-password`, `/device-registration`). There the bottom of the window holds the form's last rows and the desktop app's restart notice stays until it is answered, so `toasterPlacement()` in `components/ui/Toaster/toaster-placement.ts` puts them at the top, below the title bar. `root.tsx` passes it to the Toaster for the current path, so a toast still open after signing in moves back to the bottom. `Toaster.tsx` keeps the Portal's look; its only difference is the hidden-window guard below. In a short window (the desktop app's smallest, 615x461) the page scrolls under the notice, so the rows near the card's top hide behind it until you scroll back up.

## Toasts before the desktop window is shown

On Linux the login autostart (`--login-start`) leaves the desktop window hidden in the tray. Until the window is first shown, WebKitGTK gives its page a 0x0 viewport. Sonner measures a toast's height once, when the toast mounts, and never again on resize, so a toast raised there came out thousands of pixels tall. Once the window opened, the toasts stacked behind the front one took that height and showed as a tall empty column. `Toaster.tsx` therefore renders nothing while the page has no width. Sonner keeps every toast raised meanwhile and replays the ones still open when the toaster mounts, so they appear when the window opens, measured at its real size, and one dismissed meanwhile stays closed. The guard looks at the width only. A window sent back to the tray after it has been shown keeps its width (WebKitGTK 2.52 reports it hidden at its old size), as does a background browser tab, so the toaster stays mounted there, its toasts keep their place, and one that was closing finishes closing. `Toaster.test.tsx` covers each of these. The Portal's and CI-Common's copies have no such guard: they never load in a window that has not been shown.

## One toast per repeated app failure

The Hub restarts apps on its own (an inference change, a trusted-proxy refresh), so an app it refuses to start can fail several times in a minute. `sse-provider.tsx` gives each app failure toast the id `app-failure:<appUrn>:<key>`. For a refusal the Hub can name (`rocm_kfd_missing`, `network_overlap`, `nested_bind_mounts`, `docker_hub_rate_limited`, `kvm_missing`, `kata_runtime_missing`, `nested_bind_mounts_update`) the key is the error code, since the message reads the same whichever command hit it. For any other failure it is the event (`start_error`, `restart_error` and so on). A failure that comes back while its toast is open updates that toast in place. Each update starts the toast's timer over, so a burst stays up until the last failure's time runs out. Once the toast closes (its time ran out, the user swiped it away, or its "see logs" or ROCm settings link closed it) the next failure gets the id `app-failure:<appUrn>:<key>:<n>`: sonner folds an update into a toast that is closing and then drops both, so reusing the id there showed nothing. Another app's failure, or a different failure of the same app, gets a toast of its own (`sse-provider.test.tsx`, "a failure that comes back while its toast is up"; `sse-provider.sonner.test.tsx` runs the repeat and the closing race against sonner itself). Public DNS and Tailscale toasts have no id.

## Styling

- Tailwind CSS 4 + Radix UI primitives
- UI style guide: `docs/UI_STYLE_GUIDE.md`
- iOS / Tauri mobile: `html.ci-mobile` sets `--safe-area-top` / `--safe-area-bottom` (WKWebView often reports `env(safe-area-inset-*)` as 0). The fixed Hub header and dashboard `pt` use `--header-offset`. Keep `viewport-fit=cover` in `index.html` and the root Layout. Do not pin `body` color/background with inline styles — theme tokens (`bg-background text-foreground`) must win in dark mode. Do not slide dashboard routes with Framer Motion (`translateX` + `opacity` paints a blank WKWebView). Radix Dropdown/Dialog/Select must be `modal={false}` on a phone so `react-remove-scroll` does not lock `body`. Phone navigation smoke: `packages/frontend/src/lib/ios-navigation.smoke.test.tsx` — add a case when you add a Hub overlay or a new authenticated route.

## Testing

- Vitest + Testing Library
- Mock Tauri via `window.__TAURI_INTERNALS__.invoke`
- Mock `@/lib/tauri-hub-probe` with `vi.hoisted` when intercepting module imports
- Phone navigation: `src/lib/ios-navigation.smoke.test.tsx` (WKWebView white-screen guards — not XCUITest)

## Cloud connect flow (iOS / Android)

**Terminology:** **Cloud connect flow** is the official name for the iOS/Android thin-client path that starts at **`/connect`**: sign into the Portal (Companion Account / PKCE), then pick one of your registered Hubs from the device list. It is **not** Hub registration, **not** desktop Tauri SSO, and **not** browser login on a Hub URL. Code gate: `usesCloudConnect()` in `mobile-connection.ts`; auth kind: `mobile-cloud-connect` in `hub-auth-flow.ts`. After a Hub is chosen, the app continues on **`/login`** (Hub SSO / password — separate flow).

The iOS/Android thin client signs into the Portal with PKCE and a `cihub://auth/callback` redirect.

- Desktop delivers the callback on `deep-link://new-url`. **iOS does not** — that event is desktop-only. The mobile Rust shell (`packages/mobile/src-tauri/src/lib.rs`) stashes the URL and emits `deep-link-oidc`.
- Safari → "Open with Companion Hub" often **cold-starts** the app. PKCE verifier/state are persisted in `localStorage` (`cihub.oidc.pending`) and `resumePendingOidcLogin()` finishes the exchange on `/connect` mount. The callback URL is peeked (not taken) in Rust and also mirrored to `cihub.oidc.callback` so a `/connect` reload cannot drop it. A warm return must not reload Vite — that killed the in-flight waiter.
- A WKWebView whose document is `cihub://…` or the mobile-dev `tauri://localhost` proxy is a blank black screen on iOS 26. `devUrl` is `http://lvh.me:5005` so the first load skips that proxy. Rust then `navigate()`s to `http://localhost:5005/connect` (ATS only auto-allows cleartext HTTP to `localhost`). Do not pass `--host 127.0.0.1`. Do not call `window.url()` / `navigate()` from overlapping background threads — wry 0.55 unwraps a nil `WKWebView.URL` and the Simulator shows the Apple "Reopen / Report" crash.
- ios:dev IPC: `capabilities/default.json` must list `remote.urls` for `http://localhost:*`. Without that, `event.listen` / `opener` are denied on the Vite origin and Sign in spins forever.
- iOS 26: Info.plist must use Tao's scene (`TaoScene` / `TaoSceneDelegate`, `UIApplicationSupportsMultipleScenes: true`). A "Default Configuration" with no delegate shows a black scene while the webview runs off-screen.
- Do not leave a debug HUD or a second "Connect to your Hub" splash on the phone. Bootstrap sends the user to `/connect` (cloud sign-in) or `/login` (chosen Hub). Switch Hub lives on `/login` and `MobileLoadError`.
- Cloud connect (`/connect`) is **iOS/Android app only**. The single gate is `usesCloudConnect()` in `packages/frontend/src/lib/mobile-connection.ts` (`VITE_HUB_RUNTIME=mobile`, `lvh.me`, or Tauri + iOS/Android). Mac / Linux / Windows — browser or desktop Tauri — never take that path. A leftover `cihub.isTauriMobile` session flag from sharing Vite `:5005` with ios:dev must not send desktop there (Linux/Windows UA and the desktop OS plugin both clear it). A phone *browser* on a Hub URL still uses normal `/login`.
- The iOS build sets `VITE_HUB_HIDE_PAID_SURFACES=true` in `mobile-build.yml` (both iOS frontend builds; Android, web and desktop leave it unset). `paidSurfacesVisible()` and `visibleCopyKey()` in `packages/frontend/src/lib/paid-surfaces.ts` read it: the Core Server banner, the custom-domain picker and the price labels are hidden, and purchase and upgrade copy switches to `…_PAID_HIDDEN` keys (covered by `packages/frontend/src/lib/paid-surfaces.test.ts`). Use those helpers rather than the flag itself, so each surface has one check.
- After OIDC, list Hubs with `GET /api/users/me/apps?slug=hub` (Bearer access token). `GET /api/devices` needs a better-auth session and returns 401 for the OIDC token. Email/password still uses `/api/devices`.
- Cloud-connect Companion URL is always `https://hub.ci.computer` (`DEFAULT_PORTAL_URL` in `mobile-connect/portal-client.ts`). That is independent of the Hub appliance's `CI_CLOUD_URL` / `CI_HUB_ENVIRONMENT`. Advanced can set a custom Companion URL. A previously persisted `hub.companionintelligence.com` is ignored so old installs migrate to production.
- Authorization codes are single-use. Safari + `/connect` resume both try the same code — exchange is memoized per code so the loser does not toast "invalid code".
- After a Hub is chosen, go to `/login` (not `/`). Root must not wait on the remote Hub's registration API on any mobile route.
- `I18nProvider` must not fetch `/api/i18n` on a phone — that `window.fetch` to the remote Hub never settles and leaves the exact "Loading…" screen. Use bundled `en`.
- Hub `/login` Portal SSO on iOS/Android uses the chosen Hub URL (not `localhost:5002`) with `desktop=1`, opened via `openAuthSession` (iOS in-app Safari sheet, Android system browser), so the phone returns via `cihub://auth?token=…` instead of navigating the WKWebView away from `/login`.
- The SSO button email is the **Portal user** from the OIDC `id_token` (or email/password), stored in `ci-hub.portalAccountEmail`. On a phone, that wins over the Hub's own `session-hint` answer.
- Hung Hub calls must not spin forever. I18n never gates on "Loading…". Root loader, `/home` session/app-context, and a 6s DOM watchdog all end in Retry + Switch Hub. The HTML boot strip also grows Reload / Connect if React never paints. Do not send a failed app-context load into onboarding.

Tests: `packages/frontend/src/modules/mobile-connect/oidc.test.ts`, `connect-page.test.tsx`

## Mobile home-screen widget

The mobile shell has a small native launcher widget alongside the React dashboard. iOS declares
the `CompanionHubWidgets` WidgetKit extension in `packages/mobile/src-tauri/gen/apple/`; Android
declares `HubQuickActionsWidgetProvider` in `packages/mobile/src-tauri/gen/android/`. Both expose
the fixed `cihub://intent/home`, `cihub://intent/connect`, `cihub://intent/switch`, and
`cihub://intent/settings` destinations and hand them to the app's existing deep-link router.

The widget contains no live Hub status or account data. It is deliberately a quick-action surface;
CPU, memory, container and app state stay in the authenticated dashboard. The Android unit tests
pin the supported destination list and reject arbitrary actions at
`packages/mobile/src-tauri/gen/android/app/src/test/java/computer/ci/app/hub/HubQuickActionsWidgetTest.kt`.

## Onboarding inference setup

`AiSetupStep` owns Step 3 of the FTUE: one “Set up inference” panel contains the backend choice,
the selected backend's readiness check, and the Ollama embeddings check when a host-served backend
is selected. Apple Silicon offers Ollama and oMLX. NVIDIA offers Ollama and vLLM. AMD or NPU offers Ollama and Lemonade. Manual mode is a decode endpoint and an encode endpoint. When the
operator confirms “Install & Finish”, `InstallStep` asks the desktop shell to install the chosen runner. oMLX is Homebrew. oMLX and vLLM pair with Ollama for embeddings. The Hub downloads the models ticked on Ollama, Lemonade and oMLX (`downloadModelIds`), and pins only Ollama and Lemonade ones (`ollamaSelectedModelIds`): oMLX loads a model on its first request. A vLLM model the server does not serve opens its Hugging Face page instead. `InstallStep` saves oMLX's key from the runner result (or the one typed in the oMLX card) with the preferences, then asks the Hub to start the downloads. In the desktop app, while the oMLX on the Mac answers and neither the Hub nor oMLX's settings hold a key, the oMLX card (here and in Settings > AI) offers once to set one (`OmlxAdminKeyPrompt`). The new key is stored in the Hub at once and shown once with a copy button, since it also signs in to oMLX's page at `http://localhost:8000/admin`. The wizard starts the Ollama and Lemonade ones earlier, while the operator picks apps, but leaves oMLX's to `InstallStep`: oMLX refuses a download without its key, which the Hub holds only after that save. A model unticked after the wizard queued its download (switching engines unticks the old engine's models too) goes to `POST /api/inference/models/pull/cancel` (`useModelPullOrchestrator`): the Hub drops it from its download queue or stops the Ollama download that is running. The wizard stops only a download it queued itself. When the Hub answers its start with `in_progress`, a bootstrap pre-pull or a Settings save queued that download. Unticking leaves it running. Lemonade finishes a download it has begun. The wizard shows the Hub's message saying so. A stop that does not reach the Hub is sent again on the next change to the ticked models. A model that has finished downloading stays (`use-model-pull-orchestrator.test.ts`, "a model unticked while it downloads"; `model-puller.service.test.ts`, "cancelPull"). **Dismiss** on a failed card in Settings > AI sends `onlyFailed`, so the Hub forgets the failed download and leaves a retry of it in the queue (`ai-settings.test.tsx`, "clears a failed download from its card with Dismiss"). A plain browser build does not
have a native process boundary, so it retains the manual setup and re-check flow.

`recommendedInferenceBackend` decides where the step starts. In the desktop window
(`isTauriDesktopApp`, which leaves out the iOS and Android app) the hardware's pick
(`backends.recommended`) stands whenever the app installs that engine itself, which means
`automaticRunnersForBackend` lists it and it isn't vLLM on Windows (the native installer skips
that). This keeps oMLX on an Apple Silicon Mac. In a browser tab, in the phone app, or for an
engine the desktop app can't install, the step starts on an engine that answers. One that already
has models (`backends.available[].modelsLoaded`) comes first, the hardware's pick ahead of the
rest. With no models anywhere it takes the hardware's pick if that answers, else any engine that
answers. With nothing answering the hardware's pick stands, except vLLM in the Windows desktop
window, which starts on Ollama because that is the engine the app installs there. The
**Recommended** badge goes with the choice. Settings > AI uses the browser-tab rule when no engine
is saved, even in the desktop window, because Settings installs no engine. The finish gate and the
runner install use the same desktop check, so the phone app waits for a ready engine like a
browser tab does.

On a computer the Hub rates `insufficient`, the step leaves out the engine and model panels, and
`SystemOverview` says what running AI takes. Setup asks for no cloud key, because the Hub ignores one
until `CI_HUB_ALLOW_CLOUD_FALLBACK` is `true`. Settings > AI shows the key fields (`CloudProviderCard`)
only then, or to remove a key saved earlier.

`InstallStep` runs in this order: runners, the preference save, the app install
requests, then the wait for model downloads and the pins. The preferences go before the installs
because an AI app gets its inference config when its install starts. The installs go before the
downloads so that **Continue** cannot drop them: closing the step stops the waiting, the pins, and
the progress polling, never a request that has not been sent yet. The Hub tracks a queued download
only once its turn comes, so the first save leaves out a chosen model still in the queue. When the
wait ends with a different answer, the step saves the model defaults again.

The wizard asks none of an app's own questions, and the Hub refuses an install that leaves a required
one without an answer, such as a password to choose. `InstallStep` therefore reads each app's listing
(`GET /api/marketplace/apps/:urn/listing`) and checks it with the rule the Hub uses, which is
`isInstallFormValid` over `@ci-hub/common/validation`. An app that needs an answer isn't requested,
unless the Hub already has it. Its row reads **Needs your answers**, and its button opens the normal
install dialog on the access mode picked in setup. The button works once the AI settings are saved,
because an app is installed with those. From the moment the dialog sends its request, the step follows
that app like the others. If the Hub refuses, the row asks again and says why. If the Hub's answer is
lost, the Hub may be installing the app all the same, so the row asks again only when the installed
list doesn't have the app a minute later. An app whose listing can't be read is requested as it is, and
a refusal for a missing answer turns it into such a row. Someone who continues without answering
installs the app from the App Store later. See `install-step.test.tsx` and
`install-step-answers.test.tsx`.

`InstallStep` shows its children between the apps and **Continue**. The page passes
`CrashReportsQuestion`, which asks once whether the Hub may send crash reports. It decides for itself
whether to appear: only while the app context holds no `allowErrorMonitoring`, for someone
`useHubAccess` lets manage the Hub, outside demo mode, and while `GET /api/config/telemetry` gives
`user-disabled` as its reason, since a saved choice changes no other one. Anything it can't find out
counts as a reason not to ask. A click on **Yes** or **No** saves the choice through
`PATCH /api/user-settings`. It isn't saved through `PATCH /api/acknowledge-welcome`, which also marks
setup as finished. The question reports nothing back to the wizard, so an answer that is missing, still
being saved, or refused never holds up **Continue**. See `crash-reports-question.test.tsx`,
`onboarding-page.test.tsx` ("the question about crash reports") and
[`telemetry.md`](../telemetry.md).

`RecommendationsStep` leaves out a pick whose listing names processors (`supported_architectures`) when
the Hub's isn't among them, because the Hub refuses that install. A pick the catalog hasn't synced yet
stays.

`RecommendationsStep` uses the Alternatives chart treatment for its optional app discovery section:
it shows a curated shortlist across ten categories, grouped in compact paired comparison rows. Category
counts, repeated column labels, and the agent-selection summary are intentionally omitted so this
optional section stays focused and compact. Portal or synced catalog metadata supplies the app icon
and display name, including tiny Portal/fallback marks for the private apps being replaced; canonical
CI Marketplace URNs keep every curated row selectable even before a local catalog refresh completes.
The page owns the only vertical scroll on the chart, and each compact row exposes a keyboard-accessible
checkbox with a category-colored fallback icon on mobile and desktop. The FTUE shell centers the Companion
Hub small mark (`/logo.svg`, the header's) in a squircle above its title, with the title block set down from the
top edge so the page header remains legible at phone widths.
Step 5 keeps Companion Memory as one keyboard-accessible checkbox on its option card; the step panel
itself is informational and does not add a second selection layer. Above the card it says that everyone
who can use an agent on this Hub can use what is in the memory you connect it to. Setup connects nothing.
That happens on the app's page, where `AppActions` says the same above **Connect Memory** and names the
person whose Memory the app already uses. It is text on the page because a phone shows no tooltip. See
`companion-apps-card.test.tsx` and `app-actions.test.tsx`.

## Hub Pool setup guide

`PoolSetupWizard` walks an operator through pairing Hubs. It is a Radix dialog, full screen on a phone, with four steps (`ready`, `find`, `connect`, `approve`) that the stepper labels **Check**, **Find**, **Connect**, and **Approve**. It adds no backend route: it calls the endpoints that **Settings → Network → Hub Pool** already uses, through the generated client. The one backend change is that `GET peers/discoverable` rows gained optional `os` and `online` fields, which the Hub cards show. The operator-facing description is [`hub-pool.md` → Set up a pool](../hub-pool.md#set-up-a-pool).

The code is in `src/modules/settings/components/pool-setup-wizard/`. `pool-setup-model.ts` holds the pure logic (readiness checks, first-step choice, failure classes, per-peer progress, the Home invitation rule), and most of the unit tests target it. `src/modules/settings/helpers/hub-pool-shared.ts` holds the pool types and helpers (`peerLabel`, `isUnverifiedCandidate`, `isServablePeer`, `mergePoolModels`) that the panel and the wizard share, so neither imports the other. `useTailscaleBrowserAuth` (`src/lib/hooks/`) is the **Connect Tailscale** action, shared with the Private VPN card so the two cannot disagree.

Two pieces of presentation are shared across steps. `pool-hub-card.tsx` renders a Hub as spans only (`PoolHubSummary`), so the same body sits inside a selectable label on **Find** and inside a plain card (`PoolHubCard`) on **Connect** and **Approve**. Every chip on it shows only what is known: before pairing, the OS and **Online** or **Offline** from the tailnet; after the first health read, the Hub's own hardware tier, running engines, and model count. An unknown tier or OS is dropped or shown as **Other**, never guessed. `pool-setup-footer.tsx` is the sticky action bar, with the primary action last in reading order and first on a phone, at a 44 px tap height. `PoolSetupStepper` is a list, not tabs: a step is entered only through that step's own buttons, so nobody can jump to **Connect** with nothing chosen. On a phone it collapses to "Step N of 4 · Label" over a progress bar, and the list stays in the page, visually hidden, for assistive technology. Focus moves to the new step's heading (`data-step-heading`) when the step changes.

**Entry points.** Three hosts open the guide, and each owns its own `useDisclosure()`:

- **Home.** `PoolSetupCard` (`modules/dashboard/components/pool-setup-card.tsx`) shows one of two cards, decided by `poolInvitation()`. The invite card needs a registered Hub, Tailscale connected, pooling on, `peerCounts.total === 0`, and no dismissal. The review card shows for any inbound pending request while pooling is on, ignores dismissal, and is for the receiving Hub, where nothing else says a request arrived. Its button reads **Review request**, or **Review requests** for more than one. Do not add `data-page-scroller` to either card: `page-scrollers.test.ts` scans every `.tsx`.
- **Settings.** `PoolSetupCallout` (**Set up Hub Pool**) sits at the top of the Hub Pool panel while no peer is `connected` or `unreachable`, and not when `HUB_POOL_USER_DISABLED` locks pooling off. Once a peer is paired the callout goes away and **Add Hubs** (`pool-setup-add-hubs`) replaces it. **Add Hubs** passes `startAt="find"`, which skips the resume-on-`approve` rule below so the guide opens at the scan, or at **Check** when the Hub is not ready. The **Discoverable devices** block has **Rescan** (`hub-pool-rescan-btn`), which refreshes the panel's own list by hand, and, once a peer is paired, **Add another Hub** (`hub-pool-add-hub-btn`). That second button does not touch `startAt`, so on a fresh panel it opens the guide on `approve`.
- **Onboarding.** `PoolSetupOnboardingSection` sits after `<AiSetupStep>`, gated on its own live Tailscale query. It never calls `onConfigChange`, so it cannot change `canFinish`.

Each host renders `LazyPoolSetupWizard` **outside** the element it hides. The Home card disappears the moment the first request makes `peerCounts.total` 1, and the onboarding section disappears if Tailscale drops. A wizard rendered inside either would unmount mid-flow. The lazy wrapper also keeps the wizard out of the Home chunk and out of suites that mock the panel's modules with a closed list.

**Invariants:**

- **The Hub holds the state.** Only transient UI state (selection, the typed PIN, this session's send results) lives in React. On open, the guide works out its step from `GET /status`: any peer row means `approve`, so it never replays `connect`. The exception is `startAt="find"`, which the user asked for by pressing **Add Hubs**. Step 1 is skipped when every readiness check is ready (`chooseInitialStep`). A reload or close loses nothing that matters.
- **Nothing is pre-selected.** A pairing request is an introduction made on the user's behalf to another machine, and a tailnet can hold Hubs that belong to someone else or that the user keeps apart, so "send to everything found" must be a decision, never a default. `FindStep` keeps the chosen set (`chosen`). A rescan keeps choices that are still on the list, and a newly found Hub arrives unchosen. The main button reads **Choose Hubs** until something is chosen, then **Send N request(s)**. Do not add an initial selection. The typed PIN is remembered with the Hub it was typed for and applies only while exactly one Hub is chosen, because a refused PIN counts against that Hub's attempt limit.
- **A request is never sent twice.** The server answers 409 for any name that already has a row. Discovery excludes every name with a row. The guide re-reads `/status` right before it sends and skips any name that now has a row. An in-flight set and a disabled send button stop a double click. A retry passes the same checks and never reuses the PIN, which is single use. Closing the guide does not cancel or replay a send in flight.
- **Discovery runs on demand.** `GET peers/discoverable` probes every unpaired tailnet device, so the guide calls it once when `find` opens and again on **Rescan**, as a mutation (`useDiscoveryScan`) under no shared query key. Nothing that invalidates queries, resumes a tab, or polls reaches it. The panel's own discoverable query has no `refetchInterval` for the same reason: it refetches after a pool mutation and on the panel's **Rescan** (`refetch({ cancelRefetch: false })`, so a second press does not restart a running scan). The Home card reads `/status` (one query, no probing), never discovery.
- **Two polls never stop while their page is mounted.** `PoolSetupCard` reads `/status` every `POLLING.POOL_NUDGE_MS` (30 s) on Home outside demo mode, which is why the review card can lag a request by up to 30 s. `PoolSetupOnboardingSection` reads the Tailscale status every `POLLING.REGISTRATION_MS` (3 s) while first-run setup is open. Neither probes the tailnet.
- **Polling stops.** On `approve`, the guide polls `/status` every `POLLING.POOL_SETUP_WAIT_MS` (3 s) only while a request is incoming or waiting, or a connected Hub has not reported its models. It stops when that clears, after `PAIRING_WAIT_MAX_MS` (10 minutes), on close, and while the tab is hidden. **Check again** re-arms it. The readiness step polls Tailscale every `POLLING.POOL_SETUP_READINESS_MS` (5 s) only while it is on screen.
- **The "request is gone" notice compares against a fresh status.** It fires only for a name this session sent, that is missing from a status fetched after the send settled, and that was not cancelled or unpaired here.
- **Three row states need the operator, and each gets an Unpair button.** `peerProgress()` returns `half_paired` (this Hub approved, but its probes of the requester get 403, which means the approval never arrived; judged after two failed probes of a never-read row, or at once once `unreachable`), `needs_repair` (`identity_changed`), and `needs_credentials` (`unauthorized`). The backend backs off on the last two and none of the three recovers by waiting, so telling the user to wait would be wrong. Plain `unreachable` heals by itself and gets no button. Unpair is `removePeer`, which also asks the other Hub to drop its row with the token this Hub stored, so a request still waiting there is cleared when that Hub can be reached.
- **Pairing errors are opaque.** The backend throws a plain `Error` for an unreachable peer, a declined request, a wrong PIN, a full pending queue, and a self-pair, and `MainExceptionFilter` turns every one of them into a 500 with no message. `classifyPairFailure()` therefore cannot name the cause of a 500, and the copy lists the causes instead. Only 409 (a row exists) and 400 (invalid) are precise. Typed `HttpException`s in `HubPoolPeerService` would let it be specific.

**Dismissal.** `modules/dashboard/helpers/pool-setup-dismissal.ts` stores `ci-hub.pool-setup-dismissed` in `localStorage`, with every read and write in `try/catch` and an in-memory fallback for a browser that blocks storage. It is per browser origin, so the desktop app and each address a Hub is opened at keep their own. It applies to the invite card only, and `clearClientHubState` does not clear it, so a logout does not bring the nudge back.

**Strings.** New guide copy is a `HUB_POOL_SETUP_*` key, added to `packages/common/i18n/translations/en.json` and `en-US.json` only, with identical text (the backend `translation-parity.test.ts` fails otherwise). The other locale files are not edited for new keys, and a missing key falls back to English (`fallbackLng: 'en'`, with the bundled English merged under the fetched locale). The guide also reuses the panel's labels (`HUB_POOL_APPROVE_BUTTON`, `HUB_POOL_CANCEL_REQUEST_BUTTON`, `HUB_POOL_UNPAIR_BUTTON`) and `COMMON_*` buttons, so those read the same in both places. Plurals use the i18next `_one` and `_other` suffixes with `{{count}}`. The merge leaves out those that are not translated (`lib/i18n/with-english.ts`), so they come from `en` itself and are counted as English is, whatever the page's language. Labels are deliberately short (**Check**, **Find**, **Choose Hubs**, **Rescan**, **Have a PIN?**): keep new ones to a word or two, and keep the explanatory sentence to one line. A key typo is not a type error, so `pool-setup-i18n.test.ts` scans the guide's sources for keys missing from both files.

## AI pool drawing

The **AI pool** tab of the Resources page (`src/modules/system/v2/pool-tab.tsx`) draws this Hub in the middle and one spoke per paired Hub. `panels/pool-reach.tsx` is the drawing and `pool-reach.ts` its geometry: labels get the width they need first, and the spokes take the rest up to `RING_MAX`. It also shows which links have work on them.

- **Two readings have to agree.** `poolFlow()` (`pool-flow.ts`) gives a link its word only when the routing log has a row for it that has not ended **and** an in-flight counter in `/pool/status` is above zero: the other Hub's for a request this Hub sent, and this Hub's own for one it is answering. Its own counter includes its apps' requests. A row that never closes can therefore light a link only while that counter is above zero. When only the counter speaks, and it is the newer reading, the sentence under the drawing says **request in progress** and the drawing shows no more than the badge. A log read after the counters already has the end of that request, so then the sentence says nothing.
- **"No requests were running" is said only when it is known.** `isPoolQuiet()` needs both readings to say so. This Hub counts a peer's request from the start but writes its row only when its engine answers. So while its engines are at work, for whomever, and no link is known to be busy, the sentence stays silent.
- **The badge is the counter alone.** It counts the requests this Hub sent and has not finished reading. It is hollow while the log says that no reply has started, and a link that is being answered is drawn thicker.
- **Everything is said in words.** The line under a name starts with **replying**, **no reply yet** or **using this Hub**, unless the Hub has a warning, which keeps that line. `PoolReachNow` names all of these links under the drawing. The light adds nothing to them, so a phone, a screen reader and a reader who asked for reduced motion miss nothing.
- **One light per reading.** `PoolLights` (`panels/pool-lights.tsx`) plays once for each reading of the routing log: from the other Hub to this one while a reply arrives, and from this Hub to the other while it answers one. None starts on a reading older than 2.5 s, so coming back to the tab does not play one again. One that has started is left to arrive, unless newer counters say that its work has ended. There is also none over a spoke that carries no work, or where the spokes are too short to follow one. Keep it that way: here movement means that a reading has just confirmed work, so nothing in this drawing may loop.
- **Cadence.** The routing log is read every 15 s, and every `POLLING.POOL_LINK_MS` (5 s) while this tab is open and a request to or from another Hub is running. `/pool/status` stays at 15 s, because the in-flight trend keeps a fixed number of readings.

## Semantic status colors

Use the design-system `success` and `warning` tokens for status communication across the frontend:
`border-success/30 bg-success/10 text-success` and `border-warning/30 bg-warning/10 text-warning`.
Use `text-success-foreground` / `text-warning-foreground` on solid controls. Do not add component-local
yellow, amber, green, or emerald ramps or dark-mode shade overrides for these roles; raw hues remain
appropriate only for non-status meaning such as model score tiers, recommendation categories, ratings,
and user-selectable theme colors.

## Custom domains

When CI-Cloud has wired a customer hostname to an app, `app.customDomain` carries it and that is the
address the UI shows — the access-points card links and QR-codes it, and `resolveAppAvailability`
probes it. It always resolves on 443: Cloudflare terminates the customer hostname there and nowhere
else, so the Hub's local `sslPort` must never be appended to it.

Binding raises `pendingRestart` rather than recreating the container, so there is a deliberate window
where the row names the custom domain and the running container does not. `public-web/diagnostics`
reports that window as `action: 'ok'` with `envMismatch: true` — **key UI off `action`, not
`envMismatch`**, or a healthy app awaiting its restart is shown as broken.

A bound custom domain that is not serving yet is the one state a customer can see and nobody is told
about, so the report names it: `awaitingCustomDomainRestart`. It is narrower than `pendingRestart`,
which every settings save raises — a surface promising "your domain will not serve" must key on the
narrow flag or it makes that claim constantly and stops being read. It is *wider* than the
`action: 'ok'` bind window, though: an app re-pointed from one bound domain to another is dark too,
and its env is on neither the platform hostname nor the new domain.

`customDomainAwaitingRestart` in `lib/cloudflare-api.ts` is the one predicate over it, and
`CustomDomainRestartBanner` — on the dashboard and on an app's own page — is the surface built on it,
with a **Restart now** action per waiting app. The dashboard tile badge (`SimpleAppTile`) is
deliberately *not* gated on it: it fires on the raw `pendingRestart`, because every stale env is worth
a dot. The narrow flag only chooses the badge's tooltip, so a dark domain is named there instead of
the generic "configuration has changed".

All of them gate on `restartCanApply(status)` — **only a running app is asked to restart**. `repair()`
rewrites the env and returns `success: true` *without* starting a container when the app is not
running, so offering the action anywhere else clears the warning and leaves the domain exactly as
dark. Nothing is owed for a stopped app either (`start-app-command` regenerates the env on the way
up), nor while a start, restart, update, reset or restore is already in flight.

Every surface reads the report under `PUBLIC_WEB_DIAGNOSTICS_QUERY_KEY`, and `invalidateAppQueries`
refreshes it. A hand-written key literal is invisible to that helper, and the banner then keeps asking
for a restart that already happened.

Genuine drift (`action: 'repair'`) raises a banner in the app config dialog carrying its own **Repair routing** action
(`repairPublicWebRouting` in `lib/cloudflare-api.ts` → `POST /api/public-web/repair`). It has to be a
separate action: routing drift leaves the form clean, so the dialog's Update button — gated on
`isDirty` — cannot be the remedy. Two things that path depends on:

- The generated client **resolves** on a non-2xx unless `throwOnError` is passed, so an error from
  the interceptor arrives as `result.error`, not as a rejection. Rethrow it or a denied grant loses
  its `APP_ACTION_GRANT_DENIED` message.
- An empty `results` array means the Hub found nothing drifted, which is not a repair — clear the
  banner, but do not claim one.

⚠ `SSEService.emit('app', data, appUrn)` publishes to `app:<urn>`, which nothing subscribes to: the
client opens `/api/sse/app` only. Omit the third argument.

## Agent notes

- Biome forbids non-null assertions (`!`) — use explicit types
- Run scoped tests: `pnpm test -- src/path/to/file.test.tsx`
- Always run `pnpm run local` or `local:desktop` for UI source changes. For appliance-parity SSO (browser or Tauri against `hub.companionintelligence.com`), use `pnpm run dev` / `dev:desktop` on `:5002` — never both stacks at once.
- App-detail "Open data folder" is desktop Tauri only. Web / phone copy the Hub host path (`canOpenFolderInFileExplorer` in `lib/helpers/open-folder.ts`).
