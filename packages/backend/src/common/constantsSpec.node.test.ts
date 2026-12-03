// spec/apps/index.md, "At most one transition runs per app and only installed apps start"

// Runs under the backend's vitest, like every other `*.test.ts` here. Through `node:test`, vitest
// found no suite in the file and failed it.
import assert from 'node:assert/strict';
import path from 'node:path';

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

test('resolveDataDir treats empty and whitespace-only CI_HUB_DATA_DIR as unset', () => {
  assert.equal(
    resolveDataDir({ CI_HUB_DATA_DIR: '   ' }, () => true),
    '/data',
  );
  assert.equal(
    resolveDataDir({ CI_HUB_DATA_DIR: '\t\n', ROOT_FOLDER_HOST: '/tmp/host-root' }, () => false),
    '/tmp/host-root',
  );
  assert.equal(
    resolveDataDir({ CI_HUB_DATA_DIR: '', TIPI_DATA_DIR: '/legacy/tipi' }, () => true),
    '/legacy/tipi',
  );
});

test('resolveDataDir trims padded CI_HUB_DATA_DIR and resolves relative paths', () => {
  assert.equal(
    resolveDataDir({ CI_HUB_DATA_DIR: '  /tmp/ci-hub-data-test  ' }, () => false),
    '/tmp/ci-hub-data-test',
  );
  assert.equal(
    resolveDataDir({ CI_HUB_DATA_DIR: '  ./relative-hub-data  ' }, () => false),
    path.resolve('./relative-hub-data'),
  );
});
