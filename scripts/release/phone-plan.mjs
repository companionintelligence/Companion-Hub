#!/usr/bin/env node
/**
 * Whether a Hub release sends a new phone app to Google Play, the way Companion-Memory's release
 * decides for its phone apps (its scripts/release/release-plan.mjs). Desktop Release asks it in its
 * first job and records each phone release it sends as a mobile-v<version> tag on that commit.
 *
 *   node scripts/release/phone-plan.mjs <auto|always|skip> v0.3.28 [<commit>]
 *
 * Prints build=, reason= and last_tag= lines for $GITHUB_OUTPUT. The commit defaults to HEAD: the
 * release tag doesn't exist yet when the run asks, since the release job creates it.
 * scripts/__tests__/phone-plan.test.ts covers the rules.
 */
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

// What the Android app is built from:
// - the Tauri shell in packages/mobile (its Rust crate and the Android project)
// - the web UI it shows (packages/frontend, its frontendDist) and the packages that UI builds with
// - the patched crates in third_party
// - the lockfile and workspace that pick every library version
// - the workflow that builds it
// The Play notes are written for each phone release and don't change the app, so they don't count.
export const PHONE_PATHS = [
  'packages/mobile',
  ':(exclude)packages/mobile/play-notes',
  'packages/frontend',
  'packages/common',
  'third_party',
  'package.json',
  'pnpm-lock.yaml',
  'pnpm-workspace.yaml',
  '.github/workflows/mobile-release.yml',
];

export const PHONE_TAG_PREFIX = 'mobile-v';
export const MODES = ['auto', 'always', 'skip'];

const RELEASE_TAG = /^v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(-[0-9A-Za-z-]+(\.[0-9A-Za-z-]+)*)?$/;
const PHONE_TAG = /^mobile-v(\d+)\.(\d+)\.(\d+)$/;
const COMMIT = /^([0-9a-f]{7,40}|HEAD)$/;

export class PlanError extends Error {}

function numbers(match) {
  return match.slice(1, 4).map(Number);
}

function compare(a, b) {
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] - b[i];
  return 0;
}

/**
 * The newest phone release at or before this one. A re-run of a release whose phone app already went
 * out finds its own tag and sees nothing new.
 */
export function lastPhoneTag(tags, tag) {
  const release = RELEASE_TAG.exec(tag);
  if (!release) throw new PlanError(`The tag must look like v1.2.3, not ${tag || 'an empty one'}.`);
  const version = numbers(release);
  let best = null;
  for (const candidate of tags) {
    const match = PHONE_TAG.exec(candidate.trim());
    if (!match || compare(numbers(match), version) > 0) continue;
    if (!best || compare(numbers(match), best.version) > 0) best = { tag: match[0], version: numbers(match) };
  }
  return best?.tag ?? null;
}

export function decidePhone({ mode, lastTag, changedFiles }) {
  if (mode === 'skip') return { build: false, reason: 'phone=skip was chosen for this run' };
  if (mode === 'always') return { build: true, reason: 'phone=always was chosen for this run' };
  if (!lastTag) return { build: true, reason: 'no mobile-v tag records a phone release yet' };
  if (!changedFiles.length) return { build: false, reason: `nothing the phone app is built from changed since ${lastTag}` };
  return {
    build: true,
    reason: `${changedFiles.length} file(s) the phone app is built from changed since ${lastTag}, such as ${changedFiles[0]}`,
  };
}

function git(args) {
  return execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

/** `run` runs a git command and returns its output; the tests pass a fake. */
export function phonePlan(mode, tag, commit = 'HEAD', run = git) {
  if (!MODES.includes(mode)) throw new PlanError(`phone must be auto, always or skip, not ${mode || 'empty'}.`);
  if (!COMMIT.test(commit)) throw new PlanError(`Not a commit: ${commit}`);
  const lastTag = mode === 'auto' ? lastPhoneTag(run(['tag', '--list', `${PHONE_TAG_PREFIX}*`]).split('\n'), tag) : null;
  if (mode !== 'auto' && !RELEASE_TAG.test(tag)) throw new PlanError(`The tag must look like v1.2.3, not ${tag || 'an empty one'}.`);
  const changedFiles = lastTag
    ? // --no-renames: a renamed file counts under both names. Git then needs no file contents to say so
      // (Desktop Release checks out trees without blobs).
      run(['diff', '--name-only', '--no-renames', lastTag, commit, '--', ...PHONE_PATHS])
        .split('\n')
        .filter(Boolean)
    : [];
  return { ...decidePhone({ mode, lastTag, changedFiles }), last_tag: lastTag ?? '' };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [mode, tag, commit, ...rest] = process.argv.slice(2);
  if (!mode || !tag || rest.length > 0) {
    console.log('usage: phone-plan.mjs <auto|always|skip> <tag> [<commit>]');
    process.exitCode = 2;
  } else {
    try {
      for (const [key, value] of Object.entries(phonePlan(mode, tag, commit || 'HEAD'))) console.log(`${key}=${value}`);
    } catch (error) {
      if (!(error instanceof PlanError)) throw error;
      console.log(`::error::${error.message}`);
      process.exitCode = 1;
    }
  }
}
