import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mock } from 'vitest-mock-extended';
import type { CacheService } from '@/core/cache/cache.service';
import { SessionUserCache } from '@/core/cache/session-user.cache';
import type { LoggerService } from '@/core/logger/logger.service';
import { AppOperationRegistry } from '@/modules/app-lifecycle/app-operation-registry';
import { AuthMiddleware } from '@/modules/auth/auth.middleware';
import { SessionManager } from '@/modules/auth/session.manager';
import { mintSessionToken } from '@/modules/auth/session-token';
import { HubPoolLoadService } from '@/modules/hub-pool/hub-pool-load.service';
import { ModelPullerService } from '@/modules/inference/model-puller.service';
import { HubUseService } from '../hub-use.service';

const MINUTE = 60 * 1000;
const APP = 'myapp:ci-marketplace' as const;

describe('HubUseService', () => {
  const cache = mock<CacheService>();
  const puller = { anyPullPending: vi.fn(() => false) };
  let operations: AppOperationRegistry;
  let sessions: SessionManager;
  let load: HubPoolLoadService;
  let hubUse: HubUseService;

  /** A request from a page, with the session of whoever signed in there. */
  async function ask(path: string, session = 'known') {
    const token = mintSessionToken(session, 'secret');
    const users = { getUserDtoById: async () => ({ id: 7 }) };
    const auth = new AuthMiddleware(sessions, { get: () => 'secret' } as never, users as never, new SessionUserCache());
    const request = { originalUrl: path, headers: {}, get: (name: string) => (name === 'x-ci-hub-session' ? token : undefined) };
    await auth.use(request as never, {} as never, vi.fn());
  }

  beforeEach(() => {
    vi.useFakeTimers();
    cache.get.mockImplementation((key) => (key === 'session:known' ? '7' : undefined));
    puller.anyPullPending.mockReturnValue(false);
    operations = new AppOperationRegistry(mock<LoggerService>());
    sessions = new SessionManager(cache);
    load = new HubPoolLoadService();
    const services = new Map<unknown, unknown>([
      [AppOperationRegistry, operations],
      [SessionManager, sessions],
      [HubPoolLoadService, load],
      [ModelPullerService, puller],
    ]);
    hubUse = new HubUseService({ get: (token: unknown) => services.get(token) } as never);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('says a Hub that nobody has opened since its start is not in use', () => {
    expect(hubUse.inUse()).toBe(false);
    expect(hubUse.appOperationUnderWay()).toBe(false);
  });

  it('counts somebody as there for half an hour after the last request with their session', async () => {
    await ask('/api/app-context');
    expect(hubUse.inUse()).toBe(true);

    vi.advanceTimersByTime(29 * MINUTE);
    expect(hubUse.inUse()).toBe(true);

    vi.advanceTimersByTime(MINUTE);
    expect(hubUse.inUse()).toBe(false);
  });

  it('does not take a clock that is set forward for somebody who has left', async () => {
    await ask('/api/app-context');
    vi.setSystemTime(Date.now() + 365 * 24 * 60 * MINUTE);

    expect(hubUse.inUse()).toBe(true);
  });

  it('does not count a request with a session it does not know', async () => {
    await ask('/api/app-context', 'unknown');

    expect(hubUse.inUse()).toBe(false);
  });

  // Somebody always has a page open somewhere, so every update would wait for the whole day.
  it.each(['/api/config/telemetry', '/api/sse/app?session_id=known'])(
    'does not count a page that is only open, and asks for %s by itself',
    async (path) => {
      await ask(path);

      expect(hubUse.inUse()).toBe(false);
    },
  );

  it('counts somebody who uses an app that asks the Hub who they are', async () => {
    cache.getExpirationAt.mockReturnValue(Date.now() + 60 * MINUTE);
    cache.get.mockImplementation((key) => (key === 'session:known' ? '7' : JSON.stringify({ userId: 7, parentSessionId: 'known', appUrn: APP })));

    sessions.resolveAppSession('app-session');

    expect(hubUse.inUse()).toBe(true);
  });

  it('is in use while a model answers, on this Hub or on one it passes the request to', () => {
    load.acquire('a-peer');
    expect(hubUse.inUse()).toBe(true);

    load.release('a-peer');
    expect(hubUse.inUse()).toBe(false);
  });

  it('is in use while a model is being downloaded', () => {
    puller.anyPullPending.mockReturnValue(true);

    expect(hubUse.inUse()).toBe(true);
  });

  it('sees an app operation from the click to the outcome', () => {
    operations.beginInstallCall(APP);
    expect(hubUse.appOperationUnderWay()).toBe(true);

    operations.register(APP, { requestId: 'r1', command: 'install', tier: 'safe' });
    operations.endInstallCall(APP);
    expect(hubUse.appOperationUnderWay()).toBe(true);

    operations.claimCompletion(APP, 'r1');
    expect(hubUse.appOperationUnderWay()).toBe(false);

    operations.claim(APP, 'backup');
    expect(hubUse.appOperationUnderWay()).toBe(true);
  });
});
