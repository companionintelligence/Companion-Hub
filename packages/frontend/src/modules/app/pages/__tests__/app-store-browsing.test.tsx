import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Outlet, RouterProvider, createMemoryRouter, useParams } from 'react-router';
import { GuestAppContextProvider } from '@/context/app-context';
import { useAppStoreState } from '@/stores/app-store';
import { sdkFail, sdkOk } from '@/tests/sdk-mock-helpers';
import AppStoreLayout from '../../layouts/app-store-layout';
import AppStorePage from '../app-store-page';

/*
 * Browsing the store with the real router, sidebar and page on a Hub with two app stores. Only the Hub's answers
 * are made up.
 */
const hub = vi.hoisted(() => ({ failsToList: false, secondPage: 'none' as 'none' | 'fails' | 'loads', searches: 0 }));

vi.mock('@/lib/hooks/use-infinite-scroll', () => ({ useInfiniteScroll: () => ({ lastElementRef: vi.fn() }) }));

vi.mock('@/lib/api-fetch', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api-fetch')>()),
  apiFetch: async () => new Response('{}', { status: 200 }),
}));

vi.mock('@/api-client/sdk.gen', async (importOriginal) => {
  const app = (store: string, name: string, category: string) => {
    const id = name.toLowerCase().replaceAll(' ', '-');
    return { id, urn: `${id}:${store}`, name, short_desc: '', categories: [category] };
  };
  const apps = [
    app('ci-marketplace', 'Notes', 'utilities'),
    app('ci-marketplace', 'Radio', 'media'),
    app('garden-shelf', 'Garden Notes', 'utilities'),
    app('garden-shelf', 'Garden Radio', 'media'),
  ];
  return {
    ...(await importOriginal<typeof import('@/api-client/sdk.gen')>()),
    getStatus: async () => sdkOk({ registered: true, phase: 'publicly_ready', degradedReasons: [] }),
    getEnabledAppStores: async () =>
      sdkOk({
        appStores: [
          { slug: 'ci-marketplace', name: 'CI Marketplace', enabled: true },
          { slug: 'garden-shelf', name: 'Garden Shelf', enabled: true },
        ],
      }),
    getInstalledAppUrns: async () => sdkOk({ urns: [] }),
    getStoreListings: async () => (hub.failsToList ? sdkFail(503) : sdkOk([{ id: 'handpicked', name: 'Handpicked' }])),
    getStoreAlternatives: async () =>
      hub.failsToList
        ? sdkFail(503)
        : sdkOk({ utilities: [{ proprietary: [{ name: 'Evernote' }], alternatives: [{ name: 'Notes', appSlug: 'notes' }] }] }),
    searchApps: async ({ query }: { query: { search?: string; category?: string; storeId?: string; cursor?: string } }) => {
      hub.searches += 1;
      if (hub.failsToList || (query.cursor && hub.secondPage === 'fails')) throw sdkFail(503).error;
      if (query.cursor) return sdkOk({ data: [app('ci-marketplace', 'Weather', 'utilities')], total: 3, nextCursor: null });
      const data = apps.filter(
        ({ urn, name, categories }) =>
          (!query.storeId || urn.endsWith(`:${query.storeId}`)) &&
          (!query.category || categories.includes(query.category)) &&
          name.toLowerCase().includes((query.search ?? '').toLowerCase()),
      );
      return sdkOk({ data, total: data.length, nextCursor: hub.secondPage === 'none' ? null : 'second' });
    },
  };
});

const AppPage = () => <h1>{`The page of ${useParams().appId}`}</h1>;

/** Loads an address, as a link or a reload does: nothing is remembered from before. */
function load(address: string, { loader }: { loader?: () => Promise<null> } = {}) {
  useAppStoreState.setState({ category: undefined, search: '', storeId: undefined });
  const router = createMemoryRouter(
    [
      {
        element: <Outlet />,
        children: [
          { path: '/home', element: <h1>Home page</h1> },
          {
            path: '/store',
            element: <AppStoreLayout />,
            children: [
              { index: true, element: <AppStorePage />, loader },
              { path: ':storeId', element: <AppStorePage /> },
              { path: ':storeId/:appId', element: <AppPage /> },
            ],
          },
        ],
      },
    ],
    { initialEntries: ['/home', address], initialIndex: 1 },
  );
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const { unmount } = render(
    <QueryClientProvider client={queryClient}>
      {/* The store's route sits inside an app context. This one asks the Hub for nothing. */}
      <GuestAppContextProvider>
        <RouterProvider router={router} />
      </GuestAppContextProvider>
    </QueryClientProvider>,
  );
  return {
    router,
    address: () => `${router.state.location.pathname}${router.state.location.search}`,
    /** Asks the Hub for everything on the page again, as coming back to the tab does. */
    refresh: () =>
      act(async () => {
        await queryClient.invalidateQueries();
        // The page hears of the answers one task later.
        await new Promise((resolve) => setTimeout(resolve));
      }),
    reload: () => {
      unmount();
      return load(`${router.state.location.pathname}${router.state.location.search}`);
    },
  };
}

const APP_PAGE = '/store/ci-marketplace/radio?category=featured&store=ci-marketplace';

const sidebar = () => within(screen.getByRole('complementary'));
const searchBox = () => sidebar().getByRole('searchbox');
const marked = () => sidebar().getByRole('button', { current: true }).textContent;
/** The app cards on the page, by name. The featured sections each show the one handpicked app. */
const cards = () => {
  const names = screen.queryAllByRole('link').flatMap((link) => within(link).queryAllByRole('heading'));
  return [...new Set(names.map((name) => name.textContent))];
};

const VIEWS: Array<[string, () => void]> = [
  ['All', () => expect(cards()).toEqual(['Notes', 'Radio'])],
  ['Featured', () => expect(cards()).toEqual(['Handpicked'])],
  ['Alternatives', () => expect(screen.getByText('Evernote')).toBeInTheDocument()],
  ['Utilities', () => expect(cards()).toEqual(['Notes'])],
  ['Media', () => expect(cards()).toEqual(['Radio'])],
];

describe('Browsing the App Store', () => {
  beforeEach(() => {
    hub.failsToList = false;
    hub.secondPage = 'none';
  });

  it.each(VIEWS)('opens %s from the sidebar of an app page, and Back returns to the app', async (name, showsIt) => {
    const { router } = load(APP_PAGE);

    await userEvent.click(sidebar().getByRole('button', { name }));

    await waitFor(showsIt);
    expect(marked()).toBe(name);

    await router.navigate(-1);
    expect(await screen.findByRole('heading', { name: 'The page of radio' })).toBeInTheDocument();
    await router.navigate(1);
    await waitFor(showsIt);
    expect(marked()).toBe(name);
  });

  it.each(VIEWS)('still shows %s after a reload', async (name, showsIt) => {
    const store = load('/store');
    await userEvent.click(sidebar().getByRole('button', { name }));
    await waitFor(showsIt);

    store.reload();

    await waitFor(showsIt);
    expect(marked()).toBe(name);
  });

  it.each(VIEWS)('keeps %s on the page when a refresh fails', async (name, showsIt) => {
    const { refresh } = load('/store');
    await userEvent.click(sidebar().getByRole('button', { name }));
    await waitFor(showsIt);

    hub.failsToList = true;
    await refresh();

    showsIt();
    expect(screen.queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument();
  });

  it('keeps the apps it has when the next page fails, and asks for it again only after Retry', async () => {
    hub.secondPage = 'fails';
    load('/store?category=all');
    const retry = await screen.findByRole('button', { name: 'Retry' });
    expect(retry.parentElement).toHaveTextContent("The rest of the apps didn't load.");
    expect(cards()).toEqual(['Notes', 'Radio']);
    const { searches } = hub;
    await act(() => new Promise((resolve) => setTimeout(resolve, 100)));
    expect(hub.searches).toBe(searches);

    hub.secondPage = 'loads';
    await userEvent.click(retry);

    await waitFor(() => expect(cards()).toEqual(['Notes', 'Radio', 'Weather']));
    expect(screen.queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument();
  });

  it.each([
    ['All', '/store?category=all', () => expect(cards()).toEqual(['Notes', 'Radio'])],
    ['Alternatives', '/store?category=alternatives', () => expect(screen.getByText('Evernote')).toBeInTheDocument()],
  ])('offers Retry when %s did not load at all', async (_name, link, showsIt) => {
    hub.failsToList = true;
    load(link);
    const retry = await screen.findByRole('button', { name: 'Retry' });

    hub.failsToList = false;
    await userEvent.click(retry);

    await waitFor(showsIt);
    expect(screen.queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument();
  });

  it('searches for a text pasted into the search box of an app page', async () => {
    load(APP_PAGE);

    await userEvent.click(searchBox());
    await userEvent.paste('note');

    await waitFor(() => expect(cards()).toEqual(['Notes']));
    expect(searchBox()).toHaveValue('note');
    expect(marked()).toBe('All');
  });

  it('keeps the letters typed while the search opens', async () => {
    let open = () => {};
    const loader = vi.fn(() => new Promise<null>((resolve) => (open = () => resolve(null))));
    load(APP_PAGE, { loader });

    await userEvent.type(searchBox(), 'ra');
    await waitFor(() => expect(loader).toHaveBeenCalledTimes(1));
    // The address is still on its way when the next letters come.
    await userEvent.type(searchBox(), 'dio');
    open();

    await waitFor(() => expect(loader).toHaveBeenCalledTimes(2));
    open();
    await waitFor(() => expect(cards()).toEqual(['Radio']));
    expect(searchBox()).toHaveValue('radio');
  });

  it('keeps the space before the next word', async () => {
    const { address } = load('/store');

    await userEvent.type(searchBox(), 'garden ');
    await waitFor(() => expect(address()).toContain('q=garden'));

    expect(searchBox()).toHaveValue('garden ');
  });

  it('opens a category with the text that was just typed', async () => {
    const { address } = load('/store');

    await userEvent.type(searchBox(), 'rad');
    await userEvent.click(sidebar().getByRole('button', { name: 'Media' }));

    expect(address()).toBe('/store?q=rad&category=media');
    await waitFor(() => expect(cards()).toEqual(['Radio']));
    expect(searchBox()).toHaveValue('rad');
  });

  it.each([
    ['the sidebar', () => searchBox()],
    ['a phone', () => within(screen.getByTestId('store-switcher').closest('[data-page-scroller]') as HTMLElement).getByRole('searchbox')],
  ])('leaves Featured for the full list when someone searches in the box of %s', async (_where, box) => {
    load('/store');
    await screen.findByTestId('store-switcher');

    await userEvent.type(box(), 'note');
    await waitFor(() => expect(cards()).toEqual(['Notes']));
    expect(marked()).toBe('All');

    await userEvent.clear(box());
    await waitFor(() => expect(cards()).toEqual(['Notes', 'Radio']));
    expect(marked()).toBe('All');
  });

  it('empties the search box for Featured, which runs no search', async () => {
    load('/store?q=note');

    await userEvent.click(sidebar().getByRole('button', { name: 'Featured' }));

    await waitFor(() => expect(cards()).toEqual(['Handpicked']));
    expect(searchBox()).toHaveValue('');
  });

  it('stays on an app opened right after typing', async () => {
    const { address } = load('/store?category=media');
    await waitFor(() => expect(cards()).toEqual(['Radio']));

    await userEvent.type(searchBox(), 'note');
    await userEvent.click(screen.getByRole('link', { name: /Radio/ }));
    expect(await screen.findByRole('heading', { name: 'The page of radio' })).toBeInTheDocument();
    // Longer than the pause a search waits for.
    await new Promise((resolve) => setTimeout(resolve, 400));

    expect(address()).toBe('/store/ci-marketplace/radio?category=media&store=ci-marketplace');
    expect(searchBox()).toHaveValue('');
  });

  // Both only ever hold the official store's apps.
  it.each([
    ['Featured', '/store?category=featured&store=ci-marketplace'],
    ['Alternatives', '/store?category=alternatives&store=ci-marketplace'],
  ])('shows the apps of another store that is chosen on %s', async (_view, link) => {
    const store = load(link);

    await userEvent.click(await screen.findByRole('button', { name: 'Garden Shelf' }));

    await waitFor(() => expect(cards()).toEqual(['Garden Notes', 'Garden Radio']));
    expect(marked()).toBe('All');
    store.reload();
    await waitFor(() => expect(cards()).toEqual(['Garden Notes', 'Garden Radio']));
  });

  it('stays on Featured when the official store is chosen there', async () => {
    load('/store');

    await userEvent.click(await screen.findByRole('button', { name: 'CI Marketplace' }));

    await waitFor(() => expect(cards()).toEqual(['Handpicked']));
    expect(marked()).toBe('Featured');
  });

  it('switches to the other store and back, and keeps the store after a reload', async () => {
    const store = load('/store?category=media&store=ci-marketplace');
    await waitFor(() => expect(cards()).toEqual(['Radio']));

    await userEvent.click(screen.getByRole('button', { name: 'Garden Shelf' }));
    await waitFor(() => expect(cards()).toEqual(['Garden Radio']));
    store.reload();
    await waitFor(() => expect(cards()).toEqual(['Garden Radio']));

    await userEvent.click(screen.getByRole('button', { name: 'CI Marketplace' }));
    await waitFor(() => expect(cards()).toEqual(['Radio']));
  });

  it('stays in the store of an app whose page was reloaded', async () => {
    const store = load('/store?category=media&store=garden-shelf');
    await userEvent.click(await screen.findByRole('link', { name: /Garden Radio/ }));
    expect(await screen.findByRole('heading', { name: 'The page of garden-radio' })).toBeInTheDocument();
    store.reload();
    expect(marked()).toBe('Media');

    await userEvent.click(sidebar().getByRole('button', { name: 'Utilities' }));

    await waitFor(() => expect(cards()).toEqual(['Garden Notes']));
  });

  it.each([
    ['nothing else', '/store', 'Featured', '', ['Handpicked']],
    ['a category', '/store?category=media', 'Media', '', ['Radio']],
    ['a search', '/store?q=note', 'All', 'note', ['Notes']],
    ['a search on Featured, which runs none', '/store?q=note&category=featured', 'All', 'note', ['Notes']],
    ['the official store', '/store?store=ci-marketplace', 'Featured', '', ['Handpicked']],
    ['another store', '/store?store=garden-shelf', 'All', '', ['Garden Notes', 'Garden Radio']],
    ['another store in its path', '/store/garden-shelf', 'All', '', ['Garden Notes', 'Garden Radio']],
    ['another store and all its apps', '/store?category=all&store=garden-shelf', 'All', '', ['Garden Notes', 'Garden Radio']],
    ['a store, a category and a search', '/store?store=garden-shelf&category=media&q=radio', 'Media', 'radio', ['Garden Radio']],
    ['a store this Hub does not have', '/store?category=media&store=nobody', 'Media', '', ['Radio']],
  ])('opens a link that names %s', async (_what, link, category, text, apps) => {
    load(link);

    await waitFor(() => expect(cards()).toEqual(apps));
    expect(marked()).toBe(category);
    expect(searchBox()).toHaveValue(text);
  });
});
