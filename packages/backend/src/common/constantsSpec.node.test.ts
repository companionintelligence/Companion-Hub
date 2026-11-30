// spec/apps/index.md, "At most one transition runs per app and only installed apps start"

import assert from 'node:assert/strict';
import test from 'node:test';
import { resolveDataDir } from './constants.ts';

test('resolveDataDir prefers explicit CI_HUB_DATA_DIR outside container', () => {
  const dir = resolveDataDir({ CI_HUB_DATA_DIR: '/tmp/ci-hub-data-test' }, () => false);
  assert.equal(dir, '/tmp/ci-hub-data-test');
});

test('resolveDataDir uses /data inside container when CI_HUB_DATA_DIR is unset', () => {
  const dir = resolveDataDir({ ROOT_FOLDER_HOST: '/tmp/other' }, () => true);
  assert.equal(dir, '/data');
});
