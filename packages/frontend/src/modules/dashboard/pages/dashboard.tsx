import { systemLoadOptions, getInstalledAppsOptions } from '@/api-client/@tanstack/react-query.gen';
import {
  customDomainAwaitingRestart,
  PUBLIC_WEB_DIAGNOSTICS_QUERY_KEY,
  queryPublicWebDiagnostics,
  type PublicWebDiagnosticsApp,
} from '@/lib/cloudflare-api';
import { CustomDomainRestartBanner } from '@/modules/app/components/custom-domain-restart-banner';
import { Cpu, HardDrive, MemoryStick, RotateCw } from 'lucide-react';
import { useQuery } from '@tanstack/react-query';
import { useEffect, useMemo } from 'react';
import { toast } from 'sonner';
import { useTranslation } from 'react-i18next';
import { useLocation, useNavigate, useSearchParams } from 'react-router';
import { useAppContext } from '@/context/app-context';
import { BatchActionsMenu } from '../components/batch-actions-menu';
import { CompactSystemStat } from '../components/compact-system-stat';
import { HorizontalAppList } from '../components/horizontal-app-list';
import { ActivityCard } from '../components/activity-card';
import { PoolSetupCard } from '../components/pool-setup-card';
import { QueuedInstallsIndicator } from '../components/queued-installs-indicator';
import { useInstallQueue } from '@/modules/app/helpers/use-install-queue';
import { memoryConnectResultApp, memoryConnectResultToast, memoryConnectResultToastKey } from '@/modules/app/helpers/memory-provider';
import { LoadingSpinner } from '@/components/ui/LoadingSpinner/loading-spinner';
import { Button } from '@/components/ui/Button';
import { diskStatCopy } from './disk-stat';

type DashboardLocationState = {
  showBackgroundInstallToast?: boolean;
};

/** Stable identity for "no report yet", so the memos below actually memoize. */
const NO_DIAGNOSTICS: PublicWebDiagnosticsApp[] = [];

export default () => {
  const { t } = useTranslation();
  const location = useLocation();
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();

  useEffect(() => {
    const state = location.state as DashboardLocationState | null;
    if (!state?.showBackgroundInstallToast) return;

    toast.info(t('DASHBOARD_SETUP_RUNNING_BACKGROUND'), { duration: 8000 });

    navigate({ pathname: location.pathname, search: location.search, hash: location.hash }, { replace: true, state: null });
  }, [location.hash, location.pathname, location.search, location.state, navigate, t]);

  const {
    data: systemData,
    dataUpdatedAt: systemUpdatedAt,
    isPending: systemPending,
    isError: systemError,
    refetch: refetchSystem,
  } = useQuery({
    ...systemLoadOptions(),
    refetchInterval: 3000,
    staleTime: 30_000,
  });

  const {
    data: appsData,
    dataUpdatedAt: appsUpdatedAt,
    isPending: appsPending,
    isError: appsError,
    refetch: refetchApps,
  } = useQuery({
    ...getInstalledAppsOptions(),
    staleTime: 30_000,
  });

  const { data: installQueue, isLoading: installQueueLoading } = useInstallQueue();
  const { updatesAvailable } = useAppContext();

  // What each batch action would act on, so the menu can say "nothing to stop" instead of running an empty sweep.
  const installedApps = appsData?.installed ?? [];
  const runningCount = installedApps.filter(({ app }) => app.status === 'running').length;
  const stoppedCount = installedApps.filter(({ app }) => app.status === 'stopped').length;

  // Surface the outcome of a memory-connect attempt that bounced back here (the
  // Hub's memory-connect start/callback redirect to `/?memoryConnect=…`, preserved
  // across the root redirect). Toast once with a stable id (idempotent under
  // StrictMode's double-invoke), then strip the marker so a refresh doesn't repeat it.
  // A `busy` result names its app, so it waits for the installed list to say what that app is called.
  useEffect(() => {
    const marker = searchParams.get('memoryConnect');
    if (!memoryConnectResultToastKey(marker)) return;
    if (memoryConnectResultApp(marker, searchParams.get('app')) && appsPending) return;

    const result = memoryConnectResultToast(marker, searchParams.get('app'), installedApps);
    if (result) {
      toast.error(t(result.key, result.params ?? {}), { id: 'memory-connect-result' });
    }

    const next = new URLSearchParams(searchParams);
    next.delete('memoryConnect');
    if (marker === 'busy') next.delete('app');
    setSearchParams(next, { replace: true });
  }, [appsPending, installedApps, searchParams, setSearchParams, t]);

  // A refused browser handoff lands here at `/?handoff=failed`: the Hub app opened this browser to
  // sign it in and continue somewhere, and the Hub would not sign it in. Without this the click
  // just looked like it went to the Hub's main page. Same once-and-strip pattern as above.
  useEffect(() => {
    if (searchParams.get('handoff') !== 'failed') return;

    toast.error(t('BROWSER_HANDOFF_FAILED_TOAST'), { id: 'browser-handoff-result' });

    const next = new URLSearchParams(searchParams);
    next.delete('handoff');
    setSearchParams(next, { replace: true });
  }, [searchParams, setSearchParams, t]);

  /*
   * The installed-apps payload carries `pendingRestart`, which is enough for the
   * per-app badge. It cannot say WHY, and only one reason is worth interrupting an
   * operator over — a bound custom domain that is dark. That verdict is the Hub's
   * to make, so it is read from the diagnostics report rather than guessed at here.
   *
   * A failure is not surfaced: this decorates the page, and an unreachable report
   * should leave the dashboard exactly as it was rather than raise an error over
   * something nobody asked for.
   */
  const { data: publicWebDiagnostics } = useQuery({
    queryKey: PUBLIC_WEB_DIAGNOSTICS_QUERY_KEY,
    queryFn: queryPublicWebDiagnostics,
    staleTime: 30_000,
  });

  // A shared constant, not `?? []` inline: the literal would be a fresh array on
  // every render while the report is absent — which is the whole pending window,
  // and forever on a Hub whose endpoint errors — and the memo below would never hold.
  const diagnosticsApps = publicWebDiagnostics?.apps ?? NO_DIAGNOSTICS;

  const customDomainsAwaitingRestart = useMemo(() => {
    const byUrn: Record<string, string> = {};
    for (const entry of diagnosticsApps) {
      const domain = customDomainAwaitingRestart(entry);
      if (domain) byUrn[entry.appUrn] = domain;
    }
    return byUrn;
  }, [diagnosticsApps]);

  const appNamesByUrn = useMemo(() => {
    const byUrn: Record<string, string> = {};
    for (const installed of appsData?.installed ?? []) {
      if (installed.info?.urn) byUrn[installed.info.urn] = installed.info.name ?? installed.info.urn;
    }
    return byUrn;
  }, [appsData]);

  const statsLoading = systemPending && !systemData;
  const hasMemory = systemData && systemData.memoryTotal > 0 && Number.isFinite(systemData.percentUsedMemory);
  const memoryUsed = systemData?.memoryUsed ?? (hasMemory ? Math.round((systemData.memoryTotal * systemData.percentUsedMemory) / 100) : undefined);

  // A background refresh can fail with a valid snapshot still in the query cache.
  const retry = (label: string, updatedAt: number, refetch: () => void) => (
    <div role="status" className="flex flex-wrap items-center gap-2 py-2 text-sm text-muted-foreground">
      <span>{label}</span>
      {updatedAt > 0 && (
        <time dateTime={new Date(updatedAt).toISOString()}>
          {t('COMMON_UPDATED')} {new Date(updatedAt).toLocaleString()}
        </time>
      )}
      <Button type="button" size="sm" variant="outline" className="gap-ci-icon-gap" onClick={() => refetch()}>
        <RotateCw className="size-ci-icon-size" aria-hidden />
        {t('COMMON_RETRY')}
      </Button>
    </div>
  );

  return (
    <div className="page-scroller-edge-0 relative h-full overflow-y-auto" data-page-scroller="home">
      <div className="flex flex-col gap-ci-section-gap px-1 pt-2 pb-ci-section-gap">
        {systemError && retry(t('DASHBOARD_STATS_FAILED'), systemUpdatedAt, refetchSystem)}
        {statsLoading && (
          <div className="flex min-h-24 items-center justify-center">
            <LoadingSpinner />
          </div>
        )}
        {systemData && (
          <div className="grid grid-cols-3 divide-x divide-hairline rounded-lg border border-hairline bg-card py-ci-panel-padding text-card-foreground shadow-sm">
            <CompactSystemStat
              resource="cpu"
              title={t('DASHBOARD_CPU_TITLE')}
              metric={Number.isFinite(systemData.cpuLoad) ? `${systemData.cpuLoad.toFixed(2)}%` : t('DASHBOARD_UNAVAILABLE')}
              subtitle={systemData.cpuCores ? t('DASHBOARD_CPU_CORES', { count: systemData.cpuCores }) : undefined}
              icon={Cpu}
              progress={systemData.cpuLoad}
            />
            <CompactSystemStat resource="storage" title={t('DASHBOARD_DISK_SPACE_TITLE')} icon={HardDrive} {...diskStatCopy(systemData, t)} />
            <CompactSystemStat
              resource="memory"
              title={t('DASHBOARD_MEMORY_TITLE')}
              metric={hasMemory ? `${systemData.percentUsedMemory}%` : t('DASHBOARD_UNAVAILABLE')}
              subtitle={hasMemory ? t('DASHBOARD_GB_OF', { used: memoryUsed, total: systemData.memoryTotal }) : undefined}
              icon={MemoryStick}
              progress={hasMemory ? systemData.percentUsedMemory : null}
            />
          </div>
        )}

        {/* Hub Pool: an invite while this Hub has no peers, or a prompt when another Hub asked to join. Renders nothing otherwise. */}
        <PoolSetupCard />
        {!appsError && <ActivityCard apps={installedApps} />}

        <div className="min-w-0">
          <QueuedInstallsIndicator queue={installQueue} isLoading={installQueueLoading} />
          <CustomDomainRestartBanner apps={diagnosticsApps} namesByUrn={appNamesByUrn} />
          {appsError && retry(t('DASHBOARD_APPS_FAILED'), appsUpdatedAt, refetchApps)}
          {(!appsError || appsData) && (
            <HorizontalAppList
              apps={installedApps}
              isLoading={appsPending && !appsData}
              customDomainsAwaitingRestart={customDomainsAwaitingRestart}
              actions={
                installedApps.length > 0 && (
                  <BatchActionsMenu runningCount={runningCount} stoppedCount={stoppedCount} updatesAvailable={updatesAvailable} />
                )
              }
            />
          )}
        </div>
      </div>
    </div>
  );
};
