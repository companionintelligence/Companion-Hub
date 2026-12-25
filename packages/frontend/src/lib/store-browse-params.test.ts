import { describe, expect, it } from 'vitest';

import {
  applyStoreBrowseParams,
  buildStoreIndexPath,
  categoryFromUrlParam,
  categoryToUrlParam,
  isStoreIndexPath,
  isStorePath,
  parseStoreBrowseParams,
  shouldLeaveFeaturedForSearch,
  storeBrowseQueryString,
} from './store-browse-params';

describe('store-browse-params', () => {
  it('recognizes only the browse page as the store index', () => {
    expect(isStoreIndexPath('/store')).toBe(true);
    expect(isStoreIndexPath('/store/')).toBe(true);
    expect(isStoreIndexPath('/store//')).toBe(true);
    expect(isStoreIndexPath('/STORE')).toBe(true);
    expect(isStoreIndexPath('/store/ci-marketplace')).toBe(false);
    expect(isStoreIndexPath('/store/ci-marketplace/notes')).toBe(false);
    expect(isStoreIndexPath('/home')).toBe(false);
  });

  it('counts app pages as part of the store, and nothing that only starts like it', () => {
    expect(isStorePath('/store')).toBe(true);
    expect(isStorePath('/Store/ci-marketplace/notes')).toBe(true);
    expect(isStorePath('/storefront')).toBe(false);
    expect(isStorePath('/home')).toBe(false);
  });

  it('round-trips category slugs', () => {
    expect(categoryFromUrlParam('featured')).toBe('featured');
    expect(categoryFromUrlParam('alternatives')).toBe('__alternatives__');
    expect(categoryToUrlParam('__alternatives__')).toBe('alternatives');
    expect(categoryToUrlParam(undefined)).toBeUndefined();
  });

  it('parses q, category, and store from URLSearchParams', () => {
    const params = parseStoreBrowseParams(new URLSearchParams('q=ollama&category=ai&store=ci-marketplace'));
    expect(params).toEqual({
      q: 'ollama',
      category: 'ai',
      store: 'ci-marketplace',
    });
  });

  it.each([
    ['', { category: 'featured' }],
    ['category=all', {}],
    ['q=ollama', { q: 'ollama' }],
    ['q=ollama&category=featured', { q: 'ollama' }],
    ['q=ollama&category=alternatives', { q: 'ollama', category: '__alternatives__' }],
    ['store=ci-marketplace', { category: 'featured', store: 'ci-marketplace' }],
    ['store=community', { store: 'community' }],
    ['store=community&category=featured', { category: 'featured', store: 'community' }],
  ])('reads what "%s" shows', (query, view) => {
    expect(parseStoreBrowseParams(new URLSearchParams(query))).toEqual(view);
  });

  it('names the full list, which an address without a category would not open', () => {
    const query = storeBrowseQueryString({ store: 'ci-marketplace' });

    expect(query).toBe('store=ci-marketplace&category=all');
    expect(parseStoreBrowseParams(new URLSearchParams(query))).toEqual({ store: 'ci-marketplace' });
  });

  it('writes browse params to URLSearchParams', () => {
    const next = applyStoreBrowseParams(new URLSearchParams('store=ci-marketplace'), {
      q: 'docs',
      category: '__alternatives__',
      store: 'ci-marketplace',
    });
    expect(next.toString()).toBe('store=ci-marketplace&q=docs&category=alternatives');
  });

  it('builds store index paths', () => {
    expect(buildStoreIndexPath({ q: 'router', category: 'network' })).toBe('/store?q=router&category=network');
    expect(buildStoreIndexPath({})).toBe('/store');
  });

  it('detects featured search handoff', () => {
    expect(shouldLeaveFeaturedForSearch('featured', 'ollama')).toBe(true);
    expect(shouldLeaveFeaturedForSearch('ai', 'ollama')).toBe(false);
  });

  it('builds detail query strings without empty params', () => {
    expect(
      applyStoreBrowseParams(new URLSearchParams(), {
        q: 'router',
        category: 'network',
        store: 'ci-marketplace',
      }).toString(),
    ).toBe('q=router&category=network&store=ci-marketplace');
  });
});
