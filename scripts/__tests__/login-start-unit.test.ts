import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  describeLoginStartOutcome,
  ensureLoginStartUnit,
  LOGIN_START_UNIT,
  loginStartPaths,
  removeLoginStartUnit,
  renderLoginStartScript,
  renderLoginStartService,
} from '../lib/login-start-unit';

let home: string;

beforeEach(() => {
  home = mkdtempSync(path.join(os.tmpdir(), 'login-start-'));
});
afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

function fakeSystemctl(options: { session?: boolean } = {}) {
  const calls: string[][] = [];
  const systemctl = (args: string[]) => {
    calls.push(args);
    if (args[0] === 'show-environment') return options.session ?? true;
    return true;
  };
  return { calls, systemctl };
}

describe('login-start unit file', () => {
  it('runs the script at login, and skips quietly once the script is gone', () => {
    const unit = renderLoginStartService('/home/a/.config/companion-hub/login-start.sh');
    expect(unit).toContain('ExecStart=/bin/sh /home/a/.config/companion-hub/login-start.sh');
    expect(unit).toContain('ConditionPathExists=/home/a/.config/companion-hub/login-start.sh');
    expect(unit).toContain('Type=oneshot');
    expect(unit).toContain('WantedBy=default.target');
  });

  it('quotes a script path with a space in it', () => {
    expect(renderLoginStartService('/home/a b/login-start.sh')).toContain('ExecStart=/bin/sh "/home/a b/login-start.sh"');
  });

  it('follows XDG_CONFIG_HOME, and ignores a relative one as systemd does', () => {
    expect(loginStartPaths({ XDG_CONFIG_HOME: '/cfg' }, '/home/a').unitFile).toBe(`/cfg/systemd/user/${LOGIN_START_UNIT}`);
    expect(loginStartPaths({ XDG_CONFIG_HOME: 'rel' }, '/home/a').unitFile).toBe(`/home/a/.config/systemd/user/${LOGIN_START_UNIT}`);
  });
});

describe('ensureLoginStartUnit', () => {
  const env = {} as NodeJS.ProcessEnv;

  it('writes the unit and script and enables it the first time', () => {
    const { calls, systemctl } = fakeSystemctl();
    expect(ensureLoginStartUnit({ platform: 'linux', env, homeDir: home, uid: 1000, systemctl })).toBe('installed');

    const paths = loginStartPaths(env, home);
    expect(readFileSync(paths.unitFile, 'utf8')).toBe(renderLoginStartService(paths.scriptFile));
    expect(readFileSync(paths.scriptFile, 'utf8')).toBe(renderLoginStartScript());
    expect(existsSync(paths.markerFile)).toBe(true);
    expect(calls).toContainEqual(['daemon-reload']);
    expect(calls).toContainEqual(['enable', LOGIN_START_UNIT]);
  });

  it('never enables it again, so a user who disabled it keeps it disabled', () => {
    ensureLoginStartUnit({ platform: 'linux', env, homeDir: home, uid: 1000, systemctl: fakeSystemctl().systemctl });
    const { calls, systemctl } = fakeSystemctl();
    expect(ensureLoginStartUnit({ platform: 'linux', env, homeDir: home, uid: 1000, systemctl })).toBe('unchanged');
    expect(calls.some((c) => c[0] === 'enable')).toBe(false);
  });

  it('rewrites a stale script without enabling', () => {
    ensureLoginStartUnit({ platform: 'linux', env, homeDir: home, uid: 1000, systemctl: fakeSystemctl().systemctl });
    writeFileSync(loginStartPaths(env, home).scriptFile, 'old');
    const { calls, systemctl } = fakeSystemctl();
    expect(ensureLoginStartUnit({ platform: 'linux', env, homeDir: home, uid: 1000, systemctl })).toBe('refreshed');
    expect(readFileSync(loginStartPaths(env, home).scriptFile, 'utf8')).toBe(renderLoginStartScript());
    expect(calls.some((c) => c[0] === 'enable')).toBe(false);
  });

  it('does not bring back a unit the user deleted', () => {
    ensureLoginStartUnit({ platform: 'linux', env, homeDir: home, uid: 1000, systemctl: fakeSystemctl().systemctl });
    rmSync(loginStartPaths(env, home).unitFile);
    const { calls, systemctl } = fakeSystemctl();
    expect(ensureLoginStartUnit({ platform: 'linux', env, homeDir: home, uid: 1000, systemctl })).toBe('left-removed');
    expect(existsSync(loginStartPaths(env, home).unitFile)).toBe(false);
    expect(calls).toEqual([]);
  });

  it('writes nothing without a systemd user manager, or off Linux', () => {
    expect(ensureLoginStartUnit({ platform: 'linux', env, homeDir: home, uid: 1000, systemctl: fakeSystemctl({ session: false }).systemctl })).toBe(
      'no-user-session',
    );
    expect(ensureLoginStartUnit({ platform: 'darwin', env, homeDir: home, uid: 1000, systemctl: fakeSystemctl().systemctl })).toBe('not-linux');
    expect(existsSync(loginStartPaths(env, home).unitFile)).toBe(false);
  });

  it('installs nothing for root, as `sudo -E cihub up` in install.sh runs it', () => {
    const { calls, systemctl } = fakeSystemctl();
    expect(ensureLoginStartUnit({ platform: 'linux', env, homeDir: home, uid: 0, systemctl })).toBe('root');
    expect(existsSync(loginStartPaths(env, home).unitFile)).toBe(false);
    expect(calls).toEqual([]);
  });

  it('only speaks up when it installed the unit or could not', () => {
    expect(describeLoginStartOutcome('installed')).toContain(`systemctl --user disable ${LOGIN_START_UNIT}`);
    expect(describeLoginStartOutcome('failed')).toContain('docker start ci-hub');
    for (const quiet of ['refreshed', 'unchanged', 'left-removed', 'not-linux', 'root', 'no-user-session'] as const) {
      expect(describeLoginStartOutcome(quiet)).toBeNull();
    }
  });
});

describe('removeLoginStartUnit', () => {
  it('disables and deletes the unit, the script and the marker', () => {
    const env = {} as NodeJS.ProcessEnv;
    ensureLoginStartUnit({ platform: 'linux', env, homeDir: home, uid: 1000, systemctl: fakeSystemctl().systemctl });
    const { calls, systemctl } = fakeSystemctl();
    expect(removeLoginStartUnit({ platform: 'linux', env, homeDir: home, uid: 1000, systemctl })).toBe(true);
    const paths = loginStartPaths(env, home);
    for (const file of [paths.unitFile, paths.scriptFile, paths.markerFile]) expect(existsSync(file)).toBe(false);
    expect(calls).toContainEqual(['disable', LOGIN_START_UNIT]);
  });
});

/**
 * The script itself, run by `sh` against a fake `docker` (and a `sleep` that returns at once).
 * `inspect` answers from one file per container id, so the error text is the real shape Docker
 * reports, quotes and all.
 */
describe('login-start script', () => {
  function mountError(src: string): string {
    return `failed to create task for container: failed to create shim task: OCI runtime create failed: runc create failed: unable to start container process: error during container init: error mounting "${src}" to rootfs at "/data/.env": mount src=${src}, dst=/data/.env, dstFd=/proc/thread-self/fd/14, flags=MS_BIND|MS_REC: not a directory: Are you trying to mount a directory onto a file (or vice-versa)? Check if the specified host path exists and is the expected type`;
  }

  function addressError(address: string): string {
    return `failed to set up container networking: driver failed programming external connectivity on endpoint ci-hub (adf98174e978099b6b044a2b27ddec8de57caa5f6267e2ab69348f676f0535d6): failed to bind host port ${address}/tcp: cannot assign requested address`;
  }

  const ALL_NETWORKS = ['ci-hub_network', 'ci-os-hub_network', 'ci-hub_internal', 'ci-hub_edge'];
  const TAILNET_IP = '100.64.0.2';

  interface RunOptions {
    dockerUp?: boolean;
    /** The networks ci-hub is still on. */
    joined?: string[];
    /** The networks that exist. */
    existing?: string[];
    /** How many `sleep`s pass before this machine has the Tailscale address. */
    addressAfterSleeps?: number;
    connectFails?: boolean;
  }

  function runScript(containers: Record<string, string>, options: RunOptions = {}) {
    const bin = path.join(home, 'bin');
    const inspectDir = path.join(home, 'inspect');
    mkdirSync(bin);
    mkdirSync(inspectDir);
    const ids = Object.keys(containers);
    for (const id of ids) writeFileSync(path.join(inspectDir, id), containers[id] as string);
    const log = path.join(home, 'calls');
    const sleeps = path.join(home, 'sleeps');
    const fib = path.join(home, 'fib_trie');
    const loopback = '           |-- 127.0.0.1\n              /32 host LOCAL\n';
    const withTailnet = `${loopback}        |-- ${TAILNET_IP}\n           /32 host LOCAL\n`;
    // The same address as a route to another machine is not this machine's address.
    writeFileSync(fib, options.addressAfterSleeps ? `${loopback}        |-- ${TAILNET_IP}\n           /32 link UNICAST\n` : withTailnet);
    writeFileSync(path.join(home, 'fib_later'), withTailnet);
    writeFileSync(
      path.join(bin, 'docker'),
      `#!/bin/sh
case "$1 $2" in
  "network inspect") case " ${(options.existing ?? ALL_NETWORKS).join(' ')} " in *" $3 "*) exit 0 ;; *) exit 1 ;; esac ;;
  "network connect") echo "$*" >>"${log}"; exit ${options.connectFails ? 1 : 0} ;;
esac
case "$1" in
  info) ${options.dockerUp === false ? 'exit 1' : 'exit 0'} ;;
  ps) case "$*" in *status=exited*) printf '%s\\n' ${ids.join(' ')} ;; esac ;;
  inspect)
    case "$3" in
      *PortBindings*) echo '127.0.0.1 ${TAILNET_IP} ' ;;
      *NetworkSettings*) echo '${(options.joined ?? ALL_NETWORKS).join(' ')} ' ;;
      *) cat "${inspectDir}/$4" ;;
    esac ;;
  start) echo "$*" >>"${log}" ;;
esac
`,
    );
    writeFileSync(
      path.join(bin, 'sleep'),
      `#!/bin/sh
echo x >>"${sleeps}"
[ "$(wc -l <"${sleeps}")" -ne ${options.addressAfterSleeps ?? -1} ] || cp "${path.join(home, 'fib_later')}" "${fib}"
`,
    );
    chmodSync(path.join(bin, 'docker'), 0o755);
    chmodSync(path.join(bin, 'sleep'), 0o755);
    const scriptFile = path.join(home, 'login-start.sh');
    writeFileSync(scriptFile, renderLoginStartScript());
    const result = spawnSync('sh', [scriptFile], { env: { PATH: `${bin}:/usr/bin:/bin`, COMPANION_HUB_FIB_TRIE: fib }, encoding: 'utf8' });
    const lines = (file: string) => (existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(Boolean) : []);
    const calls = lines(log);
    const started = calls.filter((c) => c.startsWith('start ')).map((c) => c.slice('start '.length));
    return { status: result.status, stdout: result.stdout, calls, started, sleeps: lines(sleeps).length };
  }

  it('starts the Hub first, then the rest that missed a bind mount at boot', () => {
    const present = path.join(home, 'env');
    writeFileSync(present, '');
    const { status, started, stdout } = runScript({
      aaa: `/traefik|unless-stopped|${mountError(present)}`,
      bbb: `/ci-hub|unless-stopped|${mountError(present)}`,
    });
    expect(status).toBe(0);
    expect(started).toEqual(['ci-hub', 'traefik']);
    expect(stdout).toContain(`started ci-hub, which could not mount ${present} at boot`);
  });

  it('leaves alone what someone stopped, what has no restart policy, and what has no mount error', () => {
    const present = path.join(home, 'env');
    writeFileSync(present, '');
    const { started } = runScript({
      a1: '/ci-hub|unless-stopped|',
      a2: `/one-off|no|${mountError(present)}`,
      a3: '/crashed|always|exec format error',
    });
    expect(started).toEqual([]);
  });

  it('leaves a container stopped while its file is still missing, and says so', () => {
    const missing = path.join(home, 'never-there');
    const { status, started, stdout } = runScript({ c1: `/ci-hub|always|${mountError(missing)}` });
    expect(status).toBe(0);
    expect(started).toEqual([]);
    expect(stdout).toContain(`left ci-hub stopped: ${missing} is still missing`);
  });

  const addressHub = { c1: `/ci-hub|unless-stopped|${addressError(`${TAILNET_IP}:5002`)}` };

  it('waits for the Tailscale address, puts back the lost network, then starts the Hub once', () => {
    const { status, calls, sleeps, stdout } = runScript(addressHub, {
      addressAfterSleeps: 3,
      joined: ALL_NETWORKS.filter((n) => n !== 'ci-hub_internal'),
    });
    expect(status).toBe(0);
    expect(sleeps).toBe(3);
    expect(calls).toEqual(['network connect --alias ci-hub --ip 10.128.0.10 ci-hub_internal ci-hub', 'start ci-hub']);
    expect(stdout).toContain('put ci-hub back on ci-hub_internal');
    expect(stdout).toContain('started ci-hub, whose address was not up at boot');
  });

  it('never tries a start while the address is missing, since each failure drops a network', () => {
    const { status, calls, stdout } = runScript(addressHub, { addressAfterSleeps: 1000 });
    expect(status).toBe(0);
    expect(calls).toEqual([]);
    expect(stdout).toContain(`left ci-hub stopped: this machine does not have the address ${TAILNET_IP}`);
  });

  it('waits for the address too when the file was what failed at boot', () => {
    const present = path.join(home, 'env');
    writeFileSync(present, '');
    const { started, sleeps } = runScript({ c1: `/ci-hub|unless-stopped|${mountError(present)}` }, { addressAfterSleeps: 2 });
    expect(started).toEqual(['ci-hub']);
    expect(sleeps).toBe(2);
  });

  it('skips a network this install does not have', () => {
    const { calls } = runScript(addressHub, { joined: [], existing: ['ci-hub_network'] });
    expect(calls).toEqual([
      'network connect --gw-priority 1 --alias ci-hub --alias ci-os-hub --alias host.docker.internal ci-hub_network ci-hub',
      'start ci-hub',
    ]);
  });

  it('leaves the Hub stopped when a network cannot be put back', () => {
    const { started, stdout } = runScript(addressHub, { joined: [], connectFails: true });
    expect(started).toEqual([]);
    expect(stdout).toContain('could not put it back on ci-hub_network. `cihub restart` repairs it');
  });

  it('leaves another container with an address error alone', () => {
    const { calls } = runScript({ c1: `/some-app|unless-stopped|${addressError(`${TAILNET_IP}:80`)}` });
    expect(calls).toEqual([]);
  });

  it('exits 0 without starting anything when Docker never answers', () => {
    const { status, started, stdout } = runScript({}, { dockerUp: false });
    expect(status).toBe(0);
    expect(started).toEqual([]);
    expect(stdout).toContain('Docker did not answer');
  });
});
