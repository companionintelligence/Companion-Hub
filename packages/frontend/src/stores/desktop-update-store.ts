import type { UpdateInfo } from '@/lib/update-service';
import { create } from 'zustand';

type DesktopUpdateStore = {
  /** A newer desktop app than the one this window runs, not installed yet. Always null in a browser and on a phone. */
  update: UpdateInfo | null;
};

/** What the desktop window's own check found (`useUpdateChecker`), for the parts of the page that show it. */
export const useDesktopUpdateStore = create<DesktopUpdateStore>(() => ({ update: null }));
