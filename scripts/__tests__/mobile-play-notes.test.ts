/**
 * Google Play's release notes: play-notes.mjs finds the notes written for a Hub version, and Mobile
 * Release checks them before it builds and sends them with the upload.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

const repoRoot = path.resolve(import.meta.dirname, '../..');
const script = path.join(repoRoot, 'packages/mobile/scripts/play-notes.mjs');
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-play-notes-'));
afterAll(() => fs.rmSync(scratch, { recursive: true, force: true }));

const notes = path.join(scratch, 'notes');
fs.mkdirSync(notes);
fs.writeFileSync(path.join(notes, '0.3.22.txt'), '- One\n- Two\n');
fs.writeFileSync(path.join(notes, '0.4.0.txt'), ' \n');
fs.writeFileSync(path.join(notes, '0.4.1.txt'), 'x'.repeat(501));
fs.writeFileSync(path.join(notes, '0.4.2.txt'), `${'é'.repeat(500)}\n`);

function run(args: string[], dir: string | undefined = notes) {
  const result = spawnSync(process.execPath, [script, ...args], { encoding: 'utf8', env: dir ? { PLAY_NOTES_DIR: dir } : {} });
  return { status: result.status, out: result.stdout + result.stderr };
}

describe('play-notes.mjs', () => {
  it('writes the release notes under the name the upload action reads', () => {
    const target = path.join(scratch, 'out/play-notes');
    expect(run(['v0.3.22', target])).toMatchObject({ status: 0 });
    expect(fs.readdirSync(target)).toEqual(['whatsnew-en-US']);
    expect(fs.readFileSync(path.join(target, 'whatsnew-en-US'), 'utf8')).toBe('- One\n- Two');
  });

  it("stops when this version has none, even though the last one's are there", () => {
    const target = path.join(scratch, 'none');
    const result = run(['0.3.23', target]);
    expect(result.status).toBe(1);
    expect(result.out).toContain('::error::No Play release notes for this version. Write packages/mobile/play-notes/0.3.23.txt');
    expect(fs.existsSync(target)).toBe(false);
  });

  it('stops on empty notes and on notes Play would refuse', () => {
    expect(run(['0.4.0'])).toMatchObject({ status: 1, out: expect.stringContaining('0.4.0.txt is empty') });
    expect(run(['0.4.1'])).toMatchObject({ status: 1, out: expect.stringContaining('has 501 characters') });
    expect(run(['0.4.2']).status).toBe(0);
  });

  it('takes only a version, never a path', () => {
    for (const bad of ['../../../etc/passwd', '0.3.22/../0.3.22', 'latest']) {
      expect(run([bad]), bad).toMatchObject({ status: 1, out: expect.stringContaining('need a version') });
    }
    expect(run([]).status).toBe(2);
  });

  it('can send every notes file in the repository', () => {
    const files = fs.readdirSync(path.join(repoRoot, 'packages/mobile/play-notes'));
    expect(files.length).toBeGreaterThan(0);
    for (const file of files) {
      const result = run([file.replace(/\.txt$/, '')], '');
      expect(result.status, `${file}: ${result.out}`).toBe(0);
    }
  });
});

describe('mobile-release.yml release notes', () => {
  const workflow = fs.readFileSync(path.join(repoRoot, '.github/workflows/mobile-release.yml'), 'utf8');
  const versionJob = workflow.slice(workflow.indexOf('\n  version:\n'), workflow.indexOf('\n  android:\n'));
  const playUpload = fs.readFileSync(path.join(repoRoot, '.github/workflows/mobile-play-upload.yml'), 'utf8');

  it('checks them before the build, for an upload only', () => {
    expect(versionJob).toMatch(
      /- name: Check the Play release notes\n {8}if: steps\.plan\.outputs\.play == 'internal'\n[\s\S]*?run: node packages\/mobile\/scripts\/play-notes\.mjs "\$NAME"\n/,
    );
    expect(versionJob).toMatch(/sparse-checkout: \|\n(?: {12}[^\n]+\n)*? {12}packages\/mobile\/play-notes\n/);
  });

  it('sends them with the upload to the internal track', () => {
    const write = playUpload.indexOf('run: node packages/mobile/scripts/play-notes.mjs "$NAME" "$RUNNER_TEMP/play-notes"');
    const upload = playUpload.indexOf('- name: Upload to Play (internal track)');
    expect(write).toBeGreaterThan(-1);
    expect(upload).toBeGreaterThan(write);
    expect(playUpload.slice(upload)).toContain('whatsNewDirectory: ${{ runner.temp }}/play-notes\n');
    expect(playUpload.match(/whatsNewDirectory/g)).toHaveLength(1);
  });
});
