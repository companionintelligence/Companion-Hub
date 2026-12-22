import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { toast } from 'sonner';
import { startAuth } from '@/api-client/sdk.gen';
import { openExternal } from '@/lib/helpers/open-external';
import { NetworkSettingsContainer } from '../network-settings';

const fixtures = vi.hoisted(() => ({
  poolStatus: {} as Record<string, unknown>,
  tailscaleStatus: { installed: false, connected: false, ip: null, hostname: null, backendState: null } as Record<string, unknown>,
  tailscaleFails: false,
  cloudflareFails: false,
  servicesFails: false,
  /** Set to hold the VPN apps status back until the test lets it through, like a slow Hub. */
  servicesGate: null as Promise<void> | null,
  tunnelEnabled: true,
  hardware: { gpu: { containerHostKind: 'docker-desktop' } } as Record<string, unknown>,
  servicesStatus: {
    configured: false,
    savedInHub: false,
    tag: 'tag:ci-hub',
    ready: false,
    blocker: 'not-set-up',
    node: { running: false, nodeFqdn: null, tags: [], version: null },
    services: [],
  } as Record<string, unknown>,
  setUpServices: vi.fn(),
  signInServices: vi.fn(),
  turnOffServices: vi.fn(),
}));

vi.mock('react-i18next', () => {
  const t = (key: string) => key;
  return { useTranslation: () => ({ t }) };
});
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock('@/lib/hooks/use-demo-mode', () => ({ useDemoMode: () => false }));
vi.mock('@/lib/hooks/use-tailscale-readiness-sync', () => ({ useTailscaleReadinessSync: () => undefined }));
vi.mock('@/lib/clear-client-hub-state', () => ({ clearClientHubState: vi.fn() }));
vi.mock('@/lib/helpers/open-external', () => ({ openExternal: vi.fn() }));
vi.mock('@/api-client/sdk.gen', () => ({
  disconnect: vi.fn(),
  resetRegistration: vi.fn(),
  checkForRemoval: vi.fn(),
  startAuth: vi.fn(),
  pairPeer: vi.fn(),
  approvePeer: vi.fn(),
  rejectPeer: vi.fn(),
  removePeer: vi.fn(),
}));
vi.mock('@/api-client/@tanstack/react-query.gen', () => ({
  appContextQueryKey: () => ['ctx'],
  getPortalConfigOptions: () => ({
    queryKey: ['portal-config'],
    queryFn: async () => ({ portalUrl: 'https://portal.example.com', deviceId: 'hw-123', registrationUrl: null, demoMode: false }),
  }),
  getStatus2QueryKey: () => ['cf'],
  getStatus2Options: () => ({
    queryKey: ['cf'],
    queryFn: async () => {
      if (fixtures.cloudflareFails) throw new Error('tunnel status failed');
      return fixtures.tunnelEnabled
        ? { tunnelEnabled: true, tunnelId: 'fe950a10-8659', message: 'Tunnel is managed by CI-Cloud.' }
        : { tunnelEnabled: false, tunnelId: null, message: 'Tunnel is managed by CI-Cloud.' };
    },
  }),
  getStatus3QueryKey: () => ['ts'],
  getStatus3Options: () => ({
    queryKey: ['ts'],
    queryFn: async () => {
      if (fixtures.tailscaleFails) throw new Error('vpn status failed');
      return fixtures.tailscaleStatus;
    },
  }),
  poolStatusQueryKey: () => ['pool-status'],
  poolStatusOptions: () => ({ queryKey: ['pool-status'], queryFn: async () => fixtures.poolStatus }),
  listDiscoverableQueryKey: () => ['pool-discoverable'],
  listDiscoverableOptions: () => ({ queryKey: ['pool-discoverable'], queryFn: async () => [] }),
  getPoolRoutingLogQueryKey: () => ['pool-routing-log'],
  getPoolRoutingLogOptions: () => ({
    queryKey: ['pool-routing-log'],
    queryFn: async () => ({ entries: [], summary: { recorded: 0, capacity: 200, served: 0, failed: 0, failovers: 0, lastAt: null } }),
  }),
  updatePoolSettingsMutation: () => ({ mutationFn: vi.fn() }),
  getHardwareOptions: () => ({ queryKey: ['hardware'], queryFn: async () => fixtures.hardware }),
  getServicesStatusQueryKey: () => ['ts-services'],
  getServicesStatusOptions: () => ({
    queryKey: ['ts-services'],
    queryFn: async () => {
      await fixtures.servicesGate;
      if (fixtures.servicesFails) throw new Error('services status failed');
      return fixtures.servicesStatus;
    },
  }),
  setUpServicesMutation: () => ({ mutationFn: fixtures.setUpServices }),
  signInServicesMutation: () => ({ mutationFn: fixtures.signInServices }),
  turnOffServicesMutation: () => ({ mutationFn: fixtures.turnOffServices }),
}));

const renderContainer = (props: Parameters<typeof NetworkSettingsContainer>[0] = {}) => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <NetworkSettingsContainer {...props} />
    </QueryClientProvider>,
  );
};

const poolStatus = () => ({
  enabled: true,
  disabledBy: null,
  reason: 'no_peers',
  routingActive: false,
  directions: { outbound: { enabled: true, disabledBy: null }, inbound: { enabled: true, disabledBy: null } },
  settings: { poolEnabled: true, poolOutboundEnabled: true, poolInboundEnabled: true, poolLocalAffinity: 1, poolHealthPollSeconds: 30 },
  tailscaleAdminApiConfigured: true,
  localNode: {
    nodeFqdn: 'hub-a.example-tailnet.ts.net',
    tailnet: 'example-tailnet.ts.net',
    tailscaleConnected: true,
    inFlightRequests: 0,
    hardwareTier: 'workstation',
    backends: [],
    capabilitiesError: null,
  },
  peers: [],
  peerCounts: { total: 0, connected: 0, pending: 0, unreachable: 0, disabled: 0 },
  routing: { recorded: 0, capacity: 200, served: 0, failed: 0, failovers: 0, lastAt: null },
});

const notSetUpServices = () => ({
  configured: false,
  savedInHub: false,
  tag: 'tag:ci-hub',
  ready: false,
  blocker: 'not-set-up',
  node: { running: false, nodeFqdn: null, tags: [], version: null },
  services: [],
});

describe('NetworkSettingsContainer', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    fixtures.poolStatus = poolStatus();
    fixtures.tailscaleStatus = { installed: false, connected: false, ip: null, hostname: null, backendState: null };
    fixtures.tailscaleFails = false;
    fixtures.cloudflareFails = false;
    fixtures.servicesFails = false;
    fixtures.servicesGate = null;
    fixtures.tunnelEnabled = true;
    fixtures.hardware = { gpu: { containerHostKind: 'docker-desktop' } };
    fixtures.servicesStatus = notSetUpServices();
  });

  it('renders both cards with status badges and the tunnel id', async () => {
    renderContainer();

    await waitFor(() => expect(screen.getByTestId('private-vpn-card')).toBeTruthy());
    expect(screen.getByTestId('cloudflare-tunnel-card')).toBeTruthy();
    expect(screen.getByText('SETTINGS_NETWORK_PRIVATE_VPN_TITLE')).toBeTruthy();
    expect(screen.getByText('SETTINGS_NETWORK_CLOUDFLARE_TUNNEL')).toBeTruthy();
    expect(screen.getByText('SETTINGS_NETWORK_INACTIVE')).toBeTruthy();
    expect(screen.getByText('SETTINGS_NETWORK_ACTIVE')).toBeTruthy();
    expect(screen.getByText('fe950a10-8659')).toBeTruthy();
    expect(screen.getByText('SETTINGS_NETWORK_TAILSCALE_NOT_INSTALLED_DESC')).toBeTruthy();
  });

  it('offers the sign-in when it would start the container, as on a new desktop Hub', async () => {
    fixtures.tailscaleStatus = { ...fixtures.tailscaleStatus, canStart: true };
    vi.mocked(startAuth).mockResolvedValue({ data: { success: true, authUrl: 'https://login.tailscale.com/a/1' } } as never);
    vi.mocked(openExternal).mockResolvedValue(true);
    renderContainer();

    fireEvent.click(await screen.findByTestId('tailscale-connect-btn'));

    await waitFor(() => expect(openExternal).toHaveBeenCalledWith('https://login.tailscale.com/a/1'));
    expect(screen.queryByText('SETTINGS_NETWORK_TAILSCALE_NOT_INSTALLED_DESC')).toBeNull();
  });

  it('says a live session cannot run Tailscale, in place of the compose advice', async () => {
    fixtures.tailscaleStatus = { ...fixtures.tailscaleStatus, canStart: true };
    const tauriWindow = window as Window & { __TAURI_INTERNALS__?: { invoke: (command: string) => Promise<unknown> } };
    tauriWindow.__TAURI_INTERNALS__ = {
      invoke: vi.fn().mockResolvedValue({ live: true, ollamaBlocked: true, tailscaleBlocked: true }),
    };
    try {
      renderContainer();

      expect(await screen.findByText('SETTINGS_NETWORK_TAILSCALE_LIVE_SESSION')).toBeTruthy();
      expect(screen.queryByTestId('tailscale-connect-btn')).toBeNull();
      expect(screen.queryByText('SETTINGS_NETWORK_TAILSCALE_NOT_INSTALLED_DESC')).toBeNull();
    } finally {
      delete tauriWindow.__TAURI_INTERNALS__;
    }
  });

  it('shows an error and a retry when the VPN status cannot be loaded, not Inactive', async () => {
    fixtures.tailscaleFails = true;
    renderContainer();

    const card = await screen.findByTestId('private-vpn-card');
    expect(within(card).getByTestId('tailscale-status-error').textContent).toBe('SETTINGS_NETWORK_STATUS_ERROR');
    expect(within(card).getByRole('button', { name: 'COMMON_RETRY' })).toBeTruthy();
    expect(within(card).queryByText('SETTINGS_NETWORK_INACTIVE')).toBeNull();

    fixtures.tailscaleFails = false;
    fixtures.tailscaleStatus = { installed: true, connected: false, ip: null, hostname: null, backendState: null };
    fireEvent.click(within(card).getByRole('button', { name: 'COMMON_RETRY' }));

    await waitFor(() => expect(within(screen.getByTestId('private-vpn-card')).getByText('SETTINGS_NETWORK_INACTIVE')).toBeTruthy());
    expect(within(screen.getByTestId('private-vpn-card')).queryByTestId('tailscale-status-error')).toBeNull();
  });

  it("says what to do when there is no tunnel, and never shows the status route's fixed message", async () => {
    fixtures.tunnelEnabled = false;
    renderContainer();

    const card = await screen.findByTestId('cloudflare-tunnel-card');
    await waitFor(() => expect(within(card).getByTestId('cloudflare-tunnel-none').textContent).toBe('SETTINGS_NETWORK_CLOUDFLARE_NONE'));
    expect(within(card).getByText('SETTINGS_NETWORK_INACTIVE')).toBeTruthy();
    expect(within(card).queryByText('Tunnel is managed by CI-Cloud.')).toBeNull();
  });

  it('shows no "no tunnel" line while the tunnel is up', async () => {
    renderContainer();

    const card = await screen.findByTestId('cloudflare-tunnel-card');
    await waitFor(() => expect(within(card).getByText('fe950a10-8659')).toBeTruthy());
    expect(within(card).queryByTestId('cloudflare-tunnel-none')).toBeNull();
  });

  it('shows an error and a retry when the tunnel status cannot be loaded, not Inactive', async () => {
    fixtures.cloudflareFails = true;
    renderContainer();

    const card = await screen.findByTestId('cloudflare-tunnel-card');
    expect(within(card).getByTestId('cloudflare-status-error').textContent).toBe('SETTINGS_NETWORK_STATUS_ERROR');
    expect(within(card).queryByText('SETTINGS_NETWORK_INACTIVE')).toBeNull();
    expect(within(card).queryByText('SETTINGS_NETWORK_ACTIVE')).toBeNull();
  });

  it('still renders the Hub Pool section inside the Network tab', async () => {
    renderContainer();

    await waitFor(() => expect(screen.getByTestId('hub-pool-card')).toBeTruthy());
    expect(screen.getByText('HUB_POOL_CONNECTED_EMPTY')).toBeTruthy();
  });

  it('confirms re-registration in a dialog instead of window.confirm', async () => {
    renderContainer();

    const trigger = await screen.findByTestId('reregister-device-btn');
    await userEvent.click(trigger);

    await waitFor(() => expect(screen.getByText('SETTINGS_HUB_ACCOUNT_RESET_CONFIRM')).toBeTruthy());
    expect(screen.getByTestId('reregister-confirm-btn')).toBeTruthy();
  });

  it('keeps the account actions out of the tunnel card', async () => {
    renderContainer();

    const tunnelCard = await screen.findByTestId('cloudflare-tunnel-card');
    const accountCard = screen.getByTestId('hub-account-card');

    expect(tunnelCard.querySelector('[data-testid="reregister-device-btn"]')).toBeNull();
    expect(accountCard.querySelector('[data-testid="reregister-device-btn"]')).toBeTruthy();
    expect(accountCard.querySelector('[data-testid="remove-hub-from-account-btn"]')).toBeTruthy();
  });

  it('shows the opening toast only when the system opener actually reports success', async () => {
    fixtures.tailscaleStatus = { installed: true, connected: false, ip: null, hostname: null, backendState: null };
    vi.mocked(startAuth).mockResolvedValue({ data: { success: true, authUrl: 'https://login.tailscale.com/a/abc123' }, error: undefined });
    vi.mocked(openExternal).mockResolvedValue(true);

    renderContainer();

    const connectBtn = await screen.findByTestId('tailscale-connect-btn');
    await userEvent.click(connectBtn);

    await waitFor(() => expect(openExternal).toHaveBeenCalledWith('https://login.tailscale.com/a/abc123'));
    expect(toast.success).toHaveBeenCalledWith('SETTINGS_NETWORK_TAILSCALE_AUTH_OPENING');
    expect(toast.error).not.toHaveBeenCalled();
  });

  it('shows an error, not a false success toast, when the system opener silently fails', async () => {
    // Regression test: openExternal never throws on a failed open (an ACL denial,
    // a scope rejection, a stale opener-plugin chunk) -- it logs and resolves
    // false. Before this was awaited, the button showed "Opening..." regardless.
    fixtures.tailscaleStatus = { installed: true, connected: false, ip: null, hostname: null, backendState: null };
    vi.mocked(startAuth).mockResolvedValue({ data: { success: true, authUrl: 'https://login.tailscale.com/a/abc123' }, error: undefined });
    vi.mocked(openExternal).mockResolvedValue(false);

    renderContainer();

    const connectBtn = await screen.findByTestId('tailscale-connect-btn');
    await userEvent.click(connectBtn);

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('SETTINGS_NETWORK_TAILSCALE_BROWSER_FAILED'));
    expect(toast.success).not.toHaveBeenCalled();
  });

  describe('when tailscaled refuses the Hub its Tailscale Serve changes (CI-Hub#1766)', () => {
    const remedy = 'u="$(id -nu 1000)" && sudo tailscale set --operator="$u"';
    const connected = { installed: true, connected: true, ip: '100.64.0.17', hostname: 'laptop', backendState: 'Running', httpsAvailable: true };

    it('says why, since when, and copies the command that ends it', async () => {
      // Until now only the Hub's log said this; the page showed nothing and every Private VPN app read "Pending".
      fixtures.tailscaleStatus = { ...connected, servePermission: { denied: true, remedy, deniedSince: '2026-10-01T09:00:00.000Z' } };
      const writeText = vi.fn().mockResolvedValue(undefined);
      Object.defineProperty(window.navigator, 'clipboard', { value: { writeText }, configurable: true });

      renderContainer();

      const refusal = await screen.findByTestId('tailscale-serve-refused');
      expect(within(screen.getByTestId('private-vpn-card')).getByTestId('tailscale-serve-refused')).toBe(refusal);
      expect(refusal).toHaveTextContent('SETTINGS_NETWORK_TAILSCALE_SERVE_REFUSED_DESC');
      expect(refusal).toHaveTextContent('SETTINGS_NETWORK_TAILSCALE_SERVE_REFUSED_SINCE');
      expect(screen.getByTestId('tailscale-serve-remedy').textContent).toBe(remedy);

      fireEvent.click(screen.getByTestId('tailscale-serve-remedy-copy'));

      await waitFor(() => expect(writeText).toHaveBeenCalledWith(remedy));
      await waitFor(() => expect(within(refusal).getByRole('status')).toHaveTextContent('SETTINGS_NETWORK_TAILSCALE_SERVE_COMMAND_COPIED'));
    });

    it('says nothing about it while tailscaled accepts them', async () => {
      fixtures.tailscaleStatus = { ...connected, servePermission: { denied: false, remedy: null, deniedSince: null } };

      renderContainer();

      await screen.findByTestId('private-vpn-card');
      expect(screen.queryByTestId('tailscale-serve-refused')).toBeNull();
    });
  });

  describe('when the Hub runs on the Docker engine inside WSL (CI-Hub#1933)', () => {
    it('says other devices on the network cannot open the Hub', async () => {
      // WSL forwards the Hub's ports to this PC's loopback address only, and nothing said so.
      fixtures.hardware = { gpu: { containerHostKind: 'wsl-engine' } };

      renderContainer();

      const card = await screen.findByTestId('local-network-card');
      expect(card).toHaveTextContent('SETTINGS_NETWORK_LOCAL_TITLE');
      expect(card).toHaveTextContent('SETTINGS_NETWORK_LOCAL_THIS_PC_ONLY');
      expect(card).toHaveTextContent('SETTINGS_NETWORK_LOCAL_WSL_ENGINE_DESC');
    });

    it('says nothing about it on another engine', async () => {
      renderContainer();

      await screen.findByTestId('cloudflare-tunnel-card');
      await waitFor(() => expect(screen.queryByTestId('local-network-card')).toBeNull());
    });
  });

  describe('separate addresses for VPN apps (Tailscale Services)', () => {
    it('walks an operator who has not set it up through the tag owner and the OAuth client', async () => {
      renderContainer();

      const card = await screen.findByTestId('tailscale-services-card');
      expect(within(card).getByText('SETTINGS_NETWORK_TS_SERVICES_NOT_SET_UP')).toBeTruthy();
      expect(within(card).getByTestId('tailscale-services-blocker').textContent).toBe('SETTINGS_NETWORK_TS_SERVICES_BLOCKER_NOT_SET_UP');
      expect(card.textContent).toContain('"tag:ci-hub": ["autogroup:admin"]');
      expect(within(card).getByRole('button', { name: 'SETTINGS_NETWORK_TS_SERVICES_SET_UP' })).toHaveProperty('disabled', true);
    });

    it('sends the OAuth client and the tag the operator typed, trimmed', async () => {
      fixtures.setUpServices.mockResolvedValue({ ...notSetUpServices(), configured: true, ready: true, blocker: null });
      renderContainer();
      const card = await screen.findByTestId('tailscale-services-card');

      await userEvent.type(within(card).getByTestId('tailscale-services-client-id'), ' k123 ');
      await userEvent.type(within(card).getByTestId('tailscale-services-client-secret'), 'tskey-client-abc');
      await userEvent.type(within(card).getByTestId('tailscale-services-tag'), 'tag:hub-two');
      expect(card.textContent).toContain('"tag:hub-two": ["autogroup:admin"]');
      await userEvent.click(within(card).getByTestId('tailscale-services-set-up'));

      await waitFor(() => expect(fixtures.setUpServices).toHaveBeenCalled());
      expect(fixtures.setUpServices.mock.calls[0]?.[0]).toEqual({ body: { clientId: 'k123', clientSecret: 'tskey-client-abc', tag: 'tag:hub-two' } });
      await waitFor(() => expect(toast.success).toHaveBeenCalledWith('SETTINGS_NETWORK_TS_SERVICES_SET_UP_DONE'));
    });

    it('shows what Tailscale refused, word for word', async () => {
      fixtures.setUpServices.mockRejectedValue({ message: 'That secret is not an OAuth client secret. Those start with tskey-client-.' });
      renderContainer();
      const card = await screen.findByTestId('tailscale-services-card');

      await userEvent.type(within(card).getByTestId('tailscale-services-client-id'), 'k1');
      await userEvent.type(within(card).getByTestId('tailscale-services-client-secret'), 'tskey-auth-x');
      await userEvent.click(within(card).getByTestId('tailscale-services-set-up'));

      await waitFor(() => expect(toast.error).toHaveBeenCalledWith('That secret is not an OAuth client secret. Those start with tskey-client-.'));
    });

    it('lists each app on its own address once it is in use, and hides the form', async () => {
      fixtures.servicesStatus = {
        ...notSetUpServices(),
        configured: true,
        savedInHub: true,
        ready: true,
        blocker: null,
        node: { running: true, nodeFqdn: 'hub-tailscale.tail123.ts.net', tags: ['tag:ci-hub'], version: '1.98.3' },
        services: [{ appUrn: 'memory:official', name: 'svc:memory', url: 'https://memory.tail123.ts.net/' }],
      };
      renderContainer();

      const card = await screen.findByTestId('tailscale-services-card');
      await waitFor(() => expect(within(card).getByText('https://memory.tail123.ts.net/')).toBeTruthy());
      expect(within(card).queryByTestId('tailscale-services-form')).toBeNull();
      expect(within(card).queryByTestId('tailscale-services-blocker')).toBeNull();
      expect(within(card).getByTestId('tailscale-services-turn-off')).toBeTruthy();
    });

    it('shows an error and a retry when its status cannot be loaded, not a placeholder that never ends', async () => {
      fixtures.servicesFails = true;
      renderContainer();

      const card = await screen.findByTestId('tailscale-services-card');
      expect(within(card).getByTestId('tailscale-services-status-error').textContent).toBe('SETTINGS_NETWORK_STATUS_ERROR');
      expect(within(card).queryByTestId('tailscale-services-form')).toBeNull();

      fixtures.servicesFails = false;
      fireEvent.click(within(card).getByRole('button', { name: 'COMMON_RETRY' }));

      await waitFor(() =>
        expect(within(screen.getByTestId('tailscale-services-card')).getByText('SETTINGS_NETWORK_TS_SERVICES_NOT_SET_UP')).toBeTruthy(),
      );
      expect(screen.queryByTestId('tailscale-services-status-error')).toBeNull();
    });

    it('signs a signed-out device back in without asking for the OAuth client again', async () => {
      fixtures.servicesStatus = { ...notSetUpServices(), configured: true, savedInHub: true, blocker: 'node-signed-out' };
      fixtures.signInServices.mockResolvedValue({ ...notSetUpServices(), configured: true, savedInHub: true, ready: true, blocker: null });
      renderContainer();

      await userEvent.click(await screen.findByTestId('tailscale-services-sign-in'));

      await waitFor(() => expect(fixtures.signInServices).toHaveBeenCalledTimes(1));
      await waitFor(() => expect(toast.success).toHaveBeenCalledWith('SETTINGS_NETWORK_TS_SERVICES_SIGNED_IN'));
      expect(screen.queryByTestId('tailscale-services-form')).toBeNull();
    });

    it.each([
      ['has never been set up', { configured: false, blocker: 'not-set-up' }],
      ['is working', { configured: true, ready: true, blocker: null }],
      ['runs a Tailscale too old for it', { configured: true, blocker: 'node-too-old' }],
    ])('offers no sign-in when it %s', async (_name, status) => {
      fixtures.servicesStatus = { ...notSetUpServices(), ...status };
      renderContainer();

      await screen.findByTestId('tailscale-services-card');
      expect(screen.queryByTestId('tailscale-services-sign-in')).toBeNull();
    });

    it('says why when it is set up but not working', async () => {
      fixtures.servicesStatus = { ...notSetUpServices(), configured: true, blocker: 'node-not-tagged' };
      renderContainer();

      const card = await screen.findByTestId('tailscale-services-card');
      await waitFor(() =>
        expect(within(card).getByTestId('tailscale-services-blocker').textContent).toBe('SETTINGS_NETWORK_TS_SERVICES_BLOCKER_NODE_NOT_TAGGED'),
      );
      expect(within(card).getByText('SETTINGS_NETWORK_TS_SERVICES_NOT_WORKING')).toBeTruthy();
    });
  });

  /*
   * The Resources page's pool buttons open `?tab=network&section=pool`. Every card on this tab loads
   * its own status, so the Hub Pool card has to be brought into view again as the cards above it fill
   * in. jsdom does no layout: these stand in for the browser's scrolling and resize notifications.
   */
  describe('opened at the Hub Pool card', () => {
    let scrolled: Element[];
    let resized: () => void;
    const originalScrollIntoView = Element.prototype.scrollIntoView;
    const originalResizeObserver = globalThis.ResizeObserver;

    beforeEach(() => {
      scrolled = [];
      resized = () => {};
      Element.prototype.scrollIntoView = function (this: Element) {
        scrolled.push(this);
      };
      // Other parts of the page may make observers of their own. `resized` is the one watching the tab.
      let watching: unknown = null;
      globalThis.ResizeObserver = class {
        readonly callback: ResizeObserverCallback;
        constructor(callback: ResizeObserverCallback) {
          this.callback = callback;
        }
        observe(target: Element) {
          if (target.getAttribute('data-testid') !== 'network-settings') return;
          watching = this;
          resized = () => this.callback([], this as unknown as ResizeObserver);
        }
        unobserve() {}
        disconnect() {
          if (watching !== this) return;
          watching = null;
          resized = () => {};
        }
      } as unknown as typeof ResizeObserver;
    });

    // jsdom has neither, so put back exactly what was there: a property set to undefined is not the same as none.
    afterEach(() => {
      vi.useRealTimers();
      if (originalScrollIntoView) Element.prototype.scrollIntoView = originalScrollIntoView;
      else delete (Element.prototype as Partial<Element>).scrollIntoView;
      if (originalResizeObserver) globalThis.ResizeObserver = originalResizeObserver;
      else delete (globalThis as Partial<typeof globalThis>).ResizeObserver;
    });

    const poolScrolls = () => scrolled.filter((element) => element.contains(screen.queryByTestId('hub-pool-card'))).length;

    it('brings the Hub Pool card into view again once a card above it loads late', async () => {
      let release = () => {};
      fixtures.servicesGate = new Promise<void>((resolve) => {
        release = resolve;
      });
      renderContainer({ section: 'pool' });

      await waitFor(() => expect(screen.getByTestId('hub-pool-card')).toBeTruthy());
      expect(poolScrolls()).toBeGreaterThan(0);
      const before = poolScrolls();

      // The VPN apps card above it gets its answer and grows, which pushes the Hub Pool card down.
      release();
      await screen.findByTestId('tailscale-services-card');
      resized();

      expect(poolScrolls()).toBe(before + 1);
    });

    it('leaves the page where the person puts it once they scroll', async () => {
      renderContainer({ section: 'pool' });
      await waitFor(() => expect(screen.getByTestId('hub-pool-card')).toBeTruthy());
      const before = poolScrolls();

      fireEvent.wheel(screen.getByTestId('network-settings'));
      resized();

      expect(poolScrolls()).toBe(before);
    });

    // Not every scroll fires an event it can see (a screen reader's browse mode, find in page), so it gives up on its own.
    it('stops bringing the card back 10 s after arriving', async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      renderContainer({ section: 'pool' });
      await waitFor(() => expect(screen.getByTestId('hub-pool-card')).toBeTruthy());

      vi.advanceTimersByTime(9_000);
      const before = poolScrolls();
      resized();
      expect(poolScrolls()).toBe(before + 1);

      vi.advanceTimersByTime(1_000);
      resized();
      expect(poolScrolls()).toBe(before + 1);
    });

    it('moves keyboard focus to the Hub Pool card without scrolling for it', async () => {
      const focus = vi.spyOn(HTMLElement.prototype, 'focus');
      try {
        renderContainer({ section: 'pool' });
        const card = await screen.findByTestId('hub-pool-card');

        const region = screen.getByRole('region', { name: 'HUB_POOL_SECTION_TITLE' });
        expect(document.activeElement).toBe(region);
        expect(region.contains(card)).toBe(true);
        expect(focus.mock.calls.filter((_, index) => focus.mock.contexts[index] === region)).toEqual([[{ preventScroll: true }]]);
      } finally {
        focus.mockRestore();
      }
    });

    it('scrolls nowhere when the link names no section', async () => {
      renderContainer();
      await waitFor(() => expect(screen.getByTestId('hub-pool-card')).toBeTruthy());
      resized();

      expect(scrolled).toEqual([]);
      expect(document.activeElement).toBe(document.body);
    });
  });
});
