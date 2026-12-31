/**
 * `/api/pool-access/key` through the HTTP stack: a real Nest app on a real port with the real
 * `PoolAccessController`, `PoolAccessService`, `AuthService`, `AuthRateLimiter`, `ApiKeyService`,
 * `AuthMiddleware`, global pipe and exception filter, and the real inference controllers with the real
 * `InferenceAccessGuard` and the guards of the routes beside it. Tokens are signed with a real key and
 * checked against a JWKS served locally. Only what sits behind them is faked: the tables, Portal's
 * membership answer, the pairing, and the services the controllers hand work to.
 */
import 'reflect-metadata';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  Controller,
  Get,
  type INestApplication,
  type MiddlewareConsumer,
  Module,
  type NestModule,
  Post,
  RequestMethod,
  UseGuards,
} from '@nestjs/common';
import { GUARDS_METADATA, METHOD_METADATA, MODULE_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { APP_FILTER, APP_PIPE } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import type { Response } from 'express';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mock } from 'vitest-mock-extended';
import { MainExceptionFilter } from '@/common/error/exception.filter';
import { ZodValidationPipe } from '@/common/zod-dto';
import { CacheService } from '@/core/cache/cache.service';
import { SessionUserCache } from '@/core/cache/session-user.cache';
import { ConfigurationService } from '@/core/config/configuration.service';
import { EncryptionService } from '@/core/encryption/encryption.service';
import { FilesystemService } from '@/core/filesystem/filesystem.service';
import { LoggerService } from '@/core/logger/logger.service';
import { PasswordService } from '@/core/password/password.service';
import { PortalClientService } from '@/core/portal/portal-client.service';
import { ApiKeyRepository, type ApiKeyRow, type NewApiKeyRow } from '@/modules/api-keys/api-key.repository';
import { ApiKeyService } from '@/modules/api-keys/api-key.service';
import { HubPoolPeerService } from '@/modules/hub-pool/hub-pool-peer.service';
import { HubPoolOllamaCompatController } from '@/modules/hub-pool/hub-pool-ollama-compat.controller';
import { PoolProxyService } from '@/modules/hub-pool/hub-pool-proxy.service';
import { HubPoolController } from '@/modules/hub-pool/hub-pool.controller';
import { InferenceRouterService } from '@/modules/inference/inference-router.service';
import { ModelRegistryService } from '@/modules/inference/model-registry.service';
import { InferenceController } from '@/modules/inference/inference.controller';
import { ManagedAppKeyGuard } from '@/modules/memory-connect/managed-app-key.guard';
import { McpAuthGuard } from '@/modules/mcp/mcp-auth.guard';
import { DeviceRegistrationRepository } from '@/modules/registration/device-registration.repository';
import { RegistrationService } from '@/modules/registration/registration.service';
import { FederatedIdentityRepository } from '@/modules/user/federated-identity.repository';
import { UserRepository } from '@/modules/user/user.repository';
import { AuthMiddleware } from '../auth.middleware';
import { AuthModule } from '../auth.module';
import { ProxyTrustService } from '@/modules/network/proxy-trust.service';
import { AuthRateLimiter } from '../auth-rate-limiter';
import { AuthService } from '../auth.service';
import { BearerOrgMembershipCache } from '../bearer-org-membership.cache';
import { InferenceAccessGuard } from '../inference-access.guard';
import { POOL_ACCESS_ERROR_CODES, PoolAccessErrorDto } from '../dto/pool-access.dto';
import { PoolAccessController } from '../pool-access.controller';
import { PoolAccessService, REFUSAL_STATUS } from '../pool-access.service';
import { resetPortalJwksCacheForTests } from '../portal-token';
import { SessionManager } from '../session.manager';

const PORTAL = 'https://portal.example.test';
const DEVICE_ID = 'device-1';
const AUDIENCE = `urn:ci:device:${DEVICE_ID}`;
const REGISTRATION = { id: 'org-1', slug: 'acme', hubSubdomain: 'studio-acme' };

/** The tables behind the app: users, their Portal links, and API keys. */
const db = {
  users: [] as Array<Record<string, unknown> & { id: number; username: string; accessStatus: string }>,
  links: [] as Array<{ userId: number; issuer: string; subject: string }>,
  keys: [] as ApiKeyRow[],
  nextKeyId: 1,
};
/** Whom Portal lists as members of the Hub's organization, in what role, whether it answers at all, and what it says if told what to say. */
const portalState = { members: new Set<string>(), roles: new Map<string, string>(), down: false, answer: undefined as undefined | (() => unknown) };
let registration: typeof REGISTRATION | undefined = REGISTRATION;
let portalUrl: string | undefined = PORTAL;
let deviceId: string | undefined = DEVICE_ID;

const keyStore = {
  insert: async (row: NewApiKeyRow) => {
    const stored = { ...row, id: db.nextKeyId++, lastUsedAt: null, createdAt: new Date().toISOString() };
    db.keys.push(stored);
    return stored;
  },
  findByHash: async (hash: string) => db.keys.find((key) => key.hashedKey === hash),
  list: async () => db.keys.map((key) => ({ ...key, createdByUsername: null })),
  touchLastUsed: async () => undefined,
  deleteById: async (id: number) => {
    const before = db.keys.length;
    db.keys = db.keys.filter((key) => key.id !== id);
    return before - db.keys.length;
  },
  deleteUnmanagedByCreator: async (userId: number) => {
    const before = db.keys.length;
    db.keys = db.keys.filter((key) => key.managed || key.createdByUserId !== userId);
    return before - db.keys.length;
  },
  deleteUnmanagedOfRevokedCreators: async () => {
    const revoked = new Set(db.users.filter((user) => user.accessStatus === 'revoked').map((user) => user.id));
    const before = db.keys.length;
    db.keys = db.keys.filter((key) => key.managed || key.createdByUserId == null || !revoked.has(key.createdByUserId));
    return before - db.keys.length;
  },
};

const userRepository = mock<UserRepository>();
const federated = mock<FederatedIdentityRepository>();
const portal = mock<PortalClientService>();
const deviceRegistration = mock<DeviceRegistrationRepository>();
const registrationService = mock<RegistrationService>();
const config = mock<ConfigurationService>();
// What the inference controllers hand work to. The routes are real; the engines and peers behind them are not.
const poolProxy = mock<PoolProxyService>();
const poolPeers = mock<HubPoolPeerService>();
const inferenceRouter = mock<InferenceRouterService>();
const modelRegistry = mock<ModelRegistryService>();

function resetWorld() {
  db.users = [{ id: 1, username: 'owner@example.com', operator: true, accessStatus: 'active' }];
  db.links = [];
  db.keys = [];
  db.nextKeyId = 1;
  portalState.members = new Set(['ada', 'bo']);
  portalState.roles = new Map();
  portalState.down = false;
  portalState.answer = undefined;
  registration = REGISTRATION;
  portalUrl = PORTAL;
  deviceId = DEVICE_ID;

  userRepository.getOperators.mockImplementation((async () => db.users) as never);
  userRepository.getUserById.mockImplementation((async (id: number) => db.users.find((user) => user.id === id)) as never);
  userRepository.getUserByUsername.mockImplementation((async (name: string) => db.users.find((user) => user.username === name)) as never);
  userRepository.createUser.mockImplementation((async (data: { username: string }) => {
    const user = { accessStatus: 'active', ...data, id: db.users.length + 1 };
    db.users.push(user);
    return user;
  }) as never);
  userRepository.createFirstOperator.mockImplementation((async (data: { username: string }) => {
    if (db.users.length > 0) {
      return null;
    }
    const user = { accessStatus: 'active', ...data, id: 1 };
    db.users.push(user);
    return user;
  }) as never);
  userRepository.updateUser.mockImplementation((async (id: number, patch: object) => {
    const user = db.users.find((row) => row.id === id);
    return user && Object.assign(user, patch);
  }) as never);
  federated.findByIssuerSubject.mockImplementation((async (issuer: string, subject: string) =>
    db.links.find((link) => link.issuer === issuer && link.subject === subject)) as never);
  federated.findByUserId.mockImplementation((async (userId: number) => db.links.filter((link) => link.userId === userId)) as never);
  federated.create.mockImplementation((async (link: { userId: number; issuer: string; subject: string }) => {
    db.links.push(link);
    return link;
  }) as never);
  portal.whoisApps.mockImplementation((async ({ subject }: { subject: string }) => {
    if (portalState.down) {
      throw new Error('connect ECONNREFUSED');
    }
    if (portalState.answer) {
      return portalState.answer();
    }
    return portalState.members.has(subject)
      ? { status: 200, body: { organizations: [{ organizationId: REGISTRATION.id, user: { role: portalState.roles.get(subject) ?? 'member' } }] } }
      : { status: 403, code: 'GRANT_DENIED' };
  }) as never);
  deviceRegistration.getFirstDeviceRegistration.mockImplementation((async () => registration) as never);
  registrationService.getDeviceRegistrationInfo.mockImplementation((async () => registration) as never);
  registrationService.getDeviceId.mockImplementation((async () => deviceId) as never);
  config.get.mockImplementation(((key: string) => (key === 'ciCloudUrl' ? portalUrl : key === 'jwtSecret' ? 'a-test-secret' : undefined)) as never);
  config.getConfig.mockReturnValue({ ciCloudUrl: PORTAL } as never);
  // The model list reads the context cap and the catalog's context windows (inference.controller.ts v1Models). The real
  // services always return an object and a list.
  config.getInferencePreferences.mockReturnValue({ maxNumCtx: null } as never);
  modelRegistry.getCatalog.mockReturnValue([]);

  poolProxy.proxyRequest.mockImplementation((async ({ path, res }: { path: string; res: Response }) => {
    res.status(200).json({ routedTo: path });
  }) as never);
  poolProxy.proxyLocalOnlyRequest.mockImplementation((async (path: string, _method: string, _body: unknown, res: Response) => {
    res.status(200).json({ servedBy: path });
  }) as never);
  poolPeers.hasConnectedPeers.mockResolvedValue(false);
  inferenceRouter.listModels.mockResolvedValue([{ id: 'qwen3', object: 'model' }] as never);
  inferenceRouter.routeChatCompletion.mockResolvedValue({ stream: false, data: { object: 'chat.completion', choices: [] } } as never);
}

/** Routes outside inference that take an API key of their own: the MCP tools and an app's callbacks to the Hub. */
@Controller()
class OtherKeyRoutes {
  @Post('mcp')
  @UseGuards(McpAuthGuard)
  mcp() {
    return { reached: 'mcp' };
  }

  @Get('apps/:urn/state')
  @UseGuards(ManagedAppKeyGuard)
  appState() {
    return { reached: 'app callback' };
  }
}

const logger = mock<LoggerService>();

@Module({
  controllers: [PoolAccessController, HubPoolController, HubPoolOllamaCompatController, InferenceController, OtherKeyRoutes],
  providers: [
    PoolAccessService,
    AuthService,
    AuthRateLimiter,
    { provide: ProxyTrustService, useValue: mock<ProxyTrustService>() },
    ApiKeyService,
    AuthMiddleware,
    { provide: ApiKeyRepository, useValue: keyStore },
    { provide: UserRepository, useValue: userRepository },
    { provide: FederatedIdentityRepository, useValue: federated },
    { provide: PortalClientService, useValue: portal },
    { provide: DeviceRegistrationRepository, useValue: deviceRegistration },
    { provide: RegistrationService, useValue: registrationService },
    { provide: PoolProxyService, useValue: poolProxy },
    { provide: HubPoolPeerService, useValue: poolPeers },
    { provide: InferenceRouterService, useValue: inferenceRouter },
    { provide: ModelRegistryService, useValue: modelRegistry },
    { provide: ConfigurationService, useValue: config },
    { provide: LoggerService, useValue: logger },
    { provide: SessionManager, useValue: mock<SessionManager>() },
    { provide: SessionUserCache, useValue: new SessionUserCache() },
    { provide: BearerOrgMembershipCache, useValue: mock<BearerOrgMembershipCache>() },
    { provide: CacheService, useValue: mock<CacheService>() },
    { provide: EncryptionService, useValue: mock<EncryptionService>() },
    { provide: FilesystemService, useValue: mock<FilesystemService>() },
    { provide: PasswordService, useValue: mock<PasswordService>() },
    { provide: APP_PIPE, useClass: ZodValidationPipe },
    { provide: APP_FILTER, useValue: new MainExceptionFilter(logger) },
  ],
})
class TestModule implements NestModule {
  configure(consumer: MiddlewareConsumer) {
    consumer.apply(AuthMiddleware).forRoutes('*all');
  }
}

let app: INestApplication;
let jwks: Server;
let base: string;
let signingKey: CryptoKey;
let caller = 0;

const listen = (server: Server) =>
  new Promise<number>((resolve) => server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port)));

beforeAll(async () => {
  const pair = await generateKeyPair('ES256');
  signingKey = pair.privateKey;
  const jwk = { ...(await exportJWK(pair.publicKey)), kid: 'portal-key', alg: 'ES256' };
  jwks = createServer((_req, res) => res.end(JSON.stringify({ keys: [jwk] })));
  vi.stubEnv('PORTAL_OIDC_JWKS_URI', `http://127.0.0.1:${await listen(jwks)}/jwks`);
  vi.stubEnv('PORTAL_OIDC_ISSUER', '');
  resetPortalJwksCacheForTests();

  // The controllers take many services the routes under test never reach; those are filled in with empty mocks.
  const moduleRef = await Test.createTestingModule({ imports: [TestModule] })
    .useMocker(() => mock())
    .compile();
  app = moduleRef.createNestApplication();
  app.setGlobalPrefix('/api');
  // `req.ip` is the X-Forwarded-For address, which is how each test gets a rate-limit budget of its own.
  (app.getHttpAdapter().getInstance() as { set: (key: string, value: unknown) => void }).set('trust proxy', true);
  await app.listen(0, '127.0.0.1');
  base = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}`;
});

afterAll(async () => {
  await app?.close();
  jwks?.close();
  vi.unstubAllEnvs();
  resetPortalJwksCacheForTests();
});

beforeEach(() => {
  vi.clearAllMocks();
  resetWorld();
  caller += 1;
});

interface TokenOptions {
  claims?: Record<string, unknown>;
  /** `null` leaves `aud` out. */
  audience?: string | string[] | null;
  issuer?: string;
  /** `null` leaves `exp` out. */
  expires?: string | number | null;
  key?: CryptoKey | Uint8Array;
  alg?: string;
}

/** A token as Portal mints it for one Hub, for the person `subject`. */
function hubToken(
  subject = 'ada',
  { claims, audience = AUDIENCE, issuer = PORTAL, expires = '10m', key = signingKey, alg = 'ES256' }: TokenOptions = {},
) {
  const jwt = new SignJWT({ azp: 'companion-hub-client', ci_use: 'hub-access', email: `${subject}@example.com`, email_verified: true, ...claims })
    .setProtectedHeader({ alg, kid: 'portal-key' })
    .setSubject(subject)
    .setIssuer(issuer)
    .setIssuedAt();
  if (audience !== null) {
    jwt.setAudience(audience);
  }
  if (expires !== null) {
    jwt.setExpirationTime(expires);
  }
  return jwt.sign(key);
}

async function call(method: string, path: string, { token, body, headers }: { token?: string; body?: unknown; headers?: object } = {}) {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: {
      'x-forwarded-for': `10.1.${Math.floor(caller / 256)}.${caller % 256}`,
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  return { status: response.status, headers: response.headers, body: text ? JSON.parse(text) : undefined };
}

const exchange = (token: string | undefined, clientName: unknown = 'Scan on studio-mac') =>
  call('POST', '/api/pool-access/key', { token, body: { clientName } });
/** `cf-ray` marks the request as come through the tunnel, so only a key gets it in. */
const usePool = (key: string) => call('GET', '/api/inference/pool/api/tags', { token: key, headers: { 'cf-ray': '8f1a-LHR' } });
const useEditorRoute = (key: string) => call('GET', '/api/inference/v1/models', { token: key, headers: { 'cf-ray': '8f1a-LHR' } });

const base64url = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
const inTenMinutes = () => Math.floor(Date.now() / 1000) + 600;
const hubClaims = (subject: string) => ({
  iss: PORTAL,
  sub: subject,
  aud: AUDIENCE,
  azp: 'companion-hub-client',
  ci_use: 'hub-access',
  email: `${subject}@example.com`,
  email_verified: true,
  exp: inTenMinutes(),
});

/** Portal's signature on a token for `ada`, kept under the claims of `bo`. */
async function tamperedToken() {
  const [header, , signature] = (await hubToken('ada')).split('.');
  return `${header}.${base64url(hubClaims('bo'))}.${signature}`;
}

/** The claims of a good token under a header that says there is no signature. */
const unsignedToken = async () => `${base64url({ alg: 'none' })}.${base64url(hubClaims('ada'))}.`;

describe('POST /api/pool-access/key', () => {
  it('gives a member a key for the pool only, and admits them as an operator', async () => {
    const reply = await exchange(await hubToken());

    expect(reply.status).toBe(201);
    expect(reply.headers.get('cache-control')).toBe('no-store');
    expect(reply.body).toEqual({
      apiKey: expect.stringMatching(/^[0-9a-f]{64}$/),
      keyId: 1,
      keyPrefix: reply.body.apiKey.slice(0, 8),
      expiresAt: expect.any(String),
      poolPath: '/api/inference/pool',
      hub: { deviceId: DEVICE_ID, name: 'studio' },
    });
    const days = (Date.parse(reply.body.expiresAt) - Date.now()) / 86_400_000;
    expect(Math.round(days)).toBe(180);
    expect(db.users[1]).toMatchObject({ username: 'ada@example.com', operator: true, accessStatus: 'active', orgRole: 'member' });
    expect(db.links).toEqual([expect.objectContaining({ userId: 2, issuer: PORTAL, subject: 'ada' })]);
    expect(db.keys).toEqual([
      expect.objectContaining({ name: 'Scan on studio-mac', scopes: ['pool'], capability: 'read', createdByUserId: 2, managed: false }),
    ]);

    expect((await usePool(reply.body.apiKey)).status).toBe(200);
    expect((await useEditorRoute(reply.body.apiKey)).status).toBe(401);
  });

  it('stores the expiry it reports, 180 days out, on the key it creates', async () => {
    const { body } = await exchange(await hubToken());

    expect(db.keys[0]?.expiresAt).toBe(body.expiresAt);
    expect(Date.parse(body.expiresAt) - Date.now()).toBeGreaterThan(179.99 * 86_400_000);
    expect(Date.parse(body.expiresAt) - Date.now()).toBeLessThanOrEqual(180 * 86_400_000);
  });

  it('admits a person once: a later exchange reuses their operator and their link', async () => {
    await exchange(await hubToken('ada'));
    await exchange(await hubToken('ada'), 'Scan on the laptop');
    await exchange(await hubToken('ada', { claims: { email: 'Ada.New@Example.com' } }), 'Scan on the desk');

    expect(db.users.map((user) => user.username)).toEqual(['owner@example.com', 'ada.new@example.com']);
    expect(db.links).toHaveLength(1);
    expect(db.keys.map((key) => key.createdByUserId)).toEqual([2, 2, 2]);
  });

  it('names a new operator by the lower-cased address in the token', async () => {
    await exchange(await hubToken('ada', { claims: { email: 'Ada@Example.COM' } }));

    expect(db.users.map((user) => user.username)).toEqual(['owner@example.com', 'ada@example.com']);
  });

  it.each<[string, () => Promise<string | undefined>]>([
    ['no token', async () => undefined],
    ['something that is not a JWT', async () => 'not-a-token'],
    ['a token for another Hub', () => hubToken('ada', { audience: 'urn:ci:device:device-2' })],
    ['a token that also names a client', () => hubToken('ada', { audience: [AUDIENCE, 'companion-hub-client'] })],
    ['a token issued to another client', () => hubToken('ada', { claims: { azp: 'ci-hub' } })],
    ['a token that names this Hub and another', () => hubToken('ada', { audience: [AUDIENCE, 'urn:ci:device:device-2'] })],
    ['a token addressed to the client alone', () => hubToken('ada', { audience: 'companion-hub-client' })],
    ['a token with no audience', () => hubToken('ada', { audience: null })],
    ['a token that spells this Hub differently', () => hubToken('ada', { audience: AUDIENCE.toUpperCase() })],
    ['a token with no authorized party', () => hubToken('ada', { claims: { azp: undefined } })],
    ['a token whose authorized party differs in case', () => hubToken('ada', { claims: { azp: 'Companion-Hub-Client' } })],
    ['a token whose authorized party is padded', () => hubToken('ada', { claims: { azp: ' companion-hub-client' } })],
    ['a token for no use', () => hubToken('ada', { claims: { ci_use: undefined } })],
    ['a token for another use', () => hubToken('ada', { claims: { ci_use: 'device-login' } })],
    ['a token whose use differs in case', () => hubToken('ada', { claims: { ci_use: 'Hub-Access' } })],
    ['a token with no expiry', () => hubToken('ada', { expires: null })],
    ['an expired token', () => hubToken('ada', { expires: Math.floor(Date.now() / 1000) - 60 })],
    ['a token from another issuer', () => hubToken('ada', { issuer: 'https://elsewhere.example.test' })],
    ['a token signed with another key', async () => hubToken('ada', { key: (await generateKeyPair('ES256')).privateKey })],
    ['a token signed with a shared secret', () => hubToken('ada', { alg: 'HS256', key: new TextEncoder().encode('s'.repeat(32)) })],
    ['a token whose claims were changed after signing', tamperedToken],
    ['a token with no signature', unsignedToken],
    ['a token with no email', () => hubToken('ada', { claims: { email: undefined } })],
  ])('refuses %s as invalid_token', async (_label, token) => {
    const reply = await exchange(await token());

    expect(reply.status).toBe(401);
    expect(reply.body).toEqual({ error: { code: 'invalid_token', message: expect.any(String) } });
    expect(reply.headers.get('www-authenticate')).toBe('Bearer realm="ci-hub-pool-access"');
    expect(db.users).toHaveLength(1);
    expect(db.keys).toEqual([]);
  });

  it.each([
    ['an unverified email', () => hubToken('ada', { claims: { email_verified: false } }), 403, 'email_not_verified'],
    ['an email whose verification is not stated', () => hubToken('ada', { claims: { email_verified: undefined } }), 403, 'email_not_verified'],
    ['an email whose verification is null', () => hubToken('ada', { claims: { email_verified: null } }), 403, 'email_not_verified'],
    ['an email whose verification is the text "true"', () => hubToken('ada', { claims: { email_verified: 'true' } }), 403, 'email_not_verified'],
    ['someone outside the organization', () => hubToken('mallory'), 403, 'not_org_member'],
  ])('refuses %s', async (_label, token, status, code) => {
    const reply = await exchange(await token());

    expect(reply.status).toBe(status);
    expect(reply.body.error.code).toBe(code);
    expect(db.users).toHaveLength(1);
    expect(db.keys).toEqual([]);
  });

  it.each([
    ['sends it as another scheme', { authorization: 'Basic YWRhOnNlY3JldA==' }],
    ['sends it as a bare Bearer', { authorization: 'Bearer' }],
    ['leaves the header out', {}],
  ])('refuses a caller who %s as invalid_token', async (_label, headers) => {
    const reply = await call('POST', '/api/pool-access/key', { headers, body: { clientName: 'Scan on studio-mac' } });

    expect(reply.status).toBe(401);
    expect(reply.body.error.code).toBe('invalid_token');
    expect(portal.whoisApps).not.toHaveBeenCalled();
    expect(db.keys).toEqual([]);
  });

  it('refuses a token sent in the body or the query instead of the header', async () => {
    const token = await hubToken();

    const reply = await call('POST', `/api/pool-access/key?access_token=${token}`, {
      body: { clientName: 'Scan on studio-mac', access_token: token },
    });

    expect(reply.status).toBe(401);
    expect(db.keys).toEqual([]);
  });

  it('refuses when Portal cannot say whether the person is a member, even someone admitted before', async () => {
    expect((await exchange(await hubToken())).status).toBe(201);
    portalState.down = true;

    const reply = await exchange(await hubToken(), 'another client');

    expect(reply.status).toBe(503);
    expect(reply.body.error.code).toBe('membership_unavailable');
    expect(db.keys).toHaveLength(1);
  });

  it('refuses a person Portal places in another organization only', async () => {
    portalState.answer = () => ({ status: 200, body: { organizations: [{ organizationId: 'org-2', user: { role: 'owner' } }] } });

    const reply = await exchange(await hubToken());

    expect(reply.status).toBe(403);
    expect(reply.body.error.code).toBe('not_org_member');
    expect(db.users).toHaveLength(1);
    expect(db.keys).toEqual([]);
  });

  it('refuses a person Portal places in no organization', async () => {
    portalState.answer = () => ({ status: 200, body: { organizations: [] } });

    const reply = await exchange(await hubToken());

    expect(reply.status).toBe(403);
    expect(reply.body.error.code).toBe('not_org_member');
    expect(db.keys).toEqual([]);
  });

  // An answer that is not an answer must not read as "not a member" (nobody should chase an invite) or as "member".
  it.each<[string, unknown]>([
    ['a server error', { status: 502 }],
    ['a refusal of this Hub device key', { status: 401 }],
    ['a pairing tie it will not settle', { status: 409, code: 'ORGANIZATION_REQUIRED' }],
    ['a 403 that is not its own refusal', { status: 403 }],
    ['a 200 with no answer in it', { status: 200 }],
    ['nothing, as when it is not configured', null],
  ])('answers membership_unavailable when Portal gives %s', async (_label, answer) => {
    portalState.answer = () => answer;

    const reply = await exchange(await hubToken());

    expect(reply.status).toBe(503);
    expect(reply.body.error.code).toBe('membership_unavailable');
    expect(db.users).toHaveLength(1);
    expect(db.links).toEqual([]);
    expect(db.keys).toEqual([]);
  });

  it('admits nobody new while Portal cannot be reached', async () => {
    portalState.down = true;

    const reply = await exchange(await hubToken('bo'));

    expect(reply.status).toBe(503);
    expect(reply.body.error.code).toBe('membership_unavailable');
    expect(db.users).toHaveLength(1);
    expect(db.links).toEqual([]);
    expect(db.keys).toEqual([]);
  });

  // Membership is the only rule: no role is asked for, and the role Portal names is kept as a sign-in keeps it.
  it.each<[string, string | null]>([
    ['owner', 'owner'],
    ['admin', 'admin'],
    ['member', 'member'],
    ['reader', null],
  ])('gives a key to a member whose role is %s', async (role, stored) => {
    portalState.roles.set('ada', role);

    const reply = await exchange(await hubToken());

    expect(reply.status).toBe(201);
    expect(db.users[1]).toMatchObject({ username: 'ada@example.com', accessStatus: 'active', orgRole: stored });
  });

  it.each([
    ['is paired to no organization', () => (registration = undefined)],
    ['holds a registration with no organization id', () => (registration = { ...REGISTRATION, id: '' })],
    ['has no operator yet, so an exchange never claims it', () => (db.users = [])],
    ['knows no Portal address', () => (portalUrl = undefined)],
    ['has no device id yet', () => (deviceId = undefined)],
  ])('answers hub_not_ready when the Hub %s', async (_label, arrange) => {
    arrange();

    const reply = await exchange(await hubToken());

    expect(reply.status).toBe(409);
    expect(reply.body.error.code).toBe('hub_not_ready');
    expect(userRepository.createUser).not.toHaveBeenCalled();
    expect(userRepository.createFirstOperator).not.toHaveBeenCalled();
    expect(db.keys).toEqual([]);
  });

  // A factory reset empties the users and the pairing, and can finish while Portal is being asked.
  it.each([
    ['first', 0],
    ['second', 1],
  ])('never claims a Hub reset while Portal answers the %s membership question', async (_label, resetAt) => {
    const answer = portal.whoisApps.getMockImplementation() as unknown as (query: unknown) => Promise<unknown>;
    let asked = 0;
    portal.whoisApps.mockImplementation((async (query: unknown) => {
      const whois = await answer(query);
      if (asked++ === resetAt) {
        db.users = [];
        registration = undefined;
      }
      return whois;
    }) as never);

    const reply = await exchange(await hubToken());

    expect(reply.status).toBe(409);
    expect(reply.body.error.code).toBe('hub_not_ready');
    expect(db.users).toEqual([]);
    expect(db.keys).toEqual([]);
  });

  // The Hub's own env-file reader hands quotes and a trailing comment through to `process.env`.
  it.each(['off', 'FALSE', '0', '"off"', 'off   # issue no new keys'])('issues nothing with HUB_ORG_ACCESS set to %s', async (value) => {
    vi.stubEnv('HUB_ORG_ACCESS', value);
    try {
      const reply = await exchange(await hubToken());

      expect(reply.status).toBe(403);
      expect(reply.body.error.code).toBe('org_access_disabled');
      expect(db.keys).toEqual([]);
    } finally {
      vi.stubEnv('HUB_ORG_ACCESS', '');
    }
  });

  it.each([
    undefined,
    null,
    '',
    '   ',
    'x'.repeat(65),
    '📷'.repeat(65),
    'two\nlines',
    'tab\there',
    'bell\u0007',
    'line\u2028break',
    'zero\u200bwidth',
    42,
    true,
    ['Scan'],
    { name: 'Scan' },
  ])('refuses the client name %j', async (clientName) => {
    const reply = await call('POST', '/api/pool-access/key', { token: await hubToken(), body: { clientName } });

    expect(reply.status).toBe(400);
    expect(reply.body.error.code).toBe('invalid_request');
    expect(db.users).toHaveLength(1);
    expect(db.keys).toEqual([]);
  });

  it('says what is wrong with a refused client name', async () => {
    const reply = await call('POST', '/api/pool-access/key', { token: await hubToken(), body: { clientName: 'x'.repeat(65) } });

    expect(reply.status).toBe(400);
    expect(reply.body).toEqual({ error: { code: 'invalid_request', message: '`clientName` must be 1 to 64 printable characters.' } });
  });

  it('takes a client name of 64 characters, counting characters and not UTF-16 units', async () => {
    expect((await exchange(await hubToken(), '📷'.repeat(64))).status).toBe(201);
  });

  it.each(['x', 'y'.repeat(64), 'Scan on Ada’s Mac (studio) – 2'])('takes the client name %j', async (clientName) => {
    const reply = await exchange(await hubToken(), clientName);

    expect(reply.status).toBe(201);
    expect(db.keys).toEqual([expect.objectContaining({ name: clientName })]);
  });

  it('keeps the client name without the spaces around it, so the same client with stray spaces still replaces its key', async () => {
    const first = (await exchange(await hubToken(), 'Scan on studio-mac')).body;

    const second = (await exchange(await hubToken(), '  Scan on studio-mac \t')).body;

    expect(db.keys).toEqual([expect.objectContaining({ id: second.keyId, name: 'Scan on studio-mac' })]);
    expect((await usePool(first.apiKey)).status).toBe(401);
    expect((await usePool(second.apiKey)).status).toBe(200);
  });

  it('treats client names that differ in case as two clients', async () => {
    const first = (await exchange(await hubToken(), 'Scan on studio-mac')).body;
    const second = (await exchange(await hubToken(), 'scan on studio-mac')).body;

    expect((await usePool(first.apiKey)).status).toBe(200);
    expect((await usePool(second.apiKey)).status).toBe(200);
  });

  it('refuses a request with no body as an invalid client name', async () => {
    const reply = await call('POST', '/api/pool-access/key', { token: await hubToken() });

    expect(reply.status).toBe(400);
    expect(reply.body.error.code).toBe('invalid_request');
    expect(db.keys).toEqual([]);
  });

  it('refuses a body that is not JSON, and issues nothing', async () => {
    const response = await fetch(`${base}/api/pool-access/key`, {
      method: 'POST',
      headers: { authorization: `Bearer ${await hubToken()}`, 'content-type': 'application/json', 'x-forwarded-for': '10.99.0.1' },
      body: '{"clientName": ',
    });

    expect(response.status).toBe(400);
    expect(db.users).toHaveLength(1);
    expect(db.keys).toEqual([]);
  });

  it('replaces the key this person made for the same client, and no other key', async () => {
    const first = (await exchange(await hubToken('ada'))).body;
    const otherClient = (await exchange(await hubToken('ada'), 'Scan on the laptop')).body;
    const otherPerson = (await exchange(await hubToken('bo'))).body;
    await keyStore.insert({ ...db.keys[0], scopes: ['inference'], hashedKey: 'an-operator-inference-key' } as NewApiKeyRow);

    const second = (await exchange(await hubToken('ada'))).body;

    expect((await usePool(first.apiKey)).status).toBe(401);
    for (const key of [second, otherClient, otherPerson]) {
      expect((await usePool(key.apiKey)).status).toBe(200);
    }
    expect(db.keys.map((key) => key.hashedKey)).toContain('an-operator-inference-key');
    expect(db.keys).toHaveLength(4);
  });

  it('leaves one key when the same client exchanges twice at once', async () => {
    const service = app.get(PoolAccessService);
    await service.issueKey(await hubToken(), { clientName: 'Scan on studio-mac' });
    const tokens = await Promise.all([hubToken(), hubToken()]);
    // Each read of the table answers late with what it held when asked, as two requests in flight see it.
    const read = keyStore.list;
    const slow = vi.spyOn(keyStore, 'list').mockImplementation(async () => {
      const rows = await read();
      await new Promise((resolve) => setTimeout(resolve, 100));
      return rows;
    });
    try {
      await Promise.all(tokens.map((token) => service.issueKey(token, { clientName: 'Scan on studio-mac' })));
    } finally {
      slow.mockRestore();
    }

    expect(db.keys).toHaveLength(1);
  });

  it('allows ten requests a minute from one address', async () => {
    for (let attempt = 0; attempt < 10; attempt++) {
      expect((await exchange(undefined)).status).toBe(401);
    }

    const reply = await exchange(await hubToken());

    expect(reply.status).toBe(429);
    expect(reply.body.error.code).toBe('rate_limited');
    expect(Number(reply.headers.get('retry-after'))).toBeGreaterThan(0);
    expect(db.keys).toEqual([]);
  });

  it('counts good exchanges as well, asks Portal nothing once the budget is spent, and leaves other addresses their own', async () => {
    for (let attempt = 0; attempt < 10; attempt++) {
      expect((await exchange(await hubToken())).status).toBe(201);
    }
    portal.whoisApps.mockClear();

    const refused = await exchange(await hubToken());
    const elsewhere = await call('POST', '/api/pool-access/key', {
      token: await hubToken('bo'),
      body: { clientName: 'Scan on studio-mac' },
      headers: { 'x-forwarded-for': '10.250.250.250' },
    });

    expect(refused.status).toBe(429);
    expect(refused.body.error.code).toBe('rate_limited');
    expect(portal.whoisApps).toHaveBeenCalledTimes(2);
    expect(elsewhere.status).toBe(201);
    expect(db.keys).toHaveLength(2);
  });

  it('gives the budget back once the minute has passed', async () => {
    for (let attempt = 0; attempt < 10; attempt++) {
      await exchange(undefined);
    }
    expect((await exchange(await hubToken())).status).toBe(429);
    const limiter = app.get(AuthRateLimiter);
    const clock = limiter.now;
    limiter.now = () => clock() + 61_000;
    try {
      expect((await exchange(await hubToken())).status).toBe(201);
    } finally {
      limiter.now = clock;
    }
  });
});

/** What a driver says when it cannot reach Postgres. */
const databaseDown = () => Object.assign(new Error('connect ECONNREFUSED 192.0.2.5:5432'), { code: 'ECONNREFUSED' });

describe('when the Hub cannot reach its database', () => {
  const outage = { error: { code: 'key_store_unavailable', message: expect.any(String) } };

  /** Breaks one step of the exchange, and returns what puts it right. */
  const breaking = (method: 'insert' | 'list', error: Error = databaseDown()) => {
    const spy = vi.spyOn(keyStore, method).mockRejectedValue(error);
    return () => spy.mockRestore();
  };

  it.each<[string, () => () => void]>([
    ['making the key', () => breaking('insert')],
    ["listing the person's earlier keys", () => breaking('list')],
    [
      'a login Postgres refuses',
      () => breaking('insert', Object.assign(new Error('password authentication failed for user "x"'), { code: '28P01' })),
    ],
    [
      'reading the operators',
      () => {
        userRepository.getOperators.mockRejectedValue(databaseDown() as never);
        return () => userRepository.getOperators.mockImplementation((async () => db.users) as never);
      },
    ],
  ])("answers an exchange in the route's shape with a code of its own when %s fails", async (_label, breakStore) => {
    const repair = breakStore();
    try {
      const reply = await exchange(await hubToken());

      expect(reply.status).toBe(503);
      expect(reply.body).toEqual(outage);
      expect(PoolAccessErrorDto.schema.safeParse(reply.body).success).toBe(true);
      expect(reply.headers.get('cache-control')).toBe('no-store');
      expect(JSON.stringify(reply.body)).not.toMatch(/ECONNREFUSED|192\.0\.2\.5|password/);
      expect(db.keys).toEqual([]);
    } finally {
      repair();
    }
  });

  it('lets the same person exchange again once the database is back', async () => {
    const repair = breaking('insert');
    try {
      expect((await exchange(await hubToken())).status).toBe(503);
    } finally {
      repair();
    }

    expect((await exchange(await hubToken())).status).toBe(201);
    expect(db.keys).toHaveLength(1);
  });

  it('answers a delete in the same shape, whether the lookup or the delete fails', async () => {
    const { apiKey } = (await exchange(await hubToken())).body;

    const lookup = vi.spyOn(keyStore, 'findByHash').mockRejectedValue(databaseDown());
    try {
      const reply = await call('DELETE', '/api/pool-access/key', { token: apiKey });
      expect(reply.status).toBe(503);
      expect(reply.body).toEqual(outage);
    } finally {
      lookup.mockRestore();
    }

    const removal = vi.spyOn(keyStore, 'deleteById').mockRejectedValue(databaseDown());
    try {
      const reply = await call('DELETE', '/api/pool-access/key', { token: apiKey });
      expect(reply.status).toBe(503);
      expect(reply.body).toEqual(outage);
    } finally {
      removal.mockRestore();
    }
    expect(db.keys).toHaveLength(1);
  });

  it("leaves any other failure to the Hub's generic answer", async () => {
    const broken = vi.spyOn(keyStore, 'insert').mockRejectedValue(new Error('relation "api_keys" does not exist'));
    try {
      const reply = await exchange(await hubToken());

      expect(reply.status).toBe(500);
      expect(reply.body).toMatchObject({ statusCode: 500, message: 'INTERNAL_SERVER_ERROR' });
      expect(reply.body.error).toBeUndefined();
    } finally {
      broken.mockRestore();
    }
  });
});

describe('the errors of /api/pool-access/key', () => {
  it('lists each code once, with the status the contract gives it', () => {
    expect(Object.keys(REFUSAL_STATUS).sort()).toEqual([...POOL_ACCESS_ERROR_CODES].sort());
    expect(REFUSAL_STATUS).toEqual({
      invalid_request: 400,
      invalid_token: 401,
      org_access_disabled: 403,
      email_not_verified: 403,
      not_org_member: 403,
      hub_not_ready: 409,
      rate_limited: 429,
      membership_unavailable: 503,
      key_store_unavailable: 503,
    });
  });

  it.each<[string, () => Promise<{ status: number; body: { error?: { code: string; message: string } } }>]>([
    ['a bad client name', async () => call('POST', '/api/pool-access/key', { token: await hubToken(), body: { clientName: '' } })],
    ['no token', () => exchange(undefined)],
    [
      'the feature turned off',
      async () => {
        vi.stubEnv('HUB_ORG_ACCESS', 'off');
        try {
          return await exchange(await hubToken());
        } finally {
          vi.stubEnv('HUB_ORG_ACCESS', '');
        }
      },
    ],
    ['an unverified email', async () => exchange(await hubToken('ada', { claims: { email_verified: false } }))],
    ['someone outside the organization', async () => exchange(await hubToken('mallory'))],
    [
      'a Hub that is not paired',
      async () => {
        registration = undefined;
        return exchange(await hubToken());
      },
    ],
    [
      'Portal not answering',
      async () => {
        portalState.down = true;
        return exchange(await hubToken());
      },
    ],
    [
      'the database not answering',
      async () => {
        const broken = vi.spyOn(keyStore, 'insert').mockRejectedValue(databaseDown());
        try {
          return await exchange(await hubToken());
        } finally {
          broken.mockRestore();
        }
      },
    ],
  ])('answers %s as {"error":{"code","message"}} with a code the DTO lists and the status of that code', async (_label, refuse) => {
    const reply = await refuse();

    const parsed = PoolAccessErrorDto.schema.safeParse(reply.body);
    expect(parsed.success).toBe(true);
    expect(reply.status).toBe(REFUSAL_STATUS[reply.body.error?.code as keyof typeof REFUSAL_STATUS]);
    expect(Object.keys(reply.body)).toEqual(['error']);
  });
});

describe('DELETE /api/pool-access/key', () => {
  it('deletes the key presented', async () => {
    const { apiKey } = (await exchange(await hubToken())).body;

    expect((await call('DELETE', '/api/pool-access/key', { token: apiKey })).status).toBe(204);

    expect(db.keys).toEqual([]);
    expect((await usePool(apiKey)).status).toBe(401);
    expect((await call('DELETE', '/api/pool-access/key', { token: apiKey })).status).toBe(401);
  });

  it("deletes only the key presented, not the same person's other keys nor another member's", async () => {
    const studio = (await exchange(await hubToken('ada'))).body;
    const laptop = (await exchange(await hubToken('ada'), 'Scan on the laptop')).body;
    const other = (await exchange(await hubToken('bo'))).body;

    expect((await call('DELETE', '/api/pool-access/key', { token: studio.apiKey })).status).toBe(204);

    expect(db.keys.map((key) => key.id)).toEqual([laptop.keyId, other.keyId]);
    expect((await usePool(laptop.apiKey)).status).toBe(200);
    expect((await usePool(other.apiKey)).status).toBe(200);
  });

  it('deletes nothing for anything but a pool key', async () => {
    const inference = await app.get(ApiKeyService).create('editor', { scopes: ['inference'] });
    const mcp = await app.get(ApiKeyService).create('agent', { scopes: ['mcp'] });
    const reader = await app.get(ApiKeyService).create('monitor', { scopes: ['qa:read'] });

    for (const token of [undefined, 'ollama', 'f'.repeat(64), inference.key, mcp.key, reader.key]) {
      const reply = await call('DELETE', '/api/pool-access/key', { token });
      expect(reply.status).toBe(401);
      expect(reply.body.error.code).toBe('invalid_token');
      expect(reply.headers.get('www-authenticate')).toBe('Bearer realm="ci-hub-pool-access"');
    }
    expect(db.keys).toHaveLength(3);
  });

  it('takes no credential but the Authorization header', async () => {
    const { apiKey } = (await exchange(await hubToken())).body;

    const reply = await call('DELETE', `/api/pool-access/key?api_key=${apiKey}`, { headers: { 'x-api-key': apiKey } });

    expect(reply.status).toBe(401);
    expect(db.keys).toHaveLength(1);
  });
});

describe('leaving the organization', () => {
  const sweep = () => app.get(AuthService).reconcileOperatorMemberships();

  it('takes the pool key with it at the next check-in sweep', async () => {
    const { apiKey } = (await exchange(await hubToken())).body;
    portalState.members.delete('ada');

    await sweep();

    expect(db.users[1]).toMatchObject({ accessStatus: 'revoked' });
    expect(db.keys).toEqual([]);
    expect((await usePool(apiKey)).status).toBe(401);
  });

  it("ends the access of the person who left and nobody else's, and lets them back in once they are added again", async () => {
    const studio = (await exchange(await hubToken('ada'))).body;
    const laptop = (await exchange(await hubToken('ada'), 'Scan on the laptop')).body;
    const bo = (await exchange(await hubToken('bo'))).body;
    // Whatever else they made as an operator goes with them; what the owner made stays.
    const own = await app.get(ApiKeyService).create('ada editor', { scopes: ['inference'], createdByUserId: 2 });
    const owners = await app.get(ApiKeyService).create('owner editor', { scopes: ['inference'], createdByUserId: 1 });
    portalState.members.delete('ada');

    await sweep();

    const operator = (name: string) => db.users.find((user) => user.username === `${name}@example.com`);
    expect(operator('ada')).toMatchObject({ accessStatus: 'revoked' });
    expect(operator('bo')).toMatchObject({ accessStatus: 'active' });
    expect(operator('owner')).toMatchObject({ accessStatus: 'active' });
    expect(db.keys.map((key) => key.id).sort()).toEqual([bo.keyId, owners.id].sort());
    for (const key of [studio.apiKey, laptop.apiKey, own.key]) {
      expect((await usePool(key)).status).toBe(401);
    }
    expect((await usePool(bo.apiKey)).status).toBe(200);
    expect((await usePool(owners.key)).status).toBe(200);

    // A token Portal issued before they left has minutes to live; it opens nothing now.
    const late = await exchange(await hubToken('ada'));
    expect(late.status).toBe(403);
    expect(late.body.error.code).toBe('not_org_member');
    expect(db.keys).toHaveLength(2);

    portalState.members.add('ada');
    const back = await exchange(await hubToken('ada'));

    expect(back.status).toBe(201);
    expect(db.users).toHaveLength(3);
    expect(operator('ada')).toMatchObject({ accessStatus: 'active', operator: true });
    expect((await usePool(back.body.apiKey)).status).toBe(200);
    for (const key of [studio.apiKey, laptop.apiKey, own.key]) {
      expect((await usePool(key)).status).toBe(401);
    }
    expect((await usePool(bo.apiKey)).status).toBe(200);
  });

  it('removes at the next sweep the keys of a person already revoked, when the first delete did not finish', async () => {
    const left = (await exchange(await hubToken('ada'))).body;
    const stays = (await exchange(await hubToken('bo'))).body;
    (db.users.find((user) => user.username === 'ada@example.com') as (typeof db.users)[number]).accessStatus = 'revoked';

    await sweep();

    expect(db.keys.map((key) => key.id)).toEqual([stays.keyId]);
    expect((await usePool(left.apiKey)).status).toBe(401);
    expect((await usePool(stays.apiKey)).status).toBe(200);
  });

  it('leaves everyone alone when Portal cannot be asked', async () => {
    const { apiKey } = (await exchange(await hubToken('ada'))).body;
    portalState.members.delete('ada');
    portalState.down = true;

    await sweep();

    expect(db.users[1]).toMatchObject({ accessStatus: 'active' });
    expect((await usePool(apiKey)).status).toBe(200);
  });
});

describe('turning organization access off', () => {
  const turnOff = () => vi.stubEnv('HUB_ORG_ACCESS', 'off');
  const turnOn = () => vi.stubEnv('HUB_ORG_ACCESS', '');

  it('stops new exchanges and leaves the keys already issued working', async () => {
    const issued = (await exchange(await hubToken('ada'))).body;
    turnOff();
    try {
      const newcomer = await exchange(await hubToken('bo'));
      const replacement = await exchange(await hubToken('ada'));

      for (const reply of [newcomer, replacement]) {
        expect(reply.status).toBe(403);
        expect(reply.body.error.code).toBe('org_access_disabled');
      }
      expect(db.users).toHaveLength(2);
      expect(db.keys.map((key) => key.id)).toEqual([issued.keyId]);
      expect((await usePool(issued.apiKey)).status).toBe(200);
    } finally {
      turnOn();
    }

    expect((await exchange(await hubToken('bo'))).status).toBe(201);
  });

  it('still lets the holder delete their own key', async () => {
    const { apiKey } = (await exchange(await hubToken())).body;
    turnOff();
    try {
      expect((await call('DELETE', '/api/pool-access/key', { token: apiKey })).status).toBe(204);
    } finally {
      turnOn();
    }

    expect(db.keys).toEqual([]);
  });

  it('still ends the access of a member who leaves', async () => {
    const { apiKey } = (await exchange(await hubToken())).body;
    turnOff();
    try {
      portalState.members.delete('ada');

      await app.get(AuthService).reconcileOperatorMemberships();

      expect(db.keys).toEqual([]);
      expect((await usePool(apiKey)).status).toBe(401);
    } finally {
      turnOn();
    }
  });
});

describe("a key's lifetime", () => {
  const DAY = 86_400_000;

  afterEach(() => {
    vi.useRealTimers();
  });

  it('works through its 180th day and is refused after it, on the pool and on its own delete', async () => {
    const { apiKey } = (await exchange(await hubToken())).body;
    const issuedAt = Date.now();
    vi.useFakeTimers({ toFake: ['Date'], now: issuedAt + 179 * DAY });

    expect((await usePool(apiKey)).status).toBe(200);

    vi.setSystemTime(issuedAt + 181 * DAY);
    const refused = await usePool(apiKey);

    expect(refused.status).toBe(401);
    expect(refused.body.error.code).toBe('invalid_api_key');
    expect((await call('DELETE', '/api/pool-access/key', { token: apiKey })).status).toBe(401);
  });

  it('is refused once the stored expiry has passed, whatever the key was issued for', async () => {
    const { apiKey } = (await exchange(await hubToken())).body;
    const stored = db.keys[0] as ApiKeyRow;

    stored.expiresAt = new Date(Date.now() + 60_000).toISOString();
    expect((await usePool(apiKey)).status).toBe(200);

    stored.expiresAt = new Date(Date.now() - 1_000).toISOString();
    expect((await usePool(apiKey)).status).toBe(401);
  });

  it('is replaced, not stacked, when the same client exchanges after the old key ran out', async () => {
    const old = (await exchange(await hubToken())).body;
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 181 * DAY });

    const fresh = await exchange(await hubToken());

    expect(fresh.status).toBe(201);
    expect(db.keys.map((key) => key.id)).toEqual([fresh.body.keyId]);
    expect((await usePool(old.apiKey)).status).toBe(401);
    expect((await usePool(fresh.body.apiKey)).status).toBe(200);
  });
});

/** The routes of a controller that carry the guard, as "METHOD /path" the way a client sends them. */
function guardedRoutes(controller: new (...args: never[]) => unknown, guard: unknown) {
  const prefix = (Reflect.getMetadata(PATH_METADATA, controller) as string).replace(/^\/+|\/+$/g, '');
  return Object.getOwnPropertyNames(controller.prototype).flatMap((name) => {
    const handler = (controller.prototype as unknown as Record<string, unknown>)[name];
    if (typeof handler !== 'function' || !((Reflect.getMetadata(GUARDS_METADATA, handler) ?? []) as unknown[]).includes(guard)) {
      return [];
    }
    const method = RequestMethod[Reflect.getMetadata(METHOD_METADATA, handler) as RequestMethod];
    const paths = [Reflect.getMetadata(PATH_METADATA, handler) as string | string[]].flat();
    return paths.map((path) => `${method} /${['api', prefix, path].filter(Boolean).join('/')}`);
  });
}

type Route = [method: string, path: string, body?: object];

/** Ollama's routes that change which models the Hub has: the proxy answers 403 on them. */
const MANAGEMENT_PATHS = ['pull', 'push', 'create', 'copy', 'delete', 'blobs/:digest'].map((path) => `/api/inference/pool/api/${path}`);

/** What a client of the pool sends: Ollama's own routes and the OpenAI ones, under `/api/inference/pool`. */
const POOL_ROUTES: Route[] = [
  ['GET', '/api/inference/pool/api/tags'],
  ['GET', '/api/inference/pool/api/ps'],
  ['GET', '/api/inference/pool/api/version'],
  ['POST', '/api/inference/pool/api/show', { model: 'qwen3' }],
  ['POST', '/api/inference/pool/api/generate', { model: 'qwen3', prompt: 'hello' }],
  ['POST', '/api/inference/pool/api/chat', { model: 'qwen3', messages: [{ role: 'user', content: 'hello' }] }],
  ['POST', '/api/inference/pool/api/embed', { model: 'qwen3', input: 'hello' }],
  ['POST', '/api/inference/pool/api/embeddings', { model: 'qwen3', prompt: 'hello' }],
  ['GET', '/api/inference/pool/v1/models'],
  ['POST', '/api/inference/pool/v1/chat/completions', { model: 'qwen3', messages: [{ role: 'user', content: 'hello' }] }],
  ['POST', '/api/inference/pool/v1/completions', { model: 'qwen3', prompt: 'hello' }],
  ['POST', '/api/inference/pool/v1/embeddings', { model: 'qwen3', input: 'hello' }],
];

/** Routes beside the pool that a pool key must not reach, grouped by what they are. */
const OTHER_ROUTES: Array<[string, Route[]]> = [
  [
    'peer routes',
    [
      ['POST', '/api/inference/pool/local/v1/chat/completions', { model: 'qwen3', messages: [] }],
      ['POST', '/api/inference/pool/local/v1/completions', { model: 'qwen3', prompt: 'hello' }],
      ['POST', '/api/inference/pool/local/v1/embeddings', { model: 'qwen3', input: 'hello' }],
      ['POST', '/api/inference/pool/local/api/generate', { model: 'qwen3', prompt: 'hello' }],
      ['POST', '/api/inference/pool/local/api/chat', { model: 'qwen3', messages: [] }],
      ['POST', '/api/inference/pool/local/api/embed', { model: 'qwen3', input: 'hello' }],
      ['POST', '/api/inference/pool/local/api/embeddings', { model: 'qwen3', prompt: 'hello' }],
      ['POST', '/api/inference/pool/local/api/show', { model: 'qwen3' }],
      ['GET', '/api/inference/pool/local/v1/models'],
      ['GET', '/api/inference/pool/local/api/tags'],
      ['GET', '/api/inference/pool/capabilities'],
    ],
  ],
  [
    "the editors' and SDKs' OpenAI routes",
    [
      ['GET', '/api/inference/v1/models'],
      ['POST', '/api/inference/v1/chat/completions', { model: 'qwen3', messages: [] }],
      ['POST', '/api/inference/v1/completions', { model: 'qwen3', prompt: 'hello' }],
      ['POST', '/api/inference/v1/embeddings', { model: 'qwen3', input: 'hello' }],
    ],
  ],
  [
    'audio, images and media',
    [
      ['POST', '/api/inference/v1/audio/speech', { model: 'tts', input: 'hello' }],
      ['POST', '/api/inference/v1/audio/transcriptions', {}],
      ['POST', '/api/inference/v1/images/generations', { prompt: 'a cat' }],
      ['POST', '/api/inference/media/acquire', { kind: 'image' }],
      ['POST', '/api/inference/media/release', { kind: 'image' }],
    ],
  ],
  [
    "the Ollama probes at the Hub's root",
    [
      ['GET', '/api/version'],
      ['GET', '/api/tags'],
    ],
  ],
  [
    "the pool's operator and observability routes",
    [
      ['GET', '/api/inference/pool/status'],
      ['GET', '/api/inference/pool/routing-log'],
      ['GET', '/api/inference/pool/settings'],
      ['GET', '/api/inference/pool/peers'],
      ['POST', '/api/inference/pool/peers/pair', {}],
      ['POST', '/api/inference/pool/pairing-pin', {}],
    ],
  ],
  [
    'the inference management and credential routes',
    [
      ['GET', '/api/inference/status'],
      ['GET', '/api/inference/preferences'],
      ['POST', '/api/inference/models/pull', { model: 'qwen3' }],
      ['GET', '/api/inference/apps/some-app/credentials'],
      ['GET', '/api/inference/apps/some-app/credentials.env'],
    ],
  ],
  [
    'the routes that take another kind of key',
    [
      ['POST', '/api/mcp', {}],
      ['GET', '/api/apps/urn:app:some-app/state'],
    ],
  ],
];

const viaTunnel = (key: string, [method, path, body]: Route) => call(method, path, { token: key, body, headers: { 'cf-ray': '8f1a-LHR' } });

describe('what a pool key opens', () => {
  it('lists every route of the pool proxy that takes the inference guard, and no other route does it for this key', () => {
    const managing = MANAGEMENT_PATHS.map((path) => `ALL ${path}`);
    expect(guardedRoutes(HubPoolController, InferenceAccessGuard).sort()).toEqual(
      [...POOL_ROUTES.map(([method, path]) => `${method} ${path}`), ...managing].sort(),
    );

    const elsewhere = [
      ...guardedRoutes(InferenceController, InferenceAccessGuard),
      ...guardedRoutes(HubPoolOllamaCompatController, InferenceAccessGuard),
    ];
    const refused = OTHER_ROUTES.flatMap(([, routes]) => routes.map(([method, path]) => `${method} ${path}`));
    expect(elsewhere.filter((route) => !refused.includes(route))).toEqual([]);
  });

  it.each<Route>([
    ['POST', '/api/inference/pool/api/pull', { model: 'qwen3' }],
    ['POST', '/api/inference/pool/api/push', { model: 'qwen3' }],
    ['POST', '/api/inference/pool/api/create', { model: 'mine', from: 'qwen3' }],
    ['POST', '/api/inference/pool/api/copy', { source: 'qwen3', destination: 'mine' }],
    ['DELETE', '/api/inference/pool/api/delete', { model: 'qwen3' }],
    ['HEAD', '/api/inference/pool/api/blobs/sha256:abc'],
  ])('SECURITY: refuses %s %s, which changes the models on the Hub', async (method, path, body) => {
    const { apiKey } = (await exchange(await hubToken())).body;

    const reply = await viaTunnel(apiKey, [method, path, body]);

    expect(reply.status).toBe(403);
    expect(poolProxy.proxyRequest).not.toHaveBeenCalled();
    expect(poolProxy.proxyLocalOnlyRequest).not.toHaveBeenCalled();
  });

  it.each(POOL_ROUTES)("opens %s %s to a member's key", async (method, path, body) => {
    const { apiKey } = (await exchange(await hubToken())).body;

    const reply = await viaTunnel(apiKey, [method, path, body]);

    expect(reply.status).toBe(200);
    expect(poolProxy.proxyRequest.mock.calls.length + poolProxy.proxyLocalOnlyRequest.mock.calls.length).toBe(1);
  });

  it.each(OTHER_ROUTES.flatMap(([group, routes]) => routes.map((route) => [group, ...route] as [string, ...Route])))(
    'refuses it on %s: %s %s',
    async (_group, method, path, body) => {
      const { apiKey } = (await exchange(await hubToken())).body;

      const reply = await viaTunnel(apiKey, [method, path, body]);

      expect([401, 403]).toContain(reply.status);
      expect(poolProxy.proxyRequest).not.toHaveBeenCalled();
      expect(poolProxy.proxyLocalOnlyRequest).not.toHaveBeenCalled();
      expect(inferenceRouter.listModels).not.toHaveBeenCalled();
      expect(inferenceRouter.routeChatCompletion).not.toHaveBeenCalled();
    },
  );

  it('is not the token it was exchanged for: a Portal token opens nothing on the pool', async () => {
    const reply = await usePool(await hubToken());

    expect(reply.status).toBe(401);
    expect(reply.body.error.code).toBe('invalid_api_key');
  });

  it("answers the way the pool's own clients read a refusal", async () => {
    const reply = await usePool('f'.repeat(64));

    expect(reply.status).toBe(401);
    expect(reply.headers.get('www-authenticate')).toBe('Bearer realm="ci-hub-inference"');
    expect(reply.body).toEqual({ error: { message: expect.any(String), type: 'authentication_error', code: 'invalid_api_key' } });
  });
});

describe('the pool scope beside the inference scope', () => {
  const issueInferenceKey = () => app.get(ApiKeyService).create('editor', { scopes: ['inference'], capability: 'read', createdByUserId: 1 });

  it("leaves an operator's inference key working on its own routes and on the pool", async () => {
    const { key } = await issueInferenceKey();

    const models = await useEditorRoute(key);

    expect(models.status).toBe(200);
    expect(models.body).toEqual({ object: 'list', data: [{ id: 'qwen3', object: 'model' }] });
    expect((await viaTunnel(key, ['POST', '/api/inference/v1/chat/completions', { model: 'qwen3', messages: [] }])).status).toBe(200);
    for (const route of POOL_ROUTES) {
      expect((await viaTunnel(key, route)).status).toBe(200);
    }
  });

  it('opens nothing of the pool-access route to an inference key, and nothing of the inference routes to a pool key', async () => {
    const { key } = await issueInferenceKey();
    const { apiKey } = (await exchange(await hubToken())).body;

    expect((await call('DELETE', '/api/pool-access/key', { token: key })).status).toBe(401);
    expect((await exchange(key)).status).toBe(401);
    expect((await useEditorRoute(apiKey)).status).toBe(401);
    expect(db.keys).toHaveLength(2);
  });

  it("keeps an operator's inference key when a member exchanges, replaces a key or leaves", async () => {
    const { key } = await issueInferenceKey();
    await exchange(await hubToken('ada'));
    await exchange(await hubToken('ada'));
    portalState.members.delete('ada');

    await app.get(AuthService).reconcileOperatorMemberships();

    expect((await useEditorRoute(key)).status).toBe(200);
    expect(db.keys.map((stored) => stored.scopes)).toEqual([['inference']]);
  });

  it('is never what an exchange creates: the key carries the pool scope and no other', async () => {
    const { apiKey } = (await exchange(await hubToken())).body;

    expect(db.keys.map((stored) => stored.scopes)).toEqual([['pool']]);
    expect((await viaTunnel(apiKey, ['POST', '/api/mcp', {}])).status).toBe(401);
    expect((await viaTunnel(apiKey, ['GET', '/api/apps/urn:app:some-app/state'])).status).toBe(401);
  });
});

describe("one member's keys and another's", () => {
  it('stay apart when both use the same client name', async () => {
    const ada = (await exchange(await hubToken('ada'))).body;
    const bo = (await exchange(await hubToken('bo'))).body;
    expect((await usePool(ada.apiKey)).status).toBe(200);

    const adaAgain = (await exchange(await hubToken('ada'))).body;

    expect((await usePool(bo.apiKey)).status).toBe(200);
    expect((await usePool(ada.apiKey)).status).toBe(401);
    expect((await usePool(adaAgain.apiKey)).status).toBe(200);
    expect(db.keys.map((key) => key.createdByUserId).sort()).toEqual([2, 3]);

    expect((await call('DELETE', '/api/pool-access/key', { token: bo.apiKey })).status).toBe(204);
    expect((await usePool(adaAgain.apiKey)).status).toBe(200);
  });
});

describe('AuthModule', () => {
  it('serves the route and provides its service', () => {
    expect(Reflect.getMetadata(MODULE_METADATA.CONTROLLERS, AuthModule)).toContain(PoolAccessController);
    expect(Reflect.getMetadata(MODULE_METADATA.PROVIDERS, AuthModule)).toContain(PoolAccessService);
  });
});
