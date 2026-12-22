import { describe, expect, it, vi } from 'vitest';

// startAuth imports the lifecycle service for its Private VPN sync; the real module drags in most of the backend.
vi.mock('../../app-lifecycle/app-lifecycle.service', () => ({ AppLifecycleService: class AppLifecycleService {} }));

import { TailscaleController } from '../tailscale.controller';
import { servePermissionCommand, TailscaleService, type TailscaleStatus } from '../tailscale.service';

/** A host Tailscale client that is signed in, with one peer, as `getStatus` parses it. */
const CONNECTED: TailscaleStatus = {
  installed: true,
  connected: true,
  version: '1.102.3',
  hostname: 'laptop',
  nodeFqdn: 'laptop.tailxyz.ts.net',
  tailnet: 'tailxyz.ts.net',
  ip: '100.64.0.17',
  supportsServices: true,
  httpsAvailable: true,
  backendState: 'Running',
  authUrl: null,
  peers: [{ id: 'n1', nodeFqdn: 'desk.tailxyz.ts.net', hostname: 'desk', ip: '100.64.0.18', online: true, os: 'linux' }],
};

function controllerOver(status: TailscaleStatus) {
  const service = new TailscaleService();
  vi.spyOn(service, 'getStatus').mockResolvedValue(status);
  return { service, controller: new TailscaleController(service, {} as never, {} as never, {} as never) };
}

describe('GET /tailscale/status', () => {
  it('passes on every field tailscaled reported, and no refusal while none stands', async () => {
    const { controller } = controllerOver(CONNECTED);

    await expect(controller.getStatus()).resolves.toEqual({ ...CONNECTED, servePermission: { denied: false, remedy: null, deniedSince: null } });
  });

  it('reports a standing refusal with the command that ends it and when it began (CI-Hub#1766)', async () => {
    const { service, controller } = controllerOver(CONNECTED);
    service.recordServePermissionDenied(new Date('2026-10-01T09:00:00.000Z'));

    await expect(controller.getStatus()).resolves.toMatchObject({
      connected: true,
      servePermission: { denied: true, remedy: servePermissionCommand(), deniedSince: '2026-10-01T09:00:00.000Z' },
    });
  });
});

describe('POST /tailscale/auth/start', () => {
  function controllerFor(result: { authUrl: string; reconnected?: boolean }) {
    const service = new TailscaleService();
    vi.spyOn(service, 'isCliAvailable').mockResolvedValue(true);
    vi.spyOn(service, 'startAuth').mockResolvedValue(result);
    // The sync after a connect is best-effort, so a module ref that resolves no lifecycle service skips it.
    const moduleRef = { get: vi.fn(() => null) };
    const logger = { warn: vi.fn(), debug: vi.fn(), error: vi.fn(), info: vi.fn() };
    // The Services service goes unused here: a connect only asks the lifecycle service to sync.
    return new TailscaleController(service, {} as never, moduleRef as never, logger as never);
  }

  it('says the Hub brought the tailnet back when it was only turned off', async () => {
    await expect(controllerFor({ authUrl: '', reconnected: true }).startAuth()).resolves.toEqual({
      success: true,
      alreadyAuthenticated: true,
      reconnected: true,
    });
  });

  it('keeps the plain answer for a Hub that was already connected', async () => {
    await expect(controllerFor({ authUrl: '' }).startAuth()).resolves.toEqual({ success: true, alreadyAuthenticated: true });
  });

  describe('when no tailscaled answers', () => {
    function controllerWithout(canStart: boolean) {
      const service = new TailscaleService();
      vi.spyOn(service, 'isCliAvailable').mockResolvedValue(false);
      vi.spyOn(service, 'canStartOwnNode').mockResolvedValue(canStart);
      const calls: string[] = [];
      vi.spyOn(service, 'startAuth').mockImplementation(async () => {
        calls.push('startAuth');
        return { authUrl: 'https://login.tailscale.com/a/1' };
      });
      const services = { startNode: vi.fn(async () => void calls.push('startNode')) };
      return { calls, services, controller: new TailscaleController(service, services as never, {} as never, {} as never) };
    }

    it("starts the Hub's own container, then signs in", async () => {
      const { calls, controller } = controllerWithout(true);

      await expect(controller.startAuth()).resolves.toEqual({ success: true, authUrl: 'https://login.tailscale.com/a/1' });
      expect(calls).toEqual(['startNode', 'startAuth']);
    });

    it('starts nothing beside a host Tailscale client it cannot reach', async () => {
      const { calls, controller } = controllerWithout(false);

      await expect(controller.startAuth()).rejects.toThrow('TAILSCALE_ERROR_CLI_UNAVAILABLE');
      expect(calls).toEqual([]);
    });
  });
});
