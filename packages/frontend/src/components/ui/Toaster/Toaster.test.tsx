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

// On Linux a login start loads the desktop window hidden in the tray, with a 0×0 page. Sonner measures a toast
// once, when it mounts, so a toast measured there kept a height of thousands of pixels once the window opened.
describe('Toaster on a page with nothing to lay toasts out in', () => {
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

  it('holds a toast raised while the window is hidden and shows it once the window is', async () => {
    hidden = true;
    width = 0;
    render(<Toaster />);

    act(() => {
      toast.error(MESSAGE, { duration: Number.POSITIVE_INFINITY });
    });
    await settle();
    expect(toastList()).toBeNull();

    hidden = false;
    width = 1477;
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
    });

    await waitFor(() => expect(screen.getByText(MESSAGE)).toBeInTheDocument());
  });

  it('holds a toast while the page has no width, though the page is not hidden', async () => {
    width = 0;
    render(<Toaster />);

    act(() => {
      toast.error(MESSAGE, { duration: Number.POSITIVE_INFINITY });
    });
    await settle();
    expect(toastList()).toBeNull();

    width = 1477;
    act(() => {
      window.dispatchEvent(new Event('resize'));
    });

    await waitFor(() => expect(screen.getByText(MESSAGE)).toBeInTheDocument());
  });

  it('brings back a toast that was open when the window went to the tray', async () => {
    render(<Toaster />);
    act(() => {
      toast.error(MESSAGE, { duration: Number.POSITIVE_INFINITY });
    });
    await waitFor(() => expect(screen.getByText(MESSAGE)).toBeInTheDocument());

    hidden = true;
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    expect(toastList()).toBeNull();

    hidden = false;
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
    });

    await waitFor(() => expect(screen.getByText(MESSAGE)).toBeInTheDocument());
    expect(screen.getAllByText(MESSAGE)).toHaveLength(1);
  });

  it('does not bring back a toast that was closed while the window was hidden', async () => {
    hidden = true;
    render(<Toaster />);
    let id: string | number = '';
    act(() => {
      id = toast.error(MESSAGE, { duration: Number.POSITIVE_INFINITY });
    });
    await settle();
    act(() => {
      toast.dismiss(id);
    });

    hidden = false;
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await settle();

    expect(screen.queryByText(MESSAGE)).toBeNull();
  });
});
