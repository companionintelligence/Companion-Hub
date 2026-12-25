import { useQuery } from '@tanstack/react-query';
import { getUpdateBlocksOptions } from '@/api-client/@tanstack/react-query.gen';
import { useAppContext } from '@/context/app-context';
import { isStackUpdateAvailable } from '@/lib/update-service';
import { useDesktopUpdateStore } from '@/stores/desktop-update-store';
import { useHubAccess } from './use-hub-access';

/**
 * The newer version that waits for this person to install it, or null: the Hub's or, in the desktop
 * window, the desktop app's. Settings carries a dot for as long as it waits.
 */
export function useWaitingUpdate(): string | null {
  const hubUpdate = useWaitingHubUpdate();
  // The Desktop app card has its button for everyone who sits at this window.
  const desktopUpdate = useDesktopUpdateStore((state) => state.update);

  return hubUpdate ?? desktopUpdate?.latestVersion ?? null;
}

/**
 * Follows the Hub stack card: only an owner or admin has the update button there, it shows by the same
 * comparison, and a version this Hub refuses has none. A version that ran here and did not work gets no
 * dot either. A newer one brings it back.
 *
 * A Windows Hub counts although it refuses, because the card then says how its desktop app installs it.
 */
function useWaitingHubUpdate(): string | null {
  const { version } = useAppContext();
  const newer = isStackUpdateAvailable(version.current, version.latest);
  // Asked only while it can matter. A signed-out page knows no version, so it asks nothing: the 401 would send it to /login.
  const { manageHub } = useHubAccess({ enabled: newer });
  const { data: blocks } = useQuery({ ...getUpdateBlocksOptions(), enabled: newer && manageHub, staleTime: 60_000 });

  if (!newer || !manageHub || !blocks) {
    return null;
  }
  if (blocks.updateBlockedReason && !blocks.desktopAppUpdatesHub) {
    return null;
  }
  const failed = blocks.failedUpdate;
  if (failed?.tried && !isStackUpdateAvailable(failed.version, version.latest)) {
    return null;
  }
  return version.latest;
}
