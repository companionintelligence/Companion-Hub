import { Injectable } from '@nestjs/common';
import { LoggerService } from '@/core/logger/logger.service';
import { ApiKeyService } from '@/modules/api-keys/api-key.service';
import type { ApiKeyScope } from '@/modules/api-keys/api-key.scopes';
import { ManagedAppKeyGuard } from '@/modules/memory-connect/managed-app-key.guard';

/**
 * {@link ManagedAppKeyGuard} with the `app` scope alone. The Hub gives `app` only to official-store consumers
 * (`hubTrustMaterialScopes`), but gives `mcp` to any app whose MCP access an operator granted, third-party-store apps
 * included. A route that spends this device's paid Portal budget takes no `mcp` key, so the legacy carve-out the
 * memory-connect routes keep does not reach it.
 */
@Injectable()
export class AppScopedKeyGuard extends ManagedAppKeyGuard {
  protected override readonly acceptedScopes: ApiKeyScope[] = ['app'];

  constructor(apiKeys: ApiKeyService, logger: LoggerService) {
    super(apiKeys, logger);
  }
}
