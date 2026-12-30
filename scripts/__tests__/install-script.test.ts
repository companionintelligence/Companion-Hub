/**
 * scripts/install.sh, run for real against stub commands. It downloads a program and runs it as root,
 * so what counts is that nothing but the release's own file ever gets that far.
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const TEMPLATE = readFileSync(path.resolve(import.meta.dirname, '../install.sh'), 'utf8');
const PROGRAM = '#!/bin/sh\necho "cihub $*" >> "$RAN"\n';
const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');

describe.skipIf(process.platform !== 'linux')('install.sh', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'install-sh-'));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function run({ served = PROGRAM, x64 = sha256(PROGRAM), args = [] as string[], arch = 'x86_64', filled = true } = {}) {
    const bin = path.join(dir, 'bin');
    mkdirSync(bin, { recursive: true });
    const stub = (name: string, body: string) => {
      writeFileSync(path.join(bin, name), `#!/bin/sh\n${body}\n`);
      chmodSync(path.join(bin, name), 0o755);
    };
    stub('uname', `echo ${arch}`);
    stub('docker', 'echo "Docker version 29.1.0, build x"');
    stub('sudo', '[ "$1" = -E ] && shift; exec "$@"');
    writeFileSync(path.join(dir, 'served'), served);
    stub('curl', `echo "$*" >> "${dir}/urls"; while [ $# -gt 0 ]; do [ "$1" = -o ] && out=$2; shift; done; cp "${dir}/served" "$out"`);
    const script = filled
      ? TEMPLATE.replace('RELEASE_TAG=""', 'RELEASE_TAG="v0.3.28"')
          .replace('DOWNLOAD_BASE_URL=""', 'DOWNLOAD_BASE_URL="https://dl.ci.computer"')
          .replace('CIHUB_LINUX_X64_SHA256=""', `CIHUB_LINUX_X64_SHA256="${x64}"`)
      : TEMPLATE;
    writeFileSync(path.join(dir, 'install.sh'), script);
    const result = spawnSync('bash', [path.join(dir, 'install.sh'), ...args], {
      cwd: dir,
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, RAN: path.join(dir, 'ran'), CIHUB_POSTGRES_PASSWORD: 'a-password' },
      encoding: 'utf8',
    });
    const read = (name: string) => (existsSync(path.join(dir, name)) ? readFileSync(path.join(dir, name), 'utf8') : '');
    return { result, urls: read('urls'), ran: read('ran') };
  }

  it('downloads its own release, checks it, and starts the Hub', () => {
    const { result, urls, ran } = run();
    expect(result.status, result.stderr).toBe(0);
    expect(urls).toContain('https://github.com/companionintelligence/Companion-Hub/releases/download/v0.3.28/cihub-linux-x64');
    expect(ran).toBe('cihub up --detached\n');
  });

  it('runs nothing, and keeps nothing, when the download is another file', () => {
    const { result, ran } = run({ served: `${PROGRAM}echo changed\n` });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('is not the one v0.3.28 was published with, so nothing was installed');
    expect(ran).toBe('');
    expect(existsSync(path.join(dir, 'cihub-install/cihub'))).toBe(false);
    expect(existsSync(path.join(dir, 'cihub-install/cihub.download'))).toBe(false);
  });

  it('downloads nothing for a computer the release has no program for, or another version', () => {
    const arm = run({ arch: 'aarch64' });
    expect(arm.result.status).toBe(1);
    expect(arm.result.stderr).toContain('released without cihub-linux-arm64');

    const other = run({ args: ['--version', '0.3.29'] });
    expect(other.result.status).toBe(1);
    expect(other.result.stderr).toContain('https://dl.ci.computer/v0.3.29/install.sh');
    expect(other.urls).toBe('');

    expect(run({ args: ['--version', '0.3.28'] }).result.status).toBe(0);
  });

  it('does nothing as the copy in the repository, which names no release', () => {
    const { result, urls } = run({ filled: false });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('https://dl.ci.computer/install.sh');
    expect(urls).toBe('');
  });
});
