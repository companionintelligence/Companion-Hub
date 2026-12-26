import type { AppUrn } from '@ci-hub/common/types';
import { describe, expect, it } from 'vitest';
import type { PublicDnsFailure, PublicDnsFailureReason } from '../../cloudflare/cloudflare-client.service';
import { type AskedHostname, portalHostname, type ServedHostnames, settleServedHostnames } from '../served-hostnames';

const DOMAIN = 'example.org';
const at = (label: string, domain = DOMAIN) => `${label}-box-acme.${domain}`;

const PHOTOS = 'photos:ci-marketplace';
const NOTES = 'notes:ci-marketplace';

const app = (hostname: string, appUrn: AppUrn = PHOTOS): AskedHostname => ({ appUrn, appName: String(appUrn.split(':')[0]), hostname });

const refused = (reason: string, over: Partial<PublicDnsFailure> = {}): PublicDnsFailure => ({
  app: 'photos',
  hostname: at('gallery'),
  reason: reason as PublicDnsFailureReason,
  ...over,
});

const settle = (asked: AskedHostname[], failures: PublicDnsFailure[], remembered: ServedHostnames | null) =>
  settleServedHostnames({ asked, answer: { failed: failures.map((failure) => failure.app), failures }, remembered });

describe('settleServedHostnames', () => {
  it('gives an app the address it asked for when the Portal refused nothing', () => {
    expect(settle([app(at('photos'))], [], null)).toEqual({ [PHOTOS]: at('photos') });
    expect(settle([app(at('gallery'))], [], { [PHOTOS]: at('photos') })).toEqual({ [PHOTOS]: at('gallery') });
  });

  it.each(['conflict', 'api_error', 'zone_unreachable', 'write_failed', 'release_pending', 'a_reason_this_hub_does_not_know'])(
    'keeps the address an app has when its new one is refused: %s',
    (reason) => {
      expect(settle([app(at('gallery'))], [refused(reason)], { [PHOTOS]: at('photos') })).toEqual({ [PHOTOS]: at('photos') });

      // The same name on another domain.
      const elsewhere = at('photos', 'example.net');
      expect(settle([app(elsewhere)], [refused(reason, { hostname: elsewhere })], { [PHOTOS]: at('photos') })).toEqual({ [PHOTOS]: at('photos') });
    },
  );

  // The Portal leaves such an app out before it gets to an address, so the answer names none.
  it.each(['invalid_subdomain', 'reserved_subdomain', 'zone_unreachable'])('keeps it for a new name the Portal does not try: %s', (reason) => {
    expect(settle([app(at('gallery'))], [refused(reason, { hostname: undefined })], { [PHOTOS]: at('photos') })).toEqual({ [PHOTOS]: at('photos') });
  });

  it('gives an app none when the Portal left it out without a new name', () => {
    const leftOut = refused('zone_unreachable', { hostname: undefined });

    // It asks for a domain that takes no new names, and the Portal has taken back the address on the old one.
    expect(settle([app(at('photos', 'example.net'))], [leftOut], { [PHOTOS]: at('photos') })).toEqual({});
    // Its organization is suspended, which takes every address down.
    expect(settle([app(at('photos'))], [leftOut], { [PHOTOS]: at('photos') })).toEqual({});
  });

  it('keeps it when an older Portal names the app and gives no reason', () => {
    const answer = { failed: ['photos'], failures: [] };

    expect(settleServedHostnames({ asked: [app(at('gallery'))], answer, remembered: { [PHOTOS]: at('photos') } })).toEqual({
      [PHOTOS]: at('photos'),
    });
    expect(settleServedHostnames({ asked: [app(at('gallery'))], answer, remembered: null })).toEqual({});
  });

  it.each(['subdomain_quota_exceeded', 'duplicate_subdomain'])('gives an app none when the Portal keeps no old address: %s', (reason) => {
    expect(settle([app(at('gallery'))], [refused(reason)], { [PHOTOS]: at('photos') })).toEqual({});
  });

  it.each(['conflict', 'duplicate_subdomain', 'reserved_subdomain', 'release_pending', 'a_reason_this_hub_does_not_know'])(
    'takes the address away when it is the one refused: %s',
    (reason) => {
      expect(settle([app(at('photos'))], [refused(reason, { hostname: at('photos') })], { [PHOTOS]: at('photos') })).toEqual({});
    },
  );

  it.each(['api_error', 'zone_unreachable', 'write_failed'])('does not take it away for a failure that passes: %s', (reason) => {
    const own = { hostname: at('photos') };

    expect(settle([app(at('photos'))], [refused(reason, own)], { [PHOTOS]: at('photos') })).toEqual({ [PHOTOS]: at('photos') });
  });

  it('gives an app published on another domain its address there', () => {
    const elsewhere = refused('zone_unreachable', { servedHostname: at('gallery', 'example.net') });

    expect(settle([app(at('gallery'))], [elsewhere], { [PHOTOS]: at('photos') })).toEqual({ [PHOTOS]: at('gallery', 'example.net') });
    // The Portal can also say so in words only (CI-Portal#841).
    const inWords = refused('zone_unreachable', {
      message: `Full, so it was not published; the app is served at ${at('gallery', 'example.net')} instead`,
    });
    expect(settle([app(at('gallery'))], [inWords], null)).toEqual({ [PHOTOS]: at('gallery', 'example.net') });
    // A custom app without a public name of its own.
    const custom = refused('zone_unreachable', { app: 'tool', hostname: at('tool-_user'), servedHostname: at('tool-_user', 'example.net') });
    expect(settle([app(at('tool-_user'), 'tool:_user')], [custom], null)).toEqual({ 'tool:_user': at('tool-_user', 'example.net') });
  });

  it('takes the address away when the one refused is the one the app has on another domain', () => {
    // The app asks for example.org, which takes no new names. So it is on example.net, until it is refused there too.
    const moved = at('photos', 'example.net');

    expect(settle([app(at('photos'))], [refused('conflict', { hostname: moved })], { [PHOTOS]: moved })).toEqual({});
  });

  describe('before the first answer', () => {
    it.each(['api_error', 'zone_unreachable', 'write_failed'])('takes an app to be where it asked to be when nothing was decided: %s', (reason) => {
      expect(settle([app(at('photos'))], [refused(reason, { hostname: at('photos') })], null)).toEqual({ [PHOTOS]: at('photos') });
    });

    it.each(['conflict', 'duplicate_subdomain', 'reserved_subdomain', 'invalid_subdomain', 'release_pending', 'subdomain_quota_exceeded', 'new'])(
      'gives a refused app none: %s',
      (reason) => {
        expect(settle([app(at('gallery'))], [refused(reason)], null)).toEqual({});
      },
    );

    it('gives an app none that the Portal left out, or refused on another domain than the one it asked for', () => {
      expect(settle([app(at('photos'))], [refused('zone_unreachable', { hostname: undefined })], null)).toEqual({});
      expect(settle([app(at('photos'))], [refused('conflict', { hostname: at('photos', 'example.net') })], null)).toEqual({});
    });
  });

  it('gives an app that had no address none while its name is refused, whatever the reason', () => {
    for (const reason of ['conflict', 'api_error', 'zone_unreachable', 'release_pending']) {
      expect(settle([app(at('gallery'))], [refused(reason)], {})).toEqual({});
    }
  });

  it('forgets the address of an app the sync leaves out', () => {
    expect(settle([app(at('notes'), NOTES)], [], { [PHOTOS]: at('photos') })).toEqual({ [NOTES]: at('notes') });
    expect(settle([], [], { [PHOTOS]: at('photos') })).toEqual({});
  });

  // The Portal gives a name to one app of a Hub only, whatever its domain.
  describe('when apps of this Hub trade names', () => {
    const had = { [PHOTOS]: at('photos'), [NOTES]: at('notes') };

    it.each([DOMAIN, 'example.net'])('does not leave a refused app at an address whose name another app asks for: on %s', (domain) => {
      const asked = [app(at('gallery')), app(at('photos', domain), NOTES)];

      expect(settle(asked, [refused('conflict')], had)).toEqual({ [NOTES]: at('photos', domain) });
      // The Hub knows no address for either when Notes is refused as well.
      const both = [refused('conflict'), refused('conflict', { app: 'notes', hostname: at('photos', domain) })];
      expect(settle(asked, both, had)).toEqual({});
    });

    it.each([DOMAIN, 'example.net'])('does not leave a refused app at its address when it asks for the name another app had: on %s', (domain) => {
      const asked = [app(at('notes', domain)), app(at('diary'), NOTES)];

      expect(settle(asked, [refused('conflict', { hostname: at('notes', domain) })], had)).toEqual({ [NOTES]: at('diary') });
    });

    it('gives each its new address when both are accepted', () => {
      expect(settle([app(at('notes')), app(at('photos'), NOTES)], [], had)).toEqual({ [PHOTOS]: at('notes'), [NOTES]: at('photos') });
    });
  });

  describe('two apps that share a name', () => {
    const store: AppUrn = 'photos:ci-marketplace';
    const custom: AppUrn = 'photos:_user';
    const had = { [store]: at('photos'), [custom]: at('album') };

    it('tells them apart by the refused address', () => {
      const asked = [app(at('gallery'), store), app(at('pictures'), custom)];

      expect(settle(asked, [refused('conflict')], had)).toEqual({ [store]: at('photos'), [custom]: at('pictures') });
      expect(settle(asked, [refused('conflict', { hostname: at('pictures') })], had)).toEqual({ [store]: at('gallery'), [custom]: at('album') });
      // Refused on the default domain, for an app that asked for another one.
      const onDefault = refused('conflict', { hostname: at('pictures', 'example.net') });
      expect(settle(asked, [onDefault], had)).toEqual({ [store]: at('gallery'), [custom]: at('album') });
    });

    it('tells them apart by the domain when the names are the same as well', () => {
      const asked = [app(at('gallery'), store), app(at('gallery', 'example.net'), custom)];

      expect(settle(asked, [refused('duplicate_subdomain', { hostname: at('gallery', 'example.net') })], had)).toEqual({
        [store]: at('gallery'),
      });
    });

    it('knows that both are refused when the answer has an entry for each', () => {
      const leftOut = refused('zone_unreachable', { hostname: undefined });

      // Both have a new name, so both are still at the old address.
      expect(settle([app(at('gallery'), store), app(at('pictures'), custom)], [leftOut, leftOut], had)).toEqual(had);
      // Neither has. Their organization is suspended.
      expect(settle([app(at('photos'), store), app(at('album'), custom)], [leftOut, leftOut], had)).toEqual({});
    });

    it('gives a renamed one no address when the answer does not say which is meant', () => {
      const asked = [app(at('photos'), store), app(at('pictures'), custom)];

      // Pictures was accepted, or Album is still there.
      expect(settle(asked, [refused('invalid_subdomain', { hostname: undefined })], had)).toEqual({ [store]: at('photos') });
      // One of two refusals arrived without its details.
      const answer = { failed: ['photos', 'photos'], failures: [refused('api_error', { hostname: at('photos') })] };
      expect(settleServedHostnames({ asked, answer, remembered: had })).toEqual({ [store]: at('photos') });
    });
  });

  it('reads an address whatever its case, and an entry whose address is not text', () => {
    const own = { hostname: `${at('photos').toUpperCase()}.` };
    expect(settle([app(at('photos'))], [refused('conflict', own)], { [PHOTOS]: at('photos') })).toEqual({});

    const garbled = { hostname: 7 as unknown as string };
    expect(settle([app(at('gallery'))], [refused('conflict', garbled)], { [PHOTOS]: at('photos') })).toEqual({ [PHOTOS]: at('photos') });
  });
});

describe('portalHostname', () => {
  const pairing = { hubSubdomain: 'hub-box-acme', orgSlug: 'acme', publicDomainRoot: 'Example.org' };

  it.each([
    ['photos', 'photos'],
    ['photos-ci-marketplace', 'photos-ci-marketplace'],
    // The Portal keeps an underscore inside a name, and none at its ends.
    ['tool-_user', 'tool-_user'],
    ['my_tool', 'my_tool'],
    ['_tool_', 'tool'],
    ['My Tool--2', 'my-tool-2'],
    ['docs.red', 'docs'],
    // Nothing of it can be used, which the Portal refuses.
    ['!!!', ''],
  ])('spells %s as the Portal does', (subdomain, label) => {
    expect(portalHostname({ ...pairing, subdomain })).toBe(at(label));
  });

  it.each([
    ['hub-acme-acme', 'photos-acme-acme'],
    ['hub-my-box-Acme', 'photos-my-box-acme'],
    // Paired before the Hub stored its own name.
    [null, 'photos-acme'],
  ])('ends like the name of the Hub: %s', (hubSubdomain, name) => {
    expect(portalHostname({ ...pairing, hubSubdomain, subdomain: 'photos' })).toBe(`${name}.${DOMAIN}`);
  });
});
