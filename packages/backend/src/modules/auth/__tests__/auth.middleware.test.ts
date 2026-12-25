import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ServiceUnavailableException } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { ApiKeyService } from '@/modules/api-keys/api-key.service';
import { AuthMiddleware, sessionIdsFromRequest } from '../auth.middleware';
import { SessionManager } from '../session.manager';
import { mintSessionToken } from '../session-token';
import type { Request } from 'express';
import jsonwebtoken from 'jsonwebtoken';

/** The secret every config mock below answers for `jwtSecret`, so a session token opens. */
const JWT_SECRET = 'jwt-secret';
const tokenFor = (sessionId: string) => mintSessionToken(sessionId, JWT_SECRET);
/** How the Hub page presents a session: the signed token in `X-CI-Hub-Session`, and no cookie needed. */
const sessionRequest = (sessionId: string) =>
  ({ cookies: {}, headers: {}, query: {}, get: (name: string) => (name === 'x-ci-hub-session' ? tokenFor(sessionId) : undefined) }) as never;
const configAnswering =
  (values: Record<string, string> = {}) =>
  (key: string) =>
    ({ jwtSecret: JWT_SECRET, ...values })[key];

/** A Hub that holds a registration, the only kind on which the Portal device key is accepted. */
const registered = { holdsRegistration: async () => true } as never;

describe('AuthMiddleware transient DB handling', () => {
  const sessionManager = {
    resolveSessionUserId: vi.fn(),
    getSessionExpiresAt: vi.fn(),
    noteUse: vi.fn(),
    touchSession: vi.fn(),
    destroyAllSessionsByUserId: vi.fn(),
  };
  const config = {
    get: vi.fn(),
  };
  const userRepository = {
    getUserDtoById: vi.fn(),
    getFirstOperator: vi.fn(),
  };
  const sessionUserCache = {
    get: vi.fn().mockReturnValue(undefined),
    beginRead: vi.fn().mockReturnValue({ epoch: 0, version: 0 }),
    set: vi.fn(),
    invalidate: vi.fn(),
  };

  let middleware: AuthMiddleware;

  beforeEach(() => {
    vi.clearAllMocks();
    sessionUserCache.get.mockReturnValue(undefined);
    config.get.mockImplementation(configAnswering());
    middleware = new AuthMiddleware(sessionManager as never, config as never, userRepository as never, sessionUserCache as never);
  });

  it('retries EAI_AGAIN on session user lookup then succeeds', async () => {
    const transient = Object.assign(new Error('getaddrinfo EAI_AGAIN ci-hub-db'), { code: 'EAI_AGAIN' });
    sessionManager.resolveSessionUserId.mockReturnValue(1);
    sessionManager.getSessionExpiresAt.mockReturnValue(null);
    userRepository.getUserDtoById.mockRejectedValueOnce(transient).mockResolvedValueOnce({ id: 1, username: 'op' });

    const req = sessionRequest('sess');
    const next = vi.fn();

    await middleware.use(req, {} as never, next);

    expect(userRepository.getUserDtoById).toHaveBeenCalledTimes(2);
    expect((req as { user?: { id: number } }).user).toEqual({ id: 1, username: 'op' });
    expect(next).toHaveBeenCalledOnce();
  });

  it('answers 503 when session user lookup stays unreachable', async () => {
    const transient = Object.assign(new Error('getaddrinfo EAI_AGAIN ci-hub-db'), { code: 'EAI_AGAIN' });
    sessionManager.resolveSessionUserId.mockReturnValue(1);
    sessionManager.getSessionExpiresAt.mockReturnValue(null);
    userRepository.getUserDtoById.mockRejectedValue(transient);

    const req = sessionRequest('sess');

    await expect(middleware.use(req, {} as never, vi.fn())).rejects.toBeInstanceOf(ServiceUnavailableException);
    expect(userRepository.getUserDtoById).toHaveBeenCalledTimes(3);
  });

  it('continues unauthenticated when session user lookup fails with a non-transient error', async () => {
    sessionManager.resolveSessionUserId.mockReturnValue(1);
    sessionManager.getSessionExpiresAt.mockReturnValue(null);
    userRepository.getUserDtoById.mockRejectedValue(new Error('Failed query: select id from user'));

    const req = sessionRequest('sess');
    const next = vi.fn();

    await middleware.use(req, {} as never, next);

    expect(next).toHaveBeenCalledOnce();
    expect((req as { user?: unknown }).user).toBeUndefined();
  });

  it('refuses a revoked operator even when the session id is still live', async () => {
    sessionManager.resolveSessionUserId.mockReturnValue(3);
    sessionManager.getSessionExpiresAt.mockReturnValue(null);
    userRepository.getUserDtoById.mockResolvedValue({ id: 3, username: 'gone@example.com', accessStatus: 'revoked' });
    sessionManager.destroyAllSessionsByUserId.mockResolvedValue(undefined as never);

    const req = sessionRequest('sess');
    const next = vi.fn();

    await middleware.use(req, {} as never, next);

    expect(sessionManager.destroyAllSessionsByUserId).toHaveBeenCalledWith(3);
    expect((req as { user?: unknown }).user).toBeUndefined();
    expect(next).toHaveBeenCalledOnce();
  });
});

describe('sessionIdsFromRequest', () => {
  const request = ({ cookie, header, query, path = '/api/apps' }: { cookie?: string; header?: string; query?: string; path?: string }) =>
    ({
      originalUrl: path,
      cookies: cookie ? { 'ci-hub-sid': cookie } : {},
      query: query ? { session_id: query } : {},
      get: (name: string) => (name === 'x-ci-hub-session' ? header : undefined),
    }) as unknown as Request;

  it('opens the signed token in the header', () => {
    expect(sessionIdsFromRequest(request({ header: tokenFor('header-sess') }), JWT_SECRET)).toEqual(['header-sess']);
  });

  /*
   * The 2026-11-17 audit: browsers send a host's cookies to every PORT on it, so an app the operator
   * opened at `<hub host>:<its port>` received `ci-hub-sid` and replayed it as an operator session.
   */
  it('never reads the session cookie', () => {
    expect(sessionIdsFromRequest(request({ cookie: 'cookie-sess' }), JWT_SECRET)).toEqual([]);
    expect(sessionIdsFromRequest(request({ cookie: tokenFor('cookie-sess') }), JWT_SECRET)).toEqual([]);
  });

  it('refuses a bare session id, a forged signature, and a token signed with another secret', () => {
    expect(sessionIdsFromRequest(request({ header: 'header-sess' }), JWT_SECRET)).toEqual([]);
    expect(sessionIdsFromRequest(request({ header: 'header-sess.AAAA' }), JWT_SECRET)).toEqual([]);
    expect(sessionIdsFromRequest(request({ header: mintSessionToken('header-sess', 'another-hub') }), JWT_SECRET)).toEqual([]);
    expect(sessionIdsFromRequest(request({ header: tokenFor('header-sess') }), undefined)).toEqual([]);
  });

  it('reads `?session_id=` on a live-update stream only, and only as a token', () => {
    expect(sessionIdsFromRequest(request({ query: tokenFor('sse-sess'), path: '/api/sse/app?session_id=x' }), JWT_SECRET)).toEqual(['sse-sess']);
    expect(sessionIdsFromRequest(request({ query: 'sse-sess', path: '/api/sse/app' }), JWT_SECRET)).toEqual([]);
    expect(sessionIdsFromRequest(request({ query: tokenFor('sse-sess'), path: '/api/apps' }), JWT_SECRET)).toEqual([]);
  });
});

describe('AuthMiddleware session fallback', () => {
  const sessionManager = {
    resolveSessionUserId: vi.fn(),
    getSessionExpiresAt: vi.fn(),
    noteUse: vi.fn(),
    touchSession: vi.fn(),
    destroyAllSessionsByUserId: vi.fn(),
  };
  const config = {
    get: vi.fn(),
  };
  const userRepository = {
    getUserDtoById: vi.fn(),
    getFirstOperator: vi.fn(),
  };
  const sessionUserCache = {
    get: vi.fn().mockReturnValue(undefined),
    beginRead: vi.fn().mockReturnValue({ epoch: 0, version: 0 }),
    set: vi.fn(),
    invalidate: vi.fn(),
  };

  let middleware: AuthMiddleware;

  beforeEach(() => {
    vi.clearAllMocks();
    sessionUserCache.get.mockReturnValue(undefined);
    middleware = new AuthMiddleware(
      sessionManager as never,
      config as never,
      userRepository as never,
      sessionUserCache as never,
      undefined,
      registered,
    );
    config.get.mockImplementation(configAnswering());
    sessionManager.getSessionExpiresAt.mockReturnValue(null);
  });

  it('serves session user from cache without hitting the DB', async () => {
    sessionManager.resolveSessionUserId.mockReturnValue(7);
    sessionUserCache.get.mockReturnValue({ id: 7, username: 'cached' });

    const req = sessionRequest('sess');
    const next = vi.fn();

    await middleware.use(req, {} as never, next);

    expect(userRepository.getUserDtoById).not.toHaveBeenCalled();
    expect((req as { user?: { id: number } }).user).toEqual({ id: 7, username: 'cached' });
    expect((req as { hubPrincipal?: string }).hubPrincipal).toBe('session');
    expect(next).toHaveBeenCalledOnce();
  });

  it('authenticates nobody from a live session id in the cookie', async () => {
    sessionManager.resolveSessionUserId.mockReturnValue(2);
    userRepository.getUserDtoById.mockResolvedValue({ id: 2, username: 'op' });

    const req = { cookies: { 'ci-hub-sid': 'live-sess' }, headers: {}, query: {}, get: () => undefined } as unknown as Request;
    const next = vi.fn();

    await middleware.use(req, {} as never, next);

    expect(req.user).toBeUndefined();
    expect(req.hubSessionId).toBeUndefined();
    expect(sessionManager.resolveSessionUserId).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalledOnce();
  });

  it('authenticates from the X-CI-Hub-Session token whatever the cookie says', async () => {
    sessionManager.resolveSessionUserId.mockImplementation((id: string) => (id === 'live-sess' ? 2 : null));
    userRepository.getUserDtoById.mockResolvedValue({ id: 2, username: 'op' });

    const req = {
      cookies: { 'ci-hub-sid': 'stale-sess' },
      headers: {},
      query: {},
      get: (name: string) => (name === 'x-ci-hub-session' ? tokenFor('live-sess') : undefined),
    } as unknown as Request;
    const next = vi.fn();

    await middleware.use(req, {} as never, next);

    expect(req.user).toEqual({ id: 2, username: 'op' });
    expect(req.hubSessionId).toBe('live-sess');
    expect(req.hubPrincipal).toBe('session');
    expect(next).toHaveBeenCalledOnce();
  });

  it('falls through to the Hub API key when a stale cookie is the only session id', async () => {
    sessionManager.resolveSessionUserId.mockReturnValue(null);
    config.get.mockImplementation(configAnswering({ ciHubApiKey: 'hub-api-key' }));
    userRepository.getFirstOperator.mockResolvedValue({ id: 1, username: 'op' });

    const req = {
      cookies: { 'ci-hub-sid': 'stale-sess' },
      headers: { authorization: 'Bearer hub-api-key' },
      query: {},
      get: () => undefined,
    } as unknown as Request;
    const next = vi.fn();

    await middleware.use(req, {} as never, next);

    expect(req.user).toEqual({ id: 1, username: 'op' });
    expect(req.hubPrincipal).toBe('portal-device');
    expect(next).toHaveBeenCalledOnce();
  });

  /*
   * `hubPrincipal` is what exempts a caller from the org-grant gate, and an
   * unnamed principal is refused there. An arm that stops naming itself would
   * therefore 403 every Portal push and every `cihub` install, so each arm is
   * pinned here rather than only in the gate's own unit tests, which build their
   * requests by hand.
   */
  it('names the CLI principal for a `sub: cli` JWT', async () => {
    sessionManager.resolveSessionUserId.mockReturnValue(null);
    const token = jsonwebtoken.sign({ sub: 'cli' }, 'jwt-secret');
    config.get.mockImplementation((key: string) => (key === 'jwtSecret' ? 'jwt-secret' : undefined));
    userRepository.getFirstOperator.mockResolvedValue({ id: 1, username: 'op' });

    const req = {
      cookies: {},
      headers: { authorization: `Bearer ${token}` },
      query: {},
      get: () => undefined,
    } as unknown as Request;
    const next = vi.fn();

    await middleware.use(req, {} as never, next);

    expect(req.user).toEqual({ id: 1, username: 'op' });
    expect(req.hubPrincipal).toBe('cli');
    expect(next).toHaveBeenCalledOnce();
  });

  it('names no principal for a JWT that is not the CLI', async () => {
    sessionManager.resolveSessionUserId.mockReturnValue(null);
    const token = jsonwebtoken.sign({ sub: 'someone-else' }, 'jwt-secret');
    config.get.mockImplementation((key: string) => (key === 'jwtSecret' ? 'jwt-secret' : undefined));

    const req = {
      cookies: {},
      headers: { authorization: `Bearer ${token}` },
      query: {},
      get: () => undefined,
    } as unknown as Request;
    const next = vi.fn();

    await middleware.use(req, {} as never, next);

    expect(req.user).toBeUndefined();
    expect(req.hubPrincipal).toBeUndefined();
    expect(next).toHaveBeenCalledOnce();
  });

  /**
   * The comparison moved to `timingSafeEqual`, which throws on a length mismatch rather than
   * returning false — so a wrong key of a DIFFERENT length is the case that would surface a
   * careless port of this branch as a 500 instead of an anonymous request.
   */
  it.each([
    ['a wrong key of the same length', 'hub-api-keX'],
    ['a wrong key that is shorter', 'hub-api'],
    ['a wrong key that is longer', 'hub-api-key-with-more'],
    ['an empty-ish bearer', ' '],
  ])('does not authenticate with %s', async (_label, presented) => {
    sessionManager.resolveSessionUserId.mockReturnValue(null);
    config.get.mockImplementation((key: string) => (key === 'ciHubApiKey' ? 'hub-api-key' : undefined));
    userRepository.getFirstOperator.mockResolvedValue({ id: 1, username: 'op' });

    const req = {
      cookies: {},
      headers: { authorization: `Bearer ${presented}` },
      query: {},
      get: () => undefined,
    } as unknown as Request;
    const next = vi.fn();

    await middleware.use(req, {} as never, next);

    expect(req.user).toBeUndefined();
    expect(userRepository.getFirstOperator).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalledOnce();
  });
});

/**
 * The hole that cost the Hub Pool fleet a week.
 *
 * A Hub registered with `cihub register` holds a valid device key and — until somebody signs in
 * through Portal in a browser — has ZERO rows in `user`. Both host-local arms assigned
 * `getFirstOperator()` to `req.user` without checking it, so on those Hubs `req.user` was
 * `undefined` and `AuthGuard` answered "you must be logged in" to a correct key. Twelve of sixteen
 * nodes were in that state, and every one of them was diagnosed as a key problem.
 *
 * What is pinned here is the behaviour that was missing, not the wording: a valid host-local
 * credential on an operator-less Hub must never leave an undefined principal behind, and must be
 * distinguishable from an anonymous caller.
 */
describe('AuthMiddleware on a Hub with no operator', () => {
  const sessionManager = {
    resolveSessionUserId: vi.fn(),
    getSessionExpiresAt: vi.fn(),
    touchSession: vi.fn(),
    destroyAllSessionsByUserId: vi.fn(),
  };
  const config = { get: vi.fn() };
  const userRepository = {
    getUserDtoById: vi.fn(),
    getFirstOperator: vi.fn(),
  };
  const sessionUserCache = {
    get: vi.fn().mockReturnValue(undefined),
    beginRead: vi.fn().mockReturnValue({ epoch: 0, version: 0 }),
    set: vi.fn(),
    invalidate: vi.fn(),
  };

  let middleware: AuthMiddleware;

  const bearerRequest = (token: string) =>
    ({
      cookies: {},
      headers: { authorization: `Bearer ${token}` },
      query: {},
      get: () => undefined,
    }) as unknown as Request;

  beforeEach(() => {
    vi.clearAllMocks();
    sessionUserCache.get.mockReturnValue(undefined);
    sessionManager.resolveSessionUserId.mockReturnValue(null);
    sessionManager.getSessionExpiresAt.mockReturnValue(null);
    middleware = new AuthMiddleware(
      sessionManager as never,
      config as never,
      userRepository as never,
      sessionUserCache as never,
      undefined,
      registered,
    );
  });

  it.each([
    ['no operator row at all', null],
    ['a repository that answers undefined', undefined],
  ])('does not install a principal for a valid device key when there is %s', async (_label, operator) => {
    config.get.mockImplementation((key: string) => (key === 'ciHubApiKey' ? 'hub-api-key' : undefined));
    userRepository.getFirstOperator.mockResolvedValue(operator);

    const req = bearerRequest('hub-api-key');
    const next = vi.fn();

    await middleware.use(req, {} as never, next);

    expect(req.user).toBeUndefined();
    expect(req.hubUnclaimed).toBe(true);
    // The arm still names itself: "we could not tell who you are" and "this Hub has nobody to be"
    // are different answers, and only the second one has a fix.
    expect(req.hubPrincipal).toBe('portal-device');
    expect(next).toHaveBeenCalledOnce();
  });

  it('leaves the CLI JWT arm in the same honest state', async () => {
    // Same hole, same fix: the JWT is signed with `jwtSecret`, which lives in the same state file
    // as the device key, so it reaches an empty `user` table exactly as often.
    const token = jsonwebtoken.sign({ sub: 'cli' }, 'jwt-secret');
    config.get.mockImplementation((key: string) => (key === 'jwtSecret' ? 'jwt-secret' : undefined));
    userRepository.getFirstOperator.mockResolvedValue(null);

    const req = bearerRequest(token);
    const next = vi.fn();

    await middleware.use(req, {} as never, next);

    expect(req.user).toBeUndefined();
    expect(req.hubUnclaimed).toBe(true);
    expect(req.hubPrincipal).toBe('cli');
    expect(next).toHaveBeenCalledOnce();
  });

  it('marks nothing unclaimed once the Hub has an operator', async () => {
    config.get.mockImplementation((key: string) => (key === 'ciHubApiKey' ? 'hub-api-key' : undefined));
    userRepository.getFirstOperator.mockResolvedValue({ id: 1, username: 'op@example.com' });

    const req = bearerRequest('hub-api-key');
    const next = vi.fn();

    await middleware.use(req, {} as never, next);

    expect(req.user).toEqual({ id: 1, username: 'op@example.com' });
    expect(req.hubUnclaimed).toBeUndefined();
    expect(req.hubPrincipal).toBe('portal-device');
  });

  it('never reports an anonymous caller as merely unclaimed', async () => {
    // No bearer at all: the Hub's own state is not the reason this request has no user, and saying
    // otherwise would hand a stranger a "run cihub claim" hint about an appliance they cannot touch.
    config.get.mockImplementation((key: string) => (key === 'ciHubApiKey' ? 'hub-api-key' : undefined));

    const req = { cookies: {}, headers: {}, query: {}, get: () => undefined } as unknown as Request;
    const next = vi.fn();

    await middleware.use(req, {} as never, next);

    expect(req.hubUnclaimed).toBeUndefined();
    expect(req.hubPrincipal).toBeUndefined();
    expect(next).toHaveBeenCalledOnce();
  });
});

/**
 * Edge SSO plants an app-scoped session on app hosts, and Traefik copies that cookie to every app
 * served there. However it is presented, it must authenticate nothing on the Hub API. Driven with a
 * real SessionManager, so what refuses it is the key space itself rather than a mock's answer.
 */
describe('AuthMiddleware and app sessions', () => {
  const config = { get: vi.fn() };
  const userRepository = { getUserDtoById: vi.fn(), getFirstOperator: vi.fn() };
  const sessionUserCache = {
    get: vi.fn().mockReturnValue(undefined),
    beginRead: vi.fn().mockReturnValue({ epoch: 0, version: 0 }),
    set: vi.fn(),
    invalidate: vi.fn(),
  };

  function memoryCache() {
    const store = new Map<string, string>();
    return {
      get: (key: string) => store.get(key),
      set: (key: string, value: string) => void store.set(key, value),
      del: (key: string) => void store.delete(key),
      getExpirationAt: (key: string) => (store.has(key) ? Date.now() + 60 * 60 * 1000 : null),
      getByPrefix: (prefix: string) => [...store.entries()].filter(([key]) => key.startsWith(prefix)).map(([key, val]) => ({ key, val })),
    };
  }

  const requestWith = ({ cookies = {}, header, query = {} }: { cookies?: Record<string, string>; header?: string; query?: Record<string, string> }) =>
    ({
      originalUrl: '/api/sse/app',
      cookies,
      headers: {},
      query,
      get: (name: string) => (name === 'x-ci-hub-session' ? header : undefined),
    }) as unknown as Request;

  let middleware: AuthMiddleware;
  let parentSessionId: string;
  let appSessionId: string;

  beforeEach(async () => {
    vi.clearAllMocks();
    sessionUserCache.get.mockReturnValue(undefined);
    userRepository.getUserDtoById.mockResolvedValue({ id: 7, username: 'op@example.com' });
    const sessionManager = new SessionManager(memoryCache() as never);
    config.get.mockImplementation(configAnswering());
    middleware = new AuthMiddleware(sessionManager, config as never, userRepository as never, sessionUserCache as never);
    parentSessionId = await sessionManager.createSession(7);
    appSessionId = (await sessionManager.createAppSession(7, parentSessionId, 'importer:ci-marketplace' as never)) as string;
  });

  it.each([
    ['the Hub session cookie', (id: string) => requestWith({ cookies: { 'ci-hub-sid': id } })],
    ['the X-CI-Hub-Session header', (id: string) => requestWith({ header: id })],
    ['a signed X-CI-Hub-Session token', (id: string) => requestWith({ header: tokenFor(id) })],
    ['the session_id query parameter', (id: string) => requestWith({ query: { session_id: id } })],
    ['a signed session_id token', (id: string) => requestWith({ query: { session_id: tokenFor(id) } })],
    ['its own app-session cookie', (id: string) => requestWith({ cookies: { 'ci-hub-app-sid': id } })],
  ])('does not accept an app-session id presented in %s', async (_label, build) => {
    const req = build(appSessionId);
    const next = vi.fn();

    await middleware.use(req, {} as never, next);

    expect(req.user).toBeUndefined();
    expect(req.hubSessionId).toBeUndefined();
    expect(req.hubPrincipal).toBeUndefined();
    expect(userRepository.getUserDtoById).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalledOnce();
  });

  it('still accepts the Hub session the app session was derived from', async () => {
    // The control for the refusals above: this harness does authenticate a real session id.
    const req = requestWith({ header: tokenFor(parentSessionId) });

    await middleware.use(req, {} as never, vi.fn());

    expect(req.user).toEqual({ id: 7, username: 'op@example.com' });
    expect(req.hubPrincipal).toBe('session');
  });
});

/**
 * The `qa:read` arm. What is pinned is that it names a principal and installs NO user — every guard
 * that asks "is there an operator here" must keep saying no — and that it costs no key-store lookup
 * for anything that was never going to be such a key. A real `ApiKeyService` over an in-memory table,
 * so the scope check is the service's own and not a mock's answer.
 */
describe('AuthMiddleware and qa:read API keys', () => {
  const QA_KEY = 'a'.repeat(64);
  const MCP_KEY = 'b'.repeat(64);
  const INFERENCE_KEY = 'c'.repeat(64);

  const sessionManager = {
    resolveSessionUserId: vi.fn(),
    getSessionExpiresAt: vi.fn(),
    touchSession: vi.fn(),
    destroyAllSessionsByUserId: vi.fn(),
  };
  const config = { get: vi.fn() };
  const userRepository = { getUserDtoById: vi.fn(), getFirstOperator: vi.fn() };
  const sessionUserCache = { get: vi.fn(), beginRead: vi.fn(), set: vi.fn(), invalidate: vi.fn() };

  const sha256 = (raw: string) => createHash('sha256').update(raw).digest('hex');
  const rows = new Map([
    [sha256(QA_KEY), { id: 1, name: 'fleet-qa', scopes: ['qa:read'], capability: 'read', managed: false, ownerAppUrn: null, expiresAt: null }],
    [sha256(MCP_KEY), { id: 2, name: 'laptop', scopes: ['mcp'], capability: 'write', managed: false, ownerAppUrn: null, expiresAt: null }],
    [
      sha256(INFERENCE_KEY),
      { id: 3, name: 'laptop-zed', scopes: ['inference'], capability: 'read', managed: false, ownerAppUrn: null, expiresAt: null },
    ],
  ]);
  const repo = { findByHash: vi.fn(), touchLastUsed: vi.fn() };

  let middleware: AuthMiddleware;

  const bearer = (token: string, originalUrl = '/api/inference/pool/routing-log', method = 'GET') =>
    ({
      cookies: {},
      headers: { authorization: `Bearer ${token}` },
      query: {},
      get: () => undefined,
      method,
      originalUrl,
      url: originalUrl,
    }) as unknown as Request;

  beforeEach(() => {
    vi.clearAllMocks();
    sessionManager.resolveSessionUserId.mockReturnValue(null);
    sessionManager.getSessionExpiresAt.mockReturnValue(null);
    config.get.mockImplementation((key: string) => (key === 'jwtSecret' ? 'jwt-secret' : undefined));
    repo.findByHash.mockImplementation(async (hash: string) => rows.get(hash));
    repo.touchLastUsed.mockResolvedValue(undefined);
    const apiKeys = new ApiKeyService(repo as never, { warn: vi.fn(), info: vi.fn() } as never);
    middleware = new AuthMiddleware(
      sessionManager as never,
      config as never,
      userRepository as never,
      sessionUserCache as never,
      apiKeys,
      registered,
    );
  });

  it('names a qa:read key as its own principal and installs no user', async () => {
    const req = bearer(QA_KEY);
    const next = vi.fn();

    await middleware.use(req, {} as never, next);

    expect(req.hubPrincipal).toBe('qa-read');
    expect(req.user).toBeUndefined();
    expect(req.hubUnclaimed).toBeUndefined();
    expect(next).toHaveBeenCalledOnce();
  });

  it('leaves an mcp key unauthenticated on the REST surface, exactly as before', async () => {
    const req = bearer(MCP_KEY);

    await middleware.use(req, {} as never, vi.fn());

    expect(req.hubPrincipal).toBeUndefined();
    expect(req.user).toBeUndefined();
  });

  /**
   * An inference key is stored as `read`, the same capability a qa:read key carries, and it reaches
   * this arm on every GET an editor makes from outside the appliance (`InferenceAccessGuard` runs
   * after the middleware). Scope, not capability, is what keeps it from becoming the `qa-read`
   * principal: a leaked editor credential must open GPU time and nothing else.
   */
  it('leaves an inference key unauthenticated on the REST surface — read-only is not the same as qa-read', async () => {
    const req = bearer(INFERENCE_KEY);

    await middleware.use(req, {} as never, vi.fn());

    expect(req.hubPrincipal).toBeUndefined();
    expect(req.user).toBeUndefined();
  });

  it('never looks up a token that is not shaped like a Hub key', async () => {
    await middleware.use(bearer('not-a-hub-key'), {} as never, vi.fn());
    await middleware.use(bearer(jsonwebtoken.sign({ sub: 'someone-else' }, 'other-secret')), {} as never, vi.fn());

    expect(repo.findByHash).not.toHaveBeenCalled();
  });

  /**
   * A pool peer still on the bearer path sends a 64-hex token on every `POST /local/*` forward, and an
   * app callback sends its managed key. Looking those up bought a SELECT per forward — and, while the
   * database was down, 550 ms of retries and two warn lines per request — for a principal that no
   * write route admits.
   */
  it.each([
    ['a peer forward', '/api/inference/pool/local/v1/chat/completions', 'POST'],
    ['an app callback', '/api/memory-connect/apps/x/skip', 'POST'],
  ])('never looks a key up on a write (%s), where it could not be admitted anyway', async (_label, url, method) => {
    const req = bearer(QA_KEY, url, method);

    await middleware.use(req, {} as never, vi.fn());

    expect(repo.findByHash).not.toHaveBeenCalled();
    expect(req.hubPrincipal).toBeUndefined();
  });

  it('looks a key up on a HEAD, which Express serves from the GET handler', async () => {
    const req = bearer(QA_KEY, '/api/inference/pool/status', 'HEAD');

    await middleware.use(req, {} as never, vi.fn());

    expect(req.hubPrincipal).toBe('qa-read');
  });

  it('skips /api/mcp, whose own guard already looks every key up', async () => {
    const req = bearer(QA_KEY, '/api/mcp?session=1');

    await middleware.use(req, {} as never, vi.fn());

    expect(repo.findByHash).not.toHaveBeenCalled();
    expect(req.hubPrincipal).toBeUndefined();
  });

  it('lets the device key and the CLI JWT answer first, without a key-store lookup', async () => {
    config.get.mockImplementation((key: string) => (key === 'ciHubApiKey' ? QA_KEY : key === 'jwtSecret' ? 'jwt-secret' : undefined));
    userRepository.getFirstOperator.mockResolvedValue({ id: 1, username: 'op@example.com' });

    const device = bearer(QA_KEY);
    await middleware.use(device, {} as never, vi.fn());
    const cli = bearer(jsonwebtoken.sign({ sub: 'cli' }, 'jwt-secret'));
    await middleware.use(cli, {} as never, vi.fn());

    expect(device.hubPrincipal).toBe('portal-device');
    expect(cli.hubPrincipal).toBe('cli');
    expect(repo.findByHash).not.toHaveBeenCalled();
  });

  it('leaves the request unauthenticated, not failed, when the key store cannot answer', async () => {
    repo.findByHash.mockRejectedValue(new Error('relation "api_key" does not exist'));
    const req = bearer(QA_KEY);
    const next = vi.fn();

    await middleware.use(req, {} as never, next);

    expect(req.hubPrincipal).toBeUndefined();
    expect(next).toHaveBeenCalledOnce();
  });
});

describe("AuthMiddleware and Companion Portal's push key", () => {
  const PUSH_KEY = `abcdef01${'c'.repeat(56)}`;
  const OTHER_KEY = `abcdef01${'d'.repeat(56)}`; // same fingerprint, not the key
  const LOCAL_KEY = 'e'.repeat(64);
  const DEVICE_KEY = 'portal-issued-device-key';
  const sessionManager = { resolveSessionUserId: vi.fn(), getSessionExpiresAt: vi.fn(), touchSession: vi.fn(), destroyAllSessionsByUserId: vi.fn() };
  const settings: Record<string, string | undefined> = {};
  const config = { get: vi.fn((key: string) => settings[key]) };
  const userRepository = { getUserDtoById: vi.fn(), getFirstOperator: vi.fn() };
  const sessionUserCache = { get: vi.fn(), beginRead: vi.fn(), set: vi.fn(), invalidate: vi.fn() };
  const sha256 = (raw: string) => createHash('sha256').update(raw).digest('hex');
  const rows = new Map([
    [
      sha256(PUSH_KEY),
      { id: 7, name: 'Companion Portal (push)', scopes: ['portal'], capability: 'write', managed: false, ownerAppUrn: null, expiresAt: null },
    ],
  ]);
  const repo = { findByHash: vi.fn(), touchLastUsed: vi.fn() };
  const registration = { holdsRegistration: vi.fn() };
  let middleware: AuthMiddleware;
  const bearer = (token: string, method = 'POST', originalUrl = '/api/app-lifecycle/x:ci-marketplace/install') =>
    ({
      cookies: {},
      headers: { authorization: `Bearer ${token}` },
      query: {},
      get: () => undefined,
      method,
      originalUrl,
      url: originalUrl,
    }) as unknown as Request;

  beforeEach(() => {
    vi.clearAllMocks();
    for (const key of Object.keys(settings)) delete settings[key];
    settings.jwtSecret = 'jwt-secret';
    settings.ciHubApiKey = DEVICE_KEY;
    settings.hubLocalKey = LOCAL_KEY;
    settings.portalPushKeyPrefix = 'abcdef01';
    sessionManager.resolveSessionUserId.mockReturnValue(null);
    sessionManager.getSessionExpiresAt.mockReturnValue(null);
    userRepository.getFirstOperator.mockResolvedValue({ id: 1, username: 'op' });
    repo.findByHash.mockImplementation(async (hash: string) => rows.get(hash));
    repo.touchLastUsed.mockResolvedValue(undefined);
    registration.holdsRegistration.mockResolvedValue(true);
    const apiKeys = new ApiKeyService(repo as never, { warn: vi.fn(), info: vi.fn() } as never);
    middleware = new AuthMiddleware(
      sessionManager as never,
      config as never,
      userRepository as never,
      sessionUserCache as never,
      apiKeys,
      registration as never,
    );
  });

  it('admits the push key as portal-device, on a write, from the hashed row', async () => {
    const req = bearer(PUSH_KEY);
    await middleware.use(req, {} as never, vi.fn());
    expect(req.hubPrincipal).toBe('portal-device');
    expect(req.user).toEqual({ id: 1, username: 'op' });
    expect(repo.findByHash).toHaveBeenCalledTimes(1);
  });

  it('costs no key-store lookup for a 64-hex bearer that does not carry the fingerprint', async () => {
    const req = bearer('f'.repeat(64));
    await middleware.use(req, {} as never, vi.fn());
    expect(repo.findByHash).not.toHaveBeenCalled();
    expect(req.hubPrincipal).toBeUndefined();
  });

  it('refuses a token with the right fingerprint and the wrong secret', async () => {
    const req = bearer(OTHER_KEY);
    await middleware.use(req, {} as never, vi.fn());
    expect(req.hubPrincipal).toBeUndefined();
  });

  it('admits the host-local key as host-local, never as portal-device', async () => {
    const req = bearer(LOCAL_KEY, 'GET', '/api/auth/hub/claim');
    await middleware.use(req, {} as never, vi.fn());
    expect(req.hubPrincipal).toBe('host-local');
    expect(req.user).toEqual({ id: 1, username: 'op' });
  });

  it('still admits the Portal device key as portal-device while Portal has not confirmed the push key', async () => {
    // The transitional contract: a Portal that predates the exchange keeps pushing with the device key.
    const req = bearer(DEVICE_KEY);
    await middleware.use(req, {} as never, vi.fn());
    expect(req.hubPrincipal).toBe('portal-device');
  });

  it('SECURITY: refuses the Portal device key once Portal holds the push key', async () => {
    // The device key is also in first-party Memory\'s container; from here it is not a Hub credential.
    settings.portalPushKeyDeliveredAt = '2026-09-25T12:00:00.000Z';
    const req = bearer(DEVICE_KEY);
    await middleware.use(req, {} as never, vi.fn());
    expect(req.hubPrincipal).toBeUndefined();
    expect(req.user).toBeUndefined();
  });

  it('SECURITY: refuses the Portal device key on a Hub that holds no registration', async () => {
    // A registration reset keeps the key for the next pairing and forgets the delivery above.
    registration.holdsRegistration.mockResolvedValue(false);
    const req = bearer(DEVICE_KEY);
    await middleware.use(req, {} as never, vi.fn());
    expect(req.hubPrincipal).toBeUndefined();
    expect(req.user).toBeUndefined();
  });

  it('refuses the Portal device key when nothing can say whether the Hub holds a registration', async () => {
    const apiKeys = new ApiKeyService(repo as never, { warn: vi.fn(), info: vi.fn() } as never);
    const withoutRegistration = new AuthMiddleware(
      sessionManager as never,
      config as never,
      userRepository as never,
      sessionUserCache as never,
      apiKeys,
    );
    const req = bearer(DEVICE_KEY);
    await withoutRegistration.use(req, {} as never, vi.fn());
    expect(req.hubPrincipal).toBeUndefined();
  });

  it('asks about the registration only for the device key, never for a push key or another bearer', async () => {
    await middleware.use(bearer(PUSH_KEY), {} as never, vi.fn());
    await middleware.use(bearer(LOCAL_KEY), {} as never, vi.fn());
    await middleware.use(bearer('not-the-device-key'), {} as never, vi.fn());
    expect(registration.holdsRegistration).not.toHaveBeenCalled();
  });

  it('leaves the request unauthenticated, not failed, when the key store cannot answer the push key', async () => {
    repo.findByHash.mockRejectedValue(Object.assign(new Error('db down'), { code: 'ECONNREFUSED' }));
    const req = bearer(PUSH_KEY);
    const next = vi.fn();
    await middleware.use(req, {} as never, next);
    expect(req.hubPrincipal).toBeUndefined();
    expect(next).toHaveBeenCalledOnce();
  });
});
