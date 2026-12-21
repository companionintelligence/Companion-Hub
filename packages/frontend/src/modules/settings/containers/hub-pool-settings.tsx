import {
  getPoolRoutingLogOptions,
  getPoolRoutingLogQueryKey,
  listDiscoverableOptions,
  listDiscoverableQueryKey,
  poolStatusOptions,
  poolStatusQueryKey,
  updatePoolSettingsMutation,
} from '@/api-client/@tanstack/react-query.gen';
import { client } from '@/api-client/client.gen';
import { formatHubDateTime } from '@/components/ui/dense/dense';
import { approvePeer, deletePoolPin, pairPeer, rejectPeer, removePeer, upsertPoolPin } from '@/api-client/sdk.gen';
import { Button } from '@/components/ui/Button';
import { Card, CardContent } from '@/components/ui/Card';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/Dialog';
import { Input } from '@/components/ui/Input';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/Select';
import { Switch } from '@/components/ui/Switch';
import { HintText } from '@/components/ui/field-hint/field-hint';
import { isI18nKey } from '@/lib/format-api-error';
import { useDemoMode } from '@/lib/hooks/use-demo-mode';
import { useDisclosure } from '@/lib/hooks/use-disclosure';
import { cn } from '@/lib/utils';
import { isRefused, LOCAL_NODE_KEY, outputFault, settledOutcome } from '@/modules/system/pool-node-series';
import { TranslatableError } from '@/types/error.types';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowRightLeft, ChevronRight, Network, RefreshCw } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { toast } from 'sonner';
import { useTranslation } from 'react-i18next';
import { asLegacyTranslate, type LegacyTranslate } from '@/lib/i18n/legacy-translate';
import {
  Detail,
  DetailGrid,
  Hint,
  KpiTable,
  LoadingCard,
  RowMark,
  SectionHeader,
  Stat,
  StatRow,
  StatusBadge,
  StatusDot,
  SubSection,
  TableEmpty,
  Td,
  Th,
  Tr,
} from '../components/network-section/network-section';
import { LazyPoolSetupWizard } from '../components/pool-setup-wizard/lazy-pool-setup-wizard';
import { PoolSetupCallout } from '../components/pool-setup-wizard/pool-setup-callout';
import {
  type DiscoverablePoolPeer,
  type PoolBackendCapability,
  type PoolPeer,
  type PoolPeerProbeFailureSummary,
  type PoolPeerStatus,
  type PoolPin,
  type PoolSettings,
  type PoolStatus,
  isUnverifiedCandidate,
  isServablePeer,
  mergePoolModels,
  peerLabel,
} from '../helpers/hub-pool-shared';

/* Shape mirrored by hand from `hub-pool-routing-log.service.ts` (PoolRoutingRecord): the route has an empty response schema in swagger.json, so the SDK types it `unknown`. */

interface PoolRoutingRecord {
  at: string;
  direction: 'outbound' | 'inbound';
  path: string;
  model: string | null;
  node: string | null;
  peerId: string | null;
  backend: string | null;
  candidates: number;
  attempt: number;
  failedOverFrom: string[];
  /** `pending` from placement until the first response headers. Read through `settledOutcome`, never raw. */
  outcome: 'served' | 'failed' | 'pending';
  status: number | null;
  durationMs: number | null;
  /** Which pin shaped this decision, if any. */
  pin?: { scope: 'default' | 'model'; mode: 'prefer'; targetKind: 'local' | 'peer' } | null;
  /**
   * Why the walk stopped at a node that refused the request itself — or, with basis `node`, at one
   * that answered with cut-off or degenerate output. Absent on a Hub predating it — see `isRefused`
   * and `outputFault`.
   */
  requestError?: { signature?: string; basis?: string; confirms?: string | null } | null;
  /** Why a failed row failed, in a few words. Absent on a Hub predating it. */
  reason?: string | null;
  /** Each node passed over, and what it answered. Absent on a Hub predating it. */
  attempts?: { node: string; backend?: string; status: number | null; reason: string }[];
  /** The app hung up before any node answered. Absent on a Hub predating it. */
  clientClosed?: boolean;
}

interface PoolRoutingLog {
  entries: PoolRoutingRecord[];
  summary: { recorded: number; capacity: number; served: number; failed: number; failovers: number; lastAt: string | null };
}

/** How many routing decisions to render. The buffer holds 200; an operator reads the recent ones. */
const ROUTING_LOG_LIMIT = 25;
/** Past six columns the matrix stops being readable at this card width, so it degrades to a node list. */
const MODEL_MATRIX_MAX_NODES = 6;
/** Hubs listed before "Show all": a fleet tailnet answers with sixteen, and each row is a Pair button. */
const DISCOVERABLE_VISIBLE = 5;

const MIN_LOCAL_AFFINITY = 0;
const MAX_LOCAL_AFFINITY = 20;
const MIN_HEALTH_POLL_SECONDS = 10;
const MAX_HEALTH_POLL_SECONDS = 300;

type Translate = LegacyTranslate;

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));

/** Keys that only say that something failed. The card's own message for the action says more. */
const GENERIC_ERROR_KEYS = new Set(['INTERNAL_SERVER_ERROR', 'COMMON_AN_ERROR_OCCURRED']);

/**
 * The Hub's own reason for a failed pool action, when it sent one the page can translate. The
 * response interceptor in `root.tsx` turns every non-2xx into a `TranslatableError`; its message is a
 * key when the backend threw one (a refused PIN, a peer that declined) and raw English otherwise,
 * which stays off the screen as it does in `formatApiError`.
 */
const poolErrorReason = (error: unknown): { key: string; params?: Record<string, string> } | null =>
  error instanceof TranslatableError && isI18nKey(error.message) && !GENERIC_ERROR_KEYS.has(error.message)
    ? { key: error.message, params: error.intlParams }
    : null;

const PeerStatusBadge = ({
  status,
  enabled,
  probeFailureKind,
  t,
}: {
  status: PoolPeerStatus;
  enabled: boolean;
  /** `'identity_changed'` gets its own badge: the one failure kind with a single, certain remedy — see {@link PoolPeerProbeFailureSummary}. */
  probeFailureKind?: PoolPeerProbeFailureSummary['kind'] | null;
  t: Translate;
}) => {
  // Shown instead of, not beside, the lifecycle badge: a peer the operator switched off must not
  // read as "connected" at a glance, whatever the health poll says about it.
  if (!enabled) {
    return (
      <span
        data-testid="hub-pool-peer-disabled-badge"
        className="inline-flex shrink-0 items-center gap-1.5 rounded-full border border-border/70 bg-muted/40 px-2.5 py-1 text-xs font-medium text-muted-foreground"
      >
        <span className="h-1.5 w-1.5 rounded-full bg-muted-foreground" />
        {t('HUB_POOL_STATUS_DISABLED')}
      </span>
    );
  }
  if (status === 'connected') {
    return <StatusBadge connected label={t('HUB_POOL_STATUS_CONNECTED')} />;
  }
  if (status === 'unreachable') {
    // Distinct from plain "Unreachable": this one will never clear on its own, unlike every other
    // reason a probe fails (see HUB_POOL_UNREACHABLE_HINT) — an operator needs to see that at a glance,
    // not only after reading the hint text underneath.
    if (probeFailureKind === 'identity_changed' || probeFailureKind === 'key_retired') {
      return (
        <span
          data-testid="hub-pool-peer-needs-repair-badge"
          className="inline-flex shrink-0 items-center gap-1.5 rounded-full border border-destructive/40 bg-destructive/10 px-2.5 py-1 text-xs font-medium text-destructive"
        >
          <span className="h-1.5 w-1.5 rounded-full bg-destructive" />
          {t('HUB_POOL_STATUS_NEEDS_REPAIR')}
        </span>
      );
    }
    return (
      <span className="inline-flex shrink-0 items-center gap-1.5 rounded-full border border-warning/40 bg-warning/10 px-2.5 py-1 text-xs font-medium text-warning">
        <span className="h-1.5 w-1.5 rounded-full bg-warning" />
        {t('HUB_POOL_STATUS_UNREACHABLE')}
      </span>
    );
  }
  return <StatusBadge connected={false} label={t('HUB_POOL_STATUS_PENDING')} />;
};

/**
 * Prefix affinity's state, read-only. Two settings with one trap: the margin only widens the
 * in-flight limit, so at limit 0 — affinity off — a margin is accepted and does nothing. Says which
 * of the two is in force, and renders nothing while both are at their default of 0.
 */
const PrefixAffinityNote = ({ settings, t }: { settings: PoolSettings; t: Translate }) => {
  const maxInFlight = settings.poolPrefixAffinityMaxInFlight ?? 0;
  const margin = settings.poolPrefixAffinityMargin ?? 0;
  if (maxInFlight <= 0 && margin <= 0) {
    return null;
  }
  if (maxInFlight <= 0) {
    return (
      <p data-testid="hub-pool-prefix-affinity" data-margin-active="false" className="text-xs text-muted-foreground">
        {t('HUB_POOL_PREFIX_AFFINITY_MARGIN_INACTIVE', { margin })}
      </p>
    );
  }
  return (
    <p data-testid="hub-pool-prefix-affinity" data-margin-active={String(margin > 0)} className="text-xs text-muted-foreground">
      {margin > 0 ? t('HUB_POOL_PREFIX_AFFINITY_ON_MARGIN', { maxInFlight, margin }) : t('HUB_POOL_PREFIX_AFFINITY_ON', { maxInFlight })}
    </p>
  );
};

/**
 * The routing table's result cell, settled as the dashboard settles a row (`settledOutcome`,
 * `isRefused` in `pool-node-series.ts`): a refusal names its status rather than reading as served or
 * as no node answering, and a row still waiting for headers says so.
 */
const RoutingResult = ({ entry, t }: { entry: PoolRoutingRecord; t: Translate }) => {
  const outcome = settledOutcome(entry);
  if (outcome === 'served') {
    return <>{t('HUB_POOL_ROUTING_DURATION', { ms: entry.durationMs })}</>;
  }
  if (outcome === 'pending') {
    return <>{t('HUB_POOL_ROUTING_PENDING_LABEL')}</>;
  }
  if (isRefused(entry)) {
    const status = entry.status ?? '—';
    return (
      <span data-testid="hub-pool-routing-refused" title={t('HUB_POOL_ROUTING_REFUSED_HINT', { status })}>
        {t('HUB_POOL_ROUTING_REFUSED_LABEL', { status })}
      </span>
    );
  }
  // The node answered, with output nobody could use: its fault, not the request's and not "no node".
  const fault = outputFault(entry);
  if (fault) {
    return (
      <span
        data-testid="hub-pool-routing-bad-output"
        title={t(fault === 'degenerate-output' ? 'HUB_POOL_ROUTING_DEGENERATE_HINT' : 'HUB_POOL_ROUTING_TRUNCATED_HINT')}
      >
        {t(fault === 'degenerate-output' ? 'HUB_POOL_ROUTING_DEGENERATE_LABEL' : 'HUB_POOL_ROUTING_TRUNCATED_LABEL')}
      </span>
    );
  }
  return <span title={entry.reason ?? undefined}>{t('HUB_POOL_ROUTING_FAILED_LABEL')}</span>;
};

const backendSummary = (backends: PoolBackendCapability[], t: Translate): string =>
  backends
    .map((backend) =>
      backend.healthy
        ? // `models`, not `count`: i18next reads `count` as a plural selector and these keys have no plural forms.
          t('HUB_POOL_BACKEND_SUMMARY', { backend: backend.type, models: backend.modelsLoaded.length })
        : t('HUB_POOL_BACKEND_DOWN', { backend: backend.type }),
    )
    .join(' · ');

export const HubPoolSection = () => {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const demoMode = useDemoMode();

  // `null` means "showing what the server has"; a value means the operator has edited the form and
  // it must not be overwritten by the next 15s poll landing mid-edit.
  const [draft, setDraft] = useState<{ poolLocalAffinity: number; poolHealthPollSeconds: number } | null>(null);
  /* Per-view, never persisted: it narrows what is rendered and changes nothing the pool does. */
  const [modelFilter, setModelFilter] = useState('');

  // The peer an Unpair click is waiting on confirmation for; `null` closes the dialog.
  const [unpairTarget, setUnpairTarget] = useState<PoolPeer | null>(null);
  const setupWizard = useDisclosure();
  // Which button opened the guide: "Add Hubs" starts at the scan, the first-run callout resumes wherever the pool is.
  const [setupStartAt, setSetupStartAt] = useState<'find' | undefined>(undefined);
  const openGuideAtScan = () => {
    setSetupStartAt('find');
    setupWizard.open();
  };

  // `isPending`, not `isLoading`: an errored query has `isLoading` false and `data` undefined, so
  // keying the skeleton off `isLoading` would leave a failed fetch rendering it forever.
  const {
    data: status,
    isPending: statusPending,
    isError: statusFailed,
  } = useQuery({
    ...poolStatusOptions(),
    select: (payload) => payload as PoolStatus,
    refetchInterval: 15_000,
  });

  // No `refetchInterval`: the endpoint probes every unpaired tailnet device, so it is an on-demand
  // read (see `hub-pool.controller.ts`), not a poll. `invalidatePool` still refreshes it after a pool mutation,
  // and the Scan again button in the Discoverable block is the way to refresh it by hand.
  const {
    data: discoverable,
    refetch: rescanDiscoverable,
    isFetching: scanningDiscoverable,
  } = useQuery({
    ...listDiscoverableOptions(),
    select: (payload) => payload as DiscoverablePoolPeer[],
  });

  const { data: routingLog } = useQuery({
    ...getPoolRoutingLogOptions({ query: { limit: ROUTING_LOG_LIMIT } }),
    select: (payload) => payload as PoolRoutingLog,
    refetchInterval: 15_000,
  });

  const invalidatePool = () => {
    void queryClient.invalidateQueries({ queryKey: poolStatusQueryKey() });
    void queryClient.invalidateQueries({ queryKey: listDiscoverableQueryKey() });
    void queryClient.invalidateQueries({ queryKey: getPoolRoutingLogQueryKey() });
  };

  /* Every action reports a failure the same way: the card's message for what was tried, and under it
     the Hub's reason when it gave one. */
  const toastPoolError = (fallbackKey: string) => (error: unknown) => {
    const reason = poolErrorReason(error);
    if (reason) {
      toast.error(t(fallbackKey), { description: t(reason.key, reason.params ?? {}) });
    } else {
      toast.error(t(fallbackKey));
    }
  };

  /* Every call below passes `throwOnError`. Without it the generated client RESOLVES on a non-2xx,
     with `{ error }`, so react-query would run `onSuccess` and show the success toast for an action
     that failed. The generated `*Mutation()` helpers, like the one Save uses here, set it themselves.
     Each re-reads pool state in `onSettled`, failure included: a 404 or 409 usually means the row
     moved under the card (approved elsewhere, expired, paired from the other Hub), and the
     discovery list never polls, so a stale row would keep offering the action that just failed. */
  const settingsMutation = useMutation({
    ...updatePoolSettingsMutation(),
    onSuccess: () => {
      setDraft(null);
      toast.success(t('HUB_POOL_SETTINGS_SAVED'));
    },
    onError: toastPoolError('HUB_POOL_SETTINGS_ERROR'),
    onSettled: invalidatePool,
  });

  /* The pin being composed: `''` as the model means the pool-wide default pin, and `'local'` as the
     node means this Hub, which has no peer id because it has no peer row. */
  const [pinDraft, setPinDraft] = useState<{ model: string; node: string }>({ model: '', node: 'local' });

  const pinMutation = useMutation({
    mutationFn: (pin: { model: string; node: string }) =>
      upsertPoolPin({
        body: {
          scope: pin.model ? 'model' : 'default',
          ...(pin.model ? { model: pin.model } : {}),
          ...(pin.node === 'local' ? { targetKind: 'local' } : { targetKind: 'peer', targetPeerId: pin.node }),
        } as never,
        throwOnError: true,
      }),
    onSuccess: () => {
      setPinDraft({ model: '', node: 'local' });
      toast.success(t('HUB_POOL_PINS_SAVED'));
    },
    onError: toastPoolError('HUB_POOL_PINS_ERROR'),
    onSettled: invalidatePool,
  });

  const unpinMutation = useMutation({
    mutationFn: (pin: PoolPin) =>
      deletePoolPin({ query: { scope: pin.scope, ...(pin.model ? { model: pin.model } : {}) } as never, throwOnError: true }),
    onSuccess: () => {
      toast.success(t('HUB_POOL_PINS_REMOVED'));
    },
    onError: toastPoolError('HUB_POOL_PINS_ERROR'),
    onSettled: invalidatePool,
  });

  /* The PIN an operator read off the OTHER Hub's screen. Optional: without one this is the
     pre-existing request/approve flow, which is what keeps a mixed-version fleet pairing at all.
     A partial PIN is not a blank one — sending the request without it would pair as if they
     had not typed anything. */
  const [pairingPinInput, setPairingPinInput] = useState('');
  const [showAllDiscoverable, setShowAllDiscoverable] = useState(false);
  const [pairingPinError, setPairingPinError] = useState(false);
  const pairMutation = useMutation({
    mutationFn: (nodeFqdn: string) =>
      pairPeer({ body: { nodeFqdn, ...(pairingPinInput ? { pin: pairingPinInput } : {}) } as never, throwOnError: true }),
    onSuccess: () => {
      toast.success(t('HUB_POOL_PAIR_SUCCESS'));
      setPairingPinInput('');
    },
    onError: toastPoolError('HUB_POOL_PAIR_ERROR'),
    onSettled: invalidatePool,
  });
  const requestPair = (nodeFqdn: string) => {
    if (pairingPinInput.length > 0 && !/^\d{6}$/.test(pairingPinInput)) {
      setPairingPinError(true);
      return;
    }
    setPairingPinError(false);
    pairMutation.mutate(nodeFqdn);
  };

  const approveMutation = useMutation({
    mutationFn: (id: string) => approvePeer({ path: { id }, throwOnError: true }),
    onSuccess: () => {
      toast.success(t('HUB_POOL_APPROVE_SUCCESS'));
    },
    onError: toastPoolError('HUB_POOL_APPROVE_ERROR'),
    onSettled: invalidatePool,
  });

  const rejectMutation = useMutation({
    mutationFn: (id: string) => rejectPeer({ path: { id }, throwOnError: true }),
    onSuccess: () => {
      toast.success(t('HUB_POOL_REJECT_SUCCESS'));
    },
    onError: toastPoolError('HUB_POOL_REJECT_ERROR'),
    onSettled: invalidatePool,
  });

  const removeMutation = useMutation({
    mutationFn: (id: string) => removePeer({ path: { id }, throwOnError: true }),
    onSuccess: () => {
      setUnpairTarget(null);
      toast.success(t('HUB_POOL_UNPAIR_SUCCESS'));
    },
    onError: toastPoolError('HUB_POOL_UNPAIR_ERROR'),
    onSettled: invalidatePool,
  });

  /* The two new directional switches. Sent through the generated client's low-level `patch` rather
     than `updatePoolSettingsMutation`: `UpdateHubPoolPreferencesBody` in the generated types does
     not carry these fields until swagger.json and the api-client are regenerated, which happens
     after this lands. Same route, same body shape — fold it back into `settingsMutation` once
     codegen has run. */
  const directionMutation = useMutation({
    mutationFn: (body: { poolOutboundEnabled?: boolean; poolInboundEnabled?: boolean }) =>
      client.patch({ url: '/api/inference/pool/settings', body, throwOnError: true }),
    onSuccess: () => {
      toast.success(t('HUB_POOL_SETTINGS_SAVED'));
    },
    onError: toastPoolError('HUB_POOL_SETTINGS_ERROR'),
    onSettled: invalidatePool,
  });

  /* The two per-peer verbs. Called through the generated client's low-level `post` rather than a
     named SDK function: `packages/frontend/src/api-client/*` is regenerated from swagger.json after
     this lands, so the typed `enablePeer`/`disablePeer` helpers do not exist yet. Swap this for
     them once codegen has run — the URL is the contract either way. */
  const peerEnabledMutation = useMutation({
    mutationFn: ({ id, enabled }: { id: string; enabled: boolean }) =>
      client.post({ url: `/api/inference/pool/peers/${encodeURIComponent(id)}/${enabled ? 'enable' : 'disable'}`, throwOnError: true }),
    onSuccess: (_data, variables) => {
      toast.success(variables.enabled ? t('HUB_POOL_PEER_ENABLED') : t('HUB_POOL_PEER_DISABLED'));
    },
    onError: toastPoolError('HUB_POOL_PEER_TOGGLE_ERROR'),
    onSettled: invalidatePool,
  });

  /* Pairing PIN. Through the generated client's low-level verbs for the same reason as the two
     blocks above: the routes are new and `packages/frontend/src/api-client/*` is regenerated from
     swagger.json after this lands. The mint RESPONSE is the only place the digits ever appear —
     `GET status` reports `pairingPin: { active, expiresAt }` and never the value, so polling can
     render the countdown without the PIN becoming re-servable. */
  const [mintedPin, setMintedPin] = useState<{ pin: string; expiresAt: string } | null>(null);
  // Status lags the mint response. Only treat `active: false` as "this PIN was used" after a poll
  // has already reported it live, so the digits are not cleared by the status that was on screen
  // before Generate PIN returned.
  const mintedPinSeenLive = useRef(false);
  const mintPinMutation = useMutation({
    mutationFn: () => client.post({ url: '/api/inference/pool/pairing-pin', throwOnError: true }),
    onSuccess: (response) => {
      // Cast rather than a generic: the low-level client types every response as `unknown` until
      // swagger.json and the api-client are regenerated. `hub-pool.controller.ts` is the contract.
      const minted = response.data as { pin?: string; expiresAt?: string } | undefined;
      mintedPinSeenLive.current = false;
      setMintedPin(minted?.pin ? { pin: minted.pin, expiresAt: minted.expiresAt ?? '' } : null);
    },
    onError: toastPoolError('HUB_POOL_PIN_MINT_ERROR'),
    onSettled: invalidatePool,
  });
  const cancelPinMutation = useMutation({
    mutationFn: () => client.delete({ url: '/api/inference/pool/pairing-pin', throwOnError: true }),
    onSuccess: () => {
      setMintedPin(null);
    },
    onError: toastPoolError('HUB_POOL_PIN_CANCEL_ERROR'),
    onSettled: invalidatePool,
  });

  useEffect(() => {
    if (!mintedPin) {
      mintedPinSeenLive.current = false;
      return;
    }
    const expiresAt = new Date(mintedPin.expiresAt).getTime();
    if (mintedPin.expiresAt && Number.isFinite(expiresAt) && expiresAt <= Date.now()) {
      setMintedPin(null);
      return;
    }
    if (status?.pairingPin?.active) {
      mintedPinSeenLive.current = true;
    } else if (mintedPinSeenLive.current && status?.pairingPin?.active === false) {
      setMintedPin(null);
      return;
    }
    if (!Number.isFinite(expiresAt)) return;
    // setTimeout takes a 32-bit delay. A longer one overflows and fires immediately, which would
    // wipe a PIN that is still good. Re-arm when the cap hits before the real expiry.
    let timer = 0;
    const arm = () => {
      const remaining = expiresAt - Date.now();
      if (remaining <= 0) {
        setMintedPin(null);
        return;
      }
      timer = window.setTimeout(arm, Math.min(remaining, 2_147_483_647));
    };
    arm();
    return () => window.clearTimeout(timer);
  }, [mintedPin, status?.pairingPin?.active]);

  /* Same DELETE as Unpair, split out only so the toasts match what the operator did: cancelling
     an unanswered outbound request is not the same event as tearing down a live pairing. */
  const cancelRequestMutation = useMutation({
    mutationFn: (id: string) => removePeer({ path: { id }, throwOnError: true }),
    onSuccess: () => {
      toast.success(t('HUB_POOL_CANCEL_REQUEST_SUCCESS'));
    },
    onError: toastPoolError('HUB_POOL_CANCEL_REQUEST_ERROR'),
    onSettled: invalidatePool,
  });

  if (statusPending) {
    return <LoadingCard icon={Network} title={t('HUB_POOL_SECTION_TITLE')} />;
  }

  /* A poll that failed leaves no status to render. The section self-heals on the next 15s tick, so
     this says what happened rather than sitting on a skeleton that never resolves. */
  if (statusFailed || !status) {
    return (
      <Card data-testid="hub-pool-card">
        <SectionHeader icon={Network} title={t('HUB_POOL_SECTION_TITLE')} />
        <CardContent>
          <p
            data-testid="hub-pool-status-error"
            className="rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2.5 text-sm text-destructive"
          >
            {t('HUB_POOL_STATUS_ERROR')}
          </p>
        </CardContent>
      </Card>
    );
  }

  const envLocked = status.disabledBy === 'env';
  // Each direction has its own .env override, and only its own switch is uncontrollable because of
  // it — the master lock above already disables everything.
  const outboundEnvLocked = !envLocked && status.directions.outbound.disabledBy === 'env';
  const inboundEnvLocked = !envLocked && status.directions.inbound.disabledBy === 'env';
  const localLabel = t('HUB_POOL_LOCAL_NODE_LABEL');
  const routingNodeName = (node: string) => (node === LOCAL_NODE_KEY ? localLabel : node);
  const models = mergePoolModels(status, localLabel);
  /* Column order is the order the ranker considers: this Hub first, then peers by name.
     Derived from the PEER list rather than from `models`, so a connected peer holding
     nothing still gets a column and reads as empty instead of vanishing from the matrix. */
  const poolNodes = [
    localLabel,
    ...status.peers
      .filter(isServablePeer)
      .map((peer) => peerLabel(peer))
      .sort((a, b) => a.localeCompare(b)),
  ];
  const asMatrix = poolNodes.length <= MODEL_MATRIX_MAX_NODES;
  const modelQuery = modelFilter.trim().toLowerCase();
  const shownModels = modelQuery ? models.filter((entry) => entry.model.toLowerCase().includes(modelQuery)) : models;
  /* The number worth surfacing while collapsed: a model only one node can serve goes dark
     with that node. */
  const soleSourced = models.filter((entry) => entry.nodes.length === 1).length;
  const pendingInbound = status.peers.filter((peer) => peer.direction === 'inbound' && peer.status === 'pending');
  const pendingOutbound = status.peers.filter((peer) => peer.direction === 'outbound' && peer.status === 'pending');
  const paired = status.peers.filter((peer) => peer.status === 'connected' || peer.status === 'unreachable');
  const pins = status.pins ?? [];
  // Every node an operator can pin to: this Hub, plus each peer that is actually in the pairing (a
  // pending request is not a routing target yet).
  const pinnableNodes = status.peers.filter((peer) => peer.status !== 'pending');
  const pinnedPeerIds = new Set(pins.filter((pin) => pin.targetKind === 'peer').map((pin) => pin.peerId));
  const describePinScope = (pin: PoolPin) => pin.model ?? t('HUB_POOL_PINS_ALL_MODELS');
  const describePinTarget = (pin: PoolPin) => (pin.targetKind === 'local' ? localLabel : (pin.nodeFqdn ?? t('HUB_POOL_PINS_UNPAIRED')));

  const form = draft ?? { poolLocalAffinity: status.settings.poolLocalAffinity, poolHealthPollSeconds: status.settings.poolHealthPollSeconds };
  const formDirty =
    form.poolLocalAffinity !== status.settings.poolLocalAffinity || form.poolHealthPollSeconds !== status.settings.poolHealthPollSeconds;

  const reasonCopy: Record<PoolStatus['reason'], string> = {
    active: t('HUB_POOL_REASON_ACTIVE'),
    no_peers: t('HUB_POOL_REASON_NO_PEERS'),
    peers_unreachable: t('HUB_POOL_REASON_PEERS_UNREACHABLE'),
    partially_disabled: t('HUB_POOL_REASON_PARTIAL'),
    disabled_by_setting: t('HUB_POOL_REASON_DISABLED_SETTING'),
    disabled_by_env: t('HUB_POOL_REASON_DISABLED_ENV'),
  };

  const saveTuning = () =>
    settingsMutation.mutate({
      body: {
        poolLocalAffinity: clamp(form.poolLocalAffinity, MIN_LOCAL_AFFINITY, MAX_LOCAL_AFFINITY),
        poolHealthPollSeconds: clamp(form.poolHealthPollSeconds, MIN_HEALTH_POLL_SECONDS, MAX_HEALTH_POLL_SECONDS),
      },
    });

  const pairingWaiting = pendingInbound.length > 0 || pendingOutbound.length > 0;
  const pendingBlock = (
    <SubSection title={t('HUB_POOL_PENDING_TITLE')} help={t('HUB_POOL_PENDING_HELP')} helpId="hub-pool-pending">
      {!pendingInbound.length && !pendingOutbound.length ? (
        <p className="text-sm text-muted-foreground">{t('HUB_POOL_PENDING_EMPTY')}</p>
      ) : (
        <ul className="space-y-2">
          {pendingInbound.map((peer) => (
            <li key={peer.id} className="flex items-center justify-between gap-3 rounded-md border px-3 py-2">
              {/* The FQDN, not the display name: approving issues a fresh token to this exact host,
                      and the name is whatever the (unauthenticated) requester chose to call itself. */}
              <div className="min-w-0">
                <span className="block break-all font-mono text-xs sm:truncate" title={peer.nodeFqdn} data-testid="hub-pool-pending-fqdn">
                  {peer.nodeFqdn}
                </span>
                {peer.displayName ? <span className="block truncate text-xs text-muted-foreground">{peer.displayName}</span> : null}
                {/* The other half of the confirmation. A PIN-authenticated request arrives with the
                        requester's key already pinned, so the operator can compare this fingerprint
                        against the one shown on that Hub's own screen before approving. Absent means
                        the request carried no PIN — i.e. an unauthenticated claim of a name, which is
                        exactly the case the PIN exists to close. */}
                <span className="block break-all font-mono text-xs text-muted-foreground sm:truncate" data-testid="hub-pool-pending-fingerprint">
                  {peer.peerKeyFingerprint
                    ? t('HUB_POOL_PEER_FINGERPRINT', { fingerprint: peer.peerKeyFingerprint })
                    : t('HUB_POOL_PEER_FINGERPRINT_UNVERIFIED')}
                </span>
              </div>
              <div className="flex shrink-0 gap-2 self-end sm:self-auto">
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={demoMode}
                  loading={rejectMutation.isPending && rejectMutation.variables === peer.id}
                  onClick={() => rejectMutation.mutate(peer.id)}
                >
                  {t('HUB_POOL_REJECT_BUTTON')}
                </Button>
                <Button
                  type="button"
                  size="sm"
                  disabled={demoMode}
                  loading={approveMutation.isPending && approveMutation.variables === peer.id}
                  onClick={() => approveMutation.mutate(peer.id)}
                >
                  {t('HUB_POOL_APPROVE_BUTTON')}
                </Button>
              </div>
            </li>
          ))}
          {/* Without this row's cancel an unanswered request cannot be withdrawn from the page
                  before the backend's sweep expires it (PENDING_REQUEST_TTL_MS, 24 hours, run on the
                  health tick): until then it stays in the peer table, and discovery hides any FQDN
                  already in that table, so the peer is missing from the pairing list. */}
          {pendingOutbound.map((peer) => (
            <li key={peer.id} data-testid="hub-pool-pending-outbound" className="flex items-center justify-between gap-3 rounded-md border px-3 py-2">
              <span className="min-w-0 break-all font-mono text-xs sm:truncate" title={peer.nodeFqdn}>
                {peerLabel(peer)}
              </span>
              <div className="flex shrink-0 items-center justify-end gap-3 self-end sm:self-auto">
                <span className="text-xs text-muted-foreground">{t('HUB_POOL_OUTBOUND_WAITING', { name: peerLabel(peer) })}</span>
                {/* No confirm dialog, unlike Unpair: this discards a request nobody answered, so
                        there is no established pairing to lose. The row has no token from the peer,
                        only the hash of the one this Hub minted (plus the peer's key, if the answer
                        to the request carried one). */}
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  data-testid="hub-pool-cancel-request-btn"
                  disabled={demoMode}
                  loading={cancelRequestMutation.isPending && cancelRequestMutation.variables === peer.id}
                  onClick={() => cancelRequestMutation.mutate(peer.id)}
                >
                  {t('HUB_POOL_CANCEL_REQUEST_BUTTON')}
                </Button>
              </div>
            </li>
          ))}
        </ul>
      )}
    </SubSection>
  );

  return (
    <Card data-testid="hub-pool-card">
      <SectionHeader
        icon={Network}
        title={t('HUB_POOL_SECTION_TITLE')}
        description={t('HUB_POOL_SECTION_DESC')}
        badge={
          <StatusBadge
            connected={status.routingActive}
            label={status.routingActive ? t('HUB_POOL_STATE_ROUTING') : status.enabled ? t('HUB_POOL_STATE_LOCAL_ONLY') : t('HUB_POOL_STATE_OFF')}
          />
        }
        actions={
          /* With peers already paired the big callout is gone, but the guide is still the easy way to add the next Hub. */
          paired.length > 0 && !envLocked ? (
            <Button type="button" size="sm" variant="outline" disabled={demoMode} onClick={openGuideAtScan} data-testid="pool-setup-add-hubs">
              {t('HUB_POOL_SETUP_ADD_HUBS')}
            </Button>
          ) : null
        }
      />
      <CardContent className="space-y-5">
        {/* Shown while nothing is paired. A pending-only pool counts too: the guide reopens on its Approve step, which is the next move for it. */}
        {paired.length === 0 && !envLocked ? (
          <PoolSetupCallout
            onOpen={() => {
              setSetupStartAt(undefined);
              setupWizard.open();
            }}
            disabled={demoMode}
          />
        ) : null}
        {pairingWaiting ? pendingBlock : null}
        {/* ── State at a glance ───────────────────────────────────────── */}
        <div className="space-y-3">
          {/* Only when something is NOT nominal. With routing active the badge in the header
              already says so in one word, and the paragraph restating it was the single largest
              block of prose on the page. `data-reason` stays on a hidden node so the state is
              still assertable without rendering a sentence nobody needs. */}
          {status.routingActive ? (
            <span data-testid="hub-pool-state" data-reason={status.reason} className="sr-only">
              {reasonCopy[status.reason]}
            </span>
          ) : (
            <p
              data-testid="hub-pool-state"
              data-reason={status.reason}
              className="rounded-md border border-border/70 bg-muted/30 px-3 py-2.5 text-sm text-muted-foreground"
            >
              {reasonCopy[status.reason]}
            </p>
          )}

          {/* The env flag is the one state a control on this page cannot change, so it reads as a
              notice with a file to edit rather than anything clickable. */}
          {envLocked ? (
            <div data-testid="hub-pool-env-lock" className="rounded-md border border-warning/30 bg-warning/10 px-3 py-2.5 text-sm text-warning">
              <p className="font-medium">{t('HUB_POOL_ENV_LOCK_TITLE')}</p>
              <p className="mt-1 text-xs">{t('HUB_POOL_ENV_LOCK_HINT')}</p>
            </div>
          ) : null}

          {/* Deliberately NOT the pending/unreachable/disabled counts: those are already one
              row each in the paired-Hubs table below, and rendering them twice both duplicated
              the badge text and made the number row longer than the thing it summarises. These
              are the facts that appear nowhere else on the page. */}
          <StatRow>
            <Stat value={status.peerCounts.connected} label={t('HUB_POOL_FIELD_PEERS')} tone={status.peerCounts.connected > 0 ? 'ok' : 'muted'} />
            <Stat value={status.routing.served} label={t('HUB_POOL_ROUTING_SERVED')} tone={status.routing.served > 0 ? 'ok' : 'muted'} />
            <Stat value={status.routing.failed} label={t('HUB_POOL_ROUTING_FAILED')} tone={status.routing.failed > 0 ? 'bad' : 'muted'} />
            <Stat
              value={status.localNode.inFlightRequests}
              label={t('HUB_POOL_FIELD_QUEUE')}
              hint={t('HUB_POOL_QUEUE_HINT')}
              hintId="hub-pool-queue"
            />
            <Stat value={status.localNode.hardwareTier ?? t('COMMON_UNKNOWN')} label={t('HUB_POOL_FIELD_HARDWARE')} />
          </StatRow>

          <DetailGrid>
            <Detail label={t('HUB_POOL_FIELD_NODE')} value={status.localNode.nodeFqdn ?? t('COMMON_UNKNOWN')} mono />
            <Detail label={t('HUB_POOL_FIELD_TAILNET')} value={status.localNode.tailnet ?? t('COMMON_UNKNOWN')} mono />
            <Detail
              label={t('HUB_POOL_FIELD_LOCAL_BACKENDS')}
              value={status.localNode.backends.length ? backendSummary(status.localNode.backends, asLegacyTranslate(t)) : t('HUB_POOL_NO_BACKENDS')}
            />
          </DetailGrid>

          {status.localNode.capabilitiesError ? (
            <p className="rounded-md border border-warning/30 bg-warning/10 px-3 py-2 text-xs text-warning">
              {t('HUB_POOL_LOCAL_CAPABILITIES_ERROR', { error: status.localNode.capabilitiesError })}
            </p>
          ) : null}

          {status.localNode.tailscaleConnected ? null : (
            <p className="rounded-md border border-warning/30 bg-warning/10 px-3 py-2 text-xs text-warning">{t('HUB_POOL_TAILSCALE_OFFLINE')}</p>
          )}
        </div>

        {/* ── Controls ────────────────────────────────────────────────── */}
        <SubSection title={t('HUB_POOL_CONTROLS_TITLE')}>
          {/*
            One switch per line with its "?" beside the label, as on the Settings tab. No
            indent for the two directions: both disable when the master is off, which says
            the same thing. Env-lock notices stay visible: they name a file to edit, which a
            tooltip would hide from anyone who does not know to hover.
          */}
          <div className="space-y-4">
            <div className="space-y-3">
              <div className="space-y-1">
                <Switch
                  name="hubPoolEnabled"
                  data-testid="hub-pool-toggle"
                  checked={status.settings.poolEnabled}
                  disabled={demoMode || envLocked || settingsMutation.isPending}
                  onCheckedChange={(checked: boolean) => settingsMutation.mutate({ body: { poolEnabled: checked } })}
                  label={
                    <>
                      {t('HUB_POOL_TOGGLE_LABEL')}
                      <Hint id="hub-pool-toggle" hint={t('HUB_POOL_TOGGLE_HELP')} />
                    </>
                  }
                />
                {envLocked ? <p className="text-xs text-warning">{t('HUB_POOL_TOGGLE_ENV_LOCKED')}</p> : null}
              </div>

              {/* Each renders the PERSISTED value, like the master, so an env override shows
                  what is stored while the state banner explains what is actually in force. */}
              <div className="space-y-1">
                <Switch
                  name="hubPoolOutboundEnabled"
                  data-testid="hub-pool-outbound-toggle"
                  checked={status.settings.poolOutboundEnabled}
                  disabled={demoMode || envLocked || outboundEnvLocked || !status.settings.poolEnabled || directionMutation.isPending}
                  onCheckedChange={(checked: boolean) => directionMutation.mutate({ poolOutboundEnabled: checked })}
                  label={
                    <>
                      {t('HUB_POOL_OUTBOUND_LABEL')}
                      <Hint id="hub-pool-outbound" hint={t('HUB_POOL_OUTBOUND_HELP')} />
                    </>
                  }
                />
                {outboundEnvLocked ? <p className="text-xs text-warning">{t('HUB_POOL_OUTBOUND_ENV_LOCKED')}</p> : null}
              </div>

              <div className="space-y-1">
                <Switch
                  name="hubPoolInboundEnabled"
                  data-testid="hub-pool-inbound-toggle"
                  checked={status.settings.poolInboundEnabled}
                  disabled={demoMode || envLocked || inboundEnvLocked || !status.settings.poolEnabled || directionMutation.isPending}
                  onCheckedChange={(checked: boolean) => directionMutation.mutate({ poolInboundEnabled: checked })}
                  label={
                    <>
                      {t('HUB_POOL_INBOUND_LABEL')}
                      <Hint id="hub-pool-inbound" hint={t('HUB_POOL_INBOUND_HELP')} />
                    </>
                  }
                />
                {inboundEnvLocked ? <p className="text-xs text-warning">{t('HUB_POOL_INBOUND_ENV_LOCKED')}</p> : null}
              </div>

              {/* Opt-in, and only in force while pooling is on — so it disables with the master,
                  like the two directions. The help text is the important part: on the default
                  bridge network this reaches nothing but the Hub's own sibling containers. */}
              <div className="space-y-1">
                <Switch
                  name="hubPoolMdnsEnabled"
                  data-testid="hub-pool-mdns-toggle"
                  checked={status.settings.poolMdnsEnabled ?? false}
                  disabled={demoMode || envLocked || !status.settings.poolEnabled || settingsMutation.isPending}
                  onCheckedChange={(checked: boolean) => settingsMutation.mutate({ body: { poolMdnsEnabled: checked } })}
                  label={
                    <>
                      {t('HUB_POOL_MDNS_LABEL')}
                      <Hint id="hub-pool-mdns" hint={t('HUB_POOL_MDNS_HELP')} />
                    </>
                  }
                />
              </div>
            </div>

            {/* Two columns wide enough for their labels: at w-32 "Local affinity (queued
                requests)" broke over three lines and pushed its field below its neighbour's. */}
            <div className="grid max-w-xl gap-4 sm:grid-cols-2">
              <div>
                <Input
                  type="number"
                  min={MIN_LOCAL_AFFINITY}
                  max={MAX_LOCAL_AFFINITY}
                  name="hubPoolLocalAffinity"
                  data-testid="hub-pool-affinity-input"
                  label={
                    <>
                      {t('HUB_POOL_AFFINITY_LABEL')}
                      <Hint id="hub-pool-affinity" hint={t('HUB_POOL_AFFINITY_HELP')} />
                    </>
                  }
                  disabled={demoMode || settingsMutation.isPending}
                  value={form.poolLocalAffinity}
                  onChange={(event) => {
                    const next = Number(event.target.value);
                    setDraft({ ...form, poolLocalAffinity: Number.isFinite(next) ? next : MIN_LOCAL_AFFINITY });
                  }}
                />
              </div>

              <div>
                <Input
                  type="number"
                  min={MIN_HEALTH_POLL_SECONDS}
                  max={MAX_HEALTH_POLL_SECONDS}
                  name="hubPoolHealthPollSeconds"
                  data-testid="hub-pool-poll-input"
                  label={
                    <>
                      {t('HUB_POOL_POLL_LABEL')}
                      <Hint id="hub-pool-poll" hint={t('HUB_POOL_POLL_HELP')} />
                    </>
                  }
                  disabled={demoMode || settingsMutation.isPending}
                  value={form.poolHealthPollSeconds}
                  onChange={(event) => {
                    const next = Number(event.target.value);
                    setDraft({ ...form, poolHealthPollSeconds: Number.isFinite(next) ? next : MIN_HEALTH_POLL_SECONDS });
                  }}
                />
              </div>
            </div>

            {/* Prefix affinity has no control on this page — it is set through the settings API — but
                its margin is silently inert while the limit is 0 (beta-max, 2026-09-29, accepted a
                margin of 3 at limit 0 and routed exactly as before), so the state is stated here.
                Nothing renders at the defaults, where both are 0. */}
            <PrefixAffinityNote settings={status.settings} t={asLegacyTranslate(t)} />

            <Button
              type="button"
              size="sm"
              data-testid="hub-pool-settings-save"
              disabled={demoMode || !formDirty}
              loading={settingsMutation.isPending}
              onClick={saveTuning}
            >
              {t('HUB_POOL_SAVE_BUTTON')}
            </Button>
          </div>
        </SubSection>

        {/* ── Routing pins ────────────────────────────────────────────── */}
        {/* Directly under Controls, because a pin overrides the local-affinity knob above it. */}
        <SubSection title={t('HUB_POOL_PINS_TITLE')} help={t('HUB_POOL_PINS_HELP')} helpId="hub-pool-pins">
          <div className="space-y-3">
            {pins.length ? (
              <ul className="space-y-2">
                {pins.map((pin) => (
                  <li
                    key={`${pin.scope}-${pin.model ?? ''}`}
                    data-testid="hub-pool-pin"
                    className="flex flex-wrap items-center justify-between gap-2 rounded-md border px-3 py-2 text-sm"
                  >
                    <span className="min-w-0 space-y-0.5">
                      <span className="block break-all font-mono text-xs sm:truncate" title={describePinScope(pin)}>
                        {describePinScope(pin)}
                      </span>
                      <span className="block text-xs text-muted-foreground">{describePinTarget(pin)}</span>
                    </span>
                    <span className="flex items-center gap-2">
                      {/* The whole reason this list is rendered from `/status` rather than from the
                          stored settings: a soft pin fails silently, so "doing nothing right now"
                          has to be visible or it is never discovered. */}
                      {pin.targetAvailable ? null : (
                        <span
                          data-testid="hub-pool-pin-unavailable"
                          className="rounded-full border border-warning/40 bg-warning/10 px-2.5 py-1 text-xs font-medium text-warning"
                        >
                          {t('HUB_POOL_PINS_UNAVAILABLE')}
                        </span>
                      )}
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        data-testid="hub-pool-pin-remove"
                        disabled={demoMode}
                        loading={unpinMutation.isPending && unpinMutation.variables === pin}
                        onClick={() => unpinMutation.mutate(pin)}
                      >
                        {t('HUB_POOL_PINS_REMOVE_BUTTON')}
                      </Button>
                    </span>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="text-sm text-muted-foreground">{t('HUB_POOL_PINS_EMPTY')}</p>
            )}

            <div className="grid gap-3 sm:grid-cols-[1fr_1fr_auto] sm:items-end">
              {/* Populated from the same merged inventory the "What the pool can serve" block below
                  renders, so an operator can only pin a model the pool has actually seen. */}
              <Select value={pinDraft.model} onValueChange={(model: string) => setPinDraft({ ...pinDraft, model: model === '*' ? '' : model })}>
                <SelectTrigger name="hub-pool-pin-model" data-testid="hub-pool-pin-model" label={t('HUB_POOL_PINS_MODEL_LABEL')}>
                  <SelectValue placeholder={t('HUB_POOL_PINS_ALL_MODELS')} />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="*">{t('HUB_POOL_PINS_ALL_MODELS')}</SelectItem>
                  {models.map((entry) => (
                    <SelectItem key={entry.model} value={entry.model}>
                      {entry.model}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>

              <Select value={pinDraft.node} onValueChange={(node: string) => setPinDraft({ ...pinDraft, node })}>
                <SelectTrigger name="hub-pool-pin-node" data-testid="hub-pool-pin-node" label={t('HUB_POOL_PINS_NODE_LABEL')}>
                  <SelectValue placeholder={localLabel} />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="local">{localLabel}</SelectItem>
                  {pinnableNodes.map((peer) => (
                    <SelectItem key={peer.id} value={peer.id}>
                      {peerLabel(peer)}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>

              <Button
                type="button"
                size="sm"
                data-testid="hub-pool-pin-add"
                disabled={demoMode}
                loading={pinMutation.isPending}
                onClick={() => pinMutation.mutate(pinDraft)}
              >
                {t('HUB_POOL_PINS_ADD_BUTTON')}
              </Button>
            </div>
          </div>
        </SubSection>

        {/* ── The pool ────────────────────────────────────────────────── */}
        {/*
          One row per peer instead of a bordered card carrying a 4-cell `<dl>`. The card
          cost ~128px each; the row costs ~34px, which is set by the switch it has to hold.

          This does NOT undo the mobile stacking from the previous change: `KpiTable` wraps
          in `overflow-x-auto`, so a narrow screen scrolls the table inside its own box
          rather than the page sideways, and every column keeps its natural width instead of
          the identity column being crushed to 31px to make room for the buttons.

          The two capability markers stay because each explains an otherwise-confusing
          reading: `not accepting` is why a healthy peer shows no models, and `bearer` is the
          precondition for `poolRequireSignedPeers` — turning that on while a peer has not
          upgraded takes the pairing down in both directions.
        */}
        <SubSection title={t('HUB_POOL_CONNECTED_TITLE')} help={t('HUB_POOL_CONNECTED_HELP')} helpId="hub-pool-connected">
          {paired.length ? (
            <KpiTable
              head={
                <>
                  <Th>{t('HUB_POOL_PEER_COL_NODE')}</Th>
                  <Th>{t('HUB_POOL_FIELD_HARDWARE')}</Th>
                  <Th align="right">{t('HUB_POOL_FIELD_MODELS')}</Th>
                  <Th align="right">{t('HUB_POOL_FIELD_QUEUE')}</Th>
                  <Th>{t('HUB_POOL_FIELD_BACKENDS')}</Th>
                  <Th align="right">{t('HUB_POOL_FIELD_FAILED_CHECKS')}</Th>
                  <Th align="right">{t('HUB_POOL_FIELD_LAST_SEEN')}</Th>
                  <Th align="right">{t('HUB_POOL_PEER_COL_ACTIONS')}</Th>
                </>
              }
            >
              {paired.map((peer) => (
                <Tr key={peer.id} testId="hub-pool-peer" data={{ status: peer.status, enabled: String(peer.enabled) }}>
                  <Td className="max-w-[240px]">
                    <div className="flex flex-col gap-0.5">
                      <span className="flex flex-wrap items-center gap-1.5">
                        <span className="break-all font-medium sm:truncate">{peerLabel(peer)}</span>
                        <PeerStatusBadge
                          status={peer.status}
                          enabled={peer.enabled}
                          probeFailureKind={peer.probeFailure?.kind}
                          t={asLegacyTranslate(t)}
                        />
                        {peer.enabled && peer.lastCapabilities?.acceptingWork === false ? (
                          <RowMark testId="hub-pool-peer-not-accepting" title={t('HUB_POOL_PEER_NOT_ACCEPTING')}>
                            {t('HUB_POOL_PEER_NOT_ACCEPTING_MARK')}
                          </RowMark>
                        ) : null}
                        {peer.status !== 'pending' && peer.authMode !== 'signed' ? (
                          <RowMark testId="hub-pool-peer-bearer" title={t('HUB_POOL_PEER_BEARER_HELP')}>
                            {t('HUB_POOL_PEER_BEARER')}
                          </RowMark>
                        ) : null}
                      </span>
                      {/* The FQDN is the identity the token was issued to; the label is only a label.
                          When there is no display name, the line above already is the address. */}
                      {peer.displayName && peer.displayName !== peer.nodeFqdn ? (
                        <span className="break-all font-mono text-xs text-muted-foreground sm:truncate" title={peer.nodeFqdn}>
                          {peer.nodeFqdn}
                        </span>
                      ) : null}
                      {peer.status === 'unreachable' && peer.probeFailure?.action ? (
                        // The backend only sets `action` when "wait, it clears on its own" is false
                        // (see PoolPeerProbeFailureSummary) — this is the operator's actual next step,
                        // already worded with the exact cihub commands, not a generic hint.
                        <span
                          data-testid="hub-pool-peer-needs-repair-hint"
                          className={cn('text-xs', peer.probeFailure.kind === 'identity_changed' ? 'text-destructive' : 'text-muted-foreground')}
                        >
                          {peer.probeFailure.action}
                        </span>
                      ) : peer.status === 'unreachable' && peer.enabled ? (
                        <span data-testid="hub-pool-unreachable-hint" className="text-xs text-muted-foreground">
                          {t('HUB_POOL_UNREACHABLE_HINT', { failures: peer.consecutiveFailures })}
                        </span>
                      ) : null}
                    </div>
                  </Td>
                  <Td className="text-muted-foreground">{peer.lastCapabilities?.hardwareTier ?? t('COMMON_UNKNOWN')}</Td>
                  {/* Models on the peer's healthy engines, as its last capability report counted them; unknown until it has reported. */}
                  <Td align="right" className="tabular-nums">
                    {peer.lastCapabilities
                      ? peer.lastCapabilities.backends.reduce((sum, backend) => (backend.healthy ? sum + backend.modelsLoaded.length : sum), 0)
                      : t('COMMON_UNKNOWN')}
                  </Td>
                  {/* Dash, not 0, when the probe has not landed: an idle peer and an unread
                      counter are different facts that send an operator to different places. */}
                  <Td align="right">{typeof peer.inFlightRequests === 'number' ? String(peer.inFlightRequests) : t('COMMON_UNKNOWN')}</Td>
                  <Td
                    className="max-w-[200px] truncate text-muted-foreground"
                    title={peer.lastCapabilities?.backends.length ? backendSummary(peer.lastCapabilities.backends, asLegacyTranslate(t)) : undefined}
                  >
                    {peer.lastCapabilities?.backends.length
                      ? backendSummary(peer.lastCapabilities.backends, asLegacyTranslate(t))
                      : t('COMMON_UNKNOWN')}
                  </Td>
                  <Td align="right" className={cn('tabular-nums', (peer.consecutiveFailures ?? 0) > 0 && 'text-destructive')}>
                    {typeof peer.consecutiveFailures === 'number' ? String(peer.consecutiveFailures) : t('COMMON_UNKNOWN')}
                  </Td>
                  <Td align="right" className="whitespace-nowrap text-muted-foreground">
                    {peer.lastSeenAt ? formatHubDateTime(peer.lastSeenAt) : t('HUB_POOL_NEVER_SEEN')}
                  </Td>
                  <Td align="right">
                    <span className="flex items-center justify-end gap-2">
                      {/* Instantly reversible and NOT a revocation: both tokens and the pairing
                          survive, so this needs no dialog. Unpair, beside it, is the one that revokes. */}
                      <Switch
                        name={`hub-pool-peer-enabled-${peer.id}`}
                        data-testid="hub-pool-peer-toggle"
                        checked={peer.enabled}
                        disabled={demoMode || peerEnabledMutation.isPending}
                        onCheckedChange={(checked: boolean) => peerEnabledMutation.mutate({ id: peer.id, enabled: checked })}
                        aria-label={t('HUB_POOL_PEER_TOGGLE_NAMED', { name: peerLabel(peer) })}
                      />
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        intent="danger"
                        data-testid="hub-pool-unpair-btn"
                        aria-label={t('HUB_POOL_UNPAIR_NAMED', { name: peerLabel(peer) })}
                        disabled={demoMode}
                        loading={removeMutation.isPending && removeMutation.variables === peer.id}
                        onClick={() => setUnpairTarget(peer)}
                      >
                        {t('HUB_POOL_UNPAIR_BUTTON')}
                      </Button>
                    </span>
                  </Td>
                </Tr>
              ))}
            </KpiTable>
          ) : (
            <p className="text-sm text-muted-foreground">{t('HUB_POOL_CONNECTED_EMPTY')}</p>
          )}
        </SubSection>

        {/* ── What the pool can serve ─────────────────────────────────── */}
        {/*
          A presence MATRIX, not one bordered row per model.
          The chip list spent 47px per model — a border, `py-2` and a gap — to carry a name
          and a few node pills, and it answered the wrong question. Scanning thirty rows of
          chips, an operator cannot see which model lives on exactly ONE node, and that is
          the fact that predicts an outage: when that node goes, those models go with it.
          Nodes as columns makes it readable straight down, and the row cost drops to ~25px.
        */}
        <SubSection title={t('HUB_POOL_MODELS_TITLE')} help={t('HUB_POOL_MODELS_HELP')} helpId="hub-pool-models">
          {models.length ? (
            <details className="group" open>
              <summary className="flex w-fit cursor-pointer list-none items-center gap-2 rounded-md text-sm text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring [&::-webkit-details-marker]:hidden">
                <ChevronRight className="h-4 w-4 shrink-0 transition-transform group-open:rotate-90" />
                {/* Two plural forms, so a one-node pool doesn't read "1 nodes". */}
                {t('HUB_POOL_MODELS_COUNT', {
                  models: t('HUB_POOL_MODELS_COUNT_MODELS', { count: models.length }),
                  nodes: t('HUB_POOL_MODELS_COUNT_NODES', { count: poolNodes.length }),
                })}
                {/* Stated on the collapsed summary too — it is the reason to open it. */}
                {soleSourced > 0 ? <span className="text-warning">{t('HUB_POOL_MODELS_SOLE_SOURCED', { count: soleSourced })}</span> : null}
              </summary>
              <div className="mt-2 space-y-2">
                <Input
                  type="search"
                  name="hubPoolModelFilter"
                  data-testid="hub-pool-model-filter"
                  className="max-w-sm"
                  placeholder={t('HUB_POOL_MODELS_FILTER')}
                  value={modelFilter}
                  onChange={(event) => setModelFilter(event.target.value)}
                />
                <KpiTable
                  head={
                    <>
                      <Th>{t('HUB_POOL_MODELS_COL_MODEL')}</Th>
                      {asMatrix ? (
                        poolNodes.map((node, index) => (
                          <Th key={node} id={`hub-pool-model-col-${index}`} align="right">
                            {node}
                          </Th>
                        ))
                      ) : (
                        <Th>{t('HUB_POOL_MODELS_COL_NODES')}</Th>
                      )}
                    </>
                  }
                >
                  {shownModels.length === 0 ? (
                    <TableEmpty colSpan={asMatrix ? poolNodes.length + 1 : 2}>{t('HUB_POOL_MODELS_NO_MATCH')}</TableEmpty>
                  ) : (
                    shownModels.map((entry) => {
                      const sole = entry.nodes.length === 1;

                      return (
                        <Tr key={entry.model} testId="hub-pool-model" data={{ model: entry.model, nodes: entry.nodes.join(',') }}>
                          <Td className="max-w-[220px] font-mono" title={entry.model}>
                            <span className="flex items-center gap-1.5">
                              <span className="truncate">{entry.model}</span>
                              {/* Only one node can serve this. Marked on the row rather than
                                  left to be inferred from counting dots. */}
                              {sole ? <StatusDot tone="warn" className="h-1.5 w-1.5 shrink-0" /> : null}
                            </span>
                          </Td>
                          {asMatrix ? (
                            poolNodes.map((node, index) => {
                              const present = entry.nodes.includes(node);
                              const presence = present
                                ? t(sole ? 'HUB_POOL_MODELS_ONLY_HERE' : 'HUB_POOL_MODELS_HERE')
                                : t('HUB_POOL_MODELS_NOT_HERE');
                              return (
                                <Td key={node} align="right" headers={`hub-pool-model-col-${index}`}>
                                  <span className="inline-flex items-center justify-end gap-1.5">
                                    {present ? <StatusDot tone={sole ? 'warn' : 'ok'} /> : <span className="text-muted-foreground/40">·</span>}
                                    <span>{presence}</span>
                                  </span>
                                </Td>
                              );
                            })
                          ) : (
                            <Td className="text-muted-foreground" title={entry.nodes.join(', ')}>
                              {entry.nodes.join(', ')}
                            </Td>
                          )}
                        </Tr>
                      );
                    })
                  )}
                </KpiTable>
              </div>
            </details>
          ) : (
            <p className="text-sm text-muted-foreground">{t('HUB_POOL_MODELS_EMPTY')}</p>
          )}
        </SubSection>

        {/* ── Recent routing ──────────────────────────────────────────── */}
        {/*
          The routing log as a table. It was one bordered `<li>` per request at ~57px, so
          twenty requests cost 1,134px — more than a screen, for a list whose whole job is
          to be skimmed. Columns make it skimmable and drop the row to ~25px.

          The two facts the old rows carried as extra lines survive as markers, because
          both change what an operator concludes: a PIN is why everything landed on one
          node when the ranker would not have chosen it, and a failover chain is why one
          request touched three nodes. They are markers with titles rather than lines, so
          they cost nothing on the rows that do not have them — which is almost all of them.
        */}
        <SubSection title={t('HUB_POOL_ROUTING_TITLE')} help={t('HUB_POOL_ROUTING_HELP')} helpId="hub-pool-routing">
          {routingLog?.entries.length ? (
            <div className="space-y-2">
              <p className="text-xs text-muted-foreground">
                {t('HUB_POOL_ROUTING_SUMMARY', {
                  served: routingLog.summary.served,
                  failed: routingLog.summary.failed,
                  failovers: routingLog.summary.failovers,
                })}
              </p>
              <KpiTable
                head={
                  <>
                    <Th>{t('HUB_POOL_ROUTING_COL_WHEN')}</Th>
                    <Th>{t('HUB_POOL_ROUTING_COL_NODE')}</Th>
                    <Th>{t('HUB_POOL_ROUTING_COL_MODEL')}</Th>
                    <Th>{t('HUB_POOL_ROUTING_COL_ENGINE')}</Th>
                    <Th align="right">{t('HUB_POOL_ROUTING_COL_CANDIDATES')}</Th>
                    <Th align="right">{t('HUB_POOL_ROUTING_COL_RESULT')}</Th>
                  </>
                }
              >
                {/* Settled through the dashboard's helpers, never the raw outcome: a Hub built before
                    refusals settled `failed` still writes `served` for a 4xx, and this table read
                    those as served in a few ms while the dashboard, reading the same log, called
                    them refused. */}
                {routingLog.entries.map((entry) => (
                  <Tr
                    key={`${entry.at}-${entry.path}-${entry.node ?? 'none'}`}
                    testId="hub-pool-routing-entry"
                    data={{
                      direction: entry.direction,
                      outcome: settledOutcome(entry),
                      ...(isRefused(entry) ? { refused: String(entry.status ?? '') } : {}),
                      ...(outputFault(entry) ? { badoutput: outputFault(entry) ?? '' } : {}),
                      ...(entry.pin ? { pinned: 'true' } : {}),
                      ...(entry.failedOverFrom.length ? { failedover: entry.failedOverFrom.join(',') } : {}),
                    }}
                  >
                    <Td className="whitespace-nowrap tabular-nums text-muted-foreground">{formatHubDateTime(entry.at)}</Td>
                    <Td className="max-w-[180px]">
                      <span className="flex items-center gap-1.5">
                        <ArrowRightLeft
                          className={cn('h-3 w-3 shrink-0', entry.direction === 'outbound' ? 'text-primary' : 'text-muted-foreground')}
                          aria-hidden="true"
                        />
                        <span className="truncate">
                          {entry.direction === 'outbound'
                            ? entry.node === LOCAL_NODE_KEY
                              ? t(settledOutcome(entry) === 'served' ? 'HUB_POOL_ROUTING_LOCAL_SERVED' : 'HUB_POOL_ROUTING_LOCAL_SENT')
                              : t('HUB_POOL_ROUTING_OUTBOUND', { node: entry.node ?? t('HUB_POOL_ROUTING_NO_NODE') })
                            : t('HUB_POOL_ROUTING_INBOUND', { node: entry.node ?? t('HUB_POOL_ROUTING_NO_NODE') })}
                        </span>
                        {/* Named on the row it shaped: an operator seeing everything land on one
                            node cannot otherwise tell a pin from the ranker deciding the same. */}
                        {entry.pin ? (
                          <RowMark testId="hub-pool-routing-pinned" title={t('HUB_POOL_ROUTING_PINNED')}>
                            {t('HUB_POOL_ROUTING_PIN_MARK')}
                          </RowMark>
                        ) : null}
                        {/* One entry per request, so a failover is a chain here, not a run of rows. */}
                        {entry.failedOverFrom.length ? (
                          <RowMark
                            testId="hub-pool-routing-failover"
                            tone="warn"
                            title={t('HUB_POOL_ROUTING_FAILOVER', {
                              // With what each answered, where the Hub says: which nodes refused is half of it, why is the rest.
                              nodes: entry.attempts?.length
                                ? entry.attempts.map((attempt) => `${routingNodeName(attempt.node)} (${attempt.reason})`).join(' → ')
                                : entry.failedOverFrom.map(routingNodeName).join(' → '),
                            })}
                          >
                            {t('HUB_POOL_ROUTING_FAILOVER_MARK', { count: entry.failedOverFrom.length })}
                          </RowMark>
                        ) : null}
                      </span>
                    </Td>
                    <Td className="max-w-[160px] truncate font-mono text-muted-foreground" title={entry.model ?? entry.path}>
                      {entry.model ?? entry.path}
                    </Td>
                    <Td className="max-w-[120px] truncate font-mono text-muted-foreground" title={entry.backend ?? undefined}>
                      {entry.backend ?? '—'}
                    </Td>
                    <Td align="right" className="tabular-nums text-muted-foreground">
                      {entry.candidates > 0 ? entry.candidates : '—'}
                    </Td>
                    <Td
                      align="right"
                      className={cn('whitespace-nowrap', settledOutcome(entry) === 'failed' ? 'font-medium text-warning' : 'text-muted-foreground')}
                    >
                      <RoutingResult entry={entry} t={asLegacyTranslate(t)} />
                    </Td>
                  </Tr>
                ))}
              </KpiTable>
            </div>
          ) : (
            <p className="text-sm text-muted-foreground">{t('HUB_POOL_ROUTING_EMPTY')}</p>
          )}
        </SubSection>

        {/* ── Pairing PIN and this node's identity ────────────────────── */}
        <SubSection title={t('HUB_POOL_PIN_TITLE')} help={t('HUB_POOL_PIN_HELP')} helpId="hub-pool-pin">
          <div className="space-y-3">
            {status.localNode.identity?.identityError ? (
              /* Surfaced exactly the way `capabilitiesError` is: identity bootstrap degrades and
                 reports rather than throwing, so a Hub whose JWT_SECRET was regenerated over a
                 retained volume still boots, still verifies its peers, and says why it cannot sign. */
              <p data-testid="hub-pool-identity-error" className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs">
                {t('HUB_POOL_IDENTITY_ERROR', { error: status.localNode.identity.identityError })}
              </p>
            ) : (
              <p className="font-mono text-[13px] text-muted-foreground" data-testid="hub-pool-local-fingerprint">
                {t('HUB_POOL_LOCAL_FINGERPRINT', { fingerprint: status.localNode.identity?.publicKeyFingerprint ?? '—' })}
              </p>
            )}

            {mintedPin ? (
              <div className="flex flex-col gap-2 rounded-md border px-3 py-2 sm:flex-row sm:items-center sm:justify-between sm:gap-3">
                {/* The only place the digits are ever rendered: they came back from the mint call and
                    are held in this component's state, never re-fetched. A reload loses them, which
                    is correct — the operator mints a new one. */}
                <span>
                  <span className="block font-mono text-2xl" data-testid="hub-pool-minted-pin">
                    {mintedPin.pin}
                  </span>
                  {mintedPin.expiresAt ? (
                    <time dateTime={mintedPin.expiresAt} className="text-xs text-muted-foreground" data-testid="hub-pool-minted-pin-expiry">
                      {t('HUB_POOL_PIN_EXPIRES', { time: formatHubDateTime(mintedPin.expiresAt) })}
                    </time>
                  ) : null}
                </span>
                <Button type="button" size="sm" variant="outline" disabled={demoMode} onClick={() => cancelPinMutation.mutate()}>
                  {t('HUB_POOL_PIN_CANCEL_BUTTON')}
                </Button>
              </div>
            ) : (
              <div className="flex items-center justify-between gap-3">
                <span className="text-sm text-muted-foreground" data-testid="hub-pool-pin-state">
                  {status.pairingPin?.active && status.pairingPin.expiresAt && new Date(status.pairingPin.expiresAt).getTime() > Date.now() ? (
                    <>
                      {t('HUB_POOL_PIN_ACTIVE_ELSEWHERE')}{' '}
                      <time dateTime={status.pairingPin.expiresAt} data-testid="hub-pool-pin-expiry">
                        {t('HUB_POOL_PIN_EXPIRES', { time: formatHubDateTime(status.pairingPin.expiresAt) })}
                      </time>
                    </>
                  ) : (
                    t('HUB_POOL_PIN_NONE')
                  )}
                </span>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  data-testid="hub-pool-mint-pin-btn"
                  disabled={demoMode}
                  loading={mintPinMutation.isPending}
                  onClick={() => mintPinMutation.mutate()}
                >
                  {t('HUB_POOL_PIN_MINT_BUTTON')}
                </Button>
              </div>
            )}
          </div>
        </SubSection>

        {/* ── Discovery and pairing ───────────────────────────────────── */}
        <SubSection
          title={t('HUB_POOL_DISCOVERABLE_TITLE')}
          help={t('HUB_POOL_DISCOVERABLE_HELP')}
          helpId="hub-pool-discoverable"
          actions={
            <>
              {/* Not disabled while it runs: that would drop keyboard focus, and `cancelRefetch: false` keeps a second press
                  from restarting a scan that probes every device on the tailnet. */}
              <Button
                type="button"
                size="sm"
                variant="ghost"
                data-testid="hub-pool-rescan-btn"
                aria-busy={scanningDiscoverable || undefined}
                onClick={() => void rescanDiscoverable({ cancelRefetch: false })}
              >
                <RefreshCw className={cn('mr-1.5 h-3.5 w-3.5', scanningDiscoverable && 'animate-spin')} aria-hidden="true" />
                {t('HUB_POOL_SETUP_FIND_RESCAN')}
              </Button>
              {/* The callout above covers a pool with nothing paired. Once a Hub is paired it is gone, so this is how the
                  guide stays reachable for the second, third and fourth Hub. */}
              {paired.length > 0 && !envLocked ? (
                <Button type="button" size="sm" variant="outline" data-testid="hub-pool-add-hub-btn" disabled={demoMode} onClick={openGuideAtScan}>
                  {t('HUB_POOL_SETUP_SUCCESS_ADD')}
                </Button>
              ) : null}
            </>
          }
        >
          {/* The digits from the other Hub's screen. Same block as Pair: a short PIN used to be
              dropped on the way out, and the field lived under Generate PIN instead of here. */}
          <Input
            className="max-w-xs"
            name="hubPoolPairingPin"
            value={pairingPinInput}
            inputMode="numeric"
            autoComplete="off"
            maxLength={6}
            data-testid="hub-pool-pin-input"
            label={t('HUB_POOL_PIN_INPUT_LABEL')}
            placeholder={t('HUB_POOL_PIN_INPUT_PLACEHOLDER')}
            error={pairingPinError ? t('HUB_POOL_PIN_INPUT_INVALID') : undefined}
            onChange={(event) => {
              setPairingPinInput(event.target.value.replace(/\D/g, '').slice(0, 6));
              setPairingPinError(false);
            }}
          />
          {/* `tailscaleAdminApiConfigured` covers one of three sources: the daemon peer map and the
              Portal registry need no credential, and neither RESULT is reported by `GET status`. The
              two fields that come close — `localNode.tailscaleConnected` (rendered above) and
              `localNode.tailnet` — are preconditions, not results, and nothing reports the Portal
              leg at all. So this branch cannot mean "discovery is off", and
              HUB_POOL_DISCOVERY_UNCONFIGURED must not claim it does — nor that the list came back
              empty, since `discoverable` is also undefined while its query is in flight or errored.
              It is the one hint the status response can honestly offer, and nothing more. */}
          {status.tailscaleAdminApiConfigured || discoverable?.length ? (
            discoverable?.length ? (
              <div className="space-y-2">
                {/* One list with rules between rows, not a bordered box per Hub: a fleet tailnet
                    answers with sixteen, which was a screen of identical Pair buttons. */}
                <ul className="divide-y divide-border rounded-md border border-border">
                  {(showAllDiscoverable ? discoverable : discoverable.slice(0, DISCOVERABLE_VISIBLE)).map((device) =>
                    // Keyed on the FQDN, not the Tailscale device id: the FQDN is unique across this
                    // list by construction, and it is the value the Pair button posts.
                    isUnverifiedCandidate(device) ? (
                      // No Pair button, by design: nothing on this row was attested by anyone.
                      <li
                        key={device.nodeFqdn}
                        data-testid="hub-pool-discoverable-unverified"
                        className="flex items-center justify-between gap-3 bg-muted/10 px-3 py-2"
                      >
                        <span className="min-w-0">
                          <span className="block break-all font-mono text-[13px] sm:truncate">{device.hostname}</span>
                          {device.address ? <span className="block break-all font-mono text-xs text-muted-foreground">{device.address}</span> : null}
                        </span>
                        <HintText
                          id={`hub-pool-unverified-${device.nodeFqdn}`}
                          hint={t('HUB_POOL_DISCOVERABLE_UNVERIFIED_HELP')}
                          className="shrink-0 cursor-help text-xs text-warning underline decoration-dotted underline-offset-2"
                        >
                          {t('HUB_POOL_DISCOVERABLE_UNVERIFIED')}
                        </HintText>
                      </li>
                    ) : (
                      <li key={device.nodeFqdn} className="flex items-center justify-between gap-3 px-3 py-1.5">
                        <span className="min-w-0 break-all font-mono text-[13px] sm:truncate" title={device.nodeFqdn}>
                          {device.hostname}
                        </span>
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          disabled={demoMode || pairMutation.isPending}
                          loading={pairMutation.isPending && pairMutation.variables === device.nodeFqdn}
                          onClick={() => requestPair(device.nodeFqdn)}
                        >
                          {pairMutation.isPending && pairMutation.variables === device.nodeFqdn ? t('HUB_POOL_PAIRING') : t('HUB_POOL_PAIR_BUTTON')}
                        </Button>
                      </li>
                    ),
                  )}
                </ul>
                {discoverable.length > DISCOVERABLE_VISIBLE ? (
                  <Button
                    type="button"
                    size="sm"
                    variant="link"
                    className="h-auto px-0"
                    data-testid="hub-pool-discoverable-toggle"
                    aria-expanded={showAllDiscoverable}
                    onClick={() => setShowAllDiscoverable((shown) => !shown)}
                  >
                    {showAllDiscoverable
                      ? t('HUB_POOL_DISCOVERABLE_SHOW_FEWER')
                      : t('HUB_POOL_DISCOVERABLE_SHOW_ALL', { count: discoverable.length })}
                  </Button>
                ) : null}
              </div>
            ) : (
              <p className="text-sm text-muted-foreground">
                {t('HUB_POOL_DISCOVERABLE_EMPTY_SHORT')}
                <Hint id="hub-pool-discoverable-empty" hint={t('HUB_POOL_DISCOVERABLE_EMPTY')} />
              </p>
            )
          ) : (
            <p
              data-testid="hub-pool-discovery-unconfigured"
              className="rounded-md border border-border/70 bg-muted/30 px-3 py-2.5 text-sm text-muted-foreground"
            >
              {t('HUB_POOL_DISCOVERY_UNCONFIGURED_SHORT')}
              <Hint id="hub-pool-discovery-unconfigured-hint" hint={t('HUB_POOL_DISCOVERY_UNCONFIGURED')} />
            </p>
          )}
        </SubSection>

        {pairingWaiting ? null : pendingBlock}
      </CardContent>

      <Dialog open={!!unpairTarget} onOpenChange={(open) => !open && setUnpairTarget(null)}>
        <DialogContent type="danger" size="sm">
          <DialogHeader>
            <DialogTitle>{t('HUB_POOL_UNPAIR_BUTTON')}</DialogTitle>
          </DialogHeader>
          <DialogDescription className="py-2">
            {unpairTarget ? t('HUB_POOL_UNPAIR_CONFIRM', { name: peerLabel(unpairTarget) }) : null}
            {/* A pin naming this peer is not deleted with it — it simply stops matching anything, so
                say so here rather than letting routing quietly go back to the ranker unexplained. */}
            {unpairTarget && pinnedPeerIds.has(unpairTarget.id) ? (
              <span data-testid="hub-pool-unpair-pins-warning" className="mt-2 block">
                {t('HUB_POOL_UNPAIR_CONFIRM_PINS')}
              </span>
            ) : null}
          </DialogDescription>
          <DialogFooter>
            <Button variant="ghost" onClick={() => setUnpairTarget(null)} disabled={removeMutation.isPending}>
              {t('COMMON_CANCEL')}
            </Button>
            <Button
              intent="danger"
              data-testid="hub-pool-unpair-confirm-btn"
              loading={removeMutation.isPending}
              onClick={() => unpairTarget && removeMutation.mutate(unpairTarget.id)}
            >
              {t('HUB_POOL_UNPAIR_BUTTON')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Mounted outside every conditional above, so the callout going away once the first Hub is paired cannot unmount the guide mid-flow. */}
      <LazyPoolSetupWizard open={setupWizard.isOpen} onOpenChange={setupWizard.toggle} startAt={setupStartAt} />
    </Card>
  );
};
