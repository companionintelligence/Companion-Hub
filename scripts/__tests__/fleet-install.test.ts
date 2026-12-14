/**
 * Fleet install and update script generation.
 *
 * These build shell that runs as root on other people's machines, so the tests are about what the
 * scripts must never do as much as what they do. Every case is a failure this fleet has actually
 * seen.
 */

import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  bringUpScript,
  claimHubScript,
  describeStepFailure,
  joinPoolApprovalHint,
  joinPoolScript,
  nodePortalUrlScript,
  portalOriginMismatch,
  pullModelScript,
  shouldAdoptExistingCihub,
  updateHubScript,
} from '../lib/fleet-install.js';

describe('shouldAdoptExistingCihub', () => {
  it('adopts a present cihub when nothing better is on offer, and says the versions were not compared', () => {
    expect(shouldAdoptExistingCihub({ present: true, version: '0.2.55' })).toMatchObject({ adopt: true, compared: false });
    // `latest` is the flag's default, not a version: a July 0.2.36 was adopted against it on
    // 2026-09-20 with a current release in hand. It must read as "unknown", never as "newer".
    expect(shouldAdoptExistingCihub({ present: true, version: '0.2.36' }, 'latest')).toMatchObject({ adopt: true, compared: false });
    expect(shouldAdoptExistingCihub({ present: true }, 'latest')).toMatchObject({ adopt: true, compared: false, why: 'already installed' });
  });

  it('replaces one that is older than what this run would install', () => {
    // A 0.2.55 from August drove a fresh install on 2026-09-18 and ran `up` against service names
    // that no longer existed. "Present" is not "usable".
    expect(shouldAdoptExistingCihub({ present: true, version: '0.2.55' }, 'v0.2.72')).toMatchObject({ adopt: false, compared: true });
    expect(shouldAdoptExistingCihub({ present: true, version: '0.2.72' }, 'v0.2.72')).toMatchObject({ adopt: true, compared: true });
    expect(shouldAdoptExistingCihub({ present: true, version: '0.2.80' }, 'v0.2.72')).toMatchObject({ adopt: true, compared: true });
  });

  it('replaces one whose version cannot be read, rather than guessing', () => {
    expect(shouldAdoptExistingCihub({ present: true }, 'v0.2.72')).toMatchObject({ adopt: false, compared: false });
    expect(shouldAdoptExistingCihub({ present: false }, 'v0.2.72')).toMatchObject({ adopt: false, compared: false });
  });
});

describe('describeStepFailure', () => {
  it('prefers the line that explains the failure over the last line of compose noise', () => {
    const out = [
      'Container ci-hub Started',
      '┌─ Pairing failed ─┐',
      '  That device is already paired. Send its current device key to re-pair it.',
      '└──┘',
      'Container traefik Started',
    ].join('\n');
    const detail = describeStepFailure(out, '');
    expect(detail).toContain('Pairing failed');
    expect(detail).toContain('already paired');
    expect(detail).not.toMatch(/^Container traefik Started/);
  });

  it('falls back to the tail when nothing looks like an explanation', () => {
    expect(describeStepFailure('one\ntwo\nthree\nfour', '')).toBe('two | three | four');
  });

  it('reads stderr first, where hub-up-failed markers go', () => {
    expect(
      describeStepFailure('Container traefik Started', 'hub-up-failed: nothing answered http://127.0.0.1:5003/api/registration/phase after cihub up'),
    ).toContain('hub-up-failed');
  });

  it('never returns an empty reason when it knows how the step ended', () => {
    // `✗ install cihub (0s) — ` on 2026-09-20: the script exited 0 before its first echo, so there was
    // nothing to quote and the line said nothing. The exit code is always something to say.
    expect(describeStepFailure('', '', { code: 0, marker: 'cihub-installed' })).toBe(
      'exited 0 without printing cihub-installed: nothing on stdout or stderr',
    );
    expect(describeStepFailure('', '', { code: 1, marker: 'cihub-installed' })).toBe('exited 1 with nothing on stdout or stderr');
    expect(describeStepFailure('', '', { code: null, marker: 'cihub-installed' })).toBe('killed before it printed anything');
    // Output but no marker on an exit 0 is the same shape with more to show; the shape is still named.
    expect(describeStepFailure('Container traefik Started', '', { code: 0, marker: 'hub-up-complete' })).toBe(
      'exited 0 without printing hub-up-complete: Container traefik Started',
    );
    // A non-zero exit with something to quote quotes it, as before.
    expect(describeStepFailure('', 'no passwordless sudo to install into /usr/local/bin', { code: 1, marker: 'cihub-installed' })).toBe(
      'no passwordless sudo to install into /usr/local/bin',
    );
  });
});

describe('bringUpScript', () => {
  it('passes the password through the environment, never on a command line', () => {
    // argv is visible in `ps` to every user on the box.
    const script = bringUpScript('hunter2hunter2', 'ABC123');
    expect(script).toContain("export CIHUB_POSTGRES_PASSWORD='hunter2hunter2'");
    expect(script).not.toMatch(/cihub up[^\n]*hunter2/);
  });

  it('always passes --code, because register hangs on a prompt without it', () => {
    expect(bringUpScript('pw12345678', 'ABC123')).toContain("cihub register --code 'ABC123'");
  });

  it('verifies registration state rather than trusting the command, and fails on silence', () => {
    // register exited 0 on every failure until recently; the state check is the real evidence.
    // A heal once moved API_PORT to 5003; the probe was silent and the step still said done.
    const script = bringUpScript('pw12345678', 'ABC123');
    expect(script).toContain('/api/registration/phase');
    expect(script).toContain('^API_PORT=');
    expect(script).toMatch(/\[ -n "\$phase" \] \|\| \{ echo "hub-up-failed/);
    expect(script).toContain('"registered":true');
    expect(script).not.toContain('|| true\n');
  });

  it('escapes a quote in either secret rather than breaking out of the string', () => {
    const script = bringUpScript("pass'word12", "AB'123");
    expect(script).toContain("'pass'\\''word12'");
    expect(script).toContain("'AB'\\''123'");
  });
});

/**
 * The script run for real in bash, with `cihub` and `curl` stubbed on PATH and a node's env file in a
 * temporary HOME. On 2026-09-26 core-6 and fzzy said only "nothing answered …/registration/phase";
 * the ci-hub:0.2.70 and ci-hub:0.2.61 their fresh installs had been seeded with were the whole story
 * and appeared nowhere in the run.
 */
describe('bringUpScript on a node', () => {
  const tempDirs: string[] = [];
  afterEach(() => {
    for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  /**
   * `probes` is what the Hub answers the pre-register probe with, one HTTP status per try (the last
   * one repeats): `000` is nothing listening yet, `404` a Hub without the route. `phase` is the body
   * the check after `register` reads.
   */
  function runOnNode(opts: {
    image?: string;
    probes?: string[];
    phase: string;
    desktopRunning?: boolean;
    /** The node's env file before `cihub up`, after its API_PORT/CI_HUB_IMAGE lines; `null` is a node with none yet. */
    envExtra?: string | null;
    /** The Portal the code was minted on, handed to `bringUpScript`. */
    portalOrigin?: string;
    /** Stand in for a `cihub` older than seeding from CI_CLOUD_URL: its seed writes production whatever it is given. */
    seedIgnoresCloudUrl?: boolean;
  }) {
    const home = mkdtempSync(join(tmpdir(), 'bringup-home-'));
    const bin = mkdtempSync(join(tmpdir(), 'bringup-bin-'));
    tempDirs.push(home, bin);
    const dataDir = join(home, '.local', 'share', 'companion-hub');
    mkdirSync(dataDir, { recursive: true });
    const envPath = join(dataDir, '.env.dev');
    if (opts.envExtra !== null) {
      writeFileSync(envPath, `API_PORT=5002\n${opts.image ? `CI_HUB_IMAGE=${opts.image}\n` : ''}${opts.envExtra ?? ''}`);
    }
    writeFileSync(join(home, 'probes'), `${(opts.probes ?? ['200']).join('\n')}\n`);
    if (opts.seedIgnoresCloudUrl) writeFileSync(join(home, 'seed-ignores-cloud-url'), '');
    // Every call is recorded with the CI_CLOUD_URL it saw, so a test can say whether `register` ever
    // ran — that is the code spent — and what `up` was told. `up` on a node with no env file seeds
    // one as `seedApplianceInstall` does: CI_CLOUD_URL when it is set, else production.
    writeFileSync(
      join(bin, 'cihub'),
      [
        '#!/bin/sh',
        'echo "$* CI_CLOUD_URL=${CI_CLOUD_URL-unset}" >> "$HOME/cihub-calls"',
        'env_dev="$HOME/.local/share/companion-hub/.env.dev"',
        'if [ "$1" = up ] && [ ! -f "$env_dev" ]; then',
        '  url="${CI_CLOUD_URL:-https://hub.ci.computer}"; [ ! -f "$HOME/seed-ignores-cloud-url" ] || url=https://hub.ci.computer',
        '  echo "API_PORT=5002" > "$env_dev"; echo "CI_CLOUD_URL=$url" >> "$env_dev"',
        'fi',
        'exit 0',
        '',
      ].join('\n'),
      { mode: 0o755 },
    );
    writeFileSync(
      join(bin, 'curl'),
      [
        '#!/bin/sh',
        'case "$*" in',
        // The probe: answer with the next status in the list, and keep repeating the last one.
        '  *http_code*) n=$(cat "$HOME/probe-count" 2>/dev/null || echo 0); n=$((n + 1)); echo "$n" > "$HOME/probe-count"',
        '    s=$(sed -n "${n}p" "$HOME/probes"); [ -n "$s" ] || s=$(tail -1 "$HOME/probes"); printf \'%s\' "$s" ;;',
        `  *) printf '%s' '${opts.phase}' ;;`,
        'esac',
        '',
      ].join('\n'),
      { mode: 0o755 },
    );
    writeFileSync(join(bin, 'sleep'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    // Stubbed either way, so whatever runs on the machine running the test cannot answer for the node.
    writeFileSync(join(bin, 'pgrep'), `#!/bin/sh\nexit ${opts.desktopRunning ? 0 : 1}\n`, { mode: 0o755 });
    const res = spawnSync('bash', ['-c', bringUpScript('pw12345678', 'ABC123', opts.portalOrigin)], {
      encoding: 'utf8',
      env: { PATH: `${bin}:${process.env.PATH ?? ''}`, HOME: home },
    });
    const calls = existsSync(join(home, 'cihub-calls')) ? readFileSync(join(home, 'cihub-calls'), 'utf8') : '';
    const probeCount = existsSync(join(home, 'probe-count')) ? Number(readFileSync(join(home, 'probe-count'), 'utf8').trim()) : 0;
    const up = calls.split('\n').find((line) => line.startsWith('up '));
    return {
      home,
      code: res.status,
      out: res.stdout,
      err: res.stderr,
      registered: calls.includes('register'),
      probeCount,
      /** The CI_CLOUD_URL `cihub up` ran with (`unset` when none), or undefined when `up` never ran. */
      upCloudUrl: up?.match(/CI_CLOUD_URL=(\S*)$/)?.[1],
      envAfter: existsSync(envPath) ? readFileSync(envPath, 'utf8') : undefined,
    };
  }

  it('names the image on the failure line when the Hub never answers — the 0.2.70 core-6 was seeded with', () => {
    const image = 'ghcr.io/companionintelligence/ci-hub:0.2.70';
    const res = runOnNode({ image, probes: ['000'], phase: '' });
    expect(res.code).toBe(1);
    const line = describeStepFailure(res.out, res.err, { code: res.code, marker: 'hub-up-complete' });
    expect(line).toContain('nothing answered');
    expect(line).toContain(`CI_HUB_IMAGE=${image}`);
    expect(res.probeCount).toBe(60);
  });

  it('core-6 and fzzy: a Hub without /api/registration/phase fails before register, so the code is not spent', () => {
    // On 2026-09-26 both nodes ran `register` against 0.2.70 and 0.2.61 Hubs, Portal accepted the
    // codes, and the check after it found nothing to read. Each code was gone, and each Portal device
    // needed a replacement.
    const image = 'ghcr.io/companionintelligence/ci-hub:0.2.61';
    const res = runOnNode({ image, probes: ['404'], phase: '' });
    expect(res.code).toBe(1);
    expect(res.registered).toBe(false);
    const line = describeStepFailure(res.out, res.err, { code: res.code, marker: 'hub-up-complete' });
    expect(line).toContain('has no /api/registration/phase');
    expect(line).toContain('the pairing code was not sent');
    expect(line).toContain(`CI_HUB_IMAGE=${image}`);
    // A 404 is an answer: the step does not sit out the rest of the wait.
    expect(res.probeCount).toBe(1);
  });

  it('never sends the code to a Hub that has not answered, and says so', () => {
    const res = runOnNode({ probes: ['000'], phase: '' });
    expect(res.registered).toBe(false);
    expect(res.err).toContain('the pairing code was not sent');
  });

  it('waits for a Hub that is still starting, then registers it once', () => {
    // `cihub up --detached` returns before the Hub listens; the probe must not fail on that alone.
    const res = runOnNode({ probes: ['000', '000', '200'], phase: '{"registered":true}' });
    expect(res.code).toBe(0);
    expect(res.probeCount).toBe(3);
    expect(res.registered).toBe(true);
  });

  it('still fails a Hub that answered before register and not after it', () => {
    const res = runOnNode({ probes: ['200'], phase: '' });
    expect(res.code).toBe(1);
    expect(res.registered).toBe(true);
    expect(res.err).toContain('after cihub register');
  });

  it('names the image on the success line, which is the last line of the output', () => {
    const image = 'ghcr.io/companionintelligence/ci-hub:latest';
    const res = runOnNode({ image, phase: '{"registered":true}' });
    expect(res.code).toBe(0);
    expect(res.out.trim().split('\n').at(-1)).toBe(`hub-up-complete (CI_HUB_IMAGE=${image})`);
  });

  it('says unset rather than printing an empty pin', () => {
    const res = runOnNode({ phase: '{"registered":true}' });
    expect(res.out.trim().split('\n').at(-1)).toBe('hub-up-complete (CI_HUB_IMAGE=unset)');
  });

  it('names a running desktop app on either line, since it rewrites the pin on its next Hub start', () => {
    // core-6: the 0.2.70 app's watchdog started the Hub eight seconds after the seed, from its own build.
    const image = 'ghcr.io/companionintelligence/ci-hub:0.2.70';
    const failed = runOnNode({ image, probes: ['404'], phase: '', desktopRunning: true });
    const line = describeStepFailure(failed.out, failed.err, { code: failed.code, marker: 'hub-up-complete' });
    expect(line).toContain('companion-hub desktop app is running');
    expect(line).toContain(`CI_HUB_IMAGE=${image}`);

    const ok = runOnNode({ image, phase: '{"registered":true}', desktopRunning: true });
    const last = ok.out.trim().split('\n').at(-1) ?? '';
    expect(last.startsWith(`hub-up-complete (CI_HUB_IMAGE=${image}; a companion-hub desktop app is running`)).toBe(true);
  });

  const DEV_PORTAL = 'https://hub.companionintelligence.com';

  it('2026-09-28: seeds a wiped node against the Portal its code was minted on, and registers it', () => {
    // Sixteen wiped nodes, codes minted on the dev Portal: every fresh `cihub up` seeded production,
    // and the check after it stopped the node with portal-mismatch, so none of them could come up.
    const res = runOnNode({ envExtra: null, portalOrigin: `${DEV_PORTAL}/`, phase: '{"registered":true}' });
    expect(res.upCloudUrl).toBe(DEV_PORTAL);
    expect(res.envAfter).toContain(`CI_CLOUD_URL=${DEV_PORTAL}\n`);
    expect(res.err).not.toContain('portal-mismatch');
    expect(res.code).toBe(0);
    expect(res.registered).toBe(true);
  });

  it('refuses an installed Hub that pairs against another Portal before `cihub up`, and leaves its Portal alone', () => {
    const res = runOnNode({ envExtra: 'CI_CLOUD_URL=https://hub.ci.computer\n', portalOrigin: DEV_PORTAL, phase: '{"registered":true}' });
    expect(res.code).toBe(1);
    const line = describeStepFailure(res.out, res.err, { code: res.code, marker: 'hub-up-complete' });
    expect(line).toContain('portal-mismatch');
    expect(line).toContain('this Hub pairs against https://hub.ci.computer');
    expect(line).toContain(`the code was minted on ${DEV_PORTAL}`);
    expect(line).toContain('cihub up was not run');
    // The way to move it is the operator's, and it is named: a reset node is seeded like a wiped one.
    expect(line).toContain(`cihub reset --yes here and rerun to seed it on ${DEV_PORTAL}`);
    // Nothing restarted, nothing rewritten, and the code is still unspent.
    expect(res.upCloudUrl).toBeUndefined();
    expect(res.envAfter).toContain('CI_CLOUD_URL=https://hub.ci.computer\n');
    expect(res.envAfter).not.toContain(DEV_PORTAL);
    expect(res.registered).toBe(false);
  });

  it('brings up an installed Hub already on the mint Portal, whatever its trailing slash', () => {
    const res = runOnNode({ envExtra: `CI_CLOUD_URL=${DEV_PORTAL}/\n`, portalOrigin: DEV_PORTAL, phase: '{"registered":true}' });
    expect(res.code).toBe(0);
    expect(res.registered).toBe(true);
  });

  it('names a cihub too old to seed from CI_CLOUD_URL when a fresh node still comes up on production', () => {
    const res = runOnNode({ envExtra: null, portalOrigin: DEV_PORTAL, seedIgnoresCloudUrl: true, phase: '{"registered":true}' });
    expect(res.code).toBe(1);
    expect(res.upCloudUrl).toBe(DEV_PORTAL);
    const line = describeStepFailure(res.out, res.err, { code: res.code, marker: 'hub-up-complete' });
    expect(line).toContain('portal-mismatch');
    expect(line).toContain('too old to honour CI_CLOUD_URL');
    // What "install a newer one" takes: fleet install keeps a node's cihub unless the offered one is
    // newer, and a branch build without CI_HUB_BUILD_VERSION reports 0.0.0-dev, older than any
    // release. And this `up` has already seeded the node, so the next run's check before the mint
    // would stop it too. All of it inside the 300 characters `describeStepFailure` keeps.
    expect(line).toContain('CI_HUB_BUILD_VERSION');
    expect(line).toContain('then cihub reset --yes and rerun');
    expect(res.registered).toBe(false);
  });

  it('names a running desktop app when the Portal changed under `cihub up`', () => {
    // Every Hub start it makes rewrites CI_CLOUD_URL to its own build's Portal, as it does CI_HUB_IMAGE.
    const res = runOnNode({ envExtra: null, portalOrigin: DEV_PORTAL, seedIgnoresCloudUrl: true, desktopRunning: true, phase: '' });
    expect(res.code).toBe(1);
    expect(res.err).toContain('rewrites CI_CLOUD_URL to its own Portal');
    expect(res.registered).toBe(false);
  });

  it.each([
    ['before `cihub up`, for an installed Hub on another Portal', { envExtra: 'CI_CLOUD_URL=https://hub.ci.computer\n' }],
    ['after `cihub up`, for a fresh node a too-old cihub seeded', { envExtra: null, seedIgnoresCloudUrl: true }],
  ])('never runs the mint origin as shell in the portal-mismatch line %s', (_when, node) => {
    // The URL parser keeps `$(`, `)` and backticks in a host, and an origin that does not parse is
    // used as given; either way it went into a double-quoted `echo`, where the shell expanded it.
    const res = runOnNode({ ...node, portalOrigin: 'https://hub.example.com$(touch "$HOME/pwned")', phase: '{"registered":true}' });
    expect(res.code).toBe(1);
    expect(res.err).toContain('portal-mismatch');
    expect(res.err).toContain('$(touch "$HOME/pwned")');
    expect(existsSync(join(res.home, 'pwned'))).toBe(false);
    expect(res.registered).toBe(false);
  });

  it('hands `cihub up` no Portal when the caller does not know where the code was minted', () => {
    const res = runOnNode({ envExtra: null, phase: '{"registered":true}' });
    expect(res.upCloudUrl).toBe('unset');
    expect(res.code).toBe(0);
  });
});

describe('portalOriginMismatch', () => {
  it('passes when the node talks to the Portal the code is minted on, whatever the trailing slash', () => {
    expect(portalOriginMismatch('https://hub.ci.computer/', 'https://hub.ci.computer')).toBeNull();
    expect(portalOriginMismatch('https://hub.ci.computer', 'https://hub.ci.computer/')).toBeNull();
  });

  it('names both Portals and the fix when they differ — the default dev CLI against a production Hub', () => {
    // 2026-09-23: every core/beta Hub had CI_CLOUD_URL=https://hub.ci.computer while cihub minted
    // on its default, the dev tier. Three clean attempts, three 410s, three registration resets.
    const why = portalOriginMismatch('https://hub.ci.computer', 'https://hub.companionintelligence.com');
    expect(why).toContain('https://hub.ci.computer');
    expect(why).toContain('https://hub.companionintelligence.com');
    expect(why).toContain('410');
    expect(why).toContain('CI_CLOUD_URL=https://hub.ci.computer cihub login');
    // 2026-09-28: the wiped nodes a first run left seeded with production, never paired. Minting on
    // production is the wrong advice for them; a reset makes them fresh, and fresh ones are seeded
    // against the Portal the code comes from.
    expect(why).toContain('cihub reset --yes');
  });

  it('does not call an unknown or unreadable node URL a mismatch', () => {
    expect(portalOriginMismatch(undefined, 'https://hub.ci.computer')).toBeNull();
    expect(portalOriginMismatch('', 'https://hub.ci.computer')).toBeNull();
    expect(portalOriginMismatch('not a url', 'https://hub.ci.computer')).toBeNull();
  });
});

describe('nodePortalUrlScript', () => {
  it('reads CI_CLOUD_URL from the same env file bringUpScript uses', () => {
    const script = nodePortalUrlScript();
    expect(script).toContain('.env.dev');
    expect(script).toContain('^CI_CLOUD_URL=');
    expect(script).toContain('ci-cloud-url=');
  });
});

describe('bringUpScript portal check', () => {
  it("checks the Hub's Portal before `cihub up`, again after it writes the file, and before `register` resets anything", () => {
    const script = bringUpScript('pw12345678', 'ABC123', 'https://hub.ci.computer/');
    const up = script.indexOf('cihub up --detached');
    const before = script.indexOf('portal-mismatch');
    const after = script.lastIndexOf('portal-mismatch');
    const register = script.indexOf('cihub register');
    expect(up).toBeGreaterThanOrEqual(0);
    expect(before).toBeLessThan(up);
    expect(after).toBeGreaterThan(up);
    expect(register).toBeGreaterThan(after);
    // Compared as an origin, so the node's trailing slash does not fail an identical Portal — and
    // held in a variable, never spliced into the double-quoted mismatch lines.
    expect(script).toContain("mint_portal='https://hub.ci.computer'");
    expect(script).toContain('!= "$mint_portal"');
    expect(script).toMatch(/hub-up-failed: portal-mismatch[^\n]*exit 1/);
  });

  it('hands `cihub up` the mint origin as CI_CLOUD_URL, so a fresh node is seeded against that Portal', () => {
    const script = bringUpScript('pw12345678', 'ABC123', 'https://hub.companionintelligence.com/');
    expect(script).toContain("mint_portal='https://hub.companionintelligence.com'");
    expect(script).toContain('CI_CLOUD_URL="$mint_portal" cihub up --detached');
    // For `up` alone: `register` and everything after it read the Portal from the node's env file.
    expect(script).not.toMatch(/export CI_CLOUD_URL/);
  });

  it('adds no check and no Portal when the caller does not know where the code was minted', () => {
    const script = bringUpScript('pw12345678', 'ABC123');
    expect(script).not.toContain('portal-mismatch');
    expect(script).not.toContain('CI_CLOUD_URL=');
    expect(script).toContain('\ncihub up --detached\n');
  });
});

describe('claimHubScript', () => {
  /**
   * The step `docs/fleet-setup.md` never listed. "install, register, install models, then pair"
   * leaves out the one thing that creates an operator, which is why this fleet ended up with twelve
   * registered Hubs that could not authenticate anybody.
   */
  it('claims for the address given, non-interactively', () => {
    const script = claimHubScript('owner@example.com');

    expect(script).toContain("cihub claim --email 'owner@example.com'");
    // No prompt fallback: `ssh -n` has no TTY, and `claim` without --email would sit on a stdin
    // that never answers.
    expect(script).toContain('--email');
  });

  it('escapes a quote in the address rather than breaking out of the string', () => {
    expect(claimHubScript("o'brien@example.com")).toContain("'o'\\''brien@example.com'");
  });

  it('stops the step on failure instead of reporting the marker anyway', () => {
    expect(claimHubScript('owner@example.com').startsWith('set -e')).toBe(true);
  });
});

describe('joinPoolScript', () => {
  it('sets the non-interactive opt-in, since ssh -n has no TTY', () => {
    // Without it every pool mutation exits 2 before doing anything.
    const script = joinPoolScript('hub-b.tail.ts.net');
    expect(script).toContain('CI_HUB_ASSUME_YES=1');
    expect(script).toContain('--yes');
  });

  it('includes a PIN only when one is supplied', () => {
    expect(joinPoolScript('10.0.0.5', '123456')).toContain("--pin '123456'");
    expect(joinPoolScript('hub-b.tail.ts.net')).not.toContain('--pin');
  });
});

describe('joinPoolApprovalHint', () => {
  it('asks for --fingerprint only when the join sent a PIN', () => {
    // A request sent with a PIN carries this node's key. One sent without a PIN carries none, and
    // `cihub pool approve --fingerprint` is refused on it.
    expect(joinPoolApprovalHint('123456')).toContain('--fingerprint');
    // A receiving Hub on a cihub from before the flag refuses it as unknown.
    expect(joinPoolApprovalHint('123456')).toContain('takes plain --yes');
    expect(joinPoolApprovalHint()).not.toContain('--fingerprint');
    expect(joinPoolApprovalHint()).toContain('cihub pool approve <id> --yes');
  });
});

describe('pullModelScript', () => {
  it('does not allocate a TTY', () => {
    // `docker exec -it` against ssh -n fails with "the input device is not a TTY".
    const script = pullModelScript('qwen3.8:27b');
    expect(script).not.toContain('-it');
    expect(script).toContain('docker exec "$c"');
  });

  it('tries a container, then a live endpoint, then a host CLI', () => {
    // The first cut only knew about a Hub-managed container and failed on every node in this fleet,
    // which runs Ollama as a host systemd service.
    const script = pullModelScript('x');
    expect(script).toContain('docker exec "$c"');
    expect(script).toContain('/api/pull');
    expect(script).toMatch(/command -v ollama/);
  });

  it('discovers where ollama actually listens instead of assuming loopback', () => {
    // core-1 binds to its tailnet address, not 0.0.0.0, so 127.0.0.1 answers nothing on a node that
    // is serving perfectly — which is exactly how this failed before.
    const script = pullModelScript('x');
    expect(script).toContain('OLLAMA_HOST=');
    expect(script).toMatch(/ss -ltn/);
  });

  it('fails with a message naming all three things it looked for', () => {
    // A silent no-op is indistinguishable from success on a fresh appliance.
    expect(pullModelScript('x')).toMatch(/no ollama on this node/);
  });

  it('escapes a quote in a model name', () => {
    expect(pullModelScript("weird'name")).toContain("'weird'\\''name'");
  });
});

describe('updateHubScript', () => {
  it('uses the toolchain-free pool update path', () => {
    // `cihub up` appends --build, which a node with no source tree and no registry token cannot do.
    const script = updateHubScript();
    expect(script).toContain('cihub pool update');
    expect(script).not.toContain('cihub up');
  });

  it('leaves the image floating unless a pin is given', () => {
    expect(updateHubScript()).not.toContain('CI_HUB_IMAGE');
  });

  it('hands a pinned image to pool update as CI_HUB_IMAGE, before the command that reads it', () => {
    // `cihub pool update` honours process.env.CI_HUB_IMAGE over its `:dev` default — this is the whole
    // delivery path for a digest pin, so the export must precede the call.
    const pin = `ghcr.io/companionintelligence/ci-hub@sha256:${'c'.repeat(64)}`;
    const script = updateHubScript(pin);
    expect(script).toContain(`export CI_HUB_IMAGE='${pin}'`);
    expect(script.indexOf('CI_HUB_IMAGE')).toBeLessThan(script.indexOf('cihub pool update'));
  });

  it('escapes a quote in the pin rather than letting it end the export', () => {
    expect(updateHubScript("repo@sha256:x'y")).toContain("'repo@sha256:x'\\''y'");
  });
});
