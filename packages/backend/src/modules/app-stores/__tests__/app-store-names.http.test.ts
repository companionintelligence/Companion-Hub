/**
 * One rule for an app store's name, whichever way it comes in: over HTTP with the real controller, DTOs and exception
 * filter, and through the MCP tools with their real registry. Both reach the real service. Only the table, the services
 * around it and the checks of who is asking are faked.
 */
import 'reflect-metadata';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { HttpException, type INestApplication } from '@nestjs/common';
import { APP_FILTER, APP_PIPE } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { mock } from 'vitest-mock-extended';
import { MainExceptionFilter } from '@/common/error/exception.filter';
import { ZodValidationPipe } from '@/common/zod-dto';
import { ConfigurationService } from '@/core/config/configuration.service';
import { LoggerService } from '@/core/logger/logger.service';
import { MarketplaceWhoIsService } from '@/core/portal/marketplace-whois.service';
import { PortalClientService } from '@/core/portal/portal-client.service';
import { AuthGuard } from '@/modules/auth/auth.guard';
import { HubManagerGuard } from '@/modules/auth/hub-manager.guard';
import { ImageSizeService } from '@/modules/marketplace/image-size.service';
import { MarketplaceCacheBus } from '@/modules/marketplace/marketplace-cache.bus';
import { MarketplaceController } from '@/modules/marketplace/marketplace.controller';
import { MarketplaceService } from '@/modules/marketplace/marketplace.service';
import { McpToolRegistry } from '@/modules/mcp/mcp-tool-registry.service';
import { MarketplaceTools } from '@/modules/mcp/tools/marketplace.tools';
import { RepoEventsQueue } from '@/modules/queue/entities/repo-events';
import { RegistrationGuard } from '@/modules/registration/registration.guard';
import { AppStoreRepository } from '../app-store.repository';
import { AppStoreService } from '../app-store.service';
import { ReposHelpers } from '../repos.helpers';

const URL_OF_STORE = 'https://example.com/store.git';

/** The names that reached the table. */
const saved: string[] = [];

/** Refuses what the `varchar(16)` column refuses. */
const save = async (store: { name: string }) => {
  if (store.name.length > 16) throw new Error('value too long for type character varying(16)');
  saved.push(store.name);
  return { slug: 'garden-shelf', url: URL_OF_STORE, enabled: true, ...store } as never;
};

let app: INestApplication;
let base: string;

beforeAll(async () => {
  const logger = mock<LoggerService>();
  const repository = mock<AppStoreRepository>();
  repository.updateAppStore.mockImplementation((_slug, store) => save(store));
  repository.createAppStore.mockImplementation(save);
  const repos = mock<ReposHelpers>();
  repos.cloneRepo.mockResolvedValue({ success: true, message: '' });
  const admitted = { canActivate: () => true };

  const moduleRef = await Test.createTestingModule({
    controllers: [MarketplaceController],
    providers: [
      AppStoreService,
      MarketplaceTools,
      McpToolRegistry,
      { provide: AppStoreRepository, useValue: repository },
      { provide: ReposHelpers, useValue: repos },
      { provide: LoggerService, useValue: logger },
      { provide: RepoEventsQueue, useValue: mock<RepoEventsQueue>() },
      { provide: ConfigurationService, useValue: mock<ConfigurationService>() },
      { provide: MarketplaceCacheBus, useValue: mock<MarketplaceCacheBus>() },
      { provide: PortalClientService, useValue: mock<PortalClientService>() },
      { provide: MarketplaceService, useValue: mock<MarketplaceService>() },
      { provide: ImageSizeService, useValue: mock<ImageSizeService>() },
      { provide: MarketplaceWhoIsService, useValue: mock<MarketplaceWhoIsService>() },
      { provide: APP_PIPE, useClass: ZodValidationPipe },
      { provide: APP_FILTER, useValue: new MainExceptionFilter(logger) },
    ],
  })
    .overrideGuard(AuthGuard)
    .useValue(admitted)
    .overrideGuard(RegistrationGuard)
    .useValue(admitted)
    .overrideGuard(HubManagerGuard)
    .useValue(admitted)
    .compile();
  app = moduleRef.createNestApplication({ logger: false });
  app.setGlobalPrefix('/api');
  await app.init();
  const server = app.getHttpServer() as Server;
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(() => app?.close());

beforeEach(() => {
  saved.length = 0;
});

const ask = async (method: string, path: string, body: unknown) => {
  const answer = await fetch(`${base}${path}`, { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  return answer.status;
};

const call = async (tool: string, params: Record<string, unknown>) => {
  try {
    await app.get(McpToolRegistry).callTool(tool, params, { capability: 'full', assertMayManageHub: async () => {} });
    return 200;
  } catch (error) {
    return error instanceof HttpException ? error.getStatus() : 500;
  }
};

/** Each way to name a store. All answer with the status a caller gets. */
const WAYS: Array<[string, (name: string) => Promise<number>]> = [
  ['PATCH /api/marketplace/:id', (name) => ask('PATCH', '/api/marketplace/garden-shelf', { name, enabled: true })],
  ['POST /api/marketplace/create', (name) => ask('POST', '/api/marketplace/create', { name, url: URL_OF_STORE })],
  ['hub_update_app_store', (name) => call('hub_update_app_store', { storeId: 'garden-shelf', name, enabled: true })],
  ['hub_add_app_store', (name) => call('hub_add_app_store', { name, url: URL_OF_STORE })],
];

describe('the name of an app store', () => {
  describe.each(WAYS)('sent to %s', (_way, send) => {
    it.each([
      ['no name', ''],
      ['only spaces', '   '],
      ['17 characters', 'Seventeen letters'],
    ])('is refused as a bad request: %s', async (_what, name) => {
      expect(await send(name)).toBe(400);
      expect(saved).toEqual([]);
    });

    it.each([
      ['one character', 'G', 'G'],
      ['16 characters', 'Sixteen letters1', 'Sixteen letters1'],
      ['spaces at both ends', '  Garden Shelf  ', 'Garden Shelf'],
    ])('is saved: %s', async (_what, name, stored) => {
      expect(await send(name)).toBeLessThan(300);
      expect(saved).toEqual([stored]);
    });
  });
});
