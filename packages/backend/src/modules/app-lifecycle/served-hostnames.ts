import { type AppUrn, normalizeHostname } from '@ci-hub/common/types';
import type { CloudflareSyncResult, PublicDnsFailure } from '../cloudflare/cloudflare-client.service';
import { readServedHostname } from './public-domain-move';

/** The public address each app has, by URN. An app without one is not listed. */
export type ServedHostnames = Record<string, string>;

/** An app in a sync, with the address it asks Companion Portal for ({@link portalHostname}). */
export interface AskedHostname {
  appUrn: AppUrn;
  appName: string;
  hostname: string;
}

type SyncAnswer = Pick<CloudflareSyncResult, 'failed' | 'failures'>;

/** Cloudflare or the Portal's own storage failed. That says nothing about the address. */
const UNDECIDED: ReadonlySet<string> = new Set(['api_error', 'write_failed', 'zone_unreachable']);

/** The plan has no address left for the app, or another app of this Hub has the name. The Portal keeps no old one then. */
const WITHOUT_ADDRESS: ReadonlySet<string> = new Set(['subdomain_quota_exceeded', 'duplicate_subdomain']);

/**
 * The address Companion Portal builds for an app: `<app>-<device>-<organization>.<domain>`.
 *
 * `buildPublicWebIdentity` differs in two cases. The Portal keeps an underscore, which a custom app without
 * a public name of its own has (`<app>-_user`), and it names a device that is called like its organization.
 * So the end comes from the Hub's own name, `hub-<device>-<organization>`, which the Portal built.
 */
export function portalHostname(app: { subdomain: string; hubSubdomain?: string | null; orgSlug: string; publicDomainRoot: string }): string {
  const label = (app.subdomain.split('.')[0] ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[-_]+|[-_]+$/g, '');
  const deviceAndOrganization = app.hubSubdomain?.replace(/^hub-/, '') || app.orgSlug;

  return normalizeHostname(`${label}-${deviceAndOrganization}.${app.publicDomainRoot}`);
}

/**
 * The public address each app has once Companion Portal has answered a sync.
 *
 * The answer names only the apps it refused, and not the address such an app still has. So the Hub goes by
 * the one it stored last, wherever the Portal keeps that too (CI-Portal#1216). In doubt the app gets none,
 * and a visitor ends at the Hub. An app that the sync leaves out has none either.
 *
 * `remembered` is `null` before the first answer.
 */
export function settleServedHostnames(params: {
  asked: readonly AskedHostname[];
  answer: SyncAnswer;
  remembered: Readonly<ServedHostnames> | null;
}): ServedHostnames {
  const { asked, answer, remembered } = params;
  const settled: ServedHostnames = {};

  for (const app of asked) {
    const refusal = refusalOf(app, asked, answer);

    if (!refusal || refusal.servedHostname) {
      settled[app.appUrn] = refusal?.servedHostname ?? app.hostname;
      continue;
    }

    // Before the first answer, the refused address may be the one the app has: an outage at that moment
    // does not end the sign-in to an app that has been there all along.
    const had = remembered ? remembered[app.appUrn] : refusal.hostname;

    if (had && stillHas(had, app, refusal) && !tradesNames(app, had, asked, remembered)) {
      settled[app.appUrn] = had;
    }
  }

  return settled;
}

/** Why an app is not published as it asked. */
interface Refusal {
  reason: string;
  /** The refused address. The Portal names none for an app it left out before it got to one. */
  hostname?: string;
  /** Where the app is published instead (CI-Portal#841). */
  servedHostname?: string | null;
  /** Another app of the sync has the same name. Without an address, the refusal may be about that one. */
  isAmbiguous: boolean;
}

/** Whether a refused app is still at `had`, its address until now. */
function stillHas(had: string, app: AskedHostname, { reason, hostname, isAmbiguous }: Refusal): boolean {
  if (hostname) {
    return hostname === had ? UNDECIDED.has(reason) : !WITHOUT_ADDRESS.has(reason);
  }

  // Of the apps it left out, the Portal keeps the address of one with a new name, not of one with a new domain.
  return isAmbiguous ? had === app.hostname : firstLabel(had) !== firstLabel(app.hostname);
}

/**
 * Whether another app of this Hub asks for the name of `had`, or had the name `app` asks for now. The Portal
 * gives a name to one app only, whatever its domain, and then keeps no old address for the refused one.
 */
function tradesNames(app: AskedHostname, had: string, asked: readonly AskedHostname[], remembered: Readonly<ServedHostnames> | null): boolean {
  const isAskedByAnother = asked.some(({ appUrn, hostname }) => appUrn !== app.appUrn && firstLabel(hostname) === firstLabel(had));
  const wasAnothers = Object.entries(remembered ?? {}).some(
    ([appUrn, hostname]) => appUrn !== app.appUrn && firstLabel(hostname) === firstLabel(app.hostname),
  );

  return isAskedByAnother || wasAnothers;
}

/** What the answer says against `app`, or `null` when it is published as it asked. */
function refusalOf(app: AskedHostname, asked: readonly AskedHostname[], { failed, failures }: SyncAnswer): Refusal | null {
  // An entry carries the app's name only, and apps from two stores can share one. The address tells them apart.
  const namesakes = asked.filter(({ appName, appUrn }) => appName === app.appName && appUrn !== app.appUrn);
  const named = failures.filter((entry) => entry.app === app.appName);
  // With an entry for each of them, all are refused.
  const isAmbiguous = namesakes.length > 0 && named.length <= namesakes.length;
  const failure =
    named.find((entry) => refusedHostname(entry) === app.hostname) ??
    named.find((entry) => !namesakes.some(({ hostname }) => firstLabel(hostname) === firstLabel(refusedHostname(entry))));

  if (failure) {
    return { reason: failure.reason, hostname: refusedHostname(failure), servedHostname: readServedHostname(failure), isAmbiguous };
  }

  // An older Portal lists the app in `failed` and gives no reason.
  const unexplained = failed.filter((name) => name === app.appName).length > named.length;

  return unexplained ? { reason: 'unexplained', isAmbiguous } : null;
}

function refusedHostname({ hostname }: PublicDnsFailure): string | undefined {
  return typeof hostname === 'string' ? normalizeHostname(hostname) : undefined;
}

function firstLabel(hostname: string | undefined): string | undefined {
  return hostname?.split('.')[0];
}
