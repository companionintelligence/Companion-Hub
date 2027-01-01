// The URN must come from the Hub's authenticated installed-app inventory.
// No manifest-provided name, custom URL or caller-supplied launch target.
export const activityApps = ['ci-memory', 'ci-web-xr-scan', 'ci-avatar-companion', 'ci-compass'] as const;
export type ActivityApp = (typeof activityApps)[number];
export type ActivityInstall = {
  urn: string;
  status: string;
  version: string | number;
  origin: string | null;
  protocol: number | null;
};
export interface ActivityPolicy {
  allowCloudFallback: boolean | null;
  localModelAvailable?: boolean | null;
  peerRouting?: boolean | null;
}

const loopback = new Set(['127.0.0.1', '[::1]', 'localhost']);

export function activityOrigin(address: string | null, browserHost?: string) {
  if (!address) return null;
  try {
    const url = new URL(address);
    const local = loopback.has(url.hostname);
    // A loopback address from a remote Hub refers to the wrong machine in this browser.
    if (local && browserHost !== undefined && !loopback.has(browserHost)) return null;
    if (url.protocol !== 'https:' && !(local && url.protocol === 'http:')) return null;
    if (address !== url.origin && address !== `${url.origin}/`) return null;
    return url.origin;
  } catch {
    return null;
  }
}

export function activityReadiness(installs: ActivityInstall[], policy: ActivityPolicy) {
  const statuses = activityApps.map((app) => {
    const rows = installs.filter((item) => item.urn === `${app}:ci-marketplace`);
    const row = rows[0];
    if (!row) return { app, state: 'missing' as const, version: null, origin: null };
    const version =
      typeof row.version === 'number' && row.version > 0
        ? String(row.version)
        : typeof row.version === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._+-]{0,49}$/.test(row.version)
          ? row.version
          : null;
    const origin = activityOrigin(row.origin);
    if (rows.length !== 1 || (origin && installs.some((other) => other !== row && activityOrigin(other.origin) === origin))) {
      return { app, state: 'ambiguous' as const, version: null, origin: null };
    }
    if (row.status !== 'running') return { app, state: 'offline' as const, version, origin: null };
    if (!origin) return { app, state: 'unreachable' as const, version, origin: null };
    if (!version || row.protocol !== 1) return { app, state: 'incompatible' as const, version, origin: null };
    return { app, state: 'ready' as const, version, origin };
  });
  const memory = statuses.find(({ app }) => app === 'ci-memory');
  // Continue is a plain, fixed Memory route. It starts neither a model turn nor a private transfer.
  const continueUrl = memory?.origin ? new URL('/places#activities', memory.origin).href : null;
  const model: 'local' | 'cloud' | 'peers' | 'unknown' | 'unavailable' =
    policy.allowCloudFallback === true
      ? 'cloud'
      : policy.peerRouting === true
        ? 'peers'
        : policy.allowCloudFallback !== false || policy.peerRouting !== false || policy.localModelAvailable == null
          ? 'unknown'
          : policy.localModelAvailable
            ? 'local'
            : 'unavailable';
  return { statuses, continueUrl, fullyReady: statuses.every((row) => row.state === 'ready'), model };
}

/** Read only the build marker, without forwarding the Hub session, location, or task. */
export async function activityProtocol(app: ActivityApp, origin: string, signal: AbortSignal): Promise<number | null> {
  if (activityOrigin(origin) !== origin) return null;
  try {
    const response = await fetch(`${origin}/companion-activities.json`, {
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
      cache: 'no-store',
      redirect: 'error',
      signal,
    });
    if (response.status !== 200 || response.redirected || !response.headers.get('content-type')?.startsWith('application/json')) return null;
    const marker: unknown = await response.json();
    if (marker && typeof marker === 'object' && 'app' in marker && marker.app === app && 'version' in marker && marker.version === 1) return 1;
  } catch {
    // A gateway login, incompatible build or blocked cross-origin read cannot prove support.
  }
  return null;
}
