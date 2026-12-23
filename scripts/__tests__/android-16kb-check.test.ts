/**
 * Google Play requires 16 KB page support of app updates from 2027-02-01. check-android-16kb.py is
 * what mobile-build.yml and mobile-release.yml run on the APK and the bundle; here it reads small
 * made-up archives.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

const repoRoot = path.resolve(import.meta.dirname, '../..');
const script = path.join(repoRoot, 'packages/mobile/scripts/check-android-16kb.py');
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-16kb-'));
afterAll(() => fs.rmSync(scratch, { recursive: true, force: true }));

/** A little-endian ELF header with one LOAD program header per alignment. */
function elf(alignments: number[], elfClass = 2) {
  const headerSize = 64;
  const entry = 56;
  const buffer = Buffer.alloc(headerSize + entry * alignments.length + 32);
  buffer.write('\x7fELF', 0, 'latin1');
  buffer[4] = elfClass;
  buffer[5] = 1;
  buffer.writeBigUInt64LE(BigInt(headerSize), 32);
  buffer.writeUInt16LE(entry, 54);
  buffer.writeUInt16LE(alignments.length, 56);
  alignments.forEach((align, i) => {
    const at = headerSize + i * entry;
    buffer.writeUInt32LE(1, at);
    buffer.writeBigUInt64LE(BigInt(align), at + 48);
  });
  return buffer;
}

let counter = 0;
function archive(files: Record<string, Buffer>) {
  const dir = path.join(scratch, `archive-${counter++}`);
  for (const [name, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    fs.writeFileSync(path.join(dir, name), content);
  }
  const out = `${dir}.zip`;
  const zipped = spawnSync(
    'python3',
    ['-I', '-m', 'zipfile', '-c', out, ...new Set(Object.keys(files).map((name) => name.split('/')[0] as string))],
    {
      cwd: dir,
    },
  );
  expect(zipped.status).toBe(0);
  return out;
}

const run = (file: string) => spawnSync('python3', ['-I', script, file], { encoding: 'utf8' });

describe('check-android-16kb.py', () => {
  it('passes an APK whose 64-bit libraries are all aligned, whatever the 32-bit ones are', () => {
    const result = run(
      archive({
        'lib/arm64-v8a/libhub.so': elf([0x4000, 0x4000]),
        'lib/x86_64/libhub.so': elf([0x10000]),
        'lib/armeabi-v7a/libhub.so': elf([0x1000], 1),
      }),
    );
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(result.stdout).toContain('all 2 64-bit native libraries');
  });

  it('reads a bundle, where the libraries sit under a module', () => {
    const result = run(archive({ 'base/lib/arm64-v8a/libhub.so': elf([0x4000]) }));
    expect(result.status, result.stdout + result.stderr).toBe(0);
  });

  it.each([
    ['one segment aligned to 4 KB', { 'lib/arm64-v8a/libhub.so': elf([0x4000, 0x1000]) }, 'below 0x4000'],
    ['a 32-bit library in a 64-bit folder', { 'lib/arm64-v8a/libhub.so': elf([0x4000], 1) }, 'not a little-endian 64-bit ELF file'],
    ['something that is not ELF', { 'lib/x86_64/libhub.so': Buffer.from('not a library at all') }, 'not an ELF file'],
    ['no 64-bit library at all', { 'lib/armeabi-v7a/libhub.so': elf([0x4000], 1) }, 'no 64-bit native library'],
  ] as const)('fails on %s', (_name, files, message) => {
    const result = run(archive(files));
    expect(result.status).toBe(1);
    expect(result.stdout).toContain(message);
  });
});

describe('the mobile workflows', () => {
  const read = (name: string) => fs.readFileSync(path.join(repoRoot, '.github/workflows', name), 'utf8');

  it('check the debug APK, zip alignment and libraries', () => {
    const workflow = read('mobile-build.yml');
    expect(workflow).toContain('-c -P 16 -v 4 "$apk"');
    expect(workflow).toContain('python3 packages/mobile/scripts/check-android-16kb.py "$apk"');
  });

  it('check the release bundle before anything goes to Play, with a pinned bundletool', () => {
    const workflow = read('mobile-release.yml');
    const check = workflow.indexOf('- name: Check 16 KB page support');
    expect(check).toBeGreaterThan(-1);
    // The upload is a later job that needs this one.
    const upload = workflow.indexOf('\n  upload:\n');
    expect(check).toBeLessThan(upload);
    expect(workflow.slice(upload)).toContain('\n    needs: [version, android]\n');
    expect(workflow).not.toContain('uses: r0adkll/upload-google-play@');
    expect(workflow).toContain('python3 packages/mobile/scripts/check-android-16kb.py "$AAB"');
    expect(workflow).toContain('PAGE_ALIGNMENT_16K');
    expect(workflow).toMatch(/BUNDLETOOL_SHA256: [0-9a-f]{64}\n/);
    expect(workflow).toContain('echo "$BUNDLETOOL_SHA256  $jar" | sha256sum -c -');
  });
});
