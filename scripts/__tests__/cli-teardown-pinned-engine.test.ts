/**
 * `cihub down`, `restart` and `reset` reach the Hub's pinned Docker engine with its TLS settings.
 *
 * On Windows the desktop app's engine in WSL is `tcp://127.0.0.1:2376` and takes only TLS clients
 * with the user's certificate. These commands gave docker DOCKER_HOST alone: `down` stopped nothing
 * and still exited 0. `reset --dry-run` stopped at "Docker did not list its containers".
 *
 * The runners are fakes that record each docker call and the environment it carried. The pin is
 * the real file in a temporary data dir, read by the real docker-engine module.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  dataDir: '',
  calls: [] as { args: string; env: Record<string, string | undefined> }[],
}));

vi.mock('../lib/cli-proc.js', () => {
  const record = (args: string[], env: Record<string, string | undefined> = {}) => state.calls.push({ args: args.join(' '), env });
  return {
    run: vi.fn((_cmd: string, args: string[], env?: Record<string, string | undefined>) => record(args, env)),
    runBestEffort: vi.fn((_cmd: string, args: string[], env?: Record<string, string | undefined>) => {
      record(args, env);
      return true;
    }),
    runCapture: vi.fn((_cmd: string, args: string[], env?: Record<string, string | undefined>) => {
      record(args, env);
      // Docker exits 1 for the name that isn't there, and prints the mounts of the one that is.
      if (args[0] === 'inspect') return { ok: false, stdout: `${'1'.repeat(64)}\n\nsome_named_volume` };
      return args.join(' ') === 'ps -a --filter label=com.docker.compose.project=ci-hub --format {{.ID}}'
        ? { ok: true, stdout: 'c0ffee000001' }
        : { ok: true, stdout: '' };
    }),
  };
});
vi.mock('../lib/cli-prompt.js', () => ({ confirmDestructiveAction: vi.fn(async () => true) }));
vi.mock('../lib/cli-repo-context.js', () => ({ isApplianceMode: () => true, requireRepoRoot: vi.fn() }));
vi.mock('../lib/cli-lifecycle.js', () => ({ startHub: vi.fn() }));
vi.mock('../lib/cli-ui.js', () => ({ dim: (text: string) => text, printMessageBox: vi.fn() }));
vi.mock('../lib/hub-context.js', () => ({
  requireRepoOrApplianceContext: vi.fn(),
  resolveHubContext: () => ({
    env: 'prod',
    appliance: true,
    envFile: path.join(state.dataDir, '.env'),
    composeFiles: [path.join(state.dataDir, 'docker-compose.prod.yml')],
    cwd: state.dataDir,
    dataDir: state.dataDir,
  }),
  composeArgsForContext: () => ['compose', '--project-name', 'ci-hub'],
  // Compose's own environment is envOverridesForContext's, tested in hub-context.test.ts.
  envOverridesForContext: () => ({}),
}));

import { downHub, resetHub } from '../lib/cli-teardown';
import { WSL_ENGINE_TLS_HOST, wslEngineClientCertDir } from '../lib/docker-engine';

const dockerCalls = () => state.calls.filter((call) => !call.args.startsWith('compose '));

describe('teardown on a Hub pinned to the TLS-only WSL engine', () => {
  let root = '';

  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), 'cihub-teardown-tls-'));
    state.dataDir = path.join(root, 'companion-hub');
    state.calls = [];
    mkdirSync(path.join(state.dataDir, 'state'), { recursive: true });
    writeFileSync(path.join(state.dataDir, '.env'), 'X=1\n');
    writeFileSync(path.join(state.dataDir, 'docker-compose.prod.yml'), 'services: {}\n');
    // The pin the desktop app writes for that engine.
    writeFileSync(
      path.join(state.dataDir, 'state', 'docker-engine.json'),
      JSON.stringify({
        dockerHost: WSL_ENGINE_TLS_HOST,
        kind: 'wsl-engine',
        contextName: 'wsl-engine',
        reason: 'test',
        selectedAt: 0,
        pathStyle: 'wsl-mnt',
      }),
    );
    // Nothing from the machine running the tests may choose the engine.
    vi.stubEnv('DOCKER_HOST', '');
    vi.stubEnv('CI_HUB_DOCKER_HOST', '');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    process.exitCode = undefined;
    rmSync(root, { recursive: true, force: true });
  });

  it('down lists and removes the Hub containers with the client certificate', () => {
    downHub('prod');

    expect(dockerCalls().map((call) => call.args)).toEqual(
      expect.arrayContaining(['ps -a --filter label=com.docker.compose.project=ci-hub --format {{.ID}}', 'rm -f c0ffee000001']),
    );
    for (const call of dockerCalls()) {
      expect(call.env, call.args).toMatchObject({
        DOCKER_HOST: WSL_ENGINE_TLS_HOST,
        DOCKER_TLS_VERIFY: '1',
        DOCKER_CERT_PATH: wslEngineClientCertDir(),
      });
    }
  });

  it("down removes the queue's volume without a name, once the containers are gone, and no other", () => {
    downHub('prod');

    const calls = state.calls.map((call) => call.args);
    const asked = calls.indexOf('inspect --format {{range .Mounts}}{{println .Name}}{{end}} ci-hub-queue ci-os-hub-queue');
    const composeDown = calls.indexOf('compose --project-name ci-hub down');
    expect(asked).toBeGreaterThan(-1);
    expect(composeDown).toBeGreaterThan(asked);
    expect(calls.filter((call) => call.startsWith('volume rm '))).toEqual([`volume rm ${'1'.repeat(64)}`]);
    expect(calls.findIndex((call) => call.startsWith('volume rm '))).toBeGreaterThan(calls.indexOf('rm -f c0ffee000001'));
  });

  it('reset --dry-run lists the apps on that engine with the client certificate', async () => {
    await expect(resetHub('prod', false, true)).resolves.toBe(false);

    expect(dockerCalls().length).toBeGreaterThan(0);
    for (const call of dockerCalls()) {
      expect(call.env, call.args).toMatchObject({
        DOCKER_HOST: WSL_ENGINE_TLS_HOST,
        DOCKER_TLS_VERIFY: '1',
        DOCKER_CERT_PATH: wslEngineClientCertDir(),
      });
    }
    expect(process.exitCode).toBeUndefined();
  });
});
