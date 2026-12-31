import { PORT_EXPOSE_KIND } from '@ci-hub/common/schemas';
import { createAppUrn } from '@/common/helpers/app-helpers';
import { isHubReservedSubdomain } from '@ci-hub/common/types';

/**
 * One registry entry for an installed app exposed on the Private VPN. The Portal's home row can
 * show only what the Hub registers, and a marketplace app was never registered: it sat there as
 * "No apps yet" while its containers ran.
 *
 * ⚠ ONLY A PORT MADE WITH "EXPOSE A PORT" CARRIES THE PORT-EXPOSE KIND. A store app carries the mode
 * alone. Sent with the kind, its Portal row read as a hand-exposed port to a reinstalled Hub's
 * restore (`exposedPortTarget`), which put a forward to its port back in place of the app. A Portal
 * from before the mode was kept without the kind drops it, and Home links the app to a public name
 * again, so that Portal change ships first.
 *
 * `storeAppUrn` says which app it is, as the tunnel sync does for a published one. The Portal answers
 * "where is my Memory" only with the app installed from our own store, and a name or address can be
 * anyone's. A port made with "Expose a port" is no installed app and carries none.
 */
export type TailnetRegistryEntry = {
  name: string;
  slug: string;
  port: number;
  storeAppUrn?: string;
  kind?: typeof PORT_EXPOSE_KIND;
  exposureMode?: 'tailscale';
  remove?: boolean;
};

/** The installed-app fields the plan reads. */
export type TailnetCandidate = {
  appName: string;
  appStoreSlug: string;
  localSubdomain?: string | null;
  port?: number | null;
  exposureMode?: string | null;
  status?: string | null;
  /** A port made with "Expose a port", not a store app. Only its entry carries the port-expose kind. */
  portExpose?: boolean;
};

/**
 * Not listed in these states. A first install that failed never ran, and listing it had a later
 * pairing offer it back. An app being uninstalled is on its way out (`syncAllPortalRegistryEntries`
 * leaves it out for the same reason).
 */
const UNLISTED_STATUSES: ReadonlySet<string> = new Set(['install_failed', 'uninstalling']);

/** Keys the registry by app URN, so two stores can hold an app with the same name. */
export function tailnetKey(app: Pick<TailnetCandidate, 'appName' | 'appStoreSlug'>): string {
  return `${app.appName}:${app.appStoreSlug}`;
}

/**
 * Which installed apps the registry should hold, and the entries to send for what changed since
 * the last send. An app is registered only while it is exposed on the Private VPN. A port made with
 * "Expose a port" carries its kind and mode, so a reinstalled Hub puts it back the same way. Any
 * other app carries the mode alone, so Home links it to the device's tailnet name and a reinstalled
 * Hub installs it from its store. An app that is no longer installed, or no longer exposed there, is
 * removed. So is the row an app had under its old address when its local subdomain changes: the
 * registry keys rows by slug. An entry is sent again when its port, its kind or its app changes.
 *
 * `removalsOnly` sends just the removals and keeps every other entry as it was sent. The exposure
 * sync sends those before the tunnel sync and the rest after it (`PortExposeService.syncTailnetRegistry`).
 */
export function planTailnetRegistry(
  lastSent: ReadonlyMap<string, TailnetRegistryEntry>,
  apps: readonly TailnetCandidate[],
  { removalsOnly = false }: { removalsOnly?: boolean } = {},
): { next: Map<string, TailnetRegistryEntry>; changes: TailnetRegistryEntry[] } {
  const wanted = new Map<string, TailnetRegistryEntry>();
  for (const app of apps) {
    if (app.exposureMode !== 'tailscale' || !isRegistryPort(app.port) || (app.status && UNLISTED_STATUSES.has(app.status))) {
      continue;
    }
    const slug = app.localSubdomain || app.appName;
    // Never the Hub's own row (CI-Portal#1091): an entry or a removal there took the Hub's address with it.
    if (isHubReservedSubdomain(slug)) {
      continue;
    }
    wanted.set(tailnetKey(app), {
      name: app.appName,
      slug,
      port: app.port,
      ...(app.portExpose ? { kind: PORT_EXPOSE_KIND } : { storeAppUrn: createAppUrn(app.appName, app.appStoreSlug) }),
      exposureMode: 'tailscale',
    });
  }

  // The registry removes by slug. Another app here on the Private VPN under the same slug (two stores,
  // one name) shares the row, and a removal took it too. Its entry is sent again instead.
  const wantedSlugs = new Set([...wanted.values()].map((entry) => entry.slug.toLowerCase()));
  const sharedSlugs = new Set<string>();
  const removals: Array<[key: string, entry: TailnetRegistryEntry]> = [];
  const upserts: TailnetRegistryEntry[] = [];
  const next = new Map(lastSent);
  for (const [key, entry] of lastSent) {
    const want = wanted.get(key);
    if (!want || want.slug !== entry.slug) {
      next.delete(key);
      if (wantedSlugs.has(entry.slug.toLowerCase())) {
        sharedSlugs.add(entry.slug.toLowerCase());
        continue;
      }
      removals.push([key, entry]);
    }
  }
  for (const [key, entry] of next) {
    if (sharedSlugs.has(entry.slug.toLowerCase())) {
      next.delete(key);
    }
  }
  for (const [key, entry] of wanted) {
    const before = next.get(key);
    // The kind too: a row an older Hub sent with it, or one sent before the app read right, is corrected.
    // The Portal's list doesn't say which app a row is, so a store app is also sent once after a start.
    if (!before || before.port !== entry.port || before.kind !== entry.kind || before.storeAppUrn !== entry.storeAppUrn) {
      upserts.push(entry);
    }
  }

  if (removalsOnly) {
    return { next, changes: removals.map(([, entry]) => removalOf(entry)) };
  }

  /*
   * A removal still due here (the pass before the tunnel sync failed or did not run) goes after the
   * tunnel sync. If an app here off the Private VPN uses that slug, that sync may have published it on
   * the same row, and the removal would take its address down. It waits for the next removals pass.
   */
  const heldElsewhere = new Set(
    apps.filter((app) => app.exposureMode !== 'tailscale').map((app) => (app.localSubdomain || app.appName).toLowerCase()),
  );
  const fullNext = new Map(wanted);
  const sent: TailnetRegistryEntry[] = [];
  for (const [key, entry] of removals) {
    if (heldElsewhere.has(entry.slug.toLowerCase())) {
      fullNext.set(wanted.has(key) ? `portal:${entry.slug.toLowerCase()}` : key, entry);
      continue;
    }
    sent.push(removalOf(entry));
  }
  return { next: fullNext, changes: [...sent, ...upserts] };
}

/**
 * Seeds what the registry holds from the device's apps as Companion Portal lists them. The Hub keeps
 * what it sent only in memory, so after a restart it could not remove the row of an app uninstalled or
 * taken off the Private VPN since: the row stayed, and a later pairing offered the app back (#2667).
 *
 * Takes the rows this registry writes: pinned, on the Private VPN, with the port-expose kind or with
 * none. A port made with "Expose a port" carries the kind, as every app an older Hub sent did; a store
 * app carries none. A row an app on the Private VPN here answers to is keyed to that app, with the kind
 * it has, so it is sent again only if it changed: a store app an older Hub sent with the kind is sent
 * again without it. A row no app here answers to is keyed by its slug, so the plan removes it. A row
 * whose name or slug an app here holds some other way is left out: a public app shares the row under
 * the same slug, and a removal would release that app's address (`releaseUnrestoredRegistryEntries`
 * keeps the same rule). What `lastSent` already holds wins.
 */
export function seedTailnetRegistry(
  lastSent: ReadonlyMap<string, TailnetRegistryEntry>,
  portalApps: ReadonlyArray<TailnetPortalRow>,
  apps: readonly TailnetCandidate[],
): Map<string, TailnetRegistryEntry> {
  const seeded = new Map(lastSent);
  const sentSlugs = new Set([...lastSent.values()].map((entry) => entry.slug.toLowerCase()));

  for (const row of portalApps) {
    if (row?.pinned !== true || (row.kind != null && row.kind !== PORT_EXPOSE_KIND) || row.exposureMode !== 'tailscale') {
      continue;
    }
    if (typeof row.name !== 'string' || !row.name || typeof row.slug !== 'string' || !row.slug || !isRegistryPort(row.port)) {
      continue;
    }
    const slug = row.slug.toLowerCase();
    const name = row.name.toLowerCase();
    // Never the Hub's own row (CI-Portal#1091), which a port named Hub could leave pinned.
    if (sentSlugs.has(slug) || isHubReservedSubdomain(row.slug)) {
      continue;
    }
    const entry: TailnetRegistryEntry = {
      name: row.name,
      slug: row.slug,
      port: row.port,
      ...(row.kind === PORT_EXPOSE_KIND ? { kind: PORT_EXPOSE_KIND } : {}),
      exposureMode: 'tailscale',
    };

    const owner = apps.find((app) => app.exposureMode === 'tailscale' && (app.localSubdomain || app.appName).toLowerCase() === slug);
    if (owner) {
      const key = tailnetKey(owner);
      // Under the name and slug this Hub sends: the Portal may spell the slug its own way.
      if (!seeded.has(key)) {
        seeded.set(key, { ...entry, name: owner.appName, slug: owner.localSubdomain || owner.appName });
      }
      continue;
    }
    if (apps.some((app) => namesHeldBy(app).some((held) => held === slug || held === name))) {
      continue;
    }
    seeded.set(`portal:${slug}`, entry);
  }
  return seeded;
}

/** The fields of a row from Companion Portal's device app list that the seed reads. */
export type TailnetPortalRow = {
  name: string;
  slug: string;
  port: number;
  pinned?: boolean;
  kind?: string | null;
  exposureMode?: string | null;
};

function namesHeldBy(app: TailnetCandidate): string[] {
  return [app.appName, `${app.appName}-${app.appStoreSlug}`, app.localSubdomain ?? ''].filter(Boolean).map((held) => held.toLowerCase());
}

function removalOf(entry: TailnetRegistryEntry): TailnetRegistryEntry {
  return { name: entry.name, slug: entry.slug, port: entry.port, remove: true };
}

function isRegistryPort(port: number | null | undefined): port is number {
  return typeof port === 'number' && Number.isInteger(port) && port >= 1 && port <= 65535;
}
