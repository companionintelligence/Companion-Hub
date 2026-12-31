import { PORT_EXPOSE_KIND } from '@ci-hub/common/schemas';
import { describe, expect, it } from 'vitest';

import { planTailnetRegistry, seedTailnetRegistry, tailnetKey, type TailnetCandidate, type TailnetRegistryEntry } from '../tailnet-registry';

const pi: TailnetCandidate = {
  appName: 'pi-web',
  appStoreSlug: 'ci-marketplace',
  localSubdomain: null,
  port: 30141,
  exposureMode: 'tailscale',
};

const notes: TailnetCandidate = {
  appName: 'notes',
  appStoreSlug: '_user',
  localSubdomain: 'notes',
  port: 8091,
  exposureMode: 'tailscale',
  portExpose: true,
};

describe('planTailnetRegistry', () => {
  /*
   * Sent with the port-expose kind, a store app's Portal row read as a hand-exposed port to a
   * reinstalled Hub's restore, which put a forward to its port back in place of the app.
   */
  it('registers a store app on the tailnet with its mode, which app it is and no kind', () => {
    const plan = planTailnetRegistry(new Map(), [pi]);

    expect(plan.changes).toEqual([{ name: 'pi-web', slug: 'pi-web', port: 30141, storeAppUrn: 'pi-web:ci-marketplace', exposureMode: 'tailscale' }]);
    expect(plan.changes[0]).not.toHaveProperty('kind');
  });

  it('registers a port made with Expose a port with the kind and mode it is put back with', () => {
    const plan = planTailnetRegistry(new Map(), [notes]);

    expect(plan.changes).toEqual([{ name: 'notes', slug: 'notes', port: 8091, kind: PORT_EXPOSE_KIND, exposureMode: 'tailscale' }]);
  });

  it('uses the local subdomain as the slug when one is set', () => {
    const plan = planTailnetRegistry(new Map(), [{ ...pi, localSubdomain: 'agegr' }]);

    expect(plan.changes[0]?.slug).toBe('agegr');
  });

  it('leaves out apps that are local, public or have no usable port', () => {
    const plan = planTailnetRegistry(new Map(), [
      { ...pi, appName: 'a', exposureMode: 'local' },
      { ...pi, appName: 'b', exposureMode: 'cloudflare' },
      { ...pi, appName: 'c', port: null },
      { ...pi, appName: 'd', port: 70000 },
      { ...notes, appName: 'e', exposureMode: 'local' },
    ]);

    expect(plan.changes).toEqual([]);
    expect(plan.next.size).toBe(0);
  });

  it('sends nothing when the registry already holds the same entries', () => {
    const first = planTailnetRegistry(new Map(), [pi, notes]);
    const second = planTailnetRegistry(first.next, [pi, notes]);

    expect(second.changes).toEqual([]);
  });

  it('sends an app again when its port changes', () => {
    const first = planTailnetRegistry(new Map(), [pi]);
    const second = planTailnetRegistry(first.next, [{ ...pi, port: 30200 }]);

    expect(second.changes).toEqual([
      { name: 'pi-web', slug: 'pi-web', port: 30200, storeAppUrn: 'pi-web:ci-marketplace', exposureMode: 'tailscale' },
    ]);
  });

  // An entry sent with the wrong kind is sent again as soon as the app reads right, either way round.
  it('sends an app again when its kind changes', () => {
    const withoutKind = planTailnetRegistry(new Map(), [{ ...notes, portExpose: false }]);
    const withKind = planTailnetRegistry(withoutKind.next, [notes]);
    const withoutAgain = planTailnetRegistry(withKind.next, [{ ...notes, portExpose: false }]);

    expect(withKind.changes).toEqual([{ name: 'notes', slug: 'notes', port: 8091, kind: PORT_EXPOSE_KIND, exposureMode: 'tailscale' }]);
    expect(withoutAgain.changes).toEqual([{ name: 'notes', slug: 'notes', port: 8091, storeAppUrn: 'notes:_user', exposureMode: 'tailscale' }]);
  });

  it('removes an app that is no longer installed', () => {
    const lastSent = new Map<string, TailnetRegistryEntry>([
      [tailnetKey(pi), { name: 'pi-web', slug: 'pi-web', port: 30141, exposureMode: 'tailscale' }],
    ]);
    const plan = planTailnetRegistry(lastSent, []);

    expect(plan.changes).toEqual([{ name: 'pi-web', slug: 'pi-web', port: 30141, remove: true }]);
    expect(plan.next.size).toBe(0);
  });

  it('removes an app that is installed but no longer exposed on the tailnet, in the pass before the tunnel sync', () => {
    const first = planTailnetRegistry(new Map(), [pi]);
    const plan = planTailnetRegistry(first.next, [{ ...pi, exposureMode: 'local' }], { removalsOnly: true });

    expect(plan.changes).toEqual([{ name: 'pi-web', slug: 'pi-web', port: 30141, remove: true }]);
  });

  // The tunnel sync before the full pass may have published the app on that row: the removal would take it down.
  it('holds a removal for a slug an app off the Private VPN now uses until the next removals pass', () => {
    const first = planTailnetRegistry(new Map(), [pi]);
    const moved = [{ ...pi, exposureMode: 'cloudflare' }];
    const full = planTailnetRegistry(first.next, moved);

    expect(full.changes).toEqual([]);
    expect(planTailnetRegistry(full.next, moved, { removalsOnly: true }).changes).toEqual([
      { name: 'pi-web', slug: 'pi-web', port: 30141, remove: true },
    ]);
  });

  it('never lists an app whose first install failed or that is being uninstalled', () => {
    const plan = planTailnetRegistry(new Map(), [
      { ...pi, status: 'install_failed' },
      { ...pi, appName: 'notes', status: 'uninstalling' },
    ]);

    expect(plan.changes).toEqual([]);
  });

  it("never sends an entry under the Hub's own slug", () => {
    expect(planTailnetRegistry(new Map(), [{ ...pi, appName: 'hub' }]).changes).toEqual([]);
  });

  it('keys apps by store, so two stores can hold an app with the same name', () => {
    const plan = planTailnetRegistry(new Map(), [pi, { ...pi, appStoreSlug: 'test-apps', port: 8504 }]);

    expect(plan.next.size).toBe(2);
    expect(plan.changes).toHaveLength(2);
  });

  // The registry removes by slug: removing one took the other app's row, and it was never sent again.
  it('sends no removal for a slug another app here on the Private VPN still holds, and sends that app again', () => {
    const other = { ...pi, appStoreSlug: 'test-apps', port: 8504 };
    const first = planTailnetRegistry(new Map(), [pi, other]);

    const removals = planTailnetRegistry(first.next, [pi], { removalsOnly: true });
    expect(removals.changes).toEqual([]);

    expect(planTailnetRegistry(removals.next, [pi]).changes).toEqual([
      { name: 'pi-web', slug: 'pi-web', port: 30141, storeAppUrn: 'pi-web:ci-marketplace', exposureMode: 'tailscale' },
    ]);
  });

  // The registry keys rows by slug: an upsert under the new one left the old row on the Portal.
  it('removes the row under the old slug when the local subdomain changes', () => {
    const first = planTailnetRegistry(new Map(), [pi]);
    const plan = planTailnetRegistry(first.next, [{ ...pi, localSubdomain: 'pi' }]);

    expect(plan.changes).toEqual([
      { name: 'pi-web', slug: 'pi-web', port: 30141, remove: true },
      { name: 'pi-web', slug: 'pi', port: 30141, storeAppUrn: 'pi-web:ci-marketplace', exposureMode: 'tailscale' },
    ]);
  });

  it('sends only the removals when asked, and keeps the rest for the next pass', () => {
    const first = planTailnetRegistry(new Map(), [pi]);
    const other = { ...pi, appName: 'notes', port: 8091 };
    const plan = planTailnetRegistry(first.next, [{ ...pi, localSubdomain: 'pi' }, other], { removalsOnly: true });

    expect(plan.changes).toEqual([{ name: 'pi-web', slug: 'pi-web', port: 30141, remove: true }]);
    expect(plan.next.size).toBe(0);
    expect(planTailnetRegistry(plan.next, [{ ...pi, localSubdomain: 'pi' }, other]).changes).toHaveLength(2);
  });
});

describe('seedTailnetRegistry', () => {
  const row = (name: string, extra: Record<string, unknown> = {}) => ({
    name,
    slug: name,
    port: 30141,
    pinned: true,
    kind: PORT_EXPOSE_KIND,
    exposureMode: 'tailscale',
    ...extra,
  });

  it('keys a row no app here answers to by its slug, so the plan removes it', () => {
    const seeded = seedTailnetRegistry(new Map(), [row('cyberchef', { port: 18850 })], []);

    expect(planTailnetRegistry(seeded, []).changes).toEqual([{ name: 'cyberchef', slug: 'cyberchef', port: 18850, remove: true }]);
  });

  it('keys a row to the Private VPN app that answers to it, and sends only the store app again, to say which app it is', () => {
    const seeded = seedTailnetRegistry(new Map(), [row('PI-WEB', { kind: null }), row('notes', { port: 8091 })], [pi, notes]);

    expect(seeded.has(tailnetKey(pi))).toBe(true);
    expect(seeded.has(tailnetKey(notes))).toBe(true);
    const plan = planTailnetRegistry(seeded, [pi, notes]);
    expect(plan.changes).toEqual([{ name: 'pi-web', slug: 'pi-web', port: 30141, storeAppUrn: 'pi-web:ci-marketplace', exposureMode: 'tailscale' }]);
    expect(planTailnetRegistry(plan.next, [pi, notes]).changes).toEqual([]);
  });

  it('sends an app again when the Portal lists it on another port', () => {
    const seeded = seedTailnetRegistry(new Map(), [row('pi-web', { port: 80, kind: null })], [pi]);

    expect(planTailnetRegistry(seeded, [pi]).changes).toEqual([
      { name: 'pi-web', slug: 'pi-web', port: 30141, storeAppUrn: 'pi-web:ci-marketplace', exposureMode: 'tailscale' },
    ]);
  });

  // Until it is, a reinstalled Hub puts a port forward back in place of the app.
  it('sends a store app an older Hub listed with the port-expose kind again, without it', () => {
    const seeded = seedTailnetRegistry(new Map(), [row('pi-web')], [pi]);

    expect(planTailnetRegistry(seeded, [pi]).changes).toEqual([
      { name: 'pi-web', slug: 'pi-web', port: 30141, storeAppUrn: 'pi-web:ci-marketplace', exposureMode: 'tailscale' },
    ]);
  });

  // The row a store app's entry leaves on the Portal: pinned, on the Private VPN, no kind.
  it("takes a store app's row, which has no kind, and removes it when no app here answers to it", () => {
    const seeded = seedTailnetRegistry(new Map(), [row('cyberchef', { port: 18850, kind: null })], []);

    expect(planTailnetRegistry(seeded, []).changes).toEqual([{ name: 'cyberchef', slug: 'cyberchef', port: 18850, remove: true }]);
  });

  // The app still holds the row's name, so the seed leaves it like any row an app here holds.
  it('leaves the row of an app that left the Private VPN but is still installed', () => {
    const seeded = seedTailnetRegistry(new Map(), [row('pi-web')], [{ ...pi, exposureMode: 'local', localSubdomain: 'other' }]);

    expect(seeded.size).toBe(0);
  });

  it('leaves a row an app here holds some other way: by name, by its store name or by its subdomain', () => {
    const apps: TailnetCandidate[] = [
      { ...pi, appName: 'blog', exposureMode: 'cloudflare' },
      { ...pi, appName: 'wiki', appStoreSlug: 'ci-marketplace', exposureMode: 'local' },
      { ...pi, appName: 'notes', localSubdomain: 'mynotes', exposureMode: 'cloudflare' },
    ];

    const seeded = seedTailnetRegistry(
      new Map(),
      [row('blog'), row('wikipin', { slug: 'wiki-ci-marketplace' }), row('notespin', { slug: 'mynotes' })],
      apps,
    );

    expect(seeded.size).toBe(0);
  });

  it('takes only pinned rows on the Private VPN, of the port-expose kind or none, with a usable port', () => {
    const seeded = seedTailnetRegistry(
      new Map(),
      [
        row('a', { pinned: false }),
        row('b', { pinned: undefined }),
        row('c', { kind: 'another-kind' }),
        row('d', { exposureMode: 'local' }),
        row('e', { exposureMode: 'cloudflare' }),
        row('f', { port: 0 }),
        row('', {}),
      ],
      [],
    );

    expect(seeded.size).toBe(0);
  });

  it("leaves the Hub's own row, which a port named Hub could leave pinned", () => {
    expect(seedTailnetRegistry(new Map(), [row('hub')], []).size).toBe(0);
  });

  it('keeps what it already sent over what the Portal lists', () => {
    const lastSent = new Map<string, TailnetRegistryEntry>([
      [tailnetKey(pi), { name: 'pi-web', slug: 'pi-web', port: 30141, kind: PORT_EXPOSE_KIND, exposureMode: 'tailscale' }],
    ]);

    const seeded = seedTailnetRegistry(lastSent, [row('pi-web', { port: 80 })], []);

    expect([...seeded.entries()]).toEqual([...lastSent.entries()]);
  });
});
