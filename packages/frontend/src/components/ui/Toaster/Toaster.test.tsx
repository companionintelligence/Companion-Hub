import { act } from 'react';
import { toast } from 'sonner';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@/tests/test-utils';
import { Toaster } from './Toaster';

const MESSAGE = "Companion Memory can't start: it keeps one of its folders inside another folder it can write to.";

/** The list sonner renders the open toasts into. */
const toastList = () => document.querySelector<HTMLOListElement>('[data-sonner-toaster]');

/** Sonner hands a raised toast to its toaster on a timer, so give it a turn before saying nothing showed. */
const settle = () => act(() => new Promise((resolve) => setTimeout(resolve, 20)));

// On Linux a login start loads the desktop window hidden in the tray. Until it is first shown, WebKitGTK gives the
// page a 0x0 viewport. Sonner measures a toast once, when it mounts, so a toast measured there kept a height of
// thousands of pixels once the window opened. Once shown, a window sent back to the tray keeps its width.
describe('Toaster on a page with no width', () => {
  let hidden: boolean;
  let width: number;

  beforeEach(() => {
    hidden = false;
    width = 1477;
    // Sonner follows the system theme through matchMedia, which jsdom lacks.
    vi.stubGlobal(
      'matchMedia',
      vi.fn((query: string) => ({ matches: false, media: query, addEventListener: vi.fn(), removeEventListener: vi.fn() })),
    );
    vi.spyOn(document, 'hidden', 'get').mockImplementation(() => hidden);
    vi.spyOn(window, 'innerWidth', 'get').mockImplementation(() => width);
  });

  afterEach(() => {
    act(() => toast.dismiss());
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  /** The window opening: WebKitGTK gives the page its size in one resize, then makes it visible. */
  const openWindow = () =>
    act(() => {
      width = 1477;
      window.dispatchEvent(new Event('resize'));
      hidden = false;
      document.dispatchEvent(new Event('visibilitychange'));
    });

  /** The window going to the tray after it has been shown: the page is hidden but keeps its width. */
  const sendWindowToTray = () =>
    act(() => {
      hidden = true;
      document.dispatchEvent(new Event('visibilitychange'));
    });

  it('holds a toast raised before the window was ever shown and shows it once the window opens', async () => {
    hidden = true;
    width = 0;
    render(<Toaster />);

    act(() => {
      toast.error(MESSAGE, { duration: Number.POSITIVE_INFINITY });
    });
    await settle();
    expect(toastList()).toBeNull();

    openWindow();

    await waitFor(() => expect(screen.getByText(MESSAGE)).toBeInTheDocument());
    expect(screen.getAllByText(MESSAGE)).toHaveLength(1);
  });

  it('does not bring back a toast that was closed before the window opened', async () => {
    hidden = true;
    width = 0;
    render(<Toaster />);
    let id: string | number = '';
    act(() => {
      id = toast.error(MESSAGE, { duration: Number.POSITIVE_INFINITY });
    });
    await settle();
    act(() => {
      toast.dismiss(id);
    });

    openWindow();
    await settle();

    expect(screen.queryByText(MESSAGE)).toBeNull();
  });

  it('keeps an open toast where it is when the window goes to the tray and comes back', async () => {
    render(<Toaster />);
    act(() => {
      toast.error(MESSAGE, { duration: Number.POSITIVE_INFINITY });
    });
    await waitFor(() => expect(screen.getByText(MESSAGE)).toBeInTheDocument());
    const shown = screen.getByText(MESSAGE);

    sendWindowToTray();
    expect(screen.getByText(MESSAGE)).toBe(shown);

    openWindow();
    expect(screen.getByText(MESSAGE)).toBe(shown);
  });

  it('shows a toast raised while the window is in the tray, as a background tab does', async () => {
    sendWindowToTray();
    render(<Toaster />);

    act(() => {
      toast.error(MESSAGE, { duration: Number.POSITIVE_INFINITY });
    });

    await waitFor(() => expect(screen.getByText(MESSAGE)).toBeInTheDocument());
  });

  it('does not bring back a toast that was closing when the window went to the tray', async () => {
    render(<Toaster />);
    act(() => {
      toast.error(MESSAGE, { duration: 100 });
    });
    await waitFor(() => expect(screen.getByText(MESSAGE)).toBeInTheDocument());
    // Its time is up and its exit has begun: sonner takes it off a moment later.
    await waitFor(() => expect(document.querySelector('[data-removed="true"]')).not.toBeNull());

    sendWindowToTray();
    await settle();
    await act(() => new Promise((resolve) => setTimeout(resolve, 300)));
    openWindow();
    await settle();

    expect(screen.queryByText(MESSAGE)).toBeNull();
    expect(toast.getToasts()).toEqual([]);
  });
});
