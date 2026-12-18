#!/usr/bin/env node
/**
 * The "What's new" text Google Play shows for one release of the Hub phone app. It is kept in
 * packages/mobile/play-notes/<version>.txt, one file per Hub release, so notes left over from the last
 * release can't go out with this one.
 *
 *   node packages/mobile/scripts/play-notes.mjs 0.3.23                # check the notes
 *   node packages/mobile/scripts/play-notes.mjs 0.3.23 <directory>    # and write them for the upload
 *
 * Desktop Release checks them before it builds anything, Mobile Release before it uploads.
 * r0adkll/upload-google-play reads <directory>/whatsnew-<language>.
 * scripts/__tests__/mobile-play-notes.test.ts covers the rules.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const NOTES_DIR = process.env.PLAY_NOTES_DIR || path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../play-notes');
const LANGUAGE = 'en-US';
// Play refuses longer notes, and only at the upload, after the build.
const MAX_LENGTH = 500;

function fail(message) {
  console.log(`::error::${message}`);
  process.exit(1);
}

const [input, target, ...rest] = process.argv.slice(2);
if (!input || rest.length > 0) {
  console.log('usage: play-notes.mjs <version> [directory to write whatsnew-<language> to]');
  process.exit(2);
}

const version = input.replace(/^v/, '');
if (!/^\d+\.\d+\.\d+(-[0-9A-Za-z][0-9A-Za-z.-]*)?$/.test(version)) fail('Play notes need a version such as 0.3.23.');

const shown = `packages/mobile/play-notes/${version}.txt`;
let text;
try {
  text = readFileSync(path.join(NOTES_DIR, `${version}.txt`), 'utf8').trim();
} catch (error) {
  if (error.code !== 'ENOENT') throw error;
  fail(`No Play release notes for this version. Write ${shown} (${MAX_LENGTH} characters at most) and release from a commit that has it.`);
}
if (!text) fail(`${shown} is empty.`);
const length = [...text].length;
if (length > MAX_LENGTH) fail(`${shown} has ${length} characters. Play takes ${MAX_LENGTH} at most.`);

if (target) {
  mkdirSync(target, { recursive: true });
  writeFileSync(path.join(target, `whatsnew-${LANGUAGE}`), text);
}
console.log(text);
