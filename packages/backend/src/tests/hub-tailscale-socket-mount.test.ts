import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import YAML from 'yaml';
import { HOST_TAILSCALE_SOCKETS } from '@/modules/tailscale/tailscale.service';

// The shared test setup mocks `fs`; these assertions are ABOUT the real files on disk.
const { readFileSync } = await vi.importActual<typeof import('node:fs')>('node:fs');

/**
 * Lock-step guard for the Hub container's access to the host Tailscale CLI + socket.
 *
 * `TailscaleService.resolveStrategy()` reaches tailscaled one of two ways: the host binary
 * plus the host socket, or the `hub-tailscale` sidecar. The sidecar sits behind the
 * `private-vpn` profile and needs `TAILSCALE_AUTHKEY`, so on an ordinary Tailscale host it
 * is absent — leaving the host path as the only route. When neither is reachable the Hub
 * reports `notInstalled`, `/inference/pool/identify` answers `nodeFqdn: null`, and Hub Pool
 * pairing cannot complete at all: a peer has no address to dial.
 *
 * The socket must also come through the folder ABOVE tailscaled's own. systemd deletes
 * `/run/tailscale` whenever tailscaled stops and makes a new one when it starts, so a bind of
 * that folder keeps the deleted one and the Hub loses Tailscale until it is recreated
 * (CI-Hub#2659). A recursive bind of `/run` would bring every mount under it along.
 *
 * The folder's own bind stays beside it. Rootless Docker runs its daemon on a copy of `/run`
 * whose entries are links into a mount nested under it, which the non-recursive bind leaves
 * out, so there only the folder bind reaches the socket.
 */
const REPO_ROOT = path.join(__dirname, '../../../..');

const COMPOSE_COPIES = ['docker-compose.prod.yml', 'packages/desktop/src-tauri/resources/docker-compose.prod.yml'];

type LongVolume = { type?: string; source?: string; target?: string; read_only?: boolean; bind?: { recursive?: string } };
type Compose = { services: Record<string, { volumes?: Array<string | LongVolume> }> };

function hubVolumes(relativePath: string): Array<string | LongVolume> {
  const compose = YAML.parse(readFileSync(path.join(REPO_ROOT, relativePath), 'utf-8')) as Compose;
  return compose.services['ci-hub'].volumes ?? [];
}

describe('Hub container Tailscale access (Hub Pool nodeFqdn)', () => {
  it.each(COMPOSE_COPIES)("%s mounts the parent of tailscaled's socket folder, without the mounts under it", (relativePath) => {
    const volumes = hubVolumes(relativePath);
    const socketParent = path.posix.dirname(path.posix.dirname(HOST_TAILSCALE_SOCKETS[1]));
    const mount = volumes.find((volume): volume is LongVolume => typeof volume !== 'string' && volume.target === socketParent);

    expect(mount, `no ${socketParent} mount in ${relativePath}`).toBeDefined();
    expect(mount?.type).toBe('bind');
    expect(mount?.source).toBe('${TAILSCALE_SOCKET_PARENT:-/var/run}');
    expect(mount?.bind?.recursive, `${relativePath} would bring every mount under /run into the Hub`).toBe('disabled');
  });

  it.each(COMPOSE_COPIES)("%s still binds tailscaled's own socket folder, which rootless Docker needs", (relativePath) => {
    const folder = path.posix.dirname(HOST_TAILSCALE_SOCKETS[0]);
    expect(hubVolumes(relativePath)).toContain(`\${TAILSCALE_SOCKET_DIR:-${folder}}:${folder}`);
  });

  it.each(COMPOSE_COPIES)('%s mounts the host tailscale binary', (relativePath) => {
    const content = readFileSync(path.join(REPO_ROOT, relativePath), 'utf-8');
    expect(content).toContain(':/usr/bin/tailscale');
  });
});
