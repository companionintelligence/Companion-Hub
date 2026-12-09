import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { collectServiceSecurityViolations, TRUSTED_APP_SECURITY_ALLOWLIST } from '@ci-hub/common/schemas';
import { hubProtectedHostPaths, securityGrantsFor } from '../security-grants';

const bind = (hostPath: string) => ({ volumes: [{ hostPath, containerPath: '/x' }] });
const deniedFor = (urn: string, hostPath: string, author?: 'operator') =>
  collectServiceSecurityViolations(bind(hostPath), securityGrantsFor(urn, author ? { author } : {})).length > 0;
const refusalsFor = (urn: string, hostPath: string) =>
  collectServiceSecurityViolations(bind(hostPath), securityGrantsFor(urn)).map((violation) => violation.message);

describe('securityGrantsFor', () => {
  const saved = { root: process.env.ROOT_FOLDER_HOST, appData: process.env.CI_HUB_APP_DATA_PATH };

  beforeEach(() => {
    process.env.ROOT_FOLDER_HOST = '/opt/companion-hub/data';
    delete process.env.CI_HUB_APP_DATA_PATH;
  });

  afterEach(() => {
    if (saved.root === undefined) delete process.env.ROOT_FOLDER_HOST;
    else process.env.ROOT_FOLDER_HOST = saved.root;
    if (saved.appData === undefined) delete process.env.CI_HUB_APP_DATA_PATH;
    else process.env.CI_HUB_APP_DATA_PATH = saved.appData;
  });

  it('hands an official store app the grant the allowlist names for it', () => {
    expect(securityGrantsFor('falco:ci-marketplace')).toMatchObject(TRUSTED_APP_SECURITY_ALLOWLIST.falco as object);
  });

  it('gives a user-added store that reuses an allowlisted name no grant', () => {
    const grants = securityGrantsFor('falco:my-own-store');
    expect(grants.hostPaths).toBeUndefined();
    expect(grants.privileged).toBeUndefined();
  });

  it('gives an official app with no allowlist entry no grant', () => {
    // Every grant field, not only hostPaths, so an entry jellyfin gains later (a GPU device, say)
    // fails here instead of leaving this test true for the wrong reason.
    expect(securityGrantsFor('jellyfin:ci-marketplace')).toEqual({ hostBindAuthor: 'listing', protectedHostPaths: expect.any(Array) });
  });

  it('gives a malformed URN no grant and the listing rule', () => {
    expect(securityGrantsFor('falco')).toMatchObject({ hostBindAuthor: 'listing' });
    expect(securityGrantsFor('falco').hostPaths).toBeUndefined();
  });

  it('takes the author from install provenance', () => {
    expect(securityGrantsFor('jellyfin:ci-marketplace').hostBindAuthor).toBe('listing');
    expect(securityGrantsFor('jellyfin:some-store').hostBindAuthor).toBe('listing');
    expect(securityGrantsFor('my-app:_user').hostBindAuthor).toBe('operator');
    expect(securityGrantsFor('jellyfin:ci-marketplace', { author: 'operator' }).hostBindAuthor).toBe('operator');
  });

  it('returns the same object for the same context, so the parse schema cache keeps hitting', () => {
    expect(securityGrantsFor('a:some-store')).toBe(securityGrantsFor('b:other-store'));
  });

  describe('a store listing (any store) binds only its own data folder', () => {
    it.each(['${APP_DATA_DIR}', '${APP_DATA_DIR}/config', '${APP_DATA_DIR}/.cache', '/etc/localtime'])('allows %s', (hostPath) => {
      expect(deniedFor('jellyfin:some-store', hostPath)).toBe(false);
    });

    it.each([
      '/home',
      '/home/kyle/Music',
      '/data',
      '/data/companion-hub',
      '/opt',
      '/srv',
      '/mnt/media',
      '/media',
      '/tmp',
      '/Users',
      '/opt/companion-hub/data/app-data/ci-marketplace/ci-memory',
    ])('refuses %s', (hostPath) => {
      expect(deniedFor('jellyfin:some-store', hostPath)).toBe(true);
    });

    it('still honours an audited grant', () => {
      expect(deniedFor('netdata:ci-marketplace', '/proc')).toBe(false);
      expect(deniedFor('netdata:some-store', '/proc')).toBe(true);
    });
  });

  describe('a custom app or override, written on this Hub', () => {
    it.each([
      '/mnt/media',
      '/media/usb',
      '/srv/music',
      '/home/kyle/Music',
      '/Users/kyle/Pictures',
      '/host_mnt/Users/kyle/Pictures',
      '/opt/other',
      '${APP_DATA_DIR}/.cache',
    ])('allows %s', (hostPath) => {
      expect(deniedFor('my-app:_user', hostPath)).toBe(false);
      expect(deniedFor('jellyfin:ci-marketplace', hostPath, 'operator')).toBe(false);
    });

    it.each([
      ['the Hub data root', '/opt/companion-hub/data'],
      ['another app’s data', '/opt/companion-hub/data/app-data/ci-marketplace/ci-memory'],
      ['the install folder (.env, tunnel)', '/opt/companion-hub'],
      ['an ancestor of the Hub', '/opt'],
      ['the home root', '/home'],
      ['a home folder itself', '/home/kyle'],
      ['a macOS home folder', '/Users/kyle'],
      ['a macOS home folder as Docker Desktop names it', '/host_mnt/Users/kyle'],
      ['ssh keys', '/home/kyle/.ssh'],
      ['a hidden folder anywhere', '/mnt/media/.config'],
      ['snap Docker data', '/var/snap/docker/common/var-lib-docker'],
      ['/snap', '/snap'],
    ])('refuses %s', (_label, hostPath) => {
      expect(deniedFor('my-app:_user', hostPath)).toBe(true);
      expect(deniedFor('jellyfin:ci-marketplace', hostPath, 'operator')).toBe(true);
    });

    it.each([
      ['the Hub data root', '/opt/companion-hub/data'],
      ['another app’s data', '/opt/companion-hub/data/app-data/ci-marketplace/ci-memory'],
      ['an ancestor of the Hub', '/opt'],
      ['the Hub’s folders in other letter case, as a Mac or Windows disk reads them', '/opt/Companion-Hub/DATA/app-data/'],
    ])('names the Hub’s own folders as the reason it refuses %s', (_label, hostPath) => {
      expect(refusalsFor('my-app:_user', hostPath)).toEqual(['CUSTOM_APP_ERROR_HOST_PATH_HUB']);
    });

    it.each([
      ['a home folder itself', '/home/kyle'],
      ['a macOS home folder in other letter case', '/users/kyle'],
      ['ssh keys', '/home/kyle/.ssh'],
    ])('names private folders as the reason it refuses %s', (_label, hostPath) => {
      expect(refusalsFor('my-app:_user', hostPath)).toEqual(['CUSTOM_APP_ERROR_HOST_PATH_PRIVATE']);
    });
  });
});

/*
 * A Hub run by the desktop app on Windows keeps its data in `%APPDATA%`. Docker takes a folder on
 * drive C under several names: `C:\…` as Windows writes it, `/mnt/c/…` as the WSL engine names it and
 * `/c/…` as Docker Desktop does. A profile folder holds the browsers' profiles and saved sign-ins (the
 * desktop app's own among them) in `AppData`, Windows' counterpart of `~/.config`.
 */
describe('a custom app on a Windows Hub', () => {
  const saved = { root: process.env.ROOT_FOLDER_HOST, appData: process.env.CI_HUB_APP_DATA_PATH };

  beforeEach(() => {
    process.env.ROOT_FOLDER_HOST = '/mnt/c/Users/alex/AppData/Roaming/companion-hub';
    delete process.env.CI_HUB_APP_DATA_PATH;
  });

  afterEach(() => {
    if (saved.root === undefined) delete process.env.ROOT_FOLDER_HOST;
    else process.env.ROOT_FOLDER_HOST = saved.root;
    if (saved.appData === undefined) delete process.env.CI_HUB_APP_DATA_PATH;
    else process.env.CI_HUB_APP_DATA_PATH = saved.appData;
  });

  it.each([
    ['the profile folder', '/mnt/c/Users/alex'],
    ['the profile folder as Windows writes it', 'C:\\Users\\alex'],
    ['the profile folder as Docker Desktop names it', '/c/Users/alex'],
    ['the profile folder in other letter case, with a trailing slash', 'c:/USERS/Alex/'],
    ['another user’s profile folder', 'C:\\Users\\sam'],
    ['the shared Public profile', '/mnt/c/Users/Public'],
    ['the folder that holds every profile', 'C:\\Users'],
    ['local app data', '/mnt/c/Users/alex/AppData/Local'],
    ['local app data as Windows writes it', 'C:\\Users\\alex\\AppData\\Local'],
    ['local app data with forward slashes', 'C:/Users/alex/AppData/Local'],
    ['roaming app data in lower case', '/c/users/alex/appdata/roaming'],
    ['all of app data', '/mnt/c/Users/alex/AppData'],
    ['a browser profile in another user’s app data', '/mnt/c/Users/sam/AppData/Local/Google/Chrome/User Data'],
    ['app data with a trailing dot, which Windows drops', 'C:\\Users\\alex\\AppData.\\Local'],
    ['app data reached through a folder and back out', '/mnt/c/Users/alex/Music/../AppData/Local'],
    ['the old link Windows keeps to local app data', 'C:\\Users\\alex\\Local Settings'],
    ['the old link to the Start menu, whose Startup folder runs at sign-in', '/mnt/c/Users/alex/Start Menu/Programs/Startup'],
    ['the old link to the folder of profiles', 'C:\\Documents and Settings\\alex'],
    ['a short 8.3 name, which can stand for any of these', 'C:\\DOCUME~1\\alex'],
    ['the top of drive C', 'C:\\'],
    ['the top of drive C as Docker Desktop names it', '/c'],
    ['a profile on another drive', 'D:\\Users\\alex\\AppData'],
    ['a profile reached by the long-path prefix', '\\\\?\\C:\\Users\\alex\\AppData\\Local'],
    ['the folder Docker Desktop keeps every drive in', '/mnt/host'],
    ['the other folder Docker Desktop keeps every drive in', '/host_mnt'],
    ['a profile through the folder Docker Desktop keeps every drive in', '/mnt/host/c/Users/alex'],
    ['local app data through the folder Docker Desktop keeps every drive in', '/mnt/host/c/Users/alex/AppData/Local'],
    ['local app data through the other folder Docker Desktop keeps every drive in', '/host_mnt/c/Users/alex/AppData/Local'],
    ['local app data through the old links to the profiles and to it', 'C:\\Documents and Settings\\alex\\Local Settings'],
    ['local app data under the profile’s short name', 'C:\\Users\\ALEXAN~1\\AppData\\Local'],
    // A drive other than C can hold profiles (`D:\Users\…`), so its top holds them too.
    ['the top of another drive', 'D:\\'],
    ['the top of another drive with forward slashes', 'D:/'],
    ['the top of another drive as the WSL engine names it', '/mnt/d'],
    ['the top of another drive as Docker Desktop names it', '/d'],
    ['the top of another drive through the folder Docker Desktop keeps every drive in', '/host_mnt/d'],
    // PowerShell runs `Documents\PowerShell\profile.ps1` at every start, so these are `~/.bashrc`.
    ['the Documents folder itself', 'C:\\Users\\alex\\Documents'],
    ['the old link to the Documents folder', '/mnt/c/Users/alex/My Documents'],
    ['the PowerShell profile folder', '/mnt/c/Users/alex/Documents/PowerShell'],
    ['the Windows PowerShell profile folder', 'C:\\Users\\alex\\Documents\\WindowsPowerShell'],
    ['a folder of modules PowerShell loads', '/c/Users/alex/documents/windowspowershell/Modules'],
    ['Documents kept in OneDrive', 'C:\\Users\\alex\\OneDrive\\Documents'],
    ['the PowerShell profile folder kept in OneDrive', 'C:/Users/alex/OneDrive/Documents/PowerShell'],
    ['the PowerShell profile folder kept in a work OneDrive', '/mnt/c/Users/alex/OneDrive - Contoso/Documents/WindowsPowerShell'],
    ['the OneDrive folder, which holds Documents', 'C:\\Users\\alex\\OneDrive'],
  ])('refuses %s', (_label, hostPath) => {
    expect(deniedFor('my-app:_user', hostPath)).toBe(true);
    expect(deniedFor('jellyfin:ci-marketplace', hostPath, 'operator')).toBe(true);
  });

  it.each([
    ['a home folder', 'C:\\Users\\alex'],
    ['app data', '/mnt/c/Users/alex/AppData/Local'],
    ['the top of drive C', '/mnt/c'],
    ['the top of another drive', 'D:\\'],
    ['the PowerShell profile folder', 'C:\\Users\\alex\\Documents\\PowerShell'],
  ])('names private folders as the reason it refuses %s', (_label, hostPath) => {
    expect(refusalsFor('my-app:_user', hostPath)).toEqual(['CUSTOM_APP_ERROR_HOST_PATH_PRIVATE']);
  });

  it.each([
    ['a folder in the profile', '/mnt/c/Users/alex/Music'],
    ['a folder in the profile as Windows writes it', 'C:\\Users\\alex\\Documents\\Scans'],
    ['a folder in Documents kept in OneDrive', '/c/Users/alex/OneDrive/Documents/Projects'],
    ['a folder in Documents whose name only starts like PowerShell’s', 'C:\\Users\\alex\\Documents\\PowerShellScripts'],
    ['a synced folder in the profile', 'C:/Users/alex/OneDrive/Pictures'],
    ['a folder whose name only starts like app data', '/mnt/c/Users/alex/AppDataBackup'],
    ['a folder on drive C outside the profiles', 'C:\\Media'],
    ['a folder at the top of another drive', 'D:\\Media'],
    ['a folder on another drive', '/mnt/d/Media'],
    ['a long name with a ~ and digits, which no 8.3 name can be', 'D:\\Photos\\holiday~2024'],
    ['a folder named like a drive further in', '/mnt/d/Media/c:'],
  ])('allows %s', (_label, hostPath) => {
    expect(deniedFor('my-app:_user', hostPath)).toBe(false);
  });

  // Docker Desktop's own spelling of the drives: with the Hub at `/c/…` nothing else closes `/mnt`.
  it('refuses every drive the WSL engine mounts when the Hub is named the way Docker Desktop names it', () => {
    process.env.ROOT_FOLDER_HOST = '/c/Users/alex/AppData/Roaming/companion-hub';
    expect(refusalsFor('my-app:_user', '/mnt')).toEqual(['CUSTOM_APP_ERROR_HOST_PATH_PRIVATE']);
  });

  describe('with its data moved to another drive', () => {
    beforeEach(() => {
      process.env.ROOT_FOLDER_HOST = '/mnt/d/CompanionHub/data';
    });

    it.each([
      ['another app’s data as Windows writes it', 'D:\\CompanionHub\\data\\app-data\\ci-marketplace\\ci-memory'],
      ['the install folder as Docker Desktop names it', '/d/CompanionHub'],
      ['the data root in other letter case', 'd:/companionhub/DATA/'],
      ['every drive the WSL engine mounts', '/mnt'],
    ])('refuses %s, naming the Hub’s own folders', (_label, hostPath) => {
      expect(refusalsFor('my-app:_user', hostPath)).toEqual(['CUSTOM_APP_ERROR_HOST_PATH_HUB']);
    });

    it.each([
      ['the top of the drive', 'D:\\'],
      ['the top of the drive as the WSL engine names it', '/mnt/d'],
    ])('refuses %s as the top of a drive', (_label, hostPath) => {
      expect(refusalsFor('my-app:_user', hostPath)).toEqual(['CUSTOM_APP_ERROR_HOST_PATH_PRIVATE']);
    });

    it('still allows a folder beside them', () => {
      expect(deniedFor('my-app:_user', 'D:\\Media')).toBe(false);
    });
  });

  // The folder that holds the data root is the whole drive here, so only what sits beside the root is the Hub's.
  describe.each([
    ['as Docker Desktop names it', '/d/HubData'],
    ['as the WSL engine names it', '/mnt/d/HubData'],
    ['as Windows writes it', 'D:\\HubData'],
  ])('with its data one folder below the top of a drive, %s', (_label, root) => {
    beforeEach(() => {
      process.env.ROOT_FOLDER_HOST = root;
    });

    it.each([
      ['another app’s data', '/mnt/d/HubData/app-data/ci-marketplace/ci-memory'],
      ['the data root as Windows writes it', 'D:\\HubData'],
      ['the tunnel credentials beside it', '/d/tunnel'],
      ['the tunnel credentials as the WSL engine names them', '/mnt/d/tunnel/'],
    ])('refuses %s, naming the Hub’s own folders', (_label, hostPath) => {
      expect(refusalsFor('my-app:_user', hostPath)).toEqual(['CUSTOM_APP_ERROR_HOST_PATH_HUB']);
    });

    it.each([
      ['the .env beside it', 'D:\\.env'],
      ['the top of the drive', '/d'],
    ])('refuses %s', (_label, hostPath) => {
      expect(deniedFor('my-app:_user', hostPath)).toBe(true);
    });

    it.each(['D:\\Media', '/d/Media', '/mnt/d/Media/Films', 'd:/Backups'])('allows %s, another folder on that drive', (hostPath) => {
      expect(deniedFor('my-app:_user', hostPath)).toBe(false);
    });
  });

  it('protects a data root written the way Windows writes it', () => {
    process.env.ROOT_FOLDER_HOST = 'D:\\CompanionHub\\data';
    expect(refusalsFor('my-app:_user', '/mnt/d/CompanionHub/data/app-data/ci-marketplace/ci-memory')).toEqual(['CUSTOM_APP_ERROR_HOST_PATH_HUB']);
    expect(refusalsFor('my-app:_user', '/d/CompanionHub/.env')).toEqual(['CUSTOM_APP_ERROR_HOST_PATH_PRIVATE']);
    expect(refusalsFor('my-app:_user', '/d/CompanionHub/tunnel')).toEqual(['CUSTOM_APP_ERROR_HOST_PATH_HUB']);
  });
});

describe('hubProtectedHostPaths', () => {
  it('protects the data root and the install folder that holds it', () => {
    expect(hubProtectedHostPaths({ ROOT_FOLDER_HOST: '/home/kyle/ci-hub/.internal' })).toEqual(
      expect.arrayContaining(['/home/kyle/ci-hub/.internal', '/home/kyle/ci-hub', '/home/kyle/ci-hub/.internal/app-data']),
    );
  });

  it('protects a relocated app-data root', () => {
    expect(hubProtectedHostPaths({ ROOT_FOLDER_HOST: '/opt/hub/data', CI_HUB_APP_DATA_PATH: '/mnt/big/hub' })).toContain('/mnt/big/hub/app-data');
  });

  it('protects nothing extra when the root is unset or relative', () => {
    expect(hubProtectedHostPaths({})).toEqual([]);
    expect(hubProtectedHostPaths({ ROOT_FOLDER_HOST: '.internal' })).toEqual([]);
    expect(hubProtectedHostPaths({ ROOT_FOLDER_HOST: 'C:hub' })).toEqual([]);
  });

  it.each([
    ['backslashes', 'C:\\Users\\alex\\hub\\data', ['C:\\Users\\alex\\hub\\data', 'C:\\Users\\alex\\hub', 'C:\\Users\\alex\\hub\\data\\app-data']],
    ['forward slashes', 'C:/Users/alex/hub/data', ['C:/Users/alex/hub/data', 'C:/Users/alex/hub', 'C:\\Users\\alex\\hub\\data\\app-data']],
  ])('protects a root Windows writes with %s and the folder that holds it', (_label, root, expected) => {
    expect(hubProtectedHostPaths({ ROOT_FOLDER_HOST: root })).toEqual(expected);
  });

  it.each([
    ['as Docker Desktop names it', '/d/HubData', ['/d/HubData', '/d/.env', '/d/tunnel', '/d/HubData/app-data']],
    ['as the WSL engine names it', '/mnt/d/HubData', ['/mnt/d/HubData', '/mnt/d/.env', '/mnt/d/tunnel', '/mnt/d/HubData/app-data']],
    ['as Windows writes it', 'D:\\HubData', ['D:\\HubData', 'D:\\.env', 'D:\\tunnel', 'D:\\HubData\\app-data']],
    ['at the top of the disk', '/hub', ['/hub', '/.env', '/tunnel', '/hub/app-data']],
  ])('protects only the .env and tunnel beside a root one folder below the top of a disk, %s', (_label, root, expected) => {
    expect(hubProtectedHostPaths({ ROOT_FOLDER_HOST: root })).toEqual(expected);
  });
});
