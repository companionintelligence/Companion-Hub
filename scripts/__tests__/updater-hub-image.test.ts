/**
 * scripts/updater/update.sh and who published the Hub image. The whole script runs, with stubs for
 * docker, cihub, curl and sleep on PATH; the log they share gives the order of the calls.
 */
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const SCRIPT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../updater/update.sh');
const REPO = 'ghcr.io/companionintelligence/ci-hub';

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'updater-hub-image-'));
  for (const folder of ['bin', 'data/state', 'data/apps']) mkdirSync(path.join(dir, folder), { recursive: true });
  writeFileSync(path.join(dir, 'docker-compose.prod.yml'), 'services: {}\n');
  writeFileSync(path.join(dir, '.env'), 'RABBITMQ_PASSWORD=strong\n', { mode: 0o600 });
  stub(
    'docker',
    `case "$*" in
  inspect*) exit 1 ;;
  *"config --services") printf 'ci-hub-db\\nci-hub\\nci-hub-queue\\n' ;;
  *"config --images") printf 'postgres:14\\n%s\\nrabbitmq:4-alpine\\n' "$STUB_IMAGE" ;;
esac`,
  );
  stub('curl', 'exit 0');
  stub('sleep', 'exit 0');
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

function stub(name: string, body: string) {
  writeFileSync(path.join(dir, 'bin', name), `#!/bin/bash\necho "${name} $*" >> "$STUB_LOG"\n${body}\n`, { mode: 0o755 });
}

/** PATH holds the stubs and the system's own tools only, so a `cihub` installed here is not found. */
function run(image: string) {
  const env = { PATH: `${path.join(dir, 'bin')}:/usr/bin:/bin`, HOME: dir, STUB_LOG: path.join(dir, 'log'), STUB_IMAGE: image };
  const result = spawnSync('bash', [SCRIPT, '--skip-backup'], {
    cwd: dir,
    encoding: 'utf-8',
    env: { ...env, ROOT_FOLDER_HOST: path.join(dir, 'data') },
  });
  const log = readFileSync(path.join(dir, 'log'), 'utf-8').split('\n');
  return {
    result,
    calls: log
      .filter((line) => / (pull( ci-.*)?|up -d .*)$|^cihub/.test(line))
      .map((line) => line.replace(/ compose .*? (?=(pull|up)\b)/, ' compose ')),
  };
}

describe('update.sh', () => {
  it.each([`${REPO}:0.3.30`, `${REPO}:latest`, REPO])('has cihub download %s, never compose, and starts that one', (image) => {
    stub('cihub', 'exit 0');
    const { result, calls } = run(image);
    expect(result.status, result.stderr).toBe(0);
    expect(calls).toEqual([
      'docker compose pull ci-hub-db ci-hub-queue',
      `cihub pull-image ${image}`,
      'docker compose up -d --remove-orphans --pull missing',
    ]);
  });

  it('starts nothing when cihub refuses the image', () => {
    stub('cihub', 'exit 1');
    const { result, calls } = run(`${REPO}:0.3.30`);
    expect(result.status).toBe(1);
    expect(calls).toEqual(['docker compose pull ci-hub-db ci-hub-queue', `cihub pull-image ${REPO}:0.3.30`]);
  });

  it('pulls nothing for a release when there is no cihub to check it', () => {
    const { result, calls } = run(`${REPO}:0.3.30`);
    expect(result.status).toBe(1);
    expect(result.stdout).toContain('cihub is needed to check who published');
    expect(calls).toEqual([]);
  });

  it.each([`${REPO}:dev`, `${REPO}@sha256:${'d'.repeat(64)}`, 'ci-hub-ci-hub'])('needs no cihub for %s, which nobody signs', (image) => {
    const { result, calls } = run(image);
    expect(result.status, result.stdout).toBe(0);
    expect(calls).toEqual(['docker compose pull', 'docker compose up -d --remove-orphans --pull missing']);
  });
});
