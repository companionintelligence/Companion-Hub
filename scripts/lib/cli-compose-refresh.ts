/**
 * `cihub compose refresh` — replace an appliance's installed `docker-compose.prod.yml` with the one
 * built into this cihub, and recreate the Hub and its registered connector on it.
 *
 * The seed writes the installed compose. Image updates migrate only the shipped wildcard Hub
 * port when the target image supports private origins. Other compose fixes require a refresh. `init: true` (the Hub is PID 1 with no
 * SIGTERM handler, so `docker restart` waited out the 10 s grace and was SIGKILLed) was applied by
 * hand with sed on core-2 on 2026-10-03 for exactly that reason.
 *
 * The seed is not a way to refresh it: it also rewrites the env file with new JWT, database and
 * RabbitMQ secrets. A refresh only updates the derived HUB_TAILNET_IP in the env files.
 *
 * Dry run by default. `--execute` backs the file up, writes the new one, has Docker Compose resolve
 * it against the node's own env file, recreates the Hub and puts the old file back if either fails.
 * Compose gets what `cihub up` gives it (envOverridesForContext): the pinned engine with its TLS
 * settings, plus the data dir and env file in the form that engine mounts. Without them a Windows
 * install sent `C:/...` bind sources to the engine in WSL, which refused them.
 *
 * Not where the desktop app owns the install: it copies its own compose file over this one every
 * time it starts the Hub, so a refresh would last until the next start.
 */
import { copyFileSync, existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { hasRegisteredCloudflareTunnelAtDataDir } from './cli-compose-env.js';
import { isDesktopAppEnvFile } from '../init-hub-data-dirs.js';
import { BUNDLED_HUB_COMPOSE } from './bundled-hub-assets.generated.js';
import { runBestEffort } from './cli-proc.js';
import { BASE_COMMAND } from './cli-types.js';
import { cliFail, cliOk, cliWarn, colorize, printMessageBox } from './cli-ui.js';
import { isApplianceMode } from './cli-repo-context.js';
import { envOverridesForContext, resolveHubContext } from './hub-context.js';
import { ensureHubImage } from './hub-image.js';
import { prepareHubPublish } from './hub-api-publish.js';
import { applianceEnvFilePaths, resolveProdApplianceContext } from './paths.js';

const DESKTOP_OWNED = [
  'The desktop app owns this Hub: it writes its own copy of this file every time it starts the Hub, so a refresh would not last.',
  'Update the desktop app instead; its compose file comes with it.',
];

export interface ComposeRefreshArgs {
  execute: boolean;
  /** Write the file and validate it, but leave the running Hub as it is. */
  recreate: boolean;
}

export function parseComposeRefreshArgs(args: string[]): ComposeRefreshArgs {
  const parsed: ComposeRefreshArgs = { execute: false, recreate: true };
  for (const arg of args) {
    if (arg === '--execute') parsed.execute = true;
    else if (arg === '--no-recreate') parsed.recreate = false;
    else throw new Error(`Unknown option for compose refresh: ${arg}`);
  }
  return parsed;
}

export interface LineChanges {
  added: string[];
  removed: string[];
}

/**
 * The lines in `next` that `current` lacks and the reverse, as multisets: enough to tell an
 * operator what a refresh changes without a diff tool on a headless box. Order is not compared, so
 * a pure reordering reads as no change.
 */
export function lineChanges(current: string, next: string): LineChanges {
  const count = (text: string): Map<string, number> => {
    const lines = new Map<string, number>();
    for (const line of text.split('\n')) lines.set(line, (lines.get(line) ?? 0) + 1);
    return lines;
  };
  const before = count(current);
  const after = count(next);
  const surplus = (from: Map<string, number>, against: Map<string, number>): string[] => {
    const out: string[] = [];
    for (const [line, n] of from) {
      for (let i = 0; i < n - (against.get(line) ?? 0); i += 1) out.push(line);
    }
    return out.filter((line) => line.trim() !== '');
  };
  return { added: surplus(after, before), removed: surplus(before, after) };
}

/** `20261003-211650`, local time, for a backup name that sorts. */
export function backupStamp(date: Date): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}${p(date.getMonth() + 1)}${p(date.getDate())}-${p(date.getHours())}${p(date.getMinutes())}${p(date.getSeconds())}`;
}

const MAX_SHOWN = 12;

function shown(prefix: string, lines: string[]): string[] {
  const head = lines.slice(0, MAX_SHOWN).map((line) => `  ${prefix} ${line.trim().slice(0, 100)}`);
  return lines.length > MAX_SHOWN ? [...head, `  ${prefix} … and ${lines.length - MAX_SHOWN} more`] : head;
}

export async function runComposeRefreshCommand(rawArgs: string[]): Promise<void> {
  const args = parseComposeRefreshArgs(rawArgs);
  const title = 'Compose refresh';
  if (!isApplianceMode()) {
    printMessageBox(
      title,
      [cliFail(`${BASE_COMMAND} compose refresh targets an installed appliance; this is a checkout, where the compose file is the repo's own.`)],
      'red',
    );
    process.exitCode = 1;
    return;
  }
  const ctx = resolveProdApplianceContext();
  if (!ctx.exists) {
    printMessageBox(
      title,
      [cliFail(`No installed Hub at ${ctx.dataDir} (need docker-compose.prod.yml and an env file). Run ${BASE_COMMAND} setup first.`)],
      'red',
    );
    process.exitCode = 1;
    return;
  }

  // The desktop app's copy on Windows has CRLF line ends, which made every line read as changed.
  const current = readFileSync(ctx.composePath, 'utf8').replace(/\r\n/g, '\n');
  const changes = lineChanges(current, BUNDLED_HUB_COMPOSE);
  const lines = [`${ctx.composePath}`, `compose built into this ${BASE_COMMAND}`];
  if (current === BUNDLED_HUB_COMPOSE) {
    printMessageBox(title, [...lines, '', cliOk('already identical — nothing to refresh')], 'green');
    return;
  }
  lines.push(
    '',
    `${changes.added.length} line(s) added, ${changes.removed.length} removed`,
    ...shown('+', changes.added),
    ...shown('-', changes.removed),
  );
  if (changes.added.length === 0 && changes.removed.length === 0) {
    lines.push(cliWarn('only line order or blank lines differ'));
  }
  const desktopOwned = isDesktopAppEnvFile(ctx.envFilePath);
  // A pinned older image cannot move a running connector onto the private
  // origin bridge. Refresh both together, unless the owner cleared the token.
  const registered =
    hasRegisteredCloudflareTunnelAtDataDir(ctx.dataDir) &&
    ![join(ctx.dataDir, '..', 'tunnel'), join(ctx.dataDir, 'tunnel')].some((dir) => existsSync(join(dir, '.user-cleared-token')));
  const target = registered ? 'the Hub and its Cloudflare connector' : 'the Hub';
  if (!args.execute) {
    if (desktopOwned) {
      lines.push('', ...DESKTOP_OWNED.map((line) => cliWarn(line)), colorize('Dry run: nothing changed. --execute is refused on this Hub.', 'dim'));
      printMessageBox(title, lines, 'yellow');
      return;
    }
    lines.push('', colorize(`Dry run — nothing changed. Add --execute to apply${args.recreate ? ` (this also recreates ${target})` : ''}.`, 'dim'));
    printMessageBox(title, lines, 'cyan');
    return;
  }
  if (desktopOwned) {
    lines.push('', ...DESKTOP_OWNED.map((line) => cliFail(line)), 'Nothing was changed.');
    printMessageBox(title, lines, 'red');
    process.exitCode = 1;
    return;
  }

  // Before the file is touched: choosing the engine can stop the command.
  const engine = envOverridesForContext(resolveHubContext('prod'));
  // The recreate below runs whatever the env file names, and compose would fetch a missing one unchecked.
  if (args.recreate && !(await ensureHubImage(ctx.envFilePath, { refresh: false, env: engine, cwd: ctx.dataDir }))) {
    process.exitCode = 1;
    return;
  }
  const publish = prepareHubPublish({ env: engine, envFiles: applianceEnvFilePaths(ctx.dataDir), cwd: ctx.dataDir });
  const envOverrides = { ...engine, ...publish };

  const backup = `${ctx.composePath}.bak-${backupStamp(new Date())}`;
  copyFileSync(ctx.composePath, backup);
  const staged = `${ctx.composePath}.refresh-tmp`;
  writeFileSync(staged, BUNDLED_HUB_COMPOSE, 'utf8');
  renameSync(staged, ctx.composePath);
  lines.push('', cliOk(`backed up the old file to ${backup}`));

  // Compose resolving the new file against THIS node's env file catches a variable the new compose
  // requires and the old env never had, before the running Hub is touched.
  const base = ['compose', '--env-file', ctx.envFilePath, '--project-name', 'ci-hub', '-f', ctx.composePath];
  if (registered) base.push('--profile', 'cloudflare');
  const services = registered ? ['ci-hub', 'cloudflared'] : ['ci-hub'];
  // Streamed, so the operator sees which variable or key compose stopped on.
  if (!runBestEffort('docker', [...base, 'config', '--quiet'], envOverrides, ctx.dataDir)) {
    copyFileSync(backup, ctx.composePath);
    lines.push(cliFail("docker compose could not resolve the new file against this node's env file; the old one is back in place"));
    printMessageBox(title, lines, 'red');
    process.exitCode = 1;
    return;
  }
  lines.push(cliOk("docker compose resolves it against this node's env file"));

  if (!args.recreate) {
    lines.push(cliWarn(`--no-recreate leaves ${target} running with the previous settings`));
    printMessageBox(title, lines, 'yellow');
    return;
  }
  printMessageBox(title, [...lines, '', `Recreating ${target}. The queue, database and apps stay running.`], 'cyan');
  // `config` cannot see a bind source the engine refuses, so `up` can still fail. Put the old file
  // back then, rather than leave one the Hub cannot start on.
  if (!runBestEffort('docker', [...base, 'up', '-d', '--no-deps', '--force-recreate', '--no-build', ...services], envOverrides, ctx.dataDir)) {
    copyFileSync(backup, ctx.composePath);
    // --force-recreate may already have removed either container. An older
    // stack without a connector service must still be able to restore the Hub.
    const previous = /^ {2}cloudflared:[ \t]*$/m.test(current) ? services : ['ci-hub'];
    const restarted = runBestEffort('docker', [...base, 'up', '-d', '--no-deps', '--no-build', ...previous], envOverrides, ctx.dataDir);
    printMessageBox(
      title,
      [
        cliFail(`docker compose could not recreate ${target} with the new file; the old one is back in place`),
        restarted
          ? cliOk(previous.length === 2 ? 'the Hub and connector are running on the old file' : 'the Hub is running on the old file')
          : `The Hub did not start on the old file either. ${BASE_COMMAND} restart starts the whole stack on it.`,
      ],
      'red',
    );
    process.exitCode = 1;
    return;
  }
  console.log(cliOk(`done. To undo: cp ${backup} ${ctx.composePath}, then ${BASE_COMMAND} restart`));
}
