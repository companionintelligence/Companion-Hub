import { z } from 'zod';
import { type BindMountRef, findNestedBindMounts } from './bind-mount-nesting.js';
import { collectTraefikLabelIssues, declaresTraefikRouter } from './traefik-labels.js';
import { dynamicComposeSchemaV1 } from './utils/converters/v1.js';

const DENIED_CUSTOM_APP_HOST_PATHS = [
  '/',
  '/var/run/docker.sock',
  // On every systemd distro `/var/run` is a symlink to `/run`. The kernel follows the link at mount
  // time and this list is compared as strings, so the directory is denied under BOTH names: `/run`
  // alone left `/var/run/containerd/containerd.sock` open under the other one. It holds the Docker,
  // containerd and dbus sockets, each of them a host escape by itself.
  '/run',
  '/var/run',
  // Docker's data-root: every container's volumes, and with the classic storage drivers its
  // filesystem and image layers as well.
  '/var/lib/docker',
  // containerd's root, where Docker 29's default image store keeps image layers and every
  // container's filesystem instead.
  '/var/lib/containerd',
  '/proc',
  '/sys',
  '/dev',
  '/etc',
  '/root',
  '/boot',
  '/usr',
  '/bin',
  '/sbin',
  '/lib',
  '/lib64',
  // Snap-packaged Docker keeps its data-root here (`/var/snap/docker/common/var-lib-docker`), and
  // `/snap` holds every snap's read-only image.
  '/snap',
  '/var/snap',
];

/** Docker's own constraint on volume names (see `docker volume create`). */
const DOCKER_VOLUME_NAME_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/;

/**
 * A volume mounts either a host path or a named volume — never both, never neither.
 * `requiresPosixPermissions` describes how a bind mount must behave, so it only applies to `hostPath`.
 */
function assertVolumeSource(volume: { hostPath?: string; volumeName?: string; requiresPosixPermissions?: boolean }, ctx: z.RefinementCtx) {
  const hasHostPath = volume.hostPath !== undefined;
  const hasVolumeName = volume.volumeName !== undefined;

  if (hasHostPath && hasVolumeName) {
    ctx.addIssue({ code: 'custom', message: 'CUSTOM_APP_ERROR_VOLUME_SOURCE_AMBIGUOUS', path: ['volumeName'] });
  } else if (!hasHostPath && !hasVolumeName) {
    // Not HOST_PATH_REQUIRED: either source satisfies the volume, so naming only the bind mount
    // would send an author who meant to declare a named volume looking for the wrong field.
    ctx.addIssue({ code: 'custom', message: 'CUSTOM_APP_ERROR_VOLUME_SOURCE_REQUIRED', path: ['hostPath'] });
  }

  if (volume.requiresPosixPermissions && !hasHostPath) {
    ctx.addIssue({ code: 'custom', message: 'CUSTOM_APP_ERROR_POSIX_PERMISSIONS_REQUIRES_HOST_PATH', path: ['requiresPosixPermissions'] });
  }
}

/**
 * The one expansion a manifest may legitimately use: the Hub substitutes it with the app's own data
 * directory, which is never a denied path.
 *
 * Both alternatives match a COMPLETE reference, so a longer variable that merely starts with the
 * same characters (`${APP_DATA_DIR_EXTRA}`, `$APP_DATA_DIR_HOME`) is left intact and rejected below
 * as an unknown expansion. Prefix-matching it would substitute the leading half, hide the `$`, and
 * let compose expand the whole thing to `/etc` at up time.
 */
const APP_DATA_DIR_EXPANSION = /\$\{APP_DATA_DIR\}|\$APP_DATA_DIR(?![A-Za-z0-9_])/g;

/** A stand-in for the app's own data directory: absolute, and on no reject-list. */
const APP_DATA_DIR_PLACEHOLDER = '/app-data/__app__';

/**
 * Whether a host path cannot be canonicalized, and so cannot be cleared by the reject-list below.
 *
 * The reject-list is a string comparison, so a dot segment (`/etc/../etc`, `/./etc`), an unknown
 * `${...}` expansion or a leading `~` mounts a denied directory under a spelling the comparison never
 * sees. Compose expands that `~` to the `$HOME` of whatever runs `docker compose`: `~/.ssh` is the
 * host's `/root/.ssh` under a root `HOME`, and the operator's own `~/.ssh` on a Hub run from source.
 * All three are rejected rather than resolved: a manifest has no legitimate need for any of them, and
 * resolving them would mean guessing at intent on the one input where guessing wrong is a host escape.
 */
function hasUnresolvableHostPathSyntax(hostPath: string): boolean {
  const substituted = hostPath.replace(APP_DATA_DIR_EXPANSION, APP_DATA_DIR_PLACEHOLDER);

  // Any OTHER expansion, the `~` compose expands at the start of a path included: the string
  // checked here is not the string docker-compose eventually resolves, so there is nothing to check.
  // A `~` anywhere else is a literal character and is left to the checks below.
  if (substituted.includes('$') || substituted.startsWith('~')) {
    return true;
  }

  return substituted
    .replace(/\\/g, '/')
    .split('/')
    .some((segment) => segment === '.' || segment === '..');
}

function normalizeCustomAppHostPath(hostPath: string): string {
  const normalized = hostPath.replace(/\\/g, '/').replace(/\/+/g, '/');
  if (normalized.length > 1 && normalized.endsWith('/')) {
    return normalized.slice(0, -1);
  }
  return normalized || '/';
}

/**
 * Host paths that are safe to bind even though they sit under a denied root: single,
 * well-known timezone files. Binding these grants no meaningful host access and many
 * apps rely on them, so they are never treated as a sandbox escape.
 */
const ALLOWED_CUSTOM_APP_HOST_PATHS = new Set(['/etc/localtime', '/etc/timezone']);

type HostPathRefusal = 'CUSTOM_APP_ERROR_HOST_PATH_DENIED' | 'CUSTOM_APP_ERROR_HOST_PATH_PRIVATE' | 'CUSTOM_APP_ERROR_HOST_PATH_HUB';

/**
 * Why a host bind leaves the app sandbox, as the message key that says so, or `null` when it doesn't.
 *
 * Two rules, picked by who wrote the compose (`grants.hostBindAuthor`):
 *
 * - `listing` — a store manifest, from any store. It may bind its own `${APP_DATA_DIR}` subtree,
 *   the timezone files, and whatever its audited grant names; nothing else. A reject-list cannot be
 *   complete for this author: `/home`, `/data`, `/opt` and the Hub's own folder were all open under
 *   it, and every one of them holds another app's data or the operator's keys. No store listing
 *   needs more (the marketplace binds nothing else outside its grants).
 * - `operator` (the default) — a custom app, or a per-app override, written by someone on this Hub
 *   to point an app at their own files (`/mnt/media`, `~/Music`). The reject-list applies. So do the
 *   Hub's own folders (`grants.protectedHostPaths`), the home folders themselves and any hidden folder
 *   (`.ssh`, `.config`, `.docker`) or Windows `AppData`, which is where a home folder keeps its keys,
 *   plus the top of a drive and `Documents` on Windows (`isPrivateWindowsLocation`).
 */
function customAppHostPathRefusal(hostPath: string, grants?: AppSecurityGrants): HostPathRefusal | null {
  // Unresolvable first: a path we cannot canonicalize is one we cannot clear.
  if (hasUnresolvableHostPathSyntax(hostPath)) {
    return 'CUSTOM_APP_ERROR_HOST_PATH_DENIED';
  }

  const normalized = normalizeCustomAppHostPath(hostPath.replace(APP_DATA_DIR_EXPANSION, APP_DATA_DIR_PLACEHOLDER));

  if (ALLOWED_CUSTOM_APP_HOST_PATHS.has(normalized)) {
    return null;
  }

  // The app's own data folder is always its own to bind, hidden subfolders included.
  if (normalized === APP_DATA_DIR_PLACEHOLDER || normalized.startsWith(`${APP_DATA_DIR_PLACEHOLDER}/`)) {
    return null;
  }

  if (grants?.hostBindAuthor === 'listing') {
    return 'CUSTOM_APP_ERROR_HOST_PATH_DENIED';
  }

  // A denied path is denied by its ANCESTORS too. `/var/lib/docker` is on the list, so binding
  // `/var/lib` — or `/var` — hands over the same data under a path the equality and prefix tests
  // never see. `sameOrNested` also denies any directory that contains a denied path.
  if (DENIED_CUSTOM_APP_HOST_PATHS.some((root) => sameOrNested(normalized, root))) {
    return 'CUSTOM_APP_ERROR_HOST_PATH_DENIED';
  }

  if (isPrivateHomeLocation(normalized)) {
    return 'CUSTOM_APP_ERROR_HOST_PATH_PRIVATE';
  }

  // The Hub's folders are written in one spelling and Docker takes others (`hostPathKeys`).
  const protectedKeys = (grants?.protectedHostPaths ?? []).flatMap((root) => hostPathKeys(normalizeCustomAppHostPath(root)));
  if (hostPathKeys(normalized).some((key) => protectedKeys.some((root) => sameOrNested(key, root)))) {
    return 'CUSTOM_APP_ERROR_HOST_PATH_HUB';
  }

  // After the Hub's folders, so a Hub kept under `/mnt` is named as the reason.
  if (holdsWindowsDriveMounts(normalized)) {
    return 'CUSTOM_APP_ERROR_HOST_PATH_PRIVATE';
  }

  return null;
}

/** Whether `path` is `root`, sits inside it, or holds it. */
const sameOrNested = (path: string, root: string) => path === root || path.startsWith(`${root}/`) || root.startsWith(`${path}/`);

/**
 * A home folder itself (`/home/<user>`, `/Users/<user>`, or their parent), anything under a hidden
 * folder, or on Windows the top of a drive, a profile folder or its `AppData` or `Documents`
 * (`isPrivateWindowsLocation`). Binding
 * `/home/kyle` hands over `~/.ssh/authorized_keys` and `~/.bashrc`, a host login for a user who is
 * usually in the `docker` group; `/home/kyle/Music` is the bind people mean. `Users` in any letter
 * case, because a Mac disk ignores case.
 */
function isPrivateHomeLocation(normalized: string): boolean {
  const segments = normalized.split('/').filter(Boolean);
  if (segments.some((segment) => segment.startsWith('.'))) {
    return true;
  }
  // Docker Desktop on a Mac also takes a home folder as `/host_mnt/Users/<user>`.
  const home = segments[0]?.toLowerCase() === 'host_mnt' ? segments.slice(1) : segments;
  const top = home[0]?.toLowerCase();
  return ((top === 'home' || top === 'users') && home.length <= 2) || isPrivateWindowsLocation(normalized);
}

/** Where a Windows drive's folders start: `/c`, `/mnt/c` (the WSL engine), or `/host_mnt/c` and `/mnt/host/c` inside Docker Desktop. */
const WINDOWS_DRIVE_MOUNT_PREFIXES = [[], ['mnt'], ['host_mnt'], ['mnt', 'host']];

/**
 * A path on a Windows drive as the drive letter and the names below it, or `null` for a path on none.
 *
 * Docker takes a folder on drive C as `C:\…`, `/mnt/c/…` and `/c/…` (and as `\\?\C:\…`), so each one
 * comes out the same here. The names are in lower case, with the trailing dots and spaces Windows
 * drops from a name dropped too, because Windows reads `AppData.` and `APPDATA` as `AppData`.
 */
function windowsDrivePath(normalized: string): { drive: string; names: string[] } | null {
  const segments = normalized.toLowerCase().split('/').filter(Boolean);
  const names = (from: number) =>
    segments
      .slice(from)
      .map((name) => name.replace(/[. ]+$/, ''))
      .filter(Boolean);

  // A drive letter counts only where Docker reads one: first, or after the `?` of `\\?\C:\…`. A
  // `c:` further in is a folder of that name. The path is on whatever its start says.
  const lettered = segments[0] === '?' ? 1 : 0;
  if (/^[a-z]:$/.test(segments[lettered] ?? '')) {
    return { drive: segments[lettered]?.charAt(0) ?? '', names: names(lettered + 1) };
  }
  for (const prefix of WINDOWS_DRIVE_MOUNT_PREFIXES) {
    const drive = segments[prefix.length];
    if (drive !== undefined && /^[a-z]$/.test(drive) && prefix.every((segment, index) => segments[index] === segment)) {
      return { drive, names: names(prefix.length + 1) };
    }
  }
  return null;
}

/**
 * A folder that holds every drive under one of the roots `WINDOWS_DRIVE_MOUNT_PREFIXES` names:
 * `/mnt`, `/mnt/host` or `/host_mnt`. Each one holds the top of drive C under one engine or another.
 */
function holdsWindowsDriveMounts(normalized: string): boolean {
  const segments = normalized.toLowerCase().split('/').filter(Boolean);
  return (
    segments.length > 0 &&
    WINDOWS_DRIVE_MOUNT_PREFIXES.some((prefix) => prefix.length >= segments.length && segments.every((segment, index) => prefix[index] === segment))
  );
}

/**
 * A name in the 8.3 form Windows gives a long one (`DOCUME~1`, `LOCALS~1`): up to eight characters
 * with a `~` and a digit, then an extension of up to three. A longer name can't be a short name.
 */
const isWindowsShortName = (name: string) => /~\d/.test(name) && /^[^.]{1,8}(\.[^.]{1,3})?$/.test(name);

/** `C:\Users` and the link Windows keeps to it for older programs. */
const WINDOWS_PROFILES_FOLDERS = new Set(['users', 'documents and settings']);

/**
 * The folders in a Windows profile that are `AppData` or lead into it: `AppData` itself and the links
 * Windows keeps in every profile for older programs (`Local Settings` is `AppData\Local`, `Start Menu`
 * holds the Startup folder and the rest point inside `AppData\Roaming`). Lower case, as compared.
 */
const WINDOWS_APPDATA_NAMES = new Set([
  'appdata',
  'application data',
  'local settings',
  'cookies',
  'nethood',
  'printhood',
  'recent',
  'sendto',
  'start menu',
  'templates',
]);

/** `Documents` and the old link Windows keeps to it for older programs. */
const WINDOWS_DOCUMENTS_NAMES = new Set(['documents', 'my documents']);

/** The folders in `Documents` that PowerShell runs a profile script from when it starts (`$PROFILE`). */
const POWERSHELL_PROFILE_FOLDERS = new Set(['powershell', 'windowspowershell']);

/** `OneDrive`, or `OneDrive - <organisation>` for a work account. Either can hold `Documents`. */
const isOneDriveFolder = (name: string) => name === 'onedrive' || name.startsWith('onedrive - ');

/**
 * Whether the names below a profile folder are `Documents` (or `OneDrive\Documents`, where OneDrive
 * keeps it when it backs it up), a folder that holds it, or the PowerShell folders in it. PowerShell
 * runs `Documents\PowerShell\profile.ps1` each time it starts, as Bash runs `~/.bashrc`. A folder of
 * your own inside `Documents` (`Documents\Scans`) is fine.
 */
function leadsToPowerShellProfile(inProfile: readonly string[]): boolean {
  let names = inProfile;
  if (names[0] !== undefined && isOneDriveFolder(names[0])) {
    if (names.length === 1) {
      return true;
    }
    names = names.slice(1);
  }
  const [documents, inDocuments] = names;
  if (documents === undefined || !WINDOWS_DOCUMENTS_NAMES.has(documents)) {
    return false;
  }
  return inDocuments === undefined || POWERSHELL_PROFILE_FOLDERS.has(inDocuments);
}

/**
 * The top of any drive, a Windows profile folder (`C:\Users\<user>`, anyone's), the folder that holds
 * them, a profile's `AppData` or its `Documents` (`leadsToPowerShellProfile`), in any spelling
 * `windowsDrivePath` reads. `AppData` is where Windows keeps what Linux keeps in `~/.config`: browser
 * profiles, saved sign-ins and the desktop app's own. A folder beside it (`Music`, `Pictures`) is the
 * bind people mean. The top of a drive is refused whichever drive it is, because profiles can live on
 * any of them.
 *
 * A short 8.3 name (`DOCUME~1`, `LOCALS~1`) can stand for any of these, so a path with one is refused.
 */
function isPrivateWindowsLocation(normalized: string): boolean {
  const place = windowsDrivePath(normalized);
  if (!place) {
    return false;
  }
  const [top, profile, ...inProfile] = place.names;
  if (place.names.some(isWindowsShortName)) {
    return true;
  }
  if (top === undefined) {
    return true;
  }
  if (!WINDOWS_PROFILES_FOLDERS.has(top)) {
    return false;
  }
  const [first] = inProfile;
  return profile === undefined || first === undefined || WINDOWS_APPDATA_NAMES.has(first) || leadsToPowerShellProfile(inProfile);
}

/**
 * The forms a host path is compared with the Hub's own folders in: as written, plus `c:/users/…` for a
 * path on a Windows drive. Lower case, because the disks a Hub on Windows or a Mac mounts from ignore
 * case.
 */
function hostPathKeys(normalized: string): string[] {
  const keys = [normalized.toLowerCase()];
  const place = windowsDrivePath(normalized);
  if (place) {
    keys.push([`${place.drive}:`, ...place.names].join('/'));
  }
  return keys;
}

/**
 * Label keys the Hub writes on every app container to know whose it is: `ci-hub.appurn`,
 * `ci-hub.managed` and the `ci-os-hub.*` names an older Hub wrote. An app's `extraLabels` must not
 * set them. A container labelled with another app's URN is taken for that app's container by every
 * lookup that goes by label: status, the Traefik route, the runtime monitor's probe.
 */
const RESERVED_HUB_LABEL_PREFIXES = ['ci-hub.', 'ci-os-hub.'];

export function isReservedHubLabel(key: string): boolean {
  const lower = key.toLowerCase();
  return RESERVED_HUB_LABEL_PREFIXES.some((prefix) => lower.startsWith(prefix));
}

type SecurityIssue = { message: string; path: PropertyKey[]; params?: Record<string, unknown> };

function assertCustomAppServiceSecurity(
  service: { privileged?: boolean; volumes?: { hostPath?: string }[]; extraLabels?: Record<string, unknown> },
  report: (issue: SecurityIssue) => void,
  grants?: AppSecurityGrants,
) {
  // The same grants the install sink consults, so an app's parse and its install agree on what it may
  // use. Without grants this is the strict rule: nothing privileged, and no denied host path.
  if (service.privileged === true && !grants?.privileged) {
    report({ message: 'CUSTOM_APP_ERROR_PRIVILEGED_NOT_ALLOWED', path: ['privileged'] });
  }
  for (const key of Object.keys(service.extraLabels ?? {})) {
    if (isReservedHubLabel(key)) {
      report({ message: 'CUSTOM_APP_ERROR_LABEL_RESERVED', path: ['extraLabels', key], params: { label: key } });
    }
  }
  for (const issue of collectTraefikLabelIssues(service.extraLabels)) {
    report({ message: issue.message, path: ['extraLabels', issue.label], params: issue.params });
  }
  const grantedPaths = new Set((grants?.hostPaths ?? []).map(normalizeCustomAppHostPath));
  for (const [index, volume] of (service.volumes ?? []).entries()) {
    // Named volumes are docker-managed and expose no host path, so they cannot escape the sandbox.
    if (volume.hostPath === undefined || grantedPaths.has(normalizeCustomAppHostPath(volume.hostPath))) {
      continue;
    }
    const refusal = customAppHostPathRefusal(volume.hostPath, grants);
    if (refusal) {
      report({ message: refusal, path: ['volumes', index, 'hostPath'] });
    }
  }
}

/**
 * Per-app grants for host-privileged compose features. First-party / marketplace apps
 * that legitimately require host access are listed here; every other app is rejected at
 * install time by the compose builder (see collectServiceSecurityViolations).
 *
 * Keep this list MINIMAL and AUDITED — each entry is an explicit hole in the app sandbox.
 * Grants are per-field and per-path: e.g. granting netdata `/proc` does NOT grant it
 * `privileged`.
 */
export interface AppSecurityGrants {
  privileged?: boolean;
  networkModeHost?: boolean;
  pidHost?: boolean;
  /** Denied host paths this app is explicitly permitted to bind. */
  hostPaths?: string[];
  /**
   * Who wrote this compose, which decides the host-bind rule (`customAppHostPathRefusal`):
   * `listing` (a store manifest) binds only its own data folder; `operator` (a custom app or a
   * per-app override, the default) is held to the reject-list. Not a grant — it travels here because
   * this is the per-app sandbox context every check already receives. Set by the backend's
   * `securityGrantsFor` from install provenance, never read from a manifest.
   */
  hostBindAuthor?: 'listing' | 'operator';
  /** This Hub's own host folders (data root, install folder, app data), denied with their ancestors. */
  protectedHostPaths?: readonly string[];
  /** Linux capabilities beyond the safe set this app may add. */
  capAdd?: string[];
  /** Host devices this app may pass through, as the host half of `devices`. */
  devices?: string[];
  /** Confinement this app may switch off, as the literal `securityOpt` entry. */
  securityOpt?: string[];
}

export const TRUSTED_APP_SECURITY_ALLOWLIST: Record<string, AppSecurityGrants> = {
  'home-assistant': { networkModeHost: true },
  'steam-headless': { privileged: true },
  coolify: { hostPaths: ['/root/.ssh', '/var/run/docker.sock'] },
  netdata: { hostPaths: ['/proc', '/sys', '/var/run/docker.sock'] },
  // System-design lab that orchestrates sibling containers via dockerode.
  torollo: { hostPaths: ['/var/run/docker.sock'] },
  // Self-hosted developer-workspace platform; needs the host docker socket to
  // reach the Docker daemon, per upstream's own install docs.
  coder: { hostPaths: ['/var/run/docker.sock'] },
  // Digital-human video synthesis: two of three services run privileged per
  // upstream's own reference docker-compose.yml.
  'duix-avatar': { privileged: true },
  // Cloud-native runtime security tool that hooks host syscalls; reads the
  // host docker socket, /proc, /etc, and kernel tracing, matching Falco's own
  // official docker quickstart.
  // BPF/PERFMON read the kernel tracepoints it hooks; SYS_PTRACE/SYS_RESOURCE match upstream.
  falco: {
    hostPaths: ['/var/run/docker.sock', '/proc', '/etc', '/sys/kernel/tracing'],
    capAdd: ['BPF', 'PERFMON', 'SYS_PTRACE', 'SYS_RESOURCE'],
  },
  // Agentic workspace's code-execution sandbox service needs privileged mode
  // to isolate arbitrary AI-agent-generated code, matching upstream's own
  // docker-compose.yml.
  refly: { privileged: true },
  // Self-hosted Git/CI/CD platform (ex-Gitness): built-in CI pipeline engine
  // launches Docker-based build steps via the host docker socket.
  harness: { hostPaths: ['/var/run/docker.sock'] },
  // Self-hosted mail stack: core container mounts the host docker socket to
  // orchestrate companion mail services.
  'billion-mail': { hostPaths: ['/var/run/docker.sock'] },
  // Host crontab manager: requires privileged mode, host PID namespace, and
  // the host docker socket to manage the host crontab via nsenter.
  cronmaster: { privileged: true, pidHost: true, hostPaths: ['/var/run/docker.sock'] },
  // Privacy-first home automation hub: runs privileged for local hardware integrations.
  'gladys-assistant': { privileged: true },
  // Self-hosted NVR/CCTV: runs privileged for shared-memory capture daemons.
  zoneminder: { privileged: true },
  // GitOps deployment tool for Docker Compose: watches the host docker socket.
  'doco-cd': { hostPaths: ['/var/run/docker.sock'] },
  // All-in-one observability platform: internal process supervisor requires privileged mode.
  signoz: { privileged: true },
  // Real-time Docker log viewer: reads container logs via the host docker socket.
  dozzle: { hostPaths: ['/var/run/docker.sock'] },

  /*
   * NET_ADMIN for apps whose whole function is the network stack: a VPN or tunnel endpoint
   * configuring its own interface and routes, or a DNS/monitoring app that needs raw sockets. The
   * capability is confined to the container's own network namespace unless `networkModeHost` is
   * also granted, which none of these have.
   */
  dnsmasq: { capAdd: ['NET_ADMIN'] },
  gluetun: { capAdd: ['NET_ADMIN'] },
  librenms: { capAdd: ['NET_ADMIN'] },
  netalertx: { capAdd: ['NET_ADMIN'] },
  'pi-hole': { capAdd: ['NET_ADMIN'] },
  strix: { capAdd: ['NET_ADMIN'] },
  // Transmission behind an OpenVPN client (haugene/transmission-openvpn): NET_ADMIN brings up and
  // routes through the tunnel interface, as gluetun. `/dev/net/tun` is an ordinary character
  // device and needs no `devices` grant.
  'transmission-vpn': { capAdd: ['NET_ADMIN'] },
  // WireGuard server with a web UI: NET_ADMIN creates and manages wg0, as wireguard. Upstream's
  // compose also lists SYS_MODULE, which only loads the wireguard kernel module; Hub hosts run
  // kernels with WireGuard built in, so the manifest drops it and it is not granted here.
  'wg-easy': { capAdd: ['NET_ADMIN'] },
  wireguard: { capAdd: ['NET_ADMIN'] },
  // QEMU/KVM appliances: NET_ADMIN builds the guest's bridge and TAP interface.
  macos: { capAdd: ['NET_ADMIN'] },
  windows: { capAdd: ['NET_ADMIN'] },
  'windows-arm': { capAdd: ['NET_ADMIN'] },

  /*
   * ⚠ SYS_ADMIN IS TREATED AS PRIVILEGED-EQUIVALENT and SYS_MODULE loads kernel modules. These
   * entries record what these apps already ship with rather than newly granting it, so that adding
   * the capability check does not break installs that work today. Each deserves an audit of its
   * own: the browser sandboxes below want SYS_ADMIN only for Chromium's user namespaces, which
   * `--no-sandbox` or a seccomp profile can replace.
   */
  'anything-llm': { capAdd: ['SYS_ADMIN'] },
  changedetection: { capAdd: ['SYS_ADMIN'] },
  'proxmox-backup': { capAdd: ['SYS_ADMIN'] },
  maxun: { capAdd: ['SYS_ADMIN'], securityOpt: ['seccomp=unconfined'] },
  // gerbil, the WireGuard data-plane sidecar, loads the kernel wireguard module.
  pangolin: { capAdd: ['NET_ADMIN', 'SYS_MODULE'] },
  // SDN overlay: NET_ADMIN for its TUN interface, SYS_ADMIN per upstream's compose.
  'zerotier-one': { capAdd: ['NET_ADMIN', 'SYS_ADMIN'] },
  // Secret-sharing vault: IPC_LOCK keeps decrypted secrets off swap.
  sup3rs3cretmes5age: { capAdd: ['IPC_LOCK'] },

  /*
   * ⚠ `seccomp=unconfined` REMOVES THE SYSCALL FILTER. Granted only for the GPU inference stacks
   * that need it: ROCm's userspace queues issue ioctls the default profile blocks. Recorded to
   * match what these apps ship with; a targeted profile would be the better long-term answer.
   */
  comfyui: { securityOpt: ['seccomp=unconfined'] },
  'hunyuan3d-rocm': { securityOpt: ['seccomp=unconfined'] },

  /*
   * Host paths and devices the DEVICE OWNER supplies through the install form, not the manifest.
   * The Hub builds the compose `.env` from `config.form_fields`, so these expansions resolve to a
   * value typed by the person who owns the Hub — the grant is for the app's declared field, and the
   * reject-list still holds for every path the manifest writes itself. The literal spelling has to
   * match the manifest exactly, because an expansion cannot be canonicalized before compose
   * resolves it.
   */
  // biome-ignore lint/suspicious/noTemplateCurlyInString: a compose expansion, matched literally
  zigbee2mqtt: { devices: ['${ZIGBEE2MQTT_DEVICE}'] },
  // biome-ignore lint/suspicious/noTemplateCurlyInString: a compose expansion, matched literally
  'zwave-js-ui': { devices: ['${ZWAVE_DEVICE_PATH}'] },
  // Game streaming: a virtual keyboard, mouse and gamepad for the remote player.
  sunshine: { devices: ['/dev/uinput'] },
  // biome-ignore lint/suspicious/noTemplateCurlyInString: a compose expansion, matched literally
  navidrome: { hostPaths: ['${NAVIDROME_MUSIC_FOLDER:-${APP_DATA_DIR}/music}'] },
};

export interface ServiceSecurityViolation {
  path: (string | number)[];
  message: string;
  hostPath?: string;
}

interface SecurityCheckedService {
  privileged?: boolean;
  networkMode?: string;
  pid?: string;
  volumes?: { hostPath?: string; volumeName?: string }[];
  capAdd?: string[];
  devices?: string[];
  securityOpt?: string[];
}

/**
 * Capabilities an ordinary app may add without a grant.
 *
 * `capAdd` confers the power `privileged` confers, piecemeal: `SYS_ADMIN` is treated as equivalent
 * to privileged by every container-security guide, `SYS_MODULE` loads kernel modules, and
 * `DAC_READ_SEARCH` bypasses file permission checks. An allow-list, not a deny-list, because the
 * dangerous set grows with the kernel and the set an app legitimately needs does not.
 *
 * The list is Docker's OWN default capability set, which every container already holds. Adding one
 * of these back through `cap_add` grants nothing the runtime has not already granted — refusing it
 * would fail the install of any manifest that lists one redundantly, or that drops all capabilities
 * and re-adds the few it needs, and buy no security for it.
 */
const SAFE_CAP_ADD = new Set([
  'AUDIT_WRITE',
  'CHOWN',
  'DAC_OVERRIDE',
  'FOWNER',
  'FSETID',
  'KILL',
  'MKNOD',
  'NET_BIND_SERVICE',
  'NET_RAW',
  'SETFCAP',
  'SETGID',
  'SETPCAP',
  'SETUID',
  'SYS_CHROOT',
]);

/** Docker accepts `CAP_SYS_ADMIN` and `SYS_ADMIN` for the same capability, so both sides normalize. */
function normalizeCapability(capability: string): string {
  return capability.trim().toUpperCase().replace(/^CAP_/, '');
}

/** Docker accepts `seccomp=unconfined` and `seccomp:unconfined` for the same option, so both sides normalize. */
function normalizeSecurityOpt(opt: string): string {
  return opt
    .trim()
    .toLowerCase()
    .replace(/\s*[:=]\s*/, '=');
}

/**
 * `securityOpt` values that switch confinement OFF, matched against `normalizeSecurityOpt`.
 *
 * `label=` is refused whole: `label=disable` turns SELinux off outright, and `label=type:spc_t` —
 * the "super privileged container" type — is no weaker. `seccomp=` is refused whole because its
 * value is either `unconfined` or a path to a profile the Hub cannot audit, and the app's own data
 * directory is a host path it can write that profile into. `apparmor=my-profile` and
 * `no-new-privileges`, which tighten rather than loosen, are unaffected.
 */
const CONFINEMENT_DISABLING_SECURITY_OPTS = [/^apparmor=unconfined$/, /^systempaths=unconfined$/, /^seccomp=/, /^label=/];

/**
 * Whether a value holds a `$`, which Compose reads as an expansion (`${X:-default}`, `$X`) or, doubled,
 * as a literal `$`. A check that compares text cannot clear a value Compose rewrites after it: the
 * allow-lists here refuse such a value already, as it matches nothing they allow, but a deny-list
 * waves it through. No manifest needs an expansion in a setting that is checked against one.
 */
function holdsExpansion(value: string): boolean {
  return value.includes('$');
}

/**
 * Whether `networkMode` is one of the modes the compose spec defines.
 *
 * Anything else is not rejected by Compose: it is passed to the Engine as `NetworkMode`, and the
 * Engine reads an unknown mode as a NETWORK NAME and attaches the container to that network. So
 * `networkMode: ci-hub_edge` put an app on the edge network, beside cloudflared and the Tailscale
 * sidecar, whose addresses Traefik and the Hub trust to vouch for a client's address; and
 * `ci-hub_internal` would put it beside Postgres and RabbitMQ (#1597). Reproduced on Docker 29.8 /
 * Compose 5.5.1: the service came up on the named network at its lowest free address.
 *
 * An allow-list, because the networks worth refusing are named by the operator's stack and by
 * every other installed app, and cannot be listed here. `host` and `container:<name>` are known
 * modes, and are held to their grant separately.
 */
function isKnownNetworkMode(networkMode: string): boolean {
  return (
    networkMode === 'bridge' ||
    networkMode === 'none' ||
    networkMode === 'default' ||
    networkMode === 'host' ||
    /^service:\S+$/.test(networkMode) ||
    /^container:\S+$/.test(networkMode)
  );
}

/**
 * The devices a store listing may pass through without a grant: the VPN tunnel, the GPU and
 * hardware virtualization. An allow-list, because a disk can go by any name: LVM makes
 * `/dev/<volume group>/<volume>`, udev rules add more, and Docker follows those links to the disk
 * itself. These four are the kernel's own names. Anything else a listing needs is a grant
 * ({@link TRUSTED_APP_SECURITY_ALLOWLIST}).
 */
const LISTING_DEVICE_PATTERNS = [/^\/dev\/net\/tun$/, /^\/dev\/dri(\/(card|renderD)\d+)?$/, /^\/dev\/kfd$/, /^\/dev\/kvm$/];

/**
 * Host devices nobody's own app may pass through either (a custom app, or an override of a store app).
 *
 * A deny-list here, because which device the operator owns cannot be known: a Zigbee dongle
 * (`/dev/ttyUSB0`, or a name of their own udev rule), a GPU, a capture card (`/dev/video0`).
 * The escape is a device that IS the host: the tree itself, memory and ports, and any block device,
 * including the aliases that reach one under another name (`/dev/block/*`, `/dev/root`).
 *
 * Also the devices that reach the same things another way, or the person at the host:
 * - `/dev/sg*` (SCSI generic) and `/dev/ng*` (NVMe generic): raw commands to a disk.
 * - `/dev/zfs`, `/dev/btrfs-control` and `/dev/snapshot`: the host's pools, and its memory image.
 * - `/dev/uinput` and `/dev/uhid`: a virtual keyboard and mouse, so the app types into the host's session.
 * - `/dev/input/*` and `/dev/hidraw*`: the host's keyboards, mice and security keys, keystrokes included.
 * - `/dev/bus/usb/*`: raw access to every USB device on the host (those same keyboards and keys, a
 *   phone, a disk), below any driver. One dongle is `/dev/ttyUSB0` or `/dev/ttyACM0`, which stay open.
 * - `/dev/tty1`, `/dev/console` and `/dev/vcs*`: the host's own screen and keyboard.
 * - `/dev/tpm*`, `/dev/ipmi*`, `/dev/watchdog*`, `/dev/kmsg`: its keys, its power and its log.
 * Sunshine streams games and needs `/dev/uinput`, by a grant ({@link TRUSTED_APP_SECURITY_ALLOWLIST}).
 */
const DENIED_DEVICE_PATTERNS = [
  /^\/dev\/?$/,
  /^\/dev\/(sd|nvme|vd|hd|xvd|loop|dm-|md|mmcblk|nbd|zd|ram|sr|pmem|dasd)/i,
  /^\/dev\/(zram|bcache|rbd|drbd|ublk|mtd|ubi|mspblk|pktcdvd|cdrom|cdrw|dvd)/i,
  /^\/dev\/(mem|kmem|port|root|core|nvram|kmsg|snapshot|zfs|btrfs-control)$/i,
  /^\/dev\/(sg\d*|bsg|ng\d.*|raw.*|fd\d*)$/i,
  /^\/dev\/(uinput|uhid|input|hidraw\d*)$/i,
  /^\/dev\/(tty\d*|console|vcs[asu]?\d*|tpm.*|ipmi.*|watchdog\d*)$/i,
  /^\/dev\/(disk|block|mapper|char|bus|cpu|vfio)$/i,
];

/**
 * The only folders of `/dev` a device may be in. Every other one is refused, because LVM makes one
 * for each volume group, by whatever name it was given. Of `/dev/usb`, only printers.
 */
const DEVICE_FOLDER = /^\/dev\/((accel|dma_heap|dri|dvb|infiniband|net|nvidia-caps|serial|snd|v4l)\/.+|usb\/lp\d+)$/;

/** `nvidia.com/gpu=all`: a device by the name its vendor's CDI file gives it, not a path. */
const CDI_DEVICE_NAME = /^[a-z0-9][\w.-]*\/[a-z0-9][\w.-]*=[\w.-]+$/i;

function isDeniedDeviceHostPath(hostHalf: string, grants?: AppSecurityGrants): boolean {
  if (hasUnresolvableHostPathSyntax(hostHalf)) {
    return true;
  }

  const normalized = normalizeCustomAppHostPath(hostHalf);

  if (grants?.hostBindAuthor === 'listing') {
    return !LISTING_DEVICE_PATTERNS.some((pattern) => pattern.test(normalized));
  }

  // Outside `/dev` there are no devices but those someone made, and an app can make one: root in a
  // container may create the host disk's node in the app's own data folder, and only this list opens it.
  if (!normalized.startsWith('/dev/')) {
    return !CDI_DEVICE_NAME.test(hostHalf);
  }

  const inFolder = normalized.slice('/dev/'.length).includes('/');
  return inFolder ? !DEVICE_FOLDER.test(normalized) : DENIED_DEVICE_PATTERNS.some((pattern) => pattern.test(normalized));
}

/**
 * Returns the host-privileged features a service requests that are NOT permitted by its
 * grants. An empty array means the service stays within the app sandbox. This is the
 * authoritative check enforced at the compose-build (install) sink so that a malicious or
 * compromised marketplace manifest cannot obtain root-equivalent access on the host.
 */
export function collectServiceSecurityViolations(service: SecurityCheckedService, grants?: AppSecurityGrants): ServiceSecurityViolation[] {
  const violations: ServiceSecurityViolation[] = [];

  if (service.privileged === true && !grants?.privileged) {
    violations.push({ path: ['privileged'], message: 'CUSTOM_APP_ERROR_PRIVILEGED_NOT_ALLOWED' });
  }
  // `container:<name>` joins the namespace of an arbitrary container by name, the Hub's own
  // included, so it reaches whatever that container binds on loopback and defeats the
  // internal-infrastructure port isolation the compose builder applies. It needs the same grant the
  // host namespace needs. (`service:<name>` stays inside the app's own project and is left alone.)
  if ((service.networkMode === 'host' || service.networkMode?.startsWith('container:')) && !grants?.networkModeHost) {
    violations.push({ path: ['networkMode'], message: 'CUSTOM_APP_ERROR_NETWORK_MODE_HOST_NOT_ALLOWED' });
  }
  // Any other value names a network to join, and no grant permits that: see `isKnownNetworkMode`.
  // An empty value is no value: the compose builder ignores it.
  if (service.networkMode && !isKnownNetworkMode(service.networkMode)) {
    violations.push({ path: ['networkMode'], message: 'CUSTOM_APP_ERROR_NETWORK_MODE_NOT_ALLOWED', hostPath: service.networkMode });
  }
  // A `$` is refused outright, grant or not: `pid` is compared as text here and Compose expands it
  // afterwards, so `${P:-host}` passed as "not host" and joined the host's PID namespace.
  const pid = service.pid?.trim().toLowerCase();
  if (pid !== undefined && (holdsExpansion(pid) || ((pid === 'host' || pid.startsWith('container:')) && !grants?.pidHost))) {
    violations.push({ path: ['pid'], message: 'CUSTOM_APP_ERROR_PID_HOST_NOT_ALLOWED' });
  }

  /*
   * A service that is both granted `privileged` and declares it needs no separate capability,
   * device or confinement check: `privileged: true` already confers every capability, every device
   * and no confinement, so checking them again would be theatre and would need four allowlist
   * entries to say one thing.
   *
   * Scoped to the service that actually runs privileged, and to these three axes only. A grant is
   * per-field and per-path, so it must not silently widen the app's OTHER services, nor the host
   * bind reject-list below — `steam-headless` is granted `privileged`, not `/var/run/docker.sock`.
   */
  const isAuditedPrivileged = service.privileged === true && grants?.privileged === true;

  if (!isAuditedPrivileged) {
    const grantedCaps = new Set((grants?.capAdd ?? []).map(normalizeCapability));
    for (const [index, cap] of (service.capAdd ?? []).entries()) {
      const normalized = normalizeCapability(cap);

      if (SAFE_CAP_ADD.has(normalized) || grantedCaps.has(normalized)) {
        continue;
      }

      violations.push({ path: ['capAdd', index], message: 'CUSTOM_APP_ERROR_CAP_ADD_NOT_ALLOWED', hostPath: cap });
    }

    const grantedSecurityOpts = new Set((grants?.securityOpt ?? []).map(normalizeSecurityOpt));
    for (const [index, opt] of (service.securityOpt ?? []).entries()) {
      const normalized = normalizeSecurityOpt(opt);

      // Matched as text, expanded by Compose afterwards: `${A:-apparmor=unconfined}` is no confinement
      // option the patterns know, and becomes one at up time. A grant names a literal, so it never
      // covers an expansion.
      if (holdsExpansion(opt)) {
        violations.push({ path: ['securityOpt', index], message: 'CUSTOM_APP_ERROR_SECURITY_OPT_NOT_ALLOWED', hostPath: opt });
        continue;
      }

      if (!CONFINEMENT_DISABLING_SECURITY_OPTS.some((pattern) => pattern.test(normalized)) || grantedSecurityOpts.has(normalized)) {
        continue;
      }

      violations.push({ path: ['securityOpt', index], message: 'CUSTOM_APP_ERROR_SECURITY_OPT_NOT_ALLOWED', hostPath: opt });
    }

    const grantedDevices = new Set((grants?.devices ?? []).map(normalizeCustomAppHostPath));
    for (const [index, device] of (service.devices ?? []).entries()) {
      // `devices` is `host:container[:perms]`, and only the HOST half escapes.
      // `?? ''` for `noUncheckedIndexedAccess`; `split` always yields at least one element.
      const hostHalf = device.split(':')[0] ?? '';

      if (grantedDevices.has(normalizeCustomAppHostPath(hostHalf))) {
        continue;
      }

      if (isDeniedDeviceHostPath(hostHalf, grants)) {
        violations.push({ path: ['devices', index], message: 'CUSTOM_APP_ERROR_DEVICE_NOT_ALLOWED', hostPath: device });
      }
    }
  }

  const grantedPaths = new Set((grants?.hostPaths ?? []).map(normalizeCustomAppHostPath));
  for (const [index, volume] of (service.volumes ?? []).entries()) {
    // Compose's short syntax decides bind-vs-volume from the shape of the source: `/var/run/docker.sock`
    // in the volumeName slot is rendered as a HOST BIND, not a named volume. The schema's charset rule
    // is only advisory at the install sink (parse failures there warn), so a volumeName that is not a
    // plain docker volume name has to be rejected here or it would smuggle a bind past every check below.
    if (volume.volumeName !== undefined && !DOCKER_VOLUME_NAME_PATTERN.test(volume.volumeName)) {
      violations.push({ path: ['volumes', index, 'volumeName'], message: 'CUSTOM_APP_ERROR_VOLUME_NAME_INVALID', hostPath: volume.volumeName });
      continue;
    }

    // A genuine named volume is docker-managed and exposes no host path, so it cannot escape the sandbox.
    if (volume.hostPath === undefined) {
      continue;
    }
    // The benign timezone binds are cleared inside `customAppHostPathRefusal`, so both this sink
    // and the schema layer agree on them; only the per-app grants are consulted here.
    if (grantedPaths.has(normalizeCustomAppHostPath(volume.hostPath))) {
      continue;
    }
    const refusal = customAppHostPathRefusal(volume.hostPath, grants);
    if (refusal) {
      violations.push({ path: ['volumes', index, 'hostPath'], message: refusal, hostPath: volume.hostPath });
    }
  }

  return violations;
}

/**
 * Minimum supported schema version
 * Apps with schema version below this will be blocked from installation/update
 */
export const MIN_SCHEMA_VERSION = 1;

/**
 * Current schema version
 * Apps below this version will show a deprecation warning
 */
export const CURRENT_SCHEMA_VERSION = 2;

const serviceSchemaV2Object = z.object({
  image: z.string('CUSTOM_APP_ERROR_IMAGE_REQUIRED'),
  name: z.string('CUSTOM_APP_ERROR_NAME_REQUIRED'),
  internalPort: z
    .union([
      z
        .number('CUSTOM_APP_ERROR_INTERNAL_PORT_INVALID')
        .min(1, 'CUSTOM_APP_ERROR_INTERNAL_PORT_MIN')
        .max(65535, 'CUSTOM_APP_ERROR_INTERNAL_PORT_MAX'),
      z.string(),
    ])
    .optional(),
  isMain: z.boolean().optional(),
  restart: z.enum(['no', 'always', 'unless-stopped', 'on-failure'], 'CUSTOM_APP_ERROR_RESTART_INVALID').optional(),
  networkMode: z.string().optional(),
  extraHosts: z.array(z.string('CUSTOM_APP_ERROR_EXTRA_HOST_INVALID')).optional(),
  ulimits: z
    .object({
      nproc: z
        .number('CUSTOM_APP_ERROR_ULIMIT_NPROC_INVALID')
        .or(z.object({ soft: z.number('CUSTOM_APP_ERROR_ULIMIT_SOFT_INVALID'), hard: z.number('CUSTOM_APP_ERROR_ULIMIT_HARD_INVALID') }))
        .optional(),
      nofile: z
        .number('CUSTOM_APP_ERROR_ULIMIT_NOFILE_INVALID')
        .or(z.object({ soft: z.number('CUSTOM_APP_ERROR_ULIMIT_SOFT_INVALID'), hard: z.number('CUSTOM_APP_ERROR_ULIMIT_HARD_INVALID') }))
        .optional(),
      core: z
        .number('CUSTOM_APP_ERROR_ULIMIT_CORE_INVALID')
        .or(z.object({ soft: z.number('CUSTOM_APP_ERROR_ULIMIT_SOFT_INVALID'), hard: z.number('CUSTOM_APP_ERROR_ULIMIT_HARD_INVALID') }))
        .optional(),
      memlock: z
        .number('CUSTOM_APP_ERROR_ULIMIT_MEMLOCK_INVALID')
        .or(z.object({ soft: z.number('CUSTOM_APP_ERROR_ULIMIT_SOFT_INVALID'), hard: z.number('CUSTOM_APP_ERROR_ULIMIT_HARD_INVALID') }))
        .optional(),
    })
    .optional(),
  addToMainNetwork: z.boolean().optional(),
  addPorts: z
    .array(
      z.object({
        containerPort: z.union([
          z
            .number('CUSTOM_APP_ERROR_CONTAINER_PORT_INVALID')
            .min(1, 'CUSTOM_APP_ERROR_CONTAINER_PORT_MIN')
            .max(65535, 'CUSTOM_APP_ERROR_CONTAINER_PORT_MAX'),
          z.string(),
        ]),
        hostPort: z.union([
          z.number('CUSTOM_APP_ERROR_HOST_PORT_INVALID').min(1, 'CUSTOM_APP_ERROR_HOST_PORT_MIN').max(65535, 'CUSTOM_APP_ERROR_HOST_PORT_MAX'),
          z.string(),
        ]),
        udp: z.boolean().optional(),
        tcp: z.boolean().optional(),
        interface: z.string().optional(),
      }),
    )
    .optional(),
  command: z
    .string()
    .optional()
    .or(z.array(z.string('CUSTOM_APP_ERROR_COMMAND_INVALID')).optional()),
  volumes: z
    .array(
      z
        .object({
          // `.min(1)` because `assertVolumeSource` only asks whether the field is present: an empty
          // string reads as "declared", passes the source check, and then makes `setVolume` throw
          // "declares neither hostPath nor volumeName" — a message that contradicts the manifest.
          hostPath: z.string('CUSTOM_APP_ERROR_HOST_PATH_REQUIRED').min(1, 'CUSTOM_APP_ERROR_HOST_PATH_REQUIRED').optional(),
          /**
           * Docker-managed named volume, mounted instead of a host bind. Compose scopes the name to
           * the app's project, so `db` becomes `<app>_<store>_db` and cannot collide across apps.
           */
          volumeName: z.string().regex(DOCKER_VOLUME_NAME_PATTERN, 'CUSTOM_APP_ERROR_VOLUME_NAME_INVALID').optional(),
          // An empty target renders as `source:` — compose rejects it, but only once the app is
          // already installing, and the error names the generated file rather than the manifest.
          containerPath: z.string('CUSTOM_APP_ERROR_CONTAINER_PATH_REQUIRED').min(1, 'CUSTOM_APP_ERROR_CONTAINER_PATH_REQUIRED'),
          readOnly: z.boolean().optional(),
          /**
           * Marks a bind mount whose contents need real POSIX ownership/permissions — database data
           * directories above all. Windows-backed host paths (drvfs/9p) silently ignore chown/chmod,
           * so `initdb` and `mysqld` abort with EPERM there. When this is set and the host filesystem
           * cannot carry ownership, the Hub mounts a named volume instead of the bind. Platforms that
           * do support ownership keep the bind mount, so existing installs never lose their data.
           */
          requiresPosixPermissions: z.boolean().optional(),
          shared: z.boolean().optional(),
          /**
           * A bind mount only the app's own root-running service writes, holding material other
           * local accounts must not read — Memory's generated secrets. The Hub creates it 0700 and
           * keeps it out of the a+rwx sweep it applies to the rest of the app's data
           * (AppFilesManager.setAppDataDirPermissions). A service running as a non-root user can
           * still bind-mount a subdirectory its root sibling created inside it: bind mounts do not
           * need traversal permission on the host's ancestors.
           */
          private: z.boolean().optional(),
          bind: z
            .object({
              propagation: z.enum(['rprivate', 'private', 'rshared', 'shared', 'rslave', 'slave']),
            })
            .optional(),
        })
        .superRefine(assertVolumeSource),
    )
    .optional(),
  environment: z
    .array(
      z.object({
        key: z.string('CUSTOM_APP_ERROR_ENV_KEY_REQUIRED').min(1, 'CUSTOM_APP_ERROR_ENV_KEY_MIN_LENGTH'),
        // A missing value fails all three branches with one issue each. The form's resolver takes the
        // first on a tie. Everything else reads the union's own message, so both carry the words for it.
        value: z.union(
          [z.string('CUSTOM_APP_ERROR_ENV_VALUE_REQUIRED').min(1, 'CUSTOM_APP_ERROR_ENV_VALUE_MIN_LENGTH'), z.number(), z.boolean()],
          'CUSTOM_APP_ERROR_ENV_VALUE_REQUIRED',
        ),
      }),
    )
    .optional(),
  sysctls: z.record(z.string('CUSTOM_APP_ERROR_SYSCTL_KEY_INVALID'), z.number('CUSTOM_APP_ERROR_SYSCTL_VALUE_INVALID')).optional(),
  healthCheck: z
    .object({
      test: z.string('CUSTOM_APP_ERROR_HEALTH_CHECK_TEST_REQUIRED'),
      interval: z.string().optional(),
      timeout: z.string().optional(),
      retries: z.number('CUSTOM_APP_ERROR_HEALTH_CHECK_RETRIES_INVALID').optional(),
      startInterval: z.string().optional(),
      startPeriod: z.string().optional(),
    })
    .optional(),
  dependsOn: z
    .union([
      z.array(z.string('CUSTOM_APP_ERROR_DEPENDS_ON_SERVICE_INVALID')),
      z.record(
        z.string('CUSTOM_APP_ERROR_DEPENDS_ON_SERVICE_INVALID'),
        z.object({
          condition: z.enum(
            ['service_healthy', 'service_started', 'service_completed_successfully'],
            'CUSTOM_APP_ERROR_DEPENDS_ON_CONDITION_INVALID',
          ),
        }),
      ),
    ])
    .optional(),
  capAdd: z.array(z.string('CUSTOM_APP_ERROR_CAP_ADD_INVALID')).optional(),
  deploy: z
    .object({
      resources: z.object({
        limits: z
          .object({
            cpus: z.string().optional(),
            memory: z.string().optional(),
            pids: z.number('CUSTOM_APP_ERROR_DEPLOY_PIDS_INVALID').optional(),
          })
          .optional(),
        reservations: z
          .object({
            cpus: z.string().optional(),
            memory: z.string().optional(),
            devices: z
              .object({
                capabilities: z.array(z.string('CUSTOM_APP_ERROR_DEVICE_CAPABILITY_INVALID')),
                driver: z.string().optional(),
                count: z.enum(['all'], 'CUSTOM_APP_ERROR_DEVICE_COUNT_INVALID').or(z.number('CUSTOM_APP_ERROR_DEVICE_COUNT_INVALID')).optional(),
                deviceIds: z.array(z.string('CUSTOM_APP_ERROR_DEVICE_ID_INVALID')).optional(),
              })
              .array(),
          })
          .optional(),
      }),
    })
    .optional(),
  hostname: z.string().optional(),
  devices: z.array(z.string('CUSTOM_APP_ERROR_DEVICE_INVALID')).optional(),
  entrypoint: z
    .string()
    .or(z.array(z.string('CUSTOM_APP_ERROR_ENTRYPOINT_INVALID')))
    .optional(),
  pid: z.string().optional(),
  privileged: z.boolean().optional(),
  tty: z.boolean().optional(),
  user: z.string().optional(),
  workingDir: z.string().optional(),
  shmSize: z.string().optional(),
  httpsBackend: z.boolean().optional(),
  capDrop: z.array(z.string('CUSTOM_APP_ERROR_CAP_DROP_INVALID')).optional(),
  logging: z
    .object({
      driver: z.string('CUSTOM_APP_ERROR_LOGGING_DRIVER_REQUIRED'),
      options: z
        .record(z.string('CUSTOM_APP_ERROR_LOGGING_OPTION_KEY_INVALID'), z.string('CUSTOM_APP_ERROR_LOGGING_OPTION_VALUE_INVALID'))
        .optional(),
    })
    .optional(),
  readOnly: z.boolean().optional(),
  securityOpt: z.array(z.string('CUSTOM_APP_ERROR_SECURITY_OPT_INVALID')).optional(),
  stopSignal: z.string().optional(),
  stopGracePeriod: z.string().optional(),
  stdinOpen: z.boolean().optional(),
  extraLabels: z.record(z.string('CUSTOM_APP_ERROR_LABEL_KEY_INVALID'), z.string().or(z.boolean())).optional(),
  dns: z
    .string()
    .optional()
    .or(z.array(z.string('CUSTOM_APP_ERROR_DNS_INVALID')).optional()),
  platform: z.string().optional(),
  /**
   * OCI container runtime (e.g. `runc`, `kata`, `kata-qemu`, `kata-clh`, `kata-fc`, `kata-cc`).
   * Used for microVM isolation via Kata Containers and hardware memory encryption / attestation
   * via Confidential Containers (CoCo) for runtime DRM and IP protection.
   */
  runtime: z
    .string()
    .regex(/^[a-zA-Z0-9_.-]+$/, 'CUSTOM_APP_ERROR_RUNTIME_INVALID')
    .optional(),
});

/**
 * Known container runtimes for Kata Containers microVM isolation and Confidential Containers (CoCo).
 * - Kata Containers: https://katacontainers.io
 * - Confidential Containers: https://confidentialcontainers.org/docs/architecture/design-overview/
 */
export const CONFIDENTIAL_CONTAINER_RUNTIMES = [
  'kata',
  'kata-qemu',
  'kata-clh',
  'kata-fc',
  'kata-cc',
  'kata-qemu-sev',
  'kata-qemu-snp',
  'kata-qemu-tdx',
] as const;

export function isConfidentialRuntime(runtime?: string): boolean {
  if (!runtime) return false;
  return (CONFIDENTIAL_CONTAINER_RUNTIMES as readonly string[]).includes(runtime) || runtime.startsWith('kata');
}

const serviceSchemaFor = (grants?: AppSecurityGrants) =>
  serviceSchemaV2Object.superRefine((service, ctx) => {
    assertCustomAppServiceSecurity(service, (issue) => ctx.addIssue({ code: 'custom', ...issue }), grants);
  });

export const serviceSchema = serviceSchemaFor();

/**
 * Unrefined object form of the dynamic compose schema.
 *
 * Keep this separate from `dynamicComposeSchema`: Zod 4 rejects `.omit()` /
 * `.pick()` on an object schema that carries refinements ("`.omit()` cannot be
 * used on object schemas containing refinements"). Callers that need a subset
 * of the shape must derive it from this object and re-apply
 * `assertComposeOverrideSecurity` themselves — see `dynamicComposeFormSchema`.
 */
const dynamicComposeObjectFor = (grants?: AppSecurityGrants) =>
  z.object({
    schemaVersion: z.literal(2),
    services: serviceSchemaFor(grants).array().min(1, 'CUSTOM_APP_ERROR_SERVICES_MIN_LENGTH'),
    overrides: z
      .array(
        z.object({
          architecture: z.enum(['arm64', 'amd64'], 'CUSTOM_APP_ERROR_ARCHITECTURE_INVALID').optional(),
          services: serviceSchemaV2Object.partial().array(),
        }),
      )
      .optional(),
  });

export const dynamicComposeObject = dynamicComposeObjectFor();

const assertComposeOverrideSecurity = (
  compose: { services?: { name?: string; extraLabels?: Record<string, unknown> }[]; overrides?: { services: unknown[] }[] },
  ctx: z.RefinementCtx,
  grants?: AppSecurityGrants,
) => {
  // Each issue's path leads to the override service that broke the rule, so the editor can name it.
  for (const [overrideIndex, override] of (compose.overrides ?? []).entries()) {
    for (const [serviceIndex, service] of override.services.entries()) {
      const overrideService = service as Parameters<typeof assertCustomAppServiceSecurity>[0] & { name?: string };
      // An override's labels are merged into the service of its name (`mergeArchitectureOverrides`), so
      // that service's routers count for a `traefik.enable` the override adds.
      const base = (compose.services ?? []).find((candidate) => candidate.name !== undefined && candidate.name === overrideService.name);
      const routed = declaresTraefikRouter({ ...(base?.extraLabels ?? {}), ...(overrideService.extraLabels ?? {}) });
      assertCustomAppServiceSecurity(
        overrideService,
        (issue) => {
          if (routed && issue.message === 'CUSTOM_APP_ERROR_TRAEFIK_ENABLE_WITHOUT_ROUTER') {
            return;
          }
          ctx.addIssue({ code: 'custom', ...issue, path: ['overrides', overrideIndex, 'services', serviceIndex, ...issue.path] });
        },
        grants,
      );
    }
  }
};

export const dynamicComposeSchema = dynamicComposeObject.superRefine(assertComposeOverrideSecurity);

/**
 * Shape used by the custom-app builder form, which supplies `schemaVersion`
 * itself on submit and therefore must not require it as user input.
 */
export const dynamicComposeFormSchema = dynamicComposeObject.omit({ schemaVersion: true }).superRefine(assertComposeOverrideSecurity);

const reportKey = (path: PropertyKey[], message: string) => JSON.stringify([path, message]);

/**
 * What the schema itself already reports for this service, as path-and-message keys: its own security
 * check, with no grants as a custom app holds none, and the volume name's field rule.
 */
const reportsTheSchemaAlreadyMade = (service: SecurityCheckedService): Set<string> => {
  const keys = new Set<string>();
  assertCustomAppServiceSecurity(service, (issue) => keys.add(reportKey(issue.path, issue.message)));
  for (const [index, volume] of (service.volumes ?? []).entries()) {
    if (volume.volumeName !== undefined && !DOCKER_VOLUME_NAME_PATTERN.test(volume.volumeName)) {
      keys.add(reportKey(['volumes', index, 'volumeName'], 'CUSTOM_APP_ERROR_VOLUME_NAME_INVALID'));
    }
  }
  return keys;
};

/**
 * The violations saving reports for a service. One is dropped only when the schema already reported the
 * same message at the same path, so a rule added to `collectServiceSecurityViolations` is refused on save
 * without touching this, even on a field the schema also checks. Exported for its tests.
 */
export const saveViolationsFor = (
  service: SecurityCheckedService,
  violations: ServiceSecurityViolation[] = collectServiceSecurityViolations(service),
): ServiceSecurityViolation[] => {
  const already = reportsTheSchemaAlreadyMade(service);
  return violations.filter((violation) => !already.has(reportKey(violation.path, violation.message)));
};

/**
 * Refuses, when a custom app is saved, what the compose builder would refuse when it starts. A custom
 * app holds no grants, so this is the answer Start gives, only sooner. It's held to every override,
 * including one Start wouldn't apply on this Hub's architecture.
 *
 * Save only, on purpose. `parseInstalledComposeJson` and the edit page read composes with the schemas
 * above, so an app saved before this rule still lists and still opens. The setting can be removed there.
 */
const assertComposeInsideSandbox = (
  compose: { services: SecurityCheckedService[]; overrides?: { services: SecurityCheckedService[] }[] },
  ctx: z.RefinementCtx,
) => {
  const refuse = (service: SecurityCheckedService, at: PropertyKey[]) => {
    for (const violation of saveViolationsFor(service)) {
      ctx.addIssue({ code: 'custom', message: violation.message, path: [...at, ...violation.path] });
    }
  };
  for (const [index, service] of compose.services.entries()) {
    refuse(service, ['services', index]);
  }
  for (const [overrideIndex, override] of (compose.overrides ?? []).entries()) {
    for (const [index, service] of override.services.entries()) {
      refuse(service, ['overrides', overrideIndex, 'services', index]);
    }
  }
  // One folder inside another the app can write to (see bind-mount-nesting.ts). The services as they
  // stand, and with each architecture's override's volumes added, since Start may apply either.
  // The parsed services carry `name` and `readOnly`; SecurityCheckedService only names what the
  // per-service check reads.
  const base = compose.services as readonly MountingService[];
  refuseNestedBindMounts(base, ['services'], ctx);
  for (const [overrideIndex, override] of (compose.overrides ?? []).entries()) {
    refuseNestedBindMounts(
      [...base, ...(override.services as readonly MountingService[])],
      ['overrides', overrideIndex, 'services'],
      ctx,
      base.length,
    );
  }
};

type MountedVolume = { hostPath?: string; readOnly?: boolean };
type MountingService = { name?: string; volumes?: MountedVolume[] };

/** Each bind mount of these services, with where it sits in the list (`[serviceIndex, volumeIndex]`). */
const bindMountsAt = (services: readonly MountingService[]) => {
  const mounts: (BindMountRef & { at: [number, number] })[] = [];
  for (const [serviceIndex, service] of services.entries()) {
    for (const [volumeIndex, volume] of (service.volumes ?? []).entries()) {
      if (volume.hostPath !== undefined) {
        mounts.push({
          service: service.name ?? `#${serviceIndex}`,
          source: volume.hostPath,
          readOnly: volume.readOnly === true,
          at: [serviceIndex, volumeIndex],
        });
      }
    }
  }
  return mounts;
};

/**
 * Reports the inner mount of each nested pair. `firstReported` skips services before that index (an
 * override's check runs over the base services too, which the base check already reported on).
 */
const refuseNestedBindMounts = (services: readonly MountingService[], at: PropertyKey[], ctx: z.RefinementCtx, firstReported = 0) => {
  const reported = new Set<string>();
  for (const { inner } of findNestedBindMounts(bindMountsAt(services))) {
    const [serviceIndex, volumeIndex] = (inner as ReturnType<typeof bindMountsAt>[number]).at;
    const key = `${serviceIndex}.${volumeIndex}`;
    if (serviceIndex < firstReported || reported.has(key)) {
      continue;
    }
    reported.add(key);
    ctx.addIssue({
      code: 'custom',
      message: 'CUSTOM_APP_ERROR_HOST_PATH_NESTED',
      path: [...at, serviceIndex - firstReported, 'volumes', volumeIndex, 'hostPath'],
    });
  }
};

/** What `POST` and `PATCH /custom-apps` accept. Use `dynamicComposeSchema` to read a compose already on the Hub. */
export const customAppComposeSchema = dynamicComposeSchema.superRefine(assertComposeInsideSandbox);

/** `customAppComposeSchema` for the custom-app form, which supplies `schemaVersion` itself on submit. */
export const customAppComposeFormSchema = dynamicComposeFormSchema.superRefine(assertComposeInsideSandbox);

export const dynamicComposeUnion = z.discriminatedUnion('schemaVersion', [dynamicComposeSchemaV1, dynamicComposeSchema]);

const grantedUnions = new WeakMap<AppSecurityGrants, typeof dynamicComposeUnion>();

/**
 * `dynamicComposeUnion` with one app's sandbox grants applied. Without grants it is the strict union
 * itself. The grants are the ones the install sink consults, so an app the allowlist permits parses
 * the way it installs. Cached per grants object, so a parse does not rebuild the schema each time.
 */
export const dynamicComposeUnionFor = (grants?: AppSecurityGrants): typeof dynamicComposeUnion => {
  if (!grants) return dynamicComposeUnion;

  let union = grantedUnions.get(grants);
  if (!union) {
    const schema = dynamicComposeObjectFor(grants).superRefine((compose, ctx) => assertComposeOverrideSecurity(compose, ctx, grants));
    union = z.discriminatedUnion('schemaVersion', [dynamicComposeSchemaV1, schema]);
    grantedUnions.set(grants, union);
  }
  return union;
};

export type DynamicCompose = z.output<typeof dynamicComposeSchema>;
export type DependsOn = z.output<typeof serviceSchema.shape.dependsOn>;
export type ServiceInput = z.input<typeof serviceSchema>;
export type Service = z.output<typeof serviceSchema>;
