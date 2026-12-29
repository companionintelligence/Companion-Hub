import fs from 'node:fs';
import path from 'node:path';
import { firstValueFrom } from 'rxjs';
import { take, toArray } from 'rxjs/operators';
import { mock } from 'vitest-mock-extended';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ConfigurationService } from '@/core/config/configuration.service';
import { LoggerService } from '@/core/logger/logger.service';
import { DockerService } from '@/modules/docker/docker.service';
import { FAILED_UPDATE_PATH } from '@/modules/system-update/failed-update';
import { SSEService } from '../sse.service';

describe('SSEService app stream', () => {
  let service: SSEService;

  /** The service reads the image's build stamp once, when it is built, so the env is set first. */
  const createService = (stamp: Record<string, string> = {}) => {
    vi.stubEnv('CI_HUB_BUILD_VERSION', '');
    for (const [key, value] of Object.entries(stamp)) vi.stubEnv(key, value);
    const config = mock<ConfigurationService>();
    config.getConfig.mockReturnValue({ version: '0.2.72' } as ReturnType<ConfigurationService['getConfig']>);
    return new SSEService(mock<LoggerService>(), mock<DockerService>(), config);
  };

  beforeEach(() => {
    service = createService();
  });

  afterEach(() => {
    // The constructor arms a one-minute topic sweep; drop it so vitest can exit.
    service.onApplicationShutdown();
    vi.unstubAllEnvs();
    fs.rmSync(FAILED_UPDATE_PATH, { force: true });
  });

  const collect = (count: number) => firstValueFrom(service.getAppEventsObservable().pipe(take(count), toArray()));

  it('opens every subscription with a hub_hello carrying the running version', async () => {
    const [first] = await collect(1);
    expect(first.type).toBe('message');
    expect(JSON.parse(first.data as string)).toEqual({ event: 'hub_hello', version: '0.2.72' });
  });

  it('names the version the image was built as, not the one in the env file', async () => {
    service.onApplicationShutdown();
    service = createService({ CI_HUB_BUILD_VERSION: 'v0.2.78' });
    const [first] = await collect(1);
    expect(JSON.parse(first.data as string)).toEqual({ event: 'hub_hello', version: '0.2.78', buildVersion: '0.2.78' });
  });

  it('sends no buildVersion from an unstamped image, never the env-file version in its place', async () => {
    service.onApplicationShutdown();
    service = createService({ CI_HUB_VERSION: '0.2.75' });
    const [first] = await collect(1);
    expect(JSON.parse(first.data as string)).not.toHaveProperty('buildVersion');
  });

  // A page that waited for the update gets the version it already knows, which alone means "not yet".
  it('names the newer version that did not work, for as long as the Hub runs an older one', async () => {
    fs.mkdirSync(path.dirname(FAILED_UPDATE_PATH), { recursive: true });
    fs.writeFileSync(FAILED_UPDATE_PATH, '{"version":"0.2.73","reason":"The new version kept restarting.","tried":true}\n');
    const [failed] = await collect(1);
    expect(JSON.parse(failed.data as string)).toEqual({ event: 'hub_hello', version: '0.2.72', failedUpdate: '0.2.73' });

    fs.writeFileSync(FAILED_UPDATE_PATH, '{"version":"0.2.72","reason":"The new version kept restarting.","tried":true}\n');
    const [reached] = await collect(1);
    expect(JSON.parse(reached.data as string)).toEqual({ event: 'hub_hello', version: '0.2.72' });
  });

  // `cihub pool update` leaves the env file's version alone, so by that one the failed version stayed news for ever.
  it('says nothing about a version that did not work once the image is that version, whatever the env file says', async () => {
    fs.mkdirSync(path.dirname(FAILED_UPDATE_PATH), { recursive: true });
    fs.writeFileSync(FAILED_UPDATE_PATH, '{"version":"0.2.73","reason":"The new version kept restarting.","tried":true}\n');
    service.onApplicationShutdown();
    service = createService({ CI_HUB_BUILD_VERSION: '0.2.73' });
    const [first] = await collect(1);
    expect(JSON.parse(first.data as string)).not.toHaveProperty('failedUpdate');
  });

  // The Hub is only replaced when an update works. When it fails before that, no page reconnects.
  it('greets the open pages again when an update begins, and when it ended and this Hub still runs', async () => {
    const pages = [collect(3), collect(3)];

    service.announceUpdate(true);
    fs.mkdirSync(path.dirname(FAILED_UPDATE_PATH), { recursive: true });
    fs.writeFileSync(FAILED_UPDATE_PATH, '{"version":"0.2.73","reason":"The disk is too full.","tried":false}\n');
    service.announceUpdate(false);

    for (const page of pages) {
      expect((await page).map((event) => JSON.parse(event.data as string)).slice(1)).toEqual([
        { event: 'hub_hello', version: '0.2.72', updateUnderWay: true },
        { event: 'hub_hello', version: '0.2.72', failedUpdate: '0.2.73' },
      ]);
    }
  });

  it('tells a page that loads during an update that one is under way, and nothing of the try before', async () => {
    fs.mkdirSync(path.dirname(FAILED_UPDATE_PATH), { recursive: true });
    fs.writeFileSync(FAILED_UPDATE_PATH, '{"version":"0.2.73","reason":"The new version kept restarting.","tried":true}\n');
    service.announceUpdate(true);

    const [first] = await collect(1);

    expect(JSON.parse(first.data as string)).toEqual({ event: 'hub_hello', version: '0.2.72', updateUnderWay: true });
  });

  it('still delivers ordinary app events after the hello', async () => {
    const pending = collect(2);
    service.emit('app', { event: 'install_queue', active: null, queued: [] });
    const [, second] = await pending;
    expect(JSON.parse(second.data as string)).toEqual({ event: 'install_queue', active: null, queued: [] });
  });

  it('reports whether a client is listening on the app topic', () => {
    expect(service.hasSubscribers('app')).toBe(false);

    const subscription = service.getAppEventsObservable().subscribe();
    expect(service.hasSubscribers('app')).toBe(true);

    subscription.unsubscribe();
    expect(service.hasSubscribers('app')).toBe(false);
  });

  describe('a host port move nobody was connected to hear about', () => {
    const appUrn = 'port-test:_user';
    const moved = { event: 'start_success' as const, appUrn, appStatus: 'running' as const, movedHostPort: { from: 10000, to: 10001 } };

    const notice = (movedHostPort: { from: number; to: number }) => ({ event: 'host_port_moved', appUrn, movedHostPort });

    afterEach(() => {
      vi.useRealTimers();
    });

    /** A page that stays connected long enough for what it was sent to count as heard. */
    const stayConnected = () => {
      const connection = service.getAppEventsObservable().subscribe();
      vi.advanceTimersByTime(5_000);
      connection.unsubscribe();
    };

    it('reaches the next page to connect, right after the hello', async () => {
      service.emit('app', moved);

      const [, second] = await collect(2);
      expect(JSON.parse(second.data as string)).toEqual(notice(moved.movedHostPort));
    });

    it.each([
      ['start_error', 'stopped'],
      ['install_error', 'install_failed'],
    ] as const)('leaves out the %s that moved the app, which may be long past', async (event, appStatus) => {
      service.emit('app', { event, appUrn, appStatus, error: 'mount failed', movedHostPort: moved.movedHostPort });

      const [, second] = await collect(2);
      expect(JSON.parse(second.data as string)).toEqual(notice(moved.movedHostPort));
    });

    it('reaches only that page once it has stayed connected', async () => {
      vi.useFakeTimers();
      service.emit('app', moved);
      stayConnected();

      const pending = collect(2);
      service.emit('app', { event: 'install_queue', active: null, queued: [] });
      const [, second] = await pending;
      expect(JSON.parse(second.data as string)).toEqual({ event: 'install_queue', active: null, queued: [] });
    });

    // A tab on an old bundle reloads on the hello, which comes first, so the page it reloads into has to be told.
    it('reaches the next page too when the connection it was sent on dropped at once', async () => {
      vi.useFakeTimers();
      service.emit('app', moved);
      const reloading = service.getAppEventsObservable().subscribe();
      reloading.unsubscribe();
      vi.advanceTimersByTime(5_000);

      const [, second] = await collect(2);
      expect(JSON.parse(second.data as string)).toEqual(notice(moved.movedHostPort));
    });

    it('is not sent again when a page was connected to hear it', async () => {
      const connected = service.getAppEventsObservable().subscribe();
      service.emit('app', moved);
      connected.unsubscribe();

      const pending = collect(2);
      service.emit('app', { event: 'install_queue', active: null, queued: [] });
      const [, second] = await pending;
      expect(JSON.parse(second.data as string)).toEqual({ event: 'install_queue', active: null, queued: [] });
    });

    it('says where the app is now and the port the person last knew of, across moves nobody heard', async () => {
      service.emit('app', moved);
      service.emit('app', { ...moved, movedHostPort: { from: 10001, to: 10002 } });

      const [, second] = await collect(2);
      expect(JSON.parse(second.data as string).movedHostPort).toEqual({ from: 10000, to: 10002 });
    });

    it('clears a stale replay when a connected page receives a newer move', async () => {
      vi.useFakeTimers();
      service.emit('app', moved);
      const received: Array<Record<string, unknown>> = [];
      const connected = service.getAppEventsObservable().subscribe((event) => received.push(JSON.parse(event.data as string)));
      expect(received.at(-1)).toEqual(notice({ from: 10000, to: 10001 }));

      service.emit('app', { ...moved, movedHostPort: { from: 10001, to: 10002 } });
      expect(received.at(-1)).toMatchObject({ event: 'start_success', movedHostPort: { from: 10001, to: 10002 } });
      connected.unsubscribe();

      const pending = collect(2);
      service.emit('app', { event: 'install_queue', active: null, queued: [] });
      const [, second] = await pending;
      expect(JSON.parse(second.data as string)).toEqual({ event: 'install_queue', active: null, queued: [] });
    });

    it('says nothing of an app that moved back to the port the person knows', async () => {
      service.emit('app', moved);
      service.emit('app', { ...moved, movedHostPort: { from: 10001, to: 10000 } });

      const pending = collect(2);
      service.emit('app', { event: 'install_queue', active: null, queued: [] });
      const [, second] = await pending;
      expect(JSON.parse(second.data as string)).toEqual({ event: 'install_queue', active: null, queued: [] });
    });

    it('forgets the move of an app uninstalled before anyone heard', async () => {
      service.emit('app', moved);
      service.emit('app', { event: 'uninstall_success', appUrn });

      const pending = collect(2);
      service.emit('app', { event: 'install_queue', active: null, queued: [] });
      const [, second] = await pending;
      expect(JSON.parse(second.data as string)).toEqual({ event: 'install_queue', active: null, queued: [] });
    });

    it('forgets the move of an app whose cancelled install took its row', async () => {
      service.emit('app', { event: 'install_error', appUrn, appStatus: 'install_failed', error: 'exit 137', movedHostPort: moved.movedHostPort });
      service.emit('app', { event: 'install_cancelled', appUrn, appStatus: 'missing' });

      const pending = collect(2);
      service.emit('app', { event: 'install_queue', active: null, queued: [] });
      const [, second] = await pending;
      expect(JSON.parse(second.data as string)).toEqual({ event: 'install_queue', active: null, queued: [] });
    });

    it('keeps the move when a cancelled retry leaves the failed app there', async () => {
      service.emit('app', { event: 'install_error', appUrn, appStatus: 'install_failed', error: 'exit 137', movedHostPort: moved.movedHostPort });
      service.emit('app', { event: 'install_cancelled', appUrn, appStatus: 'install_failed' });

      const [, second] = await collect(2);
      expect(JSON.parse(second.data as string)).toEqual(notice(moved.movedHostPort));
    });

    it('leaves a success that moved nothing unreplayed', async () => {
      service.emit('app', { event: 'start_success', appUrn, appStatus: 'running' });

      const pending = collect(2);
      service.emit('app', { event: 'install_queue', active: null, queued: [] });
      const [, second] = await pending;
      expect(JSON.parse(second.data as string)).toEqual({ event: 'install_queue', active: null, queued: [] });
    });
  });

  describe('a page opened mid-install', () => {
    const appUrn = 'openclaw:ci-marketplace';
    const tick = (progress: number, downloadedBytes: number) =>
      ({ event: 'status_change', appUrn, appStatus: 'installing', progress, downloadedBytes, totalBytes: 1_500 }) as const;

    it('gets the latest progress of the install right after the hello', async () => {
      service.emit('app', tick(70, 400));
      service.emit('app', tick(85, 1_000));

      const pending = collect(2);
      service.emit('app', { event: 'install_queue', active: null, queued: [] });
      const [, second] = await pending;

      expect(JSON.parse(second.data as string)).toEqual(tick(85, 1_000));
    });

    it('stops getting it once the worker is done with the install, even with no event for the app', async () => {
      service.emit('app', tick(85, 1_000));
      service.forgetInstallProgress(appUrn);

      const pending = collect(2);
      service.emit('app', { event: 'install_queue', active: null, queued: [] });
      const [, second] = await pending;

      expect(JSON.parse(second.data as string).event).toBe('install_queue');
    });

    it('stops getting it once the install has ended', async () => {
      service.emit('app', tick(85, 1_000));
      service.emit('app', { event: 'install_success', appUrn, appStatus: 'running' });

      const pending = collect(2);
      service.emit('app', { event: 'install_queue', active: null, queued: [] });
      const [, second] = await pending;

      expect(JSON.parse(second.data as string).event).toBe('install_queue');
    });
  });

  // An update can wait minutes for its health checks with no event in between: a page opened then
  // showed "Preparing..." until the update ended.
  describe('a page opened mid-update', () => {
    const appUrn = 'uptime-kuma:ci-marketplace';
    const step = (updatePhase: 'pulling' | 'verifying') => ({ event: 'status_change', appUrn, appStatus: 'updating', updatePhase }) as const;

    it("gets a manual backup's latest figure right after the hello", async () => {
      const figure = {
        event: 'status_change',
        appUrn,
        appStatus: 'backing_up',
        dataProgress: { step: 'archiving', doneBytes: 9, totalBytes: 21 },
      } as const;
      service.emit('app', figure);

      const pending = collect(2);
      service.emit('app', { event: 'install_queue', active: null, queued: [] });
      const [, second] = await pending;

      expect(JSON.parse(second.data as string)).toEqual(figure);
    });

    it('gets the step the update is in right after the hello', async () => {
      service.emit('app', step('pulling'));
      service.emit('app', step('verifying'));

      const pending = collect(2);
      service.emit('app', { event: 'install_queue', active: null, queued: [] });
      const [, second] = await pending;

      expect(JSON.parse(second.data as string)).toEqual(step('verifying'));
    });

    // The page offers Cancel only while it knows of the download.
    it("gets a restart's download right after the hello, until the restart goes on", async () => {
      const restarting = { event: 'status_change', appUrn, appStatus: 'restarting' } as const;
      service.emit('app', { ...restarting, updatePhase: 'pulling' });

      const during = collect(2);
      service.emit('app', { event: 'install_queue', active: null, queued: [] });
      expect(JSON.parse((await during)[1].data as string)).toEqual({ ...restarting, updatePhase: 'pulling' });

      service.emit('app', restarting);

      const after = collect(2);
      service.emit('app', { event: 'install_queue', active: null, queued: [] });
      expect(JSON.parse((await after)[1].data as string).event).toBe('install_queue');
    });

    // An install sent during the update is refused, and its call says so twice in `operation_change`.
    it('still gets it after operation_change events for the app', async () => {
      service.emit('app', step('verifying'));
      service.emit('app', { event: 'operation_change', appUrn, operation: 'install' });
      service.emit('app', { event: 'operation_change', appUrn, operation: 'update' });

      const pending = collect(2);
      service.emit('app', { event: 'install_queue', active: null, queued: [] });
      const [, second] = await pending;

      expect(JSON.parse(second.data as string)).toEqual(step('verifying'));
    });

    // CI-Hub#2376: ignoring the next version during an update changes no step of it.
    it('still gets it after an ignored_version_changed event for the app', async () => {
      service.emit('app', step('verifying'));
      service.emit('app', { event: 'ignored_version_changed', appUrn });

      const pending = collect(2);
      service.emit('app', { event: 'install_queue', active: null, queued: [] });
      const [, second] = await pending;

      expect(JSON.parse(second.data as string)).toEqual(step('verifying'));
    });

    it('stops getting it once the update was cancelled', async () => {
      service.emit('app', step('verifying'));
      service.emit('app', { event: 'update_cancelled', appUrn, appStatus: 'running' });

      const pending = collect(2);
      service.emit('app', { event: 'install_queue', active: null, queued: [] });
      const [, second] = await pending;

      expect(JSON.parse(second.data as string).event).toBe('install_queue');
    });
  });

  it('greets a second subscriber independently (a reconnecting tab gets its own hello)', async () => {
    const a = await collect(1);
    const b = await collect(1);
    expect(JSON.parse(a[0].data as string).event).toBe('hub_hello');
    expect(JSON.parse(b[0].data as string).event).toBe('hub_hello');
  });
});
