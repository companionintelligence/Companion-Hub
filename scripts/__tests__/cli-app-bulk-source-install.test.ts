/**
 * `cihub app update-all` and its siblings on a source-built Hub, run from a folder that is not its
 * checkout. No seeded compose file exists anywhere, and the device key is in the data folder
 * ROOT_FOLDER_HOST names, which is where `cihub pool` finds it. The command printed
 * "No prod Hub install found" and asked the Hub for nothing.
 *
 * No CLI module is mocked: only the working folder, the environment, `fetch` and process output are.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runBulkAppCommand } from '../lib/cli-app-bulk.js';
import { stripAnsi } from '../lib/cli-ui.js';

let elsewhere: string;
let dataDir: string;
const fetchMock = vi.fn(async (_url: string | URL, _init?: RequestInit) => new Response('{}'));
let logged: string[];
const output = () => logged.join('\n');

beforeEach(() => {
  elsewhere = mkdtempSync(path.join(tmpdir(), 'cihub-source-install-'));
  dataDir = path.join(elsewhere, 'checkout', '.internal');
  mkdirSync(path.join(dataDir, 'state'), { recursive: true });
  writeFileSync(path.join(dataDir, 'state', 'settings.json'), JSON.stringify({ hubLocalKey: 'test-local-key' }));

  // Not a checkout, and the canonical data folder holds no install.
  vi.spyOn(process, 'cwd').mockReturnValue(elsewhere);
  vi.stubEnv('CI_HUB_DATA_DIR', path.join(elsewhere, 'no-canonical-install'));
  vi.stubEnv('ROOT_FOLDER_HOST', dataDir);
  vi.stubGlobal('fetch', fetchMock);
  fetchMock.mockClear();
  logged = [];
  vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    logged.push(stripAnsi(args.map(String).join(' ')));
  });
  vi.spyOn(process, 'exit').mockImplementation((code?: number | string | null) => {
    throw new Error(`exit:${code}`);
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  rmSync(elsewhere, { recursive: true, force: true });
});

describe('the bulk app commands on a source-built Hub, from another folder', () => {
  it.each([
    ['start-all', 'POST'],
    ['stop-all', 'POST'],
    ['restart-all', 'POST'],
    ['update-all', 'PATCH'],
  ] as const)('asks the running Hub for %s with the key ROOT_FOLDER_HOST names', async (action, method) => {
    await runBulkAppCommand(action, []);

    expect(fetchMock).toHaveBeenCalledWith(
      `http://127.0.0.1:5002/api/app-lifecycle/${action}`,
      expect.objectContaining({ method, headers: { Authorization: 'Bearer test-local-key' } }),
    );
    expect(output()).not.toContain('No prod Hub install found');
  });

  it('says to use the checkout when nothing answers on the port it assumed', async () => {
    fetchMock.mockRejectedValueOnce(new TypeError('fetch failed'));

    await expect(runBulkAppCommand('update-all', [])).rejects.toThrow('exit:1');

    expect(output()).toContain('Cannot reach the Hub at http://127.0.0.1:5002');
    expect(output()).toContain('Run cihub from its checkout');
  });

  it('exits non-zero and asks for nothing when no key is found', async () => {
    vi.stubEnv('ROOT_FOLDER_HOST', '');

    await expect(runBulkAppCommand('update-all', [])).rejects.toThrow('exit:1');

    expect(fetchMock).not.toHaveBeenCalled();
    expect(output()).toContain('No device key on this machine');
    expect(output()).toContain('set ROOT_FOLDER_HOST');
    // The install it resolved is `prod` outside a checkout, whatever the argument default is.
    expect(output()).toContain('register prod');
  });
});
