import { render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { useRegistrationStatus } = vi.hoisted(() => ({
  useRegistrationStatus: vi.fn(),
}));

vi.mock('@/lib/hooks/use-registration-status', () => ({
  useRegistrationStatus: (options?: unknown) => useRegistrationStatus(options),
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

import { PortalRejectedSignInNotice, SIGN_IN_PAGE_STATUS_POLL_MS } from './portal-rejected-sign-in-notice';

const withStatus = (phase: string | undefined, degradedReasons: string[] = []) =>
  useRegistrationStatus.mockReturnValue({ data: phase ? { phase, registered: true, degradedReasons } : undefined });

describe('PortalRejectedSignInNotice', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  // The banner that says this lives behind the sign-in. The people it stops never got past this page.
  it('tells the sign-in page that Portal refuses this Hub and how an owner or admin pairs it again', () => {
    withStatus('degraded', ['portal_rejected']);

    render(<PortalRejectedSignInNotice />);

    const notice = screen.getByTestId('login-portal-rejected');
    expect(notice).toHaveTextContent('AUTH_LOGIN_PORTAL_REJECTED_TITLE');
    expect(notice).toHaveTextContent('AUTH_LOGIN_PORTAL_REJECTED_MESSAGE');
    expect(notice).toHaveTextContent('cihub register --code <code>');
    expect(notice).toHaveAttribute('role', 'status');
  });

  it('asks for the status gently, since anyone who reaches the page can open it', () => {
    withStatus('publicly_ready');

    render(<PortalRejectedSignInNotice />);

    expect(useRegistrationStatus).toHaveBeenCalledWith({ pollMs: SIGN_IN_PAGE_STATUS_POLL_MS });
    expect(SIGN_IN_PAGE_STATUS_POLL_MS).toBeGreaterThanOrEqual(30_000);
  });

  it.each([
    ['a Hub in good standing', 'publicly_ready', []],
    ['a Hub whose status has not loaded', undefined, []],
    ['check-ins that are failing but may recover', 'degraded', ['cloud_validation_failed']],
    ['a lost tunnel token', 'degraded', ['tunnel_token_missing']],
  ])('stays away for %s', (_name, phase, reasons) => {
    withStatus(phase, reasons);

    render(<PortalRejectedSignInNotice />);

    expect(screen.queryByTestId('login-portal-rejected')).toBeNull();
  });
});
