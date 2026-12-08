import type Dockerode from 'dockerode';

/** The compose service a container runs. */
const SERVICE_LABEL = 'com.docker.compose.service';
/** The services a container's service depends on, as compose writes them: `db:service_healthy:false,redis:service_started:true`. */
const DEPENDS_ON_LABEL = 'com.docker.compose.depends_on';

function isNoSuchObject(error: unknown): boolean {
  return (error as { statusCode?: unknown } | null)?.statusCode === 404;
}

/** Docker's answer for a volume a container still uses, its own project's or another's. */
function isInUse(error: unknown): boolean {
  return (error as { statusCode?: unknown } | null)?.statusCode === 409;
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function dependenciesOf(container: Dockerode.ContainerInfo): string[] {
  return (container.Labels?.[DEPENDS_ON_LABEL] ?? '')
    .split(',')
    .map((entry) => entry.split(':')[0]?.trim() ?? '')
    .filter(Boolean);
}

/**
 * The containers in the order `compose down` stops them: a service before the services it depends
 * on, so a database is still up while the web service that writes to it shuts down. Read from the
 * labels compose puts on each container. Without them the order stays as given. So it does among
 * containers that don't depend on each other. A dependency loop leaves the rest as given too.
 */
export function inStopOrder(containers: Dockerode.ContainerInfo[]): Dockerode.ContainerInfo[] {
  const remaining = [...containers];
  const ordered: Dockerode.ContainerInfo[] = [];
  while (remaining.length > 0) {
    const stillNeeded = new Set(remaining.flatMap(dependenciesOf));
    const next = remaining.findIndex((container) => !stillNeeded.has(container.Labels?.[SERVICE_LABEL] ?? ''));
    if (next === -1) {
      return [...ordered, ...remaining];
    }
    ordered.push(...remaining.splice(next, 1));
  }
  return ordered;
}

/**
 * Stops each container, then removes it, for when compose has nothing to run from. They go in
 * {@link inStopOrder}. The stop passes no timeout, so Docker gives each container the time it was
 * created with: compose sets that from the service's `stop_grace_period`, which is what `compose down`
 * waits. Stopped first so a database gets to shut down cleanly. Removed so a `restart: always` service
 * doesn't come back when Docker restarts. A container already gone counts as removed. Returns the
 * names of the containers removed. Throws naming each one that stays.
 */
export async function removeContainers(
  docker: Pick<Dockerode, 'getContainer'>,
  containers: Dockerode.ContainerInfo[],
  options: { removeAnonymousVolumes?: boolean } = {},
): Promise<string[]> {
  const removed: string[] = [];
  const failed: string[] = [];
  for (const info of inStopOrder(containers)) {
    const name = info.Names?.[0]?.replace(/^\//, '') || info.Id.slice(0, 12);
    const container = docker.getContainer(info.Id);
    try {
      // A stopped container answers 304. One that won't stop is killed by the forced removal below.
      await container.stop().catch(() => undefined);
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
 * gone. A volume compose didn't make (an external one) carries no project label and stays. So does one
 * Docker refuses because a container still uses it: that container belongs to another project, since
 * this one's are gone by now. Asking again won't free the volume. `compose down -v` leaves such a
 * volume too. Returns the names removed and the names kept in use. Throws naming each volume Docker
 * refused for any other reason.
 */
export async function removeComposeProjectVolumes(
  docker: Pick<Dockerode, 'listVolumes' | 'getVolume'>,
  project: string,
): Promise<{ removed: string[]; inUse: string[] }> {
  const listed = await docker.listVolumes({ filters: { label: [`com.docker.compose.project=${project}`] } });
  const removed: string[] = [];
  const inUse: string[] = [];
  const failed: string[] = [];
  for (const { Name } of listed?.Volumes ?? []) {
    try {
      await docker.getVolume(Name).remove();
      removed.push(Name);
    } catch (error) {
      if (isNoSuchObject(error)) {
        continue;
      }
      if (isInUse(error)) {
        inUse.push(Name);
        continue;
      }
      failed.push(`${Name} (${describe(error)})`);
    }
  }
  if (failed.length > 0) {
    throw new Error(`Docker did not remove volume${failed.length > 1 ? 's' : ''} ${failed.join(', ')}`);
  }
  return { removed, inUse };
}
