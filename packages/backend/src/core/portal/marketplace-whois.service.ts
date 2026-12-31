import { TranslatableError } from '@/common/error/translatable-error';
import { extractAppUrn } from '@/common/helpers/app-helpers';
import { describeNetworkError } from '@/common/helpers/network-error';
import { DatabaseService } from '@/core/database/database.service';
import { app, whoisCache } from '@/core/database/drizzle/schema';
import { LoggerService } from '@/core/logger/logger.service';
import { FederatedIdentityRepository } from '@/modules/user/federated-identity.repository';
import { UserRepository } from '@/modules/user/user.repository';
import { RegistrationService } from '@/modules/registration/registration.service';
import { HttpStatus, Injectable } from '@nestjs/common';
import { PORT_EXPOSE_KIND } from '@ci-hub/common/schemas';
import type { AppUrn } from '@ci-hub/common/types';
import { and, eq, inArray } from 'drizzle-orm';
import type { Request } from 'express';

import {
  DEFAULT_MEMBER_ACTIONS,
  type HubAction,
  HUB_ACTIONS,
  HUB_CAPABILITY,
  isHubAction,
  MAX_WHOIS_APP_IDS,
  WHOIS_CACHE_TTL_MS,
} from './hub-actions';
import { type HubPrincipalFields, hubSessionOperatorUserId, isAppViewObserverPrincipal, isGrantExemptPrincipal } from './hub-session-operator';
import type { LifecycleActor } from './lifecycle-actor';
import { PORTAL_GRANT_DENIED_CODE, PortalClientService, type PortalWhoIsResponse } from './portal-client.service';
import { CI_MARKETPLACE_STORE_SLUG } from './portal.constants';
import { assertHubManageAllowed, type HubManageVerdict } from './hub-manage-verdict';
import { parseDbTimestampMs } from '@/common/helpers/db-timestamp';
import { linksForCurrentPortal } from '@/modules/user/portal-links';

export type GrantSurface = 'hub' | 'store';

/** Someone at an app's door: a person of this Hub, or a Portal subject whose token this Hub accepts. */
export type AppViewer = { userId: number } | { subject: string };

/** `unknown` when nothing answered for this person: the Portal is down, the Hub isn't paired, or the app isn't licensed. */
export type AppViewVerdict = 'allowed' | 'refused' | 'unknown';

/**
 * Verbs a logged-in operator may use on a port-expose row without a Portal grant. Removing one takes the
 * role that adding one takes ({@link MarketplaceWhoIsService.assertSessionMaySharePort}).
 *
 * `configure` stays off this list too. The exposure editor is its own route and
 * does not consult WhoIs. The shared configure routes (`update-config`, Hub
 * access rotation) apply a catalog form, and a pass here would let that form
 * rewrite the row. `install`, `update`, `reset`, `restart`, `backup`, and
 * `restore` have no port-expose path and would run the catalog lifecycle.
 */
const PORT_EXPOSE_ACTIONS: readonly HubAction[] = ['view', 'start', 'stop'];

/** The app row stores config as jsonb, so `kind` is checked before it is treated as a port expose. */
function storedConfigIsPortExpose(config: unknown): boolean {
  return typeof config === 'object' && config !== null && 'kind' in config && config.kind === PORT_EXPOSE_KIND;
}

type CachedWhoIs = {
  can: HubAction[];
  version: number;
  cachedAt: string;
};

/**
 * What a role lookup found. `unlinked` (no Portal identity) and `no-organization` (this Hub isn't
 * paired, or its registration can't be read) mean there was no role to ask about; `unknown` means
 * the Portal was asked and couldn't answer.
 */
type ManagingRoleVerdict = 'manager' | 'not-manager' | 'unlinked' | 'no-organization' | 'unknown';

/**
 * How long the Hub-wide routes keep an owner's or admin's yes. One AI settings save is several guarded
 * requests, and each would wait on the Portal. A demotion counts once it runs out; a no or a failure
 * is never kept.
 */
const HUB_MANAGER_KEPT_MS = 60_000;

/**
 * Hub UX cache of Portal org app grants (WhoIs / CapMap).
 *
 * Not commerce. A modified Hub can skip this. Portal POST install and
 * `app_entitlement` remain the gates. Device-key WhoIs names the operator
 * by federated `subject`. It also names this device's own `organizationId`,
 * which is not an identity claim: a Portal with the narrowing honours it only
 * when it is one of the organizations this device is registered to now, so it
 * chooses among the device's own registrations and can reach no other tenant.
 * A Portal that predates the narrowing ignores it and lists every organization
 * the subject shares with this device; there `pickOrg`'s match is what keeps
 * grants to our own tenant, so that match is not redundant.
 */
@Injectable()
export class MarketplaceWhoIsService {
  private readonly loggedUnlinked = new Set<number>();
  private readonly loggedOrgUnresolved = new Set<string>();
  /** When each Hub-wide yes runs out, by person, Portal identity and organization. See `HUB_MANAGER_KEPT_MS`. */
  private readonly hubManagerUntil = new Map<string, number>();

  constructor(
    private readonly portal: PortalClientService,
    private readonly database: DatabaseService,
    private readonly logger: LoggerService,
    private readonly federatedIdentities: FederatedIdentityRepository,
    private readonly registration: RegistrationService,
    private readonly users: UserRepository,
  ) {}

  async assertSessionAction(req: Request, appUrn: AppUrn, action: HubAction, surface: GrantSurface = 'hub'): Promise<void> {
    await this.assertSessionActions(req, [appUrn], action, surface);
  }

  /**
   * Assert the grant over a whole set of apps in ONE WhoIs round trip. Asserting
   * app-by-app in a loop costs a Portal request (and a federated-identity read) per
   * app, which `canMap` already batches at `MAX_WHOIS_APP_IDS`.
   *
   * Throws on the first app the operator is refused, so callers that must not touch
   * anything on a partial refusal get all-or-nothing by construction.
   */
  async assertSessionActions(req: Request, appUrns: AppUrn[], action: HubAction, surface: GrantSurface = 'hub'): Promise<void> {
    if (appUrns.length === 0) {
      return;
    }

    const userId = hubSessionOperatorUserId(req);

    if (userId == null) {
      // No person is not automatically "allow": the exemption is a named principal,
      // not the absence of a session. See `isGrantExemptPrincipal`.
      if (isGrantExemptPrincipal(req)) {
        return;
      }

      // `view` only: a `qa:read` key may read an app's status and nothing else. See `isAppViewObserverPrincipal`.
      if (action === 'view' && isAppViewObserverPrincipal(req)) {
        return;
      }

      this.logUnrecognisedPrincipal(req, action);
      // No `app` param: the message interpolates only `action`, and `extractAppUrn`
      // throws a bare `Error` (a 500) on a urn `castAppUrn` let through, such as `x:`.
      throw new TranslatableError('APP_ACTION_GRANT_DENIED', { action }, HttpStatus.FORBIDDEN);
    }

    const map = await this.canMap(userId, appUrns, surface, action);
    for (const appUrn of appUrns) {
      // `null` (WhoIs missed, no fresh cache) is a refusal: these callers mutate.
      if (map.get(appUrn)?.includes(action) !== true) {
        throw new TranslatableError('APP_ACTION_GRANT_DENIED', { action, app: extractAppUrn(appUrn).appName }, HttpStatus.FORBIDDEN);
      }
    }
  }

  /**
   * The apps in `appUrns` the operator may `action`, dropping the rest. For a caller
   * that acts on a set it did not name — a sweep, a repair-all — where refusing the
   * whole request over one ungranted app would put the remedy permanently out of
   * reach. Callers acting on a NAMED set want `assertSessionActions` instead: there
   * the operator chose the apps, so silently skipping one would be a lie.
   *
   * Fails CLOSED, unlike `filterSessionByView`: these callers mutate, so an app whose
   * grant could not be resolved is dropped rather than swept along.
   */
  async filterSessionByAction(req: Request, appUrns: AppUrn[], action: HubAction, surface: GrantSurface = 'hub'): Promise<AppUrn[]> {
    if (appUrns.length === 0) {
      return appUrns;
    }

    const userId = hubSessionOperatorUserId(req);

    if (userId == null) {
      // Exempt principals sweep everything, as before; an unrecognised one sweeps
      // nothing. See `isGrantExemptPrincipal`.
      if (isGrantExemptPrincipal(req)) {
        return appUrns;
      }

      this.logUnrecognisedPrincipal(req, action);
      return [];
    }

    const map = await this.canMap(userId, appUrns, surface, action);
    return appUrns.filter((appUrn) => map.get(appUrn)?.includes(action) === true);
  }

  async filterSessionByView<T>(req: Request, items: T[], urnOf: (item: T) => string | undefined, surface: GrantSurface): Promise<T[]> {
    if (items.length === 0) {
      return items;
    }

    const userId = hubSessionOperatorUserId(req);

    if (userId == null) {
      // Fails open even for an unrecognised principal, unlike the action variants
      // above: hiding a row from a read is how an operator loses sight of an app
      // they own.
      return items;
    }

    const urns = items.map((item) => urnOf(item)).filter((urn): urn is AppUrn => urn?.includes(':') ?? false);
    const map = await this.canMap(userId, urns, surface, 'view');
    return items.filter((item) => {
      const urn = urnOf(item);
      if (!urn) {
        return true;
      }
      const can = map.get(urn);
      // Unknown (Portal down, no fresh cache): keep the row so an outage
      // does not empty the house. Known empty `can` still hides.
      if (can == null) {
        return true;
      }
      return can.includes('view');
    });
  }

  /**
   * What the person behind a request may do to each app, for deciding what a read shows them and what the
   * UI offers. One Portal question covers every catalog app. The rest go by the role the Hub stored
   * (`customAppActionsHint`), so no page waits on the Portal for them. Every action still asks fresh.
   *
   * `null` is an app whose grant could not be read. A caller that lists apps shows it, as
   * {@link filterSessionByView} does, without what takes more than `view`.
   */
  async sessionAppActions(req: Request, appUrns: AppUrn[]): Promise<Map<AppUrn, HubAction[] | null>> {
    const unique = [...new Set(appUrns)];
    const userId = hubSessionOperatorUserId(req);

    if (userId == null) {
      const everyApp: HubAction[] | null = isGrantExemptPrincipal(req) ? [...HUB_ACTIONS] : isAppViewObserverPrincipal(req) ? ['view'] : null;
      return new Map(unique.map((urn) => [urn, everyApp]));
    }

    const catalog = unique.filter((urn) => extractAppUrn(urn).appStoreId === CI_MARKETPLACE_STORE_SLUG);
    const [granted, byRole] = await Promise.all([
      catalog.length > 0 ? this.canMap(userId, catalog, 'hub', 'view') : new Map<string, HubAction[] | null>(),
      catalog.length < unique.length ? this.customAppActionsHint(req) : [],
    ]);
    return new Map(unique.map((urn) => [urn, granted.has(urn) ? (granted.get(urn) ?? null) : byRole]));
  }

  /**
   * Whether the store listing for one app is shown.
   *
   * Same rule as `filterSessionByView`: an unknown grant stays visible, and a
   * known grant that omits `view` is refused. Callers still decide "not found"
   * from the catalog before asking, and they still refuse the private install
   * record on an unknown grant.
   */
  async catalogVisibility(req: Request, appUrn: AppUrn, surface: GrantSurface = 'store'): Promise<'visible' | 'refused'> {
    const userId = hubSessionOperatorUserId(req);

    if (userId == null) {
      return 'visible';
    }

    const can = (await this.canMap(userId, [appUrn], surface, 'view')).get(appUrn);
    if (can == null || can.includes('view')) {
      return 'visible';
    }

    return 'refused';
  }

  /** Whether seeing an app depends on a grant. Anyone signed in may see an app that isn't from the official store. */
  isViewGranted(appUrn: AppUrn): boolean {
    return extractAppUrn(appUrn).appStoreId === CI_MARKETPLACE_STORE_SLUG;
  }

  /**
   * Whether someone may open an app, for forward auth (`AppViewGate`): the `view` that
   * {@link assertSessionAction} asks for, telling a no from not knowing.
   *
   * With no linked Portal identity or no Portal there is no grant to ask, and the member fallback allows a
   * view. An empty grant for an app the organization has no licence for is not a no: everyone gets that,
   * the owner included. Nor is a 403 without the Portal's own code, which comes from a proxy before it.
   */
  async appView(viewer: AppViewer, appUrn: AppUrn): Promise<AppViewVerdict> {
    if (!this.isViewGranted(appUrn)) {
      return 'allowed';
    }

    const subject = await this.viewerSubject(viewer);
    if (!subject) {
      return 'allowed';
    }

    const organizationId = await this.deviceOrganizationId();
    if (!organizationId) {
      return 'unknown';
    }

    const slug = extractAppUrn(appUrn).appName;
    let response: Awaited<ReturnType<PortalClientService['whoisApps']>>;
    try {
      response = await this.portal.whoisApps({ subject, appIds: [slug], surface: 'hub', organizationId });
    } catch (error) {
      this.logger.warn(`Portal WhoIs failed: ${describeNetworkError(error)}`);
      return this.storedAppView(viewer, appUrn);
    }

    if (response === null) {
      return 'allowed';
    }
    if (response.status === 403 && response.code === PORTAL_GRANT_DENIED_CODE) {
      return 'refused';
    }
    if (response.status < 200 || response.status >= 300 || !response.body) {
      this.logger.warn(`Portal WhoIs returned HTTP ${response.status}`);
      return this.storedAppView(viewer, appUrn);
    }

    const org = this.pickOrg(response.body, organizationId);
    if (!org) {
      return 'refused';
    }
    const app = org.apps.find((candidate) => candidate.appId === slug);
    if (!app || app.entitled === false) {
      return 'unknown';
    }

    const can = this.canFromApp(app);
    await this.writeCache(subject, slug, can, org.version ?? 0);
    return can.includes('view') ? 'allowed' : 'refused';
  }

  /**
   * {@link appView} from the last answer this Hub stored, however old, for when the Portal can't be asked.
   * It only ever says no: a stored empty grant can also mean a missing licence, so an owner or admin,
   * whose grants nobody narrows, isn't refused by one.
   */
  async storedAppView(viewer: AppViewer, appUrn: AppUrn): Promise<AppViewVerdict> {
    const subject = await this.viewerSubject(viewer);
    const stored = subject ? await this.readCache(subject, extractAppUrn(appUrn).appName) : null;
    if (!stored || stored.can.includes('view')) {
      return 'unknown';
    }

    const role = 'userId' in viewer ? (await this.users.getUserDtoById(viewer.userId))?.orgRole : null;
    return role === 'owner' || role === 'admin' ? 'unknown' : 'refused';
  }

  private async viewerSubject(viewer: AppViewer): Promise<string | null> {
    if ('subject' in viewer) {
      return viewer.subject;
    }
    const subject = await this.portalSubject(viewer.userId);
    if (!subject) {
      this.logUnlinked(viewer.userId);
    }
    return subject;
  }

  /**
   * Whether this operator is an owner or admin of this device's organization —
   * what changing which custom domain an app serves takes (R2-HUBDOMAINS-1).
   *
   * ⚠ A CUSTOM DOMAIN IS THE ORGANIZATION'S, NOT THE APP'S. In the portal,
   * connecting or retargeting one takes `MANAGING_ROLES`. Through the Hub it
   * took `configure` on any one app — which `DEFAULT_GRANTS` handed every member
   * — and the takeover "confirmation" was a form field ticked by the person
   * asking. So any member could move the org's production hostname onto an app
   * of their choosing.
   *
   * The role comes from the same WhoIs answer the grants do, for this device's
   * own organization (named in the request, matched by `pickOrg`), fresh — never
   * from the grant cache — and every way of not knowing it is a `false`: no
   * linked Portal subject, no organization of our own to name (the Portal is not
   * asked), no Portal configured, WhoIs down or answering non-2xx, or an org that
   * did not say. A custom domain cannot be bound without the Portal anyway. Who
   * the operator is, and that a named exempt principal needs no role, is the
   * lifecycle actor's to say (`lifecycleActor`); the service decides from that.
   */
  async hasManagingRole(userId: number, appUrn: AppUrn): Promise<boolean> {
    return this.readManagingRole(userId, appUrn, 'custom_domain');
  }

  /**
   * Whether this operator is an owner or admin of this device's organization,
   * asked about no app at all — for a decision no single app owns, such as who
   * may give an API key full capability.
   *
   * ⚠ IT NEEDS A PORTAL THAT ANSWERS A ROLE-ONLY DEVICE WHOIS. One that predates
   * it refuses an empty `appIds`, and that refusal is a `false` here like every
   * other way of not knowing: nobody but a grant-exempt principal gets the
   * answer "yes" until the Portal can give it.
   */
  async isOrgManager(userId: number): Promise<boolean> {
    return this.readManagingRole(userId, null, 'api_key_full');
  }

  /**
   * The role question both ask, and a change to a custom app (`localAppGrants`), about `appUrn` or, when
   * it is `null`, about no app: fresh, from this device's own organization, and `false` whenever it
   * cannot be answered. `knownSubject` is a Portal subject the caller already read, so it is not read twice.
   */
  private async readManagingRole(
    userId: number,
    appUrn: AppUrn | null,
    purpose: 'custom_domain' | 'api_key_full' | 'custom_app',
    knownSubject?: string,
  ): Promise<boolean> {
    return (await this.managingRoleVerdict(userId, appUrn, purpose, knownSubject)) === 'manager';
  }

  /** {@link readManagingRole}, saying why the answer isn't "manager". */
  private async managingRoleVerdict(
    userId: number,
    appUrn: AppUrn | null,
    purpose: 'custom_domain' | 'api_key_full' | 'custom_app' | 'hub_manage',
    knownSubject?: string,
  ): Promise<ManagingRoleVerdict> {
    // The identity read and the urn split inside the `try` too: a database error, or a urn
    // `extractAppUrn` rejects, is another way of not knowing, not a 500.
    try {
      const subject = knownSubject ?? (await this.portalSubject(userId));

      if (!subject) {
        this.logUnlinked(userId);
        return 'unlinked';
      }

      const appIds = appUrn === null ? [] : [extractAppUrn(appUrn).appName];
      const organizationId = await this.deviceOrganizationId();

      // With no organization of our own there is no answer a role could be read from, so the Portal is not asked.
      if (!organizationId) {
        // An unpaired Hub is set up through the Hub-wide routes, which decide this case without a role; no warning there.
        if (purpose !== 'hub_manage') {
          this.logger.warn(`${purpose}_role_unverified userId=${userId} status=no-organization`);
        }
        return 'no-organization';
      }

      const keptKey = purpose === 'hub_manage' ? `${userId}:${subject}:${organizationId}` : null;
      if (keptKey !== null && (this.hubManagerUntil.get(keptKey) ?? 0) > Date.now()) {
        return 'manager';
      }

      const response = await this.portal.whoisApps({ subject, appIds, surface: 'hub', organizationId });

      if (!response?.body || response.status < 200 || response.status >= 300) {
        // Refused all the same, but an owner turned away by an outage reads "owner or admin only", so the log says why.
        this.logger.warn(`${purpose}_role_unverified userId=${userId} status=${response ? response.status : 'no-portal'}`);
        return 'unknown';
      }

      const role = this.pickOrg(response.body, organizationId)?.user?.role;

      if (role !== 'owner' && role !== 'admin') {
        return 'not-manager';
      }
      if (keptKey !== null) {
        this.keepHubManager(keptKey);
      }
      return 'manager';
    } catch (error) {
      this.logger.warn(`Could not read the organization role (${purpose}): ${describeNetworkError(error)}`);
      return 'unknown';
    }
  }

  private keepHubManager(key: string): void {
    const now = Date.now();
    for (const [other, until] of this.hubManagerUntil) {
      if (until <= now) {
        this.hubManagerUntil.delete(other);
      }
    }
    this.hubManagerUntil.set(key, now + HUB_MANAGER_KEPT_MS);
  }

  /**
   * Whether the person behind a request may change what applies to the whole Hub (its settings, keys,
   * AI providers, updates, pool, app stores, registration and factory reset) or read the Hub's own
   * log.
   *
   * The operator who claimed this Hub may, whatever their organization role, without asking the
   * Portal: the person who set the Hub up keeps it (`isClaimingOperator`). Anyone else follows their
   * role, asked of the Portal, never from the role stored at sign-in: an owner or admin may (a yes is
   * kept for a minute, `HUB_MANAGER_KEPT_MS`), a member may not, and a role that can't be read is
   * `unknown`, which refuses. Someone with no role to ask about (this Hub isn't paired, or they have
   * no linked Portal identity) is refused, as `customAppGrant` gives an unlinked operator no
   * role-gated right.
   *
   * The CLI and the host-local key are admitted by name: both prove access to the box. Every other
   * principal is refused, the Portal push included, which only brokers app installs.
   */
  async hubManageVerdict(req: HubPrincipalFields): Promise<HubManageVerdict> {
    switch (req.hubPrincipal) {
      case 'cli':
      case 'host-local':
        return 'allowed';
      case 'session':
        break;
      default:
        // All the caller sees is a 403, so the log names the principal that was turned away.
        this.logger.warn(`hub_manage_refused principal=${req.hubPrincipal ?? 'none'}`);
        return 'refused';
    }

    const userId = hubSessionOperatorUserId(req);
    if (userId == null) {
      return 'refused';
    }

    return this.hubManageVerdictFor(userId);
  }

  /**
   * {@link hubManageVerdict} for a person named by id rather than by a request: the claiming operator
   * may, anyone else follows their role, asked of the Portal now. An MCP key asks it about the person who
   * created the key, on every Hub-wide tool call.
   */
  async hubManageVerdictFor(userId: number): Promise<HubManageVerdict> {
    if (await this.isClaimingOperator(userId)) {
      return 'allowed';
    }

    return this.hubManageRoleVerdict(userId);
  }

  /** The organization-role half of {@link hubManageVerdict}, for anyone but the claiming operator. */
  private async hubManageRoleVerdict(userId: number): Promise<HubManageVerdict> {
    switch (await this.managingRoleVerdict(userId, null, 'hub_manage')) {
      case 'manager':
        return 'allowed';
      case 'unknown':
        return 'unknown';
      default:
        // A member, or nobody whose role could be read.
        return 'refused';
    }
  }

  /**
   * {@link hubManageVerdict}, or, when the Portal can't say, the verdict from the role this Hub stored
   * for the person ({@link storedHubManageVerdict}, read as {@link hubManageHint} reads it).
   *
   * For pairing a registered Hub again. A Hub whose device key the Portal rejects learns nobody's
   * role from it. Pairing again is how that Hub recovers.
   */
  async hubManageVerdictForRePairing(req: HubPrincipalFields): Promise<HubManageVerdict> {
    const verdict = await this.hubManageVerdict(req);
    const userId = hubSessionOperatorUserId(req);

    if (verdict !== 'unknown' || userId == null) {
      return verdict;
    }

    return this.storedHubManageVerdict(userId, req.user?.orgRole);
  }

  /** Refuse a request {@link hubManageVerdict} doesn't allow: 403 for a no, 503 when the Portal couldn't say. */
  async assertSessionMayManageHub(req: HubPrincipalFields): Promise<void> {
    assertHubManageAllowed(await this.hubManageVerdict(req));
  }

  /**
   * {@link hubManageVerdict} for the UI, answered without a Portal call when it can be
   * ({@link storedHubManageVerdict}). With no role stored, the Portal is asked now. Only the UI reads
   * this; every route that changes the Hub still asks the Portal fresh.
   */
  async hubManageHint(req: HubPrincipalFields): Promise<boolean> {
    const userId = hubSessionOperatorUserId(req);

    if (userId == null) {
      return (await this.hubManageVerdict(req)) === 'allowed';
    }

    const stored = await this.storedHubManageVerdict(userId, req.user?.orgRole);
    if (stored !== 'unknown') {
      return stored === 'allowed';
    }

    return (await this.hubManageRoleVerdict(userId)) === 'allowed';
  }

  /**
   * {@link storedHubManageVerdict} for a person named by id, such as the person who created an API key,
   * with the role read from their row. The Settings key list and the MCP `tools/list` read it, so neither
   * waits on the Portal; a Hub-wide tool call still asks fresh ({@link hubManageVerdictFor}). Someone
   * whose access was revoked is refused whatever role is still stored for them.
   */
  async storedHubManageVerdictFor(userId: number): Promise<HubManageVerdict> {
    let stored: { orgRole?: string | null; accessStatus?: string } | undefined;

    try {
      stored = await this.users.getUserDtoById(userId);
    } catch (error) {
      this.logger.warn(`Could not read the organization role (hub_manage): ${describeNetworkError(error)}`);
      return 'unknown';
    }

    if (stored?.accessStatus === 'revoked') {
      return 'refused';
    }

    return this.storedHubManageVerdict(userId, stored?.orgRole);
  }

  /**
   * {@link hubManageVerdict} from the Hub's own records, with no Portal call. The claiming operator is
   * read from the database. Anyone else's role is the one the Hub stored at sign-in or at the
   * membership check (`user.orgRole`), as for {@link customAppActionsHint}. A stored owner or admin role
   * counts only where the routes can read one: a linked person on a paired Hub. `unknown` when no role is
   * stored for someone the Portal could be asked about, or when the records can't be read.
   */
  private async storedHubManageVerdict(userId: number, storedRole: string | null | undefined): Promise<HubManageVerdict> {
    // A database blip must leave this `unknown`, not mark a key's creator as refused. So the claimer is
    // read with `readIsClaimingOperator`, which throws where `isClaimingOperator` answers "not them": a
    // claimer stored as a member would otherwise lose their keys' Hub-wide tools on a failed read.
    try {
      if (await this.readIsClaimingOperator(userId)) {
        return 'allowed';
      }

      if (storedRole === 'member') {
        return 'refused';
      }

      // With no role to read, the routes refuse anyone but the claiming operator. The registration is
      // read here rather than through `deviceOrganizationId`, which reads a failed read as "unpaired".
      if (!(await this.portalSubject(userId)) || !(await this.registration.getDeviceRegistrationInfo())?.id) {
        return 'refused';
      }
    } catch (error) {
      this.logger.warn(`Could not read the organization role (hub_manage): ${describeNetworkError(error)}`);
      return 'unknown';
    }

    return storedRole === 'owner' || storedRole === 'admin' ? 'allowed' : 'unknown';
  }

  /**
   * Whether this person claimed the Hub: the oldest operator row (`UserRepository.getFirstOperator`),
   * the one `createFirstOperator` writes when the Hub is claimed and the CLI and host-local key act as.
   * A factory reset truncates the user table and every session with it, and only a Hub with no
   * operator can be claimed, so the next claimer takes this over and the old one, signing in again,
   * gets a new row like anyone else.
   *
   * `false` when the operator rows can't be read. `false` too for a claimer whose access was revoked
   * (`AuthService.revokeOperator`, after the Portal removed them from the organization): they can't
   * sign in, so the keys they created must not keep the claimer's pass on the Hub-wide MCP tools.
   * Also asked by who may give an API key full capability.
   */
  async isClaimingOperator(userId: number): Promise<boolean> {
    try {
      return await this.readIsClaimingOperator(userId);
    } catch (error) {
      this.logger.warn(`Could not read this Hub's first operator: ${describeNetworkError(error)}`);
      return false;
    }
  }

  /** {@link isClaimingOperator}, throwing when the operator rows can't be read. */
  private async readIsClaimingOperator(userId: number): Promise<boolean> {
    const first = await this.users.getFirstOperator();
    return first?.id === userId && first.accessStatus !== 'revoked';
  }

  /**
   * The person whose grants filter a sweep over apps the caller did not name, or
   * `undefined` for an exempt principal, which sweeps everything.
   *
   * The `*-all` lifecycle routes cannot use `filterSessionByAction` — they choose
   * their own set from the app table — so they resolve the operator here instead of
   * reading `hubSessionOperatorUserId` directly, which would read an unrecognised
   * principal as "no person to check, allow" all over again.
   */
  sweepOperatorUserId(req: HubPrincipalFields, action: HubAction): number | undefined {
    const userId = hubSessionOperatorUserId(req);

    if (userId == null && !isGrantExemptPrincipal(req)) {
      this.logUnrecognisedPrincipal(req, action);
      throw new TranslatableError('APP_ACTION_GRANT_DENIED', { action }, HttpStatus.FORBIDDEN);
    }

    return userId;
  }

  /**
   * The lifecycle actor a request speaks for, or a 403 when it names none.
   *
   * Built on {@link sweepOperatorUserId}, which already refuses an unrecognised
   * principal: a session person becomes an `operator`, a grant-exempt principal
   * an `exempt`. The service then gates on the actor, so HTTP is no longer the
   * only transport that is checked.
   */
  lifecycleActor(req: HubPrincipalFields, action: HubAction): LifecycleActor {
    const userId = this.sweepOperatorUserId(req, action);

    if (userId != null) {
      return { kind: 'operator', userId };
    }

    // Only a grant-exempt principal is left, and each is named: one added to
    // `isGrantExemptPrincipal` later is refused here until it is named too,
    // rather than passing as another.
    switch (req.hubPrincipal) {
      case 'portal-device':
      case 'cli':
      case 'host-local':
        return { kind: 'exempt', principal: req.hubPrincipal };
      default:
        this.logUnrecognisedPrincipal(req, action);
        throw new TranslatableError('APP_ACTION_GRANT_DENIED', { action }, HttpStatus.FORBIDDEN);
    }
  }

  /**
   * A gated route reached with no recognised principal is a middleware bug, not a
   * grant verdict. The caller only ever sees a 403, so say which it was in the log.
   */
  private logUnrecognisedPrincipal(req: HubPrincipalFields, action: HubAction): void {
    this.logger.warn(`whois_unrecognised_principal principal=${req.hubPrincipal ?? 'none'} action=${action}`);
  }

  async has(userId: number, appUrn: AppUrn, action: HubAction, surface: GrantSurface = 'hub'): Promise<boolean> {
    const map = await this.canMap(userId, [appUrn], surface, action);
    return map.get(appUrn)?.includes(action) === true;
  }

  /**
   * `null` can means WhoIs missed and there is no fresh cache (fail closed on mutate, fail open on list).
   * `action` is the one verb the caller checks: changing a custom app takes a role lookup a view does not.
   */
  private async canMap(userId: number, appUrns: AppUrn[], surface: GrantSurface, action: HubAction): Promise<Map<string, HubAction[] | null>> {
    const unique = [...new Set(appUrns)];
    // Resolved on this Hub, never from the name alone, and never written into
    // the WhoIs cache: that cache is keyed by app name, which a catalog app can
    // share.
    const local = await this.localAppGrants(userId, unique, action);
    const rest = unique.filter((urn) => !local.has(urn));

    if (rest.length === 0) {
      return local;
    }

    const subject = await this.portalSubject(userId);

    if (!subject) {
      this.logUnlinked(userId);
      const out = new Map<string, HubAction[] | null>(rest.map((urn) => [urn, [...DEFAULT_MEMBER_ACTIONS]]));
      for (const [urn, can] of local) {
        out.set(urn, can);
      }
      return out;
    }

    const slugs = rest.map((urn) => extractAppUrn(urn).appName);
    const bySlug = await this.whoisSlugs(subject, slugs, surface);
    const out = new Map<string, HubAction[] | null>();
    for (const urn of rest) {
      const slug = extractAppUrn(urn).appName;
      const can = bySlug.get(slug);
      out.set(urn, can === undefined ? [] : can);
    }
    for (const [urn, can] of local) {
      out.set(urn, can);
    }
    return out;
  }

  /**
   * Apps in the `_user` store are made on this Hub: custom Docker apps and
   * port-expose workloads. They are not Portal catalog apps. WhoIs has no row
   * for them, and a missing catalog name is stored as no grants, which locked
   * everyone, the person who had just created the app included, out of it.
   *
   * So the Hub decides for every `_user` urn, and anyone signed in may view
   * one. A port-expose row also gets `PORT_EXPOSE_ACTIONS`, and `uninstall` for
   * whoever may remove a custom app. Every other change
   * to a `_user` app (start, stop, uninstall, configure and the rest) takes an
   * organization owner or admin, asked of the Portal as `hasManagingRole` asks
   * it, and a role that cannot be read refuses the change. The one exception
   * is an operator with no linked Portal identity: see `customAppGrant`. A
   * catalog app that shares the name still goes to WhoIs, and nothing is
   * cached under the bare name.
   *
   * When the rows cannot be read, a port expose cannot be told from a custom
   * app, so only the view is granted.
   *
   * Apps from a store the operator added (any store but the official
   * `ci-marketplace`) are decided here too ({@link addedStoreAppGrants}): the
   * Portal's grants are for its catalog's apps, and it is asked by app name
   * alone, so such an app got no grants at all, its owner's included, or the
   * grants of the catalog app that shares its name.
   */
  private async localAppGrants(userId: number, urns: AppUrn[], action: HubAction): Promise<Map<AppUrn, HubAction[]>> {
    const out = await this.addedStoreAppGrants(userId, urns, action);
    const local = urns.filter((urn) => extractAppUrn(urn).appStoreId === '_user');
    if (local.length === 0) {
      return out;
    }

    const viewOnly = () => {
      for (const urn of local) out.set(urn, ['view']);
      return out;
    };

    // A view of any `_user` app needs neither the row nor a role, so the lists the UI polls cost nothing here.
    if (action === 'view') {
      return viewOnly();
    }

    const names = [...new Set(local.map((urn) => extractAppUrn(urn).appName))];
    let rows: Array<{ appName: string; config: unknown }> = [];
    try {
      rows = await this.database.db
        .select({ appName: app.appName, config: app.config })
        .from(app)
        .where(and(eq(app.appStoreSlug, '_user'), inArray(app.appName, names)));
    } catch (error) {
      this.logger.warn(`local_app_grant_lookup_failed: ${describeNetworkError(error)}`);
      return viewOnly();
    }

    const portExposeNames = new Set(rows.filter((row) => storedConfigIsPortExpose(row.config)).map((row) => row.appName));
    const [firstCustomApp] = local.filter((urn) => action === 'uninstall' || !portExposeNames.has(extractAppUrn(urn).appName));
    // The role is the organization's, not the app's, so one answer covers every custom app here.
    const customGrant = firstCustomApp === undefined ? [] : await this.customAppGrant(userId, firstCustomApp);
    const portExposeGrant: HubAction[] = customGrant.includes('uninstall') ? [...PORT_EXPOSE_ACTIONS, 'uninstall'] : [...PORT_EXPOSE_ACTIONS];
    for (const urn of local) {
      out.set(urn, portExposeNames.has(extractAppUrn(urn).appName) ? [...portExposeGrant] : [...customGrant]);
    }
    return out;
  }

  /**
   * What a person may do to an app from a store the operator added, decided on this Hub as for a custom
   * app ({@link customAppGrant}): anyone signed in may view it, and every other verb takes an organization
   * owner or admin, asked of the Portal fresh, with no app named (the role is the organization's). An
   * operator with no linked Portal identity keeps the member fallback, and a role that cannot be read
   * refuses the change.
   * Nothing goes into the WhoIs cache, which is keyed by app name.
   */
  private async addedStoreAppGrants(userId: number, urns: AppUrn[], action: HubAction): Promise<Map<AppUrn, HubAction[]>> {
    const out = new Map<AppUrn, HubAction[]>();
    const added = urns.filter((urn) => {
      const { appStoreId } = extractAppUrn(urn);
      return appStoreId !== '_user' && appStoreId !== CI_MARKETPLACE_STORE_SLUG;
    });
    if (added.length === 0) {
      return out;
    }

    // The same decision as for custom apps in general, about no app in particular (`customAppGrant`).
    const grant: HubAction[] = action === 'view' ? ['view'] : await this.customAppGrant(userId, null);
    for (const urn of added) {
      out.set(urn, [...grant]);
    }
    return out;
  }

  /**
   * What a person may do to a custom app when asked about a change: every Hub verb for an
   * organization owner or admin, and only the view for anyone else or when the Portal can't say.
   *
   * An operator with no linked Portal identity has no role to read. They keep the member fallback
   * every app gives them (`DEFAULT_MEMBER_ACTIONS`), as they had before custom apps were decided
   * here, so they can still start, stop and restart one but not remove or reconfigure it.
   *
   * `appUrn` only names the app in the role question. `null` asks about no app at all (a role-only
   * WhoIs), for a decision about custom apps in general, such as creating one.
   */
  private async customAppGrant(userId: number, appUrn: AppUrn | null): Promise<HubAction[]> {
    let subject: string | null;
    try {
      subject = await this.portalSubject(userId);
    } catch (error) {
      // A failed identity read is not knowing who this is, not "unlinked", so the change is refused.
      this.logger.warn(`Could not read the organization role (custom_app): ${describeNetworkError(error)}`);
      return ['view'];
    }

    if (!subject) {
      this.logUnlinked(userId);
      return [...DEFAULT_MEMBER_ACTIONS];
    }

    return (await this.readManagingRole(userId, appUrn, 'custom_app', subject)) ? [...HUB_ACTIONS] : ['view'];
  }

  /**
   * What this person may do to custom apps in general, decided as `localAppGrants` decides one app:
   * every Hub verb for an organization owner or admin, the member fallback for an operator with no
   * linked Portal identity, and only `view` for anyone else or when the role can't be read. Creating
   * a custom app takes `install` from this answer.
   */
  async customAppActionsFor(userId: number): Promise<HubAction[]> {
    return this.customAppGrant(userId, null);
  }

  /**
   * {@link customAppActionsFor} for the person behind a request. A named exempt principal (the CLI,
   * the host-local key, the Portal push) may do everything, as every grant gate lets it; a caller
   * that names no principal gets nothing.
   */
  async customAppActions(req: HubPrincipalFields): Promise<HubAction[]> {
    const userId = hubSessionOperatorUserId(req);

    if (userId == null) {
      return isGrantExemptPrincipal(req) ? [...HUB_ACTIONS] : [];
    }

    return this.customAppActionsFor(userId);
  }

  /**
   * What the UI should offer the person behind a request on a custom app, answered without a Portal
   * call. A linked operator's role is the one the Hub stored at sign-in and refreshes with the
   * membership check (`user.orgRole`); asking the Portal fresh took one to five seconds, and the custom
   * app page waited on it. When no role is stored, the Portal is asked now ({@link customAppActions}).
   *
   * Only the UI reads this. Every action still asks the Portal fresh (`localAppGrants`), so a role
   * changed in the last hour, or a Portal outage, can leave a button here that the Hub then refuses.
   */
  async customAppActionsHint(req: HubPrincipalFields): Promise<HubAction[]> {
    const userId = hubSessionOperatorUserId(req);

    if (userId == null) {
      return this.customAppActions(req);
    }

    let subject: string | null;
    try {
      subject = await this.portalSubject(userId);
    } catch (error) {
      this.logger.warn(`Could not read the organization role (custom_app): ${describeNetworkError(error)}`);
      return ['view'];
    }

    if (!subject) {
      this.logUnlinked(userId);
      return [...DEFAULT_MEMBER_ACTIONS];
    }

    switch (req.user?.orgRole) {
      case 'owner':
      case 'admin':
        return [...HUB_ACTIONS];
      case 'member':
        return ['view'];
      default:
        return this.customAppActionsFor(userId);
    }
  }

  /**
   * Refuse a request to create a custom app unless {@link customAppActions} grants `install`: only an
   * organization owner or admin may, and a role that can't be read is a refusal, as it is for a change.
   */
  async assertSessionMayCreateCustomApp(req: HubPrincipalFields): Promise<void> {
    await this.assertMayAddApps(req, 'CUSTOM_APP_CREATE_ROLE_REQUIRED');
  }

  /**
   * The same rule for sharing one of this machine's ports, and for changing how a port is shared. It can
   * put anything listening on the machine on the public web, with or without the Hub's sign-in.
   */
  async assertSessionMaySharePort(req: HubPrincipalFields): Promise<void> {
    await this.assertMayAddApps(req, 'PORT_EXPOSE_ROLE_REQUIRED');
  }

  private async assertMayAddApps(req: HubPrincipalFields, refusal: 'CUSTOM_APP_CREATE_ROLE_REQUIRED' | 'PORT_EXPOSE_ROLE_REQUIRED'): Promise<void> {
    if ((await this.customAppActions(req)).includes('install')) {
      return;
    }

    if (hubSessionOperatorUserId(req) == null) {
      this.logUnrecognisedPrincipal(req, 'install');
    }

    throw new TranslatableError(refusal, {}, HttpStatus.FORBIDDEN);
  }

  private async portalSubject(userId: number): Promise<string | null> {
    // The link the paired Portal issued, when there is one: it has never heard of another Portal's subject (#2178).
    const links = linksForCurrentPortal(await this.federatedIdentities.findByUserId(userId), this.portal.getPublicPortalUrl());
    const link = links[0];
    return link?.subject ?? null;
  }

  private logUnlinked(userId: number): void {
    if (this.loggedUnlinked.has(userId)) {
      return;
    }
    this.loggedUnlinked.add(userId);
    this.logger.warn(`whois_skipped_unlinked_operator userId=${userId}`);
  }

  /**
   * Warn once per distinct cause. `filterSessionByView` runs on the app lists
   * the UI polls, so a standing condition — an unregistered device, a subject
   * outside this device's organization — would otherwise write a line every
   * few seconds for as long as it lasts.
   */
  private warnOnce(key: string, message: string): void {
    if (this.loggedOrgUnresolved.has(key)) {
      return;
    }
    this.loggedOrgUnresolved.add(key);
    this.logger.warn(message);
  }

  private async whoisSlugs(subject: string, slugs: string[], surface: GrantSurface): Promise<Map<string, HubAction[] | null>> {
    const unique = [...new Set(slugs)];
    const out = new Map<string, HubAction[] | null>();

    for (let i = 0; i < unique.length; i += MAX_WHOIS_APP_IDS) {
      const batch = unique.slice(i, i + MAX_WHOIS_APP_IDS);
      const fetched = await this.fetchBatch(subject, batch, surface);
      for (const [slug, can] of fetched) {
        out.set(slug, can);
      }
    }

    return out;
  }

  private async fetchBatch(subject: string, slugs: string[], surface: GrantSurface): Promise<Map<string, HubAction[] | null>> {
    try {
      const organizationId = await this.deviceOrganizationId();

      /*
       * `null` is "this device's own organization could not be resolved" — not
       * "the organization granted nothing", and not worth a request: no answer
       * could be matched to it. Reading it as no grants would write an empty
       * `can` into the cache for every slug (poisoning it for the whole TTL, so
       * a later Portal outage serves the empty row as if it were fresh) and hand
       * callers `[]`, which `filterSessionByView` hides rather than failing
       * open. Unknown belongs on the same path as a WhoIs outage.
       */
      if (!organizationId) {
        return this.cacheFallback(subject, slugs);
      }

      const response = await this.portal.whoisApps({ subject, appIds: slugs, surface, organizationId });
      if (response === null) {
        return new Map(slugs.map((slug) => [slug, [...DEFAULT_MEMBER_ACTIONS]]));
      }

      if (response.status === 401) {
        return this.cacheFallback(subject, slugs);
      }

      if (response.status === 403) {
        const empty = new Map<string, HubAction[]>();
        for (const slug of slugs) {
          empty.set(slug, []);
          await this.writeCache(subject, slug, [], 0);
        }
        return empty;
      }

      if (response.status < 200 || response.status >= 300 || !response.body) {
        this.logger.warn(`Portal WhoIs returned HTTP ${response.status}`);
        return this.cacheFallback(subject, slugs);
      }

      const org = this.pickOrg(response.body, organizationId);
      const version = org?.version ?? 0;
      const bySlug = new Map<string, HubAction[]>();

      for (const app of org?.apps ?? []) {
        const can = this.canFromApp(app);
        bySlug.set(app.appId, can);
        await this.writeCache(subject, app.appId, can, version);
      }

      for (const slug of slugs) {
        if (!bySlug.has(slug)) {
          bySlug.set(slug, []);
          await this.writeCache(subject, slug, [], version);
        }
      }

      return bySlug;
    } catch (error) {
      this.logger.warn(`Portal WhoIs failed: ${describeNetworkError(error)}`);
      return this.cacheFallback(subject, slugs);
    }
  }

  /**
   * This device's own organization id, read before WhoIs is asked — the request
   * names it and the answer is matched against it — or `null` when it cannot be
   * learned: the registration read failed, or there is no organization id to
   * read. On `null` a caller takes its WhoIs-outage path without asking at all.
   *
   * ⚠ A FAILED READ IS "UNKNOWN", NOT AN ANSWER. A failed read once fell
   * through to an arbitrary pick of organization, so a transient failure to
   * learn our own identity silently widened every grant on the appliance. It
   * now ends here as `null`, before any Portal call, and logs as a failed read
   * rather than as a device with no organization.
   *
   * The paid app requests name the same organization (`MarketplaceEntitlementService`,
   * `ReposHelpers.downloadAppFiles`, `RegistryService`). On `null` they name none, since a device in
   * one organization needs no name and a tied one gets a refusal that says so.
   */
  async deviceOrganizationId(): Promise<string | null> {
    let registration: Awaited<ReturnType<RegistrationService['getDeviceRegistrationInfo']>>;

    try {
      registration = await this.registration.getDeviceRegistrationInfo();
    } catch (error) {
      this.warnOnce(
        'read-failed',
        `whois_org_unresolved: could not read this device's registration: ${error instanceof Error ? error.message : String(error)}`,
      );

      return null;
    }

    if (!registration?.id) {
      this.warnOnce('no-org-id', 'whois_org_unresolved: this device has no organization id');

      return null;
    }

    return registration.id;
  }

  /**
   * This device's organization from a WhoIs body, or `undefined` — Portal
   * answered, and this device's organization grants nothing (or the subject is
   * in no organization at all). A real answer: "could not tell" never gets
   * here, because the organization is known before WhoIs is asked.
   */
  private pickOrg(body: PortalWhoIsResponse, organizationId: string): PortalWhoIsResponse['organizations'][number] | undefined {
    const organizations = body.organizations ?? [];
    if (organizations.length === 0) {
      return undefined;
    }

    /*
     * ⚠ THE DEVICE'S OWN ORGANIZATION, OR NONE — NEVER "THE FIRST ONE".
     *
     * `organizations[0]` is an arbitrary tenant from a response that may list
     * several, so a subject who belongs to two organizations could have this
     * Hub answer with the grants of whichever one Portal happened to serialize
     * first. That is a grant read from the wrong tenant, and it can be wider
     * than the real one.
     *
     * The request names this organization and a current Portal answers for no
     * other, but one that predates the narrowing accepts the field, ignores it,
     * and lists every organization the subject shares with this device. The
     * match is what keeps that answer to our own tenant.
     */
    const match = organizations.find((org) => org.organizationId === organizationId);

    if (!match) {
      this.warnOnce(`no-grants:${organizationId}`, `whois_org_unresolved: Portal did not return grants for organization ${organizationId}`);
    }

    return match;
  }

  private canFromApp(app: { appId: string; can?: unknown; capMap?: Record<string, unknown> }): HubAction[] {
    if (Array.isArray(app.can)) {
      return app.can.filter((verb): verb is HubAction => typeof verb === 'string' && isHubAction(verb));
    }

    const blobs = app.capMap?.[HUB_CAPABILITY];
    if (!Array.isArray(blobs)) {
      return [];
    }

    const verbs: HubAction[] = [];
    for (const blob of blobs) {
      if (!blob || typeof blob !== 'object' || !('can' in blob) || !Array.isArray(blob.can)) {
        continue;
      }
      for (const verb of blob.can) {
        if (typeof verb === 'string' && isHubAction(verb)) {
          verbs.push(verb);
        }
      }
    }
    return [...new Set(verbs)];
  }

  private async cacheFallback(subject: string, slugs: string[]): Promise<Map<string, HubAction[] | null>> {
    const out = new Map<string, HubAction[] | null>();
    const now = Date.now();

    for (const slug of slugs) {
      const cached = await this.readCache(subject, slug);
      const age = cached ? now - parseDbTimestampMs(cached.cachedAt) : Number.POSITIVE_INFINITY;
      if (cached && Number.isFinite(age) && age < WHOIS_CACHE_TTL_MS) {
        out.set(slug, cached.can);
      } else {
        out.set(slug, null);
      }
    }

    return out;
  }

  private async readCache(subject: string, appId: string): Promise<CachedWhoIs | null> {
    const rows = await this.database.db
      .select()
      .from(whoisCache)
      .where(and(eq(whoisCache.subject, subject), eq(whoisCache.appId, appId)))
      .limit(1);

    const row = rows[0];
    if (!row) {
      return null;
    }

    let can: HubAction[] = [];
    try {
      const parsed: unknown = JSON.parse(row.canJson);
      if (Array.isArray(parsed)) {
        can = parsed.filter((verb): verb is HubAction => typeof verb === 'string' && isHubAction(verb));
      }
    } catch {
      can = [];
    }

    return { can, version: row.version, cachedAt: row.cachedAt };
  }

  /**
   * Drop every cached grant. The cache key is only `(subject, app)`, so a row
   * written for one organization still authorizes that person after this Hub
   * is reset or paired into another. Callers that can no longer ask Portal
   * would otherwise keep serving it until the 24 hour TTL.
   */
  async clearCache(): Promise<void> {
    await this.database.db.delete(whoisCache);
  }

  private async writeCache(subject: string, appId: string, can: HubAction[], version: number): Promise<void> {
    const cachedAt = new Date().toISOString();
    const canJson = JSON.stringify(can);

    await this.database.db
      .insert(whoisCache)
      .values({ subject, appId, canJson, version, cachedAt })
      .onConflictDoUpdate({
        target: [whoisCache.subject, whoisCache.appId],
        set: { canJson, version, cachedAt },
      });
  }
}
