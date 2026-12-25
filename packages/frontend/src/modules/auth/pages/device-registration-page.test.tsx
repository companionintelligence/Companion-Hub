import { act, fireEvent, render, screen, waitFor, within } from '@/tests/test-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RegistrationStatus } from '@/lib/registration-status';
import { getRegistrationSetupCode, setRegistrationSetupCode } from '@/lib/registration-api';
import DeviceRegistrationPage from './device-registration-page';

const {
  addHubBreadcrumb,
  captureHubWarning,
  navigate,
  setHubSentryDeviceId,
  toast,
  fetchRegistrationStatusResult,
  fetchDeviceRegistrationInfoResult,
  fetchRegistrationStateDrift,
  pairWithCode,
  markRegistrationRestoreIntentDetailed,
  prepareFreshRegistrationDetailed,
  probeRegistrationDomain,
} = vi.hoisted(() => ({
  addHubBreadcrumb: vi.fn(),
  captureHubWarning: vi.fn(),
  navigate: vi.fn(),
  setHubSentryDeviceId: vi.fn(),
  toast: {
    success: vi.fn(),
    error: vi.fn(),
    warning: vi.fn(),
    info: vi.fn(),
  },
  fetchRegistrationStatusResult: vi.fn(),
  fetchDeviceRegistrationInfoResult: vi.fn(),
  fetchRegistrationStateDrift: vi.fn(),
  pairWithCode: vi.fn(),
  markRegistrationRestoreIntentDetailed: vi.fn(),
  prepareFreshRegistrationDetailed: vi.fn(),
  probeRegistrationDomain: vi.fn(),
}));

vi.mock('react-router', async () => {
  const actual = await vi.importActual<typeof import('react-router')>('react-router');
  return {
    ...actual,
    useNavigate: () => navigate,
  };
});

// The setup-code helpers are the real ones: they only hold the code and read the address bar.
vi.mock('@/lib/registration-api', async (importOriginal) => ({
  ...(({ readSetupCodeFromDesktop, adoptSetupCodeFromUrl, getRegistrationSetupCode, setRegistrationSetupCode, SETUP_CODE_REQUIRED }) => ({
    readSetupCodeFromDesktop,
    adoptSetupCodeFromUrl,
    getRegistrationSetupCode,
    setRegistrationSetupCode,
    SETUP_CODE_REQUIRED,
  }))(await importOriginal<typeof import('@/lib/registration-api')>()),
  fetchRegistrationStatusResult,
  fetchDeviceRegistrationInfoResult,
  fetchRegistrationStateDrift,
  pairWithCode,
  markRegistrationRestoreIntentDetailed,
  prepareFreshRegistrationDetailed,
  probeRegistrationDomain,
}));

vi.mock('@/lib/sentry', () => ({
  addHubBreadcrumb,
  captureHubWarning,
  setHubSentryDeviceId,
}));

vi.mock('sonner', () => ({
  toast: toast,
}));

/**
 * The desktop shell's side of a `cihub://pair` link, as in main.rs: one parked code, plus listeners. And
 * `hub_setup_code`, the setup code it reads from the Hub's data directory, answered once `setupCodeRead`
 * settles (an IPC round trip).
 */
const shell = vi.hoisted(() => ({
  parkedPairingCode: null as string | null,
  pairListeners: [] as Array<(event: { payload: string }) => void>,
  hubSetupCode: null as string | null,
  setupCodeRead: null as Promise<void> | null,
}));

vi.mock('@tauri-apps/api/event', () => ({
  listen: async (name: string, handler: (event: { payload: string }) => void) => {
    if (name === 'deep-link-pair') {
      shell.pairListeners.push(handler);
    }
    return () => {
      shell.pairListeners = shell.pairListeners.filter((listener) => listener !== handler);
    };
  },
}));

vi.mock('@tauri-apps/api/core', () => ({
  invoke: async (command: string) => {
    if (command === 'hub_setup_code') {
      await shell.setupCodeRead;
      return shell.hubSetupCode;
    }
    if (command !== 'consume_pending_pairing_code') {
      return null;
    }
    const code = shell.parkedPairingCode;
    shell.parkedPairingCode = null;
    return code;
  },
}));

/** What queue_pairing_code does with a link: park the code, then emit it. */
function openPairingLink(code: string) {
  shell.parkedPairingCode = code;
  for (const listener of [...shell.pairListeners]) {
    listener({ payload: code });
  }
}

function makeStatus(phase: RegistrationStatus['phase'], registered = false): RegistrationStatus {
  return {
    phase,
    registered,
    degradedReasons: [],
  };
}

function statusOk(phase: RegistrationStatus['phase'], registered = false) {
  return { ok: true, status: 200, data: makeStatus(phase, registered) };
}

function deviceInfo(overrides: Record<string, unknown> = {}) {
  return {
    ok: true,
    status: 200,
    data: {
      device_id: 'device-123',
      ci_cloud_url: 'https://portal.example.com/',
      ...overrides,
    },
  };
}

async function flushAsyncWork() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

/** Reconnect this Hub after a Settings reset: the Hub kept its key, and the Portal still accepts it. */
const PORTAL_ACCEPTS_KEY_DRIFT = {
  detected: true,
  hardwareDeviceId: 'device-123',
  localRegistered: false,
  portalDeviceActive: true,
  hasMoveKey: true,
  staleAppEnvDeviceIds: [],
  hasStaleTunnelToken: false,
  signals: [{ reason: 'local_unregistered_portal_active' }],
};

const RESTORE_BANNER = "In your CI Account, open this computer's device menu, choose Regenerate pairing code, and enter the code below.";

/**
 * The Hub's setup code gate (#2501): device-id withholds the Portal link from a request without `code`,
 * and prepare-fresh and mark-restore-intent refuse it. `null` refuses every code, as the lockout does.
 * A request carries the code the page passes it, or else the one stored as it goes out, as
 * `setupCodeHeaders` reads it. With `holdRefusals`, device-id answers a request without the code only
 * once `answerHeldRefusals` is called.
 */
function hubWithSetupCode(code: string | null, { holdRefusals = false } = {}) {
  const carried = (passed: string | null | undefined) => (passed === undefined ? getRegistrationSetupCode() : passed);
  const held: Array<() => void> = [];
  fetchDeviceRegistrationInfoResult.mockImplementation(async (passed?: string | null) => {
    const accepted = code !== null && carried(passed) === code;
    if (!accepted && holdRefusals) {
      await new Promise<void>((resolve) => held.push(resolve));
    }
    return {
      ok: true,
      status: 200,
      data: {
        device_id: 'device-123',
        ci_cloud_url: 'https://portal.example',
        registration_url: accepted ? 'https://portal.example/device/register' : null,
        setup_code_required: !accepted,
      },
    };
  });
  const answer = (passed: string | null | undefined) =>
    code !== null && carried(passed) === code
      ? { ok: true, data: { success: true } }
      : { ok: true, data: { success: false, code: 'SETUP_CODE_REQUIRED', message: "Enter this Hub's setup code to pair it." } };
  markRegistrationRestoreIntentDetailed.mockImplementation(async (passed?: string | null) => answer(passed));
  prepareFreshRegistrationDetailed.mockImplementation(async (passed?: string | null) => answer(passed));
  return {
    answerHeldRefusals: () => {
      for (const resolve of held.splice(0)) {
        resolve();
      }
    },
  };
}

describe('DeviceRegistrationPage', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useRealTimers();
    sessionStorage.clear();
    fetchRegistrationStatusResult.mockResolvedValue(statusOk('unregistered'));
    fetchDeviceRegistrationInfoResult.mockResolvedValue(deviceInfo());
    fetchRegistrationStateDrift.mockResolvedValue({ detected: false, signals: [] });
    pairWithCode.mockResolvedValue({ ok: true, status: 200, data: { success: true, domain: 'example.com', subdomain: 'hub' } });
    markRegistrationRestoreIntentDetailed.mockResolvedValue({ ok: true, data: { success: true } });
    prepareFreshRegistrationDetailed.mockResolvedValue({ ok: true, data: { success: true } });
    probeRegistrationDomain.mockResolvedValue({ ready: true });
  });

  it('shows the pairing form only after confirming the Hub is unregistered', async () => {
    render(<DeviceRegistrationPage />);

    expect(await screen.findByRole('heading', { name: 'Step 2: Connect this device' })).toBeInTheDocument();
    const deviceId = screen.getByText('device-123');
    expect(deviceId).toBeInTheDocument();
    expect(deviceId).toHaveClass('truncate');
    expect(deviceId).toHaveAttribute('title', 'device-123');
    expect(setHubSentryDeviceId).toHaveBeenCalledWith('device-123');
    expect(screen.getByLabelText('Enter pairing code:')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Sign in to CI Account' })).toHaveAttribute('href', 'https://portal.example.com');
    expect(screen.getByRole('link', { name: 'Create account' })).toHaveAttribute(
      'href',
      'https://portal.example.com/signup?redirect=%2Fhome%3Fadd_device%3D1%26hub_device_id%3Ddevice-123',
    );
    expect(navigate).not.toHaveBeenCalled();
  });

  it('uses the device-scoped registration URL for login when the backend provides one', async () => {
    fetchDeviceRegistrationInfoResult.mockResolvedValue(
      deviceInfo({
        registration_url:
          'https://portal.example.com/device/register?device_id=device-123&callback_url=http%3A%2F%2Flocalhost%3A5002%2Fdevice-registration',
      }),
    );

    render(<DeviceRegistrationPage />);

    expect(await screen.findByRole('link', { name: 'Sign in to CI Account' })).toHaveAttribute(
      'href',
      'https://portal.example.com/device/register?device_id=device-123&callback_url=http%3A%2F%2Flocalhost%3A5002%2Fdevice-registration',
    );
  });

  it('offers both step 1 links as scannable codes for appliances with no browser', async () => {
    // A headless CI-OS box (or an SSH session) has no browser to open the anchor
    // in, so each link is also published as a QR. The disclosure stays collapsed
    // so the two-column desktop layout stays balanced, and once open the plate
    // is bare — no caption, no printed fallback link — since the "Scan QR"
    // button the user just pressed is already all the context it needs; the
    // payload is still carried on the SVG's accessible name for screen readers.
    render(<DeviceRegistrationPage />);

    expect(await screen.findByRole('button', { name: 'Scan QR to sign in' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Scan QR to create an account' })).toBeInTheDocument();
    expect(screen.queryByTitle('QR code')).not.toBeInTheDocument();
    expect(screen.queryByText('https://portal.example.com')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Scan QR to sign in' }));
    expect(screen.queryByText('No browser on this device? Scan to sign in on your phone.')).not.toBeInTheDocument();
    expect(screen.getByRole('img', { name: 'https://portal.example.com' })).toBeInTheDocument();
    expect(screen.queryByText('https://portal.example.com')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Scan QR to create an account' }));
    expect(screen.queryByText('Or scan to create your account on your phone.')).not.toBeInTheDocument();
    expect(
      screen.getByRole('img', {
        name: 'https://portal.example.com/signup?redirect=%2Fhome%3Fadd_device%3D1%26hub_device_id%3Ddevice-123',
      }),
    ).toBeInTheDocument();
    expect(
      screen.queryByText('https://portal.example.com/signup?redirect=%2Fhome%3Fadd_device%3D1%26hub_device_id%3Ddevice-123'),
    ).not.toBeInTheDocument();
  });

  // #2590: a Hub that has just started says `starting` until it has read its registration back. The
  // page shows neither the form nor a finished pairing until the Hub knows.
  it('waits on a Hub that is still starting and shows the form once it says it is unregistered', async () => {
    vi.useFakeTimers();
    fetchRegistrationStatusResult.mockResolvedValueOnce(statusOk('starting')).mockResolvedValue(statusOk('unregistered'));

    render(<DeviceRegistrationPage />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });

    expect(screen.getByRole('heading', { name: 'Checking registration status...' })).toBeInTheDocument();
    expect(screen.queryByLabelText('Enter pairing code:')).not.toBeInTheDocument();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(3_000);
    });

    expect(screen.getByRole('heading', { name: 'Step 2: Connect this device' })).toBeInTheDocument();
    expect(navigate).not.toHaveBeenCalled();
  });

  it('goes on to sign-in once a starting Hub reads back that it is paired', async () => {
    vi.useFakeTimers();
    fetchRegistrationStatusResult.mockResolvedValueOnce(statusOk('starting')).mockResolvedValue(statusOk('publicly_ready', true));

    render(<DeviceRegistrationPage />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(navigate).not.toHaveBeenCalled();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(3_000);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });

    expect(navigate).toHaveBeenCalledWith('/login', { replace: true });
  });

  // A database that never answers keeps the Hub `starting`. The page keeps asking and says so rather
  // than spin with no word.
  it('says the Hub is taking long when it stays starting and keeps asking', async () => {
    vi.useFakeTimers();
    fetchRegistrationStatusResult.mockResolvedValue(statusOk('starting'));

    render(<DeviceRegistrationPage />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(29_000);
    });
    expect(screen.queryByText(/taking longer than usual to start/)).not.toBeInTheDocument();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_000);
    });

    expect(screen.getByRole('heading', { name: 'Checking registration status...' })).toBeInTheDocument();
    expect(screen.getByText(/taking longer than usual to start/)).toBeInTheDocument();
    expect(screen.queryByLabelText('Enter pairing code:')).not.toBeInTheDocument();
    expect(fetchRegistrationStatusResult.mock.calls.length).toBeGreaterThanOrEqual(10);
  });

  it('shows a retryable temporary-unavailable state instead of the pairing form when status lookup fails', async () => {
    fetchRegistrationStatusResult.mockResolvedValue({ ok: false, status: 503, data: undefined });

    render(<DeviceRegistrationPage />);

    expect(await screen.findByRole('heading', { name: 'Registration status temporarily unavailable' })).toBeInTheDocument();
    expect(screen.queryByLabelText('Enter pairing code:')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Retry status check' })).toBeInTheDocument();
    expect(navigate).not.toHaveBeenCalled();
  });

  it('keeps polling after a failed lookup and returns to the pairing form when a later check succeeds', async () => {
    vi.useFakeTimers();
    fetchRegistrationStatusResult.mockResolvedValueOnce({ ok: false, status: 503, data: undefined }).mockResolvedValue(statusOk('unregistered'));

    render(<DeviceRegistrationPage />);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(screen.getByRole('heading', { name: 'Registration status temporarily unavailable' })).toBeInTheDocument();
    const callsAfterFailure = fetchRegistrationStatusResult.mock.calls.length;

    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_000);
    });

    expect(fetchRegistrationStatusResult.mock.calls.length).toBeGreaterThan(callsAfterFailure);
    expect(screen.getByRole('heading', { name: 'Step 2: Connect this device' })).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Registration status temporarily unavailable' })).not.toBeInTheDocument();
  });

  it('shows the failed status on the pairing form, with a retry, and keeps polling', async () => {
    vi.useFakeTimers();
    fetchRegistrationStatusResult.mockResolvedValueOnce(statusOk('unregistered')).mockResolvedValueOnce({ ok: false, status: 503, data: undefined });

    render(<DeviceRegistrationPage />);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(screen.getByRole('heading', { name: 'Step 2: Connect this device' })).toBeInTheDocument();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_000);
    });

    expect(screen.getByRole('heading', { name: 'Step 2: Connect this device' })).toBeInTheDocument();
    expect(
      screen.getByText("We couldn't confirm your Hub status right now. This is usually temporary. Please retry in a moment."),
    ).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Retry status check' })).toBeInTheDocument();

    fetchRegistrationStatusResult.mockResolvedValue(statusOk('unregistered'));
    fireEvent.click(screen.getByRole('button', { name: 'Retry status check' }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });

    expect(screen.queryByRole('button', { name: 'Retry status check' })).not.toBeInTheDocument();
  });

  // This page has no menu to find Help in, so a problem with the setup brings one link to the help page.
  describe('Get help', () => {
    const getHelp = () => screen.queryByRole('link', { name: 'Get help' });

    async function openPage() {
      vi.useFakeTimers();
      render(<DeviceRegistrationPage />);
      await wait(0);
    }

    async function wait(ms: number) {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(ms);
      });
    }

    function expectGetHelp() {
      expect(getHelp()).toHaveAttribute('href', 'https://docs.ci.computer/docs/troubleshooting/getting-help');
      // Pairing goes on behind the new tab, and the desktop app hands the link to the person's own browser.
      expect(getHelp()).toHaveAttribute('target', '_blank');
    }

    it('shows under the form while a pairing is refused, and goes with the error', async () => {
      pairWithCode.mockResolvedValue({ ok: true, status: 200, data: { success: false, message: 'Unknown pairing code.' } });
      await openPage();
      expect(screen.getByRole('heading', { name: 'Step 2: Connect this device' })).toBeInTheDocument();
      expect(getHelp()).not.toBeInTheDocument();

      fireEvent.change(screen.getByLabelText('Enter pairing code:'), { target: { value: 'ABC123' } });
      fireEvent.click(screen.getByRole('button', { name: 'Register' }));
      await wait(0);
      expect(screen.getByText('Unknown pairing code.')).toBeInTheDocument();
      expectGetHelp();

      fireEvent.change(screen.getByLabelText('Enter pairing code:'), { target: { value: 'XYZ789' } });
      expect(getHelp()).not.toBeInTheDocument();
    });

    it("shows once under the form when the Hub's status and its device ID both can't be read", async () => {
      fetchRegistrationStatusResult.mockResolvedValueOnce(statusOk('unregistered')).mockResolvedValue({ ok: false, status: 503, data: undefined });
      fetchDeviceRegistrationInfoResult.mockResolvedValue({ ok: false, status: 503, data: undefined });
      await openPage();
      await wait(5_000);

      expect(screen.getByText(/We couldn't confirm your Hub status right now/)).toBeInTheDocument();
      expect(screen.getByText('Failed to get device information')).toBeInTheDocument();
      expectGetHelp();
    });

    it('shows when the Hub says nothing about its status at all', async () => {
      fetchRegistrationStatusResult.mockResolvedValue({ ok: false, status: 503, data: undefined });
      await openPage();

      expect(screen.getByRole('heading', { name: 'Registration status temporarily unavailable' })).toBeInTheDocument();
      expectGetHelp();
    });

    it('shows when the Hub is lost while it is being set up, not while that goes well', async () => {
      fetchRegistrationStatusResult
        .mockResolvedValueOnce(statusOk('provisioning', true))
        .mockResolvedValue({ ok: false, status: 503, data: undefined });
      await openPage();
      expect(screen.getByRole('button', { name: 'Check again' })).toBeInTheDocument();
      expect(getHelp()).not.toBeInTheDocument();

      await wait(3_000);
      expect(screen.getByText(/We temporarily lost contact while checking progress/)).toBeInTheDocument();
      expectGetHelp();
    });

    it('shows once a Hub takes too long to start, not from the start', async () => {
      fetchRegistrationStatusResult.mockResolvedValue(statusOk('starting'));
      await openPage();
      await wait(29_000);
      expect(getHelp()).not.toBeInTheDocument();

      await wait(1_000);
      expect(screen.getByText(/taking longer than usual to start/)).toBeInTheDocument();
      expectGetHelp();
    });
  });

  it('leaves a trail for a status check that fails rather than reporting each one, and keeps polling', async () => {
    vi.useFakeTimers();
    fetchRegistrationStatusResult.mockResolvedValue({ ok: false, status: 0, data: undefined });

    render(<DeviceRegistrationPage />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_000);
    });

    expect(fetchRegistrationStatusResult.mock.calls.length).toBeGreaterThan(3);
    expect(screen.getByRole('heading', { name: 'Registration status temporarily unavailable' })).toBeInTheDocument();
    expect(addHubBreadcrumb).toHaveBeenCalledWith('Device registration status temporarily unavailable', { status: 0 });
    expect(captureHubWarning).not.toHaveBeenCalled();
  });

  it('leaves a trail for a device lookup that fails, and still tells the person on the page', async () => {
    fetchDeviceRegistrationInfoResult.mockResolvedValue({ ok: false, status: 503, data: undefined });

    render(<DeviceRegistrationPage />);

    expect(await screen.findByText('Failed to get device information')).toBeInTheDocument();
    expect(addHubBreadcrumb).toHaveBeenCalledWith('Device registration page could not load device info', { status: 503 });
    expect(captureHubWarning).not.toHaveBeenCalled();
  });

  it('starts no new status check while the last one is still waiting for the Hub', async () => {
    vi.useFakeTimers();
    let answerDriftCheck: (drift: { detected: boolean; signals: never[] }) => void = () => {};
    fetchRegistrationStateDrift.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          answerDriftCheck = resolve;
        }),
    );

    render(<DeviceRegistrationPage />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(fetchRegistrationStateDrift).toHaveBeenCalledTimes(1);

    // A Hub slow to answer: three poll intervals go by while the first drift check is open.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(15_000);
    });
    expect(fetchRegistrationStatusResult).toHaveBeenCalledTimes(1);
    expect(fetchRegistrationStateDrift).toHaveBeenCalledTimes(1);

    // Once the Hub answers, polling goes on as before.
    await act(async () => {
      answerDriftCheck({ detected: false, signals: [] });
      await vi.advanceTimersByTimeAsync(5_000);
    });
    expect(screen.getByRole('heading', { name: 'Step 2: Connect this device' })).toBeInTheDocument();
    expect(fetchRegistrationStatusResult).toHaveBeenCalledTimes(2);
    expect(fetchRegistrationStateDrift).toHaveBeenCalledTimes(2);
  });

  it('starts a new status check once the last one has waited a minute, since a lost request never answers', async () => {
    vi.useFakeTimers();
    fetchRegistrationStateDrift.mockImplementationOnce(() => new Promise(() => {}));

    render(<DeviceRegistrationPage />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(55_000);
    });
    expect(fetchRegistrationStatusResult).toHaveBeenCalledTimes(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_000);
    });
    expect(fetchRegistrationStatusResult).toHaveBeenCalledTimes(2);
    expect(fetchRegistrationStateDrift).toHaveBeenCalledTimes(2);

    // That check answered, and the lost one no longer holds the poll back: the next comes at the usual pace.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_000);
    });
    expect(fetchRegistrationStatusResult).toHaveBeenCalledTimes(3);
  });

  it('shows the probe status and waits between two ready checks', async () => {
    vi.useFakeTimers();
    fetchRegistrationStatusResult.mockResolvedValueOnce(statusOk('unregistered')).mockResolvedValue(statusOk('locally_ready', true));
    probeRegistrationDomain.mockResolvedValueOnce({ ready: true }).mockResolvedValueOnce({ ready: true });

    render(<DeviceRegistrationPage />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });

    fireEvent.change(screen.getByLabelText('Enter pairing code:'), { target: { value: 'ABC123' } });
    fireEvent.click(screen.getByRole('button', { name: 'Register' }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });

    expect(screen.getByRole('heading', { name: 'Setting up your Hub' })).toBeInTheDocument();
    expect(screen.getByText('Local setup is complete. Checking your public Hub URL...')).toBeInTheDocument();
    expect(probeRegistrationDomain).toHaveBeenCalledTimes(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(4_999);
    });
    expect(probeRegistrationDomain).toHaveBeenCalledTimes(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(probeRegistrationDomain).toHaveBeenCalledTimes(2);
    expect(screen.getByText('Public Hub URL is ready. Redirecting...')).toBeInTheDocument();
  });

  it('shows DNS wait after repeated probes that are not ready', async () => {
    vi.useFakeTimers();
    fetchRegistrationStatusResult.mockResolvedValueOnce(statusOk('unregistered')).mockResolvedValue(statusOk('locally_ready', true));
    probeRegistrationDomain.mockResolvedValue({ ready: false });

    render(<DeviceRegistrationPage />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });

    fireEvent.change(screen.getByLabelText('Enter pairing code:'), { target: { value: 'ABC123' } });
    fireEvent.click(screen.getByRole('button', { name: 'Register' }));
    for (let interval = 0; interval < 12; interval++) {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5_000);
      });
    }

    expect(probeRegistrationDomain.mock.calls.length).toBeGreaterThanOrEqual(12);
    expect(screen.getByText('Waiting for DNS propagation...')).toBeInTheDocument();
    expect(screen.queryByText('Loading your Hub...')).not.toBeInTheDocument();
  });

  it('shows the provisioning status the pairing step sets', async () => {
    fetchRegistrationStatusResult.mockResolvedValueOnce(statusOk('unregistered')).mockResolvedValue(statusOk('paired'));

    render(<DeviceRegistrationPage />);
    fireEvent.change(await screen.findByLabelText('Enter pairing code:'), { target: { value: 'ABC123' } });
    fireEvent.click(screen.getByRole('button', { name: 'Register' }));

    expect(await screen.findByRole('heading', { name: 'Provisioning your domain' })).toBeInTheDocument();
    expect(
      screen.getByText('Provisioning your domain and secure connection. DNS and tunnel setup can take a few minutes. Please wait on this screen.'),
    ).toBeInTheDocument();
    expect(screen.queryByText(/Your pairing code worked/)).not.toBeInTheDocument();
  });

  describe('setup code', () => {
    afterEach(() => {
      setRegistrationSetupCode(null);
      window.history.replaceState(null, '', '/');
    });

    it('takes the code from the link `cihub setup-code` prints and drops it from the address bar', async () => {
      window.history.replaceState(null, '', '/device-registration?setup=ABCD-EFGH&x=1');

      render(<DeviceRegistrationPage />);
      await flushAsyncWork();

      expect(getRegistrationSetupCode()).toBe('ABCD-EFGH');
      expect(window.location.search).toBe('?x=1');
    });

    it('asks for the code when the Hub withholds the Portal link, and when it refuses a pairing for want of one', async () => {
      fetchDeviceRegistrationInfoResult.mockResolvedValue({
        ok: true,
        status: 200,
        data: { device_id: 'device-123', ci_cloud_url: 'https://portal.example', registration_url: null, setup_code_required: true },
      });
      pairWithCode.mockResolvedValue({ ok: true, status: 200, data: { success: false, code: 'SETUP_CODE_REQUIRED', message: 'no' } });

      render(<DeviceRegistrationPage />);
      await flushAsyncWork();

      const field = screen.getByLabelText(/setup code/i);
      const pairingInput = screen.getByLabelText('Enter pairing code:');
      fireEvent.change(pairingInput, { target: { value: 'ABC123' } });
      // A pairing could only be refused while the Hub is asking, so neither the button nor Enter sends one.
      expect(screen.getByRole('button', { name: 'Register' })).toBeDisabled();
      fireEvent.keyDown(pairingInput, { key: 'Enter' });
      await flushAsyncWork();
      expect(pairWithCode).not.toHaveBeenCalled();

      // The Hub accepts the right code: it stops asking and hands over the link.
      fetchDeviceRegistrationInfoResult.mockResolvedValue({
        ok: true,
        status: 200,
        data: {
          device_id: 'device-123',
          ci_cloud_url: 'https://portal.example',
          registration_url: 'https://portal.example/device/register',
          setup_code_required: false,
        },
      });
      const calls = fetchDeviceRegistrationInfoResult.mock.calls.length;
      fireEvent.change(field, { target: { value: 'abcd-efgh' } });
      expect(getRegistrationSetupCode()).toBe('ABCD-EFGH');
      // A complete code asks the Hub again for the Portal link it withheld.
      await waitFor(() => expect(fetchDeviceRegistrationInfoResult.mock.calls.length).toBeGreaterThan(calls));
      // The field stays and says the code was accepted, rather than vanishing.
      await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent(/setup code accepted/i));
      expect(screen.getByLabelText(/setup code/i)).toHaveValue('ABCD-EFGH');
      expect(screen.getByRole('button', { name: 'Register' })).toBeEnabled();

      // Editing it takes the acceptance back until the Hub has seen the new code.
      fireEvent.change(field, { target: { value: 'ABCD-EF' } });
      expect(screen.queryByText(/setup code accepted/i)).not.toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Register' })).toBeDisabled();
    });

    it('says at Register why it waits when the Hub asks for a code this tab never had', async () => {
      // A tab Companion Portal opens on its way back starts without the code the first tab took from the link.
      fetchDeviceRegistrationInfoResult.mockResolvedValue({
        ok: true,
        status: 200,
        data: { device_id: 'device-123', ci_cloud_url: 'https://portal.example', registration_url: null, setup_code_required: true },
      });

      render(<DeviceRegistrationPage />);
      await flushAsyncWork();
      // Nothing to explain while Register would be greyed out anyway.
      expect(screen.queryByText(/setup code first/i)).not.toBeInTheDocument();

      fireEvent.change(screen.getByLabelText('Enter pairing code:'), { target: { value: 'ABC123' } });
      const register = screen.getByRole('button', { name: 'Register' });
      expect(register).toBeDisabled();
      expect(screen.getByRole('status')).toHaveTextContent(/setup code first/i);
      expect(register).toHaveAttribute('aria-describedby', 'pairing-code-waiting');
      // Nothing was refused, so the setup code field isn't marked wrong.
      const field = screen.getByLabelText(/setup code/i);
      expect(field).not.toHaveAttribute('aria-invalid');

      // A whole code goes to the Hub to check, and the reason goes with it.
      fireEvent.change(field, { target: { value: 'ABCD-EFGH' } });
      expect(screen.queryByText(/setup code first/i)).not.toBeInTheDocument();
      expect(register).not.toHaveAttribute('aria-describedby');
    });

    it('asks for the code at its own field when a Hub that had not asked refuses a pairing for want of one', async () => {
      pairWithCode.mockResolvedValue({ ok: true, status: 200, data: { success: false, code: 'SETUP_CODE_REQUIRED', message: 'no' } });

      render(<DeviceRegistrationPage />);
      await flushAsyncWork();
      expect(screen.queryByLabelText(/setup code/i)).not.toBeInTheDocument();

      fireEvent.change(screen.getByLabelText('Enter pairing code:'), { target: { value: 'ABC123' } });
      fireEvent.click(screen.getByRole('button', { name: 'Register' }));
      await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent(/setup code first/i));

      // Marked at the setup code, which is what is wrong, not at the pairing code.
      const field = screen.getByLabelText(/setup code/i);
      expect(field).toHaveAttribute('aria-invalid', 'true');
      expect(field).toHaveAttribute('aria-describedby', 'setup-code-error');
      expect(screen.getByLabelText('Enter pairing code:')).not.toHaveAttribute('aria-invalid');
      expect(screen.getByRole('button', { name: 'Register' })).toBeDisabled();
    });

    it('stops sending a code the Hub turned down, and never sends a half-typed one', async () => {
      // The Hub keeps asking: the code typed is wrong.
      fetchDeviceRegistrationInfoResult.mockResolvedValue({
        ok: true,
        status: 200,
        data: { device_id: 'device-123', ci_cloud_url: 'https://portal.example', registration_url: null, setup_code_required: true },
      });

      render(<DeviceRegistrationPage />);
      await flushAsyncWork();
      const field = screen.getByLabelText(/setup code/i);

      fireEvent.change(field, { target: { value: 'WXYZ' } });
      expect(getRegistrationSetupCode()).toBeNull();

      fireEvent.change(field, { target: { value: 'WXYZ-0000' } });
      // Turned down: forgotten, so the page's checks every few seconds don't spend the lockout.
      await waitFor(() => expect(getRegistrationSetupCode()).toBeNull());
      expect(screen.getByRole('alert')).toHaveTextContent(/not right/i);
      expect(field).toHaveAttribute('aria-invalid', 'true');
      expect(screen.getByLabelText('Enter pairing code:')).not.toHaveAttribute('aria-invalid');
      // Still in the field, for the person to correct.
      expect(field).toHaveValue('WXYZ-0000');
    });

    it('never shows the field when the code came with the link and the Hub accepted it', async () => {
      window.history.replaceState(null, '', '/device-registration?setup=ABCD-EFGH');
      fetchDeviceRegistrationInfoResult.mockResolvedValue({
        ok: true,
        status: 200,
        data: {
          device_id: 'device-123',
          ci_cloud_url: 'https://portal.example',
          registration_url: 'https://portal.example/x',
          setup_code_required: false,
        },
      });

      render(<DeviceRegistrationPage />);
      await flushAsyncWork();

      expect(screen.queryByLabelText(/setup code/i)).not.toBeInTheDocument();
    });

    it('forgets the code once the Hub is paired, since the Hub retires it then and writes a new one on a reset', async () => {
      setRegistrationSetupCode('ABCD-EFGH');
      fetchRegistrationStatusResult.mockResolvedValue(statusOk('publicly_ready', true));

      render(<DeviceRegistrationPage />);

      await waitFor(() => expect(navigate).toHaveBeenCalledWith('/login', { replace: true }));
      expect(getRegistrationSetupCode()).toBeNull();
    });

    describe('with Reconnect this Hub to answer', () => {
      beforeEach(() => {
        fetchRegistrationStateDrift.mockResolvedValue({ ...PORTAL_ACCEPTS_KEY_DRIFT });
      });

      it('asks for the code before Reconnect this Hub, whose every choice needs it, then opens it once the Hub accepts one', async () => {
        hubWithSetupCode('ABCD-EFGH');

        render(<DeviceRegistrationPage />);

        const field = await screen.findByLabelText(/setup code/i);
        await flushAsyncWork();
        expect(screen.queryByRole('heading', { name: 'Reconnect this Hub' })).not.toBeInTheDocument();

        fireEvent.change(field, { target: { value: 'abcd-efgh' } });

        expect(await screen.findByRole('heading', { name: 'Reconnect this Hub' })).toBeInTheDocument();
        fireEvent.click(screen.getByTestId('drift-restore'));
        expect(await screen.findByText(RESTORE_BANNER)).toBeInTheDocument();
        expect(toast.error).not.toHaveBeenCalled();
      });

      it('keeps a code entered while a check without it was out and does not read the answer to that check as a refusal of it', async () => {
        vi.useFakeTimers();
        const hub = hubWithSetupCode('ABCD-EFGH', { holdRefusals: true });

        render(<DeviceRegistrationPage />);
        await act(async () => {
          await vi.advanceTimersByTimeAsync(0);
          hub.answerHeldRefusals();
          await vi.advanceTimersByTimeAsync(0);
        });
        const field = screen.getByLabelText(/setup code/i);

        // The next poll sends a check without a code. The person enters the code while that check is out.
        await act(async () => {
          await vi.advanceTimersByTimeAsync(5_000);
        });
        fireEvent.change(field, { target: { value: 'ABCD-EFGH' } });
        await act(async () => {
          await vi.advanceTimersByTimeAsync(0);
        });
        expect(screen.getByRole('heading', { name: 'Reconnect this Hub' })).toBeInTheDocument();

        await act(async () => {
          hub.answerHeldRefusals();
          await vi.advanceTimersByTimeAsync(0);
        });

        expect(getRegistrationSetupCode()).toBe('ABCD-EFGH');
        expect(screen.queryByText(/not right/i)).not.toBeInTheDocument();
        expect(screen.getByRole('heading', { name: 'Reconnect this Hub' })).toBeInTheDocument();
      });

      it.each([
        ['drift-restore', 'restore'],
        ['drift-setup-new', 'fresh'],
      ])('closes the dialog on the code field when %s is refused for want of the code, then reopens it', async (button, choice) => {
        setRegistrationSetupCode('ABCD-EFGH');
        hubWithSetupCode('ABCD-EFGH');

        render(<DeviceRegistrationPage />);
        expect(await screen.findByRole('heading', { name: 'Reconnect this Hub' })).toBeInTheDocument();

        // Ten wrong codes from anywhere lock every code out, this one too.
        hubWithSetupCode(null);
        fireEvent.click(screen.getByTestId(button));

        await waitFor(() => expect(screen.queryByRole('heading', { name: 'Reconnect this Hub' })).not.toBeInTheDocument());
        const field = screen.getByLabelText(/setup code/i);
        expect(field).toHaveAttribute('aria-invalid', 'true');
        expect(screen.getByRole('alert')).toHaveTextContent(/not right/i);
        expect(toast.error).not.toHaveBeenCalled();
        expect(sessionStorage.getItem('ci-hub-registration-drift-choice')).toBeNull();

        // The lockout is over. The person enters the code again.
        hubWithSetupCode('ABCD-EFGH');
        fireEvent.change(field, { target: { value: '' } });
        fireEvent.change(field, { target: { value: 'ABCD-EFGH' } });

        fireEvent.click(await screen.findByTestId(button));
        await waitFor(() => expect(sessionStorage.getItem('ci-hub-registration-drift-choice')).toBe(choice));
        expect(toast.error).not.toHaveBeenCalled();
      });

      it('keeps the dialog closed while the device lookup fails, since nothing says the Hub took a code', async () => {
        setRegistrationSetupCode('ABCD-EFGH');
        fetchDeviceRegistrationInfoResult.mockResolvedValue({ ok: false, status: 503, data: undefined });

        render(<DeviceRegistrationPage />);

        expect(await screen.findByText('Failed to get device information')).toBeInTheDocument();
        await waitFor(() => expect(fetchRegistrationStateDrift).toHaveBeenCalled());
        await flushAsyncWork();
        expect(screen.queryByRole('heading', { name: 'Reconnect this Hub' })).not.toBeInTheDocument();
      });

      it('forgets a code a pairing was refused for, so the checks every few seconds do not send it again', async () => {
        setRegistrationSetupCode('ABCD-EFGH');
        hubWithSetupCode('ABCD-EFGH');
        fetchRegistrationStateDrift.mockResolvedValue({ detected: false, signals: [] });
        pairWithCode.mockResolvedValue({ ok: true, status: 200, data: { success: false, code: 'SETUP_CODE_REQUIRED', message: 'no' } });

        render(<DeviceRegistrationPage />);
        fireEvent.change(await screen.findByLabelText('Enter pairing code:'), { target: { value: 'ABC123' } });
        fireEvent.click(screen.getByRole('button', { name: 'Register' }));

        await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent(/not right/i));
        expect(getRegistrationSetupCode()).toBeNull();
      });

      it('opens the dialog again after a refused pairing once the Hub takes the code again', async () => {
        setRegistrationSetupCode('ABCD-EFGH');
        hubWithSetupCode('ABCD-EFGH');
        pairWithCode.mockResolvedValue({ ok: true, status: 200, data: { success: false, code: 'DEVICE_PROOF_REQUIRED', message: 'proof' } });
        // The attempt reached the Portal, so the drift checks after it find the device there.
        fetchRegistrationStateDrift.mockImplementation(async () =>
          pairWithCode.mock.calls.length > 0 ? { ...PORTAL_ACCEPTS_KEY_DRIFT } : { detected: false, signals: [] },
        );

        render(<DeviceRegistrationPage />);
        fireEvent.change(await screen.findByLabelText('Enter pairing code:'), { target: { value: 'ABC123' } });
        fireEvent.click(screen.getByRole('button', { name: 'Register' }));
        expect(await screen.findByRole('heading', { name: 'Reconnect this Hub' })).toBeInTheDocument();

        // Wrong codes from elsewhere lock every code out before the person picks.
        hubWithSetupCode(null);
        fireEvent.click(screen.getByTestId('drift-restore'));
        await waitFor(() => expect(screen.queryByRole('heading', { name: 'Reconnect this Hub' })).not.toBeInTheDocument());

        hubWithSetupCode('ABCD-EFGH');
        const field = screen.getByLabelText(/setup code/i);
        fireEvent.change(field, { target: { value: '' } });
        fireEvent.change(field, { target: { value: 'ABCD-EFGH' } });

        expect(await screen.findByRole('heading', { name: 'Reconnect this Hub' })).toBeInTheDocument();
      });

      describe('in the desktop app', () => {
        const win = window as unknown as Record<string, unknown>;
        let readSetupCode: () => void = () => {};

        beforeEach(() => {
          win.__TAURI_INTERNALS__ = {};
          shell.hubSetupCode = 'ABCD-EFGH';
          shell.setupCodeRead = new Promise<void>((resolve) => {
            readSetupCode = resolve;
          });
        });

        afterEach(() => {
          delete win.__TAURI_INTERNALS__;
          shell.hubSetupCode = null;
          shell.setupCodeRead = null;
        });

        it('restores with the code the app read, though a check sent before it arrived answers after', async () => {
          const hub = hubWithSetupCode('ABCD-EFGH', { holdRefusals: true });

          render(<DeviceRegistrationPage />);
          await act(async () => {
            await new Promise((resolve) => setTimeout(resolve, 20));
          });
          // The app reads the code while a check without it is still out. That check answers last.
          await act(async () => {
            readSetupCode();
          });
          await waitFor(() => expect(getRegistrationSetupCode()).toBe('ABCD-EFGH'));
          await act(async () => {
            await new Promise((resolve) => setTimeout(resolve, 20));
            hub.answerHeldRefusals();
            await new Promise((resolve) => setTimeout(resolve, 20));
          });

          expect(getRegistrationSetupCode()).toBe('ABCD-EFGH');
          fireEvent.click(await screen.findByTestId('drift-restore'));
          expect(await screen.findByText(RESTORE_BANNER)).toBeInTheDocument();
          expect(toast.error).not.toHaveBeenCalled();
          // The app supplies the code, so nobody is asked for it.
          expect(screen.queryByLabelText(/setup code/i)).not.toBeInTheDocument();
        });

        it('sends the code the app reads now, not one an earlier pairing left in this window', async () => {
          // Paired from this window before. The Hub retired that code and wrote a new one when it was reset.
          setRegistrationSetupCode('OLDC-0DE1');
          hubWithSetupCode('ABCD-EFGH');
          readSetupCode();

          render(<DeviceRegistrationPage />);

          fireEvent.click(await screen.findByTestId('drift-restore'));
          expect(await screen.findByText(RESTORE_BANNER)).toBeInTheDocument();
          expect(getRegistrationSetupCode()).toBe('ABCD-EFGH');
          expect(screen.queryByText(/not right/i)).not.toBeInTheDocument();
          expect(toast.error).not.toHaveBeenCalled();
        });

        it('reads the code again when the window opened before the Hub wrote it, so nobody is asked for it', async () => {
          // The Hub's first start. The app reads before the Hub has written its code, which comes while
          // the first check is out.
          shell.hubSetupCode = null;
          readSetupCode();
          hubWithSetupCode('ABCD-EFGH');
          fetchRegistrationStatusResult.mockImplementation(async () => {
            shell.hubSetupCode = 'ABCD-EFGH';
            return statusOk('unregistered');
          });

          render(<DeviceRegistrationPage />);

          fireEvent.click(await screen.findByTestId('drift-restore'));
          expect(await screen.findByText(RESTORE_BANNER)).toBeInTheDocument();
          expect(getRegistrationSetupCode()).toBe('ABCD-EFGH');
          expect(toast.error).not.toHaveBeenCalled();
          expect(screen.queryByLabelText(/setup code/i)).not.toBeInTheDocument();
        });

        it('sends a code the Hub turned down once, though it reads the app again on every check', async () => {
          // Only the poll's clock: the app's answer comes through a module import, which takes real time.
          vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
          // The app reads a data directory that is not this Hub's. Each wrong code counts towards the lockout.
          shell.hubSetupCode = 'WRNG-C0DE';
          readSetupCode();
          hubWithSetupCode('ABCD-EFGH');

          render(<DeviceRegistrationPage />);
          await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent(/not right/i));
          for (let poll = 0; poll < 4; poll++) {
            await act(async () => {
              await vi.advanceTimersByTimeAsync(5_000);
            });
            await act(async () => {
              await new Promise((resolve) => setTimeout(resolve, 20));
            });
          }

          const checks = fetchDeviceRegistrationInfoResult.mock.calls.map(([code]) => code);
          expect(checks.length).toBeGreaterThan(3);
          expect(checks.filter((code) => code === 'WRNG-C0DE')).toHaveLength(1);
          expect(getRegistrationSetupCode()).toBeNull();
          expect(screen.getByRole('alert')).toHaveTextContent(/not right/i);
        });
      });
    });
  });

  it('submits pairing without immediate navigation when status remains unregistered', async () => {
    render(<DeviceRegistrationPage />);
    await flushAsyncWork();

    expect(screen.getByRole('heading', { name: 'Step 2: Connect this device' })).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText('Enter pairing code:'), { target: { value: 'ABC123' } });
    fireEvent.click(screen.getByRole('button', { name: 'Register' }));

    await waitFor(() => {
      expect(pairWithCode).toHaveBeenCalledWith('ABC123', { confirmMove: false });
    });

    expect(navigate).not.toHaveBeenCalled();
  });

  it('does not show the state drift dialog while pairing is in progress', async () => {
    fetchRegistrationStateDrift.mockImplementation(async () => {
      if (pairWithCode.mock.calls.length > 0) {
        return {
          detected: true,
          hardwareDeviceId: 'device-123',
          localRegistered: false,
          portalDeviceActive: true,
          staleAppEnvDeviceIds: [],
          hasStaleTunnelToken: false,
          signals: [{ reason: 'local_unregistered_portal_active' }],
        };
      }
      return { detected: false, signals: [] };
    });

    render(<DeviceRegistrationPage />);
    await flushAsyncWork();

    fireEvent.change(screen.getByLabelText('Enter pairing code:'), { target: { value: 'ABC123' } });
    fireEvent.click(screen.getByRole('button', { name: 'Register' }));

    await waitFor(() => {
      expect(pairWithCode).toHaveBeenCalledWith('ABC123', { confirmMove: false });
    });

    expect(screen.queryByRole('heading', { name: 'Reconnect this Hub' })).not.toBeInTheDocument();
  });

  it('keeps the error from a failed pairing in view instead of opening Reconnect this Hub over it', async () => {
    vi.useFakeTimers();
    const portalTimeout =
      'CI Portal did not answer in time. It may still be provisioning this Hub, or this machine may not be reaching it. Get a new pairing code before trying again.';
    pairWithCode.mockResolvedValue({ ok: true, status: 200, data: { success: false, message: portalTimeout } });
    // The attempt reached the Portal, so the drift checks after it find the device there.
    fetchRegistrationStateDrift.mockImplementation(async () =>
      pairWithCode.mock.calls.length > 0 ? { ...PORTAL_ACCEPTS_KEY_DRIFT } : { detected: false, signals: [] },
    );

    render(<DeviceRegistrationPage />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    fireEvent.change(screen.getByLabelText('Enter pairing code:'), { target: { value: 'ABC123' } });
    fireEvent.click(screen.getByRole('button', { name: 'Register' }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(screen.getByText(portalTimeout)).toBeInTheDocument();

    // Two status polls go by, and both find drift.
    const driftChecksBefore = fetchRegistrationStateDrift.mock.calls.length;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    expect(fetchRegistrationStateDrift.mock.calls.length).toBe(driftChecksBefore + 2);
    expect(screen.queryByRole('heading', { name: 'Reconnect this Hub' })).not.toBeInTheDocument();
    expect(screen.getByText(portalTimeout)).toBeInTheDocument();

    // Once the person starts on a new code, the dialog asks for its choice again.
    fireEvent.change(screen.getByLabelText('Enter pairing code:'), { target: { value: 'XYZ789' } });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_000);
    });
    expect(screen.getByRole('heading', { name: 'Reconnect this Hub' })).toBeInTheDocument();
  });

  it('leaves Reconnect this Hub closed when a drift check started before Register answers during the attempt', async () => {
    vi.useFakeTimers();
    const portalTimeout =
      'CI Portal did not answer in time. It may still be provisioning this Hub, or this machine may not be reaching it. Get a new pairing code before trying again.';
    let answerPairing: (result: { ok: boolean; status: number; data: { success: boolean; message: string } }) => void = () => {};
    pairWithCode.mockImplementation(
      () =>
        new Promise((resolve) => {
          answerPairing = resolve;
        }),
    );

    render(<DeviceRegistrationPage />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });

    // The next poll's drift check is still waiting for the Portal when the person presses Register.
    let answerDriftCheck: (drift: typeof PORTAL_ACCEPTS_KEY_DRIFT) => void = () => {};
    fetchRegistrationStateDrift.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          answerDriftCheck = resolve;
        }),
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_000);
    });
    expect(fetchRegistrationStateDrift).toHaveBeenCalledTimes(2);
    fireEvent.change(screen.getByLabelText('Enter pairing code:'), { target: { value: 'ABC123' } });
    fireEvent.click(screen.getByRole('button', { name: 'Register' }));

    // It answers mid-attempt: the attempt reached the Portal, so it finds the device there.
    await act(async () => {
      answerDriftCheck({ ...PORTAL_ACCEPTS_KEY_DRIFT });
      await vi.advanceTimersByTimeAsync(0);
    });
    await act(async () => {
      answerPairing({ ok: true, status: 200, data: { success: false, message: portalTimeout } });
      await vi.advanceTimersByTimeAsync(0);
    });

    expect(screen.getByText(portalTimeout)).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Reconnect this Hub' })).not.toBeInTheDocument();
  });

  it('shows the state drift dialog when local and portal registration disagree', async () => {
    fetchRegistrationStateDrift.mockResolvedValue({
      detected: true,
      hardwareDeviceId: 'device-123',
      localRegistered: false,
      portalDeviceActive: true,
      staleAppEnvDeviceIds: ['old-device-id'],
      hasStaleTunnelToken: false,
      signals: [{ reason: 'local_unregistered_portal_active' }],
    });

    render(<DeviceRegistrationPage />);

    expect(await screen.findByRole('heading', { name: 'Reconnect this Hub' })).toBeInTheDocument();
    expect(screen.getByTestId('drift-setup-new')).toBeInTheDocument();
    expect(screen.getByTestId('drift-restore')).toBeInTheDocument();
  });

  it('offers a move to another organization while the Portal still accepts this Hub key', async () => {
    fetchRegistrationStateDrift.mockResolvedValue({ ...PORTAL_ACCEPTS_KEY_DRIFT });

    render(<DeviceRegistrationPage />);

    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText('Move to another organization')).toBeInTheDocument();
    expect(within(dialog).getByTestId('drift-move')).toHaveTextContent('Move this device');
    // Restore stays the recommendation: most people reconnect where the Hub already is.
    expect(within(dialog).getByTestId('drift-move')).toHaveAttribute('data-recommended', 'false');
    expect(within(dialog).getByTestId('drift-restore')).toHaveAttribute('data-recommended', 'true');
  });

  it('offers no move while the Portal cannot say whether it accepts this Hub key', async () => {
    fetchRegistrationStateDrift.mockResolvedValue({
      ...PORTAL_ACCEPTS_KEY_DRIFT,
      portalDeviceActive: null,
      signals: [{ reason: 'stale_tunnel_token' }],
    });

    render(<DeviceRegistrationPage />);

    expect(await screen.findByRole('heading', { name: 'Reconnect this Hub' })).toBeInTheDocument();
    expect(screen.queryByTestId('drift-move')).not.toBeInTheDocument();
  });

  it('offers no move to a Hub paired before move keys', async () => {
    // The Portal accepts its device key, but moving also takes the move key a later pairing hands out.
    fetchRegistrationStateDrift.mockResolvedValue({ ...PORTAL_ACCEPTS_KEY_DRIFT, hasMoveKey: false });

    render(<DeviceRegistrationPage />);

    expect(await screen.findByTestId('drift-restore')).toBeInTheDocument();
    expect(screen.queryByTestId('drift-move')).not.toBeInTheDocument();
  });

  it('explains where a move code comes from once Move is chosen, keeping the key and restoring no apps', async () => {
    const registrationUrl =
      'https://portal.example.com/device/register?device_id=device-123&callback_url=http%3A%2F%2Flocalhost%3A5002%2Fdevice-registration';
    fetchDeviceRegistrationInfoResult.mockResolvedValue(deviceInfo({ registration_url: registrationUrl }));
    fetchRegistrationStateDrift.mockResolvedValue({ ...PORTAL_ACCEPTS_KEY_DRIFT });

    render(<DeviceRegistrationPage />);

    fireEvent.click(await screen.findByTestId('drift-move'));

    expect(
      await screen.findByText(
        "In your CI Account, switch to the organization you're moving this Hub to, choose Add Device, and enter the pairing code below. You'll be asked to confirm the move.",
      ),
    ).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Reconnect this Hub' })).not.toBeInTheDocument();
    // The code comes from Add Device in the other organization, not from this device's menu.
    expect(screen.getByRole('link', { name: 'Sign in to CI Account' })).toHaveAttribute('href', registrationUrl);
    // Start fresh would throw away the key a move needs; a restore would look for apps the new organization does not have.
    expect(prepareFreshRegistrationDetailed).not.toHaveBeenCalled();
    expect(markRegistrationRestoreIntentDetailed).not.toHaveBeenCalled();
    expect(sessionStorage.getItem('ci-hub-registration-drift-choice')).toBe('move');
  });

  it('offers no close button on Reconnect this Hub, which only a choice can close', async () => {
    fetchRegistrationStateDrift.mockResolvedValue({
      detected: true,
      hardwareDeviceId: 'device-123',
      localRegistered: false,
      portalDeviceActive: null,
      staleAppEnvDeviceIds: [],
      hasStaleTunnelToken: true,
      signals: [{ reason: 'stale_tunnel_token' }],
    });

    render(<DeviceRegistrationPage />);

    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByRole('heading', { name: 'Reconnect this Hub' })).toBeInTheDocument();
    expect(within(dialog).queryByRole('button', { name: 'Close' })).not.toBeInTheDocument();
  });

  describe('when the Portal refuses the pairing', () => {
    const PORTAL_PROOF_TEXT =
      'That device is already paired. Send its current device key to re-pair it, or ask an owner or admin to re-register it first.';

    async function submitRefusedPairing(data: Record<string, unknown>) {
      pairWithCode.mockResolvedValue({ ok: true, status: 201, data: { success: false, ...data } });

      render(<DeviceRegistrationPage />);
      fireEvent.change(await screen.findByLabelText('Enter pairing code:'), { target: { value: 'ABC123' } });
      fireEvent.click(screen.getByRole('button', { name: 'Register' }));

      await waitFor(() => {
        expect(pairWithCode).toHaveBeenCalledWith('ABC123', { confirmMove: false });
      });
    }

    it('asks before moving a Hub another organization holds, and moves it on yes', async () => {
      await submitRefusedPairing({
        message: 'This Hub is registered to another organization.',
        code: 'DEVICE_MOVE_CONFIRMATION_REQUIRED',
        organizationName: 'Studio',
      });

      const dialog = await screen.findByTestId('registration-move-dialog');

      expect(within(dialog).getByRole('heading', { name: 'Move this Hub to Studio?' })).toBeInTheDocument();
      // Asking is not a failure: nothing changed yet.
      expect(toast.error).not.toHaveBeenCalled();

      pairWithCode.mockResolvedValue({ ok: true, status: 201, data: { success: true, domain: 'example.com', subdomain: 'hub' } });
      fireEvent.click(within(dialog).getByRole('button', { name: 'Move it here' }));

      await waitFor(() => {
        expect(pairWithCode).toHaveBeenLastCalledWith('ABC123', { confirmMove: true });
      });
      await waitFor(() => {
        expect(screen.queryByTestId('registration-move-dialog')).not.toBeInTheDocument();
      });
    });

    it('moves nothing when the person cancels the move', async () => {
      await submitRefusedPairing({ message: 'This Hub is registered to another organization.', code: 'DEVICE_MOVE_CONFIRMATION_REQUIRED' });

      const dialog = await screen.findByTestId('registration-move-dialog');

      expect(within(dialog).getByRole('heading', { name: 'Move this Hub to this organization?' })).toBeInTheDocument();
      fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));

      await waitFor(() => {
        expect(screen.queryByTestId('registration-move-dialog')).not.toBeInTheDocument();
      });
      expect(pairWithCode).toHaveBeenCalledTimes(1);
    });

    it('opens Reconnect this Hub over a stored choice and recommends Restore when the Portal already has this device', async () => {
      // The earlier choice led to this refusal, so it must not keep the dialog closed.
      sessionStorage.setItem('ci-hub-registration-drift-choice', 'restore');

      await submitRefusedPairing({ message: PORTAL_PROOF_TEXT, code: 'DEVICE_PROOF_REQUIRED' });

      expect(await screen.findByRole('heading', { name: 'Reconnect this Hub' })).toBeInTheDocument();
      expect(
        screen.getByText(
          'Your CI Account already has a device for this computer, but this Hub no longer has the key that links it to that device. Choose how to reconnect.',
        ),
      ).toBeInTheDocument();
      expect(screen.getByTestId('drift-restore')).toHaveAttribute('data-recommended', 'true');
      expect(screen.getByTestId('drift-setup-new')).toHaveAttribute('data-recommended', 'false');
      expect(
        screen.getByText(
          'Clear local setup data and add this Hub as a new device. First, an owner or admin must delete the old device in your CI Account. Deleting it removes its web addresses and apps.',
        ),
      ).toBeInTheDocument();
      expect(screen.queryByText(PORTAL_PROOF_TEXT)).not.toBeInTheDocument();
      expect(toast.error).not.toHaveBeenCalled();
    });

    it('offers no move once the Hub has failed to prove it is the device', async () => {
      // Move was chosen, and the Portal then refused the key: only that key moves this Hub, so offering
      // the move again could only fail again.
      sessionStorage.setItem('ci-hub-registration-drift-choice', 'move');
      fetchRegistrationStateDrift.mockResolvedValue({ ...PORTAL_ACCEPTS_KEY_DRIFT });

      await submitRefusedPairing({ message: PORTAL_PROOF_TEXT, code: 'DEVICE_PROOF_REQUIRED' });

      expect(await screen.findByRole('heading', { name: 'Reconnect this Hub' })).toBeInTheDocument();
      expect(screen.getByTestId('drift-restore')).toBeInTheDocument();
      expect(screen.queryByTestId('drift-move')).not.toBeInTheDocument();
    });

    it('explains how to get a restore code once Restore is chosen', async () => {
      await submitRefusedPairing({ message: PORTAL_PROOF_TEXT, code: 'DEVICE_PROOF_REQUIRED' });

      fireEvent.click(await screen.findByTestId('drift-restore'));

      expect(
        await screen.findByText("In your CI Account, open this computer's device menu, choose Regenerate pairing code, and enter the code below."),
      ).toBeInTheDocument();
      expect(markRegistrationRestoreIntentDetailed).toHaveBeenCalled();
      expect(screen.queryByRole('heading', { name: 'Reconnect this Hub' })).not.toBeInTheDocument();
      expect(screen.queryByText('Your CI Account already has a device for this computer. Choose how to reconnect it.')).not.toBeInTheDocument();
    });

    it('tells the person to delete the old device first once Start fresh is chosen', async () => {
      await submitRefusedPairing({ message: PORTAL_PROOF_TEXT, code: 'DEVICE_PROOF_REQUIRED' });

      fireEvent.click(await screen.findByTestId('drift-setup-new'));

      expect(
        await screen.findByText(
          "Before you pair this Hub as a new device, an owner or admin must delete this computer's old device in your CI Account. Deleting it removes its web addresses and apps.",
        ),
      ).toBeInTheDocument();
      expect(prepareFreshRegistrationDetailed).toHaveBeenCalled();
    });

    it('explains that another organization has to delete the device, without opening the dialog', async () => {
      await submitRefusedPairing({
        message: 'That device is already registered to another organisation. It has to be removed there before it can be paired here.',
        code: 'DEVICE_REGISTERED_ELSEWHERE',
      });

      const guidance =
        'This computer belongs to another organization. An owner or admin in that organization must delete it before you can pair it here.';
      expect(await screen.findByText(guidance)).toBeInTheDocument();
      expect(toast.error).toHaveBeenCalledWith(guidance);
      expect(screen.queryByRole('heading', { name: 'Reconnect this Hub' })).not.toBeInTheDocument();
    });

    it('explains that the code belongs to a different device', async () => {
      await submitRefusedPairing({ message: 'Pairing code is for another device', code: 'PAIRING_CODE_WRONG_DEVICE' });

      expect(
        await screen.findByText(
          "This pairing code was made for a different device. In your CI Account, open this computer's device menu, choose Regenerate pairing code, and enter that code.",
        ),
      ).toBeInTheDocument();
      expect(screen.queryByText('Pairing code is for another device')).not.toBeInTheDocument();
    });

    it('keeps the Portal message when the refusal has no code this page knows', async () => {
      // Older Portals send no code for some refusals, and proxies in front of the Portal send none at all.
      await submitRefusedPairing({ message: 'That pairing code is no longer valid. Ask for a new one.' });

      expect(await screen.findByText('That pairing code is no longer valid. Ask for a new one.')).toBeInTheDocument();
      expect(toast.error).toHaveBeenCalledWith('That pairing code is no longer valid. Ask for a new one.');
      expect(screen.queryByRole('heading', { name: 'Reconnect this Hub' })).not.toBeInTheDocument();
    });

    it('keeps the Portal message for an unknown code', async () => {
      await submitRefusedPairing({ message: 'Something new went wrong.', code: 'SOMETHING_NEW' });

      expect(await screen.findByText('Something new went wrong.')).toBeInTheDocument();
    });
  });

  it('keeps Start fresh recommended for leftovers while the Portal cannot say whether it has this device', async () => {
    fetchRegistrationStateDrift.mockResolvedValue({
      detected: true,
      hardwareDeviceId: 'device-123',
      localRegistered: false,
      portalDeviceActive: null,
      staleAppEnvDeviceIds: [],
      hasStaleTunnelToken: true,
      signals: [{ reason: 'stale_tunnel_token' }],
    });

    render(<DeviceRegistrationPage />);

    expect(await screen.findByRole('heading', { name: 'Reconnect this Hub' })).toBeInTheDocument();
    expect(screen.getByTestId('drift-setup-new')).toHaveAttribute('data-recommended', 'true');
    expect(screen.getByTestId('drift-restore')).toHaveAttribute('data-recommended', 'false');
    expect(
      screen.getByText(
        'Clear local setup data and add this Hub as a new device. If your CI Account still has a device for this computer, an owner or admin must delete it first. Deleting it removes its web addresses and apps.',
      ),
    ).toBeInTheDocument();
  });

  it('renders the re-pair form instead of bouncing to login when the public tunnel is degraded', async () => {
    fetchRegistrationStatusResult.mockResolvedValue({
      ok: true,
      status: 200,
      data: { phase: 'degraded', registered: true, degradedReasons: ['tunnel_token_missing'] },
    });

    render(<DeviceRegistrationPage />);

    // The pairing form renders so the user can re-pair...
    expect(await screen.findByLabelText('Enter pairing code:')).toBeInTheDocument();
    // ...with an explanation of why remote access needs attention...
    expect(screen.getByText(/public URL is offline/i)).toBeInTheDocument();
    // ...device info is loaded so the device ID is shown (not stuck "Loading device ID...")...
    expect(await screen.findByText('device-123')).toBeInTheDocument();
    // ...and the page does NOT auto-bounce to the local app.
    expect(navigate).not.toHaveBeenCalled();
  });

  it('points the login button at Portal home (not the Add Device intent URL) after choosing restore', async () => {
    fetchDeviceRegistrationInfoResult.mockResolvedValue(
      deviceInfo({
        registration_url:
          'https://portal.example.com/device/register?device_id=device-123&callback_url=http%3A%2F%2Flocalhost%3A5002%2Fdevice-registration',
      }),
    );
    fetchRegistrationStateDrift.mockResolvedValue({
      detected: true,
      hardwareDeviceId: 'device-123',
      localRegistered: false,
      portalDeviceActive: true,
      staleAppEnvDeviceIds: ['old-device-id'],
      hasStaleTunnelToken: false,
      signals: [{ reason: 'local_unregistered_portal_active' }],
    });

    render(<DeviceRegistrationPage />);

    fireEvent.click(await screen.findByTestId('drift-restore'));

    await waitFor(() => {
      expect(markRegistrationRestoreIntentDetailed).toHaveBeenCalled();
    });

    await waitFor(() => {
      expect(screen.getByRole('link', { name: 'Sign in to CI Account' })).toHaveAttribute('href', 'https://portal.example.com/home');
    });
  });

  describe('pairing links from the desktop app', () => {
    // Portal spends a code on its first use. A copy of the link left behind was submitted again the
    // next time this screen opened in the same session, and failed with "no longer valid".
    const win = window as unknown as Record<string, unknown>;
    const STASH_KEY = 'ci-hub.pending-pairing-code';

    beforeEach(() => {
      win.__TAURI_INTERNALS__ = {};
      shell.parkedPairingCode = null;
      shell.pairListeners = [];
    });

    afterEach(() => {
      delete win.__TAURI_INTERNALS__;
    });

    /** The link's code waits in a dialog: says yes to it, and to nothing else. */
    async function pairWithLinkCode(code: string) {
      const dialog = await screen.findByTestId('registration-link-code-dialog');
      expect(within(dialog).getByTestId('registration-link-code')).toHaveTextContent(code);
      expect(pairWithCode).not.toHaveBeenCalled();
      fireEvent.click(within(dialog).getByRole('button', { name: 'Pair with this code' }));
    }

    async function openScreenAgain() {
      render(<DeviceRegistrationPage />);
      expect(await screen.findByRole('heading', { name: 'Step 2: Connect this device' })).toBeInTheDocument();
      await flushAsyncWork();
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 50));
      });
    }

    it('never pairs because a link arrived: it asks, and Cancel pairs nothing and empties the box', async () => {
      // Anyone can write a cihub://pair link, and an unpaired desktop Hub supplies its own setup code.
      const first = render(<DeviceRegistrationPage />);
      await waitFor(() => expect(shell.pairListeners.length).toBeGreaterThan(0));

      act(() => openPairingLink('ABC123'));
      const dialog = await screen.findByTestId('registration-link-code-dialog');
      await flushAsyncWork();
      expect(pairWithCode).not.toHaveBeenCalled();

      fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
      await waitFor(() => expect(screen.queryByTestId('registration-link-code-dialog')).not.toBeInTheDocument());
      expect(screen.getByLabelText('Enter pairing code:')).toHaveValue('');
      expect(pairWithCode).not.toHaveBeenCalled();

      first.unmount();
      await openScreenAgain();
      expect(pairWithCode).not.toHaveBeenCalled();
    });

    it('submits a link opened on this screen once, and leaves no copy for the next visit', async () => {
      const first = render(<DeviceRegistrationPage />);
      await waitFor(() => expect(shell.pairListeners.length).toBeGreaterThan(0));

      act(() => openPairingLink('ABC123'));
      await pairWithLinkCode('ABC123');

      await waitFor(() => expect(pairWithCode).toHaveBeenCalledWith('ABC123', { confirmMove: false }));
      await waitFor(() => expect(shell.parkedPairingCode).toBeNull());
      expect(sessionStorage.getItem(STASH_KEY)).toBeNull();

      first.unmount();
      await openScreenAgain();
      expect(pairWithCode).toHaveBeenCalledTimes(1);
    });

    it('submits a link delivered twice once, and keeps no copy of the second delivery', async () => {
      const first = render(<DeviceRegistrationPage />);
      await waitFor(() => expect(shell.pairListeners.length).toBeGreaterThan(0));

      act(() => openPairingLink('ABC123'));
      await pairWithLinkCode('ABC123');
      await waitFor(() => expect(pairWithCode).toHaveBeenCalledWith('ABC123', { confirmMove: false }));
      // Linux and Windows hand the app every link twice.
      act(() => openPairingLink('ABC123'));

      await waitFor(() => expect(shell.parkedPairingCode).toBeNull());
      await waitFor(() => expect(sessionStorage.getItem(STASH_KEY)).toBeNull());

      first.unmount();
      await openScreenAgain();
      expect(pairWithCode).toHaveBeenCalledTimes(1);
    });

    it('submits a link that arrived before this screen opened once, and leaves no copy', async () => {
      // The shell parked it, and the app-wide listener stashed it.
      shell.parkedPairingCode = 'DEF456';
      sessionStorage.setItem(STASH_KEY, 'DEF456');

      const first = render(<DeviceRegistrationPage />);
      await pairWithLinkCode('DEF456');

      await waitFor(() => expect(pairWithCode).toHaveBeenCalledWith('DEF456', { confirmMove: false }));
      await waitFor(() => expect(sessionStorage.getItem(STASH_KEY)).toBeNull());
      expect(shell.parkedPairingCode).toBeNull();

      first.unmount();
      await openScreenAgain();
      expect(pairWithCode).toHaveBeenCalledTimes(1);
    });

    it('does not resubmit a refused code, or repeat its error, on the next visit', async () => {
      pairWithCode.mockResolvedValue({
        ok: true,
        status: 201,
        data: { success: false, message: 'That pairing code is no longer valid. Ask for a new one.' },
      });
      const first = render(<DeviceRegistrationPage />);
      await waitFor(() => expect(shell.pairListeners.length).toBeGreaterThan(0));

      act(() => openPairingLink('GHI789'));
      await pairWithLinkCode('GHI789');

      await waitFor(() => expect(toast.error).toHaveBeenCalledWith('That pairing code is no longer valid. Ask for a new one.'));
      // The code stays in the box, so Register can still retry it by hand.
      expect(screen.getByLabelText('Enter pairing code:')).toHaveValue('GHI789');

      first.unmount();
      await openScreenAgain();
      expect(pairWithCode).toHaveBeenCalledTimes(1);
      expect(toast.error).toHaveBeenCalledTimes(1);
    });
  });
});
