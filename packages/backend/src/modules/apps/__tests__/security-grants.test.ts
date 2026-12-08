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
    process.env.ROOT_FOLDER_HOST = saved.root;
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
    it.each(['/mnt/media', '/media/usb', '/srv/music', '/home/kyle/Music', '/Users/kyle/Pictures', '/opt/other', '${APP_DATA_DIR}/.cache'])(
      'allows %s',
      (hostPath) => {
        expect(deniedFor('my-app:_user', hostPath)).toBe(false);
        expect(deniedFor('jellyfin:ci-marketplace', hostPath, 'operator')).toBe(false);
      },
    );

    it.each([
      ['the Hub data root', '/opt/companion-hub/data'],
      ['another app’s data', '/opt/companion-hub/data/app-data/ci-marketplace/ci-memory'],
      ['the install folder (.env, tunnel)', '/opt/companion-hub'],
      ['an ancestor of the Hub', '/opt'],
      ['the home root', '/home'],
      ['a home folder itself', '/home/kyle'],
      ['a macOS home folder', '/Users/kyle'],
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
    process.env.ROOT_FOLDER_HOST = saved.root;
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
  ])('refuses %s', (_label, hostPath) => {
    expect(deniedFor('my-app:_user', hostPath)).toBe(true);
    expect(deniedFor('jellyfin:ci-marketplace', hostPath, 'operator')).toBe(true);
  });

  it.each([
    ['a home folder', 'C:\\Users\\alex'],
    ['app data', '/mnt/c/Users/alex/AppData/Local'],
    ['the top of drive C', '/mnt/c'],
  ])('names private folders as the reason it refuses %s', (_label, hostPath) => {
    expect(refusalsFor('my-app:_user', hostPath)).toEqual(['CUSTOM_APP_ERROR_HOST_PATH_PRIVATE']);
  });

  it.each([
    ['a folder in the profile', '/mnt/c/Users/alex/Music'],
    ['a folder in the profile as Windows writes it', 'C:\\Users\\alex\\Documents\\Scans'],
    ['a synced folder in the profile', 'C:/Users/alex/OneDrive/Pictures'],
    ['a folder whose name only starts like app data', '/mnt/c/Users/alex/AppDataBackup'],
    ['a folder on drive C outside the profiles', 'C:\\Media'],
    ['the top of another drive', 'D:\\'],
    ['a folder on another drive', '/mnt/d/Media'],
  ])('allows %s', (_label, hostPath) => {
    expect(deniedFor('my-app:_user', hostPath)).toBe(false);
  });

  describe('with its data moved to another drive', () => {
    beforeEach(() => {
      process.env.ROOT_FOLDER_HOST = '/mnt/d/CompanionHub/data';
    });

    it.each([
      ['another app’s data as Windows writes it', 'D:\\CompanionHub\\data\\app-data\\ci-marketplace\\ci-memory'],
      ['the install folder as Docker Desktop names it', '/d/CompanionHub'],
      ['the data root in other letter case', 'd:/companionhub/DATA/'],
      ['the top of the drive', 'D:\\'],
      ['the top of the drive as the WSL engine names it', '/mnt/d'],
      ['every drive the WSL engine mounts', '/mnt'],
    ])('refuses %s, naming the Hub’s own folders', (_label, hostPath) => {
      expect(refusalsFor('my-app:_user', hostPath)).toEqual(['CUSTOM_APP_ERROR_HOST_PATH_HUB']);
    });

    it('still allows a folder beside them', () => {
      expect(deniedFor('my-app:_user', 'D:\\Media')).toBe(false);
    });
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
  });
});
