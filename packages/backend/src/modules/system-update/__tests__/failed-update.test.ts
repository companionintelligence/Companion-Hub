import fs from 'node:fs';
import { vol } from 'memfs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FAILED_UPDATE_PATH, type FailedUpdate, readFailedUpdate, writeFailedUpdate } from '../failed-update';

const LEFT_BY_THE_UPDATER: FailedUpdate = { version: '0.2.71', reason: 'The new version kept restarting.', tried: true };
const NO_DOWNLOAD: FailedUpdate = { version: '0.2.72', reason: 'The new version could not be downloaded.', tried: false };

describe('the record of an update that did not work', () => {
  beforeEach(() => {
    // The updater container runs as root. The Hub does not, and neither does this test.
    fs.writeFileSync(FAILED_UPDATE_PATH, JSON.stringify(LEFT_BY_THE_UPDATER));
    vol.chmodSync(FAILED_UPDATE_PATH, 0o644);
    vol.chownSync(FAILED_UPDATE_PATH, 0, 0);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  // Written into that file, the new one was refused, and Settings went on showing how the update before had ended.
  it('makes way for the next one, also when the updater left it', () => {
    writeFailedUpdate(NO_DOWNLOAD);

    expect(readFailedUpdate('0.2.70')).toEqual(NO_DOWNLOAD);
  });

  it('stays when the next one does not fit on the disk', () => {
    vi.spyOn(fs, 'writeFileSync').mockImplementation(() => {
      throw new Error('ENOSPC: no space left on device, write');
    });

    expect(() => writeFailedUpdate(NO_DOWNLOAD)).toThrow('ENOSPC');

    expect(readFailedUpdate('0.2.70')).toEqual(LEFT_BY_THE_UPDATER);
  });
});
