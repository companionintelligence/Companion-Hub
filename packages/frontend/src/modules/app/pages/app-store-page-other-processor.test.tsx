import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { MemoryRouter } from 'react-router';
import { useAppStoreState } from '@/stores/app-store';
import { sdkOk } from '@/tests/sdk-mock-helpers';
import AppStorePage from './app-store-page';

/*
 * The store on a Hub with an ARM processor, from the Hub's answers to the cards. Each view takes its apps from
 * another answer, so each could lose the processors on its own.
 */
vi.mock('@/context/app-context', () => ({
  useAppContext: () => ({ architecture: 'arm64', isLoading: false, loadFailed: false }),
}));

vi.mock('@/lib/hooks/use-infinite-scroll', () => ({ useInfiniteScroll: () => ({ lastElementRef: vi.fn() }) }));

vi.mock('@/lib/api-fetch', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api-fetch')>()),
  apiFetch: async () => new Response('{}', { status: 200 }),
}));

vi.mock('@/api-client/sdk.gen', async (importOriginal) => {
  const apps = [
    { id: 'comfyui', name: 'ComfyUI', short_desc: 'Draws pictures', supported_architectures: ['amd64'] },
    { id: 'comfort', name: 'Comfort', short_desc: 'Runs anywhere', supported_architectures: ['amd64', 'arm64'] },
  ];
  return {
    ...(await importOriginal<typeof import('@/api-client/sdk.gen')>()),
    getStatus: async () => sdkOk({ registered: true, phase: 'publicly_ready', degradedReasons: [] }),
    getEnabledAppStores: async () => sdkOk({ appStores: [{ slug: 'ci-marketplace', name: 'CI Marketplace', enabled: true }] }),
    getInstalledAppUrns: async () => sdkOk({ urns: [] }),
    getStoreListings: async () => sdkOk(apps),
    searchApps: async () => sdkOk({ data: apps.map((app) => ({ ...app, urn: `${app.id}:ci-marketplace` })), total: 2, nextCursor: null }),
    getStoreAlternatives: async () =>
      sdkOk({
        ai: [
          {
            proprietary: [{ name: 'Midjourney' }],
            alternatives: apps.map(({ id, name, supported_architectures }) => ({ name, appSlug: id, supported_architectures })),
          },
        ],
      }),
  };
});

const LABEL = "Not available for this Hub's computer";

describe('AppStorePage on a Hub with another processor', () => {
  beforeEach(() => {
    useAppStoreState.setState({ category: undefined, search: '', storeId: undefined });
  });

  it.each([
    ['the featured sections', '/store', 4],
    ['the list of a category', '/store?category=ai', 1],
    ['the search results and the alternatives above them', '/store?q=comf', 2],
    ['the alternatives', '/store?category=__alternatives__', 1],
  ])('labels the app with no build for it in %s, and only that one', async (_place, address, times) => {
    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <MemoryRouter initialEntries={[address]}>
          <AppStorePage />
        </MemoryRouter>
      </QueryClientProvider>,
    );

    await vi.waitFor(() => expect(screen.getAllByRole('link', { name: /ComfyUI/ })).toHaveLength(times));

    expect(screen.getAllByRole('link', { name: new RegExp(`ComfyUI ${LABEL}`) })).toHaveLength(times);
    expect(screen.getAllByRole('link', { name: /Comfort/ })).toHaveLength(times);
    expect(screen.queryByRole('link', { name: new RegExp(`Comfort.*${LABEL}`) })).not.toBeInTheDocument();
  });
});
