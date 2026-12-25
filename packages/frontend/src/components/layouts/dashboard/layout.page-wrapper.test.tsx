import { act, render, screen } from '@/tests/test-utils';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { MemoryRouter, Route, Routes } from 'react-router';
import { DashboardLayout } from '@/components/layouts/dashboard/layout';
import type { UpdateInfo } from '@/lib/update-service';
import { useDesktopUpdateStore } from '@/stores/desktop-update-store';

const { appContext, registration } = vi.hoisted(() => ({
  appContext: {
    user: { hasCompletedOnboarding: true },
    userSettings: { ciHubDeviceSlug: 'hub-device' },
    isLoading: false,
    loadFailed: false,
  },
  registration: { data: null as unknown, refetch: vi.fn() },
}));
const { handleSessionExpired } = vi.hoisted(() => ({ handleSessionExpired: vi.fn() }));
vi.mock('@/lib/session-expired', () => ({ handleSessionExpired }));

vi.mock('@/lib/mobile-connection', () => ({
  isMobileClient: () => false,
  isTauriMobileSync: () => false,
  getHubBaseUrlSync: () => null,
  needsRemoteHubConnect: () => false,
  clearHubConnection: vi.fn(),
}));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string, fallback?: unknown) => (typeof fallback === 'string' ? fallback : key) }),
}));
vi.mock('@/context/user-context', () => ({ useUserContext: () => ({ isLoggedIn: true }) }));
vi.mock('@/context/app-context', () => ({ useAppContext: () => appContext }));
vi.mock('@/lib/hooks/use-registration-status', () => ({ useRegistrationStatus: () => registration }));
vi.mock('@/lib/hooks/use-waiting-update', () => ({ useWaitingUpdate: () => null }));
vi.mock('@/api-client/@tanstack/react-query.gen', () => ({
  logoutMutation: () => ({ mutationFn: vi.fn() }),
  systemLoadOptions: () => ({ queryKey: ['system-load'], queryFn: async () => null }),
}));
vi.mock('@tanstack/react-query', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@tanstack/react-query')>()),
  useMutation: () => ({ mutate: vi.fn() }),
  useQuery: () => ({ data: undefined }),
  useQueryClient: () => ({ invalidateQueries: vi.fn() }),
}));
vi.mock('@/components/mode-toggle', () => ({ ModeToggle: () => null }));

global.ResizeObserver = class ResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
};

function renderAt(path: string) {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route
          path="*"
          element={
            <DashboardLayout>
              <h1>Page</h1>
            </DashboardLayout>
          }
        />
      </Routes>
    </MemoryRouter>,
  );
}

describe('DashboardLayout page wrapper', () => {
  beforeEach(() => {
    registration.data = null;
    handleSessionExpired.mockClear();
  });

  // The device deleted in the Portal, a reset from another tab: Home and Settings stayed up (#2556).
  it('sends an open page on when the Hub stops being paired', async () => {
    vi.useFakeTimers();
    try {
      const unpaired = { phase: 'unregistered', registered: false, degradedReasons: [] };
      registration.data = unpaired;
      registration.refetch.mockResolvedValue({ data: unpaired });

      renderAt('/home');
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3_000);
      });

      expect(handleSessionExpired).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('shows the Portal notice on the page when check-ins keep failing', () => {
    registration.data = { phase: 'degraded', registered: true, degradedReasons: ['cloud_validation_failed'] };

    renderAt('/home');

    expect(screen.getByTestId('portal-connection-banner')).toBeInTheDocument();
  });

  it('shows the desktop app its waiting update on Windows', () => {
    useDesktopUpdateStore.setState({ update: { latestVersion: '0.3.27', platform: 'windows', updateAvailable: true } as UpdateInfo });
    try {
      renderAt('/home');

      expect(screen.getByTestId('desktop-update-banner')).toBeInTheDocument();
    } finally {
      useDesktopUpdateStore.setState({ update: null });
    }
  });

  it('fits the page to the height of <main> so pages scroll in their own panes', () => {
    renderAt('/settings');

    // With `flex-1` alone the wrapper grows to fit the page: the store pane and
    // the Settings pane stop scrolling, and <main> scrolls the whole page,
    // store sidebar included. `min-w-0` is the width twin: a wide child
    // (the settings tab strip) otherwise becomes the page width.
    expect(screen.getByRole('heading', { name: 'Page' }).parentElement).toHaveClass('flex-1', 'min-h-0', 'min-w-0');
  });

  it('keys the wrapper by page, sharing one key across the store routes', () => {
    renderAt('/store/ci-marketplace/immich');

    expect(screen.getByRole('heading', { name: 'Page' }).parentElement).toHaveAttribute('data-page-key', '/store');
  });
});

describe('DashboardLayout <main>', () => {
  it('shows its scrollbar and starts below the fixed header, so nothing covers the scrollbar', () => {
    renderAt('/apps/ci-marketplace/immich');

    // Pages without their own pane (app details under /apps, Resource Monitor)
    // scroll <main>. With the header offset as padding, the header sat over the
    // top of the scrollbar and hid the thumb at the top of the page.
    const main = screen.getByRole('main');
    expect(main).not.toHaveClass('no-scrollbar');
    // Read the declared value. jsdom 31 resolves var() in computed styles, and this test never defines
    // --header-offset, so the computed margin is 0px. The component sets this exact inline value.
    expect(main.style.marginTop).toBe('var(--header-offset)');
  });

  it('spans the window and pads its content into the page column, so scrollbars sit at the window edge', () => {
    renderAt('/apps/ci-marketplace/immich');

    // As a centred `container`, <main> was only as wide as the content column,
    // so its scrollbar (and every pane's inside it) sat short of the window edge.
    const main = screen.getByRole('main');
    expect(main).toHaveClass('dashboard-column');
    expect(main).not.toHaveClass('container');
    expect(main).not.toHaveClass('mx-auto');
  });
});
