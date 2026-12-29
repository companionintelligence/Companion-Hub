# Hub stack self-update

The Hub can replace its own container with a newer release. Settings → Update, the MCP tool `hub_perform_update`, and a daily check all go through `SystemUpdateService` (`packages/backend/src/modules/system-update/`). This page covers what that updater changes, what it refuses to change, what it does when the new version does not work, and how you turn it off on a node.

The desktop app binary has its own updater; see [`DESKTOP-AUTO-UPDATE.md`](DESKTOP-AUTO-UPDATE.md).

## This is one of two channels

Nothing on this page moves the `cihub` CLI. The CLI ships with the desktop package, as a Homebrew
cask or Scoop app, or as a standalone `cihub-<os>-<arch>` release asset; the stack ships as a GHCR
image. Rolling the image never updates the CLI, and a node can sit for weeks with a CLI that lacks
commands the stack and the docs both have — `beta-max` on 2026-09-21 ran `cihub` 0.2.72 against an
untagged image and answered `Unknown pool subcommand: ceiling` for a command that had shipped.

`cihub doctor` now carries a `CLI vs stack` line naming both versions, and `cihub pool update`
prints the same comparison after it redeploys. `cihub self-update` moves the CLI half on a
standalone install. See [Keeping the CLI and the stack together](CLI.md#keeping-the-cli-and-the-stack-together).

## What the updater moves

The updater only advances a **release pin**: a Hub whose running image and whose `CI_HUB_IMAGE` are both `ghcr.io/companionintelligence/ci-hub:<version>`, such as `ci-hub:0.2.70`.

It leaves every other node alone and says why:

| `CI_HUB_IMAGE` or running image | What the updater does |
|---|---|
| `ci-hub:0.2.70` | Moves the pin to the newest stable release, for example `0.2.72`. A pre-release pin such as `0.2.73-rc.1` can also move to a newer pre-release. |
| `ci-hub:dev`, `ci-hub:staging`, `ci-hub:latest`, or any other tag that is not a version | Refuses. The node stays on its channel. |
| `ci-hub@sha256:…` | Refuses. |
| A local build or another registry, such as `ci-hub-ci-hub:latest` | Refuses. |

There is no override. To move a node between channels, edit `CI_HUB_IMAGE` in the Hub env file and recreate the Hub, for example with `cihub pool update`.

Moving a node this way leaves its `cihub` where it was. `cihub pool update` says so on the line it
prints after the redeploy, and `cihub self-update` is what closes the gap on a standalone install.

## Whatever moves a node must record what it moved to

This updater writes `CI_HUB_IMAGE` and `CI_HUB_VERSION` to the env file before it recreates the Hub,
and puts the previous version back there if the update fails. Anything else that changes the running image
owes the same write, and `cihub pool update` now does it too.

It matters because Compose reads the env file on **every** start. A node whose running image and
whose env file disagree is one reboot away from silently reverting to the build it was moved off —
measured across fifteen of seventeen fleet appliances on 2026-09-21, every env file naming an older
digest than the container it sat beside, and nothing anywhere reporting it. `cihub doctor` now
carries an `Image pin` line that fails on exactly that state, read from the env file Compose named
rather than the one the CLI would guess.

A refused manual update returns HTTP 409 with the reason. `GET /api/system/update/check` reports the same reason in `updateBlockedReason` and never offers an update to a refused node.

### How the updater knows what runs

The updater reads the running container through the Docker socket. It never uses `CI_HUB_VERSION`, which comes from the install's env file and was wrong on 10 of 16 fleet Hubs on 2026-09-17.

- The **release** comes from a version tag in the image reference, then from the `org.opencontainers.image.version` label, then from a version tag Docker holds for the same image. A `dev` build has none of these, so `current` reads `dev@<commit>`.
- The **commit** comes from `org.opencontainers.image.revision`.

Release images published before this change, 0.2.71 included, carry `org.opencontainers.image.version=latest`, so on those the version tag is the only source.

### How the updater finds the newest release

`RegistryService.getTagsSinceWithHubFallback` (`packages/backend/src/utils/registry/`) asks two places at once: the Portal registry's tag list for the Hub stack and the public feed `https://dl.ci.computer/latest.json`. A newer release in the tag list wins. The feed answers when the list has none, as when the registry holds only digests and floating tags.

Neither of the two is signed, so they only say which versions to look at. The Hub then reads that release's manifest from `https://dl.ci.computer/v<version>/manifest.json` and checks both of its signatures (`getSignedHubRelease`, and `packages/common/src/release/signed-release.ts`). A version without a manifest is still being published, so the Hub leaves it out and looks at the next one below. A manifest that can't be read, or that fails the check, counts as a failed lookup.

Each read gets 10 s and one more try after a failure with no answer or a server error. Each of a host's addresses gets 5 s to accept the connection. The lookup of the versions ends after 20 s, and so does the read of a release's manifest, which comes after it. A failed read is kept for a minute before the next caller asks again. The Hub log warns about the first failure and logs the repeats at debug until a read works. When the lookup fails, `GET /api/system/update/check` answers `latest: "unknown"` with the reason in `latestLookupError`, Settings says "Could not check for updates.", the daily check logs `Auto-update skipped: could not get the latest version.` and an update with no target version is refused.

## How the updater recreates the Hub

The updater recreates the Hub the way compose created it, not the way a standard install would lay it out.

1. It reads the running container's `com.docker.compose.*` labels: project, service (`ci-hub`, or `ci-os-hub` on older compose files), working directory, compose files, and env file. A label that names a path inside the Hub container, such as `/data/.env`, is translated to the host path through the container's bind mounts.
1. It takes the image's digest from the release's signed manifest, pulls that digest, and gives the image its version tag on this computer. A tag on GHCR can be moved; a digest names one image only. Without a signed manifest that names the image, the update is refused with HTTP 409, or 503 when the manifest could not be checked, and nothing is written or pulled. Releases up to 0.3.27 name no image there, so the updater can't go back to one of them. If the pull fails, the Hub stays as it is. When somebody started the update, **Settings** says why it failed.
1. It writes `CI_HUB_IMAGE` and `CI_HUB_VERSION` to the env file. When that file has no `RABBITMQ_PASSWORD`, or `admin`, it also writes the broker password the running Hub uses, which the broker already accepts. The compose that created the Hub falls back to `admin`, or refuses to start, when the env file names none ([#884](https://github.com/companionintelligence/Companion-Hub/issues/884)). A Hub running on `admin` writes nothing here. Only a Hub that has this change does this write; see the note below.
1. It starts a short-lived updater container named `<hub container>-stack-updater`. The container binds each host path at the same path, so the compose client reads the same files the Docker daemon mounts. Compose runs with only the env file, the target image, and absolute `ENV_FILE` and `COMPOSE_FILE_HOST` values; the Hub's own process environment does not reach it.
1. The updater container checks that the env file is readable and that compose resolves the Hub service to the target image.
1. It checks that the disk has room for twice the Hub's database. Then it stops the Hub and copies the database inside Postgres, as `before_update_<database>`. The copy adds to the time the Hub is away: less than a second for a 10 MB database, about 3 s for a 160 MB one, and more on a busy disk.
1. It runs `docker compose up -d --no-deps --force-recreate --no-build --pull missing <service>`, so compose uses the image that was just checked, even under `pull_policy: always`. It does not recreate the queue or database and does not remove orphans.
1. It waits until the new Hub is healthy and has stayed so for a minute, then drops the copy. If the new Hub does not get there, see [When the new version does not work](#when-the-new-version-does-not-work).

The updater container runs compose through the image's own `/usr/local/bin/docker-compose`, and only falls back to `docker compose` in an image without that binary. `docker compose` inside the image depends on a `cli-plugins` symlink under the Hub's Docker config directory, which was missing on 5 of 14 fleet Hubs on 2026-09-17.

If one of these steps fails before the new Hub runs, the updater starts every container of the project that was running when it began. If the Hub container is not on the target image, it restores the previous env file. The daily check then tries the same version again the next day.

Postgres copies a database only while nobody uses it. The updater closes idle sessions, such as those of a database tool, right before the copy. A session that is working, such as a backup, is left alone. The updater tries three times over 15 s, and then the update fails. If the updater can't read the disk space, it makes the copy without that check.

The broker-password write runs in the Hub that starts the update, so a Hub released before #884 does not do it. Such a Hub, updating to a release with #884, recreates the new Hub from an env file with no `RABBITMQ_PASSWORD`, and the older compose passes `admin`. That is why the Hub still starts on `admin` in production, with a loud warning: refusing it would leave such a node restarting in a loop, and an updater that old would not notice because `compose up` itself succeeded. The escape hatch stays until the migrations have shipped; removing it is a follow-up. To move a node off `admin` now, run `cihub up` or `cihub pool update` on it, or open the desktop app, any of which gives the env file and the broker a password of their own.

The updater refuses with HTTP 409, and leaves the env file as it was, when it cannot reproduce the stack:

- The Hub container has no compose labels.
- Compose read a different env file than the one mounted at `/data/.env`. For example, compose ran without `--env-file` and read the project's `.env`, while `ENV_FILE` mounted `.env.dev`, as on core-3 and beta-3-glass.
- A compose path is not an absolute POSIX path, contains a comma, or overlaps a directory the updater container needs.

`GET /api/system/update/check` reports these refusals in `updateBlockedReason` too, unless the desktop host listener is reachable. The daily check skips such a node instead of failing on it, even when the listener is reachable, because it never hands an update to the desktop app.

If the updater container cannot start at all, the Hub restores the env file and returns HTTP 500. While the Hub downloads an update that somebody started, or the updater container of the last update is still at work, the Hub refuses another update with HTTP 409.

When you start the update from Settings or with `hub_perform_update`, and the desktop host listener accepts it, the Hub checks the release's signed manifest and writes the new pin. The desktop app then installs its own new version, stops the stack, and pulls on its next start, by version tag; steps 2 and 4 to 8 do not run. The channel check still applies first. A desktop app that is already the newest version has nothing to install and answers `already latest`. The Hub then runs the steps above itself, or refuses when it cannot reproduce the stack.

The daily check never hands the update to the desktop app. The desktop installer can ask for the computer's password, and nobody may be there to type it. The daily check runs the steps above and updates the Hub image only, and Settings offers the desktop app update.

## When the new version does not work

`docker compose up` succeeds as soon as the container starts, so the updater watches the Hub after that. The new version has 10 minutes to become healthy and must then stay healthy for a minute. Docker's own health check gives up after about 5 minutes. The updater waits twice as long, because a slow computer also has to migrate the database during the first start. If the Hub has restarted five times or does not stay running, the updater stops waiting.

Healthy means what the container's health check says. If the install has no health check, or the version before did not pass it, the updater asks `/api/health/live` inside the container.

If the new version does not become healthy, the updater puts the previous one back:

1. It stops the new version and looks at the newest migration in the database.
1. If no migration ran since the copy, the database stays as it is, with everything that happened since. If one did, the updater puts the copy back and keeps the migrated database as `after_update_<database>`. What people did on the new version is only in that one, and **Settings** says that those changes need to be made again. An older Hub starts on a newer database without an error and fails later, so it never gets one.
1. It writes the previous `CI_HUB_IMAGE` and `CI_HUB_VERSION` to the env file, recreates the Hub from the image that is still on the computer, and waits for it in the same way.

The previous Hub starts the running apps again, as after any change of version.

The updater leaves the version and the reason in `<ROOT_FOLDER_HOST>/state/hub-update-failed.json`. For as long as the Hub runs an older version than that one:

- **Settings** says which update did not work and why. You can start it again there.
- The daily check does not try that version again. It waits for a newer one. If the update failed before the new version ran, for example because the disk was full or the download failed, the file says `"tried": false` and the daily check does try it again.
- The Hub does not wake agents about that version. `GET /api/system/update/check` and `hub_check_for_updates` name it in `failedUpdate`.

The next update that works removes both database copies and names them in the log. It leaves one that a database tool is still connected to, and a later update removes that. A factory reset removes them too. If another update has to be undone before that, its migrated database replaces the older `after_update_<database>`, even while a database tool is connected to that one. In the same way, the copy that an update makes replaces an older `before_update_<database>`.

The updater can't undo an update in these cases:

- **The computer or Docker restarts while the updater is at work.** The updater is gone, and the new version stays. After a restart before the new version runs, the previous Hub comes back by itself. The env file can then name the other version, which the next `docker compose up` starts. `cihub doctor` shows that in its `Image pin` line, with the command that puts it right.
- **The updater can't copy the Hub's database.** It uses `psql` in the container that `POSTGRES_HOST` names, as the Hub's own database user. If that does not work, or the user may not create databases, it updates without a copy and says so in the log. It then goes back only if the new version never started.
- **The database does not answer for a minute after the new version was stopped.** The new version stays, because the updater can't tell whether the previous one can use the database.
- **The new version changed files in the data folder.** The updater puts back the database, not files such as those in `state/`.
- **The desktop app made the update.** The updater container has no part in it.

The script that waits and goes back comes from the version you update from, not from the one you update to. A Hub from before this change still ends its update at `docker compose up`.

The tests are `stack-updater.test.ts`, which runs the script against a stub `docker`, and `system-update.service.test.ts`, both in `packages/backend/src/modules/system-update/__tests__/`.

## When the daily check runs

The Hub looks for a new version once a day. It keeps the time of the last look in `<ROOT_FOLDER_HOST>/state/hub-update-check.json`, so a computer that is off every night gets its updates too. After each start the Hub waits 15 to 45 minutes, a different time on every start, and then looks if a day has passed.

The daily check downloads the new version at once and changes to it in a quiet moment. A moment is quiet when all of these are true:

- No app is being installed, updated, started, stopped, or changed in another way.
- Nobody used the Hub, or an app through it, in the last 30 minutes. A Hub page behind another tab does not count. One that is in front does, also when nobody sits there.
- The Hub is not passing on a model request and is not downloading a model.

Until then the Hub looks every 5 minutes. After a day it changes to the new version even while somebody uses the Hub, but still not while an app is being changed. The Hub can't see somebody who opens an app at its own port, except while it passes on a model request of that app.

An update that somebody starts does not wait for a quiet moment.

The tests are `daily-check.test.ts` and `hub-use.service.test.ts` in `packages/backend/src/modules/system-update/__tests__/`.

## What open pages hear

Every page keeps a connection to the Hub. The first message on it, `hub_hello`, names the version that runs. It also says that an update somebody started is under way, or which newer version did not work. A page that is reloaded during the download therefore goes on waiting for the end, and so does a page that somebody else has open. The pages hear nothing when somebody installs the running version again, or an older one, because a greeting could not tell them how that ended.

The new Hub greets the pages when they connect again. An update that fails before the Hub is stopped brings no new connection. So the Hub also sends the message when an update that somebody started begins, when it fails, and when an updater container is gone and has not replaced the Hub. It asks Docker every 5 seconds whether that container is still there.

The desktop app does not tell the Hub how its own update ended. If the Hub is still there 15 minutes after it handed over an update, it greets the pages again, and **Settings** says that the update could not be confirmed.

The tests are `system-update.service.test.ts` and `sse.service.test.ts` in the backend, and `sse-provider.test.tsx` and `general-actions.test.tsx` in the frontend.

[A waiting update](system/frontend.md#a-waiting-update) describes how the pages show that a newer version is there.

## Turn off auto-update on a node

The daily check updates a release-pinned node only while `autoUpdates` is on. It defaults to on.

To turn it off, use any one of these:

- In the Hub UI, open **Settings** and turn off **Auto-update stack**.
- Call `POST /api/system/update/auto-updates` with `{"enabled": false}` as the operator who claimed the Hub or an organization owner or admin.
- Call the MCP tool `hub_set_auto_updates` with `{"enabled": false}`, using a key that the operator who claimed the Hub or an organization owner or admin created in **Settings** > **Security**.
- On the host, set `"autoUpdates": false` in `<ROOT_FOLDER_HOST>/state/settings.json`.

The value must be the JSON boolean `false`. The endpoint and the MCP tool reject anything else, and a string such as `"false"` in the file counts as on.

The Hub reads the file at every check, so the change applies without a restart. Other settings writes keep the value. A node on a channel such as `:dev` never auto-updates, whatever this switch says.

## Where to look when an update fails

- `<ROOT_FOLDER_HOST>/logs/hub-stack-update.log` has one block per attempt. Lines from the updater container start with `stack-updater:`. If the new version did not work, the last 50 lines of its log are in the block too, because its container is gone afterwards. The block ends with one of these results:

  | Result | What it means |
  |---|---|
  | `result=ok` | The new version runs. |
  | `result=rolled_back` | The new version did not work, and the previous one runs again. |
  | `result=failed` | The update did not get as far as the new version, or the previous version could not be put back. The lines above it say which. |
  | `result=interrupted` | The stack was stopped or the Hub was moved to another image while the updater waited, so the updater left it as it was. |

- The Hub log records every refusal as `Hub stack update refused:`, every skipped daily check as `Auto-update skipped:`, and every update the daily check starts as `Auto-update: updating the Hub image only`.
