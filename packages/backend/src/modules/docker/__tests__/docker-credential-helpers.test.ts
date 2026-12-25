import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Real files: which programs are on PATH, and what is left on disk, is the whole behavior.
vi.unmock('node:fs');
vi.unmock('fs');

const { detectHubContainer } = vi.hoisted(() => ({ detectHubContainer: vi.fn(() => true) }));
vi.mock('@/modules/inference/backends/host-url.util', () => ({ detectHubContainer }));

const fs = (await import('node:fs')).default;
const { composeMaySignInToDockerHub, dropMissingCredentialHelpers, repairHubDockerConfig } = await import('../docker-credential-helpers');

const SIGN_IN = { 'registry.example': { auth: 'dXNlcjpwYXNz' } };
const PROXIES = { default: { httpsProxy: 'http://proxy.example:3128' } };

let scratch: string;
let configDir: string;
let configFile: string;
let bin: string;

const write = (config: unknown) => fs.promises.writeFile(configFile, typeof config === 'string' ? config : JSON.stringify(config));
const raw = () => fs.promises.readFile(configFile, 'utf8');
const read = async () => JSON.parse(await raw());
const install = (helper: string) => fs.promises.writeFile(path.join(bin, `docker-credential-${helper}`), '#!/bin/sh\n', { mode: 0o755 });

beforeEach(async () => {
  scratch = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'docker-config-'));
  configDir = path.join(scratch, '.docker');
  configFile = path.join(configDir, 'config.json');
  bin = path.join(scratch, 'bin');
  await fs.promises.mkdir(configDir);
  await fs.promises.mkdir(bin);
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  detectHubContainer.mockReturnValue(true);
  await fs.promises.rm(scratch, { recursive: true, force: true });
});

describe('dropMissingCredentialHelpers', () => {
  it('takes out a credential store the image does not have and keeps the sign-ins and proxies', async () => {
    await write({ auths: SIGN_IN, credsStore: 'desktop.exe', proxies: PROXIES });

    await expect(dropMissingCredentialHelpers(configDir, bin)).resolves.toEqual(['desktop.exe']);
    await expect(read()).resolves.toEqual({ auths: SIGN_IN, proxies: PROXIES });
  });

  it('takes out only the registries whose helper is missing', async () => {
    await install('present');
    await write({ credHelpers: { 'ghcr.io': 'ecr-login', 'one.example': 'present', 'two.example': 'ecr-login', 'three.example': 'gcloud' } });

    await expect(dropMissingCredentialHelpers(configDir, bin)).resolves.toEqual(['ecr-login', 'gcloud']);
    await expect(read()).resolves.toEqual({ credHelpers: { 'one.example': 'present' } });
  });

  it('writes nothing when every helper is there, in whichever PATH folder', async () => {
    await install('ecr-login');
    // An empty name tells Docker to use `auths` for that registry, whatever credsStore says.
    const config = JSON.stringify({ credsStore: 'ecr-login', credHelpers: { 'ghcr.io': '' } });
    await write(config);
    const { ino } = await fs.promises.stat(configFile);

    await expect(dropMissingCredentialHelpers(configDir, [path.join(scratch, 'empty'), bin].join(path.delimiter))).resolves.toEqual([]);
    await expect(raw()).resolves.toBe(config);
    expect((await fs.promises.stat(configFile)).ino).toBe(ino);
  });

  it('leaves a config alone that is missing or that Docker cannot read either', async () => {
    await expect(dropMissingCredentialHelpers(configDir, bin)).resolves.toEqual([]);
    await expect(fs.promises.readdir(configDir)).resolves.toEqual([]);

    await write('{ "credsStore": "desktop.exe"');
    await expect(dropMissingCredentialHelpers(configDir, bin)).resolves.toEqual([]);
    await expect(raw()).resolves.toBe('{ "credsStore": "desktop.exe"');
  });

  it.skipIf(process.platform === 'win32')('keeps the config private to the Hub and leaves no other file behind', async () => {
    await write({ auths: SIGN_IN, credsStore: 'desktop.exe' });
    await fs.promises.chmod(configFile, 0o644);

    await dropMissingCredentialHelpers(configDir, bin);

    expect((await fs.promises.stat(configFile)).mode & 0o777).toBe(0o600);
    await expect(fs.promises.readdir(configDir)).resolves.toEqual(['config.json']);
  });
});

// Written by whoever ran `cihub setup`, who has to be able to write it again when the Hub runs as root.
describe("the config's owner", () => {
  beforeEach(() => write({ credsStore: 'desktop.exe' }));

  it('stays the same', async () => {
    const chown = vi.spyOn(fs.promises, 'chown').mockResolvedValue();
    vi.spyOn(fs.promises, 'stat').mockResolvedValueOnce({ uid: 1234, gid: 2345 } as never);

    await dropMissingCredentialHelpers(configDir, bin);

    expect(chown.mock.calls).toEqual([[expect.stringContaining(`${configFile}.`), 1234, 2345]]);
  });

  it('does not stop the repair when the Hub may not set it', async () => {
    vi.spyOn(fs.promises, 'chown').mockRejectedValue(new Error('EPERM: operation not permitted'));

    await expect(dropMissingCredentialHelpers(configDir, bin)).resolves.toEqual(['desktop.exe']);
    await expect(read()).resolves.toEqual({});
  });
});

describe('repairHubDockerConfig', () => {
  const logger = { warn: vi.fn() };

  beforeEach(async () => {
    logger.warn.mockReset();
    vi.stubEnv('DOCKER_CONFIG', configDir);
    vi.stubEnv('PATH', bin);
    await write({ credsStore: 'desktop.exe' });
  });

  it('repairs the config DOCKER_CONFIG names and says which helper it took out, once', async () => {
    await repairHubDockerConfig(logger);
    await repairHubDockerConfig(logger);

    await expect(read()).resolves.toEqual({});
    expect(logger.warn).toHaveBeenCalledOnce();
    expect(logger.warn.mock.calls[0]?.[0]).toContain('desktop.exe');
  });

  it("leaves a developer's own config alone when the backend runs outside the Hub container", async () => {
    detectHubContainer.mockReturnValue(false);

    await repairHubDockerConfig(logger);

    await expect(read()).resolves.toEqual({ credsStore: 'desktop.exe' });
  });

  it('logs a failed write instead of throwing it, and leaves the config as it was', async () => {
    vi.spyOn(fs.promises, 'rename').mockRejectedValueOnce(new Error('EROFS: read-only file system'));

    await expect(repairHubDockerConfig(logger)).resolves.toBeUndefined();

    expect(logger.warn.mock.calls[0]?.[0]).toContain('EROFS');
    await expect(read()).resolves.toEqual({ credsStore: 'desktop.exe' });
    await expect(fs.promises.readdir(configDir)).resolves.toEqual(['config.json']);
  });
});

describe('composeMaySignInToDockerHub', () => {
  const DOCKER_HUB = 'https://index.docker.io/v1/';

  beforeEach(() => {
    vi.stubEnv('DOCKER_CONFIG', configDir);
  });

  it.each([
    ['a sign-in in the config', { auths: { [DOCKER_HUB]: { auth: 'dXNlcjpwYXNz' } } }],
    ['a credential store', { credsStore: 'present' }],
    ['a credential helper for Docker Hub', { credHelpers: { [DOCKER_HUB]: 'present' } }],
  ])('is true with %s', async (_what, config) => {
    await write(config);

    await expect(composeMaySignInToDockerHub()).resolves.toBe(true);
  });

  it.each([
    ['nothing in the config', {}],
    ['a sign-in for another registry', { auths: SIGN_IN, credHelpers: { 'ghcr.io': 'present' } }],
    ['an empty helper name, which means the sign-in in `auths`', { credHelpers: { [DOCKER_HUB]: '' } }],
    ['a config Docker cannot read either', '{ "auths": '],
  ])('is false with %s', async (_what, config) => {
    await write(config);

    await expect(composeMaySignInToDockerHub()).resolves.toBe(false);
  });

  it('is false without a config', async () => {
    await expect(composeMaySignInToDockerHub()).resolves.toBe(false);
  });

  it("reads the home folder's config when DOCKER_CONFIG is not set, as Compose does", async () => {
    vi.stubEnv('DOCKER_CONFIG', '');
    vi.spyOn(os, 'homedir').mockReturnValue(scratch);
    await write({ auths: { [DOCKER_HUB]: {} } });

    await expect(composeMaySignInToDockerHub()).resolves.toBe(true);
  });
});
