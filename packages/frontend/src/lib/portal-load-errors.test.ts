import { afterEach, describe, expect, it, vi } from 'vitest';
import { client } from '@/api-client/client.gen';
import { portalAlternativesQueryOptions } from '@/lib/portal-alternatives';
import { fetchPortalStoreListings } from '@/lib/portal-store';

/** Goes through the real API client, which hands a refusal's body back as `error` and leaves `data` empty. */
describe('a store read that the Hub refuses', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    client.setConfig({ baseUrl: '' });
  });

  it.each([
    ['alternatives', () => portalAlternativesQueryOptions().queryFn()],
    ['store listings', () => fetchPortalStoreListings({})],
  ])('says why the %s did not load', async (what, read) => {
    client.setConfig({ baseUrl: 'http://hub.example' });
    vi.stubGlobal('fetch', async () => Response.json({ statusCode: 503, message: 'PORTAL_UNREACHABLE' }, { status: 503 }));

    await expect(read()).rejects.toThrow(`Failed to load ${what} (503): PORTAL_UNREACHABLE`);
  });
});
