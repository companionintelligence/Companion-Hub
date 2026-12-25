import { client } from '@/api-client/client.gen';
import { AppContextProvider } from '@/context/app-context';
import { captureHubException, initHubSentry } from '@/lib/sentry';
import { isTelemetryAllowed, refreshTelemetryConsent, resetTelemetryConsent } from '@/lib/telemetry-consent';
import { flush, startSpan } from '@sentry/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CrashReportsQuestion } from '../crash-reports-question';

/** What the page's reporter hands over to the network. Only that last step is replaced, the rest is the real SDK. */
const sent = vi.hoisted(() => [] as string[]);

vi.mock('@sentry/react', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@sentry/react')>()),
  makeFetchTransport: () => ({
    send: async (envelope: unknown) => {
      sent.push(JSON.stringify(envelope));
      return {};
    },
    flush: async () => true,
  }),
}));

/** A stand-in for the Hub: the state behind the routes the question uses, and every body it was asked to save. */
const FRESH_HUB = {
  choice: undefined as boolean | undefined,
  demoMode: false,
  manageHub: true,
  /** Why the Hub refuses reports whatever is saved. */
  refusal: null as 'local-only' | 'opt-out' | 'settings-unreadable' | null,
  /** A route that answers with an error. */
  failing: null as string | null,
  /** Lets a test hold an answer back. */
  beforeAnswer: undefined as ((route: string) => Promise<void> | undefined) | undefined,
};
let hub = { ...FRESH_HUB };
let saves: unknown[] = [];
/** How many requests the Hub has had. */
let heard = 0;

const answers: Record<string, () => unknown> = {
  // JSON leaves an undefined value out, as the Hub's own answer does while no choice is saved.
  'GET /api/app-context': () => ({
    user: { hasCompletedOnboarding: false },
    userSettings: { demoMode: hub.demoMode, allowErrorMonitoring: hub.choice },
  }),
  'GET /api/hub-access': () => ({ manageHub: hub.manageHub }),
  'GET /api/config/telemetry': () => {
    const reason = hub.refusal ?? (hub.choice === true ? null : 'user-disabled');
    return { enabled: reason === null, reason };
  },
  'PATCH /api/user-settings': () => ({}),
};

async function answerAsHub(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  heard += 1;
  const request = input instanceof Request ? input : new Request(new URL(input, 'http://hub.test'), init);
  const path = new URL(request.url).pathname;
  const route = `${request.method} ${path}`;
  const answer = answers[route];
  if (!answer || hub.failing === path) {
    return new Response('{}', { status: answer ? 500 : 404 });
  }
  if (request.method === 'PATCH') {
    const body = (await request.json()) as { allowErrorMonitoring?: boolean };
    saves.push(body);
    await hub.beforeAnswer?.(route);
    hub.choice = body.allowErrorMonitoring;
    return Response.json(answer());
  }
  // What the Hub knows when it is asked, however late the answer lands.
  const body = answer();
  await hub.beforeAnswer?.(route);
  return Response.json(body);
}

/** What the open page asks the Hub. */
let queries: QueryClient;

/** A page that has just been loaded: nothing kept from an earlier one. */
const openInstallScreen = () => {
  queries = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={queries}>
      <AppContextProvider>
        <CrashReportsQuestion />
      </AppContextProvider>
    </QueryClientProvider>,
  );
};

/** Requests without an answer. One that failed has its answer, even while the page waits to try again. */
const unanswered = () => queries.isFetching({ predicate: ({ state }) => state.fetchFailureCount === 0 });

/**
 * Waits until the page shows the Hub's last answer, however slow the computer is: until a moment passes in
 * which the page asks nothing new and has every answer. One answer can make it ask the next question.
 */
const settle = async () => {
  let before: number;
  do {
    before = heard;
    await act(() => new Promise<void>((resolve) => setTimeout(resolve, 20)));
  } while (heard !== before || unanswered() > 0);
};
const question = () => screen.queryByTestId('crash-reports-question');
const answerButton = (name: 'Yes' | 'No') => screen.getByRole('button', { name });

beforeEach(() => {
  hub = { ...FRESH_HUB };
  saves = [];
  vi.stubGlobal('fetch', answerAsHub);
  client.setConfig({ baseUrl: 'http://hub.test' });
  resetTelemetryConsent();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe('CrashReportsQuestion', () => {
  it.each<[string, Partial<typeof FRESH_HUB>, boolean]>([
    ['asks an owner or admin while no choice is saved', {}, true],
    ['does not ask once Yes is saved', { choice: true }, false],
    ['does not ask once No is saved', { choice: false }, false],
    ['does not ask a member, who may not change the setting', { manageHub: false }, false],
    ['does not ask in demo mode', { demoMode: true }, false],
    ['does not ask with CI_LOCAL_ONLY=true', { refusal: 'local-only' }, false],
    ['does not ask with CI_TELEMETRY=off', { refusal: 'opt-out' }, false],
    ['does not ask while the saved settings cannot be read', { refusal: 'settings-unreadable' }, false],
    ['does not ask while the Hub does not say what is saved', { failing: '/api/app-context' }, false],
    ['does not ask while the Hub does not say who may change it', { failing: '/api/hub-access' }, false],
    ['does not ask while the Hub does not say whether reports are allowed', { failing: '/api/config/telemetry' }, false],
  ])('%s', async (_case, state, asks) => {
    Object.assign(hub, state);

    openInstallScreen();
    await settle();

    expect(question() !== null).toBe(asks);
    expect(saves).toEqual([]);
  });

  it('offers Yes and No alike, with neither chosen', async () => {
    openInstallScreen();
    await screen.findByRole('region', { name: 'May this Hub send crash reports?' });

    const [yes, no] = [answerButton('Yes'), answerButton('No')];
    expect(yes).toHaveAttribute('aria-pressed', 'false');
    expect(no).toHaveAttribute('aria-pressed', 'false');
    expect(yes.className).toBe(no.className);
  });

  it('saves nothing without an answer, and asks again after a reload', async () => {
    const { unmount } = openInstallScreen();
    await screen.findByTestId('crash-reports-question');
    unmount();

    openInstallScreen();
    await screen.findByTestId('crash-reports-question');

    expect(saves).toEqual([]);
    expect(hub.choice).toBeUndefined();
  });

  it.each([
    ['Yes', true, 'Saved. This Hub may send crash reports.'],
    ['No', false, 'Saved. This Hub sends no crash reports.'],
  ] as const)('saves %s and nothing else, keeps it in view, and does not ask again', async (name, choice, notice) => {
    const { unmount } = openInstallScreen();
    await screen.findByTestId('crash-reports-question');

    await userEvent.click(answerButton(name));

    expect(await screen.findByRole('status')).toHaveTextContent(notice);
    expect(saves).toEqual([{ allowErrorMonitoring: choice }]);
    // The refreshed app context now holds a choice, which must not take the answer off the screen.
    await settle();
    expect(answerButton(name)).toHaveAttribute('aria-pressed', 'true');
    expect(answerButton(name === 'Yes' ? 'No' : 'Yes')).toHaveAttribute('aria-pressed', 'false');

    // Setup run again.
    unmount();
    openInstallScreen();
    await settle();
    expect(question()).toBeNull();
  });

  it('keeps the last of two quick answers', async () => {
    const waiting: Array<() => void> = [];
    hub.beforeAnswer = (route) => (route.startsWith('PATCH') ? new Promise<void>((resolve) => waiting.push(resolve)) : undefined);
    openInstallScreen();
    await screen.findByTestId('crash-reports-question');

    await userEvent.click(answerButton('Yes'));
    await userEvent.click(answerButton('No'));

    expect(answerButton('No')).toHaveAttribute('aria-pressed', 'true');
    await waitFor(() => expect(waiting).toHaveLength(1));
    expect(screen.getByRole('status')).toBeEmptyDOMElement();
    waiting[0]?.();
    await waitFor(() => expect(waiting).toHaveLength(2));
    waiting[1]?.();

    expect(await screen.findByText('Saved. This Hub sends no crash reports.')).toBeInTheDocument();
    expect(saves).toEqual([{ allowErrorMonitoring: true }, { allowErrorMonitoring: false }]);
    expect(hub.choice).toBe(false);
  });

  it('says when an answer was not saved, shows what is, and takes the answer again', async () => {
    openInstallScreen();
    await screen.findByTestId('crash-reports-question');
    await userEvent.click(answerButton('No'));
    await screen.findByText('Saved. This Hub sends no crash reports.');

    hub.failing = '/api/user-settings';
    await userEvent.click(answerButton('Yes'));

    expect(await screen.findByText(/^Your answer could not be saved\./)).toBeInTheDocument();
    expect(answerButton('Yes')).toHaveAttribute('aria-pressed', 'false');
    expect(answerButton('No')).toHaveAttribute('aria-pressed', 'true');

    hub.failing = null;
    await userEvent.click(answerButton('Yes'));

    expect(await screen.findByText('Saved. This Hub may send crash reports.')).toBeInTheDocument();
    expect(hub.choice).toBe(true);
  });
});

describe('what the page sends', () => {
  /** What a page in use has to report: an error and performance data. Release health rides along with the error. */
  const produceReports = async (when: string) => {
    captureHubException(new Error(`error ${when}`));
    startSpan({ name: `trace ${when}`, forceTransaction: true }, () => undefined);
    await act(async () => {
      await flush();
    });
  };

  beforeEach(() => {
    // A published build, since a development build never reports. Every trace is sampled, so none is missing by chance.
    vi.stubEnv('DEV', false);
    vi.stubEnv('VITE_SENTRY_DSN', 'https://key@example.ingest.sentry.io/1');
    vi.stubEnv('VITE_SENTRY_RELEASE', 'ci-hub-frontend@test');
    vi.stubEnv('VITE_SENTRY_TRACES_SAMPLE_RATE', '1');
    vi.stubEnv('VITE_SENTRY_REPLAYS_ON_ERROR_SAMPLE_RATE', '0');
    sent.length = 0;
  });

  it('is nothing before an answer and nothing after No, and starts with Yes', async () => {
    initHubSentry();
    openInstallScreen();
    await screen.findByTestId('crash-reports-question');

    await produceReports('before an answer');
    expect(sent).toEqual([]);

    await userEvent.click(answerButton('No'));
    await screen.findByText('Saved. This Hub sends no crash reports.');
    await produceReports('after No');
    expect(sent).toEqual([]);

    // The same page does send once it may, so the silence above is the answer's doing.
    await userEvent.click(answerButton('Yes'));
    await screen.findByText('Saved. This Hub may send crash reports.');
    await produceReports('after Yes');
    expect(sent.join()).toContain('error after Yes');
    expect(sent.join()).toContain('trace after Yes');
    expect(sent.join()).toContain('"type":"session"');
    expect(sent.join()).not.toMatch(/before an answer|after No/);
  });

  it('stays nothing after No when an older check answers late', async () => {
    openInstallScreen();
    await screen.findByTestId('crash-reports-question');
    await userEvent.click(answerButton('Yes'));
    await waitFor(() => expect(isTelemetryAllowed()).toBe(true));

    // The page asks the Hub again every minute. This check leaves while the answer is still Yes.
    let deliver = () => {};
    hub.beforeAnswer = (route) => (route === 'GET /api/config/telemetry' ? new Promise((resolve) => (deliver = resolve)) : undefined);
    const lateCheck = refreshTelemetryConsent();
    await settle();
    hub.beforeAnswer = undefined;

    await userEvent.click(answerButton('No'));
    await screen.findByText('Saved. This Hub sends no crash reports.');
    deliver();
    await lateCheck;

    expect(isTelemetryAllowed()).toBe(false);
  });
});
