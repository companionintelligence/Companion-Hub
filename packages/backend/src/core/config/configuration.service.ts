import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { type FileOnlySettings, type PersistedSettings, type UserSettingsBody, parsePersistedSettings, settingsFileSchema } from '@/app.dto';
import { envSwitchValue } from '@/common/helpers/env-switch';
import { resolveHubPublishedPort } from '@/common/helpers/hub-origin';
import { clampContextCap } from '@/common/helpers/inference-context-cap';
import { clampOllamaSlots } from '@/common/helpers/inference-ollama-slots';
import { clampOllamaKeepAliveSeconds } from '@/common/helpers/inference-ollama-keep-alive';
import { APP_DATA_DIR, APP_DIR, ARCHITECTURES, DATA_DIR, DEFAULT_LOCAL_DOMAIN } from '@/common/constants';
import {
  ensureSettingsJsonReady,
  environmentWithoutSettingsFile,
  resolveAllowErrorMonitoring,
  resolveHubDomain,
  writeSettingsJsonFile,
} from '@/common/helpers/env-helpers';
import {
  DEFAULT_POOL_HEALTH_POLL_SECONDS,
  DEFAULT_POOL_LOCAL_AFFINITY,
  DEFAULT_POOL_PREFIX_AFFINITY_MARGIN,
  DEFAULT_POOL_PREFIX_AFFINITY_MAX_IN_FLIGHT,
  DEFAULT_POOL_PRESSURE_WEIGHT,
  DEFAULT_POOL_PROBE_SNAPSHOT_TTL_MS,
  DEFAULT_POOL_SLOT_AWARENESS,
  type HubPoolPin,
  type HubPoolPreferences,
} from '@/common/helpers/hub-pool';
import type { InferenceSupervisionMode } from '@/common/helpers/inference-supervision';
import { readPortalInternalUrlOverride, resolveOutboundPortalBaseUrl } from '@/common/helpers/portal-url';
import { TranslatableError } from '@/common/error/translatable-error';
import { scrubString } from '@/core/error-reporting/sentry-scrubber';
import { setUserConsent } from '@/core/error-reporting/telemetry-consent';
import { EnvUtils } from '@/modules/env/env.utils';
import { Injectable, InternalServerErrorException } from '@nestjs/common';
import type { CloudProviderConfig, InferenceBackendType } from '@ci-hub/common/types';
import dotenv from 'dotenv';
import { z } from 'zod';
import { LOG_LEVEL_ENUM, type LogLevel, LoggerService } from '../logger/logger.service';

/** A restriction: it still applies when the env file reader hands its trailing comment over with it. */
const restrictionSwitch = z.string().transform((val) => envSwitchValue(val)?.toLowerCase() === 'true');

const envSchema = z
  .object({
    POSTGRES_HOST: z.string(),
    POSTGRES_DBNAME: z.string(),
    POSTGRES_USERNAME: z.string(),
    POSTGRES_PASSWORD: z.string(),
    POSTGRES_PORT: z.coerce.number().default(6543),
    RABBITMQ_HOST: z.string(),
    RABBITMQ_USERNAME: z.string(),
    RABBITMQ_PASSWORD: z.string(),
    RABBITMQ_PORT: z.coerce.number().default(5672),
    ARCHITECTURE: z.enum(ARCHITECTURES).default('amd64'),
    INTERNAL_IP: z.string(),
    CI_HUB_VERSION: z.string(),
    JWT_SECRET: z.string(),
    // Shared HMAC secret for signing the forward-auth X-CI-Hub-User identity header.
    // Provisioned as a Hub<->consumer (CI-Server) shared secret. When unset, the
    // Dedicated Hub<->consumer forward-auth secret, provisioned by
    // generateSystemEnvFile (its own entropy — never JWT_SECRET). Defaults to ''
    // (not JWT_SECRET): an empty value makes the signer throw / guard fail closed
    // rather than silently leaking the master key into a consumer container.
    CI_HUB_FORWARD_AUTH_SECRET: z.string().optional().default(''),
    APPS_REPO_URL: z.string().optional(),
    CI_CLOUD_URL: z.string(),
    DOMAIN: z.string(),
    LOCAL_DOMAIN: z.preprocess((val) => (typeof val === 'string' && val.trim() === '' ? undefined : val), z.string().optional()),
    DNS_IP: z.string().default('9.9.9.9'),
    CI_HUB_APP_DATA_PATH: z.string(),
    CI_HUB_FORWARD_AUTH_URL: z.string(),
    DEMO_MODE: restrictionSwitch,
    DISABLE_PASSWORD_RESET: restrictionSwitch.default(true),
    GUEST_DASHBOARD: z.string().transform((val) => val.toLowerCase() === 'true'),
    ALLOW_ERROR_MONITORING: z.string().transform((val) => val.toLowerCase() === 'true'),
    PERSIST_TRAEFIK_CONFIG: z.string().transform((val) => val.toLowerCase() === 'true'),
    QUEUE_TIMEOUT_IN_MINUTES: z.coerce.number().default(5),
    LOG_LEVEL: z.enum(LOG_LEVEL_ENUM).default('info').catch('info'),
    TZ: z.string(),
    ROOT_FOLDER_HOST: z.string(),
    NGINX_PORT: z.coerce.number().default(80),
    NGINX_PORT_SSL: z.coerce.number().default(443),
    ADVANCED_SETTINGS: z.string().transform((val) => val.toLowerCase() === 'true'),
    THEME_COLOR: z.string(),
    MAX_BACKUPS: z.coerce.number().default(0),
    // Experimental flags
    EXPERIMENTAL_INSECURE_COOKIE: z.string().transform((val) => val.toLowerCase() === 'true'),
  })
  .transform((data) => ({
    ...data,
    // When LOCAL_DOMAIN is unset, default to the configured public DOMAIN rather than a
    // hardcoded LAN domain (ci.lan). DEFAULT_LOCAL_DOMAIN remains a last-resort fallback.
    LOCAL_DOMAIN: data.LOCAL_DOMAIN?.trim() || data.DOMAIN?.trim() || DEFAULT_LOCAL_DOMAIN,
  }));

function describeSettingsError(error: unknown): string {
  // For an unquoted value, the usual hand-edit mistake, V8's message quotes about ten characters of the
  // file on each side of it, and several settings.json values are credentials (`ciHubApiKey`, cloud
  // provider keys). The scrubber only catches that when a key name lands inside the quote, so keep
  // the position and never the text.
  if (error instanceof SyntaxError) {
    const position = /at position \d+(?: \(line \d+ column \d+\))?/.exec(error.message)?.[0];
    return `settings.json is not valid JSON${position ? `, ${position}` : ''}; its content is not logged`;
  }
  if (error instanceof Error) {
    return scrubString(error.stack || error.message);
  }

  return scrubString(String(error));
}

/** The end of the line of settings.json writes in this process. See {@link inSettingsFileTurn}. */
let settingsFileWrites: Promise<unknown> = Promise.resolve();

/**
 * Runs `task` once every settings.json write queued before it has settled. Every write of the file in
 * this process goes through here. Two read-modify-writes that overlap both read the file before either
 * writes, so whichever lands last drops the other's keys, and a factory reset that lands between one's
 * read and its write is undone by it. Module state rather than a field, because tests build the
 * service with `Object.create` and every instance writes the same file.
 */
export function inSettingsFileTurn<T>(task: () => Promise<T>): Promise<T> {
  const turn = settingsFileWrites.then(() => task());
  settingsFileWrites = turn.catch(() => undefined);
  return turn;
}

/** A new host-local key (`hubLocalKey`). Boot mints one when settings.json has none. A factory reset writes one. */
export function newHubLocalKey(): string {
  return randomBytes(32).toString('hex');
}

/** Called after a successful settings write with the settings.json keys it wrote. See `onUserSettingsChanged`. */
export type UserSettingsListener = (changedKeys: readonly string[]) => void;

/**
 * The settings.json fields lifted straight out of the file because they have no `.env` equivalent.
 * `ciHubApiKey` is the Hub's Portal credential; losing it looks exactly like an unregistered
 * appliance, which is why this read must never be all-or-nothing.
 */
type PersistedSettingsValues = {
  ciHubApiKey: string | null;
  /**
   * The move key the Portal returned with `ciHubApiKey` at the last pairing: what lets this Hub move
   * itself to another organization. Unlike the device key it is never handed to an app.
   */
  ciHubMoveKey: string | null;
  ciHubOrganizationId: string | null;
  /** See `fileOnlySettingsSchema` in app.dto.ts for these five. */
  hubLocalKey: string | null;
  portalDomain: string | null;
  portalPushKeyPrefix: string | null;
  portalPushKeyPending: string | null;
  portalPushKeyDeliveredAt: string | null;
  portalMlDsaClients: string | null;
  portalMemoryAlgs: string | null;
  allowErrorMonitoring?: boolean;
  defaultAppCpuLimit?: string;
  defaultAppMemoryLimit?: string;
  autoAllocateAppResources?: boolean;
  inferenceBackend: InferenceBackendType | undefined;
  inferenceModel: string | undefined;
  inferenceEmbeddingModel: string | undefined;
  inferenceVisionModel: string | undefined;
  inferenceVllmApiKey: string | undefined;
  inferenceVllmUrl: string | undefined;
  inferenceOmlxUrl: string | undefined;
  inferenceOmlxApiKey: string | undefined;
  inferenceDecodeEndpoint: string | undefined;
  inferenceEncodeEndpoint: string | undefined;
  inferenceMaxNumCtx: number | undefined;
  inferenceOllamaSlots: number | undefined;
  inferenceOllamaKvCacheType: 'f16' | 'q8_0' | 'q4_0' | undefined;
  inferenceOllamaKeepAlive: number | undefined;
  inferenceCloudProviders: CloudProviderConfig[] | undefined;
  hubPoolEnabled: boolean | undefined;
  hubPoolOutboundEnabled: boolean | undefined;
  hubPoolInboundEnabled: boolean | undefined;
  hubPoolLocalAffinity: number | undefined;
  hubPoolHealthPollSeconds: number | undefined;
  hubPoolRequireSignedPeers: boolean | undefined;
  hubPoolShareContainerStats: boolean | undefined;
  hubPoolPressureWeight: number | undefined;
  hubPoolMaxPromptTokens: number | undefined;
  hubPoolProbeSnapshotTtlMs: number | undefined;
  hubPoolPrefixAffinityMaxInFlight: number | undefined;
  hubPoolPrefixAffinityMargin: number | undefined;
  hubPoolSlotAwareness: number | undefined;
  inferenceSupervisionMode: InferenceSupervisionMode | undefined;
  inferenceSupervisionPollSeconds: number | undefined;
  hubPoolPins: HubPoolPin[] | undefined;
  hubPoolRouteAppsAlways: boolean | undefined;
  hubPoolMdnsEnabled: boolean | undefined;
};

const EMPTY_PERSISTED_SETTINGS: PersistedSettingsValues = {
  ciHubApiKey: null,
  ciHubMoveKey: null,
  ciHubOrganizationId: null,
  hubLocalKey: null,
  portalDomain: null,
  portalPushKeyPrefix: null,
  portalPushKeyPending: null,
  portalPushKeyDeliveredAt: null,
  portalMlDsaClients: null,
  portalMemoryAlgs: null,
  allowErrorMonitoring: undefined,
  defaultAppCpuLimit: undefined,
  defaultAppMemoryLimit: undefined,
  autoAllocateAppResources: undefined,
  inferenceBackend: undefined,
  inferenceModel: undefined,
  inferenceEmbeddingModel: undefined,
  inferenceVisionModel: undefined,
  inferenceVllmApiKey: undefined,
  inferenceVllmUrl: undefined,
  inferenceOmlxUrl: undefined,
  inferenceOmlxApiKey: undefined,
  inferenceDecodeEndpoint: undefined,
  inferenceEncodeEndpoint: undefined,
  inferenceMaxNumCtx: undefined,
  inferenceOllamaSlots: undefined,
  inferenceOllamaKvCacheType: undefined,
  inferenceOllamaKeepAlive: undefined,
  inferenceCloudProviders: undefined,
  hubPoolEnabled: undefined,
  hubPoolOutboundEnabled: undefined,
  hubPoolInboundEnabled: undefined,
  hubPoolLocalAffinity: undefined,
  hubPoolHealthPollSeconds: undefined,
  hubPoolRequireSignedPeers: undefined,
  hubPoolShareContainerStats: undefined,
  hubPoolPressureWeight: undefined,
  hubPoolMaxPromptTokens: undefined,
  hubPoolProbeSnapshotTtlMs: undefined,
  hubPoolPrefixAffinityMaxInFlight: undefined,
  hubPoolPrefixAffinityMargin: undefined,
  hubPoolSlotAwareness: undefined,
  inferenceSupervisionMode: undefined,
  inferenceSupervisionPollSeconds: undefined,
  hubPoolPins: undefined,
  hubPoolRouteAppsAlways: undefined,
  hubPoolMdnsEnabled: undefined,
};

/**
 * The user settings boot takes from settings.json and nowhere else. A factory reset puts them back
 * to what they are for an empty file (`forgetPersistedUserSettings`).
 */
function userSettingsFromFile(settingsValues: PersistedSettingsValues) {
  return {
    defaultAppCpuLimit: settingsValues.defaultAppCpuLimit,
    defaultAppMemoryLimit: settingsValues.defaultAppMemoryLimit,
    // Auto resource allocation is opt-out: undefined means enabled
    autoAllocateAppResources: settingsValues.autoAllocateAppResources ?? true,
    inferenceBackend: settingsValues.inferenceBackend,
    inferenceModel: settingsValues.inferenceModel,
    inferenceEmbeddingModel: settingsValues.inferenceEmbeddingModel,
    inferenceVisionModel: settingsValues.inferenceVisionModel,
    inferenceVllmApiKey: settingsValues.inferenceVllmApiKey,
    inferenceVllmUrl: settingsValues.inferenceVllmUrl,
    inferenceOmlxUrl: settingsValues.inferenceOmlxUrl,
    inferenceOmlxApiKey: settingsValues.inferenceOmlxApiKey,
    inferenceDecodeEndpoint: settingsValues.inferenceDecodeEndpoint,
    inferenceEncodeEndpoint: settingsValues.inferenceEncodeEndpoint,
    inferenceMaxNumCtx: settingsValues.inferenceMaxNumCtx,
    inferenceOllamaSlots: settingsValues.inferenceOllamaSlots,
    inferenceOllamaKvCacheType: settingsValues.inferenceOllamaKvCacheType,
    inferenceOllamaKeepAlive: settingsValues.inferenceOllamaKeepAlive,
    inferenceCloudProviders: settingsValues.inferenceCloudProviders,
    // Left tri-state on purpose: `undefined` (never touched) and `false` (operator turned it
    // off) mean the same thing to routing but different things to the UI, which distinguishes
    // "on by default" from "you disabled this here".
    hubPoolEnabled: settingsValues.hubPoolEnabled,
    hubPoolOutboundEnabled: settingsValues.hubPoolOutboundEnabled,
    hubPoolInboundEnabled: settingsValues.hubPoolInboundEnabled,
    hubPoolLocalAffinity: settingsValues.hubPoolLocalAffinity,
    hubPoolHealthPollSeconds: settingsValues.hubPoolHealthPollSeconds,
    hubPoolRequireSignedPeers: settingsValues.hubPoolRequireSignedPeers,
    hubPoolShareContainerStats: settingsValues.hubPoolShareContainerStats,
    hubPoolPressureWeight: settingsValues.hubPoolPressureWeight,
    hubPoolMaxPromptTokens: settingsValues.hubPoolMaxPromptTokens,
    hubPoolProbeSnapshotTtlMs: settingsValues.hubPoolProbeSnapshotTtlMs,
    hubPoolPrefixAffinityMaxInFlight: settingsValues.hubPoolPrefixAffinityMaxInFlight,
    hubPoolPrefixAffinityMargin: settingsValues.hubPoolPrefixAffinityMargin,
    hubPoolSlotAwareness: settingsValues.hubPoolSlotAwareness,
    inferenceSupervisionMode: settingsValues.inferenceSupervisionMode,
    inferenceSupervisionPollSeconds: settingsValues.inferenceSupervisionPollSeconds,
    hubPoolPins: settingsValues.hubPoolPins,
    hubPoolRouteAppsAlways: settingsValues.hubPoolRouteAppsAlways,
    hubPoolMdnsEnabled: settingsValues.hubPoolMdnsEnabled,
  };
}

/**
 * The General settings, which boot takes from the environment once `generateSystemEnvFile` has
 * resolved settings.json into it. The domain is not one of them: it comes with the pairing.
 */
function generalSettingsFromEnvironment(env: z.infer<typeof envSchema>) {
  return {
    demoMode: env.DEMO_MODE,
    disablePasswordReset: env.DISABLE_PASSWORD_RESET,
    guestDashboard: env.GUEST_DASHBOARD,
    timeZone: env.TZ,
    localDomain: env.LOCAL_DOMAIN,
    port: env.NGINX_PORT || 80,
    sslPort: env.NGINX_PORT_SSL || 443,
    listenIp: env.INTERNAL_IP, // TODO: Check if this is correct
    internalIp: env.INTERNAL_IP,
    postgresPort: env.POSTGRES_PORT,
    dnsIp: env.DNS_IP,
    appDataPath: env.CI_HUB_APP_DATA_PATH,
    forwardAuthUrl: env.CI_HUB_FORWARD_AUTH_URL,
    persistTraefikConfig: env.PERSIST_TRAEFIK_CONFIG,
    eventsTimeout: env.QUEUE_TIMEOUT_IN_MINUTES,
    advancedSettings: env.ADVANCED_SETTINGS,
    logLevel: env.LOG_LEVEL,
    maxBackups: env.MAX_BACKUPS,
    themeColor: env.THEME_COLOR,
    experimental: {
      insecureCookie: env.EXPERIMENTAL_INSECURE_COOKIE,
    },
  };
}

/**
 * Credentials the pairing callback saves through `setUserSettings`, which copies every key it saves
 * into `userSettings`. Boot never puts them there.
 */
const PAIRING_KEYS_IN_USER_SETTINGS = ['ciHubApiKey', 'ciHubMoveKey', 'ciHubOrganizationId'];

export interface SetInferencePreferencesOptions {
  backend: InferenceBackendType;
  model?: string | null;
  embeddingModel?: string | null;
  visionModel?: string | null;
  vllmApiKey?: string | null;
  vllmUrl?: string | null;
  omlxUrl?: string | null;
  /** oMLX's main API key, which the Hub sends to that server's `/v1` and admin API. `null` clears it. */
  omlxApiKey?: string | null;
  decodeEndpoint?: string | null;
  encodeEndpoint?: string | null;
  maxNumCtx?: number | null;
  ollamaSlots?: number | null;
  ollamaKeepAlive?: number | null;
  /** The daemon's `OLLAMA_KV_CACHE_TYPE`; `null` clears it (sized as 16-bit). Options form only. */
  ollamaKvCacheType?: 'f16' | 'q8_0' | 'q4_0' | null;
}

@Injectable()
export class ConfigurationService {
  private config: ReturnType<typeof this.configure>;
  private envPath = path.join(DATA_DIR, '.env');
  private logger: LoggerService;
  /**
   * Created on first subscription rather than as an initializer: several tests build this service
   * with `Object.create(ConfigurationService.prototype)`, which runs no field initializers, and
   * `setUserSettings` has to keep working on those instances.
   */
  private userSettingsListeners?: Set<UserSettingsListener>;

  // Lowest level, cannot use any other service or module to avoid circular dependencies
  constructor(private readonly envUtils: EnvUtils) {
    // Load data .env as defaults only — .env.local values (already in process.env) take priority.
    // override: false means existing process.env values are NOT clobbered.
    dotenv.config({ path: this.envPath, override: false, quiet: true });
    this.logger = new LoggerService('backend', path.join(DATA_DIR, 'logs'), process.env.LOG_LEVEL as LogLevel);
    this.config = this.configure();
  }

  private getEnvMap() {
    let envFile = '';
    try {
      envFile = fs.readFileSync(this.envPath).toString();
    } catch (_) {
      this.logger.error('❌ .env file not found');
    }

    return this.envUtils.envStringToMap(envFile.toString());
  }

  /**
   * Lifts the settings.json fields that have no `.env` equivalent, field by field.
   *
   * A single unusable field must not cost the whole file. Parsing settings.json all-or-nothing
   * meant one out-of-range number — a hand edit, or a value a newer build wrote and this one's
   * bounds reject — booted the Hub with `ciHubApiKey: null` and every inference preference
   * forgotten. That is indistinguishable from an unregistered appliance, it was silent (the parse
   * failure was swallowed by an empty catch), and it self-perpetuated: the next settings write
   * persisted the emptied values.
   */
  private readPersistedSettings(): PersistedSettingsValues {
    const settingsPath = path.join(DATA_DIR, 'state', 'settings.json');

    let raw: unknown;
    try {
      if (!fs.existsSync(settingsPath)) {
        return { ...EMPTY_PERSISTED_SETTINGS };
      }
      raw = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
    } catch (error) {
      this.logger.error(`Could not read ${settingsPath}; continuing without persisted settings: ${describeSettingsError(error)}`);
      return { ...EMPTY_PERSISTED_SETTINGS };
    }

    const { settings, invalidKeys, unreadable } = parsePersistedSettings(raw);
    if (unreadable) {
      this.logger.error(`${settingsPath} does not contain a JSON object; continuing without persisted settings.`);
    } else if (invalidKeys.length > 0) {
      // Field names only — several of these fields hold credentials.
      this.logger.warn(`Ignoring unusable settings.json field(s): ${invalidKeys.join(', ')}. Every other field was applied.`);
    }

    return {
      ciHubApiKey: settings.ciHubApiKey || null,
      ciHubMoveKey: settings.ciHubMoveKey || null,
      ciHubOrganizationId: settings.ciHubOrganizationId || null,
      hubLocalKey: settings.hubLocalKey || null,
      portalDomain: settings.portalDomain || null,
      portalPushKeyPrefix: settings.portalPushKeyPrefix || null,
      portalPushKeyPending: settings.portalPushKeyPending || null,
      portalPushKeyDeliveredAt: settings.portalPushKeyDeliveredAt || null,
      portalMlDsaClients: settings.portalMlDsaClients || null,
      portalMemoryAlgs: settings.portalMemoryAlgs || null,
      allowErrorMonitoring: settings.allowErrorMonitoring,
      defaultAppCpuLimit: settings.defaultAppCpuLimit?.trim() || undefined,
      defaultAppMemoryLimit: settings.defaultAppMemoryLimit?.trim() || undefined,
      autoAllocateAppResources: settings.autoAllocateAppResources,
      inferenceBackend: settings.inferenceBackend,
      inferenceModel: settings.inferenceModel,
      inferenceEmbeddingModel: settings.inferenceEmbeddingModel,
      inferenceVisionModel: settings.inferenceVisionModel,
      inferenceVllmApiKey: settings.inferenceVllmApiKey,
      inferenceVllmUrl: settings.inferenceVllmUrl,
      inferenceOmlxUrl: settings.inferenceOmlxUrl,
      inferenceOmlxApiKey: settings.inferenceOmlxApiKey,
      inferenceDecodeEndpoint: settings.inferenceDecodeEndpoint,
      inferenceEncodeEndpoint: settings.inferenceEncodeEndpoint,
      inferenceMaxNumCtx: settings.inferenceMaxNumCtx,
      inferenceOllamaSlots: settings.inferenceOllamaSlots,
      inferenceOllamaKvCacheType: settings.inferenceOllamaKvCacheType,
      inferenceOllamaKeepAlive: settings.inferenceOllamaKeepAlive,
      inferenceCloudProviders: settings.inferenceCloudProviders,
      hubPoolEnabled: settings.hubPoolEnabled,
      hubPoolOutboundEnabled: settings.hubPoolOutboundEnabled,
      hubPoolInboundEnabled: settings.hubPoolInboundEnabled,
      hubPoolLocalAffinity: settings.hubPoolLocalAffinity,
      hubPoolHealthPollSeconds: settings.hubPoolHealthPollSeconds,
      hubPoolRequireSignedPeers: settings.hubPoolRequireSignedPeers,
      hubPoolShareContainerStats: settings.hubPoolShareContainerStats,
      hubPoolPressureWeight: settings.hubPoolPressureWeight,
      hubPoolMaxPromptTokens: settings.hubPoolMaxPromptTokens,
      hubPoolProbeSnapshotTtlMs: settings.hubPoolProbeSnapshotTtlMs,
      hubPoolPrefixAffinityMaxInFlight: settings.hubPoolPrefixAffinityMaxInFlight,
      hubPoolPrefixAffinityMargin: settings.hubPoolPrefixAffinityMargin,
      hubPoolSlotAwareness: settings.hubPoolSlotAwareness,
      inferenceSupervisionMode: settings.inferenceSupervisionMode,
      inferenceSupervisionPollSeconds: settings.inferenceSupervisionPollSeconds,
      hubPoolPins: settings.hubPoolPins,
      hubPoolRouteAppsAlways: settings.hubPoolRouteAppsAlways,
      hubPoolMdnsEnabled: settings.hubPoolMdnsEnabled,
    };
  }

  private configure() {
    const envMap = this.getEnvMap();

    const conf = { ...Object.fromEntries(envMap), ...process.env } as Record<string, string>;

    const env = envSchema.safeParse(conf);

    if (!env.success) {
      this.logger.error(env.error);
      throw new Error(`❌ Invalid environment variables ${JSON.stringify(env.error, null, 2)}`);
    }

    this.logger = new LoggerService('backend', path.join(DATA_DIR, 'logs'), env.data.LOG_LEVEL);

    const { NODE_ENV } = process.env;

    // Load settings.json manually to get credentials, bypassing .env
    const settingsValues = this.readPersistedSettings();

    // The zone Portal assigned at pairing, over the DOMAIN the container inherited. See resolveHubDomain.
    const domain = resolveHubDomain({
      portalDomain: settingsValues.portalDomain,
      paired: Boolean(settingsValues.ciHubApiKey),
      dataEnvDomain: envMap.get('DOMAIN'),
      env: env.data.DOMAIN,
    });

    return {
      database: {
        host: env.data.POSTGRES_HOST,
        port: env.data.POSTGRES_PORT,
        username: env.data.POSTGRES_USERNAME,
        password: env.data.POSTGRES_PASSWORD,
        database: env.data.POSTGRES_DBNAME,
      },
      queue: {
        host: env.data.RABBITMQ_HOST,
        username: env.data.RABBITMQ_USERNAME,
        password: env.data.RABBITMQ_PASSWORD,
        port: env.data.RABBITMQ_PORT,
      },
      directories: {
        dataDir: DATA_DIR,
        appDataDir: APP_DATA_DIR,
        appDir: APP_DIR,
      },
      logLevel: env.data.LOG_LEVEL,
      version: env.data.CI_HUB_VERSION,
      isProduction: NODE_ENV === 'production',
      userSettings: {
        // The user's error-reporting consent: the saved choice, or unset when there is none. The
        // environment variable is not read here (see `resolveAllowErrorMonitoring`).
        allowErrorMonitoring: resolveAllowErrorMonitoring(settingsValues.allowErrorMonitoring),
        ...userSettingsFromFile(settingsValues),
        ...generalSettingsFromEnvironment(env.data),
        domain,
      },
      domain,
      localDomain: env.data.LOCAL_DOMAIN,
      ciCloudUrl: env.data.CI_CLOUD_URL,
      ciHubOrganizationId: settingsValues.ciHubOrganizationId,
      ciHubApiKey: settingsValues.ciHubApiKey,
      ciHubMoveKey: settingsValues.ciHubMoveKey,
      hubLocalKey: settingsValues.hubLocalKey,
      portalPushKeyPrefix: settingsValues.portalPushKeyPrefix,
      portalPushKeyPending: settingsValues.portalPushKeyPending,
      portalPushKeyDeliveredAt: settingsValues.portalPushKeyDeliveredAt,
      portalMlDsaClients: settingsValues.portalMlDsaClients,
      portalMemoryAlgs: settingsValues.portalMemoryAlgs,
      architecture: env.data.ARCHITECTURE,
      demoMode: env.data.DEMO_MODE,
      rootFolderHost: env.data.ROOT_FOLDER_HOST,
      envFilePath: this.envPath,
      internalIp: env.data.INTERNAL_IP,
      publishedPort: resolveHubPublishedPort(envMap.get('API_PORT')),
      jwtSecret: env.data.JWT_SECRET,
      // Dedicated secret provisioned by generateSystemEnvFile. Intentionally NOT
      // falling back to JWT_SECRET: this value is injected into consumer app
      // containers (e.g. ci-memory), so it must never be the Hub's master key.
      // Empty (misprovisioned) → the signer throws / the guard fails closed.
      forwardAuthSecret: env.data.CI_HUB_FORWARD_AUTH_SECRET,
      __prod__: NODE_ENV === 'production',
    };
  }

  public getConfig() {
    return this.config;
  }

  public get<T extends keyof ReturnType<typeof this.configure>>(key: T) {
    return this.config[key];
  }

  /** Portal URL for server-side outbound API calls (Docker host bridge when needed). */
  public getOutboundCiCloudUrl(): string {
    const publicUrl = this.config.ciCloudUrl.trim().replace(/\/+$/, '');
    return resolveOutboundPortalBaseUrl(publicUrl, readPortalInternalUrlOverride());
  }

  public async setUserSettings(settings: UserSettingsBody) {
    if (this.config.demoMode) {
      throw new TranslatableError('SERVER_ERROR_NOT_ALLOWED_IN_DEMO');
    }

    try {
      await this.mergeSettingsToDisk(settings);

      this.config.userSettings = { ...this.config.userSettings, ...settings };

      // Publish error-reporting consent to the `beforeSend` gate so flipping the
      // switch takes effect on the very next capture rather than after the
      // consent cache TTL. A cleared choice publishes as unset, never as the old value.
      if ('allowErrorMonitoring' in settings) {
        setUserConsent(typeof settings.allowErrorMonitoring === 'boolean' ? settings.allowErrorMonitoring : 'unset');
      }

      // Update in-memory config for runtime changes.
      if (settings.ciHubOrganizationId) {
        (this.config as Record<string, unknown>).ciHubOrganizationId = settings.ciHubOrganizationId;
      }
    } catch (error) {
      this.logger.error(`Failed to set user settings: ${describeSettingsError(error)}; attemptedKeys=${Object.keys(settings).join(',') || '(none)'}`);
      throw new InternalServerErrorException('Failed to set user settings');
    }

    // Outside the try on purpose: the write has already succeeded, and a listener that throws must
    // neither turn that into a 500 nor stop the listeners after it from hearing about the change.
    this.notifyUserSettingsListeners(Object.keys(settings));
  }

  /**
   * Run `listener` after every successful {@link setUserSettings}, with the keys that call wrote.
   * Returns the unsubscribe function.
   *
   * For state that has to follow a setting at runtime rather than be read on each request — the one
   * user today is the mDNS socket, which must open and close as `hubPoolMdnsEnabled` or
   * `hubPoolEnabled` flips. Every settings write funnels through `setUserSettings`, so this sees the
   * pool route's PATCH and the generic settings PATCH alike; a hook on one controller would miss the
   * other. Listeners run synchronously after the in-memory copy is updated, so reading preferences
   * from inside one returns the new values.
   */
  public onUserSettingsChanged(listener: UserSettingsListener): () => void {
    this.userSettingsListeners ??= new Set();
    this.userSettingsListeners.add(listener);
    return () => {
      this.userSettingsListeners?.delete(listener);
    };
  }

  /**
   * Forget the user settings this process has from settings.json, for a factory reset that has just
   * emptied it (`replaceHubLocalKey` covers the one key it writes there). They go back to what boot
   * makes of an empty file: no cloud provider keys and no inference, pool or resource settings. The
   * error-reporting switch goes to unset at once: no saved choice is no consent, so the answer and the
   * reporting gate both go to unset now (`setUserConsent`).
   *
   * So do the General settings (time zone, guest dashboard, app data path, log level and the rest),
   * which boot resolved from settings.json into the environment (`generalSettingsWithoutFile`). They
   * kept their old values until a restart, and the General form, which sends every field, wrote them
   * back to the emptied file on its next save. A setting saved without a restart since, which boot
   * never read, goes too. The domain stays: it comes with the pairing, and the next one sets it.
   *
   * The pairing goes too: the Portal device key, the move key and the organization id, both the
   * config's own and their copies in `userSettings`. Kept, they let the reset Hub go on asking Portal
   * about its old device until a restart (the pairing page then offered **Move this device**). The
   * next pairing sent them as proof that it was that device.
   *
   * Listeners hear about every key it reset, as after a save, so the mDNS socket closes when the old
   * settings had it open.
   */
  public forgetPersistedUserSettings(): void {
    // An empty file holds no choice, so the switch is cleared explicitly here.
    const reset = { ...userSettingsFromFile(EMPTY_PERSISTED_SETTINGS), allowErrorMonitoring: undefined };
    const general = this.generalSettingsWithoutFile();

    if (general) {
      this.config.userSettings = { ...general, domain: this.config.domain, ...reset };
      this.config.localDomain = general.localDomain;
      // Apps bind their ports here (`generateEnvFile`, `writeMainHostPort`). The dashboard links to `userSettings.internalIp`.
      this.config.internalIp = general.internalIp;
    } else {
      const kept = Object.entries(this.config.userSettings).filter(([key]) => !PAIRING_KEYS_IN_USER_SETTINGS.includes(key));
      this.config.userSettings = { ...(Object.fromEntries(kept) as typeof this.config.userSettings), ...reset };
    }
    setUserConsent('unset');
    this.config.ciHubApiKey = null;
    this.config.ciHubMoveKey = null;
    this.config.ciHubOrganizationId = null;
    this.notifyUserSettingsListeners([...Object.keys(reset), ...Object.keys(general ?? {}), ...PAIRING_KEYS_IN_USER_SETTINGS]);
  }

  /**
   * The General settings as boot resolves them with no settings.json: from the environment the Hub
   * started with, the data env file and the defaults (`environmentWithoutSettingsFile`). Those values
   * go back into `process.env` as well, where boot put the saved ones: the process runs in the time
   * zone there, and app data paths are read from there first. Undefined when that environment doesn't
   * parse, which leaves the General settings as they are.
   */
  private generalSettingsWithoutFile(): ReturnType<typeof generalSettingsFromEnvironment> | undefined {
    try {
      const withoutFile = Object.fromEntries(environmentWithoutSettingsFile());
      const env = envSchema.safeParse({ ...Object.fromEntries(this.getEnvMap()), ...process.env, ...withoutFile });
      if (!env.success) {
        this.logger.warn('Factory reset left the General settings as they were until a restart: the environment does not parse');
        return undefined;
      }
      Object.assign(process.env, withoutFile);
      return generalSettingsFromEnvironment(env.data);
    } catch (error) {
      this.logger.warn(
        `Factory reset left the General settings as they were until a restart: ${error instanceof Error ? error.message : String(error)}`,
      );
      return undefined;
    }
  }

  /**
   * Accept `key` as the host-local key from now on, for a factory reset that has just written it to
   * the new settings.json. Memory only: the caller writes the file, in the same settings turn.
   */
  public replaceHubLocalKey(key: string): void {
    this.config.hubLocalKey = key;
  }

  private notifyUserSettingsListeners(changedKeys: string[]): void {
    if (!this.userSettingsListeners || changedKeys.length === 0) return;
    for (const listener of [...this.userSettingsListeners]) {
      try {
        listener(changedKeys);
      } catch (error) {
        this.logger.warn(`A settings-change listener failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }

  /**
   * Persist settings.json keys that another module owns (see `FileOnlySettings`). Disk only: these
   * keys have no in-memory mirror here, and their owner reads them back from the file.
   *
   * Owners must come through here rather than read-modify-write the file themselves. A private
   * writer is how `autoUpdates` went undeclared and got stripped by every other write. The one
   * SystemUpdateService had also answered a file it could not read or parse (including one caught
   * mid-write by a concurrent save) by writing back only its own key, erasing the Portal credential.
   * No demo-mode refusal: the auto-update switch never had one, and this keeps its behaviour.
   *
   * Failures are logged and rethrown the way `setUserSettings` does it. Left raw, a parse error
   * reached the global exception filter, which logs the exception as-is, and V8's message for an
   * unquoted value quotes the file around it.
   */
  public async setFileOnlySettings(settings: FileOnlySettings): Promise<void> {
    try {
      await this.mergeSettingsToDisk(settings);
      // Mirror the disk into the running config the way `setUserSettings` does, so the middleware
      // and the push-key service read the value just written. An empty string is how a caller
      // clears one of these (the schema trims and accepts it); it reads back as null.
      for (const key of [
        'hubLocalKey',
        'portalPushKeyPrefix',
        'portalPushKeyPending',
        'portalPushKeyDeliveredAt',
        'portalMlDsaClients',
        'portalMemoryAlgs',
        'ciHubApiKey',
        'ciHubMoveKey',
      ] as const) {
        if (settings[key] !== undefined) {
          (this.config as Record<string, unknown>)[key] = settings[key] || null;
        }
      }
    } catch (error) {
      this.logger.error(`Failed to save settings: ${describeSettingsError(error)}; attemptedKeys=${Object.keys(settings).join(',') || '(none)'}`);
      throw new InternalServerErrorException('Failed to save settings');
    }
  }

  /** Read settings.json, merge in the given partial, and write it back. Disk-only — never mutates
   *  the in-memory config (callers that want the runtime change apply it separately).
   *
   *  Unusable fields already on disk are dropped rather than refused. Refusing them made a single
   *  out-of-range value 500 every settings write from then on, including the write that would have
   *  corrected it — so the only way out was to edit the file by hand. Dropping is safe here because
   *  the boot path already ignores those fields (see {@link parsePersistedSettings}); this just
   *  stops carrying a value nothing can read forward. */
  private mergeSettingsToDisk(settings: PersistedSettings): Promise<void> {
    return inSettingsFileTurn(() => this.readMergeAndWriteSettings(settings));
  }

  private async readMergeAndWriteSettings(settings: PersistedSettings): Promise<void> {
    const settingsPath = path.join(DATA_DIR, 'state', 'settings.json');
    await ensureSettingsJsonReady(settingsPath, this.logger);
    const fileContent = await fs.promises.readFile(settingsPath, 'utf8');
    const raw: unknown = JSON.parse(fileContent);
    const current = parsePersistedSettings(raw);
    // The parse strips keys this build does not declare, on purpose (see `settingsFileSchema`). Name
    // them, so a drop is visible: `autoUpdates` went unnoticed on the fleet, and a node that runs an
    // older build after a newer one (a trial image, a branch build on core-14) loses that build's keys
    // here. Names only; the values can be credentials.
    const undeclared = current.unreadable ? [] : Object.keys(raw as object).filter((key) => !Object.hasOwn(settingsFileSchema.shape, key));
    if (undeclared.length > 0) {
      this.logger.warn(`Dropping settings.json key(s) this build does not declare: ${scrubString(undeclared.slice(0, 20).join(', '))}.`);
    }
    if (current.unreadable) {
      this.logger.warn(`${settingsPath} does not contain a JSON object; replacing it with the settings being written.`);
    } else if (current.invalidKeys.length > 0) {
      this.logger.warn(`Dropping unusable settings.json field(s) while saving: ${current.invalidKeys.join(', ')}.`);
    }
    await writeSettingsJsonFile(settingsPath, `${JSON.stringify({ ...current.settings, ...settings }, null, 2)}`, this.logger);
  }

  public getInferencePreferences() {
    return {
      preferredBackend: this.config.userSettings.inferenceBackend ?? null,
      preferredModel: this.config.userSettings.inferenceModel ?? null,
      preferredEmbeddingModel: this.config.userSettings.inferenceEmbeddingModel ?? null,
      preferredVisionModel: this.config.userSettings.inferenceVisionModel ?? null,
      preferredVllmApiKey: this.config.userSettings.inferenceVllmApiKey ?? null,
      preferredVllmUrl: this.config.userSettings.inferenceVllmUrl ?? null,
      preferredOmlxUrl: this.config.userSettings.inferenceOmlxUrl ?? null,
      preferredOmlxApiKey: this.config.userSettings.inferenceOmlxApiKey ?? null,
      preferredDecodeEndpoint: this.config.userSettings.inferenceDecodeEndpoint ?? null,
      preferredEncodeEndpoint: this.config.userSettings.inferenceEncodeEndpoint ?? null,
      // `null` is no cap: the handout is sized from the model window and this node's memory alone,
      // as before the cap existed. Clamped on read, so a value an older build persisted out of this
      // build's bounds reads as no cap instead of starving an app. See `inference-context-cap.ts`.
      maxNumCtx: clampContextCap(this.config.userSettings.inferenceMaxNumCtx),
      // `null` is not stated: the pool ranks this node by queue depth alone, as before slots existed.
      // Clamped on read for the reason the cap is. See `inference-ollama-slots.ts`.
      ollamaSlots: clampOllamaSlots(this.config.userSettings.inferenceOllamaSlots),
      // `null` is not stated: an unpinned model is handed back with Ollama's 5-minute default.
      // Clamped on read for the reason the cap is. See `inference-ollama-keep-alive.ts`.
      ollamaKeepAlive: clampOllamaKeepAliveSeconds(this.config.userSettings.inferenceOllamaKeepAlive),
      // `null` is not stated, which sizes as Ollama's default 16-bit cache. See `OllamaBackend.kvCacheScale`.
      ollamaKvCacheType: this.config.userSettings.inferenceOllamaKvCacheType ?? null,
    };
  }

  /**
   * Persist inference preferences. `model` is the catalog id of the default model Companion agents
   * (Hermes, OpenClaw) and the Hub use by default. Pass `null` to clear it; omit it to leave it
   * unchanged. `embeddingModel`, `visionModel`, `maxNumCtx`, `ollamaSlots` and `ollamaKeepAlive`
   * follow the same convention; a cleared numeric one removes the key rather than storing a null,
   * like the pool prompt ceiling.
   *
   * Accepts either an options object or legacy positional arguments.
   */
  public async setInferencePreferences(options: SetInferencePreferencesOptions): Promise<ReturnType<ConfigurationService['getInferencePreferences']>>;
  public async setInferencePreferences(
    backend: InferenceBackendType,
    model?: string | null,
    embeddingModel?: string | null,
    visionModel?: string | null,
    vllmApiKey?: string | null,
    vllmUrl?: string | null,
    omlxUrl?: string | null,
    decodeEndpoint?: string | null,
    encodeEndpoint?: string | null,
    maxNumCtx?: number | null,
    ollamaSlots?: number | null,
    ollamaKeepAlive?: number | null,
  ): Promise<ReturnType<ConfigurationService['getInferencePreferences']>>;
  public async setInferencePreferences(
    backendOrOptions: InferenceBackendType | SetInferencePreferencesOptions,
    model?: string | null,
    embeddingModel?: string | null,
    visionModel?: string | null,
    vllmApiKey?: string | null,
    vllmUrl?: string | null,
    omlxUrl?: string | null,
    decodeEndpoint?: string | null,
    encodeEndpoint?: string | null,
    maxNumCtx?: number | null,
    ollamaSlots?: number | null,
    ollamaKeepAlive?: number | null,
  ) {
    const opts: SetInferencePreferencesOptions =
      typeof backendOrOptions === 'object' && backendOrOptions !== null
        ? backendOrOptions
        : {
            backend: backendOrOptions,
            model,
            embeddingModel,
            visionModel,
            vllmApiKey,
            vllmUrl,
            omlxUrl,
            decodeEndpoint,
            encodeEndpoint,
            maxNumCtx,
            ollamaSlots,
            ollamaKeepAlive,
          };

    const settings: {
      inferenceBackend: InferenceBackendType;
      inferenceModel?: string;
      inferenceEmbeddingModel?: string;
      inferenceVisionModel?: string;
      inferenceVllmApiKey?: string;
      inferenceVllmUrl?: string;
      inferenceOmlxUrl?: string;
      inferenceOmlxApiKey?: string;
      inferenceDecodeEndpoint?: string;
      inferenceEncodeEndpoint?: string;
      inferenceMaxNumCtx?: number;
      inferenceOllamaSlots?: number;
      inferenceOllamaKvCacheType?: 'f16' | 'q8_0' | 'q4_0';
      inferenceOllamaKeepAlive?: number;
    } = { inferenceBackend: opts.backend };
    if (opts.model !== undefined) {
      settings.inferenceModel = opts.model ?? undefined;
    }
    if (opts.embeddingModel !== undefined) {
      settings.inferenceEmbeddingModel = opts.embeddingModel ?? undefined;
    }
    if (opts.visionModel !== undefined) {
      settings.inferenceVisionModel = opts.visionModel ?? undefined;
    }
    if (opts.vllmApiKey !== undefined) {
      settings.inferenceVllmApiKey = opts.vllmApiKey?.trim() ? opts.vllmApiKey.trim() : undefined;
    }
    if (opts.vllmUrl !== undefined) {
      settings.inferenceVllmUrl = opts.vllmUrl?.trim() ? opts.vllmUrl.trim() : undefined;
    }
    if (opts.omlxUrl !== undefined) {
      settings.inferenceOmlxUrl = opts.omlxUrl?.trim() ? opts.omlxUrl.trim() : undefined;
    }
    if (opts.omlxApiKey !== undefined) {
      settings.inferenceOmlxApiKey = opts.omlxApiKey?.trim() ? opts.omlxApiKey.trim() : undefined;
    }
    if (opts.decodeEndpoint !== undefined) {
      settings.inferenceDecodeEndpoint = opts.decodeEndpoint?.trim() ? opts.decodeEndpoint.trim() : undefined;
    }
    if (opts.encodeEndpoint !== undefined) {
      settings.inferenceEncodeEndpoint = opts.encodeEndpoint?.trim() ? opts.encodeEndpoint.trim() : undefined;
    }
    if (opts.maxNumCtx !== undefined) {
      settings.inferenceMaxNumCtx = opts.maxNumCtx ?? undefined;
    }
    if (opts.ollamaSlots !== undefined) {
      settings.inferenceOllamaSlots = opts.ollamaSlots ?? undefined;
    }
    if (opts.ollamaKeepAlive !== undefined) {
      settings.inferenceOllamaKeepAlive = opts.ollamaKeepAlive ?? undefined;
    }
    if (opts.ollamaKvCacheType !== undefined) {
      settings.inferenceOllamaKvCacheType = opts.ollamaKvCacheType ?? undefined;
    }
    await this.setUserSettings(settings);
    return this.getInferencePreferences();
  }

  /**
   * Operator-editable Hub Pool tuning. `poolEnabled` here is the *persisted* switch only — it says
   * nothing about `HUB_POOL_USER_DISABLED`, which overrides it. Resolve the two with
   * `resolveHubPoolEnabled(prefs.poolEnabled)` rather than reading this field as the effective state.
   */
  public getHubPoolPreferences(): HubPoolPreferences {
    return {
      poolEnabled: this.config.userSettings.hubPoolEnabled ?? true,
      poolOutboundEnabled: this.config.userSettings.hubPoolOutboundEnabled ?? true,
      poolInboundEnabled: this.config.userSettings.hubPoolInboundEnabled ?? true,
      poolLocalAffinity: this.config.userSettings.hubPoolLocalAffinity ?? DEFAULT_POOL_LOCAL_AFFINITY,
      poolHealthPollSeconds: this.config.userSettings.hubPoolHealthPollSeconds ?? DEFAULT_POOL_HEALTH_POLL_SECONDS,
      // `?? false`, not `?? true`: this is the one pool switch that is opt-IN, because it removes a
      // code path older peers still depend on. See `HubPoolPreferences.poolRequireSignedPeers`.
      poolRequireSignedPeers: this.config.userSettings.hubPoolRequireSignedPeers ?? false,
      // `?? true`: the container rollup is an opt-OUT, like the three switches above and unlike the
      // one directly before it. See `HubPoolPreferences.poolShareContainerStats` for the trade.
      poolShareContainerStats: this.config.userSettings.hubPoolShareContainerStats ?? true,
      poolPressureWeight: this.config.userSettings.hubPoolPressureWeight ?? DEFAULT_POOL_PRESSURE_WEIGHT,
      // `?? null`: no ceiling is the default, and a cleared ceiling is an absent key rather than a
      // stored null — see `setHubPoolPreferences`.
      poolMaxPromptTokens: this.config.userSettings.hubPoolMaxPromptTokens ?? null,
      poolProbeSnapshotTtlMs: this.config.userSettings.hubPoolProbeSnapshotTtlMs ?? DEFAULT_POOL_PROBE_SNAPSHOT_TTL_MS,
      poolPrefixAffinityMaxInFlight: this.config.userSettings.hubPoolPrefixAffinityMaxInFlight ?? DEFAULT_POOL_PREFIX_AFFINITY_MAX_IN_FLIGHT,
      poolPrefixAffinityMargin: this.config.userSettings.hubPoolPrefixAffinityMargin ?? DEFAULT_POOL_PREFIX_AFFINITY_MARGIN,
      poolSlotAwareness: this.config.userSettings.hubPoolSlotAwareness ?? DEFAULT_POOL_SLOT_AWARENESS,
      // A fresh array every read, so a caller that sorts or splices what it got cannot mutate the
      // in-memory settings the next request will rank against.
      poolPins: [...(this.config.userSettings.hubPoolPins ?? [])],
      // `?? true`: opt-OUT. See `HubPoolPreferences.poolRouteAppsAlways` for the measurement behind it.
      poolRouteAppsAlways: this.config.userSettings.hubPoolRouteAppsAlways ?? true,
      // `?? false`: opt-IN, like `poolRequireSignedPeers`. See `HubPoolPreferences.poolMdnsEnabled`
      // for the fleet measurement that made off the default.
      poolMdnsEnabled: this.config.userSettings.hubPoolMdnsEnabled ?? false,
    };
  }

  /**
   * Persist Hub Pool tuning. Every field is optional and `undefined` leaves it unchanged. The prompt
   * ceiling is the one field with a "clear" state, because its default is the absence of a value:
   * `null` removes the key from settings.json rather than storing a null the boot parse would have to
   * understand.
   */
  public async setHubPoolPreferences(preferences: Partial<HubPoolPreferences>): Promise<HubPoolPreferences> {
    const settings: {
      hubPoolEnabled?: boolean;
      hubPoolOutboundEnabled?: boolean;
      hubPoolInboundEnabled?: boolean;
      hubPoolLocalAffinity?: number;
      hubPoolHealthPollSeconds?: number;
      hubPoolRequireSignedPeers?: boolean;
      hubPoolShareContainerStats?: boolean;
      hubPoolPressureWeight?: number;
      hubPoolMaxPromptTokens?: number;
      hubPoolProbeSnapshotTtlMs?: number;
      hubPoolPrefixAffinityMaxInFlight?: number;
      hubPoolPrefixAffinityMargin?: number;
      hubPoolSlotAwareness?: number;
      hubPoolPins?: HubPoolPin[];
      hubPoolRouteAppsAlways?: boolean;
      hubPoolMdnsEnabled?: boolean;
    } = {};
    if (preferences.poolEnabled !== undefined) {
      settings.hubPoolEnabled = preferences.poolEnabled;
    }
    if (preferences.poolOutboundEnabled !== undefined) {
      settings.hubPoolOutboundEnabled = preferences.poolOutboundEnabled;
    }
    if (preferences.poolInboundEnabled !== undefined) {
      settings.hubPoolInboundEnabled = preferences.poolInboundEnabled;
    }
    if (preferences.poolLocalAffinity !== undefined) {
      settings.hubPoolLocalAffinity = preferences.poolLocalAffinity;
    }
    if (preferences.poolHealthPollSeconds !== undefined) {
      settings.hubPoolHealthPollSeconds = preferences.poolHealthPollSeconds;
    }
    if (preferences.poolRequireSignedPeers !== undefined) {
      settings.hubPoolRequireSignedPeers = preferences.poolRequireSignedPeers;
    }
    if (preferences.poolShareContainerStats !== undefined) {
      settings.hubPoolShareContainerStats = preferences.poolShareContainerStats;
    }
    if (preferences.poolPressureWeight !== undefined) {
      settings.hubPoolPressureWeight = preferences.poolPressureWeight;
    }
    // An explicit `undefined` value, not a skipped key: `mergeSettingsToDisk` spreads it over the file
    // and JSON drops it, which is how the ceiling is cleared, while the key's presence still counts as
    // a change for the no-op guard below.
    if (preferences.poolMaxPromptTokens !== undefined) {
      settings.hubPoolMaxPromptTokens = preferences.poolMaxPromptTokens ?? undefined;
    }
    if (preferences.poolProbeSnapshotTtlMs !== undefined) {
      settings.hubPoolProbeSnapshotTtlMs = preferences.poolProbeSnapshotTtlMs;
    }
    if (preferences.poolPrefixAffinityMaxInFlight !== undefined) {
      settings.hubPoolPrefixAffinityMaxInFlight = preferences.poolPrefixAffinityMaxInFlight;
    }
    if (preferences.poolPrefixAffinityMargin !== undefined) {
      settings.hubPoolPrefixAffinityMargin = preferences.poolPrefixAffinityMargin;
    }
    if (preferences.poolSlotAwareness !== undefined) {
      settings.hubPoolSlotAwareness = preferences.poolSlotAwareness;
    }
    // The whole list, never a delta: pins have no per-row identity in settings.json, so the pin
    // service computes the next array and this persists it. `undefined` still means "leave alone",
    // which is what keeps every other pool PATCH from wiping an operator's pins.
    if (preferences.poolPins !== undefined) {
      settings.hubPoolPins = preferences.poolPins;
    }
    if (preferences.poolRouteAppsAlways !== undefined) {
      settings.hubPoolRouteAppsAlways = preferences.poolRouteAppsAlways;
    }
    if (preferences.poolMdnsEnabled !== undefined) {
      settings.hubPoolMdnsEnabled = preferences.poolMdnsEnabled;
    }
    // A no-op PATCH does not rewrite settings.json: it has nothing to save, and every write rewrites
    // the whole file and holds up the saves queued behind it.
    if (Object.keys(settings).length > 0) {
      await this.setUserSettings(settings);
    }
    return this.getHubPoolPreferences();
  }

  /**
   * Inference-backend observation mode as persisted. `undefined` means the operator has never
   * chosen, which `resolveInferenceSupervisionMode` reads as `'off'` — the default is opt-in
   * precisely so an untouched appliance keeps doing no polling at all.
   */
  public getInferenceSupervisionMode(): InferenceSupervisionMode | undefined {
    return this.config.userSettings.inferenceSupervisionMode;
  }

  /** Persisted observation interval in seconds; `undefined` falls back to DEFAULT_SUPERVISION_POLL_SECONDS. */
  public getInferenceSupervisionPollSeconds(): number | undefined {
    return this.config.userSettings.inferenceSupervisionPollSeconds;
  }

  public getInferenceCloudProviders(): CloudProviderConfig[] {
    return this.config.userSettings.inferenceCloudProviders ?? [];
  }

  public async setInferenceCloudProviders(providers: CloudProviderConfig[]) {
    await this.setUserSettings({ inferenceCloudProviders: providers });
    return this.getInferenceCloudProviders();
  }

  /**
   * Record the zone Portal assigned this Hub at pairing: in memory, in the data .env file, and in
   * settings.json as `portalDomain`. Only the last survives a restart. The container's environment
   * keeps the DOMAIN it was created with, before pairing, and boot lets `portalDomain` win over it
   * (`resolveHubDomain`, CI-Hub#1894).
   */
  public async setDomain(domain: string) {
    // In memory first, so this process uses the new zone even if a write below fails.
    this.config.domain = domain;
    this.config.userSettings.domain = domain;
    process.env.DOMAIN = domain;

    try {
      let envFile = '';
      try {
        envFile = fs.readFileSync(this.envPath, 'utf8');
      } catch {
        // file may not exist yet
      }

      const envMap = this.envUtils.envStringToMap(envFile);
      envMap.set('DOMAIN', domain);
      const newContent = this.envUtils.envMapToString(envMap);
      await fs.promises.writeFile(this.envPath, newContent, 'utf8');

      this.logger.info(`Updated DOMAIN in data .env to: ${domain}`);
    } catch (error) {
      this.logger.error('Failed to update DOMAIN in .env', error);
    }

    try {
      await this.mergeSettingsToDisk({ portalDomain: domain });
    } catch (error) {
      this.logger.error(`Failed to save portalDomain to settings.json: ${describeSettingsError(error)}`);
    }
  }
}
