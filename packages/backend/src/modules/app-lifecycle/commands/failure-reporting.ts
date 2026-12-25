import { type AppFailurePhase, ErrorReportingService } from '@/core/error-reporting/error-reporting.service';
import { LoggerService } from '@/core/logger/logger.service';
import type { ModuleRef } from '@nestjs/core';
import { describeAppServiceFailure } from '@/modules/docker/managed-app-containers';
import {
  type AppCommandFailureResult,
  AppLifecycleError,
  translateAppDataMoveError,
  translateDockerHubRateLimitError,
  translateDockerNetworkOverlapError,
  translateKvmInstallMessage,
  translateNestedBindMountsError,
  translateRocmKfdInstallMessage,
} from './app-lifecycle-errors';

/**
 * Turns a thrown lifecycle error into the structured failure result the queue replies with,
 * translating the known host-capability failures (ROCm /dev/kfd, KVM, Docker subnet overlap), Docker
 * Hub's download limit and a refusal for nested mounts or data that can't be moved into actionable
 * messages and reporting the rest to Sentry.
 */
export async function reportAndTranslateAppError(moduleRef: ModuleRef, err: unknown, appId: string, event: string): Promise<AppCommandFailureResult> {
  const refusal = translateNestedBindMountsError(err) ?? translateAppDataMoveError(err);
  if (refusal) {
    return reportAndTranslateAppError(moduleRef, refusal, appId, event);
  }
  if (err instanceof AppLifecycleError) {
    const telemetryMessage = err.serviceFailure
      ? describeAppServiceFailure({ ...err.serviceFailure, logLine: undefined })
      : (err.errorDetail ?? err.message);
    reportCommandFailure(moduleRef, appId, event, telemetryMessage, err.errorCode);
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
    const rateLimited = translateDockerHubRateLimitError(err);
    if (rateLimited) {
      // The service logs the message people read, so what Docker said has to reach the log from here.
      warnBestEffort(moduleRef, `Docker Hub refused a download for ${appId}: ${rateLimited.errorDetail}`);
      return reportAndTranslateAppError(moduleRef, rateLimited, appId, event);
    }

    const overlapTranslated = translateDockerNetworkOverlapError(err);
    if (overlapTranslated) {
      reportCommandFailure(moduleRef, appId, event, overlapTranslated.errorDetail ?? overlapTranslated.message, overlapTranslated.errorCode);
      return {
        success: false,
        message: overlapTranslated.message,
        errorCode: overlapTranslated.errorCode,
        errorDetail: overlapTranslated.errorDetail,
      };
    }

    const translated = translateRocmKfdInstallMessage(err.message) ?? translateKvmInstallMessage(err.message);
    if (translated) {
      reportCommandFailure(moduleRef, appId, event, translated.errorDetail ?? translated.message, translated.errorCode);
      return {
        success: false,
        message: translated.message,
        errorCode: translated.errorCode,
        errorDetail: translated.errorDetail,
        settingsPath: translated.settingsPath,
      };
    }

    reportCommandFailure(moduleRef, appId, event, err.message, undefined, causeOf(err));
    return { success: false, message: err.message };
  }

  const message = `An error occurred: ${String(err)}`;
  reportCommandFailure(moduleRef, appId, event, message);
  return { success: false, message };
}

/**
 * Reports to Sentry synchronously, inside the queue worker, before the result round-trips back
 * to AppLifecycleService's settleCommandOutcome (which also reports, with errorCode, once the
 * RPC reply arrives). ErrorReportingService debounces per `${phase}:${appUrn}` for 30s, so
 * whichever call lands first is what Sentry actually receives — this one, here, usually wins the
 * race since it runs before the round-trip. errorCode must therefore be threaded through HERE
 * too, not only on the settleCommandOutcome side, or a classified failure can still surface in
 * Sentry as unclassified depending on timing.
 */
/**
 * The text of an error's `cause`. A TranslatableError keeps the real reason there while its message is
 * only the key the user sees, so the report reads the cause, or the reason is lost.
 */
function causeOf(err: Error): string | undefined {
  const cause: unknown = err.cause;
  if (cause instanceof Error) {
    return cause.message || undefined;
  }
  return typeof cause === 'string' && cause ? cause : undefined;
}

function reportCommandFailure(moduleRef: ModuleRef, appId: string, event: string, message: string, errorCode?: string, cause?: string): void {
  const phase = mapEventToFailurePhase(event);
  if (!phase) {
    return;
  }

  try {
    // Resolution is inside the try, not above it. ModuleRef.get throws UnknownElementException for
    // an unregistered token — `strict: false` widens the search, it does not make the lookup
    // optional and it never yields undefined. Resolving outside would leave the more likely half of
    // this hazard open: a worker context that never wired in the core error-reporting module would
    // throw here and destroy the classified result exactly as a transport failure used to.
    const errorReportingService = moduleRef.get(ErrorReportingService, { strict: false });
    errorReportingService?.reportAppFailure({
      appUrn: appId,
      phase,
      message,
      errorCode,
      cause,
    });
  } catch (reportErr) {
    // Telemetry must never change control flow here. The classified AppCommandFailureResult the
    // caller is about to return is the queue's only channel for reporting the real failure, so
    // letting a reporting-transport exception escape would replace an actionable, translated
    // failure with a raw Sentry error and strand the caller. Losing the report is the cheaper loss.
    warnBestEffort(moduleRef, `Failed to report ${phase} failure for ${appId} to error reporting: ${reportErr}`);
  }
}

/**
 * Best-effort line in the Hub's log. The logger is optional for the same reason
 * ErrorReportingService is (worker contexts that never wired in the core module), and resolving it
 * must not throw either — an exception from this path would leak straight back out of the swallow
 * above and re-create the hazard it exists to contain.
 */
function warnBestEffort(moduleRef: ModuleRef, message: string): void {
  try {
    const logger = moduleRef.get(LoggerService, { strict: false });
    logger?.warn(message);
  } catch {
    // No logger to complain to; the real failure still travels back in the returned result.
  }
}

function mapEventToFailurePhase(event: string): AppFailurePhase | null {
  switch (event) {
    case 'install':
      return 'install';
    case 'start':
      return 'start';
    case 'stop':
      return 'stop';
    case 'restart':
      return 'restart';
    case 'uninstall':
      return 'uninstall';
    case 'reset':
      return 'reset';
    case 'backup':
      return 'backup';
    case 'restore':
      return 'restore';
    case 'update_error':
    case 'generate_env_error':
      return 'update';
    default:
      return null;
  }
}
