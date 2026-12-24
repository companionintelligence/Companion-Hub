import { validateAppFormFields } from '@ci-hub/common/validation';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { sdkOk } from '@/tests/sdk-mock-helpers';
import type { FormField } from '@/types/app.types';
import { TranslatableError } from '@/types/error.types';
import type { OnboardingApp } from '../../helpers/types';
import { InstallStep } from '../install-step';

/*
 * The step with the install dialog, its form and the query client people get. Only the Hub is played: it checks an
 * install with the rule the backend checks it with, and refuses it the way the API client reports a refusal.
 */

// The install form's tooltips and selects measure themselves.
global.ResizeObserver = class ResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
};

const { hub, fetchDnsAvailability, getAppListing, getInstalledApps, installApp } = vi.hoisted(() => ({
  hub: { installed: [] as string[], refuseWith: null as Error | null, hasPublicWeb: false },
  fetchDnsAvailability: vi.fn(),
  getAppListing: vi.fn(),
  getInstalledApps: vi.fn(),
  installApp: vi.fn(),
}));

vi.mock('@/api-client/sdk.gen', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/api-client/sdk.gen')>()),
  getAppListing,
  getInstalledApps,
  installApp,
  getDomains: async () => ({ data: { supported: true, domains: [{ id: '1', domain: 'example.com', isDefault: true, offered: true }] } }),
  getCustomDomains: async () => ({ data: { supported: false, domains: [] } }),
  getPortalConfig: async () => ({ data: { portalUrl: null, deviceId: null, registrationUrl: null, demoMode: false } }),
}));

vi.mock('@/lib/cloudflare-api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/cloudflare-api')>()),
  fetchDnsAvailability,
  fetchPublicWebDiagnostics: async () => null,
}));

vi.mock('@/context/app-context', () => ({
  useAppContext: () => ({
    userSettings: { localDomain: 'ci.lan', domain: 'example.com', maxBackups: 5, guestDashboard: false },
    user: { advancedMode: false },
    architecture: 'amd64',
    isProduction: true,
    cloudflareAvailable: hub.hasPublicWeb,
    tailscaleAvailable: false,
  }),
}));

const formFields: Record<string, FormField[]> = {
  'nextcloud:store1': [
    { type: 'random', label: 'Database password', env_variable: 'NEXTCLOUD_DB_PASSWORD', min: 32, required: false },
    { type: 'text', label: 'Admin user', env_variable: 'NEXTCLOUD_ADMIN_USER', default: 'admin', required: true },
    { type: 'password', label: 'Admin password', env_variable: 'NEXTCLOUD_ADMIN_PASSWORD', required: true },
  ] as FormField[],
  'gitea:store1': [],
};

const makeApp = (slug: string, name: string): OnboardingApp => ({
  appSlug: slug,
  name,
  icon: `/icons/${slug}.png`,
  category: 'utilities',
  replacesNames: [],
  urn: `${slug}:store1`,
  localSubdomain: slug,
});

const info = (urn: string) => ({
  urn,
  id: urn.split(':')[0],
  name: urn === 'nextcloud:store1' ? 'Nextcloud' : 'Gitea',
  port: 8301,
  exposable: true,
  dynamic_config: true,
  form_fields: formFields[urn],
});

const renderStep = () =>
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <MemoryRouter>
        <InstallStep apps={[makeApp('nextcloud', 'Nextcloud'), makeApp('gitea', 'Gitea')]} onComplete={vi.fn()} />
      </MemoryRouter>
    </QueryClientProvider>,
  );

const requestsFor = (urn: string) => installApp.mock.calls.filter(([request]) => request.path.urn === urn);

const addressIsFree = () => new Response(JSON.stringify({ available: true }), { status: 200, headers: { 'Content-Type': 'application/json' } });

async function answerWith(password: string) {
  const user = userEvent.setup();
  const answer = await screen.findByRole('button', { name: 'Answer and install Nextcloud' });
  await waitFor(() => expect(answer).toBeEnabled());
  await user.click(answer);
  const dialog = await screen.findByRole('dialog');
  // Nothing to install with until the question has its answer.
  expect(within(dialog).getByRole('button', { name: 'Install' })).toBeDisabled();
  await user.type(within(dialog).getByPlaceholderText('Admin password'), password);
  await waitFor(() => expect(within(dialog).getByRole('button', { name: 'Install' })).toBeEnabled());
  await user.click(within(dialog).getByRole('button', { name: 'Install' }));
}

describe('InstallStep with the real install dialog', () => {
  beforeEach(() => {
    sessionStorage.clear();
    vi.clearAllMocks();
    hub.installed = [];
    hub.refuseWith = null;
    hub.hasPublicWeb = false;
    fetchDnsAvailability.mockImplementation(async () => addressIsFree());
    getAppListing.mockImplementation(async ({ path }) => sdkOk({ info: info(path.urn) }));
    getInstalledApps.mockImplementation(async () =>
      sdkOk({ installed: hub.installed.map((urn) => ({ info: info(urn), app: { status: 'running' } })) }),
    );
    installApp.mockImplementation(async ({ path, body, throwOnError }) => {
      const missing = validateAppFormFields({ port: 8301, ...body }, formFields[path.urn] ?? [], { requirePortWhenExposedLocal: true });
      const refusal = missing.length > 0 ? new TranslatableError('APP_INSTALL_FORM_ERROR_INVALID') : hub.refuseWith;
      if (!refusal) {
        hub.installed.push(path.urn);
        return sdkOk({ requestId: '1' });
      }
      if (throwOnError) throw refusal;
      return { error: refusal, response: new Response(null, { status: 400 }) };
    });
  });

  it('installs an app that asks for a password once the person has chosen one', async () => {
    renderStep();

    // Never sent without its answer, so the Hub had nothing to refuse.
    expect(await screen.findByText('Needs your answers')).toBeInTheDocument();
    expect(await screen.findByTestId('status-running')).toBeInTheDocument();
    expect(requestsFor('gitea:store1')).toHaveLength(1);
    expect(requestsFor('nextcloud:store1')).toHaveLength(0);

    await answerWith('correct horse battery');

    await waitFor(() => expect(screen.getAllByTestId('status-running')).toHaveLength(2), { timeout: 5_000 });
    expect(screen.getByText('Installation Complete')).toBeInTheDocument();
    expect(requestsFor('nextcloud:store1')).toHaveLength(1);
    expect(requestsFor('nextcloud:store1')[0]?.[0].body).toMatchObject({
      NEXTCLOUD_ADMIN_USER: 'admin',
      NEXTCLOUD_ADMIN_PASSWORD: 'correct horse battery',
      exposureMode: 'local',
    });
  });

  it('shows why the Hub refused the answers, and takes others', async () => {
    renderStep();
    await screen.findByText('Needs your answers');
    await screen.findByTestId('status-running');

    hub.refuseWith = new TranslatableError('APP_ERROR_PORT_ALREADY_IN_USE', { port: '8301', id: 'gitea' }, { status: 409, url: '' });
    await answerWith('correct horse battery');
    expect(await screen.findByText('Port 8301 is already in use by app gitea')).toBeInTheDocument();
    expect(screen.getByText('Needs your answers')).toBeInTheDocument();

    hub.refuseWith = null;
    await answerWith('correct horse battery');
    await waitFor(() => expect(screen.getByText('Installation Complete')).toBeInTheDocument(), { timeout: 5_000 });
  });

  // On Public Web the form checks the address for some seconds before the install goes out.
  it('drops an install whose dialog was closed while the address was checked', async () => {
    hub.hasPublicWeb = true;
    const pendingChecks: Array<(response: Response) => void> = [];
    const answerChecks = () => {
      for (const answer of pendingChecks.splice(0)) answer(addressIsFree());
    };
    renderStep();
    await screen.findByText('Needs your answers');

    fetchDnsAvailability.mockImplementation(() => new Promise((resolve) => pendingChecks.push(resolve)));
    await answerWith('a password with a tpyo');
    await waitFor(() => expect(pendingChecks.length).toBeGreaterThan(0));
    await userEvent.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());

    await userEvent.click(screen.getByRole('button', { name: 'Answer and install Nextcloud' }));
    const dialog = await screen.findByRole('dialog');
    await userEvent.type(within(dialog).getByPlaceholderText('Admin password'), 'correct horse battery');
    await act(async () => answerChecks());
    await act(() => new Promise((resolve) => setTimeout(resolve, 700)));

    expect(requestsFor('nextcloud:store1')).toHaveLength(0);
    expect(screen.getByRole('dialog')).toBeInTheDocument();

    fetchDnsAvailability.mockImplementation(async () => addressIsFree());
    await userEvent.click(within(dialog).getByRole('button', { name: 'Install' }));
    await act(async () => answerChecks());
    await waitFor(() => expect(requestsFor('nextcloud:store1')).toHaveLength(1), { timeout: 5_000 });
    expect(requestsFor('nextcloud:store1')[0]?.[0].body).toMatchObject({ NEXTCLOUD_ADMIN_PASSWORD: 'correct horse battery' });
  });
});
