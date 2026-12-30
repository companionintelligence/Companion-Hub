import { describe, expect, it } from 'vitest';
import { hostPortStaysOnLoopback, manifestDefaultsEdgeAuthOn, hubIntegrationSchema, publicPathSchema, requiresHubLogin } from '../app-info';
import { appInfoSchema } from '../app-info';

describe('hubIntegrationSchema', () => {
  describe('R-SCH-1: schema fields', () => {
    it('should accept a full hub_integration object', () => {
      const result = hubIntegrationSchema.safeParse({
        mcp_client: true,
        wake_endpoint: '/hooks/hub-wake',
        wake_port: 3000,
        sse_events: false,
      });
      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.data?.mcp_client).toBe(true);
        expect(result.data?.wake_endpoint).toBe('/hooks/hub-wake');
        expect(result.data?.wake_port).toBe(3000);
        expect(result.data?.sse_events).toBe(false);
      }
    });

    it('should default mcp_client to false', () => {
      const result = hubIntegrationSchema.safeParse({});
      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.data?.mcp_client).toBe(false);
      }
    });

    it('should default wake_endpoint to /hooks/hub-wake', () => {
      const result = hubIntegrationSchema.safeParse({ mcp_client: true });
      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.data?.wake_endpoint).toBe('/hooks/hub-wake');
      }
    });

    it('should default sse_events to false', () => {
      const result = hubIntegrationSchema.safeParse({ mcp_client: true });
      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.data?.sse_events).toBe(false);
      }
    });

    it('should accept undefined (field is optional)', () => {
      const result = hubIntegrationSchema.safeParse(undefined);
      expect(result.success).toBe(true);
    });

    it('should allow custom wake_endpoint', () => {
      const result = hubIntegrationSchema.safeParse({
        mcp_client: true,
        wake_endpoint: '/api/wake',
      });
      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.data?.wake_endpoint).toBe('/api/wake');
      }
    });

    it('should allow custom wake_port', () => {
      const result = hubIntegrationSchema.safeParse({
        mcp_client: true,
        wake_port: 8080,
      });
      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.data?.wake_port).toBe(8080);
      }
    });
  });

  describe('R-SCH-3: oidc issuer mapping', () => {
    it('should accept an oidc block with issuer_env and issuer_path', () => {
      const result = hubIntegrationSchema.safeParse({
        oidc: { issuer_env: 'CI_OIDC_ISSUER', issuer_path: '/api/auth' },
      });
      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.data?.oidc?.issuer_env).toBe('CI_OIDC_ISSUER');
        expect(result.data?.oidc?.issuer_path).toBe('/api/auth');
      }
    });

    it('should accept an oidc block with only issuer_env (bare-origin issuer)', () => {
      const result = hubIntegrationSchema.safeParse({
        oidc: { issuer_env: 'OIDC_ISSUER_URL' },
      });
      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.data?.oidc?.issuer_env).toBe('OIDC_ISSUER_URL');
        expect(result.data?.oidc?.issuer_path).toBeUndefined();
      }
    });

    it('accepts a valid optional owner subject env name and rejects unsafe names', () => {
      const valid = hubIntegrationSchema.safeParse({ oidc: { issuer_env: 'PORTAL_OIDC_ISSUER', subject_env: 'PORTAL_OIDC_SUBJECT' } });
      expect(valid.success).toBe(true);
      if (valid.success) expect(valid.data?.oidc?.subject_env).toBe('PORTAL_OIDC_SUBJECT');
      expect(hubIntegrationSchema.safeParse({ oidc: { issuer_env: 'PORTAL_OIDC_ISSUER', subject_env: 'HUB_API_KEY' } }).success).toBe(false);
      expect(hubIntegrationSchema.safeParse({ oidc: { issuer_env: 'PORTAL_OIDC_ISSUER', subject_env: 'SUB\nBAD=1' } }).success).toBe(false);
    });

    it('should reject an oidc block missing issuer_env', () => {
      const result = hubIntegrationSchema.safeParse({ oidc: { issuer_path: '/api/auth' } });
      expect(result.success).toBe(false);
    });

    it('should reject an empty issuer_env', () => {
      const result = hubIntegrationSchema.safeParse({ oidc: { issuer_env: '' } });
      expect(result.success).toBe(false);
    });

    it('should reject a whitespace-only or malformed issuer_env (must be a valid env var name)', () => {
      expect(hubIntegrationSchema.safeParse({ oidc: { issuer_env: '   ' } }).success).toBe(false);
      expect(hubIntegrationSchema.safeParse({ oidc: { issuer_env: 'CI_OIDC_ISSUER ' } }).success).toBe(false);
      expect(hubIntegrationSchema.safeParse({ oidc: { issuer_env: '1_BAD_NAME' } }).success).toBe(false);
    });

    it('should accept a valid lowercase issuer_env', () => {
      const result = hubIntegrationSchema.safeParse({ oidc: { issuer_env: 'ci_oidc_issuer' } });
      expect(result.success).toBe(true);
    });

    it('should reject an issuer_path containing whitespace or a newline (env-injection guard)', () => {
      // The composed issuer is written verbatim into app.env; a newline would inject an extra env line.
      expect(hubIntegrationSchema.safeParse({ oidc: { issuer_env: 'CI_OIDC_ISSUER', issuer_path: 'api/auth\nHUB_API_KEY=evil' } }).success).toBe(
        false,
      );
      expect(hubIntegrationSchema.safeParse({ oidc: { issuer_env: 'CI_OIDC_ISSUER', issuer_path: '/api /auth' } }).success).toBe(false);
    });

    it('should accept an issuer_path without a leading slash', () => {
      const result = hubIntegrationSchema.safeParse({ oidc: { issuer_env: 'CI_OIDC_ISSUER', issuer_path: 'api/auth' } });
      expect(result.success).toBe(true);
    });

    it('should leave oidc undefined when not declared', () => {
      const result = hubIntegrationSchema.safeParse({ mcp_client: true });
      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.data?.oidc).toBeUndefined();
      }
    });
  });

  describe('R-SCH-4: inference env mapping', () => {
    // The mapping is opt-in per variable, so a partial declaration is the normal
    // case — not an edge case. Zod 4 made enum-keyed `z.record` exhaustive, which
    // silently rejected every real manifest and dropped those apps from the store
    // catalog; `z.partialRecord` is what keeps this passing.
    it('should accept a partial mapping declaring only the variables an app consumes', () => {
      const result = hubIntegrationSchema.safeParse({
        inference: {
          llm_base_url: 'LLM_API_BASE',
          llm_api_key: 'LLM_API_KEY',
          chat_model: 'LLM_DEFAULT_CHAT_MODEL',
          embedding_model: 'LLM_DEFAULT_EMBEDDING_MODEL',
        },
      });
      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.data?.inference?.chat_model).toBe('LLM_DEFAULT_CHAT_MODEL');
        expect(result.data?.inference?.vision_model).toBeUndefined();
      }
    });

    it('should accept a single-variable mapping', () => {
      const result = hubIntegrationSchema.safeParse({ inference: { ollama_host: 'OLLAMA_HOST' } });
      expect(result.success).toBe(true);
    });

    it('should accept a mapping declaring every inference variable', () => {
      const result = hubIntegrationSchema.safeParse({
        inference: {
          llm_base_url: 'A',
          llm_api_key: 'B',
          chat_model: 'C',
          embedding_model: 'D',
          vision_model: 'E',
          ollama_host: 'F',
          num_ctx: 'G',
        },
      });
      expect(result.success).toBe(true);
    });

    it('should accept an empty mapping', () => {
      expect(hubIntegrationSchema.safeParse({ inference: {} }).success).toBe(true);
    });

    it('should reject an unknown inference variable name', () => {
      expect(hubIntegrationSchema.safeParse({ inference: { not_a_variable: 'X' } }).success).toBe(false);
    });

    it('should reject an empty env variable name', () => {
      // An empty value would be written to app.env as a nameless key.
      expect(hubIntegrationSchema.safeParse({ inference: { chat_model: '' } }).success).toBe(false);
    });

    it('should leave inference undefined when not declared', () => {
      const result = hubIntegrationSchema.safeParse({ mcp_client: true });
      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.data?.inference).toBeUndefined();
      }
    });

    it('should accept inference_provider for dual-provider apps', () => {
      const result = hubIntegrationSchema.safeParse({
        inference: {
          llm_base_url: 'APP_OPENAI_COMPATIBLE_URL',
          llm_api_key: 'APP_OPENAI_API_KEY',
          ollama_host: 'APP_OLLAMA_BASE_PATH',
        },
        inference_provider: {
          env: 'APP_LLM_PROVIDER',
          ollama: 'ollama',
          openai_compatible: 'generic-openai',
        },
        llm_base_url_strip_v1: true,
      });
      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.data?.inference_provider?.env).toBe('APP_LLM_PROVIDER');
        expect(result.data?.llm_base_url_strip_v1).toBe(true);
      }
    });

    it('should reject inference_provider with an invalid env name', () => {
      expect(
        hubIntegrationSchema.safeParse({
          inference_provider: { env: '1_BAD', ollama: 'ollama', openai_compatible: 'generic-openai' },
        }).success,
      ).toBe(false);
    });
  });

  describe('cloud_ai_keys', () => {
    it('is absent unless a listing asks', () => {
      expect(hubIntegrationSchema.parse({})?.cloud_ai_keys).toBeUndefined();
      expect(hubIntegrationSchema.parse({ cloud_ai_keys: ['openai'] })?.cloud_ai_keys).toEqual(['openai']);
    });

    it('accepts a provider it does not know, so a newer listing still installs', () => {
      expect(hubIntegrationSchema.safeParse({ cloud_ai_keys: ['a-later-provider'] }).success).toBe(true);
      expect(hubIntegrationSchema.safeParse({ cloud_ai_keys: 'openai' }).success).toBe(false);
    });
  });

  describe('manage_models', () => {
    it('is absent unless a listing asks, and only a boolean', () => {
      expect(hubIntegrationSchema.parse({})?.manage_models).toBeUndefined();
      expect(hubIntegrationSchema.parse({ manage_models: true })?.manage_models).toBe(true);
      expect(hubIntegrationSchema.safeParse({ manage_models: 'true' }).success).toBe(false);
    });
  });

  describe('readiness endpoint (CI-Hub#1556)', () => {
    it('should accept the ci-hermes descriptor and keep every field', () => {
      const result = hubIntegrationSchema.safeParse({
        readiness: { service: 'ci-hermes-gateway', port: 8642, path: '/health/detailed', bearer_env: 'APP_SEED' },
      });
      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.data?.readiness).toEqual({ service: 'ci-hermes-gateway', port: 8642, path: '/health/detailed', bearer_env: 'APP_SEED' });
      }
    });

    it('should default path to /health and leave bearer_env undefined (an unauthenticated probe)', () => {
      const result = hubIntegrationSchema.safeParse({ readiness: { service: 'gateway', port: 8080 } });
      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.data?.readiness?.path).toBe('/health');
        expect(result.data?.readiness?.bearer_env).toBeUndefined();
      }
    });

    it('should leave readiness undefined when not declared, so nothing is probed', () => {
      const result = hubIntegrationSchema.safeParse({ mcp_client: true });
      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.data?.readiness).toBeUndefined();
      }
    });

    it('should require service and a valid port', () => {
      expect(hubIntegrationSchema.safeParse({ readiness: { port: 8642 } }).success).toBe(false);
      expect(hubIntegrationSchema.safeParse({ readiness: { service: '', port: 8642 } }).success).toBe(false);
      expect(hubIntegrationSchema.safeParse({ readiness: { service: 'gateway' } }).success).toBe(false);
      expect(hubIntegrationSchema.safeParse({ readiness: { service: 'gateway', port: 0 } }).success).toBe(false);
      expect(hubIntegrationSchema.safeParse({ readiness: { service: 'gateway', port: 65536 } }).success).toBe(false);
      expect(hubIntegrationSchema.safeParse({ readiness: { service: 'gateway', port: 80.5 } }).success).toBe(false);
    });

    it('should reject a service that is a hostname or an authority rather than a compose service name', () => {
      // The bearer is sent to whatever `service` names, so only a shape that can be one of the
      // app's own compose services is allowed; the monitor then checks it against the compose.
      for (const service of ['evil.example.com', 'host.docker.internal', 'ci-memory:8642', 'Gateway', '-gateway', 'gate way', 'a/b', 'gateway.']) {
        expect(hubIntegrationSchema.safeParse({ readiness: { service, port: 8642 } }).success).toBe(false);
      }
      for (const service of ['ci-hermes-gateway', 'gateway', 'db_1', '0api']) {
        expect(hubIntegrationSchema.safeParse({ readiness: { service, port: 8642 } }).success).toBe(true);
      }
    });

    it('should reject a relative path or one containing whitespace (it is interpolated into the probe URL)', () => {
      expect(hubIntegrationSchema.safeParse({ readiness: { service: 'gateway', port: 8642, path: 'health' } }).success).toBe(false);
      expect(hubIntegrationSchema.safeParse({ readiness: { service: 'gateway', port: 8642, path: '/health detailed' } }).success).toBe(false);
      expect(hubIntegrationSchema.safeParse({ readiness: { service: 'gateway', port: 8642, path: '/health\n' } }).success).toBe(false);
    });

    it('should reject a malformed bearer_env (must be a valid env var name)', () => {
      expect(hubIntegrationSchema.safeParse({ readiness: { service: 'gateway', port: 8642, bearer_env: '' } }).success).toBe(false);
      expect(hubIntegrationSchema.safeParse({ readiness: { service: 'gateway', port: 8642, bearer_env: '1_BAD' } }).success).toBe(false);
      expect(hubIntegrationSchema.safeParse({ readiness: { service: 'gateway', port: 8642, bearer_env: 'APP SEED' } }).success).toBe(false);
    });
  });

  describe('R-SCH-2: appInfoSchema integration', () => {
    const minimalAppInfo = {
      id: 'test-app',
      urn: 'test-app:test-store',
      available: true,
      port: 8080,
      name: 'Test',
      short_desc: 'Test app',
      author: 'Test',
      source: 'https://example.com',
      cihub_app_version: 1,
    };

    it('should parse appInfoSchema with hub_integration', () => {
      const result = appInfoSchema.safeParse({
        ...minimalAppInfo,
        hub_integration: {
          mcp_client: true,
          wake_endpoint: '/hooks/hub-wake',
          wake_port: 3000,
        },
      });
      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.data.hub_integration?.mcp_client).toBe(true);
      }
    });

    it('should parse appInfoSchema with hub_integration.oidc', () => {
      const result = appInfoSchema.safeParse({
        ...minimalAppInfo,
        hub_integration: { oidc: { issuer_env: 'CI_OIDC_ISSUER', issuer_path: '/api/auth' } },
      });
      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.data.hub_integration?.oidc?.issuer_env).toBe('CI_OIDC_ISSUER');
        expect(result.data.hub_integration?.oidc?.issuer_path).toBe('/api/auth');
      }
    });

    it('should parse appInfoSchema with a partial hub_integration.inference', () => {
      const result = appInfoSchema.safeParse({
        ...minimalAppInfo,
        hub_integration: { inference: { llm_base_url: 'LLM_API_BASE', chat_model: 'LLM_DEFAULT_CHAT_MODEL' } },
      });
      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.data.hub_integration?.inference?.llm_base_url).toBe('LLM_API_BASE');
        expect(result.data.hub_integration?.inference?.num_ctx).toBeUndefined();
      }
    });

    it('should parse appInfoSchema with hub_integration.readiness', () => {
      const result = appInfoSchema.safeParse({
        ...minimalAppInfo,
        hub_integration: { readiness: { service: 'ci-hermes-gateway', port: 8642, path: '/health/detailed', bearer_env: 'APP_SEED' } },
      });
      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.data.hub_integration?.readiness?.service).toBe('ci-hermes-gateway');
        expect(result.data.hub_integration?.readiness?.bearer_env).toBe('APP_SEED');
      }
    });

    it('should parse legacy cihub_version as cihub_app_version', () => {
      const { cihub_app_version: _, ...legacyAppInfo } = minimalAppInfo;
      const result = appInfoSchema.safeParse({
        ...legacyAppInfo,
        cihub_version: 3,
      });
      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.data.cihub_app_version).toBe(3);
      }
    });

    it('should default cihub_app_version to 1 when omitted', () => {
      const { cihub_app_version: _, ...withoutVersion } = minimalAppInfo;
      const result = appInfoSchema.safeParse(withoutVersion);
      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.data.cihub_app_version).toBe(1);
      }
    });

    it('should parse appInfoSchema without hub_integration', () => {
      const result = appInfoSchema.safeParse(minimalAppInfo);
      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.data.hub_integration).toBeUndefined();
      }
    });
  });

  describe('edge_auth (CI-Engineering#74)', () => {
    const minimalAppInfo = {
      id: 'test-app',
      urn: 'test-app:test-store',
      available: true,
      port: 8080,
      name: 'Test',
      short_desc: 'Test app',
      author: 'Test',
      source: 'https://example.com',
      cihub_app_version: 1,
    };

    it('parses an edge_auth default-on declaration', () => {
      const result = appInfoSchema.safeParse({
        ...minimalAppInfo,
        hub_integration: { edge_auth: { default: true } },
      });
      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.data.hub_integration?.edge_auth?.default).toBe(true);
      }
    });

    it('parses default:false and absence harmlessly (both are no-ops, never install-breaking)', () => {
      expect(appInfoSchema.safeParse({ ...minimalAppInfo, hub_integration: { edge_auth: { default: false } } }).success).toBe(true);
      expect(appInfoSchema.safeParse({ ...minimalAppInfo, hub_integration: { edge_auth: {} } }).success).toBe(true);
    });

    describe('manifestDefaultsEdgeAuthOn', () => {
      it('is true only for an exposable app with an explicit default:true', () => {
        expect(manifestDefaultsEdgeAuthOn({ exposable: true, hub_integration: { edge_auth: { default: true } } })).toBe(true);
      });

      it('is false for non-exposable apps, absent blocks, and default:false', () => {
        expect(manifestDefaultsEdgeAuthOn({ exposable: false, hub_integration: { edge_auth: { default: true } } })).toBe(false);
        expect(manifestDefaultsEdgeAuthOn({ exposable: true })).toBe(false);
        expect(manifestDefaultsEdgeAuthOn({ exposable: true, hub_integration: {} })).toBe(false);
        expect(manifestDefaultsEdgeAuthOn({ exposable: true, hub_integration: { edge_auth: {} } })).toBe(false);
        expect(manifestDefaultsEdgeAuthOn({ exposable: true, hub_integration: { edge_auth: { default: false } } })).toBe(false);
      });
    });

    // One rule for the backend's route builder and the install form's edit dialog. The dialog once
    // fell back to the manifest default alone, so a stored form on an open host port showed OFF while
    // the Hub served it WITH the login, and a save wrote `enableAuth: false` over it.
    describe('requiresHubLogin', () => {
      it('is off only when the operator switched it off', () => {
        expect(requiresHubLogin({ enableAuth: false })).toBe(false);
        expect(requiresHubLogin({ enableAuth: true })).toBe(true);
      });

      // Each of these once decided "no login" for a form that never chose one (the OpenClaw exposure of 2026-09-28).
      it('is on for a form that never decided, whatever the host port or the manifest', () => {
        expect(requiresHubLogin({})).toBe(true);
        expect(requiresHubLogin({ enableAuth: null })).toBe(true);
        expect(requiresHubLogin(undefined)).toBe(true);
        expect(requiresHubLogin(null)).toBe(true);
      });
    });
  });

  describe('hostPortStaysOnLoopback', () => {
    // Parsed through the real schema, so `mcp_client` carries its `default(false)` exactly as an
    // installed manifest does — a hand-built object could omit it and pass for the wrong reason.
    const manifest = {
      id: 'agent-app',
      urn: 'agent-app:ci-marketplace',
      available: true,
      port: 18789,
      name: 'Agent',
      short_desc: 'Agent app',
      author: 'Test',
      source: 'https://example.com',
      cihub_app_version: 1,
    };
    const parsed = (fields: Record<string, unknown>) => appInfoSchema.parse({ ...manifest, ...fields });

    it('keeps an app that asks for edge auth on loopback', () => {
      expect(hostPortStaysOnLoopback(parsed({ exposable: true, hub_integration: { edge_auth: { default: true } } }))).toBe(true);
    });

    it('keeps an MCP client on loopback whether or not it asks for edge auth', () => {
      // CI-OpenClaw and CI-Hermes ship exactly this: exposable, mcp_client, no edge_auth block.
      expect(hostPortStaysOnLoopback(parsed({ exposable: true, hub_integration: { mcp_client: true } }))).toBe(true);
      expect(hostPortStaysOnLoopback(parsed({ exposable: false, hub_integration: { mcp_client: true } }))).toBe(true);
    });

    it('leaves every other app on all interfaces', () => {
      expect(hostPortStaysOnLoopback(parsed({ exposable: true }))).toBe(false);
      expect(hostPortStaysOnLoopback(parsed({ exposable: true, hub_integration: {} }))).toBe(false);
      expect(hostPortStaysOnLoopback(parsed({ exposable: true, hub_integration: { edge_auth: { default: false } } }))).toBe(false);
      // A memory consumer (ci-memory, ci-capture) has its own login and a phone client on the LAN.
      expect(hostPortStaysOnLoopback(parsed({ exposable: true, hub_integration: { memory: { url_env: 'CI_SERVER_URL' } } }))).toBe(false);
    });

    it('ignores edge auth on a non-exposable app, as the toggle it defaults does not exist there', () => {
      expect(hostPortStaysOnLoopback(parsed({ exposable: false, hub_integration: { edge_auth: { default: true } } }))).toBe(false);
    });
  });
});

describe('hubIntegrationSchema links', () => {
  it('reads both directions, with the store and the name to reach the other app by left optional', () => {
    const parsed = hubIntegrationSchema.parse({
      links: {
        connects_to: [
          { app: 'prowlarr', service: 'prowlarr' },
          { app: 'immich', store: 'photos', service: 'server', alias: 'photos' },
        ],
      },
    });

    expect(parsed?.links).toEqual({
      connects_to: [
        { app: 'prowlarr', service: 'prowlarr' },
        { app: 'immich', store: 'photos', service: 'server', alias: 'photos' },
      ],
      accepts_from: [],
    });
  });

  // A link only reaches the declaring app's own containers, but the name it gives the other app must not
  // stand in for the Hub's own services there, nor be a hostname that means something elsewhere.
  it.each([
    ['an alias that names the Hub', { app: 'x', service: 'web', alias: 'ci-hub' }],
    ['an alias that names Companion Memory', { app: 'x', service: 'web', alias: 'ci-memory' }],
    ['an alias that is a hostname', { app: 'x', service: 'web', alias: 'evil.example.com' }],
    ['a service that is a hostname', { app: 'x', service: 'host.docker.internal' }],
    ['an app id with a colon', { app: 'x:y', service: 'web' }],
    ['an app id that is a path', { app: '../x', service: 'web' }],
  ])('refuses %s', (_case, entry) => {
    expect(hubIntegrationSchema.safeParse({ links: { connects_to: [entry] } }).success).toBe(false);
  });
});

describe('publicPathSchema', () => {
  it.each(['/hook', '/api/v1/events', '/api/v1/events/', '/.well-known/acme', '/a_b~c-d.e'])('takes %s', (path) => {
    expect(publicPathSchema.safeParse(path).success).toBe(true);
  });

  // Each is written into a Traefik rule as PathPrefix(`...`): a backtick or a space could end the quoting.
  it.each([
    '/',
    '',
    'hook',
    '/hook`) || Host(`evil',
    '/a b',
    '/a/../admin',
    '/a/./b',
    '//double',
    '/%2e%2e/admin',
    '/a?b',
    '/a#b',
    `/${'a'.repeat(200)}`,
  ])('refuses %j', (path) => {
    expect(publicPathSchema.safeParse(path).success).toBe(false);
  });

  it('lets a listing suggest paths, and refuses a suggestion the operator could not save', () => {
    expect(hubIntegrationSchema.parse({ edge_auth: { suggested_public_paths: ['/webhook'] } })?.edge_auth?.suggested_public_paths).toEqual([
      '/webhook',
    ]);
    expect(hubIntegrationSchema.safeParse({ edge_auth: { suggested_public_paths: ['/'] } }).success).toBe(false);
  });
});
