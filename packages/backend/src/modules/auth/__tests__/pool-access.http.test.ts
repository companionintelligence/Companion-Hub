/**
 * `/api/pool-access/key` through the HTTP stack: a real Nest app on a real port with the real
 * `PoolAccessController`, `PoolAccessService`, `AuthService`, `AuthRateLimiter`, `ApiKeyService`,
 * `AuthMiddleware`, global pipe and exception filter, and the real `InferenceAccessGuard` on a
 * stand-in pool route and editor route. Tokens are signed with a real key and checked against a JWKS
 * served locally. Only what sits behind them is faked: the tables, Portal's membership answer and the
 * pairing.
 */
import 'reflect-metadata';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Controller, Get, type INestApplication, type MiddlewareConsumer, Module, type NestModule, UseGuards } from '@nestjs/common';
import { MODULE_METADATA } from '@nestjs/common/constants';
import { APP_FILTER, APP_PIPE } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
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
import { DeviceRegistrationRepository } from '@/modules/registration/device-registration.repository';
import { RegistrationService } from '@/modules/registration/registration.service';
import { FederatedIdentityRepository } from '@/modules/user/federated-identity.repository';
import { UserRepository } from '@/modules/user/user.repository';
import { AuthMiddleware } from '../auth.middleware';
import { AuthModule } from '../auth.module';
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
/** Whom Portal lists as members of the Hub's organization, and whether it answers at all. */
const portalState = { members: new Set<string>(), down: false };
let registration: typeof REGISTRATION | undefined = REGISTRATION;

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
  deleteUnmanagedOfRevokedCreators: async () => 0,
};

const userRepository = mock<UserRepository>();
const federated = mock<FederatedIdentityRepository>();
const portal = mock<PortalClientService>();
const deviceRegistration = mock<DeviceRegistrationRepository>();
const registrationService = mock<RegistrationService>();
const config = mock<ConfigurationService>();

function resetWorld() {
  db.users = [{ id: 1, username: 'owner@example.com', operator: true, accessStatus: 'active' }];
  db.links = [];
  db.keys = [];
  db.nextKeyId = 1;
  portalState.members = new Set(['ada', 'bo']);
  portalState.down = false;
  registration = REGISTRATION;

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
    return portalState.members.has(subject)
      ? { status: 200, body: { organizations: [{ organizationId: REGISTRATION.id, user: { role: 'member' } }] } }
      : { status: 403, code: 'GRANT_DENIED' };
  }) as never);
  deviceRegistration.getFirstDeviceRegistration.mockImplementation((async () => registration) as never);
  registrationService.getDeviceRegistrationInfo.mockImplementation((async () => registration) as never);
  registrationService.getDeviceId.mockResolvedValue(DEVICE_ID);
  config.get.mockImplementation(((key: string) => (key === 'ciCloudUrl' ? PORTAL : key === 'jwtSecret' ? 'a-test-secret' : undefined)) as never);
  config.getConfig.mockReturnValue({ ciCloudUrl: PORTAL } as never);
}

@Controller('inference/pool')
class PoolRoute {
  @Get('api/tags')
  @UseGuards(InferenceAccessGuard)
  tags() {
    return { models: [] };
  }
}

@Controller('inference')
class EditorRoute {
  @Get('v1/models')
  @UseGuards(InferenceAccessGuard)
  models() {
    return { data: [] };
  }
}

const logger = mock<LoggerService>();

@Module({
  controllers: [PoolAccessController, PoolRoute, EditorRoute],
  providers: [
    PoolAccessService,
    AuthService,
    AuthRateLimiter,
    ApiKeyService,
    AuthMiddleware,
    { provide: ApiKeyRepository, useValue: keyStore },
    { provide: UserRepository, useValue: userRepository },
    { provide: FederatedIdentityRepository, useValue: federated },
    { provide: PortalClientService, useValue: portal },
    { provide: DeviceRegistrationRepository, useValue: deviceRegistration },
    { provide: RegistrationService, useValue: registrationService },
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

  const moduleRef = await Test.createTestingModule({ imports: [TestModule] }).compile();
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
  audience?: string | string[];
  issuer?: string;
  /** `null` leaves `exp` out. */
  expires?: string | number | null;
  key?: CryptoKey;
}

/** A token as Portal mints it for one Hub, for the person `subject`. */
function hubToken(subject = 'ada', { claims, audience = AUDIENCE, issuer = PORTAL, expires = '10m', key = signingKey }: TokenOptions = {}) {
  const jwt = new SignJWT({ azp: 'companion-hub-client', ci_use: 'hub-access', email: `${subject}@example.com`, email_verified: true, ...claims })
    .setProtectedHeader({ alg: 'ES256', kid: 'portal-key' })
    .setSubject(subject)
    .setIssuer(issuer)
    .setAudience(audience)
    .setIssuedAt();
  if (expires !== null) {
    jwt.setExpirationTime(expires);
  }
  return jwt.sign(key);
}

async function call(method: string, path: string, { token, body, headers }: { token?: string; body?: unknown; headers?: object } = {}) {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: {
      'x-forwarded-for': `10.1.0.${caller}`,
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

  it.each<[string, () => Promise<string | undefined>]>([
    ['no token', async () => undefined],
    ['something that is not a JWT', async () => 'not-a-token'],
    ['a token for another Hub', () => hubToken('ada', { audience: 'urn:ci:device:device-2' })],
    ['a token that also names a client', () => hubToken('ada', { audience: [AUDIENCE, 'companion-hub-client'] })],
    ['a token issued to another client', () => hubToken('ada', { claims: { azp: 'ci-hub' } })],
    ['a token for another use', () => hubToken('ada', { claims: { ci_use: undefined } })],
    ['a token with no expiry', () => hubToken('ada', { expires: null })],
    ['an expired token', () => hubToken('ada', { expires: Math.floor(Date.now() / 1000) - 60 })],
    ['a token from another issuer', () => hubToken('ada', { issuer: 'https://elsewhere.example.test' })],
    ['a token signed with another key', async () => hubToken('ada', { key: (await generateKeyPair('ES256')).privateKey })],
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
    ['someone outside the organization', () => hubToken('mallory'), 403, 'not_org_member'],
  ])('refuses %s', async (_label, token, status, code) => {
    const reply = await exchange(await token());

    expect(reply.status).toBe(status);
    expect(reply.body.error.code).toBe(code);
    expect(db.users).toHaveLength(1);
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

  it.each([
    ['is paired to no organization', () => (registration = undefined)],
    ['has no operator yet, so an exchange never claims it', () => (db.users = [])],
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

  it.each([undefined, '', '   ', 'x'.repeat(65), 'two\nlines', 'bell\u0007', 42])('refuses the client name %j', async (clientName) => {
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

  it('deletes nothing for anything but a pool key', async () => {
    const inference = await app.get(ApiKeyService).create('editor', { scopes: ['inference'] });

    for (const token of [undefined, 'ollama', 'f'.repeat(64), inference.key]) {
      const reply = await call('DELETE', '/api/pool-access/key', { token });
      expect(reply.status).toBe(401);
      expect(reply.body.error.code).toBe('invalid_token');
    }
    expect(db.keys).toHaveLength(1);
  });
});

describe('leaving the organization', () => {
  it('takes the pool key with it at the next check-in sweep', async () => {
    const { apiKey } = (await exchange(await hubToken())).body;
    portalState.members.delete('ada');

    await app.get(AuthService).reconcileOperatorMemberships();

    expect(db.users[1]).toMatchObject({ accessStatus: 'revoked' });
    expect(db.keys).toEqual([]);
    expect((await usePool(apiKey)).status).toBe(401);
  });
});

describe('AuthModule', () => {
  it('serves the route and provides its service', () => {
    expect(Reflect.getMetadata(MODULE_METADATA.CONTROLLERS, AuthModule)).toContain(PoolAccessController);
    expect(Reflect.getMetadata(MODULE_METADATA.PROVIDERS, AuthModule)).toContain(PoolAccessService);
  });
});
