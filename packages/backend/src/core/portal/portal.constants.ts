export const CI_MARKETPLACE_STORE_SLUG = 'ci-marketplace';

/**
 * Whether an app of the official store is an outside developer's, by its name there. Portal names
 * those `<app>_<organization>`, and none of Companion Intelligence's own apps has a `_`, so a name
 * without one is always meant to be ours.
 */
export function isOutsideListingName(appName: string): boolean {
  return appName.includes('_');
}

/**
 * Ceiling for fetching Portal's full `/store` listing, for the in-memory catalog and the CI Marketplace
 * sync alike. Portal builds that listing on demand and has taken 16–37s, so the 30s and 15s client
 * defaults failed every time and neither copy of the catalog refreshed.
 */
export const PORTAL_STORE_LISTING_TIMEOUT_MS = 45_000;

/**
 * Why a Portal request made on behalf of an app operation got no usable answer. Carried as the
 * `errorCode` of a failed `downloadAppFiles` result so the lifecycle service, the SSE payload and
 * the Sentry classifier all see the same cause instead of re-deriving it from message text.
 *
 * - `portal_timeout`: the request was sent and nothing came back inside the client timeout.
 * - `portal_unreachable`: the socket never carried a request — DNS, refused, no route.
 * - `portal_http_error`: Portal answered, with a status the Hub has no specific handling for.
 *
 * The first two are the device's network or a starved host, and are reported as warnings grouped
 * together. The last is Portal's, and stays an error.
 */
export const PORTAL_TIMEOUT_CODE = 'portal_timeout';
export const PORTAL_UNREACHABLE_CODE = 'portal_unreachable';
export const PORTAL_HTTP_ERROR_CODE = 'portal_http_error';

export type PortalRequestErrorCode = typeof PORTAL_TIMEOUT_CODE | typeof PORTAL_UNREACHABLE_CODE | typeof PORTAL_HTTP_ERROR_CODE;

/** Why a Portal request got no answer at all: it timed out, or it never connected. */
export type PortalNoAnswerCode = typeof PORTAL_TIMEOUT_CODE | typeof PORTAL_UNREACHABLE_CODE;

/**
 * Marks a `PortalUnreachableError` (`portal-unreachable.error.ts`). `isTransientDbError` and the
 * Sentry scrubber have to tell it apart. They load before Nest does (`instrument.ts`), so they can't
 * import the class. This file imports nothing.
 */
export const PORTAL_UNREACHABLE_ERROR = Symbol('PortalUnreachableError');

/** Whether `error` is a `PortalUnreachableError`, for code that can't import the class. */
export function isPortalUnreachableError(error: unknown): boolean {
  return typeof error === 'object' && error !== null && PORTAL_UNREACHABLE_ERROR in error;
}

/**
 * Portal's answers on the entitlement check and the install bundle when it can't tell which
 * organization this Hub is asking for: the Hub named none on a device tied between two, or named one
 * outside the tie. Portal never read a grant, so neither says anything about payment. The code has to
 * match too: a 403 or 409 from something in front of Portal carries none.
 */
const PORTAL_ORGANIZATION_REFUSALS = [
  { status: 409, code: 'ORGANIZATION_REQUIRED', messageKey: 'APP_INSTALL_PORTAL_ORGANIZATION_REQUIRED' },
  { status: 403, code: 'DEVICE_NOT_IN_ORGANIZATION', messageKey: 'APP_INSTALL_PORTAL_DEVICE_NOT_IN_ORGANIZATION' },
] as const;

export function portalOrganizationRefusal(status: number, code: unknown) {
  return PORTAL_ORGANIZATION_REFUSALS.find((refusal) => refusal.status === status && refusal.code === code);
}

/**
 * Whether an axios error is the client's own `timeout` elapsing — reported as `ECONNABORTED` —
 * or a connection that never formed. A connect that ran out of time at the socket arrives as
 * `ETIMEDOUT` on the attempt and is the second kind: no request was ever sent.
 */
export function portalErrorCodeFor(error: { code?: unknown }): PortalNoAnswerCode {
  return error.code === 'ECONNABORTED' ? PORTAL_TIMEOUT_CODE : PORTAL_UNREACHABLE_CODE;
}
