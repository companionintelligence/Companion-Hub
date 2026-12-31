import { DEFAULT_LOCAL_DOMAIN, managedAppLabels } from '@/common/constants';
import { appNetworkName, extractAppUrn } from '@/common/helpers/app-helpers';
import type { AppEventFormInput } from '@/modules/queue/entities/app-events';
import {
  type DataMove,
  type Service,
  type ServiceInput,
  serviceSchema,
  collectServiceSecurityViolations,
  collectTraefikLabelIssues,
  isReservedHubLabel,
  LOOPBACK_HOST_PORT_INTERFACE,
  publishesHostPortsOnNetwork,
  traefikEnableLabelsWithoutRouter,
} from '@ci-hub/common/schemas';
import { type AppUrn, publishesMainPortOnNetwork } from '@ci-hub/common/types';
import * as yaml from 'yaml';
import { type BuiltService, ServiceBuilder } from './service.builder';
import {
  labelsOfRoutersLosingTheirChain,
  forwardAuthMiddlewareForApp,
  TraefikLabelsBuilder,
  withAppStartingPage,
  publicPathsLabels,
  withHubLoginOnEveryRouter,
  withHubMiddlewaresFirst,
  withPublicHostMiddlewareCopy,
  withSignInUnderFileProvider,
  withTraefikOnRoutingService,
  withTunnelHostOnPublicAddressRules,
} from './traefik-labels.builder';
import { publishesHostPort } from '@/modules/apps/app-exposure.helpers';
import { requiresHubLogin } from '@/modules/apps/app-public-routing.helpers';
import { securityGrantsFor } from '@/modules/apps/security-grants';
import { nestedManifestMountsRefusal } from '@/modules/docker/bind-mount-guard';
import { isAllowedAppHostname, isHubReservedServiceName } from '@/modules/network/network-constants';
import { z } from 'zod';

export const INTERNAL_INFRASTRUCTURE_PORTS = [6543, 5672] as const;
export const INTERNAL_INFRASTRUCTURE_HOSTS = ['ci-hub-db', 'ci-hub-queue', 'ci-os-hub-queue', 'postgres', 'rabbitmq'] as const;
export const DEFAULT_SECURITY_OPT = ['no-new-privileges:true'] as const;

export interface NetworkIsolationOptions {
  /**
   * Whether to isolate marketplace containers from internal infrastructure (Postgres 6543, RabbitMQ 5672).
   */
  isolateInternalInfrastructure?: boolean;
  /**
   * Explicit infrastructure ports to block. Defaults to [6543, 5672].
   */
  blockedPorts?: number[];
  /**
   * Mark the application network as internal (`internal: true`).
   */
  internal?: boolean;
  /**
   * No longer has an effect: no service of any app joins a shared Hub network. Kept so options that
   * still set it are accepted.
   */
  disableMainNetwork?: boolean;
  /**
   * Whether to block internal infrastructure hosts by routing them to 127.0.0.1.
   */
  blockInternalHosts?: boolean;
}

export interface ComposeSecurityOptions {
  noNewPrivileges?: boolean;
  securityOpt?: string[];
}

export interface ComposeBuilderOptions {
  networkIsolation?: NetworkIsolationOptions | boolean;
  securityOptions?: ComposeSecurityOptions | string[] | boolean;
  securityOpt?: string[];
  security_opt?: string[];
  /**
   * Publish the main service's `${APP_PORT}` on loopback instead of every interface. Set from
   * `hostPortStaysOnLoopback(appInfo)` in `@ci-hub/common/schemas`, which says which apps and why.
   */
  loopbackHostPort?: boolean;
  /**
   * The operator's Default app CPU limit from Settings, for services the install form and the
   * manifest leave uncapped. Only that setting belongs here, never the resource allocator's
   * host-sized recommendation: see the limits in `buildService`.
   */
  defaultAppCpuLimit?: string;
  /**
   * The ids of the apps the Hub knows about: installed ones and the ones its enabled stores list.
   * An app's Traefik label names a router, service or middleware of its own only when no longer id
   * among these covers the name (`collectTraefikLabelIssues`).
   */
  knownAppIds?: Iterable<string>;
  /**
   * Which of `APP_DOMAIN`, `APP_LOCAL_DOMAIN` and `APP_BASE_HOST` the Hub set in the app's env. An
   * app's router rule may name only those (`collectTraefikLabelIssues`). Left out, a rule may name
   * all three, as when the caller can't tell.
   */
  hostVariables?: Iterable<string>;
  /**
   * The app's data moves (`data_moves`). Where the Hub mounts a named volume instead of a bind
   * (`requiresPosixPermissions` on a host without POSIX permissions), the data lives in a volume named
   * after the host path, which a folder move on disk does not reach. A mount whose path a move
   * produced keeps the volume of the path it came from, so the data is still there after the move.
   */
  dataMoves?: readonly DataMove[];
  /**
   * Whether a bind mount inside another folder the app can write to stops the build, as it does by
   * default. Off only where the compose is written to stop or take down the version already
   * installed (`prepareAppComposeDir`'s `forTeardown`): nothing starts from it. Every start checks
   * the mounts again (`DockerService.assertBindMountsSafe`). An app installed from a listing that
   * nested its folders can then still be stopped and updated to a version that keeps them apart.
   */
  refuseNestedBindMounts?: boolean;
  /** Keep naming the certificate resolver on the Hub's own routers, which the running app does (`namesCertificateResolver`). */
  keepCertificateResolver?: boolean;
}

/**
 * For each path a data move produced, the path whose volume it inherits: the first one in a chain of
 * moves (`a` → `b`, then `b` → `c` gives `c` the volume of `a`). The data folder itself (`.`) never
 * backs a volume of its own, so moves from it are left out.
 */
export function volumePathsBeforeMoves(moves: readonly DataMove[]): Map<string, string> {
  const before = new Map<string, string>();
  for (const { from, to } of moves) {
    if (from === '.' || to === '.') {
      continue;
    }
    before.set(to, before.get(from) ?? from);
  }
  return before;
}

interface Network {
  key: string;
  name: string;
  external: boolean;
  subnet?: string;
  internal?: boolean;
  labels?: Record<string, string | boolean>;
  ipam?: {
    config: {
      subnet: string;
    }[];
  };
}

type ServiceVolume = NonNullable<Service['volumes']>[number];

/**
 * Turns a bind mount's host path into a stable docker volume name (`${APP_DATA_DIR}/data/db` →
 * `data-db`). Derived from the host path rather than the mount point or the service: sidecars that
 * share a data directory declare the same host path and so land on the same volume, while two
 * databases in one app land on different ones. Keying on the mount point instead would merge them —
 * `fastgpt`'s two postgres services and `postiz`' two postgres services each declare distinct host
 * directories under the same `/var/lib/postgresql/data`, and sharing one volume would put two
 * servers (postiz': two different major versions) on a single data directory. The host path is also
 * stable across app updates; a name that drifted between builds would orphan the app's data.
 *
 * Characters that stand in for a separator are escaped rather than simply replaced, to keep
 * distinct paths apart: `-` doubles before `/` becomes `-`, and `_` doubles before invalid runs
 * become `_`. This is injective across `[a-z0-9/]` — every database directory in this catalog —
 * which read exactly as the path does. It is NOT injective across every possible host path: a `-`
 * adjacent to a `/` (`/a-/b` vs `/a/-b`), distinct invalid characters collapsing to one `_`
 * (`/a b` vs `/a:b`), or the leading-`v` prefix meeting a real `v` all converge. The caller
 * (`registerVolume`) rejects any such collision at build time rather than merge two directories, so
 * this function does not need to guarantee injectivity for inputs the catalog never produces.
 *
 * A leading non-alphanumeric is prefixed rather than trimmed: trimming is what would undo the
 * escaping above and re-merge the paths it exists to keep apart.
 */
function deriveVolumeName(hostPath: string): string {
  const slug = hostPath
    // The app-data root is the same for every volume, so it carries no identity.
    .replace(/\$\{APP_DATA_DIR\}/g, '')
    // Leading and trailing separators are not part of the path's identity: `/data/db/` and
    // `/data/db` are the same directory and must resolve to the same volume.
    .replace(/^\/+|\/+$/g, '')
    .replace(/-/g, '--')
    .replace(/_/g, '__')
    .replace(/\//g, '-')
    .replace(/[^a-zA-Z0-9_.-]+/g, '_');

  if (!slug) {
    return 'data';
  }

  // Docker requires a volume name to start with an alphanumeric.
  return /^[a-zA-Z0-9]/.test(slug) ? slug : `v${slug}`;
}

/**
 * Sandbox refusals that no `TRUSTED_APP_SECURITY_ALLOWLIST` entry can lift, because they are
 * decided on the value's shape rather than on what it grants.
 */
const UNGRANTABLE_SECURITY_VIOLATIONS = new Set(['CUSTOM_APP_ERROR_VOLUME_NAME_INVALID', 'CUSTOM_APP_ERROR_NETWORK_MODE_NOT_ALLOWED']);

export class DockerComposeBuilder {
  private services: Record<string, BuiltService> = {};
  private networks: Record<string, Omit<Network, 'key'>> = {};
  private volumes: Record<string, Record<string, never>> = {};
  /**
   * Which source claimed each top-level volume name, so a collision can be caught. A declared
   * `volumeName` is keyed by its own name; a redirected bind by its host path. `deriveVolumeName`
   * aims to be injective but is not provably so for every possible host path, and a derived name
   * can also land on an explicitly declared one — either way, two different sources mapping to one
   * volume would silently merge two data directories. This turns that into a build-time error.
   */
  private volumeSources: Record<string, string> = {};
  private volumePathsBeforeMoves = new Map<string, string>();
  private localDomain: string;
  private cloudflareOriginHostname?: string;
  private cloudflarePublicHostname?: string;
  /** Whether the Hub builds its own route for the app: a main service with an internal port. Set for each `getDockerCompose`. */
  private hubRoutesMainService = false;
  private readonly posixPermissionsSupported: boolean;
  private networkIsolationOptions?: NetworkIsolationOptions;
  private securityOptions?: string[];
  private loopbackHostPort = false;
  private defaultAppCpuLimit?: string;
  private knownAppIds: string[] = [];
  private hostVariables?: string[];
  private refuseNestedBindMounts = true;
  private keepCertificateResolver = false;

  /**
   * @param posixPermissionsSupported Whether the app-data filesystem can carry POSIX
   * ownership/permissions. False on Windows-backed host paths, where volumes marked
   * `requiresPosixPermissions` are mounted as named volumes instead. Defaults to true so callers
   * that cannot probe keep bind mounts.
   * @param options Optional configuration for network isolation and container security options.
   */
  constructor(_domain: string, localDomain: string, posixPermissionsSupported = true, options?: ComposeBuilderOptions) {
    this.localDomain = localDomain;
    this.posixPermissionsSupported = posixPermissionsSupported;
    if (options) {
      this.applyOptions(options);
    }
  }

  public setNetworkIsolation(options?: NetworkIsolationOptions | boolean) {
    if (typeof options === 'boolean') {
      this.networkIsolationOptions = options
        ? {
            isolateInternalInfrastructure: true,
            blockInternalHosts: true,
            blockedPorts: [...INTERNAL_INFRASTRUCTURE_PORTS],
          }
        : undefined;
    } else {
      this.networkIsolationOptions = options;
    }
    return this;
  }

  public getNetworkIsolationOptions(): NetworkIsolationOptions | undefined {
    return this.networkIsolationOptions;
  }

  public setSecurityOpt(securityOpt: string[]) {
    this.securityOptions = securityOpt;
    return this;
  }

  public setSecurityOptions(options: ComposeSecurityOptions | string[] | boolean) {
    if (Array.isArray(options)) {
      this.securityOptions = options;
    } else if (typeof options === 'boolean') {
      this.securityOptions = options ? [...DEFAULT_SECURITY_OPT] : undefined;
    } else if (options && typeof options === 'object') {
      const opts: string[] = [];
      if (options.noNewPrivileges !== false) {
        opts.push('no-new-privileges:true');
      }
      if (options.securityOpt) {
        opts.push(...options.securityOpt);
      }
      this.securityOptions = opts;
    }
    return this;
  }

  public getSecurityOptions(): string[] | undefined {
    return this.securityOptions;
  }

  public applyOptions(options: ComposeBuilderOptions) {
    if (options.networkIsolation !== undefined) {
      this.setNetworkIsolation(options.networkIsolation);
    }
    if (options.securityOpt) {
      this.setSecurityOpt(options.securityOpt);
    } else if (options.security_opt) {
      this.setSecurityOpt(options.security_opt);
    } else if (options.securityOptions !== undefined) {
      this.setSecurityOptions(options.securityOptions);
    }
    if (options.loopbackHostPort !== undefined) {
      this.loopbackHostPort = options.loopbackHostPort;
    }
    if (options.defaultAppCpuLimit !== undefined) {
      this.defaultAppCpuLimit = options.defaultAppCpuLimit.trim() || undefined;
    }
    if (options.knownAppIds !== undefined) {
      this.knownAppIds = [...options.knownAppIds];
    }
    if (options.hostVariables !== undefined) {
      this.hostVariables = [...options.hostVariables];
    }
    if (options.dataMoves !== undefined) {
      this.volumePathsBeforeMoves = volumePathsBeforeMoves(options.dataMoves);
    }
    if (options.refuseNestedBindMounts !== undefined) {
      this.refuseNestedBindMounts = options.refuseNestedBindMounts;
    }
    if (options.keepCertificateResolver !== undefined) {
      this.keepCertificateResolver = options.keepCertificateResolver;
    }
    return this;
  }

  addService(service: BuiltService) {
    const { name: _, ...rest } = service;
    this.services[service.name] = rest as BuiltService;
    return this;
  }

  private addServices(services: BuiltService[]) {
    for (const service of services) {
      this.addService(service);
    }
    return this;
  }

  addNetwork(network: Network) {
    const networkConfig: Omit<Network, 'key'> = {
      name: network.name,
      external: network.external,
    };

    if (network.internal !== undefined) {
      networkConfig.internal = network.internal;
    }

    if (network.subnet) {
      networkConfig.ipam = {
        config: [{ subnet: network.subnet }],
      };
    }

    if (network.labels) {
      networkConfig.labels = network.labels;
    }

    this.networks[network.key] = networkConfig;
    return this;
  }

  build() {
    const hasNetworks = Object.keys(this.networks).length > 0;
    const hasVolumes = Object.keys(this.volumes).length > 0;

    return yaml.stringify({
      services: this.services,
      networks: hasNetworks ? this.networks : undefined,
      // Declared at the top level so compose scopes them to this app's project and
      // `down --volumes` (uninstall with data, reset) still reclaims them.
      volumes: hasVolumes ? this.volumes : undefined,
    });
  }

  /**
   * Picks the mount source for a volume. A manifest that names a volume outright gets it declared
   * at the top level; a bind mount that needs real ownership is redirected onto a named volume when
   * the host filesystem cannot carry permissions. Everything else stays a plain bind mount, so
   * platforms where binds already work keep their existing data in place.
   */
  /**
   * Registers a top-level named volume, rejecting a name already claimed by a different source.
   * The same source registering twice is fine — sidecars sharing one data directory declare the
   * same host path on purpose and must land on the same volume.
   */
  private registerVolume(name: string, source: string) {
    const existing = this.volumeSources[name];
    if (existing !== undefined && existing !== source) {
      throw new Error(
        `Volume name "${name}" is claimed by two different sources (${existing} and ${source}). ` +
          'Refusing to merge two distinct data directories into one volume.',
      );
    }
    this.volumeSources[name] = source;
    this.volumes[name] = {};
  }

  private resolveVolume = (volume: ServiceVolume) => {
    if (volume.volumeName) {
      this.registerVolume(volume.volumeName, `volumeName:${volume.volumeName}`);
      return volume;
    }

    // `=== true`, not truthiness: `requiresPosixPermissions` is only warn-validated at the build
    // sink, so a malformed non-boolean (e.g. the string "false") would otherwise read as truthy and
    // redirect a bind the author never marked.
    if (volume.requiresPosixPermissions !== true || this.posixPermissionsSupported || volume.hostPath === undefined) {
      return volume;
    }

    // Key the collision check on the directory identity, not the raw string, so `/data/db` and
    // `/data/db/` — the same directory — share a volume, while genuinely different directories that
    // happen to derive the same name are rejected.
    const identity = volume.hostPath
      .replace(/\$\{APP_DATA_DIR\}/g, '')
      .replace(/\/+/g, '/')
      .replace(/^\/+|\/+$/g, '');
    // A path a data move produced keeps the volume its data is in (see `dataMoves`).
    const volumeName = deriveVolumeName(this.volumePathsBeforeMoves.get(identity) ?? identity);
    this.registerVolume(volumeName, `hostPath:${identity}`);

    return { ...volume, hostPath: undefined, volumeName };
  };

  private buildService = (params: Service, form: AppEventFormInput, appUrn: AppUrn, envFile?: string, options?: ComposeBuilderOptions) => {
    const { appName, appStoreId } = extractAppUrn(appUrn);
    const officialGlassesBridge = appName === 'ci-glasses-bridge' && appStoreId === 'ci-marketplace';
    // Old saved forms can disable Hub login or exempt paths. Neither is safe for an owner-only bridge.
    const loginRequired = officialGlassesBridge || requiresHubLogin(form);

    const localDomain = this.localDomain;
    const result = serviceSchema.safeParse(params);

    if (!result.success) {
      console.warn(
        `! Service ${params.name} has invalid schema: \n${JSON.stringify(z.treeifyError(result.error), null, 2)}\nNotify the app maintainer`,
      );
    }

    // A service name is a DNS alias on the app's network, which the Hub, Traefik and the VPN sidecar
    // join. One named like a Hub container could answer their lookups of it (`HUB_RESERVED_SERVICE_NAMES`).
    if (isHubReservedServiceName(params.name)) {
      throw new Error(
        `App "${appName}" service "${params.name}" has a name reserved for the Hub's own containers. Rename the service in the app's compose file.`,
      );
    }

    if (params.hostname !== undefined && !isAllowedAppHostname(params.hostname, `${appName}-${appStoreId}`)) {
      throw new Error(
        `App "${appName}" service "${params.name}" has the hostname "${params.hostname}", which is reserved for the Hub's own containers or holds a variable. Change it in the app's compose file.`,
      );
    }

    // Enforce the app sandbox at the install sink: reject host-privileged features
    // (privileged, host network/PID namespaces, denied host-path binds like /var/run/docker.sock)
    // unless the app is explicitly granted them in TRUSTED_APP_SECURITY_ALLOWLIST. A warn-only
    // schema check is not enough here — a malicious or compromised manifest would otherwise be
    // rendered into a root-equivalent container. This throw aborts the install (the caller in
    // command.ts surfaces it as an app error).
    // The grant is keyed on provenance, not on the name. `TRUSTED_APP_SECURITY_ALLOWLIST` is keyed
    // by bare app name, so looking it up without asking where the app came from let any user-added
    // store — and `_user`, the custom-app path — claim `privileged: true` by naming its app
    // `steam-headless`. `securityGrantsFor` applies that gate, and its doc comment explains
    // why the store segment is the one signal a manifest cannot forge. Everything else gets
    // `undefined` and is held to the bare reject-list.
    const securityGrants = securityGrantsFor(appUrn);
    const securityViolations = collectServiceSecurityViolations(params, securityGrants);
    if (securityViolations.length > 0) {
      const details = securityViolations.map((v) => `${v.path.join('.')}${v.hostPath ? ` (${v.hostPath})` : ''} [${v.message}]`).join(', ');
      // An unusable volume name and a network mode that names a network are rejected on their
      // shape, before any grant is consulted, so pointing the operator at the allowlist would send
      // them after a fix that cannot work.
      const grantable = securityViolations.some((v) => !UNGRANTABLE_SECURITY_VIOLATIONS.has(v.message));
      const networkModeRefused = securityViolations.some((v) => v.message === 'CUSTOM_APP_ERROR_NETWORK_MODE_NOT_ALLOWED');
      throw new Error(
        grantable
          ? `App "${appName}" service "${params.name}" requests host-privileged access that is not permitted by the app sandbox: ${details}. ` +
              'If this app legitimately requires it, add an audited entry to TRUSTED_APP_SECURITY_ALLOWLIST in @ci-hub/common/schemas.'
          : networkModeRefused
            ? `App "${appName}" service "${params.name}" declares a network mode no app may use: ${details}. ` +
              'networkMode may be bridge, none, default or service:<name>; any other value joins the named network, and the Hub never lets an app join one of its own.'
            : `App "${appName}" service "${params.name}" declares an unusable volume name: ${details}. ` +
              'A volume name must start with a letter or number; a path belongs in hostPath, which is checked against the app sandbox.',
      );
    }

    // Network isolation check: reject connecting or binding to internal infrastructure ports
    const isolation = this.networkIsolationOptions;
    if (isolation?.isolateInternalInfrastructure) {
      const blockedPorts = isolation.blockedPorts ?? [...INTERNAL_INFRASTRUCTURE_PORTS];
      if (params.internalPort && blockedPorts.includes(Number(params.internalPort))) {
        throw new Error(
          `App "${appName}" service "${params.name}" cannot bind to internal infrastructure port ${params.internalPort} with network isolation enabled.`,
        );
      }
    }

    // User-set form limits, the operator's Default app CPU limit, and app-manifest limits only.
    // Auto-allocated per-app defaults (50% RAM / 75% CPUs) must not be copied onto every
    // service — that cgroup-kills one container at half the host while the
    // rest of RAM is free, and it does not reserve anything for inference
    // (vLLM/Ollama live outside these compose files).
    const effectiveCpuLimit = form.cpuLimit?.trim() || this.defaultAppCpuLimit;
    const effectiveMemoryLimit = typeof form.memoryLimit === 'string' ? form.memoryLimit.trim() || undefined : undefined;
    // App-provided limits always win; form limits only fill the gaps
    const applyCpuLimit = Boolean(effectiveCpuLimit && !params.deploy?.resources?.limits?.cpus);
    const applyMemoryLimit = Boolean(effectiveMemoryLimit && !params.deploy?.resources?.limits?.memory);
    const deployConfig =
      applyCpuLimit || applyMemoryLimit
        ? {
            ...(params.deploy ?? {}),
            resources: {
              ...(params.deploy?.resources ?? {}),
              limits: {
                ...(params.deploy?.resources?.limits ?? {}),
                ...(applyCpuLimit ? { cpus: effectiveCpuLimit } : {}),
                ...(applyMemoryLimit ? { memory: effectiveMemoryLimit } : {}),
              },
            },
          }
        : params.deploy;

    // Defense-in-depth: resolve extra hosts to block direct connectivity to internal infrastructure hostnames
    const extraHosts = [...(params.extraHosts ?? [])];
    if (isolation?.isolateInternalInfrastructure || isolation?.blockInternalHosts) {
      const blockedHostsEntries = INTERNAL_INFRASTRUCTURE_HOSTS.map((h) => `${h}:127.0.0.1`);
      for (const entry of blockedHostsEntries) {
        if (!extraHosts.includes(entry)) {
          extraHosts.push(entry);
        }
      }
    }

    // Security options: merge params.securityOpt, this.securityOptions, and options.securityOpt
    const effectiveSecurityOpt = Array.from(
      new Set([
        ...(params.securityOpt ?? []),
        ...(this.securityOptions ?? []),
        ...(options?.securityOpt ?? []),
        ...(options?.security_opt ?? []),
        ...(isolation?.isolateInternalInfrastructure ? DEFAULT_SECURITY_OPT : []),
      ]),
    );

    const service = new ServiceBuilder();
    service
      .setImage(params.image)
      .setName(params.name)
      .setEnvironment(params.environment)
      .setCommand(params.command)
      .setHealthCheck(params.healthCheck)
      .setDependsOn(params.dependsOn)
      .setVolumes(params.volumes?.map(this.resolveVolume))
      .setRestartPolicy(params.restart ?? 'unless-stopped')
      .setExtraHosts(extraHosts.length > 0 ? extraHosts : undefined)
      .setUlimits(params.ulimits)
      // A listing's extra ports too: on 127.0.0.1 unless the operator opened the app's ports on the
      // network. A listing's own `interface` only counts then, so it cannot widen what the app answers.
      .setPorts(
        publishesHostPortsOnNetwork(form, this.loopbackHostPort)
          ? params.addPorts
          : params.addPorts?.map((port) => ({ ...port, interface: LOOPBACK_HOST_PORT_INTERFACE })),
      )
      .setNetworkMode(params.networkMode)
      .setCapAdd(params.capAdd)
      .setDeploy(deployConfig)
      .setHostname(params.hostname)
      .setDevices(params.devices)
      .setEntrypoint(params.entrypoint)
      .setPid(params.pid)
      .setPrivileged(params.privileged)
      .setTty(params.tty)
      .setUser(params.user)
      .setWorkingDir(params.workingDir)
      .setShmSize(params.shmSize)
      .setCapDrop(params.capDrop)
      .setLogging(params.logging)
      .setReadOnly(params.readOnly)
      .setSecurityOpt(effectiveSecurityOpt.length > 0 ? effectiveSecurityOpt : undefined)
      .setStopSignal(params.stopSignal)
      .setStopGracePeriod(params.stopGracePeriod)
      .setStdinOpen(params.stdinOpen)
      .setSysctls(params.sysctls)
      .setDNS(params.dns)
      .setPlatform(params.platform)
      .setRuntime(params.runtime)
      // The app's own network and nothing else. Every app used to put its main container on the shared
      // ci-hub_network too, where any other app could reach it without the Hub login and claim a name
      // other containers looked up. `isMain` and `addToMainNetwork` no longer add one: the Hub,
      // Traefik and the Private VPN sidecar join this network instead (`DockerService`).
      .setNetwork(appNetworkName(appUrn));

    if (envFile) {
      service.setEnvFile([envFile]);
    }

    // The networks this service's container is on, which its labels may pin Traefik to.
    const appNetworks = [appNetworkName(appUrn)];

    const effectiveExposureMode = form.exposureMode || (form.exposedLocal ? 'cloudflare' : 'local');

    if (params.isMain) {
      if (publishesHostPort(form) && params.internalPort) {
        service.setPort({
          containerPort: params.internalPort,
          // biome-ignore lint/suspicious/noTemplateCurlyInString: intended
          hostPort: '${APP_PORT}',
          // Without an interface Docker binds 0.0.0.0 and [::], reachable from the LAN and the
          // tailnet with no Hub login in front of it: only when the operator asked for that, and
          // never on Private VPN, where Tailscale Serve holds this port at the tailnet address.
          interface: publishesMainPortOnNetwork(form, this.loopbackHostPort) ? undefined : LOOPBACK_HOST_PORT_INTERFACE,
        });
      }
    }

    const defaultLabels: Record<string, string | boolean> = managedAppLabels(appUrn);

    let traefikLabels: Record<string, string | boolean> = {};

    if (effectiveExposureMode !== 'local' && params.isMain && params.internalPort) {
      const traefikBuilder = new TraefikLabelsBuilder({
        internalPort: params.internalPort,
        appId: appName,
        storeId: appStoreId,
        exposureMode: effectiveExposureMode as 'local' | 'cloudflare' | 'tailscale',
        enableAuth: loginRequired,
        cloudflareOriginHostname: this.cloudflareOriginHostname,
        cloudflarePublicHostname: this.cloudflarePublicHostname,
        localDomain: this.localDomain,
        httpsBackend: params.httpsBackend,
        keepCertificateResolver: this.keepCertificateResolver,
      });

      traefikBuilder.addCloudflareLabels();
      traefikBuilder.addTailscaleLabels();
      traefikLabels = traefikBuilder.build();
    }

    // The Hub's own labels go last so nothing an app declares replaces them. Its extra labels lose any
    // reserved key and any Traefik label that reaches past the app itself. A save refuses those, but
    // a v1 compose never meets that check, and an installed compose saved before a rule existed is
    // read with them kept (`parseInstalledComposeJson`), so this is where they are left out.
    const appId = `${appName}-${appStoreId}`;
    const leftOutLabels = new Map(
      collectTraefikLabelIssues(params.extraLabels, appId, {
        appNetworks,
        knownAppIds: this.knownAppIds,
        hostVariables: this.hostVariables,
      }).map((issue) => [issue.label, issue.params.owner ? `${issue.message}, it is ${issue.params.owner}'s` : issue.message]),
    );
    for (const key of Object.keys(params.extraLabels ?? {})) {
      if (isReservedHubLabel(key)) {
        leftOutLabels.set(key, 'CUSTOM_APP_ERROR_LABEL_RESERVED');
      }
    }
    // A router left without the chain it asked for would serve without the Hub login that chain may
    // have held, so the rest of that router goes too.
    for (const [label, chainLabel] of labelsOfRoutersLosingTheirChain(leftOutLabels.keys(), params.extraLabels ?? {}, appId)) {
      if (!leftOutLabels.has(label)) {
        leftOutLabels.set(label, `${leftOutLabels.get(chainLabel)} on ${chainLabel}`);
      }
    }
    // A service that turns Traefik on and whose routers all went above would get Traefik's own router,
    // with no Hub login in front of it. So would one saved before a save refused that.
    const keptLabels = Object.fromEntries(Object.entries(params.extraLabels ?? {}).filter(([key]) => !leftOutLabels.has(key)));
    for (const label of traefikEnableLabelsWithoutRouter(keptLabels)) {
      leftOutLabels.set(label, 'CUSTOM_APP_ERROR_TRAEFIK_ENABLE_WITHOUT_ROUTER');
    }
    for (const [label, rule] of leftOutLabels) {
      console.warn(`! App "${appName}" service "${params.name}": label ${label} was left out [${rule}]`);
    }
    const extraLabels = Object.fromEntries(Object.entries(keptLabels).filter(([key]) => !leftOutLabels.has(key)));
    // The host the tunnel sends, where the Hub builds the app's own route: Public web with a main internal
    // port. The only mode whose visitors reach a listing's own routes (the Private VPN goes past Traefik).
    const publicWebOrigin = effectiveExposureMode === 'cloudflare' && this.hubRoutesMainService ? this.cloudflareOriginHostname : undefined;
    // The operator's login-free paths, for the twins apps.yml gives the app's routers (`publicPathsLabels`).
    const pathLabels =
      effectiveExposureMode === 'local' || officialGlassesBridge
        ? {}
        : publicPathsLabels({ enableAuth: loginRequired, publicPaths: form.publicPaths });
    service
      .setLabels({ ...traefikLabels, ...extraLabels, ...pathLabels, ...defaultLabels })
      .interpolateVariables(appId, localDomain)
      // After interpolation, so a manifest's `{{CI_HUB_APP_ID}}` router is the same router as ours.
      .transformLabels((labels) => withHubMiddlewaresFirst(labels, traefikLabels))
      // First a listing's `ci-hub@docker` becomes `ci-hub@file` where it stood (CI-Engineering#510);
      // then the login goes to the head of every router's chain, and onto routers that had none.
      .transformLabels(withSignInUnderFileProvider)
      // The Host the tunnel sends is the origin host the Hub's own router matches, not the public address.
      .transformLabels((labels) =>
        publicWebOrigin
          ? withTunnelHostOnPublicAddressRules(labels, {
              appId,
              originHost: publicWebOrigin,
              publicHost: Boolean(this.cloudflarePublicHostname),
              sideService: !params.isMain,
            })
          : labels,
      )
      .transformLabels((labels) =>
        withHubLoginOnEveryRouter(labels, traefikLabels, {
          requireLogin: loginRequired,
          publicWeb: effectiveExposureMode === 'cloudflare',
          forwardAuthMiddleware: forwardAuthMiddlewareForApp(appName, appStoreId),
        }),
      )
      .transformLabels(withAppStartingPage)
      // A listing's routes on its other services, on Public web only: on the Private VPN they would answer nothing.
      .transformLabels((labels) => (publicWebOrigin ? withTraefikOnRoutingService(labels, { appId }) : labels));

    return service.build();
  };

  public async getDockerCompose(
    services: ServiceInput[],
    form: AppEventFormInput,
    appUrn: AppUrn,
    subnet: string,
    domainOrOptions?: string | ComposeBuilderOptions,
    localDomain?: string,
    envFile?: string,
    cloudflareOriginHostname?: string,
    cloudflarePublicHostname?: string,
    // Kept so callers can still pass UI recommendations; they are not applied. The operator's own
    // Default app CPU limit comes in through `ComposeBuilderOptions.defaultAppCpuLimit`.
    _defaultCpuLimit?: string,
    _defaultMemoryLimit?: string,
    options?: ComposeBuilderOptions,
  ) {
    if (typeof domainOrOptions === 'object' && domainOrOptions !== null) {
      this.applyOptions(domainOrOptions);
    } else if (options) {
      this.applyOptions(options);
    }

    this.localDomain = localDomain || process.env.LOCAL_DOMAIN || DEFAULT_LOCAL_DOMAIN;
    this.cloudflareOriginHostname = cloudflareOriginHostname;
    this.cloudflarePublicHostname = cloudflarePublicHostname;
    this.hubRoutesMainService = services.some((service) => service.isMain && Boolean(service.internalPort));

    const serviceHealthcheckMap = new Map<string, boolean>();
    for (const service of services) {
      serviceHealthcheckMap.set(service.name, !!service.healthCheck);
    }

    const fixedServices = services.map((service) => {
      if (service.dependsOn && typeof service.dependsOn === 'object' && !Array.isArray(service.dependsOn)) {
        const fixedDependsOn: Record<string, { condition: 'service_healthy' | 'service_started' | 'service_completed_successfully' }> = {};
        for (const [depName, depConfig] of Object.entries(service.dependsOn)) {
          if (depConfig.condition === 'service_healthy') {
            const targetHasHealthcheck = serviceHealthcheckMap.get(depName);
            if (targetHasHealthcheck) {
              fixedDependsOn[depName] = depConfig;
            } else {
              fixedDependsOn[depName] = { condition: 'service_started' as const };
            }
          } else {
            fixedDependsOn[depName] = depConfig;
          }
        }
        return { ...service, dependsOn: fixedDependsOn };
      }
      return service;
    });

    // One folder inside another the app can write to is a host escape (see bind-mount-nesting.ts in
    // @ci-hub/common). Refused here, with the manifest's own paths, so an install fails before it
    // starts anything; every start checks the expanded mounts again (DockerService.assertBindMountsSafe).
    // A compose written only to stop the installed version skips it (`refuseNestedBindMounts`).
    const nestedRefusal = this.refuseNestedBindMounts ? nestedManifestMountsRefusal(fixedServices, appUrn) : null;
    if (nestedRefusal) {
      throw nestedRefusal;
    }

    const builtServices = fixedServices.map((service) => this.buildService(service, form, appUrn, envFile, options));
    // The other services' routes name a copy of the main service's `<app id>-public-host`; each defines it.
    const mainLabels = builtServices.find((_, index) => fixedServices[index]?.isMain)?.labels ?? {};
    const { appName, appStoreId } = extractAppUrn(appUrn);
    const appId = `${appName}-${appStoreId}`;
    const myServices = builtServices.map((service, index) =>
      fixedServices[index]?.isMain || !service.labels
        ? service
        : { ...service, labels: withPublicHostMiddlewareCopy(service.labels, mainLabels, { appId }) },
    );

    const dockerCompose = this.addServices(myServices);
    const isolation = this.networkIsolationOptions;
    // The Hub's boot-time network prune is filtered on the managed label, so only networks
    // the Hub declared are ever pruned.
    dockerCompose.addNetwork({
      key: appNetworkName(appUrn),
      name: appNetworkName(appUrn),
      external: false,
      subnet,
      internal: isolation?.internal,
      labels: managedAppLabels(appUrn),
    });

    return dockerCompose.build();
  }
}
