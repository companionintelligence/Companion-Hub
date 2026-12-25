import { describe, it, expect, vi } from 'vitest';
import { mapPortalStoreAppToHub, portalStoreListingsQueryKey, portalStoreListingsQueryOptions } from '@/lib/portal-store';
import { sdkOk } from '@/tests/sdk-mock-helpers';

vi.mock('@/api-client/sdk.gen', () => ({
  getStoreListings: async () =>
    sdkOk([
      {
        id: 'comfyui',
        name: 'ComfyUI',
        short_desc: 'Draws pictures',
        categories: ['ai'],
        icon: 'https://cdn.example.com/comfyui.png',
        supported_architectures: ['amd64'],
      },
    ]),
}));

describe('mapPortalStoreAppToHub', () => {
  it('maps portal store app fields to hub store listing shape', () => {
    const result = mapPortalStoreAppToHub(
      {
        id: 'nextcloud',
        title: 'Nextcloud',
        shortDescription: 'Self-hosted cloud',
        icon: 'https://cdn.example.com/nextcloud.png',
        tags: ['featured', 'utilities'],
      },
      'ci-marketplace',
    );

    expect(result).toEqual(
      expect.objectContaining({
        urn: 'nextcloud:ci-marketplace',
        name: 'Nextcloud',
        short_desc: 'Self-hosted cloud',
        categories: ['featured', 'utilities'],
        iconUrl: 'https://cdn.example.com/nextcloud.png',
      }),
    );
  });

  it('falls back to description and name fields', () => {
    const result = mapPortalStoreAppToHub({
      id: 'app1',
      name: 'App One',
      description: 'Full description',
    });

    expect(result).toMatchObject({
      name: 'App One',
      short_desc: 'Full description',
      urn: 'app1:ci-marketplace',
    });
  });

  it('filters unknown categories and defaults to utilities', () => {
    const result = mapPortalStoreAppToHub({
      id: 'app1',
      tags: ['not-a-real-category'],
    });

    expect(result.categories).toEqual(['utilities']);
  });
});

describe('portalStoreListingsQueryOptions', () => {
  // The store cards say from the processors whether an app has a build for this Hub.
  it.each(['ci-marketplace', 'ci-apps'])('keeps what a listing says when the store on this Hub is %s', async (storeId) => {
    await expect(portalStoreListingsQueryOptions({ tags: 'featured' }, storeId).queryFn()).resolves.toEqual([
      {
        urn: `comfyui:${storeId}`,
        name: 'ComfyUI',
        short_desc: 'Draws pictures',
        categories: ['ai'],
        iconUrl: 'https://cdn.example.com/comfyui.png',
        supported_architectures: ['amd64'],
      },
    ]);
  });
});

describe('portalStoreListingsQueryKey', () => {
  it('includes storeId so listings for different stores do not share cache entries', () => {
    const params = { tags: 'featured' };
    expect(portalStoreListingsQueryKey(params, 'ci-apps')).not.toEqual(portalStoreListingsQueryKey(params, 'ci-marketplace'));
    expect(portalStoreListingsQueryKey(params, 'ci-marketplace')).toEqual(['portal', 'store-listings', 'ci-marketplace', params]);
  });
});
