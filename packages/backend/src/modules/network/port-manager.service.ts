import { TranslatableError } from '@/common/error/translatable-error';
import { LoggerService } from '@/core/logger/logger.service';
import { Injectable } from '@nestjs/common';
import type { AppUrn } from '@ci-hub/common/types';
import { PortAllocationRepository } from './port-allocation.repository';
import net from 'node:net';

/** Reserved port ranges that must never be allocated */
const RESERVED_RANGES: Array<[number, number]> = [
  [0, 1023], // Well-known / privileged
  [5432, 5432], // PostgreSQL (Hub DB)
  [5672, 5672], // RabbitMQ AMQP
  [15672, 15672], // RabbitMQ management
  [6543, 6543], // ci-hub-db mapped port
  [5001, 5001], // ci-hub-queue mapped port
  [5002, 5002], // ci-hub mapped port
  [5005, 5005], // Hub frontend (dev): under `tauri dev` the desktop app takes this port for the Hub's page
  [9480, 9480], // Traefik HTTP
  [9443, 9443], // Traefik HTTPS
  [3000, 3000], // Hub backend (dev)
  [9091, 9092], // Hub frontend (dev)
];

/** Default port range for dynamic allocation */
const DYNAMIC_PORT_MIN = 10000;
const DYNAMIC_PORT_MAX = 60000;

/** How many times to retry if a port turns out to be in use */
const MAX_PROBE_RETRIES = 10;

/** The database turned an insert or update down on a unique index. Drizzle wraps the driver's error, whose code is then on `cause`. */
export function isUniqueViolation(err: unknown): boolean {
  if (!(err instanceof Error)) {
    return false;
  }
  const code = (err as { code?: string }).code ?? (err.cause as { code?: string } | undefined)?.code;
  return code === '23505' || err.message.includes('unique') || err.message.includes('duplicate') || err.message.includes('23505');
}

export interface PortAllocation {
  id: number;
  appUrn: string;
  hostPort: number;
  containerPort: number;
  protocol: 'tcp' | 'udp';
  label: string; // e.g. 'main', 'admin-ui', 'api', 'ldap'
  createdAt: string;
}

@Injectable()
export class PortManagerService {
  constructor(
    private readonly portAllocationRepo: PortAllocationRepository,
    private readonly logger: LoggerService,
  ) {}

  /**
   * Allocate one or more ports for an app.
   *
   * Each request item specifies:
   * - containerPort: the port inside the container
   * - protocol: tcp or udp (default tcp)
   * - label: human-readable label (e.g. 'main', 'admin-ui')
   * - preferredHostPort: optional hint — will be used if available
   *
   * Returns the allocated PortAllocations.
   */
  public async allocatePorts(
    appUrn: AppUrn,
    requests: Array<{
      containerPort: number;
      protocol?: 'tcp' | 'udp';
      label: string;
      preferredHostPort?: number;
    }>,
  ): Promise<PortAllocation[]> {
    const allocations: PortAllocation[] = [];

    for (const req of requests) {
      const protocol = req.protocol ?? 'tcp';
      const allocation = await this.allocateWithRetry(appUrn, req.containerPort, protocol, req.label, req.preferredHostPort);

      this.logger.info(`Port allocated: ${allocation.hostPort}:${req.containerPort}/${protocol} [${req.label}] for ${appUrn}`);
      allocations.push(allocation);
    }

    return allocations;
  }

  /**
   * Attempt to allocate a port, retrying on unique constraint violations (concurrent installs).
   */
  private async allocateWithRetry(
    appUrn: AppUrn,
    containerPort: number,
    protocol: 'tcp' | 'udp',
    label: string,
    preferredHostPort?: number,
    attempt = 0,
    avoid: ReadonlySet<number> = new Set(),
  ): Promise<PortAllocation> {
    const maxRetries = 3;
    let hostPort: number;

    if (attempt === 0 && preferredHostPort && !avoid.has(preferredHostPort) && (await this.isPortAvailable(preferredHostPort, protocol))) {
      hostPort = preferredHostPort;
    } else {
      hostPort = await this.findAvailablePort(protocol, avoid);
    }

    try {
      return await this.portAllocationRepo.create({ appUrn, hostPort, containerPort, protocol, label });
    } catch (err) {
      if (isUniqueViolation(err) && attempt < maxRetries) {
        this.logger.warn(`Port ${hostPort}/${protocol} conflict on insert (attempt ${attempt + 1}/${maxRetries}), retrying...`);
        return this.allocateWithRetry(appUrn, containerPort, protocol, label, undefined, attempt + 1, avoid);
      }
      throw err;
    }
  }

  /**
   * Release all port allocations for an app.
   */
  public async releaseAll(appUrn: AppUrn): Promise<number> {
    const count = await this.portAllocationRepo.deleteByAppUrn(appUrn);
    if (count > 0) {
      this.logger.info(`Released ${count} port allocation(s) for ${appUrn}`);
    }
    return count;
  }

  /**
   * Get all port allocations for an app.
   */
  public async getAppPorts(appUrn: AppUrn): Promise<PortAllocation[]> {
    return this.portAllocationRepo.getByAppUrn(appUrn);
  }

  /**
   * Give an app's main port a new host port from the dynamic range, never one of `avoid`.
   *
   * For a host port Docker refused to bind. The probe in `isPortAvailable` runs inside the Hub
   * container, so it cannot see a program listening on the host itself, and Docker's own refusal is
   * the first sign the port was taken. Returns `null` when the app holds no main allocation.
   */
  public async moveMainPort(appUrn: AppUrn, avoid: ReadonlySet<number>): Promise<PortAllocation | null> {
    const main = await this.getMainAllocation(appUrn);
    if (!main) {
      return null;
    }

    // The new port is taken before the old one goes, so a failed allocation leaves the app on the
    // main port it had instead of with none. The old port is still allocated, so the search skips it.
    const moved = await this.allocateWithRetry(appUrn, main.containerPort, main.protocol, 'main', undefined, 0, new Set([...avoid, main.hostPort]));
    // By its id: a save can have changed its host port (`setMainPort`) since it was read above.
    await this.portAllocationRepo.deleteById(main.id);
    this.logger.info(`Port moved: ${main.hostPort} to ${moved.hostPort} for ${main.containerPort}/${main.protocol} [main] of ${appUrn}`);
    return moved;
  }

  /**
   * Record `hostPort` as the app's main port when a person set it (Import config, `update-config`, a
   * reinstall form) rather than this service handing it out. The allocator and the busy-port move read
   * this table. An app whose row moves without it keeps its old port reserved for nothing while the
   * port it publishes looks free to everyone else.
   *
   * The allocation is kept and only its host port changes. Returns false and changes nothing when
   * another allocation holds `hostPort`: a port is never taken from another app. Returns true for an
   * app that holds no main allocation, since there is nothing to keep in step.
   */
  public async setMainPort(appUrn: AppUrn, hostPort: number): Promise<boolean> {
    const main = await this.getMainAllocation(appUrn);
    if (!main || main.hostPort === hostPort) {
      return true;
    }
    if (await this.portAllocationRepo.getByHostPort(hostPort, main.protocol)) {
      return false;
    }

    try {
      await this.portAllocationRepo.updateHostPort(main.id, hostPort);
    } catch (err) {
      if (isUniqueViolation(err)) {
        return false;
      }
      throw err;
    }
    this.logger.info(`Main port of ${appUrn} recorded as ${hostPort}, was ${main.hostPort}`);
    return true;
  }

  /** The allocation that holds a host port, whichever app it belongs to. */
  public async getPortHolder(port: number, protocol: 'tcp' | 'udp' = 'tcp'): Promise<PortAllocation | undefined> {
    return this.portAllocationRepo.getByHostPort(port, protocol);
  }

  /**
   * Get the main (primary) host port for an app — the one labelled 'main'.
   */
  public async getMainPort(appUrn: AppUrn): Promise<number | null> {
    return (await this.getMainAllocation(appUrn))?.hostPort ?? null;
  }

  private async getMainAllocation(appUrn: AppUrn): Promise<PortAllocation | undefined> {
    return (await this.portAllocationRepo.getByAppUrn(appUrn)).find((allocation) => allocation.label === 'main');
  }

  /**
   * Get all port allocations across all apps.
   */
  public async getAllAllocations(): Promise<PortAllocation[]> {
    return this.portAllocationRepo.getAll();
  }

  /**
   * Check whether a specific host port is available (not allocated and not reserved).
   */
  public async isPortAvailable(port: number, protocol: 'tcp' | 'udp' = 'tcp'): Promise<boolean> {
    if (this.isReserved(port)) return false;

    const existing = await this.portAllocationRepo.getByHostPort(port, protocol);
    if (existing) return false;

    // Probe the port to catch anything bound outside our tracking
    if (protocol === 'tcp') {
      return this.probeTcpPort(port);
    }

    return true;
  }

  /**
   * Find the next available host port in the dynamic range.
   */
  private async findAvailablePort(protocol: 'tcp' | 'udp', avoid: ReadonlySet<number> = new Set()): Promise<number> {
    const allocated = await this.portAllocationRepo.getAllHostPorts(protocol);
    const allocatedSet = new Set([...allocated, ...avoid]);

    for (let attempt = 0; attempt < MAX_PROBE_RETRIES; attempt++) {
      for (let port = DYNAMIC_PORT_MIN; port <= DYNAMIC_PORT_MAX; port++) {
        if (this.isReserved(port)) continue;
        if (allocatedSet.has(port)) continue;

        if (protocol === 'tcp') {
          const free = await this.probeTcpPort(port);
          if (free) return port;
          // Port is in use by something outside our tracking — skip it
          allocatedSet.add(port);
        } else {
          return port;
        }
      }
    }

    throw new TranslatableError('NETWORK_ERROR_NO_AVAILABLE_PORTS', {
      message: `No available ${protocol} ports in range ${DYNAMIC_PORT_MIN}-${DYNAMIC_PORT_MAX}`,
    });
  }

  /**
   * Check if a port falls within a reserved range.
   */
  private isReserved(port: number): boolean {
    return RESERVED_RANGES.some(([min, max]) => port >= min && port <= max);
  }

  /**
   * Probe a TCP port to check if anything is currently listening.
   * Returns true if the port is free.
   */
  private probeTcpPort(port: number): Promise<boolean> {
    return new Promise((resolve) => {
      const server = net.createServer();
      server.once('error', () => resolve(false));
      server.once('listening', () => {
        server.close(() => resolve(true));
      });
      server.listen(port, '0.0.0.0');
    });
  }

  /**
   * Migrate an existing app's single-port allocation into the port_allocation table.
   * Called during bootstrap to backfill apps that were installed before the port manager existed.
   */
  public async migrateExistingApp(appUrn: AppUrn, hostPort: number, containerPort: number): Promise<void> {
    const existing = await this.portAllocationRepo.getByAppUrn(appUrn);
    if (existing.length > 0) return; // Already migrated

    await this.portAllocationRepo.create({
      appUrn,
      hostPort,
      containerPort,
      protocol: 'tcp',
      label: 'main',
    });

    this.logger.debug(`Backfilled port allocation for ${appUrn}: ${hostPort}:${containerPort}/tcp`);
  }
}
