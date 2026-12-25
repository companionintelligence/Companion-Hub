import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mock } from 'vitest-mock-extended';
import type { CacheService } from '@/core/cache/cache.service';
import type { LoggerService } from '@/core/logger/logger.service';
import { AppOperationRegistry } from '@/modules/app-lifecycle/app-operation-registry';
import { SessionManager } from '@/modules/auth/session.manager';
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

  it('counts somebody as there for half an hour after the last request with their session', () => {
    sessions.resolveSessionUserId('known');
    expect(hubUse.inUse()).toBe(true);

    vi.advanceTimersByTime(29 * MINUTE);
    expect(hubUse.inUse()).toBe(true);

    vi.advanceTimersByTime(MINUTE);
    expect(hubUse.inUse()).toBe(false);
  });

  it('does not take a clock that is set forward for somebody who has left', () => {
    sessions.resolveSessionUserId('known');
    vi.setSystemTime(Date.now() + 365 * 24 * 60 * MINUTE);

    expect(hubUse.inUse()).toBe(true);
  });

  it('does not count a request with a session it does not know', () => {
    sessions.resolveSessionUserId('unknown');

    expect(hubUse.inUse()).toBe(false);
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
