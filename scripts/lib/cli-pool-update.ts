/**
 * `cihub pool update` — pull the published image and redeploy, without a build toolchain.
 *
 * `cihub up`/`cihub setup` always pass `--build` (see `runDockerComposeUp` in cli-lifecycle.ts),
 * which is right for `local` (source dev, no `image:` to pull). `getComposeFiles` (cli-compose-env.ts)
 * now layers `docker-compose.dev-image.yml` onto `dev`/`staging`/`prod` alike whenever the matching
 * env file sets `CI_HUB_IMAGE`, so a node that has pinned that var already gets a pull instead of a
 * from-source build. This command covers what that doesn't: a fleet node with `CI_HUB_IMAGE` unset
 * entirely, which still falls back to building — something a node with no GitHub Packages token
 * cannot do at all (that gap is documented history: `docker save | docker load`, 497 MB, by hand,
 * per node). It never builds and never touches the git checkout beyond a fast-forward it is certain
 * cannot lose anything.
 */
import { existsSync } from 'node:fs';
import path from 'node:path';
import { buildComposeBaseArgs } from './hub-context.js';
import { composeArgsFromIdentity, type ComposeIdentity } from './compose-discovery.js';
import { runCapture } from './cli-proc.js';
import type { HubEnv } from './cli-types.js';
import { HUB_IMAGE_REPO } from './fleet-image.js';

/**
 * The one compose file this whole command exists to route around: `docker-compose.prod.yml`
 * declares the `ci-hub` service `build:`-only, no `image:` at all, so `docker compose pull` has
 * nothing to fetch and `up` falls back to a from-source build. `getComposeFiles` (cli-compose-env.ts)
 * already layers `docker-compose.dev-image.yml` for this when the env file sets `CI_HUB_IMAGE`, but
 * a fleet node running `prod` with that var unset has nothing to key off. This overlay is
 * env-agnostic and always applied so `pool update` gets a pull path regardless of whether
 * `CI_HUB_IMAGE` is set, defaulting the tag to the env being updated (see `resolvePoolUpdateImage`).
 */
const PULL_IMAGE_OVERLAY = 'docker-compose.pull-image.yml';

export interface GitUpdateFacts {
  /** False outside a git checkout entirely, e.g. a pure appliance install. */
  isRepo: boolean;
  /** Null when detached HEAD. */
  branch: string | null;
  /** True on any uncommitted change, staged or not, tracked or not — `git status --porcelain` non-empty. */
  dirty: boolean;
}

export type GitUpdateDecision = { action: 'pull' } | { action: 'skip'; reason: string };

/**
 * Pure decision: given the facts, is a fast-forward pull of `dev` certain to be lossless?
 *
 * Deliberately conservative — this only ever fast-forwards a clean checkout that is already on
 * `dev`. Anything else (dirty tree, a feature branch, no repo at all) is left alone and reported,
 * never reset or stashed on the operator's behalf: CLAUDE.md's multi-agent safety rule is a hard
 * "never without explicit confirmation" for any destructive git command, and there is no way for
 * this command to tell "safe to discard" from "the operator's in-progress work" from here.
 */
export function decideGitUpdate(facts: GitUpdateFacts): GitUpdateDecision {
  if (!facts.isRepo) return { action: 'skip', reason: 'not a git checkout — nothing to update here' };
  if (facts.dirty) {
    return {
      action: 'skip',
      reason: 'working tree has uncommitted changes — commit, stash, or discard them yourself first so a pull cannot lose anything',
    };
  }
  if (facts.branch !== 'dev') {
    return {
      action: 'skip',
      reason: `on branch '${facts.branch ?? '(detached HEAD)'}', not dev — switch manually if you want this checkout tracking dev`,
    };
  }
  return { action: 'pull' };
}

/** Impure half: reads the facts `decideGitUpdate` needs, from whatever directory the CLI is running in. */
export function gatherGitUpdateFacts(cwd: string = process.cwd()): GitUpdateFacts {
  const isRepo = runCapture('git', ['-C', cwd, 'rev-parse', '--is-inside-work-tree']).ok;
  if (!isRepo) return { isRepo: false, branch: null, dirty: false };
  const branch = runCapture('git', ['-C', cwd, 'branch', '--show-current']).stdout || null;
  const dirty = runCapture('git', ['-C', cwd, 'status', '--porcelain']).stdout !== '';
  return { isRepo: true, branch, dirty };
}

/**
 * Append the pull-image overlay when it is actually reachable from `cwd` — a bare relative
 * filename, same convention `getComposeFiles` uses for every other compose file, so it resolves
 * correctly for a checkout run from its own root. An appliance install's data dir has its own
 * *seeded copies* of the base compose files and never this one, so absence here is expected on
 * that path, not an error: skip it and let the caller report why, rather than handing `docker
 * compose` a `-f` argument that does not exist.
 */
export function composeFilesForPoolUpdate(cwd: string, baseComposeFiles: string[]): { files: string[]; overlayApplied: boolean } {
  if (!existsSync(path.join(cwd, PULL_IMAGE_OVERLAY))) return { files: baseComposeFiles, overlayApplied: false };
  return { files: [...baseComposeFiles, PULL_IMAGE_OVERLAY], overlayApplied: true };
}

/**
 * The running stack, with the pull-image overlay among its compose files.
 *
 * Those files are the ones it was last started from, not this checkout's defaults. A stack started from a
 * checkout's `docker-compose.prod.yml` alone has nothing that names an image, so `up --no-build` looked for
 * `ci-hub-ci-hub:latest` and stopped (2026-12-29). The overlay sits next to that file. A seeded compose
 * file has none next to it, and names the image itself.
 */
export function withPullImageOverlay(identity: ComposeIdentity | null): ComposeIdentity | null {
  const [base] = identity?.configFiles ?? [];
  if (!identity || !base) return identity;
  const overlay = path.join(path.dirname(base), PULL_IMAGE_OVERLAY);
  if (identity.configFiles.includes(overlay) || !existsSync(overlay)) return identity;
  return { ...identity, configFiles: [...identity.configFiles, overlay] };
}

/** Where the image this command deploys came from — printed, because the wrong source is a downgrade. */
export type PoolUpdateImageSource = 'process-env' | 'env-file' | 'channel-default';

/**
 * The image this command deploys, and which of three sources decided it.
 *
 * The middle source is the fix. `run()` passes `CI_HUB_IMAGE` into the compose child's
 * *environment*, and Docker Compose gives the process environment precedence over `--env-file` — so
 * whatever this function returns silently overrides the pin in the env file compose was handed.
 * Until now this function never looked at that file, so an operator's explicit digest was discarded
 * in favour of a channel tag, or of a value from some other file. On an appliance that is a
 * **downgrade**: `resolveHubContext` forces `env` to `prod` whatever argument was typed, so
 * `cihub pool update dev` fell through to the production tag.
 *
 * Precedence, and why:
 *
 * 1. `process.env.CI_HUB_IMAGE` — an operator naming a reference on the command line for this run
 *    only (`CI_HUB_IMAGE=<ref> cihub pool update`, the shape a fleet roll uses). The most explicit
 *    thing anyone can say, so it wins.
 * 2. `CI_HUB_IMAGE` in the env file compose actually reads — the node's standing pin, and exactly
 *    the value compose would have used had this command not overridden it. Honouring it is the
 *    whole point: a pin the operator wrote must not lose to a tag nobody chose.
 * 3. The tag for the environment. Last resort, for a node that pins nothing at all.
 */
export function resolvePoolUpdateImage(input: { env: HubEnv; processValue: string | undefined; envFileValue: string | undefined }): {
  image: string;
  source: PoolUpdateImageSource;
} {
  const fromProcess = input.processValue?.trim();
  if (fromProcess) return { image: fromProcess, source: 'process-env' };
  const fromFile = input.envFileValue?.trim();
  if (fromFile) return { image: fromFile, source: 'env-file' };
  // Production releases go out as `:latest`; there is no `:prod`.
  return { image: `${HUB_IMAGE_REPO}:${input.env === 'prod' ? 'latest' : input.env}`, source: 'channel-default' };
}

/** How the chosen image is described on the line `pool update` prints before it pulls. */
export function describeImageSource(source: PoolUpdateImageSource, envFile: string): string {
  switch (source) {
    case 'process-env':
      return 'from CI_HUB_IMAGE in this command\u2019s environment';
    case 'env-file':
      return `pinned in ${envFile}`;
    case 'channel-default':
      return `no CI_HUB_IMAGE in ${envFile}, so falling back to the channel tag`;
  }
}

/** `docker compose ... pull` / `... up -d --remove-orphans`, sharing the same base args as every other lifecycle command. */
export function buildPoolUpdateComposeArgs(
  envFileName: string,
  composeFiles: string[],
  identity: ComposeIdentity | null = null,
): { pullArgs: string[]; upArgs: string[] } {
  // Prefer the stack that is actually running over the one this checkout would have created. On a
  // machine this CLI installed the two agree and nothing changes; on a drifted one they do not, and
  // the assumptions lose in four distinct ways — see compose-discovery.ts for the measured list.
  const base = identity
    ? composeArgsFromIdentity(identity, { project: 'ci-hub', envFiles: [envFileName], configFiles: composeFiles })
    : buildComposeBaseArgs(envFileName, composeFiles);
  return {
    pullArgs: [...base, 'pull'],
    // `--no-build` because the published image IS the artifact being deployed. Two fleet nodes carry
    // a compose file with a build stanza and no npm auth token, so an update that is allowed to fall
    // back to building fails on `pnpm install --frozen-lockfile` instead of pulling the image that
    // was already built for them. `--pull missing` because the image is here by now, checked: the
    // overlay's `pull_policy: always` would fetch the tag again and run whatever it names (hub-image.ts).
    upArgs: [...base, 'up', '-d', '--remove-orphans', '--no-build', '--pull', 'missing'],
  };
}

/**
 * The env files whose RABBITMQ_PASSWORD `pool update` makes sure of before compose reads them.
 *
 * The prod compose requires the password from the env file, and `admin` is a credential every
 * install shared (Companion-Hub#884). A checkout node whose env file was copied from `.env.example`
 * has no RABBITMQ_PASSWORD, so after the fast-forward to dev its compose would stop at
 * "RABBITMQ_PASSWORD must be set". These are the files compose is handed (the running stack's own
 * when it records them, otherwise this context's), plus both appliance env files, which the CLI
 * keeps the same. The caller skips any that do not exist.
 */
export function poolUpdateRabbitmqEnvFiles(input: {
  identity: ComposeIdentity | null;
  envFile: string;
  applianceEnvFiles?: readonly string[];
}): string[] {
  const composeEnvFiles = input.identity?.envFiles.length ? input.identity.envFiles : [input.envFile];
  return [...new Set([...composeEnvFiles, ...(input.applianceEnvFiles ?? [])])];
}

/** The subset of a running container's identity that says WHICH build it is. */
export interface UpdatedImageFacts {
  /** `org.opencontainers.image.revision` — the commit the image was built from. */
  revision: string | null;
  /** `org.opencontainers.image.created` — when it was built. */
  imageCreatedIso: string | null;
}

/**
 * Did the redeploy actually change the image, and can we tell?
 *
 * `pool update` used to report success on liveness alone: `/api/health` answered, so the update
 * "worked". But every node runs a floating tag, and a pull that fetched nothing followed by an `up`
 * that recreated nothing answers health exactly like a real update does. On 2026-09-17 that
 * ambiguity cost a fleet roll several hours — a node whose registry DNS was dead silently kept its
 * old image while every command reported fine, and two others quietly redeployed a CACHED `:dev`
 * from days earlier. The tag proves nothing; the revision is what distinguishes two builds.
 *
 * Returns `warn: true` when the image did not move, or when this build stamps no revision to compare
 * — "cannot tell" is a different answer from "unchanged", and both are different from success.
 */
export function describeImageChange(
  before: UpdatedImageFacts | null,
  after: UpdatedImageFacts | null,
): { changed: boolean; warn: boolean; line: string } {
  const short = (rev: string | null): string => (rev ? rev.slice(0, 9) : 'unknown');
  if (after === null) {
    return { changed: false, warn: true, line: 'could not read the running container after redeploy, so the image it ended on is unverified' };
  }
  if (before === null) {
    return { changed: true, warn: false, line: `Hub container created on image ${short(after.revision)}` };
  }
  if (before.revision !== null && after.revision !== null) {
    return before.revision === after.revision
      ? {
          changed: false,
          warn: true,
          line: `image did NOT change — still ${short(after.revision)}. The pull fetched nothing new; the tag may not have moved, or this node could not reach the registry.`,
        }
      : { changed: true, warn: false, line: `image ${short(before.revision)} → ${short(after.revision)}` };
  }
  // No revision label on one side or the other: fall back to build time, and say that is what it is.
  if (before.imageCreatedIso && after.imageCreatedIso && before.imageCreatedIso !== after.imageCreatedIso) {
    return { changed: true, warn: false, line: `image rebuilt ${before.imageCreatedIso} → ${after.imageCreatedIso} (no revision label to compare)` };
  }
  return {
    changed: false,
    warn: true,
    line: 'could not tell whether the image changed — this build stamps no org.opencontainers.image.revision to compare',
  };
}
