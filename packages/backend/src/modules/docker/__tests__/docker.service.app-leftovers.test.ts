import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mock } from 'vitest-mock-extended';
import { AppCommandDeadline } from '@/common/helpers/app-command-deadline';
import { LoggerService } from '@/core/logger/logger.service';
import { DockerService } from '../docker.service';

/*
 * A cancelled install runs `compose down`, then asks for what Docker still has of the app. Killing `compose up`
 * stops the client, not the engine, so a container create it had sent can land after `down` listed the project.
 */

const APP_URN = 'kimai:ci-marketplace' as never;
const PROJECT_FILTER = { label: ['com.docker.compose.project=kimai_ci-marketplace'] };
const SIGNAL = expect.any(AbortSignal);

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
    const removeVolume = vi.fn(async (name: string, _options?: unknown) => {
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
      getVolume: vi.fn((name: string) => ({ remove: (options: unknown) => removeVolume(name, options) })),
    };
    const logger = mock<LoggerService>();
    const dockerReadFacade = { getComposeProjectName: (appUrn: string) => String(appUrn).replace(':', '_') };
    const service = new DockerService(logger, mock(), mock(), mock(), mock(), docker as never, dockerReadFacade as never);
    const run = async (options: { volumes: boolean; deadline?: AppCommandDeadline }) => {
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
    expect(engine.removeContainer).toHaveBeenCalledWith(dbContainer.Id, { force: true, v: true, abortSignal: SIGNAL });
    expect(engine.removeVolume).toHaveBeenCalledWith('kimai_ci-marketplace_data-db', { abortSignal: SIGNAL });
    expect(engine.docker.listContainers).toHaveBeenCalledWith({ all: true, filters: PROJECT_FILTER, abortSignal: SIGNAL });
    expect(engine.docker.listVolumes).toHaveBeenCalledWith({ filters: PROJECT_FILTER, abortSignal: SIGNAL });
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
    expect(engine.removeContainer).toHaveBeenCalledWith(dbContainer.Id, expect.objectContaining({ force: true, v: true }));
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

  it('names what is still there after the last removal', async () => {
    const engine = setup();
    engine.containers.set(dbContainer.Id, dbContainer);
    engine.volumes.add('kimai_ci-marketplace_data-db');
    engine.removeContainer.mockRejectedValue(new Error('(HTTP code 500) server error - could not kill: permission denied'));

    const left = await engine.run({ volumes: true });

    expect(left).toEqual({ containers: ['kimai_ci-marketplace-kimai-db-1'], volumes: ['kimai_ci-marketplace_data-db'] });
    // Three passes, then one more try at what the third look found.
    expect(engine.removeContainer).toHaveBeenCalledTimes(4);
    expect(engine.logger.warn).toHaveBeenCalledWith(expect.stringContaining('Could not remove container kimai_ci-marketplace-kimai-db-1'));
  });

  it('removes what the final look finds and reports only what an immediate look still lists', async () => {
    const engine = setup();
    engine.containers.set(dbContainer.Id, dbContainer);
    engine.volumes.add('kimai_ci-marketplace_data-db');
    // Docker refuses the first three removals and takes the fourth.
    const busy = new Error('(HTTP code 409) conflict - removal of container c0ffee000001 is already in progress');
    engine.removeContainer.mockRejectedValueOnce(busy).mockRejectedValueOnce(busy).mockRejectedValueOnce(busy);
    const started = Date.now();

    const left = await engine.run({ volumes: true });

    expect(left).toEqual({ containers: [], volumes: [] });
    expect(engine.containers.size).toBe(0);
    expect(engine.volumes.size).toBe(0);
    expect(engine.removeContainer).toHaveBeenCalledTimes(4);
    expect(engine.docker.listContainers).toHaveBeenCalledTimes(5);
    // The look after the last removal comes at once: three waits, not four.
    expect(Date.now() - started).toBe(6_000);
  });

  it('counts a container that is already gone as removed', async () => {
    const engine = setup();
    engine.docker.listContainers.mockResolvedValueOnce([dbContainer]);

    const left = await engine.run({ volumes: true });

    expect(left).toEqual({ containers: [], volumes: [] });
    expect(engine.logger.warn).not.toHaveBeenCalled();
  });

  it('waits once and looks again even when the first look finds nothing', async () => {
    const engine = setup();
    const started = Date.now();

    const left = await engine.run({ volumes: true });

    expect(left).toEqual({ containers: [], volumes: [] });
    expect(engine.docker.listContainers).toHaveBeenCalledTimes(2);
    expect(Date.now() - started).toBe(2_000);
  });

  it('throws when Docker cannot be asked', async () => {
    const engine = setup();
    engine.docker.listContainers.mockRejectedValue(new Error('connect ENOENT /var/run/docker.sock'));

    await expect(engine.run({ volumes: true })).rejects.toThrow('ENOENT');
  });

  it('gives up after 30 seconds when Docker stops answering and removes nothing after', async () => {
    const engine = setup();
    engine.containers.set(dbContainer.Id, dbContainer);
    engine.volumes.add('kimai_ci-marketplace_data-db');
    // A remove that never answers and ignores the signal: the sweep must not wait on it.
    engine.removeContainer.mockImplementation(() => new Promise(() => undefined));
    const started = Date.now();

    await expect(engine.run({ volumes: true })).rejects.toThrow('Docker did not finish within 30 seconds');

    expect(Date.now() - started).toBe(30_000);
    const [, options] = engine.removeContainer.mock.calls[0] as [string, { abortSignal: AbortSignal }];
    expect(options.abortSignal.aborted).toBe(true);
    expect(engine.removeVolume).not.toHaveBeenCalled();
    expect(engine.docker.listContainers).toHaveBeenCalledTimes(1);
  });

  it('keeps to what is left of the command deadline', async () => {
    const engine = setup();
    engine.docker.listContainers.mockImplementation(() => new Promise(() => undefined));
    const started = Date.now();

    await expect(engine.run({ volumes: true, deadline: AppCommandDeadline.after(5_000) })).rejects.toThrow('within 5 seconds');

    expect(Date.now() - started).toBe(5_000);
  });

  it('does not start once the command deadline is used up', async () => {
    const engine = setup();

    await expect(engine.run({ volumes: true, deadline: AppCommandDeadline.after(0) })).rejects.toThrow('no time left');

    expect(engine.docker.listContainers).not.toHaveBeenCalled();
  });
});
