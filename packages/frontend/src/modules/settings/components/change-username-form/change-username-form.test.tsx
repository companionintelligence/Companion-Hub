import { render, screen, userEvent, waitFor, within } from '@/tests/test-utils';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ChangeUsernameForm } from './change-username-form';

const { mockUseMutation, clearClientHubState } = vi.hoisted(() => ({
  mockUseMutation: vi.fn(),
  clearClientHubState: vi.fn(),
}));

vi.mock('@tanstack/react-query', () => ({
  useMutation: (options: unknown) => mockUseMutation(options),
}));

vi.mock('@/api-client/@tanstack/react-query.gen', () => ({
  changeUsernameMutation: vi.fn(() => ({})),
}));

vi.mock('@/lib/clear-client-hub-state', () => ({ clearClientHubState }));

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

describe('ChangeUsernameForm', () => {
  const assign = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
    mockUseMutation.mockReturnValue({ mutate: vi.fn(), isPending: false });
    Object.defineProperty(window, 'location', {
      value: { ...window.location, assign },
      writable: true,
      configurable: true,
    });
  });

  it('says in words that the password is missing when the dialog is sent with nothing typed', async () => {
    const mutate = vi.fn();
    mockUseMutation.mockReturnValue({ mutate, isPending: false });
    render(<ChangeUsernameForm username="old@example.com" />);

    await userEvent.click(screen.getByRole('button', { name: 'COMMON_CHANGE_USERNAME' }));
    const dialog = await screen.findByRole('dialog');
    await userEvent.click(within(dialog).getByRole('button', { name: 'COMMON_CHANGE_USERNAME' }));

    expect(await within(dialog).findByText('AUTH_FORM_ERROR_PASSWORD_REQUIRED')).toBeInTheDocument();
    // An empty username reads like the sign-in form's empty email, a malformed one like its bad one.
    expect(within(dialog).getByText('AUTH_FORM_ERROR_EMAIL_REQUIRED')).toBeInTheDocument();
    expect(within(dialog).queryByText(/too small|expected string/i)).not.toBeInTheDocument();

    await userEvent.type(within(dialog).getByPlaceholderText('SETTINGS_SECURITY_CHANGE_USERNAME_FORM_NEW_USERNAME'), 'owner@localhost');
    await userEvent.click(within(dialog).getByRole('button', { name: 'COMMON_CHANGE_USERNAME' }));
    expect(await within(dialog).findByText('SETTINGS_SECURITY_CHANGE_USERNAME_FORM_INVALID_USERNAME')).toBeInTheDocument();
    expect(mutate).not.toHaveBeenCalled();
  });

  it('forgets the username and the password when it is closed with Escape', async () => {
    const openDialog = async () => {
      await userEvent.click(screen.getByRole('button', { name: 'COMMON_CHANGE_USERNAME' }));
      const dialog = within(await screen.findByRole('dialog'));
      return {
        username: dialog.getByPlaceholderText('SETTINGS_SECURITY_CHANGE_USERNAME_FORM_NEW_USERNAME'),
        password: dialog.getByPlaceholderText('COMMON_PASSWORD'),
      };
    };
    render(<ChangeUsernameForm username="old@example.com" />);
    const typed = await openDialog();
    await userEvent.type(typed.username, 'new@example.com');
    await userEvent.type(typed.password, 'typed and left');

    await userEvent.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());

    const again = await openDialog();
    expect(again.username).toHaveValue('');
    expect(again.password).toHaveValue('');
  });

  it('signs the client out after a successful change', () => {
    // Changing the username revokes every session for the user, same as the password form. The
    // remembered CI Account address stays: the rename changes only the Hub's record, and password
    // sign-in asks the Portal first, which still knows the account by its old address.
    render(<ChangeUsernameForm username="old@example.com" />);
    const options = mockUseMutation.mock.calls[0]?.[0] as { onSuccess: () => void };

    options.onSuccess();

    expect(clearClientHubState).toHaveBeenCalledWith({ keepPortalEmail: true });
    expect(assign).toHaveBeenCalledWith('/login?signed_out=username_changed');
  });
});
