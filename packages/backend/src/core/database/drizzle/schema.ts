import { relations, sql } from 'drizzle-orm';
import {
  boolean,
  check,
  customType,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  primaryKey,
  serial,
  text,
  timestamp,
  uniqueIndex,
  uuid,
  varchar,
} from 'drizzle-orm/pg-core';

export const appStatusEnum = pgEnum('app_status_enum', [
  'running',
  'stopped',
  'installing',
  'install_failed',
  'uninstalling',
  'stopping',
  'starting',
  'missing',
  'updating',
  'resetting',
  'restarting',
  'backing_up',
  'restoring',
]);
export const updateStatusEnum = pgEnum('update_status_enum', ['FAILED', 'SUCCESS']);

export const link = pgTable('link', {
  id: serial().primaryKey().notNull(),
  title: varchar({ length: 20 }).notNull(),
  url: varchar().notNull(),
  iconUrl: varchar('icon_url'),
  createdAt: timestamp({ mode: 'string' }).defaultNow().notNull(),
  updatedAt: timestamp({ mode: 'string' }).defaultNow().notNull(),
  userId: integer('user_id')
    .notNull()
    .references(() => user.id),
  description: varchar({ length: 50 }),
  isVisibleOnGuestDashboard: boolean('is_visible_on_guest_dashboard').default(false).notNull(),
});

const appConfig = customType<{ data: Record<string, unknown>; driverData: string }>({
  dataType() {
    return 'jsonb';
  },
  toDriver(value: Record<string, unknown>): string {
    return JSON.stringify(value);
  },
});

export const app = pgTable(
  'app',
  {
    id: serial().primaryKey().notNull(),
    status: appStatusEnum().default('stopped').notNull(),
    config: appConfig('config').notNull(),
    createdAt: timestamp({ mode: 'string' }).defaultNow().notNull(),
    updatedAt: timestamp({ mode: 'string' }).defaultNow().notNull(),
    version: integer().default(1).notNull(),
    ignoredVersion: integer('ignored_version'),
    // The image version "Skip this version" hid, beside the counter above (a release raises both).
    ignoredDockerVersion: text('ignored_docker_version'),
    exposed: boolean().default(false).notNull(),
    domain: varchar(),
    isVisibleOnGuestDashboard: boolean('is_visible_on_guest_dashboard').default(false).notNull(),
    openPort: boolean('open_port').default(true).notNull(),
    port: integer(),
    exposedLocal: boolean('exposed_local').default(false).notNull(),
    exposureMode: varchar('exposure_mode').default('local').notNull(), // 'local' | 'cloudflare' | 'tailscale'
    appStoreSlug: varchar('app_store_slug').notNull(),
    appName: varchar('app_name').notNull(),
    enableAuth: boolean('enable_auth').default(true).notNull(),
    subnet: varchar().unique(),
    localSubdomain: varchar('local_subdomain'),
    publicDomain: varchar('public_domain'),
    /**
     * Customer-owned hostname Companion Portal has actually wired to this app's platform
     * hostname, mirrored from the `customDomains[]` of the last successful tunnel
     * sync. NOT user input: the Hub cannot tell whether a hostname is really
     * routed, so only a delivered binding may land here.
     *
     * `null` means "serve on the platform hostname" — the state an unbind
     * restores. Env generation reads this column, so a change here means the
     * app's compose env is stale until it is restarted (`pendingRestart`).
     */
    customDomain: varchar('custom_domain'),
    /**
     * The custom domain the person installing this app ASKED for — the choice,
     * not the outcome.
     *
     * Env generation never reads this. {@link customDomain} is what Companion Portal
     * confirmed it wired and is the only value an app may be told to emit; this
     * is user input, and the Hub cannot tell whether a hostname really resolves
     * to this tunnel. Emitting a public URL for one that does not is worse than
     * emitting the platform URL, because the app would sign OAuth redirects for
     * an address nothing answers on.
     *
     * It exists because the two cannot happen at the same moment: at install
     * time Companion Portal has never heard of the app, so there is nothing to bind a
     * domain to yet. The intent is recorded here, the tunnel sync registers the
     * app, the bind follows, and the delivered binding then lands in
     * `custom_domain` like any other. `null` means "serve on the platform
     * hostname", which is also what clearing the field asks for.
     */
    customDomainIntent: varchar('custom_domain_intent'),
    /**
     * The operator confirmed that satisfying {@link customDomainIntent} may take
     * the domain OFF whatever is serving it now.
     *
     * Only ever true alongside an intent, and cleared with it. It exists because
     * the bind pass runs long after the dialog is closed and cannot ask anyone
     * anything: CI-Cloud will retarget a domain serving another app on this Hub,
     * or one whose Hub was deleted, so without a recorded answer the pass has to
     * choose between silently moving a live hostname off whatever serves it and
     * never honouring a deliberate move at all. Neither is acceptable, so
     * the person choosing is asked once, in the dialog, and their answer is
     * carried here.
     *
     * ⚠ DEFAULTS FALSE, AND AN ABSENT ANSWER IS A NO. Every intent recorded
     * before this column existed, and every client that does not know about it,
     * reads as unconfirmed — which refuses the takeover and leaves the domain
     * where it is. The failure mode of guessing wrong in the other direction is
     * a customer's production hostname moving between devices unannounced.
     */
    customDomainTakeover: boolean('custom_domain_takeover').default(false).notNull(),
    pendingRestart: boolean('pending_restart').default(false).notNull(),
    /**
     * Restart this app on its own when a custom domain is connected to it, instead
     * of waiting for someone to confirm the restart.
     *
     * OFF by default: connecting a domain leaves the app running on its platform
     * hostname and asks a person to choose the moment, because the restart makes
     * the app briefly unavailable. Turning it on is for apps where that does not
     * matter.
     *
     * CONNECTING ONLY. Losing a domain still restarts the app regardless — the
     * container keeps sending the old hostname as `X-Forwarded-Host` until it is
     * recreated, so it would break on its own fallback address (CI-Hub#1207).
     */
    autoRestartOnDomainChange: boolean('auto_restart_on_domain_change').default(false).notNull(),
    userConfigEnabled: boolean('user_config_enabled').default(true).notNull(),
    maxBackups: integer('max_backups'),
    /**
     * A person's answer to an app's `hub_integration.mcp_client`: whether it may use the Hub's MCP
     * tools on the apps beside it, and at what level (`McpAccessChoice`). `null` means nobody was
     * asked; `none` means asked and refused. The Hub mints the app's MCP key only at `read` or above.
     *
     * ⚠ ONLY A PERSON'S SESSION WRITES THIS. An app's own key may change its own app, so this is
     * never read from the stored form, which that key can rewrite (see 0068_app_mcp_access.sql).
     */
    mcpAccess: varchar('mcp_access'),
  },
  (table) => [uniqueIndex('app_name_store_slug_uidx').on(table.appName, table.appStoreSlug)],
);

export const appRelations = relations(app, ({ one }) => ({
  appStore: one(appStore, {
    fields: [app.appStoreSlug],
    references: [appStore.slug],
  }),
}));

export const user = pgTable(
  'user',
  {
    id: serial().primaryKey().notNull(),
    username: varchar().notNull(),
    password: varchar().notNull(),
    createdAt: timestamp({ mode: 'string' }).defaultNow().notNull(),
    updatedAt: timestamp({ mode: 'string' }).defaultNow().notNull(),
    operator: boolean().default(false).notNull(),
    totpSecret: text('totp_secret'),
    totpEnabled: boolean('totp_enabled').default(false).notNull(),
    salt: text(),
    locale: varchar().default('en').notNull(),
    hasCompletedOnboarding: boolean('has_completed_onboarding').default(false).notNull(),
    advancedMode: boolean('advanced_mode').default(false).notNull(),
    /** `active` may use this Hub. `revoked` stays on the row after Portal org removal. */
    accessStatus: varchar('access_status').default('active').notNull(),
    /** Last Portal WhoIs role on this Hub's org: owner, admin, or member. */
    orgRole: varchar('org_role'),
    membershipCheckedAt: timestamp('membership_checked_at', { mode: 'string' }),
    /** Set when a real Companion password hash is stored; the bootstrap UUID hash does not count. */
    localPasswordSetAt: timestamp('local_password_set_at', { mode: 'string' }),
    /**
     * This person's stable identity to every app behind Traefik: minted with the row, unchanged by
     * any rename, never issued again. `id` cannot be that — a factory reset restarts the sequence and
     * a restored backup re-issues every id minted after it — and `username` is theirs to change.
     * Signed beside the username as `X-CI-Hub-User-Id` (see `ForwardAuthIdentityResolver`).
     */
    publicId: uuid('public_id').defaultRandom().notNull(),
  },
  (table) => [uniqueIndex('user_public_id_idx').on(table.publicId)],
);

/**
 * This Hub's directory of people: one row, id `'self'`, created by the migration that added
 * `user.public_id`. Its `directoryId` is the issuer of every public id (`urn:ci-hub:<directoryId>`,
 * signed as `X-CI-Hub-User-Issuer`), and it lives and dies with this database. An app keeping
 * links to Hub people can therefore tell "another person of this Hub" — a username handed on after
 * a rename, which must not inherit the account — from "a person of a Hub that no longer exists": a
 * backup restored onto a fresh Hub, whose people must be able to claim their accounts again. A
 * factory reset empties it with `user`, so the Hub it leaves is such a fresh Hub.
 */
export const userDirectory = pgTable(
  'user_directory',
  {
    id: varchar('id').primaryKey().default('self').notNull(),
    directoryId: uuid('directory_id').defaultRandom().notNull(),
    createdAt: timestamp('created_at', { mode: 'string' }).defaultNow().notNull(),
  },
  (table) => [check('user_directory_singleton', sql`${table.id} = 'self'`)],
);

/**
 * Binds a verified external OIDC identity — the (issuer, subject) pair from a
 * Portal / IdP token — to a local Hub `user`. This is the authoritative link
 * for federated login: the `sub` claim is stable and opaque, so it survives
 * email changes and prevents the email-reuse account-takeover gap that existed
 * when provisioning matched on email alone.
 *
 * See CI-Engineering architecture/identity/unified-identity-plan.md (Track B, B2).
 */
export const federatedIdentity = pgTable(
  'federated_identity',
  {
    id: serial().primaryKey().notNull(),
    userId: integer('user_id')
      .notNull()
      .references(() => user.id),
    /** OIDC `iss` claim — the token issuer (e.g. the Portal IdP base URL). */
    issuer: varchar().notNull(),
    /** OIDC `sub` claim — stable, opaque subject identifier at the issuer. */
    subject: varchar().notNull(),
    /** Value of the `email` claim at link time, kept for audit/display only (never used for auth matching). */
    email: varchar(),
    /** True when the identity was linked from a verified `email_verified` claim rather than legacy email fallback. */
    emailVerified: boolean('email_verified').default(false).notNull(),
    createdAt: timestamp({ mode: 'string' }).defaultNow().notNull(),
    updatedAt: timestamp({ mode: 'string' }).defaultNow().notNull(),
  },
  (table) => [uniqueIndex('federated_identity_issuer_subject_idx').on(table.issuer, table.subject)],
);

export const federatedIdentityRelations = relations(federatedIdentity, ({ one }) => ({
  user: one(user, {
    fields: [federatedIdentity.userId],
    references: [user.id],
  }),
}));

export const appStore = pgTable('app_store', {
  slug: varchar().notNull().primaryKey(),
  hash: varchar().notNull().unique(),
  name: varchar({ length: 16 }).notNull(),
  enabled: boolean().default(true).notNull(),
  url: varchar().notNull(),
  branch: varchar().default('main').notNull(),
  createdAt: timestamp({ mode: 'string' }).defaultNow().notNull(),
  updatedAt: timestamp({ mode: 'string' }).defaultNow().notNull(),
  type: text().default('git'),
});

export const portAllocation = pgTable(
  'port_allocation',
  {
    id: serial().primaryKey().notNull(),
    appUrn: varchar('app_urn').notNull(),
    hostPort: integer('host_port').notNull(),
    containerPort: integer('container_port').notNull(),
    protocol: varchar({ length: 3 }).default('tcp').notNull(), // 'tcp' | 'udp'
    label: varchar({ length: 64 }).default('main').notNull(), // e.g. 'main', 'admin-ui', 'api'
    createdAt: timestamp({ mode: 'string' }).defaultNow().notNull(),
  },
  (table) => [uniqueIndex('port_protocol_idx').on(table.hostPort, table.protocol)],
);

// SEC-MCP-8: locally-minted, hashed API keys. One table for ALL inbound key surfaces, discriminated
// by `scopes` ('mcp' tools, 'app' callbacks; 'rest' etc. later) so a new surface doesn't need a new
// table — and so one key can open several at once without holding several secrets. Only the
// SHA-256 hash is stored (never the raw key); the raw is shown once at creation. `managed` keys are
// auto-provisioned by the Hub for companion apps (Hermes, OpenClaw, any hub_integration.mcp_client
// app) and carry the owning app's URN — operators see them but never create/edit them by hand.
// NOTE: this is distinct from `ciHubApiKey` (the Portal-issued device credential in settings.json,
// stored plaintext because the Hub replays it outbound to CI-Portal) — that stays where it is.
export const apiKey = pgTable(
  'api_key',
  {
    id: serial().primaryKey().notNull(),
    // Which surfaces accept this key ('mcp' tools, 'app' callbacks). One key can open several, so
    // a companion app holds a single credential and scope grants never rotate its secret.
    scopes: text().array().default([]).notNull(),
    // What the key may DO on those surfaces: 'read' | 'write' | 'full' (see api-key.capabilities.ts).
    // A second, orthogonal axis to `scopes` — surface vs verb — replacing the appliance-wide
    // MCP_ALLOW_DESTRUCTIVE gate, which could only be on or off for every key at once.
    capability: varchar().default('write').notNull(),
    name: varchar().notNull(),
    prefix: varchar({ length: 12 }).notNull(), // leading chars of the raw key, for UI identification
    hashedKey: varchar('hashed_key').notNull(),
    managed: boolean().default(false).notNull(),
    ownerAppUrn: varchar('owner_app_urn'), // set for managed keys: the companion app that owns it
    /*
     * Free-text attribution for UNMANAGED keys: which client this credential was issued for
     * ("opencode@liambook", "hermes:container", "cursor-desktop"). Orthogonal to ownerAppUrn (a
     * managed app binding that deletes with the app) and createdByUserId (the person whose grants
     * an unmanaged key acts with): a label identifies a client, not an authority, so it never
     * cascades and never grants. Minted via `cihub api-key create --owner <label>`; surfaced by
     * `cihub api-key list` and the admin listing so fleet usage is attributable per client.
     */
    ownerLabel: varchar('owner_label'),
    /*
     * The Hub person who created the key, whose grants and role an unmanaged key acts with. NULL
     * for a managed app key, and for one minted by the CLI or before creators were recorded.
     * Deleting that person's account deletes the key: it must not outlive the authority it carries,
     * and a key left with no creator would keep a legacy key's reach across every app.
     */
    createdByUserId: integer('created_by_user_id').references(() => user.id, { onDelete: 'cascade' }),
    expiresAt: timestamp('expires_at', { mode: 'string' }), // null = never expires
    lastUsedAt: timestamp('last_used_at', { mode: 'string' }),
    createdAt: timestamp({ mode: 'string' }).defaultNow().notNull(),
  },
  // Uniqueness follows the lookup: a key resolves by hash alone (scope membership is then checked on
  // the resolved row), so the hash must be globally unique — a second row sharing it would make
  // resolution ambiguous.
  (table) => [uniqueIndex('api_key_hashed_key_idx').on(table.hashedKey)],
);

export const deviceRegistration = pgTable('device_registration', {
  id: varchar().notNull().primaryKey(), // organization_id from Companion Portal
  slug: varchar().notNull(), // organization slug for subdomain
  name: varchar().notNull(), // organization label for display
  /**
   * The canonical hub subdomain prefix (e.g. "core1-xyz").
   * This is the authoritative source for the Hub's route identity in Cloudflare tunnel config.
   * Assigned by CI Portal during device registration and stored here — NOT derived from DOMAIN.
   * When null, the Hub route is excluded from Cloudflare sync.
   */
  hubSubdomain: varchar('hub_subdomain'),
  tunnelId: varchar('tunnel_id'), // Cloudflare Tunnel ID (nullable now)
  tunnelToken: varchar('tunnel_token'),
  /**
   * Explicit provisioning phase — replaces the implicit registered boolean.
   * See registration-state.ts for the full phase model.
   * Defaults to 'locally_ready' so existing rows remain operational after migration.
   */
  provisioningPhase: varchar('provisioning_phase').default('locally_ready').notNull(),
  /** JSON array of DegradedReason strings. Non-empty only when provisioningPhase = 'degraded'. */
  degradedReasons: text('degraded_reasons').default('[]').notNull(),
  /**
   * The public address Companion Portal last confirmed for each app, by URN (`settleServedHostnames`).
   * Null until it has answered a sync.
   */
  servedHostnames: jsonb('served_hostnames').$type<Record<string, string>>(),
  createdAt: timestamp({ mode: 'string' }).defaultNow().notNull(),
  updatedAt: timestamp({ mode: 'string' }).defaultNow().notNull(),
});

/**
 * Per-app Companion Memory connection state + the (encrypted) minted api key.
 *
 * One row per (memory-consumer app, Hub person). `state` drives the
 * interstitial ('unconfigured' | 'connected' | 'skipped' | 'manual'); the
 * transient 'deferred' choice lives in a wrapper cookie, not here. `encryptedKey`
 * holds the CI-Server-issued key (AES-256-GCM via EncryptionService, salt = URN)
 * — the Hub must retain the raw value because it re-emits it into the app's env
 * on every restart, and CI-Server only ever reveals it once.
 *
 * `hubUserId` is the Hub `user.id` that consented. `0` is the install-global
 * sentinel used for pre-family-auth rows and operator-manual credentials.
 */
export const memoryConnection = pgTable(
  'memory_connection',
  {
    id: serial().primaryKey().notNull(),
    appUrn: varchar('app_urn').notNull(),
    hubUserId: integer('hub_user_id').default(0).notNull(),
    state: varchar().default('unconfigured').notNull(), // 'unconfigured' | 'connected' | 'skipped' | 'manual'
    encryptedKey: text('encrypted_key'), // encrypted CI-Server api key; null unless connected
    serverUrl: varchar('server_url'), // resolved Companion Memory URL captured at connect time
    keyExpiresAt: timestamp('key_expires_at', { withTimezone: true, mode: 'string' }), // instant the CI-Server key expires (timestamptz preserves the UTC offset); null unless connected. Rotation refreshes it well before this.
    createdAt: timestamp({ mode: 'string' }).defaultNow().notNull(),
    updatedAt: timestamp({ mode: 'string' }).defaultNow().notNull(),
  },
  (table) => [uniqueIndex('memory_connection_app_urn_hub_user_idx').on(table.appUrn, table.hubUserId)],
);

/**
 * An operator's leave for one app to reach another directly (`hub_integration.links`). Only needed
 * for a link the Hub does not make by itself: one between two stores, or one only one side declared.
 * Bound to the service and name the link was allowed with, so a manifest that later points the link
 * somewhere else asks again.
 */
export const appLinkApproval = pgTable(
  'app_link_approval',
  {
    id: serial().primaryKey().notNull(),
    consumerUrn: varchar('consumer_urn').notNull(),
    providerUrn: varchar('provider_urn').notNull(),
    service: varchar().notNull(),
    alias: varchar().notNull(),
    approvedByUserId: integer('approved_by_user_id'),
    createdAt: timestamp('created_at', { mode: 'string' }).defaultNow().notNull(),
  },
  (table) => [uniqueIndex('app_link_approval_pair_idx').on(table.consumerUrn, table.providerUrn)],
);

const telemetryJson = customType<{ data: unknown; driverData: string }>({
  dataType() {
    return 'jsonb';
  },
  toDriver(value: unknown): string {
    return JSON.stringify(value);
  },
  fromDriver(value: unknown): unknown {
    if (typeof value === 'string') {
      try {
        return JSON.parse(value);
      } catch {
        return value;
      }
    }
    return value;
  },
});

/**
 * Rolling local snapshots of host + Docker capacity/load. Survives Hub API restarts
 * (Postgres is a separate volume) so the resources page and self-heal still have
 * history from before the process died.
 */
export const hostTelemetrySample = pgTable(
  'host_telemetry_sample',
  {
    id: serial().primaryKey().notNull(),
    sampledAt: timestamp('sampled_at', { mode: 'string' }).defaultNow().notNull(),
    cpuLoad: integer('cpu_load'),
    cpuCores: integer('cpu_cores'),
    memoryUsed: integer('memory_used'),
    memoryTotal: integer('memory_total'),
    diskUsed: integer('disk_used'),
    diskTotal: integer('disk_total'),
    percentUsedMemory: integer('percent_used_memory'),
    dockerAvailable: boolean('docker_available'),
    dockerInfo: telemetryJson('docker_info'),
    apps: telemetryJson('apps'),
    source: varchar().default('collector').notNull(),
  },
  (table) => [index('host_telemetry_sample_sampled_at_idx').on(table.sampledAt)],
);

/** Structured local events (API start/stop, docker flips, degraded apps) for post-mortem. */
export const hostEventLog = pgTable(
  'host_event_log',
  {
    id: serial().primaryKey().notNull(),
    createdAt: timestamp('created_at', { mode: 'string' }).defaultNow().notNull(),
    level: varchar().notNull(),
    source: varchar().notNull(),
    message: text().notNull(),
    details: telemetryJson('details'),
  },
  (table) => [index('host_event_log_created_at_idx').on(table.createdAt)],
);

/**
 * Hub-side cache of Portal marketplace app entitlement checks.
 *
 * Portal is the till. This table is UX only — a modified Hub can skip it.
 * TTL and start-grace live in MarketplaceEntitlementService, not here.
 */
export const entitlementCache = pgTable('entitlement_cache', {
  appUrn: varchar('app_urn').primaryKey().notNull(),
  entitled: boolean().notNull(),
  reason: varchar(),
  paymentUrl: varchar('payment_url'),
  cachedAt: timestamp('cached_at', { mode: 'string' }).defaultNow().notNull(),
});

/**
 * Hub UX cache of Portal WhoIs CapMaps. Not a till. Keyed by Portal user
 * id (`federated_identity.subject`) and catalog slug. `version` is the
 * org ACL version so a PUT on Portal drops stale `can[]`.
 */
export const whoisCache = pgTable(
  'whois_cache',
  {
    subject: varchar().notNull(),
    appId: varchar('app_id').notNull(),
    canJson: text('can_json').notNull(),
    version: integer().notNull(),
    cachedAt: timestamp('cached_at', { mode: 'string' }).defaultNow().notNull(),
  },
  (table) => [primaryKey({ columns: [table.subject, table.appId] })],
);

const poolPeerCapabilities = customType<{ data: Record<string, unknown>; driverData: string }>({
  dataType() {
    return 'jsonb';
  },
  toDriver(value: Record<string, unknown>): string {
    return JSON.stringify(value);
  },
});

/**
 * A paired sibling Hub node reachable over the tailnet, used for cross-node
 * inference pooling (`HubPoolPeerService`). One row per peer, keyed by its
 * stable Tailscale node FQDN.
 *
 * Pairing uses one bearer token PER DIRECTION rather than one shared secret,
 * because each side must both PRESENT a token (on its own outbound calls to
 * the peer) and VERIFY one (on the peer's inbound calls to it) — a single
 * shared value stored as a hash on both sides (the `apiKey`-table pattern)
 * would leave neither side able to reconstruct a raw value to present:
 *  - `verifyTokenHash`: SHA-256 hash of the token THIS Hub issued to the peer.
 *    The peer presents the raw value on its calls to us; we only ever need to
 *    verify it, so only the hash is stored (mirrors `apiKey.hashedKey`).
 *  - `presentTokenEncrypted`: the token the PEER issued to us, which we must
 *    present on our own calls to it — so the raw value has to be retrievable,
 *    hence encrypted-at-rest via `EncryptionService` rather than hashed
 *    (mirrors `memoryConnection.encryptedKey`, salt = this row's `nodeFqdn`).
 * Both are null while a pairing is still `pending` on the side that has not
 * yet issued/received its half of the handshake.
 */
export const hubPoolPeer = pgTable(
  'hub_pool_peer',
  {
    id: uuid('id').defaultRandom().primaryKey().notNull(),
    // Never populated: every writer passes null (pair by name, pair at address, inbound request),
    // and no update path touches the column — `nodeFqdn` is the trust anchor and the key. A device
    // id reaches an operator only on a `peers/discoverable` row, where it belongs to whichever
    // directory named the node (a Tailscale device id, or a CI Portal one). Read it as always null.
    tailscaleDeviceId: varchar('tailscale_device_id'),
    nodeFqdn: varchar('node_fqdn').notNull().unique(),
    displayName: varchar('display_name'),
    // 'outbound': we initiated pairing with this peer. 'inbound': this peer asked to pair with us.
    // Only 'inbound' + 'pending' rows show an Approve/Reject action in the operator UI.
    direction: varchar('direction').notNull(),
    // 'pending' (handshake not yet complete) | 'connected' | 'unreachable'.
    // 'rejected' was retired in 0059: nothing ever wrote it, and shipping it alongside `enabled`
    // would have meant two overlapping "not in play" concepts for an operator to tell apart.
    // Rejecting a request deletes the row (`rejectPairing`); taking a live peer out of routing
    // sets `enabled = false` and keeps its status honest.
    status: varchar('status').default('pending').notNull(),
    /**
     * Per-peer kill switch: `false` means this node and that node exchange no work in either
     * direction — the peer is dropped from our outbound candidate list, and its capability probes
     * and `/local/*` forwards are refused — while the pairing, both directional tokens and the
     * health poll are left completely intact, so re-enabling is instant and needs no re-approval.
     *
     * DEFAULT true is the whole migration for existing rows.
     *
     * Deliberately NOT consulted by `listConnectedPeers()`: that answers `hasConnectedPeers()`,
     * which `inference-env-resolver.ts` bakes into an app's `CI_LLM_BASE_URL` at INSTALL time, so
     * filtering there would permanently repoint every app created while a peer was disabled. The
     * filter lives on the request path, in `PoolProxyService.buildCandidateList`.
     */
    enabled: boolean('enabled').default(true).notNull(),
    consecutiveFailures: integer('consecutive_failures').default(0).notNull(),
    lastSeenAt: timestamp('last_seen_at', { mode: 'string' }),
    // Cached { backends, models, hardwareTier } from this peer's last GET /inference/pool/capabilities poll.
    lastCapabilities: poolPeerCapabilities('last_capabilities'),
    verifyTokenHash: varchar('verify_token_hash'),
    presentTokenEncrypted: text('present_token_encrypted'),
    // ── Peer identity ──
    // Pinned by `HubPoolPeerService.pinPeerIdentity` at pairing (a PIN-carrying pair/request, the
    // pair/confirm request and its reply, and the reply to this Hub's own pair/request) and at
    // pair/upgrade on both sides. The health tick nulls the token columns once `signed_seen_at` is
    // set, and rolls the pin back when the grace window lapses without it. `PoolPeerGuard` sets
    // `signed_seen_at` and clears `bearer_grace_until`.
    // Landed here rather than in a later migration because four separate features want columns on
    // this one table, and four hand-written ALTERs racing for the same journal tail is the silent
    // no-op the migration notes warn about. Every column is nullable, so a row with no pinned key
    // carries nulls in all of them, as a row 0058 created does.
    /**
     * The peer's stable pool node UUID, pinned at pairing. Survives a rename, which is what makes
     * it the durable correlator `node_fqdn` cannot be. Learned at pairing or upgrade, and vouched
     * for by the PIN, the bearer token or TLS to the MagicDNS name. The exception is pairing by
     * address over plain HTTP, where it comes from a reply nothing authenticated; that row then
     * accepts only a `/pair/confirm` signed with the key the reply carried.
     */
    peerNodeUuid: text('peer_node_uuid'),
    /** The peer's Ed25519 public key (SPKI DER, base64). Public data, so unlike the token columns it is stored in the clear. */
    peerPublicKey: text('peer_public_key'),
    /**
     * The peer's ML-DSA-65 public key (raw, base64), the other half of its key set. Both halves are
     * required. A row with {@link peerPublicKey} and not this one pins an Ed25519 key alone, from a
     * build before key sets: nothing it signs is accepted, and it has to be paired again.
     */
    peerMlDsaPublicKey: text('peer_ml_dsa_public_key'),
    /** The algorithms of the pinned key set, `ed25519+ml-dsa-65` (`POOL_KEY_ALGORITHM`). Null with no key set pinned. */
    peerKeyAlgorithm: varchar('peer_key_algorithm'),
    /**
     * While set and in the future, a row that has moved to signed requests still accepts the legacy
     * bearer token, so a lost upgrade response self-heals instead of stranding the pairing.
     */
    bearerGraceUntil: timestamp('bearer_grace_until', { withTimezone: true, mode: 'string' }),
    /**
     * When `PoolPeerGuard` first *observed* a correctly signed request from this peer. Not a last-seen
     * time: once set, a later request rewrites it only when it closes a reopened `bearerGraceUntil`.
     * The grace window above is closed by this, not by a clock: the point is evidence that the peer
     * really did upgrade.
     */
    signedSeenAt: timestamp('signed_seen_at', { withTimezone: true, mode: 'string' }),
    createdAt: timestamp('created_at', { mode: 'string' }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { mode: 'string' }).defaultNow().notNull(),
  },
  (table) => [
    // Partial, so the column stays nullable and every pre-identity row is exempt: one row per
    // identity, without making "no UUID yet" collide with itself.
    uniqueIndex('hub_pool_peer_node_uuid_uidx').on(table.peerNodeUuid).where(sql`${table.peerNodeUuid} IS NOT NULL`),
  ],
);

/**
 * This node's own pool identity: one row, id `'self'`, minted on first use and rotated (UUID kept)
 * by `HubPoolIdentityService`.
 *
 * Read and written through `HubPoolIdentityRepository`, owned by `HubPoolIdentityService`. The row
 * is minted on first use, not at boot. Building the pool status (`GET /inference/pool/status`) is a
 * use, and the Home page asks for that status when its viewer manages the Hub, so a Hub with no
 * peers can have a row too. The table shipped in the same migration as the `hub_pool_peer` identity
 * columns (0059) so it did not arrive as a second migration racing that one. A factory reset empties
 * it.
 *
 * `privateKeyEncrypted` is the one secret in this table; of a peer's key pair this Hub holds only
 * the public key. It is the only pool secret once every pairing is signed. Until then, each bearer
 * pairing's `present_token_encrypted` on `hub_pool_peer` is one too. Encrypted at rest through
 * `EncryptionService` (salt = `nodeUuid`), matching the `presentTokenEncrypted` pattern on
 * `hub_pool_peer`.
 */
export const hubPoolIdentity = pgTable(
  'hub_pool_identity',
  {
    id: varchar('id').primaryKey().default('self').notNull(),
    nodeUuid: uuid('node_uuid').notNull().unique(),
    /** Ed25519 SPKI DER, base64. */
    publicKey: text('public_key').notNull(),
    /** Ed25519 PKCS8 DER, base64, through `EncryptionService`. */
    privateKeyEncrypted: text('private_key_encrypted').notNull(),
    /** ML-DSA-65 public key, raw, base64. Null only on an identity minted before key sets, until its first load. */
    mlDsaPublicKey: text('ml_dsa_public_key'),
    /** The 32-byte ML-DSA-65 seed, base64, through `EncryptionService` with the same salt as {@link privateKeyEncrypted}. */
    mlDsaSeedEncrypted: text('ml_dsa_seed_encrypted'),
    /** `ed25519+ml-dsa-65` once the identity holds both keys; `ed25519` on one minted before key sets. */
    algorithm: varchar('algorithm').default('ed25519+ml-dsa-65').notNull(),
    createdAt: timestamp('created_at', { mode: 'string' }).defaultNow().notNull(),
    /** Set when the keypair was replaced; the `nodeUuid` deliberately survives a rotation. */
    rotatedAt: timestamp('rotated_at', { mode: 'string' }),
  },
  // A singleton by constraint rather than by convention: a second identity row would silently give
  // this node two public keys, and every peer has pinned exactly one of them.
  (table) => [check('hub_pool_identity_singleton', sql`${table.id} = 'self'`)],
);

const lifecycleJobMetadata = customType<{ data: Record<string, unknown>; driverData: string }>({
  dataType() {
    return 'jsonb';
  },
  toDriver(value: Record<string, unknown>): string {
    return JSON.stringify(value ?? {});
  },
  fromDriver(value: unknown): Record<string, unknown> {
    if (typeof value === 'string') {
      try {
        return JSON.parse(value);
      } catch {
        return {};
      }
    }
    return (value as Record<string, unknown>) ?? {};
  },
});

/**
 * Durable task state machine tracking app lifecycle operations (install, start, stop, update, etc.).
 * Persists job progress, error state, execution timestamps, and arbitrary metadata across Hub restarts.
 */
export const lifecycleJob = pgTable('lifecycle_job', {
  id: uuid('id').defaultRandom().primaryKey().notNull(),
  appUrn: varchar('app_urn'),
  operation: varchar('operation').notNull(),
  status: varchar('status').notNull(),
  progressPercent: integer('progress_percent'),
  error: text('error'),
  metadata: lifecycleJobMetadata('metadata'),
  startedAt: timestamp('started_at', { mode: 'string' }),
  finishedAt: timestamp('finished_at', { mode: 'string' }),
  createdAt: timestamp('created_at', { mode: 'string' }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { mode: 'string' }).defaultNow().notNull(),
});
