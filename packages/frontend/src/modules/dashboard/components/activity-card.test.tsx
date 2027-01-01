import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { activityApps, activityOrigin, activityReadiness, type ActivityInstall } from '../activity-readiness';
import { ActivityCard } from './activity-card';

const { availability, policy, pool, launch, read } = vi.hoisted(() => ({
  availability: vi.fn(),
  policy: vi.fn(),
  pool: vi.fn(),
  launch: vi.fn(),
  read: vi.fn(),
}));
vi.mock('@/lib/hooks/use-demo-mode', () => ({ useDemoMode: () => false }));
vi.mock('@/lib/mobile-connection', () => ({ usesCloudConnect: () => false }));
vi.mock('@/lib/helpers/open-external', () => ({ openExternal: launch }));
vi.mock('@/api-client/sdk.gen', () => ({ checkAvailability: availability, getCloudPolicy: policy, poolStatus: pool }));

const memory = { urn: 'ci-memory:ci-marketplace', version: '30', origin: 'https://memory.example', status: 'running', protocol: 1 };
const local = { allowCloudFallback: false, peerRouting: false, localModelAvailable: true };
const installed = {
  info: { urn: memory.urn },
  app: { version: 30, status: 'running', pendingRestart: false, domain: 'memory.example', port: 8011, id: 123 },
};
describe('Activity readiness', () => {
  it('checks all four contracts and keeps the fixed launch route independent of model availability', () => {
    const installs = activityApps.map((app) => ({ ...memory, urn: `${app}:ci-marketplace`, origin: `https://${app}.example` }));
    const result = activityReadiness(installs, local);
    expect(result.fullyReady).toBe(true);
    expect(result.model).toBe('local');
    expect(result.continueUrl).toBe('https://ci-memory.example/places#activities');
    expect(activityReadiness([memory], { allowCloudFallback: null }).model).toBe('unknown');
    expect(activityReadiness([memory], { ...local, peerRouting: true }).model).toBe('peers');
    expect(activityReadiness([memory], { ...local, localModelAvailable: false }).model).toBe('unavailable');
    expect(activityReadiness([memory], { ...local, allowCloudFallback: true }).model).toBe('cloud');
  });
  it('refuses a duplicate, private-store imitation, stale install, or unexpected URL', () => {
    const bad: ActivityInstall[][] = [
      [memory, memory],
      [memory, { ...memory, urn: 'ci-compass:ci-marketplace' }],
      ...[
        { urn: 'ci-memory:mine' },
        { urn: 'ci-memory:ci-marketplace:mine' },
        { protocol: 2 },
        { protocol: null },
        { version: '' },
        { status: 'stopped' },
      ].map((patch) => [{ ...memory, ...patch }]),
    ];
    for (const rows of bad) expect(activityReadiness(rows, local).continueUrl).toBeNull();
    for (const url of [
      'https://memory.example/#go',
      'https://user@memory.example',
      'https://memory.example/?name=a',
      'https://memory.example/admin',
      'https://memory.example/../',
      'http://192.168.0.1',
      'file:///',
      'bad',
    ]) {
      expect(activityOrigin(url)).toBeNull();
    }
    expect(activityOrigin('http://127.0.0.1:17401', 'remote.example')).toBeNull();
    expect(activityOrigin('http://127.0.0.1:17401', 'localhost')).toBe('http://127.0.0.1:17401');
  });
});

describe('Activity setup on Home', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', read);
    availability.mockResolvedValue({ data: { available: true, appUrl: memory.origin } });
    policy.mockResolvedValue({ data: { allowCloudFallback: true } });
    pool.mockResolvedValue({ data: { routingActive: false, localNode: { backends: [] } } });
    read.mockImplementation(async () => Response.json({ app: 'ci-memory', version: 1 }));
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });
  it('waits for a click, scopes the anonymous probe, launches no credentials, and clears the destination on restart', async () => {
    const { rerender } = render(<ActivityCard apps={[installed]} />);
    expect(availability).not.toHaveBeenCalled();
    expect(read).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText('Check setup'));
    const open = await screen.findByText('Continue in Memory');
    expect(read).toHaveBeenCalledExactlyOnceWith(
      'https://memory.example/companion-activities.json',
      expect.objectContaining({ credentials: 'omit', referrerPolicy: 'no-referrer', redirect: 'error', cache: 'no-store' }),
    );
    expect(screen.getByText(/Cloud fallback is enabled/)).toBeVisible();
    expect(launch).not.toHaveBeenCalled();
    fireEvent.click(open);
    expect(launch).toHaveBeenCalledExactlyOnceWith('https://memory.example/places#activities', { warmDns: false });
    rerender(<ActivityCard apps={[{ ...installed, app: { ...installed.app, pendingRestart: true } }]} />);
    expect(screen.queryByText('Continue in Memory')).toBeNull();
  });
  it('shows no launch action when the check returns a different app or a login page', async () => {
    const { rerender } = render(<ActivityCard apps={[{ ...installed, info: { urn: 'ci-memory:community' } }]} />);
    expect(screen.queryByText('Check setup')).toBeNull();
    rerender(<ActivityCard apps={[installed]} />);
    for (const result of [Response.json({ app: 'ci-compass', version: 1 }), new Response('<html/>')]) {
      read.mockResolvedValueOnce(result);
      fireEvent.click(screen.getByText('Check setup'));
      await waitFor(() => expect(screen.getByText(/Could not verify support/)).toBeVisible());
      expect(screen.queryByText('Continue in Memory')).toBeNull();
    }
  });
});
