import fs from 'node:fs';
import path from 'node:path';

/**
 * Where the Hub keeps each app's `app.env`: `{dataDir}/state/app-env/{store}/{app}/app.env`.
 *
 * Compose expands every `${NAME}` of an app's compose file from it, so whoever writes it picks the
 * folders the app mounts (`APP_DATA_DIR`). It used to sit in the app's own data folder, which an app
 * may mount whole: root in a container could put another `app.env` there, and the app's next start
 * mounted another app's data. No app may bind anything of the Hub's data folder, so it is out of
 * reach here. In `state/` because the Hub's container mounts only the named folders of `/data`.
 */
export function appEnvRoot(dataDir: string): string {
  return path.resolve(dataDir, 'state', 'app-env');
}

export function appEnvPath(dataDir: string, appStoreId: string, appName: string): string {
  return path.join(appEnvRoot(dataDir), appStoreId, appName, 'app.env');
}

/** Far above any real one (tens of KB), and far below what would hurt to read. */
const MAX_APP_ENV_BYTES = 1024 * 1024;

/**
 * An `app.env` an app could have written: one in its data folder, from before the Hub moved it, or in
 * a backup. Read only when it is a regular file, never through a link: the app could have pointed one
 * at a file of the Hub's. Null when there is none to read.
 */
export async function readUntrustedAppEnv(filePath: string): Promise<string | null> {
  const { O_RDONLY, O_NOFOLLOW = 0, O_NONBLOCK = 0 } = fs.constants;
  try {
    if (!(await fs.promises.lstat(filePath)).isFile()) {
      return null;
    }
    // Swapped since, it is refused by the open (a link) or by the second look (a pipe, which would not end).
    const handle = await fs.promises.open(filePath, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
    try {
      const stat = await handle.stat();
      return stat.isFile() && stat.size <= MAX_APP_ENV_BYTES ? await handle.readFile('utf8') : null;
    } finally {
      await handle.close();
    }
  } catch {
    return null;
  }
}

/**
 * `NAME=value` on one line, with nothing for Compose to read differently: it also takes `NAME: value`,
 * and a quote left open runs on into the lines below, which could swallow the Hub's own.
 */
const PLAIN_ENTRY = /^([A-Za-z_]\w*)=(?!\s*["'])[^\r\0]*$|^([A-Za-z_]\w*)=\s*(?:"(?:[^"\\\r\0]|\\[^\r\0])*"|'[^'\r\0]*')$/;

/** The names `value` has Compose expand: `$NAME` and `${NAME…}`. */
const expandedNames = (value: string) => [...value.matchAll(/\$\{?([A-Za-z_]\w*)/g)].map(([, name]) => name as string);

/**
 * The settings to keep from an `app.env` an app could have written: the passwords and keys the Hub
 * made for it, which its database already uses. `owned` are the values the Hub decides, and they
 * replace what the file says, or are added. A line that would take a value from the Hub's own
 * environment (`X=${JWT_SECRET}`) is left out, because Compose runs with that environment.
 */
export function trustedAppEnv(content: string, owned: Record<string, string>, hubEnv: NodeJS.ProcessEnv = process.env): string {
  const kept = content
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => {
      const entry = PLAIN_ENTRY.exec(line);
      const name = entry?.[1] ?? entry?.[2];
      return name !== undefined && !Object.hasOwn(owned, name) && !expandedNames(line).some((expanded) => Object.hasOwn(hubEnv, expanded));
    });
  return [...kept, ...Object.entries(owned).map(([name, value]) => `${name}=${value}`)].join('\n');
}
