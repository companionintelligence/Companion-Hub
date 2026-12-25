import fs from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type PerformUpdateResult, SystemUpdateService, type UpdateCheckResult, type UpdateOptions } from '../system-update.service';

const TIMES_PATH = '/data/state/hub-update-check.json';
const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const START = Date.parse('2026-12-01T18:00:00.000Z');

const RELEASED: UpdateCheckResult = {
  current: '0.2.70',
  latest: '0.2.71',
  releases: [],
  updateAvailable: true,
  latestLookupError: null,
  build: null,
  updateBlockedReason: null,
  autoUpdateBlockedReason: null,
  desktopAppUpdatesHub: false,
  failedUpdate: null,
};
const UP_TO_DATE: UpdateCheckResult = { ...RELEASED, latest: '0.2.70', updateAvailable: false };

/** When the daily check runs and when it installs. What it finds and how the Hub is replaced is in system-update.service.test.ts. */
describe('the daily check', () => {
  const logger = { info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const hubUse = { appOperationUnderWay: vi.fn(() => false), inUse: vi.fn(() => false) };
  /** The time of day at every check, and at every update that went ahead. */
  let checks: number[];
  let installs: number[];
  let found: UpdateCheckResult;
  let running: SystemUpdateService[];

  /** A Hub that starts now. */
  function startHub({ __prod__ = true } = {}): SystemUpdateService {
    const hub = new SystemUpdateService(logger as never, { getConfig: () => ({ __prod__ }) } as never, {} as never, undefined, hubUse);
    vi.spyOn(hub, 'checkForUpdates').mockImplementation(async () => {
      checks.push(Date.now());
      return found;
    });
    vi.spyOn(hub, 'performUpdate').mockImplementation(async (_version?: string, { mayRestart }: UpdateOptions = {}): Promise<PerformUpdateResult> => {
      if (mayRestart && !mayRestart()) return { success: true, message: '', stack: 'skipped', host: 'skipped' };
      installs.push(Date.now());
      return { success: true, message: '', stack: 'updating', host: 'skipped' };
    });
    hub.onApplicationBootstrap();
    running.push(hub);
    return hub;
  }

  const wait = (ms: number) => vi.advanceTimersByTimeAsync(ms);
  /** The computer sleeps, or is off: the time of day goes on, and no timer does. */
  const sleep = (ms: number) => vi.setSystemTime(Date.now() + ms);
  const remember = (times: { lastCheckAt?: number; waitingSince?: number }) =>
    fs.writeFileSync(
      TIMES_PATH,
      JSON.stringify({
        lastCheckAt: times.lastCheckAt === undefined ? null : new Date(times.lastCheckAt).toISOString(),
        waitingSince: times.waitingSince === undefined ? null : new Date(times.waitingSince).toISOString(),
      }),
    );
  const remembered = () => JSON.parse(fs.readFileSync(TIMES_PATH, 'utf8'));

  beforeEach(() => {
    vi.useFakeTimers({ now: START });
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    hubUse.appOperationUnderWay.mockReturnValue(false);
    hubUse.inUse.mockReturnValue(false);
    checks = [];
    installs = [];
    found = UP_TO_DATE;
    running = [];
  });

  afterEach(() => {
    for (const hub of running) hub.onApplicationShutdown();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  describe('when it looks', () => {
    // The timer used to start again with every start, so 24 hours never came.
    it('looks every day on a Hub that runs for three hours a day', async () => {
      for (let day = 0; day < 4; day++) {
        const hub = startHub();
        await wait(3 * HOUR);
        hub.onApplicationShutdown();
        sleep(21 * HOUR);
      }

      expect(checks).toHaveLength(4);
    });

    it('looks some time after the start, not right away, when a day has passed', async () => {
      remember({ lastCheckAt: START - 25 * HOUR });
      startHub();

      await wait(14 * MINUTE);
      expect(checks).toEqual([]);

      await wait(31 * MINUTE);
      expect(checks).toHaveLength(1);
      expect(Date.parse(remembered().lastCheckAt)).toBe(checks[0]);
    });

    it('spreads the first look, so that Hubs that start together do not all ask at once', async () => {
      vi.mocked(Math.random).mockReturnValueOnce(0).mockReturnValueOnce(0.25).mockReturnValueOnce(0.999);
      startHub();
      startHub();
      startHub();

      await wait(HOUR);

      const minutes = checks.map((at) => Math.round((at - START) / MINUTE));
      // The record is shared here, and each Hub read it before the others wrote it.
      expect(minutes).toEqual([15, 23, 45]);
    });

    it('waits for the rest of the day when the last look was a few hours before the start', async () => {
      remember({ lastCheckAt: START - 20 * HOUR });
      startHub();

      await wait(3.5 * HOUR);
      expect(checks).toEqual([]);

      await wait(HOUR);
      expect(checks).toHaveLength(1);
    });

    it('looks once a day on a Hub that is always on', async () => {
      startHub();

      await wait(73 * HOUR);

      expect(checks).toHaveLength(4);
    });

    it('looks after a night asleep, but not in the minute the computer wakes up', async () => {
      startHub();
      await wait(2 * HOUR);
      expect(checks).toHaveLength(1);

      sleep(23 * HOUR);
      await wait(10 * MINUTE);
      expect(checks).toHaveLength(1);

      await wait(45 * MINUTE);
      expect(checks).toHaveLength(2);
    });

    it('leaves a development Hub alone', async () => {
      startHub({ __prod__: false });

      await wait(48 * HOUR);

      expect(checks).toEqual([]);
    });
  });

  describe('with a clock that is wrong', () => {
    it.each([
      ['a year ahead at the last look', START + 365 * 24 * HOUR],
      ['at 1970 at the last look', 0],
    ])('looks once and is back to once a day when the clock was %s', async (_name, lastCheckAt) => {
      remember({ lastCheckAt });
      startHub();

      await wait(23 * HOUR);
      expect(checks).toHaveLength(1);

      await wait(3 * HOUR);
      expect(checks).toHaveLength(2);
    });

    it.each([
      ['back by a year', -365 * 24 * HOUR],
      ['ahead by a year', 365 * 24 * HOUR],
    ])('does not loop or stop when the clock is set %s while the Hub runs', async (_name, jump) => {
      startHub();
      await wait(2 * HOUR);
      expect(checks).toHaveLength(1);

      sleep(jump);
      await wait(22 * HOUR);
      expect(checks).toHaveLength(2);

      await wait(24 * HOUR);
      expect(checks).toHaveLength(3);
    });

    it('goes on looking when the clock stands still', async () => {
      startHub();
      for (let hour = 0; hour < 50; hour++) {
        await wait(HOUR);
        vi.setSystemTime(START);
      }

      expect(checks.length).toBeGreaterThanOrEqual(2);
      expect(checks.length).toBeLessThanOrEqual(4);
    });
  });

  describe('when it installs', () => {
    beforeEach(() => {
      found = RELEASED;
    });

    it('installs at once when nobody uses the Hub', async () => {
      startHub();

      await wait(HOUR);

      expect(installs).toHaveLength(1);
      // Written before the update, which can restart the Hub without a word: the next start must not try again.
      expect(remembered()).toEqual({ lastCheckAt: new Date(checks[0] ?? 0).toISOString(), waitingSince: null });
    });

    it('waits while somebody uses the Hub, and installs once they have gone', async () => {
      hubUse.inUse.mockReturnValue(true);
      startHub();

      await wait(3 * HOUR);
      expect(installs).toEqual([]);
      // It asks the registry once, not every few minutes.
      expect(checks).toHaveLength(1);
      expect(Date.parse(remembered().waitingSince)).toBe(checks[0]);

      hubUse.inUse.mockReturnValue(false);
      await wait(5 * MINUTE);
      expect(installs).toHaveLength(1);
      expect(remembered().waitingSince).toBeNull();
    });

    it('waits a day at most, also across restarts', async () => {
      hubUse.inUse.mockReturnValue(true);
      const evening = startHub();
      await wait(3 * HOUR);
      evening.onApplicationShutdown();
      sleep(21 * HOUR);

      startHub();
      await wait(14 * MINUTE);
      expect(installs).toEqual([]);

      await wait(HOUR);
      expect(installs).toHaveLength(1);
    });

    it('never installs while an app is being installed or changed, however long the update has waited', async () => {
      hubUse.appOperationUnderWay.mockReturnValue(true);
      remember({ lastCheckAt: START - 72 * HOUR, waitingSince: START - 72 * HOUR });
      startHub();

      await wait(12 * HOUR);
      expect(installs).toEqual([]);

      hubUse.appOperationUnderWay.mockReturnValue(false);
      await wait(5 * MINUTE);
      expect(installs).toHaveLength(1);
    });

    // Without a record the Hub would check after every start, and an update that fails restarts the Hub.
    it('installs nothing when it cannot write down that it looked, and does not look every few minutes either', async () => {
      vi.spyOn(fs, 'writeFileSync').mockImplementation(() => {
        throw new Error('ENOSPC: no space left on device');
      });
      startHub();

      await wait(20 * HOUR);

      expect(checks).toHaveLength(1);
      expect(installs).toEqual([]);
      expect(logger.warn).toHaveBeenCalledWith(expect.stringMatching(/^Auto-update skipped: could not write .*hub-update-check\.json/));
    });

    it('goes on after a look that failed', async () => {
      remember({ lastCheckAt: START - 2 * HOUR, waitingSince: START - 2 * HOUR });
      hubUse.appOperationUnderWay.mockImplementationOnce(() => {
        throw new Error('not ready');
      });
      startHub();

      await wait(HOUR);

      expect(installs).toHaveLength(1);
    });
  });
});
