import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * `cihub up` on an appliance (no checkout) — the order of the init scripts before compose runs.
 *
 * Every collaborator is mocked; the subject is which scripts `startApplianceHub` runs and in what
 * order. Compose is never invoked. The one assertion that matters: init-traefik runs, rooted at the
 * data dir, before anything that could hand compose a `state/traefik/…` file bind mount to resolve.
 */
const calls = vi.hoisted(() => ({ scripts: [] as string[], runs: [] as string[][], compose: [] as string[][] }));
const ctxState = vi.hoisted(() => ({ envFile: '/data/companion-hub/.env.dev' }));
/** The engine's form of the data dir and env file, as envOverridesForContext hands them to compose. */
const enginePaths = vi.hoisted(() => ({ dataDir: '/mnt/c/data/companion-hub', envFile: '/mnt/c/data/companion-hub/.env.dev' }));

vi.mock('../compose-up.js', () => ({
  isHostPortBindConflict: () => false,
  runDockerComposeUpOnce: vi.fn(async (args: string[]) => {
    calls.compose.push(args);
    return { status: 0, stdout: '', stderr: '' };
  }),
}));
vi.mock('../heal-hub-ports.js', () => ({
  healHubPortBindConflict: () => null,
  healHubPortsBeforeStartup: vi.fn(() => ({ assignments: {}, info: [] })),
}));
vi.mock('../init-docker-config.js', () => ({ initDockerConfig: vi.fn() }));
vi.mock('../init-gpu-runtime.js', () => ({ initGpuRuntime: vi.fn() }));
vi.mock('../init-host-probe.js', () => ({ initHostProbe: vi.fn() }));
vi.mock('../init-hub-data-dirs.js', () => ({ initHubDataDirs: vi.fn() }));
vi.mock('../init-traefik.js', () => ({ initTraefik: vi.fn() }));
vi.mock('../sync-postgres-password.js', () => ({ syncPostgresPasswordFromEnv: vi.fn() }));
vi.mock('../sync-rabbitmq-password.js', () => ({ syncRabbitmqPasswordFromEnv: vi.fn() }));
vi.mock('../lib/cli-repo-context.js', () => ({ isApplianceMode: () => true, requireRepoRoot: vi.fn() }));
// Unmocked, `cihub up` would write a systemd user unit into the real ~/.config.
vi.mock('../lib/login-start-unit.js', () => ({ ensureLoginStartUnit: vi.fn(() => 'unchanged'), describeLoginStartOutcome: () => null }));
vi.mock('../lib/docker-versions.js', () => ({ requireDockerForHubStack: vi.fn(), requireHubEngineAnswers: vi.fn() }));
vi.mock('../lib/cli-ui.js', () => ({ printMessageBox: vi.fn(), colorize: (s: string) => s, dim: (s: string) => s }));
vi.mock('../lib/cli-proc.js', () => ({
  ensureLocalDevPortsAvailable: vi.fn(),
  run: vi.fn((cmd: string, args: string[]) => {
    calls.runs.push([cmd, ...args]);
  }),
  runScript: vi.fn(async (label: string, fn: () => unknown) => {
    calls.scripts.push(label);
    return await fn();
  }),
}));
vi.mock('../lib/hub-image.js', () => ({ ensureHubImage: vi.fn(async () => true) }));
vi.mock('../lib/postgres-version.js', () => ({ settlePostgresVersion: vi.fn(() => ({ CI_HUB_POSTGRES_VERSION: '17' })) }));
vi.mock('../lib/hub-context.js', () => ({
  buildComposeBaseArgs: (envFile: string, files: string[]) => ['compose', '--env-file', envFile, ...files.flatMap((f) => ['-f', f])],
  ensureApplianceInstall: vi.fn(async () => {}),
  envOverridesForContext: () => ({
    ENV_FILE: enginePaths.envFile,
    ENV_FILE_NATIVE: ctxState.envFile,
    ROOT_FOLDER_HOST: enginePaths.dataDir,
    DOCKER_HOST: 'unix:///pinned/docker.sock',
  }),
  resolveHubContext: () => ({
    env: 'prod',
    appliance: true,
    envFile: ctxState.envFile,
    composeFiles: ['/data/companion-hub/docker-compose.prod.yml'],
    cwd: '/data/companion-hub',
    dataDir: '/data/companion-hub',
  }),
}));

const { startHub } = await import('../lib/cli-lifecycle');
const { initTraefik } = await import('../init-traefik.js');
const { run, runScript } = await import('../lib/cli-proc.js');
const { requireDockerForHubStack, requireHubEngineAnswers } = await import('../lib/docker-versions.js');
const { ensureHubImage } = await import('../lib/hub-image.js');
const { settlePostgresVersion } = await import('../lib/postgres-version.js');
const { healHubPortsBeforeStartup } = await import('../heal-hub-ports.js');
const { runDockerComposeUpOnce } = await import('../compose-up.js');
const { initHubDataDirs } = await import('../init-hub-data-dirs.js');

describe('cihub up on an appliance', () => {
  beforeEach(() => {
    calls.scripts.length = 0;
    calls.runs.length = 0;
    calls.compose.length = 0;
    vi.mocked(initTraefik).mockClear();
    vi.mocked(runScript).mockClear();
  });
  afterEach(() => vi.clearAllMocks());

  it('runs init-traefik, rooted at the data dir, before compose is asked to mount anything', async () => {
    await startHub('detached', 'prod');

    expect(calls.scripts).toEqual([
      'scripts/init-hub-data-dirs.ts',
      'scripts/init-traefik.ts',
      'scripts/init-gpu-runtime.ts',
      'scripts/init-host-probe.ts',
      'scripts/sync-postgres-password.ts',
      'scripts/sync-rabbitmq-password.ts',
    ]);
    expect(initTraefik).toHaveBeenCalledTimes(1);

    // The env handed to init-traefik names the data dir as ROOT_FOLDER_HOST and runs it there —
    // that is what makes the files land under `<dataDir>/state/traefik`, where compose mounts from.
    const traefikCall = vi.mocked(runScript).mock.calls.find(([label]) => label === 'scripts/init-traefik.ts');
    expect(traefikCall?.[2]).toMatchObject({ ENV_FILE: ctxState.envFile, ROOT_FOLDER_HOST: '/data/companion-hub' });
    expect(traefikCall?.[3]).toBe('/data/companion-hub');

    // …and it happened before the first docker invocation of any kind.
    const firstDocker = calls.runs.findIndex(([cmd]) => cmd === 'docker');
    expect(firstDocker).toBeGreaterThanOrEqual(0);
    expect(calls.compose.length).toBe(1);
  });

  it('gives every init script the data dir it can write to, and compose the form the engine mounts', async () => {
    await startHub('detached', 'prod');

    // The init scripts write under ROOT_FOLDER_HOST and read the env file at ENV_FILE. Given the
    // engine's `/mnt/c/...` form on Windows, they wrote a stray copy of the data dir under C:\mnt.
    for (const label of ['scripts/init-hub-data-dirs.ts', 'scripts/init-traefik.ts', 'scripts/init-gpu-runtime.ts', 'scripts/init-host-probe.ts']) {
      const call = vi.mocked(runScript).mock.calls.find(([name]) => name === label);
      expect(call?.[2], label).toMatchObject({ ENV_FILE: ctxState.envFile, ROOT_FOLDER_HOST: '/data/companion-hub' });
    }
    // Compose passes both to the daemon as bind-mount sources, so it gets the engine's form. It reads
    // the env file itself as well, so that one also comes as the native path.
    const composeOptions = vi.mocked(runDockerComposeUpOnce).mock.calls[0]?.[1];
    expect(composeOptions?.envOverrides).toMatchObject({
      ENV_FILE: enginePaths.envFile,
      ENV_FILE_NATIVE: ctxState.envFile,
      ROOT_FOLDER_HOST: enginePaths.dataDir,
    });
  });

  it("tells init-hub-data-dirs the env file is the desktop app's, so it keeps the app's keys", async () => {
    // `cihub restart prod` took the app's CI_HUB_CONTAINER_UID/GID out of .env.dev and added ENV_FILE.
    await startHub('detached', 'prod');
    expect(initHubDataDirs).toHaveBeenCalledWith({ appliance: true });
  });

  // What it does with the image is in hub-image.test.ts.
  it('renews the Hub image on the pinned engine before anything touches the running Hub', async () => {
    await startHub('detached', 'prod');
    expect(ensureHubImage).toHaveBeenCalledWith(ctxState.envFile, {
      refresh: true,
      env: expect.objectContaining({ DOCKER_HOST: 'unix:///pinned/docker.sock' }),
      cwd: '/data/companion-hub',
    });
    const [renewedAt = Number.POSITIVE_INFINITY] = vi.mocked(ensureHubImage).mock.invocationCallOrder;
    const [preparedAt = 0] = vi.mocked(healHubPortsBeforeStartup).mock.invocationCallOrder;
    expect(renewedAt).toBeLessThan(preparedAt);
  });

  it('leaves the running Hub alone when there is no image that may run', async () => {
    vi.mocked(ensureHubImage).mockResolvedValueOnce(false);
    const exit = vi.spyOn(process, 'exit').mockImplementation(() => {
      throw new Error('process.exit');
    });
    await expect(startHub('detached', 'prod')).rejects.toThrow('process.exit');
    expect(exit).toHaveBeenCalledWith(1);
    expect(healHubPortsBeforeStartup).not.toHaveBeenCalled();
    expect(calls.runs).toEqual([]);
    expect(calls.compose).toEqual([]);
    exit.mockRestore();
  });

  // PostgreSQL does not start on files another major version made, and compose makes the database's
  // volume when it is not there yet. So the version is settled before the first compose call.
  it('settles the PostgreSQL version before compose can create the database, and hands it to compose', async () => {
    await startHub('detached', 'prod');

    expect(settlePostgresVersion).toHaveBeenCalledTimes(1);
    expect(settlePostgresVersion).toHaveBeenCalledWith({
      envFiles: expect.arrayContaining(['/data/companion-hub/.env', '/data/companion-hub/.env.dev']),
      composeFiles: ['/data/companion-hub/docker-compose.prod.yml'],
      cwd: '/data/companion-hub',
      env: expect.objectContaining({ DOCKER_HOST: 'unix:///pinned/docker.sock' }),
    });
    const [settledAt = Number.POSITIVE_INFINITY] = vi.mocked(settlePostgresVersion).mock.invocationCallOrder;
    const [firstComposeAt = 0] = vi.mocked(run).mock.invocationCallOrder;
    expect(settledAt).toBeLessThan(firstComposeAt);

    const version = expect.objectContaining({ CI_HUB_POSTGRES_VERSION: '17' });
    expect(vi.mocked(run).mock.calls[0]?.[1]?.slice(-3)).toEqual(['-d', 'ci-hub-queue', 'ci-hub-db']);
    expect(vi.mocked(run).mock.calls[0]?.[2]).toEqual(version);
    expect(vi.mocked(runDockerComposeUpOnce).mock.calls[0]?.[1]?.envOverrides).toEqual(version);
  });

  // The stack file's `gw_priority` needs Compose 2.33 and Engine 28; an older Compose refuses the
  // file with an error that does not say Docker is the problem (#1763).
  it('checks the Docker versions on the pinned engine before anything is set up', async () => {
    await startHub('detached', 'prod');

    expect(requireDockerForHubStack).toHaveBeenCalledTimes(1);
    expect(requireDockerForHubStack).toHaveBeenCalledWith(expect.objectContaining({ DOCKER_HOST: 'unix:///pinned/docker.sock' }));
    const [checkedAt = Number.POSITIVE_INFINITY] = vi.mocked(requireDockerForHubStack).mock.invocationCallOrder;
    const [firstScriptAt = 0] = vi.mocked(runScript).mock.invocationCallOrder;
    expect(checkedAt).toBeLessThan(firstScriptAt);
  });

  it('sets up and starts nothing when Docker is too old', async () => {
    vi.mocked(requireDockerForHubStack).mockImplementationOnce(() => {
      throw new Error('process.exit');
    });

    await expect(startHub('detached', 'prod')).rejects.toThrow('process.exit');
    expect(calls.scripts).toEqual([]);
    expect(calls.runs).toEqual([]);
    expect(calls.compose).toEqual([]);
  });

  // Port preparation removes the running Hub's containers. On Windows it reached the engine through
  // the shell's context while compose, given DOCKER_HOST without the TLS settings, could not: the
  // Hub was taken down and left down.
  it('checks that the pinned engine answers, with the env compose gets, before port preparation', async () => {
    await startHub('detached', 'prod');

    expect(requireHubEngineAnswers).toHaveBeenCalledWith(expect.objectContaining({ DOCKER_HOST: 'unix:///pinned/docker.sock' }));
    const [checkedAt = Number.POSITIVE_INFINITY] = vi.mocked(requireHubEngineAnswers).mock.invocationCallOrder;
    const [preparedAt = 0] = vi.mocked(healHubPortsBeforeStartup).mock.invocationCallOrder;
    const [firstScriptAt = 0] = vi.mocked(runScript).mock.invocationCallOrder;
    expect(checkedAt).toBeLessThan(firstScriptAt);
    expect(checkedAt).toBeLessThan(preparedAt);
  });

  it('removes and starts nothing when the pinned engine does not answer', async () => {
    vi.mocked(requireHubEngineAnswers).mockImplementationOnce(() => {
      throw new Error('process.exit');
    });

    await expect(startHub('detached', 'prod')).rejects.toThrow('process.exit');
    expect(healHubPortsBeforeStartup).not.toHaveBeenCalled();
    expect(calls.scripts).toEqual([]);
    expect(calls.runs).toEqual([]);
    expect(calls.compose).toEqual([]);
  });
});
