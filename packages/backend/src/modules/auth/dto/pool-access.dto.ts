import { z } from 'zod';
import { createZodDto } from '@/common/zod-dto';

const poolAccessKeyBodySchema = z.object({
  /** The label the key is listed under: 1 to 64 printable characters. */
  clientName: z
    .string()
    .trim()
    .regex(/^[^\p{C}\p{Zl}\p{Zp}]{1,64}$/u),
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
