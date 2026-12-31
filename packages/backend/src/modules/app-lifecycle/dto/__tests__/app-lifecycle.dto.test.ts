import { describe, expect, it } from 'vitest';
import { INSTALL_CHOICE_NAMES, MAX_GATEWAY_HOST_NAMES } from '@ci-hub/common/schemas';
import { appEventSchema } from '@/modules/queue/entities/app-events';
import { appFormSchema, UninstallAppBody } from '../app-lifecycle.dto';

// A listing's form field may have none of these names, so a choice added to the form belongs in the list.
it('names every install choice in INSTALL_CHOICE_NAMES', () => {
  expect(Object.keys(appFormSchema.shape).sort()).toEqual([...INSTALL_CHOICE_NAMES].sort());
});

describe('appFormSchema gatewayHostNames', () => {
  it('stores host names and suffixes lower case', () => {
    expect(appFormSchema.parse({ gatewayHostNames: [' Kyle-PC.fritz.box ', '.Fritz.Box', '.lan'] }).gatewayHostNames).toEqual([
      'kyle-pc.fritz.box',
      '.fritz.box',
      '.lan',
    ]);
  });

  it.each([['http://memory.lan'], ['memory.lan:8642'], ['.corp'], ['.com'], ['.co.uk']])('refuses %s', (name) => {
    expect(appFormSchema.safeParse({ gatewayHostNames: [name] }).success).toBe(false);
  });

  it(`takes at most ${MAX_GATEWAY_HOST_NAMES}`, () => {
    const names = Array.from({ length: MAX_GATEWAY_HOST_NAMES + 1 }, (_, i) => `host-${i}.lan`);
    expect(appFormSchema.safeParse({ gatewayHostNames: names.slice(0, MAX_GATEWAY_HOST_NAMES) }).success).toBe(true);
    expect(appFormSchema.safeParse({ gatewayHostNames: names }).success).toBe(false);
  });
});

describe('uninstall without deleteAllData', () => {
  it('keeps the data when the request body leaves deleteAllData out, as the Uninstall dialog does', () => {
    expect(UninstallAppBody.schema.parse({})).toEqual({ deleteAllData: false, force: false });
    expect(UninstallAppBody.schema.parse({ force: true })).toEqual({ deleteAllData: false, force: true });
  });

  it('deletes the data only when the request says deleteAllData: true', () => {
    expect(UninstallAppBody.schema.parse({ deleteAllData: true }).deleteAllData).toBe(true);
    expect(UninstallAppBody.schema.parse({ deleteAllData: false }).deleteAllData).toBe(false);
  });

  it('keeps the data for a queued uninstall that carries no deleteAllData', () => {
    const event = { command: 'uninstall', appUrn: 'test-app:store', form: {}, requestId: '6f1d3c3e-4b6a-4a8e-9f0e-2a1b3c4d5e6f' };
    expect(appEventSchema.parse(event)).toMatchObject({ command: 'uninstall', deleteAllData: false });
    expect(appEventSchema.parse({ ...event, deleteAllData: true })).toMatchObject({ command: 'uninstall', deleteAllData: true });
  });
});
