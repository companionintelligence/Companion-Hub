import { CacheService } from '@/core/cache/cache.service';
import { PasswordService } from '@/core/password/password.service';
import { FederatedIdentityRepository } from '@/modules/user/federated-identity.repository';
import { UserRepository } from '@/modules/user/user.repository';
import { ConfigurationService } from '@/core/config/configuration.service';
import { EncryptionService } from '@/core/encryption/encryption.service';
import { TotpAuthenticator } from '../utils/totp-authenticator';
import { FilesystemService } from '@/core/filesystem/filesystem.service';
import { LoggerService } from '@/core/logger/logger.service';
import { Test } from '@nestjs/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mock, type MockProxy } from 'vitest-mock-extended';
import { AuthService, totpSessionCacheKey } from '../auth.service';
import { SessionManager } from '../session.manager';
import { BearerOrgMembershipCache } from '../bearer-org-membership.cache';
import { SessionUserCache } from '@/core/cache/session-user.cache';
import { PortalClientService } from '@/core/portal/portal-client.service';
import { DeviceRegistrationRepository } from '@/modules/registration/device-registration.repository';
import { REGISTRATION_STATUS_READER, type RegistrationStatus } from '@/modules/registration/registration-state';
import { ApiKeyService } from '@/modules/api-keys/api-key.service';
import type { LoginBody } from '../dto/auth.dto';
import axios from 'axios';

vi.mock('axios', () => ({
  default: {
    post: vi.fn(),
    get: vi.fn(),
  },
}));

describe('AuthService', () => {
  let authService: AuthService;
  let userRepository: MockProxy<UserRepository>;
  let federatedIdentityRepository: MockProxy<FederatedIdentityRepository>;
  let sessionManager: MockProxy<SessionManager>;
  let cacheService: MockProxy<CacheService>;
  let configurationService: MockProxy<ConfigurationService>;
  let passwordService: MockProxy<PasswordService>;
  let portal: MockProxy<PortalClientService>;
  let deviceRegistration: MockProxy<DeviceRegistrationRepository>;
  let bearerOrgMembership: MockProxy<BearerOrgMembershipCache>;
  let encryptionService: MockProxy<EncryptionService>;
  let apiKeys: MockProxy<ApiKeyService>;
  let logger: MockProxy<LoggerService>;
  /** `RegistrationService`'s in-memory status, which `GET /api/registration/phase` reports. */
  const registrationStatus = { getRegistrationStatus: vi.fn<() => RegistrationStatus>() };

  beforeEach(async () => {
    registrationStatus.getRegistrationStatus.mockReset();
    registrationStatus.getRegistrationStatus.mockReturnValue({ phase: 'publicly_ready', degradedReasons: [], registered: true });
    vi.mocked(axios.post).mockReset();
    vi.mocked(axios.get).mockReset();

    const moduleRef = await Test.createTestingModule({
      providers: [
        AuthService,
        { provide: UserRepository, useValue: mock<UserRepository>() },
        { provide: FederatedIdentityRepository, useValue: mock<FederatedIdentityRepository>() },
        { provide: PasswordService, useValue: mock<PasswordService>() },
        { provide: SessionManager, useValue: mock<SessionManager>() },
        { provide: CacheService, useValue: mock<CacheService>() },
        { provide: ConfigurationService, useValue: mock<ConfigurationService>() },
        { provide: EncryptionService, useValue: mock<EncryptionService>() },
        { provide: FilesystemService, useValue: mock<FilesystemService>() },
        { provide: LoggerService, useValue: mock<LoggerService>() },
        { provide: SessionUserCache, useValue: mock<SessionUserCache>() },
        { provide: PortalClientService, useValue: mock<PortalClientService>() },
        { provide: DeviceRegistrationRepository, useValue: mock<DeviceRegistrationRepository>() },
        { provide: BearerOrgMembershipCache, useValue: mock<BearerOrgMembershipCache>() },
        { provide: ApiKeyService, useValue: mock<ApiKeyService>() },
        { provide: REGISTRATION_STATUS_READER, useValue: registrationStatus },
      ],
    }).compile();

    authService = moduleRef.get(AuthService);
    userRepository = moduleRef.get(UserRepository);
    federatedIdentityRepository = moduleRef.get(FederatedIdentityRepository);
    sessionManager = moduleRef.get(SessionManager);
    cacheService = moduleRef.get(CacheService);
    configurationService = moduleRef.get(ConfigurationService);
    passwordService = moduleRef.get(PasswordService);
    portal = moduleRef.get(PortalClientService);
    deviceRegistration = moduleRef.get(DeviceRegistrationRepository);
    bearerOrgMembership = moduleRef.get(BearerOrgMembershipCache);
    encryptionService = moduleRef.get(EncryptionService);
    apiKeys = moduleRef.get(ApiKeyService);
    logger = moduleRef.get(LoggerService);
    userRepository.getOperators.mockResolvedValue([]);
    federatedIdentityRepository.findByIssuerSubject.mockResolvedValue(undefined as never);
    federatedIdentityRepository.findByUserId.mockResolvedValue([] as never);
    deviceRegistration.getFirstDeviceRegistration.mockResolvedValue(null as never);
    userRepository.updateUser.mockImplementation(async (_id, data) => ({ id: _id, ...data }) as never);
    passwordService.hash.mockResolvedValue('hashed-local' as never);
  });

  describe('a refusal the person caused answers 400 and is not reported as a crash', () => {
    const user = { id: 7, username: 'owner@example.com', password: 'hash', totpEnabled: true, totpSecret: 'enc', salt: 'salt' };
    const refused = (message: string) => ({ message, status: 400 });

    beforeEach(() => {
      configurationService.get.mockReturnValue(false as never);
      userRepository.getUserById.mockResolvedValue(user as never);
      passwordService.verify.mockResolvedValue(false as never);
    });

    afterEach(() => {
      vi.mocked(TotpAuthenticator.check).mockRestore?.();
    });

    it('a wrong current password in Change password', async () => {
      await expect(authService.changePassword({ userId: 7, currentPassword: 'wrong', newPassword: 'long-enough-1' })).rejects.toMatchObject(
        refused('AUTH_ERROR_INVALID_PASSWORD'),
      );
    });

    it('a wrong password in Change username', async () => {
      await expect(authService.changeUsername({ userId: 7, password: 'wrong', newUsername: 'new@example.com' })).rejects.toMatchObject(
        refused('AUTH_ERROR_INVALID_PASSWORD'),
      );
    });

    it('a new password that is too short', async () => {
      passwordService.verify.mockResolvedValue(true as never);

      await expect(authService.changePassword({ userId: 7, currentPassword: 'right', newPassword: 'short' })).rejects.toMatchObject(
        refused('AUTH_ERROR_INVALID_PASSWORD_LENGTH'),
      );
    });

    it('a username that is not an email or is already taken', async () => {
      passwordService.verify.mockResolvedValue(true as never);

      await expect(authService.changeUsername({ userId: 7, password: 'right', newUsername: 'not-an-email' })).rejects.toMatchObject(
        refused('AUTH_ERROR_INVALID_USERNAME'),
      );

      userRepository.getUserByUsername.mockResolvedValue({ id: 8 } as never);
      await expect(authService.changeUsername({ userId: 7, password: 'right', newUsername: 'taken@example.com' })).rejects.toMatchObject(
        refused('AUTH_ERROR_USER_ALREADY_EXISTS'),
      );
    });

    it('a wrong password in the 2FA "Password needed" dialog, to turn it on or off', async () => {
      await expect(authService.disableTotp({ userId: 7, password: 'wrong' })).rejects.toMatchObject(refused('AUTH_ERROR_INVALID_PASSWORD'));

      userRepository.getUserById.mockResolvedValue({ ...user, totpEnabled: false } as never);
      await expect(authService.getTotpUri({ userId: 7, password: 'wrong' })).rejects.toMatchObject(refused('AUTH_ERROR_INVALID_PASSWORD'));
    });

    it('a wrong code on the sign-in 2FA page and a 2FA page that has expired', async () => {
      const PENDING = '0b4c7f2e-3a51-4d8e-9c6a-1f2e3d4c5b6a';
      const store = new Map<string, string>([[`totp-session:${PENDING}`, '7']]);
      cacheService.get.mockImplementation((key: string) => store.get(key) as never);
      cacheService.set.mockImplementation(((key: string, value: string) => store.set(key, value)) as never);
      vi.spyOn(TotpAuthenticator, 'check').mockReturnValue(false);
      encryptionService.decrypt.mockReturnValue('secret' as never);

      await expect(authService.verifyTotp({ totpSessionId: PENDING, totpCode: '000000' })).rejects.toMatchObject(
        refused('AUTH_ERROR_TOTP_INVALID_CODE'),
      );
      await expect(authService.verifyTotp({ totpSessionId: '9f8e7d6c-5b4a-4c3d-8e2f-1a0b9c8d7e6f', totpCode: '000000' })).rejects.toMatchObject(
        refused('AUTH_ERROR_TOTP_SESSION_NOT_FOUND'),
      );

      // A request already past the first check when another one ended the session.
      cacheService.get.mockReturnValueOnce('7' as never).mockReturnValueOnce(undefined as never);
      await expect(authService.verifyTotp({ totpSessionId: PENDING, totpCode: '000000' })).rejects.toMatchObject(
        refused('AUTH_ERROR_TOTP_SESSION_NOT_FOUND'),
      );
    });

    it('a wrong code when turning 2FA on', async () => {
      userRepository.getUserById.mockResolvedValue({ ...user, totpEnabled: false } as never);
      vi.spyOn(TotpAuthenticator, 'check').mockReturnValue(false);
      encryptionService.decrypt.mockReturnValue('secret' as never);

      await expect(authService.setupTotp({ userId: 7, totpCode: '000000' })).rejects.toMatchObject(refused('AUTH_ERROR_TOTP_INVALID_CODE'));
    });
  });

  describe('TOTP sign-in', () => {
    const SESSION = '5d2a9e1c-7b3f-4a6d-8c0e-2f1b3a4c5d6e';
    const OTHER = '6e3b0f2d-8c4a-4b7e-9d1f-3a2c4b5d6e7f';
    const keyOf = (id: string) => totpSessionCacheKey(id) as string;
    const user = { id: 7, totpEnabled: true, totpSecret: 'enc', salt: 'salt', accessStatus: 'active' };
    let store: Map<string, { value: string; ttl: number | undefined }>;

    afterEach(() => {
      vi.mocked(TotpAuthenticator.check).mockRestore?.();
    });

    beforeEach(() => {
      // A cache that behaves like one: the cap is state kept across calls.
      store = new Map();
      cacheService.set.mockImplementation(((key: string, value: string, ttl?: number) => {
        store.set(key, { value, ttl });
      }) as never);
      cacheService.get.mockImplementation(((key: string) => store.get(key)?.value) as never);
      cacheService.del.mockImplementation(((key: string) => {
        store.delete(key);
      }) as never);

      userRepository.getUserById.mockResolvedValue(user as never);
      encryptionService.decrypt.mockReturnValue('secret' as never);
      sessionManager.createSession.mockResolvedValue('session-id' as never);
    });

    it('gives a password-verified sign-in five minutes to produce its code, not a day', async () => {
      configurationService.getConfig.mockReturnValue({ ciCloudUrl: 'https://hub.example.com' } as never);
      vi.mocked(axios.post).mockResolvedValue({ status: 200, data: {} });
      userRepository.getUserByUsername.mockResolvedValue({ id: 2, password: 'hashedPassword', totpEnabled: 1 } as never);

      const { totpSessionId } = (await authService.login({ username: 'totp@example.com', password: 'Password1!' })) as { totpSessionId: string };

      expect(store.get(keyOf(totpSessionId))?.ttl).toBe(300);
    });

    it('hands a DID sign-in the same five-minute second step, and verifyTotp finishes it', async () => {
      const totpSessionId = authService.beginTotpStep(7);

      expect(store.get(keyOf(totpSessionId))).toEqual({ value: '7', ttl: 300 });
      vi.spyOn(TotpAuthenticator, 'check').mockReturnValue(true);

      await expect(authService.verifyTotp({ totpSessionId, totpCode: '123456' })).resolves.toEqual({ sessionId: 'session-id' });
      expect(sessionManager.createSession).toHaveBeenCalledWith(7);
    });

    it('hands every DID sign-in a step id of its own: never one shared by two people, nor by one person twice', () => {
      const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

      const first = authService.beginTotpStep(7);
      const second = authService.beginTotpStep(8);
      const again = authService.beginTotpStep(7);

      expect(new Set([first, second, again]).size).toBe(3);
      for (const id of [first, second, again]) {
        expect(id).toMatch(UUID_V4);
      }
      // Each is filed under its own id with its own person: a constant would leave one entry for everybody.
      expect(store.get(keyOf(first))).toEqual({ value: '7', ttl: 300 });
      expect(store.get(keyOf(second))).toEqual({ value: '8', ttl: 300 });
      expect(store.get(keyOf(again))).toEqual({ value: '7', ttl: 300 });
    });

    it('accepts a right code and clears the session and its attempt counter', async () => {
      store.set(keyOf(SESSION), { value: '7', ttl: 300 });
      store.set(`${keyOf(SESSION)}:attempts`, { value: '3', ttl: 300 });
      vi.spyOn(TotpAuthenticator, 'check').mockReturnValue(true);

      await expect(authService.verifyTotp({ totpSessionId: SESSION, totpCode: '123456' })).resolves.toEqual({ sessionId: 'session-id' });

      expect(store.has(keyOf(SESSION))).toBe(false);
      expect(store.has(`${keyOf(SESSION)}:attempts`)).toBe(false);
    });

    it('answers a wrong code with "invalid" and keeps the session open for another try', async () => {
      store.set(keyOf(SESSION), { value: '7', ttl: 300 });
      vi.spyOn(TotpAuthenticator, 'check').mockReturnValue(false);

      await expect(authService.verifyTotp({ totpSessionId: SESSION, totpCode: '000000' })).rejects.toThrow('AUTH_ERROR_TOTP_INVALID_CODE');

      expect(store.has(keyOf(SESSION))).toBe(true);
      expect(store.get(`${keyOf(SESSION)}:attempts`)?.value).toBe('1');
    });

    it('ends the session on the fifth wrong code, so six digits cannot be guessed at without limit', async () => {
      store.set(keyOf(SESSION), { value: '7', ttl: 300 });
      vi.spyOn(TotpAuthenticator, 'check').mockReturnValue(false);

      for (let i = 0; i < 4; i++) {
        await expect(authService.verifyTotp({ totpSessionId: SESSION, totpCode: '000000' })).rejects.toThrow('AUTH_ERROR_TOTP_INVALID_CODE');
      }
      await expect(authService.verifyTotp({ totpSessionId: SESSION, totpCode: '000000' })).rejects.toMatchObject({
        message: 'AUTH_ERROR_TOTP_TOO_MANY_ATTEMPTS',
        status: 429,
      });

      expect(store.has(keyOf(SESSION))).toBe(false);
      expect(store.has(`${keyOf(SESSION)}:attempts`)).toBe(false);
      // And the session being gone is what stops the sixth guess, even a correct one.
      vi.spyOn(TotpAuthenticator, 'check').mockReturnValue(true);
      await expect(authService.verifyTotp({ totpSessionId: SESSION, totpCode: '123456' })).rejects.toThrow('AUTH_ERROR_TOTP_SESSION_NOT_FOUND');
      expect(sessionManager.createSession).not.toHaveBeenCalled();
    });

    it('tests at most five codes out of a burst sent in parallel, even though every request is past the first check', async () => {
      store.set(keyOf(SESSION), { value: '7', ttl: 300 });
      const check = vi.spyOn(TotpAuthenticator, 'check').mockReturnValue(false);

      const outcomes = await Promise.allSettled(
        Array.from({ length: 300 }, (_, i) => authService.verifyTotp({ totpSessionId: SESSION, totpCode: String(i).padStart(6, '0') })),
      );

      expect(check).toHaveBeenCalledTimes(5);
      expect(outcomes.filter((outcome) => outcome.status === 'fulfilled')).toHaveLength(0);
      expect(store.has(keyOf(SESSION))).toBe(false);
    });

    it('gives one session to two parallel requests that carry the same right code', async () => {
      store.set(keyOf(SESSION), { value: '7', ttl: 300 });
      vi.spyOn(TotpAuthenticator, 'check').mockReturnValue(true);

      const outcomes = await Promise.allSettled([
        authService.verifyTotp({ totpSessionId: SESSION, totpCode: '123456' }),
        authService.verifyTotp({ totpSessionId: SESSION, totpCode: '123456' }),
      ]);

      expect(outcomes.filter((outcome) => outcome.status === 'fulfilled')).toHaveLength(1);
      expect(sessionManager.createSession).toHaveBeenCalledTimes(1);
    });

    // The id comes back from the client. It once named the cache entry by itself, so any entry whose
    // value reads as a user id (an attempts counter holds "1") could stand in for a pending sign-in,
    // and the success and too-many-tries paths deleted whatever key it named.
    it('reads and deletes only a pending sign-in, never another cache entry the client names', async () => {
      store.set('mint-counter', { value: '7', ttl: 300 });
      store.set(keyOf(SESSION), { value: '7', ttl: 300 });
      vi.spyOn(TotpAuthenticator, 'check').mockReturnValue(true);

      for (const named of ['mint-counter', keyOf(SESSION), `totp-attempts:${SESSION}`, `${SESSION}\n`]) {
        await expect(authService.verifyTotp({ totpSessionId: named, totpCode: '123456' })).rejects.toThrow('AUTH_ERROR_TOTP_SESSION_NOT_FOUND');
      }
      expect(store.has('mint-counter')).toBe(true);
      expect(store.has(keyOf(SESSION))).toBe(true);
      expect(sessionManager.createSession).not.toHaveBeenCalled();
    });

    it('counts each pending sign-in on its own', async () => {
      store.set(keyOf(OTHER), { value: '7', ttl: 300 });
      store.set(keyOf(SESSION), { value: '7', ttl: 300 });
      vi.spyOn(TotpAuthenticator, 'check').mockReturnValue(false);

      for (let i = 0; i < 4; i++) {
        await expect(authService.verifyTotp({ totpSessionId: OTHER, totpCode: '000000' })).rejects.toThrow('AUTH_ERROR_TOTP_INVALID_CODE');
      }

      await expect(authService.verifyTotp({ totpSessionId: SESSION, totpCode: '000000' })).rejects.toThrow('AUTH_ERROR_TOTP_INVALID_CODE');
    });
  });

  it('should be defined', () => {
    expect(authService).toBeDefined();
  });

  describe('login', () => {
    it('should return sessionId after Companion Account sign-in', async () => {
      const loginBody: LoginBody = { username: 'test@example.com', password: 'Password1!' };
      const mockUser = { id: 1, password: 'hashedPassword', totpEnabled: false };

      configurationService.getConfig.mockReturnValue({ ciCloudUrl: 'https://hub.example.com' } as never);
      vi.mocked(axios.post).mockResolvedValue({
        status: 200,
        data: {},
      });
      userRepository.getUserByUsername.mockResolvedValue(mockUser as never);
      sessionManager.createSession.mockResolvedValue('session-id' as never);

      const result = await authService.login(loginBody);

      expect(result).toEqual({ sessionId: 'session-id' });
      expect(sessionManager.createSession).toHaveBeenCalledWith(1);
    });

    it('surfaces Portal 429 as a wait instead of bad credentials', async () => {
      const loginBody: LoginBody = { username: 'test@example.com', password: 'Password1!' };

      configurationService.getConfig.mockReturnValue({ ciCloudUrl: 'https://hub.example.com' } as never);
      vi.mocked(axios.post).mockResolvedValue({
        status: 429,
        data: {},
        headers: { 'retry-after': '12' },
      });

      await expect(authService.login(loginBody)).rejects.toMatchObject({
        message: 'AUTH_ERROR_RATE_LIMITED',
        status: 429,
      });
      expect(sessionManager.createSession).not.toHaveBeenCalled();
    });

    describe('naming the visitor to CI Portal, which limits sign-ins per visitor only when it knows who sent them', () => {
      const loginBody: LoginBody = { username: 'test@example.com', password: 'Password1!' };
      const portalRequest = () => {
        const [url, payload, init] = vi.mocked(axios.post).mock.calls[0] ?? [];
        return { url, payload, headers: (init as { headers?: Record<string, string> } | undefined)?.headers ?? {} };
      };
      const paired = () =>
        configurationService.get.mockImplementation(((key: string) => (key === 'ciHubApiKey' ? 'hub-device-key' : undefined)) as never);

      beforeEach(() => {
        configurationService.getConfig.mockReturnValue({ ciCloudUrl: 'https://hub.example.com' } as never);
        vi.mocked(axios.post).mockResolvedValue({ status: 200, data: {} });
        userRepository.getUserByUsername.mockResolvedValue({ id: 1, password: 'hashedPassword', totpEnabled: false } as never);
        sessionManager.createSession.mockResolvedValue('session-id' as never);
      });

      it("sends the visitor's address with this Hub's device key", async () => {
        paired();

        await authService.login(loginBody, { visitorAddress: '198.51.100.20' });

        expect(portalRequest().url).toMatch(/\/api\/auth\/sign-in\/email$/);
        expect(portalRequest().payload).toEqual({ email: 'test@example.com', password: 'Password1!' });
        expect(portalRequest().headers).toMatchObject({ 'x-device-key': 'hub-device-key', 'x-hub-visitor-ip': '198.51.100.20' });
        // CI Portal's sign-in limit reads only x-device-key, so the key goes nowhere else on this route.
        expect(portalRequest().headers).not.toHaveProperty('Authorization');
      });

      it('sends neither from a Hub that is not paired, since CI Portal believes the address only with a device key', async () => {
        await authService.login(loginBody, { visitorAddress: '198.51.100.20' });

        expect(portalRequest().headers).not.toHaveProperty('x-device-key');
        expect(portalRequest().headers).not.toHaveProperty('x-hub-visitor-ip');
      });

      it('sends neither when it has no address to name', async () => {
        paired();

        await authService.login(loginBody);

        expect(portalRequest().headers).not.toHaveProperty('x-device-key');
        expect(portalRequest().headers).not.toHaveProperty('x-hub-visitor-ip');
      });

      it("logs CI Portal's refusal once for the wait it asks for, without the person's email or address", async () => {
        vi.useFakeTimers({ toFake: ['performance'] });
        try {
          paired();
          vi.mocked(axios.post).mockResolvedValue({ status: 429, data: {}, headers: { 'retry-after': '12' } });
          const refused = () => expect(authService.login(loginBody, { visitorAddress: '198.51.100.20' })).rejects.toMatchObject({ status: 429 });

          await refused();
          await refused();
          expect(logger.warn).toHaveBeenCalledTimes(1);

          vi.advanceTimersByTime(12_001);
          await refused();
          expect(logger.warn).toHaveBeenCalledTimes(2);

          const logged = JSON.stringify(logger.warn.mock.calls);
          expect(logged).toContain('12');
          expect(logged).not.toContain('test@example.com');
          expect(logged).not.toContain('198.51.100.20');
        } finally {
          vi.useRealTimers();
        }
      });

      it('does not let a refused sign-up hide the sign-in refusals that follow', async () => {
        vi.mocked(axios.post).mockResolvedValue({ status: 429, data: {}, headers: { 'retry-after': '3600' } });
        userRepository.getUserByUsername.mockResolvedValueOnce(undefined as never);

        await expect(authService.register({ username: 'new@example.com', password: 'Password1!' } as never)).rejects.toMatchObject({ status: 429 });
        await expect(authService.login(loginBody)).rejects.toMatchObject({ status: 429 });

        expect(logger.warn).toHaveBeenCalledTimes(2);
        expect(logger.warn).toHaveBeenLastCalledWith(expect.stringContaining('/api/auth/sign-in/email'), expect.anything());
      });

      it('says the wait is its own when CI Portal names none', async () => {
        vi.mocked(axios.post).mockResolvedValue({ status: 429, data: {}, headers: {} });

        await expect(authService.login(loginBody)).rejects.toMatchObject({ status: 429 });

        expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('names no wait'), expect.objectContaining({ retryAfterSeconds: null }));
      });
    });

    it('should return totpSessionId if totp is enabled', async () => {
      const loginBody: LoginBody = { username: 'totp@example.com', password: 'Password1!' };
      const mockUser = { id: 2, password: 'hashedPassword', totpEnabled: 1 };

      configurationService.getConfig.mockReturnValue({ ciCloudUrl: 'https://hub.example.com' } as never);
      vi.mocked(axios.post).mockResolvedValue({
        status: 200,
        data: {},
      });
      userRepository.getUserByUsername.mockResolvedValue(mockUser as never);

      const result = await authService.login(loginBody);

      expect(result).toHaveProperty('totpSessionId');
      expect(cacheService.set).toHaveBeenCalled();
      expect(sessionManager.createSession).not.toHaveBeenCalled();
    });

    it('caches the Companion password after a successful online login', async () => {
      const loginBody: LoginBody = { username: 'test@example.com', password: 'Password1!' };
      configurationService.getConfig.mockReturnValue({ ciCloudUrl: 'https://hub.example.com' } as never);
      vi.mocked(axios.post).mockResolvedValue({
        status: 200,
        data: { user: { id: 'portal-sub', email: 'test@example.com', emailVerified: true } },
      });
      userRepository.getUserByUsername.mockResolvedValue({
        id: 1,
        username: 'test@example.com',
        totpEnabled: false,
        accessStatus: 'active',
      } as never);
      federatedIdentityRepository.findByIssuerSubject.mockResolvedValue({ id: 1, userId: 1 } as never);
      userRepository.getUserById.mockResolvedValue({ id: 1, username: 'test@example.com', accessStatus: 'active' } as never);
      deviceRegistration.getFirstDeviceRegistration.mockResolvedValue({ id: 'org-1' } as never);
      portal.whoisApps.mockResolvedValue({
        status: 200,
        body: { organizations: [{ organizationId: 'org-1', user: { role: 'admin' }, apps: [] }] },
      });
      sessionManager.createSession.mockResolvedValue('session-id' as never);

      await authService.login(loginBody);

      expect(passwordService.hash).toHaveBeenCalledWith('Password1!');
      expect(userRepository.updateUser).toHaveBeenCalledWith(
        1,
        expect.objectContaining({ password: 'hashed-local', localPasswordSetAt: expect.any(String) }),
      );
    });

    it('admits an existing active user from the local hash when Portal is unreachable', async () => {
      const loginBody: LoginBody = { username: 'test@example.com', password: 'Password1!' };
      configurationService.getConfig.mockReturnValue({ ciCloudUrl: 'https://hub.example.com' } as never);
      const unreachable = Object.assign(new Error('connect ECONNREFUSED'), { isAxiosError: true, code: 'ECONNREFUSED' });
      vi.mocked(axios.post).mockRejectedValue(unreachable);
      userRepository.getOperators.mockResolvedValue([{ id: 4, username: 'test@example.com' }] as never);
      userRepository.getUserByUsername.mockResolvedValue({
        id: 4,
        username: 'test@example.com',
        password: 'cached-hash',
        totpEnabled: false,
        accessStatus: 'active',
        localPasswordSetAt: '2026-09-11T00:00:00.000Z',
      } as never);
      passwordService.verify.mockResolvedValue(true as never);
      sessionManager.createSession.mockResolvedValue('offline-session' as never);

      await expect(authService.login(loginBody)).resolves.toEqual({ sessionId: 'offline-session' });
      expect(sessionManager.createSession).toHaveBeenCalledWith(4);
    });

    it('refuses offline login when no Companion password has been cached', async () => {
      const loginBody: LoginBody = { username: 'test@example.com', password: 'Password1!' };
      configurationService.getConfig.mockReturnValue({ ciCloudUrl: 'https://hub.example.com' } as never);
      vi.mocked(axios.post).mockResolvedValue({ status: 503, data: {} });
      userRepository.getOperators.mockResolvedValue([{ id: 4, username: 'test@example.com' }] as never);
      userRepository.getUserByUsername.mockResolvedValue({
        id: 4,
        username: 'test@example.com',
        password: 'random-bootstrap',
        accessStatus: 'active',
        localPasswordSetAt: null,
      } as never);

      await expect(authService.login(loginBody)).rejects.toMatchObject({ message: 'AUTH_ERROR_INVALID_CREDENTIALS' });
      expect(passwordService.verify).not.toHaveBeenCalled();
    });

    // `/login` is a paired Hub's first-run page (#2061). With no admin yet there is no cached password,
    // so a Portal outage must not read as wrong credentials.
    it('answers 503, not "email or password didn\'t match", when Portal is unreachable on a Hub with no admin yet', async () => {
      const loginBody: LoginBody = { username: 'owner@example.com', password: 'Password1!' };
      configurationService.getConfig.mockReturnValue({ ciCloudUrl: 'https://hub.example.com' } as never);
      vi.mocked(axios.post).mockRejectedValue(Object.assign(new Error('connect ECONNREFUSED'), { isAxiosError: true, code: 'ECONNREFUSED' }));

      await expect(authService.login(loginBody)).rejects.toMatchObject({
        message: 'AUTH_ERROR_FIRST_SIGN_IN_PORTAL_UNREACHABLE',
        status: 503,
      });
      expect(userRepository.getUserByUsername).not.toHaveBeenCalled();
      expect(sessionManager.createSession).not.toHaveBeenCalled();
    });

    it('does not fall back to the local hash when Portal rejects the password', async () => {
      const loginBody: LoginBody = { username: 'test@example.com', password: 'wrong' };
      configurationService.getConfig.mockReturnValue({ ciCloudUrl: 'https://hub.example.com' } as never);
      vi.mocked(axios.post).mockResolvedValue({ status: 401, data: {} });
      userRepository.getUserByUsername.mockResolvedValue({
        id: 4,
        username: 'test@example.com',
        password: 'cached-hash',
        accessStatus: 'active',
        localPasswordSetAt: '2026-09-11T00:00:00.000Z',
      } as never);

      await expect(authService.login(loginBody)).rejects.toMatchObject({ message: 'AUTH_ERROR_INVALID_CREDENTIALS' });
      expect(passwordService.verify).not.toHaveBeenCalled();
    });
  });

  describe('getCookieDomain', () => {
    it('should return undefined if the domain is localhost', async () => {
      const domain = 'localhost';
      const result = await authService.getCookieDomain(domain);
      expect(result).toBeUndefined();
    });

    it('should return undefined if the domain is an IP address', async () => {
      const domain = '192.168.3.20';
      const result = await authService.getCookieDomain(domain);
      expect(result).toBeUndefined();
    });

    it('should return with subdomain', async () => {
      const domain = 'example.duckdns.org';
      const result = await authService.getCookieDomain(domain);

      expect(result).toBe(`.${domain}`);
    });

    it('should return input if domain is not using a standard tld', async () => {
      const domain = 'example.whatever';
      const result = await authService.getCookieDomain(domain);

      expect(result).toBe(`.${domain}`);
    });

    it('should return all subdomains when using multiple levels of subdomains', async () => {
      const domain = 'sub.sub.duckdns.org';
      const result = await authService.getCookieDomain(domain);

      expect(result).toBe('.sub.sub.duckdns.org');
    });
  });

  describe('requestPasswordReset', () => {
    it('applies per-email rate limiting and only forwards first 3 requests per hour', async () => {
      configurationService.getConfig.mockReturnValue({ ciCloudUrl: 'https://portal.example.com' } as any);

      const cacheEntries = new Map<string, string>();
      cacheService.get.mockImplementation((key: string) => cacheEntries.get(key));
      cacheService.set.mockImplementation((key: string, value: string) => {
        cacheEntries.set(key, value);
      });

      const axiosPost = vi.mocked(axios.post);
      axiosPost.mockResolvedValue({ status: 200, data: {} });

      await authService.requestPasswordReset({ email: 'user@example.com' });
      await authService.requestPasswordReset({ email: 'user@example.com' });
      await authService.requestPasswordReset({ email: 'user@example.com' });
      await authService.requestPasswordReset({ email: 'user@example.com' });

      expect(axiosPost).toHaveBeenCalledTimes(3);
    });
  });

  describe('verifyPasswordResetToken', () => {
    beforeEach(() => {
      configurationService.getConfig.mockReturnValue({ ciCloudUrl: 'https://portal.example.com' } as never);
    });

    it('returns valid=false when portal responds with valid:false', async () => {
      vi.mocked(axios.get).mockResolvedValue({
        status: 200,
        data: { valid: false },
      });

      await expect(authService.verifyPasswordResetToken('expired-token')).resolves.toEqual({ valid: false });
    });

    it('returns valid=false when portal omits valid on a 200 response', async () => {
      vi.mocked(axios.get).mockResolvedValue({
        status: 200,
        data: { email: 'user@example.com' },
      });

      await expect(authService.verifyPasswordResetToken('bad-token')).resolves.toEqual({ valid: false });
    });

    it('returns valid=true only when portal explicitly validates the token', async () => {
      vi.mocked(axios.get).mockResolvedValue({
        status: 200,
        data: { valid: true, email: 'user@example.com' },
      });

      await expect(authService.verifyPasswordResetToken('good-token')).resolves.toEqual({
        valid: true,
        email: 'user@example.com',
      });
    });
  });

  describe('completePasswordReset', () => {
    beforeEach(() => {
      configurationService.getConfig.mockReturnValue({ ciCloudUrl: 'https://portal.example.com' } as never);
    });

    it('rejects passwords that do not meet complexity requirements', async () => {
      await expect(authService.completePasswordReset({ token: 'token', newPassword: 'password' })).rejects.toMatchObject({
        message: 'AUTH_ERROR_INVALID_PASSWORD_COMPLEXITY',
      });
      expect(axios.post).not.toHaveBeenCalled();
    });
  });

  describe('bootstrapOperatorFromPortalEmail', () => {
    it('normalizes the Portal address before the insert so the row can be found again', async () => {
      // `getUserByUsername` lowercases its argument and compares it to the stored column, so a row
      // written with the raw mixed-case address is unreachable forever after: the password form
      // throws AUTH_ERROR_USER_NOT_FOUND, and Portal SSO is the operator's only remaining door.
      userRepository.getUserByUsername.mockResolvedValue(undefined as never);
      userRepository.getOperators.mockResolvedValue([] as never);
      passwordService.hash.mockResolvedValue('hashed' as never);
      userRepository.createFirstOperator.mockResolvedValue({ id: 3, username: 'owner@example.com' } as never);

      await authService.bootstrapOperatorFromPortalEmail('  Owner@Example.com  ');

      expect(userRepository.getUserByUsername).toHaveBeenCalledWith('owner@example.com');
      expect(userRepository.createFirstOperator).toHaveBeenCalledWith(expect.objectContaining({ username: 'owner@example.com', operator: true }));
    });

    it('refuses to claim an appliance that already has an operator', async () => {
      userRepository.getUserByUsername.mockResolvedValue(undefined as never);
      userRepository.getOperators.mockResolvedValue([{ id: 1, username: 'owner@example.com' }] as never);

      await expect(authService.bootstrapOperatorFromPortalEmail('stranger@example.com')).rejects.toMatchObject({
        message: 'AUTH_ERROR_USER_NOT_FOUND',
      });
      expect(userRepository.createUser).not.toHaveBeenCalled();
    });
  });

  describe('claiming an empty Hub', () => {
    // Two people signing in at the same moment both read "no operators". The claim itself is one
    // atomic step in the repository; these cover what the service does with its answer.
    beforeEach(() => {
      userRepository.getOperators.mockResolvedValue([] as never);
      passwordService.hash.mockResolvedValue('hashed' as never);
    });

    it('hands back the operator the claim created', async () => {
      userRepository.getUserByUsername.mockResolvedValue(undefined as never);
      userRepository.createFirstOperator.mockResolvedValue({ id: 3, username: 'owner@example.com' } as never);

      await expect(authService.bootstrapOperatorFromPortalEmail('owner@example.com')).resolves.toMatchObject({ id: 3 });
      expect(userRepository.createUser).not.toHaveBeenCalled();
    });

    it('refuses the person who lost the race', async () => {
      userRepository.getUserByUsername.mockResolvedValue(undefined as never);
      userRepository.createFirstOperator.mockResolvedValue(null as never);

      await expect(authService.bootstrapOperatorFromPortalEmail('late@example.com')).rejects.toMatchObject({
        message: 'AUTH_ERROR_HUB_ALREADY_CLAIMED',
        status: 409,
      });
      // The loser is not made an operator by the ordinary path either.
      expect(userRepository.createUser).not.toHaveBeenCalled();
    });

    it('treats the winner arriving a second time (two tabs, a double submit) as themselves', async () => {
      const winner = { id: 3, username: 'owner@example.com' };
      userRepository.getUserByUsername.mockResolvedValueOnce(undefined as never).mockResolvedValueOnce(winner as never);
      userRepository.createFirstOperator.mockResolvedValue(null as never);

      await expect(authService.bootstrapOperatorFromPortalEmail('owner@example.com')).resolves.toBe(winner);
      expect(userRepository.createUser).not.toHaveBeenCalled();
    });

    it('does not take the claim path once the Hub has an operator', async () => {
      userRepository.getUserByUsername.mockResolvedValue(undefined as never);
      userRepository.getOperators.mockResolvedValue([{ id: 1, username: 'owner@example.com' }] as never);

      await expect(authService.bootstrapOperatorFromPortalEmail('stranger@example.com')).rejects.toMatchObject({
        message: 'AUTH_ERROR_USER_NOT_FOUND',
      });
      expect(userRepository.createFirstOperator).not.toHaveBeenCalled();
    });
  });

  describe('ensureFederatedUser', () => {
    const issuer = 'https://portal.example.com';
    const subject = 'portal-subject-123';

    it('returns the bound user when a (iss, sub) link already exists, ignoring email', async () => {
      const boundUser = { id: 7, username: 'old@example.com' };
      federatedIdentityRepository.findByIssuerSubject.mockResolvedValue({ id: 1, userId: 7 } as never);
      userRepository.getUserById.mockResolvedValue(boundUser as never);

      const result = await authService.ensureFederatedUser({
        issuer,
        subject,
        email: 'changed@example.com',
        emailVerified: true,
      });

      expect(result).toEqual(boundUser);
      // Existing binding is authoritative — must not re-provision or create a new link.
      expect(federatedIdentityRepository.create).not.toHaveBeenCalled();
    });

    it('links a new verified identity to a matched local user and records the binding', async () => {
      const localUser = { id: 3, username: 'user@example.com', operator: true };
      federatedIdentityRepository.findByIssuerSubject.mockResolvedValue(undefined as never);
      userRepository.getUserByUsername.mockResolvedValue(localUser as never);

      const result = await authService.ensureFederatedUser({
        issuer,
        subject,
        email: 'User@Example.com',
        emailVerified: true,
      });

      expect(result).toEqual(localUser);
      expect(federatedIdentityRepository.create).toHaveBeenCalledWith({
        userId: 3,
        issuer,
        subject,
        email: 'user@example.com',
        emailVerified: true,
      });
    });

    it('rejects a first login when the email claim is not verified', async () => {
      federatedIdentityRepository.findByIssuerSubject.mockResolvedValue(undefined as never);

      await expect(authService.ensureFederatedUser({ issuer, subject, email: 'user@example.com', emailVerified: false })).rejects.toMatchObject({
        message: 'AUTH_ERROR_EMAIL_NOT_VERIFIED',
      });

      expect(federatedIdentityRepository.create).not.toHaveBeenCalled();
    });

    it('allows an unverified email only when explicitly migrating a legacy operator', async () => {
      const localUser = { id: 9, username: 'legacy@example.com', operator: true };
      federatedIdentityRepository.findByIssuerSubject.mockResolvedValue(undefined as never);
      userRepository.getUserByUsername.mockResolvedValue(localUser as never);

      const result = await authService.ensureFederatedUser({
        issuer,
        subject,
        email: 'legacy@example.com',
        emailVerified: false,
        allowUnverifiedEmailForMigration: true,
      });

      expect(result).toEqual(localUser);
      expect(federatedIdentityRepository.create).toHaveBeenCalledWith({
        userId: 9,
        issuer,
        subject,
        email: 'legacy@example.com',
        emailVerified: false,
      });
    });

    it('returns the winner binding when concurrent first-logins race on create', async () => {
      const localUser = { id: 3, username: 'user@example.com', operator: true };
      const winnerUser = { id: 5, username: 'user@example.com' };
      federatedIdentityRepository.findByIssuerSubject.mockResolvedValueOnce(undefined as never).mockResolvedValueOnce({ id: 2, userId: 5 } as never);
      userRepository.getUserByUsername.mockResolvedValue(localUser as never);
      federatedIdentityRepository.create.mockRejectedValue(
        new Error('duplicate key value violates unique constraint "federated_identity_issuer_subject_idx"'),
      );
      userRepository.getUserById.mockResolvedValue(winnerUser as never);

      const result = await authService.ensureFederatedUser({
        issuer,
        subject,
        email: 'user@example.com',
        emailVerified: true,
      });

      expect(result).toEqual(winnerUser);
      expect(federatedIdentityRepository.findByIssuerSubject).toHaveBeenCalledTimes(2);
    });

    it('rejects when issuer or subject is missing', async () => {
      await expect(authService.ensureFederatedUser({ issuer: '', subject, email: 'user@example.com', emailVerified: true })).rejects.toMatchObject({
        message: 'AUTH_ERROR_INVALID_CREDENTIALS',
      });

      expect(federatedIdentityRepository.findByIssuerSubject).not.toHaveBeenCalled();
    });
  });

  describe('one Hub row per Portal person', () => {
    const issuer = 'https://portal.example.com';
    const newcomer = { issuer, subject: 'bob', email: 'bob@example.com', emailVerified: true };
    /** Alice's row, which carries Bob's email: she renamed herself, or it was hers before it was his. */
    const row = { id: 3, username: 'bob@example.com', operator: true, accessStatus: 'active' };
    let rows: Array<{ id: number; username: string; accessStatus?: string }>;
    const portalSays = (answers: Record<string, 'member' | 'not-member' | 'down'>) =>
      portal.whoisApps.mockImplementation(async ({ subject }) => {
        const answer = answers[subject as string];
        if (answer === 'down') return { status: 503, body: null } as never;
        const organizations = answer === 'member' ? [{ organizationId: 'org-1', user: { role: 'member' } }] : [];
        return { status: 200, body: { organizations } } as never;
      });

    beforeEach(() => {
      rows = [{ ...row }];
      configurationService.get.mockImplementation((key) => (key === 'ciCloudUrl' ? issuer : undefined) as never);
      deviceRegistration.getFirstDeviceRegistration.mockResolvedValue({ id: 'org-1' } as never);
      userRepository.getOperators.mockImplementation(async () => rows as never);
      userRepository.getUserByUsername.mockImplementation(async (name) => rows.find((r) => r.username === name) as never);
      userRepository.getUserById.mockImplementation(async (id) => rows.find((r) => r.id === id) as never);
      userRepository.updateUser.mockImplementation(async (id, data) => Object.assign(rows.find((r) => r.id === id) as object, data) as never);
      userRepository.createUser.mockImplementation(async (data) => {
        const created = { id: 9, ...data };
        rows.push(created as never);
        return created as never;
      });
      federatedIdentityRepository.findByUserId.mockImplementation(async (id) => (id === 3 ? [{ userId: 3, issuer, subject: 'alice' }] : []) as never);
    });

    it('refuses a new person whose email is on the row of somebody still in the organization', async () => {
      portalSays({ alice: 'member', bob: 'member' });

      await expect(authService.admitHubPerson(newcomer)).rejects.toMatchObject({
        message: 'AUTH_ERROR_EMAIL_BELONGS_TO_ANOTHER_OPERATOR',
        status: 409,
      });
      expect(federatedIdentityRepository.create).not.toHaveBeenCalled();
      expect(rows).toEqual([row]);
    });

    it('refuses when Portal cannot say whether that somebody is still in the organization', async () => {
      portalSays({ alice: 'down', bob: 'member' });

      await expect(authService.admitHubPerson(newcomer)).rejects.toMatchObject({ message: 'AUTH_ERROR_EMAIL_BELONGS_TO_ANOTHER_OPERATOR' });
      expect(federatedIdentityRepository.create).not.toHaveBeenCalled();
      expect(rows).toEqual([row]);
    });

    it('gives the new person a row of their own once that somebody has left', async () => {
      portalSays({ alice: 'not-member', bob: 'member' });

      const admitted = await authService.admitHubPerson(newcomer);

      expect(admitted.id).toBe(9);
      expect(federatedIdentityRepository.create).toHaveBeenCalledWith(expect.objectContaining({ userId: 9, subject: 'bob' }));
      expect(rows[0]).toMatchObject({ id: 3, username: 'bob@example.com.removed-3.invalid', accessStatus: 'revoked' });
      expect(rows[1]).toMatchObject({ id: 9, username: 'bob@example.com' });
      expect(sessionManager.destroyAllSessionsByUserId).toHaveBeenCalledWith(3);
      expect(sessionManager.destroyAllSessionsByUserId).not.toHaveBeenCalledWith(9);
    });

    it.each([
      ['no link', []],
      ['a link from an earlier Portal', [{ issuer: 'https://old.example.com', subject: 'old-bob' }]],
      ['a DID', [{ issuer: 'did:key', subject: 'did:key:z6Mk' }]],
    ])('still matches a row that has %s by its email', async (_what, links) => {
      portalSays({ bob: 'member' });
      federatedIdentityRepository.findByUserId.mockResolvedValue(links as never);

      expect((await authService.admitHubPerson(newcomer)).id).toBe(3);
      expect(federatedIdentityRepository.create).toHaveBeenCalledWith(expect.objectContaining({ userId: 3, subject: 'bob' }));
    });

    describe('a person who has signed in before', () => {
      const alice = { issuer, subject: 'alice', email: 'Alice@Example.com', emailVerified: true };

      beforeEach(() => {
        portalSays({ alice: 'member', bob: 'member' });
        federatedIdentityRepository.findByIssuerSubject.mockImplementation(
          async (_issuer, subject) => (subject === 'alice' ? { id: 1, userId: 3 } : undefined) as never,
        );
      });

      it('gets their Portal email back as their username, which frees the one they had taken', async () => {
        expect(await authService.admitHubPerson(alice)).toMatchObject({ id: 3, username: 'alice@example.com' });
        expect(rows[0]?.username).toBe('alice@example.com');

        expect((await authService.admitHubPerson(newcomer)).id).toBe(9);
      });

      it.each([
        ['the email is not confirmed', { ...alice, emailVerified: false }],
        ['the email is not one', { ...alice, email: 'alice' }],
      ])('keeps their username when %s', async (_why, person) => {
        expect((await authService.admitHubPerson(person)).username).toBe('bob@example.com');
      });

      it('keeps their username on an unpaired Hub, where it is theirs to choose', async () => {
        deviceRegistration.getFirstDeviceRegistration.mockResolvedValue(null as never);

        expect((await authService.admitHubPerson(alice)).username).toBe('bob@example.com');
      });

      it.each([
        ['an operator with no Portal link', []],
        ['another person in the organization', [{ issuer, subject: 'bob' }]],
      ])('is still signed in, under the old username, when %s has the email', async (_who, links) => {
        rows.push({ id: 4, username: 'alice@example.com' });
        federatedIdentityRepository.findByUserId.mockImplementation(async (id) => (id === 4 ? links : []) as never);

        expect(await authService.admitHubPerson(alice)).toMatchObject({ id: 3, username: 'bob@example.com' });
        expect(rows[1]).toEqual({ id: 4, username: 'alice@example.com' });
      });
    });
  });

  describe('changeUsername on a paired Hub', () => {
    it.each([
      ['is paired', () => deviceRegistration.getFirstDeviceRegistration.mockResolvedValue({ id: 'org-1' } as never)],
      ['cannot tell', () => deviceRegistration.getFirstDeviceRegistration.mockRejectedValue(new Error('down'))],
    ])('is refused when the Hub %s, before the password is looked at', async (_state, arrange) => {
      arrange();

      await expect(authService.changeUsername({ userId: 7, password: 'right', newUsername: 'bob@example.com' })).rejects.toMatchObject({
        message: 'AUTH_ERROR_USERNAME_COMES_FROM_PORTAL',
        status: 403,
      });
      expect(passwordService.verify).not.toHaveBeenCalled();
      expect(userRepository.updateUser).not.toHaveBeenCalled();
    });
  });

  describe('admitHubPerson', () => {
    const issuer = 'https://hub.example.com';

    it('creates a second operator when the Portal subject is a member of this Hub org', async () => {
      const created = { id: 2, username: 'hello@lifescope.io', operator: true, hasCompletedOnboarding: true };
      federatedIdentityRepository.findByIssuerSubject.mockResolvedValue(undefined as never);
      userRepository.getOperators.mockResolvedValue([{ id: 1, username: 'chamberlain@example.com', hasCompletedOnboarding: true }] as never);
      userRepository.getUserByUsername.mockResolvedValue(undefined as never);
      userRepository.createUser.mockResolvedValue(created as never);
      passwordService.hash.mockResolvedValue('hash');
      deviceRegistration.getFirstDeviceRegistration.mockResolvedValue({ id: 'org-1' } as never);
      portal.whoisApps.mockResolvedValue({
        status: 200,
        body: { organizations: [{ organizationId: 'org-1', apps: [] }] },
      });

      const result = await authService.admitHubPerson({
        issuer,
        subject: 'portal-hello',
        email: 'hello@lifescope.io',
        emailVerified: true,
      });

      expect(result).toEqual(expect.objectContaining({ id: 2, username: 'hello@lifescope.io' }));
      expect(userRepository.createUser).toHaveBeenCalledWith(
        expect.objectContaining({ username: 'hello@lifescope.io', operator: true, hasCompletedOnboarding: true }),
      );
      expect(federatedIdentityRepository.create).toHaveBeenCalledWith(expect.objectContaining({ userId: 2, issuer, subject: 'portal-hello' }));
    });

    it('does not skip the device wizard when the appliance has never been onboarded', async () => {
      const created = { id: 2, username: 'hello@lifescope.io', operator: true, hasCompletedOnboarding: false };
      federatedIdentityRepository.findByIssuerSubject.mockResolvedValue(undefined as never);
      userRepository.getOperators.mockResolvedValue([{ id: 1, username: 'chamberlain@example.com', hasCompletedOnboarding: false }] as never);
      userRepository.getUserByUsername.mockResolvedValue(undefined as never);
      userRepository.createUser.mockResolvedValue(created as never);
      passwordService.hash.mockResolvedValue('hash');
      deviceRegistration.getFirstDeviceRegistration.mockResolvedValue({ id: 'org-1' } as never);
      portal.whoisApps.mockResolvedValue({
        status: 200,
        body: { organizations: [{ organizationId: 'org-1', apps: [] }] },
      });

      await authService.admitHubPerson({
        issuer,
        subject: 'portal-hello',
        email: 'hello@lifescope.io',
        emailVerified: true,
      });

      expect(userRepository.createUser).toHaveBeenCalledWith(
        expect.objectContaining({ username: 'hello@lifescope.io', hasCompletedOnboarding: false }),
      );
    });

    it('refuses a Portal person who is not in this Hub org', async () => {
      federatedIdentityRepository.findByIssuerSubject.mockResolvedValue(undefined as never);
      userRepository.getOperators.mockResolvedValue([{ id: 1, username: 'chamberlain@example.com' }] as never);
      deviceRegistration.getFirstDeviceRegistration.mockResolvedValue({ id: 'org-1' } as never);
      portal.whoisApps.mockResolvedValue({
        status: 200,
        body: { organizations: [{ organizationId: 'other-org', apps: [] }] },
      });

      await expect(
        authService.admitHubPerson({
          issuer,
          subject: 'portal-stranger',
          email: 'stranger@example.com',
          emailVerified: true,
        }),
      ).rejects.toMatchObject({ message: 'AUTH_ERROR_NOT_ORG_MEMBER' });

      expect(userRepository.createUser).not.toHaveBeenCalled();
    });

    it('answers 503, not "not a member", when Portal cannot be reached to check', async () => {
      // Both outcomes deny, but only one is the person's problem. Telling an operator "you are not a
      // member of this organization" during a Portal outage sends them to chase an invite that was
      // never missing; 503 tells them (and the retry logic) to come back.
      federatedIdentityRepository.findByIssuerSubject.mockResolvedValue(undefined as never);
      userRepository.getOperators.mockResolvedValue([{ id: 1, username: 'chamberlain@example.com' }] as never);
      deviceRegistration.getFirstDeviceRegistration.mockResolvedValue({ id: 'org-1' } as never);
      portal.whoisApps.mockRejectedValue(new Error('connect ECONNREFUSED'));

      await expect(
        authService.admitHubPerson({
          issuer,
          subject: 'portal-person',
          email: 'person@example.com',
          emailVerified: true,
        }),
      ).rejects.toMatchObject({ message: 'AUTH_ERROR_ORG_CHECK_UNAVAILABLE', status: 503 });

      expect(userRepository.createUser).not.toHaveBeenCalled();
    });

    describe('while Portal goes on refusing this Hub’s device key (`portal_rejected`)', () => {
      const rejected: RegistrationStatus = { phase: 'degraded', degradedReasons: ['portal_rejected'], registered: true };
      /** Where `setPhase` writes `portal_rejected` when it names no organization. */
      const rejectedFirstRow = { id: 'org-1', provisioningPhase: 'degraded', degradedReasons: '["portal_rejected"]' };
      const admitNewcomer = () =>
        authService.admitHubPerson({
          issuer,
          subject: 'portal-person',
          email: 'person@example.com',
          emailVerified: true,
        });

      beforeEach(() => {
        federatedIdentityRepository.findByIssuerSubject.mockResolvedValue(undefined as never);
        userRepository.getOperators.mockResolvedValue([{ id: 1, username: 'chamberlain@example.com' }] as never);
        deviceRegistration.getFirstDeviceRegistration.mockResolvedValue({ id: 'org-1' } as never);
      });

      it('says the pairing was refused (not that Portal could not be reached) and still admits nobody new', async () => {
        // Portal answers WhoIs with the same 401 it gives the check-ins. Trying again never helps.
        // "could not reach CI Portal" sent people to retry against a Portal that was up all along.
        registrationStatus.getRegistrationStatus.mockReturnValue(rejected);
        portal.whoisApps.mockResolvedValue({ status: 401, body: null });

        await expect(admitNewcomer()).rejects.toMatchObject({ message: 'AUTH_ERROR_PORTAL_REJECTED_HUB', status: 503 });
        expect(userRepository.createUser).not.toHaveBeenCalled();
        expect(federatedIdentityRepository.create).not.toHaveBeenCalled();
      });

      it('says the same when WhoIs fails some other way on such a Hub', async () => {
        registrationStatus.getRegistrationStatus.mockReturnValue(rejected);
        portal.whoisApps.mockRejectedValue(new Error('connect ECONNREFUSED'));

        await expect(admitNewcomer()).rejects.toMatchObject({ message: 'AUTH_ERROR_PORTAL_REJECTED_HUB', status: 503 });
      });

      it('keeps "try again" for a 401 on a Hub that has not been refused for long enough to say so', async () => {
        // Portal also answers 401 when it cannot read its device table. Until the Hub has seen that for
        // ten minutes and reads `portal_rejected`, it may be a blip.
        portal.whoisApps.mockResolvedValue({ status: 401, body: null });

        await expect(admitNewcomer()).rejects.toMatchObject({ message: 'AUTH_ERROR_ORG_CHECK_UNAVAILABLE', status: 503 });
      });

      it('keeps "try again" for a Hub degraded for another reason', async () => {
        registrationStatus.getRegistrationStatus.mockReturnValue({
          phase: 'degraded',
          degradedReasons: ['cloud_validation_failed'],
          registered: true,
        });
        portal.whoisApps.mockResolvedValue({ status: 503, body: null });

        await expect(admitNewcomer()).rejects.toMatchObject({ message: 'AUTH_ERROR_ORG_CHECK_UNAVAILABLE', status: 503 });
      });

      // The `/login` note reads `RegistrationService`'s in-memory status. The refusal reads the same, so
      // the page and the sign-in say the same thing.
      it('names the refusal on a Hub holding two registrations, where WhoIs reads the row that does not say so', async () => {
        // `setPhase` wrote `portal_rejected` to the first row. WhoIs names the configured organization.
        deviceRegistration.getFirstDeviceRegistration.mockResolvedValue(rejectedFirstRow as never);
        configurationService.get.mockImplementation(((key: string) => (key === 'ciHubOrganizationId' ? 'org-2' : undefined)) as never);
        deviceRegistration.getDeviceRegistrationById.mockResolvedValue({
          id: 'org-2',
          provisioningPhase: 'publicly_ready',
          degradedReasons: '[]',
        } as never);
        registrationStatus.getRegistrationStatus.mockReturnValue(rejected);
        portal.whoisApps.mockResolvedValue({ status: 401, body: null });

        await expect(admitNewcomer()).rejects.toMatchObject({ message: 'AUTH_ERROR_PORTAL_REJECTED_HUB', status: 503 });
        expect(portal.whoisApps).toHaveBeenCalledWith(expect.objectContaining({ organizationId: 'org-2' }));
      });

      it('keeps "try again" for a row that says so while this process has not read it back, as the page shows no note then', async () => {
        // Right after a restart the status is `starting` until boot restores `portal_rejected` from the row.
        deviceRegistration.getFirstDeviceRegistration.mockResolvedValue(rejectedFirstRow as never);
        registrationStatus.getRegistrationStatus.mockReturnValue({ phase: 'starting', degradedReasons: [], registered: false });
        portal.whoisApps.mockResolvedValue({ status: 401, body: null });

        await expect(admitNewcomer()).rejects.toMatchObject({ message: 'AUTH_ERROR_ORG_CHECK_UNAVAILABLE', status: 503 });
      });

      it('still answers a settled "not a member" as one', async () => {
        registrationStatus.getRegistrationStatus.mockReturnValue(rejected);
        portal.whoisApps.mockResolvedValue({ status: 200, body: { organizations: [] } });

        await expect(admitNewcomer()).rejects.toMatchObject({ message: 'AUTH_ERROR_NOT_ORG_MEMBER' });
      });

      it('still lets in someone already linked on this Hub', async () => {
        const linked = { id: 1, username: 'chamberlain@example.com', accessStatus: 'active' };
        federatedIdentityRepository.findByIssuerSubject.mockResolvedValue({ userId: 1, issuer, subject: 'portal-person' } as never);
        userRepository.getUserById.mockResolvedValue(linked as never);
        registrationStatus.getRegistrationStatus.mockReturnValue(rejected);
        portal.whoisApps.mockResolvedValue({ status: 401, body: null });

        await expect(admitNewcomer()).resolves.toMatchObject({ id: 1 });
      });
    });

    it('refuses, rather than deferring forever, when this Hub is paired to no organization', async () => {
      // An appliance with no device registration is not a Portal wobble: it is a settled local
      // fact. Answering `unknown` told the operator to "try again in a moment" for a condition
      // that never clears, and — because `unknown` is never remembered — made every forwarded app
      // request re-read the row and write a fresh warn line.
      federatedIdentityRepository.findByIssuerSubject.mockResolvedValue(undefined as never);
      userRepository.getOperators.mockResolvedValue([{ id: 1, username: 'chamberlain@example.com' }] as never);
      deviceRegistration.getFirstDeviceRegistration.mockResolvedValue(null as never);

      await expect(
        authService.admitHubPerson({
          issuer,
          subject: 'portal-person',
          email: 'person@example.com',
          emailVerified: true,
        }),
      ).rejects.toMatchObject({ message: 'AUTH_ERROR_NOT_ORG_MEMBER' });

      expect(portal.whoisApps).not.toHaveBeenCalled();
    });

    it('answers 503 when the device-registration read itself fails', async () => {
      federatedIdentityRepository.findByIssuerSubject.mockResolvedValue(undefined as never);
      userRepository.getOperators.mockResolvedValue([{ id: 1, username: 'chamberlain@example.com' }] as never);
      deviceRegistration.getFirstDeviceRegistration.mockRejectedValue(new Error('connection terminated'));

      await expect(
        authService.admitHubPerson({
          issuer,
          subject: 'portal-person',
          email: 'person@example.com',
          emailVerified: true,
        }),
      ).rejects.toMatchObject({ message: 'AUTH_ERROR_ORG_CHECK_UNAVAILABLE', status: 503 });
    });

    it('answers 503 when Portal answers 5xx rather than calling the person a stranger', async () => {
      federatedIdentityRepository.findByIssuerSubject.mockResolvedValue(undefined as never);
      userRepository.getOperators.mockResolvedValue([{ id: 1, username: 'chamberlain@example.com' }] as never);
      deviceRegistration.getFirstDeviceRegistration.mockResolvedValue({ id: 'org-1' } as never);
      portal.whoisApps.mockResolvedValue({ status: 503, body: null });

      await expect(
        authService.admitHubPerson({
          issuer,
          subject: 'portal-person',
          email: 'person@example.com',
          emailVerified: true,
        }),
      ).rejects.toMatchObject({ message: 'AUTH_ERROR_ORG_CHECK_UNAVAILABLE', status: 503 });
    });

    it("names this Hub's organization, so Portal can settle a device paired to two at once", async () => {
      // A tie on the newest pairing answers 409 ORGANIZATION_REQUIRED unless the request names one
      // of the tied organizations; without it every sign-in on such a Hub was "try again".
      federatedIdentityRepository.findByIssuerSubject.mockResolvedValue(undefined as never);
      userRepository.getOperators.mockResolvedValue([{ id: 1, username: 'chamberlain@example.com' }] as never);
      deviceRegistration.getFirstDeviceRegistration.mockResolvedValue({ id: 'org-1' } as never);
      portal.whoisApps.mockResolvedValue({ status: 200, body: { organizations: [{ organizationId: 'org-1', apps: [] }] } });

      await expect(authService.resolvePairedOrgMembership('portal-person')).resolves.toBe('member');
      expect(portal.whoisApps).toHaveBeenCalledWith(expect.objectContaining({ subject: 'portal-person', organizationId: 'org-1' }));
    });

    it('refuses a person Portal answers 403 for as not a member, rather than telling them to try again', async () => {
      // Device WhoIs answers 403 `GRANT_DENIED` for a subject in none of this device's organizations (or not
      // in the one named). That is an answer, not an outage.
      federatedIdentityRepository.findByIssuerSubject.mockResolvedValue(undefined as never);
      userRepository.getOperators.mockResolvedValue([{ id: 1, username: 'chamberlain@example.com' }] as never);
      deviceRegistration.getFirstDeviceRegistration.mockResolvedValue({ id: 'org-1' } as never);
      portal.whoisApps.mockResolvedValue({
        status: 403,
        body: { error: 'Not a member of an organization this device is registered to', code: 'GRANT_DENIED' } as never,
        code: 'GRANT_DENIED',
      });

      await expect(authService.resolvePairedOrgMembership('portal-stranger')).resolves.toBe('not-member');
      await expect(
        authService.admitHubPerson({
          issuer,
          subject: 'portal-stranger',
          email: 'stranger@example.com',
          emailVerified: true,
        }),
      ).rejects.toMatchObject({ message: 'AUTH_ERROR_NOT_ORG_MEMBER' });
      expect(userRepository.createUser).not.toHaveBeenCalled();
    });

    it('answers 503, not "not a member", for a 403 that did not come from Portal', async () => {
      // A firewall or proxy in front of Portal answers with a page of its own: no body, no `GRANT_DENIED`. That
      // says nothing about membership, and `not-member` would be remembered for the forward-auth Bearer TTL.
      federatedIdentityRepository.findByIssuerSubject.mockResolvedValue(undefined as never);
      userRepository.getOperators.mockResolvedValue([{ id: 1, username: 'chamberlain@example.com' }] as never);
      deviceRegistration.getFirstDeviceRegistration.mockResolvedValue({ id: 'org-1' } as never);
      portal.whoisApps.mockResolvedValue({ status: 403, body: null });

      await expect(authService.resolvePairedOrgMembership('portal-person')).resolves.toBe('unknown');
      await expect(
        authService.admitHubPerson({
          issuer,
          subject: 'portal-person',
          email: 'person@example.com',
          emailVerified: true,
        }),
      ).rejects.toMatchObject({ message: 'AUTH_ERROR_ORG_CHECK_UNAVAILABLE', status: 503 });
    });

    it.each([
      ['with its code', { status: 401, body: { code: 'UNAUTHORIZED' } as never, code: 'UNAUTHORIZED' }, 'WhoIs answered HTTP 401, UNAUTHORIZED'],
      ['without text that is not a code', { status: 502, body: null, code: 'token=abc <html>' }, 'WhoIs answered HTTP 502'],
      ['when no Portal is configured', null, 'this Hub has no Portal configured'],
    ])('logs what Portal answered when a sign-in could not be checked, %s', async (_label, answer, logged) => {
      federatedIdentityRepository.findByIssuerSubject.mockResolvedValue(undefined as never);
      userRepository.getOperators.mockResolvedValue([{ id: 1, username: 'chamberlain@example.com' }] as never);
      deviceRegistration.getFirstDeviceRegistration.mockResolvedValue({ id: 'org-1' } as never);
      portal.whoisApps.mockResolvedValue(answer);

      // The forward-auth path asks this on every app request, so asking alone logs nothing.
      await expect(authService.resolvePairedOrgMembership('portal-person')).resolves.toBe('unknown');
      expect(logger.warn).not.toHaveBeenCalled();

      await expect(
        authService.admitHubPerson({ issuer, subject: 'portal-person', email: 'person@example.com', emailVerified: true }),
      ).rejects.toMatchObject({ message: 'AUTH_ERROR_ORG_CHECK_UNAVAILABLE' });
      expect(logger.warn.mock.calls).toEqual([[`Could not confirm organization membership with CI Portal: ${logged}`]]);
    });

    it('still answers 503 on a tie Portal could not settle (409)', async () => {
      federatedIdentityRepository.findByIssuerSubject.mockResolvedValue(undefined as never);
      userRepository.getOperators.mockResolvedValue([{ id: 1, username: 'chamberlain@example.com' }] as never);
      deviceRegistration.getFirstDeviceRegistration.mockResolvedValue({ id: 'org-1' } as never);
      // The body Portal really sends is an object, so it is the status, not a missing body, that keeps this `unknown`.
      portal.whoisApps.mockResolvedValue({
        status: 409,
        body: { error: 'This device is registered to more than one organization; name the one you mean.', code: 'ORGANIZATION_REQUIRED' } as never,
        code: 'ORGANIZATION_REQUIRED',
      });

      await expect(authService.resolvePairedOrgMembership('portal-person')).resolves.toBe('unknown');
      await expect(
        authService.admitHubPerson({
          issuer,
          subject: 'portal-person',
          email: 'person@example.com',
          emailVerified: true,
        }),
      ).rejects.toMatchObject({ message: 'AUTH_ERROR_ORG_CHECK_UNAVAILABLE', status: 503 });
      expect(userRepository.createUser).not.toHaveBeenCalled();
    });

    it('names the configured organization, the one grant and role reads name, on a Hub holding more than one', async () => {
      // The first row alone is an unordered pick between two registrations, and Portal honours whichever tied
      // organization is named: sign-in would answer for an organization this Hub's grants do not.
      configurationService.get.mockImplementation(((key: string) => (key === 'ciHubOrganizationId' ? 'org-2' : undefined)) as never);
      deviceRegistration.getDeviceRegistrationById.mockResolvedValue({ id: 'org-2' } as never);
      deviceRegistration.getFirstDeviceRegistration.mockResolvedValue({ id: 'org-1' } as never);
      portal.whoisApps.mockResolvedValue({ status: 200, body: { organizations: [{ organizationId: 'org-2', apps: [] }] } });

      await expect(authService.resolvePairedOrgMembership('portal-person')).resolves.toBe('member');
      expect(deviceRegistration.getDeviceRegistrationById).toHaveBeenCalledWith('org-2');
      expect(portal.whoisApps).toHaveBeenCalledWith(expect.objectContaining({ organizationId: 'org-2' }));
    });

    it('names the first registration when the configured organization has no row', async () => {
      configurationService.get.mockImplementation(((key: string) => (key === 'ciHubOrganizationId' ? 'org-gone' : undefined)) as never);
      deviceRegistration.getDeviceRegistrationById.mockResolvedValue(null as never);
      deviceRegistration.getFirstDeviceRegistration.mockResolvedValue({ id: 'org-1' } as never);
      portal.whoisApps.mockResolvedValue({ status: 200, body: { organizations: [{ organizationId: 'org-1', apps: [] }] } });

      await expect(authService.resolvePairedOrgMembership('portal-person')).resolves.toBe('member');
      expect(portal.whoisApps).toHaveBeenCalledWith(expect.objectContaining({ organizationId: 'org-1' }));
    });

    it('re-checks membership for an existing federated user when Portal is up', async () => {
      const boundUser = { id: 7, username: 'old@example.com', accessStatus: 'active' };
      federatedIdentityRepository.findByIssuerSubject.mockResolvedValue({ id: 1, userId: 7 } as never);
      userRepository.getUserById.mockResolvedValue(boundUser as never);
      deviceRegistration.getFirstDeviceRegistration.mockResolvedValue({ id: 'org-1' } as never);
      portal.whoisApps.mockResolvedValue({
        status: 200,
        body: { organizations: [{ organizationId: 'org-1', user: { role: 'member' }, apps: [] }] },
      });

      const result = await authService.admitHubPerson({
        issuer,
        subject: 'portal-hello',
        email: 'changed@example.com',
        emailVerified: true,
      });

      expect(result).toEqual(expect.objectContaining({ id: 7, accessStatus: 'active', orgRole: 'member' }));
      expect(userRepository.updateUser).toHaveBeenCalledWith(7, expect.objectContaining({ accessStatus: 'active', orgRole: 'member' }));
    });

    it('revokes an existing operator when Portal says they left the org', async () => {
      const boundUser = { id: 7, username: 'old@example.com', accessStatus: 'active' };
      federatedIdentityRepository.findByIssuerSubject.mockResolvedValue({ id: 1, userId: 7 } as never);
      userRepository.getUserById.mockResolvedValue(boundUser as never);
      deviceRegistration.getFirstDeviceRegistration.mockResolvedValue({ id: 'org-1' } as never);
      portal.whoisApps.mockResolvedValue({
        status: 200,
        body: { organizations: [] },
      });

      await expect(
        authService.admitHubPerson({
          issuer,
          subject: 'portal-hello',
          email: 'old@example.com',
          emailVerified: true,
        }),
      ).rejects.toMatchObject({ message: 'AUTH_ERROR_NOT_ORG_MEMBER' });

      expect(userRepository.updateUser).toHaveBeenCalledWith(7, expect.objectContaining({ accessStatus: 'revoked' }));
      expect(sessionManager.destroyAllSessionsByUserId).toHaveBeenCalledWith(7);
      expect(bearerOrgMembership.delete).toHaveBeenCalledWith('portal-hello');
      // A key acts with its creator's grants, so a revoked creator's keys stop too (#2062).
      expect(apiKeys.revokeCreatedBy).toHaveBeenCalledWith(7);
    });

    it('treats a WhoIs 403 GRANT_DENIED as not a member and revokes the existing operator', async () => {
      const boundUser = { id: 7, username: 'old@example.com', accessStatus: 'active' };
      federatedIdentityRepository.findByIssuerSubject.mockResolvedValue({ id: 1, userId: 7 } as never);
      userRepository.getUserById.mockResolvedValue(boundUser as never);
      deviceRegistration.getFirstDeviceRegistration.mockResolvedValue({ id: 'org-1' } as never);
      portal.whoisApps.mockResolvedValue({
        status: 403,
        body: { error: 'Not a member of an organization this device is registered to', code: 'GRANT_DENIED' } as never,
        code: 'GRANT_DENIED',
      });

      await expect(
        authService.admitHubPerson({
          issuer,
          subject: 'portal-hello',
          email: 'old@example.com',
          emailVerified: true,
        }),
      ).rejects.toMatchObject({ message: 'AUTH_ERROR_NOT_ORG_MEMBER' });

      expect(userRepository.updateUser).toHaveBeenCalledWith(7, expect.objectContaining({ accessStatus: 'revoked' }));
    });

    it("still refuses with 403 when the leaver's keys cannot be deleted", async () => {
      // The delete is best effort. A key store blip must not turn "not a member" into a 500.
      federatedIdentityRepository.findByIssuerSubject.mockResolvedValue({ id: 1, userId: 7 } as never);
      userRepository.getUserById.mockResolvedValue({ id: 7, username: 'old@example.com', accessStatus: 'active' } as never);
      deviceRegistration.getFirstDeviceRegistration.mockResolvedValue({ id: 'org-1' } as never);
      portal.whoisApps.mockResolvedValue({ status: 200, body: { organizations: [] } });
      apiKeys.revokeCreatedBy.mockRejectedValue(new Error('connection terminated'));

      await expect(
        authService.admitHubPerson({ issuer, subject: 'portal-hello', email: 'old@example.com', emailVerified: true }),
      ).rejects.toMatchObject({ message: 'AUTH_ERROR_NOT_ORG_MEMBER', status: 403 });
      expect(userRepository.updateUser).toHaveBeenCalledWith(7, expect.objectContaining({ accessStatus: 'revoked' }));
      expect(bearerOrgMembership.delete).toHaveBeenCalledWith('portal-hello');
    });

    it('does not revoke an existing operator when this Hub is not paired', async () => {
      const boundUser = { id: 7, username: 'old@example.com', accessStatus: 'active' };
      federatedIdentityRepository.findByIssuerSubject.mockResolvedValue({ id: 1, userId: 7 } as never);
      userRepository.getUserById.mockResolvedValue(boundUser as never);
      deviceRegistration.getFirstDeviceRegistration.mockResolvedValue(null as never);

      await expect(
        authService.admitHubPerson({
          issuer,
          subject: 'portal-hello',
          email: 'old@example.com',
          emailVerified: true,
        }),
      ).resolves.toEqual(boundUser);

      expect(sessionManager.destroyAllSessionsByUserId).not.toHaveBeenCalled();
    });

    it('does not revoke an active operator when WhoIs is unknown', async () => {
      const boundUser = { id: 7, username: 'old@example.com', accessStatus: 'active' };
      federatedIdentityRepository.findByIssuerSubject.mockResolvedValue({ id: 1, userId: 7 } as never);
      userRepository.getUserById.mockResolvedValue(boundUser as never);
      deviceRegistration.getFirstDeviceRegistration.mockResolvedValue({ id: 'org-1' } as never);
      portal.whoisApps.mockRejectedValue(new Error('connect ECONNREFUSED'));

      await expect(
        authService.admitHubPerson({
          issuer,
          subject: 'portal-hello',
          email: 'old@example.com',
          emailVerified: true,
        }),
      ).resolves.toEqual(boundUser);

      expect(sessionManager.destroyAllSessionsByUserId).not.toHaveBeenCalled();
      expect(apiKeys.revokeCreatedBy).not.toHaveBeenCalled();
    });

    it('un-revokes a returning member after they are invited back', async () => {
      const boundUser = { id: 7, username: 'old@example.com', accessStatus: 'revoked' };
      federatedIdentityRepository.findByIssuerSubject.mockResolvedValue({ id: 1, userId: 7 } as never);
      userRepository.getUserById.mockResolvedValue(boundUser as never);
      deviceRegistration.getFirstDeviceRegistration.mockResolvedValue({ id: 'org-1' } as never);
      portal.whoisApps.mockResolvedValue({
        status: 200,
        body: { organizations: [{ organizationId: 'org-1', user: { role: 'owner' }, apps: [] }] },
      });

      const result = await authService.admitHubPerson({
        issuer,
        subject: 'portal-hello',
        email: 'old@example.com',
        emailVerified: true,
      });

      expect(result).toEqual(expect.objectContaining({ accessStatus: 'active', orgRole: 'owner' }));
    });

    // #2062: the first operator of a paired Hub used to be created before the membership check and
    // kept whatever Portal answered, so a stranger was the admin until the next check-in sweep.
    describe('the first operator', () => {
      beforeEach(() => {
        userRepository.getOperators.mockResolvedValue([]);
        userRepository.getUserByUsername.mockResolvedValue(undefined as never);
        userRepository.createFirstOperator.mockResolvedValue({ id: 1, username: 'owner@example.com', accessStatus: 'active' } as never);
      });

      it('is refused and never created when Portal says they are not in the org this Hub is paired to', async () => {
        deviceRegistration.getFirstDeviceRegistration.mockResolvedValue({ id: 'org-1' } as never);
        portal.whoisApps.mockResolvedValue({ status: 200, body: { organizations: [{ organizationId: 'other-org', apps: [] }] } });

        await expect(
          authService.admitHubPerson({ issuer, subject: 'portal-stranger', email: 'stranger@example.com', emailVerified: true }),
        ).rejects.toMatchObject({ message: 'AUTH_ERROR_NOT_ORG_MEMBER', status: 403 });

        expect(userRepository.createFirstOperator).not.toHaveBeenCalled();
        expect(federatedIdentityRepository.create).not.toHaveBeenCalled();
      });

      it('is refused on a 403 GRANT_DENIED from Portal too', async () => {
        deviceRegistration.getFirstDeviceRegistration.mockResolvedValue({ id: 'org-1' } as never);
        portal.whoisApps.mockResolvedValue({
          status: 403,
          body: { error: 'Not a member of an organization this device is registered to', code: 'GRANT_DENIED' } as never,
          code: 'GRANT_DENIED',
        });

        await expect(
          authService.admitHubPerson({ issuer, subject: 'portal-stranger', email: 'stranger@example.com', emailVerified: true }),
        ).rejects.toMatchObject({ message: 'AUTH_ERROR_NOT_ORG_MEMBER' });
        expect(userRepository.createFirstOperator).not.toHaveBeenCalled();
      });

      it('gets 503 and is not created when Portal cannot answer for a paired Hub', async () => {
        deviceRegistration.getFirstDeviceRegistration.mockResolvedValue({ id: 'org-1' } as never);
        portal.whoisApps.mockRejectedValue(new Error('connect ECONNREFUSED'));

        await expect(
          authService.admitHubPerson({ issuer, subject: 'portal-owner', email: 'owner@example.com', emailVerified: true }),
        ).rejects.toMatchObject({ message: 'AUTH_ERROR_ORG_CHECK_UNAVAILABLE', status: 503 });
        expect(userRepository.createFirstOperator).not.toHaveBeenCalled();
      });

      it('is created with their Portal role when they are a member', async () => {
        deviceRegistration.getFirstDeviceRegistration.mockResolvedValue({ id: 'org-1' } as never);
        portal.whoisApps.mockResolvedValue({
          status: 200,
          body: { organizations: [{ organizationId: 'org-1', user: { role: 'owner' }, apps: [] }] },
        });

        const result = await authService.admitHubPerson({ issuer, subject: 'portal-owner', email: 'owner@example.com', emailVerified: true });

        expect(userRepository.createFirstOperator).toHaveBeenCalledWith(expect.objectContaining({ username: 'owner@example.com', operator: true }));
        expect(federatedIdentityRepository.create).toHaveBeenCalledWith(expect.objectContaining({ userId: 1, issuer, subject: 'portal-owner' }));
        expect(result).toEqual(expect.objectContaining({ id: 1, accessStatus: 'active', orgRole: 'owner' }));
      });

      it('is refused on a paired Hub when the sign-in carries no Portal subject', async () => {
        // A 2xx from "Portal" without `user.id` can't be checked against the organization (#2062).
        deviceRegistration.getFirstDeviceRegistration.mockResolvedValue({ id: 'org-1' } as never);

        await expect(authService.admitHubPerson({ issuer, subject: null, email: 'someone@example.com', emailVerified: true })).rejects.toMatchObject({
          message: 'AUTH_ERROR_ORG_CHECK_UNAVAILABLE',
          status: 503,
        });
        expect(userRepository.createFirstOperator).not.toHaveBeenCalled();
      });

      it('is refused, not admitted, when it cannot tell whether a subject-less Hub is paired', async () => {
        deviceRegistration.getFirstDeviceRegistration.mockRejectedValue(new Error('connection terminated'));

        await expect(authService.admitHubPerson({ issuer, subject: null, email: 'someone@example.com', emailVerified: true })).rejects.toMatchObject({
          status: 503,
        });
        expect(userRepository.createFirstOperator).not.toHaveBeenCalled();
      });

      it('is created with no subject on a paired Hub for the device-key claim', async () => {
        // The claim passes an empty issuer, so the Portal URL is read the way the real one is.
        configurationService.getConfig.mockReturnValue({ ciCloudUrl: 'https://hub.example.com' } as never);
        deviceRegistration.getFirstDeviceRegistration.mockResolvedValue({ id: 'org-1' } as never);

        const result = await authService.admitHubPerson(
          { issuer: '', subject: null, email: 'owner@example.com', emailVerified: false },
          { hostLocalClaim: true },
        );

        expect(userRepository.createFirstOperator).toHaveBeenCalledWith(expect.objectContaining({ username: 'owner@example.com' }));
        expect(result).toEqual(expect.objectContaining({ id: 1 }));
      });

      it('is created with no subject on a Hub paired to no organization, as before', async () => {
        deviceRegistration.getFirstDeviceRegistration.mockResolvedValue(null as never);

        await authService.admitHubPerson({ issuer, subject: null, email: 'owner@example.com', emailVerified: true });

        expect(userRepository.createFirstOperator).toHaveBeenCalled();
      });

      it('is still created on a Hub paired to no organization, where there is nobody to check against', async () => {
        deviceRegistration.getFirstDeviceRegistration.mockResolvedValue(null as never);

        const result = await authService.admitHubPerson({ issuer, subject: 'portal-owner', email: 'owner@example.com', emailVerified: true });

        expect(portal.whoisApps).not.toHaveBeenCalled();
        expect(userRepository.createFirstOperator).toHaveBeenCalled();
        expect(result).toEqual(expect.objectContaining({ id: 1 }));
      });
    });
  });

  describe('reconcileOperatorMemberships', () => {
    it('revokes active operators Portal says are gone and leaves unknown alone', async () => {
      userRepository.getOperators.mockResolvedValue([
        { id: 1, accessStatus: 'active' },
        { id: 2, accessStatus: 'active' },
      ] as never);
      federatedIdentityRepository.findByUserId
        .mockResolvedValueOnce([{ subject: 'gone' }] as never)
        .mockResolvedValueOnce([{ subject: 'maybe' }] as never);
      deviceRegistration.getFirstDeviceRegistration.mockResolvedValue({ id: 'org-1' } as never);
      portal.whoisApps
        .mockResolvedValueOnce({
          status: 403,
          body: { error: 'Not a member of an organization this device is registered to', code: 'GRANT_DENIED' } as never,
          code: 'GRANT_DENIED',
        })
        .mockRejectedValueOnce(new Error('timeout'));

      await authService.reconcileOperatorMemberships();

      expect(userRepository.updateUser).toHaveBeenCalledWith(1, expect.objectContaining({ accessStatus: 'revoked' }));
      expect(sessionManager.destroyAllSessionsByUserId).toHaveBeenCalledWith(1);
      expect(userRepository.updateUser).not.toHaveBeenCalledWith(2, expect.objectContaining({ accessStatus: 'revoked' }));
    });

    it('cleans up the keys of operators who were already revoked without asking Portal about them again', async () => {
      // Covers people revoked before keys were revoked with them or whose key delete failed (#2062).
      userRepository.getOperators.mockResolvedValue([{ id: 4, accessStatus: 'revoked' }] as never);
      deviceRegistration.getFirstDeviceRegistration.mockResolvedValue({ id: 'org-1' } as never);

      await authService.reconcileOperatorMemberships();

      expect(apiKeys.revokeCreatedByRevokedPeople).toHaveBeenCalledTimes(1);
      expect(portal.whoisApps).not.toHaveBeenCalled();
    });

    it('leaves the keys of a revoked row to the store, which reads the status as it stands', async () => {
      // The list goes stale while the sweep waits on Portal. Deleting by it would take the new keys of
      // a person let back in meanwhile.
      userRepository.getOperators.mockResolvedValue([{ id: 4, accessStatus: 'revoked' }] as never);
      deviceRegistration.getFirstDeviceRegistration.mockResolvedValue({ id: 'org-1' } as never);

      await authService.reconcileOperatorMemberships();

      expect(apiKeys.revokeCreatedBy).not.toHaveBeenCalled();
    });

    it("goes on with the sweep when the revoked people's keys cannot be deleted", async () => {
      userRepository.getOperators.mockResolvedValue([{ id: 2, accessStatus: 'active' }] as never);
      federatedIdentityRepository.findByUserId.mockResolvedValueOnce([{ subject: 'here' }] as never);
      deviceRegistration.getFirstDeviceRegistration.mockResolvedValue({ id: 'org-1' } as never);
      portal.whoisApps.mockResolvedValueOnce({
        status: 200,
        body: { organizations: [{ organizationId: 'org-1', user: { role: 'member' }, apps: [] }] },
      });
      apiKeys.revokeCreatedByRevokedPeople.mockRejectedValueOnce(new Error('connection terminated'));

      await authService.reconcileOperatorMemberships();

      expect(userRepository.updateUser).toHaveBeenCalledWith(2, expect.objectContaining({ accessStatus: 'active', orgRole: 'member' }));
    });

    it('still revokes the person and goes on to the next operator when their keys cannot be deleted', async () => {
      userRepository.getOperators.mockResolvedValue([
        { id: 1, accessStatus: 'active' },
        { id: 2, accessStatus: 'active' },
      ] as never);
      federatedIdentityRepository.findByUserId
        .mockResolvedValueOnce([{ subject: 'gone' }] as never)
        .mockResolvedValueOnce([{ subject: 'here' }] as never);
      deviceRegistration.getFirstDeviceRegistration.mockResolvedValue({ id: 'org-1' } as never);
      portal.whoisApps
        .mockResolvedValueOnce({
          status: 403,
          body: { error: 'Not a member of an organization this device is registered to', code: 'GRANT_DENIED' } as never,
          code: 'GRANT_DENIED',
        })
        .mockResolvedValueOnce({ status: 200, body: { organizations: [{ organizationId: 'org-1', user: { role: 'member' }, apps: [] }] } });
      apiKeys.revokeCreatedBy.mockRejectedValueOnce(new Error('connection terminated'));

      await authService.reconcileOperatorMemberships();

      expect(userRepository.updateUser).toHaveBeenCalledWith(1, expect.objectContaining({ accessStatus: 'revoked' }));
      expect(sessionManager.destroyAllSessionsByUserId).toHaveBeenCalledWith(1);
      expect(userRepository.updateUser).toHaveBeenCalledWith(2, expect.objectContaining({ accessStatus: 'active', orgRole: 'member' }));
    });
    describe('after the Hub moves to another Portal (#2178)', () => {
      const prodLink = { issuer: 'https://prod.example.com/api/auth', subject: 'prod-sub' };
      const stagingLink = { issuer: 'https://staging.example.com/api/auth', subject: 'staging-sub' };
      const notMember = {
        status: 403,
        body: { error: 'Not a member of an organization this device is registered to', code: 'GRANT_DENIED' } as never,
        code: 'GRANT_DENIED',
      };
      const member = { status: 200, body: { organizations: [{ organizationId: 'org-1', user: { role: 'owner' }, apps: [] }] } };

      beforeEach(() => {
        configurationService.get.mockImplementation(((key: string) => (key === 'ciCloudUrl' ? 'https://staging.example.com' : undefined)) as never);
        userRepository.getOperators.mockResolvedValue([{ id: 1, accessStatus: 'active' }] as never);
        deviceRegistration.getFirstDeviceRegistration.mockResolvedValue({ id: 'org-1' } as never);
      });

      it("asks only about the paired Portal's link, so the old Portal's link can't revoke the person", async () => {
        // The old Portal's subject comes first, as it did on the Hub that signed its operator out
        // a few seconds after every sign-in. The paired Portal has never heard of it.
        federatedIdentityRepository.findByUserId.mockResolvedValueOnce([prodLink, stagingLink] as never);
        portal.whoisApps.mockImplementation((async ({ subject }: { subject: string }) => (subject === 'staging-sub' ? member : notMember)) as never);

        await authService.reconcileOperatorMemberships();

        expect(portal.whoisApps).toHaveBeenCalledTimes(1);
        expect(portal.whoisApps).toHaveBeenCalledWith(expect.objectContaining({ subject: 'staging-sub' }));
        expect(userRepository.updateUser).not.toHaveBeenCalledWith(1, expect.objectContaining({ accessStatus: 'revoked' }));
        expect(userRepository.updateUser).toHaveBeenCalledWith(1, expect.objectContaining({ accessStatus: 'active', orgRole: 'owner' }));
      });

      it("still revokes when the paired Portal says its own link isn't a member", async () => {
        federatedIdentityRepository.findByUserId.mockResolvedValueOnce([prodLink, stagingLink] as never);
        portal.whoisApps.mockResolvedValueOnce(notMember);

        await authService.reconcileOperatorMemberships();

        expect(portal.whoisApps).toHaveBeenCalledWith(expect.objectContaining({ subject: 'staging-sub' }));
        expect(userRepository.updateUser).toHaveBeenCalledWith(1, expect.objectContaining({ accessStatus: 'revoked' }));
      });

      it('asks about the old link when there is no other, so access the paired Portal cannot confirm still ends', async () => {
        federatedIdentityRepository.findByUserId.mockResolvedValueOnce([prodLink] as never);
        portal.whoisApps.mockResolvedValueOnce(notMember);

        await authService.reconcileOperatorMemberships();

        expect(portal.whoisApps).toHaveBeenCalledWith(expect.objectContaining({ subject: 'prod-sub' }));
        expect(userRepository.updateUser).toHaveBeenCalledWith(1, expect.objectContaining({ accessStatus: 'revoked' }));
      });

      it("checks the paired Portal's link when a session is refreshed", async () => {
        sessionManager.resolveSessionUserId.mockReturnValue(1);
        userRepository.getUserById.mockResolvedValue({ id: 1, accessStatus: 'active' } as never);
        federatedIdentityRepository.findByUserId.mockResolvedValueOnce([prodLink, stagingLink] as never);
        portal.whoisApps.mockImplementation((async ({ subject }: { subject: string }) => (subject === 'staging-sub' ? member : notMember)) as never);
        sessionManager.rotateSession.mockResolvedValue('next-session' as never);

        await authService.refreshSession('sess');

        expect(portal.whoisApps).toHaveBeenCalledWith(expect.objectContaining({ subject: 'staging-sub' }));
        expect(userRepository.updateUser).not.toHaveBeenCalledWith(1, expect.objectContaining({ accessStatus: 'revoked' }));
        expect(sessionManager.rotateSession).toHaveBeenCalledWith('sess');
      });
    });
  });

  describe('refreshSession', () => {
    it('refuses to rotate a revoked operator', async () => {
      sessionManager.resolveSessionUserId.mockReturnValue(9);
      userRepository.getUserById.mockResolvedValue({ id: 9, accessStatus: 'revoked' } as never);

      await expect(authService.refreshSession('sess')).rejects.toMatchObject({
        message: 'SYSTEM_ERROR_YOU_MUST_BE_LOGGED_IN',
      });
      expect(sessionManager.destroyAllSessionsByUserId).toHaveBeenCalledWith(9);
      expect(sessionManager.rotateSession).not.toHaveBeenCalled();
    });

    // refreshSession and a DID sign-in share `assertStillOrgMember`. Its own tests call it directly, so these show what the REFRESH does
    // with it: asks about the session's own person, lets a refusal through, and asks before it rotates.
    describe('asks Portal whether the person is still a member', () => {
      const ownLink = { issuer: 'https://hub.example.com/api/auth', subject: 'portal-sub-of-1' };
      const someoneElsesLink = { issuer: 'https://hub.example.com/api/auth', subject: 'portal-sub-of-2' };
      const notMember = {
        status: 403,
        body: { error: 'Not a member of an organization this device is registered to', code: 'GRANT_DENIED' } as never,
        code: 'GRANT_DENIED',
      };
      const member = { status: 200, body: { organizations: [{ organizationId: 'org-1', user: { role: 'member' }, apps: [] }] } };

      beforeEach(() => {
        configurationService.get.mockImplementation(((key: string) => (key === 'ciCloudUrl' ? 'https://hub.example.com' : undefined)) as never);
        deviceRegistration.getFirstDeviceRegistration.mockResolvedValue({ id: 'org-1' } as never);
        sessionManager.resolveSessionUserId.mockReturnValue(1);
        userRepository.getUserById.mockResolvedValue({ id: 1, accessStatus: 'active' } as never);
        // Per person, not a canned value: a canned one answers for whoever is asked about.
        federatedIdentityRepository.findByUserId.mockImplementation((async (userId: number) =>
          userId === 1 ? [ownLink] : userId === 2 ? [someoneElsesLink] : []) as never);
        sessionManager.rotateSession.mockResolvedValue('next-session' as never);
      });

      it('refuses with the membership answer, revokes the session’s own person, and rotates nothing', async () => {
        portal.whoisApps.mockResolvedValue(notMember);

        await expect(authService.refreshSession('sess')).rejects.toMatchObject({ message: 'AUTH_ERROR_NOT_ORG_MEMBER', status: 403 });

        expect(federatedIdentityRepository.findByUserId).toHaveBeenCalledExactlyOnceWith(1);
        expect(portal.whoisApps).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ subject: 'portal-sub-of-1' }));
        expect(userRepository.updateUser).toHaveBeenCalledWith(1, expect.objectContaining({ accessStatus: 'revoked' }));
        expect(sessionManager.destroyAllSessionsByUserId).toHaveBeenCalledWith(1);
        expect(sessionManager.rotateSession).not.toHaveBeenCalled();
      });

      it('asks before it rotates: a member’s session is rotated only after Portal has answered', async () => {
        portal.whoisApps.mockResolvedValue(member);

        await expect(authService.refreshSession('sess')).resolves.toBe('next-session');

        expect(portal.whoisApps).toHaveBeenCalledTimes(1);
        expect(portal.whoisApps.mock.invocationCallOrder[0]).toBeLessThan(sessionManager.rotateSession.mock.invocationCallOrder[0] as number);
      });
    });
  });

  /**
   * The live "is this person still in the organization" check that `refreshSession` makes and that a
   * DID sign-in makes too (it does not go through `admitHubPerson`, so nothing else would ask).
   */
  describe('assertStillOrgMember', () => {
    const portalLink = { issuer: 'https://hub.example.com/api/auth', subject: 'portal-sub' };
    const didLink = { issuer: 'did:key', subject: 'did:key:z6MktwupdmLXVVqTzCw4i46r4uGyosGXRnR3XjN4Zq7oMMsw' };
    const notMember = {
      status: 403,
      body: { error: 'Not a member of an organization this device is registered to', code: 'GRANT_DENIED' } as never,
      code: 'GRANT_DENIED',
    };
    const member = { status: 200, body: { organizations: [{ organizationId: 'org-1', user: { role: 'admin' }, apps: [] }] } };

    beforeEach(() => {
      configurationService.get.mockImplementation(((key: string) => (key === 'ciCloudUrl' ? 'https://hub.example.com' : undefined)) as never);
      deviceRegistration.getFirstDeviceRegistration.mockResolvedValue({ id: 'org-1' } as never);
    });

    it('revokes a person Portal says is no longer a member, ends their sessions, and answers 403', async () => {
      federatedIdentityRepository.findByUserId.mockResolvedValue([portalLink] as never);
      portal.whoisApps.mockResolvedValue(notMember);

      await expect(authService.assertStillOrgMember(7)).rejects.toMatchObject({ message: 'AUTH_ERROR_NOT_ORG_MEMBER', status: 403 });

      expect(portal.whoisApps).toHaveBeenCalledWith(expect.objectContaining({ subject: 'portal-sub' }));
      expect(userRepository.updateUser).toHaveBeenCalledWith(7, expect.objectContaining({ accessStatus: 'revoked' }));
      expect(sessionManager.destroyAllSessionsByUserId).toHaveBeenCalledWith(7);
    });

    it('marks a member active, with their role', async () => {
      federatedIdentityRepository.findByUserId.mockResolvedValue([portalLink] as never);
      portal.whoisApps.mockResolvedValue(member);

      await expect(authService.assertStillOrgMember(7)).resolves.toBeUndefined();

      expect(userRepository.updateUser).toHaveBeenCalledWith(7, expect.objectContaining({ accessStatus: 'active', orgRole: 'admin' }));
    });

    it.each([
      ['cannot be reached', () => portal.whoisApps.mockRejectedValue(new Error('connect ECONNREFUSED'))],
      ['answers 502', () => portal.whoisApps.mockResolvedValue({ status: 502, body: null } as never)],
      ['answers a 403 that is not its own (no GRANT_DENIED code)', () => portal.whoisApps.mockResolvedValue({ status: 403, body: null } as never)],
    ])('lets the person in when Portal %s: an offline Hub still signs in, and nobody is revoked on a guess', async (_name, arrange) => {
      federatedIdentityRepository.findByUserId.mockResolvedValue([portalLink] as never);
      arrange();

      await expect(authService.assertStillOrgMember(7)).resolves.toBeUndefined();

      expect(userRepository.updateUser).not.toHaveBeenCalledWith(7, expect.objectContaining({ accessStatus: 'revoked' }));
      expect(sessionManager.destroyAllSessionsByUserId).not.toHaveBeenCalled();
    });

    it('asks Portal about nobody who has no Portal link at all: a local password person', async () => {
      federatedIdentityRepository.findByUserId.mockResolvedValue([] as never);

      await expect(authService.assertStillOrgMember(7)).resolves.toBeUndefined();

      expect(deviceRegistration.getFirstDeviceRegistration).not.toHaveBeenCalled();
      expect(portal.whoisApps).not.toHaveBeenCalled();
    });

    it('never sends a DID to Portal as a person id: a DID-only person is not asked about, and not revoked', async () => {
      federatedIdentityRepository.findByUserId.mockResolvedValue([didLink] as never);
      portal.whoisApps.mockResolvedValue(notMember);

      await expect(authService.assertStillOrgMember(7)).resolves.toBeUndefined();

      expect(portal.whoisApps).not.toHaveBeenCalled();
      expect(userRepository.updateUser).not.toHaveBeenCalled();
    });

    it('asks about the Portal link and not the DID of a person who has both', async () => {
      federatedIdentityRepository.findByUserId.mockResolvedValue([didLink, portalLink] as never);
      portal.whoisApps.mockResolvedValue(member);

      await authService.assertStillOrgMember(7);

      expect(portal.whoisApps).toHaveBeenCalledTimes(1);
      expect(portal.whoisApps).toHaveBeenCalledWith(expect.objectContaining({ subject: 'portal-sub' }));
    });

    it('asks about a link from another Portal when it is the only one, and revokes on a definitive "not a member", as the sweep and the refresh do', async () => {
      const oldPortalLink = { issuer: 'https://old.example.com/api/auth', subject: 'sub-at-old-portal' };
      federatedIdentityRepository.findByUserId.mockResolvedValue([didLink, oldPortalLink] as never);
      portal.whoisApps.mockResolvedValue(notMember);

      await expect(authService.assertStillOrgMember(7)).rejects.toMatchObject({ message: 'AUTH_ERROR_NOT_ORG_MEMBER', status: 403 });

      expect(portal.whoisApps).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ subject: 'sub-at-old-portal' }));
      expect(userRepository.updateUser).toHaveBeenCalledWith(7, expect.objectContaining({ accessStatus: 'revoked' }));
      expect(sessionManager.destroyAllSessionsByUserId).toHaveBeenCalledWith(7);
    });

    it('prefers the link from the paired Portal to one from another Portal', async () => {
      const oldPortalLink = { issuer: 'https://old.example.com/api/auth', subject: 'sub-at-old-portal' };
      federatedIdentityRepository.findByUserId.mockResolvedValue([oldPortalLink, portalLink] as never);
      portal.whoisApps.mockResolvedValue(member);

      await authService.assertStillOrgMember(7);

      expect(portal.whoisApps).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ subject: 'portal-sub' }));
    });

    describe('the registration', () => {
      it('is read once, by the call that decides, so it cannot change between a check and the answer', async () => {
        federatedIdentityRepository.findByUserId.mockResolvedValue([portalLink] as never);
        portal.whoisApps.mockResolvedValue(member);

        await authService.assertStillOrgMember(7);

        expect(deviceRegistration.getFirstDeviceRegistration).toHaveBeenCalledTimes(1);
      });

      it('lets the person in when it cannot be read: an unreadable registration is "unknown", as on the password path', async () => {
        federatedIdentityRepository.findByUserId.mockResolvedValue([portalLink] as never);
        deviceRegistration.getFirstDeviceRegistration.mockRejectedValue(new Error('ci-hub-db went away'));

        await expect(authService.assertStillOrgMember(7)).resolves.toBeUndefined();

        expect(portal.whoisApps).not.toHaveBeenCalled();
        expect(userRepository.updateUser).not.toHaveBeenCalled();
        expect(sessionManager.destroyAllSessionsByUserId).not.toHaveBeenCalled();
      });

      it('asks Portal about nobody, and revokes nobody, on a Hub that is not paired to an organization', async () => {
        deviceRegistration.getFirstDeviceRegistration.mockResolvedValue(null as never);
        federatedIdentityRepository.findByUserId.mockResolvedValue([portalLink] as never);

        await expect(authService.assertStillOrgMember(7)).resolves.toBeUndefined();

        expect(portal.whoisApps).not.toHaveBeenCalled();
        expect(userRepository.updateUser).not.toHaveBeenCalled();
        expect(sessionManager.destroyAllSessionsByUserId).not.toHaveBeenCalled();
      });

      it('never revokes on an "unpaired" answer, whatever it says about membership: a reset that raced the sign-in is a local fact', async () => {
        federatedIdentityRepository.findByUserId.mockResolvedValue([portalLink] as never);
        vi.spyOn(authService, 'resolvePairedOrgMembershipDetail').mockResolvedValue({ membership: 'not-member', role: null, unpaired: true });

        await expect(authService.assertStillOrgMember(7)).resolves.toBeUndefined();

        expect(userRepository.updateUser).not.toHaveBeenCalled();
        expect(sessionManager.destroyAllSessionsByUserId).not.toHaveBeenCalled();
      });
    });
  });

  describe('register', () => {
    const issuer = 'https://hub.example.com';

    beforeEach(() => {
      configurationService.getConfig.mockReturnValue({ ciCloudUrl: issuer } as never);
      userRepository.getUserByUsername.mockResolvedValue(undefined as never);
      passwordService.hash.mockResolvedValue('hashed' as never);
      sessionManager.createSession.mockResolvedValue('session-id' as never);
    });

    it('binds the Portal subject when Portal signs the new account in', async () => {
      /*
       * ⚠ THE OPERATOR USED TO BE CREATED WITH NO `federated_identity` ROW.
       * `MarketplaceWhoIsService.portalSubject` reads that table, so with no row
       * there is no subject to ask WhoIs about and the grant gate answers from a
       * fixed fallback list instead of this person's real Portal grants.
       *
       * The subject was in the sign-up response the whole time — the response
       * type simply did not name `user`.
       */
      vi.mocked(axios.post).mockResolvedValue({
        status: 200,
        data: { token: 'portal-session', user: { id: 'portal-subject-1', email: 'owner@example.com' } },
      });
      userRepository.createFirstOperator.mockResolvedValue({ id: 9, username: 'owner@example.com' } as never);

      const result = await authService.register({ username: 'owner@example.com', password: 'Password1!' } as never);

      expect(result).toEqual({ sessionId: 'session-id' });
      expect(federatedIdentityRepository.create).toHaveBeenCalledWith(expect.objectContaining({ userId: 9, issuer, subject: 'portal-subject-1' }));
      expect(sessionManager.createSession).toHaveBeenCalledWith(9);
    });

    it('creates no local operator when Portal requires email verification', async () => {
      // A Portal with `requireEmailVerification` on returns no session token on
      // sign-up. Nothing is provisioned here; the operator is linked on their
      // first login instead. CI-Portal turned it off on 2026-10-08.
      vi.mocked(axios.post).mockResolvedValue({ status: 200, data: { token: null } });

      await expect(authService.register({ username: 'owner@example.com', password: 'Password1!' } as never)).resolves.toEqual({
        requiresEmailVerification: true,
      });
      expect(userRepository.createUser).not.toHaveBeenCalled();
      expect(federatedIdentityRepository.create).not.toHaveBeenCalled();
    });

    it('still provisions the operator when Portal signs in but names no subject', async () => {
      // Degrades to the old unlinked behaviour rather than refusing to register.
      vi.mocked(axios.post).mockResolvedValue({ status: 200, data: { token: 'portal-session' } });
      userRepository.createFirstOperator.mockResolvedValue({ id: 11, username: 'owner@example.com' } as never);

      await expect(authService.register({ username: 'owner@example.com', password: 'Password1!' } as never)).resolves.toEqual({
        sessionId: 'session-id',
      });
      expect(federatedIdentityRepository.create).not.toHaveBeenCalled();
      expect(sessionManager.createSession).toHaveBeenCalledWith(11);
    });

    // #2061: on a paired Hub this made a brand-new CI Account in no organization, the admin for about
    // half a minute, until the check-in sweep revoked it for not being in the Hub's organization.
    it('refuses on a paired Hub, before Portal is asked to create anything', async () => {
      deviceRegistration.getFirstDeviceRegistration.mockResolvedValue({ id: 'org-1' } as never);

      await expect(authService.register({ username: 'new@example.com', password: 'Password1!' } as never)).rejects.toMatchObject({
        message: 'AUTH_ERROR_REGISTER_PAIRED_HUB',
        status: 403,
      });
      expect(axios.post).not.toHaveBeenCalled();
      expect(userRepository.createFirstOperator).not.toHaveBeenCalled();
    });

    it('says the account already exists when Portal answers with the code Better Auth sends today', async () => {
      vi.mocked(axios.post).mockResolvedValue({
        status: 422,
        data: { message: 'User already exists. Use another email.', code: 'USER_ALREADY_EXISTS_USE_ANOTHER_EMAIL' },
      });

      await expect(authService.register({ username: 'owner@example.com', password: 'Password1!' } as never)).rejects.toMatchObject({
        message: 'AUTH_ERROR_USER_ALREADY_EXISTS',
      });
    });

    it('answers 503, not a bare 500, when Portal cannot be reached', async () => {
      vi.mocked(axios.post).mockRejectedValue(Object.assign(new Error('connect ECONNREFUSED'), { isAxiosError: true, code: 'ECONNREFUSED' }));

      await expect(authService.register({ username: 'owner@example.com', password: 'Password1!' } as never)).rejects.toMatchObject({
        message: 'AUTH_ERROR_PORTAL_UNREACHABLE',
        status: 503,
      });
      expect(userRepository.createFirstOperator).not.toHaveBeenCalled();
    });

    it('answers 503 when Portal answers 5xx', async () => {
      vi.mocked(axios.post).mockResolvedValue({ status: 502, data: {} });

      await expect(authService.register({ username: 'owner@example.com', password: 'Password1!' } as never)).rejects.toMatchObject({
        message: 'AUTH_ERROR_PORTAL_UNREACHABLE',
        status: 503,
      });
    });
  });
});
