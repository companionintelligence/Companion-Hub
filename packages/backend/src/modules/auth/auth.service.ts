import crypto from 'node:crypto';
import path from 'node:path';
import { TranslatableError } from '@/common/error/translatable-error';
import { hashEmailForLog } from '@/common/helpers/log-privacy';
import { describeNetworkError } from '@/common/helpers/network-error';
import { meetsPasswordComplexity } from '@ci-hub/common/validation';
import { CacheService } from '@/core/cache/cache.service';
import { ConfigurationService } from '@/core/config/configuration.service';
import { EncryptionService } from '@/core/encryption/encryption.service';
import { FilesystemService } from '@/core/filesystem/filesystem.service';
import { LoggerService } from '@/core/logger/logger.service';
import {
  buildPortalAxiosConfig,
  readPortalInternalUrlOverride,
  resolveOutboundPortalBaseUrl,
  withPortalAxiosHeaders,
} from '@/common/helpers/portal-url';
import { parseRetryAfterSeconds } from '@/common/helpers/retry-after';
import { PasswordService } from '@/core/password/password.service';
import axios, { type AxiosResponse } from 'axios';
import { PORTAL_GRANT_DENIED_CODE, PortalClientService } from '@/core/portal/portal-client.service';
import { ApiKeyService } from '@/modules/api-keys/api-key.service';
import { DeviceRegistrationRepository } from '@/modules/registration/device-registration.repository';
import { FederatedIdentityRepository } from '@/modules/user/federated-identity.repository';
import { normalizeUsername, UserRepository } from '@/modules/user/user.repository';
import { HttpStatus, Injectable, Optional, ServiceUnavailableException } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import psl from 'psl';
import validator from 'validator';
import type { LoginBody, RegisterBody } from './dto/auth.dto';
import { passwordResetVerifyResponseSchema } from './dto/auth.dto';
import { SessionManager } from './session.manager';
import { SessionUserCache } from '@/core/cache/session-user.cache';
import { TotpAuthenticator } from './utils/totp-authenticator';
import { BearerOrgMembershipCache } from './bearer-org-membership.cache';
import type { User } from '@/core/database/drizzle/types';
import { linksForCurrentPortal, linksOfSomebodyElse } from '@/modules/user/portal-links';
import { REGISTRATION_STATUS_READER, type RegistrationStatusReader } from '@/modules/registration/registration-state';

/** How long a password-verified sign-in waits for its 2FA code before it must start over. */
const TOTP_SESSION_EXPIRATION_SECONDS = 5 * 60;

/** Wrong 2FA codes one pending sign-in may submit before it is discarded. */
const MAX_TOTP_ATTEMPTS = 5;

/** The longest CI Portal's 429s on one path go unlogged, whatever wait it asks for. Its longest sign-up wait is an hour. */
const MAX_PORTAL_RATE_LIMIT_QUIET_SECONDS = 60 * 60;

const TOTP_SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Where a sign-in's second step is filed in the shared cache. The id comes back from the client, so
 * it is never a cache key by itself: the cache also holds counters and other entries whose value
 * reads as a user id, and `verifyTotp` deletes the key it was handed. Only an id shaped like the
 * ones handed out (a UUID) names an entry, and only one under this prefix.
 */
export function totpSessionCacheKey(totpSessionId: string): string | null {
  return typeof totpSessionId === 'string' && TOTP_SESSION_ID.test(totpSessionId) ? `totp-session:${totpSessionId.toLowerCase()}` : null;
}

function newTotpSessionId(): { totpSessionId: ReturnType<typeof crypto.randomUUID>; key: string } {
  const totpSessionId = crypto.randomUUID();
  return { totpSessionId, key: totpSessionCacheKey(totpSessionId) as string };
}

/**
 * Portal's answer to "is this subject in the organisation this Hub is paired to?".
 * `unknown` is a failure to ask, not a refusal — see {@link AuthService.resolvePairedOrgMembership}.
 */
export type PairedOrgMembership = 'member' | 'not-member' | 'unknown';

export type UserOrgRole = 'owner' | 'admin' | 'member';

export type PairedOrgMembershipDetail = {
  membership: PairedOrgMembership;
  role: UserOrgRole | null;
  /** Set with `not-member` when this Hub is paired to no organization, so there was nobody to check against. */
  unpaired?: true;
  /**
   * Set with `unknown` while this Hub reads `portal_rejected`: Portal has refused its device key long enough
   * that no retry will answer. Only pairing the Hub again does.
   */
  portalRejected?: true;
  /** Set with `unknown` when WhoIs answered with something that is not an answer: what it said, for the log. */
  whoIsAnswer?: string;
};

/** A WhoIs answer that settles nothing, in words. Only a code in Portal's own form is repeated: a proxy can send any text. */
function describeUnsettledWhoIs(whois: { status: number; code?: string } | null): string {
  if (!whois) {
    return 'this Hub has no Portal configured';
  }
  const code = whois.code && /^[A-Z][A-Z_]{0,63}$/.test(whois.code) ? `, ${whois.code}` : '';
  return `WhoIs answered HTTP ${whois.status}${code}`;
}

/**
 * The refusal for a sign-in whose membership could not be checked. Both deny. A Hub whose device key Portal
 * keeps refusing names that, because "try again in a moment" never comes true for it.
 */
function orgCheckUnavailable(detail: PairedOrgMembershipDetail): TranslatableError {
  return new TranslatableError(
    detail.portalRejected ? 'AUTH_ERROR_PORTAL_REJECTED_HUB' : 'AUTH_ERROR_ORG_CHECK_UNAVAILABLE',
    {},
    HttpStatus.SERVICE_UNAVAILABLE,
  );
}

/** Portal never answered. Distinct from "Portal said these credentials are wrong". */
export class PortalUnreachableError extends Error {
  constructor(cause?: unknown) {
    super('PORTAL_UNREACHABLE');
    this.name = 'PortalUnreachableError';
    if (cause !== undefined) {
      this.cause = cause;
    }
  }
}

function parseOrgRole(value: unknown): UserOrgRole | null {
  return value === 'owner' || value === 'admin' || value === 'member' ? value : null;
}

function isPortalTransportFailure(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) {
    return false;
  }
  const candidate = error as { isAxiosError?: boolean; response?: { status?: number } | undefined; code?: string };
  if (candidate.isAxiosError === true && !candidate.response) {
    return true;
  }
  const status = candidate.response?.status;
  return typeof status === 'number' && status >= 500;
}

/** What the Hub knows about the person behind a sign-in, besides what they typed. */
export interface SignInContext {
  /** Their address, as the Hub's own sign-in limit tells callers apart (see `clientAddress`). */
  visitorAddress?: string;
}

@Injectable()
export class AuthService {
  private static readonly PASSWORD_RESET_RATE_LIMIT_WINDOW_SECS = 60 * 60;
  private static readonly PASSWORD_RESET_RATE_LIMIT_MAX_REQUESTS = 3;

  /**
   * When CI Portal's next 429 on each path is worth a log line: one per wait it asks for, not one per
   * refused request. Per path, so an hour-long sign-up wait does not hide the sign-in refusals.
   * On `performance.now()`, so a clock stepped back cannot stretch the quiet.
   */
  private readonly portalRateLimitNoticeAfter = new Map<string, number>();

  constructor(
    private userRepository: UserRepository,
    private federatedIdentityRepository: FederatedIdentityRepository,
    private sessionManager: SessionManager,
    private config: ConfigurationService,
    private encryption: EncryptionService,
    private cache: CacheService,
    private filesystem: FilesystemService,
    private passwordService: PasswordService,
    private logger: LoggerService,
    private sessionUserCache: SessionUserCache,
    private portal: PortalClientService,
    private deviceRegistration: DeviceRegistrationRepository,
    private bearerOrgMembership: BearerOrgMembershipCache,
    private apiKeys: ApiKeyService,
    // Last and optional, as in `RegistrationService`. Only `holdsPortalRejection` uses it.
    @Optional() private readonly moduleRef?: ModuleRef,
  ) {}

  /**
   * Whether this Hub reads `portal_rejected` now, from `RegistrationService`'s in-memory status. That is
   * what `GET /api/registration/phase` reports and the `/login` notice shows, so a sign-in refused here
   * says what the page already says.
   *
   * Not the registration row. `setPhase` records `portal_rejected` on the first row, since it names no
   * organization then. The WhoIs lookup reads the configured organization's row before the first one, so
   * on a Hub holding two rows the row in hand may not be the one that says so.
   *
   * No status to read counts as not rejected: the sign-in then says "try again", as it did before.
   */
  private holdsPortalRejection(): boolean {
    let reader: RegistrationStatusReader | undefined;
    try {
      reader = this.moduleRef?.get<RegistrationStatusReader>(REGISTRATION_STATUS_READER, { strict: false });
    } catch {
      return false;
    }
    const status = reader?.getRegistrationStatus();
    return status?.phase === 'degraded' && status.degradedReasons.includes('portal_rejected');
  }

  public getCookieDomain(domain?: string) {
    if (!domain || !validator.isFQDN(domain)) {
      return undefined;
    }

    const parsed = psl.parse(domain);
    // biome-ignore lint/suspicious/noExplicitAny: PSL types are tricky
    if ((parsed as any).error) {
      return undefined;
    }

    // biome-ignore lint/suspicious/noExplicitAny: PSL types are tricky
    return `.${(parsed as any).input}`;
  }

  private getPasswordResetPortalBaseUrl() {
    const { ciCloudUrl } = this.config.getConfig();
    const publicBase = ciCloudUrl?.trim().replace(/\/$/, '');

    if (!publicBase) {
      throw new ServiceUnavailableException('CI_CLOUD_URL is not configured on this Hub.');
    }

    return resolveOutboundPortalBaseUrl(publicBase, readPortalInternalUrlOverride());
  }

  private getPublicPortalBaseUrl() {
    const { ciCloudUrl } = this.config.getConfig();
    const publicBase = ciCloudUrl?.trim().replace(/\/$/, '');

    if (!publicBase) {
      throw new ServiceUnavailableException('CI_CLOUD_URL is not configured on this Hub.');
    }

    return publicBase;
  }

  private getPortalBaseUrl() {
    return this.getPasswordResetPortalBaseUrl();
  }

  private portalAxiosConfig() {
    return buildPortalAxiosConfig(this.getPublicPortalBaseUrl(), readPortalInternalUrlOverride());
  }

  private throwIfPortalRateLimited(response: AxiosResponse, path: string) {
    if (response.status !== 429) {
      return;
    }

    const askedFor = parseRetryAfterSeconds(response.headers);
    const retryAfter = askedFor ?? 60;
    const now = performance.now();

    // The Hub's own sign-in limit answers with the same error, so without this line nothing tells the two apart.
    if (now >= (this.portalRateLimitNoticeAfter.get(path) ?? Number.NEGATIVE_INFINITY)) {
      // Bounded both ways. A Retry-After of 0 would log every refusal. A huge one would silence the rest of the run.
      const quietSeconds = Math.min(Math.max(retryAfter, 1), MAX_PORTAL_RATE_LIMIT_QUIET_SECONDS);
      this.portalRateLimitNoticeAfter.set(path, now + quietSeconds * 1000);
      const wait = askedFor === undefined ? `names no wait, so the person is told ${retryAfter}s` : `asks for a ${retryAfter}s wait`;
      this.logger.warn(`CI Portal refused ${path} with 429 and ${wait}. Further refusals of ${path} in the next ${quietSeconds}s are not logged.`, {
        path,
        retryAfterSeconds: askedFor ?? null,
      });
    }

    throw new TranslatableError('AUTH_ERROR_RATE_LIMITED', { retryAfter: String(retryAfter) }, HttpStatus.TOO_MANY_REQUESTS);
  }

  /**
   * The headers that say who a sign-in is for: this Hub's device key and the visitor's address. CI
   * Portal limits a sign-in that carries both per visitor of this device. Anything else it limits by
   * the address it came from, which for a Hub is everyone who signs in through it, so one stranger's
   * failures would lock out the owner too. Portal believes the address only next to a device key it
   * knows, so without a key neither is sent.
   *
   * Only `x-device-key`, which is all Portal's sign-in limit reads. The `Authorization` copy that the
   * other device calls carry has no use on this route.
   */
  private visitorHeaders({ visitorAddress }: SignInContext): Record<string, string> {
    const deviceKey = this.config.get('ciHubApiKey');

    return deviceKey && visitorAddress ? { 'x-device-key': deviceKey, 'x-hub-visitor-ip': visitorAddress } : {};
  }

  /**
   * POST one of Portal's email auth routes. A Portal that never answered, or answered 5xx, is
   * `PortalUnreachableError`: that is not credentials the person got wrong. A 429 is a wait.
   */
  private async postPortalEmailAuth<TBody>(path: string, payload: Record<string, string>, headers: Record<string, string> = {}) {
    const base = this.getPortalBaseUrl();
    const publicBase = this.getPublicPortalBaseUrl();
    const portalConfig = this.portalAxiosConfig();
    let response: AxiosResponse;
    try {
      response = await axios.post(`${base}${path}`, payload, {
        ...withPortalAxiosHeaders(portalConfig, {
          'Content-Type': 'application/json',
          Origin: publicBase,
          ...headers,
        }),
        validateStatus: () => true,
        timeout: 15_000,
      });
    } catch (error) {
      if (isPortalTransportFailure(error)) {
        throw new PortalUnreachableError(error);
      }
      throw error;
    }

    const body = ((await Promise.resolve(response.data).catch(() => ({}))) ?? {}) as TBody;

    this.throwIfPortalRateLimited(response, path);

    if (response.status >= 500) {
      throw new PortalUnreachableError();
    }

    return { status: response.status, body };
  }

  private async signInWithPortal(email: string, password: string, context: SignInContext) {
    const { status, body } = await this.postPortalEmailAuth<{
      code?: string;
      user?: { id?: string; email?: string; emailVerified?: boolean };
    }>('/api/auth/sign-in/email', { email, password }, this.visitorHeaders(context));

    if (status < 200 || status >= 300) {
      if (body.code === 'EMAIL_NOT_VERIFIED') {
        throw new TranslatableError('AUTH_ERROR_EMAIL_NOT_VERIFIED', {}, HttpStatus.BAD_REQUEST);
      }

      throw new TranslatableError('AUTH_ERROR_INVALID_CREDENTIALS', {}, HttpStatus.BAD_REQUEST);
    }

    return {
      subject: typeof body.user?.id === 'string' && body.user.id.trim() ? body.user.id.trim() : null,
      email: typeof body.user?.email === 'string' && body.user.email.trim() ? body.user.email.trim() : email,
      emailVerified: body.user?.emailVerified !== false,
    };
  }

  private async signUpWithPortal(email: string, password: string, name: string) {
    // A Portal that never answered used to reach the sign-up form as a bare 500 (#2061).
    const { status, body } = await this.postPortalEmailAuth<{
      code?: string;
      token?: string | null;
      user?: { id?: string; email?: string };
    }>('/api/auth/sign-up/email', { email, password, name });

    if (status < 200 || status >= 300) {
      // Portal's Better Auth answers an address that already has an account with
      // `USER_ALREADY_EXISTS_USE_ANOTHER_EMAIL`. Only the older `USER_ALREADY_EXISTS` was matched, so the
      // form said "Error creating user" to someone who only needed to sign in (#2061).
      if (body.code === 'USER_ALREADY_EXISTS' || body.code === 'USER_ALREADY_EXISTS_USE_ANOTHER_EMAIL') {
        throw new TranslatableError('AUTH_ERROR_USER_ALREADY_EXISTS', {}, HttpStatus.BAD_REQUEST);
      }

      throw new TranslatableError('AUTH_ERROR_ERROR_CREATING_USER', {}, HttpStatus.BAD_REQUEST);
    }

    /*
     * The Portal subject was in this response all along — the type just did not
     * name it, so `register` created its operator with no `federated_identity`
     * row and the grant gate had no subject to ask WhoIs about. Read it the same
     * way `signInWithPortal` reads the sign-in response.
     */
    return {
      signedIn: body.token !== null && body.token !== undefined,
      subject: typeof body.user?.id === 'string' && body.user.id.trim() ? body.user.id.trim() : null,
      email: typeof body.user?.email === 'string' && body.user.email.trim() ? body.user.email.trim() : email,
    };
  }

  /** Create the first local operator from a Portal account when none exists yet. */
  public bootstrapOperatorFromPortalEmail(email: string) {
    return this.ensureLocalCompanionUser(email);
  }

  /**
   * Admit a verified Portal person onto this Hub.
   *
   * Existing federated links win. Everyone else with a Portal subject needs a membership on the org
   * this appliance is paired to, the first operator included. A Hub paired to no organization admits
   * its first operator without one, since there is nobody to check against. On a paired Hub the only
   * first operator admitted with no subject is the device-key claim (`hostLocalClaim`), which proves
   * access to the box rather than to a CI Account. With `neverClaim`, nobody is admitted as the first
   * operator.
   */
  public async admitHubPerson(
    params: { issuer: string; subject: string | null; email: string; emailVerified: boolean },
    options: { hostLocalClaim?: boolean; neverClaim?: boolean } = {},
  ) {
    const issuer = (params.issuer || this.getPublicPortalBaseUrl()).trim();
    const subject = params.subject?.trim() || '';

    if (subject) {
      const existingLink = await this.federatedIdentityRepository.findByIssuerSubject(issuer, subject);
      if (existingLink) {
        const linkedUser = await this.ensureFederatedUser({
          issuer,
          subject,
          email: params.email,
          emailVerified: params.emailVerified,
          neverClaim: options.neverClaim,
        });
        return this.followPortalEmail(await this.applyOnlineMembership(linkedUser, subject), { ...params, issuer, subject });
      }
    }

    const operators = await this.userRepository.getOperators();
    const isFirstOperator = operators.length === 0;

    if (!subject) {
      if (!isFirstOperator) {
        throw new TranslatableError('AUTH_ERROR_INVALID_CREDENTIALS', {}, HttpStatus.BAD_REQUEST);
      }
      // ⚠ A SIGN-IN WITH NO SUBJECT CAN'T BE CHECKED, SO ON A PAIRED HUB IT IS NOT ADMITTED. Portal
      // names the person in every real sign-in. A 2xx without `user.id` (a proxy answering for it, a
      // misrouted internal URL) would otherwise make whoever typed the email the first admin, with no
      // membership check (#2062). The device-key claim has no subject by design and stays allowed.
      if (!options.hostLocalClaim && (await this.isPairedToAnOrganization())) {
        throw new TranslatableError('AUTH_ERROR_ORG_CHECK_UNAVAILABLE', {}, HttpStatus.SERVICE_UNAVAILABLE);
      }
      return this.ensureLocalCompanionUser(params.email, { neverClaim: options.neverClaim });
    }

    /*
     * ⚠ ASK PORTAL BEFORE CREATING ANY OPERATOR, THE FIRST ONE INCLUDED.
     *
     * The first operator's row used to be created first and the answer only decided its role. On a
     * freshly paired Hub, anyone with a verified CI Account could sign in on its public `/login` or
     * `/register` and be the admin until the next check-in sweep revoked them. What they made in
     * between, an API key for one, outlived them (#2062). A Hub paired to no organization has nobody
     * to check against and still admits its first operator.
     *
     * "We could not ask Portal" is not "Portal said no". Both deny, but only one of them is the
     * person's fault: answering a Portal outage with "you are not a member of this organization"
     * sends an operator off to chase an invite that was never missing. 503 says retry.
     */
    const detail = await this.resolvePairedOrgMembershipDetail(subject);
    if (detail.membership === 'unknown') {
      // Logged for a sign-in only. The forward-auth path asks on every app request, and would repeat it on each.
      if (detail.whoIsAnswer) {
        this.logger.warn(`Could not confirm organization membership with CI Portal: ${detail.whoIsAnswer}`);
      }
      throw orgCheckUnavailable(detail);
    }
    if (detail.membership === 'not-member' && !(isFirstOperator && detail.unpaired)) {
      throw new TranslatableError('AUTH_ERROR_NOT_ORG_MEMBER', {}, HttpStatus.FORBIDDEN);
    }

    const admitted = await this.ensureFederatedUser({
      issuer,
      subject,
      email: params.email,
      emailVerified: params.emailVerified,
      allowCreateAdditionalOperator: !isFirstOperator,
      neverClaim: options.neverClaim,
    });
    if (detail.membership === 'member') {
      return this.markOperatorActive(admitted.id, detail.role, admitted);
    }
    return admitted;
  }

  /**
   * Whether a Portal `sub` is a member of the organisation THIS Hub is paired to, as a THREE-state
   * answer. The only appliance-binding check available for a bare Portal identity — every other
   * Portal-issued credential (id_token audience, signature, issuer) is identical across every Hub
   * in the fleet. Also used directly by the Traefik forward-auth Bearer path (CI-Hub#1333).
   *
   * `unknown` is not `not-member`, and the distinction is the whole reason this is not a boolean:
   * a device-registration read that failed, a Portal that is not configured, a Portal that answered
   * 5xx (or 401 after a device-key rotation, or 409 on a pairing tie it would not settle), a 403 that
   * is not Portal's own `GRANT_DENIED`, or a Portal we could not reach at all are all "we could not
   * tell". Callers must still DENY on `unknown` — but a caller that caches must not remember it, or
   * one blip becomes a lockout for the whole TTL. `MarketplaceWhoIsService` draws the same line for
   * grants, for the same reason: an organization it cannot read, or a WhoIs that failed, takes the
   * cache fallback rather than an empty grant.
   */
  /** Whether this Hub holds a registration. A read that fails counts as paired, so the caller refuses. */
  private async isPairedToAnOrganization(): Promise<boolean> {
    try {
      const configured = this.config.get('ciHubOrganizationId');
      const preferred = configured ? await this.deviceRegistration.getDeviceRegistrationById(configured) : null;
      const registration = preferred ?? (await this.deviceRegistration.getFirstDeviceRegistration());
      return Boolean(registration?.id);
    } catch (error) {
      this.logger.warn(
        `Device registration read failed while checking whether this Hub is paired: ${error instanceof Error ? error.message : String(error)}`,
      );
      return true;
    }
  }

  public async resolvePairedOrgMembership(subject: string): Promise<PairedOrgMembership> {
    return (await this.resolvePairedOrgMembershipDetail(subject)).membership;
  }

  /**
   * Same three-state membership as {@link resolvePairedOrgMembership}, plus the Portal role when
   * the subject is a member. 403 GRANT_DENIED is a settled "not a member", not an outage.
   */
  public async resolvePairedOrgMembershipDetail(subject: string): Promise<PairedOrgMembershipDetail> {
    // A read that FAILED and a Hub paired to nothing are different answers. Collapsing both into
    // `null` made the second one look transient, and `unknown` is deliberately never remembered:
    // an unpaired appliance re-read the row and wrote a fresh warn line on every forwarded app
    // request, and told the operator at login to try again in a moment for a permanent condition.
    let registration: Awaited<ReturnType<DeviceRegistrationRepository['getFirstDeviceRegistration']>>;
    try {
      // ⚠ THE CONFIGURED ORGANIZATION FIRST, THEN THE FIRST ROW — the order of
      // `RegistrationService.getDeviceRegistrationInfo`, so this names the organization the grant and role reads
      // name. The first row alone is an unordered pick on a Hub holding two registrations, and a Portal that cannot
      // break a tie between them honours whichever one is named: sign-in would admit a person for an organization
      // this Hub's grants no longer answer for.
      const configured = this.config.get('ciHubOrganizationId');
      const preferred = configured ? await this.deviceRegistration.getDeviceRegistrationById(configured) : null;
      registration = preferred ?? (await this.deviceRegistration.getFirstDeviceRegistration());
    } catch (error) {
      this.logger.warn(`Device registration read failed during org membership check: ${error instanceof Error ? error.message : String(error)}`);
      return { membership: 'unknown', role: null };
    }

    // Paired to no organization: nobody is a member of one this Hub does not have. That is a
    // settled local fact, so it is safe to remember, unlike a Portal we could not reach.
    if (!registration?.id) {
      return { membership: 'not-member', role: null, unpaired: true };
    }

    // An answer that is not one, on a Hub whose device key Portal has gone on refusing.
    const unknown: PairedOrgMembershipDetail = this.holdsPortalRejection()
      ? { membership: 'unknown', role: null, portalRejected: true }
      : { membership: 'unknown', role: null };

    // `whoisApps` does not catch transport failures: a DNS failure, a refused connection or its own
    // 10s timeout rejects. Unhandled, that reached the Traefik forward-auth handler as a 500 per
    // request, each one paying the full timeout again.
    let whois: Awaited<ReturnType<PortalClientService['whoisApps']>>;
    try {
      // Naming our organization settles a tie Portal cannot break on its own (409
      // `ORGANIZATION_REQUIRED` when two registrations share the newest pairing), which otherwise
      // answered every sign-in on such a Hub with "try again" for as long as the tie stood.
      whois = await this.portal.whoisApps({ subject, appIds: ['_membership'], surface: 'hub', organizationId: registration.id });
    } catch (error) {
      this.logger.warn(`Portal WhoIs membership lookup failed: ${describeNetworkError(error)}`);
      return unknown;
    }

    // ⚠ PORTAL'S 403 IS AN ANSWER. Device WhoIs refuses a subject who is in none of this device's
    // organizations, or not in the one we named, with 403 `GRANT_DENIED` — "not a member", which is
    // safe to remember. Reading it as `unknown` told a person who simply is not in the organization to
    // try again in a moment, forever, and kept the forward-auth Bearer path asking Portal on every
    // request. The code is what makes it Portal's: a 403 page from a firewall or proxy in front of
    // Portal carries none, says nothing about membership, and must not be remembered as a refusal.
    if (whois?.status === 403 && whois.code === PORTAL_GRANT_DENIED_CODE) {
      return { membership: 'not-member', role: null };
    }

    // `null` means Portal is not configured on this Hub. Any other `>= 400` is not an answer either: an
    // outage, a stale device key, a 403 that did not come from Portal, or a pairing tie Portal would not
    // settle (409 `ORGANIZATION_REQUIRED`).
    if (!whois || whois.status >= 400 || !whois.body) {
      return { ...unknown, whoIsAnswer: describeUnsettledWhoIs(whois) };
    }

    // An empty `organizations` IS an answer: Portal knows this subject and puts them in none of ours.
    const matched = whois.body.organizations?.find((org) => org.organizationId === registration.id);
    if (!matched) {
      return { membership: 'not-member', role: null };
    }
    return { membership: 'member', role: parseOrgRole(matched.user?.role) };
  }

  public async revokeOperator(userId: number, subject?: string | null) {
    await this.userRepository.updateUser(userId, {
      accessStatus: 'revoked',
      membershipCheckedAt: new Date().toISOString(),
    });
    await this.sessionManager.destroyAllSessionsByUserId(userId);
    this.sessionUserCache.invalidate(userId);
    // Their keys act with their grants, so they stop with them (#2062).
    await this.revokeKeysCreatedBy(userId);

    if (subject) {
      this.bearerOrgMembership.delete(subject);
      return;
    }

    const links = await this.federatedIdentityRepository.findByUserId(userId);
    for (const link of links) {
      this.bearerOrgMembership.delete(link.subject);
    }
  }

  /**
   * Check-in sweep, after every accepted check-in (at least every 15 minutes): WhoIs every active
   * federated operator. Definitive removal revokes.
   * A Portal blip (`unknown`) leaves the row alone.
   */
  public async reconcileOperatorMemberships() {
    // Someone revoked before their keys went with them, or whose key delete failed then. One statement
    // for everyone, judged by each row as it stands when it runs. The operator list read below goes
    // stale while the sweep waits on Portal. A person let back in meanwhile may have made new keys.
    try {
      await this.apiKeys.revokeCreatedByRevokedPeople();
    } catch (error) {
      this.logger.warn(`Could not revoke the API keys of revoked operators: ${error instanceof Error ? error.message : String(error)}`);
    }

    const registration = await this.deviceRegistration.getFirstDeviceRegistration();
    if (!registration?.id) {
      return;
    }

    const operators = await this.userRepository.getOperators();

    for (const operator of operators) {
      if (operator.accessStatus === 'revoked') {
        continue;
      }

      const links = linksForCurrentPortal(await this.federatedIdentityRepository.findByUserId(operator.id), this.config.get('ciCloudUrl'));
      for (const link of links) {
        const detail = await this.resolvePairedOrgMembershipDetail(link.subject);
        if (detail.membership === 'not-member') {
          this.logger.warn(`Revoking operator ${operator.id}: Portal says not a member of this Hub org`);
          await this.revokeOperator(operator.id, link.subject);
          break;
        }
        if (detail.membership === 'member') {
          await this.markOperatorActive(operator.id, detail.role);
        }
      }
    }
  }

  /**
   * Best effort, unlike the revocation itself: a key store that is down for a moment must not undo a
   * revocation already written, or stop the sweep from reaching everyone else. The sweep deletes the
   * keys of every revoked person, so a failure here is retried on the next check-in.
   */
  private async revokeKeysCreatedBy(userId: number) {
    try {
      await this.apiKeys.revokeCreatedBy(userId);
    } catch (error) {
      this.logger.warn(`Could not revoke the API keys of revoked operator ${userId}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  public listOperators() {
    return this.userRepository.getOperators();
  }

  private async applyOnlineMembership(user: User, subject: string) {
    const detail = await this.resolvePairedOrgMembershipDetail(subject);

    if (detail.membership === 'not-member') {
      // Unpaired is a local fact, not a Portal removal. Do not revoke the people who claimed this Hub.
      if (detail.unpaired) {
        if (user.accessStatus === 'revoked') {
          throw new TranslatableError('AUTH_ERROR_NOT_ORG_MEMBER', {}, HttpStatus.FORBIDDEN);
        }
        return user;
      }
      await this.revokeOperator(user.id, subject);
      throw new TranslatableError('AUTH_ERROR_NOT_ORG_MEMBER', {}, HttpStatus.FORBIDDEN);
    }

    if (detail.membership === 'unknown') {
      if (user.accessStatus === 'revoked') {
        throw new TranslatableError('AUTH_ERROR_NOT_ORG_MEMBER', {}, HttpStatus.FORBIDDEN);
      }
      return user;
    }

    return this.markOperatorActive(user.id, detail.role, user);
  }

  private async markOperatorActive(userId: number, role: UserOrgRole | null, fallback?: User): Promise<User> {
    const updated = await this.userRepository.updateUser(userId, {
      accessStatus: 'active',
      orgRole: role,
      membershipCheckedAt: new Date().toISOString(),
    });
    const next = updated && fallback ? { ...fallback, ...updated } : (updated ?? fallback ?? (await this.userRepository.getUserById(userId)));
    if (!next) {
      throw new TranslatableError('AUTH_ERROR_USER_NOT_FOUND');
    }
    return next;
  }

  private async persistLocalPassword(userId: number, password: string) {
    const hash = await this.passwordService.hash(password);
    await this.userRepository.updateUser(userId, {
      password: hash,
      localPasswordSetAt: new Date().toISOString(),
    });
  }

  private async loginWithCachedPassword(email: string, password: string) {
    const user = await this.userRepository.getUserByUsername(email);

    if (!user || user.accessStatus === 'revoked' || !user.localPasswordSetAt) {
      throw new TranslatableError('AUTH_ERROR_INVALID_CREDENTIALS', {}, HttpStatus.BAD_REQUEST);
    }

    const valid = await this.passwordService.verify(password, user.password);
    if (!valid) {
      throw new TranslatableError('AUTH_ERROR_INVALID_CREDENTIALS', {}, HttpStatus.BAD_REQUEST);
    }

    if (user.totpEnabled) {
      const { totpSessionId, key } = newTotpSessionId();
      this.cache.set(key, user.id.toString(), TOTP_SESSION_EXPIRATION_SECONDS);
      return { totpSessionId };
    }

    const sessionId = await this.sessionManager.createSession(user.id);
    return { sessionId };
  }

  /**
   * On a paired Hub a person's username is their confirmed Portal email, so a changed one is taken over at their next
   * sign-in. Best effort: the person is already admitted, by their link and not by their email.
   */
  private async followPortalEmail(user: User, person: { issuer: string; subject: string; email: string; emailVerified: boolean }): Promise<User> {
    const email = normalizeUsername(person.email);
    if (!person.emailVerified || !validator.isEmail(email) || email === user.username || !(await this.isPairedToAnOrganization())) {
      return user;
    }

    try {
      await this.freeEmailForItsHolder(email, person);
      if (await this.userRepository.getUserByUsername(email)) {
        // An operator with no Portal link holds it. Two people's rows are never merged here.
        this.logger.warn(`Operator ${user.id} keeps their old username: another operator already has their CI Account email`);
        return user;
      }
      const updated = await this.userRepository.updateUser(user.id, { username: email });
      this.sessionUserCache.invalidate(user.id);
      return updated ? { ...user, ...updated } : user;
    } catch (error) {
      this.logger.warn(`Operator ${user.id} keeps their old username: ${error instanceof Error ? error.message : String(error)}`);
      return user;
    }
  }

  /**
   * ⚠ A NEW PORTAL PERSON IS NEVER ATTACHED TO SOMEBODY ELSE'S ROW, WHATEVER EMAIL THE ROW CARRIES.
   *
   * A first sign-in is matched by email. When the operator with that email is already linked to another person of the
   * same Portal, attaching the newcomer would make two people one: the same apps, the same data, each with their own
   * sign-in. So the row's own person is asked about first:
   *
   *  - no longer in this Hub's organization (they left, or deleted the account that had this address): their row gives
   *    the address up and keeps everything else, and the newcomer gets a row of their own;
   *  - still a member, or Portal could not say: refused.
   *
   * A row with no link from this Portal is left alone. The device-key claim makes one, and so did an earlier Portal.
   */
  private async freeEmailForItsHolder(email: string, person: { issuer: string; subject: string }): Promise<void> {
    const holder = await this.userRepository.getUserByUsername(email);
    if (!holder) {
      return;
    }

    const others = linksOfSomebodyElse(await this.federatedIdentityRepository.findByUserId(holder.id), person, this.config.get('ciCloudUrl'));
    if (others.length === 0) {
      return;
    }

    for (const link of others) {
      const detail = await this.resolvePairedOrgMembershipDetail(link.subject);
      if (detail.membership !== 'not-member' || detail.unpaired) {
        this.logger.warn(`Sign-in refused: operator ${holder.id} has this email and is linked to another CI Account (${detail.membership})`);
        throw new TranslatableError('AUTH_ERROR_EMAIL_BELONGS_TO_ANOTHER_OPERATOR', {}, HttpStatus.CONFLICT);
      }
    }

    if (holder.accessStatus !== 'revoked') {
      await this.revokeOperator(holder.id);
    }
    // Still an email address, as every username is, under a domain that can never exist (RFC 2606).
    await this.userRepository.updateUser(holder.id, { username: `${email}.removed-${holder.id}.invalid` });
    this.sessionUserCache.invalidate(holder.id);
    this.logger.warn(`Operator ${holder.id} is no longer in this organization and gave up their email to the person who has it now`);
  }

  private async ensureLocalCompanionUser(rawEmail: string, options?: { allowCreateAdditionalOperator?: boolean; neverClaim?: boolean }) {
    // Normalize before the INSERT, not just before the lookup: `getUserByUsername` lowercases what
    // it is given and compares it to the stored value, so a row created from a mixed-case Portal
    // address (`Owner@Example.com`) is never found again — that operator can never use the password
    // login form, and after CI-Hub#1300 a Portal address change leaves them with no way in at all.
    const email = normalizeUsername(rawEmail);
    const existing = await this.userRepository.getUserByUsername(email);

    if (existing) {
      return existing;
    }

    const operators = await this.userRepository.getOperators();

    // Checked where the claim would be made, so a reset that lands after the caller last looked is refused too.
    if (operators.length === 0 && options?.neverClaim) {
      throw new TranslatableError('AUTH_ERROR_HUB_NOT_CLAIMED', {}, HttpStatus.CONFLICT);
    }

    if (operators.length > 0 && !options?.allowCreateAdditionalOperator) {
      throw new TranslatableError('AUTH_ERROR_USER_NOT_FOUND', {}, HttpStatus.BAD_REQUEST);
    }

    const hash = await this.passwordService.hash(crypto.randomUUID());
    const newOperator = {
      username: email,
      password: hash,
      operator: true,
      // Second (and later) family operators skip the device wizard — it already
      // ran when this Hub was first set up.
      hasCompletedOnboarding: operators.some((operator) => operator.hasCompletedOnboarding),
    };

    // Nothing here checks Portal membership (`admitHubPerson` does that first on a paired Hub), so the
    // claim is atomic: two people arriving together must not both be admitted as the first operator.
    if (operators.length === 0) {
      const claimed = await this.userRepository.createFirstOperator(newOperator);
      if (claimed) {
        return claimed;
      }

      // Somebody was admitted between the read above and the insert. The same person arriving twice
      // (a double submit, two tabs) is simply them; anyone else is not the first operator.
      const sameUser = await this.userRepository.getUserByUsername(email);
      if (sameUser) {
        return sameUser;
      }

      throw new TranslatableError('AUTH_ERROR_HUB_ALREADY_CLAIMED', {}, HttpStatus.CONFLICT);
    }

    const created = await this.userRepository.createUser(newOperator);

    if (!created) {
      throw new TranslatableError('AUTH_ERROR_ERROR_CREATING_USER', {}, HttpStatus.INTERNAL_SERVER_ERROR);
    }

    return created;
  }

  /**
   * Resolve the local Hub user for a verified external OIDC identity, keyed by
   * the stable (issuer, subject) pair rather than by email.
   *
   * Resolution order (see CI-Engineering architecture/identity/unified-identity-plan.md, Track B/B2):
   *   1. If a `federated_identity` row already exists for (iss, sub), it is
   *      authoritative — return the bound user even if their email has since
   *      changed. This closes the email-reuse account-takeover gap.
   *   2. Otherwise this is a first login for that subject. Require the IdP to
   *      assert `email_verified` (the one exception is a one-time migration
   *      link — `allowUnverifiedEmailForMigration` — used to adopt pre-existing
   *      email-provisioned operators). Match/create the local user by email and
   *      record the (iss, sub) → user binding so all future logins skip email.
   *
   * @throws TranslatableError when the email is unverified and no migration link is allowed.
   */
  public async ensureFederatedUser(params: {
    issuer: string;
    subject: string;
    email: string;
    emailVerified: boolean;
    /** Permit linking by email match without a verified claim, for one-time migration of legacy operators only. */
    allowUnverifiedEmailForMigration?: boolean;
    /** Create another Hub operator when this Portal subject is a first login for an org member. */
    allowCreateAdditionalOperator?: boolean;
    /** Refuse rather than create the Hub's first operator. */
    neverClaim?: boolean;
  }) {
    const issuer = params.issuer.trim();
    const subject = params.subject.trim();

    if (!issuer || !subject) {
      throw new TranslatableError('AUTH_ERROR_INVALID_CREDENTIALS', {}, HttpStatus.BAD_REQUEST);
    }

    const existingLink = await this.federatedIdentityRepository.findByIssuerSubject(issuer, subject);

    if (existingLink) {
      const linkedUser = await this.userRepository.getUserById(existingLink.userId);

      if (!linkedUser) {
        // Binding points at a user that no longer exists — refuse rather than silently re-provision.
        throw new TranslatableError('AUTH_ERROR_USER_NOT_FOUND', {}, HttpStatus.BAD_REQUEST);
      }

      return linkedUser;
    }

    const email = normalizeUsername(params.email);

    if (!email || !validator.isEmail(email)) {
      throw new TranslatableError('AUTH_ERROR_INVALID_CREDENTIALS', {}, HttpStatus.BAD_REQUEST);
    }

    if (!params.emailVerified && !params.allowUnverifiedEmailForMigration) {
      throw new TranslatableError('AUTH_ERROR_EMAIL_NOT_VERIFIED', {}, HttpStatus.BAD_REQUEST);
    }

    // First login for this subject: match or provision the local user by email,
    // then bind (iss, sub) so subsequent logins are email-independent.
    await this.freeEmailForItsHolder(email, { issuer, subject });
    const localUser = await this.ensureLocalCompanionUser(email, {
      allowCreateAdditionalOperator: params.allowCreateAdditionalOperator,
      neverClaim: params.neverClaim,
    });

    try {
      await this.federatedIdentityRepository.create({
        userId: localUser.id,
        issuer,
        subject,
        email,
        emailVerified: params.emailVerified,
      });
    } catch (err) {
      const isConstraintViolation =
        err instanceof Error && (err.message.includes('unique') || err.message.includes('duplicate') || err.message.includes('23505'));

      if (!isConstraintViolation) {
        throw err;
      }

      // Concurrent first-logins can race on the unique (issuer, subject) index.
      const racedLink = await this.federatedIdentityRepository.findByIssuerSubject(issuer, subject);

      if (!racedLink) {
        throw err;
      }

      const linkedUser = await this.userRepository.getUserById(racedLink.userId);

      if (!linkedUser) {
        throw new TranslatableError('AUTH_ERROR_USER_NOT_FOUND', {}, HttpStatus.BAD_REQUEST);
      }

      return linkedUser;
    }

    return localUser;
  }

  private getPasswordResetRateLimitKey(email: string) {
    return `auth:password-reset:rate:${email}`;
  }

  private consumePasswordResetRateLimit(email: string) {
    const key = this.getPasswordResetRateLimitKey(email);
    const now = Math.floor(Date.now() / 1000);
    const rawValue = this.cache.get(key);

    if (!rawValue) {
      this.cache.set(key, JSON.stringify({ count: 1, startedAt: now }), AuthService.PASSWORD_RESET_RATE_LIMIT_WINDOW_SECS);
      return true;
    }

    try {
      const parsed = JSON.parse(rawValue) as { count?: number; startedAt?: number };
      const count = Number(parsed.count ?? 0);
      const startedAt = Number(parsed.startedAt ?? now);

      if (startedAt + AuthService.PASSWORD_RESET_RATE_LIMIT_WINDOW_SECS <= now) {
        this.cache.set(key, JSON.stringify({ count: 1, startedAt: now }), AuthService.PASSWORD_RESET_RATE_LIMIT_WINDOW_SECS);
        return true;
      }

      if (count >= AuthService.PASSWORD_RESET_RATE_LIMIT_MAX_REQUESTS) {
        return false;
      }

      this.cache.set(key, JSON.stringify({ count: count + 1, startedAt }), AuthService.PASSWORD_RESET_RATE_LIMIT_WINDOW_SECS);
      return true;
    } catch {
      this.cache.set(key, JSON.stringify({ count: 1, startedAt: now }), AuthService.PASSWORD_RESET_RATE_LIMIT_WINDOW_SECS);
      return true;
    }
  }

  /**
   * Given a username and password, login the user and return the session ID.
   *
   * @param username - The username of the user to login.
   * @param password - The password of the user to login.
   * @param context - Who is signing in, for CI Portal's sign-in limit.
   * @returns The session ID.
   */
  public login = async (input: LoginBody, context: SignInContext = {}) => {
    const { username, password } = input;
    const email = normalizeUsername(username);

    let portalIdentity: Awaited<ReturnType<AuthService['signInWithPortal']>>;
    try {
      portalIdentity = await this.signInWithPortal(email, password, context);
    } catch (error) {
      if (error instanceof PortalUnreachableError) {
        // A Hub with no admin yet has no cached password to fall back on. `/login` is its first-run
        // page (#2061), so "email or password didn't match" here would blame correct credentials
        // for a Portal outage.
        const operators = await this.userRepository.getOperators();
        if (operators.length === 0) {
          throw new TranslatableError('AUTH_ERROR_FIRST_SIGN_IN_PORTAL_UNREACHABLE', {}, HttpStatus.SERVICE_UNAVAILABLE);
        }
      }
      if (error instanceof PortalUnreachableError || error instanceof ServiceUnavailableException) {
        return this.loginWithCachedPassword(email, password);
      }
      throw error;
    }

    const user = await this.admitHubPerson({
      issuer: this.getPublicPortalBaseUrl(),
      subject: portalIdentity.subject,
      email: portalIdentity.email || email,
      emailVerified: portalIdentity.emailVerified,
    });

    await this.persistLocalPassword(user.id, password);

    if (user.totpEnabled) {
      const { totpSessionId, key } = newTotpSessionId();
      this.cache.set(key, user.id.toString(), TOTP_SESSION_EXPIRATION_SECONDS);
      return { totpSessionId };
    }

    const sessionId = await this.sessionManager.createSession(user.id);

    return {
      sessionId,
    };
  };

  /**
   * The second step of a sign-in whose first factor was not a password (a DID key): the same
   * short-lived id `login` hands a TOTP-enabled person, finished by {@link AuthService.verifyTotp}.
   */
  public beginTotpStep(userId: number): string {
    const { totpSessionId, key } = newTotpSessionId();
    this.cache.set(key, userId.toString(), TOTP_SESSION_EXPIRATION_SECONDS);
    return totpSessionId;
  }

  /**
   * Verify TOTP code and return a JWT token
   *
   * @param {object} params - An object containing the TOTP session ID and the TOTP code
   * @param {string} params.totpSessionId - The TOTP session ID
   * @param {string} params.totpCode - The TOTP code
   */
  public verifyTotp = async (params: { totpSessionId: string; totpCode: string }) => {
    const { totpCode } = params;
    const sessionKey = totpSessionCacheKey(params.totpSessionId);
    const userId = sessionKey ? this.cache.get(sessionKey) : undefined;

    if (!userId) {
      throw new TranslatableError('AUTH_ERROR_TOTP_SESSION_NOT_FOUND', {}, HttpStatus.BAD_REQUEST);
    }

    const user = await this.userRepository.getUserById(Number(userId));

    // The session can end while the user is being read: the fifth wrong code deletes it. A request
    // that was already past the first check would otherwise go on testing codes against a session
    // that no longer exists, so a burst of parallel guesses got far more than five tries. Everything
    // below this line runs without waiting, so the count and the check cannot be separated again.
    if (!sessionKey || !this.cache.get(sessionKey)) {
      throw new TranslatableError('AUTH_ERROR_TOTP_SESSION_NOT_FOUND', {}, HttpStatus.BAD_REQUEST);
    }

    if (!user) {
      throw new TranslatableError('AUTH_ERROR_USER_NOT_FOUND');
    }

    if (user.accessStatus === 'revoked') {
      throw new TranslatableError('AUTH_ERROR_NOT_ORG_MEMBER', {}, HttpStatus.FORBIDDEN);
    }

    if (!user.totpEnabled || !user.totpSecret || !user.salt) {
      throw new TranslatableError('AUTH_ERROR_TOTP_NOT_ENABLED');
    }

    const totpSecret = this.encryption.decrypt(user.totpSecret, user.salt);
    const isValid = TotpAuthenticator.check(totpCode, totpSecret);

    if (!isValid) {
      // A code is six digits, so a session that never runs out of tries is a lock with a million
      // combinations. Five wrong codes end the session and the user signs in again.
      const attemptsKey = `${sessionKey}:attempts`;
      const attempts = Number(this.cache.get(attemptsKey) ?? 0) + 1;

      if (attempts >= MAX_TOTP_ATTEMPTS) {
        this.cache.del(sessionKey);
        this.cache.del(attemptsKey);
        throw new TranslatableError('AUTH_ERROR_TOTP_TOO_MANY_ATTEMPTS', {}, HttpStatus.TOO_MANY_REQUESTS);
      }

      this.cache.set(attemptsKey, String(attempts), TOTP_SESSION_EXPIRATION_SECONDS);
      throw new TranslatableError('AUTH_ERROR_TOTP_INVALID_CODE', {}, HttpStatus.BAD_REQUEST);
    }

    // Spent before the session is created, not after: two parallel requests carrying the same correct
    // code would otherwise both get past the check above and both be given a session.
    this.cache.del(sessionKey);
    this.cache.del(`${sessionKey}:attempts`);

    const sessionId = await this.sessionManager.createSession(user.id);

    return {
      sessionId,
    };
  };

  /**
   * Creates a new user with the provided email and password and returns a session token
   *
   * @param {LoginBody} input - An object containing the email and password fields
   */
  public register = async (input: RegisterBody) => {
    const operators = await this.userRepository.getOperators();

    if (operators.length > 0) {
      throw new TranslatableError('AUTH_ERROR_ADMIN_ALREADY_EXISTS', {}, HttpStatus.FORBIDDEN);
    }

    /*
     * ⚠ NO SIGN-UP ON A PAIRED HUB.
     *
     * This creates a brand-new CI Account. A brand-new account is in no organization. A Hub
     * paired to one revokes, at its next check-in, every operator Portal doesn't put in that
     * organization (`reconcileOperatorMemberships`). So whoever signed up here was the admin for
     * about half a minute and then locked out for good (#2061). The first admin of a paired Hub is
     * someone already in its organization, signing in on `/login`. Refused before Portal is asked,
     * so no account is left behind at Portal either.
     */
    const registration = await this.deviceRegistration.getFirstDeviceRegistration();
    if (registration?.id) {
      throw new TranslatableError('AUTH_ERROR_REGISTER_PAIRED_HUB', {}, HttpStatus.FORBIDDEN);
    }

    const { password, username } = input;
    const email = normalizeUsername(username);

    if (!username || !password) {
      throw new TranslatableError('AUTH_ERROR_MISSING_EMAIL_OR_PASSWORD', {}, HttpStatus.BAD_REQUEST);
    }

    if (username.length < 3 || !validator.isEmail(email)) {
      throw new TranslatableError('AUTH_ERROR_INVALID_USERNAME', {}, HttpStatus.BAD_REQUEST);
    }

    const user = await this.userRepository.getUserByUsername(email);

    if (user) {
      throw new TranslatableError('AUTH_ERROR_USER_ALREADY_EXISTS', {}, HttpStatus.BAD_REQUEST);
    }

    if (!meetsPasswordComplexity(password)) {
      throw new TranslatableError('AUTH_ERROR_INVALID_PASSWORD_COMPLEXITY', {}, HttpStatus.BAD_REQUEST);
    }

    let portalIdentity: Awaited<ReturnType<AuthService['signUpWithPortal']>>;
    try {
      portalIdentity = await this.signUpWithPortal(email, password, email.split('@')[0] ?? 'User');
    } catch (error) {
      if (error instanceof PortalUnreachableError) {
        throw new TranslatableError('AUTH_ERROR_PORTAL_UNREACHABLE', {}, HttpStatus.SERVICE_UNAVAILABLE);
      }
      throw error;
    }

    if (!portalIdentity.signedIn) {
      return {
        requiresEmailVerification: true,
      };
    }

    /*
     * Bind (issuer, subject) here, exactly as `login` does. An operator with no
     * `federated_identity` row has no Portal subject, so `MarketplaceWhoIsService`
     * cannot ask WhoIs what they may do and falls back to a fixed verb list
     * instead of their real grants — the appliance answers from a default rather
     * than from Portal.
     *
     * Reached when Portal signs the account in on sign-up, which it does unless it
     * requires email verification. CI-Portal turned that requirement off on
     * 2026-10-08 (948bc0d2), so this is the usual path. `requiresEmailVerification`
     * above is for a Portal that still has it on. Portal issuing a session token is
     * itself the assertion that the account may sign in — the same assertion this
     * flow already acted on by provisioning an operator and a Hub session — so it
     * carries `emailVerified: true` rather than re-deriving a weaker signal.
     */
    const newUser = await this.admitHubPerson({
      issuer: this.getPublicPortalBaseUrl(),
      subject: portalIdentity.subject,
      email: portalIdentity.email || email,
      emailVerified: true,
    });

    await this.persistLocalPassword(newUser.id, password);

    const sessionId = await this.sessionManager.createSession(newUser.id);

    return {
      sessionId,
    };
  };

  /**
   * Logs out the currently logged in user.
   */
  public logout = async (sessionId: string) => {
    const userId = this.sessionManager.resolveSessionUserId(sessionId);
    await this.sessionManager.deleteSession(sessionId);
    if (userId) {
      this.sessionUserCache.invalidate(userId);
    }
  };

  /**
   * Rotate the current session to a new ID with a fresh TTL for long-lived desktop use.
   */
  public refreshSession = async (sessionId: string) => {
    const userId = this.sessionManager.resolveSessionUserId(sessionId);
    if (!userId) {
      throw new TranslatableError('SYSTEM_ERROR_YOU_MUST_BE_LOGGED_IN', undefined, HttpStatus.UNAUTHORIZED);
    }

    const user = await this.userRepository.getUserById(userId);
    if (!user || user.accessStatus === 'revoked') {
      await this.sessionManager.destroyAllSessionsByUserId(userId);
      throw new TranslatableError('SYSTEM_ERROR_YOU_MUST_BE_LOGGED_IN', undefined, HttpStatus.UNAUTHORIZED);
    }

    await this.assertStillOrgMember(userId);

    const nextSessionId = await this.sessionManager.rotateSession(sessionId);
    if (!nextSessionId) {
      throw new TranslatableError('SYSTEM_ERROR_YOU_MUST_BE_LOGGED_IN', undefined, HttpStatus.UNAUTHORIZED);
    }

    return nextSessionId;
  };

  /**
   * Ask Portal whether a Portal-linked person is still in this Hub's organization, for a sign-in or a
   * session refresh that did not go through {@link AuthService.admitHubPerson}. A definitive "not a
   * member" revokes the person and answers 403; a member is marked active.
   *
   * Nothing is asked, and the person passes, when they have no Portal link at all (a local password
   * person, a DID-only person), when the Hub is not paired to an organization, when the registration
   * cannot be read, or when Portal cannot be reached ("unknown"). So an offline Hub still signs people
   * in, as `admitHubPerson` does for an existing link. A person whose only Portal links are from
   * another Portal is asked about that link, as the sweep and the refresh always have (#2178), and is
   * revoked when Portal says they are not a member.
   *
   * It does not read the registration itself: {@link resolvePairedOrgMembershipDetail} does, and
   * answers "unknown" when the read fails and `unpaired` when there is none. A Hub unpaired by a reset
   * is a local fact and never revokes anyone, exactly as in `applyOnlineMembership`.
   */
  public async assertStillOrgMember(userId: number): Promise<void> {
    const links = linksForCurrentPortal(await this.federatedIdentityRepository.findByUserId(userId), this.config.get('ciCloudUrl'));
    const subject = links[0]?.subject;
    if (!subject) {
      return;
    }

    const detail = await this.resolvePairedOrgMembershipDetail(subject);
    if (detail.membership === 'not-member' && !detail.unpaired) {
      await this.revokeOperator(userId, subject);
      throw new TranslatableError('AUTH_ERROR_NOT_ORG_MEMBER', {}, HttpStatus.FORBIDDEN);
    }
    if (detail.membership === 'member') {
      await this.markOperatorActive(userId, detail.role);
    }
  }

  /**
   * Change the username of the currently logged in user, on a Hub that is not paired. A paired Hub refuses: there the
   * username is the person's confirmed Portal email. A first sign-in is matched by it and apps such as Memory know
   * people by it, so an address nobody proved would let one person stand in for another.
   */
  public changeUsername = async (params: { password: string; userId: number; newUsername: string }) => {
    if (this.config.get('demoMode')) {
      throw new TranslatableError('SERVER_ERROR_NOT_ALLOWED_IN_DEMO');
    }

    const { newUsername, password, userId } = params;

    if (await this.isPairedToAnOrganization()) {
      throw new TranslatableError('AUTH_ERROR_USERNAME_COMES_FROM_PORTAL', {}, HttpStatus.FORBIDDEN);
    }

    const user = await this.userRepository.getUserById(userId);

    if (!user) {
      throw new TranslatableError('AUTH_ERROR_USER_NOT_FOUND');
    }

    const valid = await this.passwordService.verify(password, user.password);

    if (!valid) {
      throw new TranslatableError('AUTH_ERROR_INVALID_PASSWORD', {}, HttpStatus.BAD_REQUEST);
    }

    const email = normalizeUsername(newUsername);

    if (!validator.isEmail(email)) {
      throw new TranslatableError('AUTH_ERROR_INVALID_USERNAME', {}, HttpStatus.BAD_REQUEST);
    }

    const existingUser = await this.userRepository.getUserByUsername(email);

    if (existingUser) {
      throw new TranslatableError('AUTH_ERROR_USER_ALREADY_EXISTS', {}, HttpStatus.BAD_REQUEST);
    }

    await this.userRepository.updateUser(user.id, { username: email });
    await this.sessionManager.destroyAllSessionsByUserId(user.id);

    return true;
  };

  public changePassword = async (params: { currentPassword: string; newPassword: string; userId: number }) => {
    if (this.config.get('demoMode')) {
      throw new TranslatableError('SERVER_ERROR_NOT_ALLOWED_IN_DEMO');
    }

    const { currentPassword, newPassword, userId } = params;

    const user = await this.userRepository.getUserById(userId);

    if (!user) {
      throw new TranslatableError('AUTH_ERROR_USER_NOT_FOUND');
    }

    const valid = await this.passwordService.verify(currentPassword, user.password);

    if (!valid) {
      throw new TranslatableError('AUTH_ERROR_INVALID_PASSWORD', {}, HttpStatus.BAD_REQUEST);
    }

    if (newPassword.length < 8) {
      throw new TranslatableError('AUTH_ERROR_INVALID_PASSWORD_LENGTH', {}, HttpStatus.BAD_REQUEST);
    }

    const hash = await this.passwordService.hash(newPassword);
    await this.userRepository.updateUser(user.id, { password: hash, localPasswordSetAt: new Date().toISOString() });
    await this.sessionManager.destroyAllSessionsByUserId(user.id);

    return true;
  };

  /**
   * Given a userId returns the TOTP URI and the secret key
   *
   * @param {object} params - An object containing the userId and the user's password
   * @param {number} params.userId - The user's ID
   * @param {string} params.password - The user's password
   */
  public getTotpUri = async (params: { userId: number; password: string }) => {
    if (this.config.get('demoMode')) {
      throw new TranslatableError('SERVER_ERROR_NOT_ALLOWED_IN_DEMO');
    }

    const { userId, password } = params;

    const user = await this.userRepository.getUserById(userId);

    if (!user) {
      throw new TranslatableError('AUTH_ERROR_USER_NOT_FOUND');
    }

    const isPasswordValid = await this.passwordService.verify(password, user.password);
    if (!isPasswordValid) {
      throw new TranslatableError('AUTH_ERROR_INVALID_PASSWORD', {}, HttpStatus.BAD_REQUEST);
    }

    if (user.totpEnabled) {
      throw new TranslatableError('AUTH_ERROR_TOTP_ALREADY_ENABLED');
    }

    let { salt } = user;
    const newTotpSecret = TotpAuthenticator.generateSecret();

    if (!salt) {
      salt = this.sessionManager.generateSalt();
    }

    const encryptedTotpSecret = this.encryption.encrypt(newTotpSecret, salt);

    await this.userRepository.updateUser(userId, { totpSecret: encryptedTotpSecret, salt });

    const uri = TotpAuthenticator.keyuri(user.username, 'CI Hub', newTotpSecret);

    return { uri, key: newTotpSecret };
  };

  public setupTotp = async (params: { userId: number; totpCode: string }) => {
    if (this.config.get('demoMode')) {
      throw new TranslatableError('SERVER_ERROR_NOT_ALLOWED_IN_DEMO');
    }

    const { userId, totpCode } = params;
    const user = await this.userRepository.getUserById(userId);

    if (!user) {
      throw new TranslatableError('AUTH_ERROR_USER_NOT_FOUND');
    }

    if (user.totpEnabled || !user.totpSecret || !user.salt) {
      throw new TranslatableError('AUTH_ERROR_TOTP_ALREADY_ENABLED');
    }

    const totpSecret = this.encryption.decrypt(user.totpSecret, user.salt);
    const isValid = TotpAuthenticator.check(totpCode, totpSecret);

    if (!isValid) {
      throw new TranslatableError('AUTH_ERROR_TOTP_INVALID_CODE', {}, HttpStatus.BAD_REQUEST);
    }

    await this.userRepository.updateUser(userId, { totpEnabled: true });

    return true;
  };

  public disableTotp = async (params: { userId: number; password: string }) => {
    const { userId, password } = params;

    const user = await this.userRepository.getUserById(userId);

    if (!user) {
      throw new TranslatableError('AUTH_ERROR_USER_NOT_FOUND');
    }

    if (!user.totpEnabled) {
      throw new TranslatableError('AUTH_ERROR_TOTP_NOT_ENABLED');
    }

    const isPasswordValid = await this.passwordService.verify(password, user.password);
    if (!isPasswordValid) {
      throw new TranslatableError('AUTH_ERROR_INVALID_PASSWORD', {}, HttpStatus.BAD_REQUEST);
    }

    await this.userRepository.updateUser(userId, { totpEnabled: false, totpSecret: null });

    return true;
  };

  public requestPasswordReset = async (params: { email: string; ipAddress?: string; returnOrigin?: string; deviceId?: string }) => {
    const email = normalizeUsername(params.email);
    const rateLimitAllowed = this.consumePasswordResetRateLimit(email);

    this.logger.info('Password reset requested', {
      emailHash: hashEmailForLog(email),
      deviceId: params.deviceId,
      ipAddress: params.ipAddress,
      rateLimitAllowed,
    });

    if (!rateLimitAllowed) {
      this.logger.warn('Password reset rate limited', { emailHash: hashEmailForLog(email), ipAddress: params.ipAddress });
      return { success: true };
    }

    const base = this.getPasswordResetPortalBaseUrl();
    const portalConfig = this.portalAxiosConfig();

    try {
      const response = await axios.post(
        `${base}/api/auth/password-reset/request`,
        {
          email,
          returnOrigin: params.returnOrigin,
          deviceId: params.deviceId,
        },
        {
          ...withPortalAxiosHeaders(portalConfig, { 'Content-Type': 'application/json' }),
          validateStatus: () => true,
          timeout: 15_000,
        },
      );

      if (response.status < 200 || response.status >= 300) {
        this.logger.warn('Portal password reset request failed', {
          status: response.status,
          emailHash: hashEmailForLog(email),
          ipAddress: params.ipAddress,
        });
      }
    } catch (error) {
      // Every status is an answer here, so this is the request failing below HTTP: say why, not axios's stack.
      this.logger.error(`Portal password reset request failed: ${describeNetworkError(error)}`);
    }

    return { success: true };
  };

  public verifyPasswordResetToken = async (token: string) => {
    const base = this.getPasswordResetPortalBaseUrl();

    try {
      const response = await axios.get(`${base}/api/auth/password-reset/verify/${encodeURIComponent(token)}`, {
        ...this.portalAxiosConfig(),
        validateStatus: () => true,
        timeout: 15_000,
      });

      if (response.status < 200 || response.status >= 300) {
        return { valid: false };
      }

      const data = response.data;
      const parsed = passwordResetVerifyResponseSchema.safeParse(data);
      if (!parsed.success || parsed.data.valid !== true) {
        return { valid: false };
      }

      return {
        valid: true,
        email: parsed.data.email,
      };
    } catch {
      return { valid: false };
    }
  };

  public completePasswordReset = async (params: { token: string; newPassword: string; ipAddress?: string }) => {
    if (params.newPassword.length < 8) {
      throw new TranslatableError('AUTH_ERROR_INVALID_PASSWORD_LENGTH', {}, HttpStatus.BAD_REQUEST);
    }

    if (!meetsPasswordComplexity(params.newPassword)) {
      throw new TranslatableError('AUTH_ERROR_INVALID_PASSWORD_COMPLEXITY', {}, HttpStatus.BAD_REQUEST);
    }

    const base = this.getPasswordResetPortalBaseUrl();
    const portalConfig = this.portalAxiosConfig();
    const response = await axios.post(
      `${base}/api/auth/password-reset/complete`,
      { token: params.token, newPassword: params.newPassword },
      {
        ...withPortalAxiosHeaders(portalConfig, { 'Content-Type': 'application/json' }),
        validateStatus: () => true,
        timeout: 15_000,
      },
    );

    if (response.status < 200 || response.status >= 300) {
      throw new TranslatableError('AUTH_ERROR_NO_CHANGE_PASSWORD_REQUEST', {}, HttpStatus.BAD_REQUEST);
    }

    this.logger.info('Password reset completed', { ipAddress: params.ipAddress });
    return { success: true };
  };

  /**
   * Change the password of the operator user
   *
   * @param {object} params - An object containing the new password
   * @param {string} params.newPassword - The new password
   */
  public changeOperatorPassword = async (params: { newPassword: string }) => {
    const isRequested = await this.checkPasswordChangeRequest();

    if (!isRequested) {
      throw new TranslatableError('AUTH_ERROR_NO_CHANGE_PASSWORD_REQUEST');
    }

    const { newPassword } = params;

    const user = await this.userRepository.getFirstOperator();

    if (!user) {
      throw new TranslatableError('AUTH_ERROR_OPERATOR_NOT_FOUND');
    }

    const hash = await this.passwordService.hash(newPassword);

    await this.userRepository.updateUser(user.id, { password: hash, totpEnabled: false, totpSecret: null });

    const { dataDir } = this.config.get('directories');
    await this.filesystem.removeFile(path.join(dataDir, 'state', 'password-change-request'));

    await this.sessionManager.destroyAllSessionsByUserId(user.id);

    return { email: user.username };
  };

  /*
   * Check if there is a pending password change request for the given email
   * Returns true if there is a file in the password change requests folder with the given email
   *
   * @returns {boolean} - A boolean indicating if there is a password change request or not
   */
  public checkPasswordChangeRequest = async () => {
    const REQUEST_TIMEOUT_SECS = 15 * 60; // 15 minutes

    const { dataDir } = this.config.get('directories');
    const resetPasswordFilePath = path.join(dataDir, 'state', 'password-change-request');

    try {
      const timestamp = await this.filesystem.readTextFile(resetPasswordFilePath);

      if (!timestamp) {
        return false;
      }

      const requestCreation = Number(timestamp);
      return requestCreation + REQUEST_TIMEOUT_SECS > Date.now() / 1000;
    } catch {
      return false;
    }
  };

  /*
   * If there is a pending password change request, remove it
   * Returns true if the file is removed successfully
   *
   * @returns {boolean} - A boolean indicating if the file is removed successfully or not
   * @throws {Error} - If the file cannot be removed
   */
  public cancelPasswordChangeRequest = async () => {
    const { dataDir } = this.config.get('directories');
    const changeRequestPath = path.join(dataDir, 'state', 'password-change-request');

    await this.filesystem.removeFile(changeRequestPath);

    return true;
  };
}
