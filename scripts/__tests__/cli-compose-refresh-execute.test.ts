/**
 * `cihub compose refresh --execute` on an installed Hub.
 *
 * On a Windows desktop install it swapped the compose file, then `docker compose up` failed with
 * "invalid mount config for type "bind": invalid mount path: 'C:/Users/<user>/AppData/Roaming/
 * companion-hub/.env' mount path must be absolute" (compose ran without the overrides `cihub up`
 * gives it) and the process exited there, leaving its own file in place of the old one.
 *
 * The data dir is a real temporary folder. Docker is a fake that records each call; the engine
 * overrides are a stand-in for envOverridesForContext, whose own tests are in hub-context.test.ts.
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  dataDir: '',
  configOk: true,
  upOk: true,
  /** The `up` that starts the Hub again on the old file after a failed recreate. */
  restartOk: true,
  calls: [] as { runner: string; args: string[]; env?: Record<string, string | undefined>; cwd?: string }[],
  boxes: [] as { title: string; lines: string[]; tone: string }[],
}));

/** What envOverridesForContext gives compose on a Windows install pinned to the WSL engine. */
const ENGINE_OVERRIDES = vi.hoisted(() => ({
  DOCKER_HOST: 'tcp://127.0.0.1:2376',
  DOCKER_CONTEXT: undefined,
  DOCKER_TLS_VERIFY: '1',
  DOCKER_CERT_PATH: 'C:\\Users\\u\\.docker\\companionhub-wsl',
  ROOT_FOLDER_HOST: '/mnt/c/Users/u/AppData/Roaming/companion-hub',
  ENV_FILE: '/mnt/c/Users/u/AppData/Roaming/companion-hub/.env',
}));

vi.mock('../lib/cli-proc.js', () => ({
  runCapture: vi.fn((_cmd: string, args: string[], env?: Record<string, string | undefined>) => {
    state.calls.push({ runner: 'capture', args, env });
    return { ok: state.configOk, stdout: '' };
  }),
  runBestEffort: vi.fn((_cmd: string, args: string[], env?: Record<string, string | undefined>, cwd?: string) => {
    state.calls.push({ runner: 'bestEffort', args, env, cwd });
    if (args.includes('config')) return state.configOk;
    return args.includes('--force-recreate') ? state.upOk : state.restartOk;
  }),
  // The runner that exits the process when docker fails.
  run: vi.fn((_cmd: string, args: string[], env?: Record<string, string | undefined>, cwd?: string) => {
    state.calls.push({ runner: 'run', args, env, cwd });
    if (!state.upOk) throw new Error('process.exit');
  }),
}));
const ensureHubImage = vi.hoisted(() => vi.fn(async (_envFile: string, _options: { refresh: boolean }) => true));
vi.mock('../lib/hub-image.js', () => ({ ensureHubImage }));
vi.mock('../lib/cli-repo-context.js', () => ({ isApplianceMode: () => true }));
vi.mock('../lib/hub-context.js', () => ({
  envOverridesForContext: vi.fn(() => ENGINE_OVERRIDES),
  resolveHubContext: () => ({
    env: 'prod',
    appliance: true,
    envFile: path.join(state.dataDir, '.env'),
    composeFiles: [path.join(state.dataDir, 'docker-compose.prod.yml')],
    cwd: state.dataDir,
    dataDir: state.dataDir,
  }),
}));
vi.mock('../lib/paths.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/paths')>()),
  resolveProdApplianceContext: () => ({
    dataDir: state.dataDir,
    envFilePath: path.join(state.dataDir, '.env'),
    composePath: path.join(state.dataDir, 'docker-compose.prod.yml'),
    exists: true,
  }),
}));
vi.mock('../lib/cli-ui.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/cli-ui')>()),
  printMessageBox: (title: string, lines: string[], tone: string) => state.boxes.push({ title, lines, tone }),
}));

import { DESKTOP_APP_ENV_FILE_MARKER } from '../init-hub-data-dirs';
import { BUNDLED_HUB_COMPOSE } from '../lib/bundled-hub-assets.generated';
import { runComposeRefreshCommand } from '../lib/cli-compose-refresh';
import { stripAnsi } from '../lib/cli-ui';
import { envOverridesForContext } from '../lib/hub-context.js';

const OLD_COMPOSE = 'services:\n  ci-hub:\n    image: ghcr.io/companionintelligence/ci-hub:0.3.19\n';
const composePath = () => path.join(state.dataDir, 'docker-compose.prod.yml');
const backups = () => readdirSync(state.dataDir).filter((name) => name.startsWith('docker-compose.prod.yml.bak-'));
const boxText = () => state.boxes.flatMap((box) => [box.title, ...box.lines.map((line) => stripAnsi(line))]).join('\n');

/** A Hub the CLI seeded, or one the desktop app owns (its env file carries the app's marker line). */
function install({ desktop }: { desktop: boolean }, compose = OLD_COMPOSE): void {
  writeFileSync(
    path.join(state.dataDir, '.env'),
    desktop ? `${DESKTOP_APP_ENV_FILE_MARKER}\nX=1\n` : '# Derived (recomputed for this CLI seed)\nX=1\n',
  );
  writeFileSync(composePath(), compose);
}

describe('cihub compose refresh', () => {
  beforeEach(() => {
    state.dataDir = mkdtempSync(path.join(tmpdir(), 'cihub-compose-refresh-'));
    state.configOk = true;
    state.upOk = true;
    state.restartOk = true;
    state.calls = [];
    state.boxes = [];
    vi.clearAllMocks();
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.mocked(envOverridesForContext).mockImplementation(() => ENGINE_OVERRIDES);
    process.exitCode = undefined;
    rmSync(state.dataDir, { recursive: true, force: true });
  });

  it('gives both compose calls the engine and paths `cihub up` gives it, then recreates the Hub in the data dir', async () => {
    install({ desktop: false });

    await runComposeRefreshCommand(['--execute']);

    expect(state.calls.map(({ runner, args }) => `${runner}: ${args.slice(-6).join(' ')}`)).toEqual([
      expect.stringMatching(/^bestEffort: .* config --quiet$/),
      'bestEffort: up -d --no-deps --force-recreate --no-build ci-hub',
    ]);
    for (const call of state.calls) expect(call.env).toEqual({ ...ENGINE_OVERRIDES, HUB_TAILNET_IP: '127.0.0.1' });
    for (const call of state.calls) expect(call.cwd).toBe(state.dataDir);
    expect(readFileSync(composePath(), 'utf8')).toBe(BUNDLED_HUB_COMPOSE);
    expect(readFileSync(path.join(state.dataDir, '.env'), 'utf8')).toContain('HUB_TAILNET_IP=127.0.0.1');
    expect(process.exitCode).toBeUndefined();
  });

  function registerTunnel() {
    const tunnel = path.join(state.dataDir, 'tunnel');
    mkdirSync(tunnel);
    writeFileSync(path.join(tunnel, 'token'), 'fixture');
    writeFileSync(path.join(tunnel, 'registration.json'), '{}');
    return tunnel;
  }

  it('recreates the registered connector with the pinned Hub on the private origin bridge', async () => {
    install({ desktop: false });
    registerTunnel();
    await runComposeRefreshCommand(['--execute']);
    expect(state.calls.at(-1)?.args.slice(-7)).toEqual(['up', '-d', '--no-deps', '--force-recreate', '--no-build', 'ci-hub', 'cloudflared']);
    expect(readFileSync(composePath(), 'utf8')).toBe(BUNDLED_HUB_COMPOSE);
    expect(process.exitCode).toBeUndefined();
  });

  it('does not start a stale connector when a token is left behind after unpairing', async () => {
    install({ desktop: false });
    rmSync(path.join(registerTunnel(), 'registration.json'));
    await runComposeRefreshCommand(['--execute']);
    expect(state.calls.at(-1)?.args.slice(-2)).toEqual(['--no-build', 'ci-hub']);
    expect(state.calls.flatMap(({ args }) => args)).not.toContain('cloudflared');
  });

  it('refreshes the registered connector alongside a pinned Hub and restores both on rollback', async () => {
    const old = `${OLD_COMPOSE}  cloudflared:\n    image: cloudflare/cloudflared:test\n`;
    install({ desktop: false }, old);
    registerTunnel();
    state.upOk = false;
    await runComposeRefreshCommand(['--execute']);

    expect(readFileSync(composePath(), 'utf8')).toBe(old);
    expect(state.calls.map(({ args }) => args.slice(args.indexOf('--profile')).join(' '))).toEqual([
      '--profile cloudflare config --quiet',
      '--profile cloudflare up -d --no-deps --force-recreate --no-build ci-hub cloudflared',
      '--profile cloudflare up -d --no-deps --no-build ci-hub cloudflared',
    ]);
    expect(boxText()).toContain('the Hub and connector are running on the old file');
  });

  it('leaves the connector off when the operator cleared the token, even with stale registration files', async () => {
    install({ desktop: false });
    writeFileSync(path.join(registerTunnel(), '.user-cleared-token'), '1');
    await runComposeRefreshCommand(['--execute']);
    expect(state.calls.at(-1)?.args.slice(-2)).toEqual(['--no-build', 'ci-hub']);
    expect(state.calls.flatMap(({ args }) => args)).not.toContain('cloudflared');
  });

  it('leaves both registered containers alone with --no-recreate', async () => {
    install({ desktop: false });
    registerTunnel();
    await runComposeRefreshCommand(['--execute', '--no-recreate']);
    expect(state.calls.map(({ args }) => args.slice(-2))).toEqual([['config', '--quiet']]);
    expect(boxText()).toContain('the Hub and its Cloudflare connector');
  });

  it('puts the old file back and exits 1 when the recreate fails', async () => {
    install({ desktop: false });
    state.upOk = false;

    await runComposeRefreshCommand(['--execute']);

    expect(readFileSync(composePath(), 'utf8')).toBe(OLD_COMPOSE);
    expect(process.exitCode).toBe(1);
    expect(boxText()).toContain('docker compose could not recreate the Hub with the new file; the old one is back in place');
    // The backup stays, as it does after a refresh that worked.
    expect(backups()).toHaveLength(1);
  });

  // --force-recreate removes the running Hub before it creates the new one, so a failure there left
  // the Hub down. It starts again on the old file, the Hub only.
  it('starts the Hub again on the old file after a failed recreate', async () => {
    install({ desktop: false });
    state.upOk = false;

    await runComposeRefreshCommand(['--execute']);

    expect(state.calls.map(({ args }) => args.slice(args.indexOf('up')).join(' ')).slice(-2)).toEqual([
      'up -d --no-deps --force-recreate --no-build ci-hub',
      'up -d --no-deps --no-build ci-hub',
    ]);
    expect(state.calls.at(-1)?.env).toEqual({ ...ENGINE_OVERRIDES, HUB_TAILNET_IP: '127.0.0.1' });
    expect(boxText()).toContain('the Hub is running on the old file');
    expect(process.exitCode).toBe(1);
  });

  it('says how to start the stack when the Hub does not come back on the old file either', async () => {
    install({ desktop: false });
    state.upOk = false;
    state.restartOk = false;

    await runComposeRefreshCommand(['--execute']);

    expect(readFileSync(composePath(), 'utf8')).toBe(OLD_COMPOSE);
    expect(boxText()).toMatch(/did not start on the old file either\. \S+ restart starts the whole stack on it\./);
    expect(process.exitCode).toBe(1);
  });

  // The recreate runs the image the env file names, which need not be the one that runs now.
  it('touches nothing when the image the env file names is not here and nobody signed it', async () => {
    install({ desktop: false });
    ensureHubImage.mockResolvedValueOnce(false);

    await runComposeRefreshCommand(['--execute']);

    expect(ensureHubImage).toHaveBeenLastCalledWith(path.join(state.dataDir, '.env'), { refresh: false, env: ENGINE_OVERRIDES, cwd: state.dataDir });
    expect(readFileSync(composePath(), 'utf8')).toBe(OLD_COMPOSE);
    expect(state.calls).toEqual([]);
    expect(process.exitCode).toBe(1);
  });

  it('puts the old file back and never recreates when compose cannot resolve the new one', async () => {
    install({ desktop: false });
    state.configOk = false;

    await runComposeRefreshCommand(['--execute']);

    expect(readFileSync(composePath(), 'utf8')).toBe(OLD_COMPOSE);
    expect(state.calls.map(({ args }) => args.at(-1))).toEqual(['--quiet']);
    expect(process.exitCode).toBe(1);
  });

  it('chooses the engine before it touches the file, so a failure there changes nothing', async () => {
    install({ desktop: false });
    vi.mocked(envOverridesForContext).mockImplementation(() => {
      throw new Error('process.exit');
    });

    await expect(runComposeRefreshCommand(['--execute'])).rejects.toThrow('process.exit');

    expect(readFileSync(composePath(), 'utf8')).toBe(OLD_COMPOSE);
    expect(backups()).toEqual([]);
    expect(state.calls).toEqual([]);
  });

  it('refuses --execute where the desktop app owns the Hub and changes nothing', async () => {
    install({ desktop: true });

    await runComposeRefreshCommand(['--execute']);

    expect(process.exitCode).toBe(1);
    expect(readFileSync(composePath(), 'utf8')).toBe(OLD_COMPOSE);
    expect(backups()).toEqual([]);
    expect(state.calls).toEqual([]);
    expect(envOverridesForContext).not.toHaveBeenCalled();
    expect(boxText()).toContain('The desktop app owns this Hub');
    expect(existsSync(`${composePath()}.refresh-tmp`)).toBe(false);
  });

  it('lists the differences in a dry run on a desktop install and says --execute is refused there', async () => {
    install({ desktop: true });

    await runComposeRefreshCommand([]);

    expect(process.exitCode).toBeUndefined();
    expect(state.boxes.map((box) => box.tone)).toEqual(['yellow']);
    expect(boxText()).toMatch(/\d+ line\(s\) added, \d+ removed/);
    expect(boxText()).toContain('Dry run: nothing changed. --execute is refused on this Hub.');
  });

  // The desktop app's copy on Windows has CRLF line ends: the dry run counted every line as changed.
  it("reads the desktop app's CRLF copy of the same file as identical", async () => {
    install({ desktop: true }, BUNDLED_HUB_COMPOSE.replace(/\n/g, '\r\n'));

    await runComposeRefreshCommand([]);

    expect(boxText()).toContain('already identical');
    expect(boxText()).not.toMatch(/line\(s\) added/);
  });
});
