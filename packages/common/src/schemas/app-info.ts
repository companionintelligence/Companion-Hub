import { z } from 'zod';
import { zodAppUrn } from '../types/app-urn.js';
import { agentConfigSchema } from './agent-config.js';
import { INSTALL_CHOICE_NAMES } from './install-choices.js';

/**
 * Values the Hub writes into every app's env that its checks take as the app's own.
 *
 * The Traefik label check takes `${APP_ID}` as the app's id and `${APP_DOMAIN}`,
 * `${APP_LOCAL_DOMAIN}` and `${APP_BASE_HOST}` as its hosts. The sandbox takes `${APP_DATA_DIR}` as
 * its data directory. `APP_NAME`, `APP_STORE_ID` and `APP_URN` say which app it is. The Hub sets them
 * before it writes the manifest's form fields, so a field of the same name, its default or an alias
 * would replace them. So would a Hub integration that names one. A manifest may name none of them
 * and the Hub writes none of them from a manifest.
 */
export const HUB_OWNED_APP_ENV_VARS: ReadonlySet<string> = new Set([
  'APP_ID',
  'APP_NAME',
  'APP_STORE_ID',
  'APP_URN',
  'APP_DOMAIN',
  'APP_LOCAL_DOMAIN',
  'APP_BASE_HOST',
  'APP_DATA_DIR',
]);

/**
 * Whether a form field writes `APP_BASE_URL`: as its own variable, or as an alias of a base URL
 * field, the only type whose aliases the Hub writes. The Hub takes the host of that URL as one of
 * the app's own hosts (`APP_BASE_HOST`).
 */
export function writesAppBaseUrl(field: { type?: unknown; env_variable?: unknown; alias_env_variables?: unknown }): boolean {
  return (
    field.env_variable === 'APP_BASE_URL' ||
    (field.type === 'app_base_url' && Array.isArray(field.alias_env_variables) && field.alias_env_variables.includes('APP_BASE_URL'))
  );
}

/** A form field default that would decide a value: set and not blank. */
function hasDefault(field: { default?: unknown }): boolean {
  return field.default !== undefined && String(field.default).trim() !== '';
}

/**
 * A name the Hub may write as a key into an app's env file: what Compose's `${NAME}` can name.
 *
 * The name is written as `NAME=value` with nothing escaped, because no escape exists for a key. A
 * newline in it started a second line, so `"env_variable": "X=1\nAPP_DATA_DIR"` with a default of `/`
 * wrote `APP_DATA_DIR=/` after the Hub's own, Compose took the last one, and every
 * `${APP_DATA_DIR}/...` bind the sandbox clears as the app's own folder became a host path.
 * Compose's env-file reader also trims a leading space and an `export `, so those spellings named
 * `APP_DATA_DIR` past the exact-name check as well.
 */
export const ENV_VARIABLE_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

export function isEnvVariableName(name: unknown): name is string {
  return typeof name === 'string' && ENV_VARIABLE_NAME_PATTERN.test(name);
}

/**
 * An env variable a manifest has the Hub write for the app: a plain variable name
 * ({@link ENV_VARIABLE_NAME_PATTERN}), and never one of {@link HUB_OWNED_APP_ENV_VARS}.
 */
function appWrittenEnvName(schema: z.ZodString): z.ZodString {
  return schema.superRefine((name, ctx) => {
    if (!isEnvVariableName(name)) {
      ctx.addIssue({ code: 'custom', message: `${JSON.stringify(name)} is not an environment variable name (letters, digits and _)` });
    } else if (HUB_OWNED_APP_ENV_VARS.has(name)) {
      ctx.addIssue({ code: 'custom', message: `${name} is set by the Hub for every app, so a manifest can't set it` });
    }
  });
}

/**
 * Whether a Hub integration (`inference`, `inference_provider`, `oidc` and `memory`) may write `name`
 * into the app's env: not one of {@link HUB_OWNED_APP_ENV_VARS} and not `APP_BASE_URL`, the app's
 * address. The Hub takes the host of `APP_BASE_URL` as one of the app's own hosts
 * (`APP_BASE_HOST`). An integration writes after that, and a base URL field keeps the value it finds
 * in the app's env, so the next env build would take the host of the integration's URL.
 */
export function hubIntegrationMayWrite(name: string): boolean {
  return isEnvVariableName(name) && !HUB_OWNED_APP_ENV_VARS.has(name) && name !== 'APP_BASE_URL';
}

/** An env variable a Hub integration writes for the app: see {@link hubIntegrationMayWrite}. */
function integrationWrittenEnvName(schema: z.ZodString): z.ZodString {
  return appWrittenEnvName(schema).superRefine((name, ctx) => {
    if (name === 'APP_BASE_URL') {
      ctx.addIssue({ code: 'custom', message: "APP_BASE_URL is the app's address from the Hub or the person, so a Hub integration can't set it" });
    }
  });
}

/**
 * Standardized inference variable names that apps can request from the Hub.
 * When declared in `hub_integration.inference`, the Hub resolves the value at
 * env-generation time and writes it into the app's `app.env` under the
 * app-specified env variable name.
 */
export const INFERENCE_VARIABLES = [
  'llm_base_url',
  'llm_api_key',
  'chat_model',
  'embedding_model',
  'vision_model',
  // The model for background calls (extraction, classification): a smaller installed model of at
  // least 2B that fits beside the chat model, else the chat model. Companion Memory maps it to
  // LLM_UTILITY_MODEL.
  'utility_model',
  'ollama_host',
  // The embedding endpoint as an OpenAI-style base, the sibling of `llm_base_url`: whichever
  // engine embeds for the app (or the pool proxy). Companion Memory maps it to
  // LLM_EMBEDDING_API_BASE.
  'embedding_base_url',
  // The same server as `embedding_base_url`, as a root without `/v1`. Named when only Ollama
  // embedded; kept for manifests that still map it. New manifests should use `embedding_base_url`.
  'ollama_embed_host',
  'num_ctx',
] as const;
export type InferenceVariable = (typeof INFERENCE_VARIABLES)[number];

// Zod 4's `z.record(z.enum(...), …)` requires every enum key. Apps opt into a
// subset of inference vars (e.g. ci-memory declares llm_* only), so this must
// be a partial record — otherwise marketplace config fails safeParse and the
// Hub reports "App ci-memory:ci-marketplace not found".
export const inferenceEnvMappingSchema = z.partialRecord(z.enum(INFERENCE_VARIABLES), integrationWrittenEnvName(z.string().min(1)));

/**
 * Dual-provider apps (e.g. AnythingLLM) expose an internal provider switch env var.
 * The Hub sets it from the active inference backend: Ollama vs OpenAI-compatible
 * (vLLM, Lemonade, cloud).
 */
export const inferenceProviderSchema = z.object({
  /** Env variable the app reads its LLM provider mode from (e.g. APP_LLM_PROVIDER). */
  env: integrationWrittenEnvName(
    z
      .string()
      .min(1)
      .regex(/^[A-Za-z_][A-Za-z0-9_]*$/, 'env must be a valid environment variable name'),
  ),
  /** Value to write when Hub AI Settings use Ollama as the chat backend. */
  ollama: z.string().min(1),
  /** Value to write when Hub AI Settings use vLLM, Lemonade, or cloud. */
  openai_compatible: z.string().min(1),
});

/** An app id or store slug as an app link names it: a URN half (see `castAppUrn` in the backend). */
const APP_LINK_SEGMENT = /^[^.\-\s/\\\0:][^\s/\\\0:]*$/;
/** A compose service name or a name to reach one by: no dots, so never a hostname elsewhere. */
const APP_LINK_NAME = /^[a-z0-9][a-z0-9_-]*$/;
/**
 * Names an app link may not give the other app: the Hub's own services and the names it gives apps.
 * A link only reaches the declaring app's own containers, so a clash would only confuse that app, but
 * it would confuse it about the Hub.
 */
export const RESERVED_APP_LINK_ALIASES: ReadonlySet<string> = new Set([
  'ci-hub',
  'ci-os-hub',
  'ci-memory',
  'ci-hub-db',
  'ci-hub-queue',
  'ci-os-hub-queue',
  'traefik',
  'cloudflared',
  'hub-tailscale',
  'localhost',
]);

/** Most paths one app may let through without the Hub login. */
export const MAX_PUBLIC_PATHS = 16;

/**
 * A path an operator lets through without the Hub login (`publicPaths`): it and everything under it.
 *
 * Segments of letters, digits and `.`, `_`, `~`, `-`, joined by `/`: no `..` segment, no `/` alone
 * (switch the whole login off instead), and nothing that could close a Traefik rule's quoting, since
 * each path is written into one (`PathPrefix(\`...\`)`).
 */
export const publicPathSchema = z
  .string()
  .max(128)
  .regex(/^(?:\/[A-Za-z0-9._~-]+)+\/?$/, 'A path starts with / and holds letters, digits, and . _ ~ - between slashes')
  .refine((path) => !path.split('/').some((segment) => segment === '..' || segment === '.'), 'A path cannot hold . or .. segments');

export const hubIntegrationSchema = z
  .object({
    mcp_client: z.boolean().default(false),
    wake_endpoint: z.string().optional().default('/hooks/hub-wake'),
    wake_port: z.number().optional(),
    sse_events: z.boolean().default(false),
    /**
     * Opt-in inference variable mapping. Keys are standardized Hub variable
     * names; values are the env variable names the app expects.
     *
     * Example in config.json:
     * ```json
     * "hub_integration": {
     *   "inference": {
     *     "llm_base_url": "LLM_API_BASE",
     *     "llm_api_key": "LLM_API_KEY",
     *     "chat_model": "LLM_DEFAULT_CHAT_MODEL",
     *     "embedding_model": "LLM_DEFAULT_EMBEDDING_MODEL"
     *   }
     * }
     * ```
     */
    inference: inferenceEnvMappingSchema.optional(),
    /**
     * Optional provider-mode switch for dual-provider marketplace apps. When
     * declared alongside `inference`, the Hub writes `env` to `ollama` or
     * `openai_compatible` based on the active chat backend at env-generation time.
     */
    inference_provider: inferenceProviderSchema.optional(),
    /**
     * When true, strip a trailing `/v1` from resolved `llm_base_url` before writing
     * it into the app's env. Use when the app expects a bare origin (e.g. vLLM on
     * :8000) rather than an OpenAI-compatible `/v1` suffix.
     */
    llm_base_url_strip_v1: z.boolean().optional(),
    /**
     * The cloud AI providers whose saved keys this app asks for, among `openai`, `anthropic`,
     * `google` and `github-copilot`. The app gets the keys the operator saved for those, as
     * `CI_CLOUD_<PROVIDER>_*`, and may be pointed at one of them while no local AI answers.
     *
     * Only an app from the official store is given any (`cloudKeyProvidersFor` in the backend), and
     * only while the Hub's cloud switch is on. An app that leaves this out gets no key.
     *
     * Plain strings, not an enum: a provider this Hub does not know yet is passed over, where an enum
     * would refuse the whole app.
     *
     * Example in config.json:
     * ```json
     * "hub_integration": { "cloud_ai_keys": ["openai", "anthropic"] }
     * ```
     */
    cloud_ai_keys: z.array(z.string().max(64)).max(16).optional(),
    /**
     * True when this app downloads, deletes or unloads the AI models on the Hub itself, such as a
     * model manager. It then gets Ollama's own address as `ollama_host` while Ollama is the Hub's
     * AI engine. An app that leaves this out gets addresses that only run models.
     *
     * Only an app from the official store is given it (`mayManageModels` in the backend).
     */
    manage_models: z.boolean().optional(),
    /**
     * Opt-in Portal OIDC issuer injection. Apps that "Sign in with CI-Portal"
     * must authenticate against the *paired* Portal IdP (CI_CLOUD_URL), not a
     * hardcoded default — otherwise an exposed app is redirected to the wrong
     * IdP and fails with `INVALID_REDIRECT_URI`.
     *
     * When declared, the Hub resolves the paired Portal origin (CI_CLOUD_URL)
     * at env-generation time and writes it into the app's `app.env` under the
     * app-declared env variable name. This mirrors the `inference` opt-in
     * mapping: only apps that opt in are touched, so a third-party app that
     * reads a same-named var for its own IdP is never clobbered.
     *
     * Example in config.json:
     * ```json
     * "hub_integration": {
     *   "oidc": {
     *     "issuer_env": "CI_OIDC_ISSUER",
     *     "issuer_path": "/api/auth"
     *   }
     * }
     * ```
     */
    oidc: z
      .object({
        /**
         * Env variable name the app reads its OIDC issuer from (e.g. "CI_OIDC_ISSUER").
         * Must be a valid environment variable name so it is never written as a
         * malformed/whitespace-padded key (which would silently misconfigure OIDC).
         */
        issuer_env: integrationWrittenEnvName(
          z
            .string()
            .min(1)
            .regex(/^[A-Za-z_][A-Za-z0-9_]*$/, 'issuer_env must be a valid environment variable name'),
        ),
        /**
         * Optional path appended to the paired Portal origin to form the issuer
         * (e.g. "/api/auth" for discovery-based clients that resolve
         * `<issuer>/.well-known/openid-configuration`). Omit for a bare-origin
         * issuer (e.g. CI-Server, which appends its own auth paths).
         *
         * Must not contain whitespace: the composed issuer is written verbatim
         * into the app's `app.env` (an unescaped `KEY=value` line), so a newline
         * here would inject an arbitrary extra environment line.
         */
        issuer_path: z.string().regex(/^\S*$/, 'issuer_path must not contain whitespace').optional(),
        /**
         * Optional env variable for the verified Portal subject of this Hub's
         * active owner. Only the official glasses bridge receives this value.
         */
        subject_env: z.literal('PORTAL_OIDC_SUBJECT').optional(),
      })
      .optional(),
    /**
     * Opt-in Companion Memory (ci-memory / CI-Server) integration.
     *
     * Two independent roles:
     *
     * - **Consumer** (OpenClaw / Hermes / Import-Tools): declares the env
     *   variable names the app reads its memory URL + api key from. When the
     *   user connects the app (see the memory-connect flow), the Hub injects the
     *   resolved values into these vars at env-generation time — mirroring the
     *   `inference` / `oidc` opt-in mappings, so only apps that opt in are
     *   touched. Presence of BOTH `url_env` and `token_env` marks a consumer.
     *
     * - **Provider** (ci-memory): declares the internal compose service + port
     *   so the Hub can reach it on the shared network for the server-to-server
     *   code exchange (the public URL is resolved separately for the browser).
     *
     * Example (consumer, ci-openclaw):
     * ```json
     * "hub_integration": {
     *   "memory": { "url_env": "CI_SERVER_URL", "token_env": "CI_SERVER_TOKEN" }
     * }
     * ```
     * Example (provider, ci-memory):
     * ```json
     * "hub_integration": {
     *   "memory": { "provider": { "service": "gateway", "port": 8642 } }
     * }
     * ```
     */
    memory: z
      .object({
        /** Env var to receive the resolved Companion Memory URL (must be a valid env name). */
        url_env: integrationWrittenEnvName(
          z
            .string()
            .min(1)
            .regex(/^[A-Za-z_][A-Za-z0-9_]*$/, 'url_env must be a valid environment variable name'),
        ).optional(),
        /** Env var to receive the minted, memory-scoped api key (must be a valid env name). */
        token_env: integrationWrittenEnvName(
          z
            .string()
            .min(1)
            .regex(/^[A-Za-z_][A-Za-z0-9_]*$/, 'token_env must be a valid environment variable name'),
        ).optional(),
        /**
         * The SHAPE of the URL this app wants in `url_env`. The provider is reachable
         * at `http://<service>:<port>`, but its gateway only proxies the API under
         * `/api/`, so consumers disagree about what to be handed:
         *
         * - `origin` (default) — the bare origin `http://gateway:8642`. For apps that
         *   append the full path themselves (CI-OpenClaw / CI-Hermes hardcode
         *   `/api/memory/...`). Giving them an `/api` base would double the prefix.
         * - `api_base` — `http://gateway:8642/api`. For apps that treat the value as
         *   the API base and append server-local paths to it (CI-Import-Tools derives
         *   `<base>/graphql`, `<base>/v1/...`). A bare origin sends those to the SPA.
         *
         * Declared here, rather than sniffed by the consumer, because only the Hub
         * knows whether a value it is injecting is the brokered provider address at
         * all — an operator-supplied "external, self-managed CI-Server" URL must be
         * passed through untouched.
         */
        url_style: z.enum(['origin', 'api_base']).optional(),
        /** Provider role (ci-memory only): where the Hub reaches it on the shared docker network. */
        provider: z
          .object({
            service: z.string().min(1),
            port: z.number().min(1).max(65535),
          })
          .optional(),
      })
      .optional(),
    /**
     * Opt-in readiness endpoint the Hub probes while the app is running (CI-Hub#1556).
     *
     * App status stays what Docker says; this is a second axis — an agent whose process is
     * up but whose state DB, session store, or model endpoint is broken is `running` with a
     * green badge and the only signal is in the container log. Declared the way
     * `memory.provider` is: a compose service the Hub can reach by DNS name on the shared
     * network, a port, and a path. `bearer_env` names a variable from the app's generated
     * env (the Hub wrote it, so it holds the value; the manifest never does). Absent → no
     * probe, nothing changes.
     *
     * The probe only ever dials a service declared in the app's OWN compose: the monitor
     * checks `service` against the installed docker-compose.json before it fetches, so a
     * manifest cannot point `bearer_env` at another app, the host, or the internet. The
     * shape rule below is the first half of that — a hostname (`host.docker.internal`,
     * `evil.example.com`) or an authority (`ci-memory:8642`) is refused at parse time.
     *
     * Example (ci-hermes):
     * ```json
     * "hub_integration": {
     *   "readiness": { "service": "ci-hermes-gateway", "port": 8642, "path": "/health/detailed", "bearer_env": "APP_SEED" }
     * }
     * ```
     */
    readiness: z
      .object({
        /**
         * Compose service name the endpoint listens on, in the app's own compose. Not
         * a hostname: lowercase, no dots, no `/` or `:`, no leading `-`. Every service in the
         * marketplace today already fits, so the rule costs nothing and refuses the shapes an
         * off-app target would need.
         */
        service: z.string().regex(/^[a-z0-9][a-z0-9_-]*$/, 'service must be a compose service name, not a hostname'),
        port: z.number().int().min(1).max(65535),
        /**
         * Absolute path of the endpoint. No whitespace: it is interpolated verbatim into the
         * probe URL, and a bare `/health` is what most apps expose unauthenticated.
         */
        path: z
          .string()
          .regex(/^\/\S*$/, 'path must be an absolute path without whitespace')
          .default('/health'),
        /** Env var whose value is sent as `Authorization: Bearer` (must be a valid env name). */
        bearer_env: z
          .string()
          .min(1)
          .regex(/^[A-Za-z_][A-Za-z0-9_]*$/, 'bearer_env must be a valid environment variable name')
          .optional(),
      })
      .optional(),
    /**
     * Edge-auth posture the app ships with (CI-Engineering#74): `default: true` says the app has
     * no login of its own.
     *
     * The Hub login is on for every app now unless the operator turns it off (`requiresHubLogin`),
     * so this no longer turns it on. What it still does: such an app's host port is published on
     * loopback only (`hostPortStaysOnLoopback`). `default: false` and absence say nothing.
     *
     * Deliberately honored from ANY store, unlike the credential provisioning gates: the field
     * can only narrow where the app answers, never widen it.
     */
    edge_auth: z
      .object({
        /** The app has no login of its own: keep its host port on loopback. */
        default: z.boolean().optional(),
        /**
         * Paths the app serves to callers that cannot sign in, a webhook receiver say, which the
         * operator may let through without the Hub login. Only ever a suggestion: the install form
         * offers each one switched off, and only the operator's `publicPaths` take effect.
         */
        suggested_public_paths: z.array(publicPathSchema).max(MAX_PUBLIC_PATHS).optional(),
      })
      .optional(),
    /**
     * Other apps this app talks to directly, container to container, and the apps it lets talk to it.
     *
     * Each app is on a Docker network of its own, and no other app is on it (see "App networks" in
     * the Hub's docs/system/backend.md). An app that needs another app's service — Radarr calling
     * Prowlarr — declares it in `connects_to`, and the other app declares the reverse in
     * `accepts_from`. The Hub then puts the two on a network of their own: this app's containers,
     * and the one named service of the other, under the name `alias`. Nothing else of either app is
     * on it, and neither app can add a name to it.
     *
     * Both sides must name each other, by app and store, and a link between apps of the same store
     * is made by itself. Any other link (two stores, or only one side declaring it) waits for the
     * operator to allow it on the Hub. So no manifest can reach an app that did not ask for it, and a
     * store cannot reach another store's apps without the operator.
     *
     * Example (radarr):
     * ```json
     * "hub_integration": {
     *   "links": { "connects_to": [{ "app": "prowlarr", "service": "prowlarr" }], "accepts_from": [{ "app": "prowlarr" }] }
     * }
     * ```
     */
    links: z
      .object({
        connects_to: z
          .array(
            z.object({
              /** The other app's id within its store (the part of its URN before `:`). */
              app: z.string().regex(APP_LINK_SEGMENT, 'app must be an app id'),
              /** The other app's store slug. Omitted: this app's own store. */
              store: z.string().regex(APP_LINK_SEGMENT, 'store must be a store slug').optional(),
              /** The compose service of the other app this app calls. */
              service: z.string().regex(APP_LINK_NAME, 'service must be a compose service name, not a hostname'),
              /** The name this app reaches it by. Omitted: the other app's id. */
              alias: z
                .string()
                .regex(APP_LINK_NAME, 'alias must be a plain name, not a hostname')
                .refine((alias) => !RESERVED_APP_LINK_ALIASES.has(alias), "alias names one of the Hub's own services")
                .optional(),
            }),
          )
          .max(16)
          .default([]),
        accepts_from: z
          .array(
            z.object({
              app: z.string().regex(APP_LINK_SEGMENT, 'app must be an app id'),
              store: z.string().regex(APP_LINK_SEGMENT, 'store must be a store slug').optional(),
            }),
          )
          .max(32)
          .default([]),
      })
      .optional(),
  })
  .optional();

export type HubIntegration = z.output<typeof hubIntegrationSchema>;

/**
 * Whether a manifest asks for edge auth ON by default. Only exposable apps qualify — the toggle
 * is meaningless for apps that are never routed — and only an explicit `default: true` counts.
 * Shared between the backend (which enforces the fallback for formless installs, e.g.
 * onboarding) and the frontend (which mirrors it in the install form), so the two can't drift.
 */
export function manifestDefaultsEdgeAuthOn(info: { exposable?: boolean; hub_integration?: HubIntegration }): boolean {
  return Boolean(info.exposable) && info.hub_integration?.edge_auth?.default === true;
}

/**
 * What a stored install form with no `openPort` key is served as: open.
 *
 * Every start, restart and update replays the stored form through the queue's form schema
 * (`queueAppFormSchema`), which defaults a missing `openPort` to this value. An install that sent
 * no `openPort` (an API or MCP install, the onboarding path) is therefore served on an open host
 * port, and the Hub login is in front of it unless the operator turned it off (`requiresHubLogin`). The
 * queue schema takes its default from here so the settings dialog cannot read the same form
 * differently.
 */
export const STORED_FORM_OPEN_PORT_DEFAULT = true;

/**
 * Whether the Hub serves a stored install form on an open host port: the form's own boolean, else
 * {@link STORED_FORM_OPEN_PORT_DEFAULT}. Anything that is not a boolean counts as absent, so a
 * damaged value fails toward the login, not away from it.
 */
export function servedOpenPort(form: { openPort?: unknown } | null | undefined): boolean {
  return typeof form?.openPort === 'boolean' ? form.openPort : STORED_FORM_OPEN_PORT_DEFAULT;
}

/**
 * Whether the Hub login (`ci-hub@file`) is in front of every route to the app: Public web, the Local
 * network, the Private VPN, and the paths of each a listing routes itself.
 *
 * On unless the operator turned it off, by saving `enableAuth: false`. A form with no `enableAuth` key
 * has it, whatever its host port, mode or manifest say. That is the whole rule, on purpose: it used to
 * be the form's value, else the manifest's `edge_auth.default`, else whether the host port was open,
 * and every route but the tunnel's had no login at all. Each fallback was a way for an app that never
 * chose to end up with none (the OpenClaw exposure of 2026-09-28 was one of them).
 *
 * The stored `enable_auth` column could not say "never decided": it was `NOT NULL DEFAULT false`. The
 * migration that made this the rule turned it on for every app, so `false` now only ever comes from an
 * operator who switched it off.
 */
export function requiresHubLogin(form: { enableAuth?: boolean | null } | null | undefined): boolean {
  return form?.enableAuth !== false;
}

/**
 * Whether an app's host ports are published on every interface, the LAN and the tailnet included, with
 * no Hub login in front of them: only when the operator asked for it (`portOnNetwork: true`), and never
 * for an app that must stay on loopback ({@link hostPortStaysOnLoopback}). Otherwise every host port,
 * the app's own and each a listing adds (`addPorts`), is published on 127.0.0.1 only: "This machine
 * only" means that, and the other modes reach the app through Traefik, behind the login.
 *
 * Ports used to be published on every interface by default, so anyone on the LAN reached the app on
 * its port with no login, whatever its mode.
 */
export function publishesHostPortsOnNetwork(form: { portOnNetwork?: boolean | null } | null | undefined, loopbackOnly: boolean): boolean {
  return form?.portOnNetwork === true && !loopbackOnly;
}

/** The only interface a {@link hostPortStaysOnLoopback} app's host port is published on. */
export const LOOPBACK_HOST_PORT_INTERFACE = '127.0.0.1';

/**
 * Whether an app's host port stays on loopback even when the operator asks to publish its ports on the
 * network ({@link publishesHostPortsOnNetwork}).
 *
 * A port published with no interface binds 0.0.0.0 and [::], so it answers the LAN and the tailnet
 * with no Hub login in front of it: forward-auth guards the Traefik routers, not the port. Two kinds
 * of app must never answer there, whoever asks:
 *
 * - `edge_auth.default: true`: the app has no login of its own (OpenCode, Aider, Pi Web).
 * - `mcp_client: true`: the app drives an agent holding a Hub-minted MCP key (CI-OpenClaw,
 *   CI-Hermes). OpenClaw's wrapper also hands its gateway token to any caller of `/`.
 *
 * Reach these apps off-box through Private VPN or Public web. Honored from any store, like
 * `edge_auth.default`, because it can only narrow reach.
 */
export function hostPortStaysOnLoopback(info: { exposable?: boolean; hub_integration?: HubIntegration }): boolean {
  return manifestDefaultsEdgeAuthOn(info) || info.hub_integration?.mcp_client === true;
}

/**
 * How a consumer wants the brokered Companion Memory address shaped. Derived from the
 * schema rather than restated, so a new style cannot be added in one place and silently
 * unhandled in the other.
 */
export type MemoryUrlStyle = NonNullable<NonNullable<NonNullable<HubIntegration>['memory']>['url_style']>;

/**
 * Marketplace MCP listing block (#936). CI-Marketplace ships MCP server apps with a
 * top-level `mcp` object in config.json describing transport, launch command, required
 * env, and a manifest of the tools the server exposes. The Hub ingests this block so
 * installed MCP servers are visible to the agent bridge (`McpBridgeService`) and the
 * app page can render an access card — without requiring stores to duplicate the
 * information into the Hub-native `agents.mcp` shape.
 *
 * Loose objects throughout: the marketplace owns this contract and extends it over
 * time (tags, requires, manifest extras); unknown fields must never fail an install.
 */
export const MCP_TRANSPORTS = ['stdio', 'http'] as const;
export type McpTransport = (typeof MCP_TRANSPORTS)[number];

export const MCP_LAUNCH_MODES = ['container_exec', 'host_docker'] as const;
export type MarketplaceMcpLaunchMode = (typeof MCP_LAUNCH_MODES)[number];

export const mcpEnvVarSchema = z.looseObject({
  key: z.string(),
  label: z.string().optional(),
  hint: z.string().optional(),
  required: z.boolean().optional().default(false),
  secret: z.boolean().optional().default(false),
});

/** Auth the Hub bridge sends when connecting to an HTTP MCP server. */
export const marketplaceMcpAuthSchema = z.looseObject({
  type: z.enum(['bearer', 'basic', 'api_key', 'none']).default('bearer'),
  token_env: z.string(),
  header: z.string().optional(),
  api_key_name: z.string().optional(),
  api_key_in: z.enum(['header', 'query']).optional(),
});

export const mcpManifestSchema = z.looseObject({
  tools: z
    .array(z.looseObject({ name: z.string(), description: z.string().optional().default('') }))
    .optional()
    .default([]),
  resources: z.array(z.unknown()).optional().default([]),
  prompts: z.array(z.unknown()).optional().default([]),
});

export const marketplaceMcpSchema = z.looseObject({
  transport: z.enum(MCP_TRANSPORTS),
  /**
   * How CI Hub spawns stdio servers:
   * - `container_exec` (default): `docker exec -i <main-container> <command…>`
   * - `host_docker`: run `<command…>` on the Hub host (for catalog entries whose MCP is `docker run …`).
   *   Official-store apps only, and only a `docker run` within the flag allowlist; the bridge
   *   refuses anything else at spawn time (backend `mcp-stdio-launch-policy.ts`).
   */
  launch: z.enum(MCP_LAUNCH_MODES).optional(),
  /** Executable for stdio servers (e.g. "uvx"); empty/absent for hosted http listings. */
  command: z.string().optional().default(''),
  args: z.array(z.string()).optional().default([]),
  /** Endpoint for http-transport servers, when the listing pins one. */
  url: z.string().optional(),
  /** Bearer/basic auth for HTTP MCP endpoints (token read from app.env at bridge time). */
  auth: marketplaceMcpAuthSchema.optional(),
  env: z.array(mcpEnvVarSchema).optional().default([]),
  requires: z
    .looseObject({
      host_software: z.array(z.string()).optional(),
      notes: z.string().optional(),
    })
    .optional(),
  tags: z.array(z.string()).optional().default([]),
  manifest: mcpManifestSchema.optional(),
});
export type MarketplaceMcp = z.output<typeof marketplaceMcpSchema>;

// ── App privacy declaration ────────────────────────────────────────────────

/**
 * Categories of user data an app may declare it collects. Deliberately coarse:
 * a declaration is a promise made to the person installing the app, not a
 * compliance artifact, and a long tail of near-identical categories only makes
 * it easier to under-declare.
 */
export const PRIVACY_DATA_CATEGORIES = [
  'contact_info',
  'health_fitness',
  'financial_info',
  'location',
  'sensitive_info',
  'contacts',
  'user_content',
  'browsing_history',
  'search_history',
  'identifiers',
  'usage_data',
  'diagnostics',
  'other_data',
] as const;
export type PrivacyDataCategory = (typeof PRIVACY_DATA_CATEGORIES)[number];

/** Why a declared category is collected. At least one per collection entry. */
export const PRIVACY_DATA_PURPOSES = [
  'app_functionality',
  'analytics',
  'product_personalization',
  'developer_advertising',
  'third_party_advertising',
  'other_purposes',
] as const;
export type PrivacyDataPurpose = (typeof PRIVACY_DATA_PURPOSES)[number];

export const privacyCollectionSchema = z.object({
  category: z.enum(PRIVACY_DATA_CATEGORIES),
  purposes: z.enum(PRIVACY_DATA_PURPOSES).array().min(1),
  /** Whether the collected data is tied to the user's identity. */
  linked_to_identity: z.boolean().optional().default(false),
  /** Whether the data is used to track the user across other apps or sites. */
  used_for_tracking: z.boolean().optional().default(false),
});
export type PrivacyCollection = z.output<typeof privacyCollectionSchema>;

/**
 * An app's privacy declaration.
 *
 * The PRESENCE of this block is the declaration — it is what lets a store
 * surface say "the developer has provided details about how this app handles
 * your data". Its ABSENCE means nobody has declared anything, which is NOT the
 * same claim as "no data collected" and must never be rendered as one.
 *
 * An affirmative "this app collects nothing" is `collects: []` — an empty list
 * someone signed their name to via `declared_by`.
 */
export const appPrivacySchema = z.object({
  /** Who stands behind this declaration (developer, org, or packager). */
  declared_by: z.string().min(1),
  /** ISO date (YYYY-MM-DD) the declaration was last affirmed. */
  declared_at: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'declared_at must be an ISO date (YYYY-MM-DD)'),
  policy_url: z.url().optional(),
  /** Empty array is meaningful: an affirmative declaration of no collection. */
  collects: z.array(privacyCollectionSchema),
});
export type AppPrivacy = z.output<typeof appPrivacySchema>;

/**
 * Three-state read of an app's privacy posture. `undeclared` is the default for
 * a catalog entry that has never carried a declaration — surfaces must render
 * it as unknown, not as a clean bill of health.
 */
export type AppPrivacyState = 'undeclared' | 'no_collection' | 'collects';

export function appPrivacyState(privacy?: AppPrivacy | null): AppPrivacyState {
  if (!privacy) return 'undeclared';
  return privacy.collects.length === 0 ? 'no_collection' : 'collects';
}

export const APP_CATEGORIES = [
  'network',
  'media',
  'development',
  'automation',
  'social',
  'utilities',
  'photography',
  'security',
  'featured',
  'books',
  'data',
  'music',
  'finance',
  'gaming',
  'ai',
  'agents',
  'mcp',
  'companion-intelligence',
] as const;
export type AppCategory = (typeof APP_CATEGORIES)[number];
export const ARCHITECTURES = ['arm64', 'amd64'] as const;

/**
 * Accelerator requirements published by CI-Marketplace.
 *
 * This is deliberately metadata, not a claim that every host can satisfy the
 * requirement. Lifecycle preflight still validates the effective compose
 * devices; preserving the block here lets Hub surfaces explain the constraint
 * before an install starts instead of silently dropping it during parsing.
 */
export const gpuRequirementsSchema = z
  .object({
    type: z.enum(['cuda', 'rocm', 'oneapi']),
    optional: z.boolean(),
    host_platforms: z.enum(['linux', 'windows']).array().min(1),
    host_devices: z
      .string()
      .regex(/^\/dev\/[A-Za-z0-9._/-]+$/)
      .array()
      .min(1)
      .optional(),
    minimum_vram_gb: z.number().positive().optional(),
    recommended_vram_gb: z.number().positive().optional(),
  })
  .superRefine((requirements, ctx) => {
    if (new Set(requirements.host_platforms).size !== requirements.host_platforms.length) {
      ctx.addIssue({ code: 'custom', path: ['host_platforms'], message: 'host_platforms must not contain duplicates' });
    }
    if (requirements.host_devices && new Set(requirements.host_devices).size !== requirements.host_devices.length) {
      ctx.addIssue({ code: 'custom', path: ['host_devices'], message: 'host_devices must not contain duplicates' });
    }

    if (requirements.recommended_vram_gb !== undefined && requirements.minimum_vram_gb !== undefined) {
      if (requirements.recommended_vram_gb < requirements.minimum_vram_gb) {
        ctx.addIssue({
          code: 'custom',
          path: ['recommended_vram_gb'],
          message: 'recommended_vram_gb must be greater than or equal to minimum_vram_gb',
        });
      }
    }

    if (requirements.type === 'cuda' && requirements.host_devices !== undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['host_devices'],
        message: 'CUDA uses the NVIDIA runtime and must not declare host_devices',
      });
    }

    if (requirements.type !== 'cuda') {
      if (!requirements.host_devices || requirements.host_devices.length === 0) {
        ctx.addIssue({
          code: 'custom',
          path: ['host_devices'],
          message: `${requirements.type} requires at least one host device`,
        });
      }
      if (requirements.host_platforms.length !== 1 || requirements.host_platforms[0] !== 'linux') {
        ctx.addIssue({
          code: 'custom',
          path: ['host_platforms'],
          message: `${requirements.type} is supported on Linux hosts only`,
        });
      }
    }
  });
export type GpuRequirements = z.output<typeof gpuRequirementsSchema>;

export const FIELD_TYPES = ['text', 'password', 'email', 'number', 'fqdn', 'ip', 'fqdnip', 'url', 'app_base_url', 'random', 'boolean'] as const;
export type FieldType = (typeof FIELD_TYPES)[number];

export const RANDOM_ENCODINGS = ['hex', 'base64'] as const;
export type RandomEncoding = (typeof RANDOM_ENCODINGS)[number];

export const formFieldSchema = z
  .object({
    type: z.enum(FIELD_TYPES),
    label: z.string(),
    placeholder: z.string().optional(),
    max: z.number().optional(),
    min: z.number().optional(),
    hint: z.string().optional(),
    options: z.object({ label: z.string(), value: z.string() }).array().optional(),
    required: z.boolean().optional().default(false),
    default: z.union([z.boolean(), z.string(), z.number()]).optional(),
    regex: z.string().optional(),
    pattern_error: z.string().optional(),
    env_variable: appWrittenEnvName(z.string()),
    encoding: z.enum(RANDOM_ENCODINGS).optional(),
    /** The generated field an older version used for this required password. Never a default on install. */
    previous_random: appWrittenEnvName(z.string()).optional(),
    /** When set on `app_base_url`, also write the resolved value to these env vars. */
    alias_env_variables: z.array(appWrittenEnvName(z.string().min(1))).optional(),
    /** When true, append a trailing slash to alias env var values. */
    trailing_slash: z.boolean().optional(),
  })
  .superRefine((field, ctx) => {
    if (INSTALL_CHOICE_NAMES.has(field.env_variable)) {
      ctx.addIssue({
        code: 'custom',
        path: ['env_variable'],
        message: `${field.env_variable} is the operator's own choice at install, so a form field can't have that name`,
      });
    }
    // The Hub takes the host of `APP_BASE_URL` as one of the app's own hosts (`APP_BASE_HOST`), so
    // the URL is the operator's or the Hub's, never a manifest default.
    if (writesAppBaseUrl(field) && hasDefault(field)) {
      ctx.addIssue({
        code: 'custom',
        path: ['default'],
        message: "A field that writes APP_BASE_URL can't have a default: the Hub gives the app its address",
      });
    }
  });

function normalizeReplaces(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const names: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string') continue;
    const name = item.trim();
    if (name) names.push(name);
  }
  return names;
}

/** Accept legacy CIHub field names when parsing app config.json from stores or backups. */
function normalizeAppInfoInput(input: unknown): unknown {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return input;
  const raw = input as Record<string, unknown>;
  return {
    ...raw,
    cihub_app_version:
      typeof raw.cihub_app_version === 'number' ? raw.cihub_app_version : typeof raw.cihub_version === 'number' ? raw.cihub_version : 1,
    min_hub_version:
      typeof raw.min_hub_version === 'string' ? raw.min_hub_version : typeof raw.min_cihub_version === 'string' ? raw.min_cihub_version : undefined,
    // Late-added field: missing, null, or junk must not fail the whole app parse
    // or the store hides the listing. Coerce to [] and keep the app visible.
    replaces: normalizeReplaces(raw.replaces),
  };
}

/**
 * A folder (or file) inside the app's data folder, as a data move names it: relative, forward
 * slashes, no `.`/`..` segments, nothing at or below the Hub's own `app.env`. `.` alone is the app's
 * data folder itself, and only a move's `from` may be that.
 */
const dataMovePathSchema = z
  .string()
  .min(1)
  .refine(
    (value) =>
      value === '.' ||
      (!value.startsWith('/') &&
        !value.includes('\\') &&
        !/^[A-Za-z]:/.test(value) &&
        value.split('/').every((segment) => segment !== '' && segment !== '.' && segment !== '..') &&
        value !== 'app.env' &&
        !value.startsWith('app.env/')),
    'DATA_MOVE_PATH_INVALID',
  );

/**
 * One step of a listing's data layout change, which the Hub carries out on the host before the new
 * version's containers start (`applyAppDataMoves` in the backend). Two kinds:
 *
 * - `to` outside `from`: `from` is renamed to `to` (`data/postgres` → `data/db`).
 * - `to` inside `from`: what `from` holds moves into `to` (`data` → `data/app`), except what holds
 *   the new version's other mounts, which stays where it is. With `from: "."` the Hub's own
 *   `app.env` and `backups` stay too.
 *
 * Each step only moves what is still in its old place, so a step that already ran does nothing. Files
 * already in the new place, from a Hub that updated the app without these steps, are never merged with
 * or overwritten: the app uses one of the two and the other is set aside, which its page says.
 */
export const dataMoveSchema = z
  .object({ from: dataMovePathSchema, to: dataMovePathSchema.refine((value) => value !== '.', 'DATA_MOVE_PATH_INVALID') })
  .refine(({ from, to }) => from !== to && !(from !== '.' && to !== '.' && from.startsWith(`${to}/`)), 'DATA_MOVE_INTO_ITSELF');

export type DataMove = z.output<typeof dataMoveSchema>;

export const appInfoObjectSchema = z.object({
  id: z.string().refine((v) => v.split(':').length === 1),
  urn: zodAppUrn,
  available: z.boolean(),
  deprecated: z.boolean().optional().default(false),
  port: z.number().min(1).max(65535).optional(),
  name: z.string(),
  description: z.string().optional().default(''),
  version: z.string().optional().default('latest'),
  cihub_app_version: z.number().optional().default(1),
  short_desc: z.string(),
  /**
   * Popular proprietary products this app replaces (e.g. Nextcloud →
   * "Google Drive", "Dropbox"). Indexed by store search. Do not stuff these
   * into `short_desc` — that field is human copy, not a synonym list.
   *
   * Missing/null/junk tolerance lives in `normalizeAppInfoInput`, which coerces
   * this to an array before the field is reached — so keep the field strict.
   * Do not add `.nullable()`: it widens the parsed type to `string[] | null`,
   * forcing null checks on a case that cannot occur, and a `.transform()` to
   * undo that would erase `replaces` from the generated OpenAPI/JSON schemas.
   */
  replaces: z.array(z.string().min(1)).optional().default([]),
  author: z.string(),
  source: z.string(),
  website: z.string().optional(),
  force_expose: z.boolean().optional().default(false),
  /**
   * Have the Hub make a Web Push (VAPID) key pair for the app, passed in as `VAPID_PUBLIC_KEY`
   * and `VAPID_PRIVATE_KEY` and kept across updates.
   *
   * Web Push encrypts every payload with ECDH P-256 (RFC 8291), and browsers and push services
   * accept nothing else, so a recording of push traffic will be readable once P-256 falls to a
   * quantum computer. Send no content in a push: send an id and a short-lived token, and have the
   * service worker fetch the text over the app's own HTTPS connection, whose TLS already uses a
   * hybrid post-quantum key exchange (ADR 005, docs/adr/005-post-quantum-identity-keys.md).
   * Companion Memory's reminders do this (decision 5). What an app puts in its pushes is up to
   * the app; the Hub only makes the keys.
   */
  generate_vapid_keys: z.boolean().optional().default(false),
  categories: z.enum(APP_CATEGORIES).array().default(['utilities']),
  url_suffix: z.string().optional(),
  form_fields: z
    .array(formFieldSchema)
    .superRefine((fields, ctx) => {
      for (const [index, field] of fields.entries()) {
        const previous = field.previous_random;
        if (previous === undefined) continue;
        const generated = fields.some((other) => other.type === 'random' && other.env_variable === previous);
        const filledIn = field.default !== undefined && field.default !== '';
        if (field.type !== 'password' || !field.required || filledIn || field.env_variable === previous || !generated) {
          ctx.addIssue({
            code: 'custom',
            path: [index, 'previous_random'],
            message: 'Only a required password without a preset value can name a separate generated field as its previous value',
          });
        }
      }
    })
    .optional()
    .default([]),
  https: z.boolean().optional().default(false),
  exposable: z.boolean().optional().default(true),
  no_gui: z.boolean().optional().default(false),
  supported_architectures: z.enum(ARCHITECTURES).array().default(['amd64', 'arm64']),
  /** Optional accelerator requirements from the Marketplace manifest. */
  gpu_requirements: gpuRequirementsSchema.optional(),
  uid: z.number().optional(),
  gid: z.number().optional(),
  dynamic_config: z.boolean().optional().default(true),
  min_hub_version: z.string().optional(),
  created_at: z
    .number()
    .int()
    .min(0)
    .refine((v) => v < Date.now())
    .optional()
    .default(0),
  updated_at: z
    .number()
    .int()
    .min(0)
    .refine((v) => v < Date.now())
    .optional()
    .default(0),
  force_pull: z.boolean().optional().default(false),
  /** When set, Hub pins all compose services to this Docker platform (e.g. linux/amd64 on Apple Silicon). */
  runtime_platform: z.string().optional(),
  /** Absolute URLs or relative paths to screenshot assets (e.g. metadata/screenshots/…). */
  screenshots: z.array(z.string().min(1)).optional(),
  /** Absolute URL or relative path to a demo/preview video (e.g. metadata/media/…). */
  demo_video: z.string().min(1).optional(),
  /** Discriminator for user workloads that proxy an existing host port (no Docker app). */
  kind: z.enum(['port-expose']).optional(),
  /** Host port the workload listens on when `kind` is `port-expose`. */
  upstreamPort: z.number().min(1).max(65535).optional(),
  agents: agentConfigSchema,
  /** Marketplace MCP server listing block — see marketplaceMcpSchema (#936). */
  mcp: marketplaceMcpSchema.optional(),
  /**
   * Optional privacy declaration — see appPrivacySchema. Optional because most
   * of the catalog is repackaged third-party software nobody has declared for
   * yet; undefined means "undeclared", never "collects nothing".
   */
  privacy: appPrivacySchema.optional(),
  hub_integration: hubIntegrationSchema,
  /**
   * Folder moves a version's new data layout needs, in order (see dataMoveSchema). Kept for good: a
   * Hub that skips a version runs the steps of every version it skipped, and one that already ran a
   * step finds nothing left to move.
   */
  data_moves: z.array(dataMoveSchema).optional().default([]),
});

export const appInfoSchema = z.preprocess(normalizeAppInfoInput, appInfoObjectSchema);

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
/** A name the schema refuses for a form field or alias: one the Hub sets, or no variable name at all. */
const isHubOwnedEnvName = (value: unknown): boolean => typeof value === 'string' && (HUB_OWNED_APP_ENV_VARS.has(value) || !isEnvVariableName(value));
/** How a left-out name is shown in the log: as it is, or quoted when it holds a newline or a space. */
const shownEnvName = (value: unknown): string => (isEnvVariableName(value) ? value : JSON.stringify(value));
const isRefusedIntegrationEnvName = (value: unknown): boolean => typeof value === 'string' && !hubIntegrationMayWrite(value);

/** What {@link withoutHubOwnedEnvNames} left out of a manifest. */
type LeftOut = {
  /** What went, for the log. */
  leftOut: string[];
  /**
   * The default each field that writes `APP_BASE_URL` had, by the field's variable. A value an
   * earlier env build took from it is the manifest's, not the person's (see `parseInstalledAppInfo`).
   */
  baseUrlDefaults: Record<string, string>;
};

/**
 * A manifest without what {@link appInfoSchema} refuses about the values the Hub sets for every app:
 * a form field or alias named for one of {@link HUB_OWNED_APP_ENV_VARS}, a form field named for one of the
 * operator's install choices ({@link INSTALL_CHOICE_NAMES}), a Hub integration that names
 * one or `APP_BASE_URL`, either of them under a name that is no variable name
 * ({@link ENV_VARIABLE_NAME_PATTERN}), and a default on a field that writes `APP_BASE_URL`.
 */
function withoutHubOwnedEnvNames(config: Record<string, unknown>): LeftOut & { config: Record<string, unknown> } {
  const leftOut: string[] = [];
  const baseUrlDefaults: Record<string, string> = {};
  let result = config;

  if (Array.isArray(config.form_fields)) {
    const fields: unknown[] = [];
    for (const field of config.form_fields) {
      if (!isRecord(field)) {
        fields.push(field);
        continue;
      }
      if (isHubOwnedEnvName(field.env_variable) || INSTALL_CHOICE_NAMES.has(String(field.env_variable))) {
        leftOut.push(`form field ${shownEnvName(field.env_variable)}`);
        continue;
      }
      let kept = field;
      const aliases = Array.isArray(field.alias_env_variables) ? field.alias_env_variables : [];
      if (aliases.some(isHubOwnedEnvName)) {
        leftOut.push(...aliases.filter(isHubOwnedEnvName).map((alias) => `alias ${shownEnvName(alias)} of form field ${String(field.env_variable)}`));
        kept = { ...kept, alias_env_variables: aliases.filter((alias) => !isHubOwnedEnvName(alias)) };
      }
      if (writesAppBaseUrl(kept) && hasDefault(kept)) {
        leftOut.push(`the default of form field ${String(field.env_variable)}`);
        baseUrlDefaults[String(field.env_variable)] = String(kept.default);
        const { default: _default, ...withoutDefault } = kept;
        kept = withoutDefault;
      }
      fields.push(kept);
    }
    result = { ...result, form_fields: fields };
  }

  const integration = config.hub_integration;
  if (isRecord(integration)) {
    const kept: Record<string, unknown> = { ...integration };
    if (isRecord(integration.inference)) {
      const entries = Object.entries(integration.inference);
      for (const [key, name] of entries.filter(([, name]) => isRefusedIntegrationEnvName(name))) {
        leftOut.push(`hub_integration.inference.${key} (${shownEnvName(name)})`);
      }
      kept.inference = Object.fromEntries(entries.filter(([, name]) => !isRefusedIntegrationEnvName(name)));
    }
    if (isRecord(integration.inference_provider) && isRefusedIntegrationEnvName(integration.inference_provider.env)) {
      leftOut.push(`hub_integration.inference_provider (${shownEnvName(integration.inference_provider.env)})`);
      delete kept.inference_provider;
    }
    if (isRecord(integration.oidc)) {
      if (isRefusedIntegrationEnvName(integration.oidc.issuer_env)) {
        leftOut.push(`hub_integration.oidc (${shownEnvName(integration.oidc.issuer_env)})`);
        delete kept.oidc;
      } else if (integration.oidc.subject_env !== undefined && isRefusedIntegrationEnvName(integration.oidc.subject_env)) {
        leftOut.push(`hub_integration.oidc.subject_env (${shownEnvName(integration.oidc.subject_env)})`);
        const { subject_env: _subjectEnv, ...oidc } = integration.oidc;
        kept.oidc = oidc;
      }
    }
    // The URL and the key go together: the Hub writes neither without the other.
    if (
      isRecord(integration.memory) &&
      (isRefusedIntegrationEnvName(integration.memory.url_env) || isRefusedIntegrationEnvName(integration.memory.token_env))
    ) {
      const { url_env, token_env, ...memory } = integration.memory;
      leftOut.push(`hub_integration.memory (${[url_env, token_env].filter(isRefusedIntegrationEnvName).map(shownEnvName).join(', ')})`);
      kept.memory = memory;
    }
    result = { ...result, hub_integration: kept };
  }

  return { config: result, leftOut, baseUrlDefaults };
}

/**
 * Parses the manifest copied into an installed app's folder.
 *
 * A store's manifest that names a value the Hub sets for every app is refused
 * (`HUB_OWNED_APP_ENV_VARS`). An installed copy from before that rule is read with those names left
 * out, so the app keeps starting and gets the Hub's values, as the env builder would give it anyway.
 * `leftOut` says what was left out, for the log. `baseUrlDefaults` holds the defaults left out of
 * fields that write `APP_BASE_URL`, by the field's variable: an earlier env build wrote such a default
 * into the app's env, and the env builder drops a value that is still that default.
 */
export function parseInstalledAppInfo(config: Record<string, unknown>): LeftOut & {
  parsed: ReturnType<typeof appInfoSchema.safeParse>;
} {
  const { config: kept, leftOut, baseUrlDefaults } = withoutHubOwnedEnvNames(config);
  return { parsed: appInfoSchema.safeParse(kept), leftOut, baseUrlDefaults };
}

export type AppInfoInput = z.input<typeof appInfoObjectSchema>;
export type AppInfo = z.output<typeof appInfoObjectSchema>;
export type FormField = z.output<typeof formFieldSchema>;

/**
 * What a custom app's note can change in its `config.json`. A key the note leaves out has to stay out of
 * the result or saving the note overwrites the app's value, so no field here may have a default. Reusing
 * `appInfoObjectSchema.shape.x.optional()` for a field that has one brings that default along.
 */
export const frontmatterSchema = z.object({
  name: appInfoObjectSchema.shape.name.optional(),
  short_desc: appInfoObjectSchema.shape.short_desc.optional(),
  description: z.string().optional(),
  source: appInfoObjectSchema.shape.source.optional(),
  website: appInfoObjectSchema.shape.website.optional(),
  author: appInfoObjectSchema.shape.author.optional(),
  categories: z.enum(APP_CATEGORIES).array().optional(),
  version: z.string().optional(),
  port: appInfoObjectSchema.shape.port.optional(),
  supported_architectures: z.enum(ARCHITECTURES).array().optional(),
});
