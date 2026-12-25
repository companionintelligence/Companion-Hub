import { act, render, screen, userEvent, waitFor, within } from '@/tests/test-utils';
import { useAppContext } from '@/context/app-context';
import { useLayoutEffect } from 'react';
import {
  checkForUpdates,
  type DesktopUpdateCallbacks,
  type DesktopUpdateOutcome,
  fetchHostListenerStatus,
  getDesktopRestartState,
  getInstalledDesktopVersion,
  installDesktopUpdate,
  isTauri,
  openDesktopDownloadPage,
  performStackUpdate,
  performUpdate,
  restartDesktopApp,
  type UpdateInfo,
} from '@/lib/update-service';
import { factoryReset } from '@/api-client/sdk.gen';
import { handleSessionExpired, holdPageOnSessionExpiry } from '@/lib/session-expired';
import {
  awaitStackUpdate,
  isStackUpdatePending,
  keepStackUpdateOutcome,
  markStackUpdatePending,
  readKeptStackUpdateOutcome,
  resolveStackUpdate,
} from '@/lib/desktop-stack-session';
import { TranslatableError } from '@/types/error.types';
import { sdkFail, sdkOk } from '@/tests/sdk-mock-helpers';
import { toast } from 'sonner';
import { afterEach, describe, expect, it, beforeEach, vi } from 'vitest';
import { GeneralActionsContainer } from './general-actions';

const { getAutoUpdates, setAutoUpdates, checkHubForUpdatesApi, getUpdateBlocks, getDesktopRelease, mockInvoke } = vi.hoisted(() => ({
  getAutoUpdates: vi.fn(),
  setAutoUpdates: vi.fn(),
  checkHubForUpdatesApi: vi.fn(),
  getUpdateBlocks: vi.fn(),
  getDesktopRelease: vi.fn(),
  mockInvoke: vi.fn(),
}));

vi.mock('@tauri-apps/api/core', () => ({
  invoke: (...args: unknown[]) => mockInvoke(...args),
}));

vi.mock('@tauri-apps/plugin-os', () => ({
  arch: () => 'x86_64',
  platform: () => 'linux',
}));

vi.mock('@/context/app-context', () => ({
  useAppContext: vi.fn(),
}));

vi.mock('@/api-client/sdk.gen', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/api-client/sdk.gen')>();
  return {
    ...actual,
    getAutoUpdates,
    setAutoUpdates,
    restartOnboarding: vi.fn(),
    factoryReset: vi.fn(),
    checkForUpdates: checkHubForUpdatesApi,
    getUpdateBlocks,
    getDesktopRelease,
  };
});

vi.mock('@/lib/hooks/use-demo-mode', () => ({
  useDemoMode: () => false,
}));

vi.mock('@/lib/update-service', async () => {
  const actual = await vi.importActual<typeof import('@/lib/update-service')>('@/lib/update-service');
  return {
    ...actual,
    checkForUpdates: vi.fn(),
    fetchHostListenerStatus: vi.fn(),
    getDesktopRestartState: vi.fn(),
    getInstalledDesktopVersion: vi.fn(),
    isTauri: vi.fn(),
    performStackUpdate: vi.fn(),
    performUpdate: vi.fn(),
    restartDesktopApp: vi.fn(),
    installDesktopUpdate: vi.fn(),
    openDesktopDownloadPage: vi.fn(),
  };
});

vi.mock('sonner', () => ({
  toast: {
    success: vi.fn(),
    error: vi.fn(),
    warning: vi.fn(),
  },
}));

// The real holds, watched so a test can let go of one the panel keeps after it is gone.
vi.mock('@/lib/session-expired', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/session-expired')>();
  return { ...actual, holdPageOnSessionExpiry: vi.fn(actual.holdPageOnSessionExpiry) };
});

vi.mock('../components/update-repo-modal/update-repo-modal', () => ({
  UpdateRepoModal: () => <div>Update repo</div>,
}));

vi.mock('@/components/markdown/markdown', () => ({
  Markdown: ({ content }: { content: string }) => <div>{content}</div>,
}));

const mockUseAppContext = vi.mocked(useAppContext);
const mockCheckForUpdates = vi.mocked(checkForUpdates);
const mockCheckHubForUpdatesApi = vi.mocked(checkHubForUpdatesApi);
const mockGetInstalledDesktopVersion = vi.mocked(getInstalledDesktopVersion);
const mockIsTauri = vi.mocked(isTauri);
const mockPerformUpdate = vi.mocked(performUpdate);
const mockFetchHostListenerStatus = vi.mocked(fetchHostListenerStatus);
const mockGetDesktopRestartState = vi.mocked(getDesktopRestartState);
const mockRestartDesktopApp = vi.mocked(restartDesktopApp);
const mockToastError = vi.mocked(toast.error);
const mockInstallDesktopUpdate = vi.mocked(installDesktopUpdate);
const mockOpenDesktopDownloadPage = vi.mocked(openDesktopDownloadPage);
const mockToastSuccess = vi.mocked(toast.success);
const mockToastWarning = vi.mocked(toast.warning);
const mockFactoryReset = vi.mocked(factoryReset);
const jsdomUserAgent = navigator.userAgent;

/** The terminal commands a set of install steps shows, in order. */
function commandsIn(instructions: HTMLElement): (string | null)[] {
  return Array.from(instructions.querySelectorAll('code'), (code) => code.textContent);
}

/** A layout effect runs after the commit and before the panel's passive effects subscribe. */
const HelloBeforeSubscribe = () => {
  useLayoutEffect(() => resolveStackUpdate({ state: 'completed', version: '4.7.0' }), []);
  return null;
};

describe('GeneralActionsContainer', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    Object.defineProperty(window.navigator, 'userAgent', { value: jsdomUserAgent, configurable: true });
    delete (window as Window & { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__;
  });

  beforeEach(() => {
    vi.clearAllMocks();
    sessionStorage.clear();

    mockUseAppContext.mockReturnValue({
      version: {
        current: '4.7.0',
        latest: '4.7.0',
        body: '',
        releases: [],
      },
      refreshAppContext: vi.fn(),
    } as unknown as ReturnType<typeof useAppContext>);

    getAutoUpdates.mockResolvedValue(sdkOk({ enabled: true }));
    mockCheckHubForUpdatesApi.mockResolvedValue(sdkOk({ updateAvailable: false, latest: '4.7.0' }));
    getUpdateBlocks.mockResolvedValue(sdkOk({ updateBlockedReason: null, autoUpdateBlockedReason: null, desktopAppUpdatesHub: false }));
    mockIsTauri.mockReturnValue(false);
    mockGetInstalledDesktopVersion.mockResolvedValue(null);
    mockCheckForUpdates.mockResolvedValue(null);
    mockFetchHostListenerStatus.mockResolvedValue({ reachable: false, desktopApp: true });
    mockGetDesktopRestartState.mockResolvedValue(null);
  });

  describe('after an update installed another desktop app version while this one was open', () => {
    beforeEach(() => {
      mockIsTauri.mockReturnValue(true);
      mockGetInstalledDesktopVersion.mockResolvedValue('0.2.77');
      mockCheckForUpdates.mockResolvedValue({
        currentVersion: '0.2.77',
        latestVersion: '0.2.78',
        downloadUrl: 'https://dl.ci.computer/v0.2.78/linux/deb/x64/Companion%20Hub_0.2.78_amd64.deb',
        updateAvailable: true,
        platform: 'linux',
        manualDownload: true,
      });
      mockGetDesktopRestartState.mockResolvedValue({ runningVersion: '0.2.77', installedVersion: '0.2.78', restartRequired: true });
    });

    it('asks for a restart instead of offering the download again', async () => {
      render(<GeneralActionsContainer />);

      const notice = await screen.findByTestId('desktop-restart-required');
      expect(notice).toHaveTextContent(
        'Companion Hub 0.2.78 is installed, but this window is still running 0.2.77. Restart the app to start using it.',
      );
      expect(screen.getByText(/This computer has Companion Hub 0.2.78 installed/)).toBeInTheDocument();
      expect(screen.queryByTestId('hub-shell-update-btn')).not.toBeInTheDocument();
      expect(screen.queryByTestId('manual-update-instructions')).not.toBeInTheDocument();

      await userEvent.click(screen.getByTestId('desktop-restart-btn'));
      expect(mockRestartDesktopApp).toHaveBeenCalledTimes(1);
    });

    it('still asks when the new program did not say its version', async () => {
      mockGetDesktopRestartState.mockResolvedValue({ runningVersion: '0.2.77', installedVersion: null, restartRequired: true });
      render(<GeneralActionsContainer />);

      expect(await screen.findByTestId('desktop-restart-required')).toHaveTextContent(
        'A new version of Companion Hub is installed, but this window is still running 0.2.77.',
      );
      expect(screen.getByText(/This computer has Companion Hub 0.2.77 installed/)).toBeInTheDocument();
    });

    it('says how to restart by hand when the app refuses', async () => {
      mockRestartDesktopApp.mockResolvedValue(false);
      render(<GeneralActionsContainer />);

      await userEvent.click(await screen.findByTestId('desktop-restart-btn'));

      await waitFor(() =>
        expect(mockToastError).toHaveBeenCalledWith("Companion Hub couldn't restart itself. Quit it from the tray icon, then open it again."),
      );
      expect(screen.getByTestId('desktop-restart-btn')).toBeEnabled();
    });
  });

  it('shows the stack version in the primary card and shell update in the shell card on desktop', async () => {
    mockIsTauri.mockReturnValue(true);
    mockGetInstalledDesktopVersion.mockResolvedValue('0.2.23');
    mockCheckForUpdates.mockResolvedValue({
      currentVersion: '0.2.23',
      latestVersion: '0.2.24',
      downloadUrl: 'https://dl.ci.computer/v0.2.24/linux/deb/x64/Companion%20Hub_0.2.24_amd64.deb',
      updateAvailable: true,
      platform: 'linux',
      manualDownload: true,
    });

    render(<GeneralActionsContainer />);

    expect(await screen.findByText('Current version: 4.7.0')).toBeInTheDocument();
    expect(await screen.findByTestId('hub-shell-install-btn')).toHaveTextContent('Update to 0.2.24');
    expect(screen.queryByTestId('hub-shell-update-btn')).not.toBeInTheDocument();
    expect(screen.queryByTestId('hub-update-btn')).not.toBeInTheDocument();
  });

  it('shows manual update instructions matching the installer format on linux', async () => {
    mockCheckForUpdates.mockResolvedValue({
      currentVersion: '0.2.23',
      latestVersion: '0.2.24',
      downloadUrl: 'https://dl.ci.computer/v0.2.24/linux/deb/x64/Companion%20Hub_0.2.24_amd64.deb',
      updateAvailable: true,
      platform: 'linux',
      manualDownload: true,
    });

    render(<GeneralActionsContainer />);

    const instructions = await screen.findByTestId('manual-update-instructions');
    expect(instructions).toHaveTextContent('Then install the app');
    expect(commandsIn(instructions)).toEqual(['sudo apt install "./Companion Hub_0.2.24_amd64.deb"']);
    expect(instructions).not.toHaveTextContent('rpm');
  });

  describe('Linux install steps', () => {
    // In a browser tab, where the steps always sit under the download button. The desktop window
    // shows the same steps, and may install the update itself instead (#1759).
    function offerInstaller(downloadUrl: string) {
      mockCheckForUpdates.mockResolvedValue({
        currentVersion: '0.2.77',
        latestVersion: '0.2.78',
        downloadUrl,
        updateAvailable: true,
        platform: 'linux',
        manualDownload: true,
      });
    }

    // Removing the package takes the Hub and its apps down, and an older release's cleanup deletes their data.
    const REMOVAL = /purge|apt remove|apt-get remove|dpkg -r|rpm -e|Remove the current app/i;

    it.each([
      [
        '.deb',
        'https://dl.ci.computer/v0.2.78/linux/deb/x64/Companion%20Hub_0.2.78_amd64.deb',
        'sudo apt install "./Companion Hub_0.2.78_amd64.deb"',
      ],
      [
        '.rpm',
        'https://dl.ci.computer/v0.2.78/linux/rpm/x64/Companion%20Hub-0.2.78-1.x86_64.rpm',
        'sudo rpm -U "./Companion Hub-0.2.78-1.x86_64.rpm"',
      ],
    ])('installs the %s over the current app, named as the browser saved it', async (_kind, downloadUrl, command) => {
      offerInstaller(downloadUrl);

      render(<GeneralActionsContainer />);

      const instructions = await screen.findByTestId('manual-update-instructions');
      expect(commandsIn(instructions)).toEqual([command]);
      expect(instructions).toHaveTextContent('without removing it first. This keeps your Hub, its apps, and their data.');
      expect(instructions).not.toHaveTextContent(REMOVAL);
    });

    it('makes the AppImage executable, named as the browser saved it', async () => {
      offerInstaller('https://dl.ci.computer/v0.2.78/linux/appimage/x64/Companion%20Hub_0.2.78_amd64.AppImage');

      render(<GeneralActionsContainer />);

      const instructions = await screen.findByTestId('manual-update-instructions');
      expect(commandsIn(instructions)).toEqual(['chmod +x "./Companion Hub_0.2.78_amd64.AppImage"']);
      expect(instructions).toHaveTextContent('make the downloaded AppImage executable, then use it in place of your existing one');
    });

    // Each would break out of the double quotes, reach another folder, or isn't a name at all.
    it.each([
      ['a $', 'Companion%20Hub%24(id)_0.2.78_amd64.deb'],
      ['a backtick', 'Companion%20Hub%60id%60_0.2.78_amd64.deb'],
      ['a double quote', 'Companion%20Hub%22_0.2.78_amd64.deb'],
      ['a slash', '..%2F..%2FCompanion%20Hub_0.2.78_amd64.deb'],
      ['a broken escape', 'Companion%20Hub%E0%A4%A_0.2.78_amd64.deb'],
    ])('gives the install step without a command when the file name has %s', async (_case, fileName) => {
      offerInstaller(`https://dl.ci.computer/v0.2.78/linux/deb/x64/${fileName}`);

      render(<GeneralActionsContainer />);

      const instructions = await screen.findByTestId('manual-update-instructions');
      expect(commandsIn(instructions)).toEqual([]);
      expect(instructions).toHaveTextContent(
        'Open the downloaded package to install the new version over the current one, without removing it first. This keeps your Hub, its apps, and their data.',
      );
      expect(instructions).not.toHaveTextContent(REMOVAL);
    });

    it('gives the AppImage step without a command when the file name is not safe to quote', async () => {
      offerInstaller('https://dl.ci.computer/v0.2.78/linux/appimage/x64/Companion%20Hub%24(id)_0.2.78_amd64.AppImage');

      render(<GeneralActionsContainer />);

      const instructions = await screen.findByTestId('manual-update-instructions');
      expect(commandsIn(instructions)).toEqual([]);
      expect(instructions).toHaveTextContent(
        'Close Companion Hub, make the downloaded AppImage executable, then use it in place of your existing one.',
      );
    });
  });

  it('keeps manual update instructions visible after opening the installer download', async () => {
    mockCheckForUpdates.mockResolvedValue({
      currentVersion: '0.2.23',
      latestVersion: '0.2.24',
      downloadUrl: 'https://dl.ci.computer/v0.2.24/linux/deb/x64/Companion%20Hub_0.2.24_amd64.deb',
      updateAvailable: true,
      platform: 'linux',
      manualDownload: true,
    });
    mockPerformUpdate.mockResolvedValue({
      ok: true,
      messageKey: 'SETTINGS_ACTIONS_DOWNLOAD_INSTALLER_OPENED',
      defaultMessage: 'Installer download opened in your browser.',
    });

    render(<GeneralActionsContainer />);

    await userEvent.click(await screen.findByTestId('hub-shell-update-btn'));

    expect(await screen.findByText('Installer download opened in your browser.')).toBeInTheDocument();
    expect(commandsIn(screen.getByTestId('manual-update-instructions'))).toEqual(['sudo apt install "./Companion Hub_0.2.24_amd64.deb"']);
  });

  it('surfaces the manual download message after opening the linux installer', async () => {
    mockCheckForUpdates.mockResolvedValue({
      currentVersion: '0.2.23',
      latestVersion: '0.2.24',
      downloadUrl: 'https://dl.ci.computer/v0.2.24/linux/deb/x64/Companion%20Hub_0.2.24_amd64.deb',
      updateAvailable: true,
      platform: 'linux',
      manualDownload: true,
    });
    mockPerformUpdate.mockResolvedValue({
      ok: true,
      messageKey: 'SETTINGS_ACTIONS_DOWNLOAD_INSTALLER_OPENED',
      defaultMessage: 'Installer download opened in your browser.',
    });

    render(<GeneralActionsContainer />);

    await userEvent.click(await screen.findByTestId('hub-shell-update-btn'));

    await waitFor(() => {
      expect(mockPerformUpdate).toHaveBeenCalled();
      expect(mockToastSuccess).toHaveBeenCalledWith('Installer download opened in your browser.');
    });
    expect(screen.getByText('Installer download opened in your browser.')).toBeInTheDocument();
  });

  it('checks stack updates from the API even when shell version detection fails', async () => {
    mockIsTauri.mockReturnValue(true);
    mockGetInstalledDesktopVersion.mockResolvedValue(null);

    render(<GeneralActionsContainer />);

    await userEvent.click(await screen.findByTestId('hub-check-updates-btn'));

    await waitFor(() => {
      expect(mockCheckHubForUpdatesApi).toHaveBeenCalled();
      expect(mockToastSuccess).toHaveBeenCalledWith('You are on the latest version.');
    });
    expect(screen.getByText('Current version: 4.7.0')).toBeInTheDocument();
    expect(screen.getByTestId('desktop-shell-update-card')).toBeInTheDocument();
    // The Hub can't reach the listener of a desktop app up to 0.2.77 even while the app runs.
    expect(mockFetchHostListenerStatus).toHaveBeenCalled();
    expect(screen.queryByTestId('host-listener-unavailable')).not.toBeInTheDocument();
    expect(screen.getByTestId('desktop-shell-update-card')).not.toHaveTextContent(/not running/i);
  });

  // A Hub whose release feed was slow said "You are on the latest version." while a newer release was out (#2622).
  it('says it could not check, not that this is the latest version, when the Hub could not look up the newest release', async () => {
    mockCheckHubForUpdatesApi.mockResolvedValue(
      sdkOk({
        updateAvailable: false,
        latest: 'unknown',
        latestLookupError: 'Could not read the Hub release feed: timeout of 10000ms exceeded (ECONNABORTED)',
      }),
    );

    render(<GeneralActionsContainer />);
    await userEvent.click(await screen.findByTestId('hub-check-updates-btn'));

    await waitFor(() => expect(mockToastError).toHaveBeenCalledWith('Could not check for updates.'));
    expect(mockToastSuccess).not.toHaveBeenCalledWith('You are on the latest version.');
    expect(screen.getByTestId('hub-check-updates-btn')).toBeEnabled();
  });

  it('says it could not check when the Hub could not read its own release', async () => {
    mockCheckHubForUpdatesApi.mockResolvedValue(sdkOk({ updateAvailable: false, latest: 'unknown', latestLookupError: null }));

    render(<GeneralActionsContainer />);
    await userEvent.click(await screen.findByTestId('hub-check-updates-btn'));

    await waitFor(() => expect(mockToastError).toHaveBeenCalledWith('Could not check for updates.'));
    expect(mockToastSuccess).not.toHaveBeenCalledWith('You are on the latest version.');
  });

  it('offers the desktop installer the Hub looked up when opened in a browser', async () => {
    const downloadUrl = 'https://dl.ci.computer/v0.2.77/linux/deb/x64/Companion%20Hub_0.2.77_amd64.deb';
    const actual = await vi.importActual<typeof import('@/lib/update-service')>('@/lib/update-service');
    mockCheckForUpdates.mockImplementation(actual.checkForUpdates);
    vi.stubEnv('CI_HUB_ENVIRONMENT', 'production');
    Object.defineProperty(window.navigator, 'userAgent', {
      value: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36',
      configurable: true,
    });
    // A page cannot read the download server itself: it sends no CORS headers.
    vi.stubGlobal(
      'fetch',
      vi.fn(() => Promise.reject(new TypeError('Failed to fetch'))),
    );
    getDesktopRelease.mockResolvedValue(sdkOk({ latestVersion: '0.2.77', downloadUrl }));
    mockPerformUpdate.mockResolvedValue({ ok: true, messageKey: 'SETTINGS_ACTIONS_DOWNLOAD_INSTALLER_OPENED' });

    render(<GeneralActionsContainer />);

    const download = await screen.findByTestId('hub-shell-update-btn');
    expect(download).toHaveTextContent('Download 0.2.77');
    expect(
      screen.getByText("A browser can't see which version of the desktop app is installed, so you may already have this one."),
    ).toBeInTheDocument();
    expect(screen.queryByText('No download URL available for this platform.')).not.toBeInTheDocument();

    await userEvent.click(download);
    await waitFor(() => expect(mockPerformUpdate).toHaveBeenCalledWith(expect.objectContaining({ latestVersion: '0.2.77', downloadUrl })));
    expect(getDesktopRelease).toHaveBeenCalledWith({ query: { environment: 'production', platform: 'linux', arch: 'x86_64' } });
  });

  it('offers no desktop download on a phone', async () => {
    const actual = await vi.importActual<typeof import('@/lib/update-service')>('@/lib/update-service');
    mockCheckForUpdates.mockImplementation(actual.checkForUpdates);
    vi.stubEnv('CI_HUB_ENVIRONMENT', 'production');
    Object.defineProperty(window.navigator, 'userAgent', {
      value:
        'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1',
      configurable: true,
    });
    getDesktopRelease.mockResolvedValue(
      sdkOk({ latestVersion: '0.2.77', downloadUrl: 'https://dl.ci.computer/v0.2.77/macos/arm/Companion%20Hub_0.2.77_aarch64.dmg' }),
    );

    render(<GeneralActionsContainer />);

    // The card reads the same before the check ends, so wait for the check before looking at it.
    await waitFor(() => expect(mockCheckForUpdates.mock.settledResults).toHaveLength(1));
    await waitFor(() => expect(screen.getByTestId('desktop-shell-update-card')).toHaveTextContent('No download URL available for this platform.'));
    expect(screen.queryByTestId('hub-shell-update-btn')).not.toBeInTheDocument();
    expect(getDesktopRelease).not.toHaveBeenCalled();
  });

  it('names the Auto-update stack switch after its title and keeps it from shrinking', async () => {
    render(<GeneralActionsContainer />);

    const toggle = await screen.findByRole('switch', { name: 'Auto-update stack' });
    expect(toggle).toHaveAccessibleDescription('Automatically pull and restart Docker stack images when updates are available');
    // jsdom does no layout. Without shrink-0, the description beside it squeezes the switch to a dot on a phone.
    expect(toggle).toHaveClass('shrink-0');
  });

  it('keeps keyboard focus while Auto-update stack saves, and paints the off track darker than the card', async () => {
    getAutoUpdates.mockResolvedValue(sdkOk({ enabled: false }));
    let finishSave: (value: ReturnType<typeof sdkOk>) => void = () => {};
    setAutoUpdates.mockReturnValue(
      new Promise((resolve) => {
        finishSave = resolve;
      }),
    );

    render(<GeneralActionsContainer />);

    const toggle = await screen.findByRole('switch', { name: 'Auto-update stack' });
    await waitFor(() => expect(toggle).toHaveAttribute('aria-checked', 'false'));
    // Off track is foreground at 50%, which is 3:1 against the card. bg-input is about 1.1:1.
    expect(toggle).toHaveClass('bg-foreground/50');
    expect(toggle).not.toHaveClass('bg-input');

    toggle.focus();
    await userEvent.click(toggle);

    expect(toggle).toHaveAttribute('aria-disabled', 'true');
    expect(toggle).toHaveAttribute('aria-busy', 'true');
    expect(toggle).not.toBeDisabled();
    expect(toggle).toHaveFocus();
    expect(setAutoUpdates).toHaveBeenCalledTimes(1);

    await act(async () => {
      finishSave(sdkOk({ enabled: true }));
    });
    await waitFor(() => expect(toggle).toHaveAttribute('aria-checked', 'true'));
    expect(toggle).toHaveAttribute('aria-disabled', 'false');
    expect(toggle).toHaveFocus();
    expect(toggle).toHaveClass('bg-primary');
  });

  it('keeps the Auto-update stack switch where it was when the save fails', async () => {
    getAutoUpdates.mockResolvedValue(sdkOk({ enabled: true }));
    setAutoUpdates.mockResolvedValue(sdkFail(500));

    render(<GeneralActionsContainer />);

    const toggle = await screen.findByRole('switch', { name: 'Auto-update stack' });
    await waitFor(() => expect(toggle).toHaveAttribute('aria-checked', 'true'));

    await userEvent.click(toggle);

    await waitFor(() => {
      expect(mockToastError).toHaveBeenCalledWith('Could not save auto-update. The switch is unchanged.');
    });
    expect(toggle).toHaveAttribute('aria-checked', 'true');
    expect(setAutoUpdates).toHaveBeenCalledTimes(1);
  });

  it('tells a browser where to update the desktop app when the Hub cannot reach it', async () => {
    mockFetchHostListenerStatus.mockResolvedValue({ reachable: false, desktopApp: true });

    render(<GeneralActionsContainer />);

    const where = await screen.findByTestId('host-listener-unavailable');
    expect(where).toHaveTextContent(
      'Open Companion Hub on the computer that runs this Hub and update it there, or run companion-hub update in a terminal on that computer.',
    );
    expect(where.querySelector('code')).toHaveTextContent('companion-hub update');
    expect(where).not.toHaveTextContent(/not running/i);
    expect(screen.queryByTestId('host-listener-ready')).not.toBeInTheDocument();
  });

  describe('on a Hub with no desktop app', () => {
    beforeEach(() => {
      mockFetchHostListenerStatus.mockResolvedValue({ reachable: false, desktopApp: false });
    });

    // A started update leaves its pending marker behind, which would carry into the next test.
    afterEach(() => {
      sessionStorage.clear();
    });

    it('tells a browser the Hub came from cihub instead of offering the desktop app', async () => {
      render(<GeneralActionsContainer />);

      const note = await screen.findByTestId('desktop-app-cli-install-note');
      expect(note).toHaveTextContent('This Hub was installed with the cihub command line, so it has no desktop app to update.');
      expect(note).toHaveTextContent('use Hub stack above or run cihub pool update');
      expect(note).not.toHaveTextContent('companion-hub');
      expect(screen.queryByTestId('desktop-shell-update-card')).not.toBeInTheDocument();
      expect(screen.queryByTestId('host-listener-unavailable')).not.toBeInTheDocument();
      expect(screen.queryByTestId('hub-shell-update-btn')).not.toBeInTheDocument();
    });

    it('leaves out the update steps for a member, who has no Hub stack card', async () => {
      render(<GeneralActionsContainer manageHub={false} />);

      const note = await screen.findByTestId('desktop-app-cli-install-note');
      expect(note).toHaveTextContent('This Hub was installed with the cihub command line, so it has no desktop app to update.');
      expect(note).not.toHaveTextContent('Hub stack');
      expect(note).not.toHaveTextContent('cihub pool update');
    });

    it('says nothing about how the Hub was installed until the Hub answers', async () => {
      mockFetchHostListenerStatus.mockReturnValue(new Promise(() => undefined));

      render(<GeneralActionsContainer />);

      await screen.findByTestId('hub-check-updates-btn');
      expect(screen.queryByTestId('desktop-app-cli-install-note')).not.toBeInTheDocument();
      expect(screen.queryByTestId('desktop-shell-update-card')).not.toBeInTheDocument();
    });

    it('still shows the card in the desktop window, which is the desktop app', async () => {
      vi.mocked(isTauri).mockReturnValue(true);
      (window as Window & { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__ = {};

      render(<GeneralActionsContainer />);

      expect(await screen.findByTestId('desktop-shell-update-card')).toBeInTheDocument();
      expect(screen.queryByTestId('desktop-app-cli-install-note')).not.toBeInTheDocument();
    });

    it('asks for an update without the desktop app advice', async () => {
      mockUseAppContext.mockReturnValue({
        version: { current: '4.7.0', latest: '4.8.0', body: '', releases: [] },
        refreshAppContext: vi.fn(),
        userSettings: { ciHubDeviceSlug: 'core' },
      } as unknown as ReturnType<typeof useAppContext>);
      vi.mocked(performStackUpdate).mockResolvedValue({ ok: true, messageKey: 'SETTINGS_ACTIONS_UPDATE_RESTARTING' });

      render(<GeneralActionsContainer />);
      await waitFor(() => expect(mockFetchHostListenerStatus).toHaveBeenCalled());
      await waitFor(() => expect(screen.queryByTestId('desktop-shell-update-card')).not.toBeInTheDocument());
      await userEvent.click(await screen.findByTestId('hub-update-btn'));

      await waitFor(() => expect(performStackUpdate).toHaveBeenCalledWith('4.8.0', { noDesktopApp: true }));
    });

    // Desktop apps up to 0.2.77 keep their token where the Hub can't read it, so the window is one too.
    it('keeps the desktop app advice in the desktop window, whatever the Hub can see of the app', async () => {
      vi.mocked(isTauri).mockReturnValue(true);
      (window as Window & { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__ = {};
      mockUseAppContext.mockReturnValue({
        version: { current: '4.7.0', latest: '4.8.0', body: '', releases: [] },
        refreshAppContext: vi.fn(),
        userSettings: { ciHubDeviceSlug: 'core' },
      } as unknown as ReturnType<typeof useAppContext>);
      vi.mocked(performStackUpdate).mockResolvedValue({ ok: true, messageKey: 'SETTINGS_ACTIONS_UPDATE_RESTARTING' });

      render(<GeneralActionsContainer />);
      await waitFor(() => expect(mockFetchHostListenerStatus).toHaveBeenCalled());
      await screen.findByTestId('desktop-shell-update-card');
      // The status answer lands asynchronously; let it settle before clicking.
      await act(async () => {
        await Promise.resolve();
      });
      await userEvent.click(await screen.findByTestId('hub-update-btn'));

      await waitFor(() => expect(performStackUpdate).toHaveBeenCalledWith('4.8.0', { noDesktopApp: false }));
    });
  });

  describe('on a Hub that has said it has no desktop app, then goes quiet', () => {
    // A started update leaves its pending marker behind, which would carry into the next test.
    afterEach(() => {
      sessionStorage.clear();
    });

    it('leaves the card out when a later check gets no answer', async () => {
      mockFetchHostListenerStatus.mockResolvedValueOnce({ reachable: false, desktopApp: false }).mockResolvedValue(null);

      render(<GeneralActionsContainer />);
      await waitFor(() => expect(mockFetchHostListenerStatus).toHaveBeenCalledTimes(1));
      await userEvent.click(await screen.findByTestId('hub-check-updates-btn'));

      await waitFor(() => expect(mockToastSuccess).toHaveBeenCalled());
      expect(mockFetchHostListenerStatus).toHaveBeenCalledTimes(2);
      expect(screen.queryByTestId('desktop-shell-update-card')).not.toBeInTheDocument();
      expect(screen.getByTestId('desktop-app-cli-install-note')).toBeInTheDocument();
    });

    it('asks again once the Hub is back from an update', async () => {
      mockFetchHostListenerStatus.mockResolvedValueOnce(null).mockResolvedValue({ reachable: false, desktopApp: false });

      render(<GeneralActionsContainer />);
      expect(await screen.findByTestId('desktop-shell-update-card')).toBeInTheDocument();

      act(() => {
        resolveStackUpdate({ state: 'completed', version: '4.7.0' });
      });

      await waitFor(() => expect(screen.queryByTestId('desktop-shell-update-card')).not.toBeInTheDocument());
    });

    it('asks the Hub before updating when its first answer has not come', async () => {
      mockUseAppContext.mockReturnValue({
        version: { current: '4.7.0', latest: '4.8.0', body: '', releases: [] },
        refreshAppContext: vi.fn(),
        userSettings: { ciHubDeviceSlug: 'core' },
      } as unknown as ReturnType<typeof useAppContext>);
      vi.mocked(performStackUpdate).mockResolvedValue({ ok: true, messageKey: 'SETTINGS_ACTIONS_UPDATE_RESTARTING' });
      mockFetchHostListenerStatus.mockReturnValueOnce(new Promise(() => undefined)).mockResolvedValue({ reachable: false, desktopApp: false });

      render(<GeneralActionsContainer />);
      await userEvent.click(await screen.findByTestId('hub-update-btn'));

      await waitFor(() => expect(performStackUpdate).toHaveBeenCalledWith('4.8.0', { noDesktopApp: true }));
    });
  });

  // Desktop apps up to 0.2.77 keep their token where the Hub can't read it, Windows ones among them.
  it('keeps the Desktop app card on a Hub that says its desktop app updates it', async () => {
    mockFetchHostListenerStatus.mockResolvedValue({ reachable: false, desktopApp: false });
    getUpdateBlocks.mockResolvedValue(
      sdkOk({ updateBlockedReason: 'started on Windows', autoUpdateBlockedReason: 'started on Windows', desktopAppUpdatesHub: true }),
    );

    render(<GeneralActionsContainer />);

    expect(await screen.findByTestId('desktop-shell-update-card')).toBeInTheDocument();
  });

  it('keeps the Desktop app card when the Hub could not say whether it has one', async () => {
    mockFetchHostListenerStatus.mockResolvedValue(null);

    render(<GeneralActionsContainer />);

    expect(await screen.findByTestId('desktop-shell-update-card')).toBeInTheDocument();
  });

  // A browser's update leaves the desktop app out (#2316), so "Update will refresh the app" was untrue.
  it('tells a browser where to update the desktop app when the Hub can reach it too', async () => {
    mockFetchHostListenerStatus.mockResolvedValue({ reachable: true, desktopApp: true });

    render(<GeneralActionsContainer />);

    expect(await screen.findByTestId('host-listener-unavailable')).toHaveTextContent('Open Companion Hub on the computer that runs this Hub');
    expect(screen.queryByTestId('host-listener-ready')).not.toBeInTheDocument();
  });

  it('says a browser update refreshes the desktop app on a Windows install, which the app updates', async () => {
    mockFetchHostListenerStatus.mockResolvedValue({ reachable: true, desktopApp: true });
    getUpdateBlocks.mockResolvedValue(
      sdkOk({ updateBlockedReason: null, autoUpdateBlockedReason: 'started on Windows', desktopAppUpdatesHub: true }),
    );

    render(<GeneralActionsContainer />);

    expect(await screen.findByTestId('host-listener-ready')).toBeInTheDocument();
    expect(screen.queryByTestId('host-listener-unavailable')).not.toBeInTheDocument();
  });

  describe('in the desktop window', () => {
    function offerDesktopUpdate(downloadUrl = 'https://dl.ci.computer/v0.2.78/linux/deb/x64/Companion%20Hub_0.2.78_amd64.deb') {
      const update: UpdateInfo = {
        currentVersion: '0.2.77',
        latestVersion: '0.2.78',
        downloadUrl,
        updateAvailable: true,
        platform: 'linux',
        manualDownload: true,
      };
      mockIsTauri.mockReturnValue(true);
      mockGetInstalledDesktopVersion.mockResolvedValue('0.2.77');
      mockCheckForUpdates.mockResolvedValue(update);
      return update;
    }

    /** Lets a test drive the install: report steps, start the Hub again, then end it. */
    function controlInstall() {
      let callbacks: DesktopUpdateCallbacks = {};
      let finish: (outcome: DesktopUpdateOutcome) => void = () => {};
      mockInstallDesktopUpdate.mockImplementation((_info, given) => {
        callbacks = given ?? {};
        return new Promise((resolve) => {
          finish = resolve;
        });
      });
      return {
        progress: (phase: string) => act(() => callbacks.onProgress?.({ phase, message: '' })),
        restartingHub: (installed: boolean) => act(() => callbacks.onRestartingHub?.(installed)),
        finish: (outcome: DesktopUpdateOutcome) => act(() => finish(outcome)),
      };
    }

    it('installs the update in one click and shows its steps, with the password hint for a package', async () => {
      const update = offerDesktopUpdate();
      const install = controlInstall();

      render(<GeneralActionsContainer />);

      const button = await screen.findByTestId('hub-shell-install-btn');
      expect(button).toHaveTextContent('Update to 0.2.78');
      // Nothing to do by hand while the app can install the update itself.
      expect(screen.queryByTestId('manual-update-instructions')).not.toBeInTheDocument();
      expect(screen.queryByTestId('hub-shell-update-btn')).not.toBeInTheDocument();

      await userEvent.click(button);
      expect(mockInstallDesktopUpdate).toHaveBeenCalledWith(update, expect.any(Object));
      expect(mockPerformUpdate).not.toHaveBeenCalled();
      expect(screen.getByTestId('hub-shell-install-btn')).toBeDisabled();
      expect(screen.getByTestId('desktop-update-progress')).toHaveTextContent('Starting the update…');

      await install.progress('download');
      expect(screen.getByTestId('desktop-update-progress')).toHaveTextContent('Downloading Companion Hub 0.2.78…');
      await install.progress('install');
      expect(screen.getByTestId('desktop-update-progress')).toHaveTextContent(
        "Installing Companion Hub 0.2.78…Your computer may ask for your password.Once it's installed, Companion Hub closes and opens the new version. If it doesn't open again, open it yourself.",
      );
      await install.progress('relaunch');
      expect(screen.getByTestId('desktop-update-progress')).toHaveTextContent(
        "Companion Hub 0.2.78 is installed. The app restarts now; if it doesn't come back, open Companion Hub again.",
      );
    });

    it('gives no password hint for an AppImage, which the app replaces itself', async () => {
      offerDesktopUpdate('https://dl.ci.computer/v0.2.78/linux/appimage/x64/Companion%20Hub_0.2.78_amd64.AppImage');
      const install = controlInstall();

      render(<GeneralActionsContainer />);
      await userEvent.click(await screen.findByTestId('hub-shell-install-btn'));
      await install.progress('install');

      expect(screen.getByTestId('desktop-update-progress')).toHaveTextContent('Installing Companion Hub 0.2.78…');
      expect(screen.getByTestId('desktop-update-progress')).not.toHaveTextContent('password');
    });

    it('starts the Hub again after a failed install, then offers the download and the steps', async () => {
      const update = offerDesktopUpdate();
      const install = controlInstall();
      mockPerformUpdate.mockResolvedValue({ ok: true, messageKey: 'SETTINGS_ACTIONS_DOWNLOAD_INSTALLER_OPENED' });

      render(<GeneralActionsContainer />);
      await userEvent.click(await screen.findByTestId('hub-shell-install-btn'));
      await install.progress('install');
      await install.restartingHub(false);
      expect(screen.getByTestId('desktop-update-progress')).toHaveTextContent("The update didn't install. Starting your Hub again…");

      await install.finish({ state: 'failed', reason: 'error', error: 'Package installation failed', hub: 'restarted' });

      const failed = screen.getByTestId('desktop-update-failed');
      expect(failed).toHaveTextContent("The update didn't install: Package installation failed");
      expect(failed).toHaveTextContent('The update had stopped your Hub, so it was started again.');
      expect(within(failed).getByTestId('manual-update-instructions')).toHaveTextContent('Then install the app');
      // Another try is one click away too.
      expect(screen.getByTestId('hub-shell-install-btn')).toBeEnabled();

      await userEvent.click(within(failed).getByTestId('hub-shell-update-btn'));
      await waitFor(() => expect(mockPerformUpdate).toHaveBeenCalledWith(update));
      expect(await within(failed).findByText('Installer download opened in your browser.')).toBeInTheDocument();
    });

    it('says when the Hub did not start again', async () => {
      offerDesktopUpdate();
      const install = controlInstall();

      render(<GeneralActionsContainer />);
      await userEvent.click(await screen.findByTestId('hub-shell-install-btn'));
      await install.finish({
        state: 'failed',
        reason: 'error',
        error: 'Package installation failed',
        hub: 'restart-failed',
        hubError: 'Docker is not running',
      });

      expect(screen.getByTestId('desktop-update-failed')).toHaveTextContent(
        "The update stopped your Hub, and it didn't start again: Docker is not running",
      );
    });

    it('offers the download when the desktop app is too old to install from here', async () => {
      offerDesktopUpdate();
      const install = controlInstall();

      render(<GeneralActionsContainer />);
      await userEvent.click(await screen.findByTestId('hub-shell-install-btn'));
      await install.finish({
        state: 'failed',
        reason: 'unsupported',
        error: 'Command perform_desktop_update_command not allowed by ACL',
        hub: 'running',
      });

      const failed = screen.getByTestId('desktop-update-failed');
      expect(failed).toHaveTextContent("This desktop app can't install updates from here. Download the installer instead.");
      expect(failed).not.toHaveTextContent('ACL');
      expect(within(failed).getByTestId('hub-shell-update-btn')).toHaveTextContent('Download 0.2.78');
      expect(within(failed).getByTestId('manual-update-instructions')).toBeInTheDocument();
    });

    it('says the update is installed when only the restart failed, with nothing to download', async () => {
      offerDesktopUpdate();
      const install = controlInstall();

      render(<GeneralActionsContainer />);
      await userEvent.click(await screen.findByTestId('hub-shell-install-btn'));
      await install.progress('relaunch');
      await install.restartingHub(true);
      expect(screen.getByTestId('desktop-update-progress')).toHaveTextContent(
        "Companion Hub 0.2.78 is installed, but the app couldn't restart itself. Starting your Hub again…",
      );
      expect(screen.getByTestId('desktop-update-progress')).not.toHaveTextContent(/password|closes and opens/);

      await install.finish({ state: 'installed', restart: 'failed', error: 'Failed to relaunch', hub: 'restarted' });

      const installed = screen.getByTestId('desktop-update-restart-failed');
      expect(installed).toHaveTextContent(
        "Companion Hub 0.2.78 is installed, but the app couldn't restart itself. Quit Companion Hub from its tray icon and open it again to finish.",
      );
      expect(installed).toHaveTextContent('The update had stopped your Hub, so it was started again.');
      expect(installed).not.toHaveTextContent("didn't install");
      expect(screen.queryByTestId('desktop-update-failed')).not.toBeInTheDocument();
      expect(screen.queryByTestId('hub-shell-update-btn')).not.toBeInTheDocument();
      expect(screen.queryByTestId('manual-update-instructions')).not.toBeInTheDocument();
      expect(screen.getByTestId('hub-shell-install-btn')).toBeDisabled();
    });

    it('says another install is already running, with nothing to do by hand', async () => {
      offerDesktopUpdate();
      const install = controlInstall();

      render(<GeneralActionsContainer />);
      await userEvent.click(await screen.findByTestId('hub-shell-install-btn'));
      await install.finish({ state: 'failed', reason: 'busy', error: 'Host update already in progress', hub: 'running' });

      expect(screen.getByTestId('desktop-update-busy')).toHaveTextContent(
        'The desktop app is already installing an update. It restarts when the update is done.',
      );
      expect(screen.queryByTestId('desktop-update-failed')).not.toBeInTheDocument();
      expect(screen.queryByTestId('manual-update-instructions')).not.toBeInTheDocument();
    });

    it('offers the download of the version this computer runs, which the desktop app names no installer for', async () => {
      const downloadUrl = 'https://dl.ci.computer/v0.3.6/linux/deb/x64/Companion%20Hub_0.3.6_amd64.deb';
      const actual = await vi.importActual<typeof import('@/lib/update-service')>('@/lib/update-service');
      mockCheckForUpdates.mockImplementation(actual.checkForUpdates);
      vi.stubEnv('CI_HUB_ENVIRONMENT', 'production');
      Object.defineProperty(window, '__TAURI_INTERNALS__', { value: {}, configurable: true });
      mockIsTauri.mockReturnValue(true);
      mockGetInstalledDesktopVersion.mockResolvedValue('0.3.6');
      // The desktop app's own check names an installer only when a newer version exists.
      mockInvoke.mockImplementation(async (command: string) =>
        command === 'check_desktop_update_command'
          ? { currentVersion: '0.3.6', latestVersion: '0.3.6', downloadUrl: '', updateAvailable: false }
          : null,
      );
      // The window cannot read the download server itself: it sends no CORS headers.
      vi.stubGlobal(
        'fetch',
        vi.fn(() => Promise.reject(new TypeError('Failed to fetch'))),
      );
      getDesktopRelease.mockResolvedValue(sdkOk({ latestVersion: '0.3.6', downloadUrl }));
      mockPerformUpdate.mockResolvedValue({ ok: true, messageKey: 'SETTINGS_ACTIONS_DOWNLOAD_INSTALLER_OPENED' });

      render(<GeneralActionsContainer />);

      const download = await screen.findByTestId('hub-shell-update-btn');
      expect(download).toHaveTextContent('Download installer again');
      expect(screen.queryByText(/A browser can't see/)).not.toBeInTheDocument();
      expect(screen.getByText('This computer is already on the latest desktop app. You can still download the installer.')).toBeInTheDocument();
      // apt skips a package of the version already installed unless told to reinstall it.
      expect(commandsIn(screen.getByTestId('manual-update-instructions'))).toEqual([
        'sudo apt install --reinstall "./Companion Hub_0.3.6_amd64.deb"',
      ]);
      // It is the same version again, not a new one.
      expect(screen.getByTestId('manual-update-instructions')).toHaveTextContent('Install this version again over the current one');
      expect(screen.getByTestId('manual-update-instructions')).not.toHaveTextContent('Install the new version');
      expect(screen.queryByTestId('hub-shell-install-btn')).not.toBeInTheDocument();

      await userEvent.click(download);
      await waitFor(() => expect(mockPerformUpdate).toHaveBeenCalledWith(expect.objectContaining({ latestVersion: '0.3.6', downloadUrl })));
    });

    describe('on Fedora, with a desktop app that names its own installer when nothing is newer', () => {
      const rpmUrl = 'https://dl.ci.computer/v0.3.6/linux/rpm/x64/Companion%20Hub-0.3.6-1.x86_64.rpm';

      async function upToDate(downloadUrl: string) {
        const actual = await vi.importActual<typeof import('@/lib/update-service')>('@/lib/update-service');
        mockCheckForUpdates.mockImplementation(actual.checkForUpdates);
        vi.stubEnv('CI_HUB_ENVIRONMENT', 'production');
        Object.defineProperty(window, '__TAURI_INTERNALS__', { value: {}, configurable: true });
        mockIsTauri.mockReturnValue(true);
        mockGetInstalledDesktopVersion.mockResolvedValue('0.3.6');
        mockInvoke.mockImplementation(async (command: string) =>
          command === 'check_desktop_update_command'
            ? { currentVersion: '0.3.6', latestVersion: '0.3.6', downloadUrl, updateAvailable: false, packageFormat: 'rpm' }
            : null,
        );
        vi.stubGlobal(
          'fetch',
          vi.fn(() => Promise.reject(new TypeError('Failed to fetch'))),
        );
        // The Hub picks from every format, so it would name the .deb here.
        getDesktopRelease.mockResolvedValue(
          sdkOk({ latestVersion: '0.3.6', downloadUrl: 'https://dl.ci.computer/v0.3.6/linux/deb/x64/Companion%20Hub_0.3.6_amd64.deb' }),
        );
      }

      it('offers the .rpm with rpm steps, and never asks the Hub', async () => {
        await upToDate(rpmUrl);

        render(<GeneralActionsContainer />);

        expect(await screen.findByTestId('hub-shell-update-btn')).toHaveTextContent('Download installer again');
        expect(commandsIn(screen.getByTestId('manual-update-instructions'))).toEqual([
          'sudo rpm -U --replacepkgs "./Companion Hub-0.3.6-1.x86_64.rpm"',
        ]);
        expect(getDesktopRelease).not.toHaveBeenCalled();
      });

      it('offers no .deb when the release has no .rpm', async () => {
        await upToDate('');

        render(<GeneralActionsContainer />);

        expect(await screen.findByText('This computer is already on the latest desktop app.')).toBeInTheDocument();
        expect(screen.queryByTestId('hub-shell-update-btn')).not.toBeInTheDocument();
        expect(getDesktopRelease).not.toHaveBeenCalled();
      });
    });

    it("sends an update with no installer in this computer's format to the download page", async () => {
      // Arch: the desktop app takes an AppImage, and releases build only a .deb and a .rpm.
      const actual = await vi.importActual<typeof import('@/lib/update-service')>('@/lib/update-service');
      mockCheckForUpdates.mockImplementation(actual.checkForUpdates);
      vi.stubEnv('CI_HUB_ENVIRONMENT', 'production');
      Object.defineProperty(window, '__TAURI_INTERNALS__', { value: {}, configurable: true });
      mockIsTauri.mockReturnValue(true);
      mockGetInstalledDesktopVersion.mockResolvedValue('0.3.6');
      mockInvoke.mockImplementation(async (command: string) =>
        command === 'check_desktop_update_command'
          ? { currentVersion: '0.3.6', latestVersion: '0.3.7', downloadUrl: '', updateAvailable: true, packageFormat: 'appimage' }
          : null,
      );
      vi.stubGlobal(
        'fetch',
        vi.fn(() => Promise.reject(new TypeError('Failed to fetch'))),
      );
      getDesktopRelease.mockResolvedValue(
        sdkOk({ latestVersion: '0.3.7', downloadUrl: 'https://dl.ci.computer/v0.3.7/linux/deb/x64/Companion%20Hub_0.3.7_amd64.deb' }),
      );

      render(<GeneralActionsContainer />);

      const notice = await screen.findByTestId('desktop-update-no-installer');
      expect(notice).toHaveTextContent('Companion Hub 0.3.7 is available, but not in a package format this computer installs.');
      expect(screen.queryByTestId('hub-shell-install-btn')).not.toBeInTheDocument();
      expect(screen.queryByTestId('hub-shell-update-btn')).not.toBeInTheDocument();
      expect(screen.queryByText('No download URL available for this platform.')).not.toBeInTheDocument();
      expect(getDesktopRelease).not.toHaveBeenCalled();

      await userEvent.click(screen.getByRole('button', { name: 'Open the download page' }));
      expect(mockOpenDesktopDownloadPage).toHaveBeenCalledWith('0.3.7');
    });

    it('promises no download when it has no installer to offer', async () => {
      mockIsTauri.mockReturnValue(true);
      mockGetInstalledDesktopVersion.mockResolvedValue('0.3.6');
      mockCheckForUpdates.mockResolvedValue({
        currentVersion: '0.3.6',
        latestVersion: '0.3.6',
        downloadUrl: '',
        updateAvailable: false,
        platform: 'linux',
        manualDownload: true,
      });

      render(<GeneralActionsContainer />);

      expect(await screen.findByText('This computer is already on the latest desktop app.')).toBeInTheDocument();
      expect(screen.queryByText(/You can still download the installer/)).not.toBeInTheDocument();
      expect(screen.queryByTestId('hub-shell-update-btn')).not.toBeInTheDocument();
    });

    it('does not call the app up to date when the update check found nothing', async () => {
      mockIsTauri.mockReturnValue(true);
      mockGetInstalledDesktopVersion.mockResolvedValue('0.3.6');
      mockCheckForUpdates.mockResolvedValue(null);

      render(<GeneralActionsContainer />);

      await waitFor(() => expect(mockCheckForUpdates).toHaveBeenCalled());
      await act(async () => {});
      expect(screen.getByText(/This computer has Companion Hub 0\.3\.6 installed/)).toBeInTheDocument();
      expect(screen.getByText('No download URL available for this platform.')).toBeInTheDocument();
      expect(screen.queryByText(/already on the latest desktop app/)).not.toBeInTheDocument();
    });

    it('keeps the download when there is no newer version to install', async () => {
      mockIsTauri.mockReturnValue(true);
      mockGetInstalledDesktopVersion.mockResolvedValue('0.2.78');
      mockCheckForUpdates.mockResolvedValue({
        currentVersion: '0.2.78',
        latestVersion: '0.2.78',
        downloadUrl: 'https://dl.ci.computer/v0.2.78/linux/deb/x64/Companion%20Hub_0.2.78_amd64.deb',
        updateAvailable: false,
        platform: 'linux',
        manualDownload: true,
      });

      render(<GeneralActionsContainer />);

      expect(await screen.findByTestId('hub-shell-update-btn')).toHaveTextContent('Download installer again');
      expect(screen.getByText('This computer is already on the latest desktop app. You can still download the installer.')).toBeInTheDocument();
      expect(screen.queryByTestId('hub-shell-install-btn')).not.toBeInTheDocument();
    });
  });

  it('does not POST the host listener from the browser tab', async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    mockFetchHostListenerStatus.mockResolvedValue({ reachable: false, desktopApp: true });

    render(<GeneralActionsContainer />);

    await screen.findByTestId('desktop-shell-update-card');
    expect(fetchSpy.mock.calls.some(([url]) => String(url).includes('127.0.0.1:17400'))).toBe(false);
    vi.unstubAllGlobals();
  });

  it('shows macos install steps for a dmg download', async () => {
    mockCheckForUpdates.mockResolvedValue({
      currentVersion: '0.2.23',
      latestVersion: '0.2.24',
      downloadUrl: 'https://dl.ci.computer/v0.2.24/macos/arm/Companion%20Hub_0.2.24_aarch64.dmg',
      updateAvailable: true,
      platform: 'macos',
      manualDownload: true,
    });

    render(<GeneralActionsContainer />);

    const instructions = await screen.findByTestId('manual-update-instructions');
    expect(instructions).toHaveTextContent('Open the downloaded DMG');
    expect(commandsIn(instructions)).toEqual([]);
  });

  // A member is view-only across the Hub; the desktop app's own update acts on this computer, so it stays.
  it('shows a member no Hub update, auto-update, app store repository, setup wizard or factory reset', async () => {
    mockUseAppContext.mockReturnValue({
      version: { current: '0.2.44', latest: '0.2.46', body: '', releases: [{ version: '0.2.46', body: 'Release 0.2.46' }] },
      refreshAppContext: vi.fn(),
    } as unknown as ReturnType<typeof useAppContext>);

    render(<GeneralActionsContainer manageHub={false} />);

    expect(await screen.findByTestId('desktop-shell-update-card')).toBeInTheDocument();
    expect(screen.queryByTestId('hub-update-btn')).not.toBeInTheDocument();
    expect(screen.queryByRole('switch')).not.toBeInTheDocument();
    expect(screen.queryByTestId('restart-wizard-btn')).not.toBeInTheDocument();
    expect(screen.queryByTestId('factory-reset-btn')).not.toBeInTheDocument();
    expect(screen.queryByText('Current version: 0.2.44')).not.toBeInTheDocument();
    expect(screen.queryByText('Update App Stores')).not.toBeInTheDocument();
    expect(screen.queryByText('Factory reset')).not.toBeInTheDocument();
    // Both answers feed only the hidden Hub update card.
    expect(getUpdateBlocks).not.toHaveBeenCalled();
    expect(getAutoUpdates).not.toHaveBeenCalled();
  });

  it('labels the stack button as a stack-only update', async () => {
    mockIsTauri.mockReturnValue(false);
    mockUseAppContext.mockReturnValue({
      version: {
        current: '0.2.44',
        latest: '0.2.46',
        body: '',
        releases: [{ version: '0.2.46', body: 'Release 0.2.46' }],
      },
      refreshAppContext: vi.fn(),
    } as unknown as ReturnType<typeof useAppContext>);

    render(<GeneralActionsContainer />);

    expect(await screen.findByTestId('hub-update-btn')).toHaveTextContent('Update stack to 0.2.46');
  });

  // A Windows desktop install on 0.3.4: the app context saw 0.3.5 in the registry, the check had
  // already said the Hub would refuse it, and the button ended in "Update failed. Check logs".
  describe('when the Hub will refuse the stack update', () => {
    const WINDOWS_REFUSAL =
      'This Hub was started on Windows (compose ran from C:\\Users\\ci\\AppData\\Roaming\\companion-hub), and the updater container cannot reach Windows paths.';
    const WINDOWS_BLOCKS = { updateBlockedReason: WINDOWS_REFUSAL, autoUpdateBlockedReason: WINDOWS_REFUSAL, desktopAppUpdatesHub: true };

    beforeEach(() => {
      mockUseAppContext.mockReturnValue({
        version: { current: '0.3.4', latest: '0.3.5', body: '', releases: [{ version: '0.3.5', body: 'Release 0.3.5' }] },
        refreshAppContext: vi.fn(),
      } as unknown as ReturnType<typeof useAppContext>);
      getUpdateBlocks.mockResolvedValue(sdkOk(WINDOWS_BLOCKS));
      mockCheckHubForUpdatesApi.mockResolvedValue(sdkOk({ updateAvailable: false, latest: '0.3.5', ...WINDOWS_BLOCKS }));
    });

    // `check` also looks up the registry and wakes every connected agent when an update exists.
    it('asks the Hub without running the full update check', async () => {
      render(<GeneralActionsContainer />);

      await screen.findByTestId('hub-update-blocked');
      expect(getUpdateBlocks).toHaveBeenCalledTimes(1);
      expect(mockCheckHubForUpdatesApi).not.toHaveBeenCalled();
    });

    it('says why in a browser instead of offering the button', async () => {
      render(<GeneralActionsContainer />);

      const blocked = await screen.findByTestId('hub-update-blocked');
      expect(blocked).toHaveTextContent("This Hub can't update itself from Settings.");
      expect(blocked).toHaveTextContent(WINDOWS_REFUSAL);
      expect(screen.queryByTestId('hub-update-btn')).not.toBeInTheDocument();
      expect(screen.getByText('A new Hub stack version (0.3.5) is available')).toBeInTheDocument();
    });

    it('points at the Desktop app card in the desktop window', async () => {
      mockIsTauri.mockReturnValue(true);

      render(<GeneralActionsContainer />);

      expect(await screen.findByTestId('hub-update-blocked')).toHaveTextContent(
        'The Companion Hub desktop app updates this Hub. Update the app in the Desktop app card below.',
      );
      expect(screen.queryByTestId('hub-update-btn')).not.toBeInTheDocument();
    });

    // Updating the app never moves a Hub pinned to a dev image, or a source Hub outside a container.
    it('does not send the desktop window to the Desktop app card for a block the app does not fix', async () => {
      mockIsTauri.mockReturnValue(true);
      const devRefusal = "This node follows the floating 'dev' tag.";
      getUpdateBlocks.mockResolvedValue(sdkOk({ updateBlockedReason: devRefusal, autoUpdateBlockedReason: devRefusal, desktopAppUpdatesHub: false }));

      render(<GeneralActionsContainer />);

      const blocked = await screen.findByTestId('hub-update-blocked');
      expect(blocked).toHaveTextContent("This Hub can't update itself from Settings.");
      expect(blocked).toHaveTextContent(devRefusal);
      expect(blocked).not.toHaveTextContent('Desktop app card');
    });

    it('keeps the button when only the daily auto-update is blocked, and says the switch does nothing here', async () => {
      getUpdateBlocks.mockResolvedValue(sdkOk({ updateBlockedReason: null, autoUpdateBlockedReason: WINDOWS_REFUSAL, desktopAppUpdatesHub: true }));

      render(<GeneralActionsContainer />);

      const toggle = await screen.findByRole('switch', { name: 'Auto-update stack' });
      await waitFor(() =>
        expect(toggle).toHaveAccessibleDescription(
          "Automatically pull and restart Docker stack images when updates are available Automatic updates can't run on this Hub, so this switch has no effect here.",
        ),
      );
      expect(screen.getByTestId('hub-update-btn')).toHaveTextContent('Update stack to 0.3.5');
      expect(screen.queryByTestId('hub-update-blocked')).not.toBeInTheDocument();
    });

    // core-3: the updater can't pin the env file compose reads, so only the desktop app can update it.
    // A browser asks for the Hub image only (#2316), but the Hub still hands this one to the desktop app.
    describe('on a Linux Hub that only its desktop app can update', () => {
      const ENV_REFUSAL = "Compose started this Hub with --env-file /home/ci/.local/share/companion-hub/.env, but the Hub's /data/.env is .env.dev.";

      beforeEach(() => {
        getUpdateBlocks.mockResolvedValue(sdkOk({ updateBlockedReason: null, autoUpdateBlockedReason: ENV_REFUSAL, desktopAppUpdatesHub: false }));
      });

      it('offers the button in a browser and says the update refreshes the desktop app', async () => {
        mockFetchHostListenerStatus.mockResolvedValue({ reachable: true, desktopApp: true });

        render(<GeneralActionsContainer />);

        expect(await screen.findByTestId('host-listener-ready')).toBeInTheDocument();
        expect(screen.getByTestId('hub-update-btn')).toHaveTextContent('Update stack to 0.3.5');
        expect(screen.queryByTestId('hub-update-blocked')).not.toBeInTheDocument();
        expect(screen.queryByTestId('host-listener-unavailable')).not.toBeInTheDocument();
      });

      it('keeps the button in the desktop window', async () => {
        mockIsTauri.mockReturnValue(true);

        render(<GeneralActionsContainer />);

        // The Hub's answer has arrived once the switch says the daily update can't run here.
        await screen.findByTestId('auto-update-blocked');
        expect(screen.getByTestId('hub-update-btn')).toHaveTextContent('Update stack to 0.3.5');
        expect(screen.queryByTestId('hub-update-blocked')).not.toBeInTheDocument();
      });
    });

    it('shows the button as before when the Hub does not answer', async () => {
      getUpdateBlocks.mockRejectedValue(new TypeError('Failed to fetch'));

      render(<GeneralActionsContainer />);

      expect(await screen.findByTestId('hub-update-btn')).toHaveTextContent('Update stack to 0.3.5');
      expect(screen.queryByTestId('hub-update-blocked')).not.toBeInTheDocument();
    });

    it('picks up a refusal that the Check for updates button finds', async () => {
      mockUseAppContext.mockReturnValue({
        version: { current: '0.3.4', latest: '0.3.4', body: '', releases: [] },
        refreshAppContext: vi.fn(),
      } as unknown as ReturnType<typeof useAppContext>);
      getUpdateBlocks.mockResolvedValue(sdkOk({ updateBlockedReason: null, autoUpdateBlockedReason: null, desktopAppUpdatesHub: false }));

      render(<GeneralActionsContainer />);
      await userEvent.click(await screen.findByTestId('hub-check-updates-btn'));

      expect(await screen.findByTestId('auto-update-blocked')).toBeInTheDocument();
      expect(mockCheckHubForUpdatesApi).toHaveBeenCalledTimes(1);
    });
  });

  describe('when the last stack update did not work', () => {
    const NO_BLOCKS = { updateBlockedReason: null, autoUpdateBlockedReason: null, desktopAppUpdatesHub: false, failedUpdate: null };
    const FAILED = { ...NO_BLOCKS, failedUpdate: { version: '0.3.5', reason: 'The new version kept restarting.', tried: true } };

    beforeEach(() => {
      mockUseAppContext.mockReturnValue({
        version: { current: '0.3.4', latest: '0.3.5', body: '', releases: [{ version: '0.3.5', body: 'Release 0.3.5' }] },
        refreshAppContext: vi.fn(),
      } as unknown as ReturnType<typeof useAppContext>);
    });

    it('says so and why, and still offers the update', async () => {
      getUpdateBlocks.mockResolvedValue(sdkOk(FAILED));

      render(<GeneralActionsContainer />);

      const notice = await screen.findByTestId('hub-update-failed');
      expect(notice).toHaveTextContent('The update to 0.3.5 did not work. This Hub still runs 0.3.4.');
      expect(notice).toHaveTextContent('Auto-update does not try 0.3.5 again.');
      expect(notice).toHaveTextContent('The new version kept restarting.');
      expect(screen.getByTestId('hub-update-btn')).toHaveTextContent('Update stack to 0.3.5');
    });

    // Auto-update tries this one again the next day, so the notice must not say otherwise.
    it('says that the new version could not be installed when it never got to run', async () => {
      const reason = 'Before an update the Hub makes a copy of its own data. The disk is too full for that: at least 21 MB must be free.';
      getUpdateBlocks.mockResolvedValue(sdkOk({ ...NO_BLOCKS, failedUpdate: { version: '0.3.5', reason, tried: false } }));

      render(<GeneralActionsContainer />);

      const notice = await screen.findByTestId('hub-update-failed');
      expect(notice).toHaveTextContent(`The update to 0.3.5 could not be installed. This Hub still runs 0.3.4. You can try again.${reason}`);
      expect(notice).not.toHaveTextContent('Auto-update');
      expect(screen.getByTestId('hub-update-btn')).toHaveTextContent('Update stack to 0.3.5');
    });

    // The blocks were read before the update, so an open page has to ask the Hub that came back.
    it('says it on the page that waited for the update, in place of the waiting', async () => {
      getUpdateBlocks.mockResolvedValue(sdkOk(NO_BLOCKS));
      markStackUpdatePending('0.3.4');
      render(<GeneralActionsContainer />);
      expect(await screen.findByTestId('hub-update-stop-waiting')).toBeInTheDocument();

      getUpdateBlocks.mockResolvedValue(sdkOk(FAILED));
      act(() => resolveStackUpdate({ state: 'failed', version: '0.3.4' }));

      expect(await screen.findByTestId('hub-update-failed')).toHaveTextContent('The new version kept restarting.');
      expect(screen.queryByTestId('hub-update-status')).not.toBeInTheDocument();
      expect(screen.getByTestId('hub-update-btn')).toBeInTheDocument();
    });

    describe('while the Hub still answers', () => {
      const update = async () => userEvent.click(await screen.findByTestId('hub-update-btn'));
      const waiting = () => screen.findByTestId('hub-update-stop-waiting');

      beforeEach(() => {
        getUpdateBlocks.mockResolvedValue(sdkOk(NO_BLOCKS));
      });

      it('waits when the Hub says that an update is under way, whoever started it', async () => {
        render(<GeneralActionsContainer />);
        expect(await screen.findByTestId('hub-update-btn')).toBeInTheDocument();

        act(() => awaitStackUpdate('0.3.4'));

        expect(await waiting()).toBeInTheDocument();
        expect(screen.getByTestId('hub-update-status')).toHaveTextContent('Pulling the new Hub image and recreating the stack.');
        expect(screen.queryByTestId('hub-update-btn')).not.toBeInTheDocument();
      });

      // Cloudflare gives up on a request after 100 seconds, and the download goes on.
      it('goes on waiting when only the request that started the update was cut off', async () => {
        vi.mocked(performStackUpdate).mockImplementation(async () => {
          awaitStackUpdate('0.3.4');
          return { ok: false, messageKey: 'SETTINGS_ACTIONS_UPDATE_FAILED' };
        });
        render(<GeneralActionsContainer />);

        await update();

        expect(await waiting()).toBeInTheDocument();
        expect(screen.getByTestId('hub-update-status')).not.toHaveTextContent('Update failed');
        expect(isStackUpdatePending()).toBe(true);
      });

      it('says once that the download failed, with the reason the Hub wrote down', async () => {
        const reason = 'The new version could not be downloaded. Docker says: lookup ghcr.io: no such host';
        vi.mocked(performStackUpdate).mockImplementation(async () => {
          awaitStackUpdate('0.3.4');
          getUpdateBlocks.mockResolvedValue(sdkOk({ ...NO_BLOCKS, failedUpdate: { version: '0.3.5', reason, tried: false } }));
          resolveStackUpdate({ state: 'failed', version: '0.3.4' });
          return { ok: false, messageKey: 'SETTINGS_ACTIONS_UPDATE_FAILED' };
        });
        render(<GeneralActionsContainer />);

        await update();

        expect(await screen.findByTestId('hub-update-failed')).toHaveTextContent(reason);
        expect(screen.queryByTestId('hub-update-status')).not.toBeInTheDocument();
        expect(screen.getByTestId('hub-update-btn')).toBeEnabled();
      });

      it('shows why the Hub refused, also when an earlier update failed', async () => {
        getUpdateBlocks.mockResolvedValue(sdkOk(FAILED));
        const reason = 'Another update is already under way. Wait until it is done.';
        vi.mocked(performStackUpdate).mockResolvedValue({ ok: false, messageKey: 'SETTINGS_ACTIONS_UPDATE_REFUSED', messageParams: { reason } });
        render(<GeneralActionsContainer />);

        await update();

        expect(await screen.findByTestId('hub-update-status')).toHaveTextContent(reason);
      });

      it('still says that an update failed when the Hub has no reason for it', async () => {
        vi.mocked(performStackUpdate).mockResolvedValue({ ok: false, messageKey: 'SETTINGS_ACTIONS_UPDATE_REQUEST_FAILED' });
        render(<GeneralActionsContainer />);

        await update();

        expect(await screen.findByTestId('hub-update-status')).toHaveTextContent('Update request failed.');
      });
    });

    it('says nothing about the last try while a new one runs', async () => {
      getUpdateBlocks.mockResolvedValue(sdkOk(FAILED));
      render(<GeneralActionsContainer />);
      await screen.findByTestId('hub-update-failed');
      vi.mocked(performStackUpdate).mockResolvedValue({ ok: true, messageKey: 'SETTINGS_ACTIONS_UPDATE_RESTARTING' });

      await userEvent.click(screen.getByTestId('hub-update-btn'));

      expect(await screen.findByTestId('hub-update-stop-waiting')).toBeInTheDocument();
      expect(screen.queryByTestId('hub-update-failed')).not.toBeInTheDocument();
    });
  });

  it('shows only the latest release card when multiple versions are available', async () => {
    mockIsTauri.mockReturnValue(false);
    mockUseAppContext.mockReturnValue({
      version: {
        current: '0.2.44',
        latest: '0.2.46',
        body: '',
        releases: [
          { version: '0.2.46', body: 'Release 0.2.46' },
          { version: '0.2.45', body: 'Release 0.2.45' },
        ],
      },
      refreshAppContext: vi.fn(),
    } as unknown as ReturnType<typeof useAppContext>);

    render(<GeneralActionsContainer />);

    expect(await screen.findByTestId('hub-latest-release-card')).toBeInTheDocument();
    expect(screen.getByText('Version 0.2.46')).toBeInTheDocument();
    expect(screen.queryByText('Version 0.2.45')).not.toBeInTheDocument();
    expect(screen.queryByText('Release 0.2.46')).not.toBeInTheDocument();
  });

  it('brings the update controls back after a finished stack update is dismissed', async () => {
    render(<GeneralActionsContainer />);

    expect(await screen.findByTestId('hub-check-updates-btn')).toBeInTheDocument();

    act(() => {
      resolveStackUpdate({ state: 'completed', version: '4.7.0' });
    });

    expect(await screen.findByTestId('hub-update-status')).toHaveTextContent('Updated. The Hub is running 4.7.0.');
    expect(screen.queryByTestId('hub-check-updates-btn')).not.toBeInTheDocument();
    expect(screen.queryByTestId('hub-update-stop-waiting')).not.toBeInTheDocument();
    // On screen, so the next visit has nothing left to repeat.
    expect(readKeptStackUpdateOutcome()).toBeNull();

    await userEvent.click(screen.getByTestId('hub-update-dismiss'));

    expect(screen.queryByTestId('hub-update-status')).not.toBeInTheDocument();
    expect(screen.getByTestId('hub-check-updates-btn')).toBeInTheDocument();
  });

  it('says the update finished when the update ended by reloading the page and says it once', async () => {
    mockUseAppContext.mockReturnValue({
      version: { current: '4.7.0', latest: '4.7.0', body: '', releases: [] },
      refreshAppContext: vi.fn(),
      userSettings: { ciHubDeviceSlug: 'core' },
    } as unknown as ReturnType<typeof useAppContext>);
    keepStackUpdateOutcome({ state: 'completed', version: '4.7.0' });

    const first = render(<GeneralActionsContainer />);

    expect(await screen.findByTestId('hub-update-status')).toHaveTextContent('Updated. The Hub is running 4.7.0.');
    expect(screen.queryByTestId('hub-update-stop-waiting')).not.toBeInTheDocument();
    expect(readKeptStackUpdateOutcome()).toBeNull();

    first.unmount();
    render(<GeneralActionsContainer />);

    expect(await screen.findByTestId('hub-check-updates-btn')).toBeInTheDocument();
    expect(screen.queryByTestId('hub-update-status')).not.toBeInTheDocument();
  });

  it('shows an outcome that lands after the first render and before the panel has subscribed', async () => {
    mockUseAppContext.mockReturnValue({
      version: { current: '4.7.0', latest: '4.7.0', body: '', releases: [] },
      refreshAppContext: vi.fn(),
      userSettings: { ciHubDeviceSlug: 'core' },
    } as unknown as ReturnType<typeof useAppContext>);
    markStackUpdatePending('4.6.0');

    render(
      <>
        <GeneralActionsContainer />
        <HelloBeforeSubscribe />
      </>,
    );

    expect(await screen.findByTestId('hub-update-status')).toHaveTextContent('Updated. The Hub is running 4.7.0.');
    expect(screen.queryByTestId('hub-update-stop-waiting')).not.toBeInTheDocument();
    expect(readKeptStackUpdateOutcome()).toBeNull();
  });

  it('asks for this device name before factory reset', async () => {
    mockUseAppContext.mockReturnValue({
      version: { current: '4.7.0', latest: '4.7.0', body: '', releases: [] },
      refreshAppContext: vi.fn(),
      userSettings: { ciHubDeviceSlug: 'core' },
    } as unknown as ReturnType<typeof useAppContext>);
    mockFactoryReset.mockResolvedValue({ data: { success: true } } as Awaited<ReturnType<typeof factoryReset>>);

    render(<GeneralActionsContainer />);

    await userEvent.click(await screen.findByTestId('factory-reset-btn'));
    expect(screen.getByLabelText('Type "core" to confirm')).toBeInTheDocument();
    expect(screen.queryByText('Type "factory-reset" to confirm')).not.toBeInTheDocument();

    const confirm = screen.getByTestId('factory-reset-confirm-btn');
    expect(confirm).toBeDisabled();

    await userEvent.type(screen.getByTestId('factory-reset-confirmation-input'), 'factory-reset');
    expect(confirm).toBeDisabled();

    await userEvent.clear(screen.getByTestId('factory-reset-confirmation-input'));
    await userEvent.type(screen.getByTestId('factory-reset-confirmation-input'), 'core');
    expect(confirm).toBeEnabled();

    await userEvent.click(confirm);
    await waitFor(() => {
      expect(mockFactoryReset).toHaveBeenCalledWith({ body: { confirmation: 'core', removeAppsFromPortal: false } });
    });
  });

  describe('the apps Companion Portal lists for this Hub', () => {
    beforeEach(() => {
      mockUseAppContext.mockReturnValue({
        version: { current: '4.7.0', latest: '4.7.0', body: '', releases: [] },
        refreshAppContext: vi.fn(),
        userSettings: { ciHubDeviceSlug: 'core' },
      } as unknown as ReturnType<typeof useAppContext>);
    });

    async function openAndConfirmName() {
      render(<GeneralActionsContainer />);
      await userEvent.click(await screen.findByTestId('factory-reset-btn'));
      await userEvent.type(screen.getByTestId('factory-reset-confirmation-input'), 'core');
    }

    it('keeps them listed by default and says so', async () => {
      mockFactoryReset.mockResolvedValue({ data: { success: true, portalApps: 'kept' } } as Awaited<ReturnType<typeof factoryReset>>);
      await openAndConfirmName();

      expect(screen.getByLabelText("Also remove this Hub's apps from Companion Portal")).not.toBeChecked();
      expect(screen.getByTestId('factory-reset-portal-apps-kept')).toHaveTextContent('Your apps stay listed in Companion Portal.');

      await userEvent.click(screen.getByTestId('factory-reset-confirm-btn'));
      await waitFor(() => {
        expect(mockFactoryReset).toHaveBeenCalledWith({ body: { confirmation: 'core', removeAppsFromPortal: false } });
      });
    });

    it('asks the Hub to remove them when the box is ticked', async () => {
      mockFactoryReset.mockResolvedValue({ data: { success: true, portalApps: 'removed' } } as Awaited<ReturnType<typeof factoryReset>>);
      await openAndConfirmName();

      await userEvent.click(screen.getByLabelText("Also remove this Hub's apps from Companion Portal"));
      expect(screen.queryByTestId('factory-reset-portal-apps-kept')).not.toBeInTheDocument();

      await userEvent.click(screen.getByTestId('factory-reset-confirm-btn'));
      await waitFor(() => {
        expect(mockFactoryReset).toHaveBeenCalledWith({ body: { confirmation: 'core', removeAppsFromPortal: true } });
      });
    });

    it('stays open to say the Portal still lists them when it could not be told', async () => {
      mockFactoryReset.mockResolvedValue({ data: { success: true, portalApps: 'failed' } } as Awaited<ReturnType<typeof factoryReset>>);
      await openAndConfirmName();

      await userEvent.click(screen.getByLabelText("Also remove this Hub's apps from Companion Portal"));
      await userEvent.click(screen.getByTestId('factory-reset-confirm-btn'));

      expect(await screen.findByTestId('factory-reset-portal-apps-left')).toHaveTextContent('delete this device in the Portal');
      expect(screen.getByTestId('factory-reset-continue-btn')).toHaveTextContent('Continue to pairing');
      expect(screen.queryByTestId('factory-reset-confirm-btn')).not.toBeInTheDocument();
    });

    // The Portal hadn't answered when the reset went on, and may still remove them. "Still listed"
    // sent people to delete a device whose apps were gone seconds later.
    it("stays open to say the Portal hadn't confirmed yet, not that they are still listed, when it hadn't answered", async () => {
      mockFactoryReset.mockResolvedValue({ data: { success: true, portalApps: 'unconfirmed' } } as Awaited<ReturnType<typeof factoryReset>>);
      await openAndConfirmName();

      await userEvent.click(screen.getByLabelText("Also remove this Hub's apps from Companion Portal"));
      await userEvent.click(screen.getByTestId('factory-reset-confirm-btn'));

      const notice = await screen.findByTestId('factory-reset-portal-apps-left');
      expect(notice).toHaveTextContent("Companion Portal hadn't confirmed removing its apps yet. Check the Portal in a few minutes.");
      expect(notice).not.toHaveTextContent('so they are still listed there');
      expect(screen.getByTestId('factory-reset-continue-btn')).toHaveTextContent('Continue to pairing');
    });

    it('goes on to pairing with the success message when the Portal confirmed removing them', async () => {
      mockFactoryReset.mockResolvedValue({ data: { success: true, portalApps: 'removed' } } as Awaited<ReturnType<typeof factoryReset>>);
      await openAndConfirmName();

      await userEvent.click(screen.getByLabelText("Also remove this Hub's apps from Companion Portal"));
      await userEvent.click(screen.getByTestId('factory-reset-confirm-btn'));

      await waitFor(() => expect(mockToastSuccess).toHaveBeenCalledWith('Factory reset complete. Opening the pairing screen…'));
      expect(screen.queryByTestId('factory-reset-portal-apps-left')).not.toBeInTheDocument();
    });

    // The X, Escape and a click outside still close the dialog while the reset runs.
    it('opens again to say so when the dialog was closed while the reset ran', async () => {
      let answer: (value: Awaited<ReturnType<typeof factoryReset>>) => void = () => undefined;
      mockFactoryReset.mockImplementation(() => new Promise((resolve) => (answer = resolve)) as unknown as ReturnType<typeof factoryReset>);
      await openAndConfirmName();

      await userEvent.click(screen.getByLabelText("Also remove this Hub's apps from Companion Portal"));
      await userEvent.click(screen.getByTestId('factory-reset-confirm-btn'));
      await userEvent.keyboard('{Escape}');
      await waitFor(() => expect(screen.queryByTestId('factory-reset-confirm-btn')).not.toBeInTheDocument());

      answer({ data: { success: true, portalApps: 'failed' } } as Awaited<ReturnType<typeof factoryReset>>);

      expect(await screen.findByTestId('factory-reset-portal-apps-left')).toBeInTheDocument();
    });

    it('starts unticked again after the dialog is closed', async () => {
      await openAndConfirmName();
      await userEvent.click(screen.getByLabelText("Also remove this Hub's apps from Companion Portal"));
      await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));

      await userEvent.click(await screen.findByTestId('factory-reset-btn'));
      expect(screen.getByLabelText("Also remove this Hub's apps from Companion Portal")).not.toBeChecked();
    });
  });

  // A factory reset deletes every user, so the open page's requests are refused from then on. Each
  // refusal used to send the page to sign-in, taking the reset's toast and warning with it (#2557).
  describe('what the page says after a factory reset', () => {
    const originalLocation = window.location;
    let assign: ReturnType<typeof vi.fn>;

    beforeEach(() => {
      assign = vi.fn();
      Object.defineProperty(window, 'location', {
        configurable: true,
        value: { ...originalLocation, href: 'http://hub.local/settings?tab=system', pathname: '/settings', assign },
      });
      mockUseAppContext.mockReturnValue({
        version: { current: '4.7.0', latest: '4.7.0', body: '', releases: [] },
        refreshAppContext: vi.fn(),
        userSettings: { ciHubDeviceSlug: 'core' },
      } as unknown as ReturnType<typeof useAppContext>);
    });

    afterEach(() => {
      vi.useRealTimers();
      Object.defineProperty(window, 'location', { configurable: true, value: originalLocation });
    });

    async function resetWith(answer: Awaited<ReturnType<typeof factoryReset>>, { removeFromPortal = false } = {}) {
      mockFactoryReset.mockResolvedValue(answer);
      const view = render(<GeneralActionsContainer />);
      await userEvent.click(await screen.findByTestId('factory-reset-btn'));
      await userEvent.type(screen.getByTestId('factory-reset-confirmation-input'), 'core');
      if (removeFromPortal) {
        await userEvent.click(screen.getByLabelText("Also remove this Hub's apps from Companion Portal"));
      }
      await userEvent.click(screen.getByTestId('factory-reset-confirm-btn'));
      return view;
    }

    it('keeps the warning that the Portal still lists the apps on screen until the person moves on', async () => {
      await resetWith({ data: { success: true, portalApps: 'failed' } } as Awaited<ReturnType<typeof factoryReset>>, { removeFromPortal: true });
      expect(await screen.findByTestId('factory-reset-portal-apps-left')).toBeInTheDocument();

      // The Settings page's next request, refused now that its user is gone.
      await handleSessionExpired();

      expect(assign).not.toHaveBeenCalled();
      expect(screen.getByTestId('factory-reset-portal-apps-left')).toBeInTheDocument();

      await userEvent.click(screen.getByTestId('factory-reset-continue-btn'));
      expect(window.location.href).toBe('/device-registration');
    });

    it('leaves the toast on screen, then opens the pairing page', async () => {
      const timers: Array<{ callback: () => void; delay?: number }> = [];
      const realSetTimeout = globalThis.setTimeout;
      const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((callback: () => void, delay?: number) => {
        if (delay === 3000) {
          timers.push({ callback, delay });
          return 0;
        }
        return realSetTimeout(callback, delay);
      }) as typeof globalThis.setTimeout);

      try {
        await resetWith({ data: { success: true, portalApps: 'kept' } } as Awaited<ReturnType<typeof factoryReset>>);
        await waitFor(() => expect(mockToastSuccess).toHaveBeenCalledWith('Factory reset complete. Opening the pairing screen…'));
        expect(screen.getByTestId('factory-reset-btn')).toBeDisabled();

        await handleSessionExpired();
        expect(assign).not.toHaveBeenCalled();
        expect(window.location.href).toBe('http://hub.local/settings?tab=system');

        for (const timer of timers) timer.callback();
        expect(window.location.href).toBe('/device-registration');
      } finally {
        setTimeoutSpy.mockRestore();
      }
    });

    it('opens the pairing page at once when the panel goes away while the toast is up', async () => {
      const { unmount } = await resetWith({ data: { success: true, portalApps: 'kept' } } as Awaited<ReturnType<typeof factoryReset>>);
      await waitFor(() => expect(mockToastSuccess).toHaveBeenCalled());
      expect(window.location.href).toBe('http://hub.local/settings?tab=system');

      // Another Settings tab.
      unmount();

      expect(window.location.href).toBe('/device-registration');
      expect(assign).not.toHaveBeenCalled();
    });

    it('keeps the page off sign-in when the panel goes away while the reset runs, then opens pairing', async () => {
      let answer: (value: Awaited<ReturnType<typeof factoryReset>>) => void = () => undefined;
      mockFactoryReset.mockImplementation(() => new Promise((resolve) => (answer = resolve)) as unknown as ReturnType<typeof factoryReset>);
      const timers: Array<() => void> = [];
      const realSetTimeout = globalThis.setTimeout;
      const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((callback: () => void, delay?: number) => {
        if (delay === 3000) {
          timers.push(callback);
          return 0;
        }
        return realSetTimeout(callback, delay);
      }) as typeof globalThis.setTimeout);

      try {
        const { unmount } = render(<GeneralActionsContainer />);
        await userEvent.click(await screen.findByTestId('factory-reset-btn'));
        await userEvent.type(screen.getByTestId('factory-reset-confirmation-input'), 'core');
        await userEvent.click(screen.getByLabelText("Also remove this Hub's apps from Companion Portal"));
        await userEvent.click(screen.getByTestId('factory-reset-confirm-btn'));

        // Another Settings tab, say Logs, while the Hub deletes its users.
        unmount();
        await handleSessionExpired();
        expect(assign).not.toHaveBeenCalled();

        answer({ data: { success: true, portalApps: 'failed' } } as Awaited<ReturnType<typeof factoryReset>>);
        await waitFor(() => expect(mockToastWarning).toHaveBeenCalledWith(expect.stringContaining('delete this device in the Portal')));
        await handleSessionExpired();
        expect(assign).not.toHaveBeenCalled();

        for (const timer of timers) timer();
        expect(window.location.href).toBe('/device-registration');
      } finally {
        setTimeoutSpy.mockRestore();
        // A browser has left the page by now. This one is still loaded, so the next test gets it unheld.
        for (const hold of vi.mocked(holdPageOnSessionExpiry).mock.results) (hold.value as () => void)();
      }
    });

    it('lets a refused request send the page to sign-in again when the reset failed', async () => {
      await resetWith({ error: new Error('uninstall failed'), response: new Response(null, { status: 500 }) } as Awaited<
        ReturnType<typeof factoryReset>
      >);
      await waitFor(() => expect(mockToastError).toHaveBeenCalled());

      await handleSessionExpired();

      expect(assign).toHaveBeenCalledWith('/login');
    });

    it('goes to sign-in when the reset itself is refused, instead of saying it stopped halfway', async () => {
      mockFactoryReset.mockRejectedValue(new TranslatableError('COMMON_UNAUTHORIZED', {}, { status: 401, url: '/api/system/factory-reset' }));
      render(<GeneralActionsContainer />);
      await userEvent.click(await screen.findByTestId('factory-reset-btn'));
      await userEvent.type(screen.getByTestId('factory-reset-confirmation-input'), 'core');
      await userEvent.click(screen.getByTestId('factory-reset-confirm-btn'));

      await waitFor(() => expect(assign).toHaveBeenCalledWith('/login'));
      expect(mockToastError).not.toHaveBeenCalled();
    });
  });

  it('says a failed factory reset may have stopped halfway', async () => {
    mockUseAppContext.mockReturnValue({
      version: { current: '4.7.0', latest: '4.7.0', body: '', releases: [] },
      refreshAppContext: vi.fn(),
      userSettings: { ciHubDeviceSlug: 'core' },
    } as unknown as ReturnType<typeof useAppContext>);
    mockFactoryReset.mockResolvedValue({ error: new Error('uninstall failed'), response: new Response(null, { status: 500 }) } as Awaited<
      ReturnType<typeof factoryReset>
    >);

    render(<GeneralActionsContainer />);

    await userEvent.click(await screen.findByTestId('factory-reset-btn'));
    await userEvent.type(screen.getByTestId('factory-reset-confirmation-input'), 'core');
    await userEvent.click(screen.getByTestId('factory-reset-confirm-btn'));

    await waitFor(() => {
      expect(mockToastError).toHaveBeenCalledWith(
        'Factory reset may have stopped halfway. Running it again is safe. If the Hub is unreachable, try `cihub reset --yes` from the CLI.',
      );
    });
    expect(screen.getByTestId('factory-reset-confirmation-input')).toBeInTheDocument();
  });

  it('says how many files a factory reset could not delete, which ones, and how to finish', async () => {
    mockUseAppContext.mockReturnValue({
      version: { current: '4.7.0', latest: '4.7.0', body: '', releases: [] },
      refreshAppContext: vi.fn(),
      userSettings: { ciHubDeviceSlug: 'core' },
    } as unknown as ReturnType<typeof useAppContext>);
    // What the API client's response interceptor throws for the Hub's error body.
    mockFactoryReset.mockRejectedValue(
      new TranslatableError('SETTINGS_FACTORY_RESET_FILES_LEFT', {
        count: '4',
        paths: 'backups/ci-marketplace, repos/ci-marketplace, user-config/ci-marketplace',
      }),
    );

    render(<GeneralActionsContainer />);

    await userEvent.click(await screen.findByTestId('factory-reset-btn'));
    await userEvent.type(screen.getByTestId('factory-reset-confirmation-input'), 'core');
    await userEvent.click(screen.getByTestId('factory-reset-confirm-btn'));

    await waitFor(() => {
      expect(mockToastError).toHaveBeenCalledWith(
        "Factory reset stopped because it could not delete everything in the Hub's data folder (4 left, including backups/ci-marketplace, repos/ci-marketplace, user-config/ci-marketplace). Users and pairing are unchanged. To finish, run `cihub reset --yes` from the CLI.",
      );
    });
    expect(screen.getByTestId('factory-reset-confirmation-input')).toBeInTheDocument();
  });

  it('names the data folder when a factory reset refuses it as a home folder', async () => {
    mockUseAppContext.mockReturnValue({
      version: { current: '4.7.0', latest: '4.7.0', body: '', releases: [] },
      refreshAppContext: vi.fn(),
      userSettings: { ciHubDeviceSlug: 'core' },
    } as unknown as ReturnType<typeof useAppContext>);
    mockFactoryReset.mockRejectedValue(new TranslatableError('SETTINGS_FACTORY_RESET_DATA_ROOT_REFUSED', { root: '/home/ci' }));

    render(<GeneralActionsContainer />);

    await userEvent.click(await screen.findByTestId('factory-reset-btn'));
    await userEvent.type(screen.getByTestId('factory-reset-confirmation-input'), 'core');
    await userEvent.click(screen.getByTestId('factory-reset-confirm-btn'));

    await waitFor(() => {
      expect(mockToastError).toHaveBeenCalledWith(
        "Factory reset did not run because the Hub's data folder (/home/ci) is a home folder or the top of the disk, and the reset would empty folders in it. Nothing was changed. Point ROOT_FOLDER_HOST at a folder just for the Hub, or reset from the CLI with `cihub reset`.",
      );
    });
    expect(screen.getByTestId('factory-reset-confirmation-input')).toBeInTheDocument();
  });

  it('requires the device name again after the factory-reset dialog closes', async () => {
    mockUseAppContext.mockReturnValue({
      version: { current: '4.7.0', latest: '4.7.0', body: '', releases: [] },
      refreshAppContext: vi.fn(),
      userSettings: { ciHubDeviceSlug: 'core' },
    } as unknown as ReturnType<typeof useAppContext>);

    render(<GeneralActionsContainer />);

    await userEvent.click(await screen.findByTestId('factory-reset-btn'));
    await userEvent.type(screen.getByTestId('factory-reset-confirmation-input'), 'core');
    expect(screen.getByTestId('factory-reset-confirm-btn')).toBeEnabled();

    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByTestId('factory-reset-confirmation-input')).not.toBeInTheDocument();

    await userEvent.click(screen.getByTestId('factory-reset-btn'));
    const input = screen.getByTestId('factory-reset-confirmation-input');
    expect(input).toHaveValue('');
    expect(screen.getByTestId('factory-reset-confirm-btn')).toBeDisabled();
  });
});
