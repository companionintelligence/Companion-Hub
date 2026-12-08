import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mock } from 'vitest-mock-extended';
import { LoggerService } from '@/core/logger/logger.service';
import { DockerService } from '../docker.service';

/*
 * A cancelled install runs `compose down`, then asks for what Docker still has of the app. Killing `compose up`
 * stops the client, not the engine, so a container create it had sent can land after `down` listed the project.
 */

const APP_URN = 'kimai:ci-marketplace' as never;
const PROJECT_FILTER = { label: ['com.docker.compose.project=kimai_ci-marketplace'] };

type Container = { Id: string; Names: string[]; State: string };

describe('DockerService.removeAppLeftovers', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  /** An engine that holds `containers` and `volumes` and drops what is removed. `arrive` runs before each listing. */
  const setup = ({ arrive = () => undefined }: { arrive?: (look: number) => void } = {}) => {
    const containers = new Map<string, Container>();
    const volumes = new Set<string>();
    const removeContainer = vi.fn(async (id: string, _options: unknown) => {
      if (!containers.delete(id)) throw new Error(`(HTTP code 404) no such container - No such container: ${id}`);
    });
    const removeVolume = vi.fn(async (name: string) => {
      if ([...containers.values()].length > 0) throw new Error(`(HTTP code 409) volume is in use - [${[...containers.keys()][0]}]`);
      if (!volumes.delete(name)) throw new Error(`(HTTP code 404) no such volume - get ${name}: no such volume`);
    });
    let looks = 0;
    const docker = {
      listContainers: vi.fn(async () => {
        arrive(looks++);
        return [...containers.values()];
      }),
      listVolumes: vi.fn(async () => ({ Volumes: [...volumes].map((Name) => ({ Name })) })),
      getContainer: vi.fn((id: string) => ({ remove: (options: unknown) => removeContainer(id, options) })),
      getVolume: vi.fn((name: string) => ({ remove: () => removeVolume(name) })),
    };
    const logger = mock<LoggerService>();
    const dockerReadFacade = { getComposeProjectName: (appUrn: string) => String(appUrn).replace(':', '_') };
    const service = new DockerService(logger, mock(), mock(), mock(), mock(), docker as never, dockerReadFacade as never);
    const run = async (options: { volumes: boolean }) => {
      const result = service.removeAppLeftovers(APP_URN, options);
      // Handled here so a rejection does not count as unhandled while the timers run; the caller still sees it.
      result.catch(() => undefined);
      await vi.runAllTimersAsync();
      return result;
    };
    return { containers, volumes, docker, logger, removeContainer, removeVolume, run };
  };

  const dbContainer: Container = { Id: 'c0ffee000001', Names: ['/kimai_ci-marketplace-kimai-db-1'], State: 'created' };

  it('removes a container that lands after compose down, then the volume it held', async () => {
    const engine = setup();
    engine.volumes.add('kimai_ci-marketplace_data-db');
    engine.containers.set(dbContainer.Id, dbContainer);

    const left = await engine.run({ volumes: true });

    expect(left).toEqual({ containers: [], volumes: [] });
    expect(engine.removeContainer).toHaveBeenCalledWith(dbContainer.Id, { force: true, v: true });
    expect(engine.removeVolume).toHaveBeenCalledWith('kimai_ci-marketplace_data-db');
    expect(engine.docker.listContainers).toHaveBeenCalledWith({ all: true, filters: PROJECT_FILTER });
    expect(engine.docker.listVolumes).toHaveBeenCalledWith({ filters: PROJECT_FILTER });
    expect(engine.logger.info).toHaveBeenCalledWith(expect.stringContaining('Removed container kimai_ci-marketplace-kimai-db-1 (created)'));
  });

  it('waits for a create still under way and removes what it brings', async () => {
    // Nothing on the first look; the engine finishes the create while the Hub waits.
    const engine = setup({
      arrive: (look) => {
        if (look === 1) {
          engine.containers.set(dbContainer.Id, dbContainer);
          engine.volumes.add('kimai_ci-marketplace_data-db');
        }
      },
    });

    const left = await engine.run({ volumes: true });

    expect(left).toEqual({ containers: [], volumes: [] });
    expect(engine.removeContainer).toHaveBeenCalledWith(dbContainer.Id, { force: true, v: true });
    expect(engine.volumes.size).toBe(0);
  });

  it('leaves the volumes alone when the app had them before', async () => {
    const engine = setup();
    engine.volumes.add('kimai_ci-marketplace_data-db');
    engine.containers.set(dbContainer.Id, dbContainer);

    const left = await engine.run({ volumes: false });

    expect(left).toEqual({ containers: [], volumes: [] });
    expect(engine.docker.listVolumes).not.toHaveBeenCalled();
    expect(engine.removeVolume).not.toHaveBeenCalled();
    expect(engine.volumes.has('kimai_ci-marketplace_data-db')).toBe(true);
  });

  it('names what is still there after the last look', async () => {
    const engine = setup();
    engine.containers.set(dbContainer.Id, dbContainer);
    engine.volumes.add('kimai_ci-marketplace_data-db');
    engine.removeContainer.mockRejectedValue(new Error('(HTTP code 500) server error - could not kill: permission denied'));

    const left = await engine.run({ volumes: true });

    expect(left).toEqual({ containers: ['kimai_ci-marketplace-kimai-db-1'], volumes: ['kimai_ci-marketplace_data-db'] });
    expect(engine.removeContainer).toHaveBeenCalledTimes(3);
    expect(engine.logger.warn).toHaveBeenCalledWith(expect.stringContaining('Could not remove container kimai_ci-marketplace-kimai-db-1'));
  });

  it('counts a container that is already gone as removed', async () => {
    const engine = setup();
    engine.docker.listContainers.mockResolvedValueOnce([dbContainer]);

    const left = await engine.run({ volumes: true });

    expect(left).toEqual({ containers: [], volumes: [] });
    expect(engine.logger.warn).not.toHaveBeenCalled();
  });

  it('stops after the first quiet look', async () => {
    const engine = setup();

    const left = await engine.run({ volumes: true });

    expect(left).toEqual({ containers: [], volumes: [] });
    expect(engine.docker.listContainers).toHaveBeenCalledTimes(2);
  });

  it('throws when Docker cannot be asked', async () => {
    const engine = setup();
    engine.docker.listContainers.mockRejectedValue(new Error('connect ENOENT /var/run/docker.sock'));

    await expect(engine.run({ volumes: true })).rejects.toThrow('ENOENT');
  });
});
