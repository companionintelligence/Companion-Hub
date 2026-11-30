import { describe, expect, it } from 'vitest';
import { appUpdateState } from './app-update-state';

const installed = { version: 8, ignoredVersion: null, ignoredDockerVersion: null };
const info = { version: '2026.10.28' };
/** A release as CI Memory ships one: the counter and the image version both go up. */
const release = { latestVersion: 9, latestDockerVersion: '2026.11.2' };

describe('appUpdateState', () => {
  it('says nothing about an app that is not installed', () => {
    expect(appUpdateState(null, info, release)).toEqual({ updateAvailable: false, versionIsSkipped: false, canSkip: false, latestVersionName: null });
  });

  it('has no update when the catalog matches the installed app', () => {
    expect(appUpdateState(installed, info, { latestVersion: 8, latestDockerVersion: '2026.10.28' })).toEqual({
      updateAvailable: false,
      versionIsSkipped: false,
      canSkip: false,
      latestVersionName: null,
    });
  });

  it('offers a release, names its version and lets it be skipped', () => {
    expect(appUpdateState(installed, info, release)).toEqual({
      updateAvailable: true,
      versionIsSkipped: false,
      canSkip: true,
      latestVersionName: '2026.11.2',
    });
  });

  it('lets a newer image version with the same counter be skipped too', () => {
    expect(appUpdateState(installed, info, { latestVersion: 8, latestDockerVersion: '2026.11.2' })).toMatchObject({
      updateAvailable: true,
      canSkip: true,
    });
  });

  it('hides a skipped release and says it was skipped', () => {
    expect(appUpdateState({ version: 8, ignoredVersion: 9, ignoredDockerVersion: '2026.11.2' }, info, release)).toEqual({
      updateAvailable: false,
      versionIsSkipped: true,
      canSkip: false,
      latestVersionName: '2026.11.2',
    });
  });

  it('hides a skipped image version with the same counter', () => {
    expect(
      appUpdateState({ version: 8, ignoredVersion: 8, ignoredDockerVersion: '2026.11.2' }, info, {
        latestVersion: 8,
        latestDockerVersion: '2026.11.2',
      }),
    ).toMatchObject({
      updateAvailable: false,
      versionIsSkipped: true,
    });
  });

  // A skip from before the image version was kept names the counter alone, and the image bump stays an update.
  it('still offers a release whose skip named only its counter, and lets it be skipped again', () => {
    expect(appUpdateState({ version: 8, ignoredVersion: 9, ignoredDockerVersion: null }, info, release)).toMatchObject({
      updateAvailable: true,
      versionIsSkipped: false,
      canSkip: true,
    });
  });

  it('offers the release after a skipped one', () => {
    const skipped = { version: 8, ignoredVersion: 9, ignoredDockerVersion: '2026.11.2' };
    expect(appUpdateState(skipped, info, { latestVersion: 10, latestDockerVersion: '2026.12.3' })).toMatchObject({
      updateAvailable: true,
      versionIsSkipped: false,
      latestVersionName: '2026.12.3',
    });
    // A newer image under the skipped counter is a new release too.
    expect(appUpdateState(skipped, info, { latestVersion: 9, latestDockerVersion: '2026.11.9' })).toMatchObject({
      updateAvailable: true,
      versionIsSkipped: false,
    });
  });

  it('has no skip left once the app reached the release it skipped', () => {
    expect(appUpdateState({ version: 9, ignoredVersion: 9, ignoredDockerVersion: '2026.11.2' }, { version: '2026.11.2' }, release)).toMatchObject({
      updateAvailable: false,
      versionIsSkipped: false,
    });
  });

  it('names no version when the catalog gives none or the installed one', () => {
    expect(appUpdateState(installed, info, { latestVersion: 9 }).latestVersionName).toBeNull();
    expect(appUpdateState(installed, info, { latestVersion: 9, latestDockerVersion: ' 2026.10.28 ' }).latestVersionName).toBeNull();
    expect(appUpdateState(installed, info, { latestVersion: 9, latestDockerVersion: 'v2026.10.28' }).latestVersionName).toBeNull();
  });

  // The update-all sweep leaves an updating app alone too, and "is ready" beside its progress read as not started.
  it('says nothing about an app that is updating', () => {
    expect(appUpdateState({ ...installed, status: 'updating' }, info, release)).toEqual({
      updateAvailable: false,
      versionIsSkipped: false,
      canSkip: false,
      latestVersionName: null,
    });
  });
});
