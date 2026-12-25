import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderHook, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TranslatableError } from '@/types/error.types';
import { useMemoryConnection, useMemoryProviderForceGate } from './use-memory-connection';

const h = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
vi.mock('@/api-client/client.gen', () => ({
  client: { get: (...args: unknown[]) => h.get(...args), post: (...args: unknown[]) => h.post(...args) },
}));

const toasts = vi.hoisted(() => ({ error: vi.fn(), success: vi.fn() }));
vi.mock('sonner', () => ({ toast: toasts }));

const ext = vi.hoisted(() => ({ openExternalWithHubSession: vi.fn(), getTauriInvoke: vi.fn() }));
vi.mock('@/lib/hub-browser-handoff', () => ({ openExternalWithHubSession: ext.openExternalWithHubSession }));
vi.mock('@/lib/helpers/tauri-invoke', () => ({ getTauriInvoke: ext.getTauriInvoke }));
const mobile = vi.hoisted(() => ({ isTauriMobileSync: vi.fn(() => false) }));
vi.mock('@/lib/mobile-connection', () => ({ isTauriMobileSync: mobile.isTauriMobileSync }));

const wrapper = () => {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return ({ children }: { children: ReactNode }) => <QueryClientProvider client={qc}>{children}</QueryClientProvider>;
};

const PROVIDER = 'ci-memory:ci-marketplace';
const NORMAL = 'plane:ci-marketplace';

describe('useMemoryProviderForceGate', () => {
  beforeEach(() => h.get.mockReset());

  it('never fetches or requires force for a non-provider app', () => {
    const { result } = renderHook(() => useMemoryProviderForceGate(NORMAL, true), { wrapper: wrapper() });

    expect(result.current.requiresForce).toBe(false);
    expect(result.current.submitDisabled).toBe(false);
    expect(h.get).not.toHaveBeenCalled();
  });

  it('requires force when the provider has connected consumers', async () => {
    h.get.mockResolvedValue({ data: { consumers: [{ appUrn: 'ci-hermes:ci-marketplace', name: 'Hermes' }] } });
    const { result } = renderHook(() => useMemoryProviderForceGate(PROVIDER, true), { wrapper: wrapper() });

    await waitFor(() => expect(result.current.requiresForce).toBe(true));
    expect(result.current.consumers).toHaveLength(1);
    expect(result.current.unableToVerify).toBe(false);
    expect(result.current.submitDisabled).toBe(true);
  });

  it('does not require force when the provider has zero consumers', async () => {
    h.get.mockResolvedValue({ data: { consumers: [] } });
    const { result } = renderHook(() => useMemoryProviderForceGate(PROVIDER, true), { wrapper: wrapper() });

    await waitFor(() => expect(result.current.submitDisabled).toBe(false));
    expect(result.current.requiresForce).toBe(false);
    expect(result.current.unableToVerify).toBe(false);
  });

  // Note: the fail-closed path (fetch errors → unableToVerify → requiresForce) is
  // covered end-to-end by the uninstall dialog's "generic warning" test, which
  // exercises the unableToVerify render + gating without fighting react-query's
  // errored-query unhandled-rejection handling under vitest.

  it('stays inert while the dialog is closed', () => {
    const { result } = renderHook(() => useMemoryProviderForceGate(PROVIDER, false), { wrapper: wrapper() });

    expect(result.current.requiresForce).toBe(false);
    expect(h.get).not.toHaveBeenCalled();
  });
});

describe('useMemoryConnection connect()', () => {
  const CONNECT_URL = 'https://hub.example.com/api/memory-connect/start?app=plane%3Aci-marketplace';
  const CURRENT_HREF = 'https://myhub.example.com/apps/plane%3Aci-marketplace';

  const READY_STATUS = {
    applicable: true,
    memoryInstalled: true,
    memoryReady: true,
    providerStatus: 'ready',
    state: 'unconfigured',
    connectUrl: CONNECT_URL,
    connectUrlLocal: null,
    connectable: true,
    reason: null,
    keyExpiresAt: null,
  };

  // connect() reads and (on web) writes window.location.href. jsdom's real
  // Location can't be assigned, so swap in a plain stand-in that captures the
  // navigation and restore it afterwards.
  const originalLocation = window.location;

  beforeEach(() => {
    h.get.mockReset();
    ext.openExternalWithHubSession.mockReset();
    ext.getTauriInvoke.mockReset();
    Object.defineProperty(window, 'location', { configurable: true, writable: true, value: { href: CURRENT_HREF } });
  });

  afterEach(() => {
    Object.defineProperty(window, 'location', { configurable: true, writable: true, value: originalLocation });
  });

  const renderReady = async () => {
    h.get.mockResolvedValue({ data: READY_STATUS });
    const { result } = renderHook(() => useMemoryConnection(NORMAL), { wrapper: wrapper() });
    await waitFor(() => expect(result.current.connectUrl).toBe(CONNECT_URL));
    return result;
  };

  it('desktop: hands the flow to the system browser and never navigates the webview', async () => {
    ext.getTauriInvoke.mockReturnValue(vi.fn()); // inside the Tauri desktop app
    const result = await renderReady();

    result.current.connect();

    // The session-handoff helper is responsible for planting the Hub cookie in the
    // system browser before opening; use-memory-connection just delegates to it.
    expect(ext.openExternalWithHubSession).toHaveBeenCalledWith(CONNECT_URL);
    expect(window.location.href).toBe(CURRENT_HREF); // webview stayed put
  });

  // On the Hub's own computer the flow can run at the Hub's address there (Companion-Hub#2715).
  it("desktop: opens the Hub's address on this computer when that is the launcher the Hub offers", async () => {
    const HERE = 'http://127.0.0.1:5002/api/memory-connect/start?app=plane%3Aci-marketplace';
    ext.getTauriInvoke.mockReturnValue(vi.fn());
    h.get.mockResolvedValue({ data: { ...READY_STATUS, connectUrl: null, connectUrlLocal: HERE } });
    const { result } = renderHook(() => useMemoryConnection(NORMAL), { wrapper: wrapper() });
    await waitFor(() => expect(result.current.connectable).toBe(true));

    result.current.connect();

    expect(ext.openExternalWithHubSession).toHaveBeenCalledWith(HERE);
  });

  it('phone: asks for the flow to end on the Hub page that brings the app back', async () => {
    ext.getTauriInvoke.mockReturnValue(vi.fn());
    mobile.isTauriMobileSync.mockReturnValue(true);
    const result = await renderReady();

    result.current.connect();

    const launched = ext.openExternalWithHubSession.mock.calls[0]?.[0] as string;
    const next = new URL(launched).searchParams.get('next');
    expect(launched.startsWith(CONNECT_URL)).toBe(true);
    expect(next).toBe(`${new URL(CONNECT_URL).origin}/memory-connect/return-to-app?app=${encodeURIComponent(NORMAL)}`);
    mobile.isTauriMobileSync.mockReturnValue(false);
  });

  it('desktop: refetches this app status the first time the window regains focus after connect', async () => {
    ext.getTauriInvoke.mockReturnValue(vi.fn());
    const result = await renderReady();
    expect(h.get).toHaveBeenCalledTimes(1); // initial status load

    result.current.connect(); // arms the one-shot focus listener

    // The consent completes in a separate browser; returning to the desktop app
    // fires window 'focus', which must invalidate + refetch this app's status.
    window.dispatchEvent(new Event('focus'));
    await waitFor(() => expect(h.get).toHaveBeenCalledTimes(2));

    // One-shot: a second focus must NOT trigger another refetch.
    window.dispatchEvent(new Event('focus'));
    await Promise.resolve();
    expect(h.get).toHaveBeenCalledTimes(2);
  });

  it('web: does not arm a focus listener (full-page return refreshes instead)', async () => {
    ext.getTauriInvoke.mockReturnValue(null);
    const result = await renderReady();
    expect(h.get).toHaveBeenCalledTimes(1);

    result.current.connect();

    window.dispatchEvent(new Event('focus'));
    await Promise.resolve();
    expect(h.get).toHaveBeenCalledTimes(1); // no extra refetch on focus in the browser
  });

  it('web: navigates same-origin with a next param back to this page', async () => {
    ext.getTauriInvoke.mockReturnValue(null); // plain browser (web client)
    const result = await renderReady();

    result.current.connect();

    expect(ext.openExternalWithHubSession).not.toHaveBeenCalled();
    expect(window.location.href).toBe(`/api/memory-connect/start?app=${encodeURIComponent(NORMAL)}&next=${encodeURIComponent(CURRENT_HREF)}`);
  });

  it('does nothing when there is no connect URL', async () => {
    ext.getTauriInvoke.mockReturnValue(vi.fn());
    h.get.mockResolvedValue({
      data: { ...READY_STATUS, connectUrl: null, connectable: false, reason: 'memory_starting', memoryReady: false, providerStatus: 'starting' },
    });
    const { result } = renderHook(() => useMemoryConnection(NORMAL), { wrapper: wrapper() });
    await waitFor(() => expect(result.current.applicable).toBe(true));

    result.current.connect();

    expect(ext.openExternalWithHubSession).not.toHaveBeenCalled();
    expect(window.location.href).toBe(CURRENT_HREF);
  });
});

describe('useMemoryConnection disconnect()', () => {
  const CONNECTED = {
    applicable: true,
    memoryInstalled: true,
    memoryReady: true,
    providerStatus: 'ready',
    state: 'connected',
    connectUrl: null,
    connectUrlLocal: null,
    connectable: true,
    reason: null,
    keyExpiresAt: null,
    connectedByOther: false,
  };

  beforeEach(() => {
    h.get.mockReset();
    h.post.mockReset();
    toasts.error.mockReset();
    toasts.success.mockReset();
  });

  // The Hub restarts the app inside the Disconnect request. In a browser on the Hub's own computer that restart can
  // change the network so the browser drops the request (net::ERR_NETWORK_CHANGED) while the Hub disconnects. fetch
  // rejects with a TypeError then. The page said "Could not disconnect" beside a badge that read "Memory not connected".
  it('says it disconnected when the request got no answer but the Hub did disconnect', async () => {
    h.get.mockResolvedValueOnce({ data: CONNECTED }).mockResolvedValue({ data: { ...CONNECTED, state: 'unconfigured' } });
    h.post.mockRejectedValue(new TypeError('Failed to fetch'));
    const { result } = renderHook(() => useMemoryConnection(NORMAL), { wrapper: wrapper() });
    await waitFor(() => expect(result.current.connected).toBe(true));

    result.current.disconnect();

    await waitFor(() => expect(toasts.success).toHaveBeenCalledWith('Disconnected from CI Memory.'));
    expect(toasts.error).not.toHaveBeenCalled();
    expect(result.current.connected).toBe(false);
  });

  it('still says it could not disconnect when the request got no answer and the app is still connected', async () => {
    h.get.mockResolvedValue({ data: CONNECTED });
    h.post.mockRejectedValue(new TypeError('Failed to fetch'));
    const { result } = renderHook(() => useMemoryConnection(NORMAL), { wrapper: wrapper() });
    await waitFor(() => expect(result.current.connected).toBe(true));

    result.current.disconnect();

    await waitFor(() => expect(toasts.error).toHaveBeenCalledWith('Could not disconnect. Please try again.'));
    expect(toasts.success).not.toHaveBeenCalled();
  });

  it('reads the status again when that read is dropped too, before it decides', async () => {
    h.get
      .mockResolvedValueOnce({ data: CONNECTED })
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockResolvedValue({ data: { ...CONNECTED, state: 'unconfigured' } });
    h.post.mockRejectedValue(new TypeError('Failed to fetch'));
    const { result } = renderHook(() => useMemoryConnection(NORMAL), { wrapper: wrapper() });
    await waitFor(() => expect(result.current.connected).toBe(true));

    result.current.disconnect();

    await waitFor(() => expect(toasts.success).toHaveBeenCalledWith('Disconnected from CI Memory.'), { timeout: 4000 });
    expect(toasts.error).not.toHaveBeenCalled();
    expect(h.get).toHaveBeenCalledTimes(3);
  });

  it('says it could not disconnect when the Hub cannot be asked either', async () => {
    h.get.mockResolvedValueOnce({ data: CONNECTED }).mockRejectedValue(new TypeError('Failed to fetch'));
    h.post.mockRejectedValue(new TypeError('Failed to fetch'));
    const { result } = renderHook(() => useMemoryConnection(NORMAL), { wrapper: wrapper() });
    await waitFor(() => expect(result.current.connected).toBe(true));

    result.current.disconnect();

    await waitFor(() => expect(toasts.error).toHaveBeenCalledWith('Could not disconnect. Please try again.'), { timeout: 6000 });
    expect(toasts.success).not.toHaveBeenCalled();
  }, 10_000);

  // Another person connected the app since this page loaded, so the Hub refuses this person's
  // Disconnect (#2080). The page must reload the status instead of keeping a stale Disconnect.
  it('reloads the status after a refused Disconnect', async () => {
    h.get.mockResolvedValueOnce({ data: CONNECTED }).mockResolvedValue({ data: { ...CONNECTED, state: 'unconfigured', connectedByOther: true } });
    h.post.mockRejectedValue(new Error('403'));
    const { result } = renderHook(() => useMemoryConnection(NORMAL), { wrapper: wrapper() });
    await waitFor(() => expect(result.current.connected).toBe(true));

    result.current.disconnect();

    await waitFor(() => expect(result.current.connectedByOther).toBe(true));
    expect(result.current.connected).toBe(false);
    expect(toasts.error).toHaveBeenCalledWith('Could not disconnect. Please try again.');
    expect(h.get).toHaveBeenCalledTimes(2);
  });

  it('names the person whose connection the app uses, and says "another person" when the Hub has no name', async () => {
    const byOther = { ...CONNECTED, state: 'unconfigured', connectedByOther: true };
    h.get.mockResolvedValueOnce({ data: { ...byOther, connectedByUsername: 'alice@example.com' } });
    const named = renderHook(() => useMemoryConnection(NORMAL), { wrapper: wrapper() });
    await waitFor(() => expect(named.result.current.connectedByName).toBe('alice@example.com'));

    h.get.mockResolvedValueOnce({ data: { ...byOther, connectedByUsername: null } });
    const unnamed = renderHook(() => useMemoryConnection(NORMAL), { wrapper: wrapper() });
    await waitFor(() => expect(unnamed.result.current.connectedByOther).toBe(true));
    expect(unnamed.result.current.connectedByName).toBe('Another person on this Hub');
  });

  // The interceptor in root.tsx turns the Hub's answer into a TranslatableError carrying its key.
  it('says only the other person can disconnect when the Hub refuses because it is their connection', async () => {
    h.get.mockResolvedValueOnce({ data: CONNECTED }).mockResolvedValue({ data: { ...CONNECTED, state: 'unconfigured', connectedByOther: true } });
    h.post.mockRejectedValue(
      new TranslatableError('MEMORY_CONNECT_DISCONNECT_REFUSED', {}, { status: 403, url: '/api/memory-connect/apps/x/disconnect' }),
    );
    const { result } = renderHook(() => useMemoryConnection(NORMAL), { wrapper: wrapper() });
    await waitFor(() => expect(result.current.connected).toBe(true));

    result.current.disconnect();

    await waitFor(() => expect(result.current.connectedByOther).toBe(true));
    expect(toasts.error).toHaveBeenCalledWith('Another person on this Hub connected this app to their CI Memory. Only they can disconnect it.');
  });

  // Any other 403 is not about another person, so it must not say it is.
  it('names a different refusal for what it is', async () => {
    h.get.mockResolvedValue({ data: CONNECTED });
    h.post.mockRejectedValue(new TranslatableError('SYSTEM_ERROR_FORBIDDEN', {}, { status: 403, url: '/api/memory-connect/apps/x/disconnect' }));
    const { result } = renderHook(() => useMemoryConnection(NORMAL), { wrapper: wrapper() });
    await waitFor(() => expect(result.current.connected).toBe(true));

    result.current.disconnect();

    await waitFor(() => expect(toasts.error).toHaveBeenCalledWith("You don't have permission to perform this action"));
    expect(toasts.error).not.toHaveBeenCalledWith(expect.stringContaining('Another person'));
  });

  it('says CI Memory did not confirm when the revoke was not confirmed', async () => {
    h.get.mockResolvedValue({ data: CONNECTED });
    h.post.mockRejectedValue(
      new TranslatableError('MEMORY_CONNECT_DISCONNECT_NOT_CONFIRMED', {}, { status: 503, url: '/api/memory-connect/apps/x/disconnect' }),
    );
    const { result } = renderHook(() => useMemoryConnection(NORMAL), { wrapper: wrapper() });
    await waitFor(() => expect(result.current.connected).toBe(true));

    result.current.disconnect();

    await waitFor(() =>
      expect(toasts.error).toHaveBeenCalledWith("CI Memory didn't confirm the disconnect, so the app is still connected. Try again in a moment."),
    );
  });

  // The Hub holds the app before it revokes anything, so a busy app refuses the disconnect with a 409.
  it('says what holds the app when the disconnect is refused with a 409', async () => {
    h.get.mockResolvedValue({ data: CONNECTED });
    h.post.mockRejectedValue(
      new TranslatableError('APP_ERROR_START_IN_PROGRESS', { id: 'plane' }, { status: 409, url: '/api/memory-connect/apps/x/disconnect' }),
    );
    const { result } = renderHook(() => useMemoryConnection(NORMAL), { wrapper: wrapper() });
    await waitFor(() => expect(result.current.connected).toBe(true));

    result.current.disconnect();

    await waitFor(() => expect(toasts.error).toHaveBeenCalledWith('App plane is still starting. Try again in a moment.'));
  });
});
