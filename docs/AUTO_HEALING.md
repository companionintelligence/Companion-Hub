# Auto-Healing

The Hub is designed to bring itself up — and keep itself up — without the user
having to understand Docker, Traefik, or compose internals. This document
describes the layers of self-healing that run automatically, with particular
attention to what happens on **first-time setup** (the very first launch on a
new machine).

The healing logic lives in three places:

| Layer | Where | Heals |
|-------|-------|-------|
| **Desktop (Tauri/Rust)** | `packages/desktop/src-tauri/src/main.rs`, `hub_manager.rs` | The Hub stack itself — Traefik, Postgres, RabbitMQ, the Hub backend |
| **Backend (NestJS)** | `packages/backend/src/.../app-lifecycle`, `app.service.ts` | Installed marketplace apps and their reconciled status |
| **Docker Compose** | `docker-compose.prod.yml` | Per-container crash recovery and startup ordering |

---

## On first-time setup

When the desktop app launches for the first time, there is no running Hub, no
saved configuration hash, and no persisted Traefik state. The first-launch path
is the most healing-heavy path the app ever runs:

1. **Initialize the data dir and compose files.** `hub_manager::initialize_hub`
   creates the Hub data directory, seeds `docker-compose.prod.yml` and `.env`,
   and runs the **Traefik runtime preflight** (`prepare_traefik_runtime_state`),
   which seeds `state/traefik/config/traefik.yml`, `dynamic/dynamic.yml`, the
   `tls/` directory, and `acme_storage.json` if any are missing. It leaves a
   Traefik file the Hub wrote alone, even one from another release after the
   Hub's own update: the Hub writes both from its assets on every boot.
   (`main.rs` setup hook, ~L190–207)

2. **Decide to start.** The hash-based reconciliation block sees that no
   containers exist yet and sets `should_start = true` with the reason
   *"containers are missing"*. (`main.rs`, ~L216–265)

3. **Pre-clean, then start.** Before the first `compose up`, the app runs
   `cleanup_stale_project_containers` to clear any leftovers from a prior
   install/uninstall cycle, then calls `start_hub` on a background task.
   (`main.rs`, ~L267–333)

4. **Start with self-heal + retry.** `start_hub` (in `hub_manager.rs`) brings the
   stack up under a retry loop that repairs common first-run failures — see
   [Stack startup self-heal](#desktop-stack-startup-self-heal) below.

5. **Compose enforces ordering and keeps containers alive.** Health checks gate
   `depends_on`, and every container has `restart: unless-stopped`, so a service
   that crashes during the first cold start is restarted by Docker automatically
   — see [Container-level recovery](#container-level-recovery-docker-compose).

6. **Backend schedules ongoing reconciliation.** Once the Hub backend boots, it
   registers the repeatable jobs (5-minute app status sync, 15-minute repo
   update) described in [Installed-app reconciliation](#installed-app-reconciliation-backend).

The user sees the onboarding wizard while all of this happens behind the
front end (`hasCompletedOnboarding` is `false` until they finish). If Docker
isn't running yet, the desktop app logs *"Skipping auto-start because Docker is
not currently available"* and the same reconciliation runs on the next launch
once Docker is up — first-time setup is **idempotent and resumable**.

---

## Desktop: hash-based reconciliation

**Where:** `packages/desktop/src-tauri/src/main.rs` (setup hook, ~L216–340)

On **every** launch (not just the first), the app decides whether to (re)start the
Hub stack by comparing the current configuration against the last-known-good
state. It computes a SHA-256 hash of `docker-compose.prod.yml` + `.env` and
compares it to `.config-hash` in the data dir.

`should_start` is decided in priority order:

| Condition | Decision | Why |
|-----------|----------|-----|
| User explicitly stopped the Hub (`.user-stopped` marker) | **don't start** | Honour the user's "Stop Hub" decision across relaunches |
| Containers missing | **start** | First launch, or containers were removed |
| Hub container stopped, missing or restart-looping | **start** | `hub_needs_runtime_recovery` |
| Database, queue or Traefik stopped or missing beside a running Hub | **start** | Such as a Traefik that lost port 80 at boot (`stopped_core_services`) |
| Traefik recreate required (preflight changed mounted state) | **start** | Runtime state changed; Traefik must be recreated before reuse |
| Config hash changed | **start** | Upgrade, env fix, or compose change |
| Otherwise | **do nothing** | Containers exist, config unchanged, no repair pending |

The decision and its reason are written to the desktop log. After a start
attempt, the new hash is persisted **regardless of compose exit status** — a
partial start (e.g. a Traefik port conflict) is still a valid state, and saving
the hash prevents every relaunch from re-running compose forever.

This is what heals a **poisoned upgrade**: if a new Hub version ships a changed
compose file or `.env`, the hash mismatch forces a recreate on next launch
without the user doing anything.

---

## Desktop: stack startup self-heal

**Where:** `packages/desktop/src-tauri/src/hub_manager.rs` — `start_hub` /
`start_hub_inner` (~L3208–3583)

`start_hub` is guarded against concurrent invocation by an atomic
`START_IN_PROGRESS` flag with an RAII guard, so overlapping start requests
collapse to one. Before the retry loop it runs the **Traefik preflight**
(`prepare_traefik_runtime_state`) and, if that changed mounted state, writes a
recreate marker so Traefik is recreated rather than reused.

The core is a retry loop, `for attempt in 1..=MAX_START_RETRIES` (**3 attempts**:
1 initial + 2 retries). On each failed `docker compose up -d`, the combined
output is pattern-matched and a **targeted repair** runs before retrying:

| Detected failure | Repair action | Retries? |
|------------------|---------------|----------|
| **Container name conflict** (stale containers from a prior install) | `cleanup_stale_project_containers` (compose down) + 2s pause | Yes |
| **Host port bind conflict** (80/443 already bound) | Release stale Traefik, `ci-hub-db` (6543) and `ci-os-hub-queue` (5001) if not running, clean orphaned port proxies, compose down + 2s pause | Yes |
| **Docker-config mount path poisoned** (host bind for `/data/.docker/config.json` became a directory) | `ensure_hub_docker_config_state` rebuilds it + 1s pause | Yes |
| **OCI runtime error** (Docker Desktop / WSL2 broken) | Log and **stop retrying** — needs a manual Docker restart | No |
| Any other transient failure | Exponential backoff: `2^attempt` seconds, then retry | Yes |

On a successful `compose up`, the app then calls `wait_for_hub_healthy()` and
only reports success once `ci-os-hub` reports **running: healthy**. If compose
succeeds but the Hub never becomes ready, the error includes a "view logs" hint.

All steps append to the desktop log (`hub.start` channel) so a failed start is
diagnosable after the fact.

---

## Installed-app reconciliation (backend)

**Where:** `packages/backend/src/modules/app-lifecycle/app-status-sync.service.ts`,
scheduled from `packages/backend/src/app.service.ts`

On bootstrap the backend registers two repeatable jobs:

- `update_all` — every **15 minutes**, from a random time in the quarter hour on (syncs the app stores)
- `sync_app_statuses` — every **5 minutes** (reconciles installed-app status)

After a Hub version change or nightly build (`buster !== version || version === 'nightly'`)
it also brings running apps in line with the new Hub version. The Hub regenerates each
app's compose file and `app.env`, then runs `docker compose up --detach --remove-orphans`
**without** `--force-recreate`. Compose recreates a service only when its resolved
definition differs from the container's `com.docker.compose.config-hash` label. That
definition covers the image, labels, mounts, networks, and environment, including
`env_file` contents. Services whose definition did not change keep running. Two things a
new Hub version would write differently stay as the running app has them, because the app
can do without the change: `CI_HUB_VERSION` in `app.env`, and the certificate resolver
that Hubs up to 0.3.25 named on the HTTPS routers of an app on Public web. The next start or
restart from the dashboard, or the app's next update, writes both anew. Anything else that a
Hub version changes for all apps, such as a label or a variable, recreates every running app
on every Hub. That restarts the app and drops what it wrote outside its volumes. An AI app
also keeps the address, key and models it has while no engine answers. When Ollama or another
Hub in the pool answers in place of the chosen engine, the app gets that one's model. Twenty
seconds after the start, once per Hub version and only when an engine is chosen, the inference
refresh compares every running AI app with what this Hub would hand out and restarts only
those that are out of date (`[InferenceRefresh]` in the log names each app and the reason). Stopped
containers are pruned and created again, so one-shot init services (ci-memory's
`setup-secrets`, `migrate-database`, and others) still run on each such boot. Containers
stuck in `restarting` are removed first and created again, which keeps the fresh
container the forced recreate used to give a crash loop. A start that you request from
the dashboard still force-recreates.

Before this, every version change force-recreated every running app. On beta-max the
boot on 0.2.71 recreated all ten ci-memory containers and OpenClaw. A `--dry-run` of the
new `up` with the Hub's own compose (2.40.0) on beta-max on 2026-09-17 recreated
nothing: ci-memory's long-running services and OpenClaw stayed `Running`, and only the
exited init services started. Compose does not see a changed
bind-mounted file, but this path rewrites only the compose file and `app.env`.

On a boot that keeps the version, the Hub starts only the apps whose row says `running`
but that have no container at all, and schedules the first app status sync after that.
Uninstalling the desktop app with its data kept leaves exactly this: every app container
is gone, and the cache still holds the old version. A stopped app stays stopped. An app
with any container left, running or not, is left to the status sync. The row is set to
`starting` first, so a start that fails never leaves a `running` row with no containers for
the sync to report as a crash. If the queue refuses the start because it isn't up yet, the
Hub tries once more as soon as it is, waiting up to 10 minutes. A start that fails otherwise,
or again, marks the app `stopped`, or `running` if Docker still has all of it up, so the next
boot doesn't try it again.

### Tunnel sidecar (`cloudflared`)

On boot the Hub leaves a `running` cloudflared alone. A missing, exited, or crash-looping
(`restarting`) one gets `compose up --no-deps cloudflared` instead of
`docker restart cloudflared`, so a container created from an older definition, such as a
token mount that has since moved, is replaced rather than restarted into the same crash.
After a token recovery or a new registration the Hub runs the same `up` with
`--force-recreate`, whatever the state, because cloudflared reads the token only at
startup.

The Hub does not reconcile a running tunnel against the compose file, because the Hub's
bundled compose (2.40.0) and a host's compose 5.x compute different config hashes for the
same cloudflared definition (beta-max and core-3: `e65e7ff…` versus `53b859b…`). A
`--dry-run` on 2026-09-17 showed the Hub would have recreated a healthy tunnel on 6 of the
9 fleet nodes that run one. `cihub up` also starts the `cloudflare` profile, so each roll
would have recreated the tunnel twice and dropped every public hostname twice. Definition
changes to a running tunnel are applied by the host tooling (`cihub up`, the desktop app).

The Hub uses the `docker compose` plugin, or the bundled `docker-compose` binary when the
plugin is missing. The Hub image registers the plugin under
`/usr/local/libexec/docker/cli-plugins`. If neither CLI works, the Hub logs both probe
errors and restarts the existing container. A log line that ends in
`unknown flag: --env-file` means the docker CLI had no compose plugin.

### Traefik ACME store

`docker-compose.prod.yml` mounts `state/traefik/acme_storage.json` as a file with
`create_host_path: false`, so Traefik can't start while that file is missing. `cihub up`
and the desktop app's Traefik preflight create it before they start the stack. The Hub
checks it on every boot too, before it rewrites `traefik.yml`, so a Hub started some
other way still has a store when Traefik next restarts.

The Hub creates a missing store as `{}` with mode 0600. Traefik drops its ACME resolver
when group or others have any access to the store. An existing store is never touched.

When the Hub had to create the store, it also starts a Traefik that is `exited` or
`created`. Docker doesn't retry a container whose bind source was missing, even with
`restart: unless-stopped`, so after a reboot that Traefik stays down until something
starts it. A Traefik in any other state is left alone. The log line
`Traefik's ACME store was missing; created an empty one` marks a boot that repaired it.
The Hub tries that start once. If it fails, run `docker start traefik`.

Only a Hub that runs in its container starts Traefik. A backend run from source on the host
creates the store but leaves any container named `traefik` alone, because that container
belongs to an installed Hub.

The Hub leaves a directory in the file's place alone and logs how to fix it. A Traefik
container that ran with the directory has a directory at its mount point. Docker won't bind
a file there ("Are you trying to mount a directory onto a file (or vice-versa)?"), so
swapping in a file would keep that Traefik from starting at all. Run `docker rm -f traefik`,
delete the directory, then run `cihub up` or relaunch the desktop app. When the Hub can't
create the store at all, it doesn't restart a running Traefik for a changed `traefik.yml`,
because that Traefik couldn't start again.

### Did the app come up

`compose up` returning says only that Docker started the containers. Install, a retry of a
failed install, start and restart then look at them about once a second
(`AppCameUpWatch`, `docker/managed-app-containers.ts`) and report failure if:

- a container seen crashing (`restarting`, or a restart count that climbs) hasn't run for 10 s in
  a row. It has 30 s from the first look. A run under way when that ends gets to finish, so
  40 s at most. Docker's retries back off, to one at about 13 s and the next at about 25 s, so a
  service whose database takes longer than that fails the check. The Hub keeps looking and moves
  it to `running` once it settles (see
  [What a failed command leaves an app as](#what-a-failed-command-leaves-an-app-as)). A Start or
  Restart a person or a key asked for has 120 s instead
  of 30 s, because a failure there removes the containers and nothing retries after that;
- a container exited with an error, or is `dead`;
- no container is running after 10 s.

A healthy app waits at most 5 s, less when its containers are already up. A boot that
recreates nothing takes two looks. A one-shot that exited 0 and a container still `Created`
are fine.

A one-shot service that exited with an error is fine too while something else runs. A one-shot is
a service with `restart: "no"` that isn't the main service and that no other service needs running.
Only `service_completed_successfully` waits for a service to finish, so a dependent with any other
`depends_on` condition, or a bare list, means it is expected to keep running. The app page shows
Needs attention for a failed one-shot and the Hub's log gets its last lines. With nothing else running
it is the failure. A one-shot that a service waits on to finish fails `compose up` itself as it
always has and the dependent stays `Created`.

A container whose health check says `starting` counts as up after 5 s of running:
many apps take minutes to answer and the app page shows that as Initializing. A service that
first crashes later than 5 s after it starts passes this check. The status sync reports it.

A failed install ends `install_failed` and a failed start or restart ends `stopped`, unless Docker
still has all of the app up (see
[What a failed command leaves an app as](#what-a-failed-command-leaves-an-app-as)). After an
install or one of the Hub's own starts and restarts (a boot, Start all, a saved config, the start
after an update) the containers stay up, since the others may be useful and Docker's retries can
still bring the app back. A Start or Restart a person or a key asked for runs
`down --remove-orphans` instead, as Stop does, so `stopped` is true. Named volumes and bind mounts
stay. The crashed container's `docker logs` go with it. The whole app goes down, also when only
one of its services failed, unless that service is a one-shot. The same happens when
`compose up` itself fails and leaves a container
restarting or unhealthy, as a dependency that never gets healthy does, or a one-shot that a
service waits on to finish exited with an error and left that service `Created`. Without that,
the services that started before the one-shot would keep running behind `stopped`. The toast names the service
and the exit code. The app page adds the log line that best says why, also after a reload, because the Hub
keeps the reason on the lifecycle job. The page of a stopped app gives any other reason its last command
failed the same way, such as a port in use or an image that couldn't be pulled. A failed Stop or backup
is left out. That read takes what reading the app's logs takes, so a member who may only see a custom app
doesn't get it. The toast's event goes to every signed-in session, so it carries no log text.

### What a failed command leaves an app as

A failure alone doesn't say what the app is. It can come before the command touched a container,
such as a refused start or an `up` whose image pull failed, from a `down` that didn't work, or from
a wait that ended while the command ran on. So the Hub asks Docker about that one app before it
records a status (`AppStatusSyncService.statusAfterFailure`) and reads the answer as the status sync
does:

- `running` when all of the app is up;
- `stopped` when no container of it is.

The status the failure points to stands when Docker can't settle it: no answer within 5 s, only some
containers up, or one that started under a minute ago. A failed install stays `install_failed`. The
row and the event the page gets carry the same status. Start, stop, force stop, restart, update,
reset, uninstall, backup and restore all settle this way.

An app left `stopped` or `install_failed` with a container still up or restarting is looked at again
once a minute (`watchForRecovery`), since Docker's restarts can bring it back, and moves to `running`
by the status sync's own rule. The looks end after ten, when nothing of the app is up any more or when
another command sets its status. A look Docker doesn't answer is one of the ten. After that, and after a
Hub restart, it's left to the status sync.

An update checks the new version with the same watch (`DockerService.verifyContainerHealthProbe`).
Its answer is final, because a yes throws away the snapshot the update can be undone with. So a
container without a health check has to run for 20 s, and one seen crashing has 120 s to settle
(`APP_CAME_UP_TIMING_AFTER_UPDATE`). While another container's health check says `starting`, those
120 s don't begin, since a worker can crash until the server it needs is up. A container with a health
check has to turn `healthy` and gets at least its own start period for that, up to 15 minutes. Here a
one-shot that exited with an error is a failure as well. A new version that still lacks a setting it
requires isn't checked: the setting can only be filled in once the update is done, and the start that
follows asks for it.

When the check fails, the Hub puts the previous version back, and the toast says whether that worked.
It says nothing about the data: an update without a backup doesn't copy named volumes (see
[App volumes](system/backend.md#app-volumes)), so the previous version can find in them what the new
one left. The new version's containers go with their `docker logs`, so the Hub's own log keeps the
last lines of one that kept restarting. A new version that first crashes later than 20 s after it
starts passes this check too. See "for a container without a health check" in
`docker.service.test.ts` and "says where a failed update left the app" in `sse-provider.test.tsx`.

### App status sync (every 5 minutes)

`syncAllAppStatuses` lists all containers labelled `ci-os-hub.managed=true`,
groups them by app URN, and reconciles each installed app's DB status against
reality:

- **`running`**: at least one container is running and every other one is running, exited
  cleanly (`Exited (0)`) as a one-shot init service does when it finishes or is a one-shot that
  exited with an error.
- **`stopped`**: no container is running, or a service other than a one-shot exited with an error
  (mixed state is logged).
  An app whose containers were all stopped with `docker stop`, such as by the desktop's
  **Stop Hub**, is `stopped`, and so is an installed app with no containers at all.
- **Taken down, then `stopped`**: an app with the Hub login on whose running containers carry a
  Traefik router without it, or turn Traefik on with no HTTP router at all (Traefik then makes one
  with no middlewares). Compose puts the login on every router of such an app, so these containers
  were made without it and never rebuilt: by an older Hub (their app folder is gone, say), or before
  the login was turned on and the restart that followed failed. A router the app's user config sets
  labels on, while that config is on, is the operator's own: it is logged once and left alone. The
  sync stops and removes the containers, a service before the services it depends on, rebuilds the
  routes and has the app's copies at Cloudflare cleared. The app's network stays. It holds the app
  as a stop meanwhile, so a command sent then is refused. It leaves alone an app another command
  holds or has claimed. A save that restarts a running app holds it from before it writes the new
  settings until the restart is queued, so the sync can't land between turning the login on and
  the restart that puts it on the containers. When Docker keeps a container, the app is skipped
  for that pass and the next pass reads Docker again. **Start** builds the app again with the
  login. With its folder gone, Start and Restart fail with `app_files_missing` instead. Stop and
  Uninstall remove the containers by their labels. An uninstall with **Delete all data** leaves a
  volume another container still uses and reports it as left behind. See "an app routed without the
  Hub login it has on" in `app-status-sync.service.test.ts`, "holding a running app until its
  restart is queued" in `app-lifecycle.service.test.ts` and "with the app's folder gone" in the
  Start, Restart, Stop and Uninstall command tests.

Guards prevent false alarms:

- **Transitional grace.** Apps in a transitional state (`installing`,
  `uninstalling`, `stopping`, `starting`, `updating`, `resetting`, `restarting`,
  `backing_up`, `restoring`) are skipped while the operation registry lists an
  operation for them. A restart, backup, or restore takes the containers down
  first, so Docker can't tell a slow one from a stopped app. The skip lasts as
  long as the app-events queue waits for a command, `max(eventsTimeout, image-pull-timeout)`
  (45 minutes by default), counted from when the operation was registered. By
  then the caller has given up on the command, and an entry that never clears,
  such as a force stop hung on Docker, can't hold the app forever. A row the
  registry doesn't list is skipped for `eventsTimeout` after its last update, or
  for that same queue timeout in the long-running `installing` / `updating` states
  so big image pulls aren't mistaken for failures. The registry lives in memory,
  so after a backend restart every row is in this case. Apart from an install and
  an uninstall that goes through, a command RabbitMQ hands to the new process
  writes no status when it finishes, so the sync is what settles the row, and a
  longer window would only keep it spinning. Apps stuck past their window are
  logged as stuck.
- **Mid-install protection.** An `installing` / `install_failed` app with no
  containers is **not** marked `missing` (the pull may simply be slow).
- **A failed install stays failed.** An `install_failed` app stays that way
  while it isn't fully running, whatever containers it left behind, so the page
  keeps the failure and Retry install. A retry runs the install, not a start, so
  it gets install's port handling. Once every container is up it moves to
  `running` by itself.
- **One look can land between two crashes.** A `stopped` or `install_failed` app
  moves to `running` only when no container started under a minute ago. A
  service that crashes every few seconds always has. An app passed over for
  this gets one more look a minute later instead of waiting for the next sync.

When a status actually changes, it is written to the DB and broadcast over SSE
(`status_change`). **Crash detection:** a `running → stopped` or
`running → missing` transition fires an `app.crashed` agent notification at
**high** urgency, so the agent layer can react.
An app turned `stopped` because every container exited 0 is the exception. It
was stopped on purpose, so it gets no notification and no crash report, the
same as a stop from the Hub.

> Related: `agent-health-check.service.ts` notifies the agent on high disk usage
> (high urgency), high memory (medium), and health-check failures (low).

---

## Container-level recovery (Docker Compose)

**Where:** `docker-compose.prod.yml`

Two compose mechanisms provide the always-on safety net underneath everything
above:

**Restart policy.** Every Hub infrastructure container — `ci-hub-db`,
`ci-os-hub-queue`, `ci-os-hub`, `traefik`, `cloudflared`, `hub-tailscale` — uses
`restart: unless-stopped`. Docker restarts any of them automatically if they
crash, and keeps them down only if a user explicitly stopped them.

**Health checks + ordered startup.** Dependent services wait on
`depends_on: condition: service_healthy`, so the Hub backend doesn't start
before its database and queue are actually ready:

| Service | Health check | Interval | Retries | Start period |
|---------|--------------|----------|---------|--------------|
| `ci-hub-db` (Postgres) | `pg_isready -d companiondb -U companion -p 6543` | 5s | 120 | — |
| `ci-os-hub-queue` (RabbitMQ) | `rabbitmq-diagnostics -q check_running` | 15s | 20 | 180s |
| `ci-os-hub` (Hub) | `curl -f http://localhost:5002/api/health` | 10s | 15 | 90s |
| `hub-tailscale` | `tailscale status --json … grep BackendState` | 5s | 12 | 10s |

---

## Connection-level retry

Several clients reconnect on their own with exponential backoff, so transient
network/service blips heal without surfacing to the user:

- **Queue (RabbitMQ).** `QueueFactory` reconnects with exponential backoff.
- **MCP bridge.** Lazy reconnect to app MCP servers with exponential backoff
  capped at 30s
  (`packages/backend/src/modules/mcp/agents/mcp-bridge.service.ts`).
- **Frontend SSE.** The generated SSE client retries with backoff from 3s up to
  30s (`packages/frontend/src/api-client/core/serverSentEvents.gen.ts`).
- **Port / subnet allocation.** Concurrent installs retry allocation on
  conflict (`port-manager.service.ts`, `subnet-manager.service.ts`).

---

## Respecting user intent

Auto-healing never fights the user:

- A user who clicks **Stop Hub** writes a `.user-stopped` marker; the desktop
  reconciliation will not auto-restart the stack on the next launch until they
  click **Start Hub** (which clears the marker). The startup screen says so
  when the app opens: "CI Hub is stopped", with when it was stopped and a
  **Start Hub** button, instead of a startup timer.
- **Stop Hub** in the tray, and **Clear Tunnel Token**, stop the running apps
  too, and list their containers in `.apps-stopped-with-hub` in the data dir.
  The next start, such as **Start Hub** from the tray or the startup screen,
  starts those containers again right after `compose up`, before the Hub's
  first app status sync. One that won't start stays stopped, and
  `desktop.log` says why. That happens when `ci-hub_network` was removed and
  created again while the apps were stopped, as a second Stop Hub does: Docker
  looks the network up by its old ID. The Hub then shows the app **Stopped**,
  and its **Start** recreates the containers.
- `restart: unless-stopped` won't resurrect a container the user stopped
  on purpose.
- After a failed start (`.start-failed` marker), the startup screen shows the
  error on the service that failed and says the Hub won't retry on its own
  until the user presses **Try again**.

---

## Where to look when healing misbehaves

- **Desktop log** (`hub.start`, `setup` channels) — every start decision,
  detected failure, repair action, and retry is logged here.
- **`.config-hash`**, **`.user-stopped`**, Traefik recreate marker — the
  reconciliation state files in the Hub data dir.
- **Backend logs** — app status sync results (`Synced N apps`), stuck-app
  warnings, and crash notifications.
- **`docker ps -a`** — the ground truth the backend reconciles against.

See [docs/ARCHITECTURE.md](ARCHITECTURE.md) for the broader system design.
