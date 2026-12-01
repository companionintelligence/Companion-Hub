import { PORT_EXPOSE_KIND } from '@ci-hub/common/schemas';
import { describe, expect, it } from 'vitest';

import { planTailnetRegistry, tailnetKey, type TailnetCandidate, type TailnetRegistryEntry } from '../tailnet-registry';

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

    expect(plan.changes).toEqual([
      { name: 'pi-web', slug: 'pi-web', port: 30141, kind: PORT_EXPOSE_KIND, exposureMode: 'tailscale' },
    ]);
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

    expect(second.changes).toEqual([
      { name: 'pi-web', slug: 'pi-web', port: 30200, kind: PORT_EXPOSE_KIND, exposureMode: 'tailscale' },
    ]);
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
});
