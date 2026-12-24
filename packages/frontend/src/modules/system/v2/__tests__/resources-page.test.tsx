import { fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import ResourcesPage from '../resources-page';

/*
 * The page with its data hooks stubbed: which tab opens, the notice it raises from the same checks
 * the previous page used, and what changes for someone who doesn't manage the Hub.
 */

const access = vi.hoisted(() => ({ manageHub: true }));
const data = vi.hoisted(() => ({
  peers: [] as Record<string, unknown>[],
  pins: [] as Record<string, unknown>[],
  capabilitiesError: null as string | null,
  watchLinks: undefined as boolean | undefined,
  routingEntries: [] as Record<string, unknown>[],
  routingReadAt: undefined as number | undefined,
}));

// One fetch time for the whole run, as react-query keeps `dataUpdatedAt` between renders of the same data.
// A fresh timestamp per render would read as a new poll on every render, which the pool samples record.
const FETCHED_AT = Date.now();
const answered = (value: unknown) => ({ data: value, isPending: false, isError: false, dataUpdatedAt: FETCHED_AT });

vi.mock('@/lib/hooks/use-hub-access', () => ({ useHubAccess: () => ({ manageHub: access.manageHub, isPending: false }) }));

vi.mock('@/modules/system/use-dashboard-data', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useDashboardData: ({ watchLinks }: { watchLinks?: boolean } = {}) => {
    data.watchLinks = watchLinks;

    return dashboard();
  },
}));

const dashboard = () => ({
  containers: answered({ sampledAt: new Date().toISOString(), apps: [], history: [], unattributedGpu: null, gpuVramSource: 'absent' }),
  pool: answered({
    enabled: true,
    localNode: { backends: [{ type: 'ollama', healthy: true, modelsLoaded: ['gemma3:1b'] }], capabilitiesError: data.capabilitiesError },
    peers: data.peers,
    pins: data.pins,
    settings: { poolHealthPollSeconds: 30 },
  }),
  routingLog: {
    ...answered({ entries: data.routingEntries, summary: { startedAt: new Date().toISOString() } }),
    dataUpdatedAt: data.routingReadAt ?? FETCHED_AT,
  },
  inference: answered({ backends: [{ type: 'ollama', running: true, healthy: true }] }),
  memory: answered({}),
  residency: answered({ backends: [], residentCount: 0, sampledAt: new Date().toISOString() }),
  hardware: answered({ cpu: { cores: 8 }, ram: { totalMb: 16_384, availableMb: 8_192, usedMb: 8_192 } }),
  cloudProviders: answered([]),
  systemLoad: answered({ cpuLoad: 4, cpuCores: 8, diskUsed: 100, diskSize: 500, percentUsed: 20, memoryTotal: 16, memoryUsed: 8 }),
});

vi.mock('../use-resources-data', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useTelemetry: () => ({ points: [], bucketSeconds: 5, query: { isPending: false, isError: false } }),
  useDiskModels: () => ({ models: [], pending: false, failed: false }),
  useAppNames: () => new Map(),
}));

const unreachable = {
  id: 'p1',
  nodeFqdn: 'beta-1.capybara.ts.net',
  status: 'unreachable',
  enabled: true,
  direction: 'outbound',
  consecutiveFailures: 5,
  lastSeenAt: '2026-11-11 09:00:00',
};

function renderAt(path: string) {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <ResourcesPage />
    </MemoryRouter>,
  );
}

/** A Hub in the pool that this one has sent a request to, and the log's row for it. */
const den = {
  id: 'p1',
  nodeFqdn: 'den.example-tailnet.ts.net',
  displayName: 'den',
  status: 'connected',
  enabled: true,
  inFlightRequests: 1,
  lastCapabilities: { backends: [{ type: 'ollama', healthy: true, modelsLoaded: ['gemma3:1b'] }] },
};
const sentToDen = { at: new Date().toISOString(), direction: 'outbound', node: den.nodeFqdn, peerId: den.id, outcome: 'served', totalMs: null };

describe('Resources page', () => {
  beforeEach(() => {
    window.localStorage.clear();
    access.manageHub = true;
    data.peers = [];
    data.pins = [];
    data.capabilitiesError = null;
    data.routingEntries = [];
    data.routingReadAt = undefined;
  });

  afterEach(() => vi.restoreAllMocks());

  it('opens on Performance and on the tab the address names', () => {
    const { unmount } = renderAt('/resource-monitor');
    expect(screen.getByRole('tab', { name: 'Performance' }).getAttribute('aria-selected')).toBe('true');
    unmount();

    renderAt('/resource-monitor?tab=requests');
    expect(screen.getByRole('tab', { name: 'Requests' }).getAttribute('aria-selected')).toBe('true');
  });

  it('follows requests between Hubs closely only while the pool is on screen', () => {
    const { unmount } = renderAt('/resource-monitor');
    expect(data.watchLinks).toBe(false);
    unmount();

    renderAt('/resource-monitor?tab=pool');
    expect(data.watchLinks).toBe(true);
  });

  it('sends a light over a link when a fresh reading of the log says a reply is under way', () => {
    // As wide as the page draws it. jsdom measures 0, and a drawing that narrow has no lights.
    vi.spyOn(HTMLDivElement.prototype, 'getBoundingClientRect').mockReturnValue({ width: 714 } as DOMRect);
    data.peers = [den];
    data.routingEntries = [sentToDen];
    data.routingReadAt = Date.now();
    renderAt('/resource-monitor?tab=pool');

    expect(screen.getByTestId('pool-lights').querySelectorAll('[data-light]')).toHaveLength(1);
    expect(screen.getByTestId('pool-reach-now').textContent).toBe('At the last check: den (replying).');
  });

  it('takes the newer reading at its word when the counters and the log disagree', () => {
    data.peers = [den];
    data.routingEntries = [{ ...sentToDen, totalMs: 4200 }];
    const now = () => screen.getByTestId('pool-reach-now').textContent;

    // The counters say there is another request, which a log read before them cannot know.
    data.routingReadAt = FETCHED_AT - 5_000;
    const { unmount } = renderAt('/resource-monitor?tab=pool');
    expect(now()).toBe('At the last check: den (request in progress).');
    unmount();

    // A log read after them knows that this one has ended.
    data.routingReadAt = FETCHED_AT + 5_000;
    renderAt('/resource-monitor?tab=pool');
    expect(now()).toBe('');
  });

  it('raises no notice when nothing is wrong', () => {
    renderAt('/resource-monitor');

    expect(screen.queryByTestId('resources-notice')).toBeNull();
  });

  it('says in words when a Hub in the pool cannot be reached, and goes there', () => {
    data.peers = [unreachable];
    renderAt('/resource-monitor');

    expect(screen.getByText("1 Hub in your pool can't be reached.")).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Show pool' }));
    expect(screen.getByRole('tab', { name: 'AI pool' }).getAttribute('aria-selected')).toBe('true');
  });

  it('counts a Hub that is down and failing its probes once, and a second Hub failing probes too', () => {
    data.peers = [
      unreachable,
      { ...unreachable, id: 'p2', nodeFqdn: 'core-7.capybara.ts.net', status: 'connected', consecutiveFailures: 2 },
      { ...unreachable, id: 'p3', nodeFqdn: 'core-9.capybara.ts.net', status: 'unreachable', enabled: false },
    ];
    renderAt('/resource-monitor');

    expect(screen.getByText("2 Hubs in your pool can't be reached.")).toBeTruthy();
  });

  it("doesn't call a connected Hub that is only failing probes unreachable", () => {
    data.peers = [{ ...unreachable, status: 'connected', consecutiveFailures: 2 }];
    renderAt('/resource-monitor');

    expect(screen.getByText('1 Hub in your pool is failing its health checks.')).toBeTruthy();
    expect(screen.queryByText(/can't be reached/)).toBeNull();
  });

  it('sends a pool setting that is not taking effect to the Hub Pool card on Settings > Network', () => {
    data.pins = [{ id: 'pin-1', model: 'gemma3:1b', targetKind: 'peer', targetAvailable: false }];
    renderAt('/resource-monitor');

    expect(screen.getByText("A pool setting isn't taking effect.")).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Pool settings' }).getAttribute('href')).toBe('/settings?tab=network&section=pool');
    expect(screen.queryByRole('link', { name: 'AI settings' })).toBeNull();
  });

  // The Hub Pool card could only repeat it: the engines are set up on Settings > AI.
  it('sends engines this Hub cannot reach to Settings > AI, not the pool settings', () => {
    data.capabilitiesError = 'ollama did not answer';
    renderAt('/resource-monitor');

    expect(screen.getByText("This Hub can't reach its own AI engines, so the pool doesn't know which models it has.")).toBeTruthy();
    expect(screen.getByRole('link', { name: 'AI settings' }).getAttribute('href')).toBe('/settings?tab=ai');
    expect(screen.queryByText("A pool setting isn't taking effect.")).toBeNull();
    expect(screen.queryByRole('link', { name: 'Pool settings' })).toBeNull();
  });

  it('gives a stale pin and unreachable engines a line and a button each', () => {
    data.pins = [{ id: 'pin-1', model: 'gemma3:1b', targetKind: 'peer', targetAvailable: false }];
    data.capabilitiesError = 'ollama did not answer';
    renderAt('/resource-monitor');

    expect(screen.getByRole('link', { name: 'Pool settings' }).getAttribute('href')).toBe('/settings?tab=network&section=pool');
    expect(screen.getByRole('link', { name: 'AI settings' }).getAttribute('href')).toBe('/settings?tab=ai');
  });

  it('shows a member the pool without the buttons that change it', () => {
    access.manageHub = false;
    renderAt('/resource-monitor?tab=pool');

    expect(screen.getByText('No other Hub has joined your pool')).toBeTruthy();
    expect(screen.queryByRole('link', { name: 'Add a Hub' })).toBeNull();
  });
});
