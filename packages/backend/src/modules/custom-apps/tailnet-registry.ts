import { PORT_EXPOSE_KIND } from '@ci-hub/common/schemas';

/**
 * One registry entry for an installed app exposed on the Private VPN. The Portal's home row can
 * show only what the Hub registers, and a marketplace app was never registered: it sat there as
 * "No apps yet" while its containers ran.
 */
export type TailnetRegistryEntry = {
  name: string;
  slug: string;
  port: number;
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
};

/** Keys the registry by app URN, so two stores can hold an app with the same name. */
export function tailnetKey(app: Pick<TailnetCandidate, 'appName' | 'appStoreSlug'>): string {
  return `${app.appName}:${app.appStoreSlug}`;
}

/**
 * Which installed apps the registry should hold, and the entries to send for what changed since
 * the last send. An app is registered only while it is exposed on the Private VPN, with the kind
 * and mode a port exposed by hand carries, so a reinstalled Hub puts it back the same way. An app
 * that is no longer installed, or no longer exposed there, is removed.
 */
export function planTailnetRegistry(
  lastSent: ReadonlyMap<string, TailnetRegistryEntry>,
  apps: readonly TailnetCandidate[],
): { next: Map<string, TailnetRegistryEntry>; changes: TailnetRegistryEntry[] } {
  const next = new Map<string, TailnetRegistryEntry>();
  for (const app of apps) {
    if (app.exposureMode !== 'tailscale' || !isRegistryPort(app.port)) {
      continue;
    }
    next.set(tailnetKey(app), {
      name: app.appName,
      slug: app.localSubdomain || app.appName,
      port: app.port,
      kind: PORT_EXPOSE_KIND,
      exposureMode: 'tailscale',
    });
  }

  const changes: TailnetRegistryEntry[] = [];
  for (const [key, entry] of next) {
    const before = lastSent.get(key);
    if (!before || before.slug !== entry.slug || before.port !== entry.port) {
      changes.push(entry);
    }
  }
  for (const [key, entry] of lastSent) {
    if (!next.has(key)) {
      changes.push({ name: entry.name, slug: entry.slug, port: entry.port, remove: true });
    }
  }
  return { next, changes };
}

function isRegistryPort(port: number | null | undefined): port is number {
  return typeof port === 'number' && Number.isInteger(port) && port >= 1 && port <= 65535;
}
