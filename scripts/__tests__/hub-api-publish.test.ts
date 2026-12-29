import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { hubTailnetIp, migrateHubPublish, prepareHubPublish } from '../lib/hub-api-publish';

const LOOPBACK = '127.0.0.1';
const LOCAL = 'unix:///var/run/docker.sock';
const OLD = `      - "\${API_PORT:-5002}:5002"`;
const TEMPLATE = [
  'services:',
  '  ci-hub:',
  '    image: hub:latest',
  '    ports:',
  OLD,
  '    healthcheck:',
  '      interval: 10s',
  '  other:',
  '    ports:',
  OLD,
  '',
].join('\r\n');

describe('native tailnet publish', () => {
  const docker = (args: string[]) => (args[0] === 'info' ? hostname() : LOCAL);
  const addresses = () => ['::1', '100.64.0.2'];
  it('admits only a CGNAT v4 from the Linux Tailscale interface on the local engine', () => {
    expect(hubTailnetIp({}, docker, 'linux', addresses)).toBe('100.64.0.2');
    expect(hubTailnetIp({ DOCKER_HOST: 'unix:///run/user/1000/docker.sock' }, docker, 'linux', () => ['100.127.255.255'])).toBe('100.127.255.255');
    expect(hubTailnetIp({ HUB_TAILNET_IP: '0.0.0.0' }, docker, 'linux', addresses)).toBe('100.64.0.2');
    expect(hubTailnetIp({}, docker, 'darwin', addresses)).toBe(LOOPBACK);
    expect(hubTailnetIp({}, docker, 'linux', () => undefined)).toBe(LOOPBACK);
    expect(hubTailnetIp({}, docker, 'linux', () => ['0.0.0.0', '192.168.1.12', '100.63.255.255', '100.128.0.1', '100.66.0.999'])).toBe(LOOPBACK);
  });

  it('does not hand a local address to a remote or unknown Docker engine', () => {
    for (const host of ['ssh://remote', 'tcp://docker:2376', 'unix:///home/me/.docker/desktop/docker.sock']) {
      expect(hubTailnetIp({ DOCKER_HOST: host }, docker, 'linux', addresses)).toBe(LOOPBACK);
      expect(hubTailnetIp({ DOCKER_CONTEXT: 'other', DOCKER_HOST: LOCAL }, () => host, 'linux', addresses)).toBe(LOOPBACK);
    }
    expect(hubTailnetIp({ DOCKER_HOST: LOCAL }, () => 'another-node', 'linux', addresses)).toBe(LOOPBACK);
    expect(hubTailnetIp({}, () => '', 'linux', addresses)).toBe(LOOPBACK);
  });
});

describe('installed appliance migration', () => {
  let dir = '';
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = '';
  });

  it('changes only the single shipped Hub mapping, preserving remapped ports, other services and line endings', () => {
    const result = migrateHubPublish(TEMPLATE);
    expect(result).toBe(
      TEMPLATE.replace(OLD, `      - "127.0.0.1:\${API_PORT:-5002}:5002"\r\n      - "\${HUB_TAILNET_IP:-127.0.0.1}:\${API_PORT:-5002}:5002"`),
    );
    expect(migrateHubPublish(result)).toBe(result);
    for (const variant of [
      TEMPLATE.replace(OLD, '      - "127.0.0.1:3333:5002"'),
      TEMPLATE.replace(OLD, `${OLD}\r\n      - "80:80"`),
      TEMPLATE.replace('  ci-hub:', '  custom:'),
    ]) {
      expect(migrateHubPublish(variant)).toBe(variant);
    }
  });

  it('gates the migration on the actual target image and pins safe values for later updates, including rollbacks', () => {
    dir = mkdtempSync(join(tmpdir(), 'hub-private-publish-'));
    const applianceCompose = join(dir, 'docker-compose.prod.yml');
    writeFileSync(applianceCompose, TEMPLATE);
    const primary = join(dir, '.env.dev');
    const compat = join(dir, '.env');
    const preserved = 'API_PORT=5252\r\n# secrets\r\nJWT_SECRET=abc#42\r\n';
    writeFileSync(primary, `${preserved}export HUB_TAILNET_IP = 0.0.0.0\r\nHUB_TAILNET_IP=192.168.1.25\r\n`);
    writeFileSync(compat, preserved);
    let supported = false;
    const model = JSON.stringify({ services: { 'ci-hub-db': { image: 'postgres:14' }, 'ci-hub': { image: 'hub@sha256:123' } } });
    const docker = vi.fn((args: string[]) => (args[0] === 'compose' ? model : supported ? '1' : ''));
    const options = {
      cwd: dir,
      env: { DOCKER_HOST: 'tcp://remote:2376', HUB_TAILNET_IP: '0.0.0.0' },
      envFiles: [primary, compat],
      applianceCompose,
      composeArgs: ['compose', '-f', applianceCompose],
      docker,
    };
    expect(prepareHubPublish(options)).toEqual({ HUB_TAILNET_IP: LOOPBACK });
    expect(readFileSync(applianceCompose, 'utf8')).toBe(TEMPLATE);
    expect(readFileSync(primary, 'utf8')).toBe(preserved + 'HUB_TAILNET_IP=127.0.0.1\r\n'.repeat(2));
    expect(readFileSync(compat, 'utf8')).toBe(`${preserved}HUB_TAILNET_IP=127.0.0.1\r\n`);
    supported = true;
    prepareHubPublish(options);
    expect(docker).toHaveBeenCalledWith(['compose', '-f', applianceCompose, 'config', '--format', 'json', '--no-env-resolution', 'ci-hub']);
    expect(docker).toHaveBeenCalledWith([
      'image',
      'inspect',
      '--format',
      '{{index .Config.Labels "computer.ci.hub.private-origin"}}',
      'hub@sha256:123',
    ]);
    expect(readFileSync(applianceCompose, 'utf8')).toBe(migrateHubPublish(TEMPLATE));
    supported = false;
    prepareHubPublish(options);
    expect(readFileSync(applianceCompose, 'utf8')).toBe(migrateHubPublish(TEMPLATE));
  });
});
