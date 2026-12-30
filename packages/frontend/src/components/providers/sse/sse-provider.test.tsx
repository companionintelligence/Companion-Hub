import { render, renderHook, screen, userEvent } from '@/tests/test-utils';
import { appContextQueryKey, getUpdateBlocksQueryKey } from '@/api-client/@tanstack/react-query.gen';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { MemoryRouter, useLocation, useNavigate } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { isStackUpdatePending, markStackUpdatePending, subscribeStackUpdate } from '@/lib/desktop-stack-session';
import { setUpdatePhase, useUpdatePhase } from '@/modules/app/helpers/use-update-phase';
import type { AppUrn } from '@ci-hub/common/types';
import { SSEProvider } from './sse-provider';

const { appNameCache } = vi.hoisted(() => ({ appNameCache: { dropped: false } }));

const { mockUseSSE, mockHandleAppSseEvent, mockInvalidateAppRecords, mockToastWarning, mockToastError, mockToastDismiss, mockToastSuccess } =
  vi.hoisted(() => ({
    mockUseSSE: vi.fn(),
    mockHandleAppSseEvent: vi.fn(),
    mockInvalidateAppRecords: vi.fn(),
    mockToastWarning: vi.fn(),
    mockToastError: vi.fn(),
    mockToastDismiss: vi.fn(),
    mockToastSuccess: vi.fn(),
  }));

vi.mock('@/lib/hooks/use-sse', () => ({
  useSSE: (...args: unknown[]) => mockUseSSE(...args),
}));

vi.mock('@/modules/app/helpers/app-sse-cache', () => ({
  handleAppSseEvent: (...args: unknown[]) => mockHandleAppSseEvent(...args),
  invalidateAppRecords: (...args: unknown[]) => mockInvalidateAppRecords(...args),
  // The page's name for the app, as the cache would give it, until an event has taken it out.
  cachedAppName: (_queryClient: unknown, appUrn: string, fallback: string) =>
    appUrn === 'uptime-kuma:ci-marketplace' && !appNameCache.dropped ? 'Uptime Kuma' : fallback,
}));

vi.mock('sonner', () => ({
  toast: {
    error: (...args: unknown[]) => mockToastError(...args),
    success: (...args: unknown[]) => mockToastSuccess(...args),
    warning: (...args: unknown[]) => mockToastWarning(...args),
    dismiss: (...args: unknown[]) => mockToastDismiss(...args),
  },
}));

/** The options an app failure's toast is raised with: its id, and what tells the provider the toast has closed. */
const failureToast = (id: string) => ({ id, onAutoClose: expect.any(Function), onDismiss: expect.any(Function) });

describe('SSEProvider', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    appNameCache.dropped = false;
  });

  it('links install failure to the logs tab', async () => {
    let onEvent: ((data: unknown) => void) | undefined;
    mockUseSSE.mockImplementation((config: { onEvent: (data: unknown) => void }) => {
      onEvent = config.onEvent;
    });

    const queryClient = new QueryClient();

    render(
      <QueryClientProvider client={queryClient}>
        <MemoryRouter>
          <SSEProvider>
            <div>child</div>
          </SSEProvider>
        </MemoryRouter>
      </QueryClientProvider>,
    );

    act(() => {
      onEvent?.({ event: 'install_error', appUrn: 'excalidraw:community' });
    });

    expect(mockToastError).toHaveBeenCalledTimes(1);

    const toastMessage = mockToastError.mock.calls[0]?.[0] as ReactNode;

    render(<MemoryRouter>{toastMessage}</MemoryRouter>);

    const logsLink = screen.getByRole('link', { name: 'see logs' });

    expect(logsLink).toHaveAttribute('href', '/settings?tab=logs');
    expect(logsLink.parentElement).toHaveTextContent('Failed to install app excalidraw, see logs for more details');

    await userEvent.click(logsLink);

    // The toast's id is the app's and the failed command's; the "see logs" link closes the toast by it.
    expect(mockToastError.mock.calls[0]?.[1]).toEqual(failureToast('app-failure:excalidraw:community:install_error'));
    expect(mockToastDismiss).toHaveBeenCalledWith('app-failure:excalidraw:community:install_error');
  });

  it.each([
    ['start_error', 'kvm_missing', 'This app needs hardware virtualization (KVM). It is not available on this machine.'],
    ['install_error', 'kvm_missing', 'This app needs hardware virtualization (KVM). It is not available on this machine.'],
    ['restart_error', 'kvm_missing', 'This app needs hardware virtualization (KVM). It is not available on this machine.'],
    ['start_error', 'kata_runtime_missing', "This app needs the Kata container runtime. It isn't set up in Docker on this machine."],
    ['install_error', 'kata_runtime_missing', "This app needs the Kata container runtime. It isn't set up in Docker on this machine."],
    ['restart_error', 'kata_runtime_missing', "This app needs the Kata container runtime. It isn't set up in Docker on this machine."],
  ])('%s with %s says what the machine lacks', (event, errorCode, message) => {
    let onEvent: ((data: unknown) => void) | undefined;
    mockUseSSE.mockImplementation((config: { onEvent: (data: unknown) => void }) => {
      onEvent = config.onEvent;
    });

    render(
      <QueryClientProvider client={new QueryClient()}>
        <MemoryRouter>
          <SSEProvider>
            <div>child</div>
          </SSEProvider>
        </MemoryRouter>
      </QueryClientProvider>,
    );

    act(() => {
      onEvent?.({ event, appUrn: 'kata-test:_user', errorCode });
    });

    expect(mockToastError).toHaveBeenCalledExactlyOnceWith(message, failureToast(`app-failure:kata-test:_user:${errorCode}`));
  });

  // CI-Hub#2376: only an install named these. A start or restart refused for them said "see logs".
  describe.each(['install_error', 'start_error', 'restart_error'])('%s refused by a check the Hub can name', (event) => {
    const renderProvider = () => {
      let onEvent: ((data: unknown) => void) | undefined;
      mockUseSSE.mockImplementation((config: { onEvent: (data: unknown) => void }) => {
        onEvent = config.onEvent;
      });
      render(
        <QueryClientProvider client={new QueryClient()}>
          <MemoryRouter>
            <SSEProvider>
              <div>child</div>
            </SSEProvider>
          </MemoryRouter>
        </QueryClientProvider>,
      );
      return (data: Record<string, unknown>) => act(() => onEvent?.({ event, appUrn: 'comfyui:ci-marketplace', ...data }));
    };

    it('says the app needs ROCm and links to where it is set up', async () => {
      const send = renderProvider();

      send({ errorCode: 'rocm_kfd_missing', settingsPath: '/settings?tab=ai&section=rocm' });

      expect(mockToastError).toHaveBeenCalledTimes(1);
      render(<MemoryRouter>{mockToastError.mock.calls[0]?.[0] as ReactNode}</MemoryRouter>);
      const settingsLink = screen.getByRole('link', { name: 'AI Settings' });
      expect(settingsLink).toHaveAttribute('href', '/settings?tab=ai&section=rocm');
      expect(settingsLink.parentElement).toHaveTextContent('comfyui needs AMD ROCm.');
      expect(screen.queryByRole('link', { name: 'see logs' })).toBeNull();

      await userEvent.click(settingsLink);
      expect(mockToastDismiss).toHaveBeenCalledWith('app-failure:comfyui:ci-marketplace:rocm_kfd_missing');
    });

    it('falls back to the ROCm settings section when the event names no path', () => {
      const send = renderProvider();

      send({ errorCode: 'rocm_kfd_missing' });

      render(<MemoryRouter>{mockToastError.mock.calls[0]?.[0] as ReactNode}</MemoryRouter>);
      expect(screen.getByRole('link', { name: 'AI Settings' })).toHaveAttribute('href', '/settings?tab=ai&section=rocm');
    });

    it('names a Docker network range conflict', () => {
      const send = renderProvider();

      send({ errorCode: 'network_overlap' });

      expect(mockToastError).toHaveBeenCalledExactlyOnceWith(
        'comfyui hit a Docker network range conflict. Retry install or start. Hub will pick a fresh internal network.',
        failureToast('app-failure:comfyui:ci-marketplace:network_overlap'),
      );
    });

    it('says the app keeps a folder inside another it can write to and what to do', () => {
      const send = renderProvider();

      send({ errorCode: 'nested_bind_mounts' });

      expect(mockToastError).toHaveBeenCalledExactlyOnceWith(
        "comfyui can't start: it keeps one of its folders inside another folder it can write to. Update the app, or give each folder a place of its own if you added it yourself.",
        { duration: 10000, ...failureToast('app-failure:comfyui:ci-marketplace:nested_bind_mounts') },
      );
    });

    it('says Docker Hub is limiting downloads, that nothing is broken and to wait', () => {
      const send = renderProvider();

      send({ errorCode: 'docker_hub_rate_limited' });

      expect(mockToastError).toHaveBeenCalledExactlyOnceWith(
        "comfyui couldn't be downloaded. Docker Hub is limiting downloads from this network right now. Nothing is wrong with the app or your Hub. Wait a while, then try again.",
        { duration: 10000, ...failureToast('app-failure:comfyui:ci-marketplace:docker_hub_rate_limited') },
      );
    });
  });

  // The Hub retries an app it couldn't start (a restart after an inference change, a proxy refresh), and each
  // refusal used to raise its own toast: three copies of the same message stacked up.
  describe('a failure that comes back while its toast is up', () => {
    const renderProvider = () => {
      let onEvent: ((data: unknown) => void) | undefined;
      mockUseSSE.mockImplementation((config: { onEvent: (data: unknown) => void }) => {
        onEvent = config.onEvent;
      });
      render(
        <QueryClientProvider client={new QueryClient()}>
          <MemoryRouter>
            <SSEProvider>
              <div>child</div>
            </SSEProvider>
          </MemoryRouter>
        </QueryClientProvider>,
      );
      return (data: Record<string, unknown>) => act(() => onEvent?.(data));
    };
    const toastIds = () => mockToastError.mock.calls.map((call) => (call[1] as { id?: string } | undefined)?.id);

    it('takes the place of the same refusal, whichever command ran into it', () => {
      const send = renderProvider();

      send({ event: 'start_error', appUrn: 'ci-memory:ci-marketplace', errorCode: 'nested_bind_mounts' });
      send({ event: 'restart_error', appUrn: 'ci-memory:ci-marketplace', errorCode: 'nested_bind_mounts' });
      send({ event: 'restart_error', appUrn: 'ci-memory:ci-marketplace', errorCode: 'nested_bind_mounts' });

      expect(toastIds()).toEqual([
        'app-failure:ci-memory:ci-marketplace:nested_bind_mounts',
        'app-failure:ci-memory:ci-marketplace:nested_bind_mounts',
        'app-failure:ci-memory:ci-marketplace:nested_bind_mounts',
      ]);
    });

    it('takes the place of the same command failing again', () => {
      const send = renderProvider();
      const serviceFailure = { kind: 'restarting', service: 'api', exitCode: 1, logLine: 'boom' };

      send({ event: 'restart_error', appUrn: 'excalidraw:community' });
      send({ event: 'restart_error', appUrn: 'excalidraw:community', serviceFailure });

      expect(toastIds()).toEqual(['app-failure:excalidraw:community:restart_error', 'app-failure:excalidraw:community:restart_error']);
    });

    it("keeps another app's failure, and a different failure of the same app, in toasts of their own", () => {
      const send = renderProvider();

      send({ event: 'start_error', appUrn: 'ci-memory:ci-marketplace', errorCode: 'nested_bind_mounts' });
      send({ event: 'start_error', appUrn: 'comfyui:ci-marketplace', errorCode: 'nested_bind_mounts' });
      send({ event: 'start_error', appUrn: 'ci-memory:ci-marketplace', errorCode: 'network_overlap' });
      send({ event: 'stop_error', appUrn: 'ci-memory:ci-marketplace' });

      expect(toastIds()).toEqual([
        'app-failure:ci-memory:ci-marketplace:nested_bind_mounts',
        'app-failure:comfyui:ci-marketplace:nested_bind_mounts',
        'app-failure:ci-memory:ci-marketplace:network_overlap',
        'app-failure:ci-memory:ci-marketplace:stop_error',
      ]);
    });

    // Sonner folds an update into a toast that is closing and then drops both, so a failure that came back just as its
    // toast timed out, or just after "see logs" closed it, showed nothing.
    it('gets a toast of its own once the last one has closed', () => {
      const send = renderProvider();
      const failure = { event: 'restart_error', appUrn: 'excalidraw:community', errorCode: 'nested_bind_mounts' };

      send(failure);
      const [, first] = mockToastError.mock.calls[0] as [unknown, { onAutoClose: () => void }];
      first.onAutoClose();
      send(failure);
      send(failure);

      expect(toastIds()).toEqual([
        'app-failure:excalidraw:community:nested_bind_mounts',
        'app-failure:excalidraw:community:nested_bind_mounts:1',
        'app-failure:excalidraw:community:nested_bind_mounts:1',
      ]);
    });

    it('gets a toast of its own once "see logs" has closed the last one', async () => {
      const send = renderProvider();

      send({ event: 'start_error', appUrn: 'excalidraw:community' });
      const [message] = mockToastError.mock.calls[0] as [ReactNode];
      render(<MemoryRouter>{message}</MemoryRouter>);
      await userEvent.click(screen.getByRole('link', { name: 'see logs' }));
      send({ event: 'start_error', appUrn: 'excalidraw:community' });

      expect(mockToastDismiss).toHaveBeenCalledWith('app-failure:excalidraw:community:start_error');
      expect(toastIds()).toEqual(['app-failure:excalidraw:community:start_error', 'app-failure:excalidraw:community:start_error:1']);
    });
  });

  it('says an update was refused for a new version whose folders nest and that the installed one is unchanged', () => {
    let onEvent: ((data: unknown) => void) | undefined;
    mockUseSSE.mockImplementation((config: { onEvent: (data: unknown) => void }) => {
      onEvent = config.onEvent;
    });
    render(
      <QueryClientProvider client={new QueryClient()}>
        <MemoryRouter>
          <SSEProvider>
            <div>child</div>
          </SSEProvider>
        </MemoryRouter>
      </QueryClientProvider>,
    );

    act(() => onEvent?.({ event: 'update_error', appUrn: 'comfyui:ci-marketplace', errorCode: 'nested_bind_mounts_update' }));

    expect(mockToastError).toHaveBeenCalledExactlyOnceWith(
      "comfyui wasn't updated: its new version keeps one of its folders inside another folder it can write to. The installed version is unchanged.",
      { duration: 10000, ...failureToast('app-failure:comfyui:ci-marketplace:nested_bind_mounts_update') },
    );
  });

  it('says Docker Hub is limiting downloads when that is why an update failed', () => {
    let onEvent: ((data: unknown) => void) | undefined;
    mockUseSSE.mockImplementation((config: { onEvent: (data: unknown) => void }) => {
      onEvent = config.onEvent;
    });
    render(
      <QueryClientProvider client={new QueryClient()}>
        <MemoryRouter>
          <SSEProvider>
            <div>child</div>
          </SSEProvider>
        </MemoryRouter>
      </QueryClientProvider>,
    );

    act(() => onEvent?.({ event: 'update_error', appUrn: 'comfyui:ci-marketplace', errorCode: 'docker_hub_rate_limited' }));

    expect(mockToastError).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('Docker Hub is limiting downloads from this network right now.'), {
      duration: 10000,
      ...failureToast('app-failure:comfyui:ci-marketplace:docker_hub_rate_limited'),
    });
  });

  it("doesn't say the installed version is unchanged when the refusal came after it was taken down", () => {
    let onEvent: ((data: unknown) => void) | undefined;
    mockUseSSE.mockImplementation((config: { onEvent: (data: unknown) => void }) => {
      onEvent = config.onEvent;
    });
    render(
      <QueryClientProvider client={new QueryClient()}>
        <MemoryRouter>
          <SSEProvider>
            <div>child</div>
          </SSEProvider>
        </MemoryRouter>
      </QueryClientProvider>,
    );

    // The new version's start (or the rollback's) refused by the mount check: the app may be stopped.
    act(() => onEvent?.({ event: 'update_error', appUrn: 'comfyui:ci-marketplace', appStatus: 'stopped', errorCode: 'nested_bind_mounts' }));

    expect(mockToastError).toHaveBeenCalledTimes(1);
    render(<MemoryRouter>{mockToastError.mock.calls[0]?.[0] as ReactNode}</MemoryRouter>);
    expect(screen.getByRole('link', { name: 'see logs' })).toBeInTheDocument();
  });

  it('links app operation failures to the logs tab via "see logs"', async () => {
    let onEvent: ((data: unknown) => void) | undefined;
    mockUseSSE.mockImplementation((config: { onEvent: (data: unknown) => void }) => {
      onEvent = config.onEvent;
    });

    const queryClient = new QueryClient();

    render(
      <QueryClientProvider client={queryClient}>
        <MemoryRouter>
          <SSEProvider>
            <div>child</div>
          </SSEProvider>
        </MemoryRouter>
      </QueryClientProvider>,
    );

    act(() => {
      onEvent?.({ event: 'start_error', appUrn: 'excalidraw:community' });
    });

    expect(mockToastError).toHaveBeenCalledTimes(1);

    const toastMessage = mockToastError.mock.calls[0]?.[0] as ReactNode;

    render(<MemoryRouter>{toastMessage}</MemoryRouter>);

    const logsLink = screen.getByRole('link', { name: 'see logs' });

    expect(logsLink).toHaveAttribute('href', '/settings?tab=logs');
    expect(logsLink.parentElement).toHaveTextContent('Failed to start app excalidraw, see logs for more details');

    await userEvent.click(logsLink);

    expect(mockToastDismiss).toHaveBeenCalledWith('app-failure:excalidraw:community:start_error');
  });

  it.each([
    ['start_error', 'excalidraw did not start: summary-service keeps restarting (exit 126): permission denied'],
    ['restart_error', 'excalidraw did not restart: summary-service keeps restarting (exit 126): permission denied'],
    ['install_error', 'excalidraw did not install: summary-service keeps restarting (exit 126): permission denied'],
  ])('names the failing service and the reason in the %s toast', (event, text) => {
    let onEvent: ((data: unknown) => void) | undefined;
    mockUseSSE.mockImplementation((config: { onEvent: (data: unknown) => void }) => {
      onEvent = config.onEvent;
    });
    render(
      <QueryClientProvider client={new QueryClient()}>
        <MemoryRouter>
          <SSEProvider>
            <div>child</div>
          </SSEProvider>
        </MemoryRouter>
      </QueryClientProvider>,
    );

    act(() => {
      onEvent?.({
        event,
        appUrn: 'excalidraw:community',
        serviceFailure: { kind: 'restarting', service: 'summary-service', exitCode: 126, logLine: 'permission denied' },
      });
    });

    expect(mockToastError).toHaveBeenCalledTimes(1);
    expect(mockToastError).toHaveBeenCalledWith(text, { duration: 10000, ...failureToast(`app-failure:excalidraw:community:${event}`) });
  });

  const renderProvider = () => {
    let onEvent: ((data: unknown) => void) | undefined;
    mockUseSSE.mockImplementation((config: { onEvent: (data: unknown) => void }) => {
      onEvent = config.onEvent;
    });
    render(
      <QueryClientProvider client={new QueryClient()}>
        <MemoryRouter>
          <SSEProvider>
            <div>child</div>
          </SSEProvider>
        </MemoryRouter>
      </QueryClientProvider>,
    );
    return () => onEvent;
  };

  it('warns (not a plain success) when uninstall_success carries a warningCode (#907)', () => {
    const getOnEvent = renderProvider();

    act(() => {
      getOnEvent()?.({ event: 'uninstall_success', appUrn: 'excalidraw:community', warningCode: 'APP_UNINSTALL_PARTIAL_REMNANT' });
    });

    expect(mockToastSuccess).not.toHaveBeenCalled();
    expect(mockToastWarning).toHaveBeenCalledTimes(1);
    expect(mockToastWarning).toHaveBeenCalledWith(expect.stringContaining('could not be fully removed'), expect.anything());
  });

  describe('a success that moved the app off a busy port', () => {
    const movedHostPort = { from: 10000, to: 10001 };

    it.each(['start_success', 'restart_success', 'install_success'])('%s says where the app is now, in place of the success toast', (event) => {
      const getOnEvent = renderProvider();

      act(() => {
        getOnEvent()?.({ event, appUrn: 'excalidraw:community', movedHostPort });
      });

      expect(mockToastSuccess).not.toHaveBeenCalled();
      expect(mockToastWarning).toHaveBeenCalledTimes(1);
      expect(mockToastWarning).toHaveBeenCalledWith(
        'excalidraw is now on port 10001 because another program is using port 10000. Update any bookmarks or clients that use the old port.',
        { duration: 20000 },
      );
    });

    it.each(['start_error', 'restart_error', 'install_error'])('%s still says where the app is now, beside the error', (event) => {
      const getOnEvent = renderProvider();

      act(() => {
        getOnEvent()?.({ event, appUrn: 'excalidraw:community', movedHostPort });
      });

      expect(mockToastError).toHaveBeenCalledTimes(1);
      expect(mockToastWarning).toHaveBeenCalledWith(expect.stringMatching(/^excalidraw is now on port 10001 /), expect.anything());
    });

    it.each([
      ['start_error', 'excalidraw did not start: summary-service keeps restarting (exit 126)'],
      ['restart_error', 'excalidraw did not restart: summary-service keeps restarting (exit 126)'],
      ['install_error', 'excalidraw did not install: summary-service keeps restarting (exit 126)'],
    ])('%s names the failing service and still says where the app is now', (event, text) => {
      const getOnEvent = renderProvider();

      act(() => {
        getOnEvent()?.({
          event,
          appUrn: 'excalidraw:community',
          movedHostPort,
          serviceFailure: { kind: 'restarting', service: 'summary-service', exitCode: 126 },
        });
      });

      expect(mockToastError).toHaveBeenCalledExactlyOnceWith(text, { duration: 10000, ...failureToast(`app-failure:excalidraw:community:${event}`) });
      expect(mockToastWarning).toHaveBeenCalledWith(expect.stringMatching(/^excalidraw is now on port 10001 /), expect.anything());
    });

    it('host_port_moved says where the app is now, with no outcome of its own to report', () => {
      const getOnEvent = renderProvider();

      act(() => {
        getOnEvent()?.({ event: 'host_port_moved', appUrn: 'excalidraw:community', movedHostPort });
      });

      expect(mockToastSuccess).not.toHaveBeenCalled();
      expect(mockToastError).not.toHaveBeenCalled();
      expect(mockToastWarning).toHaveBeenCalledWith(expect.stringMatching(/^excalidraw is now on port 10001 /), expect.anything());
    });

    it('names the app as its page does', () => {
      const getOnEvent = renderProvider();

      act(() => {
        getOnEvent()?.({ event: 'start_success', appUrn: 'uptime-kuma:ci-marketplace', movedHostPort });
      });

      expect(mockToastWarning).toHaveBeenCalledWith(expect.stringMatching(/^Uptime Kuma is now on port 10001 /), expect.anything());
    });

    it('names an uninstalled app though the event takes its name out of the cache', () => {
      mockHandleAppSseEvent.mockImplementationOnce(() => {
        appNameCache.dropped = true;
      });
      const getOnEvent = renderProvider();

      act(() => {
        getOnEvent()?.({ event: 'uninstall_success', appUrn: 'uptime-kuma:ci-marketplace' });
      });

      expect(mockToastSuccess).toHaveBeenCalledWith(expect.stringMatching(/Uptime Kuma/));
    });

    it('warns when an update is in but its settings stayed as they were', () => {
      const getOnEvent = renderProvider();

      act(() => {
        getOnEvent()?.({ event: 'update_success', appUrn: 'uptime-kuma:ci-marketplace', warningCode: 'APP_UPDATE_SETTINGS_NOT_REAPPLIED' });
      });

      expect(mockToastSuccess).not.toHaveBeenCalled();
      expect(mockToastWarning).toHaveBeenCalledWith(expect.stringMatching(/^Uptime Kuma updated, but its saved settings/), expect.anything());
    });

    it.each(['start_success', 'restart_success'])('%s says when the app runs an image the Hub could not check for a newer one', (event) => {
      const getOnEvent = renderProvider();

      act(() => {
        getOnEvent()?.({ event, appUrn: 'uptime-kuma:ci-marketplace', warningCode: 'APP_STARTED_WITHOUT_IMAGE_CHECK' });
      });

      expect(mockToastSuccess).not.toHaveBeenCalled();
      expect(mockToastWarning).toHaveBeenCalledWith("Uptime Kuma is running, but your Hub couldn't check for a newer version.", expect.anything());
    });

    it('says both when the app also moved off its port', () => {
      const getOnEvent = renderProvider();

      act(() => {
        getOnEvent()?.({
          event: 'start_success',
          appUrn: 'uptime-kuma:ci-marketplace',
          warningCode: 'APP_STARTED_WITHOUT_IMAGE_CHECK',
          movedHostPort,
        });
      });

      expect(mockToastWarning).toHaveBeenCalledTimes(2);
      expect(mockToastWarning).toHaveBeenCalledWith(expect.stringMatching(/^Uptime Kuma is now on port 10001 /), expect.anything());
    });

    it('names the app the same way in a failed install and its port notice', () => {
      const getOnEvent = renderProvider();

      act(() => {
        getOnEvent()?.({
          event: 'install_error',
          appUrn: 'uptime-kuma:ci-marketplace',
          serviceFailure: { kind: 'exited', service: 'uptime-kuma', exitCode: 137 },
          movedHostPort,
        });
      });

      expect(mockToastError).toHaveBeenCalledWith(expect.stringMatching(/^Uptime Kuma /), expect.anything());
      expect(mockToastWarning).toHaveBeenCalledWith(expect.stringMatching(/^Uptime Kuma is now on port 10001 /), expect.anything());
    });

    it.each([
      ['start_success', 'App excalidraw started successfully'],
      ['restart_success', 'App excalidraw restarted successfully'],
      ['install_success', 'App excalidraw installed successfully'],
    ])('%s with no move stays the plain success toast', (event, text) => {
      const getOnEvent = renderProvider();

      act(() => {
        getOnEvent()?.({ event, appUrn: 'excalidraw:community' });
      });

      expect(mockToastWarning).not.toHaveBeenCalled();
      expect(mockToastSuccess).toHaveBeenCalledWith(text);
    });
  });

  it('warns with the cleanup command when a cancelled install could not remove its data', () => {
    const getOnEvent = renderProvider();

    act(() => {
      getOnEvent()?.({
        event: 'install_cancelled',
        appUrn: 'excalidraw:community',
        appStatus: 'missing',
        warningCode: 'APP_INSTALL_CANCELLED_PARTIAL_REMNANT',
        warningDetail: '/srv/app-data/community/excalidraw',
      });
    });

    expect(mockToastSuccess).not.toHaveBeenCalled();
    expect(mockToastWarning).toHaveBeenCalledTimes(1);
    const [message] = mockToastWarning.mock.calls[0] as [ReactNode];

    render(<MemoryRouter>{message}</MemoryRouter>);
    expect(screen.getByText("sudo rm -rf -- '/srv/app-data/community/excalidraw'")).toBeInTheDocument();
  });

  it('warns without a command when a cancelled install has no path to give', () => {
    const getOnEvent = renderProvider();

    act(() => {
      getOnEvent()?.({
        event: 'install_cancelled',
        appUrn: 'excalidraw:community',
        appStatus: 'missing',
        warningCode: 'APP_INSTALL_CANCELLED_PARTIAL_REMNANT',
      });
    });

    expect(mockToastSuccess).not.toHaveBeenCalled();
    expect(mockToastWarning).toHaveBeenCalledWith(
      'Cancelled installing excalidraw, but some of its files, containers or volumes could not be removed and may remain.',
      {
        duration: 8000,
      },
    );
  });

  it('warns that a cancelled install left its app key valid when the key could not be revoked', () => {
    const getOnEvent = renderProvider();

    act(() => {
      getOnEvent()?.({
        event: 'install_cancelled',
        appUrn: 'excalidraw:community',
        appStatus: 'missing',
        warningCode: 'APP_INSTALL_CANCELLED_KEY_REMAINS',
      });
    });

    expect(mockToastSuccess).not.toHaveBeenCalled();
    expect(mockToastWarning).toHaveBeenCalledWith('Cancelled installing excalidraw, but its app key could not be revoked and may stay valid.', {
      duration: 8000,
    });
  });

  it('warns with the cleanup command when a cancelled install left a disk leftover and its app key', () => {
    const getOnEvent = renderProvider();

    act(() => {
      getOnEvent()?.({
        event: 'install_cancelled',
        appUrn: 'excalidraw:community',
        appStatus: 'missing',
        warningCode: 'APP_INSTALL_CANCELLED_PARTIAL_REMNANT_KEY_REMAINS',
        warningDetail: '/srv/app-data/community/excalidraw',
      });
    });

    expect(mockToastSuccess).not.toHaveBeenCalled();
    expect(mockToastWarning).toHaveBeenCalledTimes(1);
    const [message] = mockToastWarning.mock.calls[0] as [ReactNode];

    const { container } = render(<MemoryRouter>{message}</MemoryRouter>);
    expect(container).toHaveTextContent('its app key could not be revoked and may stay valid');
    expect(screen.getByText("sudo rm -rf -- '/srv/app-data/community/excalidraw'")).toBeInTheDocument();
  });

  it('warns without a command when a cancelled install left a disk leftover and its app key, with no path', () => {
    const getOnEvent = renderProvider();

    act(() => {
      getOnEvent()?.({
        event: 'install_cancelled',
        appUrn: 'excalidraw:community',
        appStatus: 'missing',
        warningCode: 'APP_INSTALL_CANCELLED_PARTIAL_REMNANT_KEY_REMAINS',
      });
    });

    expect(mockToastSuccess).not.toHaveBeenCalled();
    expect(mockToastWarning).toHaveBeenCalledWith(
      'Cancelled installing excalidraw, but some of its files, containers or volumes could not be removed and may remain, and its app key could not be revoked and may stay valid.',
      { duration: 8000 },
    );
  });

  it('says where the data an earlier app of the name left was kept', () => {
    const getOnEvent = renderProvider();

    act(() => {
      getOnEvent()?.({
        event: 'earlier_data_set_aside',
        appUrn: 'excalidraw:community',
        warningDetail: '/srv/app-data/community/.set-aside-excalidraw-1\nDocker volume set-aside_db',
      });
    });

    render(<MemoryRouter>{mockToastWarning.mock.calls[0]?.[0] as ReactNode}</MemoryRouter>);
    expect(screen.getByText('/srv/app-data/community/.set-aside-excalidraw-1, Docker volume set-aside_db')).toBeInTheDocument();
  });

  it('shows the plain success toast when uninstall_success has no warningCode', () => {
    const getOnEvent = renderProvider();

    act(() => {
      getOnEvent()?.({ event: 'uninstall_success', appUrn: 'excalidraw:community' });
    });

    expect(mockToastWarning).not.toHaveBeenCalled();
    expect(mockToastSuccess).toHaveBeenCalledTimes(1);
    expect(mockToastSuccess).toHaveBeenCalledWith(expect.stringContaining('uninstalled successfully'));
  });

  it('shows an actionable manual-cleanup command when uninstall_success carries a warningDetail path (#907)', () => {
    const getOnEvent = renderProvider();

    act(() => {
      getOnEvent()?.({
        event: 'uninstall_success',
        appUrn: 'excalidraw:community',
        warningCode: 'APP_UNINSTALL_PARTIAL_REMNANT',
        warningDetail: '/srv/app-data/community/excalidraw',
      });
    });

    expect(mockToastSuccess).not.toHaveBeenCalled();
    expect(mockToastWarning).toHaveBeenCalledTimes(1);
    const [message] = mockToastWarning.mock.calls[0] as [ReactNode];

    // The toast body must render the exact host path in a runnable, shell-safe command
    // (single-quoted + `--` so a path with spaces/metacharacters can't misfire on paste).
    render(<MemoryRouter>{message}</MemoryRouter>);
    expect(screen.getByText("sudo rm -rf -- '/srv/app-data/community/excalidraw'")).toBeInTheDocument();
  });

  it('puts both folders in the command when an uninstall leaves the data and the user config (#2628)', () => {
    const getOnEvent = renderProvider();

    act(() => {
      getOnEvent()?.({
        event: 'uninstall_success',
        appUrn: 'excalidraw:community',
        warningCode: 'APP_UNINSTALL_PARTIAL_REMNANT',
        warningDetail: "/srv/app-data/community/excalidraw\n/srv/it's here/user-config/community/excalidraw",
      });
    });

    const [message] = mockToastWarning.mock.calls[0] as [ReactNode];
    render(<MemoryRouter>{message}</MemoryRouter>);
    expect(
      screen.getByText("sudo rm -rf -- '/srv/app-data/community/excalidraw' '/srv/it'\\''s here/user-config/community/excalidraw'"),
    ).toBeInTheDocument();
  });

  describe('public_dns_error', () => {
    const firePublicDnsError = (errorCode?: string) => {
      const getOnEvent = renderProvider();
      act(() => {
        getOnEvent()?.({ event: 'public_dns_error', appUrn: 'n8n:ci-marketplace', error: 'n8n-laptop-acme.companionintelligence.com', errorCode });
      });
      expect(mockToastError).toHaveBeenCalledTimes(1);
      return mockToastError.mock.calls[0]?.[0];
    };

    it('names the plan when the Portal refuses an app over the quota', () => {
      const message = firePublicDnsError('subdomain_quota_exceeded');

      expect(message).toBe(
        "n8n can't get a public address: your organization's plan includes no more. Remove another app's public address, or upgrade the plan in the Portal.",
      );
      // Waiting does not help and the domain is fine, so the toast must say neither.
      expect(message).not.toMatch(/retr|clears on its own|domain/i);
    });

    describe('on the iOS build', () => {
      afterEach(() => {
        vi.unstubAllEnvs();
      });

      it('names the plan without the upgrade', () => {
        vi.stubEnv('VITE_HUB_HIDE_PAID_SURFACES', 'true');

        const message = firePublicDnsError('subdomain_quota_exceeded');

        expect(message).toBe("n8n can't get a public address: your organization's plan includes no more. Remove another app's public address.");
      });
    });

    it.each([
      [
        'duplicate_subdomain',
        "n8n can't get a public address: another app on this Hub already uses the same subdomain. Give n8n a different subdomain.",
      ],
      [
        'release_pending',
        "n8n keeps its current public address for now: its previous address hasn't been released yet. The Hub retries the change automatically.",
      ],
      ['write_failed', "Couldn't create a public address for n8n just now. This usually clears on its own — it will be retried automatically."],
    ])('shows the copy for %s', (errorCode, expected) => {
      expect(firePublicDnsError(errorCode)).toBe(expected);
    });

    it('falls back to the generic copy for a class it does not know', () => {
      expect(firePublicDnsError('not_yet_invented')).toBe(
        "Couldn't create a public address for n8n. Verify the selected domain is available for this device.",
      );
    });
  });

  describe('public_domain_changed', () => {
    it('says where the app is published now, as a warning rather than an error', () => {
      const getOnEvent = renderProvider();

      act(() => {
        getOnEvent()?.({ event: 'public_domain_changed', appUrn: 'n8n:ci-marketplace', hostname: 'n8n-core-2-acme.ci.computer' });
      });

      expect(mockToastError).not.toHaveBeenCalled();
      expect(mockToastWarning).toHaveBeenCalledTimes(1);
      expect(mockToastWarning.mock.calls[0]?.[0]).toBe(
        "n8n is now published at n8n-core-2-acme.ci.computer. The domain it used isn't available for this device, so its old address never worked. n8n restarts to use the new one.",
      );
    });

    it('shows nothing when the event names no hostname', () => {
      const getOnEvent = renderProvider();

      act(() => {
        getOnEvent()?.({ event: 'public_domain_changed', appUrn: 'n8n:ci-marketplace' });
      });

      expect(mockToastWarning).not.toHaveBeenCalled();
      expect(mockToastError).not.toHaveBeenCalled();
    });
  });

  describe('hub_hello', () => {
    const mountWithHandler = () => {
      let onEvent: ((data: unknown) => void) | undefined;
      mockUseSSE.mockImplementation((config: { onEvent: (data: unknown) => void }) => {
        onEvent = config.onEvent;
      });
      const queryClient = new QueryClient();
      const invalidate = vi.spyOn(queryClient, 'invalidateQueries');
      render(
        <QueryClientProvider client={queryClient}>
          <MemoryRouter>
            <SSEProvider>
              <div>child</div>
            </SSEProvider>
          </MemoryRouter>
        </QueryClientProvider>,
      );
      return { fire: (data: unknown) => act(() => onEvent?.(data)), invalidate };
    };

    beforeEach(() => {
      sessionStorage.clear();
    });

    it('resolves a pending stack update when the Hub greets on a new version', () => {
      markStackUpdatePending('0.2.71');
      const outcomes: unknown[] = [];
      const unsubscribe = subscribeStackUpdate((outcome) => outcomes.push(outcome));
      const { fire, invalidate } = mountWithHandler();

      fire({ event: 'hub_hello', version: '0.2.72' });

      expect(isStackUpdatePending()).toBe(false);
      expect(outcomes).toEqual([{ state: 'completed', version: '0.2.72' }]);
      expect(invalidate).toHaveBeenCalledTimes(1);
      // The greeting is the Hub's, not an app's: it must never reach the app cache or a toast.
      expect(mockHandleAppSseEvent).not.toHaveBeenCalled();
      expect(mockToastSuccess).not.toHaveBeenCalled();
      expect(mockToastError).not.toHaveBeenCalled();
      unsubscribe();
    });

    it('keeps a fresh pending update waiting when the old container greets first', () => {
      markStackUpdatePending('0.2.71');
      const { fire, invalidate } = mountWithHandler();
      fire({ event: 'hub_hello', version: '0.2.71' });
      expect(isStackUpdatePending()).toBe(true);
      expect(invalidate).not.toHaveBeenCalled();
    });

    it('stops waiting when the old version greets and says the new one did not work', () => {
      markStackUpdatePending('0.2.71');
      const outcomes: unknown[] = [];
      const unsubscribe = subscribeStackUpdate((outcome) => outcomes.push(outcome));
      const { fire } = mountWithHandler();

      fire({ event: 'hub_hello', version: '0.2.71', failedUpdate: '0.2.72' });
      unsubscribe();

      expect(outcomes).toEqual([{ state: 'failed', version: '0.2.71' }]);
      expect(isStackUpdatePending()).toBe(false);
    });

    // The page that started the update forgot it when it was loaded again during the download, and a page of
    // somebody else never knew.
    it('waits for an update that the Hub says is under way, and hears how it ended', () => {
      const outcomes: unknown[] = [];
      const unsubscribe = subscribeStackUpdate((outcome) => outcomes.push(outcome));
      const { fire } = mountWithHandler();

      fire({ event: 'hub_hello', version: '0.2.71', updateUnderWay: true });
      expect(isStackUpdatePending()).toBe(true);

      fire({ event: 'hub_hello', version: '0.2.71', failedUpdate: '0.2.72' });
      unsubscribe();

      expect(outcomes).toEqual([
        { state: 'under_way', version: '0.2.71' },
        { state: 'failed', version: '0.2.71' },
      ]);
      expect(isStackUpdatePending()).toBe(false);
    });

    // Without the Hub's word, a wait of more than ten minutes ends as "not confirmed".
    it('goes on waiting through a long download when the page connects again', () => {
      markStackUpdatePending('0.2.71', Date.now() - 30 * 60 * 1000);
      const { fire } = mountWithHandler();

      fire({ event: 'hub_hello', version: '0.2.71', updateUnderWay: true });
      expect(isStackUpdatePending()).toBe(true);

      fire({ event: 'hub_hello', version: '0.2.71' });
      expect(isStackUpdatePending()).toBe(false);
    });

    // What a restart changed was announced while no browser was connected (#2286).
    it('refetches every app record when the Hub greets again after a restart, not on its first greeting', () => {
      const { fire } = mountWithHandler();
      fire({ event: 'hub_hello', version: '0.2.72' });
      expect(mockInvalidateAppRecords).not.toHaveBeenCalled();

      fire({ event: 'hub_hello', version: '0.2.72' });

      expect(mockInvalidateAppRecords).toHaveBeenCalledTimes(1);
    });

    // The update can have been started on another page or by the daily check, so this one waits for nothing.
    it('asks for the Hub version and a failed update again when the Hub is back, so the dot on Settings goes', () => {
      const { fire, invalidate } = mountWithHandler();
      fire({ event: 'hub_hello', version: '0.2.71' });

      fire({ event: 'hub_hello', version: '0.2.71', failedUpdate: '0.2.72' });

      expect(invalidate).toHaveBeenCalledWith({ queryKey: appContextQueryKey() });
      expect(invalidate).toHaveBeenCalledWith({ queryKey: getUpdateBlocksQueryKey() });
    });

    it('is inert when nothing is pending', () => {
      const { fire, invalidate } = mountWithHandler();
      fire({ event: 'hub_hello', version: '0.2.72' });
      expect(invalidate).not.toHaveBeenCalled();
      expect(mockHandleAppSseEvent).not.toHaveBeenCalled();
    });
  });
});

// The end of a download was announced while the page was away, so it went on showing it and offering Cancel.
it('forgets the step each app was in when the page connects again', () => {
  let connected: (() => void) | undefined;
  mockUseSSE.mockImplementation((config: { onOpen?: () => void }) => {
    connected = config.onOpen;
  });
  render(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter>
        <SSEProvider>
          <div>child</div>
        </SSEProvider>
      </MemoryRouter>
    </QueryClientProvider>,
  );
  const nitter = 'nitter:ci-marketplace' as AppUrn;
  const send = 'send:ci-marketplace' as AppUrn;
  const steps = renderHook(() => [useUpdatePhase(nitter), useUpdatePhase(send)]);
  act(() => {
    setUpdatePhase(nitter, 'pulling');
    setUpdatePhase(send, 'verifying');
  });
  expect(steps.result.current).toEqual(['pulling', 'verifying']);

  act(() => connected?.());

  expect(steps.result.current).toEqual([null, null]);
});

describe('SSEProvider: a cancelled install of a custom app', () => {
  // biome-ignore lint/correctness/noComponentHookFactories: this one-shot test fixture is created once per suite.
  const Where = () => <span data-testid="where">{useLocation().pathname}</span>;

  const renderOnAppPage = (path = '/apps/my-tool') => {
    let onEvent: ((data: unknown) => void) | undefined;
    mockUseSSE.mockImplementation((config: { onEvent: (data: unknown) => void }) => {
      onEvent = config.onEvent;
    });
    render(
      <QueryClientProvider client={new QueryClient()}>
        <MemoryRouter initialEntries={[path]}>
          <SSEProvider>
            <Where />
          </SSEProvider>
        </MemoryRouter>
      </QueryClientProvider>,
    );
    return (data: unknown) => act(() => onEvent?.(data));
  };

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('leaves the app page when the app is gone', () => {
    const send = renderOnAppPage();

    send({ event: 'install_cancelled', appUrn: 'my-tool:_user', appStatus: 'missing' });

    expect(screen.getByTestId('where')).toHaveTextContent('/store');
  });

  it.each(['/apps/my-tool', '/apps/my-tool/', '/apps/my-tool/edit'])('leaves %s when that custom app is uninstalled', (path) => {
    const send = renderOnAppPage(path);

    send({ event: 'uninstall_success', appUrn: 'my-tool:_user', appStatus: 'missing' });

    expect(screen.getByTestId('where')).toHaveTextContent('/store');
  });

  it.each(['/settings', '/apps/other-tool', '/apps/my-tool-2', '/apps/ci-marketplace/uptime-kuma', '/'])(
    'stays on %s when an unrelated custom app is removed or its install cancelled',
    (path) => {
      const send = renderOnAppPage(path);

      send({ event: 'uninstall_success', appUrn: 'my-tool:_user', appStatus: 'missing' });
      send({ event: 'install_cancelled', appUrn: 'my-tool:_user', appStatus: 'missing' });

      expect(screen.getByTestId('where').textContent).toBe(path);
    },
  );

  it("stays on a store app's page when the removed custom app has that store's name", () => {
    const send = renderOnAppPage('/apps/ci-marketplace/uptime-kuma');

    send({ event: 'uninstall_success', appUrn: 'ci-marketplace:_user', appStatus: 'missing' });

    expect(screen.getByTestId('where').textContent).toBe('/apps/ci-marketplace/uptime-kuma');
  });

  it('follows the tab as it moves: the app page is judged when the event arrives', () => {
    let goTo: (path: string) => void = () => undefined;
    // biome-ignore lint/correctness/noComponentHookFactories: this one-shot test fixture is created once for this test.
    const Nav = () => {
      const navigate = useNavigate();
      goTo = navigate;
      return null;
    };
    let onEvent: ((data: unknown) => void) | undefined;
    // The first render's handler, as the real useSSE keeps it.
    mockUseSSE.mockImplementation((config: { onEvent: (data: unknown) => void }) => {
      onEvent ??= config.onEvent;
    });
    render(
      <QueryClientProvider client={new QueryClient()}>
        <MemoryRouter initialEntries={['/settings']}>
          <SSEProvider>
            <Where />
            <Nav />
          </SSEProvider>
        </MemoryRouter>
      </QueryClientProvider>,
    );

    act(() => goTo('/apps/my-tool'));
    act(() => onEvent?.({ event: 'uninstall_success', appUrn: 'my-tool:_user', appStatus: 'missing' }));

    expect(screen.getByTestId('where')).toHaveTextContent('/store');
  });

  // The app is running again as it was, or it isn't. Both used to read "Failed to update app ..., see logs".
  it.each([
    {
      rolledBack: true,
      text: "Uptime Kuma couldn't be updated. It's back on its previous version. See logs for more details.",
    },
    {
      rolledBack: false,
      text: "Uptime Kuma couldn't be updated, and its previous version couldn't be put back. Try starting the app. If it doesn't start, see logs for more details.",
    },
    // No answer from the update, so there is nothing to say about the app.
    { rolledBack: undefined, text: 'Failed to update app Uptime Kuma, see logs for more details' },
  ])('says where a failed update left the app (rolledBack: $rolledBack)', ({ rolledBack, text }) => {
    const send = renderOnAppPage();

    send({ event: 'update_error', appUrn: 'uptime-kuma:ci-marketplace', appStatus: rolledBack ? 'running' : 'stopped', rolledBack });

    expect(mockToastError).toHaveBeenCalledTimes(1);
    const { container } = render(<MemoryRouter>{mockToastError.mock.calls[0]?.[0] as ReactNode}</MemoryRouter>);
    expect(container).toHaveTextContent(text);
    expect(screen.getByRole('link', { name: /see logs/i })).toHaveAttribute('href', expect.stringContaining('/settings'));
  });

  it("doesn't say nothing is wrong with the app when Docker Hub's limit also kept its previous version from coming back", () => {
    const send = renderOnAppPage();

    send({
      event: 'update_error',
      appUrn: 'uptime-kuma:ci-marketplace',
      appStatus: 'stopped',
      errorCode: 'docker_hub_rate_limited',
      rolledBack: false,
    });

    expect(mockToastError).toHaveBeenCalledTimes(1);
    const { container } = render(<MemoryRouter>{mockToastError.mock.calls[0]?.[0] as ReactNode}</MemoryRouter>);
    expect(container).toHaveTextContent("its previous version couldn't be put back");
  });

  it.each([
    ['start_cancelled', 'Start of Uptime Kuma cancelled. Nothing changed.'],
    ['restart_cancelled', 'Restart of Uptime Kuma cancelled. Nothing changed.'],
  ])('says that a cancelled command changed nothing on %s', (event, text) => {
    const send = renderOnAppPage();

    send({ event, appUrn: 'uptime-kuma:ci-marketplace', appStatus: 'running' });

    expect(mockToastSuccess).toHaveBeenCalledWith(text);
  });

  it('names the app as its page does when its update was cancelled, not by its id', () => {
    const send = renderOnAppPage();

    send({ event: 'update_cancelled', appUrn: 'uptime-kuma:ci-marketplace', appStatus: 'running' });

    expect(mockToastSuccess).toHaveBeenCalledWith("Update of Uptime Kuma cancelled. It's back on its previous version.");
  });

  // A retry of a failed install that is cancelled before it is queued stays install_failed.
  it('stays on the app page when the app is still there, failed', () => {
    const send = renderOnAppPage();

    send({ event: 'install_cancelled', appUrn: 'my-tool:_user', appStatus: 'install_failed' });

    expect(screen.getByTestId('where')).toHaveTextContent('/apps/my-tool');
    expect(mockToastSuccess).toHaveBeenCalledTimes(1);
  });
});
