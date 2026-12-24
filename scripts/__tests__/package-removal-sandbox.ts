import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/** The folders of this computer that the deb and rpm removal scripts use, besides the homes. */
const MACHINE_FOLDERS = { '/proc/': 'proc', '/var/lib/misc/': 'misc' };

/**
 * Writes a copy of the deb `postrm` or rpm `postun` to `dir` that uses `dir`/proc and `dir`/misc instead of the
 * real ones, and returns its path. Never run the script itself in a test: it closes a desktop app that is open on
 * this computer.
 */
export function sandboxedRemovalScript(source: string, dir: string): string {
  let copy = source;
  for (const [real, name] of Object.entries(MACHINE_FOLDERS)) {
    if (!copy.includes(real)) throw new Error(`the removal script no longer uses ${real}, so check what it uses instead`);
    mkdirSync(join(dir, name), { recursive: true });
    copy = copy.replaceAll(real, `${dir}/${name}/`);
  }
  const file = join(dir, 'removal-script');
  writeFileSync(file, copy, { mode: 0o755 });
  return file;
}
