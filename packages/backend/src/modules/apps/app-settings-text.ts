import type { FormField } from '@ci-hub/common/schemas';
import type { AppUrn } from '@ci-hub/common/types';
import { enteredValueOf, envTextFor, valueOfEnvText, valuesOfAppEnv } from '../env/compose-env-text';
import { EnvUtils } from '../env/env.utils';
import type { AppFilesManager } from './app-files-manager';

/*
 * An app's settings are saved as the text that stands after `KEY=` in its `app.env`. The Hub writes that
 * file again on every start, restart and Hub update, and a line that changed would recreate the app's
 * containers. People, agents and the rules of a field deal in values. This file turns one into the
 * other, where settings come in and where they go out.
 */

const envUtils = new EnvUtils();

type Settings = Record<string, unknown>;
type EnvFiles = Pick<AppFilesManager, 'getAppEnv'>;
type TextSetting = { field: FormField; key: string; text: string };

/** The settings saved as text. An `app_base_url` isn't: the Hub compares it with the app's own addresses and moves it with them. */
function textSettings(fields: FormField[] | undefined, settings: Settings | null | undefined): TextSetting[] {
  return (fields ?? []).flatMap((field) => {
    const text = settings?.[field.env_variable];
    return typeof text === 'string' && field.type !== 'app_base_url' ? [{ field, key: field.env_variable, text }] : [];
  });
}

async function readAppEnv(files: EnvFiles, appUrn: AppUrn): Promise<Map<string, string>> {
  return envUtils.envStringToMap((await files.getAppEnv(appUrn)).content, { keepEmpty: true });
}

/**
 * The values the app gets once these settings are in its `app.env`, and what the Hub shows of them.
 *
 * Two kinds of settings are shown as they are saved instead. One would give away a line that the page hides
 * or doesn't have: in `postgres://me:${DB_PASSWORD}@db`, the password would stand there for everyone to
 * read. The other names a line further down, and what the app gets then depends on its compose file.
 */
function readSettings(lines: Map<string, string>, fields: FormField[] | undefined, saved: Settings) {
  // For an emptied setting, `app.env` has the listing's default or no line at all.
  const settings = textSettings(fields, saved).filter(({ text }) => text !== '');
  const texts = new Map([...lines, ...settings.map(({ key, text }): [string, string] => [key, text])]);
  const values = valuesOfAppEnv(texts);
  const fromEnvFile = valuesOfAppEnv(texts, { asEnvFile: true });

  const entered = namesOf(fields, ({ type }) => type !== 'random');
  const open = namesOf(fields, ({ type }) => type !== 'random' && type !== 'password');
  const fromEntered = valuesOfAppEnv(withOnly(entered, texts));
  const fromOpen = valuesOfAppEnv(withOnly(open, texts));
  const shown = new Map(
    settings.map(({ key, text }): [string, string | undefined] => {
      if (!values.has(key)) {
        return [key, undefined];
      }
      const value = (open.has(key) ? fromOpen : fromEntered).get(key);
      return [key, value === fromEnvFile.get(key) ? value : text];
    }),
  );
  return { values, shown };
}

function namesOf(fields: FormField[] | undefined, isWanted: (field: FormField) => boolean): Set<string> {
  return new Set((fields ?? []).filter(isWanted).map((field) => field.env_variable));
}

/** The same lines, empty but for the named ones. */
function withOnly(names: Set<string>, texts: Map<string, string>): Map<string, string> {
  return new Map([...texts].map(([key, text]) => [key, names.has(key) ? text : '']));
}

/** The saved settings as the app gets them, for the settings page and for agents. */
export async function settingValues(files: EnvFiles, appUrn: AppUrn, fields: FormField[] | undefined, saved: Settings): Promise<Settings> {
  // Compose leaves most settings alone, so most apps need no look at their files.
  if (textSettings(fields, saved).every(({ text }) => envTextFor(text) === text)) {
    return saved;
  }
  const { shown } = readSettings(await readAppEnv(files, appUrn), fields, saved);
  return { ...saved, ...Object.fromEntries(shown) };
}

/**
 * The entered settings as they are saved, so that the app gets exactly what was entered. A setting that
 * comes back as the Hub shows it keeps the text it has. Older Hubs saved `pa$word1x` as it stands: the
 * app and its database run on `pa`, and that is what the Hub shows.
 *
 * An install can find data an earlier one left. Entering the same as then keeps the text from then too,
 * because the data was set up with what Compose made of it.
 */
export async function settingTexts(
  files: EnvFiles,
  appUrn: AppUrn,
  fields: FormField[] | undefined,
  entered: Settings,
  { saved, installs }: { saved: Settings | null | undefined; installs: boolean },
): Promise<Settings> {
  const settings = textSettings(fields, entered);
  if (settings.length === 0) {
    return entered;
  }

  const lines = await readAppEnv(files, appUrn);
  const held: Settings = Object.fromEntries((fields ?? []).map(({ env_variable: key }) => [key, saved?.[key] ?? lines.get(key)]));
  const { values, shown } = readSettings(lines, fields, held);
  const texts = settings.map(({ field, key, text: value }) => {
    const text = held[key];
    const isAsShown = value === shown.get(key);
    // An uninstalled app leaves only its `app.env`, where the Hub reads a text back on one line and trimmed.
    const enteredBefore = typeof saved?.[key] === 'string' ? value : envUtils.sanitizeEnvValue(value).trim();
    const staysAsItIs = isAsShown || (installs && enteredBefore === text);
    if (typeof text === 'string' && staysAsItIs && valueOfEnvText(text, values) !== null) {
      return [key, text];
    }
    // A listing's own default is its author's text for Compose, not something a person entered.
    if (value === String(field.default)) {
      return [key, value];
    }
    // A text that is broken by itself never stays: it keeps the app from starting, or its open quote takes in the lines below.
    // A password that took some in stays what it is for the app. Any other setting becomes what the page shows, which gives none of them away.
    const forTheApp = isAsShown && field.type === 'password' ? values.get(key) : undefined;
    return [key, envTextFor(forTheApp ?? value)];
  });
  return { ...entered, ...Object.fromEntries(texts) };
}

/** What people entered for the settings of a saved form, which is what a field's rules are for. */
export function enteredSettings(saved: Settings): Settings {
  return Object.fromEntries(Object.entries(saved).map(([key, text]) => [key, typeof text === 'string' ? enteredValueOf(text) : text]));
}
