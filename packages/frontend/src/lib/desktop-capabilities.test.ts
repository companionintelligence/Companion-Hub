import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * What the pages in the desktop window may call. The bundled startup page and the Hub's own pages
 * each have a list. A command that a page calls and its list leaves out fails with "Command … not
 * allowed by ACL", and one on a list that no page calls is access nobody needs.
 *
 * src/page_access.rs in the desktop package asks the compiled lists the same questions.
 */

const here = path.dirname(fileURLToPath(import.meta.url));
// src/lib -> frontend -> packages
const FRONTEND_SRC = path.resolve(here, '..');
const DESKTOP = path.resolve(here, '../../../desktop');
const TAURI = path.join(DESKTOP, 'src-tauri');

interface Capability {
  windows: string[];
  local?: boolean;
  remote?: { urls: string[] };
  permissions: string[];
}

const capability = (name: string) => JSON.parse(readFileSync(path.join(TAURI, `capabilities/${name}.json`), 'utf8')) as Capability;

/** The commands of one permission file, sorted. */
function granted(name: string): string[] {
  const text = readFileSync(path.join(TAURI, `permissions/${name}.toml`), 'utf8');
  const list = text.slice(text.indexOf('commands.allow'));
  return [...list.matchAll(/"([a-z_]+)"/g)].map((match) => match[1] as string).sort();
}

/** Every command the app registers (`generate_handler!` in main.rs). */
function registered(): string[] {
  const main = readFileSync(path.join(TAURI, 'src/main.rs'), 'utf8');
  const start = main.indexOf('generate_handler![');
  const list = main.slice(start + 'generate_handler!['.length, main.indexOf(']', start + 'generate_handler!['.length));
  return list
    .split(',')
    .map((entry) => entry.trim().split('::').pop() ?? '')
    .filter(Boolean);
}

function frontendSources(): string {
  return readdirSync(FRONTEND_SRC, { recursive: true, encoding: 'utf8' })
    .filter((file) => /\.tsx?$/.test(file) && !/\.test\.tsx?$/.test(file) && !file.includes('__tests__'))
    .map((file) => readFileSync(path.join(FRONTEND_SRC, file), 'utf8'))
    .join('\n');
}

const namedIn = (source: string) =>
  registered()
    .filter((command) => source.includes(`'${command}'`))
    .sort();

/**
 * Named in the frontend but never called in the desktop window: `hubAuthFlowPolicy` turns both off
 * for `desktop-hub-sso`, because the desktop signs in over a loopback redirect.
 */
const NOT_ON_DESKTOP = ['announce_desktop_sign_in_wait_command', 'consume_pending_portal_auth'];

describe('what pages may call in the desktop window', () => {
  it("gives the Hub's pages the commands they call and no others", () => {
    const called = namedIn(frontendSources()).filter((command) => !NOT_ON_DESKTOP.includes(command));
    // Sent by its own permission, next to the keychain.
    expect(called).toContain('portal_token_request_command');
    expect(granted('allow-hub-page-commands')).toEqual(called.filter((command) => command !== 'portal_token_request_command'));
  });

  it('gives the startup page the commands it calls and no others', () => {
    expect(granted('allow-bootstrap-commands')).toEqual(namedIn(readFileSync(path.join(DESKTOP, 'bootstrap/bootstrap.js'), 'utf8')));
  });

  it('lets only loopback pages in from the network, and names no Hub zone, where installed apps are published too', () => {
    expect(readdirSync(path.join(TAURI, 'capabilities')).sort()).toEqual(['bootstrap.json', 'hub-pages.json']);

    // One pattern: Tauri compiles each into regexes at every launch.
    const hubPages = capability('hub-pages');
    expect(hubPages.local).toBe(false);
    expect(hubPages.remote).toEqual({ urls: ['http://(localhost|127\\.0\\.0\\.1):*'] });

    const bootstrap = capability('bootstrap');
    expect(bootstrap.local).toBe(true);
    expect(bootstrap.remote).toBeUndefined();
  });

  it('gives no page the store, the file opener or a whole default set of Tauri', () => {
    for (const name of ['bootstrap', 'hub-pages']) {
      const { permissions } = capability(name);
      expect(
        permissions.filter((permission) => /^(store|os|dialog):|^core:.*default$|^opener:(default|allow-open-path|allow-reveal)/.test(permission)),
      ).toEqual([]);
      expect(permissions).toEqual(expect.arrayContaining(['core:window:allow-close', 'core:window:allow-start-dragging', 'opener:allow-open-url']));
    }
    expect(capability('bootstrap').permissions.filter((permission) => permission.startsWith('ci-auth'))).toEqual([]);
  });
});
