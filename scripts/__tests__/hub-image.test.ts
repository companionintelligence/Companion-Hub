/**
 * Which image `cihub` downloads for a reference, and what it does when nobody signed it. The signatures
 * themselves are checked in packages/common/src/release/__tests__/signed-release.test.ts.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const docker = vi.hoisted(() => ({ calls: [] as string[], here: false, pulls: true }));
const releases = vi.hoisted(() => ({ signedRelease: vi.fn(), newestSignedRelease: vi.fn() }));

vi.mock('../lib/cli-proc.js', () => ({
  runBestEffort: vi.fn((_cmd: string, args: string[]) => {
    docker.calls.push(args.join(' '));
    return args[0] !== 'pull' || docker.pulls;
  }),
  runCapture: vi.fn(() => ({ ok: docker.here, stdout: '' })),
}));
vi.mock('../lib/signed-cihub.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/signed-cihub.js')>()),
  ...releases,
}));
const box = vi.hoisted(() => vi.fn());
vi.mock('../lib/cli-ui.js', async (importOriginal) => ({ ...(await importOriginal<typeof import('../lib/cli-ui.js')>()), printMessageBox: box }));

const { ensureHubImage, hubImageKind, planHubImage, runPullImageCommand } = await import('../lib/hub-image.js');
const { UnsignedReleaseError } = await import('../lib/signed-cihub.js');

const REPO = 'ghcr.io/companionintelligence/ci-hub';
const DIGEST = `sha256:${'d'.repeat(64)}`;
const signed = (version: string) => ({ version, cihub: new Map(), image: { repository: REPO, digest: DIGEST } });

let dir: string;
let envFile: string;

beforeEach(() => {
  Object.assign(docker, { calls: [], here: false, pulls: true });
  box.mockClear();
  releases.signedRelease.mockReset().mockImplementation(async (version: string) => signed(version));
  releases.newestSignedRelease.mockReset().mockResolvedValue(signed('0.3.31'));
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.stubEnv('CI_HUB_IMAGE', undefined);
  dir = mkdtempSync(path.join(tmpdir(), 'hub-image-'));
  envFile = path.join(dir, '.env');
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  process.exitCode = undefined;
  rmSync(dir, { recursive: true, force: true });
});

const names = (image: string) => writeFileSync(envFile, `CI_HUB_IMAGE=${image}\n`);

describe('hubImageKind', () => {
  it.each([
    [`${REPO}:0.3.30`, { kind: 'release', version: '0.3.30' }],
    [`${REPO}:v0.3.30`, { kind: 'release', version: '0.3.30' }],
    [`${REPO}:0.3.30-rc.1`, { kind: 'release', version: '0.3.30-rc.1' }],
    [`${REPO}:latest`, { kind: 'newest-release' }],
    // Docker reads a missing tag as :latest.
    [REPO, { kind: 'newest-release' }],
    [`${REPO}:dev`, { kind: 'development', tag: 'dev' }],
    [`${REPO}@${DIGEST}`, { kind: 'own-choice' }],
    [`${REPO}:0.3.30@${DIGEST}`, { kind: 'own-choice' }],
    ['ci-hub:local', { kind: 'own-choice' }],
    [`${REPO}-fork:0.3.30`, { kind: 'own-choice' }],
  ])('%s', (reference, kind) => {
    expect(hubImageKind(reference)).toEqual(kind);
  });
});

describe('planHubImage', () => {
  it('pulls a release, and the newest one, by the digest that was signed', async () => {
    expect(await planHubImage(`${REPO}:0.3.30`)).toMatchObject({
      pull: `${REPO}@${DIGEST}`,
      line: expect.stringContaining('release 0.3.30, signed'),
    });
    expect(await planHubImage(`${REPO}:latest`)).toMatchObject({
      pull: `${REPO}@${DIGEST}`,
      line: expect.stringContaining('release 0.3.31, signed'),
    });
  });

  it('pulls a development tag as it is and says that nothing checks it', async () => {
    expect(await planHubImage(`${REPO}:dev`)).toMatchObject({
      pull: `${REPO}:dev`,
      line: expect.stringContaining('nothing checks who published it'),
    });
    expect(releases.signedRelease).not.toHaveBeenCalled();
  });

  it('refuses a release that names no image, or an image in another repository', async () => {
    for (const image of [null, { repository: 'ghcr.io/somebody/ci-hub', digest: DIGEST }]) {
      releases.signedRelease.mockResolvedValueOnce({ ...signed('0.3.28'), image });
      await expect(planHubImage(`${REPO}:0.3.28`)).rejects.toBeInstanceOf(UnsignedReleaseError);
    }
  });
});

describe('ensureHubImage', () => {
  it('pulls the signed digest and gives it the tag compose looks for', async () => {
    names(`${REPO}:0.3.30`);
    expect(await ensureHubImage(envFile, { refresh: true })).toBe(true);
    expect(docker.calls).toEqual([`pull ${REPO}@${DIGEST}`, `tag ${REPO}@${DIGEST} ${REPO}:0.3.30`]);
  });

  it('takes the image from where compose takes it, and :latest when nothing names one', async () => {
    names(`${REPO}:0.3.30`);
    vi.stubEnv('CI_HUB_IMAGE', `${REPO}:0.3.31`);
    await ensureHubImage(envFile, { refresh: true });
    await ensureHubImage(envFile, { refresh: true, env: { CI_HUB_IMAGE: `${REPO}:0.3.32` } });
    expect(releases.signedRelease.mock.calls).toEqual([['0.3.31'], ['0.3.32']]);

    vi.stubEnv('CI_HUB_IMAGE', undefined);
    await ensureHubImage(path.join(dir, 'missing'), { refresh: true });
    expect(docker.calls.at(-1)).toBe(`tag ${REPO}@${DIGEST} ${REPO}:latest`);
  });

  it.each([
    ['nobody signed it', () => releases.signedRelease.mockRejectedValueOnce(new UnsignedReleaseError('release 0.3.30 has no signed manifest'))],
    ['the download server does not answer', () => releases.signedRelease.mockRejectedValueOnce(new Error('could not reach dl.ci.computer'))],
    ['Docker can not download it', () => Object.assign(docker, { pulls: false })],
  ])('when %s, starts the copy that is here, and without one says no', async (_case, breakIt) => {
    names(`${REPO}:0.3.30`);
    breakIt();
    docker.here = true;
    expect(await ensureHubImage(envFile, { refresh: true })).toBe(true);
    expect(box).toHaveBeenLastCalledWith('Image not refreshed', expect.any(Array), 'yellow');

    breakIt();
    docker.here = false;
    expect(await ensureHubImage(envFile, { refresh: true })).toBe(false);
    expect(box).toHaveBeenLastCalledWith('Hub image not downloaded', expect.any(Array), 'red');
    // Never the tag itself, which is what nobody vouched for.
    expect(docker.calls.filter((call) => call.includes(`${REPO}:`))).toEqual([]);
  });

  it('downloads nothing for a digest, or for an image that is here when it need not be renewed', async () => {
    names(`${REPO}@${DIGEST}`);
    expect(await ensureHubImage(envFile, { refresh: true })).toBe(true);
    names(`${REPO}:0.3.30`);
    docker.here = true;
    expect(await ensureHubImage(envFile, { refresh: false })).toBe(true);
    expect(docker.calls).toEqual([]);
  });
});

describe('cihub pull-image', () => {
  it('exits with 1 and downloads nothing when nobody signed the release, even with a copy here', async () => {
    docker.here = true;
    releases.signedRelease.mockRejectedValueOnce(new UnsignedReleaseError('release 0.3.30 has no signed manifest'));
    await runPullImageCommand([`${REPO}:0.3.30`]);
    expect(process.exitCode).toBe(1);
    expect(docker.calls).toEqual([]);
  });

  it('leaves the exit code alone when the image was downloaded', async () => {
    await runPullImageCommand([`${REPO}:0.3.30`]);
    expect(process.exitCode).toBeUndefined();
    expect(docker.calls).toHaveLength(2);
  });
});
