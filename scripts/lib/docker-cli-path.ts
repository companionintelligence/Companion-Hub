/**
 * The `docker` the desktop app installed on Windows, for a PATH that does not name it.
 *
 * For the Docker engine inside WSL, the desktop app installs the static docker.exe in
 * `Program Files\Docker\Docker\resources\bin` (engine_alt.rs), the folder Docker Desktop uses. It
 * leaves PATH alone: it puts that folder in front of PATH only for its own docker calls
 * (`base_docker_command` in packages/desktop/src-tauri/src/docker_engine.rs). Docker Desktop's
 * installer adds the folder to PATH, the engine setup does not. So on a PC with only the WSL engine
 * every `cihub` command found no docker: `cihub doctor` said Docker was unavailable while the Hub ran.
 */
import { existsSync } from 'node:fs';
import path from 'node:path';

/** The folders the desktop app looks in for docker.exe, the 64-bit Program Files first, as the engine setup writes there. */
export function desktopDockerBinDirs(env: NodeJS.ProcessEnv): string[] {
  const dirs: string[] = [];
  for (const key of ['ProgramW6432', 'ProgramFiles']) {
    const root = env[key]?.trim();
    if (!root) continue;
    const dir = path.win32.join(root, 'Docker', 'Docker', 'resources', 'bin');
    if (!dirs.some((known) => known.toLowerCase() === dir.toLowerCase())) dirs.push(dir);
  }
  return dirs;
}

/** The name PATH has in `env`: Windows keeps it as `Path`. A plain object is case-sensitive. */
function pathKey(env: NodeJS.ProcessEnv): string {
  return Object.keys(env).find((key) => key.toUpperCase() === 'PATH') ?? 'PATH';
}

function dockerExeOnPath(pathValue: string, exists: (file: string) => boolean): boolean {
  return pathValue
    .split(';')
    .map((dir) => dir.trim().replace(/^"(.*)"$/, '$1'))
    .some((dir) => dir.length > 0 && exists(path.win32.join(dir, 'docker.exe')));
}

/**
 * On Windows, when no folder on PATH holds docker.exe and the desktop app's folder does, puts that
 * folder in front of PATH in `env` (process.env by default), so every docker call this process
 * makes finds it, as the desktop app's own do. Returns the folder it added, or null when it changed
 * nothing.
 */
export function addDesktopDockerToPath(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  exists: (file: string) => boolean = existsSync,
): string | null {
  if (platform !== 'win32') return null;
  const key = pathKey(env);
  const current = env[key] ?? '';
  if (dockerExeOnPath(current, exists)) return null;
  const dir = desktopDockerBinDirs(env).find((candidate) => exists(path.win32.join(candidate, 'docker.exe')));
  if (!dir) return null;
  env[key] = current ? `${dir};${current}` : dir;
  return dir;
}
