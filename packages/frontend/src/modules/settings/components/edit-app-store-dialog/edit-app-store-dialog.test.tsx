import { getAllAppStoresQueryKey } from '@/api-client/@tanstack/react-query.gen';
import { render, screen, userEvent, waitFor } from '@/tests/test-utils';
import type { AppStore } from '@/types/app.types';
import { QueryClient, QueryClientProvider, QueryObserver } from '@tanstack/react-query';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { EditAppStoreDialog } from './edit-app-store-dialog';

const { mutationFn, toastSuccess } = vi.hoisted(() => ({
  mutationFn: vi.fn(async () => ({})),
  toastSuccess: vi.fn(),
}));

vi.mock('@/api-client/@tanstack/react-query.gen', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/api-client/@tanstack/react-query.gen')>()),
  updateAppStoreMutation: () => ({ mutationFn }),
}));

vi.mock('sonner', () => ({
  toast: { success: toastSuccess, error: vi.fn() },
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string, params?: object) => (params ? `${key} ${JSON.stringify(params)}` : key) }),
}));

const APP_STORE: AppStore = { slug: 'ci-marketplace', name: 'CI Marketplace', enabled: true, url: 'https://portal.example.com/api' };
const ALL_STORES_KEY = getAllAppStoresQueryKey();

// The Switch measures itself with ResizeObserver, which jsdom doesn't have.
vi.stubGlobal(
  'ResizeObserver',
  class {
    observe() {}
    unobserve() {}
    disconnect() {}
  },
);

const openDialog = async () => {
  await userEvent.click(screen.getByRole('button', { name: 'COMMON_EDIT' }));
  return screen.findByLabelText('COMMON_NAME');
};

describe('EditAppStoreDialog', () => {
  beforeEach(() => {
    mutationFn.mockClear();
  });

  // The API and the MCP tools refuse the same names: see `app-store-names.http.test.ts` in the backend.
  it.each([
    ['no name', ''],
    ['only spaces', '   '],
    ['17 characters', 'Seventeen letters'],
  ])('asks for another name instead of saving %s', async (_what, typed) => {
    render(
      <QueryClientProvider client={new QueryClient()}>
        <EditAppStoreDialog appStore={APP_STORE} />
      </QueryClientProvider>,
    );

    const name = await openDialog();
    await userEvent.clear(name);
    if (typed) await userEvent.type(name, typed);
    await userEvent.click(screen.getByRole('button', { name: 'COMMON_SAVE' }));

    expect(await screen.findByText('APP_STORE_NAME_ERROR_LENGTH {"max":16}')).toBeInTheDocument();
    expect(mutationFn).not.toHaveBeenCalled();
  });

  it('saves a name without the spaces around it', async () => {
    render(
      <QueryClientProvider client={new QueryClient()}>
        <EditAppStoreDialog appStore={APP_STORE} />
      </QueryClientProvider>,
    );

    const name = await openDialog();
    await userEvent.clear(name);
    await userEvent.type(name, '  Sixteen letters1  ');
    await userEvent.click(screen.getByRole('button', { name: 'COMMON_SAVE' }));

    await waitFor(() => expect(mutationFn).toHaveBeenCalled());
    expect(mutationFn).toHaveBeenCalledWith({ path: { id: APP_STORE.slug }, body: { name: 'Sixteen letters1', enabled: true } }, expect.anything());
  });

  it('forgets what was typed and not saved when it is closed with Escape', async () => {
    render(
      <QueryClientProvider client={new QueryClient()}>
        <EditAppStoreDialog appStore={APP_STORE} />
      </QueryClientProvider>,
    );
    const name = await openDialog();
    await userEvent.type(name, ' with a longer name');
    await userEvent.click(screen.getByRole('switch'));
    await userEvent.click(screen.getByRole('button', { name: 'COMMON_SAVE' }));
    expect(await screen.findByText(/APP_STORE_NAME_ERROR_LENGTH/)).toBeInTheDocument();

    await userEvent.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());

    expect(await openDialog()).toHaveValue('CI Marketplace');
    expect(screen.getByRole('switch')).toBeChecked();
    expect(screen.queryByText(/APP_STORE_NAME_ERROR_LENGTH/)).not.toBeInTheDocument();
  });

  it('refreshes the store list before reporting the save', async () => {
    const queryClient = new QueryClient();
    queryClient.setQueryData(ALL_STORES_KEY, { appStores: [APP_STORE] });
    let finishRefetch = () => {};
    const refetch = vi.fn(
      () =>
        new Promise<{ appStores: AppStore[] }>((resolve) => {
          finishRefetch = () => resolve({ appStores: [{ ...APP_STORE, name: 'Home Shelf' }] });
        }),
    );
    // The observer makes the query active, so invalidating it refetches.
    const unsubscribe = new QueryObserver(queryClient, { queryKey: ALL_STORES_KEY, queryFn: refetch, staleTime: Number.POSITIVE_INFINITY }).subscribe(
      () => {},
    );

    render(
      <QueryClientProvider client={queryClient}>
        <EditAppStoreDialog appStore={APP_STORE} />
      </QueryClientProvider>,
    );

    const name = await openDialog();
    await userEvent.clear(name);
    await userEvent.type(name, 'Home Shelf');
    await userEvent.click(screen.getByRole('button', { name: 'COMMON_SAVE' }));

    await waitFor(() => expect(refetch).toHaveBeenCalled());
    expect(mutationFn).toHaveBeenCalledWith({ path: { id: APP_STORE.slug }, body: { name: 'Home Shelf', enabled: true } }, expect.anything());
    expect(toastSuccess).not.toHaveBeenCalled();
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    expect(screen.getByRole('switch')).toBeDisabled();

    finishRefetch();
    await waitFor(() => expect(toastSuccess).toHaveBeenCalledWith('APP_STORE_EDIT_DIALOG_SUCCESS'));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    unsubscribe();
  });
});
