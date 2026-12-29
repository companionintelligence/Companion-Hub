import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MemoryRouter } from 'react-router';
import { HorizontalAppList } from './horizontal-app-list';

const { getMarketplaceAppImageUrl } = vi.hoisted(() => ({
  getMarketplaceAppImageUrl: vi.fn(() => 'logo.png'),
}));

vi.mock('@/lib/marketplace-image-url', () => ({
  getMarketplaceAppImageUrl,
}));

vi.mock('@/modules/app/components/install-retry-button/install-retry-button', () => ({
  InstallRetryButton: ({ name, slug }: { name: string; slug: string }) => (
    <button type="button" data-testid={`retry-install-${slug}`}>
      Retry install {name}
    </button>
  ),
}));

type Entry = Parameters<typeof HorizontalAppList>[0]['apps'][number];

/** An entry as `addOptimisticInstalledApp` writes it: a synthetic row that is not in the DB yet. */
const ghost = (urn: string, name: string, id: number): Entry => ({ info: { urn, name }, app: { id, status: 'installing' } }) as unknown as Entry;

/** An entry as the server returns it: a real DB row with a real serial id. */
const real = (urn: string, name: string, id: number): Entry => ({ info: { urn, name }, app: { id, status: 'running' } }) as unknown as Entry;

const renderList = (apps: Entry[]) =>
  render(
    <MemoryRouter>
      <HorizontalAppList apps={apps} />
    </MemoryRouter>,
  );

describe('HorizontalAppList', () => {
  let consoleError: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    consoleError.mockRestore();
  });

  // The onboarding ghost-tile bug. Every optimistic entry used to carry `app.id: -1`, and the list
  // keyed tiles by `app.id` — so N optimistic apps collided on one React key. React keeps a single
  // fiber per key, so when the array was swapped for the real rows only ONE stale fiber was deleted
  // and the other N-1 kept their DOM nodes: N apps rendered as 2N-1 tiles.
  it('MUST NOT strand ghost tiles when optimistic rows are replaced by real ones', () => {
    const optimistic = [ghost('ci-hermes:ci-marketplace', 'Hermes', -1), ghost('ci-planning:ci-marketplace', 'Planning', -1)];

    const { rerender } = renderList(optimistic);
    expect(screen.getAllByRole('link')).toHaveLength(2);

    rerender(
      <MemoryRouter>
        <HorizontalAppList apps={[real('ci-hermes:ci-marketplace', 'Hermes', 1), real('ci-planning:ci-marketplace', 'Companion Planning', 2)]} />
      </MemoryRouter>,
    );

    // Two apps must render two tiles — not three.
    expect(screen.getAllByRole('link')).toHaveLength(2);
    // And React must never have warned about duplicate keys, which is what causes the stranding.
    const warnedOnDuplicateKey = consoleError.mock.calls.some((args: unknown[]) => /same key|two children/i.test(String(args[0])));
    expect(warnedOnDuplicateKey).toBe(false);
  });

  it('MUST update a tile in place as it goes from optimistic to installed', () => {
    const urn = 'ci-planning:ci-marketplace';

    const { rerender } = renderList([ghost(urn, 'Planning', -1)]);
    expect(screen.getByText('Planning')).toBeInTheDocument();

    rerender(
      <MemoryRouter>
        <HorizontalAppList apps={[real(urn, 'Companion Planning', 4)]} />
      </MemoryRouter>,
    );

    expect(screen.getAllByRole('link')).toHaveLength(1);
    expect(screen.getByText('Companion Planning')).toBeInTheDocument();
    expect(screen.queryByText('Planning')).not.toBeInTheDocument();
  });

  // A urn identifies an app exactly once. The DB has no unique index on (app_name, app_store_slug),
  // so keep the UI correct even if a duplicate row ever reaches it.
  it('MUST render a urn only once even if the server returns it twice', () => {
    renderList([real('ci-hermes:ci-marketplace', 'Hermes', 1), real('ci-hermes:ci-marketplace', 'Hermes', 9)]);

    expect(screen.getAllByRole('link')).toHaveLength(1);
    expect(screen.getByRole('status')).toHaveTextContent('1 of 1 running');
  });

  it('filters on the full name and ID across both views, clearing without losing focus', () => {
    renderList([real('ci-photos:community', 'Photo Time Machine', 1), real('ci-memory:ci-marketplace', 'Companion Memory', 2)]);
    const search = screen.getByRole('searchbox', { name: 'Search apps' });
    expect(screen.getByRole('button', { name: 'Grid view', pressed: true })).toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent('2 of 2 running');
    expect(screen.getByRole('link', { name: /Photo Time Machine Running/ })).toHaveAttribute('href', '/apps/community/ci-photos');
    fireEvent.change(search, { target: { value: '  time Machine  ' } });
    expect(screen.getByRole('status')).toHaveTextContent('1 of 2 apps');
    expect(screen.getAllByRole('link')).toHaveLength(1);
    fireEvent.click(screen.getByRole('button', { name: 'List view' }));
    expect(screen.getByRole('button', { name: 'List view', pressed: true })).toBeInTheDocument();
    expect(screen.getByText('ci-photos:community')).toBeVisible();
    expect(screen.queryByText('Companion Memory')).not.toBeInTheDocument();
    fireEvent.change(search, { target: { value: 'CI-MEM' } });
    expect(screen.getByRole('link', { name: /Companion Memory/ })).toHaveTextContent('ci-memory:ci-marketplace');
    fireEvent.click(screen.getByRole('button', { name: 'Clear search' }));
    expect(search).toHaveFocus();
    expect(screen.getAllByRole('link')).toHaveLength(2);
    fireEvent.click(screen.getByRole('button', { name: 'Grid view' }));
    expect(screen.queryByText('ci-memory:ci-marketplace')).not.toBeInTheDocument();
  });

  it('distinguishes an empty search from an empty Hub and restores apps on Escape', () => {
    renderList([real('ci-memory:ci-marketplace', 'Companion Memory', 1)]);
    const search = screen.getByRole('searchbox');
    fireEvent.change(search, { target: { value: 'not an app' } });
    expect(screen.getByText('No app found')).toBeVisible();
    expect(screen.queryByRole('link')).not.toBeInTheDocument();
    fireEvent.keyDown(search, { key: 'Escape' });
    expect(search).toHaveValue('');
    expect(screen.getByRole('link', { name: /Companion Memory/ })).toBeInTheDocument();
  });

  it('matches both public and custom domains without searching private configuration', () => {
    const app = real('ci-memory:ci-marketplace', 'Companion Memory', 1);
    app.app.publicDomain = 'memory-aa.example.org';
    app.app.customDomain = 'search.example.net';
    app.app.config = { setup: 'private-value' };
    renderList([app, real('ci-photos:community', 'Photo Time Machine', 2)]);
    const search = screen.getByRole('searchbox');
    for (const value of ['memory-aa.example.org', 'SEARCH.EXAMPLE.NET']) {
      fireEvent.change(search, { target: { value } });
      expect(screen.getByRole('link')).toHaveTextContent('Companion Memory');
    }
    fireEvent.change(search, { target: { value: 'private-value' } });
    expect(screen.queryByRole('link')).not.toBeInTheDocument();
  });

  it('keeps install progress, failures, restarts and stopped apps distinct with a separate retry in both views', () => {
    const stopped = real('stopped:community', 'Photos', 1);
    const failed = real('failed:community', 'Scan', 2);
    const restart = real('restart:community', 'Memory', 3);
    stopped.app.status = 'stopped';
    stopped.app.pendingRestart = true;
    failed.app.status = 'install_failed';
    restart.app.pendingRestart = true;
    render(
      <MemoryRouter>
        <HorizontalAppList
          apps={[stopped, failed, restart, ghost('new:community', 'Hermes', -1)]}
          customDomainsAwaitingRestart={{ 'restart:community': 'memory.example.org' }}
          actions={<button type="button">Manage</button>}
        />
      </MemoryRouter>,
    );

    for (const view of ['Grid view', 'List view']) {
      fireEvent.click(screen.getByRole('button', { name: view }));
      expect(screen.getByRole('button', { name: 'Manage' })).toBeVisible();
      expect(screen.getByRole('status')).toHaveTextContent('1 of 4 running');
      expect(screen.getByRole('link', { name: /Photos.*Stopped/ })).not.toHaveTextContent('Restart needed');
      expect(screen.getByRole('link', { name: /Memory.*Restart needed/ })).toHaveTextContent('Restart needed');
      expect(screen.getByText('Restart needed')).toHaveAttribute('title', expect.stringContaining('memory.example.org'));
      expect(screen.getByRole('link', { name: /Scan.*Install failed/ })).toHaveAttribute('href', '/apps/community/failed');
      expect(screen.getByRole('button', { name: 'Retry install Scan' }).closest('a')).toBeNull();
      expect(screen.getByRole('progressbar', { name: 'Installing' })).not.toHaveAttribute('value');
    }
  });

  it('MUST show the store call-to-action when nothing is installed', () => {
    renderList([]);

    expect(screen.queryAllByRole('link')).toHaveLength(1);
    expect(screen.getByText('Install your first app')).toBeInTheDocument();
  });

  it('MUST paint in-grid skeletons instead of blocking the dashboard while installed apps load', () => {
    render(
      <MemoryRouter>
        <HorizontalAppList apps={[]} isLoading />
      </MemoryRouter>,
    );

    expect(screen.getAllByTestId('app-tile-skeleton')).toHaveLength(16);
    expect(screen.queryByText('Install your first app')).not.toBeInTheDocument();
  });

  describe('an exposed port with no Hub sign-in in front', () => {
    const portExpose = (urn: string, name: string, id: number, exposureMode: string): Entry =>
      ({
        info: { urn, name, kind: 'port-expose' },
        app: { id, status: 'running', exposureMode, enableAuth: false, config: { kind: 'port-expose', exposureMode } },
      }) as unknown as Entry;

    it('says so on the tile of a port on Public web or the Private VPN, and on no other', () => {
      renderList([
        portExpose('dev-server:_user', 'Dev Server', 1, 'cloudflare'),
        portExpose('team-notes:_user', 'Team Notes', 2, 'tailscale'),
        portExpose('print-queue:_user', 'Print Queue', 3, 'local'),
      ]);

      const lines = screen.getAllByTestId('app-open-without-sign-in');
      expect(lines).toHaveLength(2);
      expect(screen.getByRole('link', { name: /Dev Server/ })).toContainElement(lines[0] as HTMLElement);
      expect(lines[0]).toHaveTextContent('Open to anyone, no Hub sign-in');
      expect(screen.getByRole('link', { name: /Team Notes/ })).toContainElement(lines[1] as HTMLElement);
      expect(lines[1]).toHaveTextContent('Open to tailnet, no Hub sign-in');
    });

    it('adds nothing to a store app on Public web with the Hub sign-in on', () => {
      renderList([
        {
          info: { urn: 'actual:ci-marketplace', name: 'Actual' },
          app: { id: 4, status: 'running', exposureMode: 'cloudflare', config: { exposureMode: 'cloudflare', enableAuth: true } },
        } as unknown as Entry,
      ]);

      expect(screen.getByRole('link', { name: /Actual/ })).toBeInTheDocument();
      expect(screen.queryByTestId('app-open-without-sign-in')).not.toBeInTheDocument();
    });
  });
});
