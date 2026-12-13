import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DATA_DIR } from '@/common/constants';
import { generateSystemEnvFile } from '../env-helpers';
import { resolveHubPoolDirections } from '../hub-pool';

// The shared test setup mocks `fs`; the lines under test are the real ones in `.env.example`.
const { readFileSync } = await vi.importActual<typeof import('node:fs')>('node:fs');

const EXAMPLE_LINES = readFileSync(path.join(__dirname, '../../../../../..', '.env.example'), 'utf-8').split('\n');

/** `# NAME=value  # comment` as an operator gets it by deleting the leading `# `. */
function uncommented(name: string): string {
  const line = EXAMPLE_LINES.find((candidate) => candidate.startsWith(`# ${name}=`));
  if (!line) throw new Error(`${name} is not in .env.example`);
  return line.slice('# '.length);
}

const ON = { enabled: true, disabledBy: null };
const OFF_BY_ENV = { enabled: false, disabledBy: 'env' };
const SETTINGS_ON = { poolEnabled: true, poolOutboundEnabled: true, poolInboundEnabled: true };

// A process that did not get the variable from compose (restarted rather than recreated, or run
// without it) takes it from the data env file, which the Hub's own reader parses at boot.
describe('the Hub Pool switches in .env.example, uncommented as written', () => {
  const envBefore = { ...process.env };

  beforeEach(() => {
    process.env.ROOT_FOLDER_HOST = '/srv/hub';
    process.env.CI_CLOUD_URL = 'https://portal.example.test';
    delete process.env.HUB_POOL_USER_DISABLED;
    delete process.env.HUB_POOL_OUTBOUND_DISABLED;
    delete process.env.HUB_POOL_INBOUND_DISABLED;
  });

  afterEach(() => {
    // The boot copies what it resolved into process.env.
    for (const key of Object.keys(process.env)) {
      if (!(key in envBefore)) delete process.env[key];
    }
    Object.assign(process.env, envBefore);
  });

  it.each([
    ['HUB_POOL_USER_DISABLED', OFF_BY_ENV, OFF_BY_ENV],
    ['HUB_POOL_OUTBOUND_DISABLED', OFF_BY_ENV, ON],
    ['HUB_POOL_INBOUND_DISABLED', ON, OFF_BY_ENV],
  ])('%s switches its part of the pool off', async (name, outbound, inbound) => {
    await fs.promises.writeFile(path.join(DATA_DIR, '.env'), `${uncommented(name)}\n`);

    await generateSystemEnvFile();

    expect(resolveHubPoolDirections(SETTINGS_ON)).toEqual({ outbound, inbound });
  });
});
