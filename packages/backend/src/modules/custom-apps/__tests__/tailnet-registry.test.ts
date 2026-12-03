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

describe('planTailnetRegistry', () => {
  it('registers a tailnet app with the kind and mode a hand-exposed port carries', () => {
    const plan = planTailnetRegistry(new Map(), [pi]);

    expect(plan.changes).toEqual([{ name: 'pi-web', slug: 'pi-web', port: 30141, kind: PORT_EXPOSE_KIND, exposureMode: 'tailscale' }]);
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
    ]);

    expect(plan.changes).toEqual([]);
    expect(plan.next.size).toBe(0);
  });

  it('sends nothing when the registry already holds the same entries', () => {
    const first = planTailnetRegistry(new Map(), [pi]);
    const second = planTailnetRegistry(first.next, [pi]);

    expect(second.changes).toEqual([]);
  });

  it('sends an app again when its port changes', () => {
    const first = planTailnetRegistry(new Map(), [pi]);
    const second = planTailnetRegistry(first.next, [{ ...pi, port: 30200 }]);

    expect(second.changes).toEqual([{ name: 'pi-web', slug: 'pi-web', port: 30200, kind: PORT_EXPOSE_KIND, exposureMode: 'tailscale' }]);
  });

  it('removes an app that is no longer installed', () => {
    const lastSent = new Map<string, TailnetRegistryEntry>([
      [tailnetKey(pi), { name: 'pi-web', slug: 'pi-web', port: 30141, kind: PORT_EXPOSE_KIND, exposureMode: 'tailscale' }],
    ]);
    const plan = planTailnetRegistry(lastSent, []);

    expect(plan.changes).toEqual([{ name: 'pi-web', slug: 'pi-web', port: 30141, remove: true }]);
    expect(plan.next.size).toBe(0);
  });

  it('removes an app that is installed but no longer exposed on the tailnet', () => {
    const first = planTailnetRegistry(new Map(), [pi]);
    const plan = planTailnetRegistry(first.next, [{ ...pi, exposureMode: 'local' }]);

    expect(plan.changes).toEqual([{ name: 'pi-web', slug: 'pi-web', port: 30141, remove: true }]);
  });

  it('keys apps by store, so two stores can hold an app with the same name', () => {
    const plan = planTailnetRegistry(new Map(), [pi, { ...pi, appStoreSlug: 'test-apps', port: 8504 }]);

    expect(plan.next.size).toBe(2);
    expect(plan.changes).toHaveLength(2);
  });

  // The registry keys rows by slug: an upsert under the new one left the old row on the Portal.
  it('removes the row under the old slug when the local subdomain changes', () => {
    const first = planTailnetRegistry(new Map(), [pi]);
    const plan = planTailnetRegistry(first.next, [{ ...pi, localSubdomain: 'pi' }]);

    expect(plan.changes).toEqual([
      { name: 'pi-web', slug: 'pi-web', port: 30141, remove: true },
      { name: 'pi-web', slug: 'pi', port: 30141, kind: PORT_EXPOSE_KIND, exposureMode: 'tailscale' },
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

  it('keys a row to the Private VPN app that answers to it, so an unchanged app is not sent again', () => {
    const seeded = seedTailnetRegistry(new Map(), [row('PI-WEB')], [pi]);

    expect(seeded.has(tailnetKey(pi))).toBe(true);
    expect(planTailnetRegistry(seeded, [pi]).changes).toEqual([]);
  });

  it('sends an app again when the Portal lists it on another port', () => {
    const seeded = seedTailnetRegistry(new Map(), [row('pi-web', { port: 80 })], [pi]);

    expect(planTailnetRegistry(seeded, [pi]).changes).toEqual([
      { name: 'pi-web', slug: 'pi-web', port: 30141, kind: PORT_EXPOSE_KIND, exposureMode: 'tailscale' },
    ]);
  });

  it('removes the row of an app that left the Private VPN', () => {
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

  it('takes only pinned exposed-port rows on the Private VPN with a usable port', () => {
    const seeded = seedTailnetRegistry(
      new Map(),
      [
        row('a', { pinned: false }),
        row('b', { pinned: undefined }),
        row('c', { kind: null }),
        row('d', { exposureMode: 'local' }),
        row('e', { exposureMode: 'cloudflare' }),
        row('f', { port: 0 }),
        row('', {}),
      ],
      [],
    );

    expect(seeded.size).toBe(0);
  });

  it('keeps what it already sent over what the Portal lists', () => {
    const lastSent = new Map<string, TailnetRegistryEntry>([
      [tailnetKey(pi), { name: 'pi-web', slug: 'pi-web', port: 30141, kind: PORT_EXPOSE_KIND, exposureMode: 'tailscale' }],
    ]);

    const seeded = seedTailnetRegistry(lastSent, [row('pi-web', { port: 80 })], []);

    expect([...seeded.entries()]).toEqual([...lastSent.entries()]);
  });
});
