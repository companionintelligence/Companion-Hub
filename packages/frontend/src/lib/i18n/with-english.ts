import en from '@ci-hub/common/i18n/translations/en.json';

const english: Record<string, unknown> = en;

/** The endings i18next gives the forms of a counted English text. */
const COUNTED_FORM = /_(one|other)$/;

/**
 * A fetched language, with this build's English for every text it lacks.
 *
 * The forms of a counted text stay out while they are still English. i18next picks a form by the language
 * it finds the text in, so English stored under Japanese, which has `_other` only, read "1 installs waiting".
 * Left out, they come from `en` itself, the fallback, and are counted as English is.
 */
export function withEnglish(fetched: Record<string, unknown>): Record<string, unknown> {
  const merged = Object.entries({ ...english, ...fetched });
  return Object.fromEntries(merged.filter(([key, text]) => !(COUNTED_FORM.test(key) && text === english[key])));
}
