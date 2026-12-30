import { getAppOptions } from '@/api-client/@tanstack/react-query.gen';
import { client } from '@/api-client/client.gen';
import type { AppInfo } from '@/types/app.types';
import { Alert, AlertDescription, AlertHeading, AlertIcon } from '@/components/ui/Alert/Alert';
import { Button } from '@/components/ui/Button';
import { Card, CardContent } from '@/components/ui/Card/Card';
import { useAppContext } from '@/context/app-context';
import { useQuery } from '@tanstack/react-query';
import { useEffect, useMemo } from 'react';
import { redirect, useParams, useSearchParams } from 'react-router';
import { toast } from 'sonner';
import { AppStatus } from '../components/app-status/app-status';
import { AppActions } from '../containers/app-actions/app-actions';
import { AppDetailsTabs } from '../containers/app-details-tabs/app-details-tabs';
import type { Route } from './+types/app-details-page';
import { Skeleton } from '@/components/ui/Skeleton/Skeleton';
import { fetchAppRuntimeHealth } from '@/lib/app-runtime-monitor';
import { getMarketplaceAppImageUrl } from '@/lib/marketplace-image-url';
import { paidSurfacesVisible } from '@/lib/paid-surfaces';
import { HardDrive, ShieldAlert, Star } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { getCategoryLabel } from '../helpers/category-label';
import { AppMediaGallery } from '../components/app-media-gallery/app-media-gallery';
import { useAppMedia } from '../hooks/use-app-media';
import { AppAccessPoints } from '../components/app-access-points/app-access-points';
import { AppBackupsCard } from '../components/app-backups-card/app-backups-card';
import { AppDataTwoPlacesNotice } from '../components/app-data-two-places-notice/app-data-two-places-notice';
import { AppLinksCard } from '../components/app-links-card/app-links-card';
import { AppReadinessBadge, AppReadinessChecksCard } from '../components/app-readiness/app-readiness';
import { AppRuntimeDegradedBanner } from '../components/app-runtime-degraded-banner';
import { CustomDomainRestartBanner } from '../components/custom-domain-restart-banner';
import { PUBLIC_WEB_DIAGNOSTICS_QUERY_KEY, queryPublicWebDiagnostics } from '@/lib/cloudflare-api';
import { McpAccessCard } from '../components/mcp-access-card/mcp-access-card';
import { useCustomAppAccess } from '../helpers/use-custom-app-access';

/** The one store the Portal decides grants for, app by app. The Hub decides every other store's apps by role. */
const OFFICIAL_STORE = 'ci-marketplace';
import { MemoryStatusBadge } from '../components/memory-status-badge/memory-status-badge';
import { isGrantDenied, saysNoRecord } from '../helpers/app-read-error';
import { useAppUrlAvailability } from '../helpers/use-app-url-availability';
import { useInstallRequestPending, withInstallRequest } from '../helpers/install-request';
import { AppHeaderStat, versionLabel } from '../components/app-header-stat/app-header-stat';
import { AppUpdateTag } from '../components/app-update-tag/app-update-tag';
import { appUpdateState } from '../helpers/app-update-state';

export async function clientLoader({ params }: Route.ClientLoaderArgs) {
  const { storeId } = params;

  if (storeId === '_user') {
    return redirect(`/apps/${params.appId}`);
  }

  return null;
}

/** `v2026.11.2` for a numbered release; a tag such as `latest`, or one already starting with `v`, reads as it is. */

const INFORMATION_ROWS = ['provider', 'categories', 'updated', 'version', 'source', 'size'];

// Laid out like the loaded page (hero card, then About and Information) so
// nothing jumps when the app arrives.
function AppDetailsSkeleton() {
  const { t } = useTranslation();

  return (
    <div
      className="mx-auto max-w-6xl space-y-4 px-0 pb-20 sm:space-y-8"
      role="status"
      aria-busy="true"
      aria-label={t('COMMON_LOADING')}
      data-testid="app-details-skeleton"
    >
      <Card className="overflow-hidden border-border/60 bg-card/80 shadow-sm">
        <CardContent className="space-y-4 p-3 sm:space-y-6 sm:p-6">
          <div className="flex flex-col gap-4 sm:flex-row sm:items-start sm:gap-6">
            <Skeleton className="h-24 w-24 shrink-0 rounded-md sm:h-28 sm:w-28 md:h-32 md:w-32" />
            <div className="min-w-0 flex-1 space-y-3 sm:space-y-4">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="min-w-0 space-y-2">
                  <Skeleton className="h-8 w-44 max-w-full sm:h-10 sm:w-72" />
                  <Skeleton className="h-6 w-40 max-w-full" />
                </div>
                <Skeleton className="h-9 w-20 rounded-md" />
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <Skeleton className="h-4 w-16" />
                <Skeleton className="h-8 w-36 max-w-full rounded-full sm:h-9 sm:w-44" />
                <Skeleton className="h-8 w-32 max-w-full rounded-full sm:h-9 sm:w-48" />
                <Skeleton className="h-8 w-44 max-w-full rounded-full sm:h-9 sm:w-60" />
              </div>
              <Skeleton className="h-5 w-full max-w-md" />
            </div>
          </div>
          {/* The install button sits right from 1280px, as in app-actions.css. */}
          <div className="flex min-[1280px]:justify-end">
            <Skeleton className="h-12 w-full rounded-md sm:w-44" />
          </div>
        </CardContent>
      </Card>

      <div className="grid grid-cols-1 gap-4 md:grid-cols-[1fr_280px] md:gap-8">
        <div className="space-y-3">
          <Skeleton className="mb-4 h-7 w-40" />
          <Skeleton className="h-4 w-full" />
          <Skeleton className="h-4 w-full" />
          <Skeleton className="h-4 w-5/6" />
          <Skeleton className="h-4 w-2/3" />
        </div>
        <div className="space-y-4">
          <Skeleton className="h-7 w-32" />
          {INFORMATION_ROWS.map((row) => (
            <div key={row} className="flex items-center justify-between gap-4">
              <Skeleton className="h-5 w-20" />
              <Skeleton className="h-5 w-24" />
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

export default () => {
  const { appId, storeId } = useParams<{ appId: string; storeId: string }>();
  const appUrn = `${appId}:${storeId}`;
  // The page shows what this person may not do as withheld. An app from a store the operator added is
  // decided like a custom app (by organization role). The official store's grants are the Portal's, per
  // app, and come with the app's record (`access`). The Hub decides again when an action is used.
  const fromAddedStore = Boolean(storeId) && storeId !== OFFICIAL_STORE;
  const access = useCustomAppAccess({ enabled: fromAddedStore });
  const { t } = useTranslation();
  const [searchParams, setSearchParams] = useSearchParams();

  // A Connect Memory that failed after consent lands here with `?memoryConnect=error` (#2544), on the
  // page with the Connect Memory button. Toast once, then drop the marker, as on the dashboard.
  useEffect(() => {
    if (searchParams.get('memoryConnect') !== 'error') return;

    toast.error(t('MEMORY_CONNECT_ERROR_TOAST'), { id: 'memory-connect-result' });

    const next = new URLSearchParams(searchParams);
    next.delete('memoryConnect');
    setSearchParams(next, { replace: true });
  }, [searchParams, setSearchParams, t]);

  const listing = useQuery({
    queryKey: ['app-listing', appUrn],
    queryFn: async () => {
      const { data } = await client.get({ url: `/api/marketplace/apps/${encodeURIComponent(appUrn)}/listing` });
      return data as { info: AppInfo; iconUrl?: string | null };
    },
    staleTime: 30_000,
    retry: false,
  });
  const listingInfo = listing.data?.info;
  const listingVisible = Boolean(listingInfo) && !listing.isError;

  const getApp = useQuery({
    ...getAppOptions({ path: { urn: appUrn } }),
    staleTime: 30_000,
    enabled: listingVisible,
    retry: false,
  });
  const installRequestPending = useInstallRequestPending(appUrn);
  const fetchedRecord = saysNoRecord(getApp.error) ? undefined : getApp.data;
  // Unset while it is unknown (the record is loading, or a Hub that does not say), and everything is offered.
  const allowedActions: readonly string[] | undefined = fromAddedStore ? access.actions : fetchedRecord?.access?.actions;
  const may = (action: string) => allowedActions === undefined || allowedActions.includes(action);
  // An install still in the Hub's checks has no row yet; the page shows it as installing anyway,
  // whether this page sent it or another one did (the Hub names it in `operation`).
  const installUnderWay = installRequestPending || fetchedRecord?.operation?.command === 'install';
  const privateRecord = useMemo(() => withInstallRequest(fetchedRecord, appUrn, installUnderWay), [fetchedRecord, appUrn, installUnderWay]);
  // Until the Hub answers, the listing cannot say whether the app is installed or at which version:
  // it is the catalog's copy, and with no record the actions would offer Install on an installed app.
  const recordLoading = getApp.isLoading && !privateRecord?.app;
  // A first read that failed leaves it just as open, so the page says so and offers Retry (#2376).
  const recordUnread = getApp.isError && !saysNoRecord(getApp.error) && !privateRecord;
  const runtimeHealthEnabled = Boolean(privateRecord?.app && privateRecord.app.status !== 'uninstalling');

  const imageSize = useQuery({
    queryKey: ['app-image-size', appUrn],
    queryFn: async () => {
      const { data } = await client.get({ url: `/api/marketplace/apps/${encodeURIComponent(appUrn)}/image-size` });
      return data as { totalBytes: number | null; formatted: string | null };
    },
    enabled: listingVisible,
    staleTime: 1000 * 60 * 60, // 1 hour
    retry: false,
  });

  const runtimeHealth = useQuery({
    // Keyed on the status too, so a change of status (the end of a restart) asks for a snapshot of
    // the new one at once rather than at the next poll.
    queryKey: ['app-runtime-health', appUrn, privateRecord?.app?.status],
    queryFn: () => fetchAppRuntimeHealth(appUrn),
    // The last snapshot stays up while the new one loads, so the readiness badge and checks card do
    // not drop out on every change of status. The status pill ignores a snapshot of another status.
    placeholderData: (previous) => previous,
    refetchInterval: 15_000,
    enabled: runtimeHealthEnabled,
  });

  /*
   * The app row's `pendingRestart` says a restart is owed; it cannot say that a
   * customer's domain is dark because of it. Only the Hub's report distinguishes
   * the two, and only the second is worth putting a banner on this page for.
   */
  const { data: publicWebDiagnostics } = useQuery({
    queryKey: PUBLIC_WEB_DIAGNOSTICS_QUERY_KEY,
    queryFn: queryPublicWebDiagnostics,
    staleTime: 30_000,
    enabled: runtimeHealthEnabled,
  });

  // Owned here (like runtimeHealth) and handed to BOTH the status pill and the
  // launch action, so the two can never disagree about whether the app's public
  // address is serving yet. Read through optionals because this must run before
  // the loading/error early-returns below — hooks can't be conditional.
  const urlAvailability = useAppUrlAvailability({
    appUrn,
    status: privateRecord?.app?.status,
    noGui: (privateRecord?.info ?? listingInfo)?.no_gui,
    exposureMode: privateRecord?.app?.exposureMode,
  });

  const appMedia = useAppMedia(appUrn, listingVisible);

  const { userSettings } = useAppContext();

  if (listing.isLoading) {
    return <AppDetailsSkeleton />;
  }

  if (isGrantDenied(listing.error)) {
    const refusedName = listing.error.intlParams?.app;
    return (
      <div className="mx-auto max-w-2xl px-4 py-16 text-center">
        <h1 className="text-2xl font-medium">{refusedName || t('APP_ACTION_GRANT_DENIED', { action: 'view' })}</h1>
        {refusedName ? <p className="mt-2 text-muted-foreground">{t('APP_ACTION_GRANT_DENIED', { action: 'view', app: refusedName })}</p> : null}
      </div>
    );
  }

  if (listing.isError || !listingInfo) {
    return (
      <div className="mx-auto max-w-2xl px-4 py-16 text-center">
        <h1 className="text-2xl font-medium">{t('APP_ERROR_APP_NOT_FOUND', { id: appUrn })}</h1>
        <p className="mt-2 text-muted-foreground">{t('APP_DETAILS_LOAD_FAILED')}</p>
      </div>
    );
  }

  const info = privateRecord?.info ?? listingInfo;
  const app = privateRecord?.app;
  const metadata = privateRecord?.metadata;
  const updateState = info ? appUpdateState(app, info, metadata) : null;
  const appDataHostPath = privateRecord?.appDataHostPath;
  const logoUrn = info?.urn ?? appUrn;
  const logoUrl = metadata?.iconUrl ?? listing.data?.iconUrl ?? getMarketplaceAppImageUrl(logoUrn);
  const primaryCategory = info?.categories?.[0];
  const headerStats = [
    {
      key: 'rating',
      value: (
        <span className="flex items-center gap-1.5">
          <span className="text-sm font-medium">0.0</span>
          <Star className="h-3.5 w-3.5 fill-yellow-500 text-yellow-500" />
        </span>
      ),
      label: t('APP_DETAILS_ZERO_RATINGS'),
    },
    ...(primaryCategory
      ? [
          {
            key: 'category',
            value: <span>{getCategoryLabel(t, primaryCategory)}</span>,
            label: t('APP_DETAILS_CATEGORIES_TITLE'),
          },
        ]
      : []),
    {
      key: 'size',
      value: (
        <span className="flex items-center gap-1">
          <HardDrive className="h-3.5 w-3.5 text-muted-foreground" />
          <span>
            {imageSize.isLoading ? t('APP_DETAILS_CALCULATING') : imageSize.data?.formatted ? `~${imageSize.data.formatted}` : t('COMMON_UNKNOWN')}
          </span>
        </span>
      ),
      label: t('APP_DETAILS_DOWNLOAD_SIZE'),
    },
  ];

  return (
    <div className="mx-auto max-w-6xl space-y-4 px-0 pb-20 sm:space-y-8">
      <AppRuntimeDegradedBanner runtimeHealth={runtimeHealth.data} />
      <CustomDomainRestartBanner
        apps={(publicWebDiagnostics?.apps ?? []).filter((entry) => entry.appUrn === info.urn)}
        namesByUrn={{ [info.urn]: info.name }}
      />
      <AppDataTwoPlacesNotice
        info={info}
        app={app}
        dataInTwoPlaces={privateRecord?.dataInTwoPlaces}
        appDataHostPath={appDataHostPath}
        maySwitch={may('restore')}
      />
      {privateRecord?.signedByCompanion === false && (
        <Alert variant="warning" data-testid="app-not-signed-notice">
          <AlertIcon>
            <ShieldAlert strokeWidth={2} />
          </AlertIcon>
          <div>
            <AlertHeading>{t('APP_NOT_SIGNED_TITLE')}</AlertHeading>
            <AlertDescription>{t('APP_NOT_SIGNED_DESCRIPTION')}</AlertDescription>
          </div>
        </Alert>
      )}
      <Card className="overflow-hidden border-border/60 bg-card/80 shadow-sm">
        <CardContent className="space-y-4 p-3 sm:space-y-6 sm:p-6">
          <div className="space-y-4 sm:space-y-6">
            <div className="grid grid-cols-[auto_minmax(0,1fr)] items-start gap-x-3 gap-y-4 sm:flex sm:gap-6">
              <img
                src={logoUrl}
                alt={info?.name}
                className="col-start-1 row-start-1 h-24 w-24 shrink-0 rounded-md object-cover bg-white/10 shadow-lg sm:h-28 sm:w-28 md:h-32 md:w-32"
                onError={(e) => {
                  e.currentTarget.src = '/app-not-found.jpg';
                }}
              />
              {/* On a phone the price sits on the icon row, top right. A long name used to
                  wrap this chip onto the next line, under the author. */}
              {paidSurfacesVisible() && (
                <span
                  data-testid="app-price-badge"
                  className="col-start-2 row-start-1 justify-self-end rounded-md bg-emerald-500 px-3 py-1.5 text-sm font-medium   text-emerald-950 shadow-sm sm:hidden"
                >
                  {t('APP_PRICE_FREE')}
                </span>
              )}

              <div className="col-span-2 min-w-0 space-y-3 sm:flex-1 sm:space-y-4">
                {/* Beside the title from sm up, so a long Memory badge ("Memory connected by
                    someone else") keeps its column instead of wrapping under the title at 985px. */}
                <div className="flex flex-wrap items-start justify-between gap-3 sm:flex-nowrap">
                  <div className="min-w-0 space-y-2">
                    <h1 className="break-words text-2xl font-medium tracking-tight sm:text-4xl">{info?.name}</h1>
                    {info?.author ? <p className="text-base font-medium text-emerald-800 dark:text-emerald-400 sm:text-lg">{info.author}</p> : null}
                  </div>
                  <div className="flex shrink-0 flex-col items-end gap-2">
                    {paidSurfacesVisible() && (
                      <span
                        data-testid="app-price-badge"
                        className="hidden rounded-md bg-emerald-500 px-3 py-1.5 text-sm font-medium   text-emerald-950 shadow-sm sm:inline-flex"
                      >
                        {t('APP_PRICE_FREE')}
                      </span>
                    )}
                    <MemoryStatusBadge appUrn={appUrn} />
                    <AppReadinessBadge readiness={runtimeHealth.data?.readiness} />
                  </div>
                </div>

                <div data-testid="app-header-stats" className="flex flex-wrap items-center gap-2 text-sm text-muted-foreground">
                  {recordLoading ? (
                    <Skeleton data-testid="app-version-skeleton" className="h-4 w-16" />
                  ) : info.version && !recordUnread ? (
                    <span data-testid="app-version" title={t('COMMON_VERSION')} className="max-w-48 truncate text-xs">
                      {versionLabel(info.version)}
                    </span>
                  ) : null}
                  {!recordLoading && updateState ? <AppUpdateTag state={updateState} /> : null}
                  {headerStats.map((stat) => (
                    <AppHeaderStat key={stat.key} value={stat.value} label={stat.label} />
                  ))}
                </div>

                {info.short_desc && <p className="max-w-4xl text-sm leading-6 text-foreground/85 sm:text-base">{info.short_desc}</p>}
              </div>
            </div>

            <div data-testid="app-header-actions-row" className="flex flex-col gap-3 md:flex-row md:items-start md:justify-between">
              {app ? (
                <AppStatus
                  status={app.status}
                  runtimeHealth={runtimeHealth.data}
                  publicUrl={{ propagating: urlAvailability.state === 'propagating', detail: urlAvailability.statusMessage }}
                  variant="pill"
                />
              ) : null}
              <div className="min-w-0 md:flex-1">
                {recordLoading ? (
                  // Where the install button sits, as in the page's skeleton above.
                  <div className="flex min-[1280px]:justify-end">
                    <Skeleton data-testid="app-actions-skeleton" className="h-12 w-full rounded-md sm:w-44" />
                  </div>
                ) : recordUnread ? (
                  <div data-testid="app-record-unread" className="flex flex-col items-start gap-2 min-[1280px]:items-end">
                    <p className="text-sm text-muted-foreground">{t('CUSTOM_APP_LOAD_FAILED_SUBTITLE')}</p>
                    <Button type="button" variant="outline" size="sm" onClick={() => getApp.refetch()}>
                      {t('COMMON_RETRY')}
                    </Button>
                  </div>
                ) : (
                  <AppActions
                    app={app}
                    metadata={metadata}
                    info={info}
                    appDataHostPath={appDataHostPath}
                    failure={privateRecord?.failure}
                    localDomain={userSettings.localDomain}
                    sslPort={userSettings.sslPort}
                    runtimeHealth={runtimeHealth.data}
                    urlAvailability={urlAvailability}
                    layout="hero"
                    allowedActions={allowedActions}
                    accessRole={fromAddedStore ? access.role : fetchedRecord?.access?.role}
                  />
                )}
              </div>
            </div>
          </div>
        </CardContent>
      </Card>

      <AppMediaGallery
        appName={info?.name ?? appUrn}
        screenshots={appMedia.data?.screenshots ?? []}
        demoVideoUrl={appMedia.data?.demoVideoUrl ?? null}
        isLoading={appMedia.isLoading}
      />

      <AppAccessPoints app={app} info={info} publicAddressRefusal={urlAvailability.publicAddressRefusal} />

      <AppReadinessChecksCard readiness={runtimeHealth.data?.readiness} />

      <McpAccessCard app={app} info={info} mcpRuntime={privateRecord?.mcpRuntime ?? null} />

      {app ? <AppLinksCard appUrn={appUrn} /> : null}

      {app && may('backup') ? <AppBackupsCard appUrn={appUrn} appName={info.name} status={app.status} /> : null}

      {/* Main Content - two-column portal layout */}
      <AppDetailsTabs
        info={info}
        app={app}
        metadata={metadata}
        imageSizeFormatted={imageSize.data?.formatted ?? null}
        imageSizeLoading={imageSize.isLoading}
      />
    </div>
  );
};
