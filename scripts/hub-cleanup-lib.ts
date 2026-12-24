import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { usableXdgDataHome } from './lib/paths';

type CleanupLevel = 'INFO' | 'WARN' | 'ERROR';

export type CleanupLogger = {
  info: (message: string) => void;
  warn: (message: string) => void;
  error: (message: string) => void;
};

export type ExecResult = {
  ok: boolean;
  stdout: string;
  error?: string;
};

export type CleanupSummary = {
  removedDirs: number;
  skippedDirs: number;
  failedDirs: number;
  attemptedCommands: number;
  failedCommands: number;
  dryRun: boolean;
};

export type CleanupOptions = {
  cwd?: string;
  homeDir?: string;
  platform?: NodeJS.Platform;
  dryRun?: boolean;
  logger?: CleanupLogger;
  /** Runs a program with an argv. No shell sits in between, so a docker template arrives as written. */
  execFile?: (file: string, args: string[], cwd?: string) => ExecResult;
  exists?: (targetPath: string) => boolean;
  removeDir?: (targetPath: string) => void;
};

type CleanupDirTarget = {
  path: string;
  label: string;
};

const HUB_STATE_NAMES = ['Companion Hub', 'companion-hub', 'ci-hub', 'CI-Hub', 'computer.ci.app.hub'];
const WINDOWS_STATE_NAMES = ['Companion Hub', 'companion-hub', 'CI-Hub', 'computer.ci.app.hub'];

function defaultLogger(): CleanupLogger {
  const format = (level: CleanupLevel, message: string) => `[cleanup][${level}] ${message}`;
  return {
    info: (message: string) => console.log(format('INFO', message)),
    warn: (message: string) => console.warn(format('WARN', message)),
    error: (message: string) => console.error(format('ERROR', message)),
  };
}

function defaultExecFile(file: string, args: string[], cwd = process.cwd()): ExecResult {
  const result = spawnSync(file, args, { cwd, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] });
  if (result.error) {
    return { ok: false, stdout: '', error: String(result.error) };
  }
  if (result.status !== 0) {
    return { ok: false, stdout: '', error: `exit ${result.status ?? result.signal}: ${(result.stderr ?? '').trim()}` };
  }
  return { ok: true, stdout: (result.stdout ?? '').trim() };
}

export function isWithinPath(targetPath: string, basePath: string, platform: NodeJS.Platform = process.platform): boolean {
  const pathLib = platform === 'win32' ? path.win32 : path.posix;
  // Strip trailing separators so normalize('/home/user/') + sep never produces '//'
  const stripTrailing = (p: string) => p.replace(new RegExp(`${pathLib.sep.replace('\\', '\\\\')}+$`), '');
  const normalizedTarget = stripTrailing(pathLib.normalize(targetPath));
  const normalizedBase = stripTrailing(pathLib.normalize(basePath));
  const comparableTarget = platform === 'win32' ? normalizedTarget.toLowerCase() : normalizedTarget;
  const comparableBase = platform === 'win32' ? normalizedBase.toLowerCase() : normalizedBase;
  return comparableTarget === comparableBase || comparableTarget.startsWith(comparableBase + pathLib.sep);
}

/** The volumes the Hub stack declares. The prod compose file pins each to this name. */
export const HUB_STACK_VOLUME_KEYS = ['ci_hub_pgdata', 'ci_hub_app_data', 'hub_tailscale_state'] as const;

/**
 * True for one of the Hub stack's own volumes, by its whole name: as the prod compose file pins it
 * (`ci_hub_pgdata`), or as compose names it in a Hub project that does not pin it (a checkout's
 * `ci-hub_ci_hub_pgdata`). A name that only contains one is someone else's. `cihub reset` matched
 * by substring and deleted a database backup kept as `ci_hub_pgdata_old`.
 */
export function isHubStackVolume(volumeName: string): boolean {
  return HUB_STACK_VOLUME_KEYS.some((key) => volumeName === key || HUB_STACK_PROJECT_NAMES.some((project) => volumeName === `${project}_${key}`));
}

/**
 * The volumes `cihub uninstall` removes by name: the Hub stack's own by their whole names, and the e2e test
 * stacks' by their prefixes. The rest of the Hub's volumes go by their compose project label, as in
 * `cihub reset`, so their names don't matter. A name that only contains a Hub name is someone else's: it
 * matched by substring and deleted CI-OS's own deploys (`ci-os-hub-staging_ci_hub_pgdata`) and a database
 * backup kept as `ci_hub_pgdata_backup`.
 */
export function isRelatedVolume(volumeName: string): boolean {
  return (
    isHubStackVolume(volumeName) ||
    volumeName.startsWith('e2e-') ||
    volumeName.startsWith('test-e2e-') ||
    // The cross-domain e2e stack runs docker-compose.local.yml as project `ci-hub-e2e` (e2e/pre-test-cleanup.sh).
    volumeName.startsWith('ci-hub-e2e_')
  );
}

export function parseNames(output: string): string[] {
  return output
    .split('\n')
    .map((value) => value.trim())
    .filter(Boolean);
}

/**
 * The Hub's own compose projects. Their services carry the managed labels too, but they are not apps.
 *
 * `runtipi` is the project name real appliances were installed under — CI-Portal's production
 * runbook still uses it. #1143 (c88a83580) renamed it to `runcihub` by substring; both are kept
 * because a compose project name is fixed at install time and cannot be renamed in place.
 */
export const HUB_STACK_PROJECT_NAMES = ['ci-os-hub', 'ci-hub', 'runtipi', 'runcihub'] as const;
const HUB_STACK_PROJECTS = new Set<string>(HUB_STACK_PROJECT_NAMES);

/** The Hub sets both on every app container. Apps installed before the rename carry only the second. */
const MANAGED_LABEL_FILTERS = ['label=ci-hub.managed=true', 'label=ci-os-hub.managed=true'] as const;

/**
 * The compose project label on its own. `{{.Labels}}` joins every `key=value` with commas and
 * escapes none, so it cannot be split back into labels. Pass it in an argv: in a shell string
 * cmd.exe strips the inner quotes.
 */
const COMPOSE_PROJECT_FORMAT = '{{.Label "com.docker.compose.project"}}';

export type DockerCliRunner = (args: string[]) => { ok: boolean; stdout: string };

/**
 * Every network name the Hub stack has used. Each app's main service joins it, and so does
 * anything else that talks to the Hub by container name.
 */
export const HUB_NETWORK_NAMES = ['ci-hub_network', 'ci_hub_network', 'ci-os-hub_network', 'ci_os_hub_network'] as const;

/** What marks a network as the Hub's: compose's label for the Hub stack, an app's, and a link between two apps. */
const HUB_NETWORK_LABELS = [
  'com.docker.compose.project=ci-hub',
  'com.docker.compose.project=ci-os-hub',
  'ci-hub.managed=true',
  'ci-os-hub.managed=true',
  'ci-hub.app-link=true',
];

/**
 * Removes every Hub network that is there. Run it once the Hub's containers are gone: the ci-hub
 * container joins each app network, so Docker keeps those while it runs, and the app teardown before
 * it can't remove them. Docker also keeps a network that any other container is still on.
 */
export function removeHubNetworks(docker: DockerCliRunner): void {
  const names = (args: string[]) => parseNames(docker(['network', 'ls', ...args, '--format', '{{.Name}}']).stdout);
  const networks = new Set([
    ...names([]).filter((name) => (HUB_NETWORK_NAMES as readonly string[]).includes(name)),
    ...HUB_NETWORK_LABELS.flatMap((label) => names(['--filter', `label=${label}`])),
  ]);
  for (const network of [...networks].filter((name) => DOCKER_OBJECT_NAME.test(name))) {
    docker(['network', 'rm', network]);
  }
}

/** Docker's container, network, and compose-project charset. Nothing else reaches a docker argv. */
const DOCKER_OBJECT_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;

/** The `docker` filter for one compose project's containers, networks, volumes, or images. */
function byComposeProject(project: string): string[] {
  return ['--filter', `label=com.docker.compose.project=${project}`];
}

/** How Docker names a volume nobody named. Only its newer versions label those as well. */
export const ANONYMOUS_VOLUME = /^[0-9a-f]{64}$/;

/**
 * The anonymous volumes these containers mount. Ask before the containers go: nothing ties such a
 * volume to its app afterwards. `docker rm -v` would miss some, because when compose recreates a
 * container it mounts the old anonymous volume by name, and `rm -v` keeps those.
 */
function anonymousVolumesOf(docker: DockerCliRunner, containers: string[]): string[] {
  if (containers.length === 0) return [];
  const { stdout } = docker(['inspect', '--format', '{{range .Mounts}}{{println .Name}}{{end}}', ...containers]);
  return [...new Set(parseNames(stdout))].filter((name) => ANONYMOUS_VOLUME.test(name));
}

/**
 * Runs `stop`, which takes the Hub down, then removes the volume its queue used. That volume has no
 * name, so `docker compose down` keeps it, no later container mounts it again, and each stop left one
 * more behind. Docker refuses while a container still uses it, as after a stop that didn't finish.
 * The desktop app does the same (compose_down_hub_stack in containers.rs).
 */
export function dropQueueVolumeAfter(docker: DockerCliRunner, stop: () => void): void {
  const volumes = anonymousVolumesOf(docker, ['ci-hub-queue', 'ci-os-hub-queue']);
  stop();
  for (const volume of volumes) {
    docker(['volume', 'rm', volume]);
  }
}

const QUEUE_IMAGE = 'rabbitmq:4-alpine';
export const UNCHECKED_VOLUMES = `Could not look for old Hub queue data in Docker's unused anonymous volumes, which stay`;
/** Prints each folder in /v with RabbitMQ data that names both of the Hub's queues (queue.module.ts). */
export const FIND_QUEUE_DATA =
  'for d in /v/*; do if [ -d $d/mnesia ] && grep -rqaF repo-queue $d/mnesia && grep -rqaF app-events-queue $d/mnesia; then basename $d; fi; done';

export type HubAnonymousVolumes = {
  /** Mounted by the Hub stack's containers. */
  mounted: string[];
  /** The image the Hub's queue runs, when its container is there. */
  queueImage?: string;
};

/** Read this before the Hub's containers go, for {@link removeHubAnonymousVolumes} afterwards. */
export function planHubAnonymousVolumes(docker: DockerCliRunner, projects: readonly string[]): HubAnonymousVolumes {
  const containers = projects.flatMap((project) => parseNames(docker(['ps', '-a', ...byComposeProject(project), '-q']).stdout));
  const [queueImage] = parseNames(docker(['ps', '-a', '--filter', 'name=^ci-hub-queue$', '--format', '{{.Image}}']).stdout);
  return { mounted: anonymousVolumesOf(docker, containers), queueImage };
}

/**
 * The Hub queue's volumes from earlier installs, which no container uses any more. The queue's data
 * has no named volume, so removing its container without its volumes leaves one behind. Docker records
 * nothing that ties it to the Hub, so go by what it holds. One container looks, with the volumes
 * mounted read-only and no network, from the queue's own image. Undefined when there are volumes to
 * look into and no image to do it with.
 */
function findOldQueueVolumes(docker: DockerCliRunner, queueImage: string | undefined): string[] | undefined {
  const unused = parseNames(docker(['volume', 'ls', '-q', '--filter', 'dangling=true']).stdout).filter((name) => ANONYMOUS_VOLUME.test(name));
  if (unused.length === 0) return [];
  const image = queueImage ?? (docker(['image', 'ls', '-q', QUEUE_IMAGE]).stdout ? QUEUE_IMAGE : undefined);
  if (!image) return undefined;
  const found: string[] = [];
  // Some at a time, as Windows limits the length of a command.
  for (let start = 0; start < unused.length; start += 25) {
    const mounts = unused.slice(start, start + 25).flatMap((name) => ['-v', `${name}:/v/${name}:ro`]);
    const look = docker([
      ...['run', '--rm', '--pull', 'never', '--network', 'none', '--user', '0', '--entrypoint', 'sh'],
      ...mounts,
      image,
      '-c',
      FIND_QUEUE_DATA,
    ]);
    if (!look.ok) return undefined;
    found.push(...parseNames(look.stdout));
  }
  return found.filter((name) => unused.includes(name));
}

/**
 * Removes the planned volumes that are still there, then the ones the Hub's queue left on earlier
 * installs. Run it once the Hub's containers are gone and while the queue's image is still there.
 * Returns what it set out to remove, and whether it could look for the older ones.
 */
export function removeHubAnonymousVolumes(docker: DockerCliRunner, plan: HubAnonymousVolumes): { volumes: string[]; checked: boolean } {
  if (plan.mounted.length > 0) {
    const left = new Set(parseNames(docker(['volume', 'ls', '-q']).stdout));
    for (const volume of plan.mounted.filter((name) => left.has(name))) {
      docker(['volume', 'rm', volume]);
    }
  }
  const old = findOldQueueVolumes(docker, plan.queueImage);
  for (const volume of old ?? []) {
    docker(['volume', 'rm', volume]);
  }
  return { volumes: [...new Set([...plan.mounted, ...(old ?? [])])], checked: old !== undefined };
}

/** `{{.Names}}` joins legacy link aliases with commas; the first entry is the container itself. */
function containerNameOf(names: string): string {
  return names.split(',')[0] ?? names;
}

/**
 * The compose projects of Hub-installed apps, read from the containers that carry a managed label.
 * `list` runs `docker` with an argv and returns the output lines.
 *
 * An app's whole project goes with it, including services the user added in the app's user-config
 * docker-compose.yml, which lack the managed labels. Compose sets the project label itself, over
 * any the service declares, so an app cannot name another project there.
 */
export function findManagedAppProjects(list: (args: string[]) => string[]): string[] {
  const projects = new Set<string>();
  for (const filter of MANAGED_LABEL_FILTERS) {
    for (const project of list(['ps', '-a', '--filter', filter, '--format', COMPOSE_PROJECT_FORMAT])) {
      if (!HUB_STACK_PROJECTS.has(project) && DOCKER_OBJECT_NAME.test(project)) projects.add(project);
    }
  }
  return [...projects];
}

export type AppProjectTeardown = {
  project: string;
  containers: string[];
  networks: string[];
  /** Its named volumes and its containers' anonymous ones. Empty unless the plan was made with `removeVolumes`. */
  volumes: string[];
};

export type AppTeardownPlan = {
  /**
   * False when Docker could not list containers. That is not "no apps": an app container with a
   * restart policy comes back with the daemon, against whatever was deleted meanwhile.
   */
  listed: boolean;
  /** Hub-installed apps, found by the managed labels, with everything of theirs that goes. */
  projects: AppProjectTeardown[];
  /**
   * Containers attached to a Hub network that belong neither to the Hub stack nor to an installed
   * app. The Hub cannot see or manage them, and a reset deletes the network and data they use.
   */
  unmanaged: string[];
};

/**
 * Lists what {@link executeAppTeardown} would remove, without changing anything.
 *
 * Apps are found by the managed labels, as before. Containers on a Hub network are found as well,
 * because the labels only cover what the Hub created. On beta-max (2026-09-22) four containers
 * named like Hub apps (`ci-hermes_ci-marketplace-ci-hermes-1`, …) had been started with
 * `docker run` after a reset: no compose or managed labels, on `ci-hub_network`, bind-mounting
 * `app-data/`. The fresh Hub had no rows for them and could not stop, expose, or uninstall them,
 * and a label-only reset would leave them running. `cihub uninstall` already removes every
 * container on these networks (runHubCleanup).
 *
 * This assumes one Hub per Docker daemon, as the managed labels carry no Hub identity.
 */
export function planAppTeardown(docker: DockerCliRunner, options: { removeVolumes: boolean }): AppTeardownPlan {
  let listed = true;
  const list = (args: string[]): string[] => {
    const { ok, stdout } = docker(args);
    if (!ok) listed = false;
    return ok ? parseNames(stdout) : [];
  };
  const listIfOk = (args: string[]): string[] => {
    const { ok, stdout } = docker(args);
    return ok ? parseNames(stdout) : [];
  };

  const projects = findManagedAppProjects(list).map((project) => {
    const containers = listIfOk(['ps', '-a', ...byComposeProject(project), '--format', '{{.Names}}'])
      .map(containerNameOf)
      .filter((name) => DOCKER_OBJECT_NAME.test(name));
    return {
      project,
      containers,
      networks: listIfOk(['network', 'ls', ...byComposeProject(project), '--format', '{{.Name}}']).filter((name) => DOCKER_OBJECT_NAME.test(name)),
      volumes: options.removeVolumes
        ? [
            ...listIfOk(['volume', 'ls', '-q', ...byComposeProject(project)]).filter((name) => DOCKER_OBJECT_NAME.test(name)),
            ...anonymousVolumesOf(docker, containers),
          ]
        : [],
    };
  });

  // Repeated `network` filters match a container on ANY of them. A container name has no spaces,
  // so everything after the first one is its compose project, empty when it has none.
  const onHubNetwork = list([
    'ps',
    '-a',
    ...HUB_NETWORK_NAMES.flatMap((network) => ['--filter', `network=${network}`]),
    '--format',
    `{{.Names}} ${COMPOSE_PROJECT_FORMAT}`,
  ]);
  const owned = new Set<string>([...HUB_STACK_PROJECT_NAMES, ...projects.map((entry) => entry.project)]);
  const unmanaged = new Set<string>();
  for (const line of onHubNetwork) {
    const space = line.indexOf(' ');
    const name = containerNameOf(space === -1 ? line : line.slice(0, space));
    const project = space === -1 ? undefined : line.slice(space + 1);
    if (project !== undefined && owned.has(project)) continue;
    if (DOCKER_OBJECT_NAME.test(name)) unmanaged.add(name);
  }

  return { listed, projects, unmanaged: [...unmanaged] };
}

/**
 * Removes what {@link planAppTeardown} listed: each app's containers, networks, and (when planned)
 * volumes, then the unmanaged containers. Those lose only the container. No named volume can
 * be traced to them, and their bind mounts live in the data directory the caller deletes, or keeps,
 * by its own policy.
 */
export function executeAppTeardown(docker: DockerCliRunner, plan: AppTeardownPlan): void {
  for (const { containers, networks, volumes } of plan.projects) {
    if (containers.length > 0) {
      docker(['rm', '-f', ...containers]);
    }
    for (const network of networks) {
      docker(['network', 'rm', network]);
    }
    for (const volume of volumes) {
      docker(['volume', 'rm', volume]);
    }
  }
  if (plan.unmanaged.length > 0) {
    docker(['rm', '-f', ...plan.unmanaged]);
  }
}

/**
 * Removes every Hub-managed marketplace app: its containers, its project networks, and, when
 * `removeVolumes` is set, its named and anonymous volumes. Also removes any other container on a Hub network
 * (see {@link planAppTeardown}). Returns what it removed.
 *
 * Run this BEFORE deleting the Hub state the apps depend on. Each app is its own compose project
 * outside the Hub stack, with bind mounts under the Hub data directory and Hub-issued credentials
 * in its environment. On core-2 (2026-09-17) a wipe that removed only the Hub stack and its data
 * directory left ci-memory, OpenClaw, Hermes, and import-tools running against deleted bind
 * sources, and their Hub MCP calls to the fresh Hub returned 401.
 */
export function removeManagedAppProjects(docker: DockerCliRunner, options: { removeVolumes: boolean }): AppTeardownPlan {
  const plan = planAppTeardown(docker, options);
  executeAppTeardown(docker, plan);
  return plan;
}

/**
 * Build all removable Hub state directories for the current platform.
 */
export function getHubStateDirs(input?: { cwd?: string; homeDir?: string; platform?: NodeJS.Platform }): CleanupDirTarget[] {
  const cwd = input?.cwd ?? process.cwd();
  const homeDir = input?.homeDir ?? homedir();
  const platform = input?.platform ?? process.platform;
  const pathLib = platform === 'win32' ? path.win32 : path.posix;

  if (platform === 'win32') {
    const appData = process.env.APPDATA || pathLib.join(homeDir, 'AppData', 'Roaming');
    const localAppData = process.env.LOCALAPPDATA || pathLib.join(homeDir, 'AppData', 'Local');

    if (!isWithinPath(appData, homeDir, platform) || !isWithinPath(localAppData, homeDir, platform)) {
      throw new Error('Windows app data directories point outside the user home directory; refusing cleanup.');
    }

    return [
      ...WINDOWS_STATE_NAMES.map((name) => ({ path: pathLib.join(appData, name), label: 'roaming data dir' })),
      ...WINDOWS_STATE_NAMES.map((name) => ({ path: pathLib.join(localAppData, name), label: 'local data dir' })),
      { path: pathLib.join(cwd, '.local'), label: 'repo-local .local' },
      { path: pathLib.join(cwd, '.config'), label: 'repo-local .config' },
      { path: pathLib.join(cwd, '.cache'), label: 'repo-local .cache' },
    ];
  }

  const xdgDataHome = usableXdgDataHome(process.env, homeDir) || pathLib.join(homeDir, '.local', 'share');
  const xdgConfigHome = process.env.XDG_CONFIG_HOME || pathLib.join(homeDir, '.config');
  const xdgCacheHome = process.env.XDG_CACHE_HOME || pathLib.join(homeDir, '.cache');

  if (
    !isWithinPath(xdgDataHome, homeDir, platform) ||
    !isWithinPath(xdgConfigHome, homeDir, platform) ||
    !isWithinPath(xdgCacheHome, homeDir, platform)
  ) {
    throw new Error('XDG directories point outside the user home directory; refusing cleanup.');
  }

  return [
    ...HUB_STATE_NAMES.map((name) => ({ path: pathLib.join(xdgDataHome, name), label: 'data dir' })),
    ...HUB_STATE_NAMES.map((name) => ({ path: pathLib.join(xdgConfigHome, name), label: 'config dir' })),
    ...HUB_STATE_NAMES.map((name) => ({ path: pathLib.join(xdgCacheHome, name), label: 'cache dir' })),
    { path: pathLib.join(cwd, '.local'), label: 'repo-local .local' },
    { path: pathLib.join(cwd, '.config'), label: 'repo-local .config' },
    { path: pathLib.join(cwd, '.cache'), label: 'repo-local .cache' },
  ];
}

/**
 * The desktop's tunnel folder: `tunnel` beside the `companion-hub` data folder that
 * {@link getHubStateDirs} lists (compose mounts `${ROOT_FOLDER_HOST}/../tunnel`).
 */
export function getDesktopTunnelDir(input?: { homeDir?: string; platform?: NodeJS.Platform }): string {
  const homeDir = input?.homeDir ?? homedir();
  const platform = input?.platform ?? process.platform;
  const pathLib = platform === 'win32' ? path.win32 : path.posix;
  const dataHome =
    platform === 'win32'
      ? process.env.APPDATA || pathLib.join(homeDir, 'AppData', 'Roaming')
      : usableXdgDataHome(process.env, homeDir) || pathLib.join(homeDir, '.local', 'share');
  return pathLib.join(dataHome, 'tunnel');
}

/**
 * True when `content` is a cloudflared tunnel token: base64 of a JSON object holding the account
 * tag (a), tunnel id (t) and tunnel secret (s). Missing base64 padding is accepted.
 */
export function isCloudflaredTunnelToken(content: string): boolean {
  const encoded = content.replace(/\s/g, '');
  // Buffer.from skips characters that are not base64, so reject them before decoding.
  if (!encoded || encoded.length % 4 === 1 || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) {
    return false;
  }
  try {
    const parsed: unknown = JSON.parse(Buffer.from(encoded, 'base64').toString('utf8'));
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) && ['a', 't', 's'].every((key) => key in parsed);
  } catch {
    return false;
  }
}

const TUNNEL_TOKEN_MAX_BYTES = 4096;

function lstatOrNull(targetPath: string) {
  try {
    return lstatSync(targetPath, { throwIfNoEntry: false }) ?? null;
  } catch {
    return null;
  }
}

/** True for a real (not symlinked) folder with nothing in it. */
export function isEmptyRealDir(targetPath: string): boolean {
  const stat = lstatOrNull(targetPath);
  if (!stat?.isDirectory()) {
    return false;
  }
  try {
    return readdirSync(targetPath).length === 0;
  } catch {
    return false;
  }
}

function readRegularFile(targetPath: string, maxBytes = Number.POSITIVE_INFINITY): string | null {
  const stat = lstatOrNull(targetPath);
  if (!stat?.isFile() || stat.size > maxBytes) {
    return null;
  }
  try {
    return readFileSync(targetPath, 'utf8');
  } catch {
    return null;
  }
}

/**
 * Hub files in a tunnel folder beside a data folder. `tunnel` is a generic name another program
 * could also use, so this applies the package uninstallers' rules: the token only when it is a
 * cloudflared token, and the markers only when they carry a tunnelId. Symlinked files are skipped.
 * `cihub reset` and `cihub clean` use the same rules on an appliance (removeHubTunnelFiles).
 */
export function hubFilesInTunnelDir(tunnelDir: string, pathLib: typeof path.posix = path): string[] {
  const files: string[] = [];
  const tokenPath = pathLib.join(tunnelDir, 'token');
  const token = readRegularFile(tokenPath, TUNNEL_TOKEN_MAX_BYTES);
  if (token !== null && isCloudflaredTunnelToken(token)) {
    files.push(tokenPath);
  }
  for (const marker of ['registration.json', 'leftover.json']) {
    const markerPath = pathLib.join(tunnelDir, marker);
    if (readRegularFile(markerPath)?.includes('"tunnelId"')) {
      files.push(markerPath);
    }
  }
  const clearedMarker = pathLib.join(tunnelDir, '.user-cleared-token');
  const clearedStat = lstatOrNull(clearedMarker);
  if (clearedStat && !clearedStat.isDirectory()) {
    files.push(clearedMarker);
  }
  return files;
}

function isSafeDeletionTarget(targetPath: string, cwd: string, homeDir: string, platform: NodeJS.Platform): boolean {
  return isWithinPath(targetPath, homeDir, platform) || (isWithinPath(cwd, homeDir, platform) && isWithinPath(targetPath, cwd, platform));
}

function runCommand(
  file: string,
  args: string[],
  options: {
    dryRun: boolean;
    logger: CleanupLogger;
    cwd: string;
    execFile: (file: string, args: string[], cwd?: string) => ExecResult;
    summary: CleanupSummary;
  },
): string {
  const command = [file, ...args].join(' ');
  options.summary.attemptedCommands += 1;
  if (options.dryRun) {
    options.logger.info(`[dry-run] ${command}`);
    return '';
  }

  const result = options.execFile(file, args, options.cwd);
  if (!result.ok) {
    options.summary.failedCommands += 1;
    options.logger.warn(`Command failed: ${command}`);
    if (result.error) {
      options.logger.warn(result.error);
    }
    return '';
  }
  return result.stdout;
}

function removeDirectory(
  target: CleanupDirTarget,
  options: {
    dryRun: boolean;
    cwd: string;
    homeDir: string;
    platform: NodeJS.Platform;
    logger: CleanupLogger;
    exists: (targetPath: string) => boolean;
    removeDir: (targetPath: string) => void;
    summary: CleanupSummary;
  },
) {
  if (!isSafeDeletionTarget(target.path, options.cwd, options.homeDir, options.platform)) {
    options.summary.failedDirs += 1;
    options.logger.error(`Blocked unsafe path: ${target.path}`);
    return;
  }

  if (!options.exists(target.path)) {
    options.summary.skippedDirs += 1;
    return;
  }

  if (options.dryRun) {
    options.summary.removedDirs += 1;
    options.logger.info(`[dry-run] remove ${target.label}: ${target.path}`);
    return;
  }

  try {
    options.removeDir(target.path);
    options.summary.removedDirs += 1;
    options.logger.info(`Removed ${target.label}: ${target.path}`);
  } catch (error) {
    options.summary.failedDirs += 1;
    options.logger.error(`Failed removing ${target.label}: ${target.path}`);
    options.logger.error(String(error));
  }
}

/**
 * Execute the Hub uninstall cleanup workflow.
 */
export function runHubCleanup(options?: CleanupOptions): CleanupSummary {
  const cwd = options?.cwd ?? process.cwd();
  const homeDir = options?.homeDir ?? homedir();
  const platform = options?.platform ?? process.platform;
  const pathLib = platform === 'win32' ? path.win32 : path.posix;
  const dryRun = options?.dryRun ?? false;
  const logger = options?.logger ?? defaultLogger();
  const execFile = options?.execFile ?? defaultExecFile;
  const exists = options?.exists ?? existsSync;
  const removeDirImpl = options?.removeDir ?? ((targetPath: string) => rmSync(targetPath, { recursive: true, force: true }));

  const summary: CleanupSummary = {
    removedDirs: 0,
    skippedDirs: 0,
    failedDirs: 0,
    attemptedCommands: 0,
    failedCommands: 0,
    dryRun,
  };

  logger.info(`Starting comprehensive uninstall cleanup${dryRun ? ' (dry-run)' : ''}`);

  const commandContext = {
    dryRun,
    logger,
    cwd,
    execFile,
    summary,
  };
  const docker = (...args: string[]) => runCommand('docker', args, commandContext);
  const dockerRunner: DockerCliRunner = (args) => {
    const failedBefore = summary.failedCommands;
    const stdout = docker(...args);
    return { ok: summary.failedCommands === failedBefore, stdout };
  };

  // Collect the unique image IDs used by a compose project's containers (pulled or built). Must be
  // called before those containers are removed, because the refs can't be recovered after.
  const snapshotProjectImages = (project: string, containerIds: string[]): string[] => {
    const fromContainers = containerIds.flatMap((id) => parseNames(docker('inspect', '--format', '{{.Image}}', id)));
    const labeled = parseNames(docker('images', ...byComposeProject(project), '-q'));
    return [...new Set([...fromContainers, ...labeled])];
  };

  const containerNames = new Set<string>();
  const containerListings = [
    ...HUB_NETWORK_NAMES.map((network) => ['ps', '-a', '--filter', `network=${network}`, '--format', '{{.Names}}']),
    ...HUB_STACK_PROJECT_NAMES.map((project) => ['ps', '-a', ...byComposeProject(project), '--format', '{{.Names}}']),
    ['ps', '-a', '--filter', 'name=e2e-', '--format', '{{.Names}}'],
  ];

  for (const args of containerListings) {
    const output = docker(...args);
    for (const names of parseNames(output)) {
      containerNames.add(containerNameOf(names));
    }
  }

  // Snapshot Hub stack image IDs before any containers are removed.
  const hubImages = [
    ...new Set(
      HUB_STACK_PROJECT_NAMES.flatMap((project) =>
        snapshotProjectImages(project, parseNames(docker('ps', '-a', ...byComposeProject(project), '-q'))),
      ),
    ),
  ];

  const hubAnonymousVolumes = planHubAnonymousVolumes(dockerRunner, HUB_STACK_PROJECT_NAMES);

  // Marketplace apps installed by Hub run as their own compose projects (<app>_<store>),
  // separate from the Hub stack. Hub stamps every managed app container with canonical and
  // legacy managed labels (store-agnostic). Tear these down BEFORE the shared Hub networks
  // below: main app services attach to those networks, so removing either while an app
  // container is still attached would fail. The Hub stack projects are excluded here; the
  // dedicated Hub teardown (which also snapshots Hub images) handles them.
  const managedProjects = findManagedAppProjects((args) => parseNames(docker(...args)));

  const sharedNetworks = new Set<string>(['bridge', 'host', 'none', ...HUB_NETWORK_NAMES]);
  for (const project of managedProjects) {
    const containerIds = parseNames(docker('ps', '-a', ...byComposeProject(project), '-q'));
    const projectImages = snapshotProjectImages(project, containerIds);
    const anonymousVolumes = anonymousVolumesOf(dockerRunner, containerIds);

    for (const containerId of containerIds) {
      docker('rm', '-f', containerId);
    }

    const projectNetworks = docker('network', 'ls', ...byComposeProject(project), '--format', '{{.Name}}');
    for (const networkName of parseNames(projectNetworks).filter((name) => !sharedNetworks.has(name))) {
      docker('network', 'rm', networkName);
    }

    const projectVolumes = docker('volume', 'ls', ...byComposeProject(project), '--format', '{{.Name}}');
    for (const volumeName of [...parseNames(projectVolumes), ...anonymousVolumes]) {
      docker('volume', 'rm', volumeName);
    }

    for (const imageId of projectImages) {
      docker('image', 'rm', '-f', imageId);
    }
  }

  // Hub stack teardown — safe to remove the shared networks now that app containers are gone.
  for (const name of containerNames) {
    docker('rm', '-f', name);
  }

  // Every volume compose made for one of the Hub's own projects, whatever its name (appliances installed as
  // `runtipi` included, as `cihub reset` takes them), and the ones isRelatedVolume names. A volume plugin can
  // name a volume outside Docker's charset; like planAppTeardown, leave such a name out of the argv.
  const hubVolumes = new Set(
    [
      ...HUB_STACK_PROJECT_NAMES.flatMap((project) => parseNames(docker('volume', 'ls', ...byComposeProject(project), '--format', '{{.Name}}'))),
      ...parseNames(docker('volume', 'ls', '--format', '{{.Name}}')).filter(isRelatedVolume),
    ].filter((name) => DOCKER_OBJECT_NAME.test(name)),
  );
  for (const volumeName of hubVolumes) {
    docker('volume', 'rm', volumeName);
  }
  if (!removeHubAnonymousVolumes(dockerRunner, hubAnonymousVolumes).checked) {
    logger.info(`${UNCHECKED_VOLUMES}.`);
  }

  removeHubNetworks(dockerRunner);

  const networkOutput = docker('network', 'ls', '--format', '{{.Name}}');
  for (const networkName of parseNames(networkOutput).filter((name) => name.includes('e2e'))) {
    docker('network', 'rm', networkName);
  }

  for (const imageId of hubImages) {
    docker('image', 'rm', '-f', imageId);
  }

  for (const project of HUB_STACK_PROJECT_NAMES) {
    docker('compose', '--project-name', project, '-f', 'docker-compose.prod.yml', 'down', '-v');
  }
  docker('compose', '--project-name', 'ci-hub', '-f', 'docker-compose.local.yml', 'down', '-v');

  if (platform !== 'win32' && exists('/tmp/.buildx-cache')) {
    runCommand('rm', ['-rf', '/tmp/.buildx-cache'], commandContext);
  }

  const stateDirs = getHubStateDirs({ cwd, homeDir, platform });
  const directTargets: CleanupDirTarget[] = [
    { path: pathLib.join(cwd, '.internal'), label: '.internal' },
    { path: pathLib.join(cwd, 'tunnel', 'token'), label: 'tunnel/token' },
    // The backend's markers beside the token; a leftover registration.json would let a later token start the tunnel.
    { path: pathLib.join(cwd, 'tunnel', 'registration.json'), label: 'tunnel/registration.json' },
    { path: pathLib.join(cwd, 'tunnel', 'leftover.json'), label: 'tunnel/leftover.json' },
    { path: pathLib.join(cwd, 'tunnel', '.user-cleared-token'), label: 'tunnel/.user-cleared-token' },
    { path: pathLib.join(cwd, 'tunnel', 'certs'), label: 'tunnel/certs' },
    ...stateDirs,
  ];

  const removeOptions = {
    dryRun,
    cwd,
    homeDir,
    platform,
    logger,
    exists,
    removeDir: removeDirImpl,
    summary,
  };

  for (const target of directTargets) {
    removeDirectory(target, removeOptions);
  }

  // The desktop data folder removed above keeps its tunnel token beside it, not inside it, so a
  // reinstall would otherwise reconnect the old tunnel before pairing.
  const desktopTunnelDir = getDesktopTunnelDir({ homeDir, platform });
  // Never reach through a symlinked folder: paths below it would resolve somewhere else.
  if (lstatOrNull(desktopTunnelDir)?.isDirectory()) {
    for (const filePath of hubFilesInTunnelDir(desktopTunnelDir, pathLib)) {
      removeDirectory({ path: filePath, label: 'desktop tunnel file' }, removeOptions);
    }
    // The backend creates certs/ empty; the folder itself goes only once nothing else is left in it.
    for (const dirPath of [pathLib.join(desktopTunnelDir, 'certs'), desktopTunnelDir]) {
      if (!dryRun && isEmptyRealDir(dirPath)) {
        removeDirectory({ path: dirPath, label: 'empty desktop tunnel dir' }, removeOptions);
      }
    }
  }

  logger.info('Cleanup complete');
  logger.info(
    `Summary: removedDirs=${summary.removedDirs} skippedDirs=${summary.skippedDirs} failedDirs=${summary.failedDirs} attemptedCommands=${summary.attemptedCommands} failedCommands=${summary.failedCommands}`,
  );

  return summary;
}
