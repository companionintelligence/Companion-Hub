import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { isIPv4 } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type Dockerode from 'dockerode';
import { Document, isSeq, parse } from 'yaml';
import { CLOUDFLARED_CONTAINER_NAME, HUB_ORIGIN_NETWORK_NAME } from '@/modules/network/network-constants';

const ORIGIN = HUB_ORIGIN_NETWORK_NAME;
const ALIAS = 'host.docker.internal';
// Let Compose resolve each override from the same env file as the main stack.
const originSetting = (key: string, fallback: string) => `\${HUB_ORIGIN_${key}:-${fallback}}`;

// An image-only update leaves the installed stack file in the owner's hands.
// Merge just the connector and its bridge into the --no-deps up command.
// Keep the cloudflared token mount, edge network and application routes intact.
export const legacyOriginOverlay = {
  services: {
    cloudflared: {
      networks: { ci_hub_origin: { ipv4_address: originSetting('CLOUDFLARED_IP', '10.128.0.19') } },
      extra_hosts: { [ALIAS]: originSetting('HUB_IP', '10.128.0.18') },
    },
  },
  networks: {
    ci_hub_origin: {
      name: ORIGIN,
      driver: 'bridge',
      internal: true,
      ipam: { config: [{ subnet: originSetting('SUBNET', '10.128.0.16/29'), ip_range: originSetting('IP_RANGE', '10.128.0.16/31') }] },
    },
  },
};

function originAddress(connector: Dockerode.ContainerInspectInfo): string | undefined {
  const entry = connector.HostConfig.ExtraHosts?.find((host: string) => host.startsWith(`${ALIAS}:`));
  return entry?.slice(ALIAS.length + 1);
}

/** A source checkout or a custom connector belongs to its operator. Only migrate the shipped gateway mapping. */
export function originMode(compose: ReturnType<typeof parse>): 'legacy' | 'private' | 'custom' {
  const service = compose?.services?.cloudflared;
  if (service?.networks?.ci_hub_origin && compose?.networks?.ci_hub_origin?.internal === true) return 'private';
  const hosts = service?.extra_hosts;
  return Array.isArray(hosts) && hosts.includes(`${ALIAS}:host-gateway`) ? 'legacy' : 'custom';
}

// Compose merges extra_hosts by value, so simply appending the address can
// leave two answers and send traffic to the old host gateway intermittently.
export function legacyOriginYaml(hosts: string[]): string {
  const doc = new Document(legacyOriginOverlay);
  const addresses = doc.createNode([
    ...hosts.filter((host) => !host.startsWith(`${ALIAS}:`) && !host.startsWith(`${ALIAS}=`)),
    `${ALIAS}:${legacyOriginOverlay.services.cloudflared.extra_hosts[ALIAS]}`,
  ]);
  if (!isSeq(addresses)) throw new Error('Expected a list of connector hosts');
  addresses.tag = '!override';
  doc.setIn(['services', 'cloudflared', 'extra_hosts'], addresses);
  return doc.toString();
}

async function withOverlay(hosts: string[], start: (overlay?: string) => Promise<void>) {
  const directory = await mkdtemp(join(tmpdir(), 'hub-origin-'));
  try {
    const file = join(directory, 'origin.yml');
    await writeFile(file, legacyOriginYaml(hosts), { mode: 0o600 });
    await start(file);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

/**
 * A registered Hub can have a new image and an old Compose file, or a new
 * file and an old connector. Also repair a replaced Hub that lost only its
 * runtime attachment. Never restart the connector just for a Compose hash.
 */
export async function ensureTunnelOrigin(
  docker: Dockerode,
  hubName: string,
  composeFile: string,
  running: boolean,
  start: (overlay?: string) => Promise<void>,
): Promise<void> {
  const compose = parse(await readFile(composeFile, 'utf8'));
  const mode = originMode(compose);
  if (mode === 'custom') {
    if (!running) await start();
    return;
  }
  const connector = docker.getContainer(CLOUDFLARED_CONTAINER_NAME);
  const hub = await docker.getContainer(hubName).inspect();
  const existing = running ? await connector.inspect() : undefined;
  const attached = existing?.NetworkSettings.Networks[ORIGIN];
  const current = hub.NetworkSettings.Networks[ORIGIN];
  // Leave an operator's working override alone on old stacks (e.g. rootless host routing).
  if (mode === 'legacy' && existing && !attached && originAddress(existing) !== 'host-gateway') return;
  let active = existing;
  if (!attached || !existing || !isIPv4(originAddress(existing) ?? '') || (current && current.IPAddress !== originAddress(existing))) {
    if (mode === 'legacy') await withOverlay(compose.services.cloudflared.extra_hosts, start);
    else await start();
    active = await connector.inspect();
  }
  const address = active && originAddress(active);
  const link = active?.NetworkSettings.Networks[ORIGIN];
  if (!link?.NetworkID || !address || !isIPv4(address)) throw new Error('The tunnel is missing its private Hub origin');
  if (current?.NetworkID === link.NetworkID && current.IPAddress === address) return;
  if (current) throw new Error('The Hub and its connector disagree on the private origin. Refresh the Hub stack.');
  const network = docker.getNetwork(link.NetworkID);
  const info = await network.inspect();
  if (info.Name !== ORIGIN || !info.Internal || info.Driver !== 'bridge' || info.Labels?.['com.docker.compose.network'] !== 'ci_hub_origin') {
    throw new Error('Refusing to attach the Hub to an unknown tunnel network');
  }
  await network.connect({ Container: hub.Id, EndpointConfig: { IPAMConfig: { IPv4Address: address } } });
}
