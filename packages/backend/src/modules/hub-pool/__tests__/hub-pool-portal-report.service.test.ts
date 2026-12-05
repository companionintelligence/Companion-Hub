import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mock, type MockProxy } from 'vitest-mock-extended';
import type { HubPoolDirectionalState } from '@/common/helpers/hub-pool';
import { ConfigurationService } from '@/core/config/configuration.service';
import type { HubPoolPeer } from '@/core/database/drizzle/types';
import { LoggerService } from '@/core/logger/logger.service';
import type { PortalClientService, PortalDispatchDevice } from '@/core/portal/portal-client.service';
import type { HubPoolPeerService } from '../hub-pool-peer.service';
import { HubPoolPortalReportService } from '../hub-pool-portal-report.service';

const ON = { enabled: true, disabledBy: null } as const;
const OFF = { enabled: false, disabledBy: 'setting' } as const;

/** Only the columns the report reads. */
function peer(nodeFqdn: string, status: 'connected' | 'unreachable' | 'pending', enabled = true): HubPoolPeer {
  return { nodeFqdn, status, enabled } as HubPoolPeer;
}

function device(id: string, tailscaleDns: string | null, status = 'active'): PortalDispatchDevice {
  return { id, tailscaleDns, status };
}

const A = 'node-a.example-tailnet.ts.net';
const B = 'node-b.example-tailnet.ts.net';

describe('HubPoolPortalReportService', () => {
  let logger: MockProxy<LoggerService>;
  let configuration: MockProxy<ConfigurationService>;
  let peerService: MockProxy<HubPoolPeerService>;
  let portal: MockProxy<PortalClientService>;
  let deviceKey: string | undefined;
  let service: HubPoolPortalReportService;

  const pooling = (directions: HubPoolDirectionalState = { inbound: ON, outbound: ON }) => peerService.directions.mockReturnValue(directions);

  beforeEach(() => {
    logger = mock<LoggerService>();
    configuration = mock<ConfigurationService>();
    peerService = mock<HubPoolPeerService>();
    portal = mock<PortalClientService>();
    deviceKey = 'device-key-one';
    configuration.get.mockImplementation((key: string) => (key === 'ciHubApiKey' ? deviceKey : undefined) as never);
    pooling();
    peerService.listPeers.mockResolvedValue([peer(A, 'connected')]);
    portal.requestDispatchDevices.mockResolvedValue([device('dev-a', A), device('dev-b', B)]);
    service = new HubPoolPortalReportService(logger, configuration, peerService, portal);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("names each pooled peer by the device id Portal gives its tailnet name, with the Hub's own view of reach", async () => {
    peerService.listPeers.mockResolvedValue([peer(A, 'connected'), peer(B, 'unreachable')]);
    // Portal's copy of a name is whatever the sibling sent: another case, or the absolute-DNS dot.
    portal.requestDispatchDevices.mockResolvedValue([
      device('dev-a', `${A.toUpperCase()}.`),
      device('dev-b', B),
      device('dev-c', 'node-c.example-tailnet.ts.net'),
    ]);

    await expect(service.readPoolPeers()).resolves.toEqual([
      { deviceId: 'dev-a', reachable: true },
      { deviceId: 'dev-b', reachable: false },
    ]);
    expect(portal.requestDispatchDevices).toHaveBeenCalledWith({ timeoutMs: 2_000 });
  });

  it('says [] with no approved, switched-on pairing, without asking Portal', async () => {
    peerService.listPeers.mockResolvedValue([peer(A, 'pending'), peer(B, 'connected', false)]);

    await expect(service.readPoolPeers()).resolves.toEqual([]);
    expect(portal.requestDispatchDevices).not.toHaveBeenCalled();
  });

  it('says [] when pooling is off in both directions, without reading peers or asking Portal', async () => {
    pooling({ inbound: OFF, outbound: OFF });

    await expect(service.readPoolPeers()).resolves.toEqual([]);
    expect(peerService.listPeers).not.toHaveBeenCalled();
    expect(portal.requestDispatchDevices).not.toHaveBeenCalled();
  });

  it.each([
    ['inbound', { inbound: OFF, outbound: ON }],
    ['outbound', { inbound: ON, outbound: OFF }],
  ])('still reports the pairing with only %s switched off: work moves one way', async (_side, directions) => {
    pooling(directions);

    await expect(service.readPoolPeers()).resolves.toEqual([{ deviceId: 'dev-a', reachable: true }]);
  });

  it('leaves out a peer Portal does not name, and reports the rest', async () => {
    peerService.listPeers.mockResolvedValue([peer(A, 'connected'), peer('friend.other-tailnet.ts.net', 'connected')]);

    await expect(service.readPoolPeers()).resolves.toEqual([{ deviceId: 'dev-a', reachable: true }]);
  });

  it.each([
    ['an empty list, as Portal answers a device registered twice or not at all', []],
    ['only devices with other names', [device('dev-b', B)]],
    ['the peer with no tailnet name reported yet', [device('dev-a', null)]],
  ])('says nothing, not "no peers", when Portal gives %s', async (_what, devices) => {
    portal.requestDispatchDevices.mockResolvedValue(devices);

    await expect(service.readPoolPeers()).resolves.toBeNull();
  });

  it('says nothing when the device list cannot be read', async () => {
    portal.requestDispatchDevices.mockRejectedValue(new Error('PORTAL_REQUEST_FAILED'));

    await expect(service.readPoolPeers()).resolves.toBeNull();
    expect(logger.debug).toHaveBeenCalled();
  });

  it('says nothing on a Hub with no device key or no Portal client', async () => {
    deviceKey = undefined;
    await expect(service.readPoolPeers()).resolves.toBeNull();
    expect(portal.requestDispatchDevices).not.toHaveBeenCalled();

    deviceKey = 'device-key-one';
    await expect(new HubPoolPortalReportService(logger, configuration, peerService).readPoolPeers()).resolves.toBeNull();
  });

  it('matches a name two devices report only when one of them is still active', async () => {
    portal.requestDispatchDevices.mockResolvedValue([device('dev-old', A, 'inactive'), device('dev-a', A)]);
    await expect(service.readPoolPeers()).resolves.toEqual([{ deviceId: 'dev-a', reachable: true }]);

    const ambiguous = new HubPoolPortalReportService(logger, configuration, peerService, portal);
    portal.requestDispatchDevices.mockResolvedValue([device('dev-twin', A), device('dev-a', A)]);
    await expect(ambiguous.readPoolPeers()).resolves.toBeNull();
  });

  it('reuses the list while it names every peer, and reads it again for a peer it lacks', async () => {
    portal.requestDispatchDevices.mockResolvedValue([device('dev-a', A)]);
    await service.readPoolPeers();
    peerService.listPeers.mockResolvedValue([peer(A, 'unreachable')]);

    // Reach comes from the peer row each time: only the name-to-id match is held.
    await expect(service.readPoolPeers()).resolves.toEqual([{ deviceId: 'dev-a', reachable: false }]);
    expect(portal.requestDispatchDevices).toHaveBeenCalledTimes(1);

    peerService.listPeers.mockResolvedValue([peer(A, 'connected'), peer(B, 'connected')]);
    portal.requestDispatchDevices.mockResolvedValue([device('dev-a', A), device('dev-b', B)]);

    await expect(service.readPoolPeers()).resolves.toHaveLength(2);
    expect(portal.requestDispatchDevices).toHaveBeenCalledTimes(2);
  });

  it('reads the list again after an hour, and after the Hub is paired again', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-04T10:00:00Z'));
    await service.readPoolPeers();

    vi.setSystemTime(new Date('2026-12-04T10:59:59Z'));
    await service.readPoolPeers();
    expect(portal.requestDispatchDevices).toHaveBeenCalledTimes(1);

    vi.setSystemTime(new Date('2026-12-04T11:00:00Z'));
    await service.readPoolPeers();
    expect(portal.requestDispatchDevices).toHaveBeenCalledTimes(2);

    deviceKey = 'device-key-two';
    await service.readPoolPeers();
    expect(portal.requestDispatchDevices).toHaveBeenCalledTimes(3);
  });
});
