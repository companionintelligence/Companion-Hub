import type { AppCategory } from '@/types/app.types';
import { create } from 'zustand';

export type StoreCategoryFilter = AppCategory | '__alternatives__';

type StoreView = {
  search: string;
  category?: StoreCategoryFilter;
  storeId?: string;
};

type Store = StoreView & {
  setLastView: (view: StoreView) => void;
  resetBrowseToFeatured: () => void;
};

/**
 * The last view the App Store page showed, for the app cards and for pages whose address names no view.
 * It follows the store page and never steers it: there the address decides (`use-store-browse.ts`).
 */
export const useAppStoreState = create<Store>((set) => ({
  search: '',
  category: undefined,
  storeId: undefined,
  setLastView: ({ search, category, storeId }) => set({ search, category, storeId }),
  resetBrowseToFeatured: () => set({ search: '', category: 'featured' }),
}));
