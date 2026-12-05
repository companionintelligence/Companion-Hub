import { Button } from '@/components/ui/Button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/Card';
import { publishHubsToIntents } from '@/lib/app-intents';
import { hubAuthFlowPolicy, readHubAuthFlow } from '@/lib/hub-auth-flow';
import { initMobileConnection, setHubConnection, usesCloudConnect } from '@/lib/mobile-connection';
import { resolveHubConnection } from '@/lib/lan-direct-connect';
import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import { redirect, useNavigate } from 'react-router';
import { markHubSessionIssuedAt, setTauriSessionId } from '@/lib/api-fetch';
import { rememberPortalAccountEmail } from '@/lib/portal-session-hint';
import { emailFromIdToken, exchangePortalSignIn, OidcCancelledError, resumePendingPortalSignIn, signInToPortal } from '../oidc';
import {
  clearPortalAuth,
  establishHubSessionFromPortal,
  type HubDevice,
  type HubSignInFailure,
  listHubDevices,
  type PortalAuth,
  portalExchangeFailure,
  probeHub,
  readPersistedPortalUrl,
  readStoredPortalAuth,
  writePortalAuth,
} from '../portal-client';

/**
 * Mobile-only entry screen. Portal OIDC in an in-app browser, then pick a Hub.
 * A custom Portal URL lives under Advanced — same split as Memory's
 * `/device-connect` landing.
 */
export async function clientLoader() {
  const { hubBaseUrl } = await initMobileConnection();
  if (hubBaseUrl) {
    // A Hub is already chosen — go to that Hub's login. Redirecting to `/`
    // leaves the phone on the root bootstrap spinner while registration
    // probes the remote appliance (often forever from ios:dev).
    return redirect('/login');
  }
  if (usesCloudConnect()) {
    // Stay here. Redirecting "not Tauri-mobile yet" back to `/` is what
    // blanks the ios:dev connect screen after the first paint.
    return null;
  }
  // Mac / Linux / Windows (browser or desktop Tauri) never see this screen.
  return redirect('/');
}

type Step = 'sign-in' | 'pick';
/** What the picker has heard from a listed Hub itself. */
type HubCheck = 'online' | 'offline';

/**
 * The address the app would use for this Hub, and whether the Hub answers there: its LAN address when the Hub itself
 * answers on it, else the one Portal lists. The quick LAN probe takes any 2xx, which something else holding that
 * private address on another network can give, so the LAN address is kept only once {@link probeHub} has heard the Hub.
 */
async function askHub(device: HubDevice, remoteTunnelUrl: string): Promise<{ address: string; answers: boolean }> {
  const lanCandidate = device.lanUrl || device.lanIp;
  if (lanCandidate) {
    const { baseUrl, transport } = await resolveHubConnection({ lanAddress: lanCandidate, remoteTunnelUrl, timeoutMs: 1200 });
    if (transport === 'lan' && (await probeHub(baseUrl))) return { address: baseUrl, answers: true };
  }
  return { address: remoteTunnelUrl, answers: await probeHub(remoteTunnelUrl) };
}

const TOUCH = 'min-h-[44px]';
const HUB_MARK = '/hub-mark.svg';

export default function ConnectPage() {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const [step, setStep] = useState<Step>('sign-in');
  const [portalUrl] = useState(readPersistedPortalUrl);
  const [auth, setAuth] = useState<PortalAuth | null>(null);
  const [devices, setDevices] = useState<HubDevice[]>([]);
  const [busy, setBusy] = useState(false);
  const [oidcController, setOidcController] = useState<AbortController | null>(null);
  const [connectingId, setConnectingId] = useState<string | null>(null);
  const [signInError, setSignInError] = useState<string | null>(null);
  const [hubError, setHubError] = useState<string | null>(null);
  const [checks, setChecks] = useState<Record<string, HubCheck>>({});

  const recordCheck = useCallback((id: string, answers: boolean) => {
    setChecks((previous) => ({ ...previous, [id]: answers ? 'online' : 'offline' }));
  }, []);

  // A listed Hub is only called online once it has answered this phone.
  useEffect(() => {
    let cancelled = false;
    setChecks({});
    for (const device of devices) {
      const { hubUrl } = device;
      if (!hubUrl) continue;
      void askHub(device, hubUrl).then(({ answers }) => {
        if (!cancelled) recordCheck(device.id, answers);
      });
    }
    return () => {
      cancelled = true;
    };
  }, [devices, recordCheck]);

  // Safari → "Open with Companion Hub" often cold-starts the app. PKCE state
  // lives in localStorage; Rust stashed the callback URL. A finished sign-in
  // leaves its Portal auth in sessionStorage, so a reload lands back on the
  // picker. Finish the exchange on mount, when we become visible again, and
  // when Rust emits the callback.
  useEffect(() => {
    let cancelled = false;
    let inFlight = false;
    const finish = async () => {
      if (cancelled || inFlight) return;
      inFlight = true;
      try {
        const signIn = await resumePendingPortalSignIn();
        const stored = signIn ? null : readStoredPortalAuth();
        if (cancelled || (!signIn && !stored)) return;
        setBusy(true);
        setSignInError(null);
        let portalAuth: PortalAuth;
        if (signIn) {
          // Unspent until a Hub is picked (handleConnect), so Portal can address the id_token to it.
          portalAuth = { token: null, cookie: null, kind: 'code', signInCode: { code: signIn.code, verifier: signIn.verifier } };
        } else if (stored) {
          portalAuth = stored;
        } else {
          return;
        }
        writePortalAuth(portalAuth);
        setAuth(portalAuth);
        const hubs = await listHubDevices(portalAuth, portalUrl);
        if (cancelled) return;
        setDevices(hubs);
        void publishHubsToIntents(hubs.map((d) => ({ id: d.id, name: d.name, hubUrl: d.hubUrl })));
        setStep('pick');
      } catch (err) {
        if (!cancelled && !(err instanceof OidcCancelledError)) {
          const message = err instanceof Error ? err.message : t('MOBILE_CONNECT_SIGNIN_FAILED');
          // Safari + resume both redeem the same one-time code. The winner
          // already listed Hubs; "invalid code" from the loser is noise.
          if (/invalid.?code|invalid_grant/i.test(message)) return;
          setSignInError(message);
          toast.error(message);
        }
      } finally {
        inFlight = false;
        if (!cancelled) setBusy(false);
      }
    };
    void finish();
    const onVisible = () => {
      if (document.visibilityState === 'visible') void finish();
    };
    document.addEventListener('visibilitychange', onVisible);
    let unlisten: (() => void) | undefined;
    void import('@tauri-apps/api/event')
      .then(({ listen }) => listen<string>('deep-link-oidc', () => void finish()))
      .then((stop) => {
        unlisten = stop;
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
      document.removeEventListener('visibilitychange', onVisible);
      unlisten?.();
    };
  }, [portalUrl, t]);

  const loadDevices = async (portalAuth: PortalAuth) => {
    writePortalAuth(portalAuth);
    setAuth(portalAuth);
    const hubs = await listHubDevices(portalAuth, portalUrl);
    setDevices(hubs);
    void publishHubsToIntents(hubs.map((d) => ({ id: d.id, name: d.name, hubUrl: d.hubUrl })));
    setStep('pick');
  };

  const handleOidcLogin = async () => {
    if (!hubAuthFlowPolicy(readHubAuthFlow()).usesPortalPkce) {
      return;
    }
    // Log in is a fresh sign-in. Drop the last one first: the resume effect
    // above runs when the app comes back from the browser, and with a kept
    // token it would open the Hub picker even though this sign-in was cancelled.
    clearPortalAuth();
    setAuth(null);
    const controller = new AbortController();
    setOidcController(controller);
    setBusy(true);
    setSignInError(null);
    try {
      // Cloud-connect PKCE only — Hub /login OIDC is portal/start + deep-link-auth. The code stays
      // unspent: the Hubs are listed with it, and it is exchanged for the one picked (handleConnect).
      const signIn = await signInToPortal(portalUrl, { signal: controller.signal });
      await loadDevices({ token: null, cookie: null, kind: 'code', signInCode: { code: signIn.code, verifier: signIn.verifier } });
    } catch (err) {
      if (!(err instanceof OidcCancelledError)) {
        const message = err instanceof Error ? err.message : t('MOBILE_CONNECT_SIGNIN_FAILED');
        setSignInError(message);
        toast.error(message);
      }
    } finally {
      setBusy(false);
      setOidcController(null);
    }
  };

  /** Back from the picker signs out of cloud connect; it does not just hide the list. */
  const handleBackToSignIn = () => {
    clearPortalAuth();
    setAuth(null);
    setDevices([]);
    setHubError(null);
    setStep('sign-in');
  };

  const handleRefresh = async () => {
    if (!auth) return;
    setBusy(true);
    setHubError(null);
    try {
      setDevices(await listHubDevices(auth, portalUrl));
    } catch (err) {
      toast.error(err instanceof Error ? err.message : t('MOBILE_CONNECT_REFRESH_FAILED'));
    } finally {
      setBusy(false);
    }
  };

  const handleConnect = async (device: HubDevice) => {
    if (!device.hubUrl) return;
    setConnectingId(device.id);
    setHubError(null);
    try {
      // Nothing is saved, and the sign-in's code is not spent, until the Hub answers. A saved address that never
      // answered sends every later start of the app to that Hub's sign-in.
      const { address: hubUrl, answers } = await askHub(device, device.hubUrl);
      recordCheck(device.id, answers);
      if (!answers) {
        const message = t('MOBILE_CONNECT_HUB_NOT_ANSWERING', { name: device.name });
        setHubError(message);
        toast.error(message);
        setConnectingId(null);
        return;
      }
      await setHubConnection(hubUrl);
      // Spend the sign-in's code for this Hub, so the id_token Portal mints is addressed to it: a Hub
      // refuses one addressed to no Hub, which any other Hub could have received. A code that can no
      // longer be spent (it expired at the picker), or a Hub Portal lists with no address, leaves the
      // Hub's own sign-in sheet below, which then says why.
      let idToken = auth?.idToken ?? null;
      let failure: HubSignInFailure | null = null;
      if (auth?.kind === 'code' && auth.signInCode) {
        idToken = null;
        if (device.resource) {
          try {
            const tokens = await exchangePortalSignIn({ portal: portalUrl, ...auth.signInCode }, device.resource);
            idToken = tokens.idToken;
            if (!idToken) failure = { messageKey: 'MOBILE_CONNECT_HUB_SIGNIN_NO_TOKEN' };
            const portalEmail = emailFromIdToken(tokens.idToken);
            if (portalEmail) rememberPortalAccountEmail(portalEmail);
          } catch (err) {
            idToken = null;
            failure = portalExchangeFailure(err);
          }
        } else {
          failure = { messageKey: 'MOBILE_CONNECT_HUB_SIGNIN_NOT_ADDRESSED' };
        }
      }
      // The Portal sign-in has done its job once a Hub is chosen. Keeping its
      // tokens would let a later visit to /connect list Hubs with no sign-in.
      clearPortalAuth();
      // Cloud connect already signed this person in. The Hub session is that
      // same account. A Hub that cannot take the token still has its own sheet.
      if (idToken) {
        const result = await establishHubSessionFromPortal(hubUrl, idToken);
        if ('sessionId' in result) {
          setTauriSessionId(result.sessionId);
          markHubSessionIssuedAt();
          window.location.assign(result.redirectPath || '/home');
          return;
        }
        failure = result.failure;
      }
      navigate('/login', failure ? { replace: true, state: { hubSignInFailure: failure } } : { replace: true });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : t('MOBILE_CONNECT_CONNECT_FAILED'));
      setConnectingId(null);
    }
  };

  if (step === 'sign-in') {
    return (
      <div className="safe-area-inset flex h-dvh flex-col items-center justify-center-safe gap-5 overflow-y-auto px-8">
        <img src={HUB_MARK} alt="" className="aspect-square w-[min(48vw,12rem)]" />
        <div className="flex w-full max-w-sm flex-col items-center gap-3">
          <Button
            type="button"
            size="lg"
            className={`w-full px-10 ${TOUCH}`}
            onClick={() => void handleOidcLogin()}
            loading={busy}
            disabled={busy}
            data-testid="oidc-login-btn"
          >
            {t('MOBILE_CONNECT_OIDC_BUTTON')}
          </Button>
          {signInError ? (
            <p className="text-center text-sm text-destructive" data-testid="connect-signin-error" role="alert">
              {signInError}
            </p>
          ) : null}
          {oidcController ? (
            <div className="flex flex-col items-center gap-2 text-center text-xs text-muted-foreground">
              <span>{t('MOBILE_CONNECT_OIDC_HINT')}</span>
              <Button type="button" variant="ghost" size="sm" className={TOUCH} onClick={() => oidcController.abort()} data-testid="cancel-oidc-btn">
                {t('MOBILE_CONNECT_CANCEL')}
              </Button>
            </div>
          ) : (
            <button
              type="button"
              className={`py-2 text-xs text-muted-foreground underline ${TOUCH}`}
              onClick={() => navigate('/connect/advanced')}
              data-testid="advanced-link"
            >
              {t('MOBILE_CONNECT_ADVANCED')}
            </button>
          )}
        </div>
      </div>
    );
  }

  // app.css sets `body { overflow: hidden }`, so the document never scrolls.
  // This wrapper has to be the scroller: a fixed h-dvh, not min-h-dvh, which
  // grows with a long Hub list and leaves the bottom rows unreachable.
  return (
    <div className="safe-area-inset flex h-dvh flex-col items-stretch justify-start overflow-y-auto sm:items-center sm:justify-center-safe">
      <Card className="mx-auto w-full max-w-md shrink-0">
        <CardHeader>
          <CardTitle>{t('MOBILE_CONNECT_PICK_TITLE')}</CardTitle>
          <CardDescription>{t('MOBILE_CONNECT_PICK_DESC')}</CardDescription>
        </CardHeader>
        <CardContent>
          <div className="flex flex-col gap-3">
            {hubError ? (
              <p className="text-sm text-destructive" data-testid="connect-hub-error" role="alert">
                {hubError}
              </p>
            ) : null}
            {devices.length === 0 ? (
              <p className="py-6 text-center text-sm text-muted-foreground">{t('MOBILE_CONNECT_NO_HUBS')}</p>
            ) : (
              devices.map((device) => {
                const reachable = Boolean(device.hubUrl);
                const check = checks[device.id];
                const online = reachable && check === 'online';
                let status = t('MOBILE_CONNECT_CHECKING');
                if (connectingId === device.id) status = t('MOBILE_CONNECT_CONNECTING');
                else if (!reachable) status = t('MOBILE_CONNECT_UNREACHABLE');
                else if (check === 'online') status = t('MOBILE_CONNECT_ONLINE');
                else if (check === 'offline') status = t('MOBILE_CONNECT_NOT_ANSWERING');
                return (
                  <button
                    key={device.id}
                    type="button"
                    disabled={connectingId !== null || !reachable}
                    onClick={() => void handleConnect(device)}
                    data-testid={`hub-row-${device.id}`}
                    className="flex min-h-[56px] items-center justify-between gap-3 rounded-md border border-input p-4 text-left transition-colors hover:bg-accent disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    <div className="min-w-0">
                      <div className="truncate font-medium">{device.name}</div>
                      <div className="truncate text-xs text-muted-foreground">{device.hubUrl ?? t('MOBILE_CONNECT_NO_ADDRESS')}</div>
                    </div>
                    <span
                      className={`shrink-0 rounded-full px-2 py-0.5 text-sm ${online ? 'bg-green-500/15 text-green-600 dark:text-green-400' : 'bg-muted text-foreground/80'}`}
                    >
                      {status}
                    </span>
                  </button>
                );
              })
            )}
            <div className="mt-2 flex items-center justify-between">
              <Button variant="ghost" size="sm" className={TOUCH} onClick={handleBackToSignIn} disabled={connectingId !== null}>
                {t('MOBILE_CONNECT_BACK')}
              </Button>
              <Button
                variant="outline"
                size="sm"
                className={TOUCH}
                onClick={() => void handleRefresh()}
                loading={busy}
                disabled={busy || connectingId !== null}
                data-testid="refresh-hubs-btn"
              >
                {t('MOBILE_CONNECT_REFRESH')}
              </Button>
            </div>
            <Button type="button" variant="ghost" className={TOUCH} onClick={() => navigate('/connect/advanced')} disabled={connectingId !== null}>
              {t('MOBILE_CONNECT_ADVANCED')}
            </Button>
          </div>
        </CardContent>
      </Card>
    </div>
  );
}
