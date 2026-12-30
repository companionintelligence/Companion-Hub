/**
 * `cihub update` hands everything but `--check` to `companion-hub update`, which installs a release and
 * stops the Hub while it does. `--help` used to be dropped on the way, so asking how the command works
 * ran it (CI-Hub#2928). Help and unknown arguments are answered here, before any program starts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  spawnSync: vi.fn(),
  gatherSkew: vi.fn(),
}));

vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:child_process')>()),
  spawnSync: mocks.spawnSync,
}));
vi.mock('../lib/cli-version-skew.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/cli-version-skew.js')>()),
  gatherSkew: mocks.gatherSkew,
}));
vi.mock('../lib/cli-ui.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/cli-ui.js')>()),
  printMessageBox: vi.fn(),
}));

const { runHostUpdate } = await import('../lib/cli-update.js');

/** Calls that would run the desktop updater, leaving out the `which companion-hub` lookup. */
function updaterCalls() {
  return mocks.spawnSync.mock.calls.filter(([command]) => command !== 'which' && command !== 'where');
}

let logged: string[];
let errors: string[];

beforeEach(() => {
  logged = [];
  errors = [];
  mocks.gatherSkew.mockReset().mockReturnValue({
    report: { lines: ['cihub 0.3.29 matches the running stack'], severity: 'ok' },
    channel: { kind: 'standalone', path: '/usr/local/bin/cihub' },
    stack: { version: '0.3.29' },
  });
  mocks.spawnSync
    .mockReset()
    .mockImplementation((command: string) =>
      command === 'which' || command === 'where'
        ? { status: 0, stdout: '/usr/bin/companion-hub\n', stderr: '' }
        : { status: 0, stdout: '', stderr: '' },
    );
  vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    logged.push(args.map(String).join(' '));
  });
  vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
    errors.push(args.map(String).join(' '));
  });
  vi.spyOn(process, 'exit').mockImplementation((code?: number | string | null) => {
    throw new Error(`exit:${code}`);
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('cihub update', () => {
  it.each([{ args: ['--help'] }, { args: ['-h'] }, { args: ['help'] }, { args: ['--check', '--help'] }])(
    'prints its usage for $args and starts nothing',
    async ({ args }) => {
      await runHostUpdate(args);

      expect(logged.join('\n')).toContain('Usage: cihub update [--check]');
      expect(mocks.gatherSkew).not.toHaveBeenCalled();
      expect(updaterCalls()).toEqual([]);
      expect(process.exit).not.toHaveBeenCalled();
    },
  );

  it.each([['--yes'], ['--chek'], ['now']])('refuses %s with its usage and starts nothing', async (arg) => {
    await expect(runHostUpdate([arg])).rejects.toThrow('exit:2');

    expect(errors.join('\n')).toContain(`Unknown argument: ${arg}`);
    expect(errors.join('\n')).toContain('Usage: cihub update [--check]');
    expect(updaterCalls()).toEqual([]);
  });

  it('still hands a plain update to the desktop app', async () => {
    await expect(runHostUpdate([])).rejects.toThrow('exit:0');

    expect(updaterCalls()).toEqual([['/usr/bin/companion-hub', ['update'], { stdio: 'inherit' }]]);
  });

  it('still hands --check to the desktop app as a check', async () => {
    await expect(runHostUpdate(['--check'])).rejects.toThrow('exit:0');

    expect(updaterCalls()).toEqual([['/usr/bin/companion-hub', ['update', '--check'], { stdio: 'inherit' }]]);
  });
});
