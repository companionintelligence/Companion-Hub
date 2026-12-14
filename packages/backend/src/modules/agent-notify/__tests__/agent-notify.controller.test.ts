import { UnauthorizedException } from '@nestjs/common';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AppFilesManager } from '@/modules/apps/app-files-manager';
import { AppsReadService } from '@/modules/apps/apps-read.service';
import {
  buildSignedConnectHeaders,
  CONNECT_MAX_SKEW_MS,
  CONNECT_SIGNATURE_HEADER,
  type SignedConnectHeaders,
} from '@/modules/auth/utils/connect-request-signing';
import { EnvUtils } from '@/modules/env/env.utils';
import { AgentNotifyController } from '../agent-notify.controller';

/**
 * Memory's doorbell (`POST /api/agent-notify/wake`) is signed with that Memory's own connect key.
 * It used to be the Hub-wide secret, which env generation copied into Memory, so anything inside
 * a Memory container could ring it as the Hub's own trusted caller (2026-11-20 audit).
 */

const HUB_WIDE = 'hub-wide-secret';
const WAKE_PATH = '/api/agent-notify/wake';
const BODY = { appUrn: 'ci-openclaw:ci-marketplace', jobId: 'job-1' };

const controllers: AgentNotifyController[] = [];

function makeController(memoryKey: string | null, installed = [{ appName: 'ci-memory', appStoreSlug: 'ci-marketplace' }]) {
  const agentNotifyService = { wakeApp: vi.fn().mockResolvedValue(true) };
  const config = { get: vi.fn((key: string) => (key === 'forwardAuthSecret' ? HUB_WIDE : undefined)) };
  const services = new Map<unknown, unknown>([
    [AppsReadService, { getInstalledAppsLite: vi.fn().mockResolvedValue(installed) }],
    [AppFilesManager, { getAppEnv: vi.fn().mockResolvedValue({ path: '/x', content: memoryKey ? `KEY=${memoryKey}` : '' }) }],
    [EnvUtils, { envStringToMap: (content: string) => new Map(content ? [['CI_HUB_FORWARD_AUTH_SECRET', content.slice(4)]] : []) }],
  ]);
  const moduleRef = { get: vi.fn((token: unknown) => services.get(token)) };
  const controller = new AgentNotifyController(agentNotifyService as never, config as never, moduleRef as never);
  controllers.push(controller);

  return { controller, agentNotifyService };
}

/** The signed headers of a wake, signed with `secret`. */
function wakeHeadersSignedWith(secret: string): SignedConnectHeaders {
  return buildSignedConnectHeaders(secret, 'POST', WAKE_PATH, BODY);
}

/** A wake as Express hands it over: `req.get()` is case-insensitive. */
function wakeRequest(headers: SignedConnectHeaders | Record<string, string>) {
  const byName = new Map(Object.entries(headers).map(([name, value]) => [name.toLowerCase(), value]));

  return { get: (name: string) => byName.get(name.toLowerCase()) } as never;
}

/** A wake request signed with `secret`. */
function wakeSignedWith(secret: string) {
  return wakeRequest(wakeHeadersSignedWith(secret));
}

afterEach(() => {
  for (const controller of controllers.splice(0)) {
    controller.onModuleDestroy();
  }
  vi.useRealTimers();
});

describe('AgentNotifyController.wake', () => {
  it('rings the app when the installed Memory signed with its own key', async () => {
    const { controller, agentNotifyService } = makeController('memory-own-key');

    await expect(controller.wake(wakeSignedWith('memory-own-key'), BODY)).resolves.toEqual({ ok: true });
    expect(agentNotifyService.wakeApp).toHaveBeenCalledWith(BODY.appUrn, { jobId: BODY.jobId });
  });

  it('refuses a wake signed with the Hub-wide secret', async () => {
    const { controller, agentNotifyService } = makeController('memory-own-key');

    await expect(controller.wake(wakeSignedWith(HUB_WIDE), BODY)).rejects.toThrow(UnauthorizedException);
    expect(agentNotifyService.wakeApp).not.toHaveBeenCalled();
  });

  it.each([
    ['still holds the Hub-wide value', HUB_WIDE],
    ['has no key', null],
  ])('refuses every wake while the installed Memory %s', async (_label, memoryKey) => {
    const { controller, agentNotifyService } = makeController(memoryKey);

    await expect(controller.wake(wakeSignedWith(HUB_WIDE), BODY)).rejects.toThrow(UnauthorizedException);
    expect(agentNotifyService.wakeApp).not.toHaveBeenCalled();
  });

  it('takes no key from an app that is not the official Companion Memory', async () => {
    const { controller, agentNotifyService } = makeController('its-key', [{ appName: 'ci-memory', appStoreSlug: 'other-store' }]);

    await expect(controller.wake(wakeSignedWith('its-key'), BODY)).rejects.toThrow(UnauthorizedException);
    expect(agentNotifyService.wakeApp).not.toHaveBeenCalled();
  });

  it('accepts a signed wake once and refuses the same headers the second time', async () => {
    const { controller, agentNotifyService } = makeController('memory-own-key');
    const headers = wakeHeadersSignedWith('memory-own-key');

    await expect(controller.wake(wakeRequest(headers), BODY)).resolves.toEqual({ ok: true });
    const replay = controller.wake(wakeRequest(headers), BODY);
    await expect(replay).rejects.toThrow(UnauthorizedException);
    await expect(replay).rejects.toThrow('replayed');

    // A captured wake must not ring the app again with the same job id.
    expect(agentNotifyService.wakeApp).toHaveBeenCalledTimes(1);
  });

  it('records nothing for a wake whose signature does not verify, so the real wake with that nonce still lands', async () => {
    // An HMAC names no sender, so a nonce recorded before verification could be used up by anyone.
    const { controller, agentNotifyService } = makeController('memory-own-key');
    const headers = wakeHeadersSignedWith('memory-own-key');
    const forged = { ...headers, [CONNECT_SIGNATURE_HEADER]: 'f'.repeat(64) };

    await expect(controller.wake(wakeRequest(forged), BODY)).rejects.toThrow(UnauthorizedException);
    await expect(controller.wake(wakeRequest(headers), BODY)).resolves.toEqual({ ok: true });

    expect(agentNotifyService.wakeApp).toHaveBeenCalledTimes(1);
  });

  it('still refuses the same wake as replayed at the last instant the signing window accepts it', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-11-08T12:00:00.000Z'));
    const { controller, agentNotifyService } = makeController('memory-own-key');
    const headers = wakeHeadersSignedWith('memory-own-key');
    await expect(controller.wake(wakeRequest(headers), BODY)).resolves.toEqual({ ok: true });

    // Runs the cache's sweep too, so an entry kept only until the timestamp plus the window would be gone.
    vi.advanceTimersByTime(CONNECT_MAX_SKEW_MS);

    const replay = controller.wake(wakeRequest(headers), BODY);
    await expect(replay).rejects.toThrow(UnauthorizedException);
    await expect(replay).rejects.toThrow('replayed');
    expect(agentNotifyService.wakeApp).toHaveBeenCalledTimes(1);
  });
});
