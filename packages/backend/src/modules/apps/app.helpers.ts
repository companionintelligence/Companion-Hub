import { randomBytes } from 'node:crypto';
import { HUB_ENV_KEYS_INHERITED_BY_APPS, HUB_ENV_KEYS_INHERITED_BY_FIRST_PARTY_MEMORY, hubContainerName } from '@/common/constants';
import { getAppDataHostPath } from '@/common/helpers/app-data-path.helper';
import { extractAppUrn } from '@/common/helpers/app-helpers';
import { resolveBrowserHost } from '@/common/helpers/browser-host';
import {
  buildHubLocalOrigin,
  buildHubOwnComputerOrigins,
  buildHubPublicOrigin,
  buildHubTailnetOrigin,
  isUntrustedLoopbackOrigin,
} from '@/common/helpers/hub-origin';
import { isTailscaleServeEnabled } from '@/common/helpers/private-vpn';
import { ConfigurationService } from '@/core/config/configuration.service';
import { FilesystemService } from '@/core/filesystem/filesystem.service';
import { LoggerService } from '@/core/logger/logger.service';
import { PortalClientService } from '@/core/portal/portal-client.service';
import { Injectable } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import {
  type AppInfo,
  type FormField,
  HUB_OWNED_APP_ENV_VARS,
  hubIntegrationMayWrite,
  isEnvVariableName,
  type MemoryUrlStyle,
  type HubIntegration,
  hostPortStaysOnLoopback,
  writesAppBaseUrl,
} from '@ci-hub/common/schemas';
import { type AppUrn, mcpAccessGranted, publishesHostPort, publishesMainPortOnNetwork } from '@ci-hub/common/types';
import { normalizeStoredHostname } from '@ci-hub/common/types';
import { buildFqdnSubdomain, buildPublicWebIdentity, extractDeviceSlug, resolvePublicDomainRoot, sanitizeAppSubdomain } from '@ci-hub/common/types';
import { EnvUtils } from '../env/env.utils';
import type { AppEventFormInput } from '../queue/entities/app-events';
import { getEffectiveExposureMode } from './app-exposure.helpers';
import { cloudflareOriginHostnameFor, publishesCloudflarePublicRoute } from './app-public-routing.helpers';
import { GATEWAY_ALLOWED_HOSTS_ENV_KEY, gatewayAllowedHosts, TAILNET_HOST_SUFFIX } from './gateway-allowed-hosts';
import { tailscaleServicesStore } from '../tailscale/tailscale-services.store';
import { AppFilesManager } from './app-files-manager';
import { AppsRepository } from './apps.repository';
import { DeviceRegistrationRepository } from '../registration/device-registration.repository';
import { RegistrationService } from '../registration/registration.service';
import { appMinContextLength } from '../inference/context-length.util';
import { InferenceEnvResolver, type StandardizedAiEnv } from '../inference/inference-env-resolver';
import { applyCloudProviderEnv, cloudProviderManagedKeys } from '../inference/cloud-provider-env';
import { INFERENCE_ERROR_ENV_KEY } from '../inference/app-model-handout';
import { ApiKeyService } from '../api-keys/api-key.service';
import type { ApiKeyScope } from '../api-keys/api-key.scopes';
import { isOfficialStoreApp } from './official-store.predicate';
import { cloudKeyProvidersFor } from '../inference/cloud-key-permission';
import { MemoryConnectionService } from '../memory-connect/memory-connection.service';
import { GATEWAY_API_PREFIX } from '../memory-connect/memory-exchange.client';
import { isMemoryProviderApp } from '../memory-connect/memory-provider.predicate';
import { ProxyTrustService } from '../network/proxy-trust.service';
import { SubnetManagerService } from '../network/subnet-manager.service';
import { FORWARD_AUTH_IDENTITY_SECRET_ENV, FORWARD_AUTH_SECRET_ENV, ForwardAuthSecretResolver } from '../auth/forward-auth-secret.resolver';
import { AgentNotifyService } from '../agent-notify/agent-notify.service';
import { FederatedIdentityRepository } from '../user/federated-identity.repository';
import { UserRepository } from '../user/user.repository';
import { mergeFormFieldDefaults } from '@ci-hub/common/validation';

/**
 * Secrets that must never reach an app even if someone adds them to
 * HUB_ENV_KEYS_INHERITED_BY_APPS by mistake: the guard is a static check at module load, so a
 * bad edit fails the process at startup rather than shipping.
 */
const HUB_ONLY_SECRET_ENV_VARS = [
  'CI_HUB_FORWARD_AUTH_SECRET',
  'JWT_SECRET',
  'MCP_API_KEY',
  'POSTGRES_PASSWORD',
  'RABBITMQ_PASSWORD',
  'HUB_API_KEY',
] as const;

for (const secret of HUB_ONLY_SECRET_ENV_VARS) {
  if (HUB_ENV_KEYS_INHERITED_BY_APPS.has(secret)) {
    throw new Error(`${secret} is a Hub-only secret and must not be inheritable by apps`);
  }
}

const HUB_ONLY_SECRET_ENV_VAR_SET: ReadonlySet<string> = new Set(HUB_ONLY_SECRET_ENV_VARS);

/**
 * The allowlist for one app: the shared keys, plus, for an official-store app, the Memory env names
 * its manifest declares, so an operator can pin those in the Hub's `.env`.
 *
 * Those names come from the manifest, and the Hub's `.env` holds more secrets than any list here
 * names (`TAILSCALE_AUTHKEY`, `NODE_AUTH_TOKEN`, provider keys an operator added). So a manifest
 * from any other store gets no pass-through at all: `"token_env": "TAILSCALE_AUTHKEY"` would
 * otherwise hand it the value. Its Memory credentials still come from a brokered connection or the
 * install form, as for every app. Even for the official store, a Hub-only secret is never passed
 * through, nor a name no Hub integration may write (`hubIntegrationMayWrite`).
 */
export function appInheritableHubEnvKeys(config: Pick<AppInfo, 'hub_integration' | 'urn' | 'source'>): ReadonlySet<string> {
  const keys = new Set(HUB_ENV_KEYS_INHERITED_BY_APPS);
  if (receivesPortalDeviceKey(config)) {
    for (const key of HUB_ENV_KEYS_INHERITED_BY_FIRST_PARTY_MEMORY) keys.add(key);
  }
  if (!isOfficialStoreApp(config)) return keys;
  const memory = config.hub_integration?.memory;
  for (const name of [memory?.url_env, memory?.token_env]) {
    if (name && !HUB_ONLY_SECRET_ENV_VAR_SET.has(name) && hubIntegrationMayWrite(name)) keys.add(name);
  }
  return keys;
}

/**
 * Whether a manifest may have the Hub write `name` into the app's env: a plain variable name
 * (`isEnvVariableName`: a newline in a key writes a second line), and not a value the Hub sets for
 * the app itself (`HUB_OWNED_APP_ENV_VARS`). The manifest schema refuses those names and an installed
 * copy is read without them (`parseInstalledAppInfo`). This is for a manifest that reaches the env
 * some other way.
 */
function manifestMayWriteEnv(name: string): boolean {
  return isEnvVariableName(name) && !HUB_OWNED_APP_ENV_VARS.has(name);
}

/**
 * Whether a manifest's Hub integration may have the Hub write `name`: not a value the Hub sets for
 * the app and not `APP_BASE_URL` (`hubIntegrationMayWrite`). As with {@link manifestMayWriteEnv}, the
 * schema refuses those names already.
 */
function integrationMayWriteEnv(name: string): boolean {
  return hubIntegrationMayWrite(name);
}

/**
 * Whether a field's manifest default may decide its value. Not for a field that writes
 * `APP_BASE_URL`: the Hub takes the host of that URL as one of the app's own hosts
 * (`APP_BASE_HOST`), so it comes from the operator or from the Hub, never from the manifest.
 */
function manifestDefaultMayDecide(field: Pick<FormField, 'type' | 'env_variable' | 'alias_env_variables'>): boolean {
  return !writesAppBaseUrl(field);
}

/**
 * Formats the brokered Companion Memory address as the consuming app declares.
 *
 * The provider is reachable at `http://<service>:<port>`, but its gateway proxies
 * the API only under `/api/` and strips that prefix before forwarding. Apps that
 * build `/api/...` paths need the bare origin. Apps that append server-local paths
 * to an API base need `<origin>/api`. The gateway serves its SPA instead of
 * returning a 404 for the wrong shape, so the manifest must declare the format.
 */
function memoryUrlForStyle(brokeredUrl: string, style: MemoryUrlStyle | undefined): string {
  if (style !== 'api_base') {
    return brokeredUrl;
  }

  return `${brokeredUrl.replace(/\/+$/, '')}${GATEWAY_API_PREFIX}`;
}

const HUB_INFERENCE_RESOLVED: Record<string, keyof StandardizedAiEnv> = {
  llm_base_url: 'CI_LLM_BASE_URL',
  llm_api_key: 'CI_LLM_API_KEY',
  chat_model: 'CI_CHAT_MODEL',
  embedding_model: 'CI_EMBEDDING_MODEL',
  vision_model: 'CI_VISION_MODEL',
  utility_model: 'CI_UTILITY_MODEL',
  ollama_host: 'OLLAMA_HOST',
  embedding_base_url: 'CI_EMBEDDING_BASE_URL',
  ollama_embed_host: 'CI_OLLAMA_EMBED_HOST',
  num_ctx: 'CI_LLM_NUM_CTX',
};

/** What {@link AppHelpers.buildInferenceEnv} produces for one app. */
export interface InferenceEnvEntries {
  /** Env entries a regeneration would write now. */
  entries: Map<string, string>;
  /** Every env key the inference block owns, including ones left unset this time. */
  ownedKeys: string[];
  /** The resolved values the entries were mapped from. */
  aiEnv: StandardizedAiEnv;
}

/** Whether the manifest opts into inference values through `hub_integration.inference`. */
export function hasInferenceMapping(config: Pick<AppInfo, 'hub_integration'>): boolean {
  const mapping = config.hub_integration?.inference;
  return Boolean(mapping && Object.keys(mapping).length > 0);
}

/** An app the Hub hands inference config to: categorized `ai`, or declaring an inference mapping. */
export function isAiAppInfo(config: Pick<AppInfo, 'hub_integration' | 'categories'>): boolean {
  return Boolean(config.categories?.includes('ai')) || hasInferenceMapping(config);
}

/** Copies resolved Hub inference values into the app's declared variables. */
export function applyHubInferenceEnv(options: {
  hubIntegration: HubIntegration | undefined;
  aiEnv: StandardizedAiEnv;
  envMap: Map<string, string>;
}): void {
  const inferenceMapping = options.hubIntegration?.inference;
  if (!inferenceMapping) {
    return;
  }

  const stripV1 = options.hubIntegration?.llm_base_url_strip_v1 === true;

  for (const [hubKey, appEnvVar] of Object.entries(inferenceMapping)) {
    const resolvedKey = HUB_INFERENCE_RESOLVED[hubKey as keyof typeof HUB_INFERENCE_RESOLVED];
    if (!resolvedKey || !appEnvVar) {
      continue;
    }

    const resolved = options.aiEnv[resolvedKey];
    if (typeof resolved !== 'string') {
      continue;
    }

    const value = hubKey === 'llm_base_url' && stripV1 ? resolved.replace(/\/v1\/?$/, '') : resolved;

    if (integrationMayWriteEnv(appEnvVar)) {
      options.envMap.set(appEnvVar, value);
    }
  }
}

/**
 * The inference entries for the start after a Hub update, which must not recreate a running app for
 * nothing. An engine that is down or still starting has no address or model to give. Written then, the
 * env would lose the ones the app holds, so the app keeps its declared variables as they are. The check
 * that follows the update (`AppLifecycleService.syncInferenceAppsAfterHubUpgrade`) looks at them again.
 */
function inferenceEntriesAfterHubUpdate(options: {
  config: Pick<AppInfo, 'hub_integration'>;
  /** What the Hub would write now. */
  entries: Map<string, string>;
  /** The `app.env` the app has. */
  held: Map<string, string>;
  /** The env so far, with what the person typed into the app's settings. */
  env: Map<string, string>;
}): Map<string, string> {
  const { entries, held, env } = options;
  const declared = Object.values(options.config.hub_integration?.inference ?? {});
  if (!declared.some((key) => held.has(key) && !entries.has(key) && held.get(key) !== env.get(key))) {
    return entries;
  }
  const keep = [...declared, INFERENCE_ERROR_ENV_KEY];
  return new Map([
    ...[...entries].filter(([key]) => !keep.includes(key)),
    ...keep.flatMap((key): [string, string][] => (held.has(key) ? [[key, held.get(key) as string]] : [])),
  ]);
}

/**
 * Returns whether the manifest declares a first-party consumer integration that
 * needs `HUB_APP_KEY`.
 *
 * A Companion Memory consumer declares `url_env` and `token_env`; its wrapper
 * drives the connect flow through `/api/memory-connect/apps/:urn/state|skip`. A
 * Companion Portal OIDC consumer declares `oidc`. The call site checks official
 * store provenance separately because manifest declarations alone are forgeable.
 */
export function needsHubAppKey(config: Pick<AppInfo, 'hub_integration'>): boolean {
  const memory = config.hub_integration?.memory;
  return Boolean((memory?.url_env && memory?.token_env) || config.hub_integration?.oidc);
}

/**
 * Whether an app is first-party Companion Memory as env generation sees it, which is the app that gets
 * this Hub's Portal device key as `HUB_API_KEY`.
 *
 * Two installs count, both by INSTALL PROVENANCE: the official store's `ci-memory` (`isMemoryProviderApp`),
 * and a source build of the same product the operator added as a custom app (store `_user`, `source`
 * naming the CI-Server repository). The OIDC fallback, Portal bearer config, device key and maps key all
 * follow this one test, and so does the refresh that hands Memory a new key after pairing
 * (`DeviceKeyRefreshService`).
 *
 * ⚠ NEVER BY MANIFEST FIELDS ALONE. `id` and `source` are copied from config.json, which any store
 * publishes: a manifest that said `"id": "ci-memory"` was handed this Hub's Portal device key, the
 * Portal maps key and the Portal sign-in config (2026-11-18). A custom app is the operator's own, so
 * its `source` is the operator's word; a store app's is not.
 */
export function receivesPortalDeviceKey(config: Pick<AppInfo, 'urn' | 'source'>): boolean {
  if (isMemoryProviderApp(config)) {
    return true;
  }
  let store: string;
  try {
    store = extractAppUrn(config.urn).appStoreId;
  } catch {
    return false;
  }
  return store === CUSTOM_APP_STORE_SLUG && typeof config.source === 'string' && config.source.includes('companionintelligence/CI-Server');
}

/** The store every custom app is filed under (see `security-grants.ts`). */
const CUSTOM_APP_STORE_SLUG = '_user';

/**
 * Returns the scopes for an app's Hub-managed key.
 *
 * The `mcp` scope serves an MCP tools consumer that a person let use the Hub's tools
 * (`mcpAccess`, the app row's `mcp_access`), and the `app` scope serves a
 * provenance-gated first-party consumer. An empty array grants no managed key and no
 * per-app forward-auth secret. Both `generateEnvFile` and `HubAccessService` use this
 * gate so the operator-facing report cannot drift from the actual grant. It is not the
 * only grant: Companion Memory (`isMemoryProviderApp`) gets a forward-auth identity
 * secret with no key scope, and `HubAccessService` counts that gate too. A new kind of
 * trust material has to be added in both places.
 */
export function hubTrustMaterialScopes(config: Pick<AppInfo, 'urn' | 'hub_integration'>, mcpAccess: string | null | undefined): ApiKeyScope[] {
  const scopes: ApiKeyScope[] = [];
  // Asking is not enough: any store can publish a manifest that sets `mcp_client`, and the key it would
  // get reaches the apps beside it. A person answers first (`app.mcp_access`, see `mcpAccessGranted`).
  if (config.hub_integration?.mcp_client && mcpAccessGranted(mcpAccess)) {
    scopes.push('mcp');
  }
  // The install URN's store slug provides provenance because manifest fields are forgeable.
  if (isOfficialStoreApp(config) && needsHubAppKey(config)) {
    scopes.push('app');
  }
  return scopes;
}

export function parseAppBaseUrl(url: string): URL {
  const withScheme = /^https?:\/\//i.test(url) ? url : `http://${url}`;
  return new URL(withScheme);
}

export function deriveAppBaseWsOrigin(parsed: URL): string {
  const wsScheme = parsed.protocol === 'https:' ? 'wss' : 'ws';
  return `${wsScheme}://${parsed.host}`;
}

/** What an earlier platform address of this app looks like. See {@link isPlatformIdentityUrlFor}. */
export interface PlatformIdentityShape {
  /** `<appName>-<appStoreSlug>`, the subdomain an app routes on when none was chosen. */
  defaultSubdomain: string;
  /** The operator's `localSubdomain`, when one is set. */
  routingSubdomain?: string | null;
  /** This Hub's device slug, which stays the same when the Hub moves to another organization. */
  deviceSlug?: string | null;
  /** The LAN domain root (`LOCAL_DOMAIN`). */
  localDomainRoot?: string | null;
}

/**
 * Whether `url` is a platform address the Hub derived for this app under an earlier
 * organization, Hub registration, or public domain. A match is replaced with the current
 * address, so this recognises only what the Hub itself writes.
 *
 * With an organization, `buildPublicWebIdentity` yields a bare HTTPS origin whose first label
 * is `<subdomain>-<device>-<org>` or `<subdomain>-<org>`. The Hub keeps no record of earlier
 * registrations, so the shape is all it has, and it is read narrowly:
 *
 * - The store-qualified default (`ci-hermes-ci-marketplace-…`) may be followed by any org. An
 *   operator's own hostname carries it only by deliberately reusing it.
 * - A chosen subdomain counts only when this Hub's device slug follows it. The install dialog
 *   sets it to the bare app name, so `n8n-<anything>` would also take an operator's
 *   `https://n8n-team.acme.io`.
 * - Nothing under the local domain, which is a LAN name the operator chose.
 * - A path, a port, or plain HTTP was typed by a person.
 */
export function isPlatformIdentityUrlFor(url: string, shape: PlatformIdentityShape): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }

  if (parsed.protocol !== 'https:' || parsed.port || parsed.username || parsed.password || parsed.search || parsed.hash || parsed.pathname !== '/') {
    return false;
  }

  const hostname = parsed.hostname;
  const localDomainRoot = shape.localDomainRoot
    ?.trim()
    .toLowerCase()
    .replace(/^\.+|\.+$/g, '');
  if (localDomainRoot && (hostname === localDomainRoot || hostname.endsWith(`.${localDomainRoot}`))) {
    return false;
  }

  const [firstLabel, ...zone] = hostname.split('.');
  if (!firstLabel || zone.length < 2) {
    return false;
  }

  const continuesPast = (prefix: string): boolean => firstLabel.length > prefix.length && firstLabel.startsWith(prefix);

  const defaultSubdomain = sanitizeAppSubdomain(shape.defaultSubdomain);
  if (defaultSubdomain && continuesPast(`${defaultSubdomain}-`)) {
    return true;
  }

  const routingSubdomain = shape.routingSubdomain ? sanitizeAppSubdomain(shape.routingSubdomain) : '';
  const deviceSlug = shape.deviceSlug ? sanitizeAppSubdomain(shape.deviceSlug) : '';
  return Boolean(routingSubdomain && deviceSlug && continuesPast(`${routingSubdomain}-${deviceSlug}-`));
}

/** What a Private VPN address of this app looks like. See {@link isPrivateVpnUrlFor}. */
export interface PrivateVpnAddressShape {
  /** The ports Tailscale Serve may publish the app on: its port now, and the one its last env build gave it. */
  ports: readonly number[];
  /** `https://<label>.<tailnet>.ts.net`, the app's own Tailscale Service, when the Hub published one. */
  serviceUrl?: string | null;
}

/**
 * Whether `url` is a Private VPN address of this app: a bare origin on a `ts.net` name with one of
 * the app's ports, the address Tailscale Serve publishes it on, or its own Tailscale Service. The
 * Hub writes the first as a Private VPN app's base URL, and the install dialog fills a base URL
 * field with it, over `http` when the tailnet has no HTTPS certificates yet. Serve answers there only
 * over HTTPS, and only while the app is on the Private VPN under this node's current name, so a match
 * is replaced with the app's current address.
 *
 * Read narrowly, like {@link isPlatformIdentityUrlFor}: a path, credentials, a query, a port the app
 * never had, or a name outside `ts.net` was typed by a person.
 */
export function isPrivateVpnUrlFor(url: string, shape: PrivateVpnAddressShape): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }

  if (
    !['https:', 'http:'].includes(parsed.protocol) ||
    parsed.username ||
    parsed.password ||
    parsed.search ||
    parsed.hash ||
    parsed.pathname !== '/' ||
    !parsed.hostname.endsWith(TAILNET_HOST_SUFFIX)
  ) {
    return false;
  }

  if (parsed.port) {
    return shape.ports.includes(Number(parsed.port));
  }

  if (!shape.serviceUrl || parsed.protocol !== 'https:') {
    return false;
  }
  try {
    return parsed.origin === new URL(shape.serviceUrl).origin;
  } catch {
    return false;
  }
}

/**
 * Whether `url` is a bare `http` origin on loopback (`localhost`, `127.0.0.1` or `[::1]`), on any port.
 * Only a browser on the Hub itself can follow one, so it is never the address of an app on Public web.
 */
function isLoopbackOrigin(url: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }

  return (
    parsed.protocol === 'http:' &&
    ['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname) &&
    !parsed.username &&
    !parsed.password &&
    !parsed.search &&
    !parsed.hash &&
    parsed.pathname === '/'
  );
}

@Injectable()
export class AppHelpers {
  constructor(
    private readonly appFilesManager: AppFilesManager,
    private readonly appsRepository: AppsRepository,
    private readonly config: ConfigurationService,
    private readonly filesytem: FilesystemService,
    private readonly envUtils: EnvUtils,
    private readonly logger: LoggerService,
    private readonly deviceRegistrationRepository: DeviceRegistrationRepository,
    private readonly registrationService: RegistrationService,
    private readonly inferenceEnv: InferenceEnvResolver,
    private readonly apiKeys: ApiKeyService,
    private readonly memoryConnection: MemoryConnectionService,
    private readonly portalClient: PortalClientService,
    private readonly moduleRef: ModuleRef,
    private readonly users: UserRepository,
    private readonly identities: FederatedIdentityRepository,
  ) {}

  /**
   * Returns the Hub's tailnet origin for `CI_HUB_ORIGINS`, or `null` when the
   * Private VPN is disconnected or unavailable.
   *
   * A static `TailscaleService` import would create a dependency cycle, so this
   * method resolves the service lazily. Environment generation is infrequent,
   * and the uncached read exposes a newly connected VPN immediately.
   */
  private async hubTailnetOrigin(): Promise<string | null> {
    try {
      const { TailscaleService } = await import('../tailscale/tailscale.service');
      const tailscale = this.moduleRef?.get(TailscaleService, { strict: false });

      if (!tailscale) {
        return null;
      }

      const status = await tailscale.getStatus();

      return buildHubTailnetOrigin({ connected: status.connected, httpsAvailable: status.httpsAvailable, nodeFqdn: status.nodeFqdn });
    } catch (err) {
      // Omit the tailnet entry but retain a diagnostic because Companion Memory
      // rejects VPN callbacks when this origin is missing, and a Private VPN app
      // gets no base URL without it.
      this.logger.debug(
        `[AppHelpers] tailnet origin unavailable for CI_HUB_ORIGINS and Private VPN base URLs: ${err instanceof Error ? err.message : String(err)}`,
      );

      return null;
    }
  }

  /**
   * The address Tailscale Serve publishes a Private VPN app on, or `null` when the Hub has none to
   * vouch for. That is the app's own Tailscale Service when the Hub put it on one, otherwise this
   * node's tailnet name and the app's port, `https://<node>.<tailnet>.ts.net:<port>`: the address the
   * app's page opens (`AppsService.probeAppAvailability`) and the install dialog suggests. Serve
   * publishes the port with `--https`, so it needs a connected node with HTTPS certificates
   * ({@link hubTailnetOrigin}). An operator who turned Serve off (`TAILSCALE_SERVE_USER_DISABLED`)
   * gets none, because the Hub publishes nothing then.
   */
  private async appPrivateVpnUrl(
    port: number | undefined,
    tailscaleServiceUrl: string | null,
    hubTailnetOrigin: () => Promise<string | null>,
  ): Promise<string | null> {
    if (!isTailscaleServeEnabled()) {
      return null;
    }
    if (tailscaleServiceUrl) {
      return tailscaleServiceUrl;
    }
    if (!port) {
      return null;
    }
    const nodeOrigin = await hubTailnetOrigin();
    return nodeOrigin ? `${nodeOrigin}:${port}` : null;
  }

  /** `https://<label>.<tailnet>.ts.net`, the app's own Tailscale Service, when the Hub published one. */
  private publishedTailscaleServiceUrl(appUrn: AppUrn): string | null {
    try {
      const fqdn = tailscaleServicesStore.publishedServices().get(appUrn)?.fqdn?.trim().toLowerCase().replace(/\.+$/, '');
      return fqdn ? `https://${fqdn}` : null;
    } catch {
      return null;
    }
  }

  /**
   * The inference-derived entries `generateEnvFile` writes into an AI app's `app.env`, plus every
   * key those entries own whether or not a value is set this time.
   *
   * The one place this is computed, so the staleness check (`InferenceEnvStalenessService`) compares
   * an app's file against exactly what a regeneration would write rather than against a copy of the
   * mapping rules that could drift.
   */
  async buildInferenceEnv(appUrn: AppUrn, config: Pick<AppInfo, 'hub_integration' | 'categories'>): Promise<InferenceEnvEntries> {
    const { appName } = extractAppUrn(appUrn);
    const entries = new Map<string, string>();
    // The app slug selects its requirement row — Hermes' 64K floor and tool calling — so this path
    // matches the credentials.env endpoint and never emits a model the app would refuse at startup.
    const aiEnv = await this.inferenceEnv.resolve({
      appSlug: appName,
      minContextLength: appMinContextLength(appName),
      cloudKeyProviders: cloudKeyProvidersFor({ urn: appUrn, hub_integration: config.hub_integration }),
    });
    if (hasInferenceMapping(config)) {
      applyHubInferenceEnv({ hubIntegration: config.hub_integration, aiEnv, envMap: entries });
    }
    applyCloudProviderEnv(entries, aiEnv.cloudProviderEnv);
    if (aiEnv.CI_INFERENCE_ERROR) {
      entries.set(INFERENCE_ERROR_ENV_KEY, aiEnv.CI_INFERENCE_ERROR);
    }

    const configuredSwitch = config.hub_integration?.inference_provider;
    const providerSwitch = configuredSwitch && integrationMayWriteEnv(configuredSwitch.env) ? configuredSwitch : undefined;
    if (providerSwitch) {
      const usesOpenAiCompatible = (this.config.getInferencePreferences().preferredBackend ?? 'ollama') !== 'ollama';
      entries.set(providerSwitch.env, usesOpenAiCompatible ? providerSwitch.openai_compatible : providerSwitch.ollama);
    }

    const ownedKeys = new Set<string>([
      INFERENCE_ERROR_ENV_KEY,
      ...cloudProviderManagedKeys(),
      ...Object.values(config.hub_integration?.inference ?? {}),
    ]);
    if (providerSwitch) ownedKeys.add(providerSwitch.env);
    return {
      entries,
      ownedKeys: [...ownedKeys].filter((key): key is string => typeof key === 'string' && key.length > 0 && integrationMayWriteEnv(key)),
      aiEnv,
    };
  }

  /** {@link gatewayAllowedHosts} for this generation, or null (leave it unset) when the Hub can't name the tunnel's Host. */
  private async resolveGatewayAllowedHosts(
    appUrn: AppUrn,
    form: AppEventFormInput,
    config: AppInfo,
    envMap: Map<string, string>,
    userLocalDomain: string | undefined,
  ): Promise<string[] | null> {
    const { appName, appStoreId } = extractAppUrn(appUrn);

    // A saved static bridge token predating the owner-only catalog must not survive env regeneration.
    // The bridge image also runs in strict Portal-only mode, where this credential is ignored.
    if (appName === 'ci-glasses-bridge' && isOfficialStoreApp({ urn: appUrn })) envMap.delete('HUB_TOKEN');
    try {
      const localDomain = envMap.get('LOCAL_DOMAIN') || userLocalDomain || this.config.getConfig().localDomain;
      if (publishesCloudflarePublicRoute(form) && !localDomain?.trim()) {
        return null;
      }
      return gatewayAllowedHosts({
        portOnNetwork:
          publishesHostPort(form) &&
          publishesMainPortOnNetwork({ ...form, portOnNetwork: form.portOnNetwork === true }, hostPortStaysOnLoopback(config)),
        originHostname: localDomain
          ? cloudflareOriginHostnameFor(form, appUrn, await this.registrationService.getDeviceRegistrationInfo(), localDomain)
          : undefined,
        privateVpn: getEffectiveExposureMode(form) === 'tailscale',
        appName,
        appStoreId,
        operatorNames: form.gatewayHostNames,
      });
    } catch (error) {
      this.logger.warn(`[AppHelpers] Could not work out the Host names ${appUrn}'s gateway answers to; leaving them unset`, error);
      return null;
    }
  }

  /**
   * The hops an app may trust, on the subnet `appSubnet` answers.
   *
   * `ProxyTrustService` lives in the network module and is looked up lazily
   * rather than injected: this helper is constructed in many tests with a
   * mocked module, and an app's env generation must never fail because the
   * Docker lookup behind the trust list did. No service, or a bad answer,
   * simply means no hops are vouched for.
   */
  private async resolveTrustedProxyCidrs(appSubnet: () => Promise<string | null | undefined>): Promise<string[]> {
    try {
      const service = this.moduleRef.get(ProxyTrustService, { strict: false });
      const cidrs = service?.appTrustedProxyCidrs?.(await appSubnet());
      return Array.isArray(cidrs) ? cidrs.filter((cidr): cidr is string => typeof cidr === 'string' && cidr.length > 0) : [];
    } catch {
      return [];
    }
  }

  /**
   * Writes HUB_TRUSTED_PROXY_CIDRS in the app's app.env again, for the subnet on the app's row now, and keeps
   * every other line. Network recovery calls this once it has moved the app and written compose for the new
   * subnet, before the app starts on it: the env still names Traefik's address on the subnet the app left.
   *
   * Not {@link generateEnvFile} again. A move off a refused host port earlier in the same command rewrites base
   * URLs in app.env and on the row but not in the command's form, so generating from that form would bring
   * the old port back. And the app.env of a `skipEnv` command is the caller's to keep.
   */
  public async refreshTrustedProxyEnv(appUrn: AppUrn): Promise<void> {
    const appEnv = await this.appFilesManager.getAppEnv(appUrn);
    if (!appEnv.content) {
      return;
    }
    // The row's subnet is read, not allocated: it is the one compose was just written for.
    const trustedProxies = await this.resolveTrustedProxyCidrs(async () => (await this.appsRepository.getAppByUrn(appUrn))?.subnet);

    // Line by line, because `EnvUtils`' map leaves comments and empty values out.
    const isTrustedProxies = (line: string) => line.trimStart().startsWith('HUB_TRUSTED_PROXY_CIDRS=');
    const lines = appEnv.content.replace(/[\r\n]+$/, '').split('\n');
    const at = lines.findIndex(isTrustedProxies);
    const next = lines.filter((line) => !isTrustedProxies(line));
    if (trustedProxies.length > 0) {
      next.splice(at === -1 ? next.length : at, 0, `HUB_TRUSTED_PROXY_CIDRS=${trustedProxies.join(',')}`);
    }
    await this.appFilesManager.writeAppEnv(appUrn, next.join('\n'));
  }

  /**
   * A person's answer to this app's request for the Hub's MCP tools (`app.mcp_access`).
   *
   * An app installed before the Hub asked has none. An official-store app among them that already
   * holds an MCP key keeps it, at that key's level, and the answer is recorded as given: Hermes and
   * OpenClaw were installed from the Hub's own store expecting it, and taking it away unasked would
   * stop them on their next restart. Every other unanswered app gets no MCP key until a person
   * grants one, from the app's Hub access section.
   */
  private async resolveMcpAccess(appUrn: AppUrn, config: Pick<AppInfo, 'hub_integration'>, existingAppEnvMap: Map<string, string>) {
    if (!config.hub_integration?.mcp_client) {
      return null;
    }
    const stored = await this.appsRepository.getAppMcpAccess(appUrn);
    if (stored !== null && stored !== undefined) {
      return stored;
    }
    if (!isOfficialStoreApp({ urn: appUrn }) || !existingAppEnvMap.get('HUB_MCP_API_KEY')) {
      return null;
    }
    const held = await this.apiKeys.findManagedByApp(appUrn);
    if (!held?.scopes.includes('mcp')) {
      return null;
    }
    await this.appsRepository.setAppMcpAccess(appUrn, held.capability);
    this.logger.info(`[AppHelpers] ${appUrn} keeps the MCP access it had before the Hub asked, at ${held.capability}`);
    return held.capability;
  }

  /**
   * The app's network subnet, allocated now if it has none yet. The env is written before the compose
   * file on install, and Traefik's address on the app's network, which the app is told to trust, comes
   * from it. The allocator returns the same subnet to the compose step that follows. Null when it cannot
   * be had, in which case the app trusts the edge hops alone.
   */
  private async resolveAppSubnet(appUrn: AppUrn): Promise<string | null> {
    try {
      const subnetManager = this.moduleRef.get(SubnetManagerService, { strict: false });
      return subnetManager ? await subnetManager.allocateSubnet(appUrn) : null;
    } catch (error) {
      this.logger.debug(`No subnet for ${appUrn} yet: ${error instanceof Error ? error.message : String(error)}`);
      return null;
    }
  }

  /**
   * Generates the environment file for an installed app.
   *
   * The generated values reflect the app manifest, submitted form values, and
   * current exposure identity. Exposed apps receive their confirmed public
   * hostname; other apps receive their browser-reachable internal address. The
   * app data path resolves to a host volume-mount location.
   *
   * @param appUrn App URN to configure.
   * @param form Submitted app configuration.
   * @param options.allowMissingRequired leave a required field with no value and no default out of
   *   the env, with a warning, instead of throwing. For an update's first boot of a new version only:
   *   a field the version adds cannot be filled in before the update, because the settings form shows
   *   the installed version's fields, and the next start still throws for it.
   * @returns the names of the required fields it left out that way.
   * @throws If the manifest is invalid or a required variable is missing.
   */
  public generateEnvFile = async (appUrn: AppUrn, form: AppEventFormInput, options: { allowMissingRequired?: boolean } = {}) => {
    const { internalIp, publishedPort, envFilePath, rootFolderHost, userSettings } = this.config.getConfig();

    const config = await this.appFilesManager.getInstalledAppInfo(appUrn);

    if (!config) {
      throw new Error(`App ${appUrn} not found`);
    }

    const mergedForm = mergeFormFieldDefaults(form as Record<string, unknown>, config.form_fields ?? []) as AppEventFormInput;

    const baseEnvFile = await this.filesytem.readTextFile(envFilePath);
    const envMap = this.envUtils.envStringToMap(baseEnvFile?.toString() ?? '');

    // Allowlist, applied in place so the map object stays the one the rest of
    // this function (and its tests) mutate: the Hub's .env is the seed, but only
    // the keys an app is documented to inherit survive — see
    // HUB_ENV_KEYS_INHERITED_BY_APPS for what and why.
    // The URN this function was called with, not the copy in config.json: provenance is the Hub's.
    const inheritable = appInheritableHubEnvKeys({ hub_integration: config.hub_integration, urn: appUrn, source: config.source });
    let withheld = 0;
    for (const key of [...envMap.keys()]) {
      if (!inheritable.has(key)) {
        envMap.delete(key);
        withheld += 1;
      }
    }
    if (withheld > 0) {
      this.logger.debug(`[AppHelpers] withheld ${withheld} Hub .env key(s) that ${appUrn} is not entitled to inherit`);
    }

    // App containers always use production mode. Inheriting the Hub's development
    // mode can make apps such as Rocket.Chat load unavailable development dependencies.
    envMap.set('NODE_ENV', 'production');

    try {
      const deviceId = await this.registrationService.getDeviceId();
      if (deviceId) {
        envMap.set('HUB_DEVICE_ID', deviceId);
      } else {
        envMap.delete('HUB_DEVICE_ID');
      }
    } catch (error) {
      envMap.delete('HUB_DEVICE_ID');
      this.logger.warn('Unable to resolve HUB_DEVICE_ID for app env generation.', error);
    }

    // Strip `HUB_API_KEY` from every inherited env. The value it used to carry is
    // `ciHubApiKey`, the Hub's Portal device credential — which `AuthMiddleware`
    // also accepts as an operator bearer. Shipping it to every installed app,
    // third-party images included, authenticated as the operator on every
    // `AuthGuard` route (CI-Hub#1288).
    //
    // Apps that call the Hub API get a scoped key below (`HUB_MCP_API_KEY` /
    // `HUB_APP_KEY`). First-party Companion Memory is the exception: it calls
    // Portal (cloud OAuth, geocode) as this Hub's device and needs the Portal
    // device key back. That re-inject happens later, after this strip, so a
    // stale or inherited value cannot leak to any other app.
    envMap.delete('HUB_API_KEY');

    const { appName, appStoreId } = extractAppUrn(appUrn);

    // Registration data provides the organization-specific public identity instead
    // of the deployment's default domain.
    const org = await this.deviceRegistrationRepository.getFirstDeviceRegistration();

    /*
     * The custom hostname Companion Portal has wired for this app, mirrored onto
     * the row by the last successful tunnel sync (`reconcileCustomDomains`).
     *
     * Read from the row and never from `form`: the Hub cannot tell whether a
     * hostname really resolves to this tunnel, and emitting a public URL for one
     * that does not would make the app sign OAuth redirects for an unreachable
     * name. Companion Portal is authoritative for the delivered hostname.
     *
     * This value is absent at install time because Companion Portal can wire a
     * domain only after learning about the app. The later binding therefore
     * appears as a pending restart instead of applying at first boot.
     *
     * Read at the point of use, and only for an exposed app: this method runs on
     * every install, start, stop, restart, update, and reset. Local-only apps
     * cannot use the value.
     */

    // The deployment root domain anchors generated public hostnames.
    const domain = this.config.getConfig().domain;

    // Traefik label interpolation requires both `DOMAIN` and `LOCAL_DOMAIN`.
    // Prefer an authoritative configured domain over an inherited default.
    const currentEnvDomain = envMap.get('DOMAIN');
    // Replace a missing or inherited default with the authoritative domain.
    if (!currentEnvDomain || (currentEnvDomain === this.config.getConfig().domain && domain !== this.config.getConfig().domain)) {
      envMap.set('DOMAIN', domain);
      this.logger.debug(`Overriding DOMAIN with authoritative domain: ${domain}`);
    }

    if (!envMap.has('LOCAL_DOMAIN')) {
      envMap.set('LOCAL_DOMAIN', userSettings.localDomain || this.config.getConfig().localDomain);
    }

    // These identity values are available to every app.
    if (config.port || form.port) {
      envMap.set('APP_PORT', form.port ? String(form.port) : String(config.port));
    }
    envMap.set('APP_URN', appUrn);
    envMap.set('APP_ID', `${appName}-${appStoreId}`);
    envMap.set('APP_NAME', appName);
    envMap.set('APP_STORE_ID', appStoreId);
    envMap.set('ROOT_FOLDER_HOST', rootFolderHost);

    // `APP_DATA_DIR` must use an absolute host path for Docker volume mounts.
    // Docker Compose runs inside the Companion Hub container but talks to the
    // host Docker daemon, which cannot use the container's path. The volume mount
    // maps `${CI_HUB_APP_DATA_PATH:-.internal}/app-data` to `/app-data`.
    //
    // The desktop "Open data folder" action uses `getAppDataHostPath` too, keeping
    // the mounted and displayed directories identical.
    const ciHubAppDataPath = envMap.get('CI_HUB_APP_DATA_PATH');
    const finalAppDataDir = getAppDataHostPath(appUrn, {
      ciHubAppDataPath,
      appDataPath: userSettings.appDataPath,
      rootFolderHost,
    });

    this.logger.debug(
      `Constructing APP_DATA_DIR for ${appUrn}: ` +
        `CI_HUB_APP_DATA_PATH=${ciHubAppDataPath}, ` +
        `userSettings.appDataPath=${userSettings.appDataPath}, ` +
        `rootFolderHost=${rootFolderHost}, ` +
        `resolved=${finalAppDataDir}`,
    );

    envMap.set('APP_DATA_DIR', finalAppDataDir);
    this.logger.info(`Set APP_DATA_DIR for ${appUrn}: ${finalAppDataDir}`);
    envMap.set('APP_IMAGE_TAG', config.version);

    // The reverse-proxy hops this Hub can vouch for (see ProxyTrustService),
    // so an app that reads the client address can walk X-Forwarded-For back
    // past Traefik and the tunnel to the real visitor instead of seeing
    // Traefik for everyone. Re-derived on every generation and REMOVED when
    // nothing can be vouched for. Traefik's address in it is its fixed one on
    // this app's own network (`traefikAddressOnAppSubnet`). Network recovery
    // writes it again when it moves the app to another subnet
    // (`refreshTrustedProxyEnv`), and a running app whose list has an address
    // it may not trust is restarted by TrustedProxyRefreshService.
    const trustedProxies = await this.resolveTrustedProxyCidrs(() => this.resolveAppSubnet(appUrn));
    if (trustedProxies.length > 0) {
      envMap.set('HUB_TRUSTED_PROXY_CIDRS', trustedProxies.join(','));
    } else {
      envMap.delete('HUB_TRUSTED_PROXY_CIDRS');
    }

    // The Host names the app's gateway may answer to (`gatewayAllowedHosts`), re-derived on every
    // generation and REMOVED when the Hub can't name them all. The tunnel's Host is worked out from the
    // same registration and local domain compose writes the router from (`prepareCompose`); a Hub that
    // can't work it out leaves the list unset rather than shut the tunnel out.
    const allowedHosts = await this.resolveGatewayAllowedHosts(appUrn, form, config, envMap, userSettings.localDomain);
    if (allowedHosts) {
      envMap.set(GATEWAY_ALLOWED_HOSTS_ENV_KEY, allowedHosts.join(','));
    } else {
      envMap.delete(GATEWAY_ALLOWED_HOSTS_ENV_KEY);
    }

    const appEnv = await this.appFilesManager.getAppEnv(appUrn);
    const existingAppEnvMap = this.envUtils.envStringToMap(appEnv.content);

    // The start after a Hub update recreates only what changed for the app (`onlyRecreateChanged`). The
    // Hub's own version changes with every update, so writing it anew recreated every running app each
    // time, which restarts it and drops what it wrote outside its volumes. Such a start keeps the version
    // the app has. Every other start recreates the containers anyway and writes the current one.
    const versionOfLastStart = existingAppEnvMap.get('CI_HUB_VERSION');
    if (form.onlyRecreateChanged && versionOfLastStart) {
      envMap.set('CI_HUB_VERSION', versionOfLastStart);
    }

    // A manifest that names a value the Hub sets for the app gets the Hub's value. The manifest
    // schema refuses such a manifest, so this is only for one that reaches here some other way.
    const leaveOutManifestEnv = (name: string, source: string) => {
      if (!isEnvVariableName(name)) {
        this.logger.warn(`[AppHelpers] ${appUrn}: ${source} names ${JSON.stringify(name)}, which is no variable name; it is left out`);
        return;
      }
      this.logger.warn(`[AppHelpers] ${appUrn}: ${source} names ${name}, which the Hub sets for the app; the Hub's value is kept`);
    };
    const leaveOutIntegrationEnv = (name: string, source: string) => {
      if (HUB_OWNED_APP_ENV_VARS.has(name) || !isEnvVariableName(name)) {
        leaveOutManifestEnv(name, source);
      } else {
        this.logger.warn(`[AppHelpers] ${appUrn}: ${source} names ${name}, which no Hub integration may write; it is left out`);
      }
    };

    /*
     * The defaults the installed manifest gave its fields that write APP_BASE_URL, which the Hub no
     * longer takes: its host would be one of the app's own hosts (APP_BASE_HOST). An env build from
     * before that rule wrote such a default into app.env, and a form saved by the install dialog holds
     * it too. A value that is still that default is the manifest's, so it is dropped and the Hub
     * gives the app its own address. A value the person entered is kept.
     */
    const leftOutBaseUrlDefaults = (await this.appFilesManager.getInstalledBaseUrlDefaults(appUrn)) ?? new Map<string, string>();
    const isLeftOutBaseUrlDefault = (envVar: string, value: unknown): boolean => {
      const leftOutDefault = leftOutBaseUrlDefaults.get(envVar);
      return (
        leftOutDefault !== undefined &&
        value !== undefined &&
        value !== null &&
        String(value).replace(/\/+$/, '') === leftOutDefault.replace(/\/+$/, '')
      );
    };
    const sayDefaultDropped = (envVar: string) => {
      this.logger.warn(
        `[AppHelpers] ${appUrn}: ${envVar} held the default its installed manifest gave it, which the Hub no longer takes; the app gets the Hub's address`,
      );
    };
    const sayEnteredValueKept = (envVar: string) => {
      this.logger.info(`[AppHelpers] ${appUrn}: ${envVar} keeps the value the person entered, not the default its installed manifest gave it`);
    };

    if (config.generate_vapid_keys) {
      if (existingAppEnvMap.has('VAPID_PUBLIC_KEY') && existingAppEnvMap.has('VAPID_PRIVATE_KEY')) {
        envMap.set('VAPID_PUBLIC_KEY', existingAppEnvMap.get('VAPID_PUBLIC_KEY') as string);
        envMap.set('VAPID_PRIVATE_KEY', existingAppEnvMap.get('VAPID_PRIVATE_KEY') as string);
      } else {
        const vapidKeys = this.envUtils.generateVapidKeys();
        envMap.set('VAPID_PUBLIC_KEY', vapidKeys.publicKey);
        envMap.set('VAPID_PRIVATE_KEY', vapidKeys.privateKey);
      }
    }

    const leftUnset: string[] = [];

    for (const field of config.form_fields) {
      if (field.type === 'app_base_url') {
        continue;
      }

      const envVar = field.env_variable;
      if (!manifestMayWriteEnv(envVar)) {
        leaveOutManifestEnv(envVar, 'a form field');
        continue;
      }
      let formValue = manifestDefaultMayDecide(field) ? mergedForm[envVar] : form[envVar];
      if (leftOutBaseUrlDefaults.has(envVar) && field.type !== 'random') {
        if (isLeftOutBaseUrlDefault(envVar, formValue)) {
          sayDefaultDropped(envVar);
          formValue = undefined;
        } else if (formValue !== undefined && formValue !== null && formValue !== '') {
          sayEnteredValueKept(envVar);
        }
      }

      if (field.type === 'random') {
        if (existingAppEnvMap.has(envVar)) {
          envMap.set(envVar, existingAppEnvMap.get(envVar) as string);
          continue;
        }

        const length = field.min ?? 32;
        const randomString = this.envUtils.createRandomString(appUrn, field.env_variable, length, field.encoding);
        envMap.set(envVar, randomString);
        continue;
      }

      const hasValidFormValue = formValue !== undefined && formValue !== '' && formValue !== null;

      if (hasValidFormValue) {
        envMap.set(envVar, String(formValue));
        continue;
      }

      // A listing can give this password an empty default so older Hubs write a blank line
      // and Compose selects the original secret. Here we can verify the previous value first.
      if (!field.previous_random && field.default !== undefined && manifestDefaultMayDecide(field)) {
        envMap.set(envVar, String(field.default));
        continue;
      }

      if (field.required) {
        // An older install has no form value for the new password. Keep the generated secret that
        // was actually in app.env, including on later starts. Never use a freshly generated value
        // here, or roll a password the owner changed back to the original if its form goes missing.
        if (field.type === 'password' && field.previous_random) {
          const previous = existingAppEnvMap.get(field.previous_random);
          const current = existingAppEnvMap.get(envVar);
          if (formValue === undefined && previous && (current === undefined || current === previous)) {
            envMap.set(envVar, previous);
            continue;
          }
          throw new Error(`Variable ${field.label || field.env_variable} is required`);
        }
        if (options.allowMissingRequired) {
          this.logger.warn(
            `[AppHelpers] ${appUrn} requires ${field.label || field.env_variable} (${envVar}), which has no value yet; it is left unset until it is filled in`,
          );
          leftUnset.push(field.label || field.env_variable);
          continue;
        }
        throw new Error(`Variable ${field.label || field.env_variable} is required`);
      }
    }

    // --- Core identity variables ---
    // These values define the service's network identity.

    // 1. `APP_HOSTNAME`: raw bind address for containers, such as `0.0.0.0`.
    envMap.set('APP_HOSTNAME', internalIp);

    // 2. `APP_PORT`: internal service port, set above when the app declares one.

    // Map listen-all sentinels to loopback so `ORIGIN`, `APP_URL`, and the Hub's
    // Open action use the same browser-reachable host.
    const browserHost = resolveBrowserHost(internalIp);

    // 3. `APP_INTERNAL_AUTHORITY`: host and port for URLs and CSRF origin checks. The values below
    // that derive from it read this one, not the env's, which a form field may have written.
    const internalAuthority = config.port || form.port ? `${browserHost}:${form.port ? form.port : config.port}` : undefined;
    if (internalAuthority) {
      envMap.set('APP_INTERNAL_AUTHORITY', internalAuthority);
    }

    // --- Exposure state variables ---
    // Resolve the app's public access identity.

    let isExposed = false;
    let scheme = 'http';
    let publicHostname = '';
    let publicUrl = '';
    // Resolve Cloudflare Tunnel exposure through Traefik.
    if (form.exposedLocal) {
      const appSubdomain = form.localSubdomain ? form.localSubdomain : `${appName}-${appStoreId}`;
      const configDomain = this.config.getConfig().domain;
      const selectedPublicDomain = typeof form.publicDomain === 'string' && form.publicDomain.trim().length > 0 ? form.publicDomain : undefined;
      const publicDomainRoot = resolvePublicDomainRoot({
        selectedPublicDomain,
        envDomain: envMap.get('DOMAIN'),
        configDomain,
      });

      const localSubdomainBase = org?.slug ? buildFqdnSubdomain(appSubdomain, org.hubSubdomain, org.slug) : sanitizeAppSubdomain(appSubdomain);

      // `APP_LOCAL_DOMAIN` remains separate because local network access uses it.
      envMap.set('APP_LOCAL_DOMAIN', `${localSubdomainBase}.${envMap.get('LOCAL_DOMAIN') || this.config.getConfig().localDomain}`);

      if (!form.openPort && org?.slug) {
        isExposed = true;
        scheme = 'https';
        const identity = buildPublicWebIdentity({
          appSubdomain,
          hubSubdomain: org.hubSubdomain,
          orgSlug: org.slug,
          publicDomainRoot,
        });
        publicHostname = identity.hostname;
        publicUrl = identity.publicUrl;
      } else if (!form.openPort) {
        isExposed = true;
        scheme = 'https';
        publicHostname = `${appSubdomain}.${publicDomainRoot}`;
        publicUrl = `https://${publicHostname}`;
      }
    }

    // A custom domain supplies an explicit public identity.
    if (form.exposed && form.domain && typeof form.domain === 'string') {
      isExposed = true;
      scheme = 'https';
      publicHostname = form.domain;
      publicUrl = `https://${form.domain}`;
    }

    /*
     * A custom domain takes precedence over the platform hostname.
     *
     * Cloudflare terminates TLS for the customer's hostname and the tunnel
     * answers on it. However, the cloned ingress rule retains the original
     * `httpHostHeader`, so the app receives the platform host and cannot infer
     * the browser's hostname from the request. These variables provide that
     * identity.
     *
     * Without the override, `redirect_uri` uses `APP_PUBLIC_URL` and mismatches
     * the custom domain. Absolute links also return to the platform hostname, and
     * origin-checked WebSockets validate against the wrong host.
     *
     * Apply the override only to exposed apps. A local or VPN-only app has no
     * public identity for a domain to alias.
     */
    const syncedCustomDomain = isExposed ? normalizeStoredHostname(await this.appsRepository.getAppCustomDomain(appUrn)) : null;

    if (isExposed && syncedCustomDomain) {
      scheme = 'https';
      publicHostname = syncedCustomDomain;
      publicUrl = `https://${syncedCustomDomain}`;
    }

    // Publish the resolved exposure state.
    envMap.set('APP_EXPOSED', String(isExposed));
    envMap.set('APP_SCHEME', scheme);

    if (isExposed) {
      envMap.set('APP_PUBLIC_HOSTNAME', publicHostname);
      envMap.set('APP_PUBLIC_URL', publicUrl);
      envMap.delete('APP_PUBLIC_DOMAIN');
    }

    // --- Derived variables ---
    // These aliases support common application configuration patterns.

    envMap.set('APP_PROTOCOL', scheme);

    // `APP_HOST` uses the browser-reachable internal host or exposed public FQDN.
    envMap.set('APP_HOST', isExposed ? publicHostname : browserHost);

    // `APP_DOMAIN` uses an internal authority or exposed public FQDN.
    if (isExposed) {
      envMap.set('APP_DOMAIN', publicHostname);
      envMap.set('APP_EXPOSED_DOMAIN', publicHostname);
    } else if (internalAuthority) {
      envMap.set('APP_DOMAIN', internalAuthority);
    }

    // `APP_URL` is the full browser access URL.
    const hubAppUrl = isExposed ? publicUrl : internalAuthority ? `http://${internalAuthority}` : undefined;
    if (hubAppUrl) {
      envMap.set('APP_URL', hubAppUrl);
    }

    const configDomain = domain;
    const platformPublicUrl =
      org?.slug && config.exposable
        ? buildPublicWebIdentity({
            appSubdomain: form.localSubdomain ? form.localSubdomain : `${appName}-${appStoreId}`,
            hubSubdomain: org.hubSubdomain,
            orgSlug: org.slug,
            publicDomainRoot: resolvePublicDomainRoot({
              selectedPublicDomain: typeof form.publicDomain === 'string' && form.publicDomain.trim().length > 0 ? form.publicDomain : undefined,
              envDomain: envMap.get('DOMAIN'),
              configDomain,
            }),
          }).publicUrl
        : undefined;

    /*
     * `APP_BASE_URL` and each `app_base_url` field must match the resolved
     * exposure identity instead of deriving the platform identity again. Most
     * apps build OAuth `redirect_uri` from this value, so a platform hostname
     * here breaks custom-domain sign-in even when `APP_PUBLIC_URL` is correct.
     *
     * An app on This machine only has no public address. Companion Portal
     * publishes only Public web routes, so its platform hostname has no DNS
     * record. An app that signs in or redirects there sends every browser to a
     * dead name (#2545). Its base URL is its local address, as on a Hub that
     * isn't paired. The platform URL is still worked out above, because
     * `isAutoBaseUrl` reads it to move a value it wrote before.
     *
     * Nor has an app on the Private VPN. Tailscale Serve publishes it on this
     * node's tailnet name and its port, or on its own Tailscale Service
     * (`appPrivateVpnUrl`), and that is its base URL. core-2's CI Memory got the
     * platform hostname, which has no DNS record, so "Sign in with Companion
     * account" failed from every address. When the Hub can vouch for no tailnet
     * address (Tailscale down, no HTTPS certificates, Serve turned off), the app
     * gets no base URL and signs a browser in on the address it came in on. Its
     * local address would not do: Serve holds its port on the tailnet, and the
     * app answers on 127.0.0.1 only.
     */
    const exposureMode = getEffectiveExposureMode(form);
    const onThisMachineOnly = exposureMode === 'local';
    const onPrivateVpn = exposureMode === 'tailscale' && !isExposed;
    const appPort = Number(form.port ? form.port : config.port);
    const servePort = Number.isInteger(appPort) && appPort > 0 ? appPort : undefined;
    const tailscaleServiceUrl = this.publishedTailscaleServiceUrl(appUrn);
    // Read once: CI Memory's `CI_HUB_ORIGINS` below needs the same answer.
    let tailnetOrigin: Promise<string | null> | undefined;
    const hubTailnetOrigin = () => (tailnetOrigin ??= this.hubTailnetOrigin());
    const privateVpnUrl = onPrivateVpn ? await this.appPrivateVpnUrl(servePort, tailscaleServiceUrl, hubTailnetOrigin) : null;
    const suggestedPublicUrl = isExposed && syncedCustomDomain ? publicUrl : onThisMachineOnly || onPrivateVpn ? undefined : platformPublicUrl;

    const defaultAppBaseUrl = (onPrivateVpn ? (privateVpnUrl ?? '') : (suggestedPublicUrl ?? hubAppUrl ?? '')).replace(/\/+$/, '');

    /*
     * Preserve an existing base URL when an operator pinned it. A value equal to
     * the app's previous public URL represents the last automatic binding, not an
     * operator choice. Keeping that value after a domain change would make the app
     * sign redirects for a hostname it no longer serves.
     *
     * This method writes `APP_PUBLIC_URL`, so equality with the previously derived
     * value identifies an automatic base URL without storing the old binding. The
     * current platform URL also qualifies so public-domain moves are corrected.
     * So does the app's own local address, which is what an app on This machine
     * only gets. It counts on the current port and on the port the last env build
     * gave the app, so a port change does not leave it behind. The app then takes
     * its public address again when it goes back to Public web. On Public web and
     * on the Private VPN a loopback address on any port qualifies too. The install
     * dialog fills a base URL field with `http://localhost:<port>` for This machine
     * only and the stored form replays it, even after the app moved to another
     * port. So does a Private VPN address on this app's port (`isPrivateVpnUrlFor`),
     * which the dialog fills in for the Private VPN and the Hub writes itself, so
     * a node rename, a port move or another exposure does not leave it behind. A
     * LAN `APP_URL` created while the Hub was unregistered on another address
     * matches none of these and remains unchanged.
     */
    const localAppUrl = internalAuthority ? `http://${internalAuthority}` : undefined;
    const previousAppPort = existingAppEnvMap.get('APP_PORT')?.trim();
    const previousLocalAppUrl = previousAppPort ? `http://${browserHost}:${previousAppPort}` : undefined;
    const onPublicWeb = exposureMode === 'cloudflare';
    const privateVpnShape: PrivateVpnAddressShape = {
      ports: [servePort, Number(previousAppPort)].filter((port): port is number => Number.isInteger(port) && (port as number) > 0),
      serviceUrl: tailscaleServiceUrl,
    };
    const supersededAutoBaseUrls = new Set(
      [existingAppEnvMap.get('APP_PUBLIC_URL'), platformPublicUrl, localAppUrl, previousLocalAppUrl]
        .filter((url): url is string => typeof url === 'string' && url.trim().length > 0)
        .map((url) => url.replace(/\/+$/, '')),
    );

    /*
     * A Hub that changed organization or public domain leaves a base URL that is
     * neither value above: an app that was never exposed has no `APP_PUBLIC_URL`,
     * so core-2's Hermes kept `…-bill-co.companionintelligence.com` across restarts
     * after moving to `demopool1`/ci.computer. A value with this app's platform
     * shape is automatic whichever registration wrote it. The shape is read
     * narrowly (`isPlatformIdentityUrlFor`), because a match overwrites the value.
     * The rule waits for a current platform identity. An unregistered Hub falls
     * back to the LAN `APP_URL`, so a brief unregistered window would otherwise
     * move a public address there.
     */
    const deviceSlug = org?.slug ? extractDeviceSlug(org.hubSubdomain, org.slug) : null;
    const platformIdentityShape: PlatformIdentityShape = {
      defaultSubdomain: `${appName}-${appStoreId}`,
      routingSubdomain: typeof form.localSubdomain === 'string' ? form.localSubdomain : null,
      // `buildFqdnSubdomain` leaves out a device slug equal to the org slug, so no address carries it.
      deviceSlug: deviceSlug && deviceSlug !== org?.slug ? deviceSlug : null,
      localDomainRoot: envMap.get('LOCAL_DOMAIN') || this.config.getConfig().localDomain,
    };
    const isAutoBaseUrl = (baseUrl: string): boolean =>
      supersededAutoBaseUrls.has(baseUrl) ||
      ((onPublicWeb || onPrivateVpn) && isLoopbackOrigin(baseUrl)) ||
      isPrivateVpnUrlFor(baseUrl, privateVpnShape) ||
      (Boolean(platformPublicUrl) && isPlatformIdentityUrlFor(baseUrl, platformIdentityShape));

    /*
     * Apply the identity update to both the form value and existing environment.
     *
     * The install dialog prefills each `app_base_url` field with
     * `suggestedAppBaseUrl`. `appFormSchema` preserves that submitted value in
     * `app.config`, and each later start, restart, or update replays it as `form`.
     * Therefore, changing only `existingAppEnvMap` would leave the persisted form
     * value on the platform hostname while `APP_PUBLIC_URL` moves to the custom
     * domain.
     *
     * An automatically derived value follows the exposed identity regardless of
     * its source. A value entered by the operator fails `isAutoBaseUrl` and
     * remains unchanged.
     *
     * A Private VPN app the Hub has no tailnet address for loses an automatic
     * value instead: it names an address nothing serves the app on, so the app
     * signs browsers in where they reached it. A required field keeps it, because
     * the app does not start without one.
     */
    const followExposedIdentity = (baseUrl: string, required: boolean | undefined): string | undefined => {
      if (!isAutoBaseUrl(baseUrl)) {
        return baseUrl;
      }
      if (defaultAppBaseUrl) {
        return defaultAppBaseUrl;
      }
      return onPrivateVpn && !required ? undefined : baseUrl;
    };

    for (const field of config.form_fields) {
      if (field.type !== 'app_base_url') {
        continue;
      }

      const envVar = field.env_variable;
      if (!manifestMayWriteEnv(envVar)) {
        leaveOutManifestEnv(envVar, 'a form field');
        continue;
      }
      const formValue = form[envVar];
      const formHoldsDefault = isLeftOutBaseUrlDefault(envVar, formValue);
      const envHoldsDefault = isLeftOutBaseUrlDefault(envVar, existingAppEnvMap.get(envVar));
      const hasValidFormValue = formValue !== undefined && formValue !== '' && formValue !== null && !formHoldsDefault;
      const carriesValue = existingAppEnvMap.has(envVar) && !envHoldsDefault;

      let resolvedBaseUrl: string | undefined;

      if (hasValidFormValue) {
        resolvedBaseUrl = followExposedIdentity(String(formValue).replace(/\/+$/, ''), field.required);
      } else if (carriesValue) {
        resolvedBaseUrl = followExposedIdentity(String(existingAppEnvMap.get(envVar)).replace(/\/+$/, ''), field.required);
      } else if (field.default !== undefined && String(field.default).trim() !== '' && manifestDefaultMayDecide(field)) {
        resolvedBaseUrl = String(field.default).replace(/\/+$/, '');
      } else if (defaultAppBaseUrl) {
        resolvedBaseUrl = defaultAppBaseUrl;
      }

      if (leftOutBaseUrlDefaults.has(envVar)) {
        if (!hasValidFormValue && !carriesValue && (formHoldsDefault || envHoldsDefault)) {
          sayDefaultDropped(envVar);
        } else if (resolvedBaseUrl && resolvedBaseUrl !== defaultAppBaseUrl) {
          sayEnteredValueKept(envVar);
        }
      }

      if (!resolvedBaseUrl) {
        if (field.required) {
          throw new Error(`Variable ${field.label || envVar} is required`);
        }
        continue;
      }

      envMap.set(envVar, resolvedBaseUrl);

      const aliasValue = field.trailing_slash ? `${resolvedBaseUrl}/` : resolvedBaseUrl;
      for (const alias of field.alias_env_variables ?? []) {
        if (manifestMayWriteEnv(alias)) {
          envMap.set(alias, aliasValue);
        } else {
          leaveOutManifestEnv(alias, `the aliases of form field ${envVar}`);
        }
      }
    }

    /*
     * First-party CI Memory on This machine only gets no base URL, from the store or as a source
     * build. A browser reaches it on whatever address it used for the Hub, with CI Memory's port
     * (Connect Memory sends it there). CI Memory moves a browser to its base URL's host before
     * signing it in. The local address is 127.0.0.1 on a Hub that listens on every address, which is
     * the browser's own machine anywhere but on the Hub. Without a base URL, CI Memory signs the
     * browser in on the address it came in on. An app with an `exposed` domain has an address.
     */
    const signsInWhereReached = onThisMachineOnly && !isExposed && receivesPortalDeviceKey({ urn: appUrn, source: config.source });
    if (config.exposable && !envMap.has('APP_BASE_URL') && defaultAppBaseUrl && !signsInWhereReached) {
      envMap.set('APP_BASE_URL', defaultAppBaseUrl);
    }

    const appBaseUrl = envMap.get('APP_BASE_URL');
    if (appBaseUrl) {
      try {
        const parsed = parseAppBaseUrl(appBaseUrl);
        envMap.set('APP_BASE_HOST', parsed.host);
        envMap.set('APP_BASE_WSS_ORIGIN', deriveAppBaseWsOrigin(parsed));
      } catch {
        this.logger.warn(`Unable to parse APP_BASE_URL for derived host vars: ${appBaseUrl}`);
      }
    }

    // The tunnel token lets whoever holds it serve every public hostname of this Hub, so it goes
    // only to the official store's cloudflared. The app's name alone is no provenance: any store
    // can publish an app called `cloudflared`, and it installs as `cloudflared:<that store>`.
    if (appName === 'cloudflared' && !isOfficialStoreApp({ urn: appUrn })) {
      this.logger.warn(`[AppHelpers] ${appUrn} is named cloudflared but is not from the official store; it gets no tunnel token`);
    } else if (appName === 'cloudflared') {
      const org = await this.deviceRegistrationRepository.getFirstDeviceRegistration();
      if (org?.tunnelToken && org.tunnelId) {
        envMap.set('TUNNEL_TOKEN', org.tunnelToken);
        envMap.set('TUNNEL_ID', org.tunnelId);
      } else {
        this.logger.warn('cloudflared app installation requested, but no organization/tunnel information found.');
      }
    }

    // --- Hub trust material: managed key and internal URL (R-ENV / CI-Engineering#74) ---
    // Two independent reasons an app talks to the Hub:
    //  - `hub_integration.mcp_client` consumes Hub MCP tools with the `mcp` scope.
    //  - An official-store consumer that declares `hub_integration.memory` or
    //    `.oidc` calls app-facing callbacks with the `app` scope in `HUB_APP_KEY`.
    // The install URN gates the callback grant because manifest fields are
    // forgeable but store slugs are not. Third-party-store apps receive no
    // callback credential regardless of their manifest.
    const mcpAccess = await this.resolveMcpAccess(appUrn, config, existingAppEnvMap);
    const scopes = hubTrustMaterialScopes(config, mcpAccess);
    const isMcpClient = scopes.includes('mcp');
    const isFirstPartyConsumer = scopes.includes('app');
    if (scopes.length > 0) {
      const hubContainer = hubContainerName();
      const hubPort = process.env.API_PORT || '3000';
      const hubInternalUrl = `http://${hubContainer}:${hubPort}`;

      envMap.set('HUB_URL', hubInternalUrl);

      // SEC-MCP-8 provisions one managed key per companion app. Its scopes define
      // which Hub surfaces the app can access. Preserve a valid existing key and
      // reconcile only its scopes, so gaining access does not rotate the credential.
      // Uninstall revokes the key, and the Hub stores only its hash. The raw value
      // exists only in the app environment.
      const existingManagedKey = existingAppEnvMap.get('HUB_APP_KEY') || existingAppEnvMap.get('HUB_MCP_API_KEY');
      const managedKey = await this.apiKeys.provisionManagedKey({
        appUrn,
        appName: config.name ?? appUrn,
        existingRawKey: existingManagedKey,
        scopes,
        ...(mcpAccessGranted(mcpAccess) ? { mcpCapability: mcpAccess } : {}),
      });

      if (isMcpClient) {
        // BUG-MCP-1 uses one MCP Streamable HTTP endpoint at `/api/mcp` for
        // POST, GET, and DELETE instead of the former `/sse` and `/messages`
        // pair. Agents authenticate with `HUB_MCP_API_KEY` as a bearer token.
        envMap.set('HUB_MCP_URL', `${hubInternalUrl}/api/mcp`);
        envMap.set('HUB_MCP_API_KEY', managedKey);

        // Preserve the wake secret across regenerations so existing callers remain valid.
        const existingSecret = existingAppEnvMap.get('HUB_WAKE_SECRET');
        if (existingSecret) {
          envMap.set('HUB_WAKE_SECRET', existingSecret);
        } else {
          envMap.set('HUB_WAKE_SECRET', randomBytes(32).toString('hex'));
        }
      }

      if (isFirstPartyConsumer) {
        // The neutral callback credential shares the raw value of `HUB_MCP_API_KEY`
        // when both scopes apply. The app URN lets non-MCP consumers, such as OIDC-only
        // apps, address their per-app Companion Memory connect endpoints.
        envMap.set('HUB_APP_KEY', managedKey);
        envMap.set('CI_APP_URN', appUrn);
      }
    } else {
      // Nothing to hold, so nothing may stay behind: an app whose MCP access was refused or never
      // granted kept the key it had until now, and with it its reach over the apps beside it.
      await this.apiKeys.revokeManagedByApp(appUrn);
    }

    // --- Standardized AI environment variables (opt-in) ---
    // Apps declare required inference values through `hub_integration.inference`.
    // The Hub maps resolved values to the declared environment variable names.
    // Apps without this field receive no inference variables.
    if (isAiAppInfo(config)) {
      try {
        const inference = await this.buildInferenceEnv(appUrn, config);
        const entries = form.onlyRecreateChanged
          ? inferenceEntriesAfterHubUpdate({ config, entries: inference.entries, held: existingAppEnvMap, env: envMap })
          : inference.entries;
        for (const [key, value] of entries) {
          envMap.set(key, value);
        }
      } catch (err) {
        this.logger.warn(`[AppHelpers] Failed to resolve inference env for ${appUrn}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    // --- Companion Portal OIDC issuer injection ---
    // Apps that sign in through Companion Portal must authenticate against the
    // paired Portal identity provider in `CI_CLOUD_URL`. This origin differs from
    // `hub.<DOMAIN>` because `DOMAIN` identifies the public app zone, not the
    // Portal identity provider. Without the injected issuer, an exposed app can
    // fall back to the wrong provider and fail with `INVALID_REDIRECT_URI`
    // (CI-Hub#870).
    const { ciCloudUrl } = this.config.getConfig();
    const normalizedCloudUrl = ciCloudUrl?.trim().replace(/\/+$/, '');

    // The preferred path mirrors `hub_integration.inference`: manifests opt in and
    // declare the issuer variable plus an optional discovery path. Limiting writes
    // to opted-in apps protects third-party identity-provider variables with the
    // same name.
    const oidcIntegration =
      config.hub_integration?.oidc && integrationMayWriteEnv(config.hub_integration.oidc.issuer_env) ? config.hub_integration.oidc : undefined;
    if (config.hub_integration?.oidc && !oidcIntegration) {
      leaveOutIntegrationEnv(config.hub_integration.oidc.issuer_env, 'hub_integration.oidc.issuer_env');
    }
    if (oidcIntegration) {
      if (normalizedCloudUrl) {
        const suffix = oidcIntegration.issuer_path?.trim().replace(/^\/+/, '').replace(/\/+$/, '');
        const issuer = suffix ? `${normalizedCloudUrl}/${suffix}` : normalizedCloudUrl;
        envMap.set(oidcIntegration.issuer_env, issuer);
        this.logger.debug(`[AppHelpers] Injected paired Portal OIDC issuer for ${appUrn}: ${oidcIntegration.issuer_env}=${issuer}`);
      } else {
        this.logger.warn(`[AppHelpers] ${appUrn} declares hub_integration.oidc but CI_CLOUD_URL is empty; skipping OIDC issuer injection.`);
      }
      const subjectEnv = oidcIntegration.subject_env;
      if (subjectEnv && integrationMayWriteEnv(subjectEnv)) {
        // The subject is a personal identity, not generic OIDC configuration.
        // Install provenance comes from appUrn, never the manifest's urn/id.
        // Only the official bridge needs this value, and no stale app.env value
        // may survive an owner change or an unpaired Portal.
        envMap.delete(subjectEnv);
        if (appName === 'ci-glasses-bridge' && isOfficialStoreApp({ urn: appUrn }) && normalizedCloudUrl) {
          try {
            const portalUrl = new URL(normalizedCloudUrl);
            const configuredOrgId = this.config.get('ciHubOrganizationId');
            const pairedOrg = configuredOrgId ? ((await this.deviceRegistrationRepository.getDeviceRegistrationById(configuredOrgId)) ?? org) : org;
            if (
              pairedOrg?.id &&
              (portalUrl.protocol === 'https:' ||
                (portalUrl.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(portalUrl.hostname))) &&
              !portalUrl.username &&
              !portalUrl.password &&
              !portalUrl.search &&
              !portalUrl.hash &&
              portalUrl.pathname === '/'
            ) {
              const owners = (await this.users.getOperators()).filter(
                (operator) => operator.accessStatus === 'active' && operator.orgRole === 'owner',
              );
              const owner = owners[0];
              if (owners.length === 1 && owner) {
                const links = await this.identities.findByUserId(owner.id);
                const subjects = new Set(
                  links
                    .filter((link) => link.issuer === normalizedCloudUrl || link.issuer === `${normalizedCloudUrl}/api/auth`)
                    .map((link) => link.subject),
                );
                const subject = subjects.values().next().value;
                if (subjects.size === 1 && typeof subject === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(subject)) {
                  envMap.set(subjectEnv, subject);
                }
              }
            }
          } catch (error) {
            this.logger.warn(
              `[AppHelpers] Cannot resolve paired Portal owner for ${appUrn}: ${error instanceof Error ? error.message : String(error)}`,
            );
          }
        }
        if (!envMap.has(subjectEnv)) this.logger.warn(`[AppHelpers] ${appUrn}: paired Portal owner subject unavailable; OIDC stays closed.`);
      } else if (subjectEnv) {
        leaveOutIntegrationEnv(subjectEnv, 'hub_integration.oidc.subject_env');
      }
    }

    // First-party Companion Memory deployments include `ci-memory` and source
    // builds of the same product. Share this predicate across OIDC and maps-key
    // injection so the gates remain consistent.
    const isFirstPartyCiServerApp = receivesPortalDeviceKey(config);

    // Preserve values that operators pin in the Hub's `.env`, which seeds `envMap`.
    // Hub-derived defaults fill only missing values.
    const setUnlessOperatorSet = (key: string, value: string) => {
      if ((envMap.get(key) ?? '').trim().length > 0) {
        return false;
      }

      envMap.set(key, value);

      return true;
    };

    // For compatibility, first-party Companion Memory apps that predate the manifest
    // flag still receive the bare-origin `OIDC_ISSUER_URL`. Skip this fallback when
    // the manifest already declares an OIDC mapping.
    if (!oidcIntegration && normalizedCloudUrl && isFirstPartyCiServerApp) {
      envMap.set('OIDC_ISSUER_URL', normalizedCloudUrl);
    }

    // --- Companion Portal bearer-token verification (`auth.portal.*`) ---
    // This configuration remains independent from issuer injection.
    // `OIDC_ISSUER_URL` configures Companion Memory's interactive `auth.oidc`
    // flow. These three values configure the `auth.portal` bearer path in
    // `JwtOrApiKeyAuthGuard`, which verifies Portal-issued JWTs against the Portal
    // JWKS. Adding `hub_integration.oidc` must not remove bearer authentication.
    //
    // Companion Memory ships with `auth.portal.enabled: false` and default Portal
    // endpoints. Pairing against another Portal would make bearer-authenticated
    // calls return 401, while `PortalTokenService` hides the verification detail.
    //
    // The issuer is the bare origin, not `<origin>/api/auth`. That path is the OIDC
    // discovery base, while the token's `iss` claim contains the origin. The JWKS
    // remains under `/api/auth`.
    if (isFirstPartyCiServerApp && normalizedCloudUrl) {
      const injected = [
        setUnlessOperatorSet('PORTAL_OIDC_ENABLED', 'true'),
        setUnlessOperatorSet('PORTAL_OIDC_ISSUER', normalizedCloudUrl),
        setUnlessOperatorSet('PORTAL_OIDC_JWKS_URI', `${normalizedCloudUrl}/api/auth/jwks`),
      ].filter(Boolean).length;

      if (injected > 0) {
        this.logger.debug(`[AppHelpers] Injected paired Portal Bearer-auth config for ${appUrn} (${injected}/3 keys; issuer=${normalizedCloudUrl})`);
      }
    } else if (isFirstPartyCiServerApp) {
      this.logger.warn(
        `[AppHelpers] ${appUrn} is a first-party CI-Server app but CI_CLOUD_URL is empty; portal Bearer auth will stay disabled and token-authenticated calls will 401.`,
      );
    }

    // --- Companion Memory Portal device credential (cloud OAuth + geocode) ---
    // Memory authenticates to Portal as this Hub's device. `HUB_DEVICE_ID` +
    // `HUB_API_KEY` are what CI-Server maps to `ciPortal.deviceId` / `apiKey`.
    // Without the key, every OAuth2 provider is forced `localOnly` and Sources
    // shows the bring-your-own OAuth dialog instead of cloud connect.
    //
    // Third-party apps still do not get this value — the strip above stands.
    // Memory already stores user OAuth tokens; giving it the Portal device key
    // is the previous working contract, scoped to the first-party app.
    //
    // Portal also holds GOOGLE_MAPS_API_KEY and serves it at `GET /api/config/maps`.
    // Inject it here so server geocoding and frontend maps work without embedding
    // Vite keys in images. Portal unavailability must not fail env generation.
    if (isFirstPartyCiServerApp) {
      const portalDeviceKey = (this.config.getConfig().ciHubApiKey ?? '').trim();
      if (portalDeviceKey) {
        envMap.set('HUB_API_KEY', portalDeviceKey);
      } else {
        this.logger.warn(
          `[AppHelpers] ${appUrn} is first-party Memory but this Hub has no Portal device key; cloud OAuth will fall back to bring-your-own credentials.`,
        );
      }
      if (normalizedCloudUrl) {
        setUnlessOperatorSet('CI_CLOUD_URL', normalizedCloudUrl);
      }

      const operatorSetMapsKey = (envMap.get('GOOGLE_MAPS_KEY') ?? '').trim().length > 0 || (envMap.get('GEOCODING_API_KEY') ?? '').trim().length > 0;
      if (!operatorSetMapsKey) {
        try {
          const maps = await this.portalClient.fetchMapsConfig();
          const apiKey = maps?.configured ? maps.apiKey?.trim() : '';
          if (apiKey) {
            envMap.set('GOOGLE_MAPS_KEY', apiKey);
            envMap.set('GEOCODING_API_KEY', apiKey);
            this.logger.debug(`[AppHelpers] Injected Portal Google Maps key for ${appUrn}`);
          }
        } catch (err) {
          this.logger.warn(`[AppHelpers] Portal maps-key fetch failed for ${appUrn}: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    }

    // --- Companion Memory credentials for consumer apps ---
    // Apps opt in through `hub_integration.memory` and declare the variables for
    // their Memory URL and API key. After a user connects an app, each environment
    // generation re-emits the brokered, user-authorized credentials, matching the
    // inference and OIDC mappings. Regeneration preserves the credentials across
    // restarts because a direct `app.env` write would be replaced. Brokered
    // credentials take precedence; operator-entered values apply only when no
    // brokered connection exists.
    const memoryIntegration = config.hub_integration?.memory;
    const refusedMemoryEnv = [memoryIntegration?.url_env, memoryIntegration?.token_env].filter(
      (name): name is string => name !== undefined && !integrationMayWriteEnv(name),
    );
    for (const name of refusedMemoryEnv) {
      leaveOutIntegrationEnv(name, 'hub_integration.memory');
    }
    if (memoryIntegration?.url_env && memoryIntegration?.token_env && refusedMemoryEnv.length === 0) {
      // The app URN lets its wrapper query the per-app Companion Memory connect
      // state endpoint (`/api/memory-connect/apps/:urn/state`) to decide whether
      // to show the connect interstitial.
      envMap.set('CI_APP_URN', appUrn);

      const operatorSetToken = (envMap.get(memoryIntegration.token_env) ?? '').trim().length > 0;
      // Keep this best-effort so connection-state resolution cannot fail environment
      // generation. A brokered connection re-emits its credentials, and a manually
      // configured app shows as "manual" (not "Not connected" with a Connect
      // button that would mint a dead key).
      try {
        // A completed brokered connection takes precedence and is re-emitted on
        // every regeneration. Checking it first also prevents a manifest with a
        // nonempty default for `token_env` from pinning a
        // genuinely connected app to `manual` (which would then stop injecting
        // the real credentials). `getInjectableCreds` is non-null only when connected.
        const creds = await this.memoryConnection.getInjectableCreds(appUrn);
        if (creds) {
          // Format only the brokered address according to the manifest. Preserve an
          // operator-supplied external Companion Memory URL exactly as entered.
          envMap.set(memoryIntegration.url_env, memoryUrlForStyle(creds.url, memoryIntegration.url_style));
          envMap.set(memoryIntegration.token_env, creds.token);
          this.logger.debug(`[AppHelpers] Injected Companion Memory creds for ${appUrn}`);
        } else if (operatorSetToken) {
          // When install supplied credentials without a brokered connection, record
          // `manual` so the UI does not prompt. `markManual` skips the write when
          // the state is already manual.
          await this.memoryConnection.markManual(appUrn);
        }
      } catch (err) {
        this.logger.warn(`[AppHelpers] memory-connect env resolution failed for ${appUrn}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    // --- First-party consumer forward-auth identity (CI-Engineering#74) ---
    // Consumer apps verify the Hub-signed X-CI-Hub-User identity headers with a
    // per-app secret. A leaked secret can forge identities only for the app that
    // owns it, not a sibling. Preserve or create the secret like `HUB_WAKE_SECRET`.
    // `GET /api/auth/traefik` signs with the value in this `app.env`, which
    // `ForwardAuthSecretResolver` reads back, so signer and verifier cannot drift.
    // To rotate it, clear the variable, regenerate the environment, and restart.
    // The provider block below intentionally overrides this for ci-memory with the
    // Hub-wide secret because its verifier also authenticates the connect exchange,
    // which is keyed on the global value (memory-exchange.client). ci-memory's own
    // forward-auth key lives in CI_HUB_FORWARD_AUTH_IDENTITY_SECRET instead.
    //
    // An existing value equal to the Hub-wide secret is not a key of the app's own, so it is
    // replaced rather than kept. An older Hub copied its .env, that secret included, into app
    // envs, and forward auth signs nothing with the Hub-wide value for any app but ci-memory.
    if (isFirstPartyConsumer) {
      const existingForwardAuthSecret = (existingAppEnvMap.get(FORWARD_AUTH_SECRET_ENV) ?? '').trim();
      const hubWideSecret = (this.config.get('forwardAuthSecret') ?? '').trim();
      const ownForwardAuthSecret = existingForwardAuthSecret === hubWideSecret ? '' : existingForwardAuthSecret;
      envMap.set('CI_HUB_FORWARD_AUTH_ENABLED', 'true');
      envMap.set(FORWARD_AUTH_SECRET_ENV, ownForwardAuthSecret || randomBytes(32).toString('hex'));
      this.logger.debug(`[AppHelpers] Injected per-app forward-auth secret for ${appUrn}`);
    }

    // --- Companion Memory provider forward-auth provisioning ---
    // `ci-memory` verifies the Hub's connect calls (code exchange, rotation,
    // revocation) and signs its doorbell to the Hub with CI_HUB_FORWARD_AUTH_SECRET.
    // That is a key of this Memory's own, minted once and kept like the per-app
    // secret above, and the Hub signs and checks those calls with it
    // (`memoryConnectSecret`). It used to be the Hub-wide `forwardAuthSecret`, so
    // anything that reached inside a Memory container held a key the Hub's own
    // endpoints also took (2026-11-20 audit). A value equal to the Hub-wide secret,
    // written by an older Hub, is replaced, not kept. `isMemoryProviderApp` gates
    // this on the official-store install URN, not on forgeable manifest fields.
    if (isMemoryProviderApp(config)) {
      const hubWideSecret = (this.config.get('forwardAuthSecret') ?? '').trim();
      const existingConnectSecret = (existingAppEnvMap.get(FORWARD_AUTH_SECRET_ENV) ?? '').trim();
      const ownConnectSecret = existingConnectSecret === hubWideSecret ? '' : existingConnectSecret;
      envMap.set('CI_HUB_FORWARD_AUTH_ENABLED', 'true');
      envMap.set(FORWARD_AUTH_SECRET_ENV, ownConnectSecret || randomBytes(32).toString('hex'));

      // ci-memory's own forward-auth key and the audience it checks. The Hub signs ci-memory's
      // bound assertion (X-CI-Hub-User-Assertion) with this key over the app URN, and a Memory
      // that finds both values requires that assertion and refuses headers signed only with the
      // Hub-wide secret above. Preserved like the per-app secret: minted once, kept across
      // regenerations, so a running Memory and the Hub always hold the same value. A Memory
      // that predates the assertion ignores both and keeps verifying the triple, which forward
      // auth still signs with CI_HUB_FORWARD_AUTH_SECRET for it.
      const existingIdentitySecret = (existingAppEnvMap.get(FORWARD_AUTH_IDENTITY_SECRET_ENV) ?? '').trim();
      envMap.set(FORWARD_AUTH_IDENTITY_SECRET_ENV, existingIdentitySecret || randomBytes(32).toString('hex'));
      envMap.set('CI_APP_URN', appUrn);
      envMap.set('CI_HUB_FORWARD_AUTH_ENABLED', 'true');
      // `ci-memory` allowlists these Hub origins as valid connect return targets.
      //
      // List both browser-reachable origins, separated by commas. Companion Memory
      // splits and normalizes the list in `ConnectService.allowedHubOrigins`. The
      // public tunnel route is the usual path. The LAN origin supports the flow
      // when the tunnel is down or the appliance was never registered. Without it,
      // Companion Memory rejects the local callback (CI-Engineering#75, Problem 4a).
      // A loopback local origin is dropped: on a listen-all INTERNAL_IP,
      // `buildHubLocalOrigin` resolves to `http://127.0.0.1` on the gateway's port,
      // where the Hub does not answer. A listen-all appliance has no known LAN
      // address, so it cannot support the LAN callback path.
      // Include the tailnet origin while the Private VPN is connected because VPN
      // callers complete the entire flow on that origin. Without it, Companion
      // Memory rejects their callbacks (CI-Engineering#78). If the VPN is down
      // during environment generation, reconnecting requires an app restart to
      // regenerate the allowlist.
      const hubOrigins = [
        buildHubPublicOrigin({ hubSubdomain: org?.hubSubdomain, domain }),
        buildHubLocalOrigin({ internalIp: userSettings.internalIp, port: userSettings.port }),
        await hubTailnetOrigin(),
      ].filter((origin): origin is string => origin != null && origin !== '' && !isUntrustedLoopbackOrigin(origin));

      // The Hub's addresses on its own computer let a browser there connect without the public address,
      // and `ci-memory` sign it in at `127.0.0.1` (Companion-Hub#2715). `ci-memory` never opens a listed
      // origin, it only compares, and only the Hub can redeem the code it sends one. They come last, and
      // never alone: `ci-memory` offers its first origin as a link to people on other computers too.
      if (hubOrigins.length > 0) {
        envMap.set('CI_HUB_ORIGINS', [...hubOrigins, ...buildHubOwnComputerOrigins(publishedPort)].join(','));
      }
    }

    envMap.delete('APP_PUBLIC_DOMAIN');

    // Give every app a stable inference URL that auto-upgrades to pooled
    // routing when Hub peers are connected. Apps can use this instead of
    // talking to the backend container directly.
    const hubContainer = hubContainerName();
    const hubPort = process.env.API_PORT || '3000';
    envMap.set('HUB_INFERENCE_URL', `http://${hubContainer}:${hubPort}/api/inference/v1`);

    // Every writer above checks its names. This is the one place they all meet, so a key that is no
    // variable name is dropped here too: written as-is, a newline in it would start a line of its own.
    for (const key of [...envMap.keys()]) {
      if (!isEnvVariableName(key)) {
        envMap.delete(key);
        this.logger.warn(`[AppHelpers] ${appUrn}: left ${JSON.stringify(key)} out of app.env, as it is no variable name`);
      }
    }

    await this.appFilesManager.writeAppEnv(appUrn, this.envUtils.envMapToString(envMap));

    // Forward auth reads its signing keys back from this file. Drop what it cached from the
    // previous one, so a key added here is used from the next request on rather than up to a
    // cache lifetime later, when the container started with it may already be serving.
    this.invalidateForwardAuthKeys(appUrn);

    // The wake secret lives in this file too, and appears or goes with the app's access to the Hub's
    // tools. Wakes are sent with what was registered, so bring that in line now. The app holds the
    // same secret from its next container start (a stop writes this file too, with no start after).
    await this.refreshAgentWake(appUrn);

    return leftUnset;
  };

  /** Looked up lazily: AgentNotifyService reads app files through this module. A failure costs wakes, never the env. */
  private async refreshAgentWake(appUrn: AppUrn): Promise<void> {
    let agentNotify: AgentNotifyService | undefined;
    try {
      agentNotify = this.moduleRef.get(AgentNotifyService, { strict: false });
    } catch {
      // No agent wakes in this context (tests, CLI).
      return;
    }
    try {
      await agentNotify?.refreshWebhook(appUrn);
    } catch (error) {
      this.logger.warn(
        `[AppHelpers] could not refresh the agent wake target for ${appUrn}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  /** Looked up lazily, like ProxyTrustService: AuthModule imports AppsModule, and a miss is harmless. */
  private invalidateForwardAuthKeys(appUrn: AppUrn): void {
    try {
      this.moduleRef.get(ForwardAuthSecretResolver, { strict: false })?.invalidateApp(appUrn);
    } catch {
      // No resolver in this context (tests, CLI): its cache lifetime bounds the delay instead.
    }
  }
}
