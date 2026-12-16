import { Test, TestingModule } from '@nestjs/testing';
import { HostMetricsService } from '../host-metrics.service';
import { FilesystemService } from '@/core/filesystem/filesystem.service';
import { LoggerService } from '@/core/logger/logger.service';
import { probeHostMetrics } from '../../../../../../scripts/init-host-probe';
import { mock, MockProxy } from 'vitest-mock-extended';
import { vi, describe, it, expect, beforeEach, afterEach } from 'vitest';
import si from 'systeminformation';

vi.mock('systeminformation');

describe('HostMetricsService', () => {
  let service: HostMetricsService;
  let filesystemService: MockProxy<FilesystemService>;
  let loggerService: MockProxy<LoggerService>;

  beforeEach(async () => {
    filesystemService = mock<FilesystemService>();
    loggerService = mock<LoggerService>();

    (si.mem as any) = vi.fn().mockResolvedValue({
      total: 8 * 1024 * 1024 * 1024,
      available: 4 * 1024 * 1024 * 1024,
    });
    (si.cpu as any) = vi.fn().mockResolvedValue({ cores: 8, brand: 'Test CPU', manufacturer: 'Test' });
    // Realistic systeminformation.fsSize() entry — real data always includes `fs` and
    // `mount`. The init-host-probe win32 branch reads entry.fs/entry.mount, so omitting
    // `fs` crashed only on Windows (`entry.fs.toUpperCase()` on undefined).
    (si.fsSize as any) = vi.fn().mockResolvedValue([
      {
        fs: '/dev/sda1',
        type: 'ext4',
        size: 100 * 1024 * 1024 * 1024,
        used: 50 * 1024 * 1024 * 1024,
        available: 50 * 1024 * 1024 * 1024,
        use: 50,
        mount: '/',
        rw: true,
      },
    ]);

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        HostMetricsService,
        { provide: FilesystemService, useValue: filesystemService },
        { provide: LoggerService, useValue: loggerService },
      ],
    }).compile();

    service = module.get<HostMetricsService>(HostMetricsService);
  });

  afterEach(() => {
    vi.clearAllMocks();
    delete process.env.NODE_ENV;
    delete process.env.CI_HUB_IN_DOCKER;
  });

  const hostProbeJson = (overrides: Record<string, unknown> = {}) =>
    JSON.stringify({
      schemaVersion: 1,
      platform: 'darwin',
      cpuArch: 'arm64',
      source: 'init-host-probe',
      probedAt: '2026-01-01T00:00:00.000Z',
      host: {
        totalRamMb: 32768,
        availableRamMb: 16384,
        cpuCores: 12,
        cpuModel: 'Apple M2 Pro',
        diskTotalGb: 494,
        diskUsedGb: 477,
        diskMount: '/',
      },
      ...overrides,
    });

  describe('detectRuntimeKind', () => {
    it('detects docker-desktop-vm from darwin host probe', () => {
      const kind = service.detectRuntimeKind(JSON.parse(hostProbeJson()) as any);
      expect(kind).toBe('docker-desktop-vm');
    });

    it('detects wsl2-vm from Windows host probe', () => {
      const probe = JSON.parse(hostProbeJson({ platform: 'win32', cpuArch: 'x86_64' })) as any;
      expect(service.detectRuntimeKind(probe)).toBe('wsl2-vm');
    });

    it('detects linux-native from linux host probe', () => {
      const probe = JSON.parse(hostProbeJson({ platform: 'linux', cpuArch: 'x86_64' })) as any;
      expect(service.detectRuntimeKind(probe)).toBe('linux-native');
    });

    it('keeps docker-desktop-vm on darwin when Docker RAM is close to host RAM', () => {
      const probe = JSON.parse(hostProbeJson()) as any;
      probe.host.totalRamMb = 16384;
      expect(service.detectRuntimeKind(probe)).toBe('docker-desktop-vm');
    });

    it('returns container-only when probe is missing', () => {
      expect(service.detectRuntimeKind(null)).toBe('container-only');
    });
  });

  describe('detectVmWedge', () => {
    it('detects wedge when host RAM exceeds container RAM by ratio threshold', () => {
      const probe = JSON.parse(hostProbeJson()) as any;
      expect(
        service.detectVmWedge(probe, {
          totalRamMb: 8192,
        }),
      ).toBe(true);
    });

    it('does not detect wedge when host and container RAM are similar', () => {
      const probe = JSON.parse(hostProbeJson()) as any;
      probe.host.totalRamMb = 16384;
      expect(
        service.detectVmWedge(probe, {
          totalRamMb: 16000,
        }),
      ).toBe(false);
    });
  });

  describe('getDisplayLoad', () => {
    it('uses host totals when probe exists and exposes VM wedge overlay', async () => {
      filesystemService.readTextFile.mockImplementation(async (path: string) => {
        if (path === '/data/state/hardware/host_metrics.json') return hostProbeJson();
        if (path === '/host/proc/meminfo') return 'MemTotal: 8388608\nMemAvailable: 4194304';
        return null;
      });

      const load = await service.getDisplayLoad(12.5, 8);

      expect(load.memoryTotal).toBe(32);
      expect(load.memoryUsed).toBe(16);
      expect(load.diskSize).toBe(494);
      expect(load.diskUsed).toBe(477);
      expect(load.cpuCores).toBe(12);
      expect(load.hasVmWedge).toBe(true);
      expect(load.containerMemoryTotal).toBe(8);
      expect(load.recommendedDockerRamMb).toBeGreaterThanOrEqual(8192);
    });

    it('falls back to legacy host_system.json when host_metrics.json is absent', async () => {
      filesystemService.readTextFile.mockImplementation(async (path: string) => {
        if (path === '/data/state/hardware/host_system.json') {
          return JSON.stringify({
            platform: 'darwin',
            cpuArch: 'arm64',
            cpuModel: 'Apple M2 Ultra',
            cpuCores: 24,
            totalRamMb: 98304,
            availableRamMb: 83558,
            isAppleSilicon: true,
            diskTotalGb: 494,
            diskUsedGb: 477,
            diskMount: '/',
          });
        }
        if (path === '/host/proc/meminfo') return 'MemTotal: 8388608\nMemAvailable: 4194304';
        return null;
      });

      const load = await service.getDisplayLoad(5, 8);
      expect(load.memoryTotal).toBe(96);
      expect(load.hasVmWedge).toBe(true);
      expect(load.diskSize).toBe(494);
      expect(load.diskUsed).toBe(477);
      expect(load.percentUsed).toBe(97);
      expect(load.platformGuidance).toContain('Docker Desktop');
    });

    it('does not use container disk as primary display when host probe lacks disk on Docker Desktop', async () => {
      filesystemService.readTextFile.mockImplementation(async (path: string) => {
        if (path === '/data/state/hardware/host_metrics.json') {
          return hostProbeJson({
            host: {
              totalRamMb: 32768,
              availableRamMb: 16384,
              cpuCores: 12,
              cpuModel: 'Apple M2 Pro',
              diskTotalGb: 0,
              diskUsedGb: 0,
              diskMount: '/',
            },
          });
        }
        if (path === '/host/proc/meminfo') return 'MemTotal: 8388608\nMemAvailable: 4194304';
        return null;
      });

      const load = await service.getDisplayLoad(5, 8);

      expect(load.hasVmWedge).toBe(true);
      expect(load.diskSize).toBe(0);
      expect(load.containerDiskTotal).toBe(100);
    });

    it('replaces stale darwin root disk probe with legacy host_system disk fields', async () => {
      filesystemService.readTextFile.mockImplementation(async (path: string) => {
        if (path === '/data/state/hardware/host_metrics.json') {
          return hostProbeJson({
            host: {
              totalRamMb: 32768,
              availableRamMb: 16384,
              cpuCores: 12,
              cpuModel: 'Apple M2 Pro',
              diskTotalGb: 460,
              diskUsedGb: 10,
              diskMount: '/',
            },
          });
        }
        if (path === '/data/state/hardware/host_system.json') {
          return JSON.stringify({
            platform: 'darwin',
            diskTotalGb: 494,
            diskUsedGb: 477,
            diskMount: '/System/Volumes/Data',
          });
        }
        if (path === '/host/proc/meminfo') return 'MemTotal: 8388608\nMemAvailable: 4194304';
        return null;
      });

      const load = await service.getDisplayLoad(5, 8);

      expect(load.diskSize).toBe(494);
      expect(load.diskUsed).toBe(477);
      expect(load.percentUsed).toBe(97);
    });

    it('uses container metrics when no probe exists', async () => {
      filesystemService.readTextFile.mockResolvedValue(null);

      const load = await service.getDisplayLoad(20, 4);

      expect(load.memoryTotal).toBe(8);
      expect(load.diskSize).toBe(100);
      expect(load.hasVmWedge).toBe(false);
      expect(load.runtimeKind).toBe('container-only');
    });

    it('keeps docker-desktop-vm runtime when Docker RAM is close to host RAM', async () => {
      filesystemService.readTextFile.mockImplementation(async (path: string) => {
        if (path === '/data/state/hardware/host_metrics.json') {
          return hostProbeJson({
            host: {
              totalRamMb: 16384,
              availableRamMb: 8192,
              cpuCores: 12,
              cpuModel: 'Apple M2 Pro',
              diskTotalGb: 494,
              diskUsedGb: 477,
              diskMount: '/',
            },
          });
        }
        if (path === '/host/proc/meminfo') return 'MemTotal: 16777216\nMemAvailable: 8388608';
        return null;
      });

      const load = await service.getDisplayLoad(12.5, 8);

      expect(load.runtimeKind).toBe('docker-desktop-vm');
      expect(load.hasVmWedge).toBe(false);
      expect(load.containerMemoryTotal).toBeUndefined();
    });

    it('refreshes a Linux disk sample older than four hours from the live filesystem', async () => {
      filesystemService.readTextFile.mockImplementation(async (path: string) => {
        if (path === '/data/state/hardware/host_metrics.json') {
          return hostProbeJson({
            platform: 'linux',
            cpuArch: 'x86_64',
            probedAt: '2026-01-01T00:00:00.000Z',
            host: {
              totalRamMb: 16384,
              availableRamMb: 8192,
              cpuCores: 8,
              cpuModel: 'Test CPU',
              diskTotalGb: 494,
              diskUsedGb: 100,
              diskMount: '/',
            },
          });
        }
        if (path === '/host/proc/meminfo') return 'MemTotal: 16777216\nMemAvailable: 8388608';
        return null;
      });
      filesystemService.writeJsonFile.mockResolvedValue(true);

      const load = await service.getDisplayLoad(5, 8);

      // The fsSize mock is 100 GB with 50 GB free, so used is size minus free.
      expect(load.diskSize).toBe(100);
      expect(load.diskUsed).toBe(50);
      expect(load.percentUsed).toBe(50);
      expect(filesystemService.writeJsonFile).toHaveBeenCalledWith(
        '/data/state/hardware/host_metrics.json',
        expect.objectContaining({
          platform: 'linux',
          host: expect.objectContaining({ diskTotalGb: 100, diskUsedGb: 50, diskMount: '/' }),
        }),
      );
    });

    const linuxProbeFile = (host: Record<string, unknown> = {}, probedAt = new Date().toISOString()) =>
      hostProbeJson({
        platform: 'linux',
        cpuArch: 'x86_64',
        probedAt,
        host: {
          totalRamMb: 16384,
          availableRamMb: 15000,
          cpuCores: 8,
          cpuModel: 'Test CPU',
          diskTotalGb: 494,
          diskUsedGb: 477,
          diskMount: '/',
          ...host,
        },
      });

    const serveLinuxProbe = (probe: string, meminfo: string | null = 'MemTotal: 16777216\nMemAvailable: 8388608') => {
      filesystemService.readTextFile.mockImplementation(async (path: string) => {
        if (path === '/data/state/hardware/host_metrics.json') return probe;
        if (path === '/host/proc/meminfo') return meminfo;
        return null;
      });
    };

    it('reads a Linux host memory from meminfo, not from the figure the probe stored at boot', async () => {
      serveLinuxProbe(linuxProbeFile());

      const load = await service.getDisplayLoad(5, 8);
      expect(load.memoryTotal).toBe(16);
      expect(load.memoryUsed).toBe(8);
      expect(load.percentUsedMemory).toBe(50);

      const probe = await service.readHostProbe();
      expect(probe?.host.availableRamMb).toBe(8192);
      expect(filesystemService.writeJsonFile).not.toHaveBeenCalled();
    });

    it('follows meminfo from one read to the next on Linux', async () => {
      serveLinuxProbe(linuxProbeFile(), 'MemTotal: 16777216\nMemAvailable: 8388608');
      expect((await service.getDisplayLoad(5, 8)).percentUsedMemory).toBe(50);

      serveLinuxProbe(linuxProbeFile(), 'MemTotal: 16777216\nMemAvailable: 2097152');
      expect((await service.getDisplayLoad(5, 8)).percentUsedMemory).toBe(88);
    });

    it('keeps the stored memory figure when a Linux host has no reading', async () => {
      serveLinuxProbe(linuxProbeFile(), null);
      (si.mem as any) = vi.fn().mockRejectedValue(new Error('no meminfo'));

      const load = await service.getDisplayLoad(5, 8);

      expect(load.memoryUsed).toBe(Math.round((16384 - 15000) / 1024));
    });

    it('keeps the stored memory figure when meminfo is a VM much smaller than the probed Linux host', async () => {
      serveLinuxProbe(linuxProbeFile({ totalRamMb: 65536, availableRamMb: 60000 }), 'MemTotal: 8388608\nMemAvailable: 6291456');

      const load = await service.getDisplayLoad(5, 8);

      expect(load.hasVmWedge).toBe(true);
      expect(load.memoryTotal).toBe(64);
      expect(load.memoryUsed).toBe(5);
      expect(load.percentUsedMemory).toBe(8);
    });

    it('keeps the stored disk and leaves the file alone when meminfo is a VM much smaller than the probed Linux host', async () => {
      serveLinuxProbe(
        linuxProbeFile({ totalRamMb: 65536, availableRamMb: 60000 }, '2026-01-01T00:00:00.000Z'),
        'MemTotal: 8388608\nMemAvailable: 6291456',
      );

      const load = await service.getDisplayLoad(5, 8);

      expect(load.hasVmWedge).toBe(true);
      expect(load.diskSize).toBe(494);
      expect(load.diskUsed).toBe(477);
      expect(load.containerDiskTotal).toBe(100);
      expect(filesystemService.writeJsonFile).not.toHaveBeenCalled();
    });

    it('takes the Linux memory total from meminfo when the probe predates a memory change', async () => {
      serveLinuxProbe(linuxProbeFile({ totalRamMb: 16384, availableRamMb: 15000 }), 'MemTotal: 67108864\nMemAvailable: 33554432');

      const load = await service.getDisplayLoad(5, 8);

      expect(load.memoryTotal).toBe(64);
      expect(load.memoryUsed).toBe(32);
      expect(load.percentUsedMemory).toBe(50);
    });

    it('stores the live Linux memory with the disk sample', async () => {
      serveLinuxProbe(linuxProbeFile({}, '2026-01-01T00:00:00.000Z'));
      filesystemService.writeJsonFile.mockResolvedValue(true);

      await service.getDisplayLoad(5, 8);

      expect(filesystemService.writeJsonFile).toHaveBeenCalledWith(
        '/data/state/hardware/host_metrics.json',
        expect.objectContaining({ host: expect.objectContaining({ availableRamMb: 8192 }) }),
      );
    });

    it('keeps the probe memory on macOS, where meminfo is the Docker Desktop VM', async () => {
      filesystemService.readTextFile.mockImplementation(async (path: string) => {
        if (path === '/data/state/hardware/host_metrics.json') return hostProbeJson();
        if (path === '/host/proc/meminfo') return 'MemTotal: 8388608\nMemAvailable: 1048576';
        return null;
      });

      const load = await service.getDisplayLoad(5, 8);

      expect(load.memoryTotal).toBe(32);
      expect(load.memoryUsed).toBe(16);
    });

    // The desktop app rewrites these figures every minute while it runs. Nothing on the Hub's side may hold on to an earlier read.
    it('shows the figures the desktop app last wrote to a macOS or Windows probe on the next read', async () => {
      const host = {
        totalRamMb: 32768,
        availableRamMb: 16384,
        cpuCores: 12,
        cpuModel: 'Apple M2 Pro',
        diskTotalGb: 494,
        diskUsedGb: 477,
        diskMount: '/',
      };
      for (const platform of ['darwin', 'win32']) {
        let probe = hostProbeJson({ platform, host });
        filesystemService.readTextFile.mockImplementation(async (path: string) => {
          if (path === '/data/state/hardware/host_metrics.json') return probe;
          if (path === '/host/proc/meminfo') return 'MemTotal: 8388608\nMemAvailable: 1048576';
          return null;
        });
        expect((await service.getDisplayLoad(5, 8)).percentUsedMemory).toBe(50);

        probe = hostProbeJson({ platform, host: { ...host, availableRamMb: 4096, diskUsedGb: 480 } });
        const load = await service.getDisplayLoad(5, 8);

        expect(load.memoryUsed).toBe(28);
        expect(load.percentUsedMemory).toBe(88);
        expect(load.diskUsed).toBe(480);
      }
      expect(filesystemService.writeJsonFile).not.toHaveBeenCalled();
    });

    it('shows the figures the desktop app last wrote to a Linux probe when meminfo is a VM much smaller than the host', async () => {
      const vm = 'MemTotal: 8388608\nMemAvailable: 6291456';
      serveLinuxProbe(linuxProbeFile({ totalRamMb: 65536, availableRamMb: 60000 }), vm);
      expect((await service.getDisplayLoad(5, 8)).memoryUsed).toBe(5);

      serveLinuxProbe(linuxProbeFile({ totalRamMb: 65536, availableRamMb: 16384, diskUsedGb: 480 }), vm);
      const load = await service.getDisplayLoad(5, 8);

      expect(load.hasVmWedge).toBe(true);
      expect(load.memoryUsed).toBe(48);
      expect(load.percentUsedMemory).toBe(75);
      expect(load.diskUsed).toBe(480);
    });

    it('shows the live Linux disk inside the four hour window without rewriting the probe', async () => {
      serveLinuxProbe(linuxProbeFile());

      const load = await service.getDisplayLoad(5, 8);

      // The fsSize mock is 100 GB with 50 GB free, so used is size minus free.
      expect(load.diskSize).toBe(100);
      expect(load.diskUsed).toBe(50);
      expect(filesystemService.writeJsonFile).not.toHaveBeenCalled();
    });

    it('follows the Linux disk once a minute has passed and stats no more often than that', async () => {
      vi.useFakeTimers({ toFake: ['Date'], now: Date.parse('2026-06-01T00:00:00.000Z') });
      try {
        serveLinuxProbe(linuxProbeFile({}, new Date().toISOString()));
        expect((await service.getDisplayLoad(5, 8)).diskUsed).toBe(50);

        (si.fsSize as any) = vi
          .fn()
          .mockResolvedValue([
            { fs: '/dev/sda1', type: 'ext4', size: 100 * 1024 ** 3, used: 80 * 1024 ** 3, available: 20 * 1024 ** 3, use: 80, mount: '/', rw: true },
          ]);

        vi.setSystemTime(Date.parse('2026-06-01T00:00:30.000Z'));
        expect((await service.getDisplayLoad(5, 8)).diskUsed).toBe(50);

        vi.setSystemTime(Date.parse('2026-06-01T00:01:00.000Z'));
        expect((await service.getDisplayLoad(5, 8)).diskUsed).toBe(80);
      } finally {
        vi.useRealTimers();
      }
    });

    it('keeps the last live Linux disk figure when a later stat fails', async () => {
      vi.useFakeTimers({ toFake: ['Date'], now: Date.parse('2026-06-01T00:00:00.000Z') });
      try {
        serveLinuxProbe(linuxProbeFile({}, new Date().toISOString()));
        expect((await service.getDisplayLoad(5, 8)).diskUsed).toBe(50);

        (si.fsSize as any) = vi.fn().mockRejectedValue(new Error('stat failed'));
        vi.setSystemTime(Date.parse('2026-06-01T00:01:00.000Z'));

        expect((await service.getDisplayLoad(5, 8)).diskUsed).toBe(50);
      } finally {
        vi.useRealTimers();
      }
    });

    it('stats the Linux disk again after the clock steps backwards', async () => {
      vi.useFakeTimers({ toFake: ['Date'], now: Date.parse('2026-06-01T12:00:00.000Z') });
      try {
        serveLinuxProbe(linuxProbeFile({}, new Date().toISOString()));
        expect((await service.getDisplayLoad(5, 8)).diskUsed).toBe(50);

        (si.fsSize as any) = vi
          .fn()
          .mockResolvedValue([
            { fs: '/dev/sda1', type: 'ext4', size: 100 * 1024 ** 3, used: 80 * 1024 ** 3, available: 20 * 1024 ** 3, use: 80, mount: '/', rw: true },
          ]);
        vi.setSystemTime(Date.parse('2026-06-01T11:00:00.000Z'));

        expect((await service.getDisplayLoad(5, 8)).diskUsed).toBe(80);
      } finally {
        vi.useRealTimers();
      }
    });

    it('runs one Linux disk stat for reads that overlap', async () => {
      serveLinuxProbe(linuxProbeFile());

      await Promise.all([service.readHostProbe(), service.readHostProbe()]);

      expect(si.fsSize).toHaveBeenCalledTimes(1);
    });

    it('does not retry a failing write of the disk sample on every poll', async () => {
      serveLinuxProbe(linuxProbeFile({}, '2026-01-01T00:00:00.000Z'));
      filesystemService.writeJsonFile.mockResolvedValue(false);

      expect((await service.getDisplayLoad(5, 8)).diskUsed).toBe(50);
      expect((await service.getDisplayLoad(5, 8)).diskUsed).toBe(50);

      expect(filesystemService.writeJsonFile).toHaveBeenCalledTimes(1);
    });

    it('shows a Linux host with almost no memory left as full, not the stored figure', async () => {
      serveLinuxProbe(linuxProbeFile(), 'MemTotal: 16777216\nMemAvailable: 512');

      const load = await service.getDisplayLoad(5, 8);

      expect(load.memoryUsed).toBe(16);
      expect(load.percentUsedMemory).toBe(100);
    });

    it('asks systeminformation when meminfo has no MemAvailable line', async () => {
      serveLinuxProbe(linuxProbeFile({ totalRamMb: 8192, availableRamMb: 8000 }), 'MemTotal: 8388608');

      const load = await service.getDisplayLoad(5, 8);

      expect(load.memoryUsed).toBe(4);
      expect(load.percentUsedMemory).toBe(50);
    });

    it('gives up on a disk stat that never returns and keeps the stored figure', async () => {
      vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'], now: Date.parse('2026-06-01T00:00:00.000Z') });
      try {
        serveLinuxProbe(linuxProbeFile({}, new Date().toISOString()));
        (si.fsSize as any) = vi.fn().mockReturnValue(new Promise(() => {}));

        const pending = service.getDisplayLoad(5, 8);
        await vi.advanceTimersByTimeAsync(10_000);
        const load = await pending;

        expect(load.diskSize).toBe(494);
        expect(load.diskUsed).toBe(477);
      } finally {
        vi.useRealTimers();
      }
    });

    it('keeps a Linux disk sample inside the four hour window when the live stat is missing', async () => {
      filesystemService.readTextFile.mockImplementation(async (path: string) => {
        if (path === '/data/state/hardware/host_metrics.json') {
          return hostProbeJson({
            platform: 'linux',
            cpuArch: 'x86_64',
            probedAt: new Date().toISOString(),
            host: {
              totalRamMb: 16384,
              availableRamMb: 8192,
              cpuCores: 8,
              cpuModel: 'Test CPU',
              diskTotalGb: 494,
              diskUsedGb: 477,
              diskMount: '/',
            },
          });
        }
        if (path === '/host/proc/meminfo') return 'MemTotal: 16777216\nMemAvailable: 8388608';
        return null;
      });
      (si.fsSize as any) = vi.fn().mockResolvedValue(undefined);

      const load = await service.getDisplayLoad(5, 8);

      expect(load.diskSize).toBe(494);
      expect(load.diskUsed).toBe(477);
      expect(filesystemService.writeJsonFile).not.toHaveBeenCalled();
    });

    it('keeps a stale Linux disk sample when the live stat is missing', async () => {
      filesystemService.readTextFile.mockImplementation(async (path: string) => {
        if (path === '/data/state/hardware/host_metrics.json') {
          return hostProbeJson({
            platform: 'linux',
            cpuArch: 'x86_64',
            probedAt: '2026-01-01T00:00:00.000Z',
            host: {
              totalRamMb: 16384,
              availableRamMb: 8192,
              cpuCores: 8,
              cpuModel: 'Test CPU',
              diskTotalGb: 494,
              diskUsedGb: 477,
              diskMount: '/',
            },
          });
        }
        if (path === '/host/proc/meminfo') return 'MemTotal: 16777216\nMemAvailable: 8388608';
        return null;
      });
      (si.fsSize as any) = vi.fn().mockResolvedValue(undefined);

      const load = await service.getDisplayLoad(5, 8);

      expect(load.diskSize).toBe(494);
      expect(load.diskUsed).toBe(477);
      expect(filesystemService.writeJsonFile).not.toHaveBeenCalled();
    });

    it('keeps a stale Linux disk sample when the live stat throws', async () => {
      filesystemService.readTextFile.mockImplementation(async (path: string) => {
        if (path === '/data/state/hardware/host_metrics.json') {
          return hostProbeJson({
            platform: 'linux',
            cpuArch: 'x86_64',
            probedAt: '2026-01-01T00:00:00.000Z',
            host: {
              totalRamMb: 16384,
              availableRamMb: 8192,
              cpuCores: 8,
              cpuModel: 'Test CPU',
              diskTotalGb: 494,
              diskUsedGb: 100,
              diskMount: '/',
            },
          });
        }
        if (path === '/host/proc/meminfo') return 'MemTotal: 16777216\nMemAvailable: 8388608';
        return null;
      });
      (si.fsSize as any) = vi.fn().mockRejectedValue(new Error('stat failed'));

      const load = await service.getDisplayLoad(5, 8);

      expect(load.diskSize).toBe(494);
      expect(load.diskUsed).toBe(100);
      expect(filesystemService.writeJsonFile).not.toHaveBeenCalled();
    });
  });

  describe('init-host-probe script', () => {
    // This probes the real host, including macOS system_profiler; it can exceed Vitest's 5s default
    // while the rest of the backend suite is using the machine.
    it('probeHostMetrics returns schemaVersion 1 with host section', async () => {
      const probe = await probeHostMetrics();

      expect(probe.schemaVersion).toBe(1);
      expect(probe.source).toBe('init-host-probe');
      expect(probe.host.totalRamMb).toBeGreaterThan(0);
      expect(probe.host.cpuCores).toBeGreaterThan(0);
    }, 15_000);
  });
});
