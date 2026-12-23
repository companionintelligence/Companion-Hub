/**
 * Where the `cihub` binary a fleet install puts on a node comes from.
 *
 * The operator's machine fetches the release asset (or takes a file already on disk) and the SSH
 * session the install holds carries the bytes down. That is what this module does; nothing here runs
 * on a node. The first version of the installer had each node `curl` `api.github.com/…/releases/latest`
 * itself. While the repository was private that answered 404, so it failed on every node of a
 * fifteen-node fleet on 2026-09-18 before anything else could run. The repository has been public
 * since 2026-09-30, so no token is needed any more; one in the operator's environment is still sent,
 * and it never reaches a node.
 */
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

/**
 * The repository's current name. The API answers the old one (CI-Hub) with a redirect, and GitHub
 * counts that as a request of its own.
 */
export const CIHUB_RELEASES_REPO = 'companionintelligence/Companion-Hub';

/** Where a person downloads a release asset by hand. */
export const CIHUB_RELEASES_PAGE = `https://github.com/${CIHUB_RELEASES_REPO}/releases`;

/** Env vars an operator machine may already carry a GitHub token in — `gh` and Actions both set one. */
export const GITHUB_TOKEN_ENV_VARS = ['GH_TOKEN', 'GITHUB_TOKEN'] as const;

export type CihubBinarySource =
  /**
   * A file the operator named. Streamed as-is; its version is read by running it when that is
   * possible, else taken from `--cihub-version` when one was given, else unknown.
   */
  | { kind: 'local'; path: string; version?: string }
  /**
   * Fetched from the GitHub release on the operator machine, once per architecture, with the token
   * from its environment when there is one. `version` is a tag once `pinCihubReleaseSource` has run;
   * `resolvedFrom` then keeps what the flag said (`latest`) for the run's own summary line.
   */
  | { kind: 'release'; token?: string; version: string; resolvedFrom?: string }
  /** Nothing to install from. `why` and `fix` are what the node's line will say. */
  | { kind: 'unavailable'; why: string; fix: string[] };

/**
 * The release asset for a *host* running this CLI, across all three platforms.
 *
 * `assetNameForArch` answers the fleet-install question — "which Linux asset does this NODE take" —
 * and only ever needs Linux, because a fleet node is one. `cihub self-update` asks about the machine
 * it is running on, which is as often a macOS laptop as an appliance. Same naming the release
 * workflow publishes: `cihub-<os>-<arch>`, `.exe` on Windows.
 */
export function assetNameForPlatform(platform: NodeJS.Platform, arch: string): string | undefined {
  const os = platform === 'linux' ? 'linux' : platform === 'darwin' ? 'macos' : platform === 'win32' ? 'windows' : undefined;
  if (!os) return undefined;
  const cpu = arch === 'x64' || arch === 'x86_64' || arch === 'amd64' ? 'x64' : arch === 'arm64' || arch === 'aarch64' ? 'arm64' : undefined;
  if (!cpu) return undefined;
  return `cihub-${os}-${cpu}${os === 'windows' ? '.exe' : ''}`;
}

/**
 * Is this actually an executable for the platform the asset name claims?
 *
 * The check exists because the failure it catches is the one this download had for its whole life:
 * while the repository was private, an API error was served as an HTML page with a 200, written to
 * disk under the asset's name and installed. Per-platform rather than ELF-only so the macOS and
 * Windows assets `cihub self-update` fetches are held to the same bar — `<html>` is not a Mach-O either.
 */
export function assetFormatError(assetName: string, bytes: Buffer): string | undefined {
  const head = bytes.subarray(0, 4);
  const shown = JSON.stringify(bytes.subarray(0, 12).toString('latin1'));
  if (assetName.includes('-linux-')) {
    return head.toString('latin1') === '\x7fELF' ? undefined : `asset ${assetName} is not an ELF binary (starts with ${shown})`;
  }
  if (assetName.includes('-macos-')) {
    // Thin Mach-O (either endianness) or a universal `fat` archive.
    const magics = new Set(['feedfacf', 'feedface', 'cffaedfe', 'cefaedfe', 'cafebabe', 'bebafeca']);
    return magics.has(head.toString('hex')) ? undefined : `asset ${assetName} is not a Mach-O binary (starts with ${shown})`;
  }
  if (assetName.includes('-windows-')) {
    return head.subarray(0, 2).toString('latin1') === 'MZ' ? undefined : `asset ${assetName} is not a Windows executable (starts with ${shown})`;
  }
  return undefined;
}

export function assetNameForArch(arch: string): string | undefined {
  switch (arch) {
    case 'x86_64':
    case 'amd64':
      return 'cihub-linux-x64';
    case 'aarch64':
    case 'arm64':
      return 'cihub-linux-arm64';
    default:
      return undefined;
  }
}

/**
 * Decide the source before any node is dialled, so a run with no way to get the binary refuses on
 * the first node rather than after its Portal device has been minted.
 */
export function resolveCihubBinarySource(input: {
  binaryPath?: string;
  version?: string;
  env?: NodeJS.ProcessEnv;
  readVersion?: (binaryPath: string) => string | undefined;
}): CihubBinarySource {
  const env = input.env ?? process.env;
  if (input.binaryPath) {
    if (!existsSync(input.binaryPath) || !statSync(input.binaryPath).isFile()) {
      return {
        kind: 'unavailable',
        why: `--cihub-binary ${input.binaryPath} is not a file`,
        fix: ['Point --cihub-binary at a cihub-linux-x64 or cihub-linux-arm64 release asset.'],
      };
    }
    // The file's own answer first. When it will not run here — an arm64 asset on an x64 operator
    // machine — an explicit --cihub-version is the operator saying what it is; `latest` is not a
    // version and names nothing.
    const declared = input.version && input.version !== 'latest' ? input.version : undefined;
    return { kind: 'local', path: input.binaryPath, version: input.readVersion?.(input.binaryPath) ?? declared };
  }
  // The release is public, so no token is needed; one in the environment is still sent (it raises
  // GitHub's limit of 60 unauthenticated API requests an hour). It used to be required: a run
  // without one could only adopt whatever cihub each node already had.
  const token = GITHUB_TOKEN_ENV_VARS.map((name) => env[name]?.trim()).find(Boolean);
  return { kind: 'release', ...(token ? { token } : {}), version: input.version ?? 'latest' };
}

export function sha256File(filePath: string): string {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

/** `cihub version` prints a stray notice before the version on some builds — take the line that is one. */
export function parseCihubVersionOutput(output: string): string | undefined {
  const match = output.match(/^cihub\s+v?(\d+\.\d+\.\d+\S*)/m);
  return match?.[1];
}

/** Numeric semver compare on the `x.y.z` prefix; pre-release suffixes are ignored. Returns <0, 0, >0. */
export function compareCihubVersions(a: string, b: string): number {
  const parse = (v: string) => (v.replace(/^v/, '').match(/^(\d+)\.(\d+)\.(\d+)/) ?? []).slice(1, 4).map(Number);
  const [a1 = 0, a2 = 0, a3 = 0] = parse(a);
  const [b1 = 0, b2 = 0, b3 = 0] = parse(b);
  return a1 - b1 || a2 - b2 || a3 - b3;
}

export interface ReleaseAsset {
  name: string;
  /** The asset's API address. A request for it counts against the API rate limit. */
  url: string;
  /** The public download address. Not an API request. */
  browser_download_url?: string;
  size?: number;
  /** `sha256:<hex>`, the digest GitHub computed when the asset was uploaded. Null or absent on older assets. */
  digest?: string | null;
}

/**
 * Whether a downloaded asset was held to the digest GitHub publishes for it. `not-published` means
 * GitHub has none in a form cihub reads (only `sha256:<hex>`), so TLS is all that vouches for the bytes.
 */
export type AssetDigestCheck = 'matched' | 'not-published';

/** The sha256 GitHub publishes for an asset, as lower-case hex, or undefined when there is none. */
export function publishedSha256(asset: Pick<ReleaseAsset, 'digest'>): string | undefined {
  const match = /^sha256:([0-9a-f]{64})$/i.exec(asset.digest?.trim() ?? '');
  return match?.[1]?.toLowerCase();
}

/** One line for the operator: what the digest check found. */
export function describeAssetDigestCheck(check: AssetDigestCheck): string {
  return check === 'matched'
    ? 'its sha256 matches the one GitHub publishes for the asset'
    : 'GitHub publishes no sha256 for this asset, so only TLS vouches for the download';
}

export interface ReleaseInfo {
  tag_name: string;
  assets: ReleaseAsset[];
}

/** No token is fine: the repository is public. One still raises GitHub's limit of 60 unauthenticated API requests an hour. */
const githubHeaders = (token?: string) => ({
  ...(token ? { Authorization: `Bearer ${token}` } : {}),
  'X-GitHub-Api-Version': '2022-11-28',
  'User-Agent': 'cihub-fleet',
});

/** A GitHub request that answered with an error status, kept so callers can say what to do about it. */
export class GitHubRequestError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = 'GitHubRequestError';
  }
}

/**
 * A GitHub request that got no answer at all: DNS, a refused connection, TLS. Node's fetch rejects
 * with a TypeError then, but Bun's, which the standalone cihub runs on, rejects with a plain Error
 * ("Unable to connect", code ConnectionRefused). Both are wrapped in this so callers can tell.
 */
export class GitHubUnreachableError extends Error {
  constructor(url: string, cause: unknown) {
    super(`could not reach ${hostOf(url)}: ${cause instanceof Error ? cause.message : String(cause)}`, { cause });
    this.name = 'GitHubUnreachableError';
  }
}

function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

async function githubFetch(fetchImpl: typeof fetch, url: string, init: RequestInit): Promise<Response> {
  try {
    return await fetchImpl(url, init);
  } catch (error) {
    throw new GitHubUnreachableError(url, error);
  }
}

/**
 * What to do after a release lookup or asset download failed. A rate limit is not a missing release:
 * "check the release exists" sent the operator looking for a tag that was there all along.
 * `fallback` is the way round GitHub (fleet install takes a file on disk) and `versionFlag` the flag
 * that names a release, both for the command that failed.
 */
export function releaseFailureFix(
  error: unknown,
  token: string | undefined,
  options: { fallback: string; versionFlag: string } = {
    fallback: 'pass --cihub-binary <path> to a cihub-linux-x64 / cihub-linux-arm64 asset on disk',
    versionFlag: '--cihub-version',
  },
): string {
  const { fallback, versionFlag } = options;
  const status = error instanceof GitHubRequestError ? error.status : undefined;
  if (status === 403 || status === 429) {
    return token
      ? `GitHub is rate-limiting the token in GH_TOKEN or GITHUB_TOKEN: wait for the limit to reset and run it again, or ${fallback}.`
      : `GitHub allows 60 API requests an hour without a token: wait for the limit to reset, or set GH_TOKEN or GITHUB_TOKEN and run it again, or ${fallback}.`;
  }
  if (status === 401) return `Fix GH_TOKEN or GITHUB_TOKEN, or unset it since none is needed, or ${fallback}.`;
  if (status === 404) return `Check the release exists (${versionFlag}), or ${fallback}.`;
  if (error instanceof GitHubUnreachableError || error instanceof TypeError)
    return `Check this machine can reach api.github.com and github.com and run it again, or ${fallback}.`;
  return `Run it again, or ${fallback}.`;
}

/** What a refused GitHub API request most likely means, appended to its error. */
function githubStatusHint(status: number, token: string | undefined): string {
  if (status === 401 && token) return '. GitHub refused the token in GH_TOKEN or GITHUB_TOKEN; fix it, or unset it since none is needed';
  if ((status === 403 || status === 429) && !token) {
    return '. GitHub allows 60 API requests an hour without a token; set GH_TOKEN or GITHUB_TOKEN to raise that';
  }
  return '';
}

/**
 * A 404 on the release lookup means the tag does not exist, or for `latest` that nothing is published;
 * the asset request gets only {@link githubStatusHint}.
 */
function releaseLookupHint(status: number, token: string | undefined, version: string): string {
  if (status !== 404) return githubStatusHint(status, token);
  return version === 'latest' ? '. GitHub has no published release to call latest' : '. GitHub has no release with that tag';
}

/** The release a version names: `latest` as GitHub resolves it right now, or one tag, `v` or not. */
export async function lookupRelease(input: { token?: string; version: string; fetchImpl?: typeof fetch }): Promise<ReleaseInfo> {
  const fetchImpl = input.fetchImpl ?? fetch;
  const releaseUrl =
    input.version === 'latest'
      ? `https://api.github.com/repos/${CIHUB_RELEASES_REPO}/releases/latest`
      : `https://api.github.com/repos/${CIHUB_RELEASES_REPO}/releases/tags/${input.version.startsWith('v') ? input.version : `v${input.version}`}`;
  const releaseRes = await githubFetch(fetchImpl, releaseUrl, { headers: { ...githubHeaders(input.token), Accept: 'application/vnd.github+json' } });
  if (!releaseRes.ok) {
    throw new GitHubRequestError(
      `GitHub release lookup failed: HTTP ${releaseRes.status} for ${releaseUrl}${releaseLookupHint(releaseRes.status, input.token, input.version)}`,
      releaseRes.status,
    );
  }
  return (await releaseRes.json()) as ReleaseInfo;
}

/**
 * Turn `latest` into the tag it names, before any node is dialled.
 *
 * `latest` is what the flag says, not a version, and the adopt-or-replace decision on each node
 * compares versions: handed `latest`, it could only adopt whatever was on PATH. On 2026-09-20 that
 * was a July 0.2.36 in `~/.local/bin`, kept on a node the run had a current release for, and its
 * `cihub up` did not know the headless seed path. Resolving here also means fourteen nodes install
 * the one tag this run saw, not whichever release lands mid-pass, and a lookup that fails (no such
 * tag, a refused token, a rate limit) is reported once on the summary line rather than adopted around
 * on every node.
 */
export async function pinCihubReleaseSource(source: CihubBinarySource, fetchImpl?: typeof fetch): Promise<CihubBinarySource> {
  if (source.kind !== 'release') return source;
  try {
    const release = await lookupRelease({ token: source.token, version: source.version, fetchImpl });
    return { ...source, version: release.tag_name, ...(source.version === 'latest' ? { resolvedFrom: 'latest' } : {}) };
  } catch (error) {
    return {
      kind: 'unavailable',
      why: error instanceof Error ? error.message : String(error),
      fix: [releaseFailureFix(error, source.token)],
    };
  }
}

/**
 * The default download cache: one folder per user under the system temp dir, at 0700.
 *
 * A file already in the cache is used as it is, then streamed to every node and installed there as
 * root. One shared `/tmp` folder let any account on the operator machine create it first and leave
 * its own binary in it. A folder this user doesn't own, or that others can open, is refused.
 */
function defaultCacheDir(): string {
  const uid = process.getuid?.();
  if (uid === undefined) return path.join(tmpdir(), 'cihub-fleet-binaries');
  const dir = path.join(tmpdir(), `cihub-fleet-binaries-${uid}`);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = lstatSync(dir);
  if (!stat.isDirectory() || stat.uid !== uid || (stat.mode & 0o077) !== 0) {
    throw new Error(`refusing to use ${dir} as the cihub download cache: it must be a folder only this user can open (remove it and run again)`);
  }
  return dir;
}

/**
 * Fetch one release asset into a cache and return its path. The token is optional: the
 * repository has been public since 2026-09-30. Its release API and assets answer without one.
 *
 * Two requests: the release (by tag, or `latest`), then the asset. Without a token the asset comes
 * from its public download address, which is not an API request, so a call costs one of the 60 an
 * hour GitHub allows a public address, a limit every machine behind that address shares. With a
 * token the asset comes by its API URL with `Accept: application/octet-stream`. Either way it is
 * held to the digest the release lookup returned.
 */
export async function downloadReleaseAsset(input: {
  token?: string;
  assetName: string;
  version: string;
  cacheDir?: string;
  fetchImpl?: typeof fetch;
}): Promise<{ path: string; tag: string; sha256: string; digest: AssetDigestCheck }> {
  const fetchImpl = input.fetchImpl ?? fetch;
  const headers = githubHeaders(input.token);
  const release = await lookupRelease({ token: input.token, version: input.version, fetchImpl });
  const asset = release.assets.find((a) => a.name === input.assetName);
  if (!asset)
    throw new Error(`release ${release.tag_name} has no asset named ${input.assetName} (has: ${release.assets.map((a) => a.name).join(', ')})`);

  // Checked against what GitHub computed at upload, not only against TLS: a cached copy that differs
  // is dropped and fetched again. A download that differs is refused before anything installs it.
  const expected = publishedSha256(asset);
  const digest: AssetDigestCheck = expected ? 'matched' : 'not-published';
  const cacheDir = input.cacheDir ?? defaultCacheDir();
  mkdirSync(cacheDir, { recursive: true });
  const target = path.join(cacheDir, `${release.tag_name}-${input.assetName}`);
  if (expected && existsSync(target) && sha256File(target) !== expected) rmSync(target, { force: true });
  if (!existsSync(target) || statSync(target).size === 0) {
    const publicUrl = input.token ? undefined : asset.browser_download_url;
    const assetRes = publicUrl
      ? await githubFetch(fetchImpl, publicUrl, { headers: { 'User-Agent': headers['User-Agent'] }, redirect: 'follow' })
      : await githubFetch(fetchImpl, asset.url, { headers: { ...headers, Accept: 'application/octet-stream' }, redirect: 'follow' });
    if (!assetRes.ok) {
      const failed = `asset download failed: HTTP ${assetRes.status} for ${input.assetName}`;
      if (!publicUrl) throw new GitHubRequestError(`${failed}${githubStatusHint(assetRes.status, input.token)}`, assetRes.status);
      // A status from the download address says nothing about the API limit or a token. A 404 still
      // says the asset is not there, so it keeps its status for releaseFailureFix.
      const message = `${failed} from ${publicUrl}`;
      throw assetRes.status === 404 ? new GitHubRequestError(message, 404) : new Error(message);
    }
    const bytes = Buffer.from(await assetRes.arrayBuffer());
    if (bytes.length === 0) throw new Error(`asset download for ${input.assetName} was empty`);
    // Refuse an HTML error page renamed to a binary — the failure this download had for its whole life.
    const formatError = assetFormatError(input.assetName, bytes);
    if (formatError) throw new Error(formatError);
    const downloaded = createHash('sha256').update(bytes).digest('hex');
    if (expected && downloaded !== expected) {
      throw new Error(
        `${input.assetName} from ${release.tag_name} does not match the sha256 GitHub publishes for it (published ${expected}, downloaded ${downloaded}); nothing was installed`,
      );
    }
    // Written beside the target and renamed, so a run cut off mid-write leaves no truncated binary
    // for the next run to reuse.
    const partial = `${target}.partial-${process.pid}`;
    try {
      writeFileSync(partial, bytes, { mode: 0o755 });
      renameSync(partial, target);
    } catch (error) {
      rmSync(partial, { force: true });
      throw error;
    }
  }
  return { path: target, tag: release.tag_name, sha256: sha256File(target), digest };
}

/**
 * The remote half of the stream: read the binary from stdin, verify it, install it, and make sure it
 * is the `cihub` a login shell will find.
 *
 * The last part is not cosmetic. `REMOTE_TOOL_INIT` puts `$HOME/.local/bin` ahead of `/usr/local/bin`,
 * and on 2026-09-18 five of fifteen fleet nodes carried a forgotten `~/.local/bin/cihub` from August.
 * On one of them the install adopted it, and its `cihub up` — a version that predates the current
 * compose service names — took half the freshly seeded stack down. A copy that would shadow the one
 * just installed is moved aside, named for what displaced it, never deleted.
 */
export function installCihubFromStdinScript(sha256: string, label: string): string {
  return [
    'set -e',
    'tmp="$(mktemp)"',
    'trap \'rm -f "$tmp"\' EXIT',
    'cat > "$tmp"',
    `echo '${sha256}  '"$tmp" | sha256sum -c --quiet || { echo "cihub stream corrupted in transit (sha256 mismatch)" >&2; exit 1; }`,
    '[ -s "$tmp" ] || { echo "received an empty cihub binary" >&2; exit 1; }',
    'if [ "$(id -u)" = 0 ]; then SUDO=""; elif sudo -n true >/dev/null 2>&1; then SUDO="sudo -n"; else echo "no passwordless sudo to install into /usr/local/bin" >&2; exit 1; fi',
    '$SUDO install -m 0755 "$tmp" /usr/local/bin/cihub',
    'for other in "$HOME/.local/bin/cihub" "$HOME/.bun/bin/cihub" "$HOME/.asdf/shims/cihub"; do',
    '  if [ -e "$other" ] && [ ! "$other" -ef /usr/local/bin/cihub ]; then',
    '    mv "$other" "$other.shadowed-by-usr-local-bin-$(date +%Y%m%d)" && echo "moved aside $other (would have shadowed /usr/local/bin/cihub)"',
    '  fi',
    'done',
    'found="$(command -v cihub || true)"',
    '[ "$found" = /usr/local/bin/cihub ] || { echo "installed /usr/local/bin/cihub but a login shell resolves cihub to $found" >&2; exit 1; }',
    `echo "cihub-installed ${label}"`,
  ].join('\n');
}
