import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

// The Hub's answer to `GET /api/registration/phase`. Only that route is mocked: reading `status`
// instead, which sends Portal a check-in, would fail here.
const { readPhase } = vi.hoisted(() => ({ readPhase: vi.fn() }));

vi.mock('@/api-client/@tanstack/react-query.gen', () => ({
  getPhaseOptions: () => ({ queryKey: ['getPhase'], queryFn: () => readPhase() }),
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

import { PortalRejectedSignInNotice, SIGN_IN_PAGE_STATUS_POLL_MS } from './portal-rejected-sign-in-notice';

const phase = (phase: string, degradedReasons: string[] = []) => ({
  phase,
  degradedReasons,
  registered: phase !== 'starting' && phase !== 'unregistered',
  lastCheckIn: null,
  consecutiveCheckInFailures: 0,
});

function renderNotice() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={queryClient}>
      <PortalRejectedSignInNotice />
    </QueryClientProvider>,
  );
  return queryClient;
}

describe('PortalRejectedSignInNotice', () => {
  beforeEach(() => {
    readPhase.mockReset();
  });

  // The banner that says this lives behind the sign-in. The people it stops never got past this page.
  it('tells the sign-in page that Portal refuses this Hub and how an owner or admin pairs it again', async () => {
    readPhase.mockResolvedValue(phase('degraded', ['portal_rejected']));

    renderNotice();

    const notice = await screen.findByTestId('login-portal-rejected');
    expect(notice).toHaveTextContent('AUTH_LOGIN_PORTAL_REJECTED_TITLE');
    expect(notice).toHaveTextContent('AUTH_LOGIN_PORTAL_REJECTED_MESSAGE');
    expect(notice).toHaveTextContent('cihub register --code <code>');
    expect(notice).toHaveAttribute('role', 'status');
  });

  it('asks for the phase gently, since anyone who reaches the page can open it', async () => {
    readPhase.mockResolvedValue(phase('publicly_ready'));

    const queryClient = renderNotice();

    await vi.waitFor(() => expect(readPhase).toHaveBeenCalledTimes(1));
    expect(queryClient.getQueryCache().find({ queryKey: ['getPhase'] })?.observers[0]?.options.refetchInterval).toBe(SIGN_IN_PAGE_STATUS_POLL_MS);
    expect(SIGN_IN_PAGE_STATUS_POLL_MS).toBeGreaterThanOrEqual(30_000);
  });

  it('goes once the Hub is paired again', async () => {
    readPhase.mockResolvedValue(phase('degraded', ['portal_rejected']));
    const queryClient = renderNotice();
    await screen.findByTestId('login-portal-rejected');

    // `cihub register --code` sets the phase as the pairing finishes, without waiting for a check-in.
    readPhase.mockResolvedValue(phase('locally_ready'));
    await act(() => queryClient.refetchQueries({ queryKey: ['getPhase'] }));

    await waitFor(() => expect(screen.queryByTestId('login-portal-rejected')).toBeNull());
    expect(readPhase).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['a Hub in good standing', 'publicly_ready', []],
    ['a Hub that has just started', 'starting', []],
    ['check-ins that are failing but may recover', 'degraded', ['cloud_validation_failed']],
    ['a lost tunnel token', 'degraded', ['tunnel_token_missing']],
  ])('stays away for %s', async (_name, phaseName, reasons) => {
    readPhase.mockResolvedValue(phase(phaseName, reasons));

    renderNotice();

    await vi.waitFor(() => expect(readPhase).toHaveBeenCalled());
    expect(screen.queryByTestId('login-portal-rejected')).toBeNull();
  });

  it('stays away while the phase has not loaded', () => {
    readPhase.mockReturnValue(new Promise(() => {}));

    renderNotice();

    expect(screen.queryByTestId('login-portal-rejected')).toBeNull();
  });
});
