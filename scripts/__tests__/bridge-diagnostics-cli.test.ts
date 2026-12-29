import { beforeEach, describe, expect, it, vi } from 'vitest';
import { copiedCommandFolder } from './docker-cp-archive';

const spawnSync = vi.fn();
const parseEnvFile = vi.fn();

/** Ports considered to have a listener on the host. Keeps the suite off the real network. */
let listeningHostPorts = new Set<number>();

vi.mock('node:child_process', () => ({
  spawnSync: (...args: unknown[]) => spawnSync(...args),
}));

vi.mock('../env-file', () => ({
  parseEnvFile: (...args: unknown[]) => parseEnvFile(...args),
}));

vi.mock('node:net', () => {
  class FakeSocket {
    private handlers = new Map<string, () => void>();
    setTimeout() {}
    destroy() {}
    once(event: string, handler: () => void) {
      this.handlers.set(event, handler);
      return this;
    }
    connect(port: number) {
      const event = listeningHostPorts.has(port) ? 'connect' : 'error';
      queueMicrotask(() => this.handlers.get(event)?.());
      return this;
    }
  }
  return { default: { Socket: FakeSocket }, Socket: FakeSocket };
});

const { formatBridgeLines, resolveBridgeServices, resolveHubContainerCidr, runBridgeDoctorSection } = await import('../bridge-diagnostics-cli');

/** Route each `docker ...` invocation to a canned result keyed by the first arg. */
function mockDocker(handlers: { inspect?: string; exec?: (script: string) => number; ps?: string }) {
  spawnSync.mockImplementation((_command: string, args: string[]) => {
    if (args[0] === 'ps') return { status: 0, stdout: handlers.ps ?? '' };
    if (args[0] === 'inspect') return { status: handlers.inspect ? 0 : 1, stdout: handlers.inspect ?? '' };
    if (args[0] === 'exec') {
      const script = String(args[args.length - 1]);
      // The dns lookup probe prints the gateway; the net.connect probe prints the code it exits with.
      if (script.includes('dns')) return { status: 0, stdout: '172.17.0.1' };
      const code = handlers.exec ? handlers.exec(script) : 10;
      return { status: code, stdout: String(code) };
    }
    return { status: 1, stdout: '' };
  });
}

/** What `docker cp <container>:<dir> -` returns for the folder a probe run detached leaves: out, err and its exit status. */
function copiedProbeFolder(dir: string, code: number, out = String(code)): Buffer {
  return copiedCommandFolder(dir, out, code);
}

describe('bridge-diagnostics-cli', () => {
  beforeEach(() => {
    spawnSync.mockReset();
    parseEnvFile.mockReset();
    parseEnvFile.mockReturnValue({});
    listeningHostPorts = new Set();
  });

  describe('resolveBridgeServices', () => {
    it('falls back to stock ports for the services the Hub dials when the env file has none', () => {
      expect(resolveBridgeServices('.env.prod')).toEqual([
        { label: 'Ollama', port: 11434 },
        { label: 'vLLM', port: 8000 },
        { label: 'Lemonade', port: 13305 },
      ]);
    });

    // Regression (CI-Hub#1695): an unset engine URL fell back to a stock port, which on a desktop Hub can
    // be Traefik's dashboard (8080), and doctor failed a healthy Hub over an engine nobody had set up.
    it('leaves out an engine whose URL is unset or blank', () => {
      parseEnvFile.mockReturnValue({ OMLX_URL: '   ' });
      const labels = resolveBridgeServices('.env.prod').map((service) => service.label);
      expect(labels).not.toContain('oMLX');
      expect(resolveBridgeServices('.env.prod')).toHaveLength(3);
    });

    it('checks oMLX when its URL is set, at the port that URL names', () => {
      parseEnvFile.mockReturnValue({ OMLX_URL: 'http://host.docker.internal:8010' });
      const services = resolveBridgeServices('.env.prod');
      expect(services).toContainEqual({ label: 'oMLX', port: 8010 });
      expect(services).toHaveLength(4);
    });

    it('no longer reads the retired runners URLs, which the Hub does not dial', () => {
      parseEnvFile.mockReturnValue({
        MTPLX_URL: 'http://host.docker.internal:8010',
        DSPARK_URL: 'http://host.docker.internal:9090',
        SPECULATIVE_INFERENCE_URL: 'http://host.docker.internal:8020',
      });
      expect(resolveBridgeServices('.env.prod')).toHaveLength(3);
    });

    it('reads engine ports but excludes the published Hub API port', () => {
      parseEnvFile.mockReturnValue({
        API_PORT: '5999',
        OLLAMA_URL: 'http://host.docker.internal:12000',
      });

      const services = resolveBridgeServices('.env.prod');
      expect(services.map((service) => service.port)).not.toContain(5999);
      expect(services).toContainEqual({ label: 'Ollama', port: 12000 });
    });

    it('reads the oMLX port from a URL-shaped OMLX_URL, and falls back to 8000 when the URL names none', () => {
      parseEnvFile.mockReturnValue({ OMLX_URL: 'http://host.docker.internal:9090' });
      expect(resolveBridgeServices('.env.prod')).toContainEqual({ label: 'oMLX', port: 9090 });
      parseEnvFile.mockReturnValue({ OMLX_URL: 'http://mac-studio.lan' });
      expect(resolveBridgeServices('.env.prod')).toContainEqual({ label: 'oMLX', port: 8000 });
    });

    it('falls back when a port is out of range rather than handing net.connect a bad port', () => {
      parseEnvFile.mockReturnValue({ OLLAMA_URL: 'http://host.docker.internal:99999' });
      expect(resolveBridgeServices('.env.prod')[0]).toEqual({ label: 'Ollama', port: 11434 });
    });
  });

  describe('resolveHubContainerCidr', () => {
    it('derives the container network from its address and prefix', () => {
      mockDocker({ inspect: '172.18.0.7/16' });
      expect(resolveHubContainerCidr()).toBe('172.18.0.0/16');
    });

    it('handles a /24 app network', () => {
      mockDocker({ inspect: '10.128.12.5/24' });
      expect(resolveHubContainerCidr()).toBe('10.128.12.0/24');
    });

    it('returns undefined when inspect fails or output is malformed', () => {
      mockDocker({});
      expect(resolveHubContainerCidr()).toBeUndefined();
      mockDocker({ inspect: 'garbage' });
      expect(resolveHubContainerCidr()).toBeUndefined();
    });
  });

  describe('formatBridgeLines', () => {
    it('omits services that are not listening on the host', () => {
      const lines = formatBridgeLines([
        { label: 'Ollama', port: 11434, hostReachable: true, containerReachable: true, verdict: 'ok' },
        { label: 'vLLM', port: 8000, hostReachable: false, containerReachable: false, verdict: 'absent' },
      ]);
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain('Ollama');
    });

    it('marks a filtered port as blocked and says it answers on the host', () => {
      const [line] = formatBridgeLines([{ label: 'Ollama', port: 11434, hostReachable: true, containerReachable: false, verdict: 'filtered' }]);
      expect(line).toContain('BLOCKED');
      expect(line).toContain('answers on the host but not from the Hub container');
    });

    // A refusal is an instant RST, so it proves the bridge works. Labelling it
    // BLOCKED would send the operator after a firewall rule that cannot help.
    it('distinguishes a refused port from a filtered one', () => {
      const [line] = formatBridgeLines([{ label: 'Ollama', port: 11434, hostReachable: true, containerReachable: false, verdict: 'refused' }]);
      expect(line).toContain('REFUSED');
      expect(line).toContain('loopback only');
      expect(line).not.toContain('BLOCKED');
    });
  });

  describe('runBridgeDoctorSection', () => {
    it.each([5002, 5999])('leaves the loopback Hub API on %i private even if an engine URL names its port', async (port) => {
      parseEnvFile.mockReturnValue({ API_PORT: String(port), OMLX_URL: `http://host.docker.internal:${port}` });
      listeningHostPorts = new Set([port]);
      mockDocker({ ps: 'ci-hub', inspect: '172.18.0.7/16', exec: () => 11 });

      const section = await runBridgeDoctorSection('.env.prod');
      expect(section.issueCount).toBe(0);
      expect(section.remediationCommands).toEqual([]);
      expect(section.lines.join('\n')).not.toContain('Rebind');
    });

    it('skips cleanly when the Hub container is not running', async () => {
      mockDocker({ ps: '' });
      const section = await runBridgeDoctorSection('.env.prod');
      expect(section.issueCount).toBe(0);
      expect(section.lines[0]).toContain('Hub container not running');
    });

    it('reports no issues when nothing is listening on the host', async () => {
      // No host listeners → every service is 'absent', so there is nothing to blame.
      mockDocker({ ps: 'ci-os-hub' });
      const section = await runBridgeDoctorSection('.env.prod');
      expect(section.issueCount).toBe(0);
      expect(section.remediationCommands).toEqual([]);
    });

    it('reports ok when the container can reach every listening host service', async () => {
      listeningHostPorts = new Set([11434]);
      mockDocker({ ps: 'ci-os-hub', inspect: '172.18.0.7/16', exec: () => 0 });

      const section = await runBridgeDoctorSection('.env.prod');
      expect(section.issueCount).toBe(0);
      expect(section.lines[0]).toContain('ok');
      expect(section.remediationCommands).toEqual([]);
    });

    // The desktop Hub as reported in CI-Hub#1695: Traefik publishes its dashboard on 8080, the host
    // probe connects through docker-proxy, and the container probe is refused.
    it("does not fail a healthy Hub over Traefik's dashboard port when no engine URL names it", async () => {
      listeningHostPorts = new Set([5002, 11434, 8080]);
      mockDocker({ ps: 'ci-hub', inspect: '172.18.0.7/16', exec: (script) => (script.includes('s.connect(8080,') ? 11 : 0) });

      const section = await runBridgeDoctorSection('.env.prod');
      expect(section.failureCount).toBe(0);
      expect(section.issueCount).toBe(0);
      expect(section.lines[0]).toContain('ok');
      expect(section.lines.join('\n')).not.toContain('oMLX');
    });

    it('still checks an oMLX server whose URL is set', async () => {
      parseEnvFile.mockReturnValue({ OMLX_URL: 'http://host.docker.internal:8080' });
      listeningHostPorts = new Set([8080]);
      mockDocker({ ps: 'ci-hub', inspect: '172.18.0.7/16', exec: () => 11 });

      const section = await runBridgeDoctorSection('.env.prod');
      expect(section.failureCount).toBe(1);
      expect(section.lines.join('\n')).toContain('oMLX');
    });

    // The core case: the service answers on the host but not from the container.
    // That asymmetry is only visible from inside the container, which is why the
    // check exists at all.
    it('flags a host-reachable but container-unreachable port and emits the fix', async () => {
      listeningHostPorts = new Set([11434, 5002]);
      mockDocker({ ps: 'ci-os-hub', inspect: '172.18.0.7/16', exec: () => 10 });

      const section = await runBridgeDoctorSection('.env.prod');
      expect(section.issueCount).toBe(1);
      expect(section.remediationCommands).toEqual(['sudo ufw allow from 172.18.0.0/16 to 172.17.0.1 port 11434 proto tcp']);
      expect(section.lines.join('\n')).toContain('the services themselves are running');
    });

    it('still explains the problem when the rule addresses cannot be derived', async () => {
      listeningHostPorts = new Set([11434]);
      mockDocker({ ps: 'ci-os-hub', exec: () => 10 });

      const section = await runBridgeDoctorSection('.env.prod');
      expect(section.issueCount).toBe(1);
      expect(section.remediationCommands).toEqual([]);
      expect(section.lines.join('\n')).toContain('Allow the Hub container network to reach the host gateway');
    });

    // Regression: a service bound to 127.0.0.1 (Ollama's default) answers the
    // host probe and refuses over the bridge. That is a bind problem, and a ufw
    // rule cannot fix it — so it must not be reported as a firewall block.
    it('reports a loopback-bound service as refused, not as a firewall block', async () => {
      listeningHostPorts = new Set([11434]);
      mockDocker({ ps: 'ci-os-hub', inspect: '172.18.0.7/16', exec: () => 11 });

      const section = await runBridgeDoctorSection('.env.prod');
      const text = section.lines.join('\n');
      expect(section.issueCount).toBe(1);
      expect(section.remediationCommands).toEqual([]);
      expect(text).toContain('bound to loopback');
      expect(text).toContain('OLLAMA_HOST=0.0.0.0');
      expect(text).not.toContain('A host firewall is dropping these');
      expect(text).not.toContain('sudo ufw allow');
    });

    // Through the Docker engine the desktop app runs in WSL2, `docker exec` exits 0 and prints nothing
    // whatever the probe found, so every listening service read as reachable from the container.
    it('reads the verdict back with docker cp when docker exec loses it, instead of calling the port reachable', async () => {
      listeningHostPorts = new Set([11434]);
      spawnSync.mockImplementation((_command: string, args: string[]) => {
        if (args[0] === 'ps') return { status: 0, stdout: 'ci-os-hub' };
        if (args[0] === 'inspect') return { status: 0, stdout: '172.18.0.7/16' };
        if (args[0] === 'cp') return { status: 0, stdout: copiedProbeFolder(String(args[1]).split('/').pop() ?? '', 11) };
        return { status: 0, stdout: '' };
      });

      const section = await runBridgeDoctorSection('.env.prod');
      expect(section.lines[0]).not.toMatch(/\bok\b/);
      expect(section.lines.join('\n')).toContain('bound to loopback');
    });

    it('sends the later probes and the gateway lookup straight to docker cp once docker exec lost one answer', async () => {
      listeningHostPorts = new Set([11434, 13305]);
      const scriptByDir = new Map<string, string>();
      spawnSync.mockImplementation((_command: string, args: string[]) => {
        if (args[0] === 'ps') return { status: 0, stdout: 'ci-os-hub' };
        if (args[0] === 'inspect') return { status: 0, stdout: '172.18.0.7/16' };
        if (args[0] === 'exec' && args[1] === '-d' && args[3] === 'sh') scriptByDir.set(String(args[7]), String(args.at(-1)));
        if (args[0] === 'cp') {
          const dir = String(args[1]).slice(String(args[1]).indexOf(':') + 1);
          const name = dir.split('/').pop() ?? '';
          // The gateway lookup prints the address; both ports time out from the container.
          return {
            status: 0,
            stdout: scriptByDir.get(dir)?.includes('dns') ? copiedProbeFolder(name, 0, '172.17.0.1\n') : copiedProbeFolder(name, 10),
          };
        }
        return { status: 0, stdout: '' };
      });

      const section = await runBridgeDoctorSection('.env.prod');

      expect(section.remediationCommands).toEqual([
        'sudo ufw allow from 172.18.0.0/16 to 172.17.0.1 port 11434 proto tcp',
        'sudo ufw allow from 172.18.0.0/16 to 172.17.0.1 port 13305 proto tcp',
      ]);
      // Only the first probe tried a plain docker exec.
      const plainExecs = (spawnSync.mock.calls as unknown[][]).filter(
        ([, args]) => (args as string[])[0] === 'exec' && (args as string[])[1] !== '-d',
      );
      expect(plainExecs).toHaveLength(1);
    });

    it('points at the missing host-gateway mapping when the name does not resolve', async () => {
      listeningHostPorts = new Set([11434]);
      mockDocker({ ps: 'ci-os-hub', inspect: '172.18.0.7/16', exec: () => 12 });

      const section = await runBridgeDoctorSection('.env.prod');
      expect(section.issueCount).toBe(1);
      expect(section.lines.join('\n')).toContain('extra_hosts');
      expect(section.remediationCommands).toEqual([]);
    });

    // Regression: `docker exec` exits 1 when the daemon rejects the call (the
    // container stopped after the running-check), and node exits 1 on an
    // uncaught exception. Neither tested the bridge, so neither may surface as
    // `filtered` — that is the verdict that tells the operator to open a port.
    it('does not read a failed probe as a firewall block', async () => {
      listeningHostPorts = new Set([11434]);
      mockDocker({ ps: 'ci-os-hub', inspect: '172.18.0.7/16', exec: () => 1 });

      const section = await runBridgeDoctorSection('.env.prod');
      const text = section.lines.join('\n');
      // Counted so the doctor box warns, but reported as unverified rather than
      // blocked — and the header must not claim `ok` for a check that never ran.
      expect(section.issueCount).toBe(1);
      expect(section.lines[0]).toContain('1 unverified');
      expect(section.lines[0]).not.toMatch(/\bok\b/);
      expect(section.remediationCommands).toEqual([]);
      expect(text).toContain('the container probe did not complete');
      expect(text).toContain('they were NOT checked');
      expect(text).not.toContain('A host firewall is dropping these');
      expect(text).not.toContain('sudo ufw allow');
    });
  });
});
