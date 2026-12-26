import type { GetAppDto, MyAppsDto } from '@/api-client';
import {
  getAppQueryKey,
  getInstalledAppsQueryKey,
  appContextQueryKey,
  getCustomDomainsQueryKey,
  getServeStatusQueryKey,
  getUpdatesAvailableQueryKey,
} from '@/api-client/@tanstack/react-query.gen';
import { tailscaleStatusQueryKey } from '@/lib/api-routes/named-status-routes';
import { PUBLIC_WEB_DIAGNOSTICS_QUERY_KEY } from '@/lib/cloudflare-api';
import { getInstalledAppUrnsQueryKey } from '@/lib/installed-app-urns-query';
import type { AppServiceFailure, DataProgress, HostPortMove, UpdatePhase } from '@ci-hub/common/schemas';
import type { AppUrn } from '@ci-hub/common/types';
import type { QueryClient } from '@tanstack/react-query';
import { installQueueQueryKey, type InstallQueueState } from './install-queue';
import { CI_MEMORY_APP_NAME } from './memory-provider';
import { MEMORY_STATUS_QUERY_PREFIX } from './use-memory-connection';
import { updateInstallationProgress } from './use-installation-progress';
import { setUpdatePhase } from './use-update-phase';
import { setDataProgress } from './use-data-progress';

// Reserved app-directory name of Companion Memory (shared with the provider gate).
// When ci-memory itself changes lifecycle state, every consumer app's
// memory-connection status can flip (installing→ready, running→offline, …) — but
// those queries are keyed by the CONSUMER's urn, so ci-memory's own SSE event
// never touches them on its own.

type LiveCommand = NonNullable<GetAppDto['operation']>['command'];

export type AppInstallErrorCache = {
  message: string;
  ts: number;
  errorCode?: string;
  errorDetail?: string;
  settingsPath?: string;
  serviceFailure?: AppServiceFailure;
};

export type AppSsePayload = {
  event: string;
  /** `hub_hello` only: the running Hub's version. */
  version?: string;
  /** `hub_hello` only: the running image's build stamp, when the image carries one. */
  buildVersion?: string;
  /** `hub_hello` only: the newer version that did not work on this Hub, when there is one. */
  failedUpdate?: string;
  /** `hub_hello` only: whether this Hub is downloading or installing an update that somebody asked for. */
  updateUnderWay?: boolean;
  appUrn?: string;
  appStatus?: string;
  error?: string;
  errorCode?: string;
  errorDetail?: string;
  settingsPath?: string;
  /** A failed install, start or restart only, when its containers did not come up: which service and why. */
  serviceFailure?: AppServiceFailure;
  /** `public_domain_changed` only: the hostname CI-Cloud serves the app at now. */
  hostname?: string;
  /** `operation_change` only: the lifecycle command the Hub has under way for the app, `null` for none. */
  operation?: string | null;
  /** `tailscale_serve_permission` only: whether tailscaled now refuses the Hub's Tailscale Serve changes. */
  denied?: boolean;
  /** Identifier for a non-fatal caveat on an otherwise-successful op; the client maps it to a warning toast. */
  warningCode?: string;
  /** Optional detail for the caveat (e.g. the host path of an uninstall remnant) used to render an actionable message. */
  warningDetail?: string;
  /** A start, restart or install outcome, or `host_port_moved`: the host port the app could not have and the one it is on now. */
  movedHostPort?: HostPortMove;
  /** A failed update only: whether the app is back on the version it had. Left out when the Hub doesn't know. */
  rolledBack?: boolean;
  progress?: number;
  /** Install ticks only, once Docker has reported layer sizes: the image download so far. */
  downloadedBytes?: number;
  totalBytes?: number;
  /** The `status_change` of an update, start or restart only: the step it is in. */
  updatePhase?: UpdatePhase;
  /** A backup or restore under way, alone or within an update: its step and how far it has got. */
  dataProgress?: DataProgress;
  active?: InstallQueueState['active'];
  queued?: InstallQueueState['queued'];
};

const LIFECYCLE_INVALIDATE_EVENTS = new Set([
  'install_success',
  'install_error',
  'start_success',
  'start_error',
  'start_cancelled',
  'stop_success',
  'stop_error',
  'restart_success',
  'restart_error',
  'restart_cancelled',
  'update_success',
  'update_error',
  'update_cancelled',
  'reset_success',
  'reset_error',
  'uninstall_success',
  'uninstall_error',
  'backup_success',
  'backup_error',
  'restore_success',
  'restore_error',
  'generate_env_success',
  'generate_env_error',
  // Carries no appStatus — only the row's pendingRestart flag changed, so the
  // refetch below is the whole point of the event.
  'custom_domain_changed',
  // The row's public domain moved, so every URL the app page shows is stale.
  'public_domain_changed',
  // Carries no appStatus. A tab that was away still shows the old port until it refetches.
  'host_port_moved',
]);

const TERMINAL_PROGRESS_STATUSES = new Set(['running', 'missing', 'install_failed']);

/** The app is up, gone, or being worked on again, so the last failure no longer describes it. */
const APP_STATUSES_ENDING_A_FAILURE = new Set([
  'running',
  'missing',
  'installing',
  'uninstalling',
  'starting',
  'restarting',
  'stopping',
  'updating',
  'resetting',
  'restoring',
]);

/** Lifecycle states where a transient Docker `stopped` snapshot must not clobber UI. */
const TRANSITIONAL_APP_STATUSES = new Set([
  'installing',
  'uninstalling',
  'stopping',
  'starting',
  'updating',
  'resetting',
  'restarting',
  'backing_up',
  'restoring',
]);

function shouldApplyGenericStatusChange(currentStatus: string | undefined, nextStatus: string): boolean {
  if (!currentStatus || currentStatus === nextStatus) {
    return true;
  }

  if (TRANSITIONAL_APP_STATUSES.has(currentStatus) && (nextStatus === 'stopped' || nextStatus === 'missing')) {
    return false;
  }

  return true;
}

function runtimeHealthQueryKey(appUrn: string) {
  return ['app-runtime-health', appUrn];
}

const APP_HUB_ACCESS_QUERY_PREFIX = 'app-hub-access';

/** The app's Hub access panel in its settings (hub-access.tsx): its app key and identity verification. */
export const appHubAccessQueryKey = (appUrn: string) => [APP_HUB_ACCESS_QUERY_PREFIX, appUrn];

/**
 * Refetch every app record after the Hub comes back. What a restart changed was announced while no
 * browser was connected. No app query polls, so an open page kept what it had read before (#2286).
 */
export function invalidateAppRecords(queryClient: QueryClient) {
  void queryClient.invalidateQueries({ queryKey: getInstalledAppsQueryKey() });
  void queryClient.invalidateQueries({ queryKey: getInstalledAppUrnsQueryKey() });
  void queryClient.invalidateQueries({ queryKey: [{ _id: 'getApp' }] });
  // A listing read that failed while the Hub was away holds the page on "not found" with its record query off.
  void queryClient.invalidateQueries({ queryKey: ['app-listing'], predicate: (query) => query.state.status === 'error' });
  // A restart that finished while the stream was down gave its app new Hub access material (#2540).
  void queryClient.invalidateQueries({ queryKey: [APP_HUB_ACCESS_QUERY_PREFIX] });
}

/** Refetch the update count behind the badge and Home's "Update all". */
export function invalidateUpdatesAvailable(queryClient: QueryClient) {
  void queryClient.invalidateQueries({ queryKey: getUpdatesAvailableQueryKey() });
}

/**
 * Refetch everything that describes one app. Also the canonical way to unwind an optimistic install
 * write: `onMutate` forces the app to `installing` in several caches at once, and a request that
 * fails before the backend starts work emits no SSE event and none of these queries poll — so
 * without this they keep spinning on a status that will never arrive.
 */
export function invalidateAppQueries(queryClient: QueryClient, appUrn: string) {
  void queryClient.invalidateQueries({ queryKey: getInstalledAppsQueryKey() });
  void queryClient.invalidateQueries({ queryKey: getInstalledAppUrnsQueryKey() });
  void queryClient.invalidateQueries({ queryKey: getAppQueryKey({ path: { urn: appUrn } }) });
  void queryClient.invalidateQueries({ queryKey: appContextQueryKey() });
  /*
   * The Public Web report is the only thing that knows a bound custom domain is
   * dark, and a restart is exactly what clears that. Leaving it out is what let the
   * banner keep asking for a restart that had already happened — and, on the way in,
   * kept it silent for 30s after `custom_domain_changed` raised the flag.
   */
  void queryClient.invalidateQueries({ queryKey: PUBLIC_WEB_DIAGNOSTICS_QUERY_KEY });
  /*
   * The degraded banner, the "Needs attention" pill and Force Stop read runtime health, which polls
   * only every 15 s. Asked again on every lifecycle event, they follow a stop, start or restart at
   * once instead of showing the previous run's verdict for up to a poll.
   */
  void queryClient.invalidateQueries({ queryKey: runtimeHealthQueryKey(appUrn) });
  /*
   * Rotate in the Hub access panel restarts the app. The restart is what gives it a new key and
   * identity secret. The panel read them while the app was still restarting and kept "not
   * provisioned" until Settings was opened again (#2540). The same goes for an MCP access answer.
   */
  void queryClient.invalidateQueries({ queryKey: appHubAccessQueryKey(appUrn) });
}

function setCachedAppStatus(
  queryClient: QueryClient,
  appUrn: string,
  appStatus?: string,
  options?: { allowDowngradeFromTransitional?: boolean },
): 'applied' | 'rejected' | 'no-cache' {
  if (!appStatus) {
    return 'no-cache';
  }

  let outcome: 'applied' | 'rejected' | 'no-cache' = 'no-cache';

  queryClient.setQueryData(getAppQueryKey({ path: { urn: appUrn } }), (current: GetAppDto | undefined) => {
    if (!current?.app) {
      return current;
    }

    const allowDowngrade = options?.allowDowngradeFromTransitional ?? false;
    if (!allowDowngrade && !shouldApplyGenericStatusChange(current.app.status, appStatus)) {
      outcome = 'rejected';
      return current;
    }

    outcome = 'applied';
    return {
      ...current,
      app: {
        ...current.app,
        status: appStatus,
      },
    };
  });

  return outcome;
}

function clearUninstalledAppCaches(queryClient: QueryClient, appUrn: string) {
  queryClient.setQueryData(getAppQueryKey({ path: { urn: appUrn } }), (current: GetAppDto | undefined) => {
    if (!current) {
      return current;
    }

    return {
      ...current,
      app: null,
    };
  });
  void queryClient.cancelQueries({ queryKey: runtimeHealthQueryKey(appUrn) });
  queryClient.removeQueries({ queryKey: runtimeHealthQueryKey(appUrn) });
}

function updateInstallErrorCache(
  queryClient: QueryClient,
  appUrn: string,
  payload: Pick<AppSsePayload, 'error' | 'errorCode' | 'errorDetail' | 'settingsPath'>,
  appStatus?: string,
) {
  if (!appUrn) return;

  if (appStatus === 'install_failed' && payload.error) {
    queryClient.setQueryData<AppInstallErrorCache>(['app-install-error', appUrn], {
      message: payload.error,
      ts: Date.now(),
      errorCode: payload.errorCode,
      errorDetail: payload.errorDetail,
      settingsPath: payload.settingsPath,
    });
    return;
  }

  queryClient.setQueryData(['app-install-error', appUrn], null);
}

/**
 * The name the app page shows for an app, from the app or installed-apps queries already in the cache,
 * for a toast about it. `fallback` (the id in its URN) when neither has it.
 */
export function cachedAppName(queryClient: Pick<QueryClient, 'getQueryData'>, appUrn: string, fallback: string): string {
  const fromApp = queryClient.getQueryData<GetAppDto>(getAppQueryKey({ path: { urn: appUrn } }))?.info?.name;
  if (fromApp) {
    return fromApp;
  }
  const installed = queryClient.getQueryData<MyAppsDto>(getInstalledAppsQueryKey())?.installed;
  return installed?.find((entry) => entry.info?.urn === appUrn)?.info?.name || fallback;
}

/**
 * Apply targeted React Query cache updates for app-topic SSE events.
 * Progress-only install ticks do not invalidate queries.
 */
export function handleAppSseEvent(queryClient: QueryClient, data: AppSsePayload) {
  const { event, appUrn, appStatus, error, errorCode, errorDetail, settingsPath, serviceFailure } = data;
  const progress = data.progress;

  if (event === 'install_queue') {
    queryClient.setQueryData(installQueueQueryKey, {
      active: data.active ?? null,
      queued: data.queued ?? [],
    });
    return;
  }

  // tailscaled started or stopped refusing the Hub's Tailscale Serve changes. Settings → Network
  // and every Private VPN access card read that from the Tailscale status, and once a publish goes
  // through the served ports change too. The top of an app page gives up polling after five minutes,
  // usually before anyone has fixed the operator, so its verdict is asked for again here.
  if (event === 'tailscale_serve_permission') {
    void queryClient.invalidateQueries({ queryKey: tailscaleStatusQueryKey() });
    void queryClient.invalidateQueries({ queryKey: getServeStatusQueryKey() });
    void queryClient.invalidateQueries({ predicate: (query) => (query.queryKey[0] as { _id?: string } | undefined)?._id === 'checkAvailability' });
    return;
  }

  if (!appUrn) {
    return;
  }

  const urn = appUrn as AppUrn;

  // If Companion Memory itself changed lifecycle, nudge every consumer's memory
  // status (keyed by the consumer's urn, so the provider's own event misses them).
  // Skip pure install-progress ticks — the status is stably "starting" throughout,
  // so refetching on each tick would be wasted work.
  if (appUrn.split(':')[0] === CI_MEMORY_APP_NAME) {
    const isInstallProgressTick = event === 'status_change' && appStatus === 'installing' && typeof progress === 'number';
    if (!isInstallProgressTick) {
      void queryClient.invalidateQueries({ queryKey: [MEMORY_STATUS_QUERY_PREFIX] });
    }
  }

  if (event === 'install_error' && error) {
    setCachedAppStatus(queryClient, appUrn, appStatus);
    queryClient.setQueryData<AppInstallErrorCache>(['app-install-error', urn], {
      message: error,
      ts: Date.now(),
      errorCode,
      errorDetail,
      settingsPath,
      serviceFailure,
    });
    updateInstallationProgress(urn, null);
    invalidateAppQueries(queryClient, appUrn);
    return;
  }

  if (event === 'install_success') {
    setCachedAppStatus(queryClient, appUrn, appStatus);
    queryClient.setQueryData(['app-install-error', urn], null);
    updateInstallationProgress(urn, null);
    invalidateAppQueries(queryClient, appUrn);
    return;
  }

  if (event === 'uninstall_success') {
    queryClient.setQueryData(['app-install-error', urn], null);
    updateInstallationProgress(urn, null);
    clearUninstalledAppCaches(queryClient, appUrn);
    invalidateAppQueries(queryClient, appUrn);
    return;
  }

  // A cancelled install removes the partial app record — treat it like an uninstall so the UI
  // returns to the not-installed (store) state instead of leaving a stale "installing" card.
  if (event === 'install_cancelled') {
    queryClient.setQueryData(['app-install-error', urn], null);
    updateInstallationProgress(urn, null);
    clearUninstalledAppCaches(queryClient, appUrn);
    invalidateAppQueries(queryClient, appUrn);
    return;
  }

  // The app's ignored update was set or cleared, here or in another tab or through the MCP tool. Its
  // buttons and the update count behind Home's "Update all" both change (#2376).
  if (event === 'ignored_version_changed') {
    invalidateUpdatesAvailable(queryClient);
    invalidateAppQueries(queryClient, appUrn);
    return;
  }

  // An install began or ended its checks, which run before the app has a row. Every open page of the
  // app follows it at once, not only the one that clicked; the read that follows brings the rest.
  if (event === 'operation_change') {
    const { operation } = data;
    queryClient.setQueryData(getAppQueryKey({ path: { urn: appUrn } }), (current: GetAppDto | undefined) =>
      current ? { ...current, operation: operation ? { command: operation as LiveCommand } : undefined } : current,
    );
    invalidateAppQueries(queryClient, appUrn);
    return;
  }

  if (LIFECYCLE_INVALIDATE_EVENTS.has(event)) {
    if (/^(update|start|restart)_/.test(event)) {
      setUpdatePhase(urn, null);
    }
    // A backup, restore or update that ended: the next one must not open on this one's last figure.
    setDataProgress(urn, null);
    setCachedAppStatus(queryClient, appUrn, appStatus, { allowDowngradeFromTransitional: true });
    // A `start_success`/`restart_success` (etc.) landing the app on `running` proves any earlier
    // install failure is stale — the same rule the `status_change` branch below already applies.
    // Without this, a launch that fixes a prior install error left the banner stuck forever: those
    // *_success events never flow through the `status_change` branch, so line ~296's clear never ran.
    if (appStatus === 'running') {
      queryClient.setQueryData(['app-install-error', urn], null);
    }
    // A start or restart whose containers did not come up says so where a failed install does.
    if ((event === 'start_error' || event === 'restart_error') && error && serviceFailure) {
      queryClient.setQueryData<AppInstallErrorCache>(['app-install-error', urn], { message: error, ts: Date.now(), errorDetail, serviceFailure });
    }
    // The picker's disabled options and its held-elsewhere note come from the domain listing, not the app row.
    if (event === 'custom_domain_changed') {
      void queryClient.invalidateQueries({ queryKey: getCustomDomainsQueryKey() });
    }
    invalidateAppQueries(queryClient, appUrn);
    return;
  }

  if (event !== 'status_change') {
    return;
  }

  // The step of an update, start or restart: the app page shows it and whether the command can still be cancelled.
  if (appStatus && data.updatePhase) {
    setCachedAppStatus(queryClient, appUrn, appStatus);
    setUpdatePhase(urn, data.updatePhase);
    setDataProgress(urn, data.dataProgress ?? null);
    return;
  }

  // A figure every couple of seconds: nothing else about the app has changed, so nothing is refetched.
  if ((appStatus === 'backing_up' || appStatus === 'restoring') && data.dataProgress) {
    setCachedAppStatus(queryClient, appUrn, appStatus);
    setDataProgress(urn, data.dataProgress);
    return;
  }

  if (appStatus === 'installing' && typeof progress === 'number') {
    setCachedAppStatus(queryClient, appUrn, appStatus);
    const { downloadedBytes, totalBytes } = data;
    updateInstallationProgress(urn, typeof totalBytes === 'number' ? { percent: progress, downloadedBytes, totalBytes } : { percent: progress });
    return;
  }

  if (appStatus === 'installing' && progress === undefined) {
    setCachedAppStatus(queryClient, appUrn, appStatus);
    updateInstallErrorCache(queryClient, appUrn, { error, errorCode, errorDetail, settingsPath }, appStatus);
    void queryClient.invalidateQueries({ queryKey: installQueueQueryKey });
    invalidateAppQueries(queryClient, appUrn);
    return;
  }

  if (appStatus && TERMINAL_PROGRESS_STATUSES.has(appStatus)) {
    updateInstallationProgress(urn, null);
  }

  // Any other status, `updating` included: a step-less `updating` is a new update starting, and a step
  // left from one whose end this tab missed would otherwise show (and gate Cancel) until its first step.
  if (appStatus) {
    setUpdatePhase(urn, null);
    setDataProgress(urn, null);
  }

  if (appStatus === 'install_failed' && error) {
    queryClient.setQueryData<AppInstallErrorCache>(['app-install-error', urn], {
      message: error,
      ts: Date.now(),
      errorCode,
      errorDetail,
      settingsPath,
    });
  } else if (appStatus && APP_STATUSES_ENDING_A_FAILURE.has(appStatus)) {
    queryClient.setQueryData(['app-install-error', urn], null);
  }

  if (appStatus) {
    const outcome = setCachedAppStatus(queryClient, appUrn, appStatus);
    if (outcome !== 'rejected') {
      invalidateAppQueries(queryClient, appUrn);
    }
  }
}
