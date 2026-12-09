import { appendPoolSample, EMPTY_SAMPLE_WINDOW, emptyRoutingBucket, type PoolNodeCard } from '@/modules/system/pool-node-series';
import type { PoolReach } from '@/modules/system/use-dashboard-data';
import { fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import { PoolTab } from '../pool-tab';

const card = (key: string, status: string, local = false): PoolNodeCard =>
  ({
    key,
    label: key,
    local,
    fqdn: local ? null : `${key}.capybara.ts.net`,
    direction: local ? null : 'outbound',
    status,
    hardwareTier: 'high',
    backends: [{ type: 'ollama', healthy: true, models: 4 }],
    models: status === 'connected' || local ? 4 : null,
    inFlight: 0,
    inFlightMeaning: local ? 'local-engines' : 'forwarded-by-us',
    peerReportedInFlight: null,
    pressureBand: null,
    pressureSource: null,
    containers: null,
    lastSeenAt: '2026-11-11T09:00:00Z',
    consecutiveFailures: status === 'unreachable' ? 83 : 0,
    capabilitiesError: null,
    firstByte: null,
    decode: null,
  }) as PoolNodeCard;

const reach: PoolReach = { connected: 1, unreachable: 1, probeFailures: 0, reachableModels: 4, exclusiveModels: 0, peerInFlight: null };
const ready = { pending: false, failed: false };
const NOW = Date.parse('2026-11-12T05:00:00Z');

function renderTab(props: Partial<Parameters<typeof PoolTab>[0]> = {}) {
  return render(
    <MemoryRouter>
      <PoolTab
        pool={{ enabled: true }}
        state={ready}
        cards={[card('local', 'local', true), card('beta-1', 'unreachable'), card('core-14', 'connected')]}
        reach={reach}
        models={[{ model: 'gemma3:1b', nodes: ['This Hub', 'core-14'] }]}
        manageHub
        now={NOW}
        samples={EMPTY_SAMPLE_WINDOW}
        buckets={[]}
        entries={[]}
        routingState={ready}
        {...props}
      />
    </MemoryRouter>,
  );
}

describe('AI pool tab', () => {
  it('lists this Hub first and opens a peer onto its details', () => {
    renderTab();

    const rows = screen.getAllByTestId('resources-pool-row');
    expect(rows[0]?.textContent).toContain('This Hub');
    fireEvent.click(screen.getByRole('button', { name: 'Show details for beta-1' }));
    expect(screen.getByText('beta-1.capybara.ts.net')).toBeTruthy();
    expect(screen.getByText('83')).toBeTruthy();
    expect(screen.getByRole('link', { name: /Open its Resources page/ }).getAttribute('href')).toBe(
      'https://beta-1.capybara.ts.net/resource-monitor',
    );
  });

  it("shows a peer's own load under Working on, not the requests this Hub forwarded to it", () => {
    renderTab({
      cards: [
        { ...card('local', 'local', true), inFlight: 2 },
        { ...card('core-14', 'connected'), inFlight: 5, peerReportedInFlight: 1 },
      ],
    });

    // Hub, status, models, working on.
    const workingOn = screen.getAllByTestId('resources-pool-row').map((row) => row.querySelectorAll('td')[3]?.textContent);
    expect(workingOn).toEqual(['2', '1']);
  });

  it('offers pool settings only to someone who manages the Hub', () => {
    const { unmount } = renderTab();
    expect(screen.getByRole('link', { name: 'Pool settings' })).toBeTruthy();
    unmount();

    renderTab({ manageHub: false });
    expect(screen.queryByRole('link', { name: 'Pool settings' })).toBeNull();
  });

  it('invites a manager to add a Hub when nothing is paired, and tells a member who can', () => {
    const { unmount } = renderTab({ cards: [card('local', 'local', true)] });
    expect(screen.getByText('No other Hub has joined your pool')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Add a Hub' })).toBeTruthy();
    unmount();

    renderTab({ cards: [card('local', 'local', true)], manageHub: false });
    expect(screen.queryByRole('link', { name: 'Add a Hub' })).toBeNull();
    expect(screen.getByText(/When the person who manages this Hub/)).toBeTruthy();
  });

  // The pool's settings are the Hub Pool card on Settings > Network. Settings > AI has none of them.
  it('sends every button that changes the pool to the Hub Pool card on Settings > Network', () => {
    const poolSettings = '/settings?tab=network&section=pool';
    const { unmount } = renderTab();
    expect(screen.getByRole('link', { name: 'Pool settings' }).getAttribute('href')).toBe(poolSettings);
    unmount();

    const empty = renderTab({ cards: [card('local', 'local', true)] });
    expect(screen.getByRole('link', { name: 'Add a Hub' }).getAttribute('href')).toBe(poolSettings);
    empty.unmount();

    renderTab({ cards: [card('local', 'local', true)], pool: { enabled: false } });
    expect(screen.getByRole('link', { name: 'Turn on pooling' }).getAttribute('href')).toBe(poolSettings);
  });

  it("doesn't offer to turn pooling on when the Hub's .env turned it off", () => {
    renderTab({ cards: [card('local', 'local', true)], pool: { enabled: false, disabledBy: 'env' } });

    expect(screen.queryByRole('link', { name: 'Turn on pooling' })).toBeNull();
    expect(screen.getByRole('link', { name: 'Pool settings' }).getAttribute('href')).toBe('/settings?tab=network&section=pool');
  });

  it('says when this Hub sends work to no other Hub', () => {
    const { unmount } = renderTab({ pool: { enabled: false } });
    expect(screen.getByText(/Pooling is off/)).toBeTruthy();
    unmount();

    renderTab({ pool: { enabled: true, directions: { outbound: { enabled: false } } } as Parameters<typeof PoolTab>[0]['pool'] });
    expect(screen.getByText(/Sending work to other Hubs is off/)).toBeTruthy();
  });

  it('says the pool failed to load instead of showing an empty pool', () => {
    renderTab({ state: { pending: false, failed: true }, cards: [] });

    expect(screen.getByText(/Couldn't load the pool/)).toBeTruthy();
    expect(screen.queryByTestId('resources-pool-empty')).toBeNull();
  });

  it("draws each Hub's in-flight trend from the samples this browser watched", () => {
    const watched = appendPoolSample(appendPoolSample(EMPTY_SAMPLE_WINDOW, { at: NOW - 30_000, inFlight: { local: 0, 'core-14': 1 } }), {
      at: NOW,
      inFlight: { local: 1, 'core-14': 1 },
    });
    renderTab({ samples: watched });

    expect(screen.getAllByRole('img', { name: /core-14/ }).length).toBeGreaterThan(0);
  });

  it('charts the routing decisions of the last half hour, and says how many', () => {
    renderTab({ buckets: [{ ...emptyRoutingBucket(NOW), served: 5 }] });

    expect(screen.getByTestId('decision-bars-total').textContent).toContain('5');
  });
});
