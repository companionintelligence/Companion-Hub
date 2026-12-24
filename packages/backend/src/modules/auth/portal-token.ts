/**
 * Verify Portal-issued OIDC id_tokens for machine clients (Capture, extension)
 * that hit Traefik forward-auth with `Authorization: Bearer` instead of a Hub
 * session cookie.
 *
 * Browser edge-SSO stays on cookies + tickets. This path is for API clients
 * whose Portal login already produced an id_token (`aud` = client_id, e.g.
 * `ci-applet`) that CI-Server's PortalTokenService also accepts.
 *
 * A token Portal addresses to an appliance also carries
 * `urn:ci:device:<id>` in `aud`, beside the client id. This module reports the
 * audiences, the client and the binding stamp of a verified token, and each
 * caller decides what an unaddressed token may do.
 */

import { createRemoteJWKSet, jwtVerify, type JWTPayload } from 'jose';

import { readPortalInternalUrlOverride, resolveOutboundPortalBaseUrl } from '@/common/helpers/portal-url';

import { PORTAL_ML_DSA_ALG, portalTokenAlg, verifyPortalMlDsaJwt } from './portal-ml-dsa';

/**
 * The signatures {@link verifyPortalIdToken} checks on a Portal token: Ed25519, and ML-DSA-65
 * (portal-ml-dsa.ts). The check-in reports them (`PortalTokenAlgsService`), so Portal may sign the
 * tokens addressed to this Hub with ML-DSA-65.
 */
export const HUB_ACCEPTED_PORTAL_TOKEN_ALGS = ['EdDSA', PORTAL_ML_DSA_ALG] as const;

/** `ci_use` on a Hub access token (Portal's hubAccessToken.ts), which `PoolAccessService` exchanges. */
export const HUB_ACCESS_TOKEN_USE = 'hub-access';

/**
 * Which Portal tokens this Hub no longer accepts with Ed25519 (docs/adr/004-post-quantum-login-tokens.md,
 * decision 4), as `PortalTokenAlgsService` keeps it from Portal's check-in answers.
 *
 * Accepting ML-DSA-65 beside Ed25519 protects nothing on its own: someone who can forge Ed25519 just
 * sends an Ed25519 token. So once Portal has said it signs a client's tokens addressed to this Hub with
 * ML-DSA-65, this Hub refuses:
 *
 * - an Ed25519 token from that client, addressed to an appliance or not (Portal still signs a Hub's or a
 *   Memory's own browser sign-in unaddressed, but no caller here takes one as a credential);
 * - any token without Portal's addressing stamp: only a Portal from before addressing made one;
 * - an Ed25519 token whose client is not one the check at hand accepts.
 *
 * Every one of these reads claims the sender of a forged token wrote. So no claim may lead out of the
 * requirement: not a made-up `azp`, not a missing address, not an old stamp.
 */
export type PortalTokenRequirement = {
  /** The clients whose addressed tokens must be ML-DSA-65. Empty: nothing is required yet. */
  mlDsaClients: ReadonlySet<string>;
  /**
   * Capture clients whose tokens must be ML-DSA-65, addressed or not (decision 6,
   * `PORTAL_ML_DSA_CAPTURE_CLIENTS`, every one of {@link PORTAL_CAPTURE_CLIENTS} unless the operator
   * says otherwise). Empty or absent: capture tokens are taken with Ed25519.
   */
  mlDsaCaptureClients?: ReadonlySet<string>;
  /** Told about each token refused for its signature, to log it. */
  onRefused?: (refusal: PortalTokenRequirementRefusal) => void;
};

export type PortalTokenRequirementRefusal = {
  reason: 'ed25519-after-ml-dsa' | 'ed25519-capture-client' | 'ed25519-unlisted-client' | 'unstamped';
  client: string | null;
  alg: string | null;
};

/**
 * The Portal clients that are capture agents: their unaddressed tokens record captures in the person's
 * Memory (Companion Memory's `auth.portal.captureClients` default). Only these may be put on
 * `PORTAL_ML_DSA_CAPTURE_CLIENTS`.
 */
export const PORTAL_CAPTURE_CLIENTS: readonly string[] = ['ci-browser-extension', 'ci-applet', 'ci-even', 'ci-mentra', 'companion-atlas', 'ci-meta'];

let readRequirement: (() => PortalTokenRequirement | null) | null = null;

/** Installed by `PortalTokenAlgsService` at start, read on every {@link verifyPortalIdToken}. */
export function setPortalTokenRequirement(read: (() => PortalTokenRequirement | null) | null): void {
  readRequirement = read;
}

/**
 * Why a verified token is refused for its signature under `requirement`, or null when it is not.
 * `accepted` is the audiences the check at hand takes: the clients whose tokens it is for.
 */
export function portalTokenRequirementRefusal(
  requirement: PortalTokenRequirement | null,
  token: { alg: string | null; client: string | null; accepted: readonly string[]; applianceBinding: number | null; use: unknown },
): PortalTokenRequirementRefusal['reason'] | null {
  if (!requirement) {
    return null;
  }
  // Decision 6: a capture client the operator listed, addressed to an appliance or not.
  if (token.client && requirement.mlDsaCaptureClients?.has(token.client) && token.alg !== PORTAL_ML_DSA_ALG) {
    return 'ed25519-capture-client';
  }
  if (requirement.mlDsaClients.size === 0) {
    return null;
  }
  // A Hub access token carries no stamp by design (Portal's hubAccessToken.ts); the rules below cover it.
  if (token.applianceBinding === null && token.use !== HUB_ACCESS_TOKEN_USE) {
    return 'unstamped';
  }
  if (token.alg === PORTAL_ML_DSA_ALG) {
    return null;
  }
  if (token.client && requirement.mlDsaClients.has(token.client)) {
    return 'ed25519-after-ml-dsa';
  }
  // What is left is a client Portal still signs Ed25519 for here: a Memory that checks only Ed25519,
  // Companion Scan's until this Portal names it in `ml_dsa_token_clients`, a capture client the operator
  // took off the list. Each is one the caller accepts. Any other name in `azp`, or no single client at
  // all, is nothing Portal issued for this check.
  if (!token.client || !token.accepted.includes(token.client)) {
    return 'ed25519-unlisted-client';
  }
  return null;
}

/**
 * First-party Portal client audiences that may pass Traefik with a Bearer JWT. Each is a client Portal
 * signs ML-DSA-65 for, so the requirement above covers it. The retired importer (`ci-import-tools`) is
 * not here: Portal issues no token for it, so one that names it is forged.
 */
export const DEFAULT_PORTAL_BEARER_AUDIENCES = ['ci-applet', 'ci-hub', 'ci-browser-extension', 'ci-server', 'ci-even'] as const;

/** The Portal client id the Hub's own sign-ins use: browser SSO and the mobile app. */
export const HUB_PORTAL_CLIENT_ID = 'ci-hub';

/**
 * The Portal client Companion Scan's apps sign in as: Unity Scan on a headset or a phone, Scan for
 * Quest, and the Capacitor and Tauri shells, all with the device grant. Its token also goes to the
 * person's Scan server, this Hub's own `ci-web-xr-scan` app, which checks it itself
 * (`AuthController.admitDeviceAppBearer`); no other device client's does.
 */
export const COMPANION_SCAN_DEVICE_CLIENT = 'companion-unity-scan';

/**
 * Portal clients that use the device grant: Companion Compass, Scan and Avatar on a headset or a
 * phone, and Atlas's separately approved history reader in a browser. Portal mints their access
 * token for the one Memory the person picked on its `/device` page, addressed to the Hub that Memory
 * runs on, and Memory confines it to reading history (Companion-Memory `auth.portal.deviceReadClients`).
 * They pass the edge only to this Hub's own Memory, and only addressed to this Hub. Companion Scan's
 * client ({@link COMPANION_SCAN_DEVICE_CLIENT}) passes to this Hub's own Scan app instead, and never to
 * Memory (`AuthController.admitDeviceAppBearer`). CI-Portal's `oidcClients.ts` holds the same list.
 */
export const DEVICE_APP_BEARER_AUDIENCES = [
  'companion-unity-compass',
  COMPANION_SCAN_DEVICE_CLIENT,
  'companion-unity-avatar',
  'companion-ios-compass',
  'companion-atlas-history',
] as const;

export type PortalIdTokenClaims = {
  sub: string;
  email: string | null;
  name: string | null;
  /** True only when the verified token says `email_verified`. Absent is not verified. */
  emailVerified?: boolean;
  /** `iss` from the verified token, else the Portal origin we checked against. */
  issuer?: string;
  /** Every `aud` value, the client id first and any appliance (`urn:ci:device:<id>`) after it. */
  audiences?: string[];
  /** Signed JWT expiration in seconds, when present. The bridge requires it explicitly. */
  expiresAt?: number;
  /** Portal access-token client_id, kept distinct from the derived OIDC client. */
  clientId?: string;
  /**
   * The client the token was issued to: `azp` when present, otherwise the single `aud` value in
   * the accepted list, otherwise `null` (for example two accepted audiences and no `azp`).
   */
  client?: string | null;
  /** `ci_appliance_binding`: the version of Portal's addressing contract the token was minted under, or null. */
  applianceBinding?: number | null;
  /**
   * `azp`, the Portal client the token was issued to, exactly as signed, or null. Portal stamps it
   * on a token it addresses to an appliance, beside `aud: [client, urn:ci:device:<id>]`.
   */
  authorizedParty?: string | null;
  /** The JWS `alg` the token was signed with: `EdDSA` or `ML-DSA-65`. */
  alg?: string | null;
};

/**
 * Addressing a Portal token to ONE appliance (Portal's `applianceAudience.ts`, the shared contract).
 *
 * Every Hub signs people in as the same Portal client, `ci-hub`, so the client id never said which Hub a
 * token was for. A Hub's own browser sign-in receives the person's `ci-hub` id_token at its callback,
 * and the Hub's phone sign-in sends one to the Hub it picked: any of those Hubs could hand it to another
 * Hub the same person belongs to, which turned it into a session there. Portal names the appliance when
 * an app asks for it at the code exchange (`resource`), as a second `aud` value, and stamps every token
 * with the contract version.
 */
export const APPLIANCE_AUDIENCE_PREFIX = 'urn:ci:device:';
export const APPLIANCE_BINDING_CLAIM = 'ci_appliance_binding';
/** The contract version from which a Hub requires its own audience on the routes its apps sign in through. */
export const HUB_APPLIANCE_BINDING_VERSION = 2;

/** The audience naming this Hub, as Portal writes it for `deviceId`. */
export function applianceAudienceFor(deviceId: string): string {
  return `${APPLIANCE_AUDIENCE_PREFIX}${deviceId}`;
}

/**
 * Why an id_token the Hub's own app sent is not for THIS Hub, or null when it is.
 *
 * - `addressed-elsewhere`: it names an appliance, and not this one.
 * - `unaddressed`: Portal stamped it with contract version 2 or later and it names no appliance: what
 *   a Hub's own browser sign-in receives, never what a Hub app sends.
 *
 * A token with no stamp comes from a Portal older than addressing, which could not name an appliance,
 * and is taken as before.
 */
export function applianceAudienceRefusal(claims: PortalIdTokenClaims, deviceId: string): 'addressed-elsewhere' | 'unaddressed' | null {
  const appliances = applianceAudiencesOf(claims);
  if (deviceId && appliances.includes(applianceAudienceFor(deviceId))) {
    return null;
  }
  if (appliances.length > 0) {
    return 'addressed-elsewhere';
  }
  if ((claims.applianceBinding ?? 0) >= HUB_APPLIANCE_BINDING_VERSION) {
    return 'unaddressed';
  }
  return null;
}

/**
 * Whether a verified token names THIS Hub's appliance in its `aud`. Stricter than
 * {@link applianceAudienceRefusal}, which still takes an unstamped, unaddressed token from a Portal
 * older than addressing: a device app's token is never unaddressed (no Portal from before addressing
 * issued one), so here only the audience itself counts.
 */
export function isAddressedToAppliance(claims: PortalIdTokenClaims, deviceId: string | null | undefined): boolean {
  return Boolean(deviceId) && (claims.audiences ?? []).includes(applianceAudienceFor(deviceId as string));
}

/**
 * Whether a verified token was issued to the Portal client `client`, by its `azp`: the claim the app
 * that checks the token itself (Companion Scan's server) reads, so the Hub and the app agree on a
 * token's client. A token with no `azp`, or one that only resembles the client (padding, another
 * case), is issued to no client here.
 */
export function isIssuedToClient(claims: PortalIdTokenClaims, client: string): boolean {
  return Boolean(client) && claims.authorizedParty === client;
}

export type PortalTokenVerifyOptions = {
  /** Public Portal origin (`CI_CLOUD_URL`), e.g. https://hub.ci.computer */
  publicCiCloudUrl: string;
  /** Override issuer; default = trimmed public origin (matches CI-Server / Capture id_tokens). */
  issuer?: string;
  /** Override JWKS URL; default = outbound Portal base + `/api/auth/jwks`. */
  jwksUri?: string;
  /** Accepted `aud` values; default = {@link DEFAULT_PORTAL_BEARER_AUDIENCES}. */
  audiences?: string[];
  /**
   * Injected for tests. When set it checks every token, ML-DSA-65 included; otherwise an ML-DSA-65
   * token goes to {@link verifyPortalMlDsaJwt} and every other one to jose's `jwtVerify`.
   */
  verify?: typeof jwtVerify;
  /** Injected for tests. */
  createJwks?: typeof createRemoteJWKSet;
};

let cachedJwks: ReturnType<typeof createRemoteJWKSet> | undefined;
let cachedJwksUri: string | undefined;

function resolveIssuer(publicCiCloudUrl: string, override?: string): string {
  if (override?.trim()) {
    return override.trim().replace(/\/+$/, '');
  }
  return publicCiCloudUrl.trim().replace(/\/+$/, '');
}

function resolveJwksUri(publicCiCloudUrl: string, override?: string): string {
  if (override?.trim()) {
    return override.trim();
  }
  const outbound = resolveOutboundPortalBaseUrl(publicCiCloudUrl, readPortalInternalUrlOverride()).replace(/\/+$/, '');
  return `${outbound}/api/auth/jwks`;
}

function resolveAudiences(raw?: string[]): string[] {
  if (raw?.length) {
    return raw.map((a) => a.trim()).filter(Boolean);
  }
  const fromEnv = process.env.PORTAL_OIDC_AUDIENCE?.split(',')
    .map((a) => a.trim())
    .filter(Boolean);
  if (fromEnv?.length) {
    return fromEnv;
  }
  return [...DEFAULT_PORTAL_BEARER_AUDIENCES];
}

/**
 * Extract a Bearer token from an Authorization header value.
 * Returns null when the header is missing or not Bearer.
 */
export function extractBearerToken(authorization: string | undefined): string | null {
  if (!authorization) {
    return null;
  }
  const match = authorization.match(/^Bearer\s+(\S+)/i);
  return match?.[1] ?? null;
}

/**
 * Verify a Portal id_token. Returns claims on success, null when the token is
 * not a valid Portal JWT (wrong iss/aud/sig/exp) so the caller can 401.
 *
 * Never throws for verification failure — callers treat null as reject.
 */
export async function verifyPortalIdToken(token: string, options: PortalTokenVerifyOptions): Promise<PortalIdTokenClaims | null> {
  const publicUrl = options.publicCiCloudUrl?.trim();
  if (!publicUrl) {
    return null;
  }

  const issuer = resolveIssuer(publicUrl, options.issuer ?? process.env.PORTAL_OIDC_ISSUER);
  const jwksUri = resolveJwksUri(publicUrl, options.jwksUri ?? process.env.PORTAL_OIDC_JWKS_URI);
  const configuredAudiences = resolveAudiences(options.audiences);
  // A deployment may configure extra Portal audiences. A history-only device grant must never
  // become a Hub identity-bearing token through that default path. The explicit list used by
  // admitDeviceAppBearer still verifies these clients for the official Memory route.
  const audience = options.audiences?.length
    ? configuredAudiences
    : configuredAudiences.filter((candidate) => !DEVICE_APP_BEARER_AUDIENCES.some((client) => client === candidate));
  if (audience.length === 0) {
    return null;
  }
  const verify = options.verify ?? jwtVerify;
  const createJwks = options.createJwks ?? createRemoteJWKSet;

  try {
    if (!cachedJwks || cachedJwksUri !== jwksUri) {
      cachedJwks = createJwks(new URL(jwksUri));
      cachedJwksUri = jwksUri;
    }

    // ML-DSA-65 (docs/adr/004-post-quantum-login-tokens.md) is checked with noble, because jose needs
    // WebCrypto ML-DSA, which Node before 24.7 does not have (portal-ml-dsa.ts). Same key set.
    const { payload }: { payload: JWTPayload } =
      !options.verify && portalTokenAlg(token) === PORTAL_ML_DSA_ALG
        ? await verifyPortalMlDsaJwt(token, cachedJwks, { issuer, audience })
        : await verify(token, cachedJwks, { issuer, audience });

    const sub = typeof payload.sub === 'string' ? payload.sub : null;
    if (!sub) {
      return null;
    }

    const email = typeof payload.email === 'string' && payload.email.trim() ? payload.email.trim() : null;
    const name = typeof payload.name === 'string' && payload.name.trim() ? payload.name.trim() : null;
    const tokenIssuer = typeof payload.iss === 'string' && payload.iss.trim() ? payload.iss.trim() : issuer;
    const audiences = audienceList(payload.aud);
    const accepted = audiences.filter((aud) => audience.includes(aud));
    const client = typeof payload.azp === 'string' && payload.azp ? payload.azp : accepted.length === 1 ? (accepted[0] ?? null) : null;

    const binding = payload[APPLIANCE_BINDING_CLAIM];
    const applianceBinding = typeof binding === 'number' && Number.isFinite(binding) ? binding : null;
    // Kept exactly as signed, not trimmed: a client id decides which app a token may reach.
    const authorizedParty = typeof payload.azp === 'string' && payload.azp ? payload.azp : null;

    const alg = portalTokenAlg(token);
    const requirement = readRequirement?.() ?? null;
    const refusal = portalTokenRequirementRefusal(requirement, {
      alg,
      client: authorizedParty ?? client,
      accepted: audience,
      applianceBinding,
      use: payload.ci_use,
    });
    if (refusal) {
      requirement?.onRefused?.({ reason: refusal, client: authorizedParty ?? client, alg });
      return null;
    }

    return {
      sub,
      email,
      name,
      emailVerified: payload.email_verified === true,
      issuer: tokenIssuer,
      audiences,
      ...(typeof payload.exp === 'number' && Number.isFinite(payload.exp) ? { expiresAt: payload.exp } : {}),
      ...(typeof payload.client_id === 'string' ? { clientId: payload.client_id } : {}),
      client,
      applianceBinding,
      authorizedParty,
      alg,
    };
  } catch {
    return null;
  }
}

/** `aud` as a list: a single string becomes one entry, and anything that is not a string is dropped. */
function audienceList(aud: JWTPayload['aud']): string[] {
  if (typeof aud === 'string') {
    return [aud];
  }
  return Array.isArray(aud) ? aud.filter((value): value is string => typeof value === 'string') : [];
}

/** The `aud` values that name an appliance (`urn:ci:device:<id>`), in token order. Empty for an unaddressed token. */
export function applianceAudiencesOf(claims: PortalIdTokenClaims): string[] {
  return (claims.audiences ?? []).filter((aud) => aud.startsWith(APPLIANCE_AUDIENCE_PREFIX));
}

/** Identity string for X-CI-Hub-User — prefer email, then sub. */
export function portalClaimsIdentity(claims: PortalIdTokenClaims): string {
  // Lower-cased for the same reason `ensureLocalCompanionUser` lower-cases before its INSERT: this
  // string is signed into `X-CI-Hub-User`, and the cookie/SSO path signs `user.username`, which is
  // always the lower-cased address. Left raw, `Owner@Example.com` on the Bearer path and
  // `owner@example.com` on the browser path are two different people to every app behind Traefik.
  // `sub` is an opaque Portal id and is passed through as-is. Trimmed as well as folded, because
  // `normalizeUsername` (the fold every `user.username` write goes through) trims too: a claim of
  // `' owner@example.com '` folded but not trimmed is still a different string from the stored
  // username, and would put raw whitespace inside a signed header value.
  const email = claims.email?.trim().toLowerCase();
  return email || claims.sub;
}

/** Test helper — drop cached JWKS between cases. */
export function resetPortalJwksCacheForTests(): void {
  cachedJwks = undefined;
  cachedJwksUri = undefined;
}
