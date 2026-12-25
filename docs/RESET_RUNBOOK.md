# CI-Hub reset runbook

Companion Hub has several reset surfaces. They are **not** equivalent — pick the one that matches how much state you need to remove.

## Quick reference

| Goal | Use this | Removes users? | Removes apps/data? | Removes Portal pairing? |
|------|----------|----------------|--------------------|-------------------------|
| Full wipe (first-operator flow) | `cihub reset <env> --yes` | Yes | Yes | Yes (local artifacts) |
| Full wipe while Hub is running | Settings → **Factory reset Hub** | Yes | Yes | Yes (local artifacts) |
| Re-pair device only | Settings → Network → **Re-register Device** | No | No | Yes (local pairing only) |
| Clear local tunnel token | Desktop tray → **Clear Tunnel Token** | No | No | Partial (token file only) |

After any **full** reset, start the stack again (`cihub up dev`, `cihub up prod`, or launch Companion Hub desktop) and open `http://localhost:5002/login` — you should see the first-operator setup flow (`isConfigured: false`).

`cihub reset` removes the database, so the next start makes a new one, with the PostgreSQL version for new Hubs. **Factory reset Hub** empties the database and keeps its version.

`cihub up prod` run outside a CI-Hub checkout (appliance mode) will recreate `~/.local/share/companion-hub` if it is missing. It prompts interactively for a database password (`POSTGRES_PASSWORD`); set that variable in the environment to skip the prompt.

## CLI: `cihub reset`

From the CI-Hub repository (dev) or from any directory in appliance/prod mode:

```bash
cihub down dev              # optional — reset also tears down containers
cihub reset dev --dry-run   # optional — list what the reset would remove, change nothing
cihub reset dev --yes       # or: cihub reset prod --yes
cihub up dev --detached
```

What it does:

0. Lists the apps and containers it will remove (step 1) before it asks for confirmation. `--dry-run` prints that list and the host data it would delete, including any folder in it that you cannot delete as your user (step 5) and, on an appliance, which files in the tunnel folder are the Hub's (step 4), then stops. If Docker cannot list containers, the reset stops without removing anything: an app with a restart policy would come back with the daemon, against the deleted data.
1. Removes every installed app. An app is the compose project named by the `com.docker.compose.project` label of a container labelled `ci-hub.managed=true` or `ci-os-hub.managed=true`. Reset removes the project's containers, networks, and volumes, named or not, including services you added in the app's `user-config` compose file. Apps are separate compose projects, so the next step does not reach them, and apps left running keep bind mounts into the deleted data directory and Hub credentials the reset Hub rejects.
   It also removes any other container attached to the Hub network (`ci-hub_network`, `ci-os-hub_network`, or their underscore spellings) that is not part of the Hub's own compose project. The Hub never installed these, so it has no record of them before or after the reset. Only the container goes; no named volume can be traced to it, and its bind mounts under the data directory go with step 4. On beta-max (2026-09-22) four containers started with `docker run` under Hub-style app names ran on `ci-hub_network` against `app-data/`, invisible to the Hub, which could not stop, expose, or uninstall them.
2. `docker compose down -v --remove-orphans` — removes Hub containers **and** named volumes such as `ci_hub_pgdata`
3. Verifies lingering Hub volumes (`ci_hub_pgdata`, `ci_hub_app_data`, `hub_tailscale_state`, or one of them behind a Hub project prefix such as `ci-hub_ci_hub_pgdata`) and removes any leftovers. A volume whose name merely contains one of them, such as a database backup kept as `ci_hub_pgdata_old`, is left alone. On an appliance, reset also removes every volume Compose labelled for a Hub project (`ci-hub`, `ci-os-hub`, `runtipi` or `runcihub`), whatever its name. That includes a volume you declared in the Hub's own `user-config/hub-compose.yml`, so keep a backup in a volume you created yourself with `docker volume create`. In both modes it removes the Hub containers' volumes that have no name, the queue's among them, and any unused one that an earlier queue left. It finds those by looking inside, read-only, with a container of the queue's image. Without that image it keeps them and says so
4. Deletes host `hub-data` / tunnel directories (repo dev) or the canonical `companion-hub` tree (prod appliance). On an appliance it also deletes the Hub's files in the `tunnel` folder beside that tree; see [The appliance tunnel folder](#the-appliance-tunnel-folder). In a checkout the tunnel folder is deleted whole only when it is inside the repository, as with the default `ROOT_FOLDER_HOST`; anywhere else it gets the appliance's rules.
5. If a folder survives because containers wrote files into it as root (EACCES), retries through a root container, `docker run --rm -v <folder>:/d alpine rm -rf /d/*`, in both modes. With rootless Docker that container's root is your user, so it cannot delete files owned by root either. A tunnel folder outside the repository, which includes every appliance one, never gets this retry, because the container empties the whole folder.
6. Checks that the apps' containers and volumes, the Hub's containers, the Hub volumes, the host folders, and the Hub's files in the appliance tunnel folder are gone. It prints **Reset complete** only when they are. Otherwise it prints **Reset incomplete**, lists each survivor (for a folder, the folders inside it that stopped the delete, the errno, and the owner), prints the commands that finish the job, such as `sudo rm -rf -- '<folder>'`, and exits 1. `cihub recreate` then does not start a Hub on the old data.

Every `docker` call in steps 1 to 6 goes to the Docker engine the Hub is pinned to (`state/docker-engine.json` in the data dir, shared with the desktop app), as `docker compose down` already did. The pin is read before anything is deleted. The `docker` commands that **Reset incomplete** prints name that engine too, as `docker --host <engine> …`, because your shell's `docker` may default to another one. Before this, on a machine with two engines (Docker Desktop beside colima or a WSL engine) the app teardown, the final check, and the root container went to the default engine, so reset could remove nothing from the Hub's engine and find nothing left on the other.

In a checkout, a root folder or tunnel folder that is the repository, holds it, is your home directory, or lies outside both is refused and reported, never deleted. The tunnel folder beside a refused root folder is refused with it. Paths are compared after resolving symlinks and, on a case-insensitive filesystem, letter case, so `ROOT_FOLDER_HOST=.`, `..`, `$HOME`, a symlinked spelling of the repository, or `~/Repo` for `~/repo` cannot turn `cihub clean` into `rm -rf` of the checkout or of the folder that holds it. `--dry-run` shows each refusal.

During the 2026-09-26 fleet rebuild, reset hit EACCES on the data dir on 3 of 17 nodes (core-2, core-3, fzzy), still printed "host data were removed", and exited 0. On 13 of the other 14 the data dir was deleted, and a `companion-hub` folder was back within seconds anyway: the GPU probe timer (`cihub-gpu-processes.timer`, see [fleet-setup.md](fleet-setup.md)) writes `state/hardware/gpu_processes.json` every 15 s and creates the folders it needs (on core-6 the desktop app also wrote `logs/`). That folder is harmless and does not need to be moved aside: `cihub up` and `fleet install` seed a fresh install whenever `.env` and the compose file are missing, whatever else the folder holds. When the timer is installed, **Reset complete** says so.

Use this when the Hub API is down, Docker state is corrupted, or you want the same outcome as a factory install.

Step 1 assumes one Hub per Docker daemon, because the managed labels do not say which Hub installed an app.

`cihub clean` removes installed app containers and their networks, and the other containers on the Hub network, before it deletes the data directory, and keeps their named volumes. `cihub down` stops only the Hub's own project, so without this step `cihub down && cihub clean` left apps running against deleted bind mounts. Clean deletes host folders as in steps 4 and 5, including the Hub's files in the appliance tunnel folder. If one survives, it lists what is left in the same way and exits 1.

The legacy `scripts/nuke.sh` and `scripts/unsafe-cleanup.sh` also remove installed apps before they delete Hub state. If Docker cannot list containers, they stop without deleting anything, because apps with a restart policy come back with the daemon. To keep the apps, run `sudo scripts/nuke.sh --keep-apps`; the script lists them and what they still depend on.

### The appliance tunnel folder

Compose mounts `${ROOT_FOLDER_HOST}/../tunnel`, and on an appliance `ROOT_FOLDER_HOST` is the data dir. The tunnel folder therefore sits beside `companion-hub`, not inside it:

| Platform | Tunnel folder |
|----------|---------------|
| Linux | `~/.local/share/tunnel` (or `$XDG_DATA_HOME/tunnel`, unless another snap set it) |
| macOS | `~/Library/Application Support/tunnel` |
| Windows | `%APPDATA%\tunnel` |

With `CI_HUB_DATA_DIR` set, it is the `tunnel` folder next to that directory.

It holds the Cloudflare tunnel token and `registration.json`. Reset used to delete only the data dir, so both survived every appliance reset, and the next `cihub up` found a registered token and started `cloudflared` on the previous Hub's tunnel. On core-2, `tunnel/certs` from 2026-08-10 was still there after every reset since.

`tunnel` is a generic name that another program could use, so reset and `cihub clean` delete only the Hub's files there, by the same rules as `cihub uninstall`:

- `token`, only when it is a cloudflared tunnel token
- `registration.json` and `leftover.json`, only when they contain a `tunnelId`
- `.user-cleared-token`
- `certs/`, and then the folder itself, only when they are empty

Symlinked files are skipped. If the tunnel folder is itself a symlink, reset does not follow it. When the Hub's files are behind that link, reset names them and exits 1. Everything else in the folder stays. It is listed as kept, and it does not make the reset fail.

If you cannot delete one of the Hub's files as your user, reset prints a command that deletes only those entries, for example `sudo rm -f -- '<tunnel>/token' '<tunnel>/registration.json' && sudo rmdir -- '<tunnel>/certs' '<tunnel>'`. It never prints `rm -rf` for this folder.

## Settings: Factory reset Hub

**Settings → General → Factory reset Hub**

- Requires an **operator** login
- Requires typing the confirmation phrase: `factory-reset`
- Calls `POST /api/system/factory-reset`
- Refuses to run, and changes nothing, when the Hub's data folder (`ROOT_FOLDER_HOST`) is `/`, the top of drive C (`C:\`, `/mnt/c`, or `/c`), or a home folder such as `/home/<user>`, `/Users/<user>`, or `C:\Users\<user>`, or a link to one, and names the folder. The Hub container can't see the host's home, so this goes by the shape of the path. The top of another drive, such as a `D:\` given to the Hub, is allowed
- Tears down installed apps, wipes Postgres tables (including `user` and every API key, so agents and `cihub api-key` users need new keys afterwards), clears `settings.json` and registration artifacts, and empties the `app-data`, `apps`, `repos`, `backups`, and `user-config` folders
- Clears the cloud provider keys the running Hub still held from `settings.json`, so apps installed afterwards get none of them, and puts the inference, Hub Pool, and app resource settings back to their defaults. The General settings (time zone, guest dashboard, app data path, log level and the rest) go back to what the Hub has without `settings.json`: the value from its environment or `.env`, or the default. The Hub process runs in that time zone again at once. The domain stays until the next pairing sets it. The log level the Hub logs at changes only with a restart, as it does after any save (tests: `factory-reset.service.test.ts`, "the General settings the running Hub holds"; `configuration.service.test.ts`, "the General settings")
- Empties every Postgres table, not only users and apps. Hub Pool pairings go with this Hub's pool identity, so a Hub it was paired with sees it refuse requests until someone unpairs it there. Memory connections, cached entitlements and the job and event history go too. So do the database copies that an undone Hub update left (test: `factory-reset.service.test.ts`, "the database copies that a Hub update left"), and the app stores a person added. The CI Marketplace store is registered again and its catalog downloaded, so pairing again restores the device's apps without a restart
- Removes the model pins (`state/inference-pinned-models.json`) and the record of what each app was handed (`state/inference-handouts.json`), so the next start pins nothing. It also unloads each pinned model the engine still holds, which the Hub loaded to stay in memory for good. It asks only the Ollama (or Lemonade) the Hub is configured with and only for a model listed under that exact name, so a shared Ollama loses only the models the Hub pinned. Other models already loaded stay loaded until a load needs the room. `state/inference-footprint-sightings.json` stays: it records what each model took on this hardware
- With **Also remove this Hub's apps from Companion Portal** ticked, asks CI Portal to remove them as the reset starts, while the apps are torn down. It waits for CI Portal's answer until 45 seconds after the start, before it forgets the device key. The entries for ports exposed This Machine Only or on the Private VPN are removed once the apps are torn down. If CI Portal hasn't answered by then, the reset goes on and says the removal isn't confirmed yet. The Hub log says how the removal ended. If the apps are still listed a few minutes later, delete the device in CI Portal (tests: `factory-reset.service.test.ts`, "beside the app teardown" and "when the Portal has not answered by the deadline")
- Forgets the Portal device key and move key in the running Hub, not only in `settings.json`. Right after the reset the pairing page shows only the pairing form, as it does after a restart. To pair onto the same device in CI Portal again, use **Regenerate pairing code** in its device menu. CI Portal refuses an **Add Device** code while that device exists
- Removes the record of the images each app pulled (`state/pulled-images`). Left in place, it would claim images for an app of the same name on the next Hub. Uninstalling that app would remove them.
- Removes a pending password change request (`state/password-change-request`) and the last pairing's apps check (`state/pairing-app-check.json`). Left in place, the first would set the next first operator's password if they claimed the Hub within its 15 minutes. The second held app sync and named the old device's apps for a restore
- Leaves `settings.json` holding only a new host-local key (`hubLocalKey`). The running Hub accepts the new key at once and refuses the old one, so `cihub` and the desktop app, which read the key from that file, keep working without a restart
- `user-config` holds each app's env and compose overrides, and also the Hub's own compose override (`hub-compose.yml`) and the Hub process's home folder (its `.gitconfig`). All of it goes, as with `cihub reset`
- Leaves `media` alone, files and folders: it is the shared media library (books, films, music and downloads that media apps use). `cihub reset` still deletes it with the rest of the data folder
- Leaves a folder alone when it is a link (a symlink, or a junction on Windows) to a folder with another name, which puts its contents outside the Hub's data folder. The Hub reads where each folder is mounted from in `/proc/self/mountinfo` and names that folder, as `backups/`, with the files it could not delete. A link to a folder with the same name is emptied, unless that folder is in a home folder (`~/repos`, say), which the reset leaves alone and names the same way
- Those folders are bind mounts, so each one is emptied and kept. If anything is left in one, the reset stops before it touches Postgres, and the page says how many files or folders are left, names the first three, and points to `cihub reset --yes`. The apps are already uninstalled by then, and each one whose teardown worked is gone from the app list. The Hub log lists up to ten per folder. Running the reset again is safe
- Does **not** remove Docker named volumes — use `cihub reset --yes` if you also need `ci_hub_pgdata` removed while containers are stopped

Best when the Hub is healthy but auth/setup is stuck after a partial reset.

## Settings: Remove this Hub from my account

**Settings → Network → This Hub in your account → Remove from account**

- Opens CI Portal at `/home?remove_device=<device id>`, where an owner or admin confirms deleting the device
- Deleting the device in CI Portal removes its web addresses and apps from the account
- While the page stays open, the Hub checks in about every 30 seconds for up to 15 minutes. When CI Portal answers `DEVICE_NOT_ACTIVE`, the Hub resets and opens the pairing screen
- If the page closes first, the next check-in resets the Hub the same way, within 30 minutes

The Hub cannot remove itself from CI Portal. Its device key is also held by first-party apps, so CI Portal accepts removal only from a signed-in owner or admin.

## Settings: Reset this Hub only

**Settings → Network → This Hub in your account → Reset this Hub only**

- Clears `device_registration`, tunnel token, `tunnel/registration.json`, and resolved env, and stops `cloudflared`
- Stops a pairing that is still setting up, so the Hub stays unregistered. If CI Portal answers that pairing, the Hub keeps the device key and move key CI Portal issued with that answer, because CI Portal no longer accepts the earlier ones
- **Does not** delete the operator account
- **Does not** change CI Portal: the device, its web addresses, and its apps stay in the account
- Use when you only need to pair again with CI Portal, not wipe local users/apps

The API is `POST /api/registration/reset`. It accepts only a person signed in to the Hub; the Portal device key, the CLI JWT, and app or MCP keys get 403.

To pair again, complete device registration at `/device-registration`.

## Desktop tray: Clear Tunnel Token

**Tray menu → Clear Tunnel Token (not full reset)**

- Stops the Hub compose project (best effort)
- Stops managed app containers (best effort)
- Deletes the Cloudflare tunnel token file on disk
- **Does not** truncate Postgres or remove operators

Labelled explicitly so it is not confused with a full reset.

## Verify a full reset worked

```bash
# Postgres volume should be gone after CLI reset
docker volume ls -q | grep -xE '(ci-hub_)?ci_hub_pgdata' || echo "pg volume gone OK"

# After `cihub up`, user table should be empty
docker exec ci-hub-db psql -h localhost -p 6543 -U companion -d companiondb \
  -c 'SELECT COUNT(*) FROM "user";'

# API should report unconfigured
curl -s http://localhost:5002/api/user-context | jq '.isConfigured, .isLoggedIn'
```

Expected: `isConfigured: false`, `isLoggedIn: false`, user count `0`.

## CI Portal note

Local factory reset / CLI reset clears **Hub-side** registration artifacts. The device record in CI Portal stays until you re-pair, or an owner or admin deletes it in CI Portal (see [Remove this Hub from my account](#settings-remove-this-hub-from-my-account)). Portal-side re-register behaviour is handled in the separate `ci-portal` repository.
