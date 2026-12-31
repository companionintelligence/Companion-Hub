import { ApiKeyModule } from '@/modules/api-keys/api-key.module';
import { AppsModule } from '@/modules/apps/apps.module';
import { EnvModule } from '@/modules/env/env.module';
import { EncryptionModule } from '@/core/encryption/encryption.module';
import { NetworkModule } from '@/modules/network/network.module';
import { PasswordModule } from '@/core/password/password.module';
import { PortalModule } from '@/core/portal/portal.module';
import { RegistrationModule } from '@/modules/registration/registration.module';
import { UserModule } from '@/modules/user/user.module';
import { Module, forwardRef } from '@nestjs/common';
import { AppViewGate } from './app-view-gate';
import { AuthController } from './auth.controller';
import { OobiController } from './oobi.controller';
import { PoolAccessController } from './pool-access.controller';
import { PoolAccessService } from './pool-access.service';
import { AuthRateLimiter } from './auth-rate-limiter';
import { AuthService } from './auth.service';
import { DidAuthService } from './did-auth.service';
import { ForwardAuthIdentityResolver } from './forward-auth-identity.resolver';
import { ForwardAuthSecretResolver } from './forward-auth-secret.resolver';
import { BearerOrgMembershipCache } from './bearer-org-membership.cache';
import { MemoryApiKeyCheck } from './memory-api-key.check';
import { MemoryExchangeClient } from '@/modules/memory-connect/memory-exchange.client';
import { MemoryProviderResolver } from '@/modules/memory-connect/memory-provider.resolver';
import { PORTAL_TOKEN_ALGS_READER } from '@/common/helpers/portal-token-algs';
import { PortalTokenAlgsService } from './portal-token-algs.service';
import { SessionManager } from './session.manager';

@Module({
  // AppsModule/EnvModule feed the per-app forward-auth signing resolver (host → app → app.env
  // secret). Cycle-safe: no module imports AuthModule (AuthGuard is consumed as a bare class).
  // SessionUserCache is provided by the global CacheModule — declaring it here too would mint a
  // second instance, so writes invalidated on one would still be served stale by the other.
  imports: [
    UserModule,
    EncryptionModule,
    PasswordModule,
    RegistrationModule,
    forwardRef(() => PortalModule),
    AppsModule,
    EnvModule,
    ApiKeyModule,
    NetworkModule,
  ],
  controllers: [AuthController, OobiController, PoolAccessController],
  // MemoryProviderResolver is stateless (it reads the installed apps each call), so a second
  // instance here is safe, and it spares AuthModule importing MemoryConnectModule and its graph.
  // MemoryExchangeClient, which PortalTokenAlgsService tells Memory its requirement with, is too.
  providers: [
    AuthService,
    AuthRateLimiter,
    SessionManager,
    ForwardAuthSecretResolver,
    ForwardAuthIdentityResolver,
    BearerOrgMembershipCache,
    AppViewGate,
    MemoryProviderResolver,
    MemoryExchangeClient,
    MemoryApiKeyCheck,
    DidAuthService,
    PoolAccessService,
    PortalTokenAlgsService,
    // What the check-in reports in `accepted_token_algs`, read lazily by RegistrationService.
    { provide: PORTAL_TOKEN_ALGS_READER, useExisting: PortalTokenAlgsService },
  ],
  exports: [AuthService, SessionManager, BearerOrgMembershipCache, PORTAL_TOKEN_ALGS_READER],
})
export class AuthModule {}
