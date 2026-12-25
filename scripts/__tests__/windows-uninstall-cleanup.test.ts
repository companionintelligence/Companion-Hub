/**
 * Windows uninstall cleanup: the Docker part of `distribution/scripts/uninstall-cleanup.ps1`, the user PATH entry
 * and logon script it removes, the NSIS hook that runs it, and Scoop's inline uninstaller.
 *
 * The NSIS hook, the .msi and Chocolatey run the script with Windows PowerShell 5.1, which drops the inner double
 * quotes of an argument it passes to a program. `--format '{{.Label "com.docker.compose.project"}}'` reached docker
 * as `{{.Label com.docker.compose.project}}`, docker failed with `function "com" not defined`, and the cleanup found
 * no marketplace app to remove: app databases kept running, data and all, after an uninstall.
 *
 * The Docker code runs here under every PowerShell the machine has, against a fake `docker` that answers from a
 * fixture and records each call. `powershell.exe` (Windows only) is the one that loses the quotes. The harness
 * defines the script's functions without running its top-level code and then runs only the Docker block. PATH holds
 * the fake (plus System32 on Windows) and DOCKER_HOST points at a closed port, so the real engine is out of reach,
 * and the part of the script that deletes profile folders never runs.
 */
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const repoRoot = path.resolve(import.meta.dirname, '../..');
// Checkouts with core.autocrlf have CRLF files; compare text with LF line ends.
const read = (relative: string) => fs.readFileSync(path.join(repoRoot, relative), 'utf-8').replace(/\r\n/g, '\n');

const PS_SCRIPT = 'distribution/scripts/uninstall-cleanup.ps1';
const PS_SCRIPT_PATH = path.join(repoRoot, PS_SCRIPT);
const SCOOP_MANIFEST = 'distribution/scoop/companion-hub.json';
const SCOOP_MANIFESTS = [SCOOP_MANIFEST, 'distribution/publish/scoop-bucket/companion-hub.json'];
const MANIFEST_GENERATOR = 'distribution/scripts/update-package-manifests.sh';

function extractBlock(source: string, begin: string, end: string): string {
  const start = source.indexOf(begin);
  expect(start, `${begin} not found`).toBeGreaterThanOrEqual(0);
  const stop = source.indexOf(end, start);
  expect(stop, `${end} not found`).toBeGreaterThan(start);
  return source.slice(start, stop + end.length);
}

function findExecutable(tool: string): string | null {
  const names = process.platform === 'win32' ? [`${tool}.exe`] : [tool];
  for (const dir of (process.env.PATH ?? process.env.Path ?? '').split(path.delimiter)) {
    if (!dir) continue;
    for (const name of names) {
      const candidate = path.join(dir, name);
      try {
        fs.accessSync(candidate, fs.constants.X_OK);
        if (fs.statSync(candidate).isFile()) return candidate;
      } catch {
        // not here
      }
    }
  }
  return null;
}

const systemDir = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32');
const windowsPowerShell = path.join(systemDir, 'WindowsPowerShell', 'v1.0', 'powershell.exe');
const SHELLS: [string, string][] = [];
if (process.platform === 'win32' && fs.existsSync(windowsPowerShell)) SHELLS.push(['Windows PowerShell 5.1', windowsPowerShell]);
const pwsh = findExecutable('pwsh');
if (pwsh) SHELLS.push(['PowerShell 7', pwsh]);
// Every test that starts PowerShell gets this long: a cold powershell.exe, plus one new process per docker call,
// is slow on a busy Windows machine.
const PS_TIMEOUT = 300_000;
const describeEachShell = SHELLS.length > 0 ? describe.each(SHELLS) : describe.skip.each<[string, string]>([['PowerShell (not installed)', '']]);

interface FakeMount {
  name: string;
  /** Mounted by name: a named volume, or an anonymous one Compose carried over into a recreated container. */
  byName?: boolean;
}

interface FakeContainer {
  id: string;
  name: string;
  image: string;
  labels: Record<string, string>;
  networks: string[];
  mounts?: FakeMount[];
  /** Not running, so only `docker ps -a` lists it. */
  exited?: boolean;
}

interface FakeResource {
  name: string;
  labels: Record<string, string>;
  /** A volume with RabbitMQ data that names the Hub's queues. */
  hubQueue?: boolean;
}

interface FakeEngine {
  containers: FakeContainer[];
  networks: FakeResource[];
  volumes: FakeResource[];
  /** The containers `rm -f` took while they ran, which kills them. */
  killed?: string[];
}

const hubProject = { 'com.docker.compose.project': 'ci-hub' };
const hubService = (service: string) => ({ ...hubProject, 'com.docker.compose.service': service });
const managed = { 'ci-hub.managed': 'true', 'ci-os-hub.managed': 'true' };
const wordpressProject = { 'com.docker.compose.project': 'wordpress_ci-marketplace', ...managed };
const anonymous = { 'com.docker.volume.anonymous': '' };
/** RabbitMQ's data, which Compose carried over when it recreated ci-hub-queue, so `rm -v` keeps it. */
const RABBITMQ_VOLUME = '3a347be0ac1d86f306c799093a7e7e01756bf37cbf0d6502c93e58e84e9ce6cb';
/** An anonymous volume the engine made with the WordPress container, which `rm -v` takes with it. */
const WORDPRESS_ANONYMOUS_VOLUME = '6ac4dec8eac8c88d081e12c0c5f7289813cf40829498ff8f9e4b8d9ffac493e2';
/** The queue's data from an earlier install. No container mounts it. */
const OLD_QUEUE_VOLUME = '7f1d2c93b8e04a56917c3de2f0ab48c65d19e7730b2c4f8a96e1d05b7c3a2f48';
/** No container mounts it either, and it holds something that isn't the Hub's. */
const ORPHANED_VOLUME = '512303c264585eba54d38783f0eaa650700800989d35a81e13dc688666e74483';
/**
 * Docker lets a network be called almost anything (Docker 27 takes `x;y`, `a b` and `x$(y)`). Read into a command
 * string, this name would run a second command that removes a volume of the user's own.
 */
const INJECTED_NETWORK = 'x;docker volume rm myproject_pgdata';
const LINK_NETWORK = 'ci-hub-link_0123456789abcdef';
/**
 * The local volume driver refuses a name like this, but a volume plugin decides for itself. It carries the Hub's
 * compose project label, so the cleanup removes it, and read into a command string it would also remove the user's.
 */
const ODD_VOLUME = 'hub_tailscale_state;docker volume rm myproject_pgdata';
/**
 * Volumes whose names only contain a Hub volume's: a copy of the Hub database, the database of a CI-OS test deploy
 * (compose project `ci-os-hub-staging`) and an old VPN state. The cleanup matched by substring and removed them all.
 * Also a volume of Runtipi, a separate product whose compose project is called runtipi, as an old appliance's was.
 */
const LOOKALIKE_VOLUMES = ['ci_hub_pgdata_backup', 'ci-os-hub-staging_ci_hub_pgdata', 'hub_tailscale_state_old', 'runtipi_db_data'];

/** A Windows Hub with WordPress installed, as the manual test left it, plus a compose project of the user's own. */
const FIXTURE: FakeEngine = {
  containers: [
    {
      id: 'c0ffee000001',
      name: 'ci-hub',
      image: 'sha256:hub',
      labels: { ...hubService('ci-hub'), ...managed },
      // The Hub joins every app's network.
      networks: ['ci-hub_network', 'ci-hub_internal', 'wordpress_ci-marketplace_network'],
    },
    {
      id: 'c0ffee000002',
      name: 'ci-hub-db',
      image: 'sha256:postgres',
      labels: hubService('ci-hub-db'),
      networks: ['ci-hub_internal'],
      mounts: [{ name: 'ci_hub_pgdata', byName: true }],
    },
    {
      id: 'c0ffee000003',
      name: 'ci-hub-queue',
      image: 'sha256:rabbitmq',
      labels: hubService('ci-hub-queue'),
      networks: ['ci-hub_internal'],
      mounts: [{ name: RABBITMQ_VOLUME, byName: true }],
    },
    {
      id: 'c0ffee000004',
      name: 'traefik',
      image: 'sha256:traefik',
      labels: { ...hubService('traefik'), ...managed },
      networks: ['ci-hub_network', 'ci-hub_edge'],
    },
    { id: 'c0ffee000005', name: 'cloudflared', image: 'sha256:cloudflared', labels: hubService('cloudflared'), networks: ['ci-hub_edge'] },
    {
      id: 'a99000000001',
      name: 'wordpress_ci-marketplace-wordpress-1',
      image: 'sha256:wordpress',
      labels: {
        ...wordpressProject,
        // A label value with commas in it, as compose writes depends_on.
        'com.docker.compose.depends_on': 'wordpress-db:service_started:false,mail:service_started:false',
        // An app's own label whose value holds what looks like another project's label. Split on commas, `{{.Labels}}`
        // would offer `myproject` for removal.
        'org.example.note': 'see,com.docker.compose.project=myproject',
      },
      networks: ['wordpress_ci-marketplace_network', 'ci-hub_network', LINK_NETWORK],
      mounts: [{ name: WORDPRESS_ANONYMOUS_VOLUME }],
    },
    // The database is on its app's network only, so only the app pass can find it.
    {
      id: 'a99000000002',
      name: 'wordpress_ci-marketplace-wordpress-db-1',
      image: 'sha256:mariadb',
      labels: wordpressProject,
      networks: ['wordpress_ci-marketplace_network'],
      mounts: [{ name: 'wordpress_ci-marketplace_data-mariadb', byName: true }],
    },
    {
      id: 'b55000000001',
      name: 'devdb',
      image: 'sha256:devpostgres',
      labels: { 'com.docker.compose.project': 'myproject' },
      networks: ['myproject_default'],
    },
  ],
  networks: [
    { name: 'bridge', labels: {} },
    { name: 'host', labels: {} },
    { name: 'none', labels: {} },
    { name: 'ci-hub_edge', labels: hubProject },
    { name: 'ci-hub_internal', labels: hubProject },
    { name: 'ci-hub_network', labels: hubProject },
    { name: 'ci-os-hub_network', labels: hubProject },
    { name: 'wordpress_ci-marketplace_network', labels: wordpressProject },
    // Links WordPress to another app, as AppLinkService labels it. No compose project made it.
    { name: LINK_NETWORK, labels: { 'ci-hub.app-link': 'true', 'ci-hub.app-link.consumer': 'wordpress:ci-marketplace' } },
    { name: 'myproject_default', labels: { 'com.docker.compose.project': 'myproject' } },
    { name: INJECTED_NETWORK, labels: managed },
  ],
  volumes: [
    { name: 'ci_hub_pgdata', labels: hubProject },
    { name: 'hub_tailscale_state', labels: {} },
    { name: 'wordpress_ci-marketplace_data-mariadb', labels: { 'com.docker.compose.project': 'wordpress_ci-marketplace' } },
    { name: 'myproject_pgdata', labels: { 'com.docker.compose.project': 'myproject' } },
    { name: RABBITMQ_VOLUME, labels: anonymous },
    { name: WORDPRESS_ANONYMOUS_VOLUME, labels: anonymous },
    { name: OLD_QUEUE_VOLUME, labels: anonymous, hubQueue: true },
    { name: ORPHANED_VOLUME, labels: anonymous },
    { name: ODD_VOLUME, labels: hubProject },
    // An appliance from before the rename to ci-hub, with its database by its whole name and no label.
    { name: 'ci-os-hub_ci_hub_pgdata', labels: {} },
    { name: 'ci_hub_pgdata_backup', labels: {} },
    { name: 'ci-os-hub-staging_ci_hub_pgdata', labels: { 'com.docker.compose.project': 'ci-os-hub-staging' } },
    { name: 'hub_tailscale_state_old', labels: {} },
    { name: 'runtipi_db_data', labels: { 'com.docker.compose.project': 'runtipi' } },
  ],
};

/** Names and IDs of everything the cleanup must leave alone. */
const NOT_THE_HUBS = ['b55000000001', 'devdb', 'sha256:devpostgres', 'myproject_default', 'myproject_pgdata', ORPHANED_VOLUME, ...LOOKALIKE_VOLUMES];

/**
 * The fake docker. It handles the queries the cleanup scripts make, renders the Go templates they use, and fails on
 * any other template the way docker does. Every call is appended to FAKE_DOCKER_LOG as a JSON array of its arguments.
 * Removals change the state file the way the engine would: a network with a container still attached, or a volume a
 * container still mounts, can't be removed, and `rm -v` takes only the anonymous volumes not mounted by name. `stop`
 * leaves the container named in FAKE_DOCKER_WONT_STOP running and fails, after stopping the others. With
 * FAKE_DOCKER_ENGINE_DOWN set, or once the file FAKE_DOCKER_STOPPED_FILE exists, it answers as docker does when its
 * engine is stopped. `context show` prints
 * FAKE_DOCKER_CONTEXT. With FAKE_DOCKER_ONLY_HOST set, only a call whose DOCKER_HOST is that one gets an answer. The
 * connection settings of each call go to FAKE_DOCKER_ENV_LOG.
 */
const FAKE_DOCKER_JS = String.raw`'use strict';
const fs = require('node:fs');

const args = process.argv.slice(2);
fs.appendFileSync(process.env.FAKE_DOCKER_LOG, JSON.stringify(args) + '\n');
const { DOCKER_HOST, DOCKER_CONTEXT, DOCKER_TLS_VERIFY, DOCKER_CERT_PATH } = process.env;
fs.appendFileSync(process.env.FAKE_DOCKER_ENV_LOG, JSON.stringify({ DOCKER_HOST, DOCKER_CONTEXT, DOCKER_TLS_VERIFY, DOCKER_CERT_PATH }) + '\n');
const state = JSON.parse(fs.readFileSync(process.env.FAKE_DOCKER_STATE, 'utf8'));

function fail(message) {
  process.stderr.write(message + '\n');
  process.exit(1);
}

function parse(rest, { filterFlag = true } = {}) {
  const opts = { filters: [], format: null, quiet: false, flags: '', targets: [] };
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (arg === '--filter' || (filterFlag && arg === '-f')) opts.filters.push(rest[++i]);
    else if (arg === '--format') opts.format = rest[++i];
    else if (/^-[a-z]+$/.test(arg)) opts.flags += arg.slice(1);
    else opts.targets.push(arg);
  }
  opts.quiet = opts.flags.includes('q');
  return opts;
}

const save = () => fs.writeFileSync(process.env.FAKE_DOCKER_STATE, JSON.stringify(state));
const mounts = (container) => container.mounts || [];
const findContainer = (target) => state.containers.find((c) => c.id === target || c.name === target);

function remove(kind, targets, find, blocker, onRemove) {
  let failed = false;
  for (const target of targets) {
    const item = find(target);
    if (!item) { process.stderr.write('Error response from daemon: No such ' + kind + ': ' + target + '\n'); failed = true; continue; }
    const blocked = blocker(item);
    if (blocked) { process.stderr.write('Error response from daemon: ' + blocked + '\n'); failed = true; continue; }
    onRemove(item);
  }
  save();
  process.exit(failed ? 1 : 0);
}

function matches(item, filter) {
  const [kind, ...valueParts] = filter.split('=');
  const value = valueParts.join('=');
  if (kind === 'label') {
    const eq = value.indexOf('=');
    if (eq < 0) return Object.prototype.hasOwnProperty.call(item.labels, value);
    return item.labels[value.slice(0, eq)] === value.slice(eq + 1);
  }
  if (kind === 'network') return (item.networks || []).includes(value);
  if (kind === 'dangling') return !state.containers.some((c) => mounts(c).some((m) => m.name === item.name));
  fail('fake docker: unsupported filter ' + filter);
}

function render(template, item) {
  // The label name as a quoted string or as a raw string in backticks.
  const label = /^\{\{\.Label (?:"([^"]+)"|\x60([^\x60]+)\x60)\}\}$/.exec(template);
  if (label) return item.labels[label[1] ?? label[2]] ?? '';
  if (template === '{{range .Mounts}}{{.Name}} {{end}}') return mounts(item).map((m) => m.name + ' ').join('');
  const fields = {
    ID: item.id,
    Names: item.name,
    Name: item.name,
    Image: item.image,
    Labels: Object.entries(item.labels).map(([k, v]) => k + '=' + v).join(','),
  };
  const field = /^\{\{\.(\w+)\}\}$/.exec(template);
  if (field && fields[field[1]] !== undefined) return fields[field[1]];
  const unquoted = /^\{\{\.Label\s+([A-Za-z_]\w*)/.exec(template);
  if (unquoted) fail('failed to parse template: template: :1: function "' + unquoted[1] + '" not defined');
  fail('failed to parse template: the fake does not know ' + template);
}

function list(items, opts, quietField) {
  const selected = items.filter((item) => opts.filters.every((filter) => matches(item, filter)));
  const lines = selected.map((item) => (opts.quiet ? item[quietField] : render(opts.format || '{{.Name}}', item)));
  if (lines.length) process.stdout.write(lines.join('\n') + '\n');
}

const [command, ...rest] = args;
const sub = rest[0];
const clientOnly = command === 'context' && sub === 'show';
// A stopped engine, such as the one in WSL with its distro stopped: every call that needs it fails.
const onlyHost = process.env.FAKE_DOCKER_ONLY_HOST;
const stopped = process.env.FAKE_DOCKER_ENGINE_DOWN || fs.existsSync(process.env.FAKE_DOCKER_STOPPED_FILE);
if ((stopped || (onlyHost && onlyHost !== DOCKER_HOST)) && !clientOnly) {
  fail('error during connect: Get "https://127.0.0.1:2376/v1.51/version": dial tcp 127.0.0.1:2376: connectex: No connection could be made because the target machine actively refused it.');
}
if (clientOnly) {
  process.stdout.write((process.env.FAKE_DOCKER_CONTEXT || 'default') + '\n');
} else if (command === 'version') {
  process.stdout.write('Client:\n Version: 29.9.0\n\nServer:\n Engine:\n  Version: 29.9.0\n');
} else if (command === 'ps') {
  const opts = parse(rest);
  list(state.containers.filter((c) => opts.flags.includes('a') || !c.exited), opts, 'id');
} else if (command === 'inspect') {
  const opts = parse(rest);
  for (const target of opts.targets) {
    const item = findContainer(target);
    if (!item) fail('Error: No such object: ' + target);
    process.stdout.write(render(opts.format, item) + '\n');
  }
} else if (command === 'images') {
  // No image carries a compose label in the fixture.
} else if ((command === 'network' || command === 'volume') && sub === 'ls') {
  list(command === 'network' ? state.networks : state.volumes, parse(rest.slice(1)), 'name');
} else if (command === 'stop') {
  let failed = false;
  for (const c of rest.map(findContainer)) {
    if (c && c.name !== process.env.FAKE_DOCKER_WONT_STOP) { c.exited = true; continue; }
    process.stderr.write('Error response from daemon: cannot stop container\n');
    failed = true;
  }
  save();
  process.exit(failed ? 1 : 0);
} else if (command === 'rm') {
  const opts = parse(rest, { filterFlag: false });
  remove('container', opts.targets, findContainer, () => null, (c) => {
    state.containers = state.containers.filter((other) => other !== c);
    if (!c.exited) state.killed = [...(state.killed || []), c.name];
    if (!opts.flags.includes('v')) return;
    const inUse = new Set(state.containers.flatMap((other) => mounts(other).map((m) => m.name)));
    const taken = mounts(c).filter((m) => !m.byName && !inUse.has(m.name)).map((m) => m.name);
    state.volumes = state.volumes.filter((v) => !taken.includes(v.name));
  });
} else if (command === 'network' && sub === 'rm') {
  remove('network', rest.slice(1), (t) => state.networks.find((n) => n.name === t),
    (n) => (state.containers.some((c) => c.networks.includes(n.name)) ? 'error while removing network: network ' + n.name + ' has active endpoints' : null),
    (n) => { state.networks = state.networks.filter((other) => other !== n); });
} else if (command === 'volume' && sub === 'rm') {
  remove('volume', rest.slice(1), (t) => state.volumes.find((v) => v.name === t),
    (v) => (state.containers.some((c) => mounts(c).some((m) => m.name === v.name)) ? 'remove ' + v.name + ': volume is in use' : null),
    (v) => { state.volumes = state.volumes.filter((other) => other !== v); });
} else if (command === 'run') {
  // The look inside unused volumes. The image comes right before -c, and only the queue's is on this machine.
  const image = rest[rest.indexOf('-c') - 1];
  if (process.env.FAKE_DOCKER_NO_QUEUE_IMAGE || image !== 'sha256:rabbitmq') fail('Unable to find image ' + image + ' locally');
  for (const mount of rest.filter((arg, i) => rest[i - 1] === '-v')) {
    const name = mount.split(':')[0];
    if (mount !== name + ':/v/' + name + ':ro') fail('fake docker: unexpected mount ' + mount);
    if (state.volumes.find((v) => v.name === name).hubQueue) process.stdout.write(name + '\n');
  }
} else if (command === 'image' && sub === 'rm') {
  // Images aren't modelled; the call is only recorded.
} else {
  fail('fake docker: unsupported command: ' + args.join(' '));
}
`;

/**
 * The desktop app's uninstall.exe, for the Scoop uninstaller. It records how it was run and what had happened by then.
 * When it succeeds it takes the app's files and, like NSIS run in place, leaves itself behind.
 */
const FAKE_APP_UNINSTALLER_JS = String.raw`'use strict';
const fs = require('node:fs');
const path = require('node:path');

const uninstaller = process.argv[1];
const dir = path.dirname(uninstaller);
const dockerCalls = fs.readFileSync(process.env.FAKE_DOCKER_LOG, 'utf8').split('\n').filter(Boolean);
fs.appendFileSync(process.env.FAKE_APP_LOG, JSON.stringify({
  uninstaller,
  args: process.argv.slice(2),
  marker: fs.existsSync(path.join(dir, '.ci-hub-replacing')),
  dockerCallsBefore: dockerCalls.map((call) => JSON.parse(call)[0]),
}) + '\n');
// The real cleanup lets go of the engine in WSL, which then stops.
if (process.env.FAKE_APP_STOPS_ENGINE) fs.writeFileSync(process.env.FAKE_DOCKER_STOPPED_FILE, '');
const code = Number(process.env.FAKE_APP_EXIT || 0);
if (code === 0) fs.rmSync(path.join(dir, 'companion-hub.exe'));
process.exit(code);
`;

interface Sandbox {
  root: string;
  env: NodeJS.ProcessEnv;
  log: string;
  envLog: string;
  state: string;
  /** What ProgramW6432 and ProgramFiles point at: an empty folder unless a test puts the fake docker in it. */
  programFiles: string;
}

const sandboxes: string[] = [];
afterAll(() => {
  for (const dir of sandboxes.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function makeSandbox(extraEnv: Record<string, string> = {}): Sandbox {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ci-hub-windows-uninstall-'));
  sandboxes.push(root);
  const bin = path.join(root, 'bin');
  fs.mkdirSync(bin);
  const fakeJs = path.join(root, 'fake-docker.cjs');
  fs.writeFileSync(fakeJs, FAKE_DOCKER_JS);
  let fakeDocker: string;
  if (process.platform === 'win32') {
    fakeDocker = path.join(bin, 'docker.cmd');
    fs.writeFileSync(fakeDocker, `@"${process.execPath}" "${fakeJs}" %*\r\n@exit /b %ERRORLEVEL%\r\n`);
  } else {
    fakeDocker = path.join(bin, 'docker');
    fs.writeFileSync(fakeDocker, `#!${process.execPath}\nrequire(${JSON.stringify(fakeJs)});\n`, { mode: 0o755 });
  }
  const state = path.join(root, 'state.json');
  fs.writeFileSync(state, JSON.stringify(FIXTURE));
  const log = path.join(root, 'docker.log');
  fs.writeFileSync(log, '');
  const envLog = path.join(root, 'docker-env.log');
  fs.writeFileSync(envLog, '');

  // With no docker on PATH the cleanup looks in Program Files, where the desktop app puts docker.exe. Pointed at an
  // empty folder here, so it can't reach a real docker.exe on this machine.
  const programFiles = path.join(root, 'Program Files');
  fs.mkdirSync(programFiles);

  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (
      !['PATH', 'APPDATA', 'LOCALAPPDATA', 'DOCKER_HOST', 'DOCKER_CONTEXT', 'PROGRAMW6432', 'PROGRAMFILES', 'PROGRAMFILES(X86)'].includes(
        key.toUpperCase(),
      )
    )
      env[key] = value;
  }
  env.PATH = (process.platform === 'win32' ? [bin, systemDir] : [bin]).join(path.delimiter);
  env.DOCKER_HOST = 'tcp://127.0.0.1:9';
  env.ProgramW6432 = programFiles;
  env.ProgramFiles = programFiles;
  // A 32-bit shell on Windows takes ProgramFiles from this one.
  env['ProgramFiles(x86)'] = programFiles;
  // Where the Scoop uninstaller looks for the Hub's engine record, and for the desktop app. Not this machine's.
  env.APPDATA = path.join(root, 'Roaming');
  env.LOCALAPPDATA = path.join(root, 'Local');
  env.SANDBOX_ROOT = root;
  env.FAKE_DOCKER_PATH = fakeDocker;
  env.FAKE_DOCKER_STATE = state;
  env.FAKE_DOCKER_LOG = log;
  env.FAKE_DOCKER_ENV_LOG = envLog;
  env.FAKE_DOCKER_STOPPED_FILE = path.join(root, 'engine-stopped');
  env.FAKE_APP_LOG = path.join(root, 'app.log');
  return { root, env: { ...env, ...extraEnv }, log, envLog, state, programFiles };
}

/** Where the desktop app installs docker.exe for the Docker engine in WSL, as Docker Desktop does. */
const desktopDockerBin = (sandbox: Sandbox) => path.join(sandbox.programFiles, 'Docker', 'Docker', 'resources', 'bin');

/** Takes the fake docker off PATH and puts it in `dir`, or nowhere when `dir` is null. */
function moveFakeDocker(sandbox: Sandbox, dir: string | null) {
  const fake = sandbox.env.FAKE_DOCKER_PATH as string;
  if (dir === null) {
    fs.rmSync(fake);
    return;
  }
  fs.mkdirSync(dir, { recursive: true });
  const moved = path.join(dir, path.basename(fake));
  fs.renameSync(fake, moved);
  sandbox.env.FAKE_DOCKER_PATH = moved;
}

/** Where the setup installs the desktop app unless someone chose another folder. */
const defaultAppDir = (sandbox: Sandbox) => path.join(sandbox.env.LOCALAPPDATA as string, 'Companion Hub');

/** A stand-in for the installed desktop app. Windows can't run its uninstaller, which is a script. */
function plantApp(sandbox: Sandbox, dir = defaultAppDir(sandbox)): string {
  const fakeJs = path.join(sandbox.root, 'fake-app-uninstaller.cjs');
  fs.writeFileSync(fakeJs, FAKE_APP_UNINSTALLER_JS);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'companion-hub.exe'), '');
  fs.writeFileSync(path.join(dir, 'uninstall.exe'), `#!${process.execPath}\nrequire(${JSON.stringify(fakeJs)});\n`, { mode: 0o755 });
  return dir;
}

/** Each time the stand-in's uninstaller ran. */
const appRuns = (sandbox: Sandbox) => {
  const log = sandbox.env.FAKE_APP_LOG as string;
  if (!fs.existsSync(log)) return [];
  return fs
    .readFileSync(log, 'utf-8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as { uninstaller: string; args: string[]; marker: boolean; dockerCallsBefore: string[] });
};

/**
 * A PowerShell script that refuses to run unless every docker the cleanup could find is the fake (on PATH, or in the
 * sandbox's Program Files when PATH has none), optionally defines the cleanup script's functions (and nothing else
 * from it), then runs `body`.
 */
function harness(body: string, { importFunctions }: { importFunctions: boolean }): string {
  return [
    'param([string]$CleanupScript, [switch]$DryRun, [switch]$DeleteAppData, [switch]$CheckEngine)',
    "$ErrorActionPreference = 'Continue'",
    // An empty SANDBOX_ROOT would let any folder pass the StartsWith check below.
    "if (-not $env:SANDBOX_ROOT) { throw 'SANDBOX_ROOT is not set; refusing to run the cleanup' }",
    // pwsh 7.3+ on Windows passes arguments to a .cmd file with the old rules, even in its default mode, and to
    // docker.exe with the standard ones. The fake is a .cmd file, so ask for what the real docker gets.
    "$PSNativeCommandArgumentPassing = 'Standard'",
    "foreach ($name in 'ProgramW6432', 'ProgramFiles', 'LOCALAPPDATA') {",
    '  $dir = [Environment]::GetEnvironmentVariable($name)',
    '  if (-not $dir -or -not $dir.StartsWith($env:SANDBOX_ROOT, [StringComparison]::OrdinalIgnoreCase)) {',
    '    throw "$name is outside the sandbox; refusing to run the cleanup"',
    '  }',
    '}',
    '$harnessDocker = Get-Command docker -ErrorAction SilentlyContinue',
    "if ($harnessDocker -and $harnessDocker.Source -ne $env:FAKE_DOCKER_PATH) { throw 'docker is not the fake; refusing to run the cleanup' }",
    ...(importFunctions
      ? [
          '$ast = [System.Management.Automation.Language.Parser]::ParseFile($CleanupScript, [ref]$null, [ref]$null)',
          'foreach ($fn in $ast.FindAll({ param($node) $node -is [System.Management.Automation.Language.FunctionDefinitionAst] }, $false)) {',
          '  . ([scriptblock]::Create($fn.Extent.Text))',
          '}',
        ]
      : []),
    body,
  ].join('\n');
}

function runPowerShell(shell: string, sandbox: Sandbox, script: string, args: string[] = [], exitCode = 0) {
  const file = path.join(sandbox.root, `harness-${randomUUID()}.ps1`);
  fs.writeFileSync(file, script);
  const policy = process.platform === 'win32' ? ['-ExecutionPolicy', 'Bypass'] : [];
  const result = spawnSync(shell, ['-NoProfile', '-NonInteractive', ...policy, '-File', file, '-CleanupScript', PS_SCRIPT_PATH, ...args], {
    encoding: 'utf-8',
    env: sandbox.env,
    timeout: PS_TIMEOUT,
  });
  expect(result.error, String(result.error)).toBeUndefined();
  expect(result.status, result.stderr).toBe(exitCode);
  return result;
}

const dockerCalls = (sandbox: Sandbox) =>
  fs
    .readFileSync(sandbox.log, 'utf-8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as string[]);

const isRemoval = ([command, sub]: string[]) => command === 'rm' || (['network', 'volume', 'image'].includes(command ?? '') && sub === 'rm');
const removals = (sandbox: Sandbox) =>
  dockerCalls(sandbox)
    .filter(isRemoval)
    .map((args) => args.join(' '));

/** What each `docker stop` named, in the order of the calls. */
const stops = (sandbox: Sandbox) =>
  dockerCalls(sandbox)
    .filter(([command]) => command === 'stop')
    .map(([, ...targets]) => targets.sort());

const engineAfter = (sandbox: Sandbox) => JSON.parse(fs.readFileSync(sandbox.state, 'utf-8')) as FakeEngine;
const names = (items: { name: string }[]) => items.map((item) => item.name).sort();

const DOCKER_BLOCK = () => extractBlock(read(PS_SCRIPT), '# BEGIN docker cleanup', '# END docker cleanup');

// The NSIS uninstaller passes -DeleteAppData when "Delete the application data" is ticked.
describeEachShell('uninstall-cleanup.ps1 Docker cleanup with -DeleteAppData under %s', (_name, shell) => {
  let calls: string[][];
  let removed: string[];
  let removedArgs: string[][];
  let left: FakeEngine;
  let dryRunRemoved: string[];
  let dryRunOutput: string;

  beforeAll(() => {
    const sandbox = makeSandbox();
    runPowerShell(shell, sandbox, harness(DOCKER_BLOCK(), { importFunctions: true }), ['-DeleteAppData']);
    calls = dockerCalls(sandbox);
    removedArgs = calls.filter(isRemoval);
    removed = removedArgs.map((args) => args.join(' '));
    left = engineAfter(sandbox);

    const drySandbox = makeSandbox();
    const dry = runPowerShell(shell, drySandbox, harness(DOCKER_BLOCK(), { importFunctions: true }), ['-DryRun', '-DeleteAppData']);
    dryRunRemoved = removals(drySandbox);
    dryRunOutput = dry.stdout;
  }, 2 * PS_TIMEOUT);

  it("finds each marketplace app's compose project and removes its database container with its anonymous volumes", () => {
    expect(removed).toContain('rm -f -v a99000000002');
  });

  it("removes each app project's network, volume and images", () => {
    expect(removed).toEqual(
      expect.arrayContaining([
        'network rm wordpress_ci-marketplace_network',
        'volume rm wordpress_ci-marketplace_data-mariadb',
        'image rm -f sha256:mariadb',
        'image rm -f sha256:wordpress',
      ]),
    );
  });

  it("removes the Hub's containers with their anonymous volumes", () => {
    for (const name of ['ci-hub', 'ci-hub-db', 'ci-hub-queue', 'traefik', 'cloudflared']) {
      expect(removed).toContain(`rm -f -v ${name}`);
    }
    expect(removed.filter((call) => call.startsWith('rm ') && !call.startsWith('rm -f -v '))).toEqual([]);
  });

  it("removes every network and volume labelled with the Hub's compose project, and the Hub volume without a label", () => {
    expect(removed).toEqual(
      expect.arrayContaining([
        'network rm ci-hub_edge',
        'network rm ci-hub_internal',
        'network rm ci-hub_network',
        'network rm ci-os-hub_network',
        'volume rm ci_hub_pgdata',
        'volume rm hub_tailscale_state',
        'volume rm ci-os-hub_ci_hub_pgdata',
      ]),
    );
  });

  it("keeps a volume whose name only contains a Hub volume's, such as a database backup", () => {
    expect(removed.filter((call) => LOOKALIKE_VOLUMES.some((name) => call === `volume rm ${name}`))).toEqual([]);
    expect(names(left.volumes)).toEqual(expect.arrayContaining(LOOKALIKE_VOLUMES));
  });

  it('leaves a compose project the Hub did not create, and unlabelled anonymous volumes, alone', () => {
    expect(removedArgs.filter((args) => args.some((arg) => NOT_THE_HUBS.includes(arg))).map((args) => args.join(' '))).toEqual([]);
  });

  it('passes a name to docker as one argument, so a name with a command in it removes nothing else', () => {
    expect(removedArgs).toContainEqual(['volume', 'rm', ODD_VOLUME]);
    expect(names(left.volumes)).toContain('myproject_pgdata');
  });

  it('removes an app network once the ci-hub container that was attached to it is gone', () => {
    expect(names(left.networks)).not.toContain('wordpress_ci-marketplace_network');
  });

  it('removes the anonymous volume Compose carried over into a recreated container, which rm -v keeps', () => {
    expect(removed).toContain(`volume rm ${RABBITMQ_VOLUME}`);
    expect(names(left.volumes)).not.toContain(RABBITMQ_VOLUME);
  });

  it("removes the queue's volume an earlier install left, and looks at unused anonymous volumes only", () => {
    expect(removed).toContain(`volume rm ${OLD_QUEUE_VOLUME}`);
    expect(dryRunOutput).toContain(`[cleanup][DRYRUN] Would run: docker volume rm ${OLD_QUEUE_VOLUME}`);
    const looks = calls.filter(([command]) => command === 'run');
    expect(looks).toHaveLength(1);
    expect(looks[0]?.filter((arg) => arg.endsWith(':ro')).map((arg) => arg.split(':')[0])).toEqual([OLD_QUEUE_VOLUME, ORPHANED_VOLUME]);
    expect(looks[0]).toEqual(expect.arrayContaining(['--rm', '--pull', 'never', '--network', 'none']));
  });

  it(
    'keeps unused anonymous volumes it has no image to look into, and says so',
    () => {
      const sandbox = makeSandbox({ FAKE_DOCKER_NO_QUEUE_IMAGE: '1' });
      const output = runPowerShell(shell, sandbox, harness(DOCKER_BLOCK(), { importFunctions: true }), ['-DeleteAppData']).stdout;
      expect(output).toContain('[cleanup][INFO] Could not check 2 unused anonymous volume(s) for old Hub queue data; they stay');
      expect(names(engineAfter(sandbox).volumes)).toEqual(expect.arrayContaining([OLD_QUEUE_VOLUME, ORPHANED_VOLUME]));
    },
    PS_TIMEOUT,
  );

  it('leaves nothing of the Hub or WordPress in the engine, and everything else as it was', () => {
    expect(names(left.containers)).toEqual(['devdb']);
    expect(names(left.networks)).toEqual(['bridge', 'host', 'myproject_default', 'none', INJECTED_NETWORK].sort());
    expect(names(left.volumes)).toEqual([ORPHANED_VOLUME, 'myproject_pgdata', ...LOOKALIKE_VOLUMES].sort());
  });

  it('skips a labelled network whose name is not a plain Docker name', () => {
    expect(removedArgs.filter(([command, , name]) => command === 'network' && name === INJECTED_NETWORK)).toEqual([]);
    expect(names(left.networks)).toContain(INJECTED_NETWORK);
  });

  it('stops nothing first, as the data goes too', () => {
    expect(calls.filter(([command]) => command === 'stop')).toEqual([]);
    expect(dryRunOutput).not.toContain('docker stop');
  });

  it('with -DryRun lists the removals and runs none of them', () => {
    expect(dryRunRemoved).toEqual([]);
    expect(dryRunOutput).toContain('[cleanup][DRYRUN] Would run: docker rm -f -v a99000000002');
    expect(dryRunOutput).toContain('[cleanup][DRYRUN] Would run: docker volume rm wordpress_ci-marketplace_data-mariadb');
    expect(dryRunOutput).toContain('[cleanup][DRYRUN] Would run: docker network rm ci-hub_edge');
    expect(dryRunOutput).toContain(`[cleanup][DRYRUN] Would run: docker volume rm ${RABBITMQ_VOLUME}`);
  });
});

const HUB = 'c0ffee000001';
const DATABASE_QUEUE_AND_APPS = ['a99000000001', 'a99000000002', 'c0ffee000002', 'c0ffee000003', 'c0ffee000004', 'c0ffee000005'];

/**
 * What an uninstall that keeps the data does before it removes a container. `docker rm -f` alone killed the databases
 * in the middle of their work, and the next install starts with their data. uninstall-cleanup.ps1 and Scoop's
 * uninstaller are two scripts, and both must pass these tests. `run` runs one in a sandbox and returns what it prints.
 */
function itShutsDownBeforeItRemoves(run: (sandbox: Sandbox) => string) {
  let output: string;
  let calls: string[][];
  let stopped: string[][];
  let left: FakeEngine;

  beforeAll(() => {
    const sandbox = makeSandbox();
    output = run(sandbox);
    calls = dockerCalls(sandbox);
    stopped = stops(sandbox);
    left = engineAfter(sandbox);
  }, PS_TIMEOUT);

  // The calls name nothing but containers: a time limit would replace the one each container was created with.
  it('shuts the Hub down first, then its database, its queue and the apps in one call, and kills nothing', () => {
    expect(stopped).toEqual([[HUB], DATABASE_QUEUE_AND_APPS]);
    expect(left.killed).toBeUndefined();
  });

  it('says that it can take a few minutes', () => {
    expect(output).toMatch(/stopping .* can take a few minutes/i);
  });

  it('looks for what else runs only once the Hub, which can start an app, is down', () => {
    const hubDown = calls.findIndex(([command]) => command === 'stop');
    expect(hubDown).toBeGreaterThanOrEqual(0);
    const asksForTheHub = (call: string[]) => call.some((arg) => arg.startsWith('label=com.docker.compose.service='));
    expect(calls.slice(0, hubDown).filter((call) => call[0] === 'ps' && !asksForTheHub(call))).toEqual([]);
  });

  // Then the Hub's service and the apps' only label were called ci-os-hub.
  it.each(['ci-hub', 'ci-os-hub'])(
    'does the same for a Hub and apps from before the rename, in the compose project %s',
    (project) => {
      const sandbox = makeSandbox();
      const containers = FIXTURE.containers.map(({ labels: { 'ci-hub.managed': _, ...labels }, ...container }) => ({
        ...container,
        labels: {
          ...labels,
          ...(labels['com.docker.compose.project'] === 'ci-hub' && { 'com.docker.compose.project': project }),
          ...(container.id === HUB && { 'com.docker.compose.service': 'ci-os-hub' }),
        },
      }));
      fs.writeFileSync(sandbox.state, JSON.stringify({ ...FIXTURE, containers }));
      run(sandbox);
      expect(stops(sandbox)).toEqual([[HUB], DATABASE_QUEUE_AND_APPS]);
      expect(engineAfter(sandbox).killed).toBeUndefined();
    },
    PS_TIMEOUT,
  );

  it(
    "stops a container that is only on one of the Hub's networks, as that is removed, and none that the removal skips",
    () => {
      const sandbox = makeSandbox();
      const other = { image: 'sha256:other', labels: {}, networks: ['bridge'] };
      const helpers = ['ci_hub_network', 'ci-hub_network', 'ci_os_hub_network', 'ci-os-hub_network'].map((network, i) => ({
        ...other,
        id: `d0000000000${i}`,
        name: `helper-${i}`,
        networks: [network],
      }));
      // Compose allows no such project name.
      const skipped = { ...other, id: 'd00000000009', name: 'skipped', labels: { ...managed, 'com.docker.compose.project': 'x;y' } };
      fs.writeFileSync(sandbox.state, JSON.stringify({ ...FIXTURE, containers: [...FIXTURE.containers, ...helpers, skipped] }));
      run(sandbox);
      expect(stops(sandbox)).toEqual([[HUB], [...DATABASE_QUEUE_AND_APPS, ...helpers.map((helper) => helper.id)]]);
      const after = engineAfter(sandbox);
      expect(after.killed).toBeUndefined();
      expect(names(after.containers)).toEqual(['devdb', 'skipped']);
    },
    PS_TIMEOUT,
  );

  // Its database lacks the label that apps are found by. In the tests above the Hub's own container, which has that label,
  // leads to the database too.
  it(
    "stops what is left of a Hub whose own container is gone, in today's compose project and in the old one",
    () => {
      const sandbox = makeSandbox();
      const databases = ['ci-hub', 'ci-os-hub'].map((project, i) => ({
        id: `e0000000000${i}`,
        name: `${project}-db`,
        image: 'sha256:postgres',
        labels: { 'com.docker.compose.project': project },
        networks: [`${project}_internal`],
      }));
      fs.writeFileSync(sandbox.state, JSON.stringify({ ...FIXTURE, containers: databases }));
      run(sandbox);
      expect(stops(sandbox)).toEqual([databases.map((database) => database.id)]);
      const after = engineAfter(sandbox);
      expect(after.killed).toBeUndefined();
      expect(after.containers).toEqual([]);
    },
    PS_TIMEOUT,
  );

  it.each(['ci-hub', 'ci-hub-db'])(
    'goes on when %s does not stop, and removes it like the rest',
    (container) => {
      const sandbox = makeSandbox({ FAKE_DOCKER_WONT_STOP: container });
      run(sandbox);
      // It asks each container once: one that doesn't stop would take its whole stop time again.
      expect(stops(sandbox)).toEqual([[HUB], DATABASE_QUEUE_AND_APPS]);
      const after = engineAfter(sandbox);
      expect(after.killed).toEqual([container]);
      expect(names(after.containers)).toEqual(['devdb']);
    },
    PS_TIMEOUT,
  );

  it.each([
    { down: 'the Hub', isDown: (name: string) => name === 'ci-hub', stopped: [DATABASE_QUEUE_AND_APPS] },
    { down: 'everything', isDown: (name: string) => name !== 'devdb', stopped: [] },
  ])(
    'stops only what still runs when $down is down already',
    ({ isDown, stopped }) => {
      const sandbox = makeSandbox();
      const containers = FIXTURE.containers.map((container) => ({ ...container, exited: isDown(container.name) }));
      fs.writeFileSync(sandbox.state, JSON.stringify({ ...FIXTURE, containers }));
      expect(run(sandbox).match(/stopping/gi) ?? []).toHaveLength(stopped.length);
      expect(stops(sandbox)).toEqual(stopped);
      expect(names(engineAfter(sandbox).containers)).toEqual(['devdb']);
    },
    PS_TIMEOUT,
  );
}

// Without -DeleteAppData, as when the box is left unticked (the default, and what a silent or passive uninstall, the
// .msi and Chocolatey get), the uninstall keeps every volume, so a reinstall finds the Hub's database and the apps'
// data where they were.
describeEachShell('uninstall-cleanup.ps1 Docker cleanup that keeps the data under %s', (_name, shell) => {
  const clean = (sandbox: Sandbox, args: string[] = []) =>
    runPowerShell(shell, sandbox, harness(DOCKER_BLOCK(), { importFunctions: true }), args).stdout;
  let removed: string[];
  let left: FakeEngine;
  let dryRunOutput: string;
  let dryRunLeft: FakeEngine;

  beforeAll(() => {
    const sandbox = makeSandbox();
    clean(sandbox);
    removed = removals(sandbox);
    left = engineAfter(sandbox);

    const drySandbox = makeSandbox();
    dryRunOutput = clean(drySandbox, ['-DryRun']);
    dryRunLeft = engineAfter(drySandbox);
  }, 2 * PS_TIMEOUT);

  itShutsDownBeforeItRemoves((sandbox) => clean(sandbox));

  it("removes the Hub's and the apps' containers, without their anonymous volumes", () => {
    for (const container of ['a99000000001', 'a99000000002', 'ci-hub', 'ci-hub-db', 'ci-hub-queue', 'traefik', 'cloudflared']) {
      expect(removed).toContain(`rm -f ${container}`);
    }
    expect(removed.filter((call) => call.startsWith('rm -f -v'))).toEqual([]);
  });

  it("removes the Hub's and the apps' networks and images", () => {
    expect(removed).toEqual(
      expect.arrayContaining([
        'network rm ci-hub_edge',
        'network rm ci-hub_internal',
        'network rm ci-hub_network',
        'network rm wordpress_ci-marketplace_network',
        `network rm ${LINK_NETWORK}`,
        'image rm -f sha256:hub',
        'image rm -f sha256:postgres',
        'image rm -f sha256:mariadb',
        'image rm -f sha256:wordpress',
      ]),
    );
    expect(names(left.containers)).toEqual(['devdb']);
    expect(names(left.networks)).toEqual(['bridge', 'host', 'myproject_default', 'none', INJECTED_NETWORK].sort());
  });

  it("keeps every volume: the Hub's database and VPN state, the apps' data and the anonymous ones", () => {
    expect(removed.filter((call) => call.startsWith('volume rm'))).toEqual([]);
    expect(names(left.volumes)).toEqual(names(FIXTURE.volumes));
  });

  it('with -DryRun lists what it would stop and remove, but no volume, and does neither', () => {
    const wouldStop = [...dryRunOutput.matchAll(/Would run: docker stop (.*)/g)].map((match) => match[1]?.split(' ').sort());
    expect(wouldStop).toEqual([[HUB], DATABASE_QUEUE_AND_APPS]);
    expect(dryRunOutput).toContain('[cleanup][DRYRUN] Would run: docker rm -f a99000000002');
    expect(dryRunOutput).not.toContain('docker volume rm');
    expect(dryRunLeft).toEqual(FIXTURE);
  });
});

// The cleanup found the apps through their containers only. Stopping an app removes them, and so does an uninstall
// that keeps the data, so -DeleteAppData left the volumes of every such app behind.
const volumeOf = (project: string): FakeResource => ({ name: `${project}_data`, labels: { 'com.docker.compose.project': project } });
/** Apps with no container left, each recorded in a data folder below. */
const IDLE_APPS = ['kanban_ci-marketplace', 'myapp__user', 'notes_ci-marketplace', 'wiki_ci-marketplace'];
/** The person's own project, running under the name an app of the Hub would have. */
const SAME_NAME = 'shared_ci-marketplace';
const ENGINE_WITH_IDLE_APPS: FakeEngine = {
  ...FIXTURE,
  containers: [
    ...FIXTURE.containers,
    { id: 'b55000000002', name: 'shared-web-1', image: 'sha256:web', labels: { 'com.docker.compose.project': SAME_NAME }, networks: [] },
  ],
  volumes: [
    ...FIXTURE.volumes,
    ...IDLE_APPS.map(volumeOf),
    volumeOf(SAME_NAME),
    // Another project whose name only starts with an app's, and a volume that only its name ties to one.
    volumeOf('kanban_ci-marketplace-staging'),
    { name: 'kanban_ci-marketplace_backup', labels: {} },
  ],
};

/** Makes the folders the Hub keeps for apps, apps/<store>/<app> and app-data/<store>/<app>, in a data folder. */
function plantRecords(dataDir: string, records: string[]) {
  for (const record of records) fs.mkdirSync(path.join(dataDir, record), { recursive: true });
}

describeEachShell('uninstall-cleanup.ps1 Docker cleanup of apps with no containers under %s', (_name, shell) => {
  const clean = (args: string[]) => {
    const sandbox = makeSandbox();
    fs.writeFileSync(sandbox.state, JSON.stringify(ENGINE_WITH_IDLE_APPS));
    const own = path.join(sandbox.root, 'me', 'companion-hub');
    const others = path.join(sandbox.root, 'someone-else', 'companion-hub');
    plantRecords(own, [
      // Installed, then stopped.
      'apps/ci-marketplace/kanban',
      'app-data/ci-marketplace/kanban',
      // A custom app.
      'apps/_user/myapp',
      // Removed from the Hub with its data kept.
      'app-data/ci-marketplace/notes',
      // Running, so its containers name it too.
      'apps/ci-marketplace/wordpress',
      'apps/ci-marketplace/shared',
    ]);
    plantRecords(others, ['apps/ci-marketplace/wiki']);
    // The script sets $hubDataDirs above the Docker block, one for each profile. The last one has no Hub.
    const dirs = [own, others, path.join(sandbox.root, 'nobody', 'companion-hub')].map((dir) => `'${dir}'`).join(', ');
    const body = `$hubDataDirs = @(${dirs})\n${DOCKER_BLOCK()}`;
    const output = runPowerShell(shell, sandbox, harness(body, { importFunctions: true }), args).stdout;
    return { output, removed: removals(sandbox), left: engineAfter(sandbox) };
  };

  let purge: ReturnType<typeof clean>;
  beforeAll(() => {
    purge = clean(['-DeleteAppData']);
  }, PS_TIMEOUT);

  it('removes the volumes of a stopped app, a custom app, an app removed with its data kept and another profile’s app', () => {
    for (const project of IDLE_APPS) expect(purge.removed).toContain(`volume rm ${project}_data`);
    expect(purge.removed.filter((call) => call === 'volume rm wordpress_ci-marketplace_data-mariadb')).toHaveLength(1);
  });

  it('keeps the volumes of a project that has containers the Hub did not label, and says so', () => {
    expect(purge.removed).not.toContain(`volume rm ${SAME_NAME}_data`);
    expect(purge.output).toContain(`[cleanup][INFO] Keeping the volumes of ${SAME_NAME}: its containers are not the Hub's`);
  });

  it('removes no other volume', () => {
    expect(names(purge.left.volumes)).toEqual(
      [
        ORPHANED_VOLUME,
        'myproject_pgdata',
        ...LOOKALIKE_VOLUMES,
        `${SAME_NAME}_data`,
        'kanban_ci-marketplace-staging_data',
        'kanban_ci-marketplace_backup',
      ].sort(),
    );
  });

  it(
    'keeps every volume without -DeleteAppData',
    () => {
      const kept = clean([]);
      expect(kept.removed.filter((call) => call.startsWith('volume rm'))).toEqual([]);
      expect(names(kept.left.volumes)).toEqual(names(ENGINE_WITH_IDLE_APPS.volumes));
    },
    PS_TIMEOUT,
  );

  it(
    'with -DryRun lists them and removes none',
    () => {
      const dry = clean(['-DryRun', '-DeleteAppData']);
      for (const project of IDLE_APPS) expect(dry.output).toContain(`[cleanup][DRYRUN] Would run: docker volume rm ${project}_data`);
      expect(dry.output).not.toContain(`docker volume rm ${SAME_NAME}_data`);
      // WordPress still has its containers here, as nothing is removed. It is the Hub's all the same.
      expect(dry.output).not.toContain('Keeping the volumes of wordpress_ci-marketplace');
      expect(dry.left).toEqual(ENGINE_WITH_IDLE_APPS);
    },
    PS_TIMEOUT,
  );
});

// Linux only: there GetFolderPath follows HOME and the XDG variables, so the whole script stays in the sandbox. On
// Windows it would clean this computer's own profile.
describe.skipIf(process.platform !== 'linux').each(SHELLS)('uninstall-cleanup.ps1 run as a whole under %s', (_name, shell) => {
  it(
    'learns which apps were installed from the data folder before -DeleteAppData removes it',
    () => {
      const sandbox = makeSandbox();
      const home = path.join(sandbox.root, 'home');
      const config = path.join(home, '.config');
      const data = path.join(home, '.local', 'share');
      fs.mkdirSync(data, { recursive: true });
      const hubData = path.join(config, 'companion-hub');
      plantRecords(hubData, ['apps/ci-marketplace/kanban']);
      const engine: FakeEngine = { containers: [], networks: [], volumes: [volumeOf('kanban_ci-marketplace'), volumeOf('myproject')] };
      fs.writeFileSync(sandbox.state, JSON.stringify(engine));
      Object.assign(sandbox.env, { HOME: home, XDG_CONFIG_HOME: config, XDG_DATA_HOME: data });
      const body = [
        "foreach ($kind in 'ApplicationData', 'LocalApplicationData') {",
        '  if (-not [Environment]::GetFolderPath($kind).StartsWith($env:SANDBOX_ROOT)) { throw "$kind is outside the sandbox" }',
        '}',
        '& $CleanupScript -DeleteAppData',
      ].join('\n');
      runPowerShell(shell, sandbox, harness(body, { importFunctions: false }));
      expect(names(engineAfter(sandbox).volumes)).toEqual(['myproject_data']);
      expect(fs.existsSync(hubData)).toBe(false);
    },
    PS_TIMEOUT,
  );
});

// The desktop app's Docker engine in WSL comes with a docker.exe in Docker Desktop's folder, which nothing puts on
// PATH. The cleanup found no docker, skipped the Docker part and left the Hub and every app running.
describeEachShell('uninstall-cleanup.ps1 Docker cleanup with docker only in the desktop app folder under %s', (_name, shell) => {
  let bin: string;
  let output: string;
  let removed: string[];
  let left: FakeEngine;
  let noDockerOutput: string;
  let noDockerCalls: string[][];
  let onPathOutput: string;
  let onPathRemoved: string[];

  beforeAll(() => {
    const sandbox = makeSandbox();
    bin = desktopDockerBin(sandbox);
    moveFakeDocker(sandbox, bin);
    output = runPowerShell(shell, sandbox, harness(DOCKER_BLOCK(), { importFunctions: true })).stdout;
    removed = removals(sandbox);
    left = engineAfter(sandbox);

    const empty = makeSandbox();
    moveFakeDocker(empty, null);
    // A Docker Desktop that lost docker.exe leaves its extensionless `docker` shell script, which Windows can't run.
    if (process.platform === 'win32') {
      fs.mkdirSync(desktopDockerBin(empty), { recursive: true });
      fs.writeFileSync(path.join(desktopDockerBin(empty), 'docker'), '#!/bin/sh\nexec docker.exe "$@"\n');
    }
    noDockerOutput = runPowerShell(shell, empty, harness(DOCKER_BLOCK(), { importFunctions: true })).stdout;
    noDockerCalls = dockerCalls(empty);

    const onPath = makeSandbox();
    const onPathBin = desktopDockerBin(onPath);
    fs.mkdirSync(onPathBin, { recursive: true });
    fs.copyFileSync(onPath.env.FAKE_DOCKER_PATH as string, path.join(onPathBin, path.basename(onPath.env.FAKE_DOCKER_PATH as string)));
    onPathOutput = runPowerShell(shell, onPath, harness(DOCKER_BLOCK(), { importFunctions: true })).stdout;
    onPathRemoved = removals(onPath);
  }, 3 * PS_TIMEOUT);

  it("uses the desktop app's docker and says so in the log", () => {
    expect(output).toContain(`[cleanup][INFO] docker is not on PATH; using the one in ${bin}`);
    expect(output).not.toContain('is not answering');
  });

  it('keeps using the docker on PATH when there is one', () => {
    expect(onPathOutput).not.toContain('docker is not on PATH');
    expect(onPathRemoved).toContain('rm -f ci-hub');
  });

  it("removes the Hub's and the apps' containers with it", () => {
    for (const container of ['a99000000001', 'a99000000002', 'ci-hub', 'ci-hub-db', 'ci-hub-queue', 'traefik', 'cloudflared']) {
      expect(removed).toContain(`rm -f ${container}`);
    }
    expect(names(left.containers)).toEqual(['devdb']);
  });

  it('skips the Docker part when there is no docker it can run in either place', () => {
    expect(noDockerOutput).toContain('[cleanup][INFO] Docker is not available; skipping Docker cleanup');
    expect(noDockerOutput).not.toContain('docker is not on PATH');
    expect(noDockerCalls).toEqual([]);
  });
});

// The Docker engine in WSL answers only while its distro runs. Stopped, every docker call failed behind 2>$null and
// the log read like a run that found nothing to remove.
describeEachShell('uninstall-cleanup.ps1 Docker cleanup with the engine not answering under %s', (_name, shell) => {
  it(
    'warns, naming the engine, that the Hub may remain and carries on as before',
    () => {
      const sandbox = makeSandbox({ FAKE_DOCKER_ENGINE_DOWN: '1', FAKE_DOCKER_CONTEXT: 'wsl-engine' });
      moveFakeDocker(sandbox, desktopDockerBin(sandbox));
      const output = runPowerShell(shell, sandbox, harness(DOCKER_BLOCK(), { importFunctions: true })).stdout;
      expect(output).toContain(
        "[cleanup][WARN] The Docker engine (context wsl-engine) is not answering; the Hub's and the apps' containers may remain",
      );
      expect(output).not.toContain('Docker is not available');
      const calls = dockerCalls(sandbox);
      expect(calls[0]).toEqual(['version']);
      // It doesn't ask what runs, as there is nothing it could stop.
      expect(calls.filter(([command, flag]) => command === 'stop' || (command === 'ps' && flag !== '-a'))).toEqual([]);
      // The rest of the run is unchanged: it still asks for the apps and removes the networks older installs used.
      expect(calls).toContainEqual(['ps', '-a', '--filter', 'label=ci-hub.managed=true', '--format', '{{.Label `com.docker.compose.project`}}']);
      expect(removals(sandbox)).toContain('network rm ci_hub_network');
      expect(engineAfter(sandbox)).toEqual(FIXTURE);
    },
    PS_TIMEOUT,
  );
});

const WSL_ENGINE = 'tcp://127.0.0.1:2376';
const DESKTOP = 'npipe:////./pipe/dockerDesktopLinuxEngine';
/** What docker's own settings say in these tests, which nothing answers on. */
const CURRENT = { DOCKER_CONTEXT: 'desktop-linux', DOCKER_TLS_VERIFY: '1', DOCKER_CERT_PATH: 'elsewhere' };
const recorded = (dockerHost: unknown) =>
  JSON.stringify({ dockerHost, kind: 'wsl-engine', contextName: 'wsl-engine', reason: '', selectedAt: 1 }, null, 2);
/** The different connection settings docker was called with. */
const settings = (sandbox: Sandbox) =>
  [...new Set(fs.readFileSync(sandbox.envLog, 'utf-8').split('\n').filter(Boolean))].map((line) => JSON.parse(line));

// Docker Desktop was docker's current context, and stopped, while the Hub ran on the engine in WSL. The cleanup asked
// the current context, removed nothing and deleted the Hub's files. The next install found the old database.
describeEachShell('uninstall-cleanup.ps1 Docker cleanup on the engine the Hub recorded under %s', (_name, shell) => {
  /** A sandbox where only `answers` is a running engine, with `record` as the Hub's docker-engine.json. */
  const withRecord = (record: string | null, answers: string) => {
    const sandbox = makeSandbox({ ...CURRENT, FAKE_DOCKER_ONLY_HOST: answers });
    const state = path.join(sandbox.root, 'companion-hub', 'state');
    fs.mkdirSync(state, { recursive: true });
    if (record !== null) fs.writeFileSync(path.join(state, 'docker-engine.json'), record);
    return sandbox;
  };
  // The script sets $hubDataDir above the Docker block, from the profile's real AppData.
  const body = () => `$hubDataDir = Join-Path $env:SANDBOX_ROOT 'companion-hub'\n${DOCKER_BLOCK()}`;
  const clean = (sandbox: Sandbox, args: string[], exitCode = 0) =>
    runPowerShell(shell, sandbox, harness(body(), { importFunctions: true }), args, exitCode).stdout;

  it(
    "removes the Hub and its data from the WSL engine, with its client certificate, while docker's current context is another",
    () => {
      const sandbox = withRecord(recorded(WSL_ENGINE), WSL_ENGINE);
      const output = clean(sandbox, ['-DeleteAppData']);
      expect(output).toContain(`[cleanup][INFO] Using the Docker engine the Hub ran on: ${WSL_ENGINE}`);
      expect(output).not.toContain('is not answering');
      expect(names(engineAfter(sandbox).containers)).toEqual(['devdb']);
      expect(names(engineAfter(sandbox).volumes)).not.toContain('ci_hub_pgdata');
      // Every call, not only the first. DOCKER_CONTEXT is gone: docker refuses to run with both set to different engines.
      expect(settings(sandbox)).toEqual([
        { DOCKER_HOST: WSL_ENGINE, DOCKER_TLS_VERIFY: '1', DOCKER_CERT_PATH: path.join(os.homedir(), '.docker', 'companionhub-wsl') },
      ]);
    },
    PS_TIMEOUT,
  );

  it(
    'uses another recorded engine without the TLS settings docker had',
    () => {
      const sandbox = withRecord(recorded(DESKTOP), DESKTOP);
      clean(sandbox, []);
      expect(names(engineAfter(sandbox).containers)).toEqual(['devdb']);
      expect(settings(sandbox)).toEqual([{ DOCKER_HOST: DESKTOP }]);
    },
    PS_TIMEOUT,
  );

  it.each([
    ['is missing', null, false],
    ['is not JSON', '{"dockerHost": "tcp://127', true],
    ['names no engine', recorded(undefined), true],
    ['names something that is not a docker address', recorded('--tlsverify=false tcp://127.0.0.1:2376'), true],
  ])(
    "uses docker's current settings, as before, when the record %s",
    (_label, record, warns) => {
      // The sandbox's own DOCKER_HOST, standing in for the current context.
      const sandbox = withRecord(record, 'tcp://127.0.0.1:9');
      const output = clean(sandbox, []);
      expect(output.includes("names no Docker engine; using docker's current context")).toBe(warns);
      expect(output).not.toContain('Using the Docker engine the Hub ran on');
      expect(names(engineAfter(sandbox).containers)).toEqual(['devdb']);
      expect(settings(sandbox)).toEqual([{ DOCKER_HOST: 'tcp://127.0.0.1:9', ...CURRENT }]);
    },
    PS_TIMEOUT,
  );

  it(
    'says which recorded engine does not answer',
    () => {
      const sandbox = withRecord(recorded(WSL_ENGINE), DESKTOP);
      expect(clean(sandbox, ['-DeleteAppData'])).toContain(
        `[cleanup][WARN] The Docker engine the Hub ran on (${WSL_ENGINE}) is not answering; the Hub's and the apps' containers may remain`,
      );
      expect(engineAfter(sandbox)).toEqual(FIXTURE);
    },
    PS_TIMEOUT,
  );

  // What the NSIS hook asks before anything is deleted. Exit code 3 is what makes it prompt.
  it.each([
    ['0 when the recorded engine answers', recorded(WSL_ENGINE), WSL_ENGINE, 0, [['version']]],
    ['3 when it does not', recorded(WSL_ENGINE), DESKTOP, 3, [['version']]],
    ['0 when the Hub recorded none', null, DESKTOP, 0, []],
  ])(
    'with -CheckEngine removes nothing and exits %s',
    (_label, record, answers, exitCode, calls) => {
      const sandbox = withRecord(record, answers);
      clean(sandbox, ['-CheckEngine', '-DeleteAppData'], exitCode);
      expect(dockerCalls(sandbox)).toEqual(calls);
      expect(engineAfter(sandbox)).toEqual(FIXTURE);
    },
    PS_TIMEOUT,
  );

  it(
    'with -CheckEngine exits 3 when an engine is recorded and there is no docker to reach it with',
    () => {
      const sandbox = withRecord(recorded(WSL_ENGINE), WSL_ENGINE);
      moveFakeDocker(sandbox, null);
      clean(sandbox, ['-CheckEngine'], 3);
    },
    PS_TIMEOUT,
  );
});

// The NSIS hook starts the 32-bit Windows PowerShell, where Windows sets ProgramFiles to Program Files (x86). Only
// ProgramW6432 names the folder the desktop app puts docker.exe in. A 64-bit shell gets ProgramFiles set to
// ProgramW6432 whatever its parent passes, so only the 32-bit one can tell the two apart.
const wow64PowerShell = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'SysWOW64', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
describe.skipIf(process.platform !== 'win32' || !fs.existsSync(wow64PowerShell))('uninstall-cleanup.ps1 under 32-bit Windows PowerShell', () => {
  it(
    'uses the docker in the 64-bit Program Files over one in Program Files (x86)',
    () => {
      const sandbox = makeSandbox();
      const bin = desktopDockerBin(sandbox);
      moveFakeDocker(sandbox, bin);
      const x86 = path.join(sandbox.root, 'Program Files (x86)');
      const x86Bin = path.join(x86, 'Docker', 'Docker', 'resources', 'bin');
      fs.mkdirSync(x86Bin, { recursive: true });
      const fake = sandbox.env.FAKE_DOCKER_PATH as string;
      fs.copyFileSync(fake, path.join(x86Bin, path.basename(fake)));
      sandbox.env['ProgramFiles(x86)'] = x86;

      const output = runPowerShell(wow64PowerShell, sandbox, harness(DOCKER_BLOCK(), { importFunctions: true })).stdout;
      expect(output).toContain(`[cleanup][INFO] docker is not on PATH; using the one in ${bin}`);
      expect(removals(sandbox)).toContain('rm -f ci-hub');
    },
    PS_TIMEOUT,
  );
});

describeEachShell('uninstall-cleanup.ps1 user PATH entry under %s', (_name, shell) => {
  const HUB_BIN = 'C:\\Users\\u\\AppData\\Local\\Companion Hub\\bin';
  const UNCHANGED = '<unchanged>';

  it(
    'drops the Hub CLI folder from a PATH value and keeps every other entry as written',
    () => {
      const cases: [string, string][] = [
        [
          `${HUB_BIN};%USERPROFILE%\\AppData\\Local\\Microsoft\\WindowsApps;C:\\Tools`,
          '%USERPROFILE%\\AppData\\Local\\Microsoft\\WindowsApps;C:\\Tools',
        ],
        ['C:\\Tools;c:\\users\\u\\appdata\\local\\companion hub\\bin\\;C:\\Other', 'C:\\Tools;C:\\Other'],
        ['%HUB_TEST_LOCALAPPDATA%\\Companion Hub\\bin;C:\\Tools', 'C:\\Tools'],
        ['C:\\Users\\u\\AppData\\Local\\Companion Hub\\binaries;C:\\Tools', UNCHANGED],
        ['C:\\Tools;C:\\Other', UNCHANGED],
      ];
      const sandbox = makeSandbox({ HUB_TEST_LOCALAPPDATA: 'C:\\Users\\u\\AppData\\Local' });
      const casesFile = path.join(sandbox.root, 'cases.txt');
      fs.writeFileSync(casesFile, cases.map(([value]) => value).join('\n'));
      const body = [
        `foreach ($value in (Get-Content -LiteralPath '${casesFile}')) {`,
        `  $updated = Remove-PathListEntry $value '${HUB_BIN}'`,
        `  if ($null -eq $updated) { 'result=${UNCHANGED}' } else { "result=$updated" }`,
        '}',
      ].join('\n');
      const result = runPowerShell(shell, sandbox, harness(body, { importFunctions: true }));
      const results = result.stdout
        .split(/\r?\n/)
        .filter((line) => line.startsWith('result='))
        .map((line) => line.slice('result='.length));
      expect(results).toEqual(cases.map(([, expected]) => expected));
    },
    PS_TIMEOUT,
  );

  describe.skipIf(process.platform !== 'win32')('in the registry', () => {
    function runAgainstTempKey(args: string[]) {
      const keyName = `Software\\CompanionHubUninstallTest-${randomUUID()}`;
      const body = [
        `$name = '${keyName}'`,
        '$key = [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey($name)',
        'try {',
        `  $key.SetValue('Path', '%USERPROFILE%\\AppData\\Local\\Microsoft\\WindowsApps;${HUB_BIN};C:\\Tools', [Microsoft.Win32.RegistryValueKind]::ExpandString)`,
        '  $key.Close()',
        `  $changed = Remove-UserPathEntry '${HUB_BIN}' $name`,
        '  $key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey($name)',
        '  "changed=$changed"',
        `  "kind=$($key.GetValueKind('Path'))"`,
        `  "value=$($key.GetValue('Path', $null, [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames))"`,
        '} finally {',
        '  $key.Close()',
        '  [Microsoft.Win32.Registry]::CurrentUser.DeleteSubKeyTree($name, $false)',
        '}',
      ].join('\n');
      const result = runPowerShell(shell, makeSandbox(), harness(body, { importFunctions: true }), args);
      const field = (name: string) =>
        result.stdout
          .split(/\r?\n/)
          .find((line) => line.startsWith(`${name}=`))
          ?.slice(name.length + 1);
      return { changed: field('changed'), kind: field('kind'), value: field('value') };
    }

    it(
      'removes the entry and keeps the value expandable, with %USERPROFILE% entries unexpanded',
      () => {
        expect(runAgainstTempKey([])).toEqual({
          changed: 'True',
          kind: 'ExpandString',
          value: '%USERPROFILE%\\AppData\\Local\\Microsoft\\WindowsApps;C:\\Tools',
        });
      },
      PS_TIMEOUT,
    );

    it(
      'with -DryRun leaves the value as it was',
      () => {
        expect(runAgainstTempKey(['-DryRun'])).toEqual({
          changed: 'False',
          kind: 'ExpandString',
          value: `%USERPROFILE%\\AppData\\Local\\Microsoft\\WindowsApps;${HUB_BIN};C:\\Tools`,
        });
      },
      PS_TIMEOUT,
    );
  });
});

describeEachShell('uninstall-cleanup.ps1 -DryRun on files under %s', (_name, shell) => {
  it(
    'lists the data folder and tunnel files it would remove and deletes none of them',
    () => {
      const sandbox = makeSandbox();
      const appData = path.join(sandbox.root, 'appdata');
      const hubData = path.join(appData, 'companion-hub');
      const tunnel = path.join(appData, 'tunnel');
      fs.mkdirSync(path.join(hubData, 'state'), { recursive: true });
      fs.writeFileSync(path.join(hubData, 'state', 'settings.json'), '{}');
      fs.mkdirSync(path.join(tunnel, 'certs'), { recursive: true });
      fs.writeFileSync(path.join(tunnel, 'token'), Buffer.from(JSON.stringify({ a: 'account', t: 'tunnel', s: 'secret' })).toString('base64'));
      fs.writeFileSync(path.join(tunnel, 'registration.json'), JSON.stringify({ tunnelId: 'tunnel' }));

      const body = [`Remove-IfExists '${hubData}'`, `Remove-HubTunnelFiles '${tunnel}'`].join('\n');
      const result = runPowerShell(shell, sandbox, harness(body, { importFunctions: true }), ['-DryRun']);

      expect(fs.readdirSync(path.join(hubData, 'state'))).toEqual(['settings.json']);
      expect(fs.readdirSync(tunnel).sort()).toEqual(['certs', 'registration.json', 'token']);
      expect(result.stdout).toContain(`[cleanup][DRYRUN] Would remove ${hubData}`);
      expect(result.stdout).toContain(`[cleanup][DRYRUN] Would remove ${path.join(tunnel, 'token')}`);
      expect(result.stdout).toContain(`[cleanup][DRYRUN] Would remove ${path.join(tunnel, 'registration.json')}`);
    },
    PS_TIMEOUT,
  );
});

describeEachShell('uninstall-cleanup.ps1 user files under %s', (_name, shell) => {
  // One user's AppData in a sandbox: the Hub's data folder and tunnel token, the desktop app's own folders, the CLI
  // folder the app puts on the PATH, the WSL engine's logon script, and a folder of another program.
  function userFilesLeft(args: string[]): Record<string, boolean> {
    const sandbox = makeSandbox();
    const roaming = path.join(sandbox.root, 'Roaming');
    const local = path.join(sandbox.root, 'Local');
    const startup = path.join(roaming, 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup');
    const files: Record<string, string> = {
      hubEnv: path.join(roaming, 'companion-hub', '.env'),
      hubSettings: path.join(roaming, 'companion-hub', 'state', 'settings.json'),
      desktopSettings: path.join(roaming, 'computer.ci.app.hub', 'settings.json'),
      webview: path.join(local, 'computer.ci.app.hub', 'EBWebView', 'Local State'),
      tunnelToken: path.join(roaming, 'tunnel', 'token'),
      cli: path.join(local, 'Companion Hub', 'bin', 'cihub.exe'),
      logonScript: path.join(startup, 'CompanionHub-WSL-Docker.vbs'),
      otherProgram: path.join(roaming, 'other-program', 'settings.json'),
    };
    for (const file of Object.values(files)) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, 'x');
    }
    fs.writeFileSync(
      path.join(roaming, 'tunnel', 'token'),
      Buffer.from(JSON.stringify({ a: 'account', t: 'tunnel', s: 'secret' })).toString('base64'),
    );
    runPowerShell(shell, sandbox, harness(`Remove-HubUserFiles '${roaming}' '${local}' '${startup}'`, { importFunctions: true }), args);
    return Object.fromEntries(Object.entries(files).map(([key, file]) => [key, fs.existsSync(file)]));
  }

  it(
    'keeps the data folders and the tunnel token, and removes the CLI folder and the logon script, without -DeleteAppData',
    () => {
      expect(userFilesLeft([])).toEqual({
        hubEnv: true,
        hubSettings: true,
        desktopSettings: true,
        webview: true,
        tunnelToken: true,
        cli: false,
        logonScript: false,
        otherProgram: true,
      });
    },
    PS_TIMEOUT,
  );

  it(
    'removes the data folders and the tunnel token too with -DeleteAppData',
    () => {
      expect(userFilesLeft(['-DeleteAppData'])).toEqual({
        hubEnv: false,
        hubSettings: false,
        desktopSettings: false,
        webview: false,
        tunnelToken: false,
        cli: false,
        logonScript: false,
        otherProgram: true,
      });
    },
    PS_TIMEOUT,
  );
});

// One item that couldn't be deleted kept all of %APPDATA%\companion-hub, and the log didn't say which or why. Only
// Windows refuses to delete a file that is open.
describe.skipIf(process.platform !== 'win32').each(SHELLS)('uninstall-cleanup.ps1 data folder with a file in use under %s', (_name, shell) => {
  const plant = () => {
    const sandbox = makeSandbox();
    const roaming = path.join(sandbox.root, 'Roaming');
    const data = path.join(roaming, 'companion-hub');
    const outside = path.join(sandbox.root, 'outside');
    for (const dir of [path.join(data, '.docker'), path.join(data, 'state'), outside]) fs.mkdirSync(dir, { recursive: true });
    for (const file of [path.join(data, '.env'), path.join(data, '.docker', 'held'), path.join(data, 'state', 'settings.json')]) {
      fs.writeFileSync(file, 'x');
    }
    fs.writeFileSync(path.join(outside, 'keep.txt'), 'x');
    fs.symlinkSync(outside, path.join(data, 'state', 'link'), 'junction');
    const clean = `Remove-HubUserFiles '${roaming}' '${path.join(sandbox.root, 'Local')}' '${path.join(sandbox.root, 'Startup')}'`;
    const hold = `$held = [IO.File]::Open('${path.join(data, '.docker', 'held')}', 'Open', 'Read', 'None')`;
    return { sandbox, data, outside, clean, hold };
  };
  const run = (sandbox: Sandbox, lines: string[]) =>
    runPowerShell(shell, sandbox, harness(lines.join('\n'), { importFunctions: true }), ['-DeleteAppData']).stdout;

  it(
    'deletes everything else, names the file and why it stayed, and waits for it only once',
    () => {
      const { sandbox, data, outside, clean, hold } = plant();
      const output = run(sandbox, [
        hold,
        clean,
        '$watch = [Diagnostics.Stopwatch]::StartNew()',
        clean,
        'Write-Output "second pass $($watch.ElapsedMilliseconds)"',
      ]);
      expect((fs.readdirSync(data, { recursive: true }) as string[]).sort()).toEqual(['.docker', path.join('.docker', 'held')]);
      expect(fs.readdirSync(outside)).toEqual(['keep.txt']);
      // The reason is Windows' own sentence, in the PC's language.
      expect(output).toContain(`[cleanup][WARN] Failed to remove ${data} (${path.join(data, '.docker', 'held')}: `);
      expect(output).not.toContain(`Removed ${data}`);
      // Two names on the list are this folder's, so a second wait would take 8 seconds.
      expect(Number(/second pass (\d+)/.exec(output)?.[1])).toBeLessThan(3000);
    },
    PS_TIMEOUT,
  );

  it(
    'deletes the folder once the file is let go of',
    () => {
      const { sandbox, data, outside, clean, hold } = plant();
      const release =
        '$null = [powershell]::Create().AddScript({ param($h) Start-Sleep -Milliseconds 1500; $h.Dispose() }).AddArgument($held).BeginInvoke()';
      const output = run(sandbox, [hold, release, clean]);
      expect(fs.existsSync(data)).toBe(false);
      expect(fs.readdirSync(outside)).toEqual(['keep.txt']);
      expect(output).toContain(`[cleanup][INFO] Removed ${data}`);
      expect(output).not.toContain('[WARN]');
    },
    PS_TIMEOUT,
  );
});

// The WSL engine setup adds this inbound rule so the Hub can reach the desktop app's update listener.
const UPDATE_LISTENER_RULE = 'CompanionHub-UpdateListener-WSL';

describeEachShell('uninstall-cleanup.ps1 update listener firewall rule under %s', (_name, shell) => {
  // Stand-ins for the NetSecurity cmdlets, holding the Hub's rule and one of another program.
  const firewall = (call: string) =>
    [
      `$script:rules = @('${UPDATE_LISTENER_RULE}', 'Other program')`,
      'function Get-NetFirewallRule { [CmdletBinding()] param([string]$Name) if ($script:rules -contains $Name) { [pscustomobject]@{ Name = $Name } } }',
      'function Remove-NetFirewallRule { [CmdletBinding()] param([string]$Name) $script:rules = @($script:rules | Where-Object { $_ -ne $Name }) }',
      call,
      '"left=$($script:rules -join \',\')"',
    ].join('\n');
  const left = (stdout: string) =>
    stdout
      .split(/\r?\n/)
      .find((line) => line.startsWith('left='))
      ?.slice('left='.length);
  const removeRule = () => harness(firewall('Remove-UpdateListenerFirewallRule'), { importFunctions: true });

  it(
    "removes the setup's rule and leaves other rules alone",
    () => {
      const result = runPowerShell(shell, makeSandbox(), removeRule());
      expect(left(result.stdout)).toBe('Other program');
      expect(result.stdout).toContain(`[cleanup][INFO] Removed the firewall rule ${UPDATE_LISTENER_RULE}`);
    },
    PS_TIMEOUT,
  );

  it(
    'with -DryRun only says it would remove the rule',
    () => {
      const result = runPowerShell(shell, makeSandbox(), removeRule(), ['-DryRun']);
      expect(left(result.stdout)).toBe(`${UPDATE_LISTENER_RULE},Other program`);
      expect(result.stdout).toContain(`[cleanup][DRYRUN] Would remove the firewall rule ${UPDATE_LISTENER_RULE}`);
    },
    PS_TIMEOUT,
  );
});

// What the desktop app and its logon script leave running to keep the WSL engine's distro up. An older app started its
// one in the install folder, which Windows then didn't delete.
describeEachShell('uninstall-cleanup.ps1 WSL keepalives under %s', (_name, shell) => {
  const KEEPALIVE = '-d Ubuntu -u root -- sleep infinity';
  /** Runs the function with stand-ins for the process cmdlets, and returns the ids it stopped. */
  function stopped(dockerHost: string | null, options: { args?: string[]; env?: Record<string, string>; containers?: boolean } = {}) {
    const sandbox = makeSandbox(options.env);
    if (!options.containers) fs.writeFileSync(sandbox.state, JSON.stringify({ ...FIXTURE, containers: [] }));
    const processes = [
      [1, 'same', `"wsl.exe" ${KEEPALIVE}`],
      [2, 'same', `"C:\\Program Files\\WindowsApps\\WSL\\wsl.exe" ${KEEPALIVE}`],
      [3, 'same', 'wsl.exe -d Ubuntu-24.04 -u root -- sleep infinity'],
      // Not the Hub's: a shell, another distro, another user, a longer command, and another person's session.
      [4, 'same', '"wsl.exe" -d Ubuntu'],
      [5, 'same', '"wsl.exe" -d Debian -u root -- sleep infinity'],
      [6, 'same', '"wsl.exe" -d Ubuntu -u me -- sleep infinity'],
      [7, 'same', '"wsl.exe" -d Ubuntu -u root -- sleep infinity; make'],
      [8, 'other', `"wsl.exe" ${KEEPALIVE}`],
    ] as const;
    const body = [
      `$hubDockerHost = ${dockerHost === null ? '$null' : `'${dockerHost}'`}`,
      '$session = (Get-Process -Id $PID).SessionId',
      '$script:fakes = @(',
      ...processes.map(
        ([id, session, command]) =>
          `  [pscustomobject]@{ ProcessId = ${id}; SessionId = $session${session === 'other' ? ' + 1' : ''}; CommandLine = '${command}' }`,
      ),
      ')',
      'function Get-CimInstance { [CmdletBinding()] param($ClassName, $Filter) $script:fakes }',
      'function Stop-Process { [CmdletBinding()] param($Id, [switch]$Force) "stopped=$Id" }',
      'function Wait-Process { [CmdletBinding()] param($Id, $Timeout) }',
      'Stop-WslKeepalive',
    ].join('\n');
    const { stdout } = runPowerShell(shell, sandbox, harness(body, { importFunctions: true }), options.args);
    return { ids: [...stdout.matchAll(/stopped=(\d+)/g)].map((match) => Number(match[1])), stdout };
  }

  it(
    "stops the Hub's own once nothing runs on the WSL engine",
    () => {
      const { ids, stdout } = stopped(WSL_ENGINE);
      expect(ids).toEqual([1, 2, 3]);
      expect(stdout).toContain("[cleanup][INFO] Stopped what kept the Docker engine's WSL distro running");
    },
    PS_TIMEOUT,
  );

  it(
    'leaves them while other containers run there, or when Docker does not answer',
    () => {
      const busy = stopped(WSL_ENGINE, { containers: true });
      expect(busy.ids).toEqual([]);
      expect(busy.stdout).toContain('[cleanup][INFO] Other containers run on Docker in WSL');
      const down = stopped(WSL_ENGINE, { env: { FAKE_DOCKER_ENGINE_DOWN: '1' } });
      expect(down.ids).toEqual([]);
      expect(down.stdout).toContain('[cleanup][WARN] Docker in WSL is not answering');
    },
    PS_TIMEOUT,
  );

  it(
    'leaves them when the Hub ran on another engine, or on one it did not record',
    () => {
      expect(stopped(DESKTOP).ids).toEqual([]);
      expect(stopped(null).ids).toEqual([]);
    },
    PS_TIMEOUT,
  );

  it(
    'with -DryRun only says it would stop them',
    () => {
      const { ids, stdout } = stopped(WSL_ENGINE, { args: ['-DryRun'] });
      expect(ids).toEqual([]);
      expect(stdout).toContain("[cleanup][DRYRUN] Would stop what keeps the Docker engine's WSL distro running");
    },
    PS_TIMEOUT,
  );
});

describeEachShell('Scoop uninstaller under %s', (_name, shell) => {
  // The publish copy carries the same script; the generator test below checks that.
  const scoopUninstaller = () => (JSON.parse(read(SCOOP_MANIFEST)) as { uninstaller: { script: string[] } }).uninstaller.script.join('\n');

  /** The call Scoop makes: it runs the script in the user's own shell, in a scope of its own. */
  const invokeUninstaller = (sandbox: Sandbox) => {
    const file = path.join(sandbox.root, 'scoop-uninstaller.ps1');
    fs.writeFileSync(file, scoopUninstaller());
    return `Invoke-Command ([scriptblock]::Create([IO.File]::ReadAllText('${file}')))`;
  };
  /**
   * Stands in for the registry, where the script looks up the desktop app's folder. This machine's stays out of reach:
   * an app found there would be uninstalled.
   */
  const REGISTRY = [
    'function Get-ItemProperty {',
    '  [CmdletBinding()] param([string]$LiteralPath)',
    "  if ($LiteralPath -ne 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\Companion Hub' -or -not $env:FAKE_INSTALL_LOCATION) {",
    '    throw "Cannot find path $LiteralPath because it does not exist."',
    '  }',
    // The setup writes the folder in quotes.
    `  [pscustomobject]@{ InstallLocation = '"' + $env:FAKE_INSTALL_LOCATION + '"' }`,
    '}',
  ];
  const runInShell = (sandbox: Sandbox, ...lines: string[]) =>
    runPowerShell(shell, sandbox, harness([...REGISTRY, ...lines].join('\n'), { importFunctions: false })).stdout;

  itShutsDownBeforeItRemoves((sandbox) => runInShell(sandbox, invokeUninstaller(sandbox)));

  // `scoop update` runs the installed version's uninstaller too, and the apps keep running through it.
  it(
    'stops and removes nothing during a Scoop update',
    () => {
      const sandbox = makeSandbox();
      const app = plantApp(sandbox);
      const update = path.join(sandbox.root, 'scoop-update.ps1');
      fs.writeFileSync(update, invokeUninstaller(sandbox));
      expect(runInShell(sandbox, `& '${update}'`)).toContain('Companion Hub: keeping its containers during a Scoop update.');
      expect(dockerCalls(sandbox)).toEqual([]);
      expect(appRuns(sandbox)).toEqual([]);
      expect(fs.readdirSync(app).sort()).toEqual(['companion-hub.exe', 'uninstall.exe']);
    },
    PS_TIMEOUT,
  );

  // The setup that Scoop runs installs the desktop app outside Scoop's folder, and only the app's own uninstaller
  // removes it. An open app starts a Hub that it finds down, so the app goes before anything is stopped.
  describe.skipIf(process.platform === 'win32')('with the desktop app installed', () => {
    const uninstall = (sandbox: Sandbox, ...before: string[]) => runInShell(sandbox, ...before, invokeUninstaller(sandbox));

    it(
      'runs its uninstaller silently and in place before anything is stopped, then removes what that leaves',
      () => {
        const sandbox = makeSandbox();
        const app = plantApp(sandbox);
        const output = uninstall(sandbox);
        // `_?=` runs it in place, so it can be waited for. NSIS wants it last and unquoted: the stand-in gets the
        // command line split at the space, which a quoted path would not be. No /DELETEAPPDATA, so the data stays.
        const [upToTheSpace, rest] = app.split(' ');
        expect(appRuns(sandbox).map((run) => run.args)).toEqual([['/S', `_?=${upToTheSpace}`, rest]]);
        expect(appRuns(sandbox)[0]?.dockerCallsBefore).toEqual(['version']);
        expect(output).toContain('Companion Hub: uninstalling the desktop app');
        expect(fs.existsSync(app)).toBe(false);
        // The stand-in leaves every container, so all are still there for the script to stop and remove.
        expect(stops(sandbox)).toEqual([[HUB], DATABASE_QUEUE_AND_APPS]);
        expect(names(engineAfter(sandbox).containers)).toEqual(['devdb']);
      },
      PS_TIMEOUT,
    );

    it(
      "takes the folder from the app's uninstall entry, and keeps that folder when something else is in it",
      () => {
        const sandbox = makeSandbox();
        const inDefaultFolder = plantApp(sandbox);
        const chosen = plantApp(sandbox, path.join(sandbox.root, 'Chosen Folder'));
        fs.writeFileSync(path.join(chosen, 'notes.txt'), 'mine');
        sandbox.env.FAKE_INSTALL_LOCATION = chosen;
        uninstall(sandbox);
        expect(appRuns(sandbox).map((run) => run.uninstaller)).toEqual([path.join(chosen, 'uninstall.exe')]);
        expect(fs.readdirSync(chosen)).toEqual(['notes.txt']);
        expect(fs.readdirSync(inDefaultFolder).sort()).toEqual(['companion-hub.exe', 'uninstall.exe']);
      },
      PS_TIMEOUT,
    );

    it(
      'removes a marker a setup left, with which the uninstaller run in place keeps the containers',
      () => {
        const sandbox = makeSandbox();
        fs.writeFileSync(path.join(plantApp(sandbox), '.ci-hub-replacing'), '0.3.26');
        uninstall(sandbox);
        expect(appRuns(sandbox).map((run) => run.marker)).toEqual([false]);
      },
      PS_TIMEOUT,
    );

    it(
      'keeps the uninstaller when it fails, says so, and still removes the containers',
      () => {
        const sandbox = makeSandbox({ FAKE_APP_EXIT: '2' });
        const app = plantApp(sandbox);
        expect(uninstall(sandbox)).toContain(
          'Companion Hub: the desktop app was not uninstalled (exit code 2). Uninstall Companion Hub in Windows Settings.',
        );
        expect(fs.readdirSync(app).sort()).toEqual(['companion-hub.exe', 'uninstall.exe']);
        expect(names(engineAfter(sandbox).containers)).toEqual(['devdb']);
      },
      PS_TIMEOUT,
    );

    it(
      'goes on when the uninstaller cannot be started, also in a shell that is set to stop at an error',
      () => {
        const sandbox = makeSandbox();
        const app = plantApp(sandbox);
        fs.chmodSync(path.join(app, 'uninstall.exe'), 0o644);
        const output = uninstall(sandbox, "$ErrorActionPreference = 'Stop'", '$PSNativeCommandUseErrorActionPreference = $true');
        expect(output).toMatch(/the desktop app was not uninstalled \(.+\)\. Uninstall Companion Hub in Windows Settings\./);
        expect(fs.existsSync(path.join(app, 'uninstall.exe'))).toBe(true);
        expect(names(engineAfter(sandbox).containers)).toEqual(['devdb']);
      },
      PS_TIMEOUT,
    );

    it(
      'runs the uninstaller on a PC without docker too',
      () => {
        const sandbox = makeSandbox();
        const app = plantApp(sandbox);
        moveFakeDocker(sandbox, null);
        uninstall(sandbox);
        expect(appRuns(sandbox)).toHaveLength(1);
        expect(fs.existsSync(app)).toBe(false);
      },
      PS_TIMEOUT,
    );

    // The app's uninstaller stops what keeps the engine's WSL distro running once nothing runs on it, so that engine
    // can be gone when the script looks for leftovers. That must not read as containers left behind.
    it.each([
      { engine: 'stops as the app goes', env: { FAKE_APP_STOPS_ENGINE: '1' }, warns: false },
      { engine: 'was not answering before that', env: { FAKE_DOCKER_ENGINE_DOWN: '1' }, warns: true },
    ])(
      'says that containers may remain only when the engine did not answer before the app went: it $engine',
      ({ env, warns }) => {
        const sandbox = makeSandbox(env);
        plantApp(sandbox);
        const output = uninstall(sandbox);
        expect(appRuns(sandbox)).toHaveLength(1);
        expect(output.includes('containers may remain')).toBe(warns);
      },
      PS_TIMEOUT,
    );
  });

  it(
    'says so when there is no uninstaller of the desktop app, and removes the containers',
    () => {
      const sandbox = makeSandbox();
      expect(runInShell(sandbox, invokeUninstaller(sandbox))).toContain(
        `Companion Hub: found no uninstaller of the desktop app in ${defaultAppDir(sandbox)}`,
      );
      expect(names(engineAfter(sandbox).containers)).toEqual(['devdb']);
    },
    PS_TIMEOUT,
  );

  // In such a shell a docker call that fails ends the script, and Scoop's uninstall with it: Windows PowerShell 5.1 goes
  // by the error message, and PowerShell 7 by the exit code once the second setting is on.
  it(
    'goes on when a container does not stop in a shell that is set to stop at an error',
    () => {
      const sandbox = makeSandbox({ FAKE_DOCKER_WONT_STOP: 'ci-hub-db' });
      const strict = ["$ErrorActionPreference = 'Stop'", '$PSNativeCommandUseErrorActionPreference = $true'];
      expect(runInShell(sandbox, ...strict, invokeUninstaller(sandbox), '"after=$ErrorActionPreference"')).toContain('after=Stop');
      const after = engineAfter(sandbox);
      expect(after.killed).toEqual(['ci-hub-db']);
      expect(names(after.containers)).toEqual(['devdb']);
    },
    PS_TIMEOUT,
  );

  it(
    "removes every marketplace app's containers and networks and keeps all volumes and images",
    () => {
      const sandbox = makeSandbox();
      runInShell(sandbox, invokeUninstaller(sandbox));
      const removed = removals(sandbox);
      expect(removed).toContain('rm -f a99000000002');
      // The app network goes once the ci-hub container attached to it is gone, and so do ci-hub_edge, ci-hub_internal
      // and the network that links two apps.
      expect(names(engineAfter(sandbox).networks)).toEqual(['bridge', 'host', 'myproject_default', 'none', INJECTED_NETWORK].sort());
      // `scoop update` runs this uninstaller too, so it must never touch data or images.
      expect(removed.filter((call) => call.startsWith('volume rm') || call.startsWith('image rm'))).toEqual([]);
      expect(names(engineAfter(sandbox).volumes)).toEqual(names(FIXTURE.volumes));
      expect(removed.filter((call) => NOT_THE_HUBS.some((name) => call.includes(name)))).toEqual([]);
    },
    PS_TIMEOUT,
  );

  /** Runs the uninstaller in the user's own shell, as Scoop does, and says what docker's settings are afterwards. */
  const runWithRecord = (record: string | null, answers: string) => {
    const sandbox = makeSandbox({ ...CURRENT, FAKE_DOCKER_ONLY_HOST: answers });
    const state = path.join(sandbox.root, 'Roaming', 'companion-hub', 'state');
    fs.mkdirSync(state, { recursive: true });
    if (record !== null) fs.writeFileSync(path.join(state, 'docker-engine.json'), record);
    const after = '"after=$env:DOCKER_HOST|$env:DOCKER_CONTEXT|$env:DOCKER_TLS_VERIFY|$env:DOCKER_CERT_PATH"';
    return { sandbox, output: runInShell(sandbox, invokeUninstaller(sandbox), after) };
  };
  const UNCHANGED = `after=tcp://127.0.0.1:9|${CURRENT.DOCKER_CONTEXT}|${CURRENT.DOCKER_TLS_VERIFY}|${CURRENT.DOCKER_CERT_PATH}`;
  const SILENT = "Companion Hub: Docker is not answering, so the Hub's and the apps' containers may remain.";

  it.each([
    [
      'the engine in WSL, with its client certificate',
      WSL_ENGINE,
      { DOCKER_HOST: WSL_ENGINE, DOCKER_TLS_VERIFY: '1', DOCKER_CERT_PATH: path.join(os.homedir(), '.docker', 'companionhub-wsl') },
    ],
    ['another engine, without the TLS settings docker had', DESKTOP, { DOCKER_HOST: DESKTOP }],
  ])(
    'cleans the engine the Hub recorded and gives the shell its docker settings back: %s',
    (_label, engine, used) => {
      const { sandbox, output } = runWithRecord(recorded(engine), engine);
      expect(names(engineAfter(sandbox).containers)).toEqual(['devdb']);
      expect(settings(sandbox)).toEqual([used]);
      expect(output).toContain(UNCHANGED);
      expect(output).not.toContain(SILENT);
    },
    PS_TIMEOUT,
  );

  it.each([
    ['is missing', null],
    ['is not JSON', '{"dockerHost": "tcp://127'],
    ['names something that is not a docker address', recorded('--tlsverify=false tcp://127.0.0.1:2376')],
  ])(
    "uses docker's current settings when the record %s",
    (_label, record) => {
      const { sandbox, output } = runWithRecord(record, 'tcp://127.0.0.1:9');
      expect(names(engineAfter(sandbox).containers)).toEqual(['devdb']);
      expect(settings(sandbox)).toEqual([{ DOCKER_HOST: 'tcp://127.0.0.1:9', ...CURRENT }]);
      expect(output).toContain(UNCHANGED);
    },
    PS_TIMEOUT,
  );

  it(
    'says so when the recorded engine does not answer, and stops nothing',
    () => {
      const { sandbox, output } = runWithRecord(recorded(WSL_ENGINE), DESKTOP);
      expect(output).toContain(SILENT);
      expect(output).toContain(UNCHANGED);
      // It doesn't ask what runs either, as there is nothing it could stop.
      expect(dockerCalls(sandbox).filter(([command, flag]) => command === 'stop' || (command === 'ps' && flag !== '-a'))).toEqual([]);
      expect(engineAfter(sandbox)).toEqual(FIXTURE);
    },
    PS_TIMEOUT,
  );

  // The desktop app's docker.exe for the engine in WSL, which nothing puts on PATH. Scoop runs only on Windows. Its
  // lookup takes only a docker with an extension, which the fake has only there.
  it.skipIf(process.platform !== 'win32')(
    "uses the desktop app's docker when none is on PATH and leaves the shell's PATH as it was",
    () => {
      const sandbox = makeSandbox();
      moveFakeDocker(sandbox, desktopDockerBin(sandbox));
      const output = runInShell(
        sandbox,
        '$before = $env:PATH',
        invokeUninstaller(sandbox),
        '"path-unchanged=$($env:PATH -eq $before)"',
        '"docker-after=$([bool](Get-Command docker -ErrorAction SilentlyContinue))"',
      );
      expect(stops(sandbox)).toEqual([[HUB], DATABASE_QUEUE_AND_APPS]);
      expect(removals(sandbox)).toEqual(expect.arrayContaining(['rm -f a99000000002', 'rm -f ci-hub']));
      expect(output).toContain('path-unchanged=True');
      expect(output).toContain('docker-after=False');
    },
    PS_TIMEOUT,
  );
});

describe('Windows uninstall scripts', () => {
  const ps = read(PS_SCRIPT);

  it('pass docker no Go template with a double quote in it, which Windows PowerShell 5.1 would strip', () => {
    const generator = read(MANIFEST_GENERATOR);
    const sources: [string, string][] = [
      [PS_SCRIPT, ps],
      ...SCOOP_MANIFESTS.map((file): [string, string] => [file, read(file)]),
      [`${MANIFEST_GENERATOR} (Scoop template)`, generator.slice(generator.indexOf('cat >"$SCOOP" <<JSON'), generator.indexOf('\nJSON\n'))],
    ];
    for (const [file, content] of sources) {
      const templates = [...content.matchAll(/--format\s+'([^']*)'/g)].map((match) => match[1] ?? '');
      expect(templates.length, `no --format templates found in ${file}`).toBeGreaterThan(0);
      expect(
        templates.filter((template) => template.includes('"')),
        file,
      ).toEqual([]);
    }
  });

  it('Scoop manifests carry the uninstaller the release generator writes', () => {
    const generator = read(MANIFEST_GENERATOR);
    const template = generator.slice(generator.indexOf('cat >"$SCOOP" <<JSON'), generator.indexOf('\nJSON\n'));
    const scriptLines = template.slice(template.indexOf('"script": [', template.indexOf('"uninstaller"')) + '"script": '.length);
    // The heredoc is unquoted, so bash removes the backslash before $, ` and \ when it writes the manifest.
    const unescaped = scriptLines.slice(0, scriptLines.indexOf('\n    ]') + '\n    ]'.length).replace(/\\([$`\\])/g, '$1');
    const generated = JSON.parse(unescaped) as string[];
    for (const manifest of SCOOP_MANIFESTS) {
      expect((JSON.parse(read(manifest)) as { uninstaller: { script: string[] } }).uninstaller.script, manifest).toEqual(generated);
    }
  });

  // Scoop runs `installer.script` as PowerShell, down the call chain of its install_app, so it can read
  // `$dir` and `$version` there. `$version_x64` is read as one variable, undefined, and expands to
  // nothing: the script then ran "Companion.Hub_-setup.exe", which does not exist. (`autoupdate.url`
  // is different: Scoop rewrites it by plain string replacement of `$version`, so it is left alone.)
  it('Scoop installer script names the setup exe with variables Scoop sets, in the generator and both manifests', () => {
    const generator = read(MANIFEST_GENERATOR);
    const template = generator.slice(generator.indexOf('cat >"$SCOOP" <<JSON'), generator.indexOf('\nJSON\n'));
    const line = template.split('\n').find((candidate) => candidate.trim().startsWith('"script": "&'));
    expect(line, 'installer script line in the generator').toBeDefined();
    // The heredoc is unquoted, so bash removes the backslash before $, ` and \ when it writes the manifest.
    const generated = (JSON.parse(`{${(line as string).replace(/\\([$`\\])/g, '$1')}}`) as { script: string }).script;
    expect(generated).toBe('& "$dir\\Companion.Hub_${version}_x64-setup.exe" /S');

    for (const manifest of SCOOP_MANIFESTS) {
      const script = (JSON.parse(read(manifest)) as { installer: { script: string } }).installer.script;
      expect(script, manifest).toBe(generated);
      const variables = [...script.matchAll(/\$\{?(\w+)\}?/g)].map((match) => match[1]);
      expect(variables, manifest).toEqual(['dir', 'version']);
    }
  });

  // Scoop's uninstaller finds the desktop app by the names Tauri's setup derives from these settings.
  it('Scoop looks for the desktop app where its setup puts it, and removes the marker the NSIS hook looks for', () => {
    const config = JSON.parse(read('packages/desktop/src-tauri/tauri.conf.json')) as {
      productName: string;
      bundle: { windows: { nsis: { installMode?: string } } };
    };
    // Unset is per user: HKCU, and the user's own %LOCALAPPDATA%.
    expect(config.bundle.windows.nsis.installMode ?? 'currentUser').toBe('currentUser');
    const marker = /!define CI_HUB_REPLACING_MARKER "([^"]+)"/.exec(read('packages/desktop/src-tauri/windows/installer-hooks.nsh'))?.[1];
    expect(marker).toBeDefined();
    const { uninstaller } = JSON.parse(read(SCOOP_MANIFEST)) as { uninstaller: { script: string[] } };
    const script = uninstaller.script.join('\n');
    expect(script).toContain(`CurrentVersion\\Uninstall\\${config.productName}'`);
    expect(script).toContain(`[IO.Path]::Combine($env:LOCALAPPDATA, '${config.productName}')`);
    expect(script).toContain(`'${marker}'`);
  });

  it('removes the logon script the WSL engine install writes, for the current user and every profile', () => {
    const engine = read('packages/desktop/src-tauri/src/hub_manager/installers/engine_alt.rs');
    const vbs = /Join-Path \$startup '([^']+\.vbs)'/.exec(engine)?.[1];
    expect(vbs).toBe('CompanionHub-WSL-Docker.vbs');
    expect(ps).toContain(`Remove-IfExists (Join-Path $Startup '${vbs}')`);
    expect(ps).toContain("Remove-HubUserFiles $appData $localAppData ([Environment]::GetFolderPath('Startup'))");
    expect(ps).toContain(
      "Remove-HubUserFiles (Join-Path $profilePath 'AppData\\Roaming') (Join-Path $profilePath 'AppData\\Local') (Join-Path $profilePath 'AppData\\Roaming\\Microsoft\\Windows\\Start Menu\\Programs\\Startup')",
    );
  });

  // The check itself, run by a real shell on real folders. The fake docker above only knows the answer.
  it.skipIf(spawnSync('sh', ['-c', 'grep -V']).status !== 0)(
    "finds the Hub's old queue data by both queue names, inside RabbitMQ's folder only",
    () => {
      const queues = read('packages/backend/src/modules/queue/queue.module.ts');
      for (const queue of ['repo-queue', 'app-events-queue']) expect(queues).toContain(`queueName: '${queue}'`);
      const find = /\$find = '([^']+)'/.exec(ps)?.[1] ?? '';
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ci-hub-queue-volumes-'));
      sandboxes.push(root);
      const holds: Record<string, [string, string]> = {
        hub: ['mnesia/rabbit@1', '\0repo-queue\0\x01app-events-queuew\0'],
        othersrabbit: ['mnesia/rabbit@1', '\0orders\0'],
        onename: ['mnesia/rabbit@1', '\0repo-queue\0'],
        notrabbit: ['base', 'repo-queue app-events-queue'],
      };
      for (const [name, [dir, content]] of Object.entries(holds)) {
        fs.mkdirSync(path.join(root, 'v', name, dir), { recursive: true });
        fs.writeFileSync(path.join(root, 'v', name, dir, 'data'), content);
      }
      const result = spawnSync('sh', ['-c', find.replace('/v/*', 'v/*')], { cwd: root, encoding: 'utf-8' });
      expect(result.stdout.trim(), result.stderr).toBe('hub');
    },
  );

  it('knows an app link network by the label the Hub gives it', () => {
    expect(read('packages/backend/src/modules/app-links/app-link.service.ts')).toContain("export const APP_LINK_LABEL = 'ci-hub.app-link';");
    expect(ps).toContain("'ci-hub.app-link=true'");
  });

  it('removes the firewall rule the WSL engine install adds', () => {
    const engine = read('packages/desktop/src-tauri/src/hub_manager/installers/engine_alt.rs');
    expect(/\$name = '([^']+)'/.exec(engine)?.[1]).toBe(UPDATE_LISTENER_RULE);
    expect(ps).toContain(`$name = '${UPDATE_LISTENER_RULE}'`);
    expect(ps).toMatch(/^Remove-UpdateListenerFirewallRule$/m);
  });

  it('removes the folder the desktop app adds to the user PATH', () => {
    const cliInstall = read('packages/desktop/src-tauri/src/hub_manager/cli_install.rs');
    expect(cliInstall).toContain('dirs::data_local_dir().map(|dir| dir.join("Companion Hub").join("bin"))');
    expect(ps).toContain("Remove-UserPathEntry (Join-Path $localAppData 'Companion Hub\\bin')");
  });

  it('NSIS hook closes the running app before it runs the cleanup, and not in update mode', () => {
    const hooks = read('packages/desktop/src-tauri/windows/installer-hooks.nsh');
    const macro = extractBlock(hooks, '!macro NSIS_HOOK_PREUNINSTALL', '!macroend');
    const updateGuard = macro.indexOf('StrCmp $UpdateMode "1" ci_hub_skip_cleanup');
    const markerGuard = macro.indexOf('IfFileExists "$INSTDIR\\${CI_HUB_REPLACING_MARKER}" 0 ci_hub_run_cleanup');
    const inPlaceGuard = macro.indexOf('StrCmp $EXEDIR $INSTDIR ci_hub_keep_everything');
    const closeApp = macro.indexOf('!insertmacro CheckIfAppIsRunning "$INSTDIR\\${MAINBINARYNAME}.exe" "${PRODUCTNAME}"');
    const cleanup = macro.indexOf('nsExec::ExecToLog');
    expect(updateGuard, 'update-mode guard missing').toBeGreaterThanOrEqual(0);
    expect(markerGuard, 'replacing-marker guard missing or before the update-mode guard').toBeGreaterThan(updateGuard);
    expect(inPlaceGuard, 'in-place guard missing or before the marker guard').toBeGreaterThan(markerGuard);
    expect(closeApp, 'running-app check missing or before the in-place guard').toBeGreaterThan(inPlaceGuard);
    expect(cleanup, 'cleanup runs before the running-app check').toBeGreaterThan(closeApp);
  });

  // An uninstall that keeps the data waits for the databases to shut down, for minutes when an app asks for that.
  it('both installers wait for the cleanup without a time limit', () => {
    const hooks = read('packages/desktop/src-tauri/windows/installer-hooks.nsh').replace(/^\s*;.*$/gm, '');
    const macro = extractBlock(hooks, '!macro NSIS_HOOK_PREUNINSTALL', '!macroend');
    expect(macro).toMatch(/nsExec::ExecToLog .*-File "\$0"\$1'/);
    expect(macro).not.toMatch(/\/TIMEOUT/i);
    // `ignore` waits for the script and drops its exit code. The async values don't wait.
    const msi = read('packages/desktop/src-tauri/windows/cleanup-on-uninstall.wxs');
    expect([...msi.matchAll(/<CustomAction\s[^>]*\sReturn="(\w+)"/g)].map((match) => match[1])).toEqual(['ignore', 'ignore']);
  });

  // An installer replacing a different version runs its uninstaller from the install folder (`_?=`) and leaves a
  // marker there. Only that pair keeps everything: the same version's "Uninstall Companion Hub" and scripted
  // uninstalls run in place too, without the marker. The hook clears the box's state, so the template keeps its own
  // app-data folders. The marker goes only past the template's running-app check, whose Cancel leads to a second run.
  it('NSIS hook keeps everything only when run in place by an installer that left its marker', () => {
    const hooks = read('packages/desktop/src-tauri/windows/installer-hooks.nsh');
    expect(hooks).toMatch(/^!define CI_HUB_REPLACING_MARKER "\.ci-hub-replacing"$/m);
    const macro = extractBlock(hooks, '!macro NSIS_HOOK_PREUNINSTALL', '!macroend');
    expect(macro).toContain('StrCmp "$EXEDIR\\" $INSTDIR ci_hub_keep_everything ci_hub_run_cleanup');
    const keep = macro.slice(macro.indexOf('ci_hub_keep_everything:'), macro.indexOf('ci_hub_run_cleanup:'));
    expect(keep).toMatch(/StrCpy \$DeleteAppDataCheckboxState 0\s+Goto ci_hub_skip_cleanup/);
    expect(keep).not.toContain('Delete ');
    const post = extractBlock(hooks, '!macro NSIS_HOOK_POSTUNINSTALL', '!macroend');
    expect(post).toContain('Delete "$INSTDIR\\${CI_HUB_REPLACING_MARKER}"');
  });

  // windows-installer-hooks.test.ts runs these where makensis is installed. This pins the wiring it can't see: MUI's
  // .onGUIInit calls MUI_CUSTOMFUNCTION_GUIINIT before the first page.
  it("NSIS installer holds the installed version's cleanup script from before the first page to the end", () => {
    const hooks = read('packages/desktop/src-tauri/windows/installer-hooks.nsh');
    expect(hooks).toMatch(/^!define MUI_CUSTOMFUNCTION_GUIINIT CiHubHoldPreviousCleanup$/m);
    const prefinish = extractBlock(hooks, '!macro NSIS_HOOK_PREFINISHPAGE', '!macroend');
    const hold = extractBlock(prefinish, 'Function CiHubHoldPreviousCleanup', 'FunctionEnd');
    const end = extractBlock(prefinish, 'Function .onGUIEnd', 'FunctionEnd');
    expect(hold).toContain('ReadRegStr $CiHubPreviousInstallDir SHCTX "${MANUPRODUCTKEY}" ""');
    // Only over a different version: the same version's "Uninstall Companion Hub" is a real uninstall.
    const differentVersion = hold.slice(hold.indexOf('${If} $0 != "${VERSION}"'));
    expect(hold).toMatch(/ReadRegStr \$0 SHCTX "\$\{UNINSTKEY\}" "DisplayVersion"\s+\$\{If\} \$0 != "\$\{VERSION\}"/);
    expect(differentVersion).toContain('!insertmacro CI_HUB_HOLD_CLEANUP_SCRIPTS "$CiHubPreviousInstallDir"');
    expect(differentVersion).toMatch(/FileOpen \$0 "\$CiHubPreviousInstallDir\\\$\{CI_HUB_REPLACING_MARKER\}" w/);
    expect(end).toContain('!insertmacro CI_HUB_RELEASE_CLEANUP_SCRIPTS "$CiHubPreviousInstallDir" 1');
    expect(end).toContain('Delete "$CiHubPreviousInstallDir\\${CI_HUB_REPLACING_MARKER}"');
    expect(extractBlock(hooks, '!macro NSIS_HOOK_POSTINSTALL', '!macroend')).toContain('Delete "$INSTDIR\\${CI_HUB_REPLACING_MARKER}"');
    // Both places the released hooks look for the script.
    const holdBoth = extractBlock(hooks, '!macro CI_HUB_HOLD_CLEANUP_SCRIPTS', '!macroend');
    expect(holdBoth).toContain('"${DIR}\\resources\\uninstall-cleanup.ps1"');
    expect(holdBoth).toContain('"${DIR}\\uninstall-cleanup.ps1"');
  });

  // NSIS_HOOK_PREFINISHPAGE, where those functions live, is new in the 2.13 template. An older CLI fails the build
  // ("resolving install function"); a newer one has to be checked against the hooks first.
  it('desktop builds use the one Tauri CLI version the NSIS hooks are written against', () => {
    const pinned = /Tauri CLI (\d+\.\d+\.\d+)'s/.exec(read('packages/desktop/src-tauri/windows/installer-hooks.nsh'))?.[1];
    expect(pinned).toBe('2.13.0');
    for (const workflow of ['.github/workflows/desktop-build.yml', '.github/workflows/desktop-release.yml']) {
      const versions = [...read(workflow).matchAll(/@tauri-apps\/cli@(\S+)/g)].map((match) => match[1]);
      expect(versions.length, workflow).toBeGreaterThan(0);
      expect(new Set(versions), workflow).toEqual(new Set([pinned]));
    }
  });

  // Tests can't press a button on the prompt. This pins where each one leads.
  it('NSIS hook asks about the engine before the cleanup: Retry asks again, Ignore goes on, Abort stops', () => {
    const macro = extractBlock(read('packages/desktop/src-tauri/windows/installer-hooks.nsh'), '!macro NSIS_HOOK_PREUNINSTALL', '!macroend');
    const ask = extractBlock(macro, 'ci_hub_check_engine:', 'ci_hub_engine_checked:\n');
    expect(ask).toContain('-File "$0" -CheckEngine');
    expect(ask).toMatch(/StrCmp \$1 "3" 0 ci_hub_engine_checked\s+MessageBox MB_ABORTRETRYIGNORE/);
    expect(ask).toMatch(/\/SD IDIGNORE IDRETRY ci_hub_check_engine IDIGNORE ci_hub_engine_checked\s+Abort\s+ci_hub_engine_checked:/);
    expect(macro.indexOf('ci_hub_engine_checked:\n')).toBeLessThan(macro.indexOf('-File "$0"$1'));
  });

  it('reads the engine record where the desktop app writes it, and knows the WSL engine by the same address', () => {
    const engine = read('packages/desktop/src-tauri/src/docker_engine.rs');
    expect(engine).toContain('pub const DOCKER_ENGINE_STATE_FILENAME: &str = "docker-engine.json";');
    expect(engine).toContain('pub const WSL_ENGINE_TLS_HOST: &str = "tcp://127.0.0.1:2376";');
    expect(engine).toContain('home.join(".docker").join("companionhub-wsl")');
    expect(ps).toContain("$hubDataDir = Join-Path $appData 'companion-hub'");
    expect(ps).toContain("[IO.Path]::Combine($DataDir, 'state', 'docker-engine.json')");
    expect(ps).toContain("$DockerHost.TrimEnd('/') -eq 'tcp://127.0.0.1:2376'");
  });

  it("looks for the apps' folders in every profile's data folder, under the compose project the Hub gives an app", () => {
    expect(ps).toContain("$hubDataDirs = @($hubDataDir) + @($profilePaths | ForEach-Object { Join-Path $_ 'AppData\\Roaming\\companion-hub' })");
    expect(ps).toContain('Remove-MarketplaceApps $hubDataDirs\n');
    expect(ps.indexOf('\n$hubDataDirs = ')).toBeLessThan(ps.indexOf('\n# BEGIN docker cleanup'));
    expect(read('packages/backend/src/modules/docker/docker-read.facade.ts')).toContain("return appUrn.replace(':', '_');");
  });

  it('stops the WSL keepalives after the Docker cleanup, which needs the engine up, and before it deletes the app folder', () => {
    const at = (line: string) => ps.indexOf(`\n${line}`);
    expect(at('Stop-WslKeepalive\n')).toBeGreaterThan(at('# END docker cleanup'));
    expect(at('Remove-HubUserFiles $appData')).toBeGreaterThan(at('Stop-WslKeepalive\n'));
    expect(read('packages/desktop/src-tauri/src/hub_manager/wsl.rs')).toContain('["-d", distro, "-u", "root", "--", "sleep", "infinity"]');
  });

  it('NSIS hook passes -DeleteAppData only when "Delete the application data" is ticked', () => {
    const hooks = read('packages/desktop/src-tauri/windows/installer-hooks.nsh');
    const macro = extractBlock(hooks, '!macro NSIS_HOOK_PREUNINSTALL', '!macroend');
    // The template sets the box's state on its confirm page. Silent and passive uninstalls skip that page, so the
    // state stays empty there, which counts as unticked.
    expect(macro).toMatch(/StrCpy \$1 ""\s+StrCmp \$DeleteAppDataCheckboxState "1" 0 \+2\s+StrCpy \$1 " -DeleteAppData"/);
    expect(macro).toMatch(/nsExec::ExecToLog '"\$SYSDIR\\WindowsPowerShell\\v1\.0\\powershell\.exe" [^']*-File "\$0"\$1'/);
  });
});
