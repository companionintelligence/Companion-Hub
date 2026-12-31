import { fireEvent, render, screen } from '@/tests/test-utils';
import { useAppContext } from '@/context/app-context';
import { Link, MemoryRouter } from 'react-router';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import SettingsPage from './settings-page';

vi.mock('@/context/app-context', () => ({
  useAppContext: vi.fn(),
}));

const { hubAccess } = vi.hoisted(() => ({ hubAccess: { manageHub: true, isPending: false } }));

vi.mock('@/lib/hooks/use-hub-access', () => ({
  useHubAccess: () => hubAccess,
}));

const { waiting } = vi.hoisted(() => ({ waiting: { version: null as string | null } }));

vi.mock('@/lib/hooks/use-waiting-update', () => ({
  useWaitingUpdate: () => waiting.version,
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (_key: string, fallback?: string | { version: string }) => (typeof fallback === 'object' ? `${_key} ${fallback.version}` : (fallback ?? _key)),
  }),
}));

vi.mock('../containers/user-settings', () => ({
  UserSettingsContainer: ({ manageHub }: { manageHub?: boolean }) => <div>User settings{manageHub ? '' : ' (own only)'}</div>,
}));

vi.mock('../containers/security', () => ({
  SecurityContainer: ({ manageHub }: { manageHub?: boolean }) => <div>Security{manageHub ? '' : ' (own only)'}</div>,
}));

vi.mock('../containers/logs', () => ({
  LogsContainer: () => <div>Logs</div>,
}));

vi.mock('../containers/network-settings', () => ({
  NetworkSettingsContainer: ({ section }: { section?: string | null }) => <div>Network{section ? ` at ${section}` : ''}</div>,
}));

vi.mock('../containers/system-inspector', () => ({
  SystemInspectorContainer: () => <div>System inspector</div>,
}));

vi.mock('../containers/general-actions', () => ({
  GeneralActionsContainer: ({ manageHub }: { manageHub?: boolean }) => <div>General actions{manageHub ? '' : ' (this device only)'}</div>,
}));

vi.mock('../containers/app-stores-container', () => ({
  AppStoresContainer: () => <div>App stores</div>,
}));

const mockUseAppContext = vi.mocked(useAppContext);

/** Given several entries, the last is on screen as if the person reached it with Back or Forward. */
function renderSettingsPage(at: string | string[], { link }: { link?: string } = {}) {
  mockUseAppContext.mockReturnValue({
    userSettings: {},
    user: { username: 'admin@ci.computer', totpEnabled: false },
  } as ReturnType<typeof useAppContext>);

  const entries = Array.isArray(at) ? at : [at];
  return render(
    <MemoryRouter initialEntries={entries} initialIndex={entries.length - 1}>
      {link ? <Link to={link}>Follow the link</Link> : null}
      <SettingsPage />
    </MemoryRouter>,
  );
}

describe('SettingsPage', () => {
  beforeEach(() => {
    hubAccess.manageHub = true;
    hubAccess.isPending = false;
    waiting.version = null;
  });

  it('marks the System tab while an update waits there, and only then', async () => {
    waiting.version = '0.3.27';
    const view = renderSettingsPage('/settings');
    expect(await screen.findByRole('tab', { name: /^COMMON_SYSTEM\s*SETTINGS_ACTIONS_UPDATE_AVAILABLE 0\.3\.27$/ })).toBeInTheDocument();
    expect(screen.getAllByTestId('update-dot')).toHaveLength(1);
    view.unmount();

    waiting.version = null;
    renderSettingsPage('/settings');
    expect(await screen.findByRole('tab', { name: 'COMMON_SYSTEM' })).toBeInTheDocument();
    expect(screen.queryByTestId('update-dot')).not.toBeInTheDocument();
  });

  it('uses the default constrained layout for non-log settings tabs', async () => {
    renderSettingsPage('/settings');

    expect(await screen.findByText('User settings')).toBeInTheDocument();

    const tabsList = screen.getByRole('tablist');
    expect(tabsList.parentElement).toHaveClass('flex', 'justify-center', 'min-w-0');
    expect(tabsList).toHaveAccessibleName('COMMON_SETTINGS');
    expect(tabsList).toHaveClass('w-full', 'min-w-0', 'justify-center-safe', 'overflow-x-auto');
    const tabs = screen.getAllByRole('tab');
    expect(tabs).toHaveLength(8);
    for (const tab of tabs) {
      expect(tab.querySelector('svg')).toHaveAttribute('aria-hidden', 'true');
      expect(tab).toHaveAccessibleName(tab.textContent ?? '');
    }

    const scrollContainer = screen.getByTestId('settings-scroll-container');
    const innerWrapper = scrollContainer.firstElementChild as HTMLElement;

    expect(scrollContainer).toHaveClass('overflow-y-auto', 'overflow-x-hidden', 'min-w-0');
    expect(scrollContainer).not.toHaveClass('overflow-hidden');
    expect(innerWrapper).toHaveClass('max-w-5xl', 'min-w-0');
    expect(innerWrapper).not.toHaveClass('max-w-none');
    expect(innerWrapper).not.toHaveClass('h-full');
  });

  it('scrolls the active settings tab into view when the strip overflows', async () => {
    const scrollIntoView = vi.fn();
    HTMLElement.prototype.scrollIntoView = scrollIntoView;

    renderSettingsPage('/settings?tab=logs');

    expect(await screen.findByRole('tab', { name: 'COMMON_LOGS' })).toBeInTheDocument();
    expect(scrollIntoView).toHaveBeenCalledWith({ block: 'nearest', inline: 'nearest' });
  });

  it('scrolls the linked tab into view once the access answer arrives', async () => {
    const scrollIntoView = vi.fn();
    HTMLElement.prototype.scrollIntoView = scrollIntoView;
    hubAccess.isPending = true;

    const view = renderSettingsPage('/settings?tab=system');
    expect(scrollIntoView).not.toHaveBeenCalled();

    hubAccess.isPending = false;
    view.rerender(
      <MemoryRouter initialEntries={['/settings?tab=system']}>
        <SettingsPage />
      </MemoryRouter>,
    );

    expect(await screen.findByRole('tab', { name: 'COMMON_SYSTEM' })).toBeInTheDocument();
    expect(scrollIntoView).toHaveBeenCalledWith({ block: 'nearest', inline: 'nearest' });
  });

  it('hands the Network tab the card a link points at', async () => {
    renderSettingsPage('/settings?tab=network&section=pool');

    expect(await screen.findByText('Network at pool')).toBeInTheDocument();
  });

  it('hands it the card when a link to it is followed', async () => {
    renderSettingsPage('/settings', { link: '/settings?tab=network&section=pool' });
    expect(await screen.findByText('User settings')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('link', { name: 'Follow the link' }));

    expect(await screen.findByText('Network at pool')).toBeInTheDocument();
  });

  // usePageScrollRestoration puts the page back where that entry was left. Jumping to the card would undo it.
  it('hands it no card on Back or Forward', async () => {
    renderSettingsPage(['/settings', '/settings?tab=network&section=pool']);

    expect(await screen.findByText('Network')).toBeInTheDocument();
    expect(screen.queryByText('Network at pool')).toBeNull();
  });

  it('expands only the logs tab to the full available size', async () => {
    renderSettingsPage('/settings?tab=logs');

    expect(await screen.findByText('Logs')).toBeInTheDocument();

    const scrollContainer = screen.getByTestId('settings-scroll-container');
    const innerWrapper = scrollContainer.firstElementChild as HTMLElement;

    expect(scrollContainer).toHaveClass('overflow-hidden');
    expect(scrollContainer).not.toHaveClass('overflow-y-auto');
    expect(innerWrapper).toHaveClass('h-full');
    expect(innerWrapper).toHaveClass('max-w-none');
    expect(innerWrapper).not.toHaveClass('max-w-5xl');
  });

  // A member is view-only across the Hub: the tabs that change the whole Hub, and its log, are not theirs.
  describe('for a member', () => {
    beforeEach(() => {
      hubAccess.manageHub = false;
    });

    it('shows only Settings, Security and System', async () => {
      renderSettingsPage('/settings');

      expect(await screen.findByText('User settings (own only)')).toBeInTheDocument();
      expect(screen.getAllByRole('tab').map((tab) => tab.textContent)).toEqual(['COMMON_SETTINGS', 'COMMON_SECURITY', 'COMMON_SYSTEM']);
    });

    it.each(['logs', 'ai', 'network', 'appstores', 'mcp'])('opens Settings for an old link to the %s tab', async (tab) => {
      renderSettingsPage(`/settings?tab=${tab}`);

      expect(await screen.findByText('User settings (own only)')).toBeInTheDocument();
      expect(screen.queryByText('Logs')).not.toBeInTheDocument();
      expect(screen.queryByText('Network')).not.toBeInTheDocument();
    });

    it('keeps their own account on Security', async () => {
      renderSettingsPage('/settings?tab=security');
      expect(await screen.findByText('Security (own only)')).toBeInTheDocument();
    });

    it('keeps this device and the read-only inspector on System', async () => {
      renderSettingsPage('/settings?tab=system');

      expect(await screen.findByText('General actions (this device only)')).toBeInTheDocument();
      expect(screen.getByText('System inspector')).toBeInTheDocument();
    });
  });

  it('shows every tab to an owner or admin', async () => {
    renderSettingsPage('/settings');

    expect(await screen.findByText('User settings')).toBeInTheDocument();
    expect(screen.getAllByRole('tab')).toHaveLength(8);
  });

  it('shows no tab until the Hub says who may manage it', () => {
    hubAccess.isPending = true;

    renderSettingsPage('/settings?tab=logs');

    expect(screen.queryByRole('tablist')).not.toBeInTheDocument();
    expect(screen.queryByText('Logs')).not.toBeInTheDocument();
  });
});
