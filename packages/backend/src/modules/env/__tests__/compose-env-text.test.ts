import { environmentFromCompose, hasCompose } from '@/tests/utils/real-compose';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { enteredValueOf, envTextFor, valueOfEnvText, valuesOfAppEnv } from '../compose-env-text';
import { EnvUtils } from '../env.utils';

/** Values Docker Compose takes as they stand. */
const PLAIN = [
  '',
  'secret',
  'Tr0ub4dor&3',
  'pass#word',
  '#pass',
  'pass word',
  'back\\slash',
  "it's",
  'say "hi"',
  'grün-日本-🔑',
  'a=b',
  '%5E!*(){}[]<>|;~`',
];

/** Values Compose changed, with the text that brings each one across. */
const HARD: [value: string, text: string][] = [
  ['pa$word1x', "'pa$word1x'"],
  ['$$', "'$$'"],
  ['${HOME}', "'${HOME}'"],
  ['100$', "'100$'"],
  ['pass #word', "'pass #word'"],
  ['"quoted"', '\'"quoted"\''],
  ["'quoted'", '"\'quoted\'"'],
  ['"half', "'\"half'"],
  [' spaces ', "' spaces '"],
  ['\ttab', "'\ttab'"],
  ['no-break\u00a0', "'no-break\u00a0'"],
  ["it's $5", '"it\'s \\$5"'],
  ['back\\slash $HOME', '"back\\\\slash \\$HOME"'],
  ['ends in \\ ', '"ends in \\\\ "'],
  ['\\"$\' #', '"\\\\\\"\\$\' #"'],
  ['grün $chlüssel 日本', "'grün $chlüssel 日本'"],
  ['line one\nline two', '"line one\\nline two"'],
  ['line one\r\n$two', '"line one\\r\\n\\$two"'],
];

/** Texts older Hubs wrote, with what Compose makes of them. `null`: it refuses the file. */
const FROM_OLDER_HUBS: [text: string, value: string | null][] = [
  ['pa$word1x', 'pa'],
  ['pa$$word', 'pa$word'],
  ['pa$1x', 'pa$1x'],
  ['100$', '100$'],
  ['${NAME}/x', 'known/x'],
  ['$NAME', 'known'],
  ['${OTHER:-else}', 'else'],
  ['${NAME:-else}', 'known'],
  ['${OTHER-${NAME}}', 'known'],
  ['${NAME:+set}', 'set'],
  ['a${OTHER+set}b', 'ab'],
  ['${EMPTY:-else}/${EMPTY-else}', 'else/'],
  ['${EMPTY:+set}/${EMPTY+set}', '/set'],
  ['${NAME:+{}', '{'],
  ['${OTHER:-a{b}', 'a{b'],
  ['${OTHER:-${OTHER:-${OTHER:-x}}}', 'x'],
  ['${OTHER:-{}}${NAME}', null],
  ['${OTHER?missing}', null],
  ['pa${word', null],
  ['pa${}word', null],
  ['pass #word', 'pass'],
  ['pass\t#word', 'pass\t#word'],
  ['  spaces  ', 'spaces'],
  ['pass\ufeff\u0085', 'pass\ufeff'],
  ['"quoted"', 'quoted'],
  ["'quoted'", 'quoted'],
  ['"half', null],
  ["'half", null],
  ['"a" b', 'a'],
  ['"a" # b', 'a'],
  ['"a" b\tc=d', 'a'],
  ['"a" export b:"c"', 'a'],
  ['"a" b c', null],
  ['"tab\\t \\"in\\" \\\\ \\q"', 'tab\t "in" \\ \\q'],
  ['"\\0101 \\0777 \\0 \\c"', 'A \\777 \\ \\c'],
  ['"pa$word \\$x $$y $NAME"', 'pa $x $y known'],
  ["'pa$word it\\'s \\\\'", "pa$word it's \\\\"],
  ['line one\nline two', 'line one line two'],
];

const KNOWN = new Map([
  ['NAME', 'known'],
  ['EMPTY', ''],
]);

/** What the Compose of the Hub, 2.40.0, reads and a newer one refuses. */
const REFUSED_BY_NEWER_ONES: [text: string, value: string][] = [
  ['"Lec":ru', 'Lec'],
  ["'j/N'=UK&", 'j/N'],
];

/** An older Hub wrote two passwords that start with a quote. */
const OPEN_QUOTE = "ADMIN_PASSWORD='secret\nSITE_NAME=Tom\nDB_PASSWORD='secret\nLAST=line";

/** Compose runs with a `HOME` of its own. */
const FROM_ENVIRONMENT = 'HOME=elsewhere\nFOLDER=$HOME/files';

/** Each line names the one below it. */
const FROM_BELOW = 'SITE_URL=https://${APP_HOST}/\nAPP_HOST=notes.$APP_DOMAIN\nAPP_DOMAIN=lan';

describe('envTextFor', () => {
  it.each(PLAIN)('writes %j as it stands', (value) => {
    expect(envTextFor(value)).toBe(value);
  });

  it.each(HARD)('writes %j as %s', (value, text) => {
    expect(envTextFor(value)).toBe(text);
  });
});

describe('valueOfEnvText', () => {
  it.each([...FROM_OLDER_HUBS, ...REFUSED_BY_NEWER_ONES])('reads %j as %j', (text, value) => {
    expect(valueOfEnvText(text, KNOWN)).toBe(value);
  });

  it('answers a name from the environment of Compose first', () => {
    expect(valueOfEnvText('${HOME:?needed}/files', new Map([['HOME', 'elsewhere']]))).toBe('/home/of/compose/files');
  });
});

describe('enteredValueOf', () => {
  it.each([...PLAIN, ...HARD.map(([value]) => value)])('gives back %j', (value) => {
    expect(enteredValueOf(envTextFor(value))).toBe(value);
  });

  it.each(['pa$word1x', 'pass #word', '"quoted"', '"half'])('takes %j of an older Hub for what was entered', (text) => {
    expect(enteredValueOf(text)).toBe(text);
  });
});

const valuesOf = (appEnv: string, reading?: { asEnvFile: boolean }) =>
  Object.fromEntries(valuesOfAppEnv(new EnvUtils().envStringToMap(appEnv), reading));

beforeEach(() => {
  vi.stubEnv('HOME', '/home/of/compose');
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('valuesOfAppEnv', () => {
  it('answers a name with the line above, and leaves a text Compose refuses as it is', () => {
    expect(valuesOf(`HOST=files.example\nURL=https://\${HOST}/$NOWHERE\nTOKEN='pa$word'\nBROKEN="half`)).toEqual({
      HOST: 'files.example',
      URL: 'https://files.example/',
      TOKEN: 'pa$word',
      BROKEN: '"half',
    });
  });

  it('lets an open quote take in the lines up to the next one', () => {
    expect(valuesOf(OPEN_QUOTE)).toEqual({ ADMIN_PASSWORD: 'secret\nSITE_NAME=Tom\nDB_PASSWORD=', LAST: 'line' });
  });

  it('answers a name from the environment of Compose first', () => {
    expect(valuesOf(FROM_ENVIRONMENT)).toEqual({ HOME: 'elsewhere', FOLDER: '/home/of/compose/files' });
  });

  it('answers a name from a line below it only as an env_file, with what the first reading made of that line', () => {
    expect(valuesOf(FROM_BELOW)).toEqual({ SITE_URL: 'https:///', APP_HOST: 'notes.', APP_DOMAIN: 'lan' });
    expect(valuesOf(FROM_BELOW, { asEnvFile: true })).toEqual({ SITE_URL: 'https://notes./', APP_HOST: 'notes.lan', APP_DOMAIN: 'lan' });
  });

  it('gives only the lines that were asked for', () => {
    expect(valuesOf("TOKEN='pa$word' MORE=x")).toEqual({ TOKEN: 'pa$word' });
  });
});

/** Pieces that mean something to Compose, in a random order that is the same on every run. */
function randomTexts(count: number): string[] {
  const pieces = [
    '$',
    '$$',
    '${',
    '}',
    '$NAME',
    '${NAME}',
    '${OTHER:-x}',
    ' #',
    '#',
    ' ',
    '\t',
    "'",
    '"',
    '\\',
    '\\n',
    '\\$',
    '=',
    'ü',
    '🔑',
    '1x',
    'pass',
  ];
  let seed = 20261225;
  const next = (below: number) => {
    seed = (seed + 0x6d2b79f5) >>> 0;
    let mixed = Math.imul(seed ^ (seed >>> 15), seed | 1);
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
    return Math.floor((((mixed ^ (mixed >>> 14)) >>> 0) / 2 ** 32) * below);
  };
  return Array.from({ length: count }, () => Array.from({ length: 1 + next(7) }, () => pieces[next(pieces.length)]).join(''));
}

// What the lists above say about Compose, asked of a real one.
describe.skipIf(!hasCompose)('compose-env-text and a real Docker Compose', () => {
  const appEnv = (texts: string[]) => ['NAME=known', 'EMPTY=', ...texts.map((text, index) => `KEY_${index}=${text}`), 'LAST=line'].join('\n');
  const names = (texts: string[]) => ['NAME', ...texts.map((_, index) => `KEY_${index}`), 'LAST'];
  const expected = (values: string[]) => Object.fromEntries(['known', ...values, 'line'].map((value, index) => [names(values)[index], value]));

  it('hands every value over exactly', () => {
    const values = [...PLAIN, ...HARD.map(([value]) => value), ...randomTexts(400)];
    const texts = values.map(envTextFor);

    const environment = environmentFromCompose(appEnv(texts), names(texts));

    expect(environment.fromFile).toEqual(expected(values));
    expect(environment.fromName).toEqual(expected(values));
  });

  it('gets from the text of an older Hub what valueOfEnvText says', () => {
    const texts = [...FROM_OLDER_HUBS.map(([text]) => text.replace(/\n/g, ' ')), ...randomTexts(400)];
    const read = texts.flatMap((text) => {
      const value = valueOfEnvText(text, KNOWN);
      return value === null ? [] : [{ text, value }];
    });

    const environment = environmentFromCompose(appEnv(read.map(({ text }) => text)), names(read.map(({ text }) => text)));

    expect(environment.fromFile).toEqual(expected(read.map(({ value }) => value)));
    expect(environment.fromName).toEqual(expected(read.map(({ value }) => value)));
  });

  const refused = randomTexts(200).filter((text) => valueOfEnvText(text, KNOWN) === null);
  it.each([...FROM_OLDER_HUBS.flatMap(([text, value]) => (value === null ? [text] : [])), ...refused.slice(0, 12)])('is refused %j', (text) => {
    expect(() => environmentFromCompose(appEnv([text]), ['KEY_0'])).toThrow();
  });

  const keysOf = (file: string) => [...new EnvUtils().envStringToMap(file).keys()];

  it.each([OPEN_QUOTE, FROM_ENVIRONMENT, FROM_BELOW])('reads %j as an env_file the way valuesOfAppEnv does', (file) => {
    expect(environmentFromCompose(file, keysOf(file)).fromFile).toEqual(valuesOf(file, { asEnvFile: true }));
  });

  it.each([OPEN_QUOTE, FROM_BELOW])('answers each ${NAME} from %j the way valuesOfAppEnv does', (file) => {
    const unset = Object.fromEntries(keysOf(file).map((key) => [key, '']));
    expect(environmentFromCompose(file, keysOf(file)).fromName).toEqual({ ...unset, ...valuesOf(file) });
  });
});
