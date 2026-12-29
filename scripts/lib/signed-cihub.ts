/**
 * What Companion Intelligence signed for a release: the SHA-256 of its `cihub` programs and the digest of
 * its Hub image.
 *
 * GitHub serves the file. Whoever controls the repository, or a token that can change its releases, could
 * serve another one, and `cihub` runs as root on an appliance. So a
 * downloaded `cihub` counts only when the release's signed manifest on the download server names it
 * (docs/adr/006-signed-catalog-and-install.md, part 2). `hub-image.ts` holds the Hub image to the same.
 */
import { readSignedRelease, RELEASE_SERVERS, type ReleaseServer, type SignedRelease } from '../../packages/common/src/release/signed-release.js';

/** Compiled in by build-standalone-cli.cjs. An environment variable must not be able to change it. */
declare const CIHUB_BUILD_ENVIRONMENT: string | undefined;

const READ_TIMEOUT_MS = 30_000;

/** Nothing Companion Intelligence signed vouches for the file, so installing it by hand is no way round this. */
export class UnsignedReleaseError extends Error {
  override name = 'UnsignedReleaseError';
}

/** The download server gave no usable answer, which says nothing about the release. */
class DownloadServerError extends Error {
  override name = 'DownloadServerError';
}

/**
 * A production `cihub` takes production releases only. Any other one, a dev build or a source checkout,
 * also takes dev releases, which are GitHub releases of the same repository.
 */
export function trustedReleaseServers(
  environment: string | undefined = typeof CIHUB_BUILD_ENVIRONMENT === 'string' ? CIHUB_BUILD_ENVIRONMENT : undefined,
): ReleaseServer[] {
  return environment === 'production' ? [RELEASE_SERVERS.production] : [RELEASE_SERVERS.production, RELEASE_SERVERS.dev];
}

async function readFile(url: string): Promise<Uint8Array | null> {
  let response: Response;
  try {
    response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(READ_TIMEOUT_MS) });
  } catch (error) {
    throw new DownloadServerError(`could not reach ${new URL(url).host}: ${error instanceof Error ? error.message : String(error)}`, {
      cause: error,
    });
  }
  if (response.status === 404) return null;
  if (!response.ok) throw new DownloadServerError(`${url} answered HTTP ${response.status}`);
  return new Uint8Array(await response.arrayBuffer());
}

type ReleaseSource = { servers?: ReleaseServer[]; read?: typeof readFile };

/** The signed manifest of release `tag`. Throws {@link UnsignedReleaseError} when no trusted server has one that can be believed. */
export async function signedRelease(tag: string, { servers = trustedReleaseServers(), read = readFile }: ReleaseSource = {}): Promise<SignedRelease> {
  let release: SignedRelease | null = null;
  for (const server of servers) {
    try {
      release = await readSignedRelease(tag, server, read);
    } catch (error) {
      if (error instanceof DownloadServerError) throw error;
      throw new UnsignedReleaseError(error instanceof Error ? error.message : String(error), { cause: error });
    }
    if (release) break;
  }
  if (!release) {
    throw new UnsignedReleaseError(
      `release ${tag} has no signed manifest at ${servers.map(({ base }) => base).join(' or ')}. It may still be being published`,
    );
  }
  return release;
}

/**
 * The newest production release. Which one that is comes from an unsigned file, so a hijacked server can
 * name an older release, but only one that was signed.
 */
export async function newestSignedRelease({
  server = RELEASE_SERVERS.production,
  read = readFile,
}: {
  server?: ReleaseServer;
  read?: typeof readFile;
} = {}): Promise<SignedRelease> {
  const url = `${server.base}/latest.json`;
  const latest = await read(url);
  let version: unknown;
  try {
    version = latest && JSON.parse(Buffer.from(latest).toString('utf8')).version;
  } catch {
    // Not JSON: a proxy's or a login page. Reported below like a file that names nothing.
  }
  if (typeof version !== 'string' || !/^v?\d+\.\d+\.\d+$/.test(version)) throw new DownloadServerError(`${url} names no release`);
  return signedRelease(version, { servers: [server], read });
}

/** The release that `version` names: `latest`, or one release, `v` or not. */
export const findSignedRelease = (version: string): Promise<SignedRelease> => (version === 'latest' ? newestSignedRelease() : signedRelease(version));

/** Throws {@link UnsignedReleaseError} when the signed manifest does not name `assetName`: nothing vouches for the file then. */
export function signedCihubSha256(release: SignedRelease, assetName: string): string {
  const sha256 = release.cihub.get(assetName);
  if (!sha256) {
    throw new UnsignedReleaseError(
      `the signed manifest of release ${release.version} does not name ${assetName}: that release is from before cihub was signed, or was made without it`,
    );
  }
  return sha256;
}
