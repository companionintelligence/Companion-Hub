import { checkAvailability, getCloudPolicy, poolStatus } from '@/api-client/sdk.gen';
import { Button } from '@/components/ui/Button';
import { openExternal } from '@/lib/helpers/open-external';
import { useDemoMode } from '@/lib/hooks/use-demo-mode';
import { usesCloudConnect } from '@/lib/mobile-connection';
import type { AppUrlProbeResult } from '@/modules/app/helpers/use-app-url-availability';
import type { PoolStatus } from '@/modules/settings/helpers/hub-pool-shared';
import { ArrowUpRight } from 'lucide-react';
import { useEffect, useId, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { activityApps, activityOrigin, activityProtocol, activityReadiness, type ActivityInstall } from '../activity-readiness';

interface Installed {
  info: { urn: string };
  app: {
    status: string;
    version: number;
    id: number;
    port: number;
    pendingRestart: boolean;
    domain: string;
    publicDomain?: string;
    customDomain?: string;
  };
}

const names = { 'ci-memory': 'Memory', 'ci-avatar-companion': 'Avatar', 'ci-web-xr-scan': 'Scan', 'ci-compass': 'Compass' };
const states = {
  missing: 'ACTIVITY_CHECK_MISSING',
  ambiguous: 'ACTIVITY_CHECK_AMBIGUOUS',
  unreachable: 'ACTIVITY_CHECK_UNREACHABLE',
  offline: 'ACTIVITY_CHECK_OFFLINE',
  incompatible: 'ACTIVITY_CHECK_UPDATE',
  ready: 'ACTIVITY_CHECK_READY',
} as const;
const routes = {
  local: 'ACTIVITY_ROUTE_LOCAL',
  cloud: 'ACTIVITY_ROUTE_CLOUD',
  peers: 'ACTIVITY_ROUTE_PEERS',
  unknown: 'ACTIVITY_ROUTE_UNKNOWN',
  unavailable: 'ACTIVITY_ROUTE_UNAVAILABLE',
} as const;

async function checkSetup(apps: Installed[], signal: AbortSignal) {
  const host = usesCloudConnect() ? '' : window.location.hostname;
  const probes = apps.map(async ({ info, app }): Promise<ActivityInstall> => {
    const urn = info.urn;
    const record = { urn, version: app.version, status: app.status, origin: null, protocol: null };
    const name = activityApps.find((slug) => urn === `${slug}:ci-marketplace`);
    if (!name || app.status !== 'running' || app.pendingRestart || apps.filter((row) => row.info.urn === urn).length !== 1) return record;
    try {
      const { data } = await checkAvailability({ path: { urn }, signal, throwOnError: true });
      const probe = data as AppUrlProbeResult;
      const origin = probe?.available === true && probe.appUrl ? activityOrigin(probe.appUrl, host) : null;
      if (!origin || signal.aborted) return record;
      return { ...record, origin, protocol: await activityProtocol(name, origin, signal) };
    } catch {
      return record;
    }
  });
  const [installs, cloud, pool] = await Promise.all([
    Promise.all(probes),
    getCloudPolicy({ signal, throwOnError: true })
      .then(({ data }) => data as { allowCloudFallback?: boolean })
      .catch(() => null),
    poolStatus({ signal, throwOnError: true })
      .then(({ data }) => data as PoolStatus)
      .catch(() => null),
  ]);
  const local = pool?.localNode;
  const usable =
    local && !local.capabilitiesError && Array.isArray(local.backends)
      ? local.backends.some(
          (backend) =>
            backend?.healthy === true &&
            Array.isArray(backend.modelsLoaded) &&
            backend.modelsLoaded.some((model) => typeof model === 'string' && !!model.trim() && !/(:cloud|[-.]cloud|cloud[:/])/i.test(model)),
        )
      : null;
  return activityReadiness(installs, {
    allowCloudFallback: typeof cloud?.allowCloudFallback === 'boolean' ? cloud.allowCloudFallback : null,
    peerRouting: typeof pool?.routingActive === 'boolean' ? pool.routingActive : null,
    localModelAvailable: usable,
  });
}

/** Keep the result in this signed-in view only. Do not probe app origins until the person asks. */
export function ActivityCard({ apps }: { apps: Installed[] }) {
  const demo = useDemoMode();
  const official = apps.filter(({ info }) => activityApps.some((slug) => info.urn === `${slug}:ci-marketplace`));
  if (demo || !official.length) return null;
  // Discard an earlier launch target immediately on an install, restart or address change.
  const key = JSON.stringify(
    official.map(({ info, app }) => [
      info.urn,
      app.id,
      app.version,
      app.status,
      app.port,
      app.pendingRestart,
      app.domain,
      app.publicDomain,
      app.customDomain,
    ]),
  );
  return <ActivityCheck key={key} apps={official} />;
}

function ActivityCheck({ apps }: { apps: Installed[] }) {
  const { t } = useTranslation();
  const heading = useId();
  const [report, setReport] = useState<ReturnType<typeof activityReadiness> | null>(null);
  const [busy, setBusy] = useState(false);
  const attempt = useRef<AbortController | null>(null);
  useEffect(() => {
    const reset = () => {
      attempt.current?.abort();
      setBusy(false);
      setReport(null);
    };
    window.addEventListener('pagehide', reset);
    return () => {
      attempt.current?.abort();
      window.removeEventListener('pagehide', reset);
    };
  }, []);
  useEffect(() => {
    if (!report) return;
    const timer = setTimeout(() => setReport(null), 60000);
    return () => clearTimeout(timer);
  }, [report]);

  async function inspect() {
    attempt.current?.abort();
    const controller = new AbortController();
    attempt.current = controller;
    setReport(null);
    setBusy(true);
    try {
      const next = await checkSetup(apps, AbortSignal.any([controller.signal, AbortSignal.timeout(10000)]));
      if (!controller.signal.aborted) setReport(next);
    } finally {
      if (!controller.signal.aborted) setBusy(false);
    }
  }
  const destination = report?.continueUrl;
  return (
    <section aria-labelledby={heading} className="space-y-3 rounded-lg border border-hairline bg-card p-4 text-card-foreground">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-sm font-medium" id={heading}>
            {t('ACTIVITY_CHECK_TITLE')}
          </h2>
          <p className="text-sm text-muted-foreground">{t('ACTIVITY_CHECK_BODY')}</p>
        </div>
        <div className="flex flex-wrap gap-2">
          <Button type="button" variant="outline" size="sm" disabled={busy} onClick={() => void inspect()}>
            {t(busy ? 'ACTIVITY_CHECK_BUSY' : 'ACTIVITY_CHECK_ACTION')}
          </Button>
          {destination && (
            <Button type="button" size="sm" onClick={() => void openExternal(destination, { warmDns: false })}>
              {t('ACTIVITY_CHECK_CONTINUE')} <ArrowUpRight aria-hidden="true" className="ml-1 size-4" />
            </Button>
          )}
        </div>
      </div>
      <div aria-live="polite">
        {report && (
          <>
            <ul className="grid gap-2 text-sm sm:grid-cols-2 xl:grid-cols-4">
              {report.statuses.map(({ app, version, state }) => (
                <li key={app}>
                  <strong>{names[app]}</strong> {version ? t('ACTIVITY_CHECK_BUILD', { version }) : ''}
                  <div className="text-muted-foreground">{t(states[state])}</div>
                </li>
              ))}
            </ul>
            <p className="mt-3 text-sm">{t(routes[report.model])}</p>
            {destination && <p className="mt-1 break-all text-xs text-muted-foreground">{new URL(destination).origin}</p>}
          </>
        )}
      </div>
    </section>
  );
}
