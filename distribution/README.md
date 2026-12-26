# Companion Hub — Distribution Channels

> **Note (2026):** Winget, Chocolatey, AUR, Snap, and Nix manifests under this directory target **v0.2.4** and are maintained manually. Homebrew and Scoop are actively published via `scripts/publish-package-managers.sh`. Stale third-party manifests are kept for reference until refreshed with `scripts/update-package-manifests.sh`.

This directory contains package manifests and formulas for distributing **Companion Hub v0.2.4** across all major desktop package managers.

---

## Channel Overview

| Channel | Platform | File(s) | Submission URL | Account Required | Status |
|---------|----------|---------|----------------|-----------------|--------|
| Homebrew Cask | macOS | `homebrew/companion-hub.rb` | [companionintelligence/homebrew-tap](https://github.com/companionintelligence/homebrew-tap) | GitHub | **Published** — `brew tap companionintelligence/homebrew-tap` |
| Winget | Windows | `winget/manifests/...` | <https://github.com/microsoft/winget-pkgs> | GitHub | Manual PR |
| Scoop | Windows | `scoop/companion-hub.json` | [companionintelligence/scoop-bucket](https://github.com/companionintelligence/scoop-bucket) | GitHub | **Published** — add bucket then `scoop install companion-hub` |
| AUR (Arch) | Linux | `aur/PKGBUILD`, `aur/.SRCINFO` | <https://aur.archlinux.org/> | AUR account | Manual publish |
| Snap | Linux | `../snap/snapcraft.yaml` | <https://snapcraft.io/snaps> | Ubuntu One | `snapcraft push` |
| Chocolatey | Windows | `chocolatey/companion-hub.nuspec` + `tools/` | <https://push.chocolatey.org/> | Chocolatey.org | `choco push` |
| Nix | Linux | `nix/default.nix` | <https://github.com/NixOS/nixpkgs> or own overlay | GitHub | Manual PR |

---

## Release Checklist (per release)

For every new version, you must update the following in **all** manifests:

### 1. Version numbers

Replace the old version string everywhere it appears, or run:

```bash
./distribution/scripts/update-package-manifests.sh vX.Y.Z
./distribution/scripts/publish-package-managers.sh "companion-hub vX.Y.Z"
```

The update script reads the release's `manifest.json` from `https://dl.ci.computer/vX.Y.Z/` for each installer's URL and SHA256, checks that each URL answers `200` without credentials and has the size the manifest records, and refreshes `homebrew/companion-hub.rb`, `scoop/companion-hub.json`, and the `publish/` copies. It stops before it writes anything if an installer is missing, is not at the URL the templates build, or is not downloadable. Run it after the release is uploaded: in Desktop Release, `publish-package-managers` waits for `upload-r2`. The publish script pushes to [homebrew-tap](https://github.com/companionintelligence/homebrew-tap) and [scoop-bucket](https://github.com/companionintelligence/scoop-bucket).

Production desktop releases run this automatically via `.github/workflows/publish-package-managers.yml`.

#### Licence

The Scoop manifest names the licence [`LICENSE.md`](../LICENSE.md) is headed with: the update script maps that heading to its SPDX identifier and stops, before writing anything, on a file it cannot name. After a relicence, add the new heading to the script. `scripts/__tests__/update-package-manifests.test.ts` keeps the hand-maintained Scoop, AUR and Chocolatey files, and the Linux AppStream metadata the `.deb` installs, in step with it. The Nix derivation and the Winget manifest still describe v0.2.4, whose `license.md` is the GNU AGPL v3, so both name `AGPL-3.0-only`, and the same test holds the Nix derivation to the licence of the version it packages. When either moves to a newer release, name the licence that release carries, and set Winget's `LicenseUrl` with it.

#### CI secret: `CI_PACKAGE_MANAGERS_TOKEN`

Store this in the **CI-Hub → Settings → Environments → production** environment (not repo-level).

The token must be able to **push** to:

- `companionintelligence/homebrew-tap`
- `companionintelligence/scoop-bucket`

Use a **machine/bot account** or dedicated fine-grained PAT with **Contents: Read and write** on both repos. Do not reuse a personal PAT unless that user is an admin on both repos. If the org enforces **SAML SSO**, authorize the PAT for the `companionintelligence` org after creating it.

The publish script verifies push access before cloning and uses the PAT directly in git remote URLs (the default `GITHUB_TOKEN` only has access to CI-Hub itself).

#### What the publisher writes

The publisher is additive. `publish-package-managers.sh` copies the files under `distribution/publish/<repo>/` into a clone of the target repo and commits what changed (`sync-published-files.sh`). It never deletes anything and never touches a file that is not in that directory. If the Hub's own cask or manifest is missing from `distribution/publish/`, it stops before touching either repo.

`homebrew-tap` and `scoop-bucket` are shared. Other apps publish their own entries there (Companion Capture and Agent Sync today), and the repos can carry files the Hub does not own, such as attribution files and an extended README. A mirror that deletes what it does not know would remove them, and an earlier version of the publisher (`rsync -a --delete`) did remove the attribution files and reset both READMEs. Two consequences:

- A target repo's `README.md` is written only when it has none yet, so an extended README in the tap or the bucket stays as it is.
- To retire a file the Hub used to publish, delete it in the target repo by hand.

`scripts/__tests__/publish-package-managers.test.ts` runs the real publisher against local bare repos and fails if another app's file, or an extended README, does not survive a publish.

### 2. SHA256 hashes (manual fallback)

**Every manifest requires real SHA256 hashes before submission.** Placeholders are marked as:

- `PLACEHOLDER_SHA256_*` (Winget, Scoop, Chocolatey)
- `# TODO: sha256 of release asset` (Homebrew)
- `SKIP` (AUR — replace with real hash for final AUR submission)
- `sha256-PLACEHOLDER_SHA256_APPIMAGE_AMD64=` (Nix — base64-encoded)

#### How to get hashes

```bash
# For a file URL, e.g. the macOS Intel DMG:
curl -sL https://github.com/companionintelligence/Companion-Hub/releases/download/v0.2.4/Companion.Hub_0.2.4_x64.dmg | sha256sum

# Or download first, then hash:
curl -LO https://github.com/companionintelligence/Companion-Hub/releases/download/v0.2.4/Companion.Hub_0.2.4_x64.dmg
sha256sum Companion.Hub_0.2.4_x64.dmg

# For Nix (requires base64-encoded sha256):
nix-prefetch-url https://github.com/companionintelligence/Companion-Hub/releases/download/v0.2.4/Companion.Hub_0.2.4_amd64.AppImage
```

#### Assets requiring SHA256

| Asset | Used by |
|-------|---------|
| `Companion.Hub_0.2.4_x64.dmg` | Homebrew (intel) |
| `Companion.Hub_0.2.4_aarch64.dmg` | Homebrew (arm) |
| `Companion.Hub_0.2.4_x64_en-US.msi` | Winget (MSI), Chocolatey |
| `Companion.Hub_0.2.4_x64-setup.exe` | Winget (NSIS exe), Scoop |
| `Companion.Hub_0.2.4_amd64.deb` | AUR (x86_64) |
| `Companion.Hub_0.2.4_arm64.deb` | AUR (aarch64) |
| `Companion.Hub_0.2.4_amd64.AppImage` | Snap, Nix |

---

## Channel-specific Notes

### Homebrew Cask

Our tap is published at [companionintelligence/homebrew-tap](https://github.com/companionintelligence/homebrew-tap):

```bash
brew tap companionintelligence/homebrew-tap
brew trust companionintelligence/homebrew-tap   # first time only
brew install --cask companion-hub
```

For an **official Homebrew** submission later, open a PR to <https://github.com/Homebrew/homebrew-cask>.

### Winget

- Fork <https://github.com/microsoft/winget-pkgs>, copy the `0.2.4/` directory into the right path, and open a PR.
- Winget validates manifests with `winget validate --manifest <path>`.

### Scoop

Published bucket: [companionintelligence/scoop-bucket](https://github.com/companionintelligence/scoop-bucket)

```powershell
scoop bucket add companionintelligence https://github.com/companionintelligence/scoop-bucket
scoop install companion-hub
```

The manifest runs the NSIS `-setup.exe` silently, so the desktop app goes where that installer puts it, not into Scoop's folder: `%LOCALAPPDATA%\Companion Hub`, unless another folder was chosen in an earlier setup. [Uninstall Cleanup Hooks](#uninstall-cleanup-hooks) says what `scoop uninstall` does with it.

### AUR (Arch Linux)

- Push `PKGBUILD` and `.SRCINFO` to the AUR package `companion-hub-bin` via SSH (requires an AUR account at <https://aur.archlinux.org/>).
- Replace `SKIP` sha256sums with real values before publishing.
- Test locally: `makepkg -si` in the `distribution/aur/` directory.

### Snap

- `snap/snapcraft.yaml` uses `confinement: classic` because the app manages Docker Compose and needs access to system sockets.
- Build: `snapcraft` (requires `snapd` and `multipass` or LXD).
- Request and receive Snap Store approval for `classic` confinement before releasing to stable.
- Publish: `snapcraft push companion-hub_0.2.4_amd64.snap --release=stable` (requires Ubuntu One login at <https://snapcraft.io/>).

### Chocolatey

- `choco pack distribution/chocolatey/companion-hub.nuspec` → produces `companion-hub.0.2.4.nupkg`.
- Test locally: `choco install companion-hub -s .` in the package directory.
- Publish: `choco push companion-hub.0.2.4.nupkg --source https://push.chocolatey.org/ --api-key <key>`.
- Replace `PLACEHOLDER_SHA256_MSI` in `tools/chocolateyinstall.ps1` with the actual MSI sha256 before publishing.
- `tools/chocolateyuninstall.ps1` runs comprehensive uninstall cleanup, including Docker resources and Hub user state.

### Uninstall Cleanup Hooks

Companion Hub now ships best-effort uninstall cleanup hooks/scripts for maintained channels:

- Windows: Chocolatey + Scoop uninstaller scripts, **and both packaged installers — the NSIS `-setup.exe` and the WiX `.msi`** (covers WinGet, whose manifest installs one of those)
- Linux: Debian `postrm`, rpm `postun`, AUR `post_remove`, and Snap `hooks/remove`
- Shared script artifacts: `distribution/scripts/uninstall-cleanup.sh` and `distribution/scripts/uninstall-cleanup.ps1`

Linux desktop `.deb` bundles receive the `postrm` maintainer script in a post-build repack step via `packages/desktop/scripts/patch-deb-maintainer-scripts.sh`. The repack writes every entry as `root:root` (`dpkg-deb --root-owner-group`) and fails the build if one is not. Without it, 0.3.5 and 0.3.6 installed every file owned by uid 1001, the build runner's user. dpkg leaves the owner of a folder that already exists as it is, so on an upgrade from those releases `preinst` (before unpacking) and `postinst` hand the package's folders back to root.

Both Windows packaged installers run the bundled cleanup script before removing the app. The script is shipped into the bundle as a Tauri resource (`resources/uninstall-cleanup.ps1`), sourced directly from `distribution/scripts/uninstall-cleanup.ps1`.

- **NSIS `-setup.exe`** — `packages/desktop/src-tauri/windows/installer-hooks.nsh` defines an `NSIS_HOOK_PREUNINSTALL` macro (wired through `bundle.windows.nsis.installerHooks`) that runs the script before `$INSTDIR` is removed.
- **WiX `.msi`** — `packages/desktop/src-tauri/windows/cleanup-on-uninstall.wxs` adds a custom action (wired through `bundle.windows.wix.fragmentPaths` + `componentGroupRefs`) sequenced `Before="RemoveFiles"` and conditioned on `(REMOVE="ALL") AND (NOT UPGRADINGPRODUCTCODE)`.

The NSIS hook closes the app first if it is running, with the same prompt Tauri's template shows. The template's own check only comes after the hook, and an open app put back part of what the cleanup had just deleted.

Unlike Scoop, both only run on a real uninstall. In-place updates reuse the install (NSIS, and the hook also skips cleanup when the uninstaller is launched with `/UPDATE`) or set `UPGRADINGPRODUCTCODE` during the major-upgrade removal pass (MSI). WinGet inherits whichever of the two its manifest installs.

Running a newer interactive `-setup.exe` and leaving its "Already Installed" page on "Uninstall before installing", the default for an upgrade, runs the installed version's uninstaller from the install folder (`_?=`), confirm page included. 0.3.5's, run this way by 0.3.18's installer with the box ticked, deleted a Hub's data. So an installer that replaces a different version, newer or older, writes `.ci-hub-replacing` (holding its own version) into the install folder before its first page. Run in place with that file there, the hook treats the run like `/UPDATE` and skips the cleanup. It ignores a ticked "Delete the application data" too, so the template keeps the desktop app's `computer.ci.app.hub` folders. Uninstallers from 0.3.20 and earlier don't look for the file. For them the installer also moves the installed version's `uninstall-cleanup.ps1` to `uninstall-cleanup.ps1.update-hold` in the install folder, where the old hook doesn't look. When the window closes the file goes. The script goes back if that version is still installed. An old uninstaller run with the box ticked still deletes its own `computer.ci.app.hub` folders.

Without the file an in-place run is a real uninstall and the cleanup runs, box and all. That covers "Uninstall Companion Hub" on the same version's "Already Installed" page and scripted uninstalls such as `uninstall.exe /S /DELETEAPPDATA _?=<install folder>` (Intune, SCCM, PDQ). An installer that dies before its window closes leaves the file behind. A scripted in-place uninstall then keeps everything until the next installer start or an uninstall from Windows Settings deletes the file. Moving from an `.msi` install isn't covered either. The template removes it with `msiexec /X`, which runs `cleanup-on-uninstall.wxs` as on any uninstall: the Hub's and the apps' containers and images go. An `.msi` from 0.3.4 or earlier deletes the data too. `scripts/__tests__/windows-installer-hooks.test.ts` builds the hooks with makensis and runs these cases, against the uninstallers 0.3.4 and 0.3.5 shipped as well. The installer hooks need the NSIS template of Tauri CLI 2.13.0, which both desktop workflows pin.

**On Windows the uninstall keeps the Hub's data unless you ask for it to go.** The NSIS
uninstaller's confirm page has Tauri's "Delete the application data" box, unticked by default,
and the hook passes it on to `uninstall-cleanup.ps1` as `-DeleteAppData`.

- Unticked: the uninstall removes the program, the Hub's and every app's containers and
  networks, their images, the `Companion Hub\bin` entry on the user PATH and the
  `CompanionHub-WSL-Docker.vbs` logon script that keeps the Docker Engine's WSL2 distro
  running. It also stops the `wsl.exe` processes that keep the distro running now, unless other
  containers run on that engine. It keeps `%APPDATA%\companion-hub` (the `.env` with the Hub's identity, `state\`,
  app data, backups, media, settings), the tunnel token beside it, the desktop app's own
  `computer.ci.app.hub` folders, and every Docker volume: `ci_hub_pgdata`,
  `hub_tailscale_state`, and each app's named and anonymous volumes. A reinstall comes back
  paired, with its apps and their data, and starts the apps that were running. Anonymous volumes
  can't be attached to the new containers, so they stay behind unused.
- Ticked: all of that goes too, on any real uninstall (Windows Settings, the Start menu, the
  same version's "Uninstall Companion Hub", a script). An installer replacing the app with
  another version ignores the box, as described above.

When the data stays, the script shuts everything down before it removes a container, so that
databases close cleanly. The Hub goes first: until it is down, it can start an app, or record one
that just went down as stopped, and a reinstall then wouldn't start it. The Hub's database, its queue
and every app follow, all at once. Each container gets the stop time it was created with: 2 minutes
for the Hub's database, 10 seconds where nothing is set. An app can ask for more, so an uninstall can
take several minutes. With `-DeleteAppData` the script kills the containers instead.

The Scoop uninstaller is a script of its own. On `scoop uninstall` it first runs the desktop app's
`uninstall.exe` silently and in place (`/S _?=<install folder>`), so that it can wait for it. That
closes the app, which would otherwise start the Hub again, runs `uninstall-cleanup.ps1` and removes
the program. Run in place the uninstaller can't delete itself, so Scoop's script then removes it, and
the folder if that is empty. Last, the script stops, in the same order, and removes what is left of
the Hub's and the apps' containers and networks. That second pass is for a PC where `uninstall.exe` is
missing or fails, or where the cleanup it ran left containers behind. It always keeps the data, and
the images too. On `scoop update` the script does none of this: the app and the containers keep
running. Both scripts go through the same tests in
`scripts/__tests__/windows-uninstall-cleanup.test.ts`.

A silent (`/S`) or passive (`/P`) uninstall skips the confirm page, so it keeps the data unless
its command line has `/DELETEAPPDATA`; that covers Chocolatey and WinGet. The `.msi` has no such
box and runs the script without `-DeleteAppData`, so it keeps the data as well. To delete it
afterwards, run `uninstall-cleanup.ps1 -DeleteAppData` from this repository; the installed copy
goes with the program.

**On Linux, removing the deb or rpm package keeps the Hub's data. Only `apt purge` deletes it.**
Every removal closes the desktop app and shuts down the Hub, then its database and the apps, so that
databases close cleanly and the Hub's record of which apps run stays right. Then it takes their
containers, networks and images. `apt remove` and an rpm erase keep the Hub's folders in every home
(config, cache and data), its tunnel token, and the Docker volumes of the Hub and its apps. They print
where those are and write the volumes' names to `/var/lib/misc/companion-hub.volumes`. A reinstall uses
the data again and starts the apps that were running. rpm has no purge, so its script also prints how to
delete the data by hand.

`apt purge` deletes the folders and the volumes. dpkg runs `postrm remove` before `postrm purge`, even
for a purge of an installed package, so by then no container is left to say which volumes it mounted.
The purge takes the volumes in that file, the Hub's own by name and label, and those of every app with
a folder in the data folder (`apps/<store>/<app>` or `app-data/<store>/<app>`), which gives the app's
compose project. It prints what it could not delete, such as a volume that another container uses by
then. When Docker isn't answering or is uninstalled, it keeps the file and prints the command that
deletes the volumes later. Some things stay:

- A volume without a name whose app was stopped before the removal, as Docker records nothing that ties
  it to the app.
- App data outside the data folder (a custom App data path).
- A data folder that is a link, with what it points to. The script runs as root, and anyone can make a
  link in their home. It prints the link.
- Everything in Docker Desktop or a rootless Docker, containers included, as root's `docker` doesn't show
  that engine. Both `apt remove` and `apt purge` say so when the desktop app has recorded one in
  `state/docker-engine.json`.

See `uninstall-docker-leftovers.test.ts` in `scripts/__tests__/`.

Older releases delete the data on every removal
([#566](https://github.com/companionintelligence/Companion-Hub/issues/566)), and it is the installed
release's script that runs.

**The AUR and snap packages and `uninstall-cleanup.sh` still delete the Hub's data on every uninstall.**
Cleanup deletes Hub-related state in user config/cache/data directories **and the Hub Docker data
volumes** (`ci_hub_pgdata`, `ci_hub_app_data`, `hub_tailscale_state`, bare or with a Hub project's name
in front such as `ci-hub_ci_hub_pgdata`, plus every volume of the pre-rename `ci-os-hub` compose
project), that is the database and all app data. There is no confirmation prompt. Users must back up
before uninstalling.

The volumes are matched by their whole names or their compose label: one whose name only contains a
Hub volume's, such as a backup kept as `ci_hub_pgdata_backup` or another stack's
`ci-os-hub-staging_ci_hub_pgdata`, stays. `apt purge` also removes the other volumes compose labelled
for the `ci-hub` project, such as one declared in `user-config/hub-compose.yml`. The AUR and snap
uninstallers keep those.

Volumes without a name go as well: the ones the queue's and the apps' containers mount, and any
unused one that holds an earlier queue's data, found by the check described for Windows below.
`apt purge` also takes those of a service added in `hub-compose.yml`.

The Hub's networks go, as listed for Windows below. Docker keeps one that a container the Hub didn't
install is still on.

On Windows, `uninstall-cleanup.ps1` also removes every network labelled with the Hub's compose
project (`ci-hub_edge` and `ci-hub_internal` included), every app network once the `ci-hub`
container that joins them is gone, and the `ci-hub-link_*` networks that link two apps. With `-DeleteAppData` it removes every volume labelled with
the Hub's compose project too, removes containers with `docker rm -f -v`, and then removes any
anonymous volume they mounted that is still there: when Compose recreates a container it mounts
the old anonymous volume by name, and `rm -v` keeps those. An uninstall that keeps the data leaves
the queue's anonymous volume unused, so `-DeleteAppData` also removes every unused anonymous volume
that holds RabbitMQ data naming both of the Hub's queues. It looks inside with a short-lived
container of the queue's image, with the volumes read-only. Without that image on the PC, it logs that
it couldn't check and keeps them. Run it with `-DryRun` to list what it would stop and
remove without doing either.
It must work under Windows PowerShell 5.1, which the installers use: keep double quotes out
of any `--format` template it passes to docker, because 5.1 drops them, and name a label
with a Go raw string in backticks instead.

Stopping an app removes its containers, and so does an uninstall that keeps the data, so
`-DeleteAppData` doesn't rely on containers alone to find the apps. As `apt purge` does, it also
takes the volumes of every app with a folder in the data folder (`apps/<store>/<app>` or
`app-data/<store>/<app>`), which gives the app's compose project. A project of that name with
containers that the Hub didn't label keeps its volumes. Two things can stay: a volume without a
name, if its app had no containers then, as Docker records nothing that ties it to the app, and,
with a custom App data path, the volumes of an app that was removed from the Hub with its data kept.

Where the desktop app set up the Docker engine in WSL, `docker.exe` is in
`%ProgramW6432%\Docker\Docker\resources\bin` and not on PATH. The script and the Scoop
uninstaller look there when PATH has no `docker`. That engine answers only while its WSL distro
runs. When docker gets no answer, the script logs a `WARN` naming the engine and saying
the Hub's and the apps' containers may remain, then carries on. To remove them later, start the
distro (`wsl -l -v` lists it) and run `uninstall-cleanup.ps1` from this repository.

If something in a data folder can't be deleted, `uninstall-cleanup.ps1` tries again for a few
seconds, deletes everything else in the folder, and logs a `WARN` with the first item that stayed
and why.

A PC can have more than one Docker engine, and docker's current context need not be the Hub's.
`uninstall-cleanup.ps1` and the Scoop uninstaller use the engine the Hub recorded in
`%APPDATA%\companion-hub\state\docker-engine.json`, with the client certificate when that is the
engine in WSL. Without a usable record they use docker's current context. Scoop runs its uninstaller
in your own shell, so that one puts docker's environment variables back when it is done.

With "Delete the application data" ticked, the NSIS uninstaller first runs the script with
`-CheckEngine`, which removes nothing and exits with code 3 when the recorded engine doesn't
answer. The uninstaller then asks whether to retry, go on, or stop, before anything is removed. If
it goes on, the Hub's database stays in that engine and a later install picks it up. A silent
uninstall goes on, and a passive one doesn't ask. The record of the engine goes with the data, so
to clean up afterwards, set `DOCKER_CONTEXT` to the engine's context (`wsl-engine` for the one in
WSL, `docker context ls` lists them) before you run the script.

**The Cloudflare tunnel token is removed too** (on Windows only with `-DeleteAppData`, with the deb
only on `apt purge`, never with the rpm). The desktop keeps it in a folder named
`tunnel` *beside* its data folder (`~/.local/share/tunnel`, `%APPDATA%\tunnel`,
`~/Library/Application Support/tunnel`; compose mounts `${ROOT_FOLDER_HOST}/../tunnel`), so
deleting the named Hub folders alone left it behind and a reinstall reconnected the old
tunnel before pairing. Because `tunnel` is a generic name, the Linux and Windows cleanups
delete `token` only when it decodes as a cloudflared tunnel token, `registration.json` /
`leftover.json` only when they carry a `tunnelId`, and `.user-cleared-token`; they remove
`certs/` and the folder itself only when empty, never follow a symlinked folder, and leave
every other file alone. The Homebrew cask's `zap` trashes those same files by name and
removes the folder only when empty. Plain `brew uninstall` (without `--zap`) and dragging
the app to the Trash run no cleanup at all.

**Installed marketplace apps are torn down too** ([#745](https://github.com/companionintelligence/Companion-Hub/issues/745)).
Each app Hub installs runs as its own Compose project (`<app>_<store>`) rather than as part
of the Hub stack, so the uninstallers discover them via the `ci-os-hub.managed=true` label
that Hub stamps on every managed app container (store-agnostic) and remove each app's
containers, networks, and volumes (on Windows the volumes only with `-DeleteAppData`, with the deb
only on `apt purge`, never with the rpm).
Without this, app containers such as
`ci-hermes_ci-marketplace-…` keep running after Hub is gone.

**Docker images are removed too**, for both the Hub stack and every managed app. Image IDs
are snapshotted from each project's containers (plus compose-labeled built images) *before*
the containers are removed, then force-removed best-effort — an image still referenced by a
surviving non-Hub container is skipped. `scoop uninstall` removes them through the desktop app's
uninstaller. Scoop's own pass leaves them.

Upgrades never trigger this purge: the deb `postrm` skips the `upgrade` lifecycle, the rpm
`postun` skips when an instance remains, and AUR/snap run cleanup only on true removal.
Scoop runs its uninstaller on `scoop update` too, and that one returns at once then.

`scoop uninstall` keeps the data, with `--purge` too, which only clears what Scoop itself persists.
To delete the data as well, first uninstall Companion Hub in Windows Settings with "Delete the
application data" ticked, then run `scoop uninstall companion-hub`. After a `scoop uninstall`, run
`uninstall-cleanup.ps1 -DeleteAppData` from this repository: it deletes the Hub's data folder, the
tunnel token, and the Docker volumes of the Hub and its apps.

### Nix

- The `distribution/nix/default.nix` is a standalone derivation. For **nixpkgs** submission, adapt to the nixpkgs package format and open a PR to <https://github.com/NixOS/nixpkgs>.
- For a **personal overlay**, import via `callPackage ./distribution/nix/default.nix {}`.
- Replace the Nix-format sha256 placeholder with the output of `nix-prefetch-url <appimage-url>`.

---

## Deep-link Scheme

All installers should register the `cihub://` URL scheme. The app bundle ID is `computer.ci.app.hub`.

---

## Asset Base URL

All release assets are downloaded from:

```
https://github.com/companionintelligence/Companion-Hub/releases/download/v{version}/
```

See the [releases page](https://github.com/companionintelligence/Companion-Hub/releases) for the full list of artifacts per release.

Homebrew and Scoop are the exception. They install from `https://dl.ci.computer/v{version}/`, the CDN behind the download page and the desktop updater, so they do not depend on this repository's visibility.

---

## Release Validation (Uninstall)

For every release, validate uninstall behavior on at least one machine per OS:

1. Install package and launch Hub once.
2. Create known test state (config + cache + Docker volume).
3. Uninstall package via target channel.
4. Verify Hub state and related Docker resources are removed.
5. Reinstall and verify clean startup.
