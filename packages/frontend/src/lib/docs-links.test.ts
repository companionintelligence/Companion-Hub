import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { GETTING_HELP_URL } from './docs-links';

const here = path.dirname(fileURLToPath(import.meta.url));
// src/lib -> frontend -> packages -> packages/desktop
const DESKTOP = path.resolve(here, '../../../desktop');

/** The desktop app can't import `docs-links.ts`, so its own two copies of the address are compared with it here. */
describe('the address of the help page', () => {
  it('has the /docs part, without which the docs site has no such page', () => {
    expect(GETTING_HELP_URL).toBe('https://docs.ci.computer/docs/troubleshooting/getting-help');
  });

  it("is what Help in the desktop app's tray menu opens, in the person's own browser", () => {
    const tray = readFileSync(path.join(DESKTOP, 'src-tauri/src/tray.rs'), 'utf8');

    expect(tray).toContain(`const GETTING_HELP_URL: &str = "${GETTING_HELP_URL}";`);
    expect(tray).toContain('MenuItem::with_id(app, "help", "Help", true, None::<&str>)');
    expect(tray).toMatch(/"help" => \{\s+let _ = app\.opener\(\)\.open_url\(GETTING_HELP_URL, None::<&str>\);\s+\}/);
  });
});
