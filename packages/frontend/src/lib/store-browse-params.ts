import { CI_MARKETPLACE_STORE_ID } from '@/lib/portal-store';
import type { StoreCategoryFilter } from '@/stores/app-store';

export type StoreBrowseParams = {
  q?: string;
  /** Without one, the full list ("All") shows. */
  category?: StoreCategoryFilter;
  store?: string;
};

const ALL_PARAM = 'all';
const ALTERNATIVES_PARAM = 'alternatives';

export function categoryFromUrlParam(value: string | null): StoreCategoryFilter | undefined {
  if (!value || value === ALL_PARAM) return undefined;
  if (value === 'featured') return 'featured';
  if (value === ALTERNATIVES_PARAM) return '__alternatives__';
  return value as StoreCategoryFilter;
}

export function categoryToUrlParam(category: StoreCategoryFilter | undefined): string | undefined {
  if (!category) return undefined;
  if (category === '__alternatives__') return ALTERNATIVES_PARAM;
  return category;
}

/**
 * What an address shows. One that names neither a category nor a search opens Featured, or the full list if it names
 * another store than the official one: Featured only ever holds the official store's apps.
 */
export function parseStoreBrowseParams(searchParams: URLSearchParams): StoreBrowseParams {
  const q = searchParams.get('q')?.trim();
  const categoryRaw = searchParams.get('category');
  const store = searchParams.get('store')?.trim();
  const opensFeatured = !categoryRaw && !q && (!store || store === CI_MARKETPLACE_STORE_ID);
  const category = opensFeatured ? 'featured' : categoryFromUrlParam(categoryRaw);

  return {
    ...(q ? { q } : {}),
    // Featured never runs a search, so an address carrying one opens the full catalog instead.
    ...(category && !shouldLeaveFeaturedForSearch(category, q ?? '') ? { category } : {}),
    ...(store ? { store } : {}),
  };
}

export function applyStoreBrowseParams(searchParams: URLSearchParams, params: StoreBrowseParams): URLSearchParams {
  const next = new URLSearchParams(searchParams);

  if (params.q?.trim()) {
    next.set('q', params.q);
  } else {
    next.delete('q');
  }

  const categoryParam = categoryToUrlParam(params.category);
  if (categoryParam) {
    next.set('category', categoryParam);
  } else {
    next.delete('category');
  }

  if (params.store?.trim()) {
    next.set('store', params.store);
  } else {
    next.delete('store');
  }

  return next;
}

export function buildStoreIndexPath(params: StoreBrowseParams): string {
  const qs = applyStoreBrowseParams(new URLSearchParams(), params).toString();
  return qs ? `/store?${qs}` : '/store';
}

/** The query that opens a view again. It names "All" too, since an address without a category opens Featured. */
export function storeBrowseQueryString(params: StoreBrowseParams): string {
  const query = applyStoreBrowseParams(new URLSearchParams(), params);
  if (!query.has('category')) query.set('category', ALL_PARAM);
  return query.toString();
}

// The router ignores case and extra trailing slashes when it matches a path, so this has to as well.
const STORE_INDEX_PATTERN = /^\/store\/*$/i;

/** True on the store's browse page, the only address its `q`, `category` and `store` params belong to. */
export function isStoreIndexPath(pathname: string): boolean {
  return STORE_INDEX_PATTERN.test(pathname);
}

/** True on the browse page and on the app pages below it, which show the same sidebar. */
export function isStorePath(pathname: string): boolean {
  return /^\/store(?:\/|$)/i.test(pathname);
}

/** Featured is curated; non-empty search should browse the full catalog. */
export function shouldLeaveFeaturedForSearch(category: StoreCategoryFilter | undefined, query: string): boolean {
  return category === 'featured' && query.trim().length > 0;
}
