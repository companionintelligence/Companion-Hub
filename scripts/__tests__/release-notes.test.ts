/**
 * The "What's new" notes of a Hub release: release-notes.mjs finds the notes written for a version,
 * Desktop Release checks them before it builds anything and puts them at the top of the GitHub Release.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { NotesError, readNotes, releasePage, requireNotes, versionOf } from '../release/release-notes.mjs';

const repoRoot = path.resolve(import.meta.dirname, '../..');
const script = path.join(repoRoot, 'scripts/release/release-notes.mjs');
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-release-notes-'));
afterAll(() => fs.rmSync(scratch, { recursive: true, force: true }));

const notes = path.join(scratch, 'notes');
fs.mkdirSync(notes);
fs.writeFileSync(path.join(notes, '0.3.28.md'), '\nHome:\n- Search for an app on Home\n\n');
fs.writeFileSync(path.join(notes, '0.4.0.md'), ' \n');

function run(args: string[], dir = notes) {
  const result = spawnSync(process.execPath, [script, ...args], { encoding: 'utf8', env: { RELEASE_NOTES_DIR: dir } });
  return { status: result.status, out: result.stdout + result.stderr };
}

describe('release-notes.mjs', () => {
  it('prints the notes of a version that has them', () => {
    expect(run(['check', 'v0.3.28'])).toEqual({ status: 0, out: 'Home:\n- Search for an app on Home\n' });
    expect(requireNotes('0.3.28', notes)).toBe('Home:\n- Search for an app on Home');
  });

  it("stops when this version has none, even though another version's are there", () => {
    const result = run(['check', 'v0.3.29']);
    expect(result.status).toBe(1);
    expect(result.out).toContain('::error::No release notes for this version. Write docs/release-notes/0.3.29.md');
    expect(readNotes('0.3.29', notes)).toBeNull();
  });

  it('stops on empty notes', () => {
    expect(run(['check', '0.4.0'])).toMatchObject({ status: 1, out: expect.stringContaining('docs/release-notes/0.4.0.md is empty') });
  });

  it('takes only a version, never a path', () => {
    for (const bad of ['../../../etc/passwd', 'v0.3.28/../0.3.28', 'latest', '']) {
      expect(() => versionOf(bad), bad).toThrow(NotesError);
    }
    expect(run(['check', '../README'])).toMatchObject({ status: 1, out: expect.stringContaining('need a version') });
    expect(run(['check']).status).toBe(2);
  });

  it('accepts every notes file in the repository', () => {
    for (const file of fs.readdirSync(path.join(repoRoot, 'docs/release-notes'))) {
      if (file === 'README.md') continue;
      expect(file).toMatch(/^\d+\.\d+\.\d+(-[0-9A-Za-z][0-9A-Za-z.-]*)?\.md$/);
      expect(run(['check', file.replace(/\.md$/, '')], '').status, file).toBe(0);
    }
  });
});

describe('the GitHub Release page', () => {
  const generated = "## What's Changed\n* Simplify Hub Home by @someone in https://example.test/pull/1\n";

  it('puts the notes first, then the downloads, then the pull requests folded away', () => {
    const page = releasePage({ tag: 'v0.3.28', environment: 'production', notes: 'Home:\n- Search', generated });
    const order = ["## What's new\n\nHome:\n- Search", '## Downloads', '### Requirements', '<details>', "## What's Changed", '</details>'].map(
      (part) => page.indexOf(part),
    );
    for (const at of order) expect(at).toBeGreaterThan(-1);
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(page).not.toContain('dl-dev.ci.computer');
  });

  it('leaves out what it does not have', () => {
    const page = releasePage({ tag: 'v0.3.28-rc.1', environment: 'dev', notes: null, generated: '  \n' });
    expect(page).not.toContain("What's new");
    expect(page).not.toContain('<details>');
    expect(page.startsWith('## Downloads')).toBe(true);
    expect(page).toContain('### Dev CDN: https://dl-dev.ci.computer/v0.3.28-rc.1/');
  });

  it('writes the page from the command line, reading the notes of that version', () => {
    const list = path.join(scratch, 'generated.md');
    const out = path.join(scratch, 'page.md');
    fs.writeFileSync(list, generated);
    expect(run(['page', 'v0.3.28', 'production', list, out]).status).toBe(0);
    expect(fs.readFileSync(out, 'utf8')).toBe(
      releasePage({ tag: 'v0.3.28', environment: 'production', notes: 'Home:\n- Search for an app on Home', generated }),
    );
  });
});
