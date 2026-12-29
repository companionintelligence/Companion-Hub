/**
 * Smoke tests that run the COMPILED `cihub` binary — the artifact a fleet node actually installs.
 *
 * Why this file exists (v0.2.67, `cihub pool update`):
 *
 *   ReferenceError: colorize is not defined
 *       at runPoolUpdateCommand (/$bunfs/root/cihub-linux-x64:25781:25)
 *
 * `scripts/lib/cli-pool.ts` called `colorize(...)` and never imported it. A free identifier like
 * that is invisible to every gate this repo had:
 *
 *   - `pnpm run tsc` is `turbo run tsc`, and turbo only knows `packages/*`. Root `scripts/` — the
 *     whole shipped CLI — is not in the pnpm workspace, so tsc never looked at it. (Pointed at the
 *     file directly it says `TS2304: Cannot find name 'colorize'` in milliseconds.)
 *   - Biome's `recommended` set leaves `correctness/noUndeclaredVariables` off. It is now ON for
 *     `scripts/**` (see biome.json) and is the static half of this guard.
 *   - The 1000+ unit tests import TypeScript modules, where the bundler and the compile step do not
 *     exist. They were green on the broken tree.
 *
 * Bun did nothing wrong: it compiled a reference to a global that is never defined, which is what
 * JavaScript says to do. The defect only became visible when the binary ran the line — and the line
 * sits behind `if (identity && (identity.project !== 'ci-hub' || ...))`, so it fired on nodes whose
 * compose stack had drifted and stayed silent everywhere else. That is why it reached the fleet.
 *
 * So: build the binary the way `desktop-release.yml` builds it, then run it far enough to execute
 * real handler code. Coverage note — this catches free identifiers on the paths it walks, not all of
 * them; the Biome rule is what covers the paths no smoke test reaches. The two are complements.
 *
 * Hermetic by construction: a stub `docker` and a stub `git` sit first on PATH, HOME points at a
 * throwaway directory, and the stub fails every docker verb except the read-only `inspect` it
 * answers from a string. No real container, image, or socket is touched, and nothing leaves the box.
 * A stub `companion-hub` (and `Companion Hub`) sits there too, recording its arguments: `cihub
 * update` hands off to the desktop app found on PATH, and on a machine with the app installed the
 * real one downloads the newest release and installs it with pkexec or sudo (#1739). And the
 * developer's own XDG folders and Hub folder are dropped from the environment the binary gets, so
 * it can only find the throwaway ones under HOME.
 *
 * A stub `ollama` sits there as well, recording its arguments. The stub docker never reports an
 * Ollama container, so `cihub models list` runs the host's `ollama list` (cli-models.ts). The real
 * CLI starts Ollama.app when nothing answers on :11434, and the app takes the environment it was
 * called with, here the throwaway HOME. It outlives the suite: on 2026-12-05 one run left an app
 * serving an empty model store, which hid the developer's models from every tool that uses the port.
 *
 * Two checks keep it that way when the stubs aren't found. Before anything is built, the suite
 * fails unless the PATH it hands the binary finds the stubs (docker, git, ollama and the desktop
 * app) first. And the binary always gets
 * DOCKER_HOST and CI_HUB_DOCKER_HOST (which the CLI reads first) pointed at a closed port, so the
 * docker commands it runs have no engine to talk to. The second check has a gap. When the CLI
 * picks an engine (envOverridesForContext), it probes the sockets it finds, such as
 * /var/run/docker.sock, with read-only `docker info` and `docker ps`, whatever DOCKER_HOST says.
 */
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

const require = createRequire(import.meta.url);
// The release build path itself, not a reimplementation of it: `desktop-release.yml` shells out to
// this same module. A change to the bun flags is therefore covered here for free.
const { buildStandaloneCli } = require('../build-standalone-cli.cjs') as {
  buildStandaloneCli: (options: { outdir: string }) => { outfile: string };
};

/** Anything here in the output means the binary died on a symbol, not on the situation under test. */
const CRASH_PATTERNS = [/ReferenceError/, /is not defined/, /is not a function/, /ci-hub cli failed/];

/**
 * The password sync scripts prefix every line with their own name. None of the commands below runs
 * them, so seeing the prefix means a script's own entry block fired on import — see is-direct-run.ts.
 */
const SCRIPT_ENTRY_OUTPUT = /sync-(?:rabbitmq|postgres)-password:/;

/** The names `resolveCompanionHubBinary` (cli-update.ts) looks up on PATH for the desktop app. */
const DESKTOP_APP_NAMES = ['companion-hub', 'Companion Hub'];

/** The host Ollama CLI, which `cihub models` runs when the Hub has no Ollama container (cli-models.ts). */
const OLLAMA_NAME = 'ollama';

/** Every host command the suite stubs. beforeAll fails unless PATH finds each one in the stub folder first. */
const STUBBED_COMMANDS = ['docker', 'git', OLLAMA_NAME, ...DESKTOP_APP_NAMES];

/** Port 9 (discard) has no listener, so a docker that reads this fails to connect. */
const CLOSED_DOCKER_HOST = 'tcp://127.0.0.1:9';

/**
 * Windows can't run this suite yet. The stubs are extensionless `#!/bin/sh` files, which Windows
 * won't execute, and `cliPath` joins PATH with `:`. So `docker` resolves to the real docker.exe,
 * and `pool update` finds the running Hub through `docker inspect` and pulls and redeploys it
 * (#1988). It needs `.cmd` stubs and `path.delimiter` before it can run there.
 */
const onWindows = process.platform === 'win32';
const WINDOWS_SKIP_NOTE =
  'cli-binary-smoke: skipped on Windows. The stub docker and git are #!/bin/sh files Windows does not run, so the tests would use the real docker.exe and the Hub on it (#1988).';

const hasBun = !onWindows && spawnSync('bun', ['--version'], { encoding: 'utf-8' }).status === 0;

/**
 * Bun is what compiles the shipped binary, so without it there is nothing to smoke-test. Locally
 * that is a skip; in CI it is a failure (beforeAll throws), because a gate that quietly passes when
 * its tool is missing is the gate that let v0.2.67 out. Windows goes the same way, so a Windows CI
 * job can't turn green by skipping the suite.
 */
const skipSuite = !process.env.CI && (onWindows || !hasBun);

// Vitest's default reporter drops console output from a file whose tests all skipped, so a
// console.warn here only showed under --reporter=verbose. Raw stderr gets through.
if (onWindows && skipSuite) process.stderr.write(`${WINDOWS_SKIP_NOTE}\n`);

let binary = '';
let workspace = '';
let stubBin = '';
let fakeHome = '';
let fakeDataDir = '';
let queueStubBin = '';
let queueDockerLog = '';
let desktopAppLog = '';
let ollamaLog = '';
let noDesktopBin = '';

/**
 * The stub directory goes FIRST so `docker`, `git` and the desktop app resolve to the stubs even on
 * a machine that has the real ones. The rest of PATH stays so the CLI's read-only probes (`which`,
 * `ps`) behave as they do in the field.
 */
function cliPath(stubDir: string): string {
  return `${stubDir}:${process.env.PATH ?? ''}`;
}

/** A stub `name` in `dir`: it appends how it was called to `log`, then exits 0. */
function writeRecordingStub(dir: string, name: string, log: string): void {
  writeFileSync(join(dir, name), ['#!/bin/sh', `echo "$0 $*" >> '${log}'`, 'exit 0', ''].join('\n'));
  chmodSync(join(dir, name), 0o755);
}

/** Stand-ins for the desktop app in `dir`: each records how it was called, then exits 0. */
function writeDesktopAppStubs(dir: string): void {
  for (const name of DESKTOP_APP_NAMES) writeRecordingStub(dir, name, desktopAppLog);
}

/** Where `PATH` finds `name`, by the shell's own lookup, which needs no `which`; '' if nowhere. */
function pathTo(name: string, path: string): string {
  return spawnSync('sh', ['-c', 'command -v "$1"', 'sh', name], { encoding: 'utf-8', env: { ...process.env, PATH: path } }).stdout?.trim() ?? '';
}

/**
 * Throws unless `path` finds `name` in `stubDir`. Anything else is a real binary, and a real
 * `docker` acts on whatever engine this machine runs.
 */
function assertStubOnPath(name: string, stubDir: string, path: string): void {
  const found = pathTo(name, path);
  if (found !== join(stubDir, name)) {
    throw new Error(`\`${name}\` on the test PATH is ${found || 'not found'}, not the stub in ${stubDir}. Stopping before the binary can run it.`);
  }
}

function desktopAppCalls(): string[] {
  return existsSync(desktopAppLog) ? readFileSync(desktopAppLog, 'utf-8').split('\n').filter(Boolean) : [];
}

function ollamaCalls(): string[] {
  return existsSync(ollamaLog) ? readFileSync(ollamaLog, 'utf-8').split('\n').filter(Boolean) : [];
}

/**
 * Variables in the developer's shell that point at their real state, which the CLI reads before
 * HOME: their config folder (the stored Portal login, which `cihub logout` revokes with Portal, and
 * systemd user units), their data, state and cache folders, and their Hub's folder.
 */
const DEVELOPER_STATE_ENV = ['XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_STATE_HOME', 'XDG_CACHE_HOME', 'ROOT_FOLDER_HOST'];

function inheritedEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const name of DEVELOPER_STATE_ENV) delete env[name];
  return env;
}

function runCli(
  args: string[],
  options: { stubDir?: string; path?: string; inheritEnv?: boolean; env?: NodeJS.ProcessEnv } = {},
): { stdout: string; stderr: string; output: string; status: number | null } {
  const result = spawnSync(binary, args, {
    encoding: 'utf-8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...(options.inheritEnv === false ? {} : inheritedEnv()),
      PATH: options.path ?? cliPath(options.stubDir ?? stubBin),
      HOME: fakeHome,
      CI_HUB_DATA_DIR: fakeDataDir,
      DOCKER_HOST: CLOSED_DOCKER_HOST,
      // The CLI's engine resolution (explicitDockerHostOverride) prefers this over DOCKER_HOST, so
      // one exported in the developer's shell would point it back at their real engine.
      CI_HUB_DOCKER_HOST: CLOSED_DOCKER_HOST,
      CI: '1',
      TERM: 'dumb',
      NO_COLOR: '1',
      ...options.env,
    },
    cwd: workspace,
    timeout: 60_000,
  });
  const stdout = result.stdout ?? '';
  const stderr = result.stderr ?? '';
  return { stdout, stderr, output: `${stdout}${stderr}`, status: result.status };
}

function expectNoCrash(args: string[], output: string): void {
  for (const pattern of CRASH_PATTERNS) {
    // The failing args are in the message because a bare "expected false to be true" on a table-driven
    // case costs the next person a bisect to find out which command died.
    expect(`cihub ${args.join(' ')} ->\n${output}`).not.toMatch(pattern);
  }
}

describe('compiled cihub binary', () => {
  beforeAll(() => {
    if (skipSuite) return;
    if (onWindows) {
      throw new Error(
        "cihub's binary smoke tests can't run on Windows yet (#1988), and with CI set a skip would pass without testing anything. Run them on Linux or macOS.",
      );
    }
    if (!hasBun) {
      throw new Error('bun is required to compile the cihub binary (CI installs it via oven-sh/setup-bun; locally: https://bun.sh)');
    }

    workspace = mkdtempSync(join(tmpdir(), 'cihub-smoke-'));
    stubBin = join(workspace, 'bin');
    fakeHome = join(workspace, 'home');
    mkdirSync(stubBin, { recursive: true });
    // resolveHubContext points `pool update` at the Hub data dir and runs docker with it as cwd; it
    // has to exist or the CLI aborts before reaching the code under test — and Bun reports the
    // missing cwd as `ENOENT ... posix_spawn 'docker'`, which reads as the stub not being on PATH.
    // Where that dir lives by default is per-OS (`~/.local/share` on Linux, `~/Library/Application
    // Support` on macOS, `%APPDATA%` on Windows), so name it through the same override the desktop
    // app uses when it invokes the bundled CLI. That also stops a developer's XDG_DATA_HOME, which
    // rides along in `process.env`, from pointing the binary at their real Hub.
    fakeDataDir = join(fakeHome, 'companion-hub');
    mkdirSync(fakeDataDir, { recursive: true });

    // `docker inspect <container> --format ...` is how discoverComposeIdentity reads the running
    // stack's compose labels. Answering with project `companion-hub` (not `ci-hub`) is what makes
    // the CLI take the DRIFTED-NODE branch — the one whose log line crashed in v0.2.67. Every other
    // verb exits non-zero so `run()` aborts the command immediately instead of pulling an image.
    writeFileSync(
      join(stubBin, 'docker'),
      [
        '#!/bin/sh',
        'if [ "$1" = "inspect" ]; then',
        "  printf 'companion-hub\\n/srv/hub\\n/srv/hub/docker-compose.yml\\n/srv/hub/.env.prod\\n'",
        '  exit 0',
        'fi',
        'echo "[stub docker] $*" >&2',
        'exit 1',
        '',
      ].join('\n'),
    );
    // A stub git too: `pool update` asks whether its target is a checkout, and the answer must not
    // depend on whether TMPDIR happens to sit inside somebody's repository.
    writeFileSync(join(stubBin, 'git'), ['#!/bin/sh', 'echo "[stub git] $*" >&2', 'exit 1', ''].join('\n'));
    chmodSync(join(stubBin, 'docker'), 0o755);
    chmodSync(join(stubBin, 'git'), 0o755);
    desktopAppLog = join(workspace, 'desktop-app-calls.log');
    writeDesktopAppStubs(stubBin);
    ollamaLog = join(workspace, 'ollama-calls.log');
    writeRecordingStub(stubBin, OLLAMA_NAME, ollamaLog);

    // A second docker for the entry-block test: it reports a running, healthy queue — the state a
    // live node is in — and records every call, so a script that reaches for the broker gets far
    // enough to show what it would have done instead of stopping at "not running".
    queueStubBin = join(workspace, 'queue-bin');
    queueDockerLog = join(workspace, 'queue-docker-calls.log');
    mkdirSync(queueStubBin, { recursive: true });
    writeFileSync(
      join(queueStubBin, 'docker'),
      [
        '#!/bin/sh',
        `echo "$*" >> '${queueDockerLog}'`,
        'case "$*" in',
        "  *'{{.State.Running}}'*) echo true; exit 0 ;;",
        "  *'{{.State.Health'*) echo healthy; exit 0 ;;",
        'esac',
        'exit 1',
        '',
      ].join('\n'),
    );
    writeFileSync(join(queueStubBin, 'git'), ['#!/bin/sh', 'exit 1', ''].join('\n'));
    chmodSync(join(queueStubBin, 'docker'), 0o755);
    chmodSync(join(queueStubBin, 'git'), 0o755);
    writeDesktopAppStubs(queueStubBin);
    writeRecordingStub(queueStubBin, OLLAMA_NAME, ollamaLog);

    // The whole PATH for `cihub update` on a machine without the desktop app, so no `companion-hub`
    // is anywhere on it: the docker and git stubs, plus `which`, which the CLI looks the app up with.
    // Without a `which` the lookup fails the same way, so a machine that has none skips the link.
    noDesktopBin = join(workspace, 'no-desktop-bin');
    mkdirSync(noDesktopBin);
    symlinkSync(join(stubBin, 'docker'), join(noDesktopBin, 'docker'));
    symlinkSync(join(stubBin, 'git'), join(noDesktopBin, 'git'));
    const which = pathTo('which', process.env.PATH ?? '');
    if (which) symlinkSync(which, join(noDesktopBin, 'which'));

    // The stub folders sit in front of the developer's own PATH, so make sure they win before
    // anything is built or run. The no-desktop-app PATH is its one folder and nothing else, so
    // there is no real binary it could find.
    for (const dir of [stubBin, queueStubBin]) {
      for (const name of STUBBED_COMMANDS) assertStubOnPath(name, dir, cliPath(dir));
    }

    binary = buildStandaloneCli({ outdir: join(workspace, 'dist') }).outfile;
  }, 180_000);

  afterAll(() => {
    if (workspace) rmSync(workspace, { recursive: true, force: true });
  });

  /**
   * The regression itself. Asserting "no ReferenceError" alone would pass if the CLI bailed before
   * reaching the line, so assert the line's own output: seeing it means runPoolUpdateCommand really
   * executed the call that used to crash.
   */
  it.skipIf(skipSuite)('runs `pool update` past the drifted-stack log that crashed v0.2.67', () => {
    const args = ['pool', 'update'];
    // A release would be looked up on the download server first, and nothing here leaves the machine.
    const { output } = runCli(args, { env: { CI_HUB_IMAGE: 'ghcr.io/companionintelligence/ci-hub:dev' } });

    expectNoCrash(args, output);
    expect(output).toContain('using the running stack: container ci-hub, project companion-hub');
    // Got as far as the redeploy and stopped there, on the stub, having changed nothing. Matched
    // loosely because whether the CLI reaches for `docker pull` or `docker compose ... pull`
    // depends on the pull-image overlay, which is not what this test is about.
    expect(output).toMatch(/\[stub docker\].*pull/);
  });

  /**
   * Bun compiles in a loader for `.env`, `.env.local` and `bunfig.toml` of the folder a program is run
   * from. What it loads counts as set by the operator, so it beats the Hub's own env file: on 2026-12-29
   * a checkout's old `.env.local` gave a Hub another data path, domain and Portal, and it could not start.
   */
  it.skipIf(skipSuite)('takes nothing from the .env files or bunfig.toml of the folder it is run from', () => {
    const stubDir = join(workspace, 'environment-bin');
    mkdirSync(stubDir);
    writeFileSync(join(stubDir, 'docker'), '#!/bin/sh\necho "leaked=[$LEAKED_ENV$LEAKED_ENV_LOCAL]" >&2\nexit 1\n', { mode: 0o755 });
    symlinkSync(join(stubBin, 'git'), join(stubDir, 'git'));
    const files = {
      '.env': 'LEAKED_ENV=yes\n',
      '.env.local': 'LEAKED_ENV_LOCAL=yes\n',
      'bunfig.toml': 'preload = ["./preloaded.js"]\n',
      'preloaded.js': 'console.log("preloaded a file from this folder");\n',
    };
    for (const [name, body] of Object.entries(files)) writeFileSync(join(workspace, name), body);
    try {
      const { output } = runCli(['pool', 'update'], { stubDir, env: { CI_HUB_IMAGE: 'ghcr.io/companionintelligence/ci-hub:dev' } });
      expect(output).toContain('leaked=[]');
      expect(output).not.toMatch(/leaked=\[yes|preloaded a file/);
    } finally {
      for (const name of Object.keys(files)) rmSync(join(workspace, name));
    }
  });

  /**
   * `cihub --version` on a node whose operator exported the broker and database passwords, with a
   * healthy queue up. While sync-rabbitmq-password.ts called the guard without import.meta.main,
   * merely importing it ran its entry block here: no version line, a `rabbitmqctl change_password`,
   * then `docker compose up --force-recreate ci-hub-queue`, and exit 1. A read-only command reaches
   * no docker verb and writes nothing under HOME.
   */
  it.skipIf(skipSuite)('runs `cihub --version` without firing any script entry block', () => {
    const before = readdirSync(fakeHome, { recursive: true, encoding: 'utf-8' }).sort();
    const { output, status } = runCli(['--version'], {
      stubDir: queueStubBin,
      env: { RABBITMQ_PASSWORD: 'smoke-rabbitmq', POSTGRES_PASSWORD: 'smoke-postgres' },
    });

    expect(output).not.toMatch(SCRIPT_ENTRY_OUTPUT);
    expect(output).toMatch(/^cihub \S+/m);
    expect(status).toBe(0);
    expect(existsSync(queueDockerLog) ? readFileSync(queueDockerLog, 'utf-8') : '').toBe('');
    expect(readdirSync(fakeHome, { recursive: true, encoding: 'utf-8' }).sort()).toEqual(before);
  });

  /**
   * `cihub update` runs `companion-hub update` from PATH. On a machine with the desktop app
   * installed, the real one would replace the app, so the stub has to be what PATH finds (beforeAll
   * checks that), and the hand-off has to reach it and nothing else.
   */
  it.skipIf(skipSuite)('hands `cihub update` to the stub desktop app, not an installed one', () => {
    const before = desktopAppCalls();
    const { output } = runCli(['update']);

    expectNoCrash(['update'], output);
    expect(desktopAppCalls().slice(before.length)).toEqual([`${join(stubBin, 'companion-hub')} update`]);
  });

  /**
   * Without the desktop app, as on CI, `cihub update` updates the standalone binary itself instead.
   * `--check`, because the release is public: a plain `update` needs no token any more. It would
   * download a release over this binary and every test after this one. The desktop app stubs sit in
   * folders this PATH leaves out, so none of them may run.
   */
  it.skipIf(skipSuite)('runs `cihub update` as a self-update on a machine without the desktop app', () => {
    const before = desktopAppCalls();
    const { output, status } = runCli(['update', '--check'], { path: noDesktopBin, inheritEnv: false });

    expectNoCrash(['update', '--check'], output);
    expect(output).toContain('No desktop app on this machine');
    expect(output).toContain('Self-update (check only)');
    expect(output).toContain('Nothing was downloaded or replaced.');
    expect(status).toBe(0);
    expect(desktopAppCalls()).toEqual(before);
  });

  /**
   * `cihub models list` runs `ollama list` on the host when the Hub has no Ollama container, and the
   * stub docker never reports one. The real CLI starts Ollama.app when nothing answers on :11434,
   * with this environment and its throwaway HOME, so the stub has to be what PATH finds (beforeAll
   * checks that) and the call has to reach it and nothing else.
   */
  it.skipIf(skipSuite)('hands `cihub models list` to the stub ollama, not an installed one', () => {
    const before = ollamaCalls();
    const { output, status } = runCli(['models', 'list']);

    expectNoCrash(['models', 'list'], output);
    expect(status).toBe(0);
    expect(ollamaCalls().slice(before.length)).toEqual([`${join(stubBin, OLLAMA_NAME)} list`]);
  });

  /**
   * Every command the dispatcher knows, in a form that reaches its module and then refuses: help
   * text, a usage error, a removed-command notice, or a read-only listing. The lifecycle commands
   * (`up`, `down`, `reset`, `clean`, `uninstall`, `setup`, `wizard`) are deliberately absent — they
   * mutate or prompt, and `login` blocks on a device-code flow that would need the network.
   */
  const commands: string[][] = [
    ['--help'],
    ['man'],
    ['version'],
    ['status'],
    ['config'],
    ['doctor'],
    ['logs', 'a', 'b', 'c'],
    ['pool'],
    ['pool', 'bogus'],
    ['app'],
    ['app', 'list'],
    ['app', 'bogus'],
    ['models', 'list'],
    ['models', 'bogus'],
    ['api-key', 'list'],
    ['api-key', 'bogus'],
    ['fleet', 'list'],
    ['fleet', 'bogus'],
    ['public-web', 'bogus'],
    ['mcp', 'bogus'],
    ['connect'],
    ['submit'],
    ['logout'],
    ['update'],
    ['catalog'],
    ['shutdown'],
    ['purge'],
    ['start'],
    ['start:detached'],
    ['hot-reload'],
    ['dev'],
    ['bogus-command'],
  ];

  it.skipIf(skipSuite).each(commands.map((args) => [args.join(' '), args] as const))(
    'runs `cihub %s` without a missing-symbol crash or a script entry block',
    (_label, args) => {
      const { output } = runCli([...args]);

      expectNoCrash(args, output);
      expect(`cihub ${args.join(' ')} ->\n${output}`).not.toMatch(SCRIPT_ENTRY_OUTPUT);
      // A command that printed nothing at all did not reach its handler, so the assertion above proved
      // nothing about it.
      expect(output.trim().length).toBeGreaterThan(0);
    },
  );
});

/**
 * `assertStubOnPath` is all that stops the suite above from running a real docker, git, desktop app or
 * ollama, so it gets cases of its own: a guard that passes quietly is worse than none. A made-up
 * command name keeps them independent of what this machine has installed, and none of them needs bun.
 */
describe.skipIf(onWindows)('assertStubOnPath', () => {
  const COMMAND = 'cihub-smoke-stub-probe';
  let root = '';
  let stubDir = '';
  let realDir = '';

  /** The inherited PATH stays behind the two folders, because `pathTo` needs a PATH that finds `sh`. */
  const pathWith = (...dirs: string[]) => [...dirs, process.env.PATH ?? ''].join(':');

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), 'cihub-smoke-pathcheck-'));
    stubDir = join(root, 'stub');
    realDir = join(root, 'real');
    mkdirSync(stubDir);
    mkdirSync(realDir);
  });

  beforeEach(() => {
    for (const dir of [stubDir, realDir]) {
      writeFileSync(join(dir, COMMAND), ['#!/bin/sh', 'exit 0', ''].join('\n'));
      chmodSync(join(dir, COMMAND), 0o755);
    }
  });

  afterAll(() => {
    if (root) rmSync(root, { recursive: true, force: true });
  });

  it('passes when the stub is the first match on PATH', () => {
    expect(() => assertStubOnPath(COMMAND, stubDir, pathWith(stubDir, realDir))).not.toThrow();
  });

  it('throws, naming the real command, when it comes before the stub', () => {
    expect(() => assertStubOnPath(COMMAND, stubDir, pathWith(realDir, stubDir))).toThrow(join(realDir, COMMAND));
  });

  it('throws, naming the real command, when the stub is gone', () => {
    rmSync(join(stubDir, COMMAND));

    expect(() => assertStubOnPath(COMMAND, stubDir, pathWith(stubDir, realDir))).toThrow(join(realDir, COMMAND));
  });

  it('throws when no folder on PATH has the command', () => {
    rmSync(join(stubDir, COMMAND));

    expect(() => assertStubOnPath(COMMAND, stubDir, pathWith(stubDir))).toThrow('not found');
  });
});
