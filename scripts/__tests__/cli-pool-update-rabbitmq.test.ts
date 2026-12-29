/**
 * `cihub pool update` and the broker password (Companion-Hub#884), driven through runPoolCommand.
 *
 * The prod compose requires RABBITMQ_PASSWORD from the env file, so a checkout node whose env file came
 * from `.env.example` (no RABBITMQ_PASSWORD) or still says `admin` must get one of its own before the
 * first `docker pull` or compose call, and the broker must be synced after `up`. Docker, git, the
 * health probe and the sync are stubbed; the env file is a real file in a temp folder.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const events = vi.hoisted(() => [] as { kind: string; args: string[]; password: string | undefined }[]);
const state = vi.hoisted(() => ({ dir: '', envFile: '' }));

function passwordInEnvFile(): string | undefined {
  const line = readFileSync(state.envFile, 'utf-8')
    .split('\n')
    .filter((entry) => entry.startsWith('RABBITMQ_PASSWORD='))
    .at(-1);
  return line?.slice('RABBITMQ_PASSWORD='.length);
}

vi.mock('../lib/cli-proc.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/cli-proc.js')>()),
  run: vi.fn((cmd: string, args: string[]) => {
    events.push({ kind: cmd, args, password: passwordInEnvFile() });
  }),
  // Not a git checkout, and no running Hub container to read compose labels from.
  runCapture: vi.fn(() => ({ ok: false, stdout: '' })),
  runBestEffort: vi.fn((cmd: string, args: string[]) => {
    events.push({ kind: cmd, args, password: passwordInEnvFile() });
    return true;
  }),
  runScript: vi.fn(async (_label: string, fn: () => unknown) => fn()),
}));

vi.mock('../sync-rabbitmq-password.js', () => ({
  syncRabbitmqPasswordFromEnv: vi.fn(async (envFile: string) => {
    events.push({ kind: 'sync', args: [envFile], password: passwordInEnvFile() });
  }),
}));

const newestSignedRelease = vi.hoisted(() => vi.fn());
vi.mock('../lib/signed-cihub.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/signed-cihub.js')>()),
  newestSignedRelease,
}));

vi.mock('../lib/postgres-version.js', () => ({ settlePostgresVersion: vi.fn(() => ({ CI_HUB_POSTGRES_VERSION: '17' })) }));

vi.mock('../lib/hub-context.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/hub-context.js')>()),
  resolveHubContext: vi.fn(() => ({
    env: 'prod',
    appliance: false,
    envFile: state.envFile,
    composeFiles: ['docker-compose.prod.yml'],
    cwd: state.dir,
  })),
}));

vi.mock('../pool-diagnostics-cli.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../pool-diagnostics-cli.js')>()),
  readRunningImageIdentity: vi.fn(() => null),
}));

vi.mock('../lib/cli-version-skew.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/cli-version-skew.js')>()),
  gatherSkew: vi.fn(() => ({ report: { severity: 'ok', headline: 'in step' }, channel: 'release', stack: null })),
}));

vi.mock('../lib/cli-ui.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/cli-ui.js')>()),
  printMessageBox: vi.fn(),
}));

const { runPoolCommand } = await import('../lib/cli-pool.js');
const { run, runCapture } = await import('../lib/cli-proc.js');
const { settlePostgresVersion } = await import('../lib/postgres-version.js');

const REPO = 'ghcr.io/companionintelligence/ci-hub';
const DIGEST = `sha256:${'d'.repeat(64)}`;

beforeEach(() => {
  events.length = 0;
  vi.stubEnv('CI_HUB_IMAGE', undefined);
  newestSignedRelease.mockReset().mockResolvedValue({ version: '0.3.31', cihub: new Map(), image: { repository: REPO, digest: DIGEST } });
  state.dir = mkdtempSync(path.join(tmpdir(), 'pool-update-rabbitmq-'));
  state.envFile = path.join(state.dir, '.env.prod');
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response('{}', { status: 200 })),
  );
  vi.spyOn(console, 'log').mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllEnvs();
  process.exitCode = undefined;
  vi.unstubAllGlobals();
  rmSync(state.dir, { recursive: true, force: true });
});

describe('cihub pool update', () => {
  it.each([
    ['no RABBITMQ_PASSWORD (copied from .env.example)', 'JWT_SECRET=jwt\nDOMAIN=example.com\n'],
    ['RABBITMQ_PASSWORD=admin', 'JWT_SECRET=jwt\nRABBITMQ_PASSWORD=admin\nDOMAIN=example.com\n'],
  ])('from an env file with %s, writes a password before any pull and syncs the broker after up', async (_case, body) => {
    writeFileSync(state.envFile, body, { mode: 0o600 });

    await runPoolCommand(['update']);

    const docker = events.filter((event) => event.kind === 'docker');
    const firstPull = docker.findIndex((event) => event.args[0] === 'pull' || event.args.includes('pull'));
    const up = events.findIndex((event) => event.kind === 'docker' && event.args.includes('up'));
    const sync = events.findIndex((event) => event.kind === 'sync');
    expect(firstPull).toBeGreaterThanOrEqual(0);
    expect(up).toBeGreaterThanOrEqual(0);

    const password = passwordInEnvFile();
    expect(password).toMatch(/^[0-9a-f]{64}$/);
    // Every docker call, the first pull included, already saw the new password in the env file.
    for (const event of docker) expect(event.password).toBe(password);
    expect(sync).toBeGreaterThan(up);
    expect(events[sync]?.args).toEqual([state.envFile]);
    expect(events[sync]?.password).toBe(password);
    expect(readFileSync(state.envFile, 'utf-8').match(/^RABBITMQ_PASSWORD=/gm)).toHaveLength(1);
  });

  it('leaves a strong password alone, and does not sync a broker it did not change', async () => {
    writeFileSync(state.envFile, 'JWT_SECRET=jwt\nRABBITMQ_PASSWORD=already-strong\n', { mode: 0o600 });

    await runPoolCommand(['update']);

    expect(passwordInEnvFile()).toBe('already-strong');
    expect(events.some((event) => event.kind === 'docker' && event.args.includes('up'))).toBe(true);
    expect(events.some((event) => event.kind === 'sync')).toBe(false);
  });

  // `up` covers the whole stack, the database too, and PostgreSQL starts only on files its own major
  // version made. An env file that lost the version would have the database recreated on another one.
  it('pulls and starts the database on the version its files were made with', async () => {
    writeFileSync(state.envFile, 'JWT_SECRET=jwt\nRABBITMQ_PASSWORD=already-strong\n', { mode: 0o600 });

    await runPoolCommand(['update']);

    expect(settlePostgresVersion).toHaveBeenLastCalledWith({ envFiles: [state.envFile], composeFiles: ['docker-compose.prod.yml'], cwd: state.dir });
    const compose = vi
      .mocked(run)
      .mock.calls.filter(([, args]) => args[0] === 'compose')
      .slice(-2);
    expect(compose.map(([, args]) => args.includes('up'))).toEqual([false, true]);
    for (const [, , env] of compose) expect(env).toMatchObject({ CI_HUB_POSTGRES_VERSION: '17' });
  });

  // Nothing in the env file names an image here, so it is the newest production release.
  it('has compose pull the other images only, and starts the Hub on the digest that was signed', async () => {
    writeFileSync(state.envFile, 'RABBITMQ_PASSWORD=already-strong\n', { mode: 0o600 });
    vi.mocked(runCapture).mockImplementation((_cmd, args) =>
      args.includes('--services') ? { ok: true, stdout: 'ci-hub-db\nci-hub\nci-hub-queue' } : { ok: false, stdout: '' },
    );

    await runPoolCommand(['update']);

    const docker = events.filter((event) => event.kind === 'docker').map((event) => event.args.join(' '));
    expect(docker).toEqual([
      expect.stringMatching(/ pull ci-hub-db ci-hub-queue$/),
      `pull ${REPO}@${DIGEST}`,
      `tag ${REPO}@${DIGEST} ${REPO}:latest`,
      expect.stringMatching(/ up .*--pull missing$/),
    ]);
    // The tag, not the digest: the Hub offers updates only where the env file names a release or a channel.
    expect(readFileSync(state.envFile, 'utf-8')).toContain(`CI_HUB_IMAGE=${REPO}:latest\n`);
  });

  it('changes nothing when nobody signed the release', async () => {
    const before = 'RABBITMQ_PASSWORD=admin\n';
    writeFileSync(state.envFile, before, { mode: 0o600 });
    newestSignedRelease.mockRejectedValue(new Error('release v0.3.31 has no signed manifest'));

    await runPoolCommand(['update']);

    expect(process.exitCode).toBe(1);
    expect(events).toEqual([]);
    expect(readFileSync(state.envFile, 'utf-8')).toBe(before);
  });
});
