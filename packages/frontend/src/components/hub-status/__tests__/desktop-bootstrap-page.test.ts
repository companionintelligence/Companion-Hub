import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The desktop app's startup page (`packages/desktop/bootstrap`): the first half of the startup screen
 * whose second half is `hub-status.tsx`. It is a plain page with a script, so it is opened here the
 * way the app opens it, with a stand-in for the app's answers.
 */

const here = path.dirname(fileURLToPath(import.meta.url));
// __tests__ -> hub-status -> components -> src -> frontend -> packages -> packages/desktop/bootstrap
const BOOTSTRAP = path.resolve(here, '../../../../../desktop/bootstrap');
const page = new DOMParser().parseFromString(readFileSync(path.join(BOOTSTRAP, 'index.html'), 'utf8'), 'text/html');
const script = readFileSync(path.join(BOOTSTRAP, 'bootstrap.js'), 'utf8');

const service = (label: string, container: string, state: string) => ({ label, container, state, optional: false, detail: null });

/** What the app answers while the Hub starts, with the parts a test changes. */
function startupProgress(overrides: Record<string, unknown> = {}) {
  return {
    services: [service('Database', 'ci-hub-db', 'starting'), service('Hub backend', 'ci-hub', 'pending')],
    progress_pct: 40,
    image_pulled: 4,
    image_total: 4,
    image_pull_pct: 100,
    start_in_progress: true,
    user_stopped: false,
    start_error: null,
    docker_access: { state: 'available', detail: null },
    hub_api_live: false,
    ...overrides,
  };
}

/** Opens the page and lets the first answers arrive. */
async function openStartupPage(progress: unknown, answers: Record<string, unknown> = {}) {
  document.body.replaceChildren(...[...page.body.children].map((child) => document.importNode(child, true)));
  const invoke = async (command: string) => {
    if (command in answers) return answers[command];
    switch (command) {
      case 'get_startup_progress_command':
        return progress;
      case 'get_hub_api_url_command':
        return 'http://127.0.0.1:5002';
      case 'check_hub_status':
      case 'plugin:window|is_maximized':
        return false;
      case 'get_stack_change_state_command':
        return { stack_change_pending: false, start_in_progress: false };
      default:
        throw new Error(`Unexpected command: ${command}`);
    }
  };
  Object.defineProperty(window, '__TAURI_INTERNALS__', { value: { invoke }, configurable: true });
  new Function(script)();
  await vi.advanceTimersByTimeAsync(0);
}

const title = () => document.getElementById('title')?.textContent;

function getHelp() {
  const link = [...document.querySelectorAll('a')].find((candidate) => candidate.textContent === 'Get help');
  if (!link) throw new Error('The startup page has no Get help link');
  return link;
}

describe('Get help on the desktop startup page', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    document.body.replaceChildren();
    Reflect.deleteProperty(window, '__TAURI_INTERNALS__');
  });

  it("shows when the Hub couldn't start, as a link the app hands to the person's own browser", async () => {
    await openStartupPage(startupProgress({ start_in_progress: false, start_error: 'port is already allocated' }));

    expect(title()).toBe("Companion Hub couldn't start");
    expect(getHelp()).toBeVisible();
    // The app's opener plugin takes over clicks on `_blank` links. Any other link would leave the page.
    expect(getHelp()).toHaveAttribute('target', '_blank');
  });

  it('shows once the Hub has not finished starting after three minutes, and not before', async () => {
    await openStartupPage(startupProgress());

    expect(title()).toBe('Starting Companion Hub');
    expect(getHelp()).not.toBeVisible();

    await vi.advanceTimersByTimeAsync(120_000);
    expect(title()).toBe('Starting Companion Hub');
    expect(getHelp()).not.toBeVisible();

    await vi.advanceTimersByTimeAsync(61_000);
    expect(title()).toBe("Companion Hub hasn't finished starting");
    expect(getHelp()).toBeVisible();
  });

  it.each([
    ['not_installed', "Docker isn't installed"],
    ['daemon_unavailable', "Docker isn't running"],
    ['permission_denied', "Companion Hub can't use Docker"],
    ['error', "Companion Hub can't reach Docker"],
  ])('shows while Docker is missing or does not answer (%s)', async (state, heading) => {
    await openStartupPage(startupProgress({ start_in_progress: false, docker_access: { state, detail: null } }));

    expect(title()).toBe(heading);
    expect(getHelp()).toBeVisible();
  });

  it('stays out of the way of the one step left once Docker only needs a restart', async () => {
    await openStartupPage(startupProgress({ start_in_progress: false, docker_access: { state: 'not_installed', detail: null } }), {
      install_docker_command: { state: 'needs_restart', detail: null },
    });

    document.getElementById('install-docker')?.click();
    await vi.advanceTimersByTimeAsync(0);

    expect(document.getElementById('rows')).toHaveTextContent('Docker is installed. Restart to finish using it.');
    expect(getHelp()).not.toBeVisible();
  });

  it('is not there while the page is still checking, or when the person stopped the Hub', async () => {
    await openStartupPage(new Promise(() => {}));
    expect(title()).toBe('Checking Companion Hub');
    expect(getHelp()).not.toBeVisible();

    await openStartupPage(startupProgress({ start_in_progress: false, user_stopped: true }));
    expect(title()).toBe('Companion Hub is stopped');
    expect(getHelp()).not.toBeVisible();
  });
});
