import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_PORTAL_URL,
  deleteCompanionAccount,
  establishHubSessionFromPortal,
  listHubDevices,
  persistPortalUrl,
  portalExchangeFailure,
  probeHub,
  readAccountDeletionPreview,
  readHubSignInFailure,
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
        // Portal's app list says nothing about whether the Hub is up.
        status: 'unknown',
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

describe('establishHubSessionFromPortal', () => {
  it('spends the id_token on the Hub and returns its session', async () => {
    httpFetch.mockResolvedValue(json({ sessionId: 'sid-1', redirectPath: '/home' }));

    await expect(establishHubSessionFromPortal('https://hub-a.ci.computer/', 'id.tok')).resolves.toEqual({
      sessionId: 'sid-1',
      redirectPath: '/home',
    });

    const [url, init] = httpFetch.mock.calls[0] ?? [];
    expect(url).toBe('https://hub-a.ci.computer/api/auth/portal/mobile-session');
    expect(init.headers.Authorization).toBe('Bearer id.tok');
  });

  it.each<[string, () => void, Record<string, unknown>]>([
    ['the Hub does not answer', () => httpFetch.mockRejectedValue(new Error('timed out')), { messageKey: 'MOBILE_CONNECT_HUB_SIGNIN_NO_ANSWER' }],
    [
      'the Hub will not take the token',
      () => httpFetch.mockResolvedValue(json({ statusCode: 401, message: 'Portal sign-in could not be used on this Hub' }, { status: 401 })),
      { messageKey: 'MOBILE_CONNECT_HUB_SIGNIN_REFUSED' },
    ],
    [
      'the person is not a member of the Hub organization',
      () => httpFetch.mockResolvedValue(json({ message: 'AUTH_ERROR_NOT_ORG_MEMBER' }, { status: 403 })),
      { messageKey: 'AUTH_ERROR_NOT_ORG_MEMBER' },
    ],
    [
      'the Hub cannot reach Portal to check membership',
      () => httpFetch.mockResolvedValue(json({ message: 'AUTH_ERROR_ORG_CHECK_UNAVAILABLE' }, { status: 503 })),
      { messageKey: 'AUTH_ERROR_ORG_CHECK_UNAVAILABLE' },
    ],
    [
      'Portal no longer accepts the Hub pairing',
      () => httpFetch.mockResolvedValue(json({ message: 'AUTH_ERROR_PORTAL_REJECTED_HUB' }, { status: 503 })),
      { messageKey: 'AUTH_ERROR_PORTAL_REJECTED_HUB' },
    ],
    [
      'the Hub has no phone sign-in',
      () => httpFetch.mockResolvedValue(json({}, { status: 404 })),
      { messageKey: 'MOBILE_CONNECT_HUB_SIGNIN_UNSUPPORTED' },
    ],
    [
      'the Hub fails',
      () => httpFetch.mockResolvedValue(new Response('<html>', { status: 502 })),
      { messageKey: 'MOBILE_CONNECT_HUB_SIGNIN_ERROR', values: { status: 502 } },
    ],
    [
      'the answer holds no session',
      () => httpFetch.mockResolvedValue(new Response('<html>', { status: 200 })),
      { messageKey: 'MOBILE_CONNECT_HUB_SIGNIN_ERROR', values: { status: 200 } },
    ],
  ])('says why when %s', async (_label, arrange, failure) => {
    arrange();
    await expect(establishHubSessionFromPortal('https://hub-a.ci.computer', 'id.tok')).resolves.toEqual({ failure });
  });
});

describe('sign-in failure reasons', () => {
  it('words a Portal exchange failure', () => {
    expect(portalExchangeFailure(new Error('invalid_grant'))).toEqual({ messageKey: 'MOBILE_CONNECT_HUB_SIGNIN_EXPIRED' });
    expect(portalExchangeFailure(new Error('access_denied'))).toEqual({
      messageKey: 'MOBILE_CONNECT_HUB_SIGNIN_NOT_ISSUED',
      values: { reason: 'access_denied' },
    });
    expect(portalExchangeFailure('nope')).toEqual({ messageKey: 'MOBILE_CONNECT_HUB_SIGNIN_NO_TOKEN' });
  });

  it('reads a failure out of router state, and nothing else', () => {
    expect(readHubSignInFailure({ hubSignInFailure: { messageKey: 'K', values: { status: 1 } } })).toEqual({
      messageKey: 'K',
      values: { status: 1 },
    });
    for (const state of [null, undefined, {}, { hubSignInFailure: {} }, { hubSignInFailure: { messageKey: 3 } }]) {
      expect(readHubSignInFailure(state)).toBeNull();
    }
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

describe('account deletion', () => {
  const token = 'access-token';

  it('reads the preview with the access token and names the account email', async () => {
    httpFetch.mockResolvedValue(json({ subjectUserId: 'u1', email: 'owner@example.test', canDelete: true, blockingOrganizations: [], deleted: {} }));

    const preview = await readAccountDeletionPreview(token);

    const [url, init] = httpFetch.mock.calls[0] ?? [];
    expect(url).toBe(`${DEFAULT_PORTAL_URL}/api/users/me/deletion-preview`);
    expect(init.method).toBe('GET');
    expect(init.headers.Authorization).toBe(`Bearer ${token}`);
    expect(preview).toEqual({ email: 'owner@example.test', blockingOrganizations: [] });
  });

  it('lists the organizations that must change hands before deletion', async () => {
    httpFetch.mockResolvedValue(
      json({ email: 'owner@example.test', canDelete: false, blockingOrganizations: [{ id: 'org-1', name: 'Acme', extra: true }] }),
    );

    await expect(readAccountDeletionPreview(token)).resolves.toEqual({
      email: 'owner@example.test',
      blockingOrganizations: [{ id: 'org-1', name: 'Acme' }],
    });
  });

  it('reports a refused preview with its status and code', async () => {
    httpFetch.mockResolvedValue(json({ error: 'Unauthorized', code: 'UNAUTHORIZED' }, { status: 401 }));

    await expect(readAccountDeletionPreview(token)).rejects.toMatchObject({
      name: 'AccountDeletionError',
      status: 401,
      code: 'UNAUTHORIZED',
    });
  });

  it('reports a preview that got no answer with a null status', async () => {
    httpFetch.mockRejectedValue(new TypeError('network down'));

    await expect(readAccountDeletionPreview(token)).rejects.toMatchObject({ status: null, code: null });
  });

  it('posts the confirmation email with the access token and resolves on success', async () => {
    httpFetch.mockResolvedValue(json({ success: true, alreadyDeleted: false, deleted: {}, revocationOk: true }));

    await expect(deleteCompanionAccount(token, 'owner@example.test')).resolves.toBeUndefined();

    const [url, init] = httpFetch.mock.calls[0] ?? [];
    expect(url).toBe(`${DEFAULT_PORTAL_URL}/api/users/me`);
    expect(init.method).toBe('DELETE');
    expect(init.headers.Authorization).toBe(`Bearer ${token}`);
    expect(JSON.parse(init.body)).toEqual({ confirmEmail: 'owner@example.test' });
  });

  it('reports the organizations that block deletion (409)', async () => {
    httpFetch.mockResolvedValue(
      json(
        {
          error: 'Transfer ownership or delete these organizations first.',
          code: 'TRANSFER_OWNERSHIP_REQUIRED',
          blockingOrganizations: [{ id: 'org-1', name: 'Acme' }],
        },
        { status: 409 },
      ),
    );

    await expect(deleteCompanionAccount(token, 'owner@example.test')).rejects.toMatchObject({
      status: 409,
      code: 'TRANSFER_OWNERSHIP_REQUIRED',
      blockingOrganizations: [{ id: 'org-1', name: 'Acme' }],
    });
  });

  it('reports a mismatched confirmation (400) and a server failure (500) with their statuses', async () => {
    httpFetch.mockResolvedValueOnce(
      json({ error: 'Type the email address on this account to confirm deletion.', code: 'CONFIRMATION_MISMATCH' }, { status: 400 }),
    );
    await expect(deleteCompanionAccount(token, 'other@example.test')).rejects.toMatchObject({ status: 400, code: 'CONFIRMATION_MISMATCH' });

    httpFetch.mockResolvedValueOnce(json({ error: 'Failed to delete account' }, { status: 500 }));
    await expect(deleteCompanionAccount(token, 'owner@example.test')).rejects.toMatchObject({ status: 500, code: null });
  });

  it('reports a delete that got no answer with a null status', async () => {
    httpFetch.mockRejectedValue(new TypeError('network down'));

    await expect(deleteCompanionAccount(token, 'owner@example.test')).rejects.toMatchObject({ status: null });
  });
});
