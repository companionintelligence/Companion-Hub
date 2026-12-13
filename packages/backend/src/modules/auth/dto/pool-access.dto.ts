import { z } from 'zod';
import { createZodDto } from '@/common/zod-dto';

const poolAccessKeyBodySchema = z.object({
  /** The label the key is listed under: 1 to 64 printable characters. */
  clientName: z
    .string()
    .trim()
    .regex(/^[^\p{C}\p{Zl}\p{Zp}]{1,64}$/u),
});

/** Every `error.code` the route answers with. Each has one status: see `REFUSAL_STATUS` in `pool-access.service.ts`. */
export const POOL_ACCESS_ERROR_CODES = [
  'invalid_request',
  'invalid_token',
  'org_access_disabled',
  'email_not_verified',
  'not_org_member',
  'hub_not_ready',
  'rate_limited',
  'membership_unavailable',
  'key_store_unavailable',
] as const;

const poolAccessErrorSchema = z.object({
  error: z.object({
    code: z.enum(POOL_ACCESS_ERROR_CODES),
    message: z.string(),
  }),
});

const poolAccessKeyResponseSchema = z.object({
  apiKey: z.string(),
  keyId: z.number(),
  keyPrefix: z.string(),
  expiresAt: z.string(),
  poolPath: z.string(),
  hub: z.object({ deviceId: z.string(), name: z.string() }),
});

export class PoolAccessKeyBody extends createZodDto(poolAccessKeyBodySchema) {}
export class PoolAccessKeyDto extends createZodDto(poolAccessKeyResponseSchema) {}
export class PoolAccessErrorDto extends createZodDto(poolAccessErrorSchema) {}
