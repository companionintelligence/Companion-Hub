/** biome-ignore-all lint/suspicious/noTemplateCurlyInString: ${APP_HOST} is the listing's own template */
import { lookup } from 'node:dns/promises';
import type { AppUrn } from '@ci-hub/common/types';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { McpServerAddressRefusedError, resolveMcpServerUrl } from '../mcp-server-url';

vi.mock('node:dns/promises', () => ({ lookup: vi.fn() }));

const URN = 'mindwtr:ci-marketplace' as AppUrn;
const addresses: Record<string, string | null> = {};
const docker = { getServiceAddressOnAppNetwork: vi.fn(async (_urn: AppUrn, service: string) => addresses[service] ?? null) };
const compose = (content: unknown) => ({ getDockerComposeJson: vi.fn(async () => ({ path: '', content })) }) as never;
const files = compose({
  schemaVersion: 2,
  services: [
    { name: 'mindwtr', image: 'app:1', isMain: true },
    { name: 'Tools_API', image: 'app:1' },
  ],
});
const resolve = (url: string, from = files) => resolveMcpServerUrl(url, URN, from, docker);

describe('resolveMcpServerUrl', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    Object.assign(addresses, { mindwtr: '10.128.20.5', Tools_API: '10.128.20.6' });
    vi.mocked(lookup).mockResolvedValue([{ address: '93.184.216.34', family: 4 }] as never);
  });

  // The Hub is on every app's network, so another app with a service of the same name could answer.
  it.each([
    ['http://mindwtr:8080/mcp', 'http://10.128.20.5:8080/mcp'],
    ['http://${APP_HOST}:8080/mcp?x=1', 'http://10.128.20.5:8080/mcp?x=1'],
    ['http://${APP_HOST}${APP_PORT}/mcp', 'http://10.128.20.5/mcp'],
    ['http://tools_api:9000/', 'http://10.128.20.6:9000/'],
  ])("dials the app's own container for %s", async (url, dialled) => {
    await expect(resolve(url)).resolves.toBe(dialled);
    expect(docker.getServiceAddressOnAppNetwork).toHaveBeenCalledWith(URN, expect.any(String));
    expect(lookup).not.toHaveBeenCalled();
  });

  it('dials an IPv6 address in brackets', async () => {
    addresses.mindwtr = 'fd00::5';
    await expect(resolve('http://mindwtr:8080/mcp')).resolves.toBe('http://[fd00::5]:8080/mcp');
  });

  it.each(['http://mindwtr:8080/mcp', 'http://${APP_HOST}:8080/mcp'])('fails, for now, while the container of %s is not running', async (url) => {
    addresses.mindwtr = null;
    const failure = await resolve(url).catch((err: unknown) => err);
    expect(failure).toBeInstanceOf(Error);
    expect(failure).not.toBeInstanceOf(McpServerAddressRefusedError);
  });

  it('allows a public https server', async () => {
    await expect(resolve('https://mcp.miro.com/')).resolves.toBe('https://mcp.miro.com/');
  });

  it.each([
    'http://gateway:8080/mcp',
    'http://ci-hub:5002/api/mcp',
    'http://127.0.0.1:5002/api/mcp',
    'http://192.168.1.1/',
    'https://192.168.1.1/',
    'https://localhost/',
    'http://mcp.example.com/mcp',
    'https://${APP_HOST}.localhost.example',
    'http://${APP_HOST}.example.com/mcp',
    'http://mindwtr@gateway:8080/mcp',
    'ftp://mcp.example.com/',
    'not a url',
  ])('refuses %s', async (url) => {
    vi.mocked(lookup).mockResolvedValue([{ address: '10.0.0.7', family: 4 }] as never);
    await expect(resolve(url)).rejects.toBeInstanceOf(McpServerAddressRefusedError);
    expect(docker.getServiceAddressOnAppNetwork).not.toHaveBeenCalled();
  });

  it('refuses the app’s own name too when its compose cannot be read, rather than look it up', async () => {
    await expect(resolve('http://mindwtr:8080/mcp', compose(undefined))).rejects.toBeInstanceOf(McpServerAddressRefusedError);
  });

  it('leaves a failed DNS lookup to be tried again', async () => {
    vi.mocked(lookup).mockRejectedValue(Object.assign(new Error('getaddrinfo EAI_AGAIN'), { code: 'EAI_AGAIN' }));
    await expect(resolve('https://mcp.miro.com/')).rejects.toThrow('EAI_AGAIN');
  });
});
