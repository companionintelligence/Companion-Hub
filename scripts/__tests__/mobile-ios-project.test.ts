/**
 * The committed iOS project ships two bundles: the app and its WidgetKit extension. The widget has to
 * be a widget (its extension point), carry an id under the app's and the app's versions, or the app
 * that embeds it cannot be installed or accepted by App Store Connect. The Simulator build in CI
 * compiles it either way, so these are checked here.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

const repoRoot = path.resolve(import.meta.dirname, '../..');
const mobile = 'packages/mobile';
const apple = `${mobile}/src-tauri/gen/apple`;
const read = (file: string) => fs.readFileSync(path.join(repoRoot, file), 'utf8');

const { identifier: appId, productName } = JSON.parse(read(`${mobile}/src-tauri/tauri.conf.json`)) as { identifier: string; productName: string };
const widgetPlist = read(`${apple}/WidgetExtension/Info.plist`);
const appPlist = read(`${apple}/ci-os-hub-mobile_iOS/Info.plist`);
const plistString = (plist: string, key: string) => plist.match(new RegExp(`<key>${key}</key>\\s*<string>([^<]*)</string>`))?.[1];
/** The widget target's block of the XcodeGen spec: from its name to the next two-space key, or the end. */
const widgetSpec = (spec: string) => spec.slice(spec.indexOf('\n  CompanionHubWidgets:\n') + 1).split(/\n {2}\S/)[0] ?? '';

describe('the iOS widget extension', () => {
  it('carries a display name, in the plist and in the project spec', () => {
    // An app extension needs its own: nothing in the build copies the app's into it.
    expect(plistString(widgetPlist, 'CFBundleDisplayName')).toBe(productName);
    const spec = widgetSpec(read(`${apple}/project.yml`));
    expect(spec).toContain('type: app-extension');
    expect(spec).toMatch(new RegExp(`\\n {8}CFBundleDisplayName: ${productName}\\n`));
  });

  it('declares the WidgetKit extension point, in the plist and in the project spec', () => {
    expect(widgetPlist).toMatch(
      /<key>NSExtension<\/key>\s*<dict>\s*<key>NSExtensionPointIdentifier<\/key>\s*<string>com\.apple\.widgetkit-extension<\/string>/,
    );
    expect(read(`${apple}/project.yml`)).toContain('NSExtensionPointIdentifier: com.apple.widgetkit-extension');
  });

  it("has an id under the app's, in every build configuration and in the project spec", () => {
    const pbxproj = read(`${apple}/ci-os-hub-mobile.xcodeproj/project.pbxproj`);
    const ids = [...pbxproj.matchAll(/PRODUCT_BUNDLE_IDENTIFIER = "?([^";]+)"?;/g)].map((match) => match[1] as string);
    const specIds = [...read(`${apple}/project.yml`).matchAll(/PRODUCT_BUNDLE_IDENTIFIER: (\S+)/g)].map((match) => match[1] as string);
    for (const list of [ids, specIds]) {
      expect(list).toContain(`${appId}.widgets`);
      expect(list.filter((id) => id !== appId && !id.startsWith(`${appId}.`))).toEqual([]);
    }
  });

  it("carries the app's versions", () => {
    for (const key of ['CFBundleShortVersionString', 'CFBundleVersion']) {
      expect(plistString(widgetPlist, key), key).toBe(plistString(appPlist, key));
    }
  });
});

describe('set-ios-version.mjs', () => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-ios-version-'));
  afterAll(() => fs.rmSync(scratch, { recursive: true, force: true }));

  const files = [
    `${mobile}/scripts/set-ios-version.mjs`,
    `${mobile}/src-tauri/tauri.conf.json`,
    `${apple}/project.yml`,
    `${apple}/ci-os-hub-mobile_iOS/Info.plist`,
    `${apple}/WidgetExtension/Info.plist`,
  ];

  function copyOfTheProject(name: string): string {
    const root = path.join(scratch, name);
    for (const file of files) {
      fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
      fs.copyFileSync(path.join(repoRoot, file), path.join(root, file));
    }
    return root;
  }

  function run(root: string, args: string[], buildNumber = '') {
    return execFileSync(process.execPath, [path.join(root, mobile, 'scripts/set-ios-version.mjs'), ...args], {
      encoding: 'utf8',
      stdio: 'pipe',
      env: { ...process.env, IOS_BUILD_NUMBER: buildNumber },
    });
  }

  it('finds the committed sources in step', () => {
    expect(run(repoRoot, ['--check'])).toContain('in sync');
  });

  it('stamps the app, the widget and the project spec with one build number', () => {
    const root = copyOfTheProject('stamp');
    run(root, [], '20261204.7.2');
    const at = (file: string) => fs.readFileSync(path.join(root, file), 'utf8');
    for (const plist of [`${apple}/ci-os-hub-mobile_iOS/Info.plist`, `${apple}/WidgetExtension/Info.plist`]) {
      expect(plistString(at(plist), 'CFBundleVersion'), plist).toBe('20261204.7.2');
    }
    expect([...at(`${apple}/project.yml`).matchAll(/CFBundleVersion: "([^"]+)"/g)].map((match) => match[1])).toEqual([
      '20261204.7.2',
      '20261204.7.2',
    ]);
    expect(run(root, ['--check'], '20261204.7.2')).toContain('in sync');
  });

  it('fails the check when the widget drifts from the app', () => {
    const root = copyOfTheProject('drift');
    const file = path.join(root, apple, 'WidgetExtension/Info.plist');
    const drifted = fs.readFileSync(file, 'utf8').replace(/(CFBundleShortVersionString<\/key>\s*<string>)[^<]*/, (_all, key) => `${key}9.9.9`);
    fs.writeFileSync(file, drifted);
    expect(() => run(root, ['--check'])).toThrow(/widget Info\.plist version 9\.9\.9 does not match/);
  });
});
