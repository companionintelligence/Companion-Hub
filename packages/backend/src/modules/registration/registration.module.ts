import { Module, forwardRef } from '@nestjs/common';
import { RegistrationController } from './registration.controller';
import { RegistrationGuard } from './registration.guard';
import { RegistrationService } from './registration.service';
import { PortalPushKeyService } from './portal-push-key.service';
import { ApiKeyModule } from '../api-keys/api-key.module';
import { DeviceRegistrationRepository } from './device-registration.repository';
import { ConfigurationModule } from '@/core/config/configuration.module';
import { LoggerModule } from '@/core/logger/logger.module';
import { DatabaseModule } from '@/core/database/database.module';
import { PortalModule } from '@/core/portal/portal.module';
import { CloudflareModule } from '../cloudflare/cloudflare.module';
import { DockerModule } from '../docker/docker.module';
import { QueueModule } from '../queue/queue.module';
import { TailscaleModule } from '../tailscale/tailscale.module';
import { SetupCodeService } from './setup-code.service';
import { REGISTRATION_STATUS_READER } from './registration-state';

@Module({
  imports: [
    ConfigurationModule,
    // Its own import graph is LoggerModule alone, so no cycle back here.
    ApiKeyModule,
    LoggerModule,
    DatabaseModule,
    forwardRef(() => PortalModule),
    forwardRef(() => CloudflareModule),
    forwardRef(() => DockerModule),
    QueueModule,
    TailscaleModule,
  ],
  controllers: [RegistrationController],
  providers: [
    RegistrationService,
    // Resolved lazily by `AuthService`, which `registration.service.ts` imports. See REGISTRATION_STATUS_READER.
    { provide: REGISTRATION_STATUS_READER, useExisting: RegistrationService },
    RegistrationGuard,
    DeviceRegistrationRepository,
    PortalPushKeyService,
    SetupCodeService,
  ],
  exports: [RegistrationService, REGISTRATION_STATUS_READER, RegistrationGuard, DeviceRegistrationRepository, PortalPushKeyService, SetupCodeService],
})
export class RegistrationModule {}
