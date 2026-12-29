/**
 * What the signature check keeps on disk, below a store's folder (`repos/<store>/`):
 *
 * - `signed-list.json`: the newest signed list this Hub has accepted. Portal cannot take it back to an older one.
 * - `signed/<app>/`: the files of an app's last download that passed the check, and nothing else.
 *
 * Installs copy from `signed/<app>/`, never from `apps/<app>/`. The catalog sync writes there every 15
 * minutes with whatever Portal lists, and nothing checks that.
 */
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { type ListedVersion, openSignedList, type SignedList, type SignedStore } from './signed-catalog';

/** Written beside an app's signed files and copied with them, so an installed app says how it was checked. */
export const SIGNATURE_RECORD_FILE = 'catalog-signature.json';

const signatureRecordSchema = z.object({
  environment: z.string(),
  version: z.string(),
  counter: z.number(),
  /** The date of the list that the files were checked against. */
  list_issued_at: z.string(),
});

export type SignatureRecord = z.output<typeof signatureRecordSchema>;

const signedListPath = (repoPath: string) => path.join(repoPath, 'signed-list.json');

export const signedBundlePath = (repoPath: string, slug: string) => fileWithin(path.join(repoPath, 'signed'), slug);

/** The newest list accepted from `store`, or null. Opened again, so a list signed by a key since removed no longer counts. */
export async function readAcceptedList(repoPath: string, store: SignedStore): Promise<SignedList | null> {
  try {
    return openSignedList(JSON.parse(await fs.promises.readFile(signedListPath(repoPath), 'utf-8')), store);
  } catch {
    return null;
  }
}

export async function saveAcceptedList(repoPath: string, envelope: unknown): Promise<void> {
  const tmpPath = `${signedListPath(repoPath)}.${randomUUID()}.tmp`;
  try {
    // An install can come before the first catalog sync, which makes the folder.
    await fs.promises.mkdir(repoPath, { recursive: true });
    await fs.promises.writeFile(tmpPath, JSON.stringify(envelope));
    await fs.promises.rename(tmpPath, signedListPath(repoPath));
  } catch (error) {
    await fs.promises.rm(tmpPath, { force: true }).catch(() => undefined);
    throw error;
  }
}

/** The record in `dir`, an installed app's folder or a signed bundle's. Null when nothing there was checked. */
export async function readSignatureRecord(dir: string): Promise<SignatureRecord | null> {
  try {
    return signatureRecordSchema.parse(JSON.parse(await fs.promises.readFile(path.join(dir, SIGNATURE_RECORD_FILE), 'utf-8')));
  } catch {
    return null;
  }
}

/** Replace the signed files of `slug`. They are written beside the old ones and swapped in whole. */
export async function writeSignedBundle(
  repoPath: string,
  slug: string,
  bundle: { files: Map<string, Buffer>; version: ListedVersion; list: SignedList },
): Promise<void> {
  const target = signedBundlePath(repoPath, slug);
  const tmpPath = `${target}.${randomUUID()}.tmp`;
  try {
    for (const [name, content] of bundle.files) {
      const filePath = fileWithin(tmpPath, name);
      await fs.promises.mkdir(path.dirname(filePath), { recursive: true });
      await fs.promises.writeFile(filePath, content);
    }
    const record: SignatureRecord = {
      environment: bundle.list.environment,
      version: bundle.version.version,
      counter: bundle.version.counter,
      list_issued_at: bundle.list.issued_at,
    };
    await fs.promises.writeFile(path.join(tmpPath, SIGNATURE_RECORD_FILE), JSON.stringify(record, null, 2));
    await removeSignedBundle(repoPath, slug);
    await fs.promises.rename(tmpPath, target);
  } catch (error) {
    await fs.promises.rm(tmpPath, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
}

export async function removeSignedBundle(repoPath: string, slug: string): Promise<void> {
  await fs.promises.rm(signedBundlePath(repoPath, slug), { recursive: true, force: true });
}

/** The path of `name` below `dir`. Throws for a name that leaves it, such as `../other-app/config.json`. */
export function fileWithin(dir: string, name: string): string {
  const filePath = path.resolve(dir, name);
  if (!filePath.startsWith(path.resolve(dir) + path.sep)) {
    throw new Error(`Refused a file name outside the app's folder: ${JSON.stringify(name)}`);
  }
  return filePath;
}
