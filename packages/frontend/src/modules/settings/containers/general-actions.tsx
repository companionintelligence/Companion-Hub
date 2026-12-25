import {
  checkForUpdates as checkHubForUpdates,
  factoryReset,
  getAutoUpdates,
  getUpdateBlocks,
  restartOnboarding,
  setAutoUpdates as updateAutoUpdatesSetting,
} from '@/api-client/sdk.gen';
import { sdkResult, unwrapSdkOrNull } from '@/lib/sdk-unwrap';
import { Markdown } from '@/components/markdown/markdown';
import { Button } from '@/components/ui/Button';
import { Input } from '@/components/ui/Input';
import { Checkbox } from '@/components/ui/Checkbox/Checkbox';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/Dialog';
import { useAppContext } from '@/context/app-context';
import { useDemoMode } from '@/lib/hooks/use-demo-mode';
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from '@/components/ui/Card';
import { ArrowUpCircle, Loader2, Smartphone, Star, TriangleAlert, Wand2 } from 'lucide-react';
import { clearHubConnection, getHubBaseUrlSync, isTauriMobileSync, usesCloudConnect } from '@/lib/mobile-connection';
import type { TFunction } from 'i18next';
import { Trans, useTranslation } from 'react-i18next';
import { UpdateRepoModal } from '../components/update-repo-modal/update-repo-modal';
import { useState, useEffect, useCallback, useId, useRef } from 'react';
import { clearClientHubState } from '@/lib/clear-client-hub-state';
import { resetTelemetryConsent } from '@/lib/telemetry-consent';
import { handleSessionExpired, holdPageOnSessionExpiry } from '@/lib/session-expired';
import {
  clearHubSteadySession,
  clearKeptStackUpdateOutcome,
  clearStackUpdatePending,
  isStackUpdatePending,
  markStackUpdatePending,
  readKeptStackUpdateOutcome,
  type StackUpdateOutcome,
  subscribeStackUpdate,
} from '@/lib/desktop-stack-session';
import { TranslatableError } from '@/types/error.types';
import { toast } from 'sonner';
import {
  checkForUpdates,
  type DesktopRestartState,
  type DesktopUpdateOutcome,
  type DesktopUpdateProgress,
  fetchHostListenerStatus,
  type HostListenerStatus,
  getDesktopRestartState,
  getInstalledDesktopVersion,
  installDesktopUpdate,
  isStackUpdateAvailable,
  isTauri,
  manualUpdateArtifactKind,
  manualUpdateFileName,
  openDesktopDownloadPage,
  performStackUpdate,
  performUpdate,
  restartDesktopApp,
  type UpdateActionResult,
  type UpdateInfo,
} from '@/lib/update-service';

/** The newer version that did not work on this Hub, and why. `tried` is false when it never got to run. */
type FailedHubUpdate = { version: string; reason: string; tried: boolean };

/**
 * Why the Hub would refuse an update, from `GET /api/system/update/blocked` or the same fields of
 * `GET /api/system/update/check`, whose body the generated client leaves untyped.
 */
type HubUpdateBlocks = {
  /** Why the Hub will refuse an update started here, even when a newer release exists. */
  updateBlockedReason?: string | null;
  /** Why the daily auto-update cannot move this Hub. */
  autoUpdateBlockedReason?: string | null;
  /** The desktop app on the Hub's computer is what updates it. */
  desktopAppUpdatesHub?: boolean;
  failedUpdate?: FailedHubUpdate | null;
};

type HubUpdateCheck = HubUpdateBlocks & {
  updateAvailable?: boolean;
  latest?: string;
  /** Set when the Hub could not look up the newest release, so it can't say whether this one is the latest. */
  latestLookupError?: string | null;
};

/** The one-click desktop app update, in the desktop window. */
type ShellInstallState =
  | { state: 'idle' }
  | {
      state: 'installing';
      progress: DesktopUpdateProgress | null;
      /** Set once the call failed and the page is starting the Hub again: after the install, or instead of it. */
      restartingHub: 'after-install' | 'after-failure' | null;
    }
  | DesktopUpdateOutcome;

/** What each step the desktop app reports reads as. A step not listed reads as the update starting. */
const SHELL_INSTALL_PHASE_KEYS: Record<string, string> = {
  prepare: 'SETTINGS_ACTIONS_SHELL_INSTALL_PREPARING',
  stop: 'SETTINGS_ACTIONS_SHELL_INSTALL_STOPPING_HUB',
  download: 'SETTINGS_ACTIONS_SHELL_INSTALL_DOWNLOADING',
  verify: 'SETTINGS_ACTIONS_SHELL_INSTALL_VERIFYING',
  install: 'SETTINGS_ACTIONS_SHELL_INSTALL_INSTALLING',
  done: 'SETTINGS_ACTIONS_SHELL_INSTALL_RESTARTING_APP',
  relaunch: 'SETTINGS_ACTIONS_SHELL_INSTALL_RESTARTING_APP',
};

/** `null` for an update that failed: the card's own notice says so, with the reason the Hub gives. */
const stackUpdateOutcomeMessage = (t: TFunction, outcome: StackUpdateOutcome) => {
  if (outcome.state === 'failed') return null;
  if (outcome.state === 'under_way') return t('SETTINGS_ACTIONS_UPDATE_RESTARTING');
  return outcome.state === 'completed'
    ? t('SETTINGS_ACTIONS_UPDATE_COMPLETE', { version: outcome.version })
    : t('SETTINGS_ACTIONS_UPDATE_NOT_CONFIRMED', { version: outcome.version });
};

/** A factory reset unpairs the Hub, so it ends on the pairing page: nobody can sign in before that. */
const FACTORY_RESET_DONE_ROUTE = '/device-registration';
/** How long the reset's toast is on screen before the page leaves. */
const FACTORY_RESET_TOAST_MS = 3000;
/**
 * What the reset says when it was asked to take the apps off Companion Portal and couldn't confirm it:
 * the Portal refused or couldn't be reached (`failed`), or hadn't answered when the reset went on
 * without it (`unconfirmed`), so it may still remove them.
 */
const FACTORY_RESET_PORTAL_APPS_NOTICE: Partial<Record<string, string>> = {
  failed: 'SETTINGS_FACTORY_RESET_PORTAL_APPS_LEFT',
  unconfirmed: 'SETTINGS_FACTORY_RESET_PORTAL_APPS_UNCONFIRMED',
};

/**
 * A `cihub` install has no desktop app, so the card says that instead of offering one. Unknown keeps the card.
 * The desktop window is the app itself, whatever the Hub can see of it. A Hub that says its desktop app
 * updates it has one, even when it can't read the app's token.
 */
function hubHasNoDesktopApp(listener: HostListenerStatus | null | undefined, desktopWindow: boolean, desktopAppUpdatesHub: boolean): boolean {
  return !desktopWindow && !desktopAppUpdatesHub && listener?.desktopApp === false;
}

/**
 * `manageHub`: whether this person may change the whole Hub (`useHubAccess`). A member doesn't see the
 * Hub update, auto-updates, app store repository, setup wizard or factory reset; the desktop app's own
 * update and the phone app's Hub switch act on this device, so they stay.
 */
export const GeneralActionsContainer = ({ manageHub = true }: { manageHub?: boolean } = {}) => {
  const { t } = useTranslation();
  const { version, refreshAppContext, userSettings } = useAppContext();
  const deviceName = userSettings?.ciHubDeviceSlug?.trim() ?? '';
  const demoMode = useDemoMode();

  // A stack update outlives this component: the request returns in a second, the Hub is
  // recreated over the next minute, and the user may switch tabs in between. The pending
  // marker in sessionStorage is the source of truth; `hub_hello` on the app SSE stream
  // resolves it (see `lib/hub-hello.ts`) and the subscription below turns that into UI.
  const [updating, setUpdating] = useState<boolean>(() => isStackUpdatePending());
  const [checking, setChecking] = useState(false);
  const [stackMessage, setStackMessage] = useState<string | null>(() => {
    if (isStackUpdatePending()) return t('SETTINGS_ACTIONS_UPDATE_RESTARTING');
    // An update that ended while no panel was mounted has only this left to say so.
    const kept = readKeptStackUpdateOutcome();
    return kept ? stackUpdateOutcomeMessage(t, kept) : null;
  });
  const [shellMessage, setShellMessage] = useState<string | null>(null);
  const [autoUpdates, setAutoUpdates] = useState(true);
  const [autoUpdatesLoading, setAutoUpdatesLoading] = useState(false);
  const autoUpdatesId = useId();
  const autoUpdatesTitleId = `${autoUpdatesId}-title`;
  const autoUpdatesDescriptionId = `${autoUpdatesId}-description`;
  const [restartingWizard, setRestartingWizard] = useState(false);
  const [factoryResetOpen, setFactoryResetOpen] = useState(false);
  const [factoryResetPhrase, setFactoryResetPhrase] = useState('');
  const [factoryResetting, setFactoryResetting] = useState(false);
  // Off by default: the apps stay listed in Companion Portal, so pairing this Hub again reinstalls them.
  const [factoryResetRemovePortalApps, setFactoryResetRemovePortalApps] = useState(false);
  // The reset ran, but the Portal didn't confirm dropping the apps. The dialog stays to say so.
  const [factoryResetPortalAppsNotice, setFactoryResetPortalAppsNotice] = useState<string | null>(null);
  const [shellUpdate, setShellUpdate] = useState<UpdateInfo | null>(null);
  const [shellVersion, setShellVersion] = useState<string | null>(null);
  const [updatingShell, setUpdatingShell] = useState(false);
  const [shellRestart, setShellRestart] = useState<DesktopRestartState | null>(null);
  const [restartingShell, setRestartingShell] = useState(false);
  const [shellInstall, setShellInstall] = useState<ShellInstallState>({ state: 'idle' });
  // `undefined` until the Hub answers, so the Desktop app card doesn't offer a download and then take
  // it back on a Hub without one. `null` when it couldn't say.
  const [hostListener, setHostListener] = useState<HostListenerStatus | null | undefined>(undefined);
  const hostListenerReachable = hostListener?.reachable ?? null;
  // The app context offers a stack update whenever the registry has a newer tag. Only the Hub knows
  // whether it will take it (a Windows desktop install, a node whose compose env file isn't the one
  // it mounts). Without its answer the button ends in "Update failed".
  const [stackBlock, setStackBlock] = useState<{
    update: string | null;
    auto: string | null;
    desktopApp: boolean;
    failed: FailedHubUpdate | null;
  }>({ update: null, auto: null, desktopApp: false, failed: null });
  // Bumped when a newer update check starts, so the slower answer of an older one is dropped.
  const stackCheckSeq = useRef(0);
  const autoUpdatesBlockedId = `${autoUpdatesId}-blocked`;
  const [switchHubOpen, setSwitchHubOpen] = useState(false);
  // Set while a factory reset keeps this page from being sent to sign-in.
  const releaseFactoryResetPage = useRef<(() => void) | null>(null);
  // `done` once the Hub is reset and the page has yet to leave for pairing, `leaving` once it has gone.
  const factoryResetPhase = useRef<'idle' | 'running' | 'done' | 'leaving'>('idle');
  const factoryResetLeaveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const factoryResetPanelMounted = useRef(false);
  useEffect(() => {
    factoryResetPanelMounted.current = true;
    return () => {
      factoryResetPanelMounted.current = false;
      // Another Settings tab or Back takes this panel away. A reset still running keeps its hold and its
      // answer sends the page on: let go, the next refused request went to sign-in, which an unpaired
      // Hub can't use. After the reset the page goes to pairing now instead of after the toast.
      if (factoryResetPhase.current === 'running') {
        return;
      }
      if (factoryResetPhase.current === 'done') {
        factoryResetPhase.current = 'leaving';
        if (factoryResetLeaveTimer.current !== null) {
          clearTimeout(factoryResetLeaveTimer.current);
          factoryResetLeaveTimer.current = null;
        }
        window.location.href = FACTORY_RESET_DONE_ROUTE;
      }
      releaseFactoryResetPage.current?.();
    };
  }, []);

  const desktop = isTauri();
  // The desktop app's own window, where this page can ask the app to install its update. `isTauri()`
  // is true in the phone app too, which only reaches a Hub over the network, like a browser.
  const desktopWindow = desktop && !isTauriMobileSync();
  const noDesktopApp = hubHasNoDesktopApp(hostListener, desktopWindow, stackBlock.desktopApp);

  const getUpdateMessage = useCallback(
    (result: UpdateActionResult) =>
      result.defaultMessage
        ? t(result.messageKey, { defaultValue: result.defaultMessage, ...result.messageParams })
        : t(result.messageKey, result.messageParams ?? {}),
    [t],
  );

  const handleRestartWizard = useCallback(async () => {
    setRestartingWizard(true);
    try {
      const result = await sdkResult(restartOnboarding());
      if (!result.ok) throw new Error(`HTTP ${result.status}`);
      window.location.href = '/onboarding';
    } catch {
      setRestartingWizard(false);
      toast.error(t('SETTINGS_WIZARD_RESTART_ERROR'));
    }
  }, [t]);

  const setFactoryResetDialogOpen = useCallback(
    (open: boolean) => {
      // The Hub is already reset when the dialog is only left open to say the Portal still lists its
      // apps. Closing it goes on to pairing, as a reset that needed no warning does.
      if (!open && factoryResetPortalAppsNotice) {
        factoryResetPhase.current = 'leaving';
        window.location.href = FACTORY_RESET_DONE_ROUTE;
        return;
      }
      setFactoryResetOpen(open);
      // Cancel, the X, and a click outside all close through here. A phrase left in state would
      // still match the device name, so the next open could wipe the Hub in one click.
      if (!open) {
        setFactoryResetPhrase('');
        setFactoryResetRemovePortalApps(false);
      }
    },
    [factoryResetPortalAppsNotice],
  );

  const handleFactoryReset = useCallback(async () => {
    if (demoMode) {
      toast.error(t('SERVER_ERROR_NOT_ALLOWED_IN_DEMO'));
      return;
    }
    const typedName = factoryResetPhrase.trim();
    if (!deviceName || typedName !== deviceName) {
      toast.error(t('SETTINGS_FACTORY_RESET_CONFIRMATION_MISMATCH'));
      return;
    }

    setFactoryResetting(true);
    // The reset deletes every user, so this page's next request is refused, maybe before the reset has
    // even answered. Refused, it went to sign-in and took the toast and the warning below with it.
    // Held from here until the page leaves on its own.
    releaseFactoryResetPage.current?.();
    releaseFactoryResetPage.current = holdPageOnSessionExpiry();
    factoryResetPhase.current = 'running';
    try {
      const result = await factoryReset({ body: { confirmation: typedName, removeAppsFromPortal: factoryResetRemovePortalApps } });
      if (result.error) {
        throw result.error instanceof Error ? result.error : new Error(String(result.error));
      }
      clearClientHubState();
      // The saved choice is gone, so this page stops reporting on its own cached answer now, not at the next refresh.
      resetTelemetryConsent();
      factoryResetPhase.current = 'done';
      const portalAppsNotice = FACTORY_RESET_PORTAL_APPS_NOTICE[(result.data as { portalApps?: string } | undefined)?.portalApps ?? ''];
      // Asked to take the apps off the Portal and it didn't confirm: say so before leaving, since a
      // toast would go with the page. The X, Escape and a click outside can close the dialog while the
      // reset runs, so it opens again to say it. Closed, it left the page on a Hub that was reset.
      if (portalAppsNotice && factoryResetPanelMounted.current) {
        setFactoryResetting(false);
        setFactoryResetPortalAppsNotice(portalAppsNotice);
        setFactoryResetOpen(true);
        return;
      }
      setFactoryResetOpen(false);
      // A panel that went away while the reset ran has no dialog left to warn in.
      if (portalAppsNotice) {
        toast.warning(t(portalAppsNotice));
      } else {
        toast.success(t('SETTINGS_FACTORY_RESET_SUCCESS'));
      }
      factoryResetLeaveTimer.current = setTimeout(() => {
        factoryResetLeaveTimer.current = null;
        factoryResetPhase.current = 'leaving';
        window.location.href = FACTORY_RESET_DONE_ROUTE;
      }, FACTORY_RESET_TOAST_MS);
    } catch (error) {
      // A reset that stopped may have kept every user (it says so when files were left), so the page goes
      // on as usual. If it did delete them, the next refused request sends the page to sign-in.
      factoryResetPhase.current = 'idle';
      releaseFactoryResetPage.current?.();
      releaseFactoryResetPage.current = null;
      setFactoryResetting(false);
      // Refused before it ran: the session had already ended, so nothing was reset. The hold kept that
      // refusal from reaching sign-in, so it goes there now instead of saying the reset stopped halfway.
      if (error instanceof TranslatableError && error.http?.status === 401) {
        await handleSessionExpired();
        return;
      }
      // A reset that stopped on files it could not delete says how many, which, and how to finish, and
      // one that refused a home folder as the data folder names it. Anything else may have stopped
      // anywhere, and running it again is the advice.
      toast.error(
        error instanceof TranslatableError &&
          (error.message === 'SETTINGS_FACTORY_RESET_FILES_LEFT' || error.message === 'SETTINGS_FACTORY_RESET_DATA_ROOT_REFUSED')
          ? t(error.message, error.intlParams ?? {})
          : t('SETTINGS_FACTORY_RESET_ERROR'),
      );
    }
  }, [demoMode, deviceName, factoryResetPhrase, factoryResetRemovePortalApps, t]);

  const refreshShellUpdateState = useCallback(async () => {
    const installedVersion = desktop ? await getInstalledDesktopVersion() : null;
    setShellVersion(installedVersion);
    setShellRestart(desktop ? await getDesktopRestartState() : null);
    // The desktop app names an installer only when a newer version exists. Settings is signed in, so
    // the Hub can look up the installer of the version this computer already runs.
    const info = await checkForUpdates(installedVersion ?? undefined, { askHubForInstaller: true });
    setShellUpdate(info);
    return info;
  }, [desktop]);

  const refreshHostListenerStatus = useCallback(async () => {
    const status = await fetchHostListenerStatus();
    // A Hub that doesn't answer this time, say mid-restart, hasn't taken back what it said before.
    setHostListener((previous) => status ?? previous ?? null);
  }, []);

  useEffect(() => {
    void refreshShellUpdateState();
  }, [refreshShellUpdateState]);

  useEffect(
    () =>
      subscribeStackUpdate((outcome) => {
        // On screen now, so the next visit doesn't repeat it.
        clearKeptStackUpdateOutcome();
        setUpdating(outcome.state === 'under_way');
        setStackMessage(stackUpdateOutcomeMessage(t, outcome));
        void refreshAppContext();
        // Asked while the Hub was restarting, it couldn't say whether it has a desktop app.
        void refreshHostListenerStatus();
      }),
    [refreshAppContext, refreshHostListenerStatus, t],
  );

  // Shown once. The state above has it now so coming back to this tab later doesn't repeat it.
  // Reading it again here catches an outcome that landed between the first render and the subscription.
  useEffect(() => {
    if (!isStackUpdatePending()) {
      const kept = readKeptStackUpdateOutcome();
      if (kept) {
        setUpdating(false);
        setStackMessage(stackUpdateOutcomeMessage(t, kept));
      }
    }
    clearKeptStackUpdateOutcome();
  }, [t]);

  const handleStopWaiting = useCallback(() => {
    clearStackUpdatePending();
    setUpdating(false);
    setStackMessage(null);
  }, []);

  useEffect(() => {
    void refreshHostListenerStatus();
  }, [refreshHostListenerStatus]);

  const applyStackBlock = useCallback((blocks: HubUpdateBlocks | null) => {
    setStackBlock({
      update: blocks?.updateBlockedReason ?? null,
      auto: blocks?.autoUpdateBlockedReason ?? null,
      desktopApp: blocks?.desktopAppUpdatesHub === true,
      failed: blocks?.failedUpdate ?? null,
    });
  }, []);
  // A browser's update leaves the desktop app out (#2316) unless only the desktop app can update this
  // Hub: the updater can't reproduce the stack (the daily update's refusal) and the update isn't blocked.
  const browserUpdateUsesDesktopApp = stackBlock.auto !== null && stackBlock.update === null;

  // `blocked`, not `check`: this runs on every visit, and `check` also looks up the registry and wakes
  // every connected agent when an update is available. Only the Hub update card reads the answer, so a
  // member, who doesn't see that card, isn't asked.
  const askHub = useCallback(async (): Promise<HubUpdateBlocks | null> => {
    const seq = ++stackCheckSeq.current;
    // A Hub that is restarting doesn't answer. The update button then shows as it did before.
    const blocks = (await unwrapSdkOrNull(getUpdateBlocks()).catch(() => undefined)) as HubUpdateBlocks | null | undefined;
    if (blocks !== undefined && seq === stackCheckSeq.current) applyStackBlock(blocks);
    return blocks ?? null;
  }, [applyStackBlock]);

  useEffect(() => {
    if (!manageHub) {
      return;
    }
    void askHub();
    // The Hub that is back after an update knows whether that update worked.
    const unsubscribe = subscribeStackUpdate(() => void askHub());
    return () => {
      unsubscribe();
      stackCheckSeq.current += 1;
    };
  }, [askHub, manageHub]);

  useEffect(() => {
    if (!manageHub) {
      return;
    }
    void unwrapSdkOrNull(getAutoUpdates()).then((data) => {
      const enabled = (data as { enabled?: boolean } | null)?.enabled;
      if (typeof enabled === 'boolean') setAutoUpdates(enabled);
    });
  }, [manageHub]);

  const handleCheckForUpdates = useCallback(async () => {
    setChecking(true);
    setStackMessage(null);
    stackCheckSeq.current += 1;
    try {
      const result = await sdkResult(checkHubForUpdates());
      if (!result.ok) throw new Error(`HTTP ${result.status}`);
      const data = (result.data ?? {}) as HubUpdateCheck;
      applyStackBlock(data);
      await refreshAppContext();
      await refreshShellUpdateState();
      await refreshHostListenerStatus();
      if (data.updateAvailable) {
        toast.success(t('SETTINGS_ACTIONS_UPDATE_AVAILABLE', { version: data.latest ?? version.latest }));
      } else if (data.latestLookupError || data.latest === 'unknown') {
        toast.error(t('SETTINGS_ACTIONS_CHECK_UPDATE_FAILED'));
      } else {
        toast.success(t('SETTINGS_ACTIONS_ON_LATEST_VERSION'));
      }
    } catch {
      toast.error(t('SETTINGS_ACTIONS_CHECK_UPDATE_FAILED'));
    } finally {
      setChecking(false);
    }
  }, [applyStackBlock, refreshAppContext, refreshHostListenerStatus, refreshShellUpdateState, t, version.latest]);

  const handleUpdate = useCallback(async () => {
    setUpdating(true);
    setStackMessage(null);
    try {
      // The button shows before the Hub has said whether it has a desktop app.
      const listener = hostListener === undefined ? await fetchHostListenerStatus() : hostListener;
      const stackResult = await performStackUpdate(version.latest, {
        noDesktopApp: hubHasNoDesktopApp(listener, desktopWindow, stackBlock.desktopApp),
      });
      if (stackResult.ok) {
        markStackUpdatePending(version.current);
        clearHubSteadySession();
        setStackMessage(getUpdateMessage(stackResult));
      } else if (!isStackUpdatePending()) {
        // A Hub that started and then failed has written down why, and the card's own notice says it.
        const refused = stackResult.messageKey === 'SETTINGS_ACTIONS_UPDATE_REFUSED';
        const failed = refused ? null : (await askHub())?.failedUpdate;
        setStackMessage(failed ? null : getUpdateMessage(stackResult));
        setUpdating(false);
      }
      // Otherwise the Hub has said that the update is under way and not that it failed. Only this request was
      // cut off: some proxies between a page and the Hub don't wait for a long download.
    } catch {
      setStackMessage(t('SETTINGS_ACTIONS_UPDATE_REQUEST_FAILED'));
      setUpdating(false);
    }
  }, [askHub, desktopWindow, getUpdateMessage, hostListener, stackBlock.desktopApp, t, version.latest, version.current]);

  const handleShellUpdate = useCallback(async () => {
    setUpdatingShell(true);
    setShellMessage(null);
    try {
      const info = shellUpdate ?? (await refreshShellUpdateState());
      if (!info?.downloadUrl) {
        const message = t('SETTINGS_ACTIONS_UPDATE_NO_DOWNLOAD_URL');
        setShellMessage(message);
        toast.error(message);
        return;
      }

      const result = await performUpdate(info);
      const message = getUpdateMessage(result);
      setShellMessage(message);
      if (result.ok) {
        toast.success(message);
      } else {
        toast.error(message);
      }
    } catch {
      setShellMessage(t('SETTINGS_ACTIONS_UPDATE_REQUEST_FAILED'));
    } finally {
      setUpdatingShell(false);
    }
  }, [getUpdateMessage, refreshShellUpdateState, shellUpdate, t]);

  const handleShellRestart = useCallback(async () => {
    setRestartingShell(true);
    // On success the app exits; it only comes back here when the restart was refused.
    if (!(await restartDesktopApp())) {
      setRestartingShell(false);
      toast.error(t('DESKTOP_RESTART_FAILED'));
    }
  }, [t]);

  const handleShellInstall = useCallback(async () => {
    if (!shellUpdate?.downloadUrl) return;
    setShellMessage(null);
    setShellInstall({ state: 'installing', progress: null, restartingHub: null });
    // On success the app exits into the new version, so this usually never returns.
    const outcome = await installDesktopUpdate(shellUpdate, {
      onProgress: (progress) => setShellInstall((current) => (current.state === 'installing' ? { ...current, progress } : current)),
      onRestartingHub: (installed) =>
        setShellInstall((current) =>
          current.state === 'installing' ? { ...current, restartingHub: installed ? 'after-install' : 'after-failure' } : current,
        ),
    });
    setShellInstall(outcome);
  }, [shellUpdate]);

  const handleAutoUpdatesToggle = useCallback(async () => {
    // Stay focusable while the save runs. `disabled` would drop keyboard focus to the page.
    if (autoUpdatesLoading) return;
    setAutoUpdatesLoading(true);
    const newValue = !autoUpdates;
    try {
      const result = await sdkResult(updateAutoUpdatesSetting({ body: { enabled: newValue } }));
      if (!result.ok) throw new Error(`HTTP ${result.status}`);
      setAutoUpdates(newValue);
    } catch {
      // The switch only moves after a successful save, so a failure leaves the previous position.
      toast.error(t('SETTINGS_ACTIONS_AUTO_UPDATE_SAVE_ERROR'));
    }
    setAutoUpdatesLoading(false);
  }, [autoUpdates, autoUpdatesLoading, t]);

  const stackUpdateAvailable = isStackUpdateAvailable(version.current, version.latest);
  // After an update installed while the app was open, the running version is no longer what this
  // computer has installed.
  const installedShellVersion = (shellRestart?.restartRequired && shellRestart.installedVersion) || shellVersion;
  const displayVersion = version.current || t('COMMON_UNKNOWN');
  const latestVersion = version.latest;

  /**
   * The desktop button only downloads an installer. Spell out the remaining
   * steps for this computer's package format, including Linux apt/rpm.
   */
  const renderManualUpdateInstructions = () => {
    if (!shellUpdate?.downloadUrl) {
      return null;
    }

    const kind = manualUpdateArtifactKind(shellUpdate.downloadUrl);
    const platform = shellUpdate.platform;
    // Commands name the downloaded file exactly, quoted for the space in "Companion Hub_…": a glob
    // like `./companion-hub_*.deb` matched no download, so apt refused it. A name that isn't safe to
    // quote gets the same step without a command.
    const fileName = manualUpdateFileName(shellUpdate.downloadUrl);
    let steps: { text: string; command?: string }[] | null = null;

    if (kind === 'appimage') {
      steps = [
        { text: t('SETTINGS_ACTIONS_MANUAL_UPDATE_STEP_DOWNLOAD') },
        fileName
          ? { text: t('SETTINGS_ACTIONS_MANUAL_UPDATE_APPIMAGE_STEP_REPLACE'), command: `chmod +x "./${fileName}"` }
          : { text: t('SETTINGS_ACTIONS_MANUAL_UPDATE_APPIMAGE_STEP_REPLACE_NO_COMMAND') },
        { text: t('SETTINGS_ACTIONS_MANUAL_UPDATE_STEP_RELAUNCH') },
      ];
    } else if (kind === 'deb' || kind === 'rpm') {
      // Install over the current app, never remove it first. Removing the package runs the installed
      // release's cleanup, which takes the Hub and its apps down, and an older release's also deletes the
      // Hub's database, every app's data, and the Hub's folder. An install in place skips that: the old
      // package's deb `postrm` sees `upgrade`, its rpm `postun` sees 1.
      // The version this computer already runs is installed again: apt skips it as "already the
      // newest version" and `rpm -U` refuses it as "already installed" without these flags.
      const reinstall = shellVersion !== null && shellUpdate.latestVersion === shellVersion;
      const install = kind === 'deb' ? `sudo apt install${reinstall ? ' --reinstall' : ''}` : `sudo rpm -U${reinstall ? ' --replacepkgs' : ''}`;
      steps = [
        { text: t('SETTINGS_ACTIONS_MANUAL_UPDATE_STEP_DOWNLOAD') },
        fileName
          ? {
              text: t(reinstall ? 'SETTINGS_ACTIONS_MANUAL_UPDATE_STEP_REINSTALL' : 'SETTINGS_ACTIONS_MANUAL_UPDATE_STEP_INSTALL'),
              command: `${install} "./${fileName}"`,
            }
          : {
              text: t(
                reinstall ? 'SETTINGS_ACTIONS_MANUAL_UPDATE_STEP_REINSTALL_NO_COMMAND' : 'SETTINGS_ACTIONS_MANUAL_UPDATE_STEP_INSTALL_NO_COMMAND',
              ),
            },
        { text: t('SETTINGS_ACTIONS_MANUAL_UPDATE_STEP_RELAUNCH') },
      ];
    } else if (kind === 'dmg' || platform === 'macos') {
      steps = [
        { text: t('SETTINGS_ACTIONS_MANUAL_UPDATE_STEP_DOWNLOAD') },
        { text: t('SETTINGS_ACTIONS_MANUAL_UPDATE_MACOS_STEP_OPEN') },
        { text: t('SETTINGS_ACTIONS_MANUAL_UPDATE_STEP_RELAUNCH') },
      ];
    } else if (kind === 'exe' || kind === 'msi' || platform === 'windows') {
      steps = [
        { text: t('SETTINGS_ACTIONS_MANUAL_UPDATE_STEP_DOWNLOAD') },
        { text: t('SETTINGS_ACTIONS_MANUAL_UPDATE_WINDOWS_STEP_QUIT') },
        { text: t('SETTINGS_ACTIONS_MANUAL_UPDATE_WINDOWS_STEP_RUN') },
        { text: t('SETTINGS_ACTIONS_MANUAL_UPDATE_STEP_RELAUNCH') },
      ];
    }

    if (!steps) return null;

    return (
      <Card className="mt-4 w-full max-w-md" data-testid="manual-update-instructions">
        <CardHeader className="p-3 pb-1">
          <CardTitle className="text-base">{t('SETTINGS_ACTIONS_MANUAL_UPDATE_TITLE')}</CardTitle>
          <CardDescription>{t('SETTINGS_ACTIONS_MANUAL_UPDATE_INTRO')}</CardDescription>
        </CardHeader>
        <CardContent className="p-3 pt-1">
          <ol className="list-decimal list-inside space-y-2 text-sm">
            {steps.map((step) => (
              <li key={step.text}>
                {step.text}
                {step.command ? <code className="mt-1 block select-all rounded bg-muted px-2 py-1 font-mono text-xs">{step.command}</code> : null}
              </li>
            ))}
          </ol>
        </CardContent>
      </Card>
    );
  };

  /**
   * The desktop window installs the update itself. When that fails, the card offers the installer
   * download and the steps to install it by hand, as it does in a browser.
   */
  const renderShellInstall = (update: UpdateInfo) => {
    const installing = shellInstall.state === 'installing';
    const kind = manualUpdateArtifactKind(update.downloadUrl);
    // A .deb or .rpm installs through pkexec, which asks for the password; an AppImage is copied in place.
    const asksForPassword = kind === 'deb' || kind === 'rpm';
    let progressKey = 'SETTINGS_ACTIONS_SHELL_INSTALL_STARTING';
    if (shellInstall.state === 'installing') {
      if (shellInstall.restartingHub === 'after-install') {
        progressKey = 'SETTINGS_ACTIONS_SHELL_INSTALL_RESTART_FAILED_RESTARTING_HUB';
      } else if (shellInstall.restartingHub === 'after-failure') {
        progressKey = 'SETTINGS_ACTIONS_SHELL_INSTALL_RESTARTING_HUB';
      } else {
        progressKey = SHELL_INSTALL_PHASE_KEYS[shellInstall.progress?.phase ?? ''] ?? progressKey;
      }
    }
    // What the page did about the Hub, which the updater may have stopped, once the call failed.
    const renderHubAfterUpdate = (outcome: { hub: 'running' | 'restarted' | 'restart-failed'; hubError?: string }) => (
      <>
        {outcome.hub === 'restarted' ? <p className="text-muted-foreground">{t('SETTINGS_ACTIONS_SHELL_INSTALL_HUB_RESTARTED')}</p> : null}
        {outcome.hub === 'restart-failed' ? (
          <p className="text-muted-foreground">{t('SETTINGS_ACTIONS_SHELL_INSTALL_HUB_RESTART_FAILED', { error: outcome.hubError ?? '' })}</p>
        ) : null}
      </>
    );

    return (
      <>
        <Button onClick={handleShellInstall} disabled={installing || shellInstall.state === 'installed'} data-testid="hub-shell-install-btn">
          {installing ? (
            <>
              <Loader2 className="h-4 w-4 animate-spin mr-2" />
              {t('SETTINGS_ACTIONS_SHELL_INSTALLING')}
            </>
          ) : (
            t('SETTINGS_ACTIONS_SHELL_INSTALL_VERSION', { version: update.latestVersion })
          )}
        </Button>
        {shellInstall.state === 'installing' ? (
          <div className="mt-3 space-y-1 text-sm" role="status" data-testid="desktop-update-progress">
            <p>{t(progressKey, { version: update.latestVersion })}</p>
            {asksForPassword && !shellInstall.restartingHub ? (
              <p className="text-muted-foreground">{t('SETTINGS_ACTIONS_SHELL_INSTALL_PASSWORD_HINT')}</p>
            ) : null}
            {/* Said up front: the app exits within moments of installing, so a later step rarely shows.
                Apps up to 0.2.77 on Linux exit without opening the new version. */}
            {shellInstall.restartingHub ? null : <p className="text-muted-foreground">{t('SETTINGS_ACTIONS_SHELL_INSTALL_RESTART_HINT')}</p>}
          </div>
        ) : null}
        {shellInstall.state === 'installed' && shellInstall.restart === 'restarting' ? (
          <p className="mt-3 text-sm" role="status" data-testid="desktop-update-progress">
            {t('SETTINGS_ACTIONS_SHELL_INSTALL_RESTARTING_APP', { version: update.latestVersion })}
          </p>
        ) : null}
        {/* Installed, so nothing to download or install by hand: only the restart is left. */}
        {shellInstall.state === 'installed' && shellInstall.restart === 'failed' ? (
          <div className="mt-3 space-y-1 text-sm" role="status" data-testid="desktop-update-restart-failed">
            <p>{t('SETTINGS_ACTIONS_SHELL_INSTALL_RESTART_FAILED', { version: update.latestVersion })}</p>
            {renderHubAfterUpdate(shellInstall)}
          </div>
        ) : null}
        {shellInstall.state === 'failed' && shellInstall.reason === 'busy' ? (
          <p className="mt-3 text-sm" role="status" data-testid="desktop-update-busy">
            {t('SETTINGS_ACTIONS_SHELL_INSTALL_BUSY')}
          </p>
        ) : null}
        {shellInstall.state === 'failed' && shellInstall.reason !== 'busy' ? (
          <div className="mt-3" data-testid="desktop-update-failed">
            <div className="mb-3 space-y-1 text-sm">
              <p className="text-destructive">
                {shellInstall.reason === 'unsupported'
                  ? t('SETTINGS_ACTIONS_SHELL_INSTALL_UNSUPPORTED')
                  : t('SETTINGS_ACTIONS_SHELL_INSTALL_FAILED', { error: shellInstall.error })}
              </p>
              {renderHubAfterUpdate(shellInstall)}
            </div>
            <Button variant="outline" onClick={handleShellUpdate} disabled={updatingShell} data-testid="hub-shell-update-btn">
              {updatingShell ? (
                <>
                  <Loader2 className="h-4 w-4 animate-spin mr-2" />
                  {t('SETTINGS_ACTIONS_CHECKING')}
                </>
              ) : (
                t('SETTINGS_ACTIONS_DOWNLOAD_INSTALLER_VERSION', { version: update.latestVersion })
              )}
            </Button>
            {shellMessage ? <p className="mt-3 text-sm text-muted-foreground">{shellMessage}</p> : null}
            {renderManualUpdateInstructions()}
          </div>
        ) : null}
      </>
    );
  };

  const renderUpdateButton = () => {
    if (stackMessage) {
      return (
        <div className="flex items-center gap-2 p-3 rounded-md bg-muted text-sm" data-testid="hub-update-status">
          {updating && <Loader2 className="h-4 w-4 animate-spin" />}
          <span className="flex-1">{stackMessage}</span>
          {updating ? (
            <Button variant="ghost" size="sm" onClick={handleStopWaiting} data-testid="hub-update-stop-waiting">
              {t('SETTINGS_ACTIONS_UPDATE_STOP_WAITING')}
            </Button>
          ) : (
            <Button variant="ghost" size="sm" onClick={() => setStackMessage(null)} data-testid="hub-update-dismiss">
              {t('SETTINGS_ACTIONS_UPDATE_DISMISS')}
            </Button>
          )}
        </div>
      );
    }

    if (stackUpdateAvailable && stackBlock.update) {
      return (
        <div className="space-y-1 rounded-md bg-muted p-3 text-sm" data-testid="hub-update-blocked">
          {/* Only a refusal that names the desktop app sends people to its card: a dev-channel pin or a
              source Hub outside a container is not fixed by updating the app. */}
          <p>
            {t(desktopWindow && stackBlock.desktopApp ? 'SETTINGS_ACTIONS_STACK_UPDATE_BLOCKED_DESKTOP' : 'SETTINGS_ACTIONS_STACK_UPDATE_BLOCKED')}
          </p>
          <p className="text-xs text-muted-foreground">{stackBlock.update}</p>
        </div>
      );
    }

    if (stackUpdateAvailable) {
      const release = version.releases?.find((r) => r.version === latestVersion) ?? version.releases?.[0];
      const releaseBody = release?.body?.trim() ?? '';
      // Backend currently stubs body as "Release <version>"; skip that redundancy.
      const showBody = Boolean(releaseBody) && releaseBody !== `Release ${release?.version}`;

      return (
        <div>
          <Button onClick={handleUpdate} disabled={updating} className="mb-4" data-testid="hub-update-btn">
            {updating ? (
              <>
                <Loader2 className="h-4 w-4 animate-spin mr-2" />
                {t('SETTINGS_ACTIONS_STACK_UPDATING')}
              </>
            ) : (
              t('SETTINGS_ACTIONS_UPDATE_STACK_TO_VERSION', { version: latestVersion })
            )}
          </Button>
          {release ? (
            <Card className="mt-3 relative overflow-hidden w-full max-w-md" data-testid="hub-latest-release-card">
              <div className="absolute -right-3 -top-3 text-yellow-500 opacity-20 rotate-12 pointer-events-none">
                <Star size={40} fill="currentColor" />
              </div>
              <CardHeader className={showBody ? 'p-3 pb-2' : 'p-3'}>
                <CardTitle className="text-base">{t('SETTINGS_ACTIONS_VERSION_LABEL', { version: release.version })}</CardTitle>
              </CardHeader>
              {showBody ? (
                <CardContent className="p-3 pt-0">
                  <Markdown className="text-sm prose-sm" content={release.body} />
                </CardContent>
              ) : null}
            </Card>
          ) : null}
        </div>
      );
    }

    return (
      <Button onClick={handleCheckForUpdates} disabled={checking} variant="outline" data-testid="hub-check-updates-btn">
        {checking ? (
          <>
            <Loader2 className="h-4 w-4 animate-spin mr-2" />
            {t('SETTINGS_ACTIONS_CHECKING')}
          </>
        ) : (
          t('SETTINGS_ACTIONS_CHECK_FOR_UPDATES')
        )}
      </Button>
    );
  };

  return (
    <div className="space-y-6">
      {manageHub && (
        <Card>
          <CardHeader>
            <div className="flex items-center gap-2">
              <ArrowUpCircle className="h-5 w-5 shrink-0 text-muted-foreground" />
              <CardTitle className="text-xl">{t('SETTINGS_ACTIONS_HUB_STACK_TITLE')}</CardTitle>
            </div>
            <CardDescription>{t('SETTINGS_ACTIONS_CURRENT_VERSION', { version: displayVersion })}</CardDescription>
          </CardHeader>
          <CardContent>
            <p className="text-sm text-muted-foreground mb-4">
              {stackUpdateAvailable ? t('SETTINGS_ACTIONS_NEW_VERSION', { version: latestVersion }) : t('SETTINGS_ACTIONS_STAY_UP_TO_DATE')}
            </p>
            {stackBlock.failed && !updating ? (
              <div className="mb-4 space-y-1 rounded-md bg-muted p-3 text-sm" data-testid="hub-update-failed">
                <p>
                  {t(stackBlock.failed.tried ? 'SETTINGS_ACTIONS_STACK_UPDATE_DID_NOT_WORK' : 'SETTINGS_ACTIONS_STACK_UPDATE_NOT_INSTALLED', {
                    version: stackBlock.failed.version,
                    current: displayVersion,
                  })}
                </p>
                <p className="text-xs text-muted-foreground">{stackBlock.failed.reason}</p>
              </div>
            ) : null}
            {renderUpdateButton()}

            <div className="mt-6 pt-6 border-t">
              <div className="flex items-center justify-between gap-4">
                <div>
                  <h3 id={autoUpdatesTitleId} className="text-sm font-medium">
                    {t('SETTINGS_ACTIONS_AUTO_UPDATE_STACK_TITLE')}
                  </h3>
                  <p id={autoUpdatesDescriptionId} className="text-sm text-muted-foreground">
                    {t('SETTINGS_ACTIONS_AUTO_UPDATE_STACK_DESCRIPTION')}
                  </p>
                  {stackBlock.auto ? (
                    <p id={autoUpdatesBlockedId} className="mt-1 text-sm text-muted-foreground" data-testid="auto-update-blocked">
                      {t('SETTINGS_ACTIONS_AUTO_UPDATE_STACK_BLOCKED')}
                    </p>
                  ) : null}
                </div>
                <button
                  type="button"
                  role="switch"
                  aria-checked={autoUpdates}
                  aria-labelledby={autoUpdatesTitleId}
                  aria-describedby={stackBlock.auto ? `${autoUpdatesDescriptionId} ${autoUpdatesBlockedId}` : autoUpdatesDescriptionId}
                  aria-disabled={autoUpdatesLoading}
                  aria-busy={autoUpdatesLoading}
                  onClick={handleAutoUpdatesToggle}
                  className={`relative inline-flex h-6 w-11 shrink-0 items-center rounded-full transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background ${autoUpdates ? 'bg-primary' : 'bg-foreground/50'} ${autoUpdatesLoading ? 'cursor-wait opacity-50' : ''}`}
                >
                  <span
                    className={`inline-block h-4 w-4 transform rounded-full bg-background transition-transform ${autoUpdates ? 'translate-x-6' : 'translate-x-1'}`}
                  />
                </button>
              </div>
            </div>
          </CardContent>
        </Card>
      )}

      {noDesktopApp ? (
        <Card>
          <CardHeader>
            <CardTitle className="text-xl">{t('SETTINGS_ACTIONS_SHELL_UPDATE_TITLE')}</CardTitle>
            {/* A member has neither the Hub stack card nor a reason to update from this page. */}
            <CardDescription data-testid="desktop-app-cli-install-note">
              <Trans
                i18nKey={manageHub ? 'SETTINGS_ACTIONS_SHELL_CLI_INSTALL_HOW_TO_UPDATE' : 'SETTINGS_ACTIONS_SHELL_CLI_INSTALL'}
                components={{ code: <code className="rounded bg-muted px-1 font-mono text-xs" /> }}
              />
            </CardDescription>
          </CardHeader>
        </Card>
      ) : desktopWindow || hostListener !== undefined ? (
        <Card data-testid="desktop-shell-update-card">
          <CardHeader>
            <CardTitle className="text-xl">{t('SETTINGS_ACTIONS_SHELL_UPDATE_TITLE')}</CardTitle>
            <CardDescription>
              {installedShellVersion
                ? t('SETTINGS_ACTIONS_SHELL_UPDATE_SUBTITLE_WITH_VERSION', { version: installedShellVersion })
                : t('SETTINGS_ACTIONS_SHELL_UPDATE_SUBTITLE')}
            </CardDescription>
          </CardHeader>
          <CardContent>
            {/* The Hub can't reach the listener of any desktop app up to 0.2.77, running or not, so in the
                desktop window it is no sign the app is down. A browser can say where to update instead.
                It says so when the listener answers too: a browser's update leaves the app out unless
                only the app can update this Hub (#2316). */}
            {!desktopWindow && (hostListenerReachable === false || (hostListenerReachable === true && !browserUpdateUsesDesktopApp)) ? (
              <p className="text-sm text-muted-foreground mb-4" data-testid="host-listener-unavailable">
                <Trans
                  i18nKey="SETTINGS_ACTIONS_HOST_LISTENER_UNAVAILABLE"
                  components={{ code: <code className="rounded bg-muted px-1 font-mono text-xs" /> }}
                />
              </p>
            ) : null}
            {hostListenerReachable === true && (desktopWindow || browserUpdateUsesDesktopApp) ? (
              <p className="text-sm text-muted-foreground mb-4" data-testid="host-listener-ready">
                {t('SETTINGS_ACTIONS_HOST_LISTENER_READY')}
              </p>
            ) : null}
            {shellRestart?.restartRequired ? (
              <div data-testid="desktop-restart-required">
                <p className="text-sm mb-2">
                  {shellRestart.installedVersion
                    ? t('SETTINGS_ACTIONS_SHELL_RESTART_REQUIRED', { installed: shellRestart.installedVersion, running: shellRestart.runningVersion })
                    : t('SETTINGS_ACTIONS_SHELL_RESTART_REQUIRED_UNKNOWN_VERSION', { running: shellRestart.runningVersion })}
                </p>
                <p className="text-sm text-muted-foreground mb-3">{t('SETTINGS_ACTIONS_SHELL_RESTART_HUB_NOTE')}</p>
                <Button onClick={handleShellRestart} disabled={restartingShell} data-testid="desktop-restart-btn">
                  {restartingShell ? (
                    <>
                      <Loader2 className="h-4 w-4 animate-spin mr-2" />
                      {t('SETTINGS_ACTIONS_SHELL_RESTARTING')}
                    </>
                  ) : (
                    t('SETTINGS_ACTIONS_SHELL_RESTART_BUTTON')
                  )}
                </Button>
              </div>
            ) : shellUpdate?.downloadUrl && desktopWindow && shellUpdate.updateAvailable ? (
              renderShellInstall(shellUpdate)
            ) : shellUpdate?.downloadUrl ? (
              <>
                {shellVersion && !shellUpdate.updateAvailable ? (
                  <p className="text-sm text-muted-foreground mb-3">{t('SETTINGS_ACTIONS_SHELL_UP_TO_DATE')}</p>
                ) : null}
                {desktop ? null : <p className="text-sm text-muted-foreground mb-3">{t('SETTINGS_ACTIONS_SHELL_BROWSER_VERSION_UNKNOWN')}</p>}
                <Button onClick={handleShellUpdate} disabled={updatingShell} data-testid="hub-shell-update-btn">
                  {updatingShell ? (
                    <>
                      <Loader2 className="h-4 w-4 animate-spin mr-2" />
                      {t('SETTINGS_ACTIONS_CHECKING')}
                    </>
                  ) : shellVersion && !shellUpdate.updateAvailable ? (
                    // A version number here would read as an update to the version already installed.
                    t('SETTINGS_ACTIONS_DOWNLOAD_INSTALLER_AGAIN')
                  ) : (
                    t('SETTINGS_ACTIONS_DOWNLOAD_INSTALLER_VERSION', { version: shellUpdate.latestVersion })
                  )}
                </Button>
                {shellMessage ? <p className="mt-3 text-sm text-muted-foreground">{shellMessage}</p> : null}
                {renderManualUpdateInstructions()}
              </>
            ) : desktopWindow && shellUpdate?.updateAvailable ? (
              // A newer version with no installer in the format this computer installs, as on a distro
              // the desktop app can't place. Another format would install a second copy or not at all,
              // so the card sends people to the download page instead.
              <div data-testid="desktop-update-no-installer">
                <p className="text-sm mb-3">{t('SETTINGS_ACTIONS_SHELL_UPDATE_NO_INSTALLER', { version: shellUpdate.latestVersion })}</p>
                <Button
                  variant="outline"
                  onClick={() => void openDesktopDownloadPage(shellUpdate.latestVersion)}
                  data-testid="desktop-download-page-btn"
                >
                  {t('SETTINGS_ACTIONS_SHELL_OPEN_DOWNLOAD_PAGE')}
                </Button>
              </div>
            ) : (
              // No installer to offer here, so the up-to-date line can't say there is one to download. Only
              // a check that answered can call the app up to date: none has while it runs or after it failed.
              <p className="text-sm text-muted-foreground">
                {shellVersion && shellUpdate && !shellUpdate.updateAvailable
                  ? t('SETTINGS_ACTIONS_SHELL_UP_TO_DATE_NO_DOWNLOAD')
                  : t('SETTINGS_ACTIONS_UPDATE_NO_DOWNLOAD_URL')}
              </p>
            )}
          </CardContent>
        </Card>
      ) : null}

      {manageHub && (
        <>
          <Card>
            <CardHeader>
              <CardTitle className="text-xl">{t('SETTINGS_ACTIONS_UPDATE_REPO_TITLE')}</CardTitle>
              <CardDescription>{t('SETTINGS_ACTIONS_UPDATE_REPO_SUBTITLE')}</CardDescription>
            </CardHeader>
            <CardContent>
              <UpdateRepoModal />
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <div className="flex items-center gap-2">
                <Wand2 className="h-5 w-5 shrink-0 text-muted-foreground" />
                <CardTitle className="text-xl">{t('SETTINGS_WIZARD_TITLE')}</CardTitle>
              </div>
              <CardDescription>{t('SETTINGS_WIZARD_SUBTITLE')}</CardDescription>
            </CardHeader>
            <CardContent>
              <Button variant="outline" onClick={handleRestartWizard} disabled={demoMode || restartingWizard} data-testid="restart-wizard-btn">
                {restartingWizard ? (
                  <>
                    <Loader2 className="h-4 w-4 animate-spin mr-2" />
                    {t('SETTINGS_WIZARD_RESTARTING')}
                  </>
                ) : (
                  t('SETTINGS_WIZARD_RESTART_BUTTON')
                )}
              </Button>
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <div className="flex items-center gap-2">
                <TriangleAlert className="h-5 w-5 shrink-0 text-destructive" />
                <CardTitle className="text-xl">{t('SETTINGS_FACTORY_RESET_TITLE')}</CardTitle>
              </div>
              <CardDescription>{t('SETTINGS_FACTORY_RESET_SUBTITLE')}</CardDescription>
            </CardHeader>
            <CardContent>
              <p className="text-sm text-muted-foreground mb-4">{t('SETTINGS_FACTORY_RESET_DESCRIPTION')}</p>
              <Button
                intent="danger"
                variant="outline"
                // Stays true after a reset that worked. Opened then, the dialog would sit on its spinner.
                disabled={demoMode || factoryResetting}
                onClick={() => setFactoryResetDialogOpen(true)}
                data-testid="factory-reset-btn"
              >
                {t('SETTINGS_FACTORY_RESET_BUTTON')}
              </Button>
            </CardContent>
          </Card>

          <Dialog open={factoryResetOpen} onOpenChange={setFactoryResetDialogOpen}>
            <DialogContent type="danger" size="sm">
              <DialogHeader>
                <DialogTitle>{t('SETTINGS_FACTORY_RESET_DIALOG_TITLE')}</DialogTitle>
              </DialogHeader>
              {factoryResetPortalAppsNotice ? (
                <>
                  <DialogDescription className="py-2">
                    <span role="alert" data-testid="factory-reset-portal-apps-left">
                      {t(factoryResetPortalAppsNotice)}
                    </span>
                  </DialogDescription>
                  <DialogFooter>
                    <Button onClick={() => setFactoryResetDialogOpen(false)} data-testid="factory-reset-continue-btn">
                      {t('SETTINGS_FACTORY_RESET_CONTINUE')}
                    </Button>
                  </DialogFooter>
                </>
              ) : (
                <>
                  <DialogDescription className="space-y-4 py-2">
                    <p>{t('SETTINGS_FACTORY_RESET_DIALOG_BODY')}</p>
                    {deviceName && !factoryResetRemovePortalApps ? (
                      <p data-testid="factory-reset-portal-apps-kept">{t('SETTINGS_FACTORY_RESET_PORTAL_APPS_KEPT')}</p>
                    ) : null}
                    <div className="space-y-3 text-left">
                      {deviceName ? (
                        <>
                          <label htmlFor="factory-reset-confirmation" className="block text-sm font-medium">
                            {t('SETTINGS_FACTORY_RESET_CONFIRMATION_LABEL', { phrase: deviceName })}
                          </label>
                          <Input
                            id="factory-reset-confirmation"
                            value={factoryResetPhrase}
                            onChange={(event) => setFactoryResetPhrase(event.target.value)}
                            autoComplete="off"
                            data-testid="factory-reset-confirmation-input"
                          />
                          <div className="space-y-1">
                            <Checkbox
                              name="factory-reset-remove-portal-apps"
                              checked={factoryResetRemovePortalApps}
                              onCheckedChange={(checked) => setFactoryResetRemovePortalApps(checked === true)}
                              label={t('SETTINGS_FACTORY_RESET_REMOVE_PORTAL_APPS')}
                            />
                            <p className="pl-6 text-xs text-muted-foreground">{t('SETTINGS_FACTORY_RESET_REMOVE_PORTAL_APPS_HINT')}</p>
                          </div>
                        </>
                      ) : (
                        <p data-testid="factory-reset-no-device-name">{t('SETTINGS_FACTORY_RESET_NO_DEVICE_NAME')}</p>
                      )}
                    </div>
                  </DialogDescription>
                  <DialogFooter>
                    <Button variant="ghost" onClick={() => setFactoryResetDialogOpen(false)} disabled={factoryResetting}>
                      {t('COMMON_CANCEL')}
                    </Button>
                    <Button
                      intent="danger"
                      loading={factoryResetting}
                      disabled={!deviceName || factoryResetPhrase.trim() !== deviceName}
                      onClick={handleFactoryReset}
                      data-testid="factory-reset-confirm-btn"
                    >
                      {t('SETTINGS_FACTORY_RESET_BUTTON')}
                    </Button>
                  </DialogFooter>
                </>
              )}
            </DialogContent>
          </Dialog>
        </>
      )}

      {usesCloudConnect() && (
        <Card>
          <CardHeader>
            <div className="flex items-center gap-2">
              <Smartphone className="h-5 w-5 shrink-0 text-muted-foreground" />
              <CardTitle className="text-xl">{t('MOBILE_CONNECT_CONNECTED_HUB')}</CardTitle>
            </div>
            <CardDescription className="break-all">{getHubBaseUrlSync() ?? t('MOBILE_CONNECT_NO_HUB_SELECTED')}</CardDescription>
          </CardHeader>
          <CardContent>
            <Button variant="outline" data-testid="switch-hub-btn" onClick={() => setSwitchHubOpen(true)}>
              {t('MOBILE_CONNECT_SWITCH_HUB')}
            </Button>
          </CardContent>
        </Card>
      )}

      <Dialog open={switchHubOpen} onOpenChange={setSwitchHubOpen}>
        <DialogContent size="sm">
          <DialogHeader>
            <DialogTitle>{t('MOBILE_CONNECT_SWITCH_HUB_CONFIRM_TITLE')}</DialogTitle>
          </DialogHeader>
          <DialogDescription className="py-2">{t('MOBILE_CONNECT_SWITCH_HUB_CONFIRM_DESC')}</DialogDescription>
          <DialogFooter>
            <Button variant="ghost" onClick={() => setSwitchHubOpen(false)}>
              {t('COMMON_CANCEL')}
            </Button>
            <Button
              data-testid="switch-hub-confirm-btn"
              onClick={async () => {
                await clearHubConnection();
                window.location.href = '/connect';
              }}
            >
              {t('MOBILE_CONNECT_SWITCH_HUB')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
};
