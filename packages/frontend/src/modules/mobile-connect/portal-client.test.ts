import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_PORTAL_URL,
  listHubDevices,
  persistPortalUrl,
  probeHub,
  readPersistedPortalUrl,
  readStoredPortalAuth,
  writePortalAuth,
} from './portal-client';

const httpFetch = vi.fn();
vi.mock('@tauri-apps/plugin-http', () => ({
  fetch: (...args: unknown[]) => httpFetch(...args),
}));

function json(body: unknown, init?: ResponseInit): Response {
  return new Response(JSON.stringify(body), {
    status: init?.status ?? 200,
    headers: { 'Content-Type': 'application/json', ...(init?.headers ?? {}) },
  });
}

beforeEach(() => {
  httpFetch.mockReset();
  localStorage.clear();
  sessionStorage.clear();
});

describe('listHubDevices', () => {
  it('sends bearer + cookie and maps devices to picker rows', async () => {
    httpFetch.mockResolvedValue(
      json({
        devices: [
          {
            id: 'reg-1',
            displayName: 'Apple Hub',
            status: 'active',
            organizationId: 'org-1',
            apps: [{ slug: 'hub', name: 'OS Hub', url: 'https://hub-apple-acme.ci.computer' }],
          },
          { id: 'reg-2', slug: 'beta', status: 'pending', apps: [] },
        ],
      }),
    );

    const devices = await listHubDevices({ token: 'tok', cookie: 'ci_session=abc' });

    const [, init] = httpFetch.mock.calls[0] ?? [];
    expect(init.headers.Authorization).toBe('Bearer tok');
    expect(init.headers.Cookie).toBe('ci_session=abc');

    expect(devices).toEqual([
      { id: 'reg-1', name: 'Apple Hub', status: 'active', hubUrl: 'https://hub-apple-acme.ci.computer', organizationId: 'org-1' },
      { id: 'reg-2', name: 'beta', status: 'pending', hubUrl: null, organizationId: undefined },
    ]);
  });

  it('returns [] when the Portal sends no devices array', async () => {
    httpFetch.mockResolvedValue(json({}));
    expect(await listHubDevices({ token: 't', cookie: null })).toEqual([]);
  });

  it('throws on a non-OK device list response', async () => {
    httpFetch.mockResolvedValue(json({}, { status: 500 }));
    await expect(listHubDevices({ token: 't', cookie: null })).rejects.toThrow(/could not load your hubs/i);
  });

  it('lists Hubs via /api/users/me/apps when the credential is an OIDC access token', async () => {
    httpFetch.mockResolvedValue(
      json({
        apps: [
          {
            slug: 'hub',
            url: 'https://hub-core3-bc.companionintelligence.com',
            deviceName: 'hub-core3-bc',
            deviceSlug: 'core3-bc',
            resource: 'urn:ci:device:dev-core3',
          },
        ],
      }),
    );

    const devices = await listHubDevices({ token: 'oidc-at', cookie: null, kind: 'oauth' });

    expect(httpFetch.mock.calls[0]?.[0]).toBe(`${DEFAULT_PORTAL_URL}/api/users/me/apps?slug=hub`);
    expect(httpFetch.mock.calls[0]?.[1].headers.Authorization).toBe('Bearer oidc-at');
    expect(devices).toEqual([
      {
        id: 'core3-bc',
        name: 'hub-core3-bc',
        status: 'active',
        hubUrl: 'https://hub-core3-bc.companionintelligence.com',
        resource: 'urn:ci:device:dev-core3',
      },
    ]);
  });

  // The phone signs in before it knows the Hub, and keeps the code unspent until one is picked.
  it('lists Hubs with the unspent sign-in code, never a token, and keeps only an appliance resource', async () => {
    httpFetch.mockResolvedValue(
      json({
        apps: [
          { slug: 'hub', url: 'https://hub-a.ci.computer', deviceName: 'A', deviceSlug: 'a', resource: 'urn:ci:device:dev-a' },
          { slug: 'hub', url: 'https://hub-b.ci.computer', deviceName: 'B', deviceSlug: 'b', resource: 'https://not-an-appliance' },
        ],
      }),
    );

    const devices = await listHubDevices({ token: null, cookie: null, kind: 'code', signInCode: { code: 'c1', verifier: 'v1' } });

    const [url, init] = httpFetch.mock.calls[0] ?? [];
    expect(url).toBe(`${DEFAULT_PORTAL_URL}/api/users/me/apps/by-code?slug=hub`);
    expect(init.method).toBe('POST');
    expect(init.headers.Authorization).toBeUndefined();
    expect(JSON.parse(init.body)).toEqual({ code: 'c1', code_verifier: 'v1' });
    expect(devices.map((d) => d.resource)).toEqual(['urn:ci:device:dev-a', null]);
  });

  it('tries Hub name aliases when slug=hub returns no apps', async () => {
    httpFetch
      .mockResolvedValueOnce(json({ apps: [] }))
      .mockResolvedValueOnce(json({ apps: [] }))
      .mockResolvedValueOnce(
        json({
          apps: [{ slug: 'OS Hub', url: 'https://hub-x.ci.computer', deviceName: 'X', deviceSlug: 'x' }],
        }),
      );

    const devices = await listHubDevices({ token: 'oidc-at', cookie: null, kind: 'oauth' });

    expect(httpFetch.mock.calls.map((c) => c[0])).toEqual([
      `${DEFAULT_PORTAL_URL}/api/users/me/apps?slug=hub`,
      `${DEFAULT_PORTAL_URL}/api/users/me/apps?slug=ci-hub`,
      `${DEFAULT_PORTAL_URL}/api/users/me/apps?slug=OS%20Hub`,
    ]);
    expect(devices).toHaveLength(1);
    expect(devices[0]?.hubUrl).toBe('https://hub-x.ci.computer');
  });
});

describe('probeHub', () => {
  it('asks the Hub liveness route and takes its answer', async () => {
    httpFetch.mockResolvedValue(json({ status: 'ok' }));

    await expect(probeHub('https://hub-a.ci.computer/')).resolves.toBe(true);

    expect(httpFetch.mock.calls[0]?.[0]).toBe('https://hub-a.ci.computer/api/health/live');
  });

  it.each<[string, () => void]>([
    ['a tunnel with no Hub behind it', () => httpFetch.mockResolvedValue(new Response('error code: 1033', { status: 530 }))],
    ['a page that is not the Hub', () => httpFetch.mockResolvedValue(new Response('<!doctype html>', { status: 200 }))],
    ['some other JSON', () => httpFetch.mockResolvedValue(json({}))],
    ['no answer at all', () => httpFetch.mockRejectedValue(new Error('timed out'))],
  ])('says no to %s', async (_label, arrange) => {
    arrange();
    await expect(probeHub('https://hub-a.ci.computer')).resolves.toBe(false);
  });

  it('asks nothing about an empty address', async () => {
    await expect(probeHub('  ')).resolves.toBe(false);
    expect(httpFetch).not.toHaveBeenCalled();
  });
});

describe('persisted Portal URL and auth', () => {
  it('defaults cloud connect to production, not the internal Hub appliance Portal', () => {
    expect(DEFAULT_PORTAL_URL).toBe('https://hub.ci.computer');
    expect(readPersistedPortalUrl()).toBe('https://hub.ci.computer');
  });

  it('round-trips a custom Portal URL', () => {
    expect(readPersistedPortalUrl()).toBe('https://hub.ci.computer');
    expect(persistPortalUrl('https://hub.example.test/')).toBe('https://hub.example.test');
    expect(readPersistedPortalUrl()).toBe('https://hub.example.test');
  });

  it('does not restore an internal dev cloud host left by an older build', () => {
    localStorage.setItem('ci-hub.portalUrl', 'https://hub.companionintelligence.com');
    expect(readPersistedPortalUrl()).toBe('https://hub.ci.computer');
  });

  it('keeps an internal host the person saved', () => {
    localStorage.setItem('ci-hub.portalUrl', 'https://hub.ci.computer');
    persistPortalUrl('https://hub.companionintelligence.com');

    expect(readPersistedPortalUrl()).toBe('https://hub.companionintelligence.com');
    expect(localStorage.getItem('ci-hub.portalUrl')).toBeNull();
  });

  it('still honours a non-internal host saved by an older build', () => {
    localStorage.setItem('ci-hub.portalUrl', 'https://other.example.com/');
    expect(readPersistedPortalUrl()).toBe('https://other.example.com');
  });

  it('round-trips an unspent sign-in code, and drops one missing its verifier', () => {
    writePortalAuth({ token: null, cookie: null, kind: 'code', signInCode: { code: 'c1', verifier: 'v1' } });
    expect(readStoredPortalAuth()).toEqual({ token: null, cookie: null, kind: 'code', signInCode: { code: 'c1', verifier: 'v1' } });

    sessionStorage.setItem('ci-hub.portalAuth', JSON.stringify({ token: null, cookie: null, kind: 'code', signInCode: { code: 'c1' } }));
    expect(readStoredPortalAuth()).toBeNull();
  });

  it('round-trips Portal auth used by Advanced → /connect', () => {
    expect(readStoredPortalAuth()).toBeNull();
    writePortalAuth({ token: 'tok', cookie: null, kind: 'session' });
    expect(readStoredPortalAuth()).toEqual({ token: 'tok', cookie: null, kind: 'session' });
  });
});
