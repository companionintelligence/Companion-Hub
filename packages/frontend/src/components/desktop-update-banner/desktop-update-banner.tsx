import { Alert, AlertDescription, AlertIcon } from '@/components/ui/Alert/Alert';
import { Button } from '@/components/ui/Button';
import { UPDATE_SETTINGS_PATH, dismissVersion, isVersionDismissed } from '@/lib/update-service';
import { useDesktopUpdateStore } from '@/stores/desktop-update-store';
import { ArrowUpCircle } from 'lucide-react';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link, useLocation } from 'react-router';

/**
 * The desktop app offers its update on Windows, where nothing else updates the Hub: the daily check can't
 * reach Windows paths, so it leaves such a Hub alone (`resolveComposeUpdatePlan`). The offer stays until
 * the update is installed or the person chooses Later. The dot on Settings stays after Later too.
 */
export function DesktopUpdateBanner() {
  const { t } = useTranslation();
  const update = useDesktopUpdateStore((state) => state.update);
  const { pathname, search } = useLocation();
  const [postponed, setPostponed] = useState<string | null>(null);

  if (update?.platform !== 'windows' || postponed === update.latestVersion || isVersionDismissed(update.latestVersion)) {
    return null;
  }
  // The Desktop app card on that page is where the button leads.
  if (`${pathname}${search}` === UPDATE_SETTINGS_PATH) {
    return null;
  }

  const handleLater = () => {
    dismissVersion(update.latestVersion);
    setPostponed(update.latestVersion);
  };

  return (
    <Alert role="status" aria-live="polite" className="items-center" data-testid="desktop-update-banner">
      <AlertIcon className="mt-0">
        <ArrowUpCircle aria-hidden />
      </AlertIcon>
      <AlertDescription className="flex-1">{t('UPDATE_TOAST_AVAILABLE', { version: update.latestVersion })}</AlertDescription>
      <div className="flex shrink-0 items-center gap-2">
        <Button asChild size="sm">
          <Link to={UPDATE_SETTINGS_PATH}>{t('UPDATE_TOAST_OPEN_SETTINGS')}</Link>
        </Button>
        <Button size="sm" variant="ghost" onClick={handleLater}>
          {t('UPDATE_TOAST_LATER')}
        </Button>
      </div>
    </Alert>
  );
}
