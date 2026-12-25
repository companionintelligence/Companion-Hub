import { useCallback, useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router';
import { GetHelpLink } from '@/components/get-help-link/get-help-link';
import { Button } from '@/components/ui/Button';
import { Alert, AlertDescription, AlertIcon } from '@/components/ui/Alert/Alert';
import { QrCode } from '@/components/ui/qr-code';
import { AlertCircle, CheckCircle2, ChevronRight, Copy, Loader2, QrCode as QrCodeIcon } from 'lucide-react';
import {
  fetchDeviceRegistrationInfoResult,
  fetchRegistrationStateDrift,
  fetchRegistrationStatusResult,
  markRegistrationRestoreIntentDetailed,
  pairWithCode,
  readSetupCodeFromDesktop,
  adoptSetupCodeFromUrl,
  getRegistrationSetupCode,
  setRegistrationSetupCode,
  SETUP_CODE_REQUIRED,
  prepareFreshRegistrationDetailed,
  probeRegistrationDomain,
} from '@/lib/registration-api';
import type { RegistrationStatus } from '@/lib/registration-status';
import {
  isHubStarting,
  isRegistrationOperational,
  isRegistrationPending,
  requiresDeviceRegistration,
  requiresPortalRePairing,
} from '@/lib/registration-status';
import { cacheRegistrationStatus, clearRegistrationCache } from '@/lib/registration-cache';
import { toast } from 'sonner';
import { HintText, LabelWithHint } from '@/components/ui/field-hint/field-hint';
import {
  REGISTRATION_ACCOUNT_HINT,
  REGISTRATION_DEVICE_ID_HINT,
  REGISTRATION_DNS_HINT,
  REGISTRATION_PAIRING_CODE_HINT,
  REGISTRATION_PROVISIONING_HINT,
} from '@/components/hub-status/hub-status-tooltips';
import { forgetPendingPairingCode, normalizePairingCode, resolvePendingPairingCode, stashPendingPairingCode } from '@/lib/deep-link-pair';
import { addHubBreadcrumb, setHubSentryDeviceId } from '@/lib/sentry';
import { getStoredDriftChoice, storeDriftChoice, type RegistrationDriftChoice, type RegistrationStateDrift } from '@/lib/registration-state-drift';
import {
  RegistrationFreshBanner,
  RegistrationMoveBanner,
  RegistrationRestoreBanner,
  RegistrationStateDriftDialog,
} from '@/modules/auth/components/registration-state-drift-dialog';
import { useTranslation } from 'react-i18next';
import { RegistrationLinkCodeDialog } from '@/modules/auth/components/registration-link-code-dialog';
import { RegistrationMoveDialog } from '@/modules/auth/components/registration-move-dialog';

const DEFAULT_PORTAL_URL = (
  (import.meta.env.CI_CLOUD_URL as string | undefined)?.trim() ||
  (import.meta.env.CI_HUB_ENVIRONMENT === 'production' ? 'https://hub.ci.computer' : 'https://hub.companionintelligence.com')
).replace(/\/+$/, '');
const STATUS_POLL_INTERVAL_MS = 3000;
const HEADLESS_POLL_INTERVAL_MS = 5000; // Poll less often while waiting for external registration.
/**
 * How long the poll waits on a status check before it starts another. The API client sets no timeout,
 * so a request that never settles would otherwise stop the poll for good.
 */
const STATUS_CHECK_GIVE_UP_MS = 60_000;
/**
 * How long a Hub may say `starting` before the page says it is taking long. A paired Hub without its
 * tunnel token file restarts the tunnel first, which takes seconds; a database that never answers keeps
 * it there for good (#2590).
 */
const STARTING_SLOW_HINT_MS = 30_000;
/**
 * How long the desktop app's first status check waits for the setup code the app reads from the Hub's
 * data directory. An IPC round trip, so it is there long before this.
 */
const DESKTOP_SETUP_CODE_WAIT_MS = 3000;
const DOMAIN_PROBE_INTERVAL_MS = 5000;
const MAX_DOMAIN_PROBE_ATTEMPTS = 60;
const REQUIRED_CONSECUTIVE_PROBES = 2;

/** Status lines the probe and the pairing step set. A fixed sentence stays until one of these is set. */
const LIVE_REGISTRATION_STATUS_KEYS = new Set([
  'DEVICE_REGISTRATION_PROVISIONING_STATUS',
  'DEVICE_REGISTRATION_LOCAL_SETUP_COMPLETE_CHECKING_PUBLIC_URL',
  'DEVICE_REGISTRATION_PUBLIC_URL_READY_REDIRECTING',
  'DEVICE_REGISTRATION_WAITING_DNS_PROPAGATION',
  'DEVICE_REGISTRATION_STILL_WAITING_PUBLIC_URL',
  'DEVICE_REGISTRATION_PUBLIC_ROUTE_PROPAGATING_REDIRECTING_LOCAL',
  'DEVICE_REGISTRATION_COMPLETE_LOADING_LOCAL',
  'DEVICE_REGISTRATION_LOCAL_READY_PUBLIC_NEEDS_ATTENTION_REDIRECTING',
  'DEVICE_REGISTRATION_COMPLETE_REDIRECTING_LOCAL',
]);

/** Public-URL checks that are still in progress, as opposed to a redirect that is about to happen. */
const PUBLIC_URL_WAIT_KEYS = new Set([
  'DEVICE_REGISTRATION_LOCAL_SETUP_COMPLETE_CHECKING_PUBLIC_URL',
  'DEVICE_REGISTRATION_WAITING_DNS_PROPAGATION',
  'DEVICE_REGISTRATION_STILL_WAITING_PUBLIC_URL',
]);

function buildPortalPairingRedirectPath(deviceId: string | null): string {
  const params = new URLSearchParams({ add_device: '1' });
  if (deviceId) {
    params.set('hub_device_id', deviceId);
  }
  return `/home?${params.toString()}`;
}

function buildPortalSignupUrl(portalBaseUrl: string, deviceId: string | null): string {
  const redirect = buildPortalPairingRedirectPath(deviceId);
  return `${portalBaseUrl.replace(/\/+$/, '')}/signup?redirect=${encodeURIComponent(redirect)}`;
}

type PairingTarget = {
  domain?: string;
  subdomain?: string;
};

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** The Portal already has a device for this computer, and the Hub sent no key that proves it is that device. */
const DEVICE_PROOF_REQUIRED = 'DEVICE_PROOF_REQUIRED';

/** This Hub proved itself with its key, but it is in another organization: pairing moves it, so ask first. */
const DEVICE_MOVE_CONFIRMATION_REQUIRED = 'DEVICE_MOVE_CONFIRMATION_REQUIRED';

/**
 * The message for a refused pairing.
 *
 * The Portal's own text describes its API rather than what to do in the Portal,
 * so refusals with a known code get plain instructions. A missing or unknown
 * code, as from a Portal that predates it, keeps the Portal's message.
 */
function pairingRefusalMessage(data: { code?: string; message?: string }, t: (key: string) => string): string {
  switch (data.code) {
    case DEVICE_PROOF_REQUIRED:
      return t('DEVICE_REGISTRATION_PAIRING_PORTAL_HAS_DEVICE');
    case 'DEVICE_REGISTERED_ELSEWHERE':
      return t('DEVICE_REGISTRATION_PAIRING_REGISTERED_ELSEWHERE');
    case 'PAIRING_CODE_WRONG_DEVICE':
      return t('DEVICE_REGISTRATION_PAIRING_CODE_WRONG_DEVICE');
    case DEVICE_MOVE_CONFIRMATION_REQUIRED:
      return t('DEVICE_REGISTRATION_PAIRING_MOVE_REQUIRED');
    default:
      return typeof data.message === 'string' && data.message ? data.message : t('DEVICE_REGISTRATION_FAILED');
  }
}

/**
 * Provides a QR code for headless appliances and SSH sessions that cannot open
 * the sign-in or account-creation links locally.
 *
 * Keep the code and fallback URL behind a disclosure so they do not stretch the
 * first panel beyond the otherwise balanced two-column layout.
 */
function ScanQrDisclosure({ value, label, summaryLabel }: { value: string; label: string; summaryLabel: string }) {
  const [open, setOpen] = useState(false);

  return (
    <>
      <button
        type="button"
        aria-expanded={open}
        aria-label={summaryLabel}
        onClick={() => setOpen((current) => !current)}
        className="flex h-10 shrink-0 cursor-pointer items-center justify-center gap-1.5 rounded-md border border-border/70 bg-background/40 px-3 text-xs font-medium text-foreground transition-colors hover:bg-accent hover:text-accent-foreground md:h-11"
      >
        <QrCodeIcon className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden />
        {label}
      </button>
      {open ? (
        <div className="mt-4 flex w-full justify-center">
          {/*
            Omit `mark` because the logo and level-H correction increase the QR
            version for these long URLs. Pin the code at 200 px to keep each
            module large enough to scan on a headless setup screen.
          */}
          <QrCode value={value} fallback={value} size={200} bare />
        </div>
      ) : null}
    </>
  );
}

function getProgressCopy(status: RegistrationStatus | null, redirectStatusKey: string, t: (key: string) => string) {
  const liveStatus = LIVE_REGISTRATION_STATUS_KEYS.has(redirectStatusKey) ? t(redirectStatusKey) : undefined;
  if (!status) {
    return {
      title: t('DEVICE_REGISTRATION_CHECKING_STATUS'),
      description: liveStatus ?? t('DEVICE_REGISTRATION_PLEASE_WAIT'),
      hint: undefined as string | undefined,
    };
  }

  switch (status.phase) {
    case 'paired':
      return {
        title: t('DEVICE_REGISTRATION_PROVISIONING_YOUR_DOMAIN'),
        description: liveStatus ?? t('DEVICE_REGISTRATION_PROVISIONING_YOUR_DOMAIN_DESC'),
        hint: t(REGISTRATION_PROVISIONING_HINT),
      };
    case 'provisioning':
      return {
        title: t('DEVICE_REGISTRATION_SETTING_UP_HUB'),
        description: liveStatus ?? t('DEVICE_REGISTRATION_SETTING_UP_HUB_DESC'),
        hint: t(REGISTRATION_DNS_HINT),
      };
    case 'degraded':
      return {
        title: t('DEVICE_REGISTRATION_HUB_SETUP_NEEDS_ATTENTION'),
        description: liveStatus ?? t(redirectStatusKey),
        hint: undefined,
      };
    default:
      return {
        title: PUBLIC_URL_WAIT_KEYS.has(redirectStatusKey) ? t('DEVICE_REGISTRATION_SETTING_UP_HUB') : t('DEVICE_REGISTRATION_COMPLETE'),
        description: liveStatus ?? t(redirectStatusKey),
        hint: PUBLIC_URL_WAIT_KEYS.has(redirectStatusKey) ? t(REGISTRATION_DNS_HINT) : undefined,
      };
  }
}

export default function DeviceRegistrationPage() {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const [deviceId, setDeviceId] = useState<string | null>(null);
  const [portalBaseUrl, setPortalBaseUrl] = useState<string>(DEFAULT_PORTAL_URL);
  const [registrationUrl, setRegistrationUrl] = useState<string | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [deviceInfoError, setDeviceInfoError] = useState<string | null>(null);
  const [statusError, setStatusError] = useState<string | null>(null);

  const [registrationStatus, setRegistrationStatus] = useState<RegistrationStatus | null>(null);
  const [pairingCode, setPairingCode] = useState('');
  const [isPairing, setIsPairing] = useState(false);
  const [pairingError, setPairingErrorState] = useState<string | null>(null);
  /**
   * The error under the pairing form, for the status poll, which runs outside render. Set together with
   * the state: a poll that lands between a failed attempt and the next render must already see it.
   */
  const pairingErrorRef = useRef<string | null>(null);
  const setPairingError = useCallback((message: string | null) => {
    pairingErrorRef.current = message;
    setPairingErrorState(message);
  }, []);
  /** A pairing the Portal will only finish as a move, waiting for the person's yes. */
  const [moveConfirmation, setMoveConfirmation] = useState<{ code: string; organizationName: string | null } | null>(null);
  // A code a `cihub://pair` link brought, waiting for the person's yes (RegistrationLinkCodeDialog).
  const [linkCode, setLinkCode] = useState<string | null>(null);
  const [redirectStatusKey, setRedirectStatusKey] = useState('DEVICE_REGISTRATION_SETTING_UP_HUB_ELLIPSIS');
  /** True while this page is checking the public URL after pairing, which can take several minutes. */
  const [followingPublicUrl, setFollowingPublicUrl] = useState(false);
  /** The Hub has said `starting` for longer than STARTING_SLOW_HINT_MS. */
  const [startingTooLong, setStartingTooLong] = useState(false);

  const pairingInputRef = useRef<HTMLInputElement>(null);
  const pendingPairTargetRef = useRef<PairingTarget | null>(null);
  const pairingInProgressRef = useRef(false);
  const completionStartedRef = useRef(false);
  const lastStatusFetchSucceededRef = useRef(false);
  /**
   * When each status check still waiting for the Hub started. The poll skips its turn while one of them
   * is younger than STATUS_CHECK_GIVE_UP_MS, so a check that never answers holds it back only that long.
   */
  const statusChecksInFlightRef = useRef(new Set<{ startedAt: number }>());
  const deepLinkPairAttemptRef = useRef<string | null>(null);
  const [pendingDeepLinkCode, setPendingDeepLinkCode] = useState<string | null>(null);
  const [stateDrift, setStateDrift] = useState<RegistrationStateDrift | null>(null);
  const [driftDialogOpen, setDriftDialogOpen] = useState(false);
  const [portalHasDevice, setPortalHasDevice] = useState(false);
  const [driftChoice, setDriftChoice] = useState<RegistrationDriftChoice | null>(() => getStoredDriftChoice());
  const [isPreparingFresh, setIsPreparingFresh] = useState(false);
  // An unpaired Hub asks for its setup code before it pairs from anywhere but its own machine. The
  // link `cihub setup-code` prints carries it, and so does the desktop app; otherwise it is typed in.
  const [setupCodeInput, setSetupCodeInput] = useState(() => adoptSetupCodeFromUrl() ?? getRegistrationSetupCode() ?? '');
  const [setupCodeRequired, setSetupCodeRequiredState] = useState(false);
  /**
   * The Hub is asking for its setup code and has not accepted one, for the status poll, which runs
   * outside render. Reconnect this Hub waits while it is true. Every choice in it needs the code and
   * the dialog covers the field that takes it. True until the Hub has answered for the code held now:
   * a device-id check that failed, or whose answer was for another code, has accepted nothing.
   */
  const setupCodeRequiredRef = useRef(true);
  const setSetupCodeRequired = useCallback((required: boolean) => {
    setupCodeRequiredRef.current = required;
    setSetupCodeRequiredState(required);
  }, []);
  // Once the Hub has asked, the field stays, and says so when the Hub accepts the code. Hiding it
  // then read as the field vanishing. A code from the link or the desktop app is never asked for.
  const [setupCodeAsked, setSetupCodeAsked] = useState(false);
  /** The Hub turned down the code in the field; it is not sent again until the person edits it. */
  const setupCodeRejectedRef = useRef(false);
  /**
   * Every code the Hub has turned down while this page was open. The desktop app's code is read again
   * when the Hub asks for one the page doesn't hold, but never sent again once turned down. An app that
   * reads another Hub's data directory would otherwise send its wrong code every few seconds. Each one
   * counts towards the Hub's lockout.
   */
  const refusedSetupCodesRef = useRef(new Set<string>());
  /** What is wrong with the setup code, shown at its own field rather than at the pairing code's. */
  const [setupCodeError, setSetupCodeError] = useState<string | null>(null);
  const isTauri = '__TAURI_INTERNALS__' in window;
  const canOfferDeepLinkCode = isTauri && !isLoading && (!registrationStatus || requiresDeviceRegistration(registrationStatus));

  /**
   * `sentCode` is the code this check carries: the one stored when the status check that asks for it
   * started. Another can be stored while it is out: the desktop app's, or one typed in. A check that
   * carried an older code, or none, says nothing about that one. Taking its refusal as one dropped the
   * desktop app's good code. And a check that started before a code was typed sends none, so a
   * wrong code goes to the Hub once, from the check the field starts, not twice.
   */
  const loadDeviceInfo = useCallback(
    async function loadDeviceInfo(sentCode: string | null): Promise<void> {
      try {
        const deviceResult = await fetchDeviceRegistrationInfoResult(sentCode);
        if (!deviceResult.ok) {
          addHubBreadcrumb('Device registration page could not load device info', { status: deviceResult.status });
          setDeviceInfoError(t('DEVICE_REGISTRATION_DEVICE_INFO_FAILED'));
          return;
        }

        const deviceData = (deviceResult.data ?? {}) as {
          device_id?: string;
          ci_cloud_url?: string;
          registration_url?: string | null;
          setup_code_required?: boolean;
        };
        setDeviceId(deviceData.device_id ?? null);
        setHubSentryDeviceId(deviceData.device_id);
        const base = deviceData.ci_cloud_url?.trim();
        if (base) {
          setPortalBaseUrl(base.replace(/\/+$/, ''));
        }
        setDeviceInfoError(null);
        if (getRegistrationSetupCode() !== sentCode) {
          // A check that carries the code stored now is out already, or goes with the next poll.
          return;
        }

        const required = deviceData.setup_code_required === true;
        if (required && !sentCode && isTauri) {
          // The app read the code when this page opened. On the Hub's first start the window can open
          // before the Hub has written it, when that read finds none. Read it again before asking anyone.
          const desktopCode = await readSetupCodeFromDesktop();
          if (getRegistrationSetupCode() !== sentCode) {
            // A code was stored while the app read. The check that stored it answers for it.
            return;
          }
          if (desktopCode && !refusedSetupCodesRef.current.has(desktopCode)) {
            setRegistrationSetupCode(desktopCode);
            setSetupCodeInput(desktopCode);
            setupCodeRejectedRef.current = false;
            return loadDeviceInfo(desktopCode);
          }
        }

        setSetupCodeRequired(required);
        if (required) {
          setSetupCodeAsked(true);
          // Nothing in Reconnect this Hub can be done without the code. The dialog would cover its field.
          setDriftDialogOpen(false);
          if (sentCode) {
            // The Hub turned the code down. Stop sending it: this page asks again every few seconds,
            // and each ask with a wrong code counts towards the Hub's lockout.
            setRegistrationSetupCode(null);
            setupCodeRejectedRef.current = true;
            refusedSetupCodesRef.current.add(sentCode);
            setSetupCodeError(t('DEVICE_REGISTRATION_SETUP_CODE_WRONG'));
          }
        } else {
          setSetupCodeError(null);
        }
        // The device ID and callback URL send Companion Portal into authentication
        // and the Add Device flow.
        setRegistrationUrl(deviceData.registration_url?.trim() || null);
      } catch (error) {
        console.error(error);
        addHubBreadcrumb('Device registration page could not load device info', { error: error instanceof Error ? error.message : String(error) });
        setDeviceInfoError(t('DEVICE_REGISTRATION_DEVICE_INFO_FAILED'));
      }
    },
    [isTauri, setSetupCodeRequired, t],
  );

  const loadStateDrift = useCallback(async () => {
    try {
      const drift = await fetchRegistrationStateDrift();
      if (!drift) {
        return null;
      }
      setStateDrift(drift);
      return drift;
    } catch (error) {
      console.error(error);
      return null;
    }
  }, []);

  const refreshRegistrationStatus = useCallback(async () => {
    const statusCheck = { startedAt: Date.now() };
    statusChecksInFlightRef.current.add(statusCheck);
    // Read now, not once the status answers: see loadDeviceInfo.
    const setupCode = getRegistrationSetupCode();
    try {
      const statusResult = await fetchRegistrationStatusResult();
      if (!statusResult.ok) {
        addHubBreadcrumb('Device registration status temporarily unavailable', { status: statusResult.status });
        throw new Error(t('DEVICE_REGISTRATION_FETCH_STATUS_FAILED'));
      }

      const status = statusResult.data as RegistrationStatus;
      lastStatusFetchSucceededRef.current = true;
      setRegistrationStatus(status);
      setStatusError(null);

      // The Hub hasn't read its registration back yet. Keep what is cached and ask again.
      if (isHubStarting(status)) {
        return status;
      }

      if (requiresDeviceRegistration(status)) {
        completionStartedRef.current = false;
        clearRegistrationCache();

        if (isRegistrationPending(status)) {
          setDriftDialogOpen(false);
          return status;
        }

        if (status.phase === 'unregistered') {
          await loadDeviceInfo(setupCode);
          const isPairingUnderway = () => pairingInProgressRef.current || pendingPairTargetRef.current !== null;
          if (isPairingUnderway()) {
            setDriftDialogOpen(false);
          } else {
            const drift = await loadStateDrift();
            const storedChoice = getStoredDriftChoice();
            // Not over the error a failed pairing left under the form: the dialog hid the only word on
            // what went wrong. It asks again once the person edits the code or pairs again. Nor during an
            // attempt that started while this check waited, which would leave it over that attempt's error.
            // Nor before the Hub has its setup code, which each choice needs and the page asks for first.
            if (drift?.detected && !storedChoice && !pairingErrorRef.current && !isPairingUnderway() && !setupCodeRequiredRef.current) {
              setDriftDialogOpen(true);
            }
          }
        }
        return status;
      }

      if (isRegistrationOperational(status)) {
        cacheRegistrationStatus(status);
        // The Hub retired its setup code when it paired. Kept, it went out after a reset, when the
        // Hub has a new one. It was turned down as wrong before anyone had typed a thing.
        setRegistrationSetupCode(null);
        // A registered Hub with `tunnel_token_missing` uses the pairing form to
        // restore its public tunnel. Load the device ID and device-scoped Portal
        // Add Device URL as the unregistered path does. Without this data, the
        // form cannot resolve its device ID and uses a generic Portal link.
        if (requiresPortalRePairing(status)) {
          await loadDeviceInfo(null);
        }
        return status;
      }

      clearRegistrationCache();

      return status;
    } catch (error) {
      console.error(error);
      lastStatusFetchSucceededRef.current = false;
      addHubBreadcrumb('Device registration status temporarily unavailable', { error: error instanceof Error ? error.message : String(error) });
      setStatusError(t('DEVICE_REGISTRATION_STATUS_TEMPORARY_UNAVAILABLE'));
      setRegistrationStatus((previous) => {
        if (!previous) {
          return null;
        }

        // Do not act on a cached operational phase while the status API is unreachable.
        if (isRegistrationOperational(previous) && !requiresDeviceRegistration(previous)) {
          return null;
        }

        return previous;
      });
      return null;
    } finally {
      statusChecksInFlightRef.current.delete(statusCheck);
      setIsLoading(false);
    }
  }, [loadDeviceInfo, loadStateDrift, t]);

  const finishRegistrationFlow = useCallback(
    async (status: RegistrationStatus) => {
      const { domain, subdomain } = pendingPairTargetRef.current ?? {};
      pendingPairTargetRef.current = null;
      cacheRegistrationStatus(status);

      if (isTauri) {
        setRedirectStatusKey('DEVICE_REGISTRATION_COMPLETE_LOADING_LOCAL');
        await sleep(1500);
        window.location.href = '/login';
        return;
      }

      if (status.phase === 'degraded') {
        setRedirectStatusKey('DEVICE_REGISTRATION_LOCAL_READY_PUBLIC_NEEDS_ATTENTION_REDIRECTING');
        toast.warning(t('DEVICE_REGISTRATION_LOCAL_READY_PUBLIC_NEEDS_ATTENTION_TOAST'), { duration: 8000 });
        await sleep(2000);
        navigate('/login', { replace: true });
        return;
      }

      if (domain && subdomain) {
        const fullUrl = `https://${subdomain}.${domain}`;
        setFollowingPublicUrl(true);
        setRedirectStatusKey('DEVICE_REGISTRATION_LOCAL_SETUP_COMPLETE_CHECKING_PUBLIC_URL');

        let consecutiveSuccesses = 0;
        for (let attempt = 1; attempt <= MAX_DOMAIN_PROBE_ATTEMPTS; attempt++) {
          let ready = false;
          try {
            const probeData = await probeRegistrationDomain(fullUrl);
            ready = Boolean(probeData?.ready);
          } catch {
            // Continue probing while tunnel and DNS changes converge.
          }

          if (ready) {
            consecutiveSuccesses++;
            if (consecutiveSuccesses >= REQUIRED_CONSECUTIVE_PROBES) {
              setRedirectStatusKey('DEVICE_REGISTRATION_PUBLIC_URL_READY_REDIRECTING');
              window.location.href = `${fullUrl}/login`;
              return;
            }
            setRedirectStatusKey('DEVICE_REGISTRATION_LOCAL_SETUP_COMPLETE_CHECKING_PUBLIC_URL');
          } else {
            // Require consecutive successes by resetting the streak after any failure.
            consecutiveSuccesses = 0;
            if (attempt >= 36) {
              setRedirectStatusKey('DEVICE_REGISTRATION_STILL_WAITING_PUBLIC_URL');
            } else if (attempt >= 12) {
              setRedirectStatusKey('DEVICE_REGISTRATION_WAITING_DNS_PROPAGATION');
            }
          }

          // A ready answer still waits. Two immediate probes would not show that the URL stayed up.
          await sleep(DOMAIN_PROBE_INTERVAL_MS);
        }

        setRedirectStatusKey('DEVICE_REGISTRATION_PUBLIC_ROUTE_PROPAGATING_REDIRECTING_LOCAL');
        toast.info(t('DEVICE_REGISTRATION_CLOUDFLARE_PROPAGATING_TOAST'), { duration: 8000 });
        await sleep(2000);
        navigate('/login', { replace: true });
        return;
      }

      setRedirectStatusKey('DEVICE_REGISTRATION_COMPLETE_REDIRECTING_LOCAL');
      await sleep(1000);
      navigate('/login', { replace: true });
    },
    [isTauri, navigate, t],
  );

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      if (isTauri) {
        // The desktop app reads this Hub's setup code from its data directory. The first check
        // carries it. Asked in parallel, that check went out without it and its refusal came back after
        // the code arrived, which dropped the code. Asked every time, not only with none stored: a code
        // left from an earlier pairing in this window is one the Hub has retired.
        // A code that arrives after the wait is still stored, so the field shows it whenever it comes.
        const adopted = readSetupCodeFromDesktop().then((code) => {
          if (code && !cancelled && !refusedSetupCodesRef.current.has(code)) {
            setRegistrationSetupCode(code);
            setSetupCodeInput(code);
          }
        });
        await Promise.race([adopted, sleep(DESKTOP_SETUP_CODE_WAIT_MS)]);
      }
      // Not for a page that has gone, or for a run this effect has started again since.
      if (!cancelled) {
        await refreshRegistrationStatus();
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [isTauri, refreshRegistrationStatus]);

  useEffect(() => {
    // Poll active provisioning phases at the standard interval. Poll an
    // unregistered appliance less often so externally completed headless setup
    // still appears without creating unnecessary requests. One failed fetch is a
    // blip: keep polling, and let Retry run a check immediately.
    const isUnregistered = registrationStatus?.phase === 'unregistered';
    const isPending = Boolean(registrationStatus && isRegistrationPending(registrationStatus));
    const isStarting = Boolean(registrationStatus && isHubStarting(registrationStatus));
    const retryingUnknownStatus = !registrationStatus && statusError !== null;
    const shouldPoll = isPending || isStarting || isUnregistered || retryingUnknownStatus;

    if (!shouldPoll) {
      return;
    }

    const intervalMs = isPending || isStarting ? STATUS_POLL_INTERVAL_MS : HEADLESS_POLL_INTERVAL_MS;
    const intervalId = window.setInterval(() => {
      // A check that is still running answers for this one. Starting another on every tick stacked
      // requests onto a Hub that was slow to answer, and made it slower still.
      const now = Date.now();
      if ([...statusChecksInFlightRef.current].some((statusCheck) => now - statusCheck.startedAt < STATUS_CHECK_GIVE_UP_MS)) {
        return;
      }
      void refreshRegistrationStatus();
    }, intervalMs);

    return () => {
      window.clearInterval(intervalId);
    };
  }, [refreshRegistrationStatus, registrationStatus, statusError]);

  const hubStarting = Boolean(registrationStatus && isHubStarting(registrationStatus));
  useEffect(() => {
    setStartingTooLong(false);
    if (!hubStarting) {
      return;
    }
    const timer = window.setTimeout(() => setStartingTooLong(true), STARTING_SLOW_HINT_MS);
    return () => {
      window.clearTimeout(timer);
    };
  }, [hubStarting]);

  useEffect(() => {
    if (
      !registrationStatus ||
      !lastStatusFetchSucceededRef.current ||
      !isRegistrationOperational(registrationStatus) ||
      completionStartedRef.current
    ) {
      return;
    }

    if (requiresDeviceRegistration(registrationStatus)) {
      return;
    }

    const target = pendingPairTargetRef.current;
    if (target) {
      // Continue immediately after pairing reaches any operational phase.
      completionStartedRef.current = true;
      void finishRegistrationFlow(registrationStatus);
      return;
    }

    // Keep a registered Hub with `tunnel_token_missing` on the pairing form when
    // no pairing is active. The user can arrive here from the dashboard recovery
    // banner and must not be redirected back to the local app before recovering
    // the tunnel.
    if (requiresPortalRePairing(registrationStatus)) {
      return;
    }

    navigate('/login', { replace: true });
  }, [finishRegistrationFlow, navigate, registrationStatus]);

  useEffect(() => {
    const showsPairingForm =
      registrationStatus?.phase === 'unregistered' || (registrationStatus != null && requiresPortalRePairing(registrationStatus));
    if (!isLoading && showsPairingForm && deviceId && pairingInputRef.current) {
      pairingInputRef.current.focus();
    }
  }, [deviceId, isLoading, registrationStatus]);

  /**
   * The Hub refused a call for want of its setup code: a wrong code, the lockout, or a code the page
   * never had. From Reconnect this Hub, the dialog closes on the setup code field, which it covered. It
   * opens again once the Hub accepts a code, so the pairing error it was opened over goes too.
   * `sentCode` is the code the refused call carried.
   */
  const askForSetupCode = useCallback(
    (sentCode: string | null) => {
      setDriftDialogOpen(false);
      setSetupCodeRequired(true);
      setPairingError(null);
      if (getRegistrationSetupCode() !== sentCode) {
        // A code stored while the call was out has not been tried. Ask the Hub about that one rather
        // than call it wrong.
        void refreshRegistrationStatus();
        return;
      }
      setSetupCodeAsked(true);
      if (sentCode) {
        // Stop sending it. This page asks again every few seconds. Each wrong code counts towards the
        // Hub's lockout.
        setupCodeRejectedRef.current = true;
        refusedSetupCodesRef.current.add(sentCode);
        setRegistrationSetupCode(null);
      }
      setSetupCodeError(t(setupCodeRejectedRef.current ? 'DEVICE_REGISTRATION_SETUP_CODE_WRONG' : 'DEVICE_REGISTRATION_SETUP_CODE_NEEDED'));
    },
    [refreshRegistrationStatus, setPairingError, setSetupCodeRequired, t],
  );

  const doPair = useCallback(
    async (code: string, confirmMove = false) => {
      pairingInProgressRef.current = true;
      setIsPairing(true);
      setPairingError(null);
      setSetupCodeError(null);
      setStatusError(null);
      setDeviceInfoError(null);
      completionStartedRef.current = false;

      try {
        // pairWithCode puts the stored code in its header as it is called, so this is what it carries.
        const sentCode = getRegistrationSetupCode();
        const { ok, data } = await pairWithCode(code, { confirmMove });

        if (ok && data.success) {
          setMoveConfirmation(null);
          pendingPairTargetRef.current = { domain: data.domain, subdomain: data.subdomain };
          setPairingCode('');
          setRegistrationStatus({ phase: 'paired', degradedReasons: [], registered: false });
          setRedirectStatusKey('DEVICE_REGISTRATION_PROVISIONING_STATUS');
          toast.success(t('DEVICE_REGISTRATION_PAIRING_ACCEPTED'));
          await refreshRegistrationStatus();
        } else if (data.code === SETUP_CODE_REQUIRED) {
          setMoveConfirmation(null);
          askForSetupCode(sentCode);
        } else if (data.code === DEVICE_MOVE_CONFIRMATION_REQUIRED && !confirmMove) {
          // Nothing changed on the Portal, and the code is still good: ask before taking this Hub
          // from the organization that holds it.
          setMoveConfirmation({ code, organizationName: data.organizationName ?? null });
        } else {
          setMoveConfirmation(null);
          const errorMsg = pairingRefusalMessage(data, t);
          setPairingError(errorMsg);
          if (data.code === DEVICE_PROOF_REQUIRED) {
            // Only restoring or replacing the Portal's device gets past this refusal, so ask
            // again even when a choice is already stored: the earlier choice did not work.
            setPortalHasDevice(true);
            setDriftDialogOpen(true);
          } else {
            toast.error(errorMsg);
          }
        }
      } catch (error) {
        console.error(error);
        setMoveConfirmation(null);
        setPairingError(t('DEVICE_REGISTRATION_FAILED_RETRY'));
      } finally {
        pairingInProgressRef.current = false;
        setIsPairing(false);
      }
    },
    [askForSetupCode, refreshRegistrationStatus, setPairingError, t],
  );

  useEffect(() => {
    if (!isTauri) {
      return;
    }

    let unlisten: (() => void) | undefined;

    void (async () => {
      try {
        const { listen } = await import('@tauri-apps/api/event');
        unlisten = await listen<string>('deep-link-pair', (event) => {
          const code = event.payload.trim().toUpperCase();
          if (code.length !== 6) {
            return;
          }

          stashPendingPairingCode(code);
          setPendingDeepLinkCode(code);
        });
      } catch {
        // Non-desktop contexts do not provide the Tauri event bridge.
      }
    })();

    return () => {
      void unlisten?.();
    };
  }, [isTauri]);

  useEffect(() => {
    if (!canOfferDeepLinkCode) {
      return;
    }

    let cancelled = false;

    void (async () => {
      const pendingCode = (pendingDeepLinkCode && normalizePairingCode(pendingDeepLinkCode)) ?? (await resolvePendingPairingCode());
      if (cancelled || !pendingCode) {
        return;
      }

      // Submitted once, here, so no copy of the link may stay behind, including one that arrives
      // after the attempt: a leftover was submitted again the next time this screen opened.
      void forgetPendingPairingCode(pendingCode);
      if (deepLinkPairAttemptRef.current === pendingCode) {
        return;
      }

      deepLinkPairAttemptRef.current = pendingCode;
      setPendingDeepLinkCode(null);
      setPairingCode(pendingCode);
      // Asked, never submitted on arrival: anyone can write a link (RegistrationLinkCodeDialog).
      setLinkCode(pendingCode);
    })();

    return () => {
      cancelled = true;
    };
  }, [canOfferDeepLinkCode, pendingDeepLinkCode]);

  const handleSetupNewDevice = async () => {
    setIsPreparingFresh(true);
    try {
      const sentCode = getRegistrationSetupCode();
      const { ok, data } = await prepareFreshRegistrationDetailed(sentCode);
      if (data.code === SETUP_CODE_REQUIRED) {
        askForSetupCode(sentCode);
        return;
      }
      if (!ok || !data.success) {
        toast.error(data.message ?? t('DEVICE_REGISTRATION_STATE_DRIFT_PREPARE_FAILED'));
        return;
      }

      storeDriftChoice('fresh');
      setDriftChoice('fresh');
      setDriftDialogOpen(false);
      setPairingError(null);
      toast.success(t('DEVICE_REGISTRATION_STATE_DRIFT_PREPARE_SUCCESS'));
      await refreshRegistrationStatus();
      await loadStateDrift();
    } catch (error) {
      console.error(error);
      toast.error(t('DEVICE_REGISTRATION_STATE_DRIFT_PREPARE_FAILED'));
    } finally {
      setIsPreparingFresh(false);
    }
  };

  const handleRestoreExistingDevice = async () => {
    try {
      const sentCode = getRegistrationSetupCode();
      const { ok, data } = await markRegistrationRestoreIntentDetailed(sentCode);
      if (data.code === SETUP_CODE_REQUIRED) {
        askForSetupCode(sentCode);
        return;
      }
      if (!ok || !data.success) {
        toast.error(data.message ?? t('DEVICE_REGISTRATION_STATE_DRIFT_RESTORE_INTENT_FAILED'));
        return;
      }
    } catch (error) {
      console.error(error);
      toast.error(t('DEVICE_REGISTRATION_STATE_DRIFT_RESTORE_INTENT_FAILED'));
      return;
    }

    storeDriftChoice('restore');
    setDriftChoice('restore');
    setDriftDialogOpen(false);
    setPairingError(null);
  };

  /**
   * Keeps this Hub's key, which is what lets a code from another organization move it, and restores no
   * apps: the organization it moves to has none for it yet. The move itself is confirmed once the
   * Portal names that organization.
   */
  const handleMoveToAnotherOrganization = () => {
    storeDriftChoice('move');
    setDriftChoice('move');
    setDriftDialogOpen(false);
    setPairingError(null);
  };

  const handleRetryStatus = async () => {
    setStatusError(null);
    await refreshRegistrationStatus();
  };

  // The Hub is asking for its setup code and has not accepted one, so a pairing could only be refused.
  const waitingForSetupCode = setupCodeRequired;
  // Say so at Register once a whole pairing code is in and nothing at the setup code field explains the
  // wait. The code is kept for one tab, so a tab Companion Portal opens on its way back starts without it.
  const showSetupCodeFirst =
    waitingForSetupCode && pairingCode.length === 6 && !setupCodeError && !pairingError && setupCodeInput.replace(/-/g, '').length !== 8;

  const handlePair = async () => {
    if (waitingForSetupCode) {
      return;
    }
    const code = pairingCode.trim().toUpperCase();
    if (code.length !== 6) {
      setPairingError(t('DEVICE_REGISTRATION_PAIRING_CODE_LENGTH'));
      return;
    }
    await doPair(code);
  };

  const handleCopyDeviceId = async () => {
    if (!deviceId) {
      return;
    }

    try {
      await navigator.clipboard.writeText(deviceId);
      toast.success(t('DEVICE_REGISTRATION_DEVICE_ID_COPIED'));
    } catch {
      toast.error(t('DEVICE_REGISTRATION_DEVICE_ID_COPY_FAILED'));
    }
  };

  const portalUrl = portalBaseUrl || DEFAULT_PORTAL_URL;
  // Restoration uses an existing Companion Portal device, so link to Portal Home
  // where the user can retrieve or regenerate its pairing code. The device-scoped
  // registration URL starts Add Device and would create another device. Fresh
  // setup and a move to another organization use that scoped URL intentionally.
  const loginUrl = driftChoice === 'restore' ? `${portalUrl}/home` : (registrationUrl ?? portalUrl);
  const signupUrl = buildPortalSignupUrl(portalUrl, deviceId);

  if (isLoading || hubStarting) {
    return (
      <div className="flex flex-col items-center gap-4 py-4 text-center">
        <Loader2 role="img" aria-label={t('COMMON_LOADING')} className="h-8 w-8 animate-spin text-primary" />
        <div>
          <h2 className="text-xl font-medium text-foreground">{t('DEVICE_REGISTRATION_CHECKING_STATUS')}</h2>
          <p className="mt-1 text-sm text-muted-foreground">{t('DEVICE_REGISTRATION_PLEASE_WAIT')}</p>
          {/* A Hub that stopped answering while it was starting: say so rather than spin with no word. */}
          {!isLoading && statusError ? <p className="mt-3 text-sm text-muted-foreground">{statusError}</p> : null}
          {!isLoading && startingTooLong ? <p className="mt-3 text-sm text-muted-foreground">{t('DEVICE_REGISTRATION_HUB_STILL_STARTING')}</p> : null}
        </div>
        {!isLoading && (statusError || startingTooLong) ? <GetHelpLink /> : null}
      </div>
    );
  }

  const showProgressState =
    (registrationStatus && isRegistrationPending(registrationStatus)) ||
    (registrationStatus && isRegistrationOperational(registrationStatus) && (Boolean(pendingPairTargetRef.current) || followingPublicUrl));

  if (showProgressState) {
    const progressCopy = getProgressCopy(registrationStatus, redirectStatusKey, t);
    const showSuccessIcon = Boolean(registrationStatus?.registered) && !PUBLIC_URL_WAIT_KEYS.has(redirectStatusKey);

    return (
      <div className="mx-auto flex max-w-md flex-col items-center gap-4 py-4 text-center">
        {showSuccessIcon ? (
          <CheckCircle2 role="img" aria-label={t('COMMON_SUCCESS')} className="h-10 w-10 text-success" />
        ) : (
          <Loader2 role="img" aria-label={t('COMMON_LOADING')} className="h-10 w-10 animate-spin text-primary" />
        )}
        <div>
          <div className="flex items-center justify-center gap-1 flex-wrap">
            {progressCopy.hint ? (
              <HintText
                id={`reg-progress-${registrationStatus?.phase}`}
                hint={progressCopy.hint}
                as="h2"
                className="text-xl font-medium text-foreground"
              >
                {progressCopy.title}
              </HintText>
            ) : (
              <h2 className="text-xl font-medium text-foreground">{progressCopy.title}</h2>
            )}
          </div>
          <p className="mt-3 text-sm text-muted-foreground">{progressCopy.description}</p>
        </div>

        {statusError && (
          <Alert variant="warning" className="w-full text-left">
            <AlertIcon>
              <AlertCircle role="img" aria-label={t('COMMON_WARNING')} />
            </AlertIcon>
            <AlertDescription>
              <span>
                {registrationStatus?.phase === 'paired' || registrationStatus?.phase === 'provisioning'
                  ? t('DEVICE_REGISTRATION_PROGRESS_CONTACT_LOST')
                  : statusError}
              </span>
            </AlertDescription>
          </Alert>
        )}

        <Button variant="outline" onClick={() => void handleRetryStatus()} disabled={isPairing}>
          {t('COMMON_CHECK_AGAIN')}
        </Button>
        {statusError ? <GetHelpLink /> : null}
      </div>
    );
  }

  if (statusError && !registrationStatus) {
    return (
      <div className="mx-auto flex max-w-md flex-col items-center gap-4 py-4 text-center">
        <AlertCircle role="img" aria-label={t('COMMON_ERROR')} className="h-12 w-12 text-destructive" />
        <div>
          <h2 className="text-xl font-medium text-foreground">{t('DEVICE_REGISTRATION_STATUS_UNAVAILABLE')}</h2>
          <p className="mt-3 text-sm text-muted-foreground">{statusError}</p>
        </div>
        <Button onClick={() => void handleRetryStatus()}>{t('DEVICE_REGISTRATION_RETRY_STATUS_CHECK')}</Button>
        <GetHelpLink />
      </div>
    );
  }

  if (
    registrationStatus &&
    isRegistrationOperational(registrationStatus) &&
    !requiresPortalRePairing(registrationStatus) &&
    !pendingPairTargetRef.current &&
    lastStatusFetchSucceededRef.current
  ) {
    return (
      <div className="mx-auto flex max-w-md flex-col items-center gap-4 py-4 text-center">
        <Loader2 role="img" aria-label={t('COMMON_LOADING')} className="h-8 w-8 animate-spin text-primary" />
        <div>
          <h2 className="text-xl font-medium text-foreground">{t('DEVICE_REGISTRATION_COMPLETE')}</h2>
          <p className="mt-1 text-sm text-muted-foreground">{t('DEVICE_REGISTRATION_LOADING_HUB')}</p>
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <RegistrationLinkCodeDialog
        code={linkCode}
        isPairing={isPairing}
        onPair={() => {
          if (linkCode) {
            const code = linkCode;
            setLinkCode(null);
            void doPair(code);
          }
        }}
        onCancel={() => {
          setLinkCode(null);
          setPairingCode('');
        }}
      />

      <RegistrationMoveDialog
        open={moveConfirmation !== null}
        organizationName={moveConfirmation?.organizationName ?? null}
        isPairing={isPairing}
        onMove={() => {
          if (moveConfirmation) {
            void doPair(moveConfirmation.code, true);
          }
        }}
        onCancel={() => setMoveConfirmation(null)}
      />

      <RegistrationStateDriftDialog
        open={driftDialogOpen}
        drift={stateDrift}
        portalHasDevice={portalHasDevice}
        isPreparing={isPreparingFresh}
        onSetupNew={() => void handleSetupNewDevice()}
        onRestore={handleRestoreExistingDevice}
        onMove={handleMoveToAnotherOrganization}
      />

      {registrationStatus && requiresPortalRePairing(registrationStatus) && (
        <Alert variant="warning">
          <AlertIcon>
            <AlertCircle role="img" aria-label={t('COMMON_WARNING')} />
          </AlertIcon>
          <AlertDescription>
            <span>{t('DEVICE_REGISTRATION_REPAIR_NOTICE_MESSAGE')}</span>
          </AlertDescription>
        </Alert>
      )}

      {driftChoice === 'restore' ? <RegistrationRestoreBanner /> : null}
      {driftChoice === 'move' ? <RegistrationMoveBanner /> : null}
      {driftChoice === 'fresh' && (portalHasDevice || stateDrift?.portalDeviceActive === true) ? <RegistrationFreshBanner /> : null}

      <div className="grid grid-cols-1 items-start gap-4 md:grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] md:gap-5">
        <section className="flex flex-col rounded-lg border border-border/60 bg-muted/20 p-6 md:p-8">
          <div className="flex items-start gap-1 flex-wrap">
            <HintText
              id="reg-account"
              hint={t(REGISTRATION_ACCOUNT_HINT)}
              as="h2"
              className="text-lg font-medium leading-snug text-foreground md:text-xl"
            >
              {t('DEVICE_REGISTRATION_STEP_1_TITLE')}
            </HintText>
          </div>
          <div className="mt-6 space-y-2">
            {/*
              Match the height of Step 2's device-ID label with an invisible
              spacer. Step 1 starts with a button, so omitting this line would
              misalign every following row between the two columns.
            */}
            <div className="text-sm text-muted-foreground invisible select-none" aria-hidden="true">
              &nbsp;
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <Button asChild className="h-10 flex-1 text-sm font-medium md:h-11 md:text-base" intent="primary">
                <a href={loginUrl} target="_blank" rel="noopener noreferrer">
                  {t('DEVICE_REGISTRATION_LOGIN_TO_COMPANION')}
                </a>
              </Button>
              <ScanQrDisclosure value={loginUrl} label={t('DEVICE_REGISTRATION_SCAN_QR')} summaryLabel={t('DEVICE_REGISTRATION_SCAN_QR_SIGN_IN')} />
            </div>
          </div>
          <div className="mt-3 space-y-2 border-t border-border/60 pt-2">
            <p className="text-sm text-muted-foreground">{t('DEVICE_REGISTRATION_NO_ACCOUNT_YET')}</p>
            <div className="flex flex-wrap items-center gap-2">
              <Button asChild variant="outline" className="h-10 flex-1 text-sm font-medium md:h-11 md:text-base">
                <a href={signupUrl} target="_blank" rel="noopener noreferrer">
                  {t('DEVICE_REGISTRATION_CREATE_ACCOUNT')}
                </a>
              </Button>
              <ScanQrDisclosure
                value={signupUrl}
                label={t('DEVICE_REGISTRATION_SCAN_QR')}
                summaryLabel={t('DEVICE_REGISTRATION_SCAN_QR_CREATE_ACCOUNT')}
              />
            </div>
          </div>
        </section>

        <div aria-hidden="true" className="hidden items-center justify-center self-stretch text-muted-foreground md:flex">
          <ChevronRight className="h-8 w-8" />
        </div>

        <section className="flex flex-col rounded-lg border border-border/60 bg-muted/20 p-6 md:p-8">
          <h2 className="text-lg font-medium leading-snug text-foreground md:text-xl">{t('DEVICE_REGISTRATION_STEP_2_TITLE')}</h2>

          <div className="mt-6 space-y-4">
            <div className="space-y-2">
              <div className="text-sm text-muted-foreground">
                <LabelWithHint label={t('DEVICE_REGISTRATION_CURRENT_DEVICE_ID')} hint={t(REGISTRATION_DEVICE_ID_HINT)} hintId="reg-device-id" />
              </div>
              <div className="flex h-10 items-center gap-2 rounded-lg border border-border/60 bg-background/60 px-3 md:h-11">
                <p title={deviceId ?? undefined} className="min-w-0 flex-1 truncate font-mono text-sm text-foreground">
                  {deviceId ?? t('DEVICE_REGISTRATION_LOADING_DEVICE_ID')}
                </p>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  className="h-8 w-8 shrink-0 text-muted-foreground hover:text-foreground"
                  disabled={!deviceId}
                  onClick={() => void handleCopyDeviceId()}
                  aria-label={t('DEVICE_REGISTRATION_COPY_DEVICE_ID')}
                  title={t('DEVICE_REGISTRATION_COPY_DEVICE_ID')}
                >
                  <Copy className="h-4 w-4" />
                </Button>
              </div>
            </div>

            {(setupCodeRequired || setupCodeAsked) && (
              <div className="space-y-2">
                <label htmlFor="setup-code" className="block text-sm text-muted-foreground">
                  <HintText id="reg-setup-code" hint={t('DEVICE_REGISTRATION_SETUP_CODE_HINT')}>
                    {t('DEVICE_REGISTRATION_SETUP_CODE_LABEL')}
                  </HintText>
                </label>
                <input
                  id="setup-code"
                  placeholder="XXXX-XXXX"
                  value={setupCodeInput}
                  autoComplete="off"
                  spellCheck={false}
                  onChange={(event) => {
                    const value = event.target.value
                      .toUpperCase()
                      .replace(/[^A-Z0-9-]/g, '')
                      .slice(0, 9);
                    const complete = value.replace(/-/g, '').length === 8;
                    setSetupCodeInput(value);
                    // Only a whole code is sent: this page asks the Hub every few seconds, and a
                    // half-typed one would count as a wrong code towards the Hub's lockout.
                    setRegistrationSetupCode(complete ? value : null);
                    setupCodeRejectedRef.current = false;
                    setSetupCodeError(null);
                    // Not accepted until the Hub says so for this code.
                    setSetupCodeRequired(true);
                    // A complete code asks the Hub again: for the Portal link it withheld without one,
                    // and for Reconnect this Hub, which waits until the Hub accepts a code.
                    if (complete) {
                      void refreshRegistrationStatus();
                    }
                  }}
                  disabled={isPairing}
                  aria-invalid={setupCodeError ? true : undefined}
                  aria-describedby={setupCodeError ? 'setup-code-error' : undefined}
                  className={`h-10 w-full rounded-md border bg-background/60 px-3 py-1 text-base font-mono shadow-sm transition-colors placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50 md:h-11 md:text-sm ${setupCodeError ? 'border-destructive focus-visible:ring-destructive' : 'border-input'}`}
                />
                {setupCodeError && (
                  <p id="setup-code-error" role="alert" className="text-[0.8rem] font-medium text-destructive">
                    {setupCodeError}
                  </p>
                )}
                {setupCodeAsked && !setupCodeRequired && (
                  <p role="status" className="flex items-center gap-1.5 text-[0.8rem] text-muted-foreground">
                    <CheckCircle2 className="h-3.5 w-3.5 text-primary" />
                    {t('DEVICE_REGISTRATION_SETUP_CODE_ACCEPTED')}
                  </p>
                )}
              </div>
            )}

            <div className="space-y-2">
              <label htmlFor="pairing-code" className="block text-sm text-muted-foreground">
                <HintText id="reg-pairing-code" hint={t(REGISTRATION_PAIRING_CODE_HINT)}>
                  {t('DEVICE_REGISTRATION_ENTER_PAIRING_CODE')}
                </HintText>
              </label>
              {/*
                Stack below `sm` because the fixed-width button otherwise leaves
                too little room for the six-character code field in this card.
              */}
              <div className="flex flex-col gap-2 sm:flex-row">
                <input
                  id="pairing-code"
                  ref={pairingInputRef}
                  placeholder={t('DEVICE_REGISTRATION_PAIRING_CODE_PLACEHOLDER')}
                  value={pairingCode}
                  onChange={(event) => {
                    const value = event.target.value
                      .toUpperCase()
                      .replace(/[^A-Z0-9]/g, '')
                      .slice(0, 6);
                    setPairingCode(value);
                    setPairingError(null);
                  }}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter' && pairingCode.length === 6 && !isPairing && !waitingForSetupCode) {
                      void handlePair();
                    }
                  }}
                  maxLength={6}
                  disabled={isPairing}
                  aria-invalid={pairingError ? true : undefined}
                  aria-describedby={pairingError ? 'pairing-code-error' : undefined}
                  className={`h-10 min-w-0 flex-1 rounded-md border bg-background/60 px-3 py-1 text-base font-mono  shadow-sm transition-colors placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50 md:h-11 md:text-sm ${pairingError ? 'border-destructive focus-visible:ring-destructive' : 'border-input'}`}
                />
                <Button
                  intent="primary"
                  onClick={() => void handlePair()}
                  disabled={pairingCode.length !== 6 || isPairing || waitingForSetupCode}
                  loading={isPairing}
                  aria-describedby={showSetupCodeFirst ? 'pairing-code-waiting' : undefined}
                  className="h-10 w-full shrink-0 sm:w-40 md:h-11"
                >
                  {isPairing ? t('DEVICE_REGISTRATION_REGISTERING') : t('DEVICE_REGISTRATION_REGISTER')}
                </Button>
              </div>
              {showSetupCodeFirst && (
                <p id="pairing-code-waiting" role="status" className="text-[0.8rem] text-muted-foreground">
                  {t('DEVICE_REGISTRATION_SETUP_CODE_NEEDED')}
                </p>
              )}
              {pairingError && (
                <p id="pairing-code-error" role="alert" className="text-[0.8rem] font-medium text-destructive">
                  {pairingError}
                </p>
              )}
            </div>
          </div>
        </section>
      </div>

      {statusError && (
        <div className="space-y-3">
          <Alert variant="warning">
            <AlertIcon>
              <AlertCircle role="img" aria-label={t('COMMON_WARNING')} />
            </AlertIcon>
            <AlertDescription>
              <span>{statusError}</span>
            </AlertDescription>
          </Alert>
          <Button variant="outline" onClick={() => void handleRetryStatus()}>
            {t('DEVICE_REGISTRATION_RETRY_STATUS_CHECK')}
          </Button>
        </div>
      )}

      {deviceInfoError && (
        <Alert variant="danger">
          <AlertIcon>
            <AlertCircle role="img" aria-label={t('COMMON_ERROR')} />
          </AlertIcon>
          <AlertDescription>
            <span>{deviceInfoError}</span>
          </AlertDescription>
        </Alert>
      )}

      {/* Once, below everything, whichever of the errors above is showing. */}
      {(setupCodeError || pairingError || statusError || deviceInfoError) && (
        <div className="flex justify-center">
          <GetHelpLink />
        </div>
      )}
    </div>
  );
}
