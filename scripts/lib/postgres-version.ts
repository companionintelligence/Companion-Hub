/**
 * Which PostgreSQL the Hub's database starts on.
 *
 * PostgreSQL starts only on files its own major version made. So what is in the database's volume
 * decides, not the env file: that can be lost, written anew, or left over from a Hub that was reset.
 * A Hub without a database yet gets NEW_HUB_POSTGRES_VERSION. The answer goes into the env file,
 * where every compose call reads it. The desktop app decides the same way, in
 * `packages/desktop/src-tauri/src/hub_manager/database_version.rs`.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { envSwitchValue, parseEnvFile, removeEnvVar, upsertEnvVar } from '../env-file.js';
import { colorize } from './cli-ui.js';

export const POSTGRES_VERSION_VAR = 'CI_HUB_POSTGRES_VERSION';
/** What a database that doesn't exist yet is made with. */
export const NEW_HUB_POSTGRES_VERSION = 14;
/**
 * What docker-compose.prod.yml falls back to. It made every database from before the variable, so an
 * env file says nothing about this version.
 */
export const DEFAULT_POSTGRES_VERSION = 14;

const DATABASE_VOLUME = 'ci_hub_pgdata';
/**
 * Reads the volume. Any image with a shell would do. This one runs in every Hub whatever its
 * database's version, so a Hub that has run before needs no download for it.
 */
const READER_IMAGE = 'rabbitmq:4-alpine';
/**
 * Answers with its exit status, which the desktop app's WSL2 engine keeps while it loses what
 * `docker run` prints: the major version in PG_VERSION, 3 for a folder with nothing in it, anything
 * else for no answer.
 */
export const READ_VERSION_SCRIPT =
  '[ -s "$1/PG_VERSION" ] && exit "$(cat "$1/PG_VERSION")"; files=$(ls -A "$1") || exit 4; [ -n "$files" ] && exit 4; exit 3';
const NOTHING_IN_FOLDER = 3;

export type DockerRunner = (args: string[]) => { status: number | null; stdout: string };

/** The versions that number themselves with one number, as PostgreSQL has done since 10. Docker's own exit statuses are outside this range. */
const isMajorVersion = (version: number): boolean => Number.isInteger(version) && version >= 10 && version <= 99;

/**
 * What made the files the Hub's database runs on: a major version, `none` when there is no database
 * yet, or `unknown` when Docker didn't answer or the files don't say. `docker run -v` creates a volume
 * it doesn't find, so the volume is looked up first. The filter only keeps that list short: engines
 * differ in whether it is a pattern or plain text, so the whole name is compared here.
 */
export function readDatabaseFiles(docker: DockerRunner): number | 'none' | 'unknown' {
  const listed = docker(['volume', 'ls', '-q', '--filter', `name=${DATABASE_VOLUME}`]);
  if (listed.status !== 0) return 'unknown';
  if (!listed.stdout.split('\n').some((name) => name.trim() === DATABASE_VOLUME)) return 'none';
  const mount = `${DATABASE_VOLUME}:/pgdata:ro`;
  const { status } = docker(['run', '--rm', '--network', 'none', '-v', mount, READER_IMAGE, 'sh', '-c', READ_VERSION_SCRIPT, 'sh', '/pgdata']);
  if (status === NOTHING_IN_FOLDER) return 'none';
  return status !== null && isMajorVersion(status) ? status : 'unknown';
}

/** The version an env file names, or undefined when it names none. */
function versionInEnvFile(envFile: string): number | undefined {
  const version = Number(envSwitchValue(parseEnvFile(envFile)[POSTGRES_VERSION_VAR]));
  return isMajorVersion(version) ? version : undefined;
}

/** Whether a stack takes the version from the env file. One installed before the variable names its image outright. */
function takesPostgresVersion(composeFile: string): boolean {
  try {
    return readFileSync(composeFile, 'utf-8').includes(`\${${POSTGRES_VERSION_VAR}`);
  } catch {
    return false;
  }
}

/**
 * Settles which PostgreSQL the database starts on and writes it to the env files. Call it before any
 * compose call that can create or recreate `ci-hub-db`, and hand compose the variables it returns: one
 * left in this shell would win over the env file.
 *
 * Without an answer from Docker the version the env file names stays: a Hub that runs today must not
 * stop because its Docker can't be asked.
 */
export function settlePostgresVersion(input: {
  /** All of the Hub's env files. An installed Hub has two that are meant to match. */
  envFiles: readonly string[];
  composeFiles: readonly string[];
  /** The folder the paths above are relative to. */
  cwd?: string;
  /** What compose gets, so both ask the same Docker engine. */
  env?: Record<string, string | undefined>;
  docker?: DockerRunner;
}): Record<string, string> {
  const { cwd = process.cwd(), env = {} } = input;
  const inCwd = (file: string) => path.resolve(cwd, file);
  if (!input.composeFiles.map(inCwd).some(takesPostgresVersion)) return {};

  const docker: DockerRunner =
    input.docker ??
    ((args) => {
      // The messages go to the terminal: they show a download, or why Docker refused.
      const result = spawnSync('docker', args, { encoding: 'utf-8', stdio: ['ignore', 'pipe', 'inherit'], env: { ...process.env, ...env } });
      return { status: result.status, stdout: result.stdout ?? '' };
    });

  const envFiles = input.envFiles.map(inCwd).filter((file) => existsSync(file));
  const named = envFiles.map(versionInEnvFile).find((version) => version !== undefined) ?? DEFAULT_POSTGRES_VERSION;
  const files = readDatabaseFiles(docker);
  if (files === 'unknown') {
    console.log(colorize(`Could not see which PostgreSQL made the Hub's database, so it starts on ${named} as before.`, 'yellow'));
  }
  const version = files === 'none' ? NEW_HUB_POSTGRES_VERSION : files === 'unknown' ? named : files;
  for (const file of envFiles) {
    if (version === DEFAULT_POSTGRES_VERSION) removeEnvVar(file, POSTGRES_VERSION_VAR);
    else upsertEnvVar(file, POSTGRES_VERSION_VAR, String(version));
  }
  return { [POSTGRES_VERSION_VAR]: String(version) };
}
