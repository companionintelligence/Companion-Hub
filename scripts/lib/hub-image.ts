/**
 * Downloading the Hub image, so that a release tag gives the image Companion Intelligence signed.
 *
 * A tag on GHCR can be moved by whoever can push there. So for a release (`:0.3.30`) and for the newest
 * one (`:latest`), the digest comes from the release's signed manifest, Docker pulls that digest, and
 * the image gets the tag on this computer only (docs/adr/006-signed-catalog-and-install.md). Compose
 * then has to run with `--pull missing`, or a `pull_policy: always` fetches the tag from GHCR again.
 *
 * `:dev` and `:staging` move with every deploy, which signs nothing. They stay plain pulls, and the
 * line printed for them says so. A digest, or an image from another repository, is the owner's choice.
 */
import { usageAndExit } from './cli-args.js';
import { HUB_IMAGE_VAR, readDeclaredHubImage } from './cli-image-pin.js';
import { runBestEffort, runCapture } from './cli-proc.js';
import { BASE_COMMAND } from './cli-types.js';
import { cliFail, cliOk, cliWarn, printMessageBox } from './cli-ui.js';
import { HUB_CONTAINER_NAMES, HUB_IMAGE_REPO } from './fleet-image.js';
import { newestSignedRelease, signedRelease, UnsignedReleaseError } from './signed-cihub.js';

type Env = Record<string, string | undefined>;

export type HubImageKind =
  /** `ci-hub:0.3.30`, or `v0.3.30`. */
  | { kind: 'release'; version: string }
  /** `ci-hub:latest`, or no tag at all. */
  | { kind: 'newest-release' }
  /** Any other tag of ours: `dev`, `staging`. */
  | { kind: 'development'; tag: string }
  /** A digest, or somebody else's repository. */
  | { kind: 'own-choice' };

export function hubImageKind(reference: string): HubImageKind {
  if (reference === HUB_IMAGE_REPO) return { kind: 'newest-release' };
  if (reference.includes('@') || !reference.startsWith(`${HUB_IMAGE_REPO}:`)) return { kind: 'own-choice' };
  const tag = reference.slice(HUB_IMAGE_REPO.length + 1);
  if (tag === 'latest') return { kind: 'newest-release' };
  const version = /^v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/.exec(tag)?.[1];
  return version ? { kind: 'release', version } : { kind: 'development', tag };
}

export interface HubImagePlan {
  reference: string;
  /** What Docker pulls: the signed digest, or `reference` itself where nothing is signed. */
  pull: string;
  /** Which release was signed, or that nothing was, for the operator. */
  line: string;
}

/** Throws {@link UnsignedReleaseError} when nothing signed vouches for a release's image, and another error when that can't be told. */
export async function planHubImage(reference: string): Promise<HubImagePlan> {
  const image = hubImageKind(reference);
  if (image.kind === 'own-choice') return { reference, pull: reference, line: cliOk(`${reference}, as set`) };
  if (image.kind === 'development') {
    return {
      reference,
      pull: reference,
      line: cliWarn(`:${image.tag} is a development image. Companion Intelligence signs releases only, so nothing checks who published it`),
    };
  }
  const release = image.kind === 'release' ? await signedRelease(image.version) : await newestSignedRelease();
  if (release.image?.repository !== HUB_IMAGE_REPO) {
    throw new UnsignedReleaseError(`release ${release.version} is from before the Hub image was signed`);
  }
  return {
    reference,
    pull: `${HUB_IMAGE_REPO}@${release.image.digest}`,
    line: cliOk(`release ${release.version}, signed by Companion Intelligence`),
  };
}

/**
 * The services `docker compose pull` may fetch, so that it leaves the Hub's tag to {@link pullPlannedHubImage}.
 * Empty, which means all of them, when compose can't list them; the same problem then stops the pull itself.
 */
export function servicesBesidesHub(composeArgs: string[], env: Env): string[] {
  const listed = runCapture('docker', [...composeArgs, 'config', '--services'], env);
  if (!listed.ok) return [];
  return listed.stdout.split(/\s+/).filter((service) => service && !(HUB_CONTAINER_NAMES as readonly string[]).includes(service));
}

/** Pulls what the plan names and gives it the tag compose looks for. */
export function pullPlannedHubImage(plan: HubImagePlan, env: Env = {}, cwd?: string): boolean {
  if (!runBestEffort('docker', ['pull', plan.pull], env, cwd)) return false;
  return plan.pull === plan.reference || runBestEffort('docker', ['tag', plan.pull, plan.reference], env, cwd);
}

/**
 * `cihub pull-image <image>`, for a script that runs compose itself (scripts/updater/update.sh). A shell
 * can't check the signatures: no openssl before 3.5 knows SLH-DSA.
 */
export async function runPullImageCommand(args: string[]): Promise<void> {
  const [reference] = args;
  if (!reference || reference.startsWith('-') || args.length > 1) usageAndExit(`Usage: ${BASE_COMMAND} pull-image <image>`);
  try {
    const plan = await planHubImage(reference);
    console.log(plan.line);
    if (pullPlannedHubImage(plan)) return;
  } catch (error) {
    console.error(cliFail(`${error instanceof Error ? error.message : String(error)}, so ${reference} was not downloaded`));
  }
  process.exitCode = 1;
}

/**
 * Has the Hub image that compose will look for ready before `docker compose up`, so compose never fetches
 * a tag itself. Without `refresh`, an image that is here already is left alone.
 *
 * When it can't be downloaded or nobody signed it, a copy that is here still starts, and the box says why
 * it was not renewed. Without one the answer is false: compose would pull the tag unchecked.
 */
export async function ensureHubImage(envFile: string, { refresh, env = {}, cwd }: { refresh: boolean; env?: Env; cwd?: string }): Promise<boolean> {
  // Compose's own order. Without any, the seeded compose runs `:latest`.
  const reference = (env[HUB_IMAGE_VAR] ?? process.env[HUB_IMAGE_VAR] ?? readDeclaredHubImage(envFile))?.trim() || `${HUB_IMAGE_REPO}:latest`;
  const isHere = () => runCapture('docker', ['image', 'inspect', '--format', '{{.Id}}', reference], env).ok;
  // A digest names one image for good, and compose pulls it by that digest.
  if (reference.includes('@sha256:') || (!refresh && isHere())) return true;

  let reason: string;
  try {
    const plan = await planHubImage(reference);
    console.log(plan.line);
    if (pullPlannedHubImage(plan, env, cwd)) return true;
    reason = `Docker could not download ${plan.pull}.`;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    reason = `${message.charAt(0).toUpperCase()}${message.slice(1)}.`;
  }
  if (isHere()) {
    printMessageBox(
      'Image not refreshed',
      [reason, `Starting the copy of ${reference} already on this machine. It may be older than the tag it carries.`],
      'yellow',
    );
    return true;
  }
  printMessageBox('Hub image not downloaded', [reason, `There is no copy of ${reference} on this machine, so it can't be started.`], 'red');
  return false;
}
