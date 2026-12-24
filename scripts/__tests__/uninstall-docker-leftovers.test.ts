/**
 * The Linux uninstall scripts remove the Hub's and the apps' anonymous volumes and networks too. Removing the
 * deb or rpm package keeps every volume and folder with the Hub's data, and only `apt purge` deletes them.
 *
 * The Hub queue's data has no named volume, so Docker makes an anonymous one. The scripts removed
 * containers with `docker rm -f` and volumes by name or label, which left that volume behind on every
 * uninstall, along with any the apps mount. Of the networks they removed only the names from before
 * the rename. An app's own stayed as well: it was removed while the ci-hub container was still on it.
 *
 * Each script runs for real in a sandbox, as in uninstall-hub-volumes.test.ts. The fake `docker` keeps an
 * engine's containers and volumes in a file, so the real engine is out of reach.
 */
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FIND_QUEUE_DATA } from '../hub-cleanup-lib';
import { sandboxedRemovalScript } from './package-removal-sandbox';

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

/**
 * A container goes with `rm`, a volume only once no container mounts it, and `run` reports the Hub's queue data.
 * It notes each container that `rm` took while it ran, which is a kill. FAKE_DOCKER_LEAVES names the command after
 * which the engine no longer answers. FAKE_WATCH names a file to note the content of when the first container goes.
 */
const FAKE_DOCKER = `
const fs = require('node:fs');
const file = process.env.FAKE_ENGINE;
const engine = JSON.parse(fs.readFileSync(file, 'utf8'));
const args = process.argv.slice(2);
fs.appendFileSync(file + '.calls', JSON.stringify(args) + '\\n');
const fail = (message) => { process.stderr.write(message + '\\n'); process.exit(1); };
if (process.env.FAKE_DOCKER_DOWN || engine.gone) fail('Cannot connect to the Docker daemon');
const running = (c) => !c.exited;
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
  const all = args.some((arg) => /^-(a|aq|qa)$/.test(arg));
  print(engine.containers.filter((c) => (all || running(c)) && matches(c)).map((c) => c[field]));
} else if (args[0] === 'stop') {
  for (const c of engine.containers) if (args.includes(c.id)) c.exited = true;
} else if (args[0] === 'inspect') {
  const found = engine.containers.find((c) => [c.id, c.name].includes(args.at(-1)));
  if (!found) fail('No such object');
  print(format.includes('.Mounts') ? found.mounts : [found.image]);
} else if (args[0] === 'rm') {
  const watched = process.env.FAKE_WATCH;
  if (watched && engine.watched === undefined) engine.watched = fs.existsSync(watched) ? fs.readFileSync(watched, 'utf8') : '';
  const gone = (c) => [c.id, c.name].includes(args.at(-1));
  engine.killed = [...(engine.killed ?? []), ...engine.containers.filter((c) => gone(c) && running(c)).map((c) => c.name)];
  engine.containers = engine.containers.filter((c) => !gone(c));
} else if (args[0] === 'volume' && args[1] === 'ls') {
  const label = filters.find((filter) => filter.startsWith('label='));
  const project = label && label.split('=')[2];
  print(engine.volumes.filter((v) => (project ? v.startsWith(project + '_') : !filters.includes('dangling=true') || !mounted(v))));
} else if (args[0] === 'volume' && args[1] === 'rm') {
  engine.volumes = engine.volumes.filter((v) => !args.includes(v) || mounted(v));
  if (args.some(mounted)) process.exitCode = 1;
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
if (process.env.FAKE_DOCKER_LEAVES && args.join(' ').startsWith(process.env.FAKE_DOCKER_LEAVES)) engine.gone = true;
// Only then: the scripts pipe a listing into removals, and a listing that wrote would undo one.
if (args.includes('rm') || args[0] === 'stop') fs.writeFileSync(file, JSON.stringify(engine));
`;

describe('Linux uninstall scripts list anonymous volumes and networks', () => {
  it('carry an identical helper block', () => {
    for (const [name, file] of Object.entries(LINUX_SCRIPTS)) {
      expect(helperBlock(file), `${name} helper drifted from the deb postrm copy`).toBe(helperBlock(LINUX_SCRIPTS.deb));
    }
  });

  it('the deb and rpm scripts carry an identical block for the data they keep', () => {
    const dataBlock = (file: string) => /# BEGIN hub data[\s\S]*# END hub data/.exec(read(file))?.[0];
    expect(dataBlock(LINUX_SCRIPTS.deb)).toBeTruthy();
    expect(dataBlock(LINUX_SCRIPTS.rpm)).toBe(dataBlock(LINUX_SCRIPTS.deb));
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

  /** A home folder and a Docker engine, on which scripts run one after another. */
  function computer(start: typeof ENGINE = ENGINE) {
    const home = fs.mkdtempSync(path.join(sandbox, 'home-'));
    const engineFile = path.join(sandbox, `${path.basename(home)}.json`);
    fs.writeFileSync(engineFile, JSON.stringify(start));
    const run = (args: string[], extraEnv: Record<string, string> = {}, shell = 'sh') => {
      fs.rmSync(`${engineFile}.calls`, { force: true });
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
      const engine: typeof ENGINE & { killed?: string[]; watched?: string } = JSON.parse(fs.readFileSync(engineFile, 'utf-8'));
      return {
        calls,
        containers: engine.containers.map(({ name }) => name),
        killed: engine.killed ?? [],
        watched: engine.watched,
        left: engine.volumes.sort(),
        networks: Object.keys(engine.networks).sort(),
        output: result.stdout + result.stderr,
      };
    };
    return { home, run };
  }

  const run = (args: string[], extraEnv: Record<string, string> = {}, shell = 'sh', start: typeof ENGINE = ENGINE) =>
    computer(start).run(args, extraEnv, shell);

  const script = (name: 'aur' | 'snap' | 'shared') => path.join(repoRoot, LINUX_SCRIPTS[name]);
  const removalScript = (name: 'deb' | 'rpm') => sandboxedRemovalScript(read(LINUX_SCRIPTS[name]), fs.mkdtempSync(path.join(sandbox, 'package-')));
  // pacman runs the AUR install script with bash.
  const aurShell = () => (fs.existsSync(path.join(bin, 'bash')) ? 'bash' : 'sh');
  // postrm's CLI-symlink step acts on /usr/bin/cihub, which only root could change.
  const isRoot = typeof process.getuid === 'function' && process.getuid() === 0;

  const REMOVES: [string, () => ReturnType<typeof run>][] = [
    ['snap remove hook', () => run([script('snap')])],
    ['AUR post_remove', () => run(['-c', '. "$1" && post_remove', 'sh', script('aur')], {}, aurShell())],
    ['shared uninstall-cleanup.sh', () => run([script('shared')])],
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
    expect(run([removalScript('deb'), 'purge']).left).toEqual([UNUSED, OTHER_PROGRAM]);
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
    const { networks, calls } = run([removalScript('rpm'), '0'], {}, 'sh', { ...ENGINE, containers: [...ENGINE.containers, stranger] });
    expect(networks).toEqual(['bridge', 'ci-hub-link_0757b5ddfee9879e', 'ci-hub_network_old', 'myproject_default']);
    expect(calls.filter(([command]) => command === 'rm').map((call) => call.at(-1))).not.toContain('stranger');
  });

  it('an upgrade takes none', () => {
    const all = [...ENGINE.volumes].sort();
    expect(run([removalScript('deb'), 'upgrade']).left).toEqual(all);
    expect(run([removalScript('rpm'), '1']).left).toEqual(all);
  });

  it("keeps an earlier queue's when no image can look into it, and says so", () => {
    const { left, output } = run([script('shared')], { FAKE_NO_QUEUE_IMAGE: '1' });
    expect(left).toEqual([OLD_QUEUE, ADDED_SERVICE, UNUSED, OTHER_PROGRAM]);
    expect(output).toContain('Could not check unused anonymous volumes for old Hub queue data; they stay');
  });

  describe('the deb and rpm packages', () => {
    /** An app someone stopped has no container. Only the app's folder says whose volume this is. */
    const STOPPED_APP = 'photos_ci-marketplace_library';
    const DATABASE = 'ci_hub_pgdata';
    const HUB_DATA = [QUEUE, OLD_QUEUE, APP, ADDED_SERVICE, APP_NAMED, STOPPED_APP, DATABASE].sort();
    const INSTALLED = { ...ENGINE, volumes: [...ENGINE.volumes, STOPPED_APP, DATABASE] };
    const ALL_VOLUMES = [...INSTALLED.volumes].sort();
    const NOT_THE_HUBS = [UNUSED, OTHER_PROGRAM];
    const TUNNEL_TOKEN = Buffer.from(JSON.stringify({ a: 'account', t: 'tunnel', s: 'secret' })).toString('base64');

    /** What the desktop app writes in the data folder about the Docker that the Hub runs in. */
    function noteDockerKind(home: string, kind: string) {
      const state = path.join(home, '.local/share/companion-hub/state');
      fs.mkdirSync(state, { recursive: true });
      fs.writeFileSync(path.join(state, 'docker-engine.json'), JSON.stringify({ dockerHost: 'unix:///x.sock', kind }, null, 2));
    }

    /** A computer with the package's script, a Hub that has data, and another program's folder. */
    function installedHub(name: 'deb' | 'rpm', engine: typeof ENGINE = INSTALLED) {
      const { home, run: runHere } = computer(engine);
      const files = {
        '.local/share/companion-hub/app-data/ci-marketplace/notes/notes.db': 'notes',
        '.local/share/companion-hub/app-data/ci-marketplace/photos/index': 'photos',
        '.config/Companion Hub/settings.json': '{}',
        '.cache/computer.ci.app.hub/page': 'page',
        '.local/share/tunnel/token': TUNNEL_TOKEN,
        '.local/share/another-program/file': 'theirs',
      };
      for (const [file, content] of Object.entries(files)) {
        fs.mkdirSync(path.dirname(path.join(home, file)), { recursive: true });
        fs.writeFileSync(path.join(home, file), content);
      }
      noteDockerKind(home, 'system');
      const packageScript = removalScript(name);
      const volumeList = path.join(path.dirname(packageScript), 'misc/companion-hub.volumes');
      return {
        home,
        packageScript,
        volumeList,
        listed: () => (fs.existsSync(volumeList) ? fs.readFileSync(volumeList, 'utf-8').trim().split('\n').sort() : undefined),
        filesLeft: () => Object.keys(files).filter((file) => fs.existsSync(path.join(home, file))),
        allFiles: Object.keys(files),
        run: runHere,
        remove: (env?: Record<string, string>) => runHere([packageScript, name === 'deb' ? 'remove' : '0'], env),
        purge: (env?: Record<string, string>) => runHere([packageScript, 'purge'], env),
        /** Moves the data folder to another place and leaves a link to it. */
        moveDataFolder: () => {
          const folder = path.join(home, '.local/share/companion-hub');
          const target = path.join(home, 'bigger-disk');
          fs.renameSync(folder, target);
          fs.symlinkSync(target, folder);
          return { folder, target };
        },
      };
    }

    /** A Docker that has nothing of the Hub's, as when the Hub runs in Docker Desktop. */
    const NOTHING_OF_THE_HUBS = { ...ENGINE, containers: ENGINE.containers.filter(({ name }) => name === 'pg'), volumes: [...NOT_THE_HUBS] };

    /** A PATH without `docker`. */
    function withoutDocker(): Record<string, string> {
      const dir = fs.mkdtempSync(path.join(sandbox, 'bin-'));
      for (const tool of fs.readdirSync(bin).filter((tool) => tool !== 'docker')) fs.symlinkSync(path.join(bin, tool), path.join(dir, tool));
      return { PATH: dir };
    }

    const packages = isRoot ? (['rpm'] as const) : (['deb', 'rpm'] as const);

    /** dnf puts ">>> " in front of each line a script prints and cuts it at 80 columns. */
    function expectNothingCutOff(output: string, hub: ReturnType<typeof installedHub>) {
      const lines = output.replaceAll(path.dirname(hub.volumeList), '/var/lib/misc').split('\n');
      expect(lines.filter((line) => !line.includes(hub.home) && line.length > 76)).toEqual([]);
    }

    it.each(packages)('removing the %s takes the containers and networks, keeps the data and says where it is', (name) => {
      const hub = installedHub(name);
      const { calls, containers, killed, networks, left, output, watched } = hub.remove({ FAKE_WATCH: hub.volumeList });

      // Every program shuts down before anything goes, and the Hub before the rest.
      const stops = calls.filter(([command]) => command === 'stop').map(([, ...ids]) => ids.sort());
      expect(stops).toEqual([['c0'], ['c1', 'c2', 'c3']]);
      expect(killed).toEqual([]);
      // Cut short from here on, the removal has written the volumes down.
      expect(watched?.trim().split('\n').sort()).toEqual(HUB_DATA);

      expect(containers).toEqual(['pg']);
      expect(networks).toEqual(OTHER_NETWORKS);
      expect(left).toEqual(ALL_VOLUMES);
      expect(hub.filesLeft()).toEqual(hub.allFiles);
      expect(hub.listed()).toEqual(HUB_DATA);
      expect(output).toContain(
        [
          "Companion Hub is removed. Your Hub's data is still on this computer:",
          `  ${hub.home}/.local/share/companion-hub`,
          `  ${hub.home}/.config/Companion Hub`,
          `  ${hub.home}/.cache/computer.ci.app.hub`,
          `  ${hub.home}/.local/share/tunnel/token`,
          `  Docker volumes: ${HUB_DATA.length}, listed in ${hub.volumeList}`,
          'Install companion-hub again to go on using it.',
          '',
        ].join('\n'),
      );
    });

    // The two scripts carry the same block for this, so one of them will do.
    it('stops nothing when the Hub is down already', () => {
      const containers = INSTALLED.containers.map((container) => ({ ...container, exited: container.name !== 'pg' }));
      const { calls, containers: left, output } = installedHub('rpm', { ...INSTALLED, containers }).remove();
      expect(calls.filter(([command]) => command === 'stop')).toEqual([]);
      expect(output).not.toContain('Stopping');
      expect(left).toEqual(['pg']);
    });

    it('says that a data folder is a link', () => {
      const hub = installedHub('rpm');
      const { folder } = hub.moveDataFolder();
      expect(hub.remove(withoutDocker()).output).toContain(`\n  ${folder} (a link: the data is where it points)\n`);
      expect(hub.filesLeft()).toEqual(hub.allFiles);
    });

    it.each([
      ['desktop', 'another Docker answers', {}],
      ['rootless', 'no other Docker answers', { FAKE_DOCKER_DOWN: '1' }],
    ])("says that the volumes are in a Docker that root doesn't see (%s) when %s", (kind, _when, env) => {
      const hub = installedHub('rpm', NOTHING_OF_THE_HUBS);
      noteDockerKind(hub.home, kind);
      const { output } = hub.remove(env);
      const text = [
        '  Docker volumes, in Docker Desktop or another Docker of your own. Removing',
        "  the package doesn't reach that one, so the Hub's containers stay as well.",
      ];
      expect(output).toContain(`\n${text.join('\n')}\n`);
      expect(text.filter((line) => line.length > 76)).toEqual([]);
      expect(hub.listed()).toBeUndefined();
    });

    it('following what removing the rpm prints deletes the data, and nothing else', () => {
      const hub = installedHub('rpm');
      const { output } = hub.remove();
      expectNothingCutOff(output, hub);
      // A path that dnf cut off in such a command could name another folder.
      expect(output).not.toContain('rm -r');

      const lines = output.split('\n');
      expect(lines).toContain('To delete it for good, delete everything listed above.');
      for (const line of lines.filter((line) => line.startsWith('  /'))) fs.rmSync(line.trim(), { recursive: true });

      const [command, ...more] = lines.filter((line) => line.startsWith('  sudo '));
      expect(more).toEqual([]);
      const admin = fs.mkdtempSync(path.join(sandbox, 'bin-'));
      fs.writeFileSync(path.join(admin, 'sudo'), `#!${path.join(bin, 'sh')}\nexec "$@"\n`, { mode: 0o755 });
      const xargs = (process.env.PATH ?? '').split(path.delimiter).find((dir) => dir && fs.existsSync(path.join(dir, 'xargs')));
      fs.symlinkSync(path.join(xargs ?? '/usr/bin', 'xargs'), path.join(admin, 'xargs'));
      const { left } = hub.run(['-ec', command], { PATH: `${bin}:${admin}` });

      expect(left).toEqual(NOT_THE_HUBS);
      expect(hub.filesLeft()).toEqual(['.local/share/another-program/file']);
    });

    it.each(packages)('removing the %s says nothing about data when there is none', (name) => {
      const { home, run: runHere } = computer({ containers: [], volumes: [UNUSED], networks: {} });
      const { output } = runHere([removalScript(name), name === 'deb' ? 'remove' : '0']);
      expect(output).not.toMatch(/data is still|delete it/);
      expect(fs.readdirSync(home)).toEqual([]);
    });

    it.each(packages)('removing the %s while Docker is down says that the volumes and containers are still there', (name) => {
      const hub = installedHub(name);
      const { containers, output } = hub.remove({ FAKE_DOCKER_DOWN: '1' });
      expect(containers).toHaveLength(INSTALLED.containers.length);
      expect(hub.filesLeft()).toEqual(hub.allFiles);
      expect(hub.listed()).toBeUndefined();
      expect(output).toContain(`  ${hub.home}/.local/share/companion-hub\n`);
      expect(output).toContain(
        "  Docker volumes. Docker isn't answering, so they could not be listed,\n  and the Hub's containers are still there too.\n",
      );
      expectNothingCutOff(output, hub);
    });

    it('once Docker is uninstalled lists the folders, and claims nothing about volumes', () => {
      const hub = installedHub('rpm');
      noteDockerKind(hub.home, 'desktop');
      const { output } = hub.remove(withoutDocker());
      expect(output).toContain(`  ${hub.home}/.local/share/companion-hub\n`);
      expect(output).toContain('\n  Docker volumes, if Docker kept them when it was uninstalled.\n');
      expect(output).not.toMatch(/Docker Desktop|listed in/);
      expect(hub.filesLeft()).toEqual(hub.allFiles);
    });

    it.each(packages)('removing the %s closes an app that is still open, and no other program', async (name) => {
      const hub = installedHub(name);
      const programs = {
        '/usr/bin/companion-hub (deleted)': spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)']),
        '/tmp/.mount_Hub/usr/bin/companion-hub': spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)']),
      };
      try {
        for (const [exe, { pid }] of Object.entries(programs)) {
          const processFolder = path.join(path.dirname(hub.packageScript), 'proc', String(pid));
          fs.mkdirSync(processFolder);
          fs.symlinkSync(exe, path.join(processFolder, 'exe'));
        }
        const closed = once(programs['/usr/bin/companion-hub (deleted)'], 'exit');
        hub.remove(withoutDocker());
        expect(await closed).toEqual([null, 'SIGTERM']);
        expect(programs['/tmp/.mount_Hub/usr/bin/companion-hub'].signalCode).toBeNull();
      } finally {
        for (const program of Object.values(programs)) program.kill('SIGKILL');
      }
    });

    describe.skipIf(isRoot)('apt purge', () => {
      const HOW_TO_DELETE_LATER = (hub: ReturnType<typeof installedHub>) =>
        [
          "  Once Docker runs, remove the Hub's containers if any are left, then delete its volumes with:",
          `    sudo xargs docker volume rm < ${hub.volumeList}\n`,
        ].join('\n');

      it('after a removal deletes the data and the list, and nothing else', () => {
        const hub = installedHub('deb');
        expect(hub.remove().output).toContain('\nTo delete it for good: sudo apt purge companion-hub\n');
        const { left, output } = hub.purge();
        expect(left).toEqual(NOT_THE_HUBS);
        expect(hub.filesLeft()).toEqual(['.local/share/another-program/file']);
        expect(hub.listed()).toBeUndefined();
        expect(output).toContain(`[cleanup][INFO] Deleted ${HUB_DATA.length} Docker volumes\n[cleanup][INFO] Deleted the Hub's folders\n`);
        expect(output).not.toMatch(/still|WARN/);
      });

      it('still finds the volumes a removal listed after the folders went by hand and the package was removed again', () => {
        const hub = installedHub('deb');
        hub.remove();
        fs.rmSync(path.join(hub.home, '.local/share/companion-hub'), { recursive: true });
        hub.remove();
        expect(hub.listed()).toEqual(HUB_DATA);
        expect(hub.purge().left).toEqual(NOT_THE_HUBS);
      });

      it('without a list and with the containers gone finds the volumes that have a name, those of apps by their folders', () => {
        const hub = installedHub('deb', { ...INSTALLED, containers: INSTALLED.containers.filter(({ name }) => name === 'pg') });
        expect(hub.purge().left).toEqual([QUEUE, OLD_QUEUE, APP, ADDED_SERVICE, ...NOT_THE_HUBS].sort());
      });

      it('deletes the containers and volumes a removal could not reach', () => {
        const hub = installedHub('deb');
        hub.remove({ FAKE_DOCKER_DOWN: '1' });
        const { containers, left } = hub.purge();
        expect(containers).toEqual(['pg']);
        expect(left).toEqual(NOT_THE_HUBS);
      });

      it('while Docker is down deletes the folders and says how to delete the volumes later', () => {
        const hub = installedHub('deb');
        hub.remove();
        const { left, output } = hub.purge({ FAKE_DOCKER_DOWN: '1' });
        expect(left).toEqual(ALL_VOLUMES);
        expect(hub.filesLeft()).toEqual(['.local/share/another-program/file']);
        expect(hub.listed()).toEqual(HUB_DATA);
        expect(output).toContain(HOW_TO_DELETE_LATER(hub));
        expect(output).toContain("Docker isn't answering, so the Hub's containers and volumes could not be deleted\n");
        expect(output).not.toMatch(/Deleted \d/);
      });

      it('keeps the list when Docker stops answering halfway, and claims no volume is gone', () => {
        const hub = installedHub('deb');
        hub.remove();
        const { output } = hub.purge({ FAKE_DOCKER_LEAVES: 'volume rm' });
        expect(hub.listed()).toEqual(HUB_DATA);
        expect(output).toContain(HOW_TO_DELETE_LATER(hub));
        expect(output).toContain("Docker isn't answering");
        expect(output).not.toMatch(/Deleted \d/);
      });

      it('once Docker is uninstalled deletes the folders, keeps the list and claims nothing about volumes', () => {
        const hub = installedHub('deb');
        hub.remove();
        const { output } = hub.purge(withoutDocker());
        expect(hub.filesLeft()).toEqual(['.local/share/another-program/file']);
        expect(hub.listed()).toEqual(HUB_DATA);
        expect(output).toContain("Deleted the Hub's folders\n[cleanup][WARN] Docker isn't installed, so this could not look for the Hub's volumes\n");
        expect(output).toContain(HOW_TO_DELETE_LATER(hub));
        expect(output).not.toMatch(/Deleted \d/);
      });

      it("claims nothing about volumes when Docker has none of the Hub's", () => {
        const { output } = installedHub('deb', NOTHING_OF_THE_HUBS).purge();
        expect(output).toContain("Deleted the Hub's folders\n");
        expect(output).not.toMatch(/Deleted \d|WARN/);
      });

      it("says that the volumes stay when they are in a Docker that root doesn't see", () => {
        const hub = installedHub('deb', NOTHING_OF_THE_HUBS);
        noteDockerKind(hub.home, 'desktop');
        const { left, output } = hub.purge();
        expect(left).toEqual(NOT_THE_HUBS);
        expect(output).toContain(
          '[WARN] The Hub ran in Docker Desktop or another Docker of your own. Its containers and volumes are still in there\n',
        );
        expect(output).not.toMatch(/Deleted \d/);
      });

      it("doesn't follow a link that stands in for a folder, and says that the data stays", () => {
        const hub = installedHub('deb');
        const { folder, target } = hub.moveDataFolder();
        const dangling = path.join(hub.home, '.cache/ci-hub');
        fs.symlinkSync(path.join(hub.home, 'gone'), dangling);
        const { output } = hub.purge();
        expect(fs.existsSync(path.join(target, 'app-data/ci-marketplace/notes/notes.db'))).toBe(true);
        expect(output).toContain(`Some of the Hub's data could not be deleted:\n  ${folder} (a link: the data is where it points)\n`);
        expect(output).not.toContain("Deleted the Hub's folders");
        expect(() => fs.lstatSync(dangling)).toThrow();
      });

      it("takes no other project's volumes for a folder whose name holds a line break or a space", () => {
        const theirs = ['myproject_data', 'my_project_data'];
        const hub = installedHub('deb', { ...INSTALLED, volumes: [...INSTALLED.volumes, ...theirs] });
        for (const folder of ['a\nmyproject\nb', 'b my'])
          fs.mkdirSync(path.join(hub.home, '.local/share/companion-hub/apps/project', folder), { recursive: true });
        fs.mkdirSync(path.join(hub.home, '.local/share/companion-hub/app-data/x\nmyproject/app'), { recursive: true });
        expect(hub.purge().left).toEqual([...NOT_THE_HUBS, ...theirs].sort());
      });

      it('names a volume that something else has started to use, and keeps it on the list', () => {
        const rescue = { id: 'c8', name: 'rescue', project: '', service: '', managed: false, image: 'sha256:x', mounts: [APP_NAMED], networks: [] };
        const hub = installedHub('deb', { ...INSTALLED, containers: [...INSTALLED.containers, rescue] });
        hub.remove();
        const { left, output } = hub.purge();
        expect(left).toEqual([...NOT_THE_HUBS, APP_NAMED]);
        expect(output).toContain(`Some of the Hub's data could not be deleted:\n  ${APP_NAMED}\n`);
        expect(output).not.toMatch(/Deleted \d/);
        expect(hub.listed()).toEqual([APP_NAMED]);
      });

      it('names a folder that could not be deleted', () => {
        const hub = installedHub('deb');
        const parent = path.join(hub.home, '.config');
        fs.chmodSync(parent, 0o555);
        try {
          const { output } = hub.purge(withoutDocker());
          expect(output).toContain(`Some of the Hub's data could not be deleted:\n  ${parent}/Companion Hub\n`);
          expect(output).not.toContain('Deleted');
        } finally {
          fs.chmodSync(parent, 0o755);
        }
      });

      it('never passes a line of the list that is no volume name to Docker', () => {
        const hub = installedHub('deb');
        const planted = ['--help', '../../etc', '$(touch planted)', 'two words', '', UNUSED.slice(1)];
        fs.writeFileSync(hub.volumeList, `${planted.join('\n')}\n`);
        const { calls, left } = hub.purge();
        expect(left).toEqual(NOT_THE_HUBS);
        const removed = calls.filter(([noun, verb]) => noun === 'volume' && verb === 'rm').map((call) => call[2]);
        expect(removed.sort()).toEqual(HUB_DATA);
        expect(fs.existsSync(path.join(hub.home, 'planted'))).toBe(false);
      });
    });
  });
});
