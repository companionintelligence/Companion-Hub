/** biome-ignore-all lint/suspicious/noTemplateCurlyInString: intended */
import { hubNetworkName } from '@/common/constants';
import { createAppUrn } from '@/common/helpers/app-helpers';
import { CI_MARKETPLACE_STORE_SLUG } from '@/core/portal/portal.constants';
import type { ServiceInput } from '@ci-hub/common/schemas';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import yaml from 'yaml';
import { NestedBindMountsError } from '../../bind-mount-guard';
import { DockerComposeBuilder, volumePathsBeforeMoves } from '../compose.builder';
import { ServiceBuilder } from '../service.builder';
import { namesCertificateResolver } from '../traefik-labels.builder';

const urn = createAppUrn('nginx', 'store-id');
const subnet = '10.128.1.0/24';

describe('DockerComposeBuilder', () => {
  let composeBuilder: DockerComposeBuilder;
  let serviceBuilder: ServiceBuilder;

  beforeEach(() => {
    composeBuilder = new DockerComposeBuilder('ci.computer', 'ci.lan');
    serviceBuilder = new ServiceBuilder();
  });

  it('should build a docker-compose file', async () => {
    const serviceName = 'service';
    const service: ServiceInput = {
      name: serviceName,
      image: 'image',
      internalPort: 80,
    };

    const compose = await composeBuilder.getDockerCompose([service], {}, urn, subnet);
    expect(compose).toMatchSnapshot();
  });

  it('writes the certificate resolver a running app has again, and tells such a compose file from one without it', async () => {
    const service: ServiceInput = { name: 'nginx', image: 'nginx', internalPort: 80, isMain: true };
    const form = { exposureMode: 'cloudflare' as const, enableAuth: true };
    const build = (keepCertificateResolver: boolean) =>
      new DockerComposeBuilder('ci.computer', 'ci.lan', true, { keepCertificateResolver }).getDockerCompose(
        [service],
        form,
        urn,
        subnet,
        'ci.computer',
        'ci.lan',
        undefined,
        'nginx-hub.ci.lan',
      );

    const kept = await build(true);
    const current = await build(false);

    expect(yaml.parse(kept).services.nginx.labels).toMatchObject({
      'traefik.http.routers.nginx-store-id.tls.certresolver': 'myresolver',
      'traefik.http.routers.nginx-store-id-sw-reset.tls.certresolver': 'myresolver',
    });
    expect(namesCertificateResolver(kept, 'nginx-store-id')).toBe(true);
    expect(namesCertificateResolver(current, 'nginx-store-id')).toBe(false);
    expect(namesCertificateResolver(null, 'nginx-store-id')).toBe(false);
  });

  it('labels the app network as Hub-managed and leaves the shared Hub networks unlabelled', async () => {
    // The Hub's boot-time `docker network prune` is filtered on this label. Without it the
    // prune reclaims every idle network on the host, including other compose stacks'.
    const compose = await composeBuilder.getDockerCompose([{ name: 'service', image: 'image' }], {}, urn, subnet);
    const parsed = yaml.parse(compose);

    expect(parsed.networks['nginx_store-id_network'].labels).toMatchObject({
      'ci-hub.managed': true,
      'ci-hub.appurn': urn,
    });
    for (const [name, network] of Object.entries<{ external?: boolean; labels?: unknown }>(parsed.networks)) {
      if (name === 'nginx_store-id_network') continue;
      expect(network.external).toBe(true);
      expect(network.labels).toBeUndefined();
    }
  });

  // Every app's main container used to join the shared Hub networks too, where any other app could reach
  // it without the Hub login and claim a name other containers looked up.
  it.each([
    ['current', { HUB_CONTAINER_NAME: 'ci-hub' }],
    ['image-only update', { HUB_CONTAINER_NAME: undefined, RABBITMQ_HOST: 'ci-os-hub-queue' }],
  ] as const)('puts every service on the app’s own network and no shared Hub network (%s topology)', async (_topology, env) => {
    const previous = { HUB_CONTAINER_NAME: process.env.HUB_CONTAINER_NAME, RABBITMQ_HOST: process.env.RABBITMQ_HOST };
    for (const [key, value] of Object.entries(env)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    try {
      const compose = await composeBuilder.getDockerCompose(
        [
          { name: 'service', image: 'image', isMain: true },
          { name: 'sidecar', image: 'image', addToMainNetwork: true },
        ],
        {},
        urn,
        subnet,
      );
      const parsed = yaml.parse(compose);

      expect(Object.keys(parsed.services.service.networks)).toEqual(['nginx_store-id_network']);
      expect(Object.keys(parsed.services.sidecar.networks)).toEqual(['nginx_store-id_network']);
      expect(Object.keys(parsed.networks)).toEqual(['nginx_store-id_network']);
    } finally {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  it('should correctly format deploy resources', async () => {
    const service: ServiceInput = {
      name: 'service',
      image: 'image',
      internalPort: 80,
      deploy: {
        resources: {
          limits: { cpus: '0.50', memory: '50M', pids: 1 },
          reservations: { cpus: '0.25', memory: '20M', devices: [{ capabilities: ['gpu'], driver: 'nvidia', count: 'all' }] },
        },
      },
    };

    const compose = await composeBuilder.getDockerCompose([service], {}, urn, subnet);
    expect(compose).toMatchSnapshot();
  });

  it('should correctly format devices', async () => {
    const service: ServiceInput = {
      name: 'service',
      image: 'image',
      internalPort: 80,
      // Devices any store app may use. `/dev/sda` used to be here, and the sandbox now
      // refuses it for an app with no grant — this test is about FORMATTING, so
      // the security case has its own vectors in `dynamic-compose.test.ts`.
      devices: ['/dev/dri:/dev/dri', '/dev/kfd:/dev/xvda:rwm'],
    };

    const compose = await composeBuilder.getDockerCompose([service], {}, urn, subnet);
    expect(compose).toMatchSnapshot();
  });

  describe('app security sandbox', () => {
    // The Hub, Traefik and the VPN sidecar join every app network, where a service name is a DNS alias:
    // an app service called `ci-hub` could answer the sidecar's lookup of the Hub, login and all.
    it.each(['ci-hub', 'ci-os-hub', 'hub-tailscale', 'ci-hub-db', 'ci-hub-queue', 'ci-hub-vllm', 'CI-Hub'])(
      'refuses a service named %s',
      async (name) => {
        const service: ServiceInput = { name, image: 'image', internalPort: 80 };
        await expect(composeBuilder.getDockerCompose([service], {}, urn, subnet)).rejects.toThrow(/reserved for the Hub's own containers/);
      },
    );

    // Docker answers to a container's hostname as it does to its service name.
    it.each(['ci-hub', 'CI-Hub', 'ci-hub-queue', 'ci-hub-vllm', '${HUB_NAME}', '$HUB_NAME', '${APP_ID:-ci-hub}'])(
      'refuses the hostname %s',
      async (hostname) => {
        const service: ServiceInput = { name: 'web', image: 'image', internalPort: 80, hostname };
        await expect(composeBuilder.getDockerCompose([service], {}, urn, subnet)).rejects.toThrow(/reserved for the Hub's own containers/);
      },
    );

    it('refuses ${APP_ID} as the hostname of an app whose id is one of the Hub’s names', async () => {
      const service: ServiceInput = { name: 'web', image: 'image', internalPort: 80, hostname: '${APP_ID}' };
      await expect(composeBuilder.getDockerCompose([service], {}, createAppUrn('ci', 'hub-db'), subnet)).rejects.toThrow(/reserved/);
      await expect(composeBuilder.getDockerCompose([service], {}, urn, subnet)).resolves.toBeDefined();
    });

    it('accepts an ordinary hostname', async () => {
      const service: ServiceInput = { name: 'web', image: 'image', internalPort: 80, hostname: 'rabbitmq' };
      await expect(composeBuilder.getDockerCompose([service], {}, urn, subnet)).resolves.toContain('hostname: rabbitmq');
    });

    it('accepts a service named like a store app of its own (traefik, cloudflared)', async () => {
      for (const name of ['traefik', 'cloudflared']) {
        const service: ServiceInput = { name, image: 'image', internalPort: 80 };
        await expect(composeBuilder.getDockerCompose([service], {}, urn, subnet)).resolves.toBeDefined();
      }
    });

    it('rejects a privileged service from a non-allowlisted app', async () => {
      const service: ServiceInput = { name: 'svc', image: 'image', internalPort: 80, privileged: true };
      // `urn` is the nginx app (not in TRUSTED_APP_SECURITY_ALLOWLIST)
      await expect(composeBuilder.getDockerCompose([service], {}, urn, subnet)).rejects.toThrow(/host-privileged access/);
    });

    it('rejects a docker.sock host mount from a non-allowlisted app', async () => {
      const service: ServiceInput = {
        name: 'svc',
        image: 'image',
        internalPort: 80,
        volumes: [{ hostPath: '/var/run/docker.sock', containerPath: '/var/run/docker.sock' }],
      };
      await expect(composeBuilder.getDockerCompose([service], {}, urn, subnet)).rejects.toThrow(/host-privileged access/);
    });

    it('refuses a folder inside another the app can write to, across services', async () => {
      const services: ServiceInput[] = [
        { name: 'web', image: 'image', internalPort: 80, isMain: true, volumes: [{ hostPath: '${APP_DATA_DIR}/data', containerPath: '/data' }] },
        { name: 'db', image: 'image', volumes: [{ hostPath: '${APP_DATA_DIR}/data/db', containerPath: '/var/lib/db' }] },
      ];
      await expect(composeBuilder.getDockerCompose(services, {}, urn, subnet)).rejects.toThrow(
        /mounts a folder inside another folder it can write to: "\$\{APP_DATA_DIR\}\/data\/db" \(db\) is inside "\$\{APP_DATA_DIR\}\/data", which web can write to/,
      );
    });

    it('refuses nested folders with an error of its own, so the reason reaches the app page', async () => {
      const services: ServiceInput[] = [
        {
          name: 'app',
          image: 'image',
          internalPort: 80,
          isMain: true,
          volumes: [
            { hostPath: '${APP_DATA_DIR}/data', containerPath: '/data' },
            { hostPath: '${APP_DATA_DIR}/data/linuxbrew', containerPath: '/home/linuxbrew' },
          ],
        },
      ];
      await expect(composeBuilder.getDockerCompose(services, {}, urn, subnet)).rejects.toBeInstanceOf(NestedBindMountsError);
    });

    it('builds nested folders when the compose only takes the installed version down', async () => {
      // An app installed from a listing that nested its folders: Stop and an update write its compose
      // to run `down`. Every start checks the mounts again (DockerService.assertBindMountsSafe).
      const services: ServiceInput[] = [
        {
          name: 'app',
          image: 'image',
          internalPort: 80,
          isMain: true,
          volumes: [
            { hostPath: '${APP_DATA_DIR}/data', containerPath: '/data' },
            { hostPath: '${APP_DATA_DIR}/data/linuxbrew', containerPath: '/home/linuxbrew' },
          ],
        },
      ];
      const teardown = new DockerComposeBuilder('ci.computer', 'ci.lan', true, { refuseNestedBindMounts: false });
      const built = yaml.parse(await teardown.getDockerCompose(services, {}, urn, subnet));
      expect(built.services.app.volumes).toEqual(
        expect.arrayContaining([expect.stringContaining('/data/linuxbrew:/home/linuxbrew'), expect.stringContaining('/data:/data')]),
      );
    });

    it('builds folders side by side, and one inside a folder mounted read-only', async () => {
      const services: ServiceInput[] = [
        {
          name: 'web',
          image: 'image',
          internalPort: 80,
          isMain: true,
          volumes: [
            { hostPath: '${APP_DATA_DIR}/data/app', containerPath: '/data' },
            { hostPath: '${APP_DATA_DIR}/data/config', containerPath: '/config', readOnly: true },
          ],
        },
        { name: 'db', image: 'image', volumes: [{ hostPath: '${APP_DATA_DIR}/data/db', containerPath: '/var/lib/db' }] },
        {
          name: 'nats',
          image: 'image',
          volumes: [{ hostPath: '${APP_DATA_DIR}/data/config/nats.conf', containerPath: '/nats.conf', readOnly: true }],
        },
      ];
      await expect(composeBuilder.getDockerCompose(services, {}, urn, subnet)).resolves.toBeDefined();
    });

    it('rejects host network mode from a non-allowlisted app', async () => {
      const service: ServiceInput = { name: 'svc', image: 'image', internalPort: 80, networkMode: 'host' };
      await expect(composeBuilder.getDockerCompose([service], {}, urn, subnet)).rejects.toThrow(/host-privileged access/);
    });

    it.each<[string, string, ServiceInput, string]>([
      ['privileged', 'steam-headless', { name: 'steam', image: 'image', internalPort: 8083, privileged: true }, 'privileged: true'],
      [
        'the host network',
        'home-assistant',
        { name: 'homeassistant', image: 'image', internalPort: 8123, networkMode: 'host' },
        'network_mode: host',
      ],
    ])('refuses an allowlisted NAME from a store that is not the official one (%s)', async (_grant, appName, service, rendered) => {
      /*
       * ⚠ THE GRANT USED TO BE KEYED ON THE BARE APP NAME. So any user-added
       * store — and `_user`, the custom-app path — could claim `privileged:
       * true`, the host network or a `/var/run/docker.sock` bind simply by
       * naming its app `steam-headless`, `home-assistant` or `netdata`. The
       * allowlist is an audited set of holes in the sandbox for specific,
       * reviewed first-party apps; a name is not evidence that this is one of them.
       *
       * `CI_MARKETPLACE_STORE_SLUG` is the same provenance signal
       * `isOfficialStoreApp` rests on: the store segment is recorded by the Hub
       * at install time and cannot be claimed by a manifest.
       *
       * The official listing must be allowed the very same service, or the
       * refusal proves nothing about the store. This test once claimed
       * `privileged` for `home-assistant`, and it kept passing after the
       * allowlist took that grant away, with no store check left to test.
       */
      const official = createAppUrn(appName, CI_MARKETPLACE_STORE_SLUG);
      await expect(composeBuilder.getDockerCompose([service], {}, official, subnet)).resolves.toContain(rendered);

      const impostor = createAppUrn(appName, 'some-user-added-store');
      await expect(composeBuilder.getDockerCompose([service], {}, impostor, subnet)).rejects.toThrow(/host-privileged access/);
    });

    it('refuses an allowlisted name installed as a custom app', async () => {
      const custom = createAppUrn('netdata', '_user');
      const service: ServiceInput = {
        name: 'netdata',
        image: 'image',
        internalPort: 19999,
        volumes: [{ hostPath: '/var/run/docker.sock', containerPath: '/var/run/docker.sock' }],
      };

      await expect(composeBuilder.getDockerCompose([service], {}, custom, subnet)).rejects.toThrow(/host-privileged access/);
    });

    it('allows a privileged service from an allowlisted app (steam-headless)', async () => {
      const steamUrn = createAppUrn('steam-headless', CI_MARKETPLACE_STORE_SLUG);
      const service: ServiceInput = { name: 'steam', image: 'image', internalPort: 8083, privileged: true };
      await expect(composeBuilder.getDockerCompose([service], {}, steamUrn, subnet)).resolves.toContain('privileged: true');
    });

    it('allows home-assistant the host network it is granted, and no longer privileged', async () => {
      const haUrn = createAppUrn('home-assistant', CI_MARKETPLACE_STORE_SLUG);
      const service: ServiceInput = { name: 'homeassistant', image: 'image', internalPort: 8123, networkMode: 'host' };
      await expect(composeBuilder.getDockerCompose([service], {}, haUrn, subnet)).resolves.toContain('network_mode: host');
      await expect(composeBuilder.getDockerCompose([{ ...service, privileged: true }], {}, haUrn, subnet)).rejects.toThrow(/host-privileged access/);
    });

    it('allows granted host-path binds from an allowlisted app (netdata) but not ungranted ones', async () => {
      const netdataUrn = createAppUrn('netdata', CI_MARKETPLACE_STORE_SLUG);
      const granted: ServiceInput = {
        name: 'netdata',
        image: 'image',
        internalPort: 19999,
        volumes: [{ hostPath: '/proc', containerPath: '/host/proc', readOnly: true }],
      };
      await expect(composeBuilder.getDockerCompose([granted], {}, netdataUrn, subnet)).resolves.toContain('services:');

      // A path netdata is NOT granted (e.g. /etc) must still be rejected.
      const ungranted: ServiceInput = {
        name: 'netdata',
        image: 'image',
        internalPort: 19999,
        volumes: [{ hostPath: '/etc/shadow', containerPath: '/host/etc/shadow' }],
      };
      await expect(composeBuilder.getDockerCompose([ungranted], {}, netdataUrn, subnet)).rejects.toThrow(/host-privileged access/);
    });

    it('allows a docker.sock host mount for coder', async () => {
      const coderUrn = createAppUrn('coder', CI_MARKETPLACE_STORE_SLUG);
      const service: ServiceInput = {
        name: 'coder',
        image: 'image',
        internalPort: 7080,
        volumes: [{ hostPath: '/var/run/docker.sock', containerPath: '/var/run/docker.sock' }],
      };
      await expect(composeBuilder.getDockerCompose([service], {}, coderUrn, subnet)).resolves.toContain('services:');
    });

    it('allows a privileged sidecar service for duix-avatar', async () => {
      const duixUrn = createAppUrn('duix-avatar', CI_MARKETPLACE_STORE_SLUG);
      const main: ServiceInput = { name: 'duix-avatar', image: 'image', internalPort: 8383 };
      const sidecar: ServiceInput = { name: 'video-synthesis', image: 'image', internalPort: 8384, privileged: true };
      await expect(composeBuilder.getDockerCompose([main, sidecar], {}, duixUrn, subnet)).resolves.toContain('privileged: true');
    });

    it('allows granted host-path binds from an allowlisted app (falco) but not the rest of /sys', async () => {
      const falcoUrn = createAppUrn('falco', CI_MARKETPLACE_STORE_SLUG);
      const granted: ServiceInput = {
        name: 'falco',
        image: 'image',
        internalPort: 8765,
        volumes: [
          { hostPath: '/var/run/docker.sock', containerPath: '/var/run/docker.sock' },
          { hostPath: '/sys/kernel/tracing', containerPath: '/sys/kernel/tracing' },
        ],
      };
      await expect(composeBuilder.getDockerCompose([granted], {}, falcoUrn, subnet)).resolves.toContain('services:');

      const ungranted: ServiceInput = {
        name: 'falco',
        image: 'image',
        internalPort: 8765,
        volumes: [{ hostPath: '/sys/module', containerPath: '/host/sys/module' }],
      };
      await expect(composeBuilder.getDockerCompose([ungranted], {}, falcoUrn, subnet)).rejects.toThrow(/host-privileged access/);
    });

    it('allows NET_ADMIN and /dev/net/tun for the VPN apps (transmission-vpn, wg-easy) but not SYS_MODULE', async () => {
      const transmissionUrn = createAppUrn('transmission-vpn', CI_MARKETPLACE_STORE_SLUG);
      const transmission: ServiceInput = {
        name: 'transmission-vpn',
        image: 'image',
        internalPort: 9091,
        capAdd: ['NET_ADMIN'],
        devices: ['/dev/net/tun'],
      };
      await expect(composeBuilder.getDockerCompose([transmission], {}, transmissionUrn, subnet)).resolves.toContain('- NET_ADMIN');

      const wgEasyUrn = createAppUrn('wg-easy', CI_MARKETPLACE_STORE_SLUG);
      const wgEasy: ServiceInput = { name: 'wg-easy', image: 'image', internalPort: 51821, capAdd: ['NET_ADMIN'] };
      await expect(composeBuilder.getDockerCompose([wgEasy], {}, wgEasyUrn, subnet)).resolves.toContain('- NET_ADMIN');

      // Upstream's wg-easy compose also lists SYS_MODULE (kernel module loading); the grant stops at NET_ADMIN.
      const withSysModule: ServiceInput = { ...wgEasy, capAdd: ['NET_ADMIN', 'SYS_MODULE'] };
      await expect(composeBuilder.getDockerCompose([withSysModule], {}, wgEasyUrn, subnet)).rejects.toThrow(/host-privileged access/);

      // And NET_ADMIN is still a grant: the same manifest from a non-allowlisted app is refused.
      await expect(composeBuilder.getDockerCompose([wgEasy], {}, urn, subnet)).rejects.toThrow(/host-privileged access/);
    });

    it('allows a privileged sandbox service for refly', async () => {
      const reflyUrn = createAppUrn('refly', CI_MARKETPLACE_STORE_SLUG);
      const main: ServiceInput = { name: 'refly', image: 'image', internalPort: 5700 };
      const sandbox: ServiceInput = { name: 'refly-sandbox', image: 'image', internalPort: 5701, privileged: true };
      await expect(composeBuilder.getDockerCompose([main, sandbox], {}, reflyUrn, subnet)).resolves.toContain('privileged: true');
    });

    it('allows the benign /etc/localtime and /etc/timezone binds for any app', async () => {
      const service: ServiceInput = {
        name: 'svc',
        image: 'image',
        internalPort: 80,
        volumes: [
          { hostPath: '/etc/localtime', containerPath: '/etc/localtime', readOnly: true },
          { hostPath: '/etc/timezone', containerPath: '/etc/timezone', readOnly: true },
        ],
      };
      await expect(composeBuilder.getDockerCompose([service], {}, urn, subnet)).resolves.toContain('services:');
    });

    // Compose's short syntax decides bind-vs-volume from the source's shape, so a path in the
    // volumeName slot renders as a host bind. The schema's charset rule only warns at this sink,
    // which would leave the volumeName field as an unchecked route to any host path.
    it('rejects a path-shaped volumeName, which compose would render as a host bind', async () => {
      const service: ServiceInput = {
        name: 'svc',
        image: 'image',
        volumes: [{ volumeName: '/var/run/docker.sock', containerPath: '/var/run/docker.sock' } as never],
      };
      await expect(composeBuilder.getDockerCompose([service], {}, urn, subnet)).rejects.toThrow('CUSTOM_APP_ERROR_VOLUME_NAME_INVALID');
    });

    it('rejects a relative volumeName, which compose also treats as a bind source', async () => {
      const service: ServiceInput = {
        name: 'svc',
        image: 'image',
        volumes: [{ volumeName: './host-dir', containerPath: '/data' } as never],
      };
      await expect(composeBuilder.getDockerCompose([service], {}, urn, subnet)).rejects.toThrow('CUSTOM_APP_ERROR_VOLUME_NAME_INVALID');
    });

    // `network_mode: <name>` joins that network. The edge network holds the two hops Traefik trusts
    // to vouch for a client's address, so an app there could choose the address it appears as.
    it('refuses a network mode that names a Hub network, even for an app with the host-network grant', async () => {
      const homeAssistantUrn = createAppUrn('home-assistant', CI_MARKETPLACE_STORE_SLUG);
      for (const [appUrn, networkMode] of [
        [urn, 'ci-hub_edge'],
        [urn, 'ci-hub_internal'],
        [homeAssistantUrn, 'ci-hub_edge'],
      ] as const) {
        const service: ServiceInput = { name: 'svc', image: 'image', internalPort: 80, networkMode };
        const refusal = composeBuilder.getDockerCompose([service], {}, appUrn, subnet);
        await expect(refusal).rejects.toThrow('CUSTOM_APP_ERROR_NETWORK_MODE_NOT_ALLOWED');
        // Not grantable, so the operator is not sent to the allowlist.
        await expect(refusal).rejects.not.toThrow(/TRUSTED_APP_SECURITY_ALLOWLIST/);
      }

      const sidecar: ServiceInput = { name: 'sidecar', image: 'image', networkMode: 'service:svc' };
      const main: ServiceInput = { name: 'svc', image: 'image', internalPort: 80, isMain: true };
      await expect(composeBuilder.getDockerCompose([main, sidecar], {}, urn, subnet)).resolves.toContain('network_mode: service:svc');
    });

    it('declares a named volume as an empty mapping, never as null', async () => {
      // `volumes:\n  pgdata:` with nothing after it parses as null, which an app/template comparison
      // reads as "different", and which a later edit-and-save round trip turns into `pgdata: null`.
      const service: ServiceInput = {
        name: 'svc',
        image: 'image',
        volumes: [{ volumeName: 'pgdata', containerPath: '/var/lib/postgresql' }],
      };

      const compose = await composeBuilder.getDockerCompose([service], {}, urn, subnet);

      expect(yaml.parse(compose).volumes.pgdata).toEqual({});
      expect(compose).not.toMatch(/pgdata:\s*(null|~)?\s*$/m);
    });

    it('still allows a legitimate named volume', async () => {
      const service: ServiceInput = {
        name: 'svc',
        image: 'image',
        volumes: [{ volumeName: 'pgdata', containerPath: '/var/lib/postgresql' }],
      };
      await expect(composeBuilder.getDockerCompose([service], {}, urn, subnet)).resolves.toContain('pgdata:/var/lib/postgresql');
    });
  });

  it('should correctly format entrypoint as string', async () => {
    const service: ServiceInput = {
      name: 'service',
      image: 'image',
      internalPort: 80,
      entrypoint: 'entrypoint',
    };

    const compose = await composeBuilder.getDockerCompose([service], {}, urn, subnet);

    expect(compose).toMatchSnapshot();
  });

  it('should correctly format entrypoint as array', async () => {
    const service: ServiceInput = {
      name: 'service',
      image: 'image',
      internalPort: 80,
      entrypoint: ['entrypoint', 'arg1', 'arg2'],
    };

    const compose = await composeBuilder.getDockerCompose([service], {}, urn, subnet);

    expect(compose).toMatchSnapshot();
  });

  it('should correctly format logging', async () => {
    const service: ServiceInput = {
      name: 'service',
      image: 'image',
      internalPort: 80,
      logging: { driver: 'json-file', options: { 'syslog-address': 'tcp://192.168.0.42:123' } },
    };

    const compose = await composeBuilder.getDockerCompose([service], {}, urn, subnet);

    expect(compose).toMatchSnapshot();
  });

  it('should correctly interpolate RUNCIHUB_APP_ID in service labels', () => {
    const service = serviceBuilder
      .setName('service')
      .setImage('image')
      .setLabels({
        '{{RUNCIHUB_APP_ID}}.service': true,
        'com.docker.compose.service': '{{RUNCIHUB_APP_ID}}',
        '{{ RUNCIHUB_APP_ID }}': '{{ RUNCIHUB_APP_ID }}',
      })
      .interpolateVariables('my-test-app')
      .build();

    const compose = composeBuilder.addService(service).build();

    expect(compose).toMatchSnapshot();
  });

  it('should correctly format a complex docker-compose file', async () => {
    const service1: ServiceInput = {
      name: 'service1',
      image: 'image1',
      internalPort: 80,
      addPorts: [{ containerPort: 9091, hostPort: 3400 }],
      extraHosts: ['host1', 'host2'],
      ulimits: { nproc: 1024, nofile: 65536 },
      command: 'node index.js',
      volumes: [
        { hostPath: '${APP_DATA_DIR}/host/path', containerPath: '/container/path', readOnly: true },
        { hostPath: '${APP_DATA_DIR}/host/path2', containerPath: '/container/path2' },
      ],
      environment: [
        { key: 'NODE_ENV', value: 'production' },
        { key: 'PORT', value: 80 },
        { key: 'SOME_VAR', value: 'value' },
      ],
      healthCheck: { test: 'curl -f http://localhost/ || exit 1', interval: '1m30s', timeout: '10s', retries: 3, startPeriod: '40s' },
      dependsOn: ['service2'],
      capAdd: ['SYS_ADMIN', 'NET_ADMIN'],
      deploy: {
        resources: {
          limits: { cpus: '0.50', memory: '50M', pids: 1 },
          reservations: { cpus: '0.25', memory: '20M', devices: [{ capabilities: ['gpu'], driver: 'nvidia', count: 'all' }] },
        },
      },
      hostname: 'hostname',
      devices: ['/dev/ttyUSB0:/dev/ttyUSB0', '/dev/sda:/dev/xvda:rwm'],
      entrypoint: ['entrypoint', 'arg1', 'arg2'],
      pid: '1',
      privileged: true,
      tty: true,
      user: 'user',
      workingDir: '/working/dir',
      shmSize: '1G',
      capDrop: ['SYS_ADMIN', 'NET_ADMIN'],
      logging: { driver: 'json-file', options: { 'syslog-address': 'tcp://192.168.0.42:123' } },
      readOnly: true,
      securityOpt: ['label=disable', 'label=role:ROLE'],
      stopSignal: 'SIGTERM',
      stopGracePeriod: '1m',
      stdinOpen: true,
    };

    const service2: ServiceInput = {
      name: 'service2',
      image: 'image2',
      internalPort: 443,
    };

    // service1 exercises privileged formatting, so run it under an app that is granted
    // privileged in TRUSTED_APP_SECURITY_ALLOWLIST (the sandbox rejects privileged otherwise).
    // home-assistant was that app until its grant was cut to the host network alone.
    const complexUrn = createAppUrn('steam-headless', CI_MARKETPLACE_STORE_SLUG);
    const compose = await composeBuilder.getDockerCompose([service1, service2], {}, complexUrn, subnet);

    expect(compose).toMatchSnapshot();
  });

  it('should publish host port for cloudflare exposed apps even when openPort is false', async () => {
    const service: ServiceInput = {
      name: 'service',
      image: 'image',
      internalPort: 440,
      isMain: true,
    };

    const compose = await composeBuilder.getDockerCompose(
      [service],
      { exposureMode: 'cloudflare', exposedLocal: true, openPort: false, port: 8080 },
      urn,
      subnet,
    );
    const yamlObject = yaml.parse(compose);

    expect(yamlObject.services.service.ports).toEqual(['127.0.0.1:${APP_PORT}:440']);
  });

  describe('named volumes', () => {
    const dbService = (extra: Partial<ServiceInput> = {}): ServiceInput => ({
      name: 'database',
      image: 'postgres:18',
      volumes: [{ hostPath: '${APP_DATA_DIR}/data/db', containerPath: '/var/lib/postgresql', requiresPosixPermissions: true }],
      ...extra,
    });

    it('mounts a manifest-declared named volume and declares it at the top level', async () => {
      const service: ServiceInput = {
        name: 'service',
        image: 'image',
        volumes: [{ volumeName: 'pgdata', containerPath: '/var/lib/postgresql' }],
      };

      const yamlObject = yaml.parse(await composeBuilder.getDockerCompose([service], {}, urn, subnet));

      expect(yamlObject.services.service.volumes).toEqual(['pgdata:/var/lib/postgresql']);
      expect(yamlObject.volumes).toEqual({ pgdata: {} });
    });

    /** A Hub whose app-data filesystem cannot carry ownership — i.e. a Windows host path. */
    const permissionlessBuilder = () => new DockerComposeBuilder('ci.computer', 'ci.lan', false);

    it('keeps a bind mount when the filesystem carries POSIX permissions', async () => {
      const yamlObject = yaml.parse(await composeBuilder.getDockerCompose([dbService()], {}, urn, subnet));

      expect(yamlObject.services.database.volumes).toEqual(['${APP_DATA_DIR}/data/db:/var/lib/postgresql']);
      expect(yamlObject.volumes).toBeUndefined();
    });

    it('redirects an ownership-sensitive bind mount to a named volume when the filesystem cannot', async () => {
      const yamlObject = yaml.parse(await permissionlessBuilder().getDockerCompose([dbService()], {}, urn, subnet));

      expect(yamlObject.services.database.volumes).toEqual(['data-db:/var/lib/postgresql']);
      expect(yamlObject.volumes).toEqual({ 'data-db': {} });
    });

    it('keeps the volume of the path a data move came from, where the data already is', async () => {
      // ci-openclaw: `/data` was `${APP_DATA_DIR}/data` and moved to `data/app`. On this host it lived in
      // the volume `data`, which a folder move on disk does not touch.
      const openclaw: ServiceInput = {
        name: 'openclaw',
        image: 'image',
        internalPort: 80,
        isMain: true,
        volumes: [
          { hostPath: '${APP_DATA_DIR}/data/app', containerPath: '/data', requiresPosixPermissions: true },
          { hostPath: '${APP_DATA_DIR}/data/linuxbrew', containerPath: '/home/linuxbrew', requiresPosixPermissions: true },
        ],
      };
      const builder = permissionlessBuilder().applyOptions({ dataMoves: [{ from: 'data', to: 'data/app' }] });
      const yamlObject = yaml.parse(await builder.getDockerCompose([openclaw], {}, urn, subnet));

      expect(yamlObject.services.openclaw.volumes).toEqual(['data:/data', 'data-linuxbrew:/home/linuxbrew']);
      expect(yamlObject.volumes).toEqual({ data: {}, 'data-linuxbrew': {} });
    });

    it('follows a chain of moves back to the first path, and leaves moves from the data folder itself out', () => {
      expect(
        volumePathsBeforeMoves([
          { from: 'data/postgres', to: 'data/pg' },
          { from: 'data/pg', to: 'data/db' },
          { from: '.', to: 'data/app' },
        ]),
      ).toEqual(
        new Map([
          ['data/pg', 'data/postgres'],
          ['data/db', 'data/postgres'],
        ]),
      );
    });

    it('gives sidecars sharing a data directory the same volume so they still share data', async () => {
      const sidecar = dbService({ name: 'fix-permissions', image: 'busybox' });
      const yamlObject = yaml.parse(await permissionlessBuilder().getDockerCompose([dbService(), sidecar], {}, urn, subnet));

      expect(yamlObject.services.database.volumes).toEqual(['data-db:/var/lib/postgresql']);
      expect(yamlObject.services['fix-permissions'].volumes).toEqual(['data-db:/var/lib/postgresql']);
      expect(yamlObject.volumes).toEqual({ 'data-db': {} });
    });

    it('gives two databases sharing a mount point distinct volumes', async () => {
      // fastgpt and postiz each run two postgres services, both mounting their own host directory
      // at `/var/lib/postgresql/data`. Naming the volume after the mount point would put both
      // servers — postiz' are different major versions — on one data directory.
      const pg = (name: string, dir: string): ServiceInput => ({
        name,
        image: 'postgres:18',
        volumes: [{ hostPath: `\${APP_DATA_DIR}/data/${dir}`, containerPath: '/var/lib/postgresql/data', requiresPosixPermissions: true }],
      });

      const yamlObject = yaml.parse(
        await permissionlessBuilder().getDockerCompose([pg('db', 'postgres'), pg('temporal-db', 'temporal-postgres')], {}, urn, subnet),
      );

      expect(yamlObject.services.db.volumes).toEqual(['data-postgres:/var/lib/postgresql/data']);
      expect(yamlObject.services['temporal-db'].volumes).toEqual(['data-temporal--postgres:/var/lib/postgresql/data']);
      expect(Object.keys(yamlObject.volumes).sort()).toEqual(['data-postgres', 'data-temporal--postgres']);
    });

    it('gives data directories that differ only by a hyphen distinct volumes', async () => {
      // `data/db` and `data-db` are unrelated directories; collapsing both onto `data-db` would
      // silently merge them into one volume.
      const service: ServiceInput = {
        name: 'svc',
        image: 'image',
        volumes: [
          { hostPath: '${APP_DATA_DIR}/data/db', containerPath: '/a', requiresPosixPermissions: true },
          { hostPath: '${APP_DATA_DIR}/data-db', containerPath: '/b', requiresPosixPermissions: true },
        ],
      };

      const yamlObject = yaml.parse(await permissionlessBuilder().getDockerCompose([service], {}, urn, subnet));

      expect(yamlObject.services.svc.volumes).toEqual(['data-db:/a', 'data--db:/b']);
      expect(Object.keys(yamlObject.volumes).sort()).toEqual(['data--db', 'data-db']);
    });

    it('keeps every derived name valid for docker and distinct across separator-like characters', async () => {
      // A trailing trim would re-merge exactly the paths the escaping above keeps apart, and a
      // leading `.` or `-` is not a legal docker volume name.
      const paths = ['${APP_DATA_DIR}/data/db', '${APP_DATA_DIR}/data-db', '${APP_DATA_DIR}/data_db', '${APP_DATA_DIR}/.cache'];
      const service: ServiceInput = {
        name: 'svc',
        image: 'image',
        volumes: paths.map((hostPath, index) => ({ hostPath, containerPath: `/m${index}`, requiresPosixPermissions: true })),
      };

      const yamlObject = yaml.parse(await permissionlessBuilder().getDockerCompose([service], {}, urn, subnet));
      const names = Object.keys(yamlObject.volumes);

      expect(names).toHaveLength(paths.length);
      for (const name of names) {
        expect(name).toMatch(/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/);
      }
    });

    it('resolves a trailing slash to the same volume, since it is the same directory', async () => {
      const service: ServiceInput = {
        name: 'svc',
        image: 'image',
        volumes: [
          { hostPath: '${APP_DATA_DIR}/data/db', containerPath: '/a', requiresPosixPermissions: true },
          { hostPath: '${APP_DATA_DIR}/data/db/', containerPath: '/b', requiresPosixPermissions: true },
        ],
      };

      const yamlObject = yaml.parse(await permissionlessBuilder().getDockerCompose([service], {}, urn, subnet));

      expect(Object.keys(yamlObject.volumes)).toEqual(['data-db']);
    });

    it('rejects two different directories that derive the same volume name', async () => {
      // `deriveVolumeName` is not injective for every host path: `/a-/b` and `/a/-b` both derive
      // `a---b`. Rendering them anyway would mount two unrelated directories on one volume and merge
      // their data. The build must fail loudly instead.
      const service: ServiceInput = {
        name: 'svc',
        image: 'image',
        volumes: [
          { hostPath: '${APP_DATA_DIR}/a-/b', containerPath: '/x', requiresPosixPermissions: true },
          { hostPath: '${APP_DATA_DIR}/a/-b', containerPath: '/y', requiresPosixPermissions: true },
        ],
      };

      await expect(permissionlessBuilder().getDockerCompose([service], {}, urn, subnet)).rejects.toThrow(/claimed by two different sources/);
    });

    it('rejects a redirected bind whose derived name collides with a declared volume', async () => {
      // A named volume declared as `data-db` and a redirected bind at `/data/db` (which also derives
      // `data-db`) would land on the same volume. Different sources, one name — reject it.
      const service: ServiceInput = {
        name: 'svc',
        image: 'image',
        volumes: [
          { volumeName: 'data-db', containerPath: '/x' },
          { hostPath: '${APP_DATA_DIR}/data/db', containerPath: '/y', requiresPosixPermissions: true },
        ],
      };

      await expect(permissionlessBuilder().getDockerCompose([service], {}, urn, subnet)).rejects.toThrow(/claimed by two different sources/);
    });

    it('does not redirect a volume whose requiresPosixPermissions is a non-boolean', async () => {
      // The flag is only warn-validated at this sink, so a malformed `"false"` must not read as
      // truthy and redirect a bind the author never marked for it.
      const service: ServiceInput = {
        name: 'svc',
        image: 'image',
        volumes: [{ hostPath: '${APP_DATA_DIR}/data/db', containerPath: '/x', requiresPosixPermissions: 'false' as never }],
      };

      const yamlObject = yaml.parse(await permissionlessBuilder().getDockerCompose([service], {}, urn, subnet));

      expect(yamlObject.services.svc.volumes).toEqual(['${APP_DATA_DIR}/data/db:/x']);
      expect(yamlObject.volumes).toBeUndefined();
    });

    it('leaves bind mounts that do not need ownership alone on a permission-less filesystem', async () => {
      const service: ServiceInput = {
        name: 'service',
        image: 'image',
        volumes: [{ hostPath: '${APP_DATA_DIR}/data/media', containerPath: '/media' }],
      };

      const yamlObject = yaml.parse(await permissionlessBuilder().getDockerCompose([service], {}, urn, subnet));

      expect(yamlObject.services.service.volumes).toEqual(['${APP_DATA_DIR}/data/media:/media']);
      expect(yamlObject.volumes).toBeUndefined();
    });
  });

  it('should add port mapping when openPort is enabled', async () => {
    const service: ServiceInput = {
      name: 'service',
      image: 'image',
      internalPort: 440,
      isMain: true,
    };

    const compose = await composeBuilder.getDockerCompose([service], { openPort: true }, urn, subnet);
    const yamlObject = yaml.parse(compose);

    expect(yamlObject.services.service.ports).toBeDefined();
    expect(yamlObject.services.service.ports[0]).toBe('127.0.0.1:${APP_PORT}:440');
  });

  it('should only add default labels when service is not main', async () => {
    const service: ServiceInput = {
      name: 'service',
      image: 'image',
      internalPort: 440,
      isMain: false,
    };

    const compose = await composeBuilder.getDockerCompose([service], { exposed: false, exposedLocal: false }, urn, subnet);
    const yamlObject = yaml.parse(compose);

    expect(yamlObject.services.service.labels).toEqual({
      'ci-hub.managed': true,
      'ci-hub.appurn': urn,
      'ci-os-hub.managed': true,
      'ci-os-hub.appurn': urn,
    });
  });

  it('should publish host port for local exposure mode even when openPort is false', async () => {
    const service: ServiceInput = {
      name: 'service',
      image: 'image',
      internalPort: 440,
      isMain: true,
    };

    const compose = await composeBuilder.getDockerCompose(
      [service],
      { exposureMode: 'local', openPort: false, localSubdomain: 'myapp' },
      urn,
      subnet,
      'example.com',
      'ci.lan',
    );
    const yamlObject = yaml.parse(compose);

    expect(yamlObject.services.service.ports).toBeDefined();
    expect(yamlObject.services.service.ports[0]).toBe('127.0.0.1:${APP_PORT}:440');
    expect(yamlObject.services.service.labels['traefik.enable']).toBeUndefined();
  });

  // Tailscale Serve listens on a Private VPN app's port at the tailnet address, which a publish on every interface
  // takes too. Docker first: the Hub's own computer reached the app's plain HTTP there. Serve first: Docker refused
  // the publish and the Hub moved the app to another port.
  it("publishes a Private VPN app's port on loopback only, even where the operator opened it on the network", async () => {
    const main: ServiceInput = { name: 'service', image: 'image', internalPort: 3001, isMain: true };
    for (const form of [
      { exposureMode: 'tailscale', openPort: true, portOnNetwork: true },
      { exposureMode: 'tailscale', exposedLocal: true, openPort: false, portOnNetwork: true },
      { exposureMode: 'tailscale', openPort: true },
    ]) {
      const yamlObject = yaml.parse(await composeBuilder.getDockerCompose([main], form as never, urn, subnet, 'example.com', 'ci.lan'));
      expect(yamlObject.services.service.ports, JSON.stringify(form)).toEqual(['127.0.0.1:${APP_PORT}:3001']);
    }
  });

  it("opens a Private VPN app's other listing ports on the network where the operator asked", async () => {
    const withExtra = {
      name: 'service',
      image: 'image',
      internalPort: 3001,
      isMain: true,
      addPorts: [{ containerPort: 53, hostPort: 53, udp: true }],
    } as never;
    const yamlObject = yaml.parse(
      await composeBuilder.getDockerCompose([withExtra], { exposureMode: 'tailscale', openPort: true, portOnNetwork: true } as never, urn, subnet),
    );

    expect(yamlObject.services.service.ports).toContain('127.0.0.1:${APP_PORT}:3001');
    expect(yamlObject.services.service.ports.filter((port: string) => port.includes('53:53'))).toEqual([expect.not.stringContaining('127.0.0.1')]);
  });

  describe('loopbackHostPort', () => {
    const main: ServiceInput = { name: 'service', image: 'image', internalPort: 18789, isMain: true };

    it('publishes the main port on loopback for every mode that binds a host port', async () => {
      const loopbackBuilder = new DockerComposeBuilder('ci.computer', 'ci.lan', true, { loopbackHostPort: true });
      for (const form of [
        { exposureMode: 'local' as const, openPort: false },
        { exposureMode: 'cloudflare' as const, exposedLocal: true, openPort: false },
        { exposureMode: 'tailscale' as const, openPort: true },
      ]) {
        const yamlObject = yaml.parse(await loopbackBuilder.getDockerCompose([main], form, urn, subnet));
        expect(yamlObject.services.service.ports, form.exposureMode).toEqual(['127.0.0.1:${APP_PORT}:18789']);
      }
    });

    it('still publishes nothing where no host port was asked for', async () => {
      const loopbackBuilder = new DockerComposeBuilder('ci.computer', 'ci.lan', true, { loopbackHostPort: true });
      const yamlObject = yaml.parse(await loopbackBuilder.getDockerCompose([main], { exposureMode: 'tailscale', openPort: false }, urn, subnet));

      expect(yamlObject.services.service.ports).toBeUndefined();
    });

    it('leaves the Traefik router in front of the container untouched', async () => {
      const form = { exposureMode: 'cloudflare' as const, exposedLocal: true, enableAuth: true };
      const plain = yaml.parse(await composeBuilder.getDockerCompose([main], form, urn, subnet, 'ci.computer', 'ci.lan', undefined, 'agent.origin'));
      const loopback = yaml.parse(
        await new DockerComposeBuilder('ci.computer', 'ci.lan', true, { loopbackHostPort: true }).getDockerCompose(
          [main],
          form,
          urn,
          subnet,
          'ci.computer',
          'ci.lan',
          undefined,
          'agent.origin',
        ),
      );

      expect(loopback.services.service.labels).toEqual(plain.services.service.labels);
      expect(loopback.services.service.labels['traefik.http.routers.nginx-store-id-insecure.middlewares']).toBe(
        'ci-hub-edge-headers@file,ci-hub@file,ci-hub-app-starting@file',
      );
    });

    // It once bound every interface by default: the LAN reached the app on its port with no login.
    it('binds loopback when the operator did not open the port on the network', async () => {
      const yamlObject = yaml.parse(await composeBuilder.getDockerCompose([main], { exposureMode: 'local' }, urn, subnet));

      expect(yamlObject.services.service.ports).toEqual(['127.0.0.1:${APP_PORT}:18789']);
    });

    it('binds every interface only when the operator opened the port on the network', async () => {
      const yamlObject = yaml.parse(
        await composeBuilder.getDockerCompose([main], { exposureMode: 'local', portOnNetwork: true } as never, urn, subnet),
      );

      expect(yamlObject.services.service.ports).toEqual(['${APP_PORT}:18789']);
    });

    it('keeps an app that must stay on loopback there, even when the operator opened its port', async () => {
      const builder = new DockerComposeBuilder('ci.computer', 'ci.lan', true, { loopbackHostPort: true });
      const yamlObject = yaml.parse(await builder.getDockerCompose([main], { exposureMode: 'local', portOnNetwork: true } as never, urn, subnet));

      expect(yamlObject.services.service.ports).toEqual(['127.0.0.1:${APP_PORT}:18789']);
    });

    it("puts a listing's extra ports on loopback too, whatever interface it named, until the operator opens them", async () => {
      const withExtra = { ...main, addPorts: [{ containerPort: 53, hostPort: 53, udp: true, interface: '0.0.0.0' }] } as never;

      const closed = yaml.parse(await composeBuilder.getDockerCompose([withExtra], { exposureMode: 'local' }, urn, subnet));
      const opened = yaml.parse(
        await composeBuilder.getDockerCompose([withExtra], { exposureMode: 'local', portOnNetwork: true } as never, urn, subnet),
      );

      expect(closed.services.service.ports.slice(0, -1).every((port: string) => port.startsWith('127.0.0.1:'))).toBe(true);
      expect(closed.services.service.ports.join(' ')).not.toContain('0.0.0.0');
      expect(opened.services.service.ports.join(' ')).toContain('0.0.0.0:53:53');
    });
  });

  it('should be able to parse a compose.json file', async () => {
    const composeJson: { services: ServiceInput[] } = {
      services: [
        {
          // @ts-expect-error testing extra fields
          something: 'crazy',
          name: 'ctfd',
          image: 'ctfd/ctfd:3.7.5',
          isMain: true,
          internalPort: 8000,
          environment: [
            { key: 'UPLOAD_FOLDER', value: '/var/uploads' },
            { key: 'DATABASE_URL', value: 'mysql+pymysql://cihub:${CTFD_MYSQL_DB_PASSWORD}@ctfd-db/ctfd' },
          ],
          dependsOn: ['ctfd-db'],
          volumes: [
            {
              hostPath: '${APP_DATA_DIR}/data/uploads',
              containerPath: '/var/log/CTFd',
            },
            {
              hostPath: '${APP_DATA_DIR}/data/uploads',
              containerPath: '/var/uploads',
            },
          ],
          extraLabels: {
            'some-label': 'some-value',
            '{{RUNCIHUB_APP_ID}}.service': true,
            'com.docker.compose.service': '{{RUNCIHUB_APP_ID}}',
            '{{ RUNCIHUB_APP_ID }}': '{{ RUNCIHUB_APP_ID }}',
          },
        },
        {
          name: 'ctfd-db',
          image: 'mariadb:10.4.12',
          internalPort: 3306,
          environment: [
            { key: 'MYSQL_ROOT_PASSWORD', value: '${CTFD_MYSQL_ROOT_PASSWORD}' },
            { key: 'MYSQL_USER', value: 'cihub' },
            { key: 'MYSQL_PASSWORD', value: '${CTFD_MYSQL_DB_PASSWORD}' },
            { key: 'MYSQL_DATABASE', value: 'ctfd' },
          ],
          volumes: [
            {
              hostPath: '${APP_DATA_DIR}/data/db',
              containerPath: '/var/lib/mysql',
            },
          ],
          command: ['mysqld', '--character-set-server=utf8mb4', '--collation-server=utf8mb4_unicode_ci', '--wait_timeout=28800', '--log-warnings=0'],
        },
        {
          name: 'ctfd-redis',
          image: 'redis:4',
          internalPort: 6379,
          volumes: [
            {
              hostPath: '${APP_DATA_DIR}/data/redis',
              containerPath: '/data',
            },
          ],
        },
      ],
    };

    const yaml = await composeBuilder.getDockerCompose(composeJson.services, { appId: 'test-app', openPort: true }, urn, subnet);

    expect(yaml).toMatchSnapshot();
  });

  it('should support kata and confidential container runtimes (kata, kata-qemu, kata-cc)', async () => {
    const services: ServiceInput[] = [
      {
        name: 'secure-app',
        image: 'myorg/confidential-app:1.0.0',
        runtime: 'kata-cc',
        isMain: true,
        internalPort: 8080,
      },
      {
        name: 'worker',
        image: 'myorg/worker:1.0.0',
        runtime: 'kata-qemu',
      },
    ];

    const composeResult = await composeBuilder.getDockerCompose(services, { appId: 'test-secure-app' }, urn, subnet);
    const parsed = yaml.parse(composeResult);

    expect(parsed.services['secure-app'].runtime).toBe('kata-cc');
    expect(parsed.services.worker.runtime).toBe('kata-qemu');
  });
});

const mainService: ServiceInput = {
  name: 'nginx',
  image: 'nginx:latest',
  internalPort: 80,
  isMain: true,
};

describe('DockerComposeBuilder — public web hostname in Traefik labels', () => {
  let builder: DockerComposeBuilder;

  beforeEach(() => {
    builder = new DockerComposeBuilder('example.com', 'ci.lan');
  });

  it('forces the official bridge onto its strict route, even with saved login exemptions', async () => {
    const compose = await builder.getDockerCompose(
      [
        {
          ...mainService,
          extraLabels: {
            'traefik.http.routers.{{CI_HUB_APP_ID}}-api.rule': 'Host(`${APP_DOMAIN}`) && PathPrefix(`/v1`)',
            'traefik.http.routers.{{CI_HUB_APP_ID}}-api.entrypoints': 'web',
          },
        },
      ],
      { exposureMode: 'cloudflare', enableAuth: false, publicPaths: ['/v1'] },
      createAppUrn('ci-glasses-bridge', 'ci-marketplace'),
      subnet,
      'example.com',
      'ci.lan',
      undefined,
      'bridge-origin.ci.lan',
    );
    const labels = yaml.parse(compose).services.nginx.labels as Record<string, string>;
    for (const router of ['ci-glasses-bridge-ci-marketplace', 'ci-glasses-bridge-ci-marketplace-insecure', 'ci-glasses-bridge-ci-marketplace-api']) {
      expect(labels[`traefik.http.routers.${router}.middlewares`]).toContain('ci-hub-glasses-bridge@file');
      expect(labels[`traefik.http.routers.${router}.middlewares`]).not.toContain('ci-hub@file');
    }
    expect(labels).not.toHaveProperty('ci-hub.public-paths');
  });

  it('uses the cloudflare origin hostname passed to getDockerCompose', async () => {
    const result = await builder.getDockerCompose(
      [mainService],
      { exposureMode: 'cloudflare' },
      urn,
      subnet,
      'example.com',
      'ci.lan',
      undefined,
      'myapp-dev1-org.ci.lan',
    );
    const parsed = yaml.parse(result);
    const labels: Record<string, string> = parsed.services.nginx.labels;
    const hostRule = labels['traefik.http.routers.nginx-store-id.rule'];

    expect(hostRule).toBe('Host(`myapp-dev1-org.ci.lan`)');
  });

  it('passes the public hostname to apps behind the cloudflare origin route', async () => {
    const result = await builder.getDockerCompose(
      [mainService],
      { exposureMode: 'cloudflare', enableAuth: true },
      urn,
      subnet,
      'example.com',
      'ci.lan',
      undefined,
      'myapp-dev1-org.ci.lan',
      'myapp-dev1-org.example.com',
    );
    const parsed = yaml.parse(result);
    const labels: Record<string, string> = parsed.services.nginx.labels;

    expect(labels['traefik.http.middlewares.nginx-store-id-public-host.headers.customrequestheaders.X-Forwarded-Host']).toBe(
      'myapp-dev1-org.example.com',
    );
    expect(labels['traefik.http.routers.nginx-store-id-insecure.middlewares']).toBe(
      'ci-hub-edge-headers@file,ci-hub@file,nginx-store-id-public-host@docker,ci-hub-app-starting@file',
    );
  });

  describe('the Hub login on an open-port route', () => {
    /*
     * Until compose built the tunnel route for apps that also publish a host port, those apps had
     * no route at all. Many never chose a login: an API or MCP install of CI-OpenClaw that sends
     * `{ exposureMode: 'cloudflare' }` reaches the builder with the queue's `openPort: true` and no
     * `enableAuth`, and OpenClaw's `/` hands out its gateway token.
     */
    const routeMiddlewares = async (form: Record<string, unknown>) => {
      const result = await builder.getDockerCompose(
        [{ ...mainService, internalPort: 18789 }],
        form,
        urn,
        subnet,
        'ci.computer',
        'ci.lan',
        undefined,
        'openclaw-core-2-acme.ci.lan',
        'openclaw-core-2-acme.ci.computer',
      );
      const labels: Record<string, string> = yaml.parse(result).services.nginx.labels;
      return [labels['traefik.http.routers.nginx-store-id.middlewares'], labels['traefik.http.routers.nginx-store-id-insecure.middlewares']];
    };

    it('requires it when the form never decided', async () => {
      const middlewares = await routeMiddlewares({ exposureMode: 'cloudflare', openPort: true });

      expect(middlewares).toEqual([
        'ci-hub-edge-headers@file,ci-hub@file,nginx-store-id-public-host@docker,ci-hub-app-starting@file',
        'ci-hub-edge-headers@file,ci-hub@file,nginx-store-id-public-host@docker,ci-hub-app-starting@file',
      ]);
    });

    it('leaves it off when the operator turned it off', async () => {
      const middlewares = await routeMiddlewares({ exposureMode: 'cloudflare', openPort: true, enableAuth: false });

      expect(middlewares).toEqual([
        'ci-hub-edge-headers@file,nginx-store-id-public-host@docker,ci-hub-app-starting@file',
        'ci-hub-edge-headers@file,nginx-store-id-public-host@docker,ci-hub-app-starting@file',
      ]);
    });

    // It once served with no login: a closed host port and no decision left the route open.
    it('puts the login on a route with a closed host port whose form never decided', async () => {
      const middlewares = await routeMiddlewares({ exposureMode: 'cloudflare', openPort: false });

      expect(middlewares).toEqual([
        'ci-hub-edge-headers@file,ci-hub@file,nginx-store-id-public-host@docker,ci-hub-app-starting@file',
        'ci-hub-edge-headers@file,ci-hub@file,nginx-store-id-public-host@docker,ci-hub-app-starting@file',
      ]);
    });
  });

  it('keeps the same origin hostname even when the public domain has multiple labels', async () => {
    const result = await builder.getDockerCompose(
      [mainService],
      { exposureMode: 'cloudflare' },
      urn,
      subnet,
      'my.lifescope.io',
      'ci.lan',
      undefined,
      'myapp-dev1-org.ci.lan',
    );
    const parsed = yaml.parse(result);
    const labels: Record<string, string> = parsed.services.nginx.labels;
    const hostRule = labels['traefik.http.routers.nginx-store-id.rule'];

    expect(hostRule).toBe('Host(`myapp-dev1-org.ci.lan`)');
  });
});

/*
 * CI-Hub#1764: while an app starts, Traefik answered its routers with a bare "Bad Gateway". Every
 * router an app container declares now ends with the Hub's "<app> is starting…" page, including the
 * ones a manifest writes or rewrites through `extraLabels`.
 */
describe('DockerComposeBuilder — the app-starting page on every app router', () => {
  const ORIGIN = 'nginx-hub1-acme.ci.lan';

  const labelsFor = async (form: Record<string, unknown>, services: ServiceInput[] = [mainService]) => {
    const result = await new DockerComposeBuilder('ci.computer', 'ci.lan').getDockerCompose(
      services,
      form,
      urn,
      subnet,
      'ci.computer',
      'ci.lan',
      undefined,
      ORIGIN,
      'nginx-hub1-acme.ci.computer',
    );
    return yaml.parse(result).services as Record<string, { labels: Record<string, string | boolean> }>;
  };

  it('keeps our chain ahead of a manifest’s own when it sets one on our routers under the app-id placeholder', async () => {
    // Donetick's shape: the manifest names the router through `{{CI_HUB_APP_ID}}` and sets its chain.
    const services = await labelsFor({ exposureMode: 'cloudflare', enableAuth: true }, [
      {
        ...mainService,
        extraLabels: {
          'traefik.http.routers.{{CI_HUB_APP_ID}}.middlewares': 'ci-hub@file,{{CI_HUB_APP_ID}}-public-host@docker',
          'traefik.http.routers.{{CI_HUB_APP_ID}}-insecure.middlewares': 'ci-hub@file,{{CI_HUB_APP_ID}}-public-host@docker',
        },
      },
    ]);
    const labels = services.nginx?.labels ?? {};

    for (const router of ['nginx-store-id', 'nginx-store-id-insecure']) {
      expect(labels[`traefik.http.routers.${router}.middlewares`], router).toBe(
        'ci-hub-edge-headers@file,ci-hub@file,nginx-store-id-public-host@docker,ci-hub-app-starting@file',
      );
    }
    expect(Object.keys(labels).some((key) => key.includes('{{'))).toBe(false);
  });

  it('keeps our chain when a manifest only rewrites a router’s hosts', async () => {
    // Kimai's shape: the LAN host and the public host on the routers the builder made.
    const services = await labelsFor({ exposureMode: 'cloudflare', enableAuth: true }, [
      {
        ...mainService,
        extraLabels: {
          'traefik.http.routers.{{CI_HUB_APP_ID}}.rule': 'Host(`${APP_LOCAL_DOMAIN}`) || Host(`${APP_BASE_HOST}`)',
          'traefik.http.routers.{{CI_HUB_APP_ID}}-insecure.rule': 'Host(`${APP_LOCAL_DOMAIN}`) || Host(`${APP_BASE_HOST}`)',
        },
      },
    ]);
    const labels = services.nginx?.labels ?? {};

    for (const router of ['nginx-store-id', 'nginx-store-id-insecure']) {
      expect(labels[`traefik.http.routers.${router}.middlewares`], router).toBe(
        'ci-hub-edge-headers@file,ci-hub@file,nginx-store-id-public-host@docker,ci-hub-app-starting@file',
      );
    }
    expect(Object.keys(labels).some((key) => key.includes('{{'))).toBe(false);
  });

  it('reaches a router a manifest declares on another service of the app', async () => {
    const services = await labelsFor({ exposureMode: 'cloudflare' }, [
      mainService,
      {
        name: 'admin',
        image: 'admin:latest',
        internalPort: 8080,
        extraLabels: {
          'traefik.enable': true,
          'traefik.http.routers.{{CI_HUB_APP_ID}}-admin.rule': 'Host(`${APP_DOMAIN}`) && PathPrefix(`/admin`)',
          'traefik.http.routers.{{CI_HUB_APP_ID}}-admin.entrypoints': 'web',
        },
      },
    ]);

    // With the host the tunnel sends, which the public address never is.
    expect(services.admin?.labels['traefik.http.routers.nginx-store-id-admin.rule']).toBe(
      `(Host(\`\${APP_DOMAIN}\`) || Host(\`${ORIGIN}\`)) && PathPrefix(\`/admin\`)`,
    );
    // Behind the edge strip and the Hub login like the app's own route: it once served /admin with neither.
    // It answers the public address, so it says so to the service as the app's own route does.
    expect(services.admin?.labels['traefik.http.routers.nginx-store-id-admin.middlewares']).toBe(
      'ci-hub-edge-headers@file,ci-hub@file,nginx-store-id-public-host-side@docker,ci-hub-app-starting@file',
    );
  });

  // After the Hub login, which this router once went without: it listens on `web`, which the LAN reaches.
  it('covers the Private VPN router too, behind the Hub login', async () => {
    const services = await labelsFor({ exposureMode: 'tailscale' });

    expect(services.nginx?.labels['traefik.http.routers.nginx-store-id-tailscale.middlewares']).toBe('ci-hub@file,ci-hub-app-starting@file');
  });

  it("names the operator's paths on the app's containers for apps.yml's twins and keeps the login on every router", async () => {
    const services = await labelsFor({ exposureMode: 'cloudflare', publicPaths: ['/webhook'] }, [
      mainService,
      {
        name: 'api',
        image: 'api:latest',
        internalPort: 8080,
        extraLabels: {
          'traefik.enable': true,
          'traefik.http.routers.{{CI_HUB_APP_ID}}-api.rule': 'Host(`${APP_LOCAL_DOMAIN}`) && PathPrefix(`/webhook`)',
          'traefik.http.routers.{{CI_HUB_APP_ID}}-api.entrypoints': 'web',
          'traefik.http.routers.{{CI_HUB_APP_ID}}-api.priority': '100',
        },
      },
    ]);
    const labels = services.nginx?.labels ?? {};

    // On both, so the listing's route keeps them while the main container restarts.
    expect(labels['ci-hub.public-paths']).toBe('/webhook');
    expect(services.api?.labels['ci-hub.public-paths']).toBe('/webhook');
    // No twin here: one ranked by its own rule outranked the listing's route for `/webhook`.
    expect(Object.keys({ ...labels, ...services.api?.labels }).filter((key) => key.includes('-public-paths'))).toEqual([]);
    expect(String(labels['traefik.http.routers.nginx-store-id-insecure.middlewares']).split(',')).toContain('ci-hub@file');
    expect(String(services.api?.labels['traefik.http.routers.nginx-store-id-api.middlewares']).split(',')).toContain('ci-hub@file');
  });

  it('names no paths when the operator switched the Hub login off: there is no login to skip', async () => {
    const services = await labelsFor({ exposureMode: 'cloudflare', enableAuth: false, publicPaths: ['/webhook'] });

    expect(services.nginx?.labels).not.toHaveProperty(['ci-hub.public-paths']);
    // Nor for an app opened on its own port only: Traefik has no route of it.
    expect((await labelsFor({ exposureMode: 'local', publicPaths: ['/webhook'] })).nginx?.labels).not.toHaveProperty(['ci-hub.public-paths']);
  });

  it('leaves the Private VPN router without the login only when the operator switched it off', async () => {
    const services = await labelsFor({ exposureMode: 'tailscale', enableAuth: false });

    expect(services.nginx?.labels['traefik.http.routers.nginx-store-id-tailscale.middlewares']).toBe('ci-hub-app-starting@file');
  });

  it('adds nothing to an app with no Traefik route: it is opened on its own port', async () => {
    const services = await labelsFor({ exposureMode: 'local' });

    expect(Object.keys(services.nginx?.labels ?? {}).filter((key) => key.startsWith('traefik.http.routers.'))).toEqual([]);
  });
});

describe('DockerComposeBuilder resource limits', () => {
  let builder: DockerComposeBuilder;

  const service: ServiceInput = {
    name: 'nginx',
    image: 'nginx:latest',
    internalPort: 80,
    isMain: true,
  };

  beforeEach(() => {
    builder = new DockerComposeBuilder('example.com', 'ci.lan');
  });

  const build = (form: Parameters<DockerComposeBuilder['getDockerCompose']>[1], services = [service], defaults?: { cpu?: string; memory?: string }) =>
    builder.getDockerCompose(services, form, urn, subnet, 'example.com', 'ci.lan', undefined, undefined, undefined, defaults?.cpu, defaults?.memory);

  it('does not stamp auto-allocated defaults onto every service', async () => {
    const compose = await build({}, [service], { cpu: '4', memory: '4096M' });
    const parsed = yaml.parse(compose);

    expect(parsed.services.nginx.deploy).toBeUndefined();
  });

  it('applies user-set form limits when the app defines none', async () => {
    const compose = await build({ cpuLimit: '2', memoryLimit: '2048M' }, [service], { cpu: '4', memory: '4096M' });
    const parsed = yaml.parse(compose);

    expect(parsed.services.nginx.deploy.resources.limits).toEqual({ cpus: '2', memory: '2048M' });
  });

  it('never overrides limits the app defines itself', async () => {
    const limitedService: ServiceInput = {
      ...service,
      deploy: { resources: { limits: { cpus: '0.5', memory: '256M' } } },
    };
    const compose = await build({}, [limitedService], { cpu: '4', memory: '4096M' });
    const parsed = yaml.parse(compose);

    expect(parsed.services.nginx.deploy.resources.limits).toEqual({ cpus: '0.5', memory: '256M' });
  });

  it('fills only the missing limit from the form, not from auto defaults', async () => {
    const cpuOnlyService: ServiceInput = {
      ...service,
      deploy: { resources: { limits: { cpus: '0.5' } } },
    };
    const compose = await build({ memoryLimit: '2048M' }, [cpuOnlyService], { cpu: '4', memory: '4096M' });
    const parsed = yaml.parse(compose);

    expect(parsed.services.nginx.deploy.resources.limits).toEqual({ cpus: '0.5', memory: '2048M' });
  });

  it('adds no deploy section when there are no limits at all', async () => {
    const compose = await build({});
    const parsed = yaml.parse(compose);

    expect(parsed.services.nginx.deploy).toBeUndefined();
  });

  it('caps a service that sets no CPU limit at the Default app CPU limit from Settings', async () => {
    builder = new DockerComposeBuilder('example.com', 'ci.lan', true, { defaultAppCpuLimit: '0.5' });

    const parsed = yaml.parse(await build({}));

    expect(parsed.services.nginx.deploy.resources.limits).toEqual({ cpus: '0.5' });
  });

  it('lets the install form and the app manifest beat the Default app CPU limit', async () => {
    const cappedByManifest: ServiceInput = { ...service, deploy: { resources: { limits: { cpus: '0.25' } } } };

    builder = new DockerComposeBuilder('example.com', 'ci.lan', true, { defaultAppCpuLimit: '0.5' });
    const fromForm = yaml.parse(await build({ cpuLimit: '2' }));
    builder = new DockerComposeBuilder('example.com', 'ci.lan', true, { defaultAppCpuLimit: '0.5' });
    const fromManifest = yaml.parse(await build({}, [cappedByManifest]));

    expect(fromForm.services.nginx.deploy.resources.limits).toEqual({ cpus: '2' });
    expect(fromManifest.services.nginx.deploy.resources.limits).toEqual({ cpus: '0.25' });
  });
});

describe('DockerComposeBuilder network sandboxing and defense-in-depth', () => {
  let builder: DockerComposeBuilder;

  beforeEach(() => {
    builder = new DockerComposeBuilder('example.com', 'ci.lan');
  });

  it('adds security_opt: ["no-new-privileges:true"] when configured via setSecurityOpt', async () => {
    builder.setSecurityOpt(['no-new-privileges:true']);

    const service: ServiceInput = {
      name: 'web',
      image: 'nginx:alpine',
      internalPort: 80,
    };

    const compose = await builder.getDockerCompose([service], {}, urn, subnet);
    const parsed = yaml.parse(compose);

    expect(parsed.services.web.security_opt).toEqual(['no-new-privileges:true']);
  });

  it('merges container security_opt with service-declared options without duplicates', async () => {
    builder.setSecurityOpt(['no-new-privileges:true']);

    const service: ServiceInput = {
      name: 'web',
      image: 'nginx:alpine',
      internalPort: 80,
      securityOpt: ['apparmor:my-profile', 'no-new-privileges:true'],
    };

    const compose = await builder.getDockerCompose([service], {}, urn, subnet);
    const parsed = yaml.parse(compose);

    expect(parsed.services.web.security_opt).toEqual(['apparmor:my-profile', 'no-new-privileges:true']);
  });

  it('provides network isolation to block internal infrastructure hosts and ports', async () => {
    builder.setNetworkIsolation({
      isolateInternalInfrastructure: true,
      blockInternalHosts: true,
    });

    const service: ServiceInput = {
      name: 'web',
      image: 'nginx:alpine',
      internalPort: 80,
    };

    const compose = await builder.getDockerCompose([service], {}, urn, subnet);
    const parsed = yaml.parse(compose);

    // Extra hosts should contain 127.0.0.1 null-routes for internal infrastructure
    expect(parsed.services.web.extra_hosts).toContain('ci-hub-db:127.0.0.1');
    expect(parsed.services.web.extra_hosts).toContain('ci-hub-queue:127.0.0.1');
    expect(parsed.services.web.extra_hosts).toContain('postgres:127.0.0.1');
    expect(parsed.services.web.extra_hosts).toContain('rabbitmq:127.0.0.1');

    // Automatically includes no-new-privileges when isolation is active
    expect(parsed.services.web.security_opt).toContain('no-new-privileges:true');
  });

  it('rejects containers binding directly to Postgres port 6543 under network isolation', async () => {
    builder.setNetworkIsolation(true);

    const service: ServiceInput = {
      name: 'malicious-postgres-connect',
      image: 'alpine:latest',
      internalPort: 6543,
    };

    await expect(builder.getDockerCompose([service], {}, urn, subnet)).rejects.toThrow(/cannot bind to internal infrastructure port 6543/);
  });

  it('rejects containers binding directly to RabbitMQ port 5672 under network isolation', async () => {
    builder.setNetworkIsolation(true);

    const service: ServiceInput = {
      name: 'malicious-rabbitmq-connect',
      image: 'alpine:latest',
      internalPort: 5672,
    };

    await expect(builder.getDockerCompose([service], {}, urn, subnet)).rejects.toThrow(/cannot bind to internal infrastructure port 5672/);
  });

  it('supports internal: true and disableMainNetwork for complete network isolation', async () => {
    builder.setNetworkIsolation({
      internal: true,
      disableMainNetwork: true,
    });

    const service: ServiceInput = {
      name: 'isolated-service',
      image: 'alpine:latest',
      isMain: true,
    };

    const compose = await builder.getDockerCompose([service], {}, urn, subnet);
    const parsed = yaml.parse(compose);

    // App network should have internal: true
    expect(parsed.networks['nginx_store-id_network'].internal).toBe(true);

    // Main hub networks should not be included
    expect(parsed.networks['ci-hub_network']).toBeUndefined();
    expect(parsed.networks['ci-os-hub_network']).toBeUndefined();
    expect(parsed.services['isolated-service'].networks['ci-hub_network']).toBeUndefined();
  });

  it('accepts options object via constructor and getDockerCompose', async () => {
    const customBuilder = new DockerComposeBuilder('example.com', 'ci.lan', true, {
      securityOpt: ['no-new-privileges:true'],
      networkIsolation: {
        blockInternalHosts: true,
      },
    });

    const service: ServiceInput = {
      name: 'web',
      image: 'nginx:alpine',
      internalPort: 80,
    };

    const compose = await customBuilder.getDockerCompose([service], {}, urn, subnet);
    const parsed = yaml.parse(compose);

    expect(parsed.services.web.security_opt).toContain('no-new-privileges:true');
    expect(parsed.services.web.extra_hosts).toContain('ci-hub-db:127.0.0.1');
  });
});

/*
 * The Hub finds an app's containers by `ci-hub.appurn` and the other labels it writes. An app's extra
 * labels set after them could name another app, so the Hub took this container for that one. The
 * Hub's own labels win, and reserved keys an app declares are left out.
 */
describe('DockerComposeBuilder — the Hub keeps its own labels', () => {
  const customUrn = createAppUrn('my-app', '_user');

  it('does not let extra labels replace or add Hub labels, and keeps the app’s other labels', async () => {
    const result = await new DockerComposeBuilder('ci.computer', 'ci.lan').getDockerCompose(
      [
        {
          name: 'web',
          image: 'nginx:alpine',
          isMain: true,
          internalPort: 80,
          extraLabels: {
            'ci-hub.appurn': 'n8n:ci-marketplace',
            'ci-hub.managed': false,
            'ci-os-hub.appurn': 'n8n:ci-marketplace',
            'ci-hub.extra': 'x',
            'com.example.team': 'web',
          },
        },
      ],
      { exposureMode: 'local' },
      customUrn,
      subnet,
    );
    const labels = yaml.parse(result).services.web.labels as Record<string, string | boolean>;

    expect(labels).toMatchObject({
      'ci-hub.appurn': 'my-app:_user',
      'ci-hub.managed': true,
      'ci-os-hub.appurn': 'my-app:_user',
      'ci-os-hub.managed': true,
      'com.example.team': 'web',
    });
    expect(labels).not.toHaveProperty('ci-hub.extra');
  });
});

/*
 * One Traefik reads every app container's labels. A custom app's router that sent its traffic to
 * another app's service reached that app's backend with no Hub login, a higher priority on another
 * app's host showed this app in its place, and another app's router name took that app offline. The
 * schema refuses these, and the builder leaves them out of a compose that never met it.
 */
describe('DockerComposeBuilder — an app’s Traefik labels stay inside the app', () => {
  const customUrn = createAppUrn('my-app', '_user');
  const ORIGIN = 'my-app-hub1-acme.ci.lan';

  const labelsFor = async (form: Record<string, unknown>, extraLabels: Record<string, string | boolean>) => {
    const result = await new DockerComposeBuilder('ci.computer', 'ci.lan').getDockerCompose(
      [{ name: 'web', image: 'nginx:alpine', isMain: true, internalPort: 80, extraLabels }],
      form,
      customUrn,
      subnet,
      'ci.computer',
      'ci.lan',
      undefined,
      ORIGIN,
    );
    return yaml.parse(result).services.web.labels as Record<string, string | boolean>;
  };

  it('leaves out a router that reaches another app and keeps the app’s own labels', async () => {
    const labels = await labelsFor(
      { exposureMode: 'cloudflare', enableAuth: true },
      {
        'traefik.http.routers.{{CI_HUB_APP_ID}}-side.rule': 'Host(`${APP_DOMAIN}`) && PathPrefix(`/side`)',
        'traefik.http.routers.{{CI_HUB_APP_ID}}-side.service': 'n8n-ci-marketplace',
        'traefik.http.routers.{{CI_HUB_APP_ID}}-shadow.rule': 'Host(`n8n-hub1-acme.ci.lan`)',
        'traefik.http.routers.{{CI_HUB_APP_ID}}-shadow.priority': '9999',
        'traefik.http.routers.n8n-ci-marketplace.rule': 'Host(`${APP_DOMAIN}`)',
        'traefik.tcp.routers.{{CI_HUB_APP_ID}}.rule': 'HostSNI(`*`)',
        'com.example.team': 'web',
      },
    );

    expect(labels).toMatchObject({
      'traefik.http.routers.my-app-_user-side.rule': `(Host(\`\${APP_DOMAIN}\`) || Host(\`${ORIGIN}\`)) && PathPrefix(\`/side\`)`,
      'traefik.http.routers.my-app-_user-shadow.priority': '9999',
      'traefik.http.routers.my-app-_user.rule': `Host(\`${ORIGIN}\`)`,
      'traefik.http.routers.my-app-_user.service': 'my-app-_user',
      'com.example.team': 'web',
    });
    expect(labels).not.toHaveProperty('traefik.http.routers.my-app-_user-side.service');
    expect(labels).not.toHaveProperty('traefik.http.routers.my-app-_user-shadow.rule');
    expect(Object.keys(labels).filter((key) => key.includes('n8n') || key.startsWith('traefik.tcp.'))).toEqual([]);
  });

  it('keeps the Hub login on our routers when a manifest’s chain leaves it out', async () => {
    const labels = await labelsFor(
      { exposureMode: 'cloudflare', enableAuth: true },
      {
        'traefik.http.middlewares.{{CI_HUB_APP_ID}}-proto.headers.customrequestheaders.X-Forwarded-Proto': 'https',
        'traefik.http.routers.{{CI_HUB_APP_ID}}.middlewares': '{{CI_HUB_APP_ID}}-proto@docker',
        'traefik.http.routers.{{CI_HUB_APP_ID}}-insecure.middlewares': '{{CI_HUB_APP_ID}}-gzip@docker',
        // Traefik reads option names without regard to case, so this is the same chain.
        'traefik.http.routers.{{CI_HUB_APP_ID}}-insecure.MIDDLEWARES': 'ci-hub@docker,{{CI_HUB_APP_ID}}-proto@docker',
      },
    );

    expect(labels['traefik.http.routers.my-app-_user.middlewares']).toBe(
      'ci-hub-edge-headers@file,ci-hub@file,my-app-_user-proto@docker,ci-hub-app-starting@file',
    );
    // The Hub's forward auth under the Docker provider is the same login, so it isn't asked for twice.
    // The other spelling is folded into ours, the one key Traefik and TraefikConfigService both read.
    expect(labels['traefik.http.routers.my-app-_user-insecure.middlewares']).toBe(
      'ci-hub-edge-headers@file,ci-hub@file,my-app-_user-gzip@docker,my-app-_user-proto@docker,ci-hub-app-starting@file',
    );
    expect(labels).not.toHaveProperty('traefik.http.routers.my-app-_user-insecure.MIDDLEWARES');
  });

  // Skyvern, Snapify, Cap and others gate routers of their own with `ci-hub@docker`. The Hub's image
  // update leaves the Hub container's labels as the installed compose file had them, so that one
  // can lag the sign-in the Hub writes to dynamic.yml on every boot (CI-Engineering#510).
  it('gates a manifest’s own router with the sign-in the Hub writes itself', async () => {
    const labels = await labelsFor(
      { exposureMode: 'cloudflare', enableAuth: true },
      {
        'traefik.http.middlewares.{{CI_HUB_APP_ID}}-strip.stripprefix.prefixes': '/files',
        'traefik.http.routers.{{CI_HUB_APP_ID}}-files.rule': 'Host(`${APP_DOMAIN}`) && PathPrefix(`/files`)',
        'traefik.http.routers.{{CI_HUB_APP_ID}}-files.entrypoints': 'web',
        'traefik.http.routers.{{CI_HUB_APP_ID}}-files.service': '{{CI_HUB_APP_ID}}',
        'traefik.http.routers.{{CI_HUB_APP_ID}}-files.middlewares': '{{CI_HUB_APP_ID}}-strip@docker,ci-hub@docker',
      },
    );

    // At the head, behind the edge strip: a rewrite ahead of the login would change the request it sees.
    expect(labels['traefik.http.routers.my-app-_user-files.middlewares']).toBe(
      'ci-hub-edge-headers@file,ci-hub@file,my-app-_user-strip@docker,ci-hub-app-starting@file',
    );
    expect(Object.values(labels).some((value) => String(value).includes('ci-hub@docker'))).toBe(false);
  });

  // What an app saved before the label rules reaches the builder with: it leaves out both kinds and
  // says which.
  it('leaves out the Hub’s own labels and refused Traefik labels and logs each', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const labels = await labelsFor(
        { exposureMode: 'cloudflare', enableAuth: true },
        { 'traefik.docker.network': 'another_network', 'ci-hub.appurn': 'other-app:ci-marketplace', 'com.example.team': 'web' },
      );

      // The Hub's own value, not the app's.
      expect(labels['traefik.docker.network']).not.toBe('another_network');
      expect(labels['traefik.docker.network']).toMatch(/_network$/);
      expect(labels['ci-hub.appurn']).toBe('my-app:_user');
      expect(labels['com.example.team']).toBe('web');
      const logged = warn.mock.calls.map(([line]) => String(line));
      expect(logged).toEqual(
        expect.arrayContaining([
          expect.stringMatching(/label traefik\.docker\.network was left out \[CUSTOM_APP_ERROR_TRAEFIK_NETWORK_NOT_HUB\]/),
          expect.stringMatching(/label ci-hub\.appurn was left out \[CUSTOM_APP_ERROR_LABEL_RESERVED\]/),
        ]),
      );
    } finally {
      warn.mockRestore();
    }
  });

  it('keeps names that spell the app id out, as a compose written for this app may', async () => {
    const labels = await labelsFor(
      { exposureMode: 'local' },
      {
        'traefik.enable': true,
        'traefik.http.routers.my-app-_user-admin.rule': 'Host(`${APP_LOCAL_DOMAIN}`)',
        'traefik.http.routers.my-app-_user-admin.service': 'my-app-_user-admin',
        'traefik.http.services.my-app-_user-admin.loadbalancer.server.port': '8080',
      },
    );

    expect(labels).toMatchObject({
      'traefik.enable': true,
      'traefik.http.routers.my-app-_user-admin.rule': 'Host(`${APP_LOCAL_DOMAIN}`)',
      'traefik.http.routers.my-app-_user-admin.service': 'my-app-_user-admin',
      'traefik.http.services.my-app-_user-admin.loadbalancer.server.port': '8080',
    });
  });

  // The Hub pins Traefik to the app's own network, the one Traefik joins. An app's own pin may name that
  // network and no other: not a shared Hub network, which no app is on any more.
  it('keeps an app’s pin to its own network, and no other', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const own = {
        'traefik.enable': true,
        'traefik.http.routers.{{CI_HUB_APP_ID}}-lan.rule': 'Host(`${APP_LOCAL_DOMAIN}`)',
        'traefik.http.routers.{{CI_HUB_APP_ID}}-lan.entrypoints': 'web',
        'traefik.http.services.{{CI_HUB_APP_ID}}.loadbalancer.server.port': '80',
      };
      const pinned = await labelsFor({ exposureMode: 'local' }, { ...own, 'traefik.docker.network': 'my-app__user_network' });
      const hub = await labelsFor({ exposureMode: 'local' }, { ...own, 'traefik.docker.network': hubNetworkName() });
      const elsewhere = await labelsFor({ exposureMode: 'local' }, { ...own, 'traefik.docker.network': 'another-app_network' });

      expect(pinned['traefik.docker.network']).toBe('my-app__user_network');
      expect(pinned['traefik.http.routers.my-app-_user-lan.rule']).toBe('Host(`${APP_LOCAL_DOMAIN}`)');
      for (const labels of [hub, elsewhere]) {
        expect(labels).not.toHaveProperty('traefik.docker.network');
        expect(labels['traefik.http.routers.my-app-_user-lan.rule']).toBe('Host(`${APP_LOCAL_DOMAIN}`)');
      }
    } finally {
      warn.mockRestore();
    }
  });

  it('pins Traefik to the app’s own network on a route the Hub builds', async () => {
    const result = await new DockerComposeBuilder('ci.computer', 'ci.lan').getDockerCompose(
      [{ name: 'web', image: 'nginx:alpine', isMain: true, internalPort: 80 }],
      { exposureMode: 'cloudflare' },
      customUrn,
      subnet,
      'ci.computer',
      'ci.lan',
    );
    const { web } = yaml.parse(result).services;

    expect(web.labels['traefik.docker.network']).toBe('my-app__user_network');
    expect(Object.keys(web.networks)).toEqual(['my-app__user_network']);
  });

  // A router keeps all of its labels or none: the chain it asked for may hold the Hub login.
  it('leaves out the whole of a router whose chain it leaves out', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const labels = await labelsFor(
        { exposureMode: 'cloudflare', enableAuth: true },
        {
          'traefik.http.routers.{{CI_HUB_APP_ID}}-api.rule': 'Host(`${APP_LOCAL_DOMAIN}`) && PathPrefix(`/api`)',
          'traefik.http.routers.{{CI_HUB_APP_ID}}-api.entrypoints': 'web',
          'traefik.http.routers.my-app-_user-api.service': 'my-app-_user',
          'traefik.http.routers.{{CI_HUB_APP_ID}}-api.middlewares': 'ci-hub@file,authelia-ci-marketplace@docker',
          // On the Hub's router, only the app's labels go: the Hub's own keep it and its chain.
          'traefik.http.routers.{{CI_HUB_APP_ID}}.middlewares': 'ci-hub@file,authelia-ci-marketplace@docker',
          'traefik.http.routers.{{CI_HUB_APP_ID}}.rule': 'Host(`${APP_LOCAL_DOMAIN}`)',
        },
      );

      expect(Object.keys(labels).filter((key) => key.includes('-api'))).toEqual([]);
      expect(labels['traefik.http.routers.my-app-_user.rule']).toBe(`Host(\`${ORIGIN}\`)`);
      expect(labels['traefik.http.routers.my-app-_user.middlewares']).toBe('ci-hub-edge-headers@file,ci-hub@file,ci-hub-app-starting@file');
      expect(warn.mock.calls.map(([line]) => String(line))).toEqual(
        expect.arrayContaining([
          expect.stringMatching(
            /label traefik\.http\.routers\.my-app-_user-api\.service was left out \[CUSTOM_APP_ERROR_TRAEFIK_MIDDLEWARE_NOT_OWN on /,
          ),
        ]),
      );
    } finally {
      warn.mockRestore();
    }
  });

  // Traefik reads a router spelled two ways as one router and only one of its two chains.
  it('gives a router spelled in another case no second chain', async () => {
    const labels = await labelsFor(
      { exposureMode: 'cloudflare', enableAuth: true },
      { 'traefik.http.routers.MY-APP-_user.entrypoints': 'websecure' },
    );

    expect(
      Object.keys(labels)
        .filter((key) => key.toLowerCase().endsWith('.middlewares'))
        .sort(),
    ).toEqual([
      'traefik.http.routers.my-app-_user-insecure.middlewares',
      'traefik.http.routers.my-app-_user-sw-reset-insecure.middlewares',
      'traefik.http.routers.my-app-_user-sw-reset.middlewares',
      'traefik.http.routers.my-app-_user.middlewares',
    ]);
    expect(labels['traefik.http.routers.my-app-_user.middlewares']).toBe('ci-hub-edge-headers@file,ci-hub@file,ci-hub-app-starting@file');
  });
});

/*
 * An app's id is its name and its store's slug joined by a dash. Both may hold dashes. The same app
 * in stores `home` and `home-lab` is `app-home` and `app-home-lab`, so `{{CI_HUB_APP_ID}}-lab` from
 * `app-home` is the other app's main Traefik service. Traefik's Docker provider merges a service of
 * one name across containers. The builder gives each name to the app with the longest id that covers
 * it, among every app the Hub knows.
 */
describe('DockerComposeBuilder: a name that starts with this app’s id can be another app’s', () => {
  const ORIGIN = 'app-hub1-acme.ci.lan';

  const build = async (appUrn: ReturnType<typeof createAppUrn>, knownAppIds: string[] | undefined, extraLabels: Record<string, string | boolean>) => {
    const result = await new DockerComposeBuilder('ci.computer', 'ci.lan', true, knownAppIds ? { knownAppIds } : undefined).getDockerCompose(
      [{ name: 'web', image: 'nginx:alpine', isMain: true, internalPort: 80, extraLabels }],
      { exposureMode: 'cloudflare', enableAuth: true },
      appUrn,
      subnet,
      'ci.computer',
      'ci.lan',
      undefined,
      ORIGIN,
    );
    return yaml.parse(result).services.web.labels as Record<string, string | boolean>;
  };

  const reachingLabels = {
    'traefik.http.routers.{{CI_HUB_APP_ID}}-side.rule': 'Host(`${APP_DOMAIN}`) && PathPrefix(`/side`)',
    'traefik.http.routers.{{CI_HUB_APP_ID}}-side.service': '{{CI_HUB_APP_ID}}-lab',
    'traefik.http.services.{{CI_HUB_APP_ID}}-lab.loadbalancer.server.port': '80',
    'traefik.http.routers.{{CI_HUB_APP_ID}}-web.service': '{{CI_HUB_APP_ID}}-web',
    'traefik.http.services.{{CI_HUB_APP_ID}}-web.loadbalancer.server.port': '8080',
  };

  it('leaves out the labels that name the other app’s service and says whose they are', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const labels = await build(createAppUrn('app', 'home'), ['app-home', 'app-home-lab'], reachingLabels);

      expect(labels).toMatchObject({
        'traefik.http.routers.app-home-side.rule': `(Host(\`\${APP_DOMAIN}\`) || Host(\`${ORIGIN}\`)) && PathPrefix(\`/side\`)`,
        'traefik.http.routers.app-home-web.service': 'app-home-web',
        'traefik.http.services.app-home-web.loadbalancer.server.port': '8080',
        // The Hub's own route for the app is untouched.
        'traefik.http.routers.app-home.service': 'app-home',
        'traefik.http.services.app-home.loadbalancer.server.port': '80',
      });
      expect(labels).not.toHaveProperty('traefik.http.routers.app-home-side.service');
      expect(Object.keys(labels).filter((key) => key.includes('app-home-lab'))).toEqual([]);
      expect(warn.mock.calls.map(([line]) => String(line))).toEqual(
        expect.arrayContaining([
          expect.stringMatching(
            /label traefik\.http\.routers\.\{\{CI_HUB_APP_ID\}\}-side\.service was left out \[CUSTOM_APP_ERROR_TRAEFIK_SERVICE_NOT_OWN, it is app-home-lab's\]/,
          ),
          expect.stringMatching(/label traefik\.http\.services\.\{\{CI_HUB_APP_ID\}\}-lab\.loadbalancer\.server\.port was left out/),
        ]),
      );
    } finally {
      warn.mockRestore();
    }
  });

  it('keeps them without the other app’s id, as before', async () => {
    const labels = await build(createAppUrn('app', 'home'), undefined, reachingLabels);

    expect(labels['traefik.http.routers.app-home-side.service']).toBe('app-home-lab');
    expect(labels['traefik.http.services.app-home-lab.loadbalancer.server.port']).toBe('80');
  });

  it('leaves the app with the longer id all of its own names', async () => {
    const labels = await build(createAppUrn('app', 'home-lab'), ['app-home', 'app-home-lab'], {
      'traefik.http.routers.{{CI_HUB_APP_ID}}-web.rule': 'Host(`${APP_DOMAIN}`)',
      'traefik.http.routers.{{CI_HUB_APP_ID}}-web.service': '{{CI_HUB_APP_ID}}',
    });

    expect(labels).toMatchObject({
      // A rule on the address alone is left as written: the Hub's own route serves the address.
      'traefik.http.routers.app-home-lab-web.rule': 'Host(`${APP_DOMAIN}`)',
      'traefik.http.routers.app-home-lab-web.service': 'app-home-lab',
      'traefik.http.routers.app-home-lab.service': 'app-home-lab',
    });
  });

  it('leaves out a rule that names a host the Hub didn’t set for the app', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const result = await new DockerComposeBuilder('ci.computer', 'ci.lan', true, {
        knownAppIds: ['app-home'],
        hostVariables: ['APP_DOMAIN', 'APP_BASE_HOST'],
      }).getDockerCompose(
        [
          {
            name: 'web',
            image: 'nginx:alpine',
            isMain: true,
            internalPort: 80,
            extraLabels: {
              'traefik.http.routers.{{CI_HUB_APP_ID}}.rule': 'Host(`${APP_LOCAL_DOMAIN}`) || Host(`${APP_BASE_HOST}`)',
              'traefik.http.routers.{{CI_HUB_APP_ID}}-api.rule': 'Host(`${APP_DOMAIN}`) && PathPrefix(`/api`)',
            },
          },
        ],
        { exposureMode: 'cloudflare', enableAuth: true },
        createAppUrn('app', 'home'),
        subnet,
        'ci.computer',
        'ci.lan',
        undefined,
        ORIGIN,
      );
      const labels = yaml.parse(result).services.web.labels as Record<string, string | boolean>;

      // The Hub's own rule stays on its router.
      expect(labels['traefik.http.routers.app-home.rule']).toBe(`Host(\`${ORIGIN}\`)`);
      expect(labels['traefik.http.routers.app-home-api.rule']).toBe(`(Host(\`\${APP_DOMAIN}\`) || Host(\`${ORIGIN}\`)) && PathPrefix(\`/api\`)`);
      expect(warn.mock.calls.map(([line]) => String(line))).toEqual(
        expect.arrayContaining([
          expect.stringMatching(
            /label traefik\.http\.routers\.\{\{CI_HUB_APP_ID\}\}\.rule was left out \[CUSTOM_APP_ERROR_TRAEFIK_RULE_NOT_OWN_HOST\]/,
          ),
        ]),
      );
    } finally {
      warn.mockRestore();
    }
  });

  // A store whose slug splits an official app's id at a dash: app `app` in a store `ci` is `app-ci`.
  it('gives the official store app its names when another store’s app id begins them', async () => {
    const labels = await build(createAppUrn('app', 'ci'), ['app-ci', `app-${CI_MARKETPLACE_STORE_SLUG}`], {
      'traefik.http.routers.{{CI_HUB_APP_ID}}-marketplace-insecure.rule': 'Host(`${APP_DOMAIN}`)',
      'traefik.http.routers.{{CI_HUB_APP_ID}}-marketplace-insecure.priority': '9999',
    });

    expect(Object.keys(labels).filter((key) => key.includes('marketplace'))).toEqual([]);
  });
});

/*
 * #2623: a listing's routes for paths of its own (Koodo Reader's library server, Public Pool's API)
 * named the public address, which the Cloudflare tunnel never sends, so the app's web page answered
 * those paths. The ones on a service other than the main one weren't even loaded: Traefik reads no
 * container that doesn't ask for it.
 */
describe('DockerComposeBuilder: a listing’s own routes', () => {
  const ORIGIN = 'nginx-hub1-acme.ci.lan';
  const LIBRARY_RULE = 'Host(`${APP_DOMAIN}`) && (PathPrefix(`/upload`) || PathPrefix(`/opds`))';
  const API_RULE = 'Host(`${APP_DOMAIN}`) && PathPrefix(`/api`)';

  // Koodo Reader's shape: a second Traefik service on the main container, for its library server.
  const web: ServiceInput = {
    ...mainService,
    extraLabels: {
      'traefik.http.routers.{{CI_HUB_APP_ID}}-library.rule': LIBRARY_RULE,
      'traefik.http.routers.{{CI_HUB_APP_ID}}-library.entrypoints': 'web',
      'traefik.http.routers.{{CI_HUB_APP_ID}}-library.service': '{{CI_HUB_APP_ID}}-library',
      'traefik.http.services.{{CI_HUB_APP_ID}}-library.loadbalancer.server.port': '8080',
    },
  };
  // Public Pool's shape: its API is a service of its own.
  const api: ServiceInput = {
    name: 'api',
    image: 'api:latest',
    internalPort: 3334,
    extraLabels: {
      'traefik.http.routers.{{CI_HUB_APP_ID}}-api-insecure.rule': API_RULE,
      'traefik.http.routers.{{CI_HUB_APP_ID}}-api-insecure.entrypoints': 'web',
      'traefik.http.routers.{{CI_HUB_APP_ID}}-api-insecure.priority': '100',
      'traefik.http.routers.{{CI_HUB_APP_ID}}-api-insecure.middlewares': 'ci-hub@docker',
      'traefik.http.routers.{{CI_HUB_APP_ID}}-api-insecure.service': '{{CI_HUB_APP_ID}}-api',
      'traefik.http.services.{{CI_HUB_APP_ID}}-api.loadbalancer.server.port': '3334',
    },
  };
  const db: ServiceInput = { name: 'db', image: 'postgres:16' };

  const labelsFor = async (form: Record<string, unknown>, services: ServiceInput[] = [web, api, db]) => {
    const result = await new DockerComposeBuilder('ci.computer', 'ci.lan').getDockerCompose(
      services,
      form,
      urn,
      subnet,
      'ci.computer',
      'ci.lan',
      undefined,
      form.exposureMode === 'cloudflare' ? ORIGIN : undefined,
      form.exposureMode === 'cloudflare' ? 'nginx-hub1-acme.ci.computer' : undefined,
    );
    return yaml.parse(result).services as Record<string, { labels: Record<string, string | boolean> }>;
  };

  it('answers the host the tunnel sends on Public web as well as the public address', async () => {
    const services = await labelsFor({ exposureMode: 'cloudflare', enableAuth: true });

    // In parentheses, so the paths still bind to both hosts.
    expect(services.nginx?.labels['traefik.http.routers.nginx-store-id-library.rule']).toBe(
      `(Host(\`\${APP_DOMAIN}\`) || Host(\`${ORIGIN}\`)) && (PathPrefix(\`/upload\`) || PathPrefix(\`/opds\`))`,
    );
    expect(services.api?.labels['traefik.http.routers.nginx-store-id-api-insecure.rule']).toBe(
      `(Host(\`\${APP_DOMAIN}\`) || Host(\`${ORIGIN}\`)) && PathPrefix(\`/api\`)`,
    );
    // The Hub's own routes are as they were.
    expect(services.nginx?.labels['traefik.http.routers.nginx-store-id-insecure.rule']).toBe(`Host(\`${ORIGIN}\`)`);
    expect(services.nginx?.labels['traefik.http.routers.nginx-store-id-sw-reset-insecure.rule']).toBe(
      `Host(\`${ORIGIN}\`) && Path(\`/sw.js\`) && Header(\`Service-Worker\`, \`script\`)`,
    );
  });

  it('gives a rule on the base URL’s host and the quoted spelling the same', async () => {
    const services = await labelsFor({ exposureMode: 'cloudflare' }, [
      mainService,
      {
        ...api,
        extraLabels: {
          'traefik.http.routers.{{CI_HUB_APP_ID}}-api.rule': 'Host("${APP_BASE_HOST}") && PathPrefix("/api") && !PathPrefix(`/api/health`)',
          'traefik.http.routers.{{CI_HUB_APP_ID}}-lan.rule': 'Host(`${APP_LOCAL_DOMAIN}`) && PathPrefix(`/lan`)',
        },
      },
    ]);

    expect(services.api?.labels['traefik.http.routers.nginx-store-id-api.rule']).toBe(
      `(Host("\${APP_BASE_HOST}") || Host(\`${ORIGIN}\`)) && PathPrefix("/api") && !PathPrefix(\`/api/health\`)`,
    );
    // Already the host the tunnel sends.
    expect(services.api?.labels['traefik.http.routers.nginx-store-id-lan.rule']).toBe('Host(`${APP_LOCAL_DOMAIN}`) && PathPrefix(`/lan`)');
  });

  // Widened, each would answer every path of the address the Hub's own route serves, `/sw.js` too.
  it.each([
    ['all but a path', 'Host(`${APP_DOMAIN}`) && !PathPrefix(`/health`)'],
    ['a host-only branch', 'Host(`${APP_DOMAIN}`) || Host(`${APP_LOCAL_DOMAIN}`) && PathPrefix(`/api`)'],
    ['no path at all', 'Host(`${APP_DOMAIN}`) && Method(`GET`)'],
  ])('leaves a rule that keeps to no path of its own as written (%s)', async (_shape, rule) => {
    const services = await labelsFor({ exposureMode: 'cloudflare' }, [
      mainService,
      { ...api, extraLabels: { 'traefik.http.routers.{{CI_HUB_APP_ID}}-api.rule': rule } },
    ]);

    expect(services.api?.labels['traefik.http.routers.nginx-store-id-api.rule']).toBe(rule);
  });

  // Traefik would put both containers behind the app's own service, or drop it.
  it('keeps a service that defines one of the Hub’s names off Traefik', async () => {
    const services = await labelsFor({ exposureMode: 'cloudflare', enableAuth: true }, [
      mainService,
      {
        ...api,
        extraLabels: {
          'traefik.http.routers.{{CI_HUB_APP_ID}}-api.rule': API_RULE,
          'traefik.http.routers.{{CI_HUB_APP_ID}}-api.service': '{{CI_HUB_APP_ID}}',
          'traefik.http.services.{{CI_HUB_APP_ID}}.loadbalancer.server.port': '3334',
        },
      },
    ]);

    expect(services.api?.labels).not.toHaveProperty(['traefik.enable']);
  });

  // Kimai's and IPFS's shape. A longer rule there would outrank the service-worker reset routers.
  it('leaves a rule a manifest set on the Hub’s own routers as it is', async () => {
    const rule = 'Host(`${APP_LOCAL_DOMAIN}`) || Host(`${APP_BASE_HOST}`)';
    const services = await labelsFor({ exposureMode: 'cloudflare' }, [
      {
        ...mainService,
        extraLabels: { 'traefik.http.routers.{{CI_HUB_APP_ID}}.rule': rule, 'traefik.http.routers.{{CI_HUB_APP_ID}}-insecure.rule': rule },
      },
    ]);

    expect(services.nginx?.labels['traefik.http.routers.nginx-store-id.rule']).toBe(rule);
    expect(services.nginx?.labels['traefik.http.routers.nginx-store-id-insecure.rule']).toBe(rule);
  });

  it('lets Traefik read a service with routes of its own, behind the same login as the app', async () => {
    const services = await labelsFor({ exposureMode: 'cloudflare', enableAuth: true });

    expect(services.api?.labels['traefik.enable']).toBe(true);
    expect(services.api?.labels['traefik.http.routers.nginx-store-id-api-insecure.middlewares']).toBe(
      'ci-hub-edge-headers@file,ci-hub@file,nginx-store-id-public-host-side@docker,ci-hub-app-starting@file',
    );
    // A service with no route of its own stays out of Traefik: it would get a router on its name.
    expect(services.db?.labels).not.toHaveProperty(['traefik.enable']);
    expect(services.nginx?.labels['traefik.enable']).toBe(true);
  });

  // Its visitors go past Traefik to the main container, which the Private VPN finds by `traefik.enable`.
  it('turns nothing more on for the Private VPN, whose visitors never come through these routes', async () => {
    const services = await labelsFor({ exposureMode: 'tailscale', enableAuth: true });

    expect(services.api?.labels).not.toHaveProperty(['traefik.enable']);
    expect(services.db?.labels).not.toHaveProperty(['traefik.enable']);
    expect(services.nginx?.labels['traefik.enable']).toBe(true);
    // Still behind the login, should something turn Traefik on for it.
    expect(services.api?.labels['traefik.http.routers.nginx-store-id-api-insecure.middlewares']).toBe('ci-hub@file,ci-hub-app-starting@file');
  });

  // Most Traefik labels copied from elsewhere route a host and nothing else. Widened, such a router
  // would take the whole address from the Hub's route and outrank its service-worker reset (#2324).
  it('leaves a rule that names only the address as written', async () => {
    const hostOnly = {
      'traefik.http.routers.{{CI_HUB_APP_ID}}-web.rule': 'Host(`${APP_DOMAIN}`)',
      'traefik.http.routers.{{CI_HUB_APP_ID}}-both.rule': 'Host(`${APP_DOMAIN}`) || Host(`${APP_LOCAL_DOMAIN}`)',
      'traefik.http.routers.{{CI_HUB_APP_ID}}-root.rule': '(Host("${APP_BASE_HOST}") && PathPrefix(`/`))',
      'traefik.http.routers.{{CI_HUB_APP_ID}}-path.rule': 'Host(`${APP_DOMAIN}`) && PathPrefix(`/s`)',
    };
    const services = await labelsFor({ exposureMode: 'cloudflare', enableAuth: true }, [
      mainService,
      { ...api, extraLabels: { ...api.extraLabels, ...hostOnly } },
    ]);
    const labels = services.api?.labels ?? {};

    expect(labels['traefik.http.routers.nginx-store-id-web.rule']).toBe('Host(`${APP_DOMAIN}`)');
    expect(labels['traefik.http.routers.nginx-store-id-both.rule']).toBe('Host(`${APP_DOMAIN}`) || Host(`${APP_LOCAL_DOMAIN}`)');
    expect(labels['traefik.http.routers.nginx-store-id-root.rule']).toBe('(Host("${APP_BASE_HOST}") && PathPrefix(`/`))');
    // They answer no address of their own, so they don't say it, and keep the login all the same.
    expect(labels['traefik.http.routers.nginx-store-id-web.middlewares']).toBe('ci-hub-edge-headers@file,ci-hub@file,ci-hub-app-starting@file');
    // A path of its own is still a route of the app's.
    expect(labels['traefik.http.routers.nginx-store-id-path.rule']).toBe(`(Host(\`\${APP_DOMAIN}\`) || Host(\`${ORIGIN}\`)) && PathPrefix(\`/s\`)`);
    expect(labels['traefik.http.routers.nginx-store-id-path.middlewares']).toBe(
      'ci-hub-edge-headers@file,ci-hub@file,nginx-store-id-public-host-side@docker,ci-hub-app-starting@file',
    );
  });

  it('leaves the rules as written on the Private VPN, whose visitors never come through them', async () => {
    const services = await labelsFor({ exposureMode: 'tailscale', enableAuth: true });

    expect(services.nginx?.labels['traefik.http.routers.nginx-store-id-library.rule']).toBe(LIBRARY_RULE);
    expect(services.api?.labels['traefik.http.routers.nginx-store-id-api-insecure.rule']).toBe(API_RULE);
  });

  it('turns nothing on for an app on This machine only, which Traefik has no route of', async () => {
    const services = await labelsFor({ exposureMode: 'local' });

    expect(services.api?.labels).not.toHaveProperty(['traefik.enable']);
    expect(services.nginx?.labels).not.toHaveProperty(['traefik.enable']);
    expect(services.api?.labels['traefik.http.routers.nginx-store-id-api-insecure.rule']).toBe(API_RULE);
  });

  it('tells the service the public address only where the Hub has that middleware, and keeps its own chain after the login', async () => {
    const withChain: ServiceInput = {
      ...api,
      extraLabels: {
        ...api.extraLabels,
        'traefik.http.routers.{{CI_HUB_APP_ID}}-api-insecure.middlewares': '{{CI_HUB_APP_ID}}-strip@docker,ci-hub@docker',
        'traefik.http.middlewares.{{CI_HUB_APP_ID}}-strip.stripprefix.prefixes': '/api',
      },
    };
    const services = await labelsFor({ exposureMode: 'cloudflare', enableAuth: true }, [mainService, withChain]);
    expect(services.api?.labels['traefik.http.routers.nginx-store-id-api-insecure.middlewares']).toBe(
      'ci-hub-edge-headers@file,ci-hub@file,nginx-store-id-public-host-side@docker,nginx-store-id-strip@docker,ci-hub-app-starting@file',
    );

    // No public hostname, no `-public-host` middleware on the main container to name.
    const result = await new DockerComposeBuilder('ci.computer', 'ci.lan').getDockerCompose(
      [mainService, api],
      { exposureMode: 'cloudflare', enableAuth: true },
      urn,
      subnet,
      'ci.computer',
      'ci.lan',
      undefined,
      ORIGIN,
    );
    const labels = yaml.parse(result).services.api.labels as Record<string, string>;
    expect(labels['traefik.http.routers.nginx-store-id-api-insecure.rule']).toBe(
      `(Host(\`\${APP_DOMAIN}\`) || Host(\`${ORIGIN}\`)) && PathPrefix(\`/api\`)`,
    );
    expect(labels['traefik.http.routers.nginx-store-id-api-insecure.middlewares']).toBe(
      'ci-hub-edge-headers@file,ci-hub@file,ci-hub-app-starting@file',
    );
  });

  it('turns nothing on for Public web when the Hub built no route of the app', async () => {
    const result = await new DockerComposeBuilder('ci.computer', 'ci.lan').getDockerCompose(
      [mainService, api],
      { exposureMode: 'cloudflare' },
      urn,
      subnet,
    );
    const services = yaml.parse(result).services as Record<string, { labels: Record<string, string | boolean> }>;

    expect(services.nginx?.labels['traefik.enable']).toBe(false);
    expect(services.api?.labels).not.toHaveProperty(['traefik.enable']);
  });

  it('turns nothing on for a router with no rule, or for a service that says itself', async () => {
    const services = await labelsFor({ exposureMode: 'cloudflare' }, [
      mainService,
      { ...api, name: 'ruleless', extraLabels: { ...api.extraLabels, 'traefik.http.routers.{{CI_HUB_APP_ID}}-local.middlewares': 'ci-hub@file' } },
      { ...api, name: 'off', extraLabels: { ...api.extraLabels, 'traefik.enable': false } },
    ]);

    expect(services.ruleless?.labels).not.toHaveProperty(['traefik.enable']);
    expect(services.off?.labels['traefik.enable']).toBe(false);
  });

  // Traefik drops a router two containers define differently, and this one is the Hub's route of the app.
  it('turns nothing on for a service with a router of one of the Hub’s own names', async () => {
    const services = await labelsFor({ exposureMode: 'cloudflare', enableAuth: true }, [
      mainService,
      { ...api, extraLabels: { 'traefik.http.routers.{{CI_HUB_APP_ID}}-insecure.rule': 'Host(`${APP_LOCAL_DOMAIN}`) || Host(`${APP_BASE_HOST}`)' } },
    ]);

    expect(services.api?.labels).not.toHaveProperty(['traefik.enable']);
  });

  // No route of the Hub's on the main service, so no `-public-host` middleware for a router to name.
  it('changes nothing on Public web when the main service has no port for the Hub to route', async () => {
    const services = await labelsFor({ exposureMode: 'cloudflare', enableAuth: true }, [{ ...web, internalPort: undefined }, api]);

    expect(services.nginx?.labels['traefik.http.routers.nginx-store-id-library.rule']).toBe(LIBRARY_RULE);
    expect(services.nginx?.labels).not.toHaveProperty(['traefik.enable']);
    expect(services.api?.labels).not.toHaveProperty(['traefik.enable']);
    expect(JSON.stringify(services)).not.toContain('public-host');
  });

  // Traefik reads matcher names without regard to case, and the label check lets both through.
  it('gives a lower-case host() and the v2 HostHeader() the same', async () => {
    const services = await labelsFor({ exposureMode: 'cloudflare' }, [
      mainService,
      {
        ...api,
        extraLabels: {
          'traefik.http.routers.{{CI_HUB_APP_ID}}-api.rule': 'host(`${APP_DOMAIN}`) && PathPrefix(`/api`)',
          'traefik.http.routers.{{CI_HUB_APP_ID}}-v2.rule': 'HostHeader(`${APP_DOMAIN}`) && PathPrefix(`/v2`)',
        },
      },
    ]);

    expect(services.api?.labels['traefik.http.routers.nginx-store-id-api.rule']).toBe(
      `(host(\`\${APP_DOMAIN}\`) || Host(\`${ORIGIN}\`)) && PathPrefix(\`/api\`)`,
    );
    expect(services.api?.labels['traefik.http.routers.nginx-store-id-v2.rule']).toBe(
      `(HostHeader(\`\${APP_DOMAIN}\`) || Host(\`${ORIGIN}\`)) && PathPrefix(\`/v2\`)`,
    );
  });

  // The v2 rule syntax a router may ask for takes several hosts in one matcher.
  it('gives a matcher with several hosts, one of them the public address, the same', async () => {
    const services = await labelsFor({ exposureMode: 'cloudflare' }, [
      mainService,
      {
        ...api,
        extraLabels: {
          'traefik.http.routers.{{CI_HUB_APP_ID}}-api.rule': 'Host(`${APP_DOMAIN}`, `${APP_LOCAL_DOMAIN}`) && PathPrefix(`/api`)',
          'traefik.http.routers.{{CI_HUB_APP_ID}}-api.rulesyntax': 'v2',
          'traefik.http.routers.{{CI_HUB_APP_ID}}-lan.rule': 'Host(`${APP_LOCAL_DOMAIN}`, `${APP_LOCAL_DOMAIN}`) && PathPrefix(`/lan`)',
        },
      },
    ]);

    expect(services.api?.labels['traefik.http.routers.nginx-store-id-api.rule']).toBe(
      `(Host(\`\${APP_DOMAIN}\`, \`\${APP_LOCAL_DOMAIN}\`) || Host(\`${ORIGIN}\`)) && PathPrefix(\`/api\`)`,
    );
    expect(services.api?.labels['traefik.http.routers.nginx-store-id-lan.rule']).toBe(
      'Host(`${APP_LOCAL_DOMAIN}`, `${APP_LOCAL_DOMAIN}`) && PathPrefix(`/lan`)',
    );
  });

  // Traefik drops a router whose middleware is gone: Public Pool's API went down while its UI restarted.
  it('defines the copy of the public-host middleware on a service whose routes name it', async () => {
    const services = await labelsFor({ exposureMode: 'cloudflare', enableAuth: true });
    const definition = (labels: Record<string, string | boolean> = {}, name = 'public-host') =>
      Object.fromEntries(
        Object.entries(labels)
          .filter(([key]) => key.startsWith(`traefik.http.middlewares.nginx-store-id-${name}.`))
          .map(([key, value]) => [key.slice(`traefik.http.middlewares.nginx-store-id-${name}.`.length), value]),
      );

    expect(Object.keys(definition(services.nginx?.labels))).toHaveLength(3);
    expect(definition(services.api?.labels, 'public-host-side')).toEqual(definition(services.nginx?.labels));
    // The main service's own one stays on the main container only, so a user config there can't make the two differ.
    expect(definition(services.api?.labels)).toEqual({});
    expect(definition(services.nginx?.labels, 'public-host-side')).toEqual({});
    // Nothing for a service whose routes don't name it.
    expect(definition(services.db?.labels, 'public-host-side')).toEqual({});
  });

  it('copies a listing’s own value for the public-host middleware from the main service', async () => {
    const ownHost = {
      'traefik.http.middlewares.{{CI_HUB_APP_ID}}-public-host.headers.customrequestheaders.X-Forwarded-Host': '${APP_BASE_HOST}',
    };
    const services = await labelsFor({ exposureMode: 'cloudflare', enableAuth: true }, [
      { ...web, extraLabels: { ...web.extraLabels, ...ownHost } },
      api,
      {
        ...api,
        name: 'own',
        extraLabels: { ...api.extraLabels, 'traefik.http.middlewares.{{CI_HUB_APP_ID}}-public-host-side.headers.customrequestheaders.X-Own': 'yes' },
      },
    ]);
    const header = 'headers.customrequestheaders.X-Forwarded-Host';

    expect(services.nginx?.labels[`traefik.http.middlewares.nginx-store-id-public-host.${header}`]).toBe('${APP_BASE_HOST}');
    expect(services.api?.labels[`traefik.http.middlewares.nginx-store-id-public-host-side.${header}`]).toBe('${APP_BASE_HOST}');
    // A service that defines the copy itself keeps what it has.
    expect(services.own?.labels).not.toHaveProperty([`traefik.http.middlewares.nginx-store-id-public-host-side.${header}`]);
    expect(services.own?.labels['traefik.http.middlewares.nginx-store-id-public-host-side.headers.customrequestheaders.X-Own']).toBe('yes');
  });
});

// Traefik makes a router of its own for a container it reads that declares none, and none of the
// Hub's middlewares is on it. An app saved before a save refused that reaches the builder with it.
describe('DockerComposeBuilder: Traefik on for a service with no router of its own', () => {
  const customUrn = createAppUrn('probe', '_user');
  const ORIGIN = 'probe-hub1-acme.ci.lan';
  const PORT = 'traefik.http.services.{{CI_HUB_APP_ID}}-extra.loadbalancer.server.port';
  const web: ServiceInput = { name: 'web', image: 'nginx:alpine', isMain: true, internalPort: 80 };
  const extra = (extraLabels: Record<string, string | boolean>): ServiceInput => ({ name: 'extra', image: 'nginx:alpine', extraLabels });

  const build = async (form: Record<string, unknown>, services: ServiceInput[]) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const result = await new DockerComposeBuilder('ci.computer', 'ci.lan').getDockerCompose(
        services,
        form,
        customUrn,
        subnet,
        'ci.computer',
        'ci.lan',
        undefined,
        form.exposureMode === 'cloudflare' ? ORIGIN : undefined,
        form.exposureMode === 'cloudflare' ? 'probe-hub1-acme.ci.computer' : undefined,
      );
      const labels = yaml.parse(result).services as Record<string, { labels: Record<string, string | boolean> }>;
      return { labels, logged: warn.mock.calls.map(([line]) => String(line)) };
    } finally {
      warn.mockRestore();
    }
  };

  const leftOut = (service: string, label: string) =>
    expect.stringMatching(
      new RegExp(`service "${service}": label ${label.replace(/\./g, '\\.')} was left out \\[CUSTOM_APP_ERROR_TRAEFIK_ENABLE_WITHOUT_ROUTER\\]`),
    );

  it.each([['cloudflare'], ['tailscale'], ['local']])('leaves it off Traefik on %s and says so in the log', async (exposureMode) => {
    const { labels, logged } = await build({ exposureMode, enableAuth: true }, [web, extra({ 'traefik.enable': true, [PORT]: '80' })]);

    expect(labels.extra?.labels).not.toHaveProperty(['traefik.enable']);
    expect(labels.extra?.labels['traefik.http.services.probe-_user-extra.loadbalancer.server.port']).toBe('80');
    expect(logged).toEqual(expect.arrayContaining([leftOut('extra', 'traefik.enable')]));
  });

  it('keeps the main service’s own routes behind the login', async () => {
    const { labels } = await build({ exposureMode: 'cloudflare', enableAuth: true }, [web, extra({ 'traefik.enable': true, [PORT]: '80' })]);

    expect(labels.web?.labels['traefik.enable']).toBe(true);
    expect(labels.web?.labels['traefik.http.routers.probe-_user-insecure.middlewares']).toBe(
      'ci-hub-edge-headers@file,ci-hub@file,probe-_user-public-host@docker,ci-hub-app-starting@file',
    );
  });

  // On This machine only the Hub declares no router for the main service either.
  it('leaves the main service off Traefik on This machine only', async () => {
    const { labels, logged } = await build({ exposureMode: 'local', enableAuth: true }, [{ ...web, extraLabels: { 'traefik.enable': 'true' } }]);

    expect(labels.web?.labels).not.toHaveProperty(['traefik.enable']);
    expect(logged).toEqual(expect.arrayContaining([leftOut('web', 'traefik.enable')]));
  });

  it('keeps the Hub’s own switch on the main service on Public web', async () => {
    const { labels } = await build({ exposureMode: 'cloudflare', enableAuth: true }, [{ ...web, extraLabels: { 'traefik.enable': true } }]);

    expect(labels.web?.labels['traefik.enable']).toBe(true);
    expect(labels.web?.labels['traefik.http.routers.probe-_user.rule']).toBe(`Host(\`${ORIGIN}\`)`);
  });

  it('leaves it off when every router the service declares is left out', async () => {
    const { labels, logged } = await build({ exposureMode: 'cloudflare', enableAuth: true }, [
      web,
      extra({ 'traefik.enable': true, 'traefik.http.routers.extra.rule': 'Host(`${APP_DOMAIN}`)', [PORT]: '80' }),
    ]);

    expect(labels.extra?.labels).not.toHaveProperty(['traefik.enable']);
    expect(logged).toEqual(expect.arrayContaining([leftOut('extra', 'traefik.enable')]));
  });

  // The whole router goes with a chain that is left out, which the label check alone can't see.
  it('leaves it off when the service’s only router loses its chain', async () => {
    const { labels, logged } = await build({ exposureMode: 'cloudflare', enableAuth: true }, [
      web,
      extra({
        'traefik.enable': true,
        'traefik.http.routers.{{CI_HUB_APP_ID}}-extra.rule': 'Host(`${APP_DOMAIN}`) && PathPrefix(`/x`)',
        'traefik.http.routers.{{CI_HUB_APP_ID}}-extra.middlewares': 'n8n-ci-marketplace-auth@docker',
        [PORT]: '80',
      }),
    ]);

    expect(Object.keys(labels.extra?.labels ?? {}).filter((key) => key.includes('routers.'))).toEqual([]);
    expect(labels.extra?.labels).not.toHaveProperty(['traefik.enable']);
    expect(logged).toEqual(expect.arrayContaining([leftOut('extra', 'traefik.enable')]));
  });

  it('keeps it for a service with a route of its own, behind the login', async () => {
    const { labels } = await build({ exposureMode: 'cloudflare', enableAuth: true }, [
      web,
      extra({
        'traefik.enable': true,
        'traefik.http.routers.{{CI_HUB_APP_ID}}-extra.rule': 'Host(`${APP_DOMAIN}`) && PathPrefix(`/x`)',
        [PORT]: '80',
      }),
    ]);

    expect(labels.extra?.labels['traefik.enable']).toBe(true);
    expect(labels.extra?.labels['traefik.http.routers.probe-_user-extra.middlewares']).toBe(
      'ci-hub-edge-headers@file,ci-hub@file,probe-_user-public-host-side@docker,ci-hub-app-starting@file',
    );
  });

  // Traefik gives it its default rule. The router keeps the chain, the Hub login first.
  it('keeps it for a router with no rule, which still gets the login', async () => {
    const { labels } = await build({ exposureMode: 'cloudflare', enableAuth: true }, [
      web,
      extra({ 'traefik.enable': true, 'traefik.http.routers.{{CI_HUB_APP_ID}}-extra.entrypoints': 'web', [PORT]: '80' }),
    ]);

    expect(labels.extra?.labels['traefik.enable']).toBe(true);
    expect(labels.extra?.labels['traefik.http.routers.probe-_user-extra.middlewares']).toBe(
      'ci-hub-edge-headers@file,ci-hub@file,ci-hub-app-starting@file',
    );
  });
});
