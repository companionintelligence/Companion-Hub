import { CircleArrowUp, EyeOff } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import clsx from 'clsx';
import type { AppUpdateState } from '../../helpers/app-update-state';
import './app-update-tag.css';

/**
 * Beside the version in an app page header: "2026.11.26 is ready" while an update waits, "Skipped
 * 2026.11.26" once it was skipped, nothing otherwise. The version line is where people look for the
 * version, and the update icon in the action row was easy to miss.
 */
export const AppUpdateTag = ({ state }: { state: AppUpdateState }) => {
  const { t } = useTranslation();
  const version = state.latestVersionName;

  if (state.updateAvailable) {
    return (
      <span data-testid="app-update-tag" data-state="ready" className={clsx('app-update-tag', 'app-update-tag-ready')}>
        <CircleArrowUp size={14} aria-hidden="true" />
        {version ? t('APP_UPDATE_VERSION_READY', { version }) : t('APP_UPDATE_READY')}
      </span>
    );
  }

  if (state.versionIsSkipped) {
    return (
      <span data-testid="app-update-tag" data-state="skipped" className={clsx('app-update-tag', 'app-update-tag-skipped')}>
        <EyeOff size={14} aria-hidden="true" />
        {version ? t('APP_UPDATE_VERSION_SKIPPED', { version }) : t('APP_UPDATE_SKIPPED')}
      </span>
    );
  }

  return null;
};
