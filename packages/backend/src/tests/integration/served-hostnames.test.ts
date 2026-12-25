import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { deviceRegistration } from '@/core/database/drizzle/schema';
import { DeviceRegistrationRepository } from '@/modules/registration/device-registration.repository';
import { type TestDatabase, createTestDatabase } from '../utils/create-test-database';

/*
 * Against the real database and the real migrations: that `served_hostnames` exists after `migrate` and
 * starts empty, that a change is stored only with the pairing it was made for, that two changes at the
 * same moment build on each other, and that the addresses go when the pairing goes.
 */
describe('the public addresses stored with a pairing', () => {
  const PAIRING = { id: 'org-1', tunnelId: 'tunnel-1' };
  const PHOTOS = { 'photos:ci-marketplace': 'photos-box-acme.example.org' };
  const NOTES = { 'notes:_user': 'notes-_user-box-acme.example.org' };

  let db: TestDatabase;
  let repo: DeviceRegistrationRepository;

  const stored = async () => (await repo.getFirstDeviceRegistration())?.servedHostnames;
  const pair = () => repo.createDeviceRegistration({ ...PAIRING, slug: 'acme', name: 'Acme', hubSubdomain: 'hub-box-acme' });

  beforeAll(async () => {
    db = await createTestDatabase('servedhostnamestest');
    repo = new DeviceRegistrationRepository({ db } as never);
  });

  beforeEach(async () => {
    await db.delete(deviceRegistration);
    await pair();
  });

  it('starts with none, so that nothing is known before the first answer', async () => {
    expect(await stored()).toBeNull();
  });

  it('stores a change and hands the next one what is stored', async () => {
    await repo.updateServedHostnames(PAIRING, (before) => ({ ...before, ...PHOTOS }));
    expect(await stored()).toEqual(PHOTOS);

    await repo.updateServedHostnames(PAIRING, (before) => ({ ...before, ...NOTES }));
    expect(await stored()).toEqual({ ...PHOTOS, ...NOTES });

    // No app is published any more. That is an answer too, and not the same as none.
    await repo.updateServedHostnames(PAIRING, () => ({}));
    expect(await stored()).toEqual({});
  });

  it('lets two changes at the same moment build on each other', async () => {
    await Promise.all([
      repo.updateServedHostnames(PAIRING, (before) => ({ ...before, ...PHOTOS })),
      repo.updateServedHostnames(PAIRING, (before) => ({ ...before, ...NOTES })),
    ]);

    expect(await stored()).toEqual({ ...PHOTOS, ...NOTES });
  });

  it('stores nothing for a tunnel or an organization the Hub no longer has', async () => {
    await repo.updateServedHostnames(PAIRING, () => PHOTOS);

    await repo.updateServedHostnames({ ...PAIRING, tunnelId: 'tunnel-0' }, () => NOTES);
    await repo.updateServedHostnames({ ...PAIRING, id: 'org-0' }, () => NOTES);
    expect(await stored()).toEqual(PHOTOS);
  });

  it('keeps the rest of the pairing as it is', async () => {
    const before = await repo.getFirstDeviceRegistration();
    await repo.updateServedHostnames(PAIRING, () => PHOTOS);

    expect(await repo.getFirstDeviceRegistration()).toEqual({ ...before, servedHostnames: PHOTOS });
  });

  it('forgets the addresses with the pairing', async () => {
    await repo.updateServedHostnames(PAIRING, () => PHOTOS);
    await repo.deleteAll();
    await pair();

    expect(await stored()).toBeNull();
  });
});
