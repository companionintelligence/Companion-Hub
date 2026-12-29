/**
 * Where the `cihub` binary a fleet install puts on a node comes from.
 *
 * The operator's machine fetches the release asset (or takes a file already on disk) and the SSH
 * session the install holds carries the bytes down. That is what this module does; nothing here runs
 * on a node. The first version of the installer had each node `curl` `api.github.com/…/releases/latest`
 * itself. While the repository was private that answered 404, so it failed on every node of a
 * fifteen-node fleet on 2026-09-18 before anything else could run.
 *
 * GitHub's API is not asked for anything. The release and the SHA-256 come from the signed manifest on
 * our own download server, and the file from GitHub's public download address. The API allows a public
 * address 60 requests an hour, shared by every machine behind it, and refused a self-update on 2026-12-29.
 */
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { findSignedRelease, signedCihubSha256, UnsignedReleaseError } from './signed-cihub.js';

/** Where the release assets are, for this module and for a person downloading one by hand. */
export const CIHUB_RELEASES_PAGE = 'https://github.com/companionintelligence/Companion-Hub/releases';

export type CihubBinarySource =
  /**
   * A file the operator named. Streamed as-is; its version is read by running it when that is
   * possible, else taken from `--cihub-version` when one was given, else unknown.
   */
  | { kind: 'local'; path: string; version?: string }
  /**
   * Fetched from the GitHub release on the operator machine, once per architecture. `version` is a tag once `pinCihubReleaseSource` has run;
   * `resolvedFrom` then keeps what the flag said (`latest`) for the run's own summary line.
   */
  | { kind: 'release'; version: string; resolvedFrom?: string }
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
  readVersion?: (binaryPath: string) => string | undefined;
}): CihubBinarySource {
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
  return { kind: 'release', version: input.version ?? 'latest' };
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

/** One line for the operator: what the download was held to. A download that fails this is never installed. */
export const SIGNED_DOWNLOAD_NOTE = 'its sha256 is the one Companion Intelligence signed for the release';

/**
 * What to do after finding a release or downloading its asset failed. `fallback` is the way round it
 * (fleet install takes a file on disk) and `versionFlag` the flag that names a release, both for the
 * command that failed.
 */
export function releaseFailureFix(
  error: unknown,
  { fallback, versionFlag }: { fallback: string; versionFlag: string } = {
    fallback: 'pass --cihub-binary <path> to a cihub-linux-x64 / cihub-linux-arm64 asset on disk',
    versionFlag: '--cihub-version',
  },
): string {
  if (error instanceof UnsignedReleaseError) {
    return `Do not install this file by hand. If the release is new, try again in a few minutes. Otherwise name another release (${versionFlag}).`;
  }
  return `Check this machine can reach dl.ci.computer and github.com and run it again, or ${fallback}.`;
}

/**
 * Turn `latest` into the tag it names, before any node is dialled.
 *
 * `latest` is what the flag says, not a version, and the adopt-or-replace decision on each node
 * compares versions: handed `latest`, it could only adopt whatever was on PATH. On 2026-09-20 that
 * was a July 0.2.36 in `~/.local/bin`, kept on a node the run had a current release for, and its
 * `cihub up` did not know the headless seed path. Resolving here also means fourteen nodes install
 * the one tag this run saw, not whichever release lands mid-pass, and a lookup that fails (no such
 * release, no network) is reported once on the summary line rather than adopted around on every node.
 */
export async function pinCihubReleaseSource(source: CihubBinarySource, findRelease = findSignedRelease): Promise<CihubBinarySource> {
  if (source.kind !== 'release') return source;
  try {
    const release = await findRelease(source.version);
    return { ...source, version: `v${release.version}`, ...(source.version === 'latest' ? { resolvedFrom: 'latest' } : {}) };
  } catch (error) {
    return {
      kind: 'unavailable',
      why: error instanceof Error ? error.message : String(error),
      fix: [releaseFailureFix(error)],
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
 * Fetch one release asset into a cache and return its path. It is held to the sha256 in the release's
 * signed manifest, and a release without one installs nothing.
 */
export async function downloadReleaseAsset(input: {
  assetName: string;
  version: string;
  cacheDir?: string;
  fetchImpl?: typeof fetch;
  findRelease?: typeof findSignedRelease;
}): Promise<{ path: string; tag: string; sha256: string }> {
  const release = await (input.findRelease ?? findSignedRelease)(input.version);
  const tag = `v${release.version}`;
  const expected = signedCihubSha256(release, input.assetName);

  // A cached copy that differs from the signed one is dropped and fetched again. A download that
  // differs is refused before anything installs it.
  const cacheDir = input.cacheDir ?? defaultCacheDir();
  mkdirSync(cacheDir, { recursive: true });
  const target = path.join(cacheDir, `${tag}-${input.assetName}`);
  if (existsSync(target) && sha256File(target) !== expected) rmSync(target, { force: true });
  if (!existsSync(target)) {
    const url = `${CIHUB_RELEASES_PAGE}/download/${tag}/${input.assetName}`;
    let assetRes: Response;
    try {
      assetRes = await (input.fetchImpl ?? fetch)(url, { redirect: 'follow' });
    } catch (error) {
      throw new Error(`could not reach github.com: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
    }
    if (!assetRes.ok) throw new Error(`asset download failed: HTTP ${assetRes.status} from ${url}`);
    const bytes = Buffer.from(await assetRes.arrayBuffer());
    if (bytes.length === 0) throw new Error(`asset download for ${input.assetName} was empty`);
    // Refuse an HTML error page renamed to a binary — the failure this download had for its whole life.
    const formatError = assetFormatError(input.assetName, bytes);
    if (formatError) throw new Error(formatError);
    const downloaded = createHash('sha256').update(bytes).digest('hex');
    if (downloaded !== expected) {
      throw new UnsignedReleaseError(
        `${input.assetName} from ${tag} does not match the sha256 signed for it (signed ${expected}, downloaded ${downloaded}); nothing was installed`,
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
  return { path: target, tag, sha256: sha256File(target) };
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
