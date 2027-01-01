import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { copyApp, readPlan, runRecoveryCommand, watchCopies } from '../lib/cli-recovery.js';
import { freshBackup } from '../lib/hub-recovery-source.js';

const appUrn = 'albums:ci-marketplace';
let root: string;
let plan: string;
let repository: string;
let passwordFile: string;
function configure(extra = {}) {
  writeFileSync(plan, JSON.stringify({ appUrn, repository, passwordFile, keep: 1, everyHours: 12, ...extra }));
}
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'cihub-recovery-test-'));
  repository = join(root, 'mounted disk');
  mkdirSync(repository);
  passwordFile = join(root, 'passphrase');
  writeFileSync(passwordFile, randomUUID(), { mode: 0o600 });
  plan = join(root, 'plan.json');
  configure();
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

describe('scheduled recovery', () => {
  it.skipIf(process.platform === 'win32')('guides the owner and shows the effective retention, interval and downtime before copying', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    await runRecoveryCommand([]);
    await runRecoveryCommand(['plan', plan]);
    const text = log.mock.calls.flat().join('\n');
    expect(text).toContain('watch');
    expect(text).toContain('12 hours');
    expect(text).toContain('keep 1');
    expect(text).toMatch(/stop/i);
    expect(text).not.toContain(readFileSync(passwordFile, 'utf8'));
  });

  it.each([{ keep: 0 }, { keep: 1.5 }, { everyHours: '12' }, { everyHours: -1 }, { appUrn: '../test' }, { password: 'inline' }])(
    'rejects unsafe or misspelled plans %o',
    (extra) => {
      configure(extra);
      expect(() => readPlan(plan)).toThrow();
    },
  );

  it.skipIf(process.platform === 'win32')('accepts the IDs shown on custom app and user store cards', () => {
    for (const id of ['album:_user', 'album:my-(beta)-store']) {
      configure({ appUrn: id });
      expect(readPlan(plan).appUrn).toBe(id);
    }
  });

  it('requires existing storage and a private key outside it', () => {
    configure({ repository: join(root, 'offline') });
    expect(() => readPlan(plan)).toThrow();
    configure({ repository: root });
    expect(() => readPlan(plan)).toThrow();
    configure();
    chmodSync(passwordFile, 0o644);
    expect(() => readPlan(plan)).toThrow();
  });

  it('does not send the host credential to a remote endpoint or follow redirects', async () => {
    const transport = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null, { status: 302 }));
    const key = randomUUID();
    await expect(freshBackup(appUrn, { base: 'http://127.0.0.1:80@example.test', key }, root)).rejects.toThrow();
    expect(transport).not.toHaveBeenCalled();
    await expect(freshBackup(appUrn, { base: 'http://127.0.0.1:5002', key }, root)).rejects.toThrow(/302/);
    expect(transport).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ redirect: 'error' }));
  });

  it('waits through a briefly idle queue view and downloads exactly the newly completed copy', async () => {
    const host = { base: 'http://127.0.0.1:5002', key: randomUUID() };
    const now = Date.now();
    vi.spyOn(Date, 'now').mockReturnValue(now);
    const ready = { app: { status: 'running' }, operation: null };
    const busy = { app: { status: 'backing_up' }, operation: { command: 'backup' } };
    const empty = { data: [] };
    const copy = { id: `${appUrn}-${now}.tar.gz`, size: 4 };
    const transport = vi.spyOn(globalThis, 'fetch');
    for (const body of [ready, empty, { requestId: randomUUID() }, ready, empty, busy, ready, { data: [copy] }]) {
      transport.mockResolvedValueOnce(Response.json(body));
    }
    transport.mockResolvedValueOnce(new Response('copy'));
    const pause = vi.fn().mockResolvedValue(undefined);
    const path = await freshBackup(appUrn, host, root, pause);
    expect(readFileSync(path, 'utf8')).toBe('copy');
    expect(pause).toHaveBeenCalledTimes(2);
    expect(transport.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(1);
  });

  it('stops waiting after ten seconds when the queue never starts', async () => {
    const host = { base: 'http://127.0.0.1:5002', key: randomUUID() };
    const ready = { app: { status: 'running' }, operation: null };
    const empty = { data: [] };
    const transport = vi.spyOn(globalThis, 'fetch');
    for (const body of [ready, empty, { requestId: randomUUID() }, ...Array(6).fill([ready, empty]).flat()]) {
      transport.mockResolvedValueOnce(Response.json(body));
    }
    const pause = vi.fn().mockResolvedValue(undefined);
    await expect(freshBackup(appUrn, host, root, pause)).rejects.toThrow(/fresh/);
    expect(pause.mock.calls.flat()).toEqual([2000, 2000, 2000, 2000, 2000]);
  });

  it('refuses stale and ambiguous results after the queue has finished', async () => {
    const host = { base: 'http://127.0.0.1:5002', key: randomUUID() };
    const old = { id: `${appUrn}-1200.tar.gz`, size: 10 };
    const status = { app: { status: 'running' }, operation: null };
    const transport = vi.spyOn(globalThis, 'fetch');
    for (const data of [[old], [old, { ...old, id: 'foreign.tar.gz' }], [old, { ...old, id: 'a' }, { ...old, id: 'b' }]]) {
      for (const body of [status, { data: [old] }, { requestId: randomUUID() }, { ...status, operation: { command: 'backup' } }, status, { data }]) {
        transport.mockResolvedValueOnce(Response.json(body));
      }
      const pause = vi.fn().mockResolvedValue(undefined);
      await expect(freshBackup(appUrn, host, root, pause)).rejects.toThrow(/fresh/);
      expect(pause).toHaveBeenCalledOnce();
    }
  });

  it('skips elapsed slots and schedules another copy after a failed attempt', async () => {
    let now = 0;
    const hour = 3600_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const attempts = vi
      .fn()
      .mockImplementationOnce(async () => {
        now += 13 * hour;
        throw new Error('offline');
      })
      .mockResolvedValue(undefined);
    const waits: number[] = [];
    await expect(
      watchCopies(12, attempts, async (ms) => {
        waits.push(ms);
        now += ms;
        if (waits.length === 2) throw new Error('stop test');
      }),
    ).rejects.toThrow('stop test');
    expect(attempts).toHaveBeenCalledTimes(2);
    expect(errors).toHaveBeenCalledOnce();
    expect(waits).toEqual([11 * hour, 12 * hour]);
  });

  it.skipIf(process.platform === 'win32' || spawnSync('restic', ['version']).status !== 0)(
    'round trips an encrypted app backup through restic, preserves a good copy on errors and prunes only after verification',
    async () => {
      const log = vi.spyOn(console, 'log').mockImplementation(() => {});
      mkdirSync(join(root, 'app'));
      mkdirSync(join(root, 'app-data'));
      writeFileSync(join(root, 'app-data', 'photo'), randomUUID());
      const tar = spawnSync('tar', ['-czf', '-', './app', './app-data'], { cwd: root });
      expect(tar.status).toBe(0);
      const archive = tar.stdout;
      const key = randomUUID();
      let payload = archive;
      let id = '';
      let busy = false;
      let operations = 0;
      const server = createServer((req, res) => {
        if (req.headers.authorization !== `Bearer ${key}`) return res.writeHead(403).end();
        const route = decodeURIComponent(req.url ?? '').split('?')[0];
        if (route === `/api/apps/${appUrn}`) {
          res.end(JSON.stringify({ app: { status: 'running' }, operation: busy ? { command: 'backup' } : null }));
          busy = false;
        } else if (route === `/api/backups/${appUrn}/backup` && req.method === 'POST') {
          id = `${appUrn}-${Date.now()}.tar.gz`;
          operations++;
          busy = true;
          res.end(JSON.stringify({ requestId: randomUUID() }));
        } else if (route === `/api/backups/${appUrn}`) {
          res.end(JSON.stringify({ data: id ? [{ id, size: payload.length }] : [] }));
        } else if (route === `/api/backups/${appUrn}/${id}/download` && !busy) {
          res.end(payload);
        } else res.writeHead(404).end();
      });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      try {
        const address = server.address();
        if (!address || typeof address === 'string') throw new Error('Missing local port');
        const host = { base: `http://127.0.0.1:${address.port}`, key };
        const settings = readPlan(plan);
        await runRecoveryCommand(['init', plan]);
        await expect(runRecoveryCommand(['init', plan])).rejects.toThrow();
        await expect(runRecoveryCommand(['check', plan])).rejects.toThrow(/No verified/);
        await runRecoveryCommand(['run', plan], () => host);
        const first = log.mock.calls
          .flat()
          .find((line) => String(line).startsWith('Verified '))
          ?.split(' ')
          .at(-1);
        expect(first).toMatch(/^[0-9a-f]{64}$/);
        if (!first) throw new Error('Missing first snapshot ID');
        payload = Buffer.from('truncated archive');
        await expect(copyApp(settings, host)).rejects.toThrow(/archive/);
        payload = spawnSync('tar', ['-czf', '-', './app'], { cwd: root }).stdout;
        await expect(copyApp(settings, host)).rejects.toThrow(/archive/);
        const target = join(root, 'restore.tar.gz');
        await runRecoveryCommand(['restore', plan, first, target]);
        expect(readFileSync(target)).toEqual(archive);
        expect(statSync(target).mode & 0o777).toBe(0o600);
        await expect(runRecoveryCommand(['restore', plan, first, target])).rejects.toThrow();
        expect(readFileSync(target)).toEqual(archive);
        payload = archive;
        const second = await copyApp(settings, host);
        expect(second).not.toBe(first);
        await runRecoveryCommand(['check', plan]);
        await runRecoveryCommand(['list', plan]);
        const another = join(root, 'another.tar.gz');
        await expect(runRecoveryCommand(['restore', plan, first, another])).rejects.toThrow();
        configure({ appUrn: 'other:ci-marketplace' });
        await expect(runRecoveryCommand(['restore', plan, second, another])).rejects.toThrow();
        expect(existsSync(another)).toBe(false);
        configure();
        await expect(runRecoveryCommand(['restore', plan, second, join(repository, 'unsafe.tar.gz')])).rejects.toThrow(/outside/);
        // Damage only packs in this test's dedicated repository. A failed restore
        // must not leave a partially decrypted archive at the requested path.
        const data = join(repository, 'data');
        for (const dir of readdirSync(data)) {
          for (const pack of readdirSync(join(data, dir))) {
            const path = join(data, dir, pack);
            chmodSync(path, 0o600);
            writeFileSync(path, 'damaged');
          }
        }
        await expect(runRecoveryCommand(['check', plan])).rejects.toThrow();
        await expect(runRecoveryCommand(['restore', plan, second, another])).rejects.toThrow();
        expect(existsSync(another)).toBe(false);
        writeFileSync(passwordFile, randomUUID());
        await expect(copyApp(settings, host)).rejects.toThrow();
        expect(operations).toBe(4);
        expect(log.mock.calls.flat().join('\n')).not.toContain(key);
      } finally {
        server.close();
        server.closeAllConnections();
      }
    },
    180_000,
  );
});
