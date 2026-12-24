/**
 * The Windows installer hooks (packages/desktop/src-tauri/windows/installer-hooks.nsh), built and run.
 *
 * Installing a version over an older one runs the older version's uninstaller in place, with the cleanup its hook
 * had when it was built. 0.3.5's, run that way by 0.3.18's installer with "Delete the application data" ticked,
 * deleted the Hub's data. fixtures/nsis-hooks/harness.nsi is a cut-down Tauri installer and uninstaller; the tests
 * build it around the repo's hooks and around the hooks 0.3.4 and 0.3.5 shipped, then run it on a scratch install
 * folder. Its cleanup script is a fake that logs how it was called and deletes a planted data folder.
 *
 * An in-place run isn't always a replacement: the same version's "Uninstall Companion Hub" and scripted uninstalls
 * (`uninstall.exe /S /DELETEAPPDATA _?=<dir>`) run the uninstaller the same way. Their cleanup has to run.
 *
 * Windows only, where makensis is found: $MAKENSIS, the copy a Tauri build downloads to
 * %LOCALAPPDATA%\tauri, or PATH. The harness writes a few registry values under a random HKCU\Software key, deleted
 * afterwards. Nothing here looks for, starts or stops a process.
 */
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const repoRoot = path.resolve(import.meta.dirname, '../..');
const FIXTURES = path.join(import.meta.dirname, 'fixtures', 'nsis-hooks');
const CURRENT_HOOK = path.join(repoRoot, 'packages/desktop/src-tauri/windows/installer-hooks.nsh');
// `current` and `next` are two releases with this repo's hooks: 0.3.21 is the first one with them.
const BUILDS = {
  '0.3.4': { hook: path.join(FIXTURES, 'hook-0.3.4.nsh'), version: '0.3.4' },
  '0.3.5': { hook: path.join(FIXTURES, 'hook-0.3.5.nsh'), version: '0.3.5' },
  current: { hook: CURRENT_HOOK, version: '0.3.21' },
  next: { hook: CURRENT_HOOK, version: '0.3.22' },
};
type Build = keyof typeof BUILDS;
const MARKER = '.ci-hub-replacing';

function findMakensis(): string | undefined {
  if (process.platform !== 'win32') return undefined;
  const local = process.env.LOCALAPPDATA ?? '';
  const onPath = spawnSync('where', ['makensis'], { encoding: 'utf-8' }).stdout?.split(/\r?\n/)[0];
  return [
    process.env.MAKENSIS,
    path.join(local, 'tauri', 'NSIS-3.13', 'makensis.exe'),
    path.join(local, 'tauri', 'NSIS', 'makensis.exe'),
    onPath,
  ].find((candidate) => candidate && fs.existsSync(candidate));
}

const makensis = findMakensis();

describe.skipIf(!makensis)('Windows installer hooks, built and run', () => {
  const root = makensis ? fs.mkdtempSync(path.join(os.tmpdir(), 'nsis-hooks-')) : '';
  const work = path.join(root, 'work');
  const install = path.join(work, 'Companion Hub');
  const registryKey = `Software\\ci-hub-nsis-hook-test-${randomUUID()}`;
  const harness = (build: Build) => path.join(root, `harness-${build}.exe`);

  // cmd.exe passes the line on as written: `_?=` takes the rest of it, spaces and all, unquoted.
  const run = (commandLine: string, exitCode = 0) => {
    const result = spawnSync(commandLine, { shell: true, encoding: 'utf-8', timeout: 60_000 });
    expect(result.status, `${commandLine}\n${result.stderr}`).toBe(exitCode);
  };
  const exists = (...parts: string[]) => fs.existsSync(path.join(work, ...parts));
  const events = () => (exists('events.log') ? fs.readFileSync(path.join(work, 'events.log'), 'latin1') : '');
  // Every release has the script in resources\; the released hooks also look for it in the install folder itself.
  type Layout = 'resources' | 'flat';
  const scriptPath = (folder: string, layout: Layout = 'resources') =>
    layout === 'resources' ? path.join(folder, 'resources', 'uninstall-cleanup.ps1') : path.join(folder, 'uninstall-cleanup.ps1');
  const cleanupScript = (folder: string, layout: Layout = 'resources') =>
    fs.existsSync(scriptPath(folder, layout)) ? fs.readFileSync(scriptPath(folder, layout), 'utf-8') : undefined;
  const workFiles = () => fs.readdirSync(work, { recursive: true }) as string[];
  const heldCopies = () => workFiles().filter((name) => name.endsWith('.update-hold'));
  const markers = () => workFiles().filter((name) => path.basename(name) === MARKER);

  /** An installed version: its uninstaller and files in `install`, the Hub's data and the desktop app's beside it. */
  const plant = (build: Build, layout: Layout = 'resources') => {
    fs.rmSync(work, { recursive: true, force: true });
    fs.mkdirSync(path.join(work, 'hub-data'), { recursive: true });
    fs.writeFileSync(path.join(work, 'hub-data', 'hub.env'), 'planted\n');
    fs.mkdirSync(path.join(work, 'bundle-appdata'));
    fs.writeFileSync(path.join(work, 'bundle-appdata', 'settings.json'), '{}\n');
    fs.mkdirSync(path.join(install, 'resources'), { recursive: true });
    fs.writeFileSync(path.join(install, 'companion-hub.exe'), '');
    // 0.3.4's cleanup deleted the data on every run, later ones with -DeleteAppData.
    fs.writeFileSync(
      scriptPath(install, layout),
      [
        'param([switch]$DeleteAppData, [switch]$CheckEngine)',
        `$work = '${work.replaceAll("'", "''")}'`,
        // -CheckEngine removes nothing. A planted `engine-down` file makes it say the engine doesn't answer.
        'if ($CheckEngine) {',
        `  $data = Test-Path (Join-Path $work 'hub-data')`,
        `  Add-Content -Path (Join-Path $work 'events.log') -Value "engine check, data there: $data"`,
        `  if (Test-Path (Join-Path $work 'engine-down')) { exit 3 } else { exit 0 }`,
        '}',
        `Add-Content -Path (Join-Path $work 'events.log') -Value "cleanup DeleteAppData=$([bool]$DeleteAppData)"`,
        `if ($DeleteAppData -or $${build === '0.3.4'}) { Remove-Item -Recurse -Force (Join-Path $work 'hub-data') }`,
        '',
      ].join('\n'),
    );
    run(`"${harness(build)}" /MODE=writeuninst /DIR="${install}"`);
    return cleanupScript(install, layout);
  };

  /** Runs the uninstaller the way Windows Settings, WinGet and Chocolatey end up running it: from a copy in %TEMP%. */
  const uninstallFromSettings = (ticked: boolean) => {
    const copy = path.join(work, 'temp', 'Un_A.exe');
    fs.mkdirSync(path.dirname(copy));
    fs.copyFileSync(path.join(install, 'uninstall.exe'), copy);
    run(`"${copy}" ${ticked ? '/DELETEAPPDATA ' : ''}_?=${install}\\`);
  };

  /** A deployment tool's uninstall: in place, like the installer's, but no installer runs. */
  const scriptedUninstall = (ticked: boolean, flag = '/S') =>
    run(`"${install}\\uninstall.exe" ${flag} ${ticked ? '/DELETEAPPDATA ' : ''}_?=${install}`);

  beforeAll(() => {
    for (const [build, { hook, version }] of Object.entries(BUILDS)) {
      const result = spawnSync(
        makensis as string,
        [
          '-V2',
          '-INPUTCHARSET',
          'UTF8',
          `-DHOOK=${hook}`,
          `-DVERSION=${version}`,
          `-DOUT=${harness(build as Build)}`,
          `-DROOT=${work}`,
          `-DMANUPRODUCTKEY=${registryKey}`,
          path.join(FIXTURES, 'harness.nsi'),
        ],
        { encoding: 'utf-8' },
      );
      expect(result.status, `makensis, ${build}:\n${result.stdout}\n${result.stderr}`).toBe(0);
    }
  }, 120_000);

  afterAll(() => {
    spawnSync('reg', ['delete', `HKCU\\${registryKey}`, '/f']);
    if (root) fs.rmSync(root, { recursive: true, force: true });
  });

  it.each([true, false])(
    'runs the cleanup for a scripted uninstall in place, deleting the data only with /DELETEAPPDATA (%s)',
    (ticked) => {
      plant('current');
      scriptedUninstall(ticked);
      expect(events()).toContain('check-running');
      expect(events()).toContain(`cleanup DeleteAppData=${ticked ? 'True' : 'False'}`);
      expect(exists('hub-data', 'hub.env')).toBe(!ticked);
      expect(exists('bundle-appdata', 'settings.json')).toBe(!ticked);
    },
    30_000,
  );

  it.each([true, false])(
    'deletes the data from Windows Settings only with the delete box ticked (%s)',
    (ticked) => {
      plant('current');
      uninstallFromSettings(ticked);
      expect(events()).toContain('check-running');
      expect(events()).toContain(`cleanup DeleteAppData=${ticked ? 'True' : 'False'}`);
      expect(exists('hub-data', 'hub.env')).toBe(!ticked);
      expect(exists('bundle-appdata', 'settings.json')).toBe(!ticked);
    },
    30_000,
  );

  // The prompt itself needs a window. A silent uninstall takes its default, which is to go on.
  it.each([true, false])(
    'asks whether the Hub engine answers before it deletes anything, and a silent uninstall goes on either way (engine down: %s)',
    (down) => {
      plant('current');
      if (down) fs.writeFileSync(path.join(work, 'engine-down'), '');
      scriptedUninstall(true);
      expect(events()).toMatch(/check-running\s+engine check, data there: True\s+cleanup DeleteAppData=True/);
      expect(events().match(/engine check/g)).toHaveLength(1);
      expect(exists('hub-data', 'hub.env')).toBe(false);
    },
    30_000,
  );

  it('does not ask about the engine when the data stays, or in a passive uninstall', () => {
    plant('current');
    scriptedUninstall(false);
    expect(events()).toContain('cleanup DeleteAppData=False');
    expect(events()).not.toContain('engine check');

    plant('current');
    scriptedUninstall(true, '/P');
    expect(events()).toContain('cleanup DeleteAppData=True');
    expect(events()).not.toContain('engine check');
  }, 30_000);

  it.each(['0.3.4', '0.3.5', 'current'] as const)(
    'keeps the Hub data when a newer version installs over %s with "Uninstall before installing" and the box ticked',
    (build) => {
      plant(build);
      run(`"${harness('next')}" /MODE=upgrade /DIR="${install}"`);
      expect(events()).toContain('old uninstaller exit 0');
      expect(events()).not.toContain('cleanup');
      expect(exists('hub-data', 'hub.env')).toBe(true);
      // The template's own app-data folders: only an uninstaller with this repo's hooks clears the box for them.
      if (build === 'current') expect(exists('bundle-appdata', 'settings.json')).toBe(true);
      expect(cleanupScript(install)).toBe('# new version\r\n');
      expect(heldCopies()).toEqual([]);
      expect(markers()).toEqual([]);
    },
    30_000,
  );

  // The same version's "Already Installed" page offers "Uninstall Companion Hub", which runs the uninstaller in place
  // too. That is an uninstall: nothing is held, no marker is written and the box decides.
  it.each([true, false])(
    'runs the cleanup for "Uninstall Companion Hub" on the same version, deleting the data only with the box ticked (%s)',
    (ticked) => {
      plant('current');
      run(`"${harness('current')}" /MODE=upgrade /DIR="${install}"${ticked ? '' : ' /UNTICKED'}`);
      expect(events()).toContain('old uninstaller exit 0');
      expect(events()).toContain(`cleanup DeleteAppData=${ticked ? 'True' : 'False'}`);
      expect(exists('hub-data', 'hub.env')).toBe(!ticked);
      expect(exists('bundle-appdata', 'settings.json')).toBe(!ticked);
      expect(heldCopies()).toEqual([]);
      expect(markers()).toEqual([]);
    },
    30_000,
  );

  it('gives the installed version its cleanup script back when it stays installed', () => {
    const original = plant('0.3.5');
    run(`"${harness('current')}" /MODE=cancel /DIR="${install}"`);
    expect(cleanupScript(install)).toBe(original);
    expect(heldCopies()).toEqual([]);
    expect(markers()).toEqual([]);

    plant('0.3.5');
    const other = path.join(work, 'Other Folder');
    run(`"${harness('current')}" /MODE=otherdir /DIR="${install}" /NEW="${other}"`);
    expect(cleanupScript(install)).toBe(original);
    expect(cleanupScript(other)).toBe('# new version\r\n');
    expect(heldCopies()).toEqual([]);
    expect(markers()).toEqual([]);
  }, 30_000);

  // "Do not uninstall" with the app open: Cancel on the running-app prompt, which the template shows right after
  // NSIS_HOOK_PREINSTALL, stops the install with the old version still there.
  it('gives the script back when the install stops at the running-app prompt', () => {
    const original = plant('0.3.5');
    run(`"${harness('current')}" /MODE=appopen /DIR="${install}"`);
    expect(cleanupScript(install)).toBe(original);
    expect(heldCopies()).toEqual([]);
    expect(markers()).toEqual([]);
  }, 30_000);

  // Cancel on the old uninstaller's running-app prompt sends the installer back to "Already Installed". Next runs the
  // uninstaller again, so the marker has to outlast the first run.
  it('keeps the Hub data when the old uninstaller is cancelled at its running-app prompt and run again', () => {
    plant('current');
    run(`"${harness('next')}" /MODE=upgrade /RETRY /DIR="${install}"`);
    expect(events()).toContain('uninstall cancelled at the running-app check');
    expect(events()).toMatch(/old uninstaller exit [1-9][\s\S]*old uninstaller exit 0/);
    expect(events()).not.toContain('cleanup');
    expect(exists('hub-data', 'hub.env')).toBe(true);
    expect(cleanupScript(install)).toBe('# new version\r\n');
    expect(heldCopies()).toEqual([]);
    expect(markers()).toEqual([]);
  }, 30_000);

  // The page after "Already Installed" has a Cancel too. The old version is gone by then. The data stays: the
  // uninstaller ran before anyone could know the install wouldn't follow.
  it.each(['0.3.5', 'current'] as const)(
    'leaves no held copy, marker or folder when the install is cancelled after the old %s was uninstalled',
    (build) => {
      plant(build);
      run(`"${harness('next')}" /MODE=uninstcancel /DIR="${install}"`);
      expect(events()).toContain('old uninstaller exit 0');
      expect(events()).not.toContain('cleanup');
      expect(exists('hub-data', 'hub.env')).toBe(true);
      expect(exists('Companion Hub')).toBe(false);
    },
    30_000,
  );

  it('runs the cleanup when the same version is uninstalled from "Already Installed" and the install is cancelled', () => {
    plant('current');
    run(`"${harness('current')}" /MODE=uninstcancel /DIR="${install}"`);
    expect(events()).toContain('cleanup DeleteAppData=True');
    expect(exists('hub-data', 'hub.env')).toBe(false);
    expect(exists('Companion Hub')).toBe(false);
  }, 30_000);

  it('holds a script in the install folder itself the same way', () => {
    const original = plant('0.3.5', 'flat');
    run(`"${harness('current')}" /MODE=cancel /DIR="${install}"`);
    expect(cleanupScript(install, 'flat')).toBe(original);
    expect(heldCopies()).toEqual([]);

    plant('0.3.5', 'flat');
    run(`"${harness('current')}" /MODE=upgrade /DIR="${install}"`);
    expect(events()).not.toContain('cleanup');
    expect(exists('hub-data', 'hub.env')).toBe(true);
    expect(cleanupScript(install, 'flat')).toBeUndefined();
    expect(heldCopies()).toEqual([]);
    expect(markers()).toEqual([]);
  }, 30_000);

  it('loses nothing when the installer stops after holding the script', () => {
    const original = plant('0.3.5');
    run(`"${harness('current')}" /MODE=crash /DIR="${install}"`, 2);
    expect(cleanupScript(install)).toBeUndefined();
    expect(heldCopies()).toHaveLength(1);
    expect(markers()).toHaveLength(1);
    // Uninstalled from Windows Settings afterwards, box ticked: the cleanup is skipped and the data stays.
    uninstallFromSettings(true);
    expect(events()).not.toContain('cleanup');
    expect(exists('hub-data', 'hub.env')).toBe(true);

    // The next installer, cancelled, gives the script back.
    plant('0.3.5');
    run(`"${harness('current')}" /MODE=crash /DIR="${install}"`, 2);
    run(`"${harness('current')}" /MODE=cancel /DIR="${install}"`);
    expect(cleanupScript(install)).toBe(original);
    expect(heldCopies()).toEqual([]);
    expect(markers()).toEqual([]);
  }, 30_000);

  it("runs this version's cleanup from Windows Settings after an installer stopped holding its script", () => {
    plant('current');
    run(`"${harness('next')}" /MODE=crash /DIR="${install}"`, 2);
    expect(heldCopies()).toHaveLength(1);
    expect(markers()).toHaveLength(1);
    uninstallFromSettings(true);
    expect(events()).toContain('cleanup DeleteAppData=True');
    expect(exists('hub-data', 'hub.env')).toBe(false);
    expect(heldCopies()).toEqual([]);
    expect(markers()).toEqual([]);
  }, 30_000);

  // Until something deletes it, the marker a dead installer left makes an in-place uninstall keep everything. The next
  // installer to start deletes it, whatever its version.
  it('deletes the marker an installer that stopped left behind when the next one starts', () => {
    const original = plant('current');
    run(`"${harness('next')}" /MODE=crash /DIR="${install}"`, 2);
    expect(markers()).toHaveLength(1);
    run(`"${harness('current')}" /MODE=cancel /DIR="${install}"`);
    expect(markers()).toEqual([]);
    expect(cleanupScript(install)).toBe(original);
    expect(heldCopies()).toEqual([]);

    scriptedUninstall(true);
    expect(events()).toContain('cleanup DeleteAppData=True');
    expect(exists('hub-data', 'hub.env')).toBe(false);
  }, 30_000);
});
