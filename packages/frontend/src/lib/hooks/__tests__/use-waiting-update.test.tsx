import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderHook, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { apiFetch, askBlocks, version } = vi.hoisted(() => ({
  apiFetch: vi.fn<(path: string) => Promise<Response>>(),
  askBlocks: vi.fn<() => Promise<unknown>>(),
  version: { current: '0.3.26', latest: '0.3.27' },
}));

vi.mock('@/lib/api-fetch', () => ({ apiFetch }));
vi.mock('@/context/app-context', () => ({ useAppContext: () => ({ version: { ...version } }) }));
vi.mock('@/api-client/@tanstack/react-query.gen', () => ({
  getUpdateBlocksOptions: () => ({ queryKey: ['update-blocks'], queryFn: askBlocks }),
}));

import type { UpdateInfo } from '@/lib/update-service';
import { useDesktopUpdateStore } from '@/stores/desktop-update-store';
import { useWaitingUpdate } from '../use-waiting-update';

const NOTHING_BLOCKED = { updateBlockedReason: null, autoUpdateBlockedReason: null, desktopAppUpdatesHub: false, failedUpdate: null };

const person = (manageHub: boolean) =>
  apiFetch.mockImplementation(
    async () => new Response(JSON.stringify({ manageHub }), { status: 200, headers: { 'Content-Type': 'application/json' } }),
  );

const renderWaitingUpdate = () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
  return { client, ...renderHook(() => useWaitingUpdate(), { wrapper }) };
};

/** Every question the hook asks has its answer, so what it says now is final. */
const settled = async (client: QueryClient, queries: number) => {
  await waitFor(() => {
    expect(client.getQueryCache().findAll({ predicate: (query) => query.state.status !== 'pending' })).toHaveLength(queries);
  });
};

describe('useWaitingUpdate', () => {
  beforeEach(() => {
    apiFetch.mockReset();
    askBlocks.mockReset().mockResolvedValue(NOTHING_BLOCKED);
    version.current = '0.3.26';
    version.latest = '0.3.27';
    useDesktopUpdateStore.setState({ update: null });
    person(true);
  });

  it('names the newer version for someone who may install it, and nothing once the Hub runs it', async () => {
    const { result, rerender } = renderWaitingUpdate();
    await waitFor(() => expect(result.current).toBe('0.3.27'));

    version.current = '0.3.27';
    rerender();

    expect(result.current).toBeNull();
  });

  it('says nothing to a member, who has no update button', async () => {
    person(false);
    const { client, result } = renderWaitingUpdate();

    await settled(client, 1);
    expect(result.current).toBeNull();
    expect(askBlocks).not.toHaveBeenCalled();
  });

  // The page a signed-out visitor sees knows no version. Asking there would answer 401 and open the sign-in page.
  it.each([
    ['nothing is newer', '0.3.27', '0.3.27'],
    ['no version is known', '0.0.0', '0.0.0'],
    ['the Hub runs a build without a version', 'development', '0.3.27'],
  ])('asks the Hub nothing while %s', (_when, current, latest) => {
    version.current = current;
    version.latest = latest;

    const { result } = renderWaitingUpdate();

    expect(result.current).toBeNull();
    expect(apiFetch).not.toHaveBeenCalled();
    expect(askBlocks).not.toHaveBeenCalled();
  });

  it('says nothing about a version this Hub refuses', async () => {
    askBlocks.mockResolvedValue({ ...NOTHING_BLOCKED, updateBlockedReason: 'This Hub follows the dev channel.' });
    const { client, result } = renderWaitingUpdate();

    await settled(client, 2);
    expect(result.current).toBeNull();
  });

  it('names it on a Windows Hub, where the page says how the desktop app installs it', async () => {
    askBlocks.mockResolvedValue({ ...NOTHING_BLOCKED, updateBlockedReason: 'The desktop app updates this Hub.', desktopAppUpdatesHub: true });
    const { result } = renderWaitingUpdate();

    await waitFor(() => expect(result.current).toBe('0.3.27'));
  });

  it('says nothing about a version that ran here and did not work, until a newer one is out', async () => {
    askBlocks.mockResolvedValue({ ...NOTHING_BLOCKED, failedUpdate: { version: '0.3.27', reason: 'It did not start.', tried: true } });
    const { client, result, rerender } = renderWaitingUpdate();
    await settled(client, 2);
    expect(result.current).toBeNull();

    version.latest = '0.3.28';
    rerender();

    expect(result.current).toBe('0.3.28');
  });

  it('keeps naming a version that never got to run, because trying again can work', async () => {
    askBlocks.mockResolvedValue({ ...NOTHING_BLOCKED, failedUpdate: { version: '0.3.27', reason: 'The disk is full.', tried: false } });
    const { result } = renderWaitingUpdate();

    await waitFor(() => expect(result.current).toBe('0.3.27'));
  });

  it('names a newer desktop app to everyone at its window, as the Desktop app card does', () => {
    version.latest = version.current;
    useDesktopUpdateStore.setState({ update: { latestVersion: '0.3.28', updateAvailable: true } as UpdateInfo });

    const { result } = renderWaitingUpdate();

    expect(result.current).toBe('0.3.28');
    expect(apiFetch).not.toHaveBeenCalled();
  });

  it('says nothing while the Hub has not said whether it takes the update', async () => {
    askBlocks.mockRejectedValue(new Error('The Hub is restarting'));
    const { client, result } = renderWaitingUpdate();

    await settled(client, 2);
    expect(result.current).toBeNull();
  });
});
