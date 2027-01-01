/**
 * CLI command dispatcher: maps argv to a handler in the `cli-*` command modules.
 *
 * Handlers are imported from the module that owns them rather than through a shared surface,
 * so adding a command touches this file and that module only.
 */
import { readHubApiKeySource, resolveHubApiBase } from '../public-web-cli.js';
import { resolveHubContext } from './hub-context.js';
import { runCatalogLogin, runCatalogLogout, runCatalogSubmit } from './catalog-submit.js';
import {
  normalizeCliArgs,
  normalizeClaimFlags,
  normalizeDetachedFlag,
  normalizeRegisterFlags,
  printRemovedCommand,
  resolveEnvFromArgs,
  resolveUpStartMode,
  usageAndExit,
} from './cli-args.js';
import { runApiKeyCommand } from './cli-api-key.js';
import { runAppCommand } from './cli-app.js';
import { runBulkAppCommand } from './cli-app-bulk.js';
import { isBulkAppAction } from './hub-bulk-apps.js';
import { claimHub } from './cli-claim.js';
import { doctorHub, logsHub, showStatus, uninstallHub } from './cli-doctor.js';
import { printConfig, setupHub, startHub } from './cli-lifecycle.js';
import { runModelsCommand, runPublicWebCommand, setMcpState } from './cli-models.js';
import { runFleetCommand } from './cli-fleet.js';
import { runComposeRefreshCommand } from './cli-compose-refresh.js';
import { runRecoveryCommand } from './cli-recovery.js';
import { runPoolCommand } from './cli-pool.js';
import { runPullImageCommand } from './hub-image.js';
import { confirmDestructiveAction } from './cli-prompt.js';
import { registerHub, showDeviceId, showSetupCode } from './cli-register.js';
import { isApplianceMode } from './cli-repo-context.js';
import { runWriteStatusFile } from './status-file.js';
import { cleanHub, downHub, recreateHub, resetHub, restartHub } from './cli-teardown.js';
import { allowedEnvs, BASE_COMMAND, type HubEnv } from './cli-types.js';
import { printMessageBox, renderHelp, renderManPage } from './cli-ui.js';
import { renderVersion, runConnectCommand, runHostUpdate, runSelfUpdateCommand, runVersionCommand } from './cli-update.js';
import { runWizard } from './cli-wizard.js';

export async function runCli(rawArgs: string[]) {
  const args = normalizeCliArgs(rawArgs);
  const first = args[0];

  if (!first) {
    // Outside a checkout there is no source to run; show help instead of auto-starting a stack.
    if (isApplianceMode()) {
      console.log(renderHelp());
      return;
    }
    await startHub('local-dev', 'local');
    return;
  }

  if (first === '--help' || first === '-h' || first === 'help') {
    console.log(renderHelp());
    return;
  }

  if (first === 'man') {
    console.log(renderManPage());
    return;
  }

  if (first === 'version' || first === '--version' || first === '-v') {
    // Two artifacts, two answers. Rolling the Hub image never updates this binary — they ship
    // through separate channels — so the CLI's version and the running Hub's build routinely differ
    // and both are printed. `--short` keeps the old one-line output for scripts that parse it, and
    // skips the HTTP probe entirely.
    if (args.includes('--short')) {
      console.log(renderVersion());
      return;
    }
    console.log(await runVersionCommand());
    return;
  }

  if (first === 'wizard') {
    await runWizard(resolveEnvFromArgs(args.slice(1)));
    return;
  }

  if (first === 'setup') {
    await setupHub(resolveEnvFromArgs(args.slice(1)));
    return;
  }

  if (first === 'recovery') {
    await runRecoveryCommand(args.slice(1), () => {
      const { envFile } = resolveHubContext('prod');
      return { base: resolveHubApiBase(envFile), key: readHubApiKeySource(envFile).key };
    });
    return;
  }

  if (first === 'register') {
    const { env, ...options } = normalizeRegisterFlags(args.slice(1));
    await registerHub(env, options);
    return;
  }

  if (first === 'claim') {
    const claimArgs = normalizeClaimFlags(args.slice(1));
    await claimHub(claimArgs.env, { email: claimArgs.email });
    return;
  }

  if (first === 'setup-code') {
    showSetupCode(resolveEnvFromArgs(args.slice(1)));
    return;
  }

  if (first === 'device-id') {
    const fromHub = args.includes('--from-hub');
    const env = resolveEnvFromArgs(args.slice(1).filter((arg) => arg !== '--from-hub'));
    await showDeviceId({ fromHub, env });
    return;
  }

  if (first === 'up') {
    const { detached, attached, remaining } = normalizeDetachedFlag(args.slice(1));
    const env = resolveEnvFromArgs(remaining);
    await startHub(resolveUpStartMode(env, { detached, attached }), env);
    return;
  }

  if (first === 'down') {
    downHub(resolveEnvFromArgs(args.slice(1)));
    return;
  }

  if (first === 'restart') {
    const { detached, attached, remaining } = normalizeDetachedFlag(args.slice(1));
    await restartHub(resolveEnvFromArgs(remaining), { detached, attached });
    return;
  }

  if (first === 'recreate') {
    const { detached, attached, remaining } = normalizeDetachedFlag(args.slice(1));
    const force = remaining.includes('--yes');
    const env = resolveEnvFromArgs(remaining.filter((arg) => arg !== '--yes'));
    await recreateHub(env, { detached, attached }, force);
    return;
  }

  if (first === 'logs') {
    const positional = args.slice(1);
    const env = positional[0] && allowedEnvs.includes(positional[0] as HubEnv) ? (positional[0] as HubEnv) : 'local';
    const service = positional[0] && allowedEnvs.includes(positional[0] as HubEnv) ? positional[1] : positional[0];
    if ((service && positional.length > (allowedEnvs.includes(positional[0] as HubEnv) ? 2 : 1)) || (!service && positional.length > 1)) {
      usageAndExit(`Usage: ${BASE_COMMAND} logs [env] [service]`);
    }
    logsHub(env, service);
    return;
  }

  if (first === 'status') {
    if (args.includes('--write-status-file')) {
      process.exitCode = runWriteStatusFile();
      return;
    }

    showStatus(resolveEnvFromArgs(args.slice(1)));
    return;
  }

  if (first === 'config') {
    printConfig(resolveEnvFromArgs(args.slice(1)));
    return;
  }

  if (first === 'doctor') {
    const repairNetworks = args.includes('--repair-networks');
    await doctorHub(resolveEnvFromArgs(args.slice(1).filter((arg) => arg !== '--repair-networks')), { repairNetworks });
    return;
  }

  if (first === 'clean') {
    const force = args.includes('--yes');
    const env = resolveEnvFromArgs(args.slice(1).filter((arg) => arg !== '--yes'));
    if (await confirmDestructiveAction(`Cleaning ${env}`, force, `Remove installed app containers and generated files for ${env}? [y/N]: `)) {
      cleanHub(env);
    } else {
      printMessageBox('Clean cancelled', ['Left generated files untouched.'], 'yellow');
    }
    return;
  }

  if (first === 'reset') {
    const force = args.includes('--yes');
    const dryRun = args.includes('--dry-run');
    const env = resolveEnvFromArgs(args.slice(1).filter((arg) => arg !== '--yes' && arg !== '--dry-run'));
    await resetHub(env, force, dryRun);
    return;
  }

  if (first === 'uninstall') {
    const force = args.includes('--yes');
    await uninstallHub(force);
    return;
  }

  if (first === 'mcp') {
    const sub = args[1];
    const env = resolveEnvFromArgs(args.slice(2));
    if (sub === 'setup') return setMcpState(env, true);
    if (sub === 'shutdown') return setMcpState(env, false);
    if (sub === 'config') return printConfig(env);
    usageAndExit(`Usage: ${BASE_COMMAND} mcp <setup|shutdown|config> [env]`);
  }

  if (first === 'login') {
    await runCatalogLogin(args.slice(1));
    return;
  }

  if (first === 'logout') {
    await runCatalogLogout();
    return;
  }

  if (first === 'submit') {
    await runCatalogSubmit(args.slice(1));
    return;
  }

  if (first === 'catalog') {
    printRemovedCommand('cihub catalog publish', 'cihub submit <dir>', 'Catalog submit never publishes. Staff approve in CI-App-Review.');
  }

  if (first === 'connect') {
    await runConnectCommand(args.slice(1));
    return;
  }

  if (first === 'api-key') {
    runApiKeyCommand(args.slice(1));
    return;
  }

  if (first === 'app') {
    const appArgs = args.slice(1);
    const sub = appArgs[0] ?? '';

    // The sweeps go through the running Hub; every other `app` subcommand drives Docker directly.
    if (isBulkAppAction(sub)) {
      await runBulkAppCommand(sub, appArgs.slice(1));
      return;
    }

    runAppCommand(appArgs);
    return;
  }

  if (first === 'models') {
    runModelsCommand(args.slice(1));
    return;
  }

  if (first === 'public-web') {
    await runPublicWebCommand(args.slice(1));
    return;
  }

  if (first === 'compose') {
    if (args[1] !== 'refresh') usageAndExit(`Unknown compose command: ${args[1] ?? '(none)'}. Try: ${BASE_COMMAND} compose refresh`);
    await runComposeRefreshCommand(args.slice(2));
    return;
  }

  if (first === 'pull-image') {
    await runPullImageCommand(args.slice(1));
    return;
  }

  if (first === 'pool') {
    await runPoolCommand(args.slice(1));
    return;
  }

  if (first === 'fleet') {
    await runFleetCommand(args.slice(1));
    return;
  }

  if (first === 'update') {
    await runHostUpdate(args.slice(1));
    return;
  }

  if (first === 'self-update') {
    await runSelfUpdateCommand(args.slice(1));
    return;
  }

  if (first === 'shutdown') {
    printRemovedCommand('cihub shutdown [env]', 'cihub down [env]');
  }

  if (first === 'hot-reload' || first === 'dev') {
    printRemovedCommand(`cihub ${first} [env]`, 'cihub up local', 'Use the local environment for source-based development.');
  }

  if (first === 'start') {
    printRemovedCommand('cihub start [env]', 'cihub up [env]');
  }

  if (first === 'start:detached') {
    printRemovedCommand('cihub start:detached [env]', 'cihub up [env] --detached');
  }

  if (first === 'purge') {
    printRemovedCommand('cihub purge --yes', 'cihub uninstall --yes');
  }

  usageAndExit(`Unknown command: ${first}`);
}
