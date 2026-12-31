import { isUtf8 } from 'node:buffer';
import crypto from 'node:crypto';
import net from 'node:net';
import { APP_SESSION_COOKIE_NAME, SESSION_COOKIE_MAX_AGE, SESSION_COOKIE_NAME } from '@/common/constants';
import {
  EDGE_SSO_PAGE_PATH,
  mintSessionHandoffNonce,
  mintSessionToken,
  SESSION_HANDOFF_COOKIE_TTL_SECONDS,
  sessionHandoffCookie,
  withSessionTokenFragment,
} from './session-token';
import { buildHubPublicOrigin, resolveHubLocalDomainRoot, resolveHubPublicDomainRoot } from '@/common/helpers/hub-origin';
import { hashEmailForLog } from '@/common/helpers/log-privacy';
import { TranslatableError } from '@/common/error/translatable-error';
import { CacheService } from '@/core/cache/cache.service';
import { SessionUserCache } from '@/core/cache/session-user.cache';
import { ConfigurationService } from '@/core/config/configuration.service';
import { DemoModeGuard } from '@/common/guards/demo-mode.guard';
import { hubSessionOperatorUserId, isGrantExemptPrincipal } from '@/core/portal/hub-session-operator';
import { LoggerService } from '@/core/logger/logger.service';
import type { UserDto } from '@/modules/user/dto/user.dto';
import type { AppUrn } from '@ci-hub/common/types';
import { createAppUrn } from '@/common/helpers/app-helpers';
import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  HttpCode,
  HttpStatus,
  Optional,
  Patch,
  Post,
  Query,
  Req,
  Res,
  ServiceUnavailableException,
  UnauthorizedException,
  UseGuards,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import { AuthGuard } from './auth.guard';
import { AuthRateLimiter, type AuthRateScope } from './auth-rate-limiter';
import { AuthService, type PairedOrgMembership } from './auth.service';
import { absentRoute, DidAuthFlagGuard, DidAuthJsonGuard, DidAuthSameOriginGuard } from './did-auth.guard';
import { DidAuthRefusal, type DidAuthPurpose, DidAuthService } from './did-auth.service';
import { HubSessionGuard } from './hub-session.guard';
import { buildForwardAuthIdentityHeaders } from './utils/forward-auth-signing';
import { normalizeForwardedHost, rawForwardedHost } from './utils/forward-auth-host';
import { ForwardAuthIdentityResolver } from './forward-auth-identity.resolver';
import { ForwardAuthSecretResolver } from './forward-auth-secret.resolver';
import { MemoryApiKeyCheck } from './memory-api-key.check';
import { BearerOrgMembershipCache } from './bearer-org-membership.cache';
import { AppViewGate } from './app-view-gate';
import { appStartingPageHeaders, renderAppStartingPage } from '@/modules/apps/app-starting-page';
import { AppStartingPageService } from '@/modules/apps/app-starting-page.service';
import { UserRepository } from '@/modules/user/user.repository';
import { FederatedIdentityRepository } from '@/modules/user/federated-identity.repository';
import { RegistrationService } from '@/modules/registration/registration.service';
import { DeviceRegistrationRepository } from '@/modules/registration/device-registration.repository';
import { SessionManager } from './session.manager';
import { DesktopWaitingChallenges } from './desktop-waiting-challenges';
import {
  BrowserHandoffMintBody,
  BrowserHandoffMintDto,
  ChangePasswordBody,
  ChangeUsernameBody,
  CheckResetPasswordRequestDto,
  DidChallengeBody,
  DidChallengeDto,
  DidLinkDto,
  DidLinksDto,
  DidProofBody,
  DidUnlinkBody,
  DisableTotpBody,
  GetTotpUriBody,
  GetTotpUriDto,
  HubClaimBody,
  HubClaimDto,
  HubClaimStatusDto,
  HubOperatorsDto,
  LoginBody,
  LoginDto,
  PasswordResetCompleteBody,
  PasswordResetCompleteDto,
  PasswordResetRequestBody,
  PasswordResetRequestDto,
  PasswordResetVerifyResponseDto,
  PortalDesktopConfigDto,
  PortalDesktopExchangeDto,
  PortalDesktopHandoffStatusDto,
  PortalSessionHintDto,
  RegisterBody,
  RegisterDto,
  ResetPasswordBody,
  ResetPasswordDto,
  SessionRefreshDto,
  SetupTotpBody,
  VerifyTotpBody,
} from './dto/auth.dto';
import { HUB_FAVICON_PNG } from './hub-favicon';
import {
  browserHandoffBusyLabel,
  buildBrowserHandoffConfirmHtml,
  describeBrowserHandoffTarget,
  isSameOriginFormPost,
  setBrowserHandoffConfirmHeaders,
} from './browser-handoff-confirm';
import { ApiBody, ApiExcludeEndpoint, ApiResponse } from '@nestjs/swagger';
import {
  buildPortalDesktopDeepLink,
  buildPortalDesktopHandoffHtml,
  buildPortalSsoErrorRedirectUrl,
  PORTAL_DESKTOP_CLAIMED_TTL_SECONDS,
  PORTAL_DESKTOP_HANDOFF_TTL_SECONDS,
  PORTAL_DESKTOP_PRESENCE_CACHE_KEY,
  PORTAL_DESKTOP_PRESENCE_TTL_SECONDS,
  portalDesktopClaimedKey,
  portalDesktopPendingKey,
  resolvePortalDesktopHandoffState,
  shouldHandoffPortalLoginToDesktop,
  exchangePortalAuthorizationCode,
  fetchPortalSessionEmail,
  fetchPortalUserinfo,
  DESKTOP_SIGN_IN_WAIT_NONCE_HEADER,
  DESKTOP_SIGN_IN_WAIT_PROOF_HEADER,
  isDesktopSignInWaitProof,
  isDirectLoopbackRequest,
  probePortalReachable,
  portalBindingCookie,
  portalBindingMatches,
  PORTAL_SSO_STATE_TTL_SECONDS,
  type PortalDesktopExchange,
  APP_CHALLENGE_PATTERN,
  appVerifierMatches,
  type PortalSsoErrorCode,
  type PortalSsoState,
  resolveHubRequestOrigin,
  resolvePortalCallbackUrl,
  resolveRequestOriginFallback,
  resolveSameOriginRedirectUrl,
  resolveTrustedReturnOrigin,
  toDesktopRedirectPath,
  parseDesktopChannel,
  type DesktopChannel,
} from './portal-sso';
import {
  applianceAudienceFor,
  applianceAudienceRefusal,
  applianceAudiencesOf,
  COMPANION_SCAN_DEVICE_CLIENT,
  DEVICE_APP_BEARER_AUDIENCES,
  extractBearerToken,
  HUB_PORTAL_CLIENT_ID,
  isAddressedToAppliance,
  isIssuedToClient,
  portalClaimsIdentity,
  type PortalIdTokenClaims,
  verifyPortalIdToken,
} from './portal-token';
import { loadSessionUser, refuseRevokedSessionUser, sessionIdsFromRequest } from './auth.middleware';
import { isCompanionScanApp } from '../apps/companion-scan.predicate';
import { isMemoryProviderApp } from '../memory-connect/memory-provider.predicate';
import { tailscaleServicesStore } from '../tailscale/tailscale-services.store';

/** A browser-handoff ticket only has to survive the app handing one URL to the system browser. */
const BROWSER_HANDOFF_TTL_SECONDS = 60;
/** Long enough to explain a late or repeated arrival of a ticket, short enough to keep the store small. */
const BROWSER_HANDOFF_ISSUED_TTL_SECONDS = 10 * 60;
/** How long, from the mint, a ticket stays usable once its confirmation page is shown. */
const BROWSER_HANDOFF_CONFIRM_WINDOW_SECONDS = 5 * 60;
/** Where every refused handoff lands; the dashboard turns the marker into a toast. */
const BROWSER_HANDOFF_FAILED_REDIRECT = '/?handoff=failed';
const browserHandoffIssuedKey = (ticket: string) => `browser_handoff_issued:${ticket}`;
/** A handoff redirect: 303 after the confirmation POST, so the browser follows it with a GET. */
const browserHandoffRedirect = (req: Request, res: Response, url: string) => (req.method === 'POST' ? res.redirect(303, url) : res.redirect(url));

/** What the Hub remembers about a browser-handoff ticket it minted, so a refusal of it can say why. */
interface BrowserHandoffIssued {
  mintedAt: number;
  usedAt?: number;
}

/** Query param carrying the single-use edge-SSO ticket between the Hub and an app host (#77). */
const EDGE_SSO_TICKET_PARAM = 'cihub_sso';
const EDGE_SSO_CACHE_PREFIX = 'edge_sso:';
const EDGE_SSO_COUNTER_PREFIX = 'edge_sso_mints:';
/** Caps the redirect loop for browsers that refuse the planted cookie. */
const EDGE_SSO_MAX_MINTS_PER_MINUTE = 3;
/** Width of the loop-guard window, in seconds. Fixed, not sliding — see the mint counter below. */
const EDGE_SSO_MINT_WINDOW_SECONDS = 60;
/** One redirect hop needs little time, so a short lifetime limits replay exposure. */
const EDGE_SSO_TICKET_TTL_SECONDS = 60;

/** A minted edge-SSO ticket, cached under `EDGE_SSO_CACHE_PREFIX`. The mint writes it; the consume and logout read it. */
interface EdgeSsoTicket {
  sessionId: string;
  targetHost: string;
  targetUrl: string;
  /** The app the target hostname resolved to at mint. */
  appUrn: AppUrn;
}

/**
 * Paths Companion Memory authenticates itself, so edge auth lets them through
 * without a Hub session: Phone Memory returns to a Capacitor webview without
 * the Hub cookie, and its login exchange and API routes must reach Nest for
 * app-level authentication. Browser HTML remains on cookie SSO.
 *
 * `/powersync` is Memory's sync engine, which the gateway proxies there. Its
 * requests carry a PowerSync JWT that Memory's API signed with the appliance's
 * own secret and that the engine verifies; it is not a Portal token, so the
 * Bearer check below would refuse it, and the phone's sync could never connect
 * through the Hub. Without a valid token the engine answers 401 on every route
 * but its liveness probes.
 *
 * `/static` is Memory's object store: photos, videos and downloads, each link
 * signed by Memory's API for the person it was handed to and checked by the
 * store itself (unsigned requests and bucket listings answer 403 AccessDenied,
 * measured 2026-10-30). An `<img>` cannot carry the phone's API key, so through
 * the edge every photo in Phone Memory failed with a redirect to the Hub login.
 * A signed link opens its file for anyone holding it until it expires (five
 * minutes, Memory's `staticfiles.auth.signatureTTL`), as it already does on a
 * Memory reached without a Hub.
 *
 * `/api/agent/v1` is where another person's Companion Memory reaches this one:
 * asking a question, collecting an answer, checking this box holds a person's
 * key, accepting an invite. Those requests come from another box, never with a
 * Hub session or a member's Portal token, and Memory authenticates every one
 * itself: each is signed with the sender's own key and answered only through a
 * link the owner made for that key (an identity check needs no link and proves
 * only that a key the caller already names is held here). Without this the Hub
 * answered every one with its login, so two Memories behind Hubs could never
 * link or ask each other anything.
 *
 * ONLY for the official Memory install — see `isMemoryProviderHost`. Every
 * other edge-authenticated app relies on the Hub to authenticate for it, and
 * these paths mean nothing to them.
 */
const FORWARD_AUTH_APP_PUBLIC_PREFIXES = ['/api/authenticate', '/api/health', '/api/keys', '/api/agent/v1', '/powersync', '/static'] as const;

/** Memory's object keys are UUIDs, so its signed links need no decoding. A literal `%2F` in a key would take two rounds. */
const MAX_FORWARDED_PATH_DECODE_ROUNDS = 4;

/**
 * One round of percent-decoding, or null when the bytes are not text a path can hold: invalid UTF-8
 * or a control character. A `%` with no two hex digits after it stays as it is, because after the
 * first round that is a percent sign in a file name.
 */
function decodeForwardedPathOnce(path: string): string | null {
  let readable = true;
  const decoded = path.replace(/(?:%[0-9a-f]{2})+/gi, (run) => {
    const bytes = Buffer.from(run.replaceAll('%', ''), 'hex');
    readable &&= isUtf8(bytes) && !bytes.some((byte) => byte < 0x20 || byte === 0x7f);
    return bytes.toString('utf8');
  });
  return readable ? decoded : null;
}

/** Whether one form of a path is inside an exempt prefix with no dot segment, a backslash counting as a slash. */
function staysInsidePublicPrefix(path: string): boolean {
  if (!FORWARD_AUTH_APP_PUBLIC_PREFIXES.some((prefix) => path === prefix || path.startsWith(`${prefix}/`))) {
    return false;
  }
  return !path
    .replaceAll('\\', '/')
    .split('/')
    .some((segment) => segment === '.' || segment === '..');
}

/**
 * Whether a forwarded request is for one of those paths, judged on what Memory ends up serving.
 *
 * `X-Forwarded-Uri` holds the path as the client sent it. Memory's gateway decodes it and resolves
 * dot segments before it picks a route. How many times a path gets decoded on its way depends on the
 * hop, so the text as sent says little about the route it reaches. The path therefore has to pass as
 * sent and again after every round of decoding. Only the path counts: the query belongs to the app,
 * so a signed link's `%2F`s there mean nothing here. A path that cannot be read, or is still encoded
 * after the last round, is not exempt and goes to the login like any other request.
 */
function isForwardAuthAppPublicPath(uri: string): boolean {
  let path = uri.split('?')[0] || '/';
  // Neither Traefik nor the gateway accepts this in a request line, so only a malformed request has it.
  if (/%(?![0-9a-f]{2})/i.test(path)) {
    return false;
  }
  for (let round = 0; round <= MAX_FORWARDED_PATH_DECODE_ROUNDS; round++) {
    if (!staysInsidePublicPrefix(path)) {
      return false;
    }
    const decoded = decodeForwardedPathOnce(path);
    if (decoded === null) {
      return false;
    }
    if (decoded === path) {
      return true;
    }
    path = decoded;
  }
  return false;
}

function translatableErrorKey(error: unknown): string {
  if (!(error instanceof TranslatableError)) {
    return '';
  }
  const response = error.getResponse();
  if (typeof response === 'object' && response && 'message' in response) {
    return String((response as { message: unknown }).message);
  }
  return typeof error.message === 'string' ? error.message : '';
}

/** The errors that mean a password or two-factor code was checked and was not right. */
function isWrongPasswordOrCode(error: unknown): boolean {
  const key = translatableErrorKey(error);

  return key === 'AUTH_ERROR_INVALID_PASSWORD' || key === 'AUTH_ERROR_TOTP_INVALID_CODE';
}

/**
 * The request's `x-api-key`, or null. It is Memory's key: the edge passes it on only to the
 * official Memory install (`isMemoryProviderHost`), and only once Memory has said it is one it
 * accepts (`MemoryApiKeyCheck`). Applied to every edge-authenticated app, as it once was, any
 * non-empty header was an unauthenticated pass into apps that never look at it (2026-09-24
 * audit); until 2026-10-30 even Memory's pass took any non-empty value.
 */
function requestApiKey(req: Request): string | null {
  const raw = req.headers['x-api-key'];
  const value = (Array.isArray(raw) ? raw[0] : raw)?.trim();
  return value ? value : null;
}

/**
 * Whether the forwarded request is a CORS preflight: the original method was
 * OPTIONS and it carries both `Origin` and `Access-Control-Request-Method`, as
 * every browser preflight does and nothing else needs to.
 *
 * A preflight never carries cookies, keys or tokens — the browser leaves them
 * off by design — so no request from Phone Memory's webview to Memory with an
 * `x-api-key` or `Authorization` header can get past one here: answered with a
 * redirect to the Hub login, the webview refuses the real request outright
 * ("Redirect is not allowed for a preflight request"). A preflight returns no
 * data; the app's CORS policy answers it, and the real request that follows
 * goes through this check like any other. Narrow on purpose: an OPTIONS request
 * missing either header is not a preflight and gets no pass.
 */
function isCorsPreflight(req: Request): boolean {
  const method = req.headers['x-forwarded-method'];
  const value = (Array.isArray(method) ? method[0] : method)?.trim().toUpperCase();
  const present = (name: string) => {
    const raw = req.headers[name];
    const header = Array.isArray(raw) ? raw[0] : raw;
    return typeof header === 'string' && header.trim().length > 0;
  };
  return value === 'OPTIONS' && present('origin') && present('access-control-request-method');
}

/**
 * A service worker that removes itself. Traefik's `ci-hub-sw-reset` middleware (assets/traefik/
 * dynamic/dynamic.yml) hands it to a browser that isn't signed in when the browser fetches an app's
 * `/sw.js` to update its worker. The sign-in turns that fetch away and the update fails, so a browser
 * holding a worker from before the sign-in kept answering every page load from its cache and never
 * reached the sign-in (#2324). This one takes over, unregisters and reloads the app's open pages, so the
 * next page load reaches the sign-in. Once signed in, the app registers its own worker again. It holds
 * nothing of any app.
 */
export const SERVICE_WORKER_RESET_SCRIPT = `self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      await self.registration.unregister();
      const clients = await self.clients.matchAll({ type: 'window' });
      await Promise.all(clients.map((client) => client.navigate(client.url).catch(() => undefined)));
    })(),
  );
});
`;

/** The desktop's id_token from its own Portal sign-in, beside the access token (`establishPortalDesktopSession`). */
const PORTAL_ID_TOKEN_HEADER = 'x-portal-id-token';
@Controller('auth')
export class AuthController {
  constructor(
    private readonly authService: AuthService,
    private readonly forwardAuthSecrets: ForwardAuthSecretResolver,
    private readonly logger: LoggerService,
    private readonly config: ConfigurationService,
    private readonly cache: CacheService,
    private readonly userRepository: UserRepository,
    private readonly federatedIdentities: FederatedIdentityRepository,
    private readonly sessionManager: SessionManager,
    private readonly registrationService: RegistrationService,
    private readonly deviceRegistration: DeviceRegistrationRepository,
    private readonly bearerOrgMembership: BearerOrgMembershipCache,
    private readonly sessionUserCache: SessionUserCache,
    private readonly forwardAuthIdentities: ForwardAuthIdentityResolver,
    private readonly rateLimiter: AuthRateLimiter,
    private readonly memoryApiKeys: MemoryApiKeyCheck,
    private readonly appViewGate: AppViewGate,
    private readonly appPages: AppStartingPageService,
    // Appended and optional: the DID sign-in is flag-gated, and a controller built without the service has no such routes.
    @Optional() private readonly didAuth?: DidAuthService,
  ) {}

  private readonly desktopWaitingChallenges = new DesktopWaitingChallenges();

  /**
   * Run an unauthenticated auth step under {@link AuthRateLimiter}: refuse if this client has
   * already used up `scope`, otherwise take a slot before the step starts (so parallel requests are
   * counted as they arrive, not as they finish) and give it back if the step succeeds. A step that
   * throws keeps its slot.
   */
  private async rateLimited<T>(scope: AuthRateScope, req: Request, step: () => Promise<T>): Promise<T> {
    const refund = this.rateLimiter.admitRequest(scope, req);
    const result = await step();
    refund();

    return result;
  }

  /**
   * Run a step that re-checks a signed-in person's own password or two-factor code, under
   * {@link AuthRateLimiter}'s `accountRecheck` scope.
   *
   * The budget is the account's and one budget covers every route that does such a check, so it does
   * not change with the address, the session or the route. Only a wrong password or code keeps its
   * slot. Anything else, such as a correct password with a new password that is too short, was not a
   * failed check and gives its slot back.
   */
  private async accountRechecked<T>(userId: number, req: Request, step: () => Promise<T>): Promise<T> {
    const clientKey = String(userId);
    const refund = this.admitAccountRecheck(clientKey, userId, req);

    try {
      const result = await step();
      refund();

      return result;
    } catch (error) {
      if (!isWrongPasswordOrCode(error)) {
        refund();
      } else if (this.rateLimiter.isSpent('accountRecheck', clientKey)) {
        // Reached by the answer that used up the budget, so someone who stays exactly at the limit without being refused is still reported.
        this.reportAccountRecheckLimit(clientKey, userId, req);
      }

      throw error;
    }
  }

  private admitAccountRecheck(clientKey: string, userId: number, req: Request): () => void {
    try {
      return this.rateLimiter.admit('accountRecheck', clientKey);
    } catch (error) {
      this.reportAccountRecheckLimit(clientKey, userId, req);

      throw error;
    }
  }

  private reportAccountRecheckLimit(clientKey: string, userId: number, req: Request): void {
    if (this.rateLimiter.firstNoticeInWindow('accountRecheck', clientKey)) {
      this.logger.warn('Too many wrong password or two-factor attempts on a signed-in account', {
        userId,
        path: req.path,
        ipAddress: req.ip,
      });
    }
  }

  private sessionCookieOptions(req: Request) {
    // Normalize ports and repeated headers before `getCookieDomain` applies its FQDN check.
    const host = normalizeForwardedHost(req.headers['x-forwarded-host']);
    const proto = (req.headers['x-forwarded-proto'] as string | undefined)?.split(',')[0]?.trim();
    const domain = this.authService.getCookieDomain(host);
    const secure = proto === 'https';
    return { host, proto, domain, secure };
  }

  /**
   * Secure/Domain for the Hub's session cookie (the Portal sign-in binding takes only Secure): dev
   * insecure-cookie mode drops Secure and the Domain, otherwise both follow the forwarded origin.
   */
  private cookieSecurity(req: Request, options?: { secure: boolean; domain?: string }): { secure: boolean; domain?: string } {
    if (this.config.get('userSettings').experimental.insecureCookie) {
      return { secure: false };
    }
    const { secure, domain } = options ?? this.sessionCookieOptions(req);
    return { secure, domain };
  }

  /**
   * The credential the client presents for `sessionId` from now on: a signed token for the
   * `X-CI-Hub-Session` header (`session-token.ts`). Every sign-in returns it in its body, or, for a
   * sign-in that ends in a redirect, in the redirect's fragment (`withSessionTokenFragment`).
   *
   * ⚠ NO COOKIE. The Hub used to plant `ci-hub-sid` here, and a cookie goes to every port on the host
   * — every app the operator opens beside the Hub — where it was a full operator session. It
   * authenticates nothing now (`sessionIdsFromRequest`), and the one a browser still holds is cleared.
   */
  private issueSessionToken(res: Response, sessionId: string, req: Request): string {
    this.clearSessionCookie(res, req);
    return mintSessionToken(sessionId, this.config.get('jwtSecret'));
  }

  /**
   * `url` with `token` in its fragment, for a redirect that signs this browser in, and the hand-off
   * cookie that lets the Hub page accept it (`sessionHandoffCookie`), set on the same response. The
   * page adopts a fragment's token only when its hand-off value matches this browser's cookie, so a
   * link carrying someone else's token cannot sign a visitor in to their account.
   */
  private handOffSessionToken(req: Request, res: Response, url: string, token: string, hubOrigin: string): string {
    const nonce = mintSessionHandoffNonce();
    const cookie = sessionHandoffCookie(this.cookieSecurity(req).secure);
    res.cookie(cookie.name, nonce, {
      httpOnly: false,
      sameSite: 'lax',
      path: cookie.path,
      maxAge: SESSION_HANDOFF_COOKIE_TTL_SECONDS * 1000,
      secure: cookie.secure,
    });
    return withSessionTokenFragment(url, token, hubOrigin, nonce);
  }

  /**
   * Clears the `ci-hub-sid` an older Hub planted, under both shapes it could have: Domain-scoped to
   * the forwarded host's parent (a named Hub), and host-only (an IP, or the insecure-cookie dev mode).
   * Each clear must match the Domain the cookie was set with or the browser keeps it.
   */
  private clearSessionCookie(res: Response, req: Request) {
    const security = this.cookieSecurity(req);
    res.clearCookie(SESSION_COOKIE_NAME, { httpOnly: true, sameSite: 'lax', ...security });
    if (security.domain) {
      res.clearCookie(SESSION_COOKIE_NAME, { httpOnly: true, sameSite: 'lax', secure: security.secure });
    }
  }

  /**
   * The binding cookie that ties one Portal sign-in to the browser that ran `/start`, for this
   * request's scheme: a `__Host-` cookie over https, a plain one on the callback path over http (see
   * portalBindingCookie). Insecure-cookie dev mode gets the http form. Host-only (no Domain), unlike
   * the session cookie: the callback always returns to the host that served `/start`, because the
   * redirect URI is built from that request's origin, so no other host needs to see it.
   */
  private portalBindingCookieFor(req: Request, state: string) {
    return portalBindingCookie(state, this.cookieSecurity(req).secure);
  }

  /** Set with a lifetime that matches the sign-in state's cache TTL. */
  private setPortalBindingCookie(res: Response, cookie: ReturnType<typeof portalBindingCookie>, value: string) {
    res.cookie(cookie.name, value, {
      httpOnly: true,
      sameSite: 'lax',
      path: cookie.path,
      maxAge: PORTAL_SSO_STATE_TTL_SECONDS * 1000,
      secure: cookie.secure,
    });
  }

  /** Must pass the same Path/Secure flags as Set-Cookie (and no Domain) or the browser keeps the stale binding. */
  private clearPortalBindingCookie(res: Response, cookie: ReturnType<typeof portalBindingCookie>) {
    res.clearCookie(cookie.name, {
      httpOnly: true,
      sameSite: 'lax',
      path: cookie.path,
      secure: cookie.secure,
    });
  }

  /**
   * Desktop handoff needs the browser-reachable Hub origin so its cookie covers Hub routes.
   * The organization slug limits sibling redirect targets to this appliance.
   */
  private async resolvePublicHub(): Promise<{ origin: string; orgSlug: string } | null> {
    // A transient registration query failure must not turn every forward-auth request into a hard outage.
    // Callers already handle a missing result through LAN or login fallbacks.
    let org: Awaited<ReturnType<DeviceRegistrationRepository['getFirstDeviceRegistration']>>;
    try {
      org = await this.deviceRegistration.getFirstDeviceRegistration();
    } catch (error) {
      this.logger.warn('Failed to load device registration while resolving public Hub origin', error);
      return null;
    }

    // Share provisioning rules with memory-connect through the origin helper.
    const origin = buildHubPublicOrigin({ hubSubdomain: org?.hubSubdomain, domain: this.publicDomainRoot() });

    if (!origin) {
      return null;
    }

    return { origin, orgSlug: org?.slug ?? '' };
  }

  /**
   * The Hub address where a hand-over to `next` signs a browser in. That is the loopback address this
   * request came straight to when `next` is on it, so on the Hub's own computer it works without a public
   * address (Companion-Hub#2715), and such a ticket is good at that address only. Otherwise it is the
   * public address.
   */
  private async resolveHandoffHub(req: Request, next: string): Promise<{ origin: string; orgSlug: string } | null> {
    if (isDirectLoopbackRequest(req)) {
      const { origin } = new URL(resolveHubRequestOrigin(req));
      if (this.isSafeHandoffNext(next, origin, '')) {
        return { origin, orgSlug: '' };
      }
    }

    return this.resolvePublicHub();
  }

  /**
   * Match exposure-sync precedence so authentication redirects use the domain the tunnel published.
   * An operator override outranks `DOMAIN` for the life of the process; see the helper for why it
   * does not survive a restart.
   */
  private publicDomainRoot(): string {
    return resolveHubPublicDomainRoot(this.config.getConfig());
  }

  /** The local root the appliance's LAN hostnames are built with — same precedence as above. */
  private localDomainRoot(): string {
    return resolveHubLocalDomainRoot(this.config.getConfig());
  }

  /** The issued record for a browser-handoff ticket, or null for one this Hub never minted (read only, never written). */
  private readBrowserHandoffIssued(ticket: string): BrowserHandoffIssued | null {
    const raw = this.cache.get(browserHandoffIssuedKey(ticket));
    if (!raw) {
      return null;
    }
    try {
      const parsed = JSON.parse(raw) as Partial<BrowserHandoffIssued>;
      return typeof parsed.mintedAt === 'number'
        ? { mintedAt: parsed.mintedAt, usedAt: typeof parsed.usedAt === 'number' ? parsed.usedAt : undefined }
        : null;
    } catch {
      return null;
    }
  }

  /**
   * Restrict handoff redirects to the Hub or HTTPS sibling hosts under this appliance's domain and organization label.
   * The organization boundary excludes co-tenant hosts and closes the open redirect in raw `next`.
   */
  private isSafeHandoffNext(next: string, hubOrigin: string, orgSlug: string): boolean {
    let url: URL;
    try {
      url = new URL(next);
    } catch {
      return false;
    }

    if (url.origin === hubOrigin) {
      return true;
    }

    if (url.protocol !== 'https:' || !orgSlug) {
      return false;
    }

    // Use published-domain precedence so operator-configured sibling hosts remain valid.
    const domain = this.publicDomainRoot();
    const localDomain = this.localDomainRoot();
    const host = url.hostname.toLowerCase();
    const slugLabel = `-${orgSlug.toLowerCase()}`;

    return [domain, localDomain]
      .filter((root): root is string => Boolean(root) && root !== 'example.com')
      .some((root) => {
        const suffix = `.${root.toLowerCase()}`;
        if (host === root.toLowerCase() || !host.endsWith(suffix)) {
          return false;
        }
        // Require an app label before the organization suffix.
        const label = host.slice(0, -suffix.length);
        return label.length > slugLabel.length && label.endsWith(slugLabel);
      });
  }

  @Post('/login')
  @ApiResponse({ type: LoginDto })
  async login(@Body() body: LoginBody, @Res({ passthrough: true }) res: Response, @Req() req: Request) {
    const { sessionId, totpSessionId } = await this.rateLimited('login', req, () =>
      this.authService.login(body, { visitorAddress: this.rateLimiter.clientAddress(req) }),
    );

    if (totpSessionId) {
      return { success: true, totpSessionId };
    }

    await this.replacePresentedSessions(req, sessionId);

    return LoginDto.parse({ success: true, sessionId: this.issueSessionToken(res, sessionId, req) }, { reportOnly: true });
  }

  @Post('/verify-totp')
  @ApiResponse({ type: LoginDto })
  async verifyTotp(@Body() body: VerifyTotpBody, @Res({ passthrough: true }) res: Response, @Req() req: Request) {
    const { sessionId } = await this.rateLimited('totp', req, () => this.authService.verifyTotp(body));

    await this.replacePresentedSessions(req, sessionId);

    return LoginDto.parse({ success: true, sessionId: this.issueSessionToken(res, sessionId, req) }, { reportOnly: true });
  }

  // ── Sign in with a DID ─────────────────────────────────────────────────────────────────────────
  // Flag-gated (CI_HUB_DID_AUTH=true) and absent otherwise: DidAuthFlagGuard answers Nest's own 404
  // before any other guard. See DidAuthService for what a proof is and what the Hub refuses to derive
  // from one. A DID signs in only as the person who LINKED it, from a signed-in session, first;
  // nothing here creates a person or a binding.
  //
  // Link and unlink read the session cookie and change something, so they are for a person's own
  // page: HubSessionGuard (an interactive session, not a key), DemoModeGuard (a link is a way back
  // in that outlives the shared demo user's password, which demo mode already stops anyone changing),
  // DidAuthSameOriginGuard (not a page on another origin) and DidAuthJsonGuard (not a form post).
  // Verify is anonymous and takes JSON only.

  /** The service, or the 404 of a route that does not exist. Belt and braces behind {@link DidAuthFlagGuard}. */
  private requireDidAuth(req: Request): DidAuthService {
    if (!this.didAuth?.enabled) {
      throw absentRoute(req);
    }

    return this.didAuth;
  }

  /**
   * The person a link route acts for: the signed-in session's own, never a field of the body. The
   * guards already refuse everything else; this keeps a handler that is called without them from
   * acting for a key that speaks as the first operator.
   */
  private didPersonId(req: Request): number {
    const userId = hubSessionOperatorUserId(req);
    if (userId === undefined) {
      throw new TranslatableError('AUTH_ERROR_SIGNED_IN_PERSON_REQUIRED', undefined, HttpStatus.FORBIDDEN);
    }

    return userId;
  }

  /**
   * Check a proof for one purpose and return its DID. Every refusal is the same answer, and which
   * check failed goes to the debug log, not to the caller.
   *
   * The status differs by route on purpose. Sign-in is anonymous, and there a refused proof is the
   * 401 the caller asked for. A link is made by a person who IS signed in, and the SPA reads any 401
   * as "your session ended" and signs them out, so a refused proof there is a 400.
   */
  private async verifyDidProof(didAuth: DidAuthService, body: DidProofBody, purpose: DidAuthPurpose): Promise<string> {
    try {
      return (await didAuth.verify(body.challengeId, body.idToken, purpose)).did;
    } catch (error) {
      if (error instanceof DidAuthRefusal) {
        this.logger.debug('DID proof refused', { purpose, reason: error.reason });
        throw purpose === 'sign-in'
          ? new TranslatableError('AUTH_ERROR_DID_SIGN_IN_REFUSED', undefined, HttpStatus.UNAUTHORIZED)
          : new TranslatableError('AUTH_ERROR_DID_PROOF_REFUSED', undefined, HttpStatus.BAD_REQUEST);
      }
      throw error;
    }
  }

  @Post('/did/challenge')
  @UseGuards(DidAuthFlagGuard)
  @ApiBody({ type: DidChallengeBody, required: false })
  @ApiResponse({ type: DidChallengeDto })
  async didChallenge(@Body() body: unknown, @Req() req: Request) {
    const didAuth = this.requireDidAuth(req);
    // The body is optional and `purpose` defaults to `sign-in`. It is read here rather than by the
    // global pipe, which refuses a request with no body at all.
    const parsed = DidChallengeBody.schema.safeParse(body ?? {});
    if (!parsed.success) {
      throw new BadRequestException(parsed.error.issues);
    }

    const challenge = await this.rateLimited('didAuthChallenge', req, () => didAuth.issueChallenge(parsed.data.purpose ?? 'sign-in'));

    return DidChallengeDto.parse(challenge, { reportOnly: true });
  }

  @Post('/did/verify')
  @UseGuards(DidAuthFlagGuard, DidAuthJsonGuard)
  @ApiResponse({ type: LoginDto })
  async didVerify(@Body() body: DidProofBody, @Res({ passthrough: true }) res: Response, @Req() req: Request) {
    const didAuth = this.requireDidAuth(req);

    // A failures-scope slot is taken when the request is admitted and handed back only when the person is let in.
    const person = await this.rateLimited('didAuth', req, async () => {
      const did = await this.verifyDidProof(didAuth, body, 'sign-in');
      const userId = await didAuth.findUserId(did);
      if (userId == null) {
        // Reached only by someone who proved control of the key, so saying so tells them nothing they did not already hold.
        throw new TranslatableError('AUTH_ERROR_DID_NOT_LINKED', undefined, HttpStatus.FORBIDDEN);
      }

      const user = await this.userRepository.getUserDtoById(userId);
      if (!user || user.accessStatus === 'revoked') {
        // The same answer as a proof that did not verify: a revoked person's DID is not a probe.
        this.logger.debug('DID proof refused', { purpose: 'sign-in', reason: 'user-unavailable' });
        throw new TranslatableError('AUTH_ERROR_DID_SIGN_IN_REFUSED', undefined, HttpStatus.UNAUTHORIZED);
      }

      // The live membership check every other first factor makes for a Portal-linked person: Portal
      // removed them from the organization, the row still says active, and nothing else has noticed yet.
      // A definitive "not a member" revokes and answers 403; Portal being unreachable lets them in, as
      // it does for an existing Portal link.
      await this.authService.assertStillOrgMember(user.id);

      return user;
    });

    // A person who turned TOTP on keeps it: the DID replaces the password, not the second factor.
    // (Portal SSO, `/portal/callback`, creates its session without asking for it; this path does not copy that.)
    if (person.totpEnabled) {
      return LoginDto.parse({ success: true, totpSessionId: this.authService.beginTotpStep(person.id) }, { reportOnly: true });
    }

    const sessionId = await this.sessionManager.createSession(person.id);
    await this.replacePresentedSessions(req, sessionId);

    return LoginDto.parse({ success: true, sessionId: this.issueSessionToken(res, sessionId, req) }, { reportOnly: true });
  }

  @Get('/did/links')
  @UseGuards(DidAuthFlagGuard, AuthGuard, HubSessionGuard)
  @ApiResponse({ type: DidLinksDto })
  async didLinks(@Req() req: Request) {
    const didAuth = this.requireDidAuth(req);
    const userId = this.didPersonId(req);

    return DidLinksDto.parse({ links: await didAuth.list(userId) }, { reportOnly: true });
  }

  @Post('/did/link')
  @UseGuards(DidAuthFlagGuard, AuthGuard, HubSessionGuard, DemoModeGuard, DidAuthSameOriginGuard, DidAuthJsonGuard)
  @ApiResponse({ type: DidLinkDto })
  async didLink(@Body() body: DidProofBody, @Req() req: Request) {
    const didAuth = this.requireDidAuth(req);
    const userId = this.didPersonId(req);
    const did = await this.rateLimited('didAuth', req, () => this.verifyDidProof(didAuth, body, 'link'));
    await didAuth.link(userId, did);

    return DidLinkDto.parse({ success: true, did }, { reportOnly: true });
  }

  @Delete('/did/link')
  @UseGuards(DidAuthFlagGuard, AuthGuard, HubSessionGuard, DemoModeGuard, DidAuthSameOriginGuard, DidAuthJsonGuard)
  @ApiResponse({ type: DidLinkDto })
  async didUnlink(@Body() body: DidUnlinkBody, @Req() req: Request) {
    const didAuth = this.requireDidAuth(req);
    const userId = this.didPersonId(req);
    await didAuth.unlink(userId, body.did);

    return DidLinkDto.parse({ success: true, did: body.did }, { reportOnly: true });
  }

  @Post('/register')
  @ApiResponse({ type: RegisterDto })
  async register(@Body() body: RegisterBody, @Res({ passthrough: true }) res: Response, @Req() req: Request) {
    this.rateLimiter.admitRequest('register', req);
    const result = await this.authService.register(body);

    if (result.requiresEmailVerification) {
      return RegisterDto.parse({ success: true, requiresEmailVerification: true }, { reportOnly: true });
    }

    if (result.sessionId) {
      return RegisterDto.parse({ success: true, sessionId: this.issueSessionToken(res, result.sessionId, req) }, { reportOnly: true });
    }

    return RegisterDto.parse({ success: true }, { reportOnly: true });
  }

  /**
   * The Hub's own state, for the one caller that can do something about it.
   *
   * Behind the host-local key rather than public: "this appliance has nobody on it" is exactly the
   * sentence you would want before deciding to attack one, and the only caller who needs it —
   * `cihub doctor` on the box itself — already holds the key.
   */
  @Get('/hub/claim')
  @ApiResponse({ type: HubClaimStatusDto })
  async hubClaimStatus(@Req() req: Request) {
    this.requireDeviceKeyPrincipal(req);
    const [operators, registration] = await Promise.all([this.userRepository.getOperators(), this.deviceRegistration.getFirstDeviceRegistration()]);

    return HubClaimStatusDto.parse(
      {
        claimed: operators.length > 0,
        operators: operators.length,
        registered: Boolean(registration?.id) && Boolean(this.config.get('ciHubOrganizationId')),
      },
      { reportOnly: true },
    );
  }

  /**
   * Create the first operator on a registered-but-unclaimed Hub, without a browser.
   *
   * Until now the ONLY thing that could write that row was an interactive Portal login landing on
   * `/api/auth/portal/callback` — `cihub register` writes the device key and the organization id
   * and stops there, and `POST /register` refuses on a paired Hub: the CI Account it would make is in
   * no organization (#2061). So every headless appliance came up registered, keyed, and unable to
   * authenticate its own operator API. That is the gap this closes.
   *
   * It is deliberately not a new way IN. Three things gate it, and each is already true of the
   * browser path it substitutes for:
   *
   *   1. The host-local device key. It lives in `<data-dir>/state/settings.json`, so presenting it
   *      means the caller can already read that file — the same access `cihub` itself needs, and
   *      strictly less than the root shell that could write the `user` table directly.
   *   2. This Hub must be paired. Pairing is what proved org membership in the first place; a Hub
   *      that has not done it has no organization for an operator to belong to.
   *   3. There must be no operator yet. This claim is the ONE admission on a paired Hub that skips
   *      the Portal membership check (`hostLocalClaim` in `admitHubPerson`), so it must happen at
   *      most once. After that, additional people go through Portal and get checked.
   *
   * The row itself is written by `admitHubPerson`, not here: the rules about who may become an
   * operator on this appliance live in one place, and a second creation path would be a second
   * place for them to drift.
   *
   * Not `@UseGuards(AuthGuard)` on purpose — on an unclaimed Hub that guard's answer is the 409
   * this route exists to clear.
   */
  @Post('/hub/claim')
  @ApiResponse({ type: HubClaimDto })
  async claimHub(@Body() body: HubClaimBody, @Req() req: Request) {
    this.requireDeviceKeyPrincipal(req);

    const registration = await this.deviceRegistration.getFirstDeviceRegistration();
    if (!registration?.id || !this.config.get('ciHubOrganizationId')) {
      throw new TranslatableError('AUTH_ERROR_HUB_NOT_REGISTERED', {}, HttpStatus.CONFLICT);
    }

    // Checked here as well as inside `admitHubPerson` so the refusal names the real reason. Left to
    // the service, a second claim for a different address surfaces as "user not found", which reads
    // as a lookup failure rather than "this Hub is already somebody's".
    const operators = await this.userRepository.getOperators();
    if (operators.length > 0) {
      throw new TranslatableError('AUTH_ERROR_HUB_ALREADY_CLAIMED', {}, HttpStatus.CONFLICT);
    }

    // Empty issuer: `admitHubPerson` fills in this Hub's public Portal base URL. No subject, so it
    // takes the local-bootstrap branch — the federated (iss, sub) link is written later, by the
    // operator's first real Portal sign-in, which is the only thing that can prove a subject.
    //
    // That fill-in throws 503 when `CI_CLOUD_URL` is unset, which is left alone deliberately: a Hub
    // that got past the registration gate above and still has no Portal URL is genuinely broken,
    // and "CI_CLOUD_URL is not configured" is a better answer than a claim that half-works.
    const user = await this.authService.admitHubPerson(
      { issuer: '', subject: null, email: body.email, emailVerified: false },
      { hostLocalClaim: true },
    );

    this.logger.info(`Hub claimed headlessly by device key for ${hashEmailForLog(user.username)}`);

    return HubClaimDto.parse({ claimed: true, username: user.username }, { reportOnly: true });
  }

  /**
   * The host-local key, and nothing else, admits a caller to the claim routes.
   *
   * A session would be circular (there is no operator to hold one); the CLI JWT is not accepted
   * because it is minted by the backend for its own callers rather than presented by an operator
   * who can read the state file; and Portal's push key (`portal-device`) is Portal, not someone on
   * the box. The host-local key is written into `state/settings.json` at boot and read by `cihub`
   * there, so presenting it is proof of exactly that access. (It replaced the Portal DEVICE key in
   * this role: that key is also held by first-party Memory, which must not be able to claim a Hub.)
   */
  private requireDeviceKeyPrincipal(req: Request) {
    if (req.hubPrincipal !== 'host-local') {
      throw new TranslatableError('AUTH_ERROR_HUB_CLAIM_REQUIRES_DEVICE_KEY', {}, HttpStatus.UNAUTHORIZED);
    }
  }

  @Post('/logout')
  async logout(@Res() res: Response, @Req() req: Request) {
    this.clearSessionCookie(res, req);
    // Destroy every session the client presented a token for, and the one it authenticated with.
    const sessionIds = new Set(sessionIdsFromRequest(req, this.config.get('jwtSecret')));
    if (req.hubSessionId) {
      sessionIds.add(req.hubSessionId);
    }
    this.invalidateEdgeSsoForSessions(sessionIds);
    for (const sessionId of sessionIds) {
      await this.authService.logout(sessionId);
    }

    return res.status(204).send();
  }

  /** A new login must kill every other id this browser presented so a stale cookie cannot win. */
  private async replacePresentedSessions(req: Request, keepSessionId: string) {
    const presentedIds = sessionIdsFromRequest(req, this.config.get('jwtSecret'));
    for (const presented of presentedIds) {
      if (presented !== keepSessionId) {
        await this.sessionManager.deleteSession(presented);
      }
    }
    this.invalidateEdgeSsoForSessions(presentedIds.filter((id) => id !== keepSessionId));
  }

  /** App-host tickets stay valid after Hub logout unless we burn the ones bound to this session. */
  private invalidateEdgeSsoForSessions(sessionIds: Iterable<string>) {
    const wanted = new Set([...sessionIds].filter(Boolean));
    if (wanted.size === 0) {
      return;
    }

    for (const entry of this.cache.getByPrefix(EDGE_SSO_CACHE_PREFIX) ?? []) {
      try {
        const parsed = JSON.parse(entry.val) as Partial<EdgeSsoTicket>;
        if (parsed.sessionId && wanted.has(parsed.sessionId)) {
          this.cache.del(entry.key);
        }
      } catch {
        // Unreadable ticket — leave it; TTL will drop it.
      }
    }

    for (const sessionId of wanted) {
      for (const entry of this.cache.getByPrefix(`${EDGE_SSO_COUNTER_PREFIX}${sessionId}:`) ?? []) {
        this.cache.del(entry.key);
      }
    }
  }

  /** Desktop clients refresh before expiry because they persist the returned session ID outside browser cookies. */
  @Post('/session/refresh')
  @UseGuards(AuthGuard)
  @ApiResponse({ type: SessionRefreshDto })
  async refreshSession(@Req() req: Request, @Res({ passthrough: true }) res: Response) {
    const sessionId = req.hubSessionId;
    if (!sessionId) {
      throw new TranslatableError('SYSTEM_ERROR_YOU_MUST_BE_LOGGED_IN', undefined, HttpStatus.UNAUTHORIZED);
    }

    const nextSessionId = await this.authService.refreshSession(sessionId);

    return SessionRefreshDto.parse({ sessionId: this.issueSessionToken(res, nextSessionId, req), issuedAt: Date.now() }, { reportOnly: true });
  }

  /**
   * The desktop's header session cannot cross into a system-browser navigation, so a short-lived ticket delegates a browser session without a second login.
   * A missing public Hub origin returns no handoff URL so the caller can fall back to a plain external open.
   */
  @Post('/browser-handoff/mint')
  @UseGuards(AuthGuard)
  @ApiResponse({ type: BrowserHandoffMintDto })
  async mintBrowserHandoff(@Body() body: BrowserHandoffMintBody, @Req() req: Request) {
    const sessionId = req.hubSessionId;
    if (!sessionId) {
      throw new TranslatableError('SYSTEM_ERROR_YOU_MUST_BE_LOGGED_IN', undefined, HttpStatus.UNAUTHORIZED);
    }

    const hub = await this.resolveHandoffHub(req, body.next);
    if (!hub) {
      return BrowserHandoffMintDto.parse({ url: null }, { reportOnly: true });
    }

    if (!this.isSafeHandoffNext(body.next, hub.origin, hub.orgSlug)) {
      throw new BadRequestException('Unsupported handoff target');
    }

    const ticket = crypto.randomUUID();
    // Keeping the target server-side prevents the consume URL from carrying an open-redirect target.
    this.cache.set(`browser_handoff:${ticket}`, JSON.stringify({ sessionId, next: body.next }), BROWSER_HANDOFF_TTL_SECONDS);
    // Outlives the ticket so a refusal of a ticket this Hub really issued can say why (used, expired),
    // while a made-up ticket finds neither key and stays silent. Written here, behind AuthGuard.
    this.cache.set(
      browserHandoffIssuedKey(ticket),
      JSON.stringify({ mintedAt: Date.now() } satisfies BrowserHandoffIssued),
      BROWSER_HANDOFF_ISSUED_TTL_SECONDS,
    );

    return BrowserHandoffMintDto.parse({ url: `${hub.origin}/api/auth/browser-handoff?ticket=${encodeURIComponent(ticket)}` }, { reportOnly: true });
  }

  /**
   * The single-use ticket acts as the credential for a delegated browser session, so missing or stale tickets fail without setting a cookie.
   *
   * A fresh user-initiated navigation (`Sec-Fetch-Site: none`, or no Fetch Metadata) redeems it at
   * once. Anything else is answered with a confirmation page instead of a session: Chrome on Android
   * marks EVERY link another app opens `cross-site`, so the Hub's Android app always arrives that
   * way, and refusing it outright made Connect Memory and Open fail there every time. The page shows
   * whom the browser would be signed in as and only redeems the ticket on a same-origin POST from
   * itself, so a site that lures someone into opening a ticket (login CSRF) still cannot complete
   * it: it can neither submit the form for them nor frame the page to take the click.
   *
   * Every refusal lands on `/?handoff=failed`, so the dashboard can say the browser was not signed in
   * instead of the click looking like it did nothing. Only a refusal of a ticket this Hub really issued
   * is logged (the issued record is unguessable, so a flood of made-up tickets stays silent and
   * write-free), and the log names the check that refused it.
   */
  @Get('/browser-handoff')
  async consumeBrowserHandoff(@Query('ticket') ticket: string | undefined, @Req() req: Request, @Res() res: Response) {
    const { issued, refuse } = this.browserHandoffContext(ticket, req, res);
    if (!ticket) {
      return refuse('no ticket');
    }

    const fetchSite = req.get('sec-fetch-site');
    if (fetchSite !== undefined && fetchSite !== 'none') {
      return this.renderBrowserHandoffConfirmation(ticket, issued, req, res, refuse, fetchSite);
    }

    return this.redeemBrowserHandoff(ticket, issued, req, res, refuse);
  }

  /** The confirmation page's Continue. Redeems only for a POST from that page on this Hub's own origin. */
  @Post('/browser-handoff/confirm')
  async confirmBrowserHandoff(@Body('ticket') rawTicket: unknown, @Req() req: Request, @Res() res: Response) {
    const ticket = typeof rawTicket === 'string' && rawTicket ? rawTicket : undefined;
    const { issued, refuse } = this.browserHandoffContext(ticket, req, res);
    if (!ticket) {
      return refuse('confirmation without a ticket');
    }

    // A ticket that is no longer good is refused below, with the reason.
    const found = await this.inspectBrowserHandoffTicket(ticket, issued, req);
    if ('cached' in found && !isSameOriginFormPost(req, found.hubOrigin)) {
      return refuse(`confirmation not posted from this Hub's own page (origin=${req.get('origin') ?? 'absent'})`);
    }

    return this.redeemBrowserHandoff(ticket, issued, req, res, refuse);
  }

  /** The issued record for a ticket, and the one way a handoff route refuses (logged only for a real ticket). */
  private browserHandoffContext(ticket: string | undefined, req: Request, res: Response) {
    const issued = ticket ? this.readBrowserHandoffIssued(ticket) : null;
    const refuse = (reason: string) => {
      if (issued) {
        const age = Math.round((Date.now() - issued.mintedAt) / 1000);
        const used = issued.usedAt === undefined ? '' : `, used ${Math.round((Date.now() - issued.usedAt) / 1000)}s ago`;
        this.logger.warn(
          `[BrowserHandoff] refused a ticket minted ${age}s ago${used}: ${reason} (sec-fetch-site=${req.get('sec-fetch-site') ?? 'absent'}, ua=${(req.get('user-agent') ?? 'absent').slice(0, 160)})`,
        );
      }
      return browserHandoffRedirect(req, res, BROWSER_HANDOFF_FAILED_REDIRECT);
    };
    return { issued, refuse };
  }

  /**
   * Reads and checks a ticket WITHOUT spending it. `hit` says whether a ticket was stored at all,
   * which the redeem path needs to burn even a ticket whose record then fails a check.
   */
  private async inspectBrowserHandoffTicket(
    ticket: string,
    issued: BrowserHandoffIssued | null,
    req: Request,
  ): Promise<{ hit: true; cached: string; next: string; userId: number; hubOrigin: string } | { hit: boolean; reason: string }> {
    const cached = this.cache.get(`browser_handoff:${ticket}`);
    if (!cached) {
      // No store write on a miss: this endpoint is unauthenticated.
      return {
        hit: false,
        reason: issued?.usedAt === undefined ? `not found and never used (tickets last ${BROWSER_HANDOFF_TTL_SECONDS}s)` : 'already used',
      };
    }

    let sessionId: string;
    let next: string;
    try {
      const parsed = JSON.parse(cached) as { sessionId: string; next: string };
      sessionId = parsed.sessionId;
      next = parsed.next;
    } catch {
      return { hit: true, reason: 'unreadable ticket record' };
    }

    // Revalidate in case registration changed after the ticket was minted.
    const hub = await this.resolveHandoffHub(req, next);
    if (!sessionId || !next || !hub) {
      return { hit: true, reason: hub ? 'incomplete ticket record' : 'no public Hub origin' };
    }
    if (!this.isSafeHandoffNext(next, hub.origin, hub.orgSlug)) {
      return { hit: true, reason: 'target no longer allowed' };
    }

    // Do not plant (or offer) a session that died during the ticket window.
    const userId = this.sessionManager.resolveSessionUserId(sessionId);
    if (userId === null) {
      return { hit: true, reason: 'the minting session has ended' };
    }

    return { hit: true, cached, next, userId, hubOrigin: hub.origin };
  }

  /** Shows whom the browser would be signed in as. Spends nothing and plants nothing. */
  private async renderBrowserHandoffConfirmation(
    ticket: string,
    issued: BrowserHandoffIssued | null,
    req: Request,
    res: Response,
    refuse: (reason: string) => void,
    fetchSite: string,
  ) {
    const found = await this.inspectBrowserHandoffTicket(ticket, issued, req);
    if (!('cached' in found)) {
      return refuse(found.reason);
    }

    const user = await this.userRepository.getUserDtoById(found.userId);
    if (!user || user.accessStatus === 'revoked') {
      return refuse('the minting person may no longer sign in');
    }

    // Time to read the page and press Continue, counted from the mint so reloading cannot keep a
    // ticket alive. A ticket with no issued record keeps its normal lifetime.
    if (issued) {
      const remaining = Math.ceil((issued.mintedAt + BROWSER_HANDOFF_CONFIRM_WINDOW_SECONDS * 1000 - Date.now()) / 1000);
      if (remaining > BROWSER_HANDOFF_TTL_SECONDS) {
        this.cache.set(`browser_handoff:${ticket}`, found.cached, remaining);
      }
      this.logger.info(
        `[BrowserHandoff] asked to confirm a ticket minted ${Math.round((Date.now() - issued.mintedAt) / 1000)}s ago (sec-fetch-site=${fetchSite})`,
      );
    }

    res.status(200);
    setBrowserHandoffConfirmHeaders(res);
    res.send(
      buildBrowserHandoffConfirmHtml({
        ticket,
        username: user.username,
        target: describeBrowserHandoffTarget(found.next),
        busyLabel: browserHandoffBusyLabel(found.next),
      }),
    );
  }

  /** Spends the ticket and plants a browser session for its person, then continues to its target. */
  private async redeemBrowserHandoff(
    ticket: string,
    issued: BrowserHandoffIssued | null,
    req: Request,
    res: Response,
    refuse: (reason: string) => void,
  ) {
    const found = await this.inspectBrowserHandoffTicket(ticket, issued, req);
    if (found.hit) {
      this.cache.del(`browser_handoff:${ticket}`); // single-use — burn the real hit before acting on it.
      if (issued) {
        // A second arrival of this ticket can then say it was already used, and when.
        this.cache.set(
          browserHandoffIssuedKey(ticket),
          JSON.stringify({ ...issued, usedAt: Date.now() } satisfies BrowserHandoffIssued),
          BROWSER_HANDOFF_ISSUED_TTL_SECONDS,
        );
      }
    }
    if (!('cached' in found)) {
      return refuse(found.reason);
    }
    const { next, userId, hubOrigin } = found;

    if (issued) {
      this.logger.info(`[BrowserHandoff] redeemed a ticket minted ${Math.round((Date.now() - issued.mintedAt) / 1000)}s ago`);
    }

    // Give the browser its own session because browser rotation deletes the replaced ID and would log out the desktop (#944).
    // Independent session lifecycles prevent the two contexts from invalidating each other.
    // (A live session this browser already held used to be reused, found by its cookie. The cookie
    // names nothing now, and this top-level POST carries no header, so a fresh session it is.)
    const browserSessionId = await this.sessionManager.createSession(userId);
    // The token rides in the fragment, which only a Hub page may receive: whatever page the browser
    // ends on can read it. A `next` on an app's host (`isSafeHandoffNext` allows this appliance's own)
    // goes through the Hub page that signs in to an app, which takes the token and mints that app's ticket.
    const landing = new URL(next, hubOrigin).origin === hubOrigin ? next : `${EDGE_SSO_PAGE_PATH}?redirect=${encodeURIComponent(next)}`;
    return browserHandoffRedirect(
      req,
      res,
      this.handOffSessionToken(req, res, landing, this.issueSessionToken(res, browserSessionId, req), hubOrigin),
    );
  }

  /** Desktop login returns through its deep link, while browser login returns to the initiating Hub origin. */
  @Get('/portal/start')
  async startPortalLogin(
    @Req() req: Request,
    @Res() res: Response,
    @Query('redirect_url') redirectUrl?: string,
    @Query('desktop') desktop?: string,
    @Query('desktop_channel') desktopChannel?: string,
    @Query('app_challenge') appChallengeParam?: string,
  ) {
    // Only this sign-in's own request decides. The desktop app always sends desktop=1, and the
    // presence flag is applied at the callback, to loopback sign-ins only.
    const isDesktop = desktop === '1' || desktop === 'true';
    // Declared by the client. Absent reads as 'packaged' — see
    // resolvePortalDesktopDeepLinkScheme for why that is the safe default.
    const channel = parseDesktopChannel(desktopChannel);
    const fallbackOrigin = resolveRequestOriginFallback(req);
    const redirectStartError = (errorCode: PortalSsoErrorCode, hubOrigin?: string | null) =>
      res.redirect(
        buildPortalSsoErrorRedirectUrl({
          hubOrigin: hubOrigin ?? null,
          desktop: isDesktop,
          desktopChannel: channel,
          errorCode,
          fallbackOrigin,
        }),
      );

    let hubOrigin: string;
    try {
      hubOrigin = resolveHubRequestOrigin(req);
    } catch {
      return redirectStartError('callback_error');
    }

    const callbackUrl = resolvePortalCallbackUrl(hubOrigin);

    const portalBaseUrl = (this.config.get('ciCloudUrl') || '').replace(/\/+$/, '');
    if (!portalBaseUrl) {
      return redirectStartError('not_configured', hubOrigin);
    }

    const state = crypto.randomUUID();
    const codeVerifier = crypto.randomBytes(32).toString('base64url');
    const codeChallenge = crypto.createHash('sha256').update(codeVerifier).digest('base64url');
    // Binds this sign-in to the browser that started it: stored with the state and dropped as a
    // short-lived cookie, then required back at the callback (see portalCallback).
    const binding = crypto.randomBytes(32).toString('base64url');
    // A short callback window limits stale PKCE state.
    // Only for a sign-in that ends in a one-time code handed to an app, and only a well-formed one:
    // anything else is dropped, which leaves the code redeemable the old way rather than by no one.
    const appChallenge =
      isDesktop && typeof appChallengeParam === 'string' && APP_CHALLENGE_PATTERN.test(appChallengeParam) ? appChallengeParam : undefined;
    const portalState: PortalSsoState = {
      codeVerifier,
      redirectUrl: redirectUrl || null,
      hubOrigin,
      desktop: isDesktop,
      desktopChannel: channel,
      binding,
      ...(appChallenge ? { appChallenge } : {}),
    };

    // Built before the state and cookie are written: CI_CLOUD_URL is only checked as a string, so
    // a value `new URL` rejects must not leave a binding cookie behind on the error response.
    const authorizeUrl = new URL('/api/auth/oauth2/authorize', portalBaseUrl);
    authorizeUrl.searchParams.set('client_id', 'ci-hub');
    authorizeUrl.searchParams.set('redirect_uri', callbackUrl);
    authorizeUrl.searchParams.set('response_type', 'code');
    authorizeUrl.searchParams.set('scope', 'openid email profile');
    authorizeUrl.searchParams.set('code_challenge', codeChallenge);
    authorizeUrl.searchParams.set('code_challenge_method', 'S256');
    authorizeUrl.searchParams.set('state', state);

    this.cache.set(`portal_sso:${state}`, JSON.stringify(portalState), PORTAL_SSO_STATE_TTL_SECONDS);
    this.setPortalBindingCookie(res, this.portalBindingCookieFor(req, state), binding);

    return res.redirect(authorizeUrl.toString());
  }

  @Get('/portal/callback')
  async portalCallback(@Req() req: Request, @Res({ passthrough: true }) res: Response, @Query('code') code?: string, @Query('state') state?: string) {
    const fallbackOrigin = resolveRequestOriginFallback(req);
    let desktop = false;
    // Restored from the PKCE state below; 'packaged' until we know otherwise.
    let desktopChannel: DesktopChannel = 'packaged';
    const redirectError = (hubOrigin: string | null, errorCode: PortalSsoErrorCode) => {
      // Returning the Express response under passthrough would serialize its circular socket and fail.
      res.redirect(
        buildPortalSsoErrorRedirectUrl({
          hubOrigin,
          desktop,
          desktopChannel,
          errorCode,
          fallbackOrigin,
        }),
      );
    };

    try {
      if (!code || !state) {
        return redirectError(null, 'callback_error');
      }

      const publicPortalBaseUrl = (this.config.get('ciCloudUrl') || '').replace(/\/+$/, '');
      if (!publicPortalBaseUrl) {
        return redirectError(null, 'callback_error');
      }

      const cached = this.cache.get(`portal_sso:${state}`);
      this.cache.del(`portal_sso:${state}`);

      if (!cached) {
        return redirectError(null, 'state_expired');
      }

      let codeVerifier: string;
      let redirectUrl: string | null;
      let hubOrigin: string;
      let binding: string | undefined;
      let appChallenge: string | undefined;

      try {
        const parsed = JSON.parse(cached) as PortalSsoState;
        codeVerifier = parsed.codeVerifier;
        redirectUrl = parsed.redirectUrl;
        hubOrigin = parsed.hubOrigin;
        desktop = parsed.desktop;
        desktopChannel = parsed.desktopChannel ?? 'packaged';
        binding = parsed.binding;
        appChallenge = parsed.appChallenge;
      } catch {
        return redirectError(null, 'callback_error');
      }

      // Only the browser that ran `/start` holds this sign-in's binding cookie, so a callback opened
      // anywhere else never reaches the code exchange or replaces that browser's session. The state
      // is spent either way, so its cookie is cleared on every exit from here on; other sign-ins
      // keep theirs. Earlier exits (no code, unknown state) leave it to expire with the state TTL.
      // Read under the name this request's scheme gives, never the other one: a scheme that changed
      // since `/start` finds no cookie and is refused (see portalBindingCookie).
      const bindingCookie = this.portalBindingCookieFor(req, state);
      const presentedBinding: unknown = req.cookies?.[bindingCookie.name];
      this.clearPortalBindingCookie(res, bindingCookie);
      if (!portalBindingMatches(binding, presentedBinding)) {
        this.logger.warn('Portal OAuth callback rejected: sign-in was not completed in the browser that started it', { hubOrigin });
        return redirectError(hubOrigin, 'state_expired');
      }

      const callbackUrl = resolvePortalCallbackUrl(hubOrigin);
      const exchange = await exchangePortalAuthorizationCode({
        publicPortalBaseUrl,
        callbackUrl,
        code,
        codeVerifier,
      });

      if (!exchange.ok) {
        this.logger.warn('Portal OAuth callback failed', {
          reason: exchange.reason,
          status: exchange.status,
          detail: exchange.detail,
          hubOrigin,
          portalBaseUrl: publicPortalBaseUrl,
        });
        return redirectError(hubOrigin, 'callback_error');
      }

      const email = exchange.email;
      let operator: Awaited<ReturnType<AuthService['admitHubPerson']>>;

      try {
        operator = await this.authService.admitHubPerson({
          issuer: exchange.issuer,
          subject: exchange.subject,
          email,
          emailVerified: exchange.emailVerified,
        });
      } catch (error) {
        const code = translatableErrorKey(error);
        if (code === 'AUTH_ERROR_NOT_ORG_MEMBER') {
          this.logger.warn('Portal login blocked: subject is not a member of this Hub org', {
            portalEmailHash: hashEmailForLog(email),
          });
          return redirectError(hubOrigin, 'not_org_member');
        }
        // Distinct from the above on purpose: nothing is wrong with this account, we just could not
        // reach Portal to check. Telling them to ask for an invite would send them after a problem
        // they do not have.
        if (code === 'AUTH_ERROR_ORG_CHECK_UNAVAILABLE') {
          this.logger.warn('Portal login deferred: could not reach Portal to confirm org membership', {
            portalEmailHash: hashEmailForLog(email),
          });
          return redirectError(hubOrigin, 'org_check_unavailable');
        }
        // Not a retry either: Portal has gone on refusing this Hub's device key. Only pairing it again
        // lets anyone new in.
        if (code === 'AUTH_ERROR_PORTAL_REJECTED_HUB') {
          this.logger.warn("Portal login refused: CI Portal no longer accepts this Hub's device key, so membership cannot be checked", {
            portalEmailHash: hashEmailForLog(email),
          });
          return redirectError(hubOrigin, 'portal_rejected');
        }
        if (code === 'AUTH_ERROR_EMAIL_BELONGS_TO_ANOTHER_OPERATOR') {
          this.logger.warn('Portal login blocked: another operator of this Hub has this email', {
            portalEmailHash: hashEmailForLog(email),
          });
          return redirectError(hubOrigin, 'email_in_use');
        }
        if (code === 'AUTH_ERROR_USER_NOT_FOUND' || code === 'AUTH_ERROR_INVALID_CREDENTIALS') {
          this.logger.warn('Portal login blocked: no Hub person for this identity', {
            portalEmailHash: hashEmailForLog(email),
          });
          return redirectError(hubOrigin, 'account_mismatch');
        }
        this.logger.warn('Portal OAuth callback failed to admit Hub person', { error });
        return redirectError(hubOrigin, 'callback_error');
      }

      const sessionId = await this.sessionManager.createSession(operator.id);
      await this.replacePresentedSessions(req, sessionId);
      // A redirect carries no body, so the browser gets its token in the fragment of the Hub page it
      // lands on (`withSessionTokenFragment`). The desktop takes the session through its exchange.
      const sessionToken = this.issueSessionToken(res, sessionId, req);

      const handoffToDesktop = shouldHandoffPortalLoginToDesktop({
        desktop,
        hubOrigin,
        desktopAppPresent: this.cache.get(PORTAL_DESKTOP_PRESENCE_CACHE_KEY) === '1',
      });

      if (handoffToDesktop) {
        const desktopToken = crypto.randomUUID();
        const exchangePayload: PortalDesktopExchange = {
          sessionId,
          redirectPath: toDesktopRedirectPath(redirectUrl, hubOrigin),
          userId: operator.id,
          ...(appChallenge ? { appChallenge } : {}),
        };
        this.cache.set(portalDesktopPendingKey(desktopToken), JSON.stringify(exchangePayload), PORTAL_DESKTOP_HANDOFF_TTL_SECONDS);
        const deepLink = buildPortalDesktopDeepLink(desktopToken, desktopChannel);
        this.logger.info('Portal desktop handoff issued one-time token', { hubOrigin, redirectPath: exchangePayload.redirectPath });
        // Some browsers drop redirects to the desktop scheme, so serve a navigation page.
        // Do not return the Express response because passthrough would serialize it.
        res.status(200);
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        res.send(
          buildPortalDesktopHandoffHtml({
            deepLink,
            /*
             * "Carry on in the browser": the same destination the app is being sent to, with this
             * browser's own token in the fragment, so no second sign-in.
             */
            continueHref: this.handOffSessionToken(req, res, exchangePayload.redirectPath, sessionToken, hubOrigin),
            statusHref: `/api/auth/portal/desktop-handoff-status?token=${encodeURIComponent(desktopToken)}`,
          }),
        );
        return;
      }

      // Redirect back to the requested URL if it's same-origin; otherwise go home.
      const safeRedirect = resolveSameOriginRedirectUrl(redirectUrl, hubOrigin);
      res.redirect(this.handOffSessionToken(req, res, safeRedirect ?? '/home', sessionToken, hubOrigin));
      return;
    } catch (error) {
      this.logger.error('Portal OAuth callback crashed', error);
      return redirectError(null, 'callback_error');
    }
  }

  /**
   * A nonce for the desktop shell to sign before `POST /portal/desktop-waiting`. Unauthenticated
   * because a nonce grants nothing until it comes back signed with the host-local key; rate-limited
   * like the other unauthenticated auth routes. Only a caller that `isDirectLoopbackRequest` admits
   * gets one: the shell always passes, and a caller from the internet could otherwise fill the open
   * set and push the shell's nonce out. Left out of the API client because the frontend never calls it.
   */
  @Post('/portal/desktop-waiting/challenge')
  @HttpCode(HttpStatus.OK)
  @ApiExcludeEndpoint()
  desktopSignInWaitChallenge(@Req() req: Request) {
    if (!isDirectLoopbackRequest(req)) {
      throw new ForbiddenException();
    }
    this.rateLimiter.admitRequest('desktopWaitingChallenge', req);
    return { nonce: this.desktopWaitingChallenges.issue() };
  }

  /**
   * The desktop app on this machine is signed out and waiting for a sign-in, so a browser sign-in on
   * the loopback address hands off to it (shouldHandoffPortalLoginToDesktop). The desktop shell sends
   * this from Rust every 60 s while its window is signed out, with a challenge's nonce and its
   * `desktopSignInWaitProof`. The nonce is spent here whether or not the proof matches.
   */
  @Post('/portal/desktop-waiting')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiExcludeEndpoint()
  desktopSignInWait(@Req() req: Request) {
    const nonce = req.headers[DESKTOP_SIGN_IN_WAIT_NONCE_HEADER];
    const proof = req.headers[DESKTOP_SIGN_IN_WAIT_PROOF_HEADER];
    if (
      typeof nonce !== 'string' ||
      !this.desktopWaitingChallenges.take(nonce) ||
      !isDesktopSignInWaitProof(proof, nonce, this.config.get('hubLocalKey'))
    ) {
      throw new UnauthorizedException();
    }
    this.cache.set(PORTAL_DESKTOP_PRESENCE_CACHE_KEY, '1', PORTAL_DESKTOP_PRESENCE_TTL_SECONDS);
  }

  @Get('/portal/session-hint')
  @ApiResponse({ type: PortalSessionHintDto })
  async portalSessionHint(@Req() req: Request, @Query('desktop') desktop?: string) {
    // A signed-in desktop window is not waiting for a sign-in, so its heartbeat clears the flag.
    // Only the desktop app sets it, through POST /portal/desktop-waiting.
    if ((desktop === '1' || desktop === 'true') && req.user && isDirectLoopbackRequest(req)) {
      this.cache.del(PORTAL_DESKTOP_PRESENCE_CACHE_KEY);
    }
    const portalBaseUrl = (this.config.get('ciCloudUrl') || '').replace(/\/+$/, '') || null;

    if (!portalBaseUrl) {
      return PortalSessionHintDto.parse({ email: null, portalBaseUrl: null, source: null, portalReachable: false }, { reportOnly: true });
    }

    const cookieHeader = typeof req.headers.cookie === 'string' ? req.headers.cookie : undefined;
    const [portalEmail, portalReachable] = await Promise.all([
      fetchPortalSessionEmail({
        publicPortalBaseUrl: portalBaseUrl,
        cookieHeader,
      }),
      probePortalReachable(portalBaseUrl),
    ]);

    if (portalEmail) {
      return PortalSessionHintDto.parse(
        {
          email: portalEmail,
          portalBaseUrl,
          source: 'portal_session',
          portalReachable,
        },
        { reportOnly: true },
      );
    }

    const sessionEmail = typeof req.user?.username === 'string' ? req.user.username.trim() : '';
    if (sessionEmail) {
      return PortalSessionHintDto.parse(
        {
          email: sessionEmail,
          portalBaseUrl,
          source: 'hub_user',
          portalReachable,
        },
        { reportOnly: true },
      );
    }

    // A caller the Hub cannot identify gets no account name. This route takes no session, so it must
    // never fall back to an operator's.
    return PortalSessionHintDto.parse({ email: null, portalBaseUrl, source: null, portalReachable }, { reportOnly: true });
  }

  @Get('/operators')
  @UseGuards(AuthGuard)
  @ApiResponse({ type: HubOperatorsDto })
  async listOperators() {
    const operators = await this.authService.listOperators();
    return HubOperatorsDto.parse(
      {
        operators: operators.map((operator) => ({
          id: operator.id,
          username: operator.username,
          orgRole: operator.orgRole === 'owner' || operator.orgRole === 'admin' || operator.orgRole === 'member' ? operator.orgRole : null,
          accessStatus: operator.accessStatus === 'revoked' ? 'revoked' : 'active',
          membershipCheckedAt: operator.membershipCheckedAt ?? null,
          localPasswordSet: Boolean(operator.localPasswordSetAt),
        })),
      },
      { reportOnly: true },
    );
  }

  @Get('/portal/desktop-exchange')
  @ApiResponse({ type: PortalDesktopExchangeDto })
  async exchangePortalDesktopLogin(
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
    @Query('token') token?: string,
    @Query('verifier') verifier?: string,
  ) {
    if (!token) {
      throw new BadRequestException('Missing desktop exchange token');
    }

    const cacheKey = portalDesktopPendingKey(token);
    const cached = this.cache.get(cacheKey);

    if (!cached) {
      throw new BadRequestException('Invalid or expired desktop exchange token');
    }

    let parsed: PortalDesktopExchange;
    try {
      parsed = JSON.parse(cached) as PortalDesktopExchange;
    } catch {
      this.cache.del(cacheKey);
      throw new BadRequestException('Malformed desktop exchange payload');
    }

    // A code minted for an app that kept a secret goes only to that app. A wrong or missing secret
    // burns the code: whoever is presenting it took it off the link and is not the app that asked,
    // and the same refusal as an unknown code tells them nothing more.
    if (parsed.appChallenge !== undefined && !appVerifierMatches(parsed.appChallenge, verifier)) {
      this.cache.del(cacheKey);
      this.logger.warn('Portal desktop exchange refused a code presented without its app secret');
      throw new BadRequestException('Invalid or expired desktop exchange token');
    }

    // An app that sends a secret asked for a bound code. A code with no challenge was minted for
    // some other sign-in (a page can start one without app_challenge) and must not sign this app
    // in as whoever finished it. Burn it the same way.
    if (parsed.appChallenge === undefined && verifier !== undefined) {
      this.cache.del(cacheKey);
      this.logger.warn('Portal desktop exchange refused an unbound code presented with an app secret');
      throw new BadRequestException('Invalid or expired desktop exchange token');
    }

    if (parsed.appChallenge === undefined) {
      this.logger.info('Portal desktop exchange redeemed a code with no app secret (an app from before app binding)');
    }

    let sessionId = parsed.sessionId;
    if (!this.sessionManager.resolveSessionUserId(sessionId)) {
      if (!parsed.userId) {
        this.cache.del(cacheKey);
        throw new BadRequestException('Invalid or expired desktop exchange token');
      }
      sessionId = await this.sessionManager.createSession(parsed.userId);
    }

    /*
     * ⚠ MARK BEFORE DELETING. The handoff page left open in the browser polls
     * for this marker to stop spinning. Deleting the token first would leave a
     * window in which neither key exists, and a poll landing in it would tell
     * the user the sign-in expired at the exact moment it succeeded.
     */
    this.cache.set(portalDesktopClaimedKey(token), '1', PORTAL_DESKTOP_CLAIMED_TTL_SECONDS);
    this.cache.del(cacheKey);
    this.logger.info('Portal desktop exchange issued a session', { redirectPath: parsed.redirectPath });
    return PortalDesktopExchangeDto.parse(
      { sessionId: this.issueSessionToken(res, sessionId, req), redirectPath: parsed.redirectPath },
      { reportOnly: true },
    );
  }

  /**
   * Phone cloud-connect already signed this person in at Portal. The Hub they
   * then pick is the same account, so the second in-app sheet is not a new
   * login: it is this id_token becoming a Hub session.
   *
   * The token has to be the one `ci-hub` PKCE minted: `ci-hub` is the only
   * audience accepted, and the token's client must be `ci-hub` too. A token
   * addressed to another appliance (`urn:ci:device:<id>` in `aud`) is refused.
   * An unverified email is refused the same way the browser callback refuses it.
   */
  @Post('/portal/mobile-session')
  @ApiResponse({ type: PortalDesktopExchangeDto })
  async establishPortalMobileSession(@Req() req: Request, @Res({ passthrough: true }) res: Response) {
    const bearer = extractBearerToken(typeof req.headers.authorization === 'string' ? req.headers.authorization : undefined);
    const portalBase = (this.config.get('ciCloudUrl') || '').replace(/\/+$/, '');
    const claims =
      bearer && portalBase ? await verifyPortalIdToken(bearer, { publicCiCloudUrl: portalBase, audiences: [HUB_PORTAL_CLIENT_ID] }) : null;
    if (!claims?.email || claims.emailVerified !== true || claims.client !== HUB_PORTAL_CLIENT_ID) {
      throw new UnauthorizedException('Portal sign-in could not be used on this Hub');
    }
    // Only an id_token Portal addressed to this Hub: one another Hub received would otherwise sign the
    // same person in here.
    const mobileDeviceId = await this.readDeviceId();
    const mobileRefusal = applianceAudienceRefusal(claims, mobileDeviceId);
    if (mobileRefusal) {
      this.logger.warn(`Portal mobile session refused: the id_token is ${mobileRefusal} (not addressed to this Hub)`);
      throw new UnauthorizedException('Portal sign-in could not be used on this Hub');
    }

    const operator = await this.authService.admitHubPerson({
      issuer: claims.issuer || portalBase,
      subject: claims.sub,
      email: claims.email,
      emailVerified: true,
    });
    const sessionId = await this.sessionManager.createSession(operator.id);
    this.logger.info('Portal mobile session planted from the cloud-connect id_token', {
      portalEmailHash: hashEmailForLog(claims.email),
      // false: an unstamped token from a Portal older than addressing, taken as before.
      addressed: (claims.audiences ?? []).includes(applianceAudienceFor(mobileDeviceId)),
    });
    return PortalDesktopExchangeDto.parse({ sessionId: this.issueSessionToken(res, sessionId, req), redirectPath: '/home' }, { reportOnly: true });
  }

  /**
   * The answer to a desktop sign-in this Hub can't use. The app gets one sentence for all of them, so the log is the
   * only place that says which check failed.
   */
  private refuseDesktopSession(reason: string): UnauthorizedException {
    this.logger.warn(`Portal desktop session refused: ${reason}`);
    return new UnauthorizedException('Portal sign-in could not be used on this Hub');
  }

  /**
   * The desktop app ran its own sign-in: PKCE S256 with a 127.0.0.1 loopback redirect, against Portal as the
   * public client `ci-hub` (no secret). It sends the access token that came back as a Bearer header, and the
   * id_token from the same exchange in `X-Portal-Id-Token`, so no token goes into a URL.
   *
   * The access token is checked with Portal's userinfo endpoint, the same check the browser callback makes.
   * An access token does not say which Portal client it was issued to, so on its own any Portal client's
   * token was a Hub sign-in: one an app, the extension or Capture holds for the same person. The id_token
   * does say: it must be signed by Portal for the Hub's own client (`ci-hub`), as the mobile route requires,
   * and name the same person userinfo names.
   */
  @Post('/portal/desktop-session')
  @ApiResponse({ type: PortalDesktopExchangeDto })
  async establishPortalDesktopSession(@Req() req: Request, @Res({ passthrough: true }) res: Response) {
    const bearer = extractBearerToken(typeof req.headers.authorization === 'string' ? req.headers.authorization : undefined);
    const portalBase = (this.config.get('ciCloudUrl') || '').replace(/\/+$/, '');
    if (!bearer) {
      // Not from the app, which always sends one, so not worth a log line for anyone who asks.
      throw new UnauthorizedException('Portal sign-in could not be used on this Hub');
    }
    if (!portalBase) {
      throw this.refuseDesktopSession('this Hub has no Portal configured');
    }

    const idTokenHeader = req.headers[PORTAL_ID_TOKEN_HEADER];
    const idToken = typeof idTokenHeader === 'string' ? idTokenHeader.trim() : '';
    if (!idToken) {
      throw this.refuseDesktopSession('no id_token came with it');
    }

    const userinfo = await fetchPortalUserinfo({ publicPortalBaseUrl: portalBase, accessToken: bearer });
    if (!userinfo.ok) {
      const answer = [userinfo.reason, userinfo.status ? `HTTP ${userinfo.status}` : null, userinfo.detail].filter(Boolean).join(', ');
      throw this.refuseDesktopSession(`Portal's userinfo check failed (${answer})`);
    }
    if (!userinfo.subject) {
      throw this.refuseDesktopSession("Portal's userinfo names no subject");
    }

    const idClaims = await verifyPortalIdToken(idToken, { publicCiCloudUrl: portalBase, audiences: [HUB_PORTAL_CLIENT_ID] });
    // Issued to `ci-hub` itself, with a verified address, as the mobile route requires: an id_token that
    // merely lists `ci-hub` among its audiences, and was issued to another client, is not the app's own.
    if (!idClaims) {
      throw this.refuseDesktopSession("the id_token is not one Portal signed for the Hub's client");
    }
    if (idClaims.sub !== userinfo.subject) {
      throw this.refuseDesktopSession('the id_token and userinfo name different people');
    }
    if (idClaims.client !== HUB_PORTAL_CLIENT_ID) {
      throw this.refuseDesktopSession('the id_token was issued to another client');
    }
    if (idClaims.emailVerified !== true) {
      throw this.refuseDesktopSession('the id_token carries an address Portal did not verify');
    }
    // Addressed to this Hub: the desktop app names it as `resource` (`/portal/desktop-config`'s deviceId).
    const desktopDeviceId = await this.readDeviceId();
    const desktopRefusal = applianceAudienceRefusal(idClaims, desktopDeviceId);
    if (desktopRefusal) {
      throw this.refuseDesktopSession(`the id_token is ${desktopRefusal} (not addressed to this Hub)`);
    }

    let operator: Awaited<ReturnType<AuthService['admitHubPerson']>>;
    try {
      operator = await this.authService.admitHubPerson({
        issuer: userinfo.issuer || portalBase,
        subject: userinfo.subject,
        email: userinfo.email,
        emailVerified: true,
      });
    } catch (error) {
      const code = translatableErrorKey(error);
      // Anything without a code is a fault, not a refusal: the exception filter logs it.
      if (code) {
        this.logger.warn(`Portal desktop session refused: ${code}`, { portalEmailHash: hashEmailForLog(userinfo.email) });
      }
      throw error;
    }
    const sessionId = await this.sessionManager.createSession(operator.id);
    this.logger.info("Portal desktop session planted from the app's own sign-in", {
      portalEmailHash: hashEmailForLog(userinfo.email),
      // false: an unstamped token from a Portal older than addressing, taken as before.
      addressed: (idClaims.audiences ?? []).includes(applianceAudienceFor(desktopDeviceId)),
    });
    return PortalDesktopExchangeDto.parse({ sessionId: this.issueSessionToken(res, sessionId, req), redirectPath: '/home' }, { reportOnly: true });
  }

  /**
   * The Portal origin is public, and the desktop app needs it to run its own sign-in against the same Portal
   * the Hub checks tokens with; the device id is what it names as `resource`, so Portal addresses the
   * id_token to this Hub. Unauthenticated, because nothing in it is secret: the device id is in every
   * address Portal registered for this Hub, and naming it addresses a token only for a person who belongs
   * to the organization the Hub is paired with.
   */
  @Get('/portal/desktop-config')
  @ApiResponse({ type: PortalDesktopConfigDto })
  async portalDesktopConfig() {
    const portalUrl = (this.config.get('ciCloudUrl') || '').replace(/\/+$/, '');
    const deviceId = (await this.registrationService.getDeviceId().catch(() => '')) || null;
    return PortalDesktopConfigDto.parse({ portalUrl: portalUrl || null, deviceId }, { reportOnly: true });
  }

  /**
   * Has the desktop app taken this login yet?
   *
   * Read-only, and the one thing it must never do is consume the token — the
   * app has to be able to spend it after the page has asked about it.
   *
   * Unauthenticated on purpose. The caller is the handoff page, which is served
   * before the frontend exists and on Hubs with no frontend bundle at all, and
   * it already holds the token: presenting an unguessable value back to the
   * issuer proves nothing it did not already know. The answer is one bit about
   * a credential the asker has, never anything about the account behind it.
   */
  @Get('/portal/desktop-handoff-status')
  @ApiResponse({ type: PortalDesktopHandoffStatusDto })
  portalDesktopHandoffStatus(@Query('token') token?: string) {
    if (!token) {
      throw new BadRequestException('Missing desktop exchange token');
    }

    const state = resolvePortalDesktopHandoffState({
      claimed: this.cache.get(portalDesktopClaimedKey(token)) !== undefined,
      pending: this.cache.get(portalDesktopPendingKey(token)) !== undefined,
    });

    return PortalDesktopHandoffStatusDto.parse({ state }, { reportOnly: true });
  }

  /**
   * The tab icon for the pages this controller writes itself — the desktop
   * handoff and the edge-SSO cookie notice. Unauthenticated for the same reason
   * as the status poll above: those pages exist before any session does. See
   * hub-favicon.ts for why it is a URL and not a data URI.
   */
  @Get('/favicon.png')
  @ApiExcludeEndpoint()
  favicon(@Res() res: Response) {
    res.set('Cache-Control', 'public, max-age=86400').type('png').send(HUB_FAVICON_PNG);
  }

  @Patch('/username')
  @UseGuards(AuthGuard)
  async changeUsername(@Body() body: ChangeUsernameBody, @Req() req: Request, @Res() res: Response) {
    const userId = req.user?.id;

    if (!userId) {
      throw new TranslatableError('SYSTEM_ERROR_YOU_MUST_BE_LOGGED_IN');
    }

    await this.accountRechecked(userId, req, () => this.authService.changeUsername({ userId, ...body }));

    await this.clearSessionCookie(res, req);
    return res.status(204).send();
  }

  @Patch('/password')
  @UseGuards(AuthGuard)
  async changePassword(@Body() body: ChangePasswordBody, @Req() req: Request, @Res() res: Response) {
    const userId = req.user?.id;

    if (!userId) {
      throw new TranslatableError('SYSTEM_ERROR_YOU_MUST_BE_LOGGED_IN');
    }

    await this.accountRechecked(userId, req, () => this.authService.changePassword({ userId, ...body }));

    await this.clearSessionCookie(res, req);
    return res.status(204).send();
  }

  @Patch('/totp/get-uri')
  @UseGuards(AuthGuard)
  @ApiResponse({ type: GetTotpUriDto })
  async getTotpUri(@Body() body: GetTotpUriBody, @Req() req: Request) {
    const userId = req.user?.id;

    if (!userId) {
      throw new TranslatableError('SYSTEM_ERROR_YOU_MUST_BE_LOGGED_IN');
    }

    const res = await this.accountRechecked(userId, req, () => this.authService.getTotpUri({ userId, ...body }));
    return GetTotpUriDto.parse(res, { reportOnly: true });
  }

  @Patch('/totp/setup')
  @UseGuards(AuthGuard)
  async setupTotp(@Body() body: SetupTotpBody, @Req() req: Request) {
    const userId = req.user?.id;

    if (!userId) {
      throw new TranslatableError('SYSTEM_ERROR_YOU_MUST_BE_LOGGED_IN');
    }

    await this.accountRechecked(userId, req, () => this.authService.setupTotp({ userId, totpCode: body.code }));
  }

  @Patch('/totp/disable')
  @UseGuards(AuthGuard)
  async disableTotp(@Body() body: DisableTotpBody, @Req() req: Request) {
    const userId = req.user?.id;

    if (!userId) {
      throw new TranslatableError('SYSTEM_ERROR_YOU_MUST_BE_LOGGED_IN');
    }

    await this.accountRechecked(userId, req, () => this.authService.disableTotp({ userId, ...body }));
  }

  /**
   * The request-file password reset: whoever can write `state/password-change-request` opens a
   * 15-minute window in which this route sets the first operator's password.
   *
   * ⚠ THE WINDOW MUST NOT BE OPEN TO THE NETWORK. These routes used to carry no guard at all, so
   * anyone who could reach the Hub during the window could choose the new password before the
   * person who asked for the reset. They now admit only the CLI and the host-local key, the two
   * callers that are on the box.
   */
  private requireOnTheBox(req: Request) {
    if (req.hubPrincipal !== 'cli' && req.hubPrincipal !== 'host-local') {
      throw new TranslatableError('SYSTEM_ERROR_YOU_MUST_BE_LOGGED_IN', {}, HttpStatus.FORBIDDEN);
    }
  }

  @Post('/reset-password')
  @UseGuards(AuthGuard)
  @ApiResponse({ type: ResetPasswordDto })
  async resetPassword(@Body() body: ResetPasswordBody, @Req() req: Request) {
    this.requireOnTheBox(req);
    const { email } = await this.authService.changeOperatorPassword(body);

    return ResetPasswordDto.parse({ success: true, email }, { reportOnly: true });
  }

  @Delete('/reset-password')
  @UseGuards(AuthGuard)
  async cancelResetPassword(@Req() req: Request) {
    this.requireOnTheBox(req);
    await this.authService.cancelPasswordChangeRequest();
  }

  @Get('/reset-password')
  @UseGuards(AuthGuard)
  @ApiResponse({ type: CheckResetPasswordRequestDto })
  async checkResetPasswordRequest(@Req() req: Request) {
    this.requireOnTheBox(req);
    const isPending = await this.authService.checkPasswordChangeRequest();

    return CheckResetPasswordRequestDto.parse({ isRequestPending: isPending }, { reportOnly: true });
  }

  @Post('/password-reset/request')
  @ApiResponse({ type: PasswordResetRequestDto })
  async requestPasswordReset(@Body() body: PasswordResetRequestBody, @Req() req: Request) {
    this.rateLimiter.admitRequest('passwordResetRequest', req);

    const { domain, localDomain } = this.config.getConfig();
    const hubOrigin = resolveTrustedReturnOrigin(req, { domain, localDomain });

    let deviceId = body.deviceId;
    if (!deviceId) {
      try {
        deviceId = (await this.registrationService.getDeviceId()) || undefined;
      } catch {
        deviceId = undefined;
      }
    }

    await this.authService.requestPasswordReset({
      email: body.email,
      returnOrigin: hubOrigin,
      deviceId,
      ipAddress: req.ip,
    });

    return PasswordResetRequestDto.parse(
      { success: true, message: 'If this email is registered, you will receive reset instructions shortly.' },
      { reportOnly: true },
    );
  }

  @Get('/password-reset/verify/:token')
  @ApiResponse({ type: PasswordResetVerifyResponseDto })
  async verifyPasswordResetToken(@Req() req: Request) {
    const token = String(req.params.token ?? '');
    const result = await this.rateLimited('passwordResetVerify', req, () => this.authService.verifyPasswordResetToken(token));
    return PasswordResetVerifyResponseDto.parse(result, { reportOnly: true });
  }

  @Post('/password-reset/complete')
  @ApiResponse({ type: PasswordResetCompleteDto })
  async completePasswordReset(@Body() body: PasswordResetCompleteBody, @Req() req: Request) {
    await this.rateLimited('passwordResetVerify', req, () =>
      this.authService.completePasswordReset({ token: body.token, newPassword: body.newPassword, ipAddress: req.ip }),
    );

    return PasswordResetCompleteDto.parse(
      { success: true, message: 'Password updated. You can now log in with your new password.' },
      { reportOnly: true },
    );
  }

  /**
   * Remove every edge-SSO ticket after its consume hop so credentials do not remain in logs, the address bar, or a remint target.
   * Preserve all other query segments byte-for-byte because URLSearchParams re-encoding can corrupt signed or strictly parsed requests.
   */
  private parseForwardedUri(uri: string): { ticket: string | null; cleanUri: string } {
    const queryStart = uri.indexOf('?');
    if (queryStart === -1 || !uri.includes(`${EDGE_SSO_TICKET_PARAM}=`)) {
      return { ticket: null, cleanUri: uri || '/' };
    }

    // Split manually so non-ticket segments retain their original encoding.
    const path = uri.slice(0, queryStart) || '/';
    const segments = uri.slice(queryStart + 1).split('&');
    const kept: string[] = [];
    let ticket: string | null = null;

    for (const segment of segments) {
      const eq = segment.indexOf('=');
      // Exact name matching prevents lookalike parameters from causing a self-redirect.
      if (eq !== -1 && segment.slice(0, eq) === EDGE_SSO_TICKET_PARAM) {
        // Drop duplicates because a stale first ticket would shadow every newly appended ticket.
        // Only the first value is consumed.
        if (ticket === null) {
          const raw = segment.slice(eq + 1);
          try {
            ticket = decodeURIComponent(raw);
          } catch {
            // Preserve malformed input so lookup misses instead of throwing from forward auth.
            ticket = raw;
          }
        }
        continue;
      }
      kept.push(segment);
    }

    if (ticket === null) {
      return { ticket: null, cleanUri: uri };
    }
    return { ticket: ticket || null, cleanUri: kept.length ? `${path}?${kept.join('&')}` : path };
  }

  /**
   * The tunnel rewrites remote and LAN hosts identically, so `cf-ray` is the signal that distinguishes them.
   * Both halves of edge SSO must use the same classification.
   */
  private viaCloudflareTunnel(req: Request): boolean {
    return Boolean(req.headers['cf-ray']);
  }

  /**
   * Traefik resolves relative forward-auth locations against the auth server, so redirects must be absolute and use a browser-reachable host.
   * A tunnel caller needs its mapped public host; when none is known, staying put is safer than redirecting to an internal address.
   * Pinning one leading slash prevents a client path from becoming a protocol-relative redirect.
   */
  private async buildReturnUrl(input: {
    forwardedHost: string;
    rawHost: string;
    proto: string;
    viaTunnel: boolean;
    path: string;
  }): Promise<string | null> {
    const safePath = `/${input.path.replace(/^[/\\]+/, '')}`;

    if (input.viaTunnel) {
      const publicHost = await this.forwardAuthSecrets.resolvePublicHostForHost(input.forwardedHost);
      return publicHost ? `https://${publicHost}${safePath}` : null;
    }

    return input.rawHost ? `${input.proto}://${input.rawHost}${safePath}` : null;
  }

  /**
   * The resolver host map provides an exact allowlist of installed app routers, including unregistered LAN appliances.
   * HTTP is limited to this appliance's local domain so public siblings cannot be downgraded.
   * Loopback is rejected because local open bypasses ticket SSO under ADR 001 and ADR 002.
   * The app the host resolves to is returned with it: that app is all the consumed ticket will authenticate to.
   */
  private async validateEdgeSsoTarget(redirect: string | undefined): Promise<{ url: URL; appUrn: AppUrn } | null> {
    // Repeated query keys arrive as arrays, which URL would stringify into a corrupted allowed target.
    if (typeof redirect !== 'string' || !redirect) {
      return null;
    }
    let url: URL;
    try {
      url = new URL(redirect);
    } catch {
      return null;
    }
    if (url.protocol !== 'https:' && url.protocol !== 'http:') {
      return null;
    }
    // ADR 002: ticket SSO is for hostname-routed siblings (public / LAN Traefik), never loopback.
    const host = url.hostname.toLowerCase();
    if (host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]') {
      return null;
    }
    if (url.protocol === 'http:') {
      const localDomain = this.localDomainRoot();
      if (!localDomain || localDomain === 'example.com' || !url.hostname.endsWith(`.${localDomain.toLowerCase()}`)) {
        return null;
      }
    }
    const appUrn = await this.forwardAuthSecrets.resolveAppUrnForHost(url.hostname);
    return appUrn ? { url, appUrn } : null;
  }

  /**
   * Whether a Portal Bearer token's subject may authenticate to THIS Hub's apps (CI-Hub#1333).
   * `AuthService.resolvePairedOrgMembership` is the same appliance-binding check the cookie/SSO
   * login path uses (`admitHubPerson`); this wraps it in a short-lived cache because — unlike a
   * one-time login — the Traefik forward-auth path runs on every machine-client app request, and
   * a Portal round trip per request is both slow and needless traffic to Portal.
   *
   * Three things this must get right, none of which a plain "call it and cache the boolean" does:
   *
   * 1. It fails closed. A missing subject, a refusal, or a lookup that could not be made at all is
   *    "not authorized" — never "let it through because we could not tell."
   * 2. It does not REMEMBER "could not tell". A device-registration read blip or a Portal 5xx would
   *    otherwise be written down as a refusal and lock every machine client out for the full TTL,
   *    turning a one-second wobble into a one-minute outage. Same policy as
   *    `ForwardAuthSecretResolver`: "Do not cache read failures so the next request can recover."
   * 3. It coalesces. The cache only helps AFTER the first answer comes back, so a cold-start burst
   *    from one client would otherwise fan out into one Portal round trip per in-flight request —
   *    exactly the traffic the cache exists to prevent.
   */
  private async isBearerSubjectAuthorizedForThisHub(subject: string, targetHost: string): Promise<boolean> {
    const trimmed = subject?.trim();
    if (!trimmed) {
      return false;
    }

    const remembered = this.bearerOrgMembership.get(trimmed);
    if (remembered !== undefined) {
      return remembered;
    }

    let membership: PairedOrgMembership;
    try {
      membership = await this.bearerOrgMembership.coalesce(trimmed, () => this.authService.resolvePairedOrgMembership(trimmed));
    } catch (error) {
      this.logger.warn(`Traefik forward auth could not resolve Portal org membership: ${error instanceof Error ? error.message : String(error)}`, {
        targetHost,
      });
      return false;
    }

    if (membership === 'unknown') {
      // Deny, but deliberately do not remember it — see (2) above.
      this.logger.warn("Traefik forward auth rejected Portal Bearer token: could not confirm this Hub's paired organization", { targetHost });
      return false;
    }

    const allowed = membership === 'member';
    if (!allowed) {
      // Logged here rather than at the 403 so a client retrying in a loop writes one line per TTL
      // window instead of one per request: the same warning-flood guard the unauthenticated branch
      // of `traefik` already applies to itself.
      this.logger.warn("Traefik forward auth rejected Portal Bearer token: subject is not a member of this Hub's paired organization", {
        subject: trimmed,
        targetHost,
      });
    }
    this.bearerOrgMembership.set(trimmed, allowed);
    return allowed;
  }

  /**
   * This Hub's appliance id, or '' when it cannot be read. An empty id matches no audience, so a token
   * that names an appliance is refused rather than the request failing with a 500.
   */
  private async readDeviceId(): Promise<string> {
    return (await Promise.resolve(this.registrationService.getDeviceId()).catch(() => '')) ?? '';
  }

  /**
   * Whether a Portal id_token is addressed to an appliance other than this Hub.
   *
   * Portal addresses a token by putting `urn:ci:device:<id>` in `aud`. This Hub's device id is the
   * appliance id Portal and Memory use (`HUB_DEVICE_ID`), and it is read only when the token names
   * an appliance. A Hub that cannot read its own device id cannot show the token is its own, so the
   * token counts as another appliance's.
   */
  private async portalTokenNamesAnotherAppliance(claims: PortalIdTokenClaims): Promise<boolean> {
    if (applianceAudiencesOf(claims).length === 0) {
      return false;
    }
    return applianceAudienceRefusal(claims, await this.readDeviceId()) === 'addressed-elsewhere';
  }

  /**
   * The user an app-session cookie authenticates on this forwarded host, or undefined.
   *
   * ⚠ BOUND TO THE APP, NOT THE HOSTNAME. An app answers on several names — platform hostname, LAN
   * origin, custom domain — that all resolve to its one URN, so each of them accepts its session,
   * while a session minted for one app is refused on every other app's host.
   */
  private async resolveAppSessionUser(req: Request, forwardedHost: string): Promise<UserDto | undefined> {
    const appSessionId = req.cookies?.[APP_SESSION_COOKIE_NAME];
    if (typeof appSessionId !== 'string' || !appSessionId || !forwardedHost) {
      return undefined;
    }

    const appSession = this.sessionManager.resolveAppSession(appSessionId);
    if (!appSession) {
      return undefined;
    }

    const hostAppUrn = await this.forwardAuthSecrets.resolveAppUrnForHost(forwardedHost);
    if (!hostAppUrn || hostAppUrn !== appSession.appUrn) {
      this.logger.debug('Traefik forward auth ignored an app session minted for another app', {
        host: forwardedHost,
        targetApp: hostAppUrn,
        sessionApp: appSession.appUrn,
      });
      return undefined;
    }

    return this.loadAppSessionUser(appSession.userId);
  }

  /**
   * Loaded by `loadSessionUser` and admitted by `refuseRevokedSessionUser`, the rules `AuthMiddleware`
   * applies to a Hub session's user. Forward auth runs for every request an app serves, so neither a
   * row read per request nor a 500 per blip is acceptable here.
   *
   * ⚠ THE ROW REFUSES AN APP SESSION TOO. `revokeOperator` destroys the parent Hub session and
   * `resolveAppSession` refuses an app session whose parent is gone, so a removed operator's app tab
   * is normally signed out before this reads their row. When it is not — the row flipped without
   * `revokeOperator`, or this read landed between the update and the sweep — a `revoked` row still
   * authenticates nothing here: the request goes on as unauthenticated, to the login that
   * `admitHubPerson` refuses, and their sessions are swept on the way.
   */
  private async loadAppSessionUser(userId: number): Promise<UserDto | undefined> {
    let user: UserDto | undefined;
    try {
      user = await loadSessionUser(this.sessionUserCache, this.userRepository, userId);
    } catch (error) {
      if (error instanceof ServiceUnavailableException) {
        throw error;
      }
      // Same as a Hub session whose row cannot be read: carry on without a user.
      return undefined;
    }
    return (await refuseRevokedSessionUser(user, this.sessionManager, this.sessionUserCache, userId)) ? undefined : user;
  }

  /**
   * Whether the forwarded host belongs to the official Companion Memory install
   * — the one app that authenticates its own API keys and public paths. Keyed on
   * install provenance (`isMemoryProviderApp`), so a third-party app named
   * `ci-memory` from another store does not qualify. Unknown host → false.
   */
  private async isMemoryProviderHost(forwardedHost: string): Promise<boolean> {
    if (!forwardedHost) {
      return false;
    }
    const appUrn = await this.forwardAuthSecrets.resolveAppUrnForHost(forwardedHost);
    return appUrn != null && isMemoryProviderApp({ urn: appUrn });
  }

  /**
   * Whether the forwarded host belongs to this Hub's own Companion Scan app, the Scan server a
   * person's headset and phone apps sign in to. Keyed on install provenance as
   * {@link isMemoryProviderHost} is (`isCompanionScanApp`), so a third-party app named
   * `ci-web-xr-scan` from another store does not qualify. Unknown host → false.
   */
  private async isCompanionScanHost(forwardedHost: string): Promise<boolean> {
    if (!forwardedHost) {
      return false;
    }
    const appUrn = await this.forwardAuthSecrets.resolveAppUrnForHost(forwardedHost);
    return appUrn != null && isCompanionScanApp({ urn: appUrn });
  }

  /** Fresh Portal and Hub owner decisions; neither the org cache nor the subject cache is sufficient. */
  private async isOfficialGlassesBridgeOwner(subject: string, portalBase: string): Promise<boolean> {
    try {
      const detail = await this.authService.resolvePairedOrgMembershipDetail(subject);
      if (detail.membership !== 'member' || detail.role !== 'owner') return false;
      const owners = (await this.userRepository.getOperators()).filter(
        (operator) => operator.accessStatus === 'active' && operator.orgRole === 'owner',
      );
      if (owners.length !== 1 || !owners[0]) return false;
      const links = await this.federatedIdentities.findByUserId(owners[0].id);
      const base = portalBase.replace(/\/+$/, '');
      return links.some((link) => link.subject === subject && (link.issuer === base || link.issuer === `${base}/api/auth`));
    } catch (error) {
      this.logger.warn(`Bridge owner check failed: ${error instanceof Error ? error.message : String(error)}`);
      return false;
    }
  }

  /**
   * A device grant's Portal token at the edge: Companion Compass, Scan or Avatar on a headset or a
   * phone, or Atlas's separately approved history reader, for the Memory the person picked on the
   * Portal's `/device` page. Portal addresses that token to the Hub the Memory runs on, and Memory
   * confines it to reading history. Its audiences are the device apps
   * ({@link DEVICE_APP_BEARER_AUDIENCES}), not the default list, so until this the edge refused it and
   * a headset that signed in could still read nothing from a Memory behind a Hub.
   *
   * Two apps on this Hub take it, and each its own clients:
   *
   * - This Hub's own Memory (install provenance, as for Memory's API keys): the token of any device app
   *   but Companion Scan's, which is 403 there. Portal keeps Scan's token on Ed25519 because Scan's server
   *   checks it, so at Memory a forged one would read the person's history
   *   (docs/adr/004-post-quantum-login-tokens.md, decision 4). No Scan app sends its token to a Memory.
   * - This Hub's own Companion Scan (`ci-web-xr-scan`, install provenance too): ONLY a token issued to
   *   Scan's client, `companion-unity-scan` (`azp`). Compass's and Avatar's tokens are for Memory; at
   *   Scan they are 403. Scan's server checks the token itself (signature, issuer, `aud`, `azp`, a
   *   verified email on its allowlist); the Hub only lets it through.
   * - Every other app, however it is named or installed: 403.
   *
   * For both:
   *
   * - Only addressed to THIS Hub (`urn:ci:device:<this Hub's id>` in `aud`), never unaddressed: 401.
   * - Only for a member of this Hub's paired organization, as for every Portal Bearer here: 403.
   * - Passed with NO identity headers. The app checks the token on the request itself (Memory holds
   *   it to the `history` scope); signing it in here as the person would hand the app their full
   *   authority, and Traefik strips any identity header the caller sent.
   *
   * Returns the status to answer, or `not-device-app` when the token is not a valid device app token,
   * which the caller refuses as before.
   */
  private async admitDeviceAppBearer(bearer: string, portalBase: string, forwardedHost: string): Promise<200 | 401 | 403 | 'not-device-app'> {
    if (!portalBase) {
      return 'not-device-app';
    }
    const claims = await verifyPortalIdToken(bearer, { publicCiCloudUrl: portalBase, audiences: [...DEVICE_APP_BEARER_AUDIENCES] });
    if (!claims) {
      return 'not-device-app';
    }
    // A mixed signed token must not escape Even's Memory-only capture restriction just because
    // the general verifier did not accept its device audience and retried here.
    if (
      claims.clientId === 'ci-even' ||
      claims.client === 'ci-even' ||
      claims.authorizedParty === 'ci-even' ||
      claims.audiences?.includes('ci-even')
    ) {
      return 403;
    }
    const forMemory = await this.isMemoryProviderHost(forwardedHost);
    const forScan = !forMemory && (await this.isCompanionScanHost(forwardedHost));
    if (!forMemory && !forScan) {
      this.logger.debug(`Traefik forward auth refused a device app token for ${forwardedHost}: it is only for this Hub's Memory and Companion Scan`);
      return 403;
    }
    if (!isAddressedToAppliance(claims, await this.registrationService.getDeviceId())) {
      this.logger.debug('Traefik forward auth refused a device app token not addressed to this Hub');
      return 401;
    }
    if (forMemory && (claims.client === COMPANION_SCAN_DEVICE_CLIENT || isIssuedToClient(claims, COMPANION_SCAN_DEVICE_CLIENT))) {
      this.logger.debug(`Traefik forward auth refused a Companion Scan token for ${forwardedHost}: Memory takes none`);
      return 403;
    }
    if (forScan && !isIssuedToClient(claims, COMPANION_SCAN_DEVICE_CLIENT)) {
      this.logger.debug(
        `Traefik forward auth refused a device app token for ${forwardedHost}: Companion Scan takes only tokens issued to ${COMPANION_SCAN_DEVICE_CLIENT}`,
      );
      return 403;
    }
    // The refusal itself is logged inside the helper, once per verdict.
    if (!(await this.isBearerSubjectAuthorizedForThisHub(claims.sub, forwardedHost))) {
      return 403;
    }
    if (!(await this.maySubjectOpen(claims.sub, await this.forwardAuthSecrets.resolveAppUrnForHost(forwardedHost)))) {
      return 403;
    }
    this.logger.debug(`Device app token passed to ${forScan ? 'Companion Scan' : 'Memory'}, which checks it itself`, { targetHost: forwardedHost });
    return 200;
  }

  /**
   * Whether the person behind a Portal token may open the app: their own `view` grant, asked by subject
   * because they may have no account on this Hub. A host that matches no app names nothing to ask about.
   */
  private async maySubjectOpen(subject: string, appUrn: AppUrn | null): Promise<boolean> {
    return !appUrn || this.appViewGate.mayOpen({ subject: subject.trim() }, appUrn);
  }

  /**
   * Answer a signed-in person who has no `view` grant for this app. Never a redirect: signing in again
   * changes nothing, so it would loop. Someone opening the app gets a page that says so, anything else the
   * bare status. The paths Memory serves to anyone stay open to them too, without their identity.
   */
  private async refuseAppView(req: Request, res: Response, appUrn: AppUrn, cleanUri: string) {
    if (isMemoryProviderApp({ urn: appUrn }) && isForwardAuthAppPublicPath(cleanUri)) {
      return res.status(200).send();
    }
    if (!String(req.headers.accept ?? '').includes('text/html')) {
      return res.status(403).send();
    }
    const page = await this.appPages.describeNoAccess(appUrn);
    return res.status(403).set(appStartingPageHeaders(page)).type('html').send(renderAppStartingPage(page));
  }

  /** See {@link SERVICE_WORKER_RESET_SCRIPT}. Public: Traefik asks for it after the sign-in refused a request. */
  @ApiExcludeEndpoint()
  @Get('/service-worker-reset.js')
  serviceWorkerReset(@Res() res: Response) {
    res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    return res.status(200).send(SERVICE_WORKER_RESET_SCRIPT);
  }

  @Get('/traefik')
  async traefik(@Req() req: Request, @Res() res: Response, trustedBridgeRoute = false) {
    const forwardedHost = normalizeForwardedHost(req.headers['x-forwarded-host']);
    const rawHost = rawForwardedHost(req.headers['x-forwarded-host']);
    // Do not comma-split the URI because commas are valid in paths and queries.
    const uri = (req.headers['x-forwarded-uri'] as string | undefined) || '/';
    // Use only the first protocol because repeated headers arrive comma-joined and are not a valid URL scheme.
    const proto = (req.headers['x-forwarded-proto'] as string | undefined)?.split(',')[0]?.trim() || 'http';
    const viaTunnel = this.viaCloudflareTunnel(req);
    const { ticket, cleanUri } = this.parseForwardedUri(uri);

    // An app session planted by edge SSO stands in for `req.user` from here on, ahead of the public
    // paths and the Bearer check just as the Hub session it replaces was: Memory's
    // `/api/authenticate/hub-bridge` is a public path, and it needs the signed identity.
    const knownAppUrn = forwardedHost ? await this.forwardAuthSecrets.resolveAppUrnForHost(forwardedHost) : null;
    const bridgeUrn = createAppUrn('ci-glasses-bridge', 'ci-marketplace');
    if (trustedBridgeRoute && !forwardedHost) return res.status(401).send();
    // The dedicated Traefik middleware names this route even if the host map missed a rebuild.
    // A known different app on that host is a conflicting route and must never be authorized here.
    if (trustedBridgeRoute && knownAppUrn && knownAppUrn !== bridgeUrn) return res.status(403).send();
    const bridgeHost = trustedBridgeRoute || knownAppUrn === bridgeUrn;
    // A Hub cookie must not bypass the bridge's per-request Portal owner check.
    const forwardAuthUser = bridgeHost ? undefined : (req.user ?? (await this.resolveAppSessionUser(req, forwardedHost)));

    // Phone Memory returns to a cookie-less webview, so its API authentication must reach the app.
    // Browser HTML remains on cookie or edge SSO. Memory ONLY: for any other app behind edge auth
    // the same request falls through to the Bearer / session checks below and is refused like
    // any other anonymous one. The one other pass is a CORS preflight to Companion Scan (below).
    // Resolved from the forwarded host, which Traefik sets from the router that matched — not
    // from anything the client sent.
    const apiKey = requestApiKey(req);
    const selfAuthenticating = !forwardAuthUser && (isForwardAuthAppPublicPath(cleanUri) || isCorsPreflight(req));
    // A dedicated bridge route never inherits Memory's public/API-key exemptions. Its marker is
    // authoritative even if a later host-map rebuild would name a different app on this host.
    if (!forwardAuthUser && isCorsPreflight(req) && bridgeHost) {
      return res.status(200).send();
    }
    if (!bridgeHost && !forwardAuthUser && (selfAuthenticating || apiKey)) {
      if (await this.isMemoryProviderHost(forwardedHost)) {
        if (selfAuthenticating || !apiKey) {
          return res.status(200).send();
        }
        // Memory decides whether its key is real; the edge asks before letting the request in, so
        // a made-up key stops here. `unknown` (Memory unreachable, or too old to have the check)
        // passes as before: Memory still checks the key on the request itself.
        if ((await this.memoryApiKeys.check(apiKey)) === 'invalid') {
          this.logger.debug(`Traefik forward auth refused an API key Memory does not accept for ${forwardedHost} ${cleanUri}`);
          return res.status(401).send();
        }
        return res.status(200).send();
      }
      // Companion Scan, for a CORS preflight and nothing else. The phone shells (Capacitor, Tauri) call
      // Scan from a webview with the person's token in `Authorization`, so the browser preflights each
      // request, and a preflight carries no token. Sent to the login, the webview refuses the real
      // request. Scan's own CORS policy answers it and returns no data; the request that follows is
      // checked below like any other.
      if (isCorsPreflight(req) && (await this.isCompanionScanHost(forwardedHost))) {
        return res.status(200).send();
      }
      this.logger.debug(`Traefik forward auth: Memory-only exemption refused for ${forwardedHost || '(no host)'} ${cleanUri}`);
    }

    // Without a forwarded host there is no target app to sign for (`resolveForHost` returns no
    // keys) and no valid return route to build either. One guard for every branch below rather
    // than one per branch: the Bearer path and the cookie path BOTH answer with identity headers.
    if (!forwardedHost) {
      this.logger.debug('Traefik forward auth rejected a request with no forwarded host');
      return res.status(401).send();
    }

    // Machine clients use Portal bearer tokens, so valid tokens bypass browser SSO.
    // Invalid tokens return 401 instead of login HTML.
    if (!forwardAuthUser) {
      const bearer = extractBearerToken(typeof req.headers.authorization === 'string' ? req.headers.authorization : undefined);
      if (bearer) {
        const portalBase = (this.config.get('ciCloudUrl') || '').replace(/\/+$/, '');
        const claims = await verifyPortalIdToken(
          bearer,
          bridgeHost ? { publicCiCloudUrl: portalBase, issuer: portalBase, audiences: ['ci-even'] } : { publicCiCloudUrl: portalBase },
        );
        const deviceGrant =
          claims && DEVICE_APP_BEARER_AUDIENCES.some((client) => claims.authorizedParty === client || claims.audiences?.includes(client));
        const evenClient =
          claims &&
          (claims.clientId === 'ci-even' ||
            claims.client === 'ci-even' ||
            claims.authorizedParty === 'ci-even' ||
            claims.audiences?.includes('ci-even'));
        if (!claims || (deviceGrant && !evenClient)) {
          // A bridge request cannot become a Memory/Scan device request on a second host-map read.
          if (bridgeHost) return res.status(claims ? 403 : 401).send();
          // Device grants, including Atlas history, always use the narrow Memory/Scan route.
          // This also catches a signed token with an extra default audience or device-client
          // azp, so a future Portal audience setting cannot give it Hub identity headers.
          const deviceAppVerdict = await this.admitDeviceAppBearer(bearer, portalBase, forwardedHost);
          if (deviceAppVerdict !== 'not-device-app') {
            return res.status(deviceAppVerdict).send();
          }
          this.logger.debug('Traefik forward auth rejected Portal Bearer token');
          return res.status(401).send();
        }
        // The Even access token is also an accepted Portal audience, but it only authorizes the
        // official bridge above or capture at this Hub's official Memory. In particular, paired
        // organization membership alone must not turn it into signed Hub identity for another app.
        // Reverify against the exact Portal origin/audience before the Memory handoff: the general
        // verifier can be configured with additional issuers/audiences, and Memory checks the
        // capture scope on the original bearer itself. A Hub cookie remains independent browser
        // authentication; this branch handles requests authenticated by their bearer.
        if (!bridgeHost && evenClient) {
          if (!knownAppUrn || !isMemoryProviderApp({ urn: knownAppUrn })) {
            return res.status(403).send();
          }
          const evenClaims = await verifyPortalIdToken(bearer, { publicCiCloudUrl: portalBase, issuer: portalBase, audiences: ['ci-even'] });
          if (!evenClaims) return res.status(403).send();
          if (
            evenClaims.audiences?.length !== 1 ||
            evenClaims.audiences[0] !== 'ci-even' ||
            evenClaims.client !== 'ci-even' ||
            (evenClaims.clientId != null && evenClaims.clientId !== 'ci-even') ||
            (evenClaims.authorizedParty != null && evenClaims.authorizedParty !== 'ci-even') ||
            typeof evenClaims.expiresAt !== 'number' ||
            evenClaims.expiresAt <= Date.now() / 1000
          ) {
            return res.status(403).send();
          }
          if (!(await this.isBearerSubjectAuthorizedForThisHub(evenClaims.sub, forwardedHost))) {
            return res.status(403).send();
          }
          if (!(await this.maySubjectOpen(evenClaims.sub, knownAppUrn))) {
            return res.status(403).send();
          }
          // Memory verifies the bearer and grants capture scope. Never sign Hub identity headers.
          return res.status(200).send();
        }
        // Unaddressed ci-hub and ci-server tokens are the id_tokens an appliance receives when a
        // person signs in to it, so any appliance holds one. This is the rule Companion-Memory's
        // PortalTokenService.authorityFor applies. Other capture clients' tokens (ci-applet and
        // ci-browser-extension) are unaddressed by design. A token with no ci_appliance_binding
        // stamp comes from a Portal that predates addressing, and passes too.
        const unaddressedApplianceSignIn =
          claims.applianceBinding != null &&
          applianceAudiencesOf(claims).length === 0 &&
          (!claims.client || claims.client === HUB_PORTAL_CLIENT_ID || claims.client === 'ci-server');
        if (unaddressedApplianceSignIn || (await this.portalTokenNamesAnotherAppliance(claims))) {
          this.logger.debug('Traefik forward auth refused a Portal Bearer token that is not addressed to this Hub', {
            client: claims.client ?? null,
          });
          return res.status(401).send();
        }
        // A verified id_token proves who the caller is to Portal, not that they may act on THIS
        // Hub: the audience list, issuer and signature are identical for every Hub in the fleet
        // (CI-Hub#1333). Bind it to the appliance the same way the cookie/SSO login path does
        // (admitHubPerson -> resolvePairedOrgMembership) before issuing any forward-auth header.
        // The rejection itself is logged inside the helper, once per verdict rather than per request.
        // Bridge calls are owner-only. Check Portal WhoIs on every request, without the normal
        // membership cache, so a demotion, unpair or Portal outage closes this route immediately.
        if (
          bridgeHost &&
          (claims.client !== 'ci-even' ||
            claims.clientId !== 'ci-even' ||
            (claims.authorizedParty != null && claims.authorizedParty !== 'ci-even') ||
            claims.audiences?.length !== 1 ||
            claims.audiences[0] !== 'ci-even' ||
            typeof claims.expiresAt !== 'number' ||
            claims.expiresAt <= Date.now() / 1000)
        ) {
          return res.status(403).send();
        }
        const isMember = bridgeHost
          ? await this.isOfficialGlassesBridgeOwner(claims.sub, portalBase)
          : await this.isBearerSubjectAuthorizedForThisHub(claims.sub, forwardedHost);
        if (!isMember) {
          return res.status(403).send();
        }
        // Agent Hub verifies this bearer itself. A cold host-map miss must not cause the
        // forward-auth resolver to sign bridge identity with the Hub-wide fallback secret.
        if (bridgeHost) return res.status(200).send();
        if (!(await this.maySubjectOpen(claims.sub, knownAppUrn))) {
          return res.status(403).send();
        }
        // The Hub person this subject is, when there is one: their username and stable id, so a
        // machine client arrives at every app as the same person its owner's browser does. A
        // Portal email change reaches the Hub username only at a sign-in, so the claims can differ from it.
        const person = await this.forwardAuthIdentities.personForPortalSubject(portalBase.trim(), claims.sub.trim());
        // With no bound person the claims name the caller, so an address its holder has not proved
        // would be signed as X-CI-Hub-User. Refused here as portal-sso.ts, the mobile session and
        // ensureFederatedUser refuse it. A token with no email is named by its opaque `sub`, which
        // cannot match a Hub username, so it passes.
        if (!person && claims.email && claims.emailVerified !== true) {
          this.logger.debug('Traefik forward auth refused a Portal Bearer with an unverified email and no bound Hub person');
          return res.status(403).send();
        }
        const username = person?.username ?? portalClaimsIdentity(claims);
        const resolved = await this.forwardAuthSecrets.resolveForHost(forwardedHost);
        this.logger.debug('Portal Bearer accepted for Traefik forward auth', {
          username,
          hubPerson: Boolean(person),
          secretSource: resolved.source,
          targetApp: resolved.appUrn,
        });
        // Someone with no account on this Hub is a member of its organization, whatever else they are there.
        const role = resolved.assertion ? (person ? await this.forwardAuthIdentities.hubRoleFor(person.userId) : 'member') : null;
        const signed = buildForwardAuthIdentityHeaders(resolved, username, Date.now(), person?.stableId, undefined, role);
        for (const [header, value] of Object.entries(signed)) {
          res.setHeader(header, value);
        }
        return res.status(200).send();
      }
      if (bridgeHost) return res.status(401).send();
    }

    if (forwardAuthUser) {
      // A ticket on an authenticated request was bypassed by a domain or app-session cookie, so burn it and remove it from the URL.
      // Leaving it valid would preserve a replayable session-planting credential.
      if (ticket) {
        // Check before deleting so junk parameters cannot force synchronous store writes on every app request.
        const lingeringKey = `${EDGE_SSO_CACHE_PREFIX}${ticket}`;
        if (this.cache.get(lingeringKey)) {
          this.cache.del(lingeringKey);
        }
        // Use an absolute, trusted return URL because Traefik rewrites relative locations against the auth server.
        // If no browser-reachable address is known, keep the working page after burning the ticket.
        const returnUrl = await this.buildReturnUrl({ forwardedHost, rawHost, proto, viaTunnel, path: cleanUri });
        if (returnUrl) {
          return res.status(302).redirect(returnUrl);
        }
      }

      // The CLI, the host-local key and the Portal push act for the Hub itself, not for a person with grants.
      if (knownAppUrn && !isGrantExemptPrincipal(req) && !(await this.appViewGate.mayOpen({ userId: forwardAuthUser.id }, knownAppUrn))) {
        return this.refuseAppView(req, res, knownAppUrn, cleanUri);
      }

      // Per-app signing prevents one container from forging identity headers accepted by a sibling (CI-Engineering#74).
      // An app with no key of its own, or a host that matches no app, gets the username unsigned.
      const resolved = await this.forwardAuthSecrets.resolveForHost(forwardedHost);
      this.logger.debug('User authenticated for Traefik forward auth', {
        username: forwardAuthUser.username,
        secretSource: resolved.source,
        targetApp: resolved.appUrn,
      });
      // The username can change at any time; the stable id beside it cannot (ForwardAuthIdentityResolver).
      const stableId = await this.forwardAuthIdentities.stableIdFor(forwardAuthUser.id);
      const role = resolved.assertion ? await this.forwardAuthIdentities.hubRoleFor(forwardAuthUser.id) : null;
      const signed = buildForwardAuthIdentityHeaders(resolved, forwardAuthUser.username, Date.now(), stableId, undefined, role);
      for (const [header, value] of Object.entries(signed)) {
        res.setHeader(header, value);
      }

      return res.status(200).send();
    }

    // Cache the host-map result because a failed consume falls directly through to mint.
    let cachedPublicHost: string | null | undefined;
    const resolvePublicHostOnce = async (): Promise<string | null> => {
      if (cachedPublicHost === undefined) {
        cachedPublicHost = await this.forwardAuthSecrets.resolvePublicHostForHost(forwardedHost);
      }
      return cachedPublicHost;
    };

    // Never log the raw URI because its ticket is a session-planting credential.
    this.logger.debug('Unauthenticated Traefik forward auth request', { uri: cleanUri, proto, host: forwardedHost });

    // A browser fetching a service worker script refuses a redirect anyway. A 401 is the one refusal
    // Traefik's `ci-hub-sw-reset` middleware catches (#2324), so an app's own redirect for its
    // `/sw.js` reaches the browser untouched.
    if (req.headers['service-worker'] === 'script') {
      return res.status(401).send();
    }

    // Public Hub and app hosts are cookie-scope siblings, so a single-use ticket plants the app-host cookie (CI-Engineering#77).
    // Consume failures fall through to login and a fresh ticket instead of dead-ending.
    if (ticket) {
      const cacheKey = `${EDGE_SSO_CACHE_PREFIX}${ticket}`;
      const cached = this.cache.get(cacheKey);
      // Avoid synchronous deletes for unauthenticated ticket misses.
      if (cached) {
        this.cache.del(cacheKey); // single-use — burn the real hit before acting on it.
        let sessionId = '';
        let targetHost = '';
        let targetUrl = '';
        let appUrn: AppUrn | undefined;
        try {
          ({ sessionId = '', targetHost = '', targetUrl = '', appUrn } = JSON.parse(cached) as Partial<EdgeSsoTicket>);
        } catch {
          // fall through to the login redirect
        }

        // Host binding prevents a ticket for one app from planting a sibling's cookie.
        // Tunnel requests compare against the exact public host mapped from their rewritten host.
        const publicForHost = targetHost && targetHost !== forwardedHost ? await resolvePublicHostOnce() : null;
        const hostMatches = Boolean(targetHost) && (targetHost === forwardedHost || targetHost === publicForHost);

        // Parse again so malformed cached data falls through to login instead of returning 500.
        let ticketTarget: URL | null = null;
        try {
          ticketTarget = targetUrl ? new URL(targetUrl) : null;
        } catch {
          ticketTarget = null;
        }

        // The session must still resolve — a ticket outliving its session plants nothing — and the
        // ticket must name an app. The session is bound to the app this forwarded host resolves to,
        // the lookup forward auth applies to every later request here. The host binding above already
        // ties the ticket to this host; the app recorded at mint can differ when two apps claim the
        // ticket's hostname, and a session bound to that one would be refused on every request.
        const userId = sessionId && ticketTarget && hostMatches ? this.sessionManager.resolveSessionUserId(sessionId) : null;
        const hostAppUrn = userId && appUrn ? await this.forwardAuthSecrets.resolveAppUrnForHost(forwardedHost) : null;
        if (hostAppUrn && hostAppUrn !== appUrn) {
          this.logger.debug('Edge-SSO ticket names another app that claims this hostname; binding to the forwarded host app', {
            host: forwardedHost,
            ticketApp: appUrn,
            hostApp: hostAppUrn,
          });
        }
        const appSessionId = userId && hostAppUrn ? await this.sessionManager.createAppSession(userId, sessionId, hostAppUrn) : null;
        if (ticketTarget && appSessionId) {
          // ⚠ AN APP SESSION, NEVER `sessionId` ITSELF. Traefik copies every request header, cookies
          // included, to the app it fronts, and the Hub session is a full Hub API credential
          // (`AuthMiddleware` takes it from a cookie, a header, or the query): planting it here would
          // hand the operator's Hub to every app served on this host, and a leaked ticket to whoever
          // redeemed it. This one authenticates forward auth for this host's app and nothing else.
          // Host-only (no Domain), so the browser pins it to the host it actually requested, whatever
          // the tunnel rewrote the forwarded host to, and no sibling or child host receives it. A
          // sibling can still shadow it with a same-name cookie scoped to a shared parent domain.
          res.cookie(APP_SESSION_COOKIE_NAME, appSessionId, {
            httpOnly: true,
            secure: ticketTarget.protocol === 'https:',
            sameSite: 'lax',
            maxAge: SESSION_COOKIE_MAX_AGE,
          });
          return res.status(302).redirect(ticketTarget.toString());
        }
      }
    }

    // The rewritten forwarded host identifies the app but not whether its caller is remote.
    // A `cf-ray` caller must use mapped public Hub and app hosts; other callers retain the LAN route.
    const publicHub = viaTunnel ? await this.resolvePublicHub() : null;
    const publicAppHost = publicHub ? await resolvePublicHostOnce() : null;

    let hubOrigin: string;
    let target: string;
    if (publicHub && publicAppHost) {
      hubOrigin = publicHub.origin;
      target = `https://${publicAppHost}${cleanUri}`;
    } else if (publicHub) {
      // A remote caller with no mapped public app host must not receive an unresolvable LAN return address.
      // Log at debug because this unauthenticated path could amplify warning floods.
      this.logger.debug(`[edge-sso] no public hostname for forwarded host ${forwardedHost}; sending the visitor to the Hub login`);
      return res.status(302).redirect(new URL('/login', publicHub.origin).toString());
    } else if (tailscaleServicesStore.appForServiceHost(forwardedHost) && tailscaleServicesStore.hubOrigin()) {
      // A Private VPN app on its Tailscale Service (`<label>.<tailnet>.ts.net`). Its parent is the
      // tailnet's own suffix, not the Hub, so the Hub is wherever the sync last found its dashboard
      // on the tailnet. Serve answers only HTTPS there.
      hubOrigin = tailscaleServicesStore.hubOrigin() as string;
      target = `https://${rawHost}${cleanUri}`;
    } else {
      // Preserve the raw host so LAN and tailnet callers keep nonstandard ports.
      // IP literals have no parent domain, so reject them before malformed derivation can return the wrong host or throw.
      const rootDomain = net.isIP(forwardedHost.replace(/^\[|]$/g, '')) ? '' : rawHost.split('.').slice(1).join('.');
      // A single-label host also has no safe Hub origin to derive.
      if (!rootDomain) {
        return res.status(401).send();
      }
      hubOrigin = `${proto}://${rootDomain}`;
      target = `${proto}://${rawHost}${cleanUri}`;

      // Unknown LAN routers use direct login because edge SSO would reject their unallowlisted target.
      // The domain-scoped LAN cookie already makes the ticket exchange unnecessary.
      if (!(await this.forwardAuthSecrets.resolveAppUrnForHost(forwardedHost))) {
        const loginUrl = new URL('/login', hubOrigin);
        loginUrl.searchParams.set('redirect_url', target);
        loginUrl.searchParams.set('app', rawHost.split('.')[0] ?? '');
        return res.status(302).redirect(loginUrl.toString());
      }
    }

    const ssoUrl = new URL('/api/auth/edge-sso', hubOrigin);
    ssoUrl.searchParams.set('redirect', target);

    this.logger.debug('Redirecting to edge SSO', { ssoUrl: ssoUrl.toString(), target, viaTunnel });

    return res.status(302).redirect(ssoUrl.toString());
  }

  /** Trust comes from the generated Traefik middleware address, not a visitor-set header or host-map cache. */
  @Get('/traefik/glasses-bridge')
  async traefikGlassesBridge(@Req() req: Request, @Res() res: Response) {
    return this.traefik(req, res, true);
  }

  /**
   * The entry an app's sign-in redirect names (`/traefik` sends the visitor here). It decides nothing:
   * it hands the navigation to the Hub page at {@link EDGE_SSO_PAGE_PATH}, which asks
   * `POST /edge-sso` for the ticket with the page's own session token.
   *
   * ⚠ A NAVIGATION CARRIES NO HEADER, AND THE COOKIE IS NO CREDENTIAL. This route used to mint the
   * ticket from the `ci-hub-sid` the navigation brought along, and that cookie goes to every port on
   * the Hub's host — so an app holding it could mint tickets for any other app. The token lives in
   * the Hub page's storage, which only the page can read.
   *
   * The target is validated here too, so a bad one stops before the page.
   */
  @Get('/edge-sso')
  async edgeSso(@Query('redirect') redirect: string | undefined, @Req() req: Request, @Res() res: Response) {
    const validated = await this.validateEdgeSsoTarget(redirect);
    if (!validated) {
      throw new BadRequestException('Unsupported edge SSO target');
    }
    // Force tunnel requests to HTTPS because their internal hop reports HTTP while the browser uses HTTPS.
    // Match the scheme case-insensitively as required by RFC 3986.
    const requestOrigin = resolveRequestOriginFallback(req);
    const origin = this.viaCloudflareTunnel(req) ? requestOrigin.replace(/^http:/i, 'https:') : requestOrigin;
    const pageUrl = new URL(EDGE_SSO_PAGE_PATH, origin);
    pageUrl.searchParams.set('redirect', validated.url.toString());
    return res.status(302).redirect(pageUrl.toString());
  }

  /**
   * Public sibling hosts cannot share the Hub session, so edge SSO uses a short-lived, single-use, host-bound ticket (CI-Engineering#77, ADR 002).
   * Asked by the Hub page at {@link EDGE_SSO_PAGE_PATH} with its session token; answers the URL to navigate to.
   * Loopback open bypasses this flow under ADR 001. Host binding, one-use, short TTL and an authenticated mint mitigate login CSRF.
   */
  @Post('/edge-sso')
  @UseGuards(AuthGuard)
  @HttpCode(HttpStatus.OK)
  @ApiExcludeEndpoint()
  async mintEdgeSsoTicket(@Body() body: { redirect?: unknown }, @Req() req: Request, @Res() res: Response) {
    const validated = await this.validateEdgeSsoTarget(typeof body?.redirect === 'string' ? body.redirect : undefined);
    if (!validated) {
      throw new BadRequestException('Unsupported edge SSO target');
    }
    const { url: target, appUrn } = validated;

    const sessionId = req.hubSessionId;
    if (!sessionId) {
      throw new TranslatableError('SYSTEM_ERROR_YOU_MUST_BE_LOGGED_IN', undefined, HttpStatus.UNAUTHORIZED);
    }

    // Cap mints per session and app so a browser that rejects cookies cannot redirect forever.
    const counterKey = `${EDGE_SSO_COUNTER_PREFIX}${sessionId}:${target.hostname}`;
    const mints = Number.parseInt(this.cache.get(counterKey) ?? '0', 10) || 0;
    if (mints >= EDGE_SSO_MAX_MINTS_PER_MINUTE) {
      // The page explains: signing in to an app needs that app's cookie, and this browser keeps refusing it.
      return res.status(409).json({ code: 'EDGE_SSO_COOKIES_REQUIRED' });
    }
    // A fixed window prevents legitimate spaced sign-ins from extending themselves into the cap.
    const windowEndsAt = this.cache.getExpirationAt(counterKey);
    const windowTtl = windowEndsAt ? Math.max(1, Math.ceil((windowEndsAt - Date.now()) / 1000)) : EDGE_SSO_MINT_WINDOW_SECONDS;
    this.cache.set(counterKey, String(mints + 1), windowTtl);

    const ticket = crypto.randomUUID();
    // Keep the session server-side and bind it to one hostname and the app behind it.
    // Store the full browser target because the tunnel-rewritten forwarded host may be remotely unreachable.
    const targetUrl = target.toString();
    this.cache.set(
      `${EDGE_SSO_CACHE_PREFIX}${ticket}`,
      JSON.stringify({ sessionId, targetHost: target.hostname, targetUrl, appUrn } satisfies EdgeSsoTicket),
      EDGE_SSO_TICKET_TTL_SECONDS,
    );

    // Append the ticket raw because URLSearchParams would re-encode unrelated query segments.
    const ticketParam = `${EDGE_SSO_TICKET_PARAM}=${encodeURIComponent(ticket)}`;
    target.search = target.search ? `${target.search}&${ticketParam}` : `?${ticketParam}`;
    return res.status(200).json({ url: target.toString() });
  }
}
