/**
 * The Linux uninstall scripts remove the Hub's and the apps' anonymous volumes and networks too.
 *
 * The Hub queue's data has no named volume, so Docker makes an anonymous one. The scripts removed
 * containers with `docker rm -f` and volumes by name or label, which left that volume behind on every
 * uninstall, along with any the apps mount. Of the networks they removed only the names from before
 * the rename. An app's own stayed as well: it was removed while the ci-hub container was still on it.
 *
 * Each script runs for real in a sandbox, as in uninstall-hub-volumes.test.ts. The fake `docker` keeps an
 * engine's containers and volumes in a file, so the real engine is out of reach.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FIND_QUEUE_DATA } from '../hub-cleanup-lib';

const repoRoot = path.resolve(import.meta.dirname, '../..');
const read = (relative: string) => fs.readFileSync(path.join(repoRoot, relative), 'utf-8');

const LINUX_SCRIPTS = {
  deb: 'packages/desktop/src-tauri/linux/deb/postrm',
  rpm: 'packages/desktop/src-tauri/linux/rpm/postun',
  aur: 'distribution/aur/companion-hub-bin.install',
  snap: 'snap/hooks/remove',
  shared: 'distribution/scripts/uninstall-cleanup.sh',
} as const;

function helperBlock(file: string): string {
  const block = /[ ]*# BEGIN hub anonymous volume lists[\s\S]*# END hub docker network list/.exec(read(file).replace(/\r\n/g, '\n'))?.[0];
  if (!block) throw new Error(`no volume and network lists in ${file}`);
  return block
    .split('\n')
    .map((line) => line.trimStart())
    .join('\n');
}

const volumeName = (digit: string) => digit.repeat(64);
/** Mounted by the queue's container. */
const QUEUE = volumeName('1');
/** The queue's, from an earlier install. No container mounts it. */
const OLD_QUEUE = volumeName('2');
/** Mounted by an app's container. */
const APP = volumeName('3');
/** Mounted by a service the operator added to the Hub's project in hub-compose.yml. */
const ADDED_SERVICE = volumeName('4');
/** Not the Hub's: one no container mounts, and one another program uses. */
const UNUSED = volumeName('5');
const OTHER_PROGRAM = volumeName('6');
const APP_NAMED = 'notes_ci-marketplace_data';
/** Not the Hub's: another program's network, and one whose name only looks like the Hub's. */
const OTHER_NETWORKS = ['bridge', 'ci-hub_network_old', 'myproject_default'];

const ENGINE = {
  containers: [
    {
      id: 'c1',
      name: 'ci-hub-queue',
      project: 'ci-hub',
      service: 'ci-hub-queue',
      managed: true,
      image: 'sha256:rabbitmq',
      mounts: [QUEUE],
      networks: ['ci-hub_internal'],
    },
    {
      ...{ id: 'c0', name: 'ci-hub', project: 'ci-hub', service: 'ci-hub', managed: true, image: 'sha256:hub', mounts: [] },
      // The Hub joins every app's network.
      networks: ['ci-hub_network', 'ci-hub_edge', 'ci-hub_internal', 'ci-os-hub_network', 'notes_ci-marketplace_network'],
    },
    { id: 'c2', name: 'backup', project: 'ci-hub', service: 'backup', managed: false, image: 'sha256:backup', mounts: [ADDED_SERVICE], networks: [] },
    {
      id: 'c3',
      name: 'notes',
      project: 'notes_ci-marketplace',
      service: 'notes',
      managed: true,
      image: 'sha256:notes',
      mounts: [APP, APP_NAMED, ''],
      networks: ['notes_ci-marketplace_network', 'ci-hub_network', 'ci-hub-link_0757b5ddfee9879e'],
    },
    { id: 'c4', name: 'pg', project: '', service: '', managed: false, image: 'sha256:pg', mounts: [OTHER_PROGRAM], networks: ['myproject_default'] },
  ],
  volumes: [QUEUE, OLD_QUEUE, APP, ADDED_SERVICE, UNUSED, OTHER_PROGRAM, APP_NAMED],
  /** As Docker lists them for an installed Hub, with their labels. */
  networks: {
    'ci-hub_network': ['com.docker.compose.project=ci-hub'],
    'ci-hub_edge': ['com.docker.compose.project=ci-hub'],
    'ci-hub_internal': ['com.docker.compose.project=ci-hub'],
    'ci-os-hub_network': ['com.docker.compose.project=ci-hub'],
    // Left by an install so old that compose labelled nothing.
    ci_os_hub_network: [],
    'notes_ci-marketplace_network': ['com.docker.compose.project=notes_ci-marketplace', 'ci-hub.managed=true', 'ci-os-hub.managed=true'],
    'ci-hub-link_0757b5ddfee9879e': ['ci-hub.app-link=true'],
    ...Object.fromEntries(OTHER_NETWORKS.map((name) => [name, name === 'myproject_default' ? ['com.docker.compose.project=myproject'] : []])),
  } as Record<string, string[]>,
};

/** A container goes with `rm`, a volume only once no container mounts it, and `run` reports the Hub's queue data. */
const FAKE_DOCKER = `
const fs = require('node:fs');
const file = process.env.FAKE_ENGINE;
const engine = JSON.parse(fs.readFileSync(file, 'utf8'));
const args = process.argv.slice(2);
fs.appendFileSync(file + '.calls', JSON.stringify(args) + '\\n');
const fail = (message) => { process.stderr.write(message + '\\n'); process.exit(1); };
const print = (lines) => process.stdout.write(lines.map((line) => line + '\\n').join(''));
const filters = args.filter((arg, i) => args[i - 1] === '--filter');
const format = args[args.indexOf('--format') + 1];
const mounted = (volume) => engine.containers.some((c) => c.mounts.includes(volume));
const matches = (c) => filters.every((filter) => {
  const [, key, value] = /^(?:label=)?([^=]+)=(.*)$/.exec(filter);
  if (key === 'com.docker.compose.project') return c.project === value;
  if (key === 'com.docker.compose.service') return c.service === value;
  if (key.endsWith('.managed')) return c.managed;
  return false;
});
if (args[0] === 'ps') {
  const field = args.includes('--format') ? (format.includes('.Label') ? 'project' : format === '{{.ID}}' ? 'id' : 'name') : 'id';
  print(engine.containers.filter(matches).map((c) => c[field]));
} else if (args[0] === 'inspect') {
  const found = engine.containers.find((c) => [c.id, c.name].includes(args.at(-1)));
  if (!found) fail('No such object');
  print(format.includes('.Mounts') ? found.mounts : [found.image]);
} else if (args[0] === 'rm') {
  engine.containers = engine.containers.filter((c) => ![c.id, c.name].includes(args.at(-1)));
} else if (args[0] === 'volume' && args[1] === 'ls') {
  const label = filters.find((filter) => filter.startsWith('label='));
  const project = label && label.split('=')[2];
  print(engine.volumes.filter((v) => (project ? v.startsWith(project + '_') : !filters.includes('dangling=true') || !mounted(v))));
} else if (args[0] === 'volume' && args[1] === 'rm') {
  if (mounted(args[2])) fail('volume is in use');
  engine.volumes = engine.volumes.filter((v) => v !== args[2]);
} else if (args[0] === 'network' && args[1] === 'ls') {
  print(Object.keys(engine.networks).filter((n) => filters.every((f) => engine.networks[n].includes(f.slice('label='.length)))));
} else if (args[0] === 'network' && args[1] === 'rm') {
  if (!engine.networks[args[2]]) fail('network ' + args[2] + ' not found');
  if (engine.containers.some((c) => c.networks.includes(args[2]))) fail('network ' + args[2] + ' has active endpoints');
  delete engine.networks[args[2]];
} else if (args[0] === 'run') {
  if (process.env.FAKE_NO_QUEUE_IMAGE || args[args.indexOf('-c') - 1] !== 'sha256:rabbitmq') fail('Unable to find image locally');
  print(args.filter((arg, i) => args[i - 1] === '-v').map((mount) => mount.split(':')[0]).filter((v) => v === '${OLD_QUEUE}'));
}
// Only then: the scripts pipe a listing into removals, and a listing that wrote would undo one.
if (args.includes('rm')) fs.writeFileSync(file, JSON.stringify(engine));
`;

describe('Linux uninstall scripts list anonymous volumes and networks', () => {
  it('carry an identical helper block', () => {
    for (const [name, file] of Object.entries(LINUX_SCRIPTS)) {
      expect(helperBlock(file), `${name} helper drifted from the deb postrm copy`).toBe(helperBlock(LINUX_SCRIPTS.deb));
    }
  });

  it('know old queue data by the same check as cihub', () => {
    expect(helperBlock(LINUX_SCRIPTS.deb)).toContain(`find_queues='${FIND_QUEUE_DATA}'`);
  });
});

describe.skipIf(process.platform === 'win32')('Linux uninstall scripts in a sandbox remove anonymous volumes and networks', () => {
  let sandbox: string;
  let bin: string;

  beforeAll(() => {
    sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'ci-hub-uninstall-anonymous-'));
    bin = path.join(sandbox, 'bin');
    fs.mkdirSync(bin);
    for (const tool of ['sh', 'bash', 'awk', 'rm', 'rmdir', 'tr', 'base64', 'wc', 'grep', 'readlink', 'cat']) {
      const real = (process.env.PATH ?? '').split(path.delimiter).find((dir) => dir && fs.existsSync(path.join(dir, tool)));
      if (real) fs.symlinkSync(path.join(real, tool), path.join(bin, tool));
      else if (tool !== 'bash') throw new Error(`${tool} not found on PATH`);
    }
    const getent = `#!${path.join(bin, 'sh')}\n[ "$1" = passwd ] || exit 2\nprintf 'hubtester:x:1000:1000::%s:/bin/sh\\n' "$HOME"\n`;
    fs.writeFileSync(path.join(bin, 'getent'), getent, { mode: 0o755 });
    fs.writeFileSync(path.join(sandbox, 'docker.cjs'), FAKE_DOCKER);
    const docker = `#!${path.join(bin, 'sh')}\nexec '${process.execPath}' '${path.join(sandbox, 'docker.cjs')}' "$@"\n`;
    fs.writeFileSync(path.join(bin, 'docker'), docker, { mode: 0o755 });
  });

  afterAll(() => {
    if (sandbox) fs.rmSync(sandbox, { recursive: true, force: true });
  });

  function run(args: string[], extraEnv: Record<string, string> = {}, shell = 'sh', start: typeof ENGINE = ENGINE) {
    const home = fs.mkdtempSync(path.join(sandbox, 'home-'));
    const engineFile = path.join(sandbox, `${path.basename(home)}.json`);
    fs.writeFileSync(engineFile, JSON.stringify(start));
    const env = { PATH: bin, HOME: home, FAKE_ENGINE: engineFile, LC_ALL: 'C', ...extraEnv };
    const result = spawnSync(path.join(bin, shell), args, { cwd: home, encoding: 'utf-8', env });
    expect(result.status, result.stderr).toBe(0);
    const calls: string[][] = fs.existsSync(`${engineFile}.calls`)
      ? fs
          .readFileSync(`${engineFile}.calls`, 'utf-8')
          .split('\n')
          .filter(Boolean)
          .map((line) => JSON.parse(line))
      : [];
    const engine: typeof ENGINE = JSON.parse(fs.readFileSync(engineFile, 'utf-8'));
    return { calls, left: engine.volumes.sort(), networks: Object.keys(engine.networks).sort(), output: result.stdout + result.stderr };
  }

  const script = (name: keyof typeof LINUX_SCRIPTS) => path.join(repoRoot, LINUX_SCRIPTS[name]);
  // pacman runs the AUR install script with bash.
  const aurShell = () => (fs.existsSync(path.join(bin, 'bash')) ? 'bash' : 'sh');
  // postrm's CLI-symlink step acts on /usr/bin/cihub, which only root could change.
  const isRoot = typeof process.getuid === 'function' && process.getuid() === 0;

  const REMOVES: [string, () => ReturnType<typeof run>][] = [
    ['rpm postun on final erase', () => run([script('rpm'), '0'])],
    ['snap remove hook', () => run([script('snap')])],
    ['AUR post_remove', () => run(['-c', '. "$1" && post_remove', 'sh', script('aur')], {}, aurShell())],
    ['shared uninstall-cleanup.sh', () => run([script('shared')])],
    ...(isRoot ? [] : ([['deb postrm remove', () => run([script('deb'), 'remove'])]] as [string, () => ReturnType<typeof run>][])),
  ];

  it.each(REMOVES)("%s takes the queue's, an earlier queue's and the apps', and keeps the rest", (_name, uninstall) => {
    const { calls, left, networks } = uninstall();
    expect(left).toEqual([ADDED_SERVICE, UNUSED, OTHER_PROGRAM]);
    expect(networks).toEqual(OTHER_NETWORKS);

    // One look, read-only, at volumes no container uses, while the queue's image is still there.
    const looks = calls.filter(([command]) => command === 'run');
    expect(looks).toHaveLength(1);
    expect(looks[0].filter((_arg, i) => looks[0][i - 1] === '-v').sort()).toEqual(
      [OLD_QUEUE, ADDED_SERVICE, UNUSED].map((volume) => `${volume}:/v/${volume}:ro`),
    );
    expect(looks[0].slice(0, 6)).toEqual(['run', '--rm', '--pull', 'never', '--network', 'none']);
    const queueImageGone = calls.findIndex((call) => call.join(' ') === 'image rm -f sha256:rabbitmq');
    expect(queueImageGone).toBeGreaterThan(calls.indexOf(looks[0]));
  });

  it.skipIf(isRoot)("deb postrm purge also takes those of a service added to the Hub's project", () => {
    expect(run([script('deb'), 'purge']).left).toEqual([UNUSED, OTHER_PROGRAM]);
  });

  it("keeps a Hub network that someone else's container is on, and that container", () => {
    const stranger = {
      id: 'c9',
      name: 'stranger',
      project: '',
      service: '',
      managed: false,
      image: 'sha256:x',
      mounts: [],
      networks: ['ci-hub-link_0757b5ddfee9879e'],
    };
    const { networks, calls } = run([script('rpm'), '0'], {}, 'sh', { ...ENGINE, containers: [...ENGINE.containers, stranger] });
    expect(networks).toEqual(['bridge', 'ci-hub-link_0757b5ddfee9879e', 'ci-hub_network_old', 'myproject_default']);
    expect(calls.filter(([command]) => command === 'rm').map((call) => call.at(-1))).not.toContain('stranger');
  });

  it('an upgrade takes none', () => {
    const all = [...ENGINE.volumes].sort();
    expect(run([script('deb'), 'upgrade']).left).toEqual(all);
    expect(run([script('rpm'), '1']).left).toEqual(all);
  });

  it("keeps an earlier queue's when no image can look into it, and says so", () => {
    const { left, output } = run([script('shared')], { FAKE_NO_QUEUE_IMAGE: '1' });
    expect(left).toEqual([OLD_QUEUE, ADDED_SERVICE, UNUSED, OTHER_PROGRAM]);
    expect(output).toContain('Could not check unused anonymous volumes for old Hub queue data; they stay');
  });
});
