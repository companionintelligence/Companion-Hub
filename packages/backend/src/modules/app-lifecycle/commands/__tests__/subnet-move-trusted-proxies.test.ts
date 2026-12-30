import type { ModuleRef } from '@nestjs/core';
import type { AppUrn } from '@ci-hub/common/types';
import type Dockerode from 'dockerode';
import { describe, expect, it, vi } from 'vitest';
import { mock, mockDeep } from 'vitest-mock-extended';
import { ConfigurationService } from '@/core/config/configuration.service';
import type { FilesystemService } from '@/core/filesystem/filesystem.service';
import { LoggerService } from '@/core/logger/logger.service';
import type { PortalClientService } from '@/core/portal/portal-client.service';
import type { ApiKeyService } from '@/modules/api-keys/api-key.service';
import { KeptAppDataService } from '@/modules/app-lifecycle/kept-app-data.service';
import { AppFilesManager } from '@/modules/apps/app-files-manager';
import { AppHelpers } from '@/modules/apps/app.helpers';
import { AppsRepository } from '@/modules/apps/apps.repository';
import { DockerService } from '@/modules/docker/docker.service';
import { EnvUtils } from '@/modules/env/env.utils';
import type { InferenceEnvResolver } from '@/modules/inference/inference-env-resolver';
import { MarketplaceService } from '@/modules/marketplace/marketplace.service';
import type { MemoryConnectionService } from '@/modules/memory-connect/memory-connection.service';
import { traefikAddressOnAppSubnet } from '@/modules/network/app-network-addresses';
import { PortManagerService, type PortAllocation } from '@/modules/network/port-manager.service';
import { ProxyTrustService } from '@/modules/network/proxy-trust.service';
import { SubnetManagerService } from '@/modules/network/subnet-manager.service';
import type { AppEventFormInput } from '@/modules/queue/entities/app-events';
import type { DeviceRegistrationRepository } from '@/modules/registration/device-registration.repository';
import type { RegistrationService } from '@/modules/registration/registration.service';
import type { FederatedIdentityRepository } from '@/modules/user/federated-identity.repository';
import type { UserRepository } from '@/modules/user/user.repository';
import { InstallAppCommand } from '../install-app-command';
import { RestartAppCommand } from '../restart-app-command';
import { StartAppCommand } from '../start-app-command';

// An installed compose is read with parseInstalledComposeJson: one stub stands for both parses.
vi.mock('@ci-hub/common/schemas', async (importOriginal) => {
  const parse = vi.fn().mockReturnValue({ services: [], overrides: [] });
  return { ...((await importOriginal()) as object), parseComposeJson: parse, parseInstalledComposeJson: parse };
});

const APP = 'test-app:test-store' as AppUrn;
/** The hops every app trusts besides Traefik's address on its own network. */
const EDGE = ['10.128.0.3/32', '10.128.0.4/32'];
const SUBNETS = ['10.128.10.0/24', '10.128.11.0/24', '10.128.12.0/24'] as const;
const [FIRST, SECOND, THIRD] = SUBNETS;
const trustedOn = (subnet: string) => [...EDGE, `${traefikAddressOnAppSubnet(subnet)}/32`].join(',');

const OVERLAP = 'Error response from daemon: invalid pool request: Pool overlaps with other one on this address space';
const portTaken = (port: number) => `Error response from daemon: failed to bind host port 127.0.0.1:${port}/tcp: address already in use`;

/**
 * An installed app on a Hub whose commands, env generation and compose generation are real, over an
 * in-memory app.env, compose file, app row and subnet allocator. `refusals` are what Docker answers the
 * next `compose up`s with.
 */
function createHub(row: { subnet: string | null; status: string }) {
  const app = { id: 1, port: 8080, config: {} as Record<string, unknown>, ...row };
  const files = mock<AppFilesManager>();
  const disk = { appEnv: '', compose: '' };
  const ups: Array<{ network: string | undefined; env: Map<string, string> }> = [];
  const refusals: string[] = [];
  const envUtils = new EnvUtils();

  files.getInstalledAppInfo.mockResolvedValue({
    id: 'test-app',
    name: 'Test App',
    version: '1.0.0',
    port: 8080,
    categories: [],
    form_fields: [{ type: 'app_base_url', label: 'Site URL', env_variable: 'SITE_URL' }],
  } as never);
  files.getAppEnv.mockImplementation(async () => ({ path: '/tmp/app-data/test-store/test-app/app.env', content: disk.appEnv }));
  files.writeAppEnv.mockImplementation(async (_urn, content) => {
    disk.appEnv = content;
  });
  files.getDockerComposeJson.mockResolvedValue({ content: {}, path: '/tmp/docker-compose.json' });
  files.writeDockerComposeYml.mockImplementation(async (_urn, yml) => {
    disk.compose = yml;
  });

  const subnets = mock<SubnetManagerService>();
  subnets.allocateSubnet.mockImplementation(async (_urn, _retry, exclude = []) => {
    app.subnet ??= SUBNETS.find((subnet) => !exclude.includes(subnet)) ?? null;
    return app.subnet as string;
  });
  subnets.releaseSubnet.mockImplementation(async () => {
    app.subnet = null;
  });
  subnets.listOccupiedSubnets.mockResolvedValue([]);

  const apps = mock<AppsRepository>();
  apps.getApps.mockResolvedValue([]);
  apps.getAppByUrn.mockImplementation(async () => ({ ...app }) as never);
  apps.updateAppById.mockImplementation(async (_id, changes) => Object.assign(app, changes) as never);

  const settings = {
    internalIp: '127.0.0.1',
    envFilePath: '/data/.env',
    rootFolderHost: '/opt/ci-hub',
    domain: 'test.local',
    localDomain: 'local',
    architecture: 'amd64',
    directories: { dataDir: '/data', appDataDir: '/tmp/app-data' },
    userSettings: { domain: 'test.local', localDomain: 'local' },
  };
  const config = mock<ConfigurationService>();
  config.getConfig.mockReturnValue(settings as never);
  config.get.mockImplementation(((key: keyof typeof settings) => settings[key]) as never);

  const proxyTrust = mock<ProxyTrustService>();
  proxyTrust.appTrustedProxyCidrs.mockImplementation((subnet) => [...EDGE, ...(subnet ? [`${traefikAddressOnAppSubnet(subnet)}/32`] : [])]);

  const docker = mock<DockerService>();
  docker.composeApp.mockImplementation(async (_urn, command) => {
    if (command.startsWith('up')) {
      ups.push({ network: /10\.128\.\d+\.0\/24/.exec(disk.compose)?.[0], env: envUtils.envStringToMap(disk.appEnv) });
      const refusal = refusals.shift();
      if (refusal) {
        throw new Error(refusal);
      }
    }
    return undefined as never;
  });
  docker.waitForManagedAppContainersReady.mockResolvedValue({ ok: true, message: 'All containers came up' } as never);

  const marketplace = mock<MarketplaceService>();
  marketplace.listedAppUrns.mockResolvedValue([]);
  marketplace.getDockerComposeJson.mockResolvedValue({ content: {}, path: '/tmp/docker-compose.json' });

  const ports = mock<PortManagerService>();
  ports.allocatePorts.mockResolvedValue([]);
  ports.moveMainPort.mockResolvedValue({ hostPort: 10000, containerPort: 8080 } as PortAllocation);

  const logger = mockDeep<LoggerService>();
  const providers = new Map<unknown, unknown>([
    [AppFilesManager, files],
    [AppsRepository, apps],
    [ConfigurationService, config],
    [DockerService, docker],
    [EnvUtils, envUtils],
    [KeptAppDataService, { claimForInstall: async () => [] }],
    [LoggerService, logger],
    [MarketplaceService, marketplace],
    [PortManagerService, ports],
    [ProxyTrustService, proxyTrust],
    [SubnetManagerService, subnets],
  ]);
  const moduleRef = { get: vi.fn((token: unknown) => providers.get(token) ?? mock()) } as unknown as ModuleRef;
  providers.set(
    AppHelpers,
    new AppHelpers(
      files,
      apps,
      config,
      mock<FilesystemService>(),
      envUtils,
      logger,
      mock<DeviceRegistrationRepository>(),
      mock<RegistrationService>(),
      mock<InferenceEnvResolver>(),
      mock<ApiKeyService>(),
      mock<MemoryConnectionService>(),
      mock<PortalClientService>(),
      moduleRef,
      mock<UserRepository>(),
      mock<FederatedIdentityRepository>(),
    ),
  );

  const dockerode = mock<Dockerode>();
  dockerode.pruneContainers.mockResolvedValue({ ContainersDeleted: [], SpaceReclaimed: 0 } as never);

  return { moduleRef, dockerode, files, disk, ups, refusals, envUtils };
}

/** What each `compose up` ran with: the subnet the compose file puts the app on, and the proxies app.env tells it to trust. */
const upsSeen = (hub: ReturnType<typeof createHub>) => hub.ups.map(({ network, env }) => [network, env.get('HUB_TRUSTED_PROXY_CIDRS')]);

describe('an app that a network overlap moves to another subnet', () => {
  const form: AppEventFormInput = { exposureMode: 'local', openPort: true, skipPull: true };

  it.each([
    { command: 'start', Command: StartAppCommand, row: { subnet: FIRST, status: 'starting' } },
    { command: 'restart', Command: RestartAppCommand, row: { subnet: FIRST, status: 'restarting' } },
    { command: 'install', Command: InstallAppCommand, row: { subnet: null, status: 'installing' } },
  ])("on $command, runs with Traefik's address on the subnet it moved to as the proxy it trusts", async ({ Command, row }) => {
    const hub = createHub(row);
    hub.refusals.push(OVERLAP);

    const result = await new Command(hub.moduleRef, hub.dockerode).execute(APP, { ...form });

    expect(result).toMatchObject({ success: true });
    expect(upsSeen(hub)).toEqual([
      [FIRST, trustedOn(FIRST)],
      [SECOND, trustedOn(SECOND)],
    ]);
  });

  it('follows every further move within the same command', async () => {
    const hub = createHub({ subnet: FIRST, status: 'starting' });
    hub.refusals.push(OVERLAP, OVERLAP);

    const result = await new StartAppCommand(hub.moduleRef, hub.dockerode).execute(APP, { ...form });

    expect(result).toMatchObject({ success: true });
    expect(upsSeen(hub)).toEqual([
      [FIRST, trustedOn(FIRST)],
      [SECOND, trustedOn(SECOND)],
      [THIRD, trustedOn(THIRD)],
    ]);
  });

  // The move off a refused port rewrites the base URLs in app.env and on the row, not in the form this run
  // holds, so writing the whole env from that form again would bring the old port back.
  it('keeps a host port the same command moved the app to before the overlap', async () => {
    const hub = createHub({ subnet: FIRST, status: 'starting' });
    hub.refusals.push(portTaken(8080), OVERLAP);

    const result = await new StartAppCommand(hub.moduleRef, hub.dockerode).execute(APP, {
      ...form,
      port: 8080,
      SITE_URL: 'http://localhost:8080',
    });

    expect(result).toMatchObject({ success: true });
    const lastRun = hub.ups.at(-1);
    expect(lastRun?.network).toBe(SECOND);
    expect(Object.fromEntries(lastRun?.env ?? [])).toMatchObject({
      APP_PORT: '10000',
      SITE_URL: 'http://localhost:10000',
      HUB_TRUSTED_PROXY_CIDRS: trustedOn(SECOND),
    });
  });

  it('changes only the trusted proxies in an app.env a start was asked to keep', async () => {
    const hub = createHub({ subnet: FIRST, status: 'starting' });
    const kept = (subnet: string) =>
      ['# by hand', 'APP_PORT=8080', `HUB_TRUSTED_PROXY_CIDRS=${trustedOn(subnet)}`, 'EMPTY=', 'EDITED=kept'].join('\n');
    hub.disk.appEnv = kept(FIRST);
    hub.refusals.push(OVERLAP);

    const result = await new StartAppCommand(hub.moduleRef, hub.dockerode).execute(APP, { ...form, skipEnv: true });

    expect(result).toMatchObject({ success: true });
    expect(hub.disk.appEnv).toBe(kept(SECOND));
  });
});
