import { describe, expect, it, vi, beforeEach } from 'vitest';

const execFileMock = vi.fn();

vi.mock('node:child_process', () => ({
  execFile: (...args: unknown[]) => execFileMock(...args),
}));

vi.mock('node:fs/promises', () => ({
  access: vi.fn(),
  stat: vi.fn(),
  constants: { X_OK: 1, R_OK: 4, W_OK: 2 },
}));

const hubPortProbeAddressMock = vi.fn();
vi.mock('@/modules/custom-apps/port-expose-reachability', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/modules/custom-apps/port-expose-reachability')>()),
  hubPortProbeAddress: () => hubPortProbeAddressMock(),
}));

import { access, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  HOST_TAILSCALE_SOCKETS,
  isServePermissionDenied,
  servePermissionCommand,
  servePermissionRemedy,
  TailscaleService,
} from '../tailscale.service';
import { CORE_6_SERVE_STATUS, CORE_17_SERVE_STATUS_AFTER_MANUAL_REPAIR, HUB_SERVE_COMMAND, SERVE_CONFIG_DENIED_STDERR } from './serve-captures';

const runningStatusJson = JSON.stringify({
  Version: '1.82.0',
  BackendState: 'Running',
  Self: { HostName: 'hub', DNSName: 'hub-1.example.ts.net.', TailscaleIPs: ['100.1.1.1'] },
  MagicDNSSuffix: 'example.ts.net',
  CurrentTailnet: { Name: 'operator@example.com', MagicDNSSuffix: 'example.ts.net' },
});

describe('TailscaleService', () => {
  let service: TailscaleService;

  beforeEach(() => {
    execFileMock.mockReset();
    vi.mocked(access).mockReset();
    vi.mocked(access).mockRejectedValue(new Error('ENOENT'));
    vi.mocked(stat).mockReset();
    vi.mocked(stat).mockRejectedValue(new Error('ENOENT'));
    delete process.env.HUB_TAILSCALE_EXTRA_ARGS;
    service = new TailscaleService();
  });

  it('uses docker sidecar when host binary/socket are missing', async () => {
    execFileMock.mockImplementation(
      (cmd: string, args: string[], _opts: unknown, cb: (err: Error | null, stdout?: string, stderr?: string) => void) => {
        if (cmd === 'docker' && args[1] === 'hub-tailscale' && args[3] === 'version') {
          process.nextTick(() => cb(null, '1.82.0', ''));
          return;
        }
        if (cmd === 'docker' && args[args.length - 1] === '--json') {
          process.nextTick(() => cb(null, runningStatusJson, ''));
          return;
        }
        process.nextTick(() => cb(new Error('unexpected'), '', ''));
      },
    );

    const status = await service.getStatus();
    expect(status.installed).toBe(true);
    expect(status.connected).toBe(true);
    expect(status.ip).toBe('100.1.1.1');
    expect(status.nodeFqdn).toBe('hub-1.example.ts.net');
    expect(status.tailnet).toBe('example.ts.net');
    expect(execFileMock).toHaveBeenCalledWith(
      'docker',
      ['exec', 'hub-tailscale', 'tailscale', 'status', '--json'],
      expect.any(Object),
      expect.any(Function),
    );
  });

  it('startAuth uses docker sidecar when host unavailable', async () => {
    execFileMock.mockImplementation(
      (cmd: string, args: string[], _opts: unknown, cb: (err: Error | null, stdout?: string, stderr?: string) => void) => {
        if (cmd === 'docker' && args[1] === 'hub-tailscale' && args[3] === 'version') {
          process.nextTick(() => cb(null, '1.82.0', ''));
          return;
        }
        if (cmd === 'docker' && args.includes('up')) {
          process.nextTick(() => cb(null, '', 'To authenticate, visit:\nhttps://login.tailscale.com/a/test-auth'));
          return;
        }
        process.nextTick(() => cb(new Error('unexpected'), '', ''));
      },
    );

    const result = await service.startAuth();
    expect(result.authUrl).toBe('https://login.tailscale.com/a/test-auth');
  });

  it('startAuth includes --reset on sidecar strategy', async () => {
    execFileMock.mockImplementation(
      (cmd: string, args: string[], _opts: unknown, cb: (err: Error | null, stdout?: string, stderr?: string) => void) => {
        if (cmd === 'docker' && args[1] === 'hub-tailscale' && args[3] === 'version') {
          process.nextTick(() => cb(null, '1.82.0', ''));
          return;
        }
        if (cmd === 'docker' && args.includes('up')) {
          process.nextTick(() => cb(null, '', 'To authenticate, visit:\nhttps://login.tailscale.com/a/test-auth'));
          return;
        }
        process.nextTick(() => cb(new Error('unexpected'), '', ''));
      },
    );

    await service.startAuth();

    const upCall = execFileMock.mock.calls.find(([cmd, args]: [string, string[]]) => cmd === 'docker' && args.includes('up'));
    expect(upCall[1]).toContain('--reset');
    expect(upCall[1]).not.toContain('--json');
  });

  it('startAuth does not include --reset on host strategy', async () => {
    vi.mocked(access).mockResolvedValue(undefined); // binary + socket accessible

    execFileMock.mockImplementation(
      (cmd: string, args: string[], _opts: unknown, cb: (err: Error | null, stdout?: string, stderr?: string) => void) => {
        if (cmd === '/usr/bin/tailscale' && args.includes('version')) {
          process.nextTick(() => cb(null, '1.82.0\n', ''));
          return;
        }
        if (cmd === '/usr/bin/tailscale' && args.includes('up')) {
          process.nextTick(() => cb(null, '', 'To authenticate, visit:\nhttps://login.tailscale.com/a/test-auth'));
          return;
        }
        process.nextTick(() => cb(new Error('unexpected'), '', ''));
      },
    );

    const result = await service.startAuth();
    expect(result.authUrl).toBe('https://login.tailscale.com/a/test-auth');

    const upCall = execFileMock.mock.calls.find(([cmd, args]: [string, string[]]) => cmd === '/usr/bin/tailscale' && args.includes('up'));
    expect(upCall).toBeDefined();
    expect(upCall[1]).not.toContain('--reset');
    expect(upCall[1]).not.toContain('--json');
  });

  describe("where the host's tailscaled socket is", () => {
    type ExecCallback = (err: Error | null, stdout?: string, stderr?: string) => void;

    /** A host tailscaled reachable only at `socket`; every CLI call lands in `execFileMock.mock.calls`. */
    function hostSocketAt(socket: string) {
      vi.mocked(access).mockImplementation(async (file) => {
        if (file !== '/usr/bin/tailscale' && file !== socket) {
          throw new Error('ENOENT');
        }
      });
      execFileMock.mockImplementation((cmd: string, args: string[], _opts: unknown, cb: ExecCallback) => {
        if (cmd !== '/usr/bin/tailscale') {
          process.nextTick(() => cb(new Error('unexpected'), '', ''));
          return;
        }
        const sub = args.filter((arg) => !arg.startsWith('--socket='));
        process.nextTick(() => cb(null, sub[0] === 'version' ? '1.98.2\n' : runningStatusJson, ''));
      });
    }

    const hostCalls = () =>
      execFileMock.mock.calls.filter(([cmd]: [string]) => cmd === '/usr/bin/tailscale').map(([, args]: [string, string[]]) => args);

    it("points the CLI at the socket under the parent folder when the folder's own mount is gone", async () => {
      // The compose file mounts /var/run at /host/run, so a tailscaled restart's new folder shows up there.
      hostSocketAt('/host/run/tailscale/tailscaled.sock');

      const status = await service.getStatus();

      expect(status.connected).toBe(true);
      expect(hostCalls()).toEqual([
        ['--socket=/host/run/tailscale/tailscaled.sock', 'version'],
        ['--socket=/host/run/tailscale/tailscaled.sock', 'status', '--json'],
      ]);
    });

    it("leaves the CLI on its default socket under an older compose file's mount", async () => {
      hostSocketAt(HOST_TAILSCALE_SOCKETS[0]);

      const status = await service.getStatus();

      expect(status.connected).toBe(true);
      expect(hostCalls()).toEqual([['version'], ['status', '--json']]);
    });

    it('reads the Hub as without Tailscale when neither socket is there', async () => {
      hostSocketAt('/nowhere/tailscaled.sock');

      expect(await service.isSocketAvailable()).toBe(false);
      expect(await service.isCliAvailable()).toBe(false);
    });
  });

  describe('why the Hub cannot reach tailscaled', () => {
    const CLI_PATH = '/usr/bin/tailscale';
    const SOCKET_FOLDER = '/var/run/tailscale';

    beforeEach(() => {
      // No sidecar either: every CLI call fails, as `docker exec` into a container that is not there does.
      execFileMock.mockImplementation(
        (_cmd: string, _args: string[], _opts: unknown, cb: (err: Error | null, stdout?: string, stderr?: string) => void) => {
          process.nextTick(() => cb(new Error('No such container: hub-tailscale'), '', ''));
        },
      );
    });

    /**
     * What `stat` says about the paths the Hub looks at. A deleted folder that a container still holds
     * keeps `nlink` 0: measured in a throwaway container, where the same bind also read empty and
     * refused a new file, while the bind of its parent showed the folder systemd made in its place.
     */
    function statSays(entries: Record<string, { file?: boolean; socket?: boolean; nlink?: number }>) {
      vi.mocked(stat).mockImplementation((async (target: string) => {
        const entry = entries[target];
        if (!entry) {
          throw new Error('ENOENT');
        }
        return { isFile: () => entry.file === true, isSocket: () => entry.socket === true, nlink: entry.nlink ?? 1 };
      }) as unknown as typeof stat);
    }

    it('says the socket folder was replaced when the Hub holds the CLI and a deleted folder', async () => {
      // access() fails for every path: the host CLI is mounted but no socket answers anywhere.
      statSays({ [CLI_PATH]: { file: true }, [SOCKET_FOLDER]: { nlink: 0 } });

      const status = await service.getStatus();

      expect(status).toMatchObject({ installed: false, connected: false, nodeFqdn: null, socketProblem: 'socket-folder-replaced' });
      // Its own container would join the tailnet as a second device beside the host's.
      expect(status.canStart).toBe(false);
    });

    it('says only that the socket is missing when the folder was never deleted', async () => {
      statSays({ [CLI_PATH]: { file: true }, [SOCKET_FOLDER]: { nlink: 2 } });

      expect((await service.getStatus()).socketProblem).toBe('socket-not-found');
    });

    it('says only that the socket is missing when the compose file mounts no folder at all', async () => {
      statSays({ [CLI_PATH]: { file: true } });

      expect((await service.getStatus()).socketProblem).toBe('socket-not-found');
    });

    it.each([HOST_TAILSCALE_SOCKETS[0], HOST_TAILSCALE_SOCKETS[1]])(
      'does not call a socket missing when one is there but the Hub cannot use it (%s)',
      async (socket) => {
        // A socket the Hub's user cannot open, or one whose CLI fails: access() and `tailscale version` said no, stat() sees it.
        statSays({ [CLI_PATH]: { file: true }, [SOCKET_FOLDER]: { nlink: 0 }, [socket]: { socket: true } });

        expect((await service.getStatus()).socketProblem).toBeNull();
      },
    );

    it('has nothing to say on a host with no Tailscale CLI', async () => {
      statSays({ [SOCKET_FOLDER]: { nlink: 0 } });

      expect(await service.getStatus()).toMatchObject({ installed: false, socketProblem: null, canStart: true });
    });

    it("has nothing to say where Docker made an empty folder in the CLI mount's place", async () => {
      // Docker Desktop's VM, or a Linux host without Tailscale: the source of the bind did not exist.
      // A folder passes an executable check, so only its type shows there is no CLI.
      statSays({ [CLI_PATH]: { file: false, nlink: 2 }, [SOCKET_FOLDER]: { nlink: 0 } });

      expect(await service.getStatus()).toMatchObject({ installed: false, socketProblem: null, canStart: true });
    });

    it('reports no problem while a socket answers, whichever folder it is in', async () => {
      statSays({ [CLI_PATH]: { file: true }, [SOCKET_FOLDER]: { nlink: 0 } });
      // The stale folder is there, but the parent bind reaches the folder systemd made: the Hub works.
      vi.mocked(access).mockImplementation(async (file) => {
        if (file !== CLI_PATH && file !== HOST_TAILSCALE_SOCKETS[1]) {
          throw new Error('ENOENT');
        }
      });
      execFileMock.mockImplementation(
        (_cmd: string, args: string[], _opts: unknown, cb: (err: Error | null, stdout?: string, stderr?: string) => void) => {
          process.nextTick(() => cb(null, args.includes('version') ? '1.98.2\n' : runningStatusJson, ''));
        },
      );

      const status = await service.getStatus();

      expect(status.connected).toBe(true);
      expect(status.socketProblem ?? null).toBeNull();
    });
  });

  describe("on the host's own tailscaled", () => {
    // tailscale 1.98.2 refusing the flags the Hub used to pass, on a host with Tailscale SSH and an operator set.
    // Two warnings with help links come first, and the command it suggests names the login server.
    const REFUSED_UP_STDERR = [
      'Warning: IPv6 forwarding is disabled.',
      'Subnet routes and exit nodes may not work correctly.',
      'See https://tailscale.com/s/ip-forwarding',
      'Warning: UDP GRO forwarding is suboptimally configured on eth0, UDP forwarding throughput capability will increase with a configuration change.',
      'See https://tailscale.com/s/ethtool-config-udp-gro',
      "Error: changing settings via 'tailscale up' requires mentioning all",
      'non-default flags. To proceed, either re-run your command with --reset or',
      'use the command below to explicitly mention the current value of',
      'all non-default settings:',
      '',
      '\ttailscale up --accept-routes --advertise-routes=172.18.0.0/16,172.19.0.0/16 --login-server=https://controlplane.tailscale.com --operator=hub --ssh',
      '',
    ].join('\n');

    type ExecCallback = (err: Error | null, stdout?: string, stderr?: string) => void;

    /** A host tailscaled in `backendState`, answering `up` with `onUp`; every call lands in `execFileMock.mock.calls`. */
    function hostTailscaled(backendState: string, onUp: (args: string[], cb: ExecCallback) => void) {
      vi.mocked(access).mockResolvedValue(undefined);
      let state = backendState;
      execFileMock.mockImplementation((cmd: string, args: string[], _opts: unknown, cb: ExecCallback) => {
        if (cmd !== '/usr/bin/tailscale') {
          process.nextTick(() => cb(new Error('unexpected'), '', ''));
          return;
        }
        if (args[0] === 'version') {
          process.nextTick(() => cb(null, '1.98.2\n', ''));
          return;
        }
        if (args[0] === 'status') {
          process.nextTick(() => cb(null, JSON.stringify({ BackendState: state, Version: '1.98.2' }), ''));
          return;
        }
        if (args[0] === 'up') {
          onUp(args, (err, stdout, stderr) => {
            if (!err) state = 'Running';
            cb(err, stdout, stderr);
          });
          return;
        }
        process.nextTick(() => cb(new Error('unexpected'), '', ''));
      });
    }

    const upCalls = () => execFileMock.mock.calls.filter(([, args]: [string, string[]]) => args[0] === 'up').map(([, args]) => args);

    it('brings the tailnet back after Disconnect with a bare tailscale up, which changes no setting', async () => {
      hostTailscaled('Stopped', (_args, cb) => process.nextTick(() => cb(null, '', '')));

      const result = await service.startAuth();

      expect(result).toEqual({ authUrl: '', reconnected: true });
      expect(upCalls()).toEqual([['up']]);
    });

    it('never names the route or login-server flags the sidecar gets', async () => {
      hostTailscaled('NeedsLogin', (_args, cb) =>
        process.nextTick(() => cb(null, '', '\nTo authenticate, visit:\n\n\thttps://login.tailscale.com/a/test-auth\n\n')),
      );

      const result = await service.startAuth();

      expect(result.authUrl).toBe('https://login.tailscale.com/a/test-auth');
      expect(upCalls()).toEqual([['up']]);
    });

    it("ignores HUB_TAILSCALE_EXTRA_ARGS, which holds the sidecar's routes", async () => {
      process.env.HUB_TAILSCALE_EXTRA_ARGS = '--login-server=https://controlplane.tailscale.com --accept-routes --advertise-routes=172.18.0.0/16';
      hostTailscaled('Stopped', (_args, cb) => process.nextTick(() => cb(null, '', '')));

      await service.startAuth();

      expect(upCalls()).toEqual([['up']]);
    });

    it("does not take the login server in tailscaled's refusal for a sign-in link, and logs the refusal", async () => {
      const logged = vi.spyOn((service as any).logger, 'error').mockImplementation(() => undefined);
      hostTailscaled('Stopped', (args, cb) =>
        process.nextTick(() =>
          cb(
            Object.assign(new Error(`Command failed: /usr/bin/tailscale ${args.join(' ')}\n${REFUSED_UP_STDERR}`), {
              stdout: '',
              stderr: REFUSED_UP_STDERR,
            }),
            '',
            REFUSED_UP_STDERR,
          ),
        ),
      );

      await expect(service.startAuth()).rejects.toThrow('Failed to start Tailscale auth');
      expect(logged).toHaveBeenCalledWith(expect.stringContaining('requires mentioning all'));
    });

    it('drops the cached status once a bare up brought the tailnet back', async () => {
      hostTailscaled('Stopped', (_args, cb) => process.nextTick(() => cb(null, '', '')));
      expect((await service.getStatusCached()).backendState).toBe('Stopped');

      await service.startAuth();

      expect((await service.getStatusCached()).backendState).toBe('Running');
    });

    it('connectWithAuthKey adds no sidecar flags either', async () => {
      hostTailscaled('NeedsLogin', (_args, cb) => process.nextTick(() => cb(null, '', '')));

      await service.connectWithAuthKey('tskey-auth-testkey');

      expect(upCalls()).toEqual([['up', '--auth-key', 'tskey-auth-testkey']]);
    });

    /** Refuses every `up` that does not restate the settings in REFUSED_UP_STDERR's suggested command. */
    const RESTATED = [
      '--accept-routes',
      '--advertise-routes=172.18.0.0/16,172.19.0.0/16',
      '--login-server=https://controlplane.tailscale.com',
      '--operator=hub',
      '--ssh',
    ];
    function refuseUnlessRestated(args: string[], cb: ExecCallback, onAccepted: ExecCallback) {
      if (RESTATED.every((flag) => args.includes(flag))) {
        onAccepted(null);
        return;
      }
      const message = `Command failed: /usr/bin/tailscale ${args.join(' ')}\n${REFUSED_UP_STDERR}`;
      process.nextTick(() => cb(Object.assign(new Error(message), { stdout: '', stderr: REFUSED_UP_STDERR }), '', REFUSED_UP_STDERR));
    }

    it('signs a logged-out host back in by restating the settings tailscaled says a bare up left out', async () => {
      vi.spyOn((service as any).logger, 'warn').mockImplementation(() => undefined);
      const prompt = '\nTo authenticate, visit:\n\n\thttps://login.tailscale.com/a/after-restate\n\n';
      hostTailscaled('NeedsLogin', (args, cb) => refuseUnlessRestated(args, cb, () => process.nextTick(() => cb(null, '', prompt))));

      const result = await service.startAuth();

      expect(result.authUrl).toBe('https://login.tailscale.com/a/after-restate');
      expect(upCalls()).toEqual([['up'], ['up', ...RESTATED]]);
    });

    it('connectWithAuthKey restates the same settings and keeps the key, without logging it', async () => {
      const warned = vi.spyOn((service as any).logger, 'warn').mockImplementation(() => undefined);
      // tailscaled's suggestion repeats the flags it was given first, the key included.
      const refusedWithKey = REFUSED_UP_STDERR.replace(
        '\ttailscale up --accept-routes',
        '\ttailscale up --auth-key=tskey-auth-testkey --accept-routes',
      );
      hostTailscaled('NeedsLogin', (args, cb) => {
        if (RESTATED.every((flag) => args.includes(flag))) {
          process.nextTick(() => cb(null, '', ''));
          return;
        }
        const message = `Command failed: /usr/bin/tailscale ${args.join(' ')}\n${refusedWithKey}`;
        process.nextTick(() => cb(Object.assign(new Error(message), { stdout: '', stderr: refusedWithKey }), '', refusedWithKey));
      });

      await service.connectWithAuthKey('tskey-auth-testkey');

      expect(upCalls()).toEqual([
        ['up', '--auth-key', 'tskey-auth-testkey'],
        ['up', '--auth-key', 'tskey-auth-testkey', ...RESTATED],
      ]);
      expect(warned.mock.calls.flat().join('\n')).not.toContain('tskey-auth-testkey');
    });

    it('keeps the auth key out of the error and the log when tailscale up fails', async () => {
      const logged = vi.spyOn((service as any).logger, 'error').mockImplementation(() => undefined);
      hostTailscaled('NeedsLogin', (args, cb) => {
        const stderr = 'backend error: invalid key: unable to validate API key\n';
        process.nextTick(() =>
          cb(Object.assign(new Error(`Command failed: /usr/bin/tailscale ${args.join(' ')}\n${stderr}`), { stdout: '', stderr }), '', stderr),
        );
      });

      const failure = await service.connectWithAuthKey('tskey-auth-secret123').catch((error: Error) => error);

      expect(failure).toBeInstanceOf(Error);
      expect((failure as Error).message).not.toContain('tskey-auth-secret123');
      expect(logged).toHaveBeenCalledWith(expect.stringContaining('invalid key'));
      expect(logged.mock.calls.flat().join('\n')).not.toContain('tskey-auth-secret123');
    });
  });

  it('getStatusCached does not keep a read that began before an invalidation', async () => {
    let finishStaleRead: (status: unknown) => void = () => undefined;
    const getStatus = vi
      .spyOn(service, 'getStatus')
      .mockImplementationOnce(() => new Promise((resolve) => (finishStaleRead = resolve as (status: unknown) => void)))
      .mockResolvedValue({ backendState: 'Running' } as never);

    const staleRead = service.getStatusCached();
    (service as any).invalidateStatusCache();
    finishStaleRead({ backendState: 'Stopped' });
    await staleRead;

    expect((await service.getStatusCached()).backendState).toBe('Running');
    expect(getStatus).toHaveBeenCalledTimes(2);
  });

  it('does not take a login server given after a space for a sign-in link either', async () => {
    // The sidecar still names HUB_TAILSCALE_EXTRA_ARGS, and the exec error repeats the command.
    process.env.HUB_TAILSCALE_EXTRA_ARGS = '--login-server https://headscale.example.com';
    vi.spyOn((service as any).logger, 'error').mockImplementation(() => undefined);
    execFileMock.mockImplementation(
      (cmd: string, args: string[], _opts: unknown, cb: (err: Error | null, stdout?: string, stderr?: string) => void) => {
        if (cmd === 'docker' && args[1] === 'hub-tailscale' && args[3] === 'version') {
          process.nextTick(() => cb(null, '1.98.2', ''));
          return;
        }
        if (cmd === 'docker' && args.includes('status')) {
          process.nextTick(() => cb(null, JSON.stringify({ BackendState: 'NeedsLogin' }), ''));
          return;
        }
        if (cmd === 'docker' && args.includes('up')) {
          const stderr = 'Error: something went wrong\n';
          process.nextTick(() =>
            cb(Object.assign(new Error(`Command failed: ${cmd} ${args.join(' ')}\n${stderr}`), { stdout: '', stderr }), '', stderr),
          );
          return;
        }
        process.nextTick(() => cb(new Error('unexpected'), '', ''));
      },
    );

    await expect(service.startAuth()).rejects.toThrow('Failed to start Tailscale auth');
  });

  it('connectWithAuthKey invokes tailscale up via sidecar (includes --reset)', async () => {
    execFileMock.mockImplementation(
      (cmd: string, args: string[], _opts: unknown, cb: (err: Error | null, stdout?: string, stderr?: string) => void) => {
        if (cmd === 'docker' && args[1] === 'hub-tailscale' && args[3] === 'version') {
          process.nextTick(() => cb(null, '1.82.0', ''));
          return;
        }
        if (cmd === 'docker' && args.includes('up') && args.includes('--auth-key')) {
          process.nextTick(() => cb(null, '', ''));
          return;
        }
        process.nextTick(() => cb(new Error('unexpected'), '', ''));
      },
    );

    await service.connectWithAuthKey('tskey-auth-testkey');

    expect(execFileMock).toHaveBeenCalledWith(
      'docker',
      [
        'exec',
        'hub-tailscale',
        'tailscale',
        'up',
        '--reset',
        '--auth-key',
        'tskey-auth-testkey',
        '--login-server=https://controlplane.tailscale.com',
        '--accept-routes',
      ],
      expect.objectContaining({ timeout: 120_000 }),
      expect.any(Function),
    );
  });

  it('prepends the Tailscale control server when custom extra args omit one', async () => {
    process.env.HUB_TAILSCALE_EXTRA_ARGS = '--accept-routes --advertise-routes=10.0.0.0/24';

    execFileMock.mockImplementation(
      (cmd: string, args: string[], _opts: unknown, cb: (err: Error | null, stdout?: string, stderr?: string) => void) => {
        if (cmd === 'docker' && args[1] === 'hub-tailscale' && args[3] === 'version') {
          process.nextTick(() => cb(null, '1.82.0', ''));
          return;
        }
        if (cmd === 'docker' && args.includes('up') && args.includes('--auth-key')) {
          process.nextTick(() => cb(null, '', ''));
          return;
        }
        process.nextTick(() => cb(new Error('unexpected'), '', ''));
      },
    );

    await service.connectWithAuthKey('tskey-auth-testkey');

    const upCall = execFileMock.mock.calls.find(([cmd, args]: [string, string[]]) => cmd === 'docker' && args.includes('up'));
    expect(upCall?.[1]).toContain('--login-server=https://controlplane.tailscale.com');
  });

  it('preserves an explicit login server override in custom extra args', async () => {
    process.env.HUB_TAILSCALE_EXTRA_ARGS = '--login-server=https://headscale.example --accept-routes';

    execFileMock.mockImplementation(
      (cmd: string, args: string[], _opts: unknown, cb: (err: Error | null, stdout?: string, stderr?: string) => void) => {
        if (cmd === 'docker' && args[1] === 'hub-tailscale' && args[3] === 'version') {
          process.nextTick(() => cb(null, '1.82.0', ''));
          return;
        }
        if (cmd === 'docker' && args.includes('up') && args.includes('--auth-key')) {
          process.nextTick(() => cb(null, '', ''));
          return;
        }
        process.nextTick(() => cb(new Error('unexpected'), '', ''));
      },
    );

    await service.connectWithAuthKey('tskey-auth-testkey');

    const upCall = execFileMock.mock.calls.find(([cmd, args]: [string, string[]]) => cmd === 'docker' && args.includes('up'));
    expect(upCall?.[1]).toContain('--login-server=https://headscale.example');
    expect(upCall?.[1]).not.toContain('--login-server=https://controlplane.tailscale.com');
  });

  it('connectWithAuthKey does not include --reset on host strategy', async () => {
    vi.mocked(access).mockResolvedValue(undefined); // binary + socket accessible

    execFileMock.mockImplementation(
      (cmd: string, args: string[], _opts: unknown, cb: (err: Error | null, stdout?: string, stderr?: string) => void) => {
        if (cmd === '/usr/bin/tailscale' && args.includes('version')) {
          process.nextTick(() => cb(null, '1.82.0\n', ''));
          return;
        }
        if (cmd === '/usr/bin/tailscale' && args.includes('up') && args.includes('--auth-key')) {
          process.nextTick(() => cb(null, '', ''));
          return;
        }
        process.nextTick(() => cb(new Error('unexpected'), '', ''));
      },
    );

    await service.connectWithAuthKey('tskey-auth-testkey');

    const upCall = execFileMock.mock.calls.find(([cmd, args]: [string, string[]]) => cmd === '/usr/bin/tailscale' && args.includes('up'));
    expect(upCall).toBeDefined();
    expect(upCall[1]).toContain('--auth-key');
    expect(upCall[1]).not.toContain('--reset');
  });

  describe('the Docker bridge routes an older Hub advertised on a host Tailscale client', () => {
    /** Host strategy with `debug prefs` answering `prefs` (or failing when it is an Error). */
    function hostWithPrefs(prefs: unknown) {
      vi.mocked(access).mockResolvedValue(undefined);
      execFileMock.mockImplementation(
        (cmd: string, args: string[], _opts: unknown, cb: (err: Error | null, stdout?: string, stderr?: string) => void) => {
          if (cmd === '/usr/bin/tailscale' && args.includes('version')) {
            process.nextTick(() => cb(null, '1.82.0\n', ''));
            return;
          }
          if (cmd === '/usr/bin/tailscale' && args[0] === 'debug' && args[1] === 'prefs') {
            if (prefs instanceof Error) process.nextTick(() => cb(prefs, '', ''));
            else process.nextTick(() => cb(null, JSON.stringify(prefs), ''));
            return;
          }
          if (cmd === '/usr/bin/tailscale' && args.includes('up')) {
            process.nextTick(() => cb(null, '', ''));
            return;
          }
          process.nextTick(() => cb(new Error('unexpected'), '', ''));
        },
      );
    }

    async function upArgs(): Promise<string[]> {
      await service.connectWithAuthKey('tskey-auth-testkey');
      const upCall = execFileMock.mock.calls.find(([cmd, args]: [string, string[]]) => cmd === '/usr/bin/tailscale' && args.includes('up'));
      return upCall?.[1] ?? [];
    }

    // Without the flag, `tailscale up` on a host that has those routes refuses to run at all
    // ("requires mentioning all non-default flags"), checked against tailscale 1.104.7.
    it("restates the host's routes without the retired two, keeping the owner's own and the exit node", async () => {
      hostWithPrefs({ AdvertiseRoutes: ['0.0.0.0/0', '::/0', '172.18.0.0/16', '172.19.0.0/16', '10.5.0.0/24'] });

      expect(await upArgs()).toContain('--advertise-routes=0.0.0.0/0,::/0,10.5.0.0/24');
    });

    it('clears the routes when the retired two were all the host advertised', async () => {
      hostWithPrefs({ AdvertiseRoutes: ['172.18.0.0/16', '172.19.0.0/16'] });

      expect(await upArgs()).toContain('--advertise-routes=');
    });

    it("leaves the host's routes alone when it advertises none of the retired two", async () => {
      hostWithPrefs({ AdvertiseRoutes: ['10.5.0.0/24'] });

      expect((await upArgs()).some((arg) => arg.startsWith('--advertise-routes'))).toBe(false);
    });

    it('adds no route flag when the prefs cannot be read', async () => {
      hostWithPrefs(new Error('permission denied'));

      expect((await upArgs()).some((arg) => arg.startsWith('--advertise-routes'))).toBe(false);
    });

    // HUB_TAILSCALE_EXTRA_ARGS is the sidecar's (CI-Hub#2548): on the host it neither adds routes nor stops the withdrawal.
    it('ignores HUB_TAILSCALE_EXTRA_ARGS on the host, and still withdraws the retired two', async () => {
      process.env.HUB_TAILSCALE_EXTRA_ARGS = '--accept-routes --advertise-routes=172.18.0.0/16';
      hostWithPrefs({ AdvertiseRoutes: ['172.18.0.0/16', '172.19.0.0/16', '10.5.0.0/24'] });

      const args = await upArgs();
      expect(args.filter((arg) => arg.startsWith('--advertise-routes'))).toEqual(['--advertise-routes=10.5.0.0/24']);
      expect(args).not.toContain('--accept-routes');
    });

    // tailscaled names the routes it holds now when it refuses; rerunning that as it stands would put
    // the retired two back.
    it("keeps the withdrawal when tailscaled refuses the up and the Hub restates the host's settings", async () => {
      hostWithPrefs({ AdvertiseRoutes: ['172.18.0.0/16', '172.19.0.0/16', '10.5.0.0/24'] });
      const refusal = [
        "Error: changing settings via 'tailscale up' requires mentioning all",
        'non-default flags. To proceed, either re-run your command with --reset or',
        'use the command below to explicitly mention the current value of',
        'all non-default settings:',
        '',
        '\ttailscale up --advertise-routes=172.18.0.0/16,172.19.0.0/16,10.5.0.0/24 --operator=hub --ssh',
        '',
      ].join('\n');
      const fallback = execFileMock.getMockImplementation();
      let refused = false;
      execFileMock.mockImplementation(
        (cmd: string, args: string[], opts: unknown, cb: (err: Error | null, stdout?: string, stderr?: string) => void) => {
          if (cmd === '/usr/bin/tailscale' && args[0] === 'up' && !refused) {
            refused = true;
            process.nextTick(() => cb(Object.assign(new Error('exit status 1'), { stderr: refusal }), '', refusal));
            return;
          }
          return fallback?.(cmd, args, opts, cb);
        },
      );

      await service.connectWithAuthKey('tskey-auth-testkey');

      const ups = execFileMock.mock.calls
        .filter(([cmd, args]: [string, string[]]) => cmd === '/usr/bin/tailscale' && args[0] === 'up')
        .map(([, args]) => args);
      expect(ups).toHaveLength(2);
      expect(ups[1]).toEqual(['up', '--auth-key', 'tskey-auth-testkey', '--operator=hub', '--ssh', '--advertise-routes=10.5.0.0/24']);
    });

    it('applies to startAuth too', async () => {
      hostWithPrefs({ AdvertiseRoutes: ['172.18.0.0/16', '172.19.0.0/16'] });

      await service.startAuth().catch(() => undefined);
      const upCall = execFileMock.mock.calls.find(([cmd, args]: [string, string[]]) => cmd === '/usr/bin/tailscale' && args.includes('up'));
      expect(upCall?.[1]).toContain('--advertise-routes=');
    });
  });

  it('connectWithAuthKey waits for sidecar daemon before running tailscale up', async () => {
    const callOrder: string[] = [];
    execFileMock.mockImplementation(
      (cmd: string, args: string[], _opts: unknown, cb: (err: Error | null, stdout?: string, stderr?: string) => void) => {
        if (cmd === 'docker' && args[1] === 'hub-tailscale' && args[3] === 'version') {
          process.nextTick(() => cb(null, '1.82.0', ''));
          return;
        }
        if (cmd === 'docker' && args.includes('status') && args.includes('--json')) {
          callOrder.push('status');
          process.nextTick(() => cb(null, JSON.stringify({ BackendState: 'NeedsLogin' }), ''));
          return;
        }
        if (cmd === 'docker' && args.includes('up') && args.includes('--auth-key')) {
          callOrder.push('up');
          process.nextTick(() => cb(null, '', ''));
          return;
        }
        process.nextTick(() => cb(new Error('unexpected'), '', ''));
      },
    );

    await service.connectWithAuthKey('tskey-auth-testkey');

    expect(callOrder).toEqual(['status', 'up']);
  });

  it('connectWithAuthKey rejects invalid key prefix', async () => {
    await expect(service.connectWithAuthKey('not-a-key')).rejects.toThrow(/tskey-auth/);
  });

  it('startAuth waits for sidecar daemon before running tailscale up', async () => {
    const callOrder: string[] = [];
    execFileMock.mockImplementation(
      (cmd: string, args: string[], _opts: unknown, cb: (err: Error | null, stdout?: string, stderr?: string) => void) => {
        if (cmd === 'docker' && args[1] === 'hub-tailscale' && args[3] === 'version') {
          process.nextTick(() => cb(null, '1.82.0', ''));
          return;
        }
        if (cmd === 'docker' && args.includes('status') && args.includes('--json')) {
          callOrder.push('status');
          process.nextTick(() => cb(null, JSON.stringify({ BackendState: 'NeedsLogin' }), ''));
          return;
        }
        if (cmd === 'docker' && args.includes('up')) {
          callOrder.push('up');
          process.nextTick(() => cb(null, '', 'To authenticate, visit:\nhttps://login.tailscale.com/a/test-auth'));
          return;
        }
        process.nextTick(() => cb(new Error('unexpected'), '', ''));
      },
    );

    const result = await service.startAuth();
    expect(result.authUrl).toBe('https://login.tailscale.com/a/test-auth');
    expect(callOrder).toEqual(['status', 'status', 'up']);
  });

  it('startAuth reuses existing AuthURL from status without running tailscale up', async () => {
    const callOrder: string[] = [];
    execFileMock.mockImplementation(
      (cmd: string, args: string[], _opts: unknown, cb: (err: Error | null, stdout?: string, stderr?: string) => void) => {
        if (cmd === 'docker' && args[1] === 'hub-tailscale' && args[3] === 'version') {
          process.nextTick(() => cb(null, '1.82.0', ''));
          return;
        }
        if (cmd === 'docker' && args.includes('status') && args.includes('--json')) {
          callOrder.push('status');
          process.nextTick(() => cb(null, JSON.stringify({ BackendState: 'NeedsLogin', AuthURL: 'https://login.tailscale.com/a/existing' }), ''));
          return;
        }
        if (cmd === 'docker' && args.includes('up')) {
          callOrder.push('up');
          process.nextTick(() => cb(null, '', 'To authenticate, visit:\nhttps://login.tailscale.com/a/test-auth'));
          return;
        }
        process.nextTick(() => cb(new Error('unexpected'), '', ''));
      },
    );

    const result = await service.startAuth();
    expect(result.authUrl).toBe('https://login.tailscale.com/a/existing');
    expect(callOrder).toEqual(['status', 'status']);
  });

  it('startAuth extracts auth URL when tailscale up exits non-zero with output', async () => {
    let statusCallCount = 0;
    execFileMock.mockImplementation(
      (cmd: string, args: string[], _opts: unknown, cb: (err: Error | null, stdout?: string, stderr?: string) => void) => {
        if (cmd === 'docker' && args[1] === 'hub-tailscale' && args[3] === 'version') {
          process.nextTick(() => cb(null, '1.82.0', ''));
          return;
        }
        if (cmd === 'docker' && args.includes('status') && args.includes('--json')) {
          statusCallCount++;
          if (statusCallCount === 1) {
            process.nextTick(() => cb(null, JSON.stringify({ BackendState: 'NoState' }), ''));
          } else {
            process.nextTick(() => cb(null, JSON.stringify({ BackendState: 'NeedsLogin' }), ''));
          }
          return;
        }
        if (cmd === 'docker' && args.includes('up')) {
          const err = Object.assign(new Error('Command failed'), {
            stderr: 'To authenticate, visit:\nhttps://login.tailscale.com/a/test-auth',
            stdout: '',
          });
          process.nextTick(() => cb(err, '', 'To authenticate, visit:\nhttps://login.tailscale.com/a/test-auth'));
          return;
        }
        process.nextTick(() => cb(new Error('unexpected'), '', ''));
      },
    );

    const result = await service.startAuth();
    expect(result.authUrl).toBe('https://login.tailscale.com/a/test-auth');
  });

  it('startAuth extracts auth URL for custom login-server host', async () => {
    process.env.HUB_TAILSCALE_EXTRA_ARGS = '--login-server=https://headscale.example --accept-routes';

    execFileMock.mockImplementation(
      (cmd: string, args: string[], _opts: unknown, cb: (err: Error | null, stdout?: string, stderr?: string) => void) => {
        if (cmd === 'docker' && args[1] === 'hub-tailscale' && args[3] === 'version') {
          process.nextTick(() => cb(null, '1.82.0', ''));
          return;
        }
        if (cmd === 'docker' && args.includes('up')) {
          process.nextTick(() => cb(null, '', 'To authenticate, visit:\nhttps://headscale.example/register/test-auth'));
          return;
        }
        process.nextTick(() => cb(new Error('unexpected'), '', ''));
      },
    );

    const result = await service.startAuth();
    expect(result.authUrl).toBe('https://headscale.example/register/test-auth');
  });

  it('startAuth checks status via the same strategy used for tailscale up', async () => {
    let accessCalls = 0;
    vi.mocked(access).mockImplementation(async () => {
      accessCalls++;
      if (accessCalls <= 2) {
        throw new Error('ENOENT');
      }
    });

    execFileMock.mockImplementation(
      (cmd: string, args: string[], _opts: unknown, cb: (err: Error | null, stdout?: string, stderr?: string) => void) => {
        if (cmd === '/usr/bin/tailscale' && args.includes('version')) {
          process.nextTick(() => cb(null, '1.82.0\n', ''));
          return;
        }
        if (cmd === '/usr/bin/tailscale' && args.includes('status') && args.includes('--json')) {
          process.nextTick(() => cb(null, JSON.stringify({ BackendState: 'Running', Version: '1.82.0' }), ''));
          return;
        }
        if (cmd === 'docker' && args[1] === 'hub-tailscale' && args[3] === 'version') {
          process.nextTick(() => cb(null, '1.82.0', ''));
          return;
        }
        if (cmd === 'docker' && args.includes('up')) {
          (service as any).strategyCache = { value: 'sidecar', expires: Date.now() - 1 };
          process.nextTick(() => cb(null, '', ''));
          return;
        }
        if (cmd === 'docker' && args.includes('status') && args.includes('--json')) {
          process.nextTick(() => cb(null, JSON.stringify({ BackendState: 'Running', Version: '1.82.0' }), ''));
          return;
        }
        process.nextTick(() => cb(new Error('unexpected'), '', ''));
      },
    );

    const result = await service.startAuth();
    expect(result.authUrl).toBe('');

    const dockerStatusCalls = execFileMock.mock.calls.filter(
      ([cmd, args]: [string, string[]]) => cmd === 'docker' && args.includes('status') && args.includes('--json'),
    );
    const hostStatusCalls = execFileMock.mock.calls.filter(
      ([cmd, args]: [string, string[]]) => cmd === '/usr/bin/tailscale' && args.includes('status') && args.includes('--json'),
    );

    expect(dockerStatusCalls.length).toBeGreaterThan(0);
    expect(hostStatusCalls.length).toBe(0);
  });

  it('startAuth preserves tailscale up output when post-up status check fails', async () => {
    execFileMock.mockImplementation(
      (cmd: string, args: string[], _opts: unknown, cb: (err: Error | null, stdout?: string, stderr?: string) => void) => {
        if (cmd === 'docker' && args[1] === 'hub-tailscale' && args[3] === 'version') {
          process.nextTick(() => cb(null, '1.82.0', ''));
          return;
        }
        if (cmd === 'docker' && args.includes('up')) {
          process.nextTick(() => cb(null, 'tailscale up completed with no auth URL', 'NeedsLogin state detected'));
          return;
        }
        if (cmd === 'docker' && args.includes('status') && args.includes('--json')) {
          const err = Object.assign(new Error('status command failed'), {
            stderr: 'transient tailscale status failure',
            stdout: '',
          });
          process.nextTick(() => cb(err, '', 'transient tailscale status failure'));
          return;
        }
        process.nextTick(() => cb(new Error('unexpected'), '', ''));
      },
    );

    await expect(service.startAuth()).rejects.toThrow('Failed to start Tailscale auth. Check server logs for details.');
  });

  describe('getServicesNodeStatus', () => {
    type ExecCallback = (err: Error | null, stdout?: string, stderr?: string) => void;

    it("reads a Hub without the Services container as not installed, and doesn't warn", async () => {
      // What `docker exec` answers on a Hub that uses the host's Tailscale: no container, nothing on stdout.
      execFileMock.mockImplementation((_cmd: string, _args: string[], _opts: unknown, cb: ExecCallback) => {
        process.nextTick(() => cb(new Error('Error response from daemon: No such container: hub-tailscale'), '', ''));
      });
      const warned = vi.spyOn((service as any).logger, 'warn').mockImplementation(() => undefined);

      const node = await service.getServicesNodeStatus();

      expect(node).toMatchObject({ installed: false, connected: false, nodeFqdn: null });
      expect(warned).not.toHaveBeenCalled();
    });

    it('still reads the JSON `tailscale status` prints while it exits 1, signed out', async () => {
      execFileMock.mockImplementation((_cmd: string, _args: string[], _opts: unknown, cb: ExecCallback) => {
        process.nextTick(() => cb(new Error('exit status 1'), JSON.stringify({ BackendState: 'NeedsLogin', Version: '1.98.2' }), ''));
      });

      const node = await service.getServicesNodeStatus();

      expect(node).toMatchObject({ installed: true, connected: false, backendState: 'NeedsLogin' });
    });

    it('warns about output it cannot read', async () => {
      execFileMock.mockImplementation((_cmd: string, _args: string[], _opts: unknown, cb: ExecCallback) => {
        process.nextTick(() => cb(null, '{"BackendState": ', ''));
      });
      const warned = vi.spyOn((service as any).logger, 'warn').mockImplementation(() => undefined);

      const node = await service.getServicesNodeStatus();

      expect(node).toMatchObject({ installed: true, connected: false });
      expect(warned).toHaveBeenCalledWith(expect.stringContaining('Failed to parse tailscale status JSON'));
    });
  });

  describe('getServicesNodeAdvertised', () => {
    type ExecCallback = (err: Error | null, stdout?: string, stderr?: string) => void;
    const answer = (error: Error | null, stdout: string) =>
      execFileMock.mockImplementation((_cmd: string, _args: string[], _opts: unknown, cb: ExecCallback) => {
        process.nextTick(() => cb(error, stdout, ''));
      });

    it.each([
      ['what the node advertises', '{"AdvertiseServices":["svc:memory"]}', ['svc:memory']],
      ['null, as tailscale 1.106.6 printed it after `up --force-reauth`, as none', '{"AdvertiseServices":null}', []],
    ])('reads %s', async (_name, prefs, names) => {
      answer(null, prefs);
      expect(await service.getServicesNodeAdvertised()).toEqual(new Set(names));
    });

    it('is null when the prefs cannot be read', async () => {
      vi.spyOn((service as any).logger, 'warn').mockImplementation(() => undefined);
      answer(new Error('exit status 1'), '');
      expect(await service.getServicesNodeAdvertised()).toBeNull();
    });
  });

  describe('waitForSidecarDaemon', () => {
    it('returns immediately when daemon responds (including non-zero exits like NeedsLogin)', async () => {
      execFileMock.mockImplementation(
        (_cmd: string, _args: string[], _opts: unknown, cb: (err: Error | null, stdout?: string, stderr?: string) => void) => {
          // NeedsLogin: daemon responds but exits non-zero — "ready enough"
          process.nextTick(() => cb(new Error('exit code 1'), '', '{"BackendState":"NeedsLogin"}'));
        },
      );

      await (service as any).waitForSidecarDaemon(3, 0);
      expect(execFileMock).toHaveBeenCalledTimes(1);
    });

    it('retries on socket-not-ready errors (EOF) until daemon responds', async () => {
      let callCount = 0;
      execFileMock.mockImplementation(
        (_cmd: string, _args: string[], _opts: unknown, cb: (err: Error | null, stdout?: string, stderr?: string) => void) => {
          callCount++;
          if (callCount < 3) {
            process.nextTick(() => cb(new Error('read unix /var/run/tailscale/tailscaled.sock: EOF'), '', ''));
          } else {
            process.nextTick(() => cb(null, JSON.stringify({ BackendState: 'Running' }), ''));
          }
        },
      );

      await (service as any).waitForSidecarDaemon(5, 0);
      expect(callCount).toBe(3);
    });

    it('throws after exhausting all retry attempts on persistent EOF', async () => {
      execFileMock.mockImplementation(
        (_cmd: string, _args: string[], _opts: unknown, cb: (err: Error | null, stdout?: string, stderr?: string) => void) => {
          process.nextTick(() => cb(new Error('EOF'), '', ''));
        },
      );

      await expect((service as any).waitForSidecarDaemon(3, 0)).rejects.toThrow(/not ready/);
      expect(execFileMock).toHaveBeenCalledTimes(3);
    });
  });

  describe('a sidecar command that runs past its time limit', () => {
    type ExecCallback = (err: Error | null, stdout?: string, stderr?: string) => void;

    it('is reported as failed with its output, although Docker CLI 28 and 29 exit with code 0 when asked to stop', async () => {
      const { execFile } = await vi.importActual<typeof import('node:child_process')>('node:child_process');
      const docker = `process.on('SIGTERM', () => process.exit(0));
        console.error('Serve is not enabled on your tailnet.');
        setTimeout(() => {}, 30_000);`;
      execFileMock.mockImplementation((_cmd: string, _args: string[], options: object, cb: ExecCallback) =>
        execFile(process.execPath, ['-e', docker], { ...options, timeout: 1000 }, cb),
      );

      await expect(service.serveService('svc:notes', 'http://traefik:80')).rejects.toMatchObject({
        stderr: expect.stringContaining('Serve is not enabled on your tailnet.'),
      });
    });
  });

  describe('getHostPortServeUpstream', () => {
    const withStrategy = (value: 'host' | 'sidecar') => {
      (service as any).strategyCache = { value, expires: Date.now() + 60_000 };
    };

    it.each(['host', 'sidecar'] as const)(
      "names the host's address from the Hub's container with the %s tailscaled, not a name only containers resolve",
      async (strategy) => {
        withStrategy(strategy);
        hubPortProbeAddressMock.mockResolvedValue('172.17.0.1');
        await expect(service.getHostPortServeUpstream(8082)).resolves.toBe('http://172.17.0.1:8082');
      },
    );

    it("uses loopback for the host's tailscaled when the Hub itself runs on the host", async () => {
      withStrategy('host');
      hubPortProbeAddressMock.mockResolvedValue('127.0.0.1');
      await expect(service.getHostPortServeUpstream(8082)).resolves.toBe('http://127.0.0.1:8082');
    });

    it('keeps the sidecar off its own loopback when the Hub runs on the host', async () => {
      withStrategy('sidecar');
      hubPortProbeAddressMock.mockResolvedValue('127.0.0.1');
      await expect(service.getHostPortServeUpstream(8082)).resolves.toBe('http://host.docker.internal:8082');
    });

    it("names nothing when host.docker.internal doesn't resolve in the Hub's container", async () => {
      withStrategy('host');
      hubPortProbeAddressMock.mockResolvedValue(null);
      await expect(service.getHostPortServeUpstream(8082)).resolves.toBeNull();
    });
  });

  describe('disconnect on the sidecar', () => {
    type ExecCallback = (err: Error | null, stdout?: string, stderr?: string) => void;
    /** The sidecar answers `version`, so the strategy is sidecar; `logout` answers as given. */
    const sidecar = (logoutError: Error | null) => {
      execFileMock.mockImplementation((cmd: string, args: string[], _opts: unknown, cb: ExecCallback) => {
        if (cmd === 'docker' && args[0] === 'exec' && args[3] === 'version') return process.nextTick(() => cb(null, '1.106.6', ''));
        if (cmd === 'docker' && args[0] === 'exec' && args[3] === 'logout')
          return process.nextTick(() => cb(logoutError, '', logoutError ? 'timeout' : ''));
        if (cmd === 'docker' && (args[0] === 'restart' || (args[0] === 'exec' && args[2] === 'rm'))) return process.nextTick(() => cb(null, '', ''));
        process.nextTick(() => cb(new Error(`unexpected ${cmd} ${args.join(' ')}`), '', ''));
      });
    };
    const dockerCalls = () => execFileMock.mock.calls.filter((call) => call[0] === 'docker').map((call) => (call[1] as string[]).join(' '));

    it("signs the device out, since tailscaled is the container's main process and survives a kill", async () => {
      sidecar(null);

      await service.disconnect();

      expect(dockerCalls()).toContain('exec hub-tailscale tailscale logout');
      expect(dockerCalls().some((call) => call.startsWith('restart') || call.includes('kill'))).toBe(false);
    });

    it('removes the login and restarts the container when the logout fails', async () => {
      sidecar(new Error('exit status 1'));
      vi.spyOn((service as any).logger, 'warn').mockImplementation(() => undefined);

      await service.disconnect();

      const calls = dockerCalls();
      const removed = calls.indexOf('exec hub-tailscale rm -f /var/lib/tailscale/tailscaled.state');
      expect(removed).toBeGreaterThan(-1);
      expect(calls.indexOf('restart hub-tailscale')).toBeGreaterThan(removed);
    });
  });

  it('disconnect uses host strategy (tailscale down)', async () => {
    vi.mocked(access).mockResolvedValue(undefined); // binary + socket accessible

    execFileMock.mockImplementation(
      (cmd: string, args: string[], _opts: unknown, cb: (err: Error | null, stdout?: string, stderr?: string) => void) => {
        if (cmd === '/usr/bin/tailscale' && args.includes('version')) {
          process.nextTick(() => cb(null, '1.82.0\n', ''));
          return;
        }
        if (cmd === '/usr/bin/tailscale' && args.includes('down')) {
          process.nextTick(() => cb(null, '', ''));
          return;
        }
        process.nextTick(() => cb(new Error('unexpected'), '', ''));
      },
    );

    await service.disconnect();

    expect(execFileMock).toHaveBeenCalledWith('/usr/bin/tailscale', ['down'], expect.any(Object), expect.any(Function));
  });

  it('serveApp publishes a dedicated https port to the provided upstream', async () => {
    execFileMock.mockImplementation(
      (cmd: string, args: string[], _opts: unknown, cb: (err: Error | null, stdout?: string, stderr?: string) => void) => {
        if (cmd === 'docker' && args[1] === 'hub-tailscale' && args[3] === 'version') {
          process.nextTick(() => cb(null, '1.98.0', ''));
          return;
        }
        if (cmd === 'docker' && args.includes('serve') && args.includes('--https=3001')) {
          process.nextTick(() => cb(null, '', ''));
          return;
        }
        process.nextTick(() => cb(new Error('unexpected'), '', ''));
      },
    );

    await service.serveApp({
      appName: 'anything-llm',
      httpsPort: 3001,
      upstreamUrl: 'http://172.18.0.10:3001',
    });

    expect(execFileMock).toHaveBeenCalledWith(
      'docker',
      ['exec', 'hub-tailscale', 'tailscale', 'serve', '--bg', '--yes', '--https=3001', 'http://172.18.0.10:3001'],
      expect.any(Object),
      expect.any(Function),
    );
  });

  it('unservePort removes a dedicated https port mapping', async () => {
    execFileMock.mockImplementation(
      (cmd: string, args: string[], _opts: unknown, cb: (err: Error | null, stdout?: string, stderr?: string) => void) => {
        if (cmd === 'docker' && args[1] === 'hub-tailscale' && args[3] === 'version') {
          process.nextTick(() => cb(null, '1.98.0', ''));
          return;
        }
        if (cmd === 'docker' && args.includes('serve') && args.includes('--https=3001') && args.includes('off')) {
          process.nextTick(() => cb(null, '', ''));
          return;
        }
        process.nextTick(() => cb(new Error('unexpected'), '', ''));
      },
    );

    await expect(service.unservePort(3001)).resolves.toBe(true);

    expect(execFileMock).toHaveBeenCalledWith(
      'docker',
      ['exec', 'hub-tailscale', 'tailscale', 'serve', '--https=3001', 'off'],
      expect.any(Object),
      expect.any(Function),
    );
  });

  it('unservePort reports a failed removal instead of throwing, so the sync keeps the port as its own', async () => {
    execFileMock.mockImplementation(
      (cmd: string, args: string[], _opts: unknown, cb: (err: Error | null, stdout?: string, stderr?: string) => void) => {
        if (cmd === 'docker' && args[1] === 'hub-tailscale' && args[3] === 'version') {
          process.nextTick(() => cb(null, '1.98.0', ''));
          return;
        }
        process.nextTick(() => cb(new Error('Command failed: tailscale serve --https=3001 off'), '', 'error: handler does not exist\n'));
      },
    );

    await expect(service.unservePort(3001)).resolves.toBe(false);
  });

  /** Answers `serve status --json` from the sidecar with `stdout`; anything else is unexpected. */
  function mockSidecarServeStatus(stdout: string) {
    execFileMock.mockImplementation(
      (cmd: string, args: string[], _opts: unknown, cb: (err: Error | null, stdout?: string, stderr?: string) => void) => {
        if (cmd === 'docker' && args[1] === 'hub-tailscale' && args[3] === 'version') {
          process.nextTick(() => cb(null, '1.98.0', ''));
          return;
        }
        if (cmd === 'docker' && args.includes('serve') && args.includes('status') && args.includes('--json')) {
          process.nextTick(() => cb(null, stdout, ''));
          return;
        }
        process.nextTick(() => cb(new Error('unexpected'), '', ''));
      },
    );
  }

  it('getServeStatus reads the proxy target under Handlers, where tailscale actually prints it', async () => {
    // The fixture this replaced put `/` directly under the listener. Real output nests it under
    // `Handlers`, so the parser reported mount `Handlers` with no target and the sync re-ran
    // `tailscale serve` on every appliance every five minutes.
    mockSidecarServeStatus(CORE_6_SERVE_STATUS);

    await expect(service.getServeStatus()).resolves.toEqual({
      entries: [
        {
          service: '443',
          proto: 'https',
          mountPoint: '/',
          dest: 'http://localhost:5002',
          listenPort: 443,
          host: 'core-6.tailxyz.ts.net',
        },
      ],
    });
  });

  it('getServeStatus keeps a listener per node name so a stale pre-rename listener is not mistaken for the current one', async () => {
    mockSidecarServeStatus(CORE_17_SERVE_STATUS_AFTER_MANUAL_REPAIR);

    const { entries } = await service.getServeStatus();

    expect(entries.map((entry) => [entry.host, entry.listenPort, entry.mountPoint, entry.dest])).toEqual([
      ['bench-1.tailxyz.ts.net', 443, '/', 'http://localhost:5002'],
      ['core-17.tailxyz.ts.net', 443, '/', 'http://localhost:5002'],
    ]);
  });

  it('getServeStatus lists Tailscale Services apart from port listeners', async () => {
    mockSidecarServeStatus(JSON.stringify({ Services: { 'svc:bitboard': { Dest: 'http://172.18.0.11:3711' } } }));

    await expect(service.getServeStatus()).resolves.toEqual({
      entries: [
        {
          service: 'bitboard',
          proto: 'https',
          mountPoint: '/',
          dest: 'http://172.18.0.11:3711',
          rawServiceName: 'svc:bitboard',
        },
      ],
    });
  });

  describe('isServePermissionDenied', () => {
    it('recognises the operator refusal tailscale printed on beta-ms-a2, whether it arrives in the message or in stderr', () => {
      // Node puts stderr into `message` for execFile failures; the service also attaches it as
      // `stderr`, so either path must be enough.
      expect(isServePermissionDenied(new Error(`Command failed: ${HUB_SERVE_COMMAND}\n${SERVE_CONFIG_DENIED_STDERR}`))).toBe(true);
      expect(isServePermissionDenied(Object.assign(new Error(`Command failed: ${HUB_SERVE_COMMAND}`), { stderr: SERVE_CONFIG_DENIED_STDERR }))).toBe(
        true,
      );
    });

    it('does not claim a tailnet without HTTPS or a failed exec is a permission problem', () => {
      // Those failures have their own handling (the enable-Serve toast, the per-pass error log);
      // folding them into the once-only operator warning would hide them.
      expect(isServePermissionDenied(new Error('Serve is not enabled on your tailnet.'))).toBe(false);
      expect(isServePermissionDenied(new Error('Tailscale CLI unavailable (no host socket and no sidecar)'))).toBe(false);
      expect(isServePermissionDenied('serve config denied')).toBe(false);
    });
  });

  describe('servePermissionRemedy', () => {
    /** The command Settings → Network shows and copies, which the log line names too. */
    const commandFor = (uid: number) => servePermissionCommand(uid);

    /** Runs `command` in a real shell with a `sudo` that records its arguments instead of escalating. */
    async function runWithRecordingSudo(command: string): Promise<{ sudoCalls: string[]; exitedCleanly: boolean }> {
      // The backend test setup swaps `node:fs` for an in-memory volume, and this file mocks
      // `child_process`; the shell and its `sudo` stub need the real ones.
      const { execFileSync } = await vi.importActual<typeof import('node:child_process')>('node:child_process');
      const { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } = await vi.importActual<typeof import('node:fs')>('node:fs');
      const dir = mkdtempSync(join(tmpdir(), 'operator-remedy-'));
      try {
        const log = join(dir, 'sudo.log');
        writeFileSync(join(dir, 'sudo'), `#!/bin/sh\necho "$@" >> "${log}"\n`);
        chmodSync(join(dir, 'sudo'), 0o755);
        let exitedCleanly = true;
        try {
          execFileSync('sh', ['-c', command], { env: { PATH: `${dir}:/usr/bin:/bin` }, stdio: 'pipe' });
        } catch {
          exitedCleanly = false;
        }
        const sudoCalls = existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').filter(Boolean) : [];
        return { sudoCalls, exitedCleanly };
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }

    it("names the Hub's uid rather than $USER, which expands to whoever pastes it", () => {
      expect(servePermissionRemedy(1000)).toContain('id -nu 1000');
      expect(servePermissionRemedy(1000)).toContain('(the Hub runs as uid 1000)');
      expect(servePermissionRemedy(1000)).not.toContain('$USER');
    });

    it.skipIf(process.platform === 'win32')('sets the operator to the host account that owns the uid when pasted into a shell', async () => {
      await expect(runWithRecordingSudo(commandFor(0))).resolves.toEqual({ sudoCalls: ['tailscale set --operator=root'], exitedCleanly: true });
    });

    it.skipIf(process.platform === 'win32')(
      'runs nothing for a uid with no host account, where an empty --operator= would clear the operator the host already has',
      async () => {
        await expect(runWithRecordingSudo(commandFor(2_147_483_000))).resolves.toEqual({ sudoCalls: [], exitedCleanly: false });
      },
    );

    it('falls back to a placeholder where the platform has no uid', () => {
      expect(servePermissionRemedy(null)).toContain('sudo tailscale set --operator=<user>');
      expect(servePermissionCommand(null)).toBe('sudo tailscale set --operator=<user>');
    });

    it('logs the same command the Hub page copies, followed only by which uid it is for', () => {
      expect(servePermissionRemedy(1000)).toBe(`${servePermissionCommand(1000)} (the Hub runs as uid 1000)`);
    });
  });

  describe('servePermission', () => {
    it('reports no refusal until the sync records one', () => {
      expect(service.getServePermission()).toEqual({ denied: false, remedy: null, deniedSince: null });
    });

    it('keeps when a refusal began, with the command that ends it, until a write succeeds', () => {
      const began = new Date('2026-10-01T09:00:00.000Z');

      expect(service.recordServePermissionDenied(began)).toBe(true);
      // The same refusal on a later pass changes nothing, so open pages are not told again.
      expect(service.recordServePermissionDenied(new Date('2026-10-01T09:05:00.000Z'))).toBe(false);
      expect(service.getServePermission()).toEqual({ denied: true, remedy: servePermissionCommand(), deniedSince: '2026-10-01T09:00:00.000Z' });

      expect(service.recordServePermissionGranted()).toBe(true);
      expect(service.recordServePermissionGranted()).toBe(false);
      expect(service.getServePermission()).toEqual({ denied: false, remedy: null, deniedSince: null });
    });
  });
});
