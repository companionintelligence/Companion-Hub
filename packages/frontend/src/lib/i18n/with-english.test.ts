import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import i18next from 'i18next';
import { describe, expect, it } from 'vitest';
import { withEnglish } from './with-english';

const TRANSLATIONS = resolve(__dirname, '../../../../common/i18n/translations');
const load = (lng: string) => JSON.parse(readFileSync(join(TRANSLATIONS, `${lng}.json`), 'utf8')) as Record<string, string>;
// `en` is the bundled fallback and is never fetched.
const languages = readdirSync(TRANSLATIONS)
  .filter((file) => file.endsWith('.json') && file !== 'en.json')
  .map((file) => file.replace(/\.json$/, ''));
const en = load('en');
const countedTexts = [...new Set(Object.keys(en).flatMap((key) => key.match(/^(.+)_(?:one|other)$/)?.[1] ?? []))];

/** The page's texts in `lng`, set up as `I18nProvider` does it. Without `fetched`: English. */
const open = async (lng: string, fetched?: Record<string, string>) => {
  const i18n = i18next.createInstance();
  const resources = { en: { translation: en }, ...(fetched && { [lng]: { translation: withEnglish(fetched) } }) };
  await i18n.init({ lng, fallbackLng: 'en', load: 'currentOnly', resources });
  return (key: string, count: number) => i18n.t(key, { count });
};

describe('English under a fetched language', () => {
  it.each(languages)('counts what %s has not translated the way English does', async (lng) => {
    const fetched = load(lng);
    const page = await open(lng, fetched);
    const english = await open('en');
    const untranslated = countedTexts.filter((text) => !Object.keys(fetched).some((key) => key.startsWith(`${text}_`) && fetched[key] !== en[key]));

    for (const text of untranslated) {
      for (const count of [0, 1, 2, 21]) {
        expect(page(text, count), `${text} for ${count}`).toBe(english(text, count));
      }
    }
  });

  // A browser set to plain `ja` asks for a file that does not exist, and the Hub answers with English.
  it('counts the way English does when the Hub answers another language with its English file', async () => {
    const page = await open('ja', en);

    expect(page('INSTALL_QUEUE_WAITING_ONLY', 1)).toBe('1 install waiting in queue');
    expect(page('INSTALL_QUEUE_WAITING_ONLY', 2)).toBe('2 installs waiting in queue');
  });

  it("keeps the language's own texts, counted ones included, and adds the English it lacks", () => {
    const page = withEnglish({ COMMON_CANCEL: 'キャンセル', INSTALL_QUEUE_WAITING_ONLY_other: '{{count}} 件' });

    expect(page).toMatchObject({ COMMON_CANCEL: 'キャンセル', INSTALL_QUEUE_WAITING_ONLY_other: '{{count}} 件', COMMON_RELOAD: 'Reload' });
  });
});
