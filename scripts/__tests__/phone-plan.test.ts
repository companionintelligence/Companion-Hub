/**
 * Whether a Hub release sends a new phone app to Google Play (phone-plan.mjs). Desktop Release asks it
 * in its first job and tags each commit a phone release was built from mobile-v<version>.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { decidePhone, lastPhoneTag, PHONE_PATHS, PlanError, phonePlan } from '../release/phone-plan.mjs';

const repoRoot = path.resolve(import.meta.dirname, '../..');
const script = path.join(repoRoot, 'scripts/release/phone-plan.mjs');

describe('lastPhoneTag', () => {
  const tags = ['mobile-v0.3.26', 'mobile-v0.3.9', 'mobile-v0.3.30', 'mobile-v0.4.0-rc.1', 'v0.3.27', 'mobile-v0.1.0-appstoreprep', ''];

  it('takes the newest phone release at or before this one, comparing numbers', () => {
    expect(lastPhoneTag(tags, 'v0.3.28')).toBe('mobile-v0.3.26');
    expect(lastPhoneTag(tags, 'v0.3.30')).toBe('mobile-v0.3.30');
    expect(lastPhoneTag(tags, 'v0.4.1')).toBe('mobile-v0.3.30');
    expect(lastPhoneTag(tags, 'v0.3.8')).toBeNull();
  });

  it('refuses a tag that is not a release tag', () => {
    expect(() => lastPhoneTag(tags, '0.3.28')).toThrow(PlanError);
  });
});

describe('decidePhone', () => {
  it('follows always and skip whatever changed', () => {
    expect(decidePhone({ mode: 'always', lastTag: 'mobile-v0.3.26', changedFiles: [] }).build).toBe(true);
    expect(decidePhone({ mode: 'skip', lastTag: null, changedFiles: ['packages/frontend/a.tsx'] }).build).toBe(false);
  });

  it('builds when no phone release is recorded yet, so the first auto run behaves like the old default', () => {
    expect(decidePhone({ mode: 'auto', lastTag: null, changedFiles: [] })).toEqual({
      build: true,
      reason: 'no mobile-v tag records a phone release yet',
    });
  });

  it('builds only when something the phone app is built from changed and says what', () => {
    expect(decidePhone({ mode: 'auto', lastTag: 'mobile-v0.3.26', changedFiles: [] })).toEqual({
      build: false,
      reason: 'nothing the phone app is built from changed since mobile-v0.3.26',
    });
    expect(decidePhone({ mode: 'auto', lastTag: 'mobile-v0.3.26', changedFiles: ['packages/frontend/a.tsx', 'pnpm-lock.yaml'] })).toEqual({
      build: true,
      reason: '2 file(s) the phone app is built from changed since mobile-v0.3.26, such as packages/frontend/a.tsx',
    });
  });
});

describe('phonePlan', () => {
  it('asks git only for auto and diffs the last phone release against the commit being released', () => {
    const calls: string[][] = [];
    const fake = (args: string[]) => {
      calls.push(args);
      return args[0] === 'tag' ? 'mobile-v0.3.26\nmobile-v0.3.20\n' : 'packages/frontend/a.tsx\n';
    };
    expect(phonePlan('auto', 'v0.3.28', 'abc1234', fake)).toMatchObject({ build: true, last_tag: 'mobile-v0.3.26' });
    expect(calls).toEqual([
      ['tag', '--list', 'mobile-v*'],
      ['diff', '--name-only', '--no-renames', 'mobile-v0.3.26', 'abc1234', '--', ...PHONE_PATHS],
    ]);
    calls.length = 0;
    expect(phonePlan('skip', 'v0.3.28', 'abc1234', fake)).toEqual({ build: false, reason: 'phone=skip was chosen for this run', last_tag: '' });
    expect(calls).toEqual([]);
  });

  it('refuses a mode, a tag or a commit it does not know', () => {
    const fake = () => '';
    expect(() => phonePlan('true', 'v0.3.28', 'HEAD', fake)).toThrow(/auto, always or skip/);
    expect(() => phonePlan('always', 'latest', 'HEAD', fake)).toThrow(PlanError);
    expect(() => phonePlan('auto', 'v0.3.28', 'HEAD; rm -rf /', fake)).toThrow(/Not a commit/);
  });

  it('counts the app and its build, not the Play notes written for each release', () => {
    expect(PHONE_PATHS).toEqual(
      expect.arrayContaining(['packages/mobile', 'packages/frontend', 'pnpm-lock.yaml', '.github/workflows/mobile-release.yml']),
    );
    expect(PHONE_PATHS).toContain(':(exclude)packages/mobile/play-notes');
  });

  it('reads a real repository', () => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-phone-plan-'));
    try {
      const sh = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' });
      sh('init', '-q');
      sh('config', 'user.email', 'test@example.test');
      sh('config', 'user.name', 'Test');
      fs.mkdirSync(path.join(repo, 'packages/mobile/play-notes'), { recursive: true });
      fs.mkdirSync(path.join(repo, 'packages/backend'), { recursive: true });
      fs.writeFileSync(path.join(repo, 'packages/backend/a.ts'), '1');
      sh('add', '.');
      sh('commit', '-qm', 'one', '--allow-empty');
      sh('tag', 'mobile-v0.3.26');
      fs.writeFileSync(path.join(repo, 'packages/backend/a.ts'), '2');
      fs.writeFileSync(path.join(repo, 'packages/mobile/play-notes/0.3.28.txt'), 'notes');
      sh('add', '.');
      sh('commit', '-qm', 'two');
      const plan = (mode: string) => spawnSync(process.execPath, [script, mode, 'v0.3.28'], { cwd: repo, encoding: 'utf8' });
      expect(plan('auto').stdout).toBe(
        'build=false\nreason=nothing the phone app is built from changed since mobile-v0.3.26\nlast_tag=mobile-v0.3.26\n',
      );
      fs.mkdirSync(path.join(repo, 'packages/frontend'));
      fs.writeFileSync(path.join(repo, 'packages/frontend/home.tsx'), 'x');
      sh('add', '.');
      sh('commit', '-qm', 'three');
      expect(plan('auto').stdout).toContain('build=true\n');
      expect(plan('maybe')).toMatchObject({ status: 1, stdout: expect.stringContaining('::error::phone must be auto, always or skip') });
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });
});

describe('Companion Hub release identity', () => {
  const workflow = fs.readFileSync(path.join(repoRoot, '.github/workflows/desktop-release.yml'), 'utf8');
  const guard = workflow.match(/RELEASE_TAG: [^\n]+\n +run: \|\n((?: {10}[^\n]*\n)+)/)?.[1];

  it('pairs the product name with a bare version in both apps and the tag on GitHub', () => {
    for (const app of ['desktop', 'mobile']) {
      const config = JSON.parse(fs.readFileSync(path.join(repoRoot, 'packages', app, 'src-tauri/tauri.conf.json'), 'utf8'));
      expect(config.productName).toBe('Companion Hub');
      expect(config.version).toMatch(/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/);
    }
    expect(workflow).toContain('name: "Companion Hub Desktop ${{ inputs.tag }}');
  });

  it.each(['v0.3.28', 'v1.2.3-rc.1', '1.2.3', 'v1.02.3', 'v01.2.3', 'v1.2.03', 'v1.2.3.4', 'v1.2.3\nother', 'v1.2.3-rc..1'])(
    'checks %j at dispatch and in the phone planner',
    (tag) => {
      if (!guard) throw new Error('Missing release dispatch guard');
      const valid = tag === 'v0.3.28' || tag === 'v1.2.3-rc.1';
      const result = spawnSync('bash', ['-c', guard], {
        env: { ...process.env, RELEASE_ENVIRONMENT: 'production', RELEASE_REF: 'refs/heads/dev', RELEASE_TAG: tag },
      });
      expect(result.status).toBe(valid ? 0 : 1);
      if (valid) expect(phonePlan('always', tag).build).toBe(true);
      else expect(() => phonePlan('always', tag)).toThrow(PlanError);
    },
  );
});
