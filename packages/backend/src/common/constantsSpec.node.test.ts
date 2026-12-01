// spec/apps/index.md, "At most one transition runs per app and only installed apps start"

// Runs under the backend's vitest, like every other `*.test.ts` here. Through `node:test`, vitest
// found no suite in the file and failed it.
import assert from 'node:assert/strict';

import { test } from 'vitest';

import { resolveDataDir } from './constants.ts';

test('resolveDataDir prefers explicit CI_HUB_DATA_DIR outside container', () => {
  const dir = resolveDataDir({ CI_HUB_DATA_DIR: '/tmp/ci-hub-data-test' }, () => false);
  assert.equal(dir, '/tmp/ci-hub-data-test');
});

test('resolveDataDir uses /data inside container when CI_HUB_DATA_DIR is unset', () => {
  const dir = resolveDataDir({ ROOT_FOLDER_HOST: '/tmp/other' }, () => true);
  assert.equal(dir, '/data');
});
