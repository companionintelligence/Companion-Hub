import { execFileSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { vi } from 'vitest';

/** The real file system: the unit tests' `node:fs` lives in memory, where Docker Compose can't read. */
const fs = await vi.importActual<typeof import('node:fs')>('node:fs');

/** Compose with no more of this computer's environment than it needs to run. */
const compose = (args: string[], cwd?: string) =>
  execFileSync('docker', ['compose', ...args], {
    cwd,
    encoding: 'utf8',
    env: { PATH: process.env.PATH, HOME: '/home/of/compose' },
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 64 * 1024 * 1024,
  });

function composeRuns(): boolean {
  try {
    compose(['version']);
    return true;
  } catch {
    return false;
  }
}

/** Whether the tests that ask a real Compose run. On CI they always do, so a missing Compose fails them there. */
export const hasCompose = Boolean(process.env.CI) || composeRuns();

export interface AppEnvironment {
  /** From `env_file: app.env`, as a service gets every variable. */
  fromFile: Record<string, string>;
  /** From `NAME: ${NAME}` in the app's compose file. */
  fromName: Record<string, string>;
}

/** What a container gets for `names` from this `app.env`, asked of a real Docker Compose. No Docker engine is needed. */
export function environmentFromCompose(appEnv: string, names: string[]): AppEnvironment {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'app-env-'));
  try {
    fs.writeFileSync(path.join(dir, 'app.env'), appEnv);
    const byName = Object.fromEntries(names.map((name) => [name, `\${${name}}`]));
    const services = { file: { image: 'app', env_file: ['app.env'] }, name: { image: 'app', environment: byName } };
    fs.writeFileSync(path.join(dir, 'docker-compose.yml'), JSON.stringify({ services }));

    const output = compose(['--env-file', 'app.env', '-f', 'docker-compose.yml', 'config', '--format', 'json'], dir);
    const resolved = JSON.parse(output).services as Record<'file' | 'name', { environment: Record<string, string> }>;
    // `config` prints a compose file, in which a `$` is written `$$`.
    const read = (environment: Record<string, string>) =>
      Object.fromEntries(names.map((name) => [name, environment[name]?.replaceAll('$$', '$') as string]));
    return { fromFile: read(resolved.file.environment), fromName: read(resolved.name.environment) };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
