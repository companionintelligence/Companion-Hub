/**
 * The steps that put signing material in place are handed it in their environment. Each run block takes it out of
 * the environment before it starts another program, so only the shell holds it. The blocks are run here with every
 * program they call standing in for itself and recording what it inherited.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

const repoRoot = path.resolve(import.meta.dirname, '../..');
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-signing-secrets-'));
afterAll(() => fs.rmSync(scratch, { recursive: true, force: true }));

/** The script of the step called `name`, as the runner would write it to a file. */
function runBlock(workflow: string, name: string): string {
  const lines = fs.readFileSync(path.join(repoRoot, '.github/workflows', workflow), 'utf8').split('\n');
  const start = lines.indexOf(`      - name: ${name}`);
  expect(start, `${workflow}: no step called ${name}`).toBeGreaterThan(-1);
  const run = lines.findIndex((line, i) => i > start && line === '        run: |');
  const nextStep = lines.findIndex((line, i) => i > start && /^ {0,6}\S/.test(line));
  expect(run > start && (nextStep === -1 || run < nextStep), `${workflow}: ${name} has no run block`).toBe(true);
  const body: string[] = [];
  for (const line of lines.slice(run + 1)) {
    if (line !== '' && !line.startsWith('          ')) break;
    body.push(line.slice(10));
  }
  return body.join('\n');
}

/** The real programs the stand-ins hand over to, where this system keeps them. */
const real = (tool: string) => spawnSync('/bin/sh', ['-c', `command -v ${tool}`], { encoding: 'utf8', env: { PATH: '/usr/bin:/bin' } }).stdout.trim();

/** What each stand-in does after recording its environment. */
const standIns: Record<string, string> = {
  base64: `exec ${real('base64')} "$@"`,
  cat: `exec ${real('cat')} "$@"`,
  mkdir: `exec ${real('mkdir')} "$@"`,
  rm: `exec ${real('rm')} "$@"`,
  sed: `exec ${real('sed')} "$@"`,
  node: 'exit 0',
  plutil: 'exit 0',
  openssl: 'echo 0123abcd',
  uuidgen: 'echo 00000000-0000-0000-0000-000000000000',
  security: `if [ "$1" = import ]; then ${real('cp')} "$2" "$SEEN.p12"; printf '%s\\n' "$@" >"$SEEN.import"; fi`,
};

let counter = 0;
function runStep(workflow: string, step: string, secrets: Record<string, string>) {
  const dir = path.join(scratch, `step-${counter++}`);
  const bin = path.join(dir, 'bin');
  const cwd = path.join(dir, 'work');
  fs.mkdirSync(bin, { recursive: true });
  fs.mkdirSync(cwd);
  const seen = path.join(dir, 'seen');
  for (const [tool, then] of Object.entries(standIns)) {
    fs.writeFileSync(path.join(bin, tool), `#!/bin/sh\n{ echo "== ${tool}"; ${real('env')}; } >>"$SEEN"\n${then}\n`, { mode: 0o755 });
  }
  const script = path.join(dir, 'step.sh');
  fs.writeFileSync(script, runBlock(workflow, step));
  const githubEnv = path.join(dir, 'github-env');
  fs.writeFileSync(githubEnv, '');
  // Nothing but the stand-ins is on the PATH, so a program without one fails the step rather than going unseen.
  const result = spawnSync('/bin/bash', ['--noprofile', '--norc', '-eo', 'pipefail', script], {
    cwd,
    encoding: 'utf8',
    env: { PATH: bin, SEEN: seen, RUNNER_TEMP: dir, GITHUB_ENV: githubEnv, HOME: dir, ...secrets },
  });
  expect(result.status, `${result.stdout}${result.stderr}`).toBe(0);
  const inherited = fs.readFileSync(seen, 'utf8');
  for (const [name, value] of Object.entries(secrets)) {
    expect(
      inherited.split('\n').filter((line) => line.startsWith(`${name}=`)),
      `${name} reached another program`,
    ).toEqual([]);
    expect(inherited, `the value of ${name} reached another program`).not.toContain(value);
  }
  const imported = () => ({ p12: fs.readFileSync(`${seen}.p12`, 'utf8'), args: fs.readFileSync(`${seen}.import`, 'utf8').split('\n') });
  return { dir, cwd, inherited, imported, githubEnv: () => fs.readFileSync(githubEnv, 'utf8') };
}

const base64 = (text: string) => Buffer.from(text).toString('base64');

describe('signing material in workflow steps', () => {
  it('mobile-build.yml imports the distribution certificate without exporting it', () => {
    const step = runStep('mobile-build.yml', 'Import the distribution certificate', {
      APPLE_CERTIFICATE_BASE64: base64('made-up p12'),
      APPLE_CERTIFICATE_PASSWORD: 'made-up-p12-password',
    });
    expect(step.imported().p12).toBe('made-up p12');
    expect(step.imported().args).toContain('made-up-p12-password');
    expect(fs.existsSync(path.join(step.dir, 'cert.p12'))).toBe(false);
    for (const tool of ['uuidgen', 'base64', 'security', 'rm']) expect(step.inherited).toContain(`== ${tool}\n`);
  });

  it('mobile-build.yml decodes the provisioning profiles without exporting them', () => {
    const step = runStep('mobile-build.yml', 'Sign both targets with their App Store profiles', {
      APP_PROFILE_BASE64: base64('made-up app profile'),
      WIDGET_PROFILE_BASE64: base64('made-up widget profile'),
    });
    for (const bundle of ['app', 'widget']) {
      expect(fs.readFileSync(path.join(step.dir, 'ios-signing', `${bundle}.mobileprovision`), 'utf8')).toBe(`made-up ${bundle} profile`);
    }
    expect(step.inherited).toContain('== node\n');
  });

  it('mobile-release.yml writes the upload keystore without exporting it', () => {
    const step = runStep('mobile-release.yml', 'Write release keystore', {
      ANDROID_KEY_BASE64: base64('made-up keystore'),
      ANDROID_KEY_ALIAS: 'made-up-alias',
      ANDROID_KEY_PASSWORD: 'made-up\\key-password',
      ANDROID_KEY_STORE_PASSWORD: 'made-up-store-password',
    });
    expect(fs.readFileSync(path.join(step.cwd, 'upload.keystore'), 'utf8')).toBe('made-up keystore');
    // java.util.Properties reads a backslash as an escape, so it is written doubled.
    expect(fs.readFileSync(path.join(step.cwd, 'keystore.properties'), 'utf8')).toBe(
      'storeFile=upload.keystore\nstorePassword=made-up-store-password\nkeyAlias=made-up-alias\nkeyPassword=made-up\\\\key-password\n',
    );
  });

  it('desktop-release.yml imports the macOS certificate without exporting it', () => {
    const step = runStep('desktop-release.yml', 'Import Apple certificate', {
      APPLE_CERTIFICATE: base64('made-up developer id p12'),
      APPLE_CERTIFICATE_PASSWORD: 'made-up-developer-id-password',
    });
    expect(step.imported().p12).toBe('made-up developer id p12');
    expect(step.imported().args).toContain('made-up-developer-id-password');
    expect(fs.existsSync(path.join(step.cwd, 'certificate.p12'))).toBe(false);
    expect(step.githubEnv()).toContain(`APPLE_KEYCHAIN_PATH=${step.dir}/app-signing.keychain-db\n`);
  });
});
