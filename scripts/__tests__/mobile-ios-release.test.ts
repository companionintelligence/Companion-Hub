/**
 * The iOS device lane of mobile-build.yml: what a run may sign and upload, how the project is set up
 * for App Store signing, and that secrets reach only runs that use them. The helpers run here with
 * stand-ins for `security`, `xcodebuild` and `sudo`; nothing is signed or sent anywhere.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

const repoRoot = path.resolve(import.meta.dirname, '../..');
const scripts = path.join(repoRoot, 'packages/mobile/scripts');
const apple = 'packages/mobile/src-tauri/gen/apple';
const workflow = fs.readFileSync(path.join(repoRoot, '.github/workflows/mobile-build.yml'), 'utf8');
const appId = 'computer.ci.app.hub';
const widgetId = `${appId}.widgets`;
const team = (
  JSON.parse(fs.readFileSync(path.join(repoRoot, 'packages/mobile/src-tauri/tauri.conf.json'), 'utf8')) as {
    bundle: { iOS: { developmentTeam: string } };
  }
).bundle.iOS.developmentTeam;
const onMac = process.platform === 'darwin';

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-ios-release-'));
afterAll(() => fs.rmSync(scratch, { recursive: true, force: true }));
let counter = 0;
function freshDir(name: string) {
  const dir = path.join(scratch, `${name}-${counter++}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function stubs(commands: Record<string, string>) {
  const dir = freshDir('bin');
  for (const [name, body] of Object.entries(commands)) {
    fs.writeFileSync(path.join(dir, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  }
  return dir;
}

function bash(script: string, env: Record<string, string>, args: string[] = [], bin?: string) {
  const systemPath = '/usr/bin:/bin';
  return spawnSync('/bin/bash', [path.join(scripts, script), ...args], {
    encoding: 'utf8',
    env: { PATH: bin ? `${bin}:${systemPath}` : systemPath, TMPDIR: scratch, ...env },
  });
}

describe('ios-release-plan.sh', () => {
  const signing = {
    HAS_APPLE_CERTIFICATE: 'true',
    HAS_APPLE_CERTIFICATE_PASSWORD: 'true',
    HAS_APPLE_PROVISIONING_PROFILE_BASE64: 'true',
    HAS_APPLE_WIDGET_PROVISIONING_PROFILE_BASE64: 'true',
    HAS_APPLE_TEAM_ID: 'true',
  };
  const upload = { HAS_APPSTORE_API_KEY_ID: 'true', HAS_APPSTORE_API_ISSUER_ID: 'true', HAS_APPSTORE_API_PRIVATE_KEY_BASE64: 'true' };

  function plan(env: Record<string, string>) {
    const output = path.join(freshDir('plan'), 'output');
    fs.writeFileSync(output, '');
    const run = bash('ios-release-plan.sh', { GITHUB_OUTPUT: output, RELEASE_REF: 'refs/heads/dev', ...env });
    const values = Object.fromEntries(
      fs
        .readFileSync(output, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]),
    );
    return { status: run.status, log: run.stdout + run.stderr, ...values } as { status: number | null; log: string } & Record<string, string>;
  }

  it('builds unsigned by default, even with every secret set', () => {
    for (const mode of [{}, { IOS_RELEASE: '' }, { IOS_RELEASE: 'dry-run' }]) {
      expect(plan({ ...signing, ...upload, ...mode })).toMatchObject({ status: 0, sign: 'false', upload: 'false', refused: '' });
    }
  });

  it('says in a dry run what signing would still need', () => {
    const result = plan({ HAS_APPLE_CERTIFICATE: 'true', HAS_APPLE_CERTIFICATE_PASSWORD: 'true', HAS_APPLE_TEAM_ID: 'true' });
    expect(result.why).toContain('APPLE_PROVISIONING_PROFILE_BASE64, APPLE_WIDGET_PROVISIONING_PROFILE_BASE64');
    expect(result.refused).toBe('');
  });

  it('signs without uploading when asked to sign', () => {
    expect(plan({ ...signing, ...upload, IOS_RELEASE: 'sign', RELEASE_REF: 'refs/heads/topic' })).toMatchObject({
      status: 0,
      sign: 'true',
      upload: 'false',
      refused: '',
    });
  });

  it('uploads only with every signing and App Store Connect secret', () => {
    expect(plan({ ...signing, ...upload, IOS_RELEASE: 'sign-and-upload' })).toMatchObject({ sign: 'true', upload: 'true', refused: '' });
    const noKey = plan({ ...signing, IOS_RELEASE: 'sign-and-upload' });
    expect(noKey).toMatchObject({ status: 0, sign: 'true', upload: 'false' });
    expect(noKey.refused).toContain('APPSTORE_API_KEY_ID, APPSTORE_API_ISSUER_ID, APPSTORE_API_PRIVATE_KEY_BASE64');
  });

  it('builds unsigned and refuses when a signing secret is missing', () => {
    const { HAS_APPLE_WIDGET_PROVISIONING_PROFILE_BASE64: _widget, ...rest } = signing;
    const result = plan({ ...rest, ...upload, IOS_RELEASE: 'sign-and-upload' });
    expect(result).toMatchObject({ status: 0, sign: 'false', upload: 'false' });
    expect(result.refused).toContain('APPLE_WIDGET_PROVISIONING_PROFILE_BASE64');
  });

  it('uses the distribution certificate pair when either half of it is set', () => {
    const half = plan({ ...signing, HAS_APPLE_DISTRIBUTION_CERTIFICATE: 'true', IOS_RELEASE: 'sign' });
    expect(half.sign).toBe('false');
    expect(half.refused).toContain('APPLE_DISTRIBUTION_CERTIFICATE_PASSWORD');
    const { HAS_APPLE_CERTIFICATE: _a, HAS_APPLE_CERTIFICATE_PASSWORD: _b, ...rest } = signing;
    const pair = plan({
      ...rest,
      HAS_APPLE_DISTRIBUTION_CERTIFICATE: 'true',
      HAS_APPLE_DISTRIBUTION_CERTIFICATE_PASSWORD: 'true',
      IOS_RELEASE: 'sign',
    });
    expect(pair.sign).toBe('true');
  });

  it('uploads from dev only, and rejects an unknown mode', () => {
    expect(plan({ ...signing, ...upload, IOS_RELEASE: 'sign-and-upload', RELEASE_REF: 'refs/heads/topic' }).status).toBe(1);
    expect(plan({ IOS_RELEASE: 'publish' }).status).toBe(1);
  });
});

describe('ios-signing-identity.sh', () => {
  const line = (n: number, name: string) => `  ${n}) 0123456789ABCDEF0123456789ABCDEF0123456${n} "${name}"`;
  const find = (names: string[]) => {
    const bin = stubs({
      security: `cat <<'LIST'\n${names.map((name, i) => line(i + 1, name)).join('\n')}\n     ${names.length} valid identities found\nLIST`,
    });
    return bash('ios-signing-identity.sh', {}, ['build.keychain'], bin);
  };

  it('picks the distribution identity and names the holder only in mask commands', () => {
    const run = find([`Developer ID Application: Example Holder (${team})`, `Apple Distribution: Example Holder (${team})`]);
    expect(run.status).toBe(0);
    expect(run.stdout).toContain('identity=Apple Distribution\n');
    expect(run.stdout).toContain(`::add-mask::Apple Distribution: Example Holder (${team})\n`);
    expect(run.stdout).toContain('::add-mask::Example Holder\n');
    expect(run.stdout.split('\n').filter((l) => l.includes('Example Holder') && !l.startsWith('::add-mask::'))).toEqual([]);
  });

  it('fails when the keychain has only a Developer ID certificate', () => {
    const run = find([`Developer ID Application: Example Holder (${team})`]);
    expect(run.status).toBe(1);
    expect(run.stdout).toContain('holds no Apple Distribution identity');
  });
});

describe('ios-signing.mjs', () => {
  const appUuid = '11111111-2222-3333-4444-555555555555';
  const widgetUuid = '66666666-7777-8888-9999-000000000000';

  function profile({ uuid, bundle, name, entitlements = '', extra = '', expires = '2099-01-01T00:00:00Z' }: Record<string, string>) {
    return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>AppIDName</key>
	<string>Example &amp; Co</string>
	<key>DeveloperCertificates</key>
	<array>
		<data>
		QUJD
		</data>
	</array>
	<key>Entitlements</key>
	<dict>
		<key>application-identifier</key>
		<string>${team}.${bundle}</string>
		<key>get-task-allow</key>
		<false/>
		${entitlements}
	</dict>
	<key>ExpirationDate</key>
	<date>${expires}</date>
	<key>Name</key>
	<string>${name}</string>
	<key>TeamIdentifier</key>
	<array>
		<string>${team}</string>
	</array>
	<key>TeamName</key>
	<string>Example Org</string>
	<key>TimeToLive</key>
	<integer>365</integer>
	<key>UUID</key>
	<string>${uuid}</string>
	${extra}
</dict>
</plist>
`;
  }
  const domains = '<key>com.apple.developer.associated-domains</key>\n\t\t<string>*</string>';
  const goodApp = { uuid: appUuid, bundle: appId, name: 'Example Hub Store', entitlements: domains };
  const goodWidget = { uuid: widgetUuid, bundle: widgetId, name: 'Example Widget Store' };

  function sign(app: Record<string, string>, widget: Record<string, string>) {
    const root = freshDir('project');
    for (const file of [
      'packages/mobile/scripts/ios-signing.mjs',
      `${apple}/ci-os-hub-mobile.xcodeproj/project.pbxproj`,
      `${apple}/ExportOptions.plist`,
      `${apple}/ci-os-hub-mobile_iOS/ci-os-hub-mobile_iOS.entitlements`,
    ]) {
      fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
      fs.copyFileSync(path.join(repoRoot, file), path.join(root, file));
    }
    const work = path.join(root, 'work');
    const home = path.join(root, 'home');
    fs.mkdirSync(work, { recursive: true });
    for (const [label, fields] of [
      ['app', app],
      ['widget', widget],
    ] as const) {
      fs.writeFileSync(path.join(work, `${label}.mobileprovision`), `raw ${label} profile`);
      fs.writeFileSync(path.join(work, `${label}.plist`), profile(fields));
    }
    const run = spawnSync(process.execPath, [path.join(root, 'packages/mobile/scripts/ios-signing.mjs')], {
      encoding: 'utf8',
      env: {
        PATH: '/usr/bin:/bin',
        HOME: home,
        IOS_TEAM_ID: team,
        IOS_SIGNING_IDENTITY: 'Apple Distribution',
        IOS_APP_PROFILE: path.join(work, 'app.mobileprovision'),
        IOS_APP_PROFILE_PLIST: path.join(work, 'app.plist'),
        IOS_WIDGET_PROFILE: path.join(work, 'widget.mobileprovision'),
        IOS_WIDGET_PROFILE_PLIST: path.join(work, 'widget.plist'),
        IOS_UPLOAD_OPTIONS: path.join(work, 'upload.plist'),
      },
    });
    const read = (file: string) => fs.readFileSync(path.join(root, file), 'utf8');
    return { run, root, home, work, read, pbxproj: path.join(root, apple, 'ci-os-hub-mobile.xcodeproj/project.pbxproj') };
  }

  const committed = fs.readFileSync(path.join(repoRoot, apple, 'ci-os-hub-mobile.xcodeproj/project.pbxproj'), 'utf8');
  /** The build settings of the configurations in a target's configuration list. */
  function settingsOf(pbxproj: string, target: string) {
    const list = pbxproj.match(new RegExp(`PBXNativeTarget "${target}" \\*/ = \\{[\\s\\S]*?buildConfigurations = \\(([^)]*)\\)`))?.[1] ?? '';
    return (list.match(/[0-9A-F]{24}/g) ?? []).map(
      (id) => pbxproj.match(new RegExp(`\\n\\t\\t${id} /\\* \\w+ \\*/ = \\{[\\s\\S]*?\\n\\t\\t\\t\\};`))?.[0] ?? '',
    );
  }

  it('signs the app and the widget manually, each with its own profile', () => {
    const result = sign(goodApp, goodWidget);
    expect(result.run.stdout + result.run.stderr).not.toContain('::error::');
    expect(result.run.status).toBe(0);
    const pbxproj = fs.readFileSync(result.pbxproj, 'utf8');
    for (const [target, uuid] of [
      ['ci-os-hub-mobile_iOS', appUuid],
      ['CompanionHubWidgets', widgetUuid],
    ] as const) {
      const configurations = settingsOf(pbxproj, target);
      expect(configurations).toHaveLength(2);
      for (const settings of configurations) {
        expect(settings).toContain('CODE_SIGN_STYLE = Manual;');
        expect(settings).toContain(`DEVELOPMENT_TEAM = "${team}";`);
        expect(settings).toContain(`"PROVISIONING_PROFILE_SPECIFIER[sdk=iphoneos*]" = "${uuid}";`);
        expect(settings.match(/\bCODE_SIGN_IDENTITY = /g)).toHaveLength(1);
        expect(settings).toContain('CODE_SIGN_IDENTITY = "Apple Distribution";');
      }
    }
    // Nothing outside the two targets' own configurations changed.
    expect(pbxproj.match(/\tPROVISIONING_PROFILE_SPECIFIER = /g)).toHaveLength(4);
    expect(
      pbxproj.replace(/\n\t{4}"?(CODE_SIGN_STYLE|CODE_SIGN_IDENTITY|DEVELOPMENT_TEAM|PROVISIONING_PROFILE_SPECIFIER)(\[[^\]]*\])?"? = [^\n]*;/g, ''),
    ).toBe(committed.replace(/\n\t{4}"?(CODE_SIGN_IDENTITY|DEVELOPMENT_TEAM)(\[[^\]]*\])?"? = [^\n]*;/g, ''));
  });

  it('writes the export and upload options with both profiles and keeps the build number', () => {
    const result = sign(goodApp, goodWidget);
    const options = result.read(`${apple}/ExportOptions.plist`);
    const upload = fs.readFileSync(path.join(result.work, 'upload.plist'), 'utf8');
    for (const [file, destination] of [
      [options, 'export'],
      [upload, 'upload'],
    ] as const) {
      expect(file).toMatch(/<key>method<\/key>\s*<string>app-store-connect<\/string>/);
      expect(file).toMatch(new RegExp(`<key>destination</key>\\s*<string>${destination}</string>`));
      expect(file).toMatch(/<key>signingStyle<\/key>\s*<string>manual<\/string>/);
      expect(file).toMatch(/<key>manageAppVersionAndBuildNumber<\/key>\s*<false\/>/);
      expect(file).toMatch(new RegExp(`<key>${appId}</key>\\s*<string>${appUuid}</string>`));
      expect(file).toMatch(new RegExp(`<key>${widgetId}</key>\\s*<string>${widgetUuid}</string>`));
    }
    for (const dir of ['Library/MobileDevice/Provisioning Profiles', 'Library/Developer/Xcode/UserData/Provisioning Profiles']) {
      expect(fs.readFileSync(path.join(result.home, dir, `${widgetUuid}.mobileprovision`), 'utf8')).toBe('raw widget profile');
    }
  });

  it('masks profile names, ids and the team name before anything can print them', () => {
    const lines = sign(goodApp, goodWidget).run.stdout.split('\n');
    for (const value of ['Example Hub Store', 'Example Widget Store', appUuid, widgetUuid, 'Example Org']) {
      expect(lines, value).toContain(`::add-mask::${value}`);
      expect(lines.filter((l) => l.includes(value) && !l.startsWith('::add-mask::'))).toEqual([]);
    }
  });

  it.runIf(onMac)("leaves a project and options that Apple's plutil reads", () => {
    const result = sign(goodApp, goodWidget);
    const files = [result.pbxproj, path.join(result.root, apple, 'ExportOptions.plist'), path.join(result.work, 'upload.plist')];
    expect(execFileSync('/usr/bin/plutil', ['-lint', ...files], { encoding: 'utf8' }).match(/: OK/g)).toHaveLength(3);
    const parsed = JSON.parse(execFileSync('/usr/bin/plutil', ['-convert', 'json', '-o', '-', result.pbxproj], { encoding: 'utf8' })) as {
      objects: Record<string, { isa: string; name?: string; buildSettings?: Record<string, string> }>;
    };
    const release = Object.values(parsed.objects).filter((o) => o.buildSettings?.PRODUCT_BUNDLE_IDENTIFIER === widgetId && o.name === 'release');
    expect(release).toHaveLength(1);
    expect(release[0]?.buildSettings?.['PROVISIONING_PROFILE_SPECIFIER[sdk=iphoneos*]']).toBe(widgetUuid);
  });

  it.each([
    [
      'a profile for another bundle',
      goodApp,
      { ...goodWidget, bundle: appId },
      "The widget's profile (APPLE_WIDGET_PROVISIONING_PROFILE_BASE64) is for",
    ],
    [
      'an ad hoc profile',
      { ...goodApp, extra: '<key>ProvisionedDevices</key>\n\t<array><string>x</string></array>' },
      goodWidget,
      'is not an App Store distribution profile',
    ],
    ['a profile without associated domains', { ...goodApp, entitlements: '' }, goodWidget, 'does not grant com.apple.developer.associated-domains'],
    ['an expired profile', goodApp, { ...goodWidget, expires: '2026-01-01T00:00:00Z' }, 'has expired'],
  ] as const)('refuses %s and leaves the project alone', (_name, app, widget, message) => {
    const result = sign(app, widget);
    expect(result.run.status).toBe(1);
    expect(result.run.stdout).toContain(message);
    expect(fs.readFileSync(result.pbxproj, 'utf8')).toBe(committed);
  });
});

describe('ios-asc-upload.sh', () => {
  function upload(archives: number) {
    const dir = freshDir('asc');
    const build = path.join(dir, 'build');
    for (let i = 0; i < archives; i++) fs.mkdirSync(path.join(build, `app${i}.xcarchive`), { recursive: true });
    fs.mkdirSync(build, { recursive: true });
    const log = path.join(dir, 'xcodebuild.log');
    const bin = stubs({
      xcodebuild: `{ for a in "$@"; do echo "arg:$a"; done; env; } >'${log}'
prev=; for a in "$@"; do [ "$prev" = -authenticationKeyPath ] && cp "$a" '${dir}/seen-key'; prev="$a"; done`,
    });
    const run = bash(
      'ios-asc-upload.sh',
      { ASC_KEY_ID: 'KEYID', ASC_ISSUER_ID: 'ISSUER', ASC_KEY_BASE64: Buffer.from('not a real key').toString('base64'), RUNNER_TEMP: dir },
      [build, path.join(dir, 'options.plist')],
      bin,
    );
    return { run, dir, log: fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : '' };
  }

  it('exports the archive to App Store Connect with the API key, and deletes the key', () => {
    const { run, dir, log } = upload(1);
    expect(run.status, run.stdout + run.stderr).toBe(0);
    expect(log).toContain('arg:-exportArchive');
    expect(log).toContain('arg:-authenticationKeyID\narg:KEYID');
    expect(fs.readFileSync(path.join(dir, 'seen-key'), 'utf8')).toBe('not a real key');
    const keyPath = log.match(/arg:-authenticationKeyPath\narg:(.*)/)?.[1] ?? '';
    expect(keyPath).not.toBe('');
    expect(fs.existsSync(keyPath)).toBe(false);
    // The key material is not handed to xcodebuild through its environment.
    expect(log).not.toMatch(/^ASC_/m);
  });

  it('refuses to guess between archives', () => {
    for (const count of [0, 2]) {
      const { run, log } = upload(count);
      expect(run.status).toBe(1);
      expect(log).toBe('');
    }
  });
});

describe('select-xcode.sh', () => {
  function select(version: string) {
    const dir = freshDir('xcode');
    fs.mkdirSync(path.join(dir, 'Xcode_26.6.app'), { recursive: true });
    const bin = stubs({ sudo: `echo "sudo $*" >>'${dir}/log'`, xcodebuild: 'echo "Xcode 26.6"' });
    const run = bash('select-xcode.sh', { XCODE_VERSION: version, XCODE_APPS_DIR: dir }, [], bin);
    return { run, dir, log: fs.existsSync(path.join(dir, 'log')) ? fs.readFileSync(path.join(dir, 'log'), 'utf8') : '' };
  }

  it('keeps the runner default without a version', () => {
    const { run, log } = select('');
    expect(run.status).toBe(0);
    expect(log).toBe('');
  });

  it('selects an installed version', () => {
    const { run, dir, log } = select('26.6');
    expect(run.status, run.stdout).toBe(0);
    expect(log).toBe(`sudo xcode-select -s ${dir}/Xcode_26.6.app/Contents/Developer\n`);
  });

  it('refuses a missing or malformed version', () => {
    const missing = select('27.9');
    expect(missing.run.status).toBe(1);
    expect(missing.run.stdout).toContain('Installed: Xcode_26.6.app');
    expect(select('26.6;true').run.status).toBe(1);
  });
});

describe.runIf(onMac)('ios-ipa-check.sh', () => {
  const plist = (keys: Record<string, string>, extension = false) => `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
${Object.entries(keys)
  .map(([key, value]) => `<key>${key}</key><string>${value}</string>`)
  .join('\n')}
${extension ? '<key>NSExtension</key><dict><key>NSExtensionPointIdentifier</key><string>com.apple.widgetkit-extension</string></dict>' : ''}
</dict></plist>`;
  const app = { CFBundleIdentifier: appId, CFBundleShortVersionString: '0.1.1', CFBundleVersion: '20261204.1.1' };

  function check(widget: Record<string, string> | null, extension = true) {
    const dir = freshDir('ipa');
    const bundle = path.join(dir, 'Payload/Companion Hub.app');
    fs.mkdirSync(path.join(bundle, 'PlugIns/CompanionHubWidgets.appex'), { recursive: true });
    fs.writeFileSync(path.join(bundle, 'Info.plist'), plist(app));
    if (widget) fs.writeFileSync(path.join(bundle, 'PlugIns/CompanionHubWidgets.appex/Info.plist'), plist(widget, extension));
    execFileSync('/usr/bin/zip', ['-qr', 'app.ipa', 'Payload'], { cwd: dir });
    return bash('ios-ipa-check.sh', {}, [path.join(dir, 'app.ipa')]);
  }

  const good = { ...app, CFBundleIdentifier: widgetId, CFBundleDisplayName: 'Companion Hub' };

  it('accepts a widget under the app id with a display name and its versions', () => {
    const run = check(good);
    expect(run.status, run.stdout + run.stderr).toBe(0);
    expect(run.stdout).toContain(`with widget ${widgetId}`);
  });

  it.each([
    ['no widget', null, true, 'is missing'],
    ['another id', { ...good, CFBundleIdentifier: 'com.example.widgets' }, true, "the widget's id is"],
    ['no extension point', good, false, 'extension point'],
    ['no display name', { ...app, CFBundleIdentifier: widgetId }, true, 'CFBundleDisplayName'],
    ['an empty display name', { ...good, CFBundleDisplayName: '' }, true, 'CFBundleDisplayName'],
    ['another version', { ...good, CFBundleShortVersionString: '1.0' }, true, 'CFBundleShortVersionString'],
  ] as const)('refuses a widget with %s', (_name, widget, extension, message) => {
    const run = check(widget, extension);
    expect(run.status).toBe(1);
    expect(run.stdout).toContain(message);
  });
});

describe('mobile-build.yml', () => {
  const job = (name: string) => {
    const start = workflow.indexOf(`\n  ${name}:\n`);
    expect(start, `${name} job not found`).toBeGreaterThan(-1);
    const rest = workflow.slice(start + 1);
    const next = rest.slice(3).search(/\n {2}[a-z0-9-]+:\n/);
    return next === -1 ? rest : rest.slice(0, next + 3);
  };

  it('is dispatched by hand, and signs nothing unless asked', () => {
    expect(workflow).toMatch(/\non:\n {2}workflow_dispatch:\n/);
    expect(workflow).toMatch(/ios_release:[\s\S]*?default: dry-run\n/);
    expect(workflow).not.toContain('altool');
  });

  it('hands the planning job only whether each secret is set', () => {
    const references = job('release-signing').match(/\$\{\{[^}]*secrets\.[^}]*\}\}/g) ?? [];
    expect(references.length).toBeGreaterThan(0);
    for (const reference of references) expect(reference).toMatch(/^\$\{\{ secrets\.[A-Z0-9_]+ != '' \}\}$/);
  });

  it('gates every Apple secret in the device job on the plan', () => {
    const lines = job('ios-release')
      .split('\n')
      .filter((line) => /secrets\.(APPLE|APPSTORE)/.test(line));
    expect(lines.length).toBeGreaterThan(5);
    for (const line of lines) expect(line).toMatch(/\$\{\{ needs\.release-signing\.outputs\.(sign|upload) == 'true' && /);
  });

  it('keeps expressions out of its scripts', () => {
    const lines = workflow.split('\n');
    const inScripts: string[] = [];
    for (let i = 0; i < lines.length; i++) {
      const block = lines[i]?.match(/^( *)(- )?run: \|/);
      if (!block) continue;
      const indent = (block[1]?.length ?? 0) + (block[2]?.length ?? 0);
      for (let j = i + 1; j < lines.length && (lines[j]?.trim() === '' || (lines[j]?.search(/\S/) ?? 0) > indent); j++) {
        if (lines[j]?.includes('${{')) inScripts.push(`${j + 1}: ${lines[j]?.trim()}`);
      }
    }
    expect(inScripts).toEqual([]);
  });
});
