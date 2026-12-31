import { TranslatableError } from '@/common/error/translatable-error';
import { buildPortalAxiosConfig, readPortalInternalUrlOverride, resolveOutboundPortalBaseUrl } from '@/common/helpers/portal-url';
import { ConfigurationService } from '@/core/config/configuration.service';
import { HttpStatus, Injectable } from '@nestjs/common';
import axios, { type AxiosInstance, type AxiosResponse } from 'axios';
import { join } from 'node:path';
import type { PublicDnsFailure } from '@/modules/cloudflare/cloudflare-client.service';
import type { TunnelCustomDomain } from '@ci-hub/common/types';
import type { PORT_EXPOSE_KIND } from '@ci-hub/common/schemas';
import { isPortalNoAnswer, PortalUnreachableError } from './portal-unreachable.error';
import { CI_MARKETPLACE_STORE_SLUG } from './portal.constants';
import { readSavedStoreList } from './saved-store-list';

export type PortalStoreListingsParams = {
  category?: string;
  tags?: string;
  sort?: 'newest' | 'trending';
  q?: string;
};

export type PortalWhoIsApp = {
  appId: string;
  entitled?: boolean;
  can?: string[];
  capMap?: Record<string, unknown>;
};

export type PortalWhoIsResponse = {
  organizations: Array<{
    organizationId: string;
    version?: number;
    source?: string;
    /** The subject's membership in this organization — `role` is `owner`, `admin` or `member`. */
    user?: { role?: string };
    apps: PortalWhoIsApp[];
  }>;
};

/**
 * The `code` on Portal's device WhoIs 403: the subject is in none of this device's organizations, or not in the
 * one named. A 403 without it did not come from Portal's WhoIs, and is not an answer about anybody.
 */
export const PORTAL_GRANT_DENIED_CODE = 'GRANT_DENIED';

/**
 * An entry Companion Portal answered 200 for but did not keep, such as one over the organization's
 * public address allowance. The registry's answer lists them; nothing else says so.
 */
type RegistryRefusal = { app?: string; slug?: string; reason?: string; message?: string };

@Injectable()
export class PortalClientService {
  private readonly publicPortalUrl: string;
  private readonly outboundPortalUrl: string;
  private readonly apiClient: AxiosInstance;

  constructor(private readonly configuration: ConfigurationService) {
    const { ciCloudUrl } = this.configuration.getConfig();
    const publicUrl = (ciCloudUrl ?? '').trim().replace(/\/+$/, '');
    this.publicPortalUrl = publicUrl;
    this.outboundPortalUrl = publicUrl ? resolveOutboundPortalBaseUrl(publicUrl, readPortalInternalUrlOverride()) : '';
    this.apiClient = axios.create({
      baseURL: this.outboundPortalUrl ? `${this.outboundPortalUrl}/api` : undefined,
      timeout: 30_000,
      ...(publicUrl ? buildPortalAxiosConfig(publicUrl, readPortalInternalUrlOverride()) : {}),
    });
  }

  getPublicPortalUrl(): string {
    return this.publicPortalUrl;
  }

  getOutboundPortalUrl(): string {
    return this.outboundPortalUrl;
  }

  requirePortalUrl(): string {
    if (!this.publicPortalUrl) {
      throw new TranslatableError('PORTAL_URL_NOT_CONFIGURED', undefined, HttpStatus.SERVICE_UNAVAILABLE);
    }
    return this.publicPortalUrl;
  }

  getDeviceAuthHeaders(): Record<string, string> {
    const token = this.configuration.get('ciHubApiKey');
    if (!token) {
      return {};
    }
    return {
      Authorization: `Bearer ${token}`,
      'x-device-key': token,
    };
  }

  async fetchJson<T = unknown>(
    path: string,
    init?: {
      authenticated?: boolean;
      params?: Record<string, string>;
      bypassCache?: boolean;
      timeoutMs?: number;
      /** An earlier answer with its `ETag`, returned again when Portal says nothing has changed since (304). */
      saved?: { etag: string; body: T };
    },
  ): Promise<T> {
    this.requirePortalUrl();
    const headers: Record<string, string> = init?.authenticated ? this.getDeviceAuthHeaders() : {};
    if (init?.bypassCache) {
      headers['Cache-Control'] = 'no-cache';
      headers.Pragma = 'no-cache';
    }
    if (init?.saved) {
      headers['If-None-Match'] = init.saved.etag;
    }
    let response: AxiosResponse<T>;
    try {
      response = await this.apiClient.get<T>(path.replace(/^\//, ''), {
        headers,
        params: init?.params,
        validateStatus: () => true,
        ...(init?.timeoutMs ? { timeout: init.timeoutMs } : {}),
      });
    } catch (error) {
      // Every status resolves (validateStatus), so an error here failed below HTTP. Only a network
      // failure or a timeout means Portal can't be reached; a bad certificate or URL stays an error.
      if (isPortalNoAnswer(error)) {
        throw new PortalUnreachableError(error);
      }
      throw error;
    }
    if (init?.saved && response.status === HttpStatus.NOT_MODIFIED) {
      return init.saved.body;
    }
    if (response.status < 200 || response.status >= 300) {
      throw new TranslatableError('PORTAL_REQUEST_FAILED', { status: String(response.status), path }, HttpStatus.BAD_GATEWAY);
    }
    return response.data;
  }

  /**
   * Platform Google Maps key from Portal (`GET /api/config/maps`).
   * Returns null when Portal is unreachable, unauthenticated, or the
   * wrangler secret is unset — callers must treat that as best-effort.
   */
  async fetchMapsConfig(): Promise<{ configured: boolean; apiKey?: string } | null> {
    if (!this.publicPortalUrl || !this.configuration.get('ciHubApiKey')) {
      return null;
    }

    try {
      return await this.fetchJson<{ configured: boolean; apiKey?: string }>('/config/maps', {
        authenticated: true,
      });
    } catch {
      return null;
    }
  }

  async fetchStoreListings(params: PortalStoreListingsParams = {}): Promise<unknown> {
    const query: Record<string, string> = {};
    if (params.category) query.category = params.category;
    if (params.tags) query.tags = params.tags;
    if (params.sort) query.sort = params.sort;
    if (params.q) query.q = params.q;
    return this.fetchJson('/store', { params: query, authenticated: true });
  }

  async fetchStoreAlternatives(): Promise<unknown> {
    return this.fetchJson('/store/alternatives');
  }

  /**
   * Portal's whole listing. The store sync saves the last one with its `ETag`, so one that has not changed is
   * read from there instead of downloaded again. Portal sends a device with a listing of its own that one in full.
   */
  async fetchStoreCatalog(init?: { bypassCache?: boolean; timeoutMs?: number }): Promise<unknown> {
    const { ciCloudUrl, directories } = this.configuration.getConfig();
    const saved = await readSavedStoreList(join(directories.dataDir, 'repos', CI_MARKETPLACE_STORE_SLUG), `${ciCloudUrl}/api`);
    return this.fetchJson<unknown>('/store', {
      bypassCache: init?.bypassCache,
      authenticated: true,
      timeoutMs: init?.timeoutMs,
      saved: saved ? { etag: saved.etag, body: saved.apps } : undefined,
    });
  }

  async fetchStoreAppDetails(slug: string): Promise<{ screenshots?: string[]; demo_video?: string } | null> {
    if (!this.publicPortalUrl) {
      return null;
    }

    try {
      return await this.fetchJson<{ screenshots?: string[]; demo_video?: string }>(`/store/${encodeURIComponent(slug)}`);
    } catch {
      return null;
    }
  }

  /**
   * Hub-facing till check. Returns the HTTP status so callers can tell 402
   * (pay) from 404 (unknown / local app) from a network failure.
   *
   * `null` means Portal is not configured on this Hub — skip the check.
   *
   * `organizationId` names the organization this Hub is in, as on WhoIs: Portal honours it only to
   * settle a device tied between organizations. One that predates that ignores it. With `null`
   * (`MarketplaceWhoIsService.deviceOrganizationId` couldn't learn it) nothing is named, which a device
   * in one organization doesn't need and a tied one gets 409 `ORGANIZATION_REQUIRED` for.
   */
  async checkAppEntitlement(
    appId: string,
    organizationId: string | null,
  ): Promise<{
    status: number;
    entitled?: boolean;
    reason?: string;
    paymentUrl?: string;
    code?: string;
  } | null> {
    if (!this.outboundPortalUrl) {
      return null;
    }

    const response = await this.apiClient.get<{
      entitled?: boolean;
      reason?: string;
      paymentUrl?: string;
      code?: string;
    }>('entitlements/check', {
      headers: this.getDeviceAuthHeaders(),
      params: organizationId ? { appId, organizationId } : { appId },
      validateStatus: () => true,
      timeout: 10_000,
    });

    const data = response.data && typeof response.data === 'object' ? response.data : {};

    return {
      status: response.status,
      entitled: data.entitled,
      reason: data.reason,
      paymentUrl: data.paymentUrl,
      code: data.code,
    };
  }

  /**
   * Hub UX WhoIs. Device key + Portal user `subject`, answered for the
   * organization this device is in now.
   *
   * `organizationId` names that organization, and every caller must send it: a
   * device can hold registrations in several, and a request that names none gets
   * 409 `ORGANIZATION_REQUIRED` when two of them tie on which one paired it last.
   * It selects, it does not authorize. A Portal with the narrowing honours it
   * only when it is one of this device's current organizations and answers 403
   * for any other; one that predates it ignores the field and lists every
   * organization the subject shares with this device, so callers still match the
   * answer against it (`MarketplaceWhoIsService.pickOrg`).
   *
   * `code` is Portal's machine-readable refusal code (`GRANT_DENIED`,
   * `ORGANIZATION_REQUIRED`) when the body carries one. A refusal from something
   * in front of Portal, such as a firewall or proxy page, carries none.
   *
   * `null` means Portal is not configured; callers apply compiled inherit.
   */
  async whoisApps(params: { subject: string; appIds: string[]; surface: 'hub' | 'store'; organizationId: string }): Promise<{
    status: number;
    body: PortalWhoIsResponse | null;
    code?: string;
  } | null> {
    if (!this.outboundPortalUrl) {
      return null;
    }

    const response = await this.apiClient.post<PortalWhoIsResponse>(
      'whois',
      {
        subject: params.subject,
        appIds: params.appIds,
        surface: params.surface,
        organizationId: params.organizationId,
      },
      {
        headers: this.getDeviceAuthHeaders(),
        validateStatus: () => true,
        timeout: 10_000,
      },
    );

    const body = response.data && typeof response.data === 'object' ? response.data : null;
    const code: unknown = body ? (body as { code?: unknown }).code : undefined;

    return { status: response.status, body, code: typeof code === 'string' ? code : undefined };
  }

  async fetchStoreMetadataText(appSlug: string, filename: string): Promise<string | null> {
    if (!this.publicPortalUrl) {
      return null;
    }

    try {
      const path = `store/${encodeURIComponent(appSlug)}/metadata/${encodeURIComponent(filename)}`;
      const response = await this.apiClient.get<string>(path, {
        responseType: 'text',
        validateStatus: () => true,
        timeout: 15_000,
      });

      if (response.status < 200 || response.status >= 300) {
        return null;
      }

      if (!this.isAcceptedDescriptionContentType(response.headers['content-type'])) {
        return null;
      }

      const text = typeof response.data === 'string' ? response.data : '';
      return text.trim() ? text : null;
    } catch {
      return null;
    }
  }

  private isAcceptedDescriptionContentType(contentTypeHeader: unknown): boolean {
    const contentType =
      (typeof contentTypeHeader === 'string' ? contentTypeHeader : Array.isArray(contentTypeHeader) ? contentTypeHeader[0] : '')
        .split(';')[0]
        ?.trim()
        .toLowerCase() ?? '';

    if (!contentType) {
      return true;
    }

    if (contentType === 'text/markdown' || contentType === 'text/x-markdown' || contentType === 'text/plain') {
      return true;
    }

    if (contentType === 'text/html' || contentType.startsWith('image/')) {
      return false;
    }

    return false;
  }

  async postJson<T = unknown>(path: string, body: unknown, init?: { authenticated?: boolean }): Promise<T> {
    this.requirePortalUrl();
    const headers = {
      'Content-Type': 'application/json',
      ...(init?.authenticated ? this.getDeviceAuthHeaders() : {}),
    };
    const response = await this.apiClient.post<T>(path.replace(/^\//, ''), body, {
      headers,
      validateStatus: () => true,
    });
    if (response.status < 200 || response.status >= 300) {
      throw new TranslatableError('PORTAL_REQUEST_FAILED', { status: String(response.status), path }, HttpStatus.BAD_GATEWAY);
    }
    return response.data;
  }

  async postTunnelState(payload: { organizationId: string; tunnelId: string; apps: unknown[]; customDomainApps?: unknown[] }): Promise<{
    success?: boolean;
    failed?: string[];
    /** Per-app failure detail; absent on Companion Portal versions that predate it. */
    failures?: PublicDnsFailure[];
    synced?: number;
    /**
     * Custom hostnames Companion Portal actually wired into this device's tunnel ingress
     * on this sync. Absent on Companion Portal versions that predate custom domains —
     * which is NOT the same as an empty array, and the consumer must keep the
     * two apart (see `parseTunnelCustomDomains`).
     */
    customDomains?: TunnelCustomDomain[];
  }> {
    return this.postJson('tunnels/state', payload, { authenticated: true });
  }

  /**
   * A device-authenticated request whose STATUS AND BODY are part of the answer.
   *
   * `fetchJson` / `postJson` collapse every non-2xx into one `PORTAL_REQUEST_FAILED`
   * carrying a status string and nothing else, which is right for the calls whose
   * only question is "did it work". The custom-domain routes are not those: a 404
   * means this Companion Portal predates the feature (a supported deployment, not a
   * fault), a 422 means the domain is still verifying and the caller should try
   * again later, and a 404 on the bind distinguishes "the app has not registered
   * yet" from "that domain is gone" by its `code`. Throwing all of that away and
   * then guessing is how a caller ends up retrying something that can never
   * succeed, or giving up on something that would have worked next minute.
   */
  private async requestWithStatus<T>(method: 'get' | 'post', path: string, body?: unknown): Promise<{ status: number; data: T }> {
    this.requirePortalUrl();
    const url = path.replace(/^\//, '');
    const headers = {
      ...this.getDeviceAuthHeaders(),
      ...(method === 'post' ? { 'Content-Type': 'application/json' } : {}),
    };
    const response =
      method === 'get'
        ? await this.apiClient.get<T>(url, { headers, validateStatus: () => true })
        : await this.apiClient.post<T>(url, body, { headers, validateStatus: () => true });

    return { status: response.status, data: response.data };
  }

  /**
   * The organization's connected custom domains, with the bind state of each.
   *
   * This is not the same thing as `customDomains` on the tunnel-state response. That
   * one is what Companion Portal has wired — the hostnames the tunnel answers for, and
   * the only source an app's public identity may be built from. This is what the
   * organization OWNS: the catalogue an install dialog offers, including domains
   * pointing at nothing and domains not yet proved.
   *
   * 404 on a Companion Portal that predates the route, which the caller reports as
   * "nothing offerable" rather than as an error.
   */
  async fetchDeviceCustomDomains(organizationId?: string): Promise<{ status: number; data: { domains?: unknown } }> {
    /*
     * The organization is VERIFIED by Companion Portal against a `device_registration`
     * row, never believed — so sending it is not a trust boundary, it is a
     * disambiguation. A device CAN be registered to more than one organization
     * (a half-completed cross-org move leaves exactly that), and Companion Portal refuses
     * to guess rather than answering with an arbitrary tenant's domains.
     */
    const query = organizationId ? `?organizationId=${encodeURIComponent(organizationId)}` : '';

    return this.requestWithStatus('get', `/custom-domains/device${query}`);
  }

  /**
   * Ask Companion Portal to point one of those domains at an app on THIS device.
   *
   * The body names the domain's id and the app's SUBDOMAIN — the same string the
   * tunnel-state payload carries — never a hostname: the target is composed on
   * the Companion Portal side from rows it owns, which is the invariant that stops a
   * device pointing a domain into another organization's tunnel. The Hub could
   * not honestly supply one anyway, since it cannot know whether a name really
   * resolves here.
   */
  async postDeviceCustomDomainBind(payload: { domainId: string; appSlug: string; organizationId?: string }): Promise<{
    status: number;
    data: { id?: string; domain?: string; targetHostname?: string; code?: string; error?: string };
  }> {
    return this.requestWithStatus('post', '/custom-domains/device/bind', payload);
  }

  /**
   * Ask CI-Cloud to stop pointing a custom domain at an app on THIS device.
   *
   * ⚠ THIS PARKS THE DOMAIN; IT DOES NOT GIVE IT UP. The route clears
   * `device_id`, `application_id` and `target_hostname` and clears the
   * hostname's origin at the edge, leaving the row, the ownership proof and the
   * certificate intact — the ordinary connect-first/bind-later shape, reached
   * from the other direction. The organization keeps the domain and an ordinary
   * bind points it somewhere else, so the call is idempotent and safe to retry;
   * `unbindCustomDomain` maps `DOMAIN_NOT_FOUND` to success for exactly that
   * reason. Disconnecting a domain is a separate, session-and-managing-role act
   * in the portal that no Hub path reaches.
   *
   * The app slug is REQUIRED and is not decoration: it makes the device assert
   * which of its own apps it believes the domain serves, so a stale intent left
   * by a rename or a reinstall is refused rather than silently taking a
   * different app's domain off the air. The device half of the guard is the
   * authorizing one; an orphaned row whose `application_id` was nulled by an
   * uninstall still parks, or an app could never release a domain it had
   * removed.
   */
  async postDeviceCustomDomainUnbind(payload: { domainId: string; appSlug: string; organizationId?: string }): Promise<{
    status: number;
    data: { success?: boolean; code?: string; error?: string };
  }> {
    return this.requestWithStatus('post', '/custom-domains/device/unbind', payload);
  }

  /**
   * Ask Companion Portal to drop Cloudflare's cached copies of some of this device's public apps.
   *
   * Like the custom-domain routes, the body names the apps' subdomains (what the tunnel-state
   * payload carries) and never a hostname: the Portal builds the names from its own rows for this
   * device. A 404 means a Portal that predates the route.
   */
  async postDeviceApplicationsPurgeCache(payload: { organizationId: string; slugs: string[] }): Promise<{
    status: number;
    data: { purged?: unknown; failed?: unknown; queued?: unknown; unknown?: unknown; error?: string };
  }> {
    return this.requestWithStatus('post', '/devices/applications/purge-cache', payload);
  }

  async postDeviceCheckIn(payload: Record<string, unknown>): Promise<unknown> {
    return this.postJson('/devices/check-in', payload, { authenticated: true });
  }

  async postDeviceApplicationsRegistry(payload: {
    organizationId: string;
    apps: Array<{
      name: string;
      slug: string;
      port: number;
      publicDomain?: string;
      remove?: boolean;
      /** Which app this is, `<app>:<store>`. The Portal clears it on an entry that leaves it out. Never on an exposed port. */
      storeAppUrn?: string;
      /**
       * Marks a port made with "Expose a port", so Companion Portal can tell a reinstalled Hub to put it
       * back where it was (#2131). `port` is already the port it forwards to. Never on a store app: the
       * restore would put a port forward back in place of the app.
       */
      kind?: typeof PORT_EXPOSE_KIND;
      /**
       * Where the app is reached: This Machine Only or the Private VPN. A store app on the Private VPN is
       * sent with this and no `kind`, so Home links it to the device's tailnet name. A Portal from before
       * it kept the mode of an entry without the kind drops it.
       */
      exposureMode?: 'local' | 'tailscale';
    }>;
  }): Promise<{ success?: boolean; refused?: RegistryRefusal[] }> {
    return this.postJson('/devices/applications/registry', payload, { authenticated: true });
  }

  /**
   * Street addresses for points, from Companion Portal's geocoding proxy (`POST /api/geocode/reverse`),
   * with this device's key. Portal snaps each point to its four-decimal cell before it caches it or asks
   * the provider, and answers index-aligned `results` with the provider's status strings. Every cell it
   * has not seen counts against this device's daily budget there, which first-party Memory spends too.
   *
   * The status and body are both the answer (`requestWithStatus`): 429 is Portal's rate limit, 401 and
   * 403 a device key it refused, 404 a Portal from before the route. A request that got no answer at all
   * throws {@link PortalUnreachableError}.
   */
  async postReverseGeocode(points: ReadonlyArray<{ lat: number; lng: number }>): Promise<{ status: number; data: unknown }> {
    try {
      return await this.requestWithStatus('post', '/geocode/reverse', { points });
    } catch (error) {
      if (isPortalNoAnswer(error)) {
        throw new PortalUnreachableError(error);
      }
      throw error;
    }
  }

  /**
   * Fetches the other devices in this device's own organization that reported a MagicDNS name at
   * check-in, for Hub Pool discovery only (CI-Portal ListPoolPeers). Returns nothing for a device
   * registered to no organization or to more than one, and nothing on any failure (the catch
   * below). Portal relays each device's self-report; HubPoolDiscoveryService.listPortalCandidates
   * checks the name and probes it.
   *
   * `/devices/pool-peers`, not `/devices` — that route is session-authenticated (a browser's own
   * organization membership), and a device key is not a session; every call there 401ed and was
   * silently swallowed by the `catch` below, which is why this leg returned nothing for as long as
   * it pointed there. `/devices/pool-peers` authenticates the same way `/devices/check-in` already
   * does — this device's own key — and scopes to this device's own organization server-side, never
   * a caller-supplied id.
   */
  async fetchDispatchDevices(): Promise<PortalDispatchDevice[]> {
    if (!this.publicPortalUrl || !this.configuration.get('ciHubApiKey')) {
      return [];
    }

    try {
      return await this.requestDispatchDevices();
    } catch {
      return [];
    }
  }

  /**
   * The same list, for a caller that has to tell "Portal names nobody" from "Portal could not be
   * asked": this one throws on a failed request.
   */
  async requestDispatchDevices(init?: { timeoutMs?: number }): Promise<PortalDispatchDevice[]> {
    const result = await this.fetchJson<{ devices?: PortalDispatchDevice[] } | PortalDispatchDevice[]>('/devices/pool-peers', {
      authenticated: true,
      bypassCache: true,
      timeoutMs: init?.timeoutMs,
    });

    if (Array.isArray(result)) {
      return result;
    }
    return result?.devices ?? [];
  }
}

export interface PortalDispatchDevice {
  id: string;
  name?: string;
  hubUrl?: string;
  lanIp?: string | null;
  lanUrl?: string | null;
  tailscaleDns?: string | null;
  tailscaleIp?: string | null;
  tailscaleIpv4?: string | null;
  status?: string;
}
