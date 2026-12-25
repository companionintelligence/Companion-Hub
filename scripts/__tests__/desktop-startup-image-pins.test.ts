import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = path.resolve(__dirname, '../..');
const read = (file: string) => readFileSync(path.join(REPO_ROOT, file), 'utf-8');

/** The `image:` values of a compose file that are plain pins, with no `${VAR}` in them. */
function pinnedImages(composePath: string): string[] {
  return [...read(composePath).matchAll(/^\s+image:\s*([^\s$#]+)\s*$/gm)].map((match) => match[1] as string);
}

/**
 * While the Hub starts, the desktop app lists the images still to be pulled from a list of its own
 * (`required_startup_images`). A pin there that no compose file uses is never pulled, so it reads as
 * missing for good: the Tailscale one stayed on v1.82.5 after the compose files moved to v1.98.3.
 */
describe('desktop startup image pins', () => {
  const source = read('packages/desktop/src-tauri/src/hub_manager/status.rs');
  const body = source.slice(source.indexOf('fn required_startup_images()')).split('\n}\n')[0] ?? '';
  const startupImages = [...body.matchAll(/"([a-z0-9./-]+:[^"\s]+)"\.to_string\(\)/g)].map((match) => match[1] as string);

  it('finds the list in status.rs', () => {
    expect(startupImages.some((image) => image.startsWith('tailscale/tailscale:'))).toBe(true);
    expect(startupImages.length).toBeGreaterThanOrEqual(3);
    // The database's image is not a pin: its version is the one the Hub's env file names.
    expect(body).toContain('format!("postgres:{}", postgres_version_in(&env))');
  });

  it.each(['docker-compose.prod.yml', 'packages/desktop/src-tauri/resources/docker-compose.prod.yml'])('names only images %s runs', (compose) => {
    expect(pinnedImages(compose)).toEqual(expect.arrayContaining(startupImages));
  });

  // Both look into the database's volume before each start, with an image every Hub already has. One
  // that no compose file runs would be downloaded for that alone, and a start without internet would fail.
  it.each(['packages/desktop/src-tauri/src/hub_manager/database_version.rs', 'scripts/lib/postgres-version.ts'])(
    'looks at the database with an image the Hub runs, in %s',
    (file) => {
      const image = read(file).match(/const READER_IMAGE[^=]*= ["']([^"']+)["'];/)?.[1];
      expect(pinnedImages('docker-compose.prod.yml')).toContain(image);
    },
  );
});
