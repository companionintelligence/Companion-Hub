import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { QueryClient } from '@tanstack/react-query';
import { PUBLIC_WEB_DIAGNOSTICS_QUERY_KEY } from '@/lib/cloudflare-api';
import { cachedAppName, handleAppSseEvent } from '../app-sse-cache';
import { installQueueQueryKey } from '../install-queue';
import { updateInstallationProgress } from '../use-installation-progress';
import { setUpdatePhase } from '../use-update-phase';
import { setDataProgress } from '../use-data-progress';

vi.mock('../use-installation-progress', () => ({
  updateInstallationProgress: vi.fn(),
}));

vi.mock('../use-data-progress', () => ({
  setDataProgress: vi.fn(),
}));

vi.mock('../use-update-phase', () => ({
  setUpdatePhase: vi.fn(),
}));

vi.mock('@/api-client/@tanstack/react-query.gen', () => ({
  getInstalledAppsQueryKey: () => ['getInstalledApps'],
  getInstalledAppUrnsQueryKey: () => ['getInstalledAppUrns'],
  getAppQueryKey: ({ path }: { path: { urn: string } }) => ['getApp', path.urn],
  appContextQueryKey: () => ['appContext'],
  getCustomDomainsQueryKey: () => ['getCustomDomains'],
  getServeStatusQueryKey: () => ['getServeStatus'],
  getStatus3QueryKey: () => ['getStatus3'],
}));

/**
 * Queries `invalidateAppQueries` refreshes for one app: installed apps, installed
 * urns, the app row, app context, the Public Web report that says whether a
 * bound custom domain is still dark, the app's runtime health and its Hub access
 * panel.
 */
const INVALIDATED_PER_APP_EVENT = 7;

describe('handleAppSseEvent', () => {
  let queryClient: {
    cancelQueries: ReturnType<typeof vi.fn>;
    invalidateQueries: ReturnType<typeof vi.fn>;
    removeQueries: ReturnType<typeof vi.fn>;
    setQueryData: ReturnType<typeof vi.fn>;
  };

  beforeEach(() => {
    vi.clearAllMocks();
    queryClient = {
      cancelQueries: vi.fn(),
      invalidateQueries: vi.fn(),
      removeQueries: vi.fn(),
      setQueryData: vi.fn(),
    };
  });

  describe('a failure the page keeps showing', () => {
    const urn = 'ci-memory:ci-marketplace';
    const serviceFailure = { kind: 'restarting' as const, service: 'summary-service', exitCode: 126, logLine: 'permission denied' };
    const cachedError = () => queryClient.setQueryData.mock.calls.filter(([key]) => key[0] === 'app-install-error').map(([, value]) => value);

    it.each(['start_error', 'restart_error'])('keeps a %s that names a failing service', (event) => {
      handleAppSseEvent(queryClient as unknown as QueryClient, {
        event,
        appUrn: urn,
        appStatus: 'stopped',
        error: 'summary-service keeps restarting (exit 126): permission denied',
        errorDetail: 'the logs',
        serviceFailure,
      });

      expect(cachedError()).toEqual([
        expect.objectContaining({
          message: 'summary-service keeps restarting (exit 126): permission denied',
          errorDetail: 'the logs',
          serviceFailure,
        }),
      ]);
    });

    it('does not keep a start error that names no service, which its toast told', () => {
      handleAppSseEvent(queryClient as unknown as QueryClient, {
        event: 'start_error',
        appUrn: urn,
        appStatus: 'stopped',
        error: 'address already in use',
      });

      expect(cachedError()).toEqual([]);
    });

    it('keeps the failing service of a failed install', () => {
      handleAppSseEvent(queryClient as unknown as QueryClient, {
        event: 'install_error',
        appUrn: urn,
        appStatus: 'install_failed',
        error: 'summary-service keeps restarting (exit 126)',
        serviceFailure,
      });

      expect(cachedError()).toEqual([expect.objectContaining({ serviceFailure })]);
    });

    it.each(['starting', 'restarting', 'stopping', 'running'])('forgets it when the app goes %s', (appStatus) => {
      handleAppSseEvent(queryClient as unknown as QueryClient, { event: 'status_change', appUrn: urn, appStatus });

      expect(cachedError()).toEqual([null]);
    });

    it('keeps it when a status sync says nothing new about the app', () => {
      handleAppSseEvent(queryClient as unknown as QueryClient, { event: 'status_change', appUrn: urn, appStatus: 'stopped' });

      expect(cachedError()).toEqual([]);
    });
  });

  it('refetches the Tailscale status and the served ports when tailscaled starts or stops refusing the Hub (CI-Hub#1766)', () => {
    for (const denied of [true, false]) {
      queryClient.invalidateQueries.mockClear();

      handleAppSseEvent(queryClient as unknown as QueryClient, { event: 'tailscale_serve_permission', denied });

      // Settings → Network and every Private VPN access card read the refusal from the Tailscale status.
      expect(queryClient.invalidateQueries.mock.calls.flatMap(([filters]) => (filters.queryKey ? [filters.queryKey] : []))).toEqual([
        ['getStatus3'],
        ['getServeStatus'],
      ]);

      // The top of an app page has usually stopped polling by the time the refusal ends (#2273).
      const { predicate } = queryClient.invalidateQueries.mock.calls.find(([filters]) => filters.predicate)?.[0] ?? {};
      expect(predicate({ queryKey: [{ _id: 'checkAvailability', path: { urn: 'a:b' } }] })).toBe(true);
      expect(predicate({ queryKey: [{ _id: 'getApp', path: { urn: 'a:b' } }] })).toBe(false);
    }
    expect(queryClient.setQueryData).not.toHaveBeenCalled();
    expect(updateInstallationProgress).not.toHaveBeenCalled();
  });

  it('updates install queue cache without invalidating queries', () => {
    handleAppSseEvent(queryClient as unknown as QueryClient, {
      event: 'install_queue',
      active: { urn: 'plane:ci-marketplace', name: 'Plane' },
      queued: [{ urn: 'cloudreve:ci-marketplace', name: 'Cloudreve' }],
    });

    expect(queryClient.setQueryData).toHaveBeenCalledWith(installQueueQueryKey, {
      active: { urn: 'plane:ci-marketplace', name: 'Plane' },
      queued: [{ urn: 'cloudreve:ci-marketplace', name: 'Cloudreve' }],
    });
    expect(queryClient.invalidateQueries).not.toHaveBeenCalled();
  });

  it('updates progress only for installing status_change with progress', () => {
    handleAppSseEvent(queryClient as unknown as QueryClient, {
      event: 'status_change',
      appUrn: 'plane:ci-marketplace',
      appStatus: 'installing',
      progress: 42,
    });

    expect(updateInstallationProgress).toHaveBeenCalledWith('plane:ci-marketplace', { percent: 42 });
    expect(queryClient.setQueryData).toHaveBeenCalledWith(['getApp', 'plane:ci-marketplace'], expect.any(Function));
    expect(queryClient.invalidateQueries).not.toHaveBeenCalled();
  });

  it('passes the download size along with the progress', () => {
    handleAppSseEvent(queryClient as unknown as QueryClient, {
      event: 'status_change',
      appUrn: 'plane:ci-marketplace',
      appStatus: 'installing',
      progress: 70,
      downloadedBytes: 400,
      totalBytes: 1_500,
    });

    expect(updateInstallationProgress).toHaveBeenCalledWith('plane:ci-marketplace', { percent: 70, downloadedBytes: 400, totalBytes: 1_500 });
  });

  // An update reports each step, so the app page can say what it waits for and whether Cancel still works (#2107).
  it("records an update's step without refetching anything", () => {
    handleAppSseEvent(queryClient as unknown as QueryClient, {
      event: 'status_change',
      appUrn: 'uptime-kuma:ci-marketplace',
      appStatus: 'updating',
      updatePhase: 'verifying',
    });

    expect(setUpdatePhase).toHaveBeenCalledWith('uptime-kuma:ci-marketplace', 'verifying');
    expect(queryClient.invalidateQueries).not.toHaveBeenCalled();
  });

  it.each(['starting', 'restarting'])('records that an app which is %s downloads, and that it has gone on', (appStatus) => {
    const event = { event: 'status_change', appUrn: 'uptime-kuma:ci-marketplace', appStatus } as const;

    handleAppSseEvent(queryClient as unknown as QueryClient, { ...event, updatePhase: 'pulling' });
    expect(setUpdatePhase).toHaveBeenLastCalledWith('uptime-kuma:ci-marketplace', 'pulling');

    handleAppSseEvent(queryClient as unknown as QueryClient, event);
    expect(setUpdatePhase).toHaveBeenLastCalledWith('uptime-kuma:ci-marketplace', null);
  });

  it.each(['backing_up', 'restoring', 'updating'])('records the figures of %s without refetching anything', (appStatus) => {
    const dataProgress = { step: 'archiving', doneBytes: 9, totalBytes: 21 } as const;
    handleAppSseEvent(
      queryClient as unknown as QueryClient,
      {
        event: 'status_change',
        appUrn: 'uptime-kuma:ci-marketplace',
        appStatus,
        dataProgress,
        ...(appStatus === 'updating' ? { updatePhase: 'backing_up' } : {}),
      } as never,
    );

    expect(setDataProgress).toHaveBeenCalledWith('uptime-kuma:ci-marketplace', dataProgress);
    expect(queryClient.invalidateQueries).not.toHaveBeenCalled();
  });

  it('forgets the figures when an update moves to a step without any', () => {
    handleAppSseEvent(queryClient as unknown as QueryClient, {
      event: 'status_change',
      appUrn: 'uptime-kuma:ci-marketplace',
      appStatus: 'updating',
      updatePhase: 'starting',
    });

    expect(setDataProgress).toHaveBeenCalledWith('uptime-kuma:ci-marketplace', null);
  });

  it.each(['backup_success', 'backup_error', 'restore_success', 'restore_error'])('forgets the figures on %s', (event) => {
    handleAppSseEvent(queryClient as unknown as QueryClient, { event, appUrn: 'uptime-kuma:ci-marketplace', appStatus: 'running' } as never);

    expect(setDataProgress).toHaveBeenCalledWith('uptime-kuma:ci-marketplace', null);
  });

  it("forgets a previous update's step when a new update starts", () => {
    handleAppSseEvent(queryClient as unknown as QueryClient, { event: 'status_change', appUrn: 'uptime-kuma:ci-marketplace', appStatus: 'updating' });

    expect(setUpdatePhase).toHaveBeenCalledWith('uptime-kuma:ci-marketplace', null);
  });

  it.each(['update_success', 'update_error', 'update_cancelled'])("forgets the update's step and refetches the app on %s", (event) => {
    handleAppSseEvent(queryClient as unknown as QueryClient, { event, appUrn: 'uptime-kuma:ci-marketplace', appStatus: 'running' });

    expect(setUpdatePhase).toHaveBeenCalledWith('uptime-kuma:ci-marketplace', null);
    expect(queryClient.invalidateQueries).toHaveBeenCalledTimes(INVALIDATED_PER_APP_EVENT);
  });

  it.each(['start_cancelled', 'restart_cancelled'])('forgets the download and refetches the app on %s', (event) => {
    handleAppSseEvent(queryClient as unknown as QueryClient, { event, appUrn: 'uptime-kuma:ci-marketplace', appStatus: 'stopped' });

    expect(setUpdatePhase).toHaveBeenCalledWith('uptime-kuma:ci-marketplace', null);
    expect(queryClient.invalidateQueries).toHaveBeenCalledTimes(INVALIDATED_PER_APP_EVENT);
  });

  describe('the name a toast gives an app', () => {
    const urn = 'uptime-kuma:ci-marketplace';
    const cacheWith = (entries: Record<string, unknown>) => ({ getQueryData: (key: unknown) => entries[JSON.stringify(key)] });

    it('is the name its page shows, from the cached app', () => {
      const cache = cacheWith({ [JSON.stringify(['getApp', urn])]: { info: { name: 'Uptime Kuma' } } });

      expect(cachedAppName(cache as unknown as QueryClient, urn, 'uptime-kuma')).toBe('Uptime Kuma');
    });

    it('comes from the installed apps when the app itself is not cached', () => {
      const cache = cacheWith({ [JSON.stringify(['getInstalledApps'])]: { installed: [{ info: { urn, name: 'Uptime Kuma' } }] } });

      expect(cachedAppName(cache as unknown as QueryClient, urn, 'uptime-kuma')).toBe('Uptime Kuma');
    });

    it('falls back to the id in its URN', () => {
      expect(cachedAppName(cacheWith({}) as unknown as QueryClient, urn, 'uptime-kuma')).toBe('uptime-kuma');
    });
  });

  it('invalidates installed and app queries on status transition without progress', () => {
    handleAppSseEvent(queryClient as unknown as QueryClient, {
      event: 'status_change',
      appUrn: 'plane:ci-marketplace',
      appStatus: 'running',
    });

    expect(updateInstallationProgress).toHaveBeenCalledWith('plane:ci-marketplace', null);
    expect(queryClient.setQueryData).toHaveBeenCalledWith(['getApp', 'plane:ci-marketplace'], expect.any(Function));
    expect(queryClient.invalidateQueries).toHaveBeenCalledTimes(INVALIDATED_PER_APP_EVENT);
  });

  it('refreshes install queue when an app enters installing', () => {
    handleAppSseEvent(queryClient as unknown as QueryClient, {
      event: 'status_change',
      appUrn: 'plane:ci-marketplace',
      appStatus: 'installing',
    });

    expect(queryClient.invalidateQueries).toHaveBeenCalledWith({ queryKey: installQueueQueryKey });
  });

  it('invalidates on install_success', () => {
    handleAppSseEvent(queryClient as unknown as QueryClient, {
      event: 'install_success',
      appUrn: 'plane:ci-marketplace',
      appStatus: 'running',
    });

    expect(queryClient.invalidateQueries).toHaveBeenCalledTimes(INVALIDATED_PER_APP_EVENT);
    expect(queryClient.setQueryData).toHaveBeenCalledWith(['getApp', 'plane:ci-marketplace'], expect.any(Function));
    expect(queryClient.setQueryData).toHaveBeenCalledWith(['app-install-error', 'plane:ci-marketplace'], null);
  });

  it('clears app and runtime-health caches on uninstall_success', () => {
    handleAppSseEvent(queryClient as unknown as QueryClient, {
      event: 'uninstall_success',
      appUrn: 'plane:ci-marketplace',
    });

    expect(queryClient.setQueryData).toHaveBeenCalledWith(['app-install-error', 'plane:ci-marketplace'], null);
    expect(queryClient.setQueryData).toHaveBeenCalledWith(['getApp', 'plane:ci-marketplace'], expect.any(Function));
    expect(queryClient.cancelQueries).toHaveBeenCalledWith({ queryKey: ['app-runtime-health', 'plane:ci-marketplace'] });
    expect(queryClient.removeQueries).toHaveBeenCalledWith({ queryKey: ['app-runtime-health', 'plane:ci-marketplace'] });
    expect(queryClient.invalidateQueries).toHaveBeenCalledTimes(INVALIDATED_PER_APP_EVENT);
  });

  it('clears caches and progress on install_cancelled (like uninstall)', () => {
    handleAppSseEvent(queryClient as unknown as QueryClient, {
      event: 'install_cancelled',
      appUrn: 'plane:ci-marketplace',
      appStatus: 'missing',
    });

    expect(updateInstallationProgress).toHaveBeenCalledWith('plane:ci-marketplace', null);
    expect(queryClient.setQueryData).toHaveBeenCalledWith(['app-install-error', 'plane:ci-marketplace'], null);
    // App record is cleared (set to { app: null }) just like an uninstall.
    expect(queryClient.setQueryData).toHaveBeenCalledWith(['getApp', 'plane:ci-marketplace'], expect.any(Function));
    expect(queryClient.removeQueries).toHaveBeenCalledWith({ queryKey: ['app-runtime-health', 'plane:ci-marketplace'] });
    expect(queryClient.invalidateQueries).toHaveBeenCalledTimes(INVALIDATED_PER_APP_EVENT);
  });

  it('ignores transient stopped status_change while the app is restarting', () => {
    queryClient.setQueryData.mockImplementation((key, updater) => {
      if (key[0] === 'getApp') {
        const current = {
          app: {
            urn: 'plane:ci-marketplace',
            status: 'restarting',
          },
        };
        if (typeof updater === 'function') {
          updater(current);
        }
      }
    });

    handleAppSseEvent(queryClient as unknown as QueryClient, {
      event: 'status_change',
      appUrn: 'plane:ci-marketplace',
      appStatus: 'stopped',
    });

    expect(queryClient.invalidateQueries).not.toHaveBeenCalled();
  });

  it('clears a stale install-error banner when a later start_success lands the app on running', () => {
    // Regression: an install that failed once (banner cached under app-install-error) followed by a
    // successful manual start/restart previously left the banner stuck — start_success/restart_success
    // never flowed through the status_change branch that clears it.
    handleAppSseEvent(queryClient as unknown as QueryClient, {
      event: 'start_success',
      appUrn: 'safeos:ci-marketplace',
      appStatus: 'running',
    });

    expect(queryClient.setQueryData).toHaveBeenCalledWith(['app-install-error', 'safeos:ci-marketplace'], null);
  });

  it('clears a stale install-error banner on restart_success landing on running', () => {
    handleAppSseEvent(queryClient as unknown as QueryClient, {
      event: 'restart_success',
      appUrn: 'safeos:ci-marketplace',
      appStatus: 'running',
    });

    expect(queryClient.setQueryData).toHaveBeenCalledWith(['app-install-error', 'safeos:ci-marketplace'], null);
  });

  // The degraded banner, the "Needs attention" pill and Force Stop read runtime health, which only polls every 15 s.
  it.each([
    ['stop_success', 'stopped'],
    ['start_success', 'running'],
    ['restart_success', 'running'],
    ['status_change', 'stopping'],
  ])('refetches the runtime health on %s so the degraded banner follows the new state', (event, appStatus) => {
    handleAppSseEvent(queryClient as unknown as QueryClient, { event, appUrn: 'cpu-hog:_user', appStatus } as never);

    expect(queryClient.invalidateQueries).toHaveBeenCalledWith({ queryKey: ['app-runtime-health', 'cpu-hog:_user'] });
  });

  it('does not touch the install-error cache on stop_success (app is not running)', () => {
    handleAppSseEvent(queryClient as unknown as QueryClient, {
      event: 'stop_success',
      appUrn: 'safeos:ci-marketplace',
      appStatus: 'stopped',
    });

    expect(queryClient.setQueryData).not.toHaveBeenCalledWith(['app-install-error', 'safeos:ci-marketplace'], null);
  });

  it('refetches the custom-domain listing as well as the app on custom_domain_changed', () => {
    // The picker disables options and names the domains another Hub holds from the listing, not from the app row.
    handleAppSseEvent(queryClient as unknown as QueryClient, {
      event: 'custom_domain_changed',
      appUrn: 'comfyui:ci-marketplace',
    });

    expect(queryClient.invalidateQueries).toHaveBeenCalledWith({ queryKey: ['getCustomDomains'] });
    expect(queryClient.invalidateQueries).toHaveBeenCalledWith({ queryKey: ['getApp', 'comfyui:ci-marketplace'] });
  });

  it('refetches the Public Web report under the key every surface reads it by', () => {
    // A bare call count cannot see this: any fifth key satisfies it. The dashboard
    // banner, the app page banner and the tile badge all mount
    // `PUBLIC_WEB_DIAGNOSTICS_QUERY_KEY`, so a hand-written literal here would leave
    // all three asking for a restart that has already happened.
    handleAppSseEvent(queryClient as unknown as QueryClient, {
      event: 'custom_domain_changed',
      appUrn: 'comfyui:ci-marketplace',
    });

    expect(queryClient.invalidateQueries).toHaveBeenCalledWith({ queryKey: PUBLIC_WEB_DIAGNOSTICS_QUERY_KEY });
  });

  it('refetches the app and the Public Web report when its public domain moved', () => {
    // The row's public domain changed, so every URL the app page and the Public Web
    // report show was composed from the old one.
    handleAppSseEvent(queryClient as unknown as QueryClient, {
      event: 'public_domain_changed',
      appUrn: 'n8n:ci-marketplace',
      hostname: 'n8n-core-2-acme.ci.computer',
    });

    expect(queryClient.invalidateQueries).toHaveBeenCalledWith({ queryKey: ['getApp', 'n8n:ci-marketplace'] });
    expect(queryClient.invalidateQueries).toHaveBeenCalledWith({ queryKey: PUBLIC_WEB_DIAGNOSTICS_QUERY_KEY });
    expect(queryClient.invalidateQueries).not.toHaveBeenCalledWith({ queryKey: ['getCustomDomains'] });
  });

  it('refetches an app whose host port moved while no page was connected and leaves its status alone', () => {
    handleAppSseEvent(queryClient as unknown as QueryClient, {
      event: 'host_port_moved',
      appUrn: 'n8n:ci-marketplace',
      movedHostPort: { from: 10000, to: 10001 },
    });

    expect(queryClient.invalidateQueries).toHaveBeenCalledWith({ queryKey: ['getApp', 'n8n:ci-marketplace'] });
    expect(queryClient.setQueryData).not.toHaveBeenCalled();
  });

  // #2101: another tab's install has no row during its checks. The event says what is under way, so
  // every open page shows it at once, and the read that follows brings the rest.
  it('marks the operation an install began on the app at once, and reads the app again', () => {
    handleAppSseEvent(queryClient as unknown as QueryClient, { event: 'operation_change', appUrn: 'audiomass:ci-marketplace', operation: 'install' });

    const [key, update] = queryClient.setQueryData.mock.calls[0] as [unknown, (current: unknown) => unknown];
    expect(key).toEqual(['getApp', 'audiomass:ci-marketplace']);
    expect(update({ app: null, info: { id: 'audiomass' } })).toEqual({ app: null, info: { id: 'audiomass' }, operation: { command: 'install' } });
    expect(update(undefined)).toBeUndefined();
    expect(queryClient.invalidateQueries).toHaveBeenCalledWith({ queryKey: ['getApp', 'audiomass:ci-marketplace'] });
    expect(queryClient.invalidateQueries).toHaveBeenCalledWith({ queryKey: ['getInstalledApps'] });
  });

  it('clears the operation when the install ends with nothing under way', () => {
    handleAppSseEvent(queryClient as unknown as QueryClient, { event: 'operation_change', appUrn: 'audiomass:ci-marketplace', operation: null });

    const [, update] = queryClient.setQueryData.mock.calls[0] as [unknown, (current: unknown) => unknown];
    expect(update({ app: null, operation: { command: 'install' } })).toEqual({ app: null, operation: undefined });
  });

  it.each(['updating', 'resetting', 'restoring', 'uninstalling'])('forgets the last failure when the app starts %s', (appStatus) => {
    handleAppSseEvent(queryClient as unknown as QueryClient, { event: 'status_change', appUrn: 'comfyui:ci-marketplace', appStatus });

    expect(queryClient.setQueryData).toHaveBeenCalledWith(['app-install-error', 'comfyui:ci-marketplace'], null);
  });

  it('leaves the custom-domain listing alone on other lifecycle events', () => {
    handleAppSseEvent(queryClient as unknown as QueryClient, {
      event: 'restart_success',
      appUrn: 'comfyui:ci-marketplace',
      appStatus: 'running',
    });

    expect(queryClient.invalidateQueries).not.toHaveBeenCalledWith({ queryKey: ['getCustomDomains'] });
  });
});
