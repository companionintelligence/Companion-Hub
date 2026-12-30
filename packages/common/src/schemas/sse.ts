import { z } from 'zod';

export type Topic = 'app' | 'app-logs' | 'ci-hub-logs';

const appUrnSchema = z.string().refine((v) => v.split(':').length === 2);

/** The lifecycle commands the Hub runs on an app, one at a time. `GET /api/apps/:urn` and `operation_change` name them. */
export const lifecycleOperationSchema = z.enum([
  'install',
  'start',
  'stop',
  'restart',
  'update',
  'uninstall',
  'reset',
  'backup',
  'restore',
  'generate_env',
]);

const appStatusSchema = z.enum([
  'running',
  'stopped',
  'starting',
  'stopping',
  'updating',
  'missing',
  'installing',
  'install_failed',
  'uninstalling',
  'resetting',
  'restarting',
  'backing_up',
  'restoring',
  'uninstalled',
]);

const installQueueEntrySchema = z.object({
  urn: z.string(),
  name: z.string(),
});

const installQueueEventSchema = z.object({
  event: z.literal('install_queue'),
  active: installQueueEntrySchema.nullable(),
  queued: z.array(installQueueEntrySchema),
});

/**
 * The steps of an app update, as its app page shows them. `replacing` is a stopped app's files being
 * replaced (it is not started); `starting` covers that and the start for a running one. `verifying`
 * is the wait for the new version's health checks, which can take minutes; cancelling is possible up
 * to and during it.
 */
const updatePhaseSchema = z.enum(['preparing', 'pulling', 'backing_up', 'replacing', 'starting', 'verifying', 'finalizing', 'rolling_back']);
export type UpdatePhase = z.infer<typeof updatePhaseSchema>;

/** The host port an app was to publish and the one it ended up on, which is what a person is told. */
export const hostPortMoveSchema = z.object({ from: z.number(), to: z.number() });
export type HostPortMove = z.infer<typeof hostPortMoveSchema>;

/**
 * Why an app's containers did not come up, in pieces the client can word in the person's language.
 * `service` is the first one that failed, `others` how many more did.
 */
export const appServiceFailureSchema = z.object({
  kind: z.enum(['restarting', 'exited', 'none_running']),
  service: z.string().optional(),
  others: z.number().int().nonnegative().optional(),
  exitCode: z.number().int().optional(),
  logLine: z.string().optional(),
});
export type AppServiceFailure = z.infer<typeof appServiceFailureSchema>;

/**
 * The long step of a backup or restore under way, on its own or as part of an update or its rollback.
 * `doneBytes` is what the step has worked through and `totalBytes` what it has to, each only where
 * the Hub can measure it; a step without them still says what is happening.
 */
const dataProgressSchema = z.object({
  step: z.enum([
    'copying_data',
    'including_volumes',
    'archiving',
    'saving_backup',
    'checking_backup',
    'unpacking_backup',
    'removing_data',
    'restoring_data',
    'restoring_volumes',
  ]),
  doneBytes: z.number().nonnegative().optional(),
  totalBytes: z.number().nonnegative().optional(),
  bytesPerSecond: z.number().nonnegative().optional(),
});
export type DataProgress = z.infer<typeof dataProgressSchema>;
export type DataProgressStep = DataProgress['step'];

const appScopedEventSchema = z.object({
  event: z.enum([
    'status_change',
    'install_success',
    'install_error',
    'install_cancelled',
    'uninstall_success',
    'uninstall_error',
    'reset_success',
    'reset_error',
    'update_success',
    'update_error',
    // The person cancelled an update and it put the previous version back.
    'update_cancelled',
    'start_success',
    'start_error',
    // The person cancelled a start or restart before it touched a container, so the app is as it was.
    'start_cancelled',
    'stop_success',
    'stop_error',
    'restart_success',
    'restart_error',
    'restart_cancelled',
    'generate_env_success',
    'generate_env_error',
    'backup_success',
    'backup_error',
    'restore_success',
    'restore_error',
    'public_dns_error',
    'tailscale_serve_error',
    // A custom hostname CI-Cloud wired for this app was bound or unbound. Carries
    // no status — the row's `pendingRestart` is what changed, so the client just
    // refetches the app.
    'custom_domain_changed',
    // CI-Cloud published the app on another domain than the one it asked for,
    // and the Hub moved the app there. `hostname` is where it is served now.
    'public_domain_changed',
    // An install call for the app began or ended its checks, which run before the app has a row.
    // Carries no status, but `operation`: what the Hub has under way for the app now.
    'operation_change',
    // Sent to the next page to connect when no page was connected for the outcome that moved the app
    // off a host port. Carries `movedHostPort` and no status, since that outcome may be long past.
    'host_port_moved',
    // The app's ignored update version was set or cleared. Carries no status: the update count and the
    // app's update buttons changed, so the client refetches them.
    'ignored_version_changed',
    // An app that is being installed found data an earlier app of its name had left, and the Hub moved it
    // aside. `warningDetail` says where each part is now, one per line. Carries no status.
    'earlier_data_set_aside',
  ]),
  appUrn: appUrnSchema,
  appStatus: appStatusSchema.optional(),
  // `operation_change` only: the lifecycle command under way for the app, `null` for none.
  operation: lifecycleOperationSchema.nullable().optional(),
  error: z.string().optional(),
  errorCode: z.string().optional(),
  errorDetail: z.string().optional(),
  settingsPath: z.string().optional(),
  serviceFailure: appServiceFailureSchema.optional(),
  hostname: z.string().optional(),
  progress: z.number().min(0).max(99).optional(),
  // An install's image download so far, beside `progress`, once Docker has reported layer sizes.
  downloadedBytes: z.number().nonnegative().optional(),
  totalBytes: z.number().nonnegative().optional(),
  // What an update is doing, on a `status_change` with `appStatus: 'updating'`. With `starting` or `restarting`:
  // `pulling` while the app's images are fetched, which is how long such a command can be cancelled.
  updatePhase: updatePhaseSchema.optional(),
  // How far a backup or restore has got, on a `status_change` with `appStatus` `backing_up`,
  // `restoring` or `updating`. Absent means no such step is under way.
  dataProgress: dataProgressSchema.optional(),
  // Identifier for a non-fatal caveat on an otherwise-successful op (e.g. uninstall
  // completed but a root-owned path could not be fully removed). The client maps it
  // to a warning toast — a discriminator like errorCode, not rendered as a raw key.
  warningCode: z.string().optional(),
  // Optional detail for the caveat (e.g. the host path of an uninstall remnant, one per line
  // when there are two), so the client can render an actionable message such as a manual cleanup command.
  warningDetail: z.string().optional(),
  // On a start, restart or install outcome: the app could not have the host port it was to publish
  // (`from`) so it is on `to` now. The client says so, in place of a plain success, because its local address changed.
  // A start, restart or install can fail after the move. The app stays on `to` then too.
  movedHostPort: hostPortMoveSchema.optional(),
  // On a failed update: whether the app is back on the version it had. Left out when that isn't known.
  rolledBack: z.boolean().optional(),
});

/**
 * First message on every `app` stream: the running Hub introduces itself.
 *
 * A stack update recreates the Hub container, so the browser's EventSource drops and
 * reconnects on its own; the reconnect that succeeds is the new Hub answering. Carrying
 * the version in that first message lets the client tell "the update landed" from "the
 * old container is still up", and lets a tab whose bundle predates the Hub reload once —
 * with no polling on either side.
 */
const hubHelloEventSchema = z.object({
  event: z.literal('hub_hello'),
  /**
   * The version the Hub runs, as the page's `version.current` gives it: the image's build stamp, or the
   * install's `CI_HUB_VERSION` on an unstamped image. The pending-update flow compares it.
   */
  version: z.string(),
  /**
   * The running image's build stamp, as `GET /api/hub/build` reports it. Image builds give it the
   * same value as the page bundle's version, so the stale-tab check compares this. Absent on an
   * unstamped image, where `version` can name another release.
   */
  buildVersion: z.string().optional(),
  /**
   * The newer version that did not work on this Hub. A page that waits for an update can stop: without
   * this it cannot tell a Hub that went back from an old one that has not stopped yet. Absent otherwise.
   */
  failedUpdate: z.string().optional(),
  /**
   * This Hub is downloading or installing an update that somebody asked for. A page that was loaded again
   * meanwhile, or that belongs to somebody else, learns of it here. Absent otherwise. The Hub greets its open
   * pages once more when such an update begins, and when it is over and this Hub still runs.
   */
  updateUnderWay: z.boolean().optional(),
});

/**
 * tailscaled started or stopped refusing the Hub's Tailscale Serve changes. It concerns every
 * Private VPN app at once, so it names none: open pages read `GET /tailscale/status` again, which
 * says why and gives the command that ends it.
 */
const tailscaleServePermissionEventSchema = z.object({
  event: z.literal('tailscale_serve_permission'),
  denied: z.boolean(),
});

export const sseSchema = z.union([
  z.object({
    topic: z.literal('app'),
    data: z.union([hubHelloEventSchema, installQueueEventSchema, tailscaleServePermissionEventSchema, appScopedEventSchema]),
  }),
  z.object({
    topic: z.literal('app-logs'),
    data: z.object({
      event: z.union([z.literal('newLogs'), z.literal('stopLogs')]),
      appUrn: appUrnSchema,
      lines: z.array(z.string()).optional(),
    }),
  }),
  z.object({
    topic: z.literal('ci-hub-logs'),
    data: z.object({
      event: z.union([z.literal('newLogs'), z.literal('stopLogs')]),
      lines: z.array(z.string()).optional(),
    }),
  }),
]);

export type SSE = z.infer<typeof sseSchema>;
