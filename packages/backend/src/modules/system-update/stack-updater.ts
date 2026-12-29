/**
 * The throwaway container that recreates the Hub on the Hub's behalf, and the script it runs.
 *
 * Why a container at all: `docker compose up --force-recreate <hub>` stops the Hub container
 * partway through, and a compose client spawned INSIDE that container dies with it. Every appliance
 * auto-update before #1454 stalled at exactly `Container ci-hub  Recreate` (fzzy 2026-09-11 and
 * 2026-09-15, beta-max 2026-09-11). The helper lives outside the Hub's PID namespace.
 *
 * Why the script is this careful: the first version of the helper ran one `up` for the Hub AND the
 * queue from a guessed layout. On core-4 it recreated `ci-os-hub-queue`, then failed to create the Hub
 * (`bind source path does not exist`), and compose never reached its start phase, so RabbitMQ stayed
 * `Created` and every app lifecycle command failed until someone noticed, daily from 09-12 to 09-15.
 * The script now touches one service, checks the compose model before it touches anything, and on any
 * failure starts every project container that was running when it began.
 *
 * Why it waits, and can go back: `compose up` succeeds as soon as the container starts, so a release that
 * never came up, or restarted over and over, was logged as `result=ok` and stayed. The script now ends only
 * when the new version has been healthy for a while, or when the version that worked before is back. A new
 * version migrates the database on its first start and an older one cannot tell, so the script copies the
 * database before the recreate and goes back to that copy when a migration ran.
 */
import type { ComposeUpdatePlan } from './hub-deployment';

/** POSIX single-quoting, so a value survives `sh -c` byte for byte. */
export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** Named after the Hub container it recreates, so a legacy `ci-os-hub` node gets `ci-os-hub-stack-updater`. */
export function stackUpdaterContainerName(hubContainer: string): string {
  return `${hubContainer}-stack-updater`;
}

/**
 * The previous env-file content travels to the helper under this name, as `-e NAME` with the value in
 * the CLI's environment rather than argv: the file holds JWT_SECRET and friends.
 */
export const ENV_RESTORE_VARIABLE = 'CI_HUB_UPDATE_ENV_RESTORE';

/**
 * The compose binary the Hub image installs and version-checks at build time (Dockerfile, runner stage).
 *
 * `docker compose` only works inside the image through `$DOCKER_CONFIG/cli-plugins/docker-compose`, a
 * symlink the Hub's CMD creates only when the host already has that directory. On 2026-09-17 it was
 * missing on core-2, core-7, beta-max, beta-ms-a2 and beta-red (5 of 14 Hubs inspected), and that
 * morning's update died on core-2 and beta-max with `unknown flag: --env-file`, which is the docker CLI
 * failing to find `compose`. The binary itself is always in the image.
 */
export const HUB_IMAGE_STANDALONE_COMPOSE = '/usr/local/bin/docker-compose';

/**
 * How long a new Hub gets. Docker gives up on the Hub's health check after about 5 minutes (90 s start
 * period, then 15 tries 10 to 15 s apart), and a slow computer with a large database to migrate on the
 * first start can need longer, so this is twice that. A Hub that keeps restarting ends the wait early.
 */
export const HEALTH_WAIT: HealthWait = { pollSeconds: 5, limitPolls: 120, settlePolls: 12 };

export interface HealthWait {
  pollSeconds: number;
  /** Polls until the Hub has to be healthy for the first time. */
  limitPolls: number;
  /** Healthy polls in a row that count as success, so a Hub that starts and then falls over does not. */
  settlePolls: number;
}

/** Restarts, or polls in a row that find no running container, after which waiting longer is pointless. */
const GIVE_UP_AFTER = 5;

/**
 * The databases an update can leave beside the Hub's own: the copy from just before it, and after a return
 * the one the new version had migrated. Named with a prefix, because Postgres cuts names at 63 bytes: a long
 * name with a suffix could end up as the Hub's own, which the script would then drop.
 */
export function updateDatabaseCopies(database: string): { before: string; after: string } {
  return { before: `before_update_${database}`, after: `after_update_${database}` };
}

export interface StackUpdaterScriptInput {
  plan: ComposeUpdatePlan;
  targetImage: string;
  targetVersion: string;
  /** What the Hub runs now, and goes back to when the target does not become healthy. */
  previous: { image: string; version: string };
  /** The Hub's own database, from its configuration. `host` is the database container's name. */
  database: { host: string; port: number; username: string; database: string };
  /** Where the updater leaves the version that did not work and why, for the Hub to read. */
  failedUpdatePath: string;
  /**
   * The literal environment compose runs with, beside the two pins `CI_HUB_IMAGE` and `CI_HUB_VERSION`,
   * which the script sets. Nothing else reaches it: the script starts compose under `env -i`. The Hub's
   * own process env used to be forwarded, and it carries the service's `environment:` values, which then
   * won interpolation over the env file. `API_PORT: 5002` there would have remapped any node whose env
   * file publishes a different API port.
   */
  composeEnv: Record<string, string>;
  logPath: string;
  /** Where the helper sees the env file the Hub pinned (the Hub's `/data/.env`, via `--volumes-from`). */
  envFilePath: string;
  /** Lets the HTTP response that started the update leave before compose stops the Hub. */
  startDelaySeconds: number;
  /** Standalone compose binary, used when present; `docker compose` otherwise. See {@link HUB_IMAGE_STANDALONE_COMPOSE}. */
  standaloneCompose?: string;
  health?: HealthWait;
}

/**
 * The half of the script that waits for the new Hub and undoes the update. It is plain `sh` and reads only
 * the variables {@link buildStackUpdaterScript} sets above it.
 */
const WAIT_AND_GO_BACK = String.raw`
hub_image() { docker inspect -f '{{.Config.Image}}' "$HUB" 2>/dev/null; }

# Which version compose deploys from here on, and the env file names. Only its two lines change: minutes have
# passed, and somebody may have changed others. It goes through a file of its own, so a full disk shows before
# the env file, which holds the Hub's keys, is touched.
pin() {
  IMAGE=$1 VERSION=$2
  (umask 077 && sed -e "s|^CI_HUB_IMAGE=.*|CI_HUB_IMAGE=$1|" -e "s|^CI_HUB_VERSION=.*|CI_HUB_VERSION=$2|" "$HUB_ENV" >"$TMP/hub-env.next") &&
    [ "$(wc -l <"$TMP/hub-env.next")" -eq "$(wc -l <"$HUB_ENV")" ] && cat "$TMP/hub-env.next" >"$HUB_ENV" ||
    note "could not change $HUB_ENV; check CI_HUB_IMAGE by hand"
}

# Docker does not bring a stopped "unless-stopped" container back after a power cut. Until a Hub runs again,
# this one has to come back.
stop_hub() {
  if [ "$(docker inspect -f '{{.HostConfig.RestartPolicy.Name}}' "$HUB" 2>/dev/null)" = unless-stopped ]; then
    docker update --restart always "$HUB" >/dev/null && HELD=1
  fi
  docker stop "$HUB" >/dev/null
}

start_stopped() {
  for name in $RUNNING_BEFORE; do
    if [ "$(docker inspect -f '{{.State.Running}}' "$name" 2>/dev/null)" != "true" ]; then
      if docker start "$name" >/dev/null; then note "started $name again"; else note "could not start $name; start it by hand"; fi
    fi
  done
  [ -z "$HELD" ] || docker update --restart unless-stopped "$HUB" >/dev/null
}

# For the Hub that runs next: which version did not work, why, and whether it ran at all ($1). Always written
# before that Hub starts, because a waiting page asks it at once.
record() {
  printf '{"version":"%s","reason":"%s","tried":%s}\n' "$TARGET_VERSION" "$WHY" "$1" >"$RECORD" || note "could not write $RECORD"
}

# Runs SQL from standard input, through psql in the database container: the Hub image has none.
sql() {
  docker exec -i -e 'PGOPTIONS=-c statement_timeout=300s -c client_min_messages=warning' "$DB_CONTAINER" \
    psql -X -w -q -A -t -v ON_ERROR_STOP=1 -v live="$DB" -v before="$DB_BEFORE" -v after="$DB_AFTER" \
    -U "$DB_USER" -p "$DB_PORT" -d "$1"
}

# The newest migration the database has had. Empty when it cannot be read from here, or this user may not copy it.
schema() {
  sql "$DB" 2>/dev/null <<'SQL'
SELECT max(created_at) FROM drizzle.__drizzle_migrations
WHERE (SELECT rolsuper OR rolcreatedb FROM pg_roles WHERE rolname = current_user);
SQL
}

COPY_FIRST='Before an update the Hub makes a copy of its own data.'

# Whether the disk takes the copy and as much again, because a migration can write a whole table anew. Asked
# before the Hub is stopped: a copy that fills the disk stops the apps too. Without an answer the copy decides.
has_room() {
  need=$(echo "SELECT pg_database_size(:'live') / 512;" | sql postgres)
  free=$(docker exec "$DB_CONTAINER" df -Pk "$(echo 'SHOW data_directory;' | sql postgres)" | awk 'NR == 2 { print $4 }')
  [ -n "$free" ] && [ "$free" -lt "$need" ] 2>/dev/null || return 0
  WHY="$COPY_FIRST The disk is too full for that: at least $((need / 1024 + 1)) MB must be free."
  return 1
}

# Postgres copies a database only while nobody uses it, and lets nobody in meanwhile. A session some tool left
# idle is closed right before, so the tool cannot be back in time. One that is working gets three times 5
# seconds to finish and is never cut off: it can be a backup. Then there is no copy, and no update. A copy that
# an earlier update left goes, even with a tool still in it, or that tool would hold up every update.
copy_database() {
  for try in 1 2 3; do
    sql postgres >/dev/null <<'SQL' && return 0
DROP DATABASE IF EXISTS :"before" WITH (FORCE);
SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = :'live' AND state = 'idle';
CREATE DATABASE :"before" TEMPLATE :"live";
SQL
    WHY="$COPY_FIRST That did not work."
    [ -n "$(echo "SELECT pid FROM pg_stat_activity WHERE datname = :'live' LIMIT 1;" | sql postgres)" ] || return 1
    WHY="$COPY_FIRST Another program was using the Hub's database, so that did not work."
  done
  return 1
}

# The changed database is kept, not dropped: somebody may have used the new version while it was up. As for the
# copy, every session is closed right before. What an earlier failed update left goes, even with a tool still in it.
put_copy_back() {
  sql postgres >/dev/null <<'SQL'
DROP DATABASE IF EXISTS :"after" WITH (FORCE);
SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = :'live';
BEGIN;
ALTER DATABASE :"live" RENAME TO :"after";
ALTER DATABASE :"before" RENAME TO :"live";
COMMIT;
SQL
}

drop_copy() {
  [ -z "$SCHEMA" ] || sql postgres <<SQL || note "could not remove the database copy from $1 the update"
SELECT 'stack-updater: removing the database copy ' || datname FROM pg_database WHERE datname = :'$1';
DROP DATABASE IF EXISTS :"$1";
SQL
}

# Whether the previous version can have the database. An older version starts on a newer database without a
# word, and then fails on what a migration removed or works on with what one rewrote. So it gets back what it
# knows: the live database when no migration ran, which keeps what happened since, and the copy when one did.
previous_database() {
  if [ -z "$SCHEMA" ]; then
    # Nothing is known about it, but a version that never started cannot have changed it.
    [ -z "$STARTED" ]
    return
  fi
  # For a minute, because the database can be away: a Hub that does not answer makes the desktop app start the
  # whole stack again.
  for try in 1 2 3 4 5 6 7 8 9 10 11 12; do
    # Waits for each session to end, so a migration that was running is either finished or gone.
    echo "SELECT pg_terminate_backend(pid, 10000) FROM pg_stat_activity WHERE datname = :'live';" | sql postgres >/dev/null
    now=$(schema)
    [ "$now" != "$SCHEMA" ] || return 0
    if [ -n "$now" ] && put_copy_back; then
      note "the new version had migrated the Hub database, so the copy from before the update is back. The migrated one is kept as $DB_AFTER"
      WHY="$WHY The Hub's own data was put back as it was just before the update. Changes made in the Hub after that need to be made again."
      return 0
    fi
    sleep "$POLL"
  done
  return 1
}

# What the Hub had before is what it has to reach: "healthy" in Docker. Where Docker did not say that, because
# the install has no health check or one that never passes, the Hub itself is asked the same question.
healthy() {
  [ "$1" != healthy ] || return 0
  [ "$1" = none ] || [ "$HEALTH_BEFORE" != healthy ] || return 1
  docker exec "$HUB" curl -fsS -m 5 -o /dev/null http://localhost:5002/api/health/live >/dev/null 2>&1
}

# $1: the image the Hub has to run. $2: what WHY calls it.
# 0: it is healthy, and it stayed so. 1: it is not. 2: somebody else changed the Hub meanwhile.
wait_healthy() {
  polls=0 good=0 down=0
  while [ "$polls" -lt "$LIMIT" ] || [ "$good" -gt 0 ]; do
    polls=$((polls + 1))
    set -- "$1" "$2" $(docker inspect -f '{{.Config.Image}} {{.State.StartedAt}} {{.State.Running}} {{.RestartCount}} {{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}' "$HUB" 2>/dev/null)
    case $4 in '' | 0001-*) ;; *) STARTED=1 ;; esac
    if [ -n "$3" ] && [ "$3" != "$1" ]; then
      WHY="the Hub was moved to $3"
      return 2
    elif [ "$5" != true ]; then
      # Docker keeps a crashing Hub "running", so this one was stopped, or could not start at all.
      good=0 down=$((down + 1))
      if [ "$down" -ge "$GIVE_UP_AFTER" ]; then
        if [ -z "$(docker ps -q --filter "label=com.docker.compose.project=$PROJECT")" ]; then
          WHY='the whole stack was stopped'
          return 2
        fi
        WHY="$2 did not stay running."
        return 1
      fi
    elif [ "$6" -ge "$GIVE_UP_AFTER" ]; then
      WHY="$2 kept restarting."
      return 1
    elif healthy "$7"; then
      down=0 good=$((good + 1))
      [ "$good" -lt "$SETTLE" ] || return 0
    else
      down=0 good=0
    fi
    sleep "$POLL"
  done
  WHY="$2 was not ready after $((LIMIT * POLL / 60)) minutes."
  return 1
}

interrupted() {
  note "$WHY meanwhile, so this updater leaves it as it is"
  note "result=interrupted"
  exit 1
}

# A Hub must run in the end, whichever version it is.
stay() {
  note "the Hub stays on $TARGET, because $1"
  pin "$TARGET" "$TARGET_VERSION"
  compose up -d --no-deps --no-build --pull missing "$SERVICE" || note 'docker compose up did not complete'
  start_stopped
  note "result=failed"
  exit 1
}

go_back() {
  note "FAILED: $WHY The last lines of its log:"
  docker logs --tail 50 "$HUB" 2>&1 | sed 's/^/  | /'
  record true
  # The database before the env file: until that names the older version, nothing starts one on a newer database.
  [ -z "$SCHEMA" ] || stop_hub
  previous_database || stay 'the previous version cannot use the Hub database as it is now'
  record true
  note "putting $PREVIOUS back"
  pin "$PREVIOUS" "$PREVIOUS_VERSION"
  # The image is still on this computer, so a compose file that always pulls must not make this need the network.
  compose up -d --no-deps --force-recreate --no-build --pull missing "$SERVICE" || note 'docker compose up did not complete'
  [ "$(hub_image)" = "$PREVIOUS" ] || stay 'the previous version could not be started'
  start_stopped
  wait_healthy "$PREVIOUS" 'The previous version'
  case $? in
    0) drop_copy before; note "result=rolled_back" ;;
    1) note "$WHY"; note "result=failed" ;;
    *) interrupted ;;
  esac
  exit 1
}
`;

/** The `sh` program the helper runs. Pure, so tests can run it against a stub `docker`. */
export function buildStackUpdaterScript(input: StackUpdaterScriptInput): string {
  const { plan, previous, database } = input;
  const health = input.health ?? HEALTH_WAIT;
  const copies = updateDatabaseCopies(database.database);
  const q = shellQuote;
  const envAssignments = Object.entries(input.composeEnv)
    .map(([key, value]) => q(`${key}=${value}`))
    .join(' ');
  const standaloneCompose = input.standaloneCompose ?? HUB_IMAGE_STANDALONE_COMPOSE;
  const composeArgs = [
    '--project-name',
    plan.project,
    '--project-directory',
    plan.workingDir,
    ...plan.configFiles.flatMap((file) => ['-f', file]),
    ...plan.envFiles.flatMap((file) => ['--env-file', file]),
  ]
    .map(q)
    .join(' ');
  const describe = `service ${plan.service} of project ${plan.project} (compose files ${plan.configFiles.join(', ')}; env file ${plan.envFiles.join(', ')})`;

  return [
    `exec >> ${q(input.logPath)} 2>&1`,
    // First of all: how an older update ended says nothing about this one, and a waiting page would believe it.
    `RECORD=${q(input.failedUpdatePath)}`,
    'rm -f "$RECORD"',
    `sleep ${Math.max(0, Math.floor(input.startDelaySeconds))}`,
    `TARGET=${q(input.targetImage)} TARGET_VERSION=${q(input.targetVersion)}`,
    `PREVIOUS=${q(previous.image)} PREVIOUS_VERSION=${q(previous.version)}`,
    'IMAGE=$TARGET VERSION=$TARGET_VERSION',
    `HUB=${q(plan.container)} SERVICE=${q(plan.service)} PROJECT=${q(plan.project)}`,
    `HUB_ENV=${q(input.envFilePath)}`,
    `DB_CONTAINER=${q(database.host)} DB_PORT=${database.port} DB_USER=${q(database.username)}`,
    `DB=${q(database.database)} DB_BEFORE=${q(copies.before)} DB_AFTER=${q(copies.after)}`,
    `POLL=${health.pollSeconds} LIMIT=${health.limitPolls} SETTLE=${health.settlePolls} GIVE_UP_AFTER=${GIVE_UP_AFTER}`,
    `TMP="\${TMPDIR:-/tmp}"`,
    "WHY='The new version could not be installed.' SCHEMA= STARTED= HELD=",
    'note() { echo "stack-updater: $*"; }',
    // `set --` rather than a CLI variable, so neither form is ever word-split.
    'compose() {',
    `  if [ -x ${q(standaloneCompose)} ]; then set -- ${q(standaloneCompose)} ${composeArgs} "$@"; else set -- docker compose ${composeArgs} "$@"; fi`,
    `  env -i PATH="$PATH" HOME=/tmp ${envAssignments} CI_HUB_IMAGE="$IMAGE" CI_HUB_VERSION="$VERSION" "$@"`,
    '}',
    // Snapshot before anything changes: these are the containers a failure must leave running.
    `RUNNING_BEFORE=$(docker ps --filter ${q(`label=com.docker.compose.project=${plan.project}`)} --format '{{.Names}}')`,
    WAIT_AND_GO_BACK,
    'fail() {',
    '  note "FAILED: $1"',
    '  record false',
    '  start_stopped',
    // The env file should name the image the Hub container actually has. If the recreate never
    // produced a container on the target image, the old pin goes back.
    '  if [ "$(hub_image)" != "$TARGET" ]; then',
    `    if [ -n "\${${ENV_RESTORE_VARIABLE}:-}" ] && printf '%s' "$${ENV_RESTORE_VARIABLE}" | base64 -d > "$TMP/hub-env.restore" && cat "$TMP/hub-env.restore" > "$HUB_ENV"; then`,
    `      note ${q(`restored the previous CI_HUB_IMAGE pin in ${input.envFilePath}`)}`,
    '    else',
    `      note ${q(`could not restore ${input.envFilePath}; check CI_HUB_IMAGE by hand`)}`,
    '    fi',
    '  fi',
    '  drop_copy before',
    '  note "result=failed"',
    '  exit 1',
    '}',
    `if [ -x ${q(standaloneCompose)} ]; then note ${q(`compose CLI: ${standaloneCompose}`)}; else note 'compose CLI: docker compose'; fi`,
    `note ${q(`recreating ${describe} on`)} "$TARGET"`,
    // `env_file` is `required: false`, so compose skips a file it cannot see without a word. That
    // silence is how core-6's Hub came back without JWT_SECRET, DEVICE_ID and DOMAIN.
    `[ -r ${q(plan.envFileHost)} ] || fail ${q(`${plan.envFileHost} is not readable inside the updater, so the recreated Hub would start without its env file`)}`,
    // `config --images` resolves the whole model, interpolation included, without touching a
    // container. A compose file that hard-codes its own image, or builds instead of pulling, fails
    // here instead of halfway through a recreate. It also prints the service's dependencies
    // (measured with compose 5.5.1), hence a whole-line match rather than equality.
    `IMAGES=$(compose config --images ${q(plan.service)}) || fail ${q('docker compose could not load the compose files that created this Hub')}`,
    `printf '%s\\n' "$IMAGES" | grep -qxF "$TARGET" || fail "compose resolves ${plan.service.replace(/["$`\\]/g, '')} and its dependencies to $(echo $IMAGES), not $TARGET, so a recreate would not deploy the update"`,
    `HEALTH_BEFORE=$(docker inspect -f '{{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}' "$HUB" 2>/dev/null)`,
    // Without a database it can read, the update runs as it always has, and cannot be undone.
    'SCHEMA=$(schema)',
    'if [ -n "$SCHEMA" ]; then',
    `  has_room || fail ${q('the disk has no room for a copy of the Hub database, and without a copy the update could not be undone')}`,
    // Stopped first, so the copy holds everything that happened until now.
    `  stop_hub || fail ${q('the Hub could not be stopped to copy its database')}`,
    `  copy_database || fail ${q('the Hub database could not be copied, and without a copy the update could not be undone')}`,
    'else',
    `  note ${q(`the Hub database cannot be copied in the container ${database.host}, so the update cannot be undone once the new version has started`)}`,
    'fi',
    // One service, no dependencies, no orphan removal: nothing the update does not need is touched. The Hub
    // pulled the signed image by digest and tagged it, so a compose file that always pulls must not fetch the tag.
    `if ! compose up -d --no-deps --force-recreate --no-build --pull missing ${q(plan.service)}; then`,
    `  [ "$(hub_image)" != "$PREVIOUS" ] || fail ${q('docker compose up did not complete')}`,
    // The old container is gone, so what counts now is whether a Hub comes up.
    "  note 'docker compose up did not complete'",
    '  start_stopped',
    'fi',
    'note "waiting for the Hub to be healthy on $TARGET, for up to $((LIMIT * POLL / 60)) minutes"',
    'wait_healthy "$TARGET" \'The new version\'',
    'case $? in 0) ;; 1) go_back ;; *) interrupted ;; esac',
    'drop_copy before',
    'drop_copy after',
    'note "result=ok"',
    '',
  ].join('\n');
}

/**
 * `docker run` argv for the helper.
 *
 * `--volumes-from` gives it the Hub's own view: the Docker socket, `/data/.docker` (the compose
 * plugin), `/data/logs` and `/data/.env`. The mirror mounts give it the host view compose needs. The
 * compose CLIENT reads `env_file` and the `-f` files, while the DAEMON resolves bind sources on the
 * host, and one `ENV_FILE` value feeds both. Only a path that means the same thing on both sides can
 * satisfy them, so each host path is bound at itself. core-6 lost its env keys because `.env` did not
 * exist where the client looked. `--mount` rather than `-v` so a missing host path fails the run
 * instead of Docker creating an empty root-owned directory there.
 *
 * `--network none`: the helper only ever talks to the daemon over the socket. `--rm`: the outcome is
 * in `hub-stack-update.log`, not in a stopped container.
 */
export function buildStackUpdaterRunArgs(input: {
  helperName: string;
  hubContainer: string;
  image: string;
  mirrorPaths: string[];
  envKeys: string[];
  script: string;
}): string[] {
  return [
    'run',
    '-d',
    '--rm',
    '--name',
    input.helperName,
    '--network',
    'none',
    '--volumes-from',
    input.hubContainer,
    ...input.mirrorPaths.flatMap((hostPath) => ['--mount', `type=bind,source=${hostPath},target=${hostPath},readonly`]),
    ...input.envKeys.flatMap((key) => ['-e', key]),
    '--entrypoint',
    'sh',
    input.image,
    '-c',
    input.script,
  ];
}
