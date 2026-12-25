import type { HostPortMove } from '@ci-hub/common/schemas';
import { AppDataMoveError } from '@/modules/apps/app-data-moves';
import { NestedBindMountsError } from '@/modules/docker/bind-mount-guard';
import { isDockerHubRateLimitError } from '@/modules/docker/docker-hub-rate-limit';
import { extractOverlapCidrsFromError, isDockerNetworkOverlapError } from '@/modules/network/docker-network-errors';
import type { AppServiceFailure } from '@ci-hub/common/schemas';

export const ROCM_KFD_MISSING_CODE = 'rocm_kfd_missing';

export const KVM_MISSING_CODE = 'kvm_missing';

export const KATA_RUNTIME_MISSING_CODE = 'kata_runtime_missing';

export const NETWORK_OVERLAP_CODE = 'network_overlap';

/** Docker Hub limits how much this network downloads, so an image the app needs could not be had (`isDockerHubRateLimitError`). */
export const DOCKER_HUB_RATE_LIMITED_CODE = 'docker_hub_rate_limited';

/** The app's bind mounts nest inside a folder it can write to (`NestedBindMountsError`). */
export const NESTED_BIND_MOUNTS_CODE = 'nested_bind_mounts';

/** An update refused a new version whose bind mounts nest before it touched the installed one (`nestedBindMountsUpdateError`). */
export const NESTED_BIND_MOUNTS_UPDATE_CODE = 'nested_bind_mounts_update';

/** The app's data could not be moved to where its installed version keeps it (`AppDataMoveError`), so it was not started without it. */
export const APP_DATA_MOVE_CODE = 'app_data_move';

/** A service did not come up after `compose up`, which the Hub read from Docker (`AppLifecycleCommand.appCameUpError`). */
export const APP_SERVICE_FAILED_CODE = 'app_service_failed';

/** The app's folder, with its manifest and compose file, is gone or unreadable, so compose has nothing to start it from. */
export const APP_FILES_MISSING_CODE = 'app_files_missing';

export function createAppFilesMissingError(appUrn: string, action: 'start' | 'restart'): AppLifecycleError {
  return new AppLifecycleError(
    `App ${appUrn} can't ${action}: its files on the Hub are missing or can't be read. Uninstall the app, then install it again.`,
    {
      code: APP_FILES_MISSING_CODE,
      detail: `The Hub found no config.json it could read and accept in the folder of ${appUrn}, so it has no compose file to ${action} the app from. A config.json that fails the manifest check is named in the Hub log with the reason. Its containers, if any, were left as they are.`,
    },
  );
}

export const NETWORK_OVERLAP_USER_MESSAGE = 'App network range conflict — Hub is reassigning a new internal network. Retry install or start.';

export function createNetworkOverlapError(conflictingCidrs: string[] = []): AppLifecycleError {
  const detailParts = ['Docker reported overlapping bridge network IPv4 ranges after automatic subnet recovery attempts.'];
  if (conflictingCidrs.length > 0) {
    detailParts.push(`Conflicting ranges: ${conflictingCidrs.join(', ')}`);
  }

  return new AppLifecycleError(NETWORK_OVERLAP_USER_MESSAGE, {
    code: NETWORK_OVERLAP_CODE,
    detail: detailParts.join(' '),
  });
}

export const ROCM_KFD_MISSING_SETTINGS_PATH = '/settings?tab=ai&section=rocm';

/** Short user-facing message; frontend maps to i18n via errorCode when present. */
export const ROCM_KFD_MISSING_USER_MESSAGE = 'This app needs AMD ROCm. Set up ROCm in AI Settings, then retry.';

/** Full detail for logs and support. */
export const ROCM_KFD_MISSING_DETAIL =
  'This app requires an AMD GPU with ROCm drivers. The ROCm compute device (/dev/kfd) was not found on this machine. Verify that you have a supported AMD GPU and ROCm drivers installed before running this app.';

export class AppLifecycleError extends Error {
  readonly errorCode?: string;
  readonly errorDetail?: string;
  readonly settingsPath?: string;
  readonly serviceFailure?: AppServiceFailure;

  constructor(
    message: string,
    options?: {
      code?: string;
      detail?: string;
      settingsPath?: string;
      serviceFailure?: AppServiceFailure;
    },
  ) {
    super(message);
    this.name = 'AppLifecycleError';
    this.errorCode = options?.code;
    this.errorDetail = options?.detail;
    this.settingsPath = options?.settingsPath;
    this.serviceFailure = options?.serviceFailure;
  }
}

export function createRocmKfdMissingError(): AppLifecycleError {
  return new AppLifecycleError(ROCM_KFD_MISSING_USER_MESSAGE, {
    code: ROCM_KFD_MISSING_CODE,
    detail: ROCM_KFD_MISSING_DETAIL,
    settingsPath: ROCM_KFD_MISSING_SETTINGS_PATH,
  });
}

/** Short user-facing message for apps that require /dev/kvm (QEMU VMs). */
export const KVM_MISSING_USER_MESSAGE = 'This app needs hardware virtualization (KVM). It is not available on this machine.';

export const KVM_MISSING_DETAIL =
  'This app requires /dev/kvm on the host (QEMU/KVM). KVM is typically available only on Linux hosts with nested virtualization enabled — not on Docker Desktop for macOS/Windows.';

export function createKvmMissingError(): AppLifecycleError {
  return new AppLifecycleError(KVM_MISSING_USER_MESSAGE, {
    code: KVM_MISSING_CODE,
    detail: KVM_MISSING_DETAIL,
  });
}

/** Short user-facing message for apps whose Kata runtime Docker on this machine doesn't have. */
export const KATA_RUNTIME_MISSING_USER_MESSAGE = "This app needs the Kata container runtime. It isn't set up in Docker on this machine.";

export function createKataRuntimeMissingError(runtime: string): AppLifecycleError {
  return new AppLifecycleError(KATA_RUNTIME_MISSING_USER_MESSAGE, {
    code: KATA_RUNTIME_MISSING_CODE,
    detail: `Docker on this machine has no runtime named "${runtime}". Install Kata Containers and register that runtime with Docker, then start the app again.`,
  });
}

export type AppCommandFailureResult = {
  success: false;
  message: string;
  errorCode?: string;
  errorDetail?: string;
  settingsPath?: string;
  /** The service that kept the app from coming up, when that is why the command failed. */
  serviceFailure?: AppServiceFailure;
  /** True when the command stopped because the operation was cancelled (vs. failed). */
  cancelled?: boolean;
  /** Resting status a before-PONR cancel reverted to (e.g. 'stopped'); unused by install. */
  cancelledStatus?: string;
  /** A cancelled install that left files, containers or volumes behind: `APP_INSTALL_CANCELLED_PARTIAL_REMNANT`. */
  warningCode?: string;
  /** Where the files left behind are on the host, for the page's manual `rm` command. */
  warningDetail?: string;
  /** A failed update put the previous version back (and running again, if it was running), or a backup was refused before it stopped the app. */
  rolledBack?: boolean;
  /** The host port the command moved the app off and onto before it failed. */
  movedHostPort?: HostPortMove;
};

export type AppCommandResult = { success: true; message: string; movedHostPort?: HostPortMove } | AppCommandFailureResult;

export function toAppCommandFailureResult(err: unknown): AppCommandFailureResult {
  if (err instanceof AppLifecycleError) {
    return {
      success: false,
      message: err.message,
      errorCode: err.errorCode,
      errorDetail: err.errorDetail,
      settingsPath: err.settingsPath,
      serviceFailure: err.serviceFailure,
    };
  }

  if (err instanceof Error) {
    return { success: false, message: err.message };
  }

  return { success: false, message: String(err) };
}

export function translateDockerNetworkOverlapError(error: unknown, conflictingCidrs: string[] = []): AppLifecycleError | null {
  if (!isDockerNetworkOverlapError(error)) {
    return null;
  }

  const fromMessage = extractOverlapCidrsFromError(error);
  const merged = [...new Set([...conflictingCidrs, ...fromMessage])];
  return createNetworkOverlapError(merged);
}

/** Short user-facing message; the frontend maps the code to its own copy. It gives no time to wait, because Docker passes none on. */
export const DOCKER_HUB_RATE_LIMITED_USER_MESSAGE =
  'Docker Hub is limiting downloads from this network right now. Nothing is wrong with the app or your Hub. Wait a while, then try again.';

/** Docker Hub's download limit in plain words. Docker's own message stays as the detail. */
export function translateDockerHubRateLimitError(error: Error): AppLifecycleError | null {
  if (!isDockerHubRateLimitError(error)) {
    return null;
  }
  return new AppLifecycleError(DOCKER_HUB_RATE_LIMITED_USER_MESSAGE, { code: DOCKER_HUB_RATE_LIMITED_CODE, detail: error.message.trim() });
}

/** Short user-facing message for an app refused for nested mounts; the frontend maps the code to its own copy. */
export const NESTED_BIND_MOUNTS_USER_MESSAGE =
  "The app keeps one of its folders inside another folder it can write to, so the Hub won't start it. Update the app, or give each folder a place of its own if you added the app yourself.";

/**
 * A refusal for nested mounts, with a code the app page and its toasts name. The message with the
 * folders, which says why, stays as the detail for the logs and the page's tooltip.
 */
export function translateNestedBindMountsError(error: unknown): AppLifecycleError | null {
  if (!(error instanceof NestedBindMountsError)) {
    return null;
  }
  return new AppLifecycleError(NESTED_BIND_MOUNTS_USER_MESSAGE, { code: NESTED_BIND_MOUNTS_CODE, detail: error.message });
}

/** A code for a data move that can't be done, so the app's page keeps the reason. The message says it, with the folder. */
export function translateAppDataMoveError(error: unknown): AppLifecycleError | null {
  if (!(error instanceof AppDataMoveError)) {
    return null;
  }
  // In the system's own words, by which an error report tells a full disk from a fault of the app.
  const detail = (error.cause as Error | undefined)?.message;
  return new AppLifecycleError(error.message, { code: APP_DATA_MOVE_CODE, detail });
}

/** An update refused because the version it would install nests its folders; the installed one keeps running. */
export const NESTED_BIND_MOUNTS_UPDATE_USER_MESSAGE =
  "The new version keeps one of its folders inside another folder it can write to, so the Hub didn't install it. The installed version is unchanged.";

/**
 * The update's own refusal of a new version with nested mounts (see `translateNestedBindMountsError`).
 * A code of its own: an update can also fail with `NESTED_BIND_MOUNTS_CODE` once the installed version
 * is down (its start or its rollback refused). The page must not say the app is unchanged then.
 */
export function nestedBindMountsUpdateError(error: NestedBindMountsError): AppLifecycleError {
  return new AppLifecycleError(NESTED_BIND_MOUNTS_UPDATE_USER_MESSAGE, { code: NESTED_BIND_MOUNTS_UPDATE_CODE, detail: error.message });
}

export function translateRocmKfdInstallMessage(message: string): AppLifecycleError | null {
  const normalizedMessage = message.toLowerCase();
  // Docker checks compose `devices` entries in order and fails on the first one it can't
  // attach. ROCm apps list /dev/dri before /dev/kfd (see CI-Marketplace comfyui/hunyuan3d-rocm
  // docker-compose.json), so a host missing both reports /dev/dri in the error text, not
  // /dev/kfd — match either device path, not just /dev/kfd.
  const referencesRocmDevice = normalizedMessage.includes('/dev/kfd') || normalizedMessage.includes('/dev/dri');
  const missingRocmDevice =
    normalizedMessage.includes('error gathering device information') && normalizedMessage.includes('no such file or directory');
  const blockedKfdPath = normalizedMessage.includes('file path') && normalizedMessage.includes('is not allowed');

  if (referencesRocmDevice && (missingRocmDevice || blockedKfdPath)) {
    return createRocmKfdMissingError();
  }

  if (message === ROCM_KFD_MISSING_DETAIL || message === ROCM_KFD_MISSING_USER_MESSAGE) {
    return createRocmKfdMissingError();
  }

  return null;
}

export function translateKvmInstallMessage(message: string): AppLifecycleError | null {
  const normalizedMessage = message.toLowerCase();
  const referencesKvm = normalizedMessage.includes('/dev/kvm');
  const missingDevice = normalizedMessage.includes('error gathering device information') && normalizedMessage.includes('no such file or directory');
  const blockedPath = normalizedMessage.includes('file path') && normalizedMessage.includes('is not allowed');
  // Has to name KVM. A Kata shim that isn't installed, or a missing file of an app with "kata" in its name, is also "no such file or directory".
  const kataKvmError = (normalizedMessage.includes('kata') || normalizedMessage.includes('confidential')) && normalizedMessage.includes('kvm');

  if ((referencesKvm && (missingDevice || blockedPath)) || kataKvmError) {
    return createKvmMissingError();
  }

  if (message === KVM_MISSING_DETAIL || message === KVM_MISSING_USER_MESSAGE) {
    return createKvmMissingError();
  }

  return null;
}
