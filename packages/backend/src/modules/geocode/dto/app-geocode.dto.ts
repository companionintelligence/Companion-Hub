import { z } from 'zod';
import { createZodDto } from '@/common/zod-dto';

/** The most points one request may name. An app names a scan's one fix; Portal's own batch allows 100. */
export const APP_GEOCODE_MAX_POINTS = 10;

export const appReverseGeocodeBodySchema = z.object({
  points: z
    .array(
      z.object({
        lat: z.number().finite().min(-90).max(90),
        lng: z.number().finite().min(-180).max(180),
      }),
    )
    .min(1)
    .max(APP_GEOCODE_MAX_POINTS),
});

/** The provider's status strings, as Companion Portal passes them on (Google's, which OpenCage's answers are mapped to). */
const geocodeStatusSchema = z.enum(['OK', 'ZERO_RESULTS', 'REQUEST_DENIED', 'INVALID_REQUEST', 'OVER_QUERY_LIMIT', 'UNKNOWN_ERROR']);

/** One answer, index-aligned with the request's points. `query` is the four-decimal cell that was looked up. */
const appReverseGeocodeResultSchema = z.object({
  query: z.string(),
  status: geocodeStatusSchema,
  cached: z.boolean(),
  refused: z.boolean().optional(),
  lat: z.number().optional(),
  lng: z.number().optional(),
  normalizedAddress: z.string().optional(),
  locationType: z.string().optional(),
  partialMatch: z.boolean().optional(),
  components: z.record(z.string(), z.unknown()).optional(),
  errorMessage: z.string().optional(),
});

export const appReverseGeocodeResponseSchema = z.object({
  results: z.array(appReverseGeocodeResultSchema),
  stats: z.object({
    total: z.number(),
    unique: z.number(),
    cached: z.number(),
    fetched: z.number(),
    refused: z.number().optional(),
  }),
});

/** Every `error.code` the route answers with. Each has one status: {@link APP_GEOCODE_REFUSAL_STATUS}. */
export const APP_GEOCODE_ERROR_CODES = [
  'invalid_request',
  'daily_limit',
  'hub_not_paired',
  'portal_unreachable',
  'portal_rate_limited',
  'portal_refused',
  'portal_unsupported',
  'portal_failed',
] as const;

const appGeocodeErrorSchema = z.object({
  error: z.object({
    code: z.enum(APP_GEOCODE_ERROR_CODES),
    message: z.string(),
  }),
});

export class AppReverseGeocodeBody extends createZodDto(appReverseGeocodeBodySchema) {}
export class AppReverseGeocodeDto extends createZodDto(appReverseGeocodeResponseSchema) {}
export class AppGeocodeErrorDto extends createZodDto(appGeocodeErrorSchema) {}
