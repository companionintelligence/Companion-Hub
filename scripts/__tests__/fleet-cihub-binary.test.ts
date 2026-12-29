import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  assetFormatError,
  assetNameForArch,
  assetNameForPlatform,
  compareCihubVersions,
  downloadReleaseAsset,
  installCihubFromStdinScript,
  parseCihubVersionOutput,
  pinCihubReleaseSource,
  releaseFailureFix,
  resolveCihubBinarySource,
} from '../lib/fleet-cihub-binary.js';
import { stdinScriptCommand } from '../lib/fleet-ssh.js';
import { UnsignedReleaseError } from '../lib/signed-cihub.js';
import type { SignedRelease } from '../../packages/common/src/release/signed-release.js';

/** A file that passes for a Linux program. */
const ELF = Buffer.concat([Buffer.from('\x7fELF', 'latin1'), Buffer.alloc(64, 1)]);
const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

/** The signed manifest of a release whose x64 program is {@link ELF}. */
const signed = (version: string): SignedRelease => ({ version, cihub: new Map([['cihub-linux-x64', sha256(ELF)]]), image: null });

/**
 * Every case here is a way the first installer got the binary wrong on a real fleet: a node curling
 * the API while the repository was private, an HTML page installed as a binary, an August copy on
 * PATH shadowing a fresh one.
 */
describe('resolveCihubBinarySource', () => {
  it('fetches a release when no file is named', () => {
    expect(resolveCihubBinarySource({})).toEqual({ kind: 'release', version: 'latest' });
    expect(resolveCihubBinarySource({ version: '0.3.6' })).toEqual({ kind: 'release', version: '0.3.6' });
  });

  it('takes a named file, and reads its version when it can', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cihub-bin-'));
    try {
      const file = join(dir, 'cihub-linux-x64');
      writeFileSync(file, 'x');
      const source = resolveCihubBinarySource({ binaryPath: file, readVersion: () => '0.2.72' });
      expect(source).toMatchObject({ kind: 'local', path: file, version: '0.2.72' });
      expect(resolveCihubBinarySource({ binaryPath: join(dir, 'missing') }).kind).toBe('unavailable');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('lets --cihub-version name a file that will not run here, but never lets `latest` stand in for a version', () => {
    // An arm64 asset on an x64 operator machine has a version; the operator can say what it is.
    const dir = mkdtempSync(join(tmpdir(), 'cihub-bin-'));
    try {
      const file = join(dir, 'cihub-linux-arm64');
      writeFileSync(file, 'x');
      const unreadable = () => undefined;
      expect(resolveCihubBinarySource({ binaryPath: file, readVersion: unreadable, version: '0.2.72' })).toMatchObject({
        version: '0.2.72',
      });
      const fromLatest = resolveCihubBinarySource({ binaryPath: file, readVersion: unreadable, version: 'latest' });
      expect(fromLatest.kind).toBe('local');
      expect(fromLatest.kind === 'local' && fromLatest.version).toBeUndefined();
      // The file's own answer wins over the flag.
      expect(resolveCihubBinarySource({ binaryPath: file, readVersion: () => '0.2.80', version: '0.2.72' })).toMatchObject({
        version: '0.2.80',
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('pinCihubReleaseSource', () => {
  /**
   * `latest` is what the flag says, not a version. Handed to the adopt-or-replace decision on each
   * node it could only ever adopt: on 2026-09-20 a July 0.2.36 in ~/.local/bin was kept, with a
   * current release in hand, and its `cihub up` did not know the headless seed path.
   */
  it("turns `latest` into the newest release's tag, and remembers it was `latest`", async () => {
    const findRelease = vi.fn(async () => signed('0.2.72'));
    const pinned = await pinCihubReleaseSource({ kind: 'release', version: 'latest' }, findRelease);
    expect(pinned).toEqual({ kind: 'release', version: 'v0.2.72', resolvedFrom: 'latest' });
    expect(findRelease).toHaveBeenCalledWith('latest');
  });

  it('keeps an explicit version as the tag, once a signed manifest has confirmed it exists', async () => {
    const pinned = await pinCihubReleaseSource({ kind: 'release', version: '0.2.72' }, async () => signed('0.2.72'));
    expect(pinned).toEqual({ kind: 'release', version: 'v0.2.72' });
  });

  it('makes a lookup that fails into "nothing to install", with the fix, before any node is dialled', async () => {
    const missing = async () => Promise.reject(new UnsignedReleaseError('release 9.9.9 has no signed manifest'));
    expect(await pinCihubReleaseSource({ kind: 'release', version: '9.9.9' }, missing)).toEqual({
      kind: 'unavailable',
      why: 'release 9.9.9 has no signed manifest',
      fix: [expect.stringMatching(/name another release \(--cihub-version\)/)],
    });
    const offline = async () => Promise.reject(new Error('could not reach dl.ci.computer: Unable to connect'));
    const pinned = await pinCihubReleaseSource({ kind: 'release', version: 'latest' }, offline);
    expect(pinned.kind === 'unavailable' && pinned.fix.join(' ')).toMatch(/can reach dl\.ci\.computer .*pass --cihub-binary/);
  });

  it('leaves a local file and an unavailable source alone, and looks nothing up for them', async () => {
    const never = vi.fn();
    const local = { kind: 'local' as const, path: '/tmp/cihub', version: '0.2.72' };
    expect(await pinCihubReleaseSource(local, never)).toBe(local);
    const unavailable = { kind: 'unavailable' as const, why: 'no network', fix: [] };
    expect(await pinCihubReleaseSource(unavailable, never)).toBe(unavailable);
    expect(never).not.toHaveBeenCalled();
  });
});

describe('version parsing and ordering', () => {
  it('finds the version line even when a notice is printed first', () => {
    expect(parseCihubVersionOutput('sync-rabbitmq-password: no RABBITMQ_PASSWORD set, skipping\ncihub 0.2.72')).toBe('0.2.72');
    expect(parseCihubVersionOutput('nothing here')).toBeUndefined();
  });

  it('orders x.y.z numerically, with or without a v', () => {
    expect(compareCihubVersions('0.2.55', 'v0.2.72')).toBeLessThan(0);
    expect(compareCihubVersions('0.2.72', '0.2.72')).toBe(0);
    expect(compareCihubVersions('0.10.0', '0.9.9')).toBeGreaterThan(0);
  });

  it('maps host architectures to the two assets the release ships', () => {
    expect(assetNameForArch('x86_64')).toBe('cihub-linux-x64');
    expect(assetNameForArch('aarch64')).toBe('cihub-linux-arm64');
    expect(assetNameForArch('riscv64')).toBeUndefined();
  });
});

/**
 * `assetNameForArch` answers "which asset does this fleet NODE take", and a node is Linux.
 * `cihub self-update` asks about the machine it is running on, which is as often the operator's Mac.
 */
describe('assetNameForPlatform', () => {
  it('covers every platform the release workflow publishes, under both arch spellings', () => {
    expect(assetNameForPlatform('linux', 'x64')).toBe('cihub-linux-x64');
    expect(assetNameForPlatform('linux', 'aarch64')).toBe('cihub-linux-arm64');
    expect(assetNameForPlatform('darwin', 'arm64')).toBe('cihub-macos-arm64');
    expect(assetNameForPlatform('darwin', 'x86_64')).toBe('cihub-macos-x64');
    expect(assetNameForPlatform('win32', 'x64')).toBe('cihub-windows-x64.exe');
  });

  it('has no answer for a platform or arch the release does not build', () => {
    expect(assetNameForPlatform('freebsd', 'x64')).toBeUndefined();
    expect(assetNameForPlatform('linux', 'riscv64')).toBeUndefined();
  });
});

describe('assetFormatError', () => {
  const html = Buffer.from('<html>Not Found</html>');
  const elf = Buffer.concat([Buffer.from('\x7fELF', 'latin1'), Buffer.alloc(16, 1)]);
  const machO = Buffer.concat([Buffer.from('cffaedfe', 'hex'), Buffer.alloc(16, 1)]);
  const pe = Buffer.concat([Buffer.from('MZ', 'latin1'), Buffer.alloc(16, 1)]);

  it('holds every platform asset to its own magic, not just ELF', () => {
    expect(assetFormatError('cihub-linux-x64', elf)).toBeUndefined();
    expect(assetFormatError('cihub-macos-arm64', machO)).toBeUndefined();
    expect(assetFormatError('cihub-windows-x64.exe', pe)).toBeUndefined();
  });

  it('refuses an API error page served with a 200 under any asset name', () => {
    // The failure this check exists for: a private-repo error renamed to the asset and installed.
    expect(assetFormatError('cihub-linux-x64', html)).toMatch(/not an ELF binary/);
    expect(assetFormatError('cihub-macos-arm64', html)).toMatch(/not a Mach-O binary/);
    expect(assetFormatError('cihub-windows-x64.exe', html)).toMatch(/not a Windows executable/);
  });

  it('does not reject an asset whose platform it cannot tell from the name', () => {
    expect(assetFormatError('some-other-asset', html)).toBeUndefined();
  });
});

describe('downloadReleaseAsset', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });
  const newFolder = () => {
    const dir = mkdtempSync(join(tmpdir(), 'cihub-cache-'));
    dirs.push(dir);
    return dir;
  };
  const serving = (body: Buffer | string, status = 200) => vi.fn(async () => new Response(body, { status })) as unknown as typeof fetch;
  const findRelease = vi.fn(async (version: string) => signed(version === 'latest' ? '0.3.30' : version.replace(/^v/, '')));
  const download = (over: Partial<Parameters<typeof downloadReleaseAsset>[0]> = {}) =>
    downloadReleaseAsset({ assetName: 'cihub-linux-x64', version: '0.3.30', findRelease, ...over });
  const URL_X64 = 'https://github.com/companionintelligence/Companion-Hub/releases/download/v0.3.30/cihub-linux-x64';
  const tampered = Buffer.concat([ELF, Buffer.from('swapped')]);

  /**
   * GitHub's API allows a public address 60 requests an hour, shared by every machine behind it. A
   * self-update that asked it for the release was refused with HTTP 403 on 2026-12-29.
   */
  it.each(['0.3.30', 'v0.3.30', 'latest'])('asks GitHub for the file of %s only, never its API, and sends no token', async (version) => {
    vi.stubEnv('GH_TOKEN', 'ghp_x');
    const cacheDir = newFolder();
    const fetchImpl = serving(ELF);
    const asset = await download({ version, cacheDir, fetchImpl });
    expect(asset).toEqual({ path: join(cacheDir, 'v0.3.30-cihub-linux-x64'), tag: 'v0.3.30', sha256: sha256(ELF) });
    expect(vi.mocked(fetchImpl).mock.calls).toEqual([[URL_X64, { redirect: 'follow' }]]);
    vi.unstubAllEnvs();
  });

  it('uses a cached copy that is the signed file, and fetches any other again', async () => {
    const cacheDir = newFolder();
    const cached = join(cacheDir, 'v0.3.30-cihub-linux-x64');
    writeFileSync(cached, tampered);
    const fetchImpl = serving(ELF);
    expect((await download({ cacheDir, fetchImpl })).sha256).toBe(sha256(ELF));
    expect((await download({ cacheDir, fetchImpl })).sha256).toBe(sha256(ELF));
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('refuses a file that is not the signed one, and leaves nothing behind', async () => {
    const cacheDir = newFolder();
    const failure = await download({ cacheDir, fetchImpl: serving(tampered) }).catch((error: Error) => error);
    expect(failure).toBeInstanceOf(UnsignedReleaseError);
    expect(String(failure)).toMatch(/does not match the sha256 signed for it .*nothing was installed/);
    // By hand it would be the same file.
    expect(releaseFailureFix(failure)).toMatch(/^Do not install this file by hand/);
    expect(readdirSync(cacheDir)).toEqual([]);
  });

  it('downloads nothing when no signed manifest names the program', async () => {
    const fetchImpl = serving(ELF);
    await expect(download({ assetName: 'cihub-linux-arm64', fetchImpl })).rejects.toBeInstanceOf(UnsignedReleaseError);
    const missing = async () => Promise.reject(new UnsignedReleaseError('release 0.3.30 has no signed manifest'));
    await expect(download({ findRelease: missing, fetchImpl })).rejects.toThrow(/no signed manifest/);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('refuses an HTML page renamed to a binary', async () => {
    await expect(download({ cacheDir: newFolder(), fetchImpl: serving('<html>Not Found</html>') })).rejects.toThrow(/not an ELF binary/);
  });

  it('says what the download address answered, or that nothing did', async () => {
    await expect(download({ cacheDir: newFolder(), fetchImpl: serving('', 503) })).rejects.toThrow(`asset download failed: HTTP 503 from ${URL_X64}`);
    // Bun's fetch, which the standalone cihub runs on, rejects with a plain Error and not Node's TypeError.
    const offline = vi.fn(async () => Promise.reject(new Error('Unable to connect'))) as unknown as typeof fetch;
    await expect(download({ cacheDir: newFolder(), fetchImpl: offline })).rejects.toThrow('could not reach github.com: Unable to connect');
  });

  describe.skipIf(process.platform === 'win32')('default cache folder', () => {
    let scratch: string;
    const uid = process.getuid?.() as number;

    // os.tmpdir() reads TMPDIR on every call, so the default cache lands in this scratch folder.
    beforeEach(() => {
      scratch = newFolder();
      const previousTmpdir = process.env.TMPDIR;
      process.env.TMPDIR = scratch;
      return () => {
        if (previousTmpdir === undefined) delete process.env.TMPDIR;
        else process.env.TMPDIR = previousTmpdir;
      };
    });

    it('is a 0700 folder of this user under the temp dir, with no partial file left in it', async () => {
      const asset = await download({ fetchImpl: serving(ELF) });

      const cacheDir = join(scratch, `cihub-fleet-binaries-${uid}`);
      expect(asset.path).toBe(join(cacheDir, 'v0.3.30-cihub-linux-x64'));
      expect(statSync(cacheDir).mode & 0o777).toBe(0o700);
      expect(readdirSync(cacheDir)).toEqual(['v0.3.30-cihub-linux-x64']);
    });

    it('refuses a cache folder other accounts can write to and fetches nothing into it', async () => {
      // Another account that made the folder first could have left its own binary in it.
      const cacheDir = join(scratch, `cihub-fleet-binaries-${uid}`);
      mkdirSync(cacheDir);
      chmodSync(cacheDir, 0o777);
      writeFileSync(join(cacheDir, 'v0.3.30-cihub-linux-x64'), 'planted');
      const fetchImpl = serving(ELF);

      await expect(download({ fetchImpl })).rejects.toThrow(/refusing to use .* as the cihub download cache/);
      expect(fetchImpl).not.toHaveBeenCalled();
    });
  });
});

describe('releaseFailureFix', () => {
  it('points at the network, and at the way round it of the command that failed', () => {
    expect(releaseFailureFix(new Error('x'))).toMatch(/can reach dl\.ci\.computer and github\.com .*--cihub-binary/);
    expect(releaseFailureFix(new Error('x'), { fallback: 'download it by hand', versionFlag: '--to' })).toMatch(/or download it by hand\.$/);
  });
});

describe('installCihubFromStdinScript', () => {
  const script = installCihubFromStdinScript('abc123', 'v0.2.72');

  it('verifies the stream before installing, and never pipes into a shell', () => {
    expect(script).toContain('sha256sum -c');
    expect(script).toContain('[ -s "$tmp" ]');
    expect(script).not.toMatch(/\|\s*(sh|bash)\b/);
    expect(script).toContain('install -m 0755 "$tmp" /usr/local/bin/cihub');
  });

  it('moves aside a user-local copy that would shadow /usr/local/bin, and proves the login shell resolves the new one', () => {
    expect(script).toContain('$HOME/.local/bin/cihub');
    expect(script).toContain('shadowed-by-usr-local-bin');
    expect(script).not.toMatch(/rm -f? "\$other"/);
    expect(script).toContain('command -v cihub');
    expect(script).toContain('cihub-installed v0.2.72');
  });

  it('is valid bash once wrapped for the stream, quotes and all', () => {
    // The wrapper puts the script in argv with every quote escaped; `bash -n` parses the whole
    // command the way the node's login shell will, without running it.
    expect(() => execFileSync('bash', ['-n', '-c', stdinScriptCommand(script)], { stdio: 'pipe' })).not.toThrow();
    expect(() => execFileSync('bash', ['-n', '-c', script], { stdio: 'pipe' })).not.toThrow();
  });
});

describe('stdinScriptCommand', () => {
  /**
   * The install script reads the binary from stdin. Wrapped in a heredoc — the form every other
   * remote step uses — the heredoc IS bash's stdin, so `cat` read the rest of the script instead of
   * the binary and the step came back exit 0, silent, and without its marker. Run the wrapper the way
   * sshd does (`$SHELL -c "<command>"`) with bytes on stdin, and they must reach the script's `cat`.
   */
  const script = ['set -e', 'tmp="$(mktemp)"', 'cat > "$tmp"', 'echo "received $(cat "$tmp")"', 'rm -f "$tmp"', "echo 'stream-done'"].join('\n');

  it('leaves stdin to the script, so a streamed file reaches its cat', () => {
    const out = execFileSync('sh', ['-c', stdinScriptCommand(script)], { input: 'BINARY BYTES', encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] });
    expect(out).toContain('received BINARY BYTES');
    expect(out).toContain('stream-done');
  });

  it('is not a heredoc', () => {
    expect(stdinScriptCommand(script)).not.toContain('<<');
    expect(stdinScriptCommand(script).startsWith('bash -c ')).toBe(true);
  });
});
