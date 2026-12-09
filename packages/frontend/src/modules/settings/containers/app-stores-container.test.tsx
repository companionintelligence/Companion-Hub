import { render, screen, userEvent, waitFor } from '@/tests/test-utils';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AppStoresContainer } from './app-stores-container';

const { pullAppStores, toastSuccess, toastError } = vi.hoisted(() => ({
  pullAppStores: vi.fn(),
  toastSuccess: vi.fn(),
  toastError: vi.fn(),
}));

vi.mock('@/api-client/sdk.gen', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/api-client/sdk.gen')>()),
  pullAppStores,
  getAllAppStores: vi.fn(async () => ({
    data: { appStores: [{ slug: 'ci-marketplace', name: 'CI Marketplace', enabled: true, url: 'https://portal.example.com/api' }] },
  })),
}));

vi.mock('sonner', () => ({
  toast: { success: toastSuccess, error: toastError },
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

vi.mock('../components/app-stores-table/app-stores-table', () => ({
  AppStoresTable: () => <div>stores</div>,
}));

function renderContainer() {
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <AppStoresContainer />
    </QueryClientProvider>,
  );
}

describe('AppStoresContainer Refresh', () => {
  beforeEach(() => {
    pullAppStores.mockReset();
    toastSuccess.mockReset();
    toastError.mockReset();
  });

  it('says the stores were updated when every store was pulled', async () => {
    pullAppStores.mockResolvedValue({ data: { success: true } });
    renderContainer();

    await userEvent.click(await screen.findByRole('button', { name: 'COMMON_REFRESH' }));

    await waitFor(() => expect(toastSuccess).toHaveBeenCalledWith('APP_STORES_UPDATE_SUCCESS'));
    expect(toastError).not.toHaveBeenCalled();
  });

  // The Hub answers 201 `{ success: false }` when a store couldn't be pulled, such as with Portal down.
  it('reports a failure, not success, when the Hub says a store could not be pulled', async () => {
    pullAppStores.mockResolvedValue({ data: { success: false } });
    renderContainer();

    await userEvent.click(await screen.findByRole('button', { name: 'COMMON_REFRESH' }));

    await waitFor(() => expect(toastError).toHaveBeenCalledWith('APP_STORES_UPDATE_ERROR'));
    expect(toastSuccess).not.toHaveBeenCalled();
  });

  it('says Portal could not be reached when that is why', async () => {
    pullAppStores.mockResolvedValue({ data: { success: false, message: 'APP_STORES_UPDATE_PORTAL_UNREACHABLE' } });
    renderContainer();

    await userEvent.click(await screen.findByRole('button', { name: 'COMMON_REFRESH' }));

    await waitFor(() => expect(toastError).toHaveBeenCalledWith('APP_STORES_UPDATE_PORTAL_UNREACHABLE'));
    expect(toastSuccess).not.toHaveBeenCalled();
  });

  it('reports a failed request as a failure', async () => {
    pullAppStores.mockRejectedValue({ statusCode: 500, message: 'INTERNAL_SERVER_ERROR' });
    renderContainer();

    await userEvent.click(await screen.findByRole('button', { name: 'COMMON_REFRESH' }));

    await waitFor(() => expect(toastError).toHaveBeenCalledWith('APP_STORES_UPDATE_ERROR'));
    expect(toastSuccess).not.toHaveBeenCalled();
  });
});
