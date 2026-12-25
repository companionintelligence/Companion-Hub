import { CI_MARKETPLACE_STORE_ID } from '@/lib/portal-store';
import {
  isStoreIndexPath,
  isStorePath,
  parseStoreBrowseParams,
  shouldLeaveFeaturedForSearch,
  storeBrowseQueryString,
  type StoreBrowseParams,
} from '@/lib/store-browse-params';
import { useAppStoreState } from '@/stores/app-store';
import { useEffect, useRef, useState } from 'react';
import { useLocation, useNavigate, useSearchParams } from 'react-router';

const SEARCH_DELAY_MS = 300;

/**
 * What the App Store shows, and the one way to change it.
 *
 * The address decides. The store page and its sidebar read the category, the store and the search from it, and a
 * click or a search opens the next address. An app's address names the view the app was opened from. Where the
 * address names none, the last view counts: on an app opened from elsewhere, and on the store page while the layout
 * animates it out with the next page's address already in place.
 */
export function useStoreBrowse() {
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const [searchParams] = useSearchParams();
  const lastView = useAppStoreState();
  const onStoreIndex = isStoreIndexPath(pathname);
  const inStore = isStorePath(pathname);
  const {
    q: search = '',
    category,
    store,
  } = onStoreIndex || (inStore && searchParams.has('store'))
    ? parseStoreBrowseParams(searchParams)
    : { q: lastView.search, category: lastView.category, store: lastView.storeId };

  // The box is ahead of the address while someone types: the search starts after a short pause.
  const [searchText, setSearchText] = useState(search);
  const pause = useRef<ReturnType<typeof setTimeout>>(undefined);

  const show = (change: StoreBrowseParams) => {
    clearTimeout(pause.current);
    pause.current = undefined;
    // On its way out, the page no longer has an address to change.
    if (!inStore) return;

    // What the box holds is what is searched for, also when a click comes before the pause is over.
    const next = { q: searchText, category, store, ...change };
    if (change.category === 'featured') {
      // Featured runs no search, so choosing it empties the box.
      next.q = '';
    } else if (shouldLeaveFeaturedForSearch(next.category, next.q)) {
      next.category = undefined;
    }
    // A store is chosen to see its apps, and Featured and Alternatives only ever hold the official store's.
    const holdsOfficialAppsOnly = next.category === 'featured' || next.category === '__alternatives__';
    if (change.store && change.store !== CI_MARKETPLACE_STORE_ID && holdsOfficialAppsOnly) {
      next.category = undefined;
    }
    setSearchText(next.q);
    navigate(`/store?${storeBrowseQueryString(next)}`, { replace: onStoreIndex });
  };

  const latestShow = useRef(show);
  useEffect(() => {
    latestShow.current = show;
  });

  const onSearch = (text: string) => {
    setSearchText(text);
    clearTimeout(pause.current);
    pause.current = setTimeout(() => latestShow.current({ q: text }), SEARCH_DELAY_MS);
  };

  // The box follows the address, except while a newer text waits on the store page. An app or another page opened
  // before the pause is over ends the wait. The address drops a space at the end, the box keeps it.
  useEffect(() => {
    if (pause.current !== undefined && isStoreIndexPath(pathname)) return;
    clearTimeout(pause.current);
    pause.current = undefined;
    setSearchText((text) => (text.trim() === search ? text : search));
  }, [pathname, search]);

  useEffect(() => () => clearTimeout(pause.current), []);

  return { search, category, store, onStoreIndex, searchText, onSearch, show };
}
