/**
 * C3 of `cihub pool doctor`: does the Hub container see the tailscaled this host is running?
 *
 * systemd deletes tailscaled's runtime folder when tailscaled stops and makes a new one when it starts, and a
 * Tailscale package upgrade does both. A container that bound the old folder keeps a deleted, empty copy, so the
 * Hub reads "not connected" while the host's own `tailscale status` (C1) is fine. Only the container knows what
 * it can see, so this asks it with a read-only `docker exec`.
 */
import type { PoolCheck } from '../pool-diagnostics-cli.js';
import { sanitizeForBox } from './cli-ui.js';
import { readContainerOutput } from './docker-exec-output.js';

/** Where the Hub looks for tailscaled's socket, in its order. A test holds this to `HOST_TAILSCALE_SOCKETS` in the Tailscale service. */
export const HUB_TAILSCALE_SOCKETS = ['/var/run/tailscale/tailscaled.sock', '/host/run/tailscale/tailscaled.sock'] as const;

/** The folder the compose file binds for the first socket, and the view of the host's `/var/run` that carries the second. */
const SOCKET_FOLDER = '/var/run/tailscale';
const PARENT_MOUNT = '/host/run';

/** What the Hub container sees of the host's tailscaled. */
export interface HubTailscaleView {
  /** The sockets of {@link HUB_TAILSCALE_SOCKETS} that exist in the container, in the Hub's own order. */
  sockets: string[];
  /**
   * Link count of the container's `/var/run/tailscale`, or null when the container has no such folder.
   * A folder that was deleted on the host after the container started has a count of 0; a live one has
   * at least 2.
   */
  folderLinks: number | null;
  /** Whether the container has the `/host/run` view of the host's `/var/run`, which a restart of tailscaled cannot strand. */
  parentMounted: boolean;
  /** Whether the Hub's own `hub-tailscale` sidecar answers, which the Hub falls back to when the host's tailscaled is out of reach. */
  sidecarAnswers: boolean;
}

/**
 * The probe, in POSIX `sh` (the Hub image is Alpine). It reads and never writes. It prints `probe=1` first, so an
 * exec whose output was lost (see `docker-exec-output.ts`) reads as empty and is run again. The sidecar is asked only
 * when no socket is there to use, as `TailscaleService.resolveStrategy` does, and never decides the exit status.
 */
export const HUB_TAILSCALE_VIEW_SCRIPT = [
  'echo probe=1',
  'found=0',
  `for s in ${HUB_TAILSCALE_SOCKETS.join(' ')}; do if [ -S "$s" ]; then echo "socket=$s"; found=1; fi; done`,
  `if [ -d ${SOCKET_FOLDER} ]; then echo "folderLinks=$(stat -c %h ${SOCKET_FOLDER} 2>/dev/null)"; fi`,
  `if [ -d ${PARENT_MOUNT} ]; then echo parent=1; fi`,
  'if [ "$found" = 0 ] && command -v docker >/dev/null 2>&1; then',
  '  sidecar=hub-tailscale',
  '  if [ -n "$TAILSCALE_SIDECAR_CONTAINER" ]; then sidecar=$TAILSCALE_SIDECAR_CONTAINER; fi',
  '  if timeout 5 docker exec "$sidecar" tailscale version >/dev/null 2>&1; then echo sidecar=1; fi',
  'fi',
  'exit 0',
].join('\n');

/** The pure half of {@link readHubTailscaleView}. Null when the output is not the probe's. */
export function parseHubTailscaleView(stdout: string): HubTailscaleView | null {
  const view: HubTailscaleView = { sockets: [], folderLinks: null, parentMounted: false, sidecarAnswers: false };
  let sawProbe = false;
  for (const line of stdout.split('\n')) {
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    const value = line.slice(eq + 1).trim();
    if (key === 'probe') sawProbe = value === '1';
    // Only the paths the probe was asked about are believed, whatever else a command printed.
    else if (key === 'socket' && (HUB_TAILSCALE_SOCKETS as readonly string[]).includes(value)) view.sockets.push(value);
    else if (key === 'folderLinks' && /^\d+$/.test(value)) view.folderLinks = Number(value);
    else if (key === 'parent') view.parentMounted = value === '1';
    else if (key === 'sidecar') view.sidecarAnswers = value === '1';
  }
  return sawProbe ? view : null;
}

/** The sidecar gets 5 s inside the container; the rest of the script is a few `stat` calls. */
const PROBE_TIMEOUT_MS = 20_000;

/** What the Hub container sees, or why it could not be asked. */
export function readHubTailscaleView(container: string): { view: HubTailscaleView | null; reason: string | null } {
  const result = readContainerOutput(container, ['sh', '-c', HUB_TAILSCALE_VIEW_SCRIPT], { timeoutMs: PROBE_TIMEOUT_MS });
  const command = `\`docker exec ${sanitizeForBox(container)}\``;
  if (result.status !== 0) return { view: null, reason: `${command} did not answer (is the Hub container running?)` };
  const view = parseHubTailscaleView(result.stdout);
  return view ? { view, reason: null } : { view: null, reason: `${command} printed nothing this check can read` };
}

export interface HubTailscaleViewInput {
  /** The host this runs on. Only Linux hosts hand a container their tailscaled's socket. */
  platform: NodeJS.Platform;
  /** What the host's own tailscale CLI says (C1's reading). */
  host: { available: boolean; backendState: string | null };
  /**
   * Where the Docker engine runs: the host name `docker info` gives for it, or null when it did not say. A Docker Desktop
   * VM or a remote engine has another name, and its containers cannot see this host's `/var/run`.
   */
  engine: { host: string | null; thisHost: string };
  /** The running Hub container the view was read from, or null when there is none. */
  container: string | null;
  /** The container's view, or null when it could not be read. */
  view: HubTailscaleView | null;
  /** Why `view` is null, when it is. */
  viewReason: string | null;
}

const ID = 'C3';
const LABEL = 'Hub sees tailscaled';

function skipped(detail: string): PoolCheck {
  return { id: ID, label: LABEL, verdict: 'skipped', detail };
}

/** C3. Both sides have to be known first: a host with no running tailscaled gives the Hub nothing to see (C1 says so), and a Hub that cannot be asked decides nothing. */
export function checkHubTailscaleView(input: HubTailscaleViewInput): PoolCheck {
  const { host, view } = input;

  if (input.platform !== 'linux') {
    return skipped(
      "not run — only a Linux host hands the Hub container its tailscaled's socket; Docker Desktop's VM cannot see this machine's Tailscale",
    );
  }
  if (!host.available) {
    return skipped(
      "not run — this host's tailscale CLI is missing or did not answer, so there is no running host tailscaled for the Hub to see (see C1)",
    );
  }
  if (host.backendState !== 'Running') {
    return skipped(
      `not run — this host's tailscaled reports ${sanitizeForBox(host.backendState ?? 'no state')}, so there is nothing for the Hub to see (see C1)`,
    );
  }
  if (input.container === null) {
    return skipped('not run — no Hub container is running here to ask');
  }
  if (input.engine.host !== null && input.engine.host !== input.engine.thisHost) {
    return skipped(
      `not run — the Docker engine runs on ${sanitizeForBox(input.engine.host)}, not on this host (${sanitizeForBox(input.engine.thisHost)}), so its containers cannot see this host's tailscaled`,
    );
  }
  const container = sanitizeForBox(input.container);
  if (view === null) {
    return {
      id: ID,
      label: LABEL,
      verdict: 'unknown',
      detail: `cannot determine, because ${input.viewReason ?? 'the Hub container could not be asked what it sees'}`,
      notes: ['The check compares what the host runs with what the Hub container can reach; it needs the container to answer.'],
    };
  }

  const [reached] = view.sockets;
  if (reached !== undefined) {
    return {
      id: ID,
      label: LABEL,
      verdict: 'ok',
      detail: `the Hub sees a tailscaled socket at ${sanitizeForBox(reached)}`,
      ...(view.folderLinks === 0 && {
        notes: [
          `The Hub's own ${SOCKET_FOLDER} is a deleted folder (tailscaled stopped or restarted after the Hub started), and the ${PARENT_MOUNT} view`,
          'carries the socket instead, which is what it is there for. Nothing needs doing.',
        ],
      }),
    };
  }

  // The Hub falls back to its own sidecar (a different tailnet node) when the host's tailscaled is out of reach.
  if (view.sidecarAnswers) {
    return skipped("not run — the Hub does not use this host's tailscaled: it reaches Tailscale through its own hub-tailscale sidecar");
  }

  const stale = view.folderLinks === 0;
  // A container with no such folder at all was created from a compose file that never bound one: a restart has nothing to rebind.
  const noFolder = view.folderLinks === null;
  return {
    id: ID,
    label: LABEL,
    verdict: 'fail',
    detail: stale
      ? "this host's tailscaled is running, but the Hub holds a deleted copy of its socket folder"
      : "this host's tailscaled is running, but the Hub sees no tailscaled socket",
    notes: [
      ...(stale
        ? [
            `systemd deletes tailscaled's folder (${SOCKET_FOLDER}) when tailscaled stops and makes a new one when it starts, and a Tailscale package`,
            'upgrade does both. A container keeps the folder it was started with, so this Hub sees an empty one.',
          ]
        : [`Neither ${SOCKET_FOLDER} nor ${PARENT_MOUNT}/tailscale holds a tailscaled socket in the Hub.`]),
      'Until it is fixed the Hub reads `Tailscale ✗ not connected` and `Node (unknown)` in `cihub pool status`, and every pool peer answers',
      '401, while `tailscale status` on this host looks fine.',
      ...mountNotes(view),
    ],
    commands: noFolder ? ['cihub compose refresh'] : [`docker restart ${container}`],
  };
}

/** What the mounts the Hub has say about why it cannot see the socket, and what fixes that. */
function mountNotes(view: HubTailscaleView): string[] {
  const noFolder = view.folderLinks === null;
  if (view.parentMounted && noFolder) {
    return [
      `This Hub has ${PARENT_MOUNT} but no ${SOCKET_FOLDER} folder. A rootless engine reaches tailscaled only through that folder mount, and the`,
      'compose files of Hub 0.3.18 and 0.3.19 leave it out. `cihub compose refresh` shows what the compose file built into this cihub would change.',
    ];
  }
  if (view.parentMounted) {
    return [
      `This Hub does have ${PARENT_MOUNT}, where a new folder shows up by itself, and it holds no socket there. The engine is probably rootless`,
      `(its /run is a copy that leaves the host's out), or tailscaled keeps its socket elsewhere: TAILSCALE_SOCKET_DIR and TAILSCALE_SOCKET_PARENT`,
      'in the env file say where. Restarting the Hub picks up a replaced folder; on a rootless engine that is needed after every restart of',
      'tailscaled, unless tailscaled keeps its folder (docs/private-vpn.md, "After tailscaled restarts on the host").',
    ];
  }
  if (noFolder) {
    return [
      `This Hub mounts neither ${SOCKET_FOLDER} nor ${PARENT_MOUNT}, so its compose file predates the host Tailscale mounts and a restart cannot help.`,
      'B3 compares that file with the one built into this cihub, and `cihub compose refresh` shows what replacing it would change.',
    ];
  }
  return [
    `This Hub has no ${PARENT_MOUNT} mount, which is how a Hub finds tailscaled's new folder without a restart (the compose file declares it from Hub 0.3.18).`,
    'Restarting fixes it until tailscaled restarts again. B3 says whether the compose file this container was created from has the mount,',
    'and what brings that file up to date.',
  ];
}
