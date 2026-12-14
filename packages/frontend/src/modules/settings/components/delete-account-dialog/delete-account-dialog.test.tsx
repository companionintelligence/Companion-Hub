import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { openExternal } from '@/lib/helpers/open-external';
import { OidcCancelledError } from '@/modules/mobile-connect/oidc';
import { AccountDeletionError, DEFAULT_PORTAL_URL } from '@/modules/mobile-connect/portal-client';
import { DeleteAccountDialog } from './delete-account-dialog';
import { endSessionOnThisPhone } from './delete-account-flow';

const oidc = vi.hoisted(() => ({ signInToPortal: vi.fn(), exchangePortalSignIn: vi.fn() }));
vi.mock('@/modules/mobile-connect/oidc', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/modules/mobile-connect/oidc')>()),
  signInToPortal: (...args: unknown[]) => oidc.signInToPortal(...args),
  exchangePortalSignIn: (...args: unknown[]) => oidc.exchangePortalSignIn(...args),
}));

const portal = vi.hoisted(() => ({ readAccountDeletionPreview: vi.fn(), deleteCompanionAccount: vi.fn() }));
vi.mock('@/modules/mobile-connect/portal-client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/modules/mobile-connect/portal-client')>()),
  readAccountDeletionPreview: (...args: unknown[]) => portal.readAccountDeletionPreview(...args),
  deleteCompanionAccount: (...args: unknown[]) => portal.deleteCompanionAccount(...args),
}));

vi.mock('./delete-account-flow', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./delete-account-flow')>()),
  endSessionOnThisPhone: vi.fn(async () => undefined),
}));

vi.mock('@/lib/helpers/open-external', () => ({ openExternal: vi.fn(async () => true) }));

function renderDialog() {
  const onOpenChange = vi.fn();
  render(<DeleteAccountDialog open onOpenChange={onOpenChange} />);
  return { onOpenChange };
}

/** Start the flow from its first step and wait for the confirmation field the signed-in account gets. */
async function signInToConfirm() {
  fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
  return screen.findByLabelText('Type owner@example.test to confirm');
}

beforeEach(() => {
  oidc.signInToPortal.mockReset().mockResolvedValue({ portal: DEFAULT_PORTAL_URL, code: 'code-1', verifier: 'verifier-1' });
  oidc.exchangePortalSignIn.mockReset().mockResolvedValue({ accessToken: 'access-1', idToken: null, tokenType: 'Bearer', expiresIn: 3600 });
  portal.readAccountDeletionPreview.mockReset().mockResolvedValue({ email: 'owner@example.test', blockingOrganizations: [] });
  portal.deleteCompanionAccount.mockReset().mockResolvedValue(undefined);
  vi.mocked(endSessionOnThisPhone).mockClear();
  vi.mocked(openExternal).mockClear();
});

describe('DeleteAccountDialog', () => {
  it('explains what is deleted and signs in only after the person continues', () => {
    renderDialog();

    expect(screen.getByText(/permanently deletes your Companion Portal account/i)).toBeInTheDocument();
    expect(oidc.signInToPortal).not.toHaveBeenCalled();
  });

  it('closes from the first step without signing in', () => {
    const { onOpenChange } = renderDialog();

    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));

    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(oidc.signInToPortal).not.toHaveBeenCalled();
  });

  it('deletes the account once the person types its address back', async () => {
    renderDialog();
    const input = await signInToConfirm();
    expect(oidc.signInToPortal).toHaveBeenCalledWith(DEFAULT_PORTAL_URL, expect.objectContaining({ signal: expect.any(AbortSignal) }));

    const confirm = screen.getByRole('button', { name: 'Delete account' });
    expect(confirm).toBeDisabled();

    fireEvent.change(input, { target: { value: 'Owner@Example.test ' } });
    expect(confirm).toBeEnabled();
    fireEvent.click(confirm);

    await waitFor(() => expect(endSessionOnThisPhone).toHaveBeenCalledTimes(1));
    expect(portal.readAccountDeletionPreview).toHaveBeenCalledWith('access-1', DEFAULT_PORTAL_URL);
    expect(portal.deleteCompanionAccount).toHaveBeenCalledWith('access-1', 'owner@example.test', DEFAULT_PORTAL_URL);
  });

  it('lists the organizations that must change hands, and deletes nothing', async () => {
    portal.readAccountDeletionPreview.mockResolvedValue({
      email: 'owner@example.test',
      blockingOrganizations: [{ id: 'org-1', name: 'Acme' }],
    });
    renderDialog();

    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));

    expect(await screen.findByText('Acme')).toBeInTheDocument();
    expect(screen.queryByLabelText(/to confirm/)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Open Companion Portal' }));
    expect(openExternal).toHaveBeenCalledWith('https://hub.ci.computer/user-settings');
    expect(portal.deleteCompanionAccount).not.toHaveBeenCalled();
  });

  it('switches to the blocking organizations when Portal refuses the deletion with 409', async () => {
    portal.deleteCompanionAccount.mockRejectedValue(new AccountDeletionError(409, 'TRANSFER_OWNERSHIP_REQUIRED', [{ id: 'org-2', name: 'Beta' }]));
    renderDialog();
    const input = await signInToConfirm();
    fireEvent.change(input, { target: { value: 'owner@example.test' } });

    fireEvent.click(screen.getByRole('button', { name: 'Delete account' }));

    expect(await screen.findByText('Beta')).toBeInTheDocument();
    expect(endSessionOnThisPhone).not.toHaveBeenCalled();
  });

  it('asks the person to sign in again when Portal does not accept the sign-in', async () => {
    portal.readAccountDeletionPreview.mockRejectedValue(new AccountDeletionError(401, 'UNAUTHORIZED'));
    renderDialog();

    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));

    expect(await screen.findByRole('alert')).toHaveTextContent('Companion Portal did not accept your sign-in. Sign in again to continue.');
    expect(screen.getByRole('button', { name: 'Continue' })).toBeInTheDocument();
  });

  it('keeps the typed address and says the deletion is unconfirmed when Portal does not answer', async () => {
    portal.deleteCompanionAccount.mockRejectedValue(new AccountDeletionError(null, null));
    renderDialog();
    const input = await signInToConfirm();
    fireEvent.change(input, { target: { value: 'owner@example.test' } });

    fireEvent.click(screen.getByRole('button', { name: 'Delete account' }));

    expect(await screen.findByRole('alert')).toHaveTextContent('Could not confirm that the account was deleted. Try again.');
    expect(input).toHaveValue('owner@example.test');
    expect(screen.getByRole('button', { name: 'Delete account' })).toBeEnabled();
    expect(endSessionOnThisPhone).not.toHaveBeenCalled();
  });

  it('reports a server failure and stays on the confirmation', async () => {
    portal.deleteCompanionAccount.mockRejectedValue(new AccountDeletionError(500, null));
    renderDialog();
    const input = await signInToConfirm();
    fireEvent.change(input, { target: { value: 'owner@example.test' } });

    fireEvent.click(screen.getByRole('button', { name: 'Delete account' }));

    expect(await screen.findByRole('alert')).toHaveTextContent('Could not delete your account. Try again.');
    expect(input).toHaveValue('owner@example.test');
    expect(endSessionOnThisPhone).not.toHaveBeenCalled();
  });

  it('shows a failed sign-in and checks nothing with Portal', async () => {
    oidc.signInToPortal.mockRejectedValue(new Error('Token exchange failed (500)'));
    renderDialog();

    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));

    expect(await screen.findByRole('alert')).toHaveTextContent('Could not sign in to Companion Portal. Try again.');
    expect(portal.readAccountDeletionPreview).not.toHaveBeenCalled();
  });

  it('returns to the first step quietly when the person cancels the sign-in', async () => {
    oidc.signInToPortal.mockImplementation(
      (_portalUrl: string, options: { signal: AbortSignal }) =>
        new Promise((_resolve, reject) => {
          options.signal.addEventListener('abort', () => reject(new OidcCancelledError()));
        }),
    );
    renderDialog();
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));

    fireEvent.click(await screen.findByRole('button', { name: 'Cancel' }));

    expect(await screen.findByRole('button', { name: 'Continue' })).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(portal.readAccountDeletionPreview).not.toHaveBeenCalled();
  });
});
