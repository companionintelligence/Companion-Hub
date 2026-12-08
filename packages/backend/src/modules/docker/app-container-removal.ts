import type Dockerode from 'dockerode';

/** The time `compose down` gives a container to stop before Docker kills it. */
const STOP_GRACE_SECONDS = 10;

function isNoSuchObject(error: unknown): boolean {
  return (error as { statusCode?: unknown } | null)?.statusCode === 404;
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Stops each container with the time `compose down` gives it, then removes it, for when compose has
 * nothing to run from. Stopped first so a database gets to shut down cleanly; removed so a
 * `restart: always` service doesn't come back when Docker restarts. A container already gone counts
 * as removed. Returns the names of the containers removed, and throws naming each one that stays.
 */
export async function removeContainers(
  docker: Pick<Dockerode, 'getContainer'>,
  containers: Dockerode.ContainerInfo[],
  options: { removeAnonymousVolumes?: boolean } = {},
): Promise<string[]> {
  const removed: string[] = [];
  const failed: string[] = [];
  for (const info of containers) {
    const name = info.Names?.[0]?.replace(/^\//, '') || info.Id.slice(0, 12);
    const container = docker.getContainer(info.Id);
    try {
      // A stopped container answers 304, and one that won't stop is killed by the forced removal below.
      await container.stop({ t: STOP_GRACE_SECONDS }).catch(() => undefined);
      await container.remove({ force: true, v: options.removeAnonymousVolumes === true });
      removed.push(name);
    } catch (error) {
      if (isNoSuchObject(error)) {
        removed.push(name);
        continue;
      }
      failed.push(`${name} (${describe(error)})`);
    }
  }
  if (failed.length > 0) {
    throw new Error(`Docker did not remove container${failed.length > 1 ? 's' : ''} ${failed.join(', ')}`);
  }
  return removed;
}

/**
 * Removes the volumes compose made for `project`, as `compose down -v` does once its containers are
 * gone. A volume compose didn't make (an external one) carries no project label and stays. Returns the
 * names removed, and throws naming each volume that stays.
 */
export async function removeComposeProjectVolumes(docker: Pick<Dockerode, 'listVolumes' | 'getVolume'>, project: string): Promise<string[]> {
  const listed = await docker.listVolumes({ filters: { label: [`com.docker.compose.project=${project}`] } });
  const removed: string[] = [];
  const failed: string[] = [];
  for (const { Name } of listed?.Volumes ?? []) {
    try {
      await docker.getVolume(Name).remove();
      removed.push(Name);
    } catch (error) {
      if (isNoSuchObject(error)) {
        continue;
      }
      failed.push(`${Name} (${describe(error)})`);
    }
  }
  if (failed.length > 0) {
    throw new Error(`Docker did not remove volume${failed.length > 1 ? 's' : ''} ${failed.join(', ')}`);
  }
  return removed;
}
