#!/usr/bin/env node
/**
 * The "What's new" notes for one Hub release. They are written before the release, in
 * docs/release-notes/<version>.md, one file per release, so they get read in a pull request and
 * notes left over from the last release can't go out with this one. The Discord post is a copy
 * of them. docs/release-notes/README.md says what goes in one.
 *
 *   node scripts/release/release-notes.mjs check v0.3.28
 *       checks the notes and prints them
 *   node scripts/release/release-notes.mjs page v0.3.28 <environment> <generated.md> <out.md>
 *       writes the GitHub Release page: the notes, the downloads, then GitHub's list of merged
 *       pull requests (generated.md, which may be empty) folded away
 *
 * Desktop Release runs `check` in its first job for every production release that is not a
 * prerelease, before it builds anything. Its release job runs `page`.
 * scripts/__tests__/release-notes.test.ts covers the rules.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const NOTES_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../docs/release-notes');

// The tag rule of check-release-inputs, so a path can never stand in for a version.
const VERSION = /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(-[0-9A-Za-z-]+(\.[0-9A-Za-z-]+)*)?$/;

export class NotesError extends Error {}

export function versionOf(tag) {
  const version = String(tag ?? '').replace(/^v/, '');
  if (!VERSION.test(version)) throw new NotesError(`Release notes need a version such as 0.3.28, not ${tag || 'an empty one'}.`);
  return version;
}

/** The notes for a version, trimmed, or null when there is no file. */
export function readNotes(tag, dir = NOTES_DIR) {
  const version = versionOf(tag);
  try {
    return readFileSync(path.join(dir, `${version}.md`), 'utf8').trim();
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

/** The notes a release must have, or a NotesError that says which file to write. */
export function requireNotes(tag, dir = NOTES_DIR) {
  const version = versionOf(tag);
  const shown = `docs/release-notes/${version}.md`;
  const text = readNotes(tag, dir);
  if (text === null) {
    throw new NotesError(
      `No release notes for this version. Write ${shown} (docs/release-notes/README.md says what goes in it) and release from a commit that has it.`,
    );
  }
  if (!text) throw new NotesError(`${shown} is empty.`);
  return text;
}

function downloads(tag, environment) {
  const lines = [
    '## Downloads',
    '',
    '| Platform | Installer | Notes |',
    '|---|---|---|',
    '| **Windows (x64)** | `.msi` or `-setup.exe` | Recommended for most Windows users |',
    '| **Windows (ARM64)** | `.msi` or `-setup.exe` | Windows on ARM (Snapdragon and other ARM64 PCs) |',
    '| **macOS (Apple Silicon)** | `.dmg` | M1/M2/M3/M4 Macs |',
    '| **macOS (Intel)** | `.dmg` | Older Intel-based Macs |',
    '| **Linux (x64)** | `.deb` or `.rpm` | Ubuntu/Debian or Fedora/RHEL |',
    '| **Linux (ARM64)** | `.deb` or `.rpm` | Raspberry Pi, ARM servers |',
    `| **Command line only** | \`cihub-<os>-<arch>\` | The \`cihub\` tool on its own, for servers and machines without the desktop app. This release's \`install.sh\` (${environment === 'production' ? 'https://dl.ci.computer' : 'https://dl-dev.ci.computer'}/${tag}/install.sh) and \`cihub fleet install\` download these; most people want an installer above |`,
    '',
    '### Requirements',
    '',
    '- Docker must be installed and running',
    '- Windows: Windows 10+ with WebView2 (ships with Windows 11)',
    '- macOS: macOS 11.0+',
    '- Linux: WebKitGTK 4.1',
  ];
  if (environment !== 'production') lines.push('', `### Dev CDN: https://dl-dev.ci.computer/${tag}/`);
  return lines.join('\n');
}

/**
 * The GitHub Release page. The notes come first when there are any: a production release always has
 * them, because `check` stopped it otherwise. GitHub's list of pull requests goes last, folded, since
 * it is written for the people who made the changes.
 */
export function releasePage({ tag, environment, notes, generated }) {
  versionOf(tag);
  const parts = [];
  if (notes) parts.push(`## What's new\n\n${notes}`);
  parts.push(downloads(tag, environment));
  const list = String(generated ?? '').trim();
  if (list) parts.push(`<details>\n<summary>Every pull request in this release</summary>\n\n${list}\n\n</details>`);
  return `${parts.join('\n\n')}\n`;
}

function main(argv) {
  const [command, ...rest] = argv;
  if (command === 'check' && rest.length === 1) {
    console.log(requireNotes(rest[0], process.env.RELEASE_NOTES_DIR || NOTES_DIR));
    return 0;
  }
  if (command === 'page' && rest.length === 4) {
    const [tag, environment, generatedFile, out] = rest;
    const notes = readNotes(tag, process.env.RELEASE_NOTES_DIR || NOTES_DIR);
    const generated = readFileSync(generatedFile, 'utf8');
    writeFileSync(out, releasePage({ tag, environment, notes, generated }));
    return 0;
  }
  console.log('usage: release-notes.mjs check <tag> | page <tag> <environment> <generated.md> <out.md>');
  return 2;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (error) {
    if (!(error instanceof NotesError)) throw error;
    console.log(`::error::${error.message}`);
    process.exitCode = 1;
  }
}
