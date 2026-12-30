import { extractAppUrn } from '@/common/helpers/app-helpers';
import type { AppUrn } from '@ci-hub/common/types';

import type { HubAction } from './hub-actions';
import type { ActorCheckContext } from './lifecycle-actor';

/*
 * What reading an app takes beyond seeing that it is there. `view` lets a person open an app and see how
 * it is doing, and every member has it. Settings hold passwords and API keys, a log can print them, and a
 * backup holds everyone's data in the app. So reading each takes the verb that changes it, on every app.
 */

/** Reading an app's settings: its install form, compose file, user config and log. */
export const SETTINGS_READ_ACTION: HubAction = 'configure';

/** Listing or downloading an app's backups, or listing the files in its data folder. */
export const BACKUPS_READ_ACTION: HubAction = 'backup';

/**
 * Marks a check as such a read. An agent app's own key may still make it on a store app beside it, which
 * is how it looks after its neighbours, but not on an app made on this Hub.
 */
export function readsAppContext(appUrn: AppUrn): ActorCheckContext | undefined {
  return extractAppUrn(appUrn).appStoreId === '_user' ? undefined : { readsApp: true };
}
