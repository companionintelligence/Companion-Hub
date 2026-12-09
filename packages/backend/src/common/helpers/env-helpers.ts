import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parsePersistedSettings } from '@/app.dto';
import { type LogLevel, LoggerService } from '@/core/logger/logger.service';
import { EnvUtils } from '@/modules/env/env.utils';
import dotenv from 'dotenv';
import {
  DATA_DIR,
  DEFAULT_POSTGRES_HOST,
  DEFAULT_POSTGRES_DBNAME,
  DEFAULT_POSTGRES_USERNAME,
  DEFAULT_POSTGRES_PORT,
  DEFAULT_RABBITMQ_HOST,
  DEFAULT_RABBITMQ_USERNAME,
  DEFAULT_RABBITMQ_PASSWORD,
  DEFAULT_FORWARD_AUTH_URL,
  DEFAULT_DNS_IP,
  DEFAULT_TZ,
  DEFAULT_CI_CLOUD_URL,
  DEFAULT_PUBLIC_DOMAIN,
  DEFAULT_DEMO_MODE,
  DEFAULT_DISABLE_PASSWORD_RESET,
  DEFAULT_GUEST_DASHBOARD,
  DEFAULT_ALLOW_ERROR_MONITORING,
  DEFAULT_PERSIST_TRAEFIK_CONFIG,
  DEFAULT_QUEUE_TIMEOUT_IN_MINUTES,
  DEFAULT_MAX_BACKUPS,
  DEFAULT_ADVANCED_SETTINGS,
  DEFAULT_LOG_LEVEL,
  DEFAULT_EXPERIMENTAL_INSECURE_COOKIE,
  DEFAULT_THEME_COLOR,
  DEFAULT_LOCAL_DOMAIN,
} from '../constants';
import { quarantineStalePath } from './bind-mount-helpers';
import { canonicalTimeZone, getHostTimeZone } from './timezone-helpers';

/**
 * The seed every derived secret comes from: JWT_SECRET and the forward-auth secret when the
 * environment does not set them, and each app's generated passwords (`EnvUtils.createRandomString`).
 * Anyone who can read it can recompute all of them, so it is created at PRIVATE_STATE_FILE_MODE and
 * an existing one is restricted on every boot. It used to be created with the default mode, 0644.
 */
const generateSeed = async (log: StateFileLog) => {
  const seedFilePath = path.join(DATA_DIR, 'state', 'seed');
  if (!fs.existsSync(seedFilePath)) {
    const randomBytes = crypto.randomBytes(32);
    const seed = randomBytes.toString('hex');
    await fs.promises.writeFile(seedFilePath, seed, { mode: PRIVATE_STATE_FILE_MODE }).catch(rethrowDataFileDenied(seedFilePath));
    return;
  }
  await restrictStateFileMode(seedFilePath, log);
};

/**
 * Prefers host-probe architecture because emulated containers can report an
 * architecture that does not match the images Docker runs.
 */
const readHostProbeArchitecture = (): 'arm64' | 'amd64' | null => {
  const candidates = [path.join(DATA_DIR, 'state', 'hardware', 'host_metrics.json'), path.join(DATA_DIR, 'state', 'hardware', 'host_system.json')];

  for (const filePath of candidates) {
    try {
      if (!fs.existsSync(filePath)) continue;
      const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8')) as { cpuArch?: string };
      if (parsed.cpuArch === 'arm64') return 'arm64';
      if (parsed.cpuArch === 'x86_64' || parsed.cpuArch === 'amd64') return 'amd64';
    } catch {
      // Fall back to the container architecture when probe files are unreadable.
    }
  }

  return null;
};

const getArchitecture = () => {
  const fromHost = readHostProbeArchitecture();
  if (fromHost) return fromHost;

  const arch = os.arch();

  if (arch === 'arm64') return 'arm64';
  if (arch === 'x64') return 'amd64';

  throw new Error(`Unsupported architecture: ${arch}`);
};

/**
 * Accepts Windows host paths even when the backend runs in a Linux container.
 */
const isAbsoluteHostPath = (value: string) => path.isAbsolute(value) || path.win32.isAbsolute(value);

/**
 * Resolves configuration from the process environment, settings, persisted
 * environment, then the default. New variable names take precedence over legacy aliases.
 */
/**
 * Keep legacy names readable while existing installations migrate.
 *
 * Aliases are listed oldest-first. The `RUNTIPI_*` / `TIPI_*` names are the ones
 * appliances actually have on disk — CI-OS still writes them today, in
 * `core/lib/ci-hub.sh`. They were lost in #1143 (`c88a83580`), which renamed
 * "Runtipi" to "CIHub" by substring and turned `RUNTIPI_` into `RUNCIHUB_` — a
 * prefix that was never shipped, so nothing ever set it and this whole fallback
 * silently stopped resolving. The `RUNCIHUB_*` / `CIHUB_*` spellings are kept
 * because they have been in released builds since v0.2.60 and cost nothing.
 */
const LEGACY_ENV_MAP: Record<string, readonly string[]> = {
  CI_HUB_STATE_PATH: ['RUNTIPI_STATE_PATH', 'RUNCIHUB_STATE_PATH'],
  CI_HUB_APP_DATA_PATH: ['RUNTIPI_APP_DATA_PATH', 'RUNCIHUB_APP_DATA_PATH'],
  CI_HUB_FORWARD_AUTH_URL: ['RUNTIPI_FORWARD_AUTH_URL', 'RUNCIHUB_FORWARD_AUTH_URL'],
  CI_HUB_DATA_DIR: ['TIPI_DATA_DIR', 'CIHUB_DATA_DIR'],
  CI_HUB_APP_DIR: ['TIPI_APP_DIR', 'CIHUB_APP_DIR'],
  CI_HUB_APP_DATA_DIR: ['TIPI_APP_DATA_DIR', 'CIHUB_APP_DATA_DIR'],

  CI_HUB_MEDIA_PATH: ['RUNTIPI_MEDIA_PATH', 'RUNCIHUB_MEDIA_PATH'],
  CI_HUB_REPOS_PATH: ['RUNTIPI_REPOS_PATH', 'RUNCIHUB_REPOS_PATH'],
  CI_HUB_APPS_PATH: ['RUNTIPI_APPS_PATH', 'RUNCIHUB_APPS_PATH'],
  CI_HUB_LOGS_PATH: ['RUNTIPI_LOGS_PATH', 'RUNCIHUB_LOGS_PATH'],
  CI_HUB_USER_CONFIG_PATH: ['RUNTIPI_USER_CONFIG_PATH', 'RUNCIHUB_USER_CONFIG_PATH'],
  CI_HUB_BACKUPS_PATH: ['RUNTIPI_BACKUPS_PATH', 'RUNCIHUB_BACKUPS_PATH'],
};

const legacyKeysFor = (key: string): readonly string[] => LEGACY_ENV_MAP[key] ?? [];

const envValue = (key: string): string | undefined => {
  const val = process.env[key];
  return val !== undefined && val !== '' ? val : undefined;
};

function resolve(
  key: string,
  opts: {
    envMap: Map<string, string>;
    settingsVal?: string | undefined;
    fallback: string;
  },
): string {
  const current = envValue(key);
  if (current !== undefined) {
    return current;
  }
  const legacyKeys = legacyKeysFor(key);
  for (const legacyKey of legacyKeys) {
    const legacy = envValue(legacyKey);
    if (legacy !== undefined) {
      return legacy;
    }
  }
  if (opts.settingsVal !== undefined && opts.settingsVal !== '') {
    return opts.settingsVal;
  }
  const persisted = opts.envMap.get(key);
  if (persisted !== undefined && persisted !== '') {
    return persisted;
  }
  for (const legacyKey of legacyKeys) {
    const legacyPersisted = opts.envMap.get(legacyKey);
    if (legacyPersisted !== undefined && legacyPersisted !== '') {
      return legacyPersisted;
    }
  }
  return opts.fallback;
}

function processEnvHasValue(key: string): boolean {
  if (envValue(key) !== undefined) {
    return true;
  }
  return legacyKeysFor(key).some((legacyKey) => envValue(legacyKey) !== undefined);
}

function boolStr(val: boolean | undefined): string | undefined {
  return typeof val === 'boolean' ? String(val) : undefined;
}

/**
 * Error-reporting consent: the user's saved `allowErrorMonitoring` choice, and nothing else. It is
 * decided here for `generateSystemEnvFile` and `ConfigurationService.configure()` alike, so the env
 * file and the running config cannot disagree.
 *
 * With no saved choice this returns `undefined` (unset), whatever `ALLOW_ERROR_MONITORING` says. The
 * variable is not a choice, so it must never turn reporting on. A saved choice is never overridden
 * by it either.
 *
 * `CI_LOCAL_ONLY=true` and `CI_TELEMETRY=off` sit above the saved choice, in
 * `core/error-reporting/telemetry-consent.ts`. They can only turn reporting off, and the UI cannot
 * undo them.
 */
export function resolveAllowErrorMonitoring(setting: boolean | undefined): boolean | undefined {
  return typeof setting === 'boolean' ? setting : undefined;
}

/**
 * The zone this Hub's own address is built on (`hub-<slug>.<DOMAIN>`), and the ONLY place its
 * precedence is decided. `generateSystemEnvFile` and `ConfigurationService.configure()` both call
 * it, the same arrangement as {@link resolveAllowErrorMonitoring}.
 *
 * Portal tells the Hub its zone when it pairs, and `setDomain` keeps it in settings.json as
 * `portalDomain`. That wins over `DOMAIN` from the environment, which is NOT the env-first order
 * `resolve()` gives every other key. A container's environment is the data env file as it was when
 * the container was created, which is before pairing, so env-first brought the pre-pairing value
 * back on every restart. Every app's sign-in then went to `hub-<slug>.companionintelligence.com`,
 * a name Portal never published, because the Hub was on `ci0.pw` (CI-Hub#1894).
 *
 * A Hub paired before `portalDomain` existed has the zone only in the data env file, which
 * `setDomain` has always written. So on a paired Hub that file's `DOMAIN` comes next, and only
 * then the environment.
 */
export function resolveHubDomain(sources: {
  portalDomain: string | null | undefined;
  paired: boolean;
  dataEnvDomain: string | undefined;
  env: string;
}): string {
  return sources.portalDomain?.trim() || (sources.paired ? sources.dataEnvDomain?.trim() : '') || sources.env;
}

/**
 * Resolves the RabbitMQ password without silently using the development default in
 * production. Production requires an explicit value; an explicit `admin` remains
 * compatible but returns a migration warning.
 *
 * The `admin` escape hatch stays until every update path, including the in-app updater,
 * replaces `admin` (Companion-Hub#884): a Hub released before that updates itself through a
 * compose that still falls back to `admin`, so refusing it here would crash-loop unattended
 * nodes. Removing the hatch, and failing closed on `admin`, is a follow-up.
 */
export function resolveRabbitmqPassword(envMap: Map<string, string>): { password: string; warning?: string } {
  const isProduction = process.env.NODE_ENV === 'production';
  const explicit = resolve('RABBITMQ_PASSWORD', { envMap, fallback: '' });

  if (explicit) {
    if (isProduction && explicit === DEFAULT_RABBITMQ_PASSWORD) {
      return {
        password: explicit,
        warning:
          "RABBITMQ_PASSWORD is set to the weak default 'admin' in production. Set a strong, unique RABBITMQ_PASSWORD " +
          '(and match RABBITMQ_DEFAULT_PASS on the broker) — the default is a known credential. `cihub up`, `cihub pool update` ' +
          'and the desktop app replace it; a later release will refuse to start on it.',
      };
    }
    return { password: explicit };
  }

  if (isProduction) {
    throw new Error(
      'RABBITMQ_PASSWORD is not set. Production must provide an explicit RABBITMQ_PASSWORD ' +
        "instead of silently falling back to the weak default 'admin'. Set it in the environment or the Hub .env file.",
    );
  }

  return { password: DEFAULT_RABBITMQ_PASSWORD };
}

function isFsErrorWithCode(error: unknown, code: string): boolean {
  return Boolean(error && typeof error === 'object' && 'code' in error && (error as NodeJS.ErrnoException).code === code);
}

/**
 * The mode of every file in state/ that holds a credential: owner read and write, nobody else anything.
 *
 * Three files qualify. settings.json carries the host-local key (`hubLocalKey`), the Portal device
 * key (`ciHubApiKey`) and the move key. `seed` derives JWT_SECRET, the forward-auth secret and every
 * app's generated passwords. `.env.resolved` holds the resolved JWT_SECRET and RabbitMQ password in
 * plain text. The host-local key is what the claim route and the operator API accept as proof that
 * the caller can read this box's disk (`AuthController.requireDeviceKeyPrincipal`), so a copy every
 * local user can read is a way in, and one every local user can write lets them plant a key of
 * their own.
 *
 * Owner-only rather than 0640 because every legitimate reader is the owner. The container drops to
 * the uid that owns the install (docker-entrypoint.sh derives it from the config file's owner), and
 * `cihub` and the desktop app read the file on the host as that same user, or as root under sudo
 * (scripts/lib/paths.ts). Nothing reads it through the group. It is the mode /data/.env already has.
 *
 * The 0666 this replaces was meant to let a container running as someone other than the file's
 * owner write it. It could not: the container's umask trimmed it to 0644 at creation, and chmod
 * succeeds only for the owner, who needs none of the extra bits. Fixing ownership is the host's
 * job, and the desktop app and `cihub` do it with a Docker chown (scripts/heal-hub-bind-mounts.ts).
 * What the 0666 chmods here and on the host did do was leave the file world-writable: on core-2,
 * settings.json was 0666 while everything else in state/ was 0644.
 */
export const PRIVATE_STATE_FILE_MODE = 0o600;

/** The state directory itself. Group-writable, never world-writable; see `retrySettingsJsonPermissions`. */
const STATE_DIR_MODE = 0o775;

/** Where `restrictStateFileMode` reports. The Hub passes its logger; the default keeps it callable before Nest exists. */
export interface StateFileLog {
  info(message: string): void;
  warn(message: string): void;
}

const consoleStateFileLog: StateFileLog = {
  info: (message) => console.info(message),
  warn: (message) => console.warn(message),
};

/**
 * What this process has already warned it could not restrict: a file, or a whole directory whose
 * mount ignores chmod. Without it the warning would repeat on every settings write; once per
 * process is enough to act on.
 */
const unrestrictableStateFiles = new Set<string>();

const octalMode = (mode: number) => `0${mode.toString(8).padStart(3, '0')}`;

function fsErrorCode(error: unknown): string {
  return error && typeof error === 'object' && 'code' in error ? String((error as NodeJS.ErrnoException).code) : String(error);
}

/**
 * Takes group and other permissions off a credential-bearing state file, and never adds any.
 *
 * `writeFile`'s `mode` applies only when it creates the file, so one that already exists keeps
 * whatever mode it had, through every write after. Every boot and every settings write calls this
 * instead. It only clears bits, so an operator who made a file 0400 keeps 0400; the one place that
 * adds bits back is the EACCES repair in `retrySettingsJsonPermissions`, and only the owner's read
 * and write, which the Hub cannot run without.
 *
 * Never fatal. chmod works only for the owner, and a Hub that does not own the file (after a uid
 * change the host has not repaired yet) or sits on a mount that ignores chmod still has to boot. It
 * warns once, with the command that fixes it, and carries on.
 */
export async function restrictStateFileMode(filePath: string, log: StateFileLog = consoleStateFileLog): Promise<void> {
  let current: number;
  try {
    current = (await fs.promises.stat(filePath)).mode & 0o777;
  } catch (error) {
    // Nothing to restrict yet; the writer creates it at PRIVATE_STATE_FILE_MODE.
    if (isFsErrorWithCode(error, 'ENOENT')) return;
    warnOnce(
      filePath,
      `Could not read the mode of ${filePath} (${fsErrorCode(error)}), so it was not checked for other users' access. It holds credentials.`,
      log,
    );
    return;
  }

  const restricted = current & PRIVATE_STATE_FILE_MODE;
  if (restricted === current) return;

  try {
    await fs.promises.chmod(filePath, restricted);
    // Some bind mounts (a Windows data directory through Docker Desktop, for one) accept chmod
    // and change nothing. Reporting that as done would be the same false comfort this function
    // exists to remove, so check, and say it once for the directory rather than once per file:
    // it is a fact about the mount, and there the host's own permissions are what protect it.
    const after = (await fs.promises.stat(filePath)).mode & 0o777;
    if (after !== restricted) {
      const dir = path.dirname(filePath);
      warnOnce(
        `mount:${dir}`,
        `${dir} is on a mount that ignores chmod: ${path.basename(filePath)} stays ${octalMode(after)} and cannot be made ${octalMode(PRIVATE_STATE_FILE_MODE)} from inside the container. ` +
          'It holds credentials, so the host directory it lives in should be readable only by the user that runs the Hub.',
        log,
      );
      return;
    }
  } catch (error) {
    const code = fsErrorCode(error);
    const hostPath = `"$ROOT_FOLDER_HOST/state/${path.basename(filePath)}"`;
    // EPERM means someone else owns it, and a bare `sudo chmod 600` then leaves it readable only by
    // that someone: the Hub would quarantine settings.json and boot unpaired, or crash-loop on seed.
    // So the fix hands it to the Hub first.
    const fix =
      code === 'EPERM'
        ? `this process does not own it (EPERM). It holds credentials and is ${octalMode(current)}. On the host, give it to the Hub's user first, then restrict it: sudo chown ${hubOwnerForHint()} ${hostPath} && sudo chmod 600 ${hostPath}`
        : `chmod failed (${code}). It holds credentials and is ${octalMode(current)}. On the host: chmod 600 ${hostPath}`;
    warnOnce(filePath, `Could not restrict ${filePath} to ${octalMode(PRIVATE_STATE_FILE_MODE)}: ${fix}.`, log);
    return;
  }

  unrestrictableStateFiles.delete(filePath);
  log.info(
    `Restricted ${filePath} from ${octalMode(current)} to ${octalMode(restricted)}: it holds credentials, and other local users could read or write it.`,
  );
}

/**
 * This process's uid:gid, for a chown the operator runs on the host. Not when it is root: a root
 * Hub that still gets EPERM is on a mount that maps root to someone else (Docker Desktop, rootless
 * Docker, NFS root_squash), and chowning to 0:0 there is the wrong answer.
 */
function hubOwnerForHint(): string {
  const uid = typeof process.getuid === 'function' ? process.getuid() : undefined;
  const gid = typeof process.getgid === 'function' ? process.getgid() : undefined;
  return uid !== undefined && gid !== undefined && uid !== 0 ? `${uid}:${gid}` : '<hub-uid>:<hub-gid>';
}

function warnOnce(key: string, message: string, log: StateFileLog): void {
  if (unrestrictableStateFiles.has(key)) return;
  unrestrictableStateFiles.add(key);
  log.warn(message);
}

/** Repairs bind-mounted state permissions for the Hub process. */
export async function ensureHubStateDirWritable(stateDir: string): Promise<void> {
  await fs.promises.mkdir(stateDir, { recursive: true, mode: STATE_DIR_MODE });
  try {
    await fs.promises.chmod(stateDir, STATE_DIR_MODE);
  } catch {
    // Some mounts reject chmod; later writes still provide the authoritative check.
  }
}

async function retrySettingsJsonPermissions(settingsFilePath: string, stateDir: string): Promise<void> {
  // The directory gets the same mode as ensureHubStateDirWritable, not the 0777 it used to. chmod
  // only succeeds for the owner, who already has rwx at 0775, so 0777 could only ever add write for
  // every other user, and write on the directory lets them rename a settings.json of their own over
  // this one, whatever mode the file has.
  try {
    await fs.promises.chmod(stateDir, STATE_DIR_MODE);
  } catch {
    // A previous root-owned container can leave the host user without ownership.
  }
  if (fs.existsSync(settingsFilePath)) {
    try {
      // The Hub cannot run without owner read and write, so this repair may add those. It adds
      // nothing for the group or anyone else.
      await fs.promises.chmod(settingsFilePath, PRIVATE_STATE_FILE_MODE);
      return;
    } catch {
      try {
        await fs.promises.access(settingsFilePath, fs.constants.R_OK);
        // Preserve readable files for manual ownership repair.
        return;
      } catch {
        quarantineStalePath(settingsFilePath);
      }
    }
  }
}

function settingsJsonPermissionError(settingsFilePath: string, cause: unknown): Error {
  return new Error(
    `Cannot read or write ${settingsFilePath}. This usually means bind-mounted Hub data was written by a prior container running as a different user (common after Hub upgrades or Docker Desktop UID changes). Stop the Hub, fix ownership on the host data directory (for example: chown -R "$(id -u):$(id -g)" "$ROOT_FOLDER_HOST/state"), or quarantine state/settings.json and restart.`,
    { cause },
  );
}

/**
 * Names the file and the ownership repair for a boot-time file the Hub cannot access, in place of the
 * bare errno. Any other error passes through unchanged.
 */
function rethrowDataFileDenied(filePath: string): (error: unknown) => never {
  return (error: unknown): never => {
    if (isFsErrorWithCode(error, 'EACCES')) {
      throw new Error(
        `Cannot read or write ${filePath}: permission denied. This usually means bind-mounted Hub data was written by a prior container running as a different user. Stop the Hub, fix ownership on the host data directory (for example: chown -R "$(id -u):$(id -g)" "$ROOT_FOLDER_HOST"), and start it again.`,
        { cause: error },
      );
    }
    throw error;
  };
}

/**
 * Ensures settings.json exists, is readable and writable by the Hub process, and is readable by
 * nobody else.
 *
 * Every boot and every settings write come through here, which is what lets an existing file that
 * an older build or a host-side repair left at 0666 be restricted without a separate migration.
 */
export async function ensureSettingsJsonReady(settingsFilePath: string, log?: StateFileLog): Promise<void> {
  await prepareSettingsJson(settingsFilePath);
  // After the file is known to be usable, and before any caller writes a key into it.
  await restrictStateFileMode(settingsFilePath, log);
}

async function prepareSettingsJson(settingsFilePath: string): Promise<void> {
  const stateDir = path.dirname(settingsFilePath);
  await ensureHubStateDirWritable(stateDir);

  const createEmpty = async () => {
    await fs.promises.writeFile(settingsFilePath, '{}', { encoding: 'utf8', mode: PRIVATE_STATE_FILE_MODE });
  };
  // After the permission repair above, a second refusal gets the same explanation as every other one.
  const createEmptyAfterRepair = () =>
    createEmpty().catch((error: unknown) => {
      throw settingsJsonPermissionError(settingsFilePath, error);
    });

  if (!fs.existsSync(settingsFilePath)) {
    try {
      await createEmpty();
      return;
    } catch (error) {
      if (!isFsErrorWithCode(error, 'EACCES')) {
        throw error;
      }
      await retrySettingsJsonPermissions(settingsFilePath, stateDir);
      await createEmptyAfterRepair();
      return;
    }
  }

  try {
    await fs.promises.access(settingsFilePath, fs.constants.R_OK | fs.constants.W_OK);
  } catch (error) {
    await retrySettingsJsonPermissions(settingsFilePath, stateDir);
    if (!fs.existsSync(settingsFilePath)) {
      await createEmptyAfterRepair();
      return;
    }
    try {
      await fs.promises.access(settingsFilePath, fs.constants.R_OK | fs.constants.W_OK);
    } catch (retryError) {
      throw settingsJsonPermissionError(settingsFilePath, retryError ?? error);
    }
  }
}

/**
 * Writes settings.json with permission recovery for stale root-owned bind mounts.
 *
 * The content goes to a file of its own beside settings.json, which is then renamed over it, so a
 * reader, a crash or a full disk finds the old file or the new one and never part of either. Writing
 * in place truncated the file first, and two such writes that overlapped could both truncate it
 * before either wrote. When the shorter one landed last, the end of the longer one stayed behind it,
 * and the next boot could not parse the file. Callers that read the file, merge and write it back
 * still have to take turns: see `mergeSettingsToDisk`.
 */
export async function writeSettingsJsonFile(settingsFilePath: string, content: string, log?: StateFileLog): Promise<void> {
  await ensureSettingsJsonReady(settingsFilePath, log);

  try {
    await replaceSettingsJson(settingsFilePath, content);
  } catch (error) {
    if (!isFsErrorWithCode(error, 'EACCES')) {
      throw error;
    }
    await retrySettingsJsonPermissions(settingsFilePath, path.dirname(settingsFilePath));
    try {
      await replaceSettingsJson(settingsFilePath, content);
    } catch (retryError) {
      throw settingsJsonPermissionError(settingsFilePath, retryError);
    }
  }
}

/** Numbers this process's settings.json writes, so two writes never share a temporary file. */
let settingsJsonWrites = 0;

/**
 * Deletes what this module leaves beside settings.json: the `.corrupt-<time>` copies a boot keeps of
 * a file it could not parse (readSettingsJsonAtBoot), and a `.<pid>-<n>.tmp` file a crash left between
 * its write and its rename (replaceSettingsJson). Both hold the same credentials as settings.json, so
 * a factory reset that empties settings.json removes them too. Call it only while no settings.json
 * write is running, or it can take that write's temporary file.
 */
export async function removeSettingsJsonCopies(settingsFilePath: string): Promise<void> {
  const dir = path.dirname(settingsFilePath);
  const prefix = `${path.basename(settingsFilePath)}.`;
  const isCopy = (entry: string) =>
    entry.startsWith(prefix) && (entry.startsWith(`${prefix}corrupt-`) || /^\d+-\d+\.tmp$/.test(entry.slice(prefix.length)));
  const copies = (await fs.promises.readdir(dir)).filter(isCopy);
  // Every copy gets its try before a failure is reported.
  const failed = (await Promise.allSettled(copies.map((entry) => fs.promises.rm(path.join(dir, entry), { force: true })))).find(
    (result) => result.status === 'rejected',
  );
  if (failed) {
    throw failed.reason;
  }
}

async function replaceSettingsJson(settingsFilePath: string, content: string): Promise<void> {
  const temporary = `${settingsFilePath}.${process.pid}-${++settingsJsonWrites}.tmp`;
  try {
    await fs.promises.writeFile(temporary, content, { encoding: 'utf8', mode: PRIVATE_STATE_FILE_MODE });
    await flushToDisk(temporary);
    await fs.promises.rename(temporary, settingsFilePath);
  } catch (error) {
    // It holds the same credentials as settings.json.
    await fs.promises.unlink(temporary).catch(() => undefined);
    throw error;
  }
}

/**
 * fsync before the rename. Without it, a power cut or a killed VM (`wsl --shutdown`) can keep the
 * rename and lose the bytes on a filesystem that does not flush on rename by itself, which leaves an
 * empty settings.json for the next boot to replace with empty settings.
 */
async function flushToDisk(filePath: string): Promise<void> {
  const handle = await fs.promises.open(filePath, 'r+');
  try {
    await handle.sync();
  } catch (error) {
    // Some mounts cannot fsync at all. The rename still keeps a crashed process from tearing the file.
    if (!['EINVAL', 'ENOTSUP', 'ENOSYS'].some((code) => isFsErrorWithCode(error, code))) {
      throw error;
    }
  } finally {
    await handle.close();
  }
}

/**
 * Persists resolved environment when the mount permits writes. Returns false otherwise.
 *
 * The file is JWT_SECRET, the forward-auth secret and the RabbitMQ password in plain text, so it
 * gets PRIVATE_STATE_FILE_MODE like settings.json. It was 0664, which the container's umask made
 * 0644: readable by every local user, beside a /data/.env that is 0600 for the same values.
 */
export async function writeResolvedEnvFile(targetPath: string, content: string, log?: StateFileLog): Promise<boolean> {
  const stateDir = path.dirname(targetPath);
  await ensureHubStateDirWritable(stateDir);

  try {
    await fs.promises.unlink(targetPath);
  } catch {
    // File may not exist yet.
  }
  // The unlink is what lets the write below create the file at its mode. When it failed, the old
  // file is still here with its old mode, which writeFile would keep, so restrict it before the
  // secrets go in. After a successful unlink this finds nothing and returns.
  await restrictStateFileMode(targetPath, log);

  const attemptWrite = async () => {
    await fs.promises.writeFile(targetPath, content, { mode: PRIVATE_STATE_FILE_MODE });
  };

  try {
    await attemptWrite();
    return true;
  } catch (error: unknown) {
    if (!isFsErrorWithCode(error, 'EACCES') && !isFsErrorWithCode(error, 'EROFS')) {
      throw error;
    }
    try {
      // Owner read and write back, as in retrySettingsJsonPermissions; nothing for anyone else.
      await fs.promises.chmod(targetPath, PRIVATE_STATE_FILE_MODE);
    } catch {
      // Some mounts do not support chmod.
    }
    try {
      await attemptWrite();
      return true;
    } catch (retryError: unknown) {
      if (isFsErrorWithCode(retryError, 'EACCES') || isFsErrorWithCode(retryError, 'EROFS')) {
        return false;
      }
      throw retryError;
    }
  }
}

/** What Windows editors and PowerShell 5 put in front of UTF-8 text. JSON.parse rejects it. */
const BYTE_ORDER_MARK = String.fromCharCode(0xfeff);

/**
 * settings.json for the boot, which must not crash-loop on a file that does not parse.
 *
 * A byte order mark in front of the JSON is dropped, and the file written back without it, because
 * every later read parses the raw text too. Any other file that does not parse is kept beside it as
 * `settings.json.corrupt-<time>` and then replaced. When it opens with a complete JSON object, that
 * object replaces it: overlapping saves in older builds left the last save whole at the start of the
 * file and the end of a longer one after it. Anything else is replaced with empty settings, which is
 * also how ConfigurationService reads a file it cannot parse. When the copy or the replacement cannot
 * be written, this boot goes on with what was recovered and the file stays as it is.
 */
async function readSettingsJsonAtBoot(settingsFilePath: string, log: LoggerService): Promise<unknown> {
  const raw = await fs.promises.readFile(settingsFilePath, 'utf-8');
  const text = raw.startsWith(BYTE_ORDER_MARK) ? raw.slice(BYTE_ORDER_MARK.length) : raw;
  let parseError: unknown;
  try {
    const settings: unknown = JSON.parse(text);
    if (text !== raw) {
      await writeSettingsJsonFile(settingsFilePath, text, log).then(
        () => log.warn(`Removed a byte order mark from the start of ${settingsFilePath}.`),
        (error: unknown) => log.warn(`${settingsFilePath} starts with a byte order mark, and it could not be removed (${fsErrorCode(error)}).`),
      );
    }
    return settings;
  } catch (error) {
    parseError = error;
  }

  const lastSave = leadingJsonObject(text, parseError);
  const recovered: Record<string, unknown> = { ...lastSave };
  // Error reporting fails closed on a file it cannot parse (telemetry-consent.ts). The recovered file
  // must not turn it back on for a user whose opt-out is in the part that was lost.
  if (typeof recovered.allowErrorMonitoring !== 'boolean' && /"allowErrorMonitoring"\s*:\s*false\b/.test(text)) {
    recovered.allowErrorMonitoring = false;
  }
  // The position only: the file holds credentials, and V8's message quotes the text around it.
  const position = parseError instanceof SyntaxError ? /at position \d+/.exec(parseError.message)?.[0] : undefined;
  const problem = `${settingsFilePath} was not valid JSON${position ? ` (${position})` : ''}`;
  const startedFrom = lastSave ? 'the complete settings object at its start' : 'empty settings';

  const keptAs = `${settingsFilePath}.corrupt-${new Date().toISOString().replace(/[:.]/g, '-')}`;
  try {
    await fs.promises.writeFile(keptAs, raw, { encoding: 'utf8', mode: PRIVATE_STATE_FILE_MODE });
  } catch (error) {
    await fs.promises.unlink(keptAs).catch(() => undefined);
    // Replacing the file without a copy would lose the only record of its credentials.
    log.error(`${problem}. Could not keep a copy of it (${fsErrorCode(error)}), so left it in place and started this boot from ${startedFrom}.`);
    return recovered;
  }
  try {
    await writeSettingsJsonFile(settingsFilePath, JSON.stringify(recovered, null, 2), log);
  } catch (error) {
    log.error(
      `${problem}. Kept it as ${path.basename(keptAs)}, could not replace it (${fsErrorCode(error)}), and started this boot from ${startedFrom}.`,
    );
    return recovered;
  }
  log.error(`${problem}. Kept it as ${path.basename(keptAs)} and started from ${startedFrom}.`);
  return recovered;
}

/**
 * The JSON object `text` opens with, when V8 found something after it ("Unexpected non-whitespace
 * character after JSON at position 1229"). Null for any other parse error.
 */
function leadingJsonObject(text: string, error: unknown): Record<string, unknown> | null {
  const end = error instanceof SyntaxError ? /after JSON at position (\d+)/.exec(error.message)?.[1] : undefined;
  if (end === undefined) {
    return null;
  }
  try {
    const value: unknown = JSON.parse(text.slice(0, Number(end)));
    return value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/**
 * What boot resolves each environment key the General settings come from to when settings.json has no
 * value for it: the environment the Hub started with, then the data env file, then the default. Boot
 * puts the saved values into `process.env`, so this is the only record of these left once it has run.
 * A factory reset empties settings.json and puts the running Hub back on them
 * (`ConfigurationService.forgetPersistedUserSettings`). Empty until `generateSystemEnvFile` has run.
 */
let environmentWithoutSettings: ReadonlyMap<string, string> = new Map();

export function environmentWithoutSettingsFile(): ReadonlyMap<string, string> {
  return environmentWithoutSettings;
}

/**
 * The host folder apps keep their data in, from the saved App data path or `CI_HUB_APP_DATA_PATH`, and
 * `ROOT_FOLDER_HOST` without either. Throws for a path that is not a host path. Without `logger` it
 * logs nothing, for a path this boot does not use.
 */
function resolveHostAppDataPath(configured: string, rootFolderHost: string, logger?: LoggerService): string {
  let appDataPath = configured;
  const appDataSegment = '/app-data';

  while (appDataPath?.endsWith(appDataSegment)) {
    logger?.warn('Your app data path setting should not end with /app-data. Please remove the /app-data suffix.');
    appDataPath = appDataPath.slice(0, -appDataSegment.length);
  }

  if (appDataPath && !isAbsoluteHostPath(appDataPath)) {
    appDataPath = path.resolve(rootFolderHost, appDataPath);
    logger?.debug(`Resolved relative CI_HUB_APP_DATA_PATH against ROOT_FOLDER_HOST to: ${appDataPath}`);
  }

  const finalAppDataPath = appDataPath || rootFolderHost;

  if (!isAbsoluteHostPath(finalAppDataPath)) {
    throw new Error(
      `CI_HUB_APP_DATA_PATH must be an absolute path, got: ${finalAppDataPath}. ` +
        'Please set ROOT_FOLDER_HOST to an absolute path or set CI_HUB_APP_DATA_PATH to an absolute path.',
    );
  }

  if (finalAppDataPath.startsWith('/app') || finalAppDataPath.startsWith('/data/')) {
    throw new Error(
      `CI_HUB_APP_DATA_PATH must be a host path, not a container path. Got: ${finalAppDataPath}. ` +
        'Please ensure ROOT_FOLDER_HOST is set to an absolute host path.',
    );
  }

  return finalAppDataPath;
}

/** Applies resolved environment without replacing runtime or .env.local values. */
function applyEnvMapToProcess(envMap: Map<string, string>) {
  for (const [key, value] of envMap.entries()) {
    // Assigning undefined to process.env creates the truthy string `undefined`, which would
    // override later fallbacks and poison time zone detection.
    if (typeof value !== 'string') continue;

    if (!processEnvHasValue(key)) {
      process.env[key] = value;
    }
  }
}

export const generateSystemEnvFile = async (): Promise<Map<string, string>> => {
  const logger = new LoggerService('backend', path.join(path.join(DATA_DIR, 'logs')), process.env.LOG_LEVEL as LogLevel);
  logger.debug('Checking system env file');

  const envUtils = new EnvUtils();

  const stateDir = path.join(DATA_DIR, 'state');
  await ensureHubStateDirWritable(stateDir);

  const settingsFilePath = path.join(DATA_DIR, 'state', 'settings.json');
  const envFilePath = path.join(DATA_DIR, '.env');
  const resolvedEnvFilePath = path.join(DATA_DIR, 'state', '.env.resolved');

  // Preserve the source environment; resolved values are written to state/.env.resolved.
  let envFile = '';
  if (fs.existsSync(envFilePath)) {
    envFile = await fs.promises.readFile(envFilePath, 'utf-8').catch(rethrowDataFileDenied(envFilePath));
  }

  const envMap: Map<string, string> = envUtils.envStringToMap(envFile);

  const { NODE_ENV } = process.env;
  envMap.set('NODE_ENV', NODE_ENV || 'production');

  await ensureSettingsJsonReady(settingsFilePath, logger);

  // One unusable field must not abort the boot. This function runs before Nest exists (main.ts
  // calls it first), so a throw here is a crash loop with no UI to fix it from and no route to the
  // file that caused it — and every field it feeds already has an environment value or a default
  // behind it. Drop what cannot be read, name it in the log, and carry on with the rest. A file that
  // is not JSON at all is set aside the same way, by readSettingsJsonAtBoot.
  const settings = parsePersistedSettings(await readSettingsJsonAtBoot(settingsFilePath, logger));

  if (settings.unreadable) {
    logger.warn(
      'settings.json does not contain a JSON object. Ignoring it for this boot and resolving every value from the environment and defaults.',
    );
  } else if (settings.invalidKeys.length > 0) {
    logger.warn(`Ignoring unusable settings.json field(s): ${settings.invalidKeys.join(', ')}. Every other field was applied.`);
  }

  const settingsData = settings.settings;

  // Each key `resolveSetting` resolves, as it is without settings.json. See `environmentWithoutSettingsFile`.
  const withoutSettings = new Map<string, string>();
  const resolveSetting = (key: string, settingsVal: string | undefined, fallback: string) => {
    withoutSettings.set(key, resolve(key, { envMap, fallback }));
    return resolve(key, { envMap, settingsVal, fallback });
  };

  await generateSeed(logger);

  const jwtSecret = resolve('JWT_SECRET', { envMap, fallback: '' }) || envUtils.deriveEntropy('jwt_secret');
  // Derive forward-auth independently so consumer access cannot expose the Hub JWT secret.
  const forwardAuthSecret = resolve('CI_HUB_FORWARD_AUTH_SECRET', { envMap, fallback: '' }) || envUtils.deriveEntropy('forward_auth_secret');

  const rootFolderHost = resolve('ROOT_FOLDER_HOST', { envMap, fallback: '' });

  if (!rootFolderHost) {
    throw new Error(
      'Failed to determine root folder host. If you are not running via the CLI, please set the ROOT_FOLDER_HOST environment variable.',
    );
  }

  if (!isAbsoluteHostPath(rootFolderHost)) {
    throw new Error(
      `ROOT_FOLDER_HOST must be an absolute host path, got: ${rootFolderHost}. ` +
        'Please set ROOT_FOLDER_HOST to an absolute path in docker-compose.yml or .env file.',
    );
  }

  const envAppDataPath = resolve('CI_HUB_APP_DATA_PATH', { envMap, fallback: '' });
  const finalAppDataPath = resolveHostAppDataPath(settingsData.appDataPath || envAppDataPath, rootFolderHost, logger);
  try {
    withoutSettings.set(
      'CI_HUB_APP_DATA_PATH',
      // The saved path wins this boot, so the environment's is not reported on.
      settingsData.appDataPath ? resolveHostAppDataPath(envAppDataPath, rootFolderHost) : finalAppDataPath,
    );
  } catch {
    // Boot goes on with the saved path, and so does a reset.
  }

  envMap.set('ROOT_FOLDER_HOST', rootFolderHost);
  envMap.set('ARCHITECTURE', getArchitecture());
  envMap.set('JWT_SECRET', jwtSecret);
  // `MCP_API_KEY` no longer authenticates requests. Remove persisted values; MCP keys live
  // in the hashed key store (SEC-MCP-8).
  envMap.delete('MCP_API_KEY');
  envMap.set('CI_HUB_FORWARD_AUTH_SECRET', forwardAuthSecret);
  // Destructive access now comes from each key's capability column. Discard obsolete
  // environment grants (ISSUE-MCP-2).
  envMap.delete('MCP_ALLOW_DESTRUCTIVE');
  envMap.set('CI_HUB_APP_DATA_PATH', finalAppDataPath);

  envMap.set('INTERNAL_IP', resolveSetting('INTERNAL_IP', settingsData.listenIp, '127.0.0.1'));
  // Validate the winning time zone from every source, not only the fallback.
  const hostTimeZone = getHostTimeZone();
  const requestedTz = resolve('TZ', { envMap, settingsVal: settingsData.timeZone, fallback: hostTimeZone ?? DEFAULT_TZ });
  const canonicalTz = canonicalTimeZone(requestedTz);
  // Preserve the detected host zone when a configured value is invalid.
  const timeZone = canonicalTz ?? hostTimeZone ?? DEFAULT_TZ;
  withoutSettings.set('TZ', canonicalTimeZone(resolve('TZ', { envMap, fallback: hostTimeZone ?? DEFAULT_TZ })) ?? hostTimeZone ?? DEFAULT_TZ);

  if (!canonicalTz) {
    // JSON encoding prevents malformed settings values from forging log lines.
    logger.warn(`TZ ${JSON.stringify(requestedTz)} is not a valid IANA time zone. Falling back to ${timeZone}.`);
  } else if (!hostTimeZone && !process.env.TZ && !settingsData.timeZone && !envMap.get('TZ')) {
    // Warn only when no source selected a time zone.
    logger.warn(`Could not determine the host time zone — is tzdata missing from the image? Using ${timeZone}.`);
  }

  envMap.set('TZ', timeZone);
  // Keep inherited TZ consistent because ConfigurationService lets process.env win.
  process.env.TZ = timeZone;
  envMap.set('DNS_IP', resolveSetting('DNS_IP', settingsData.dnsIp, DEFAULT_DNS_IP));
  const domain = resolveHubDomain({
    portalDomain: settingsData.portalDomain,
    paired: Boolean(settingsData.ciHubApiKey?.trim()),
    dataEnvDomain: envMap.get('DOMAIN'),
    env: resolve('DOMAIN', { envMap, fallback: DEFAULT_PUBLIC_DOMAIN }),
  });
  envMap.set('DOMAIN', domain);
  // As for TZ above: `applyEnvMapToProcess` leaves an inherited value alone and ConfigurationService
  // lets process.env win, so without this the container's pre-pairing DOMAIN would come back.
  process.env.DOMAIN = domain;
  envMap.set('LOCAL_DOMAIN', resolveSetting('LOCAL_DOMAIN', settingsData.localDomain?.trim() || undefined, DEFAULT_LOCAL_DOMAIN));
  envMap.set('CI_HUB_FORWARD_AUTH_URL', resolveSetting('CI_HUB_FORWARD_AUTH_URL', settingsData.forwardAuthUrl, DEFAULT_FORWARD_AUTH_URL));

  envMap.set('POSTGRES_HOST', resolve('POSTGRES_HOST', { envMap, fallback: DEFAULT_POSTGRES_HOST }));
  envMap.set('POSTGRES_DBNAME', resolve('POSTGRES_DBNAME', { envMap, fallback: DEFAULT_POSTGRES_DBNAME }));
  envMap.set('POSTGRES_USERNAME', resolve('POSTGRES_USERNAME', { envMap, fallback: DEFAULT_POSTGRES_USERNAME }));
  envMap.set('POSTGRES_PORT', resolve('POSTGRES_PORT', { envMap, fallback: DEFAULT_POSTGRES_PORT }));

  // Normalize legacy queue service names retained in persisted environments.
  let rabbitmqHost = resolve('RABBITMQ_HOST', { envMap, fallback: DEFAULT_RABBITMQ_HOST });
  if (rabbitmqHost === 'runcihub-queue' || rabbitmqHost === 'ci-hub-queue') {
    rabbitmqHost = DEFAULT_RABBITMQ_HOST;
  }
  envMap.set('RABBITMQ_HOST', rabbitmqHost);
  envMap.set('RABBITMQ_USERNAME', resolve('RABBITMQ_USERNAME', { envMap, fallback: DEFAULT_RABBITMQ_USERNAME }));
  const rabbitmqPassword = resolveRabbitmqPassword(envMap);
  if (rabbitmqPassword.warning) {
    logger.warn(rabbitmqPassword.warning);
  }
  envMap.set('RABBITMQ_PASSWORD', rabbitmqPassword.password);

  envMap.set('DEMO_MODE', resolveSetting('DEMO_MODE', boolStr(settingsData.demoMode), DEFAULT_DEMO_MODE));
  envMap.set(
    'DISABLE_PASSWORD_RESET',
    resolveSetting('DISABLE_PASSWORD_RESET', boolStr(settingsData.disablePasswordReset), DEFAULT_DISABLE_PASSWORD_RESET),
  );
  envMap.set('GUEST_DASHBOARD', resolveSetting('GUEST_DASHBOARD', boolStr(settingsData.guestDashboard), DEFAULT_GUEST_DASHBOARD));
  // The saved choice only, never the environment. No choice is written as the default, so the env
  // never turns reporting on.
  envMap.set(
    'ALLOW_ERROR_MONITORING',
    resolveAllowErrorMonitoring(settingsData.allowErrorMonitoring) === true ? 'true' : DEFAULT_ALLOW_ERROR_MONITORING,
  );
  envMap.set(
    'PERSIST_TRAEFIK_CONFIG',
    resolveSetting('PERSIST_TRAEFIK_CONFIG', boolStr(settingsData.persistTraefikConfig), DEFAULT_PERSIST_TRAEFIK_CONFIG),
  );
  envMap.set(
    'QUEUE_TIMEOUT_IN_MINUTES',
    resolveSetting(
      'QUEUE_TIMEOUT_IN_MINUTES',
      typeof settingsData.eventsTimeout === 'number' ? String(settingsData.eventsTimeout) : undefined,
      DEFAULT_QUEUE_TIMEOUT_IN_MINUTES,
    ),
  );
  envMap.set(
    'MAX_BACKUPS',
    resolveSetting('MAX_BACKUPS', typeof settingsData.maxBackups === 'number' ? String(settingsData.maxBackups) : undefined, DEFAULT_MAX_BACKUPS),
  );
  envMap.set('ADVANCED_SETTINGS', resolveSetting('ADVANCED_SETTINGS', boolStr(settingsData.advancedSettings), DEFAULT_ADVANCED_SETTINGS));
  // The Log level saved in Settings first, then the environment. The compose files always set
  // LOG_LEVEL (info unless the env file says otherwise) and CI-OS writes LOG_LEVEL=info into its env
  // file, so in resolve()'s env-first order a saved level never applied. As for TZ, process.env gets
  // it too: ConfigurationService and the Hub's logger read it there, where the compose value stays.
  const envLogLevel = resolve('LOG_LEVEL', { envMap, fallback: DEFAULT_LOG_LEVEL });
  const logLevel = settingsData.logLevel ?? envLogLevel;
  // The Settings page sends Log level with every save, so on a server where it was saved once, an
  // operator's LOG_LEVEL in the env file does nothing. Say why in the boot log, which this logger
  // still writes at the environment's level. A LOG_LEVEL of info is left out: the compose files set
  // that when nobody chose a level, and an operator who picked warn in Settings never set it.
  if (envLogLevel !== DEFAULT_LOG_LEVEL && envLogLevel !== logLevel) {
    logger.warn(
      `LOG_LEVEL=${envLogLevel} from the environment is ignored because Settings has Log level ${logLevel}. ` +
        'Change Log level in Settings, or remove logLevel from state/settings.json and restart the Hub.',
    );
  }
  envMap.set('LOG_LEVEL', logLevel);
  process.env.LOG_LEVEL = logLevel;
  withoutSettings.set('LOG_LEVEL', envLogLevel);
  envMap.set(
    'EXPERIMENTAL_INSECURE_COOKIE',
    resolveSetting('EXPERIMENTAL_INSECURE_COOKIE', boolStr(settingsData.experimental_insecureCookie), DEFAULT_EXPERIMENTAL_INSECURE_COOKIE),
  );

  envMap.set('THEME_COLOR', resolveSetting('THEME_COLOR', settingsData.themeColor, DEFAULT_THEME_COLOR));

  // Prefer mounted data because Docker Compose can retain stale host-shell values.
  const ciCloudUrl = envMap.get('CI_CLOUD_URL')?.trim() || resolve('CI_CLOUD_URL', { envMap, fallback: '' });
  if (!ciCloudUrl) {
    throw new Error(`CI_CLOUD_URL is required. Please set it in your .env file (e.g. CI_CLOUD_URL=${DEFAULT_CI_CLOUD_URL})`);
  }
  envMap.set('CI_CLOUD_URL', ciCloudUrl);

  const newEnvContent = envUtils.envMapToString(envMap);

  applyEnvMapToProcess(envMap);
  environmentWithoutSettings = withoutSettings;

  const wroteResolved = await writeResolvedEnvFile(resolvedEnvFilePath, newEnvContent, logger);
  if (wroteResolved) {
    logger.debug('Resolved environment written to state/.env.resolved');
    // Preserve runtime and .env.local values while exposing the snapshot to other processes.
    dotenv.config({ path: resolvedEnvFilePath, override: false, quiet: true });
  } else {
    logger.warn('Could not write state/.env.resolved (permission denied on bind mount). Using in-memory resolved environment for this process.');
  }

  return envMap;
};
