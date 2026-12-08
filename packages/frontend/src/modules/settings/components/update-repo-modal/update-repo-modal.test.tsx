import { render, screen, userEvent, waitFor, within } from '@/tests/test-utils';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { UpdateRepoModal } from './update-repo-modal';

const { pullAppStores, toastSuccess, toastError } = vi.hoisted(() => ({
  pullAppStores: vi.fn(),
  toastSuccess: vi.fn(),
  toastError: vi.fn(),
}));

vi.mock('@/api-client/sdk.gen', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/api-client/sdk.gen')>()),
  pullAppStores,
}));

vi.mock('sonner', () => ({
  toast: { success: toastSuccess, error: toastError },
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

async function clickUpdate(queryClient = new QueryClient()) {
  render(
    <QueryClientProvider client={queryClient}>
      <UpdateRepoModal />
    </QueryClientProvider>,
  );
  await userEvent.click(screen.getByRole('button', { name: 'COMMON_UPDATE' }));
  const dialog = await screen.findByRole('dialog');
  await userEvent.click(within(dialog).getByRole('button', { name: 'COMMON_UPDATE' }));
  return dialog;
}

describe('UpdateRepoModal', () => {
  beforeEach(() => {
    pullAppStores.mockReset();
    toastSuccess.mockReset();
    toastError.mockReset();
  });

  it('says where the stores come from, not GitHub', async () => {
    render(
      <QueryClientProvider client={new QueryClient()}>
        <UpdateRepoModal />
      </QueryClientProvider>,
    );
    await userEvent.click(screen.getByRole('button', { name: 'COMMON_UPDATE' }));

    expect(within(await screen.findByRole('dialog')).getByText('SETTINGS_ACTIONS_UPDATE_APP_STORES_MODAL_SUBTITLE')).toBeInTheDocument();
  });

  it('says the stores were updated and closes when every store was pulled', async () => {
    pullAppStores.mockResolvedValue({ data: { success: true } });

    await clickUpdate();

    await waitFor(() => expect(toastSuccess).toHaveBeenCalledWith('SETTINGS_ACTIONS_UPDATE_REPO_SUCCESS'));
    expect(toastError).not.toHaveBeenCalled();
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  });

  // The Hub answers 201 `{ success: false }` when a store couldn't be pulled, such as with Portal down.
  it('reports a failure and stays open when the Hub says a store could not be pulled', async () => {
    pullAppStores.mockResolvedValue({ data: { success: false } });

    const dialog = await clickUpdate();

    await waitFor(() => expect(toastError).toHaveBeenCalledWith('APP_STORES_UPDATE_ERROR'));
    expect(toastSuccess).not.toHaveBeenCalled();
    expect(dialog).toBeInTheDocument();
  });

  // Settings > App Stores and the App Store page refresh their lists after a pull. This dialog did not, so the
  // store kept showing the catalog from before the update.
  it.each([
    ['every store was pulled', { success: true }],
    ['a store could not be pulled', { success: false }],
  ])('refreshes the store catalog when %s', async (_label, data) => {
    pullAppStores.mockResolvedValue({ data });
    const queryClient = new QueryClient();
    const invalidate = vi.spyOn(queryClient, 'invalidateQueries');

    await clickUpdate(queryClient);

    await waitFor(() => expect(invalidate).toHaveBeenCalledWith({ predicate: expect.any(Function) }));
  });

  it('says Portal could not be reached when that is why', async () => {
    pullAppStores.mockResolvedValue({ data: { success: false, message: 'APP_STORES_UPDATE_PORTAL_UNREACHABLE' } });

    await clickUpdate();

    await waitFor(() => expect(toastError).toHaveBeenCalledWith('APP_STORES_UPDATE_PORTAL_UNREACHABLE'));
    expect(toastSuccess).not.toHaveBeenCalled();
  });
});
