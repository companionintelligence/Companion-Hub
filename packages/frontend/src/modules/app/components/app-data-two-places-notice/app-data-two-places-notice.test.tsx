import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { toast } from 'sonner';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AppDetails, AppInfo } from '@/types/app.types';
import { AppDataTwoPlacesNotice } from './app-data-two-places-notice';

const { setDataInUse, setOptimisticStatus, invalidateAppQueries } = vi.hoisted(() => ({
  setDataInUse: vi.fn(),
  setOptimisticStatus: vi.fn(),
  invalidateAppQueries: vi.fn(),
}));

vi.mock('@/api-client/@tanstack/react-query.gen', () => ({
  setDataInUseMutation: () => ({ mutationFn: (options: unknown) => setDataInUse(options) }),
}));

vi.mock('@/modules/app/helpers/use-app-status', () => ({
  useAppStatus: () => ({ setOptimisticStatus }),
}));

vi.mock('@/modules/app/helpers/app-sse-cache', () => ({ invalidateAppQueries }));

vi.mock('sonner', () => ({ toast: { error: vi.fn() } }));

const URN = 'ci-openclaw:ci-marketplace';
const info = { urn: URN, name: 'OpenClaw' } as AppInfo;
const usesNewer = { inUse: 'newer', otherPath: 'older-data-2026-12-24', changesAtNextStart: false, canChange: true } as const;

const show = (
  dataInTwoPlaces: Parameters<typeof AppDataTwoPlacesNotice>[0]['dataInTwoPlaces'],
  status: AppDetails['status'] | null = 'running',
  maySwitch = true,
) =>
  render(
    <QueryClientProvider client={new QueryClient()}>
      <AppDataTwoPlacesNotice
        info={info}
        app={status && ({ status } as AppDetails)}
        dataInTwoPlaces={dataInTwoPlaces}
        appDataHostPath="/home/me/app-data/ci-marketplace/ci-openclaw"
        maySwitch={maySwitch}
      />
    </QueryClientProvider>,
  );
const notice = () => screen.getByTestId('app-data-two-places-notice');

describe('AppDataTwoPlacesNotice', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setDataInUse.mockResolvedValue({ restarting: true });
  });

  it('says which data a running app uses and where the other is, and switches with one button', async () => {
    show(usesNewer);

    expect(notice()).toHaveTextContent("An update left this app's data in two places");
    expect(notice()).toHaveTextContent(
      'OpenClaw now uses its newer data, saved since the update. The older data, from before it, is kept in this folder:',
    );
    expect(screen.getByText('/home/me/app-data/ci-marketplace/ci-openclaw/older-data-2026-12-24')).toBeInTheDocument();
    expect(notice()).toHaveTextContent('Switching restarts the app. Nothing is deleted.');

    await userEvent.click(screen.getByRole('button', { name: 'Use the older data' }));

    expect(setDataInUse).toHaveBeenCalledExactlyOnceWith({ path: { urn: URN }, body: { data: 'older' } });
    expect(setOptimisticStatus).toHaveBeenCalledWith('restarting', URN);
    await waitFor(() => expect(invalidateAppQueries).toHaveBeenCalledWith(expect.anything(), URN));
  });

  it('offers the way back once the app uses the older data', async () => {
    show({ inUse: 'older', otherPath: 'newer-data-2026-12-24', changesAtNextStart: false, canChange: true });

    expect(notice()).toHaveTextContent(
      'OpenClaw now uses its older data, from before the update. The newer data, saved since then, is kept in this folder:',
    );
    await userEvent.click(screen.getByRole('button', { name: 'Use the newer data' }));
    expect(setDataInUse).toHaveBeenCalledWith({ path: { urn: URN }, body: { data: 'newer' } });
  });

  it('does not start a stopped app for it, and lets the choice be taken back until its next start', async () => {
    const { unmount } = show(usesNewer, 'stopped');
    expect(notice()).toHaveTextContent('Switching takes effect when the app next starts. Nothing is deleted.');
    await userEvent.click(screen.getByRole('button', { name: 'Use the older data' }));
    expect(setOptimisticStatus).not.toHaveBeenCalled();
    unmount();

    show({ ...usesNewer, changesAtNextStart: true }, 'stopped');
    expect(notice()).toHaveTextContent(
      'OpenClaw switches to its older data, from before the update, when it next starts. That data is in this folder:',
    );
    await userEvent.click(screen.getByRole('button', { name: 'Keep the newer data' }));
    expect(setDataInUse).toHaveBeenLastCalledWith({ path: { urn: URN }, body: { data: 'newer' } });
  });

  it('has no button before the Hub has set one of the two aside, which the next start does', () => {
    show({ inUse: 'newer', otherPath: 'data', changesAtNextStart: false, canChange: false }, 'stopped');

    expect(notice()).toHaveTextContent('/home/me/app-data/ci-marketplace/ci-openclaw/data');
    expect(notice()).toHaveTextContent('When the app next starts, the Hub settles which of the two it uses. You can then switch here.');
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
  });

  it('still says where the other data is to someone who may not switch', () => {
    show(usesNewer, 'running', false);

    expect(notice()).toHaveTextContent('older-data-2026-12-24');
    expect(notice()).not.toHaveTextContent('Switching');
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
  });

  it('waits while the app is busy, and says why the Hub refused', async () => {
    const { unmount } = show(usesNewer, 'starting');
    expect(screen.getByRole('button')).toBeDisabled();
    unmount();

    setDataInUse.mockRejectedValue(Object.assign(new Error('APP_ERROR_OTHER_DATA_GONE'), { intlParams: {} }));
    show(usesNewer);
    await userEvent.click(screen.getByRole('button', { name: 'Use the older data' }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("The app's other data is no longer there. Reload the page to see what it uses."));
    // The restart it showed at once never came, so the page asks what the app does.
    expect(invalidateAppQueries).toHaveBeenCalledWith(expect.anything(), URN);
  });

  it('is not there for any other app, nor for one that is not installed', () => {
    const { container } = show(null);
    expect(container).toBeEmptyDOMElement();
    expect(show(usesNewer, null).container).toBeEmptyDOMElement();
  });
});
