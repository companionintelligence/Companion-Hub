import { afterEach, describe, expect, it, vi } from 'vitest';
import { openExternal } from './open-external';

const { openUrl, invoke } = vi.hoisted(() => ({ openUrl: vi.fn(), invoke: vi.fn() }));
vi.mock('@tauri-apps/plugin-opener', () => ({ openUrl }));
vi.mock('@tauri-apps/api/core', () => ({ invoke }));

describe('openExternal on desktop', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  it.each([true, false])('respects the DNS warm-up setting (%s)', async (warm) => {
    vi.stubGlobal('__TAURI_INTERNALS__', { invoke });
    const request = vi.fn().mockResolvedValue(new Response());
    vi.stubGlobal('fetch', request);
    const url = 'http://localhost:18837/?mini=neural';
    expect(await openExternal(url, warm ? undefined : { warmDns: false })).toBe(true);
    await vi.dynamicImportSettled();
    expect(openUrl).toHaveBeenCalledExactlyOnceWith(url);
    expect(invoke).toHaveBeenCalledTimes(warm ? 1 : 0);
    expect(request).toHaveBeenCalledTimes(warm ? 1 : 0);
  });
});
