import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import { type ComponentProps, StrictMode } from 'react';
import { MemoryRouter } from 'react-router';
import { useForm } from 'react-hook-form';
import type { AppInfo, FormField } from '@/types/app.types';
import { CustomDomainField } from './custom-domain-field';
import { InstallForm } from './install-form';
import { preselectedPublicDomain } from './preselected-public-domain';
import { useAppContext } from '@/context/app-context';
import { LAST_USED_CONFIGS_KEY_PREFIX } from '@/modules/app/lib/install-config-storage';
import { TranslatableError } from '@/types/error.types';

// Polyfill ResizeObserver for Radix UI
global.ResizeObserver = class ResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
};

Object.assign(navigator, {
  clipboard: {
    writeText: vi.fn().mockResolvedValue(undefined),
  },
});

// Mocks
vi.mock('@/context/app-context', () => ({
  useAppContext: vi.fn(),
}));

const { fetchDnsAvailability, fetchPublicWebDiagnostics, repairPublicWebRouting } = vi.hoisted(() => ({
  fetchDnsAvailability: vi.fn(),
  fetchPublicWebDiagnostics: vi.fn().mockResolvedValue(null),
  repairPublicWebRouting: vi.fn(),
}));

vi.mock('@/lib/cloudflare-api', async (importOriginal) => ({
  // Spread the original so a constant the form imports (the shared diagnostics query
  // key) does not have to be restated here — a bare factory makes any new named
  // export a runtime "No export is defined on the mock" the moment it is used.
  ...(await importOriginal<typeof import('@/lib/cloudflare-api')>()),
  fetchDnsAvailability,
  fetchPublicWebDiagnostics,
  repairPublicWebRouting,
}));

const { mockTauriInvoke } = vi.hoisted(() => ({ mockTauriInvoke: vi.fn() }));

vi.mock('@tauri-apps/api/core', () => ({
  invoke: (...args: unknown[]) => mockTauriInvoke(...args),
}));

/*
 * A passthrough spy. Under jsdom the domain picker's native <select> answers a
 * programmatic value change with its first option, so the field shows the Hub
 * domain whatever the form preselected; what the form asked for is read here.
 */
vi.mock('./preselected-public-domain', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./preselected-public-domain')>();
  return { ...actual, preselectedPublicDomain: vi.fn(actual.preselectedPublicDomain) };
});

const { toast } = vi.hoisted(() => ({
  toast: {
    error: vi.fn(),
    success: vi.fn(),
    warning: vi.fn(),
  },
}));

const MCP_ROLE = vi.hoisted(() => ({ manageHub: true, canGrantFull: true }));
vi.mock('@/lib/hooks/use-hub-access', () => ({ useHubAccess: () => ({ manageHub: MCP_ROLE.manageHub, isPending: false }) }));
vi.mock('@/lib/hooks/use-can-grant-full', () => ({ useCanGrantFull: () => MCP_ROLE.canGrantFull }));

vi.mock('sonner', () => ({
  toast: toast,
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => key,
  }),
  Trans: ({ i18nKey }: { i18nKey: string }) => <span>{i18nKey}</span>,
}));

/*
 * `@ci-hub/common/types` is NOT mocked. The picker's confirmation, its notes and
 * the Hub's bind pass all decide with the same shared predicates, and a copy here
 * would let the picker drift from the bind pass while these tests stayed green.
 */

const MOCK_AVAILABLE_DOMAINS = {
  supported: true,
  domains: [] as Array<{ id: string; domain: string; isDefault: boolean; scope?: string; offered?: boolean }>,
};
/**
 * The organization's connected custom domains, as `GET /cloudflare/custom-domains`
 * reports them. `supported: false` is the default because it is the default
 * DEPLOYMENT: an older Companion Portal, or one that did not answer — and the picker must
 * render nothing there rather than an empty dropdown advertising the feature.
 */
const MOCK_CUSTOM_DOMAINS = {
  supported: false,
  domains: [] as Array<{
    id: string;
    domain: string;
    state: 'live' | 'parked' | 'pending' | 'securing' | 'drifted' | 'unknown';
    bindable: boolean;
    targetHostname: string | null;
    boundAppSlug: string | null;
    boundElsewhere: boolean;
  }>,
};
const MOCK_USE_QUERY_RESULT = {
  data: MOCK_AVAILABLE_DOMAINS,
  isLoading: false,
  isFetching: false,
  isError: false,
  refetch: vi.fn(),
};
/** `GET /portal/config`. No portal address by default, as on a Hub with none configured. */
const MOCK_PORTAL_CONFIG = { portalUrl: null as string | null, deviceId: null, registrationUrl: null, demoMode: false };

vi.mock('@tanstack/react-query', () => ({
  useMutation: () => ({
    mutateAsync: vi.fn().mockResolvedValue({}),
    isPending: false,
  }),
  // Keyed, so the queries the form reads cannot answer each other's
  // question — a single shared result had the custom-domain picker reading the
  // platform domain list.
  useQuery: (options: { queryKey?: unknown[] }) => {
    if (options?.queryKey?.[0] === 'getCustomDomains') return { data: MOCK_CUSTOM_DOMAINS, isLoading: false };
    if (options?.queryKey?.[0] === 'getPortalConfig') return { data: MOCK_PORTAL_CONFIG, isLoading: false };
    return MOCK_USE_QUERY_RESULT;
  },
  // The form reaches for a client to refresh the Public Web report after a routing
  // repair. Nothing here repairs anything, so the mock only has to satisfy the hook.
  useQueryClient: () => ({ invalidateQueries: vi.fn() }),
  queryOptions: (options: unknown) => options,
}));

// Mock API client if needed
vi.mock('@/api-client/@tanstack/react-query.gen', () => ({
  getRandomPortMutation: () => ({ mutationFn: vi.fn() }),
  getDomainsOptions: () => ({ queryKey: ['getDomains'], queryFn: vi.fn() }),
  getCustomDomainsOptions: () => ({ queryKey: ['getCustomDomains'], queryFn: vi.fn() }),
  getPortalConfigOptions: () => ({ queryKey: ['getPortalConfig'], queryFn: vi.fn() }),
}));

describe('InstallForm', () => {
  afterEach(() => {
    MOCK_AVAILABLE_DOMAINS.supported = true;
    MOCK_AVAILABLE_DOMAINS.domains = [];
    MOCK_USE_QUERY_RESULT.isFetching = false;
    MOCK_USE_QUERY_RESULT.isLoading = false;
    MOCK_CUSTOM_DOMAINS.supported = false;
    MOCK_CUSTOM_DOMAINS.domains = [];
    MOCK_PORTAL_CONFIG.portalUrl = null;
    vi.useRealTimers();
    vi.clearAllMocks();
  });

  const createContext = (advancedMode: boolean) => ({
    userSettings: {
      ciHubOrganizationSlug: undefined,
      localDomain: 'ci.lan',
      domain: 'example.com',
      maxBackups: 5,
      guestDashboard: false,
    },
    user: { advancedMode },
    isProduction: true,
    cloudflareAvailable: true,
    tailscaleAvailable: false,
  });

  const baseInfo = {
    urn: 'app:store',
    form_fields: [],
    exposable: false,
    dynamic_config: false,
  } as unknown as AppInfo;

  it('should display organization slug in subdomain suffix when present', () => {
    vi.mocked(useAppContext).mockReturnValue({
      userSettings: {
        ciHubOrganizationSlug: 'Josh', // Case insensitive check
        localDomain: 'ci.lan',
        domain: 'example.com',
        maxBackups: 5,
        guestDashboard: false,
      },
      user: { advancedMode: true },
      isProduction: true,
      cloudflareAvailable: true,
      tailscaleAvailable: false,
    } as unknown as ReturnType<typeof useAppContext>);

    const mockInfo = {
      urn: 'app:store',
      form_fields: [],
      exposable: true,
      dynamic_config: true,
    } as unknown as AppInfo;

    render(
      <MemoryRouter>
        <InstallForm info={mockInfo} onSubmit={vi.fn()} formId="test-form" formFields={[]} />
      </MemoryRouter>,
    );

    // Expect to see "-josh.example.com" (lowercased)
    expect(screen.getAllByText(/-josh.example.com/).length).toBeGreaterThan(0);
  });

  it('should fallback to public domain when organization slug is missing', () => {
    vi.mocked(useAppContext).mockReturnValue({
      userSettings: {
        ciHubOrganizationSlug: undefined,
        localDomain: 'ci.lan',
        domain: 'example.com',
        maxBackups: 5,
        guestDashboard: false,
      },
      user: { advancedMode: true },
      isProduction: true,
      cloudflareAvailable: true,
      tailscaleAvailable: false,
    } as unknown as ReturnType<typeof useAppContext>);

    const mockInfo = {
      urn: 'app:store',
      form_fields: [],
      exposable: true,
      dynamic_config: true,
    } as unknown as AppInfo;

    render(
      <MemoryRouter>
        <InstallForm info={mockInfo} onSubmit={vi.fn()} formId="test-form" formFields={[]} />
      </MemoryRouter>,
    );

    // Expect to see "-example.com"
    expect(screen.getByText(/-example.com/)).toBeInTheDocument();
  });

  describe('the link to the Network settings while Private VPN is unavailable', () => {
    const renderForm = (hasCompletedOnboarding: boolean) => {
      vi.mocked(useAppContext).mockReturnValue({
        userSettings: {
          ciHubOrganizationSlug: undefined,
          localDomain: 'ci.lan',
          domain: 'example.com',
          maxBackups: 5,
          guestDashboard: false,
        },
        user: { advancedMode: false, hasCompletedOnboarding },
        isProduction: true,
        cloudflareAvailable: true,
        tailscaleAvailable: false,
      } as unknown as ReturnType<typeof useAppContext>);

      const mockInfo = {
        urn: 'app:store',
        form_fields: [],
        exposable: true,
        dynamic_config: true,
      } as unknown as AppInfo;

      render(
        <MemoryRouter>
          <InstallForm info={mockInfo} onSubmit={vi.fn()} formId="test-form" formFields={[]} />
        </MemoryRouter>,
      );
      return screen.queryByRole('link', { name: 'APP_INSTALL_FORM_EXPOSURE_TAILSCALE_SETUP_LINK' });
    };

    it('is shown', () => {
      expect(renderForm(true)).toHaveAttribute('href', '/settings?tab=network');
    });

    it('is left out during setup, which every other page leads back to', () => {
      expect(renderForm(false)).not.toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'COMMON_PRIVATE_VPN' })).toBeDisabled();
    });
  });

  it('renders exposure mode buttons in local, private vpn, public order', () => {
    vi.mocked(useAppContext).mockReturnValue({
      userSettings: {
        ciHubOrganizationSlug: 'bc',
        ciHubDeviceSlug: 'blaptop',
        localDomain: 'ci.lan',
        domain: 'companionintelligence.com',
        maxBackups: 5,
        guestDashboard: false,
      },
      user: { advancedMode: false },
      isProduction: true,
      cloudflareAvailable: true,
      tailscaleAvailable: true,
      tailscaleNodeFqdn: 'hub-tailscale-1.example.ts.net',
    } as unknown as ReturnType<typeof useAppContext>);

    const mockInfo = {
      urn: 'ci-openclaw:store',
      form_fields: [],
      exposable: true,
      dynamic_config: true,
    } as unknown as AppInfo;

    render(
      <MemoryRouter>
        <InstallForm info={mockInfo} onSubmit={vi.fn()} formId="test-form" formFields={[]} />
      </MemoryRouter>,
    );

    const buttons = screen
      .getAllByRole('button')
      .filter((button) =>
        ['APP_INSTALL_FORM_EXPOSURE_LOCAL', 'COMMON_PRIVATE_VPN', 'APP_INSTALL_FORM_EXPOSURE_CLOUDFLARE'].includes(button.textContent ?? ''),
      );

    expect(buttons.map((button) => button.textContent)).toEqual([
      'APP_INSTALL_FORM_EXPOSURE_LOCAL',
      'COMMON_PRIVATE_VPN',
      'APP_INSTALL_FORM_EXPOSURE_CLOUDFLARE',
    ]);
  });

  // The app's own MCP key would reach the apps beside it, so an install asks first, and "No access"
  // is what a click-through gives.
  describe('an app that asks for the Hub MCP tools', () => {
    const info = { ...baseInfo, urn: 'agent:someone-elses-store', hub_integration: { mcp_client: true } } as unknown as AppInfo;

    beforeEach(() => {
      MCP_ROLE.manageHub = true;
      MCP_ROLE.canGrantFull = true;
      vi.mocked(useAppContext).mockReturnValue(createContext(false) as unknown as ReturnType<typeof useAppContext>);
    });

    const renderForm = (props: Partial<ComponentProps<typeof InstallForm>> = {}) =>
      render(
        <MemoryRouter>
          <InstallForm info={info} onSubmit={vi.fn()} formId="test-form" formFields={[]} {...props} />
        </MemoryRouter>,
      );

    it('asks on install, with no access chosen', () => {
      renderForm();

      expect(screen.getByTestId('install-form-mcp-section')).toBeInTheDocument();
      expect(screen.getByTestId('install-form-mcp-access-none')).toBeChecked();
    });

    it('submits no access when nothing was chosen', async () => {
      const onSubmit = vi.fn();
      renderForm({ onSubmit });

      fireEvent.submit(document.getElementById('test-form') as HTMLFormElement);

      await waitFor(() => expect(onSubmit).toHaveBeenCalled());
      expect(onSubmit.mock.calls[0]?.[0]).toMatchObject({ mcpAccess: 'none' });
    });

    it('submits the level chosen', async () => {
      const onSubmit = vi.fn();
      renderForm({ onSubmit });

      await userEvent.click(screen.getByTestId('install-form-mcp-access-write'));
      fireEvent.submit(document.getElementById('test-form') as HTMLFormElement);

      await waitFor(() => expect(onSubmit).toHaveBeenCalled());
      expect(onSubmit.mock.calls[0]?.[0]).toMatchObject({ mcpAccess: 'write' });
    });

    it('lets a member see the question but give nothing', () => {
      MCP_ROLE.manageHub = false;
      renderForm();

      expect(screen.getByTestId('install-form-mcp-access-write')).toBeDisabled();
      expect(screen.getByText('APP_MCP_ACCESS_MANAGER_REQUIRED')).toBeInTheDocument();
    });

    it('offers full only to an owner or admin', () => {
      MCP_ROLE.canGrantFull = false;
      renderForm();

      expect(screen.getByTestId('install-form-mcp-access-full')).toBeDisabled();
      expect(screen.getByTestId('install-form-mcp-access-write')).toBeEnabled();
    });

    it('does not ask in the settings dialog, where the Hub access section answers it', () => {
      renderForm({ isEdit: true, initialValues: {} });

      expect(screen.queryByTestId('install-form-mcp-section')).not.toBeInTheDocument();
    });

    it('does not ask for an app that does not want the tools', () => {
      render(
        <MemoryRouter>
          <InstallForm info={baseInfo} onSubmit={vi.fn()} formId="test-form" formFields={[]} />
        </MemoryRouter>,
      );

      expect(screen.queryByTestId('install-form-mcp-section')).not.toBeInTheDocument();
    });
  });

  describe('an app whose listing needs a public address', () => {
    const info = {
      urn: 'matrix-conduit:store',
      form_fields: [],
      exposable: true,
      dynamic_config: true,
      force_expose: true,
      port: 6167,
    } as unknown as AppInfo;
    const onValidityChange = vi.fn();

    const renderForm = (props: Partial<ComponentProps<typeof InstallForm>> = {}, context: { cloudflareAvailable?: boolean } = {}) => {
      vi.mocked(useAppContext).mockReturnValue({
        ...createContext(false),
        tailscaleAvailable: true,
        ...context,
      } as unknown as ReturnType<typeof useAppContext>);

      return render(
        <MemoryRouter>
          <InstallForm info={info} onSubmit={vi.fn()} formId="test-form" formFields={[]} onValidityChange={onValidityChange} {...props} />
        </MemoryRouter>,
      );
    };

    it('offers only Public web and says why', async () => {
      renderForm();

      expect(screen.getByRole('button', { name: 'APP_INSTALL_FORM_EXPOSURE_LOCAL' })).toBeDisabled();
      expect(screen.getByRole('button', { name: 'COMMON_PRIVATE_VPN' })).toBeDisabled();
      expect(screen.getByRole('button', { name: 'APP_INSTALL_FORM_EXPOSURE_CLOUDFLARE' })).toBeEnabled();
      expect(screen.getByText('APP_INSTALL_FORM_EXPOSURE_PUBLIC_WEB_ONLY')).toBeInTheDocument();
      await waitFor(() => expect(onValidityChange).toHaveBeenLastCalledWith(true));
    });

    it('submits Public web with nothing that needs a typed domain', async () => {
      const onSubmit = vi.fn();
      renderForm({ onSubmit });

      await waitFor(() => expect(onValidityChange).toHaveBeenLastCalledWith(true));
      fireEvent.submit(document.getElementById('test-form') as HTMLFormElement);

      await waitFor(() => expect(onSubmit).toHaveBeenCalled());
      const [submitted] = onSubmit.mock.calls[0] as [Record<string, unknown>];
      expect(submitted).toMatchObject({ exposureMode: 'cloudflare', exposedLocal: true });
      expect(submitted.exposed).toBeUndefined();
    });

    it('keeps Install off where this Hub has no Public web', async () => {
      renderForm({}, { cloudflareAvailable: false });

      expect(screen.getByRole('button', { name: 'APP_INSTALL_FORM_EXPOSURE_CLOUDFLARE' })).toBeDisabled();
      await waitFor(() => expect(onValidityChange).toHaveBeenCalled());
      expect(onValidityChange).not.toHaveBeenCalledWith(true);
    });

    it('keeps Install off until the domain its name goes on is known', async () => {
      MOCK_USE_QUERY_RESULT.isFetching = true;
      renderForm();

      await waitFor(() => expect(onValidityChange).toHaveBeenCalled());
      expect(onValidityChange).not.toHaveBeenCalledWith(true);
    });

    it('keeps Install off when the domain list could not be read', async () => {
      MOCK_AVAILABLE_DOMAINS.supported = false;
      renderForm();

      await waitFor(() => expect(onValidityChange).toHaveBeenCalled());
      expect(onValidityChange).not.toHaveBeenCalledWith(true);
    });

    it('turns Install on once a domain the list offers is preselected', async () => {
      MOCK_AVAILABLE_DOMAINS.domains = [{ id: '1', domain: 'ci9.pw', isDefault: true }];
      renderForm();

      await waitFor(() => expect(onValidityChange).toHaveBeenLastCalledWith(true));
    });

    it('still requires what the listing marks required', async () => {
      const required = { label: 'Open registration', type: 'text', required: true, env_variable: 'REGISTRATION_OPEN' } as FormField;
      renderForm({ formFields: [required] });

      await waitFor(() => expect(onValidityChange).toHaveBeenCalled());
      expect(onValidityChange).not.toHaveBeenCalledWith(true);
    });

    it('keeps the other modes for an app with no such need', () => {
      renderForm({ info: { ...info, force_expose: false } });

      expect(screen.getByRole('button', { name: 'APP_INSTALL_FORM_EXPOSURE_LOCAL' })).toBeEnabled();
      expect(screen.getByRole('button', { name: 'COMMON_PRIVATE_VPN' })).toBeEnabled();
      expect(screen.queryByText('APP_INSTALL_FORM_EXPOSURE_PUBLIC_WEB_ONLY')).not.toBeInTheDocument();
    });
  });

  it('shows advanced settings toggle in simple mode when optional fields exist', () => {
    vi.mocked(useAppContext).mockReturnValue(createContext(false) as unknown as ReturnType<typeof useAppContext>);

    const formFields = [
      {
        env_variable: 'REQUIRED_FIELD',
        label: 'Required field',
        type: 'text',
        required: true,
      },
      {
        env_variable: 'OPTIONAL_FIELD',
        label: 'Optional field',
        type: 'text',
        required: false,
      },
    ] as never[];

    render(
      <MemoryRouter>
        <InstallForm info={baseInfo} onSubmit={vi.fn()} formId="test-form" formFields={formFields} />
      </MemoryRouter>,
    );

    expect(screen.getByRole('switch', { name: 'APP_INSTALL_FORM_SHOW_ADVANCED_SETTINGS' })).toBeInTheDocument();
    expect(screen.getByText('Required field')).toBeInTheDocument();
    expect(screen.queryByText('Optional field')).not.toBeInTheDocument();
  });

  it('reveals optional fields when advanced settings toggle is enabled in simple mode', () => {
    vi.mocked(useAppContext).mockReturnValue(createContext(false) as unknown as ReturnType<typeof useAppContext>);

    const formFields = [
      {
        env_variable: 'OPTIONAL_FIELD',
        label: 'Optional field',
        type: 'text',
        required: false,
      },
    ] as never[];

    render(
      <MemoryRouter>
        <InstallForm info={baseInfo} onSubmit={vi.fn()} formId="test-form" formFields={formFields} />
      </MemoryRouter>,
    );

    const toggle = screen.getByRole('switch', { name: 'APP_INSTALL_FORM_SHOW_ADVANCED_SETTINGS' });
    fireEvent.click(toggle);

    expect(screen.getByText('Optional field')).toBeInTheDocument();
  });

  it('surfaces the full hostname from the DNS availability response', async () => {
    vi.useFakeTimers();
    fetchDnsAvailability.mockResolvedValue(
      new Response(
        JSON.stringify({
          available: false,
          message: 'DNS record already exists for ci-openclaw-blaptop-bc.companionintelligence.com',
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );

    vi.mocked(useAppContext).mockReturnValue({
      userSettings: {
        ciHubOrganizationSlug: 'bc',
        ciHubDeviceSlug: 'blaptop',
        localDomain: 'ci.lan',
        domain: 'companionintelligence.com',
        maxBackups: 5,
        guestDashboard: false,
      },
      user: { advancedMode: true },
      isProduction: true,
      cloudflareAvailable: true,
      tailscaleAvailable: false,
    } as unknown as ReturnType<typeof useAppContext>);

    const mockInfo = {
      urn: 'ci-openclaw:store',
      form_fields: [],
      exposable: true,
      dynamic_config: true,
    } as unknown as AppInfo;

    render(
      <MemoryRouter>
        <InstallForm info={mockInfo} onSubmit={vi.fn()} formId="test-form" formFields={[]} />
      </MemoryRouter>,
    );

    await act(async () => {
      await vi.advanceTimersByTimeAsync(600);
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(screen.getByText('DNS record already exists for ci-openclaw-blaptop-bc.companionintelligence.com')).toBeInTheDocument();
  });

  it('passes the current app urn when validating DNS inside the settings dialog flow', async () => {
    vi.useFakeTimers();
    fetchDnsAvailability.mockResolvedValue(
      new Response(JSON.stringify({ available: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );

    vi.mocked(useAppContext).mockReturnValue({
      userSettings: {
        ciHubOrganizationSlug: 'bc',
        ciHubDeviceSlug: 'blaptop',
        localDomain: 'ci.lan',
        domain: 'companionintelligence.com',
        maxBackups: 5,
        guestDashboard: false,
      },
      user: { advancedMode: true },
      isProduction: true,
      cloudflareAvailable: true,
      tailscaleAvailable: false,
    } as unknown as ReturnType<typeof useAppContext>);

    const mockInfo = {
      urn: 'ci-openclaw:store',
      form_fields: [],
      exposable: true,
      dynamic_config: true,
    } as unknown as AppInfo;

    render(
      <MemoryRouter>
        <InstallForm info={mockInfo} onSubmit={vi.fn()} formId="test-form" formFields={[]} editingAppUrn="ci-openclaw:store" />
      </MemoryRouter>,
    );

    await act(async () => {
      await vi.advanceTimersByTimeAsync(600);
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(fetchDnsAvailability).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ appUrn: 'ci-openclaw:store' }));
  });

  it('does not keep rechecking DNS availability after a successful response', async () => {
    vi.useFakeTimers();
    fetchDnsAvailability.mockResolvedValue(
      new Response(JSON.stringify({ available: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );

    vi.mocked(useAppContext).mockReturnValue({
      userSettings: {
        ciHubOrganizationSlug: 'bc',
        ciHubDeviceSlug: 'blaptop',
        localDomain: 'ci.lan',
        domain: 'companionintelligence.com',
        maxBackups: 5,
        guestDashboard: false,
      },
      user: { advancedMode: true },
      isProduction: true,
      cloudflareAvailable: true,
      tailscaleAvailable: false,
    } as unknown as ReturnType<typeof useAppContext>);

    const mockInfo = {
      urn: 'ci-openclaw:store',
      form_fields: [],
      exposable: true,
      dynamic_config: true,
    } as unknown as AppInfo;

    render(
      <MemoryRouter>
        <InstallForm info={mockInfo} onSubmit={vi.fn()} formId="test-form" formFields={[]} />
      </MemoryRouter>,
    );

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1800);
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(fetchDnsAvailability).toHaveBeenCalledTimes(1);
  });

  it('shows optional fields by default and hides toggle in advanced mode', () => {
    vi.mocked(useAppContext).mockReturnValue(createContext(true) as unknown as ReturnType<typeof useAppContext>);

    const formFields = [
      {
        env_variable: 'OPTIONAL_FIELD',
        label: 'Optional field',
        type: 'text',
        required: false,
      },
    ] as never[];

    render(
      <MemoryRouter>
        <InstallForm info={baseInfo} onSubmit={vi.fn()} formId="test-form" formFields={formFields} />
      </MemoryRouter>,
    );

    expect(screen.queryByRole('switch', { name: 'APP_INSTALL_FORM_SHOW_ADVANCED_SETTINGS' })).not.toBeInTheDocument();
    expect(screen.getByText('Optional field')).toBeInTheDocument();
  });

  it('does not run DNS availability checks for Private VPN exposure mode', async () => {
    vi.useFakeTimers();
    vi.mocked(useAppContext).mockReturnValue({
      userSettings: {
        ciHubOrganizationSlug: 'bc',
        ciHubDeviceSlug: 'blaptop',
        localDomain: 'ci.lan',
        domain: 'companionintelligence.com',
        maxBackups: 5,
        guestDashboard: false,
      },
      user: { advancedMode: true },
      isProduction: true,
      cloudflareAvailable: true,
      tailscaleAvailable: true,
      tailscaleNodeFqdn: 'hub-tailscale-1.example.ts.net',
    } as unknown as ReturnType<typeof useAppContext>);

    const mockInfo = {
      urn: 'ci-openclaw:store',
      form_fields: [],
      exposable: true,
      dynamic_config: true,
      port: 3000,
    } as unknown as AppInfo;

    render(
      <MemoryRouter>
        <InstallForm info={mockInfo} onSubmit={vi.fn()} formId="test-form" formFields={[]} initialValues={{ exposureMode: 'tailscale' }} />
      </MemoryRouter>,
    );

    await act(async () => {
      await vi.advanceTimersByTimeAsync(600);
      await Promise.resolve();
    });

    expect(fetchDnsAvailability).not.toHaveBeenCalled();
  });

  /*
   * On Public Web the submit runs a last DNS check through Companion Portal, which took 4 to 7 s on
   * a slow link. Nothing on screen moved in that time: a subdomain the form refuses by itself got
   * its error only after the check, and the dialog's button had no spinner and still took clicks.
   */
  describe('submitting on Public Web in production', () => {
    const INFO = { urn: 'cyberchef:ci-marketplace', form_fields: [], exposable: true, dynamic_config: true, port: 8080 } as unknown as AppInfo;
    const CONTEXT = {
      userSettings: {
        ciHubOrganizationSlug: 'acme',
        ciHubDeviceSlug: 'core2',
        localDomain: 'ci.lan',
        domain: 'companionintelligence.com',
        maxBackups: 5,
        guestDashboard: false,
      },
      user: { advancedMode: false },
      isProduction: true,
      cloudflareAvailable: true,
      tailscaleAvailable: false,
    } as unknown as ReturnType<typeof useAppContext>;

    /** Every DNS check waits for `answerChecks`, as one does on a slow link. */
    const pendingChecks: Array<(response: Response) => void> = [];
    const answerChecks = () => {
      for (const answer of pendingChecks.splice(0)) {
        answer(new Response(JSON.stringify({ available: true }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
      }
    };

    beforeEach(() => {
      MOCK_AVAILABLE_DOMAINS.domains = [{ id: 'd1', domain: 'companionintelligence.com', isDefault: true, offered: true }];
      vi.mocked(useAppContext).mockReturnValue(CONTEXT);
      fetchDnsAvailability.mockImplementation(() => new Promise<Response>((resolve) => pendingChecks.push(resolve)));
    });

    afterEach(() => {
      answerChecks();
      // `vi.clearAllMocks` keeps implementations, and later tests must not inherit a check that never answers.
      fetchDnsAvailability.mockReset();
    });

    const renderForm = (localSubdomain: string, props: Partial<ComponentProps<typeof InstallForm>> = {}) =>
      render(
        <MemoryRouter>
          <InstallForm
            info={INFO}
            onSubmit={vi.fn()}
            formId="test-form"
            formFields={[]}
            initialValues={{ exposureMode: 'cloudflare', localSubdomain }}
            isEdit
            {...props}
          />
        </MemoryRouter>,
      );

    const submit = async (container: HTMLElement) => {
      await act(async () => {
        fireEvent.submit(container.querySelector('form') as HTMLFormElement);
      });
    };

    it('shows a subdomain it can refuse by itself at once, while the DNS check is still out', async () => {
      const onSubmit = vi.fn();
      const { container } = renderForm('My_App', { onSubmit });

      await submit(container);

      await waitFor(() => {
        expect(toast.error).toHaveBeenCalledWith('APP_INSTALL_FORM_ERROR_INVALID');
      });
      expect(screen.getByText('APP_INSTALL_FORM_ERROR_LOCAL_SUBDOMAIN_FORMAT')).toBeInTheDocument();
      expect(onSubmit).not.toHaveBeenCalled();
    });

    it('reports itself submitting from the submit until the DNS check answers', async () => {
      const onSubmit = vi.fn();
      const onSubmittingChange = vi.fn();
      const { container } = renderForm('cyberchef', { onSubmit, onSubmittingChange });

      await submit(container);

      await waitFor(() => {
        expect(onSubmittingChange).toHaveBeenLastCalledWith(true);
      });
      expect(onSubmit).not.toHaveBeenCalled();

      // Answers every check that is out, the final one too once it has gone out.
      await waitFor(() => {
        answerChecks();
        expect(onSubmit).toHaveBeenCalledOnce();
      });
      await waitFor(() => {
        expect(onSubmittingChange).toHaveBeenLastCalledWith(false);
      });
    });
  });

  describe('restarting for a newly connected custom domain', () => {
    /*
     * Connecting a domain to a running app leaves it on its old address until it
     * restarts, and the restart makes it briefly unavailable — so by default a
     * person picks the moment. This setting is the app owner saying "just do it".
     */
    const INFO = {
      urn: 'comfyui:store',
      form_fields: [],
      exposable: true,
      dynamic_config: true,
      port: 8188,
    } as unknown as AppInfo;

    // Not production, so the submit below is not held up by the live DNS check.
    const CONTEXT = {
      userSettings: {
        ciHubOrganizationSlug: 'acme',
        ciHubDeviceSlug: 'core2',
        localDomain: 'ci.lan',
        domain: 'companionintelligence.com',
        maxBackups: 5,
        guestDashboard: false,
      },
      user: { advancedMode: true },
      isProduction: false,
      cloudflareAvailable: true,
      tailscaleAvailable: false,
    } as unknown as ReturnType<typeof useAppContext>;

    const renderForm = (initialValues: Record<string, unknown>, onSubmit = vi.fn()) => {
      vi.mocked(useAppContext).mockReturnValue(CONTEXT);

      return render(
        <MemoryRouter>
          <InstallForm info={INFO} onSubmit={onSubmit} formId="test-form" formFields={[]} initialValues={initialValues} />
        </MemoryRouter>,
      );
    };

    // The Switch carries aria-label={name}, so its accessible name is the field name.
    const setting = () => screen.queryByRole('switch', { name: /APP_INSTALL_FORM_AUTO_RESTART_ON_DOMAIN_CHANGE/ });

    const connected = {
      id: 'cd_1',
      domain: 'comfy.acme.com',
      state: 'parked' as const,
      bindable: true,
      targetHostname: null,
      boundAppSlug: null,
      boundElsewhere: false,
    };

    // By role, not by text: Radix mirrors an item's label into the trigger.
    const pick = (option: RegExp | string) => {
      fireEvent.click(screen.getByLabelText('APP_INSTALL_FORM_CUSTOM_DOMAIN'));
      fireEvent.click(screen.getByRole('option', { name: option }));
    };

    const submit = async (container: HTMLElement, onSubmit: ReturnType<typeof vi.fn>) => {
      await act(async () => {
        fireEvent.submit(container.querySelector('form') as HTMLFormElement);
      });
      await waitFor(() => {
        expect(onSubmit).toHaveBeenCalledOnce();
      });

      return onSubmit.mock.calls[0]?.[0];
    };

    afterEach(() => {
      vi.unstubAllEnvs();
      MOCK_CUSTOM_DOMAINS.supported = false;
      MOCK_CUSTOM_DOMAINS.domains = [];
    });

    it('is hidden on the iOS build, where a custom domain is a paid add-on', () => {
      vi.stubEnv('VITE_HUB_HIDE_PAID_SURFACES', 'true');
      MOCK_CUSTOM_DOMAINS.supported = true;
      MOCK_CUSTOM_DOMAINS.domains = [connected];

      renderForm({ exposureMode: 'cloudflare' });

      expect(screen.queryByLabelText('APP_INSTALL_FORM_CUSTOM_DOMAIN')).not.toBeInTheDocument();
    });

    it('is not offered until a custom domain is chosen', () => {
      // The organization has no custom domain, so there is no picker either.
      MOCK_CUSTOM_DOMAINS.supported = true;
      const { unmount } = renderForm({ exposureMode: 'cloudflare' });
      expect(setting()).not.toBeInTheDocument();
      unmount();

      // The picker is there, still on the platform address.
      MOCK_CUSTOM_DOMAINS.domains = [connected];
      renderForm({ exposureMode: 'cloudflare' });
      expect(screen.getByLabelText('APP_INSTALL_FORM_CUSTOM_DOMAIN')).toBeInTheDocument();
      expect(setting()).not.toBeInTheDocument();
    });

    it('is offered, and off, once a custom domain is chosen', () => {
      MOCK_CUSTOM_DOMAINS.supported = true;
      MOCK_CUSTOM_DOMAINS.domains = [connected];

      renderForm({ exposureMode: 'cloudflare' });
      pick(/comfy\.acme\.com/);

      expect(setting()).toBeInTheDocument();
      expect(setting()).not.toBeChecked();
      expect(screen.getByText('APP_INSTALL_FORM_AUTO_RESTART_ON_DOMAIN_CHANGE')).toBeInTheDocument();
    });

    it('is offered for the domain a saved app uses', () => {
      MOCK_CUSTOM_DOMAINS.supported = true;
      MOCK_CUSTOM_DOMAINS.domains = [connected];

      renderForm({ exposureMode: 'cloudflare', customDomain: 'comfy.acme.com' });

      expect(setting()).toBeInTheDocument();
    });

    it('is not offered for a domain the organization no longer has', () => {
      // No domains listed at all: the picker hides too.
      MOCK_CUSTOM_DOMAINS.supported = true;
      const { unmount } = renderForm({ exposureMode: 'cloudflare', customDomain: 'comfy.acme.com' });
      expect(setting()).not.toBeInTheDocument();
      unmount();

      // Other domains listed: the picker marks this one "no longer available".
      MOCK_CUSTOM_DOMAINS.domains = [{ ...connected, id: 'cd_2', domain: 'wiki.acme.com' }];
      renderForm({ exposureMode: 'cloudflare', customDomain: 'comfy.acme.com' });
      expect(screen.getByLabelText('APP_INSTALL_FORM_CUSTOM_DOMAIN')).toHaveTextContent('comfy.acme.com');
      expect(setting()).not.toBeInTheDocument();
    });

    it('is not offered where no custom domain can be connected', () => {
      // An older Portal, or one that did not answer: nothing to restart for.
      MOCK_CUSTOM_DOMAINS.supported = false;
      MOCK_CUSTOM_DOMAINS.domains = [connected];
      const { unmount } = renderForm({ exposureMode: 'cloudflare', customDomain: 'comfy.acme.com' });
      expect(setting()).not.toBeInTheDocument();
      unmount();

      // A local-only app has no public route for a custom domain to alias.
      MOCK_CUSTOM_DOMAINS.supported = true;
      renderForm({ exposureMode: 'local', customDomain: 'comfy.acme.com' });
      expect(setting()).not.toBeInTheDocument();
    });

    it('stays on screen for an app saved with it on, domain or not', () => {
      // A setting in force must stay reachable, or nobody could turn it off.
      MOCK_CUSTOM_DOMAINS.supported = true;

      renderForm({ exposureMode: 'cloudflare', autoRestartOnDomainChange: true });

      expect(setting()).toBeChecked();
      fireEvent.click(setting() as HTMLElement);
      expect(setting()).toBeInTheDocument();
      expect(setting()).not.toBeChecked();
    });

    it('keeps a saved setting while it is not shown', async () => {
      // The Portal did not answer, so the switch is hidden; the save must not turn it off.
      const onSubmit = vi.fn();
      const { container } = renderForm({ exposureMode: 'cloudflare', localSubdomain: 'comfyui', autoRestartOnDomainChange: true }, onSubmit);
      expect(setting()).not.toBeInTheDocument();

      expect(await submit(container, onSubmit)).toMatchObject({ autoRestartOnDomainChange: true });
    });

    it('submits the choice', async () => {
      MOCK_CUSTOM_DOMAINS.supported = true;
      MOCK_CUSTOM_DOMAINS.domains = [connected];
      const onSubmit = vi.fn();
      const { container } = renderForm({ exposureMode: 'cloudflare', localSubdomain: 'comfyui' }, onSubmit);

      pick(/comfy\.acme\.com/);
      fireEvent.click(setting() as HTMLElement);
      expect(setting()).toBeChecked();

      expect(await submit(container, onSubmit)).toMatchObject({ customDomain: 'comfy.acme.com', autoRestartOnDomainChange: true });
    });

    it('does not submit the choice once the domain is cleared again', async () => {
      // The switch is gone with the domain, so an answer given while it showed must go too.
      MOCK_CUSTOM_DOMAINS.supported = true;
      MOCK_CUSTOM_DOMAINS.domains = [connected];
      const onSubmit = vi.fn();
      const { container } = renderForm({ exposureMode: 'cloudflare', localSubdomain: 'comfyui' }, onSubmit);

      pick(/comfy\.acme\.com/);
      fireEvent.click(setting() as HTMLElement);
      pick('APP_INSTALL_FORM_CUSTOM_DOMAIN_NONE');
      expect(setting()).not.toBeInTheDocument();

      expect(await submit(container, onSubmit)).toMatchObject({ customDomain: '', autoRestartOnDomainChange: false });
    });
  });

  describe('custom domain picker', () => {
    const CONTEXT = {
      userSettings: {
        ciHubOrganizationSlug: 'acme',
        ciHubDeviceSlug: 'core2',
        localDomain: 'ci.lan',
        domain: 'companionintelligence.com',
        maxBackups: 5,
        guestDashboard: false,
      },
      user: { advancedMode: true },
      isProduction: true,
      cloudflareAvailable: true,
      tailscaleAvailable: false,
    } as unknown as ReturnType<typeof useAppContext>;

    const INFO = {
      urn: 'comfyui:store',
      form_fields: [],
      exposable: true,
      dynamic_config: true,
      port: 8188,
    } as unknown as AppInfo;

    const connected = (overrides: Record<string, unknown> = {}) => ({
      id: 'cd_1',
      domain: 'comfy.acme.com',
      state: 'parked' as const,
      bindable: true,
      targetHostname: null,
      boundAppSlug: null,
      boundElsewhere: false,
      ...overrides,
    });

    const renderForm = (initialValues: Record<string, unknown> = { exposureMode: 'cloudflare' }) => {
      vi.mocked(useAppContext).mockReturnValue(CONTEXT);

      return render(
        <MemoryRouter>
          <InstallForm info={INFO} onSubmit={vi.fn()} formId="test-form" formFields={[]} initialValues={initialValues} />
        </MemoryRouter>,
      );
    };

    it('renders nothing when CI-Cloud could not be asked', () => {
      /*
       * This is not an empty dropdown. An older Companion Portal, or one that did not answer,
       * must not have the Hub advertise a feature it cannot offer — and must not
       * be mistaken for "this organization owns no domains", which is a different
       * sentence with a different next step.
       */
      MOCK_CUSTOM_DOMAINS.supported = false;
      MOCK_CUSTOM_DOMAINS.domains = [connected()];

      renderForm();

      expect(screen.queryByLabelText('APP_INSTALL_FORM_CUSTOM_DOMAIN')).not.toBeInTheDocument();
    });

    it('renders nothing when the organization owns no custom domains', () => {
      MOCK_CUSTOM_DOMAINS.supported = true;
      MOCK_CUSTOM_DOMAINS.domains = [];

      renderForm();

      expect(screen.queryByLabelText('APP_INSTALL_FORM_CUSTOM_DOMAIN')).not.toBeInTheDocument();
    });

    it('offers the organization connected domains under public exposure', () => {
      MOCK_CUSTOM_DOMAINS.supported = true;
      MOCK_CUSTOM_DOMAINS.domains = [connected()];

      renderForm();

      expect(screen.getByLabelText('APP_INSTALL_FORM_CUSTOM_DOMAIN')).toBeInTheDocument();
      // Defaults to the platform address: a custom domain is a choice somebody
      // makes, never one the dialog makes for them.
      expect(screen.getByLabelText('APP_INSTALL_FORM_CUSTOM_DOMAIN')).toHaveTextContent('APP_INSTALL_FORM_CUSTOM_DOMAIN_NONE');
    });

    it('does not offer a custom domain for an app that publishes no public route', () => {
      // A custom domain is delivered by cloning this app's tunnel ingress rule.
      // A local-only app has nothing for one to alias.
      MOCK_CUSTOM_DOMAINS.supported = true;
      MOCK_CUSTOM_DOMAINS.domains = [connected()];

      renderForm({ exposureMode: 'local' });

      expect(screen.queryByLabelText('APP_INSTALL_FORM_CUSTOM_DOMAIN')).not.toBeInTheDocument();
    });

    it('offers a domain whose certificate is still issuing, and says so', () => {
      /*
       * Companion Portal reports `securing` as BINDABLE — Cloudflare gates ownership and
       * TLS independently, so a proved domain routinely has minutes of issuance
       * left, and it finishes on its own. Choosing it is fine; being surprised
       * by it afterwards is not.
       */
      MOCK_CUSTOM_DOMAINS.supported = true;
      MOCK_CUSTOM_DOMAINS.domains = [connected({ state: 'securing' })];

      renderForm();

      expect(screen.getByLabelText('APP_INSTALL_FORM_CUSTOM_DOMAIN')).toBeInTheDocument();
    });

    it('still offers a domain whose state this build has never heard of', () => {
      // A Hub is older than the Portal it talks to for most of its life. An
      // unrecognised state must not make a connected domain disappear.
      MOCK_CUSTOM_DOMAINS.supported = true;
      MOCK_CUSTOM_DOMAINS.domains = [connected({ state: 'unknown' })];

      renderForm();

      expect(screen.getByLabelText('APP_INSTALL_FORM_CUSTOM_DOMAIN')).toBeInTheDocument();
    });

    it('shows the domain a saved app was set up to use', () => {
      MOCK_CUSTOM_DOMAINS.supported = true;
      MOCK_CUSTOM_DOMAINS.domains = [connected()];

      renderForm({ exposureMode: 'cloudflare', customDomain: 'comfy.acme.com' });

      expect(screen.getByLabelText('APP_INSTALL_FORM_CUSTOM_DOMAIN')).toHaveTextContent('comfy.acme.com');
      // And says the restart out loud, rather than springing it after the install.
      expect(screen.getByText(/APP_INSTALL_FORM_CUSTOM_DOMAIN_PENDING_HINT/)).toBeInTheDocument();
    });

    it('shows the closed control the hostname alone, never an option status', () => {
      /*
       * The assertion is `toHaveTextContent(/^…$/)`, not a substring. Radix
       * portals an item's `ItemText` into the trigger, so a status put inside the
       * option followed it there and the collapsed control read
       * "comfy.acme.com — in use by comfyui" where every other select in the
       * dialog shows a short value. A substring assertion passes either way,
       * which is exactly how it shipped.
       */
      MOCK_CUSTOM_DOMAINS.supported = true;
      MOCK_CUSTOM_DOMAINS.domains = [connected({ state: 'live', boundAppSlug: 'wordpress' })];

      renderForm({ exposureMode: 'cloudflare', customDomain: 'comfy.acme.com' });

      expect(screen.getByLabelText('APP_INSTALL_FORM_CUSTOM_DOMAIN')).toHaveTextContent(/^comfy\.acme\.com$/);
    });

    it("recognises the app's own domain when it has no Local Subdomain of its own", async () => {
      /*
       * ⚠ THE FALLBACKS HAVE TO MATCH. `resolveRoutingSubdomain` on the backend
       * falls back to `<appName>-<appStoreSlug>`, which is what the bind sends
       * and what CI-Cloud returns as `boundAppSlug`. The field's PLACEHOLDER is
       * the bare app name, and comparing that instead made every app installed
       * without a Local Subdomain — API, MCP and restore installs — read as
       * somebody else's: the picker asked the operator to confirm moving the
       * app's own domain away from itself.
       */
      MOCK_CUSTOM_DOMAINS.supported = true;
      MOCK_CUSTOM_DOMAINS.domains = [connected({ state: 'live', boundAppSlug: 'comfyui-store', targetHostname: 'comfyui-core2-acme.example.com' })];

      /*
       * `dynamic_config: false`, because that is what leaves `localSubdomain`
       * empty. The form auto-fills it for a dynamic-config app, and an app that
       * carries a subdomain has no fallback to get wrong — so this is the only
       * shape where the two fallbacks are compared against each other.
       */
      vi.mocked(useAppContext).mockReturnValue(CONTEXT);

      render(
        <MemoryRouter>
          <InstallForm
            info={{ ...INFO, dynamic_config: false } as unknown as AppInfo}
            onSubmit={vi.fn()}
            formId="test-form"
            formFields={[]}
            initialValues={{ exposureMode: 'cloudflare' }}
          />
        </MemoryRouter>,
      );

      fireEvent.click(screen.getByLabelText('APP_INSTALL_FORM_CUSTOM_DOMAIN'));
      fireEvent.click(screen.getByRole('option', { name: /comfy\.acme\.com/ }));

      expect(screen.queryByTestId('custom-domain-takeover-confirm')).not.toBeInTheDocument();
      expect(screen.getByLabelText('APP_INSTALL_FORM_CUSTOM_DOMAIN')).toHaveTextContent(/^comfy\.acme\.com$/);
    });

    it('does not warn that a domain is in use by the app being configured', () => {
      /*
       * The normal case in the settings dialog. Telling the operator that
       * choosing this domain takes it away from `comfyui` — while they are
       * editing `comfyui` — warns about nothing and reads as a bug.
       */
      MOCK_CUSTOM_DOMAINS.supported = true;
      MOCK_CUSTOM_DOMAINS.domains = [connected({ state: 'live', boundAppSlug: 'comfyui' })];

      renderForm({ exposureMode: 'cloudflare', localSubdomain: 'comfyui', customDomain: 'comfy.acme.com' });

      expect(screen.queryByText(/APP_INSTALL_FORM_CUSTOM_DOMAIN_IN_USE/)).not.toBeInTheDocument();
    });

    it('names a permanently failed certificate instead of offering it silently', () => {
      /*
       * CI-Cloud reports `failed` with `bindable: true`, deliberately. A build
       * that had not heard of the state parsed it as `unknown`, matched none of
       * the picker's conditions, and rendered a domain whose certificate can
       * never issue as an ordinary choice with no note at all.
       */
      MOCK_CUSTOM_DOMAINS.supported = true;
      MOCK_CUSTOM_DOMAINS.domains = [connected({ state: 'failed' })];

      renderForm();

      fireEvent.click(screen.getByLabelText('APP_INSTALL_FORM_CUSTOM_DOMAIN'));

      expect(screen.getByText('APP_INSTALL_FORM_CUSTOM_DOMAIN_FAILED')).toBeInTheDocument();
    });

    it('asks before moving a domain no device holds any more, and commits nothing until answered', async () => {
      /*
       * CI-Engineering#208, defect 4. The domain was selectable with only a text
       * suffix, and a background heartbeat then moved a production hostname off
       * another device in the organization with no confirmation anywhere.
       *
       * `boundElsewhere` and still `bindable`: its Hub was deleted, so this Hub
       * may take it once somebody confirms. (A CI-Cloud from before CI-Portal#686
       * listed a domain live on a sibling Hub the same way.)
       *
       * ⚠ THE FORM MUST STILL HOLD THE PLATFORM ADDRESS while the question is
       * open. Writing the choice first and the answer second means a save
       * landing between the two records a move with no confirmation attached,
       * which the bind pass reads as a refusal — the operator's choice silently
       * dropped.
       */
      MOCK_CUSTOM_DOMAINS.supported = true;
      MOCK_CUSTOM_DOMAINS.domains = [
        connected({ state: 'live', boundElsewhere: true, bindable: true, targetHostname: 'grafana-core9-acme.example.com' }),
      ];

      renderForm();

      fireEvent.click(screen.getByLabelText('APP_INSTALL_FORM_CUSTOM_DOMAIN'));
      // By role, not by text: Radix mirrors an item's label into the trigger,
      // so a plain text query matches both the option and the collapsed control.
      fireEvent.click(screen.getByRole('option', { name: /comfy\.acme\.com/ }));

      expect(screen.getByTestId('custom-domain-takeover-confirm')).toBeInTheDocument();
      expect(screen.getByLabelText('APP_INSTALL_FORM_CUSTOM_DOMAIN')).toHaveTextContent('APP_INSTALL_FORM_CUSTOM_DOMAIN_NONE');
      // Bindable, so a move this Hub can make itself: no errand to the portal for it.
      expect(screen.queryByTestId('custom-domain-held-elsewhere')).not.toBeInTheDocument();
    });

    it('leaves the domain where it is when the move is declined', async () => {
      MOCK_CUSTOM_DOMAINS.supported = true;
      MOCK_CUSTOM_DOMAINS.domains = [connected({ state: 'live', boundElsewhere: true, targetHostname: 'grafana-core9-acme.example.com' })];

      renderForm();

      fireEvent.click(screen.getByLabelText('APP_INSTALL_FORM_CUSTOM_DOMAIN'));
      // By role, not by text: Radix mirrors an item's label into the trigger,
      // so a plain text query matches both the option and the collapsed control.
      fireEvent.click(screen.getByRole('option', { name: /comfy\.acme\.com/ }));
      fireEvent.click(screen.getByTestId('custom-domain-takeover-cancel'));

      expect(screen.queryByTestId('custom-domain-takeover-confirm')).not.toBeInTheDocument();
      expect(screen.getByLabelText('APP_INSTALL_FORM_CUSTOM_DOMAIN')).toHaveTextContent('APP_INSTALL_FORM_CUSTOM_DOMAIN_NONE');
    });

    it('commits the choice once the move is confirmed', async () => {
      MOCK_CUSTOM_DOMAINS.supported = true;
      MOCK_CUSTOM_DOMAINS.domains = [connected({ state: 'live', boundElsewhere: true, targetHostname: 'grafana-core9-acme.example.com' })];

      renderForm();

      fireEvent.click(screen.getByLabelText('APP_INSTALL_FORM_CUSTOM_DOMAIN'));
      // By role, not by text: Radix mirrors an item's label into the trigger,
      // so a plain text query matches both the option and the collapsed control.
      fireEvent.click(screen.getByRole('option', { name: /comfy\.acme\.com/ }));
      fireEvent.click(screen.getByTestId('custom-domain-takeover-accept'));

      expect(screen.queryByTestId('custom-domain-takeover-confirm')).not.toBeInTheDocument();
      expect(screen.getByLabelText('APP_INSTALL_FORM_CUSTOM_DOMAIN')).toHaveTextContent(/^comfy\.acme\.com$/);
    });

    it('does not ask when the domain is already serving the app being configured', () => {
      // Re-picking the domain an app already serves is not a move, and asking
      // about it would read as a bug in the ordinary settings case.
      MOCK_CUSTOM_DOMAINS.supported = true;
      MOCK_CUSTOM_DOMAINS.domains = [connected({ state: 'live', boundAppSlug: 'comfyui', targetHostname: 'comfyui-core2-acme.example.com' })];

      renderForm({ exposureMode: 'cloudflare', localSubdomain: 'comfyui' });

      fireEvent.click(screen.getByLabelText('APP_INSTALL_FORM_CUSTOM_DOMAIN'));
      // By role, not by text: Radix mirrors an item's label into the trigger,
      // so a plain text query matches both the option and the collapsed control.
      fireEvent.click(screen.getByRole('option', { name: /comfy\.acme\.com/ }));

      expect(screen.queryByTestId('custom-domain-takeover-confirm')).not.toBeInTheDocument();
      expect(screen.getByLabelText('APP_INSTALL_FORM_CUSTOM_DOMAIN')).toHaveTextContent(/^comfy\.acme\.com$/);
    });

    it('warns that clearing the picker releases a domain the app is serving', () => {
      /*
       * CI-Cloud cannot park a connected domain, so this save gives it up
       * entirely and only a person in the portal can reconnect it. Showing that
       * behind the same neutral sentence used when nothing is bound would be the
       * one place this dialog hides an irreversible act.
       */
      MOCK_CUSTOM_DOMAINS.supported = true;
      MOCK_CUSTOM_DOMAINS.domains = [connected({ state: 'live', boundAppSlug: 'comfyui', targetHostname: 'comfyui-core2-acme.example.com' })];

      renderForm({ exposureMode: 'cloudflare', localSubdomain: 'comfyui' });

      expect(screen.getByText('APP_INSTALL_FORM_CUSTOM_DOMAIN_RELEASE_HINT')).toBeInTheDocument();
    });

    it('does not threaten a release when the app is not serving anything', () => {
      MOCK_CUSTOM_DOMAINS.supported = true;
      MOCK_CUSTOM_DOMAINS.domains = [connected()];

      renderForm();

      expect(screen.getByText('APP_INSTALL_FORM_CUSTOM_DOMAIN_HINT')).toBeInTheDocument();
      expect(screen.queryByText('APP_INSTALL_FORM_CUSTOM_DOMAIN_RELEASE_HINT')).not.toBeInTheDocument();
    });

    it('disables a domain another Hub holds, and links to where it can be moved', () => {
      /*
       * CI-Cloud will not bind a domain another device holds, so choosing it here
       * could only be refused. The option used to say "currently serving another
       * app" and nothing more, which left the operator no idea where the move is
       * actually made.
       */
      MOCK_CUSTOM_DOMAINS.supported = true;
      MOCK_CUSTOM_DOMAINS.domains = [
        connected({ state: 'live', boundElsewhere: true, bindable: false, targetHostname: 'grafana-core9-acme.example.com' }),
      ];
      // As `/api/portal/config` serves it: trimmed, with no trailing slash.
      MOCK_PORTAL_CONFIG.portalUrl = 'https://portal.example.com';

      renderForm();

      // Asked before the listbox opens: an open Radix select hides the rest of the dialog from role queries.
      const link = screen.getByRole('link', { name: 'APP_INSTALL_FORM_CUSTOM_DOMAIN_MOVE_IN_PORTAL' });
      expect(link).toHaveAttribute('href', 'https://portal.example.com/org-settings?tab=domains');
      expect(link).toHaveAttribute('target', '_blank');
      expect(link).toHaveAttribute('rel', 'noopener noreferrer');
      expect(screen.getByTestId('custom-domain-held-elsewhere')).toHaveTextContent('APP_INSTALL_FORM_CUSTOM_DOMAIN_ON_ANOTHER_HUB_HINT');

      fireEvent.click(screen.getByLabelText('APP_INSTALL_FORM_CUSTOM_DOMAIN'));
      const option = screen.getByRole('option', { name: /comfy\.acme\.com/ });

      expect(option).toHaveAttribute('aria-disabled', 'true');
      expect(option).toHaveTextContent('APP_INSTALL_FORM_CUSTOM_DOMAIN_ON_ANOTHER_HUB');

      fireEvent.click(option);

      // Nothing to confirm, because no answer given on this Hub could move it.
      expect(screen.queryByTestId('custom-domain-takeover-confirm')).not.toBeInTheDocument();
      expect(screen.getByLabelText('APP_INSTALL_FORM_CUSTOM_DOMAIN')).toHaveTextContent('APP_INSTALL_FORM_CUSTOM_DOMAIN_NONE');
    });

    it('names the remedy without a link when this Hub has no portal address', () => {
      MOCK_CUSTOM_DOMAINS.supported = true;
      MOCK_CUSTOM_DOMAINS.domains = [
        connected({ state: 'live', boundElsewhere: true, bindable: false, targetHostname: 'grafana-core9-acme.example.com' }),
      ];
      MOCK_PORTAL_CONFIG.portalUrl = null;

      renderForm();

      expect(screen.getByTestId('custom-domain-held-elsewhere')).toHaveTextContent('APP_INSTALL_FORM_CUSTOM_DOMAIN_MOVE_IN_PORTAL');
      expect(screen.queryByRole('link', { name: 'APP_INSTALL_FORM_CUSTOM_DOMAIN_MOVE_IN_PORTAL' })).not.toBeInTheDocument();
    });

    it('says a domain is on another Hub while its certificate is still issuing there', () => {
      // That certificate finishes on its own. What matters on this Hub is why the option cannot be chosen.
      MOCK_CUSTOM_DOMAINS.supported = true;
      MOCK_CUSTOM_DOMAINS.domains = [
        connected({ state: 'securing', boundElsewhere: true, bindable: false, targetHostname: 'grafana-core9-acme.example.com' }),
      ];

      renderForm();

      fireEvent.click(screen.getByLabelText('APP_INSTALL_FORM_CUSTOM_DOMAIN'));

      expect(screen.getByRole('option', { name: /comfy\.acme\.com/ })).toHaveTextContent('APP_INSTALL_FORM_CUSTOM_DOMAIN_ON_ANOTHER_HUB');
      expect(screen.queryByText('APP_INSTALL_FORM_CUSTOM_DOMAIN_SECURING')).not.toBeInTheDocument();
    });

    it('says a domain is still verifying rather than on another Hub, while the listing cannot tell who holds it', () => {
      /*
       * Unverified is unbindable for every Hub, so `bindable: false` beside
       * `boundElsewhere` is also what a row whose Hub was deleted looks like.
       * Verification settles it; until then the portal is not the remedy.
       */
      MOCK_CUSTOM_DOMAINS.supported = true;
      MOCK_CUSTOM_DOMAINS.domains = [
        connected({ state: 'pending', boundElsewhere: true, bindable: false, targetHostname: 'grafana-core9-acme.example.com' }),
      ];

      renderForm();

      expect(screen.queryByTestId('custom-domain-held-elsewhere')).not.toBeInTheDocument();

      fireEvent.click(screen.getByLabelText('APP_INSTALL_FORM_CUSTOM_DOMAIN'));

      expect(screen.getByRole('option', { name: /comfy\.acme\.com/ })).toHaveTextContent('APP_INSTALL_FORM_CUSTOM_DOMAIN_VERIFYING');
    });

    it('names a failed certificate on a domain another Hub holds, and does not send anyone to move it', () => {
      // Moving it would not issue the certificate; reconnecting the domain fixes both.
      MOCK_CUSTOM_DOMAINS.supported = true;
      MOCK_CUSTOM_DOMAINS.domains = [
        connected({ state: 'failed', boundElsewhere: true, bindable: false, targetHostname: 'grafana-core9-acme.example.com' }),
      ];

      renderForm();

      expect(screen.queryByTestId('custom-domain-held-elsewhere')).not.toBeInTheDocument();

      fireEvent.click(screen.getByLabelText('APP_INSTALL_FORM_CUSTOM_DOMAIN'));

      expect(screen.getByRole('option', { name: /comfy\.acme\.com/ })).toHaveTextContent('APP_INSTALL_FORM_CUSTOM_DOMAIN_FAILED');
    });

    it('names the domains another Hub holds in the note, because it shows while the listbox is closed', () => {
      const domains = [
        connected({ state: 'live', boundElsewhere: true, bindable: false, targetHostname: 'grafana-core9-acme.example.com' }),
        connected({
          id: 'cd_2',
          domain: 'shop.acme.com',
          state: 'live',
          boundElsewhere: true,
          bindable: false,
          targetHostname: 'shop-core9-acme.example.com',
        }),
        connected({ id: 'cd_3', domain: 'parked.acme.com' }),
      ];
      // A `t` that shows its values, which the module-wide mock drops.
      const t = (key: string, values?: Record<string, string>) => (values ? `${key} ${Object.values(values).join(' ')}` : key);
      // biome-ignore lint/correctness/noComponentHookFactories: this one-shot test harness is rendered once for this assertion.
      const Harness = () => {
        const { control } = useForm();

        return <CustomDomainField control={control} domains={domains as never} supported onTakeoverChange={vi.fn()} t={t} />;
      };

      render(<Harness />);

      expect(screen.getByTestId('custom-domain-held-elsewhere')).toHaveTextContent('comfy.acme.com, shop.acme.com');
      expect(screen.getByTestId('custom-domain-held-elsewhere')).not.toHaveTextContent('parked.acme.com');
    });
  });

  it('hides the subdomain field for Private VPN exposure mode', () => {
    vi.mocked(useAppContext).mockReturnValue({
      userSettings: {
        ciHubOrganizationSlug: 'bc',
        ciHubDeviceSlug: 'blaptop',
        localDomain: 'ci.lan',
        domain: 'companionintelligence.com',
        maxBackups: 5,
        guestDashboard: false,
      },
      user: { advancedMode: true },
      isProduction: true,
      cloudflareAvailable: true,
      tailscaleAvailable: true,
      tailscaleNodeFqdn: 'hub-tailscale-1.example.ts.net',
    } as unknown as ReturnType<typeof useAppContext>);

    const mockInfo = {
      urn: 'ci-openclaw:store',
      form_fields: [],
      exposable: true,
      dynamic_config: true,
      port: 3000,
    } as unknown as AppInfo;

    render(
      <MemoryRouter>
        <InstallForm info={mockInfo} onSubmit={vi.fn()} formId="test-form" formFields={[]} initialValues={{ exposureMode: 'tailscale' }} />
      </MemoryRouter>,
    );

    expect(screen.queryByLabelText('APP_INSTALL_FORM_LOCAL_SUBDOMAIN')).not.toBeInTheDocument();
    expect(screen.getByText('COMMON_HOSTNAME')).toBeInTheDocument();
  });

  it('shows a localhost hostname preview for This machine only exposure mode', () => {
    vi.mocked(useAppContext).mockReturnValue({
      userSettings: {
        ciHubOrganizationSlug: 'bc',
        ciHubDeviceSlug: 'blaptop',
        localDomain: 'ci.lan',
        domain: 'companionintelligence.com',
        maxBackups: 5,
        guestDashboard: false,
      },
      user: { advancedMode: true },
      isProduction: true,
      cloudflareAvailable: true,
      tailscaleAvailable: true,
      tailscaleNodeFqdn: 'hub-tailscale-1.example.ts.net',
    } as unknown as ReturnType<typeof useAppContext>);

    const mockInfo = {
      urn: 'ci-openclaw:store',
      form_fields: [],
      exposable: true,
      dynamic_config: true,
      port: 3001,
    } as unknown as AppInfo;

    render(
      <MemoryRouter>
        <InstallForm info={mockInfo} onSubmit={vi.fn()} formId="test-form" formFields={[]} initialValues={{ exposureMode: 'local' }} />
      </MemoryRouter>,
    );

    expect(screen.getByText('COMMON_HOSTNAME')).toBeInTheDocument();
    expect(screen.getByText('localhost:3001')).toBeInTheDocument();
  });

  const appBaseUrlField = {
    env_variable: 'APP_BASE_URL',
    label: 'Public URL',
    type: 'app_base_url',
    required: true,
  } as never;

  const exposableContext = (overrides: Record<string, unknown> = {}) =>
    ({
      userSettings: {
        ciHubOrganizationSlug: 'bc',
        ciHubDeviceSlug: 'blaptop',
        localDomain: 'ci.lan',
        domain: 'companionintelligence.com',
        maxBackups: 5,
        guestDashboard: false,
      },
      user: { advancedMode: true },
      isProduction: true,
      cloudflareAvailable: true,
      tailscaleAvailable: true,
      tailscaleNodeFqdn: 'hub-tailscale-1.example.ts.net',
      tailscaleHttpsEnabled: false,
      ...overrides,
    }) as unknown as ReturnType<typeof useAppContext>;

  const exposableInfo = (port = 3001) =>
    ({
      urn: 'n8n:store',
      form_fields: [],
      exposable: true,
      dynamic_config: true,
      port,
    }) as unknown as AppInfo;

  const getAppBaseUrlInput = () => screen.getByLabelText(/Public URL/);

  it('prefills app_base_url for local exposure mode', async () => {
    vi.mocked(useAppContext).mockReturnValue(exposableContext());

    render(
      <MemoryRouter>
        <InstallForm
          info={exposableInfo(3001)}
          onSubmit={vi.fn()}
          formId="test-form"
          formFields={[appBaseUrlField]}
          initialValues={{ exposureMode: 'local' }}
        />
      </MemoryRouter>,
    );

    await waitFor(() => {
      expect(getAppBaseUrlInput()).toHaveValue('http://localhost:3001');
    });
  });

  it('prefills app_base_url for cloudflare exposure mode', async () => {
    vi.mocked(useAppContext).mockReturnValue(exposableContext());

    render(
      <MemoryRouter>
        <InstallForm info={exposableInfo()} onSubmit={vi.fn()} formId="test-form" formFields={[appBaseUrlField]} />
      </MemoryRouter>,
    );

    await waitFor(() => {
      expect(getAppBaseUrlInput()).toHaveValue('https://n8n-blaptop-bc.companionintelligence.com');
    });
  });

  it('prefills app_base_url for tailscale exposure mode', async () => {
    vi.mocked(useAppContext).mockReturnValue(exposableContext());

    render(
      <MemoryRouter>
        <InstallForm
          info={exposableInfo(3000)}
          onSubmit={vi.fn()}
          formId="test-form"
          formFields={[appBaseUrlField]}
          initialValues={{ exposureMode: 'tailscale' }}
        />
      </MemoryRouter>,
    );

    await waitFor(() => {
      expect(getAppBaseUrlInput()).toHaveValue('http://hub-tailscale-1.example.ts.net:3000');
    });
  });

  it('does not overwrite configured app_base_url initial values', async () => {
    vi.mocked(useAppContext).mockReturnValue(exposableContext());

    render(
      <MemoryRouter>
        <InstallForm
          info={exposableInfo()}
          onSubmit={vi.fn()}
          formId="test-form"
          formFields={[appBaseUrlField]}
          initialValues={{ exposureMode: 'local', APP_BASE_URL: 'https://custom.example.com' }}
        />
      </MemoryRouter>,
    );

    await waitFor(() => {
      expect(getAppBaseUrlInput()).toHaveValue('https://custom.example.com');
    });
  });

  it('does not overwrite user-edited app_base_url when exposure mode changes', async () => {
    vi.mocked(useAppContext).mockReturnValue(exposableContext());

    render(
      <MemoryRouter>
        <InstallForm
          info={exposableInfo(3001)}
          onSubmit={vi.fn()}
          formId="test-form"
          formFields={[appBaseUrlField]}
          initialValues={{ exposureMode: 'local' }}
        />
      </MemoryRouter>,
    );

    const input = await waitFor(() => {
      const field = getAppBaseUrlInput();
      expect(field).toHaveValue('http://localhost:3001');
      return field;
    });

    fireEvent.change(input, { target: { value: 'https://user.example.com' } });

    fireEvent.click(screen.getByRole('button', { name: 'APP_INSTALL_FORM_EXPOSURE_CLOUDFLARE' }));

    expect(input).toHaveValue('https://user.example.com');
  });

  it('updates auto-prefilled app_base_url when the cloudflare hostname preview changes', async () => {
    vi.mocked(useAppContext).mockReturnValue(exposableContext());

    render(
      <MemoryRouter>
        <InstallForm info={exposableInfo(3001)} onSubmit={vi.fn()} formId="test-form" formFields={[appBaseUrlField]} />
      </MemoryRouter>,
    );

    await waitFor(() => {
      expect(getAppBaseUrlInput()).toHaveValue('https://n8n-blaptop-bc.companionintelligence.com');
    });

    fireEvent.change(screen.getByLabelText(/APP_INSTALL_FORM_LOCAL_SUBDOMAIN/), { target: { value: 'wiki' } });

    await waitFor(() => {
      expect(getAppBaseUrlInput()).toHaveValue('https://wiki-blaptop-bc.companionintelligence.com');
    });
  });

  it('does not show advanced settings toggle when there are no optional fields', () => {
    vi.mocked(useAppContext).mockReturnValue(createContext(false) as unknown as ReturnType<typeof useAppContext>);

    const formFields = [
      {
        env_variable: 'REQUIRED_FIELD',
        label: 'Required field',
        type: 'text',
        required: true,
      },
    ] as never[];

    render(
      <MemoryRouter>
        <InstallForm info={baseInfo} onSubmit={vi.fn()} formId="test-form" formFields={formFields} />
      </MemoryRouter>,
    );

    expect(screen.queryByRole('switch', { name: 'APP_INSTALL_FORM_SHOW_ADVANCED_SETTINGS' })).not.toBeInTheDocument();
    expect(screen.getByText('Required field')).toBeInTheDocument();
  });

  it('shows advanced settings toggle for exposable apps without optional fields in simple mode', () => {
    vi.mocked(useAppContext).mockReturnValue(createContext(false) as unknown as ReturnType<typeof useAppContext>);

    const exposableInfo = {
      ...baseInfo,
      exposable: true,
      dynamic_config: true,
    } as unknown as AppInfo;

    const formFields = [
      {
        env_variable: 'REQUIRED_FIELD',
        label: 'Required field',
        type: 'text',
        required: true,
      },
    ] as never[];

    render(
      <MemoryRouter>
        <InstallForm info={exposableInfo} onSubmit={vi.fn()} formId="test-form" formFields={formFields} />
      </MemoryRouter>,
    );

    expect(screen.getByRole('switch', { name: 'APP_INSTALL_FORM_SHOW_ADVANCED_SETTINGS' })).toBeInTheDocument();
  });

  it('renders the public domain selector inside the subdomain field in simple mode', () => {
    vi.mocked(useAppContext).mockReturnValue(createContext(false) as unknown as ReturnType<typeof useAppContext>);
    MOCK_AVAILABLE_DOMAINS.domains = [{ id: 'd1', domain: 'companionintelligence.com', isDefault: true, offered: true }];

    const exposableInfo = {
      ...baseInfo,
      exposable: true,
      dynamic_config: true,
      urn: 'activepieces:gitstore',
    } as unknown as AppInfo;

    render(
      <MemoryRouter>
        <InstallForm info={exposableInfo} onSubmit={vi.fn()} formId="test-form" formFields={[]} />
      </MemoryRouter>,
    );

    expect(screen.getByLabelText('COMMON_PUBLIC_DOMAIN')).toBeInTheDocument();

    MOCK_AVAILABLE_DOMAINS.domains = [];
    MOCK_CUSTOM_DOMAINS.supported = false;
    MOCK_CUSTOM_DOMAINS.domains = [];
  });

  describe('while there is no domain to pick', () => {
    const exposableInfo = {
      ...baseInfo,
      exposable: true,
      dynamic_config: true,
      urn: 'activepieces:gitstore',
    } as unknown as AppInfo;

    const renderForm = () =>
      render(
        <MemoryRouter>
          <InstallForm info={exposableInfo} onSubmit={vi.fn()} formId="test-form" formFields={[]} />
        </MemoryRouter>,
      );

    it('marks the domain as loading while the list is on its way', () => {
      vi.mocked(useAppContext).mockReturnValue(createContext(false) as unknown as ReturnType<typeof useAppContext>);
      MOCK_USE_QUERY_RESULT.isFetching = true;

      renderForm();

      expect(screen.getByRole('status', { name: 'APP_INSTALL_FORM_DOMAINS_LOADING' })).toBeInTheDocument();
      expect(screen.queryByLabelText('COMMON_PUBLIC_DOMAIN')).not.toBeInTheDocument();
    });

    it('asks for the list again when the Hub could not get it', () => {
      vi.mocked(useAppContext).mockReturnValue(createContext(false) as unknown as ReturnType<typeof useAppContext>);
      MOCK_AVAILABLE_DOMAINS.supported = false;

      renderForm();
      fireEvent.click(screen.getByRole('button', { name: 'APP_INSTALL_FORM_DOMAINS_UNAVAILABLE' }));

      expect(MOCK_USE_QUERY_RESULT.refetch).toHaveBeenCalledTimes(1);
    });
  });

  it('shows hostname details with copy buttons in simple mode', async () => {
    vi.mocked(useAppContext).mockReturnValue({
      userSettings: {
        ciHubOrganizationSlug: 'bc',
        ciHubDeviceSlug: 'blaptop',
        localDomain: 'ci.lan',
        domain: 'companionintelligence.com',
        maxBackups: 5,
        guestDashboard: false,
      },
      user: { advancedMode: false },
      isProduction: true,
      cloudflareAvailable: true,
      tailscaleAvailable: false,
    } as unknown as ReturnType<typeof useAppContext>);
    MOCK_AVAILABLE_DOMAINS.domains = [{ id: 'd1', domain: 'companionintelligence.com', isDefault: true }];

    const mockInfo = {
      urn: 'ci-openclaw:store',
      name: 'OpenClaw WebCLI',
      form_fields: [],
      exposable: true,
      dynamic_config: true,
    } as unknown as AppInfo;

    render(
      <MemoryRouter>
        <InstallForm info={mockInfo} onSubmit={vi.fn()} formId="test-form" formFields={[]} />
      </MemoryRouter>,
    );

    expect(screen.getAllByText('ci-openclaw-blaptop-bc.companionintelligence.com').length).toBeGreaterThan(0);

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Copy COMMON_HOSTNAME' }));
      await Promise.resolve();
    });

    expect(navigator.clipboard.writeText).toHaveBeenCalledWith('ci-openclaw-blaptop-bc.companionintelligence.com');
    expect(toast.success).toHaveBeenCalledWith('SETTINGS_NETWORK_COPIED');

    MOCK_AVAILABLE_DOMAINS.domains = [];
    MOCK_CUSTOM_DOMAINS.supported = false;
    MOCK_CUSTOM_DOMAINS.domains = [];
  });

  it('shows a DNS-specific toast when DNS availability fails', async () => {
    vi.useFakeTimers();
    const onSubmit = vi.fn();
    const dnsMessage = 'DNS record already exists for ci-openclaw-blaptop-bc.companionintelligence.com';
    fetchDnsAvailability.mockResolvedValue(
      new Response(
        JSON.stringify({
          available: false,
          message: dnsMessage,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );

    vi.mocked(useAppContext).mockReturnValue({
      userSettings: {
        ciHubOrganizationSlug: 'bc',
        ciHubDeviceSlug: 'blaptop',
        localDomain: 'ci.lan',
        domain: 'companionintelligence.com',
        maxBackups: 5,
        guestDashboard: false,
      },
      user: { advancedMode: false },
      isProduction: true,
      cloudflareAvailable: true,
      tailscaleAvailable: false,
    } as unknown as ReturnType<typeof useAppContext>);

    const mockInfo = {
      urn: 'ci-openclaw:store',
      form_fields: [],
      exposable: true,
      dynamic_config: true,
    } as unknown as AppInfo;

    render(
      <MemoryRouter>
        <InstallForm info={mockInfo} onSubmit={onSubmit} formId="test-form" formFields={[]} />
      </MemoryRouter>,
    );

    await act(async () => {
      await vi.advanceTimersByTimeAsync(600);
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(onSubmit).not.toHaveBeenCalled();
    expect(toast.error).toHaveBeenCalledWith(dnsMessage);
  });

  // A switch is named by its visible label (see Switch): the label text, then the hint beneath it.
  const getEnableAuthSwitch = () => screen.getByRole('switch', { name: /APP_INSTALL_FORM_ENABLE_AUTH/ });

  it('defaults the enable-auth switch ON for a fresh install', async () => {
    vi.mocked(useAppContext).mockReturnValue(exposableContext());

    render(
      <MemoryRouter>
        <InstallForm info={exposableInfo()} onSubmit={vi.fn()} formId="test-form" formFields={[]} />
      </MemoryRouter>,
    );

    await waitFor(() => {
      expect(getEnableAuthSwitch()).toBeChecked();
    });
  });

  it('lets the operator turn auth OFF on a fresh install without it bouncing back on', async () => {
    // The defaults effect re-runs when the form goes dirty (isDirty is a dependency). Without the
    // `!isDirty` guard it re-asserted the ON default over the operator's very first toggle, so the
    // switch appeared to snap back. One click must now stick.
    vi.mocked(useAppContext).mockReturnValue(exposableContext());

    render(
      <MemoryRouter>
        <InstallForm info={exposableInfo()} onSubmit={vi.fn()} formId="test-form" formFields={[]} />
      </MemoryRouter>,
    );

    await waitFor(() => expect(getEnableAuthSwitch()).toBeChecked());
    await act(async () => {
      fireEvent.click(getEnableAuthSwitch());
    });
    await waitFor(() => expect(getEnableAuthSwitch()).not.toBeChecked());
  });

  it('lets the operator switch exposure mode on a fresh install without it bouncing back', async () => {
    // Same init-effect hazard as enableAuth, on the field the effect seeds first: the resolved
    // default was written unconditionally, so the moment the operator picked a mode the form went
    // dirty, the effect re-ran, and the default overwrote the choice.
    vi.mocked(useAppContext).mockReturnValue(exposableContext());

    render(
      <MemoryRouter>
        <InstallForm info={exposableInfo()} onSubmit={vi.fn()} formId="test-form" formFields={[]} />
      </MemoryRouter>,
    );

    const modeButton = (key: string) => screen.getByRole('button', { name: `APP_INSTALL_FORM_EXPOSURE_${key}` });
    const isSelected = (key: string) => modeButton(key).className.includes('bg-primary');

    // Seeds to the first available mode (cloudflare) on the untouched form.
    await waitFor(() => expect(isSelected('CLOUDFLARE')).toBe(true));

    await act(async () => {
      fireEvent.click(modeButton('LOCAL'));
    });

    await waitFor(() => expect(isSelected('LOCAL')).toBe(true));
    expect(isSelected('CLOUDFLARE')).toBe(false);
  });

  it('reseeds every default when a dirty form is reused for a different app', async () => {
    // The dialog keeps one form instance across apps. Edits made against the PREVIOUS app are
    // stale, so a switch must reseed the whole form — not just the exposure mode, which would
    // leave the new app wearing half of its predecessor's config.
    vi.mocked(useAppContext).mockReturnValue(exposableContext());

    const { rerender } = render(
      <MemoryRouter>
        <InstallForm info={exposableInfo(3001)} onSubmit={vi.fn()} formId="test-form" formFields={[appBaseUrlField]} />
      </MemoryRouter>,
    );

    // Dirty the form against the first app: switch to Local and turn auth off.
    await waitFor(() => expect(getEnableAuthSwitch()).toBeChecked());
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'APP_INSTALL_FORM_EXPOSURE_LOCAL' }));
    });
    await act(async () => {
      fireEvent.click(getEnableAuthSwitch());
    });
    await waitFor(() => expect(getEnableAuthSwitch()).not.toBeChecked());

    // Now the same instance is handed a different app.
    const nextApp = { ...exposableInfo(4242), urn: 'other-app:store' } as never;
    rerender(
      <MemoryRouter>
        <InstallForm info={nextApp} onSubmit={vi.fn()} formId="test-form" formFields={[appBaseUrlField]} />
      </MemoryRouter>,
    );

    // Both the exposure mode AND the port/auth defaults belong to the new app.
    await waitFor(() => expect(getEnableAuthSwitch()).toBeChecked());
    expect(getAppBaseUrlInput()).not.toHaveValue('http://localhost:3001');
  });

  it('keeps a stored custom port when editing, rather than resetting to the manifest default', async () => {
    vi.mocked(useAppContext).mockReturnValue(exposableContext());

    // Same init-effect hazard as enableAuth: the defaults run after initialValues are applied, so
    // an operator who moved the app off its manifest port (3001 → 9000) must not have that reset on
    // re-open. The Public URL field derives from the resolved port, so it reflects the stored value.
    render(
      <MemoryRouter>
        <InstallForm
          info={exposableInfo(3001)}
          onSubmit={vi.fn()}
          formId="test-form"
          formFields={[appBaseUrlField]}
          initialValues={{ exposureMode: 'local', port: '9000' }}
        />
      </MemoryRouter>,
    );

    await waitFor(() => {
      expect(getAppBaseUrlInput()).toHaveValue('http://localhost:9000');
    });
  });

  it('keeps the enable-auth switch OFF when editing an app saved with auth disabled', async () => {
    vi.mocked(useAppContext).mockReturnValue(exposableContext());

    // The init effect must respect the stored operator choice: enableAuth is only defaulted to ON
    // when initialValues carry no explicit value, so a saved auth-OFF app stays OFF on re-open.
    render(
      <MemoryRouter>
        <InstallForm
          info={exposableInfo()}
          onSubmit={vi.fn()}
          formId="test-form"
          formFields={[]}
          initialValues={{ exposureMode: 'cloudflare', enableAuth: false }}
        />
      </MemoryRouter>,
    );

    await waitFor(() => {
      expect(getEnableAuthSwitch()).not.toBeChecked();
    });
  });

  // The Edit Settings flow (`isEdit`) must show what the Hub actually serves. A stored form that
  // never decided enableAuth is routed WITHOUT the login only when the manifest's edge-auth default
  // is off AND its host port is closed. A form with no `openPort` key at all (an API, MCP or
  // onboarding install) is served as `openPort: true`, because the queue schema defaults it, so the
  // Hub puts the login in front of it. The switch used to show ON regardless, which is how an
  // OpenClaw install sat on the internet with no login while its settings dialog said "Enable
  // authentication" was on (2026-09-28). Then it showed OFF for the no-key form, which is served
  // WITH the login, and a save wrote that OFF over it.
  it('shows a stored form that carries no openPort key and never decided auth as ON on edit, as the Hub serves it', async () => {
    vi.mocked(useAppContext).mockReturnValue(exposableContext());

    render(
      <MemoryRouter>
        <InstallForm
          info={exposableInfo()}
          onSubmit={vi.fn()}
          formId="test-form"
          formFields={[]}
          initialValues={{ exposureMode: 'cloudflare' }}
          isEdit
        />
      </MemoryRouter>,
    );

    await waitFor(() => {
      expect(getEnableAuthSwitch()).toBeChecked();
    });
  });

  it('shows a stored form that never decided auth as ON on edit when the manifest defaults edge auth on', async () => {
    vi.mocked(useAppContext).mockReturnValue(exposableContext());
    const infoWithEdgeAuth = {
      ...(exposableInfo() as object),
      hub_integration: { edge_auth: { default: true } },
    } as unknown as AppInfo;

    render(
      <MemoryRouter>
        <InstallForm
          info={infoWithEdgeAuth}
          onSubmit={vi.fn()}
          formId="test-form"
          formFields={[]}
          initialValues={{ exposureMode: 'cloudflare' }}
          isEdit
        />
      </MemoryRouter>,
    );

    await waitFor(() => {
      expect(getEnableAuthSwitch()).toBeChecked();
    });
  });

  // The backend serves a stored form that never decided auth WITH the Hub login when its host port
  // is open (`requiresHubLoginOnPublicRoute`: `Boolean(openPort)`). An edit that showed OFF and
  // saved `enableAuth: false` took the login off an app that was behind it. Fail closed: the switch
  // shows what the Hub serves, and a save without a touch keeps it.
  describe('a stored form that never decided auth, on an open host port', () => {
    const storedOpenPort = { exposureMode: 'cloudflare', openPort: true };

    it('shows the switch ON on edit, as the Hub serves it', async () => {
      vi.mocked(useAppContext).mockReturnValue(exposableContext());

      render(
        <MemoryRouter>
          <InstallForm info={exposableInfo()} onSubmit={vi.fn()} formId="test-form" formFields={[]} initialValues={storedOpenPort} isEdit />
        </MemoryRouter>,
      );

      await waitFor(() => {
        expect(getEnableAuthSwitch()).toBeChecked();
      });
    });

    it('is saved with enableAuth true, not false, when the dialog is saved untouched', async () => {
      vi.mocked(useAppContext).mockReturnValue(exposableContext());
      const onSubmit = vi.fn();

      const { container } = render(
        <MemoryRouter>
          <InstallForm info={exposableInfo()} onSubmit={onSubmit} formId="test-form" formFields={[]} initialValues={storedOpenPort} isEdit />
        </MemoryRouter>,
      );
      await waitFor(() => expect(getEnableAuthSwitch()).toBeChecked());

      await act(async () => {
        fireEvent.submit(container.querySelector('form') as HTMLFormElement);
      });

      await waitFor(() => expect(onSubmit).toHaveBeenCalledOnce());
      expect(onSubmit.mock.calls[0]?.[0].enableAuth).toBe(true);
    });

    it('still lets the operator turn auth off, and saves that choice', async () => {
      vi.mocked(useAppContext).mockReturnValue(exposableContext());
      const onSubmit = vi.fn();

      const { container } = render(
        <MemoryRouter>
          <InstallForm info={exposableInfo()} onSubmit={onSubmit} formId="test-form" formFields={[]} initialValues={storedOpenPort} isEdit />
        </MemoryRouter>,
      );
      await waitFor(() => expect(getEnableAuthSwitch()).toBeChecked());
      await act(async () => {
        fireEvent.click(getEnableAuthSwitch());
      });
      await waitFor(() => expect(getEnableAuthSwitch()).not.toBeChecked());

      await act(async () => {
        fireEvent.submit(container.querySelector('form') as HTMLFormElement);
      });

      await waitFor(() => expect(onSubmit).toHaveBeenCalledOnce());
      expect(onSubmit.mock.calls[0]?.[0].enableAuth).toBe(false);
    });

    // It once showed and saved OFF: a closed port with no decision and no manifest default had no login.
    it('shows and saves the login ON for a closed host port with no decision, as the Hub serves it', async () => {
      vi.mocked(useAppContext).mockReturnValue(exposableContext());
      const onSubmit = vi.fn();

      const { container } = render(
        <MemoryRouter>
          <InstallForm
            info={exposableInfo()}
            onSubmit={onSubmit}
            formId="test-form"
            formFields={[]}
            initialValues={{ exposureMode: 'cloudflare', openPort: false }}
            isEdit
          />
        </MemoryRouter>,
      );
      await waitFor(() => expect(getEnableAuthSwitch()).toBeChecked());

      await act(async () => {
        fireEvent.submit(container.querySelector('form') as HTMLFormElement);
      });

      await waitFor(() => expect(onSubmit).toHaveBeenCalledOnce());
      expect(onSubmit.mock.calls[0]?.[0].enableAuth).toBe(true);
    });
  });

  describe('more names Memory answers to', () => {
    const namesField = () => screen.queryByPlaceholderText('kyle-pc.fritz.box, .example.lan');
    const memoryInfo = () => ({ ...(exposableInfo() as object), urn: 'ci-memory:ci-marketplace' }) as unknown as AppInfo;
    const renderWith = (info: AppInfo, onSubmit = vi.fn(), initialValues?: Record<string, unknown>) =>
      render(
        <MemoryRouter>
          <InstallForm
            info={info}
            onSubmit={onSubmit}
            formId="test-form"
            formFields={[]}
            initialValues={initialValues as never}
            isEdit={Boolean(initialValues)}
          />
        </MemoryRouter>,
      );
    const submit = async (container: HTMLElement) => {
      await act(async () => {
        fireEvent.submit(container.querySelector('form') as HTMLFormElement);
      });
    };

    it("shows only on first-party Memory's form, even in simple mode", async () => {
      vi.mocked(useAppContext).mockReturnValue(exposableContext({ user: { advancedMode: false } }));
      renderWith(memoryInfo());
      await waitFor(() => expect(namesField()).toBeInTheDocument());
    });

    it('is not on any other app, nor on a ci-memory from another store', async () => {
      vi.mocked(useAppContext).mockReturnValue(exposableContext());
      renderWith(exposableInfo());
      renderWith({ ...(exposableInfo() as object), urn: 'ci-memory:my-store' } as unknown as AppInfo);
      await waitFor(() => expect(screen.queryAllByPlaceholderText('/webhook, /api/events').length).toBeGreaterThan(0));
      expect(namesField()).not.toBeInTheDocument();
    });

    it('saves the typed names as a lower-case list, once each, and shows the saved ones', async () => {
      vi.mocked(useAppContext).mockReturnValue(exposableContext());
      const onSubmit = vi.fn();
      const { container } = renderWith(memoryInfo(), onSubmit, { exposureMode: 'local', gatewayHostNames: ['kyle-pc.fritz.box'] });

      await waitFor(() => expect(namesField()).toHaveValue('kyle-pc.fritz.box'));
      fireEvent.change(namesField() as HTMLElement, { target: { value: 'Kyle-PC.fritz.box, .lan  kyle-pc.fritz.box' } });
      await submit(container);

      await waitFor(() => expect(onSubmit).toHaveBeenCalledOnce());
      expect(onSubmit.mock.calls[0]?.[0].gatewayHostNames).toEqual(['kyle-pc.fritz.box', '.lan']);
    });

    it.each([
      ['http://memory.lan', 'APP_INSTALL_FORM_GATEWAY_HOST_NAMES_INVALID'],
      ['memory.lan:8642', 'APP_INSTALL_FORM_GATEWAY_HOST_NAMES_INVALID'],
      ['.com', 'APP_INSTALL_FORM_GATEWAY_HOST_NAMES_TOO_WIDE'],
    ])('refuses %s and saves nothing', async (value, message) => {
      vi.mocked(useAppContext).mockReturnValue(exposableContext());
      const onSubmit = vi.fn();
      const { container } = renderWith(memoryInfo(), onSubmit);

      await waitFor(() => expect(namesField()).toBeInTheDocument());
      fireEvent.change(namesField() as HTMLElement, { target: { value } });
      await submit(container);

      await waitFor(() => expect(screen.getByText(message)).toBeInTheDocument());
      expect(onSubmit).not.toHaveBeenCalled();
    });

    it('refuses more than the most names', async () => {
      vi.mocked(useAppContext).mockReturnValue(exposableContext());
      const onSubmit = vi.fn();
      const { container } = renderWith(memoryInfo(), onSubmit);

      await waitFor(() => expect(namesField()).toBeInTheDocument());
      fireEvent.change(namesField() as HTMLElement, { target: { value: Array.from({ length: 21 }, (_, i) => `h${i}.lan`).join(', ') } });
      await submit(container);

      await waitFor(() => expect(screen.getByText('APP_INSTALL_FORM_GATEWAY_HOST_NAMES_TOO_MANY')).toBeInTheDocument());
      expect(onSubmit).not.toHaveBeenCalled();
    });
  });

  describe('paths without the Hub login', () => {
    const pathsField = () => screen.queryByPlaceholderText('/webhook, /api/events');
    const suggestion = () => screen.queryByRole('switch', { name: /APP_INSTALL_FORM_PUBLIC_PATH_SUGGESTED/ });
    const withSuggestion = () =>
      ({ ...(exposableInfo() as object), hub_integration: { edge_auth: { suggested_public_paths: ['/webhook'] } } }) as unknown as AppInfo;
    const renderWith = (info: AppInfo, onSubmit = vi.fn()) =>
      render(
        <MemoryRouter>
          <InstallForm info={info} onSubmit={onSubmit} formId="test-form" formFields={[]} />
        </MemoryRouter>,
      );
    const submit = async (container: HTMLElement) => {
      await act(async () => {
        fireEvent.submit(container.querySelector('form') as HTMLFormElement);
      });
    };

    it("shows a listing's suggestion off, even in simple mode, and saves it only once turned on", async () => {
      vi.mocked(useAppContext).mockReturnValue(exposableContext({ user: { advancedMode: false } }));
      const onSubmit = vi.fn();
      const { container } = renderWith(withSuggestion(), onSubmit);

      await waitFor(() => expect(suggestion()).toBeInTheDocument());
      expect(suggestion()).not.toBeChecked();
      fireEvent.click(suggestion() as HTMLElement);
      await submit(container);

      await waitFor(() => expect(onSubmit).toHaveBeenCalledOnce());
      expect(onSubmit.mock.calls[0]?.[0].publicPaths).toEqual(['/webhook']);
    });

    // Emptying the box once read as no change, so Update stayed off and a saved path could not be removed.
    it('counts an emptied box as a change, and the saved paths typed back as none', async () => {
      vi.mocked(useAppContext).mockReturnValue(exposableContext());
      const onDirtyChange = vi.fn();
      const onSubmit = vi.fn();
      const { container } = render(
        <MemoryRouter>
          <InstallForm
            info={exposableInfo()}
            onSubmit={onSubmit}
            formId="test-form"
            formFields={[]}
            initialValues={{ exposureMode: 'cloudflare', publicPaths: ['/hook'] }}
            isEdit
            onDirtyChange={onDirtyChange}
          />
        </MemoryRouter>,
      );

      await waitFor(() => expect(pathsField()).toHaveValue('/hook'));
      fireEvent.change(pathsField() as HTMLElement, { target: { value: '' } });
      await waitFor(() => expect(onDirtyChange).toHaveBeenLastCalledWith(true));

      fireEvent.change(pathsField() as HTMLElement, { target: { value: ' /hook ' } });
      await waitFor(() => expect(onDirtyChange).toHaveBeenLastCalledWith(false));

      fireEvent.change(pathsField() as HTMLElement, { target: { value: '' } });
      await submit(container);
      await waitFor(() => expect(onSubmit).toHaveBeenCalledOnce());
      expect(onSubmit.mock.calls[0]?.[0].publicPaths).toEqual([]);
    });

    it('saves typed paths as a list', async () => {
      vi.mocked(useAppContext).mockReturnValue(exposableContext());
      const onSubmit = vi.fn();
      const { container } = renderWith(exposableInfo(), onSubmit);

      await waitFor(() => expect(pathsField()).toBeInTheDocument());
      fireEvent.change(pathsField() as HTMLElement, { target: { value: '/hook, /api/events  /hook' } });
      await submit(container);

      await waitFor(() => expect(onSubmit).toHaveBeenCalledOnce());
      expect(onSubmit.mock.calls[0]?.[0].publicPaths).toEqual(['/hook', '/api/events']);
    });

    it('refuses a path the Hub could not open, and saves nothing', async () => {
      vi.mocked(useAppContext).mockReturnValue(exposableContext());
      const onSubmit = vi.fn();
      const { container } = renderWith(exposableInfo(), onSubmit);

      await waitFor(() => expect(pathsField()).toBeInTheDocument());
      fireEvent.change(pathsField() as HTMLElement, { target: { value: '/hook/../admin' } });
      await submit(container);

      await waitFor(() => expect(screen.getByText('APP_INSTALL_FORM_PUBLIC_PATHS_INVALID')).toBeInTheDocument());
      expect(onSubmit).not.toHaveBeenCalled();
    });

    it('is not offered with the login off: every path is open then', async () => {
      vi.mocked(useAppContext).mockReturnValue(exposableContext());
      renderWith(withSuggestion());

      await waitFor(() => expect(getEnableAuthSwitch()).toBeInTheDocument());
      fireEvent.click(getEnableAuthSwitch());

      await waitFor(() => expect(pathsField()).not.toBeInTheDocument());
      expect(suggestion()).not.toBeInTheDocument();
    });
  });

  describe('opening the port on the network', () => {
    const portSwitch = () => screen.queryByRole('switch', { name: /APP_INSTALL_FORM_PORT_ON_NETWORK/ });
    const renderWith = (info: AppInfo, onSubmit = vi.fn(), initialValues?: Record<string, unknown>) =>
      render(
        <MemoryRouter>
          <InstallForm info={info} onSubmit={onSubmit} formId="test-form" formFields={[]} initialValues={initialValues} isEdit={!!initialValues} />
        </MemoryRouter>,
      );

    it('offers it in advanced mode, off, and saves it when turned on', async () => {
      vi.mocked(useAppContext).mockReturnValue(exposableContext());
      const onSubmit = vi.fn();
      const { container } = renderWith(exposableInfo(), onSubmit);

      await waitFor(() => expect(portSwitch()).toBeInTheDocument());
      expect(portSwitch()).not.toBeChecked();
      fireEvent.click(portSwitch() as HTMLElement);
      await act(async () => {
        fireEvent.submit(container.querySelector('form') as HTMLFormElement);
      });

      await waitFor(() => expect(onSubmit).toHaveBeenCalledOnce());
      expect(onSubmit.mock.calls[0]?.[0].portOnNetwork).toBe(true);
    });

    it("names the app's port in its label, and leaves the number out when there is none", async () => {
      vi.mocked(useAppContext).mockReturnValue(exposableContext());
      const first = renderWith(exposableInfo());
      await waitFor(() => expect(portSwitch()).toBeInTheDocument());
      expect(screen.getByRole('switch', { name: /APP_INSTALL_FORM_PORT_ON_NETWORK_WITH_PORT/ })).toBeInTheDocument();
      first.unmount();

      renderWith({ ...(exposableInfo() as object), port: undefined } as unknown as AppInfo);
      await waitFor(() => expect(portSwitch()).toBeInTheDocument());
      expect(screen.queryByRole('switch', { name: /APP_INSTALL_FORM_PORT_ON_NETWORK_WITH_PORT/ })).not.toBeInTheDocument();
    });

    it('is not on screen in simple mode unless an installed app has it on', async () => {
      vi.mocked(useAppContext).mockReturnValue(exposableContext({ user: { advancedMode: false } }));
      const first = renderWith(exposableInfo());
      await waitFor(() => expect(screen.getByRole('switch', { name: 'APP_INSTALL_FORM_SHOW_ADVANCED_SETTINGS' })).toBeInTheDocument());
      expect(portSwitch()).not.toBeInTheDocument();
      first.unmount();

      renderWith(exposableInfo(), vi.fn(), { exposureMode: 'local', portOnNetwork: true });
      await waitFor(() => expect(portSwitch()).toBeChecked());
    });

    // On Private VPN the app's own port stays on 127.0.0.1 (`publishesMainPortOnNetwork`): Tailscale Serve answers on it.
    // The label still read "Open this app's port (18878) on your network", a port the switch does not open there.
    it("does not name the app's own port on Private VPN, which stays on this machine", async () => {
      vi.mocked(useAppContext).mockReturnValue(exposableContext());
      const first = renderWith(exposableInfo(), vi.fn(), { exposureMode: 'tailscale', portOnNetwork: true });
      await waitFor(() => expect(portSwitch()).toBeChecked());
      expect(screen.getByRole('switch', { name: /APP_INSTALL_FORM_PORT_ON_NETWORK_PRIVATE_VPN/ })).toBeInTheDocument();
      expect(screen.queryByRole('switch', { name: /APP_INSTALL_FORM_PORT_ON_NETWORK_WITH_PORT/ })).not.toBeInTheDocument();
      first.unmount();

      renderWith(exposableInfo(), vi.fn(), { exposureMode: 'local', portOnNetwork: true });
      await waitFor(() => expect(portSwitch()).toBeChecked());
      expect(screen.getByRole('switch', { name: /APP_INSTALL_FORM_PORT_ON_NETWORK_WITH_PORT/ })).toBeInTheDocument();
      expect(screen.queryByRole('switch', { name: /APP_INSTALL_FORM_PORT_ON_NETWORK_PRIVATE_VPN/ })).not.toBeInTheDocument();
    });

    it("says on Private VPN that only the listing's other ports open", async () => {
      vi.mocked(useAppContext).mockReturnValue(exposableContext());
      const first = renderWith(exposableInfo(), vi.fn(), { exposureMode: 'tailscale', portOnNetwork: true });
      await waitFor(() => expect(portSwitch()).toBeChecked());
      expect(screen.getByRole('img', { name: 'APP_INSTALL_FORM_PORT_ON_NETWORK_HINT_PRIVATE_VPN' })).toBeInTheDocument();
      expect(screen.queryByRole('img', { name: 'APP_INSTALL_FORM_PORT_ON_NETWORK_HINT' })).not.toBeInTheDocument();
      first.unmount();

      renderWith(exposableInfo(), vi.fn(), { exposureMode: 'local', portOnNetwork: true });
      await waitFor(() => expect(portSwitch()).toBeChecked());
      expect(screen.getByRole('img', { name: 'APP_INSTALL_FORM_PORT_ON_NETWORK_HINT' })).toBeInTheDocument();
    });

    it('is never offered for an app whose port must stay on this machine', async () => {
      vi.mocked(useAppContext).mockReturnValue(exposableContext());
      renderWith({ ...(exposableInfo() as object), hub_integration: { mcp_client: true } } as unknown as AppInfo);

      await waitFor(() => expect(getEnableAuthSwitch()).toBeInTheDocument());
      expect(portSwitch()).not.toBeInTheDocument();
    });
  });

  // What the Hub serves for a stored form, written out by hand: the queue gives a missing `openPort`
  // the value true (`queueAppFormSchema`), and the route builder puts the login in front of every
  // route unless the form says `enableAuth: false` (`requiresHubLogin`). The port and the manifest's
  // edge-auth default once counted too; they still vary below to show they no longer do. The
  // backend's own matrix test pins the same table against the real queue schema and compose builder.
  describe('an edit shows and submits what the Hub serves for every stored shape', () => {
    type Tri = boolean | undefined;
    const tri: Tri[] = [true, false, undefined];
    const served = (_openPort: Tri, enableAuth: Tri, _edgeDefault: Tri) => enableAuth !== false;

    const infoWith = (exposable: boolean, edgeDefault: Tri) =>
      ({
        ...(exposableInfo() as object),
        exposable,
        ...(edgeDefault === undefined ? {} : { hub_integration: { edge_auth: { default: edgeDefault } } }),
      }) as unknown as AppInfo;

    const storedForm = (openPort: Tri, enableAuth: Tri) => ({
      exposureMode: 'cloudflare',
      ...(openPort === undefined ? {} : { openPort }),
      ...(enableAuth === undefined ? {} : { enableAuth }),
    });

    const label = (v: Tri) => (v === undefined ? 'absent' : String(v));

    const cases = tri.flatMap((openPort) => tri.flatMap((enableAuth) => tri.map((edgeDefault) => ({ openPort, enableAuth, edgeDefault }))));

    it.each(cases)(
      'exposable app, openPort $openPort, enableAuth $enableAuth, manifest edge default $edgeDefault: switch and untouched save agree with the Hub',
      async ({ openPort, enableAuth, edgeDefault }) => {
        vi.mocked(useAppContext).mockReturnValue(exposableContext());
        const onSubmit = vi.fn();
        const expected = served(openPort, enableAuth, edgeDefault);

        const { container } = render(
          <MemoryRouter>
            <InstallForm
              info={infoWith(true, edgeDefault)}
              onSubmit={onSubmit}
              formId="test-form"
              formFields={[]}
              initialValues={storedForm(openPort, enableAuth)}
              isEdit
            />
          </MemoryRouter>,
        );

        await waitFor(() => {
          if (expected) expect(getEnableAuthSwitch()).toBeChecked();
          else expect(getEnableAuthSwitch()).not.toBeChecked();
        });

        await act(async () => {
          fireEvent.submit(container.querySelector('form') as HTMLFormElement);
        });
        await waitFor(() => expect(onSubmit).toHaveBeenCalledOnce());
        const submitted = onSubmit.mock.calls[0]?.[0];
        expect(submitted.enableAuth, `enableAuth for ${label(openPort)}/${label(enableAuth)}/${label(edgeDefault)}`).toBe(expected);
        // A save the operator never touched the port on must not move the host port either: a form
        // that said nothing about it is served as open, and stays open.
        expect(submitted.openPort).toBe(openPort ?? true);
      },
    );

    it.each(tri.flatMap((openPort) => ([false, undefined] as Tri[]).map((enableAuth) => ({ openPort, enableAuth }))))(
      'app that is not exposable, openPort $openPort, enableAuth $enableAuth: submits the login as stored, on unless switched off',
      async ({ openPort, enableAuth }) => {
        vi.mocked(useAppContext).mockReturnValue(exposableContext());
        const onSubmit = vi.fn();

        const { container } = render(
          <MemoryRouter>
            <InstallForm
              info={infoWith(false, true)}
              onSubmit={onSubmit}
              formId="test-form"
              formFields={[]}
              initialValues={storedForm(openPort, enableAuth)}
              isEdit
            />
          </MemoryRouter>,
        );

        await act(async () => {
          fireEvent.submit(container.querySelector('form') as HTMLFormElement);
        });
        await waitFor(() => expect(onSubmit).toHaveBeenCalledOnce());
        expect(onSubmit.mock.calls[0]?.[0].enableAuth).toBe(enableAuth !== false);
      },
    );

    it('lets the operator turn auth off on a stored form with no openPort key, and saves that choice', async () => {
      vi.mocked(useAppContext).mockReturnValue(exposableContext());
      const onSubmit = vi.fn();

      const { container } = render(
        <MemoryRouter>
          <InstallForm
            info={exposableInfo()}
            onSubmit={onSubmit}
            formId="test-form"
            formFields={[]}
            initialValues={{ exposureMode: 'cloudflare' }}
            isEdit
          />
        </MemoryRouter>,
      );
      await waitFor(() => expect(getEnableAuthSwitch()).toBeChecked());
      await act(async () => {
        fireEvent.click(getEnableAuthSwitch());
      });
      await waitFor(() => expect(getEnableAuthSwitch()).not.toBeChecked());

      await act(async () => {
        fireEvent.submit(container.querySelector('form') as HTMLFormElement);
      });
      await waitFor(() => expect(onSubmit).toHaveBeenCalledOnce());
      expect(onSubmit.mock.calls[0]?.[0].enableAuth).toBe(false);
    });

    it('treats a stored openPort that is not a boolean as absent, which the Hub serves as open', async () => {
      vi.mocked(useAppContext).mockReturnValue(exposableContext());

      render(
        <MemoryRouter>
          <InstallForm
            info={exposableInfo()}
            onSubmit={vi.fn()}
            formId="test-form"
            formFields={[]}
            initialValues={{ exposureMode: 'cloudflare', openPort: 'false' }}
            isEdit
          />
        </MemoryRouter>,
      );

      await waitFor(() => expect(getEnableAuthSwitch()).toBeChecked());
    });
  });

  it('still starts a FRESH install protected, whatever the stored shapes above do', async () => {
    vi.mocked(useAppContext).mockReturnValue(exposableContext());
    const onSubmit = vi.fn();

    const { container } = render(
      <MemoryRouter>
        <InstallForm info={exposableInfo()} onSubmit={onSubmit} formId="test-form" formFields={[]} />
      </MemoryRouter>,
    );
    await waitFor(() => expect(getEnableAuthSwitch()).toBeChecked());

    await act(async () => {
      fireEvent.submit(container.querySelector('form') as HTMLFormElement);
    });
    await waitFor(() => expect(onSubmit).toHaveBeenCalledOnce());
    expect(onSubmit.mock.calls[0]?.[0].enableAuth).toBe(true);
  });

  describe('the public domain Companion Portal preselects', () => {
    /*
     * The Hub is on `companionintelligence.com`; Companion Portal preselects the `.pw` zone that is
     * filling. An installed app keeps the domain it serves from — swapping it silently would move the
     * app to a new address on the next save. What a new install takes is `preselectedPublicDomain`'s
     * to decide, and its own tests cover it.
     */
    const domainsWithPoolDefault = () => {
      MOCK_AVAILABLE_DOMAINS.domains = [
        { id: 'own', domain: 'companionintelligence.com', isDefault: false, offered: false },
        { id: 'pool', domain: 'ci1.pw', isDefault: true, offered: true },
      ];
    };
    const trigger = () => screen.getByLabelText('COMMON_PUBLIC_DOMAIN');
    const settle = () => act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
    const preselections = () => vi.mocked(preselectedPublicDomain).mock.results.map((result) => result.value);

    it("never replaces an installed app's own domain", async () => {
      vi.mocked(useAppContext).mockReturnValue(exposableContext());
      domainsWithPoolDefault();

      render(
        <MemoryRouter>
          <InstallForm
            info={exposableInfo()}
            onSubmit={vi.fn()}
            formId="test-form"
            formFields={[]}
            initialValues={{ exposureMode: 'cloudflare', publicDomain: 'companionintelligence.com' }}
            isEdit
          />
        </MemoryRouter>,
      );

      await settle();

      expect(trigger()).toHaveAttribute('title', 'companionintelligence.com');
      expect(preselections().length).toBeGreaterThan(0);
      expect(preselections().every((value) => value === null)).toBe(true);
    });

    it('never replaces the Hub domain an installed app with no stored domain serves from', async () => {
      vi.mocked(useAppContext).mockReturnValue(exposableContext());
      domainsWithPoolDefault();

      render(
        <MemoryRouter>
          <InstallForm
            info={exposableInfo()}
            onSubmit={vi.fn()}
            formId="test-form"
            formFields={[]}
            initialValues={{ exposureMode: 'cloudflare' }}
            isEdit
          />
        </MemoryRouter>,
      );

      await settle();

      expect(trigger()).toHaveAttribute('title', 'companionintelligence.com');
      expect(preselections().length).toBeGreaterThan(0);
      expect(preselections().every((value) => value === null)).toBe(true);
    });

    it('gives an installed app moving to the Web from this device the preselection', async () => {
      vi.mocked(useAppContext).mockReturnValue(exposableContext());
      domainsWithPoolDefault();

      render(
        <MemoryRouter>
          <InstallForm
            info={exposableInfo()}
            onSubmit={vi.fn()}
            formId="test-form"
            formFields={[]}
            initialValues={{ exposureMode: 'local' }}
            isEdit
          />
        </MemoryRouter>,
      );

      fireEvent.click(screen.getByRole('button', { name: 'APP_INSTALL_FORM_EXPOSURE_CLOUDFLARE' }));
      await settle();

      expect(preselections()).toContain('ci1.pw');
    });

    /*
     * Until the list loads, the field holds the Hub's own domain. A Hub on a Portal zone
     * (`ci.computer`) is refused new names there, so checking it told the operator the domain
     * could take no more apps — about a domain the form was about to leave.
     */
    it("checks only the preselected domain, never the Hub's own domain while the list loads", async () => {
      vi.useFakeTimers();
      vi.mocked(useAppContext).mockReturnValue(exposableContext({ tailscaleAvailable: false }));
      fetchDnsAvailability.mockImplementation(
        async () => new Response(JSON.stringify({ available: true }), { status: 200, headers: { 'Content-Type': 'application/json' } }),
      );
      // A first load, as TanStack Query reports it: loading and fetching, with no data yet.
      MOCK_USE_QUERY_RESULT.isLoading = true;
      MOCK_USE_QUERY_RESULT.isFetching = true;

      const form = () => (
        <MemoryRouter>
          <InstallForm info={exposableInfo()} onSubmit={vi.fn()} formId="test-form" formFields={[]} />
        </MemoryRouter>
      );
      const { rerender } = render(form());

      await act(async () => {
        await vi.advanceTimersByTimeAsync(1000);
      });
      expect(fetchDnsAvailability).not.toHaveBeenCalled();

      MOCK_USE_QUERY_RESULT.isLoading = false;
      MOCK_USE_QUERY_RESULT.isFetching = false;
      domainsWithPoolDefault();
      rerender(form());

      await act(async () => {
        await vi.advanceTimersByTimeAsync(1000);
      });

      expect(fetchDnsAvailability).toHaveBeenCalledTimes(1);
      expect(fetchDnsAvailability).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ domain: 'ci1.pw' }));
    });

    /*
     * The Hub is `hub-hanz-hanz-corp.ci.computer`. `ci.computer` is a Portal zone: it takes no new
     * names, and Companion Portal lists it only as the Hub's current zone, not offered. A new install
     * must never show it, list it, or ask about it — asking is what answered "We can't serve any more
     * apps from this domain" while the picker showed `ci0.pw`.
     */
    describe('on a Hub whose own domain takes no new names', () => {
      const onCiComputer = () =>
        exposableContext({
          tailscaleAvailable: false,
          userSettings: {
            ciHubOrganizationSlug: 'hanz-corp',
            ciHubDeviceSlug: 'hanz',
            localDomain: 'ci.lan',
            domain: 'ci.computer',
            maxBackups: 5,
            guestDashboard: false,
          },
        });
      const portalAnswers = () => {
        MOCK_AVAILABLE_DOMAINS.domains = [
          { id: 'ci0', domain: 'ci0.pw', isDefault: true, offered: true },
          { id: 'current-ci.computer', domain: 'ci.computer', isDefault: false, offered: false },
        ];
      };
      const available = () => new Response(JSON.stringify({ available: true }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      const offeredToPicker = () =>
        (vi.mocked(preselectedPublicDomain).mock.lastCall?.[0].availableDomains ?? []).map((entry: { domain: string }) => entry.domain);

      it('shows, lists and checks only the domain Companion Portal gives a new install', async () => {
        vi.useFakeTimers();
        vi.mocked(useAppContext).mockReturnValue(onCiComputer());
        fetchDnsAvailability.mockImplementation(async () => available());
        MOCK_USE_QUERY_RESULT.isLoading = true;
        MOCK_USE_QUERY_RESULT.isFetching = true;

        const form = () => (
          <MemoryRouter>
            <InstallForm info={exposableInfo()} onSubmit={vi.fn()} formId="test-form" formFields={[]} />
          </MemoryRouter>
        );
        const { rerender } = render(form());

        await act(async () => {
          await vi.advanceTimersByTimeAsync(1000);
        });
        expect(fetchDnsAvailability).not.toHaveBeenCalled();
        expect(screen.queryByText(/ci\.computer/)).not.toBeInTheDocument();

        MOCK_USE_QUERY_RESULT.isLoading = false;
        MOCK_USE_QUERY_RESULT.isFetching = false;
        portalAnswers();
        rerender(form());

        await act(async () => {
          await vi.advanceTimersByTimeAsync(1000);
        });

        expect(trigger()).toHaveAttribute('title', 'ci0.pw');
        expect(offeredToPicker()).toEqual(['ci0.pw']);
        expect(fetchDnsAvailability).toHaveBeenCalledTimes(1);
        expect(fetchDnsAvailability).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ domain: 'ci0.pw' }));
        expect(screen.queryByText(/ci\.computer/)).not.toBeInTheDocument();
      });

      it('saves no domain when the list cannot be loaded, and checks nothing', async () => {
        vi.useFakeTimers();
        vi.mocked(useAppContext).mockReturnValue(onCiComputer());
        fetchDnsAvailability.mockImplementation(async () => available());
        // The Hub could not get the list from Companion Portal.
        MOCK_AVAILABLE_DOMAINS.supported = false;
        const onSubmit = vi.fn();

        const { container } = render(
          <MemoryRouter>
            <InstallForm info={exposableInfo()} onSubmit={onSubmit} formId="test-form" formFields={[]} />
          </MemoryRouter>,
        );

        await act(async () => {
          await vi.advanceTimersByTimeAsync(1000);
        });
        expect(screen.getByRole('button', { name: 'APP_INSTALL_FORM_DOMAINS_UNAVAILABLE' })).toBeInTheDocument();
        expect(screen.queryByText(/ci\.computer/)).not.toBeInTheDocument();

        await act(async () => {
          fireEvent.submit(container.querySelector('form') as HTMLFormElement);
          await vi.advanceTimersByTimeAsync(1000);
        });

        // No domain: Companion Portal places the app, as it does any app that names none.
        expect(onSubmit).toHaveBeenCalledOnce();
        expect(onSubmit.mock.calls[0]?.[0]).toMatchObject({ exposureMode: 'cloudflare' });
        expect(onSubmit.mock.calls[0]?.[0].publicDomain).toBeUndefined();
        expect(fetchDnsAvailability).not.toHaveBeenCalled();
      });

      it("gives the next app Companion Portal's domain when the form is reused after a pick", async () => {
        vi.mocked(useAppContext).mockReturnValue(onCiComputer());
        MOCK_AVAILABLE_DOMAINS.domains = [
          { id: 'ci0', domain: 'ci0.pw', isDefault: true, offered: true },
          { id: 'ci1', domain: 'ci1.pw', isDefault: false, offered: true },
          { id: 'current-ci.computer', domain: 'ci.computer', isDefault: false, offered: false },
        ];

        const { rerender } = render(
          <MemoryRouter>
            <InstallForm info={exposableInfo()} onSubmit={vi.fn()} formId="test-form" formFields={[]} />
          </MemoryRouter>,
        );
        await waitFor(() => expect(trigger()).toHaveAttribute('title', 'ci0.pw'));

        // The operator picks another domain for this app.
        const native = trigger().parentElement?.querySelector('select') as HTMLSelectElement;
        await act(async () => {
          fireEvent.change(native, { target: { value: 'ci1.pw' } });
        });
        await waitFor(() => expect(trigger()).toHaveAttribute('title', 'ci1.pw'));

        // The dialog hands the same form another app: a new name again, so the Portal's pick again.
        rerender(
          <MemoryRouter>
            <InstallForm info={{ ...exposableInfo(), urn: 'other-app:store' } as never} onSubmit={vi.fn()} formId="test-form" formFields={[]} />
          </MemoryRouter>,
        );

        await waitFor(() => expect(trigger()).toHaveAttribute('title', 'ci0.pw'));
      });

      it('keeps an app already served on ci.computer there, and lists it', async () => {
        vi.mocked(useAppContext).mockReturnValue(onCiComputer());
        portalAnswers();

        render(
          <MemoryRouter>
            <InstallForm
              info={exposableInfo()}
              onSubmit={vi.fn()}
              formId="test-form"
              formFields={[]}
              initialValues={{ exposureMode: 'cloudflare', publicDomain: 'ci.computer' }}
              isEdit
            />
          </MemoryRouter>,
        );

        await settle();

        expect(trigger()).toHaveAttribute('title', 'ci.computer');
        expect(offeredToPicker()).toEqual(['ci0.pw', 'ci.computer']);
        expect(preselections().every((value) => value === null)).toBe(true);
      });
    });
  });

  it('reports unsaved edits only once the operator changes a field, and not after it is changed back', async () => {
    vi.mocked(useAppContext).mockReturnValue(exposableContext());
    const onDirtyChange = vi.fn();
    const uploadField = { env_variable: 'UPLOAD_LOCATION', label: 'Upload Location', type: 'text', required: true } as never;
    const lastReport = () => onDirtyChange.mock.calls.at(-1)?.[0];

    // Mirrors update-settings-dialog.tsx: the installed app's stored config seeds the form, and the
    // dialog shows its "changes will apply" banner and enables Update from this callback. The form
    // has no defaultValues, so `isDirty` compared the seeded values with an empty baseline: a change
    // reverted by hand still counted as an edit, and under StrictMode (the dev server's re-run of
    // mount effects) the untouched dialog opened with the banner up.
    render(
      <StrictMode>
        <MemoryRouter>
          <InstallForm
            info={exposableInfo()}
            onSubmit={vi.fn()}
            formId="test-form"
            formFields={[uploadField]}
            initialValues={{ exposureMode: 'local', UPLOAD_LOCATION: '/data/photos', enableAuth: false }}
            onDirtyChange={onDirtyChange}
          />
        </MemoryRouter>
      </StrictMode>,
    );

    const uploadInput = await screen.findByLabelText(/Upload Location/);
    await waitFor(() => expect(uploadInput).toHaveValue('/data/photos'));
    expect(onDirtyChange).not.toHaveBeenCalledWith(true);

    fireEvent.click(screen.getByRole('button', { name: 'APP_INSTALL_FORM_EXPOSURE_CLOUDFLARE' }));
    await waitFor(() => expect(lastReport()).toBe(true));
    fireEvent.click(screen.getByRole('button', { name: 'APP_INSTALL_FORM_EXPOSURE_LOCAL' }));
    await waitFor(() => expect(lastReport()).toBe(false));

    fireEvent.change(uploadInput, { target: { value: '/data/other' } });
    await waitFor(() => expect(lastReport()).toBe(true));
    fireEvent.change(uploadInput, { target: { value: '/data/photos' } });
    await waitFor(() => expect(lastReport()).toBe(false));
  });

  it('shows the recommended hint when the manifest defaults edge auth on', async () => {
    vi.mocked(useAppContext).mockReturnValue(exposableContext());

    const infoWithEdgeAuth = {
      ...(exposableInfo() as object),
      hub_integration: { edge_auth: { default: true } },
    } as unknown as AppInfo;

    render(
      <MemoryRouter>
        <InstallForm info={infoWithEdgeAuth} onSubmit={vi.fn()} formId="test-form" formFields={[]} />
      </MemoryRouter>,
    );

    expect(screen.getByText('APP_INSTALL_FORM_ENABLE_AUTH_RECOMMENDED')).toBeInTheDocument();
  });

  it('does not show the recommended hint for apps without an edge-auth default', () => {
    vi.mocked(useAppContext).mockReturnValue(exposableContext());

    render(
      <MemoryRouter>
        <InstallForm info={exposableInfo()} onSubmit={vi.fn()} formId="test-form" formFields={[]} />
      </MemoryRouter>,
    );

    expect(getEnableAuthSwitch()).toBeInTheDocument(); // the switch itself still renders
    expect(screen.queryByText('APP_INSTALL_FORM_ENABLE_AUTH_RECOMMENDED')).not.toBeInTheDocument();
  });

  // Regression coverage for CI-Hub #972: update-settings-dialog.tsx renders this same InstallForm
  // for the Edit Settings flow and passes `initialValues={{ ...config }}` — the app's LIVE env
  // values, including any auto-generated credential (`type: 'random'` in the catalog schema, e.g.
  // nextcloud's NEXTCLOUD_DB_PASSWORD or keila's SECRET_KEY_BASE). Before the fix, the
  // initialValues-seeding effect wrote every key into react-hook-form state with no type filter,
  // so a live secret ended up in getValues() and therefore in both the "Export config" download
  // and the "recently used" localStorage cache. These tests exercise that exact flow — a `random`
  // field (not `password`, which was already covered) present in `initialValues` — and assert the
  // secret reaches neither surface.
  describe('Edit Settings flow never leaks a live random-type secret (CI-Hub #972)', () => {
    const SECRET_VALUE = 'auto-generated-db-secret-abc123';
    const RANDOM_FIELD = {
      env_variable: 'DB_PASSWORD',
      label: 'Database Password',
      type: 'random',
      required: false,
    } as unknown as FormField;

    // Mirrors update-settings-dialog.tsx: `initialValues={{ ...config }}`.
    const editInitialValues = { DB_PASSWORD: SECRET_VALUE };

    const editInfo = {
      id: 'nextcloud',
      urn: 'nextcloud:store',
      form_fields: [RANDOM_FIELD],
      exposable: false,
      dynamic_config: false,
    } as unknown as AppInfo;

    beforeEach(() => {
      localStorage.clear();
      // cloudflareAvailable/tailscaleAvailable both false so exposureMode resolves to 'local' and
      // exposedLocal is false — keeps submit validation from requiring a subdomain, which is
      // unrelated to what this test is checking.
      vi.mocked(useAppContext).mockReturnValue({
        userSettings: {
          ciHubOrganizationSlug: undefined,
          localDomain: 'ci.lan',
          domain: 'example.com',
          maxBackups: 5,
          guestDashboard: false,
        },
        user: { advancedMode: true },
        isProduction: true,
        cloudflareAvailable: false,
        tailscaleAvailable: false,
      } as unknown as ReturnType<typeof useAppContext>);
    });

    // jsdom's `Blob` in this environment has no `.text()`, so a real Blob's content can't be read
    // back directly. Stub the global `Blob` constructor (same `vi.stubGlobal`/`unstubAllGlobals`
    // pattern used elsewhere in this repo, e.g. hub-status.test.tsx) with one that just records the
    // parts it was constructed with — `handleExportConfig` only ever passes the Blob straight to
    // the mocked `URL.createObjectURL`, so nothing else needs it to behave like a real Blob.
    class RecordingBlob {
      parts: unknown[];
      type?: string;
      constructor(parts: unknown[], options?: { type?: string }) {
        this.parts = parts;
        this.type = options?.type;
      }
    }

    afterEach(() => {
      vi.unstubAllGlobals();
    });

    it('never puts the live secret into the exported install-config file', () => {
      vi.stubGlobal('Blob', RecordingBlob);
      const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
      const createObjectUrlSpy = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:test-export');
      vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});

      render(
        <MemoryRouter>
          <InstallForm info={editInfo} onSubmit={vi.fn()} formId="test-form" formFields={[RANDOM_FIELD]} initialValues={editInitialValues} />
        </MemoryRouter>,
      );

      fireEvent.click(screen.getByRole('button', { name: /APP_INSTALL_FORM_EXPORT_CONFIG/ }));

      expect(createObjectUrlSpy).toHaveBeenCalledOnce();
      const exportedBlob = createObjectUrlSpy.mock.calls[0]?.[0] as unknown as RecordingBlob;
      const exportedText = exportedBlob.parts.join('');

      expect(exportedText).not.toContain(SECRET_VALUE);
      expect(exportedText).not.toContain('DB_PASSWORD');
      expect(clickSpy).toHaveBeenCalledOnce();
    });

    // The desktop webview ignores `<a download>`, which left this button doing nothing there.
    it('saves the export through the desktop app and says where it went', async () => {
      class ReadableBlob extends RecordingBlob {
        async arrayBuffer() {
          return new TextEncoder().encode(this.parts.join('')).buffer;
        }
      }
      vi.stubGlobal('Blob', ReadableBlob);
      Object.defineProperty(window, '__TAURI_INTERNALS__', { value: { invoke: vi.fn() }, configurable: true });
      mockTauriInvoke.mockResolvedValue('/home/user/Downloads/nextcloud-install-config.json');
      const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});

      try {
        render(
          <MemoryRouter>
            <InstallForm info={editInfo} onSubmit={vi.fn()} formId="test-form" formFields={[RANDOM_FIELD]} initialValues={editInitialValues} />
          </MemoryRouter>,
        );

        fireEvent.click(screen.getByRole('button', { name: /APP_INSTALL_FORM_EXPORT_CONFIG/ }));

        await waitFor(() => {
          expect(toast.success).toHaveBeenCalledWith('APP_INSTALL_FORM_EXPORT_CONFIG_SAVED');
        });
        expect(mockTauriInvoke).toHaveBeenCalledWith('save_download_command', {
          filename: 'nextcloud-install-config.json',
          contents: expect.any(Array),
        });
        const [, args] = mockTauriInvoke.mock.calls[0] as [string, { contents: number[] }];
        const savedText = new TextDecoder().decode(new Uint8Array(args.contents));
        expect(JSON.parse(savedText)).toMatchObject({ appId: 'nextcloud' });
        expect(savedText).not.toContain(SECRET_VALUE);
        expect(clickSpy).not.toHaveBeenCalled();
      } finally {
        delete (window as Window & { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__;
      }
    });

    it('reports a failed desktop save instead of failing silently', async () => {
      class ReadableBlob extends RecordingBlob {
        async arrayBuffer() {
          return new ArrayBuffer(0);
        }
      }
      vi.stubGlobal('Blob', ReadableBlob);
      Object.defineProperty(window, '__TAURI_INTERNALS__', { value: { invoke: vi.fn() }, configurable: true });
      mockTauriInvoke.mockRejectedValue(new Error('Failed to write download'));

      try {
        render(
          <MemoryRouter>
            <InstallForm info={editInfo} onSubmit={vi.fn()} formId="test-form" formFields={[RANDOM_FIELD]} initialValues={editInitialValues} />
          </MemoryRouter>,
        );

        fireEvent.click(screen.getByRole('button', { name: /APP_INSTALL_FORM_EXPORT_CONFIG/ }));

        await waitFor(() => {
          expect(toast.error).toHaveBeenCalledWith('Failed to write download');
        });
      } finally {
        delete (window as Window & { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__;
      }
    });

    it('never writes the live secret to the "recently used" localStorage cache on submit', async () => {
      const onSubmit = vi.fn();

      const { container } = render(
        <MemoryRouter>
          <InstallForm info={editInfo} onSubmit={onSubmit} formId="test-form" formFields={[RANDOM_FIELD]} initialValues={editInitialValues} />
        </MemoryRouter>,
      );

      const form = container.querySelector('form');
      expect(form).not.toBeNull();

      // RHF's submit handler runs the (async) `validate` function before calling onSubmit, so the
      // resulting state updates (recordLastUsedConfig + setRecentConfigs) land on a later
      // microtask — wrap in `act` and wait for them rather than asserting synchronously.
      await act(async () => {
        fireEvent.submit(form as HTMLFormElement);
      });

      await waitFor(() => {
        expect(onSubmit).toHaveBeenCalledOnce();
      });

      const raw = localStorage.getItem('ci-hub:last-install-configs:nextcloud');
      expect(raw).not.toBeNull();
      expect(raw).not.toContain(SECRET_VALUE);
      expect(raw).not.toContain('DB_PASSWORD');
    });
  });

  // The Hub keeps the choice when a save leaves it out (#2621). The dialog sends it anyway, from the stored form.
  describe('the guest dashboard choice in the settings dialog', () => {
    const guestContext = (advancedMode: boolean) => {
      const context = createContext(advancedMode);
      return { ...context, userSettings: { ...context.userSettings, guestDashboard: true } } as unknown as ReturnType<typeof useAppContext>;
    };
    const saveUntouched = async (advancedMode: boolean) => {
      vi.mocked(useAppContext).mockReturnValue(guestContext(advancedMode));
      const onSubmit = vi.fn();
      const { container } = render(
        <MemoryRouter>
          <InstallForm
            info={baseInfo}
            onSubmit={onSubmit}
            formId="test-form"
            formFields={[]}
            initialValues={{ isVisibleOnGuestDashboard: true }}
            isEdit
          />
        </MemoryRouter>,
      );
      await act(async () => {
        fireEvent.submit(container.querySelector('form') as HTMLFormElement);
      });
      await waitFor(() => expect(onSubmit).toHaveBeenCalledOnce());
      return onSubmit.mock.calls[0]?.[0] as Record<string, unknown>;
    };

    it('shows the switch on and saves it on in advanced mode', async () => {
      const values = await saveUntouched(true);

      expect(screen.getByRole('switch', { name: /APP_INSTALL_FORM_DISPLAY_ON_GUEST_DASHBOARD/ })).toBeChecked();
      expect(values.isVisibleOnGuestDashboard).toBe(true);
    });

    it('saves it on where the switch is not shown', async () => {
      const values = await saveUntouched(false);

      expect(screen.queryByRole('switch', { name: /APP_INSTALL_FORM_DISPLAY_ON_GUEST_DASHBOARD/ })).not.toBeInTheDocument();
      expect(values.isVisibleOnGuestDashboard).toBe(true);
    });
  });
});

/**
 * The drift banner named "Save settings", but nothing on the form is dirty when only
 * routing has drifted, so the Update button it pointed at stayed disabled and the
 * dialog dead-ended (#1208). It now carries the repair action itself.
 */
describe('InstallForm - Public Web routing drift', () => {
  const driftedApp = {
    urn: 'n8n:store',
    form_fields: [],
    exposable: true,
    dynamic_config: true,
    port: 3001,
  } as unknown as AppInfo;

  const context = {
    userSettings: {
      ciHubOrganizationSlug: 'bc',
      ciHubDeviceSlug: 'blaptop',
      localDomain: 'ci.lan',
      domain: 'companionintelligence.com',
      maxBackups: 5,
      guestDashboard: false,
    },
    user: { advancedMode: true },
    isProduction: true,
    cloudflareAvailable: true,
    tailscaleAvailable: false,
  } as unknown as ReturnType<typeof useAppContext>;

  const renderDrifted = (onSubmit: (values: Record<string, unknown>) => void = vi.fn()) =>
    render(
      <MemoryRouter>
        <InstallForm
          info={driftedApp}
          onSubmit={onSubmit}
          formId="test-form"
          formFields={[]}
          initialValues={{ exposureMode: 'cloudflare' }}
          appStatus="running"
          editingAppUrn="n8n:store"
        />
      </MemoryRouter>,
    );

  beforeEach(() => {
    // This describe is a SIBLING of `describe('InstallForm')`, so that block's
    // afterEach never runs for it and vitest is not configured to reset mocks
    // between files' suites. Without this, an implementation set over there (the
    // DNS stub in particular, whose single Response body is already consumed)
    // leaks in and can fire a toast these tests assert the absence of.
    vi.clearAllMocks();
    fetchDnsAvailability.mockReset();
    fetchDnsAvailability.mockResolvedValue(new Response(JSON.stringify({ available: true }), { status: 200 }));
    vi.mocked(useAppContext).mockReturnValue(context);
    fetchPublicWebDiagnostics.mockResolvedValue({
      apps: [{ appUrn: 'n8n:store', envMismatch: true, action: 'repair', computedPublicUrl: 'https://n8n-blaptop-bc.companionintelligence.com' }],
    });
  });

  afterEach(() => {
    // Restore the file-wide defaults so this suite's stubs cannot leak into another.
    fetchPublicWebDiagnostics.mockReset();
    fetchPublicWebDiagnostics.mockResolvedValue(null);
    repairPublicWebRouting.mockReset();
    fetchDnsAvailability.mockReset();
  });

  it('offers a repair action on the drift banner', async () => {
    renderDrifted();

    expect(await screen.findByTestId('public-web-drift-banner')).toBeInTheDocument();
    expect(screen.getByTestId('public-web-repair-button')).toBeEnabled();
  });

  it('repairs the edited app and clears the banner', async () => {
    repairPublicWebRouting.mockResolvedValue([{ appUrn: 'n8n:store', success: true }]);
    renderDrifted();

    fireEvent.click(await screen.findByTestId('public-web-repair-button'));

    await waitFor(() => {
      expect(repairPublicWebRouting).toHaveBeenCalledWith('n8n:store');
    });
    await waitFor(() => {
      expect(screen.queryByTestId('public-web-drift-banner')).not.toBeInTheDocument();
    });
    expect(toast.success).toHaveBeenCalledWith('APP_PUBLIC_WEB_REPAIR_SUCCESS');
  });

  it('keeps the banner up when the repair fails', async () => {
    repairPublicWebRouting.mockResolvedValue([{ appUrn: 'n8n:store', success: false, message: 'App not found' }]);
    renderDrifted();

    fireEvent.click(await screen.findByTestId('public-web-repair-button'));

    await waitFor(() => {
      expect(toast.error).toHaveBeenCalledWith('APP_PUBLIC_WEB_REPAIR_ERROR');
    });
    expect(screen.getByTestId('public-web-drift-banner')).toBeInTheDocument();
  });

  it('does not submit the config form when repairing', async () => {
    // The banner renders inside the config <form>, so a button that defaulted to
    // type="submit" would save the settings as a side effect of repairing routing.
    repairPublicWebRouting.mockResolvedValue([{ appUrn: 'n8n:store', success: true }]);
    const onSubmit = vi.fn();
    renderDrifted(onSubmit);

    fireEvent.click(await screen.findByTestId('public-web-repair-button'));

    await waitFor(() => {
      expect(repairPublicWebRouting).toHaveBeenCalled();
    });
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it('clears the banner when the Hub reports nothing left to repair', async () => {
    // The Hub returns a result per drifted app, so an empty list means this one is
    // already in sync — treating that as a failure would strand a stale banner.
    repairPublicWebRouting.mockResolvedValue([]);
    renderDrifted();

    fireEvent.click(await screen.findByTestId('public-web-repair-button'));

    await waitFor(() => {
      expect(screen.queryByTestId('public-web-drift-banner')).not.toBeInTheDocument();
    });
    expect(toast.error).not.toHaveBeenCalled();
    // Nothing was rewritten and nothing restarted, so it must not claim a repair.
    expect(toast.success).toHaveBeenCalledWith('APP_PUBLIC_WEB_REPAIR_ALREADY_SYNCED');
  });

  it('does not force a repair when the drift has resolved since the dialog opened', async () => {
    /*
     * The banner is drawn from a snapshot taken on open, and the server repairs a NAMED
     * app on `envMismatch` alone — deliberately overriding the `action: 'ok'` window a
     * freshly bound custom domain opens. Acting on the stale snapshot would force the
     * very restart that bind deferred.
     */
    repairPublicWebRouting.mockResolvedValue([{ appUrn: 'n8n:store', success: true }]);
    renderDrifted();
    await screen.findByTestId('public-web-drift-banner');

    fetchPublicWebDiagnostics.mockResolvedValue({
      apps: [{ appUrn: 'n8n:store', envMismatch: true, action: 'ok', computedPublicUrl: 'https://n8n-blaptop-bc.companionintelligence.com' }],
    });
    fireEvent.click(screen.getByTestId('public-web-repair-button'));

    await waitFor(() => {
      expect(toast.success).toHaveBeenCalledWith('APP_PUBLIC_WEB_REPAIR_ALREADY_SYNCED');
    });
    expect(repairPublicWebRouting).not.toHaveBeenCalled();
    expect(screen.queryByTestId('public-web-drift-banner')).not.toBeInTheDocument();
  });

  it('repairs nothing when the drift cannot be re-read', async () => {
    // Unverified state is not a licence to restart the app; the operator can retry.
    renderDrifted();
    await screen.findByTestId('public-web-drift-banner');

    fetchPublicWebDiagnostics.mockResolvedValue(null);
    fireEvent.click(screen.getByTestId('public-web-repair-button'));

    await waitFor(() => {
      expect(toast.error).toHaveBeenCalledWith('APP_PUBLIC_WEB_REPAIR_ERROR');
    });
    expect(repairPublicWebRouting).not.toHaveBeenCalled();
    expect(screen.getByTestId('public-web-drift-banner')).toBeInTheDocument();
  });

  it('surfaces the reason when the operator holds no grant for the app', async () => {
    // The Hub answers a denied repair with APP_ACTION_GRANT_DENIED, and telling that
    // operator to "check the Hub logs" would send them hunting a fault that is not there.
    repairPublicWebRouting.mockRejectedValue(new TranslatableError('APP_ACTION_GRANT_DENIED', { action: 'configure', app: 'n8n' }));
    renderDrifted();

    fireEvent.click(await screen.findByTestId('public-web-repair-button'));

    await waitFor(() => {
      expect(toast.error).toHaveBeenCalledWith('APP_ACTION_GRANT_DENIED');
    });
    expect(screen.getByTestId('public-web-drift-banner')).toBeInTheDocument();
  });

  it('re-enables the repair button after a failed attempt so it can be retried', async () => {
    repairPublicWebRouting.mockRejectedValue(new Error('network down'));
    renderDrifted();

    fireEvent.click(await screen.findByTestId('public-web-repair-button'));

    await waitFor(() => {
      expect(toast.error).toHaveBeenCalled();
    });
    await waitFor(() => {
      expect(screen.getByTestId('public-web-repair-button')).toBeEnabled();
    });
  });
});

/**
 * Settings opened on what a new install gets, Public Web on a paired Hub, for any app whose stored
 * form named no mode (every custom app). The next save published the app. A new install still
 * takes the first mode on offer.
 */
describe('InstallForm - the exposure mode of an app already installed', () => {
  const customApp = {
    id: 'exp-test',
    urn: 'exp-test:_user',
    form_fields: [],
    exposable: true,
    dynamic_config: true,
    port: 9898,
  } as unknown as AppInfo;
  const LOCAL = 'APP_INSTALL_FORM_EXPOSURE_LOCAL';
  const VPN = 'COMMON_PRIVATE_VPN';
  const PUBLIC = 'APP_INSTALL_FORM_EXPOSURE_CLOUDFLARE';

  class RecordingBlob {
    parts: unknown[];
    constructor(parts: unknown[]) {
      this.parts = parts;
    }
  }

  const hubOffers = ({ cloudflareAvailable = true, tailscaleAvailable = false } = {}) =>
    vi.mocked(useAppContext).mockReturnValue({
      userSettings: {
        ciHubOrganizationSlug: 'bc',
        ciHubDeviceSlug: 'blaptop',
        localDomain: 'ci.lan',
        domain: 'example.com',
        maxBackups: 5,
        guestDashboard: false,
      },
      user: { advancedMode: false },
      isProduction: true,
      cloudflareAvailable,
      tailscaleAvailable,
    } as unknown as ReturnType<typeof useAppContext>);

  const renderForm = (
    initialValues: Record<string, unknown> | undefined,
    {
      isEdit = true,
      info = customApp,
      onSubmit = vi.fn(),
    }: { isEdit?: boolean; info?: AppInfo; onSubmit?: (values: Record<string, unknown>) => void } = {},
  ) => {
    const utils = render(
      <MemoryRouter>
        <InstallForm info={info} onSubmit={onSubmit} formId="exposure-form" formFields={[]} initialValues={initialValues} isEdit={isEdit} />
      </MemoryRouter>,
    );
    return { ...utils, onSubmit };
  };

  const selectedMode = () => [LOCAL, VPN, PUBLIC].filter((name) => screen.getByRole('button', { name }).classList.contains('bg-primary'));

  const submit = async (container: HTMLElement) => {
    await act(async () => {
      fireEvent.submit(container.querySelector('form') as HTMLFormElement);
    });
  };

  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    MOCK_AVAILABLE_DOMAINS.domains = [{ id: 'd1', domain: 'example.com', isDefault: true, offered: true }];
    fetchDnsAvailability.mockImplementation(async () => new Response(JSON.stringify({ available: true }), { status: 200 }));
    hubOffers();
  });

  afterEach(() => {
    MOCK_AVAILABLE_DOMAINS.domains = [];
    fetchDnsAvailability.mockReset();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('opens a form that names no mode on This Machine Only and saves it there', async () => {
    const { container, onSubmit } = renderForm({ port: 9898 });

    expect(selectedMode()).toEqual([LOCAL]);

    await submit(container);

    expect(onSubmit).toHaveBeenCalledWith(expect.objectContaining({ exposureMode: 'local', exposedLocal: false, port: 9898 }));
    expect(onSubmit).toHaveBeenCalledWith(expect.not.objectContaining({ publicDomain: expect.anything() }));
    expect(fetchDnsAvailability).not.toHaveBeenCalled();
  });

  it('keeps a Private VPN app on the Private VPN while Tailscale is down, rather than moving it to Public Web', async () => {
    const { container, onSubmit } = renderForm({ port: 9898, exposureMode: 'tailscale' });

    expect(selectedMode()).toEqual([VPN]);
    expect(screen.getByRole('button', { name: VPN })).toBeDisabled();

    await submit(container);

    expect(onSubmit).toHaveBeenCalledWith(expect.objectContaining({ exposureMode: 'tailscale', exposedLocal: false }));
  });

  it("shows no Hostname for a Private VPN app while the Hub has no tailnet address, not a 'tailnet' stand-in", () => {
    // Tailscale Serve turned off: the Hub offers no Private VPN and sends no node name.
    renderForm({ port: 18850, exposureMode: 'tailscale' });

    expect(selectedMode()).toEqual([VPN]);
    expect(screen.queryByText('COMMON_HOSTNAME')).toBeNull();
    expect(screen.queryByText(/tailnet/)).toBeNull();
  });

  it("shows a Private VPN app's address on the Hub's tailnet node", () => {
    vi.mocked(useAppContext).mockReturnValue({
      ...vi.mocked(useAppContext)(),
      tailscaleAvailable: true,
      tailscaleNodeFqdn: 'hub-node.example.ts.net',
    } as unknown as ReturnType<typeof useAppContext>);

    renderForm({ port: 18850, exposureMode: 'tailscale' });

    expect(screen.getByText('COMMON_HOSTNAME')).toBeInTheDocument();
    expect(screen.getByText('hub-node.example.ts.net:18850')).toBeInTheDocument();
  });

  it('keeps a Public Web app on Public Web while the tunnel is down, rather than taking it off', async () => {
    hubOffers({ cloudflareAvailable: false });
    const { container, onSubmit } = renderForm({ port: 9898, exposureMode: 'cloudflare', localSubdomain: 'exp-test', publicDomain: 'example.com' });

    expect(selectedMode()).toEqual([PUBLIC]);

    await submit(container);

    await waitFor(() =>
      expect(onSubmit).toHaveBeenCalledWith(expect.objectContaining({ exposureMode: 'cloudflare', exposedLocal: true, publicDomain: 'example.com' })),
    );
  });

  // An app with no stored subdomain routes on `<app>-<store>`. Filling the field with the bare name showed
  // a different address from the app's page and moved the app on a save that touched nothing else (#2272).
  it.each([
    ['exp-test:ci-marketplace', 'exp-test-ci-marketplace'],
    ['exp-test:_user', 'exp-test-user'],
  ])('keeps the routing name of %s on Public Web with no stored subdomain', async (urn, routingName) => {
    const { container, onSubmit } = renderForm(
      { port: 9898, exposureMode: 'cloudflare', publicDomain: 'example.com' },
      { info: { ...customApp, urn } as AppInfo },
    );

    await waitFor(() => expect(screen.getByLabelText(/APP_INSTALL_FORM_LOCAL_SUBDOMAIN/)).toHaveValue(routingName));

    await submit(container);

    await waitFor(() => expect(onSubmit).toHaveBeenCalledWith(expect.not.objectContaining({ localSubdomain: expect.anything() })));
  });

  // The Portal keeps the underscore, so the name without it is another record that says nothing about this one.
  it("asks about a custom app's own name as the Portal has it, on a move to another domain", async () => {
    MOCK_AVAILABLE_DOMAINS.domains = [
      { id: 'd1', domain: 'example.com', isDefault: true, offered: true },
      { id: 'd2', domain: 'other.example', isDefault: false, offered: true },
    ];
    const { container } = renderForm({ port: 9898, exposureMode: 'cloudflare', publicDomain: 'other.example' });

    await waitFor(() => expect(screen.getByLabelText(/APP_INSTALL_FORM_LOCAL_SUBDOMAIN/)).toHaveValue('exp-test-user'));
    await submit(container);

    await waitFor(() => expect(fetchDnsAvailability).toHaveBeenCalled());
    expect(fetchDnsAvailability.mock.calls.every(([subdomain]) => subdomain === 'exp-test-_user')).toBe(true);
  });

  it("gives the next app its own routing name when one form is reused, not the last app's", async () => {
    const edit = (urn: string) => (
      <MemoryRouter>
        <InstallForm
          info={{ ...customApp, urn } as AppInfo}
          onSubmit={vi.fn()}
          formId="exposure-form"
          formFields={[]}
          initialValues={{ port: 9898, exposureMode: 'cloudflare', publicDomain: 'example.com' }}
          isEdit
        />
      </MemoryRouter>
    );
    const { rerender } = render(edit('first:ci-marketplace'));
    await waitFor(() => expect(screen.getByLabelText(/APP_INSTALL_FORM_LOCAL_SUBDOMAIN/)).toHaveValue('first-ci-marketplace'));

    rerender(edit('second:ci-marketplace'));

    await waitFor(() => expect(screen.getByLabelText(/APP_INSTALL_FORM_LOCAL_SUBDOMAIN/)).toHaveValue('second-ci-marketplace'));
  });

  it('reports no edit once the field is back on the routing name it opened with', async () => {
    const onDirtyChange = vi.fn();
    render(
      <MemoryRouter>
        <InstallForm
          info={{ ...customApp, urn: 'exp-test:ci-marketplace' } as AppInfo}
          onSubmit={vi.fn()}
          formId="exposure-form"
          formFields={[]}
          initialValues={{ port: 9898, exposureMode: 'cloudflare', publicDomain: 'example.com' }}
          onDirtyChange={onDirtyChange}
          isEdit
        />
      </MemoryRouter>,
    );
    const field = screen.getByLabelText(/APP_INSTALL_FORM_LOCAL_SUBDOMAIN/);
    await waitFor(() => expect(field).toHaveValue('exp-test-ci-marketplace'));

    fireEvent.change(field, { target: { value: 'renamed' } });
    await waitFor(() => expect(onDirtyChange).toHaveBeenLastCalledWith(true));
    fireEvent.change(field, { target: { value: 'exp-test-ci-marketplace' } });

    await waitFor(() => expect(onDirtyChange).toHaveBeenLastCalledWith(false));
  });

  it('sends a name typed over the routing name of an app with no stored subdomain', async () => {
    const { container, onSubmit } = renderForm(
      { port: 9898, exposureMode: 'cloudflare', publicDomain: 'example.com' },
      { info: { ...customApp, urn: 'exp-test:ci-marketplace' } as AppInfo },
    );

    await waitFor(() => expect(screen.getByLabelText(/APP_INSTALL_FORM_LOCAL_SUBDOMAIN/)).toHaveValue('exp-test-ci-marketplace'));
    fireEvent.change(screen.getByLabelText(/APP_INSTALL_FORM_LOCAL_SUBDOMAIN/), { target: { value: 'renamed' } });

    await submit(container);

    await waitFor(() => expect(onSubmit).toHaveBeenCalledWith(expect.objectContaining({ localSubdomain: 'renamed' })));
  });

  it('keeps the bare app name as the default for an app moving to Public Web from This machine only', async () => {
    renderForm({ port: 9898, exposureMode: 'local' });

    fireEvent.click(screen.getByRole('button', { name: PUBLIC }));

    await waitFor(() => expect(screen.getByLabelText(/APP_INSTALL_FORM_LOCAL_SUBDOMAIN/)).toHaveValue('exp-test'));
  });

  it('shows an app saved on Public Web as Public Web, on a Hub that offers it', async () => {
    const { container, onSubmit } = renderForm({ port: 9898, exposureMode: 'cloudflare', localSubdomain: 'exp-test', publicDomain: 'example.com' });

    expect(selectedMode()).toEqual([PUBLIC]);

    await submit(container);

    await waitFor(() => expect(onSubmit).toHaveBeenCalledWith(expect.objectContaining({ exposureMode: 'cloudflare', exposedLocal: true })));
  });

  it('reads a legacy form that carried only exposedLocal as the Public Web app it is', () => {
    renderForm({ port: 9898, exposedLocal: true, localSubdomain: 'exp-test' });

    expect(selectedMode()).toEqual([PUBLIC]);
  });

  it('saves This Machine Only for a form that names no mode and shows no modes to pick from', async () => {
    const notExposable = { ...customApp, exposable: false } as AppInfo;
    const { container, onSubmit } = renderForm({ port: 9898 }, { info: notExposable });

    expect(screen.queryByRole('button', { name: PUBLIC })).not.toBeInTheDocument();

    await submit(container);

    expect(onSubmit).toHaveBeenCalledWith(expect.objectContaining({ exposureMode: 'local', exposedLocal: false }));
  });

  it('moves the app only when somebody picks another mode, with nothing to save after going back', async () => {
    const onDirtyChange = vi.fn();
    render(
      <MemoryRouter>
        <InstallForm
          info={customApp}
          onSubmit={vi.fn()}
          formId="exposure-form"
          formFields={[]}
          initialValues={{ port: 9898, exposureMode: 'local' }}
          onDirtyChange={onDirtyChange}
          isEdit
        />
      </MemoryRouter>,
    );

    expect(onDirtyChange).toHaveBeenLastCalledWith(false);

    fireEvent.click(screen.getByRole('button', { name: PUBLIC }));
    await waitFor(() => expect(onDirtyChange).toHaveBeenLastCalledWith(true));
    expect(selectedMode()).toEqual([PUBLIC]);

    fireEvent.click(screen.getByRole('button', { name: LOCAL }));
    await waitFor(() => expect(onDirtyChange).toHaveBeenLastCalledWith(false));
  });

  it('exports the mode the app is in, with an exposedLocal that agrees with it', async () => {
    vi.stubGlobal('Blob', RecordingBlob);
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    const createObjectUrl = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:export');
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});

    renderForm({ port: 9898, exposureMode: 'local' });
    fireEvent.click(screen.getByRole('button', { name: 'APP_INSTALL_FORM_EXPORT_CONFIG' }));

    await waitFor(() => expect(createObjectUrl).toHaveBeenCalled());
    const blob = createObjectUrl.mock.calls[0]?.[0] as unknown as RecordingBlob;
    const { values } = JSON.parse(String(blob.parts[0]));

    expect(values).toMatchObject({ exposureMode: 'local', exposedLocal: false, openPort: true, port: 9898 });
  });

  it('still lets an imported file ask for Public Web and saves what it asked for', async () => {
    const { container, onSubmit } = renderForm({ port: 9898, exposureMode: 'local' });
    const file = new File(
      [
        JSON.stringify({
          schemaVersion: 1,
          appId: 'exp-test',
          exportedAt: '2026-11-02T00:00:00.000Z',
          values: { exposureMode: 'cloudflare', localSubdomain: 'exp-test' },
        }),
      ],
      'exp-test-install-config.json',
      { type: 'application/json' },
    );

    await act(async () => {
      fireEvent.change(container.querySelector('input[type="file"]') as HTMLInputElement, { target: { files: [file] } });
    });
    await waitFor(() => expect(selectedMode()).toEqual([PUBLIC]));

    await submit(container);

    await waitFor(() => expect(onSubmit).toHaveBeenCalledWith(expect.objectContaining({ exposureMode: 'cloudflare', exposedLocal: true })));
  });

  it('opens the retry of a failed install on the mode it asked for', () => {
    renderForm({ exposureMode: 'local' }, { isEdit: false });

    expect(selectedMode()).toEqual([LOCAL]);
  });

  it('gives a new install the first mode on offer, as before', async () => {
    const paired = renderForm(undefined, { isEdit: false });
    expect(selectedMode()).toEqual([PUBLIC]);
    paired.unmount();

    hubOffers({ cloudflareAvailable: false, tailscaleAvailable: true });
    const vpnOnly = renderForm(undefined, { isEdit: false });
    expect(selectedMode()).toEqual([VPN]);
    vpnOnly.unmount();

    hubOffers({ cloudflareAvailable: false, tailscaleAvailable: false });
    renderForm(undefined, { isEdit: false });
    expect(selectedMode()).toEqual([LOCAL]);
  });
});

/**
 * Export config wrote the dialog's access settings, and Import config threw them all
 * away as fields that "don't apply to this app", so a This Machine Only export came
 * back as Public Web with an error toast.
 */
describe('InstallForm - importing a config it just exported', () => {
  const adminEmail = { type: 'text', label: 'Admin Email', env_variable: 'ADMIN_EMAIL', required: true } as unknown as FormField;
  const cyberchef = {
    id: 'cyberchef',
    urn: 'cyberchef:ci-marketplace',
    form_fields: [adminEmail],
    exposable: true,
    dynamic_config: true,
    port: 8000,
  } as unknown as AppInfo;

  class RecordingBlob {
    parts: unknown[];
    constructor(parts: unknown[]) {
      this.parts = parts;
    }
  }

  const renderForm = (formId: string, onSubmit: (values: Record<string, unknown>) => void = vi.fn()) =>
    render(
      <MemoryRouter>
        <InstallForm info={cyberchef} onSubmit={onSubmit} formId={formId} formFields={[adminEmail]} />
      </MemoryRouter>,
    );

  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    fetchDnsAvailability.mockImplementation(async () => new Response(JSON.stringify({ available: true }), { status: 200 }));
    vi.mocked(useAppContext).mockReturnValue({
      userSettings: {
        ciHubOrganizationSlug: 'bc',
        ciHubDeviceSlug: 'blaptop',
        localDomain: 'ci.lan',
        domain: 'example.com',
        maxBackups: 5,
        guestDashboard: false,
      },
      user: { advancedMode: false },
      isProduction: true,
      cloudflareAvailable: true,
      tailscaleAvailable: false,
    } as unknown as ReturnType<typeof useAppContext>);
  });

  afterEach(() => {
    fetchDnsAvailability.mockReset();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('brings back This Machine Only and says the config was imported', async () => {
    vi.stubGlobal('Blob', RecordingBlob);
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    const createObjectUrl = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:export');
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});

    const exporting = renderForm('export-form');
    fireEvent.change(await screen.findByLabelText(/Admin Email/), { target: { value: 'ops@example.org' } });
    fireEvent.click(screen.getByRole('button', { name: 'APP_INSTALL_FORM_EXPOSURE_LOCAL' }));
    fireEvent.click(screen.getByRole('button', { name: /APP_INSTALL_FORM_EXPORT_CONFIG/ }));
    const exportedBlob = createObjectUrl.mock.calls[0]?.[0] as unknown as RecordingBlob;
    const exported = exportedBlob.parts.join('');
    exporting.unmount();

    const onSubmit = vi.fn();
    const { container } = renderForm('import-form', onSubmit);
    const fileInput = container.querySelector('input[type="file"]') as HTMLInputElement;
    await act(async () => {
      fireEvent.change(fileInput, { target: { files: [{ text: async () => exported }] } });
    });

    await waitFor(() => expect(vi.mocked(toast.success).mock.calls.length + vi.mocked(toast.error).mock.calls.length).toBeGreaterThan(0));
    expect(toast.error).not.toHaveBeenCalled();
    expect(toast.success).toHaveBeenCalledWith('APP_INSTALL_FORM_IMPORT_CONFIG_SUCCESS');

    await act(async () => {
      fireEvent.submit(container.querySelector('form') as HTMLFormElement);
    });
    await waitFor(() => expect(onSubmit).toHaveBeenCalledOnce());
    expect(onSubmit.mock.calls[0]?.[0]).toMatchObject({ ADMIN_EMAIL: 'ops@example.org', exposureMode: 'local' });
  });

  it('leaves out Private VPN on a Hub without Tailscale instead of submitting it as Public Web', async () => {
    const fromTailscaleHub = JSON.stringify({
      schemaVersion: 1,
      appId: 'cyberchef',
      exportedAt: '2026-10-01T10:00:00.000Z',
      values: { ADMIN_EMAIL: 'ops@example.org', exposureMode: 'tailscale' },
    });

    const onSubmit = vi.fn();
    const { container } = renderForm('import-form', onSubmit);
    fireEvent.click(await screen.findByRole('button', { name: 'APP_INSTALL_FORM_EXPOSURE_LOCAL' }));
    const fileInput = container.querySelector('input[type="file"]') as HTMLInputElement;
    await act(async () => {
      fireEvent.change(fileInput, { target: { files: [{ text: async () => fromTailscaleHub }] } });
    });

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('APP_INSTALL_FORM_IMPORT_CONFIG_UNRECOGNIZED'));

    await act(async () => {
      fireEvent.submit(container.querySelector('form') as HTMLFormElement);
    });
    await waitFor(() => expect(onSubmit).toHaveBeenCalledOnce());
    expect(onSubmit.mock.calls[0]?.[0]).toMatchObject({ ADMIN_EMAIL: 'ops@example.org', exposureMode: 'local' });
  });

  it('leaves out a public domain this Hub is not offered and keeps the one Companion Portal preselects', async () => {
    MOCK_AVAILABLE_DOMAINS.domains = [{ id: 'd1', domain: 'acme.example.net', isDefault: true, offered: true }];
    try {
      const fromAnotherOrg = JSON.stringify({
        schemaVersion: 1,
        appId: 'cyberchef',
        exportedAt: '2026-10-01T10:00:00.000Z',
        values: { ADMIN_EMAIL: 'ops@example.org', exposureMode: 'cloudflare', publicDomain: 'other-org.example.com' },
      });

      const onSubmit = vi.fn();
      const { container } = renderForm('import-form', onSubmit);
      await screen.findByLabelText(/Admin Email/);
      const fileInput = container.querySelector('input[type="file"]') as HTMLInputElement;
      await act(async () => {
        fireEvent.change(fileInput, { target: { files: [{ text: async () => fromAnotherOrg }] } });
      });

      await waitFor(() => expect(toast.error).toHaveBeenCalledWith('APP_INSTALL_FORM_IMPORT_CONFIG_UNRECOGNIZED'));

      await act(async () => {
        fireEvent.submit(container.querySelector('form') as HTMLFormElement);
      });
      await waitFor(() => expect(onSubmit).toHaveBeenCalledOnce());
      expect(onSubmit.mock.calls[0]?.[0]).toMatchObject({ exposureMode: 'cloudflare', publicDomain: 'acme.example.net' });
    } finally {
      MOCK_AVAILABLE_DOMAINS.domains = [];
    }
  });
});

/**
 * An app whose listing says it is not exposable offers no exposure choice, so nothing the form holds
 * (a default, a stored form, an imported file) may send it anywhere but This Machine Only.
 */
describe('InstallForm - an app that is not exposable', () => {
  const secret = { type: 'text', label: 'Access Password', env_variable: 'APP_PASSWORD', required: true } as unknown as FormField;
  const murmur = {
    id: 'murmur',
    urn: 'murmur:ci-marketplace',
    form_fields: [secret],
    exposable: false,
    dynamic_config: true,
    port: 3101,
  } as unknown as AppInfo;
  const cyberchef = { ...(murmur as object), id: 'cyberchef', urn: 'cyberchef:ci-marketplace', exposable: true } as unknown as AppInfo;

  const renderForm = (info: AppInfo, onSubmit: (values: Record<string, unknown>) => void, props: Partial<ComponentProps<typeof InstallForm>> = {}) =>
    render(
      <MemoryRouter>
        <InstallForm info={info} onSubmit={onSubmit} formId="test-form" formFields={[secret]} {...props} />
      </MemoryRouter>,
    );

  const submit = async (container: HTMLElement) => {
    await act(async () => {
      fireEvent.submit(container.querySelector('form') as HTMLFormElement);
    });
  };

  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    fetchDnsAvailability.mockImplementation(async () => new Response(JSON.stringify({ available: true }), { status: 200 }));
    vi.mocked(useAppContext).mockReturnValue({
      userSettings: {
        ciHubOrganizationSlug: 'bc',
        ciHubDeviceSlug: 'blaptop',
        localDomain: 'ci.lan',
        domain: 'example.com',
        maxBackups: 5,
        guestDashboard: false,
      },
      user: { advancedMode: false },
      isProduction: true,
      cloudflareAvailable: true,
      tailscaleAvailable: true,
    } as unknown as ReturnType<typeof useAppContext>);
  });

  afterEach(() => {
    fetchDnsAvailability.mockReset();
  });

  it('installs on This Machine Only on a Hub that offers Public Web', async () => {
    const onSubmit = vi.fn();
    const { container } = renderForm(murmur, onSubmit);
    fireEvent.change(await screen.findByLabelText(/Access Password/), { target: { value: 'a-long-password-here' } });

    await submit(container);

    await waitFor(() => expect(onSubmit).toHaveBeenCalledOnce());
    expect(onSubmit.mock.calls[0]?.[0]).toMatchObject({ exposureMode: 'local', exposedLocal: false });
  });

  it('saves on This Machine Only when its stored form names Public Web', async () => {
    const onSubmit = vi.fn();
    const { container } = renderForm(murmur, onSubmit, {
      isEdit: true,
      initialValues: { exposureMode: 'cloudflare', exposedLocal: false, openPort: false, APP_PASSWORD: 'a-long-password-here' },
    });
    await screen.findByLabelText(/Access Password/);

    await submit(container);

    await waitFor(() => expect(onSubmit).toHaveBeenCalledOnce());
    expect(onSubmit.mock.calls[0]?.[0]).toMatchObject({ exposureMode: 'local', exposedLocal: false });
  });

  it.each(['cloudflare', 'tailscale'])('leaves out %s from an imported config and says so', async (exposureMode) => {
    const file = JSON.stringify({
      schemaVersion: 1,
      appId: 'murmur',
      exportedAt: '2026-10-01T10:00:00.000Z',
      values: { APP_PASSWORD: 'a-long-password-here', exposureMode },
    });
    const onSubmit = vi.fn();
    const { container } = renderForm(murmur, onSubmit);
    await screen.findByLabelText(/Access Password/);

    await act(async () => {
      fireEvent.change(container.querySelector('input[type="file"]') as HTMLInputElement, { target: { files: [{ text: async () => file }] } });
    });
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('APP_INSTALL_FORM_IMPORT_CONFIG_UNRECOGNIZED'));

    await submit(container);

    await waitFor(() => expect(onSubmit).toHaveBeenCalledOnce());
    expect(onSubmit.mock.calls[0]?.[0]).toMatchObject({ APP_PASSWORD: 'a-long-password-here', exposureMode: 'local', exposedLocal: false });
  });

  it('imports a config it exported on This Machine Only with nothing ignored', async () => {
    const file = JSON.stringify({
      schemaVersion: 1,
      appId: 'murmur',
      exportedAt: '2026-10-01T10:00:00.000Z',
      values: { APP_PASSWORD: 'a-long-password-here', exposureMode: 'local', exposedLocal: false, openPort: true },
    });
    const { container } = renderForm(murmur, vi.fn());
    await screen.findByLabelText(/Access Password/);

    await act(async () => {
      fireEvent.change(container.querySelector('input[type="file"]') as HTMLInputElement, { target: { files: [{ text: async () => file }] } });
    });

    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('APP_INSTALL_FORM_IMPORT_CONFIG_SUCCESS'));
    expect(toast.error).not.toHaveBeenCalled();
  });

  it('suggests a local base URL when its stored form names Public Web', async () => {
    const baseUrl = { type: 'app_base_url', label: 'Base URL', env_variable: 'APP_BASE_URL', required: false } as unknown as FormField;
    const onSubmit = vi.fn();
    const { container } = renderForm(murmur, onSubmit, {
      isEdit: true,
      formFields: [secret, baseUrl],
      initialValues: { exposureMode: 'cloudflare', publicDomain: 'example.com', APP_PASSWORD: 'a-long-password-here' },
    });
    await screen.findByLabelText(/Access Password/);

    await submit(container);

    await waitFor(() => expect(onSubmit).toHaveBeenCalledOnce());
    expect(onSubmit.mock.calls[0]?.[0]).toMatchObject({ exposureMode: 'local', APP_BASE_URL: 'http://localhost:3101' });
  });

  it('still lets an exposable app be imported on the Private VPN', async () => {
    const file = JSON.stringify({
      schemaVersion: 1,
      appId: 'cyberchef',
      exportedAt: '2026-10-01T10:00:00.000Z',
      values: { APP_PASSWORD: 'a-long-password-here', exposureMode: 'tailscale' },
    });
    const onSubmit = vi.fn();
    const { container } = renderForm(cyberchef, onSubmit);
    await screen.findByLabelText(/Access Password/);

    await act(async () => {
      fireEvent.change(container.querySelector('input[type="file"]') as HTMLInputElement, { target: { files: [{ text: async () => file }] } });
    });
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('APP_INSTALL_FORM_IMPORT_CONFIG_SUCCESS'));

    await submit(container);

    await waitFor(() => expect(onSubmit).toHaveBeenCalledOnce());
    expect(onSubmit.mock.calls[0]?.[0]).toMatchObject({ exposureMode: 'tailscale' });
  });
});

/*
 * Companion-Hub#1984. In simple mode "Enable authentication" sits behind "Show advanced settings",
 * and a config that turned it off said only "Config imported.", so an app could go on Public Web
 * without the Hub login and nobody saw the switch move. Simple mode now shows the switch whenever
 * the app is on Public Web with the login off, and an import that leads there says so.
 */
describe('InstallForm - an imported config that turns the Hub login off', () => {
  const adminEmail = { type: 'text', label: 'Admin Email', env_variable: 'ADMIN_EMAIL', required: true } as unknown as FormField;
  const cyberchef = {
    id: 'cyberchef',
    urn: 'cyberchef:ci-marketplace',
    form_fields: [adminEmail],
    exposable: true,
    dynamic_config: true,
    port: 8000,
  } as unknown as AppInfo;
  const cyberchefWithEdgeAuth = { ...(cyberchef as object), hub_integration: { edge_auth: { default: true } } } as unknown as AppInfo;

  const context = (advancedMode: boolean) =>
    ({
      userSettings: {
        ciHubOrganizationSlug: 'bc',
        ciHubDeviceSlug: 'blaptop',
        localDomain: 'ci.lan',
        domain: 'example.com',
        maxBackups: 5,
        guestDashboard: false,
      },
      user: { advancedMode },
      isProduction: true,
      cloudflareAvailable: true,
      tailscaleAvailable: false,
    }) as unknown as ReturnType<typeof useAppContext>;

  const configValues = (values: Record<string, unknown>) => ({ ADMIN_EMAIL: 'ops@example.org', exposureMode: 'cloudflare', ...values });
  const configFile = (values: Record<string, unknown>) =>
    JSON.stringify({ schemaVersion: 1, appId: 'cyberchef', exportedAt: '2026-10-01T10:00:00.000Z', values: configValues(values) });

  const renderForm = (props: Partial<ComponentProps<typeof InstallForm>> = {}) =>
    render(
      <MemoryRouter>
        <InstallForm info={cyberchef} onSubmit={vi.fn()} formId="import-auth-form" formFields={[adminEmail]} {...props} />
      </MemoryRouter>,
    );

  const importFile = async (container: HTMLElement, json: string) => {
    const fileInput = container.querySelector('input[type="file"]') as HTMLInputElement;
    await act(async () => {
      fireEvent.change(fileInput, { target: { files: [{ text: async () => json }] } });
    });
  };

  // A switch is named by its visible label; the edge-auth app's label adds "recommended" after it.
  const authSwitch = () => screen.queryByRole('switch', { name: /APP_INSTALL_FORM_ENABLE_AUTH/ });
  const advancedSettingsSwitch = () => screen.getByRole('switch', { name: 'APP_INSTALL_FORM_SHOW_ADVANCED_SETTINGS' });

  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    fetchDnsAvailability.mockImplementation(async () => new Response(JSON.stringify({ available: true }), { status: 200 }));
    vi.mocked(useAppContext).mockReturnValue(context(false));
  });

  afterEach(() => {
    fetchDnsAvailability.mockReset();
  });

  it.each([
    ['an app', cyberchef],
    ['an app whose manifest defaults the login on', cyberchefWithEdgeAuth],
  ])('shows the switch turned off, and says so, when a file turns the login off for %s', async (_, info) => {
    const onSubmit = vi.fn();
    const { container } = renderForm({ info, onSubmit });
    await screen.findByLabelText(/Admin Email/);
    expect(authSwitch()).not.toBeInTheDocument();

    await importFile(container, configFile({ enableAuth: false }));

    await waitFor(() => expect(authSwitch()).toBeInTheDocument());
    expect(authSwitch()).not.toBeChecked();
    expect(advancedSettingsSwitch()).not.toBeChecked();
    expect(toast.warning).toHaveBeenCalledWith('APP_INSTALL_FORM_IMPORT_CONFIG_AUTH_OFF', { duration: 8000 });
    expect(toast.success).not.toHaveBeenCalled();
    expect(toast.error).not.toHaveBeenCalled();

    // The import itself is not second-guessed: what the switch shows is what gets saved.
    await act(async () => {
      fireEvent.submit(container.querySelector('form') as HTMLFormElement);
    });
    await waitFor(() => expect(onSubmit).toHaveBeenCalledOnce());
    expect(onSubmit.mock.calls[0]?.[0]).toMatchObject({ enableAuth: false, exposureMode: 'cloudflare' });
  });

  it.each([
    ['saved with the login on', cyberchef, { enableAuth: true }],
    ['that never chose, on a manifest that defaults the login on', cyberchefWithEdgeAuth, {}],
  ])('shows the switch turned off, and says so, when a file turns the login off for an installed app %s', async (_, info, saved) => {
    const { container } = renderForm({
      info,
      isEdit: true,
      initialValues: { ADMIN_EMAIL: 'ops@example.org', exposureMode: 'cloudflare', ...saved },
    });
    await screen.findByLabelText(/Admin Email/);
    expect(authSwitch()).not.toBeInTheDocument();

    await importFile(container, configFile({ enableAuth: false }));

    await waitFor(() => expect(authSwitch()).toBeInTheDocument());
    expect(authSwitch()).not.toBeChecked();
    expect(toast.warning).toHaveBeenCalledWith('APP_INSTALL_FORM_IMPORT_CONFIG_AUTH_OFF', { duration: 8000 });
    expect(toast.success).not.toHaveBeenCalled();
  });

  it('names the login as well as the fields it ignored', async () => {
    const { container } = renderForm();
    await screen.findByLabelText(/Admin Email/);

    await importFile(container, configFile({ enableAuth: false, SOME_OTHER_APPS_FIELD: 'x' }));

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('APP_INSTALL_FORM_IMPORT_CONFIG_UNRECOGNIZED'));
    expect(toast.warning).toHaveBeenCalledWith('APP_INSTALL_FORM_IMPORT_CONFIG_AUTH_OFF', { duration: 8000 });
    expect(authSwitch()).not.toBeChecked();
  });

  it('shows the switch turned off, and says so, when a recently used config turns the login off', async () => {
    localStorage.setItem(
      `${LAST_USED_CONFIGS_KEY_PREFIX}cyberchef`,
      JSON.stringify([{ id: 'recent-1', savedAt: '2026-10-01T10:00:00.000Z', values: configValues({ enableAuth: false }) }]),
    );
    const user = userEvent.setup();
    renderForm();
    await screen.findByLabelText(/Admin Email/);
    expect(authSwitch()).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /APP_INSTALL_FORM_RECENTLY_USED/ }));
    await user.click(await screen.findByRole('menuitem'));

    await waitFor(() => expect(authSwitch()).toBeInTheDocument());
    expect(authSwitch()).not.toBeChecked();
    expect(advancedSettingsSwitch()).not.toBeChecked();
    expect(toast.warning).toHaveBeenCalledWith('APP_INSTALL_FORM_RECENTLY_USED_APPLIED_AUTH_OFF', { duration: 8000 });
    expect(toast.success).not.toHaveBeenCalled();
  });

  it.each([
    ['keeps the login on', { enableAuth: true }],
    ['does not mention the login', {}],
  ])('changes nothing on screen when the file %s', async (_, values) => {
    const { container } = renderForm();
    await screen.findByLabelText(/Admin Email/);

    await importFile(container, configFile(values));

    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('APP_INSTALL_FORM_IMPORT_CONFIG_SUCCESS'));
    expect(toast.warning).not.toHaveBeenCalled();
    expect(advancedSettingsSwitch()).not.toBeChecked();
    expect(authSwitch()).not.toBeInTheDocument();
  });

  // The login guards every route, so an app saved with it off shows the switch in every mode, from the start.
  it('shows the switch turned off from the start for an installed app saved with the login off, on This Machine Only', async () => {
    const onSubmit = vi.fn();
    const { container } = renderForm({
      isEdit: true,
      onSubmit,
      initialValues: { ADMIN_EMAIL: 'ops@example.org', exposureMode: 'local', enableAuth: false },
    });
    await screen.findByLabelText(/Admin Email/);
    await waitFor(() => expect(authSwitch()).toBeInTheDocument());
    expect(authSwitch()).not.toBeChecked();

    // Already on screen, so a file that only moves the app is a plain import.
    await importFile(container, JSON.stringify({ schemaVersion: 1, appId: 'cyberchef', values: { exposureMode: 'cloudflare' } }));

    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('APP_INSTALL_FORM_IMPORT_CONFIG_SUCCESS'));
    expect(toast.warning).not.toHaveBeenCalled();
    await act(async () => {
      fireEvent.submit(container.querySelector('form') as HTMLFormElement);
    });
    await waitFor(() => expect(onSubmit).toHaveBeenCalledOnce());
    expect(onSubmit.mock.calls[0]?.[0]).toMatchObject({ enableAuth: false, exposureMode: 'cloudflare' });
  });

  // It once warned here: a closed host port and no decision was served with no login.
  it('does not warn when a file moves an installed app that never chose, on a closed host port, onto Public Web', async () => {
    const onSubmit = vi.fn();
    const { container } = renderForm({
      isEdit: true,
      onSubmit,
      initialValues: { ADMIN_EMAIL: 'ops@example.org', exposureMode: 'local', openPort: false },
    });
    await screen.findByLabelText(/Admin Email/);

    await importFile(container, JSON.stringify({ schemaVersion: 1, appId: 'cyberchef', values: { exposureMode: 'cloudflare' } }));

    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('APP_INSTALL_FORM_IMPORT_CONFIG_SUCCESS'));
    expect(toast.warning).not.toHaveBeenCalled();
    await act(async () => {
      fireEvent.submit(container.querySelector('form') as HTMLFormElement);
    });
    await waitFor(() => expect(onSubmit).toHaveBeenCalledOnce());
    expect(onSubmit.mock.calls[0]?.[0].enableAuth).not.toBe(false);
  });

  it('does not warn when a file moves an installed app with no stored openPort key onto Public Web: the Hub serves it open, with the login', async () => {
    const onSubmit = vi.fn();
    const { container } = renderForm({
      isEdit: true,
      onSubmit,
      initialValues: { ADMIN_EMAIL: 'ops@example.org', exposureMode: 'local' },
    });
    await screen.findByLabelText(/Admin Email/);

    await importFile(container, JSON.stringify({ schemaVersion: 1, appId: 'cyberchef', values: { exposureMode: 'cloudflare' } }));

    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('APP_INSTALL_FORM_IMPORT_CONFIG_SUCCESS'));
    expect(toast.warning).not.toHaveBeenCalled();
    expect(authSwitch()).not.toBeInTheDocument();

    await act(async () => {
      fireEvent.submit(container.querySelector('form') as HTMLFormElement);
    });
    await waitFor(() => expect(onSubmit).toHaveBeenCalledOnce());
    const saved = onSubmit.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(saved).toMatchObject({ exposureMode: 'cloudflare', openPort: true });
    expect(saved.enableAuth).not.toBe(false);
  });

  // The Hub login guards every route, so a file that turns it off is worth saying so in every mode.
  it.each(['local', 'tailscale'])('shows the switch turned off, and says so, when a file turns the login off on %s', async (exposureMode) => {
    vi.mocked(useAppContext).mockReturnValue({ ...context(false), tailscaleAvailable: true });
    const { container } = renderForm();
    await screen.findByLabelText(/Admin Email/);

    await importFile(container, configFile({ exposureMode, enableAuth: false }));

    await waitFor(() => expect(authSwitch()).toBeInTheDocument());
    expect(authSwitch()).not.toBeChecked();
    expect(toast.warning).toHaveBeenCalledWith('APP_INSTALL_FORM_IMPORT_CONFIG_AUTH_OFF', { duration: 8000 });
    expect(toast.success).not.toHaveBeenCalled();
  });

  it('keeps the switch on screen once someone turns a login that was off back on', async () => {
    renderForm({
      isEdit: true,
      initialValues: { ADMIN_EMAIL: 'ops@example.org', exposureMode: 'local', enableAuth: false },
    });
    await screen.findByLabelText(/Admin Email/);
    await waitFor(() => expect(authSwitch()).toBeInTheDocument());
    expect(authSwitch()).not.toBeChecked();
    expect(advancedSettingsSwitch()).not.toBeChecked();

    fireEvent.click(screen.getByRole('button', { name: 'APP_INSTALL_FORM_EXPOSURE_CLOUDFLARE' }));
    // Turning the login on must not make the switch vanish under the pointer.
    fireEvent.click(authSwitch() as HTMLElement);
    await waitFor(() => expect(authSwitch()).toBeChecked());
    expect(toast.warning).not.toHaveBeenCalled();
  });

  it('shows the switch from the start for an installed app already on Public Web with the login off', async () => {
    const { container } = renderForm({
      isEdit: true,
      initialValues: { ADMIN_EMAIL: 'ops@example.org', exposureMode: 'cloudflare', enableAuth: false },
    });
    await screen.findByLabelText(/Admin Email/);
    await waitFor(() => expect(authSwitch()).toBeInTheDocument());
    expect(authSwitch()).not.toBeChecked();
    expect(advancedSettingsSwitch()).not.toBeChecked();

    // Already on screen, so a file that keeps it off is a plain import.
    await importFile(container, configFile({ enableAuth: false }));

    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('APP_INSTALL_FORM_IMPORT_CONFIG_SUCCESS'));
    expect(toast.warning).not.toHaveBeenCalled();
    expect(authSwitch()).not.toBeChecked();
  });

  it('keeps the plain toast in advanced mode, where the switch is already on screen', async () => {
    vi.mocked(useAppContext).mockReturnValue(context(true));
    const { container } = renderForm();
    await waitFor(() => expect(authSwitch()).toBeChecked());

    await importFile(container, configFile({ enableAuth: false }));

    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('APP_INSTALL_FORM_IMPORT_CONFIG_SUCCESS'));
    expect(authSwitch()).not.toBeChecked();
    expect(toast.warning).not.toHaveBeenCalled();
  });

  it('keeps the plain toast in advanced mode when a file moves an app whose login is off onto Public Web', async () => {
    vi.mocked(useAppContext).mockReturnValue(context(true));
    const { container } = renderForm({
      isEdit: true,
      initialValues: { ADMIN_EMAIL: 'ops@example.org', exposureMode: 'local', enableAuth: false },
    });
    await waitFor(() => expect(authSwitch()).toBeInTheDocument());

    await importFile(container, JSON.stringify({ schemaVersion: 1, appId: 'cyberchef', values: { exposureMode: 'cloudflare' } }));

    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('APP_INSTALL_FORM_IMPORT_CONFIG_SUCCESS'));
    expect(toast.warning).not.toHaveBeenCalled();
    expect(authSwitch()).not.toBeChecked();
  });
});

// A Hub that shortened what was entered can have left a password below the field's minimum, or nothing of it.
describe('InstallForm in an app’s settings, with a saved password the field would refuse', () => {
  const password = { type: 'password', label: 'Admin Password', env_variable: 'ADMIN_PASSWORD', required: true, min: 8 } as unknown as FormField;
  const siteName = { type: 'text', label: 'Site Name', env_variable: 'SITE_NAME', required: true } as unknown as FormField;

  const saveAfterTyping = (setting: string, value: string, saved: object = { ADMIN_PASSWORD: 'pa' }, more: object = {}) => {
    vi.mocked(useAppContext).mockReturnValue({
      userSettings: { localDomain: 'ci.lan', domain: 'example.com' },
      user: { advancedMode: false },
      isProduction: true,
    } as unknown as ReturnType<typeof useAppContext>);
    const onSubmit = vi.fn();
    render(
      <MemoryRouter>
        <InstallForm
          info={{ urn: 'app:store', form_fields: [], exposable: false } as unknown as AppInfo}
          onSubmit={onSubmit}
          formId="settings-form"
          formFields={[{ ...password, ...more } as FormField, siteName]}
          initialValues={{ SITE_NAME: 'Tom', ...saved }}
          isEdit
        />
      </MemoryRouter>,
    );
    const form = document.getElementById('settings-form') as HTMLFormElement;
    fireEvent.change(form.querySelector(`[name="${setting}"]`) as HTMLInputElement, { target: { value } });
    fireEvent.submit(form);
    return onSubmit;
  };

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it.each([
    ['a short one', 'pa', {}],
    ['none', '', {}],
    ['none, while the field has a default', '', { default: 'ChangeMe#2026' }],
  ])('saves another setting, because the app already runs on that password: %s', async (_, saved, more) => {
    const onSubmit = saveAfterTyping('SITE_NAME', 'Tom & Jo', { ADMIN_PASSWORD: saved }, more);

    await waitFor(() => expect(onSubmit).toHaveBeenCalled());
    expect(onSubmit.mock.calls[0]?.[0]).toMatchObject({ ADMIN_PASSWORD: saved, SITE_NAME: 'Tom & Jo' });
  });

  it('checks a new password', async () => {
    const onSubmit = saveAfterTyping('ADMIN_PASSWORD', 'pa$');

    expect(await screen.findByText('APP_INSTALL_FORM_ERROR_BETWEEN_LENGTH')).toBeInTheDocument();
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it('asks for a password the app has no setting for yet', async () => {
    const onSubmit = saveAfterTyping('SITE_NAME', 'Tom & Jo', {});

    expect(await screen.findByText('APP_INSTALL_FORM_ERROR_REQUIRED')).toBeInTheDocument();
    expect(onSubmit).not.toHaveBeenCalled();
  });
});
