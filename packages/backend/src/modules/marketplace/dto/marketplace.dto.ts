import { APP_CATEGORIES, appInfoObjectSchema, appInfoSchema } from '@ci-hub/common/schemas';
import { appStoreNameSchema } from '@ci-hub/common/validation';
import { z } from 'zod';
import { createZodDto } from '@/common/zod-dto';

const metadataSchema = z.object({
  hasCustomConfig: z.boolean().optional(),
  latestVersion: z.number(),
  minHubVersion: z.string().nullable().optional(),
  latestDockerVersion: z.string().optional(),
  composeSchemaVersion: z.number().optional(),
  iconUrl: z.string().url().optional(),
  /** The CI Marketplace no longer offers this installed app, so there is no update to have. */
  withdrawnFromCatalog: z.boolean().optional(),
});

const searchAppQuerySchema = z.object({
  search: z.string().optional(),
  pageSize: z.union([z.number().int(), z.string().transform(Number)]).optional(),
  cursor: z.string().optional(),
  category: z.enum(APP_CATEGORIES).optional(),
  storeId: z.string().optional(),
});

const simpleAppInfoSchema = appInfoObjectSchema
  .pick({
    id: true,
    urn: true,
    name: true,
    short_desc: true,
    categories: true,
    deprecated: true,
    created_at: true,
    supported_architectures: true,
    available: true,
  })
  .extend({
    icon: z.string().optional().nullable(),
    // The Portal's price model: `free`, or a paid one. Absent for a listing that carries none.
    priceModel: z.string().nullable().optional(),
  });

const searchAppsResponseSchema = z.object({
  data: z.array(simpleAppInfoSchema),
  nextCursor: z.string().nullable().optional(),
  total: z.number(),
});

const successResponseSchema = z.object({
  success: z.boolean(),
});

// `message` is a translation key for why a pull failed, when the Hub knows (Portal did not answer).
const pullResponseSchema = successResponseSchema.extend({
  message: z.string().optional(),
});

const appStoreSchema = z.object({
  slug: z.string(),
  name: z.string(),
  url: z.string(),
  enabled: z.boolean(),
});

const allAppStoresSchema = z.object({
  appStores: z.array(appStoreSchema),
});

const updateAppStoreBodySchema = z.object({
  name: appStoreNameSchema,
  enabled: z.boolean(),
});

const createAppStoreBodySchema = z.object({
  name: appStoreNameSchema,
  url: z.string().url(),
});

const appMediaSchema = z.object({
  screenshots: z.array(z.string()),
  demoVideoUrl: z.string().nullable(),
});

const appListingSchema = z.object({
  info: appInfoSchema,
  iconUrl: z.string().url().nullable().optional(),
});

// App info
export class MetadataDto extends createZodDto(metadataSchema) {}

// Search apps
export class SearchAppsQueryDto extends createZodDto(searchAppQuerySchema) {}
export class SearchAppsDto extends createZodDto(searchAppsResponseSchema) {}

// Pull
export class PullDto extends createZodDto(pullResponseSchema) {}

// App stores
export class AppStoreDto extends createZodDto(appStoreSchema) {}
export class AllAppStoresDto extends createZodDto(allAppStoresSchema) {}
export class UpdateAppStoreBodyDto extends createZodDto(updateAppStoreBodySchema) {}
export class CreateAppStoreBodyDto extends createZodDto(createAppStoreBodySchema) {}
export class UpdateAppStoreDto extends createZodDto(successResponseSchema) {}
export class AppMediaDto extends createZodDto(appMediaSchema) {}
export class AppListingDto extends createZodDto(appListingSchema) {}
