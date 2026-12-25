/**
 * Read-only diagnostics: `cihub logs`, `cihub status`, `cihub doctor`, and `cihub uninstall`.
 *
 * `doctor` composes sections from the bridge and network diagnostics modules so each area can
 * grow its own checks without this file learning about them.
 */

import { existsSync, realpathSync } from 'node:fs';
import path, { join } from 'node:path';
import { runBridgeDoctorSection } from '../bridge-diagnostics-cli.js';
import { parseEnvFile } from '../env-file.js';
import { type AppTeardownPlan, planAppTeardown, runHubCleanup } from '../hub-cleanup-lib.js';
import { runNetworkDoctorSection } from '../network-diagnostics-cli.js';
import { HubUnreachableError, resolveHubApiBase } from '../public-web-cli.js';
import {
  hasCloudflareTunnelToken,
  hasCloudflareTunnelTokenAtDataDir,
  hasRegisteredCloudflareTunnel,
  hasRegisteredCloudflareTunnelAtDataDir,
} from './cli-compose-env.js';
import { fetchHubClaimStatus, HubClaimNoDeviceKey, type HubClaimStatus } from './hub-claim.js';
import { fetchRegistrationPhase, RegistrationPhaseRouteMissing, type RegistrationPhaseResponse } from './register-hub.js';
import { commandExists, run, runCapture } from './cli-proc.js';
import { confirmDestructiveAction } from './cli-prompt.js';
import { checkDockerAvailable, isHubRepoRoot, requireRepoRoot } from './cli-repo-context.js';
import { printAppTeardownPlan } from './cli-teardown.js';
import { BASE_COMMAND, type HubEnv } from './cli-types.js';
import { bold, cliFail, cliOk, cliWarn, colorize, dim, printMessageBox, STEP_ICONS, type Tone } from './cli-ui.js';
import { runDeviceIdDoctorSection } from './device-id-doctor.js';
import { cliUpdateInstructions, gatherSkew, readStackBuild, type SkewSnapshot } from './cli-version-skew.js';
import { inspectImagePin, type PinReport } from './cli-image-pin.js';
import { discoverComposeIdentity, HUB_CONTAINER_NAMES } from './compose-discovery.js';
import { hostOllamaEnv } from './host-ollama.js';
import { composeArgsForContext, envOverridesForContext, type HubContext, requireRepoOrApplianceContext, resolveHubContext } from './hub-context.js';
import { removeLoginStartUnit } from './login-start-unit.js';
import { resolveRootFolderHost } from './paths.js';

export function logsHub(env: HubEnv, service?: string) {
  const ctx = resolveHubContext(env);
  const envOverrides = envOverridesForContext(ctx);
  const args = composeArgsForContext(ctx);
  args.push('logs', '-f');
  if (service) args.push(service);
  run('docker', args, envOverrides, ctx.cwd);
}

/**
 * Does this Hub have an operator to be?
 *
 * The half-provisioned state doctor exists to catch: `cihub register` succeeded, the device key is
 * on disk, and the `user` table is empty — so every operator-authenticated call answers 409 and the
 * node looks, from the outside, like it has a broken key. Twelve fleet nodes sat like that. Doctor
 * is what an installer runs at the end of a node, so this is where it gets caught.
 *
 * A line, a failure count, and never a guess: a Hub that is not running, or that this machine holds
 * no device key for, has told us nothing about its operators, and reporting a fault there would put
 * a red line on every pre-install machine.
 */
export async function runOperatorDoctorSection(envFileName: string): Promise<{ lines: string[]; failureCount: number; issueCount: number }> {
  let status: HubClaimStatus;

  try {
    status = await fetchHubClaimStatus(envFileName);
  } catch (error) {
    const why =
      error instanceof HubClaimNoDeviceKey
        ? 'no device key on this machine'
        : error instanceof HubUnreachableError
          ? 'Hub not answering'
          : error instanceof Error
            ? error.message.slice(0, 60)
            : String(error).slice(0, 60);

    return { lines: [`Operator             ${colorize(`${STEP_ICONS.pending} unknown`, 'dim')}  ${dim(why)}`], failureCount: 0, issueCount: 0 };
  }

  if (status.operators > 0) {
    return { lines: [`Operator             ${cliOk(`${status.operators} present`)}`], failureCount: 0, issueCount: 0 };
  }

  // Before pairing, having no operator is the expected state, not a fault — there is nothing yet to
  // claim the Hub on behalf of. `cihub register` is the next step, and it is not doctor's business.
  if (!status.registered) {
    return {
      lines: [`Operator             ${cliWarn('none yet')}  ${dim(`register first: ${BASE_COMMAND} register`)}`],
      failureCount: 0,
      issueCount: 1,
    };
  }

  return {
    lines: [`Operator             ${cliFail('none')}  ${dim(`Hub is registered but unclaimed — ${BASE_COMMAND} claim --email <you@example.com>`)}`],
    failureCount: 1,
    issueCount: 1,
  };
}

/** Degraded reasons that only pairing again clears; doctor fails on these rather than noting them. */
const RE_PAIRING_REASONS = new Set(['tunnel_token_missing', 'portal_rejected']);

function describeAge(at: string, now: number): string {
  const seconds = Math.round((now - Date.parse(at)) / 1000);
  if (!Number.isFinite(seconds)) return 'at an unknown time';
  if (seconds < 90) return `${Math.max(seconds, 0)}s ago`;
  if (seconds < 90 * 60) return `${Math.round(seconds / 60)}m ago`;
  if (seconds < 36 * 3600) return `${Math.round(seconds / 3600)}h ago`;
  return `${Math.round(seconds / 86400)}d ago`;
}

/**
 * The registration phase and the last Portal check-in, as doctor lines.
 *
 * A Hub whose device key Portal rejects runs its stack perfectly well, which is why five paired
 * fleet Hubs sat that way for up to a week: nothing on the machine looked wrong. It fails doctor
 * for the same reason an unclaimed Hub does. The machine is fine, and its identity is not, and only
 * a person with a pairing code can fix that.
 *
 * `cloud_validation_failed` and `tunnel_unreachable` are notes: both can clear on their own.
 */
export function describeRegistrationPhase(
  report: RegistrationPhaseResponse,
  now = Date.now(),
): { lines: string[]; failureCount: number; issueCount: number } {
  const reasons = report.degradedReasons ?? [];
  const lines: string[] = [];
  let failureCount = 0;
  let issueCount = 0;

  if (report.phase === 'unregistered') {
    lines.push(`Registration         ${cliWarn('unregistered')}  ${dim(`${BASE_COMMAND} register`)}`);
    return { lines, failureCount, issueCount: 1 };
  }

  if (report.phase === 'paired' || report.phase === 'provisioning') {
    lines.push(`Registration         ${colorize(`${STEP_ICONS.pending} ${report.phase}`, 'dim')}  ${dim('pairing in progress')}`);
    return { lines, failureCount, issueCount };
  }

  if (report.phase === 'starting') {
    lines.push(
      `Registration         ${colorize(`${STEP_ICONS.pending} starting`, 'dim')}  ${dim('the Hub is reading its registration; run doctor again in a few seconds')}`,
    );
    return { lines, failureCount, issueCount };
  }

  if (report.phase === 'degraded') {
    const label = `degraded (${reasons.join(', ') || 'no reason recorded'})`;
    if (reasons.some((reason) => RE_PAIRING_REASONS.has(reason))) {
      const why = reasons.includes('portal_rejected') ? "Portal rejects this Hub's device key" : 'tunnel token missing';
      lines.push(`Registration         ${cliFail(label)}  ${dim(`${why} — pair again: ${BASE_COMMAND} register --code <code>`)}`);
      failureCount = 1;
    } else {
      lines.push(`Registration         ${cliWarn(label)}`);
    }
    issueCount = 1;
  } else {
    lines.push(`Registration         ${cliOk(report.phase)}`);
  }

  const checkIn = report.lastCheckIn;
  if (!checkIn) {
    lines.push(`Portal check-in      ${colorize(`${STEP_ICONS.pending} none yet`, 'dim')}  ${dim('none sent since the Hub started')}`);
  } else if (checkIn.httpStatus !== null && checkIn.httpStatus >= 200 && checkIn.httpStatus < 300) {
    lines.push(`Portal check-in      ${cliOk(`accepted (HTTP ${checkIn.httpStatus})`)}  ${dim(describeAge(checkIn.at, now))}`);
  } else {
    const outcome = checkIn.httpStatus === null ? 'no response' : `HTTP ${checkIn.httpStatus}${checkIn.code ? ` ${checkIn.code}` : ''}`;
    // The Hub waits ten minutes before it believes a rejection, because Portal answers a database
    // error with the same 401. Until then the phase says nothing about it, so the line has to.
    const unconfirmedRejection =
      !reasons.includes('portal_rejected') && (checkIn.httpStatus === 401 || checkIn.httpStatus === 403 || checkIn.code === 'DEVICE_NOT_ACTIVE');
    const detail = [
      checkIn.error,
      describeAge(checkIn.at, now),
      unconfirmedRejection ? 'Portal refuses the device key; if that lasts 10 min, pair again' : '',
    ]
      .filter(Boolean)
      .join(', ');
    lines.push(`Portal check-in      ${failureCount > 0 ? cliFail(outcome) : cliWarn(outcome)}  ${dim(detail)}`);
    issueCount = 1;
  }

  return { lines, failureCount, issueCount };
}

/** Reads `GET /api/registration/phase`, which never sends a check-in, and reports it. */
export async function runRegistrationDoctorSection(envFileName: string): Promise<{ lines: string[]; failureCount: number; issueCount: number }> {
  try {
    return describeRegistrationPhase(await fetchRegistrationPhase(resolveHubApiBase(envFileName)));
  } catch (error) {
    // Not having asked is not the same as having been told no; see `runOperatorDoctorSection`.
    const why =
      error instanceof HubUnreachableError
        ? 'Hub not answering'
        : error instanceof RegistrationPhaseRouteMissing
          ? 'Hub build predates /api/registration/phase'
          : error instanceof Error
            ? error.message.slice(0, 60)
            : String(error).slice(0, 60);

    return { lines: [`Registration         ${colorize(`${STEP_ICONS.pending} unknown`, 'dim')}  ${dim(why)}`], failureCount: 0, issueCount: 0 };
  }
}

/**
 * Do the CLI and the Hub stack come from the same build?
 *
 * Doctor is where a node's state is supposed to become visible, and this was the one mismatch it
 * could not see. On beta-max, 2026-09-21, every line of `cihub doctor` was green while the CLI was
 * `0.2.72` and the stack an untagged image matching no published tag — so `cihub pool ceiling`, a
 * merged and documented command, answered `Unknown pool subcommand`. A runbook is written against
 * the repo; this line is how an operator finds out the machine is behind it.
 *
 * Only a *proven* mismatch fails: two builds that each name a release, and name different ones.
 * A `dev` node whose image carries no release tag is reported as a warning — that state is normal
 * there, and failing it would put a red line on every development machine in the fleet.
 */
export function describeVersionSkewSection(snapshot: SkewSnapshot): { lines: string[]; failureCount: number; issueCount: number } {
  const [headline, ...rest] = snapshot.report.lines;
  const label = 'CLI vs stack        ';
  const advice = rest.map((line) => line.trim()).filter(Boolean);
  if (snapshot.report.severity === 'ok') {
    return { lines: [`${label} ${cliOk(headline)}`], failureCount: 0, issueCount: 0 };
  }
  const fix = cliUpdateInstructions(snapshot.channel, snapshot.stack?.version ?? undefined)[0];
  const status = snapshot.report.severity === 'fail' ? cliFail(headline) : cliWarn(headline);
  return {
    lines: [
      `${label} ${status}`,
      ...advice.slice(0, 1).map((line) => `${' '.repeat(label.length)} ${dim(line)}`),
      `${' '.repeat(label.length)} ${dim(`fix: ${fix}`)}`,
    ],
    failureCount: snapshot.report.severity === 'fail' ? 1 : 0,
    issueCount: 1,
  };
}

/** Impure wrapper: reads the running container and this binary's own stamp, then describes them. */
export function runVersionSkewDoctorSection(): { lines: string[]; failureCount: number; issueCount: number } {
  return describeVersionSkewSection(gatherSkew());
}

/**
 * Is this node running the image its env file says it runs?
 *
 * Fifteen of seventeen fleet appliances were recreated onto a new `:dev` digest on 2026-09-21 while
 * their env files went on naming an older one, untouched since the day before. Nothing on any of
 * those machines said so: the containers were healthy, the Hub served, and each node was one
 * restart away from silently reverting to the build it had been moved off.
 *
 * A failure rather than a note, and for a different reason from the CLI-vs-stack line above: a
 * version skew costs you a missing command until someone updates, while this one undoes itself the
 * next time the machine boots. The env file compose actually read is the one consulted, which on
 * that fleet is `.env.dev` and not the `.env` this CLI would otherwise have guessed.
 */
export function describeImagePinSection(report: PinReport, envFile: string): { lines: string[]; failureCount: number; issueCount: number } {
  const label = 'Image pin           ';
  if (report.severity === 'ok') {
    // A node with nothing pinned, and a node with no container, have both answered the question.
    return { lines: [`${label} ${colorize(`${STEP_ICONS.pending} ${report.headline}`, 'dim')}`], failureCount: 0, issueCount: 0 };
  }
  void envFile;
  return {
    // Every line, not a sample: `describePinDrift` returns the file it read, what a restart would do,
    // and the command that fixes it, and dropping any of the three leaves the operator guessing.
    lines: [`${label} ${cliFail(report.headline)}`, ...report.lines.map((line) => `${' '.repeat(label.length)} ${dim(line)}`)],
    failureCount: 1,
    issueCount: 1,
  };
}

/** Impure wrapper: the compose identity, the env file it names, and the running image. */
export function runImagePinDoctorSection(fallbackEnvFile: string): { lines: string[]; failureCount: number; issueCount: number } {
  const pin = inspectImagePin(discoverComposeIdentity(), fallbackEnvFile, readStackBuild()?.reference ?? null);
  return describeImagePinSection(pin.report, pin.envFile);
}

/** Where the running Hub container came from. */
export interface RunningHubOrigin {
  /** `com.docker.compose.project.working_dir`; null for a container compose did not create. */
  workingDir: string | null;
  /** Whether that folder is a CI-Hub checkout, which decides where doctor has to run to check it. */
  workingDirIsCheckout: boolean;
}

/**
 * The box that names the Hub doctor checks from inside a checkout.
 *
 * The file checks read the checkout, while the live checks reach whatever runs under the fixed
 * container names. When that is a Hub started from another folder, the report described two Hubs as
 * one and never said so (CI-Hub#1697). `running` is null when no Hub runs or Docker cannot say.
 */
export function describeCheckoutTarget(checkoutRoot: string, running: RunningHubOrigin | null): { title: string; lines: string[]; tone: Tone } {
  const title = 'Targeting checkout';
  const lines = ['CI-Hub checkout here — operating on this checkout:', dim(checkoutRoot)];
  const otherFolder = running?.workingDir && path.resolve(running.workingDir) !== path.resolve(checkoutRoot) ? running.workingDir : null;
  if (!otherFolder) return { title, lines, tone: 'cyan' };
  return {
    title,
    lines: [
      ...lines,
      'The running Hub was started from another folder:',
      dim(otherFolder),
      'File checks, such as env file and root folder, describe this checkout.',
      'Live checks, such as operator, registration, and bridge, reach that Hub.',
      running?.workingDirIsCheckout
        ? `To check that Hub, run ${BASE_COMMAND} doctor in that checkout.`
        : `To check that Hub, run ${BASE_COMMAND} doctor from outside this checkout.`,
    ],
    tone: 'yellow',
  };
}

/** Symlinks resolved, so one folder reached by two paths compares equal; a path that is gone stays as given. */
function realPathOrSelf(dir: string): string {
  try {
    return realpathSync(dir);
  } catch {
    return dir;
  }
}

/** Impure wrapper: asks Docker for the running Hub container. Null when none runs or Docker cannot be asked. */
export function readRunningHubOrigin(): RunningHubOrigin | null {
  const result = runCapture('docker', [
    'ps',
    '--filter',
    'status=running',
    ...HUB_CONTAINER_NAMES.flatMap((name) => ['--filter', `name=^/${name}$`]),
    '--format',
    '{{.Names}}\t{{.Label "com.docker.compose.project.working_dir"}}',
  ]);
  if (!result.ok) return null;
  const [container, label] = (result.stdout.split('\n').find(Boolean) ?? '').split('\t');
  if (!container?.trim()) return null;
  const workingDir = label?.trim() ? realPathOrSelf(label.trim()) : null;
  return { workingDir, workingDirIsCheckout: workingDir ? isHubRepoRoot(workingDir) : false };
}

export async function doctorHub(env: HubEnv, options?: { repairNetworks?: boolean }) {
  const ctx = resolveHubContext(env);
  if (ctx.appliance) {
    requireRepoOrApplianceContext('cihub doctor', 'allow-missing');
  } else {
    requireRepoRoot('cihub doctor');
    // Outside a checkout, requireRepoOrApplianceContext already names the data dir it targets.
    const target = describeCheckoutTarget(realPathOrSelf(ctx.cwd), readRunningHubOrigin());
    printMessageBox(target.title, target.lines, target.tone);
  }
  const resolvePath = (p: string) => (path.isAbsolute(p) ? p : join(process.cwd(), p));
  const envFileName = ctx.envFile;
  const rootFolderHost = ctx.appliance ? (ctx.dataDir as string) : resolveRootFolderHost(envFileName);
  const composeFiles = ctx.composeFiles;
  const networkSection = await runNetworkDoctorSection(envFileName, { repairNetworks: options?.repairNetworks });
  // Host services the Hub dials over the Docker bridge. A default-deny host
  // firewall drops these silently and the failure is invisible from the host,
  // so it is checked from inside the container.
  const bridgeSection = await runBridgeDoctorSection(envFileName);
  // The checks about the Hub's own identity rather than the machine under it.
  const operatorSection = await runOperatorDoctorSection(envFileName);
  const registrationSection = await runRegistrationDoctorSection(envFileName);
  const dockerOk = checkDockerAvailable();
  const composeOk = runCapture('docker', ['compose', 'version']).ok;
  const composeFilesFound = composeFiles.every((file) => existsSync(resolvePath(file)));
  // Read on the host, from the env file compose hands the Hub: a DEVICE_ID copied from another machine.
  const deviceIdSection = runDeviceIdDoctorSection(envFileName);
  // The two distribution channels, side by side. Cheap (two `docker inspect` calls) and the only
  // place either version is ever named next to the other.
  const versionSection = runVersionSkewDoctorSection();
  // And whether the env file still names the image that is actually running — the other half of
  // "the recorded version and the real one disagree", and the one that reverts itself on reboot.
  const imagePinSection = runImagePinDoctorSection(ctx.appliance ? join(ctx.dataDir as string, '.env') : envFileName);
  const lines = [
    `Docker               ${dockerOk ? cliOk('available') : cliFail('unavailable')}`,
    `Docker Compose       ${composeOk ? cliOk('available') : cliFail('unavailable')}`,
    `Env file             ${existsSync(resolvePath(envFileName)) ? cliOk('found') : cliWarn('missing')}  ${envFileName}`,
    `Root folder          ${existsSync(rootFolderHost) ? cliOk('present') : cliWarn('missing')}  ${rootFolderHost}`,
    `Compose files        ${composeFilesFound ? cliOk('found') : cliFail('missing')}  ${composeFiles.join(', ')}`,
    `Tunnel token         ${doctorTunnelTokenStatus(ctx)}`,
    ...versionSection.lines,
    ...imagePinSection.lines,
    ...deviceIdSection.lines,
    ...operatorSection.lines,
    ...registrationSection.lines,
    ...networkSection.lines,
    ...bridgeSection.lines,
  ];
  // Which local checks may fail the command is already decided by how each line is drawn: `cliFail`
  // is a machine that cannot run the stack, `cliWarn` is state doctor exists to report — a missing
  // env file before setup is an answer, not a fault.
  const failureCount =
    [dockerOk, composeOk, composeFilesFound].filter((ok) => !ok).length +
    versionSection.failureCount +
    imagePinSection.failureCount +
    deviceIdSection.failureCount +
    networkSection.failureCount +
    bridgeSection.failureCount +
    operatorSection.failureCount +
    registrationSection.failureCount;
  const issueCount =
    versionSection.issueCount +
    imagePinSection.issueCount +
    networkSection.issueCount +
    bridgeSection.issueCount +
    operatorSection.issueCount +
    registrationSection.issueCount;
  printMessageBox(`Hub doctor  [${ctx.env}]`, lines, failureCount > 0 ? 'red' : issueCount > 0 ? 'yellow' : 'cyan');
  if (failureCount > 0) process.exitCode = 1;
}

/**
 * Tunnel token lives at `<ROOT>/../tunnel/token` (compose bind), or the legacy nested
 * `<dataDir>/tunnel/token`. Uses the same rules as profile detection: a token only turns the
 * tunnel on beside the backend's `registration.json`, so a token without it is called out.
 */
function doctorTunnelTokenStatus(ctx: HubContext): string {
  const dataDir = ctx.appliance ? ctx.dataDir : undefined;
  const registered = dataDir ? hasRegisteredCloudflareTunnelAtDataDir(dataDir) : hasRegisteredCloudflareTunnel(ctx.envFile);
  if (registered) return cliOk('present');
  const tokenPresent = dataDir ? hasCloudflareTunnelTokenAtDataDir(dataDir) : hasCloudflareTunnelToken(ctx.envFile);
  if (tokenPresent) return cliWarn('present, no registration marker (tunnel stays off)');
  return colorize(`${STEP_ICONS.pending} absent`, 'dim');
}

/**
 * The apps `cihub uninstall` removes with their volumes and images, listed as `cihub reset` lists
 * them, and what runHubCleanup removes after them.
 */
function printUninstallPlan(plan: AppTeardownPlan) {
  const notes: string[] = [];
  if (plan.projects.length > 0) notes.push(dim("The apps' images are removed too."));
  notes.push(
    dim(
      'Then the Hub\'s own containers and networks, its volumes (every one compose labelled for a Hub project, hub-compose.yml ones included, and its queue\'s unnamed ones) and every container whose name contains "e2e-".',
    ),
  );
  if (!plan.listed) notes.push('Docker did not list its containers, so this list may be incomplete.');
  printAppTeardownPlan('Apps and containers this uninstall removes', plan, notes);
}

export async function uninstallHub(force: boolean) {
  requireRepoRoot('cihub uninstall');
  printUninstallPlan(planAppTeardown((args) => runCapture('docker', args), { removeVolumes: true }));
  const confirmed = await confirmDestructiveAction('Uninstalling CI-Hub', force, 'Remove CI-Hub runtime state from this machine? [y/N]: ');
  if (!confirmed) {
    printMessageBox('Uninstall cancelled', ['Left Docker volumes, configs, and caches untouched.'], 'yellow');
    return;
  }
  const summary = runHubCleanup();
  // The service that starts the Hub after login would find nothing to start; take it away too.
  summary.attemptedCommands += 1;
  if (!removeLoginStartUnit()) summary.failedCommands += 1;
  const failures = summary.failedDirs + summary.failedCommands;
  printMessageBox(
    failures > 0 ? 'Uninstall incomplete' : 'Uninstall complete',
    [
      `removed directories: ${summary.removedDirs}`,
      `skipped directories: ${summary.skippedDirs}`,
      `directory failures: ${summary.failedDirs}`,
      `commands attempted: ${summary.attemptedCommands}`,
      `command failures: ${summary.failedCommands}`,
    ],
    failures > 0 ? 'red' : 'green',
  );
  // State the operator asked to be gone is still on the machine; a re-run or manual removal is owed.
  if (failures > 0) process.exitCode = 1;
}

export function findComposeName(keyword: string): string {
  const { stdout } = runCapture('docker', [
    'ps',
    '--filter',
    'label=com.docker.compose.project=ci-hub',
    '--filter',
    `name=${keyword}`,
    '--format',
    '{{.Names}}',
  ]);
  return stdout.split('\n').find(Boolean) || '';
}

/** How long `cihub status` waits for the machine's own Ollama. Its address may be one that nothing answers at. */
const HOST_OLLAMA_TIMEOUT_MS = 5_000;

export function showStatus(env: HubEnv) {
  if (!checkDockerAvailable()) {
    printMessageBox('Hub status', ['Docker is not running or not reachable.'], 'red');
    return;
  }

  // Outside a checkout this is the installed Hub, whatever folder the command runs in.
  const ctx = resolveHubContext(env);
  const fileVars = parseEnvFile(ctx.envFile);
  const lines: string[] = [];

  // -- containers --
  const { stdout: psOut } = runCapture('docker', [
    'ps',
    '-a',
    '--filter',
    'label=com.docker.compose.project=ci-hub',
    '--format',
    '{{.Names}}\t{{.Status}}\t{{.Ports}}',
  ]);
  lines.push(dim('Containers'));
  if (psOut) {
    for (const row of psOut.split('\n').filter(Boolean)) {
      const [name, status, ports] = row.split('\t');
      const isUp = (status || '').toLowerCase().startsWith('up');
      const dot = isUp ? colorize(STEP_ICONS.done, 'green') : colorize(STEP_ICONS.fail, 'red');
      const portsStr = ports ? dim(`  ${ports}`) : '';
      lines.push(`  ${dot} ${bold(name || '')}  ${dim(status || '')}${portsStr}`);
    }
  } else {
    lines.push(`  ${dim('No CI-Hub containers \u2014 run: cihub up')}`);
  }

  // -- network / access URLs --
  lines.push('');
  lines.push(dim('Network'));
  const localPort = (ctx.appliance ? fileVars.API_PORT : fileVars.FRONTEND_PORT || fileVars.BACKEND_PORT) || '5002';
  lines.push(`  Dashboard      ${colorize(`http://localhost:${localPort}`, 'cyan')}`);

  // In an installed Hub's file DOMAIN is the zone the Hub's address is under. That is not a link to this Hub.
  const domain = ctx.appliance ? undefined : fileVars.DOMAIN;
  const cfDomain = process.env.CF_DOMAIN || fileVars.CF_DOMAIN || domain || fileVars.CLOUDFLARE_DOMAIN;
  const tunnelContainer = findComposeName('tunnel') || findComposeName('cloudflared');
  const tunnelUp = tunnelContainer.length > 0;
  if (cfDomain) {
    const cfStatus = tunnelUp ? cliOk('active') : cliWarn('tunnel down');
    lines.push(`  Cloudflare     ${cfStatus}  ${colorize(`https://${cfDomain}`, 'cyan')}`);
  } else if (!tunnelUp && ctx.dataDir && hasRegisteredCloudflareTunnelAtDataDir(ctx.dataDir)) {
    lines.push(`  Cloudflare     ${cliWarn('tunnel down')}`);
  } else {
    lines.push(`  Cloudflare     ${tunnelUp ? cliOk('active') : colorize(`${STEP_ICONS.pending} not configured`, 'dim')}`);
  }

  const headscaleContainer = findComposeName('headscale');
  const { stdout: tsIp } = runCapture('tailscale', ['ip', '--4']);
  const tsIpClean = tsIp.trim();
  const tailscaleActive = tsIpClean.length > 0 || headscaleContainer.length > 0;
  if (tailscaleActive) {
    lines.push(`  Tailscale VPN  ${cliOk('active')}  ${tsIpClean ? colorize(tsIpClean, 'cyan') : dim('(headscale)')}`);
  } else {
    lines.push(`  Tailscale VPN  ${colorize(`${STEP_ICONS.pending} inactive`, 'dim')}`);
  }

  // -- ollama models: the container's, or else those of the Ollama on this machine --
  const ollamaContainer = findComposeName('ollama');
  const ollamaList = ollamaContainer
    ? runCapture('docker', ['exec', ollamaContainer, 'ollama', 'list'])
    : commandExists('ollama')
      ? runCapture('ollama', ['list'], hostOllamaEnv(), HOST_OLLAMA_TIMEOUT_MS)
      : undefined;
  if (ollamaList) {
    lines.push('');
    lines.push(dim('Models (Ollama)'));
    const models = ollamaList.stdout.split('\n').filter(Boolean).slice(1);
    if (!ollamaList.ok) {
      lines.push(`  ${dim('Ollama does not answer')}`);
    } else if (models.length > 0) {
      for (const m of models) lines.push(`  ${dim(m)}`);
    } else {
      lines.push(`  ${dim('None installed \u2014 run: cihub models install llama3')}`);
    }
  }

  printMessageBox(`Hub status  [${ctx.env}]`, lines, 'cyan');
}
