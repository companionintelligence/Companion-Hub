import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { LoggerService } from '@/core/logger/logger.service';
import { detectHubContainer } from '@/modules/inference/backends/host-url.util';

/*
 * Why the Hub takes entries out of its Docker config.
 *
 * `cihub setup` and the desktop app copy the host's `~/.docker/config.json` to `/data/.docker`, without
 * the credential helpers they know to be host-only. Others get through: `desktop.exe` from a WSL
 * distro, `ecr-login`, `gcloud`. The Hub image has no credential helper at all. Docker CLI 27 pulled
 * without a helper it could not run. Docker CLI 29 refuses ("error getting credentials"), as Docker
 * Compose always has, even for a public image.
 *
 * Both writers can put a helper back while the Hub runs (the desktop app does at every launch), so the
 * config is checked again before each Docker call that may pull, not only at boot.
 */

type DockerConfig = Record<string, unknown>;

const isObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);

async function readDockerConfig(file: string): Promise<DockerConfig | null> {
  try {
    const config: unknown = JSON.parse(await fs.promises.readFile(file, 'utf8'));
    return isObject(config) ? config : null;
  } catch {
    // No config, or no valid JSON, which neither writer makes.
    return null;
  }
}

async function isOnPath(program: string, searchPath: string): Promise<boolean> {
  for (const dir of searchPath.split(path.delimiter).filter(Boolean)) {
    try {
      await fs.promises.access(path.join(dir, program), fs.constants.X_OK);
      return true;
    } catch {
      // Not in this folder.
    }
  }
  return false;
}

/** Gives `to` the owner of `from`. Whoever ran `cihub setup` must still be able to write the config when the Hub runs as root. */
async function copyOwner(from: string, to: string): Promise<void> {
  try {
    const { uid, gid } = await fs.promises.stat(from);
    await fs.promises.chown(to, uid, gid);
  } catch {
    // Only root can give a file away. Any other user keeps the file it wrote.
  }
}

/**
 * Takes out of `<configDir>/config.json` every credential helper whose program is not on `searchPath`,
 * and returns their names. Everything else stays: the inline sign-ins in `auths`, `proxies`, and a helper
 * an operator's own image or mount does provide. A config that names no missing helper is not written.
 */
export async function dropMissingCredentialHelpers(configDir: string, searchPath: string): Promise<string[]> {
  const file = path.join(configDir, 'config.json');
  const config = await readDockerConfig(file);
  if (!config) return [];

  const missing = new Set<string>();
  // Docker reads an empty name as "no helper, use `auths`", so that one stays.
  const isMissing = async (helper: unknown): Promise<boolean> => {
    if (typeof helper !== 'string' || helper === '' || (await isOnPath(`docker-credential-${helper}`, searchPath))) return false;
    missing.add(helper);
    return true;
  };

  if (await isMissing(config.credsStore)) delete config.credsStore;
  if (isObject(config.credHelpers)) {
    for (const [registry, helper] of Object.entries(config.credHelpers)) {
      if (await isMissing(helper)) delete config.credHelpers[registry];
    }
  }
  if (missing.size === 0) return [];

  // Renamed into place, so a Docker call that starts meanwhile never reads half a config.
  const temporary = `${file}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    await fs.promises.writeFile(temporary, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
    await copyOwner(file, temporary);
    await fs.promises.rename(temporary, file);
  } catch (error) {
    await fs.promises.rm(temporary, { force: true }).catch(() => undefined);
    throw error;
  }
  return [...missing];
}

/** {@link dropMissingCredentialHelpers} for the config this Hub's own Docker calls read. Logs a failure instead of throwing it. */
export async function repairHubDockerConfig(logger: Pick<LoggerService, 'warn'>): Promise<void> {
  const configDir = process.env.DOCKER_CONFIG;
  // Only the copy made for the Hub container. A backend run from source uses the developer's own config.
  if (!configDir || !detectHubContainer()) return;

  try {
    const dropped = await dropMissingCredentialHelpers(configDir, process.env.PATH ?? '');
    if (dropped.length > 0) {
      logger.warn(
        `Removed credential helpers from ${configDir}/config.json because this image does not have them, and Docker would refuse to pull: ${dropped.join(', ')}`,
      );
    }
  } catch (error) {
    logger.warn(
      `Could not take missing credential helpers out of ${configDir}/config.json, so Docker may refuse to pull: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

/** The name Docker keeps a Docker Hub sign-in under. */
const DOCKER_HUB = 'https://index.docker.io/v1/';

/**
 * Whether the Docker config an app's Compose reads may hold a Docker Hub sign-in. The Hub's own download
 * never sends one, so Docker Hub can refuse that download and still give Compose the image.
 */
export async function composeMaySignInToDockerHub(): Promise<boolean> {
  const configDir = process.env.DOCKER_CONFIG || path.join(os.homedir(), '.docker');
  const config = await readDockerConfig(path.join(configDir, 'config.json'));
  if (!config) return false;
  // What a credential store holds only its program can tell.
  if (config.credsStore) return true;
  return [config.auths, config.credHelpers].some((entries) => isObject(entries) && Boolean(entries[DOCKER_HUB]));
}
