import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync,
  createReadStream,
  linkSync,
  lstatSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  unlinkSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, sep } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { freshBackup, type RecoveryHost } from './hub-recovery-source.js';

const HELP = `Encrypted app recovery on macOS and Linux
Install restic and tar. Mount your storage and create a dedicated empty directory.
Save a strong passphrase in an owner-only file (chmod 600) elsewhere. Keep a separate offline copy.
Save a JSON plan with the app ID shown in Backups. For example
{"appUrn":"albums:ci-marketplace","repository":"/mnt/backup/albums","passwordFile":"/home/me/.albums-key","everyHours":24,"keep":7}

cihub recovery plan plan.json    Review the schedule and retention
cihub recovery init plan.json    Initialize the empty repository once
cihub recovery run plan.json     Make and verify one fresh copy
cihub recovery watch plan.json   Run now and repeat while this process stays up
cihub recovery list plan.json    Show verified copies and their full IDs
cihub recovery check plan.json   Read and check all stored data
cihub recovery restore plan.json <full-id> /private/new.tar.gz

Hub briefly stops a running app. Its normal local backups remain unencrypted.
Only Hub app backups are covered. Back up external mounts and the Hub itself separately.`;

type Plan = { appUrn: string; repository: string; passwordFile: string; everyHours: number; keep: number };
type Snapshot = { id: string; tags?: string[]; time: string };
const FORMAT = 'cihub-recovery-v1';
const HEX = /^[0-9a-f]{64}$/;
const inside = (dir: string, file: string) => dir === sep || file === dir || file.startsWith(dir + sep);

// Match the first colon and segment rules of castAppUrn, including _user
// and custom store slugs. Restic splits comma-delimited tags.
function validUrn(urn: string) {
  const separator = urn.indexOf(':');
  const segment = /^[^.\-\s/\\\p{Cc}][^\s/\\\p{Cc}]*$/u;
  return separator > 0 && segment.test(urn.slice(0, separator)) && segment.test(urn.slice(separator + 1));
}
const appTag = (plan: Plan) => `app=${encodeURIComponent(plan.appUrn)}`;

export function readPlan(file: string): Plan {
  let plan: Plan;
  try {
    plan = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    throw new Error('Cannot read the recovery plan. Run cihub recovery for an example.');
  }
  if (
    !plan ||
    Object.keys(plan).sort().join() !== 'appUrn,everyHours,keep,passwordFile,repository' ||
    typeof plan.appUrn !== 'string' ||
    !validUrn(plan.appUrn) ||
    !Number.isInteger(plan.keep) ||
    plan.keep < 1 ||
    plan.keep > 365 ||
    !Number.isInteger(plan.everyHours) ||
    plan.everyHours < 1 ||
    plan.everyHours > 168 ||
    typeof plan.repository !== 'string' ||
    !isAbsolute(plan.repository) ||
    typeof plan.passwordFile !== 'string' ||
    !isAbsolute(plan.passwordFile)
  )
    throw new Error('Invalid plan. Use absolute paths, keep 1–365 copies and schedule every 1–168 hours.');
  if (process.platform === 'win32') throw new Error('Use a Linux or macOS host with private file permissions.');
  if (!lstatSync(plan.repository).isDirectory()) throw new Error('Mount the dedicated repository directory first.');
  const key = lstatSync(plan.passwordFile);
  const repository = realpathSync(plan.repository);
  const passwordFile = realpathSync(plan.passwordFile);
  if (
    !key.isFile() ||
    key.uid !== process.getuid?.() ||
    (key.mode & 0o077) !== 0 ||
    !key.size ||
    inside(repository, passwordFile) ||
    inside(repository, realpathSync(tmpdir()))
  )
    throw new Error('Keep the owner-only password file and temporary storage outside the repository.');
  return { ...plan, repository, passwordFile };
}

// Only pass the password file path. Ambient restic flags, credentials and shell
// settings must never redirect a copy or make it readable by another account.
function restic(plan: Plan, args: string[], io?: { input?: number; output?: number }) {
  const child = spawnSync('restic', ['--no-cache', '--repo', plan.repository, '--password-file', plan.passwordFile, ...args], {
    env: { PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: tmpdir(), GOMAXPROCS: '2' },
    stdio: [io?.input ?? 'ignore', io?.output ?? 'pipe', 'ignore'],
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
  });
  if (child.error || child.status !== 0) throw new Error('Restic failed. Check the installation, drive, passphrase, space and repository integrity.');
  return child.stdout;
}

function verified(plan: Plan) {
  const rows = JSON.parse(restic(plan, ['snapshots', '--json'])) as Snapshot[];
  const belongs = (s: Snapshot) => s.tags?.includes(FORMAT) && s.tags.includes(appTag(plan)) && HEX.test(s.id);
  if (!rows.every(belongs)) throw new Error('This repository contains other backups. Use one dedicated directory per app.');
  const complete = rows.filter((s) => s.tags?.includes('verified'));
  if (complete.some((s) => !Number.isFinite(Date.parse(s.time)) || !s.tags?.some((tag) => /^sha256=[0-9a-f]{64}$/.test(tag))))
    throw new Error('Invalid recovery metadata. Check the repository before pruning.');
  return complete.sort((a, b) => Date.parse(b.time) - Date.parse(a.time));
}

// Some mounted filesystems ignore Unix permissions. Refuse them before
// decrypting an archive or downloading one into a public temporary folder.
function privateScratch(parent: string) {
  const path = mkdtempSync(join(parent, '.cihub-recovery-'));
  const info = lstatSync(path);
  if (!info.isDirectory() || info.uid !== process.getuid?.() || (info.mode & 0o077) !== 0) {
    rmSync(path, { recursive: true, force: true });
    throw new Error('Use a private filesystem that enforces owner-only permissions.');
  }
  return path;
}

async function digest(file: string) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

// Both Hub archive writers put these two directories at the root. A healthy
// restic pack containing a partial download or a different tar is not a backup.
function checkArchive(file: string) {
  if (spawnSync('tar', ['-tzf', file, './app', './app-data'], { stdio: 'ignore', env: { PATH: process.env.PATH } }).status !== 0)
    throw new Error('Invalid Hub archive. Check the download and tar installation.');
}

async function recover(plan: Plan, id: string, sha: string, file: string) {
  if (!HEX.test(id) || !HEX.test(sha)) throw new Error('Invalid recovery ID or checksum.');
  const output = openSync(file, 'wx', 0o600);
  try {
    restic(plan, ['dump', id, '/backup.tar.gz'], { output });
  } finally {
    closeSync(output);
  }
  if ((await digest(file)) !== sha) throw new Error('Archive checksum failed. Previous copies are retained.');
  checkArchive(file);
}

async function restore(plan: Plan, id: string, target: string) {
  const snapshot = verified(plan).find((s) => s.id === id);
  const sha = snapshot?.tags?.find((tag) => tag.startsWith('sha256='))?.slice(7);
  if (!sha) throw new Error('Select a full verified snapshot ID from cihub recovery list.');
  const parent = realpathSync(dirname(target));
  if (inside(plan.repository, parent) || !target.endsWith('.tar.gz')) throw new Error('Choose a new .tar.gz file outside the repository.');
  const scratch = privateScratch(parent);
  try {
    const archive = join(scratch, 'verified.tar.gz');
    await recover(plan, id, sha, archive);
    // Publish only the checked file. A hard link will never replace an existing
    // archive or follow a symlink at the destination.
    const info = lstatSync(archive);
    if (info.mode & 0o077) throw new Error('The restored archive must be owner-only.');
    linkSync(archive, join(parent, basename(target)));
    console.log(`Verified ${plan.appUrn}. This private archive contains secrets.`);
    console.log(
      info.size > 1024 ** 3
        ? 'Above 1 GiB, copy it to the replacement Hub’s backups/<store-id>/<app-name>/ folder and choose Restore.'
        : 'Use Backups > Upload and Restore on the replacement Hub.',
    );
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

export async function copyApp(plan: Plan, host: RecoveryHost) {
  if (spawnSync('tar', ['--version'], { stdio: 'ignore', env: { PATH: process.env.PATH } }).status !== 0)
    throw new Error('Install tar on the Hub host first.');
  verified(plan); // Check storage and passphrase before asking Hub to stop an app.
  const scratch = privateScratch(tmpdir());
  try {
    const source = await freshBackup(plan.appUrn, host, scratch);
    checkArchive(source);
    const sha = await digest(source);
    const job = `job=${randomUUID()}`;
    const input = openSync(source, 'r');
    let summary: { message_type: string; snapshot_id: string };
    try {
      const result = restic(
        plan,
        [
          'backup',
          '--json',
          '--stdin',
          '--stdin-filename',
          'backup.tar.gz',
          '--tag',
          FORMAT,
          '--tag',
          appTag(plan),
          '--tag',
          job,
          '--tag',
          `sha256=${sha}`,
        ],
        { input },
      );
      summary = JSON.parse(result.trim().split('\n').at(-1) ?? '');
    } finally {
      closeSync(input);
    }
    if (summary.message_type !== 'summary' || !HEX.test(summary.snapshot_id)) throw new Error('Restic returned no snapshot ID.');
    unlinkSync(source);
    await recover(plan, summary.snapshot_id, sha, source);
    // Retagging changes the snapshot ID. A failed or interrupted copy must never
    // count toward retention or displace a previously verified snapshot.
    restic(plan, ['tag', '--add', 'verified', summary.snapshot_id]);
    const snapshots = verified(plan);
    const latest = snapshots[0];
    if (!latest?.tags?.includes(job)) throw new Error('A different snapshot is newest. Check the clock and concurrent jobs before pruning.');
    const expired = snapshots.slice(plan.keep);
    if (expired.length) restic(plan, ['forget', '--prune', ...expired.map((s) => s.id)]);
    console.log(`Verified ${latest.time}  ${latest.id}`);
    return latest.id;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

export async function watchCopies(everyHours: number, copy: () => Promise<void>, wait: (ms: number) => Promise<void> = sleep) {
  const interval = everyHours * 3600_000;
  while (true) {
    const start = Date.now();
    try {
      await copy();
    } catch {
      console.error(
        'Copy failed. Check storage, permissions, the app and the last verified copy. Retrying at the next scheduled time. Restart after editing the plan.',
      );
    }
    // Never overlap backups or stop the app twice to catch up after a slow job.
    const next = start + (Math.floor((Date.now() - start) / interval) + 1) * interval;
    console.log(`Next copy at ${new Date(next).toISOString()}. Leave this process running.`);
    await wait(next - Date.now());
  }
}

export async function runRecoveryCommand(args: string[], localHost?: () => RecoveryHost) {
  const [action, file, id, output] = args;
  if (!action || action === '--help') return console.log(HELP);
  if (!file || args.length !== (action === 'restore' ? 4 : 2)) throw new Error(HELP);
  const plan = readPlan(file);
  console.log(`${plan.appUrn} every ${plan.everyHours} hours, keep ${plan.keep} verified copies on ${plan.repository}.`);
  switch (action) {
    case 'plan':
      return console.log('A running app stops briefly. Local backups remain unencrypted. External mounts need separate backups.');
    case 'init':
      if (readdirSync(plan.repository).length > 0) throw new Error('Choose an empty directory for this app.');
      restic(plan, ['init']);
      return console.log('Encrypted repository ready. Keep a separate offline copy of your passphrase.');
    case 'list': {
      const rows = verified(plan);
      if (!rows.length) console.log('No verified copies.');
      for (const row of rows) console.log(`${row.time}  ${row.id}`);
      return;
    }
    case 'check':
      if (!verified(plan).length) throw new Error('No verified copies yet. Run a backup first.');
      restic(plan, ['check', '--read-data']);
      return console.log('All repository data passed the integrity check.');
    case 'restore':
      if (!id || !output) throw new Error(HELP);
      return restore(plan, id, output);
    case 'watch':
    case 'run': {
      if (!localHost) throw new Error('Local Hub access is required for backups.');
      console.log('A running app stops briefly for each backup. Local Hub backups remain unencrypted.');
      const copy = async () => {
        const current = readPlan(file);
        if (
          current.appUrn !== plan.appUrn ||
          current.repository !== plan.repository ||
          current.passwordFile !== plan.passwordFile ||
          current.keep !== plan.keep ||
          current.everyHours !== plan.everyHours
        )
          throw new Error('Restart the schedule after editing the plan.');
        await copyApp(plan, localHost());
      };
      return action === 'run' ? copy() : watchCopies(plan.everyHours, copy);
    }
    default:
      throw new Error(HELP);
  }
}
