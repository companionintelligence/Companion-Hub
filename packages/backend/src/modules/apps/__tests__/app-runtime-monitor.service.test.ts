import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NotFoundException } from '@nestjs/common';
import { mock, type MockProxy } from 'vitest-mock-extended';
import { AppRuntimeMonitorService } from '../app-runtime-monitor.service';
import { LoggerService } from '@/core/logger/logger.service';
import { ConfigurationService } from '@/core/config/configuration.service';
import { AppsRepository } from '../apps.repository';
import { AppsService } from '../apps.service';
import { DockerReadFacade } from '@/modules/docker/docker-read.facade';
import { HostTelemetryService } from '@/modules/system/host-telemetry.service';
import { HardwareInspectorService } from '@/modules/inference/hardware-inspector.service';
import { GpuProcessSamplerService } from '@/modules/inference/gpu-process-sampler.service';
import { AppFilesManager } from '../app-files-manager';
import { EnvUtils } from '@/modules/env/env.utils';
import si from 'systeminformation';
import { probeAppPort } from '../app-port-probe';

vi.mock('systeminformation');
vi.mock('../app-port-probe', () => ({ probeAppPort: vi.fn() }));

describe('AppRuntimeMonitorService', () => {
  const originalHostname = process.env.HOSTNAME;
  let logger: MockProxy<LoggerService>;
  let config: MockProxy<ConfigurationService>;
  let appsRepository: MockProxy<AppsRepository>;
  let appsService: MockProxy<AppsService>;
  let dockerReadFacade: MockProxy<DockerReadFacade>;
  let hardwareInspector: MockProxy<HardwareInspectorService>;
  let gpuSampler: MockProxy<GpuProcessSamplerService>;
  let appFilesManager: MockProxy<AppFilesManager>;
  let envUtils: MockProxy<EnvUtils>;
  let service: AppRuntimeMonitorService;

  beforeEach(() => {
    vi.clearAllMocks();
    logger = mock<LoggerService>();
    config = mock<ConfigurationService>();
    appsRepository = mock<AppsRepository>();
    appsService = mock<AppsService>();
    dockerReadFacade = mock<DockerReadFacade>();
    hardwareInspector = mock<HardwareInspectorService>();
    gpuSampler = mock<GpuProcessSamplerService>();
    appFilesManager = mock<AppFilesManager>();
    envUtils = mock<EnvUtils>();
    // No manifest on disk, so no readiness endpoint: every test that predates the probe must
    // never see a fetch. The readiness block below declares one explicitly.
    appFilesManager.getInstalledAppInfo.mockResolvedValue(null);
    // No compose on disk either, so a This Machine Only app's own port is never dialled unless a test says so.
    appFilesManager.getDockerComposeJson.mockResolvedValue({ path: '', content: null });

    config.get.mockImplementation((key: string) => {
      if (key === 'userSettings') {
        return {} as any;
      }
      return undefined as any;
    });
    (si.processes as any) = vi.fn().mockResolvedValue({
      list: [
        {
          pid: process.pid,
          cpu: 7.5,
          memRss: 2048,
          state: 'running',
        },
      ],
    });
    dockerReadFacade.getHubRuntimeStats.mockResolvedValue([]);
    dockerReadFacade.mapPidsToContainers.mockResolvedValue(new Map());
    // No GPU vendor by default, matching a node the hardware inspector has not (yet) identified
    // one on — every existing test in this file predates GPU attribution and asserts nothing about
    // it, so the default here must be a genuine no-op, not a fabricated reading.
    hardwareInspector.getProfile.mockResolvedValue({} as any);
    gpuSampler.observeVramByProcess.mockResolvedValue({ samples: [], source: null });

    service = new AppRuntimeMonitorService(
      logger,
      config,
      appsRepository,
      appsService,
      dockerReadFacade,
      hardwareInspector,
      gpuSampler,
      appFilesManager,
      envUtils,
    );
  });

  afterEach(() => {
    vi.useRealTimers();
    if (originalHostname === undefined) {
      delete process.env.HOSTNAME;
    } else {
      process.env.HOSTNAME = originalHostname;
    }
  });

  it('does not probe healthy running apps in the hot path', async () => {
    appsRepository.getAppByUrn.mockResolvedValue({
      id: 1,
      appName: 'test-app',
      appStoreSlug: 'store',
      status: 'running',
      config: {},
      updatedAt: new Date().toISOString(),
    } as any);
    dockerReadFacade.getAppRuntimeStats.mockResolvedValue([
      {
        containerId: 'abc',
        name: 'svc',
        state: 'running',
        status: 'Up',
        health: 'healthy',
        exitCode: null,
        cpuPercent: 12,
        memoryUsageBytes: 100,
        memoryLimitBytes: 1000,
      },
    ]);

    const result = await service.getAppRuntimeHealth('test-app:store' as any);

    expect(result.responsive).toBe(true);
    expect(appsService.checkAppAvailability).not.toHaveBeenCalled();
  });

  it('caches availability probes for suspicious apps', async () => {
    appsRepository.getAppByUrn.mockResolvedValue({
      id: 1,
      appName: 'test-app',
      appStoreSlug: 'store',
      status: 'running',
      config: {},
      updatedAt: new Date().toISOString(),
    } as any);
    dockerReadFacade.getAppRuntimeStats.mockResolvedValue([
      {
        containerId: 'abc',
        name: 'svc',
        state: 'running',
        status: 'Up',
        health: 'healthy',
        exitCode: null,
        cpuPercent: 95,
        memoryUsageBytes: 100,
        memoryLimitBytes: 1000,
      },
    ]);
    appsService.checkAppAvailability.mockResolvedValue({
      available: false,
      detail: 'Connection refused',
    } as any);

    const first = await service.getAppRuntimeHealth('test-app:store' as any);
    const second = await service.getAppRuntimeHealth('test-app:store' as any);

    expect(first.responsive).toBe(false);
    expect(second.responsive).toBe(false);
    expect(appsService.checkAppAvailability).toHaveBeenCalledTimes(1);
  });

  /*
   * The availability probe reads the app's public route, and it now reads a down tunnel, the Hub's
   * "is starting" page and the app's own 5xx as unavailable. Each of those came back in time, and a busy
   * model server that answers 503 while it loads a model is not hung, so none of them may turn into
   * "Needs attention", the degraded banner or Force stop.
   */
  it.each([
    ['a down tunnel', { available: false, reason: 'CLOUDFLARE', errorCode: 'CF_TUNNEL_NOT_FOUND' }],
    ['a 503 through the tunnel', { available: false, reason: 'CLOUDFLARE', errorCode: 'CF_UPSTREAM_ERROR', httpStatus: 503 }],
    [
      'a Tailscale refusal, which is decided without probing the app',
      { available: false, reason: 'TAILSCALE_REFUSED', errorCode: 'TAILSCALE_SERVE_REFUSED' },
    ],
  ])('does not call a busy app unresponsive for %s', async (_label, verdict) => {
    appsRepository.getAppByUrn.mockResolvedValue({
      id: 1,
      appName: 'test-app',
      appStoreSlug: 'store',
      status: 'running',
      config: {},
      updatedAt: new Date().toISOString(),
    } as any);
    dockerReadFacade.getAppRuntimeStats.mockResolvedValue([
      {
        containerId: 'abc',
        name: 'svc',
        state: 'running',
        status: 'Up',
        health: 'healthy',
        exitCode: null,
        cpuPercent: 95,
        memoryUsageBytes: 100,
        memoryLimitBytes: 1000,
      },
    ]);
    appsService.checkAppAvailability.mockResolvedValue(verdict as any);

    const result = await service.getAppRuntimeHealth('test-app:store' as any);

    expect(appsService.checkAppAvailability).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ responsive: true, reason: null, degraded: false, forceStopEligible: false });
  });

  it('returns not found when the app record is gone', async () => {
    appsRepository.getAppByUrn.mockResolvedValue(null);

    await expect(service.getAppRuntimeHealth('missing:store' as any)).rejects.toBeInstanceOf(NotFoundException);
  });

  it('returns cached monitor snapshots without re-polling Docker immediately', async () => {
    vi.useFakeTimers();
    appsRepository.getApps.mockResolvedValue([
      {
        id: 1,
        appName: 'test-app',
        appStoreSlug: 'store',
        status: 'running',
        config: {},
        updatedAt: new Date().toISOString(),
      } as any,
    ]);
    dockerReadFacade.getAppRuntimeStats.mockResolvedValue([
      {
        containerId: 'abc',
        name: 'svc',
        state: 'running',
        status: 'Up',
        health: 'healthy',
        exitCode: null,
        cpuPercent: 12,
        memoryUsageBytes: 100,
        memoryLimitBytes: 1000,
      },
    ]);

    await service.getRuntimeMonitorSnapshot();
    await service.getRuntimeMonitorSnapshot();

    expect(dockerReadFacade.getAppRuntimeStats).toHaveBeenCalledTimes(1);
  });

  /*
   * core-2, 2026-09-27: history samples at 18:00:49.803 and 18:00:50.491. The 60s timer's collection
   * was still fanning out over Docker when a dashboard GET found the cache stale and started a second
   * one, and each appended a sample. Charted by index, a 0.7-second interval drew as wide as a minute.
   */
  it('joins a collection already in flight instead of taking a second sample beside it', async () => {
    appsRepository.getApps.mockResolvedValue([
      {
        id: 1,
        appName: 'test-app',
        appStoreSlug: 'store',
        status: 'running',
        config: {},
        updatedAt: new Date().toISOString(),
      } as any,
    ]);
    let release: () => void = () => undefined;
    const docker = new Promise<void>((resolve) => {
      release = resolve;
    });
    dockerReadFacade.getAppRuntimeStats.mockImplementation(async () => {
      await docker;
      return [
        {
          containerId: 'abc',
          name: 'svc',
          state: 'running',
          status: 'Up',
          health: 'healthy',
          exitCode: null,
          cpuPercent: 12,
          memoryUsageBytes: 100,
          memoryLimitBytes: 1000,
        },
      ];
    });

    // The timer's path and a page's path, both arriving while Docker has not answered yet.
    const first = service.getRuntimeMonitorSnapshot();
    const second = service.getRuntimeMonitorSnapshot();
    release();
    const [a, b] = await Promise.all([first, second]);

    expect(dockerReadFacade.getAppRuntimeStats).toHaveBeenCalledTimes(1);
    expect(a).toBe(b);
    expect(b.history).toHaveLength(1);
  });

  it('includes rolling history gathered before the page is opened', async () => {
    vi.useFakeTimers();
    appsRepository.getApps.mockResolvedValue([
      {
        id: 1,
        appName: 'test-app',
        appStoreSlug: 'store',
        status: 'running',
        config: {},
        updatedAt: new Date().toISOString(),
      } as any,
    ]);
    dockerReadFacade.getAppRuntimeStats
      .mockResolvedValueOnce([
        {
          containerId: 'abc',
          name: 'svc',
          state: 'running',
          status: 'Up',
          health: 'healthy',
          cpuPercent: 12,
          memoryUsageBytes: 100,
          memoryLimitBytes: 1000,
        },
      ])
      .mockResolvedValueOnce([
        {
          containerId: 'abc',
          name: 'svc',
          state: 'running',
          status: 'Up',
          health: 'healthy',
          cpuPercent: 18,
          memoryUsageBytes: 120,
          memoryLimitBytes: 1000,
        },
      ]);

    const first = await service.getRuntimeMonitorSnapshot();
    vi.advanceTimersByTime(31_000);
    const second = await service.getRuntimeMonitorSnapshot();

    expect(first.history).toHaveLength(1);
    expect(second.history).toHaveLength(2);
    expect(second.history[0]?.apps.find((app) => app.appUrn === 'test-app:store')).toMatchObject({
      appUrn: 'test-app:store',
      appName: 'test-app',
      cpuPercent: 12,
      memoryUsageBytes: 100,
      containerCount: 1,
    });
    expect(second.history[1]?.apps.find((app) => app.appUrn === 'test-app:store')).toMatchObject({
      cpuPercent: 18,
      memoryUsageBytes: 120,
    });
  });

  it('includes the companion hub api in monitor snapshots', async () => {
    appsRepository.getApps.mockResolvedValue([]);
    dockerReadFacade.getHubRuntimeStats.mockResolvedValue([
      {
        containerId: 'hub-db',
        name: 'ci-hub-db',
        state: 'running',
        status: 'Up',
        health: null,
        exitCode: null,
        cpuPercent: 2.5,
        memoryUsageBytes: 4096,
        memoryLimitBytes: 8192,
      },
    ]);

    const snapshot = await service.getRuntimeMonitorSnapshot();

    expect(snapshot.apps).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          appUrn: 'ci-hub:system',
          appName: 'CI Hub',
          cpuPercent: 10,
          memoryUsageBytes: 2048 * 1024 + 4096,
          memoryLimitBytes: 8192,
        }),
      ]),
    );
    expect(snapshot.history[0]?.apps).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          appUrn: 'ci-hub:system',
          appName: 'CI Hub',
          cpuPercent: 10,
          memoryUsageBytes: 2048 * 1024 + 4096,
        }),
      ]),
    );
  });

  it('does not double-count the backend process when its container is already tracked', async () => {
    process.env.HOSTNAME = 'hub-api-container';
    appsRepository.getApps.mockResolvedValue([]);
    dockerReadFacade.getHubRuntimeStats.mockResolvedValue([
      {
        containerId: 'hub-api-container-123456',
        name: 'ci-os-hub',
        state: 'running',
        status: 'Up',
        health: null,
        exitCode: null,
        cpuPercent: 4.25,
        memoryUsageBytes: 8192,
        memoryLimitBytes: 16384,
      },
    ]);

    const snapshot = await service.getRuntimeMonitorSnapshot();

    expect(si.processes).not.toHaveBeenCalled();
    expect(snapshot.apps).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          appUrn: 'ci-hub:system',
          appName: 'CI Hub',
          cpuPercent: 4.25,
          memoryUsageBytes: 8192,
          memoryLimitBytes: 16384,
        }),
      ]),
    );
  });

  it('returns the last good snapshot when collection times out', async () => {
    vi.useFakeTimers();
    try {
      appsRepository.getApps.mockResolvedValue([
        {
          id: 1,
          appName: 'test-app',
          appStoreSlug: 'store',
          status: 'running',
          config: {},
          updatedAt: new Date().toISOString(),
        } as any,
      ]);
      dockerReadFacade.getAppRuntimeStats.mockResolvedValue([
        {
          containerId: 'abc',
          name: 'svc',
          state: 'running',
          status: 'Up',
          health: 'healthy',
          exitCode: null,
          cpuPercent: 12,
          memoryUsageBytes: 100,
          memoryLimitBytes: 1000,
        },
      ]);

      const first = await service.getRuntimeMonitorSnapshot();
      await vi.advanceTimersByTimeAsync(31_000);

      dockerReadFacade.getAppRuntimeStats.mockImplementation(
        () =>
          new Promise(() => {
            /* hang */
          }),
      );

      const secondPromise = service.getRuntimeMonitorSnapshot();
      await vi.advanceTimersByTimeAsync(30_100);
      const second = await secondPromise;

      expect(first.apps.some((app) => app.appUrn === 'test-app:store')).toBe(true);
      expect(second).toBe(first);
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('timed out'));

      dockerReadFacade.getAppRuntimeStats.mockClear();
      const third = await service.getRuntimeMonitorSnapshot();
      expect(third).toBe(first);
      expect(dockerReadFacade.getAppRuntimeStats).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  describe('containerRollup — the pool capability sample', () => {
    function container(overrides: Record<string, unknown> = {}) {
      return {
        containerId: 'c1',
        name: 'svc',
        state: 'running',
        status: 'Up',
        health: 'healthy',
        exitCode: null,
        cpuPercent: 10,
        memoryUsageBytes: 1000,
        memoryLimitBytes: 4000,
        ...overrides,
      };
    }

    beforeEach(() => {
      // Nothing containerised for the Hub itself, and no backend process either, so each test
      // decides its own container population instead of inheriting one.
      dockerReadFacade.getHubRuntimeStats.mockResolvedValue([]);
      (si.processes as any).mockResolvedValue({ list: [] });
    });

    it('reports nothing at all before the first sample has landed', () => {
      // The state every Hub is in for the first seconds after boot. It must reach a peer as an
      // omitted key, not as "0 containers" — this node has measured precisely nothing.
      expect(service.containerRollup()).toBeNull();
    });

    it('reports nothing when a collection failed and there was never a successful sample', async () => {
      appsRepository.getApps.mockRejectedValue(new Error('docker is down'));

      await service.getRuntimeMonitorSnapshot();

      // `collectRuntimeMonitorSnapshot` swallows the failure and RETURNS an empty snapshot, whose
      // `apps: []` is pixel-identical to an idle node. Only this service knows which happened, so
      // only this service can refuse to answer.
      expect(service.containerRollup()).toBeNull();
    });

    it('rolls the collected sample up into counts and totals', async () => {
      appsRepository.getApps.mockResolvedValue([
        { id: 1, appName: 'alpha', appStoreSlug: 'store', status: 'running', config: {}, updatedAt: new Date().toISOString() },
      ] as any);
      dockerReadFacade.getAppRuntimeStats.mockResolvedValue([
        container({ containerId: 'a1', cpuPercent: 12.5, memoryUsageBytes: 2_000 }),
        container({ containerId: 'a2', state: 'exited', status: 'Exited (0)', cpuPercent: 0, memoryUsageBytes: 0 }),
        container({ containerId: 'a3', state: 'paused', cpuPercent: 0.5, memoryUsageBytes: 500 }),
      ] as any);

      await service.getRuntimeMonitorSnapshot();

      // `paused` is not running, so it lands in `stopped`: the question a peer is asking is how much
      // of this box is doing work, and the two buckets are defined to sum to `total`.
      expect(service.containerRollup()).toEqual({ running: 1, stopped: 2, total: 3, cpuPercent: 13, memoryBytes: 2_500 });
    });

    it('reports a genuinely idle node as zeros rather than omitting the figure', async () => {
      appsRepository.getApps.mockResolvedValue([] as any);

      await service.getRuntimeMonitorSnapshot();

      // The collection SUCCEEDED and found nothing. That is a claim this node is entitled to make,
      // and it is the one case that must not be confused with "cannot tell you".
      expect(service.containerRollup()).toEqual({ running: 0, stopped: 0, total: 0, cpuPercent: 0, memoryBytes: 0 });
    });

    it('withholds the figure when Docker was never reached, even though the collection succeeded', async () => {
      /*
       * THE PATH THAT PUBLISHED ZEROS AS A MEASUREMENT.
       *
       * `collectHubRuntimeHealth` catches every Docker error and returns null, which the collector
       * cannot tell from "this Hub has no containerised entity". With no non-missing apps there is
       * no second Docker call left to throw, so the collection completes, stamps a fresh
       * `sampledAt` and stores an empty `apps` array — and the rollup taken from it said
       * `running: 0, total: 0` to every paired peer.
       *
       * Indistinguishable, on the wire, from the idle node in the test above. That is the one
       * confusion this payload exists to prevent.
       */
      appsRepository.getApps.mockResolvedValue([] as any);
      dockerReadFacade.getHubRuntimeStats.mockRejectedValue(new Error('Cannot connect to the Docker daemon'));

      await service.getRuntimeMonitorSnapshot();

      expect(service.containerRollup()).toBeNull();
    });

    it('excludes the backend Node process, which is not a container', async () => {
      appsRepository.getApps.mockResolvedValue([] as any);
      (si.processes as any).mockResolvedValue({ list: [{ pid: process.pid, cpu: 7.5, memRss: 2048, state: 'running' }] });

      await service.getRuntimeMonitorSnapshot();

      // The monitor injects a synthetic `pid:<pid>` entry for the Hub's own process on a
      // non-containerised install. Counting it would inflate every count on the fleet by one and
      // put the CPU total on a different population from the counts.
      expect(service.containerRollup()).toMatchObject({ running: 0, total: 0, cpuPercent: 0 });
    });

    it('stops reporting once the last successful sample is too old to believe', async () => {
      appsRepository.getApps.mockResolvedValue([] as any);

      await service.getRuntimeMonitorSnapshot();
      const sampledAtMs = Date.parse((await service.getRuntimeMonitorSnapshot()).sampledAt);

      // Inside two monitor intervals a sample is still the answer; past them the monitor has
      // stopped producing and a peer must be told nothing rather than something stale.
      expect(service.containerRollup(sampledAtMs + 90_000)).not.toBeNull();
      expect(service.containerRollup(sampledAtMs + 121_000)).toBeNull();
    });

    it('keeps answering from cache without touching Docker, since this runs on a peer poll path', async () => {
      appsRepository.getApps.mockResolvedValue([] as any);
      await service.getRuntimeMonitorSnapshot();
      dockerReadFacade.getAppRuntimeStats.mockClear();
      dockerReadFacade.getHubRuntimeStats.mockClear();

      service.containerRollup();
      service.containerRollup();

      // A Docker fan-out here is the documented way a healthy node gets marked unreachable: the
      // capabilities probe answering this has a 15s budget and three overruns is all it takes.
      expect(dockerReadFacade.getAppRuntimeStats).not.toHaveBeenCalled();
      expect(dockerReadFacade.getHubRuntimeStats).not.toHaveBeenCalled();
    });
  });

  it('hydrates rolling history from persisted telemetry after a restart', async () => {
    const telemetry = mock<HostTelemetryService>();
    telemetry.getRuntimeHistory.mockResolvedValue([
      {
        sampledAt: '2026-08-18T12:00:00.000Z',
        apps: [
          {
            appUrn: 'ci-memory:ci-marketplace',
            appName: 'ci-memory',
            status: 'running',
            cpuPercent: 55,
            memoryUsageBytes: 2048,
            containerCount: 3,
            gpuVramMb: null,
          },
        ],
      },
    ]);
    appsRepository.getApps.mockResolvedValue([]);
    dockerReadFacade.getHubRuntimeStats.mockResolvedValue([]);
    (si.processes as any).mockResolvedValue({ list: [] });

    service = new AppRuntimeMonitorService(
      logger,
      config,
      appsRepository,
      appsService,
      dockerReadFacade,
      hardwareInspector,
      gpuSampler,
      appFilesManager,
      envUtils,
      telemetry,
    );
    const snapshot = await service.getRuntimeMonitorSnapshot();

    expect(snapshot.history[0]).toMatchObject({
      sampledAt: '2026-08-18T12:00:00.000Z',
      apps: [expect.objectContaining({ appUrn: 'ci-memory:ci-marketplace', cpuPercent: 55 })],
    });
    expect(telemetry.recordRuntimeApps).toHaveBeenCalled();
  });

  describe('GPU VRAM attribution', () => {
    beforeEach(() => {
      appsRepository.getApps.mockResolvedValue([
        { id: 1, appName: 'alpha', appStoreSlug: 'store', status: 'running', config: {}, updatedAt: new Date().toISOString() },
      ] as any);
      dockerReadFacade.getAppRuntimeStats.mockResolvedValue([
        {
          containerId: 'c1',
          name: 'alpha_store-svc-1',
          state: 'running',
          status: 'Up',
          health: 'healthy',
          exitCode: null,
          cpuPercent: 5,
          memoryUsageBytes: 1000,
          memoryLimitBytes: 4000,
        },
      ] as any);
    });

    it('leaves gpuVramMb null on every workload when the host has no supported GPU vendor', async () => {
      // hardwareInspector.getProfile() resolves to {} in the outer beforeEach — no `gpu` key at
      // all, the shape a host with no GPU (or one the inspector has not read yet) reports.
      const snapshot = await service.getRuntimeMonitorSnapshot();

      expect(snapshot.apps.find((app) => app.appUrn === 'alpha:store')).toMatchObject({ gpuVramMb: null });
      expect(snapshot.unattributedGpu).toBeNull();
      // Absent, said once per snapshot: the nulls above are for want of a measurement.
      expect(snapshot.gpuVramSource).toBe('absent');
      expect(gpuSampler.observeVramByProcess).toHaveBeenCalledWith(undefined);
    });

    it('reports the source that measured, even when it found nothing holding VRAM', async () => {
      // A fresh host probe file listing no processes is a measurement of an idle card; the chart
      // may show nothing, but the tile must not say the reading is absent on this node.
      hardwareInspector.getProfile.mockResolvedValue({ gpu: { vendor: 'nvidia' } } as any);
      gpuSampler.observeVramByProcess.mockResolvedValue({ samples: [], source: 'host-file' });

      const snapshot = await service.getRuntimeMonitorSnapshot();

      expect(snapshot.gpuVramSource).toBe('host-file');
      expect(snapshot.apps.find((app) => app.appUrn === 'alpha:store')).toMatchObject({ gpuVramMb: null });
      expect(dockerReadFacade.mapPidsToContainers).not.toHaveBeenCalled();
    });

    it('sums a sampled process onto the workload whose container holds it', async () => {
      hardwareInspector.getProfile.mockResolvedValue({ gpu: { vendor: 'amd' } } as any);
      gpuSampler.observeVramByProcess.mockResolvedValue({ samples: [{ pid: 4242, processName: 'some-engine', vramMb: 512 }], source: 'host-file' });
      dockerReadFacade.mapPidsToContainers.mockResolvedValue(new Map([[4242, 'alpha_store-svc-1']]));

      const snapshot = await service.getRuntimeMonitorSnapshot();

      expect(snapshot.apps.find((app) => app.appUrn === 'alpha:store')).toMatchObject({ gpuVramMb: 512 });
      expect(snapshot.unattributedGpu).toBeNull();
      expect(snapshot.gpuVramSource).toBe('host-file');
      expect(dockerReadFacade.mapPidsToContainers).toHaveBeenCalledWith([4242]);
    });

    it('sums two processes in the same container onto one workload total', async () => {
      hardwareInspector.getProfile.mockResolvedValue({ gpu: { vendor: 'nvidia' } } as any);
      gpuSampler.observeVramByProcess.mockResolvedValue({
        samples: [
          { pid: 1, processName: 'engine-a', vramMb: 300 },
          { pid: 2, processName: 'engine-b', vramMb: 200 },
        ],
        source: 'tool',
      });
      dockerReadFacade.mapPidsToContainers.mockResolvedValue(
        new Map([
          [1, 'alpha_store-svc-1'],
          [2, 'alpha_store-svc-1'],
        ]),
      );

      const snapshot = await service.getRuntimeMonitorSnapshot();

      expect(snapshot.apps.find((app) => app.appUrn === 'alpha:store')).toMatchObject({ gpuVramMb: 500 });
    });

    it('reports a process matching no known container as unattributed, not silently dropped', async () => {
      hardwareInspector.getProfile.mockResolvedValue({ gpu: { vendor: 'amd' } } as any);
      gpuSampler.observeVramByProcess.mockResolvedValue({ samples: [{ pid: 9, processName: 'ollama', vramMb: 4096 }], source: 'tool' });
      // A bare host process: no container holds this PID at all, unlike the matched cases above.
      dockerReadFacade.mapPidsToContainers.mockResolvedValue(new Map());

      const snapshot = await service.getRuntimeMonitorSnapshot();

      expect(snapshot.apps.find((app) => app.appUrn === 'alpha:store')).toMatchObject({ gpuVramMb: null });
      expect(snapshot.unattributedGpu).toEqual([{ processName: 'ollama', vramMb: 4096 }]);
    });

    it('does not let a GPU sampling failure take down the rest of the snapshot', async () => {
      hardwareInspector.getProfile.mockRejectedValue(new Error('hardware probe timed out'));

      const snapshot = await service.getRuntimeMonitorSnapshot();

      expect(snapshot.apps.find((app) => app.appUrn === 'alpha:store')).toMatchObject({ cpuPercent: 5, gpuVramMb: null });
      expect(snapshot.gpuVramSource).toBe('absent');
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('GPU VRAM attribution failed'));
    });
  });
  /*
   * `checkAppAvailability` answers "available" for a This Machine Only app without contacting it, so
   * a hung local app could never be unresponsive, degraded or force-stoppable. The monitor asks the
   * main container at its address on the Hub's app network instead. It holds the app to the rule the
   * proxied routes follow: only a connection the app took and never answered counts against it.
   */
  describe('This Machine Only apps', () => {
    const busyContainer = {
      containerId: 'abc',
      name: 'cpu-hog__user-web-1',
      state: 'running',
      status: 'Up',
      health: null,
      exitCode: null,
      cpuPercent: 200,
      memoryUsageBytes: 100,
      memoryLimitBytes: 1000,
    };

    beforeEach(() => {
      appsRepository.getAppByUrn.mockResolvedValue({
        id: 1,
        appName: 'cpu-hog',
        appStoreSlug: '_user',
        status: 'running',
        exposureMode: 'local',
        config: {},
        updatedAt: new Date().toISOString(),
      } as any);
      dockerReadFacade.getAppRuntimeStats.mockResolvedValue([busyContainer]);
      appFilesManager.getDockerComposeJson.mockResolvedValue({
        path: '/apps/_user/cpu-hog/docker-compose.json',
        content: {
          schemaVersion: 2,
          services: [
            { name: 'web', image: 'alpine:3.20', isMain: true, internalPort: 80 },
            { name: 'cache', image: 'redis:7', internalPort: 6379 },
          ],
        },
      });
      dockerReadFacade.getServiceAddressOnAppNetwork.mockResolvedValue('10.200.0.7');
      vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-10-21T13:00:00Z') });
    });

    /** Samples the app `times` times, `stepMs` apart, as the monitor's tick (one a minute) or the app page's poll would. */
    async function sampleEvery(stepMs: number, times: number) {
      let result = await service.getAppRuntimeHealth('cpu-hog:_user' as any);
      for (let i = 1; i < times; i++) {
        vi.setSystemTime(Date.now() + stepMs);
        result = await service.getAppRuntimeHealth('cpu-hog:_user' as any);
      }
      return result;
    }

    it('marks a busy app that takes connections and never answers degraded, with Force stop', async () => {
      vi.mocked(probeAppPort).mockResolvedValue('silent');

      const result = await sampleEvery(60_000, 3);

      expect(dockerReadFacade.getServiceAddressOnAppNetwork).toHaveBeenCalledWith('cpu-hog:_user', 'web');
      expect(probeAppPort).toHaveBeenCalledWith('10.200.0.7', 80, 5_000);
      // Cached for a minute like the route probe: two dials over the two minutes.
      expect(probeAppPort).toHaveBeenCalledTimes(2);
      expect(appsService.checkAppAvailability).not.toHaveBeenCalled();
      expect(result).toMatchObject({
        sustainedHighCpu: true,
        responsive: false,
        degraded: true,
        forceStopEligible: true,
        reason: 'The app accepted a connection on port 80 but did not answer within 5 seconds.',
      });
    });

    it('dials once when the tick and a page poll ask at the same time', async () => {
      let answer: (result: 'silent') => void = () => {};
      vi.mocked(probeAppPort).mockReturnValue(
        new Promise((resolve) => {
          answer = resolve;
        }),
      );

      const first = service.getAppRuntimeHealth('cpu-hog:_user' as any);
      const second = service.getAppRuntimeHealth('cpu-hog:_user' as any);
      await vi.waitFor(() => expect(probeAppPort).toHaveBeenCalled());
      answer('silent');
      const results = await Promise.all([first, second]);

      expect(probeAppPort).toHaveBeenCalledTimes(1);
      expect(results.map((result) => result.responsive)).toEqual([false, false]);
    });

    // The app page polls every 15 s and other readers ask too, so three samples can land within
    // seconds of a start. "Sustained" is two minutes of high CPU, the span of three monitor ticks.
    it('does not call a burst of samples right after a start sustained', async () => {
      vi.mocked(probeAppPort).mockResolvedValue('silent');

      const burst = await sampleEvery(10_000, 3);
      expect(burst).toMatchObject({ highCpu: true, responsive: false, sustainedHighCpu: false, degraded: false, forceStopEligible: false });

      vi.setSystemTime(Date.now() + 100_000);
      const twoMinutesIn = await service.getAppRuntimeHealth('cpu-hog:_user' as any);
      expect(twoMinutesIn).toMatchObject({ sustainedHighCpu: true, degraded: true, forceStopEligible: true });
    });

    it('starts counting again after one sample below the threshold', async () => {
      vi.mocked(probeAppPort).mockResolvedValue('silent');
      await sampleEvery(60_000, 2);

      dockerReadFacade.getAppRuntimeStats.mockResolvedValueOnce([{ ...busyContainer, cpuPercent: 40 }]);
      vi.setSystemTime(Date.now() + 60_000);
      await service.getAppRuntimeHealth('cpu-hog:_user' as any);

      const afterTheDip = await sampleEvery(60_000, 2);
      expect(afterTheDip).toMatchObject({ sustainedHighCpu: false, degraded: false });
      vi.setSystemTime(Date.now() + 60_000);
      expect(await service.getAppRuntimeHealth('cpu-hog:_user' as any)).toMatchObject({ sustainedHighCpu: true, degraded: true });
    });

    // An arm64 Hub runs the arm64 override of the main service, which can listen on another port.
    it('dials the main port of the override for this Hub architecture', async () => {
      config.get.mockImplementation((key: string) => {
        if (key === 'userSettings') return {} as any;
        if (key === 'architecture') return 'arm64' as any;
        return undefined as any;
      });
      appFilesManager.getDockerComposeJson.mockResolvedValue({
        path: '/apps/_user/cpu-hog/docker-compose.json',
        content: {
          schemaVersion: 2,
          services: [{ name: 'web', image: 'example/web:1', isMain: true, internalPort: 80 }],
          overrides: [
            { architecture: 'arm64', services: [{ name: 'web', image: 'example/web:1-arm64', internalPort: 8080 }] },
            { architecture: 'amd64', services: [{ name: 'web', internalPort: 9090 }] },
          ],
        },
      });
      vi.mocked(probeAppPort).mockResolvedValue('answered');

      await service.getAppRuntimeHealth('cpu-hog:_user' as any);

      expect(probeAppPort).toHaveBeenCalledWith('10.200.0.7', 8080, 5_000);
    });

    it.each([
      ['answers', 'answered'],
      ['has nothing listening on its port yet', 'refused'],
    ] as const)('keeps a busy app that %s responsive', async (_label, probe) => {
      vi.mocked(probeAppPort).mockResolvedValue(probe);

      const result = await sampleEvery(60_000, 3);

      expect(appsService.checkAppAvailability).not.toHaveBeenCalled();
      expect(result).toMatchObject({ sustainedHighCpu: true, responsive: true, degraded: false, forceStopEligible: false, reason: null });
    });

    // A hung listener never accepts, so each silent dial stays in its accept queue. With a small backlog
    // the queue fills and later dials never open, which must not read as the app recovering.
    it('keeps a hung app degraded once its accept queue is full', async () => {
      vi.useFakeTimers();
      try {
        vi.mocked(probeAppPort).mockResolvedValueOnce('silent').mockResolvedValue('unreachable');

        await service.getAppRuntimeHealth('cpu-hog:_user' as any);
        await vi.advanceTimersByTimeAsync(61_000);
        await service.getAppRuntimeHealth('cpu-hog:_user' as any);
        await vi.advanceTimersByTimeAsync(61_000);
        const result = await service.getAppRuntimeHealth('cpu-hog:_user' as any);

        expect(probeAppPort).toHaveBeenCalledTimes(3);
        expect(appsService.checkAppAvailability).not.toHaveBeenCalled();
        expect(result).toMatchObject({
          responsive: false,
          degraded: true,
          forceStopEligible: true,
          reason: 'The app stopped taking connections on port 80 after leaving earlier ones unanswered.',
        });
      } finally {
        vi.useRealTimers();
      }
    });

    it('does not carry a silent verdict over to a new container address', async () => {
      vi.useFakeTimers();
      try {
        vi.mocked(probeAppPort).mockResolvedValueOnce('silent').mockResolvedValue('unreachable');
        appsService.checkAppAvailability.mockResolvedValue({ available: true, stage: 'ready' } as any);

        await service.getAppRuntimeHealth('cpu-hog:_user' as any);
        dockerReadFacade.getServiceAddressOnAppNetwork.mockResolvedValue('10.200.0.9');
        await vi.advanceTimersByTimeAsync(61_000);
        const result = await service.getAppRuntimeHealth('cpu-hog:_user' as any);

        expect(appsService.checkAppAvailability).toHaveBeenCalledTimes(1);
        expect(result.responsive).toBe(true);
      } finally {
        vi.useRealTimers();
      }
    });

    it('falls back to the route verdict when the container cannot be reached from here', async () => {
      vi.mocked(probeAppPort).mockResolvedValue('unreachable');
      appsService.checkAppAvailability.mockResolvedValue({ available: true, stage: 'ready' } as any);

      const result = await service.getAppRuntimeHealth('cpu-hog:_user' as any);

      expect(appsService.checkAppAvailability).toHaveBeenCalledTimes(1);
      expect(result).toMatchObject({ responsive: true, degraded: false });
    });

    it('falls back to the route verdict when the main container has no address on the app network', async () => {
      dockerReadFacade.getServiceAddressOnAppNetwork.mockResolvedValue(null);
      appsService.checkAppAvailability.mockResolvedValue({ available: true, stage: 'ready' } as any);

      const result = await service.getAppRuntimeHealth('cpu-hog:_user' as any);

      expect(probeAppPort).not.toHaveBeenCalled();
      expect(appsService.checkAppAvailability).toHaveBeenCalledTimes(1);
      expect(result.responsive).toBe(true);
    });

    it('does not dial an app that is not busy', async () => {
      dockerReadFacade.getAppRuntimeStats.mockResolvedValue([{ ...busyContainer, cpuPercent: 4 }]);

      const result = await service.getAppRuntimeHealth('cpu-hog:_user' as any);

      expect(probeAppPort).not.toHaveBeenCalled();
      expect(result).toMatchObject({ responsive: true, degraded: false });
    });

    it('keeps asking the public route of a Public Web app', async () => {
      appsRepository.getAppByUrn.mockResolvedValue({
        id: 1,
        appName: 'cpu-hog',
        appStoreSlug: '_user',
        status: 'running',
        exposureMode: 'cloudflare',
        config: {},
        updatedAt: new Date().toISOString(),
      } as any);
      appsService.checkAppAvailability.mockResolvedValue({
        available: false,
        errorCode: 'CONNECTION_TIMEOUT',
        detail: 'Connection timed out reaching the app.',
      } as any);

      const result = await service.getAppRuntimeHealth('cpu-hog:_user' as any);

      expect(probeAppPort).not.toHaveBeenCalled();
      expect(result).toMatchObject({ responsive: false, reason: 'Connection timed out reaching the app.' });
    });
  });

  /*
   * The probe verdict is cached for a minute and the CPU samples behind "sustained" are kept per app.
   * Both describe one run of the app. A stop and start, a restart or an edit within that minute must
   * not hand the new run the old one's verdict: a fixed app kept the banner and Force Stop, and a
   * newly broken one kept looking healthy.
   */
  describe('a new run of the app', () => {
    const container = (containerId: string) => ({
      containerId,
      name: 'cpu-hog__user-web-1',
      state: 'running',
      status: 'Up',
      health: null,
      exitCode: null,
      cpuPercent: 200,
      memoryUsageBytes: 100,
      memoryLimitBytes: 1000,
    });

    function appRow(updatedAt: string, exposureMode = 'local') {
      appsRepository.getAppByUrn.mockResolvedValue({
        id: 1,
        appName: 'cpu-hog',
        appStoreSlug: '_user',
        status: 'running',
        exposureMode,
        config: {},
        updatedAt,
      } as any);
    }

    beforeEach(() => {
      appFilesManager.getDockerComposeJson.mockResolvedValue({
        path: '/apps/_user/cpu-hog/docker-compose.json',
        content: { schemaVersion: 2, services: [{ name: 'web', image: 'alpine:3.20', isMain: true, internalPort: 80 }] },
      });
      dockerReadFacade.getServiceAddressOnAppNetwork.mockResolvedValue('10.200.0.7');
      vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-10-21T13:00:00Z') });
    });

    /** Samples the app `times` times a minute apart, as the monitor's tick does; long enough for "sustained". */
    async function sample(times: number) {
      let result = await service.getAppRuntimeHealth('cpu-hog:_user' as any);
      for (let i = 1; i < times; i++) {
        vi.setSystemTime(Date.now() + 60_000);
        result = await service.getAppRuntimeHealth('cpu-hog:_user' as any);
      }
      return result;
    }

    // Docker often hands a restarted container the address the old one had. A dial that can't open on
    // the new run says nothing about the old run's full queue.
    it('does not keep a full-queue verdict from the previous run at the same address', async () => {
      appRow('2026-10-21 13:14:00');
      dockerReadFacade.getAppRuntimeStats.mockResolvedValue([container('hung-run')]);
      vi.mocked(probeAppPort).mockResolvedValue('silent');
      expect(await sample(3)).toMatchObject({ degraded: true });

      appRow('2026-10-21 13:16:00');
      dockerReadFacade.getAppRuntimeStats.mockResolvedValue([container('new-run')]);
      vi.mocked(probeAppPort).mockResolvedValue('unreachable');
      appsService.checkAppAvailability.mockResolvedValue({ available: true, stage: 'ready' } as any);

      expect(await sample(3)).toMatchObject({ responsive: true, degraded: false });
    });

    it('drops the degraded verdict when a fixed app is started again', async () => {
      appRow('2026-10-21 13:14:00');
      dockerReadFacade.getAppRuntimeStats.mockResolvedValue([container('hung-run')]);
      vi.mocked(probeAppPort).mockResolvedValue('silent');
      expect(await sample(3)).toMatchObject({ degraded: true, forceStopEligible: true });

      // Force stopped, edited and started again: the row moved and compose made a new container.
      appRow('2026-10-21 13:14:40');
      dockerReadFacade.getAppRuntimeStats.mockResolvedValue([container('fixed-run')]);
      vi.mocked(probeAppPort).mockResolvedValue('answered');

      const result = await sample(1);

      // Two dials over the hung run's two minutes, then one at once for the new run.
      expect(probeAppPort).toHaveBeenCalledTimes(3);
      expect(result).toMatchObject({ responsive: true, sustainedHighCpu: false, degraded: false, forceStopEligible: false, reason: null });
    });

    it('asks a restarted app again instead of keeping its healthy verdict', async () => {
      appRow('2026-10-21 13:20:00');
      dockerReadFacade.getAppRuntimeStats.mockResolvedValue([container('same-container')]);
      vi.mocked(probeAppPort).mockResolvedValue('answered');
      expect(await sample(3)).toMatchObject({ responsive: true, degraded: false });

      // A restart keeps the container but writes the row twice (restarting, then running).
      appRow('2026-10-21 13:20:30');
      vi.mocked(probeAppPort).mockResolvedValue('silent');

      const first = await service.getAppRuntimeHealth('cpu-hog:_user' as any);
      expect(probeAppPort).toHaveBeenCalledTimes(3);
      expect(first).toMatchObject({ responsive: false, sustainedHighCpu: false, degraded: false });

      vi.setSystemTime(Date.now() + 60_000);
      await service.getAppRuntimeHealth('cpu-hog:_user' as any);
      vi.setSystemTime(Date.now() + 60_000);
      const result = await service.getAppRuntimeHealth('cpu-hog:_user' as any);
      expect(result).toMatchObject({ responsive: false, degraded: true, forceStopEligible: true });
    });

    it('asks the public route again after a Public Web app restarts', async () => {
      appRow('2026-10-21 13:30:00', 'cloudflare');
      dockerReadFacade.getAppRuntimeStats.mockResolvedValue([container('public-run')]);
      appsService.checkAppAvailability.mockResolvedValue({
        available: false,
        errorCode: 'CONNECTION_TIMEOUT',
        detail: 'Connection timed out reaching the app.',
      } as any);
      expect(await sample(3)).toMatchObject({ degraded: true });

      appRow('2026-10-21 13:30:45', 'cloudflare');
      appsService.checkAppAvailability.mockResolvedValue({ available: true, stage: 'ready' } as any);

      const result = await sample(1);

      expect(appsService.checkAppAvailability).toHaveBeenCalledTimes(3);
      expect(result).toMatchObject({ responsive: true, degraded: false, forceStopEligible: false });
    });

    it('keeps the cached verdict while the same run goes on', async () => {
      appRow('2026-10-21 13:40:00');
      dockerReadFacade.getAppRuntimeStats.mockResolvedValue([container('steady-run')]);
      vi.mocked(probeAppPort).mockResolvedValue('silent');

      let result = await service.getAppRuntimeHealth('cpu-hog:_user' as any);
      for (let i = 0; i < 4; i++) {
        vi.setSystemTime(Date.now() + 15_000);
        result = await service.getAppRuntimeHealth('cpu-hog:_user' as any);
      }

      // Five reads over a minute, as the app page polls: one dial.
      expect(probeAppPort).toHaveBeenCalledTimes(1);
      expect(result).toMatchObject({ responsive: false });
    });

    // A hung app's dial waits out its 5 s timeout. A restart inside those seconds must not open a second
    // connection beside it: each one takes a slot in the app's accept queue.
    it('lets a dial for the previous run finish before the new run dials', async () => {
      appRow('2026-10-21 14:10:00');
      dockerReadFacade.getAppRuntimeStats.mockResolvedValue([container('old-run')]);
      let endOldDial: (result: 'silent') => void = () => {};
      vi.mocked(probeAppPort).mockReturnValueOnce(
        new Promise((resolve) => {
          endOldDial = resolve;
        }),
      );
      const oldRun = service.getAppRuntimeHealth('cpu-hog:_user' as any);
      await vi.waitFor(() => expect(probeAppPort).toHaveBeenCalledTimes(1));

      appRow('2026-10-21 14:10:03');
      dockerReadFacade.getAppRuntimeStats.mockResolvedValue([container('new-run')]);
      vi.mocked(probeAppPort).mockResolvedValue('answered');
      const newRun = service.getAppRuntimeHealth('cpu-hog:_user' as any);
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(probeAppPort).toHaveBeenCalledTimes(1);

      endOldDial('silent');
      const [oldResult, newResult] = await Promise.all([oldRun, newRun]);

      expect(probeAppPort).toHaveBeenCalledTimes(2);
      expect(oldResult.responsive).toBe(false);
      expect(newResult).toMatchObject({ responsive: true, reason: null });
      expect(await service.getAppRuntimeHealth('cpu-hog:_user' as any)).toMatchObject({ responsive: true });
      expect(probeAppPort).toHaveBeenCalledTimes(2);
    });

    // getAppRuntimeStats skips a container whose inspect timed out. One sample without the sidecar is
    // the same run, so "sustained" keeps counting.
    it('keeps the run when a container drops out of one sample', async () => {
      appRow('2026-10-21 13:50:00');
      const sidecar = { ...container('sidecar-run'), name: 'cpu-hog__user-cache-1' };
      dockerReadFacade.getAppRuntimeStats.mockResolvedValue([container('web-run'), sidecar]);
      vi.mocked(probeAppPort).mockResolvedValue('silent');
      await sample(2);

      dockerReadFacade.getAppRuntimeStats.mockResolvedValueOnce([container('web-run')]);
      vi.setSystemTime(Date.now() + 60_000);
      const result = await service.getAppRuntimeHealth('cpu-hog:_user' as any);

      expect(result).toMatchObject({ sustainedHighCpu: true, degraded: true });
    });
  });

  it('forgets what it held for an app that is no longer installed', async () => {
    const hog = {
      id: 1,
      appName: 'cpu-hog',
      appStoreSlug: '_user',
      status: 'running',
      exposureMode: 'local',
      config: {},
      updatedAt: '2026-10-21 14:00:00',
    };
    appsRepository.getApps.mockResolvedValue([hog] as any);
    dockerReadFacade.getAppRuntimeStats.mockResolvedValue([
      {
        containerId: 'abc',
        name: 'cpu-hog__user-web-1',
        state: 'running',
        status: 'Up',
        health: null,
        exitCode: null,
        cpuPercent: 4,
        memoryUsageBytes: 1,
        memoryLimitBytes: 1,
      },
    ]);
    await service.getRuntimeMonitorSnapshot();
    expect((service as any).samples.has('cpu-hog:_user')).toBe(true);

    appsRepository.getApps.mockResolvedValue([]);
    await (service as any).collectRuntimeMonitorSnapshot(true);

    expect((service as any).samples.has('cpu-hog:_user')).toBe(false);
    expect((service as any).runs.has('cpu-hog:_user')).toBe(false);
  });

  describe('readiness probe (hub_integration.readiness, CI-Hub#1556)', () => {
    const descriptor = { service: 'ci-hermes-gateway', port: 8642, path: '/health/detailed', bearer_env: 'APP_SEED' };
    const runningContainer = {
      containerId: 'abc',
      name: 'svc',
      state: 'running',
      status: 'Up',
      health: 'healthy',
      exitCode: null,
      cpuPercent: 3,
      memoryUsageBytes: 100,
      memoryLimitBytes: 1000,
    };

    function installedApp(status = 'running') {
      appsRepository.getAppByUrn.mockResolvedValue({
        id: 1,
        appName: 'ci-hermes',
        appStoreSlug: 'ci-marketplace',
        status,
        config: {},
        updatedAt: new Date().toISOString(),
      } as any);
      dockerReadFacade.getAppRuntimeStats.mockResolvedValue([runningContainer]);
    }

    /** The app's own compose, as installed: the gateway is a declared service, so the probe may dial it. */
    const hermesCompose = {
      schemaVersion: 2,
      services: [
        { name: 'ci-hermes', image: 'ghcr.io/companionintelligence/ci-hermes:latest', isMain: true },
        { name: 'ci-hermes-gateway', image: 'ghcr.io/companionintelligence/ci-hermes-gateway:latest', isMain: false },
      ],
    };

    beforeEach(() => {
      installedApp();
      // The gateway's address on the app's own network: the Hub dials that, never the service's name.
      dockerReadFacade.getServiceAddressOnAppNetwork.mockImplementation(async (_urn, name) => (name === 'ci-hermes-gateway' ? '10.128.14.3' : null));
      appFilesManager.getInstalledAppInfo.mockResolvedValue({ hub_integration: { readiness: descriptor } } as any);
      appFilesManager.getDockerComposeJson.mockResolvedValue({ path: '/apps/ci-hermes/docker-compose.json', content: hermesCompose });
      appFilesManager.getAppEnv.mockResolvedValue({ path: '/data/app.env', content: 'APP_SEED=s3cr3t-seed\nOTHER=x\n' });
      envUtils.envStringToMap.mockImplementation((content: string) => {
        const map = new Map<string, string>();
        for (const line of content.split('\n')) {
          const [key, ...rest] = line.split('=');
          if (key && rest.length) map.set(key, rest.join('='));
        }
        return map;
      });
      vi.spyOn(globalThis, 'fetch').mockResolvedValue(
        Response.json({
          status: 'degraded',
          readiness: { status: 'degraded', checks: { model: { status: 'degraded' }, config: { status: 'ok', detail: 'using defaults' } } },
          gateway_busy: false,
          gateway_drainable: true,
        }),
      );
    });

    afterEach(() => {
      vi.restoreAllMocks();
    });

    it("dials the service's address on the app's network, http://<address>:<port><path>, with the bearer from the app env, and never logs it", async () => {
      const result = await service.getAppRuntimeHealth('ci-hermes:ci-marketplace' as any);

      expect(fetch).toHaveBeenCalledTimes(1);
      const [url, init] = vi.mocked(fetch).mock.calls[0] as [string, RequestInit];
      expect(url).toBe('http://10.128.14.3:8642/health/detailed');
      expect(dockerReadFacade.getServiceAddressOnAppNetwork).toHaveBeenCalledWith('ci-hermes:ci-marketplace', 'ci-hermes-gateway');
      expect((init.headers as Record<string, string>).Authorization).toBe('Bearer s3cr3t-seed');
      expect(init.signal).toBeInstanceOf(AbortSignal);

      expect(result.readiness).toEqual({
        status: 'degraded',
        checks: { model: { status: 'degraded' }, config: { status: 'ok', detail: 'using defaults' } },
        busy: false,
        drainable: true,
        sampledAt: result.sampledAt,
      });
      // Docker-derived health is untouched: readiness is a second axis, never an input to `degraded`.
      expect(result.degraded).toBe(false);
      expect(result.responsive).toBe(true);

      const logged = [logger.debug, logger.info, logger.warn, logger.error].flatMap((fn) => fn.mock.calls.flat().map(String));
      expect(logged.some((line) => line.includes('s3cr3t-seed'))).toBe(false);
    });

    it('reports null, and does not fetch, when the app declares no readiness endpoint', async () => {
      appFilesManager.getInstalledAppInfo.mockResolvedValue({ hub_integration: { mcp_client: true } } as any);

      const result = await service.getAppRuntimeHealth('ci-hermes:ci-marketplace' as any);

      expect(result.readiness).toBeNull();
      expect(fetch).not.toHaveBeenCalled();
    });

    it('reports null, and does not fetch, when the app is not running', async () => {
      installedApp('stopped');
      dockerReadFacade.getAppRuntimeStats.mockResolvedValue([]);

      const result = await service.getAppRuntimeHealth('ci-hermes:ci-marketplace' as any);

      expect(result.readiness).toBeNull();
      expect(fetch).not.toHaveBeenCalled();
    });

    // Another app could answer for the name on one of the Hub's other networks, and this request carries
    // the app's bearer.
    it('never falls back to the service name when the service has no address on the app network', async () => {
      dockerReadFacade.getServiceAddressOnAppNetwork.mockResolvedValue(null);

      const result = await service.getAppRuntimeHealth('ci-hermes:ci-marketplace' as any);

      expect(fetch).not.toHaveBeenCalled();
      expect(result.readiness?.status).toBe('unknown');
    });

    it('probes without a bearer when the manifest names none', async () => {
      appFilesManager.getInstalledAppInfo.mockResolvedValue({
        hub_integration: { readiness: { service: 'app', port: 8080, path: '/health' } },
      } as any);
      appFilesManager.getDockerComposeJson.mockResolvedValue({
        path: '/apps/x/docker-compose.json',
        content: { schemaVersion: 2, services: [{ name: 'app', image: 'app:latest', isMain: true }] },
      });
      vi.mocked(fetch).mockResolvedValue(Response.json({ status: 'ok' }));
      dockerReadFacade.getServiceAddressOnAppNetwork.mockResolvedValue('10.128.14.2');

      const result = await service.getAppRuntimeHealth('ci-hermes:ci-marketplace' as any);

      const [url, init] = vi.mocked(fetch).mock.calls[0] as [string, RequestInit];
      expect(url).toBe('http://10.128.14.2:8080/health');
      expect(init.headers).not.toHaveProperty('Authorization');
      expect(appFilesManager.getAppEnv).not.toHaveBeenCalled();
      expect(result.readiness).toMatchObject({ status: 'ok', checks: {} });
    });

    it('sends the bearer the app gets, not the quoted text in app.env', async () => {
      appFilesManager.getAppEnv.mockResolvedValue({ path: '/data/app.env', content: "APP_SEED='s3cr3t$seed #1'\n" });

      await service.getAppRuntimeHealth('ci-hermes:ci-marketplace' as any);

      expect(vi.mocked(fetch).mock.calls[0]?.[1]).toMatchObject({ headers: { Authorization: 'Bearer s3cr3t$seed #1' } });
    });

    it("never dials a service the app's own compose does not declare: unknown, no fetch, one warning", async () => {
      // A third-party manifest could otherwise point `bearer_env` at another app on the shared
      // network, the host, or the internet, and the Hub would hand it this app's key.
      appFilesManager.getInstalledAppInfo.mockResolvedValue({
        hub_integration: { readiness: { ...descriptor, service: 'ci-memory-gateway' } },
      } as any);

      const first = await service.getAppRuntimeHealth('ci-hermes:ci-marketplace' as any);
      const second = await service.getAppRuntimeHealth('ci-hermes:ci-marketplace' as any);

      expect(first.readiness).toMatchObject({ status: 'unknown', checks: {} });
      expect(second.readiness).toMatchObject({ status: 'unknown' });
      expect(fetch).not.toHaveBeenCalled();
      expect(appFilesManager.getAppEnv).not.toHaveBeenCalled();
      expect(logger.warn).toHaveBeenCalledTimes(1);
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('"ci-memory-gateway" is not a service in this app\'s docker-compose.json'));
      const logged = [logger.debug, logger.info, logger.warn, logger.error].flatMap((fn) => fn.mock.calls.flat().map(String));
      expect(logged.some((line) => line.includes('s3cr3t-seed'))).toBe(false);
    });

    it("dials the service once it is declared in the app's compose", async () => {
      // The compose is the gate, not the manifest: the same descriptor is refused above and
      // accepted here, and the only difference is what this app's docker-compose.json says.
      const result = await service.getAppRuntimeHealth('ci-hermes:ci-marketplace' as any);

      expect(appFilesManager.getDockerComposeJson).toHaveBeenCalledWith('ci-hermes:ci-marketplace');
      expect(fetch).toHaveBeenCalledWith('http://10.128.14.3:8642/health/detailed', expect.anything());
      expect(result.readiness).toMatchObject({ status: 'degraded' });
      expect(logger.warn).not.toHaveBeenCalled();
    });

    it("treats a missing or unparseable compose as not this app's service, and does not fetch", async () => {
      appFilesManager.getDockerComposeJson.mockResolvedValueOnce({ path: '/apps/ci-hermes/docker-compose.json', content: null });
      expect((await service.getAppRuntimeHealth('ci-hermes:ci-marketplace' as any)).readiness).toMatchObject({ status: 'unknown' });

      appFilesManager.getDockerComposeJson.mockResolvedValueOnce({ path: '/apps/ci-hermes/docker-compose.json', content: { services: 'garbage' } });
      expect((await service.getAppRuntimeHealth('ci-hermes:ci-marketplace' as any)).readiness).toMatchObject({ status: 'unknown' });

      expect(fetch).not.toHaveBeenCalled();
    });

    it('is unknown, never degraded, when the probe times out or throws', async () => {
      vi.mocked(fetch).mockRejectedValue(new DOMException('The operation was aborted due to timeout', 'TimeoutError'));

      const result = await service.getAppRuntimeHealth('ci-hermes:ci-marketplace' as any);

      expect(result.readiness).toMatchObject({ status: 'unknown', checks: {}, busy: null, drainable: null });
      expect(result.degraded).toBe(false);
      expect(logger.warn).not.toHaveBeenCalled();
    });

    it('is unknown when the endpoint answers non-2xx (a 401 on a missing bearer, say)', async () => {
      vi.mocked(fetch).mockResolvedValue(new Response('unauthorized', { status: 401 }));

      const result = await service.getAppRuntimeHealth('ci-hermes:ci-marketplace' as any);

      expect(result.readiness).toMatchObject({ status: 'unknown' });
    });

    it('is unknown when the body is not JSON', async () => {
      vi.mocked(fetch).mockResolvedValue(new Response('<html>not json</html>', { status: 200 }));

      const result = await service.getAppRuntimeHealth('ci-hermes:ci-marketplace' as any);

      expect(result.readiness).toMatchObject({ status: 'unknown' });
    });

    it("keeps an unreadable app env inside this app's own sample rather than failing the probe path", async () => {
      appFilesManager.getAppEnv.mockRejectedValue(new Error('EACCES'));

      const result = await service.getAppRuntimeHealth('ci-hermes:ci-marketplace' as any);

      expect(result.readiness).toMatchObject({ status: 'unknown' });
      expect(fetch).not.toHaveBeenCalled();
    });

    it('carries readiness on the monitor snapshot and leaves the Hub entity null', async () => {
      appsRepository.getApps.mockResolvedValue([
        { id: 1, appName: 'ci-hermes', appStoreSlug: 'ci-marketplace', status: 'running', config: {}, updatedAt: new Date().toISOString() },
      ] as any);
      dockerReadFacade.getHubRuntimeStats.mockResolvedValue([
        {
          containerId: 'hub',
          name: 'ci-hub',
          state: 'running',
          status: 'Up',
          health: null,
          exitCode: null,
          cpuPercent: 1,
          memoryUsageBytes: 1,
          memoryLimitBytes: 1,
        },
      ]);
      process.env.HOSTNAME = 'hub';

      const snapshot = await service.getRuntimeMonitorSnapshot();

      expect(snapshot.apps.find((app) => app.appUrn === 'ci-hermes:ci-marketplace')?.readiness).toMatchObject({ status: 'degraded' });
      expect(snapshot.apps.find((app) => app.appUrn === 'ci-hub:system')?.readiness).toBeNull();
    });
  });
});
