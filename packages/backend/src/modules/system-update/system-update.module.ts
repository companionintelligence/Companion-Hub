import { HttpModule } from '@nestjs/axios';
import { Module } from '@nestjs/common';
import { SystemUpdateService } from './system-update.service';
import { SystemUpdateController } from './system-update.controller';
import { DesktopReleaseService } from './desktop-release.service';
import { HUB_PAGES } from './hub-pages';
import { HUB_USE } from './hub-use';
import { HubUseService } from './hub-use.service';
import { SSEModule } from '@/core/sse/sse.module';
import { SSEService } from '@/core/sse/sse.service';
import { RegistryModule } from '@/utils/registry/registry.module';

@Module({
  imports: [HttpModule, RegistryModule, SSEModule],
  controllers: [SystemUpdateController],
  providers: [
    SystemUpdateService,
    DesktopReleaseService,
    { provide: HUB_USE, useClass: HubUseService },
    { provide: HUB_PAGES, useExisting: SSEService },
  ],
  exports: [SystemUpdateService],
})
export class SystemUpdateModule {}
