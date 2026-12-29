import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_POSTGRES_VERSION,
  type DockerRunner,
  NEW_HUB_POSTGRES_VERSION,
  POSTGRES_VERSION_VAR,
  READ_VERSION_SCRIPT,
  readDatabaseFiles,
  settlePostgresVersion,
} from '../lib/postgres-version';

const REPO_ROOT = path.resolve(__dirname, '../..');
const read = (file: string) => readFileSync(path.join(REPO_ROOT, file), 'utf-8');

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'postgres-version-'));
  vi.spyOn(console, 'log').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

/**
 * A Docker engine that never starts anything. `volume` is what the reader's script finds in the
 * database's volume: its exit status, or undefined when there is no such volume.
 */
function engine(volume: number | undefined, options: { answers?: boolean } = {}) {
  const calls: string[][] = [];
  const docker: DockerRunner = (args) => {
    calls.push(args);
    if (options.answers === false) return { status: 1, stdout: '' };
    if (args[0] === 'volume') return { status: 0, stdout: volume === undefined ? '' : 'ci_hub_pgdata\n' };
    return { status: volume ?? 125, stdout: '' };
  };
  return { docker, calls };
}

describe('readDatabaseFiles', () => {
  it('does not mount a volume that is not there: docker run would create it', () => {
    const { docker, calls } = engine(undefined);
    expect(readDatabaseFiles(docker)).toBe('none');
    expect(calls).toEqual([['volume', 'ls', '-q', '--filter', 'name=ci_hub_pgdata']]);
  });

  // Docker takes the name filter as a pattern. socktainer, the Docker API in front of Apple container, looks
  // for it as plain text, so an anchored one finds nothing there and a database would pass for a new Hub.
  it.each([
    ['a pattern', (filter: string, name: string) => new RegExp(filter).test(name)],
    ['plain text', (filter: string, name: string) => name.includes(filter)],
  ])('finds the database on an engine that takes the name filter as %s', (_how, matches) => {
    const look = (...volumes: string[]) =>
      readDatabaseFiles((args) => {
        if (args[0] !== 'volume') return { status: 14, stdout: '' };
        const filter = String(args.at(-1)).replace('name=', '');
        return { status: 0, stdout: volumes.filter((name) => matches(filter, name)).join('\n') };
      });
    expect(look('ci-hub_ci_hub_pgdata', 'ci_hub_pgdata')).toBe(14);
    // The database of `cihub up local`, which has this name in its own.
    expect(look('ci-hub_ci_hub_pgdata')).toBe('none');
  });

  it('looks at the files without a network and without being able to change them', () => {
    const { docker, calls } = engine(14);
    expect(readDatabaseFiles(docker)).toBe(14);
    expect(calls[1]?.slice(0, 6)).toEqual(['run', '--rm', '--network', 'none', '-v', 'ci_hub_pgdata:/pgdata:ro']);
  });

  it.each([
    ['nothing in it', 3, 'none'],
    ['files that do not say', 4, 'unknown'],
    ['a refused docker run', 125, 'unknown'],
    ['a shell that failed', 2, 'unknown'],
    ['a stopped docker run', null, 'unknown'],
  ] as const)('takes a volume with %s as it is', (_what, status, answer) => {
    const docker: DockerRunner = (args) => (args[0] === 'volume' ? { status: 0, stdout: 'ci_hub_pgdata\n' } : { status, stdout: '' });
    expect(readDatabaseFiles(docker)).toBe(answer);
  });
});

/** The script the reader runs in the volume, here in a folder of this test. */
describe.skipIf(process.platform === 'win32')('READ_VERSION_SCRIPT', () => {
  const status = () => spawnSync('sh', ['-c', READ_VERSION_SCRIPT, 'sh', dir], { encoding: 'utf-8' }).status;

  it.each([14, 17])('answers with the version that made a PostgreSQL %i folder', (version) => {
    writeFileSync(path.join(dir, 'PG_VERSION'), `${version}\n`);
    mkdirSync(path.join(dir, 'base'));
    expect(status()).toBe(version);
  });

  it('answers 3 for a folder with nothing in it', () => {
    expect(status()).toBe(3);
  });

  it.each([
    ['other files', 'postgresql.conf', 'port = 5432\n'],
    ['an empty PG_VERSION', 'PG_VERSION', ''],
    ['a version from before PostgreSQL 10', 'PG_VERSION', '9.6\n'],
  ])('names no version for a folder with %s', (_what, name, content) => {
    writeFileSync(path.join(dir, name), content);
    expect([2, 4]).toContain(status());
  });

  it('does not take a folder it cannot list for an empty one', () => {
    rmSync(dir, { recursive: true });
    expect(status()).toBe(4);
  });
});

describe('settlePostgresVersion', () => {
  const line = (version: number) => `${POSTGRES_VERSION_VAR}=${version}\n`;
  const REST = 'JWT_SECRET=abc\nPOSTGRES_PASSWORD=def\n';

  /** Settles a Hub whose compose file is `compose` and whose two env files hold `env`. */
  function settle(volume: number | undefined, env: string, options: { answers?: boolean; compose?: string } = {}) {
    writeFileSync(path.join(dir, 'docker-compose.prod.yml'), options.compose ?? read('docker-compose.prod.yml'));
    for (const name of ['.env', '.env.dev']) writeFileSync(path.join(dir, name), env);
    const { docker, calls } = engine(volume, options);
    const vars = settlePostgresVersion({ envFiles: ['.env.dev', '.env'], composeFiles: ['docker-compose.prod.yml'], cwd: dir, docker });
    const files = ['.env', '.env.dev'].map((name) => readFileSync(path.join(dir, name), 'utf-8'));
    expect(files[0]).toBe(files[1]);
    return { version: vars[POSTGRES_VERSION_VAR], env: files[0], calls };
  }

  /** What a compose call reads from the env file has to be the version compose is handed. */
  const envFor = (version: number) => (version === DEFAULT_POSTGRES_VERSION ? REST : REST + line(version));

  it('makes a new database with the version for new Hubs', () => {
    expect(settle(undefined, REST)).toMatchObject({ version: String(NEW_HUB_POSTGRES_VERSION), env: envFor(NEW_HUB_POSTGRES_VERSION) });
    // A volume from a start that ended before the database was made.
    expect(settle(3, REST)).toMatchObject({ version: String(NEW_HUB_POSTGRES_VERSION), env: envFor(NEW_HUB_POSTGRES_VERSION) });
  });

  it('starts a database on the version that made it, whatever the env file says', () => {
    // Every Hub from before the variable: its env file stays as it was, byte for byte.
    expect(settle(14, REST)).toMatchObject({ version: '14', env: REST });
    expect(settle(17, REST + line(17))).toMatchObject({ version: '17', env: REST + line(17) });
    // An env file that was lost or written anew.
    expect(settle(17, REST)).toMatchObject({ version: '17', env: REST + line(17) });
    // A line left over from a Hub that was reset, or a database put back from elsewhere.
    expect(settle(14, REST + line(17))).toMatchObject({ version: '14', env: REST });
  });

  it('leaves the version alone when Docker cannot say', () => {
    expect(settle(14, REST, { answers: false })).toMatchObject({ version: '14', env: REST });
    expect(settle(4, REST + line(17))).toMatchObject({ version: '17', env: REST + line(17) });
  });

  it('asks nothing for a stack that names its image itself', () => {
    // docker-compose.local.yml, or an installed file from before the variable.
    const old = settle(14, REST, { compose: 'services:\n  ci-hub-db:\n    image: postgres:14\n' });
    expect(old).toMatchObject({ version: undefined, env: REST, calls: [] });
  });
});

/** An update of a server Hub hands compose the running database's version, which wins over the env file. */
describe.skipIf(process.platform === 'win32')('scripts/updater/update.sh', () => {
  // The lines from the question to the pull that follows it.
  const guard = /^database_version=.*?(?=^if \[ -n "\$HUB_RELEASE_IMAGE" \]; then$)/ms.exec(read('scripts/updater/update.sh'))?.[0];

  it.each([
    ['the version the running database names', 'echo 17', '17'],
    ['nothing when there is no running database', 'return 1', 'nothing'],
    ['nothing when the answer is empty', 'return 0', 'nothing'],
  ])('hands compose %s', (_what, docker, handed) => {
    const script = `docker() { ${docker}; }\n${guard}\nprintf %s "\${${POSTGRES_VERSION_VAR}-nothing}"`;
    const env = { ...process.env, [POSTGRES_VERSION_VAR]: undefined };
    expect(spawnSync('bash', ['-euo', 'pipefail', '-c', script], { encoding: 'utf-8', env })).toMatchObject({ status: 0, stdout: handed });
  });
});

/**
 * The desktop app and `cihub` start the same Hub, so they have to agree, and both have to agree with
 * the compose file about what a Hub without the line in its env file runs on.
 */
describe('the version everywhere', () => {
  const rust = read('packages/desktop/src-tauri/src/hub_manager/database_version.rs');
  const rustConst = (name: string) => rust.match(new RegExp(`const ${name}: [^=]+= ([^;]+);`))?.[1];

  it('is decided the same way in the desktop app', () => {
    expect(rustConst('NEW_HUB_POSTGRES_VERSION')).toBe(String(NEW_HUB_POSTGRES_VERSION));
    expect(rustConst('DEFAULT_POSTGRES_VERSION')).toBe(String(DEFAULT_POSTGRES_VERSION));
    expect(rustConst('POSTGRES_VERSION_KEY')).toBe(`"${POSTGRES_VERSION_VAR}"`);
    expect(rust).toContain(`r#"${READ_VERSION_SCRIPT}"#`);
  });

  it('is what the boot test of an image makes its new database with', () => {
    const images = [...read('scripts/smoke-boot-image.sh').matchAll(/^POSTGRES\w*_IMAGE=.*\/postgres:(\d+)\}"$/gm)].map(([, version]) => version);
    expect(images).toEqual([String(NEW_HUB_POSTGRES_VERSION), String(NEW_HUB_POSTGRES_VERSION)]);
  });

  it.each(['docker-compose.prod.yml', 'packages/desktop/src-tauri/resources/docker-compose.prod.yml'])('is what %s falls back to', (compose) => {
    expect(read(compose)).toContain(`    image: postgres:\${${POSTGRES_VERSION_VAR}:-${DEFAULT_POSTGRES_VERSION}}\n`);
    // The data folder both versions use. PostgreSQL 18's image moved it, so that one needs more than a new number here.
    expect(read(compose)).toContain('      - ci_hub_pgdata:/var/lib/postgresql/data\n');
  });
});
