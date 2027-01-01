import { Test, type TestingModule } from '@nestjs/testing';
import { InferenceBackendRegistry } from '../backends/backend-registry';
import type { GpuProcessSamplerService } from '../gpu-process-sampler.service';
import { HardwareInspectorService } from '../hardware-inspector.service';
import { MemoryManagerService } from '../memory-manager.service';
import { ModelPullerService } from '../model-puller.service';
import { ModelRegistryService } from '../model-registry.service';
import { ModelResidencyService } from '../model-residency.service';
import { HostMetricsService } from '@/modules/system/host-metrics.service';
import { LoggerService } from '@/core/logger/logger.service';
import { FilesystemService } from '@/core/filesystem/filesystem.service';
import { buildCheckInPayload } from '@/modules/registration/check-in-payload';
import { mock, type MockProxy } from 'vitest-mock-extended';
import { vi, describe, it, expect, beforeEach, afterEach } from 'vitest';
import si from 'systeminformation';
import { modelPoolFor } from '@ci-hub/common/types';

const { execAsyncMock, archOverride, uptimeOverride } = vi.hoisted(() => ({
  execAsyncMock: vi.fn(),
  // null = use the real arch. Set to 'arm64'/'x64' to pin the host architecture for a test, so the
  // native-Apple-Silicon path is exercised on an Intel/Linux CI runner too.
  archOverride: { value: null as string | null },
  // null = the runner's real uptime. Set (seconds) to place the host's boot for a test, so an
  // nvidia.json can be put inside or before the current boot regardless of the runner.
  uptimeOverride: { value: null as number | null },
}));

vi.mock('systeminformation');
vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  const patched = {
    ...actual,
    arch: () => archOverride.value ?? actual.arch(),
    uptime: () => uptimeOverride.value ?? actual.uptime(),
  };
  return { ...patched, default: patched };
});
vi.mock('node:child_process', () => ({
  exec: vi.fn(),
}));
vi.mock('node:util', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:util')>();
  return {
    ...actual,
    promisify: () => execAsyncMock,
  };
});

describe('HardwareInspectorService', () => {
  let service: HardwareInspectorService;
  let hostMetricsService: HostMetricsService;
  let loggerService: MockProxy<LoggerService>;
  let filesystemService: MockProxy<FilesystemService>;
  const originalHostPlatform = process.env.CI_HUB_HOST_PLATFORM;

  beforeEach(async () => {
    execAsyncMock.mockResolvedValue({ stdout: '{}' });

    loggerService = mock<LoggerService>();
    filesystemService = mock<FilesystemService>();

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        HardwareInspectorService,
        HostMetricsService,
        { provide: LoggerService, useValue: loggerService },
        { provide: FilesystemService, useValue: filesystemService },
      ],
    }).compile();

    service = module.get<HardwareInspectorService>(HardwareInspectorService);
    hostMetricsService = module.get<HostMetricsService>(HostMetricsService);
  }, 30_000); // compiles a Nest module per test; a loaded runner can pass the 10 s default

  afterEach(() => {
    process.env.CI_HUB_HOST_PLATFORM = originalHostPlatform;
    archOverride.value = null;
    uptimeOverride.value = null;
    vi.clearAllMocks();
  });

  // ─── S-HW-1: GPU Detection ─────────────────────────────────────────

  describe('GPU detection (HW-1)', () => {
    beforeEach(() => {
      process.env.CI_HUB_HOST_PLATFORM = 'linux';
    });

    it('S-HW-1.1: SHALL detect GPU vendor, model, and VRAM', async () => {
      (si.graphics as any) = vi.fn().mockResolvedValue({
        controllers: [{ vendor: 'NVIDIA', model: 'RTX 4090', vram: 24576, memoryTotal: 24576, driverVersion: '535.129.03' }],
      });
      (si.cpu as any) = vi.fn().mockResolvedValue({ cores: 16, brand: 'AMD Ryzen 9' });
      filesystemService.readTextFile.mockResolvedValue('MemTotal: 67108864\nMemAvailable: 50331648');

      const profile = await service.detect();

      expect(profile.gpu.available).toBe(true);
      expect(profile.gpu.vendor).toBe('nvidia');
      expect(profile.gpu.model).toBe('RTX 4090');
      expect(profile.gpu.vramMb).toBe(24576);
    });

    it('S-HW-1.2: SHALL set gpu.available=false when no GPU detected', async () => {
      (si.graphics as any) = vi.fn().mockResolvedValue({ controllers: [] });
      (si.cpu as any) = vi.fn().mockResolvedValue({ cores: 4, brand: 'Intel i5' });
      filesystemService.readTextFile.mockResolvedValue('MemTotal: 16777216\nMemAvailable: 8388608');

      const profile = await service.detect();

      expect(profile.gpu.available).toBe(false);
      expect(profile.gpu.vendor).toBe('none');
    });

    it('SHALL infer AMD APU from Ryzen AI CPU model when container GPU detection fails', async () => {
      (si.graphics as any) = vi.fn().mockResolvedValue({ controllers: [] });
      (si.cpu as any) = vi.fn().mockResolvedValue({ cores: 32, brand: 'RYZEN AI MAX+ 395 w/ Radeon 8060S' });
      filesystemService.readTextFile.mockResolvedValue('MemTotal: 125829120\nMemAvailable: 115343360');
      filesystemService.pathExists.mockResolvedValue(false);

      const profile = await service.detect();

      expect(profile.gpu.available).toBe(true);
      expect(profile.gpu.vendor).toBe('amd');
      expect(profile.gpu.model).toContain('8060S');
      expect(profile.gpu.unifiedMemory).toBe(true);
      expect(profile.gpu.vramMb).toBe(122880);
      expect(profile.tier).toBe('high');
    });

    /** The suggestions, the download check, and the memory checks, over an Ollama without a model and the computer `service` reads. */
    const modelServices = () => {
      const registry = new ModelRegistryService(loggerService);
      const engine = (type: string, running: boolean) =>
        ({
          type,
          healthCheck: async () => ({ running, healthy: running, modelsLoaded: [] }),
          listResident: async () => ({ backend: type, source: 'measured', models: [] }),
        }) as never;
      const backends = new InferenceBackendRegistry(engine('ollama', true), engine('vllm', false), engine('lemonade', false), engine('omlx', false));
      const sampler = mock<GpuProcessSamplerService>();
      sampler.sampleVramByProcess.mockResolvedValue([]);
      const memory = new MemoryManagerService(loggerService, registry, backends, new ModelResidencyService(backends, loggerService), sampler);
      const metrics = mock<HostMetricsService>();
      metrics.getDisplayLoad.mockResolvedValue({ diskSize: 500, diskUsed: 100 } as never);
      const puller = new ModelPullerService(loggerService, registry, service, memory, metrics, backends);
      return { registry, memory, puller };
    };

    // lspci in the Hub's container gives an Intel processor's graphics 256 MB, their window into the computer's memory. A UHD 620
    // laptop says 512 MB and an Iris Pro 580 mini PC 1 GB. Read as a card of that size, they left models next to no memory, and
    // the Hub refused to download the model it had suggested itself.
    describe('graphics in an Intel processor', () => {
      const detectIntel = async (totalMb: number, vram: number | null = 256, model = 'TigerLake-LP GT2 [Iris Xe Graphics]') => {
        (si.graphics as any) = vi.fn().mockResolvedValue({ controllers: [{ vendor: 'Intel Corporation', model, vram }] });
        (si.cpu as any) = vi.fn().mockResolvedValue({ cores: 8, brand: 'Core™ i5-1135G7' });
        filesystemService.readTextFile.mockImplementation(async (filePath: string) =>
          filePath === '/host/proc/meminfo' ? `MemTotal: ${totalMb * 1024} kB\nMemAvailable: ${7_000 * 1024} kB` : null,
        );
        filesystemService.pathExists.mockResolvedValue(false);
        execAsyncMock.mockRejectedValue(new Error('no nvidia-smi on this computer'));
        return service.detect();
      };

      it.each([256, 128, 0, null, 512, 1_024, 2_048])('share the memory of the computer when lspci says %s MB', async (vram) => {
        const profile = await detectIntel(16_077, vram);

        expect(profile.gpu).toMatchObject({
          available: true,
          vendor: 'intel',
          model: 'TigerLake-LP GT2 [Iris Xe Graphics]',
          unifiedMemory: true,
          vramMb: 16_077,
        });
        expect(profile.effectiveInferenceMemoryMb).toBe(7_000);
      });

      // Ollama leaves them out by default, so they must not lift a computer above one without a graphics card.
      it.each([
        [12_288, 'insufficient'],
        [16_077, 'cpu-only'],
        [65_536, 'cpu-only'],
      ])('rate a computer with %i MB like one without a graphics card: %s', async (totalMb, tier) => {
        expect((await detectIntel(totalMb)).tier).toBe(tier);
      });

      it.each([
        ['DG2 [Arc A310]', 4_096],
        ['DG2 [Arc A770]', 16_384],
      ])('are not taken for a card: %s keeps its own %i MB', async (model, vramMb) => {
        const { gpu } = await detectIntel(16_077, vramMb, model);

        expect(gpu).toMatchObject({ vendor: 'intel', model, unifiedMemory: false, vramMb });
      });

      it('leave room to download, load, and pin the model the Hub suggests', async () => {
        const profile = await detectIntel(16_077);
        const { registry, memory, puller } = modelServices();

        const suggested = registry.getRecommendedModelsForHardware(profile.tier, profile).find((m) => m.backend === 'ollama' && m.modality === 'llm');

        expect(suggested?.id).toBe('qwen3-5-4b');
        const footprintMb = suggested?.runtime.memoryFootprintMb ?? 0;
        await expect(puller.evaluatePull('qwen3-5-4b')).resolves.toMatchObject({ canPull: true });
        await expect(memory.canFitModel(profile, footprintMb)).resolves.toMatchObject({ fits: true });
        await expect(memory.canPinModel(profile, footprintMb)).resolves.toEqual({ canPin: true });
      });
    });

    // The firmware sets some of the memory aside for the graphics in an AMD processor: 512 MB on many laptops, several GB on
    // others. The Hub took that for a card of that size, and refused to download the model it had suggested itself.
    describe('graphics in an AMD processor', () => {
      /** What the amdgpu driver shows. Only graphics in a processor have a `vddnb` voltage. */
      type Card = { vramMb: number; gttMb?: number; inProcessor?: boolean };
      type Computer = { cpu?: string; ramMb: number; freeMb?: number; cards: Card[] };
      const inProcessor = (vramMb: number, gttMb?: number): Card => ({ vramMb, gttMb, inProcessor: true });

      const showComputer = ({ cpu = 'AMD Ryzen 5 5500H with Radeon Graphics', ramMb, freeMb = 10_000, cards }: Computer) => {
        // The recommender budgets Ryzen shared RAM as x86_64 even when Vitest runs on an ARM host.
        archOverride.value = 'x64';
        (si.graphics as any) = vi.fn().mockResolvedValue({
          controllers: cards.map((_card, index) => ({ vendor: 'Advanced Micro Devices, Inc. [AMD/ATI]', model: `Chip ${index}`, vram: 256 })),
        });
        (si.cpu as any) = vi.fn().mockResolvedValue({ cores: 8, brand: cpu });
        const files: Record<string, string> = {
          '/host/proc/meminfo': `MemTotal: ${ramMb * 1024} kB\nMemAvailable: ${freeMb * 1024} kB`,
          '/data/state/hardware/rocm.json': '{"available":true,"source":"host-dev-kfd"}',
        };
        cards.forEach((card, index) => {
          const device = `/sys/class/drm/card${index}/device`;
          files[`${device}/mem_info_vram_total`] = `${card.vramMb * 1024 * 1024}\n`;
          files[`${device}/mem_info_gtt_total`] = `${(card.gttMb ?? ramMb / 2) * 1024 * 1024}\n`;
          files[`${device}/hwmon/hwmon${index + 3}/in0_label`] = 'vddgfx\n';
          if (card.inProcessor) files[`${device}/hwmon/hwmon${index + 3}/in1_label`] = 'vddnb\n';
        });
        filesystemService.readTextFile.mockImplementation(async (filePath: string) => files[filePath] ?? null);
        filesystemService.listFiles.mockImplementation(async (dirPath: string) => {
          const inside = Object.keys(files).filter((file) => file.startsWith(`${dirPath}/`));
          return [...new Set(inside.map((file) => file.slice(dirPath.length + 1).split('/')[0] ?? ''))];
        });
        filesystemService.pathExists.mockResolvedValue(false);
        execAsyncMock.mockRejectedValue(new Error('no nvidia-smi on this computer'));
      };
      const detectAmd = (computer: Computer) => {
        showComputer(computer);
        return service.detect();
      };

      it.each([
        ['a laptop', { ramMb: 15_394, cards: [inProcessor(512, 7_697)] }, 'Radeon Graphics', 8_209],
        ['a laptop on Linux 5.15, which lends them 3 GB', { ramMb: 15_394, cards: [inProcessor(512, 3_072)] }, 'Radeon Graphics', 3_584],
        ['a mini PC that sets 8 GB aside', { ramMb: 23_940, cards: [inProcessor(8_192, 11_970)] }, 'Radeon Graphics', 20_162],
        [
          'a desktop whose processor does not mention them',
          { cpu: 'AMD Ryzen 7 9700X 8-Core Processor', ramMb: 29_700, cards: [inProcessor(2_048, 14_850)] },
          'AMD Radeon Graphics',
          16_898,
        ],
      ] as Array<[string, Computer, string, number]>)('share the memory of %s', async (_name, computer, model, addressableMb) => {
        const profile = await detectAmd(computer);

        expect(profile.gpu).toMatchObject({ available: true, vendor: 'amd', model, unifiedMemory: true, vramMb: addressableMb });
        // Ollama leaves them out, so its models have what is free, also past what the graphics can address.
        expect(profile.effectiveInferenceMemoryMb).toBe(10_000);
        expect(modelPoolFor(profile)).toBe('ram');
      });

      // A 5600U laptop with 16 GB says it has 15,296 MB, and was told that it can't run AI.
      it('do not make a 16 GB laptop too small for AI', async () => {
        expect((await detectAmd({ ramMb: 15_296, cards: [inProcessor(512)] })).tier).toBe('medium');
      });

      it.each([
        ['an RX 6600M beside them', { ramMb: 15_300, cards: [inProcessor(512), { vramMb: 8_176 }] }, 8_176],
        ['an RX 6600M the driver lists first', { ramMb: 15_300, cards: [{ vramMb: 8_176 }, inProcessor(512)] }, 8_176],
        ['a 2 GB card beside them', { ramMb: 31_400, cards: [{ vramMb: 2_048 }, inProcessor(512)] }, 2_048],
        ['a 2 GB card without them', { cpu: 'Core i5-9400F', ramMb: 31_900, cards: [{ vramMb: 2_048 }] }, 2_048],
        ['two RX 7900 XTX', { cpu: 'AMD Ryzen 9 7900X', ramMb: 63_400, cards: [inProcessor(512), { vramMb: 24_560 }, { vramMb: 24_560 }] }, 24_560],
      ] as Array<[string, Computer, number]>)('do not hide a separate card: %s', async (_name, computer, vramMb) => {
        const profile = await detectAmd(computer);

        expect(profile.gpu).toMatchObject({ vendor: 'amd', unifiedMemory: false, vramMb });
        expect(modelPoolFor(profile)).toBe('vram');
      });

      // Sized by the rest of their memory, these would lose the model they run today, or be offered one that never loads.
      it.each([
        ['4 of 16 GB are set aside', { ramMb: 11_800, cards: [inProcessor(4_096)] }, 'low'],
        ['16 of 32 GB are set aside', { ramMb: 15_700, cards: [inProcessor(16_384)] }, 'high'],
        ['the computer has 8 GB', { ramMb: 7_322, cards: [inProcessor(512)] }, 'insufficient'],
      ] as Array<[string, Computer, string]>)('keep the size of a card where %s', async (_name, computer, tier) => {
        const profile = await detectAmd(computer);

        expect(profile.gpu).toMatchObject({ vendor: 'amd', unifiedMemory: false, vramMb: computer.cards[0]?.vramMb });
        expect(profile.tier).toBe(tier);
      });

      it('keep the size of a card when the driver does not say what they are', async () => {
        expect((await detectAmd({ ramMb: 15_394, cards: [{ vramMb: 512 }] })).gpu.unifiedMemory).toBe(false);

        showComputer({ ramMb: 15_394, cards: [inProcessor(512)] });
        const listFiles = filesystemService.listFiles.getMockImplementation();
        filesystemService.listFiles.mockImplementation(async (dirPath) => {
          if (dirPath.endsWith('/hwmon')) throw new Error('EACCES');
          return (await listFiles?.(dirPath)) ?? null;
        });
        expect((await service.detect()).gpu.unifiedMemory).toBe(false);
      });

      it.each([
        ['a 16 GB laptop', { ramMb: 15_394, cards: [inProcessor(512)] }, 'qwen3-5-4b'],
        ['a 16 GB laptop that was told it cannot run AI', { ramMb: 15_296, cards: [inProcessor(512)] }, 'qwen3-5-4b'],
        ['a 32 GB laptop', { ramMb: 31_160, freeMb: 25_016, cards: [inProcessor(512)] }, 'gemma4-26b-mtp'],
        ['a 32 GB laptop on Linux 5.15', { ramMb: 31_160, freeMb: 25_016, cards: [inProcessor(512, 3_072)] }, 'gemma4-26b-mtp'],
        ['a 32 GB laptop that sets 4 GB aside', { ramMb: 27_600, freeMb: 17_940, cards: [inProcessor(4_096)] }, 'gemma4-12b'],
        [
          'a 32 GB desktop whose processor does not mention them',
          { cpu: 'AMD Ryzen 7 9700X 8-Core Processor', ramMb: 29_700, freeMb: 23_556, cards: [inProcessor(2_048)] },
          'gemma4-26b-mtp',
        ],
      ] as Array<[string, Computer, string]>)('leave room to download, load, and pin the suggested model on %s', async (_name, computer, id) => {
        const profile = await detectAmd(computer);
        const { registry, memory, puller } = modelServices();

        const suggested = registry.getRecommendedModelsForHardware(profile.tier, profile).find((m) => m.backend === 'ollama' && m.modality === 'llm');

        expect(suggested?.id).toBe(id);
        const footprintMb = suggested?.runtime.memoryFootprintMb ?? 0;
        await expect(puller.evaluatePull(id)).resolves.toMatchObject({ canPull: true });
        await expect(memory.canFitModel(profile, footprintMb)).resolves.toMatchObject({ fits: true });
        await expect(memory.canPinModel(profile, footprintMb)).resolves.toEqual({ canPin: true });
      });
    });

    it('S-HW-1.2: SHALL set gpu.vendor to none when no GPU detected', async () => {
      (si.graphics as any) = vi.fn().mockResolvedValue({ controllers: [{ vendor: '', model: '', vram: 0 }] });
      (si.cpu as any) = vi.fn().mockResolvedValue({ cores: 4, brand: 'Intel' });
      filesystemService.readTextFile.mockResolvedValue('MemTotal: 16777216\nMemAvailable: 8388608');

      const profile = await service.detect();

      expect(profile.gpu.vendor).toBe('none');
      expect(profile.gpu.available).toBe(false);
    });

    it('SHALL prefer discrete NVIDIA GPU when multiple controllers are reported', async () => {
      (si.graphics as any) = vi.fn().mockResolvedValue({
        controllers: [
          { vendor: 'Intel', model: 'Intel UHD Graphics', vram: 128, driverVersion: '1.0' },
          { vendor: 'NVIDIA', model: 'NVIDIA GeForce RTX 4090', vram: 24564, memoryTotal: 24564, driverVersion: '535.129.03' },
        ],
      });
      (si.cpu as any) = vi.fn().mockResolvedValue({ cores: 16, brand: 'AMD Ryzen 9' });
      filesystemService.readTextFile.mockResolvedValue('MemTotal: 67108864\nMemAvailable: 50331648');

      const profile = await service.detect();

      expect(profile.gpu.available).toBe(true);
      expect(profile.gpu.vendor).toBe('nvidia');
      expect(profile.gpu.model).toContain('RTX 4090');
      expect(profile.gpu.vramMb).toBe(24564);
    });

    it('SHALL correct WMI-capped VRAM (4095 MB) for >4 GB NVIDIA cards via nvidia-smi', async () => {
      // On Windows, systeminformation reads VRAM from WMI AdapterRAM (32-bit, saturates at 4095 MB),
      // so an 8 GB RTX 3080 Laptop GPU reports ~4 GB — 1 MB under the 4096 MB tier threshold.
      (si.graphics as any) = vi.fn().mockResolvedValue({
        controllers: [{ vendor: 'NVIDIA', model: 'NVIDIA GeForce RTX 3080 Laptop GPU', vram: 4095, driverVersion: '581.80' }],
      });
      process.env.CI_HUB_HOST_PLATFORM = 'win32';
      vi.spyOn(service as any, 'detectDockerInfo').mockResolvedValue({ nvidiaRuntime: true, containerHostKind: 'native-linux' });
      execAsyncMock.mockImplementation(async (command: string) => {
        if (command.includes('--query-gpu=name,memory.total,driver_version')) {
          return { stdout: 'NVIDIA GeForce RTX 3080 Laptop GPU, 8192, 581.80\n' };
        }
        return { stdout: '{}' };
      });
      (si.cpu as any) = vi.fn().mockResolvedValue({ cores: 16, brand: 'Intel Core i9' });
      filesystemService.readTextFile.mockResolvedValue('MemTotal: 67108864\nMemAvailable: 50331648');

      const profile = await service.detect();

      expect(profile.gpu.vendor).toBe('nvidia');
      expect(profile.gpu.vramMb).toBe(8192);
      expect(profile.tier).toBe('medium');
    });

    it('SHALL select the most capable NVIDIA GPU as a unit when correcting WMI-capped readings', async () => {
      // Multi-GPU Windows host: both controllers are WMI-capped to 4095 MB so they tie, and SI happens
      // to surface the lower-end card. The corrected VRAM and the reported model must come from the
      // same (most capable) GPU rather than pairing the 4090's VRAM with the 3060's name.
      process.env.CI_HUB_HOST_PLATFORM = 'win32';
      (si.graphics as any) = vi.fn().mockResolvedValue({
        controllers: [{ vendor: 'NVIDIA', model: 'NVIDIA GeForce RTX 3060', vram: 4095, driverVersion: '581.80' }],
      });
      vi.spyOn(service as any, 'detectDockerInfo').mockResolvedValue({ nvidiaRuntime: true, containerHostKind: 'native-linux' });
      execAsyncMock.mockImplementation(async (command: string) => {
        if (command.includes('--query-gpu=name,memory.total,driver_version')) {
          return { stdout: 'NVIDIA GeForce RTX 3060, 8192, 581.80\nNVIDIA GeForce RTX 4090, 24564, 581.80\n' };
        }
        return { stdout: '{}' };
      });
      (si.cpu as any) = vi.fn().mockResolvedValue({ cores: 16, brand: 'Intel Core i9' });
      filesystemService.readTextFile.mockResolvedValue('MemTotal: 67108864\nMemAvailable: 50331648');

      const profile = await service.detect();

      expect(profile.gpu.vramMb).toBe(24564);
      expect(profile.gpu.model).toBe('NVIDIA GeForce RTX 4090');
      expect(profile.tier).toBe('high');
    });

    it('SHALL keep the systeminformation VRAM when it already exceeds the nvidia-smi reading', async () => {
      (si.graphics as any) = vi.fn().mockResolvedValue({
        controllers: [{ vendor: 'NVIDIA', model: 'RTX 4090', vram: 24576, memoryTotal: 24576, driverVersion: '535.129.03' }],
      });
      execAsyncMock.mockImplementation(async (command: string) => {
        if (command.includes('--query-gpu=name,memory.total,driver_version')) {
          return { stdout: 'NVIDIA GeForce RTX 4090, 24564, 535.129.03\n' };
        }
        return { stdout: '{}' };
      });
      (si.cpu as any) = vi.fn().mockResolvedValue({ cores: 16, brand: 'AMD Ryzen 9' });
      filesystemService.readTextFile.mockResolvedValue('MemTotal: 67108864\nMemAvailable: 50331648');

      const profile = await service.detect();

      expect(profile.gpu.vramMb).toBe(24576);
    });

    it('SHALL NOT spawn nvidia-smi when systeminformation reports a plausible NVIDIA VRAM', async () => {
      // A plausible reading (not sub-512 MB, not in the Windows WMI cap band) is trusted as-is, so the
      // 5s-timeout nvidia-smi call is skipped on the common path — even on Windows.
      process.env.CI_HUB_HOST_PLATFORM = 'win32';
      (si.graphics as any) = vi.fn().mockResolvedValue({
        controllers: [{ vendor: 'NVIDIA', model: 'NVIDIA GeForce RTX 3070', vram: 8192, driverVersion: '535.129.03' }],
      });
      vi.spyOn(service as any, 'detectDockerInfo').mockResolvedValue({ nvidiaRuntime: true, containerHostKind: 'native-linux' });
      const smiSpy = vi.spyOn(service as any, 'detectLargestNvidiaGpuViaSmi');
      (si.cpu as any) = vi.fn().mockResolvedValue({ cores: 16, brand: 'AMD Ryzen 9' });
      filesystemService.readTextFile.mockResolvedValue('MemTotal: 67108864\nMemAvailable: 50331648');

      const profile = await service.detect();

      expect(profile.gpu.vramMb).toBe(8192);
      expect(profile.tier).toBe('medium');
      expect(smiSpy).not.toHaveBeenCalled();
    });

    it('SHALL clamp a WMI-capped reading to the 4 GB floor when nvidia-smi cannot recover the true VRAM', async () => {
      // Windows host: SI reports the capped 4095 MB and nvidia-smi is unavailable. The field saturated,
      // so the card has >=4 GB — it must degrade to `low`, not be mislabeled cpu-only at the threshold.
      process.env.CI_HUB_HOST_PLATFORM = 'win32';
      (si.graphics as any) = vi.fn().mockResolvedValue({
        controllers: [{ vendor: 'NVIDIA', model: 'NVIDIA GeForce RTX 3080 Laptop GPU', vram: 4095, driverVersion: '581.80' }],
      });
      vi.spyOn(service as any, 'detectDockerInfo').mockResolvedValue({ nvidiaRuntime: true, containerHostKind: 'native-linux' });
      execAsyncMock.mockImplementation(async (command: string) => {
        if (command.includes('--query-gpu=name,memory.total,driver_version')) {
          throw new Error('nvidia-smi missing');
        }
        return { stdout: '{}' };
      });
      (si.cpu as any) = vi.fn().mockResolvedValue({ cores: 16, brand: 'Intel Core i9' });
      filesystemService.readTextFile.mockResolvedValue('MemTotal: 67108864\nMemAvailable: 50331648');

      const profile = await service.detect();

      expect(profile.gpu.vendor).toBe('nvidia');
      expect(profile.gpu.model).toBe('NVIDIA GeForce RTX 3080 Laptop GPU');
      expect(profile.gpu.vramMb).toBe(4096);
      expect(profile.tier).toBe('low');
    });

    it('SHALL trust a 4096 MB Windows reading as a real 4 GB GPU without cross-checking', async () => {
      // NVIDIA saturates the WMI cap at 4095 MB, so a 4096 MB reading comes from the reliable 64-bit
      // registry path (a genuine 4 GB card) and must not trigger the nvidia-smi cross-check.
      process.env.CI_HUB_HOST_PLATFORM = 'win32';
      (si.graphics as any) = vi.fn().mockResolvedValue({
        controllers: [{ vendor: 'NVIDIA', model: 'NVIDIA GeForce GTX 1650', vram: 4096, driverVersion: '581.80' }],
      });
      vi.spyOn(service as any, 'detectDockerInfo').mockResolvedValue({ nvidiaRuntime: true, containerHostKind: 'native-linux' });
      const smiSpy = vi.spyOn(service as any, 'detectLargestNvidiaGpuViaSmi');
      (si.cpu as any) = vi.fn().mockResolvedValue({ cores: 16, brand: 'Intel Core i9' });
      filesystemService.readTextFile.mockResolvedValue('MemTotal: 67108864\nMemAvailable: 50331648');

      const profile = await service.detect();

      expect(profile.gpu.vramMb).toBe(4096);
      expect(profile.tier).toBe('low');
      expect(smiSpy).not.toHaveBeenCalled();
    });

    it('SHALL fallback to nvidia-smi when systeminformation omits controllers', async () => {
      (si.graphics as any) = vi.fn().mockResolvedValue({ controllers: [] });
      execAsyncMock.mockImplementation(async (command: string) => {
        if (command.includes('--query-gpu=name,memory.total,driver_version')) {
          return { stdout: 'NVIDIA GeForce RTX 4090, 24564, 550.54.14\n' };
        }
        return { stdout: '{}' };
      });
      (si.cpu as any) = vi.fn().mockResolvedValue({ cores: 16, brand: 'AMD Ryzen 9' });
      filesystemService.readTextFile.mockResolvedValue('MemTotal: 67108864\nMemAvailable: 50331648');

      const profile = await service.detect();

      expect(profile.gpu.available).toBe(true);
      expect(profile.gpu.vendor).toBe('nvidia');
      expect(profile.gpu.model).toBe('NVIDIA GeForce RTX 4090');
      expect(profile.gpu.vramMb).toBe(24564);
      expect(profile.gpu.driverVersion).toBe('550.54.14');
    });

    it('SHALL fallback to /proc/driver/nvidia when nvidia-smi is unavailable', async () => {
      (si.graphics as any) = vi.fn().mockResolvedValue({
        controllers: [{ vendor: 'Intel', model: 'Intel UHD Graphics', vram: 128, driverVersion: '1.0' }],
      });
      filesystemService.readTextFile.mockImplementation(async (filePath: string) => {
        if (filePath === '/host/proc/meminfo') {
          return 'MemTotal: 67108864\nMemAvailable: 50331648';
        }
        if (filePath === '/data/state/hardware/nvidia.json') {
          return JSON.stringify({
            model: 'NVIDIA GeForce RTX 3080 Laptop GPU',
            vramMb: 8192,
            driverVersion: '595.71.05',
          });
        }
        return null;
      });
      execAsyncMock.mockImplementation(async (command: string) => {
        if (command.includes('--query-gpu=name,memory.total,driver_version')) {
          throw new Error('nvidia-smi missing');
        }
        if (command.includes('/proc/driver/nvidia/gpus/*/information')) {
          return {
            stdout: 'Model:           NVIDIA GeForce RTX 3080 Laptop GPU\nGPU UUID:        GPU-test\nGPU Firmware:    595.71.05\n',
          };
        }
        if (command.includes('/proc/driver/nvidia/version')) {
          return {
            stdout: 'NVRM version: NVIDIA UNIX Open Kernel Module for x86_64  595.71.05  Release Build\n',
          };
        }
        return { stdout: '{}' };
      });
      (si.cpu as any) = vi.fn().mockResolvedValue({ cores: 16, brand: 'Intel Core i7' });

      const profile = await service.detect();

      expect(profile.gpu.available).toBe(true);
      expect(profile.gpu.vendor).toBe('nvidia');
      expect(profile.gpu.model).toBe('NVIDIA GeForce RTX 3080 Laptop GPU');
      expect(profile.gpu.vramMb).toBe(8192);
      expect(profile.gpu.driverVersion).toBe('595.71.05');
    });

    it('SHALL augment detected NVIDIA GPUs with cached host VRAM when procfs lacks memory data', async () => {
      (si.graphics as any) = vi.fn().mockResolvedValue({
        controllers: [{ vendor: 'Intel', model: 'Intel UHD Graphics', vram: 128, driverVersion: '1.0' }],
      });
      filesystemService.readTextFile.mockImplementation(async (filePath: string) => {
        if (filePath === '/host/proc/meminfo') {
          return 'MemTotal: 67108864\nMemAvailable: 50331648';
        }
        if (filePath === '/data/state/hardware/nvidia.json') {
          return JSON.stringify({
            model: 'NVIDIA GeForce RTX 3090',
            vramMb: 24576,
            driverVersion: '580.65.06',
          });
        }
        return null;
      });
      execAsyncMock.mockImplementation(async (command: string) => {
        if (command.includes('--query-gpu=name,memory.total,driver_version')) {
          throw new Error('nvidia-smi missing');
        }
        if (command.includes('/proc/driver/nvidia/gpus/*/information')) {
          return {
            stdout: 'Model:           NVIDIA GeForce RTX 3090\nGPU UUID:        GPU-test\n',
          };
        }
        if (command.includes('/proc/driver/nvidia/version')) {
          return {
            stdout: 'NVRM version: NVIDIA UNIX Open Kernel Module for x86_64  580.65.06  Release Build\n',
          };
        }
        return { stdout: '{}' };
      });
      (si.cpu as any) = vi.fn().mockResolvedValue({ cores: 24, brand: 'AMD Ryzen 9' });

      const profile = await service.detect();

      expect(profile.gpu.available).toBe(true);
      expect(profile.gpu.vendor).toBe('nvidia');
      expect(profile.gpu.model).toBe('NVIDIA GeForce RTX 3090');
      expect(profile.gpu.vramMb).toBe(24576);
      expect(profile.gpu.driverVersion).toBe('580.65.06');
    });

    it('SHALL fallback to cached host probe when nvidia-smi and procfs are unavailable', async () => {
      (si.graphics as any) = vi.fn().mockResolvedValue({ controllers: [] });
      filesystemService.readTextFile.mockImplementation(async (filePath: string) => {
        if (filePath === '/host/proc/meminfo') {
          return 'MemTotal: 67108864\nMemAvailable: 50331648';
        }
        if (filePath === '/data/state/hardware/nvidia.json') {
          return JSON.stringify({
            model: 'NVIDIA GeForce RTX 3080 Laptop GPU',
            vramMb: 8192,
            driverVersion: '595.71.05',
          });
        }
        return null;
      });
      execAsyncMock.mockImplementation(async (command: string) => {
        if (command.includes('--query-gpu=name,memory.total,driver_version')) {
          throw new Error('nvidia-smi missing');
        }
        if (command.includes('/proc/driver/nvidia/gpus/*/information')) {
          throw new Error('procfs missing');
        }
        if (command.includes('/proc/driver/nvidia/version')) {
          throw new Error('procfs missing');
        }
        return { stdout: '{}' };
      });
      (si.cpu as any) = vi.fn().mockResolvedValue({ cores: 16, brand: 'Intel Core i7' });

      const profile = await service.detect();

      expect(profile.gpu.available).toBe(true);
      expect(profile.gpu.vendor).toBe('nvidia');
      expect(profile.gpu.model).toBe('NVIDIA GeForce RTX 3080 Laptop GPU');
      expect(profile.gpu.vramMb).toBe(8192);
      expect(profile.gpu.driverVersion).toBe('595.71.05');
    });

    // beta-nas, 2026-09-21: RTX A1000 on the host (driver 595, nvidia.json written by
    // init-gpu-runtime), lspci visible inside the container, `docker info` without the nvidia
    // runtime. The tier was cpu-only next to beta-red's medium.
    describe('NVIDIA proven by the host, no container runtime', () => {
      const betaNasContainerView = () => {
        (si.graphics as any) = vi.fn().mockResolvedValue({
          controllers: [
            { vendor: 'NVIDIA Corporation', model: 'GA107GL [RTX A1000]', vram: 8192, driverVersion: '' },
            { vendor: 'Advanced Micro Devices, Inc. [AMD/ATI]', model: 'Strix [Radeon 880M / 890M]', vram: 512, driverVersion: '' },
          ],
        });
        (si.cpu as any) = vi.fn().mockResolvedValue({ cores: 24, brand: 'AMD Ryzen AI 9 HX PRO 370 w/ Radeon 890M' });
        vi.spyOn(service as any, 'detectDockerInfo').mockResolvedValue({ nvidiaRuntime: false, containerHostKind: 'native-linux' });
        filesystemService.pathExists.mockResolvedValue(false);
        filesystemService.listFiles.mockResolvedValue([]);
      };
      const meminfo = 'MemTotal: 65536000\nMemAvailable: 40000000';
      const DAY_MS = 24 * 60 * 60 * 1000;
      // beta-nas as read 2026-09-21: host up since 2026-09-10T01:44Z (btime 1789004644, the same
      // /proc/uptime inside the ci-hub container), nvidia.json written by `cihub up` on
      // 2026-09-19T02:39Z — nine days into the boot, three days old. Within the boot: a proof.
      const hostUpForDays = (days: number) => {
        uptimeOverride.value = days * 24 * 60 * 60;
      };
      const noControllerInContainer = () => {
        (si.graphics as any) = vi.fn().mockResolvedValue({ controllers: [] });
        execAsyncMock.mockImplementation(async (command: string) => {
          if (command.includes('nvidia-smi') || command.includes('/proc/driver/nvidia')) throw new Error('not in the container');
          return { stdout: '{}' };
        });
      };
      const nvidiaJsonOnly = (probe: Record<string, unknown>) => {
        filesystemService.readTextFile.mockImplementation(async (filePath: string) =>
          filePath === '/data/state/hardware/nvidia.json' ? JSON.stringify(probe) : meminfo,
        );
      };

      it('SHALL tier a discrete NVIDIA card by its VRAM when only the HOST proves it (nvidia.json), keeping runtimeAvailable=false', async () => {
        betaNasContainerView();
        hostUpForDays(11);
        nvidiaJsonOnly({
          model: 'NVIDIA RTX A1000',
          vramMb: 8188,
          driverVersion: '595.91.07',
          source: 'host-nvidia-smi',
          updatedAt: new Date(Date.now() - 3 * DAY_MS).toISOString(),
        });

        const profile = await service.detect();

        // The container's 8192 is lspci's BAR. The card's size and name are what the host's
        // nvidia-smi says. 8188 MiB is an 8 GB card, so it tiers medium.
        expect(profile.gpu.vendor).toBe('nvidia');
        expect(profile.gpu.model).toBe('NVIDIA RTX A1000');
        expect(profile.gpu.vramMb).toBe(8188);
        expect(profile.gpu.driverVersion).toBe('595.91.07');
        expect(profile.gpu.runtimeAvailable).toBe(false);
        expect(profile.gpu.hostNvidiaAvailable).toBe(true);
        expect(profile.tier).toBe('medium');
        expect(profile.effectiveInferenceMemoryMb).toBe(8188);
      });

      it('SHALL tier high from the host probe VRAM when the container sees no controller at all', async () => {
        betaNasContainerView();
        noControllerInContainer();
        hostUpForDays(11);
        nvidiaJsonOnly({
          model: 'NVIDIA GeForce RTX 3090',
          vramMb: 24576,
          driverVersion: '595.91.07',
          updatedAt: new Date(Date.now() - 3 * DAY_MS).toISOString(),
        });

        const profile = await service.detect();

        expect(profile.gpu.available).toBe(true);
        expect(profile.gpu.vendor).toBe('nvidia');
        expect(profile.gpu.vramMb).toBe(24576);
        expect(profile.gpu.runtimeAvailable).toBe(false);
        expect(profile.gpu.hostNvidiaAvailable).toBe(true);
        expect(profile.tier).toBe('high');
      });

      it('SHALL NOT take an nvidia.json from a previous boot as the host proof — it still names the card, it no longer vouches for the driver', async () => {
        betaNasContainerView();
        noControllerInContainer();
        // Rebooted an hour ago (a kernel update, say); Docker's restart policy brought the Hub back
        // without a `cihub up`, so the file is the one from three days before.
        hostUpForDays(1 / 24);
        nvidiaJsonOnly({
          model: 'NVIDIA GeForce RTX 3090',
          vramMb: 24576,
          driverVersion: '595.91.07',
          updatedAt: new Date(Date.now() - 3 * DAY_MS).toISOString(),
        });

        const profile = await service.detect();

        expect(profile.gpu.available).toBe(true);
        expect(profile.gpu.model).toBe('NVIDIA GeForce RTX 3090');
        expect(profile.gpu.vramMb).toBe(24576);
        expect(profile.gpu.hostNvidiaAvailable).toBe(false);
        expect(profile.tier).toBe('cpu-only');
      });

      it('SHALL NOT take an nvidia.json without a parseable updatedAt as the host proof', async () => {
        betaNasContainerView();
        hostUpForDays(11);
        nvidiaJsonOnly({ model: 'NVIDIA RTX A1000', vramMb: 8188, driverVersion: '595.91.07', updatedAt: 'yesterday-ish' });

        const profile = await service.detect();

        expect(profile.gpu.hostNvidiaAvailable).toBe(false);
        expect(profile.tier).toBe('cpu-only');
      });

      it('SHALL NOT take an nvidia.json stamped well ahead of the Hub clock as the host proof (same symmetric rule as the process file)', async () => {
        betaNasContainerView();
        hostUpForDays(11);
        nvidiaJsonOnly({
          model: 'NVIDIA RTX A1000',
          vramMb: 8188,
          driverVersion: '595.91.07',
          updatedAt: new Date(Date.now() + DAY_MS).toISOString(),
        });

        const profile = await service.detect();

        expect(profile.gpu.hostNvidiaAvailable).toBe(false);
        expect(profile.tier).toBe('cpu-only');
      });

      it('SHALL still take a fresh gpu_processes.json as the host proof when the nvidia.json is from a previous boot', async () => {
        betaNasContainerView();
        hostUpForDays(1 / 24);
        nvidiaJsonOnly({
          model: 'NVIDIA RTX A1000',
          vramMb: 8188,
          driverVersion: '595.91.07',
          updatedAt: new Date(Date.now() - 3 * DAY_MS).toISOString(),
        });
        filesystemService.readJsonFile.mockImplementation(async (filePath: string) =>
          filePath === '/data/state/hardware/gpu_processes.json'
            ? { schemaVersion: 1, sampledAt: new Date().toISOString(), source: 'nvidia-smi', vendor: 'nvidia', processes: [] }
            : null,
        );

        const profile = await service.detect();

        expect(profile.gpu.hostNvidiaAvailable).toBe(true);
        expect(profile.tier).toBe('medium');
      });

      it('SHALL accept a fresh host gpu_processes.json for the nvidia vendor as the host proof when nvidia.json is absent (VRAM unknown, so low)', async () => {
        betaNasContainerView();
        filesystemService.readTextFile.mockImplementation(async () => meminfo);
        filesystemService.readJsonFile.mockImplementation(async (filePath: string) =>
          filePath === '/data/state/hardware/gpu_processes.json'
            ? {
                schemaVersion: 1,
                sampledAt: new Date().toISOString(),
                source: 'nvidia-smi',
                vendor: 'nvidia',
                processes: [{ pid: 1540319, processName: '/usr/local/lib/ollama/llama-server', vramMb: 1624 }],
              }
            : null,
        );

        const profile = await service.detect();

        // The process file proves the driver but carries no total. The container's 8192 is
        // lspci's BAR, so the card's memory is unknown until a probe says it.
        expect(profile.gpu.runtimeAvailable).toBe(false);
        expect(profile.gpu.hostNvidiaAvailable).toBe(true);
        expect(profile.gpu.vramMb).toBe(0);
        expect(profile.tier).toBe('low');
      });

      it('SHALL ignore a stale gpu_processes.json: a dead writer proves nothing about the host', async () => {
        betaNasContainerView();
        filesystemService.readTextFile.mockImplementation(async () => meminfo);
        filesystemService.readJsonFile.mockImplementation(async (filePath: string) =>
          filePath === '/data/state/hardware/gpu_processes.json'
            ? { schemaVersion: 1, sampledAt: new Date(Date.now() - 10 * 60_000).toISOString(), vendor: 'nvidia', processes: [] }
            : null,
        );

        const profile = await service.detect();

        expect(profile.gpu.hostNvidiaAvailable).toBe(false);
        expect(profile.tier).toBe('cpu-only');
      });

      it('SHALL keep an NVIDIA box on cpu-only when neither the container runtime nor any host probe answers', async () => {
        betaNasContainerView();
        filesystemService.readTextFile.mockImplementation(async () => meminfo);

        const profile = await service.detect();

        expect(profile.gpu.vendor).toBe('nvidia');
        expect(profile.gpu.runtimeAvailable).toBe(false);
        expect(profile.gpu.hostNvidiaAvailable).toBe(false);
        expect(profile.tier).toBe('cpu-only');
        expect(loggerService.warn).toHaveBeenCalledWith(expect.stringContaining('NVIDIA container runtime is unavailable'));
      });

      it('SHALL leave hostNvidiaAvailable off the profile of an AMD card', async () => {
        (si.graphics as any) = vi.fn().mockResolvedValue({
          controllers: [{ vendor: 'Advanced Micro Devices', model: 'Radeon RX 7900 XTX', vram: 24576, driverVersion: '6.2.0' }],
        });
        (si.cpu as any) = vi.fn().mockResolvedValue({ cores: 16, brand: 'AMD Ryzen 9' });
        filesystemService.listFiles.mockResolvedValue([]);
        filesystemService.pathExists.mockResolvedValue(false);
        filesystemService.readTextFile.mockImplementation(async (filePath: string) => {
          if (filePath === '/data/state/hardware/rocm.json') return '{"available":true,"source":"host-dev-kfd"}';
          return meminfo;
        });

        const profile = await service.detect();

        expect(profile.gpu.vendor).toBe('amd');
        expect(profile.gpu.hostNvidiaAvailable).toBeUndefined();
        expect(profile.gpu.hostRocmKfdAvailable).toBe(true);
        expect(profile.tier).toBe('high');
      });
    });

    it('should detect AMD GPU vendor', async () => {
      (si.graphics as any) = vi.fn().mockResolvedValue({
        controllers: [{ vendor: 'Advanced Micro Devices', model: 'Radeon RX 7900 XTX', vram: 24576, driverVersion: '6.2.0' }],
      });
      (si.cpu as any) = vi.fn().mockResolvedValue({ cores: 16, brand: 'AMD Ryzen 9' });
      filesystemService.readTextFile.mockResolvedValue('MemTotal: 67108864\nMemAvailable: 50331648');

      const profile = await service.detect();

      expect(profile.gpu.vendor).toBe('amd');
      expect(profile.gpu.available).toBe(true);
    });

    it('SHALL fallback to cached AMD host probe with full VRAM when the container cannot see the GPU', async () => {
      // Simulates Windows + Docker Desktop: the container's systeminformation
      // reports no GPU, but the desktop AMD host probe captured the real 24 GB
      // VRAM via the 64-bit qwMemorySize registry value (not the 4 GB-clamped
      // 32-bit AdapterRAM).
      (si.graphics as any) = vi.fn().mockResolvedValue({ controllers: [] });
      filesystemService.readTextFile.mockImplementation(async (filePath: string) => {
        if (filePath === '/host/proc/meminfo') {
          return 'MemTotal: 67108864\nMemAvailable: 50331648';
        }
        if (filePath === '/data/state/hardware/amd.json') {
          return JSON.stringify({
            model: 'AMD Radeon RX 7900 XTX',
            vramMb: 24576,
            driverVersion: '31.0.24033.1003',
          });
        }
        return null;
      });
      execAsyncMock.mockImplementation(async () => {
        throw new Error('no GPU tooling in container');
      });
      (si.cpu as any) = vi.fn().mockResolvedValue({ cores: 16, brand: 'AMD Ryzen 9 7950X' });

      const profile = await service.detect();

      expect(profile.gpu.available).toBe(true);
      expect(profile.gpu.vendor).toBe('amd');
      expect(profile.gpu.model).toBe('AMD Radeon RX 7900 XTX');
      expect(profile.gpu.vramMb).toBe(24576);
      expect(profile.gpu.driverVersion).toBe('31.0.24033.1003');
    });

    it('SHALL augment a detected AMD GPU with cached host VRAM when the container reports an implausibly low value', async () => {
      (si.graphics as any) = vi.fn().mockResolvedValue({
        controllers: [{ vendor: 'Advanced Micro Devices', model: 'AMD Radeon RX 7900 XTX', vram: 256, driverVersion: '1.0' }],
      });
      filesystemService.readTextFile.mockImplementation(async (filePath: string) => {
        if (filePath === '/host/proc/meminfo') {
          return 'MemTotal: 67108864\nMemAvailable: 50331648';
        }
        if (filePath === '/data/state/hardware/amd.json') {
          return JSON.stringify({
            model: 'AMD Radeon RX 7900 XTX',
            vramMb: 24576,
            driverVersion: '31.0.24033.1003',
          });
        }
        return null;
      });
      execAsyncMock.mockImplementation(async () => {
        throw new Error('no GPU tooling in container');
      });
      (si.cpu as any) = vi.fn().mockResolvedValue({ cores: 16, brand: 'AMD Ryzen 9 7950X' });

      const profile = await service.detect();

      expect(profile.gpu.vendor).toBe('amd');
      expect(profile.gpu.vramMb).toBe(24576);
    });

    it('should set hostRocmAvailable from host ROCm probe cache', async () => {
      (si.graphics as any) = vi.fn().mockResolvedValue({
        controllers: [{ vendor: 'Advanced Micro Devices', model: 'Radeon RX 7900 XTX', vram: 24576, driverVersion: '6.2.0' }],
      });
      (si.cpu as any) = vi.fn().mockResolvedValue({ cores: 16, brand: 'AMD Ryzen 9' });
      filesystemService.readTextFile.mockImplementation(async (filePath: string) => {
        if (filePath === '/data/state/hardware/rocm.json') {
          return '{"available":true,"source":"host-dev-kfd"}';
        }
        return 'MemTotal: 67108864\nMemAvailable: 50331648';
      });
      filesystemService.pathExists.mockResolvedValue(false);

      const profile = await service.detect();

      expect(profile.gpu.vendor).toBe('amd');
      expect(profile.gpu.hostRocmAvailable).toBe(true);
      expect(profile.gpu.hostRocmKfdAvailable).toBe(true);
      expect(profile.gpu.runtimeAvailable).toBe(false);
    });

    it('SHALL tier a discrete AMD card by its VRAM when only the HOST has ROCm passthrough (container sees no /dev/kfd)', async () => {
      // systeminformation reports the lspci BAR (32 GB aperture) for a 24 GB RX 7900 XTX; sysfs has the truth.
      (si.graphics as any) = vi.fn().mockResolvedValue({
        controllers: [
          { vendor: 'Advanced Micro Devices, Inc. [AMD/ATI]', model: 'Navi 31 [Radeon RX 7900 XTX]', vram: 32768, driverVersion: '' },
          { vendor: 'Advanced Micro Devices, Inc. [AMD/ATI]', model: 'Raphael', vram: 256, driverVersion: '' },
        ],
      });
      (si.cpu as any) = vi.fn().mockResolvedValue({ cores: 24, brand: 'AMD Ryzen 9 7900X 12-Core Processor' });
      filesystemService.listFiles.mockImplementation(async (dirPath: string) =>
        dirPath === '/sys/class/drm' ? ['card0', 'card0-DP-4', 'card1', 'card1-DP-1', 'renderD128'] : [],
      );
      filesystemService.readTextFile.mockImplementation(async (filePath: string) => {
        if (filePath === '/data/state/hardware/rocm.json') return '{"available":true,"source":"host-dev-kfd"}';
        if (filePath === '/sys/class/drm/card0/device/mem_info_vram_total') return '536870912\n';
        if (filePath === '/sys/class/drm/card1/device/mem_info_vram_total') return '25753026560\n';
        return 'MemTotal: 64947200\nMemAvailable: 34543616';
      });
      // The Hub container itself has no /dev/kfd or /dev/dri.
      filesystemService.pathExists.mockResolvedValue(false);

      const profile = await service.detect();

      expect(profile.gpu.vendor).toBe('amd');
      expect(profile.gpu.vramMb).toBe(24560);
      expect(profile.gpu.runtimeAvailable).toBe(false);
      expect(profile.gpu.hostRocmKfdAvailable).toBe(true);
      expect(profile.tier).toBe('high');
    });

    it('SHALL report every discrete AMD card for the memory pool, and none of an iGPU carve-out', async () => {
      // beta-1: two RX 7900 XTX (card1, card2) and a Raphael iGPU (card0, 512 MB). vramMb stays the larger single card.
      (si.graphics as any) = vi.fn().mockResolvedValue({
        controllers: [
          { vendor: 'Advanced Micro Devices, Inc. [AMD/ATI]', model: 'Navi 31 [Radeon RX 7900 XTX]', vram: 32768, driverVersion: '' },
          { vendor: 'Advanced Micro Devices, Inc. [AMD/ATI]', model: 'Navi 31 [Radeon RX 7900 XTX]', vram: 32768, driverVersion: '' },
          { vendor: 'Advanced Micro Devices, Inc. [AMD/ATI]', model: 'Raphael', vram: 256, driverVersion: '' },
        ],
      });
      (si.cpu as any) = vi.fn().mockResolvedValue({ cores: 24, brand: 'AMD Ryzen 9 7900X 12-Core Processor' });
      filesystemService.listFiles.mockImplementation(async (dirPath: string) =>
        dirPath === '/sys/class/drm' ? ['card0', 'card0-DP-4', 'card1', 'card1-DP-1', 'card2', 'renderD128', 'renderD129'] : [],
      );
      filesystemService.readTextFile.mockImplementation(async (filePath: string) => {
        if (filePath === '/data/state/hardware/rocm.json') return '{"available":true,"source":"host-dev-kfd"}';
        if (filePath === '/sys/class/drm/card0/device/mem_info_vram_total') return '536870912\n';
        if (filePath === '/sys/class/drm/card1/device/mem_info_vram_total') return '25753026560\n';
        if (filePath === '/sys/class/drm/card2/device/mem_info_vram_total') return '25753026560\n';
        return 'MemTotal: 64947200\nMemAvailable: 34543616';
      });
      filesystemService.pathExists.mockResolvedValue(false);

      const profile = await service.detect();

      expect(profile.gpu.vramMb).toBe(24560);
      expect(profile.gpu.deviceCount).toBe(2);
      expect(profile.gpu.poolVramMb).toBe(49120);
      expect(profile.effectiveInferenceMemoryMb).toBe(49120);
    });

    it('SHALL leave deviceCount and poolVramMb off a single discrete card', async () => {
      (si.graphics as any) = vi.fn().mockResolvedValue({
        controllers: [{ vendor: 'Advanced Micro Devices, Inc. [AMD/ATI]', model: 'Navi 31 [Radeon RX 7900 XTX]', vram: 32768, driverVersion: '' }],
      });
      (si.cpu as any) = vi.fn().mockResolvedValue({ cores: 24, brand: 'AMD Ryzen 9 7900X 12-Core Processor' });
      filesystemService.listFiles.mockImplementation(async (dirPath: string) => (dirPath === '/sys/class/drm' ? ['card0', 'card1'] : []));
      filesystemService.readTextFile.mockImplementation(async (filePath: string) => {
        if (filePath === '/data/state/hardware/rocm.json') return '{"available":true,"source":"host-dev-kfd"}';
        if (filePath === '/sys/class/drm/card0/device/mem_info_vram_total') return '536870912\n';
        if (filePath === '/sys/class/drm/card1/device/mem_info_vram_total') return '25753026560\n';
        return 'MemTotal: 64947200\nMemAvailable: 34543616';
      });
      filesystemService.pathExists.mockResolvedValue(false);

      const profile = await service.detect();

      expect(profile.gpu.vramMb).toBe(24560);
      expect(profile.gpu).not.toHaveProperty('deviceCount');
      expect(profile.gpu).not.toHaveProperty('poolVramMb');
      expect(profile.effectiveInferenceMemoryMb).toBe(24560);
    });

    it('SHALL keep an AMD box on cpu-only when neither the container nor the host has ROCm device nodes', async () => {
      (si.graphics as any) = vi.fn().mockResolvedValue({
        controllers: [{ vendor: 'Advanced Micro Devices', model: 'Radeon RX 7900 XTX', vram: 24576, driverVersion: '6.2.0' }],
      });
      (si.cpu as any) = vi.fn().mockResolvedValue({ cores: 16, brand: 'AMD Ryzen 9' });
      filesystemService.listFiles.mockResolvedValue([]);
      filesystemService.readTextFile.mockImplementation(async (filePath: string) => {
        if (filePath === '/data/state/hardware/rocm.json') return '{"available":false,"source":"host-rocm-smi"}';
        return 'MemTotal: 67108864\nMemAvailable: 50331648';
      });
      filesystemService.pathExists.mockResolvedValue(false);

      const profile = await service.detect();

      expect(profile.gpu.hostRocmKfdAvailable).toBe(false);
      expect(profile.tier).toBe('cpu-only');
    });

    it('should set hostRocmAvailable when drivers are present but /dev/kfd is not ready', async () => {
      (si.graphics as any) = vi.fn().mockResolvedValue({
        controllers: [{ vendor: 'Advanced Micro Devices', model: 'Radeon RX 7900 XTX', vram: 24576, driverVersion: '6.2.0' }],
      });
      (si.cpu as any) = vi.fn().mockResolvedValue({ cores: 16, brand: 'AMD Ryzen 9' });
      filesystemService.readTextFile.mockImplementation(async (filePath: string) => {
        if (filePath === '/data/state/hardware/rocm.json') {
          return '{"available":false,"source":"host-rocm-smi"}';
        }
        return 'MemTotal: 67108864\nMemAvailable: 50331648';
      });
      filesystemService.pathExists.mockResolvedValue(false);

      const profile = await service.detect();

      expect(profile.gpu.vendor).toBe('amd');
      expect(profile.gpu.hostRocmAvailable).toBe(true);
      expect(profile.gpu.hostRocmKfdAvailable).toBe(false);
      expect(profile.gpu.runtimeAvailable).toBe(false);
    });

    it('SHALL parse rocm-smi VRAM total bytes instead of the card column', async () => {
      (si.graphics as any) = vi.fn().mockResolvedValue({
        controllers: [{ vendor: 'Advanced Micro Devices', model: 'Radeon RX 7900 XTX', vram: 0, driverVersion: '6.2.0' }],
      });
      execAsyncMock.mockImplementation(async (command: string) => {
        if (command === 'rocm-smi --showmeminfo vram --csv') {
          return {
            stdout: 'card,VRAM Total Memory (B),VRAM Total Used Memory (B)\ncard0,17179869184,1073741824\n',
          };
        }
        return { stdout: '{}' };
      });
      (si.cpu as any) = vi.fn().mockResolvedValue({ cores: 16, brand: 'AMD Ryzen 9' });
      filesystemService.readTextFile.mockResolvedValue('MemTotal: 67108864\nMemAvailable: 50331648');

      const profile = await service.detect();

      expect(profile.gpu.vendor).toBe('amd');
      expect(profile.gpu.available).toBe(true);
      expect(profile.gpu.vramMb).toBe(16384);
    });

    it('should use host platform override for macOS GPU detection', async () => {
      process.env.CI_HUB_HOST_PLATFORM = 'darwin';
      // An Intel Mac with a discrete Radeon Pro — that is what this fixture describes, and the arch
      // now matters: a darwin host on arm64 is treated as Apple Silicon (see HW-mac-native below),
      // so leaving this to the developer's own machine would make the test pass or fail by laptop.
      archOverride.value = 'x64';
      const detectMacGpuSpy = vi.spyOn(service as any, 'detectMacGpu').mockResolvedValue({
        available: true,
        vendor: 'amd',
        model: 'Radeon Pro',
        vramMb: 8192,
        driverVersion: '',
      });
      (si.cpu as any) = vi.fn().mockResolvedValue({ cores: 8, brand: 'Intel Core i9' });
      filesystemService.readTextFile.mockResolvedValue('MemTotal: 33554432\nMemAvailable: 16777216');

      const profile = await service.detect();

      expect(detectMacGpuSpy).toHaveBeenCalledTimes(1);
      expect(profile.gpu.vendor).toBe('amd');
    });
  });

  // ─── S-HW-3: Hardware Tiers ────────────────────────────────────────

  describe('Hardware tier computation (HW-3)', () => {
    it('S-HW-3.1: high tier for ≥16 GB VRAM', () => {
      const tier = service.computeTier(
        { available: true, vendor: 'nvidia', model: 'RTX 4090', vramMb: 24576, unifiedMemory: false, driverVersion: '', runtimeAvailable: true },
        { totalMb: 65536, availableMb: 32768 },
      );
      expect(tier).toBe('high');
    });

    it('S-HW-3.1: medium tier for 8-16 GB VRAM', () => {
      const tier = service.computeTier(
        { available: true, vendor: 'nvidia', model: 'RTX 3070', vramMb: 8192, unifiedMemory: false, driverVersion: '', runtimeAvailable: true },
        { totalMb: 32768, availableMb: 16384 },
      );
      expect(tier).toBe('medium');
    });

    it('S-HW-3.1: low tier for 4-8 GB VRAM', () => {
      const tier = service.computeTier(
        { available: true, vendor: 'nvidia', model: 'GTX 1650', vramMb: 4096, unifiedMemory: false, driverVersion: '', runtimeAvailable: true },
        { totalMb: 16384, availableMb: 8192 },
      );
      expect(tier).toBe('low');
    });

    it('S-HW-3.1: low tier when discrete GPU runtime is ready but VRAM is unknown (0)', () => {
      const tier = service.computeTier(
        { available: true, vendor: 'nvidia', model: 'RTX 3080', vramMb: 0, unifiedMemory: false, driverVersion: '', runtimeAvailable: true },
        { totalMb: 32768, availableMb: 16384 },
      );
      expect(tier).toBe('low');
    });

    it('S-HW-3.1: low tier when SI reports PCIe framebuffer (32 MB) instead of real GDDR VRAM', () => {
      const tier = service.computeTier(
        { available: true, vendor: 'nvidia', model: 'RTX 3080', vramMb: 32, unifiedMemory: false, driverVersion: '', runtimeAvailable: true },
        { totalMb: 32768, availableMb: 16384 },
      );
      expect(tier).toBe('low');
    });

    it('S-HW-3.1: cpu-only tier for no GPU but ≥16 GB RAM', () => {
      const tier = service.computeTier(
        { available: false, vendor: 'none', model: '', vramMb: 0, unifiedMemory: false, driverVersion: '', runtimeAvailable: false },
        { totalMb: 32768, availableMb: 16384 },
      );
      expect(tier).toBe('cpu-only');
    });

    // An ordinary Intel laptop sold with 16 GB reports about 16,077 MB, and was told it can't run AI.
    it('S-HW-3.1: a computer that reports 15 GB or more counts as 16 GB: cpu-only without a GPU, insufficient below that', () => {
      const tierAt = (totalMb: number) =>
        service.computeTier(
          { available: false, vendor: 'none', model: '', vramMb: 0, unifiedMemory: false, driverVersion: '', runtimeAvailable: false },
          { totalMb, availableMb: 8192 },
        );
      expect(tierAt(16384)).toBe('cpu-only');
      expect(tierAt(16077)).toBe('cpu-only');
      expect(tierAt(15360)).toBe('cpu-only');
      expect(tierAt(15359)).toBe('insufficient');
      expect(tierAt(12288)).toBe('insufficient');
    });

    it('S-HW-3.1: a 16 GB laptop with AMD graphics stays on the low tier, which it was never refused', () => {
      const tier = service.computeTier(
        {
          available: true,
          vendor: 'amd',
          model: 'Radeon Graphics',
          vramMb: 16077,
          unifiedMemory: true,
          driverVersion: '',
          runtimeAvailable: false,
        },
        { totalMb: 16077, availableMb: 8192 },
      );
      expect(tier).toBe('low');
    });

    it('S-HW-3.1: high tier for a discrete AMD card when only the host has ROCm passthrough', () => {
      const tier = service.computeTier(
        {
          available: true,
          vendor: 'amd',
          model: 'Radeon RX 7900 XTX',
          vramMb: 24560,
          unifiedMemory: false,
          driverVersion: '',
          runtimeAvailable: false,
          hostRocmKfdAvailable: true,
        },
        { totalMb: 63425, availableMb: 33734 },
      );
      expect(tier).toBe('high');
    });

    it('S-HW-3.1: cpu-only for a discrete AMD card with neither container nor host ROCm', () => {
      const tier = service.computeTier(
        {
          available: true,
          vendor: 'amd',
          model: 'Radeon RX 7900 XTX',
          vramMb: 24560,
          unifiedMemory: false,
          driverVersion: '',
          runtimeAvailable: false,
        },
        { totalMb: 63425, availableMb: 33734 },
      );
      expect(tier).toBe('cpu-only');
    });

    it('S-HW-3.1: the host ROCm shortcut is AMD-only — an NVIDIA card needs the container runtime or its own host proof', () => {
      const tier = service.computeTier(
        {
          available: true,
          vendor: 'nvidia',
          model: 'RTX 4090',
          vramMb: 24576,
          unifiedMemory: false,
          driverVersion: '',
          runtimeAvailable: false,
          hostRocmKfdAvailable: true,
        },
        { totalMb: 63425, availableMb: 33734 },
      );
      expect(tier).toBe('cpu-only');
    });

    it('S-HW-3.1: medium tier for an 8 GB NVIDIA card proven by the host probe without the container runtime (beta-nas)', () => {
      // 8192 is what beta-nas's profile carries: the container's own lspci reading, kept over
      // nvidia.json's 8188 because it is plausible (>= 512 MB).
      const tier = service.computeTier(
        {
          available: true,
          vendor: 'nvidia',
          model: 'NVIDIA RTX A1000',
          vramMb: 8192,
          unifiedMemory: false,
          driverVersion: '595.91.07',
          runtimeAvailable: false,
          hostNvidiaAvailable: true,
        },
        { totalMb: 63425, availableMb: 33734 },
      );
      expect(tier).toBe('medium');
    });

    it('S-HW-3.1: an 8 GB card that nvidia-smi reports as 8188 MB (the driver keeps 4 MB back) tiers medium', () => {
      // The Hub reads the driver's figure now, not lspci's BAR. The driver's figure sits a few MB
      // under the card's size.
      const tier = service.computeTier(
        {
          available: true,
          vendor: 'nvidia',
          model: 'NVIDIA RTX A1000',
          vramMb: 8188,
          unifiedMemory: false,
          driverVersion: '595.91.07',
          runtimeAvailable: false,
          hostNvidiaAvailable: true,
        },
        { totalMb: 63425, availableMb: 33734 },
      );
      expect(tier).toBe('medium');
    });

    it('S-HW-3.1: the slack under a tier line lifts no smaller card: 6 GB and 7.5 GB stay low, a 24 GB card at 24564 MB is high', () => {
      const card = (vramMb: number) => ({
        available: true,
        vendor: 'nvidia' as const,
        model: 'card',
        vramMb,
        unifiedMemory: false,
        driverVersion: '',
        runtimeAvailable: true,
      });
      const ram = { totalMb: 63425, availableMb: 33734 };
      expect(service.computeTier(card(6144), ram)).toBe('low');
      expect(service.computeTier(card(7680), ram)).toBe('low');
      expect(service.computeTier(card(15360), ram)).toBe('medium');
      expect(service.computeTier(card(24564), ram)).toBe('high');
      expect(service.computeTier(card(3584), ram)).toBe('cpu-only');
    });

    it('S-HW-3.1: the smallest NVIDIA card with a GPU tier is the smallest that keeps its models', () => {
      const ram = { totalMb: 63425, availableMb: 33734 };
      const tierAndPool = (vramMb: number) => {
        const gpu = {
          available: true,
          vendor: 'nvidia' as const,
          model: 'card',
          vramMb,
          unifiedMemory: false,
          driverVersion: '',
          runtimeAvailable: true,
        };
        return [service.computeTier(gpu, ram), modelPoolFor({ gpu, ram })];
      };
      expect(tierAndPool(3839)).toEqual(['cpu-only', 'ram']);
      expect(tierAndPool(3840)).toEqual(['low', 'vram']);
    });

    it('S-HW-3.1: high tier for a 24 GB NVIDIA card proven by the host probe without the container runtime', () => {
      const tier = service.computeTier(
        {
          available: true,
          vendor: 'nvidia',
          model: 'RTX 3090',
          vramMb: 24576,
          unifiedMemory: false,
          driverVersion: '',
          runtimeAvailable: false,
          hostNvidiaAvailable: true,
        },
        { totalMb: 63425, availableMb: 33734 },
      );
      expect(tier).toBe('high');
    });

    it('S-HW-3.1: cpu-only for an NVIDIA card with neither the container runtime nor a host probe', () => {
      const tier = service.computeTier(
        {
          available: true,
          vendor: 'nvidia',
          model: 'NVIDIA RTX A1000',
          vramMb: 8188,
          unifiedMemory: false,
          driverVersion: '',
          runtimeAvailable: false,
          hostNvidiaAvailable: false,
        },
        { totalMb: 63425, availableMb: 33734 },
      );
      expect(tier).toBe('cpu-only');
    });

    it('S-HW-3.1: the host NVIDIA proof is NVIDIA-only — an AMD card still needs ROCm passthrough', () => {
      const tier = service.computeTier(
        {
          available: true,
          vendor: 'amd',
          model: 'Radeon RX 7900 XTX',
          vramMb: 24560,
          unifiedMemory: false,
          driverVersion: '',
          runtimeAvailable: false,
          hostNvidiaAvailable: true,
        },
        { totalMb: 63425, availableMb: 33734 },
      );
      expect(tier).toBe('cpu-only');
    });

    it('S-HW-3.1: low tier when the host proves the NVIDIA card but no source has a plausible VRAM figure yet', () => {
      const tier = service.computeTier(
        {
          available: true,
          vendor: 'nvidia',
          model: 'NVIDIA RTX A1000',
          vramMb: 32,
          unifiedMemory: false,
          driverVersion: '',
          runtimeAvailable: false,
          hostNvidiaAvailable: true,
        },
        { totalMb: 63425, availableMb: 33734 },
      );
      expect(tier).toBe('low');
    });

    it('S-HW-3.1: insufficient tier for no GPU and <16 GB RAM', () => {
      const tier = service.computeTier(
        { available: false, vendor: 'none', model: '', vramMb: 0, unifiedMemory: false, driverVersion: '', runtimeAvailable: false },
        { totalMb: 8192, availableMb: 4096 },
      );
      expect(tier).toBe('insufficient');
    });

    it('S-HW-3.1: high tier for ≥32 GB unified memory (Apple Silicon)', () => {
      const tier = service.computeTier(
        { available: true, vendor: 'apple', model: 'M4 Max', vramMb: 65536, unifiedMemory: true, driverVersion: '', runtimeAvailable: true },
        { totalMb: 65536, availableMb: 32768 },
      );
      expect(tier).toBe('high');
    });

    it('S-HW-3.2: tier SHALL be recomputable on demand', async () => {
      (si.graphics as any) = vi.fn().mockResolvedValue({
        controllers: [{ vendor: 'NVIDIA', model: 'RTX 4090', vram: 24576, driverVersion: '535' }],
      });
      (si.cpu as any) = vi.fn().mockResolvedValue({ cores: 16, brand: 'AMD Ryzen' });
      filesystemService.readTextFile.mockResolvedValue('MemTotal: 67108864\nMemAvailable: 50331648');

      const profile1 = await service.detect();
      const profile2 = await service.rescan();
      expect(profile1.tier).toBe(profile2.tier);
    });

    it('re-detects cached discrete GPU profiles when runtime is ready but VRAM was previously unknown', async () => {
      process.env.CI_HUB_HOST_PLATFORM = 'linux';
      vi.spyOn(service as any, 'detectDockerInfo').mockResolvedValue({ nvidiaRuntime: true, containerHostKind: 'native-linux' });
      (si.graphics as any)
        .mockResolvedValueOnce({
          controllers: [{ vendor: 'NVIDIA', model: 'RTX 3080', vram: 0, driverVersion: '535' }],
        })
        .mockResolvedValueOnce({
          controllers: [{ vendor: 'NVIDIA', model: 'RTX 3080', vram: 8192, memoryTotal: 8192, driverVersion: '535' }],
        });
      (si.cpu as any) = vi.fn().mockResolvedValue({ cores: 16, brand: 'AMD Ryzen' });
      filesystemService.readTextFile.mockResolvedValue('MemTotal: 67108864\nMemAvailable: 50331648');
      execAsyncMock.mockImplementation(async (command: string) => {
        if (command.includes('docker info')) {
          return { stdout: '{"nvidia":{"path":"nvidia-container-runtime"}}' };
        }
        return { stdout: '{}' };
      });

      const initial = await service.detect();
      expect(initial.gpu.vramMb).toBe(0);
      expect(initial.tier).toBe('low');

      (service as any).cachedProfile = initial;
      const refreshed = await service.getProfile();

      expect(refreshed.gpu.vramMb).toBe(8192);
      expect(refreshed.tier).toBe('medium');
    });

    it('does NOT keep re-detecting a host-proven NVIDIA profile (no container runtime) whose VRAM is unknown — nothing in the container can fill it in', async () => {
      process.env.CI_HUB_HOST_PLATFORM = 'linux';
      vi.spyOn(service as any, 'detectDockerInfo').mockResolvedValue({ nvidiaRuntime: false, containerHostKind: 'native-linux' });
      (si.graphics as any) = vi.fn().mockResolvedValue({
        controllers: [{ vendor: 'NVIDIA', model: 'RTX A1000', vram: 0, driverVersion: '' }],
      });
      (si.cpu as any) = vi.fn().mockResolvedValue({ cores: 24, brand: 'AMD Ryzen' });
      filesystemService.readTextFile.mockResolvedValue('MemTotal: 67108864\nMemAvailable: 50331648');
      // The timer file is the proof; it carries per-process VRAM, never the card's total.
      filesystemService.readJsonFile.mockImplementation(async (filePath: string) =>
        filePath === '/data/state/hardware/gpu_processes.json'
          ? { schemaVersion: 1, sampledAt: new Date().toISOString(), vendor: 'nvidia', processes: [] }
          : null,
      );

      const initial = await service.rescan();
      expect(initial.gpu.hostNvidiaAvailable).toBe(true);
      expect(initial.gpu.runtimeAvailable).toBe(false);
      expect(initial.gpu.vramMb).toBe(0);
      expect(initial.tier).toBe('low');
      // Not marked incomplete: the cooldown clock is not even started for it.
      expect((service as any).lastIncompleteDiscreteGpuRefreshAt).toBe(0);

      const detectSpy = vi.spyOn(service, 'detect');
      const again = await service.getProfile();

      expect(detectSpy).not.toHaveBeenCalled();
      expect(again.gpu.vramMb).toBe(0);
      expect(again.tier).toBe('low');
    });

    it('re-detects cached discrete GPU profiles when SI reports PCIe framebuffer (32 MB) instead of real GDDR VRAM', async () => {
      process.env.CI_HUB_HOST_PLATFORM = 'linux';
      vi.spyOn(service as any, 'detectDockerInfo').mockResolvedValue({ nvidiaRuntime: true, containerHostKind: 'native-linux' });
      (si.graphics as any)
        .mockResolvedValueOnce({
          controllers: [{ vendor: 'NVIDIA', model: 'RTX 3080', vram: 32, driverVersion: '535' }],
        })
        .mockResolvedValueOnce({
          controllers: [{ vendor: 'NVIDIA', model: 'RTX 3080', vram: 8192, memoryTotal: 8192, driverVersion: '535' }],
        });
      (si.cpu as any) = vi.fn().mockResolvedValue({ cores: 16, brand: 'AMD Ryzen' });
      filesystemService.readTextFile.mockResolvedValue('MemTotal: 67108864\nMemAvailable: 50331648');
      execAsyncMock.mockImplementation(async (command: string) => {
        if (command.includes('docker info')) {
          return { stdout: '{"nvidia":{"path":"nvidia-container-runtime"}}' };
        }
        return { stdout: '{}' };
      });

      // SI returns 32 MB (PCIe BAR), the nvidia-smi cross-check fires but mock returns 0
      // → initial profile records 0 MB (unreliable reading discarded)
      const initial = await service.detect();
      expect(initial.gpu.vramMb).toBe(0);
      expect(initial.tier).toBe('low');

      (service as any).cachedProfile = initial;
      const refreshed = await service.getProfile();

      // Second detect(): SI now returns 8192 MB → correct tier
      expect(refreshed.gpu.vramMb).toBe(8192);
      expect(refreshed.tier).toBe('medium');
    });

    it('limits incomplete discrete GPU profile re-detection with cooldown', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));

      const incompleteProfile = {
        gpu: { available: true, vendor: 'nvidia', model: 'RTX 3080', vramMb: 0, unifiedMemory: false, driverVersion: '', runtimeAvailable: true },
        npu: { available: false, model: '' },
        ram: { totalMb: 32768, availableMb: 16384 },
        cpu: { arch: 'x86_64', cores: 16, model: 'AMD Ryzen' },
        effectiveInferenceMemoryMb: 0,
        tier: 'low',
      } as const;

      const detectSpy = vi.spyOn(service, 'detect').mockResolvedValue(incompleteProfile as any);
      (service as any).cachedProfile = incompleteProfile;

      await service.getProfile();
      await service.getProfile();
      expect(detectSpy).toHaveBeenCalledTimes(1);

      vi.setSystemTime(new Date('2026-01-01T00:06:00.000Z'));
      await service.getProfile();
      expect(detectSpy).toHaveBeenCalledTimes(2);

      vi.useRealTimers();
    });

    it('applies cooldown after the initial detect() returns an incomplete profile', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));

      const incompleteProfile = {
        gpu: { available: true, vendor: 'nvidia', model: 'RTX 3080', vramMb: 0, unifiedMemory: false, driverVersion: '', runtimeAvailable: true },
        npu: { available: false, model: '' },
        ram: { totalMb: 32768, availableMb: 16384 },
        cpu: { arch: 'x86_64', cores: 16, model: 'AMD Ryzen' },
        effectiveInferenceMemoryMb: 0,
        tier: 'low',
      } as const;

      const detectSpy = vi.spyOn(service, 'detect').mockResolvedValue(incompleteProfile as any);

      // First call — no cachedProfile yet, runs detect() to populate cache
      await service.getProfile();
      expect(detectSpy).toHaveBeenCalledTimes(1);

      // Subsequent calls within the cooldown window must NOT re-detect
      await service.getProfile();
      await service.getProfile();
      expect(detectSpy).toHaveBeenCalledTimes(1);

      // After cooldown expires, should re-detect once
      vi.setSystemTime(new Date('2026-01-01T00:06:00.000Z'));
      await service.getProfile();
      expect(detectSpy).toHaveBeenCalledTimes(2);

      vi.useRealTimers();
    });

    it('applies cooldown when cache is populated via rescan()', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));

      const incompleteProfile = {
        gpu: { available: true, vendor: 'nvidia', model: 'RTX 3080', vramMb: 0, unifiedMemory: false, driverVersion: '', runtimeAvailable: true },
        npu: { available: false, model: '' },
        ram: { totalMb: 32768, availableMb: 16384 },
        cpu: { arch: 'x86_64', cores: 16, model: 'AMD Ryzen' },
        effectiveInferenceMemoryMb: 0,
        tier: 'low',
      } as const;

      const detectSpy = vi.spyOn(service, 'detect').mockResolvedValue(incompleteProfile as any);

      await service.rescan();
      expect(detectSpy).toHaveBeenCalledTimes(1);

      // rescan() now seeds cooldown for incomplete profiles, so no immediate re-detect
      await service.getProfile();
      expect(detectSpy).toHaveBeenCalledTimes(1);

      vi.setSystemTime(new Date('2026-01-01T00:06:00.000Z'));
      await service.getProfile();
      expect(detectSpy).toHaveBeenCalledTimes(2);

      vi.useRealTimers();
    });

    it('does not advance cooldown when incomplete GPU profile refresh fails', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));

      const incompleteProfile = {
        gpu: { available: true, vendor: 'nvidia', model: 'RTX 3080', vramMb: 0, unifiedMemory: false, driverVersion: '', runtimeAvailable: true },
        npu: { available: false, model: '' },
        ram: { totalMb: 32768, availableMb: 16384 },
        cpu: { arch: 'x86_64', cores: 16, model: 'AMD Ryzen' },
        effectiveInferenceMemoryMb: 0,
        tier: 'low',
      } as const;

      const detectSpy = vi
        .spyOn(service, 'detect')
        .mockRejectedValueOnce(new Error('transient probe failure'))
        .mockResolvedValue(incompleteProfile as any);

      (service as any).cachedProfile = incompleteProfile;

      await expect(service.getProfile()).rejects.toThrow(/transient probe failure/);
      await service.getProfile();

      expect(detectSpy).toHaveBeenCalledTimes(2);

      vi.useRealTimers();
    });
  });

  // ─── RAM Detection ─────────────────────────────────────────────────

  describe('RAM detection', () => {
    it('should detect RAM from /host/proc/meminfo', async () => {
      (si.graphics as any) = vi.fn().mockResolvedValue({ controllers: [] });
      (si.cpu as any) = vi.fn().mockResolvedValue({ cores: 4, brand: 'Intel' });
      filesystemService.readTextFile.mockResolvedValue('MemTotal: 33554432\nMemAvailable: 16777216');

      const profile = await service.detect();

      expect(profile.ram.totalMb).toBe(32768); // 33554432 / 1024
      expect(profile.ram.availableMb).toBe(16384);
    });

    it('should fallback to os module if meminfo fails', async () => {
      (si.graphics as any) = vi.fn().mockResolvedValue({ controllers: [] });
      (si.cpu as any) = vi.fn().mockResolvedValue({ cores: 4, brand: 'Intel' });
      filesystemService.readTextFile.mockRejectedValue(new Error('Not found'));

      const profile = await service.detect();

      expect(profile.ram.totalMb).toBeGreaterThan(0);
    });
  });

  // ─── macOS Host Probe (Docker-on-macOS) ────────────────────────────

  describe('macOS host probe (HW-mac)', () => {
    beforeEach(() => {
      // Default: no GPU detected inside Docker VM, no NVIDIA probe, VM RAM
      (si.graphics as any) = vi.fn().mockResolvedValue({ controllers: [] });
      (si.cpu as any) = vi.fn().mockResolvedValue({ cores: 12, brand: 'VirtualApple @ 2.50GHz' });
      execAsyncMock.mockResolvedValue({ stdout: '{}' });
    });

    it('should detect Apple Silicon and use host RAM from probe file', async () => {
      filesystemService.readTextFile.mockImplementation(async (filePath: string) => {
        if (filePath === '/data/state/hardware/host_metrics.json') {
          return JSON.stringify({
            schemaVersion: 1,
            platform: 'darwin',
            cpuArch: 'arm64',
            source: 'desktop-host-macos',
            probedAt: '2026-01-01T00:00:00.000Z',
            host: {
              totalRamMb: 98304,
              availableRamMb: 83558,
              cpuCores: 24,
              cpuModel: 'Apple M2 Ultra',
              diskTotalGb: 494,
              diskUsedGb: 477,
              diskMount: '/',
            },
          });
        }
        if (filePath === '/host/proc/meminfo') return 'MemTotal: 7897344\nMemAvailable: 6815744';
        return null;
      });

      const profile = await service.detect();

      expect(profile.gpu.vendor).toBe('apple');
      expect(profile.gpu.available).toBe(true);
      expect(profile.gpu.unifiedMemory).toBe(true);
      expect(profile.gpu.model).toBe('Apple M2 Ultra (Apple Silicon)');
      expect(profile.gpu.vramMb).toBe(98304);
      expect(profile.ram.totalMb).toBe(98304);
      expect(profile.ram.availableMb).toBe(83558);
      expect(profile.cpu.arch).toBe('arm64');
      expect(profile.cpu.model).toBe('Apple M2 Ultra');
      expect(profile.tier).toBe('high');
    });

    it('should set gpu.available=true for Apple Silicon even when container GPU detection fails', async () => {
      filesystemService.readTextFile.mockImplementation(async (filePath: string) => {
        if (filePath === '/data/state/hardware/host_metrics.json') {
          return JSON.stringify({
            schemaVersion: 1,
            platform: 'darwin',
            cpuArch: 'arm64',
            source: 'desktop-host-macos',
            probedAt: '2026-01-01T00:00:00.000Z',
            host: {
              totalRamMb: 98304,
              availableRamMb: 83558,
              cpuCores: 24,
              cpuModel: 'Apple M2 Ultra',
              diskTotalGb: 494,
              diskUsedGb: 477,
              diskMount: '/',
            },
          });
        }
        return null;
      });

      const profile = await service.detect();

      expect(profile.gpu.available).toBe(true);
      expect(profile.gpu.vendor).toBe('apple');
    });

    it('should treat darwin arm64 probes as Apple Silicon even when cpuModel omits the Apple prefix', async () => {
      filesystemService.readTextFile.mockImplementation(async (filePath: string) => {
        if (filePath === '/data/state/hardware/host_metrics.json') {
          return JSON.stringify({
            schemaVersion: 1,
            platform: 'darwin',
            cpuArch: 'arm64',
            source: 'desktop-host-macos',
            probedAt: '2026-01-01T00:00:00.000Z',
            host: {
              totalRamMb: 16384,
              availableRamMb: 12288,
              cpuCores: 10,
              cpuModel: 'M1 Pro',
              diskTotalGb: 494,
              diskUsedGb: 320,
              diskMount: '/',
            },
          });
        }
        return null;
      });

      const profile = await service.detect();

      expect(profile.gpu.available).toBe(true);
      expect(profile.gpu.vendor).toBe('apple');
      expect(profile.gpu.unifiedMemory).toBe(true);
      expect(profile.gpu.model).toBe('M1 Pro (Apple Silicon)');
      expect(profile.gpu.vramMb).toBe(16384);
      expect(profile.tier).toBe('high');
    });

    it('should use effective inference memory equal to available RAM for unified memory', async () => {
      filesystemService.readTextFile.mockImplementation(async (filePath: string) => {
        if (filePath === '/data/state/hardware/host_metrics.json') {
          return JSON.stringify({
            schemaVersion: 1,
            platform: 'darwin',
            cpuArch: 'arm64',
            source: 'desktop-host-macos',
            probedAt: '2026-01-01T00:00:00.000Z',
            host: {
              totalRamMb: 98304,
              availableRamMb: 83558,
              cpuCores: 24,
              cpuModel: 'Apple M2 Ultra',
              diskTotalGb: 494,
              diskUsedGb: 477,
              diskMount: '/',
            },
          });
        }
        return null;
      });

      const profile = await service.detect();

      expect(profile.effectiveInferenceMemoryMb).toBe(83558);
    });

    it('should fallback to 85% of total RAM when availableRamMb is absent in probe', async () => {
      const probeWithoutAvailable = JSON.stringify({
        platform: 'darwin',
        cpuArch: 'arm64',
        cpuModel: 'Apple M2 Ultra',
        cpuCores: 24,
        totalRamMb: 98304,
        isAppleSilicon: true,
        source: 'desktop-host-macos-system-profiler',
      });
      filesystemService.readTextFile.mockImplementation(async (filePath: string) => {
        if (filePath === '/data/state/hardware/host_system.json') return probeWithoutAvailable;
        return null;
      });

      const profile = await service.detect();

      expect(profile.ram.availableMb).toBe(Math.round(98304 * 0.85));
    });

    it('should correctly compute tier=high for Apple Silicon 96 GB', async () => {
      filesystemService.readTextFile.mockImplementation(async (filePath: string) => {
        if (filePath === '/data/state/hardware/host_metrics.json') {
          return JSON.stringify({
            schemaVersion: 1,
            platform: 'darwin',
            cpuArch: 'arm64',
            source: 'desktop-host-macos',
            probedAt: '2026-01-01T00:00:00.000Z',
            host: {
              totalRamMb: 98304,
              availableRamMb: 83558,
              cpuCores: 24,
              cpuModel: 'Apple M2 Ultra',
              diskTotalGb: 494,
              diskUsedGb: 477,
              diskMount: '/',
            },
          });
        }
        return null;
      });

      const profile = await service.detect();

      expect(profile.tier).toBe('high');
    });

    it('should ignore the probe file when platform field is not darwin', async () => {
      process.env.CI_HUB_HOST_PLATFORM = 'linux';
      filesystemService.readTextFile.mockImplementation(async (filePath: string) => {
        if (filePath === '/data/state/hardware/host_metrics.json') {
          return JSON.stringify({
            schemaVersion: 1,
            platform: 'linux',
            cpuArch: 'arm64',
            source: 'init-host-probe',
            probedAt: '2026-01-01T00:00:00.000Z',
            host: {
              totalRamMb: 98304,
              availableRamMb: 83558,
              cpuCores: 24,
              cpuModel: 'Apple M2 Ultra',
              diskTotalGb: 494,
              diskUsedGb: 477,
              diskMount: '/',
            },
          });
        }
        if (filePath === '/host/proc/meminfo') return 'MemTotal: 7897344\nMemAvailable: 6815744';
        return null;
      });

      const profile = await service.detect();

      expect(profile.ram.totalMb).toBe(98304);
      expect(profile.gpu.vendor).not.toBe('apple');
    });

    it('should handle Intel Mac (x86_64) from probe without unified memory', async () => {
      const intelMacProbe = JSON.stringify({
        platform: 'darwin',
        cpuArch: 'x86_64',
        cpuModel: 'Intel Core i9',
        cpuCores: 8,
        totalRamMb: 32768,
        availableRamMb: 24576,
        isAppleSilicon: false,
        source: 'desktop-host-macos-system-profiler',
      });
      execAsyncMock.mockImplementation(async (command: string) => {
        if (command.includes('system_profiler')) {
          return {
            stdout: JSON.stringify({
              SPDisplaysDataType: [{ sppci_model: 'AMD Radeon Pro 5500M', sppci_vram: '8 GB' }],
            }),
          };
        }
        return { stdout: '{}' };
      });
      filesystemService.readTextFile.mockImplementation(async (filePath: string) => {
        if (filePath === '/data/state/hardware/host_system.json') return intelMacProbe;
        return null;
      });

      const profile = await service.detect();

      expect(profile.cpu.arch).toBe('x86_64');
      expect(profile.cpu.model).toBe('Intel Core i9');
      expect(profile.ram.totalMb).toBe(32768);
      expect(profile.gpu.unifiedMemory).toBe(false);
    });

    it('should fall back to container RAM when host metrics file is absent', async () => {
      filesystemService.readTextFile.mockImplementation(async (filePath: string) => {
        if (filePath === '/data/state/hardware/host_metrics.json') return null;
        if (filePath === '/data/state/hardware/host_system.json') return null;
        if (filePath === '/host/proc/meminfo') return 'MemTotal: 7897344\nMemAvailable: 6815744';
        return null;
      });

      const profile = await service.detect();

      expect(profile.ram.totalMb).toBe(7712);
    });

    it('should fall back to container RAM when host metrics file is invalid', async () => {
      filesystemService.readTextFile.mockImplementation(async (filePath: string) => {
        if (filePath === '/data/state/hardware/host_metrics.json') {
          return JSON.stringify({ schemaVersion: 1, platform: 'darwin', cpuArch: 'arm64' });
        }
        if (filePath === '/data/state/hardware/host_system.json') return null;
        if (filePath === '/host/proc/meminfo') return 'MemTotal: 7897344\nMemAvailable: 6815744';
        return null;
      });

      const profile = await service.detect();

      expect(profile.ram.totalMb).toBe(7712);
    });

    it('refreshes a stale cached container-only profile once the macOS host probe becomes available', async () => {
      process.env.CI_HUB_HOST_PLATFORM = 'darwin';
      (service as any).cachedProfile = {
        gpu: { available: false, vendor: 'none', model: '', vramMb: 0, unifiedMemory: false, driverVersion: '', runtimeAvailable: false },
        npu: { available: false, model: '' },
        ram: { totalMb: 7712, availableMb: 6656 },
        cpu: { arch: 'x86_64', cores: 12, model: 'VirtualApple @ 2.50GHz' },
        effectiveInferenceMemoryMb: 6656,
        tier: 'insufficient',
      };

      filesystemService.readTextFile.mockImplementation(async (filePath: string) => {
        if (filePath === '/data/state/hardware/host_metrics.json') {
          return JSON.stringify({
            schemaVersion: 1,
            platform: 'darwin',
            cpuArch: 'arm64',
            source: 'desktop-host-macos',
            probedAt: '2026-01-01T00:00:00.000Z',
            host: {
              totalRamMb: 16384,
              availableRamMb: 12288,
              cpuCores: 10,
              cpuModel: 'Apple M1 Pro',
              diskTotalGb: 494,
              diskUsedGb: 320,
              diskMount: '/',
            },
          });
        }
        return null;
      });

      const profile = await service.getProfile();

      expect(profile.cpu.arch).toBe('arm64');
      expect(profile.cpu.model).toBe('Apple M1 Pro');
      expect(profile.gpu.vendor).toBe('apple');
      expect(profile.gpu.unifiedMemory).toBe(true);
      expect(profile.gpu.vramMb).toBe(16384);
      expect(profile.tier).toBe('high');
    });

    it('stops rereading the host probe once a host-probe-backed profile is cached', async () => {
      process.env.CI_HUB_HOST_PLATFORM = 'darwin';
      const hostProbeSpy = vi.spyOn(hostMetricsService, 'readHostProbe');

      filesystemService.readTextFile.mockImplementation(async (filePath: string) => {
        if (filePath === '/data/state/hardware/host_metrics.json') {
          return JSON.stringify({
            schemaVersion: 1,
            platform: 'darwin',
            cpuArch: 'arm64',
            source: 'desktop-host-macos',
            probedAt: '2026-01-01T00:00:00.000Z',
            host: {
              totalRamMb: 16384,
              availableRamMb: 12288,
              cpuCores: 10,
              cpuModel: 'Apple M1 Pro',
              diskTotalGb: 494,
              diskUsedGb: 320,
              diskMount: '/',
            },
          });
        }
        return null;
      });

      await service.rescan();
      await service.getProfile();
      await service.getProfile();

      expect(hostProbeSpy).toHaveBeenCalledTimes(1);
    });
  });

  describe('Windows host probe (HW-win)', () => {
    beforeEach(() => {
      process.env.CI_HUB_HOST_PLATFORM = 'linux';
      (si.graphics as any) = vi.fn().mockResolvedValue({ controllers: [] });
      (si.cpu as any) = vi.fn().mockResolvedValue({ cores: 8, brand: 'Virtual CPU' });
      (si.osInfo as any) = vi.fn().mockResolvedValue({
        platform: 'linux',
        distro: 'Alpine Linux',
        codename: 'Docker Desktop VM',
        release: '6.6.0',
      });
      execAsyncMock.mockResolvedValue({ stdout: '{}' });
    });

    it('should report Windows host OS and use probe RAM when win32 probe is present', async () => {
      filesystemService.readTextFile.mockImplementation(async (filePath: string) => {
        if (filePath === '/data/state/hardware/host_metrics.json') {
          return JSON.stringify({
            schemaVersion: 1,
            platform: 'win32',
            cpuArch: 'x86_64',
            source: 'init-host-probe',
            probedAt: '2026-01-01T00:00:00.000Z',
            host: {
              totalRamMb: 32768,
              availableRamMb: 16384,
              cpuCores: 16,
              cpuModel: 'Intel Core i7-12700K',
              diskTotalGb: 1024,
              diskUsedGb: 512,
              diskMount: 'C:',
            },
          });
        }
        if (filePath === '/host/proc/meminfo') return 'MemTotal: 8388608\nMemAvailable: 4194304';
        return null;
      });

      const profile = await service.detect();

      expect(profile.ram.totalMb).toBe(32768);
      expect(profile.ram.availableMb).toBe(16384);
      expect(profile.cpu.model).toBe('Intel Core i7-12700K');
      expect(profile.os).toEqual({ platform: 'win32', name: 'Windows', version: '' });
      expect(si.osInfo).not.toHaveBeenCalled();
    });

    // Inside Docker Desktop's VM the Hub sees no NVIDIA controller at all (the GPU reaches WSL2 as
    // /dev/dxg, not over PCI), so the card is whatever the desktop app's nvidia.json says. The
    // container's `/proc/uptime` is the VM's, which boots when Docker Desktop starts.
    describe("NVIDIA from the desktop app's Windows nvidia.json", () => {
      const HOUR_MS = 60 * 60 * 1000;
      const windowsHost = (nvidiaJson: Record<string, unknown>) => {
        vi.spyOn(service as any, 'detectDockerInfo').mockResolvedValue({ nvidiaRuntime: false, containerHostKind: 'docker-desktop' });
        filesystemService.listFiles.mockResolvedValue([]);
        filesystemService.pathExists.mockResolvedValue(false);
        filesystemService.readTextFile.mockImplementation(async (filePath: string) => {
          if (filePath === '/data/state/hardware/host_metrics.json') {
            return JSON.stringify({
              schemaVersion: 1,
              platform: 'win32',
              cpuArch: 'x86_64',
              source: 'desktop-host-windows',
              probedAt: new Date().toISOString(),
              host: {
                totalRamMb: 32768,
                availableRamMb: 20000,
                cpuCores: 16,
                cpuModel: 'Intel Core i7-12700K',
                diskTotalGb: 1024,
                diskUsedGb: 512,
                diskMount: 'C:',
              },
            });
          }
          if (filePath === '/data/state/hardware/nvidia.json') return JSON.stringify(nvidiaJson);
          if (filePath === '/host/proc/meminfo') return 'MemTotal: 16384000\nMemAvailable: 8192000';
          return null;
        });
        execAsyncMock.mockImplementation(async (command: string) => {
          if (command.includes('nvidia-smi') || command.includes('/proc/driver/nvidia')) throw new Error('not in the container');
          return { stdout: '{}' };
        });
      };
      const card = { model: 'NVIDIA GeForce RTX 4070', vramMb: 12282, driverVersion: '581.80', source: 'desktop-host-windows-nvidia-smi' };

      it('keeps the card from a file an older desktop app wrote without updatedAt, without taking it as proof of the driver', async () => {
        windowsHost(card);

        const profile = await service.detect();

        expect(profile.gpu).toMatchObject({ available: true, vendor: 'nvidia', model: 'NVIDIA GeForce RTX 4070', vramMb: 12282 });
        expect(profile.gpu.hostNvidiaAvailable).toBe(false);
        expect(profile.effectiveInferenceMemoryMb).toBe(12282);
      });

      // Windows gives no live figure, so this one is what a model is sized against.
      it('counts the computer memory beside a card too small for models', async () => {
        windowsHost({ ...card, model: 'NVIDIA GeForce MX450', vramMb: 2048 });

        const profile = await service.detect();

        expect(profile.gpu).toMatchObject({ model: 'NVIDIA GeForce MX450', vramMb: 2048 });
        expect(profile.effectiveInferenceMemoryMb).toBe(20000);
      });

      it('takes a file stamped after the VM booted as proof and tiers by the card', async () => {
        uptimeOverride.value = 3 * 60 * 60;
        windowsHost({ ...card, updatedAt: new Date(Date.now() - HOUR_MS).toISOString() });

        const profile = await service.detect();

        expect(profile.gpu.vramMb).toBe(12282);
        expect(profile.gpu.hostNvidiaAvailable).toBe(true);
        expect(profile.tier).toBe('medium');
      });

      it('keeps the card but not the proof when Docker Desktop restarted after the file was written', async () => {
        uptimeOverride.value = 10 * 60;
        windowsHost({ ...card, updatedAt: new Date(Date.now() - 2 * HOUR_MS).toISOString() });

        const profile = await service.detect();

        expect(profile.gpu.vramMb).toBe(12282);
        expect(profile.gpu.hostNvidiaAvailable).toBe(false);
      });
    });
  });

  // ─── Linux NVIDIA: lspci's BAR is not the card's memory ─────────────────────

  describe('NVIDIA on Linux without nvidia-smi in the container', () => {
    // What `si.graphics()` returns on an RTX 3080 Laptop GPU (8 GB) host with nvidia-smi out of
    // reach, as it is in the Hub container: lspci's chip name and its 16G prefetchable BAR (Resizable
    // BAR on). With nvidia-smi the same call says `vram: 8192, memoryTotal: 8192`.
    const rtx3080LaptopContainerView = () => {
      (si.graphics as any) = vi.fn().mockResolvedValue({
        controllers: [
          {
            vendor: 'Intel Corporation',
            model: 'CometLake-H GT2 [UHD Graphics]',
            bus: 'Onboard',
            busAddress: '00:02.0',
            vram: 256,
            vramDynamic: false,
          },
          {
            vendor: 'NVIDIA Corporation',
            model: 'GA104M [GeForce RTX 3080 Mobile / Max-Q 8GB/16GB]',
            bus: 'Onboard',
            busAddress: '01:00.0',
            vram: 16384,
            vramDynamic: false,
          },
        ],
      });
      (si.cpu as any) = vi.fn().mockResolvedValue({ cores: 16, brand: 'Core™ i7-10875H' });
      vi.spyOn(service as any, 'detectDockerInfo').mockResolvedValue({ nvidiaRuntime: true, containerHostKind: 'native-linux' });
      execAsyncMock.mockImplementation(async (command: string) => {
        if (command.includes('nvidia-smi') || command.includes('/proc/driver/nvidia')) throw new Error('not in the container');
        return { stdout: '{}' };
      });
      filesystemService.listFiles.mockResolvedValue([]);
      filesystemService.pathExists.mockResolvedValue(false);
    };
    const meminfo = 'MemTotal: 64649216\nMemAvailable: 34422784';

    beforeEach(() => {
      process.env.CI_HUB_HOST_PLATFORM = 'linux';
    });

    it('SHALL NOT report the 16G BAR as VRAM: without a probe the memory is unknown and the tier waits on it', async () => {
      rtx3080LaptopContainerView();
      filesystemService.readTextFile.mockImplementation(async (filePath: string) => (filePath === '/host/proc/meminfo' ? meminfo : null));

      const profile = await service.detect();

      expect(profile.gpu.vendor).toBe('nvidia');
      expect(profile.gpu.available).toBe(true);
      expect(profile.gpu.vramMb).toBe(0);
      expect(profile.tier).toBe('low');
      // Loads on such a card are budgeted on RAM (modelPoolFor), so /hardware reports the RAM free
      // now, as for a node without a GPU, not the card's unknown 0.
      expect(profile.effectiveInferenceMemoryMb).toBe(33_616);
      expect((await service.getProfile()).effectiveInferenceMemoryMb).toBe(33_616);
    });

    it('SHALL take the card from the host nvidia.json: 8192 MB, its marketing name and the driver version', async () => {
      rtx3080LaptopContainerView();
      uptimeOverride.value = 2 * 60 * 60;
      filesystemService.readTextFile.mockImplementation(async (filePath: string) => {
        if (filePath === '/data/state/hardware/nvidia.json') {
          return JSON.stringify({
            model: 'NVIDIA GeForce RTX 3080 Laptop GPU',
            vramMb: 8192,
            driverVersion: '595.99.02',
            source: 'desktop-host-nvidia-smi',
            updatedAt: new Date(Date.now() - 60 * 60 * 1000).toISOString(),
          });
        }
        return filePath === '/host/proc/meminfo' ? meminfo : null;
      });

      const profile = await service.detect();

      expect(profile.gpu.vramMb).toBe(8192);
      expect(profile.gpu.model).toBe('NVIDIA GeForce RTX 3080 Laptop GPU');
      expect(profile.gpu.driverVersion).toBe('595.99.02');
      expect(profile.tier).toBe('medium');
      expect(profile.effectiveInferenceMemoryMb).toBe(8192);
    });

    it('SHALL report the memory free now beside a card too small for models, as for a computer without a card', async () => {
      rtx3080LaptopContainerView();
      filesystemService.readTextFile.mockImplementation(async (filePath: string) => {
        if (filePath === '/data/state/hardware/nvidia.json') {
          return JSON.stringify({ model: 'NVIDIA GeForce MX450', vramMb: 2048, driverVersion: '580.82', source: 'desktop-host-nvidia-smi' });
        }
        return filePath === '/host/proc/meminfo' ? meminfo : null;
      });

      const profile = await service.detect();

      expect(profile.gpu).toMatchObject({ model: 'NVIDIA GeForce MX450', vramMb: 2048 });
      expect(profile.effectiveInferenceMemoryMb).toBe(33_616);
      expect((await service.getProfile()).effectiveInferenceMemoryMb).toBe(33_616);
    });

    it('SHALL trust the reading when systeminformation got it from nvidia-smi (a Hub on the host) and use the card name', async () => {
      (si.graphics as any) = vi.fn().mockResolvedValue({
        controllers: [
          {
            vendor: 'NVIDIA Corporation',
            model: 'GA104M [GeForce RTX 3080 Mobile / Max-Q 8GB/16GB]',
            busAddress: '01:00.0',
            vram: 8192,
            memoryTotal: 8192,
            driverVersion: '595.99.02',
            name: 'NVIDIA GeForce RTX 3080 Laptop GPU',
          },
        ],
      });
      (si.cpu as any) = vi.fn().mockResolvedValue({ cores: 16, brand: 'Core™ i7-10875H' });
      vi.spyOn(service as any, 'detectDockerInfo').mockResolvedValue({ nvidiaRuntime: true, containerHostKind: 'native-linux' });
      const smiSpy = vi.spyOn(service as any, 'detectLargestNvidiaGpuViaSmi');
      filesystemService.readTextFile.mockImplementation(async (filePath: string) => (filePath === '/host/proc/meminfo' ? meminfo : null));

      const profile = await service.detect();

      expect(profile.gpu.vramMb).toBe(8192);
      expect(profile.gpu.model).toBe('NVIDIA GeForce RTX 3080 Laptop GPU');
      expect(profile.tier).toBe('medium');
      expect(smiSpy).not.toHaveBeenCalled();
    });
  });

  // ─── AMD APU: what the GPU can address, from the driver ────────────────────

  describe('AMD APU shared memory from amdgpu sysfs', () => {
    // A Ryzen AI Max+ 395 with 122.8 GB of RAM, as its Hub saw it: systeminformation reported no AMD
    // controller, so the APU was inferred from the CPU name. amdgpu gives it a 512 MiB carve-out and
    // 107.5 GiB of GTT; the host's Ollama (Vulkan) says total="108.0 GiB".
    const GIB = 1024 * 1024 * 1024;
    const strixHalo = (sysfs: Record<string, string>) => {
      process.env.CI_HUB_HOST_PLATFORM = 'linux';
      (si.graphics as any) = vi.fn().mockResolvedValue({ controllers: [] });
      (si.cpu as any) = vi.fn().mockResolvedValue({ cores: 32, brand: 'AMD RYZEN AI MAX+ 395 w/ Radeon 8060S' });
      vi.spyOn(service as any, 'detectDockerInfo').mockResolvedValue({ nvidiaRuntime: false, containerHostKind: 'native-linux' });
      filesystemService.pathExists.mockResolvedValue(false);
      filesystemService.listFiles.mockImplementation(async (dirPath: string) =>
        dirPath === '/sys/class/drm' ? ['card1', 'card1-DP-1', 'renderD128', 'version'] : [],
      );
      filesystemService.readTextFile.mockImplementation(async (filePath: string) => {
        if (filePath === '/host/proc/meminfo') return 'MemTotal: 128798720\nMemAvailable: 118489088';
        return sysfs[filePath] ?? null;
      });
    };

    it('SHALL report the carve-out plus GTT (108 GiB), not all 122.8 GB of RAM and budget no more than that', async () => {
      strixHalo({
        '/sys/class/drm/card1/device/mem_info_vram_total': `${0.5 * GIB}\n`,
        '/sys/class/drm/card1/device/mem_info_gtt_total': `${107.5 * GIB}\n`,
      });

      const profile = await service.detect();

      expect(profile.gpu.vendor).toBe('amd');
      expect(profile.gpu.unifiedMemory).toBe(true);
      expect(profile.ram.totalMb).toBe(125780);
      expect(profile.gpu.vramMb).toBe(108 * 1024);
      // 115712 MB of RAM is free, but the GPU addresses 110592.
      expect(profile.ram.availableMb).toBe(115712);
      expect(profile.effectiveInferenceMemoryMb).toBe(108 * 1024);
      expect(profile.tier).toBe('high');
    });

    it('SHALL keep the RAM figure when the driver publishes no GTT total', async () => {
      strixHalo({ '/sys/class/drm/card1/device/mem_info_vram_total': `${0.5 * GIB}\n` });

      const profile = await service.detect();

      expect(profile.gpu.unifiedMemory).toBe(true);
      expect(profile.gpu.vramMb).toBe(125780);
      expect(profile.effectiveInferenceMemoryMb).toBe(115712);
    });
  });

  // ─── Host OS from inside the Hub container ──────────────────────────────────

  describe('host OS', () => {
    beforeEach(() => {
      process.env.CI_HUB_HOST_PLATFORM = 'linux';
      (si.graphics as any) = vi.fn().mockResolvedValue({ controllers: [] });
      (si.cpu as any) = vi.fn().mockResolvedValue({ cores: 16, brand: 'Intel Core i7' });
      // What si.osInfo() reads inside the Hub image.
      (si.osInfo as any) = vi.fn().mockResolvedValue({ platform: 'linux', distro: 'Alpine Linux', release: '3.21.4', codename: '' });
      filesystemService.readTextFile.mockResolvedValue('MemTotal: 67108864\nMemAvailable: 50331648');
    });

    const dockerInfo = (osName: string, osVersion: string, kernel = '7.0.0-38-generic') => {
      execAsyncMock.mockImplementation(async (cmd: string) => {
        if (cmd.includes('.OperatingSystem')) return { stdout: `{"runc":{}}\t${osName}\t${kernel}\t\t${osVersion}\n` };
        return { stdout: '{}' };
      });
    };

    it('SHALL name the host distribution from the Docker engine when the Hub runs in a container on Linux', async () => {
      dockerInfo('Ubuntu 26.04 LTS', '26.04');
      vi.spyOn(service as any, 'runsInContainer').mockReturnValue(true);

      const profile = await service.detect();

      expect(profile.os).toEqual({ platform: 'linux', name: 'Ubuntu', version: '26.04 LTS' });
    });

    it('SHALL keep the whole engine OS as the name when it has no version to split on', async () => {
      dockerInfo('Arch Linux', '');
      vi.spyOn(service as any, 'runsInContainer').mockReturnValue(true);

      expect((await service.detect()).os).toEqual({ platform: 'linux', name: 'Arch Linux', version: '' });
    });

    it('SHALL NOT take "Docker Desktop" for the host OS', async () => {
      dockerInfo('Docker Desktop', '', '6.10.14-linuxkit');
      vi.spyOn(service as any, 'runsInContainer').mockReturnValue(true);

      expect((await service.detect()).os.name).toBe('Alpine Linux');
    });

    it('SHALL keep si.osInfo() when the backend runs on the host, whatever engine it talks to', async () => {
      dockerInfo('Alpine Linux v3.22', '3.22.2');
      vi.spyOn(service as any, 'runsInContainer').mockReturnValue(false);

      expect((await service.detect()).os.name).toBe('Alpine Linux');
      expect(si.osInfo).toHaveBeenCalled();
    });

    // `knownHostOs()` is what the Portal check-in sends as `host_os`. The profile may keep the
    // image's own answer for the OS tile; the check-in must only ever carry the host's.
    describe('knownHostOs, the host system the Portal check-in reports', () => {
      const hostProbe = (platform: 'darwin' | 'win32') =>
        JSON.stringify({
          schemaVersion: 1,
          platform,
          cpuArch: platform === 'darwin' ? 'arm64' : 'x86_64',
          source: platform === 'darwin' ? 'desktop-host-macos' : 'init-host-probe',
          probedAt: '2026-01-01T00:00:00.000Z',
          host: {
            totalRamMb: 32768,
            availableRamMb: 16384,
            cpuCores: 12,
            cpuModel: platform === 'darwin' ? 'Apple M4 Pro' : 'Intel Core i7-12700K',
            diskTotalGb: 1024,
            diskUsedGb: 512,
            diskMount: platform === 'darwin' ? '/' : 'C:',
          },
        });

      it('SHALL answer null until a profile is detected, and SHALL NOT detect one to answer', () => {
        expect(service.knownHostOs()).toBeNull();
        expect(si.osInfo).not.toHaveBeenCalled();
        expect(execAsyncMock).not.toHaveBeenCalled();
      });

      it('SHALL hand over the distribution the Docker engine on this host names', async () => {
        dockerInfo('Ubuntu 26.04 LTS', '26.04');
        vi.spyOn(service as any, 'runsInContainer').mockReturnValue(true);

        await service.getProfile();

        expect(service.knownHostOs()).toEqual({ platform: 'linux', name: 'Ubuntu', version: '26.04 LTS' });
      });

      it("SHALL NOT hand over the Hub image's system, which is all a container on Docker Desktop's engine can read", async () => {
        dockerInfo('Docker Desktop', '', '6.10.14-linuxkit');
        vi.spyOn(service as any, 'runsInContainer').mockReturnValue(true);

        const profile = await service.getProfile();

        // The OS tile keeps the profile's answer as before; only the check-in leaves it out.
        expect(profile.os?.name).toBe('Alpine Linux');
        expect(service.knownHostOs()).toBeNull();
        expect(buildCheckInPayload({ deviceId: 'device-1', phase: 'locally_ready', hostOs: service.knownHostOs() })).not.toHaveProperty('host_os');
      });

      it("SHALL NOT hand over the Hub image's system when no Docker engine answers", async () => {
        execAsyncMock.mockRejectedValue(new Error('docker daemon unreachable'));
        vi.spyOn(service as any, 'runsInContainer').mockReturnValue(true);

        await service.getProfile();

        expect(service.knownHostOs()).toBeNull();
      });

      it('SHALL hand over a macOS or Windows host probe, the host seen from inside Docker Desktop', async () => {
        let probe = hostProbe('darwin');
        filesystemService.readTextFile.mockImplementation(async (filePath: string) => {
          if (filePath === '/data/state/hardware/host_metrics.json') return probe;
          if (filePath === '/host/proc/meminfo') return 'MemTotal: 8388608\nMemAvailable: 4194304';
          return null;
        });
        dockerInfo('Docker Desktop', '', '6.10.14-linuxkit');
        vi.spyOn(service as any, 'runsInContainer').mockReturnValue(true);

        await service.getProfile();
        expect(service.knownHostOs()).toEqual({ platform: 'darwin', name: 'macOS', version: '' });

        probe = hostProbe('win32');
        await service.rescan();
        expect(service.knownHostOs()).toEqual({ platform: 'win32', name: 'Windows', version: '' });
      });

      it('SHALL hand over si.osInfo() when the backend runs on the host itself', async () => {
        (si.osInfo as any) = vi.fn().mockResolvedValue({ platform: 'linux', distro: 'Debian GNU/Linux', release: '13', codename: 'trixie' });
        dockerInfo('Ubuntu 26.04 LTS', '26.04');
        vi.spyOn(service as any, 'runsInContainer').mockReturnValue(false);

        await service.getProfile();

        expect(service.knownHostOs()).toEqual({ platform: 'linux', name: 'Debian GNU/Linux', version: 'trixie' });
      });

      it("SHALL send Node's platform and no placeholder where si.osInfo() uses words of its own", async () => {
        vi.spyOn(service as any, 'runsInContainer').mockReturnValue(false);

        (si.osInfo as any) = vi
          .fn()
          .mockResolvedValue({ platform: 'Windows', distro: 'Microsoft Windows 11 Pro', release: '10.0.26100', codename: '' });
        await service.rescan();
        expect(service.knownHostOs()).toEqual({ platform: 'win32', name: 'Microsoft Windows 11 Pro', version: '10.0.26100' });

        // Arch's os-release carries no version, which systeminformation reports as 'unknown'.
        (si.osInfo as any) = vi.fn().mockResolvedValue({ platform: 'linux', distro: 'Arch Linux', release: 'unknown', codename: '' });
        await service.rescan();
        expect(service.knownHostOs()).toEqual({ platform: 'linux', name: 'Arch Linux', version: '' });
      });

      it('SHALL NOT hand over a name the platform stood in for because nothing named the system', async () => {
        vi.spyOn(service as any, 'runsInContainer').mockReturnValue(false);

        (si.osInfo as any) = vi.fn().mockResolvedValue({ platform: 'linux', distro: 'unknown', release: 'unknown', codename: '' });
        await service.rescan();
        expect(service.knownHostOs()).toBeNull();

        (si.osInfo as any) = vi.fn().mockRejectedValue(new Error('os-release unreadable'));
        await service.rescan();
        expect(service.knownHostOs()).toBeNull();
      });
    });
  });

  // ─── Container host kind (Docker Desktop vs native WSL2 engine vs Linux) ─────

  describe('container host kind detection', () => {
    beforeEach(() => {
      process.env.CI_HUB_HOST_PLATFORM = 'linux';
      (si.graphics as any) = vi.fn().mockResolvedValue({
        controllers: [{ vendor: 'NVIDIA', model: 'RTX 4090', vram: 24576, driverVersion: '535' }],
      });
      (si.cpu as any) = vi.fn().mockResolvedValue({ cores: 16, brand: 'AMD Ryzen 9' });
      filesystemService.readTextFile.mockResolvedValue('MemTotal: 67108864\nMemAvailable: 50331648');
    });

    // detectDockerInfo runs one call: `{{json .Runtimes}}\t{{.OperatingSystem}}\t{{.KernelVersion}}\t{{.ProductLicense}}`
    function mockDockerInfo(runtimes: string, osName: string, kernel: string, license = '') {
      execAsyncMock.mockImplementation((cmd: string) => {
        if (cmd.includes('.OperatingSystem')) return Promise.resolve({ stdout: `${runtimes}\t${osName}\t${kernel}\t${license}` });
        return Promise.resolve({ stdout: '{}' });
      });
    }

    it('classifies Apple container from socktainer, which sends no OperatingSystem', async () => {
      // What socktainer's /info carries: empty OperatingSystem, the kernel name, and a license line
      // that names it. Without the ProductLicense field this read as `unknown`.
      mockDockerInfo('{}', '', 'vmlinux-6.18', 'socktainer [Apache License 2.0], Apple container [Apache License 2.0]');
      const profile = await service.detect();
      expect(profile.gpu.containerHostKind).toBe('apple-container');
    });

    it('does not mistake Docker Desktop or a native engine for Apple container', async () => {
      mockDockerInfo('{"runc":{}}', 'Docker Desktop', '6.10.14-linuxkit', 'Docker Desktop commercial license');
      expect((await service.detect()).gpu.containerHostKind).toBe('docker-desktop');
      mockDockerInfo('{"runc":{}}', 'Ubuntu 24.04.1 LTS', '6.8.0-45-generic', 'Community Engine');
      expect((await service.detect()).gpu.containerHostKind).toBe('native-linux');
    });

    it('classifies Docker Desktop from OperatingSystem', async () => {
      mockDockerInfo('{"runc":{}}', 'Docker Desktop', '5.15.0-microsoft-standard-WSL2');
      const profile = await service.detect();
      expect(profile.gpu.containerHostKind).toBe('docker-desktop');
    });

    it('classifies a native WSL2 engine from a WSL kernel', async () => {
      mockDockerInfo('{"nvidia":{},"runc":{}}', 'Ubuntu 24.04.1 LTS', '5.15.167.4-microsoft-standard-WSL2');
      const profile = await service.detect();
      expect(profile.gpu.containerHostKind).toBe('wsl-engine');
    });

    it('classifies a native Linux engine', async () => {
      mockDockerInfo('{"runc":{}}', 'Ubuntu 22.04.3 LTS', '5.15.0-124-generic');
      const profile = await service.detect();
      expect(profile.gpu.containerHostKind).toBe('native-linux');
    });

    it('parses the nvidia runtime flag from the same call', async () => {
      mockDockerInfo('{"nvidia":{"path":"nvidia-container-runtime"},"runc":{}}', 'Ubuntu 24.04.1 LTS', '5.15.167.4-microsoft-standard-WSL2');
      const profile = await service.detect();
      expect(profile.gpu.runtimeAvailable).toBe(true);
    });

    it('is unknown when the daemon is unreachable', async () => {
      execAsyncMock.mockRejectedValue(new Error('docker daemon unreachable'));
      const profile = await service.detect();
      expect(profile.gpu.containerHostKind).toBe('unknown');
    });
  });
  // ─── Native macOS host (backend NOT in a container, so no host probe) ───────

  describe('native Apple Silicon host (HW-mac-native)', () => {
    /** What `system_profiler SPDisplaysDataType -json` really prints on an M2 Max: an Apple
     *  integrated GPU with a core count and NO VRAM field. Verified on the machine that took the
     *  committed `ai-hardware.png` store screenshot. */
    const APPLE_SILICON_SPDISPLAYS = JSON.stringify({
      SPDisplaysDataType: [
        {
          _name: 'Apple M2 Max',
          spdisplays_vendor: 'sppci_vendor_Apple',
          sppci_bus: 'spdisplays_builtin',
          sppci_cores: '38',
          sppci_device_type: 'spdisplays_gpu',
          sppci_model: 'Apple M2 Max',
        },
      ],
    });

    beforeEach(() => {
      process.env.CI_HUB_HOST_PLATFORM = 'darwin';
      archOverride.value = 'arm64';
      (si.cpu as any) = vi.fn().mockResolvedValue({ cores: 12, brand: 'M2 Max' });
      (si.graphics as any) = vi.fn().mockResolvedValue({ controllers: [] });
      (si.mem as any) = vi.fn().mockResolvedValue({ total: 103079215104, available: 10951401472 });
      execAsyncMock.mockResolvedValue({ stdout: APPLE_SILICON_SPDISPLAYS });
      // No probe file — nothing writes one when the backend runs directly on the Mac — but DO pin
      // the memory read. detectRam falls back to os.totalmem() when meminfo is absent, which would
      // make the tier assertion depend on how much RAM the machine running the test happens to have
      // (96 GB here, 16 GB on a GitHub runner: "high" vs "low").
      filesystemService.readTextFile.mockImplementation(async (filePath: string) =>
        filePath === '/host/proc/meminfo' ? 'MemTotal: 100663296\nMemAvailable: 10485760' : null,
      );
      filesystemService.pathExists.mockResolvedValue(false);
    });

    it('reports the integrated GPU instead of "No GPU detected"', async () => {
      const profile = await service.detect();

      expect(profile.gpu.available).toBe(true);
      expect(profile.gpu.vendor).toBe('apple');
      expect(profile.gpu.unifiedMemory).toBe(true);
      expect(profile.gpu.model).toBe('M2 Max (Apple Silicon)');
      expect(profile.gpu.runtimeAvailable).toBe(true);
    });

    it('sizes the GPU from unified memory and tiers on it', async () => {
      const profile = await service.detect();

      expect(profile.ram.totalMb).toBe(98304);
      expect(profile.gpu.vramMb).toBe(profile.ram.totalMb);
      expect(profile.tier).toBe('high');
    });

    it('leaves an Intel Mac alone', async () => {
      archOverride.value = 'x64';
      (si.cpu as any) = vi.fn().mockResolvedValue({ cores: 8, brand: 'Intel Core i9' });
      execAsyncMock.mockResolvedValue({ stdout: JSON.stringify({ SPDisplaysDataType: [] }) });

      const profile = await service.detect();

      expect(profile.gpu.vendor).not.toBe('apple');
      expect(profile.gpu.available).toBe(false);
      expect(profile.gpu.unifiedMemory).toBe(false);
    });

    it('does not claim Apple Silicon for a non-darwin host', async () => {
      process.env.CI_HUB_HOST_PLATFORM = 'linux';
      (si.cpu as any) = vi.fn().mockResolvedValue({ cores: 16, brand: 'Ampere Altra' });
      filesystemService.readTextFile.mockResolvedValue('MemTotal: 67108864\nMemAvailable: 50331648');

      const profile = await service.detect();

      expect(profile.gpu.vendor).not.toBe('apple');
    });
  });

  // ─── Live host RAM ─────────────────────────────────────────────────
  //
  // Measured on core-2 (Strix Halo, 128 GB unified) at :dev@61198ef62: GET /api/inference/hardware
  // served ram {totalMb:128085, availableMb:124547} — the boot-time figure from init-host-probe —
  // while `free -m` on the host said available 53052, with Ollama holding ~20 GB of qwen3.6:35b in
  // GTT. The KPI rail read "3% / 3G of 125G in use", and effectiveInferenceMemoryMb was the same
  // 124547, so the router budgeted model loads against RAM that was long gone.

  describe('live host RAM', () => {
    const KB = 1024;
    const STRIX_HALO_TOTAL_MB = 128085;
    const linuxProbe = (availableRamMb: number) =>
      JSON.stringify({
        schemaVersion: 1,
        platform: 'linux',
        cpuArch: 'x86_64',
        source: 'init-host-probe',
        probedAt: '2026-09-18T00:00:00.000Z',
        host: {
          totalRamMb: STRIX_HALO_TOTAL_MB,
          availableRamMb,
          cpuCores: 32,
          cpuModel: 'AMD RYZEN AI MAX+ 395 w/ Radeon 8060S',
          diskTotalGb: 1863,
          diskUsedGb: 412,
          diskMount: '/',
        },
      });
    const meminfo = (availableMb: number, totalMb = STRIX_HALO_TOTAL_MB) => `MemTotal: ${totalMb * KB} kB\nMemAvailable: ${availableMb * KB} kB`;

    /** A meminfo the test can move between reads, beside a probe that never does. */
    const mountHost = (probe: string | null, meminfoRef: { current: string | null }) => {
      filesystemService.readTextFile.mockImplementation(async (filePath: string) => {
        if (filePath === '/data/state/hardware/host_metrics.json') return probe;
        if (filePath === '/host/proc/meminfo') return meminfoRef.current;
        return null;
      });
    };
    const meminfoReads = () => filesystemService.readTextFile.mock.calls.filter(([filePath]) => filePath === '/host/proc/meminfo').length;

    beforeEach(() => {
      process.env.CI_HUB_HOST_PLATFORM = 'linux';
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-09-20T12:00:00.000Z'));
      (si.graphics as any) = vi.fn().mockResolvedValue({ controllers: [] });
      (si.cpu as any) = vi.fn().mockResolvedValue({ cores: 32, brand: 'AMD RYZEN AI MAX+ 395 w/ Radeon 8060S' });
      filesystemService.pathExists.mockResolvedValue(false);
      execAsyncMock.mockResolvedValue({ stdout: '{}' });
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it('unified node: a stale Linux probe loses to the meminfo bind mount, and the profile follows MemAvailable', async () => {
      const live = { current: meminfo(53052) };
      mountHost(linuxProbe(124547), live);

      const detected = await service.getProfile();

      expect(detected.gpu.unifiedMemory).toBe(true);
      expect(detected.ram.totalMb).toBe(STRIX_HALO_TOTAL_MB);
      // Not the probe's 124547: the host as it is now.
      expect(detected.ram.availableMb).toBe(53052);
      expect(detected.ram.usedMb).toBe(STRIX_HALO_TOTAL_MB - 53052);
      expect(detected.ram.sampledAt).toBe('2026-09-20T12:00:00.000Z');
      // The router's budget on a unified node IS the live figure.
      expect(detected.effectiveInferenceMemoryMb).toBe(53052);

      // Ollama unloads the 20 GB model; the cached profile must see it without a re-detect.
      const detectSpy = vi.spyOn(service, 'detect');
      live.current = meminfo(73500);
      vi.setSystemTime(new Date('2026-09-20T12:00:06.000Z'));

      const later = await service.getProfile();

      expect(detectSpy).not.toHaveBeenCalled();
      expect(later.ram.availableMb).toBe(73500);
      expect(later.ram.usedMb).toBe(STRIX_HALO_TOTAL_MB - 73500);
      expect(later.ram.sampledAt).toBe('2026-09-20T12:00:06.000Z');
      expect(later.effectiveInferenceMemoryMb).toBe(73500);
      // Everything that does not move between detections is served as cached.
      expect(later.gpu).toEqual(detected.gpu);
      expect(later.ram.totalMb).toBe(detected.ram.totalMb);
      expect(later.tier).toBe(detected.tier);
    });

    it('samples MemAvailable at most every few seconds, not per request', async () => {
      const live = { current: meminfo(53052) };
      mountHost(linuxProbe(124547), live);

      await service.getProfile();
      const readsAfterDetect = meminfoReads();

      // Twenty dashboard/route requests inside the sample window: no further reads.
      live.current = meminfo(40000);
      for (let i = 0; i < 20; i += 1) {
        vi.setSystemTime(new Date(`2026-09-20T12:00:0${Math.min(4, i % 5)}.000Z`));
        const profile = await service.getProfile();
        expect(profile.ram.availableMb).toBe(53052);
      }
      expect(meminfoReads()).toBe(readsAfterDetect);

      // Past the window: one read, and the figure moves.
      vi.setSystemTime(new Date('2026-09-20T12:00:05.500Z'));
      const profile = await service.getProfile();
      expect(profile.ram.availableMb).toBe(40000);
      expect(meminfoReads()).toBe(readsAfterDetect + 1);
    });

    // The router asks for this while it waits for an evicted model's memory to come back: the
    // sample from before the unload would hold the load refused for up to the whole window.
    it('reads MemAvailable now, inside the sample window, when asked for fresh RAM', async () => {
      const live = { current: meminfo(27594) };
      mountHost(linuxProbe(124547), live);

      await service.getProfile();
      const readsAfterDetect = meminfoReads();

      // Ollama has just unloaded a 27B: 1 s later, well inside the window.
      live.current = meminfo(45000);
      vi.setSystemTime(new Date('2026-09-20T12:00:01.000Z'));

      expect((await service.getProfile()).ram.availableMb).toBe(27594);
      const fresh = await service.getProfile({ freshRam: true });
      expect(fresh.ram.availableMb).toBe(45000);
      expect(fresh.effectiveInferenceMemoryMb).toBe(45000);
      expect(fresh.ram.sampledAt).toBe('2026-09-20T12:00:01.000Z');
      expect(meminfoReads()).toBe(readsAfterDetect + 1);
      // And the fresh sample is the one the next ordinary read reuses.
      expect((await service.getProfile()).ram.availableMb).toBe(45000);
    });

    it('discrete node: free RAM is live but the inference budget stays the card', async () => {
      (si.graphics as any) = vi.fn().mockResolvedValue({
        controllers: [{ vendor: 'NVIDIA', model: 'RTX 4090', vram: 24576, memoryTotal: 24576, driverVersion: '535.129.03' }],
      });
      (si.cpu as any) = vi.fn().mockResolvedValue({ cores: 16, brand: 'AMD Ryzen 9 7950X' });
      const live = { current: meminfo(49941, 65536) };
      mountHost(null, live);

      const detected = await service.getProfile();

      expect(detected.gpu.unifiedMemory).toBe(false);
      expect(detected.ram.availableMb).toBe(49941);
      expect(detected.ram.usedMb).toBe(65536 - 49941);
      expect(detected.effectiveInferenceMemoryMb).toBe(24576);

      live.current = meminfo(20000, 65536);
      vi.setSystemTime(new Date('2026-09-20T12:00:06.000Z'));

      const later = await service.getProfile();

      expect(later.ram.availableMb).toBe(20000);
      expect(later.ram.usedMb).toBe(65536 - 20000);
      // VRAM, as before: system RAM is not where a discrete card's models go.
      expect(later.effectiveInferenceMemoryMb).toBe(24576);
      expect(later.gpu.vramMb).toBe(24576);
    });

    it('macOS host probe: the Docker Desktop VM meminfo is not the host, so the probe snapshot stands', async () => {
      process.env.CI_HUB_HOST_PLATFORM = 'darwin';
      (si.cpu as any) = vi.fn().mockResolvedValue({ cores: 12, brand: 'VirtualApple @ 2.50GHz' });
      const macProbe = JSON.stringify({
        schemaVersion: 1,
        platform: 'darwin',
        cpuArch: 'arm64',
        source: 'desktop-host-macos',
        probedAt: '2026-09-20T11:00:00.000Z',
        host: {
          totalRamMb: 98304,
          availableRamMb: 83558,
          cpuCores: 24,
          cpuModel: 'Apple M2 Ultra',
          diskTotalGb: 494,
          diskUsedGb: 477,
          diskMount: '/',
        },
      });
      // The VM: 7.5 GB, of which 6.5 GB free — nothing to do with the 96 GB Ollama runs in.
      const vm = { current: meminfo(6656, 7712) };
      mountHost(macProbe, vm);

      const detected = await service.getProfile();
      expect(detected.ram.totalMb).toBe(98304);
      expect(detected.ram.availableMb).toBe(83558);
      expect(detected.ram.sampledAt).toBeUndefined();
      expect(detected.effectiveInferenceMemoryMb).toBe(83558);

      vm.current = meminfo(1000, 7712);
      vi.setSystemTime(new Date('2026-09-20T12:00:06.000Z'));

      const later = await service.getProfile();
      expect(later.ram.availableMb).toBe(83558);
      expect(later.ram.sampledAt).toBeUndefined();
      expect(later.effectiveInferenceMemoryMb).toBe(83558);
    });

    it('keeps the last sample when a read yields no MemAvailable', async () => {
      const live = { current: meminfo(53052) };
      mountHost(linuxProbe(124547), live);
      const detected = await service.getProfile();
      expect(detected.ram.availableMb).toBe(53052);

      // A meminfo with no MemAvailable line parses to 0 — not a figure to serve or budget on.
      live.current = `MemTotal: ${STRIX_HALO_TOTAL_MB * KB} kB\nMemFree: 4096000 kB`;
      vi.setSystemTime(new Date('2026-09-20T12:00:06.000Z'));

      const later = await service.getProfile();
      expect(later.ram.availableMb).toBe(53052);
      expect(later.ram.sampledAt).toBe('2026-09-20T12:00:00.000Z');
    });

    it('rescan() serves the live figure too', async () => {
      const live = { current: meminfo(53052) };
      mountHost(linuxProbe(124547), live);

      const profile = await service.rescan();

      expect(profile.ram.availableMb).toBe(53052);
      expect(profile.ram.usedMb).toBe(STRIX_HALO_TOTAL_MB - 53052);
      expect(profile.effectiveInferenceMemoryMb).toBe(53052);
    });
  });
});
