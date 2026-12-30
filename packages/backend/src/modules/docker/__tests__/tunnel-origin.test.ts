import { readFile, mkdtemp, rm, writeFile } from 'node:fs/promises';
import type Dockerode from 'dockerode';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ensureTunnelOrigin, legacyOriginOverlay, legacyOriginYaml } from '../tunnel-origin';

vi.mock('node:fs/promises', () => ({ readFile: vi.fn(), mkdtemp: vi.fn(), writeFile: vi.fn(), rm: vi.fn() }));
const oldFile = JSON.stringify({ services: { cloudflared: { extra_hosts: ['host.docker.internal:host-gateway'] } } });
const origin = 'ci-hub_origin';
const extra = (ip: string) => ({ HostConfig: { ExtraHosts: [`host.docker.internal:${ip}`] } });
const connected = (ip: string) => ({ [origin]: { NetworkID: 'bridge-id', IPAddress: ip } });
const privateConnector = { ...extra('10.128.0.18'), NetworkSettings: { Networks: connected('10.128.0.19') } };
const oldConnector = { ...extra('host-gateway'), NetworkSettings: { Networks: {} } };

function setup({ file = oldFile, attached = false, connector = oldConnector, internal = true } = {}) {
  vi.mocked(readFile).mockResolvedValue(file);
  vi.mocked(mkdtemp).mockResolvedValue('/scratch/overlay');
  const connect = vi.fn();
  const network = { Name: origin, Driver: 'bridge', Internal: internal, Labels: { 'com.docker.compose.network': 'ci_hub_origin' } };
  const hub = { Id: 'hub-id', NetworkSettings: { Networks: attached ? connected('10.128.0.18') : {} } };
  let running = connector;
  const docker = {
    getContainer: (name: string) => ({ inspect: async () => (name === 'cloudflared' ? running : hub) }),
    getNetwork: () => ({ inspect: async () => network, connect }),
  };
  const start = vi.fn(async (_overlay?: string) => {
    running = privateConnector;
  });
  const reconcile = (isRunning = true) => ensureTunnelOrigin(docker as unknown as Dockerode, 'ci-hub', '/data/docker-compose.yml', isRunning, start);
  return { start, connect, reconcile };
}

describe('paired Hub tunnel origin', () => {
  afterEach(() => vi.clearAllMocks());

  it('replaces the gateway without adding duplicate hosts or dropping custom aliases', () => {
    const yaml = legacyOriginYaml(['host.docker.internal:host-gateway', 'example:192.0.2.1']);
    expect(yaml).toContain('extra_hosts: !override');
    expect(yaml).toContain('example:192.0.2.1');
    expect(yaml).not.toContain('host-gateway');
    expect(yaml.match(/host\.docker\.internal/g)).toHaveLength(1);
    expect(yaml).toContain('host.docker.internal:${HUB_ORIGIN_HUB_IP:-10.128.0.18}');
  });
  it('upgrades only a stale connector and joins a legacy Hub without touching the installed stack file', async () => {
    const { start, connect, reconcile } = setup();
    await reconcile();
    expect(start).toHaveBeenCalledWith('/scratch/overlay/origin.yml');
    expect(writeFile).toHaveBeenCalledExactlyOnceWith('/scratch/overlay/origin.yml', legacyOriginYaml(['host.docker.internal:host-gateway']), {
      mode: 0o600,
    });
    expect(connect).toHaveBeenCalledWith({ Container: 'hub-id', EndpointConfig: { IPAMConfig: { IPv4Address: '10.128.0.18' } } });
    expect(rm).toHaveBeenCalledWith('/scratch/overlay', { recursive: true, force: true });
  });
  it('reattaches a recreated Hub without dropping an existing tunnel', async () => {
    const { start, connect, reconcile } = setup({ connector: privateConnector });
    await reconcile();
    expect(start).not.toHaveBeenCalled();
    expect(connect).toHaveBeenCalledOnce();
  });
  it('does not restart or reattach a converged installation', async () => {
    const { start, connect, reconcile } = setup({ connector: privateConnector, attached: true });
    await reconcile();
    expect(start).not.toHaveBeenCalled();
    expect(connect).not.toHaveBeenCalled();
  });
  it('uses native Compose on new installs and when recovering a token', async () => {
    const { start, connect, reconcile } = setup({ file: JSON.stringify(legacyOriginOverlay), attached: true });
    await reconcile(false);
    expect(start).toHaveBeenCalledExactlyOnceWith();
    expect(connect).not.toHaveBeenCalled();
    expect(writeFile).not.toHaveBeenCalled();
  });
  it('preserves a custom rootless connector', async () => {
    const { start, connect, reconcile } = setup({ connector: { ...oldConnector, ...extra('100.70.0.2') } });
    await reconcile();
    expect(start).not.toHaveBeenCalled();
    expect(connect).not.toHaveBeenCalled();
  });
  it('never attaches the Hub to a foreign or external network', async () => {
    const { connect, reconcile } = setup({ internal: false, connector: privateConnector });
    await expect(reconcile()).rejects.toThrow('unknown tunnel network');
    expect(connect).not.toHaveBeenCalled();
  });
  it('cleans the temporary overlay even if Docker refuses the upgrade', async () => {
    const { start, connect, reconcile } = setup();
    start.mockRejectedValueOnce(new Error('network collision'));
    await expect(reconcile()).rejects.toThrow('network collision');
    expect(connect).not.toHaveBeenCalled();
    expect(rm).toHaveBeenCalledOnce();
  });
});
