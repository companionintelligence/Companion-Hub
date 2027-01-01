import { createWriteStream, statSync } from 'node:fs';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { setTimeout as sleep } from 'node:timers/promises';

export type RecoveryHost = { base: string; key?: string };
type AppState = { app: { status: string }; operation?: { command: string } | null };
type Backup = { id: string; size: number };
const LIMIT = 30 * 60_000;

// Use the same app lifecycle and grant checks as the dashboard. Never accept a remote
// URL, redirect a credential, or include the server's response body in an error.
export async function freshBackup(
  appUrn: string,
  host: RecoveryHost,
  scratch: string,
  pause: (ms: number) => Promise<void> = sleep,
): Promise<string> {
  if (!host.key || !/^http:\/\/127\.0\.0\.1:\d{1,5}$/.test(host.base)) throw new Error('A local Hub and its host credential are required.');
  const request = async (path: string, method = 'GET', timeout = 30_000) => {
    const result = await fetch(host.base + path, {
      method,
      redirect: 'error',
      // A previous connection can go stale while the CLI is blocking on restic.
      headers: { Connection: 'close', Authorization: `Bearer ${host.key}` },
      signal: AbortSignal.timeout(timeout),
    }).catch(() => {
      throw new Error('Hub did not respond. Check the app status before retrying.');
    });
    if (!result.ok) throw new Error(`Hub refused the request (HTTP ${result.status}).`);
    return result;
  };
  const json = async <T>(path: string, method?: string): Promise<T> => {
    const res = await request(path, method);
    return res.json().catch(() => {
      throw new Error('Invalid response from Hub.');
    }) as Promise<T>;
  };

  const urn = encodeURIComponent(appUrn);
  const backups = `/api/backups/${urn}`;
  const state = () => json<AppState>(`/api/apps/${urn}`);
  const list = async () => (await json<{ data: Backup[] }>(`${backups}?page=1&pageSize=10`)).data;
  const before = await state();
  if (before.operation || !['running', 'stopped'].includes(before.app.status)) throw new Error('Wait until the app is idle.');
  const prior = new Set((await list()).map((item) => item.id));
  const started = Date.now();
  const accepted = await json<{ requestId: string }>(`${backups}/backup`, 'POST');
  if (!accepted.requestId) throw new Error('Hub did not accept the backup.');

  // This API acknowledges the queue request, not its completion. The app can
  // already have a new file while Hub is still writing or resuming it.
  // Current Hubs register the operation before acknowledging it. Allow a
  // briefly stale idle view, but stop waiting as soon as an observed job ends.
  let idleRetries = 5;
  while (Date.now() - started < LIMIT) {
    const { app, operation } = await state();
    if (operation && !['backup', 'start'].includes(operation.command)) throw new Error('Another operation interrupted the backup.');
    if (!operation && app.status === before.app.status) {
      const added = (await list()).filter((item) => !prior.has(item.id));
      if (added.length === 0 && idleRetries > 0) {
        idleRetries--;
        await pause(2_000);
        continue;
      }
      const item = added[0];
      const prefix = `${appUrn}-`;
      const timestamp = item?.id.slice(prefix.length).match(/^(\d+)\.tar\.gz$/)?.[1];
      if (
        added.length !== 1 ||
        !item ||
        !item.id.startsWith(prefix) ||
        !timestamp ||
        Number(timestamp) < started ||
        Number(timestamp) > Date.now() ||
        !Number.isSafeInteger(item.size) ||
        item.size <= 0
      )
        throw new Error('Could not identify one fresh Hub backup. Check the app and its backup list.');

      const response = await request(`${backups}/${encodeURIComponent(item.id)}/download`, 'GET', LIMIT);
      if (!response.body) throw new Error('Empty backup download.');
      const file = join(scratch, 'backup.tar.gz');
      await pipeline(response.body, createWriteStream(file, { flags: 'wx', mode: 0o600 }));
      if (statSync(file).size !== item.size) throw new Error('Incomplete backup download.');
      return file;
    }
    idleRetries = 0;
    await pause(2_000);
  }
  throw new Error('Backup timed out or the app did not resume. Check the app before retrying.');
}
