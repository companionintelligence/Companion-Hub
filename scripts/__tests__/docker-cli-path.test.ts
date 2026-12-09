/**
 * On a Windows PC where the desktop app set up the Docker engine in WSL, docker.exe is in
 * `Program Files\Docker\Docker\resources\bin` and that folder is not on PATH. Every `cihub` command
 * then found no docker: `cihub doctor prod` said "Docker ✗ unavailable" while the Hub ran.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { commandExists } from '../lib/cli-proc';
import { addDesktopDockerToPath, desktopDockerBinDirs } from '../lib/docker-cli-path';

const PROGRAM_FILES = 'C:\\Program Files';
const DESKTOP_DOCKER_DIR = 'C:\\Program Files\\Docker\\Docker\\resources\\bin';
const DESKTOP_DOCKER = `${DESKTOP_DOCKER_DIR}\\docker.exe`;
const SYSTEM32 = 'C:\\Windows\\System32';

/** A filesystem holding only `files`, compared the way Windows does, without case. */
const filesystem =
  (...files: string[]) =>
  (file: string) =>
    files.some((known) => known.toLowerCase() === file.toLowerCase());

describe('desktopDockerBinDirs', () => {
  it('names the folder under the 64-bit Program Files first, where the engine setup installs docker.exe', () => {
    expect(desktopDockerBinDirs({ ProgramFiles: 'C:\\Program Files (x86)', ProgramW6432: PROGRAM_FILES })).toEqual([
      DESKTOP_DOCKER_DIR,
      'C:\\Program Files (x86)\\Docker\\Docker\\resources\\bin',
    ]);
  });

  it('names a folder once when both variables point at it, as they do in a 64-bit process', () => {
    expect(desktopDockerBinDirs({ ProgramFiles: PROGRAM_FILES, ProgramW6432: PROGRAM_FILES })).toEqual([DESKTOP_DOCKER_DIR]);
  });
});

describe('addDesktopDockerToPath', () => {
  it("puts the desktop app's docker folder in front of PATH when no folder on it has docker.exe", () => {
    // Windows names the variable Path.
    const env: NodeJS.ProcessEnv = { Path: `${SYSTEM32};C:\\Tools`, ProgramW6432: PROGRAM_FILES };

    expect(addDesktopDockerToPath(env, 'win32', filesystem(DESKTOP_DOCKER))).toBe(DESKTOP_DOCKER_DIR);
    expect(env.Path).toBe(`${DESKTOP_DOCKER_DIR};${SYSTEM32};C:\\Tools`);
    expect(Object.keys(env)).not.toContain('PATH');
  });

  it('leaves PATH alone when docker.exe is already on it, as Docker Desktop puts it there', () => {
    const env: NodeJS.ProcessEnv = { PATH: `${SYSTEM32};"${DESKTOP_DOCKER_DIR}"`, ProgramW6432: PROGRAM_FILES };

    expect(addDesktopDockerToPath(env, 'win32', filesystem(DESKTOP_DOCKER))).toBeNull();
    expect(env.PATH).toBe(`${SYSTEM32};"${DESKTOP_DOCKER_DIR}"`);
  });

  it('leaves PATH alone for another docker.exe on it, such as Rancher Desktop', () => {
    const env: NodeJS.ProcessEnv = { PATH: `C:\\Rancher\\bin;${SYSTEM32}`, ProgramW6432: PROGRAM_FILES };

    expect(addDesktopDockerToPath(env, 'win32', filesystem('C:\\Rancher\\bin\\docker.exe', DESKTOP_DOCKER))).toBeNull();
    expect(env.PATH).toBe(`C:\\Rancher\\bin;${SYSTEM32}`);
  });

  it('changes nothing when the desktop app installed no docker.exe either', () => {
    const env: NodeJS.ProcessEnv = { PATH: SYSTEM32, ProgramW6432: PROGRAM_FILES };

    expect(addDesktopDockerToPath(env, 'win32', filesystem())).toBeNull();
    expect(env.PATH).toBe(SYSTEM32);
  });

  it('does nothing off Windows', () => {
    const env: NodeJS.ProcessEnv = { PATH: '/usr/bin', ProgramW6432: PROGRAM_FILES };

    expect(addDesktopDockerToPath(env, 'linux', filesystem(DESKTOP_DOCKER))).toBeNull();
    expect(env.PATH).toBe('/usr/bin');
  });

  // With the real `where`, which looks for docker as cmd.exe and PowerShell do. Nothing is run: the
  // docker.exe here is an empty file that `where` only finds.
  describe.skipIf(process.platform !== 'win32')('with the real where on Windows', () => {
    let root = '';

    afterEach(() => {
      vi.unstubAllEnvs();
      if (root) rmSync(root, { recursive: true, force: true });
    });

    it("lets every docker call in this process find the desktop app's docker.exe", () => {
      root = mkdtempSync(path.join(tmpdir(), 'cihub-docker-path-'));
      const programFiles = path.join(root, 'Program Files');
      const bin = path.join(programFiles, 'Docker', 'Docker', 'resources', 'bin');
      mkdirSync(bin, { recursive: true });
      writeFileSync(path.join(bin, 'docker.exe'), '');
      const system32 = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32');
      vi.stubEnv('PATH', system32);
      vi.stubEnv('ProgramW6432', programFiles);
      vi.stubEnv('ProgramFiles', programFiles);

      expect(commandExists('docker')).toBe(false);
      expect(addDesktopDockerToPath()).toBe(bin);
      expect(commandExists('docker')).toBe(true);
    });
  });
});
