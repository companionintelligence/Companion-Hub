import { act, render, screen, userEvent, waitFor } from '@/tests/test-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import RestoreAppsPage from './restore-apps-page';
import { sdkFail, sdkOk } from '@/tests/sdk-mock-helpers';

const { acknowledgeRestore, executeRehydrate, getRehydrateStatus, navigate } = vi.hoisted(() => ({
  acknowledgeRestore: vi.fn(),
  executeRehydrate: vi.fn(),
  getRehydrateStatus: vi.fn(),
  navigate: vi.fn(),
}));

vi.mock('react-router', async () => {
  const actual = await vi.importActual<typeof import('react-router')>('react-router');
  return {
    ...actual,
    useNavigate: () => navigate,
    Navigate: ({ to }: { to: string }) => <div data-testid={`navigate-${to}`} />,
  };
});

vi.mock('@/api-client/sdk.gen', () => ({
  acknowledgeRestore,
  executeRehydrate,
  getRehydrateStatus,
}));

vi.mock('@/context/user-context', () => ({
  useUserContext: () => ({ isLoggedIn: true }),
}));

vi.mock('@/context/app-context', () => ({
  AppContextProvider: ({ children }: { children: React.ReactNode }) => children,
  useAppContext: () => ({
    refreshAppContext: vi.fn().mockResolvedValue(undefined),
    isLoading: false,
    user: { hasCompletedOnboarding: false },
  }),
}));

vi.mock('@/modules/app/helpers/use-install-queue', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/modules/app/helpers/use-install-queue')>();
  return {
    ...actual,
    useInstallQueue: () => ({
      data: { active: null, queued: [] },
      isLoading: false,
    }),
  };
});

vi.mock('sonner', () => ({
  toast: {
    success: vi.fn(),
    error: vi.fn(),
  },
}));

const WAITING_FOR_CATALOG = 'This Hub is still downloading its app catalog. Your apps are restored as soon as the download ends.';

describe('RestoreAppsPage', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    sessionStorage.clear();
    sessionStorage.setItem('ci-hub-registration-drift-choice', 'restore');
    acknowledgeRestore.mockResolvedValue(sdkOk({ success: true }));
  });

  it('auto-triggers rehydrate and renders progress UI', async () => {
    getRehydrateStatus.mockResolvedValue(sdkOk({ completed: false, restoreIntent: true }));
    executeRehydrate.mockResolvedValue(
      sdkOk({
        success: true,
        message: 'Queued 1 install(s)',
        plan: {
          portalAppCount: 1,
          items: [
            {
              portalApp: { name: 'nextcloud', slug: 'nextcloud-official' },
              action: 'install',
              hasExistingData: true,
            },
          ],
        },
        queued: ['nextcloud:official'],
        started: [],
        skipped: [],
      }),
    );

    await act(async () => {
      render(<RestoreAppsPage />);
    });

    await waitFor(() => {
      expect(executeRehydrate).toHaveBeenCalled();
    });

    expect(screen.getByTestId('restore-apps-page')).toBeInTheDocument();
    expect(screen.getByText('nextcloud')).toBeInTheDocument();
  });

  /*
   * The Hub restores on its own after pairing, so the restore is often done before this page opens.
   * Moving straight on skipped the step that marks this person's onboarding done.
   */
  it('finishes a restore the Hub already ran, then continues to the dashboard', async () => {
    getRehydrateStatus.mockResolvedValue(sdkOk({ completed: true, restoreIntent: true }));
    executeRehydrate.mockResolvedValue(
      sdkOk({
        success: true,
        message: 'Rehydration already completed for this registration epoch',
        alreadyCompleted: true,
        plan: { portalAppCount: 0, items: [] },
        queued: ['wordpress:ci-marketplace'],
        started: [],
        skipped: [],
      }),
    );
    const { toast } = await import('sonner');

    await act(async () => {
      render(<RestoreAppsPage />);
    });

    await waitFor(() => expect(navigate).toHaveBeenCalledWith('/home', { replace: true }));
    expect(executeRehydrate).toHaveBeenCalledWith({ body: { source: 'restore' } });
    expect(sessionStorage.getItem('ci-hub-registration-drift-choice')).toBeNull();
    // A finished restore's plan is only for show; an empty one says nothing about the account.
    expect(toast.success).not.toHaveBeenCalled();
  });

  it('still continues to the dashboard when finishing an already-run restore fails', async () => {
    getRehydrateStatus.mockResolvedValue(sdkOk({ completed: true, restoreIntent: true }));
    executeRehydrate.mockRejectedValue(new Error('offline'));

    await act(async () => {
      render(<RestoreAppsPage />);
    });

    await waitFor(() => expect(navigate).toHaveBeenCalledWith('/home', { replace: true }));
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('redirects home when drift choice is not restore', async () => {
    sessionStorage.setItem('ci-hub-registration-drift-choice', 'fresh');
    getRehydrateStatus.mockResolvedValue(sdkOk({ completed: false, restoreIntent: false }));

    await act(async () => {
      render(<RestoreAppsPage />);
    });

    await waitFor(() => {
      expect(screen.getByTestId('navigate-/home')).toBeInTheDocument();
    });
  });

  it('offers retry and a way into the Hub when the restore request fails', async () => {
    getRehydrateStatus.mockResolvedValue(sdkFail(500));

    await act(async () => {
      render(<RestoreAppsPage />);
    });

    expect(await screen.findByText('Could not check restore status. Please try again from Settings after signing in.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument();

    getRehydrateStatus.mockResolvedValue(sdkOk({ completed: false, restoreIntent: true }));
    executeRehydrate.mockResolvedValue(
      sdkOk({
        success: true,
        message: 'done',
        alreadyCompleted: true,
        plan: { portalAppCount: 0, items: [] },
        queued: [],
        started: [],
        skipped: [],
      }),
    );

    await userEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(executeRehydrate).toHaveBeenCalled());
  });

  /*
   * Rehydrate installs as the person who asked (CI-Hub#1397). With nothing queued, the page used to
   * move straight on — so a refused install was never shown, and the restore looked finished.
   */
  describe('when an install is refused for this account', () => {
    beforeEach(() => {
      getRehydrateStatus.mockResolvedValue(sdkOk({ completed: false, restoreIntent: true }));
      executeRehydrate.mockResolvedValue(
        sdkOk({
          success: true,
          message: 'Queued 0 install(s) and 0 start(s) from Portal; 1 install(s) were refused for this account',
          incomplete: true,
          plan: { portalAppCount: 1, items: [{ portalApp: { name: 'Immich', slug: 'immich' }, action: 'install', hasExistingData: false }] },
          queued: [],
          started: [],
          skipped: [{ name: 'Immich', reason: 'APP_ACTION_GRANT_DENIED' }],
        }),
      );
    });

    it('stays on the page and says which apps were not restored, and why', async () => {
      await act(async () => {
        render(<RestoreAppsPage />);
      });

      expect(await screen.findByText('Some apps were not restored')).toBeInTheDocument();
      expect(screen.getByText('Immich: You are not allowed to install this app.')).toBeInTheDocument();
      expect(navigate).not.toHaveBeenCalled();
    });

    it('retries on request', async () => {
      await act(async () => {
        render(<RestoreAppsPage />);
      });

      await userEvent.click(await screen.findByRole('button', { name: 'Retry' }));

      await waitFor(() => expect(executeRehydrate).toHaveBeenCalledTimes(2));
    });

    it('continues to the dashboard without the restore choice, so it is not sent straight back here', async () => {
      await act(async () => {
        render(<RestoreAppsPage />);
      });

      await userEvent.click(await screen.findByRole('button', { name: 'Continue to dashboard' }));

      await waitFor(() => expect(navigate).toHaveBeenCalledWith('/home', { replace: true }));
      expect(sessionStorage.getItem('ci-hub-registration-drift-choice')).toBeNull();
    });
  });

  /*
   * The Hub restores the device's apps right after pairing, with nobody signed in. The person who signs
   * in next, from any browser, sees what came back and what did not, once, instead of the setup wizard.
   */
  describe('after the Hub restored on its own', () => {
    const summary = {
      completedAt: '2026-10-21T10:45:00.000Z',
      restored: [
        { name: 'Excalidraw', urn: 'excalidraw:ci-marketplace', status: 'running', usesAi: false },
        { name: 'OpenClaw', urn: 'ci-openclaw:ci-marketplace', status: 'running', usesAi: true },
      ],
      notRestored: [
        {
          name: 'Kimai',
          urn: 'kimai:ci-marketplace',
          reason: 'APP_INSTALL_FORM_ERROR_INVALID',
          code: 'failed',
          params: { fields: 'Admin Password' },
        },
      ],
      aiModelChosen: false,
    };

    beforeEach(() => {
      // Signed in from a browser that never chose "Restore existing device".
      sessionStorage.clear();
      getRehydrateStatus.mockResolvedValue(sdkOk({ completed: true, restoreIntent: false, checking: false, noticePending: true, summary }));
    });

    it('shows what was restored and why an app was not, without restoring again', async () => {
      await act(async () => {
        render(<RestoreAppsPage />);
      });

      expect(await screen.findByText('Your apps are back on this Hub')).toBeInTheDocument();
      expect(screen.getByText('Excalidraw')).toBeInTheDocument();
      const notRestored = screen.getByTestId('restore-summary-not-restored');
      expect(notRestored).toHaveTextContent('Kimai');
      expect(notRestored).toHaveTextContent(
        "It needs settings your CI Account doesn't keep: Admin Password. Install it from the App Store to fill them in.",
      );
      expect(executeRehydrate).not.toHaveBeenCalled();
      expect(navigate).not.toHaveBeenCalled();
    });

    // Store apps and custom apps on This machine only or Private VPN never reach the Portal, so the lists above can't name them (#2553).
    it('says which apps a reinstall does not bring back', async () => {
      await act(async () => {
        render(<RestoreAppsPage />);
      });

      expect(await screen.findByTestId('restore-summary-local-apps')).toHaveTextContent(
        "Your CI Account doesn't keep App Store apps or custom apps on This machine only or Private VPN, so pairing again can't bring them back.",
      );
    });

    it('does not call an app restored when its install failed after the restore queued it', async () => {
      const failedEverywhere = {
        ...summary,
        restored: summary.restored.map((app) => ({ ...app, status: 'install_failed' })),
      };
      getRehydrateStatus.mockResolvedValue(
        sdkOk({ completed: true, restoreIntent: false, checking: false, noticePending: true, summary: failedEverywhere }),
      );

      await act(async () => {
        render(<RestoreAppsPage />);
      });

      expect(await screen.findByText('Your apps could not be restored')).toBeInTheDocument();
      const notRestored = screen.getByTestId('restore-summary-not-restored');
      expect(notRestored).toHaveTextContent('Excalidraw');
      expect(notRestored).toHaveTextContent('Its install failed after the restore started it.');
      // OpenClaw is not running on any model, so the note about its model would be wrong.
      expect(screen.queryByText(/No AI model is chosen on this Hub yet/)).not.toBeInTheDocument();
    });

    it('records that the restore was seen, then opens the Hub', async () => {
      await act(async () => {
        render(<RestoreAppsPage />);
      });

      await userEvent.click(await screen.findByTestId('restore-summary-continue'));

      await waitFor(() => expect(navigate).toHaveBeenCalledWith('/home', { replace: true }));
      expect(acknowledgeRestore).toHaveBeenCalled();
    });

    it('still lets the person leave when the Hub cannot record that the restore was seen', async () => {
      acknowledgeRestore.mockResolvedValue(sdkFail(500));

      await act(async () => {
        render(<RestoreAppsPage />);
      });

      await userEvent.click(await screen.findByTestId('restore-summary-continue'));

      await waitFor(() => expect(navigate).toHaveBeenCalledWith('/home', { replace: true }));
      // Named by the restore it saw, so the next pairing's restore is still shown in this tab.
      expect(sessionStorage.getItem('ci-hub-restore-notice-seen')).toBe(summary.completedAt);
    });

    it('opens the App Store page of an app that was not restored, where its settings can be filled in', async () => {
      await act(async () => {
        render(<RestoreAppsPage />);
      });

      await userEvent.click(await screen.findByRole('button', { name: 'Open in App Store' }));

      await waitFor(() => expect(navigate).toHaveBeenCalledWith('/store/ci-marketplace/kimai', { replace: true }));
      expect(acknowledgeRestore).toHaveBeenCalled();
    });

    it("says restored AI apps use the setup wizard's default until a model is chosen", async () => {
      await act(async () => {
        render(<RestoreAppsPage />);
      });

      expect(
        await screen.findByText(
          'No AI model is chosen on this Hub yet, so OpenClaw uses the model the setup wizard marks Default for this computer.',
        ),
      ).toBeInTheDocument();
      await userEvent.click(screen.getByRole('button', { name: 'Choose a model' }));
      await waitFor(() => expect(navigate).toHaveBeenCalledWith('/settings?tab=ai', { replace: true }));
    });

    it('shows the summary once a restore it joined has finished', async () => {
      const underWay = sdkOk({ completed: false, restoreIntent: true, checking: false, noticePending: true });
      // Asked by the page's gate, then by the page.
      getRehydrateStatus
        .mockResolvedValueOnce(underWay)
        .mockResolvedValueOnce(underWay)
        .mockResolvedValue(sdkOk({ completed: true, restoreIntent: true, checking: false, noticePending: true, summary }));
      executeRehydrate.mockResolvedValue(
        sdkOk({
          success: true,
          message: 'Queued 2 install(s) and 0 start(s) from Portal',
          plan: { portalAppCount: 3, items: [] },
          queued: ['excalidraw:ci-marketplace'],
          started: [],
          skipped: [],
        }),
      );

      await act(async () => {
        render(<RestoreAppsPage />);
      });

      expect(await screen.findByText('Your apps are back on this Hub')).toBeInTheDocument();
      expect(executeRehydrate).toHaveBeenCalledTimes(1);
      expect(navigate).not.toHaveBeenCalled();
    });
  });

  describe('right after pairing, while the Hub asks which apps the device had', () => {
    beforeEach(() => {
      sessionStorage.clear();
      vi.useFakeTimers({ shouldAdvanceTime: true });
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it('waits for the answer, then restores', async () => {
      getRehydrateStatus
        .mockResolvedValueOnce(sdkOk({ completed: false, restoreIntent: false, checking: true, noticePending: false }))
        .mockResolvedValueOnce(sdkOk({ completed: false, restoreIntent: false, checking: true, noticePending: false }))
        .mockResolvedValue(sdkOk({ completed: false, restoreIntent: true, checking: false, noticePending: true }));
      executeRehydrate.mockResolvedValue(
        sdkOk({
          success: true,
          message: 'Queued 1 install(s)',
          plan: { portalAppCount: 1, items: [] },
          queued: ['excalidraw:ci-marketplace'],
          started: [],
          skipped: [],
        }),
      );

      await act(async () => {
        render(<RestoreAppsPage />);
      });

      expect(await screen.findByText('Looking for your apps')).toBeInTheDocument();
      expect(executeRehydrate).not.toHaveBeenCalled();

      await act(async () => {
        await vi.advanceTimersByTimeAsync(2_100);
      });

      await waitFor(() => expect(executeRehydrate).toHaveBeenCalledWith({ body: { source: 'restore' } }));
    });

    it('goes on to the Hub and its setup when there is nothing to restore', async () => {
      getRehydrateStatus
        .mockResolvedValueOnce(sdkOk({ completed: false, restoreIntent: false, checking: true, noticePending: false }))
        .mockResolvedValueOnce(sdkOk({ completed: false, restoreIntent: false, checking: true, noticePending: false }))
        .mockResolvedValue(sdkOk({ completed: false, restoreIntent: false, checking: false, noticePending: false }));

      await act(async () => {
        render(<RestoreAppsPage />);
      });

      await act(async () => {
        await vi.advanceTimersByTimeAsync(2_100);
      });

      await waitFor(() => expect(navigate).toHaveBeenCalledWith('/home', { replace: true }));
      expect(executeRehydrate).not.toHaveBeenCalled();
    });

    it('offers to go on to setup when the answer is slow', async () => {
      // Kept, the choice sent this tab from Home back to this page once setup was done.
      sessionStorage.setItem('ci-hub-registration-drift-choice', 'restore');
      getRehydrateStatus.mockResolvedValue(sdkOk({ completed: false, restoreIntent: false, checking: true, noticePending: false }));

      await act(async () => {
        render(<RestoreAppsPage />);
      });

      await act(async () => {
        await vi.advanceTimersByTimeAsync(22_100);
      });

      await userEvent.click(await screen.findByRole('button', { name: 'Continue to setup' }));
      expect(navigate).toHaveBeenCalledWith('/onboarding', { replace: true });
      expect(sessionStorage.getItem('ci-hub-registration-drift-choice')).toBeNull();
    });
  });

  /*
   * A pairing right after a factory reset meets the app catalog download the reset started. The Hub's
   * own restore waits a minute for it and gives up for that pass. The Hub tries again at its next pass,
   * as itself. The page read the pass that gave up as a failed restore and kept saying so while the Hub
   * restored the apps.
   */
  describe('while the app catalog is still downloading', () => {
    const FAILED = 'App restore failed. You can retry from the app store or Settings.';
    const stillDownloading = sdkOk(
      {
        success: false,
        code: 'CATALOG_DOWNLOADING',
        message: 'CI Portal lists 1 app(s) for this device, but the app catalog is still downloading, so they cannot be restored yet',
      },
      201,
    );
    const summary = {
      completedAt: '2026-12-08T10:45:00.000Z',
      restored: [{ name: 'CyberChef', urn: 'cyberchef:ci-marketplace', status: 'running', usesAi: false }],
      notRestored: [],
      aiModelChosen: false,
    };
    const hubRun = { completedAt: summary.completedAt, queuedUrns: ['cyberchef:ci-marketplace'], startedUrns: [], skipped: [] };
    const answeredFromHubRun = sdkOk({
      success: true,
      message: 'Rehydration already completed for this registration epoch',
      alreadyCompleted: true,
      plan: { portalAppCount: 1, items: [] },
      queued: ['cyberchef:ci-marketplace'],
      started: [],
      skipped: [],
    });

    /** The Hub's restore after pairing has finished and is on record. */
    let hubFinished: boolean;
    /** The person may manage the Hub, so the finished restore's summary is theirs to see. */
    let manages: boolean;

    const passTime = async (ms: number) => {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(ms);
      });
    };

    beforeEach(() => {
      sessionStorage.clear();
      vi.useFakeTimers({ shouldAdvanceTime: true });
      hubFinished = false;
      manages = true;
      // Asked by the page's gate, then by the page.
      getRehydrateStatus.mockImplementation(async () =>
        hubFinished
          ? sdkOk({ completed: true, restoreIntent: true, checking: false, noticePending: manages, state: hubRun, ...(manages ? { summary } : {}) })
          : sdkOk({ completed: false, restoreIntent: true, checking: false, noticePending: manages }),
      );
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    /*
     * The Hub runs its next pass as itself. A restore asked for from here in the meantime started first
     * and installed as this person, who may not be allowed to install every app.
     */
    it('waits for the Hub to restore the apps itself, asking for no restore of its own, then shows them', async () => {
      executeRehydrate.mockResolvedValue(stillDownloading);
      const { toast } = await import('sonner');

      await act(async () => {
        render(<RestoreAppsPage />);
      });

      expect(await screen.findByText(WAITING_FOR_CATALOG)).toBeInTheDocument();
      expect(screen.queryByText(FAILED)).not.toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument();

      const readsBefore = getRehydrateStatus.mock.calls.length;
      await passTime(10_000);
      expect(getRehydrateStatus.mock.calls.length).toBeGreaterThan(readsBefore + 2);
      expect(executeRehydrate).toHaveBeenCalledTimes(1);
      expect(screen.getByText(WAITING_FOR_CATALOG)).toBeInTheDocument();

      hubFinished = true;
      await passTime(2_100);

      expect(await screen.findByText('Your apps are back on this Hub')).toBeInTheDocument();
      expect(executeRehydrate).toHaveBeenCalledTimes(1);
      expect(toast.error).not.toHaveBeenCalled();
      expect(navigate).not.toHaveBeenCalled();
    });

    // Someone who does not manage the Hub gets no summary. The request answers from the Hub's run.
    it('asks once for the restore the Hub finished when no summary is shown here, then goes on to the Hub', async () => {
      manages = false;
      executeRehydrate.mockResolvedValueOnce(stillDownloading).mockResolvedValue(answeredFromHubRun);

      await act(async () => {
        render(<RestoreAppsPage />);
      });
      expect(await screen.findByText(WAITING_FOR_CATALOG)).toBeInTheDocument();

      await passTime(6_000);
      expect(executeRehydrate).toHaveBeenCalledTimes(1);

      hubFinished = true;
      await passTime(2_100);

      await waitFor(() => expect(navigate).toHaveBeenCalledWith('/home', { replace: true }));
      expect(executeRehydrate).toHaveBeenCalledTimes(2);
    });

    // Through the tunnel, a gateway answers 524 when the Hub takes more than 100 s.
    it('keeps waiting when a gateway gives up on a request or the connection drops', async () => {
      manages = false;
      executeRehydrate
        .mockResolvedValueOnce(stillDownloading)
        .mockResolvedValueOnce(sdkFail(524))
        .mockResolvedValueOnce({ error: new TypeError('Failed to fetch') })
        .mockResolvedValue(answeredFromHubRun);
      const { toast } = await import('sonner');

      await act(async () => {
        render(<RestoreAppsPage />);
      });
      expect(await screen.findByText(WAITING_FOR_CATALOG)).toBeInTheDocument();

      getRehydrateStatus.mockResolvedValueOnce(sdkFail(502));
      await passTime(2_100);
      expect(screen.getByText(WAITING_FOR_CATALOG)).toBeInTheDocument();

      hubFinished = true;
      await passTime(2_100);
      await waitFor(() => expect(executeRehydrate).toHaveBeenCalledTimes(2));
      expect(screen.getByText(WAITING_FOR_CATALOG)).toBeInTheDocument();

      await passTime(2_100);
      await waitFor(() => expect(executeRehydrate).toHaveBeenCalledTimes(3));
      expect(screen.getByText(WAITING_FOR_CATALOG)).toBeInTheDocument();

      await passTime(2_100);
      await waitFor(() => expect(navigate).toHaveBeenCalledWith('/home', { replace: true }));
      expect(screen.queryByText(FAILED)).not.toBeInTheDocument();
      expect(toast.error).not.toHaveBeenCalled();
    });

    it('stops waiting and shows the failure when the restore it then asks for fails for another reason', async () => {
      manages = false;
      executeRehydrate.mockResolvedValueOnce(stillDownloading).mockResolvedValue(sdkFail(500));

      await act(async () => {
        render(<RestoreAppsPage />);
      });
      expect(await screen.findByText(WAITING_FOR_CATALOG)).toBeInTheDocument();

      hubFinished = true;
      await passTime(2_100);

      expect(await screen.findByText(FAILED)).toBeInTheDocument();
      expect(screen.queryByText(WAITING_FOR_CATALOG)).not.toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument();

      await passTime(10_000);
      expect(executeRehydrate).toHaveBeenCalledTimes(2);
      expect(navigate).not.toHaveBeenCalled();
    });

    // A finished restore on record sends a failure to finish it on to the Hub, as it did before the wait.
    it('goes on to the Hub when finishing a restore on record fails after the wait', async () => {
      sessionStorage.setItem('ci-hub-registration-drift-choice', 'restore');
      // `cihub register` pairs again without a reset, so the last pairing's record is still there.
      const earlierRun = { ...hubRun, completedAt: '2026-11-30T09:00:00.000Z' };
      getRehydrateStatus.mockImplementation(async () =>
        sdkOk({ completed: true, restoreIntent: true, checking: false, noticePending: false, state: hubFinished ? hubRun : earlierRun }),
      );
      executeRehydrate.mockResolvedValueOnce(stillDownloading).mockResolvedValue(sdkFail(500));
      const { toast } = await import('sonner');

      await act(async () => {
        render(<RestoreAppsPage />);
      });
      expect(await screen.findByText(WAITING_FOR_CATALOG)).toBeInTheDocument();

      // The earlier pairing's record is not the restore it waits for.
      await passTime(6_000);
      expect(executeRehydrate).toHaveBeenCalledTimes(1);
      expect(navigate).not.toHaveBeenCalled();

      hubFinished = true;
      await passTime(2_100);

      await waitFor(() => expect(navigate).toHaveBeenCalledWith('/home', { replace: true }));
      expect(executeRehydrate).toHaveBeenCalledTimes(2);
      expect(screen.queryByText(FAILED)).not.toBeInTheDocument();
      expect(toast.error).not.toHaveBeenCalled();
    });

    // A download on a slow link can take minutes. With no button the page held the person until it ended.
    it('offers to go on to the Hub while it waits, then reads and asks nothing more once the person has gone', async () => {
      executeRehydrate.mockResolvedValue(stillDownloading);

      await act(async () => {
        render(<RestoreAppsPage />);
      });
      expect(await screen.findByText(WAITING_FOR_CATALOG)).toBeInTheDocument();

      await userEvent.click(screen.getByRole('button', { name: 'Continue to dashboard' }));
      await waitFor(() => expect(navigate).toHaveBeenCalledWith('/home', { replace: true }));
      expect(acknowledgeRestore).toHaveBeenCalled();

      const reads = getRehydrateStatus.mock.calls.length;
      hubFinished = true;
      await passTime(10_000);
      expect(getRehydrateStatus).toHaveBeenCalledTimes(reads);
      expect(executeRehydrate).toHaveBeenCalledTimes(1);
      expect(navigate).toHaveBeenCalledTimes(1);
    });

    it('does not ask again while the Hub still answers its last request', async () => {
      manages = false;
      let answerHeld: (value: unknown) => void = () => undefined;
      executeRehydrate
        .mockResolvedValueOnce(stillDownloading)
        .mockImplementationOnce(() => new Promise((resolve) => (answerHeld = resolve)))
        .mockResolvedValue(answeredFromHubRun);

      await act(async () => {
        render(<RestoreAppsPage />);
      });
      expect(await screen.findByText(WAITING_FOR_CATALOG)).toBeInTheDocument();

      hubFinished = true;
      await passTime(2_100);
      await waitFor(() => expect(executeRehydrate).toHaveBeenCalledTimes(2));

      await passTime(10_000);
      expect(executeRehydrate).toHaveBeenCalledTimes(2);

      await act(async () => {
        answerHeld(answeredFromHubRun);
      });
      await waitFor(() => expect(navigate).toHaveBeenCalledWith('/home', { replace: true }));
      expect(executeRehydrate).toHaveBeenCalledTimes(2);
      expect(navigate).toHaveBeenCalledTimes(1);
    });
  });
});
