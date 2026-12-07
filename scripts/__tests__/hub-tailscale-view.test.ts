import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { tempDirs } from './temp-dirs';

const readContainerOutput = vi.fn();
vi.mock('../lib/docker-exec-output', () => ({ readContainerOutput: (...args: unknown[]) => readContainerOutput(...args) }));

const { HUB_TAILSCALE_SOCKETS, HUB_TAILSCALE_VIEW_SCRIPT, checkHubTailscaleView, parseHubTailscaleView, readHubTailscaleView } = await import(
  '../lib/hub-tailscale-view'
);
const { countPoolFailures, countPoolIssues } = await import('../pool-diagnostics-cli');
const { stripAnsi } = await import('../lib/cli-ui');

type View = NonNullable<ReturnType<typeof parseHubTailscaleView>>;

const REPO_ROOT = path.join(import.meta.dirname, '..', '..');
const SOCKET_IN_FOLDER = '/var/run/tailscale/tailscaled.sock';
const SOCKET_IN_PARENT = '/host/run/tailscale/tailscaled.sock';

/** What a Hub looks like to the probe: nothing mounted, nothing found. */
const BLANK: View = { sockets: [], folderLinks: null, parentMounted: false, sidecarAnswers: false };
const view = (overrides: Partial<View> = {}): View => ({ ...BLANK, ...overrides });

const RUNNING = { available: true, backendState: 'Running' };
/** A Docker engine that runs on the machine the doctor runs on. */
const LOCAL_ENGINE = { host: 'node-1', thisHost: 'node-1' };

const check = (overrides: Partial<Parameters<typeof checkHubTailscaleView>[0]> = {}) =>
  checkHubTailscaleView({
    platform: 'linux',
    host: RUNNING,
    engine: LOCAL_ENGINE,
    container: 'ci-hub',
    view: view(),
    viewReason: null,
    ...overrides,
  });

const text = (lines: string[] | undefined): string => stripAnsi((lines ?? []).join('\n'));

beforeEach(() => {
  readContainerOutput.mockReset();
});

describe('parseHubTailscaleView', () => {
  it('reads what the probe printed', () => {
    const out = ['probe=1', `socket=${SOCKET_IN_PARENT}`, 'folderLinks=0', 'parent=1'].join('\n');
    expect(parseHubTailscaleView(out)).toEqual({ sockets: [SOCKET_IN_PARENT], folderLinks: 0, parentMounted: true, sidecarAnswers: false });
  });

  it('keeps the sockets in the order the probe found them, which is the Hub order', () => {
    const out = ['probe=1', `socket=${SOCKET_IN_FOLDER}`, `socket=${SOCKET_IN_PARENT}`, 'folderLinks=2', 'parent=1'].join('\n');
    expect(parseHubTailscaleView(out)?.sockets).toEqual([SOCKET_IN_FOLDER, SOCKET_IN_PARENT]);
  });

  it('reads a probe that found nothing, and one that found the sidecar', () => {
    expect(parseHubTailscaleView('probe=1\n')).toEqual(BLANK);
    expect(parseHubTailscaleView('probe=1\nsidecar=1\n')).toEqual(view({ sidecarAnswers: true }));
  });

  it('is not an answer unless the probe announced itself, so an exec that printed something else decides nothing', () => {
    expect(parseHubTailscaleView('')).toBeNull();
    expect(parseHubTailscaleView('OCI runtime exec failed: unable to start container process')).toBeNull();
    expect(parseHubTailscaleView(`socket=${SOCKET_IN_FOLDER}\nfolderLinks=2`)).toBeNull();
  });

  it('believes only the sockets the Hub looks at, and only a number as a link count', () => {
    const out = ['probe=1', 'socket=/etc/passwd', 'socket=/tmp/tailscaled.sock', 'folderLinks=lots', 'parent=maybe'].join('\n');
    expect(parseHubTailscaleView(out)).toEqual(BLANK);
    expect(parseHubTailscaleView('probe=1\nfolderLinks=\n')?.folderLinks).toBeNull();
  });
});

describe('readHubTailscaleView', () => {
  it('runs the probe in the Hub container, with room for the sidecar to answer', () => {
    readContainerOutput.mockReturnValue({ status: 0, stdout: `probe=1\nsocket=${SOCKET_IN_FOLDER}\nfolderLinks=2`, stderr: '' });

    expect(readHubTailscaleView('ci-hub')).toEqual({ view: view({ sockets: [SOCKET_IN_FOLDER], folderLinks: 2 }), reason: null });
    expect(readContainerOutput).toHaveBeenCalledWith('ci-hub', ['sh', '-c', HUB_TAILSCALE_VIEW_SCRIPT], { timeoutMs: expect.any(Number) });
    expect(readContainerOutput.mock.calls[0]?.[2]?.timeoutMs).toBeGreaterThan(5_000);
  });

  it('says why when the container did not answer', () => {
    readContainerOutput.mockReturnValue({ status: 1, stdout: '', stderr: 'Error response from daemon: No such container: ci-hub' });
    expect(readHubTailscaleView('ci-hub')).toEqual({ view: null, reason: expect.stringContaining('did not answer') });
  });

  it('says why when it answered with something that is not the probe', () => {
    readContainerOutput.mockReturnValue({ status: 0, stdout: 'something else', stderr: '' });
    expect(readHubTailscaleView('ci-hub')).toEqual({ view: null, reason: expect.stringContaining('printed nothing this check can read') });
  });
});

describe('C3 — the Hub sees the tailscaled this host runs', () => {
  describe('when there is nothing to compare', () => {
    it.each([
      ['a host that is not Linux', { platform: 'darwin' as const }, 'only a Linux host'],
      ['a host whose tailscale CLI is missing or silent', { host: { available: false, backendState: null } }, 'missing or did not answer'],
      ['a tailscaled that is not running', { host: { available: true, backendState: 'NeedsLogin' } }, 'NeedsLogin'],
      ['no Hub container', { container: null }, 'no Hub container is running'],
      // A Docker Desktop VM or a remote engine: its containers see their own /var/run, not this host's.
      [
        'a Docker engine on another machine',
        { engine: { host: 'docker-desktop', thisHost: 'node-1' } },
        'runs on docker-desktop, not on this host (node-1)',
      ],
    ])('skips %s, and says so', (_name, overrides, reason) => {
      const result = check(overrides);
      expect(result).toMatchObject({ id: 'C3', verdict: 'skipped' });
      expect(result.detail).toContain(reason);
      expect(countPoolIssues([result])).toBe(0);
    });

    it('asks anyway when the engine did not say where it runs, since the answer decides nothing by itself', () => {
      const result = check({ engine: { host: null, thisHost: 'node-1' }, view: view({ folderLinks: 0 }) });
      expect(result.verdict).toBe('fail');
    });

    it('does not let an engine host name smuggle anything into the terminal', () => {
      const result = check({ engine: { host: 'evil\u001b[31m', thisHost: 'node-1' } });
      expect(result.detail).not.toContain('\u001b');
    });

    it('cannot determine anything when the container would not answer, and does not call that a failure', () => {
      const result = check({ view: null, viewReason: '`docker exec ci-hub` did not answer (is the Hub container running?)' });
      expect(result.verdict).toBe('unknown');
      expect(result.detail).toContain('did not answer');
      expect(countPoolFailures([result])).toBe(0);
    });
  });

  describe('when the Hub reaches tailscaled', () => {
    it('passes on the first socket the Hub tries', () => {
      const result = check({ view: view({ sockets: [SOCKET_IN_FOLDER, SOCKET_IN_PARENT], folderLinks: 2, parentMounted: true }) });
      expect(result).toMatchObject({ id: 'C3', verdict: 'ok' });
      expect(result.detail).toContain(SOCKET_IN_FOLDER);
      expect(result.notes).toBeUndefined();
    });

    // The state the 2026-12-06 nodes would have been in with a current compose file: tailscaled
    // restarted, the folder bind went stale, and the /host/run view carried the socket.
    it('passes through /host/run after a restart, and says the stale folder is harmless', () => {
      const result = check({ view: view({ sockets: [SOCKET_IN_PARENT], folderLinks: 0, parentMounted: true }) });
      expect(result.verdict).toBe('ok');
      expect(result.detail).toContain(SOCKET_IN_PARENT);
      expect(text(result.notes)).toContain('Nothing needs doing');
      expect(result.commands).toBeUndefined();
    });
  });

  describe('when the Hub cannot reach the tailscaled the host runs', () => {
    // The incident: an installed compose file with no /host/run, and tailscaled restarted by a package upgrade.
    const STRANDED = view({ folderLinks: 0 });

    it('fails a Hub holding a deleted socket folder, and names the cause in the words an operator will see in pool status', () => {
      const result = check({ view: STRANDED });
      expect(result).toMatchObject({ id: 'C3', verdict: 'fail' });
      expect(result.detail).toBe("this host's tailscaled is running, but the Hub holds a deleted copy of its socket folder");
      const notes = text(result.notes);
      expect(notes).toContain("systemd deletes tailscaled's folder");
      expect(notes).toContain('A container keeps the folder it was started with');
      expect(notes).toContain('Tailscale ✗ not connected');
      expect(notes).toContain('Node (unknown)');
      expect(notes).toContain('401');
      expect(countPoolFailures([result])).toBe(1);
    });

    it('offers the restart that fixes it, and sends a Hub with no /host/run to B3 for the file that lacks it', () => {
      const result = check({ view: STRANDED, container: 'ci-hub' });
      expect(result.commands).toEqual(['docker restart ci-hub']);
      const notes = text(result.notes);
      expect(notes).toContain('This Hub has no /host/run mount');
      expect(notes).toContain('B3 says whether the compose file');
      expect(notes).not.toContain('rootless');
    });

    it('points a Hub that has /host/run, and still sees no socket, at rootless engines and relocated sockets', () => {
      const result = check({ view: view({ folderLinks: 0, parentMounted: true }) });
      expect(result.verdict).toBe('fail');
      expect(result.commands).toEqual(['docker restart ci-hub']);
      const notes = text(result.notes);
      expect(notes).toContain('rootless');
      expect(notes).toContain('TAILSCALE_SOCKET_DIR');
      expect(notes).not.toContain('B3');
    });

    it('does not claim a deleted folder when the folder is there and the socket is not', () => {
      const result = check({ view: view({ folderLinks: 2, parentMounted: true }) });
      expect(result.verdict).toBe('fail');
      expect(result.detail).toBe("this host's tailscaled is running, but the Hub sees no tailscaled socket");
      expect(text(result.notes)).not.toContain('deleted');
    });

    // A restart binds again what the compose file mounted. With no folder in the container at all, the compose file never
    // mounted one, so the fix is the file.
    it('sends a Hub with neither mount to the compose file, because a restart cannot bind what was never mounted', () => {
      const result = check({ view: BLANK });
      expect(result.verdict).toBe('fail');
      expect(result.commands).toEqual(['cihub compose refresh']);
      expect(text(result.notes)).toContain('mounts neither /var/run/tailscale nor /host/run');
      expect(text(result.notes)).toContain('a restart cannot help');
    });

    it('sends a Hub that has /host/run but no folder mount to the compose file, naming the rootless engine that needs the mount', () => {
      const result = check({ view: view({ parentMounted: true }) });
      expect(result.verdict).toBe('fail');
      expect(result.commands).toEqual(['cihub compose refresh']);
      const notes = text(result.notes);
      expect(notes).toContain('has /host/run but no /var/run/tailscale folder');
      expect(notes).toContain('rootless engine reaches tailscaled only through that folder mount');
      expect(notes).toContain('0.3.18 and 0.3.19');
    });

    it('names the container it was given, and nothing a container name could smuggle into the terminal', () => {
      const result = check({ view: STRANDED, container: 'ci-hub-2\u001b[31m' });
      expect(result.commands?.[0]).not.toContain('\u001b');
      expect(result.commands?.[0]).toMatch(/^docker restart ci-hub-2/);
    });

    // The Hub tries the host's tailscaled first and falls back to its own `hub-tailscale` sidecar, a
    // different tailnet node. A Hub that is working through the sidecar is not the stranded one.
    it('leaves a Hub alone when its own sidecar answers', () => {
      const result = check({ view: view({ folderLinks: 0, sidecarAnswers: true }) });
      expect(result.verdict).toBe('skipped');
      expect(result.detail).toContain('hub-tailscale sidecar');
      expect(countPoolIssues([result])).toBe(0);
    });
  });
});

// ─── Lock-step with the files the probe's paths come from ────────────────────

describe('C3 stays in lock-step with the Hub and its compose file', () => {
  it('looks where TailscaleService looks, in the same order', () => {
    const source = readFileSync(path.join(REPO_ROOT, 'packages/backend/src/modules/tailscale/tailscale.service.ts'), 'utf-8');
    const declaration = /HOST_TAILSCALE_SOCKETS\s*=\s*\[([^\]]*)\]/.exec(source)?.[1] ?? '';
    const hubSockets = [...declaration.matchAll(/'([^']+)'/g)].map((match) => match[1]);

    expect(hubSockets).toEqual([...HUB_TAILSCALE_SOCKETS]);
  });

  it('measures the two mounts the compose file declares, and looks for each socket the Hub looks for', () => {
    for (const socket of HUB_TAILSCALE_SOCKETS) expect(HUB_TAILSCALE_VIEW_SCRIPT).toContain(socket);
    expect(HUB_TAILSCALE_VIEW_SCRIPT).toContain('stat -c %h /var/run/tailscale');
    expect(HUB_TAILSCALE_VIEW_SCRIPT).toContain('[ -d /host/run ]');
  });

  it.each(['docker-compose.prod.yml', 'packages/desktop/src-tauri/resources/docker-compose.prod.yml'])(
    '%s mounts the folder and the parent view the probe measures',
    (relativePath) => {
      const compose = readFileSync(path.join(REPO_ROOT, relativePath), 'utf-8');
      // hub-tailscale-socket-mount.test.ts holds the sources and the options of these two mounts.
      expect(compose).toContain(':/var/run/tailscale\n');
      expect(compose).toMatch(/target: \/host\/run\n/);
    },
  );
});

// ─── The probe, run for real ─────────────────────────────────────────────────

/**
 * The script runs in `sh` here, against a folder standing in for the container's root, with the three
 * commands that differ between machines replaced by shims: `timeout` (macOS has none), `stat -c`
 * (the BSD one spells it `-f`), and `docker`, which records how it was called and answers as told.
 * A deleted folder cannot be made without a bind mount, so the link count of 0 is not made here: it was
 * read in an Alpine container, and `parseHubTailscaleView` and the check carry it from there.
 */
describe.skipIf(process.platform === 'win32')('the probe script', () => {
  const temp = tempDirs();
  let root: string;
  let shims: string;
  const servers: net.Server[] = [];

  /** The script with the container's absolute paths moved under `root`. */
  const rooted = (script: string) => script.replaceAll('/var/run/tailscale', `${root}/var/run/tailscale`).replaceAll('/host/run', `${root}/host/run`);

  const listenOn = (socketPath: string) =>
    new Promise<void>((resolve, reject) => {
      mkdirSync(path.dirname(socketPath), { recursive: true });
      const server = net.createServer();
      servers.push(server);
      server.once('error', reject);
      server.listen(socketPath, () => resolve());
    });

  const run = (env: Record<string, string> = {}) => {
    const result = spawnSync('sh', ['-c', rooted(HUB_TAILSCALE_VIEW_SCRIPT)], {
      encoding: 'utf-8',
      env: { PATH: `${shims}:${process.env.PATH ?? ''}`, FAKE_DOCKER_LOG: path.join(root, 'docker.log'), ...env },
    });
    // What the probe prints names paths under `root`; the parser knows the container's.
    const stdout = result.stdout.replaceAll(root, '');
    return { status: result.status, stdout, view: parseHubTailscaleView(stdout) };
  };

  const dockerCalls = (): string[] => {
    try {
      return readFileSync(path.join(root, 'docker.log'), 'utf-8').split('\n').filter(Boolean);
    } catch {
      return [];
    }
  };

  const shim = (name: string, body: string) => {
    const file = path.join(shims, name);
    writeFileSync(file, `#!/bin/sh\n${body}\n`);
    chmodSync(file, 0o755);
  };

  beforeAll(() => {
    // Unix socket paths top out near 100 bytes, which a macOS temp folder alone can nearly use up.
    root = temp.make('c3-', '/tmp');
    shims = path.join(root, 'shims');
    mkdirSync(shims);
    shim('timeout', 'shift\nexec "$@"');
    shim('docker', 'echo "$*" >>"$FAKE_DOCKER_LOG"\nexit "${FAKE_DOCKER_EXIT:-1}"');
    // GNU `stat -c %h DIR` is the one call the probe makes; BSD spells it `stat -f %l DIR`.
    if (spawnSync('stat', ['-c', '%h', '/']).status !== 0) shim('stat', 'shift 2\nexec /usr/bin/stat -f %l "$@"');
  });

  afterAll(async () => {
    await Promise.all(servers.map((server) => new Promise((resolve) => server.close(resolve))));
    temp.removeAll();
  });

  beforeEach(() => {
    rmSync(path.join(root, 'var'), { recursive: true, force: true });
    rmSync(path.join(root, 'host'), { recursive: true, force: true });
    rmSync(path.join(root, 'docker.log'), { force: true });
  });

  it('finds the socket in the folder and in the parent view, folder first, and does not ask the sidecar', async () => {
    await listenOn(`${root}${SOCKET_IN_FOLDER}`);
    await listenOn(`${root}${SOCKET_IN_PARENT}`);

    const { status, view: found } = run({ FAKE_DOCKER_EXIT: '0' });

    expect(status).toBe(0);
    expect(found?.sockets).toEqual([SOCKET_IN_FOLDER, SOCKET_IN_PARENT]);
    expect(found?.parentMounted).toBe(true);
    expect(found?.folderLinks).toBeGreaterThan(0);
    expect(found?.sidecarAnswers).toBe(false);
    expect(dockerCalls()).toEqual([]);
  });

  it('finds a socket that only the parent view holds, which is what a restarted tailscaled looks like to a Hub on a current compose', async () => {
    mkdirSync(`${root}/var/run/tailscale`, { recursive: true });
    await listenOn(`${root}${SOCKET_IN_PARENT}`);

    const { view: found } = run();

    expect(found?.sockets).toEqual([SOCKET_IN_PARENT]);
    expect(found?.parentMounted).toBe(true);
    expect(found?.folderLinks).toBeGreaterThan(0);
  });

  it('does not take a plain file, or an empty folder, for a socket', () => {
    mkdirSync(`${root}/var/run/tailscale`, { recursive: true });
    writeFileSync(`${root}${SOCKET_IN_FOLDER}`, 'not a socket');

    const { view: found } = run();

    expect(found?.sockets).toEqual([]);
    expect(found?.folderLinks).toBeGreaterThan(0);
    expect(found?.parentMounted).toBe(false);
  });

  it('reports a Hub with no mounts as having none, and asks the sidecar by the name the Hub uses', () => {
    const { status, view: found } = run();

    expect(status).toBe(0);
    expect(found).toEqual(BLANK);
    expect(dockerCalls()).toEqual(['exec hub-tailscale tailscale version']);
  });

  it('asks the sidecar under the name TAILSCALE_SIDECAR_CONTAINER gives it, and reports that it answers', () => {
    const { view: found } = run({ TAILSCALE_SIDECAR_CONTAINER: 'vpn-sidecar', FAKE_DOCKER_EXIT: '0' });

    expect(found?.sidecarAnswers).toBe(true);
    expect(dockerCalls()).toEqual(['exec vpn-sidecar tailscale version']);
  });

  it('exits 0 whatever it found, so a Hub that has no docker CLI or no sidecar is not mistaken for a container that failed', () => {
    const { status } = run({ FAKE_DOCKER_EXIT: '125' });
    expect(status).toBe(0);
  });
});
