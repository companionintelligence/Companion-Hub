import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * Temp folders a test file makes and takes away again.
 *
 * A bare `mkdtempSync` in a test leaves its folder behind for good: scripts/ left about fifty a run,
 * and one Mac had gathered several hundred. Make them here and call `removeAll` from `afterAll`:
 *
 *     const temp = tempDirs();
 *     afterAll(temp.removeAll);
 *     const dir = temp.make('cihub-something-');
 */
export function tempDirs() {
  const made: string[] = [];
  return {
    /** A new folder under `parent` (the temp directory unless given), named `prefix` plus a random suffix. */
    make(prefix: string, parent: string = tmpdir()): string {
      const dir = mkdtempSync(join(parent, prefix));
      made.push(dir);
      return dir;
    },
    /** Removes every folder made so far, a folder inside another one included. */
    removeAll(): void {
      for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
    },
  };
}
