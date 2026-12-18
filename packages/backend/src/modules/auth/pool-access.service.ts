/**
 * Organization access to this Hub's pool: a member signs in with Companion Portal in an app, and the
 * app exchanges the token Portal issued for this Hub for a key that opens the pool proxy and nothing
 * else. Membership of the Hub's organization is the only rule.
 *
 * The token is a Portal JWT addressed to this appliance alone (`aud` = `urn:ci:device:<id>`), issued
 * to the `companion-hub-client` app for this use (`ci_use` = `hub-access`). Every check fails closed,
 * and an exchange never claims a Hub: it is refused until the Hub has an operator.
 */
import { extractDeviceSlug } from '@ci-hub/common/types';
import { HttpException, HttpStatus, Injectable } from '@nestjs/common';
import { decodeJwt } from 'jose';
import { TranslatableError } from '@/common/error/translatable-error';
import { envSwitchValue } from '@/common/helpers/env-switch';
import { ConfigurationService } from '@/core/config/configuration.service';
import { LoggerService } from '@/core/logger/logger.service';
import { isDatabaseUnavailableError } from '@/modules/api-keys/api-key.errors';
import { ApiKeyService, isHubApiKeyShaped } from '@/modules/api-keys/api-key.service';
import { POOL_SCOPE } from '@/modules/api-keys/api-key.scopes';
import { RegistrationService } from '@/modules/registration/registration.service';
import { UserRepository } from '@/modules/user/user.repository';
import { AuthService } from './auth.service';
import { type POOL_ACCESS_ERROR_CODES, PoolAccessKeyBody, type PoolAccessKeyDto } from './dto/pool-access.dto';
import { applianceAudienceFor, HUB_ACCESS_TOKEN_USE, isIssuedToClient, verifyPortalIdToken } from './portal-token';

/** The Portal app whose tokens are exchanged for a pool key. */
export const HUB_ACCESS_CLIENT_ID = 'companion-hub-client';
/** `ci_use` on a token Portal issued for this exchange. Defined beside the verifier, which reads it too. */
export { HUB_ACCESS_TOKEN_USE };
export const POOL_KEY_LIFETIME_DAYS = 180;
/** Where on this Hub the key is used. */
export const POOL_API_PATH = '/api/inference/pool';

export type PoolAccessErrorCode = (typeof POOL_ACCESS_ERROR_CODES)[number];

/** The status each code comes with. The DTO lists the same codes, so a new one has to be in both. */
export const REFUSAL_STATUS: Record<PoolAccessErrorCode, HttpStatus> = {
  invalid_request: HttpStatus.BAD_REQUEST,
  invalid_token: HttpStatus.UNAUTHORIZED,
  org_access_disabled: HttpStatus.FORBIDDEN,
  email_not_verified: HttpStatus.FORBIDDEN,
  not_org_member: HttpStatus.FORBIDDEN,
  hub_not_ready: HttpStatus.CONFLICT,
  rate_limited: HttpStatus.TOO_MANY_REQUESTS,
  membership_unavailable: HttpStatus.SERVICE_UNAVAILABLE,
  key_store_unavailable: HttpStatus.SERVICE_UNAVAILABLE,
};

/** A refusal the route answers as `{ error: { code, message } }` with the status of its code. */
export class PoolAccessRefusal extends Error {
  readonly status: HttpStatus;

  constructor(
    readonly code: PoolAccessErrorCode,
    message: string,
    readonly retryAfter?: string,
  ) {
    super(message);
    this.status = REFUSAL_STATUS[code];
  }
}

/** `HUB_ORG_ACCESS=off` (or `0`/`false`) stops this Hub issuing pool keys. Read per request. */
export function orgAccessEnabled(env: Record<string, string | undefined> = process.env): boolean {
  const raw = envSwitchValue(env.HUB_ORG_ACCESS)?.toLowerCase();
  return !(raw === 'off' || raw === '0' || raw === 'false');
}

const notMember = () => new PoolAccessRefusal('not_org_member', 'This account is not a member of the organization this Hub belongs to.');

const hubNotReady = () => new PoolAccessRefusal('hub_not_ready', 'This Hub is not paired to an organization with an operator yet.');

const membershipUnavailable = (portalRejected?: boolean) =>
  new PoolAccessRefusal(
    'membership_unavailable',
    portalRejected
      ? "Companion Portal is refusing this Hub's device key. Pair the Hub again."
      : 'Organization membership could not be checked. Try again in a moment.',
  );

@Injectable()
export class PoolAccessService {
  /** The last key replacement queued. Replacing is a list, a delete and a create, so one runs at a time. */
  private replacing: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly config: ConfigurationService,
    private readonly registration: RegistrationService,
    private readonly users: UserRepository,
    private readonly auth: AuthService,
    private readonly apiKeys: ApiKeyService,
    private readonly logger: LoggerService,
  ) {}

  /** Exchange a Portal token for a pool key, replacing an earlier one this person made for the same client. */
  issueKey(token: string | null, body: unknown): Promise<PoolAccessKeyDto> {
    return this.answeringDatabaseOutage(() => this.exchange(token, body));
  }

  /** Delete the pool key that was presented. */
  removeKey(token: string | null): Promise<void> {
    return this.answeringDatabaseOutage(() => this.remove(token));
  }

  private async exchange(token: string | null, body: unknown): Promise<PoolAccessKeyDto> {
    if (!orgAccessEnabled()) {
      throw new PoolAccessRefusal('org_access_disabled', 'Organization access is turned off on this Hub.');
    }
    if (!token) {
      throw new PoolAccessRefusal('invalid_token', 'Send the access token from Companion Portal as `Authorization: Bearer <token>`.');
    }

    const hub = await this.pairedHub();
    const person = await this.verifyToken(token, hub.portalUrl, hub.deviceId);
    const parsed = PoolAccessKeyBody.schema.safeParse(body ?? {});
    if (!parsed.success) {
      throw new PoolAccessRefusal('invalid_request', '`clientName` must be 1 to 64 printable characters.');
    }
    const { clientName } = parsed.data;
    const operator = await this.admit(person);

    const expiresAt = new Date(Date.now() + POOL_KEY_LIFETIME_DAYS * 24 * 60 * 60 * 1000).toISOString();
    const created = await this.replaceKey(operator.id, clientName, expiresAt);
    this.logger.info('Organization access: pool key issued', created.id, `user=${operator.id}`);

    return {
      apiKey: created.key,
      keyId: created.id,
      keyPrefix: created.prefix,
      expiresAt,
      poolPath: POOL_API_PATH,
      hub: { deviceId: hub.deviceId, name: hub.name },
    };
  }

  private async remove(token: string | null): Promise<void> {
    const key = token && isHubApiKeyShaped(token) ? await this.apiKeys.resolve(token, POOL_SCOPE) : null;
    if (!key) {
      throw new PoolAccessRefusal('invalid_token', 'Send a pool key of this Hub as `Authorization: Bearer <key>`.');
    }
    await this.apiKeys.revoke(key.id);
  }

  /** A database the Hub cannot use is a refusal in this route's shape, which the caller can retry. */
  private async answeringDatabaseOutage<T>(work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (error) {
      if (error instanceof PoolAccessRefusal || error instanceof HttpException || !isDatabaseUnavailableError(error)) {
        throw error;
      }
      this.logger.warn('Organization access: the key store could not be reached');
      throw new PoolAccessRefusal('key_store_unavailable', 'This Hub could not reach its key store. Try again in a moment.');
    }
  }

  /** This Hub, when it is paired to an organization and has an operator; otherwise a refusal. */
  private async pairedHub() {
    const portalUrl = (this.config.get('ciCloudUrl') || '').replace(/\/+$/, '');
    const [deviceId, registration, operators] = await Promise.all([
      this.registration.getDeviceId(),
      this.registration.getDeviceRegistrationInfo(),
      this.users.getOperators(),
    ]);
    if (!portalUrl || !deviceId || !registration?.id || operators.length === 0) {
      throw hubNotReady();
    }

    return { portalUrl, deviceId, name: extractDeviceSlug(registration.hubSubdomain, registration.slug) ?? deviceId };
  }

  /** The person a token names, when Portal issued it for this exchange and this Hub. */
  private async verifyToken(token: string, portalUrl: string, deviceId: string) {
    const audience = applianceAudienceFor(deviceId);
    const claims = await verifyPortalIdToken(token, { publicCiCloudUrl: portalUrl, audiences: [audience] });
    // Read from the token whose signature, issuer and audience were just verified.
    const payload = claims ? decodeJwt(token) : null;
    const audiences = [payload?.aud].flat();
    if (
      !claims?.email ||
      typeof payload?.exp !== 'number' ||
      audiences.length !== 1 ||
      audiences[0] !== audience ||
      !isIssuedToClient(claims, HUB_ACCESS_CLIENT_ID) ||
      payload.ci_use !== HUB_ACCESS_TOKEN_USE
    ) {
      this.logger.warn('Organization access refused: not a current Hub access token for this Hub');
      throw new PoolAccessRefusal('invalid_token', 'This token cannot be used on this Hub.');
    }
    if (!claims.emailVerified) {
      throw new PoolAccessRefusal('email_not_verified', 'Verify the email address of your Companion account first.');
    }

    return { issuer: claims.issuer || portalUrl, subject: claims.sub, email: claims.email };
  }

  /**
   * Admit the person as an operator, as a Portal sign-in does, so the check-in sweep covers them and
   * deletes their keys when they leave the organization. Membership is asked first and must answer
   * "member": an exchange is refused when Portal cannot be asked.
   */
  private async admit(person: { issuer: string; subject: string; email: string }) {
    const detail = await this.auth.resolvePairedOrgMembershipDetail(person.subject);
    if (detail.membership === 'unknown') {
      throw membershipUnavailable(detail.portalRejected);
    }
    if (detail.membership !== 'member') {
      throw notMember();
    }

    try {
      return await this.auth.admitHubPerson({ ...person, emailVerified: true }, { neverClaim: true });
    } catch (error) {
      // The sign-in path asks Portal again; say what it found in this route's words.
      const key = error instanceof TranslatableError ? (error.getResponse() as { message?: string }).message : undefined;
      if (key === 'AUTH_ERROR_NOT_ORG_MEMBER') {
        throw notMember();
      }
      if (key === 'AUTH_ERROR_HUB_NOT_CLAIMED') {
        throw hubNotReady();
      }
      if (key === 'AUTH_ERROR_ORG_CHECK_UNAVAILABLE' || key === 'AUTH_ERROR_PORTAL_REJECTED_HUB') {
        throw membershipUnavailable(key === 'AUTH_ERROR_PORTAL_REJECTED_HUB');
      }
      throw error;
    }
  }

  /** Delete the earlier key this person made for this client, then make the new one. */
  private replaceKey(userId: number, clientName: string, expiresAt: string) {
    const replaced = this.replacing.then(async () => {
      for (const key of await this.apiKeys.list()) {
        if (key.createdByUserId === userId && key.name === clientName && !key.managed && key.scopes.includes(POOL_SCOPE)) {
          await this.apiKeys.revoke(key.id);
        }
      }
      return this.apiKeys.create(clientName, { scopes: [POOL_SCOPE], capability: 'read', createdByUserId: userId, expiresAt });
    });
    // A replacement that fails must not fail the ones queued behind it.
    this.replacing = replaced.catch(() => undefined);
    return replaced;
  }
}
