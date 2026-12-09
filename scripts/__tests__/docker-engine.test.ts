import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  dockerEnvForHost,
  dockerHostFlags,
  dockerHostOverrides,
  WSL_ENGINE_TLS_HOST,
  clearProcessDockerEnginePin,
  dockerEngineStatePath,
  loadPersistedDockerEngine,
  persistDockerEngine,
  securityOptionsSayRootless,
  selectDockerEngine,
  splitBrainConflict,
  type PinnedDockerEngine,
  type ReachableEngine,
} from '../lib/docker-engine';

function reachable(label: string, host: string, kind: ReachableEngine['candidate']['kind'], hasHubIdentity: boolean): ReachableEngine {
  return {
    candidate: { label, dockerHost: host, kind },
    hasHubIdentity,
    hubHostPorts: [],
  };
}

describe('selectDockerEngine', () => {
  it('prefers affinity over Desktop', () => {
    const { candidate, reason } = selectDockerEngine(
      [reachable('Desktop', 'unix:///desktop.sock', 'desktop', false), reachable('system', 'unix:///var/run/docker.sock', 'system', true)],
      null,
    );
    expect(candidate.dockerHost).toBe('unix:///var/run/docker.sock');
    expect(reason).toContain('affinity');
  });

  it('prefers Desktop on fresh install', () => {
    const { candidate, reason } = selectDockerEngine(
      [reachable('system', 'unix:///var/run/docker.sock', 'system', false), reachable('Desktop', 'unix:///desktop.sock', 'desktop', false)],
      null,
    );
    expect(candidate.kind).toBe('desktop');
    expect(reason).toContain('fresh');
  });

  it('pairs Windows WSL engine affinity', () => {
    const { candidate } = selectDockerEngine(
      [reachable('Desktop', 'npipe:////./pipe/docker_engine', 'desktop', false), reachable('WSL', 'tcp://127.0.0.1:2375', 'wsl-engine', true)],
      null,
    );
    expect(candidate.kind).toBe('wsl-engine');
  });
});

describe('docker-engine persistence', () => {
  let dir: string;

  afterEach(() => {
    clearProcessDockerEnginePin();
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  it('round-trips camelCase state for CLI/desktop parity', () => {
    dir = mkdtempSync(path.join(tmpdir(), 'ci-hub-docker-engine-'));
    const engine: PinnedDockerEngine = {
      dockerHost: 'unix:///var/run/docker.sock',
      kind: 'system',
      reason: 'affinity',
      selectedAt: 42,
      pathStyle: 'wsl-mnt',
    };
    persistDockerEngine(dir, engine);
    const raw = JSON.parse(readFileSync(dockerEngineStatePath(dir), 'utf8')) as Record<string, unknown>;
    expect(raw.dockerHost).toBe(engine.dockerHost);
    expect(loadPersistedDockerEngine(dir)).toMatchObject(engine);
  });

  it('loads Rust-style camelCase files', () => {
    dir = mkdtempSync(path.join(tmpdir(), 'ci-hub-docker-engine-'));
    mkdirSync(path.join(dir, 'state'), { recursive: true });
    writeFileSync(
      dockerEngineStatePath(dir),
      JSON.stringify({
        dockerHost: 'unix:///run/docker.sock',
        kind: 'desktop',
        reason: 'fresh',
        selectedAt: 1,
        pathStyle: 'drive',
      }),
    );
    expect(loadPersistedDockerEngine(dir)?.pathStyle).toBe('drive');
  });
});

describe('splitBrainConflict', () => {
  it('flags override away from the stack engine', () => {
    const selected: PinnedDockerEngine = {
      dockerHost: 'unix:///desktop.sock',
      kind: 'desktop',
      reason: 'override',
      selectedAt: 1,
    };
    const msg = splitBrainConflict(selected, [
      reachable('Desktop', 'unix:///desktop.sock', 'desktop', false),
      reachable('system', 'unix:///var/run/docker.sock', 'system', true),
    ]);
    expect(msg).toContain('Hub stack is on');
  });

  it('allows affinity selection when selected engine owns the stack', () => {
    const selected: PinnedDockerEngine = {
      dockerHost: 'unix:///var/run/docker.sock',
      kind: 'system',
      reason: 'affinity',
      selectedAt: 1,
    };
    expect(
      splitBrainConflict(selected, [
        reachable('Desktop', 'unix:///desktop.sock', 'desktop', false),
        reachable('system', 'unix:///var/run/docker.sock', 'system', true),
      ]),
    ).toBeNull();
  });
});

describe('securityOptionsSayRootless', () => {
  it('reads `docker info --format {{json .SecurityOptions}}`', () => {
    expect(securityOptionsSayRootless('["name=apparmor","name=seccomp,profile=builtin","name=rootless","name=cgroupns"]')).toBe(true);
    expect(securityOptionsSayRootless('["name=apparmor","name=seccomp,profile=builtin","name=cgroupns"]')).toBe(false);
  });

  it('says no to output it cannot read', () => {
    expect(securityOptionsSayRootless('')).toBe(false);
    expect(securityOptionsSayRootless('null')).toBe(false);
    expect(securityOptionsSayRootless('name=rootless')).toBe(false);
  });
});

describe('dockerEnvForHost', () => {
  // The WSL engine answers only TLS clients with the user's certificate (wsl_engine_tls.rs).
  it('hands the WSL engine the client certificate, and drops a sticky context', () => {
    const env = dockerEnvForHost({ DOCKER_CONTEXT: 'desktop-linux', PATH: '/bin' }, WSL_ENGINE_TLS_HOST, '/home/u');
    expect(env).toMatchObject({
      DOCKER_HOST: WSL_ENGINE_TLS_HOST,
      DOCKER_TLS_VERIFY: '1',
      DOCKER_CERT_PATH: path.join('/home/u', '.docker', 'companionhub-wsl'),
      PATH: '/bin',
    });
    expect(env.DOCKER_CONTEXT).toBeUndefined();
  });

  it('clears inherited TLS settings for every other engine, the old plain-TCP port included', () => {
    for (const host of ['tcp://127.0.0.1:2375', 'npipe:////./pipe/docker_engine', 'unix:///var/run/docker.sock']) {
      const env = dockerEnvForHost({ DOCKER_TLS_VERIFY: '1', DOCKER_CERT_PATH: '/elsewhere' }, host, '/home/u');
      expect(env.DOCKER_HOST).toBe(host);
      expect(env.DOCKER_TLS_VERIFY).toBeUndefined();
      expect(env.DOCKER_CERT_PATH).toBeUndefined();
    }
  });
});

describe('dockerHostOverrides', () => {
  const certDir = path.join('/home/u', '.docker', 'companionhub-wsl');

  // `cihub up`, `down`, `logs` and `reset` set DOCKER_HOST alone. The WSL engine answered every
  // call with "Client sent an HTTP request to an HTTPS server".
  it("gives the WSL engine its client certificate, as overrides laid over the shell's environment", () => {
    const overrides = dockerHostOverrides(WSL_ENGINE_TLS_HOST, { DOCKER_CONTEXT: 'wsl-engine' }, '/home/u');
    expect(overrides).toEqual({ DOCKER_HOST: WSL_ENGINE_TLS_HOST, DOCKER_CONTEXT: undefined, DOCKER_TLS_VERIFY: '1', DOCKER_CERT_PATH: certDir });
    // Undefined drops the inherited value from a child's environment; a missing key would keep it.
    expect(Object.keys(overrides)).toContain('DOCKER_CONTEXT');
  });

  it("drops the shell's TLS settings for another engine they were not meant for", () => {
    const overrides = dockerHostOverrides('unix:///var/run/docker.sock', { DOCKER_TLS_VERIFY: '1', DOCKER_CERT_PATH: '/elsewhere' }, '/home/u');
    expect(overrides).toEqual({
      DOCKER_HOST: 'unix:///var/run/docker.sock',
      DOCKER_CONTEXT: undefined,
      DOCKER_TLS_VERIFY: undefined,
      DOCKER_CERT_PATH: undefined,
    });
    expect(Object.keys(overrides)).toEqual(expect.arrayContaining(['DOCKER_TLS_VERIFY', 'DOCKER_CERT_PATH']));
  });

  it('keeps the TLS settings the shell gave for the host it named in DOCKER_HOST', () => {
    const shell = { DOCKER_HOST: 'tcp://203.0.113.5:2376/', DOCKER_TLS_VERIFY: '1', DOCKER_CERT_PATH: '/certs/remote' };
    expect(dockerHostOverrides('tcp://203.0.113.5:2376', shell, '/home/u')).toMatchObject({
      DOCKER_HOST: 'tcp://203.0.113.5:2376',
      DOCKER_TLS_VERIFY: '1',
      DOCKER_CERT_PATH: '/certs/remote',
    });
  });

  // CI_HUB_DOCKER_HOST is how the docs say to point the Hub at one engine; the shell's TLS settings
  // for it used to reach compose and must still.
  it('keeps the TLS settings the shell gave for the host it named in CI_HUB_DOCKER_HOST', () => {
    const shell = { CI_HUB_DOCKER_HOST: 'tcp://203.0.113.5:2376', DOCKER_TLS_VERIFY: '1', DOCKER_CERT_PATH: '/certs/remote' };
    expect(dockerHostOverrides('tcp://203.0.113.5:2376', shell, '/home/u')).toMatchObject({
      DOCKER_HOST: 'tcp://203.0.113.5:2376',
      DOCKER_TLS_VERIFY: '1',
      DOCKER_CERT_PATH: '/certs/remote',
    });
  });

  it("uses the Hub's certificate for the WSL engine even when the shell names it with other settings", () => {
    const shell = { DOCKER_HOST: WSL_ENGINE_TLS_HOST, DOCKER_CERT_PATH: '/somewhere/else' };
    expect(dockerHostOverrides(WSL_ENGINE_TLS_HOST, shell, '/home/u')).toMatchObject({ DOCKER_TLS_VERIFY: '1', DOCKER_CERT_PATH: certDir });
  });
});

describe('dockerHostFlags', () => {
  it('adds the client certificate for the WSL engine, which --host alone would send plain HTTP', () => {
    const certDir = path.join('/home/u', '.docker', 'companionhub-wsl');
    expect(dockerHostFlags(WSL_ENGINE_TLS_HOST, '/home/u')).toEqual([
      '--host',
      WSL_ENGINE_TLS_HOST,
      '--tlsverify',
      '--tlscacert',
      path.join(certDir, 'ca.pem'),
      '--tlscert',
      path.join(certDir, 'cert.pem'),
      '--tlskey',
      path.join(certDir, 'key.pem'),
    ]);
  });

  it('is --host alone for any other engine', () => {
    expect(dockerHostFlags('unix:///run/hub-engine.sock', '/home/u')).toEqual(['--host', 'unix:///run/hub-engine.sock']);
  });
});
