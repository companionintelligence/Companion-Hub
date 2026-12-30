import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { isIPv4 } from 'node:net';
import { hostname, networkInterfaces } from 'node:os';
import { resolve } from 'node:path';

const LOOPBACK = '127.0.0.1';
type Env = Record<string, string | undefined>;
type Docker = (args: string[]) => string;

function dockerRunner(env: Env, cwd?: string): Docker {
  return (args) => {
    const result = spawnSync('docker', args, { env: { ...process.env, ...env }, cwd, timeout: 5000, encoding: 'utf8' });
    return result.status === 0 ? result.stdout.trim() : '';
  };
}

/** Only the local Linux kernel's actual Tailscale interface can add a second publish.
 * An inherited variable, remote context, or Docker Desktop VM cannot vouch for that bind. */
export function hubTailnetIp(
  env: Env = process.env,
  docker = dockerRunner(env),
  platform = process.platform,
  addresses = () => networkInterfaces().tailscale0?.map((item) => item.address),
): string {
  if (platform !== 'linux') return LOOPBACK;
  const ip = addresses()?.find((address) => {
    const [first, second = -1] = address.split('.').map(Number);
    return isIPv4(address) && first === 100 && second >= 64 && second <= 127;
  });
  if (!ip) return LOOPBACK;
  const endpoint = (!env.DOCKER_CONTEXT && env.DOCKER_HOST) || docker(['context', 'inspect', '--format', '{{.Endpoints.docker.Host}}']);
  if (!/^unix:\/\/(?:\/var)?\/run\/(?:user\/\d+\/)?docker\.sock$/.test(endpoint)) return LOOPBACK;
  if (env.CI_HUB_DOCKER_HOST && env.CI_HUB_DOCKER_HOST !== endpoint) return LOOPBACK;
  return docker(['info', '--format', '{{.Name}}']) === hostname() ? ip : LOOPBACK;
}

const OLD = `      - "\${API_PORT:-5002}:5002"`;
const LOCAL = `      - "127.0.0.1:\${API_PORT:-5002}:5002"`;
const PRIVATE = `      - "\${HUB_TAILNET_IP:-127.0.0.1}:\${API_PORT:-5002}:5002"`;

/** Change only the single shipped Hub port in a seeded appliance. Leave custom mappings alone. */
export function migrateHubPublish(compose: string): string {
  const lines = compose.split('\n');
  const i = lines.findIndex((line) => line.trimEnd() === OLD);
  if (i < 2 || lines[i - 1]?.trimEnd() !== '    ports:' || lines[i + 1]?.trimEnd() !== '    healthcheck:') return compose;
  const service = lines
    .slice(0, i)
    .reverse()
    .find((line) => /^ {2}[^\s#]/.test(line));
  if (service?.trimEnd() !== '  ci-hub:') return compose;
  const cr = lines[i]?.endsWith('\r') ? '\r' : '';
  lines.splice(i, 1, LOCAL + cr, PRIVATE + cr);
  return lines.join('\n');
}

/** Pin both copies for later in-container updates. Replace even exported or duplicate
 * stale addresses without reserialising secrets, comments or line endings elsewhere. */
function saveAddress(file: string, ip: string) {
  if (!existsSync(file) || !lstatSync(file).isFile()) return;
  const old = readFileSync(file, 'utf8');
  const key = /^[ \t]*(?:export[ \t]+)?HUB_TAILNET_IP[ \t]*=[^\r\n]*/gm;
  const line = `HUB_TAILNET_IP=${ip}`;
  const nl = old.includes('\r\n') ? '\r\n' : '\n';
  const next = key.test(old) ? old.replace(key, line) : old + (old && !old.endsWith('\n') ? nl : '') + line + nl;
  if (next !== old) {
    const staged = `${file}.publish-${process.pid}`;
    writeFileSync(staged, next, { mode: 0o600, flag: 'wx' });
    renameSync(staged, file);
  }
}

/** Run after pull and before up. Older images still need the host gateway, so inspect
 * the image Compose will actually start. Never rewrite a source checkout or an overlay. */
export function prepareHubPublish(input: {
  env: Env;
  envFiles: string[];
  cwd: string;
  applianceCompose?: string;
  composeArgs?: string[];
  docker?: Docker;
}): { HUB_TAILNET_IP: string } {
  const { env, cwd, applianceCompose, composeArgs } = input;
  const docker = input.docker ?? dockerRunner(env, cwd);
  const ip = hubTailnetIp({ ...process.env, ...env }, docker);
  for (const file of new Set(input.envFiles)) saveAddress(resolve(cwd, file), ip);
  if (applianceCompose && composeArgs && existsSync(applianceCompose) && lstatSync(applianceCompose).isFile()) {
    const current = readFileSync(applianceCompose, 'utf8');
    const next = migrateHubPublish(current);
    if (next !== current) {
      // --images lists dependencies too, in no guaranteed order. Keep the
      // resolved model private and inspect only this service's image.
      const model = docker([...composeArgs, 'config', '--format', 'json', '--no-env-resolution', 'ci-hub']);
      let image: unknown;
      try {
        image = model && JSON.parse(model)?.services?.['ci-hub']?.image;
      } catch {
        // The parse error can include credentials from the Compose model.
        throw new Error('Docker Compose returned an unreadable model. The installed Hub port mapping was not changed.');
      }
      if (
        typeof image === 'string' &&
        image &&
        docker(['image', 'inspect', '--format', '{{index .Config.Labels "computer.ci.hub.private-origin"}}', image]) === '1'
      ) {
        const staged = `${applianceCompose}.publish-${process.pid}`;
        writeFileSync(staged, next, { mode: lstatSync(applianceCompose).mode, flag: 'wx' });
        renameSync(staged, applianceCompose);
      }
    }
  }
  return { HUB_TAILNET_IP: ip };
}
