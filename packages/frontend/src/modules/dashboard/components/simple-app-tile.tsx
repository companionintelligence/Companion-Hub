import type React from 'react';
import { AppLogo } from '@/components/app-logo/app-logo';
import { restartCanApply } from '@/lib/cloudflare-api';
import { getAppStatusPresentation } from '@/modules/app/components/app-status/app-status';
import { cn } from '@/lib/utils';
import { CircleAlert, CircleCheck, Loader2, LockOpen, PowerOff, RotateCw } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { PORT_EXPOSE_OPEN_TO_COPY, type PortExposeOpenTo } from '@/modules/app/helpers/port-expose-open-to';
import type { AppStatus } from '@/types/app.types';

const STOPPED_STATUSES: AppStatus[] = ['stopped', 'missing'];
const INSTALL_FAILED_STATUS: AppStatus = 'install_failed';

interface SimpleAppTileProps {
  name: string;
  urn: string;
  status?: AppStatus;
  isInstalling?: boolean;
  /** Only the signed-in dashboard chooses a view. Guests keep their descriptive tiles. */
  view?: 'grid' | 'list';
  /** The app's compose env is stale until it is restarted. */
  pendingRestart?: boolean;
  /** The stale env is keeping a bound custom domain dark, which is worth naming. */
  customDomainAwaitingRestart?: string;
  /** One muted line under the name. The guest dashboard shows it; Home does not. */
  description?: string;
  /** An image to show instead of the app's catalog image, such as a link's icon. */
  logoUrl?: string;
  /** Drawn at the end of the row, such as the mark that a link opens another site. */
  trailing?: React.ReactNode;
  /** An exposed port that has no Hub sign-in in front of it, and who can open it (`portExposeOpenTo`). */
  openWithoutSignIn?: PortExposeOpenTo | null;
  /** False for a tile that opens nothing, such as a guest's tile with no address: no pointer or hover then. */
  interactive?: boolean;
}

export const SimpleAppTile = ({
  name,
  urn,
  status,
  isInstalling,
  view,
  pendingRestart,
  customDomainAwaitingRestart,
  description,
  logoUrl,
  trailing,
  openWithoutSignIn,
  interactive = true,
}: SimpleAppTileProps) => {
  const { t } = useTranslation();
  const isInstallFailed = status === INSTALL_FAILED_STATUS;
  const isStopped = status != null && STOPPED_STATUSES.includes(status);
  const hasOverlay = isInstalling || isInstallFailed;
  const grid = view === 'grid';
  const list = view === 'list';
  /*
   * ONLY A RUNNING APP IS ASKED TO RESTART — `restartCanApply` is the same rule the
   * banner and its click guard use, so the two surfaces cannot disagree about the
   * same app on the same screen.
   *
   * Listing the statuses that DON'T qualify was the trap: a stopped app needs no
   * restart (`start-app-command` regenerates the env on the way up), but neither
   * does one already starting, restarting, updating, resetting or restoring, and
   * badging an app mid-uninstall asks the operator to fix something being deleted.
   * A badge that asks for pointless work is how the last one came to be ignored.
   */
  const showPendingRestart = Boolean(pendingRestart) && restartCanApply(status);
  const openLabel = openWithoutSignIn ? t(PORT_EXPOSE_OPEN_TO_COPY[openWithoutSignIn].tileLabel) : '';
  const pendingRestartLabel = showPendingRestart
    ? customDomainAwaitingRestart
      ? t('MY_APPS_PENDING_RESTART_CUSTOM_DOMAIN', { domain: customDomainAwaitingRestart })
      : t('MY_APPS_PENDING_RESTART')
    : '';
  const presentation = status ? getAppStatusPresentation(status) : null;
  const statusLabel = showPendingRestart
    ? t('MY_APPS_PENDING_RESTART_BADGE_LABEL')
    : presentation && t(presentation.labelKey, presentation.fallbackLabel);
  const running = status === 'running' && !showPendingRestart;
  const Marker = showPendingRestart ? RotateCw : running ? CircleCheck : isStopped ? PowerOff : isInstallFailed ? CircleAlert : Loader2;
  const statusColor = cn(
    running && 'text-success',
    isStopped && 'text-muted-foreground',
    isInstallFailed && 'text-destructive',
    (showPendingRestart || presentation?.tone === 'warning') && 'text-warning',
  );
  const marker = (
    <Marker
      className={cn(view ? ['size-ci-icon-size shrink-0', statusColor] : 'size-3', Marker === Loader2 && 'motion-safe:animate-spin')}
      aria-hidden
    />
  );
  const badgeId = showPendingRestart ? 'app-pending-restart-badge' : isStopped ? 'app-stopped-badge' : undefined;

  return (
    <div
      className={cn(
        'w-full items-center rounded-md',
        grid && 'flex min-h-28 flex-col gap-3 px-2 py-4 text-center sm:min-h-36 sm:px-3 sm:py-ci-panel-padding',
        list && 'grid grid-cols-[2rem_minmax(0,1fr)_fit-content(36%)] gap-x-3 p-3 sm:grid-cols-[2.5rem_1.3fr_1fr_1fr] sm:px-4',
        !view && 'flex gap-3 p-2',
        !view && interactive && 'cursor-pointer hover:opacity-80 transition-opacity hover:bg-muted/40',
      )}
    >
      <div
        className={cn('relative shrink-0', grid && 'size-12 sm:size-14', list && 'row-span-2 size-8 sm:row-span-1 sm:size-10')}
        aria-hidden={view ? true : undefined}
      >
        <AppLogo
          urn={urn || undefined}
          url={logoUrl}
          alt={name}
          size={view ? '100%' : 44}
          className={cn('rounded-md shadow-sm', hasOverlay && 'opacity-40')}
        />
        {!view && badgeId && !isInstalling && statusLabel && (
          <span
            data-testid={badgeId}
            className={cn(
              'absolute -end-1 -top-1 flex size-5 items-center justify-center rounded-full shadow-sm',
              isStopped ? 'bg-destructive text-destructive-foreground' : 'bg-warning text-warning-foreground',
            )}
            title={pendingRestartLabel || statusLabel}
          >
            {marker}
            <span className="sr-only">{statusLabel}</span>
          </span>
        )}
        {!view && isInstalling && (
          <div className="absolute inset-0 flex items-center justify-center">
            <Loader2 className="w-5 h-5 text-primary animate-spin" />
          </div>
        )}
      </div>
      <div className={cn('min-w-0', grid ? 'w-full' : 'flex-1')}>
        <div
          className={cn(
            'text-foreground',
            view ? 'text-sm font-semibold tracking-tight [overflow-wrap:anywhere] sm:text-base' : 'truncate font-medium text-sm',
          )}
          title={name}
        >
          {name}
        </div>
        {grid && statusLabel && (
          <span
            className="mt-1 flex items-center justify-center gap-1.5 text-xs text-muted-foreground [overflow-wrap:anywhere]"
            data-testid={badgeId}
            title={pendingRestartLabel || undefined}
          >
            {marker}
            {statusLabel}
          </span>
        )}
        {description ? (
          <div className="truncate text-xs text-muted-foreground" title={description}>
            {description}
          </div>
        ) : null}
        {/* A line under the name, not a badge on the logo: those ask for something, and this only reminds. */}
        {openLabel ? (
          <div
            className={cn('mt-1 flex min-w-0 items-center gap-1 text-xs text-muted-foreground', grid && 'justify-center')}
            data-testid="app-open-without-sign-in"
            title={openLabel}
          >
            <LockOpen className="size-3 shrink-0 text-warning" aria-hidden />
            <span className="[overflow-wrap:anywhere]">{openLabel}</span>
          </div>
        ) : null}
        {isInstalling && <progress className="mt-1 block h-1 w-full accent-primary" aria-label={t('APP_STATUS_INSTALLING')} />}
      </div>
      {list && statusLabel && (
        <span
          className="row-span-2 flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground [overflow-wrap:anywhere] sm:row-span-1 sm:text-sm"
          data-testid={badgeId}
          title={pendingRestartLabel || undefined}
        >
          {marker}
          {statusLabel}
        </span>
      )}
      {list && (
        <span className="col-start-2 row-start-2 text-xs text-muted-foreground [overflow-wrap:anywhere] sm:col-start-4 sm:row-start-1 sm:text-sm">
          {urn}
        </span>
      )}
      {trailing}
    </div>
  );
};
