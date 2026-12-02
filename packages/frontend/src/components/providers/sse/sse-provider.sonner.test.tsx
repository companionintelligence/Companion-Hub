import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { MemoryRouter } from 'react-router';
import { toast } from 'sonner';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Toaster } from '@/components/ui/Toaster/Toaster';
import { render, screen, waitFor } from '@/tests/test-utils';
import { SSEProvider } from './sse-provider';

// The provider's ids against the real sonner and Toaster: `sse-provider.test.tsx` mocks sonner, and the failure
// these ids work around (a repeat folded into a closing toast, then dropped with it) is sonner's own.

const { mockUseSSE } = vi.hoisted(() => ({ mockUseSSE: vi.fn() }));

vi.mock('@/lib/hooks/use-sse', () => ({
  useSSE: (...args: unknown[]) => mockUseSSE(...args),
}));

vi.mock('@/modules/app/helpers/app-sse-cache', () => ({
  handleAppSseEvent: vi.fn(),
  invalidateAppRecords: vi.fn(),
  cachedAppName: (_queryClient: unknown, _appUrn: string, fallback: string) => fallback,
}));

const START_FAILED = 'Failed to start app excalidraw, see logs for more details';

/** The toasts on screen and not on their way out. */
const shownToasts = () => [...document.querySelectorAll('[data-sonner-toast]')].filter((element) => element.getAttribute('data-removed') !== 'true');

const renderProvider = (toastDuration: number) => {
  let onEvent: ((data: unknown) => void) | undefined;
  mockUseSSE.mockImplementation((config: { onEvent: (data: unknown) => void }) => {
    onEvent = config.onEvent;
  });
  render(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter>
        <SSEProvider>
          <Toaster duration={toastDuration} />
        </SSEProvider>
      </MemoryRouter>
    </QueryClientProvider>,
  );
  return (data: Record<string, unknown>) => act(() => onEvent?.(data));
};

describe('SSEProvider with sonner', () => {
  beforeEach(() => {
    // Sonner follows the system theme through matchMedia, which jsdom lacks.
    vi.stubGlobal(
      'matchMedia',
      vi.fn((query: string) => ({ matches: false, media: query, addEventListener: vi.fn(), removeEventListener: vi.fn() })),
    );
  });

  afterEach(() => {
    act(() => toast.dismiss());
    vi.unstubAllGlobals();
  });

  it('shows the same refusal three times over as one toast', async () => {
    const send = renderProvider(Number.POSITIVE_INFINITY);
    const refusal = { appUrn: 'ci-memory:ci-marketplace', errorCode: 'nested_bind_mounts' };

    send({ event: 'start_error', ...refusal });
    send({ event: 'restart_error', ...refusal });
    send({ event: 'restart_error', ...refusal });

    await waitFor(() => expect(screen.getByText(/ci-memory can't start/)).toBeInTheDocument());
    await act(() => new Promise((resolve) => setTimeout(resolve, 50)));
    expect(shownToasts()).toHaveLength(1);
  });

  it('shows a failure that comes back just as its toast is closing', async () => {
    const send = renderProvider(150);

    send({ event: 'start_error', appUrn: 'excalidraw:community' });
    await waitFor(() => expect(shownToasts()[0]).toHaveTextContent(START_FAILED));
    // Its time is up and its exit has begun.
    await waitFor(() => expect(document.querySelector('[data-removed="true"]')).not.toBeNull());

    send({ event: 'start_error', appUrn: 'excalidraw:community' });

    await act(() => new Promise((resolve) => setTimeout(resolve, 100)));
    expect(shownToasts()).toHaveLength(1);
    expect(shownToasts()[0]).toHaveTextContent(START_FAILED);
  });
});
