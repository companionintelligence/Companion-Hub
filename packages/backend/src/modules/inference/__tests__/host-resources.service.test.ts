import { describe, expect, it, vi } from 'vitest';
import type { HardwareProfile, MemoryBudget } from '@ci-hub/common/types';
import type { LoggerService } from '@/core/logger/logger.service';
import type { SystemService } from '@/modules/system/system.service';
import type { HardwareInspectorService } from '../hardware-inspector.service';
import type { MemoryManagerService } from '../memory-manager.service';
import { HostResourcesService, describeGpu } from '../host-resources.service';

function profile(gpu: Partial<HardwareProfile['gpu']>, ramTotalMb = 65536): HardwareProfile {
  return {
    gpu: {
      available: true,
      vendor: 'nvidia',
      model: 'NVIDIA GeForce RTX 4090',
      vramMb: 24564,
      unifiedMemory: false,
      driverVersion: '580',
      runtimeAvailable: true,
      ...gpu,
    },
    npu: { available: false, model: '' },
    ram: { totalMb: ramTotalMb, availableMb: ramTotalMb / 2 },
    cpu: { arch: 'x86_64', cores: 16, model: 'AMD Ryzen 9 7950X' },
    effectiveInferenceMemoryMb: 24564,
    tier: 'high',
  };
}

function budget(used: { vram?: number; ram?: number }): MemoryBudget {
  return {
    totalVramMb: 0,
    totalRamMb: 0,
    systemReservedRamMb: 0,
    dockerOverheadMb: 0,
    appContainerBudgetMb: 0,
    modelBudgetVramMb: 0,
    modelBudgetRamMb: 0,
    modelUsedVramMb: used.vram ?? 0,
    modelUsedRamMb: used.ram ?? 0,
    pinnedVramMb: 0,
    pinnedRamMb: 0,
    usage: { backends: [] } as unknown as MemoryBudget['usage'],
  };
}

describe('describeGpu', () => {
  it('reports a discrete card with the VRAM the engines hold on it, summed across cards', () => {
    expect(
      describeGpu(
        profile({ vramMb: 24048, poolVramMb: 48096, deviceCount: 2, vendor: 'amd', model: 'Radeon RX 7900 XTX' }),
        budget({ vram: 26100, ram: 900 }),
      ),
    ).toEqual({
      name: 'Radeon RX 7900 XTX',
      memoryTotalMb: 48096,
      memoryUsedMb: 26100,
      unifiedMemory: false,
    });
  });

  it('reports a unified-memory GPU against what it can address, and the RAM the engines hold', () => {
    expect(
      describeGpu(profile({ vendor: 'apple', model: 'Apple M4 Max', vramMb: 98304, unifiedMemory: true }), budget({ vram: 0, ram: 20480 })),
    ).toEqual({
      name: 'Apple M4 Max',
      memoryTotalMb: 98304,
      memoryUsedMb: 20480,
      unifiedMemory: true,
    });
    // No addressable limit known: the whole of RAM, as the memory manager reads it.
    expect(
      describeGpu(profile({ vendor: 'amd', model: 'Radeon 8060S', vramMb: 0, unifiedMemory: true }, 131072), budget({ ram: 4096 }))?.memoryTotalMb,
    ).toBe(131072);
  });

  it('says "no GPU" as null, and has no answer for a card it cannot name', () => {
    expect(describeGpu(profile({ available: false, vendor: 'none', model: '', vramMb: 0 }), null)).toBeNull();
    expect(describeGpu(profile({ available: true, vendor: 'none', model: 'llvmpipe' }), null)).toBeNull();
    expect(describeGpu(profile({ model: '  ' }), null)).toBeUndefined();
  });

  it('leaves the used figure unknown without a budget, and never above the total', () => {
    expect(describeGpu(profile({}), null)?.memoryUsedMb).toBeNull();
    expect(describeGpu(profile({ vramMb: 8192 }), budget({ vram: 9000 }))?.memoryUsedMb).toBe(8192);
    expect(describeGpu(profile({ vramMb: 0 }), budget({ vram: 100 }))).toMatchObject({ memoryTotalMb: null, memoryUsedMb: null });
  });
});

describe('HostResourcesService', () => {
  const logger = { debug: vi.fn() } as unknown as LoggerService;

  function service(options: {
    load?: () => Promise<{ cpuLoad: number; cpuCores: number; diskUsed: number; diskSize: number }>;
    profile?: () => Promise<HardwareProfile>;
    budget?: () => Promise<MemoryBudget>;
  }) {
    const system = { getSystemLoad: options.load ?? (async () => ({ cpuLoad: 12.5, cpuCores: 16, diskUsed: 400, diskSize: 1800 })) };
    const hardware = { getProfile: options.profile ?? (async () => profile({})) };
    const memory = { calculateBudget: options.budget ?? (async () => budget({ vram: 4096 })) };
    return new HostResourcesService(
      logger,
      system as unknown as SystemService,
      hardware as unknown as HardwareInspectorService,
      memory as unknown as MemoryManagerService,
    );
  }

  it("reads the dashboard's CPU and disk figures and the GPU's memory in one reading", async () => {
    await expect(service({}).readHostResources()).resolves.toEqual({
      cpu: { loadPercent: 12.5, cores: 16, model: 'AMD Ryzen 9 7950X' },
      storage: { usedGb: 400, totalGb: 1800 },
      gpu: { name: 'NVIDIA GeForce RTX 4090', memoryTotalMb: 24564, memoryUsedMb: 4096, unifiedMemory: false },
    });
  });

  it('leaves storage out when the dashboard has no disk figure (a size of 0)', async () => {
    const reading = await service({ load: async () => ({ cpuLoad: 3, cpuCores: 4, diskUsed: 0, diskSize: 0 }) }).readHostResources();
    expect(reading).not.toHaveProperty('storage');
    expect(reading.cpu).toEqual({ loadPercent: 3, cores: 4, model: 'AMD Ryzen 9 7950X' });
  });

  it('keeps the GPU when the load cannot be read, and the load when the profile cannot', async () => {
    const noLoad = await service({
      load: async () => {
        throw new Error('si failed');
      },
    }).readHostResources();
    expect(noLoad).toEqual({ gpu: expect.objectContaining({ name: 'NVIDIA GeForce RTX 4090' }) });

    const noProfile = await service({
      profile: async () => {
        throw new Error('not detected yet');
      },
    }).readHostResources();
    expect(noProfile).toEqual({ cpu: { loadPercent: 12.5, cores: 16, model: '' }, storage: { usedGb: 400, totalGb: 1800 } });
  });

  it('still names the GPU when what the engines hold cannot be measured', async () => {
    const reading = await service({
      budget: async () => {
        throw new Error('engine down');
      },
    }).readHostResources();
    expect(reading.gpu).toEqual({ name: 'NVIDIA GeForce RTX 4090', memoryTotalMb: 24564, memoryUsedMb: null, unifiedMemory: false });
  });
});
