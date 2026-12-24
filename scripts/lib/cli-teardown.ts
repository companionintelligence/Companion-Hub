/**
 * Stopping, wiping, and removing a Hub install.
 *
 * The four levels are deliberately distinct and are documented in docs/RESET_RUNBOOK.md:
 * `down` stops containers, `clean` removes generated files, `reset` wipes one environment's
 * data, and `uninstall` removes the whole install.
 */

import { existsSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { dockerBindMountPath, resolveTunnelDir } from '../heal-hub-bind-mounts.js';
import {
  ANONYMOUS_VOLUME,
  type AppTeardownPlan,
  type DockerCliRunner,
  dropQueueVolumeAfter,
  executeAppTeardown,
  HUB_STACK_PROJECT_NAMES,
  isHubStackVolume,
  parseNames,
  planAppTeardown,
  planHubAnonymousVolumes,
  removeHubAnonymousVolumes,
  removeHubNetworks,
  removeManagedAppProjects,
  UNCHECKED_VOLUMES,
} from '../hub-cleanup-lib.js';
import { resolveUpStartMode, type StartFlags } from './cli-args.js';
import { buildEnvOverrides, getEnvFileOrExit } from './cli-compose-env.js';
import { startHub } from './cli-lifecycle.js';
import { run, runBestEffort, runCapture } from './cli-proc.js';
import { confirmDestructiveAction } from './cli-prompt.js';
import { isApplianceMode, requireRepoRoot } from './cli-repo-context.js';
import { BASE_COMMAND, type HubEnv } from './cli-types.js';
import { dim, printMessageBox } from './cli-ui.js';
import { dockerHostFlags, dockerHostOverrides, effectiveDockerHost, getProcessDockerEnginePin } from './docker-engine.js';
import { GPU_PROBE_INTERVAL_SECONDS, GPU_PROBE_TIMER_UNIT } from './gpu-probe-timer.js';
import {
  canModify,
  describeBlockedFolders,
  finishRemovalCommand,
  findFoldersBlockingRemoval,
  type HostDataRemoval,
  inspectTunnelDir,
  removeHostDataTarget,
  removeHubTunnelFiles,
  shellArgument,
} from './host-data-removal.js';
import { composeArgsForContext, envOverridesForContext, type HubContext, requireRepoOrApplianceContext, resolveHubContext } from './hub-context.js';
import { CANONICAL_DATA_DIR_NAME, resolveRootFolderHost } from './paths.js';

/** `docker`, pointed at the engine the Hub runs on. See {@link hubDocker}. */
type HubDocker = {
  capture: DockerCliRunner;
  bestEffort: (args: string[]) => boolean;
  /**
   * The same call as a command for the operator to paste. It names the engine with `--host` (and the
   * WSL engine's client certificate), which sh and PowerShell both pass through and which wins over
   * DOCKER_HOST and DOCKER_CONTEXT, because the leftovers were found on the pinned engine and the
   * operator's shell may default to another.
   */
  command: (args: string[]) => string;
};

/**
 * `docker` pointed at the Hub's engine. `compose down` already used the engine the Hub is pinned to
 * (envOverridesForContext, `state/docker-engine.json`); the app teardown, the sweeps, the final
 * check, and the root container used the default one, so with two engines (Docker Desktop beside
 * colima or a WSL engine) reset could remove nothing from the Hub's engine and still find nothing left.
 * The engine's TLS settings go with it (dockerHostOverrides): the WSL engine takes nothing else.
 *
 * The pin file is read up front and never re-resolved: it lives in the data dir this command
 * deletes, and resolving would write it back there. A pin `compose down` made meanwhile wins. A
 * checkout's compose is not pinned, so nothing here is either.
 */
function hubDocker(dataDir: string | undefined): HubDocker {
  const pinnedBeforeDelete = dataDir ? effectiveDockerHost({ dataDir, resolveIfMissing: false }) : null;
  const host = (): string | null => getProcessDockerEnginePin()?.dockerHost ?? pinnedBeforeDelete;
  const env = (): Record<string, string | undefined> => {
    const pinned = host();
    return pinned ? dockerHostOverrides(pinned) : {};
  };
  return {
    capture: (args) => runCapture('docker', args, env()),
    bestEffort: (args) => runBestEffort('docker', args, env()),
    command: (args) => {
      const pinned = host();
      return ['docker', ...(pinned ? dockerHostFlags(pinned).map((flag) => shellArgument(flag)) : []), ...args].join(' ');
    },
  };
}

function removeProjectContainers(project: string, docker: HubDocker): void {
  const { stdout, ok } = docker.capture(['ps', '-a', '--filter', `label=com.docker.compose.project=${project}`, '--format', '{{.ID}}']);
  if (!ok || !stdout) return;
  const ids = stdout
    .split('\n')
    .map((value) => value.trim())
    .filter(Boolean);
  if (ids.length === 0) return;
  docker.bestEffort(['rm', '-f', ...ids]);
}

/** The compose projects a prod install's Hub has run under: today's and the one before the rename. */
const APPLIANCE_PROJECTS = ['ci-hub', 'ci-os-hub'] as const;

/**
 * Label/volume/network teardown for a prod install, independent of any env file or compose file.
 * Used as the appliance fallback so a broken or partially provisioned Hub can still be cleaned.
 */
function applianceDockerTeardown(removeVolumes: boolean, docker: HubDocker): void {
  for (const project of APPLIANCE_PROJECTS) {
    removeProjectContainers(project, docker);
  }
  if (!removeVolumes) return;

  for (const volume of hubVolumes(docker)) {
    docker.bestEffort(['volume', 'rm', volume]);
  }
}

/**
 * The Hub's own volumes on the engine. Compose labels the ones it created for a Hub project and
 * `compose down -v` finds them the same way. That includes the `runtipi` and `runcihub` projects an
 * upgraded appliance still carries. The Hub stack's volumes are also matched by their whole name,
 * since one the desktop app created before compose (`hub_tailscale_state`) has no label. A volume
 * whose name only contains a Hub volume's, such as a database backup, is left alone.
 */
function hubVolumes(docker: HubDocker): string[] {
  const list = (filter: string[]): string[] => {
    const { ok, stdout } = docker.capture(['volume', 'ls', ...filter, '--format', '{{.Name}}']);
    return ok ? parseNames(stdout) : [];
  };
  return [
    ...new Set([
      ...HUB_STACK_PROJECT_NAMES.flatMap((project) => list(['--filter', `label=com.docker.compose.project=${project}`])),
      ...list([]).filter(isHubStackVolume),
    ]),
  ];
}

/** Tear down a desktop-installed prod Hub from anywhere (canonical data dir). */
function downApplianceHub(ctx: HubContext, options?: { volumes?: boolean }) {
  const dataDir = ctx.dataDir as string;
  const composePath = ctx.composeFiles[0];
  const composeExists = composePath !== undefined && existsSync(composePath) && existsSync(ctx.envFile);
  printMessageBox(options?.volumes ? 'Resetting prod hub runtime' : 'Stopping prod hub', [`Data dir: ${dataDir}`], 'yellow');
  const docker = hubDocker(dataDir);

  dropQueueVolumeAfter(docker.capture, () => {
    if (composeExists) {
      const args = composeArgsForContext(ctx);
      args.push('down');
      if (options?.volumes) args.push('-v', '--remove-orphans');
      runBestEffort('docker', args, envOverridesForContext(ctx), dataDir);
    }
    // Fallback: remove anything the compose teardown missed (or everything when no seed is present).
    applianceDockerTeardown(Boolean(options?.volumes), docker);
  });
}

export function downHub(env: HubEnv, options?: { volumes?: boolean }) {
  if (isApplianceMode()) {
    requireRepoOrApplianceContext('cihub down', 'allow-missing');
    downApplianceHub(resolveHubContext(env), options);
    return;
  }
  const envFileName = getEnvFileOrExit(env);
  const envOverrides = buildEnvOverrides(envFileName);
  const args = composeArgsForContext(resolveHubContext(env));
  args.push('down');
  if (options?.volumes) args.push('-v', '--remove-orphans');
  printMessageBox(options?.volumes ? 'Resetting hub runtime' : 'Stopping hub', [`Environment: ${env}`], 'yellow');
  const docker = hubDocker(undefined);
  dropQueueVolumeAfter(docker.capture, () => {
    run('docker', args, envOverrides);
    removeProjectContainers('ci-hub', docker);
  });
}

const NO_START_FLAGS: StartFlags = { detached: false, attached: false };

/**
 * `restart` and `recreate` start the stack again with the mode `cihub up` would pick for the same
 * flags ({@link resolveUpStartMode}): outside a checkout that is detached unless `--attached` was
 * given. Attached, the command stays on `docker compose up`. A Ctrl+C or a signal to it then makes
 * compose stop the containers.
 */
export async function restartHub(env: HubEnv, flags: StartFlags = NO_START_FLAGS) {
  downHub(env);
  await startHub(resolveUpStartMode(env, flags), env);
}

function pathIsWithin(base: string, target: string): boolean {
  const normalizedBase = path.resolve(base);
  const normalizedTarget = path.resolve(target);
  return normalizedTarget === normalizedBase || normalizedTarget.startsWith(`${normalizedBase}${path.sep}`);
}

/** Inside `base` and not `base` itself. */
function pathIsStrictlyWithin(base: string, target: string): boolean {
  return pathIsWithin(base, target) && path.resolve(target) !== path.resolve(base);
}

/**
 * The path with every symlink in it resolved and, on a case-insensitive filesystem, in the case it
 * has on disk; for a path that does not exist, its nearest existing folder resolved that way.
 *
 * `.native`, because Node's JavaScript realpathSync keeps the case it was given: with the repository
 * at `~/repo`, `ROOT_FOLDER_HOST=~/Repo` read as another folder in home on macOS and Windows, and
 * the checkout (which runs under Node, bin/cihub.cjs) deleted the repository. Bun's realpathSync
 * already returns the case on disk.
 */
function realPathOrResolved(value: string): string {
  const resolved = path.resolve(value);
  try {
    return realpathSync.native(resolved);
  } catch {
    const parent = path.dirname(resolved);
    return parent === resolved ? resolved : path.join(realPathOrResolved(parent), path.basename(resolved));
  }
}

const CHECK_ROOT_FOLDER_HOST = 'Check ROOT_FOLDER_HOST in the env file and the environment';

/**
 * Why a checkout's host data folder must not be deleted, or undefined when it may be. It must sit
 * inside the repository or the user's home, not be either one, and not hold the checkout itself:
 * ROOT_FOLDER_HOST comes from an env file or the environment, and `.`, `..`, or `$HOME` there must
 * not turn `cihub clean` into `rm -rf` of the repository, the folder above it, or the home
 * directory, followed by a root container that deletes whatever the user could not.
 *
 * Compared as real paths (realPathOrResolved): process.cwd() is one already, and the repository
 * reached through a symlinked folder (on macOS `/var` itself is one), or spelled in another letter
 * case, would otherwise read as some other folder in home.
 */
function checkoutTargetRefusal(target: string, repo: string, home: string): string | undefined {
  const [targetPath, repoRoot, homeDir] = [target, repo, home].map(realPathOrResolved);
  if (pathIsWithin(targetPath, repoRoot)) return 'it is this repository or holds it';
  if (!pathIsStrictlyWithin(repoRoot, targetPath) && !pathIsStrictlyWithin(homeDir, targetPath)) {
    return 'it is not inside the repository or your home directory';
  }
  return undefined;
}

/**
 * A folder reset deletes. `hubFilesOnly` gets removeHubTunnelFiles instead of the tree delete and
 * its root container. `refusal` (checkout only) says why it is not deleted at all.
 */
type HostDataTarget = { path: string; label: string; hubFilesOnly?: boolean; refusal?: string };

/**
 * A checkout's root folder and the tunnel folder compose mounts beside it. They are guarded
 * together: the tunnel folder of a refused root folder is refused too, since the same wrong
 * ROOT_FOLDER_HOST put it there (`.` makes it `<folder holding the repo>/tunnel`, which is inside
 * home and passed the guard on its own).
 *
 * The tunnel folder is deleted whole only when it is the repository's own (the default, `.internal`,
 * puts it at `<repo>/tunnel`). Anywhere else, such as `~/.local/share/tunnel` for a checkout whose
 * ROOT_FOLDER_HOST is the appliance data dir, `tunnel` is a folder another program may use, so it
 * gets the appliance's rules: only the Hub's files, and never the root container.
 */
function checkoutHostDataTargets(rootFolderHost: string): HostDataTarget[] {
  const repoRoot = process.cwd();
  const homeDir = process.env.HOME || process.env.USERPROFILE || repoRoot;
  const tunnelDir = path.resolve(rootFolderHost, '..', 'tunnel');
  const rootRefusal = existsSync(rootFolderHost) ? checkoutTargetRefusal(rootFolderHost, repoRoot, homeDir) : undefined;
  let tunnelRefusal: string | undefined;
  if (existsSync(tunnelDir)) {
    tunnelRefusal = rootRefusal
      ? `it is the tunnel folder beside ${rootFolderHost}, which was refused`
      : checkoutTargetRefusal(tunnelDir, repoRoot, homeDir);
  }
  return [
    { path: rootFolderHost, label: 'root folder', refusal: rootRefusal },
    {
      path: tunnelDir,
      label: 'tunnel dir',
      hubFilesOnly: !pathIsStrictlyWithin(realPathOrResolved(repoRoot), realPathOrResolved(tunnelDir)),
      refusal: tunnelRefusal,
    },
  ];
}

/** Deletes a checkout's host data folder, unless {@link checkoutHostDataTargets} refused it. */
function removeCheckoutTarget(target: HostDataTarget, docker: HubDocker): HostDataRemoval {
  if (target.refusal) {
    return {
      target: target.path,
      existed: true,
      removed: false,
      rootContainer: 'not needed',
      refused: `${target.refusal}, so it was not deleted. ${CHECK_ROOT_FOLDER_HOST}`,
      blocked: [],
      leftoverEntries: 0,
    };
  }
  if (target.hubFilesOnly) return removeHubTunnelFiles(target.path);
  return removeHostDataTarget(target.path, { removeAsRoot: (hostPath) => removeViaRootContainer(hostPath, docker) });
}

/**
 * Deletes a host folder's contents as root through a throwaway container, for the files the Hub and
 * its apps wrote as root. Returns whether Docker started the container. The script ends in
 * `|| true`, so it exits 0 whatever it deleted; only checking the folder afterwards says whether it
 * worked. With rootless Docker the container's root is the login user, and it deletes no more than
 * the CLI could.
 *
 * Only for folders that are the Hub's through and through: the appliance data dir, a checkout's
 * root folder, and a checkout's tunnel folder when it is inside the repository. A tunnel folder
 * anywhere else never gets it (removeHubTunnelFiles), nor does a folder the checkout guard refused.
 */
function removeViaRootContainer(hostPath: string, docker: HubDocker): boolean {
  printMessageBox('Cleaning root-owned hub data via Docker', [`Target: ${hostPath}`], 'yellow');
  return docker.bestEffort([
    'run',
    '--rm',
    '-v',
    `${dockerBindMountPath(hostPath)}:/d`,
    'alpine',
    'sh',
    '-c',
    'rm -rf /d/* /d/.[!.]* /d/..?* 2>/dev/null || true',
  ]);
}

function currentUserLabel(): string {
  return typeof process.getuid === 'function' ? `this user (uid ${process.getuid()})` : 'this user';
}

/**
 * Names every host data folder that survived, the folders inside it that stopped the delete and
 * why, and the command that finishes the job. Sets a failing exit code, because a caller that
 * carried on (`cihub recreate`, a fleet script) would start a Hub on the old data.
 */
function reportHostDataLeftovers(results: HostDataRemoval[], docker: HubDocker): boolean {
  const survivors = results.filter((result) => !result.removed);
  if (survivors.length === 0) return true;
  const lines: string[] = [];
  for (const result of survivors) {
    if (result.shared) {
      lines.push(...sharedFolderLeftoverLines(result));
      continue;
    }
    if (result.refused) {
      lines.push(`${result.target}: ${result.refused}.`);
      continue;
    }
    const count = result.leftoverEntries;
    lines.push(`${result.target} is still there: ${count} ${count === 1 ? 'entry' : 'entries'} ${currentUserLabel()} cannot delete.`);
    lines.push(...describeBlockedFolders(result.blocked).map((line) => `  ${line}`));
    if (result.rootContainer === 'ran') {
      const permissionOnly = result.blocked.every((folder) => folder.code === 'EACCES' || folder.code === 'EPERM');
      lines.push(
        dim(
          `A root container (docker run --rm -v <folder>:/d alpine rm -rf) ran and did not delete them${permissionOnly ? '; with rootless Docker its root is your user' : ''}.`,
        ),
      );
    } else if (result.rootContainer === 'did not start') {
      lines.push(
        dim('The root container that deletes these (docker run --rm -v <folder>:/d alpine rm -rf) did not start; the Docker error is above.'),
      );
    }
    if (result.blocked.some((folder) => folder.code === 'EBUSY')) {
      lines.push(
        `EBUSY: a running container or a mount still holds that path. \`${docker.command(['ps'])}\` and \`findmnt\` show which; stop it first.`,
      );
    }
    lines.push(`Delete it as root: ${finishRemovalCommand(result)}`);
  }
  printMessageBox('Host data left behind', lines, 'red');
  process.exitCode = 1;
  return false;
}

/** The tunnel folder's part of "Host data left behind": only the Hub's entries, and the command for exactly those. */
function sharedFolderLeftoverLines(result: HostDataRemoval): string[] {
  const lines: string[] = [];
  if (result.refused) {
    lines.push(`${result.target}: ${result.refused}.`);
  } else {
    // The folder itself is left whenever something in it is; name it only when it is all that is left.
    const inside = (result.shared?.left ?? []).filter((entry) => entry !== result.target).map((entry) => path.relative(result.target, entry));
    lines.push(
      inside.length > 0
        ? `${result.target} still holds the Hub's ${inside.join(', ')}; ${currentUserLabel()} cannot delete ${inside.length === 1 ? 'it' : 'them'}.`
        : `${result.target} is empty, but ${currentUserLabel()} cannot delete it.`,
      ...describeBlockedFolders(result.blocked).map((line) => `  ${line}`),
    );
  }
  const command = finishRemovalCommand(result);
  if (command) lines.push(`${result.refused ? "Delete them, if that folder is this Hub's" : 'Delete only those as root'}: ${command}`);
  // A symlinked folder is itself "kept"; the refusal above already says so.
  const kept = (result.shared?.kept ?? []).filter((entry) => entry !== result.target);
  if (kept.length > 0) lines.push(dim(`Not the Hub's, so left in place: ${describeKept(result.target, kept)}`));
  return lines;
}

/** Entries of a shared folder, relative to it, capped like describeBlockedFolders. */
function describeKept(folder: string, entries: string[], limit = 5): string {
  const names = entries.map((entry) => path.relative(folder, entry) || entry);
  const shown = names.slice(0, limit).join(', ');
  return names.length > limit ? `${shown}, and ${names.length - limit} more` : shown;
}

/** One line for the tunnel folder in the wipe summary. */
function tunnelWipeLine(result: HostDataRemoval): string {
  const deleted = result.shared?.deleted ?? [];
  const kept = result.shared?.kept ?? [];
  if (!result.existed) return dim(`already absent: ${result.target}`);
  if (!result.removed) return `left behind: the Hub's files in ${result.target}`;
  if (kept.includes(result.target)) return dim(`left alone: ${result.target} is a symlink or a file, not a folder`);
  const names = deleted.filter((entry) => entry !== result.target).map((entry) => path.relative(result.target, entry));
  if (deleted.includes(result.target)) return `removed: ${result.target}${names.length > 0 ? ` (${names.join(', ')})` : ''}`;
  const keptNote = kept.length > 0 ? `; kept, not the Hub's: ${describeKept(result.target, kept)}` : '';
  if (names.length === 0) return dim(`nothing of the Hub's in ${result.target}${keptNote}`);
  return `removed from ${result.target}: ${names.join(', ')}${keptNote}`;
}

/**
 * Full wipe of a canonical prod data dir (clean slate; re-registration required afterward).
 * Removes the entire `<data dir>/companion-hub` tree, which holds the seeded `.env`, compose file,
 * and app/data mounts. Guarded so we only ever delete a folder named `companion-hub` inside the
 * user's data/home directory, never the home directory itself.
 *
 * The Cloudflare token is not in that tree: compose mounts `${ROOT_FOLDER_HOST}/../tunnel`, beside
 * the data dir. Left there, it outlived every reset (core-2's `tunnel/certs` dates from 2026-08-10),
 * and the next `cihub up` started cloudflared on the old tunnel (applyCloudflareProfile).
 */
function cleanApplianceHub(ctx: HubContext, options: CleanHubOptions): HostDataRemoval[] {
  const dataDir = ctx.dataDir as string;
  const homeDir = process.env.HOME || process.env.USERPROFILE || homedir();
  const safe = path.basename(dataDir) === CANONICAL_DATA_DIR_NAME && pathIsStrictlyWithin(homeDir, dataDir);
  if (!safe) {
    printMessageBox(
      'Refusing to wipe data dir',
      [`Unexpected canonical data dir: ${dataDir}`, `Expected a "${CANONICAL_DATA_DIR_NAME}" folder inside your user data directory.`],
      'red',
    );
    process.exit(2);
  }
  const docker = options.docker ?? hubDocker(dataDir);
  if (!options.appsAlreadyRemoved) {
    removeAppContainersBeforeDeletingData(docker);
  }
  const result = removeHostDataTarget(dataDir, { removeAsRoot: (hostPath) => removeViaRootContainer(hostPath, docker) });
  // Only the Hub's files: `tunnel` is a generic name, so this is `cihub uninstall`'s careful delete, not the tree delete above.
  // It runs no container, so it needs no Docker engine.
  const tunnel = removeHubTunnelFiles(resolveTunnelDir(dataDir));
  const results = [result, tunnel];
  const via = result.rootContainer === 'ran' ? ' (the root-owned part through a root container)' : '';
  let dataDirLine = result.removed ? `removed: ${dataDir}${via}` : `left behind: ${dataDir}`;
  if (!result.existed) dataDirLine = dim(`already absent: ${dataDir}`);
  const allRemoved = results.every((entry) => entry.removed);
  printMessageBox(allRemoved ? 'Prod Hub data wiped' : 'Prod Hub data partly wiped', [dataDirLine, tunnelWipeLine(tunnel)], 'yellow');
  reportHostDataLeftovers(results, docker);
  return results;
}

type CleanHubOptions = {
  /** `cihub reset` has already removed the apps, with their volumes, before `down`. */
  appsAlreadyRemoved?: boolean;
  /** The engine reset read before it removed anything; see {@link hubDocker}. */
  docker?: HubDocker;
};

/**
 * `cihub clean` deletes the data directory every app bind-mounts, so the app containers go first,
 * as in `cihub reset` (see removeManagedAppProjects). `cihub down` stops only the Hub's own
 * project, so `cihub down && cihub clean` otherwise left apps running against deleted directories,
 * which is what nuke.sh did to core-2 (2026-09-17).
 *
 * Named volumes stay. Clean removes files, and the Hub database volume, which still lists the
 * apps, survives it too.
 */
function removeAppContainersBeforeDeletingData(docker: HubDocker) {
  const removed = describeAppTeardown(removeManagedAppProjects(docker.capture, { removeVolumes: false }));
  if (removed.length > 0) {
    printMessageBox('Removed installed app containers', [...removed, dim('Their named volumes were kept.')], 'yellow');
  }
}

/** One line per app, plus its networks and volumes, then the containers the Hub never installed. */
export function describeAppTeardown(plan: AppTeardownPlan): string[] {
  const lines: string[] = [];
  for (const { project, containers, networks, volumes } of plan.projects) {
    lines.push(`${project}: ${containers.length > 0 ? containers.join(', ') : 'no containers'}`);
    if (networks.length > 0) lines.push(dim(`  networks: ${networks.join(', ')}`));
    const named = volumes.filter((volume) => !ANONYMOUS_VOLUME.test(volume));
    if (named.length > 0) lines.push(dim(`  volumes: ${named.join(', ')}`));
    // Their names are 64 hex digits, which tell the operator nothing.
    if (volumes.length > named.length) lines.push(dim(`  volumes without a name: ${volumes.length - named.length}`));
  }
  if (plan.unmanaged.length > 0) {
    lines.push('On the Hub network but not installed by the Hub (container only):');
    for (const name of plan.unmanaged) lines.push(`  ${name}`);
  }
  return lines;
}

/**
 * The box `cihub reset` and `cihub uninstall` show before they ask. `notes` follow the list. With
 * nothing listed it says so, unless Docker could not list containers, which is not "nothing".
 */
export function printAppTeardownPlan(title: string, plan: AppTeardownPlan, notes: string[] = []): void {
  const planned = describeAppTeardown(plan);
  const lines = planned.length > 0 || !plan.listed ? planned : [dim('None: no installed apps, and nothing else on the Hub network.')];
  printMessageBox(title, [...lines, ...notes], 'yellow');
}

/**
 * Where reset deletes host files: the whole canonical tree and the Hub's files in the tunnel folder
 * beside it (appliance), or the root folder and its tunnel folder (checkout; see
 * checkoutHostDataTargets).
 */
function hostDataTargets(env: HubEnv): HostDataTarget[] {
  if (isApplianceMode()) {
    const { dataDir } = resolveHubContext(env);
    return dataDir
      ? [
          { path: dataDir, label: 'data dir' },
          { path: resolveTunnelDir(dataDir), label: 'tunnel dir', hubFilesOnly: true },
        ]
      : [];
  }
  return checkoutHostDataTargets(resolveRootFolderHost(getEnvFileOrExit(env)));
}

/** For --dry-run: which of the tunnel folder's entries are the Hub's, and what reset leaves alone. */
function dryRunTunnelNotes(tunnelDir: string): string[] {
  const contents = inspectTunnelDir(tunnelDir);
  if (contents.kind === 'absent') return [dim('    already absent')];
  const names = contents.hubFiles.map((file) => path.basename(file)).join(', ');
  if (contents.kind === 'symlink') {
    return contents.hubFiles.length > 0
      ? [`    a symlink, which is not followed, so the Hub's files behind it stay and reset exits 1: ${names}`]
      : [dim("    a symlink with none of the Hub's files behind it; left alone")];
  }
  if (contents.kind === 'other') return [dim('    not a folder; left alone')];
  const lines = [`    only the Hub's files: ${names || 'none there'}; then certs/ and the folder, once empty`];
  if (contents.kept.length > 0) lines.push(dim(`    kept, not the Hub's: ${describeKept(tunnelDir, contents.kept)}`));
  if (contents.hubFiles.length > 0 && !canModify(tunnelDir)) {
    lines.push(`    ${currentUserLabel()} cannot delete files in it (EACCES); reset lists them with the command that deletes only those`);
  }
  return lines;
}

/** For --dry-run: whether a target is there, and which folders in it need the root container. */
function dryRunHostDataNotes(target: string): string[] {
  if (!existsSync(target)) return [dim('    already absent')];
  const blocked = findFoldersBlockingRemoval(target);
  if (blocked.length === 0) return [];
  return [
    `    ${currentUserLabel()} cannot delete everything in it; reset deletes these through a root container:`,
    ...describeBlockedFolders(blocked).map((line) => `      ${line}`),
  ];
}

/**
 * An unlisted app is not an absent one. Deleting the data dir while Docker is down leaves every app
 * with a restart policy to come back with the daemon, against the deleted state; nuke.sh refuses for
 * the same reason (managed-app-teardown.sh).
 */
function listedOrRefuse(plan: AppTeardownPlan): boolean {
  if (plan.listed) return true;
  printMessageBox(
    'Reset stopped; nothing was removed',
    [
      'Docker did not list its containers, so reset cannot find the installed apps to remove first.',
      'Start Docker, or give this user access to it, and run the reset again.',
    ],
    'red',
  );
  process.exitCode = 1;
  return false;
}

/** Returns what happened to each host data folder; any survivor has already been reported. */
export function cleanHub(env: HubEnv, options: CleanHubOptions = {}): HostDataRemoval[] {
  if (isApplianceMode()) {
    requireRepoOrApplianceContext('cihub clean', 'allow-missing');
    return cleanApplianceHub(resolveHubContext(env), options);
  }
  requireRepoRoot('cihub clean');
  const docker = options.docker ?? hubDocker(undefined);
  if (!options.appsAlreadyRemoved) {
    removeAppContainersBeforeDeletingData(docker);
  }
  const targets = hostDataTargets(env);
  const results = targets.map((target) => removeCheckoutTarget(target, docker));
  const lines = results.map((result, index) => {
    const line = `${targets[index].label}: ${result.target}`;
    if (!result.existed) return dim(`skipped ${line}`);
    if (result.shared && result.removed) return `${targets[index].label}: ${tunnelWipeLine(result)}`;
    return result.removed ? line : `left behind ${line}`;
  });
  const allRemoved = results.every((result) => result.removed);
  printMessageBox(allRemoved ? 'Environment files cleaned' : 'Environment files partly cleaned', lines, 'yellow');
  reportHostDataLeftovers(results, docker);
  return results;
}

export async function resetHub(env: HubEnv, force: boolean, dryRun = false): Promise<boolean> {
  const appliance = isApplianceMode();
  if (appliance) {
    requireRepoOrApplianceContext('cihub reset', 'allow-missing');
  } else {
    requireRepoRoot('cihub reset');
  }
  const label = appliance ? 'prod (canonical install)' : env;
  const applianceDataDir = appliance ? resolveHubContext(env).dataDir : undefined;
  const docker = hubDocker(applianceDataDir);
  // Shown before the prompt, because the list can hold containers the Hub never installed and the
  // operator should see those by name before agreeing to remove them. See planAppTeardown.
  const plan = planAppTeardown(docker.capture, { removeVolumes: true });
  if (!listedOrRefuse(plan)) return false;
  printAppTeardownPlan(`Apps and containers this reset ${dryRun ? 'would remove' : 'removes'}`, plan);
  if (dryRun) {
    printMessageBox(
      'Dry run: nothing was removed',
      [
        'After the apps, reset runs `docker compose down -v` for the ci-hub project (the Hub containers and volumes such as ci_hub_pgdata)',
        'and deletes this host data:',
        ...hostDataTargets(env).flatMap(({ path: target, hubFilesOnly, refusal }) => [
          `  ${target}`,
          ...(refusal
            ? [`    ${refusal}, so reset does not delete it and exits 1. ${CHECK_ROOT_FOLDER_HOST}.`]
            : hubFilesOnly
              ? dryRunTunnelNotes(target)
              : dryRunHostDataNotes(target)),
        ]),
        'Then it checks that those containers, volumes, and folders are gone. Anything left is listed with the command that removes it, and reset exits 1.',
      ],
      'cyan',
    );
    return false;
  }
  const confirmed = await confirmDestructiveAction(
    `Resetting ${label}`,
    force,
    `Reset ${label} runtime state (installed apps, containers, volumes, and host files)? [y/N]: `,
  );
  if (!confirmed) {
    printMessageBox('Reset cancelled', ['Left runtime state untouched.'], 'yellow');
    return false;
  }
  // Apps go first. `down` below only knows the Hub's own project, and the data directory this reset
  // deletes holds every app's bind mounts; apps left running keep Hub credentials the reset Hub
  // rejects, and a fresh Hub database has no row through which to stop them. Listed again because
  // the prompt can stay open while something starts another container.
  const current = planAppTeardown(docker.capture, { removeVolumes: true });
  if (!listedOrRefuse(current)) return false;
  executeAppTeardown(docker.capture, current);
  const removed = describeAppTeardown(current);
  if (removed.length > 0) {
    printMessageBox('Removed installed apps', removed, 'yellow');
  }
  const hubProjects = appliance ? APPLIANCE_PROJECTS : (['ci-hub'] as const);
  const hubAnonymousVolumes = planHubAnonymousVolumes(docker.capture, hubProjects);
  downHub(env, { volumes: true });
  verifyHubVolumesRemoved(docker);
  removeHubNetworks(docker.capture);
  const anonymous = removeHubAnonymousVolumes(docker.capture, hubAnonymousVolumes);
  const hostData = cleanHub(env, { appsAlreadyRemoved: true, docker });
  const dockerLeft = appliance
    ? lingeringDockerState(current, [...hubProjects], [...hubProjects], anonymous.volumes, docker)
    : lingeringDockerState(current, [...hubProjects], [], anonymous.volumes, docker);
  const hostDataLeft = hostData.filter((result) => !result.removed);
  // Every removal above is best-effort, so the success line is printed only once a fresh look finds
  // nothing left. Before this check, reset said "host data were removed" on the 3 of 17 fleet nodes
  // (core-2, core-3, fzzy; 2026-09-26) whose data dir had just failed with EACCES.
  if (dockerLeft.lines.length > 0 || hostDataLeft.length > 0) {
    printMessageBox('Reset incomplete', resetIncompleteLines(appliance ? 'prod' : env, dockerLeft, hostDataLeft), 'red');
    process.exitCode = 1;
    return false;
  }
  printMessageBox(
    'Reset complete',
    [
      'Hub runtime state, volumes, and host data were removed.',
      ...(anonymous.checked ? [] : [dim(`${UNCHECKED_VOLUMES}.`)]),
      ...(applianceDataDir ? gpuProbeRewritesDataDirNote(applianceDataDir) : []),
      'Re-launch CI Hub or run `cihub up dev` (or `cihub up prod`) to start fresh.',
    ],
    'green',
  );
  return true;
}

/**
 * The GPU probe timer (docs/fleet-setup.md; `fleet install` sets it up) writes
 * `<data dir>/state/hardware/gpu_processes.json` every 15 s and creates the folders it needs, so a
 * `companion-hub` folder is back seconds after "Reset complete". After the 2026-09-26 rebuild's
 * resets, 13 of the 14 nodes whose data dir had been deleted held one again, with only `state/` in
 * it (core-6 also had the desktop app's `logs/`), and operators moved each aside by hand. That is not
 * needed: `cihub up` and `fleet install` seed a fresh install whenever `.env` and the compose file
 * are missing, whatever else the folder holds (resolveProdApplianceContext).
 *
 * The timer is left running. Stopping it for the reset would only delay the folder, since the Hub
 * needs the probe again once it is up, and a stopped timer is one nothing restarts after `cihub up`.
 */
function gpuProbeRewritesDataDirNote(dataDir: string): string[] {
  const unitDir = path.join(process.env.XDG_CONFIG_HOME || path.join(process.env.HOME || homedir(), '.config'), 'systemd', 'user');
  if (!existsSync(path.join(unitDir, GPU_PROBE_TIMER_UNIT))) return [];
  return [
    dim(
      `${GPU_PROBE_TIMER_UNIT} writes ${path.join(dataDir, 'state', 'hardware')} again within ${GPU_PROBE_INTERVAL_SECONDS} s. That is expected; ` +
        '`cihub up` creates the new install beside it, so the folder does not need to be moved aside.',
    ),
  ];
}

function verifyHubVolumesRemoved(docker: HubDocker) {
  const { stdout } = docker.capture(['volume', 'ls', '--format', '{{.Name}}']);
  const lingering = parseNames(stdout).filter(isHubStackVolume);

  if (lingering.length === 0) {
    return;
  }

  printMessageBox('Removing lingering Hub volumes', lingering, 'yellow');
  for (const volume of lingering) {
    docker.bestEffort(['volume', 'rm', volume]);
  }
}

type DockerLeftovers = { lines: string[]; commands: string[] };

/**
 * The containers and volumes reset set out to remove that Docker still lists. `docker rm -f`,
 * `docker volume rm`, and `compose down` all run best-effort, and a volume still attached to a
 * container survives its `volume rm`; a surviving `ci_hub_pgdata` would hand the "fresh" Hub its
 * old database.
 *
 * `labelledVolumeProjects` names the projects whose labelled volumes this reset removed (the
 * appliance teardown, {@link hubVolumes}). A checkout's reset removes volumes only through compose
 * and by name, so a labelled volume compose did not declare would be reported on every run.
 * `hubAnonymousVolumes` are the Hub's own volumes that have no name.
 */
function lingeringDockerState(
  plan: AppTeardownPlan,
  hubProjects: string[],
  labelledVolumeProjects: string[],
  hubAnonymousVolumes: string[],
  docker: HubDocker,
): DockerLeftovers {
  const allContainers = docker.capture(['ps', '-a', '--format', '{{.Names}}']);
  const allVolumes = docker.capture(['volume', 'ls', '--format', '{{.Name}}']);
  const hubContainers = hubProjects.map((project) =>
    docker.capture(['ps', '-a', '--filter', `label=com.docker.compose.project=${project}`, '--format', '{{.Names}}']),
  );
  const hubProjectVolumes = labelledVolumeProjects.map((project) =>
    docker.capture(['volume', 'ls', '--filter', `label=com.docker.compose.project=${project}`, '--format', '{{.Name}}']),
  );
  if (!allContainers.ok || !allVolumes.ok || [...hubContainers, ...hubProjectVolumes].some((listing) => !listing.ok)) {
    return { lines: ['Docker did not list its containers and volumes, so reset could not check that they were removed.'], commands: [] };
  }
  const plannedContainers = new Set([...plan.projects.flatMap((project) => project.containers), ...plan.unmanaged]);
  const plannedVolumes = new Set([...plan.projects.flatMap((project) => project.volumes), ...hubAnonymousVolumes]);
  // `{{.Names}}` joins legacy link aliases with commas; the first entry is the container itself.
  const names = (stdout: string) => parseNames(stdout).map((line) => line.split(',')[0]);
  const containers = [
    ...new Set([
      ...names(allContainers.stdout).filter((name) => plannedContainers.has(name)),
      ...hubContainers.flatMap((listing) => names(listing.stdout)),
    ]),
  ];
  const volumes = [
    ...new Set([
      ...parseNames(allVolumes.stdout).filter((name) => plannedVolumes.has(name) || isHubStackVolume(name)),
      ...hubProjectVolumes.flatMap((listing) => parseNames(listing.stdout)),
    ]),
  ];
  const lines: string[] = [];
  const commands: string[] = [];
  if (containers.length > 0) {
    lines.push(`Containers still there: ${containers.join(', ')}`);
    commands.push(docker.command(['rm', '-f', ...containers]));
  }
  if (volumes.length > 0) {
    lines.push(`Volumes still there: ${volumes.join(', ')}`);
    lines.push(dim(`  \`${docker.command(['ps', '-a', '--filter', `volume=${volumes[0]}`])}\` shows a container still using one.`));
    commands.push(docker.command(['volume', 'rm', ...volumes]));
  }
  return { lines, commands };
}

function resetIncompleteLines(env: HubEnv, dockerLeft: DockerLeftovers, hostDataLeft: HostDataRemoval[]): string[] {
  const lines: string[] = [];
  lines.push(...(dockerLeft.lines.length === 0 ? ['Installed apps, Hub containers, and Hub volumes were removed.'] : dockerLeft.lines));
  if (hostDataLeft.length > 0) {
    lines.push('Host data was not fully deleted; "Host data left behind" above lists what is left and why.');
  }
  const commands = [...dockerLeft.commands, ...hostDataLeft.flatMap((result) => finishRemovalCommand(result) ?? [])];
  if (commands.length > 0) {
    lines.push('To finish:', ...commands.map((command) => `  ${command}`));
  }
  lines.push(
    `Then run \`${BASE_COMMAND} reset ${env} --yes\` again; it ends with "Reset complete" once nothing is left. \`${BASE_COMMAND} up ${env}\` starts fresh.`,
  );
  return lines;
}

export async function recreateHub(env: HubEnv, flags: StartFlags = NO_START_FLAGS, force = false) {
  const resetComplete = await resetHub(env, force);
  if (!resetComplete) return;
  await startHub(resolveUpStartMode(env, flags), env);
}
