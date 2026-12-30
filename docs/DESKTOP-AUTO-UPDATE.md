# Desktop Auto-Update


How the Companion Hub desktop app updates itself, and how to QA it.

## Architecture

The desktop app uses a custom updater (`packages/desktop/src-tauri/src/updater.rs`),
not `tauri-plugin-updater`. It ships full installers from the production CDN and
verifies them by size + SHA-256 from the release manifest. The host listener binds
`0.0.0.0:17400` (token-authed) so the Hub container can reach it at
`host.docker.internal:17400`, or, on the Docker engine inside WSL, at the Windows host's
address on the WSL adapter, which the app records in `state/update-listener.host`
(see [Host update listener](system/desktop.md#host-update-listener)).

```
dl.ci.computer/latest.json            → {"version":"v0.2.16", ...}
dl.ci.computer/v<ver>/manifest.json   → per-platform installer URLs + size + sha256
dl.ci.computer/v<ver>/<os>/<arch>/…   → installers (dmg/msi/exe/deb/rpm/AppImage)
```

Both files are produced by `.github/workflows/desktop-release.yml` (`upload-r2` job).

| Environment | CDN | Bucket |
|---|---|---|
| production | `https://dl.ci.computer` | `dl-prod` |
| dev | `https://dl-dev.ci.computer` | `dl-dev` |

Production releases update the public auto-update feed. Dev releases update a
separate dev feed so dev desktop builds can update without touching production.

### Update triggers

| Trigger | Path |
|---|---|
| Settings UI (desktop) | **Update to X** on the Desktop app card calls the `perform_desktop_update_command` Tauri command and shows the steps from `get_update_progress_command`. See [The one-click update in the desktop window](#the-one-click-update-in-the-desktop-window). |
| Settings UI (any browser) | backend `POST /api/system/update` — Hub probes `host.docker.internal:17400/health`, then `POST /update` with the listener token. The tab never talks to `127.0.0.1:17400`. If the listener can't be reached, Hub updates the stack only, and Settings says to update from Companion Hub on the computer that runs the Hub, or with `companion-hub update` in a terminal there. A Hub with no listener token, like a `cihub` install, has no desktop app to update, so a browser there gets no such advice. Its Desktop app card only says the Hub was installed with `cihub` and, for someone who can manage the Hub, names the Hub stack card and `cihub pool update`. |
| CLI | `companion-hub update` (`--check` for exit-code-only: 1 = update available) |
| Hub Docker stack (separate from app binary) | backend `SystemUpdateService` daily check, gated by the Settings auto-update toggle; only a release-pinned node moves (see [`hub-stack-self-update.md`](hub-stack-self-update.md)). It never calls the listener. |

The desktop **app binary** is never updated without a user action; the **stack
images** auto-update when the toggle is on (see
[When the daily check runs](hub-stack-self-update.md#when-the-daily-check-runs)). The daily check updates the
stack image only, even when the listener is running: the installer can ask for
the computer's password, and nobody may be there to type it. Settings offers
the desktop app update to a person instead. The Hub log says
`Auto-update: updating the Hub image only` when the check starts an update.

### The listener token

The listener accepts a request only with the token in `state/update-listener.token`
under the Hub data folder, for example `~/.local/share/companion-hub/state/update-listener.token`
on Linux. The Hub container mounts `state/` at `/data/state` and reads the token there.

- **A new token on every start.** The listener writes a new token, owner-only, each time it
  starts. The Hub sends the token to whatever answers on port 17400, so a token that was
  read, or caught while no listener was running, stops working at the next start.
- **Only a private file counts.** The listener checks requests against the file only while it
  is the desktop user's own regular file that nobody else can read or write. A permission
  repair can leave `state/` open to every local user, so a file there that isn't private may
  have been planted or read. The Docker permission repair, in the desktop app and in `cihub`,
  leaves the token as it is.
- **The Hub keeps it to itself.** The Hub reads the token only to call the listener, and no
  API returns it. It doesn't follow a symlink in the token's place, and it sends nothing but
  one printable word.
- **Older desktop builds** wrote the token at the root of the data folder. The Hub
  container doesn't mount the root, so the Hub never finds the token. A browser treats such
  a Hub like a `cihub` install and its Desktop app card says the Hub was installed with `cihub`,
  unless the Hub says its desktop app updates it, as on Windows. The app's own window always has the card. Updating the app
  moves the token to `state/`.
- **Upgrading the desktop app.** A listener that an older build started keeps port 17400
  until it exits, and it checks each request against the file at the root. Where that file
  exists, a newer listener writes the same token there too, so the Hub reaches whichever
  listener is running.
- **The listener moves onto a new version.** The listener outlives the app. Every 30 seconds
  it checks whether an update replaced its program. If one did, it starts the new program in
  its own place, between requests: same process, and a new token. Listeners from older builds
  don't do this. On Linux, the app stops any of them still running a replaced program when it
  starts.
- **The Hub's fallback.** When `state/` has no token, the Hub reads the file at the root.
  Only a Hub that runs on the host, outside Docker, can see that file.
- **Both halves.** A Hub in a container finds the token only when the desktop app writes
  it to `state/` and the Hub image reads it there. With either one older, the Hub can't reach
  the listener. Settings no longer reads that as the app being down: the desktop window
  installs the update itself, and a browser says where to update.

### The one-click update in the desktop window

In the desktop window, an available update shows **Update to X** on Settings → System →
**Desktop app**. On Windows a notice at the top of every page leads there until the update is
installed or the person chooses **Later**, because the daily check can't update a Hub on Windows.
Every system marks Settings with a dot while an update waits
(see [A waiting update](system/frontend.md#a-waiting-update)). The button needs no listener and no
token:

- The page calls `perform_desktop_update_command` with the installer URL it trusts. The app
  checks it against the release manifest, then downloads, verifies, and installs it, and exits
  into the new version. On Linux, a `.deb` or `.rpm` installs through `pkexec`, so the card says
  the computer may ask for a password.
- The page polls `get_update_progress_command` once a second and shows each step. The app keeps
  the last update's step, a failed one's too, so the page skips that until the step changes.
- Older releases stop the Hub before they download and leave it stopped when the install fails,
  for example when the password prompt is cancelled. Current ones stop it only once the update is
  installed (see [Install flow](#install-flow-per-platform)). While the page waits, the desktop
  gate keeps it on screen instead of its "isn't running" screen. After a failure, if the Hub's
  API doesn't answer, the page calls `start_hub_command`.
- After a failure, the card shows the app's error, then offers the installer download and the
  steps to install it by hand. An app that refuses the command (an older build, or one whose IPC
  allowlist lacks it) gets the same offer.
- A second click while an install runs gets "Host update already in progress" from the app. The
  card says an update is already installing, and the page leaves the Hub to that install.
- A call can also fail after the install succeeded, when the app can't start the new version.
  The app reports `done`, then `relaunch`, only once the install succeeded, so a failure after
  either step means installed. The step decides this, not the error's words, and the page reads it
  once more after the failure, since polls are a second apart. The card then says the update is
  installed and to quit Companion Hub from its tray icon and open it again, with no download or
  manual steps. It still starts the Hub if its API doesn't answer.
- The app exits within moments of the install, so the card says up front that it closes and opens
  the new version, and to open it if it doesn't. On Linux, apps up to 0.2.77 relaunch the replaced
  program's old path (`/usr/bin/companion-hub (deleted)`) after a `.deb` or `.rpm` install. They
  start a shell that runs that path a second later, then exit, so the call never fails: the window
  closes and the new version doesn't open. The Hub, which the updater stopped, starts when the app
  is opened again. Later apps relaunch the new program (see
  [Updates installed outside the app](#updates-installed-outside-the-app)).

### The CLI is on this channel, not the stack's

`cihub` ships *inside* the desktop package, so `companion-hub update` replaces the app and its
bundled CLI together — and rolling the stack image never touches either. Installs that did not come
from the desktop app have their own command: `brew upgrade --cask companion-hub`,
`scoop update companion-hub`, or, for the standalone `cihub-<os>-<arch>` release asset a headless
appliance gets from `cihub fleet install`, `cihub self-update`.

`cihub update` opens by naming this CLI's version and the running stack's, and when no
`companion-hub` binary is present — the normal case on an appliance — it names the command for the
channel this `cihub` actually came from instead of telling the operator to install a desktop app.
See [Keeping the CLI and the stack together](CLI.md#keeping-the-cli-and-the-stack-together).

### Install flow (per platform)

- **macOS** — mount DMG, `ditto` the `.app` over the install target, relaunch.
- **Windows** — a detached helper script waits for the app to exit, runs
  `msiexec /qn` (or NSIS `/S`), relaunches, and cleans up. The app exits as soon
  as the helper is spawned: a Windows installer cannot replace a running binary.
- **Linux** — `pkexec dpkg -i` / `pkexec rpm -U`, or AppImage replacement. If
  `pkexec` is missing or fails, the updater tries the same command with `sudo`.
  `sudo` asks for a password only when the update runs from a terminal
  (`cihub update`). From the window or the update listener it runs as
  `sudo -n`, which fails at once where a password is needed.
  The AppImage target comes from `$APPIMAGE` (set by the AppImage runtime); the old
  file is unlinked before copying to avoid `ETXTBSY`.

The Hub keeps running while the update downloads and installs. It stops only
when the app is about to hand over to the new version:

- **Linux and macOS.** Replacing the app on disk doesn't touch the Hub's
  containers. Once the install succeeds, the updater clears the user-stopped
  marker and the config hash, stops the Hub stack, and relaunches, so the new
  app re-pulls images and recreates the containers. If the download, the
  checksum, or the install fails, for example because nobody entered the
  password, the Hub was never stopped. If the relaunch fails, the updater starts
  the Hub again.
- **Linux with no display.** An update that runs where the desktop app can't
  open its window, such as `cihub update` over SSH, relaunches it headless
  (`companion-hub --detached`) even when the app was last opened as a window.
  The window would exit before it started the Hub. The updater prints a line
  saying so and records it under `hub.update`. It doesn't when a window is
  open on the computer's own screen: that window starts the Hub again and
  offers a restart onto the new version. Nor does it when the account running
  the update has no Hub, as with `sudo cihub update`, because a headless start
  there would set up a new Hub in place of the one that runs.
- **Windows.** The installer runs only after the app exits, so the updater stops
  the stack right before it hands over to the installer. If the stop or the
  hand-over fails, it starts the Hub again.

The desktop log records each failed update under `hub.update`, and says whether
the Hub kept running or was started again.

If the app is still running when an update lands from the listener (browser
trigger), the freshly-started new instance signals the old one through the
single-instance plugin (`--relaunch-after-update`); the old instance restarts
itself onto the new binary.

### Updates installed outside the app

A package installed by hand (`sudo dpkg -i …`, a new `.app` copied into Applications, a new
AppImage) replaces the program file, but the open app keeps running the old one. The app
remembers the file it started from. When that file changes, it asks the new file for its
version (`--version`, which exits before any window opens). Then:

- **Settings → System → Desktop app** says "Companion Hub X is installed, but this window is
  still running Y", with a **Restart Companion Hub** button. The window also shows a one-time
  notice with **Restart now**.
- **Starting a second copy** (from a terminal, or a launcher that starts one) restarts the open
  app onto the new version. A deep-link launch is handled by the open app as usual. GNOME and
  macOS bring the open window forward instead of starting a copy, so there the notice and the
  Settings button are the way.
- **The restart is always back into the desktop app**, never a headless `--detached` start, and
  it waits while the app itself is installing an update (that relaunches by itself).
- **Restarts start the program's real path.** Once the file is replaced, Linux reports the
  running program as `/usr/bin/companion-hub (deleted)`, which can't be started. `$APPIMAGE`
  counts only when the app runs from inside that AppImage (`$APPDIR`), because the variable is
  inherited by anything started from another AppImage's terminal.

The Hub stack keeps running through the restart. The new app recreates it only if its bundled
setup changed.

## QA / local testing

Unit + integration tests (includes a hermetic local-HTTP-server end-to-end of
check → manifest → download → verify):

```bash
cargo test --manifest-path packages/desktop/src-tauri/Cargo.toml
```

Check against the production feed without installing anything (exit code 1 means
an update is available):

```bash
./target/debug/ci-os-hub-desktop update --check
```

**Debug builds only**: point the updater at a local server to rehearse a full
update without touching production:

```bash
mkdir -p /tmp/update-feed/v9.9.9
# latest.json, manifest.json (with sha256), and an installer in the layout above
python3 -m http.server 8765 -d /tmp/update-feed &
CI_HUB_UPDATE_BASE_URL=http://127.0.0.1:8765 ./target/debug/ci-os-hub-desktop update
```

Release builds ignore `CI_HUB_UPDATE_BASE_URL` entirely (compiled out via
`debug_assertions`) and use the compile-time CDN for the build environment
(`https://dl.ci.computer` for production, `https://dl-dev.ci.computer` for dev).
