import crypto, { createHmac } from 'node:crypto';
import { CacheService } from '@/core/cache/cache.service';
import { SessionUserCache } from '@/core/cache/session-user.cache';
import { ConfigurationService } from '@/core/config/configuration.service';
import { LoggerService } from '@/core/logger/logger.service';
import { FederatedIdentityRepository } from '@/modules/user/federated-identity.repository';
import { UserRepository } from '@/modules/user/user.repository';
import { RegistrationService } from '@/modules/registration/registration.service';
import { DeviceRegistrationRepository } from '@/modules/registration/device-registration.repository';
import { ForbiddenException, HttpStatus, UnauthorizedException, type INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import type { AppUrn } from '@ci-hub/common/types';
import type { Request, Response } from 'express';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mock, type MockProxy } from 'vitest-mock-extended';
import { TranslatableError } from '@/common/error/translatable-error';
import { AuthController } from '../auth.controller';
import { ProxyTrustService } from '@/modules/network/proxy-trust.service';
import { AuthRateLimiter } from '../auth-rate-limiter';
import type { MarketplaceWhoIsService } from '@/core/portal/marketplace-whois.service';
import { ForwardAuthIdentityResolver } from '../forward-auth-identity.resolver';
import { ForwardAuthSecretResolver } from '../forward-auth-secret.resolver';
import { MemoryApiKeyCheck } from '../memory-api-key.check';
import { AppViewGate } from '../app-view-gate';
import { AppStartingPageService } from '@/modules/apps/app-starting-page.service';
import { BearerOrgMembershipCache } from '../bearer-org-membership.cache';
import { AuthService } from '../auth.service';
import { HUB_FAVICON_PATH, HUB_FAVICON_PNG } from '../hub-favicon';
import {
  desktopSignInWaitProof,
  exchangePortalAuthorizationCode,
  fetchPortalSessionEmail,
  fetchPortalUserinfo,
  portalBindingCookie,
  portalBindingCookieName,
} from '../portal-sso';
import { type PortalIdTokenClaims, verifyPortalIdToken } from '../portal-token';
import { SessionManager } from '../session.manager';
import { signForwardAuthAssertion, signForwardAuthRole, signForwardAuthUser, signForwardAuthUserId } from '../utils/forward-auth-signing';
import { tailscaleServicesStore } from '@/modules/tailscale/tailscale-services.store';

vi.mock('../portal-sso', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../portal-sso')>();
  return {
    ...actual,
    exchangePortalAuthorizationCode: vi.fn(),
    fetchPortalSessionEmail: vi.fn(),
    fetchPortalUserinfo: vi.fn(),
    probePortalReachable: vi.fn().mockResolvedValue(true),
  };
});

/**
 * The config mocks in this file answer only the keys each test needs, so `jwtSecret` is usually
 * unset; the controller signs session tokens with this fixed secret instead (`TEST_JWT_SECRET`).
 */
const { TEST_JWT_SECRET } = vi.hoisted(() => ({ TEST_JWT_SECRET: 'auth-controller-test-secret' }));
vi.mock('../session-token', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../session-token')>();
  return {
    ...actual,
    // `String`: a `createSession` mock left unset resolves undefined, which the real signer rejects.
    mintSessionToken: (sessionId: unknown, secret: unknown) =>
      actual.mintSessionToken(String(sessionId), typeof secret === 'string' && secret ? secret : TEST_JWT_SECRET),
  };
});
const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
/**
 * A redirect that lands a sign-in on `url` with the session token in its fragment, the way the Hub
 * page takes it, beside the hand-off value (`nonce` when the test knows it) the page checks.
 */
const signedInAt = (url: string, nonce?: string) =>
  expect.stringMatching(new RegExp(`^${escapeRegExp(url)}#ci_hub_session=[^&#]+&ci_hub_nonce=${nonce ? escapeRegExp(nonce) : '[^&#]+'}$`));
/** The fragment a token redirect hands `token` over with. */
const fragmentFor = (token: string, nonce: string) => `#ci_hub_session=${encodeURIComponent(token)}&ci_hub_nonce=${encodeURIComponent(nonce)}`;
/**
 * The value of the one cookie a token redirect sets, the hand-off cookie (`sessionHandoffCookie`):
 * readable by the page, Lax, for the whole Hub. No other cookie, the session above all.
 */
function handoffNonce(res: Response): string {
  const calls = vi.mocked(res.cookie).mock.calls;
  expect(calls.map(([name]) => name)).toEqual([expect.stringMatching(/^(__Host-)?ci-hub-handoff$/)]);
  expect(calls[0]?.[2]).toMatchObject({ httpOnly: false, sameSite: 'lax', path: '/' });
  return calls[0]?.[1] as string;
}
/** The token the controller hands out for `sessionId` in this file. */
const tokenFor = (sessionId: string) =>
  `${sessionId}.${createHmac('sha256', createHmac('sha256', TEST_JWT_SECRET).update('ci-hub/session-token/v1').digest()).update(sessionId).digest('base64url')}`;

vi.mock('../portal-token', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../portal-token')>();
  return {
    ...actual,
    verifyPortalIdToken: vi.fn(),
  };
});

const STABLE_ISSUER = 'urn:ci-hub:6f1c2a4e-2f3b-4c5d-8e9f-0a1b2c3d4e5f';
const PUBLIC_ID = '0192a3b4-c5d6-7e8f-9a0b-1c2d3e4f5a6b';

describe('AuthController', () => {
  let authController: AuthController;
  let authService: MockProxy<AuthService>;
  let logger: MockProxy<LoggerService>;
  let config: MockProxy<ConfigurationService>;
  let forwardAuthSecrets: MockProxy<ForwardAuthSecretResolver>;
  let cache: MockProxy<CacheService>;
  let userRepository: MockProxy<UserRepository>;
  let federatedIdentities: MockProxy<FederatedIdentityRepository>;
  let sessionManager: MockProxy<SessionManager>;
  let deviceRegistration: MockProxy<DeviceRegistrationRepository>;
  let forwardAuthIdentities: MockProxy<ForwardAuthIdentityResolver>;
  let memoryApiKeys: MockProxy<MemoryApiKeyCheck>;
  let registration: MockProxy<RegistrationService>;
  let appViewGate: MockProxy<AppViewGate>;
  let appPages: MockProxy<AppStartingPageService>;

  beforeEach(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [AuthController],
      providers: [
        { provide: AuthService, useValue: mock<AuthService>() },
        { provide: ForwardAuthSecretResolver, useValue: mock<ForwardAuthSecretResolver>() },
        { provide: LoggerService, useValue: mock<LoggerService>() },
        { provide: ConfigurationService, useValue: mock<ConfigurationService>() },
        { provide: CacheService, useValue: mock<CacheService>() },
        { provide: UserRepository, useValue: mock<UserRepository>() },
        { provide: FederatedIdentityRepository, useValue: mock<FederatedIdentityRepository>() },
        { provide: SessionManager, useValue: mock<SessionManager>() },
        { provide: RegistrationService, useValue: mock<RegistrationService>() },
        { provide: DeviceRegistrationRepository, useValue: mock<DeviceRegistrationRepository>() },
        // Unset by default: forward auth then signs the username alone, as before stable ids.
        { provide: ForwardAuthIdentityResolver, useValue: mock<ForwardAuthIdentityResolver>() },
        // Memory's answer about an API key; tests that care set what Memory would answer.
        { provide: MemoryApiKeyCheck, useValue: mock<MemoryApiKeyCheck>() },
        { provide: AppViewGate, useValue: mock<AppViewGate>() },
        { provide: AppStartingPageService, useValue: mock<AppStartingPageService>() },
        // Real instance, not a mock: its TTL/coalescing behaviour is what the caching tests assert.
        BearerOrgMembershipCache,
        SessionUserCache,
        // Real instance: the limits are what the rate-limit tests assert.
        AuthRateLimiter,
        { provide: ProxyTrustService, useValue: mock<ProxyTrustService>() },
      ],
    }).compile();

    authController = moduleRef.get(AuthController);
    authService = moduleRef.get(AuthService);
    forwardAuthSecrets = moduleRef.get(ForwardAuthSecretResolver);
    logger = moduleRef.get(LoggerService);
    config = moduleRef.get(ConfigurationService);
    cache = moduleRef.get(CacheService);
    userRepository = moduleRef.get(UserRepository);
    federatedIdentities = moduleRef.get(FederatedIdentityRepository);
    sessionManager = moduleRef.get(SessionManager);
    deviceRegistration = moduleRef.get(DeviceRegistrationRepository);
    registration = moduleRef.get(RegistrationService);
    forwardAuthIdentities = moduleRef.get(ForwardAuthIdentityResolver);
    memoryApiKeys = moduleRef.get(MemoryApiKeyCheck);
    appViewGate = moduleRef.get(AppViewGate);
    appViewGate.mayOpen.mockResolvedValue(true);
    appPages = moduleRef.get(AppStartingPageService);
    memoryApiKeys.check.mockResolvedValue('valid');
    cache.getByPrefix.mockReturnValue([]);
    // This Hub's appliance id, which a Portal token addressed to it names as urn:ci:device:hub-device.
    registration.getDeviceId.mockResolvedValue('hub-device');
  });

  it('should be defined', () => {
    expect(authController).toBeDefined();
  });

  describe('official glasses bridge forward auth', () => {
    const host = 'ci-glasses-bridge-core2-team.ci.computer';
    const lookalikeHost = 'bridge-copy-core2-team.ci.computer';
    const request = (targetHost = host, headers: Record<string, string> = {}) =>
      ({
        user: undefined,
        headers: {
          'x-forwarded-host': targetHost,
          'x-forwarded-uri': '/v1/chat/completions',
          'x-forwarded-proto': 'https',
          ...headers,
        },
      }) as unknown as Request;
    const response = () =>
      ({ status: vi.fn().mockReturnThis(), send: vi.fn(), setHeader: vi.fn(), redirect: vi.fn(), clearCookie: vi.fn() }) as unknown as Response;

    beforeEach(() => {
      vi.mocked(verifyPortalIdToken).mockClear();
      config.get.mockImplementation((key: string) => (key === 'ciCloudUrl' ? 'https://hub.ci.computer' : (undefined as never)));
      forwardAuthSecrets.resolveAppUrnForHost.mockImplementation(
        async (targetHost) => (targetHost === host ? 'ci-glasses-bridge:ci-marketplace' : 'ci-glasses-bridge:third-party') as never,
      );
      forwardAuthSecrets.resolveForHost.mockResolvedValue({
        secret: 'bridge-secret',
        appUrn: 'ci-glasses-bridge:ci-marketplace' as never,
        source: 'app-env',
      });
      vi.mocked(verifyPortalIdToken).mockResolvedValue({
        sub: 'owner-sub',
        email: 'owner@example.com',
        emailVerified: true,
        name: 'Owner',
        audiences: ['ci-even'],
        client: 'ci-even',
        clientId: 'ci-even',
        expiresAt: Math.floor(Date.now() / 1000) + 3600,
      });
      authService.resolvePairedOrgMembershipDetail.mockResolvedValue({ membership: 'member', role: 'owner' });
      userRepository.getOperators.mockResolvedValue([{ id: 7, accessStatus: 'active', orgRole: 'owner' }] as never);
      federatedIdentities.findByUserId.mockResolvedValue([{ issuer: 'https://hub.ci.computer/api/auth', subject: 'owner-sub' }] as never);
    });

    it('passes only the official bridge CORS preflight, without identity headers', async () => {
      const preflight = { 'x-forwarded-method': 'OPTIONS', origin: 'https://g2.example.test', 'access-control-request-method': 'POST' };
      const allowed = response();
      await authController.traefik(request(host, preflight), allowed);
      expect(allowed.status).toHaveBeenCalledWith(200);
      expect(allowed.setHeader).not.toHaveBeenCalled();
      const copycat = response();
      await authController.traefik(request(lookalikeHost, preflight), copycat);
      expect(copycat.status).not.toHaveBeenCalledWith(200);
    });

    it('checks the paired Portal and local owner on each ci-even bearer request', async () => {
      const req = request(host, { authorization: 'Bearer owner.token' });
      for (let i = 0; i < 2; i++) {
        const res = response();
        await authController.traefik(req, res);
        expect(res.status).toHaveBeenCalledWith(200);
      }
      expect(authService.resolvePairedOrgMembershipDetail).toHaveBeenCalledTimes(2);
      expect(userRepository.getOperators).toHaveBeenCalledTimes(2);
      expect(federatedIdentities.findByUserId).toHaveBeenCalledTimes(2);
      expect(authService.resolvePairedOrgMembership).not.toHaveBeenCalled();
    });

    it.each([
      ['Portal demotion', { membership: 'member', role: 'member' }],
      ['unpair', { membership: 'not-member', role: null }],
      ['Portal outage', { membership: 'unknown', role: null }],
    ])('fails closed after %s without a cached grant', async (_label, detail) => {
      authService.resolvePairedOrgMembershipDetail.mockResolvedValue(detail as never);
      const res = response();
      await authController.traefik(request(host, { authorization: 'Bearer owner.token' }), res);
      expect(res.status).toHaveBeenCalledWith(403);
      expect(res.setHeader).not.toHaveBeenCalled();
    });

    it('fails closed after local revocation or identity unlink', async () => {
      userRepository.getOperators.mockResolvedValue([{ id: 7, accessStatus: 'revoked', orgRole: 'owner' }] as never);
      const revoked = response();
      await authController.traefik(request(host, { authorization: 'Bearer owner.token' }), revoked);
      expect(revoked.status).toHaveBeenCalledWith(403);
      userRepository.getOperators.mockResolvedValue([{ id: 7, accessStatus: 'active', orgRole: 'member' }] as never);
      const demoted = response();
      await authController.traefik(request(host, { authorization: 'Bearer owner.token' }), demoted);
      expect(demoted.status).toHaveBeenCalledWith(403);
      federatedIdentities.findByUserId.mockResolvedValue([]);
      userRepository.getOperators.mockResolvedValue([{ id: 7, accessStatus: 'active', orgRole: 'owner' }] as never);
      const unlinked = response();
      await authController.traefik(request(host, { authorization: 'Bearer owner.token' }), unlinked);
      expect(unlinked.status).toHaveBeenCalledWith(403);
    });

    it.each([
      ['missing expiration', { expiresAt: undefined }],
      ['expired', { expiresAt: 1 }],
      ['another audience', { audiences: ['ci-even', 'ci-hub'] }],
      ['another client', { client: 'ci-hub' }],
      ['missing client_id', { clientId: undefined }],
      ['another client_id', { clientId: 'ci-hub' }],
      ['another azp', { authorizedParty: 'ci-hub' }],
    ])('refuses a bridge bearer with %s', async (_label, overrides) => {
      vi.mocked(verifyPortalIdToken).mockResolvedValue({
        sub: 'owner-sub',
        email: 'owner@example.com',
        emailVerified: true,
        name: 'Owner',
        audiences: ['ci-even'],
        client: 'ci-even',
        clientId: 'ci-even',
        expiresAt: Math.floor(Date.now() / 1000) + 3600,
        ...overrides,
      });
      const res = response();
      await authController.traefik(request(host, { authorization: 'Bearer owner.token' }), res);
      expect(res.status).toHaveBeenCalledWith(403);
      expect(authService.resolvePairedOrgMembershipDetail).not.toHaveBeenCalled();
    });

    it('does not give a lookalike the special owner route', async () => {
      authService.resolvePairedOrgMembership.mockResolvedValue('not-member');
      const res = response();
      await authController.traefik(request(lookalikeHost, { authorization: 'Bearer owner.token' }), res);
      expect(res.status).toHaveBeenCalledWith(403);
      expect(authService.resolvePairedOrgMembershipDetail).not.toHaveBeenCalled();
    });

    it('does not let a Hub browser cookie bypass the owner bearer check', async () => {
      const cookieOnly = response();
      await authController.traefik({ ...request(host), user: { id: 7, username: 'owner' } } as unknown as Request, cookieOnly);
      expect(cookieOnly.status).toHaveBeenCalledWith(401);
      const demoted = response();
      authService.resolvePairedOrgMembershipDetail.mockResolvedValue({ membership: 'member', role: 'member' });
      await authController.traefik(
        { ...request(host, { authorization: 'Bearer owner.token' }), user: { id: 7, username: 'owner' } } as unknown as Request,
        demoted,
      );
      expect(demoted.status).toHaveBeenCalledWith(403);
    });

    it('uses the trusted route marker when the host map is cold, without downgrading to membership', async () => {
      forwardAuthSecrets.resolveAppUrnForHost.mockResolvedValue(null);
      const req = request(host, { authorization: 'Bearer owner.token' });
      const allowed = response();
      await authController.traefikGlassesBridge(req, allowed);
      expect(allowed.status).toHaveBeenCalledWith(200);
      expect(allowed.setHeader).not.toHaveBeenCalled();
      expect(forwardAuthSecrets.resolveForHost).not.toHaveBeenCalled();
      expect(verifyPortalIdToken).toHaveBeenCalledWith('owner.token', {
        publicCiCloudUrl: 'https://hub.ci.computer',
        issuer: 'https://hub.ci.computer',
        audiences: ['ci-even'],
      });
      authService.resolvePairedOrgMembershipDetail.mockResolvedValue({ membership: 'member', role: 'member' });
      const demoted = response();
      await authController.traefikGlassesBridge(req, demoted);
      expect(demoted.status).toHaveBeenCalledWith(403);
      expect(authService.resolvePairedOrgMembership).not.toHaveBeenCalled();
    });

    it.each([
      ['Memory public path', { 'x-forwarded-uri': '/api/health' }],
      ['Memory API key', { 'x-forwarded-uri': '/api/graphql', 'x-api-key': 'mem_live_example' }],
    ])('does not inherit %s after the dedicated bridge marker saw a cold host map', async (_label, headers) => {
      forwardAuthSecrets.resolveAppUrnForHost.mockReset();
      forwardAuthSecrets.resolveAppUrnForHost.mockResolvedValueOnce(null).mockResolvedValue('ci-memory:ci-marketplace' as never);
      const res = response();
      await authController.traefikGlassesBridge(request(host, headers), res);
      expect(res.status).toHaveBeenCalledWith(401);
      expect(res.setHeader).not.toHaveBeenCalled();
      expect(forwardAuthSecrets.resolveAppUrnForHost).toHaveBeenCalledTimes(1);
      expect(memoryApiKeys.check).not.toHaveBeenCalled();
    });

    it('does not dispatch an Atlas token to Memory after the dedicated bridge marker saw a cold host map', async () => {
      forwardAuthSecrets.resolveAppUrnForHost.mockReset();
      forwardAuthSecrets.resolveAppUrnForHost.mockResolvedValueOnce(null).mockResolvedValue('ci-memory:ci-marketplace' as never);
      vi.mocked(verifyPortalIdToken).mockResolvedValue({
        sub: 'atlas-user',
        email: null,
        name: null,
        audiences: ['companion-atlas-history', 'urn:ci:device:hub-device'],
        client: 'companion-atlas-history',
        authorizedParty: 'companion-atlas-history',
        expiresAt: Math.floor(Date.now() / 1000) + 3600,
      });
      const res = response();
      await authController.traefikGlassesBridge(request(host, { authorization: 'Bearer atlas.token' }), res);
      expect(res.status).toHaveBeenCalledWith(403);
      expect(res.setHeader).not.toHaveBeenCalled();
      expect(forwardAuthSecrets.resolveAppUrnForHost).toHaveBeenCalledTimes(1);
      expect(authService.resolvePairedOrgMembership).not.toHaveBeenCalled();
      expect(authService.resolvePairedOrgMembershipDetail).not.toHaveBeenCalled();
    });

    it('refuses a conflicting known app on the trusted bridge route', async () => {
      forwardAuthSecrets.resolveAppUrnForHost.mockResolvedValue('another:ci-marketplace' as never);
      const res = response();
      await authController.traefikGlassesBridge(request(host, { authorization: 'Bearer owner.token' }), res);
      expect(res.status).toHaveBeenCalledWith(403);
      expect(verifyPortalIdToken).not.toHaveBeenCalled();
    });
  });

  describe('ci-even bearer confinement outside the bridge', () => {
    const memoryHost = 'ci-memory-core2-team.ci.computer';
    const appHost = 'opencode-core2-team.ci.computer';
    const unknownHost = 'unclaimed-core2-team.ci.computer';
    const claims = (overrides: Partial<PortalIdTokenClaims> = {}): PortalIdTokenClaims => ({
      sub: 'even-user',
      email: 'even@example.com',
      name: null,
      audiences: ['ci-even'],
      client: 'ci-even',
      clientId: 'ci-even',
      expiresAt: Math.floor(Date.now() / 1000) + 3600,
      ...overrides,
    });
    const request = (host: string) =>
      ({
        user: undefined,
        headers: {
          authorization: 'Bearer even.access.token',
          'x-forwarded-host': host,
          'x-forwarded-uri': '/api/graphql',
          'x-forwarded-proto': 'https',
        },
      }) as unknown as Request;
    const response = () =>
      ({ status: vi.fn().mockReturnThis(), send: vi.fn(), setHeader: vi.fn(), redirect: vi.fn(), clearCookie: vi.fn() }) as unknown as Response;

    beforeEach(() => {
      config.get.mockImplementation((key: string) => (key === 'ciCloudUrl' ? 'https://hub.ci.computer' : (undefined as never)));
      forwardAuthSecrets.resolveAppUrnForHost.mockImplementation(async (host) => {
        if (host === memoryHost) return 'ci-memory:ci-marketplace' as never;
        if (host === appHost) return 'opencode:ci-marketplace' as never;
        return null;
      });
      vi.mocked(verifyPortalIdToken).mockResolvedValue(claims());
      authService.resolvePairedOrgMembership.mockResolvedValue('member');
      authService.resolvePairedOrgMembershipDetail.mockResolvedValue({ membership: 'member', role: 'owner' });
    });

    it.each(['member', 'owner'])('refuses a %s ci-even caller at an ordinary app without signing identity', async (role) => {
      authService.resolvePairedOrgMembershipDetail.mockResolvedValue({ membership: 'member', role } as never);
      const res = response();
      await authController.traefik(request(appHost), res);
      expect(res.status).toHaveBeenCalledWith(403);
      expect(res.setHeader).not.toHaveBeenCalled();
      expect(forwardAuthSecrets.resolveForHost).not.toHaveBeenCalled();
      expect(authService.resolvePairedOrgMembership).not.toHaveBeenCalled();
    });

    it('refuses an unmapped target rather than signing with the Hub fallback secret', async () => {
      const res = response();
      await authController.traefik(request(unknownHost), res);
      expect(res.status).toHaveBeenCalledWith(403);
      expect(res.setHeader).not.toHaveBeenCalled();
      expect(forwardAuthSecrets.resolveForHost).not.toHaveBeenCalled();
    });

    it('passes the exact ci-even token only to official Memory, with no Hub identity headers', async () => {
      const res = response();
      await authController.traefik(request(memoryHost), res);
      expect(verifyPortalIdToken).toHaveBeenLastCalledWith('even.access.token', {
        publicCiCloudUrl: 'https://hub.ci.computer',
        issuer: 'https://hub.ci.computer',
        audiences: ['ci-even'],
      });
      expect(authService.resolvePairedOrgMembership).toHaveBeenCalledWith('even-user');
      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.setHeader).not.toHaveBeenCalled();
      expect(forwardAuthSecrets.resolveForHost).not.toHaveBeenCalled();
    });

    it('also passes a legacy ci-even id_token with no client_id only to Memory for capture', async () => {
      vi.mocked(verifyPortalIdToken).mockResolvedValue(claims({ clientId: undefined }));
      const res = response();
      await authController.traefik(request(memoryHost), res);
      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.setHeader).not.toHaveBeenCalled();
    });

    it.each([
      ['an extra audience', { audiences: ['ci-even', 'ci-hub'] }],
      [
        'a mixed Atlas device audience',
        { audiences: ['ci-even', 'companion-atlas-history', 'urn:ci:device:hub-device'], authorizedParty: 'ci-even' },
      ],
      ['a conflicting azp', { authorizedParty: 'ci-hub' }],
      ['a conflicting client_id', { clientId: 'ci-hub' }],
      ['a missing expiration', { expiresAt: undefined }],
      ['an expired token', { expiresAt: 1 }],
    ])('refuses Memory capture with %s', async (_label, overrides) => {
      vi.mocked(verifyPortalIdToken).mockResolvedValue(claims(overrides));
      const res = response();
      await authController.traefik(request(memoryHost), res);
      expect(res.status).toHaveBeenCalledWith(403);
      expect(res.setHeader).not.toHaveBeenCalled();
      expect(authService.resolvePairedOrgMembership).not.toHaveBeenCalled();
    });

    it('refuses Memory capture when verification against the exact Portal issuer fails', async () => {
      vi.mocked(verifyPortalIdToken).mockImplementation(async (_token, options) => (options.issuer ? null : claims()));
      const res = response();
      await authController.traefik(request(memoryHost), res);
      expect(res.status).toHaveBeenCalledWith(403);
      expect(res.setHeader).not.toHaveBeenCalled();
    });

    it('refuses Memory capture when this subject is not in the paired organization', async () => {
      authService.resolvePairedOrgMembership.mockResolvedValue('not-member');
      const res = response();
      await authController.traefik(request(memoryHost), res);
      expect(res.status).toHaveBeenCalledWith(403);
      expect(res.setHeader).not.toHaveBeenCalled();
    });
  });

  describe('session cookie flags', () => {
    // No sign-in plants `ci-hub-sid` any more: it reached every port on the Hub's host, so every app
    // the operator opened there could replay it (2026-11-17 audit). Each one CLEARS the cookie an older
    // Hub planted, and a clear only works when it names the Domain and Secure the cookie was set with,
    // so the flag derivation these tests pin still decides something. `login` stands in for every
    // sign-in: all of them derive host and proto from the REQUEST HEADERS.
    const loginReq = (headers: Record<string, string>) => ({ headers }) as unknown as Request;
    const cookieRes = () => ({ cookie: vi.fn(), clearCookie: vi.fn() }) as unknown as Response;

    beforeEach(() => {
      config.get.mockReturnValue({ experimental: { insecureCookie: false } } as never);
      authService.login.mockResolvedValue({ sessionId: 'sid-1' } as never);
    });

    it('plants no session cookie and returns the signed token instead', async () => {
      authService.getCookieDomain.mockReturnValue('.example.com' as never);
      const res = cookieRes();

      const body = await authController.login(
        { username: 'op', password: 'pw' } as never,
        res,
        loginReq({ 'x-forwarded-proto': 'https', 'x-forwarded-host': 'hub.example.com' }),
      );

      expect(body).toEqual({ success: true, sessionId: tokenFor('sid-1') });
      expect(res.cookie).not.toHaveBeenCalled();
      // Both shapes an older Hub could have planted: Domain-scoped, and host-only.
      expect(res.clearCookie).toHaveBeenCalledWith('ci-hub-sid', expect.objectContaining({ domain: '.example.com', secure: true }));
      expect(res.clearCookie).toHaveBeenCalledWith('ci-hub-sid', { httpOnly: true, sameSite: 'lax', secure: true });
    });

    it('flags the cookie Secure over https even when the host yields no cookie Domain', async () => {
      // `getCookieDomain` returns undefined for any non-FQDN host — an IP, `localhost`, a single
      // label — which is a statement about the Domain ATTRIBUTE (omit it, make the cookie
      // host-only), not about transport. Gating `secure` on it too handed an https visitor a
      // cookie with no Secure flag, which the browser then sends in cleartext to the same host
      // over http: the session id on the wire. The documented `https://<ip>:8443` tailnet path is
      // exactly this shape.
      authService.getCookieDomain.mockReturnValue(undefined as never);
      const res = cookieRes();

      await authController.login(
        { username: 'op', password: 'pw' } as never,
        res,
        loginReq({ 'x-forwarded-proto': 'https', 'x-forwarded-host': '10.0.0.5:8443' }),
      );

      expect(res.clearCookie).toHaveBeenCalledWith('ci-hub-sid', expect.objectContaining({ secure: true, domain: undefined }));
    });

    it('reads only the first hop of a comma-joined forwarded proto', async () => {
      // Behind a second proxy Node joins repeated headers into one string. `'https, http'` equals
      // neither value, so an https visitor silently got a non-Secure cookie.
      authService.getCookieDomain.mockReturnValue('.example.com' as never);
      const res = cookieRes();

      await authController.login(
        { username: 'op', password: 'pw' } as never,
        res,
        loginReq({ 'x-forwarded-proto': 'https, http', 'x-forwarded-host': 'hub.example.com' }),
      );

      expect(res.clearCookie).toHaveBeenCalledWith('ci-hub-sid', expect.objectContaining({ secure: true }));
    });

    it('strips the port before deriving the cookie domain', async () => {
      // `getCookieDomain` gates on `validator.isFQDN`, which rejects `ci.lan:8443` outright, and a
      // host-only cookie is not cosmetic on the LAN: the whole LAN fast path rests on the Hub
      // sitting at the domain ROOT, where `.ci.lan` also covers `<app>.ci.lan`. Unstripped, the
      // port makes that cookie host-only, no app subdomain sees the session, and SSO silently
      // stops working over the documented `:8443` tailnet path.
      //
      // The mock MIRRORS the real implementation — `.` + the whole input host, pinned in
      // auth.service.test.ts — rather than returning a registrable domain it never produces. A
      // `.ci.lan` result requires the apex host, which is exactly why the apex is the shape the
      // LAN design depends on: from `hub.ci.lan` the real function yields `.hub.ci.lan`, which an
      // app subdomain would NOT see.
      authService.getCookieDomain.mockImplementation(((host?: string) => (host ? `.${host}` : undefined)) as never);
      const res = cookieRes();

      await authController.login(
        { username: 'op', password: 'pw' } as never,
        res,
        loginReq({ 'x-forwarded-proto': 'https', 'x-forwarded-host': 'CI.lan:8443' }),
      );

      expect(authService.getCookieDomain).toHaveBeenCalledWith('ci.lan');
      expect(res.clearCookie).toHaveBeenCalledWith('ci-hub-sid', expect.objectContaining({ domain: '.ci.lan' }));
    });

    it('takes the first hop of a comma-joined forwarded host before deriving the cookie domain', async () => {
      authService.getCookieDomain.mockImplementation(((host?: string) => (host ? `.${host}` : undefined)) as never);
      const res = cookieRes();

      await authController.login(
        { username: 'op', password: 'pw' } as never,
        res,
        loginReq({ 'x-forwarded-proto': 'https', 'x-forwarded-host': 'hub.example.com, proxy.example' }),
      );

      expect(authService.getCookieDomain).toHaveBeenCalledWith('hub.example.com');
      expect(res.clearCookie).toHaveBeenCalledWith('ci-hub-sid', expect.objectContaining({ domain: '.hub.example.com' }));
    });

    it('leaves the cookie unflagged over plain http', async () => {
      // Regression pin: an http appliance must not get a Secure cookie or the browser drops it.
      authService.getCookieDomain.mockReturnValue('.ci.lan' as never);
      const res = cookieRes();

      await authController.login(
        { username: 'op', password: 'pw' } as never,
        res,
        loginReq({ 'x-forwarded-proto': 'http', 'x-forwarded-host': 'hub.ci.lan' }),
      );

      expect(res.clearCookie).toHaveBeenCalledWith('ci-hub-sid', expect.objectContaining({ secure: false }));
    });
  });

  describe('traefik', () => {
    it('accepts a valid Portal Bearer and returns 200 with signed headers (no SSO redirect)', async () => {
      config.get.mockImplementation((key: string) => {
        if (key === 'ciCloudUrl') {
          return 'https://hub.ci.computer';
        }
        return undefined as never;
      });
      vi.mocked(verifyPortalIdToken).mockResolvedValue({
        sub: 'portal-sub',
        email: 'support@example.com',
        name: 'Support',
        emailVerified: true,
      });
      authService.resolvePairedOrgMembership.mockResolvedValue('member');
      forwardAuthSecrets.resolveForHost.mockResolvedValue({
        secret: 'per-app-secret',
        appUrn: 'ci-memory:ci-marketplace' as never,
        source: 'app-env',
      });

      const req = {
        user: undefined,
        headers: {
          authorization: 'Bearer portal.id.token',
          'x-forwarded-host': 'ci-memory-core7-team.companionintelligence.com',
          'x-forwarded-uri': '/api/files/upload',
        },
      } as unknown as Request;
      const setHeader = vi.fn();
      const res = {
        status: vi.fn().mockReturnThis(),
        send: vi.fn(),
        setHeader,
        redirect: vi.fn(),
        clearCookie: vi.fn(),
      } as unknown as Response;

      await authController.traefik(req, res);

      expect(verifyPortalIdToken).toHaveBeenCalledWith('portal.id.token', expect.objectContaining({ publicCiCloudUrl: 'https://hub.ci.computer' }));
      expect(authService.resolvePairedOrgMembership).toHaveBeenCalledWith('portal-sub');
      expect(res.redirect).not.toHaveBeenCalled();
      expect(res.status).toHaveBeenCalledWith(200);
      const headers = Object.fromEntries(setHeader.mock.calls);
      expect(headers['X-CI-Hub-User']).toBe('support@example.com');
      const timestamp = Number(headers['X-CI-Hub-User-Timestamp']);
      expect(headers['X-CI-Hub-User-Signature']).toBe(signForwardAuthUser('per-app-secret', 'support@example.com', timestamp));
    });

    it('names a Portal Bearer caller as the Hub person their subject is bound to, with their stable id', async () => {
      // The Portal email changed after this person was admitted; the Hub username did not. The
      // browser path signs the username, so the Bearer path must too, or one person is two.
      config.get.mockImplementation((key: string) => (key === 'ciCloudUrl' ? 'https://hub.ci.computer/' : (undefined as never)));
      vi.mocked(verifyPortalIdToken).mockResolvedValue({ sub: 'portal-sub', email: 'new-portal@example.com', name: 'Owner' });
      authService.resolvePairedOrgMembership.mockResolvedValue('member');
      forwardAuthIdentities.personForPortalSubject.mockResolvedValue({
        userId: 7,
        username: 'owner@example.com',
        stableId: { issuer: STABLE_ISSUER, userId: PUBLIC_ID },
      });
      forwardAuthSecrets.resolveForHost.mockResolvedValue({
        secret: 'per-app-secret',
        assertion: { secret: 'memory-own-secret', audience: 'ci-memory:ci-marketplace' },
        appUrn: 'ci-memory:ci-marketplace' as never,
        source: 'app-env',
      });
      const req = {
        user: undefined,
        headers: { authorization: 'Bearer portal.id.token', 'x-forwarded-host': 'ci-memory.ci.lan' },
      } as unknown as Request;
      const setHeader = vi.fn();
      const res = { status: vi.fn().mockReturnThis(), send: vi.fn(), setHeader, redirect: vi.fn(), clearCookie: vi.fn() } as unknown as Response;

      await authController.traefik(req, res);

      // The same issuer string the Hub binds Portal identities under: no trailing slash.
      expect(forwardAuthIdentities.personForPortalSubject).toHaveBeenCalledWith('https://hub.ci.computer', 'portal-sub');
      const headers = Object.fromEntries(setHeader.mock.calls);
      const timestamp = Number(headers['X-CI-Hub-User-Timestamp']);
      expect(headers['X-CI-Hub-User']).toBe('owner@example.com');
      expect(headers['X-CI-Hub-User-Signature']).toBe(signForwardAuthUser('per-app-secret', 'owner@example.com', timestamp));
      expect(headers['X-CI-Hub-User-Id']).toBe(PUBLIC_ID);
      expect(headers['X-CI-Hub-User-Id-Signature']).toBe(
        signForwardAuthUserId('per-app-secret', STABLE_ISSUER, PUBLIC_ID, 'owner@example.com', timestamp),
      );
      // A machine client reaches Memory with the same bound assertion its owner's browser gets.
      const [, nonce, signature] = String(headers['X-CI-Hub-User-Assertion']).split('.');
      expect(signature).toBe(
        signForwardAuthAssertion(
          'memory-own-secret',
          'ci-memory:ci-marketplace',
          nonce as string,
          timestamp,
          'owner@example.com',
          STABLE_ISSUER,
          PUBLIC_ID,
        ),
      );
      expect(res.status).toHaveBeenCalledWith(200);
    });

    it('names a Portal Bearer caller no Hub person is bound to by their claims, with no stable id', async () => {
      config.get.mockImplementation((key: string) => (key === 'ciCloudUrl' ? 'https://hub.ci.computer' : (undefined as never)));
      vi.mocked(verifyPortalIdToken).mockResolvedValue({ sub: 'portal-sub', email: 'Member@Example.com', name: null, emailVerified: true });
      authService.resolvePairedOrgMembership.mockResolvedValue('member');
      forwardAuthSecrets.resolveForHost.mockResolvedValue({
        secret: 'per-app-secret',
        appUrn: 'ci-memory:ci-marketplace' as never,
        source: 'app-env',
      });
      forwardAuthIdentities.personForPortalSubject.mockResolvedValue(null);
      const req = {
        user: undefined,
        headers: { authorization: 'Bearer portal.id.token', 'x-forwarded-host': 'ci-memory.ci.lan' },
      } as unknown as Request;
      const setHeader = vi.fn();
      const res = { status: vi.fn().mockReturnThis(), send: vi.fn(), setHeader, redirect: vi.fn(), clearCookie: vi.fn() } as unknown as Response;

      await authController.traefik(req, res);

      const headers = Object.fromEntries(setHeader.mock.calls);
      expect(headers['X-CI-Hub-User']).toBe('member@example.com');
      expect(headers).not.toHaveProperty('X-CI-Hub-User-Id');
      expect(res.status).toHaveBeenCalledWith(200);
    });

    describe('the view grant of the app', () => {
      const NOTES = 'notes:ci-marketplace' as AppUrn;
      const MEMORY = 'ci-memory:ci-marketplace' as AppUrn;
      const openApp = (overrides: Partial<Request> = {}) =>
        ({
          user: { id: 7, username: 'member@example.com' },
          hubPrincipal: 'session',
          ...overrides,
          headers: { 'x-forwarded-host': 'notes.ci.lan', 'x-forwarded-uri': '/', accept: 'text/html,*/*', ...overrides.headers },
        }) as unknown as Request;
      const answer = async (req: Request) => {
        const res = { setHeader: vi.fn(), redirect: vi.fn(), cookie: vi.fn() } as unknown as Response;
        for (const chained of ['status', 'set', 'type', 'send'] as const) res[chained] = vi.fn().mockReturnValue(res) as never;
        await authController.traefik(req, res);
        return { status: vi.mocked(res.status).mock.calls[0]?.[0], body: vi.mocked(res.send).mock.calls[0]?.[0], res };
      };

      beforeEach(() => {
        config.get.mockImplementation((key: string) => (key === 'ciCloudUrl' ? 'https://hub.ci.computer' : (undefined as never)));
        authService.resolvePairedOrgMembership.mockResolvedValue('member');
        forwardAuthSecrets.resolveAppUrnForHost.mockResolvedValue(NOTES);
        forwardAuthSecrets.resolveForHost.mockResolvedValue({ secret: null, appUrn: NOTES, source: 'none' });
        appPages.describeNoAccess.mockResolvedValue({ state: 'no_access', appName: 'Notes', hubUrl: 'https://hub.example' });
      });

      it('lets a person with it in', async () => {
        await expect(answer(openApp())).resolves.toMatchObject({ status: 200 });
        expect(appViewGate.mayOpen).toHaveBeenCalledWith({ userId: 7 }, NOTES);
      });

      it('shows a person without it a page that says so, names nobody to the app and never redirects', async () => {
        appViewGate.mayOpen.mockResolvedValue(false);

        const { status, body, res } = await answer(openApp());

        expect(status).toBe(403);
        expect(body).toContain('You don&#39;t have access to Notes');
        expect(res.setHeader).not.toHaveBeenCalled();
        expect(res.redirect).not.toHaveBeenCalled();
      });

      it('answers a script or a WebSocket with the bare status', async () => {
        appViewGate.mayOpen.mockResolvedValue(false);

        await expect(answer(openApp({ headers: { accept: '*/*', upgrade: 'websocket' } }))).resolves.toMatchObject({ status: 403, body: undefined });
      });

      it('asks it of an app session too', async () => {
        appViewGate.mayOpen.mockResolvedValue(false);
        sessionManager.resolveAppSession.mockReturnValue({ userId: 7, appUrn: NOTES } as never);
        userRepository.getUserDtoById.mockResolvedValue({ id: 7, username: 'member@example.com', accessStatus: 'active' } as never);

        await expect(
          answer(openApp({ user: undefined, hubPrincipal: undefined, cookies: { 'ci-hub-app-sid': 'app-session' } })),
        ).resolves.toMatchObject({
          status: 403,
        });
      });

      it.each(['cli', 'host-local', 'portal-device'] as const)('asks nothing of %s, which is no person', async (hubPrincipal) => {
        appViewGate.mayOpen.mockResolvedValue(false);

        await expect(answer(openApp({ hubPrincipal }))).resolves.toMatchObject({ status: 200 });
      });

      it('lets a signed-in person through on a host that matches no app, as before', async () => {
        forwardAuthSecrets.resolveAppUrnForHost.mockResolvedValue(null);

        await expect(answer(openApp())).resolves.toMatchObject({ status: 200 });
        expect(appViewGate.mayOpen).not.toHaveBeenCalled();
      });

      it("keeps Memory's public paths open to them, without their identity", async () => {
        appViewGate.mayOpen.mockResolvedValue(false);
        forwardAuthSecrets.resolveAppUrnForHost.mockResolvedValue(MEMORY);

        const { status, res } = await answer(openApp({ headers: { 'x-forwarded-uri': '/api/authenticate/hub-bridge' } }));

        expect(status).toBe(200);
        expect(res.setHeader).not.toHaveBeenCalled();
      });

      it.each([
        ['a Portal token', { audiences: ['ci-memory'], client: 'ci-memory' }],
        ['a device app token', { audiences: ['companion-unity-compass', 'urn:ci:device:hub-device'], client: 'companion-unity-compass' }],
      ])('asks it of the person behind %s', async (_what, addressing) => {
        forwardAuthSecrets.resolveAppUrnForHost.mockResolvedValue(MEMORY);
        vi.mocked(verifyPortalIdToken).mockResolvedValue({
          sub: 'portal-sub',
          email: 'member@example.com',
          name: null,
          emailVerified: true,
          ...addressing,
        });
        const withToken = () => answer(openApp({ user: undefined, hubPrincipal: undefined, headers: { authorization: 'Bearer portal.id.token' } }));

        await expect(withToken()).resolves.toMatchObject({ status: 200 });
        appViewGate.mayOpen.mockResolvedValue(false);
        await expect(withToken()).resolves.toMatchObject({ status: 403 });

        expect(appViewGate.mayOpen).toHaveBeenCalledWith({ subject: 'portal-sub' }, MEMORY);
      });
    });

    describe('a Portal Bearer token and the appliance it is addressed to', () => {
      const bearerReq = () =>
        ({ user: undefined, headers: { authorization: 'Bearer portal.id.token', 'x-forwarded-host': 'ci-memory.ci.lan' } }) as unknown as Request;
      const bearerRes = () => ({ status: vi.fn().mockReturnThis(), send: vi.fn(), setHeader: vi.fn(), redirect: vi.fn() }) as unknown as Response;
      const signedUser = (res: Response) => Object.fromEntries(vi.mocked(res.setHeader).mock.calls)['X-CI-Hub-User'];
      const claims = (overrides: Partial<PortalIdTokenClaims>): PortalIdTokenClaims => ({
        sub: 'portal-sub',
        email: 'member@example.com',
        name: null,
        emailVerified: true,
        ...overrides,
      });

      beforeEach(() => {
        config.get.mockImplementation((key: string) => (key === 'ciCloudUrl' ? 'https://hub.ci.computer' : (undefined as never)));
        authService.resolvePairedOrgMembership.mockResolvedValue('member');
        forwardAuthIdentities.personForPortalSubject.mockResolvedValue(null);
        forwardAuthSecrets.resolveForHost.mockResolvedValue({
          secret: 'per-app-secret',
          appUrn: 'ci-memory:ci-marketplace' as never,
          source: 'app-env',
        });
      });

      // An unaddressed ci-hub or ci-server token is what an appliance receives when a person signs in
      // to it, so any appliance holds one: the rule Companion-Memory applies to the same tokens.
      it.each([
        ['a stamped ci-hub token addressed to no appliance', { audiences: ['ci-hub'], client: 'ci-hub', applianceBinding: 2 }],
        ['a stamped ci-server token addressed to no appliance', { audiences: ['ci-server'], client: 'ci-server', applianceBinding: 2 }],
        [
          'a stamped token whose client cannot be told, addressed to no appliance',
          { audiences: ['ci-hub', 'ci-server'], client: null, applianceBinding: 2 },
        ],
        ['a token addressed to another device', { audiences: ['ci-server', 'urn:ci:device:other-device'], client: 'ci-server', applianceBinding: 2 }],
      ])('refuses %s with 401 and signs no identity', async (_label, addressing) => {
        vi.mocked(verifyPortalIdToken).mockResolvedValue(claims(addressing));
        const res = bearerRes();

        await authController.traefik(bearerReq(), res);

        expect(res.status).toHaveBeenCalledWith(401);
        expect(signedUser(res)).toBeUndefined();
        expect(res.setHeader).not.toHaveBeenCalled();
      });

      it.each([
        ['a stamped ci-applet token, which a capture client holds by design', { audiences: ['ci-applet'], client: 'ci-applet', applianceBinding: 2 }],
        [
          'a ci-server token addressed to this Hub',
          { audiences: ['ci-server', 'urn:ci:device:hub-device'], client: 'ci-server', applianceBinding: 2 },
        ],
        ['an unstamped ci-server token, from a Portal that predates addressing', { audiences: ['ci-server'], client: 'ci-server' }],
      ])('accepts %s', async (_label, addressing) => {
        vi.mocked(verifyPortalIdToken).mockResolvedValue(claims(addressing));
        const res = bearerRes();

        await authController.traefik(bearerReq(), res);

        expect(res.status).toHaveBeenCalledWith(200);
        expect(signedUser(res)).toBe('member@example.com');
      });

      it('refuses a token addressed to an appliance when this Hub cannot read its own device id', async () => {
        registration.getDeviceId.mockRejectedValue(new Error('no device id'));
        vi.mocked(verifyPortalIdToken).mockResolvedValue(
          claims({ audiences: ['ci-server', 'urn:ci:device:hub-device'], client: 'ci-server', applianceBinding: 2 }),
        );
        const res = bearerRes();

        await authController.traefik(bearerReq(), res);

        expect(res.status).toHaveBeenCalledWith(401);
        expect(res.setHeader).not.toHaveBeenCalled();
      });

      it('answers 403 for an unverified email that no Hub person is bound to, and signs nothing', async () => {
        vi.mocked(verifyPortalIdToken).mockResolvedValue(claims({ emailVerified: false, audiences: ['ci-applet'], client: 'ci-applet' }));
        const res = bearerRes();

        await authController.traefik(bearerReq(), res);

        expect(res.status).toHaveBeenCalledWith(403);
        expect(res.setHeader).not.toHaveBeenCalled();
      });

      it('signs the Portal subject for a token with no email that no Hub person is bound to', async () => {
        // A capture client whose sign-in did not ask for the email scope. Its `sub` is an opaque id,
        // not an address, so nothing unproven is signed.
        vi.mocked(verifyPortalIdToken).mockResolvedValue(
          claims({ email: null, emailVerified: false, audiences: ['ci-applet'], client: 'ci-applet' }),
        );
        const res = bearerRes();

        await authController.traefik(bearerReq(), res);

        expect(res.status).toHaveBeenCalledWith(200);
        expect(signedUser(res)).toBe('portal-sub');
      });

      it('still signs a bound person’s username when the token’s email is unverified', async () => {
        // The name comes from the Hub's own binding for this subject, never from the unproven address.
        vi.mocked(verifyPortalIdToken).mockResolvedValue(
          claims({ email: 'claimed@example.com', emailVerified: false, audiences: ['ci-applet'], client: 'ci-applet' }),
        );
        forwardAuthIdentities.personForPortalSubject.mockResolvedValue({
          userId: 7,
          username: 'owner@example.com',
          stableId: { issuer: STABLE_ISSUER, userId: PUBLIC_ID },
        });
        const res = bearerRes();

        await authController.traefik(bearerReq(), res);

        expect(res.status).toHaveBeenCalledWith(200);
        expect(signedUser(res)).toBe('owner@example.com');
      });
    });

    it("CI-Hub#1333: rejects a valid Portal Bearer whose subject is not a member of this Hub's paired org", async () => {
      // The exploit this guards against: a token that is perfectly valid to Portal (right
      // signature, issuer, audience) but was never meant to authorize THIS appliance, because
      // every Hub in the fleet shares the same audience list.
      config.get.mockImplementation((key: string) => (key === 'ciCloudUrl' ? 'https://hub.ci.computer' : (undefined as never)));
      vi.mocked(verifyPortalIdToken).mockResolvedValue({
        sub: 'attacker-sub',
        email: 'attacker@example.com',
        name: 'Attacker',
      });
      authService.resolvePairedOrgMembership.mockResolvedValue('not-member');

      const req = {
        user: undefined,
        headers: {
          authorization: 'Bearer stolen.portal.token',
          'x-forwarded-host': 'victim-app.companionintelligence.com',
          'x-forwarded-uri': '/api/files/upload',
        },
      } as unknown as Request;
      const setHeader = vi.fn();
      const res = { status: vi.fn().mockReturnThis(), send: vi.fn(), setHeader, redirect: vi.fn(), clearCookie: vi.fn() } as unknown as Response;

      await authController.traefik(req, res);

      expect(res.status).toHaveBeenCalledWith(403);
      expect(setHeader).not.toHaveBeenCalled();
      expect(forwardAuthSecrets.resolveForHost).not.toHaveBeenCalled();
    });

    it('CI-Hub#1333: fails closed on a blank subject rather than treating "unknown" as "authorized"', async () => {
      // A whitespace `sub` is the blank subject that can actually reach here: `verifyPortalIdToken`
      // already returns null (-> 401) for an empty one, so asserting on `sub: ''` would only be
      // testing the mock. `'   '` is truthy, passes verification, and is what `trim()` guards.
      config.get.mockImplementation((key: string) => (key === 'ciCloudUrl' ? 'https://hub.ci.computer' : (undefined as never)));
      vi.mocked(verifyPortalIdToken).mockResolvedValue({ sub: '   ', email: 'nobody@example.com', name: null });

      const req = {
        user: undefined,
        headers: { authorization: 'Bearer weird.token', 'x-forwarded-host': 'app.companionintelligence.com' },
      } as unknown as Request;
      const res = {
        status: vi.fn().mockReturnThis(),
        send: vi.fn(),
        setHeader: vi.fn(),
        redirect: vi.fn(),
        clearCookie: vi.fn(),
      } as unknown as Response;

      await authController.traefik(req, res);

      expect(res.status).toHaveBeenCalledWith(403);
      expect(authService.resolvePairedOrgMembership).not.toHaveBeenCalled();
    });

    it('CI-Hub#1333: refuses a Bearer with no forwarded host instead of signing with the Hub-global secret', async () => {
      // `resolveForHost(undefined)` falls back to the Hub-global signing secret, which is exactly
      // the cross-app forgery the per-app secret exists to stop (CI-Engineering#74).
      config.get.mockImplementation((key: string) => (key === 'ciCloudUrl' ? 'https://hub.ci.computer' : (undefined as never)));

      const req = { user: undefined, headers: { authorization: 'Bearer portal.id.token' } } as unknown as Request;
      const setHeader = vi.fn();
      const res = { status: vi.fn().mockReturnThis(), send: vi.fn(), setHeader, redirect: vi.fn(), clearCookie: vi.fn() } as unknown as Response;

      await authController.traefik(req, res);

      expect(res.status).toHaveBeenCalledWith(401);
      expect(setHeader).not.toHaveBeenCalled();
      expect(forwardAuthSecrets.resolveForHost).not.toHaveBeenCalled();
    });

    it('refuses a COOKIE-authenticated request with no forwarded host for the same reason', async () => {
      // The Bearer branch is not the only one that signs identity headers: an authenticated session
      // with no forwarded host reached `resolveForHost('')` and got the Hub-global secret too.
      const req = { user: { id: 1, username: 'operator@example.com' }, headers: {} } as unknown as Request;
      const setHeader = vi.fn();
      const res = { status: vi.fn().mockReturnThis(), send: vi.fn(), setHeader, redirect: vi.fn(), clearCookie: vi.fn() } as unknown as Response;

      await authController.traefik(req, res);

      expect(res.status).toHaveBeenCalledWith(401);
      expect(setHeader).not.toHaveBeenCalled();
      expect(forwardAuthSecrets.resolveForHost).not.toHaveBeenCalled();
    });

    describe('CI-Hub#1333 membership caching', () => {
      const makeBearerReq = () =>
        ({
          user: undefined,
          headers: { authorization: 'Bearer portal.id.token', 'x-forwarded-host': 'app.companionintelligence.com' },
        }) as unknown as Request;
      const makeRes = () =>
        ({ status: vi.fn().mockReturnThis(), send: vi.fn(), setHeader: vi.fn(), redirect: vi.fn(), clearCookie: vi.fn() }) as unknown as Response;

      beforeEach(() => {
        config.get.mockImplementation((key: string) => (key === 'ciCloudUrl' ? 'https://hub.ci.computer' : (undefined as never)));
        // Verified, so the no-bound-person rule for unproven addresses stays out of the caching cases.
        vi.mocked(verifyPortalIdToken).mockResolvedValue({ sub: 'portal-sub', email: 'support@example.com', name: 'Support', emailVerified: true });
        forwardAuthSecrets.resolveForHost.mockResolvedValue({
          secret: 'per-app-secret',
          appUrn: 'ci-memory:ci-marketplace' as never,
          source: 'app-env',
        });
      });

      it('reuses a positive membership result instead of asking Portal on every forwarded request', async () => {
        authService.resolvePairedOrgMembership.mockResolvedValue('member');

        await authController.traefik(makeBearerReq(), makeRes());
        await authController.traefik(makeBearerReq(), makeRes());

        expect(authService.resolvePairedOrgMembership).toHaveBeenCalledTimes(1);
      });

      it('reuses a REFUSAL too, so a client retrying in a loop cannot hammer Portal', async () => {
        // The positive case above would stay green if refusals stopped being remembered, and a
        // refused machine client is exactly the one that retries hardest.
        authService.resolvePairedOrgMembership.mockResolvedValue('not-member');

        const first = makeRes();
        const second = makeRes();
        await authController.traefik(makeBearerReq(), first);
        await authController.traefik(makeBearerReq(), second);

        expect(authService.resolvePairedOrgMembership).toHaveBeenCalledTimes(1);
        expect(first.status).toHaveBeenCalledWith(403);
        expect(second.status).toHaveBeenCalledWith(403);
      });

      it('coalesces a cold-start burst into ONE Portal round trip', async () => {
        // The cache only helps after the first answer returns, so without in-flight coalescing a
        // machine client opening ten parallel requests makes ten Portal calls — the traffic the
        // cache is there to prevent.
        let release: (value: 'member') => void = () => undefined;
        authService.resolvePairedOrgMembership.mockReturnValue(
          new Promise<'member'>((resolve) => {
            release = resolve;
          }),
        );

        const inFlight = Array.from({ length: 5 }, () => authController.traefik(makeBearerReq(), makeRes()));
        release('member');
        await Promise.all(inFlight);

        expect(authService.resolvePairedOrgMembership).toHaveBeenCalledTimes(1);
      });

      it('denies on an unresolvable membership WITHOUT remembering it, so a Portal blip is not a 60s lockout', async () => {
        authService.resolvePairedOrgMembership.mockResolvedValueOnce('unknown').mockResolvedValueOnce('member');

        const deniedRes = makeRes();
        await authController.traefik(makeBearerReq(), deniedRes);
        expect(deniedRes.status).toHaveBeenCalledWith(403);

        // Portal recovers: the very next request must ask again rather than serve the refusal.
        const allowedRes = makeRes();
        await authController.traefik(makeBearerReq(), allowedRes);

        expect(authService.resolvePairedOrgMembership).toHaveBeenCalledTimes(2);
        expect(allowedRes.status).toHaveBeenCalledWith(200);
      });

      it('survives a membership lookup that rejects outright, as a 403 rather than a 500', async () => {
        authService.resolvePairedOrgMembership.mockRejectedValue(new Error('ECONNREFUSED'));

        const res = makeRes();
        await expect(authController.traefik(makeBearerReq(), res)).resolves.not.toThrow();

        expect(res.status).toHaveBeenCalledWith(403);
        expect(res.setHeader).not.toHaveBeenCalled();
      });
    });

    // Traefik's ci-hub-sw-reset middleware fetches this when the sign-in refused a worker script (#2324).
    it('serves the self-removing service worker as uncached JavaScript', () => {
      const res = { status: vi.fn().mockReturnThis(), send: vi.fn(), setHeader: vi.fn() } as unknown as Response;

      authController.serviceWorkerReset(res);

      expect(res.setHeader).toHaveBeenCalledWith('Content-Type', 'application/javascript; charset=utf-8');
      expect(res.setHeader).toHaveBeenCalledWith('Cache-Control', 'no-store');
      expect(res.status).toHaveBeenCalledWith(200);
      const script = vi.mocked(res.send).mock.calls[0]?.[0] as string;
      expect(script).toContain('self.skipWaiting()');
      expect(script).toContain('self.registration.unregister()');
      expect(script).not.toMatch(/fetch\(|importScripts|caches\./);
    });

    const memoryPassthroughCases: Array<{ uri?: string; extra?: Record<string, string> }> = [
      { uri: '/api/authenticate/oidc/native/exchange' },
      { uri: '/api/authenticate?client=native' },
      { uri: '/api/keys' },
      { uri: '/graphql', extra: { 'x-api-key': 'mem_live_abc' } },
      // Memory's sync engine, which verifies its own JWT (not a Portal token).
      { uri: '/powersync/sync/stream', extra: { authorization: 'Bearer powersync.jwt.not-portal' } },
      { uri: '/powersync/write-checkpoint2.json' },
      // Another person's Memory asking, collecting, checking an identity, accepting an invite:
      // signed with that person's key, which Memory itself verifies.
      { uri: '/api/agent/v1/ask', extra: { authorization: 'Bearer keri', 'x-forwarded-method': 'POST' } },
      { uri: '/api/agent/v1/ask/0193f0c1-aaaa-7bbb-8ccc-123456789abc', extra: { authorization: 'Bearer keri' } },
      { uri: '/api/agent/v1/identity/did:key:z6MkhaXgBZDvotDkL5257faiztiGiC2QtKLGpbnnEGta2doK?challenge=abc' },
      { uri: '/api/agent/v1/invites/accept', extra: { authorization: 'Bearer keri', 'x-forwarded-method': 'POST' } },
      // Memory's object store: an <img> of a signed link carries no key; the store checks the signature.
      {
        uri: '/static/companion/824bc2c5-f25c-4b6d-b836-7cd0accdae4c?X-Amz-Expires=300&X-Amz-Signature=abc',
      },
      // A CORS preflight from Phone Memory's webview: no credentials, by design.
      {
        uri: '/api/powersync/token?cutoff=2026-10-16T17%3A21%3A46.395Z',
        extra: {
          'x-forwarded-method': 'OPTIONS',
          origin: 'https://localhost',
          'access-control-request-method': 'GET',
          'access-control-request-headers': 'x-api-key',
        },
      },
    ];

    it('lets Memory login and API-key traffic through without a Hub session', async () => {
      forwardAuthSecrets.resolveAppUrnForHost.mockResolvedValue('ci-memory:ci-marketplace' as never);
      const cases = memoryPassthroughCases;

      for (const { uri, extra } of cases) {
        vi.mocked(verifyPortalIdToken).mockClear();
        const req = {
          user: undefined,
          headers: {
            'x-forwarded-host': 'ci-memory-core3-team.companionintelligence.com',
            ...(uri ? { 'x-forwarded-uri': uri } : {}),
            ...extra,
          },
        } as unknown as Request;
        const res = {
          status: vi.fn().mockReturnThis(),
          send: vi.fn(),
          redirect: vi.fn(),
          clearCookie: vi.fn(),
          setHeader: vi.fn(),
        } as unknown as Response;

        await authController.traefik(req, res);

        expect(res.redirect, uri).not.toHaveBeenCalled();
        expect(res.status, uri).toHaveBeenCalledWith(200);
        expect(verifyPortalIdToken).not.toHaveBeenCalled();
      }
    });

    it('SECURITY: the Memory exemptions do not apply to any other edge-authenticated app', async () => {
      // opencode, aider, opencode-web and pi-web ship with edge auth ON and never look at an
      // x-api-key header. With the exemption unscoped, `x-api-key: anything` was an
      // unauthenticated pass into them from the public internet (2026-09-24 audit).
      const hosts: Array<[string, string | null]> = [
        ['opencode-core3-team.companionintelligence.com', 'opencode:ci-marketplace'],
        // A third-party store's app calling itself ci-memory is not the provider.
        ['ci-memory-core3-team.companionintelligence.com', 'ci-memory:some-other-store'],
        // A host no installed app claims.
        ['stranger.companionintelligence.com', null],
      ];

      for (const [host, urn] of hosts) {
        forwardAuthSecrets.resolveAppUrnForHost.mockResolvedValue(urn as never);
        for (const { uri, extra } of memoryPassthroughCases) {
          const req = {
            user: undefined,
            headers: {
              'x-forwarded-host': host,
              ...(uri ? { 'x-forwarded-uri': uri } : {}),
              ...extra,
            },
          } as unknown as Request;
          const res = {
            status: vi.fn().mockReturnThis(),
            send: vi.fn(),
            redirect: vi.fn(),
            clearCookie: vi.fn(),
            setHeader: vi.fn(),
          } as unknown as Response;

          await authController.traefik(req, res);

          expect(res.status, `${host} ${uri}`).not.toHaveBeenCalledWith(200);
        }
      }
    });

    it('SECURITY: on Memory, only a real preflight passes; other credential-less requests still need a session', async () => {
      forwardAuthSecrets.resolveAppUrnForHost.mockResolvedValue('ci-memory:ci-marketplace' as never);
      const notPreflights: Array<[string, Record<string, string>]> = [
        ['OPTIONS with no Access-Control-Request-Method', { 'x-forwarded-method': 'OPTIONS', origin: 'https://localhost' }],
        ['OPTIONS with no Origin', { 'x-forwarded-method': 'OPTIONS', 'access-control-request-method': 'GET' }],
        ['a GET dressed in preflight headers', { 'x-forwarded-method': 'GET', origin: 'https://localhost', 'access-control-request-method': 'GET' }],
        ['a path that only starts like /powersync', {}],
        ['a path that only starts like /static', {}],
      ];

      for (const [label, extra] of notPreflights) {
        const uri = label.includes('/powersync')
          ? '/powersyncx/sync/stream'
          : label.includes('/static')
            ? '/staticx/companion/824bc2c5-f25c-4b6d-b836-7cd0accdae4c'
            : '/graphql';
        const req = {
          user: undefined,
          headers: {
            'x-forwarded-host': 'ci-memory-core3-team.companionintelligence.com',
            'x-forwarded-uri': uri,
            'x-forwarded-proto': 'https',
            ...extra,
          },
        } as unknown as Request;
        const res = {
          status: vi.fn().mockReturnThis(),
          send: vi.fn(),
          redirect: vi.fn(),
          clearCookie: vi.fn(),
          setHeader: vi.fn(),
        } as unknown as Response;

        await authController.traefik(req, res);

        expect(res.status, label).not.toHaveBeenCalledWith(200);
      }
    });

    describe('which forwarded paths on Memory skip the Hub login', () => {
      const memoryHost = 'ci-memory-core3-team.companionintelligence.com';

      async function forwardAuth(uri: string, headers: Record<string, string> = {}) {
        const req = {
          user: undefined,
          headers: { 'x-forwarded-host': memoryHost, 'x-forwarded-uri': uri, 'x-forwarded-proto': 'https', ...headers },
        } as unknown as Request;
        const res = {
          status: vi.fn().mockReturnThis(),
          send: vi.fn(),
          redirect: vi.fn(),
          clearCookie: vi.fn(),
          setHeader: vi.fn(),
        } as unknown as Response;

        await authController.traefik(req, res);

        return res;
      }

      beforeEach(() => {
        forwardAuthSecrets.resolveAppUrnForHost.mockResolvedValue('ci-memory:ci-marketplace' as never);
      });

      it.each([
        // Resolve to a path outside the prefix, through an encoded slash.
        '/powersync/..%2f',
        '/powersync/..%2fapi/graphql',
        '/powersync/..%2Fapi/graphql',
        '/static/..%2f',
        '/static/..%2fapi/graphql',
        '/api/health/..%2f..%2f',
        '/api/health/..%2f..%2fapi/graphql',
        '/api/keys/..%2f..%2f',
        '/api/keys/..%2f..%2fapi/graphql',
        '/api/authenticate/..%2f..%2f',
        '/api/authenticate/..%2f..%2fapi/graphql',
        '/api/authenticate/hub-bridge/..%2f..%2f..%2fapi/graphql',
        // Encoded dots, then a query that must not hide the path.
        '/powersync/%2e%2e/api/graphql',
        '/powersync/%2E%2E%2Fapi%2Fgraphql',
        '/powersync/.%2e/api/graphql',
        '/powersync/%2e./api/graphql',
        '/powersync/%2e/sync/stream',
        '/powersync/..%2fapi/graphql?x=1',
        // Literal dot segments, which Traefik normally resolves before this check.
        '/powersync/../api/graphql',
        '/static/../',
        '/powersync/./sync/stream',
        '/powersync/..',
        // Encoded more than once.
        '/powersync/%252e%252e%252fapi/graphql',
        '/powersync/..%252fapi/graphql',
        '/api/agent/v1/../graphql',
        '/api/agent/v1/..%2f..%2fgraphql',
        '/api/agent/v1/%2e%2e/%2e%2e/graphql',
        '/static/%25252e%25252e%25252f',
        '/powersync/%%32%65%%32%65/api/graphql',
        '/powersync/%25%32%65%25%32%65%25%32%66api/graphql',
        // Backslashes count as slashes.
        '/powersync/..%5capi/graphql',
        '/powersync/..%5Capi/graphql',
        '/powersync/..\\api/graphql',
        '/static/%2e%2e%5c',
        '/static/..%255c',
        // Not safely readable, or still encoded after the last round.
        '/powersync/%c0%ae%c0%ae%c0%af',
        '/powersync/%ff/sync/stream',
        '/powersync/x%00/sync/stream',
        '/powersync/x%0a/sync/stream',
        '/powersync/%zz',
        '/powersync/%',
        '/powersync/%2525252525252e',
        // Exempt only once decoded. The gateway may not decode these as far as this check could.
        '/%70owersync/sync/stream',
        '/%2570owersync/sync/stream',
        '/%2573tatic/ci-files/824bc2c5-f25c-4b6d-b836-7cd0accdae4c',
        '/powersync%2fsync/stream',
        '/powersync%5csync/stream',
        '/powersync\\sync/stream',
        '/static%252fci-files/x',
        '/x/..%2fpowersync/sync/stream',
        '/x/../powersync/sync/stream',
        // Start like a prefix without being under it.
        '/powersyncx/sync/stream',
        '/static..%2fapi/graphql',
        '/api/agent/v1x/ask',
        '/api/agent/v10/ask',
        // The app itself.
        '/',
        '/api/graphql',
        '/index.html',
      ])('sends %s to the login', async (uri) => {
        const res = await forwardAuth(uri);

        expect(res.status).toHaveBeenCalledWith(302);
        expect(res.status).not.toHaveBeenCalledWith(200);
        expect(res.redirect).toHaveBeenCalledTimes(1);
      });

      it.each([
        '/api/health',
        '/api/health/',
        '/api/keys',
        '/api/keys/verify',
        '/api/authenticate',
        '/api/authenticate/csrf',
        '/api/authenticate/hub-bridge',
        '/api/authenticate/oidc/native/exchange',
        '/api/authenticate/oidc?client=native&code_challenge=abc%2Fdef&redirect=%2Fshared%2Fabc',
        '/powersync',
        '/powersync/',
        '/powersync//',
        '/powersync/%2f',
        '/powersync/sync/stream',
        '/powersync/sync/stream?connection_id=a%2Fb',
        '/powersync/write-checkpoint2.json?client_id=b1f4c2d0-9a3e-4d11-8c55-1e2f3a4b5c6d',
        '/powersync/probes/liveness',
        // What Memory's API signs: the object key is a path, the file's name is in the query.
        '/static/ci-files/824bc2c5-f25c-4b6d-b836-7cd0accdae4c?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Credential=minio%2F20261102%2Fus-east-1%2Fs3%2Faws4_request&X-Amz-Date=20261102T101500Z&X-Amz-Expires=300&X-Amz-Signature=abc&X-Amz-SignedHeaders=host&response-content-disposition=attachment%3B%20filename%3D%22a%2F..%2Fb.pdf%22&response-content-type=application%2Fpdf',
        // Object keys Memory does not mint today (its keys are UUIDs), encoded as its signer would.
        '/static/ci-files/folder/photo.jpg?X-Amz-Signature=abc',
        '/static/ci-files/my%20photo%20%281%29.jpg?X-Amz-Signature=abc',
        '/static/ci-files/caf%C3%A9.jpg?X-Amz-Signature=abc',
        '/static/ci-files/100%25.jpg?X-Amz-Signature=abc',
        '/static/ci-files/50%25%20off.jpg?X-Amz-Signature=abc',
        '/static/ci-files/a%252Fb.jpg?X-Amz-Signature=abc',
        '/static/ci-files/a%2Fb.jpg?X-Amz-Signature=abc',
        '/static/ci-files/a..b/c...d.jpg?X-Amz-Signature=abc',
        '/static/ci-files/.hidden/..photo.jpg?X-Amz-Signature=abc',
      ])('lets %s through', async (uri) => {
        const res = await forwardAuth(uri);

        expect(res.status).toHaveBeenCalledWith(200);
        expect(res.redirect).not.toHaveBeenCalled();
      });

      it('leaves a preflight alone whatever its path, since it returns no data', async () => {
        const res = await forwardAuth('/powersync/..%2fapi/graphql', {
          'x-forwarded-method': 'OPTIONS',
          origin: 'https://localhost',
          'access-control-request-method': 'POST',
        });

        expect(res.status).toHaveBeenCalledWith(200);
      });

      it('asks Memory about an API key on a path that is not exempt once decoded', async () => {
        memoryApiKeys.check.mockResolvedValue('invalid');

        const res = await forwardAuth('/powersync/..%2fapi/graphql', { 'x-api-key': 'mem_live_abc' });

        expect(memoryApiKeys.check).toHaveBeenCalledWith('mem_live_abc');
        expect(res.status).toHaveBeenCalledWith(401);
      });
    });

    describe('a Memory API key is checked with Memory before it passes', () => {
      const memoryHost = 'ci-memory-core3-team.companionintelligence.com';

      function keyRequest(uri = '/graphql', key = 'mem_live_abc') {
        return {
          user: undefined,
          headers: { 'x-forwarded-host': memoryHost, 'x-forwarded-uri': uri, 'x-forwarded-proto': 'https', 'x-api-key': key },
        } as unknown as Request;
      }

      function response() {
        return {
          status: vi.fn().mockReturnThis(),
          send: vi.fn(),
          redirect: vi.fn(),
          clearCookie: vi.fn(),
          setHeader: vi.fn(),
        } as unknown as Response;
      }

      beforeEach(() => {
        forwardAuthSecrets.resolveAppUrnForHost.mockResolvedValue('ci-memory:ci-marketplace' as never);
      });

      it('lets a key Memory accepts through, having asked about that key', async () => {
        const res = response();
        await authController.traefik(keyRequest(), res);

        expect(memoryApiKeys.check).toHaveBeenCalledWith('mem_live_abc');
        expect(res.status).toHaveBeenCalledWith(200);
      });

      it('SECURITY: refuses a key Memory does not accept with a 401, not a login redirect', async () => {
        memoryApiKeys.check.mockResolvedValue('invalid');
        const res = response();
        await authController.traefik(keyRequest(), res);

        expect(res.status).toHaveBeenCalledWith(401);
        expect(res.status).not.toHaveBeenCalledWith(200);
        expect(res.redirect).not.toHaveBeenCalled();
      });

      it('lets the request through when Memory could not be asked; Memory still checks the key itself', async () => {
        memoryApiKeys.check.mockResolvedValue('unknown');
        const res = response();
        await authController.traefik(keyRequest(), res);

        expect(res.status).toHaveBeenCalledWith(200);
      });

      it('does not ask about a key on a path that checks its own credentials', async () => {
        memoryApiKeys.check.mockResolvedValue('invalid');
        const res = response();
        await authController.traefik(keyRequest('/api/authenticate/oidc/native/exchange'), res);

        expect(memoryApiKeys.check).not.toHaveBeenCalled();
        expect(res.status).toHaveBeenCalledWith(200);
      });

      it('SECURITY: never asks Memory about a key sent to another app', async () => {
        forwardAuthSecrets.resolveAppUrnForHost.mockResolvedValue('opencode:ci-marketplace' as never);
        const res = response();
        await authController.traefik(keyRequest(), res);

        expect(memoryApiKeys.check).not.toHaveBeenCalled();
        expect(res.status).not.toHaveBeenCalledWith(200);
      });
    });

    it('does not treat a Memory JWT on /api/keys as an invalid Portal Bearer', async () => {
      forwardAuthSecrets.resolveAppUrnForHost.mockResolvedValue('ci-memory:ci-marketplace' as never);
      vi.mocked(verifyPortalIdToken).mockResolvedValue(null);
      const req = {
        user: undefined,
        headers: {
          authorization: 'Bearer memory.jwt.not-portal',
          'x-forwarded-host': 'ci-memory-core3-team.companionintelligence.com',
          'x-forwarded-uri': '/api/keys',
        },
      } as unknown as Request;
      const res = {
        status: vi.fn().mockReturnThis(),
        send: vi.fn(),
        redirect: vi.fn(),
        clearCookie: vi.fn(),
      } as unknown as Response;

      await authController.traefik(req, res);

      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.redirect).not.toHaveBeenCalled();
      expect(verifyPortalIdToken).not.toHaveBeenCalled();
    });

    it('returns 401 (not 302) when a Portal Bearer is present but invalid', async () => {
      config.get.mockImplementation((key: string) => {
        if (key === 'ciCloudUrl') {
          return 'https://hub.ci.computer';
        }
        return undefined as never;
      });
      vi.mocked(verifyPortalIdToken).mockResolvedValue(null);

      const req = {
        user: undefined,
        headers: {
          authorization: 'Bearer bad.token',
          'x-forwarded-host': 'ci-memory-core7-team.companionintelligence.com',
        },
      } as unknown as Request;
      const res = {
        status: vi.fn().mockReturnThis(),
        send: vi.fn(),
        redirect: vi.fn(),
        clearCookie: vi.fn(),
      } as unknown as Response;

      await authController.traefik(req, res);

      expect(res.status).toHaveBeenCalledWith(401);
      expect(res.redirect).not.toHaveBeenCalled();
    });

    describe('a device grant token (Compass, Scan, Avatar or Atlas history)', () => {
      const HUB_DEVICE_ID = 'hub-device-1';
      const MEMORY_HOST = 'ci-memory-core2-team.ci.computer';
      const SCAN_HOST = 'ci-web-xr-scan-core2-team.ci.computer';
      /** An app from a third-party store that calls itself `ci-web-xr-scan`: not Companion Scan. */
      const SCAN_SQUATTER_HOST = 'scan-squatter-core2-team.ci.computer';
      /** A host no installed app claims. */
      const UNCLAIMED_HOST = 'stranger-core2-team.ci.computer';
      // What the host map resolves each host to; every other host is an installed `opencode`.
      const APP_URN_BY_HOST: Record<string, string | null> = {
        [MEMORY_HOST]: 'ci-memory:ci-marketplace',
        [SCAN_HOST]: 'ci-web-xr-scan:ci-marketplace',
        [SCAN_SQUATTER_HOST]: 'ci-web-xr-scan:some-other-store',
        [UNCLAIMED_HOST]: null,
      };

      // The default audiences refuse a device app's token; only the device app audiences take it.
      const deviceAppToken = (claims: Partial<Awaited<ReturnType<typeof verifyPortalIdToken>>>) => {
        vi.mocked(verifyPortalIdToken).mockImplementation(async (_token, options) =>
          options.audiences?.includes('companion-unity-compass')
            ? ({ sub: 'portal-sub', email: 'owner@example.com', name: 'Owner', ...claims } as never)
            : null,
        );
      };
      const request = (host = MEMORY_HOST, uri = '/api/graphql') =>
        ({
          user: undefined,
          headers: {
            authorization: 'Bearer device.app.token',
            'x-forwarded-host': host,
            'x-forwarded-uri': uri,
            'x-forwarded-method': 'POST',
          },
        }) as unknown as Request;
      const response = () => {
        const setHeader = vi.fn();
        const res = { status: vi.fn().mockReturnThis(), send: vi.fn(), setHeader, redirect: vi.fn(), clearCookie: vi.fn() } as unknown as Response;
        return { res, setHeader };
      };

      beforeEach(() => {
        config.get.mockImplementation((key: string) => (key === 'ciCloudUrl' ? 'https://hub.ci.computer' : (undefined as never)));
        forwardAuthSecrets.resolveAppUrnForHost.mockImplementation(async (forwardedHost) => {
          const host = String(forwardedHost);
          return (host in APP_URN_BY_HOST ? APP_URN_BY_HOST[host] : 'opencode:ci-marketplace') as never;
        });
        registration.getDeviceId.mockResolvedValue(HUB_DEVICE_ID as never);
        authService.resolvePairedOrgMembership.mockResolvedValue('member');
      });

      it('passes a token addressed to this Hub to its Memory, with no identity headers, so Memory holds it to reading history', async () => {
        deviceAppToken({ audiences: ['companion-unity-compass', `urn:ci:device:${HUB_DEVICE_ID}`], applianceBinding: 2 });
        const { res, setHeader } = response();

        await authController.traefik(request(), res);

        expect(verifyPortalIdToken).toHaveBeenLastCalledWith(
          'device.app.token',
          expect.objectContaining({
            audiences: [
              'companion-unity-compass',
              'companion-unity-scan',
              'companion-unity-avatar',
              'companion-ios-compass',
              'companion-atlas-history',
            ],
          }),
        );
        expect(res.status).toHaveBeenCalledWith(200);
        expect(setHeader).not.toHaveBeenCalled();
        expect(forwardAuthSecrets.resolveForHost).not.toHaveBeenCalled();
        expect(authService.resolvePairedOrgMembership).toHaveBeenCalledWith('portal-sub');
      });

      it('refuses it for any app but the Memory and Companion Scan', async () => {
        deviceAppToken({ audiences: ['companion-unity-compass', `urn:ci:device:${HUB_DEVICE_ID}`], applianceBinding: 2 });
        const { res, setHeader } = response();

        await authController.traefik(request('opencode-core2-team.ci.computer'), res);

        expect(res.status).toHaveBeenCalledWith(403);
        expect(setHeader).not.toHaveBeenCalled();
      });

      it('refuses one addressed to another Hub', async () => {
        deviceAppToken({ audiences: ['companion-ios-compass', 'urn:ci:device:another-hub'], applianceBinding: 2 });
        const { res } = response();

        await authController.traefik(request(), res);

        expect(res.status).toHaveBeenCalledWith(401);
        expect(authService.resolvePairedOrgMembership).not.toHaveBeenCalled();
      });

      const atlasToken = (appliance = HUB_DEVICE_ID) => {
        const atlasClient = 'companion-atlas-history';
        vi.mocked(verifyPortalIdToken).mockImplementation(async (_token, options) =>
          options.audiences?.includes(atlasClient)
            ? ({
                sub: 'portal-sub',
                email: 'owner@example.com',
                name: 'Owner',
                audiences: [atlasClient, `urn:ci:device:${appliance}`],
                authorizedParty: atlasClient,
                applianceBinding: 2,
              } as never)
            : null,
        );
      };

      it('passes the separately approved Atlas history token only to its addressed Memory', async () => {
        atlasToken();
        const { res, setHeader } = response();

        await authController.traefik(request(), res);

        expect(res.status).toHaveBeenCalledWith(200);
        expect(setHeader).not.toHaveBeenCalled();
        expect(forwardAuthSecrets.resolveForHost).not.toHaveBeenCalled();
        expect(authService.resolvePairedOrgMembership).toHaveBeenCalledWith('portal-sub');
      });

      it.each([
        ['client_id', { clientId: 'ci-even' }],
        ['azp', { authorizedParty: 'ci-even' }],
        ['audience', { audiences: ['companion-atlas-history', 'ci-even', `urn:ci:device:${HUB_DEVICE_ID}`] }],
      ])('refuses a device grant with a mixed ci-even %s marker before Memory handoff', async (_label, overrides) => {
        deviceAppToken({
          audiences: ['companion-atlas-history', `urn:ci:device:${HUB_DEVICE_ID}`],
          authorizedParty: 'companion-atlas-history',
          applianceBinding: 2,
          ...overrides,
        });
        const { res, setHeader } = response();
        await authController.traefik(request(), res);
        expect(res.status).toHaveBeenCalledWith(403);
        expect(setHeader).not.toHaveBeenCalled();
        expect(authService.resolvePairedOrgMembership).not.toHaveBeenCalled();
      });

      it('routes Atlas history through the narrow path even if default verification accepts another signed audience', async () => {
        const atlasClient = 'companion-atlas-history';
        vi.mocked(verifyPortalIdToken).mockResolvedValue({
          sub: 'portal-sub',
          email: 'owner@example.com',
          name: 'Owner',
          audiences: [atlasClient, 'ci-applet', `urn:ci:device:${HUB_DEVICE_ID}`],
          authorizedParty: atlasClient,
          applianceBinding: 2,
        } as never);
        const { res, setHeader } = response();

        await authController.traefik(request(), res);

        expect(verifyPortalIdToken).toHaveBeenLastCalledWith(
          'device.app.token',
          expect.objectContaining({ audiences: expect.arrayContaining([atlasClient]) }),
        );
        expect(res.status).toHaveBeenCalledWith(200);
        expect(setHeader).not.toHaveBeenCalled();
        expect(forwardAuthSecrets.resolveForHost).not.toHaveBeenCalled();
        expect(forwardAuthIdentities.personForPortalSubject).not.toHaveBeenCalled();
      });

      it('refuses an Atlas azp without an Atlas audience instead of signing Hub identity', async () => {
        const atlasClient = 'companion-atlas-history';
        vi.mocked(verifyPortalIdToken).mockImplementation(async (_token, options) =>
          options.audiences?.includes(atlasClient)
            ? null
            : ({
                sub: 'portal-sub',
                email: 'owner@example.com',
                name: 'Owner',
                audiences: ['ci-applet', `urn:ci:device:${HUB_DEVICE_ID}`],
                authorizedParty: atlasClient,
                applianceBinding: 2,
              } as never),
        );
        const { res, setHeader } = response();

        await authController.traefik(request(), res);

        expect(res.status).toHaveBeenCalledWith(401);
        expect(setHeader).not.toHaveBeenCalled();
        expect(forwardAuthSecrets.resolveForHost).not.toHaveBeenCalled();
      });

      it('refuses Atlas history at another app and at Scan', async () => {
        atlasToken();
        for (const host of ['opencode-core2-team.ci.computer', SCAN_HOST]) {
          const { res, setHeader } = response();

          await authController.traefik(request(host), res);

          expect(res.status).toHaveBeenCalledWith(403);
          expect(setHeader).not.toHaveBeenCalled();
        }
      });

      it('refuses Atlas history addressed to another Hub', async () => {
        atlasToken('another-hub');
        const { res } = response();

        await authController.traefik(request(), res);

        expect(res.status).toHaveBeenCalledWith(401);
        expect(authService.resolvePairedOrgMembership).not.toHaveBeenCalled();
      });

      it('refuses one addressed to no Hub, stamped or not', async () => {
        for (const applianceBinding of [2, null]) {
          deviceAppToken({ audiences: ['companion-unity-scan'], applianceBinding });
          const { res } = response();

          await authController.traefik(request(), res);

          expect(res.status).toHaveBeenCalledWith(401);
        }
      });

      it('refuses every device app token while this Hub has no device id', async () => {
        registration.getDeviceId.mockResolvedValue('' as never);
        deviceAppToken({ audiences: ['companion-unity-compass', 'urn:ci:device:'], applianceBinding: 2 });
        const { res } = response();

        await authController.traefik(request(), res);

        expect(res.status).toHaveBeenCalledWith(401);
      });

      it("refuses one whose person is not in this Hub's paired organization", async () => {
        deviceAppToken({ audiences: ['companion-unity-avatar', `urn:ci:device:${HUB_DEVICE_ID}`], applianceBinding: 2 });
        authService.resolvePairedOrgMembership.mockResolvedValue('not-member');
        const { res, setHeader } = response();

        await authController.traefik(request(), res);

        expect(res.status).toHaveBeenCalledWith(403);
        expect(setHeader).not.toHaveBeenCalled();
      });

      // Companion Scan's apps (Unity Scan, Scan for Quest, the Capacitor and Tauri shells) sign in as
      // `companion-unity-scan` and send that token to the person's Scan server, this Hub's own
      // `ci-web-xr-scan`, which checks it itself.
      it("refuses Companion Scan's token at Memory, by azp or by aud: Portal keeps it on Ed25519", async () => {
        const audiences = ['companion-unity-scan', `urn:ci:device:${HUB_DEVICE_ID}`];
        for (const claims of [
          { audiences, authorizedParty: 'companion-unity-scan', client: 'companion-unity-scan' },
          { audiences, authorizedParty: null, client: 'companion-unity-scan' },
        ]) {
          deviceAppToken({ ...claims, applianceBinding: 2 });
          const { res, setHeader } = response();

          await authController.traefik(request(), res);

          expect(res.status).toHaveBeenCalledWith(403);
          expect(setHeader).not.toHaveBeenCalled();
        }
        expect(authService.resolvePairedOrgMembership).not.toHaveBeenCalled();
      });

      describe("this Hub's Companion Scan app", () => {
        const SCAN = 'companion-unity-scan';
        const scanToken = (claims: Partial<Awaited<ReturnType<typeof verifyPortalIdToken>>> = {}) =>
          deviceAppToken({ audiences: [SCAN, `urn:ci:device:${HUB_DEVICE_ID}`], authorizedParty: SCAN, applianceBinding: 2, ...claims });

        it("passes Scan's own token addressed to this Hub, with no identity headers, so Scan's server checks it itself", async () => {
          scanToken();
          const { res, setHeader } = response();

          await authController.traefik(request(SCAN_HOST, '/scans'), res);

          expect(verifyPortalIdToken).toHaveBeenLastCalledWith(
            'device.app.token',
            expect.objectContaining({
              audiences: [
                'companion-unity-compass',
                'companion-unity-scan',
                'companion-unity-avatar',
                'companion-ios-compass',
                'companion-atlas-history',
              ],
            }),
          );
          expect(res.status).toHaveBeenCalledWith(200);
          expect(res.redirect).not.toHaveBeenCalled();
          // Not one identity header, signed or not: the app gets the person's token and nothing else from the Hub.
          expect(setHeader).not.toHaveBeenCalled();
          expect(forwardAuthSecrets.resolveForHost).not.toHaveBeenCalled();
          expect(forwardAuthIdentities.personForPortalSubject).not.toHaveBeenCalled();
          expect(authService.resolvePairedOrgMembership).toHaveBeenCalledWith('portal-sub');
        });

        it('refuses it for any other app, however that app is named or installed', async () => {
          scanToken();

          for (const host of ['opencode-core2-team.ci.computer', SCAN_SQUATTER_HOST, UNCLAIMED_HOST]) {
            const { res, setHeader } = response();

            await authController.traefik(request(host), res);

            expect(res.status, host).toHaveBeenCalledWith(403);
            expect(res.status, host).not.toHaveBeenCalledWith(200);
            expect(setHeader, host).not.toHaveBeenCalled();
          }
          expect(authService.resolvePairedOrgMembership).not.toHaveBeenCalled();
        });

        it("refuses another device app's token, though it is addressed to this Hub and its person belongs", async () => {
          for (const client of ['companion-unity-compass', 'companion-unity-avatar', 'companion-ios-compass']) {
            deviceAppToken({ audiences: [client, `urn:ci:device:${HUB_DEVICE_ID}`], authorizedParty: client, applianceBinding: 2 });
            const { res, setHeader } = response();

            await authController.traefik(request(SCAN_HOST, '/scans'), res);

            expect(res.status, client).toHaveBeenCalledWith(403);
            expect(res.status, client).not.toHaveBeenCalledWith(200);
            expect(setHeader, client).not.toHaveBeenCalled();
          }
          // Refused before anyone is looked up.
          expect(authService.resolvePairedOrgMembership).not.toHaveBeenCalled();
        });

        it("takes the token's client from `azp`, as Scan's server does: Scan in `aud` alone is not enough", async () => {
          const clientsClaimed: Array<string | null> = ['companion-unity-compass', null, ` ${SCAN}`, 'Companion-Unity-Scan'];

          for (const authorizedParty of clientsClaimed) {
            scanToken({ audiences: ['companion-unity-compass', SCAN, `urn:ci:device:${HUB_DEVICE_ID}`], authorizedParty });
            const { res, setHeader } = response();

            await authController.traefik(request(SCAN_HOST, '/scans'), res);

            expect(res.status, String(authorizedParty)).toHaveBeenCalledWith(403);
            expect(res.status, String(authorizedParty)).not.toHaveBeenCalledWith(200);
            expect(setHeader, String(authorizedParty)).not.toHaveBeenCalled();
          }
        });

        it("refuses Scan's token addressed to another Hub, or to none, with a 401 before it asks about the person", async () => {
          const notForThisHub: Array<Partial<Awaited<ReturnType<typeof verifyPortalIdToken>>>> = [
            { audiences: [SCAN, 'urn:ci:device:another-hub'] },
            // Portal stamps no `azp` on a token it addresses to no appliance.
            { audiences: [SCAN], authorizedParty: null },
            { audiences: [SCAN], authorizedParty: null, applianceBinding: null },
          ];

          for (const claims of notForThisHub) {
            scanToken(claims);
            const { res, setHeader } = response();

            await authController.traefik(request(SCAN_HOST, '/scans'), res);

            expect(res.status, JSON.stringify(claims)).toHaveBeenCalledWith(401);
            expect(res.status, JSON.stringify(claims)).not.toHaveBeenCalledWith(200);
            expect(setHeader, JSON.stringify(claims)).not.toHaveBeenCalled();
          }
          expect(authService.resolvePairedOrgMembership).not.toHaveBeenCalled();
        });

        it('refuses every token while this Hub has no device id', async () => {
          registration.getDeviceId.mockResolvedValue('' as never);
          scanToken({ audiences: [SCAN, 'urn:ci:device:'] });
          const { res } = response();

          await authController.traefik(request(SCAN_HOST, '/scans'), res);

          expect(res.status).toHaveBeenCalledWith(401);
          expect(res.status).not.toHaveBeenCalledWith(200);
        });

        it("refuses one whose person is not in this Hub's paired organization", async () => {
          scanToken();
          authService.resolvePairedOrgMembership.mockResolvedValue('not-member');
          const { res, setHeader } = response();

          await authController.traefik(request(SCAN_HOST, '/scans'), res);

          expect(authService.resolvePairedOrgMembership).toHaveBeenCalledWith('portal-sub');
          expect(res.status).toHaveBeenCalledWith(403);
          expect(res.status).not.toHaveBeenCalledWith(200);
          expect(setHeader).not.toHaveBeenCalled();
        });

        // The phone shells (Capacitor, Tauri) call Scan from a webview with the Portal token in
        // `Authorization`, so the browser preflights each request first. A preflight carries no token.
        describe('a CORS preflight, which carries no token', () => {
          const preflight = {
            'x-forwarded-method': 'OPTIONS',
            origin: 'capacitor://localhost',
            'access-control-request-method': 'POST',
            'access-control-request-headers': 'authorization,content-type',
          };
          const unauthenticated = (host: string, extra: Record<string, string> = {}, uri = '/scans') =>
            ({
              user: undefined,
              headers: { 'x-forwarded-host': host, 'x-forwarded-uri': uri, 'x-forwarded-proto': 'https', ...extra },
            }) as unknown as Request;

          it('passes to Scan, whose own CORS policy answers it, with no identity headers and whatever its path', async () => {
            for (const uri of ['/', '/scans', '/upload-scan', '/rtc-signal']) {
              const { res, setHeader } = response();

              await authController.traefik(unauthenticated(SCAN_HOST, preflight, uri), res);

              expect(res.status, uri).toHaveBeenCalledWith(200);
              expect(res.redirect, uri).not.toHaveBeenCalled();
              expect(setHeader, uri).not.toHaveBeenCalled();
            }
            expect(verifyPortalIdToken).not.toHaveBeenCalled();
            expect(forwardAuthSecrets.resolveForHost).not.toHaveBeenCalled();
          });

          it('SECURITY: passes to Scan alone: any other app, a copycat of Scan and an unclaimed host still go to the sign-in', async () => {
            for (const host of ['opencode-core2-team.ci.computer', SCAN_SQUATTER_HOST, UNCLAIMED_HOST]) {
              const { res } = response();

              await authController.traefik(unauthenticated(host, preflight), res);

              expect(res.status, host).not.toHaveBeenCalledWith(200);
            }
          });

          it("SECURITY: on Scan only a real preflight passes, and none of Memory's other exemptions reaches it", async () => {
            const notPreflights: Array<[string, string, Record<string, string>]> = [
              ['OPTIONS with no Access-Control-Request-Method', '/scans', { 'x-forwarded-method': 'OPTIONS', origin: 'capacitor://localhost' }],
              ['OPTIONS with no Origin', '/scans', { 'x-forwarded-method': 'OPTIONS', 'access-control-request-method': 'POST' }],
              ['a POST dressed in preflight headers', '/scans', { ...preflight, 'x-forwarded-method': 'POST' }],
              ['a GET with no token', '/scans', {}],
              ['a path Memory serves without a login', '/api/keys', {}],
              ['a path Memory serves without a login, with an API key', '/api/authenticate/oidc/native/exchange', { 'x-api-key': 'mem_live_abc' }],
              ["Memory's sync engine", '/powersync/sync/stream', {}],
              ["Memory's object store", '/static/companion/824bc2c5-f25c-4b6d-b836-7cd0accdae4c', {}],
              ['an API key', '/scans', { 'x-api-key': 'mem_live_abc' }],
            ];

            for (const [label, uri, extra] of notPreflights) {
              const { res } = response();

              await authController.traefik(unauthenticated(SCAN_HOST, extra, uri), res);

              expect(res.status, label).not.toHaveBeenCalledWith(200);
            }
            // Scan has no Memory API keys: nothing was asked about one.
            expect(memoryApiKeys.check).not.toHaveBeenCalled();
          });
        });
      });
    });

    it('should return 200 with a signed X-CI-Hub-User header when user is authenticated', async () => {
      // Arrange: the resolver (not config) is the source of the signing secret —
      // per-app when the forwarded host maps to an installed app (#74).
      forwardAuthSecrets.resolveForHost.mockResolvedValue({
        secret: 'per-app-secret',
        appUrn: 'importer:ci-marketplace' as never,
        source: 'app-env',
      });
      const mockUser = { id: 1, username: 'testuser' };
      const req = {
        user: mockUser,
        headers: { 'x-forwarded-host': 'importer-dev-org.ci.lan' },
      } as unknown as Request;

      const setHeader = vi.fn();
      const res = {
        status: vi.fn().mockReturnThis(),
        send: vi.fn(),
        setHeader,
      } as unknown as Response;

      // Act
      await authController.traefik(req, res);

      // Assert: identity header + signature + timestamp are all set, and the
      // signature verifies against the RESOLVED per-app secret and canonical message.
      expect(forwardAuthSecrets.resolveForHost).toHaveBeenCalledWith('importer-dev-org.ci.lan');
      expect(setHeader).toHaveBeenCalledWith('X-CI-Hub-User', 'testuser');
      const headers = Object.fromEntries(setHeader.mock.calls);
      const timestamp = Number(headers['X-CI-Hub-User-Timestamp']);
      expect(Number.isFinite(timestamp)).toBe(true);
      expect(headers['X-CI-Hub-User-Signature']).toBe(signForwardAuthUser('per-app-secret', 'testuser', timestamp));

      // A signature computed with any other secret must NOT match — this is what
      // stops a container on ci_os_hub_network forging the identity header, and what
      // stops one app's secret validating a header destined for another app.
      expect(headers['X-CI-Hub-User-Signature']).not.toBe(signForwardAuthUser('wrong-secret', 'testuser', timestamp));

      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.send).toHaveBeenCalled();
      expect(logger.debug).toHaveBeenCalledWith(
        'User authenticated for Traefik forward auth',
        expect.objectContaining({ username: 'testuser', secretSource: 'app-env', targetApp: 'importer:ci-marketplace' }),
      );
    });

    it("signs a session user's stable id beside their username, under the same per-app secret", async () => {
      forwardAuthSecrets.resolveForHost.mockResolvedValue({
        secret: 'per-app-secret',
        appUrn: 'ci-memory:ci-marketplace' as never,
        source: 'app-env',
      });
      forwardAuthIdentities.stableIdFor.mockResolvedValue({ issuer: STABLE_ISSUER, userId: PUBLIC_ID });
      const req = { user: { id: 7, username: 'renamed@example.com' }, headers: { 'x-forwarded-host': 'ci-memory.ci.lan' } } as unknown as Request;
      const setHeader = vi.fn();
      const res = { status: vi.fn().mockReturnThis(), send: vi.fn(), setHeader } as unknown as Response;

      await authController.traefik(req, res);

      expect(forwardAuthIdentities.stableIdFor).toHaveBeenCalledWith(7);
      const headers = Object.fromEntries(setHeader.mock.calls);
      const timestamp = Number(headers['X-CI-Hub-User-Timestamp']);
      expect(headers['X-CI-Hub-User']).toBe('renamed@example.com');
      expect(headers['X-CI-Hub-User-Issuer']).toBe(STABLE_ISSUER);
      expect(headers['X-CI-Hub-User-Id']).toBe(PUBLIC_ID);
      expect(headers['X-CI-Hub-User-Id-Signature']).toBe(
        signForwardAuthUserId('per-app-secret', STABLE_ISSUER, PUBLIC_ID, 'renamed@example.com', timestamp),
      );
      expect(res.status).toHaveBeenCalledWith(200);
    });

    it('signs the username alone when the stable id cannot be read', async () => {
      forwardAuthSecrets.resolveForHost.mockResolvedValue({
        secret: 'per-app-secret',
        appUrn: 'ci-memory:ci-marketplace' as never,
        source: 'app-env',
      });
      forwardAuthIdentities.stableIdFor.mockResolvedValue(null);
      const req = { user: { id: 7, username: 'someone@example.com' }, headers: { 'x-forwarded-host': 'ci-memory.ci.lan' } } as unknown as Request;
      const setHeader = vi.fn();
      const res = { status: vi.fn().mockReturnThis(), send: vi.fn(), setHeader } as unknown as Response;

      await authController.traefik(req, res);

      const headers = Object.fromEntries(setHeader.mock.calls);
      expect(headers['X-CI-Hub-User']).toBe('someone@example.com');
      expect(headers).not.toHaveProperty('X-CI-Hub-User-Id');
      expect(headers).not.toHaveProperty('X-CI-Hub-User-Id-Signature');
      expect(res.status).toHaveBeenCalledWith(200);
    });

    it('sends the username unsigned for a host that maps to no app, or an app with no key', async () => {
      // A host that IS forwarded and simply matches no app in the map. Sending no host at all
      // exercised a different branch (it is now refused outright), so this case went uncovered.
      // Nothing is signed: such an app has no key to check a signature with.
      forwardAuthSecrets.resolveForHost.mockResolvedValue({ secret: null, source: 'none' });
      forwardAuthIdentities.stableIdFor.mockResolvedValue({ issuer: STABLE_ISSUER, userId: PUBLIC_ID });
      const req = {
        user: { id: 1, username: 'testuser' },
        headers: { 'x-forwarded-host': 'dashboard.ci.lan' },
      } as unknown as Request;
      const setHeader = vi.fn();
      const res = { status: vi.fn().mockReturnThis(), send: vi.fn(), setHeader } as unknown as Response;

      await authController.traefik(req, res);

      expect(Object.fromEntries(setHeader.mock.calls)).toEqual({ 'X-CI-Hub-User': 'testuser' });
      expect(res.status).toHaveBeenCalledWith(200);
    });

    it("adds Companion Memory's bound assertion, under its own key and naming its URN, beside the triple", async () => {
      forwardAuthSecrets.resolveForHost.mockResolvedValue({
        secret: 'hub-wide-secret',
        assertion: { secret: 'memory-own-secret', audience: 'ci-memory:ci-marketplace' },
        appUrn: 'ci-memory:ci-marketplace' as never,
        source: 'app-env',
      });
      forwardAuthIdentities.stableIdFor.mockResolvedValue({ issuer: STABLE_ISSUER, userId: PUBLIC_ID });
      const req = { user: { id: 7, username: 'owner@example.com' }, headers: { 'x-forwarded-host': 'ci-memory.ci.lan' } } as unknown as Request;
      const setHeader = vi.fn();
      const res = { status: vi.fn().mockReturnThis(), send: vi.fn(), setHeader } as unknown as Response;

      await authController.traefik(req, res);

      const headers = Object.fromEntries(setHeader.mock.calls);
      const timestamp = Number(headers['X-CI-Hub-User-Timestamp']);
      // The triple an older Memory verifies, unchanged.
      expect(headers['X-CI-Hub-User-Signature']).toBe(signForwardAuthUser('hub-wide-secret', 'owner@example.com', timestamp));
      const [version, nonce, signature] = String(headers['X-CI-Hub-User-Assertion']).split('.');
      expect(version).toBe('2');
      expect(signature).toBe(
        signForwardAuthAssertion(
          'memory-own-secret',
          'ci-memory:ci-marketplace',
          nonce as string,
          timestamp,
          'owner@example.com',
          STABLE_ISSUER,
          PUBLIC_ID,
        ),
      );
      expect(res.status).toHaveBeenCalledWith(200);
    });

    describe('what the person is on this Hub', () => {
      const MEMORY_KEYS = {
        secret: 'hub-wide-secret',
        assertion: { secret: 'memory-own-secret', audience: 'ci-memory:ci-marketplace' },
        appUrn: 'ci-memory:ci-marketplace' as never,
        source: 'app-env' as const,
      };
      const signedIn = { user: { id: 7, username: 'owner@example.com' }, headers: { 'x-forwarded-host': 'ci-memory.ci.lan' } };
      const bearer = { user: undefined, headers: { authorization: 'Bearer portal.id.token', 'x-forwarded-host': 'ci-memory.ci.lan' } };

      const headersFor = async (req: unknown) => {
        const setHeader = vi.fn();
        const res = { status: vi.fn().mockReturnThis(), send: vi.fn(), setHeader, redirect: vi.fn(), clearCookie: vi.fn() } as unknown as Response;
        await authController.traefik(req as Request, res);
        expect(res.status).toHaveBeenCalledWith(200);
        return Object.fromEntries(setHeader.mock.calls) as Record<string, string>;
      };

      /** The role header those headers' own assertion calls for. */
      const signedRole = (headers: Record<string, string>, role: 'admin' | 'member', username: string, userId: string | null) => {
        const nonce = String(headers['X-CI-Hub-User-Assertion']).split('.')[1] as string;
        const at = Number(headers['X-CI-Hub-User-Timestamp']);
        const signature = signForwardAuthRole(
          'memory-own-secret',
          role,
          'ci-memory:ci-marketplace',
          nonce,
          at,
          username,
          userId && STABLE_ISSUER,
          userId,
        );
        return `1.${role}.${signature}`;
      };

      beforeEach(() => {
        config.get.mockImplementation((key: string) => (key === 'ciCloudUrl' ? 'https://hub.ci.computer' : (undefined as never)));
        authService.resolvePairedOrgMembership.mockResolvedValue('member');
        forwardAuthSecrets.resolveForHost.mockResolvedValue(MEMORY_KEYS);
        forwardAuthIdentities.stableIdFor.mockResolvedValue({ issuer: STABLE_ISSUER, userId: PUBLIC_ID });
      });

      it.each(['admin', 'member'] as const)('is signed for a signed-in %s', async (role) => {
        forwardAuthIdentities.hubRoleFor.mockResolvedValue(role);

        const headers = await headersFor(signedIn);

        expect(forwardAuthIdentities.hubRoleFor).toHaveBeenCalledWith(7);
        expect(headers['X-CI-Hub-User-Role']).toBe(signedRole(headers, role, 'owner@example.com', PUBLIC_ID));
      });

      it('is signed for a Portal Bearer caller from the account their subject is bound to', async () => {
        vi.mocked(verifyPortalIdToken).mockResolvedValue({ sub: 'portal-sub', email: 'new-portal@example.com', name: 'Owner' });
        forwardAuthIdentities.personForPortalSubject.mockResolvedValue({
          userId: 7,
          username: 'owner@example.com',
          stableId: { issuer: STABLE_ISSUER, userId: PUBLIC_ID },
        });
        forwardAuthIdentities.hubRoleFor.mockResolvedValue('admin');

        const headers = await headersFor(bearer);

        expect(forwardAuthIdentities.hubRoleFor).toHaveBeenCalledWith(7);
        expect(headers['X-CI-Hub-User-Role']).toBe(signedRole(headers, 'admin', 'owner@example.com', PUBLIC_ID));
      });

      it('is member for a Portal Bearer caller with no account on this Hub', async () => {
        vi.mocked(verifyPortalIdToken).mockResolvedValue({ sub: 'portal-sub', email: 'someone@example.com', name: null, emailVerified: true });
        forwardAuthIdentities.personForPortalSubject.mockResolvedValue(null);

        const headers = await headersFor(bearer);

        expect(headers['X-CI-Hub-User-Role']).toBe(signedRole(headers, 'member', 'someone@example.com', null));
        expect(forwardAuthIdentities.hubRoleFor).not.toHaveBeenCalled();
      });

      it('is neither read nor sent for an app with no key of its own', async () => {
        forwardAuthSecrets.resolveForHost.mockResolvedValue({ ...MEMORY_KEYS, assertion: null });

        expect(await headersFor(signedIn)).not.toHaveProperty('X-CI-Hub-User-Role');
        expect(forwardAuthIdentities.hubRoleFor).not.toHaveBeenCalled();
      });
    });

    /*
     * `X-CI-Hub-User-AID`, `X-CI-Hub-AID` and `X-CI-Hub-KEL-Digest` are reserved names: the Hub never sets
     * them. The controller's resolver is a mock everywhere else in this file, and a mock only echoes what a
     * test hands it, so these cases answer from the REAL resolver on a fake directory. A resolver that
     * starts to derive an AID again then reaches the reply, and the case fails.
     */
    describe('reserved AID headers', () => {
      const AID_HEADERS = ['x-ci-hub-user-aid', 'x-ci-hub-aid', 'x-ci-hub-kel-digest'];
      const DIRECTORY_ID = STABLE_ISSUER.slice('urn:ci-hub:'.length);
      const APP_URN = 'ci-memory:ci-marketplace' as never;

      // The three shapes of key an app can have: each builds its headers on its own code path.
      const KEYS = {
        'a per-app secret': { secret: 'per-app-secret', appUrn: APP_URN, source: 'app-env' as const },
        'a key for the bound assertion only': {
          secret: null,
          assertion: { secret: 'memory-own-secret', audience: 'ci-memory:ci-marketplace' },
          appUrn: APP_URN,
          source: 'app-env' as const,
        },
        'a hub-wide secret and a key for the bound assertion': {
          secret: 'hub-wide-secret',
          assertion: { secret: 'memory-own-secret', audience: 'ci-memory:ci-marketplace' },
          appUrn: APP_URN,
          source: 'app-env' as const,
        },
      };

      beforeEach(() => {
        const users = mock<UserRepository>();
        users.getPublicId.mockResolvedValue(PUBLIC_ID);
        users.getUserDtoById.mockResolvedValue({ id: 7, username: 'owner@example.com', accessStatus: 'active' } as never);
        const federated = mock<FederatedIdentityRepository>();
        federated.findByIssuerSubject.mockResolvedValue({ userId: 7 } as never);
        const directory = {
          insert: () => ({ values: () => ({ onConflictDoNothing: async () => undefined }) }),
          select: () => ({ from: () => ({ where: async () => [{ directoryId: DIRECTORY_ID }] }) }),
        };
        const resolver = new ForwardAuthIdentityResolver(
          directory as never,
          users,
          federated,
          new SessionUserCache(),
          mock<LoggerService>(),
          mock<MarketplaceWhoIsService>(),
        );
        forwardAuthIdentities.stableIdFor.mockImplementation((userId) => resolver.stableIdFor(userId));
        forwardAuthIdentities.personForPortalSubject.mockImplementation((issuer, subject) => resolver.personForPortalSubject(issuer, subject));
      });

      /** Everything the reply set, so a case can say what is there and what is not. */
      const replyOf = (calls: unknown[][]) => ({
        headers: Object.fromEntries(calls) as Record<string, string>,
        names: calls.map(([name]) => String(name).toLowerCase()),
      });

      it.each(Object.entries(KEYS))('sets no AID header in the reply for a signed-in person when the app has %s', async (_shape, resolved) => {
        forwardAuthSecrets.resolveForHost.mockResolvedValue(resolved as never);
        const req = { user: { id: 7, username: 'owner@example.com' }, headers: { 'x-forwarded-host': 'ci-memory.ci.lan' } } as unknown as Request;
        const setHeader = vi.fn();
        const res = { status: vi.fn().mockReturnThis(), send: vi.fn(), setHeader } as unknown as Response;

        await authController.traefik(req, res);

        const { headers, names } = replyOf(setHeader.mock.calls);
        // The stable id did reach the reply, so the absence below is not a reply that never carried an identity.
        expect(headers['X-CI-Hub-User-Issuer']).toBe(STABLE_ISSUER);
        expect(headers['X-CI-Hub-User-Id']).toBe(PUBLIC_ID);
        for (const reserved of AID_HEADERS) {
          expect(names, reserved).not.toContain(reserved);
        }
        expect(res.status).toHaveBeenCalledWith(200);
      });

      it.each(Object.entries(KEYS))('sets no AID header in the reply for a Portal Bearer caller when the app has %s', async (_shape, resolved) => {
        config.get.mockImplementation((key: string) => (key === 'ciCloudUrl' ? 'https://hub.ci.computer' : (undefined as never)));
        vi.mocked(verifyPortalIdToken).mockResolvedValue({ sub: 'portal-sub', email: 'new-portal@example.com', name: 'Owner' });
        authService.resolvePairedOrgMembership.mockResolvedValue('member');
        forwardAuthSecrets.resolveForHost.mockResolvedValue(resolved as never);
        const req = {
          user: undefined,
          headers: { authorization: 'Bearer portal.id.token', 'x-forwarded-host': 'ci-memory.ci.lan' },
        } as unknown as Request;
        const setHeader = vi.fn();
        const res = { status: vi.fn().mockReturnThis(), send: vi.fn(), setHeader, redirect: vi.fn(), clearCookie: vi.fn() } as unknown as Response;

        await authController.traefik(req, res);

        const { headers, names } = replyOf(setHeader.mock.calls);
        expect(headers['X-CI-Hub-User']).toBe('owner@example.com');
        expect(headers['X-CI-Hub-User-Issuer']).toBe(STABLE_ISSUER);
        expect(headers['X-CI-Hub-User-Id']).toBe(PUBLIC_ID);
        for (const reserved of AID_HEADERS) {
          expect(names, reserved).not.toContain(reserved);
        }
        expect(res.status).toHaveBeenCalledWith(200);
      });
    });

    // Traefik's ci-hub-sw-reset middleware turns this 401, and only a 401, into the self-removing worker (#2324).
    it('refuses a signed-out service worker script fetch with a 401 rather than the sign-in redirect', async () => {
      forwardAuthSecrets.resolveAppUrnForHost.mockResolvedValue('jellyfin:ci-marketplace' as never);
      const req = {
        user: undefined,
        headers: {
          'service-worker': 'script',
          'x-forwarded-uri': '/sw.js',
          'x-forwarded-proto': 'https',
          'x-forwarded-host': 'jellyfin-myorg.companionintelligence.com',
        },
      } as unknown as Request;
      const res = { status: vi.fn().mockReturnThis(), send: vi.fn(), redirect: vi.fn(), clearCookie: vi.fn() } as unknown as Response;

      await authController.traefik(req, res);

      expect(res.status).toHaveBeenCalledWith(401);
      expect(res.redirect).not.toHaveBeenCalled();
    });

    it('routes an unauthenticated LAN visitor into edge-sso on the derived root-domain origin', async () => {
      // The host map vouches for this host, so the edge-SSO hop will accept it as a target.
      forwardAuthSecrets.resolveAppUrnForHost.mockResolvedValue('jellyfin:ci-marketplace' as never);
      const req = {
        user: undefined,
        headers: {
          'x-forwarded-uri': '/dashboard?tab=2',
          'x-forwarded-proto': 'https',
          'x-forwarded-host': 'jellyfin-myorg.companionintelligence.com',
        },
      } as unknown as Request;
      const res = { status: vi.fn().mockReturnThis(), redirect: vi.fn(), clearCookie: vi.fn() } as unknown as Response;

      await authController.traefik(req, res);

      expect(res.status).toHaveBeenCalledWith(302);
      const location = new URL((res.redirect as ReturnType<typeof vi.fn>).mock.calls[0]?.[0]);
      // No cf-ray → the historical LAN shape: strip the app's (single) label, Hub assumed at
      // the root of what remains.
      expect(location.origin).toBe('https://companionintelligence.com');
      expect(location.pathname).toBe('/api/auth/edge-sso');
      // The return address preserves the full forwarded URL, path and query included.
      expect(location.searchParams.get('redirect')).toBe('https://jellyfin-myorg.companionintelligence.com/dashboard?tab=2');
      expect(logger.debug).toHaveBeenCalledWith(
        'Unauthenticated Traefik forward auth request',
        expect.objectContaining({ host: 'jellyfin-myorg.companionintelligence.com' }),
      );
    });

    // `<label>.<tailnet>.ts.net`'s parent is the tailnet's suffix, not the Hub: the derived origin
    // above would send the visitor to `https://tail123.ts.net`, which is nothing.
    it("routes a visitor of a Tailscale Service to the Hub's tailnet dashboard, over HTTPS", async () => {
      forwardAuthSecrets.resolveAppUrnForHost.mockResolvedValue('memory:official' as never);
      const appFor = vi.spyOn(tailscaleServicesStore, 'appForServiceHost').mockReturnValue('memory:official' as never);
      const origin = vi.spyOn(tailscaleServicesStore, 'hubOrigin').mockReturnValue('https://desk.tail123.ts.net');
      try {
        const req = {
          user: undefined,
          headers: { 'x-forwarded-uri': '/chat?id=4', 'x-forwarded-proto': 'http', 'x-forwarded-host': 'memory.tail123.ts.net' },
        } as unknown as Request;
        const res = { status: vi.fn().mockReturnThis(), redirect: vi.fn(), clearCookie: vi.fn() } as unknown as Response;

        await authController.traefik(req, res);

        const location = new URL((res.redirect as ReturnType<typeof vi.fn>).mock.calls[0]?.[0]);
        expect(location.origin).toBe('https://desk.tail123.ts.net');
        expect(location.pathname).toBe('/api/auth/edge-sso');
        expect(location.searchParams.get('redirect')).toBe('https://memory.tail123.ts.net/chat?id=4');
      } finally {
        appFor.mockRestore();
        origin.mockRestore();
      }
    });

    it('routes a tunnel visitor to the PUBLIC hub origin with the app PUBLIC hostname as return address', async () => {
      // cf-ray marks the request as coming through Cloudflare: the forwarded `.ci.lan` host
      // identifies the app but does not resolve for the visitor — both sides of the redirect
      // must switch to public names.
      deviceRegistration.getFirstDeviceRegistration.mockResolvedValue({ hubSubdomain: 'hub-core-2-org', slug: 'org' } as never);
      config.getConfig.mockReturnValue({ domain: 'companionintelligence.com' } as never);
      forwardAuthSecrets.resolvePublicHostForHost.mockResolvedValue('importer-core-2-org.companionintelligence.com');
      const req = {
        user: undefined,
        headers: {
          'cf-ray': '8a1b2c3d4e5f-LAX',
          'x-forwarded-uri': '/files?dir=%2Fdata',
          'x-forwarded-proto': 'http',
          'x-forwarded-host': 'importer-core-2-org.ci.lan',
        },
      } as unknown as Request;
      const res = { status: vi.fn().mockReturnThis(), redirect: vi.fn(), clearCookie: vi.fn() } as unknown as Response;

      await authController.traefik(req, res);

      const location = new URL((res.redirect as ReturnType<typeof vi.fn>).mock.calls[0]?.[0]);
      expect(location.origin).toBe('https://hub-core-2-org.companionintelligence.com');
      expect(location.pathname).toBe('/api/auth/edge-sso');
      expect(location.searchParams.get('redirect')).toBe('https://importer-core-2-org.companionintelligence.com/files?dir=%2Fdata');
      expect(forwardAuthSecrets.resolvePublicHostForHost).toHaveBeenCalledWith('importer-core-2-org.ci.lan');
    });

    it('falls back to the LAN shape for a tunnel visitor when no public hub origin is registered', async () => {
      deviceRegistration.getFirstDeviceRegistration.mockResolvedValue(null as never);
      config.getConfig.mockReturnValue({ domain: 'example.com' } as never);
      forwardAuthSecrets.resolveAppUrnForHost.mockResolvedValue('importer:ci-marketplace' as never);
      const req = {
        user: undefined,
        headers: { 'cf-ray': 'abc-LAX', 'x-forwarded-uri': '/', 'x-forwarded-proto': 'http', 'x-forwarded-host': 'importer-org.ci.lan' },
      } as unknown as Request;
      const res = { status: vi.fn().mockReturnThis(), redirect: vi.fn(), clearCookie: vi.fn() } as unknown as Response;

      await authController.traefik(req, res);

      const location = new URL((res.redirect as ReturnType<typeof vi.fn>).mock.calls[0]?.[0]);
      expect(location.origin).toBe('http://ci.lan');
      expect(location.searchParams.get('redirect')).toBe('http://importer-org.ci.lan/');
    });

    it('does not 500 when device_registration lookup fails during tunnel forward-auth', async () => {
      // Regression: Postgres auth/connection errors used to escape resolvePublicHub as an
      // unhandled exception on GET /api/auth/traefik (Sentry CI-HUB-BACKEND-JD). Treat like
      // "no registration" so Traefik gets a redirect instead of a hard failure.
      deviceRegistration.getFirstDeviceRegistration.mockRejectedValue(
        Object.assign(new Error('Failed query: select ... from "device_registration" limit $1\nparams: 1'), {
          cause: new Error('password authentication failed for user "companion"'),
        }),
      );
      config.getConfig.mockReturnValue({ domain: 'example.com' } as never);
      forwardAuthSecrets.resolveAppUrnForHost.mockResolvedValue('nextcloud:ci-marketplace' as never);
      const req = {
        user: undefined,
        headers: {
          'cf-ray': 'a32648954da24bbb-BUF',
          'x-forwarded-uri': '/',
          'x-forwarded-proto': 'https',
          'x-forwarded-host': 'nextcloud-test-echolign.ci.lan',
        },
      } as unknown as Request;
      const res = { status: vi.fn().mockReturnThis(), redirect: vi.fn(), clearCookie: vi.fn() } as unknown as Response;

      await expect(authController.traefik(req, res)).resolves.toBeUndefined();

      expect(res.redirect).toHaveBeenCalled();
      const location = new URL((res.redirect as ReturnType<typeof vi.fn>).mock.calls[0]?.[0]);
      expect(location.origin).toBe('https://ci.lan');
      expect(logger.warn).toHaveBeenCalledWith('Failed to load device registration while resolving public Hub origin', expect.any(Error));
    });

    it('sends a tunnel visitor to the Hub login when the app has no public hostname to return to', async () => {
      // Registered appliance, but the host map cannot name a public address for this host (a
      // fresh install the map has not caught up with, a router created outside the app
      // lifecycle). Falling through to the LAN shape would hand a remote browser a
      // `.<localDomain>` origin it cannot resolve — a dead end with no way back.
      deviceRegistration.getFirstDeviceRegistration.mockResolvedValue({ hubSubdomain: 'hub-core-2-org', slug: 'org' } as never);
      config.getConfig.mockReturnValue({ domain: 'companionintelligence.com' } as never);
      forwardAuthSecrets.resolvePublicHostForHost.mockResolvedValue(null);
      const req = {
        user: undefined,
        headers: { 'cf-ray': 'ray-LAX', 'x-forwarded-uri': '/x', 'x-forwarded-proto': 'http', 'x-forwarded-host': 'brand-new-org.ci.lan' },
      } as unknown as Request;
      const res = { status: vi.fn().mockReturnThis(), redirect: vi.fn(), clearCookie: vi.fn() } as unknown as Response;

      await authController.traefik(req, res);

      expect(res.redirect).toHaveBeenCalledWith('https://hub-core-2-org.companionintelligence.com/login');
    });

    it('keeps the historical direct login redirect for a LAN host the app map does not know', async () => {
      // The edge-SSO hop answers a target its host map cannot vouch for with a JSON 400 — a dead
      // end for a browser. A router created outside the app lifecycle, or an app installed since
      // the last map rebuild, must therefore keep going straight to /login as it always has.
      forwardAuthSecrets.resolveAppUrnForHost.mockResolvedValue(null);
      const req = {
        user: undefined,
        headers: { 'x-forwarded-uri': '/panel', 'x-forwarded-proto': 'https', 'x-forwarded-host': 'legacy-router.ci.lan' },
      } as unknown as Request;
      const res = { status: vi.fn().mockReturnThis(), redirect: vi.fn(), clearCookie: vi.fn() } as unknown as Response;

      await authController.traefik(req, res);

      const location = new URL((res.redirect as ReturnType<typeof vi.fn>).mock.calls[0]?.[0]);
      expect(location.origin).toBe('https://ci.lan');
      expect(location.pathname).toBe('/login');
      expect(location.searchParams.get('redirect_url')).toBe('https://legacy-router.ci.lan/panel');
      expect(location.searchParams.get('app')).toBe('legacy-router');
    });

    it('refuses a request with no forwarded host instead of crashing', async () => {
      // The old code called host.split(...) on undefined — a 500 the visitor saw as a server
      // error. A forward-auth subrequest with no forwarded host has nothing to route back to.
      const req = { user: undefined, headers: { 'x-forwarded-uri': '/', 'x-forwarded-proto': 'https' } } as unknown as Request;
      const res = { status: vi.fn().mockReturnThis(), send: vi.fn(), redirect: vi.fn(), clearCookie: vi.fn() } as unknown as Response;

      await authController.traefik(req, res);

      expect(res.status).toHaveBeenCalledWith(401);
      expect(res.redirect).not.toHaveBeenCalled();
    });

    describe('app sessions planted by edge SSO', () => {
      const APP = 'importer:ci-marketplace';
      const APP_HOST = 'importer-core-2-org.companionintelligence.com';
      // One app answers on several names; a custom domain is another name for the same app.
      const APP_CUSTOM_DOMAIN = 'files.acme.example';
      const OTHER_APP_HOST = 'comfyui-core-2-org.companionintelligence.com';

      const appSessionReq = (host: string, { uri = '/files', headers = {} }: { uri?: string; headers?: Record<string, string> } = {}) =>
        ({
          user: undefined,
          headers: { 'x-forwarded-uri': uri, 'x-forwarded-proto': 'https', 'x-forwarded-host': host, ...headers },
          cookies: { 'ci-hub-app-sid': 'app-sid-1' },
        }) as unknown as Request;
      const makeRes = () =>
        ({ status: vi.fn().mockReturnThis(), send: vi.fn(), setHeader: vi.fn(), redirect: vi.fn(), clearCookie: vi.fn() }) as unknown as Response;
      const signedHeaders = (res: Response) => Object.fromEntries((res.setHeader as ReturnType<typeof vi.fn>).mock.calls);

      const memoryCache = () => {
        const store = new Map<string, string>();
        return {
          get: (key: string) => store.get(key),
          set: (key: string, value: string) => void store.set(key, value),
          del: (key: string) => void store.delete(key),
          getExpirationAt: (key: string) => (store.has(key) ? Date.now() + 60 * 60 * 1000 : null),
          getByPrefix: (prefix: string) => [...store.entries()].filter(([key]) => key.startsWith(prefix)).map(([key, val]) => ({ key, val })),
        };
      };

      beforeEach(() => {
        sessionManager.resolveAppSession.mockImplementation((id: string) =>
          id === 'app-sid-1' ? { userId: 7, parentSessionId: 'sid-1', appUrn: APP as never } : null,
        );
        forwardAuthSecrets.resolveAppUrnForHost.mockImplementation(async (host) => {
          if (host === APP_HOST || host === APP_CUSTOM_DOMAIN) return APP as never;
          return host === OTHER_APP_HOST ? ('comfyui:ci-marketplace' as never) : null;
        });
        forwardAuthSecrets.resolveForHost.mockResolvedValue({ secret: 'per-app-secret', appUrn: APP as never, source: 'app-env' });
        userRepository.getUserDtoById.mockResolvedValue({ id: 7, username: 'op@example.com' } as never);
      });

      it.each([
        ['its platform hostname', APP_HOST],
        ['its custom domain', APP_CUSTOM_DOMAIN],
      ])('signs as the app-session user on %s', async (_label, host) => {
        // Bound to the app rather than to a hostname: every name the app answers on resolves to its URN.
        const res = makeRes();

        await authController.traefik(appSessionReq(host), res);

        expect(sessionManager.resolveAppSession).toHaveBeenCalledWith('app-sid-1');
        expect(res.status).toHaveBeenCalledWith(200);
        const headers = signedHeaders(res);
        expect(headers['X-CI-Hub-User']).toBe('op@example.com');
        expect(headers['X-CI-Hub-User-Signature']).toBe(
          signForwardAuthUser('per-app-secret', 'op@example.com', Number(headers['X-CI-Hub-User-Timestamp'])),
        );
      });

      it("does not sign an app session on another app's host", async () => {
        // Minted for importer. comfyui is a legitimate app on the same appliance and still must not be
        // told importer's user: the request falls through to the ordinary unauthenticated handling.
        const res = makeRes();

        await authController.traefik(appSessionReq(OTHER_APP_HOST), res);

        expect(res.setHeader).not.toHaveBeenCalled();
        expect(forwardAuthSecrets.resolveForHost).not.toHaveBeenCalled();
        expect(userRepository.getUserDtoById).not.toHaveBeenCalled();
        expect(String((res.redirect as ReturnType<typeof vi.fn>).mock.calls[0]?.[0])).toContain('/api/auth/edge-sso');
      });

      it('does not sign on a host no app claims, even for a record that names no app', async () => {
        sessionManager.resolveAppSession.mockReturnValue({ userId: 7, parentSessionId: 'sid-1', appUrn: null } as never);
        const res = makeRes();

        await authController.traefik(appSessionReq('unmapped.ci.lan'), res);

        expect(res.setHeader).not.toHaveBeenCalled();
      });

      it('refuses a revoked operator on a live app session and sweeps their sessions', async () => {
        // `revokeOperator` normally takes the parent Hub session with it, and the app session follows. This is
        // the row refusing on its own — flipped without `revokeOperator`, or read before the sweep landed — so
        // the app session must not be the one credential that still signs for a person the appliance refuses.
        userRepository.getUserDtoById.mockResolvedValue({ id: 7, username: 'op@example.com', accessStatus: 'revoked' } as never);
        const res = makeRes();

        await authController.traefik(appSessionReq(APP_HOST), res);

        expect(sessionManager.destroyAllSessionsByUserId).toHaveBeenCalledWith(7);
        expect(res.setHeader).not.toHaveBeenCalled();
        expect(res.status).not.toHaveBeenCalledWith(200);
        // On to the ordinary unauthenticated handling, where the login `admitHubPerson` refuses them.
        expect(String((res.redirect as ReturnType<typeof vi.fn>).mock.calls[0]?.[0])).toContain('/api/auth/edge-sso');
      });

      it('stops signing once the parent Hub session is logged out', async () => {
        // A real SessionManager behind the mock, so what refuses the second request is the cascade from
        // the parent session rather than a stubbed null.
        const real = new SessionManager(memoryCache() as never);
        const parent = await real.createSession(7);
        const appSessionId = (await real.createAppSession(7, parent, APP as never)) as string;
        sessionManager.resolveAppSession.mockImplementation((id: string) => real.resolveAppSession(id));
        const req = { ...appSessionReq(APP_HOST), cookies: { 'ci-hub-app-sid': appSessionId } } as unknown as Request;

        const before = makeRes();
        await authController.traefik(req, before);
        expect(signedHeaders(before)['X-CI-Hub-User']).toBe('op@example.com');

        // What `AuthService.logout` does with the session it is handed.
        await real.deleteSession(parent);

        const after = makeRes();
        await authController.traefik(req, after);
        expect(after.setHeader).not.toHaveBeenCalled();
        expect(after.status).not.toHaveBeenCalledWith(200);
      });

      it('wins over a Bearer the app sends for itself, as the Hub session it replaces did', async () => {
        // Judged Bearer-first, an app's own token would be read as a Portal id_token and every call 401.
        config.get.mockImplementation((key: string) => (key === 'ciCloudUrl' ? 'https://hub.ci.computer' : (undefined as never)));
        vi.mocked(verifyPortalIdToken).mockClear();
        vi.mocked(verifyPortalIdToken).mockResolvedValue(null);
        const res = makeRes();

        await authController.traefik(appSessionReq(APP_HOST, { headers: { authorization: 'Bearer app.own.jwt' } }), res);

        expect(verifyPortalIdToken).not.toHaveBeenCalled();
        expect(res.status).toHaveBeenCalledWith(200);
        expect(signedHeaders(res)['X-CI-Hub-User']).toBe('op@example.com');
      });

      it("carries the user's identity to a public path such as Memory's hub-bridge", async () => {
        // `/api/authenticate/hub-bridge` aligns Memory's own session to the signed Hub identity; the
        // anonymous pass-through for public paths would hand it none.
        const res = makeRes();

        await authController.traefik(appSessionReq(APP_HOST, { uri: '/api/authenticate/hub-bridge' }), res);

        expect(res.status).toHaveBeenCalledWith(200);
        expect(signedHeaders(res)['X-CI-Hub-User']).toBe('op@example.com');
      });

      it('burns a lingering ticket on a request its app session already authenticates', async () => {
        // A second tab entering the flow after the first tab's consume planted the cookie. A ticket left
        // live stays a replayable session-planting credential for the rest of its TTL.
        cache.get.mockReturnValue(JSON.stringify({ sessionId: 'sid-1' }));
        const res = makeRes();

        await authController.traefik(appSessionReq(APP_HOST, { uri: '/home?cihub_sso=t-9' }), res);

        expect(cache.del).toHaveBeenCalledWith('edge_sso:t-9');
        expect(res.redirect).toHaveBeenCalledWith(`https://${APP_HOST}/home`);
        expect(sessionManager.createAppSession).not.toHaveBeenCalled();
      });

      it("reads the user's row once and serves repeat requests from the session-user cache", async () => {
        // Forward auth runs for every asset and call an app makes; a row read per request is load the
        // Hub session this replaces never put on the database.
        await authController.traefik(appSessionReq(APP_HOST), makeRes());
        await authController.traefik(appSessionReq(APP_HOST), makeRes());

        expect(userRepository.getUserDtoById).toHaveBeenCalledTimes(1);
      });

      it('answers 503 rather than 500 when the user row stays unreachable', async () => {
        const transient = Object.assign(new Error('getaddrinfo EAI_AGAIN ci-hub-db'), { code: 'EAI_AGAIN' });
        userRepository.getUserDtoById.mockRejectedValue(transient);

        await expect(authController.traefik(appSessionReq(APP_HOST), makeRes())).rejects.toMatchObject({ status: HttpStatus.SERVICE_UNAVAILABLE });
        expect(userRepository.getUserDtoById).toHaveBeenCalledTimes(3);
      });

      it('carries on unauthenticated when the user row fails for a non-transient reason', async () => {
        userRepository.getUserDtoById.mockRejectedValue(new Error('Failed query: select id from user'));
        const res = makeRes();

        await authController.traefik(appSessionReq(APP_HOST), res);

        expect(res.setHeader).not.toHaveBeenCalled();
        expect(String((res.redirect as ReturnType<typeof vi.fn>).mock.calls[0]?.[0])).toContain('/api/auth/edge-sso');
      });
    });
  });

  describe('traefik — edge-SSO ticket consume', () => {
    // The two names for one app. Through the tunnel the browser is on the PUBLIC host while
    // cloudflared rewrites Host to the LAN origin server name, so the consume hop sees LAN_HOST
    // for a ticket minted against APP_HOST — the case that must work, and the one earlier
    // fixtures hid by putting the public name in x-forwarded-host.
    const APP_HOST = 'importer-core-2-org.companionintelligence.com';
    const LAN_HOST = 'importer-core-2-org.ci.lan';
    const TARGET = `https://${APP_HOST}/files?dir=%2Fdata`;

    /** A request as it actually arrives through the tunnel: rewritten Host, hop proto http, cf-ray. */
    const tunnelReq = (uri: string) =>
      ({
        user: undefined,
        headers: { 'cf-ray': 'ray-LAX', 'x-forwarded-uri': uri, 'x-forwarded-proto': 'http', 'x-forwarded-host': LAN_HOST },
        cookies: {},
      }) as unknown as Request;

    const consumeRes = () =>
      ({
        status: vi.fn().mockReturnThis(),
        redirect: vi.fn(),
        clearCookie: vi.fn(),
        cookie: vi.fn(),
        send: vi.fn(),
        setHeader: vi.fn(),
      }) as unknown as Response;

    const APP = 'importer:ci-marketplace';

    const ticketFor = (over: Record<string, unknown> = {}) =>
      JSON.stringify({ sessionId: 'sid-1', targetHost: APP_HOST, targetUrl: TARGET, appUrn: APP, ...over });

    beforeEach(() => {
      config.get.mockImplementation((key: string) => {
        if (key === 'userSettings') return { experimental: { insecureCookie: false } } as never;
        return undefined as never;
      });
      config.getConfig.mockReturnValue({ domain: 'companionintelligence.com', localDomain: 'ci.lan' } as never);
      authService.getCookieDomain.mockImplementation((host?: string) => (host ? `.${host}` : undefined) as never);
      // The rewritten host resolves back to the app's public hostname.
      forwardAuthSecrets.resolvePublicHostForHost.mockResolvedValue(APP_HOST);
      // ...and the map vouches for it, so the edge-SSO hop will accept it as a redirect target.
      forwardAuthSecrets.resolveAppUrnForHost.mockResolvedValue(APP as never);
      deviceRegistration.getFirstDeviceRegistration.mockResolvedValue({ hubSubdomain: 'hub-core-2-org', slug: 'org' } as never);
      sessionManager.createAppSession.mockResolvedValue('app-sid-1');
    });

    it('accepts a ticket bound to the PUBLIC host when the tunnel presents the rewritten LAN host', async () => {
      cache.get.mockReturnValue(ticketFor());
      sessionManager.resolveSessionUserId.mockReturnValue(7 as never);
      const res = consumeRes();

      await authController.traefik(tunnelReq('/files?dir=%2Fdata&cihub_sso=t-123'), res);

      expect(cache.del).toHaveBeenCalledWith('edge_sso:t-123'); // single use, burned before acting
      // The ticket's user, derived from the ticket's session, for the app this host resolves to — and
      // that app session is what lands on the app host, never the Hub session itself. Traefik copies
      // every request header to the app, and the Hub session is a full Hub API credential.
      expect(sessionManager.createAppSession).toHaveBeenCalledWith(7, 'sid-1', APP);
      // Exact options: host-only (no Domain), so there is nothing for the browser to fail to match
      // against the forwarded `.ci.lan` name, and no sibling or child host shares it.
      expect(res.cookie).toHaveBeenCalledTimes(1);
      expect(res.cookie).toHaveBeenCalledWith('ci-hub-app-sid', 'app-sid-1', {
        httpOnly: true,
        secure: true,
        sameSite: 'lax',
        maxAge: 7 * 24 * 60 * 60 * 1000,
      });
      expect(authService.getCookieDomain).not.toHaveBeenCalled();
      // And the retry goes to the public URL — the `.ci.lan` name does not resolve for a remote
      // browser. Query encoding is preserved exactly.
      expect(res.redirect).toHaveBeenCalledWith(TARGET);
    });

    it('accepts a ticket on the LAN, where bound host and forwarded host coincide', async () => {
      const lanTarget = `http://${LAN_HOST}/files`;
      cache.get.mockReturnValue(ticketFor({ targetHost: LAN_HOST, targetUrl: lanTarget }));
      sessionManager.resolveSessionUserId.mockReturnValue(7 as never);
      const req = {
        user: undefined,
        headers: { 'x-forwarded-uri': '/files?cihub_sso=t-1', 'x-forwarded-proto': 'http', 'x-forwarded-host': LAN_HOST },
        cookies: {},
      } as unknown as Request;
      const res = consumeRes();

      await authController.traefik(req, res);

      expect(res.redirect).toHaveBeenCalledWith(lanTarget);
      // http on the LAN: the cookie must not be flagged Secure or the browser discards it.
      expect(res.cookie).toHaveBeenCalledWith('ci-hub-app-sid', 'app-sid-1', expect.objectContaining({ secure: false }));
    });

    it("binds the app session to the forwarded host's app when another app still claims the ticket's host", async () => {
      // Two app rows can hold one custom domain (a stopped app keeps its binding), and the host map keeps
      // whichever registers last, so the mint can record the stale holder. Every later request on this
      // origin resolves to the app Traefik routes it to: a session bound to the ticket's app would be
      // refused on each of them and loop the visitor to the mint cap.
      const STALE_APP = 'wordpress:ci-marketplace';
      cache.get.mockReturnValue(ticketFor({ appUrn: STALE_APP }));
      sessionManager.resolveSessionUserId.mockReturnValue(7 as never);
      forwardAuthSecrets.resolveAppUrnForHost.mockImplementation(async (host) => (host === LAN_HOST ? APP : STALE_APP) as never);
      const res = consumeRes();

      await authController.traefik(tunnelReq('/files?dir=%2Fdata&cihub_sso=t-123'), res);

      expect(forwardAuthSecrets.resolveAppUrnForHost).toHaveBeenCalledWith(LAN_HOST);
      expect(sessionManager.createAppSession).toHaveBeenCalledWith(7, 'sid-1', APP);
      expect(res.redirect).toHaveBeenCalledWith(TARGET);
    });

    it('plants nothing for a ticket bound to a different app', async () => {
      // The sibling's public host is not what this forwarded host resolves to, so the binding
      // must reject even though both are legitimate apps on this appliance.
      cache.get.mockReturnValue(ticketFor({ targetHost: 'other-core-2-org.companionintelligence.com' }));
      sessionManager.resolveSessionUserId.mockReturnValue(7 as never);
      const res = consumeRes();

      await authController.traefik(tunnelReq('/?cihub_sso=t-123'), res);

      expect(cache.del).toHaveBeenCalledWith('edge_sso:t-123'); // still burned
      expect(sessionManager.createAppSession).not.toHaveBeenCalled();
      expect(res.cookie).not.toHaveBeenCalled();
      const location = String((res.redirect as ReturnType<typeof vi.fn>).mock.calls[0]?.[0]);
      expect(location).toContain('/api/auth/edge-sso');
      expect(location).not.toContain('cihub_sso=');
    });

    it('plants nothing when the ticket outlived its session', async () => {
      cache.get.mockReturnValue(ticketFor({ sessionId: 'sid-dead' }));
      sessionManager.resolveSessionUserId.mockReturnValue(undefined as never);
      const res = consumeRes();

      await authController.traefik(tunnelReq('/?cihub_sso=t-123'), res);

      expect(sessionManager.createAppSession).not.toHaveBeenCalled();
      expect(res.cookie).not.toHaveBeenCalled();
      expect(String((res.redirect as ReturnType<typeof vi.fn>).mock.calls[0]?.[0])).toContain('/api/auth/edge-sso');
    });

    it('plants nothing for a ticket that names no app', async () => {
      // A ticket minted before tickets carried their app, or a malformed one: there is no app to scope
      // a session to, and a fresh mint is one redirect away.
      cache.get.mockReturnValue(ticketFor({ appUrn: undefined }));
      sessionManager.resolveSessionUserId.mockReturnValue(7 as never);
      const res = consumeRes();

      await authController.traefik(tunnelReq('/?cihub_sso=t-123'), res);

      expect(sessionManager.createAppSession).not.toHaveBeenCalled();
      expect(res.cookie).not.toHaveBeenCalled();
      expect(String((res.redirect as ReturnType<typeof vi.fn>).mock.calls[0]?.[0])).toContain('/api/auth/edge-sso');
    });

    it('plants nothing when no app session could be derived from the ticket session', async () => {
      // `createAppSession` refuses a parent with no life left — one that expired between the two reads.
      cache.get.mockReturnValue(ticketFor());
      sessionManager.resolveSessionUserId.mockReturnValue(7 as never);
      sessionManager.createAppSession.mockResolvedValue(null);
      const res = consumeRes();

      await authController.traefik(tunnelReq('/?cihub_sso=t-123'), res);

      expect(res.cookie).not.toHaveBeenCalled();
      expect(String((res.redirect as ReturnType<typeof vi.fn>).mock.calls[0]?.[0])).toContain('/api/auth/edge-sso');
    });

    it('treats an unknown ticket as a miss without a store write, and strips it from the return address', async () => {
      cache.get.mockReturnValue(undefined as never);
      const res = consumeRes();

      await authController.traefik(tunnelReq('/path?cihub_sso=forged'), res);

      // Unauthenticated endpoint: deleting on every miss would let a ticket flood force a
      // synchronous store write per bogus request (browser-handoff rationale).
      expect(cache.del).not.toHaveBeenCalled();
      expect(res.cookie).not.toHaveBeenCalled();
      const location = new URL((res.redirect as ReturnType<typeof vi.fn>).mock.calls[0]?.[0]);
      // A failed consume must not stack a second ticket onto the redirect target.
      expect(location.searchParams.get('redirect')).toBe(`https://${APP_HOST}/path`);
    });

    it('burns a lingering ticket when the request is already authenticated', async () => {
      // LAN fast path: the domain cookie authenticated the request before the ticket was ever
      // consumed. Leaving it live would keep a session-planting credential replayable from any
      // browser for the rest of its TTL.
      cache.get.mockReturnValue(ticketFor());
      const req = {
        user: { id: 1, username: 'op' },
        headers: { 'x-forwarded-uri': '/home?cihub_sso=t-9', 'x-forwarded-proto': 'https', 'x-forwarded-host': APP_HOST },
      } as unknown as Request;
      const res = consumeRes();

      await authController.traefik(req, res);

      expect(cache.del).toHaveBeenCalledWith('edge_sso:t-9');
      expect(res.status).toHaveBeenCalledWith(302);
      // ABSOLUTE. Traefik does not hand a forward-auth Location back untouched: it resolves a
      // relative value against the AUTH-SERVER address, so `/home` would reach the browser as
      // `http://ci-os-hub:5002/home` — an internal name it cannot resolve.
      expect(res.redirect).toHaveBeenCalledWith(`https://${APP_HOST}/home`);
      expect(forwardAuthSecrets.resolveForHost).not.toHaveBeenCalled();
    });

    it('does not write to the store for a lingering ticket that was never minted', async () => {
      // Same flood rationale as the unauthenticated miss below: an unconditional delete lets
      // anyone holding a session force a synchronous store write per request by appending a junk
      // `cihub_sso=` — on the endpoint that runs for EVERY request to EVERY app.
      cache.get.mockReturnValue(undefined as never);
      const req = {
        user: { id: 1, username: 'op' },
        headers: { 'x-forwarded-uri': '/home?cihub_sso=forged', 'x-forwarded-proto': 'https', 'x-forwarded-host': APP_HOST },
      } as unknown as Request;
      const res = consumeRes();

      await authController.traefik(req, res);

      expect(cache.del).not.toHaveBeenCalled();
      expect(res.redirect).toHaveBeenCalledWith(`https://${APP_HOST}/home`);
    });

    it('strips a lingering ticket to an address the REMOTE browser can reach, not the rewritten LAN name', async () => {
      // Reachable remotely whenever a ticket-bearing request finds the cookie already planted —
      // e.g. a second tab entering the flow while the first tab's consume was in flight. The
      // forwarded host is the tunnel-rewritten `.ci.lan` origin server name, which does not
      // resolve off the LAN, so the public hostname is the only usable return address.
      cache.get.mockReturnValue(ticketFor());
      const req = {
        user: { id: 1, username: 'op' },
        headers: { 'cf-ray': 'ray-LAX', 'x-forwarded-uri': '/home?cihub_sso=t-9', 'x-forwarded-proto': 'http', 'x-forwarded-host': LAN_HOST },
      } as unknown as Request;
      const res = consumeRes();

      await authController.traefik(req, res);

      expect(cache.del).toHaveBeenCalledWith('edge_sso:t-9');
      expect(res.redirect).toHaveBeenCalledWith(`https://${APP_HOST}/home`);
      expect(String((res.redirect as ReturnType<typeof vi.fn>).mock.calls[0]?.[0])).not.toContain(LAN_HOST);
    });

    it('serves the request instead of redirecting when no reachable return address is known', async () => {
      // Tunnel visitor whose forwarded host maps to no public hostname (host map behind a fresh
      // install, router created outside the app lifecycle). Neither candidate works: the `.ci.lan`
      // name does not resolve off the LAN, and a relative Location is the one shape Traefik
      // rewrites to its own internal address. The ticket is already burned, so tidying the URL is
      // cosmetic — keep the visitor on a page that works and let the stale param through.
      cache.get.mockReturnValue(ticketFor());
      forwardAuthSecrets.resolvePublicHostForHost.mockResolvedValue(null);
      forwardAuthSecrets.resolveForHost.mockResolvedValue({ secret: 's', appUrn: 'importer:ci-marketplace' as never, source: 'app-env' });
      const req = {
        user: { id: 1, username: 'op' },
        headers: { 'cf-ray': 'ray-LAX', 'x-forwarded-uri': '/home?cihub_sso=t-9', 'x-forwarded-proto': 'http', 'x-forwarded-host': LAN_HOST },
      } as unknown as Request;
      const res = consumeRes();

      await authController.traefik(req, res);

      expect(cache.del).toHaveBeenCalledWith('edge_sso:t-9'); // still burned
      expect(res.redirect).not.toHaveBeenCalled();
      expect(res.status).toHaveBeenCalledWith(200);
    });

    it('pins the stripped target to the app host so an authority-shaped request path cannot escape it', async () => {
      // `//evil.com/` is a legal origin-form request target that reaches us intact through Go and
      // Express, and a browser reads `Location: //evil.com/` as protocol-relative. Any session
      // holder clicking `https://<app>//evil.com/?cihub_sso=x` would otherwise leave the appliance.
      cache.get.mockReturnValue(undefined as never);
      const req = {
        user: { id: 1, username: 'op' },
        headers: { 'x-forwarded-uri': '//evil.com/pwn?cihub_sso=x', 'x-forwarded-proto': 'https', 'x-forwarded-host': APP_HOST },
      } as unknown as Request;
      const res = consumeRes();

      await authController.traefik(req, res);

      expect(new URL((res.redirect as ReturnType<typeof vi.fn>).mock.calls[0]?.[0]).hostname).toBe(APP_HOST);
      expect(res.redirect).toHaveBeenCalledWith(`https://${APP_HOST}/evil.com/pwn`);
    });

    it('strips only the ticket, leaving the rest of the query byte-for-byte', async () => {
      // Stripping via `searchParams.delete` re-serialises the WHOLE query — `%20`→`+`, `~`→`%7E`,
      // bare `flag`→`flag=`. This cleaned URI is the address the browser lands on, so that
      // corruption would reach the app on every burned or failed ticket.
      const req = {
        user: { id: 1, username: 'op' },
        headers: {
          'x-forwarded-uri': '/search?q=a%20b&s=~z&flag&cihub_sso=t-9',
          'x-forwarded-proto': 'https',
          'x-forwarded-host': APP_HOST,
        },
      } as unknown as Request;
      const res = consumeRes();

      await authController.traefik(req, res);

      expect(res.redirect).toHaveBeenCalledWith(`https://${APP_HOST}/search?q=a%20b&s=~z&flag`);
    });

    it('strips EVERY ticket occurrence while reading only the first as the ticket', async () => {
      // A surviving duplicate strands the visitor permanently, not just for an extra hop: the mint
      // builds its target from this cleaned URI and appends the fresh ticket at the END, while the
      // consume reads the FIRST — so the stale one is what every consume looks up. It misses,
      // falls through to another mint, and three rounds later the loop guard serves its 409.
      cache.get.mockReturnValue(ticketFor());
      const req = {
        user: { id: 1, username: 'op' },
        headers: {
          'x-forwarded-uri': '/files?cihub_sso=t-first&keep=1&cihub_sso=t-second',
          'x-forwarded-proto': 'https',
          'x-forwarded-host': APP_HOST,
        },
      } as unknown as Request;
      const res = consumeRes();

      await authController.traefik(req, res);

      expect(cache.del).toHaveBeenCalledWith('edge_sso:t-first');
      expect(res.redirect).toHaveBeenCalledWith(`https://${APP_HOST}/files?keep=1`);
    });

    it('does not treat an unrelated param that merely ends in the ticket name as a ticket', async () => {
      // `?xcihub_sso=1` substring-matches `cihub_sso=` but is a DIFFERENT param. Treating it as a
      // lingering ticket "cleans" the URL to an identical string and redirects to itself forever.
      const req = {
        user: { id: 1, username: 'op' },
        headers: { 'x-forwarded-uri': '/home?xcihub_sso=1', 'x-forwarded-proto': 'https', 'x-forwarded-host': APP_HOST },
      } as unknown as Request;
      const res = consumeRes();
      forwardAuthSecrets.resolveForHost.mockResolvedValue({ secret: 's', appUrn: 'importer:ci-marketplace' as never, source: 'app-env' });

      await authController.traefik(req, res);

      expect(res.redirect).not.toHaveBeenCalled();
      expect(res.status).toHaveBeenCalledWith(200); // signed pass-through, not a self-redirect
    });

    it('refuses a single-label forwarded host instead of crashing on an underivable hub origin', async () => {
      const req = {
        user: undefined,
        headers: { 'x-forwarded-uri': '/', 'x-forwarded-proto': 'http', 'x-forwarded-host': 'localhost' },
        cookies: {},
      } as unknown as Request;
      const res = consumeRes();

      await authController.traefik(req, res);

      expect(res.status).toHaveBeenCalledWith(401);
      expect(res.redirect).not.toHaveBeenCalled();
    });

    it.each([
      // Lopping a label off an IPv4 literal yields `0.0.5`, which `new URL` silently re-expands to
      // the unrelated host `0.0.0.5` — a redirect to a machine that does not exist, with nothing
      // in the logs. The documented `https://<ip>:8443` tailnet path is exactly this shape.
      ['10.0.0.5:8443'],
      // The IPv6 form is worse: `0.0.5]:8443` contains a forbidden host code point, so `new URL`
      // THROWS — a 500 out of the forward-auth hop, i.e. the crash the single-label guard exists
      // to prevent.
      ['[::ffff:10.0.0.5]:8443'],
    ])('refuses the IP literal %s instead of inventing a hub origin from its trailing octets', async (host) => {
      const req = {
        user: undefined,
        headers: { 'x-forwarded-uri': '/', 'x-forwarded-proto': 'https', 'x-forwarded-host': host },
        cookies: {},
      } as unknown as Request;
      const res = consumeRes();

      await authController.traefik(req, res);

      expect(res.status).toHaveBeenCalledWith(401);
      expect(res.redirect).not.toHaveBeenCalled();
    });

    it('preserves a nonstandard port in both the hub origin and the return address on the LAN', async () => {
      // The documented :8443 tailnet path. Deriving these from the port-stripped key sends both
      // to :443, where nothing answers.
      const req = {
        user: undefined,
        headers: { 'x-forwarded-uri': '/x', 'x-forwarded-proto': 'https', 'x-forwarded-host': `${LAN_HOST}:8443` },
        cookies: {},
      } as unknown as Request;
      const res = consumeRes();

      await authController.traefik(req, res);

      const location = new URL((res.redirect as ReturnType<typeof vi.fn>).mock.calls[0]?.[0]);
      expect(location.origin).toBe('https://ci.lan:8443');
      expect(location.searchParams.get('redirect')).toBe(`https://${LAN_HOST}:8443/x`);
    });

    it('passes an untouched query through to the return address without re-encoding it', async () => {
      // URLSearchParams round-tripping rewrites %20 to '+', '~' to %7E and bare flags to 'flag=',
      // corrupting signature-checked or strictly-parsed query strings on the way back to the app.
      const req = {
        user: undefined,
        headers: { 'x-forwarded-uri': '/search?q=a%20b&s=~z&flag', 'x-forwarded-proto': 'https', 'x-forwarded-host': APP_HOST },
        cookies: {},
      } as unknown as Request;
      const res = consumeRes();

      await authController.traefik(req, res);

      const location = new URL((res.redirect as ReturnType<typeof vi.fn>).mock.calls[0]?.[0]);
      expect(location.searchParams.get('redirect')).toBe(`https://${APP_HOST}/search?q=a%20b&s=~z&flag`);
    });
  });

  describe('edge-sso', () => {
    const APP_HOST = 'importer-core-2-org.companionintelligence.com';
    const TARGET = `https://${APP_HOST}/files?dir=%2Fdata`;

    const ssoRes = () =>
      ({
        status: vi.fn().mockReturnThis(),
        redirect: vi.fn(),
        clearCookie: vi.fn(),
        type: vi.fn().mockReturnThis(),
        send: vi.fn(),
      }) as unknown as Response;

    beforeEach(() => {
      config.getConfig.mockReturnValue({ localDomain: 'ci.lan' } as never);
      forwardAuthSecrets.resolveAppUrnForHost.mockResolvedValue('importer:ci-marketplace' as never);
    });

    it('rejects a target whose hostname no installed app claims', async () => {
      // The resolver host map is the allowlist: an exact membership check over this appliance's
      // own router hostnames, not a label heuristic — closing the open redirect.
      forwardAuthSecrets.resolveAppUrnForHost.mockResolvedValue(null);
      await expect(authController.edgeSso('https://evil.example.com/', { user: undefined } as never, ssoRes())).rejects.toThrow(
        'Unsupported edge SSO target',
      );
    });

    it('rejects a missing or unparsable target', async () => {
      await expect(authController.edgeSso(undefined, { user: undefined } as never, ssoRes())).rejects.toThrow();
      await expect(authController.edgeSso('not a url', { user: undefined } as never, ssoRes())).rejects.toThrow();
    });

    it('rejects loopback targets (local open never uses ticket SSO)', async () => {
      // ADR 001/002: localhost:{port} open must not mint a session-planting ticket.
      await expect(authController.edgeSso('http://localhost:3000/', { user: undefined } as never, ssoRes())).rejects.toThrow(
        'Unsupported edge SSO target',
      );
      await expect(authController.edgeSso('http://127.0.0.1:8080/files', { user: undefined } as never, ssoRes())).rejects.toThrow(
        'Unsupported edge SSO target',
      );
      expect(forwardAuthSecrets.resolveAppUrnForHost).not.toHaveBeenCalled();
    });

    it('rejects a repeated redirect param instead of minting for the comma-joined value', async () => {
      // Express hands a repeated query key to `@Query` as an ARRAY despite the `string | undefined`
      // annotation, and an array is truthy. `new URL(['https://app/', 'x'])` stringifies to
      // `https://app/,x`, whose hostname the allowlist vouches for — so this would mint a real
      // single-use ticket and bounce the browser to a corrupted path inside the app.
      await expect(authController.edgeSso([`https://${APP_HOST}/`, 'x'] as never, { user: undefined } as never, ssoRes())).rejects.toThrow();
    });

    it('allows plain http only under the appliance local domain', async () => {
      // LAN visitors legitimately arrive over http; a public sibling must never be handed a
      // downgraded scheme.
      await expect(authController.edgeSso(`http://${APP_HOST}/`, { user: undefined } as never, ssoRes())).rejects.toThrow();

      const res = ssoRes();
      const req = { user: undefined, headers: { 'x-forwarded-proto': 'http', 'x-forwarded-host': 'org.ci.lan' }, get: vi.fn() } as unknown as Request;
      await authController.edgeSso('http://importer-org.ci.lan/', req, res);
      expect(res.status).toHaveBeenCalledWith(302); // accepted → login redirect
    });

    const HUB_HEADERS = { 'x-forwarded-proto': 'https', 'x-forwarded-host': 'hub-core-2-org.companionintelligence.com' };
    const jsonRes = () => ({ status: vi.fn().mockReturnThis(), json: vi.fn(), redirect: vi.fn(), clearCookie: vi.fn() }) as unknown as Response;
    const jsonOf = (res: Response) => (res.json as ReturnType<typeof vi.fn>).mock.calls[0]?.[0];
    /** The Hub page's mint request: authenticated by its session token, which the middleware opened into `hubSessionId`. */
    const pageReq = (hubSessionId: string | undefined) =>
      ({
        user: hubSessionId ? { id: 1, username: 'op' } : undefined,
        hubSessionId,
        cookies: {},
        get: vi.fn(),
        headers: HUB_HEADERS,
      }) as unknown as Request;

    it('hands every navigation to the Hub page on this origin, which mints with its own token', async () => {
      const req = { user: undefined, headers: HUB_HEADERS, get: vi.fn() } as unknown as Request;
      const res = ssoRes();

      await authController.edgeSso(TARGET, req, res);

      const location = new URL((res.redirect as ReturnType<typeof vi.fn>).mock.calls[0]?.[0]);
      expect(location.origin).toBe('https://hub-core-2-org.companionintelligence.com');
      expect(location.pathname).toBe('/sso');
      expect(location.searchParams.get('redirect')).toBe(TARGET);
    });

    /*
     * The 2026-11-17 audit: the navigation carried `ci-hub-sid`, which every port on the Hub's host
     * receives, so an app holding it could have this route mint tickets for any other app.
     */
    it('mints nothing on the navigation, whatever session the request seems to carry', async () => {
      const req = {
        user: { id: 1, username: 'op' },
        hubSessionId: 'sid-9',
        cookies: { 'ci-hub-sid': 'sid-9' },
        get: vi.fn(),
        headers: HUB_HEADERS,
      } as unknown as Request;
      const res = ssoRes();

      await authController.edgeSso(TARGET, req, res);

      expect(new URL((res.redirect as ReturnType<typeof vi.fn>).mock.calls[0]?.[0]).pathname).toBe('/sso');
      expect(cache.set).not.toHaveBeenCalled();
    });

    it('builds an https page URL for a tunnel visitor even though the hop proto is http', async () => {
      // This endpoint is itself reached through the plain-HTTP tunnel entrypoint. An http page URL
      // would leave the visitor on the wrong origin, without the token its storage holds.
      const req = {
        user: undefined,
        headers: { 'cf-ray': 'ray-LAX', 'x-forwarded-proto': 'http', 'x-forwarded-host': 'hub-core-2-org.companionintelligence.com' },
        get: vi.fn(),
      } as unknown as Request;
      const res = ssoRes();

      await authController.edgeSso(TARGET, req, res);

      expect(new URL((res.redirect as ReturnType<typeof vi.fn>).mock.calls[0]?.[0]).protocol).toBe('https:');
    });

    it('refuses the page’s mint without a Hub session (a Bearer caller has none to hand off)', async () => {
      const req = { ...pageReq(undefined), user: { id: 1, username: 'op' } } as unknown as Request;

      await expect(authController.mintEdgeSsoTicket({ redirect: TARGET }, req, jsonRes())).rejects.toThrow('SYSTEM_ERROR_YOU_MUST_BE_LOGGED_IN');
      expect(cache.set).not.toHaveBeenCalled();
    });

    it('refuses the page’s mint for a target no installed app claims', async () => {
      forwardAuthSecrets.resolveAppUrnForHost.mockResolvedValue(null);

      await expect(authController.mintEdgeSsoTicket({ redirect: 'https://evil.example.com/' }, pageReq('sid-9'), jsonRes())).rejects.toThrow(
        'Unsupported edge SSO target',
      );
      await expect(authController.mintEdgeSsoTicket({ redirect: ['https://x/'] }, pageReq('sid-9'), jsonRes())).rejects.toThrow();
    });

    it('mints a host-bound single-use ticket and answers the app URL to go to', async () => {
      cache.get.mockReturnValue(undefined as never); // no prior mints
      const res = jsonRes();

      await authController.mintEdgeSsoTicket({ redirect: TARGET }, pageReq('sid-9'), res);

      const ticketCall = (cache.set as ReturnType<typeof vi.fn>).mock.calls.find(([key]) => String(key).startsWith('edge_sso:'));
      expect(ticketCall).toBeDefined();
      // The full target rides with the ticket: the consume hop cannot rebuild it from the
      // tunnel-rewritten forwarded host, which names the same app but is unreachable remotely.
      // So does the app that host resolves to, which is the only app the consumed ticket authenticates to.
      expect(JSON.parse(String(ticketCall?.[1]))).toEqual({
        sessionId: 'sid-9',
        targetHost: APP_HOST,
        targetUrl: TARGET,
        appUrn: 'importer:ci-marketplace',
      });
      expect(forwardAuthSecrets.resolveAppUrnForHost).toHaveBeenCalledWith(APP_HOST);
      expect(ticketCall?.[2]).toBe(60); // short-lived — the browser consumes it within one hop

      expect(res.status).toHaveBeenCalledWith(200);
      const location = new URL(jsonOf(res).url);
      expect(location.hostname).toBe(APP_HOST);
      expect(location.pathname).toBe('/files');
      expect(location.searchParams.get('dir')).toBe('/data');
      expect(location.searchParams.get('cihub_sso')).toBe(String(ticketCall?.[0]).slice('edge_sso:'.length));
    });

    it('appends the ticket without re-encoding the app query', async () => {
      // `searchParams.set` re-serializes the WHOLE query — `%20`→`+`, `~`→`%7E`, bare `flag`→`flag=`
      // — the same corruption parseForwardedUri avoids.
      cache.get.mockReturnValue(undefined as never);
      const res = jsonRes();

      await authController.mintEdgeSsoTicket({ redirect: `https://${APP_HOST}/search?q=a%20b&s=~z&flag` }, pageReq('sid-9'), res);

      const ticketCall = (cache.set as ReturnType<typeof vi.fn>).mock.calls.find(([key]) => String(key).startsWith('edge_sso:'));
      const ticket = String(ticketCall?.[0]).slice('edge_sso:'.length);
      expect(jsonOf(res).url).toBe(`https://${APP_HOST}/search?q=a%20b&s=~z&flag&cihub_sso=${ticket}`);
    });

    it('breaks the loop for a cookie-refusing browser instead of minting forever', async () => {
      cache.get.mockReturnValue('3' as never); // mint counter at the cap
      const res = jsonRes();

      await authController.mintEdgeSsoTicket({ redirect: TARGET }, pageReq('sid-9'), res);

      expect(res.status).toHaveBeenCalledWith(409);
      expect(jsonOf(res)).toEqual({ code: 'EDGE_SSO_COOKIES_REQUIRED' });
      expect((cache.set as ReturnType<typeof vi.fn>).mock.calls.every(([key]) => !String(key).startsWith('edge_sso:'))).toBe(true);
    });
  });

  describe('establishPortalMobileSession', () => {
    const req = {
      protocol: 'https',
      get: vi.fn((header: string) => (header === 'host' ? 'hub.example.com' : undefined)),
      headers: { authorization: 'Bearer portal.id.token', 'x-forwarded-proto': 'https', 'x-forwarded-host': 'hub.example.com' },
      cookies: {},
    } as unknown as Request;

    beforeEach(() => {
      config.get.mockImplementation((key: string) => {
        if (key === 'ciCloudUrl') return 'https://hub.ci.computer';
        if (key === 'userSettings') return { experimental: { insecureCookie: true } };
        return undefined as never;
      });
    });

    afterEach(() => {
      config.get.mockReset();
    });

    it('turns the cloud-connect id_token into a Hub session', async () => {
      vi.mocked(verifyPortalIdToken).mockResolvedValue({
        sub: 'portal-sub',
        email: 'demo-1@lifescope.io',
        name: 'Demo',
        emailVerified: true,
        issuer: 'https://hub.ci.computer',
        audiences: ['ci-hub'],
        client: 'ci-hub',
      });
      authService.admitHubPerson.mockResolvedValue({ id: 7 } as never);
      sessionManager.createSession.mockResolvedValue('sid-mobile' as never);
      const res = { cookie: vi.fn(), clearCookie: vi.fn() } as unknown as Response;

      await expect(authController.establishPortalMobileSession(req, res)).resolves.toEqual({
        sessionId: tokenFor('sid-mobile'),
        redirectPath: '/home',
      });
      // The mobile app signs in as ci-hub, so that is the only audience the verifier is given.
      expect(verifyPortalIdToken).toHaveBeenLastCalledWith(
        'portal.id.token',
        expect.objectContaining({ publicCiCloudUrl: 'https://hub.ci.computer', audiences: ['ci-hub'] }),
      );
      expect(authService.admitHubPerson).toHaveBeenCalledWith({
        issuer: 'https://hub.ci.computer',
        subject: 'portal-sub',
        email: 'demo-1@lifescope.io',
        emailVerified: true,
      });
      // No session cookie: it reached every app on the Hub's host. The body carries the signed token.
      expect(res.cookie).not.toHaveBeenCalled();
    });

    it('refuses an id_token whose email is not verified', async () => {
      vi.mocked(verifyPortalIdToken).mockResolvedValue({
        sub: 'portal-sub',
        email: 'demo-1@lifescope.io',
        name: null,
        emailVerified: false,
      });
      const res = { cookie: vi.fn(), clearCookie: vi.fn() } as unknown as Response;

      await expect(authController.establishPortalMobileSession(req, res)).rejects.toBeInstanceOf(UnauthorizedException);
      expect(authService.admitHubPerson).not.toHaveBeenCalled();
    });

    it.each([
      // Another appliance's sign-in token: a Memory receives a ci-server id_token when a person signs in to it.
      ['an id_token issued to another client', { audiences: ['ci-hub', 'ci-server'], client: 'ci-server' }],
      ['an id_token addressed to another appliance', { audiences: ['ci-hub', 'urn:ci:device:other-device'], client: 'ci-hub' }],
    ])('refuses %s', async (_label, addressing) => {
      vi.mocked(verifyPortalIdToken).mockResolvedValue({
        sub: 'portal-sub',
        email: 'demo-1@lifescope.io',
        name: null,
        emailVerified: true,
        ...addressing,
      });
      const res = { cookie: vi.fn() } as unknown as Response;

      await expect(authController.establishPortalMobileSession(req, res)).rejects.toBeInstanceOf(UnauthorizedException);
      expect(authService.admitHubPerson).not.toHaveBeenCalled();
    });

    it('accepts a ci-hub id_token addressed to this Hub', async () => {
      vi.mocked(verifyPortalIdToken).mockResolvedValue({
        sub: 'portal-sub',
        email: 'demo-1@lifescope.io',
        name: null,
        emailVerified: true,
        audiences: ['ci-hub', 'urn:ci:device:hub-device'],
        client: 'ci-hub',
      });
      authService.admitHubPerson.mockResolvedValue({ id: 7 } as never);
      sessionManager.createSession.mockResolvedValue('sid-mobile' as never);
      const res = { cookie: vi.fn(), clearCookie: vi.fn() } as unknown as Response;

      await expect(authController.establishPortalMobileSession(req, res)).resolves.toEqual({
        sessionId: tokenFor('sid-mobile'),
        redirectPath: '/home',
      });
    });

    // Every Hub signs people in as `ci-hub`, and a Hub's own browser sign-in receives the person's id_token:
    // unless Portal addressed it to this Hub, another Hub could turn it into a session here.
    describe("Portal's address on the id_token", () => {
      const claimsWith = (audiences: string[], applianceBinding: number | null) => ({
        sub: 'portal-sub',
        email: 'demo-1@lifescope.io',
        name: null,
        emailVerified: true,
        issuer: 'https://hub.ci.computer',
        audiences,
        client: 'ci-hub',
        applianceBinding,
      });
      beforeEach(() => {
        registration.getDeviceId.mockResolvedValue('this-hub');
        authService.admitHubPerson.mockResolvedValue({ id: 7 } as never);
        sessionManager.createSession.mockResolvedValue('sid-mobile' as never);
      });

      it.each([
        ['addressed to this Hub', ['ci-hub', 'urn:ci:device:this-hub'], 2],
        ['from a Portal older than addressing (no stamp)', ['ci-hub'], null],
        ['from a Portal at version 1, which addresses only Memory', ['ci-hub'], 1],
      ])('takes one %s', async (_label, audiences, binding) => {
        vi.mocked(verifyPortalIdToken).mockResolvedValue(claimsWith(audiences, binding));
        const res = { cookie: vi.fn(), clearCookie: vi.fn() } as unknown as Response;

        await expect(authController.establishPortalMobileSession(req, res)).resolves.toMatchObject({ redirectPath: '/home' });
      });

      it.each([
        ['addressed to another Hub', ['ci-hub', 'urn:ci:device:other-hub'], 2, 'addressed-elsewhere'],
        ['stamped and addressed to no Hub (what a Hub web sign-in receives)', ['ci-hub'], 2, 'unaddressed'],
      ])('refuses one %s', async (_label, audiences, binding, reason) => {
        vi.mocked(verifyPortalIdToken).mockResolvedValue(claimsWith(audiences, binding));
        const res = { cookie: vi.fn(), clearCookie: vi.fn() } as unknown as Response;

        await expect(authController.establishPortalMobileSession(req, res)).rejects.toBeInstanceOf(UnauthorizedException);
        expect(authService.admitHubPerson).not.toHaveBeenCalled();
        expect(JSON.stringify(logger.warn.mock.calls)).toContain(reason);
      });

      it('refuses one addressed to a Hub when this Hub cannot read its own device id, instead of failing with a 500', async () => {
        registration.getDeviceId.mockRejectedValue(new Error('no device id'));
        vi.mocked(verifyPortalIdToken).mockResolvedValue(claimsWith(['ci-hub', 'urn:ci:device:this-hub'], 2));
        const res = { cookie: vi.fn(), clearCookie: vi.fn() } as unknown as Response;

        await expect(authController.establishPortalMobileSession(req, res)).rejects.toBeInstanceOf(UnauthorizedException);
        expect(authService.admitHubPerson).not.toHaveBeenCalled();
      });
    });
  });

  describe('establishPortalDesktopSession', () => {
    const req = {
      protocol: 'https',
      get: vi.fn((header: string) => (header === 'host' ? 'hub.example.com' : undefined)),
      headers: {
        authorization: 'Bearer portal-access-token',
        'x-portal-id-token': 'portal.desktop.id-token',
        'x-forwarded-proto': 'https',
        'x-forwarded-host': 'hub.example.com',
      },
      cookies: {},
    } as unknown as Request;
    const signedInAs = (sub: string | null) =>
      vi
        .mocked(verifyPortalIdToken)
        .mockResolvedValue(sub === null ? null : { sub, email: 'demo-1@lifescope.io', name: null, emailVerified: true, client: 'ci-hub' });
    const userinfoFor = (subject: string) =>
      vi
        .mocked(fetchPortalUserinfo)
        .mockResolvedValue({ ok: true, email: 'demo-1@lifescope.io', subject, issuer: 'https://hub.ci.computer', status: 200 });

    beforeEach(() => {
      // Module-level mock, so its calls outlive a test unless cleared here.
      vi.mocked(fetchPortalUserinfo).mockReset();
      vi.mocked(verifyPortalIdToken).mockReset();
      signedInAs('portal-sub');
      config.get.mockImplementation((key: string) => {
        if (key === 'ciCloudUrl') return 'https://hub.ci.computer/';
        if (key === 'userSettings') return { experimental: { insecureCookie: true } };
        return undefined as never;
      });
    });

    it("turns the access token from the app's own Portal sign-in into a Hub session", async () => {
      vi.mocked(fetchPortalUserinfo).mockResolvedValue({
        ok: true,
        email: 'demo-1@lifescope.io',
        subject: 'portal-sub',
        issuer: 'https://hub.ci.computer',
        status: 200,
      });
      authService.admitHubPerson.mockResolvedValue({ id: 7 } as never);
      sessionManager.createSession.mockResolvedValue('sid-desktop' as never);
      const res = { cookie: vi.fn(), clearCookie: vi.fn() } as unknown as Response;

      await expect(authController.establishPortalDesktopSession(req, res)).resolves.toEqual({
        sessionId: tokenFor('sid-desktop'),
        redirectPath: '/home',
      });
      expect(fetchPortalUserinfo).toHaveBeenCalledWith({ publicPortalBaseUrl: 'https://hub.ci.computer', accessToken: 'portal-access-token' });
      expect(verifyPortalIdToken).toHaveBeenCalledWith('portal.desktop.id-token', expect.objectContaining({ audiences: ['ci-hub'] }));
      expect(authService.admitHubPerson).toHaveBeenCalledWith({
        issuer: 'https://hub.ci.computer',
        subject: 'portal-sub',
        email: 'demo-1@lifescope.io',
        emailVerified: true,
      });
      expect(sessionManager.createSession).toHaveBeenCalledWith(7);
      // No session cookie: it reached every app on the Hub's host. The body carries the signed token.
      expect(res.cookie).not.toHaveBeenCalled();
    });

    // An access token does not say which Portal client it was issued to: any client's token for the same
    // person (an app's, the extension's, Capture's) was a Hub sign-in on its own.
    it.each([
      ['no id_token comes with it', { 'x-portal-id-token': undefined }, 'portal-sub', 'no id_token came with it'],
      ["the id_token is not one Portal signed for the Hub's client", {}, null, "not one Portal signed for the Hub's client"],
      ['the id_token names someone else', {}, 'someone-else', 'name different people'],
    ])('refuses an access token alone when %s, and logs that', async (_label, headers, idSub, logged) => {
      userinfoFor('portal-sub');
      signedInAs(idSub);
      const res = { cookie: vi.fn(), clearCookie: vi.fn() } as unknown as Response;
      const sent = { ...req, headers: { ...req.headers, ...headers } } as unknown as Request;

      await expect(authController.establishPortalDesktopSession(sent, res)).rejects.toBeInstanceOf(UnauthorizedException);
      expect(logger.warn).toHaveBeenCalledWith(expect.stringMatching(`^Portal desktop session refused: .*${logged}`));
      expect(authService.admitHubPerson).not.toHaveBeenCalled();
      expect(sessionManager.createSession).not.toHaveBeenCalled();
    });

    it.each([
      ['addressed to this Hub', ['ci-hub', 'urn:ci:device:this-hub'], 2, true],
      ['from a Portal older than addressing (no stamp)', ['ci-hub'], null, true],
      ['addressed to another Hub', ['ci-hub', 'urn:ci:device:other-hub'], 2, false],
      ['stamped and addressed to no Hub', ['ci-hub'], 2, false],
    ])('decides on an id_token %s', async (_label, audiences, applianceBinding, admitted) => {
      userinfoFor('portal-sub');
      registration.getDeviceId.mockResolvedValue('this-hub');
      vi.mocked(verifyPortalIdToken).mockResolvedValue({
        sub: 'portal-sub',
        email: 'demo-1@lifescope.io',
        name: null,
        emailVerified: true,
        audiences,
        client: 'ci-hub',
        applianceBinding,
      });
      authService.admitHubPerson.mockResolvedValue({ id: 7 } as never);
      sessionManager.createSession.mockResolvedValue('sid-desktop' as never);
      const res = { cookie: vi.fn(), clearCookie: vi.fn() } as unknown as Response;

      const outcome = authController.establishPortalDesktopSession(req, res);
      if (admitted) {
        await expect(outcome).resolves.toMatchObject({ redirectPath: '/home' });
      } else {
        await expect(outcome).rejects.toBeInstanceOf(UnauthorizedException);
        expect(sessionManager.createSession).not.toHaveBeenCalled();
      }
    });

    it.each([
      ['issued to another client, with `ci-hub` among its audiences', { client: 'ci-server', emailVerified: true }, 'issued to another client'],
      ['issued to no client that can be named', { client: null, emailVerified: true }, 'issued to another client'],
      ['carrying an address Portal did not verify', { client: 'ci-hub', emailVerified: false }, 'address Portal did not verify'],
    ])('refuses an id_token %s, even when userinfo names the same person, and logs that', async (_label, claims, logged) => {
      userinfoFor('portal-sub');
      vi.mocked(verifyPortalIdToken).mockResolvedValue({ sub: 'portal-sub', email: 'demo-1@lifescope.io', name: null, ...claims });
      const res = { cookie: vi.fn(), clearCookie: vi.fn() } as unknown as Response;

      await expect(authController.establishPortalDesktopSession(req, res)).rejects.toBeInstanceOf(UnauthorizedException);
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining(logged));
      expect(authService.admitHubPerson).not.toHaveBeenCalled();
      expect(sessionManager.createSession).not.toHaveBeenCalled();
    });

    it('refuses an id_token addressed to a Hub when this Hub cannot read its own device id, instead of failing with a 500', async () => {
      userinfoFor('portal-sub');
      registration.getDeviceId.mockRejectedValue(new Error('no device id'));
      vi.mocked(verifyPortalIdToken).mockResolvedValue({
        sub: 'portal-sub',
        email: 'demo-1@lifescope.io',
        name: null,
        emailVerified: true,
        audiences: ['ci-hub', 'urn:ci:device:this-hub'],
        client: 'ci-hub',
        applianceBinding: 2,
      });
      const res = { cookie: vi.fn(), clearCookie: vi.fn() } as unknown as Response;

      await expect(authController.establishPortalDesktopSession(req, res)).rejects.toBeInstanceOf(UnauthorizedException);
      expect(sessionManager.createSession).not.toHaveBeenCalled();
    });

    it('refuses a request with no Bearer token, without asking Portal', async () => {
      const res = { cookie: vi.fn(), clearCookie: vi.fn() } as unknown as Response;
      const unsigned = { ...req, headers: {} } as unknown as Request;

      await expect(authController.establishPortalDesktopSession(unsigned, res)).rejects.toBeInstanceOf(UnauthorizedException);
      expect(fetchPortalUserinfo).not.toHaveBeenCalled();
      expect(authService.admitHubPerson).not.toHaveBeenCalled();
    });

    it('refuses when this Hub has no Portal configured, without asking Portal', async () => {
      config.get.mockImplementation((key: string) => {
        if (key === 'userSettings') return { experimental: { insecureCookie: true } };
        return undefined as never;
      });
      const res = { cookie: vi.fn(), clearCookie: vi.fn() } as unknown as Response;

      await expect(authController.establishPortalDesktopSession(req, res)).rejects.toBeInstanceOf(UnauthorizedException);
      expect(fetchPortalUserinfo).not.toHaveBeenCalled();
    });

    it.each([
      ['the Portal refused the token', { ok: false as const, reason: 'userinfo_failed' as const, status: 401 }, 'userinfo_failed, HTTP 401'],
      [
        'the Portal did not mark the address verified',
        { ok: false as const, reason: 'email_unverified' as const, status: 200 },
        'email_unverified, HTTP 200',
      ],
      ['the Portal gave no address', { ok: false as const, reason: 'missing_email' as const, status: 200 }, 'missing_email, HTTP 200'],
      ['the Portal did not answer', { ok: false as const, reason: 'network_error' as const, detail: 'ETIMEDOUT' }, 'network_error, ETIMEDOUT'],
    ])('refuses when %s, and logs what the Portal said', async (_label, userinfo, logged) => {
      vi.mocked(fetchPortalUserinfo).mockResolvedValue(userinfo);
      const res = { cookie: vi.fn(), clearCookie: vi.fn() } as unknown as Response;

      await expect(authController.establishPortalDesktopSession(req, res)).rejects.toBeInstanceOf(UnauthorizedException);
      expect(logger.warn).toHaveBeenCalledWith(`Portal desktop session refused: Portal's userinfo check failed (${logged})`);
      expect(authService.admitHubPerson).not.toHaveBeenCalled();
      expect(sessionManager.createSession).not.toHaveBeenCalled();
    });

    // The app shows this refusal in words. The Hub's log said nothing, so the owner of the Hub had no trace of it.
    it('logs a sign-in it could not admit, without the address or a token, and passes the refusal on', async () => {
      userinfoFor('portal-sub');
      const refusal = new TranslatableError('AUTH_ERROR_ORG_CHECK_UNAVAILABLE', {}, 503);
      authService.admitHubPerson.mockRejectedValue(refusal);
      const res = { cookie: vi.fn(), clearCookie: vi.fn() } as unknown as Response;

      await expect(authController.establishPortalDesktopSession(req, res)).rejects.toBe(refusal);
      expect(logger.warn).toHaveBeenCalledWith('Portal desktop session refused: AUTH_ERROR_ORG_CHECK_UNAVAILABLE', {
        portalEmailHash: expect.any(String),
      });
      const logged = JSON.stringify(logger.warn.mock.calls);
      for (const secret of ['demo-1@lifescope.io', 'portal-access-token', 'portal.desktop.id-token']) {
        expect(logged).not.toContain(secret);
      }
      expect(sessionManager.createSession).not.toHaveBeenCalled();
    });

    it('refuses a Portal answer that names no subject', async () => {
      vi.mocked(fetchPortalUserinfo).mockResolvedValue({
        ok: true,
        email: 'demo-1@lifescope.io',
        subject: null,
        issuer: null,
        status: 200,
      });
      const res = { cookie: vi.fn(), clearCookie: vi.fn() } as unknown as Response;

      await expect(authController.establishPortalDesktopSession(req, res)).rejects.toBeInstanceOf(UnauthorizedException);
      expect(authService.admitHubPerson).not.toHaveBeenCalled();
    });
  });

  describe('portalDesktopConfig', () => {
    it('returns the configured Portal origin without a trailing slash, and the device id the app names as resource', async () => {
      config.get.mockImplementation((key: string) => {
        if (key === 'ciCloudUrl') return 'https://hub.ci.computer/';
        return undefined as never;
      });
      registration.getDeviceId.mockResolvedValue('dev-123');

      await expect(authController.portalDesktopConfig()).resolves.toEqual({ portalUrl: 'https://hub.ci.computer', deviceId: 'dev-123' });
    });

    it('returns nulls when no Portal is configured and the device id cannot be read', async () => {
      registration.getDeviceId.mockRejectedValue(new Error('no id'));

      await expect(authController.portalDesktopConfig()).resolves.toEqual({ portalUrl: null, deviceId: null });
    });
  });

  describe('exchangePortalDesktopLogin', () => {
    it('returns the cached desktop handoff once, as a signed session token for the webview', async () => {
      cache.get.mockReturnValue(JSON.stringify({ sessionId: 'session-123', redirectPath: '/settings?tab=auth', userId: 1 }));
      sessionManager.resolveSessionUserId.mockReturnValue(1 as never);
      config.get.mockReturnValue({ experimental: { insecureCookie: true } });

      const req = {
        protocol: 'http',
        get: vi.fn((header: string) => (header === 'host' ? 'localhost:5005' : undefined)),
        headers: {},
        cookies: {},
      } as unknown as Request;
      const res = { cookie: vi.fn(), clearCookie: vi.fn() } as unknown as Response;

      await expect(authController.exchangePortalDesktopLogin(req, res, 'desktop-token')).resolves.toEqual({
        sessionId: tokenFor('session-123'),
        redirectPath: '/settings?tab=auth',
      });
      expect(cache.get).toHaveBeenCalledWith('portal_sso_desktop:desktop-token');
      expect(cache.del).toHaveBeenCalledWith('portal_sso_desktop:desktop-token');
      expect(res.cookie).not.toHaveBeenCalled();
    });

    it('mints a fresh session when the cached session id is gone', async () => {
      cache.get.mockReturnValue(JSON.stringify({ sessionId: 'session-stale', redirectPath: '/home', userId: 7 }));
      sessionManager.resolveSessionUserId.mockReturnValue(null as never);
      sessionManager.createSession.mockResolvedValue('session-fresh');
      config.get.mockReturnValue({ experimental: { insecureCookie: true } });

      const req = {
        protocol: 'http',
        get: vi.fn((header: string) => (header === 'host' ? 'localhost:5005' : undefined)),
        headers: {},
        cookies: {},
      } as unknown as Request;
      const res = { cookie: vi.fn(), clearCookie: vi.fn() } as unknown as Response;

      await expect(authController.exchangePortalDesktopLogin(req, res, 'desktop-token')).resolves.toEqual({
        sessionId: tokenFor('session-fresh'),
        redirectPath: '/home',
      });
      expect(sessionManager.createSession).toHaveBeenCalledWith(7);
    });
  });

  describe('refreshSession', () => {
    it('rotates the current session and returns a new id', async () => {
      authService.refreshSession.mockResolvedValue('session-next');
      config.get.mockReturnValue({ experimental: { insecureCookie: true } });

      // The middleware opened the presented token into `hubSessionId`; nothing else names the session.
      const req = { hubSessionId: 'session-old', cookies: {}, get: vi.fn(), headers: {} } as unknown as Request;
      const res = { cookie: vi.fn(), clearCookie: vi.fn() } as unknown as Response;

      const result = await authController.refreshSession(req, res);

      expect(authService.refreshSession).toHaveBeenCalledWith('session-old');
      expect(res.cookie).not.toHaveBeenCalled();
      expect(result.sessionId).toBe(tokenFor('session-next'));
      expect(result.issuedAt).toEqual(expect.any(Number));
    });
  });

  describe('portalCallback', () => {
    it('redirects desktop flows to the cihub error deep link instead of returning JSON', async () => {
      cache.get.mockReturnValue(
        JSON.stringify({
          codeVerifier: 'verifier',
          redirectUrl: null,
          hubOrigin: 'http://localhost:5002',
          desktop: true,
          binding: 'test-binding',
        }),
      );
      config.get.mockImplementation((key: string) =>
        key === 'userSettings' ? { experimental: { insecureCookie: false } } : 'https://hub.ci.computer',
      );
      vi.mocked(exchangePortalAuthorizationCode).mockResolvedValue({
        ok: true,
        accessToken: 'access-token',
        email: 'operator@example.com',
        emailVerified: true,
        subject: 'portal-user-1',
        issuer: 'https://hub.ci.computer',
      });
      authService.admitHubPerson.mockRejectedValue(new Error('bootstrap failed'));

      const req = {
        protocol: 'http',
        get: vi.fn((header: string) => (header === 'host' ? 'localhost:5002' : undefined)),
        headers: {},
        cookies: { [portalBindingCookieName('state-123')]: 'test-binding' },
      } as unknown as Request;
      const res = {
        redirect: vi.fn(),
        clearCookie: vi.fn(),
      } as unknown as Response;

      await authController.portalCallback(req, res, 'auth-code', 'state-123');

      expect(authService.admitHubPerson).toHaveBeenCalled();
      expect(res.redirect).toHaveBeenCalledWith('cihub://auth?error=callback_error');
    });

    it('logs why the code exchange got no answer from the Portal', async () => {
      cache.get.mockReturnValue(
        JSON.stringify({ codeVerifier: 'verifier', redirectUrl: null, hubOrigin: 'http://localhost:5002', binding: 'test-binding' }),
      );
      config.get.mockImplementation((key: string) =>
        key === 'userSettings' ? { experimental: { insecureCookie: false } } : 'https://hub.ci.computer',
      );
      vi.mocked(exchangePortalAuthorizationCode).mockResolvedValue({
        ok: false,
        reason: 'network_error',
        detail: 'ETIMEDOUT 192.0.2.10:443, ENETUNREACH [2001:db8::10]:443',
      });
      const req = {
        protocol: 'http',
        get: vi.fn((header: string) => (header === 'host' ? 'localhost:5002' : undefined)),
        headers: {},
        cookies: { [portalBindingCookieName('state-123')]: 'test-binding' },
      } as unknown as Request;
      const res = { redirect: vi.fn(), clearCookie: vi.fn() } as unknown as Response;

      await authController.portalCallback(req, res, 'auth-code', 'state-123');

      expect(logger.warn).toHaveBeenCalledWith(
        'Portal OAuth callback failed',
        expect.objectContaining({ reason: 'network_error', detail: 'ETIMEDOUT 192.0.2.10:443, ENETUNREACH [2001:db8::10]:443' }),
      );
    });

    it('redirects browser flows to the login page with a portal_error query param', async () => {
      cache.get.mockReturnValue(null);
      config.get.mockReturnValue('https://hub.ci.computer');

      const req = {
        protocol: 'http',
        get: vi.fn((header: string) => (header === 'host' ? 'localhost:5002' : undefined)),
        headers: {},
        cookies: { [portalBindingCookieName('state-123')]: 'test-binding' },
      } as unknown as Request;
      const res = {
        redirect: vi.fn(),
        clearCookie: vi.fn(),
      } as unknown as Response;

      await authController.portalCallback(req, res, 'auth-code', 'state-123');

      expect(res.redirect).toHaveBeenCalledWith('http://localhost:5002/login?portal_error=state_expired');
    });

    it('sends an HTML desktop handoff and does not return the Express response object', async () => {
      cache.get.mockReturnValue(
        JSON.stringify({
          codeVerifier: 'verifier',
          redirectUrl: null,
          hubOrigin: 'http://localhost:5005',
          desktop: true,
          binding: 'test-binding',
        }),
      );
      config.get.mockImplementation((key: string) => {
        if (key === 'ciCloudUrl') {
          return 'https://hub.ci.computer';
        }
        if (key === 'userSettings') {
          return { experimental: { insecureCookie: true } };
        }
        return '';
      });
      vi.mocked(exchangePortalAuthorizationCode).mockResolvedValue({
        ok: true,
        accessToken: 'access-token',
        email: 'operator@example.com',
        emailVerified: true,
        subject: 'portal-user-1',
        issuer: 'https://hub.ci.computer',
      });
      authService.admitHubPerson.mockResolvedValue({ id: 1, username: 'operator@example.com' } as never);
      sessionManager.createSession.mockResolvedValue('session-123');

      const req = {
        protocol: 'http',
        get: vi.fn((header: string) => (header === 'host' ? 'localhost:5005' : undefined)),
        headers: {},
        cookies: { [portalBindingCookieName('state-123')]: 'test-binding' },
      } as unknown as Request;
      const res = {
        redirect: vi.fn(),
        clearCookie: vi.fn(),
        cookie: vi.fn(),
        status: vi.fn().mockReturnThis(),
        setHeader: vi.fn(),
        send: vi.fn().mockReturnThis(),
      } as unknown as Response;

      const returned = await authController.portalCallback(req, res, 'auth-code', 'state-123');

      expect(returned).toBeUndefined();
      expect(res.send).toHaveBeenCalledWith(expect.stringContaining('cihub://auth?token='));
      expect(res.redirect).not.toHaveBeenCalled();
      expect(cache.set).toHaveBeenCalledWith(expect.stringMatching(/^portal_sso_desktop:/), expect.any(String), 60);
    });

    it('carries the app challenge onto the one-time code it hands the app', async () => {
      cache.get.mockReturnValue(
        JSON.stringify({
          codeVerifier: 'verifier',
          redirectUrl: null,
          hubOrigin: 'http://localhost:5005',
          desktop: true,
          binding: 'test-binding',
          appChallenge: 'c'.repeat(43),
        }),
      );
      config.get.mockImplementation((key: string) => {
        if (key === 'ciCloudUrl') {
          return 'https://hub.ci.computer';
        }
        if (key === 'userSettings') {
          return { experimental: { insecureCookie: true } };
        }
        return '';
      });
      vi.mocked(exchangePortalAuthorizationCode).mockResolvedValue({
        ok: true,
        accessToken: 'access-token',
        email: 'operator@example.com',
        emailVerified: true,
        subject: 'portal-user-1',
        issuer: 'https://hub.ci.computer',
      });
      authService.admitHubPerson.mockResolvedValue({ id: 1, username: 'operator@example.com' } as never);
      sessionManager.createSession.mockResolvedValue('session-123');

      const req = {
        protocol: 'http',
        get: vi.fn((header: string) => (header === 'host' ? 'localhost:5005' : undefined)),
        headers: {},
        cookies: { [portalBindingCookieName('state-123')]: 'test-binding' },
      } as unknown as Request;
      const res = {
        redirect: vi.fn(),
        clearCookie: vi.fn(),
        cookie: vi.fn(),
        status: vi.fn().mockReturnThis(),
        setHeader: vi.fn(),
        send: vi.fn().mockReturnThis(),
      } as unknown as Response;

      const returned = await authController.portalCallback(req, res, 'auth-code', 'state-123');

      expect(returned).toBeUndefined();
      expect(res.send).toHaveBeenCalledWith(expect.stringContaining('cihub://auth?token='));
      expect(res.redirect).not.toHaveBeenCalled();
      const codeCall = vi.mocked(cache.set).mock.calls.find(([key]) => typeof key === 'string' && key.startsWith('portal_sso_desktop:'));
      expect(JSON.parse(codeCall?.[1] as string)).toMatchObject({ appChallenge: 'c'.repeat(43) });
    });

    it('hands a loopback browser callback to the running Tauri app', async () => {
      cache.get.mockImplementation((key: string) => {
        if (key === 'portal_sso_desktop_present') {
          return '1';
        }
        return JSON.stringify({
          codeVerifier: 'verifier',
          redirectUrl: null,
          hubOrigin: 'http://localhost:5005',
          desktop: false,
          binding: 'test-binding',
        });
      });
      config.get.mockImplementation((key: string) => {
        if (key === 'ciCloudUrl') {
          return 'https://hub.ci.computer';
        }
        if (key === 'userSettings') {
          return { experimental: { insecureCookie: true } };
        }
        return '';
      });
      vi.mocked(exchangePortalAuthorizationCode).mockResolvedValue({
        ok: true,
        accessToken: 'access-token',
        email: 'operator@example.com',
        emailVerified: true,
        subject: 'portal-user-1',
        issuer: 'https://hub.ci.computer',
      });
      authService.admitHubPerson.mockResolvedValue({ id: 1, username: 'operator@example.com' } as never);
      sessionManager.createSession.mockResolvedValue('session-123');

      const req = {
        protocol: 'http',
        get: vi.fn((header: string) => (header === 'host' ? 'localhost:5005' : undefined)),
        headers: {},
        cookies: { [portalBindingCookieName('state-123')]: 'test-binding' },
      } as unknown as Request;
      const res = {
        redirect: vi.fn(),
        clearCookie: vi.fn(),
        cookie: vi.fn(),
        status: vi.fn().mockReturnThis(),
        setHeader: vi.fn(),
        send: vi.fn().mockReturnThis(),
      } as unknown as Response;

      await authController.portalCallback(req, res, 'auth-code', 'state-123');

      expect(res.send).toHaveBeenCalledWith(expect.stringContaining('cihub://auth?token='));
      expect(res.redirect).not.toHaveBeenCalled();
    });
  });

  describe('startPortalLogin', () => {
    it('redirects desktop start failures to the cihub error deep link when CI Cloud is not configured', async () => {
      config.get.mockReturnValue('');

      const req = {
        protocol: 'http',
        get: vi.fn((header: string) => (header === 'host' ? 'localhost:5002' : undefined)),
        headers: {},
      } as unknown as Request;
      const res = {
        redirect: vi.fn(),
        clearCookie: vi.fn(),
      } as unknown as Response;

      await authController.startPortalLogin(req, res, undefined, '1');

      expect(res.redirect).toHaveBeenCalledWith('cihub://auth?error=not_configured');
    });

    it('returns a browser sign-in on the public address to the browser while the desktop app is waiting', async () => {
      // A real store, so the PKCE state written by the start is what the callback reads back.
      const store = new Map<string, string>([['portal_sso_desktop_present', '1']]);
      cache.get.mockImplementation((key: string) => store.get(key));
      cache.set.mockImplementation((key: string, value: string) => {
        store.set(key, value);
      });
      cache.del.mockImplementation((key: string) => {
        store.delete(key);
      });
      config.get.mockImplementation((key: string) => {
        if (key === 'ciCloudUrl') {
          return 'https://hub.ci.computer';
        }
        if (key === 'userSettings') {
          return { experimental: { insecureCookie: true } };
        }
        return '';
      });
      vi.mocked(exchangePortalAuthorizationCode).mockResolvedValue({
        ok: true,
        accessToken: 'access-token',
        email: 'person@example.com',
        emailVerified: true,
        subject: 'portal-user-2',
        issuer: 'https://hub.ci.computer',
      });
      authService.admitHubPerson.mockResolvedValue({ id: 2, username: 'person@example.com' } as never);
      sessionManager.createSession.mockResolvedValue('session-456');

      const publicRequest = () =>
        ({
          protocol: 'http',
          headers: { 'x-forwarded-proto': 'https', 'x-forwarded-host': 'hub-device-org.example.com', 'cf-ray': '8c1f2e3d4a5b6c7d-AMS' },
          get: vi.fn((header: string) => (header === 'host' ? 'hub-device-org.example.com' : undefined)),
          cookies: {},
        }) as unknown as Request;
      const startRes = { redirect: vi.fn(), clearCookie: vi.fn(), cookie: vi.fn() } as unknown as Response;

      await authController.startPortalLogin(publicRequest(), startRes);

      const authorizeUrl = new URL(vi.mocked(startRes.redirect).mock.calls[0]?.[0] as unknown as string);
      const state = authorizeUrl.searchParams.get('state') ?? '';
      const callbackRes = {
        redirect: vi.fn(),
        clearCookie: vi.fn(),
        cookie: vi.fn(),
        status: vi.fn().mockReturnThis(),
        setHeader: vi.fn(),
        send: vi.fn().mockReturnThis(),
      } as unknown as Response;

      const startBinding = vi.mocked(startRes.cookie).mock.calls.find(([name]) => name === portalBindingCookieName(state))?.[1] as string;
      const callbackReq = {
        ...(publicRequest() as unknown as Record<string, unknown>),
        cookies: { [portalBindingCookieName(state)]: startBinding },
      } as unknown as Request;

      await authController.portalCallback(callbackReq, callbackRes, 'auth-code', state);

      expect(callbackRes.send).not.toHaveBeenCalled();
      expect(callbackRes.redirect).toHaveBeenCalledWith(signedInAt('https://hub-device-org.example.com/home'));
    });
  });

  describe('portal sign-in browser binding', () => {
    // The sign-in is tied to the browser that ran /start by a short-lived httpOnly cookie whose
    // value is also stored with the PKCE state. A callback that does not carry the same value back
    // cannot complete the sign-in, so a callback opened in another browser can neither finish the
    // flow nor replace the initiating browser's session.
    const STORED_BINDING = 'browser-binding-xyz';
    const BINDING_COOKIE = portalBindingCookieName('state-123');

    /** The `__Host-` name an https Hub gives one sign-in's binding cookie. */
    const hostPrefixedName = (state: string) => `__Host-${portalBindingCookieName(state)}`;

    /** The binding cookie `/start` set (either form), found by the state it put in the authorize URL. */
    const startedSignIn = (res: Response) => {
      const authorizeUrl = new URL(vi.mocked(res.redirect).mock.calls.at(-1)?.[0] as unknown as string);
      const state = authorizeUrl.searchParams.get('state') ?? '';
      const cookieCall = vi
        .mocked(res.cookie)
        .mock.calls.find(([name]) => name === portalBindingCookieName(state) || name === hostPrefixedName(state));
      return { state, cookieCall, name: cookieCall?.[0] as string | undefined };
    };

    /** Real cookie attributes (no insecure-cookie dev mode), with a Domain the session cookie would take. */
    const configWithRealCookies = (insecureCookie = false) => {
      authService.getCookieDomain.mockImplementation(((host?: string) => (host ? `.${host}` : undefined)) as never);
      config.get.mockImplementation((key: string) => {
        if (key === 'ciCloudUrl') {
          return 'https://hub.ci.computer';
        }
        if (key === 'userSettings') {
          return { experimental: { insecureCookie } };
        }
        return '';
      });
    };

    /** A request behind the Hub's proxy, over https or plain http, carrying `cookies`. */
    const proxiedRequest = (scheme: 'https' | 'http', cookies: Record<string, string> = {}) => {
      const host = scheme === 'https' ? 'hub.example.com' : 'ci.lan';
      return {
        protocol: 'http',
        headers: { 'x-forwarded-proto': scheme, 'x-forwarded-host': host },
        get: vi.fn((header: string) => (header === 'host' ? host : undefined)),
        cookies,
      } as unknown as Request;
    };

    const cachedStateWithBinding = () =>
      JSON.stringify({
        codeVerifier: 'verifier',
        redirectUrl: null,
        hubOrigin: 'http://localhost:5002',
        desktop: false,
        binding: STORED_BINDING,
      });

    const configWithPortal = () =>
      config.get.mockImplementation((key: string) => {
        if (key === 'ciCloudUrl') {
          return 'https://hub.ci.computer';
        }
        if (key === 'userSettings') {
          return { experimental: { insecureCookie: true } };
        }
        return '';
      });

    const callbackReqWithCookies = (cookies: Record<string, string>) =>
      ({
        protocol: 'http',
        get: vi.fn((header: string) => (header === 'host' ? 'localhost:5002' : undefined)),
        headers: {},
        cookies,
      }) as unknown as Request;

    const callbackRes = () =>
      ({
        redirect: vi.fn(),
        cookie: vi.fn(),
        clearCookie: vi.fn(),
        status: vi.fn().mockReturnThis(),
        setHeader: vi.fn(),
        send: vi.fn().mockReturnThis(),
      }) as unknown as Response;

    describe('binding the one-time code to the app that asked', () => {
      const verifier = 'v'.repeat(43);
      const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
      const localReq = () =>
        ({
          protocol: 'http',
          get: vi.fn((header: string) => (header === 'host' ? 'localhost:5002' : undefined)),
          headers: {},
        }) as unknown as Request;
      const storedState = () => {
        const call = vi.mocked(cache.set).mock.calls.find(([key]) => typeof key === 'string' && key.startsWith('portal_sso:'));

        return JSON.parse(call?.[1] as string) as { appChallenge?: string };
      };

      it('/start keeps the app challenge of a desktop or phone sign-in', async () => {
        configWithPortal();
        await authController.startPortalLogin(localReq(), callbackRes(), undefined, '1', undefined, challenge);

        expect(storedState().appChallenge).toBe(challenge);
      });

      it('/start ignores an app challenge on a browser sign-in, and a malformed one', async () => {
        configWithPortal();
        await authController.startPortalLogin(localReq(), callbackRes(), undefined, undefined, undefined, challenge);
        expect(storedState().appChallenge).toBeUndefined();

        vi.mocked(cache.set).mockClear();
        await authController.startPortalLogin(localReq(), callbackRes(), undefined, '1', undefined, 'short');
        expect(storedState().appChallenge).toBeUndefined();
      });

      const exchangeReq = () =>
        ({
          protocol: 'http',
          get: vi.fn((header: string) => (header === 'host' ? 'localhost:5005' : undefined)),
          headers: {},
          cookies: {},
        }) as unknown as Request;
      const exchangeRes = () => ({ cookie: vi.fn(), clearCookie: vi.fn() }) as unknown as Response;
      const boundCode = () =>
        cache.get.mockReturnValue(JSON.stringify({ sessionId: 'session-123', redirectPath: '/home', userId: 1, appChallenge: challenge }));

      it('redeems a bound code for the app holding its secret', async () => {
        boundCode();
        sessionManager.resolveSessionUserId.mockReturnValue(1 as never);
        config.get.mockReturnValue({ experimental: { insecureCookie: true } });

        await expect(authController.exchangePortalDesktopLogin(exchangeReq(), exchangeRes(), 'desktop-token', verifier)).resolves.toEqual({
          sessionId: tokenFor('session-123'),
          redirectPath: '/home',
        });
      });

      it.each([
        ['no secret', undefined],
        ['the wrong secret', 'w'.repeat(43)],
        ['the challenge itself', challenge],
      ])('refuses a bound code presented with %s, and burns it', async (_label, presented) => {
        boundCode();
        sessionManager.resolveSessionUserId.mockReturnValue(1 as never);

        await expect(authController.exchangePortalDesktopLogin(exchangeReq(), exchangeRes(), 'desktop-token', presented)).rejects.toThrow(
          'Invalid or expired desktop exchange token',
        );
        expect(cache.del).toHaveBeenCalledWith('portal_sso_desktop:desktop-token');
        expect(sessionManager.createSession).not.toHaveBeenCalled();
      });

      it('refuses an unbound code presented with an app secret, and burns it', async () => {
        cache.get.mockReturnValue(JSON.stringify({ sessionId: 'session-123', redirectPath: '/home', userId: 1 }));
        sessionManager.resolveSessionUserId.mockReturnValue(1 as never);

        await expect(authController.exchangePortalDesktopLogin(exchangeReq(), exchangeRes(), 'desktop-token', verifier)).rejects.toThrow(
          'Invalid or expired desktop exchange token',
        );
        expect(cache.del).toHaveBeenCalledWith('portal_sso_desktop:desktop-token');
        expect(cache.set).not.toHaveBeenCalledWith('portal_sso_desktop_done:desktop-token', expect.anything(), expect.anything());
        expect(sessionManager.createSession).not.toHaveBeenCalled();
      });

      it('still redeems an unbound code for an app that sends no secret', async () => {
        cache.get.mockReturnValue(JSON.stringify({ sessionId: 'session-123', redirectPath: '/home', userId: 1 }));
        sessionManager.resolveSessionUserId.mockReturnValue(1 as never);
        config.get.mockReturnValue({ experimental: { insecureCookie: true } });

        await expect(authController.exchangePortalDesktopLogin(exchangeReq(), exchangeRes(), 'desktop-token')).resolves.toEqual({
          sessionId: tokenFor('session-123'),
          redirectPath: '/home',
        });
      });
    });

    it('/start stores the binding with the state and drops the same value as a cookie', async () => {
      configWithPortal();

      const req = {
        protocol: 'http',
        get: vi.fn((header: string) => (header === 'host' ? 'localhost:5002' : undefined)),
        headers: {},
      } as unknown as Request;
      const res = { redirect: vi.fn(), clearCookie: vi.fn(), cookie: vi.fn() } as unknown as Response;

      await authController.startPortalLogin(req, res);

      const stateCall = vi.mocked(cache.set).mock.calls.find(([key]) => typeof key === 'string' && key.startsWith('portal_sso:'));
      expect(stateCall).toBeDefined();
      const storedBinding = (JSON.parse(stateCall?.[1] as string) as { binding?: string }).binding;
      expect(storedBinding).toBeTruthy();

      const { cookieCall } = startedSignIn(res);
      expect(cookieCall).toBeDefined();
      // The cookie carries the value stored with the state. It is httpOnly and scoped to the callback.
      expect(cookieCall?.[1]).toBe(storedBinding);
      expect(cookieCall?.[2]).toMatchObject({ httpOnly: true, sameSite: 'lax', path: '/api/auth/portal/callback' });
    });

    it('/start sets a __Host- binding cookie, Secure with Path=/ and no Domain, on an https Hub', async () => {
      // The default (non-insecureCookie) branch derives Secure from the request, like the session
      // cookie. Over https the cookie takes the `__Host-` prefix, which the browser only stores when
      // it is Secure, has Path=/ and no Domain, so no other host under the same parent domain can
      // set a cookie with this name.
      configWithRealCookies();
      const res = { redirect: vi.fn(), clearCookie: vi.fn(), cookie: vi.fn() } as unknown as Response;

      await authController.startPortalLogin(proxiedRequest('https'), res);

      const { state, cookieCall, name } = startedSignIn(res);
      expect(name).toBe(hostPrefixedName(state));
      expect(cookieCall?.[2]).toEqual({ httpOnly: true, sameSite: 'lax', path: '/', secure: true, maxAge: 600_000 });
      expect(portalBindingCookie(state, true)).toEqual({ name: hostPrefixedName(state), path: '/', secure: true });
    });

    it('/start sets the plain binding cookie on the callback path on a plain-http Hub', async () => {
      // The prefix needs Secure, which plain http cannot have, so http keeps the unprefixed name.
      configWithRealCookies();
      const res = { redirect: vi.fn(), clearCookie: vi.fn(), cookie: vi.fn() } as unknown as Response;

      await authController.startPortalLogin(proxiedRequest('http'), res);

      const { state, cookieCall, name } = startedSignIn(res);
      expect(name).toBe(portalBindingCookieName(state));
      expect(cookieCall?.[2]).toEqual({ httpOnly: true, sameSite: 'lax', path: '/api/auth/portal/callback', secure: false, maxAge: 600_000 });
    });

    it('uses the plain-http form in insecure-cookie mode, even over https', async () => {
      // Dev insecure-cookie mode drops Secure, and a `__Host-` cookie without Secure is never stored.
      configWithRealCookies(true);
      const res = { redirect: vi.fn(), clearCookie: vi.fn(), cookie: vi.fn() } as unknown as Response;

      await authController.startPortalLogin(proxiedRequest('https'), res);

      const { state, cookieCall, name } = startedSignIn(res);
      expect(name).toBe(portalBindingCookieName(state));
      expect(cookieCall?.[2]).toMatchObject({ path: '/api/auth/portal/callback', secure: false });
    });

    it('completes an https callback that carries the __Host- binding and clears that cookie', async () => {
      vi.mocked(exchangePortalAuthorizationCode).mockClear();
      configWithRealCookies();
      cache.get.mockReturnValue(
        JSON.stringify({
          codeVerifier: 'verifier',
          redirectUrl: null,
          hubOrigin: 'https://hub.example.com',
          desktop: false,
          binding: STORED_BINDING,
        }),
      );
      vi.mocked(exchangePortalAuthorizationCode).mockResolvedValue({
        ok: true,
        accessToken: 'access-token',
        email: 'operator@example.com',
        emailVerified: true,
        subject: 'portal-user-1',
        issuer: 'https://hub.ci.computer',
      });
      authService.admitHubPerson.mockResolvedValue({ id: 9, username: 'operator@example.com' } as never);
      sessionManager.createSession.mockResolvedValue('session-999');
      const res = callbackRes();

      await authController.portalCallback(
        proxiedRequest('https', { [hostPrefixedName('state-123')]: STORED_BINDING }),
        res,
        'auth-code',
        'state-123',
      );

      expect(exchangePortalAuthorizationCode).toHaveBeenCalled();
      expect(res.redirect).toHaveBeenCalledWith(signedInAt('https://hub.example.com/home'));
      // The binding cookie alone; a sign-in also clears the `ci-hub-sid` an older Hub planted.
      expect(vi.mocked(res.clearCookie).mock.calls.filter(([name]) => name !== 'ci-hub-sid')).toHaveLength(1);
      expect(res.clearCookie).toHaveBeenCalledWith(hostPrefixedName('state-123'), { httpOnly: true, sameSite: 'lax', path: '/', secure: true });
    });

    it('refuses an https callback whose binding arrives only under the plain name', async () => {
      // Any host under the same parent domain can set a cookie with the plain name for that parent,
      // so over https only the `__Host-` name counts, whatever value the plain one holds.
      vi.mocked(exchangePortalAuthorizationCode).mockReset();
      configWithRealCookies();
      cache.get.mockReturnValue(
        JSON.stringify({
          codeVerifier: 'verifier',
          redirectUrl: null,
          hubOrigin: 'https://hub.example.com',
          desktop: false,
          binding: STORED_BINDING,
        }),
      );
      const res = callbackRes();

      await authController.portalCallback(
        proxiedRequest('https', { [portalBindingCookieName('state-123')]: STORED_BINDING }),
        res,
        'auth-code',
        'state-123',
      );

      expect(exchangePortalAuthorizationCode).not.toHaveBeenCalled();
      expect(sessionManager.createSession).not.toHaveBeenCalled();
      expect(res.redirect).toHaveBeenCalledWith('https://hub.example.com/login?portal_error=state_expired');
      // Only the cookie this scheme sets is cleared.
      // The binding cookie alone; a sign-in also clears the `ci-hub-sid` an older Hub planted.
      expect(vi.mocked(res.clearCookie).mock.calls.filter(([name]) => name !== 'ci-hub-sid')).toHaveLength(1);
      expect(res.clearCookie).toHaveBeenCalledWith(hostPrefixedName('state-123'), expect.objectContaining({ path: '/', secure: true }));
    });

    it.each([
      ['https at /start, http at the callback', 'https', 'http'],
      ['http at /start, https at the callback', 'http', 'https'],
    ] as const)('refuses a sign-in whose scheme changed between /start and the callback (%s)', async (_label, startScheme, callbackScheme) => {
      // A proxy that forwards the protocol for one request and not the other. The callback reads only
      // the name its own scheme gives, so the cookie /start set is not found and the sign-in fails closed.
      vi.mocked(exchangePortalAuthorizationCode).mockReset();
      const store = new Map<string, string>();
      cache.get.mockImplementation((key: string) => store.get(key));
      cache.set.mockImplementation((key: string, value: string) => {
        store.set(key, value);
      });
      cache.del.mockImplementation((key: string) => {
        store.delete(key);
      });
      configWithRealCookies();
      const startRes = { redirect: vi.fn(), clearCookie: vi.fn(), cookie: vi.fn() } as unknown as Response;
      await authController.startPortalLogin(proxiedRequest(startScheme), startRes);
      const { state, name, cookieCall } = startedSignIn(startRes);
      const res = callbackRes();

      await authController.portalCallback(proxiedRequest(callbackScheme, { [name as string]: cookieCall?.[1] as string }), res, 'auth-code', state);

      expect(exchangePortalAuthorizationCode).not.toHaveBeenCalled();
      expect(sessionManager.createSession).not.toHaveBeenCalled();
      expect(vi.mocked(res.redirect).mock.calls[0]?.[0]).toContain('/login?portal_error=state_expired');
    });

    it('keeps the binding cookie host-only and unflagged on a plain-http LAN Hub at the domain root', async () => {
      // The session cookie on `ci.lan` is `Domain=.ci.lan` so every `<app>.ci.lan` shares it. The
      // binding must not follow it there: the callback always returns to the host that served
      // /start, so no app host has any use for it. Over plain http a Secure flag would make the
      // browser drop the cookie and fail every sign-in.
      config.get.mockImplementation((key: string) => {
        if (key === 'ciCloudUrl') {
          return 'https://hub.ci.computer';
        }
        if (key === 'userSettings') {
          return { experimental: { insecureCookie: false } };
        }
        return '';
      });
      authService.getCookieDomain.mockImplementation(((host?: string) => (host ? `.${host}` : undefined)) as never);

      const lanRequest = () =>
        ({
          protocol: 'http',
          headers: { 'x-forwarded-proto': 'http', 'x-forwarded-host': 'ci.lan' },
          get: vi.fn((header: string) => (header === 'host' ? 'ci.lan' : undefined)),
          cookies: {},
        }) as unknown as Request;
      const startRes = { redirect: vi.fn(), clearCookie: vi.fn(), cookie: vi.fn() } as unknown as Response;

      await authController.startPortalLogin(lanRequest(), startRes);

      const { state, cookieCall } = startedSignIn(startRes);
      expect(cookieCall?.[2]).toMatchObject({ httpOnly: true, sameSite: 'lax', path: '/api/auth/portal/callback', secure: false });
      expect(cookieCall?.[2]).not.toHaveProperty('domain');

      // The callback clears it with the same attributes, or the browser would keep it.
      const stateCall = vi.mocked(cache.set).mock.calls.find(([key]) => key === `portal_sso:${state}`);
      cache.get.mockReturnValue(stateCall?.[1] as string);
      const callbackRes = { redirect: vi.fn(), cookie: vi.fn(), clearCookie: vi.fn() } as unknown as Response;
      await authController.portalCallback(lanRequest(), callbackRes, 'auth-code', state);

      const clearCall = vi.mocked(callbackRes.clearCookie).mock.calls.find(([name]) => name === portalBindingCookieName(state));
      expect(clearCall?.[1]).toMatchObject({ httpOnly: true, sameSite: 'lax', path: '/api/auth/portal/callback', secure: false });
      expect(clearCall?.[1]).not.toHaveProperty('domain');
    });

    it('refuses a callback that carries no binding cookie, before any code exchange', async () => {
      vi.mocked(exchangePortalAuthorizationCode).mockReset();
      cache.get.mockReturnValue(cachedStateWithBinding());
      configWithPortal();

      const req = callbackReqWithCookies({});
      const res = callbackRes();

      await authController.portalCallback(req, res, 'auth-code', 'state-123');

      expect(exchangePortalAuthorizationCode).not.toHaveBeenCalled();
      expect(authService.admitHubPerson).not.toHaveBeenCalled();
      expect(sessionManager.createSession).not.toHaveBeenCalled();
      expect(res.clearCookie).toHaveBeenCalledWith(BINDING_COOKIE, expect.any(Object));
      expect(res.redirect).toHaveBeenCalledWith('http://localhost:5002/login?portal_error=state_expired');
    });

    it('refuses a callback whose binding cookie does not match the stored value', async () => {
      vi.mocked(exchangePortalAuthorizationCode).mockReset();
      cache.get.mockReturnValue(cachedStateWithBinding());
      configWithPortal();

      const req = callbackReqWithCookies({ [BINDING_COOKIE]: 'some-other-browser' });
      const res = callbackRes();

      await authController.portalCallback(req, res, 'auth-code', 'state-123');

      expect(exchangePortalAuthorizationCode).not.toHaveBeenCalled();
      expect(sessionManager.createSession).not.toHaveBeenCalled();
      expect(res.clearCookie).toHaveBeenCalledWith(BINDING_COOKIE, expect.any(Object));
      expect(res.redirect).toHaveBeenCalledWith('http://localhost:5002/login?portal_error=state_expired');
    });

    it('completes a callback whose binding cookie matches and clears the cookie on success', async () => {
      // A module-level mock: clear the calls earlier tests made so the assertion below is about this one.
      vi.mocked(exchangePortalAuthorizationCode).mockClear();
      cache.get.mockReturnValue(cachedStateWithBinding());
      configWithPortal();
      vi.mocked(exchangePortalAuthorizationCode).mockResolvedValue({
        ok: true,
        accessToken: 'access-token',
        email: 'operator@example.com',
        emailVerified: true,
        subject: 'portal-user-1',
        issuer: 'https://hub.ci.computer',
      });
      authService.admitHubPerson.mockResolvedValue({ id: 9, username: 'operator@example.com' } as never);
      sessionManager.createSession.mockResolvedValue('session-999');

      const req = callbackReqWithCookies({ [BINDING_COOKIE]: STORED_BINDING });
      const res = callbackRes();

      await authController.portalCallback(req, res, 'auth-code', 'state-123');

      expect(exchangePortalAuthorizationCode).toHaveBeenCalled();
      expect(sessionManager.createSession).toHaveBeenCalledWith(9);
      // Session cookie set, binding cookie cleared.
      expect(res.cookie).not.toHaveBeenCalledWith('ci-hub-sid', expect.anything(), expect.anything());
      expect(res.clearCookie).toHaveBeenCalledWith(BINDING_COOKIE, expect.any(Object));
      expect(res.redirect).toHaveBeenCalledWith(signedInAt('http://localhost:5002/home'));
    });

    it('refuses a binding that only another sign-in in this browser holds', async () => {
      vi.mocked(exchangePortalAuthorizationCode).mockReset();
      cache.get.mockReturnValue(cachedStateWithBinding());
      configWithPortal();

      const req = callbackReqWithCookies({ [portalBindingCookieName('state-other')]: STORED_BINDING });
      const res = callbackRes();

      await authController.portalCallback(req, res, 'auth-code', 'state-123');

      expect(exchangePortalAuthorizationCode).not.toHaveBeenCalled();
      // Only this state's cookie is cleared; the other sign-in keeps its binding.
      // The binding cookie alone; a sign-in also clears the `ci-hub-sid` an older Hub planted.
      expect(vi.mocked(res.clearCookie).mock.calls.filter(([name]) => name !== 'ci-hub-sid')).toHaveLength(1);
      expect(res.clearCookie).toHaveBeenCalledWith(BINDING_COOKIE, expect.any(Object));
      expect(res.redirect).toHaveBeenCalledWith('http://localhost:5002/login?portal_error=state_expired');
    });

    it.each([
      ['in the order they started, over https', false, 'https'],
      ['in reverse order, over https', true, 'https'],
      ['in the order they started, over http', false, 'http'],
      ['in reverse order, over http', true, 'http'],
    ] as const)('lets two sign-ins started in one browser both complete %s', async (_label, reverse, scheme) => {
      // A desktop sign-in button clicked twice opens two browser tabs, so two /start requests run
      // before either callback. Neither may overwrite or clear the other's binding.
      const store = new Map<string, string>();
      cache.get.mockImplementation((key: string) => store.get(key));
      cache.set.mockImplementation((key: string, value: string) => {
        store.set(key, value);
      });
      cache.del.mockImplementation((key: string) => {
        store.delete(key);
      });
      configWithRealCookies();
      vi.mocked(exchangePortalAuthorizationCode).mockResolvedValue({
        ok: true,
        accessToken: 'access-token',
        email: 'operator@example.com',
        emailVerified: true,
        subject: 'portal-user-1',
        issuer: 'https://hub.ci.computer',
      });
      authService.admitHubPerson.mockResolvedValue({ id: 9, username: 'operator@example.com' } as never);
      sessionManager.createSession.mockResolvedValue('session-999');

      const firstStart = { redirect: vi.fn(), clearCookie: vi.fn(), cookie: vi.fn() } as unknown as Response;
      const secondStart = { redirect: vi.fn(), clearCookie: vi.fn(), cookie: vi.fn() } as unknown as Response;
      await authController.startPortalLogin(proxiedRequest(scheme), firstStart);
      await authController.startPortalLogin(proxiedRequest(scheme), secondStart);

      const first = startedSignIn(firstStart);
      const second = startedSignIn(secondStart);
      expect(first.state).not.toBe(second.state);
      const expectedName = (state: string) => (scheme === 'https' ? hostPrefixedName(state) : portalBindingCookieName(state));
      expect(first.name).toBe(expectedName(first.state));
      const jar: Record<string, string> = {
        [first.name as string]: first.cookieCall?.[1] as string,
        [second.name as string]: second.cookieCall?.[1] as string,
      };

      for (const signIn of reverse ? [second, first] : [first, second]) {
        const res = callbackRes();
        await authController.portalCallback(proxiedRequest(scheme, { ...jar }), res, 'auth-code', signIn.state);

        expect(res.redirect).toHaveBeenCalledWith(signedInAt(scheme === 'https' ? 'https://hub.example.com/home' : 'http://ci.lan/home'));
        // The hand-off cookie the page checks the fragment against: `__Host-` over https, so no other
        // host can plant one, and holding exactly the value the fragment carries.
        const handoff = vi.mocked(res.cookie).mock.calls.find(([name]) => String(name).endsWith('ci-hub-handoff'));
        expect(handoff?.[0]).toBe(scheme === 'https' ? '__Host-ci-hub-handoff' : 'ci-hub-handoff');
        expect(handoff?.[2]).toMatchObject({ secure: scheme === 'https', path: '/', httpOnly: false });
        const landed = new URL(vi.mocked(res.redirect).mock.calls[0]?.[0] as unknown as string);
        expect(new URLSearchParams(landed.hash.slice(1)).get('ci_hub_nonce')).toBe(handoff?.[1]);
        // Each callback clears only its own binding, so the other sign-in's cookie survives it.
        // The binding cookie alone; a sign-in also clears the `ci-hub-sid` an older Hub planted.
        expect(vi.mocked(res.clearCookie).mock.calls.filter(([name]) => name !== 'ci-hub-sid')).toHaveLength(1);
        expect(res.clearCookie).toHaveBeenCalledWith(expectedName(signIn.state), expect.any(Object));
        delete jar[signIn.name as string];
      }
    });

    it('clears the binding cookie when the sign-in fails after the binding matched', async () => {
      cache.get.mockReturnValue(cachedStateWithBinding());
      configWithPortal();
      vi.mocked(exchangePortalAuthorizationCode).mockResolvedValue({ ok: false, reason: 'network_error', detail: 'ETIMEDOUT' });

      const req = callbackReqWithCookies({ [BINDING_COOKIE]: STORED_BINDING });
      const res = callbackRes();

      await authController.portalCallback(req, res, 'auth-code', 'state-123');

      expect(sessionManager.createSession).not.toHaveBeenCalled();
      expect(res.clearCookie).toHaveBeenCalledWith(BINDING_COOKIE, expect.any(Object));
      expect(res.redirect).toHaveBeenCalledWith('http://localhost:5002/login?portal_error=callback_error');
    });
  });

  describe('portalSessionHint', () => {
    /** The desktop app's window: served from the Hub's published port on loopback, with no proxy in between. */
    const desktopWindowRequest = (overrides: Record<string, unknown> = {}) =>
      ({
        protocol: 'http',
        ip: '172.18.0.1',
        socket: { remoteAddress: '172.18.0.1' },
        headers: { host: '127.0.0.1:5002' },
        get: vi.fn((header: string) => (header === 'host' ? '127.0.0.1:5002' : undefined)),
        ...overrides,
      }) as unknown as Request;

    /**
     * A visitor on the Hub's public address. The tunnel passes their own X-Forwarded-Host through.
     * `ip` is a private bridge address. Requests for the Hub's own hostname arrive through the host,
     * which is not a trusted hop, so Express reports the bridge and only the tunnel's headers refuse them.
     */
    const tunnelVisitorRequest = () =>
      ({
        protocol: 'http',
        ip: '10.20.0.2',
        socket: { remoteAddress: '10.20.0.2' },
        headers: {
          host: 'hub-device-org.example.com',
          'x-forwarded-host': 'localhost:5002',
          'x-forwarded-proto': 'http',
          'x-forwarded-for': '203.0.113.7, 10.128.0.3',
          'cf-ray': '8c1f2e3d4a5b6c7d-AMS',
          'cf-connecting-ip': '203.0.113.7',
        },
        get: vi.fn((header: string) => (header === 'host' ? 'hub-device-org.example.com' : undefined)),
      }) as unknown as Request;

    /** Another device on the LAN, reaching the published port by the host's address. */
    const lanDeviceRequest = () =>
      ({
        protocol: 'http',
        ip: '192.168.1.50',
        socket: { remoteAddress: '192.168.1.50' },
        headers: { host: '192.168.1.20:5002' },
        get: vi.fn((header: string) => (header === 'host' ? '192.168.1.20:5002' : undefined)),
      }) as unknown as Request;

    it.each([
      ['a visitor on the public address', tunnelVisitorRequest],
      ['the desktop window on loopback', () => desktopWindowRequest()],
    ])('gives %s who is not signed in no email, even when the Hub has an operator', async (_caller, buildRequest) => {
      config.get.mockReturnValue('https://hub.ci.computer');
      vi.mocked(fetchPortalSessionEmail).mockResolvedValue(null);
      userRepository.getFirstOperator.mockResolvedValue({ id: 1, username: 'operator@example.com' } as never);

      await expect(authController.portalSessionHint(buildRequest())).resolves.toEqual({
        email: null,
        portalBaseUrl: 'https://hub.ci.computer',
        source: null,
        portalReachable: true,
      });
      expect(userRepository.getFirstOperator).not.toHaveBeenCalled();
    });

    it('prefers a live Portal session over the Hub operator', async () => {
      config.get.mockReturnValue('https://hub.ci.computer');
      vi.mocked(fetchPortalSessionEmail).mockResolvedValue('hello@lifescope.io');
      userRepository.getFirstOperator.mockResolvedValue({ id: 1, username: 'operator@example.com' } as never);

      await expect(
        authController.portalSessionHint({
          headers: { cookie: 'ci.session_token=abc' },
        } as Request),
      ).resolves.toEqual({
        email: 'hello@lifescope.io',
        portalBaseUrl: 'https://hub.ci.computer',
        source: 'portal_session',
        portalReachable: true,
      });
    });

    it('prefers the current Hub session user over the first operator', async () => {
      config.get.mockReturnValue('https://hub.ci.computer');
      vi.mocked(fetchPortalSessionEmail).mockResolvedValue(null);
      userRepository.getFirstOperator.mockResolvedValue({ id: 1, username: 'operator@example.com' } as never);

      await expect(
        authController.portalSessionHint({
          headers: {},
          user: { username: 'hello@lifescope.io' },
        } as Request),
      ).resolves.toEqual({
        email: 'hello@lifescope.io',
        portalBaseUrl: 'https://hub.ci.computer',
        source: 'hub_user',
        portalReachable: true,
      });
    });

    /** A container on the Hub's network, calling the Hub directly and naming loopback in X-Forwarded-Host. */
    const appContainerRequest = () =>
      ({
        protocol: 'http',
        ip: '10.128.11.3',
        socket: { remoteAddress: '10.128.11.3' },
        headers: { host: 'ci-hub:5002', 'x-forwarded-host': 'localhost:5002' },
        get: vi.fn((header: string) => (header === 'host' ? 'ci-hub:5002' : undefined)),
      }) as unknown as Request;

    it.each([
      ['through the tunnel, naming a loopback host', tunnelVisitorRequest],
      ['from another device on the network', lanDeviceRequest],
      ['from an app container that names a loopback host', appContainerRequest],
      ['to the loopback address without the desktop app proof', () => desktopWindowRequest()],
    ])('ignores desktop=1 sent %s', async (_caller, buildRequest) => {
      config.get.mockReturnValue('https://hub.ci.computer');

      await authController.portalSessionHint(buildRequest(), '1');

      expect(cache.set).not.toHaveBeenCalledWith('portal_sso_desktop_present', expect.anything(), expect.anything());
    });

    it('clears the desktop sign-in flag once the desktop window is signed in', async () => {
      config.get.mockReturnValue('https://hub.ci.computer');

      await authController.portalSessionHint(desktopWindowRequest({ user: { username: 'person@example.com' } }), '1');

      expect(cache.set).not.toHaveBeenCalledWith('portal_sso_desktop_present', expect.anything(), expect.anything());
      expect(cache.del).toHaveBeenCalledWith('portal_sso_desktop_present');
    });

    it('bootstraps the session hint from Portal cookies when no operator exists yet', async () => {
      config.get.mockReturnValue('https://hub.ci.computer');
      userRepository.getFirstOperator.mockResolvedValue(null);
      vi.mocked(fetchPortalSessionEmail).mockResolvedValue('first@example.com');

      await expect(
        authController.portalSessionHint({
          headers: { cookie: 'ci.session=abc' },
        } as Request),
      ).resolves.toEqual({
        email: 'first@example.com',
        portalBaseUrl: 'https://hub.ci.computer',
        source: 'portal_session',
        portalReachable: true,
      });

      expect(fetchPortalSessionEmail).toHaveBeenCalledWith({
        publicPortalBaseUrl: 'https://hub.ci.computer',
        cookieHeader: 'ci.session=abc',
      });
    });

    it('creates the first operator during portal callback when none exists', async () => {
      cache.get.mockReturnValue(
        JSON.stringify({
          codeVerifier: 'verifier',
          redirectUrl: null,
          hubOrigin: 'http://localhost:5002',
          desktop: false,
          binding: 'test-binding',
        }),
      );
      config.get.mockImplementation((key: string) => {
        if (key === 'ciCloudUrl') {
          return 'https://hub.ci.computer';
        }
        if (key === 'userSettings') {
          return { experimental: { insecureCookie: true } };
        }
        return '';
      });
      vi.mocked(exchangePortalAuthorizationCode).mockResolvedValue({
        ok: true,
        accessToken: 'access-token',
        email: 'first@example.com',
        emailVerified: true,
        subject: 'portal-user-1',
        issuer: 'https://hub.ci.computer',
      });
      userRepository.getFirstOperator.mockResolvedValue(null);
      authService.admitHubPerson.mockResolvedValue({ id: 1, username: 'first@example.com' } as never);
      sessionManager.createSession.mockResolvedValue('session-123');

      const req = {
        protocol: 'http',
        get: vi.fn((header: string) => (header === 'host' ? 'localhost:5002' : undefined)),
        headers: {},
        cookies: { [portalBindingCookieName('state-123')]: 'test-binding' },
      } as unknown as Request;
      const res = {
        redirect: vi.fn(),
        clearCookie: vi.fn(),
        cookie: vi.fn(),
      } as unknown as Response;

      await authController.portalCallback(req, res, 'auth-code', 'state-123');

      expect(authService.admitHubPerson).toHaveBeenCalledWith({
        issuer: 'https://hub.ci.computer',
        subject: 'portal-user-1',
        email: 'first@example.com',
        emailVerified: true,
      });
      expect(res.redirect).toHaveBeenCalledWith(signedInAt('http://localhost:5002/home'));
    });

    it('refuses a Portal login that is not a member of this Hub org', async () => {
      /*
       * Strangers who merely have a Portal account must not become operators. Org membership
       * is the admission ticket; admitHubPerson throws AUTH_ERROR_NOT_ORG_MEMBER.
       */
      cache.get.mockReturnValue(
        JSON.stringify({
          codeVerifier: 'verifier',
          redirectUrl: null,
          hubOrigin: 'http://localhost:5002',
          desktop: false,
          binding: 'test-binding',
        }),
      );
      config.get.mockImplementation((key: string) => {
        if (key === 'ciCloudUrl') {
          return 'https://hub.ci.computer';
        }
        if (key === 'userSettings') {
          return { experimental: { insecureCookie: true } };
        }
        return '';
      });
      vi.mocked(exchangePortalAuthorizationCode).mockResolvedValue({
        ok: true,
        accessToken: 'access-token',
        email: 'companion@example.com',
        emailVerified: true,
        subject: 'portal-stranger',
        issuer: 'https://hub.ci.computer',
      });
      authService.admitHubPerson.mockRejectedValue(new TranslatableError('AUTH_ERROR_NOT_ORG_MEMBER', {}, 403));
      userRepository.updateUser.mockResolvedValue(true as never);
      sessionManager.createSession.mockResolvedValue('session-123');

      const req = {
        protocol: 'http',
        get: vi.fn((header: string) => (header === 'host' ? 'localhost:5002' : undefined)),
        headers: {},
        cookies: { [portalBindingCookieName('state-123')]: 'test-binding' },
      } as unknown as Request;
      const res = {
        redirect: vi.fn(),
        clearCookie: vi.fn(),
        cookie: vi.fn(),
      } as unknown as Response;

      await authController.portalCallback(req, res, 'auth-code', 'state-123');

      // The operator row is untouched and no session is issued.
      expect(userRepository.updateUser).not.toHaveBeenCalled();
      expect(sessionManager.createSession).not.toHaveBeenCalled();
      expect(res.redirect).toHaveBeenCalledWith(expect.stringContaining('not_org_member'));
    });

    it('sends a Portal outage to its own error code instead of blaming the account', async () => {
      // `not_org_member` renders "ask an admin to invite you". When the truth is that Portal was
      // unreachable, that sends the operator after a problem they do not have.
      cache.get.mockReturnValue(
        JSON.stringify({
          codeVerifier: 'verifier',
          redirectUrl: null,
          hubOrigin: 'http://localhost:5002',
          desktop: false,
          binding: 'test-binding',
        }),
      );
      config.get.mockImplementation((key: string) => {
        if (key === 'ciCloudUrl') {
          return 'https://hub.ci.computer';
        }
        if (key === 'userSettings') {
          return { experimental: { insecureCookie: true } };
        }
        return '';
      });
      vi.mocked(exchangePortalAuthorizationCode).mockResolvedValue({
        ok: true,
        accessToken: 'access-token',
        email: 'companion@example.com',
        emailVerified: true,
        subject: 'portal-person',
        issuer: 'https://hub.ci.computer',
      });
      authService.admitHubPerson.mockRejectedValue(new TranslatableError('AUTH_ERROR_ORG_CHECK_UNAVAILABLE', {}, 503));
      sessionManager.createSession.mockResolvedValue('session-123');

      const req = {
        protocol: 'http',
        get: vi.fn((header: string) => (header === 'host' ? 'localhost:5002' : undefined)),
        headers: {},
        cookies: { [portalBindingCookieName('state-123')]: 'test-binding' },
      } as unknown as Request;
      const res = { redirect: vi.fn(), cookie: vi.fn(), clearCookie: vi.fn() } as unknown as Response;

      await authController.portalCallback(req, res, 'auth-code', 'state-123');

      expect(sessionManager.createSession).not.toHaveBeenCalled();
      expect(res.redirect).toHaveBeenCalledWith(expect.stringContaining('org_check_unavailable'));
      expect(res.redirect).not.toHaveBeenCalledWith(expect.stringContaining('not_org_member'));
    });

    it('sends a Hub whose pairing Portal refuses to its own error code, not to "try again"', async () => {
      cache.get.mockReturnValue(
        JSON.stringify({
          codeVerifier: 'verifier',
          redirectUrl: null,
          hubOrigin: 'http://localhost:5002',
          desktop: false,
          binding: 'test-binding',
        }),
      );
      config.get.mockImplementation((key: string) => {
        if (key === 'ciCloudUrl') {
          return 'https://hub.ci.computer';
        }
        if (key === 'userSettings') {
          return { experimental: { insecureCookie: true } };
        }
        return '';
      });
      vi.mocked(exchangePortalAuthorizationCode).mockResolvedValue({
        ok: true,
        accessToken: 'access-token',
        email: 'companion@example.com',
        emailVerified: true,
        subject: 'portal-person',
        issuer: 'https://hub.ci.computer',
      });
      authService.admitHubPerson.mockRejectedValue(new TranslatableError('AUTH_ERROR_PORTAL_REJECTED_HUB', {}, 503));

      const req = {
        protocol: 'http',
        get: vi.fn((header: string) => (header === 'host' ? 'localhost:5002' : undefined)),
        headers: {},
        cookies: { [portalBindingCookieName('state-123')]: 'test-binding' },
      } as unknown as Request;
      const res = { redirect: vi.fn(), cookie: vi.fn(), clearCookie: vi.fn() } as unknown as Response;

      await authController.portalCallback(req, res, 'auth-code', 'state-123');

      expect(sessionManager.createSession).not.toHaveBeenCalled();
      expect(res.redirect).toHaveBeenCalledWith(expect.stringContaining('portal_error=portal_rejected'));
    });

    it('still signs a matching operator in on a plain browser callback', async () => {
      // The refusal above and the desktop handoff tests share this branch, so without this a
      // regression that refused EVERY browser login would leave the suite green.
      cache.get.mockReturnValue(
        JSON.stringify({
          codeVerifier: 'verifier',
          redirectUrl: null,
          hubOrigin: 'http://localhost:5002',
          desktop: false,
          binding: 'test-binding',
        }),
      );
      config.get.mockImplementation((key: string) => {
        if (key === 'ciCloudUrl') {
          return 'https://hub.ci.computer';
        }
        if (key === 'userSettings') {
          return { experimental: { insecureCookie: true } };
        }
        return '';
      });
      vi.mocked(exchangePortalAuthorizationCode).mockResolvedValue({
        ok: true,
        accessToken: 'access-token',
        email: 'Operator@Example.com',
        emailVerified: true,
        subject: 'portal-user-7',
        issuer: 'https://hub.ci.computer',
      });
      authService.admitHubPerson.mockResolvedValue({ id: 7, username: 'operator@example.com' } as never);
      sessionManager.createSession.mockResolvedValue('session-777');

      const req = {
        protocol: 'http',
        get: vi.fn((header: string) => (header === 'host' ? 'localhost:5002' : undefined)),
        headers: {},
        cookies: { [portalBindingCookieName('state-123')]: 'test-binding' },
      } as unknown as Request;
      const res = {
        redirect: vi.fn(),
        clearCookie: vi.fn(),
        cookie: vi.fn(),
      } as unknown as Response;

      await authController.portalCallback(req, res, 'auth-code', 'state-123');

      expect(sessionManager.createSession).toHaveBeenCalledWith(7);
      expect(userRepository.updateUser).not.toHaveBeenCalled();
      expect(res.redirect).toHaveBeenCalledWith(signedInAt('http://localhost:5002/home'));
    });
  });

  describe('POST /auth/portal/desktop-waiting', () => {
    const HUB_LOCAL_KEY = '3f'.repeat(32);
    const UNISSUED = 'ab'.repeat(32);

    /** The desktop shell's request from Rust: loopback through the published port, carrying `headers`. */
    const shellRequest = (headers: Record<string, string> = {}) =>
      ({
        protocol: 'http',
        ip: '172.18.0.1',
        socket: { remoteAddress: '172.18.0.1' },
        headers: { host: '127.0.0.1:5002', ...headers },
        get: vi.fn((header: string) => (header === 'host' ? '127.0.0.1:5002' : undefined)),
      }) as unknown as Request;

    /** A fresh challenge from the Hub, then the headers that answer it with a proof made with `key`. */
    const answeredChallenge = (key = HUB_LOCAL_KEY) => {
      const { nonce } = authController.desktopSignInWaitChallenge(shellRequest());
      return { 'x-ci-hub-desktop-nonce': nonce, 'x-ci-hub-desktop-proof': desktopSignInWaitProof(key, nonce) };
    };

    beforeEach(() => {
      config.get.mockImplementation(((key: string) => (key === 'hubLocalKey' ? HUB_LOCAL_KEY : undefined)) as never);
    });

    it('records that the desktop app is waiting for a sign-in when it answers a fresh challenge with the host-local key', () => {
      authController.desktopSignInWait(shellRequest(answeredChallenge()));

      expect(cache.set).toHaveBeenCalledWith('portal_sso_desktop_present', '1', 600);
    });

    it('refuses the same nonce the second time', () => {
      const headers = answeredChallenge();
      authController.desktopSignInWait(shellRequest(headers));
      cache.set.mockClear();

      expect(() => authController.desktopSignInWait(shellRequest(headers))).toThrow(UnauthorizedException);
      expect(cache.set).not.toHaveBeenCalled();
    });

    it('burns the nonce on a wrong proof, so the right one cannot follow it', () => {
      const headers = answeredChallenge();

      expect(() => authController.desktopSignInWait(shellRequest({ ...headers, 'x-ci-hub-desktop-proof': 'f'.repeat(64) }))).toThrow(
        UnauthorizedException,
      );
      expect(() => authController.desktopSignInWait(shellRequest(headers))).toThrow(UnauthorizedException);
      expect(cache.set).not.toHaveBeenCalled();
    });

    it.each([
      ['no nonce or proof', () => ({})],
      [
        'a nonce the Hub never issued',
        () => ({ 'x-ci-hub-desktop-nonce': UNISSUED, 'x-ci-hub-desktop-proof': desktopSignInWaitProof(HUB_LOCAL_KEY, UNISSUED) }),
      ],
      ['no proof', () => ({ 'x-ci-hub-desktop-nonce': authController.desktopSignInWaitChallenge(shellRequest()).nonce })],
      ['a proof made with another key', () => answeredChallenge('a'.repeat(64))],
      ['a proof of the wrong length', () => ({ ...answeredChallenge(), 'x-ci-hub-desktop-proof': 'abc' })],
      ['the host-local key itself in place of the proof', () => ({ ...answeredChallenge(), 'x-ci-hub-desktop-proof': HUB_LOCAL_KEY })],
      ['the host-local key as a bearer token', () => ({ authorization: `Bearer ${HUB_LOCAL_KEY}` })],
    ])('refuses a request with %s', (_case, headers: () => Record<string, string>) => {
      expect(() => authController.desktopSignInWait(shellRequest(headers()))).toThrow(UnauthorizedException);
      expect(cache.set).not.toHaveBeenCalled();
    });

    it('refuses every proof while the Hub has no host-local key', () => {
      config.get.mockReturnValue(null as never);
      const request = shellRequest(answeredChallenge(''));

      expect(() => authController.desktopSignInWait(request)).toThrow(UnauthorizedException);
      expect(cache.set).not.toHaveBeenCalled();
    });

    it.each([
      ['the bridge gateway, as a published port forwards it on Linux and the WSL engine', '172.17.0.1'],
      ['the Docker Desktop VM', '192.168.65.1'],
      ['loopback, for a Hub running on the host itself', '127.0.0.1'],
      ['IPv4-mapped loopback', '::ffff:127.0.0.1'],
    ])('hands the shell a challenge when its request arrives from %s', (_source, address) => {
      const request = { ...shellRequest(), ip: address, socket: { remoteAddress: address } } as unknown as Request;

      expect(authController.desktopSignInWaitChallenge(request).nonce).toMatch(/^[0-9a-f]{64}$/);
    });

    it.each([
      [
        'a caller through the tunnel',
        {
          ip: '10.20.0.2',
          socket: { remoteAddress: '10.20.0.2' },
          headers: { host: 'hub-device-org.example.com', 'x-forwarded-host': 'localhost:5002', 'cf-ray': '8c1f2e3d4a5b6c7d-AMS' },
          host: 'hub-device-org.example.com',
        },
      ],
      [
        'another device on the LAN, by the host address',
        { ip: '192.168.1.50', socket: { remoteAddress: '192.168.1.50' }, headers: { host: '192.168.1.20:5002' }, host: '192.168.1.20:5002' },
      ],
    ])('hands no challenge to %s, so it cannot push the shell nonce out', (_caller, { host, ...rest }) => {
      const request = { protocol: 'http', ...rest, get: vi.fn((header: string) => (header === 'host' ? host : undefined)) } as unknown as Request;

      expect(() => authController.desktopSignInWaitChallenge(request)).toThrow(ForbiddenException);
    });

    it('rate-limits the challenge like the other unauthenticated auth routes', () => {
      for (let i = 0; i < 10; i += 1) {
        authController.desktopSignInWaitChallenge(shellRequest());
      }

      expect(() => authController.desktopSignInWaitChallenge(shellRequest())).toThrow('AUTH_ERROR_RATE_LIMITED');
    });
  });

  describe('browser-handoff', () => {
    const hubOrigin = 'https://hub-core-2-myorg.companionintelligence.com';

    const mockHubOrigin = () => {
      deviceRegistration.getFirstDeviceRegistration.mockResolvedValue({ hubSubdomain: 'hub-core-2-myorg', slug: 'myorg' } as never);
      config.getConfig.mockReturnValue({ domain: 'companionintelligence.com', localDomain: 'ci.lan' } as never);
    };

    it('mints a single-use ticket bound to the caller session and returns a Hub handoff URL', async () => {
      mockHubOrigin();
      const req = {
        cookies: {},
        // The middleware opened the presented token into `hubSessionId`; nothing else names the session.
        hubSessionId: 'sess-1',
        get: vi.fn(),
        headers: {},
      } as unknown as Request;

      const next = `${hubOrigin}/api/memory-connect/start?app=urn:store:ci-hermes`;
      const result = await authController.mintBrowserHandoff({ next }, req);

      expect(result.url).toEqual(
        expect.stringMatching(/^https:\/\/hub-core-2-myorg\.companionintelligence\.com\/api\/auth\/browser-handoff\?ticket=/),
      );
      // The ticket, then the issued record that explains a later refusal of it.
      expect(cache.set).toHaveBeenCalledTimes(2);
      const [key, value, ttl] = cache.set.mock.calls[0];
      expect(key).toMatch(/^browser_handoff:/);
      expect(JSON.parse(value as string)).toEqual({ sessionId: 'sess-1', next });
      expect(ttl).toBe(60);
    });

    it('accepts an app sibling origin under the public domain root as the target', async () => {
      mockHubOrigin();
      const req = { hubSessionId: 'sess-2', cookies: {}, get: vi.fn(), headers: {} } as unknown as Request;

      const result = await authController.mintBrowserHandoff({ next: 'https://ci-hermes-core-2-myorg.companionintelligence.com/' }, req);

      expect(result.url).toContain('/api/auth/browser-handoff?ticket=');
    });

    it('rejects an off-domain handoff target', async () => {
      mockHubOrigin();
      const req = { hubSessionId: 'sess-3', cookies: {}, get: vi.fn(), headers: {} } as unknown as Request;

      await expect(authController.mintBrowserHandoff({ next: 'https://evil.example/steal' }, req)).rejects.toThrow();
      expect(cache.set).not.toHaveBeenCalled();
    });

    it('rejects a co-tenant host on the shared registrable domain (different org slug)', async () => {
      mockHubOrigin();
      const req = { hubSessionId: 'sess-3b', cookies: {}, get: vi.fn(), headers: {} } as unknown as Request;

      // Same registrable domain, but a different org's `-<slug>` boundary — not one of
      // this appliance's own app hosts, so it must not be an accepted redirect target.
      await expect(
        authController.mintBrowserHandoff({ next: 'https://ci-hermes-core-9-attackerorg.companionintelligence.com/' }, req),
      ).rejects.toThrow();
      expect(cache.set).not.toHaveBeenCalled();
    });

    it('fails open with url:null when no public Hub origin is known yet', async () => {
      deviceRegistration.getFirstDeviceRegistration.mockResolvedValue(null as never);
      config.getConfig.mockReturnValue({ domain: 'example.com', localDomain: 'ci.lan' } as never);
      const req = { hubSessionId: 'sess-4', cookies: {}, get: vi.fn(), headers: {} } as unknown as Request;

      const result = await authController.mintBrowserHandoff({ next: `${hubOrigin}/x` }, req);

      expect(result.url).toBeNull();
      expect(cache.set).not.toHaveBeenCalled();
    });

    it('consume plants a DELEGATED session cookie and redirects to the stored next, consuming the ticket', async () => {
      mockHubOrigin();
      config.get.mockReturnValue({ experimental: { insecureCookie: true } } as never);
      const next = `${hubOrigin}/api/memory-connect/start?app=urn:store:ci-hermes`;
      cache.get.mockReturnValue(JSON.stringify({ sessionId: 'sess-1', next }));
      sessionManager.resolveSessionUserId.mockReturnValue(7 as never);
      sessionManager.createSession.mockResolvedValue('browser-sess');

      // The real desktop flow arrives as a user-initiated navigation (Sec-Fetch-Site: none).
      const req = { cookies: {}, get: vi.fn((h: string) => (h === 'sec-fetch-site' ? 'none' : undefined)), headers: {} } as unknown as Request;
      const res = { cookie: vi.fn(), redirect: vi.fn(), clearCookie: vi.fn() } as unknown as Response;

      await authController.consumeBrowserHandoff('ticket-abc', req, res);

      expect(cache.get).toHaveBeenCalledWith('browser_handoff:ticket-abc');
      expect(cache.del).toHaveBeenCalledWith('browser_handoff:ticket-abc');
      // The browser must NOT receive the minting (desktop) session id: sharing one id
      // let the browser's first-load rotation delete the desktop's session (#944).
      expect(sessionManager.createSession).toHaveBeenCalledWith(7);
      // No session cookie: it reached every app on the Hub's host. Only the hand-off cookie, whose
      // value the fragment repeats (`handoffNonce`); the body carries the signed token.
      expect(res.redirect).toHaveBeenCalledWith(signedInAt(next, handoffNonce(res)));
    });

    it('consume mints a fresh browser session whatever cookie the browser brings', async () => {
      // It used to reuse the session a `ci-hub-sid` named. The cookie names nothing now: it reached
      // every app on the Hub's host, so a session it names proves nothing about this browser.
      mockHubOrigin();
      config.get.mockReturnValue({ experimental: { insecureCookie: true } } as never);
      const next = `${hubOrigin}/api/memory-connect/start?app=urn:store:ci-hermes`;
      cache.get.mockReturnValue(JSON.stringify({ sessionId: 'sess-1', next }));
      sessionManager.resolveSessionUserId.mockReturnValue(7 as never);
      sessionManager.touchSession.mockReturnValue(true);
      sessionManager.createSession.mockResolvedValue('browser-sess');

      const req = {
        cookies: { 'ci-hub-sid': 'browser-already-here' },
        get: vi.fn((h: string) => (h === 'sec-fetch-site' ? 'none' : undefined)),
        headers: {},
      } as unknown as Request;
      const res = { cookie: vi.fn(), redirect: vi.fn(), clearCookie: vi.fn() } as unknown as Response;

      await authController.consumeBrowserHandoff('ticket-abc', req, res);

      expect(sessionManager.createSession).toHaveBeenCalledWith(7);
      expect(sessionManager.touchSession).not.toHaveBeenCalled();
      expect(res.redirect).toHaveBeenCalledWith(`${next}${fragmentFor(tokenFor('browser-sess'), handoffNonce(res))}`);
    });

    it('consume sends a handoff to an app through the Hub page that signs in to it, never with the token on the app', async () => {
      mockHubOrigin();
      config.get.mockReturnValue({ experimental: { insecureCookie: true } } as never);
      const next = 'https://ci-hermes-core-2-myorg.companionintelligence.com/chat';
      cache.get.mockReturnValue(JSON.stringify({ sessionId: 'sess-1', next }));
      sessionManager.resolveSessionUserId.mockReturnValue(7 as never);
      sessionManager.createSession.mockResolvedValue('browser-sess');

      const req = { cookies: {}, get: vi.fn((h: string) => (h === 'sec-fetch-site' ? 'none' : undefined)), headers: {} } as unknown as Request;
      const res = { cookie: vi.fn(), redirect: vi.fn(), clearCookie: vi.fn() } as unknown as Response;

      await authController.consumeBrowserHandoff('ticket-abc', req, res);

      const location = new URL(vi.mocked(res.redirect).mock.calls[0]?.[0] as unknown as string);
      expect(location.origin).toBe(hubOrigin);
      expect(location.pathname).toBe('/sso');
      expect(location.searchParams.get('redirect')).toBe(next);
      expect(location.hash).toBe(fragmentFor(tokenFor('browser-sess'), handoffNonce(res)));
    });

    it('consume replaces a browser session that is only in its rotation-grace window', async () => {
      mockHubOrigin();
      config.get.mockReturnValue({ experimental: { insecureCookie: true } } as never);
      const next = `${hubOrigin}/api/memory-connect/start?app=urn:store:ci-hermes`;
      cache.get.mockReturnValue(JSON.stringify({ sessionId: 'sess-1', next }));
      // resolveSessionUserId accepts grace ids; touchSession is what rejects them.
      sessionManager.resolveSessionUserId.mockReturnValue(7 as never);
      sessionManager.touchSession.mockReturnValue(false);
      sessionManager.createSession.mockResolvedValue('browser-sess');

      const req = {
        cookies: { 'ci-hub-sid': 'grace-id' },
        get: vi.fn((h: string) => (h === 'sec-fetch-site' ? 'none' : undefined)),
        headers: {},
      } as unknown as Request;
      const res = { cookie: vi.fn(), redirect: vi.fn(), clearCookie: vi.fn() } as unknown as Response;

      await authController.consumeBrowserHandoff('ticket-abc', req, res);

      // Reusing it would hand the flow a cookie that dies part-way through consent.
      expect(sessionManager.createSession).toHaveBeenCalledWith(7);
      // No session cookie: it reached every app on the Hub's host. Only the hand-off cookie, whose
      // value the fragment repeats (`handoffNonce`); the body carries the signed token.
      expect(res.redirect).toHaveBeenCalledWith(signedInAt(next, handoffNonce(res)));
    });

    it('consume replaces a session the browser holds for a DIFFERENT user', async () => {
      mockHubOrigin();
      config.get.mockReturnValue({ experimental: { insecureCookie: true } } as never);
      const next = `${hubOrigin}/api/memory-connect/start?app=urn:store:ci-hermes`;
      cache.get.mockReturnValue(JSON.stringify({ sessionId: 'sess-1', next }));
      sessionManager.resolveSessionUserId.mockImplementation(((id: string) => (id === 'sess-1' ? 7 : 9)) as never);
      sessionManager.createSession.mockResolvedValue('browser-sess');

      const req = {
        cookies: { 'ci-hub-sid': 'someone-elses-session' },
        get: vi.fn((h: string) => (h === 'sec-fetch-site' ? 'none' : undefined)),
        headers: {},
      } as unknown as Request;
      const res = { cookie: vi.fn(), redirect: vi.fn(), clearCookie: vi.fn() } as unknown as Response;

      await authController.consumeBrowserHandoff('ticket-abc', req, res);

      expect(sessionManager.createSession).toHaveBeenCalledWith(7);
      // No session cookie: it reached every app on the Hub's host. Only the hand-off cookie, whose
      // value the fragment repeats (`handoffNonce`); the body carries the signed token.
      expect(res.redirect).toHaveBeenCalledWith(signedInAt(next, handoffNonce(res)));
    });

    it('consume redirects home without delegating when the minting session died inside the ticket window', async () => {
      mockHubOrigin();
      const next = `${hubOrigin}/api/memory-connect/start?app=urn:store:ci-hermes`;
      cache.get.mockReturnValue(JSON.stringify({ sessionId: 'sess-gone', next }));
      sessionManager.resolveSessionUserId.mockReturnValue(null as never);

      const req = { cookies: {}, get: vi.fn((h: string) => (h === 'sec-fetch-site' ? 'none' : undefined)), headers: {} } as unknown as Request;
      const res = { cookie: vi.fn(), redirect: vi.fn(), clearCookie: vi.fn() } as unknown as Response;

      await authController.consumeBrowserHandoff('ticket-abc', req, res);

      expect(sessionManager.createSession).not.toHaveBeenCalled();
      expect(res.cookie).not.toHaveBeenCalled();
      expect(res.redirect).toHaveBeenCalledWith('/?handoff=failed');
    });

    it.each([
      'cross-site',
      'same-site',
      'same-origin',
      // A spoofed multi-valued header (duplicate Sec-Fetch-Site joined by the runtime)
      // must not slip past the `=== 'none'` allow-list.
      'none, cross-site',
    ])('consume answers a %s navigation with a confirmation page, spending nothing and planting no cookie', async (fetchSite) => {
      mockHubOrigin();
      const next = `${hubOrigin}/api/memory-connect/start?app=urn:store:ci-hermes`;
      cache.get.mockReturnValue(JSON.stringify({ sessionId: 'sess-1', next }));
      sessionManager.resolveSessionUserId.mockReturnValue(7 as never);
      userRepository.getUserDtoById.mockResolvedValue({ id: 7, username: 'op@example.com', accessStatus: 'active' } as never);
      const req = { cookies: {}, get: vi.fn((h: string) => (h === 'sec-fetch-site' ? fetchSite : undefined)), headers: {} } as unknown as Request;
      const res = {
        cookie: vi.fn(),
        redirect: vi.fn(),
        clearCookie: vi.fn(),
        status: vi.fn(),
        setHeader: vi.fn(),
        send: vi.fn(),
      } as unknown as Response;

      await authController.consumeBrowserHandoff('ticket-abc', req, res);

      // Login-CSRF guard: a lured, page-initiated request gets a page that asks, never a session,
      // and the ticket is neither spent nor redeemed.
      expect(cache.del).not.toHaveBeenCalled();
      expect(res.cookie).not.toHaveBeenCalled();
      expect(sessionManager.createSession).not.toHaveBeenCalled();
      expect(res.redirect).not.toHaveBeenCalled();
      const html = vi.mocked(res.send).mock.calls[0]?.[0] as string;
      expect(html).toContain('Continue in this browser?');
      // Kept out of Cloudflare's email obfuscation, which would turn it into a dead "[email protected]" link.
      expect(html).toContain('<strong><!--email_off-->op@example.com<!--/email_off--></strong> and connect an app to CI Memory');
      expect(res.setHeader).toHaveBeenCalledWith('Cache-Control', 'no-store, no-transform');
      expect(html).toContain('<form id="handoff-confirm" method="post" action="/api/auth/browser-handoff/confirm">');
      expect(html).toContain('data-busy="Connecting…"');
      expect(html).toContain('name="ticket" value="ticket-abc"');
      // The page must not be framed by the site that lured someone to it, or that site could take the click.
      expect(res.setHeader).toHaveBeenCalledWith('Content-Security-Policy', expect.stringContaining("frame-ancestors 'none'"));
      expect(res.setHeader).toHaveBeenCalledWith('X-Frame-Options', 'DENY');
      // Chrome applies form-action to the redirects after Continue, and the last one leaves this
      // origin (CI Memory's consent page), so the directive would silently stop the flow.
      const csp = vi.mocked(res.setHeader).mock.calls.find(([name]) => name === 'Content-Security-Policy')?.[1];
      expect(csp).not.toContain('form-action');
    });

    it('consume redirects home for a missing/expired/replayed ticket without setting a cookie or writing', async () => {
      cache.get.mockReturnValue(undefined as never);
      const req = { cookies: {}, get: vi.fn(), headers: {} } as unknown as Request;
      const res = { cookie: vi.fn(), redirect: vi.fn(), clearCookie: vi.fn() } as unknown as Response;

      await authController.consumeBrowserHandoff('gone', req, res);

      expect(res.cookie).not.toHaveBeenCalled();
      // A cache miss must not trigger a delete — this endpoint is unauthenticated, so a
      // per-miss SQLite write would be a flood amplifier.
      expect(cache.del).not.toHaveBeenCalled();
      expect(res.redirect).toHaveBeenCalledWith('/?handoff=failed');
    });

    it('consume refuses a stored next that no longer passes validation', async () => {
      mockHubOrigin();
      cache.get.mockReturnValue(JSON.stringify({ sessionId: 'sess-1', next: 'https://evil.example/x' }));
      const req = { cookies: {}, get: vi.fn(), headers: {} } as unknown as Request;
      const res = { cookie: vi.fn(), redirect: vi.fn(), clearCookie: vi.fn() } as unknown as Response;

      await authController.consumeBrowserHandoff('ticket-xyz', req, res);

      expect(res.cookie).not.toHaveBeenCalled();
      expect(res.redirect).toHaveBeenCalledWith('/?handoff=failed');
    });

    describe('saying why a real ticket was refused', () => {
      const next = `${hubOrigin}/api/memory-connect/start?app=urn:store:ci-hermes`;
      const issuedKey = (ticket: string) => `browser_handoff_issued:${ticket}`;
      /** A cache holding exactly these keys, so the ticket and its issued record can differ. */
      const cacheWith = (entries: Record<string, unknown>) =>
        cache.get.mockImplementation(((key: string) => (key in entries ? JSON.stringify(entries[key]) : undefined)) as never);
      const navigation = (fetchSite: string | undefined) =>
        ({
          cookies: {},
          get: vi.fn((h: string) =>
            h === 'sec-fetch-site' ? fetchSite : h === 'user-agent' ? 'Mozilla/5.0 (Linux; Android 10; K) Chrome/157' : undefined,
          ),
          headers: {},
        }) as unknown as Request;
      const response = () => ({ cookie: vi.fn(), redirect: vi.fn(), clearCookie: vi.fn() }) as unknown as Response;

      it('mint keeps an issued record that outlives the ticket', async () => {
        mockHubOrigin();
        const req = { hubSessionId: 'sess-1', cookies: {}, get: vi.fn(), headers: {} } as unknown as Request;

        await authController.mintBrowserHandoff({ next }, req);

        expect(cache.set).toHaveBeenCalledWith(expect.stringMatching(/^browser_handoff:/), expect.any(String), 60);
        expect(cache.set).toHaveBeenCalledWith(expect.stringMatching(/^browser_handoff_issued:/), expect.stringContaining('"mintedAt"'), 600);
      });

      it('logs a cross-site arrival of a spent ticket instead of offering to confirm it', async () => {
        cacheWith({ [issuedKey('ticket-abc')]: { mintedAt: Date.now() - 3000, usedAt: Date.now() - 1000 } });
        const res = response();

        await authController.consumeBrowserHandoff('ticket-abc', navigation('cross-site'), res);

        expect(res.redirect).toHaveBeenCalledWith('/?handoff=failed');
        expect(logger.warn).toHaveBeenCalledWith(
          expect.stringMatching(/minted 3s ago, used 1s ago: already used \(sec-fetch-site=cross-site, ua=Mozilla/),
        );
      });

      it('gives a confirmation page five minutes from the mint, and no more on a reload', async () => {
        mockHubOrigin();
        cacheWith({ [issuedKey('ticket-abc')]: { mintedAt: Date.now() - 10_000 }, 'browser_handoff:ticket-abc': { sessionId: 'sess-1', next } });
        sessionManager.resolveSessionUserId.mockReturnValue(7 as never);
        userRepository.getUserDtoById.mockResolvedValue({ id: 7, username: 'op@example.com', accessStatus: 'active' } as never);
        const res = { ...response(), status: vi.fn(), setHeader: vi.fn(), send: vi.fn() } as unknown as Response;

        await authController.consumeBrowserHandoff('ticket-abc', navigation('cross-site'), res);

        const [, , ttl] = cache.set.mock.calls.find(([key]) => key === 'browser_handoff:ticket-abc') ?? [];
        expect(ttl).toBeGreaterThanOrEqual(289);
        expect(ttl).toBeLessThanOrEqual(290);
        expect(logger.info).toHaveBeenCalledWith(expect.stringContaining('asked to confirm a ticket minted 10s ago (sec-fetch-site=cross-site)'));
      });

      it('will not offer to sign a browser in as a person whose access was revoked', async () => {
        mockHubOrigin();
        cacheWith({ [issuedKey('ticket-abc')]: { mintedAt: Date.now() - 1000 }, 'browser_handoff:ticket-abc': { sessionId: 'sess-1', next } });
        sessionManager.resolveSessionUserId.mockReturnValue(7 as never);
        userRepository.getUserDtoById.mockResolvedValue({ id: 7, username: 'op@example.com', accessStatus: 'revoked' } as never);
        const res = { ...response(), status: vi.fn(), setHeader: vi.fn(), send: vi.fn() } as unknown as Response;

        await authController.consumeBrowserHandoff('ticket-abc', navigation('cross-site'), res);

        expect(res.send).not.toHaveBeenCalled();
        expect(res.redirect).toHaveBeenCalledWith('/?handoff=failed');
      });

      it('logs a second arrival of a ticket as already used, and when', async () => {
        cacheWith({ [issuedKey('ticket-abc')]: { mintedAt: Date.now() - 5000, usedAt: Date.now() - 2000 } });
        const res = response();

        await authController.consumeBrowserHandoff('ticket-abc', navigation('none'), res);

        expect(res.redirect).toHaveBeenCalledWith('/?handoff=failed');
        expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('minted 5s ago, used 2s ago: already used'));
        // A miss still writes nothing.
        expect(cache.set).not.toHaveBeenCalled();
        expect(cache.del).not.toHaveBeenCalled();
      });

      it('logs a ticket that is gone without ever being used', async () => {
        cacheWith({ [issuedKey('ticket-abc')]: { mintedAt: Date.now() - 70_000 } });
        const res = response();

        await authController.consumeBrowserHandoff('ticket-abc', navigation(undefined), res);

        expect(logger.warn).toHaveBeenCalledWith(
          expect.stringContaining('minted 70s ago: not found and never used (tickets last 60s) (sec-fetch-site=absent'),
        );
      });

      it('stays silent and write-free for a ticket this Hub never issued', async () => {
        cacheWith({});
        const res = response();

        await authController.consumeBrowserHandoff('made-up', navigation('cross-site'), res);
        await authController.consumeBrowserHandoff('made-up', navigation('none'), res);

        expect(logger.warn).not.toHaveBeenCalled();
        expect(cache.set).not.toHaveBeenCalled();
        expect(cache.del).not.toHaveBeenCalled();
        expect(res.redirect).toHaveBeenCalledWith('/?handoff=failed');
      });

      it('logs the minting session having ended', async () => {
        mockHubOrigin();
        cacheWith({ [issuedKey('ticket-abc')]: { mintedAt: Date.now() - 1000 }, 'browser_handoff:ticket-abc': { sessionId: 'sess-gone', next } });
        sessionManager.resolveSessionUserId.mockReturnValue(null as never);

        await authController.consumeBrowserHandoff('ticket-abc', navigation('none'), response());

        expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('the minting session has ended'));
      });

      it('records the use on success, so a repeat can be told apart from an expiry', async () => {
        mockHubOrigin();
        config.get.mockReturnValue({ experimental: { insecureCookie: true } } as never);
        cacheWith({ [issuedKey('ticket-abc')]: { mintedAt: Date.now() - 2000 }, 'browser_handoff:ticket-abc': { sessionId: 'sess-1', next } });
        sessionManager.resolveSessionUserId.mockReturnValue(7 as never);
        sessionManager.createSession.mockResolvedValue('browser-sess');
        const res = response();

        await authController.consumeBrowserHandoff('ticket-abc', navigation('none'), res);

        expect(res.redirect).toHaveBeenCalledWith(signedInAt(next));
        expect(cache.set).toHaveBeenCalledWith(issuedKey('ticket-abc'), expect.stringContaining('"usedAt"'), 600);
        expect(logger.info).toHaveBeenCalledWith(expect.stringContaining('redeemed a ticket minted 2s ago'));
        expect(logger.warn).not.toHaveBeenCalledWith(expect.stringContaining('[BrowserHandoff]'));
      });
    });

    describe("the confirmation page's Continue", () => {
      const next = `${hubOrigin}/api/memory-connect/start?app=urn:store:ci-hermes`;
      const post = (headers: Record<string, string>) =>
        ({ method: 'POST', cookies: {}, get: vi.fn((h: string) => headers[h.toLowerCase()]), headers: {} }) as unknown as Request;
      const response = () => ({ cookie: vi.fn(), redirect: vi.fn(), clearCookie: vi.fn() }) as unknown as Response;
      const liveTicket = () => {
        mockHubOrigin();
        config.get.mockReturnValue({ experimental: { insecureCookie: true } } as never);
        cache.get.mockImplementation(((key: string) =>
          key === 'browser_handoff:ticket-abc' ? JSON.stringify({ sessionId: 'sess-1', next }) : undefined) as never);
        sessionManager.resolveSessionUserId.mockReturnValue(7 as never);
        sessionManager.createSession.mockResolvedValue('browser-sess');
      };

      it('redeems on a same-origin POST from the page, then continues with a 303', async () => {
        liveTicket();
        const res = response();

        await authController.confirmBrowserHandoff('ticket-abc', post({ 'sec-fetch-site': 'same-origin', origin: hubOrigin }), res);

        expect(cache.del).toHaveBeenCalledWith('browser_handoff:ticket-abc');
        // No session cookie: it reached every app on the Hub's host. Only the hand-off cookie, whose
        // value the fragment repeats (`handoffNonce`); the body carries the signed token.
        expect(res.redirect).toHaveBeenCalledWith(303, signedInAt(next, handoffNonce(res)));
      });

      it('accepts the null Origin Chrome sends for a same-origin post when the page hides its referrer', async () => {
        liveTicket();
        const res = response();

        await authController.confirmBrowserHandoff('ticket-abc', post({ 'sec-fetch-site': 'same-origin', origin: 'null' }), res);

        expect(res.redirect).toHaveBeenCalledWith(303, signedInAt(next));
      });

      it('accepts a browser without Fetch Metadata when its Origin is this Hub', async () => {
        liveTicket();
        const res = response();

        await authController.confirmBrowserHandoff('ticket-abc', post({ origin: hubOrigin }), res);

        expect(res.redirect).toHaveBeenCalledWith(303, signedInAt(next));
      });

      it.each([
        ['a cross-site POST', { 'sec-fetch-site': 'cross-site', origin: 'https://evil.example' }],
        ['a same-site POST from an app host', { 'sec-fetch-site': 'same-site', origin: 'https://ci-hermes-core-2-myorg.companionintelligence.com' }],
        ['a same-origin claim with another Origin', { 'sec-fetch-site': 'same-origin', origin: 'https://evil.example' }],
        ['no Fetch Metadata and a foreign Origin', { origin: 'https://evil.example' }],
        ['no Fetch Metadata and no Origin', {}],
        ['no Fetch Metadata and a null Origin', { origin: 'null' }],
        ['a cross-site POST with a null Origin', { 'sec-fetch-site': 'cross-site', origin: 'null' }],
      ])('refuses %s without spending the ticket or planting a session', async (_label, headers) => {
        liveTicket();
        const res = response();

        await authController.confirmBrowserHandoff('ticket-abc', post(headers), res);

        expect(cache.del).not.toHaveBeenCalled();
        expect(res.cookie).not.toHaveBeenCalled();
        expect(res.redirect).toHaveBeenCalledWith(303, '/?handoff=failed');
      });

      it('refuses a POST without a ticket', async () => {
        const res = response();

        await authController.confirmBrowserHandoff(undefined, post({ 'sec-fetch-site': 'same-origin', origin: hubOrigin }), res);

        expect(res.redirect).toHaveBeenCalledWith(303, '/?handoff=failed');
      });
    });

    /**
     * The desktop window is open at the Hub's address on its own computer, and Connect Memory can run there
     * (Companion-Hub#2715). A ticket for that address needs no public one, and is good at that address only.
     */
    describe("on the Hub's own computer", () => {
      const here = 'http://127.0.0.1:5002';
      const next = `${here}/api/memory-connect/start?app=urn:store:ci-hermes`;

      /** A request as it reaches the Hub's published port from this computer, through Docker's gateway. */
      const straightTo = (origin: string, headers: Record<string, string> = {}, over: Record<string, unknown> = {}) => {
        const sent: Record<string, string> = { host: new URL(origin).host, ...headers };
        return {
          method: 'GET',
          protocol: 'http',
          ip: '172.18.0.1',
          socket: { remoteAddress: '172.18.0.1' },
          hubSessionId: 'sess-1',
          cookies: {},
          headers: sent,
          get: vi.fn((name: string) => sent[name.toLowerCase()]),
          ...over,
        } as unknown as Request;
      };
      const response = () =>
        ({
          cookie: vi.fn(),
          redirect: vi.fn(),
          clearCookie: vi.fn(),
          status: vi.fn(),
          setHeader: vi.fn(),
          send: vi.fn(),
        }) as unknown as Response;
      const withTicketFor = (target: string) => {
        mockHubOrigin();
        config.get.mockReturnValue({ experimental: { insecureCookie: false } } as never);
        cache.get.mockImplementation(((key: string) =>
          key === 'browser_handoff:ticket-abc' ? JSON.stringify({ sessionId: 'sess-1', next: target }) : undefined) as never);
        sessionManager.resolveSessionUserId.mockReturnValue(7 as never);
        sessionManager.createSession.mockResolvedValue('browser-sess');
        userRepository.getUserDtoById.mockResolvedValue({ id: 7, username: 'op@example.com', accessStatus: 'active' } as never);
      };

      it.each(['http://127.0.0.1:5002', 'http://localhost:5002', 'http://127.0.0.1:5012'])(
        'mints a ticket for %s without any public address',
        async (origin) => {
          deviceRegistration.getFirstDeviceRegistration.mockResolvedValue(null as never);
          config.getConfig.mockReturnValue({ domain: 'example.com', localDomain: 'ci.lan' } as never);

          const { url } = await authController.mintBrowserHandoff({ next: `${origin}/api/memory-connect/start?app=a:b` }, straightTo(origin));

          expect(url?.startsWith(`${origin}/api/auth/browser-handoff?ticket=`)).toBe(true);
        },
      );

      it('signs the browser in at that address and goes on to the target, once', async () => {
        withTicketFor(next);
        const res = response();

        await authController.consumeBrowserHandoff('ticket-abc', straightTo(here, { 'sec-fetch-site': 'none' }), res);

        expect(cache.del).toHaveBeenCalledWith('browser_handoff:ticket-abc');
        expect(sessionManager.createSession).toHaveBeenCalledWith(7);
        expect(res.redirect).toHaveBeenCalledWith(signedInAt(next, handoffNonce(res)));
        // Plain http, so a Secure cookie would never come back to the page that checks it.
        expect(vi.mocked(res.cookie).mock.calls[0]?.[2]).toMatchObject({ secure: false });
      });

      it('still sends the desktop window through the public address for a target there', async () => {
        mockHubOrigin();

        const { url } = await authController.mintBrowserHandoff({ next: `${hubOrigin}/api/memory-connect/start?app=a:b` }, straightTo(here));

        expect(url?.startsWith(`${hubOrigin}/api/auth/browser-handoff?ticket=`)).toBe(true);
      });

      it.each([
        ['another program on this computer', 'http://127.0.0.1:9999/collect'],
        ['a second Hub on this computer', 'http://127.0.0.1:5003/api/memory-connect/start?app=a:b'],
        ['the other loopback name, which has a session of its own', 'http://localhost:5002/api/memory-connect/start?app=a:b'],
        ['a name that only starts like this computer', 'http://127.0.0.1:5002@evil.example/'],
      ])('mints no ticket for %s', async (_label, target) => {
        mockHubOrigin();

        await expect(authController.mintBrowserHandoff({ next: target }, straightTo(here))).rejects.toThrow('Unsupported handoff target');
        expect(cache.set).not.toHaveBeenCalled();
      });

      it.each([
        ['through the tunnel, naming this computer', straightTo(here, { 'cf-ray': '8c1f2e3d4a5b6c7d-AMS' })],
        [
          'through the tunnel, forwarding that name',
          straightTo(hubOrigin, { 'x-forwarded-host': '127.0.0.1:5002', 'cf-ray': '8c1f2e3d4a5b6c7d-AMS' }),
        ],
        ['through a proxy, from a public address', straightTo(here, { 'x-forwarded-for': '203.0.113.7' })],
        ['on the LAN address', straightTo('http://192.168.1.20:5002', {}, { ip: '192.168.1.50', socket: { remoteAddress: '192.168.1.50' } })],
        ['on the Private VPN address', straightTo('https://laptop.tail1234.ts.net', { 'x-forwarded-for': '100.101.102.103' })],
      ])('mints and redeems no such ticket for a browser that came %s', async (_label, request) => {
        withTicketFor(next);
        const res = response();

        await expect(authController.mintBrowserHandoff({ next }, request)).rejects.toThrow('Unsupported handoff target');
        await authController.consumeBrowserHandoff('ticket-abc', request, res);

        expect(cache.set).not.toHaveBeenCalled();
        expect(sessionManager.createSession).not.toHaveBeenCalled();
        expect(res.cookie).not.toHaveBeenCalled();
        expect(res.redirect).toHaveBeenCalledWith('/?handoff=failed');
      });

      it('asks first when a page or another program sent the browser here, and goes on from its own page only', async () => {
        withTicketFor(next);
        const asked = response();
        await authController.consumeBrowserHandoff('ticket-abc', straightTo(here, { 'sec-fetch-site': 'cross-site' }), asked);
        expect(vi.mocked(asked.send).mock.calls[0]?.[0]).toContain('Continue in this browser?');

        const press = (headers: Record<string, string>) => straightTo(here, headers, { method: 'POST' });
        for (const headers of [
          { 'sec-fetch-site': 'cross-site', origin: 'https://evil.example' },
          // Another port on this computer is the same site to a browser, never the same origin.
          { 'sec-fetch-site': 'same-site', origin: 'http://127.0.0.1:9999' },
          { origin: 'http://127.0.0.1:9999' },
          { origin: hubOrigin },
        ]) {
          const refused = response();
          await authController.confirmBrowserHandoff('ticket-abc', press(headers), refused);
          expect(refused.redirect).toHaveBeenCalledWith(303, '/?handoff=failed');
        }
        expect(cache.del).not.toHaveBeenCalled();
        expect(sessionManager.createSession).not.toHaveBeenCalled();

        const res = response();
        await authController.confirmBrowserHandoff('ticket-abc', press({ 'sec-fetch-site': 'same-origin', origin: here }), res);
        expect(res.redirect).toHaveBeenCalledWith(303, signedInAt(next, handoffNonce(res)));
      });
    });
  });

  /**
   * `cihub claim` — the headless way to create a Hub's first operator.
   *
   * The gap it closes: `cihub register` writes the device key and the organization id and stops. The
   * `user` row was only ever written by an interactive Portal login. `POST /api/auth/register`
   * refuses on a paired Hub, since the CI Account it would make is in no organization (#2061). So a
   * Hub installed over SSH came up paired and keyed but unable to authenticate its own operator API.
   *
   * These tests are about the three gates, because a claim route that is one gate short is a way in
   * rather than a way out: the host-local device key, a Hub that is actually paired, and no existing
   * operator. And about reuse: the row must come from `admitHubPerson`, so the rules on who may
   * become an operator have one home and cannot drift.
   */
  describe('POST /auth/hub/claim', () => {
    const claimReq = (over: Partial<Request> = {}) => ({ hubPrincipal: 'host-local', ...over }) as unknown as Request;

    const keyOf = (error: unknown) => {
      const response = (error as TranslatableError).getResponse();
      return typeof response === 'object' && response ? (response as { message?: string }).message : String(response);
    };

    beforeEach(() => {
      config.get.mockReturnValue('org-1' as never);
      deviceRegistration.getFirstDeviceRegistration.mockResolvedValue({ id: 'org-1' } as never);
      userRepository.getOperators.mockResolvedValue([] as never);
    });

    it('creates the first operator through admitHubPerson', async () => {
      authService.admitHubPerson.mockResolvedValue({ id: 1, username: 'owner@example.com' } as never);

      const result = await authController.claimHub({ email: 'Owner@Example.com' } as never, claimReq());

      expect(result).toEqual({ claimed: true, username: 'owner@example.com' });
      // Not a second user-creation path. `admitHubPerson` owns the first-operator bootstrap rule (the
      // one admission that skips the Portal membership check), so this route asks it rather than
      // writing a row of its own.
      // The device-key claim is the one subject-less first operator a paired Hub admits (#2062).
      expect(authService.admitHubPerson).toHaveBeenCalledWith(
        { issuer: '', subject: null, email: 'Owner@Example.com', emailVerified: false },
        { hostLocalClaim: true },
      );
    });

    it('refuses a caller who did not present the host-local key', async () => {
      // Pairing proves the ORG. The host-local key proves you are ON THE HUB — it lives in
      // state/settings.json, so presenting it means you could already read the Hub's credentials off
      // the disk. Without it this route would let anyone who can reach port 5002 own the appliance.
      // `portal-device` is Portal's push key, held by Portal (and, in its old form, by first-party
      // Memory's container): neither is someone on the box.
      for (const principal of [undefined, 'session', 'cli', 'portal-device'] as const) {
        const error = await authController.claimHub({ email: 'a@b.co' } as never, claimReq({ hubPrincipal: principal })).catch((err) => err);

        expect(keyOf(error)).toBe('AUTH_ERROR_HUB_CLAIM_REQUIRES_DEVICE_KEY');
        expect((error as TranslatableError).getStatus()).toBe(HttpStatus.UNAUTHORIZED);
      }
      expect(authService.admitHubPerson).not.toHaveBeenCalled();
    });

    it.each([
      ['no device registration row', null, 'org-1'],
      ['no organization id in settings', { id: 'org-1' }, null],
    ])('refuses a Hub that is not registered: %s', async (_label, registration, orgId) => {
      deviceRegistration.getFirstDeviceRegistration.mockResolvedValue(registration as never);
      config.get.mockReturnValue(orgId as never);

      const error = await authController.claimHub({ email: 'a@b.co' } as never, claimReq()).catch((err) => err);

      expect(keyOf(error)).toBe('AUTH_ERROR_HUB_NOT_REGISTERED');
      expect((error as TranslatableError).getStatus()).toBe(HttpStatus.CONFLICT);
      expect(authService.admitHubPerson).not.toHaveBeenCalled();
    });

    it('refuses a second operator, and says which condition refused it', async () => {
      // The whole safety of the bootstrap is that it happens ONCE: after the first operator exists,
      // everyone else goes through Portal and gets membership-checked. A claim that could run twice
      // would be a standing way to mint an unchecked operator on a working appliance.
      userRepository.getOperators.mockResolvedValue([{ id: 1, username: 'owner@example.com' }] as never);

      const error = await authController.claimHub({ email: 'someone-else@example.com' } as never, claimReq()).catch((err) => err);

      expect(keyOf(error)).toBe('AUTH_ERROR_HUB_ALREADY_CLAIMED');
      expect((error as TranslatableError).getStatus()).toBe(HttpStatus.CONFLICT);
      expect(authService.admitHubPerson).not.toHaveBeenCalled();
    });

    it('is idempotent for the address that already holds the Hub', async () => {
      // Re-running an installer must not create a second row, and must not silently succeed either:
      // the refusal is the same one, and it is what lets `cihub claim` exit 0 without acting.
      userRepository.getOperators.mockResolvedValue([{ id: 1, username: 'owner@example.com' }] as never);

      const error = await authController.claimHub({ email: 'owner@example.com' } as never, claimReq()).catch((err) => err);

      expect(keyOf(error)).toBe('AUTH_ERROR_HUB_ALREADY_CLAIMED');
      expect(authService.admitHubPerson).not.toHaveBeenCalled();
    });
  });

  describe('GET /auth/hub/claim', () => {
    it('reports the operator count and whether the Hub is paired', async () => {
      userRepository.getOperators.mockResolvedValue([{ id: 1 }, { id: 2 }] as never);
      deviceRegistration.getFirstDeviceRegistration.mockResolvedValue({ id: 'org-1' } as never);
      config.get.mockReturnValue('org-1' as never);

      await expect(authController.hubClaimStatus({ hubPrincipal: 'host-local' } as unknown as Request)).resolves.toEqual({
        claimed: true,
        operators: 2,
        registered: true,
      });
    });

    it('separates "no operator" from "not registered", which need different next steps', async () => {
      userRepository.getOperators.mockResolvedValue([] as never);
      deviceRegistration.getFirstDeviceRegistration.mockResolvedValue(null as never);
      config.get.mockReturnValue(null as never);

      await expect(authController.hubClaimStatus({ hubPrincipal: 'host-local' } as unknown as Request)).resolves.toEqual({
        claimed: false,
        operators: 0,
        registered: false,
      });
    });

    it('does not tell an unkeyed caller whether this appliance has an owner', async () => {
      // "This Hub has nobody on it" is the first sentence of an attack plan, and the only caller that
      // needs it — `cihub doctor` on the box — already holds the key.
      await expect(authController.hubClaimStatus({} as unknown as Request)).rejects.toBeInstanceOf(TranslatableError);
      expect(userRepository.getOperators).not.toHaveBeenCalled();
    });
  });
});

/**
 * Real HTTP dispatch: the handoff and cookie pages link this path, and calling
 * the handler directly would prove nothing about whether the router reaches it.
 */
describe('AuthController — GET /api/auth/favicon.png, real HTTP dispatch', () => {
  let app: INestApplication;
  let baseUrl: string;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [AuthController],
      providers: [
        { provide: AuthService, useValue: mock<AuthService>() },
        { provide: ForwardAuthSecretResolver, useValue: mock<ForwardAuthSecretResolver>() },
        { provide: LoggerService, useValue: mock<LoggerService>() },
        { provide: ConfigurationService, useValue: mock<ConfigurationService>() },
        { provide: CacheService, useValue: mock<CacheService>() },
        { provide: UserRepository, useValue: mock<UserRepository>() },
        { provide: FederatedIdentityRepository, useValue: mock<FederatedIdentityRepository>() },
        { provide: SessionManager, useValue: mock<SessionManager>() },
        { provide: RegistrationService, useValue: mock<RegistrationService>() },
        { provide: DeviceRegistrationRepository, useValue: mock<DeviceRegistrationRepository>() },
        { provide: BearerOrgMembershipCache, useValue: mock<BearerOrgMembershipCache>() },
        { provide: SessionUserCache, useValue: mock<SessionUserCache>() },
        { provide: ForwardAuthIdentityResolver, useValue: mock<ForwardAuthIdentityResolver>() },
        // Memory's answer about an API key; tests that care set what Memory would answer.
        { provide: MemoryApiKeyCheck, useValue: mock<MemoryApiKeyCheck>() },
        { provide: AppViewGate, useValue: mock<AppViewGate>() },
        { provide: AppStartingPageService, useValue: mock<AppStartingPageService>() },
        AuthRateLimiter,
        { provide: ProxyTrustService, useValue: mock<ProxyTrustService>() },
      ],
    }).compile();

    app = moduleRef.createNestApplication();
    // Mirrors main.ts, so this is the path the pages actually link.
    app.setGlobalPrefix('/api');
    await app.init();
    await app.listen(0);
    const address = app.getHttpServer().address();
    baseUrl = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`;
  });

  afterAll(async () => {
    await app?.close();
  });

  it('serves the brand PNG to a browser with no session', async () => {
    const res = await fetch(`${baseUrl}${HUB_FAVICON_PATH}`);

    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('image/png');
    expect(res.headers.get('cache-control')).toBe('public, max-age=86400');
    expect(Buffer.from(await res.arrayBuffer()).equals(HUB_FAVICON_PNG)).toBe(true);
  });
});

describe('AuthController — POST /api/auth/portal/desktop-waiting, real HTTP dispatch', () => {
  const HUB_LOCAL_KEY = '3f'.repeat(32);
  let app: INestApplication;
  let baseUrl: string;
  const config = mock<ConfigurationService>();
  const cache = mock<CacheService>();

  beforeAll(async () => {
    config.get.mockImplementation(((key: string) => (key === 'hubLocalKey' ? HUB_LOCAL_KEY : undefined)) as never);
    const moduleRef = await Test.createTestingModule({
      controllers: [AuthController],
      providers: [
        { provide: AuthService, useValue: mock<AuthService>() },
        { provide: ForwardAuthSecretResolver, useValue: mock<ForwardAuthSecretResolver>() },
        { provide: LoggerService, useValue: mock<LoggerService>() },
        { provide: ConfigurationService, useValue: config },
        { provide: CacheService, useValue: cache },
        { provide: UserRepository, useValue: mock<UserRepository>() },
        { provide: FederatedIdentityRepository, useValue: mock<FederatedIdentityRepository>() },
        { provide: SessionManager, useValue: mock<SessionManager>() },
        { provide: RegistrationService, useValue: mock<RegistrationService>() },
        { provide: DeviceRegistrationRepository, useValue: mock<DeviceRegistrationRepository>() },
        { provide: BearerOrgMembershipCache, useValue: mock<BearerOrgMembershipCache>() },
        { provide: SessionUserCache, useValue: mock<SessionUserCache>() },
        { provide: ForwardAuthIdentityResolver, useValue: mock<ForwardAuthIdentityResolver>() },
        // Memory's answer about an API key; tests that care set what Memory would answer.
        { provide: MemoryApiKeyCheck, useValue: mock<MemoryApiKeyCheck>() },
        { provide: AppViewGate, useValue: mock<AppViewGate>() },
        { provide: AppStartingPageService, useValue: mock<AppStartingPageService>() },
        AuthRateLimiter,
        { provide: ProxyTrustService, useValue: mock<ProxyTrustService>() },
      ],
    }).compile();

    app = moduleRef.createNestApplication();
    app.setGlobalPrefix('/api');
    await app.init();
    await app.listen(0);
    const address = app.getHttpServer().address();
    baseUrl = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`;
  });

  afterAll(async () => {
    await app?.close();
  });

  afterEach(() => {
    cache.set.mockClear();
  });

  it('answers 204 to the challenge, path and headers the desktop shell sends', async () => {
    const challenge = await fetch(`${baseUrl}/api/auth/portal/desktop-waiting/challenge`, { method: 'POST' });
    expect(challenge.status).toBe(200);
    const { nonce } = (await challenge.json()) as { nonce: string };

    const res = await fetch(`${baseUrl}/api/auth/portal/desktop-waiting`, {
      method: 'POST',
      headers: { 'X-CI-Hub-Desktop-Nonce': nonce, 'X-CI-Hub-Desktop-Proof': desktopSignInWaitProof(HUB_LOCAL_KEY, nonce) },
    });

    expect(res.status).toBe(204);
    expect(cache.set).toHaveBeenCalledWith('portal_sso_desktop_present', '1', 600);
  });

  it('answers 401 without the proof', async () => {
    const res = await fetch(`${baseUrl}/api/auth/portal/desktop-waiting`, { method: 'POST' });

    expect(res.status).toBe(401);
    expect(cache.set).not.toHaveBeenCalled();
  });
});
