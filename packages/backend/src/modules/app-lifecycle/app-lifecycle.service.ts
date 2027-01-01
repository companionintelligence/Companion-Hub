import { AppCommandDeadline, appEventsQueueTimeoutMs } from '@/common/helpers/app-command-deadline';
import { TranslatableError } from '@/common/error/translatable-error';
import { createAppUrn, extractAppUrn } from '@/common/helpers/app-helpers';
import { resolveHubPublicDomainRoot } from '@/common/helpers/hub-origin';
import { INFERENCE_ENV_REFRESHER, type InferenceEnvRefresher } from '@/common/helpers/inference-env-refresh';
import messages from '@ci-hub/common/i18n/translations/en.json';
import type { AppServiceFailure, HostPortMove, SSE } from '@ci-hub/common/schemas';
import { isPortExposeApp, requiresHubLogin, servedOpenPort } from '@ci-hub/common/schemas';
import { ConfigurationService } from '@/core/config/configuration.service';
import { LoggerService } from '@/core/logger/logger.service';
import { SSEService } from '@/core/sse/sse.service';
import { HttpException, HttpStatus, Inject, Injectable, OnApplicationBootstrap, OnModuleDestroy, Optional } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import type { AppUrn, McpAccessChoice } from '@ci-hub/common/types';
import { isHubReservedSubdomain, normalizeStoredHostname, sanitizeAppSubdomain, servedExposureMode } from '@ci-hub/common/types';
import { type CustomDomainForm, type CustomDomainState, requestsCustomDomainChange } from './custom-domain-authority';
import { customDomainAuditLine } from './custom-domain-audit';
import validator from 'validator';
import type { DataSide } from '../apps/app-data-two-places';
import { AppFilesManager } from '../apps/app-files-manager';
import { assertAppIdFree, assertAppNameNotHubHost } from '../apps/app-id.helpers';
import { enteredSettings, settingTexts } from '../apps/app-settings-text';
import { AppRuntimeMonitorService } from '../apps/app-runtime-monitor.service';
import { AppsRepository } from '../apps/apps.repository';
import { AppsService } from '../apps/apps.service';
import { describeComposeOverrideViolations } from '../apps/compose-override-sandbox';
import { InstallPipelineTracker } from '../apps/install-pipeline.tracker';
import { BackupManager } from '../backups/backup.manager';
import { TailscaleService } from '../tailscale/tailscale.service';
import { ExposureSyncService, type ExposureSyncOptions } from './exposure-sync.service';
import { hasUpdateAvailable } from '@ci-hub/common/validation';
import { MarketplaceService } from '../marketplace/marketplace.service';
import { ImageSizeService } from '../marketplace/image-size.service';
import { ReposHelpers } from '../app-stores/repos.helpers';
import { AppStoreService } from '../app-stores/app-store.service';
import { assertMinimumHubVersion } from '../app-stores/minimum-hub-version';
import { AppEventsQueue, appEventResultSchema, appEventSchema } from '../queue/entities/app-events';
import { QUEUE_UNAVAILABLE_CODE } from '../queue/queue.constants';
import type { QueueMessageMeta } from '../queue/queue.entity';
import { AppLifecycleCommandFactory } from './app-lifecycle-command.factory';
import {
  AppOperationRegistry,
  type CancellabilityTier,
  type OperationClaim,
  type OperationCommand,
  type PreparingInstall,
} from './app-operation-registry';
import { AppStatusSyncService } from './app-status-sync.service';
import type { AppStatus, LifecycleJob } from '@/core/database/drizzle/types';
import { LifecycleJobService } from './lifecycle-job.service';
import { toAppCommandFailureResult } from './commands/app-lifecycle-errors';
import type { CommandExecutionContext } from './commands/command';
import { assertHostDevicesAvailable } from './commands/host-device-preflight';
import { extractComposeImages } from './commands/install-app-command';
import { securityGrantsFor } from '@/modules/apps/security-grants';
import { toCheckResult, planImages, planPorts, planFormFields } from './planning/install-plan';
import type { InstallPlan, InstallPlanChecks } from './planning/install-plan.types';
import { configAfterMove } from './commands/main-host-port';
import { buildComposePortRequests, buildMainPortRequest, type PortRequestInput } from './planning/port-requests';
import { PortManagerService, isUniqueViolation } from '../network/port-manager.service';
import { EnvUtils } from '../env/env.utils';
import { appFormSchema } from './dto/app-lifecycle.dto';
import { INSTALL_PIPELINE_MUTEX_KEY } from '@/common/constants';
import { APP_ASYNC_MUTEX } from '@/utils/mutex/mutex.module';
import type { AsyncMutex } from '@/utils/mutex/async-mutex';
import type { z } from 'zod';
import fs from 'node:fs/promises';
import path from 'node:path';
import { DATA_DIR } from '@/common/constants';
import { MarketplaceWhoIsService } from '@/core/portal/marketplace-whois.service';
import { MarketplaceEntitlementService } from '@/core/portal/marketplace-entitlement.service';
import type { HubAction } from '@/core/portal/hub-actions';
import { BACKUPS_READ_ACTION, SETTINGS_READ_ACTION } from '@/core/portal/app-read-actions';
import type { ActorCheckContext, LifecycleActor, SystemLifecycleReason } from '@/core/portal/lifecycle-actor';
import type { ApiKeyCapability } from '@/modules/api-keys/api-key.capabilities';
import { personMayGrantFullCapability } from '@/modules/api-keys/may-grant-full';
import { AgentNotifyService } from '../agent-notify/agent-notify.service';
import { ErrorReportingService, type AppFailurePhase } from '@/core/error-reporting/error-reporting.service';
import { getEffectiveExposureMode, publishForcedExposure, publishesHostPort, servesForcedExposure } from '../apps/app-exposure.helpers';
import { CloudflareClientService } from '../cloudflare/cloudflare-client.service';
import { canonicalJson } from '../queue/message-signing';
import {
  canServeOnCustomDomain,
  didPublicRoutingIdentityChange,
  hubLoginCoversMore,
  publicRoutingSnapshotOf,
  publishesCloudflarePublicRoute,
  type AppPublicRoutingSnapshot,
} from '../apps/app-public-routing.helpers';
import { DockerService } from '../docker/docker.service';
import { describeAppServiceFailure } from '../docker/managed-app-containers';
import { AppIntentSyncService } from '../apps/app-intent-sync.service';
import { isMemoryProviderApp } from '../memory-connect/memory-provider.predicate';
import type { PortExposeService } from '../custom-apps/port-expose.service';
import type { MemoryConnectService } from '../memory-connect/memory-connect.service';
import { validateAppFormFields } from '@ci-hub/common/validation';

type AppFormForSubdomain = Pick<z.infer<typeof appFormSchema>, 'exposedLocal' | 'exposureMode' | 'localSubdomain'>;
type ParsedAppForm = z.infer<typeof appFormSchema>;
type AppOutcomeSseEvent = Extract<Extract<SSE, { topic: 'app' }>['data'], { appUrn: string }>['event'];

/**
 * App statuses that mean the app is not meant to be running. An update leaves such an app stopped
 * and starts any other one, "starting" and "restarting" included: those are going to be running, and
 * treating them as stopped would take them down and leave them there.
 */
const STATUSES_MEANING_NOT_RUNNING: ReadonlySet<string> = new Set(['stopped', 'stopping', 'missing', 'install_failed', 'uninstalling']);

/**
 * The statuses a start or restart leaves an app in until the command answers. Only the Hub process
 * that sent the command settles them, so after the Hub restarts nothing does: a boot starts each such
 * app again, as it does a running one. Left alone, one caught between its restart's `down` and `up`
 * had no containers and the status sync settled it as stopped.
 */
export const STATUSES_A_HUB_RESTART_INTERRUPTS: ReadonlySet<string> = new Set(['starting', 'restarting']);

/**
 * Whether a start or restart left an app's containers as they were: the queue never took it, or it was
 * refused before it touched a container (`rolledBack`, see `statusAfterFailedCommand`).
 */
function keptContainersAfter(result: { success: boolean; errorCode?: string; rolledBack?: boolean }): boolean {
  return !result.success && (result.rolledBack === true || result.errorCode === QUEUE_UNAVAILABLE_CODE);
}

/** What a command refused for an app with another operation under way tells the caller, by that operation. */
const OPERATION_BUSY_MESSAGES: Record<OperationCommand, keyof typeof messages> = {
  install: 'APP_ERROR_INSTALL_IN_PROGRESS',
  uninstall: 'APP_ERROR_UNINSTALL_IN_PROGRESS',
  start: 'APP_ERROR_START_IN_PROGRESS',
  stop: 'APP_ERROR_STOP_IN_PROGRESS',
  restart: 'APP_ERROR_RESTART_IN_PROGRESS',
  update: 'APP_ERROR_UPDATE_IN_PROGRESS',
  reset: 'APP_ERROR_RESET_IN_PROGRESS',
  backup: 'APP_ERROR_BACKUP_IN_PROGRESS',
  restore: 'APP_ERROR_RESTORE_IN_PROGRESS',
  generate_env: 'APP_ERROR_EVENT_IN_PROGRESS',
};

/**
 * System restarts that wait for an operation under way instead of taking its 409: a caller that
 * cannot redo the restart, or that already changed what the restart is to apply (wrote its env,
 * saved its settings). Not the restarts a sync or a sweep makes, which run inside other lifecycle
 * work and would wait on the very command running them. Nor a credential change, such as a Hub
 * access rotate or a Memory connect: that holds the app before it changes anything
 * ({@link AppLifecycleService.withAppHeld}).
 */
export const RESTARTS_THAT_WAIT_FOR_THE_APP: ReadonlySet<SystemLifecycleReason> = new Set(['device-key-refresh', 'restart-after-config-update']);

/** How often a waiting command looks at the app again, besides being woken when its slot empties. */
const OPERATION_WAIT_POLL_MS = 5_000;

/**
 * A start the queue refused because RabbitMQ was still connecting is published again, the delay
 * doubling from QUEUE_RECONNECT_FIRST_DELAY_MS up to QUEUE_RECONNECT_MAX_DELAY_MS, for
 * QUEUE_RECONNECT_WAIT_MS in all. The boot gives a start it refused the same ten minutes (app.service.ts).
 */
const QUEUE_RECONNECT_FIRST_DELAY_MS = 1_000;
const QUEUE_RECONNECT_MAX_DELAY_MS = 15_000;
const QUEUE_RECONNECT_WAIT_MS = 10 * 60_000;

/**
 * The restart a caller of {@link AppLifecycleService.withAppHeld} applies its change with, under the
 * claim it already holds. One restart per hold: the restart takes the claim over, and once it has
 * settled the app is free again.
 */
export interface HeldApp {
  /** Queue the restart; resolves once it is queued, as `restartApp` does. */
  restart(params: { skipPull?: boolean; reason: SystemLifecycleReason }): Promise<{ requestId: string }>;
  /** Restart and resolve with whether the app came back, as `restartAppAndWait` does. */
  restartAndWait(params: { skipPull?: boolean }): Promise<boolean>;
}

type ArchitectureCheck = Awaited<ReturnType<ImageSizeService['verifyAppArchitecture']>>;

/** Whether two compose image lists name the same images. Two unreadable lists count as the same. */
function sameImages(a: string[] | null | undefined, b: string[] | null | undefined): boolean {
  if (!a || !b) {
    return !a && !b;
  }

  const left = new Set(a);
  return left.size === new Set(b).size && b.every((image) => left.has(image));
}

/** The claim `installApp` takes on the app right before it writes anything, for its `finally` to hand back. */
type InstallSlot = { claim: symbol | null };

/**
 * Times the checks an install runs before it registers, for one log line per install call, so a
 * slow one (WhoIs, the bundle download, a registry) shows which it was.
 */
class InstallCheckTimings {
  private readonly startedAt = Date.now();
  private readonly steps: string[] = [];

  async time<T>(step: string, work: Promise<T>): Promise<T> {
    const startedAt = Date.now();
    try {
      return await work;
    } finally {
      this.steps.push(`${step} ${Date.now() - startedAt} ms`);
    }
  }

  summary(): string {
    return `${Date.now() - this.startedAt} ms (${this.steps.join(', ') || 'no checks'})`;
  }
}

function hasUpdateAvailableForInstalledApp(item: {
  app: { version: number | string; ignoredVersion?: number | string | null; ignoredDockerVersion?: string | null; status: string };
  info?: { version?: string | null } | null;
  metadata: { latestVersion?: number | string | null; latestDockerVersion?: string | null };
}): boolean {
  // A second update of an app that is already updating would race the first.
  if (item.app.status === 'updating') {
    return false;
  }

  return hasUpdateAvailable({
    installedCounter: item.app.version,
    latestCounter: item.metadata.latestVersion,
    ignoredCounter: item.app.ignoredVersion,
    ignoredVersion: item.app.ignoredDockerVersion,
    installedVersion: item.info?.version,
    latestVersion: item.metadata.latestDockerVersion,
  });
}

/**
 * The subdomain to check for conflicts when Cloudflare routing requires it to be
 * globally unique on this Hub — canonical, because that is what the check is about.
 *
 * `normalizeSubmittedForm` has already canonicalized the form, so this only trims
 * and decides whether the app is routed at all. It stays a separate step from the
 * repository's own canonicalization so the name in
 * `APP_ERROR_LOCAL_SUBDOMAIN_ALREADY_IN_USE` is the hostname label the operator
 * will actually be served on rather than the spelling they typed (R2-HUBDOMAINS-2).
 */
function uniqueRoutingLocalSubdomain(parsedForm: AppFormForSubdomain): string | undefined {
  const trimmed = parsedForm.localSubdomain?.trim();
  if (!trimmed) return undefined;
  if (parsedForm.exposedLocal || parsedForm.exposureMode === 'cloudflare') {
    return sanitizeAppSubdomain(trimmed) || undefined;
  }
  return undefined;
}

/**
 * Refuses the subdomain Companion Portal gives the Hub itself. An app published on it lands on the
 * Hub's own entry in the Portal, which took the Hub's public address down (CI-Portal#1091).
 *
 * `exposedPort`: a port made with "Expose a port" reaches the Portal's registry under its subdomain on
 * This Machine Only and Private VPN too, so a save through this route is held to it in every mode.
 */
function assertNotHubSubdomain(parsedForm: AppFormForSubdomain, routingSubdomain: string | undefined, exposedPort: boolean): void {
  const subdomain = routingSubdomain ?? (exposedPort ? parsedForm.localSubdomain?.trim() : undefined);
  if (subdomain && isHubReservedSubdomain(subdomain)) {
    throw new TranslatableError('APP_SUBDOMAIN_RESERVED_FOR_HUB', { subdomain: sanitizeAppSubdomain(subdomain) }, HttpStatus.BAD_REQUEST);
  }
}

/**
 * Ignore a custom-domain choice that this app could never be served on.
 *
 * An unmounted picker can still submit its value. The field only renders under
 * Cloudflare exposure, but react-hook-form keeps the value of a field it has
 * unmounted, so a domain picked before the operator switched to Local or Private
 * VPN is still in the payload — and acting on it takes that domain off the app
 * that is actually serving on it (`claimCustomDomainIntent` makes the newest
 * choice exclusive) and parks it on one the bind pass will skip forever, because
 * an app that emits no public identity has no ingress rule for a domain to alias.
 *
 * Exactly {@link canServeOnCustomDomain}, the gate the bind pass itself applies,
 * so the two cannot disagree about which apps a domain may be recorded for.
 *
 * Only a non-empty choice is dropped: `''` says "serve on the platform address",
 * which is valid for any app and is what a caller turning exposure off
 * plainly means. `undefined` is "the caller said nothing", which leaves whatever
 * choice the row already holds alone.
 */
function dropUnservableCustomDomain(parsedForm: ParsedAppForm, exposable: boolean | undefined): void {
  if (parsedForm.customDomain && (!exposable || !canServeOnCustomDomain(parsedForm))) {
    parsedForm.customDomain = undefined;
  }
}

/**
 * The only form an app whose listing says `exposable: false` runs with: This Machine Only.
 *
 * Compose, Traefik and the Portal sync all read the mode before anything else, so clearing the other
 * fields alone leaves a form naming `cloudflare` on a public route, with the login turned off here too.
 * The host port is open because a local form always publishes it (`normalizeSubmittedForm`).
 *
 * Returns whether the form asked for anything else, so the caller can say it was reset.
 */
function keepOnThisMachineOnly(parsedForm: ParsedAppForm): boolean {
  // Not the login: it is on unless switched off (`requiresHubLogin`), and this app has no route to put it on.
  const moved = Boolean(parsedForm.exposed || parsedForm.exposedLocal) || getEffectiveExposureMode(parsedForm) !== 'local';
  parsedForm.exposed = false;
  parsedForm.exposedLocal = false;
  parsedForm.exposureMode = 'local';
  parsedForm.openPort = true;
  parsedForm.enableAuth = undefined;
  parsedForm.domain = undefined;
  parsedForm.publicDomain = undefined;
  return moved;
}

/**
 * Whether an installed app's stored form still names a route its listing says it cannot have.
 *
 * Saving or reinstalling such an app is the Hub's move rather than the operator's. It starts publishing
 * a host port the app never published and the dialog has no port field to answer a refusal with, so
 * these moves skip the host port check. A start moves the app if the port does turn out to be held
 * (`moveMainPortOffConflict`). Refusing would leave the app on the route with its login off.
 */
function storedOnForbiddenRoute(appInfo: { exposable?: boolean }, app: Parameters<typeof servedExposureMode>[0]): boolean {
  return !appInfo.exposable && servedExposureMode(app) !== 'local';
}

/**
 * The submitted form as the Hub will act on it.
 *
 * Local exposure always publishes the host port, and the routing subdomain is
 * stored in the ONE spelling it will be served under.
 *
 * ⚠ THE SUBDOMAIN IS CANONICALIZED ON WRITE (R2-HUBDOMAINS-2), exactly as
 * `port-expose.service.ts` already does for a custom app. Every hostname the Hub
 * composes — the public FQDN, the Traefik `Host()` rule, the slug CI-Cloud stores
 * — runs the value through {@link sanitizeAppSubdomain}, so a row holding
 * anything else disagrees with its own hostname: `My-App` and `my--app` both
 * serve `my-app` while reading as two different apps to the conflict check, to
 * `customDomainServesAnotherApp`, and to the custom-domain delivery pass. Storing
 * what is served is what makes the row and the hostname one fact.
 *
 * Applied here rather than at each write so `installApp`, `updateAppConfig` and
 * `normalizeConfigForCompare` cannot disagree — the last of those matters: a row
 * stored raw before this change must normalize the same way as the form it is
 * compared against, or the first save after the upgrade reads as a config change
 * and restarts the app for a hostname that did not move.
 *
 * A value that sanitizes to nothing becomes absent, which is the same instruction
 * an omitted field carries: fall back to `<appName>-<appStoreSlug>`, which is what
 * the composed hostname did with it anyway.
 */
function normalizeSubmittedForm(parsedForm: ParsedAppForm): ParsedAppForm {
  let normalized = parsedForm;

  if (normalized.localSubdomain !== undefined) {
    normalized = { ...normalized, localSubdomain: sanitizeAppSubdomain(normalized.localSubdomain) || undefined };
  }

  // A form public through the legacy `exposedLocal` flag closes its host port only by saying so. The
  // queue serves one that says nothing on an open port, so the row and the custom-domain gate must too.
  const publicByFlag = !normalized.exposureMode && Boolean(normalized.exposedLocal);
  if (publicByFlag ? normalized.openPort === undefined : getEffectiveExposureMode(normalized) === 'local' && !normalized.openPort) {
    normalized = { ...normalized, openPort: true };
  }

  return normalized;
}

/**
 * Keep the exposure the app runs with when a save says nothing about it.
 *
 * A save and a reinstall replace the stored form whole, so a form naming no mode, an MCP or API call
 * changing one setting, took the app off Public Web or the Private VPN and released its public name.
 * Naming another `exposureMode` is a decision. So is an `exposedLocal` that
 * differs from what the app is. One that repeats it is not: `false` says only "not public", which a
 * Private VPN app already is. Repeating the mode the app is in gives up neither its name nor a closed
 * host port.
 *
 * `submitted` is the form as it came in: `normalizeSubmittedForm` has already opened the host port
 * of any form naming no mode, which would open it here on an app that is not on This Machine Only.
 * `stored` is read as the no-change check reads it, so a value kept here cannot compare as a change.
 */
function keepStoredExposure(parsedForm: ParsedAppForm, submitted: ParsedAppForm, storedConfig: unknown): void {
  const stored = normalizeConfigForCompare((storedConfig ?? {}) as Record<string, unknown>) as Partial<ParsedAppForm>;
  const storedMode = getEffectiveExposureMode(stored);
  // `parsedForm` may be `submitted` itself, so what it named is read before anything is written.
  const namedMode = submitted.exposureMode;
  const moves =
    namedMode === undefined
      ? submitted.exposedLocal !== undefined && submitted.exposedLocal !== (storedMode === 'cloudflare')
      : namedMode !== storedMode;
  if (moves) return;

  if (namedMode === undefined) {
    parsedForm.exposureMode = stored.exposureMode;
    parsedForm.exposedLocal = stored.exposedLocal;
  } else {
    parsedForm.exposedLocal ??= stored.exposedLocal;
  }
  // This Machine Only always publishes the host port. Elsewhere a stored form with no `openPort` stays
  // that way, or the save would read as a change and restart the app.
  const mode = getEffectiveExposureMode(parsedForm);
  parsedForm.openPort = mode === 'local' ? true : (submitted.openPort ?? stored.openPort);
  parsedForm.localSubdomain ??= stored.localSubdomain;
  parsedForm.publicDomain ??= stored.publicDomain;
  // An operator who switched the login off, or opened the app's ports on the network, keeps that
  // through a save that does not mention it.
  parsedForm.enableAuth ??= stored.enableAuth;
  parsedForm.portOnNetwork ??= stored.portOnNetwork;
  parsedForm.publicPaths ??= stored.publicPaths;
}

/**
 * Keep the app on or off the guest dashboard when a save or a reinstall leaves the choice out.
 *
 * The form replaces the stored one whole, so a form without `isVisibleOnGuestDashboard` (an MCP or API
 * call changing one setting) took the app off the guest dashboard. Only a form that names it decides,
 * `false` included. The row is what the guest dashboard shows. A stored form that never had the key
 * and an app that is hidden stay that way, so a save that changes nothing still compares as no change.
 */
function keepGuestVisibility(parsedForm: ParsedAppForm, app: { isVisibleOnGuestDashboard: boolean; config: unknown }): void {
  if (parsedForm.isVisibleOnGuestDashboard !== undefined) return;
  const stored = app.config && typeof app.config === 'object' ? (app.config as Record<string, unknown>) : {};
  if (app.isVisibleOnGuestDashboard || 'isVisibleOnGuestDashboard' in stored) {
    parsedForm.isVisibleOnGuestDashboard = app.isVisibleOnGuestDashboard;
  }
}

/**
 * The row patch a re-install writes, from a parsed install form.
 *
 * `customDomain` must not reach the row under that name. `appFormSchema` is
 * `.passthrough()`, `updateAppById` takes `Partial<NewApp>`, and drizzle's
 * `buildUpdateSet` applies every set key that names a real column — so spreading
 * the form wholesale wrote the picker's choice straight into `app.custom_domain`,
 * the column that carries what Companion Portal confirmed it wired and the one env
 * generation builds `APP_PUBLIC_URL` from. An app told to emit a hostname nobody
 * verified signs OAuth redirects for an address that may resolve nowhere, which
 * is the single invariant the intent/binding split exists to hold.
 *
 * The choice is recorded as an intent instead, and only when the caller actually
 * said something about it: absent leaves an existing choice alone, `''` clears it.
 */
/**
 * The custom-domain columns a form save writes, from the two fields that carry
 * them — the ONE spelling, because four call sites had grown their own.
 *
 * `undefined` says nothing: a caller that omits `customDomain` is not asking for
 * a change and must leave an existing choice alone. A client predating custom
 * domains, or one patching a single setting, must not silently unbind a domain
 * the customer is being served on. `''` is the explicit "serve on the platform
 * hostname again".
 *
 * ⚠ THE CONFIRMATION IS ONLY EVER WRITTEN ALONGSIDE A CHOICE, AND NEVER
 * INHERITED. `customDomainTakeover` authorizes taking a domain off whatever
 * serves it now; an answer with no choice attached is standing permission
 * waiting for a future one, and an answer carried forward from a previous save
 * authorizes a move nobody was shown. Both are the defect the flag exists to
 * prevent, so an absent or unaccompanied `true` is a no.
 *
 * Clearing the choice clears the answer with it, for the same reason.
 */
function customDomainColumns(parsedForm: {
  customDomain?: string;
  customDomainTakeover?: boolean;
}): Partial<{ customDomainIntent: string | null; customDomainTakeover: boolean }> {
  if (parsedForm.customDomain === undefined) {
    return {};
  }

  const intent = parsedForm.customDomain || null;

  return { customDomainIntent: intent, customDomainTakeover: intent !== null && parsedForm.customDomainTakeover === true };
}

/** The host port a stored form names, if it names one. */
function storedFormPort(storedConfig: unknown): number | undefined {
  const port = (storedConfig as { port?: unknown } | null | undefined)?.port;
  return typeof port === 'number' ? port : undefined;
}

function buildInstallRowPatch(parsedForm: ParsedAppForm, storedConfig: unknown): Record<string, unknown> {
  /*
   * BOTH destructured out before the spread. `customDomain` always was — it must
   * never land in `app.custom_domain`, per the note above. `customDomainTakeover`
   * has to be as well, and less obviously: its form field happens to share a name
   * with its column, so the bare spread wrote it straight through and bypassed
   * the rule that an answer is only valid alongside a choice.
   *
   * `customDomainIntent` too, though no client sends it: the form is
   * `.passthrough()`, so one that did would write the intent column directly,
   * past `customDomainColumns` and past the owner/admin gate, which reads only
   * `customDomain` (R2-HUBDOMAINS-1). The bind pass would then wire any parked
   * organization domain to this app with nobody having been asked.
   */
  const {
    customDomain: _customDomain,
    customDomainTakeover: _customDomainTakeover,
    customDomainIntent: _customDomainIntent,
    // A person's answer about the app's MCP key; only `installerMcpAccess` may write it.
    mcpAccess: _mcpAccess,
    ...rowFields
  } = parsedForm;

  /*
   * A form that names no port keeps the one the app is on. The config is replaced whole, and every start
   * rebuilds APP_PORT from it (`lifecycleCommandForm`), so a port the form left out sent the app back to the
   * manifest's while the row still named the port it had. A port is set by a move or by a save that names one.
   */
  const config = toStoredConfig(parsedForm);
  const storedPort = storedFormPort(storedConfig);
  if (parsedForm.port === undefined && storedPort !== undefined) {
    config.port = storedPort;
  }

  return {
    config,
    ...rowFields,
    // What compose runs the form as, as a first install and a save record it. A form naming no mode has
    // no `exposureMode` to spread, which left the row on whatever mode the app had before. A form naming
    // no `openPort` has none either, and the queue serves it on an open port.
    exposureMode: getEffectiveExposureMode(parsedForm),
    openPort: servedOpenPort(parsedForm),
    ...customDomainColumns(parsedForm),
  };
}

/**
 * The install form as it is stored in `app.config` — without the custom-domain
 * choice.
 *
 * The choice has one home: the row. `custom_domain_intent` is
 * cleared by the Hub itself — when the organization disconnects the domain, or
 * when another app claims it — while `config` is a snapshot of whatever was last
 * saved. A second copy there gives the two different answers, and every path that
 * replays the snapshot resurrects a choice that had already been given up: a
 * version bump re-submits `app.config` verbatim, which would rewrite this app's
 * intent and strip the domain off whichever app legitimately holds it now. It
 * would also make re-picking a domain the Hub had cleared compare equal to the
 * snapshot and be discarded as "no change". The frontend already seeds its picker
 * from the row rather than from here, for exactly this reason.
 */
/**
 * The automatic-restart setting as a row patch, or nothing.
 *
 * OMITTED MEANS KEEP, like the custom-domain columns: the device-restore form and
 * any caller that patches one setting send no value, and reading that as `false`
 * would quietly turn off a choice somebody made.
 */
/**
 * The installer's answer to the app's request for the Hub's MCP tools, as a row patch, or nothing.
 *
 * Only a person's answer counts: the route checked that they may give it (`AppLifecycleController
 * .installApp`). A key that installs an app gives none, even `none`, so a later grant is a person's
 * call. Omitted means keep, as for the other row settings, so a reinstall without one keeps the answer.
 */
function installerMcpAccess(actor: LifecycleActor, parsedForm: ParsedAppForm): { mcpAccess?: McpAccessChoice } {
  if ((actor.kind !== 'operator' && actor.kind !== 'exempt') || parsedForm.mcpAccess === undefined) {
    return {};
  }
  return { mcpAccess: parsedForm.mcpAccess };
}

function autoRestartColumn(parsedForm: ParsedAppForm): { autoRestartOnDomainChange?: boolean } {
  return parsedForm.autoRestartOnDomainChange === undefined ? {} : { autoRestartOnDomainChange: parsedForm.autoRestartOnDomainChange };
}

function toStoredConfig(parsedForm: ParsedAppForm): Record<string, unknown> {
  const stored: Record<string, unknown> = { ...parsedForm };
  delete stored.customDomain;
  /*
   * ⚠ AND THE CONFIRMATION WITH IT, FOR A SHARPER REASON THAN THE CHOICE.
   *
   * `config` is the form snapshot as it was last saved, and the settings dialog
   * seeds itself from it. `customDomainTakeover` authorizes ONE move — the bind
   * pass spends it on use — so a copy surviving in the snapshot re-supplies
   * `true` on every later save, silently restoring it to the column after it was
   * spent. That turns a one-time answer into standing permission and hands back
   * exactly the defect the flag exists to fix: an operator re-pointing the domain
   * in the portal is overruled on the Hub's next sync (CI-Engineering#208,
   * defect 3), by an answer given to a different question weeks earlier.
   *
   * The row is the only place it may live. `app.dto.ts` exposes it so the dialog
   * can seed an IN-FLIGHT confirmation from there instead.
   */
  delete stored.customDomainTakeover;
  /*
   * A setting ABOUT the app, not part of its configuration: it changes nothing in
   * the env or compose file. Left in the snapshot, flipping it would compare as a
   * config change and restart the app — the one thing a person turning automatic
   * restarts OFF is trying to avoid. It lives on the row, read by the sync.
   */
  delete stored.autoRestartOnDomainChange;
  /*
   * ⚠ AND THE MCP ANSWER, WHICH MUST NEVER BE REPLAYED. It lives on `app.mcp_access`, written by a
   * person. A copy in the snapshot would be re-submitted by every version bump, and the snapshot is
   * what the app's own key may rewrite.
   */
  delete stored.mcpAccess;
  /*
   * ⚠ AND THE EXPECTED VALUE, FOR THE SAME REASON ONE STEP FURTHER ON.
   *
   * `customDomainExpected` asserts what the app was being served on at the moment
   * a dialog was drawn. Stored in the snapshot it becomes the assertion of a
   * dialog nobody has looked at since — and a version bump, which re-submits
   * `app.config` verbatim, would replay it against a row that has moved on. An
   * assertion about a moment cannot survive the moment (R2-HUBDOMAINS-3).
   */
  delete stored.customDomainExpected;

  return stored;
}

/** Apply the same schema defaults/normalization used on save so unchanged configs compare equal. */
/**
 * A failed command's reason as its event says it. The `app` topic reaches every signed-in session
 * whatever it may read. A container's log takes `SETTINGS_READ_ACTION`. So when the reason quotes a
 * log the event names the service and the exit code. The app page reads the rest off
 * `GET /api/apps/:urn`, which asks.
 */
function failureForEveryone(result: { message?: string; errorDetail?: string; serviceFailure?: AppServiceFailure }) {
  if (!result.serviceFailure) {
    return { error: result.message, errorDetail: result.errorDetail };
  }
  const { logLine: _logLine, ...serviceFailure } = result.serviceFailure;
  return { error: describeAppServiceFailure(serviceFailure), serviceFailure };
}

function normalizeConfigForCompare(raw: Record<string, unknown>): Record<string, unknown> {
  const parsed = appFormSchema.safeParse(raw);
  if (!parsed.success) {
    return toStoredConfig(raw as ParsedAppForm);
  }
  // Through `toStoredConfig` so a row written before the choice moved to its own
  // column does not read as a diff on the first save after the upgrade.
  return toStoredConfig(normalizeSubmittedForm(parsed.data));
}

@Injectable()
export class AppLifecycleService implements OnApplicationBootstrap, OnModuleDestroy {
  private static readonly TAILSCALE_READINESS_POLL_MS = 45_000;

  /**
   * How often exposure is re-synced with CI-Cloud on an idle Hub.
   *
   * Bounds how long a custom domain connected in the Portal can be live while the
   * app is still presenting its platform hostname. Five minutes keeps that window
   * short enough that a customer watching their new domain come up sees it settle,
   * at the cost of one sync request the Hub already issues on every app start.
   */
  private static readonly EXPOSURE_SYNC_POLL_MS = 5 * 60_000;

  private tailscaleReadinessInterval: ReturnType<typeof setInterval> | null = null;
  private exposureSyncInterval: ReturnType<typeof setInterval> | null = null;
  private periodicExposureSyncInFlight = false;
  private tailscaleReadinessInitialized = false;
  private lastTailscaleConnected = false;
  private lastTailscaleHttpsAvailable = false;

  /**
   * How long the publisher of an app event waits for its reply. Read once, at boot, as `QueueModule`
   * reads it for the queue's RPC client: a later change to the events timeout in Settings does not
   * reach that client, so a deadline read from the live setting could outlast the real wait.
   */
  private readonly appEventsReplyTimeoutMs: number;

  constructor(
    private readonly logger: LoggerService,
    private readonly appEventsQueue: AppEventsQueue,
    private readonly commandFactory: AppLifecycleCommandFactory,
    private readonly appRepository: AppsRepository,
    private readonly config: ConfigurationService,
    private readonly marketplaceService: MarketplaceService,
    private readonly imageSizeService: ImageSizeService,
    private readonly appsService: AppsService,
    private readonly appRuntimeMonitor: AppRuntimeMonitorService,
    private readonly appFilesManager: AppFilesManager,
    private readonly dockerService: DockerService,
    private readonly sseService: SSEService,
    private readonly backupManager: BackupManager,
    private readonly exposureSyncService: ExposureSyncService,
    private readonly repoHelpers: ReposHelpers,
    private readonly appStoreService: AppStoreService,
    private readonly moduleRef: ModuleRef,
    @Inject(APP_ASYNC_MUTEX) private mutex: AsyncMutex,
    private readonly installPipelineTracker: InstallPipelineTracker,
    private readonly operationRegistry: AppOperationRegistry,
    private readonly appStatusSync: AppStatusSyncService,
    @Optional() private readonly appIntentSyncService?: AppIntentSyncService,
    @Optional() private readonly agentNotifyService?: AgentNotifyService,
    @Optional() private readonly errorReportingService?: ErrorReportingService,
    @Optional() private readonly lifecycleJobService?: LifecycleJobService,
  ) {
    this.appEventsReplyTimeoutMs = appEventsQueueTimeoutMs(this.config.get('userSettings')?.eventsTimeout);
    this.logger.debug('Subscribing to app events...');
    this.appEventsQueue.onEvent((data, reply, meta) => this.invokeCommand(data, reply, meta));
  }

  /**
   * Recreates each app `ensureHubOnAppNetworks` took off a shared Hub network, by queueing a restart
   * for it. A restart that cannot be queued is logged and the next app goes on.
   *
   * Only an app whose row says `running` is recreated. Its containers are listed stopped or not, and a
   * restart is `down` then `up`, so recreating every one of them started each app the operator had
   * stopped on the first boot after the upgrade. A stopped app is composed onto its own network at its
   * next start anyway.
   */
  private async recreateAppsMovedOffSharedNetworks(appUrns: AppUrn[]): Promise<void> {
    for (const appUrn of appUrns) {
      try {
        const status = (await this.appRepository.getAppByUrn(appUrn))?.status;
        if (status !== 'running') {
          this.logger.info(`Not recreating ${appUrn} onto its own network now: it is ${status ?? 'not installed'}; its next start does it`);
          continue;
        }
        this.logger.info(`Recreating ${appUrn} onto its own network: it was on a network every app shared`);
        await this.restartApp({ appUrn, skipPull: true, actor: { kind: 'system', reason: 'app-network-isolation' } });
      } catch (error) {
        this.logger.warn(
          `Could not recreate ${appUrn} onto its own network: ${error instanceof Error ? error.message : String(error)}. Restart it to route to it again.`,
        );
      }
    }
  }

  async onApplicationBootstrap() {
    void this.recoverStuckInstallsOnStartup();

    // Recreating this container drops the app-network attachments `compose up` added. Put them
    // back before apps call inference, or an off-network service cannot resolve `ci-hub`. An app still
    // on a shared Hub network from before apps had networks of their own is taken off it there, and is
    // recreated here so its labels, Memory URL and trusted Traefik hop match its own network.
    const appNetworksRejoined = Promise.resolve().then(() => this.dockerService.ensureHubOnAppNetworks());
    void appNetworksRejoined
      .then((moved) => this.recreateAppsMovedOffSharedNetworks(moved ?? []))
      .catch((error: unknown) => {
        this.logger.error(`Failed to reattach the Hub to app networks: ${error instanceof Error ? error.message : String(error)}`);
      });

    // Docker does not retry a container that failed to start when the daemon did, and Traefik fails
    // then whenever the Hub's data folder mounts after Docker (an encrypted home or drive): the Hub
    // comes up and every app hostname stays dead. Start it once its app networks are right (a stopped
    // Traefik is joined to them too), and put it on the edge network cloudflared reaches it on.
    void appNetworksRejoined
      .catch(() => undefined)
      .then(() => this.dockerService.ensureTraefikRunning())
      .then(async (result) => {
        if (result === 'started') {
          await this.dockerService.ensureTraefikOnEdgeNetwork();
        }
      })
      .catch((error: unknown) => {
        this.logger.error(`Failed to start Traefik: ${error instanceof Error ? error.message : String(error)}`);
      });

    this.logger.info('Triggering initial Cloudflare sync in 5s...');
    setTimeout(() => {
      this.syncExposure().catch((e) => this.logger.error(`Startup sync failed: ${e.message}`));
    }, 5000);

    // Regenerate Traefik file-based config on startup to sync existing running apps
    // TODO(#244): revisit on next Traefik upgrade
    // This is a workaround for Traefik Docker provider API version incompatibility
    this.logger.info('Regenerating Traefik file-based configuration on startup...');
    setTimeout(async () => {
      try {
        const { TraefikConfigService } = await import('../docker/traefik-config.service');
        // Use moduleRef to get the service (lazily to avoid circular dependency)
        const traefikConfigService = this.moduleRef.get(TraefikConfigService, { strict: false });
        if (traefikConfigService) {
          await traefikConfigService.generateTraefikConfig();
          this.logger.info('Traefik file-based configuration regenerated on startup');
        }
      } catch (e) {
        this.logger.error(`Failed to regenerate Traefik config on startup: ${e instanceof Error ? e.message : String(e)}`);
      }
    }, 10000); // Wait 10s for all services to be ready

    // Once per version bump, check which AI apps still hold an inference env this Hub would not hand out.
    setTimeout(() => {
      void this.syncInferenceAppsAfterHubUpgrade();
    }, 20_000);

    this.startTailscaleReadinessWatcher();
    this.startPeriodicExposureSync();
  }

  /**
   * The start after an update (`restartRunningApps`) has already written every running app's env anew and
   * recreated what changed. Left over are an AI app that was started before its engine or a pool peer had
   * answered, and one that fetches `bootstrap.env` when it starts. The inference refresh restarts those
   * whose env is stale and leaves the others running: a restart makes an app's containers anew.
   */
  private async syncInferenceAppsAfterHubUpgrade(): Promise<void> {
    const prefs = this.config.getInferencePreferences();
    if (!prefs.preferredBackend) {
      return;
    }

    const hubVersion = this.config.get('version');
    const syncPath = path.join(DATA_DIR, 'state', 'inference-apps-synced-version');
    let lastSynced = '';
    try {
      lastSynced = (await fs.readFile(syncPath, 'utf8')).trim();
    } catch {
      // first boot or missing marker — treat as unsynced
    }

    if (lastSynced === hubVersion) {
      return;
    }

    this.logger.info(`[InferenceSync] Hub version ${hubVersion} (was ${lastSynced || 'none'}) — checking the inference env of running AI apps`);
    // Through the token: the refresh service injects this one.
    this.moduleRef
      .get<InferenceEnvRefresher>(INFERENCE_ENV_REFRESHER, { strict: false })
      .requestRefresh(`Hub version ${hubVersion}`, { automatic: true });

    try {
      await fs.mkdir(path.dirname(syncPath), { recursive: true });
      await fs.writeFile(syncPath, hubVersion, 'utf8');
    } catch (err) {
      this.logger.warn(`[InferenceSync] Failed to persist inference env sync marker: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  onModuleDestroy() {
    if (this.tailscaleReadinessInterval) {
      clearInterval(this.tailscaleReadinessInterval);
      this.tailscaleReadinessInterval = null;
    }
    if (this.exposureSyncInterval) {
      clearInterval(this.exposureSyncInterval);
      this.exposureSyncInterval = null;
    }
  }

  /**
   * Re-syncs exposure on a timer so state that only ever changes in CI-Cloud
   * reaches the Hub without an operator-initiated event.
   *
   * A custom domain is connected and disconnected from the Portal, and CI-Cloud
   * wires the tunnel at bind time, so traffic reaches the app straight away. The
   * Hub learns of it only from `customDomains` on a sync response — and every
   * sync was edge-triggered: boot, an app's routing change, or a manual repair.
   * A Hub that is simply sitting there serving never asked again, so a newly
   * connected domain reached the app while the app kept emitting its platform
   * hostname in every redirect, and `docker restart ci-hub` was the only cure
   * (CI-Hub#1209). The registration-validation timer next door does not help:
   * it is hourly and checks in against a different endpoint that carries no
   * exposure state.
   *
   * This is the same pass every other trigger runs, so it is idempotent, and it
   * is inert when there is nothing to talk to — `triggerCloudflareSync` returns
   * early, at debug level, for an unregistered device and during a restore.
   */
  private startPeriodicExposureSync() {
    // Never leak a previous timer if this is ever reached twice.
    if (this.exposureSyncInterval) {
      clearInterval(this.exposureSyncInterval);
    }

    this.exposureSyncInterval = setInterval(() => {
      /*
       * Portal requests retry with backoff, so one pass can outlive the interval
       * on a slow link. Overlapping passes would duplicate every DNS write and
       * let two custom-domain reconciliations race for the same row.
       *
       * The second condition covers the passes this flag cannot see: the startup
       * sync, a settings save, a port-expose change, availability remediation and
       * `cihub public-web repair` all enter the same reconcile without going
       * through this timer. Only the background poll ever yields — a
       * user-initiated sync is never skipped.
       */
      if (this.periodicExposureSyncInFlight || this.exposureSyncService.isCloudflareSyncInFlight()) {
        this.logger.debug('[Cloudflare] Skipping periodic exposure sync: another pass is still running');
        return;
      }

      this.periodicExposureSyncInFlight = true;
      void this.syncExposure()
        .catch((e) => this.logger.error(`Periodic exposure sync failed: ${e instanceof Error ? e.message : String(e)}`))
        .finally(() => {
          this.periodicExposureSyncInFlight = false;
        });
    }, AppLifecycleService.EXPOSURE_SYNC_POLL_MS);
  }

  private startTailscaleReadinessWatcher() {
    this.tailscaleReadinessInterval = setInterval(() => {
      void this.checkTailscaleReadinessTransition();
    }, AppLifecycleService.TAILSCALE_READINESS_POLL_MS);
  }

  /**
   * Re-publish Private VPN apps when Tailscale connects or HTTPS/Serve becomes
   * available on the tailnet (e.g. after admin enables certificates in the console).
   */
  private async checkTailscaleReadinessTransition() {
    const tailscaleService = this.moduleRef.get(TailscaleService, { strict: false });
    if (!tailscaleService) {
      return;
    }

    const status = await tailscaleService.getStatus().catch(() => null);
    if (!status) {
      return;
    }

    const connected = status.connected;
    const httpsAvailable = status.httpsAvailable;

    if (!this.tailscaleReadinessInitialized) {
      this.tailscaleReadinessInitialized = true;
      this.lastTailscaleConnected = connected;
      this.lastTailscaleHttpsAvailable = httpsAvailable;
      return;
    }

    const becameConnected = !this.lastTailscaleConnected && connected;
    const becameHttpsReady = !this.lastTailscaleHttpsAvailable && httpsAvailable;
    this.lastTailscaleConnected = connected;
    this.lastTailscaleHttpsAvailable = httpsAvailable;

    if (connected && (becameConnected || becameHttpsReady)) {
      this.logger.info('[Tailscale] Readiness changed — re-syncing Private VPN exposure');
      await this.syncTailscaleExposurePublic();
    }
  }

  private async emitInstallQueueUpdate() {
    const queue = await this.appsService.getInstallQueueState();
    this.sseService.emit('app', { event: 'install_queue', active: queue.active, queued: queue.queued });
  }

  /**
   * Last-resort handler for the fire-and-forget app command completion
   * callbacks. These run detached from any request, so an unhandled rejection
   * inside one (e.g. a failed status write) would otherwise crash the whole
   * process. Logging here keeps the Hub alive and degrades gracefully.
   */
  private logLifecycleHandlerError(command: string, appUrn: string, err: unknown) {
    this.logger.error(
      `[lifecycle] Unhandled error in '${command}' completion handler for ${appUrn}: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`,
    );
  }

  /** Fire-and-forget follow-up lifecycle action with a local rejection handler. */
  private fireAndForgetLifecycle(command: string, appUrn: AppUrn, action: () => Promise<unknown>) {
    void action().catch((err) => this.logLifecycleHandlerError(command, appUrn, err));
  }

  /**
   * Tells CI-Server what a newly installed app can do. The worker does it: it ends the install itself, so the
   * publisher, which used to, finds nothing left to complete and never did it (CI-Hub#2376).
   */
  private async registerIntentsOfInstalled(appUrn: AppUrn): Promise<void> {
    const info = this.appIntentSyncService && (await this.appFilesManager.getInstalledAppInfo(appUrn));
    if (info) {
      await this.appIntentSyncService?.registerAppIntents(appUrn, info);
    }
  }

  /** Answers a command that will not run because its app was already settled. A failed reply is only logged. */
  private async endSettledCommand(
    data: z.infer<typeof appEventSchema>,
    job: LifecycleJob | null,
    reply: (response: z.output<typeof appEventResultSchema>) => Promise<void>,
    message: string,
  ) {
    if (job) {
      await this.lifecycleJobService?.cancelJob(job.id, message).catch(() => null);
    }
    try {
      await reply({ success: false, cancelled: true, message });
    } catch (err) {
      this.logger.warn(
        `[lifecycle] could not reply to the settled '${data.command}' for ${data.appUrn}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  async invokeCommand(
    data: z.infer<typeof appEventSchema>,
    reply: (response: z.output<typeof appEventResultSchema>) => Promise<void>,
    meta: QueueMessageMeta = {},
  ) {
    // The publisher waits for the reply from the send, so the app's entry holds the app for the queue's timeout from
    // there (`operationLiveSince`). Recorded before the locks below: an install can wait long for the install lock, and
    // its entry must not lapse meanwhile. A no-op when the entry belongs to another request.
    if (meta.sentAt !== undefined) {
      this.operationRegistry.markSent(data.appUrn, data.requestId, meta.sentAt);
    }

    // This consumer registers before bootstrap has loaded the app stores, so a redelivered command waits for them.
    await this.marketplaceService.whenInitialized();

    // Serialize installs so a second "Install" cannot compete with an in-progress image pull.
    let releasePipeline: (() => void) | undefined;
    const isInstall = data.command === 'install';
    if (isInstall) {
      releasePipeline = await this.mutex.acquire(INSTALL_PIPELINE_MUTEX_KEY);
      this.installPipelineTracker.setActive(data.appUrn);
      void this.emitInstallQueueUpdate();
    }

    const release = await this.mutex.acquire(data.appUrn);
    // What the command left for after its reply (an update's old snapshot), started in `finally`.
    let afterReply: (() => Promise<void>) | undefined;

    let job: LifecycleJob | null = null;
    if (this.lifecycleJobService) {
      job = await this.lifecycleJobService
        .createJob({
          appUrn: data.appUrn,
          operation: data.command,
          status: 'running',
          metadata: { requestId: data.requestId },
        })
        .catch((err) => {
          this.logger.warn(`Failed to create lifecycle job for ${data.command} on ${data.appUrn}: ${err}`);
          return null;
        });
    }

    try {
      // A queued install whose cancel `cancelOperation` already carried out (row deleted,
      // install_cancelled sent). Its entry is gone, or belongs to a newer install of the app. Checked
      // here, with no await before the entry lookup and `markPhase` below, so a cancel cannot settle
      // it between the two. A failed reply must not reach the catch below: that path reads the app's
      // row by URN, which may now belong to the newer install, and would fail it.
      if (this.operationRegistry.takeSettledBeforeStart(data.requestId)) {
        this.logger.info(`[lifecycle] '${data.command}' for ${data.appUrn} was cancelled while queued and is already settled; skipping it`);
        await this.endSettledCommand(data, job, reply, 'Operation cancelled before it started');
        return;
      }

      // Only treat the registry entry as ours when its requestId matches this message. A stale queued
      // message dequeued after a newer op replaced the entry must NOT wire the newer op's AbortSignal
      // into this command or mutate the newer entry's phase.
      const registered = this.operationRegistry.get(data.appUrn);
      let entry = registered && registered.requestId === data.requestId ? registered : undefined;

      // An install redelivered across a restart has no entry. Startup recovery fails every install it
      // does not see running, which includes one still waiting its turn or delivered late. Running that
      // one would install an app its page already shows as failed (#2286). A retry puts the row back to
      // `installing` under its own request, so the row alone cannot tell the old message from the retry.
      if (isInstall && !entry) {
        const row = await this.appRepository.getAppByUrn(data.appUrn);
        // Read after the row: a retry can register during that read.
        const newer = this.operationRegistry.get(data.appUrn);
        if (newer || row?.status !== 'installing') {
          const why = newer ? `request ${newer.requestId} holds the app` : `row is ${row?.status ?? 'gone'}`;
          this.logger.info(`[lifecycle] redelivered install of ${data.appUrn} is no longer wanted (${why}); skipping it`);
          await this.endSettledCommand(data, job, reply, 'Install already ended before it could resume');
          return;
        }
        // Registered as a dispatched install is, so Cancel reaches it and other commands wait for it.
        this.registerDispatchedCommand(data.appUrn, data.requestId, 'install', { takesOverClaim: false });
        entry = this.operationRegistry.get(data.appUrn);
      }

      // Tier-A: the op was cancelled while queued (before this worker dequeued it). Skip execution
      // entirely and finalize the cancellation. No compose/pull ran, so there is nothing to compensate.
      if (entry && (entry.cancelRequestedWhileQueued || entry.abortController.signal.aborted)) {
        this.logger.info(`[lifecycle] '${data.command}' for ${data.appUrn} was cancelled while queued; skipping execution`);
        if (job) {
          await this.lifecycleJobService?.cancelJob(job.id, 'Operation cancelled before it started').catch(() => null);
        }
        await this.handleCancelledResult(
          data.command,
          data.appUrn,
          {
            success: false,
            cancelled: true,
            message: 'Operation cancelled before it started',
          },
          data,
        );
        await reply({ success: false, cancelled: true, rolledBack: true, message: 'Operation cancelled before it started' });
        this.operationRegistry.clear(data.appUrn, data.requestId);
        return;
      }

      // Build the cancellation context from our own registry entry so the cancel endpoint's abort()
      // reaches the running command and its docker spawns/pulls. Phase updates are requestId-gated.
      if (entry) {
        this.operationRegistry.markPhase(data.appUrn, 'preparing', data.requestId);
      }
      const ctx: CommandExecutionContext | undefined = entry
        ? {
            signal: entry.abortController.signal,
            setPhase: (phase) => this.operationRegistry.markPhase(data.appUrn, phase, data.requestId),
            jobId: job?.id,
            updateProgress: async (percent: number) => {
              if (job) {
                await this.lifecycleJobService?.updateProgress(job.id, percent).catch(() => null);
              }
            },
            // The publisher's wait for the reply began when the message was sent. The Hub holds a command until a
            // worker is free (`Queue.publish`), so that can be long after the entry was registered. On a queue that
            // does not sign, the registration stands in for it.
            deadline: AppCommandDeadline.untilReply(meta.sentAt ?? entry.createdAt, this.appEventsReplyTimeoutMs),
          }
        : undefined;

      const command = this.commandFactory.createCommand(data);
      afterReply = command.afterReply?.bind(command);
      // Only pass the context when there is one, so commands without cancellation see the original 2-arg call.
      const result = (await (ctx ? command.execute(data.appUrn, data.form, ctx) : command.execute(data.appUrn, data.form))) as z.output<
        typeof appEventResultSchema
      >;

      // Finalize the outcome worker-side so it does not depend on the RPC reply being delivered (the
      // publisher may have already timed out). Success is finalized inside the command
      // (markInstallSucceeded); here we cover cancellation and — crucially — failure, so an install
      // that fails AFTER its RPC timed out still reaches 'install_failed' instead of being stranded
      // in 'installing'.
      if (result.cancelled) {
        if (job) {
          await this.lifecycleJobService?.cancelJob(job.id, result.message || 'Operation was cancelled').catch(() => null);
        }
        await this.handleCancelledResult(data.command, data.appUrn, result, data);
        this.operationRegistry.clear(data.appUrn, data.requestId);
      } else if (result.success) {
        if (job) {
          await this.lifecycleJobService?.completeJob(job.id).catch(() => null);
        }
        // Install success is finalized worker-side (markInstallSucceeded); the publisher-side
        // handler only performs optional follow-up work. Cleared before the sync below: the app is
        // `running` already, and an entry left over the Portal round trips refused every command
        // sent to it as "already being installed", the sync's own custom-domain restart included.
        if (isInstall) {
          this.operationRegistry.clear(data.appUrn, data.requestId);
          this.fireAndForgetLifecycle('register-intents', data.appUrn, () => this.registerIntentsOfInstalled(data.appUrn));
        }
        if (data.command === 'uninstall') {
          await this.finishUninstallNobodyWaitsFor(data.appUrn, data.deleteAllData, result);
        }
        this.logger.debug('Command executed successfully, triggering Cloudflare sync...');
        // Trigger sync to ensure cloud state matches local state (exposed apps)
        await this.syncExposure();
      } else {
        if (job) {
          // What the app page shows after a reload, when the event that carried it is gone (see `AppsReadService.lastFailure`).
          const failure = {
            errorCode: result.errorCode,
            errorDetail: result.errorDetail,
            settingsPath: result.settingsPath,
            serviceFailure: result.serviceFailure,
          };
          await this.lifecycleJobService?.failJob(job.id, result.message || 'Operation failed', { failure }).catch(() => null);
        }
        await this.handleFailedResult(data.command, data.appUrn, result);
        if (isInstall) {
          this.operationRegistry.clear(data.appUrn, data.requestId);
        }
      }

      await reply(result);
    } catch (err) {
      if (job) {
        await this.lifecycleJobService?.failJob(job.id, err instanceof Error ? err : String(err)).catch(() => null);
      }
      this.logger.error('Error invoking command:', err);
      const failure = toAppCommandFailureResult(err);
      if (isInstall) {
        await this.handleFailedResult(data.command, data.appUrn, failure);
        this.operationRegistry.clear(data.appUrn, data.requestId);
      }
      await reply(failure);
    } finally {
      // Do not clear the operation registry here. The publisher-side completion handler
      // claims the entry via settleCommandOutcome/claimCompletion once the RPC reply is
      // delivered; clearing worker-side first would race that claim and strand apps in
      // transitional statuses (e.g. update -> start-after-update). Superseded handlers
      // still lose the claim when a newer op replaced the registry entry.
      release();
      // Tidying up the command left for after its reply: not awaited, so it neither delays the reply
      // nor holds the app's lock. Started here rather than after the reply, so a reply that failed
      // does not leave it undone.
      if (afterReply) {
        void afterReply().catch((err: unknown) =>
          this.logger.warn(`Tidying up after '${data.command}' for ${data.appUrn} failed: ${err instanceof Error ? err.message : String(err)}`),
        );
      }
      if (isInstall || data.command === 'update') {
        // Whatever the install's or update's last event was, a new tab must not be told it is still
        // installing or updating. An update can end with no event for the app: a superseded
        // completion, or a cancel whose row had already left `updating`.
        this.sseService.forgetInstallProgress(data.appUrn);
      }
      if (isInstall) {
        this.installPipelineTracker.setActive(null);
        releasePipeline?.();
        void this.emitInstallQueueUpdate();
      }
    }
  }

  /**
   * Single authoritative finalization point for a cancelled operation. Runs worker-side from
   * {@link invokeCommand}. For `install` it removes the partially-created app record and emits an
   * `install_cancelled` SSE event so the UI returns to the not-installed (store) state. Other
   * commands are wired in later phases; until then this is a safe no-op for them.
   */
  private async handleCancelledResult(
    command: OperationCommand | string,
    appUrn: AppUrn,
    result: z.output<typeof appEventResultSchema>,
    message?: z.output<typeof appEventSchema>,
  ) {
    if (command === 'update') {
      await this.finalizeCancelledUpdate(appUrn, result, message?.command === 'update' ? message : undefined);
      return;
    }

    if (command === 'install') {
      const app = await this.appRepository.getAppByUrn(appUrn).catch(() => null);
      if (app) {
        try {
          await this.appRepository.deleteAppById(app.id);
        } catch (e) {
          this.logger.error(`Failed to delete cancelled install record for ${appUrn}: ${e instanceof Error ? e.message : String(e)}`);
        }
      }
      this.logger.info(`[lifecycle] install of ${appUrn} cancelled${result.message ? `: ${result.message}` : ''}`);
      // Use 'missing' (not 'uninstalled') to match uninstall_success — both delete the app record.
      this.sseService.emit('app', {
        event: 'install_cancelled',
        appUrn,
        appStatus: 'missing',
        warningCode: result.warningCode,
        warningDetail: result.warningDetail,
      });
      void this.emitInstallQueueUpdate();
      return;
    }

    if (message?.command === 'start' || message?.command === 'restart') {
      await this.finalizeCancelledStart(appUrn, message.command, message.statusBefore);
      return;
    }

    // Other commands report a cancelled-status resting state in later phases; nothing to do yet.
    this.logger.info(`[lifecycle] '${command}' for ${appUrn} cancelled (no finalization wired yet)`);
  }

  /**
   * Settle a cancelled start or restart worker-side, as a cancelled update is. Such a command can only be cancelled
   * before it touches a container, so the app is as it was and goes back to the status it had.
   */
  private async finalizeCancelledStart(appUrn: AppUrn, command: 'start' | 'restart', statusBefore: string | undefined) {
    const app = await this.appRepository.getAppByUrn(appUrn).catch(() => null);
    const status = this.statusAfterFailedCommand(undefined, (statusBefore as AppStatus | undefined) ?? 'stopped', 'stopped', true);
    if (!app || !(await this.appRepository.updateAppByIdIfStatus(app.id, command === 'start' ? 'starting' : 'restarting', { status }))) {
      return;
    }
    this.logger.info(`[lifecycle] ${command} of ${appUrn} cancelled; the app is ${status}`);
    this.sseService.emit('app', { event: `${command}_cancelled`, appUrn, appStatus: status });
  }

  /**
   * Settle a cancelled update worker-side, as a cancelled install is. The publisher's handler cannot:
   * its claim on the operation is gone once the worker clears it, so the app would stay `updating`. The command reports where the app landed (`cancelledStatus`); a cancel that arrived
   * while the update was still queued changed nothing, so the app is back as it was.
   */
  private async finalizeCancelledUpdate(
    appUrn: AppUrn,
    result: z.output<typeof appEventResultSchema>,
    message: Extract<z.output<typeof appEventSchema>, { command: 'update' }> | undefined,
  ) {
    const app = await this.appRepository.getAppByUrn(appUrn).catch(() => null);
    if (!app) {
      return;
    }

    // Where a failed update leaves the app (see `updateApp`): back to the status it had when the
    // previous version is back, or when nothing had changed yet (a cancel while it was queued), and
    // stopped when the previous version could not be put back after running.
    const wasRunning = message?.wasRunning ?? true;
    const before = (message?.statusBeforeUpdate as AppStatus | undefined) ?? (wasRunning ? 'running' : 'stopped');
    const status: AppStatus =
      result.rolledBack === false ? await this.appStatusSync.statusAfterFailure(appUrn, wasRunning ? 'stopped' : before) : before;
    if (!(await this.appRepository.updateAppByIdIfStatus(app.id, 'updating', { status }))) {
      return;
    }

    this.logger.info(`[lifecycle] update of ${appUrn} cancelled; the app is ${status}${result.message ? `: ${result.message}` : ''}`);
    if (result.rolledBack === false) {
      // The previous version could not be put back: the person has to see that as the failure it is.
      this.sseService.emit('app', { event: 'update_error', appUrn, appStatus: status, error: result.message, rolledBack: false });
      this.agentNotifyService?.notify('update_error', { appUrn, rolledBack: false }, 'high');
      // Reported as a failed update's rollback is: the command skipped its own report for a cancel.
      this.reportAppFailure(
        appUrn,
        'update',
        result.message || 'The cancelled update could not be rolled back',
        result.errorCode,
        result.serviceFailure,
      );
      return;
    }
    this.sseService.emit('app', { event: 'update_cancelled', appUrn, appStatus: status });
    this.agentNotifyService?.notify('update_cancelled', { appUrn }, 'info');
  }

  /**
   * Worker-side finalization for a FAILED operation. The install completion handler keeps the app in
   * 'installing' across an RPC timeout (image pulls can outlast the RPC) and trusts the worker to
   * finish — but the worker must then write the terminal status itself, otherwise a failure after the
   * timeout strands the app in 'installing' forever. Wired for `install` (the op with that
   * keep-installing-on-timeout behaviour); a no-op for other commands, which are finalized by their
   * own completion handlers. Idempotent via the status guard in {@link finalizeFailedInstall}.
   */
  private async handleFailedResult(command: OperationCommand | string, appUrn: AppUrn, result: z.output<typeof appEventResultSchema>) {
    if (command !== 'install') {
      return;
    }
    const app = await this.appRepository.getAppByUrn(appUrn).catch(() => null);
    // Worker path: invokeCommand's finally emits the install-queue update AFTER clearing the pipeline
    // tracker, so suppress it here to avoid a duplicate (and stale, pre-clear) install_queue event.
    await this.finalizeFailedInstall(app, appUrn, result, { emitQueueUpdate: false });
  }

  /** Mark orphaned `installing` rows as `install_failed` after a process restart. */
  async recoverStuckInstallsOnStartup(): Promise<number> {
    const installing = await this.appRepository.getAppsByStatus('installing').catch((err) => {
      this.logger.error(`Failed to load installing apps for startup recovery: ${err instanceof Error ? err.message : String(err)}`);
      return [];
    });

    if (installing.length === 0) {
      return 0;
    }

    this.logger.warn(`Recovering ${installing.length} stranded install(s) left in 'installing' after restart`);

    let recovered = 0;
    for (const app of installing) {
      const appUrn = createAppUrn(app.appName, app.appStoreSlug);
      if (this.operationRegistry.get(appUrn) || this.installPipelineTracker.getActive() === appUrn) {
        continue;
      }

      await this.finalizeFailedInstall(
        app,
        appUrn,
        {
          success: false,
          message: 'Install did not finish before Hub restarted. Retry the install.',
        },
        { emitQueueUpdate: false },
      );
      recovered += 1;
    }

    if (recovered > 0) {
      void this.emitInstallQueueUpdate();
    }

    return recovered;
  }

  /**
   * Transition a failed install to `install_failed` and emit `install_error`, but ONLY while the app
   * is still `installing`. The status guard makes this safe to call from both the worker side
   * ({@link handleFailedResult}) and the publisher-side fallback (when the publish never reached a
   * worker) without ever double-finalizing. The status write is guarded so a missing enum migration
   * still surfaces the failure over SSE instead of crashing the process.
   *
   * @param emitQueueUpdate - Whether to emit an install-queue SSE update. The worker path passes
   *   `false` because invokeCommand's `finally` emits it after clearing the pipeline tracker (emitting
   *   here would produce a duplicate, stale event still showing the failed app as active); the
   *   publisher-side fallback passes `true` since it has no such `finally`.
   */
  private async finalizeFailedInstall(
    app: { id: number; status: string } | null | undefined,
    appUrn: AppUrn,
    result: z.output<typeof appEventResultSchema>,
    { emitQueueUpdate }: { emitQueueUpdate: boolean },
  ) {
    if (app?.status !== 'installing') {
      return;
    }
    this.logger.error(`Failed to install app ${appUrn}: ${result.message}`);
    try {
      await this.appRepository.updateAppById(app.id, { status: 'install_failed' });
    } catch (statusError) {
      this.logger.error(
        `Failed to persist 'install_failed' status for ${appUrn} (continuing without crashing): ${statusError instanceof Error ? statusError.message : String(statusError)}`,
      );
    }
    this.sseService.emit('app', {
      event: 'install_error',
      appUrn,
      appStatus: 'install_failed',
      ...failureForEveryone(result),
      errorCode: result.errorCode,
      settingsPath: result.settingsPath,
      movedHostPort: result.movedHostPort,
    });
    if (emitQueueUpdate) {
      void this.emitInstallQueueUpdate();
    }
    this.agentNotifyService?.notify('install_error', { appUrn }, 'high');
    this.reportAppFailure(appUrn, 'install', result.message, result.errorCode, result.serviceFailure);
    this.appStatusSync.watchForRecovery(appUrn);
  }

  /**
   * Ends an install cancelled before it was queued. A fresh install ends the way a queued install's
   * cancel does: the row goes if it wrote one, and the page gets `install_cancelled` and the install
   * queue. A retry of a failed install goes back to `install_failed` instead. Nothing ran to
   * compensate, so deleting its row would leave the failed attempt's files, port allocations and
   * containers behind with no app to remove them through.
   */
  private async endInstallCancelledBeforeQueue(
    appUrn: AppUrn,
    retry: { rowId: number; rewritten: boolean } | null,
    requestId: string = crypto.randomUUID(),
  ): Promise<{ requestId: string }> {
    if (!retry) {
      await this.handleCancelledResult('install', appUrn, { success: false, cancelled: true, message: 'Install cancelled before it was queued' });
      return { requestId };
    }

    if (retry.rewritten) {
      await this.appRepository.updateAppById(retry.rowId, { status: 'install_failed' }).catch((err) => {
        this.logger.error(
          `Failed to put ${appUrn} back to install_failed after its retry was cancelled: ${err instanceof Error ? err.message : String(err)}`,
        );
      });
    }
    this.logger.info(`[lifecycle] retry of ${appUrn} cancelled before it was queued; it stays install_failed`);
    this.sseService.emit('app', { event: 'install_cancelled', appUrn, appStatus: 'install_failed' });
    void this.emitInstallQueueUpdate();
    return { requestId };
  }

  /**
   * Request cancellation of the in-flight (or queued) operation for an app.
   *
   * Looks up the live registry entry and decides the outcome by cancellability tier and phase:
   * - no entry / stale requestId → `not_found`, unless an install is still in its pre-queue checks
   *   (`installApp` holds the cancel and applies it → `cancelling`)
   * - non-cancellable, or past the point of no return → `refused`
   * - otherwise abort the controller → `cancelled_queued` (was still queued) or `cancelling` (in flight)
   *
   * A queued install's cancel is settled before this returns (row deleted, `install_cancelled`
   * sent). Otherwise it returns at once and the `*_cancelled` SSE event arrives once the worker
   * finishes compensation. In Phase 1 only `install` registers, so other ops return `not_found`.
   */
  async cancelOperation(params: {
    appUrn: AppUrn;
    requestId?: string;
    actor: LifecycleActor;
  }): Promise<{ outcome: 'cancelling' | 'cancelled_queued' | 'refused' | 'force_reset' | 'not_found'; status?: string; message?: string }> {
    const { appUrn, requestId } = params;

    // Aborting somebody else's install or update weighs what stopping the app does, so it takes
    // `stop` — the verb the cancel route asserts. Before the registry is read; see `assertActorMay`.
    // Unmarked, unlike stopping the app: cancelling an install undoes it, down to the data it wrote,
    // so a managed key needs `full` to cancel another app's operation.
    await this.assertActorMay(params.actor, appUrn, 'stop');
    const entry = this.operationRegistry.get(appUrn);
    if (!entry) {
      // An install still in its checks has not registered; `installApp` applies the cancel before
      // writing anything, also when it comes while the install is still checking the caller's grant.
      if (!requestId && (this.operationRegistry.holdPreparingCancel(appUrn) || this.operationRegistry.holdGrantCheckCancel(appUrn))) {
        return { outcome: 'cancelling', message: 'Cancellation requested' };
      }
      return { outcome: 'not_found', message: 'No operation in progress for this app' };
    }
    if (requestId && entry.requestId !== requestId) {
      return { outcome: 'not_found', message: 'Operation already completed or replaced' };
    }

    if (entry.tier === 'non_cancellable') {
      return { outcome: 'refused', message: 'This operation cannot be cancelled.' };
    }
    if (entry.tier === 'before_ponr' && (entry.phase === 'finalizing' || entry.phase === 'committed')) {
      return { outcome: 'refused', message: 'Operation has passed the point of no return.' };
    }
    if (entry.tier === 'safe' && (entry.phase === 'finalizing' || entry.phase === 'committed')) {
      return { outcome: 'refused', message: 'Operation is finalizing and can no longer be cancelled.' };
    }

    // Derive the outcome and logging from the entry returned by abort() (its phase at abort time),
    // not from the earlier read, so the result reflects the op's actual state when it was aborted.
    const aborted = this.operationRegistry.abort(appUrn, requestId);
    if (!aborted) {
      return { outcome: 'not_found', message: 'Operation already completed or replaced' };
    }
    const wasQueued = aborted.phase === 'queued';
    this.logger.info(`[lifecycle] cancel requested for ${aborted.command} ${appUrn} (phase=${aborted.phase})`);
    if (wasQueued && aborted.command === 'install') {
      // The worker reaches a queued install only once the install ahead of it is done, which can be
      // many minutes. Settle it now so it leaves the queue and the app page at once; the worker skips
      // the message when it gets to it.
      this.operationRegistry.settleBeforeStart(appUrn, aborted.requestId);
      await this.handleCancelledResult('install', appUrn, { success: false, cancelled: true, message: 'Operation cancelled before it started' });
    }
    return wasQueued
      ? { outcome: 'cancelled_queued', message: 'Operation cancelled before it started' }
      : { outcome: 'cancelling', message: 'Cancellation requested' };
  }

  /**
   * Check if the configuration has changed in a way that requires a restart
   */
  private hasConfigChanged(oldConfig: Record<string, unknown>, newConfig: Record<string, unknown>): boolean {
    // Canonical, because the order means nothing: Postgres stores `config` as jsonb, which sets its
    // own. A setting a save inherits also lands after the ones it named.
    return canonicalJson(oldConfig) !== canonicalJson(newConfig);
  }

  /**
   * The form a start or restart publishes: the stored config with this command's options on top.
   *
   * `appFormSchema` passes unknown keys through into the stored config, so a stored
   * `onlyRecreateChanged` would otherwise stop every dashboard start from force-recreating.
   * Only the caller decides it: the Hub boot and the start after an update. Likewise `stopIfNotUp`.
   */
  private lifecycleCommandForm(
    storedConfig: unknown,
    options: { skipPull?: boolean; onlyRecreateChanged?: boolean; stopIfNotUp?: boolean },
  ): Record<string, unknown> {
    const { onlyRecreateChanged: _storedRecreateMode, stopIfNotUp: _storedStopIfNotUp, ...config } = (storedConfig ?? {}) as Record<string, unknown>;
    return {
      ...config,
      skipPull: options.skipPull,
      ...(options.onlyRecreateChanged ? { onlyRecreateChanged: true } : {}),
      ...(options.stopIfNotUp ? { stopIfNotUp: true } : {}),
    };
  }

  async startApp(params: { appUrn: AppUrn; skipPull?: boolean; onlyRecreateChanged?: boolean; actor: LifecycleActor }) {
    // Before the app is even read — see `assertActorMay`.
    await this.assertActorMay(params.actor, params.appUrn, 'start');
    return this.withOperationClaim(params.appUrn, 'start', () => this.dispatchStart({ ...params, stopIfNotUp: params.actor.kind !== 'system' }));
  }

  /** `startApp` past its grant check, with the app claimed: by this start, or by the install it is part of. */
  private async dispatchStart(params: { appUrn: AppUrn; skipPull?: boolean; onlyRecreateChanged?: boolean; stopIfNotUp?: boolean }) {
    const { appUrn, skipPull, onlyRecreateChanged, stopIfNotUp } = params;
    const app = await this.appRepository.getAppByUrn(appUrn);

    if (!app) {
      throw new TranslatableError('APP_ERROR_APP_NOT_FOUND', { id: appUrn }, HttpStatus.NOT_FOUND);
    }

    this.refuseWhileQueueUnavailable(appUrn, 'start');
    await this.appRepository.updateAppById(app.id, { status: 'starting' });
    this.sseService.emit('app', { event: 'status_change', appUrn, appStatus: 'starting' });

    const requestId = crypto.randomUUID();
    this.registerDispatchedCommand(appUrn, requestId, 'start');
    // A purge a config save left due: this start runs the saved Hub login. Taken at dispatch, as a restart does.
    const purgeEdgeCacheWhenSettled = this.exposureSyncService.takeEdgeCachePurgeDue(appUrn);
    let keptOldContainers = !STATUSES_MEANING_NOT_RUNNING.has(app.status);
    this.publishStartWhenQueueUp(appUrn, requestId, {
      appUrn,
      command: 'start',
      requestId,
      statusBefore: app.status,
      form: this.lifecycleCommandForm(app.config, { skipPull, onlyRecreateChanged, stopIfNotUp }),
    })
      .then(async (raw) => {
        const { success, message, errorCode, errorDetail, settingsPath, serviceFailure, movedHostPort, warningCode, rolledBack, cancelled } =
          raw as z.output<typeof appEventResultSchema>;
        keptOldContainers = keptOldContainers && keptContainersAfter({ success, errorCode, rolledBack });
        if (cancelled) {
          // Settled by the worker (`finalizeCancelledStart`).
          return;
        }
        if (success) {
          this.logger.info(`App ${appUrn} started successfully`);
          await this.settleCommandOutcome({
            appId: app.id,
            appUrn,
            requestId,
            command: 'start',
            success: true,
            movedHostPort,
            successOutcome: {
              status: 'running',
              event: 'start_success',
              warningCode,
              clearPendingRestart: true,
              configAtDispatch: app.config,
              afterApply: async () => {
                /*
                 * NOT GATED ON `isProduction`, and that is the fix.
                 *
                 * This is the only sync that runs AFTER `settleCommandOutcome` has applied the
                 * outcome, so it is the only one that sees the app as `running` rather than
                 * `starting` — which is exactly the state `reconcileCustomDomains` requires
                 * before it will write a binding. Gated on the environment, a custom domain
                 * was delivered on an appliance and silently never delivered on a source-dev
                 * Hub, so the one path that matters could not be exercised locally at all.
                 *
                 * A correctness path must not depend on NODE_ENV. The sync is already inert
                 * when it has nothing to talk to: `triggerCloudflareSync` returns early, at
                 * debug level, for an unregistered device and during a restore.
                 */
                if (app.exposedLocal) {
                  this.logger.info(`[Cloudflare] App ${appUrn} started and is exposedLocal. Triggering sync.`);
                  await this.syncExposure();
                }
              },
            },
          });
        } else {
          // The queue never took the command, so nothing ran and the app settles on the status it had. That is a
          // warning: the queue was not up, which is the device's, not a failure of the start itself.
          if (errorCode === QUEUE_UNAVAILABLE_CODE) {
            this.logger.warn(`Failed to start app ${appUrn}: ${message}`);
          } else {
            this.logger.error(`Failed to start app ${appUrn}: ${message}`);
          }
          await this.settleCommandOutcome({
            appId: app.id,
            appUrn,
            requestId,
            command: 'start',
            success: false,
            message,
            errorCode,
            errorDetail,
            settingsPath,
            serviceFailure,
            movedHostPort,
            failureOutcome: {
              status: this.statusAfterFailedCommand(errorCode, app.status, 'stopped', rolledBack),
              event: 'start_error',
              notifyEvent: 'start_error',
              failurePhase: 'start',
            },
          });
        }
      })
      .finally(() => (purgeEdgeCacheWhenSettled ? this.sendTakenEdgeCachePurge(appUrn, keptOldContainers) : undefined))
      .catch((err) => this.logLifecycleHandlerError('start', appUrn, err));

    return { requestId };
  }

  /** Shared install-form validation used by UI pre-check, install, and hub_install_app MCP tool. */
  async validateAppConfig(appUrn: AppUrn, form: unknown) {
    const info = await this.marketplaceService.getAppInfoFromAppStoreOrInstalled(appUrn);
    if (!info) {
      throw new TranslatableError('APP_ERROR_APP_NOT_FOUND', {}, HttpStatus.NOT_FOUND);
    }

    const parsedFormResult = appFormSchema.safeParse(form ?? {});
    if (!parsedFormResult.success) {
      return {
        valid: false,
        errors: [{ env_variable: '_form', label: 'form', messageKey: 'SYSTEM_ERROR_INVALID_BODY' }],
      };
    }

    const parsedForm = normalizeSubmittedForm(parsedFormResult.data);

    if (parsedForm.exposedLocal && !parsedForm.localSubdomain?.trim() && info.exposable) {
      parsedForm.localSubdomain = appUrn.split(':')[0];
    }

    // Fall back to the manifest port exactly as the persisted row does (`parsedForm.port ?? appInfo.port`
    // in installApp). Without it, a production install that exposes locally but sends no port is rejected
    // for a port the app already declares — `port` is a top-level manifest field, not a form field, so
    // mergeFormFieldDefaults never supplies it. That killed every onboarding install on a production Hub:
    // the wizard sends exposureMode 'cloudflare' (hence exposedLocal) and never sends a port, so all four
    // companion apps failed `requirePortWhenExposedLocal` before their app row was created.
    if (parsedForm.port === undefined) {
      parsedForm.port = info.port;
    }

    // A field's rules are for what was entered. A retry sends back what the Hub shows, which can be the
    // shortened value an older Hub gave the app.
    const app = await this.appRepository.getAppByUrn(appUrn);
    const settings = await settingTexts(this.appFilesManager, appUrn, info.form_fields, parsedForm, { saved: app?.config, installs: true });

    const { isProduction } = this.config.getConfig();
    const errors = validateAppFormFields(enteredSettings(settings), info.form_fields ?? [], {
      requirePortWhenExposedLocal: isProduction,
    });

    return {
      valid: errors.length === 0,
      errors: errors.map((e) => ({ env_variable: e.env_variable, label: e.label, messageKey: e.messageKey })),
    };
  }

  /**
   * Read-only preview of `installApp`: runs the same guard checks (config, entitlement, host
   * devices, architecture) and reports which images would be pulled, without downloading app
   * files, writing env, allocating ports, or touching Docker. Deliberately reuses
   * `validateAppConfig` and `imageSizeService.verifyAppArchitecture` rather than re-deriving
   * them, so a plan that reports `blocked: false` cannot drift from what `installApp` itself
   * is about to check.
   */
  async buildInstallPlan(appUrn: AppUrn, form: unknown): Promise<InstallPlan> {
    const appInfo = await this.marketplaceService.getAppInfoFromAppStoreOrInstalled(appUrn);
    if (!appInfo) {
      throw new TranslatableError('APP_ERROR_APP_NOT_FOUND', { id: appUrn }, HttpStatus.NOT_FOUND);
    }

    const { architecture } = this.config.getConfig();
    const entitlements = this.moduleRef.get(MarketplaceEntitlementService, { strict: false });
    const portManager = this.moduleRef.get(PortManagerService, { strict: false });
    const envUtils = this.moduleRef.get(EnvUtils, { strict: false });

    const [configValidation, entitlement, hostDevices, archCheck, composeJson] = await Promise.all([
      this.validateAppConfig(appUrn, form),
      toCheckResult(() => entitlements?.assertForInstall(appUrn)),
      toCheckResult(() => assertHostDevicesAvailable(this.moduleRef, appUrn)),
      this.imageSizeService.verifyAppArchitecture(appUrn, architecture),
      this.marketplaceService.getDockerComposeJson(appUrn),
    ]);

    const images = composeJson.content
      ? await planImages(this.dockerService, extractComposeImages(composeJson.content, securityGrantsFor(appUrn)))
      : [];

    // Parsed the same way `validateAppConfig`/`installApp` do; an invalid form still produces a
    // usable (if empty) basis here — `checks.config` is what reports the validation failure.
    const parsedForm = appFormSchema.safeParse(form ?? {});
    const formValues = parsedForm.success ? (parsedForm.data as Record<string, unknown>) : {};

    const portRequests: PortRequestInput[] = [];
    const mainPortRequest = buildMainPortRequest(appInfo.port, parsedForm.success ? parsedForm.data.port : undefined);
    if (mainPortRequest) {
      portRequests.push(mainPortRequest);
    }
    if (composeJson.content) {
      try {
        portRequests.push(...buildComposePortRequests(composeJson.content, securityGrantsFor(appUrn)));
      } catch {
        // Malformed compose — already surfaced via `checks.config`/`images`; the port plan just omits extras.
      }
    }

    const [ports, formFields] = await Promise.all([
      portManager ? planPorts(portManager, portRequests) : Promise.resolve([]),
      envUtils ? planFormFields(this.appFilesManager, envUtils, appUrn, appInfo.form_fields ?? [], formValues) : Promise.resolve([]),
    ]);

    const checks: InstallPlanChecks = {
      config: configValidation.valid ? { ok: true } : { ok: false, reason: configValidation.errors.map((e) => e.label).join(', ') },
      entitlement,
      hostDevices,
      architecture:
        !archCheck || archCheck.ok
          ? { ok: true }
          : {
              ok: false,
              reason: `${archCheck.image} has no manifest for ${architecture} (available: ${archCheck.available.join(', ') || 'none'})`,
            },
    };

    return {
      appUrn,
      checks,
      images,
      ports,
      formFields,
      blocked: Object.values(checks).some((c) => !c.ok),
    };
  }

  /**
   * Run `authorize` when an install / update-config form would change which
   * custom domain the app serves (R2-HUBDOMAINS-1); see
   * {@link requestsCustomDomainChange} for what counts. `installApp` and
   * `updateAppConfig` hand it the actor's check, so every transport — the app
   * routes, the MCP tool runner, agent keys, rehydrate — answers to the same one.
   *
   * A release of a binding the client never saw is refused first, with the
   * answer the save itself would give (R2-HUBDOMAINS-3): whoever holds a stale
   * dialog needs to reload, and a role refusal would send them the wrong way.
   * Nothing has been written when either refusal is thrown.
   */
  async authorizeCustomDomainChange(appUrn: AppUrn, form: unknown, authorize: () => Promise<void>): Promise<void> {
    const fields = (typeof form === 'object' && form !== null ? form : {}) as CustomDomainForm;

    // A form that says nothing about custom domains changes none, so it costs no read.
    if (typeof fields.customDomain !== 'string') {
      return;
    }

    const state = await this.customDomainState(appUrn, normalizeStoredHostname(fields.customDomain));

    if (state) {
      this.refuseUnseenRelease(appUrn, fields, state.bound);
    }

    if (requestsCustomDomainChange(fields, state)) {
      await authorize();
    }
  }

  /**
   * The gate `installApp` and `updateAppConfig` open with: the actor may act on
   * this app at all (`assertActorMay`), and — when the form changes which custom
   * domain the app serves — may make that change too.
   */
  private async assertActorMayApplyForm(actor: LifecycleActor, appUrn: AppUrn, form: unknown, action: HubAction): Promise<void> {
    await this.assertActorMay(actor, appUrn, action);
    await this.authorizeCustomDomainChange(appUrn, form, () => this.assertActorMayChangeCustomDomain(actor, appUrn));
    // Only an install writes the answer (`installerMcpAccess`); a settings save drops it (`toStoredConfig`).
    if (action === 'install') {
      await this.assertActorMayGrantFullMcpAccess(actor, form);
    }
  }

  /**
   * Who may answer an app's request for the Hub's MCP tools with `full` in its install form: what
   * raising any key to `full` takes, the operator who claimed the Hub or an organization owner or
   * admin (`personMayGrantFullCapability`), asked of WhoIs fresh and refused when it can't say.
   *
   * The install route asks this of the request before it calls in, but the MCP tool runner
   * (`hub_install_app` from `/api/mcp-admin`) passes the form straight through as the signed-in
   * person, and `installerMcpAccess` writes an operator's answer. So it is asked here of the actor,
   * for every path. A key's answer is never written, and an exempt principal is admitted by name, as
   * by the route.
   */
  private async assertActorMayGrantFullMcpAccess(actor: LifecycleActor, form: unknown): Promise<void> {
    if (actor.kind !== 'operator') {
      return;
    }
    const mcpAccess = typeof form === 'object' && form !== null ? (form as { mcpAccess?: unknown }).mcpAccess : undefined;
    if (mcpAccess !== 'full') {
      return;
    }
    if (!(await personMayGrantFullCapability(actor.userId, this.resolveWhois()))) {
      throw new TranslatableError('API_KEY_FULL_ROLE_REQUIRED', {}, HttpStatus.FORBIDDEN);
    }
  }

  /**
   * Who may change which custom domain an app serves (R2-HUBDOMAINS-1): an
   * organization owner or admin, asked of WhoIs fresh, and refused when WhoIs
   * cannot be reached. That is the operator for a session and, for an unmanaged
   * MCP key, the person who created it — a key acts with its creator's authority,
   * never more. A managed app key, and a key nobody is recorded as creating, has
   * no person whose role could be asked, so it is refused whatever its
   * capability. A named exempt principal and the Hub itself are admitted, as by
   * every gate.
   */
  private async assertActorMayChangeCustomDomain(actor: LifecycleActor, appUrn: AppUrn): Promise<void> {
    if (actor.kind === 'exempt' || actor.kind === 'system') {
      return;
    }

    const person = actor.kind === 'operator' ? actor.userId : actor.ownerAppUrn === null ? actor.createdByUserId : null;

    if (person !== null && (await this.resolveWhois()?.hasManagingRole(person, appUrn))) {
      return;
    }

    throw new TranslatableError('CUSTOM_DOMAIN_ROLE_REQUIRED', {}, HttpStatus.FORBIDDEN);
  }

  /**
   * Who may create a custom app: an organization owner or admin, the rule a custom app's `install`
   * follows (`MarketplaceWhoIsService.customAppActionsFor`), asked of the Portal fresh and refused
   * when the role can't be read. As for a custom-domain change, that is the operator for a session
   * and, for an unmanaged MCP key, the person who created it. A managed app key, and a key nobody is
   * recorded as creating, has no person whose role could be asked, so it is refused whatever its
   * capability. A named exempt principal and the Hub itself are admitted.
   */
  async assertActorMayCreateCustomApp(actor: LifecycleActor): Promise<void> {
    if (actor.kind === 'exempt' || actor.kind === 'system') {
      return;
    }

    const person = actor.kind === 'operator' ? actor.userId : actor.ownerAppUrn === null ? actor.createdByUserId : null;
    const actions = person === null ? [] : ((await this.resolveWhois()?.customAppActionsFor(person)) ?? []);

    if (!actions.includes('install')) {
      throw new TranslatableError('CUSTOM_APP_CREATE_ROLE_REQUIRED', {}, HttpStatus.FORBIDDEN);
    }
  }

  /** What {@link requestsCustomDomainChange} compares a save against; `null` for an app not installed. */
  private async customDomainState(appUrn: AppUrn, wanted: string | null): Promise<CustomDomainState | null> {
    const app = await this.appRepository.getAppByUrn(appUrn);

    if (!app) {
      return null;
    }

    const intent = normalizeStoredHostname(app.customDomainIntent);
    const bound = normalizeStoredHostname(app.customDomain);

    return {
      intent,
      bound,
      takeover: app.customDomainTakeover === true,
      /*
       * Only a save that would otherwise change nothing needs the answer — one
       * re-submitting its own choice or its binding — so only that save pays for
       * the query.
       */
      wantedElsewhere:
        wanted !== null && (wanted === intent || wanted === bound) ? await this.appRepository.hasCustomDomainIntentElsewhere(app.id, wanted) : false,
    };
  }

  /**
   * The image check `installAppWhilePreparing` started beside the bundle download, or a new one when
   * the downloaded compose names other images than those it checked.
   */
  private async settleArchitectureCheck(
    appUrn: AppUrn,
    architecture: string,
    started: { imagesBeforeDownload: string[] | null; earlyArchCheck: Promise<ArchitectureCheck> },
    timings: InstallCheckTimings,
  ): Promise<ArchitectureCheck> {
    const imagesNow = await this.imageSizeService.listAppImages(appUrn);
    if (sameImages(started.imagesBeforeDownload, imagesNow)) {
      return started.earlyArchCheck;
    }

    return timings.time('architecture of the new images', this.imageSizeService.verifyAppArchitecture(appUrn, architecture, imagesNow));
  }

  /**
   * Refuse an install that would land on another operation for the same app. Taken as a reinstall,
   * it patched the row and queued a Start, which took over that operation's slot in the registry: a
   * second install restarted the app as soon as the first one finished, and an uninstall never
   * completed, leaving a row that "starts" with no containers behind it.
   *
   * A row left `installing` with no operation under way is not refused: the install that wrote it
   * is gone (its worker died, or the Hub restarted before it finished), and this one retries it. A
   * row left `uninstalling` is refused all the same, as that app is half removed and an install
   * would start what is left of it.
   */
  private refuseInstallWhileBusy(appUrn: AppUrn, status: AppStatus | undefined): void {
    const live = this.operationRegistry.liveOperation(appUrn);
    if (live) {
      throw this.operationBusyError(appUrn, live.command);
    }

    if (status === 'uninstalling') {
      throw this.operationBusyError(appUrn, 'uninstall');
    }

    // An install queued behind others outlives the stale window from the time it registered, and its
    // worker still runs it. The status sync and the boot recovery treat it as live the same way.
    if (
      status === 'installing' &&
      (this.operationRegistry.get(appUrn)?.command === 'install' || this.installPipelineTracker.getActive() === appUrn)
    ) {
      throw this.operationBusyError(appUrn, 'install');
    }
  }

  async installApp(params: { appUrn: AppUrn; form: unknown; skipRun?: boolean; actor: LifecycleActor }) {
    const timings = new InstallCheckTimings();

    // Before anything is fetched, written or queued, and before the busy refusals below, so a caller
    // without the grant is refused for that whatever the app is doing (see `assertActorMay`). The
    // HTTP route leaves the check to here, so an install asks WhoIs once. A cancel sent while the
    // check runs (the page offers Cancel from the click) is held and applied once it passes.
    this.operationRegistry.beginInstallGrantCheck(params.appUrn);
    let cancelHeldDuringGrant = false;
    try {
      await timings.time('grant', this.assertActorMayApplyForm(params.actor, params.appUrn, params.form, 'install'));
    } finally {
      cancelHeldDuringGrant = this.operationRegistry.endInstallGrantCheck(params.appUrn);
    }

    // A second install sent while the first is still in here gets past the status checks below: a
    // fresh install has no row yet, and a reinstall's row says `running` until its Start. Checked and
    // begun in one synchronous step, so two requests cannot both get through.
    if (!this.operationRegistry.beginInstallCall(params.appUrn)) {
      throw this.operationBusyError(params.appUrn, 'install');
    }

    // Every open page of the app shows the install from here, not only the one that clicked.
    this.sseService.emit('app', { event: 'operation_change', appUrn: params.appUrn, operation: 'install' });

    // The page offers Cancel as soon as Install is clicked, but the operation registers only after
    // the checks below, which take seconds. A cancel in that window is held and applied here.
    const preparing = this.operationRegistry.beginPreparingInstall(params.appUrn);
    preparing.cancelRequested = cancelHeldDuringGrant;
    const slot: InstallSlot = { claim: null };
    try {
      return await this.installAppWhilePreparing(params, preparing, slot, timings);
    } finally {
      if (slot.claim) {
        this.operationRegistry.releaseClaim(params.appUrn, slot.claim);
      }
      this.operationRegistry.endPreparingInstall(params.appUrn, preparing);
      this.operationRegistry.endInstallCall(params.appUrn);
      // The install now queued, or what else holds the app, or nothing when this install gave up.
      const operation = this.operationRegistry.liveOperation(params.appUrn)?.command ?? null;
      this.sseService.emit('app', { event: 'operation_change', appUrn: params.appUrn, operation });
      this.logger.info(`[install] ${params.appUrn} took ${timings.summary()}`);
    }
  }

  private async installAppWhilePreparing(
    params: { appUrn: AppUrn; form: unknown; skipRun?: boolean; actor: LifecycleActor },
    preparing: PreparingInstall,
    slot: InstallSlot,
    timings: InstallCheckTimings,
  ) {
    const { appUrn, form, skipRun } = params;
    const { demoMode, architecture } = this.config.getConfig();

    // Check if we need to download files from Companion Portal
    const { appStoreId, appName } = extractAppUrn(appUrn);
    const store = await this.appStoreService.getAppStoreBySlug(appStoreId);
    const downloadsBundle = store?.type === 'ci_cloud_api';

    if (downloadsBundle) {
      // Before the Portal download, which rewrites the app's store files and takes seconds.
      this.refuseInstallWhileBusy(appUrn, (await this.appRepository.getAppByUrn(appUrn))?.status);
    }

    // Before the download and the image checks too: the refusal needs only the installed apps.
    const apps = await this.appRepository.getApps();
    assertAppNameNotHubHost(appUrn);
    assertAppIdFree(appUrn, apps);

    /*
     * The image check asks each image's registry, the bundle download asks Companion Portal, and on a
     * slow link each took seconds, one after the other. The check starts here, on the compose the
     * store already holds (the catalog sync keeps it for every free app), and runs beside the
     * download. If the downloaded compose names other images, they are checked once it is in.
     */
    const imagesBeforeDownload = await this.imageSizeService.listAppImages(appUrn);
    // On exactly the images read here: a second read of the compose could land on the download's writes.
    const earlyArchCheck = timings
      .time('architecture', this.imageSizeService.verifyAppArchitecture(appUrn, architecture, imagesBeforeDownload))
      .catch(() => null);

    if (store && downloadsBundle) {
      const result = await timings.time('bundle', this.repoHelpers.downloadAppFiles(store.url, store.slug, appName));
      if (!result.success) {
        const failure = this.describePortalBundleFailure(appUrn, 'install', result);
        this.sseService.emit('app', {
          event: 'install_error',
          appUrn,
          appStatus: 'uninstalled',
          error: failure.messageKey,
          errorCode: result.errorCode,
          errorDetail: failure.detail,
        });
        this.agentNotifyService?.notify('install_error', { appUrn }, 'high');
        throw failure.error;
      }
    }

    const existingApp = await this.appRepository.getAppByUrn(appUrn);
    // For an operation under way, including one that began during the download.
    this.refuseInstallWhileBusy(appUrn, existingApp?.status);
    // A failed install, or one that left its row `installing` and is gone (see `refuseInstallWhileBusy`).
    const retrying = existingApp?.status === 'install_failed' || existingApp?.status === 'installing';

    // Reinstalling an app that is already there restarts it below, which nothing can cancel. Its
    // window ends here, and a cancel held for it is dropped: applying it would send
    // `install_cancelled` for an app that is still installed.
    const reinstall = !!existingApp && !retrying;
    if (reinstall) {
      this.operationRegistry.endPreparingInstall(appUrn, preparing);
      if (preparing.cancelRequested) {
        this.logger.info(`[lifecycle] cancel held for ${appUrn} dropped: it is a reinstall of an installed app, which cannot be cancelled`);
      }
    }
    const cancelHeld = () => preparing.cancelRequested && !reinstall;
    // A retry of a failed install, which a cancel puts back to failed rather than deleting. A row left
    // `installing` is written back too: the cancel tells every page it failed, and a reload must agree.
    const retriedRow = existingApp && retrying ? { rowId: existingApp.id, rewritten: existingApp.status === 'installing' } : null;

    if (cancelHeld()) {
      return this.endInstallCancelledBeforeQueue(appUrn, retriedRow);
    }

    const parsedFormResult = appFormSchema.safeParse(form);
    if (!parsedFormResult.success) {
      throw new TranslatableError('SYSTEM_ERROR_INVALID_BODY', undefined, HttpStatus.BAD_REQUEST, { cause: parsedFormResult.error });
    }
    const parsedForm = normalizeSubmittedForm(parsedFormResult.data);

    const configValidation = await this.validateAppConfig(appUrn, parsedForm);
    if (!configValidation.valid) {
      const labels = configValidation.errors.map((e) => e.label).join(', ');
      throw new TranslatableError('APP_INSTALL_FORM_ERROR_INVALID', { fields: labels }, HttpStatus.BAD_REQUEST);
    }

    // What the REQUEST asked for, used by the checks below. Everything written to the row reads
    // `parsedForm`: the production guard and the non-exposable reset both change it after this point.
    const { exposed, exposedLocal, domain, isVisibleOnGuestDashboard, port } = parsedForm;

    if (demoMode && apps.length >= 6) {
      throw new TranslatableError('SYSTEM_ERROR_DEMO_MODE_LIMIT');
    }

    // Prevent exposing to internet in production - use exposedLocal with Cloudflare tunnel instead
    const { isProduction } = this.config.getConfig();
    if (isProduction && exposed) {
      this.logger.warn(`App ${appUrn} attempted to use exposed=true in production, disabling`);
      parsedForm.exposed = false;
      parsedForm.domain = undefined;
    }

    if (exposed && !domain) {
      throw new TranslatableError('APP_ERROR_DOMAIN_REQUIRED_IF_EXPOSE_APP');
    }

    if (domain && !validator.isFQDN(domain)) {
      throw new TranslatableError('APP_ERROR_DOMAIN_NOT_VALID', { domain });
    }

    const appInfo = await this.marketplaceService.getAppInfoFromAppStoreOrInstalled(appUrn);

    if (!appInfo) {
      throw new TranslatableError('APP_ERROR_APP_NOT_FOUND', { id: appUrn }, HttpStatus.NOT_FOUND);
    }

    // A reinstall of an existing row only reapplies settings and starts the installed copy.
    // A fresh install or retry will actually take the store's files.
    if (!reinstall) {
      assertMinimumHubVersion(appUrn, appInfo.min_hub_version, this.config.getConfig().version, this.logger);
    }

    // From here on the form holds the settings as they are saved. An installed app keeps its own listing
    // until it is updated, so a field the store has dropped since counts too.
    const installed = existingApp ? await this.appFilesManager.getInstalledAppInfo(appUrn) : null;
    const fields = [...(installed?.form_fields ?? []), ...(appInfo.form_fields ?? [])];
    const install = { saved: existingApp?.config, installs: true };
    Object.assign(parsedForm, await settingTexts(this.appFilesManager, appUrn, fields, parsedForm, install));

    if (appInfo.supported_architectures?.length && !appInfo.supported_architectures.includes(architecture)) {
      throw new TranslatableError('APP_ERROR_ARCHITECTURE_NOT_SUPPORTED', { id: appUrn, arch: architecture });
    }

    // Defense-in-depth beyond the declared `supported_architectures`: inspect
    // the actual image manifests so an image that doesn't publish the host
    // architecture fails here with a clear error, instead of a cryptic
    // "no matching manifest for linux/arm64/v8" mid-pull that previously
    // cascaded into an install_failed crash. Best-effort: a null result
    // (registry/network couldn't be inspected) does not block the install.
    const archCheck = await this.settleArchitectureCheck(appUrn, architecture, { imagesBeforeDownload, earlyArchCheck }, timings);
    if (archCheck && !archCheck.ok) {
      const canEmulateAmd64 = architecture === 'arm64' && archCheck.available.includes('amd64') && appInfo.supported_architectures?.includes('amd64');

      if (!canEmulateAmd64) {
        this.logger.warn(
          `App ${appUrn} image ${archCheck.image} does not publish a ${architecture} manifest (available: ${archCheck.available.join(', ') || 'none'})`,
        );
        throw new TranslatableError('APP_ERROR_ARCHITECTURE_NOT_SUPPORTED', { id: appUrn, arch: architecture });
      }

      this.logger.info(
        `App ${appUrn} will run amd64 images via platform emulation on ${architecture} host (image ${archCheck.image} lacks native ${architecture} manifest)`,
      );
    }

    // As a save does: the form replaces the stored one whole. Not for a retry, whose app was never served.
    if (reinstall && existingApp && appInfo.exposable) {
      keepStoredExposure(parsedForm, parsedFormResult.data, existingApp.config);
    }

    if (!appInfo.exposable && keepOnThisMachineOnly(parsedForm)) {
      this.logger.warn(`App ${appUrn} is not exposable, resetting proxy settings`);
    }

    // Before the custom-domain and login checks below, which read what this writes.
    if (appInfo.force_expose) {
      publishForcedExposure(parsedForm);
    }

    if (getEffectiveExposureMode(parsedForm) !== 'cloudflare') {
      parsedForm.publicDomain = undefined;
    }

    dropUnservableCustomDomain(parsedForm, appInfo.exposable);

    if (appInfo.force_expose && !servesForcedExposure(parsedForm)) {
      throw new TranslatableError('APP_ERROR_APP_FORCE_EXPOSED', { id: appUrn }, HttpStatus.BAD_REQUEST);
    }

    // As the install dialog refuses it: nothing would serve the name the app first starts with, and it
    // can't take another later. A reinstall keeps the name it has, and a named domain needs no tunnel.
    if (
      appInfo.force_expose &&
      !reinstall &&
      !parsedForm.exposed &&
      !this.moduleRef.get(CloudflareClientService, { strict: false })?.getTunnelToken()
    ) {
      throw new TranslatableError('APP_INSTALL_FORM_NEEDS_PUBLIC_WEB', undefined, HttpStatus.BAD_REQUEST);
    }

    const conflictsOtherApp = <T extends { id?: number }>(candidates: T[]) =>
      existingApp ? candidates.filter((candidate) => candidate.id !== existingApp.id) : candidates;

    if (parsedForm.exposed && parsedForm.domain) {
      const appsWithSameDomain = conflictsOtherApp(await this.appRepository.getAppsByDomain(parsedForm.domain));

      if (appsWithSameDomain.length > 0) {
        throw new TranslatableError('APP_ERROR_DOMAIN_ALREADY_IN_USE', { domain: parsedForm.domain, id: appsWithSameDomain[0]?.appName });
      }
    }

    const routingSubdomain = uniqueRoutingLocalSubdomain(parsedForm);
    assertNotHubSubdomain(parsedForm, routingSubdomain, isPortExposeApp(appInfo) || isPortExposeApp(existingApp?.config));
    if (routingSubdomain) {
      const appsWithSameLocalSubdomain = conflictsOtherApp(await this.appRepository.getAppsByLocalSubdomain(routingSubdomain));

      if (appsWithSameLocalSubdomain.length > 0) {
        throw new TranslatableError('APP_ERROR_LOCAL_SUBDOMAIN_ALREADY_IN_USE', {
          subdomain: routingSubdomain,
          id: appsWithSameLocalSubdomain[0]?.appName,
        });
      }
    }

    const leavesRoute = !!existingApp && storedOnForbiddenRoute(appInfo, existingApp);

    if (publishesHostPort(parsedForm) && port && !leavesRoute) {
      const appsWithSamePort = conflictsOtherApp(await this.appRepository.getAppsByPort(port));

      if (appsWithSamePort.length > 0) {
        throw new TranslatableError(
          'APP_ERROR_PORT_ALREADY_IN_USE',
          { port: port.toString(), id: appsWithSamePort[0]?.appName },
          HttpStatus.CONFLICT,
        );
      }
      // A first install or a retry allocates afresh and takes a free port when this one is held. A
      // reinstall publishes what the form names, so a port it moves to has to be free now.
      if (reinstall && port !== existingApp?.port) {
        await this.refusePortAllocatedToAnotherApp(appUrn, port);
      }
    }

    // The last point before anything is written.
    if (cancelHeld()) {
      return this.endInstallCancelledBeforeQueue(appUrn, retriedRow);
    }

    /*
     * ── THE RELEASE APPLIES HERE TOO, OR IT IS A LIE IN ONE DIALOG OUT OF TWO ─
     *
     * The install dialog is reachable for an installed app and its picker offers
     * "use the platform address" like any other. See
     * {@link releaseClearedCustomDomain}, including why this sits AFTER the
     * conflict refusals above rather than beside the earlier ones: it reaches
     * CI-Cloud and writes the row, so a subdomain or port collision throwing
     * afterwards would park the operator's domain for a reinstall they were told
     * had failed.
     */
    /*
     * Once more before anything is written, for a fresh install, a reinstall and a retry alike. The
     * checks since the last look reach the image registry and Companion Portal, and an operation that
     * began meanwhile would lose its outcome to this install's Start or its queued install. A row
     * that is gone was removed by an uninstall that finished. The app is claimed in the same step,
     * so nothing else can begin on it until this install has registered or given up. Before the
     * release, which must follow every refusal.
     */
    const current = existingApp ? await this.appRepository.getAppByUrn(appUrn) : undefined;
    this.refuseInstallWhileBusy(appUrn, existingApp && !current ? 'uninstalling' : current?.status);
    const claim = this.operationRegistry.claim(appUrn, 'install');
    if (!claim.claimed) {
      throw this.operationBusyError(appUrn, claim.busy.command);
    }
    slot.claim = claim.token;

    if (existingApp) {
      await this.releaseClearedCustomDomain(appUrn, parsedForm, existingApp);
    }

    if (existingApp && !retrying) {
      // From the row as it is now, so a guest dashboard switch flipped during the checks above is kept.
      keepGuestVisibility(parsedForm, current ?? existingApp);
      await this.recordMainPort(appUrn, parsedForm.port);
      await this.appRepository.updateAppById(existingApp.id, {
        ...buildInstallRowPatch(parsedForm, current?.config),
        ...installerMcpAccess(params.actor, parsedForm),
        // The reset leaves these `undefined`, which keeps a column as it was.
        ...(appInfo.exposable ? {} : { domain: null, publicDomain: null }),
      });
      await this.claimCustomDomainIntent(existingApp.id, parsedForm.customDomain);
      if (leavesRoute) {
        // The start below syncs only a row that says `exposedLocal`, which this one no longer does. The
        // row is local already, so this sync leaves the app out. That is what releases its route.
        this.fireAndForgetLifecycle('release-route-after-reinstall', appUrn, () => this.syncExposure());
      }
      // Part of the install the caller was authorized for, not a new decision. Under this install's claim.
      return this.dispatchStart({ appUrn });
    }

    type InstallRow = { id: number; status: string; port: number | null; exposedLocal: boolean };
    let installRecord: InstallRow | undefined = existingApp
      ? { id: existingApp.id, status: existingApp.status, port: existingApp.port, exposedLocal: existingApp.exposedLocal }
      : undefined;
    // A row this install did not create: a failed install, or one gone with its row left `installing`.
    let retriesRow = !!existingApp;
    if (!installRecord) {
      try {
        const created = await this.appRepository.createApp({
          appName,
          status: 'installing' as const,
          config: toStoredConfig(parsedForm),
          // Port semantics:
          // - Local exposure always publishes the host port (normalized to openPort=true when needed).
          // - Cloudflare/Tailscale with exposedLocal also publish it, on 127.0.0.1 unless the operator opened it
          //   on the network. A Private VPN app's never is: Tailscale Serve holds it there (`publishesMainPortOnNetwork`).
          // - Traefik routing uses params.internalPort from the service definition, not this database field.
          port: parsedForm.port ?? appInfo.port,
          version: appInfo.cihub_app_version,
          exposed: parsedForm.exposed ?? false,
          domain: parsedForm.domain ?? null,
          localSubdomain: parsedForm.localSubdomain ?? null,
          publicDomain: parsedForm.publicDomain ?? null,
          // The custom domain the installer picked, recorded as an intent. It is
          // asked of Companion Portal once the app registers — see `custom_domain_intent`
          // — and never reaches this app's env until Portal reports it wired.
          //
          // ⚠ AND THE CONFIRMATION WITH IT. This branch wrote the intent alone,
          // so a takeover confirmed in the INSTALL dialog — which is where the
          // picker primarily lives — was dropped on the floor: the column
          // defaulted false, the bind pass read that as a refusal, and the move
          // the person had just agreed to was cleared on the next sync.
          ...customDomainColumns(parsedForm),
          openPort: servedOpenPort(parsedForm),
          exposedLocal: parsedForm.exposedLocal ?? !!appInfo.exposable,
          exposureMode: getEffectiveExposureMode(parsedForm),
          appStoreSlug: appStoreId,
          isVisibleOnGuestDashboard,
          enableAuth: requiresHubLogin(parsedForm),
          autoRestartOnDomainChange: parsedForm.autoRestartOnDomainChange ?? false,
          ...installerMcpAccess(params.actor, parsedForm),
        });
        installRecord = { id: created.id, status: created.status, port: created.port, exposedLocal: created.exposedLocal };
        await this.claimCustomDomainIntent(created.id, parsedForm.customDomain);
      } catch (createError) {
        if (!isUniqueViolation(createError)) {
          throw createError;
        }

        const raced = await this.appRepository.getAppByUrn(appUrn);
        if (!raced) {
          throw createError;
        }

        if (raced.status === 'uninstalling') {
          throw this.operationBusyError(appUrn, 'uninstall');
        }

        if (raced.status !== 'install_failed' && raced.status !== 'installing') {
          // A reinstall after all, which nothing can cancel (see `reinstall` above).
          this.operationRegistry.endPreparingInstall(appUrn, preparing);
          keepGuestVisibility(parsedForm, raced);
          await this.recordMainPort(appUrn, parsedForm.port);
          await this.appRepository.updateAppById(raced.id, {
            ...buildInstallRowPatch(parsedForm, raced.config),
            ...installerMcpAccess(params.actor, parsedForm),
          });
          await this.claimCustomDomainIntent(raced.id, parsedForm.customDomain);
          return this.dispatchStart({ appUrn });
        }

        installRecord = { id: raced.id, status: raced.status, port: raced.port, exposedLocal: raced.exposedLocal };
        retriesRow = true;
      }
    }

    if (!installRecord) {
      throw new Error(`Failed to create or load install record for ${appUrn}`);
    }

    if (retriesRow) {
      await this.appRepository.updateAppById(installRecord.id, {
        status: 'installing',
        ...installerMcpAccess(params.actor, parsedForm),
        config: toStoredConfig(parsedForm),
        port: parsedForm.port ?? installRecord.port ?? appInfo.port,
        version: appInfo.cihub_app_version,
        exposed: parsedForm.exposed ?? false,
        domain: parsedForm.domain ?? null,
        localSubdomain: parsedForm.localSubdomain ?? null,
        publicDomain: parsedForm.publicDomain ?? null,
        /*
         * Absent is not clear here either — this branch rewrites a row that
         * already exists (a reinstall, or an install retried after a failure), so
         * the same rule `updateAppConfig` applies holds: a caller that says
         * nothing about custom domains must not unbind one the customer is being
         * served on. The device-restore form never sends the field, and it would
         * otherwise wipe every recorded choice on the Hub.
         */
        ...customDomainColumns(parsedForm),
        openPort: servedOpenPort(parsedForm),
        exposedLocal: parsedForm.exposedLocal ?? !!appInfo.exposable,
        exposureMode: getEffectiveExposureMode(parsedForm),
        isVisibleOnGuestDashboard,
        enableAuth: requiresHubLogin(parsedForm),
        ...autoRestartColumn(parsedForm),
      });
      await this.claimCustomDomainIntent(installRecord.id, parsedForm.customDomain);
    }

    this.sseService.emit('app', { event: 'status_change', appUrn, appStatus: 'installing' });
    void this.emitInstallQueueUpdate();

    const requestId = crypto.randomUUID();
    const appId = installRecord.id;
    const recordExposedLocal = exposedLocal ?? installRecord.exposedLocal ?? !!appInfo.exposable;

    // A cancel that came while the row was being written. Nothing is queued yet, so settle it here.
    if (cancelHeld()) {
      // A row this install retried goes back to failed; one it created is deleted.
      const retry = retriesRow ? { rowId: installRecord.id, rewritten: true } : null;
      return this.endInstallCancelledBeforeQueue(appUrn, retry, requestId);
    }

    // Register the operation BEFORE publishing so a cancel arriving during the publish->dequeue
    // window (tier-A) can be honoured. Cleared in invokeCommand's finally.
    this.registerDispatchedCommand(appUrn, requestId, 'install');

    this.appEventsQueue
      .publish({ appUrn, command: 'install', requestId, form: { ...parsedForm, skipRun } })
      .then(async (raw) => {
        const { success, message, cancelled, movedHostPort } = raw as z.output<typeof appEventResultSchema>;
        // Cancellation is finalized worker-side in invokeCommand (record deleted + install_cancelled
        // emitted), independent of this RPC reply. Nothing to do here — avoids a double delete/SSE/toast.
        if (cancelled) {
          return;
        }
        if (success) {
          this.logger.info(`App ${appUrn} installed successfully`);
          const claimed = this.operationRegistry.claimCompletion(appUrn, requestId);
          if (claimed) {
            await this.appRepository.updateAppById(appId, { status: 'running' });
            this.sseService.emit('app', { event: 'install_success', appUrn, appStatus: 'running', movedHostPort });

            if (recordExposedLocal || (appInfo.exposable && !exposedLocal)) {
              await this.syncExposure();
            }
          }
          void this.emitInstallQueueUpdate();
        } else {
          const isRpcTimeout = /timed out|RPC_TIMEOUT/i.test(message);
          if (isRpcTimeout) {
            // The image pull/compose can outlast the RPC. Keep 'installing' and let the worker finalize
            // the terminal status itself (markInstallSucceeded on success, handleFailedResult on failure).
            this.logger.warn(
              `Install RPC timed out for ${appUrn}; the worker is still finishing and will finalize the result. Keeping the app in 'installing' for now.`,
            );
            return;
          }

          // Publish failed without the command running (queue unavailable/overflow/invalid event), so
          // the worker never finalized — clear the registry and finalize here. finalizeFailedInstall is
          // guarded on status, so it's a no-op if the worker already finalized.
          this.operationRegistry.clear(appUrn, requestId);
          const latest = await this.appRepository.getAppById(appId).catch(() => null);
          // Publisher fallback: no invokeCommand `finally` ran, so emit the install-queue update here.
          await this.finalizeFailedInstall(latest, appUrn, raw as z.output<typeof appEventResultSchema>, { emitQueueUpdate: true });
        }
      })
      .catch((err) => {
        // A publish rejection (invalid event data, etc.) or a throw inside the completion handler
        // means invokeCommand never ran (or didn't finish) for this op — clear the registry entry so
        // a stale 'queued' operation can't linger and keep /cancel returning 'cancelled_queued'.
        this.operationRegistry.clear(appUrn, requestId);
        this.logLifecycleHandlerError('install', appUrn, err);
      });

    return { requestId };
  }

  /**
   * Stop an app by its ID
   */
  public async stopApp(params: { appUrn: AppUrn; actor: LifecycleActor }) {
    // Marked as stopping the app, which a managed key at `write` may do to any app; see `managedKeyMayOperate`.
    await this.assertActorMay(params.actor, params.appUrn, 'stop', { stopsApp: true });
    return this.withOperationClaim(params.appUrn, 'stop', () => this.dispatchStop(params.appUrn));
  }

  private async dispatchStop(appUrn: AppUrn) {
    const app = await this.appRepository.getAppByUrn(appUrn);

    if (!app) {
      throw new TranslatableError('APP_ERROR_APP_NOT_FOUND', { id: appUrn }, HttpStatus.NOT_FOUND);
    }

    if (isPortExposeApp(app.config)) {
      this.logger.debug(`Ignoring stop for port-expose workload ${appUrn}`);
      return { requestId: crypto.randomUUID() };
    }

    this.refuseWhileQueueUnavailable(appUrn, 'stop');
    await this.appRepository.updateAppById(app.id, { status: 'stopping' });
    this.sseService.emit('app', { event: 'status_change', appUrn, appStatus: 'stopping' });

    const requestId = crypto.randomUUID();
    this.registerDispatchedCommand(appUrn, requestId, 'stop');
    this.publishRegistered(appUrn, requestId, { command: 'stop', appUrn, requestId, form: app.config })
      .then(async (raw) => {
        const { success, message, errorCode, errorDetail, settingsPath } = raw as z.output<typeof appEventResultSchema>;
        if (success) {
          await this.settleCommandOutcome({
            appId: app.id,
            appUrn,
            requestId,
            command: 'stop',
            success: true,
            successOutcome: {
              status: 'stopped',
              event: 'stop_success',
              afterApply: async () => {
                this.logger.info(`App ${appUrn} stopped successfully`);
                try {
                  const { PortExposeService } = await import('../custom-apps/port-expose.service');
                  const portExposeService = this.moduleRef.get(PortExposeService, { strict: false });
                  await portExposeService?.syncPortExposeRoutes().catch(() => undefined);
                } catch (err) {
                  this.logger.warn(`Port-expose route sync skipped after stop for ${appUrn}: ${err instanceof Error ? err.message : String(err)}`);
                }

                if (app.exposedLocal || app.exposureMode === 'cloudflare' || app.exposureMode === 'tailscale') {
                  await this.syncExposure();
                }
              },
            },
          });
        } else {
          this.logger.error(`Failed to stop app ${appUrn}: ${message}`);
          await this.settleCommandOutcome({
            appId: app.id,
            appUrn,
            requestId,
            command: 'stop',
            success: false,
            message,
            errorCode,
            errorDetail,
            settingsPath,
            failureOutcome: {
              status: this.statusAfterFailedCommand(errorCode, app.status, 'running'),
              event: 'stop_error',
              notifyEvent: 'stop_error',
              failurePhase: 'stop',
            },
          });
        }
      })
      .catch((err) => this.logLifecycleHandlerError('stop', appUrn, err));

    return { requestId };
  }

  /**
   * Not claimed like every other command: this is the way out of a stop hung on Docker, so it must
   * get through while that stop still holds the app. It registers over it.
   */
  public async forceStopApp(params: { appUrn: AppUrn }) {
    const { appUrn } = params;
    const app = await this.appRepository.getAppByUrn(appUrn);

    if (!app) {
      throw new TranslatableError('APP_ERROR_APP_NOT_FOUND', { id: appUrn }, HttpStatus.NOT_FOUND);
    }

    const runtimeHealth = await this.appRuntimeMonitor.getAppRuntimeHealth(appUrn);
    if (!runtimeHealth.forceStopEligible) {
      throw new TranslatableError('APP_FORCE_STOP_NOT_AVAILABLE', {}, HttpStatus.CONFLICT);
    }

    const release = await this.mutex.acquire(appUrn);
    const requestId = crypto.randomUUID();
    // Over a live entry, as the way out of a stop hung on Docker, but not over another caller's claim.
    this.registerDispatchedCommand(appUrn, requestId, 'stop', { takesOverClaim: false });

    try {
      await this.appRepository.updateAppById(app.id, { status: 'stopping' });
      this.sseService.emit('app', { event: 'status_change', appUrn, appStatus: 'stopping' });

      try {
        const result = await this.dockerService.forceStopApp(appUrn);
        await this.settleCommandOutcome({
          appId: app.id,
          appUrn,
          requestId,
          command: 'stop',
          success: true,
          successOutcome: {
            status: 'stopped',
            event: 'stop_success',
            afterApply: async () => {
              this.logger.warn(`App ${appUrn} force-stopped successfully`, result);
              if (app.exposedLocal) {
                await this.syncExposure();
              }
            },
          },
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        this.logger.error(`Failed to force-stop app ${appUrn}: ${message}`);
        await this.settleCommandOutcome({
          appId: app.id,
          appUrn,
          requestId,
          command: 'stop',
          success: false,
          message,
          failureOutcome: {
            status: app.status,
            event: 'stop_error',
            notifyEvent: 'stop_error',
            failurePhase: 'stop',
          },
        });
        throw new TranslatableError('APP_ACTION_FAILED_TO_RESOLVE', { error: message }, HttpStatus.INTERNAL_SERVER_ERROR);
      }
    } finally {
      release();
    }

    return { requestId };
  }

  /**
   * Restart an app by its ID.
   *
   * `heldClaim`: a claim on the app the caller took for this restart before it changed what the restart
   * applies (`updateAppConfig`). The restart goes out under it, so no other operation gets in between,
   * and hands it back if it doesn't go out.
   */
  public async restartApp(params: { appUrn: AppUrn; skipPull?: boolean; actor: LifecycleActor; heldClaim?: symbol }) {
    const { heldClaim, ...restart } = params;
    if (typeof heldClaim === 'symbol') {
      try {
        await this.assertActorMay(restart.actor, restart.appUrn, 'restart');
        return await this.dispatchRestart(restart);
      } finally {
        // Nothing to hand back once the restart is registered: it took the claim over.
        this.operationRegistry.releaseClaim(restart.appUrn, heldClaim);
      }
    }
    await this.assertActorMay(restart.actor, restart.appUrn, 'restart');
    const waitForApp = restart.actor.kind === 'system' && RESTARTS_THAT_WAIT_FOR_THE_APP.has(restart.actor.reason);
    return this.withOperationClaim(restart.appUrn, 'restart', (waited) => this.dispatchRestart({ ...restart, onlyIfUp: waited }), { waitForApp });
  }

  /** `onlyIfUp`: a Hub restart that waited for another operation; see {@link stoppedWhileWaiting}. */
  private async dispatchRestart(params: { appUrn: AppUrn; skipPull?: boolean; actor: LifecycleActor; onlyIfUp?: boolean }) {
    const { appUrn, skipPull } = params;
    const app = await this.appRepository.getAppByUrn(appUrn);

    if (!app) {
      throw new TranslatableError('APP_ERROR_APP_NOT_FOUND', { id: appUrn }, HttpStatus.NOT_FOUND);
    }

    if (params.onlyIfUp && this.stoppedWhileWaiting(appUrn, app.status)) {
      // A stopped app serves nothing, so a purge a config save left due goes now. See `updateAppConfig`.
      void this.exposureSyncService.purgeEdgeCacheIfDue(appUrn);
      // Names no operation: nothing was queued.
      return { requestId: crypto.randomUUID() };
    }

    /*
     * A restart a person or a key asks for shares Start's entitlement policy: restart is `down`
     * then `up --force-recreate`, so ungated it brought back an app Start had refused. Checked here,
     * before the status flips to `restarting`, because a refusal that reaches the queue settles as
     * `restart_error` with status `stopped` while the containers go on running.
     *
     * The Hub's own restarts are not gated. Every one of them re-provisions an app that is already
     * running (a credential rotation, a saved config, an inference or custom-domain change), and
     * `HubAccessService` says what a refused one costs: the app stays up "with revoked credentials".
     * `restartAllApps` restarts only running apps, so its per-app `sweep` cannot revive a refused one.
     */
    if (params.actor.kind !== 'system') {
      await this.moduleRef.get(MarketplaceEntitlementService, { strict: false })?.assertForStart(appUrn);
    }

    this.refuseWhileQueueUnavailable(appUrn, 'restart');
    await this.appRepository.updateAppById(app.id, { status: 'restarting' });
    this.sseService.emit('app', { event: 'status_change', appUrn, appStatus: 'restarting' });

    const requestId = crypto.randomUUID();
    this.registerDispatchedCommand(appUrn, requestId, 'restart');
    const form = this.lifecycleCommandForm(app.config, { skipPull, stopIfNotUp: params.actor.kind !== 'system' });
    // Taken here, not when it settles: a restart dispatched before the save runs the old login, and its purge would come too early.
    const purgeEdgeCacheWhenSettled = this.exposureSyncService.takeEdgeCachePurgeDue(appUrn);
    // Until the queue answers, the containers that were up are still the old ones.
    let keptOldContainers = !STATUSES_MEANING_NOT_RUNNING.has(app.status);
    this.publishRegistered(appUrn, requestId, { command: 'restart', appUrn, requestId, statusBefore: app.status, form })
      .then(async (raw) => {
        const { success, message, errorCode, errorDetail, settingsPath, serviceFailure, movedHostPort, warningCode, rolledBack, cancelled } =
          raw as z.output<typeof appEventResultSchema>;
        keptOldContainers = keptOldContainers && keptContainersAfter({ success, errorCode, rolledBack });
        if (cancelled) {
          // Settled by the worker (`finalizeCancelledStart`).
          return;
        }
        if (success) {
          this.logger.info(`App ${appUrn} restarted successfully`);
          await this.settleCommandOutcome({
            appId: app.id,
            appUrn,
            requestId,
            command: 'restart',
            success: true,
            movedHostPort,
            successOutcome: {
              status: 'running',
              event: 'restart_success',
              warningCode,
              clearPendingRestart: true,
              configAtDispatch: app.config,
            },
          });
        } else {
          this.logger.error(`Failed to restart app ${appUrn}: ${message}`);
          await this.settleCommandOutcome({
            appId: app.id,
            appUrn,
            requestId,
            command: 'restart',
            success: false,
            message,
            errorCode,
            errorDetail,
            settingsPath,
            serviceFailure,
            movedHostPort,
            failureOutcome: {
              status: this.statusAfterFailedCommand(errorCode, app.status, 'stopped', rolledBack),
              event: 'restart_error',
              notifyEvent: 'restart_error',
              failurePhase: 'restart',
            },
          });
        }
      })
      .finally(() => (purgeEdgeCacheWhenSettled ? this.sendTakenEdgeCachePurge(appUrn, keptOldContainers) : undefined))
      .catch((err) => this.logLifecycleHandlerError('restart', appUrn, err));

    return { requestId };
  }

  /**
   * Start an app and wait for the queue worker to finish.
   *
   * {@link startApp} resolves once the command is published; this variant is for callers
   * (such as post-update restart) that must not proceed until the app reaches a terminal
   * start outcome.
   *
   * `onlyRecreateChanged` leaves containers whose definition is unchanged running instead of
   * recreating them (see `startComposeCommand`).
   */
  /** `waitForApp`: wait for an operation under way rather than be refused, as the restarts in `RESTARTS_THAT_WAIT_FOR_THE_APP` do. */
  public async startAppAndWait(params: {
    appUrn: AppUrn;
    skipPull?: boolean;
    onlyRecreateChanged?: boolean;
    waitForApp?: boolean;
  }): Promise<boolean> {
    return this.withOperationClaim(params.appUrn, 'start', () => this.startAndWaitClaimed(params), { waitForApp: params.waitForApp });
  }

  private async startAndWaitClaimed(params: { appUrn: AppUrn; skipPull?: boolean; onlyRecreateChanged?: boolean }): Promise<boolean> {
    const { appUrn, skipPull, onlyRecreateChanged } = params;
    const app = await this.appRepository.getAppByUrn(appUrn);

    if (!app) {
      throw new TranslatableError('APP_ERROR_APP_NOT_FOUND', { id: appUrn }, HttpStatus.NOT_FOUND);
    }

    await this.appRepository.updateAppById(app.id, { status: 'starting' });
    this.sseService.emit('app', { event: 'status_change', appUrn, appStatus: 'starting' });

    const requestId = crypto.randomUUID();
    this.registerDispatchedCommand(appUrn, requestId, 'start');
    const raw = await this.publishRegistered(appUrn, requestId, {
      appUrn,
      command: 'start',
      requestId,
      statusBefore: app.status,
      form: this.lifecycleCommandForm(app.config, { skipPull, onlyRecreateChanged }),
    });
    const { success, message, errorCode, errorDetail, settingsPath, serviceFailure, movedHostPort, warningCode, rolledBack, cancelled } =
      raw as z.output<typeof appEventResultSchema>;

    if (cancelled) {
      // Settled by the worker (`finalizeCancelledStart`).
      return false;
    }

    if (success) {
      this.logger.info(`App ${appUrn} started successfully`);
      await this.settleCommandOutcome({
        appId: app.id,
        appUrn,
        requestId,
        command: 'start',
        success: true,
        movedHostPort,
        successOutcome: {
          status: 'running',
          event: 'start_success',
          warningCode,
          clearPendingRestart: true,
          configAtDispatch: app.config,
          afterApply: async () => {
            /*
             * NOT GATED ON `isProduction`, and that is the fix.
             *
             * This is the only sync that runs AFTER `settleCommandOutcome` has applied the
             * outcome, so it is the only one that sees the app as `running` rather than
             * `starting` — which is exactly the state `reconcileCustomDomains` requires
             * before it will write a binding. Gated on the environment, a custom domain
             * was delivered on an appliance and silently never delivered on a source-dev
             * Hub, so the one path that matters could not be exercised locally at all.
             *
             * A correctness path must not depend on NODE_ENV. The sync is already inert
             * when it has nothing to talk to: `triggerCloudflareSync` returns early, at
             * debug level, for an unregistered device and during a restore.
             */
            if (app.exposedLocal) {
              this.logger.info(`[Cloudflare] App ${appUrn} started and is exposedLocal. Triggering sync.`);
              await this.syncExposure();
            }
          },
        },
      });

      return true;
    }

    this.logger.error(`Failed to start app ${appUrn}: ${message}`);
    await this.settleCommandOutcome({
      appId: app.id,
      appUrn,
      requestId,
      command: 'start',
      success: false,
      message,
      errorCode,
      errorDetail,
      settingsPath,
      serviceFailure,
      movedHostPort,
      failureOutcome: {
        status: this.statusAfterFailedCommand(errorCode, app.status, 'stopped', rolledBack),
        event: 'start_error',
        notifyEvent: 'start_error',
        failurePhase: 'start',
      },
    });

    return false;
  }

  /**
   * Restart an app and WAIT for the compose restart to actually finish.
   *
   * {@link restartApp} resolves as soon as the command is published — its result is
   * handled in a detached `.then` — which is right for a UI action driven by SSE, but
   * useless to a caller that must know whether the container really came back up (the
   * memory-connect key rotation strands an app on a retired key if it does not).
   * Returns whether the restart succeeded; the status/SSE bookkeeping is identical.
   */
  /** `waitForApp`: wait for an operation under way rather than be refused, as the restarts in `RESTARTS_THAT_WAIT_FOR_THE_APP` do. */
  public async restartAppAndWait(params: { appUrn: AppUrn; skipPull?: boolean; waitForApp?: boolean }): Promise<boolean> {
    return this.withOperationClaim(params.appUrn, 'restart', (waited) => this.restartAndWaitClaimed({ ...params, onlyIfUp: waited }), {
      waitForApp: params.waitForApp,
    });
  }

  private async restartAndWaitClaimed(params: { appUrn: AppUrn; skipPull?: boolean; onlyIfUp?: boolean }): Promise<boolean> {
    const { appUrn, skipPull } = params;
    const app = await this.appRepository.getAppByUrn(appUrn);

    if (!app) {
      throw new TranslatableError('APP_ERROR_APP_NOT_FOUND', { id: appUrn }, HttpStatus.NOT_FOUND);
    }

    // Nothing is owed to an app stopped meanwhile: it applies the change when it next starts.
    if (params.onlyIfUp && this.stoppedWhileWaiting(appUrn, app.status)) {
      return true;
    }

    await this.appRepository.updateAppById(app.id, { status: 'restarting' });
    this.sseService.emit('app', { event: 'status_change', appUrn, appStatus: 'restarting' });

    const requestId = crypto.randomUUID();
    this.registerDispatchedCommand(appUrn, requestId, 'restart');
    const raw = await this.publishRegistered(appUrn, requestId, {
      command: 'restart',
      appUrn,
      requestId,
      statusBefore: app.status,
      form: this.lifecycleCommandForm(app.config, { skipPull }),
    });
    const { success, message, errorCode, errorDetail, settingsPath, serviceFailure, movedHostPort, warningCode, rolledBack, cancelled } =
      raw as z.output<typeof appEventResultSchema>;

    if (cancelled) {
      // Settled by the worker (`finalizeCancelledStart`).
      return false;
    }

    if (success) {
      this.logger.info(`App ${appUrn} restarted successfully`);
      await this.settleCommandOutcome({
        appId: app.id,
        appUrn,
        requestId,
        command: 'restart',
        success: true,
        movedHostPort,
        successOutcome: {
          status: 'running',
          event: 'restart_success',
          warningCode,
          clearPendingRestart: true,
          configAtDispatch: app.config,
        },
      });

      return true;
    }

    this.logger.error(`Failed to restart app ${appUrn}: ${message}`);
    await this.settleCommandOutcome({
      appId: app.id,
      appUrn,
      requestId,
      command: 'restart',
      success: false,
      message,
      errorCode,
      errorDetail,
      settingsPath,
      serviceFailure,
      movedHostPort,
      failureOutcome: {
        status: this.statusAfterFailedCommand(errorCode, app.status, 'stopped', rolledBack),
        event: 'restart_error',
        notifyEvent: 'restart_error',
        failurePhase: 'restart',
      },
    });

    return false;
  }

  /**
   * Rewrite an app's env file from its current stored config, without touching its
   * containers.
   *
   * For applying a config change to an app that is DOWN: a stopped app must not be
   * composed up just to pick up an env change, but leaving the file stale is not
   * harmless either — it is how a revoked credential survives on disk, and how an app
   * that is mid-install comes up with the env the installer wrote before the change
   * landed. Returns whether the env was rewritten.
   */
  public async regenerateAppEnv(appUrn: AppUrn): Promise<boolean> {
    const app = await this.appRepository.getAppByUrn(appUrn);

    if (!app) {
      return false;
    }

    const requestId = crypto.randomUUID();
    const { success, message } = await this.appEventsQueue.publish({
      command: 'generate_env',
      appUrn,
      requestId,
      form: app.config,
    });

    if (!success) {
      this.logger.error(`Failed to regenerate env for app ${appUrn}: ${message}`);
    }

    return success;
  }

  /**
   * Lazily resolve MemoryConnectService. The dynamic import + ModuleRef lookup
   * avoids a static module cycle with memory-connect; a resolution failure (module
   * unloadable — `ModuleRef.get` throws rather than returning undefined) is folded
   * into `undefined` so callers can decide how to handle a missing service.
   */
  private async getMemoryConnectService(): Promise<MemoryConnectService | undefined> {
    try {
      const { MemoryConnectService } = await import('../memory-connect/memory-connect.service');
      return this.moduleRef.get(MemoryConnectService, { strict: false }) ?? undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * Refuse to destroy Companion Memory (the shared provider) while other installed
   * apps still hold a live connection to it — uninstalling or resetting it would
   * sever their connections and irrecoverably delete the shared memory store.
   * `force` (an explicit user/agent confirmation) bypasses the guard; non-provider
   * apps are never affected. Fails closed if the memory module can't be resolved:
   * a data-destroying operation must not proceed when the safety check can't run.
   */
  private async assertMemoryProviderNotInUse(appUrn: AppUrn, force: boolean | undefined): Promise<void> {
    if (force || !isMemoryProviderApp({ urn: appUrn })) {
      return;
    }

    const memoryConnect = await this.getMemoryConnectService();

    if (!memoryConnect) {
      // The safety check couldn't run — fail closed with a distinct message
      // rather than pretending "0 apps" via the in-use copy.
      throw new TranslatableError('APP_ERROR_MEMORY_PROVIDER_UNVERIFIABLE', { id: appUrn }, HttpStatus.CONFLICT);
    }

    const consumers = await memoryConnect.listConnectedConsumers();

    if (consumers.length > 0) {
      throw new TranslatableError(
        'APP_ERROR_MEMORY_PROVIDER_IN_USE',
        { id: appUrn, count: String(consumers.length), apps: consumers.map((c) => c.name).join(', ') },
        HttpStatus.CONFLICT,
      );
    }
  }

  /**
   * Uninstall an app by its ID
   */
  public async uninstallApp(params: { appUrn: AppUrn; deleteAllData: boolean; force?: boolean; actor: LifecycleActor }) {
    await this.assertActorMay(params.actor, params.appUrn, 'uninstall');
    return this.withOperationClaim(params.appUrn, 'uninstall', () => this.dispatchUninstall(params));
  }

  private async dispatchUninstall(params: { appUrn: AppUrn; deleteAllData: boolean; force?: boolean }) {
    const { appUrn, deleteAllData, force } = params;
    const app = await this.appRepository.getAppByUrn(appUrn);

    if (!app) {
      throw new TranslatableError('APP_ERROR_APP_NOT_FOUND', { id: appUrn });
    }

    // Guard the shared memory provider before any destructive side effect runs.
    await this.assertMemoryProviderNotInUse(appUrn, force);

    // NOTE: backups are deliberately NOT deleted here — see the uninstall-success
    // arm below. Discarding them before the worker has run would destroy the safety
    // net even when the uninstall subsequently FAILS and the app survives intact.

    await this.appRepository.updateAppById(app.id, { status: 'uninstalling' });
    this.sseService.emit('app', { event: 'status_change', appUrn, appStatus: 'uninstalling' });

    // Revoke any Companion Memory key minted for this app and drop its connection
    // state so access dies with the app. Best-effort — the app is going away
    // regardless. Dispatched OFF the response path: when the app IS the memory
    // provider this re-arms every connected consumer (a container-restart sweep
    // that ran ~28s in a production incident), which must not hold the uninstall
    // HTTP response open (#906). A cleanup miss is non-fatal (the key lapses on
    // its own TTL), so it stays at warn — not the error level the shared
    // completion-handler logger would use.
    void this.getMemoryConnectService()
      .then((memoryConnect) => memoryConnect?.handleUninstall(appUrn))
      .catch((err) => this.logger.warn(`Memory-connect cleanup failed for ${appUrn}: ${err instanceof Error ? err.message : String(err)}`));

    const installedInfo = await this.appFilesManager.getInstalledAppInfo(appUrn);
    const isPortExpose = isPortExposeApp(installedInfo) || isPortExposeApp(app.config);

    const portExposeService = isPortExpose ? await this.portExposeServiceFor(appUrn) : undefined;
    await portExposeService?.beforePortExposeUninstall(appUrn).catch((err) => {
      this.logger.warn(`Port-expose registry cleanup failed for ${appUrn}: ${err instanceof Error ? err.message : String(err)}`);
    });

    const requestId = crypto.randomUUID();
    this.registerDispatchedCommand(appUrn, requestId, 'uninstall');
    this.publishRegistered(appUrn, requestId, { command: 'uninstall', appUrn, requestId, form: app.config, deleteAllData })
      .then(async (raw) => {
        const result = raw as z.output<typeof appEventResultSchema>;
        const { success, message, errorCode, errorDetail, settingsPath } = result;
        if (success) {
          if (!this.operationRegistry.claimCompletion(appUrn, requestId)) {
            return;
          }

          await this.finishUninstall({ appId: app.id, appUrn, result, deleteAllData, portExposeService });
        } else {
          this.logger.error(`Failed to uninstall app ${appUrn}: ${message}`);
          await this.settleCommandOutcome({
            appId: app.id,
            appUrn,
            requestId,
            command: 'uninstall',
            success: false,
            message,
            errorCode,
            errorDetail,
            settingsPath,
            failureOutcome: {
              // One the queue never sent left the app as it was. Any other failure may have stopped it.
              status: errorCode === QUEUE_UNAVAILABLE_CODE ? this.statusAfterFailedCommand(errorCode, app.status, 'stopped') : 'stopped',
              event: 'uninstall_error',
              notifyEvent: 'uninstall_error',
              failurePhase: 'uninstall',
            },
          });
        }
      })
      .catch((err) => this.logLifecycleHandlerError('uninstall', appUrn, err));

    return { requestId };
  }

  private async portExposeServiceFor(appUrn: AppUrn): Promise<PortExposeService | undefined> {
    try {
      const { PortExposeService } = await import('../custom-apps/port-expose.service');
      return this.moduleRef.get(PortExposeService, { strict: false }) ?? undefined;
    } catch (err) {
      this.logger.warn(`Port-expose cleanup unavailable for ${appUrn}: ${err instanceof Error ? err.message : String(err)}`);
      return undefined;
    }
  }

  /**
   * Drops the record of an app whose uninstall went through and tells the pages. The publisher does it when
   * the reply comes, the worker when nobody waits for one any more ({@link finishUninstallNobodyWaitsFor}).
   */
  private async finishUninstall(params: {
    appId: number;
    appUrn: AppUrn;
    result: Pick<z.output<typeof appEventResultSchema>, 'warningCode' | 'warningDetail' | 'appDataLeft'>;
    deleteAllData: boolean;
    portExposeService?: PortExposeService;
    /** Leave the backups where they are and name their folder instead of deleting them. */
    keepBackups?: boolean;
  }): Promise<void> {
    const { appId, appUrn, result, deleteAllData, portExposeService, keepBackups } = params;
    this.logger.info(`App ${appUrn} uninstalled successfully`);

    await this.appRepository.deleteAppById(appId);

    // Carry a non-fatal caveat (e.g. a disk remnant the delete could not
    // remove, #907) so the client can warn instead of a plain success toast.
    // warningDetail carries the host path so the client can show a manual
    // cleanup command. The infra-failure arm of the publish result has neither.
    let { warningCode, warningDetail } = result;
    // A remnant keeps the backups only when the app folder or its data is in it. Without the flag, any
    // remnant does. A user config left on its own doesn't: the data the backups hold is gone (#2628).
    const appDataLeft = result.appDataLeft ?? warningCode === 'APP_UNINSTALL_PARTIAL_REMNANT';

    // Backups follow the user's data choice, and are discarded only now that the
    // app is definitively gone. THREE conditions must hold: the user asked for the
    // live data to go (`deleteAllData`), the uninstall succeeded, and the data wipe
    // was not itself partial. Deleting them before the worker ran destroyed the only
    // means of recovery even when the uninstall then failed (#908) — and discarding
    // them when the wipe demonstrably left data behind would be the same inversion
    // at the other end: the app's data survives on disk while its backups do not.
    if (deleteAllData && !appDataLeft && (await this.backupsLeftBehind(appUrn, keepBackups))) {
      // Never report a clean removal we did not achieve: the user asked for every
      // trace of this app to go, so surface the leftover archives through the same
      // channel #907 uses for disk remnants rather than a warn-level log they will
      // never see. Non-fatal — the app itself IS uninstalled.
      warningCode = 'APP_UNINSTALL_PARTIAL_REMNANT';
      // Point the manual-cleanup command at the BACKUP directory, not the app-data
      // one: this arm fires only when the data wipe already succeeded. A user config
      // the uninstall left keeps its own line, one path per line. Without a detail the
      // client falls back to a generic "some files remain" toast with no path, which is
      // the one thing the user needs.
      warningDetail = [warningDetail, this.backupManager.getAppBackupsHostDir(appUrn)].filter(Boolean).join('\n') || undefined;
    }

    await portExposeService?.afterPortExposeUninstall().catch((err) => {
      this.logger.warn(`Port-expose route cleanup failed for ${appUrn}: ${err instanceof Error ? err.message : String(err)}`);
    });

    const appIntentSyncService = this.appIntentSyncService;
    if (appIntentSyncService) {
      this.fireAndForgetLifecycle('unregister-intents', appUrn, () => appIntentSyncService.unregisterAppIntents(appUrn));
    }

    await this.syncExposure().catch((err) => {
      this.logger.warn(`Post-uninstall Portal sync failed for ${appUrn}: ${err instanceof Error ? err.message : String(err)}`);
    });

    // warningCode/warningDetail were resolved above, before the backup cleanup, so
    // a failed backup delete can escalate the code it carries.
    this.sseService.emit('app', { event: 'uninstall_success', appUrn, appStatus: 'missing', warningCode, warningDetail });
  }

  /** Deletes an uninstalled app's backups, unless they are to be kept, and answers whether any are still there. */
  private async backupsLeftBehind(appUrn: AppUrn, keep = false): Promise<boolean> {
    if (keep) {
      return (await this.backupManager.listBackupsByAppId(appUrn)).length > 0;
    }
    try {
      await this.backupManager.deleteAppBackupsByUrn(appUrn);
      return false;
    } catch (err) {
      this.logger.warn(`Failed to delete backups for ${appUrn}: ${err instanceof Error ? err.message : String(err)}`);
      return true;
    }
  }

  /**
   * Finishes an uninstall in the worker when its publisher is gone, after a Hub restart that cut the command
   * off, or when its wait for the reply ran out. The app stayed listed as installed with nothing behind it
   * (CI-Hub#2376). The claim is refused while the publisher still waits, and while a newer command holds the
   * app. Backups stay, as they always did here, and the notice names their folder.
   */
  private async finishUninstallNobodyWaitsFor(appUrn: AppUrn, deleteAllData: boolean, result: z.output<typeof appEventResultSchema>): Promise<void> {
    const claim = this.operationRegistry.claim(appUrn, 'uninstall');
    if (!claim.claimed) {
      return;
    }
    try {
      const app = await this.appRepository.getAppByUrn(appUrn);
      if (app) {
        const portExposeService = isPortExposeApp(app.config) ? await this.portExposeServiceFor(appUrn) : undefined;
        await this.finishUninstall({ appId: app.id, appUrn, result, deleteAllData, portExposeService, keepBackups: true });
      }
    } catch (err) {
      this.logLifecycleHandlerError('uninstall', appUrn, err);
    } finally {
      this.operationRegistry.releaseClaim(appUrn, claim.token);
    }
  }

  /**
   * Refuses to take a running app down for a backup, a restore or a reset when the start afterwards would fail, because
   * the app sandbox doesn't allow its user config. Nothing starts a stopped app, so for one they go ahead.
   */
  public async assertCanStartAgain(appUrn: AppUrn, status: AppStatus): Promise<void> {
    if (status !== 'running') {
      return;
    }

    const violations = await this.dockerService.userConfigViolations(appUrn);

    if (violations.length > 0) {
      throw new TranslatableError(
        'APP_ERROR_USER_CONFIG_NOT_ALLOWED',
        { id: appUrn, details: describeComposeOverrideViolations(violations) },
        HttpStatus.CONFLICT,
      );
    }
  }

  /**
   * Reset an app by its ID
   */
  public async resetApp(params: { appUrn: AppUrn; force?: boolean; actor: LifecycleActor }) {
    await this.assertActorMay(params.actor, params.appUrn, 'reset');
    return this.withOperationClaim(params.appUrn, 'reset', () => this.dispatchReset(params));
  }

  private async dispatchReset(params: { appUrn: AppUrn; force?: boolean }) {
    const { appUrn, force } = params;
    const app = await this.appRepository.getAppByUrn(appUrn);

    if (!app) {
      throw new TranslatableError('APP_ERROR_APP_NOT_FOUND', { id: appUrn });
    }

    // Reset wipes volumes + app-data — guard the shared memory provider before it runs.
    await this.assertMemoryProviderNotInUse(appUrn, force);
    await this.assertCanStartAgain(appUrn, app.status);

    const appStatusBeforeReset = app?.status;
    await this.appRepository.updateAppById(app.id, { status: 'resetting' });
    this.sseService.emit('app', { event: 'status_change', appUrn, appStatus: 'resetting' });

    const requestId = crypto.randomUUID();
    this.registerDispatchedCommand(appUrn, requestId, 'reset');
    this.publishRegistered(appUrn, requestId, { command: 'reset', appUrn, requestId, form: app.config })
      .then(async (raw) => {
        const { success, message, errorCode, errorDetail, settingsPath } = raw as z.output<typeof appEventResultSchema>;
        if (success) {
          this.logger.info(`App ${appUrn} reset successfully`);
          await this.settleCommandOutcome({
            appId: app.id,
            appUrn,
            requestId,
            command: 'reset',
            success: true,
            successOutcome: {
              status: 'stopped',
              event: 'reset_success',
              afterApply: async () => {
                if (appStatusBeforeReset === 'running') {
                  // Part of the reset the caller was authorized for: the app only comes back to how it was.
                  this.fireAndForgetLifecycle('start-after-reset', appUrn, () =>
                    this.startApp({ appUrn, actor: { kind: 'system', reason: 'start-after-reset' } }),
                  );
                }
              },
            },
          });
        } else {
          this.logger.error(`Failed to reset app ${appUrn}: ${message}`);
          const restoredStatus = appStatusBeforeReset ?? 'stopped';
          await this.settleCommandOutcome({
            appId: app.id,
            appUrn,
            requestId,
            command: 'reset',
            success: false,
            message,
            errorCode,
            errorDetail,
            settingsPath,
            failureOutcome: {
              status: restoredStatus,
              event: 'reset_error',
              notifyEvent: 'reset_error',
              failurePhase: 'reset',
            },
          });
        }
      })
      .catch((err) => this.logLifecycleHandlerError('reset', appUrn, err));

    return { requestId };
  }

  /** `isSavedForm`: the form is the app's own saved one, whose settings are texts already (see `settingTexts`). */
  public async updateAppConfig(params: { appUrn: AppUrn; form: unknown; actor: LifecycleActor; isSavedForm?: boolean }) {
    const { appUrn, form } = params;

    await this.assertActorMayApplyForm(params.actor, appUrn, form, 'configure');

    const parsedFormResult = appFormSchema.safeParse(form);

    if (!parsedFormResult.success) {
      throw new TranslatableError('SYSTEM_ERROR_INVALID_BODY', undefined, HttpStatus.BAD_REQUEST, { cause: parsedFormResult.error });
    }
    const parsedForm = normalizeSubmittedForm(parsedFormResult.data);

    // Snapshot of what the REQUEST asked for, used by the validation below. Everything written to
    // the row further down must read `parsedForm` instead: the production-exposed guard, the
    // non-exposable reset and the edge-auth defaulting all mutate it after this point.
    const { exposed, domain, port } = parsedForm;

    // Prevent exposing to internet in production - use exposedLocal with Cloudflare tunnel instead
    const { isProduction } = this.config.getConfig();
    if (isProduction && exposed) {
      this.logger.warn(`App ${appUrn} attempted to use exposed=true in production, disabling`);
      parsedForm.exposed = false;
      parsedForm.domain = undefined;
    }

    if (exposed && !domain) {
      throw new TranslatableError('APP_ERROR_DOMAIN_REQUIRED_IF_EXPOSE_APP');
    }

    if (domain && !validator.isFQDN(domain)) {
      throw new TranslatableError('APP_ERROR_DOMAIN_NOT_VALID');
    }

    const app = await this.appRepository.getAppByUrn(appUrn);

    if (!app) {
      throw new TranslatableError('APP_ERROR_APP_NOT_FOUND', { id: appUrn });
    }

    const appInfo = await this.appFilesManager.getInstalledAppInfo(appUrn);

    if (!appInfo) {
      throw new TranslatableError('APP_ERROR_APP_NOT_FOUND', { id: appUrn });
    }

    // Before the comparison below, so a setting left as it was reads as unchanged.
    if (!params.isSavedForm) {
      const change = { saved: app.config, installs: false };
      Object.assign(parsedForm, await settingTexts(this.appFilesManager, appUrn, appInfo.form_fields, parsedForm, change));
    }

    // An app that is not exposable offers no choice of mode, so there is none to keep.
    if (appInfo.exposable) {
      keepStoredExposure(parsedForm, parsedFormResult.data, app.config);
    }

    // A save that leaves the port out keeps the one the app is on, as a reinstall does
    // (`buildInstallRowPatch`). It would fall back to the listing's below, which is the port a move left
    // because another program holds it. A custom app's config.json keeps its internal port, so its host
    // port is on the row (`allocateCustomAppHostPort`). A form that never named a port still follows its listing.
    const keptPort = extractAppUrn(appUrn).appStoreId === '_user' ? app.port : storedFormPort(app.config);
    if (parsedForm.port === undefined && typeof keptPort === 'number') {
      parsedForm.port = keptPort;
    }

    // Before the comparison below: a form that opens the port would change the name the app keeps.
    if (appInfo.force_expose) {
      publishForcedExposure(parsedForm);
    }

    // An update that does not mention the login keeps the app's stored choice: a client that PATCHes
    // some other field must not turn back on a login the operator switched off, and an unchanged
    // value keeps hasConfigChanged from restarting the app. Undecided stays undecided, which is on
    // (`requiresHubLogin`).
    if (parsedForm.enableAuth === undefined) {
      parsedForm.enableAuth = (app.config as { enableAuth?: boolean } | null | undefined)?.enableAuth;
    }
    // The same for ports the operator opened on the network (`publishesHostPortsOnNetwork`).
    if (parsedForm.portOnNetwork === undefined) {
      parsedForm.portOnNetwork = (app.config as { portOnNetwork?: boolean } | null | undefined)?.portOnNetwork;
    }
    // And for paths the operator let through without the login.
    if (parsedForm.publicPaths === undefined) {
      parsedForm.publicPaths = (app.config as { publicPaths?: string[] } | null | undefined)?.publicPaths;
    }
    // And for the guest dashboard, before the comparison below.
    keepGuestVisibility(parsedForm, app);

    // Before the comparison below, so a choice this app can never be served on
    // does not read as a change and restart it for nothing.
    dropUnservableCustomDomain(parsedForm, appInfo.exposable);

    /*
     * Compare the custom-domain choice against the row, not the snapshot.
     *
     * `config` is what was last saved; `custom_domain_intent` is what the app
     * currently asks for, and the Hub changes it on its own — clearing it when
     * the organization disconnects the domain, or when another app claims it.
     * Deciding "nothing changed" from the snapshot alone means a person who
     * re-picks a domain the Hub had cleared submits a form identical to the
     * stored one, gets a success toast, and has their choice dropped on the
     * floor — every time, with no way to tell.
     *
     * `undefined` still says nothing: a caller that omits the field is not asking
     * for a change and must not force a restart.
     */
    const customDomainChanged =
      parsedForm.customDomain !== undefined &&
      (normalizeStoredHostname(parsedForm.customDomain) !== normalizeStoredHostname(app.customDomainIntent) ||
        /*
         * ⚠ COMPARED AGAINST THE BINDING TOO, NOT ONLY THE INTENT.
         *
         * A domain bound from CI-Cloud rather than from this dialog leaves the
         * app SERVING one with no intent recorded — `custom_domain` set,
         * `custom_domain_intent` null. Asking for the platform address then
         * submits `''`, which normalizes to null and matches the null intent, so
         * "nothing changed" returned before anything could act on it and the
         * release never ran. The one case the field exists for was the one case
         * that could not reach it.
         */
        (parsedForm.customDomain === '' && normalizeStoredHostname(app.customDomain) !== null) ||
        /*
         * ⚠ AND THE CONFIRMATION IS ITSELF A CHANGE.
         *
         * `toStoredConfig` deliberately keeps `customDomainTakeover` out of the
         * snapshot, so `hasConfigChanged` cannot see it; comparing only hostnames
         * meant a save whose ONLY new information was the operator answering the
         * takeover question — re-picking the domain already recorded as the intent
         * and confirming the move this time — matched on every term, short-circuited
         * at "no changes detected", and returned a success toast having written
         * nothing. The bind pass then read the unwritten `false` as a refusal and
         * cleared the choice: the same defect this fixes on the install path,
         * arriving through the settings dialog instead.
         *
         * Compared against what `customDomainColumns` would actually write rather
         * than against the raw form field, so the two cannot disagree about what an
         * answer with no choice attached means.
         */
        (!!parsedForm.customDomain && parsedForm.customDomainTakeover === true) !== (app.customDomainTakeover === true));

    // A save that repeats such an app's stored form still has to move it off the route it names.
    const leavesRoute = storedOnForbiddenRoute(appInfo, app);

    const settingsChanged =
      this.hasConfigChanged(normalizeConfigForCompare((app.config ?? {}) as Record<string, unknown>), toStoredConfig(parsedForm)) ||
      customDomainChanged ||
      leavesRoute;
    /*
     * ⚠ SAVED ON ITS OWN, AND BEFORE THE EARLY RETURN BELOW.
     *
     * `toStoredConfig` keeps this setting out of the snapshot so flipping it never
     * restarts the app — which also means flipping ONLY it compares as "no
     * changes", and returns before the row write further down. Writing it here is
     * what lets a person turn automatic restarts on or off without taking the app
     * down to do it.
     */
    const autoRestart = autoRestartColumn(parsedForm);
    if (autoRestart.autoRestartOnDomainChange !== undefined && autoRestart.autoRestartOnDomainChange !== app.autoRestartOnDomainChange) {
      await this.appRepository.updateAppById(app.id, autoRestart);
    }

    if (!settingsChanged) {
      // Nothing to apply, but a legacy form re-submitted by a version bump is still public through
      // `exposedLocal` on a row that says local. Writing the mode restarts nothing.
      const servedMode = getEffectiveExposureMode(parsedForm);
      if ((app.exposureMode || 'local') !== servedMode) {
        await this.appRepository.updateAppById(app.id, { exposureMode: servedMode });
      }
      this.logger.debug(`App ${appUrn} config update skipped — no changes detected`);
      return { requestId: crypto.randomUUID() };
    }

    if (!appInfo.exposable) {
      // Read from parsedForm, not the destructured copies taken at the top of this method: both
      // the production-exposed guard above and the stored-choice inheritance have since mutated it,
      // so the stale copies would make this warning describe the REQUEST rather than what is
      // actually being reset.
      if (keepOnThisMachineOnly(parsedForm)) {
        this.logger.warn(`App ${appUrn} is not exposable, resetting proxy settings`);
      }
    }

    if (getEffectiveExposureMode(parsedForm) !== 'cloudflare') {
      parsedForm.publicDomain = undefined;
    }

    if (appInfo.force_expose && !servesForcedExposure(parsedForm)) {
      throw new TranslatableError('APP_ERROR_APP_FORCE_EXPOSED', { id: appUrn }, HttpStatus.BAD_REQUEST);
    }

    if (exposed && domain) {
      const appsWithSameDomain = await this.appRepository.getAppsByDomain(domain, app.id);

      if (appsWithSameDomain.length > 0) {
        throw new TranslatableError('APP_ERROR_DOMAIN_ALREADY_IN_USE', { domain, id: appsWithSameDomain[0]?.appName });
      }
    }

    const routingSubdomain = uniqueRoutingLocalSubdomain(parsedForm);
    assertNotHubSubdomain(parsedForm, routingSubdomain, isPortExposeApp(appInfo) || isPortExposeApp(app.config));
    if (routingSubdomain) {
      const appsWithSameLocalSubdomain = await this.appRepository.getAppsByLocalSubdomain(routingSubdomain, app.id);

      if (appsWithSameLocalSubdomain.length > 0) {
        throw new TranslatableError('APP_ERROR_LOCAL_SUBDOMAIN_ALREADY_IN_USE', {
          subdomain: routingSubdomain,
          id: appsWithSameLocalSubdomain[0]?.appName,
        });
      }
    }

    if (publishesHostPort(parsedForm) && port && !leavesRoute) {
      const appsWithSamePort = await this.appRepository.getAppsByPort(port, app.id);

      if (appsWithSamePort.length > 0) {
        throw new TranslatableError(
          'APP_ERROR_PORT_ALREADY_IN_USE',
          { port: port.toString(), id: appsWithSamePort[0]?.appName },
          HttpStatus.CONFLICT,
        );
      }
      // Only a port the save moves to. An app can already sit on a port another app holds in the table
      // (`migrateExistingPortAllocations` leaves that as it is). Every save sends its port again.
      if (port !== app.port) {
        await this.refusePortAllocatedToAnotherApp(appUrn, port);
      }
    }

    // If the app is currently running, it restarts below so the new environment variables take effect.
    const runningStatuses = ['running', 'starting', 'restarting'] as const;
    const restartsApp = runningStatuses.includes(app.status as (typeof runningStatuses)[number]);
    /*
     * A running app is held from here, before the save writes what its restart applies, until that
     * restart is queued. The row has the Hub login on from the write below, while the running
     * containers were made without it until the restart replaces them. The status sync takes down an
     * app routed without a login it has on unless an operation holds it
     * (`AppStatusSyncService.takeDownIfRoutedWithoutLogin`). The save waits on the Portal before the
     * restart goes out, long enough for a sync to land in between. While another operation holds the
     * app, that one keeps it and the restart waits for it as before.
     */
    const hold = restartsApp ? this.operationRegistry.claim(appUrn, 'restart') : undefined;
    let heldClaim = hold?.claimed ? hold.token : undefined;
    try {
      /*
       * ── STOP SERVING IT, BEFORE ANYTHING ELSE IS WRITTEN ─────────────────────
       *
       * The picker's "use the platform address", acted on rather than merely
       * recorded. See {@link releaseClearedCustomDomain} for why this runs on the
       * save that asked for it rather than in a heartbeat, why it runs after every
       * refusal above, and why it clears the choice in the same write that clears
       * the binding — which has to land before `generate_env` is published, because
       * env generation reads the ROW and not the form.
       */
      await this.releaseClearedCustomDomain(appUrn, parsedForm, app);

      const requestId = crypto.randomUUID();
      const { success, message } = await this.appEventsQueue.publish({
        command: 'generate_env',
        appUrn,
        requestId,
        form: parsedForm,
      });

      if (!success) {
        this.logger.error(`Failed to update app ${appUrn}: ${message}`);
        throw new TranslatableError('APP_ERROR_APP_FAILED_TO_UPDATE', { id: appUrn }, HttpStatus.INTERNAL_SERVER_ERROR, { cause: message });
      }

      await this.recordMainPort(appUrn, parsedForm.port ?? appInfo.port);

      const changed = await this.appRepository.updateAppById(app.id, {
        // `parsedForm`, not the request snapshot: the row must record what was actually applied.
        // Reading the snapshot here wrote `exposed: true` (and kept the domain) for a request the
        // production guard or the non-exposable reset had just disabled — disagreeing with the
        // `config` blob stored in this same call, which does carry the corrected form.
        exposed: parsedForm.exposed ?? false,
        exposedLocal: parsedForm.exposedLocal ?? false,
        // What compose runs the form as: a legacy form's `exposedLocal` is Public Web, not This Machine Only.
        exposureMode: getEffectiveExposureMode(parsedForm),
        openPort: servedOpenPort(parsedForm),
        port: parsedForm.port ?? appInfo.port,
        domain: parsedForm.domain ?? null,
        localSubdomain: parsedForm.localSubdomain ?? null,
        publicDomain: parsedForm.publicDomain ?? null,
        /*
         * Absent is not clear here. Every field beside this one is rewritten from
         * the form on every save, because the settings dialog sends all of them.
         * `customDomain` is sent only by a client that knows about custom domains,
         * so treating an omitted field as "clear it" would let an older client — or
         * any caller that patches one setting — silently unbind a domain the
         * customer is being served on. The empty string is a real instruction: it
         * is what the picker sends for "use the platform address".
         */
        ...customDomainColumns(parsedForm),
        config: toStoredConfig(parsedForm),
        // A form that leaves it out keeps the app's (`keepGuestVisibility` above).
        isVisibleOnGuestDashboard: parsedForm.isVisibleOnGuestDashboard ?? false,
        enableAuth: requiresHubLogin(parsedForm),
        maxBackups: parsedForm.maxBackups ?? null,
      });

      await this.claimCustomDomainIntent(app.id, parsedForm.customDomain);

      const { appName, appStoreId } = extractAppUrn(appUrn);
      // The row as it was published: the sync judged it by its stored form, not its columns.
      const routingChanged = didPublicRoutingIdentityChange(
        publicRoutingSnapshotOf(app as AppPublicRoutingSnapshot),
        parsedForm,
        appName,
        appStoreId,
        resolveHubPublicDomainRoot(this.config.getConfig()),
      );

      if (!changed?.pendingRestart) {
        await this.appRepository.updateAppById(app.id, { pendingRestart: settingsChanged });
      }

      // Sync tunnel/DNS state with Companion Portal.
      this.logger.info(`[Cloudflare] Config updated for ${appUrn}. Triggering state sync.`);
      await this.syncExposureAfterRoutingChange(appUrn, routingChanged);

      /*
       * The Hub login now covers what the app's public address served without it. Cloudflare may still
       * hold copies of those answers and hand them to anyone, so they are purged once the app runs with
       * the login: before that, the old container could fill the cache again. A stopped app serves
       * nothing, so its purge goes now. So does one for an app another operation holds, but that
       * operation was sent the old form (an update) or still has the old container up (a stop), so the
       * purge also stays due for the start or restart that next applies the save.
       */
      const purgeEdgeCache =
        publishesCloudflarePublicRoute(publicRoutingSnapshotOf(app as AppPublicRoutingSnapshot)) &&
        publishesCloudflarePublicRoute(parsedForm) &&
        hubLoginCoversMore(app.config as Parameters<typeof hubLoginCoversMore>[0], parsedForm);

      // The restart is fire-and-forget: the config write has already succeeded at this point.
      if (restartsApp) {
        this.logger.info(`App ${appUrn} is running — triggering automatic restart after config update`);
        if (purgeEdgeCache) {
          this.exposureSyncService.markEdgeCachePurgeDue(appUrn);
        }
        // The restart has the hold from here: it takes it over once queued, or hands it back.
        const restartClaim = heldClaim;
        heldClaim = undefined;
        // Part of the save the caller was authorized for: the app only picks up the config they saved.
        this.fireAndForgetLifecycle('restart-after-config-update', appUrn, async () => {
          try {
            return await this.restartApp({
              appUrn,
              skipPull: true,
              actor: { kind: 'system', reason: 'restart-after-config-update' },
              ...(restartClaim ? { heldClaim: restartClaim } : {}),
            });
          } catch (error) {
            // No restart went out, so the old container may still serve without the login. Purge now,
            // and keep the purge due for the restart that finally puts the login in front of it.
            if (this.exposureSyncService.isEdgeCachePurgeDue(appUrn)) {
              await this.exposureSyncService.purgeEdgeCache(appUrn);
            }
            throw error;
          }
        });
      } else if (purgeEdgeCache) {
        if (app.status === 'stopping' || !STATUSES_MEANING_NOT_RUNNING.has(app.status)) {
          this.exposureSyncService.markEdgeCachePurgeDue(appUrn);
        }
        this.fireAndForgetLifecycle('purge-edge-cache-after-config-update', appUrn, () => this.exposureSyncService.purgeEdgeCache(appUrn));
      }

      return { requestId };
    } finally {
      // A save that failed before its restart went out lets the app go.
      if (heldClaim) {
        this.operationRegistry.releaseClaim(appUrn, heldClaim);
      }
    }
  }

  /**
   * Refuse a port the port manager gave another app. The check on the rows beside this one can't see
   * an `addPorts` mapping or the main port of an app that isn't publishing it right now. Either would
   * fail that app's next start if this one took the port. Two allocations hold nothing a next start
   * needs: one a removal could not give back, which names an app with no row, and a main allocation
   * whose app has left that port, as an exposed port's save does until the next boot corrects the table.
   */
  private async refusePortAllocatedToAnotherApp(appUrn: AppUrn, port: number): Promise<void> {
    const holder = await this.moduleRef.get(PortManagerService, { strict: false })?.getPortHolder(port);
    if (!holder || holder.appUrn === appUrn) {
      return;
    }
    const holderApp = await this.appRepository.getAppByUrn(holder.appUrn as AppUrn);
    if (!holderApp || (holder.label === 'main' && holderApp.port !== port)) {
      return;
    }
    const { appName } = extractAppUrn(holder.appUrn as AppUrn);
    throw new TranslatableError('APP_ERROR_PORT_ALREADY_IN_USE', { port: port.toString(), id: appName }, HttpStatus.CONFLICT);
  }

  /**
   * Keep the port manager's table on the port a save or reinstall just gave the app's row. What is held
   * by another app was refused above, unless it was taken since or the app doesn't publish the port. The
   * row then wins: a start refused on that port moves the app (`moveMainPortOffHostConflict`). So does a
   * table it could not write: the save or reinstall still goes through and the boot backfill corrects it.
   */
  private async recordMainPort(appUrn: AppUrn, port: number | undefined): Promise<void> {
    if (port === undefined) {
      return;
    }
    try {
      if ((await this.moduleRef.get(PortManagerService, { strict: false })?.setMainPort(appUrn, port)) === false) {
        this.logger.warn(`Port ${port} of ${appUrn} is already allocated, so its main allocation stays as it was`);
      }
    } catch (error) {
      this.logger.warn(`Could not record port ${port} of ${appUrn}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /**
   * Sync exposure state for all apps — Cloudflare + Tailscale in parallel
   */
  private async syncExposure(options?: ExposureSyncOptions) {
    await this.exposureSyncService.syncExposurePublic(options);
  }

  /**
   * Syncs once after a save, with the app under the address it has now
   * (`ExposureSyncService.syncExposureAfterRoutingChange`).
   */
  private async syncExposureAfterRoutingChange(appUrn: AppUrn, routingChanged: boolean) {
    await this.exposureSyncService.syncExposureAfterRoutingChange(appUrn, routingChanged);
  }

  /**
   * Public wrapper for syncExposure — used by AppsService.resolveAppAvailability
   */
  public async syncExposurePublic(options?: ExposureSyncOptions) {
    return this.exposureSyncService.syncExposurePublic(options);
  }

  /** Reconcile Tailscale Serve for all Private VPN apps (no Cloudflare sync). */
  public async syncTailscaleExposurePublic() {
    return this.exposureSyncService.syncTailscaleExposurePublic();
  }

  public async triggerCloudflareSync(options?: ExposureSyncOptions) {
    return this.exposureSyncService.triggerCloudflareSync(options);
  }

  public async updateApp(params: { appUrn: AppUrn; performBackup: boolean; actor: LifecycleActor }) {
    await this.assertActorMay(params.actor, params.appUrn, 'update');
    return this.withOperationClaim(params.appUrn, 'update', () => this.dispatchUpdate(params));
  }

  private async dispatchUpdate(params: { appUrn: AppUrn; performBackup: boolean }) {
    const { appUrn, performBackup } = params;
    const app = await this.appRepository.getAppByUrn(appUrn);

    if (!app) {
      throw new TranslatableError('APP_ERROR_APP_NOT_FOUND', { id: appUrn });
    }

    // For CI Marketplace (ci_cloud_api) apps, the periodic catalog sync only carries
    // metadata (and compose for free apps). Download the full, freshly published app
    // bundle before updating — mirrors installApp — so the update installs the new
    // version rather than whatever is in the local repo copy.
    const { appStoreId, appName } = extractAppUrn(appUrn);
    const store = await this.appStoreService.getAppStoreBySlug(appStoreId);
    if (store && store.type === 'ci_cloud_api') {
      const result = await this.repoHelpers.downloadAppFiles(store.url, store.slug, appName);
      if (!result.success) {
        throw this.describePortalBundleFailure(appUrn, 'update', result).error;
      }
    }

    // Check the target after download and before writing the row or asking a worker to stop the app.
    const target = await this.marketplaceService.getAppUpdateInfo(appUrn);
    assertMinimumHubVersion(appUrn, target?.minHubVersion, this.config.getConfig().version, this.logger);

    await this.appRepository.updateAppById(app.id, { status: 'updating' });

    const appStatusBeforeUpdate = app.status;
    // The command starts the new version of such an app, so the start below must run for the same set.
    const wasRunning = !STATUSES_MEANING_NOT_RUNNING.has(appStatusBeforeUpdate);
    this.sseService.emit('app', { event: 'status_change', appUrn, appStatus: 'updating' });

    const requestId = crypto.randomUUID();
    this.registerDispatchedCommand(appUrn, requestId, 'update');
    this.publishRegistered(appUrn, requestId, {
      command: 'update',
      appUrn,
      requestId,
      statusBeforeUpdate: appStatusBeforeUpdate,
      form: app.config,
      performBackup,
      wasRunning,
    })
      .then(async (raw) => {
        const { success, message, errorCode, errorDetail, settingsPath, rolledBack, cancelled } = raw as z.output<typeof appEventResultSchema>;
        if (cancelled) {
          // Settled by the worker (`finalizeCancelledUpdate`), which knows where the app landed.
          return;
        }
        if (success) {
          if (!this.operationRegistry.claimCompletion(appUrn, requestId)) {
            return;
          }

          // The update still holds the app while it reapplies the config, in the same step it settled
          // its entry: a command sent meanwhile took the app and the start below was refused, leaving
          // the updated app stopped. Handed back right before that start claims the app itself.
          const followUp = this.operationRegistry.claim(appUrn, 'update');
          const restoredStatus = wasRunning ? 'stopped' : appStatusBeforeUpdate;
          try {
            const appInfo = await this.appFilesManager.getInstalledAppInfo(appUrn);

            // The new version is in, so a refused re-apply is not a failed update. It left the app on
            // Updating with its version unrecorded until the status sync gave up on it.
            let settingsReapplied = true;
            try {
              // Part of the update the caller was already authorized for; not a new decision.
              await this.updateAppConfig({ appUrn, form: app.config, isSavedForm: true, actor: { kind: 'system', reason: 'update-reapply' } });
            } catch (err) {
              settingsReapplied = false;
              // A refusal's message is only its translation key. The port and the app holding it are in its response.
              this.logger.warn(
                `App ${appUrn} updated, but its settings were not re-applied:`,
                err instanceof HttpException ? err.getResponse() : err,
              );
            }
            await this.appRepository.updateAppById(app.id, { version: appInfo?.cihub_app_version, status: restoredStatus });
            this.sseService.emit('app', {
              event: 'update_success',
              appUrn,
              appStatus: restoredStatus,
              ...(settingsReapplied ? {} : { warningCode: 'APP_UPDATE_SETTINGS_NOT_REAPPLIED' }),
            });
            this.agentNotifyService?.notify('update_success', { appUrn }, 'info');
          } finally {
            if (followUp.claimed) {
              this.operationRegistry.releaseClaim(appUrn, followUp.token);
            }
          }

          if (wasRunning) {
            // The update command already started the new version and waited for its health check, so
            // this start must not recreate what it started: it records the app as running and applies
            // only what changed since, such as settings the update re-applied. A force-recreate here
            // restarted the app seconds after its first start, which cut Uptime Kuma 2's data
            // conversion off half-way and left it crash-looping.
            // The update command pulled the images before it stopped anything, so the start does not
            // need to ask for them again (it only matters for an app that always force-pulls).
            await this.startAppAndWait({ appUrn, skipPull: true, onlyRecreateChanged: true });
          }
        } else {
          this.logger.error(`Failed to update app ${appUrn}: ${message}`);
          // A failed update that put the previous version back left it running if it was running, and one the queue
          // never sent (no free worker, RabbitMQ down) did not touch it. Anything else is only known to be stopped.
          const untouched = rolledBack === true || errorCode === QUEUE_UNAVAILABLE_CODE;
          const restoredStatus = untouched ? appStatusBeforeUpdate : wasRunning ? 'stopped' : appStatusBeforeUpdate;
          await this.settleCommandOutcome({
            appId: app.id,
            appUrn,
            requestId,
            command: 'update',
            success: false,
            message,
            errorCode,
            errorDetail,
            settingsPath,
            rolledBack: untouched || rolledBack,
            failureOutcome: {
              status: restoredStatus,
              event: 'update_error',
              notifyEvent: 'update_error',
              failurePhase: 'update',
            },
          });
        }
      })
      .catch((err) => this.logLifecycleHandlerError('update', appUrn, err));

    return { requestId };
  }

  /*
   * Each *-all sweep asks `actorMay` of its own actor for every app, and hands the single-app call for
   * an app it admitted the Hub as actor, for `sweep`: that call is a step of a decision already made,
   * and asking WhoIs again would double the sweep's Portal round trips for the same answer.
   */
  async updateAllApps(actor: LifecycleActor): Promise<void> {
    const installedApps = await this.appsService.getInstalledApps();
    type InstalledApp = Awaited<ReturnType<typeof this.appsService.getInstalledApps>>[number];
    const availableUpdates: InstalledApp[] = installedApps.filter((item: InstalledApp) => hasUpdateAvailableForInstalledApp(item));

    for (const { app } of availableUpdates) {
      try {
        const appUrn = createAppUrn(app.appName, app.appStoreSlug);
        if (!(await this.actorMay(actor, appUrn, 'update'))) {
          continue;
        }
        await this.updateApp({ appUrn, performBackup: true, actor: { kind: 'system', reason: 'sweep' } });
      } catch (e) {
        this.logger.error(`Failed to update app ${app.id}`, e);
      }
    }
  }

  /**
   * Brings every running app in line with what this Hub version generates, after a version change.
   * An app the old version was starting or restarting when it stopped counts as running
   * ({@link STATUSES_A_HUB_RESTART_INTERRUPTS}).
   *
   * Each app's compose file and `app.env` are regenerated, then compose runs `up` WITHOUT
   * `--force-recreate`. Compose recreates a service only when its resolved definition differs
   * from the container's config-hash label, and that hash covers everything the Hub regenerates
   * here: image, labels, mounts, networks, and environment including `env_file` contents.
   * Measured locally with compose v5.5.1: an `env_file` edit and an interpolation-variable edit
   * each recreated the container, an unchanged `up` reported "Running" and kept the container ID,
   * and an edited bind-mounted file did not recreate. With the bundled compose 2.40.0, a
   * `--dry-run` of this `up` inside the Hub on beta-max (2026-09-17) recreated nothing: every
   * long-running ci-memory service and OpenClaw reported "Running". Stopped containers are pruned
   * while the compose directory is prepared, so they are created fresh, and containers stuck in
   * `restarting` are removed first (see `removeRestartingAppContainers`).
   *
   * It used to force-recreate. On beta-max (2026-09-17) the boot on 0.2.71 ran
   * `up --detach --force-recreate` for ci-memory (ten containers) and OpenClaw. The one input
   * compose cannot see, a bind-mounted file whose contents changed, is not something the Hub
   * rewrites on this path; it rewrites only the compose file and `app.env`.
   */
  async restartRunningApps() {
    const apps = await this.appRepository.getApps();
    type AppFromDb = Awaited<ReturnType<typeof this.appRepository.getApps>>[number];
    const runningApps = apps.filter((app: AppFromDb) => app.status === 'running' || STATUSES_A_HUB_RESTART_INTERRUPTS.has(app.status));

    (async () => {
      // A boot can come before RabbitMQ has connected, and every start is refused until it has. Wait for it
      // rather than fail each start at once. If it never connects, the apps are left as they are.
      if (runningApps.length > 0 && !(await this.waitForAppEventsQueue(QUEUE_RECONNECT_WAIT_MS))) {
        this.logger.warn(
          `RabbitMQ did not connect within ${QUEUE_RECONNECT_WAIT_MS / 60_000} minutes, so ${runningApps.length} running, starting or restarting app(s) were not restarted.`,
        );
        return;
      }
      for (const app of runningApps) {
        try {
          const appUrn = createAppUrn(app.appName, app.appStoreSlug);
          await this.startApp({ appUrn, skipPull: true, onlyRecreateChanged: true, actor: { kind: 'system', reason: 'bootstrap-restart' } });
        } catch (e) {
          this.logger.error(`Failed to start app ${app.id}`, e);
        }
      }
    })();
  }

  async startAllApps(actor: LifecycleActor) {
    const apps = await this.appRepository.getApps();
    type AppFromDb = Awaited<ReturnType<typeof this.appRepository.getApps>>[number];
    const stoppedApps = apps.filter((app: AppFromDb) => app.status === 'stopped');

    (async () => {
      for (const app of stoppedApps) {
        try {
          const appUrn = createAppUrn(app.appName, app.appStoreSlug);
          if (!(await this.actorMay(actor, appUrn, 'start'))) {
            continue;
          }
          await this.startApp({ appUrn, skipPull: true, actor: { kind: 'system', reason: 'sweep' } });
        } catch (e) {
          this.logger.error(`Failed to start app ${app.id}`, e);
        }
      }
    })();
  }

  async stopAllApps(actor: LifecycleActor) {
    const apps = await this.appRepository.getApps();
    type AppFromDb = Awaited<ReturnType<typeof this.appRepository.getApps>>[number];
    const runningApps = apps.filter((app: AppFromDb) => app.status === 'running');

    (async () => {
      for (const app of runningApps) {
        try {
          const appUrn = createAppUrn(app.appName, app.appStoreSlug);
          if (!(await this.actorMay(actor, appUrn, 'stop', { stopsApp: true }))) {
            continue;
          }
          await this.stopApp({ appUrn, actor: { kind: 'system', reason: 'sweep' } });
        } catch (e) {
          this.logger.error(`Failed to stop app ${app.id}`, e);
        }
      }
    })();
  }

  async restartAllApps(actor: LifecycleActor) {
    const apps = await this.appRepository.getApps();
    type AppFromDb = Awaited<ReturnType<typeof this.appRepository.getApps>>[number];
    const runningApps = apps.filter((app: AppFromDb) => app.status === 'running');

    (async () => {
      for (const app of runningApps) {
        try {
          const appUrn = createAppUrn(app.appName, app.appStoreSlug);
          if (!(await this.actorMay(actor, appUrn, 'restart'))) {
            continue;
          }
          await this.restartApp({ appUrn, actor: { kind: 'system', reason: 'sweep' } });
        } catch (e) {
          this.logger.error(`Failed to restart app ${app.id}`, e);
        }
      }
    })();
  }

  /**
   * Restart the running apps whose marketplace listing is categorized as "ai" (or that declare an
   * inference mapping) and for which `shouldRestart` answers true, so they pick up a regenerated
   * inference env. Fire-and-forget: restarts run in the background so the caller isn't blocked.
   *
   * There is no way to restart them all: a restart makes an app's containers anew, so only an app whose
   * env is out of date gets one. The inference refresh passes its staleness check here.
   */
  async restartAiApps(options: { trigger: string; shouldRestart: (appUrn: AppUrn) => Promise<boolean> }) {
    const apps = await this.appRepository.getApps();
    type AppFromDb = Awaited<ReturnType<typeof this.appRepository.getApps>>[number];
    const runningApps = apps.filter((app: AppFromDb) => app.status === 'running');

    await Promise.all(
      runningApps.map(async (app) => {
        const appUrn = createAppUrn(app.appName, app.appStoreSlug);
        try {
          const info = await this.marketplaceService.getAppInfoFromAppStore(appUrn);
          const inferenceMapping = info?.hub_integration?.inference;
          const hasInferenceIntegration = inferenceMapping && Object.keys(inferenceMapping).length > 0;
          if (!info?.categories?.includes('ai') && !hasInferenceIntegration) {
            return;
          }
          if (!(await options.shouldRestart(appUrn))) {
            return;
          }
          this.logger.info(`Restarting AI app ${appUrn} after ${options.trigger}`);
          // Awaited so a refused restart (the queue is down) is logged here for this app instead of rejecting restartAiApps as a whole.
          return await this.restartApp({ appUrn, actor: { kind: 'system', reason: 'inference-env-refresh' } });
        } catch (e) {
          this.logger.error(`Failed to restart AI app ${app.id}`, e);
        }
      }),
    );
  }

  private reportAppFailure(appUrn: AppUrn, phase: AppFailurePhase, message: string, errorCode?: string, serviceFailure?: AppServiceFailure): void {
    // Container logs are app-controlled and may contain arbitrary private data. Keep them in the
    // permission-gated app failure details, but send only the structured reason to telemetry.
    const telemetryMessage = serviceFailure ? describeAppServiceFailure({ ...serviceFailure, logLine: undefined }) : message;
    this.errorReportingService?.reportAppFailure({ appUrn, phase, message: telemetryMessage, errorCode });
  }

  /**
   * Turn a failed Portal bundle fetch into the error the caller throws, and report it first.
   *
   * The user sees a translation key: the one `downloadAppFiles` chose when Portal's status had a
   * meaning of its own (401/402/403, or a refusal about the organization), else `COMMON_AN_ERROR_OCCURRED`. Everything else about the
   * failure — `timeout of 20000ms exceeded`, `Failed to fetch app files: 503 …` — used to stop
   * here: it was replaced by that key before being reported, so every non-auth Portal failure
   * reached Sentry as `COMMON_AN_ERROR_OCCURRED`, unclassified, with the cause only in a log on
   * the device (#1912). The reason now travels as the report's message, the error's `cause`, and
   * the SSE `errorDetail`; the key stays what is rendered.
   */
  private describePortalBundleFailure(
    appUrn: AppUrn,
    phase: 'install' | 'update',
    result: { message: string; errorCode?: string },
  ): { messageKey: keyof typeof messages; detail: string | undefined; error: TranslatableError } {
    const reason = result.message || 'unknown error';
    const isKey = Object.hasOwn(messages, reason);
    const messageKey = (isKey ? reason : 'COMMON_AN_ERROR_OCCURRED') as keyof typeof messages;
    // A key is already the whole story and would read as noise in a tooltip.
    const detail = isKey ? undefined : reason;

    this.logger.error(`Portal bundle fetch failed for ${appUrn} (${phase}${result.errorCode ? `, ${result.errorCode}` : ''}): ${reason}`);
    this.reportAppFailure(appUrn, phase, reason, result.errorCode);

    const error = new TranslatableError(messageKey, undefined, HttpStatus.BAD_GATEWAY, detail ? { cause: new Error(detail) } : undefined);

    return { messageKey, detail, error };
  }

  /**
   * Refuse a start, stop, or restart before recording anything for it while the
   * queue cannot take the command. On core-4 (2026-09-17) a restart sent with
   * RabbitMQ down returned 201, the publish failed at once, and the app was
   * marked `stopped` although no docker action ran and both containers kept
   * running. A 503 tells the caller the command never started.
   */
  private refuseWhileQueueUnavailable(appUrn: AppUrn, command: 'start' | 'stop' | 'restart'): void {
    const reason = this.appEventsQueue.unavailableReason();
    if (reason === undefined) {
      return;
    }

    this.logger.warn(`Refusing to ${command} ${appUrn}: ${reason}`);
    throw new TranslatableError('APP_ERROR_QUEUE_UNAVAILABLE', { command }, HttpStatus.SERVICE_UNAVAILABLE);
  }

  /**
   * The status a failed start, stop, or restart implies, which it settles on when Docker cannot
   * say what the app is (`AppStatusSyncService.statusAfterFailure`). A command the queue
   * never took ran no docker action, so the app is still in the status it had
   * before, as is one the command refused before it touched a container (`rolledBack`:
   * a host-device check, CI-Hub#2376). Any other failure keeps the status that failure
   * implies. The readiness gate cannot catch every such failure: a connection flagged ready whose
   * channels are dead (core-14, 2026-09-17) fails the publish with no channel opened.
   *
   * Only `running` and `stopped` are restored. A transitional status belongs to the
   * operation this command just replaced in the registry, whose completion is now
   * dropped as superseded, so restoring `backing_up` (a backup resuming its app) or
   * `restarting` (a public-route repair) would leave a spinner nothing settles. The
   * status sync skips transitional rows for its grace period, and it runs on the
   * queue that just failed.
   *
   * A failed install stays one when a start sent to it through the API fails too: `stopped` would take
   * away its Retry install and send the next retry through Start, past install's port handling.
   */
  private statusAfterFailedCommand(
    errorCode: string | undefined,
    statusBefore: AppStatus,
    statusOnFailure: AppStatus,
    rolledBack?: boolean,
  ): AppStatus {
    if (statusBefore === 'install_failed') {
      return statusBefore;
    }
    const settled = statusBefore === 'running' || statusBefore === 'stopped';
    return (errorCode === QUEUE_UNAVAILABLE_CODE || rolledBack) && settled ? statusBefore : statusOnFailure;
  }

  /**
   * Run a lifecycle command's dispatch with the app claimed for it, or refuse the command with a 409
   * that says what the app is busy with.
   *
   * The one place every command (and `BackupsService`) goes through after its grant check. Each
   * entry method used to register over whatever held the app: a start, stop, restart, reset or update
   * sent during an uninstall took the uninstall's slot, its completion was dropped as superseded and
   * the row stayed behind with no containers.
   */
  async withOperationClaim<T>(
    appUrn: AppUrn,
    command: OperationCommand,
    run: (waited: boolean) => Promise<T>,
    options: { waitForApp?: boolean } = {},
  ): Promise<T> {
    let claim = this.operationRegistry.claim(appUrn, command);
    let waited = false;
    if (!claim.claimed && options.waitForApp) {
      waited = true;
      claim = await this.waitForOperationClaim(appUrn, command, claim.busy.command);
    }
    if (!claim.claimed) {
      this.logger.info(`[lifecycle] ${command} for ${appUrn} refused: ${claim.busy.command} is still under way`);
      throw this.operationBusyError(appUrn, claim.busy.command);
    }

    try {
      return await run(waited);
    } finally {
      this.operationRegistry.releaseClaim(appUrn, claim.token);
    }
  }

  /**
   * Hold an app for a change that only reaches it through a restart, such as revoking its
   * credentials: the app is claimed before `run` changes anything, and the restart `run` is handed
   * applies the change under that claim. While another operation holds the app this is refused with
   * the usual 409 and nothing is changed.
   *
   * Revoking first and then waiting for the app to restart onto the change left it running on the
   * revoked credentials for as long as the operation holding it lasted, and kept the request open as
   * long: past about 100 s the public address answered 524 while the Hub went on rotating.
   */
  async withAppHeld<T>(appUrn: AppUrn, run: (app: HeldApp) => Promise<T>): Promise<T> {
    return this.withOperationClaim(appUrn, 'restart', () => run(this.heldApp(appUrn)));
  }

  /**
   * Has an app whose data was found in two places go on with `data` (`AppFilesManager.askForData`). A
   * running app is restarted for it, since its data can only change while it is down. Any other app
   * changes over when it next starts.
   */
  async useData(appUrn: AppUrn, data: DataSide): Promise<{ restarting: boolean }> {
    return this.withAppHeld(appUrn, async (held) => {
      const app = await this.appRepository.getAppByUrn(appUrn);
      if (!app) {
        throw new TranslatableError('APP_ERROR_APP_NOT_FOUND', { id: appUrn }, HttpStatus.NOT_FOUND);
      }
      const changes = await this.appFilesManager.askForData(appUrn, data);
      if (changes === null) {
        throw new TranslatableError('APP_ERROR_OTHER_DATA_GONE', {}, HttpStatus.NOT_FOUND);
      }
      if (!changes || app.status !== 'running') {
        return { restarting: false };
      }
      await held.restart({ reason: 'use-other-data' });
      return { restarting: true };
    });
  }

  /**
   * {@link withAppHeld} for work that can wait for its next round, such as a sweep's key rotation:
   * `{ busy }` while another operation holds the app, with nothing run.
   */
  async withAppHeldUnlessBusy<T>(appUrn: AppUrn, run: (app: HeldApp) => Promise<T>): Promise<{ result: T } | { busy: OperationCommand }> {
    const claim = this.operationRegistry.claim(appUrn, 'restart');
    if (!claim.claimed) {
      return { busy: claim.busy.command };
    }
    try {
      return { result: await run(this.heldApp(appUrn)) };
    } finally {
      this.operationRegistry.releaseClaim(appUrn, claim.token);
    }
  }

  private heldApp(appUrn: AppUrn): HeldApp {
    let restarted = false;
    const once = () => {
      if (restarted) {
        // The first restart took the claim over: a second would register over it.
        throw new Error(`${appUrn} was already restarted under this hold`);
      }
      restarted = true;
    };
    return {
      restart: async ({ skipPull, reason }) => {
        once();
        const actor: LifecycleActor = { kind: 'system', reason };
        await this.assertActorMay(actor, appUrn, 'restart');
        return this.dispatchRestart({ appUrn, skipPull, actor });
      },
      restartAndWait: async ({ skipPull }) => {
        once();
        return this.restartAndWaitClaimed({ appUrn, skipPull });
      },
    };
  }

  /**
   * Sends the purge a start or restart took at dispatch (`takeEdgeCachePurgeDue`) once it settles: with
   * the new Hub login, or stopped. One that kept the old containers running did neither, and they go on
   * filling Cloudflare's cache without the login, so the purge is noted again for the command that
   * replaces them. See `updateAppConfig`.
   */
  private async sendTakenEdgeCachePurge(appUrn: AppUrn, keptOldContainers: boolean): Promise<void> {
    await this.exposureSyncService.purgeEdgeCache(appUrn);
    if (keptOldContainers) {
      this.exposureSyncService.markEdgeCachePurgeDue(appUrn);
    }
  }

  /**
   * Whether an app a Hub restart waited for is no longer up. The restart was decided while the app
   * ran, and what it waited behind may have stopped it: a person's Stop, or a start that failed.
   * Restarting it then brought back an app someone had just stopped. Its env is regenerated when it
   * next starts, so the change the restart was for is not lost.
   */
  private stoppedWhileWaiting(appUrn: AppUrn, status: AppStatus): boolean {
    if (!STATUSES_MEANING_NOT_RUNNING.has(status)) {
      return false;
    }
    this.logger.info(`[lifecycle] restart for ${appUrn} not run: it is ${status} now, and picks the change up when it next starts`);
    return true;
  }

  /**
   * Claim the app for `command` once the operation that holds it lets go, waking whenever its slot
   * empties and at least every few seconds. Bounded by the time an operation can hold an app at all
   * (`staleAfterMs`): past that the holder no longer counts and the claim goes through.
   */
  private async waitForOperationClaim(appUrn: AppUrn, command: OperationCommand, busy: OperationCommand): Promise<OperationClaim> {
    this.logger.info(`[lifecycle] ${command} for ${appUrn} waits for the ${busy} under way`);
    const deadline = Date.now() + this.operationRegistry.staleAfterMs();
    for (;;) {
      const remaining = deadline - Date.now();
      if (remaining > 0) {
        await this.operationRegistry.whenMaybeFree(appUrn, Math.min(remaining, OPERATION_WAIT_POLL_MS));
      }
      const claim = this.operationRegistry.claim(appUrn, command);
      if (claim.claimed || remaining <= 0) {
        return claim;
      }
    }
  }

  /**
   * Publish a command the registry already holds the app for. A publish that rejects (an event the
   * queue's schema refuses) reaches no worker and no completion handler, so nothing would settle the
   * entry and it held the app for the whole stale window. It is cleared here and the error goes on.
   */
  private publishRegistered(appUrn: AppUrn, requestId: string, event: z.input<typeof appEventSchema>) {
    return this.appEventsQueue.publish(event).catch((error: unknown) => {
      this.operationRegistry.clear(appUrn, requestId);
      throw error;
    });
  }

  /**
   * Resolves true once the app-events queue can take a command, polling on the backoff of the
   * QUEUE_RECONNECT_* constants. Resolves false when it still cannot after `waitMs`.
   */
  private async waitForAppEventsQueue(waitMs: number): Promise<boolean> {
    const deadline = Date.now() + waitMs;
    let delay = QUEUE_RECONNECT_FIRST_DELAY_MS;
    while (this.appEventsQueue.unavailableReason() !== undefined) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        return false;
      }
      await new Promise((resolve) => setTimeout(resolve, Math.min(delay, remaining)));
      delay = Math.min(delay * 2, QUEUE_RECONNECT_MAX_DELAY_MS);
    }
    return true;
  }

  /**
   * Publish a start. While the queue refuses it because RabbitMQ is still connecting, wait for the queue
   * (waitForAppEventsQueue) and publish it again, until the queue takes it or QUEUE_RECONNECT_WAIT_MS has
   * passed. Only the refusal the queue makes before it sends anything (QUEUE_UNAVAILABLE_CODE, see
   * queue.entity.ts) is repeated, so the start cannot run twice. A refusal while the queue reports itself
   * ready is returned at once, as before.
   */
  private async publishStartWhenQueueUp(appUrn: AppUrn, requestId: string, event: z.input<typeof appEventSchema>) {
    const deadline = Date.now() + QUEUE_RECONNECT_WAIT_MS;
    let raw = (await this.publishRegistered(appUrn, requestId, event)) as z.output<typeof appEventResultSchema>;
    while (!raw.success && raw.errorCode === QUEUE_UNAVAILABLE_CODE && this.appEventsQueue.unavailableReason() !== undefined) {
      if (!(await this.waitForAppEventsQueue(Math.max(deadline - Date.now(), 0)))) {
        break;
      }
      raw = (await this.publishRegistered(appUrn, requestId, event)) as z.output<typeof appEventResultSchema>;
    }
    return raw;
  }

  private operationBusyError(appUrn: AppUrn, busy: OperationCommand): TranslatableError {
    return new TranslatableError(OPERATION_BUSY_MESSAGES[busy], { id: extractAppUrn(appUrn).appName }, HttpStatus.CONFLICT);
  }

  private registerDispatchedCommand(appUrn: AppUrn, requestId: string, command: OperationCommand, options?: { takesOverClaim?: boolean }): void {
    this.operationRegistry.register(
      appUrn,
      {
        requestId,
        command,
        tier: this.cancellabilityTierFor(command),
      },
      options,
    );
  }

  private cancellabilityTierFor(command: OperationCommand): CancellabilityTier {
    switch (command) {
      case 'install':
      case 'start':
      case 'stop':
      case 'restart':
      case 'generate_env':
        return 'safe';
      case 'update':
      case 'reset':
        return 'before_ponr';
      case 'uninstall':
      case 'backup':
      case 'restore':
        return 'non_cancellable';
    }
  }

  private async settleCommandOutcome(params: {
    appId: number;
    appUrn: AppUrn;
    requestId: string;
    command: OperationCommand;
    success: boolean;
    message?: string;
    errorCode?: string;
    errorDetail?: string;
    settingsPath?: string;
    serviceFailure?: z.output<typeof appEventResultSchema>['serviceFailure'];
    /** The host port the command moved the app off and onto, which the person is told about. If it then failed, the row stays on the new one. */
    movedHostPort?: HostPortMove;
    /** A failed update only: whether the app is back on the version it had. `undefined` when that isn't known, as after a reply that never came. */
    rolledBack?: boolean;
    successOutcome?: {
      status: AppStatus;
      event: AppOutcomeSseEvent;
      /** A caveat of a command that worked, which the person is told about in place of the plain success. */
      warningCode?: string;
      clearPendingRestart?: boolean;
      /**
       * The config the command was dispatched with. A restart owed for settings saved after that
       * (while the app was starting, say) is still owed, so it is not cleared then.
       */
      configAtDispatch?: unknown;
      afterApply?: () => Promise<void>;
    };
    failureOutcome?: {
      status: AppStatus;
      event: AppOutcomeSseEvent;
      notifyEvent: string;
      failurePhase: AppFailurePhase;
      notifySeverity?: 'high' | 'info';
    };
  }): Promise<boolean> {
    // The app stays claimed while the outcome is written: a command waiting for it (see
    // `waitForOperationClaim`) would otherwise write its own status before this one lands.
    const settling = this.operationRegistry.settleCompletion(params.appUrn, params.requestId);
    if (!settling) {
      this.logger.debug(`[lifecycle] Superseded ${params.command} completion for ${params.appUrn} (req=${params.requestId})`);
      return false;
    }

    if (params.success && params.successOutcome) {
      try {
        const clearPendingRestart =
          params.successOutcome.clearPendingRestart &&
          (await this.configUnchangedSince(params.appId, params.appUrn, params.successOutcome.configAtDispatch, params.movedHostPort));
        await this.appRepository.updateAppById(params.appId, {
          status: params.successOutcome.status,
          ...(clearPendingRestart ? { pendingRestart: false } : {}),
        });
        this.sseService.emit('app', {
          event: params.successOutcome.event,
          appUrn: params.appUrn,
          appStatus: params.successOutcome.status,
          warningCode: params.successOutcome.warningCode,
          movedHostPort: params.movedHostPort,
        });
      } finally {
        // Before `afterApply`, whose own restarts (a custom domain bound meanwhile) need the app.
        this.operationRegistry.releaseClaim(params.appUrn, settling);
      }
      if (params.successOutcome.afterApply) {
        await params.successOutcome.afterApply();
      }
      return true;
    }

    if (!params.success && params.failureOutcome) {
      let status = params.failureOutcome.status;
      try {
        // How far the command got is only a guess. Docker knows what it left running.
        status = await this.appStatusSync.statusAfterFailure(params.appUrn, status);
        await this.appRepository.updateAppById(params.appId, { status });
      } finally {
        this.operationRegistry.releaseClaim(params.appUrn, settling);
      }
      this.sseService.emit('app', {
        event: params.failureOutcome.event,
        appUrn: params.appUrn,
        appStatus: status,
        ...failureForEveryone(params),
        errorCode: params.errorCode,
        settingsPath: params.settingsPath,
        movedHostPort: params.movedHostPort,
        rolledBack: params.rolledBack,
      });
      this.agentNotifyService?.notify(
        params.failureOutcome.notifyEvent,
        { appUrn: params.appUrn, rolledBack: params.rolledBack },
        params.failureOutcome.notifySeverity ?? 'high',
      );
      this.reportAppFailure(
        params.appUrn,
        params.failureOutcome.failurePhase,
        params.message ?? 'Unknown error',
        params.errorCode,
        params.serviceFailure,
      );
      return true;
    }

    this.operationRegistry.releaseClaim(params.appUrn, settling);
    return true;
  }

  /**
   * Whether the app's stored config is still the one a command was dispatched with. Settings saved
   * while a start ran were not in it, so the restart they asked for is still owed. A move rewrites the
   * stored port and declared app base URLs, so those changes don't count (`configAfterMove`). Other
   * settings that happen to contain the moved port still count as saves the app hasn't taken up.
   */
  private async configUnchangedSince(appId: number, appUrn: AppUrn, configAtDispatch: unknown, move?: HostPortMove): Promise<boolean> {
    if (configAtDispatch === undefined) {
      return true;
    }

    try {
      const current = await this.appRepository.getAppById(appId);
      if (!current) {
        return true;
      }
      const storedPort = (current.config as { port?: unknown } | null)?.port;
      if (move && storedPort !== undefined && storedPort !== move.to) {
        return false;
      }
      let baseUrlFields: string[] = [];
      if (move) {
        try {
          const installedInfo = await this.appFilesManager.getInstalledAppInfo(appUrn);
          if (!installedInfo) {
            return false;
          }
          baseUrlFields = (installedInfo?.form_fields ?? []).filter((field) => field.type === 'app_base_url').map((field) => field.env_variable);
        } catch {
          // Without the field declarations, we cannot distinguish the port's base-URL rewrite from
          // a concurrent save. Keep the restart owed rather than clearing it on uncertain state.
          return false;
        }
      }
      const comparable = (config: unknown) => JSON.stringify(move ? configAfterMove(config, move, baseUrlFields) : (config ?? null));
      return comparable(current.config) === comparable(configAtDispatch);
    } catch {
      // Unknown: clear it, as before this check existed.
      return true;
    }
  }
  /**
   * Record a custom-domain choice, and take it off any app that held it before.
   *
   * A domain serves exactly one app. Two rows naming the same one turns every
   * sync into a tug of war — whichever binds last takes it, the delivery
   * reconcile unbinds the loser, the loser becomes a candidate again, and both
   * apps carry a restart badge forever. The picker deliberately offers a domain
   * that is already serving something (naming the app beside it), because moving
   * one is legitimate; this is what makes the move a move rather than a fight.
   *
   * Only `custom_domain_intent` moves. The app that lost the choice keeps
   * serving on the hostname Companion Portal actually wired until Portal says
   * otherwise, which it does on the sync after the new binding lands.
   *
   * Best-effort: a failure here leaves a duplicate choice, which the bind pass
   * then refuses to act on rather than flapping over. Failing the install for it
   * would be worse than the state it prevents.
   */
  /**
   * ═══════════════════════════════════════════════════════════════════════════
   * STOP SERVING THE DOMAIN WHEN THE PICKER ASKED FOR THE PLATFORM ADDRESS
   * ═══════════════════════════════════════════════════════════════════════════
   *
   * `customDomain: ''` is the picker's "use the platform address". Writing a null
   * intent and stopping changed nothing anybody could see: the bind pass skips
   * apps with no intent, CI-Cloud went on reporting the domain delivered, the
   * reconcile computed `next === current`, and the app kept serving a hostname
   * the operator had just asked it to give up — with a success toast on top
   * (CI-Engineering#208, defect 1).
   *
   * ⚠ HERE, AND NOT IN THE SYNC PASS, because this is an ANSWER rather than a
   * convergence. CI-Cloud parks the domain — the organization keeps it, and
   * another bind points it somewhere else — so the cost is not the reason. The
   * reason is that only the save that cleared the picker knows an operator asked
   * for it, and the person who asked should be told whether it worked. A
   * heartbeat has no such instruction to carry.
   *
   * ⚠ ONE METHOD FOR BOTH DIALOGS. The settings save and a REINSTALL both offer
   * "use the platform address", and an install path that only cleared the intent
   * reported success, dropped the choice, and left CI-Cloud serving — after which
   * the next reconcile re-adopted the domain and raised a restart badge, so the
   * operator watched the thing they had just given up come back. Two copies of
   * this sequence is how the two paths drifted apart in the first place.
   *
   * ⚠ CALL IT AFTER EVERY OTHER REFUSAL. It reaches CI-Cloud and writes the row,
   * so a conflict check that throws afterwards would leave the domain parked and
   * the binding cleared for a save the operator was told had failed.
   *
   * ⚠ AND IT CLEARS THE CHOICE WITH THE BINDING, IN ONE WRITE. Env generation
   * does not read the form: `generateEnvFile` and the Traefik label builder both
   * read the ROW, so `custom_domain` has to be null before `generate_env` is
   * published or a stopped app keeps an `.env` pointing at a hostname that no
   * longer serves (CI-Hub#1207 from the other end). The intent has to go in the
   * same write, or a failure between here and the row update below leaves an
   * intent naming the domain that was just parked — which the next bind pass
   * would dutifully ask CI-Cloud to wire back.
   *
   * ⚠ AND IT IS A COMPARE-AND-SWAP, NOT AN ORDER (R2-HUBDOMAINS-3). See the
   * refusal below: `''` releases what the operator was SHOWN, or it releases
   * nothing.
   */
  private async releaseClearedCustomDomain(
    appUrn: AppUrn,
    parsedForm: ParsedAppForm,
    app: Awaited<ReturnType<AppsRepository['getApps']>>[number],
  ): Promise<void> {
    // Guarded on the binding so a fresh install, or an app that never had one,
    // never reaches CI-Cloud at all.
    const bound = normalizeStoredHostname(app.customDomain);
    if (parsedForm.customDomain !== '' || !bound) {
      return;
    }

    /*
     * ── RELEASE WHAT THE OPERATOR SAW, OR REFUSE ─────────────────────────────
     *
     * The dialog seeds `customDomain` from the row snapshot taken when it OPENED
     * and submits that value on every save, including saves where the picker was
     * never even drawn. `''` is the instruction to give the domain up, and
     * nothing tied it to the state anybody was shown: open settings on an app
     * with no domain, have an admin bind `shop.acme.com` in the Portal, edit an
     * unrelated env var, save — and the stale `''` released a live customer
     * hostname, with a success toast. Every guard downstream passed precisely
     * BECAUSE the domain genuinely was this app's by then; there was nothing left
     * for them to catch.
     *
     * So the client says what it believed was bound, and a row that has moved on
     * refuses the save rather than proceeding. The operator reloads, sees the
     * domain that appeared, and decides again.
     *
     * ⚠ A REQUEST THAT CANNOT SAY WHAT IT SAW IS REFUSED TOO, deliberately. The
     * compatibility case this codebase protects — an older client, or one
     * patching a single setting — never arrives here at all: those send no
     * `customDomain`, and `undefined` returned above. What reaches this line is a
     * caller that deliberately asked to take a live customer hostname off the
     * air, and a caller that knows enough to ask that is a caller that can say
     * which hostname it means. Accepting the assertionless ones would leave the
     * defect standing for exactly the client that has it.
     */
    this.refuseUnseenRelease(appUrn, parsedForm, bound);

    const released = await this.exposureSyncService.releaseCustomDomain(app);

    if (!released.ok) {
      /*
       * Reported rather than swallowed, and BEFORE the row is written, so a
       * refusal leaves the app exactly as it was. Clearing the binding locally
       * after a failed release would stop the app publishing a hostname CI-Cloud
       * is still serving on its behalf — the app broken on a domain that still
       * resolves, which is worse than the state the operator asked to leave.
       */
      throw new TranslatableError('APP_ERROR_CUSTOM_DOMAIN_RELEASE_FAILED', { id: appUrn, message: released.message }, HttpStatus.BAD_GATEWAY);
    }

    await this.appRepository.updateAppById(app.id, { customDomain: null, customDomainIntent: null, customDomainTakeover: false });

    // The one binding change a person on this Hub makes, so the one the audit line matters most for.
    this.logger.info(customDomainAuditLine({ appUrn, previous: bound, next: null, previousPortalRowId: released.portalRowId, cause: 'release' }));
  }

  /**
   * R2-HUBDOMAINS-3: `''` gives up the binding the client says it was shown,
   * or it gives up nothing. See {@link releaseClearedCustomDomain} for why a
   * request that cannot say what it saw is refused too.
   */
  private refuseUnseenRelease(appUrn: AppUrn, form: CustomDomainForm, boundColumn: string | null): void {
    const bound = normalizeStoredHostname(boundColumn);

    if (form.customDomain !== '' || bound === null) {
      return;
    }

    const expected = typeof form.customDomainExpected === 'string' ? normalizeStoredHostname(form.customDomainExpected) : null;

    if (expected !== bound) {
      throw new TranslatableError('APP_ERROR_CUSTOM_DOMAIN_RELEASE_STALE', { id: appUrn, current: bound }, HttpStatus.CONFLICT);
    }
  }

  private async claimCustomDomainIntent(appId: number, customDomain: string | undefined): Promise<void> {
    if (!customDomain) {
      return;
    }

    try {
      const cleared = await this.appRepository.clearCustomDomainIntentElsewhere(appId, customDomain);

      for (const row of cleared) {
        this.logger.info(`[Cloudflare] ${row.appName}:${row.appStoreSlug} no longer requests ${customDomain}; it was chosen for another app.`);
      }
    } catch (error) {
      this.logger.error(`Failed to make the custom-domain choice exclusive: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /**
   * Whether `actor` may perform `action` on `appUrn`.
   *
   * ⚠ NO ACTOR MEANS NO ANSWER — the type makes one required. This replaces
   * `operatorMay`, which returned `true` for an absent operator id (the MCP
   * case) AND whenever `MarketplaceWhoIsService` could not be resolved: two
   * separate ways for "we could not tell" to read as "allowed".
   *
   * - an operator is checked against WhoIs, and REFUSED if WhoIs is unavailable;
   * - an MCP key already passed the registry's capability gate. A managed app key
   *   may do anything on the app that owns it, and on any other app only what
   *   {@link managedKeyMayOperate} admits at its capability (item 3 of
   *   CI-Hub#1397 — a manifest field is enough to be handed an `mcp`-scoped key,
   *   so how far it reaches its neighbours is the key's level, which only an
   *   organization owner or admin can raise to `full`). An unmanaged key acts as the person who created it, on
   *   that person's WhoIs grant, and is REFUSED if WhoIs is unavailable, as the
   *   person would be. A key nobody is recorded as creating keeps the reach keys
   *   had before; the key listing says so, so it can be re-issued;
   * - a grant-exempt principal and the system itself are admitted by name.
   *
   * `context` says what the check is for where the verb cannot. Only the
   * managed-key rule reads it; everyone else is checked on the verb.
   */
  private async actorMay(actor: LifecycleActor, appUrn: AppUrn, action: HubAction, context: ActorCheckContext = {}): Promise<boolean> {
    switch (actor.kind) {
      case 'exempt':
      case 'system':
        return true;
      case 'mcp':
        if (actor.ownerAppUrn !== null) {
          return actor.ownerAppUrn === appUrn || AppLifecycleService.managedKeyMayOperate(actor.capability, action, context);
        }

        // A key nobody is recorded as creating keeps the per-app reach keys had before.
        if (actor.createdByUserId === null) {
          return true;
        }

        return this.personMay(actor.createdByUserId, appUrn, action);
      case 'operator':
        return this.personMay(actor.userId, appUrn, action);
    }
  }

  /** What a managed app key at `write` may do on an app that is not its own, whatever the check is marked with. */
  private static readonly MANAGED_WRITE_KEY_OPERATES: readonly HubAction[] = ['view', 'start', 'restart'];

  /**
   * Whether a managed app's MCP key, at `capability`, may perform `action` on an app that is not its own.
   *
   * ⚠ THE KEY'S LEVEL IS THE OWNER'S DIAL FOR THE APPS BESIDE IT. Hermes and OpenClaw hold one to look
   * after their neighbours, and how far is set in Settings → Security, the same level the tool registry
   * gates each tool on — so this only ever narrows what the registry let through:
   *
   * - `full`: everything, as on its own app. Only an organization owner or admin can grant it.
   * - `write`, which a managed key is provisioned with: operate the app, never change it or put its
   *   data at risk — view, start, stop and restart it, and call its tools and API. Cancelling its
   *   operation (which undoes an install down to the data under it) and taking a backup (whose
   *   retention deletes the oldest backups) are left to `full`, with install, configure, uninstall,
   *   reset, update, restore and deleting a backup. A marker admits only the verbs of the call it
   *   names, so it cannot stretch to another.
   * - `read`, and any level this does not know: view only.
   */
  private static managedKeyMayOperate(capability: ApiKeyCapability, action: HubAction, context: ActorCheckContext): boolean {
    if (context.readsApp && (action === SETTINGS_READ_ACTION || action === BACKUPS_READ_ACTION)) {
      return true;
    }

    switch (capability) {
      case 'full':
        return true;
      case 'write':
        if (context.appCall && (action === 'view' || action === 'configure')) {
          return true;
        }

        if (context.stopsApp && action === 'stop') {
          return true;
        }

        return AppLifecycleService.MANAGED_WRITE_KEY_OPERATES.includes(action);
      default:
        return action === 'view';
    }
  }

  /** A Hub person's WhoIs grant for `action` on `appUrn`, refused when WhoIs cannot be resolved. */
  private async personMay(userId: number, appUrn: AppUrn, action: HubAction): Promise<boolean> {
    const whois = this.resolveWhois();

    return whois !== null && (await whois.has(userId, appUrn, action));
  }

  /**
   * The same decision, as a refusal the caller sees.
   *
   * Public so per-app work outside this service — backups, a request to an app's own API, and the MCP
   * tools whose own service cannot take an actor — answers to this one decision, not a copy of it.
   */
  async assertActorMay(actor: LifecycleActor, appUrn: AppUrn, action: HubAction, context?: ActorCheckContext): Promise<void> {
    if (!(await this.actorMay(actor, appUrn, action, context))) {
      throw new TranslatableError('APP_ACTION_GRANT_DENIED', { action, app: extractAppUrn(appUrn).appName }, HttpStatus.FORBIDDEN);
    }
  }

  /** `null` when the WhoIs service cannot be resolved — a refusal, never a pass. */
  private resolveWhois(): MarketplaceWhoIsService | null {
    try {
      return this.moduleRef.get(MarketplaceWhoIsService, { strict: false }) ?? null;
    } catch {
      return null;
    }
  }
}
