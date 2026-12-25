import { appComposeEnvironment } from '../docker/app-compose-environment';
import { EnvUtils } from './env.utils';

/*
 * The text after `KEY=` in an app's `app.env`, and the value the app gets from it.
 *
 * Docker Compose doesn't hand that text over as it stands. It puts variables in place of `$NAME`, drops
 * everything from ` #` on, takes quotes off and trims both ends. The password `pa$word1x` reached the
 * app as `pa`. A text Compose can't read, such as `"half`, stops every command for that app.
 *
 * Apps run on what Compose made of their texts, so the reading half follows its code step by step:
 * `dotenv/parser.go` and `template/template.go` of compose-go 2.9.0, which the Hub's Compose 2.40.0 uses.
 */

/** What Compose doesn't hand over as it stands. */
const NEEDS_QUOTES = /[$\r\n]|^['"]|\s#|^[\s\u0085]|[\s\u0085]$/;

const { envMapToString, sanitizeEnvValue } = new EnvUtils();

/** The text to write after `KEY=` so that the app gets exactly `value`. It is `value` itself wherever Compose leaves that alone. */
export function envTextFor(value: string): string {
  if (!NEEDS_QUOTES.test(value)) {
    return value;
  }
  // Compose changes nothing between single quotes. What they can't hold goes between double ones.
  if (!/['\\\r\n]/.test(value)) {
    return `'${value}'`;
  }
  const escaped = value
    .replace(/[\\"$]/g, '\\$&')
    .replace(/\n/g, '\\n')
    .replace(/\r/g, '\\r');
  return `"${escaped}"`;
}

/** Answers for the `$NAME` in a text. */
type EnvLookup = (name: string) => string | undefined;

/** Compose looks in the environment it runs with first, then in the variables it already `knows`. */
function answersFrom(known?: Map<string, string>): EnvLookup {
  const environment = appComposeEnvironment();
  return (name) => environment[name] ?? known?.get(name);
}

/** The value the app gets from `text` alone, or `null` when Compose refuses a file over it. */
export function valueOfEnvText(text: string, known?: Map<string, string>): string | null {
  return unlessRefused(() => {
    const lookUp = answersFrom(known);
    const [value, rest] = readValue(`${sanitizeEnvValue(text)}\n`, lookUp);
    readEnvFile(rest, lookUp);
    return value;
  });
}

/**
 * What the app gets from the lines of its `app.env`. The file counts as a whole: an open quote takes in
 * the lines below it, and the app gets nothing from those. When Compose refuses the file, each line
 * counts by itself.
 *
 * Compose reads the file twice. For a `${NAME}` in the app's compose file, which is how most settings
 * arrive, a line can name only the ones above it. For the `env_file` of a service it can name every
 * line, because the first reading already found them all.
 */
export function valuesOfAppEnv(lines: Map<string, string>, { asEnvFile = false } = {}): Map<string, string> {
  const read = (known?: Map<string, string>) => readEnvFile(envMapToString(lines), answersFrom(known));
  const file = unlessRefused(() => (asEnvFile ? read(read()) : read()));
  if (file) {
    return new Map([...file].filter(([key]) => lines.has(key)));
  }
  const values = new Map<string, string>();
  for (const [key, text] of lines) {
    values.set(key, valueOfEnvText(text, values) ?? text);
  }
  return values;
}

/**
 * What someone typed for a saved `text`. A Hub without {@link envTextFor} saved it as typed, whatever
 * Compose then made of it, so a text this file would not write is the typed one.
 */
export function enteredValueOf(text: string): string {
  const value = valueOfEnvText(text);
  return value !== null && envTextFor(value) === text ? value : text;
}

/** Compose refuses a whole file over one text it can't read. */
class Refused extends Error {}

function unlessRefused<T>(read: () => T): T | null {
  try {
    return read();
  } catch (error) {
    if (error instanceof Refused) {
      return null;
    }
    throw error;
  }
}

/** The name at the start of a line, and what ends it. A name that ends its line has no value. */
const NAME = /^(?:export(?=[\t\n\f\r ])[\t\v\f\r \u0085\u00a0]*)?([\p{L}\p{N}_.[\]\-\t\v\f\r \u0085\u00a0]*)([=:\n]|$)/u;

const BLANKS_AND_COMMENTS = /^(?:\p{White_Space}|#[^\n]*)+/u;

/** The variables an env file sets. A `$NAME` without an answer from `outside` is looked up in the lines above. */
function readEnvFile(file: string, outside: EnvLookup): Map<string, string> {
  const values = new Map<string, string>();
  const lookUp: EnvLookup = (name) => outside(name) ?? values.get(name);
  let rest = file.replace(BLANKS_AND_COMMENTS, '');
  while (rest !== '') {
    const [start, spacedName, end] = (NAME.exec(rest) ?? []) as string[];
    const name = spacedName?.replace(/\p{White_Space}+$/u, '');
    if (start === undefined || name === undefined || (end !== '' && name.includes(' '))) {
      throw new Refused();
    }
    rest = rest.slice(start.length);
    if (end === '=' || end === ':') {
      const [value, after] = readValue(rest, lookUp);
      values.set(name, value);
      rest = after;
    }
    rest = rest.replace(BLANKS_AND_COMMENTS, '');
  }
  return values;
}

/** Reads the value `source` starts with, and returns what is left of the file with it. */
function readValue(source: string, lookUp: EnvLookup): [value: string, rest: string] {
  const text = source.replace(/^[\t\v\f\r \u0085\u00a0]+/, '');
  if (!/^['"]/.test(text)) {
    const line = text.split('\n', 1)[0] as string;
    const value = (line.split(' #', 1)[0] as string).replace(/\p{White_Space}+$/u, '');
    return [expand(value, lookUp), text.slice(line.length + 1)];
  }

  const [quoted, quote, inside] = (/^(['"])((?:\\.|(?!\1)[^\\])*)\1/s.exec(text) ?? []) as string[];
  if (quoted === undefined || inside === undefined) {
    throw new Refused();
  }
  const characters = inside.replace(/\\(.)/gs, (pair, next: string) => (next === quote ? quote : pair));
  return [quote === "'" ? characters : expand(withoutEscapes(characters), lookUp), text.slice(quoted.length)];
}

const ESCAPED: Record<string, string> = { a: '\x07', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t', v: '\v', '"': '"', '\\': '\\', $: '$$' };

/** The escapes between double quotes. `\$` becomes `$$`, which {@link expand} turns into a plain `$`. */
function withoutEscapes(characters: string): string {
  return characters.replace(/\\(?:0(\d{0,3})|([abfnrtv"\\$]))/g, (_, octal: string | undefined, character: string) => {
    if (octal === undefined) {
      return ESCAPED[character] as string;
    }
    return /^[0-3][0-7]{2}$/.test(octal) ? String.fromCharCode(Number.parseInt(octal, 8)) : `\\${octal}`;
  });
}

/** `$$`, `$NAME`, or `${` with everything up to the last `}` of the line. A `${` alone is one Compose can't read. */
const VARIABLE = /\$(?:(\$)|([a-z_]\w*)|\{(?:[a-z_]\w*(?::?[-+?][^\n]*)?\})?)/giu;

/** Puts values in place of the variables in `text`. */
function expand(text: string, lookUp: EnvLookup): string {
  return text.replace(VARIABLE, (found: string, dollar?: string, bareName?: string) => {
    if (dollar || bareName) {
      return dollar ?? lookUp(bareName as string) ?? '';
    }
    const length = lengthOfBraces(found);
    const [, name, operator, rest] = (/^\$\{(\w+)(?:(:?[-+?])(.*))?\}$/isu.exec(found.slice(0, length)) ?? []) as string[];
    if (name === undefined) {
      throw new Refused();
    }
    return valueInBraces(lookUp(name), operator, expand(rest ?? '', lookUp)) + expand(found.slice(length), lookUp);
  });
}

/** `${NAME}`, `${NAME:-other}`, `${NAME:+other}` and `${NAME:?why}`. Without the `:`, an empty value counts as set. */
function valueInBraces(value: string | undefined, operator: string | undefined, other: string): string {
  const isSet = value !== undefined && !(operator?.startsWith(':') && value === '');
  switch (operator?.at(-1)) {
    case '-':
      return isSet ? value : other;
    case '+':
      return isSet ? other : (value ?? '');
    case '?':
      if (!isSet) {
        throw new Refused();
      }
      return value;
    default:
      return value ?? '';
  }
}

/** How far a `${` reaches: to the `}` that closes it, or to the end. Compose skips the character after each `{`. */
function lengthOfBraces(text: string): number {
  let open = 0;
  for (let index = 0; index < text.length; index++) {
    if (text[index] === '}') {
      open--;
      if (open === 0) {
        return index + 1;
      }
    } else if (text[index] === '{') {
      open++;
      index++;
    }
  }
  return text.length;
}
