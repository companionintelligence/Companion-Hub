import { spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resolveComposeUpdatePlan, type ComposeUpdatePlan } from '../hub-deployment';
import { buildStackUpdaterRunArgs, buildStackUpdaterScript, ENV_RESTORE_VARIABLE, shellQuote, stackUpdaterContainerName } from '../stack-updater';
import { core4SourceCheckout, core6Appliance } from './fleet-hub-inspect.fixtures';

// The suite-wide setup swaps `fs` for memfs; the script under test is a real `sh` reading real files.
const fs = await vi.importActual<typeof import('node:fs')>('node:fs');

const TARGET = 'ghcr.io/companionintelligence/ci-hub:0.2.72';
const PREVIOUS = 'ghcr.io/companionintelligence/ci-hub:0.2.71';
const PREVIOUS_ENV = 'JWT_SECRET=keep-me\nCI_HUB_IMAGE=ghcr.io/companionintelligence/ci-hub:0.2.71\nCI_HUB_VERSION=0.2.71\n';
const PINNED_ENV = 'JWT_SECRET=keep-me\nCI_HUB_IMAGE=ghcr.io/companionintelligence/ci-hub:0.2.72\nCI_HUB_VERSION=0.2.72\n';

function plan(container = core6Appliance('ghcr.io/companionintelligence/ci-hub:0.2.71')): ComposeUpdatePlan {
  const result = resolveComposeUpdatePlan(container, { envFile: '/data/.env', composeFile: '/data/docker-compose.yml' });
  if (!result.ok) throw new Error(result.reason);
  return result.plan;
}

/**
 * A `docker` that answers the handful of calls the script makes from files in its own directory, and
 * records every call. Compose runs under `env -i`, so the stub cannot take instructions from the
 * environment; it snapshots the environment compose saw instead.
 *
 * `target` and `previous` hold what the script sees at each poll while the Hub runs that version (see
 * {@link POLL}); the last line repeats. `live`, `before` and `after` stand for the three databases, each a
 * file with its newest migration in it. `before-in-use` and `after-in-use`: a tool is connected to that one, so
 * only a drop WITH (FORCE) removes it. `free` is the free disk space in KB. `busy` holds a line for each try at
 * a copy that finds another program at work in the database, and `away` one for each call that finds no database
 * once the new version has been started.
 */
const STUB_DOCKER = `#!/bin/sh
dir=$(dirname "$0")
echo "$*" >> "$dir/calls.log"
version() { if [ "$(cat "$dir/hub-image")" = "${TARGET}" ]; then echo target; else echo previous; fi; }
stopped() { grep -qx "$1" "$dir/stopped" 2>/dev/null; }
running_again() { grep -vx "$1" "$dir/stopped" > "$dir/still-stopped" 2>/dev/null; mv "$dir/still-stopped" "$dir/stopped"; }
drop() {
  case "$sql" in *"DROP DATABASE IF EXISTS :\\"$1\\" WITH (FORCE);"*) rm -f "$dir/$1-in-use" ;; esac
  if [ -f "$dir/$1-in-use" ]; then echo 'ERROR:  database is being accessed by other users' >&2; exit 3; fi
  rm -f "$dir/$1"
}
case "$1" in
  ps) if [ "$2" != -q ]; then cat "$dir/running"; elif [ ! -f "$dir/stack-stopped" ]; then echo 0123456789ab; fi ;;
  inspect)
    case "$3" in
      *State.StartedAt*)
        echo poll >> "$dir/polls-$(version)"
        line=$(sed -n "$(wc -l < "$dir/polls-$(version)")p" "$dir/$(version)")
        if stopped "$4"; then line='2026-12-24T03:00:00Z false 0 unhealthy'; fi
        echo "$(cat "$dir/hub-image") \${line:-$(tail -n 1 "$dir/$(version)")}" ;;
      *RestartPolicy*) echo unless-stopped ;;
      '{{if .State.Health}}'*) cat "$dir/health-before" ;;
      *State.Running*) if stopped "$4"; then echo false; else echo true; fi ;;
      *Config.Image*) cat "$dir/hub-image" ;;
    esac ;;
  stop) echo "$2" >> "$dir/stopped" ;;
  start) echo "$2" >> "$dir/started"; running_again "$2" ;;
  logs) echo 'Error: the last thing the Hub said' ;;
  exec)
    case "$*" in
      *' psql '*)
        sql=$(cat)
        echo "$sql" >> "$dir/sql.log"
        if [ -f "$dir/no-database" ]; then echo 'Error response from daemon: No such container' >&2; exit 1; fi
        if [ -s "$dir/away" ] && [ "$(version)" = target ]; then sed -i 1d "$dir/away"; echo 'Error response from daemon: container is not running' >&2; exit 1; fi
        case "$sql" in
          *'max(created_at)'*) cat "$dir/live" ;;
          *pg_database_size*) echo 20480 ;;
          'SHOW data_directory;') echo /var/lib/postgresql/data ;;
          *'CREATE DATABASE'*)
            drop before
            if [ -f "$dir/copy-fails" ]; then echo 'ERROR:  No space left on device' >&2; exit 3; fi
            if [ -s "$dir/busy" ]; then echo 'ERROR:  source database "companiondb" is being accessed by other users' >&2; exit 3; fi
            cp "$dir/live" "$dir/before" ;;
          'SELECT pid FROM pg_stat_activity'*)
            if [ -s "$dir/busy" ]; then echo 4711; sed 1d "$dir/busy" > "$dir/less-busy"; mv "$dir/less-busy" "$dir/busy"; fi ;;
          *RENAME*)
            if [ -f "$dir/swap-fails" ]; then echo 'ERROR:  database is being accessed by other users' >&2; exit 3; fi
            drop after
            mv "$dir/live" "$dir/after"; mv "$dir/before" "$dir/live" ;;
          *'DROP DATABASE IF EXISTS :"before"'*) drop before ;;
          *'DROP DATABASE IF EXISTS :"after"'*) drop after ;;
        esac ;;
      *' df -Pk /var/lib/postgresql/data')
        echo 'Filesystem     1024-blocks      Used Available Capacity Mounted on'
        echo "/dev/nvme0n1p2   959786032 812000000 $(cat "$dir/free")      95% /var/lib/postgresql/data" ;;
      *' curl '*) [ -f "$dir/answers" ]; exit ;;
    esac ;;
  compose)
    # No cli-plugins symlink: the docker CLI does not know "compose" and chokes on its first flag.
    if [ -f "$dir/no-plugin" ] && [ -z "$VIA_STANDALONE" ]; then echo "unknown flag: $2" >&2; exit 125; fi
    env | sort > "$dir/compose-env"
    for arg in "$@"; do
      case "$arg" in
        config) cat "$dir/images"; exit 0 ;;
        up)
          if [ -f "$dir/up-fails" ]; then cat "$dir/up-fails" >> "$dir/stopped"; exit 1; fi
          if [ "$CI_HUB_IMAGE" != "${TARGET}" ] && [ -f "$dir/previous-gone" ]; then exit 1; fi
          echo "$CI_HUB_IMAGE" > "$dir/hub-image"
          for service in "$@"; do :; done
          running_again "$service"
          if [ "$(version)" = target ] && [ -f "$dir/migrates" ]; then cp "$dir/migrates" "$dir/live"; fi
          if [ "$(version)" = target ] && [ -f "$dir/cannot-start" ]; then exit 1; fi
          exit 0 ;;
      esac
    done ;;
esac
exit 0
`;

/** One poll of the Hub's container, as the script asks for it: started at, running, restarts, health. */
const POLL = {
  healthy: '2026-12-24T03:00:00Z true 0 healthy',
  starting: '2026-12-24T03:00:00Z true 0 starting',
  unhealthy: '2026-12-24T03:00:00Z true 0 unhealthy',
  restarted: '2026-12-24T03:00:00Z true 1 starting',
  crashLoop: '2026-12-24T03:00:00Z true 5 starting',
  noHealthCheck: '2026-12-24T03:00:00Z true 0 none',
  exited: '2026-12-24T03:00:00Z false 0 unhealthy',
  neverStarted: '0001-01-01T00:00:00Z false 0 none',
};

/** The image's standalone compose binary: same CLI, reached without the docker plugin lookup. */
const STUB_STANDALONE_COMPOSE = `#!/bin/sh
dir=$(dirname "$0")
echo "$*" >> "$dir/standalone.log"
VIA_STANDALONE=1 exec "$dir/docker" compose "$@"
`;

describe('stack updater script, run against a stub docker', () => {
  let dir: string;
  let bin: string;
  let envFile: string;
  let logFile: string;
  let failedUpdate: string;
  let standaloneCompose: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stack-updater-'));
    bin = path.join(dir, 'bin');
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, 'docker'), STUB_DOCKER, { mode: 0o755 });
    standaloneCompose = path.join(bin, 'docker-compose');
    fs.writeFileSync(standaloneCompose, STUB_STANDALONE_COMPOSE, { mode: 0o755 });
    fs.writeFileSync(path.join(bin, 'running'), 'ci-hub\nci-hub-queue\nci-hub-db\ntraefik\n');
    fs.writeFileSync(path.join(bin, 'hub-image'), `${PREVIOUS}\n`);
    fs.writeFileSync(path.join(bin, 'health-before'), 'healthy\n');
    fs.writeFileSync(path.join(bin, 'live'), '71\n');
    fs.writeFileSync(path.join(bin, 'free'), '99000000\n');
    hubDoes('target', 'healthy');
    hubDoes('previous', 'healthy');
    // Real `config --images <service>` output lists the dependencies' images as well (compose 5.5.1).
    fs.writeFileSync(path.join(bin, 'images'), `${TARGET}\npostgres:14\nrabbitmq:4-alpine\n`);
    envFile = path.join(dir, 'hub.env');
    logFile = path.join(dir, 'hub-stack-update.log');
    failedUpdate = path.join(dir, 'hub-update-failed.json');
    fs.writeFileSync(envFile, PINNED_ENV);
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  /** What the script sees, poll by poll, while the Hub runs this version. */
  function hubDoes(version: 'target' | 'previous', ...polls: (keyof typeof POLL)[]) {
    fs.writeFileSync(path.join(bin, version), polls.map((poll) => `${POLL[poll]}\n`).join(''));
  }

  /** Switch one of the stub's faults on. */
  function given(fault: string, content = '') {
    fs.writeFileSync(path.join(bin, fault), content);
  }

  /** The fleet plan, with its env file standing in at a path this machine has (the helper mirrors it). */
  function run(fleetPlan: ComposeUpdatePlan = plan(), envFileHost: string = envFile) {
    const updatePlan = { ...fleetPlan, envFileHost };
    const script = buildStackUpdaterScript({
      plan: updatePlan,
      targetImage: TARGET,
      targetVersion: '0.2.72',
      previous: { image: PREVIOUS, version: '0.2.71' },
      database: { host: `${updatePlan.container}-db`, port: 6543, username: 'companion', database: 'companiondb' },
      composeEnv: { DOCKER_CONFIG: '/data/.docker', ENV_FILE: updatePlan.envFileHost },
      logPath: logFile,
      envFilePath: envFile,
      failedUpdatePath: failedUpdate,
      startDelaySeconds: 0,
      standaloneCompose,
      health: { pollSeconds: 0, limitPolls: 8, settlePolls: 3 },
    });
    const result = spawnSync('sh', ['-c', script], {
      env: {
        PATH: `${bin}:${process.env.PATH}`,
        TMPDIR: dir,
        // What the helper inherits besides the restore payload must never reach compose.
        JWT_SECRET: 'from-the-hub-process',
        API_PORT: '5002',
        [ENV_RESTORE_VARIABLE]: Buffer.from(PREVIOUS_ENV).toString('base64'),
      },
      encoding: 'utf8',
    });
    const read = (name: string) => (fs.existsSync(path.join(bin, name)) ? fs.readFileSync(path.join(bin, name), 'utf8') : '');
    return {
      status: result.status,
      calls: read('calls.log').trim().split('\n'),
      log: fs.readFileSync(logFile, 'utf8'),
      read,
      /** The image the Hub runs when the script has ended, and nothing when its container was left stopped. */
      hub: read('stopped').includes(`${updatePlan.container}\n`) ? null : read('hub-image').trim(),
      failed: fs.existsSync(failedUpdate) ? JSON.parse(fs.readFileSync(failedUpdate, 'utf8')) : null,
    };
  }

  it('recreates only the Hub service, with no dependencies and no orphan removal', () => {
    const { status, calls, log, read } = run();

    expect(status).toBe(0);
    const composeCalls = calls.filter((call) => call.startsWith('compose '));
    expect(composeCalls).toHaveLength(2);
    expect(composeCalls[0]).toMatch(/ config --images ci-hub$/);
    expect(composeCalls[1]).toMatch(/ up -d --no-deps --force-recreate --no-build --pull missing ci-hub$/);
    for (const call of composeCalls) {
      expect(call).toContain(
        'compose --project-name ci-hub --project-directory /home/ci/.local/share/companion-hub -f /home/ci/.local/share/companion-hub/docker-compose.prod.yml --env-file /home/ci/.local/share/companion-hub/.env',
      );
      expect(call).not.toContain('ci-hub-queue');
      expect(call).not.toContain('--remove-orphans');
    }
    expect(log).toContain('stack-updater: result=ok');
    expect(calls.some((call) => call.startsWith('start '))).toBe(false);
    expect(fs.readFileSync(envFile, 'utf8')).toBe(PINNED_ENV);

    // (e) compose sees an absolute ENV_FILE and nothing from the Hub process environment.
    const composeEnv = read('compose-env');
    expect(composeEnv).toContain(`ENV_FILE=${envFile}\n`);
    expect(composeEnv).toContain(`CI_HUB_IMAGE=${TARGET}\n`);
    expect(composeEnv).not.toContain('JWT_SECRET');
    expect(composeEnv).not.toContain('API_PORT');
    expect(composeEnv).not.toContain(ENV_RESTORE_VARIABLE);
  });

  // The core-4 replay: compose recreated the queue, failed on the Hub, and never reached its start
  // phase. RabbitMQ stayed `Created` and every app lifecycle command failed for hours.
  it('starts every container that was running before when the recreate fails, and puts the old pin back', () => {
    fs.writeFileSync(path.join(bin, 'up-fails'), 'ci-hub-queue\n');

    const { status, calls, log, read, hub, failed } = run();

    expect(status).toBe(1);
    expect(read('started').trim().split('\n')).toEqual(['ci-hub', 'ci-hub-queue']);
    expect(log).toContain('stack-updater: FAILED: docker compose up did not complete');
    expect(log).toContain('stack-updater: started ci-hub-queue again');
    expect(log).toContain('stack-updater: result=failed');
    expect(fs.readFileSync(envFile, 'utf8')).toBe(PREVIOUS_ENV);
    expect(calls.filter((call) => call.startsWith('start '))).toEqual(['start ci-hub', 'start ci-hub-queue']);
    expect(hub).toBe(PREVIOUS);
    // Docker brought the stopped Hub back after a power cut only while it was `always`.
    expect(calls.filter((call) => call.startsWith('update '))).toEqual(['update --restart always ci-hub', 'update --restart unless-stopped ci-hub']);
    expect(failed).toEqual({ version: '0.2.72', reason: 'The new version could not be installed.', tried: false });
    expect(read('before')).toBe('');
  });

  it('keeps the new pin when the recreate failed after the Hub already runs the target image, and that one is healthy', () => {
    fs.writeFileSync(path.join(bin, 'up-fails'), '');
    fs.writeFileSync(path.join(bin, 'hub-image'), `${TARGET}\n`);

    const { status, log } = run();

    expect(status).toBe(0);
    expect(log).toContain('stack-updater: docker compose up did not complete');
    expect(log).toContain('stack-updater: result=ok');
    expect(fs.readFileSync(envFile, 'utf8')).toBe(PINNED_ENV);
  });

  // A build-only compose file (docker-compose.prod.yml without an image overlay) resolves the service
  // to `<project>-<service>`, and a recreate would build or fail rather than deploy the pulled image.
  it('touches nothing when compose would not deploy the target image', () => {
    fs.writeFileSync(path.join(bin, 'images'), 'ci-hub-ci-hub\npostgres:14\nrabbitmq:4-alpine\n');

    const { status, calls, log } = run();

    expect(status).toBe(1);
    expect(calls.some((call) => / up /.test(call))).toBe(false);
    expect(log).toContain(
      'compose resolves ci-hub and its dependencies to ci-hub-ci-hub postgres:14 rabbitmq:4-alpine, not ghcr.io/companionintelligence/ci-hub:0.2.72',
    );
    expect(fs.readFileSync(envFile, 'utf8')).toBe(PREVIOUS_ENV);
  });

  // core-6: `env_file: .env` did not exist where the compose client looked, `required: false`
  // skipped it, and the Hub came back without JWT_SECRET, DEVICE_ID, DOMAIN and CI_CLOUD_URL.
  it('refuses to recreate a Hub whose env file the updater cannot read', () => {
    const { status, calls, log } = run(plan(), '/home/ci/.local/share/companion-hub/.env-that-is-not-mirrored');

    expect(status).toBe(1);
    expect(calls.some((call) => call.startsWith('compose '))).toBe(false);
    expect(log).toContain('is not readable inside the updater, so the recreated Hub would start without its env file');
  });

  // core-2, core-7, beta-max, beta-ms-a2 and beta-red have no cli-plugins directory, so `docker compose`
  // is not a command inside the image; the 2026-09-17 update on core-2 and beta-max logged
  // `unknown flag: --env-file` and never recreated anything.
  it('recreates the Hub on a node without the compose CLI plugin, through the image binary', () => {
    fs.writeFileSync(path.join(bin, 'no-plugin'), '');

    const { status, log, read } = run();

    expect(status).toBe(0);
    expect(log).toContain('stack-updater: result=ok');
    expect(log).not.toContain('unknown flag');
    expect(read('standalone.log')).toMatch(/ up -d --no-deps --force-recreate --no-build --pull missing ci-hub\n$/);
  });

  it('falls back to the docker compose plugin in an image without the standalone binary', () => {
    fs.rmSync(standaloneCompose);

    const { status, calls, log, read } = run();

    expect(status).toBe(0);
    expect(log).toContain('stack-updater: compose CLI: docker compose');
    expect(read('standalone.log')).toBe('');
    expect(calls.filter((call) => call.startsWith('compose '))).toHaveLength(2);
  });

  it('targets the legacy ci-os-hub service on core-4', () => {
    const { calls } = run(plan(core4SourceCheckout('ghcr.io/companionintelligence/ci-hub:0.2.71')));
    const up = calls.find((call) => call.startsWith('compose ') && call.includes(' up '));
    expect(up).toBe(
      'compose --project-name ci-hub --project-directory /home/ci/devel/CI-Hub -f /home/ci/devel/CI-Hub/docker-compose.prod.yml --env-file /home/ci/devel/CI-Hub/.env.prod up -d --no-deps --force-recreate --no-build --pull missing ci-os-hub',
    );
  });

  describe('waits for the new version, and undoes the update when it does not come up', () => {
    const upCalls = (calls: string[]) => calls.filter((call) => call.startsWith('compose ') && call.includes(' up '));

    it('calls the update done only once the new version has been healthy for a while', () => {
      hubDoes('target', 'starting', 'starting', 'healthy');

      const { status, log, read, hub, failed } = run();

      expect(status).toBe(0);
      expect(log).toContain('stack-updater: result=ok');
      expect(hub).toBe(TARGET);
      expect(failed).toBeNull();
      // Two polls until it was healthy, and the three it had to stay so.
      expect(read('polls-target').trim().split('\n')).toHaveLength(5);
      // The copy from before the update has done its job.
      expect(read('sql.log')).toContain('CREATE DATABASE :"before" TEMPLATE :"live"');
      expect(read('before')).toBe('');
      expect(read('live')).toBe('71\n');
    });

    it.each([
      ['restarts over and over', ['starting', 'restarted', 'crashLoop'], 'The new version kept restarting.'],
      ['never becomes healthy', ['starting', 'unhealthy'], 'The new version was not ready after 0 minutes.'],
      ['stops', ['starting', 'exited'], 'The new version did not stay running.'],
      [
        'is healthy for a moment and then restarts over and over',
        ['healthy', 'healthy', 'restarted', 'crashLoop'],
        'The new version kept restarting.',
      ],
    ] as const)('puts the previous version back when the new one %s', (_case, polls, reason) => {
      hubDoes('target', ...polls);
      // Somebody changed another line while the update ran.
      fs.appendFileSync(envFile, 'DOMAIN=example.test\n');

      const { status, calls, log, read, hub, failed } = run();

      expect(status).toBe(1);
      expect(log).toContain(`stack-updater: FAILED: ${reason}`);
      expect(log).toContain('  | Error: the last thing the Hub said');
      expect(log).toContain('stack-updater: result=rolled_back');
      expect(log).not.toContain('result=ok');
      expect(hub).toBe(PREVIOUS);
      expect(failed).toEqual({ version: '0.2.72', reason, tried: true });

      // The same careful way: the Hub service only, on the old pin, which the env file names again.
      const up = upCalls(calls);
      expect(up).toHaveLength(2);
      expect(up[1]).toMatch(/ up -d --no-deps --force-recreate --no-build --pull missing ci-hub$/);
      expect(read('compose-env')).toContain(`CI_HUB_IMAGE=${PREVIOUS}\nCI_HUB_VERSION=0.2.71\n`);
      expect(fs.readFileSync(envFile, 'utf8')).toBe(`${PREVIOUS_ENV}DOMAIN=example.test\n`);

      // No migration ran, so the live database stays, with everything that happened since.
      expect(read('sql.log')).not.toContain('RENAME');
      expect(read('live')).toBe('71\n');
      expect(read('before')).toBe('');
    });

    // The port is taken, or the image cannot run here: compose fails after it has replaced the container.
    it('puts the previous version back when the new one cannot start at all', () => {
      given('cannot-start');
      hubDoes('target', 'neverStarted');

      const { log, hub, failed } = run();

      expect(log).toContain('stack-updater: docker compose up did not complete');
      expect(log).toContain('stack-updater: result=rolled_back');
      expect(hub).toBe(PREVIOUS);
      expect(failed).toEqual({ version: '0.2.72', reason: 'The new version did not stay running.', tried: true });
    });

    it('gives the previous version the database it knows when the new one had migrated it, and keeps the migrated one', () => {
      given('migrates', '72\n');
      hubDoes('target', 'crashLoop');

      const { calls, log, read, hub, failed } = run();

      expect(log).toContain('stack-updater: result=rolled_back');
      expect(hub).toBe(PREVIOUS);
      expect(read('live')).toBe('71\n');
      expect(read('after')).toBe('72\n');
      expect(failed.reason).toBe(
        "The new version kept restarting. The Hub's own data was put back as it was just before the update. Changes made in the Hub after that need to be made again.",
      );
      // Nothing comes between closing the sessions and the swap, or a tool that reconnects at once could stop it.
      expect(read('sql.log')).toContain('WHERE datname = :\'live\';\nBEGIN;\nALTER DATABASE :"live" RENAME TO :"after";\n');
      // The new version is stopped before its database is taken away, and the old one starts after that.
      const order = ['stop ci-hub', 'exec -i', 'compose '].map((call) =>
        calls.findLastIndex((entry) => entry.startsWith(call) && !entry.includes('DROP')),
      );
      expect(order[0]).toBeLessThan(order[1] as number);
      expect(upCalls(calls)).toHaveLength(2);
    });

    it('removes what a failed update had left once a later one works', () => {
      given('after', '72\n');

      const { log, read } = run();

      expect(log).toContain('stack-updater: result=ok');
      expect(read('after')).toBe('');
      // The log names a database that is really there before it goes.
      expect(read('sql.log')).toMatch(/SELECT 'stack-updater: removing the database copy ' \|\| datname FROM pg_database WHERE datname = :'after';/);
    });

    // A power cut can leave that copy, and somebody may look into it. A tool they forgot to close must not stop
    // every update from then on.
    it('updates although a tool still uses the copy that an earlier update had left', () => {
      given('before', '70\n');
      given('before-in-use');

      const { log, read, failed } = run();

      expect(log).toContain('stack-updater: result=ok');
      expect(failed).toBeNull();
      expect(read('before')).toBe('');
    });

    it('leaves a database that a tool still uses after an update that worked, and says so', () => {
      given('after', '72\n');
      given('after-in-use');

      const { status, log, read } = run();

      expect(status).toBe(0);
      expect(log).toContain('stack-updater: could not remove the database copy from after the update');
      expect(log).toContain('stack-updater: result=ok');
      expect(read('after')).toBe('72\n');
    });

    // The desktop app starts the whole stack again when a new version keeps crashing, the database included.
    it('waits for the database when that is away just as it goes back', () => {
      given('migrates', '72\n');
      given('away', 'call\n'.repeat(12));
      hubDoes('target', 'crashLoop');

      const { log, read, hub } = run();

      expect(log).toContain('stack-updater: result=rolled_back');
      expect(hub).toBe(PREVIOUS);
      expect(read('live')).toBe('71\n');
    });

    // It is kept for somebody to look into, and a database tool stays connected until it is closed.
    it('goes back although a tool still uses the database that an earlier failed update had left', () => {
      given('migrates', '72\n');
      given('after', '70\n');
      given('after-in-use');
      hubDoes('target', 'crashLoop');

      const { log, read, hub } = run();

      expect(log).toContain('stack-updater: result=rolled_back');
      expect(hub).toBe(PREVIOUS);
      expect(read('live')).toBe('71\n');
      expect(read('after')).toBe('72\n');
    });

    // An older version starts on a newer database without a word, and only later fails on it.
    it('stays on the new version when the database cannot be put back', () => {
      given('migrates', '72\n');
      given('swap-fails');
      hubDoes('target', 'crashLoop');

      const { status, log, read, hub } = run();

      expect(status).toBe(1);
      expect(log).toContain(`stack-updater: the Hub stays on ${TARGET}, because the previous version cannot use the Hub database as it is now`);
      expect(log).toContain('stack-updater: result=failed');
      expect(hub).toBe(TARGET);
      expect(read('live')).toBe('72\n');
      expect(fs.readFileSync(envFile, 'utf8')).toBe(PINNED_ENV);
    });

    it('starts the new version again when the previous one cannot be created any more', () => {
      given('previous-gone');
      hubDoes('target', 'crashLoop');

      const { log, hub } = run();

      expect(log).toContain(`stack-updater: the Hub stays on ${TARGET}, because the previous version could not be started`);
      expect(log).toContain('stack-updater: result=failed');
      expect(hub).toBe(TARGET);
      expect(fs.readFileSync(envFile, 'utf8')).toBe(PINNED_ENV);
    });

    it('says so when the previous version does not come up either, and leaves it running', () => {
      hubDoes('target', 'crashLoop');
      hubDoes('previous', 'unhealthy');

      const { status, log, read, hub, failed } = run();

      expect(status).toBe(1);
      expect(log).toContain('stack-updater: The previous version was not ready after 0 minutes.');
      expect(log).toContain('stack-updater: result=failed');
      expect(hub).toBe(PREVIOUS);
      expect(failed.version).toBe('0.2.72');
      expect(fs.readFileSync(envFile, 'utf8')).toBe(PREVIOUS_ENV);
      expect(read('before')).toBe('71\n');
    });

    describe('does not start an update it could not undo', () => {
      const COPY_FIRST = 'Before an update the Hub makes a copy of its own data.';
      const copies = (sql: string) => sql.split('\n').filter((line) => line.startsWith('CREATE DATABASE'));

      it('starts the Hub again as it was when the copy fails', () => {
        given('copy-fails');

        const { status, calls, log, read, hub, failed } = run();

        expect(status).toBe(1);
        expect(upCalls(calls)).toHaveLength(0);
        expect(log).toContain('No space left on device');
        expect(log).toContain('stack-updater: started ci-hub again');
        expect(hub).toBe(PREVIOUS);
        expect(fs.readFileSync(envFile, 'utf8')).toBe(PREVIOUS_ENV);
        // The version did not get to run, so the daily check may try it again.
        expect(failed).toEqual({ version: '0.2.72', reason: `${COPY_FIRST} That did not work.`, tried: false });
        expect(copies(read('sql.log'))).toHaveLength(1);
      });

      // Twice the size of the database: a copy that fills the disk would stop the apps as well.
      it('does not even stop the Hub when the disk has no room for the copy', () => {
        given('free', '20479\n');

        const { status, calls, log, hub, failed } = run();

        expect(status).toBe(1);
        expect(calls.some((call) => call.startsWith('stop '))).toBe(false);
        expect(upCalls(calls)).toHaveLength(0);
        expect(log).toContain('stack-updater: FAILED: the disk has no room for a copy of the Hub database');
        expect(hub).toBe(PREVIOUS);
        expect(fs.readFileSync(envFile, 'utf8')).toBe(PREVIOUS_ENV);
        expect(failed).toEqual({
          version: '0.2.72',
          reason: `${COPY_FIRST} The disk is too full for that: at least 21 MB must be free.`,
          tried: false,
        });
      });

      it.each([
        ['there is just enough room', '20480\n'],
        ['nobody can say how much room there is', ''],
      ])('updates when %s', (_case, free) => {
        given('free', free);

        expect(run().log).toContain('stack-updater: result=ok');
      });

      // A monitoring tool that asks something at that moment is idle at the next try, and closed.
      it('tries again while another program works in the database', () => {
        given('busy', 'monitoring\nmonitoring\n');

        const { log, read } = run();

        expect(log).toContain('stack-updater: result=ok');
        expect(copies(read('sql.log'))).toHaveLength(3);
        // Nothing comes between closing the idle sessions and the copy, or a tool could be back in time.
        expect(read('sql.log')).toContain("AND state = 'idle';\nCREATE DATABASE");
      });

      it('leaves a program that goes on working alone, and starts the Hub again', () => {
        given('busy', 'backup\n'.repeat(9));

        const { status, calls, log, read, hub, failed } = run();

        expect(status).toBe(1);
        expect(copies(read('sql.log'))).toHaveLength(3);
        expect(upCalls(calls)).toHaveLength(0);
        expect(log).toContain('stack-updater: started ci-hub again');
        expect(hub).toBe(PREVIOUS);
        expect(failed.reason).toBe(`${COPY_FIRST} Another program was using the Hub's database, so that did not work.`);
      });
    });

    describe('where the updater cannot copy the Hub database', () => {
      beforeEach(() => given('no-database'));

      it('updates as before, without stopping the Hub for a copy', () => {
        const { status, calls, log } = run();

        expect(status).toBe(0);
        expect(log).toContain('stack-updater: the Hub database cannot be copied in the container ci-hub-db');
        expect(calls.some((call) => call.startsWith('stop '))).toBe(false);
      });

      it('stays on a new version that has run, because nobody knows what it did to the database', () => {
        hubDoes('target', 'starting', 'crashLoop');

        const { status, calls, log, hub } = run();

        expect(status).toBe(1);
        expect(log).toContain('stack-updater: result=failed');
        expect(hub).toBe(TARGET);
        expect(upCalls(calls).filter((call) => call.includes('--force-recreate'))).toHaveLength(1);
        expect(fs.readFileSync(envFile, 'utf8')).toBe(PINNED_ENV);
      });

      it('goes back from a new version that never started, which cannot have changed anything', () => {
        given('cannot-start');
        hubDoes('target', 'neverStarted');

        const { log, hub } = run();

        expect(log).toContain('stack-updater: result=rolled_back');
        expect(hub).toBe(PREVIOUS);
      });
    });

    describe('where Docker does not say the Hub is healthy even when it is', () => {
      it.each([
        ['an install without a health check', 'none\n', 'noHealthCheck'],
        ['an install whose health check never passes', 'unhealthy\n', 'unhealthy'],
      ] as const)('asks the Hub itself on %s', (_case, before, poll) => {
        given('health-before', before);
        hubDoes('target', poll);
        given('answers');

        const { status, calls, log } = run();

        expect(status).toBe(0);
        expect(log).toContain('stack-updater: result=ok');
        expect(calls).toContain('exec ci-hub curl -fsS -m 5 -o /dev/null http://localhost:5002/api/health/live');
      });

      it('goes back when a Hub without a health check runs but does not answer', () => {
        given('health-before', 'none\n');
        hubDoes('target', 'noHealthCheck');
        hubDoes('previous', 'healthy');

        const { log, hub } = run();

        expect(log).toContain('stack-updater: result=rolled_back');
        expect(hub).toBe(PREVIOUS);
      });
    });

    describe('when somebody else takes over while it waits', () => {
      it('leaves a Hub alone that was moved to another version', () => {
        hubDoes('target', 'starting');
        const another = 'ghcr.io/companionintelligence/ci-hub:0.2.73';
        const docker = path.join(bin, 'docker');
        // The next question about the Hub finds the other version, as after `cihub` or the desktop app moved it.
        fs.writeFileSync(docker, STUB_DOCKER.replace('echo poll >>', `echo ${another} > "$dir/hub-image"; echo poll >>`));

        const { status, calls, log, failed } = run();

        expect(status).toBe(1);
        expect(log).toContain(`stack-updater: the Hub was moved to ${another} meanwhile, so this updater leaves it as it is`);
        expect(log).toContain('stack-updater: result=interrupted');
        expect(upCalls(calls)).toHaveLength(1);
        expect(failed).toBeNull();
      });

      it('does not start a stack again that was stopped', () => {
        hubDoes('target', 'exited');
        given('stack-stopped');

        const { calls, log } = run();

        expect(log).toContain('stack-updater: the whole stack was stopped meanwhile, so this updater leaves it as it is');
        expect(log).toContain('stack-updater: result=interrupted');
        expect(upCalls(calls)).toHaveLength(1);
        expect(calls.some((call) => call.startsWith('start '))).toBe(false);
      });
    });

    // The page that started this update asks the Hub how it ended as soon as the Hub answers.
    it('forgets how an older update ended before it does anything else', () => {
      fs.writeFileSync(failedUpdate, '{"version":"0.2.70","reason":"old","tried":true}\n');

      expect(run().failed).toBeNull();
    });

    it('goes back on a legacy node, with its own container names', () => {
      hubDoes('target', 'crashLoop');
      given('migrates', '72\n');
      given('running', 'ci-os-hub\nci-os-hub-db\n');

      const { calls, log, hub } = run(plan(core4SourceCheckout(PREVIOUS)));

      expect(log).toContain('stack-updater: result=rolled_back');
      expect(hub).toBe(PREVIOUS);
      expect(upCalls(calls)[1]).toMatch(/ --force-recreate --no-build --pull missing ci-os-hub$/);
      expect(calls.some((call) => call.includes(' ci-os-hub-db psql '))).toBe(true);
    });
  });
});

describe('stack updater container', () => {
  it('names the helper after the Hub container, legacy topology included', () => {
    expect(stackUpdaterContainerName('ci-hub')).toBe('ci-hub-stack-updater');
    expect(stackUpdaterContainerName('ci-os-hub')).toBe('ci-os-hub-stack-updater');
  });

  it('single-quotes for sh, including embedded quotes', () => {
    expect(shellQuote('plain')).toBe("'plain'");
    expect(shellQuote("it's")).toBe(`'it'\\''s'`);
    expect(shellQuote('$HOME `x` "y"')).toBe(`'$HOME \`x\` "y"'`);
  });

  // core-6 lost JWT_SECRET, DEVICE_ID and DOMAIN because env_file named a path that existed on the
  // host but not inside the updater container. Each host path is bound at itself.
  it('builds a detached, socket-only run that inherits the Hub mounts and mirrors each host path at itself', () => {
    const args = buildStackUpdaterRunArgs({
      helperName: 'ci-hub-stack-updater',
      hubContainer: 'ci-hub',
      image: TARGET,
      mirrorPaths: ['/home/ci/devel/CI-Hub', '/opt/overlays/pull-image.yml'],
      envKeys: [ENV_RESTORE_VARIABLE],
      script: 'echo ok',
    });
    expect(args).toEqual([
      'run',
      '-d',
      '--rm',
      '--name',
      'ci-hub-stack-updater',
      '--network',
      'none',
      '--volumes-from',
      'ci-hub',
      '--mount',
      'type=bind,source=/home/ci/devel/CI-Hub,target=/home/ci/devel/CI-Hub,readonly',
      '--mount',
      'type=bind,source=/opt/overlays/pull-image.yml,target=/opt/overlays/pull-image.yml,readonly',
      '-e',
      ENV_RESTORE_VARIABLE,
      '--entrypoint',
      'sh',
      TARGET,
      '-c',
      'echo ok',
    ]);
  });
});
