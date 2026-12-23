/**
 * Mobile Release signs the Android bundle and sends it to Play only when the run asks:
 * android-release-plan.sh decides, from the inputs and which secrets are set.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

const repoRoot = path.resolve(import.meta.dirname, '../..');
const script = path.join(repoRoot, 'packages/mobile/scripts/android-release-plan.sh');
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-android-plan-'));
afterAll(() => fs.rmSync(scratch, { recursive: true, force: true }));

const KEY_SECRETS = ['ANDROID_KEY_BASE64', 'ANDROID_KEY_ALIAS', 'ANDROID_KEY_PASSWORD', 'ANDROID_KEY_STORE_PASSWORD'];
const ALL_SECRETS = [...KEY_SECRETS, 'PLAY_SERVICE_ACCOUNT_JSON'];

let counter = 0;
function plan(inputs: { dryRun?: string; rehearse?: string; secrets?: string[] }) {
  const output = path.join(scratch, `output-${counter++}`);
  fs.writeFileSync(output, '');
  const env: Record<string, string> = { PATH: process.env.PATH ?? '', GITHUB_OUTPUT: output };
  if (inputs.dryRun !== undefined) env.DRY_RUN = inputs.dryRun;
  if (inputs.rehearse !== undefined) env.REHEARSE = inputs.rehearse;
  for (const name of ALL_SECRETS) env[`HAS_${name}`] = String(inputs.secrets?.includes(name) ?? false);
  const result = spawnSync('/bin/bash', [script], { encoding: 'utf8', env });
  const outputs = Object.fromEntries(
    fs
      .readFileSync(output, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]),
  );
  return { status: result.status, out: result.stdout + result.stderr, outputs };
}

describe('android-release-plan.sh', () => {
  it('builds unsigned and sends nothing by default, even with every secret set', () => {
    const result = plan({ dryRun: 'true', secrets: ALL_SECRETS });
    expect(result.status, result.out).toBe(0);
    expect(result.outputs).toMatchObject({ sign: 'false', play: 'none', refused: '' });
    expect(result.outputs.why).toContain('unsigned');
  });

  it('builds unsigned without any secret, and a Desktop Release call with no rehearse input is read the same way', () => {
    const result = plan({ rehearse: '' });
    expect(result.status, result.out).toBe(0);
    expect(result.outputs).toMatchObject({ sign: 'false', play: 'none', refused: '' });
    expect(result.out).not.toContain('::warning::');
  });

  it('points out a half-configured lane on an unsigned dry run', () => {
    const result = plan({ secrets: ['ANDROID_KEY_ALIAS'] });
    expect(result.status, result.out).toBe(0);
    expect(result.out).toMatch(/::warning::The Android release lane is half-configured\. Missing: ANDROID_KEY_BASE64/);
  });

  it('signs with the upload key alone when asked to sign', () => {
    const result = plan({ rehearse: 'sign', secrets: KEY_SECRETS });
    expect(result.outputs).toMatchObject({ sign: 'true', play: 'none', refused: '' });
  });

  it('refuses to sign without the whole upload key, and builds unsigned', () => {
    const result = plan({ rehearse: 'sign', secrets: KEY_SECRETS.slice(1) });
    expect(result.status, result.out).toBe(0);
    expect(result.outputs).toMatchObject({ sign: 'false', play: 'none' });
    expect(result.outputs.refused).toContain('signing needs ANDROID_KEY_BASE64.');
  });

  it('commits a Play draft only when asked and every secret is set', () => {
    expect(plan({ rehearse: 'play-draft', secrets: ALL_SECRETS }).outputs).toMatchObject({ sign: 'true', play: 'draft', refused: '' });
    const withoutPlay = plan({ rehearse: 'play-draft', secrets: KEY_SECRETS });
    expect(withoutPlay.outputs).toMatchObject({ sign: 'true', play: 'none' });
    expect(withoutPlay.outputs.refused).toContain('a Play draft needs PLAY_SERVICE_ACCOUNT_JSON');
  });

  it('sends an upload run to the internal track, whatever rehearse says', () => {
    const result = plan({ dryRun: 'false', rehearse: 'unsigned', secrets: ALL_SECRETS });
    expect(result.status, result.out).toBe(0);
    expect(result.outputs).toMatchObject({ sign: 'true', play: 'internal', refused: '' });
  });

  it.each([
    ['none of the secrets', [], "this release's phone app can't go to Play"],
    ['only some of them', KEY_SECRETS, 'half-configured. Missing: PLAY_SERVICE_ACCOUNT_JSON'],
  ])('fails an upload run with %s before anything is built', (_label, secrets, message) => {
    const result = plan({ dryRun: 'false', secrets });
    expect(result.status).toBe(1);
    expect(result.out).toContain(message);
    expect(result.outputs).toEqual({});
  });

  it('refuses a rehearse value it does not know', () => {
    const result = plan({ rehearse: 'production' });
    expect(result.status).toBe(1);
    expect(result.out).toContain('rehearse must be');
  });
});

describe('mobile-release.yml signing and upload', () => {
  const workflow = fs.readFileSync(path.join(repoRoot, '.github/workflows/mobile-release.yml'), 'utf8');
  const versionJob = workflow.slice(workflow.indexOf('\n  version:\n'), workflow.indexOf('\n  android:\n'));
  const androidJob = workflow.slice(workflow.indexOf('\n  android:\n'), workflow.indexOf('\n  upload:\n'));
  const uploadJob = workflow.slice(workflow.indexOf('\n  upload:\n'));
  const playUpload = fs.readFileSync(path.join(repoRoot, '.github/workflows/mobile-play-upload.yml'), 'utf8');

  it('defaults a hand run to an unsigned dry run', () => {
    expect(workflow).toMatch(/\n {6}dry_run:\n {8}description: [^\n]+\n {8}type: boolean\n {8}default: true\n/);
    expect(workflow).toMatch(/\n {6}rehearse:\n[\s\S]*?\n {8}default: unsigned\n/);
  });

  it('tells the plan only whether each secret is set', () => {
    const references = versionJob.match(/\$\{\{[^}]*secrets\.[A-Z0-9_]+[^}]*\}\}/g) ?? [];
    expect(references).toHaveLength(ALL_SECRETS.length);
    for (const reference of references) expect(reference).toMatch(/^\$\{\{ secrets\.[A-Z0-9_]+ != '' \}\}$/);
  });

  it('hands the upload key and the Play account only to a run the plan allows', () => {
    const references = androidJob.match(/\$\{\{[^}]*secrets\.ANDROID_KEY[A-Z0-9_]*[^}]*\}\}/g) ?? [];
    expect(references).toHaveLength(KEY_SECRETS.length);
    for (const reference of references) expect(reference).toMatch(/^\$\{\{ needs\.version\.outputs\.sign == 'true' && secrets\./);
    const play = playUpload.match(/\$\{\{[^}]*secrets\.[A-Z0-9_]*[^}]*\}\}/g) ?? [];
    expect(play).toHaveLength(2);
    for (const reference of play) expect(reference).toMatch(/^\$\{\{ inputs\.play == '(draft|internal)' && secrets\.PLAY_SERVICE_ACCOUNT_JSON /);
  });

  it('keeps the upload key and the Play account in different jobs', () => {
    expect(androidJob).not.toContain('PLAY_SERVICE_ACCOUNT_JSON');
    expect(uploadJob).not.toContain('ANDROID_KEY');
    expect(playUpload).not.toContain('ANDROID_KEY');
  });

  it('removes the keystore after the build and keeps the bundle before the checks', () => {
    const order = [
      '- name: Write release keystore',
      '- name: Build Android AAB',
      '- name: Remove the upload keystore',
      '- name: Upload .aab artifact',
      '- name: Check 16 KB page support',
    ].map((marker) => androidJob.indexOf(marker));
    expect(order.every((at) => at > -1)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(androidJob).toMatch(/ARTIFACT_NAME: companion-hub-android-[^\n]*UNSIGNED[^\n]*-attempt\$\{\{ github\.run_attempt \}\}\n/);
  });

  it('hands the bundle to the upload by the name the build gave it', () => {
    // From the output, not worked out again: re-running the upload alone raises the attempt number.
    expect(androidJob).toContain('\n      artifact: ${{ env.ARTIFACT_NAME }}\n');
    expect(androidJob).toContain('\n          name: ${{ env.ARTIFACT_NAME }}\n');
    expect(uploadJob).toContain('\n      artifact: ${{ needs.android.outputs.artifact }}\n');
    expect(workflow).toContain('\n        value: ${{ jobs.android.outputs.artifact }}\n');
    expect(playUpload).not.toContain('run_attempt');
  });
});
