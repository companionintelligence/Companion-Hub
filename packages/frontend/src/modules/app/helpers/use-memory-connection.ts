import { client } from '@/api-client/client.gen';
import { openExternalWithHubSession } from '@/lib/hub-browser-handoff';
import { getTauriInvoke } from '@/lib/helpers/tauri-invoke';
import { isTauriMobileSync } from '@/lib/mobile-connection';
import { returnToAppNext } from '@/lib/return-to-hub-app';
import { isMemoryProviderUrn } from '@/modules/app/helpers/memory-provider';
import { isI18nKey } from '@/lib/format-api-error';
import { TranslatableError } from '@/types/error.types';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { toast } from 'sonner';
import { useTranslation } from 'react-i18next';

/** Coarse ci-memory lifecycle, mirrors the backend MemoryProviderRuntimeStatus. */
export type MemoryProviderStatus = 'ready' | 'starting' | 'offline' | 'absent';

/** Mirrors the backend ConnectBlockedReason. */
export type ConnectBlockedReason =
  | 'memory_absent'
  | 'memory_starting'
  | 'memory_offline'
  | 'hub_not_provisioned'
  | 'hub_unreachable'
  | 'provider_local_only'
  | 'memory_loopback_only'
  | 'memory_hub_computer_only'
  | 'memory_hub_computer_only_tailnet'
  | 'memory_restart_needed'
  | 'memory_address_refused';

/**
 * Why the Connect action is unavailable, as user-facing copy. Without this a
 * blocked Connect button rendered disabled under the generic "what connecting
 * does" tooltip, which explained the feature but never the obstacle.
 */
const BLOCKED_REASON_KEYS: Record<ConnectBlockedReason, string> = {
  memory_absent: 'MEMORY_CONNECT_NOT_INSTALLED',
  memory_starting: 'MEMORY_CONNECT_STARTING_DESC',
  memory_offline: 'MEMORY_CONNECT_OFFLINE_DESC',
  hub_not_provisioned: 'MEMORY_CONNECT_BLOCKED_HUB_NOT_PROVISIONED',
  hub_unreachable: 'MEMORY_CONNECT_BLOCKED_HUB_UNREACHABLE',
  provider_local_only: 'MEMORY_CONNECT_BLOCKED_PROVIDER_LOCAL_ONLY',
  memory_loopback_only: 'MEMORY_CONNECT_BLOCKED_LOOPBACK_ONLY',
  memory_hub_computer_only: 'MEMORY_CONNECT_BLOCKED_HUB_COMPUTER_ONLY',
  memory_hub_computer_only_tailnet: 'MEMORY_CONNECT_BLOCKED_HUB_COMPUTER_ONLY_TAILNET',
  memory_restart_needed: 'MEMORY_CONNECT_BLOCKED_RESTART_NEEDED',
  memory_address_refused: 'MEMORY_CONNECT_BLOCKED_ADDRESS_REFUSED',
};

/**
 * Translation key explaining why connecting is blocked, or null when it isn't.
 * Exported for tests.
 */
export function resolveBlockedReasonKey(reason: ConnectBlockedReason | null | undefined): string | null {
  return reason ? (BLOCKED_REASON_KEYS[reason] ?? null) : null;
}

/**
 * What a failed Disconnect says. The Hub names its own refusals with a translation key: another
 * person's connection runs the app (`MEMORY_CONNECT_DISCONNECT_REFUSED`), CI Memory didn't confirm
 * the revoke, or a 403 from anything else (`SYSTEM_ERROR_FORBIDDEN` and the like). Only the first
 * talks about another person. A failure with no key of its own gets the plain "try again".
 * Exported for tests.
 */
export function disconnectErrorKey(error: unknown): string {
  if (error instanceof TranslatableError && isI18nKey(error.message) && error.message !== 'COMMON_AN_ERROR_OCCURRED') {
    return error.message;
  }

  return 'MEMORY_CONNECT_DISCONNECT_ERROR';
}

/** Mirrors the backend MemoryConnectUiStatus (GET /api/memory-connect/apps/:urn/status). */
export interface MemoryConnectionStatus {
  applicable: boolean;
  /** A ci-memory row exists (installing/stopped included) — else nothing to connect to. */
  memoryInstalled: boolean;
  /** ci-memory is actually running, i.e. a connect can succeed right now. */
  memoryReady: boolean;
  /** Why it isn't ready, so the UI can say "starting" vs "offline". */
  providerStatus: MemoryProviderStatus;
  state: 'unconfigured' | 'connected' | 'skipped' | 'manual';
  /** Absolute public launcher, or null when the public route is unusable. */
  connectUrl: string | null;
  /** Absolute launcher on the Hub's LAN address, or on its own computer's for a page there. Null when this caller can use neither. */
  connectUrlLocal: string | null;
  /** Whether a connect can be started at all right now. */
  connectable: boolean;
  /** Why not, when `connectable` is false. */
  reason: ConnectBlockedReason | null;
  /** ISO instant the key expires (when connected); the Hub auto-rotates before this. */
  keyExpiresAt: string | null;
  /** The app runs with another Hub person's connection; `state` is this person's own. */
  connectedByOther: boolean;
  /** That person's username, an email address, or null when the Hub has none for them. */
  connectedByUsername: string | null;
}

/** Query-key prefix, shared with the SSE cache so ci-memory events can invalidate every consumer's status. */
export const MEMORY_STATUS_QUERY_PREFIX = 'memory-connection-status';
export const memoryStatusQueryKey = (appUrn: string) => [MEMORY_STATUS_QUERY_PREFIX, appUrn];

/**
 * How often to re-read the status, or false when an event will say it changed. Exported for tests.
 *
 * While Companion Memory is actively coming up ('starting': installing / booting / mid-maintenance), poll so the
 * badge + Connect button flip to ready shortly after it does. The status is keyed by THIS app's urn, so ci-memory's
 * own status change doesn't refetch it on its own. The SSE cache also invalidates this on ci-memory lifecycle events
 * (instant); this is the safety net if one is missed. A refused address is lifted by an exposure sync, which no event
 * announces, so that wait polls too, unless the app is connected: there the button doesn't depend on it and every
 * read checks the key with Companion Memory. 'offline' (stopped/failed) and any other 'ready' are settled states:
 * offline to ready is driven by a start event the SSE cache already catches, so polling them would just burn requests.
 */
export function memoryStatusPollMs(status: MemoryConnectionStatus | null | undefined): number | false {
  if (!status?.applicable) {
    return false;
  }

  if (status.providerStatus === 'starting') {
    return 10_000;
  }

  return status.reason === 'memory_address_refused' && status.state !== 'connected' ? 30_000 : false;
}

/** An installed app still holding a live Companion Memory connection. */
export interface MemoryConsumer {
  appUrn: string;
  name: string;
}

export const MEMORY_CONSUMERS_QUERY_KEY = ['memory-connect-consumers'];

/**
 * The installed apps still connected to Companion Memory (GET
 * /api/memory-connect/consumers). Used to warn — and gate a forced confirmation —
 * before uninstalling or resetting the shared provider. `enabled` keeps it from
 * firing except when the dialog for the provider itself is open.
 */
export function useMemoryConsumers(enabled: boolean) {
  return useQuery({
    queryKey: MEMORY_CONSUMERS_QUERY_KEY,
    enabled,
    queryFn: async () => {
      // throwOnError: the generated client resolves (not rejects) on non-2xx by
      // default, which would mask a failed fetch as `data: undefined`.
      const { data } = await client.get({ url: '/api/memory-connect/consumers', throwOnError: true });
      return ((data as { consumers?: MemoryConsumer[] } | undefined)?.consumers ?? []) as MemoryConsumer[];
    },
    staleTime: 15_000,
  });
}

export interface MemoryProviderForceGate {
  /** True when the target app is the memory provider and a forced confirmation is required. */
  requiresForce: boolean;
  /** The connected consumer apps (empty when there are none, or when the list couldn't be fetched). */
  consumers: MemoryConsumer[];
  /** True when the target is the provider but the consumer list couldn't be loaded. */
  unableToVerify: boolean;
  forceConfirmed: boolean;
  setForceConfirmed: (checked: boolean) => void;
  /** Whether the dialog's confirm button should be disabled. */
  submitDisabled: boolean;
}

/**
 * Shared uninstall/reset gating for the Companion Memory provider. Centralizes
 * the logic both destructive dialogs need so they can't drift: detects the
 * provider, fetches its connected consumers while the dialog is open, and drives
 * the forced-confirmation switch.
 *
 * Fails CLOSED: if the target is the provider but the consumer list can't be
 * fetched, `requiresForce`/`unableToVerify` stay true, so the UI still demands an
 * explicit confirmation instead of silently letting a `force:false` submit
 * through (the backend guard is authoritative, but the UI shouldn't look like a
 * safe "no consumers" dialog when it actually doesn't know).
 */
export function useMemoryProviderForceGate(appUrn: string, isOpen: boolean): MemoryProviderForceGate {
  const isProvider = isMemoryProviderUrn(appUrn);
  const consumersQuery = useMemoryConsumers(isOpen && isProvider);
  const consumers = consumersQuery.data ?? [];
  const unableToVerify = isProvider && consumersQuery.isError;
  const requiresForce = isProvider && (consumers.length > 0 || unableToVerify);

  const [forceConfirmed, setForceConfirmed] = useState(false);

  // Re-arm the acknowledgement whenever the dialog (re)opens OR the target app
  // changes, so a prior confirmation can never carry into a different destructive
  // action. `appUrn` is intentionally a re-run trigger even though the body
  // doesn't read it.
  // biome-ignore lint/correctness/useExhaustiveDependencies: appUrn is a deliberate reset trigger, not a value the effect reads.
  useEffect(() => {
    if (isOpen) {
      setForceConfirmed(false);
    }
  }, [isOpen, appUrn]);

  const submitDisabled = (isProvider && consumersQuery.isLoading) || (requiresForce && !forceConfirmed);

  return { requiresForce, consumers, unableToVerify, forceConfirmed, setForceConfirmed, submitDisabled };
}

/**
 * Shared Companion Memory connection state for an app, used by both the
 * app-detail status badge and the Connect/Disconnect action button. Both call
 * this with the same `appUrn`, so they share one react-query cache entry (a
 * single network request). The connect action is a full-page navigation into
 * the Hub launcher (which drives the consent flow); disconnect revokes + clears
 * via the backend.
 */
export function useMemoryConnection(appUrn: string) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();

  const fetchStatus = async () => {
    // throwOnError: the generated client resolves (not rejects) on non-2xx by
    // default, which would mask a failed status fetch as `data: undefined`.
    const { data } = await client.get({ url: `/api/memory-connect/apps/${encodeURIComponent(appUrn)}/status`, throwOnError: true });
    return (data ?? null) as MemoryConnectionStatus | null;
  };

  const query = useQuery({
    queryKey: memoryStatusQueryKey(appUrn),
    queryFn: fetchStatus,
    staleTime: 15_000,
    refetchInterval: (q) => memoryStatusPollMs(q.state.data as MemoryConnectionStatus | null | undefined),
  });

  /**
   * After a Disconnect that got no answer at all, whether the Hub disconnected anyway. The Hub restarts the app
   * inside the request. In a browser on the Hub's own computer that restart can change the host's network, so the
   * browser drops the request (`net::ERR_NETWORK_CHANGED`) while the Hub goes on and disconnects. The status read
   * gets two more tries, since it can be dropped the same way. False when the Hub can't say or is still connected.
   */
  const disconnectedAfterAll = async (): Promise<boolean> => {
    const status = await queryClient
      .fetchQuery({ queryKey: memoryStatusQueryKey(appUrn), queryFn: fetchStatus, staleTime: 0, retry: 2, retryDelay: 1500 })
      .catch(() => null);

    return !!status && status.state !== 'connected';
  };

  const disconnect = useMutation({
    // throwOnError so a non-2xx disconnect rejects into onError instead of
    // silently firing the success toast while the app stays connected.
    mutationFn: () => client.post({ url: `/api/memory-connect/apps/${encodeURIComponent(appUrn)}/disconnect`, throwOnError: true }),
    onSuccess: async () => {
      toast.success(t('MEMORY_CONNECT_DISCONNECTED_TOAST'));
      await queryClient.invalidateQueries({ queryKey: memoryStatusQueryKey(appUrn) });
    },
    onError: async (error) => {
      // A TypeError is fetch's own: no answer came back. The Hub's refusals arrive as a TranslatableError.
      if (error instanceof TypeError && (await disconnectedAfterAll())) {
        toast.success(t('MEMORY_CONNECT_DISCONNECTED_TOAST'));
        return;
      }

      toast.error(t(disconnectErrorKey(error), (error instanceof TranslatableError ? error.intlParams : undefined) ?? {}));
      await queryClient.invalidateQueries({ queryKey: memoryStatusQueryKey(appUrn) });
    },
  });

  const status = query.data ?? null;

  const connect = () => {
    if (!status?.connectable) {
      return;
    }

    // The connect consent round-trip (start → ci-memory consent → callback →
    // finishing interstitial) runs entirely on one Hub origin, the launcher's, and
    // needs an authenticated session there. In the desktop app the webview is
    // served from the bundled LOCAL origin (tauri://localhost) and wrapped by the
    // HubStatus gate, which depends on the Tauri IPC plus a 127.0.0.1 health probe.
    // A `window.location.href` navigation would throw the webview onto the remote
    // origin, where the Tauri IPC is permission-denied and the localhost probe is
    // unreachable — so HubStatus falls back to "Stopped" and the whole flow
    // collapses to the "Hub Not Running" gate. Hand the flow to the system browser
    // instead (the same escape the Open button uses); `next` is omitted so the
    // backend returns to the app's own address, or to its page in the Hub.
    //
    // openExternalWithHubSession first plants the Hub session cookie in that system
    // browser (via a one-time handoff ticket), so the consent round-trip's Hub hops
    // authenticate instead of bouncing to a second Hub login.
    if (getTauriInvoke()) {
      // Desktop needs an ABSOLUTE launcher: the webview is served from
      // tauri://localhost, so a same-origin path would resolve against the
      // bundle, not the Hub. Prefer the public route and fall back to the local
      // one, the Hub's address on this computer or on the LAN, which is what makes
      // connecting work from the desktop app without the tunnel.
      const desktopLauncher = status.connectUrl ?? status.connectUrlLocal;

      if (!desktopLauncher) {
        return;
      }

      // On the phone, end the flow on a Hub page whose button brings this app back (the
      // consent finishes in Chrome, and otherwise left the person on the app's web page there).
      // The desktop keeps the backend's default.
      const returnNext = isTauriMobileSync() ? returnToAppNext(desktopLauncher, appUrn) : null;
      const launcher = returnNext
        ? `${desktopLauncher}${desktopLauncher.includes('?') ? '&' : '?'}next=${encodeURIComponent(returnNext)}`
        : desktopLauncher;

      void openExternalWithHubSession(launcher);

      // The consent completes in that separate browser, so this webview never
      // reloads (unlike the web path's full-page return to `next`). Refetch this
      // app's status the first time the user returns to the desktop window, so the
      // button reflects the new connection (→ "Disconnect"). One-shot `focus`
      // listener: it fires on native window refocus and removes itself. We
      // invalidate (not just mark stale) so the refetch isn't suppressed by
      // staleTime. TanStack's refetchOnWindowFocus is unfit here — it only hooks
      // `visibilitychange`, which a non-occluded desktop window may never emit,
      // and it's gated by staleTime.
      const refetchOnReturn = () => {
        window.removeEventListener('focus', refetchOnReturn);
        void queryClient.invalidateQueries({ queryKey: memoryStatusQueryKey(appUrn) });
      };
      window.addEventListener('focus', refetchOnReturn);
      return;
    }

    // Web: start the flow on the origin this page is ALREADY being served from,
    // via a relative path. The `start` endpoint lives on the Hub itself, so the
    // browser resolves it against the current origin — which is by definition
    // reachable (it just served this page) and already holds the session cookie.
    //
    // Using the backend's absolute `connectUrl` here is what used to throw a user
    // browsing the Hub over the LAN onto the public origin, where their session
    // does not exist and a dead tunnel has nothing to serve. The backend still
    // validates `app` and `next` on arrival, so this shortens the hop without
    // loosening anything.
    const launcher = `/api/memory-connect/start?app=${encodeURIComponent(appUrn)}`;

    window.location.href = `${launcher}&next=${encodeURIComponent(window.location.href)}`;
  };

  return {
    /** True only once the status has loaded and the app is a memory consumer. */
    applicable: !query.isLoading && !!status?.applicable,
    isLoading: query.isLoading,
    connected: status?.state === 'connected',
    /** Another Hub person's connection is the one the app runs with (see the backend's MemoryConnectUiStatus). */
    connectedByOther: !!status?.connectedByOther,
    /** Who that is, as `{{name}}` for the texts that say so. */
    connectedByName: status?.connectedByUsername ?? t('MEMORY_CONNECT_ANOTHER_PERSON'),
    memoryInstalled: !!status?.memoryInstalled,
    /** ci-memory is running — a connect can succeed now. */
    memoryReady: !!status?.memoryReady,
    /** Coarse provider lifecycle for precise "starting"/"offline" copy. */
    providerStatus: status?.providerStatus ?? 'absent',
    connectUrl: status?.connectUrl ?? null,
    connectUrlLocal: status?.connectUrlLocal ?? null,
    /** Whether a connect can be started right now (drives the button's enabled state). */
    connectable: !!status?.connectable,
    /** Translated-key explanation for a blocked connect, or null when it isn't blocked. */
    blockedReasonKey: resolveBlockedReasonKey(status?.reason),
    connect,
    disconnect: () => disconnect.mutate(),
    isDisconnecting: disconnect.isPending,
  };
}
