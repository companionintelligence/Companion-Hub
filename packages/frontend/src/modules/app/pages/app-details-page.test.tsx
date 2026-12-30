import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { useQuery, useIsMutating, getMarketplaceAppImageUrl, searchParams, setSearchParams, toastError, routeParams } = vi.hoisted(() => ({
  useQuery: vi.fn(),
  useIsMutating: vi.fn(() => 0),
  getMarketplaceAppImageUrl: vi.fn(),
  searchParams: { current: new URLSearchParams() },
  setSearchParams: vi.fn(),
  toastError: vi.fn(),
  routeParams: { current: { appId: 'test-app', storeId: 'community' } },
}));

vi.mock('sonner', () => ({ toast: { error: toastError } }));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => key,
  }),
}));

vi.mock('react-router', async () => {
  const actual = await vi.importActual<typeof import('react-router')>('react-router');
  return {
    ...actual,
    useParams: () => routeParams.current,
    useSearchParams: () => [searchParams.current, setSearchParams],
    redirect: vi.fn(),
  };
});

vi.mock('@tanstack/react-query', () => ({
  useQuery,
  // Whether an install request for the app is still out (`useInstallRequestPending`).
  useIsMutating,
  // The page now renders CustomDomainRestartBanner, which reaches for a client to
  // invalidate after a restart. This page test never restarts anything, so the
  // narrow mock only has to satisfy the hook call.
  useQueryClient: () => ({ invalidateQueries: vi.fn() }),
}));

// MemoryStatusBadge is a self-contained child with its own data dependencies
// (useMemoryConnection → useQuery/useMutation/useQueryClient); this page test
// focuses on page layout, so stub it out rather than widening the narrow
// react-query mock above.
vi.mock('../hooks/use-app-media', () => ({
  useAppMedia: () => ({
    data: { screenshots: [], demoVideoUrl: null },
    isLoading: false,
  }),
}));

vi.mock('../components/app-media-gallery/app-media-gallery', () => ({
  AppMediaGallery: () => <div data-testid="app-media-gallery" />,
}));

// The card has its own tests (queries, mutations, dialogs); this page test is about the page around it.
vi.mock('../components/app-backups-card/app-backups-card', () => ({
  AppBackupsCard: ({ appUrn, status }: { appUrn: string; status: string }) => <div data-testid="app-backups-card">{`${appUrn}:${status}`}</div>,
}));

vi.mock('../components/app-data-two-places-notice/app-data-two-places-notice', () => ({
  AppDataTwoPlacesNotice: ({ dataInTwoPlaces, maySwitch }: { dataInTwoPlaces?: { otherPath: string }; maySwitch: boolean }) =>
    dataInTwoPlaces ? <div data-testid="app-data-two-places-notice">{`${dataInTwoPlaces.otherPath}:${maySwitch}`}</div> : null,
}));

vi.mock('../components/memory-status-badge/memory-status-badge', () => ({
  MemoryStatusBadge: () => null,
}));

vi.mock('@/api-client/@tanstack/react-query.gen', () => ({
  getAppOptions: () => ({ queryKey: ['app'] }),
  getServeStatusOptions: () => ({ queryKey: ['serve-status'], queryFn: vi.fn() }),
  // The access card reads whether tailscaled refuses the Hub's Serve changes from the Tailscale status.
  getStatus3Options: () => ({ queryKey: ['tailscale-status'], queryFn: vi.fn() }),
}));

vi.mock('@/api-client/client.gen', () => ({
  client: {
    get: vi.fn(async () => ({ data: { totalBytes: 1234, formatted: '1.2 KB' } })),
  },
}));

vi.mock('@/context/app-context', () => ({
  useAppContext: () => ({
    userSettings: {
      localDomain: 'local.test',
      sslPort: 443,
      internalIp: '0.0.0.0',
      domain: 'companionintelligence.com',
      ciHubOrganizationSlug: 'companion',
      ciHubDeviceSlug: 'studio',
    },
    cloudflareAvailable: true,
    tailscaleAvailable: true,
  }),
}));

vi.mock('../components/app-status/app-status', () => ({
  AppStatus: () => <div data-testid="app-status" />,
}));

// The availability probe is a self-contained hook (useQuery + useMutation +
// useQueryClient); this page test only cares about layout, so stub it rather
// than widen the narrow react-query mock above.
vi.mock('../helpers/use-app-url-availability', () => ({
  useAppUrlAvailability: () => ({ state: 'idle', statusMessage: null }),
}));

vi.mock('../containers/app-actions/app-actions', () => ({
  AppActions: ({
    app,
    allowedActions,
    accessRole,
  }: {
    app?: { status?: string } | null;
    allowedActions?: readonly string[];
    accessRole?: string | null;
  }) => (
    <div
      data-testid="app-actions"
      data-status={app?.status ?? 'none'}
      data-allowed={allowedActions === undefined ? 'unset' : allowedActions.join(',')}
      data-role={accessRole ?? 'none'}
    />
  ),
}));

vi.mock('../containers/app-details-tabs/app-details-tabs', () => ({
  AppDetailsTabs: () => <div data-testid="app-details-tabs" />,
}));

vi.mock('../components/app-access-points/app-access-points', () => ({
  AppAccessPoints: () => <div data-testid="app-access-points" />,
}));

vi.mock('@/lib/marketplace-image-url', () => ({
  getMarketplaceAppImageUrl,
}));

import AppDetailsPage from './app-details-page';

describe('AppDetailsPage', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    searchParams.current = new URLSearchParams();
    routeParams.current = { appId: 'test-app', storeId: 'community' };
    useIsMutating.mockReturnValue(0);
    getMarketplaceAppImageUrl.mockReturnValue('http://localhost:5002/api/marketplace/apps/test-app%3Acommunity/image');
    useQuery.mockImplementation((options: { queryKey?: readonly unknown[] }) => {
      if (options.queryKey?.[0] === 'app-image-size') {
        return { data: { totalBytes: 1234, formatted: '1.2 KB' }, isLoading: false };
      }

      if (options.queryKey?.[0] === 'custom-app-access') {
        return { data: { actions: ['view'], role: 'member' }, isLoading: false };
      }

      return {
        data: {
          info: {
            urn: 'test-app:community',
            name: 'Test App',
            author: 'CI',
            short_desc: 'A clean desktop summary for installs.',
            categories: ['utilities'],
          },
          app: { status: 'running' },
          metadata: {},
        },
        isLoading: false,
      };
    });
  });

  // The Hub decides an added store's apps by organization role, as it does custom apps, so the page
  // shows the actions the person may not take withheld, with the reason.
  it('hands an added store’s app the actions and role the Hub says this person has', () => {
    render(<AppDetailsPage />);

    const actions = screen.getByTestId('app-actions');
    expect(actions).toHaveAttribute('data-allowed', 'view');
    expect(actions).toHaveAttribute('data-role', 'member');
  });

  // The official store's apps are decided by the Portal, whose answer comes with the app's record.
  it.each([
    ['a member', { actions: ['view', 'start', 'stop', 'restart'], role: 'member' }, 'view,start,stop,restart', false],
    ['an admin', { actions: ['view', 'start', 'backup', 'configure'], role: 'admin' }, 'view,start,backup,configure', true],
    ['an unknown role', undefined, 'unset', true],
  ])('shows %s the actions and backups of an official app that they may use', (_who, access, allowed, seesBackups) => {
    routeParams.current = { appId: 'test-app', storeId: 'ci-marketplace' };
    const answer = useQuery.getMockImplementation() as (options: { queryKey?: readonly unknown[] }) => { data: object };
    useQuery.mockImplementation((options: { queryKey?: readonly unknown[] }) => {
      const { data, ...rest } = answer(options);
      return { ...rest, data: { ...data, access } };
    });

    render(<AppDetailsPage />);

    expect(screen.getByTestId('app-actions')).toHaveAttribute('data-allowed', allowed);
    expect(screen.queryAllByTestId('app-backups-card')).toHaveLength(seesBackups ? 1 : 0);
  });

  it('says when the app’s data was found in two places, with the button for whom the Hub lets restore', () => {
    const answer = useQuery.getMockImplementation() as (options: { queryKey?: readonly unknown[] }) => { data: object };
    useQuery.mockImplementation((options: { queryKey?: readonly unknown[] }) => {
      const { data, ...rest } = answer(options);
      return { ...rest, data: { ...data, dataInTwoPlaces: { otherPath: 'older-data-2026-12-24' } } };
    });
    const { unmount } = render(<AppDetailsPage />);
    expect(screen.getByTestId('app-data-two-places-notice')).toHaveTextContent('older-data-2026-12-24:false');
    unmount();

    // An official app whose record does not say what this person may do: the Hub decides when it is pressed.
    routeParams.current = { appId: 'test-app', storeId: 'ci-marketplace' };
    render(<AppDetailsPage />);
    expect(screen.getByTestId('app-data-two-places-notice')).toHaveTextContent('older-data-2026-12-24:true');
  });

  it('says before an install that nobody at Companion Intelligence signed the app, and only then', () => {
    const answer = useQuery.getMockImplementation() as (options: { queryKey?: readonly unknown[] }) => { data: object };
    const renderSigned = (signedByCompanion: boolean | null) => {
      useQuery.mockImplementation((options: { queryKey?: readonly unknown[] }) => {
        const { data, ...rest } = answer(options);
        return { ...rest, data: { ...data, app: null, signedByCompanion } };
      });
      return render(<AppDetailsPage />);
    };

    const { unmount } = renderSigned(false);
    expect(screen.getByTestId('app-not-signed-notice')).toBeInTheDocument();
    unmount();

    for (const signed of [true, null]) {
      const { unmount: unmountSigned } = renderSigned(signed);
      expect(screen.queryByTestId('app-not-signed-notice')).not.toBeInTheDocument();
      unmountSigned();
    }
  });

  it('leaves the official store’s app to the Hub to decide per action, asking nothing up front', () => {
    routeParams.current = { appId: 'test-app', storeId: 'ci-marketplace' };

    render(<AppDetailsPage />);

    expect(screen.getByTestId('app-actions')).toHaveAttribute('data-allowed', 'unset');
    const accessQuery = useQuery.mock.calls.find(([options]) => (options as { queryKey?: unknown[] }).queryKey?.[0] === 'custom-app-access');
    expect((accessQuery?.[0] as { enabled?: boolean } | undefined)?.enabled).toBe(false);
  });

  it('shows a skeleton of the page, not a spinner, while the app loads', () => {
    useQuery.mockImplementation((options: { queryKey?: readonly unknown[] }) =>
      options.queryKey?.[0] === 'app-image-size' ? { data: undefined, isLoading: true } : { data: undefined, isLoading: true, isError: false },
    );

    render(<AppDetailsPage />);

    expect(screen.getByRole('status', { name: 'COMMON_LOADING' })).toBeInTheDocument();
    expect(screen.queryByRole('heading')).not.toBeInTheDocument();
    expect(screen.queryByTestId('app-actions')).not.toBeInTheDocument();
  });

  it('uses the shared marketplace image URL for the details logo', () => {
    render(<AppDetailsPage />);

    const image = screen.getByRole('img', { name: 'Test App' });
    expect(getMarketplaceAppImageUrl).toHaveBeenCalledWith('test-app:community');
    expect(image).toHaveAttribute('src', 'http://localhost:5002/api/marketplace/apps/test-app%3Acommunity/image');
  });

  it('prefers the portal icon URL from metadata when available', () => {
    useQuery.mockImplementation((options: { queryKey?: readonly unknown[] }) => {
      if (options.queryKey?.[0] === 'app-image-size') {
        return { data: { totalBytes: 1234, formatted: '1.2 KB' }, isLoading: false };
      }

      return {
        data: {
          info: {
            urn: 'test-app:community',
            name: 'Test App',
            author: 'CI',
            short_desc: 'A clean desktop summary for installs.',
            categories: ['utilities'],
          },
          app: { status: 'running' },
          metadata: { iconUrl: 'https://cdn.example.com/test-app.png' },
        },
        isLoading: false,
      };
    });

    render(<AppDetailsPage />);

    const image = screen.getByRole('img', { name: 'Test App' });
    expect(getMarketplaceAppImageUrl).not.toHaveBeenCalled();
    expect(image).toHaveAttribute('src', 'https://cdn.example.com/test-app.png');
  });

  it('says a Connect Memory failed when the Hub lands here after one, then drops the marker (#2544)', () => {
    searchParams.current = new URLSearchParams('memoryConnect=error&tab=memory');

    render(<AppDetailsPage />);

    expect(toastError).toHaveBeenCalledTimes(1);
    expect(toastError).toHaveBeenCalledWith('MEMORY_CONNECT_ERROR_TOAST', { id: 'memory-connect-result' });
    const [kept, options] = setSearchParams.mock.calls[0] ?? [];
    expect(String(kept)).toBe('tab=memory');
    expect(options).toEqual({ replace: true });
  });

  it('says nothing on an ordinary visit', () => {
    render(<AppDetailsPage />);

    expect(toastError).not.toHaveBeenCalled();
    expect(setSearchParams).not.toHaveBeenCalled();
  });

  it('falls back to the placeholder image when the details logo fails to load', () => {
    render(<AppDetailsPage />);

    const image = screen.getByRole('img', { name: 'Test App' });
    fireEvent.error(image);

    expect(screen.getByRole('img', { name: 'Test App' })).toHaveAttribute('src', '/app-not-found.jpg');
  });

  describe('before the Hub has said whether the app is installed', () => {
    const LISTING = { urn: 'test-app:community', name: 'Test App', categories: ['utilities'], version: '2026.11.2' };

    const withRecord = (record: Record<string, unknown>) => {
      useQuery.mockImplementation((options: { queryKey?: readonly unknown[] }) => {
        if (options.queryKey?.[0] === 'app-listing') {
          return { data: { info: LISTING }, isLoading: false, isError: false };
        }
        if (options.queryKey?.[0] === 'app-image-size') {
          return { data: { totalBytes: 1234, formatted: '1.2 KB' }, isLoading: false };
        }
        if (options.queryKey?.[0] === 'app') {
          return record;
        }
        return { data: undefined, isLoading: false };
      });
    };

    it('holds the actions and the version instead of offering Install from the listing', () => {
      withRecord({ data: undefined, isLoading: true, isError: false });

      render(<AppDetailsPage />);

      expect(screen.getByRole('heading', { name: 'Test App' })).toBeInTheDocument();
      expect(screen.queryByTestId('app-actions')).not.toBeInTheDocument();
      expect(screen.getByTestId('app-actions-skeleton')).toBeInTheDocument();
      expect(screen.queryByTestId('app-version')).not.toBeInTheDocument();
      expect(screen.getByTestId('app-version-skeleton')).toBeInTheDocument();
    });

    it('shows the controls and the installed version once the Hub answers, not the catalog version', () => {
      withRecord({
        data: { info: { ...LISTING, version: '2026.10.28' }, app: { status: 'running' }, metadata: {} },
        isLoading: false,
        isError: false,
      });

      render(<AppDetailsPage />);

      expect(screen.getByTestId('app-actions')).toHaveAttribute('data-status', 'running');
      expect(screen.queryByTestId('app-actions-skeleton')).not.toBeInTheDocument();
      expect(screen.getByTestId('app-version')).toHaveTextContent('v2026.10.28');
    });

    it('offers Install and the catalog version once the Hub says the app is not installed', () => {
      withRecord({ data: { info: LISTING, app: null, metadata: {} }, isLoading: false, isError: false });

      render(<AppDetailsPage />);

      expect(screen.getByTestId('app-actions')).toHaveAttribute('data-status', 'none');
      expect(screen.getByTestId('app-version')).toHaveTextContent('v2026.11.2');
    });

    // A 502 from the proxy while the Hub restarts is no answer about the app (#2286).
    it('keeps the record it has when a read fails, instead of offering Install on an installed app', () => {
      withRecord({
        data: { info: LISTING, app: { status: 'installing' }, metadata: {} },
        isLoading: false,
        isError: true,
        error: { message: 'Bad Gateway' },
      });

      render(<AppDetailsPage />);

      expect(screen.getByTestId('app-actions')).toHaveAttribute('data-status', 'installing');
    });

    // The same with no record to keep, as when the page is opened during the restart (#2376).
    it('offers Retry instead of Install and the catalog version when the first read fails', () => {
      const refetch = vi.fn();
      withRecord({ data: undefined, isLoading: false, isError: true, error: { message: 'Bad Gateway' }, refetch });

      render(<AppDetailsPage />);

      expect(screen.queryByTestId('app-actions')).not.toBeInTheDocument();
      expect(screen.queryByTestId('app-version')).not.toBeInTheDocument();
      expect(screen.getByTestId('app-record-unread')).toHaveTextContent('CUSTOM_APP_LOAD_FAILED_SUBTITLE');
      fireEvent.click(screen.getByRole('button', { name: 'COMMON_RETRY' }));
      expect(refetch).toHaveBeenCalledOnce();
    });

    it.each(['APP_ERROR_APP_NOT_FOUND', 'APP_ACTION_GRANT_DENIED'])('drops the record when the Hub answers %s', (message) => {
      withRecord({ data: { info: LISTING, app: { status: 'running' }, metadata: {} }, isLoading: false, isError: true, error: { message } });

      render(<AppDetailsPage />);

      expect(screen.getByTestId('app-actions')).toHaveAttribute('data-status', 'none');
    });

    it('does not hold the page when the record is refused', () => {
      withRecord({ data: undefined, isLoading: false, isError: true, error: { message: 'APP_ACTION_GRANT_DENIED' } });

      render(<AppDetailsPage />);

      expect(screen.getByTestId('app-actions')).toBeInTheDocument();
      expect(screen.getByTestId('app-version')).toHaveTextContent('v2026.11.2');
    });

    it('shows an install this page has out while the record is still on its way', () => {
      useIsMutating.mockReturnValue(1);
      withRecord({ data: undefined, isLoading: true, isError: false });

      render(<AppDetailsPage />);

      expect(screen.getByTestId('app-actions')).toHaveAttribute('data-status', 'installing');
    });
  });

  describe('the version on the stats row', () => {
    const withVersion = (version: string | undefined) => {
      useQuery.mockImplementation((options: { queryKey?: readonly unknown[] }) =>
        options.queryKey?.[0] === 'app-image-size'
          ? { data: { totalBytes: 1234, formatted: '1.2 KB' }, isLoading: false }
          : {
              data: {
                info: { urn: 'test-app:community', name: 'Test App', categories: ['utilities'], version },
                app: { status: 'running' },
                metadata: {},
              },
              isLoading: false,
            },
      );
    };

    it('comes first on the row', () => {
      withVersion('2026.11.2');

      render(<AppDetailsPage />);

      expect(screen.getByTestId('app-header-stats').firstElementChild).toBe(screen.getByTestId('app-version'));
    });

    it.each([
      ['2026.11.2', 'v2026.11.2'],
      ['v2026.8.9', 'v2026.8.9'],
      ['latest', 'latest'],
    ])('reads %s as %s', (version, shown) => {
      withVersion(version);

      render(<AppDetailsPage />);

      expect(screen.getByTestId('app-version').textContent).toBe(shown);
    });

    it('leaves the row as it was when the app names no version', () => {
      withVersion(undefined);

      render(<AppDetailsPage />);

      expect(screen.queryByTestId('app-version')).not.toBeInTheDocument();
    });
  });

  it('keeps the summary card content and actions visible', () => {
    render(<AppDetailsPage />);

    expect(screen.getByText('A clean desktop summary for installs.')).toBeInTheDocument();
    expect(screen.getByTestId('app-actions')).toBeInTheDocument();
    expect(screen.getByTestId('app-status')).toBeInTheDocument();
    expect(screen.getByTestId('app-media-gallery')).toBeInTheDocument();
    expect(screen.getByTestId('app-details-tabs')).toBeInTheDocument();
  });

  it('shows a not-found message when the catalog has no such app', () => {
    useQuery.mockImplementation((options: { queryKey?: readonly unknown[] }) => {
      if (options.queryKey?.[0] === 'app-image-size') {
        return { data: null, isLoading: false };
      }

      if (options.queryKey?.[0] === 'app-listing') {
        return {
          data: undefined,
          isLoading: false,
          isError: true,
          error: { message: 'APP_ERROR_APP_NOT_FOUND' },
        };
      }

      return { data: undefined, isLoading: false, isError: false };
    });

    render(<AppDetailsPage />);

    expect(screen.getByText('APP_ERROR_APP_NOT_FOUND')).toBeInTheDocument();
    expect(screen.getByText('APP_DETAILS_LOAD_FAILED')).toBeInTheDocument();
    expect(screen.queryByText('APP_ACTION_GRANT_DENIED')).not.toBeInTheDocument();
  });

  it('says the app was refused when Portal denies view, and does not call it missing', () => {
    useQuery.mockImplementation((options: { queryKey?: readonly unknown[] }) => {
      if (options.queryKey?.[0] === 'app-listing') {
        return {
          data: undefined,
          isLoading: false,
          isError: true,
          error: { message: 'APP_ACTION_GRANT_DENIED', intlParams: { action: 'view', app: 'Test App' } },
        };
      }

      return { data: undefined, isLoading: false, isError: false };
    });

    render(<AppDetailsPage />);

    expect(screen.getByRole('heading', { name: 'Test App' })).toBeInTheDocument();
    expect(screen.getByText('APP_ACTION_GRANT_DENIED')).toBeInTheDocument();
    expect(screen.queryByText('APP_ERROR_APP_NOT_FOUND')).not.toBeInTheDocument();
    expect(screen.queryByText('APP_DETAILS_LOAD_FAILED')).not.toBeInTheDocument();
    expect(screen.queryByText('A clean desktop summary for installs.')).not.toBeInTheDocument();
  });

  it('keeps the listing when the private record is refused', () => {
    useQuery.mockImplementation((options: { queryKey?: readonly unknown[] }) => {
      if (options.queryKey?.[0] === 'app-listing') {
        return {
          data: {
            info: {
              urn: 'test-app:community',
              name: 'Test App',
              author: 'CI',
              short_desc: 'A clean desktop summary for installs.',
              categories: ['utilities'],
            },
          },
          isLoading: false,
          isError: false,
        };
      }

      if (options.queryKey?.[0] === 'app-image-size') {
        return { data: { totalBytes: 1234, formatted: '1.2 KB' }, isLoading: false };
      }

      if (options.queryKey?.[0] === 'app') {
        return {
          data: undefined,
          isLoading: false,
          isError: true,
          error: { message: 'APP_ACTION_GRANT_DENIED', intlParams: { action: 'view', app: 'Test App' } },
        };
      }

      return { data: undefined, isLoading: false, isError: false };
    });

    render(<AppDetailsPage />);

    expect(screen.getByText('A clean desktop summary for installs.')).toBeInTheDocument();
    expect(screen.queryByText('APP_ERROR_APP_NOT_FOUND')).not.toBeInTheDocument();
    expect(screen.queryByTestId('app-status')).not.toBeInTheDocument();
    expect(screen.queryByTestId('app-backups-card')).not.toBeInTheDocument();
    expect(screen.getByTestId('app-actions')).toBeInTheDocument();
  });

  it('keeps the status and action bar in the shared header row layout', () => {
    render(<AppDetailsPage />);

    expect(screen.getByTestId('app-header-actions-row')).toHaveClass('md:flex-row', 'md:justify-between');
  });

  it('puts the price chip on the icon row so a long name cannot drop it under the author', () => {
    render(<AppDetailsPage />);

    const chips = screen.getAllByTestId('app-price-badge');
    expect(chips).toHaveLength(2);
    const mobileChip = chips[0];
    const desktopChip = chips[1];
    if (!mobileChip || !desktopChip) {
      throw new Error('expected a mobile and a desktop price chip');
    }
    const icon = screen.getByRole('img', { name: 'Test App' });

    expect(mobileChip.parentElement).toBe(icon.parentElement);
    expect(mobileChip).toHaveClass('col-start-2', 'row-start-1', 'justify-self-end', 'sm:hidden');
    expect(icon.parentElement).toHaveClass('items-start', 'grid');
    expect(desktopChip).toHaveClass('hidden', 'sm:inline-flex');
  });

  describe('on the iOS build', () => {
    afterEach(() => {
      vi.unstubAllEnvs();
    });

    it('hides the price chips', () => {
      vi.stubEnv('VITE_HUB_HIDE_PAID_SURFACES', 'true');

      render(<AppDetailsPage />);

      expect(screen.queryAllByTestId('app-price-badge')).toHaveLength(0);
    });
  });

  // The Hub writes the row only after its checks, which took seconds on a slow link, and a read in
  // that time put the page back on a plain Install while the install went ahead.
  it('shows an app whose install request is still out as installing, with no row yet', () => {
    useIsMutating.mockReturnValue(1);
    useQuery.mockImplementation((options: { queryKey?: readonly unknown[] }) => {
      if (options.queryKey?.[0] === 'app-image-size') {
        return { data: { totalBytes: 1234, formatted: '1.2 KB' }, isLoading: false };
      }

      return {
        data: { info: { urn: 'test-app:community', name: 'Test App', categories: ['utilities'] }, app: null, metadata: {} },
        isLoading: false,
      };
    });

    render(<AppDetailsPage />);

    expect(useIsMutating).toHaveBeenCalledWith({ mutationKey: ['install-request', 'test-app:community'] });
    expect(screen.getByTestId('app-actions')).toHaveAttribute('data-status', 'installing');
    expect(screen.getByTestId('app-status')).toBeInTheDocument();
  });

  // #2101: the install another tab sent is still in the Hub's checks, so it has no row yet.
  it('shows an install the Hub says is under way as installing, though this page sent none', () => {
    useQuery.mockImplementation((options: { queryKey?: readonly unknown[] }) => {
      if (options.queryKey?.[0] === 'app-image-size') {
        return { data: { totalBytes: 1234, formatted: '1.2 KB' }, isLoading: false };
      }

      return {
        data: {
          info: { urn: 'test-app:community', name: 'Test App', categories: ['utilities'] },
          app: null,
          operation: { command: 'install' },
          metadata: {},
        },
        isLoading: false,
      };
    });

    render(<AppDetailsPage />);

    expect(screen.getByTestId('app-actions')).toHaveAttribute('data-status', 'installing');
  });

  it('shows the app as the Hub reports it once no install request is out', () => {
    useQuery.mockImplementation((options: { queryKey?: readonly unknown[] }) => {
      if (options.queryKey?.[0] === 'app-image-size') {
        return { data: { totalBytes: 1234, formatted: '1.2 KB' }, isLoading: false };
      }

      return {
        data: { info: { urn: 'test-app:community', name: 'Test App', categories: ['utilities'] }, app: null, metadata: {} },
        isLoading: false,
      };
    });

    render(<AppDetailsPage />);

    expect(screen.getByTestId('app-actions')).toHaveAttribute('data-status', 'none');
    expect(screen.queryByTestId('app-status')).not.toBeInTheDocument();
  });

  it('disables runtime-health polling while an app is uninstalling', () => {
    useQuery.mockImplementation((options: { queryKey?: readonly unknown[]; enabled?: boolean }) => {
      if (options.queryKey?.[0] === 'app-image-size') {
        return { data: { totalBytes: 1234, formatted: '1.2 KB' }, isLoading: false };
      }

      return {
        data: {
          info: {
            urn: 'test-app:community',
            name: 'Test App',
            author: 'CI',
            categories: ['utilities'],
          },
          app: { status: 'uninstalling' },
          metadata: {},
        },
        isLoading: false,
      };
    });

    render(<AppDetailsPage />);

    const runtimeCall = useQuery.mock.calls.find((call) => {
      const options = call[0] as { queryKey?: readonly unknown[] };
      return options.queryKey?.[0] === 'app-runtime-health';
    });

    expect(runtimeCall?.[0]).toEqual(
      expect.objectContaining({
        queryKey: ['app-runtime-health', 'test-app:community', 'uninstalling'],
        enabled: false,
      }),
    );
  });
});
