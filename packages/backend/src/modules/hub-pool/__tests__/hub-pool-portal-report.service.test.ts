import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mock, type MockProxy } from 'vitest-mock-extended';
import type { HubPoolDirectionalState } from '@/common/helpers/hub-pool';
import { ConfigurationService } from '@/core/config/configuration.service';
import type { HubPoolPeer } from '@/core/database/drizzle/types';
import { LoggerService } from '@/core/logger/logger.service';
import type { PortalClientService, PortalDispatchDevice } from '@/core/portal/portal-client.service';
import type { HubPoolPeerService } from '../hub-pool-peer.service';
import { HubPoolPortalReportService } from '../hub-pool-portal-report.service';
import { HubPoolThroughputService } from '../hub-pool-throughput.service';
import type { PoolPeerCapabilities } from '../hub-pool.types';

const ON = { enabled: true, disabledBy: null } as const;
const OFF = { enabled: false, disabledBy: 'setting' } as const;

/** Only the columns the report reads. */
function peer(nodeFqdn: string, status: 'connected' | 'unreachable' | 'pending', enabled = true): HubPoolPeer {
  return { nodeFqdn, status, enabled } as HubPoolPeer;
}

function device(id: string, tailscaleDns: string | null, status = 'active'): PortalDispatchDevice {
  return { id, tailscaleDns, status };
}

/** This node's capabilities, with only the engines the report reads. */
function engines(...backends: { healthy: boolean; modelsLoaded: string[] }[]): PoolPeerCapabilities {
  return { backends: backends.map((backend) => ({ type: 'ollama', ...backend })) } as PoolPeerCapabilities;
}

const A = 'node-a.example-tailnet.ts.net';
const B = 'node-b.example-tailnet.ts.net';

describe('HubPoolPortalReportService', () => {
  let logger: MockProxy<LoggerService>;
  let configuration: MockProxy<ConfigurationService>;
  let peerService: MockProxy<HubPoolPeerService>;
  let portal: MockProxy<PortalClientService>;
  let deviceKey: string | undefined;
  let throughput: HubPoolThroughputService;
  let service: HubPoolPortalReportService;

  const pooling = (directions: HubPoolDirectionalState = { inbound: ON, outbound: ON }) => peerService.directions.mockReturnValue(directions);
  const peersOf = async (report = service) => (await report.readPoolReport())?.peers;

  beforeEach(() => {
    logger = mock<LoggerService>();
    configuration = mock<ConfigurationService>();
    peerService = mock<HubPoolPeerService>();
    portal = mock<PortalClientService>();
    deviceKey = 'device-key-one';
    configuration.get.mockImplementation((key: string) => (key === 'ciHubApiKey' ? deviceKey : undefined) as never);
    pooling();
    peerService.listPeers.mockResolvedValue([peer(A, 'connected')]);
    peerService.getOwnCapabilities.mockResolvedValue(engines({ healthy: true, modelsLoaded: ['llama3.2:3b'] }));
    portal.requestDispatchDevices.mockResolvedValue([device('dev-a', A), device('dev-b', B)]);
    throughput = new HubPoolThroughputService();
    service = new HubPoolPortalReportService(logger, configuration, peerService, throughput, portal);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("names each pooled peer by the device id Portal gives its tailnet name, with the Hub's own view of the link", async () => {
    peerService.listPeers.mockResolvedValue([peer(A, 'connected'), peer(B, 'unreachable')]);
    // Portal's copy of a name is whatever the sibling sent: another case, or the absolute-DNS dot.
    portal.requestDispatchDevices.mockResolvedValue([
      device('dev-a', `${A.toUpperCase()}.`),
      device('dev-b', B),
      device('dev-c', 'node-c.example-tailnet.ts.net'),
    ]);

    await expect(service.readPoolReport()).resolves.toStrictEqual({
      peers: [
        { deviceId: 'dev-a', status: 'connected' },
        { deviceId: 'dev-b', status: 'unreachable' },
      ],
      models: ['llama3.2:3b'],
    });
    expect(portal.requestDispatchDevices).toHaveBeenCalledWith({ timeoutMs: 2_000 });
  });

  it('sends why a link needs pairing again, and calls it unreachable even before a poll has said so', async () => {
    // A pairing made before key sets still reads `connected` between the upgrade and the first poll.
    peerService.listPeers.mockResolvedValue([peer(A, 'connected'), peer(B, 'unreachable')]);
    peerService.rePairReason.mockImplementation((row) => (row.nodeFqdn === A ? 'key_retired' : undefined));

    await expect(peersOf()).resolves.toStrictEqual([
      { deviceId: 'dev-a', status: 'unreachable', reason: 'key_retired' },
      { deviceId: 'dev-b', status: 'unreachable' },
    ]);
  });

  it('says how fast this Hub last wrote a reply, and nothing about a peer it timed', async () => {
    throughput.recordDecode({ nodeKey: 'peer-row-1', backend: 'ollama', model: 'qwen3:8b' }, { tokens: 900, ms: 1000 });
    expect((await service.readPoolReport())?.speed).toBeUndefined();

    throughput.recordDecode({ nodeKey: 'local', backend: 'ollama', model: 'llama3.2:3b' }, { tokens: 128, ms: 2000 });

    expect((await service.readPoolReport())?.speed).toStrictEqual({ model: 'llama3.2:3b', tokensPerSec: 64 });
  });

  it('names the models its healthy engines hold, once each, in a steady order', async () => {
    peerService.getOwnCapabilities.mockResolvedValue(
      engines(
        { healthy: true, modelsLoaded: ['qwen3:8b', 'llama3.2:3b'] },
        { healthy: true, modelsLoaded: ['llama3.2:3b'] },
        { healthy: false, modelsLoaded: ['held-by-a-down-engine'] },
      ),
    );

    expect((await service.readPoolReport())?.models).toEqual(['llama3.2:3b', 'qwen3:8b']);
  });

  it('says it offers no model when no healthy engine holds one', async () => {
    peerService.getOwnCapabilities.mockResolvedValue(engines({ healthy: false, modelsLoaded: [] }));

    expect((await service.readPoolReport())?.models).toEqual([]);
  });

  it('names no models with inbound pooling off, and does not read them: this Hub offers its peers none', async () => {
    pooling({ inbound: OFF, outbound: ON });

    await expect(service.readPoolReport()).resolves.toStrictEqual({ peers: [{ deviceId: 'dev-a', status: 'connected' }] });
    expect(peerService.getOwnCapabilities).not.toHaveBeenCalled();
  });

  it('keeps reporting with only outbound switched off: this Hub still offers its models', async () => {
    pooling({ inbound: ON, outbound: OFF });

    await expect(service.readPoolReport()).resolves.toStrictEqual({
      peers: [{ deviceId: 'dev-a', status: 'connected' }],
      models: ['llama3.2:3b'],
    });
  });

  it('reports the peers without models when its own cannot be read', async () => {
    peerService.getOwnCapabilities.mockRejectedValue(new Error('engine status unreadable'));

    await expect(service.readPoolReport()).resolves.toStrictEqual({ peers: [{ deviceId: 'dev-a', status: 'connected' }] });
    expect(logger.debug).toHaveBeenCalled();
  });

  it('does not hold the peers back for a model list that misses its budget', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    peerService.getOwnCapabilities.mockReturnValue(new Promise(() => {}));

    const report = service.readPoolReport();
    await vi.advanceTimersByTimeAsync(2_000);

    await expect(report).resolves.toStrictEqual({ peers: [{ deviceId: 'dev-a', status: 'connected' }] });
  });

  it('says it has no peers with no approved, switched-on pairing, without asking Portal or naming models', async () => {
    peerService.listPeers.mockResolvedValue([peer(A, 'pending'), peer(B, 'connected', false)]);

    await expect(service.readPoolReport()).resolves.toStrictEqual({ peers: [] });
    expect(portal.requestDispatchDevices).not.toHaveBeenCalled();
    expect(peerService.getOwnCapabilities).not.toHaveBeenCalled();
  });

  it('says it has no peers when pooling is off in both directions, without reading peers or asking Portal', async () => {
    pooling({ inbound: OFF, outbound: OFF });

    await expect(service.readPoolReport()).resolves.toStrictEqual({ peers: [] });
    expect(peerService.listPeers).not.toHaveBeenCalled();
    expect(portal.requestDispatchDevices).not.toHaveBeenCalled();
    expect(peerService.getOwnCapabilities).not.toHaveBeenCalled();
  });

  it('leaves out a peer Portal does not name, and reports the rest', async () => {
    peerService.listPeers.mockResolvedValue([peer(A, 'connected'), peer('friend.other-tailnet.ts.net', 'connected')]);

    await expect(peersOf()).resolves.toEqual([{ deviceId: 'dev-a', status: 'connected' }]);
  });

  it.each([
    ['an empty list, as Portal answers a device registered twice or not at all', []],
    ['only devices with other names', [device('dev-b', B)]],
    ['the peer with no tailnet name reported yet', [device('dev-a', null)]],
  ])('says nothing, not "no peers", when Portal gives %s', async (_what, devices) => {
    portal.requestDispatchDevices.mockResolvedValue(devices);

    await expect(service.readPoolReport()).resolves.toBeNull();
  });

  it('says nothing when the device list cannot be read', async () => {
    portal.requestDispatchDevices.mockRejectedValue(new Error('PORTAL_REQUEST_FAILED'));

    await expect(service.readPoolReport()).resolves.toBeNull();
    expect(logger.debug).toHaveBeenCalled();
  });

  it('says nothing on a Hub with no device key or no Portal client', async () => {
    deviceKey = undefined;
    await expect(service.readPoolReport()).resolves.toBeNull();
    expect(portal.requestDispatchDevices).not.toHaveBeenCalled();

    deviceKey = 'device-key-one';
    await expect(new HubPoolPortalReportService(logger, configuration, peerService, throughput).readPoolReport()).resolves.toBeNull();
  });

  it('matches a name two devices report only when one of them is still active', async () => {
    portal.requestDispatchDevices.mockResolvedValue([device('dev-old', A, 'inactive'), device('dev-a', A)]);
    await expect(peersOf()).resolves.toEqual([{ deviceId: 'dev-a', status: 'connected' }]);

    const ambiguous = new HubPoolPortalReportService(logger, configuration, peerService, portal);
    portal.requestDispatchDevices.mockResolvedValue([device('dev-twin', A), device('dev-a', A)]);
    await expect(ambiguous.readPoolReport()).resolves.toBeNull();
  });

  it('reuses the list while it names every peer, and reads it again for a peer it lacks', async () => {
    portal.requestDispatchDevices.mockResolvedValue([device('dev-a', A)]);
    await service.readPoolReport();
    peerService.listPeers.mockResolvedValue([peer(A, 'unreachable')]);

    // The link state comes from the peer row each time: only the name-to-id match is held.
    await expect(peersOf()).resolves.toEqual([{ deviceId: 'dev-a', status: 'unreachable' }]);
    expect(portal.requestDispatchDevices).toHaveBeenCalledTimes(1);

    peerService.listPeers.mockResolvedValue([peer(A, 'connected'), peer(B, 'connected')]);
    portal.requestDispatchDevices.mockResolvedValue([device('dev-a', A), device('dev-b', B)]);

    await expect(peersOf()).resolves.toHaveLength(2);
    expect(portal.requestDispatchDevices).toHaveBeenCalledTimes(2);
  });

  it('reads the list again after an hour, and after the Hub is paired again', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-04T10:00:00Z'));
    await service.readPoolReport();

    vi.setSystemTime(new Date('2026-12-04T10:59:59Z'));
    await service.readPoolReport();
    expect(portal.requestDispatchDevices).toHaveBeenCalledTimes(1);

    vi.setSystemTime(new Date('2026-12-04T11:00:00Z'));
    await service.readPoolReport();
    expect(portal.requestDispatchDevices).toHaveBeenCalledTimes(2);

    deviceKey = 'device-key-two';
    await service.readPoolReport();
    expect(portal.requestDispatchDevices).toHaveBeenCalledTimes(3);
  });
});
