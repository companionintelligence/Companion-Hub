import { HttpModule } from '@nestjs/axios';
import { Module } from '@nestjs/common';
import { SystemUpdateService } from './system-update.service';
import { SystemUpdateController } from './system-update.controller';
import { DesktopReleaseService } from './desktop-release.service';
import { HUB_USE } from './hub-use';
import { HubUseService } from './hub-use.service';
import { RegistryModule } from '@/utils/registry/registry.module';

@Module({
  imports: [HttpModule, RegistryModule],
  controllers: [SystemUpdateController],
  providers: [SystemUpdateService, DesktopReleaseService, { provide: HUB_USE, useClass: HubUseService }],
  exports: [SystemUpdateService],
})
export class SystemUpdateModule {}
