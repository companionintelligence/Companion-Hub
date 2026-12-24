import { Module } from '@nestjs/common';
import { LoggerModule } from '@/core/logger/logger.module';
import { PortalModule } from '@/core/portal/portal.module';
import { ApiKeyModule } from '../api-keys/api-key.module';
import { InternalOriginGuard } from '../auth/internal-origin.guard';
import { AppGeocodeController } from './app-geocode.controller';
import { AppGeocodeService } from './app-geocode.service';
import { AppScopedKeyGuard } from './app-scoped-key.guard';

/** Address lookups for installed apps, through Companion Portal's geocoding proxy (see {@link AppGeocodeService}). */
@Module({
  imports: [ApiKeyModule, LoggerModule, PortalModule],
  controllers: [AppGeocodeController],
  providers: [AppGeocodeService, AppScopedKeyGuard, InternalOriginGuard],
})
export class GeocodeModule {}
