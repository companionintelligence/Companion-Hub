import { z } from 'zod';

/** The longest name the Hub can store for an app store. */
export const APP_STORE_NAME_MAX_LENGTH = 16;

/**
 * An app store's name as it is saved, without spaces at either end. The page, the API and the MCP tools all check it
 * with this, so none of them can save a name that another one refuses.
 */
export const appStoreNameSchema = z.string().trim().min(1).max(APP_STORE_NAME_MAX_LENGTH);
