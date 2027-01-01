import { HttpStatus } from '@nestjs/common';
import type { AppUrn } from '@ci-hub/common/types';
import * as semver from 'semver';
import { TranslatableError } from '@/common/error/translatable-error';
import { runningHubVersion } from '@/core/build-info/hub-build-info';
import type { LoggerService } from '@/core/logger/logger.service';

/** On a matching release, neither the replica nor the cached listing may relax the other.
 * Preserve invalid declarations so the lifecycle guard rejects them. */
export function stricterMinimum(local: string | null | undefined, portal: string | null): string | null {
  if (local == null) return portal;
  if (portal == null || !semver.valid(local)) return local;
  return !semver.valid(portal) || semver.gt(portal, local) ? portal : local;
}

/** The image stamp takes precedence over the install's often stale CI_HUB_VERSION. */
export function assertMinimumHubVersion(appUrn: AppUrn, minimum: unknown, declaredVersion: string, logger: LoggerService): void {
  if (minimum === null || minimum === undefined) return;

  const required = typeof minimum === 'string' ? semver.valid(minimum) : null;
  if (!required) {
    throw new TranslatableError('APP_ERROR_INVALID_MIN_HUB_VERSION', { id: appUrn }, HttpStatus.CONFLICT);
  }

  const version = runningHubVersion(declaredVersion);
  const running = semver.valid(version);
  if (!running) {
    // Non-release images are stamped with a channel instead of a version. They must be able to
    // exercise new listings before release. Never infer a version from the env file in this case.
    if (['dev', 'staging', 'nightly'].includes(version) && process.env.CI_HUB_BUILD_VERSION === version) {
      logger.warn(`Cannot verify the minimum Hub version ${minimum} of ${appUrn} on the ${version} channel`);
      return;
    }
    throw new TranslatableError('APP_ERROR_UNKNOWN_HUB_VERSION', { id: appUrn, minVersion: required }, HttpStatus.CONFLICT);
  }

  if (semver.lt(running, required)) {
    throw new TranslatableError('APP_ERROR_MIN_HUB_VERSION', { id: appUrn, minVersion: String(minimum), running }, HttpStatus.CONFLICT);
  }
}
