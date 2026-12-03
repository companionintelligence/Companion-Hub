import { Injectable } from '@nestjs/common';
import type { HardwareProfile, MemoryBudget } from '@ci-hub/common/types';
import type { HostResources, HostResourcesReader } from '@/common/helpers/host-resources';
import { LoggerService } from '@/core/logger/logger.service';
import { SystemService } from '@/modules/system/system.service';
import { HardwareInspectorService } from './hardware-inspector.service';
import { MemoryManagerService } from './memory-manager.service';

/**
 * How busy this Hub's host is, for the Portal check-in: the figures the Hub's own dashboard shows,
 * so the meters on Portal's Home and the tiles on the Hub agree.
 *
 * - CPU and storage come from `SystemService.getSystemLoad`, the dashboard's own reading: the
 *   host's disk where the host probe knows it, the container's otherwise.
 * - The GPU is the detected profile's, and its "used" is the memory the inference engines hold now
 *   (`MemoryManagerService.calculateBudget`). That is the one GPU figure every node can measure:
 *   busy-percent needs a vendor tool the Hub image does not have (see `hub-pool/gpu-pressure-sources.ts`).
 *
 * Each part is read on its own, so a GPU that cannot be read still leaves the CPU and storage.
 */
@Injectable()
export class HostResourcesService implements HostResourcesReader {
  constructor(
    private readonly logger: LoggerService,
    private readonly system: SystemService,
    private readonly hardware: HardwareInspectorService,
    private readonly memory: MemoryManagerService,
  ) {}

  async readHostResources(): Promise<HostResources> {
    const [load, gpu] = await Promise.all([this.readLoad(), this.readGpu()]);

    return { ...load, ...(gpu === undefined ? {} : { gpu }) };
  }

  private async readLoad(): Promise<Pick<HostResources, 'cpu' | 'storage'>> {
    try {
      const [load, profile] = await Promise.all([this.system.getSystemLoad(), this.hardware.getProfile().catch(() => null)]);
      const resources: Pick<HostResources, 'cpu' | 'storage'> = {};

      if (Number.isFinite(load.cpuLoad) && load.cpuCores > 0) {
        resources.cpu = { loadPercent: load.cpuLoad, cores: load.cpuCores, model: profile?.cpu.model?.trim() ?? '' };
      }

      // A size of 0 is "no disk figure", the dashboard's own convention (a VM it cannot see past).
      if (Number.isFinite(load.diskSize) && load.diskSize > 0 && Number.isFinite(load.diskUsed)) {
        resources.storage = { usedGb: load.diskUsed, totalGb: load.diskSize };
      }

      return resources;
    } catch (error) {
      this.logger.debug(`[HostResources] CPU and storage unavailable this time: ${describe(error)}`);
      return {};
    }
  }

  /** The GPU, `null` for none, or `undefined` when it could not be read. */
  private async readGpu(): Promise<HostResources['gpu']> {
    let profile: HardwareProfile;
    try {
      profile = await this.hardware.getProfile();
    } catch (error) {
      this.logger.debug(`[HostResources] GPU profile unavailable this time: ${describe(error)}`);
      return undefined;
    }

    return describeGpu(profile, await this.readBudget(profile));
  }

  private async readBudget(profile: HardwareProfile): Promise<MemoryBudget | null> {
    try {
      return await this.memory.calculateBudget(profile);
    } catch (error) {
      this.logger.debug(`[HostResources] GPU memory in use unavailable this time: ${describe(error)}`);
      return null;
    }
  }
}

/**
 * The GPU as the check-in reports it, from the detected profile and the memory budget.
 *
 * ⚠ NO GPU IS `null`, A GPU WITH NO NAME IS NOT REPORTED. A profile that found nothing says so; one
 * that found a card it cannot name has no answer worth sending.
 *
 * On a unified-memory GPU the memory is the system's, so its total is what the GPU can address and
 * its "used" is what the engines hold in RAM; on a discrete card it is VRAM, summed across cards.
 */
export function describeGpu(profile: HardwareProfile, budget: MemoryBudget | null): HostResources['gpu'] {
  const gpu = profile.gpu;

  if (!gpu.available || gpu.vendor === 'none') {
    return null;
  }

  const name = gpu.model?.trim();

  if (!name) {
    return undefined;
  }

  const totalMb = gpu.unifiedMemory ? gpu.vramMb || profile.ram.totalMb : (gpu.poolVramMb ?? gpu.vramMb);
  const usedMb = budget ? (gpu.unifiedMemory ? budget.modelUsedRamMb : budget.modelUsedVramMb) : null;

  return {
    name,
    memoryTotalMb: totalMb > 0 ? totalMb : null,
    memoryUsedMb: totalMb > 0 && usedMb !== null && Number.isFinite(usedMb) ? Math.min(Math.max(usedMb, 0), totalMb) : null,
    unifiedMemory: gpu.unifiedMemory,
  };
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
