import { Injectable, Logger } from '@nestjs/common';
import { execFile } from 'node:child_process';
import { access, constants, stat } from 'node:fs/promises';
import path from 'node:path';
import { hubContainerName } from '@/common/constants';
import { hubPortProbeAddress, hubPortProbeHost } from '@/modules/custom-apps/port-expose-reachability';

/**
 * Why a Hub that holds the host's `tailscale` CLI still cannot reach a tailscaled. Without the CLI there is nothing to diagnose.
 *
 * - `socket-folder-replaced`: the folder the compose file binds for the socket was deleted on the host after this container
 *   started (systemd does that whenever tailscaled stops, and a package upgrade stops it). The Hub keeps the deleted, empty
 *   folder until the container restarts.
 * - `socket-not-found`: no socket in either place. Tailscaled is not running, or its socket is where this container cannot
 *   see it (a compose file older than the `/host/run` mount, or a rootless engine). Only the host can tell which.
 */
export type TailscaleSocketProblem = 'socket-folder-replaced' | 'socket-not-found';

export interface TailscalePeerDevice {
  id?: string;
  nodeFqdn: string;
  hostname: string | null;
  ip: string | null;
  online?: boolean;
  os?: string | null;
}

export interface TailscaleStatus {
  installed: boolean;
  connected: boolean;
  version: string | null;
  hostname: string | null;
  nodeFqdn: string | null;
  tailnet: string | null;
  ip: string | null;
  supportsServices: boolean;
  /** True when HTTPS certificates (and therefore Tailscale Serve) are enabled for the tailnet. */
  httpsAvailable: boolean;
  backendState: string | null;
  authUrl: string | null;
  peers?: TailscalePeerDevice[];
  /** This node's ACL tags (`Self.Tags`); empty for a node signed in with a user account. */
  tags?: string[];
  /** This node's stable ID (`Self.ID`), which the Tailscale API takes as a device ID. */
  stableNodeId?: string | null;
  /** Why no tailscaled could be reached, when the Hub holds the host's CLI and can say. Unset whenever a tailscaled answered. */
  socketProblem?: TailscaleSocketProblem | null;
  /** True when no tailscaled answers but signing in would start the Hub's own (`hub-tailscale`). Unset whenever one answered. */
  canStart?: boolean;
}

export interface TailscaleServeEntry {
  service: string;
  proto: string;
  mountPoint: string;
  dest: string;
  listenPort?: number;
  /**
   * The node name this listener answers TLS for, lower-cased without the trailing dot.
   *
   * tailscaled keys every web listener by `<name>:<port>` and only completes a handshake for a
   * name it holds a listener for. After a tailnet rename the old listener stays behind and the
   * new name has none, so the port alone cannot say whether peers can reach this node.
   */
  host?: string;
  rawServiceName?: string;
}

interface TailscaleServeServiceConfig {
  Dest?: string;
}

interface TailscaleServeWebHandler {
  Proxy?: string;
  Path?: string;
}

/**
 * One `Web` listener of `tailscale serve status --json` (ipn.WebServerConfig).
 *
 * Mount points sit one level down, under `Handlers`. Tailscale 1.98.2 on core-6 and 1.102.3 on
 * core-17 both print `"<node>.<tailnet>:443": { "Handlers": { "/": { "Proxy": … } } }`. Reading
 * the listener as the handler map made every entry look like mount `Handlers` with no target, so
 * the sync never recognised the Hub as published and re-ran `tailscale serve` every five minutes.
 */
interface TailscaleServeWebServerConfig {
  Handlers?: Record<string, TailscaleServeWebHandler | null>;
}

/**
 * Whether tailscaled refused a `tailscale serve` write because the caller is neither root nor the
 * host's Tailscale operator.
 *
 * In host mode the Hub talks to the mounted tailscaled socket as its own uid: root on beta-1,
 * beta-glass and fzzy, but the host's `ci` account on most appliances (uid 1000, or 1001 on
 * core-2, core-3 and core-6). tailscaled accepts Serve writes only from root or the host's
 * operator, so a host that never ran `tailscale set --operator` answers every publish with
 * `sending serve config: Access denied: serve config denied`. Retrying cannot succeed until
 * someone on the host grants the operator role.
 */
export function isServePermissionDenied(error: unknown): boolean {
  if (!(error instanceof Error)) {
    return false;
  }
  const execErr = error as ExecError;
  const output = [error.message, execErr.stderr?.toString() ?? '', execErr.stdout?.toString() ?? ''].join('\n');
  return /serve config denied|tailscale set --operator/i.test(output);
}

/**
 * The host command that lets the Hub's own uid write Tailscale Serve config.
 *
 * The container's passwd file does not name the host account (uid 1000 is `ci` on the host but
 * may be `node` in the image), and `--operator` takes a host username. `id -nu <uid>` resolves it
 * where the command runs, so the command can be pasted as-is. The `&&` matters: where the uid has
 * no host account, a bare `--operator="$(id -nu <uid>)"` still runs with an empty name and clears
 * whichever operator the host already had.
 *
 * Where the platform has no uid, the command names a `<user>` placeholder to fill in.
 */
export function servePermissionCommand(uid: number | null = process.getuid?.() ?? null): string {
  if (uid === null) {
    return 'sudo tailscale set --operator=<user>';
  }
  return `u="$(id -nu ${uid})" && sudo tailscale set --operator="$u"`;
}

/** {@link servePermissionCommand} as the Hub's log gives it, saying which account it is for. */
export function servePermissionRemedy(uid: number | null = process.getuid?.() ?? null): string {
  if (uid === null) {
    return `${servePermissionCommand(uid)}, where <user> is the host account that runs the Hub`;
  }
  return `${servePermissionCommand(uid)} (the Hub runs as uid ${uid})`;
}

/**
 * Whether tailscaled refuses the Hub's Tailscale Serve changes, as `GET /tailscale/status` reports
 * it. Only the Private VPN sync writes Serve config, so only the sync records a refusal.
 */
export interface TailscaleServePermission {
  /** True from a refused Serve write until a later write succeeds. */
  denied: boolean;
  /** While denied, the command to run once on the host; see {@link servePermissionCommand}. */
  remedy: string | null;
  /** While denied, when the refusal began (ISO 8601). */
  deniedSince: string | null;
}

interface ExecError extends Error {
  stdout?: string | Buffer;
  stderr?: string | Buffer;
}

type ExecStrategy = 'host' | 'sidecar';

const DEFAULT_TAILSCALE_LOGIN_SERVER = '--login-server=https://controlplane.tailscale.com';
const DEFAULT_TAILSCALE_EXTRA_ARGS = [DEFAULT_TAILSCALE_LOGIN_SERVER, '--accept-routes'];

/**
 * The Docker bridges older Hubs advertised by default as subnet routes.
 *
 * ⚠ NOT ADVERTISED ANY MORE. Once a tailnet admin approved the route, every tailnet device that
 * accepts routes could reach whatever sits on those bridges — the Hub's own API port and Traefik —
 * without Tailscale Serve, and a client running Docker that accepted it lost its own Docker traffic
 * on the same range. Nothing needs it: apps live on their own 10.x networks the route never covered
 * and are reached through their Serve URLs, the inference pool talks to peers' Tailscale addresses,
 * and Docker hands these bridges whatever range is free, so the two fixed ranges often matched
 * nothing of the Hub's. An operator who wants a route sets `HUB_TAILSCALE_EXTRA_ARGS`.
 */
const RETIRED_DEFAULT_ROUTES = new Set(['172.18.0.0/16', '172.19.0.0/16']);

/** A `tailscale up` flag's name, without its value: `--advertise-routes=10.0.0.0/8` is `--advertise-routes`. */
function upFlagName(arg: string): string {
  return arg.split('=', 1)[0]?.toLowerCase() ?? arg;
}

function normalizeDnsName(value: string | null | undefined): string | null {
  const trimmed = value?.trim();
  if (!trimmed) {
    return null;
  }

  return trimmed.replace(/\.+$/, '') || null;
}

/** The status of a tailscaled the Hub cannot reach. */
function notInstalledStatus(): TailscaleStatus {
  return {
    installed: false,
    connected: false,
    version: null,
    hostname: null,
    nodeFqdn: null,
    tailnet: null,
    ip: null,
    supportsServices: false,
    httpsAvailable: false,
    backendState: null,
    authUrl: null,
    peers: [],
  };
}

/**
 * Where the Hub container finds the host's tailscaled socket, first match wins.
 *
 * The first is the CLI's own default, where the compose file mounts the socket's folder. That mount
 * goes stale when tailscaled restarts, because systemd deletes the folder and makes a new one. So the
 * compose file also mounts the folder's parent at `/host/run`, where the new folder shows up, and the
 * CLI is pointed at it with `--socket`. The folder mount stays first because under rootless Docker
 * `/host/run` holds only links into a mount the non-recursive bind leaves out (CI-Hub#2659).
 */
export const HOST_TAILSCALE_SOCKETS = ['/var/run/tailscale/tailscaled.sock', '/host/run/tailscale/tailscaled.sock'] as const;

@Injectable()
export class TailscaleService {
  private readonly logger = new Logger(TailscaleService.name);
  private readonly binaryPath = '/usr/bin/tailscale';
  /** The host socket {@link isSocketAvailable} last found, when it is not the CLI's default. */
  private hostSocketFlag: string | null = null;
  /** Docker sidecar for Tailscale (`hub-tailscale`, `private-vpn` profile) when the host has no Tailscale socket */
  private readonly sidecarContainer = process.env.TAILSCALE_SIDECAR_CONTAINER ?? 'hub-tailscale';
  /** Upstream for `tailscale serve` when using sidecar (Traefik service name:port) */
  private readonly serveUpstreamSidecar = process.env.TAILSCALE_SERVE_UPSTREAM ?? 'traefik:80';

  private strategyCache: { value: ExecStrategy | null; expires: number } | null = null;
  private static readonly STRATEGY_TTL_MS = 30_000;

  /**
   * Short-lived cache for {@link getStatusCached}. Every read of `getStatus`
   * shells out (`tailscale status --json`, via `docker exec` in sidecar mode),
   * which is fine for settings pages but not for the memory-connect status
   * endpoint — that is hit on every top-level navigation of every
   * memory-consumer app. Connection state changes through this service's own
   * `connectWithAuthKey`/`disconnect` (which invalidate), so 30s of staleness
   * only ever delays noticing an out-of-band change.
   */
  private statusCache: { value: TailscaleStatus; expires: number } | null = null;
  /** Bumped by {@link invalidateStatusCache}. */
  private statusCacheGeneration = 0;
  private static readonly STATUS_TTL_MS = 30_000;

  /**
   * When tailscaled began refusing the Hub's Tailscale Serve writes, while it still does.
   *
   * Kept here rather than in the sync, so that `GET /tailscale/status` can report it. The sync
   * only logged it, so on a host without an operator every Private VPN app read "Pending" and
   * nothing on the Hub's pages said why (CI-Hub#1766).
   */
  private servePermissionDeniedSince: Date | null = null;

  private execHost(args: string[], timeoutMs = 15000): Promise<{ stdout: string; stderr: string }> {
    const argv = this.hostSocketFlag ? [this.hostSocketFlag, ...args] : args;
    return new Promise((resolve, reject) => {
      execFile(this.binaryPath, argv, { timeout: timeoutMs }, (err, stdout, stderr) => {
        if (err) {
          const execErr = err as ExecError;
          execErr.stdout = stdout;
          execErr.stderr = stderr;
          reject(execErr);
        } else resolve({ stdout: stdout.toString(), stderr: stderr.toString() });
      });
    });
  }

  /**
   * Runs `tailscale <args>` in the sidecar, rejecting with the output attached.
   *
   * At the time limit the Docker client gets SIGKILL, not SIGTERM. Docker CLI 28 and 29 end a running
   * `docker exec` with exit code 0 when asked to stop, so a `tailscale serve` still waiting for someone to
   * enable Serve on the tailnet would count as done.
   */
  private execDocker(args: string[], timeoutMs = 15000): Promise<{ stdout: string; stderr: string }> {
    return new Promise((resolve, reject) => {
      const options = { timeout: timeoutMs, killSignal: 'SIGKILL' } as const;
      execFile('docker', ['exec', this.sidecarContainer, 'tailscale', ...args], options, (err, stdout, stderr) => {
        if (err) {
          const execErr = err as ExecError;
          execErr.stdout = stdout;
          execErr.stderr = stderr;
          reject(execErr);
        } else resolve({ stdout: stdout.toString(), stderr: stderr.toString() });
      });
    });
  }

  /** Runs `docker <args>`, rejecting with the output attached and at the time limit as {@link execDocker} does. */
  private runDocker(args: string[], timeoutMs: number): Promise<void> {
    return new Promise((resolve, reject) => {
      execFile('docker', args, { timeout: timeoutMs, killSignal: 'SIGKILL' }, (err, stdout, stderr) => {
        if (err) {
          const execErr = err as ExecError;
          execErr.stdout = stdout;
          execErr.stderr = stderr;
          reject(execErr);
        } else resolve();
      });
    });
  }

  private getConfiguredLoginServerHost(extraArgs: string[]): string | null {
    const inline = extraArgs.find((arg) => arg.startsWith('--login-server='));
    const explicitIndex = extraArgs.indexOf('--login-server');
    const rawValue = inline ? inline.slice('--login-server='.length) : explicitIndex >= 0 ? (extraArgs[explicitIndex + 1] ?? '') : '';

    if (!rawValue) {
      return null;
    }

    try {
      return new URL(rawValue).host;
    } catch {
      return null;
    }
  }

  /**
   * The sign-in link in `tailscale up` output, or null.
   *
   * `tailscale up` prints it after "To authenticate, visit:". The other URLs in its output are the
   * `--login-server` value a refused `up` and the exec error repeat (after `=` or a space) and the help
   * links warnings end with, and opening one read as a sign-in that failed (CI-Hub#2548).
   */
  private extractAuthUrl(output: string, expectedHost?: string | null): string | null {
    const prompted = output.match(/To authenticate, visit:\s+(https?:\/\/[^\s"']+)/i)?.[1];
    if (prompted) {
      return prompted.replace(/[),.;]+$/, '');
    }

    const candidates = (output.match(/(?<![=\w]|--login-server\s+)https?:\/\/[^\s"']+/gi) ?? []).map((url) => url.replace(/[),.;]+$/, ''));
    if (!candidates.length) {
      return null;
    }

    if (expectedHost) {
      const hostMatch = candidates.find((url) => {
        try {
          return new URL(url).host === expectedHost;
        } catch {
          return false;
        }
      });
      if (hostMatch) {
        return hostMatch;
      }
    }

    const tailscaleLoginMatch = candidates.find((url) => {
      try {
        return new URL(url).host === 'login.tailscale.com';
      } catch {
        return false;
      }
    });
    return tailscaleLoginMatch ?? null;
  }

  private getExecErrorOutput(error: unknown): string {
    if (!(error instanceof Error)) {
      return '';
    }
    const execErr = error as ExecError;
    const stdout = execErr.stdout?.toString() ?? '';
    const stderr = execErr.stderr?.toString() ?? '';
    return [stdout, stderr, error.message].filter(Boolean).join('\n');
  }

  /**
   * Host Tailscale (binary + socket in this process namespace) or a Tailscale container via `docker exec`.
   */
  private async resolveStrategy(): Promise<ExecStrategy | null> {
    const now = Date.now();
    if (this.strategyCache && now < this.strategyCache.expires) {
      return this.strategyCache.value;
    }

    let value: ExecStrategy | null = null;

    const hostBinary = await this.isInstalled();
    const hostSocket = await this.isSocketAvailable();
    if (hostBinary && hostSocket) {
      try {
        await this.execHost(['version'], 5000);
        value = 'host';
      } catch {
        this.logger.debug('Host tailscale binary present but version check failed; trying sidecar');
      }
    }

    if (value === null) {
      try {
        await this.execDocker(['version'], 5000);
        value = 'sidecar';
      } catch {
        value = null;
      }
    }

    this.strategyCache = { value, expires: now + TailscaleService.STRATEGY_TTL_MS };
    return value;
  }

  private invalidateStrategyCache(): void {
    this.strategyCache = null;
  }

  /**
   * The flags `tailscale up` gets after `up` (and `--reset` or `--auth-key`): the sidecar's own, and none on the host.
   *
   * The host's tailscaled belongs to whoever set it up, and HUB_TAILSCALE_EXTRA_ARGS is the sidecar's
   * `TS_EXTRA_ARGS`. A bare `up` after `tailscale down` brings the network back and changes nothing; when
   * tailscaled refuses one for settings it leaves out, {@link execUp} restates them (CI-Hub#2548).
   *
   * One exception on the host: a client an older Hub signed in still advertises the Docker bridges as
   * subnet routes ({@link RETIRED_DEFAULT_ROUTES}). There the routes are restated without those two,
   * keeping the owner's own (an exit node, `0.0.0.0/0` and `::/0`, included), and {@link execUp} keeps
   * that over the value tailscaled names when it refuses the `up`.
   */
  private async getTailscaleUpArgsFor(strategy: ExecStrategy): Promise<string[]> {
    if (strategy === 'sidecar') {
      return this.getTailscaleUpExtraArgs();
    }
    const advertised = await this.readHostAdvertisedRoutes();
    if (!advertised?.some((route) => RETIRED_DEFAULT_ROUTES.has(route))) {
      return [];
    }
    const kept = advertised.filter((route) => !RETIRED_DEFAULT_ROUTES.has(route));
    this.logger.log(
      `[TailscaleService] Withdrawing the Docker bridge routes an older Hub advertised from the host's Tailscale${kept.length ? `, keeping ${kept.join(', ')}` : ''}`,
    );
    return [`--advertise-routes=${kept.join(',')}`];
  }

  /**
   * The flags in tailscaled's refusal of an `up` that left out settings it holds, or null.
   *
   * The refusal ends with a `tailscale up …` line naming the current value of every setting that isn't a
   * default, so running it changes nothing. It also repeats the flags the refused `up` was given, an auth
   * key included, which are left out here: the caller passes its own again. Null for any other output, and
   * for a shell-quoted value.
   */
  private restatedUpArgs(output: string): string[] | null {
    if (!/requires mentioning all\s+non-default flags/i.test(output)) {
      return null;
    }
    const suggested = output.match(/^[ \t]*tailscale up[ \t]+(\S.*?)[ \t]*$/m)?.[1];
    if (!suggested) {
      return null;
    }
    const plainFlag = /^--[a-z][a-z0-9-]*(?:=[^\s'"\\`$]*)?$/i;
    const changesLogin = /^--(?:reset|force-reauth)(?:=|$)/i;
    const args = suggested.split(/\s+/).filter((arg) => arg && !/^--auth-?key(?:=|$)/i.test(arg));
    if (!args.length || !args.every((arg) => plainFlag.test(arg)) || args.some((arg) => changesLogin.test(arg))) {
      return null;
    }
    return args;
  }

  /**
   * Runs `tailscale up` with `args` on the tailscaled `strategy` names.
   *
   * A bare `up` on a host in NeedsLogin is still refused when the host holds settings that aren't defaults,
   * such as Tailscale SSH, an operator or the routes older Hubs advertised. On the host that refusal is run
   * once more with the flags tailscaled names in it, after `keep` (the auth key), so nothing changes.
   */
  private async execUp(strategy: ExecStrategy, args: string[], timeoutMs: number, keep: string[] = []): Promise<{ stdout: string; stderr: string }> {
    const execFn = strategy === 'host' ? this.execHost.bind(this) : this.execDocker.bind(this);
    try {
      return await execFn(args, timeoutMs);
    } catch (error) {
      const restated = strategy === 'host' ? this.restatedUpArgs(this.getExecErrorOutput(error)) : null;
      if (!restated) {
        throw error;
      }
      // A setting this `up` asked to change keeps the new value: tailscaled names the one it holds now.
      const asked = args.slice(1).filter((arg) => arg.startsWith('--') && arg !== '--reset' && !keep.includes(arg));
      const askedNames = new Set(asked.map(upFlagName));
      const merged = [...restated.filter((arg) => !askedNames.has(upFlagName(arg))), ...asked];
      this.logger.warn(`[TailscaleService] tailscaled refused tailscale up for settings it holds; running it again with them: ${merged.join(' ')}`);
      return execFn(['up', ...keep, ...merged], timeoutMs);
    }
  }

  /** The sidecar's flags: the env override, or the control server and `--accept-routes`. */
  private getTailscaleUpExtraArgs(): string[] {
    const extra = (process.env.HUB_TAILSCALE_EXTRA_ARGS || '').trim();
    if (!extra) {
      return [...DEFAULT_TAILSCALE_EXTRA_ARGS];
    }

    const parsed = extra.split(/\s+/).filter(Boolean);
    if (parsed.some((arg) => arg === '--login-server' || arg.startsWith('--login-server='))) {
      return parsed;
    }

    return [DEFAULT_TAILSCALE_LOGIN_SERVER, ...parsed];
  }

  /** The host daemon's `AdvertiseRoutes`, or null when its prefs cannot be read (then nothing is withdrawn). */
  private async readHostAdvertisedRoutes(): Promise<string[] | null> {
    try {
      const { stdout } = await this.execHost(['debug', 'prefs'], 5000);
      const routes = (JSON.parse(stdout) as { AdvertiseRoutes?: unknown }).AdvertiseRoutes;
      return Array.isArray(routes) ? routes.filter((route): route is string => typeof route === 'string') : [];
    } catch (error) {
      this.logger.warn(`[TailscaleService] Could not read the host's Tailscale prefs: ${error instanceof Error ? error.message : String(error)}`);
      return null;
    }
  }

  private async execTailscale(args: string[], timeoutMs = 15000): Promise<{ stdout: string; stderr: string }> {
    const strategy = await this.resolveStrategy();
    if (strategy === 'host') {
      return this.execHost(args, timeoutMs);
    }
    if (strategy === 'sidecar') {
      return this.execDocker(args, timeoutMs);
    }
    throw new Error('Tailscale CLI unavailable (no host socket and no sidecar)');
  }

  /** True when Tailscale can be invoked (host CLI + socket, or `docker exec` into the sidecar). */
  async isCliAvailable(): Promise<boolean> {
    return (await this.resolveStrategy()) !== null;
  }

  async isInstalled(): Promise<boolean> {
    try {
      await access(this.binaryPath, constants.X_OK);
      return true;
    } catch {
      return false;
    }
  }

  /** Whether the host's tailscaled socket is reachable, at either place in {@link HOST_TAILSCALE_SOCKETS}. */
  async isSocketAvailable(): Promise<boolean> {
    for (const socket of HOST_TAILSCALE_SOCKETS) {
      try {
        await access(socket, constants.R_OK | constants.W_OK);
        this.hostSocketFlag = socket === HOST_TAILSCALE_SOCKETS[0] ? null : `--socket=${socket}`;
        return true;
      } catch {
        // Not at this one; try the next.
      }
    }
    return false;
  }

  /**
   * Why {@link isSocketAvailable} found nothing, when the Hub can say. The CLI has to be a file: where the host has none,
   * Docker mounts an empty folder in its place, and a folder passes the executable check. A socket that is there but
   * unusable (a permission, a CLI that fails) is not a missing one, and the Hub cannot say more about it.
   *
   * A bind of a folder keeps the folder it was made from, so a folder deleted on the host leaves the container a deleted one
   * with a link count of 0. A live folder has at least two.
   */
  async diagnoseSocketProblem(): Promise<TailscaleSocketProblem | null> {
    const cli = await stat(this.binaryPath).catch(() => null);
    if (!cli?.isFile()) {
      return null;
    }
    for (const socket of HOST_TAILSCALE_SOCKETS) {
      const found = await stat(socket).catch(() => null);
      if (found?.isSocket()) {
        return null;
      }
    }
    try {
      const folder = await stat(path.posix.dirname(HOST_TAILSCALE_SOCKETS[0]));
      if (folder.nlink === 0) {
        return 'socket-folder-replaced';
      }
    } catch {
      // No folder at all: the compose file never mounted one, which `socket-not-found` covers.
    }
    return 'socket-not-found';
  }

  /**
   * Whether the Hub may start its own `hub-tailscale` container for a sign-in.
   *
   * The desktop app and the CLI leave that container out until it has a key or a saved login, so on a
   * new or reset Hub the sign-in itself has to start it. Not on a host with a Tailscale client of its
   * own that the Hub cannot reach: that needs its socket fixed, and a container there would join the
   * tailnet as a second device.
   */
  async canStartOwnNode(): Promise<boolean> {
    const hostCli = await stat(this.binaryPath).catch(() => null);
    // Docker makes an empty folder in the CLI mount's place on a host without one.
    return !hostCli?.isFile();
  }

  private parseStatusJson(stdout: string, installed: boolean): TailscaleStatus {
    const notInstalled = notInstalledStatus();

    try {
      const status = JSON.parse(stdout) as Record<string, unknown>;

      const version = (status.Version as string) || null;
      const connected = status.BackendState === 'Running';

      let supportsServices = false;
      if (version) {
        const match = version.match(/^(\d+)\.(\d+)/);
        if (match) {
          const major = Number(match[1]);
          const minor = Number(match[2]);
          supportsServices = major > 1 || (major === 1 && minor >= 86);
        }
      }

      const self = (status.Self as Record<string, unknown>) || {};

      // CertDomains is populated only when HTTPS Certificates are enabled for the
      // tailnet. It is the same signal Tailscale Serve requires, so we use it to
      // tell whether per-app Private VPN publishing can succeed.
      const certDomains = status.CertDomains as string[] | undefined;
      const httpsAvailable = Array.isArray(certDomains) && certDomains.length > 0;

      const rawPeers = (status.Peer as Record<string, Record<string, unknown>> | undefined) ?? {};
      const peers: TailscalePeerDevice[] = [];
      for (const [key, peerObj] of Object.entries(rawPeers)) {
        if (!peerObj) continue;
        const dnsName = normalizeDnsName((peerObj.DNSName as string) || null);
        if (!dnsName) continue;
        peers.push({
          id: peerObj.ID ? String(peerObj.ID) : key,
          nodeFqdn: dnsName,
          hostname: (peerObj.HostName as string) || null,
          ip: (peerObj.TailscaleIPs as string[])?.[0] || null,
          online: peerObj.Online === true,
          os: (peerObj.OS as string) || null,
        });
      }

      return {
        installed,
        connected,
        version,
        hostname: (self.HostName as string) || null,
        nodeFqdn: normalizeDnsName((self.DNSName as string) || ((status.CertDomains as string[] | undefined)?.[0] ?? null)),
        tailnet:
          normalizeDnsName((status.MagicDNSSuffix as string) || ((status.CurrentTailnet as Record<string, unknown>)?.MagicDNSSuffix as string)) ??
          null,
        ip: (self.TailscaleIPs as string[])?.[0] || null,
        supportsServices,
        httpsAvailable,
        backendState: (status.BackendState as string) || null,
        authUrl: (status.AuthURL as string) || null,
        peers,
        tags: Array.isArray(self.Tags) ? (self.Tags as unknown[]).filter((tag): tag is string => typeof tag === 'string') : [],
        stableNodeId: typeof self.ID === 'string' && self.ID ? self.ID : null,
      };
    } catch (error) {
      this.logger.warn(`Failed to parse tailscale status JSON: ${error}`);
      return { ...notInstalled, installed };
    }
  }

  async getStatus(): Promise<TailscaleStatus> {
    const notInstalled = notInstalledStatus();

    const strategy = await this.resolveStrategy();
    if (strategy === null) {
      return { ...notInstalled, socketProblem: await this.diagnoseSocketProblem(), canStart: await this.canStartOwnNode() };
    }

    return this.getStatusForStrategy(strategy);
  }

  /** Returns peer devices discovered by the local Tailscale daemon from status.Peer */
  async getPeers(): Promise<TailscalePeerDevice[]> {
    const status = await this.getStatus();
    return status.peers ?? [];
  }

  /** Returns cached peer devices discovered by the local Tailscale daemon from status.Peer */
  async getPeersCached(): Promise<TailscalePeerDevice[]> {
    const status = await this.getStatusCached();
    return status.peers ?? [];
  }

  /**
   * {@link getStatus} behind a {@link TailscaleService.STATUS_TTL_MS} cache.
   * Request-path callers (memory-connect launcher resolution) MUST use this —
   * the uncached read shells out per call. Invalidated by this service's own
   * connect/disconnect so a state change it caused is visible immediately.
   */
  async getStatusCached(): Promise<TailscaleStatus> {
    const now = Date.now();
    if (this.statusCache && now < this.statusCache.expires) {
      return this.statusCache.value;
    }

    const generation = this.statusCacheGeneration;
    const status = await this.getStatus();
    // A read that began before an invalidation holds the old state, so it must not refill the cache.
    if (generation === this.statusCacheGeneration) {
      this.statusCache = { value: status, expires: now + TailscaleService.STATUS_TTL_MS };
    }

    return status;
  }

  private invalidateStatusCache(): void {
    this.statusCache = null;
    this.statusCacheGeneration += 1;
  }

  /** Whether tailscaled refuses the Hub's Serve writes right now, and the command that ends it. */
  getServePermission(): TailscaleServePermission {
    const since = this.servePermissionDeniedSince;
    if (!since) {
      return { denied: false, remedy: null, deniedSince: null };
    }
    return { denied: true, remedy: servePermissionCommand(), deniedSince: since.toISOString() };
  }

  /** Records a refused Serve write. True when this starts a refusal, so the caller can tell open pages. */
  recordServePermissionDenied(now: Date = new Date()): boolean {
    if (this.servePermissionDeniedSince) {
      return false;
    }
    this.servePermissionDeniedSince = now;
    return true;
  }

  /** Records a Serve write tailscaled accepted. True when this ends a refusal. */
  recordServePermissionGranted(): boolean {
    if (!this.servePermissionDeniedSince) {
      return false;
    }
    this.servePermissionDeniedSince = null;
    return true;
  }

  private async getStatusForStrategy(strategy: ExecStrategy, suppressErrors = true): Promise<TailscaleStatus> {
    const notInstalled = notInstalledStatus();

    try {
      const execFn = strategy === 'host' ? this.execHost.bind(this) : this.execDocker.bind(this);
      const { stdout } = await execFn(['status', '--json']);
      return this.parseStatusJson(stdout, true);
    } catch (error) {
      this.logger.warn(`Failed to get Tailscale status: ${error}`);
      this.invalidateStrategyCache();
      if (!suppressErrors) {
        throw error;
      }
      return { ...notInstalled, installed: true };
    }
  }

  /**
   * Poll the tailscaled daemon inside the sidecar container until it is ready
   * to accept commands. The daemon initializes its Unix socket asynchronously
   * after container start, so `tailscale up` can return EOF if called too soon.
   *
   * We treat any response that is NOT a "socket not ready" error (EOF, no such
   * file, connection refused) as "daemon is up" — including NeedsLogin / NoState
   * exit-1 responses, which are valid daemon states for our purposes.
   */
  private async waitForSidecarDaemon(maxAttempts = 10, delayMs = 2000): Promise<void> {
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        await this.execDocker(['status', '--json'], 5000);
        return; // daemon responded — ready
      } catch (err: unknown) {
        const msg = String(err);
        const isDaemonNotReady = msg.includes('EOF') || msg.includes('no such file') || msg.includes('connection refused');

        if (!isDaemonNotReady) {
          // Daemon responded with a non-zero exit (e.g. NeedsLogin) — ready enough for `tailscale up`
          return;
        }

        if (attempt === maxAttempts) {
          throw new Error(`Tailscale sidecar daemon not ready after ${(attempt * delayMs) / 1000}s`);
        }

        this.logger.debug(`tailscaled not ready yet (attempt ${attempt}/${maxAttempts}), retrying in ${delayMs}ms…`);
        await new Promise<void>((resolve) => setTimeout(resolve, delayMs));
      }
    }
  }

  /**
   * Initiate Tailscale auth — returns URL for browser OAuth redirect (host or sidecar).
   */
  async startAuth(): Promise<{ authUrl: string; reconnected?: boolean }> {
    const publicErrorMessage = 'Failed to start Tailscale auth. Check server logs for details.';
    const strategy = await this.resolveStrategy();
    if (strategy === null) {
      throw new Error('Tailscale CLI unavailable (no host socket and no sidecar)');
    }

    // The sidecar's tailscaled daemon initializes its Unix socket asynchronously
    // after container start. Wait for it to be ready before running `tailscale up`
    // to avoid an immediate EOF from a not-yet-ready daemon.
    if (strategy === 'sidecar') {
      await this.waitForSidecarDaemon();
    }

    // If the daemon is already in interactive auth mode, reuse the current URL
    // instead of running another `tailscale up` that can churn login state.
    const preAuthStatus = await this.getStatusForStrategy(strategy);
    if (preAuthStatus.connected || preAuthStatus.backendState === 'Running') {
      return { authUrl: '' };
    }
    if (preAuthStatus.backendState === 'NeedsLogin' && preAuthStatus.authUrl) {
      return { authUrl: preAuthStatus.authUrl };
    }

    // --reset resets persisted non-default preferences to defaults before applying
    // the provided flags. Only safe for the sidecar (isolated daemon); on the host
    // it would mutate the user's existing Tailscale configuration.
    const extraArgs = await this.getTailscaleUpArgsFor(strategy);
    const loginServerHost = this.getConfiguredLoginServerHost(extraArgs);
    const args = ['up', ...(strategy === 'sidecar' ? ['--reset'] : []), ...extraArgs];

    let upOutput = '';
    try {
      const { stdout, stderr } = await this.execUp(strategy, args, 30000);
      upOutput = `${stdout}\n${stderr}`;
      const authUrl = this.extractAuthUrl(upOutput, loginServerHost);
      if (authUrl) {
        return { authUrl };
      }

      let status: TailscaleStatus;
      try {
        status = await this.getStatusForStrategy(strategy, false);
      } catch (statusError) {
        const statusOutput = this.getExecErrorOutput(statusError);
        const combinedOutput = [upOutput, statusOutput].filter(Boolean).join('\n');
        const authUrlFromCombinedOutput = this.extractAuthUrl(combinedOutput, loginServerHost);
        if (authUrlFromCombinedOutput) {
          return { authUrl: authUrlFromCombinedOutput };
        }
        this.logger.error(`[TailscaleService] startAuth status check failed after tailscale up\n${combinedOutput || '(no diagnostic output)'}`);
        throw new Error(publicErrorMessage);
      }

      if (status.connected || status.backendState === 'Running') {
        // `up` changed the state, so readers of getStatusCached must not keep the pre-`up` answer.
        this.invalidateStatusCache();
        // `Stopped` is what `tailscale down` leaves: still signed in, so `up` alone brought it back.
        return preAuthStatus.backendState === 'Stopped' ? { authUrl: '', reconnected: true } : { authUrl: '' };
      }

      if (status.backendState === 'NeedsLogin' && status.authUrl) {
        return { authUrl: status.authUrl };
      }

      throw new Error('Failed to get Tailscale auth URL from tailscale up output');
    } catch (error) {
      const output = [upOutput, this.getExecErrorOutput(error)].filter(Boolean).join('\n');
      const authUrl = this.extractAuthUrl(output, loginServerHost);
      if (authUrl) {
        return { authUrl };
      }
      this.logger.error(`[TailscaleService] startAuth failed\n${output || '(no diagnostic output)'}`);
      throw new Error(publicErrorMessage);
    }
  }

  /**
   * Join the tailnet using a [pre-auth key](https://login.tailscale.com/admin/settings/keys) (typical for the hub-tailscale sidecar).
   */
  async connectWithAuthKey(authKey: string): Promise<void> {
    const key = authKey.trim();
    if (!key) {
      throw new Error('Auth key is required');
    }
    if (!key.startsWith('tskey-auth-')) {
      throw new Error('Expected a Tailscale pre-authentication key (tskey-auth-…)');
    }

    const strategy = await this.resolveStrategy();
    if (strategy === null) {
      throw new Error('Tailscale CLI unavailable (no host socket and no sidecar)');
    }

    // Same race as startAuth: the sidecar daemon initialises its Unix socket
    // asynchronously — wait until it's ready before running tailscale up.
    if (strategy === 'sidecar') {
      await this.waitForSidecarDaemon();
    }

    // --reset is scoped to the sidecar only — same rationale as startAuth.
    const upArgs = ['up', ...(strategy === 'sidecar' ? ['--reset'] : []), '--auth-key', key, ...(await this.getTailscaleUpArgsFor(strategy))];
    try {
      await this.execUp(strategy, upArgs, 120_000, ['--auth-key', key]);
    } catch (error) {
      // The exec error repeats the command line, key included, and the exception filter logs it and sends it to Sentry.
      const output = this.getExecErrorOutput(error).split(key).join('tskey-auth-<redacted>');
      this.logger.error(`[TailscaleService] connectWithAuthKey failed\n${output || '(no diagnostic output)'}`);
      throw new Error('Failed to connect to Tailscale with the auth key. Check server logs for details.');
    }
    this.invalidateStrategyCache();
    this.invalidateStatusCache();
  }

  /**
   * Disconnect from Tailscale.
   *
   * Host mode performs a normal `tailscale down`: the host's Tailscale belongs to whoever set it up.
   * Sidecar mode signs the container's device out (`tailscale logout`). The container runs tailscaled
   * as its main process, so it cannot be killed from inside, and deleting its state file left it
   * connected: it kept the login in memory and wrote it back. If the logout fails, the state file is
   * removed and the container restarted, so tailscaled starts with no login either way.
   */
  async disconnect(): Promise<void> {
    const strategy = await this.resolveStrategy();
    if (strategy === 'host') {
      await this.execTailscale(['down']);
    } else if (strategy === 'sidecar') {
      try {
        await this.execDocker(['logout'], 20_000);
      } catch (error) {
        this.logger.warn(
          `[TailscaleService] tailscale logout failed in ${this.sidecarContainer}; removing its login and restarting it: ${this.getExecErrorOutput(error).slice(0, 300)}`,
        );
        await this.runDocker(['exec', this.sidecarContainer, 'rm', '-f', '/var/lib/tailscale/tailscaled.state'], 15_000);
        await this.runDocker(['restart', this.sidecarContainer], 60_000);
      }
    } else {
      throw new Error('Tailscale CLI unavailable (no host socket and no sidecar)');
    }
    this.invalidateStrategyCache();
    this.invalidateStatusCache();
  }

  private async getServeUpstreamTarget(localPort: number): Promise<string> {
    const strategy = await this.resolveStrategy();
    if (strategy === 'sidecar') {
      const sidecarTarget = this.serveUpstreamSidecar.includes(':') ? this.serveUpstreamSidecar : `${this.serveUpstreamSidecar}:${localPort}`;
      return sidecarTarget.includes('://') ? sidecarTarget : `http://${sidecarTarget}`;
    }
    return `http://localhost:${localPort}`;
  }

  /**
   * Upstream for serving the Hub ITSELF over the tailnet.
   *
   * Sidecar mode targets the Hub gateway container directly rather than
   * `traefik:80`: Traefik routes by Host and has no router for tailnet
   * hostnames, so proxying through it 404s every request. Host mode targets
   * this process's own listen port — same `API_PORT || 3000` resolution as
   * `main.ts`, so the upstream cannot drift from where the gateway actually
   * listens.
   */
  async getHubServeUpstream(): Promise<string> {
    const strategy = await this.resolveStrategy();
    if (strategy === 'sidecar') {
      return process.env.TAILSCALE_HUB_UPSTREAM ?? `http://${hubContainerName()}:5002`;
    }
    return `http://localhost:${process.env.API_PORT || 3000}`;
  }

  /**
   * Upstream for a program the operator exposed from the host with **Expose a port**, or null when the Hub
   * can't name the host.
   *
   * It is the address `host.docker.internal` has inside the Hub's container, the `host-gateway` entry: the
   * address Traefik proxies the same program at for the other exposure modes, and the one the
   * **Expose a port** check opened. Serve needs the address, not the name. The host's tailscaled dials from
   * the host, where the name doesn't resolve, so every request answered 502. The sidecar resolves it on
   * `ci-hub_network`, where it is an alias of the Hub's own container, not the host.
   *
   * Not `localhost` for the host's tailscaled: the program would see every tailnet visitor as a loopback
   * caller, which some programs let in without signing in, and a program listening only on loopback, which
   * the check refuses to expose, would be reachable.
   *
   * A Hub that doesn't run in a container is on the host, so the address is loopback, which only the host's
   * own tailscaled shares with it. The sidecar keeps the name there, as before.
   */
  async getHostPortServeUpstream(port: number): Promise<string | null> {
    const address = await hubPortProbeAddress();
    if (address === null) {
      return null;
    }
    if (address === hubPortProbeHost(false) && (await this.resolveStrategy()) === 'sidecar') {
      return `http://host.docker.internal:${port}`;
    }
    return `http://${address}:${port}`;
  }

  /**
   * Serve an app via Tailscale Serve on a dedicated HTTPS port.
   */
  async serveApp(params: { appName: string; httpsPort: number; upstreamUrl?: string; localPort?: number }): Promise<void> {
    const { appName, httpsPort, upstreamUrl, localPort = httpsPort } = params;
    const upstream = upstreamUrl || (await this.getServeUpstreamTarget(localPort));
    await this.execTailscale(['serve', '--bg', '--yes', `--https=${httpsPort}`, upstream]);
    this.logger.log(`Tailscale Serve (port): ${appName} on :${httpsPort} → ${upstream}`);
  }

  /**
   * Remove a served app from a dedicated HTTPS port.
   *
   * Resolves `false` when the removal failed, so the caller keeps treating the listener as its own
   * and retries on the next pass.
   */
  async unservePort(httpsPort: number): Promise<boolean> {
    try {
      await this.execTailscale(['serve', `--https=${httpsPort}`, 'off']);
      this.logger.log(`Tailscale Serve removed from :${httpsPort}`);
      return true;
    } catch (error) {
      // The operator refusal goes back to the sync, which reports it once instead of every pass.
      if (isServePermissionDenied(error)) throw error;
      this.logger.warn(`Failed to remove Tailscale serve for :${httpsPort}: ${error}`);
      return false;
    }
  }

  /**
   * Get current Tailscale Serve status
   */
  async getServeStatus(): Promise<{ entries: TailscaleServeEntry[] }> {
    try {
      const { stdout } = await this.execTailscale(['serve', 'status', '--json']);
      const data = JSON.parse(stdout) as Record<string, unknown>;

      const entries: TailscaleServeEntry[] = [];

      if (data.Services) {
        for (const [name, config] of Object.entries(data.Services as Record<string, TailscaleServeServiceConfig>)) {
          entries.push({
            service: name.replace(/^svc:/, ''),
            proto: 'https',
            mountPoint: '/',
            dest: config.Dest || '',
            rawServiceName: name,
          });
        }
      }

      if (data.Web) {
        for (const [listener, server] of Object.entries(data.Web as Record<string, TailscaleServeWebServerConfig | null>)) {
          const listenerMatch = listener.match(/^(.*):(\d+)$/);
          const listenPort = listenerMatch ? Number.parseInt(listenerMatch[2] || '', 10) : undefined;
          const host = normalizeDnsName(listenerMatch?.[1])?.toLowerCase();
          for (const [path, config] of Object.entries(server?.Handlers ?? {})) {
            entries.push({
              service: listenPort ? String(listenPort) : path.replace(/^\//, ''),
              proto: 'https',
              mountPoint: path,
              dest: config?.Proxy || config?.Path || '',
              listenPort,
              ...(host ? { host } : {}),
            });
          }
        }
      }

      return { entries };
    } catch {
      return { entries: [] };
    }
  }

  // --- The Hub's own node, which hosts Tailscale Services -------------------------------------
  //
  // ⚠ ALWAYS THE SIDECAR, WHATEVER `resolveStrategy` PICKS. A Service host must be a tagged device,
  // and tagging a device takes it away from the user account it signed in with. On a host-Tailscale
  // install that device is the owner's own computer, so Services live on the Hub's `hub-tailscale`
  // container instead, joined as a tagged node of its own, beside the host's client.

  /** `tailscale status` of the Hub's own node; `installed: false` when the container does not answer. */
  async getServicesNodeStatus(): Promise<TailscaleStatus> {
    try {
      const { stdout } = await this.execDocker(['status', '--json'], 10_000);
      return this.parseStatusJson(stdout, true);
    } catch (error) {
      // `tailscale status` exits 1 while signed out but still prints the JSON.
      const stdout = (error as ExecError)?.stdout?.toString() ?? '';
      if (stdout.trim().startsWith('{')) return this.parseStatusJson(stdout, true);
      // Nothing answered, as on every Hub that uses the host's Tailscale and so has no container: no
      // JSON to parse. Parsing '' logged a warning each time Settings > Network asked (CI-Hub#2653).
      // A timeout or a Docker error lands here too, so keep the reason at debug level.
      this.logger.debug(`Services node did not answer tailscale status: ${error}`);
      return notInstalledStatus();
    }
  }

  /** Waits for the container's tailscaled to answer, as `tailscale up` needs. */
  async waitForServicesNode(): Promise<void> {
    await this.waitForSidecarDaemon();
    // Both may still hold "no Tailscale" from before the container started.
    this.invalidateStrategyCache();
    this.invalidateStatusCache();
  }

  /**
   * Signs the Hub's node in as a tagged device with the OAuth client's secret, which `tailscale up`
   * takes as an auth key (`?ephemeral=false&preauthorized=true`: a node that outlives a restart and
   * needs no device approval). `--reset` drops the node's earlier settings, and `--force-reauth`
   * replaces a user login the node may hold.
   */
  async joinServicesNodeTagged(clientSecret: string, tag: string): Promise<void> {
    const authKey = `${clientSecret}?ephemeral=false&preauthorized=true`;
    const args = ['up', '--reset', '--force-reauth', `--auth-key=${authKey}`, `--advertise-tags=${tag}`, ...this.getTailscaleUpExtraArgs()];
    try {
      await this.execDocker(args, 120_000);
    } catch (error) {
      // The output can echo the command line, and with it the secret.
      const output = this.getExecErrorOutput(error).split(clientSecret).join('<secret>');
      throw new Error(`Signing the Hub's Tailscale node in as ${tag} failed: ${output.slice(0, 500)}`);
    } finally {
      this.invalidateStrategyCache();
      this.invalidateStatusCache();
    }
  }

  /** Where the Hub's node sends Service traffic: Traefik's edge address, which routes by Service hostname. */
  getServicesUpstream(): string {
    const target = this.serveUpstreamSidecar;
    return target.includes('://') ? target : `http://${target}`;
  }

  /** The Services the Hub's node serves, with each one's config as `tailscale serve status --json` prints it. */
  async getServicesNodeServeConfig(): Promise<Map<string, unknown>> {
    const { stdout } = await this.execDocker(['serve', 'status', '--json'], 10_000);
    const data = (stdout.trim() ? JSON.parse(stdout) : {}) as { Services?: Record<string, unknown> };
    return new Map(Object.entries(data.Services ?? {}));
  }

  /** The Services the Hub's node tells the tailnet it hosts, or null when its prefs cannot be read. */
  async getServicesNodeAdvertised(): Promise<Set<string> | null> {
    try {
      const { stdout } = await this.execDocker(['debug', 'prefs'], 10_000);
      const names = (JSON.parse(stdout) as { AdvertiseServices?: unknown }).AdvertiseServices;
      return new Set(Array.isArray(names) ? names.filter((name): name is string => typeof name === 'string') : []);
    } catch (error) {
      this.logger.warn(
        `[TailscaleService] Could not read which Services the Hub's node advertises: ${error instanceof Error ? error.message : String(error)}`,
      );
      return null;
    }
  }

  /** Serves `svc:<name>` on 443 from the Hub's node, proxied to `upstream`, and advertises it to the tailnet. */
  async serveService(name: string, upstream: string): Promise<void> {
    await this.execDocker(['serve', `--service=${name}`, '--https=443', '--yes', upstream], 30_000);
    this.logger.log(`Tailscale Service ${name} → ${upstream}`);
  }

  /** Removes everything the Hub's node serves for `svc:<name>`. A Service it does not serve counts as removed. */
  async clearServiceOnServicesNode(name: string): Promise<void> {
    try {
      await this.execDocker(['serve', 'clear', name], 30_000);
      this.logger.log(`Tailscale Service ${name} removed from this Hub's node`);
    } catch (error) {
      const output = this.getExecErrorOutput(error);
      if (/not found|no such|does not exist|not serving/i.test(output)) return;
      throw error;
    }
  }
}
