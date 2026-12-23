/**
 * `cihub app start-all|stop-all|restart-all|update-all [env]` — one command over every app.
 *
 * Asks the running Hub to do it (see `hub-bulk-apps.ts`), so it needs the Hub up and the device key
 * this machine holds. It reports that the request was ACCEPTED: the Hub works through the apps in the
 * background, and `cihub app status` or the dashboard shows them move.
 */

import { HubUnreachableError } from '../public-web-cli.js';
import { resolveEnvFromArgs } from './cli-args.js';
import { BASE_COMMAND } from './cli-types.js';
import { printMessageBox } from './cli-ui.js';
import { resolveHubContext } from './hub-context.js';
import { HubClaimNoDeviceKey, HubClaimRefused } from './hub-claim.js';
import { BULK_APP_ACTIONS, type BulkAppAction, HubBulkRequestTimedOut, requestBulkAppAction } from './hub-bulk-apps.js';

export async function runBulkAppCommand(action: BulkAppAction, args: string[]) {
  // No install check first: this only asks the running Hub, so it finds it as `cihub pool` does (the
  // port from the env file, the device key from ROOT_FOLDER_HOST or the canonical data folder).
  // Requiring a seeded compose file there turned away a source-built Hub run from another folder.
  const { appliance, env, envFile } = resolveHubContext(resolveEnvFromArgs(args));
  const command = `${BASE_COMMAND} app ${action}`;

  try {
    await requestBulkAppAction(envFile, action);
    printMessageBox(command, [BULK_APP_ACTIONS[action].requested, '', `Watch them move with: ${BASE_COMMAND} app status`], 'green');
  } catch (error) {
    if (error instanceof HubClaimNoDeviceKey) {
      printMessageBox(
        'No device key on this machine',
        [
          'Driving the Hub needs its device key, which only the Hub host holds.',
          '',
          ...error.checked.map((path) => `  looked in  ${path}`),
          '',
          `Run this on the Hub itself, after ${BASE_COMMAND} register ${env}.`,
          'A source-built Hub keeps the key in its own data folder: set ROOT_FOLDER_HOST to that folder.',
        ],
        'red',
      );
    } else if (error instanceof HubUnreachableError) {
      // Outside a checkout the port is the install's, or 5002: a source-built Hub on another API_PORT
      // can be running and still not answer here.
      const sourceBuilt = appliance ? [`Source-built Hub? Run ${BASE_COMMAND} from its checkout: elsewhere its API_PORT is not read.`] : [];
      printMessageBox('Hub not reachable', [error.message, `Start it first: ${BASE_COMMAND} up ${env}`, ...sourceBuilt], 'red');
    } else if (error instanceof HubBulkRequestTimedOut) {
      printMessageBox(
        'Hub did not answer in time',
        [error.message, 'It may still be working through the apps.', `Look before asking again: ${BASE_COMMAND} app status`],
        'yellow',
      );
    } else if (error instanceof HubClaimRefused) {
      printMessageBox(`${command} refused`, [error.message, `Status ${error.status}.`], 'red');
    } else {
      printMessageBox(`${command} failed`, [error instanceof Error ? error.message : String(error)], 'red');
    }

    process.exit(1);
  }
}
