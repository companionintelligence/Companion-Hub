import fs from 'node:fs';
import path from 'node:path';
import { CacheModule } from '@/core/cache/cache.module';
import { ConfigurationModule } from '@/core/config/configuration.module';
import { DatabaseModule } from '@/core/database/database.module';
import { AuthModule } from '@/modules/auth/auth.module';
import { I18nModule } from '@/modules/i18n/i18n.module';
import { type DynamicModule, type MiddlewareConsumer, Module, type NestModule } from '@nestjs/common';
import { APP_FILTER, APP_PIPE } from '@nestjs/core';
import { ServeStaticModule } from '@nestjs/serve-static';
import { AppController } from './app.controller';
import { AppService } from './app.service';
import { APP_DIR, DATA_DIR } from './common/constants';
import { MainExceptionFilter } from './common/error/exception.filter';
import { FilesystemModule } from './core/filesystem/filesystem.module';
import { HealthModule } from './core/health/health.module';
import { HubBuildInfoModule } from './core/build-info/hub-build-info.module';
import { LoggerModule } from './core/logger/logger.module';
import { LoggerService } from './core/logger/logger.service';
import { SSEModule } from './core/sse/sse.module';
import { AppLifecycleModule } from './modules/app-lifecycle/app-lifecycle.module';
import { StatusReportModule } from './modules/status-report/status-report.module';
import { AppStoreModule } from './modules/app-stores/app-store.module';
import { AppsModule } from './modules/apps/apps.module';
import { AuthMiddleware } from './modules/auth/auth.middleware';
import { BackupsModule } from './modules/backups/backups.module';
import { DebugModule } from './modules/debug/debug.module';
import { LinksModule } from './modules/links/links.module';
import { MarketplaceModule } from './modules/marketplace/marketplace.module';
import { NetworkModule } from './modules/network/network.module';
import { QueueModule } from './modules/queue/queue.module';
import { SystemModule } from './modules/system/system.module';
import { TailscaleModule } from './modules/tailscale/tailscale.module';
import { CloudflareModule } from './modules/cloudflare/cloudflare.module';
import { PublicWebModule } from './modules/public-web/public-web.module';
import { UserModule } from './modules/user/user.module';
import { UserConfigModule } from './modules/user-config/user-config.module';
import { MutexModule } from './utils/mutex/mutex.module';
import { DockerModule } from './modules/docker/docker.module';
import { ZodValidationPipe } from './common/zod-dto';
import { CustomAppsModule } from './modules/custom-apps/custom-apps.module';
import { RegistrationModule } from './modules/registration/registration.module';
import { RegistryModule } from './utils/registry/registry.module';
import { SystemUpdateModule } from './modules/system-update/system-update.module';
import { McpModule } from './modules/mcp/mcp.module';
import { McpDisabledModule } from './modules/mcp/mcp-disabled.module';
import { isMcpEnabled } from './modules/mcp/mcp-enabled';
import { ApiKeyModule } from './modules/api-keys/api-key.module';
import { MemoryConnectModule } from './modules/memory-connect/memory-connect.module';
import { GeocodeModule } from './modules/geocode/geocode.module';
import { AgentNotifyModule } from './modules/agent-notify/agent-notify.module';
import { AppLinksModule } from './modules/app-links/app-links.module';
import { InferenceModule } from './modules/inference/inference.module';
import { HubPoolModule } from './modules/hub-pool/hub-pool.module';
import { TrainingModule } from './modules/training/training.module';
import { PortalModule } from './core/portal/portal.module';
import { ErrorReportingModule } from './core/error-reporting/error-reporting.module';
import { ErrorReportingService } from './core/error-reporting/error-reporting.service';
import { SentryModule } from '@sentry/nestjs/setup';

const imports: (DynamicModule | typeof I18nModule)[] = [
  SentryModule.forRoot(),
  ErrorReportingModule,
  RegistrationModule,
  SystemModule,
  I18nModule,
  AuthModule,
  UserModule,
  ConfigurationModule,
  PortalModule,
  DatabaseModule,
  CacheModule,
  LoggerModule,
  AppsModule,
  FilesystemModule,
  AppStoreModule,
  QueueModule,
  AppLifecycleModule,
  StatusReportModule,
  LinksModule,
  BackupsModule,
  HealthModule,
  HubBuildInfoModule,
  MarketplaceModule,
  SSEModule,
  NetworkModule,
  TailscaleModule,
  CloudflareModule,
  PublicWebModule,
  UserConfigModule,
  MutexModule,
  DockerModule,
  RegistryModule,
  CustomAppsModule,
  SystemUpdateModule,
  AgentNotifyModule,
  InferenceModule,
  HubPoolModule,
  TrainingModule,
  // SEC-MCP-8: always available (not gated on MCP_ENABLED) — AppsModule provisions companion-app
  // managed keys, and the operator key surface lives here, regardless of whether the MCP endpoint
  // is mounted. Keys are only ever created deliberately; nothing is seeded at boot.
  ApiKeyModule,
  MemoryConnectModule,
  // Address lookups for installed apps, through Companion Portal (POST /api/geocode/apps/:urn/reverse).
  GeocodeModule,
  AppLinksModule,
];

// Gate on the built frontend bundle's presence, not NODE_ENV: the bundled
// Docker image ships index.html at /app/assets/frontend, and its NODE_ENV is
// whatever the env file passes through (docker-compose.prod.yml defaults it to
// production; .env.example also lists development and staging), so it says
// nothing about whether the UI is on disk.
// Local `pnpm dev` has no bundle, so Vite serves the frontend instead.
const frontendBundlePath = path.join(APP_DIR, 'assets', 'frontend');
const hasFrontendBundle = fs.existsSync(path.join(frontendBundlePath, 'index.html'));
if (hasFrontendBundle) {
  imports.push(
    ServeStaticModule.forRoot({
      rootPath: frontendBundlePath,
      exclude: ['/api*path'],
    }),
  );
}
if (process.env.NODE_ENV !== 'production') {
  imports.push(DebugModule);
}
// The Hub's env file is read as well as process.env: ConfigurationService has not loaded it yet.
if (isMcpEnabled(process.env, path.join(DATA_DIR, '.env'))) {
  imports.push(McpModule);
} else {
  // Answers /api/mcp-admin so Settings > MCP can say "Disabled" instead of failing to load.
  imports.push(McpDisabledModule);
}

@Module({
  imports,
  providers: [
    AppService,
    AuthMiddleware,
    {
      provide: APP_PIPE,
      useClass: ZodValidationPipe,
    },
    {
      provide: APP_FILTER,
      useFactory: (logger: LoggerService, errorReporting: ErrorReportingService) => new MainExceptionFilter(logger, errorReporting),
      inject: [LoggerService, ErrorReportingService],
    },
  ],
  controllers: [AppController],
})
export class AppModule implements NestModule {
  configure(consumer: MiddlewareConsumer) {
    consumer.apply(AuthMiddleware).forRoutes('*all');
  }
}
