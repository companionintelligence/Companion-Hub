import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { act, render, screen, userEvent, waitFor, within } from '@/tests/test-utils';
import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import { MemoryRouter } from 'react-router';
import { Header } from '../header';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (_key: string, fallback?: string | { version: string }) => (typeof fallback === 'object' ? `${_key} ${fallback.version}` : (fallback ?? _key)),
  }),
}));

const { waiting } = vi.hoisted(() => ({ waiting: { version: null as string | null } }));

vi.mock('@/lib/hooks/use-waiting-update', () => ({
  useWaitingUpdate: () => waiting.version,
}));

vi.mock('@/context/user-context', () => ({
  useUserContext: () => ({ isLoggedIn: true }),
}));

vi.mock('@/context/app-context', () => ({
  useAppContext: () => ({ userSettings: { ciHubDeviceSlug: 'core-2' } }),
}));

vi.mock('@/components/providers/theme/theme-provider', () => ({
  useTheme: () => ({ setTheme: vi.fn() }),
}));

vi.mock('@/components/mode-toggle', () => ({
  ModeToggle: () => <div data-testid="mode-toggle">ModeToggle</div>,
}));

const logoutState = vi.hoisted(() => ({
  mutate: vi.fn(),
  isPending: false,
}));

vi.mock('@tanstack/react-query', () => ({
  useMutation: () => logoutState,
}));

vi.mock('@/api-client/@tanstack/react-query.gen', () => ({
  logoutMutation: () => ({ mutationFn: vi.fn() }),
}));

const { isMobileClient } = vi.hoisted(() => ({
  isMobileClient: vi.fn(() => false),
}));

vi.mock('@/lib/mobile-connection', () => ({ isMobileClient }));

// Polyfill ResizeObserver for Radix UI
global.ResizeObserver = class ResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
};

function renderHeader(isLoggedIn = true, initialEntry = '/dashboard', onScrollToTop?: () => void) {
  return render(
    <MemoryRouter initialEntries={[initialEntry]}>
      <Header isLoggedIn={isLoggedIn} onScrollToTop={onScrollToTop} />
    </MemoryRouter>,
  );
}

describe('Header', () => {
  beforeEach(() => {
    logoutState.isPending = false;
    logoutState.mutate.mockClear();
  });

  it('renders Home and Store links when logged in', () => {
    renderHeader(true);

    expect(screen.getAllByRole('link', { name: /COMMON_HOME|Home/i }).length).toBeGreaterThanOrEqual(1);
    expect(screen.getAllByRole('link', { name: /COMMON_APP_STORE|App Store|Store/i }).length).toBeGreaterThanOrEqual(1);
  });

  it('does not render My Apps link', () => {
    renderHeader(true);

    expect(screen.queryByRole('link', { name: /My Apps/i })).not.toBeInTheDocument();
  });

  it('does not render navigation links when logged out', () => {
    renderHeader(false);

    expect(screen.queryByRole('link', { name: /COMMON_APP_STORE|App Store|Store/i })).not.toBeInTheDocument();
  });

  it('labels Login from the shared catalog', () => {
    renderHeader(false);

    expect(screen.getByRole('button', { name: 'COMMON_LOGIN' })).toBeInTheDocument();
  });

  it('offsets the bar with the iOS safe-area token so it clears the notch', () => {
    renderHeader(true);
    const header = screen.getByTestId('app-header');
    expect(header.style.paddingTop).toBe('var(--safe-area-top, 0px)');
    expect(header.style.height).toBe('var(--header-offset)');
  });

  it('sits below the desktop title bar and does not count the bar again in its height', () => {
    renderHeader(true);
    expect(screen.getByTestId('app-header').style.top).toBe('var(--titlebar-height, 0px)');
    // With the bar in --header-offset as well, the header was 40px taller in the desktop app than in a browser,
    // and the page and the screenshot viewer, which start at its bottom edge, moved down with it.
    const globalsCss = readFileSync(resolve(__dirname, '../../../styles/globals.css'), 'utf8');
    expect(/--header-offset:\s*([^;]+);/.exec(globalsCss)?.[1]).toBe('calc(3.5rem + var(--safe-area-top, 0px))');
  });

  it('opens the phone menu without a Radix portal', async () => {
    renderHeader(true);
    expect(screen.queryByTestId('mobile-app-menu')).not.toBeInTheDocument();
    await userEvent.click(screen.getByTestId('mobile-app-menu-btn'));
    const menu = screen.getByTestId('mobile-app-menu');
    expect(menu).toBeInTheDocument();
    expect(menu).toHaveClass(
      'animate-in',
      'fade-in-0',
      'zoom-in-95',
      'slide-in-from-top-2',
      'overflow-y-auto',
      'max-h-[calc(100dvh-var(--titlebar-height,0px)-var(--header-offset)-1rem)]',
    );
    const scrim = screen.getByTestId('mobile-app-menu-scrim');
    expect(scrim.style.top).toBe('calc(var(--titlebar-height, 0px) + var(--header-offset))');
    expect(scrim.className).not.toContain('inset-0');
    expect(screen.getByRole('menuitem', { name: /COMMON_SETTINGS|Settings/i })).toBeInTheDocument();
  });

  it('gives each theme in the phone menu an icon', async () => {
    renderHeader(true);

    await userEvent.click(screen.getByRole('button', { name: 'HEADER_OPEN_MENU' }));

    for (const name of ['THEME_LIGHT', 'THEME_DARK', 'COMMON_SYSTEM']) {
      expect(screen.getByRole('menuitem', { name }).querySelector('svg')).not.toBeNull();
    }
  });

  it('dims the page from document.body and closes the phone menu when the page is clicked', async () => {
    renderHeader(true);

    await userEvent.click(screen.getByTestId('mobile-app-menu-btn'));
    const scrim = screen.getByTestId('mobile-app-menu-scrim');
    // The header's backdrop blur makes it the containing block of a fixed child. Inside it the
    // scrim was sized to the bar and came out 0px tall, so a click outside the menu hit the page.
    expect(screen.getByTestId('app-header')).not.toContainElement(scrim);
    expect(scrim.parentElement).toBe(document.body);
    expect(scrim).toHaveClass('bg-black/25');
    // Outside the menu's `lg:hidden` wrapper now, so it has to hide itself on a wide window.
    expect(scrim).toHaveClass('lg:hidden');

    await userEvent.click(scrim);
    expect(screen.queryByTestId('mobile-app-menu')).not.toBeInTheDocument();
    expect(screen.queryByTestId('mobile-app-menu-scrim')).not.toBeInTheDocument();
  });

  it('puts focus back on the menu button when the page behind the menu is clicked, as Escape does', async () => {
    renderHeader(true);

    await userEvent.click(screen.getByTestId('mobile-app-menu-btn'));
    await userEvent.click(screen.getByTestId('mobile-app-menu-scrim'));

    expect(screen.queryByTestId('mobile-app-menu')).not.toBeInTheDocument();
    // The scrim had focus and is gone, so without this focus falls to <body> and the next Tab starts at the top.
    expect(screen.getByTestId('mobile-app-menu-btn')).toHaveFocus();
  });

  it('closes the phone menu when the route changes under it', async () => {
    renderHeader(true);

    await userEvent.click(screen.getByTestId('mobile-app-menu-btn'));
    const logoLink = screen.getByRole('link', { name: 'core 2' });
    await userEvent.click(logoLink);

    expect(screen.queryByTestId('mobile-app-menu')).not.toBeInTheDocument();
    expect(screen.queryByTestId('mobile-app-menu-scrim')).not.toBeInTheDocument();
  });

  it('closes the phone menu when the window widens to the full header, so it does not come back on narrowing', async () => {
    const listeners = new Set<(event: { matches: boolean }) => void>();
    const fullHeader = {
      matches: false,
      addEventListener: (_type: string, listener: (event: { matches: boolean }) => void) => listeners.add(listener),
      removeEventListener: (_type: string, listener: (event: { matches: boolean }) => void) => listeners.delete(listener),
    };
    const matchMedia = vi.fn((_query: string) => fullHeader);
    vi.stubGlobal('matchMedia', matchMedia);
    try {
      renderHeader(true);
      await userEvent.click(screen.getByTestId('mobile-app-menu-btn'));
      // Tailwind's `lg`, where the menu's wrapper and the scrim are `lg:hidden`.
      expect(matchMedia).toHaveBeenCalledWith('(min-width: 64rem)');

      act(() => {
        for (const listener of [...listeners]) listener({ matches: true });
      });

      expect(screen.queryByTestId('mobile-app-menu')).not.toBeInTheDocument();
      expect(screen.queryByTestId('mobile-app-menu-scrim')).not.toBeInTheDocument();
      expect(listeners.size).toBe(0);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('moves focus into the phone menu, closes it on Escape, and keeps the scrim out of the tab order', async () => {
    renderHeader(true);

    await userEvent.click(screen.getByTestId('mobile-app-menu-btn'));
    const menu = screen.getByTestId('mobile-app-menu');
    const scrim = screen.getByTestId('mobile-app-menu-scrim');
    expect(scrim).toHaveAttribute('tabindex', '-1');

    await waitFor(() => {
      expect(menu.querySelector('[role="menuitem"]')).toHaveFocus();
    });

    await userEvent.keyboard('{Escape}');
    expect(screen.queryByTestId('mobile-app-menu')).not.toBeInTheDocument();
    expect(screen.getByTestId('mobile-app-menu-btn')).toHaveFocus();
  });

  it('closes the phone menu when logging out and keeps the control pending until that finishes', async () => {
    renderHeader(true);

    await userEvent.click(screen.getByTestId('mobile-app-menu-btn'));
    await userEvent.click(screen.getByRole('menuitem', { name: /HEADER_LOGOUT|Logout/ }));
    expect(logoutState.mutate).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('mobile-app-menu')).not.toBeInTheDocument();

    logoutState.isPending = true;
    renderHeader(true);
    expect(screen.getAllByRole('button', { name: 'HEADER_LOGGING_OUT' }).length).toBeGreaterThan(0);
    expect(screen.getAllByRole('button', { name: 'HEADER_LOGGING_OUT' })[0]).toHaveAttribute('aria-busy', 'true');
  });

  it('uses the stronger active styling for the selected settings button', () => {
    renderHeader(true, '/settings');

    const selected = screen.getByRole('link', { name: /COMMON_SETTINGS|Settings/i });
    expect(selected).toHaveAttribute('aria-current', 'page');
    expect(selected).toHaveClass('bg-primary/10', 'text-primary', 'btn-active');
  });

  it('marks the same current destination in the phone menu', async () => {
    renderHeader(true, '/settings?tab=security');
    await userEvent.click(screen.getByTestId('mobile-app-menu-btn'));
    expect(screen.getByRole('menuitem', { name: /COMMON_SETTINGS|Settings/i })).toHaveAttribute('aria-current', 'page');
    expect(screen.getByRole('menuitem', { name: 'COMMON_HOME' })).not.toHaveAttribute('aria-current');
  });

  // Guests see this header too, on the guest dashboard, before they sign in.
  describe.each([
    ['someone signed in', true],
    ['a guest', false],
  ])('Help for %s', (_who, isLoggedIn) => {
    const HELP_PAGE = 'https://docs.ci.computer/docs/troubleshooting/getting-help';

    it('links to the help page from the wide header', () => {
      renderHeader(isLoggedIn);

      const help = screen.getByRole('link', { name: 'HEADER_HELP' });
      expect(help).toHaveAttribute('href', HELP_PAGE);
      expect(help).toHaveAttribute('target', '_blank');
      expect(help).toHaveAttribute('rel', 'noopener noreferrer');
      // The icon says nothing by itself: the name shows on hover, as on the other icons.
      expect(help).toHaveAttribute('title', 'HEADER_HELP');
    });

    it('links to it from the phone menu, which closes and leaves the focus on its button', async () => {
      renderHeader(isLoggedIn);
      await userEvent.click(screen.getByTestId('mobile-app-menu-btn'));

      const help = screen.getByRole('menuitem', { name: 'HEADER_HELP' });
      expect(help).toHaveAttribute('href', HELP_PAGE);
      expect(help).toHaveAttribute('target', '_blank');
      expect(help).toHaveAttribute('rel', 'noopener noreferrer');

      await userEvent.click(help);
      expect(screen.queryByTestId('mobile-app-menu')).not.toBeInTheDocument();
      expect(screen.queryByTestId('mobile-app-menu-scrim')).not.toBeInTheDocument();
      // The help page opens beside this one, so whoever comes back is still here.
      expect(screen.getByTestId('mobile-app-menu-btn')).toHaveFocus();
    });
  });
});

describe('Header while an update waits', () => {
  beforeEach(() => {
    logoutState.isPending = false;
    waiting.version = '0.3.27';
  });

  afterEach(() => {
    waiting.version = null;
  });

  it('puts a dot on the settings button that says which version waits and leads to the tab that installs it', () => {
    renderHeader(true);

    const settings = screen.getByRole('link', { name: /^Settings\s*SETTINGS_ACTIONS_UPDATE_AVAILABLE 0\.3\.27$/ });
    expect(within(settings).getByTestId('update-dot')).toBeInTheDocument();
    expect(settings).toHaveAttribute('href', '/settings?tab=system');
    expect(settings).toHaveAttribute('title', 'SETTINGS_ACTIONS_UPDATE_AVAILABLE 0.3.27');
  });

  it('puts it on the phone menu button and on Settings inside the menu', async () => {
    renderHeader(true);

    const menuButton = screen.getByRole('button', { name: /^HEADER_OPEN_MENU\s*SETTINGS_ACTIONS_UPDATE_AVAILABLE 0\.3\.27$/ });
    expect(within(menuButton).getByTestId('update-dot')).toBeInTheDocument();

    await userEvent.click(menuButton);

    const settings = screen.getByRole('menuitem', { name: /^Settings\s*SETTINGS_ACTIONS_UPDATE_AVAILABLE 0\.3\.27$/ });
    expect(within(settings).getByTestId('update-dot')).toBeInTheDocument();
    expect(settings).toHaveAttribute('href', '/settings?tab=system');
  });

  it('shows no dot and opens Settings as usual once nothing waits', () => {
    waiting.version = null;
    renderHeader(true);

    expect(screen.queryByTestId('update-dot')).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Settings' })).toHaveAttribute('href', '/settings');
  });

  it('shows none to a signed-out visitor, who has no Settings', () => {
    renderHeader(false);

    expect(screen.queryByTestId('update-dot')).not.toBeInTheDocument();
  });
});

describe('Header tap to top', () => {
  beforeEach(() => {
    logoutState.isPending = false;
    isMobileClient.mockReturnValue(true);
  });

  // The iOS status-bar tap only scrolls the web view, and the store scrolls an inner pane, so on
  // the mobile app the header band under the status bar does it instead (#1879).
  it('scrolls the page to the top when the empty header band is tapped on the mobile app', async () => {
    const onScrollToTop = vi.fn();
    renderHeader(true, '/store', onScrollToTop);

    await userEvent.click(screen.getByTestId('app-header'));

    expect(onScrollToTop).toHaveBeenCalledTimes(1);
  });

  it('leaves the scroll alone when the tap lands on a link, a button or the open menu', async () => {
    const onScrollToTop = vi.fn();
    renderHeader(true, '/store', onScrollToTop);

    await userEvent.click(screen.getByTestId('mobile-app-menu-btn'));
    await userEvent.click(screen.getByRole('menuitem', { name: 'THEME_DARK' }));
    // The theme heading is part of the menu, not an item, and the menu stays open after a theme pick.
    await userEvent.click(screen.getByText('HEADER_THEME'));
    await userEvent.click(screen.getByTestId('mobile-app-menu-scrim'));
    await userEvent.click(screen.getByRole('link', { name: 'core 2' }));

    expect(onScrollToTop).not.toHaveBeenCalled();
  });

  it('does nothing on the desktop app or in a browser, where the window edge scrollbar is the control', async () => {
    isMobileClient.mockReturnValue(false);
    const onScrollToTop = vi.fn();
    renderHeader(true, '/store', onScrollToTop);

    await userEvent.click(screen.getByTestId('app-header'));

    expect(onScrollToTop).not.toHaveBeenCalled();
  });
});
