import { useMemo, useState } from 'react';
import clsx from 'clsx';
import { ExternalLink, LockOpen, Settings, Trash } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { Tooltip } from 'react-tooltip';
import { useQuery } from '@tanstack/react-query';
import { Button } from '@/components/ui/Button';
import { Card, CardContent } from '@/components/ui/Card/Card';
import { useAppContext } from '@/context/app-context';
import { AppLogo } from '@/components/app-logo/app-logo';
import { getMarketplaceAppImageUrl } from '@/lib/marketplace-image-url';
import { openExternal } from '@/lib/helpers/open-external';
import { getServeStatusOptions } from '@/api-client/@tanstack/react-query.gen';
import { AppAccessPoints, buildAppAccessPoints, buildTailscaleServedPortSet } from '@/modules/app/components/app-access-points/app-access-points';
import { AppHeaderStat } from '@/modules/app/components/app-header-stat/app-header-stat';
import { useCustomAppAccess } from '@/modules/app/helpers/use-custom-app-access';
import { UninstallDialog } from '@/modules/app/components/dialogs/uninstall-dialog/uninstall-dialog';
import { PortExposeSettingsDialog } from '@/modules/app/components/port-expose-settings-dialog/port-expose-settings-dialog';
import { PORT_EXPOSE_OPEN_TO_COPY, portExposeOpenTo } from '@/modules/app/helpers/port-expose-open-to';
import type { AppDetails, AppInfo } from '@/types/app.types';
import '../../containers/app-actions/app-actions.css';

type ExposureMode = 'local' | 'cloudflare' | 'tailscale';

function resolvePortExposeOpenUrl(
  accessPoints: ReturnType<typeof buildAppAccessPoints>,
  exposureMode: ExposureMode | string | null | undefined,
): string | null {
  const priority: Array<'public' | 'vpn' | 'local'> =
    exposureMode === 'cloudflare'
      ? ['public', 'local', 'vpn']
      : exposureMode === 'tailscale'
        ? ['vpn', 'local', 'public']
        : ['local', 'vpn', 'public'];

  for (const key of priority) {
    const point = accessPoints.find((entry) => entry.key === key);
    if (point?.url && (point.state === 'active' || point.state === 'available')) {
      return point.url;
    }
  }

  return accessPoints.find((entry) => entry.url)?.url ?? null;
}

function exposureModeLabel(t: (key: string) => string, exposureMode: ExposureMode | string | null | undefined): string {
  switch (exposureMode) {
    case 'cloudflare':
      return t('APP_INSTALL_FORM_EXPOSURE_CLOUDFLARE');
    case 'tailscale':
      return t('COMMON_PRIVATE_VPN');
    default:
      return t('APP_INSTALL_FORM_EXPOSURE_LOCAL');
  }
}

interface Props {
  app: AppDetails;
  info: AppInfo;
}

export const PortExposeDetailsView = ({ app, info }: Props) => {
  const { t } = useTranslation();
  // Changing how a port is shared, and removing it, are an owner's or admin's, as adding one is.
  const access = useCustomAppAccess();
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [removeOpen, setRemoveOpen] = useState(false);
  const { userSettings, cloudflareAvailable, tailscaleAvailable, tailscaleNodeFqdn, tailscaleHttpsEnabled } = useAppContext();

  const { data: serveStatus } = useQuery({
    ...getServeStatusOptions(),
    select: (payload) => payload as { entries: Array<{ listenPort?: number }> },
    enabled: tailscaleAvailable,
    refetchInterval: 30_000,
  });

  const tailscaleServedPorts = useMemo(() => buildTailscaleServedPortSet(serveStatus?.entries ?? []), [serveStatus?.entries]);

  const accessPoints = buildAppAccessPoints({
    app,
    info,
    sslPort: userSettings.sslPort,
    internalIp: userSettings.internalIp,
    publicDomain: userSettings.domain,
    cloudflareAvailable,
    tailscaleAvailable,
    tailscaleNodeFqdn,
    tailscaleHttpsEnabled,
    tailscaleServedPorts,
    organizationSlug: userSettings.ciHubOrganizationSlug,
    deviceSlug: userSettings.ciHubDeviceSlug,
    hubSubdomain: userSettings.ciHubHubSubdomain,
  });

  const openUrl = resolvePortExposeOpenUrl(accessPoints, app.exposureMode);
  const logoUrl = getMarketplaceAppImageUrl(info.urn);
  const exposureLabel = exposureModeLabel(t, app.exposureMode);

  const port = app.port ?? info.port;
  const openTo = portExposeOpenTo(app, info);

  // Laid out like a store app's page header (`app-details-page.tsx`): the name, what kind of app it is,
  // its facts as pills, then the actions along the bottom. Its addresses follow in the access points card.
  return (
    <div className="mx-auto max-w-6xl space-y-4 px-0 pb-20 sm:space-y-8">
      <Card data-testid="app-details" className="overflow-hidden border-border/60 bg-card/80 shadow-sm">
        <CardContent className="space-y-4 p-3 sm:space-y-6 sm:p-6">
          <div className="flex flex-col gap-4 sm:flex-row sm:items-start sm:gap-6">
            <div className="h-24 w-24 shrink-0 rounded-md shadow-lg sm:h-28 sm:w-28 md:h-32 md:w-32">
              <AppLogo url={logoUrl} size="100%" shape="rounded" alt={info.name} name={info.name} />
            </div>

            <div className="min-w-0 flex-1 space-y-3 sm:space-y-4">
              <div className="min-w-0 space-y-2">
                <h1 className="break-words text-2xl font-medium tracking-tight sm:text-4xl">{info.name}</h1>
                <p className="text-base font-medium text-emerald-800 dark:text-emerald-400 sm:text-lg">{t('PORT_EXPOSE_KIND')}</p>
              </div>
              <div data-testid="app-header-stats" className="flex flex-wrap items-center gap-2 text-sm text-muted-foreground">
                <AppHeaderStat testId="port-expose-port" value={port ?? '—'} label={t('COMMON_PORT')} />
                <AppHeaderStat testId="port-expose-exposure" value={exposureLabel} label={t('APP_INSTALL_FORM_EXPOSURE_MODE')} />
                {/* A reminder beside the mode, not a warning: the person chose this and was asked about it. */}
                {openTo ? (
                  <AppHeaderStat
                    testId="port-expose-open-to"
                    value={
                      <span className="inline-flex items-center gap-1.5">
                        <LockOpen className="size-3.5 shrink-0 text-warning" aria-hidden />
                        {t(PORT_EXPOSE_OPEN_TO_COPY[openTo].label)}
                      </span>
                    }
                    label={t('PORT_EXPOSE_NO_HUB_SIGN_IN')}
                  />
                ) : null}
              </div>
            </div>
          </div>

          <div data-testid="app-header-actions-row" className={clsx('flex flex-wrap items-start gap-2', 'hero-actions-layout')}>
            {access.may('install') ? (
              <div className="hero-action-bar">
                <Button
                  type="button"
                  size="icon"
                  variant="ghost"
                  aria-label={t('COMMON_SETTINGS')}
                  data-testid="icon-action-settings"
                  data-tooltip-id="port-expose-actions-tooltip"
                  data-tooltip-content={t('COMMON_SETTINGS')}
                  className="hero-action-icon"
                  onClick={() => setSettingsOpen(true)}
                >
                  <Settings size={16} />
                </Button>
                <Button
                  type="button"
                  size="icon"
                  variant="ghost"
                  aria-label={t('COMMON_REMOVE')}
                  data-testid="icon-action-remove"
                  data-tooltip-id="port-expose-actions-tooltip"
                  data-tooltip-content={t('COMMON_REMOVE')}
                  className="hero-action-icon text-destructive hover:text-destructive"
                  onClick={() => setRemoveOpen(true)}
                >
                  <Trash size={16} />
                </Button>
              </div>
            ) : null}

            <Button
              data-testid="action-open"
              size="lg"
              className="action-button launch-action-button"
              disabled={!openUrl}
              onClick={() => openUrl && openExternal(openUrl)}
            >
              {t('APP_ACTION_OPEN')}
              <ExternalLink className="ml-1" size={14} role="img" aria-label={t('APP_ACTION_OPEN')} />
            </Button>
          </div>
        </CardContent>
      </Card>

      <AppAccessPoints app={app} info={info} openWithoutSignIn={openTo} />

      <Tooltip id="port-expose-actions-tooltip" className="tooltip" positionStrategy="fixed" />

      <PortExposeSettingsDialog app={app} info={info} isOpen={settingsOpen} onClose={() => setSettingsOpen(false)} />
      <UninstallDialog info={info} isOpen={removeOpen} onClose={() => setRemoveOpen(false)} portExposePort={app.port ?? info.port ?? null} />
    </div>
  );
};
