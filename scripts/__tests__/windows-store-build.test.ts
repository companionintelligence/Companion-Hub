/**
 * The Microsoft Store package is the direct-download app with the WebView2 runtime embedded. These guards keep
 * the two builds apart: the Store config adds only the offline runtime, the base config the direct build uses
 * does not set it, the Store artifact has a name no release job downloads, and the executables are signed
 * before the bundler runs. Textual, like release-workflows.test.ts, so they need no YAML parser.
 */
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const repoRoot = path.resolve(import.meta.dirname, '../..');
const read = (file: string) => fs.readFileSync(path.join(repoRoot, file), 'utf-8');

const release = read('.github/workflows/desktop-release.yml');
const store = read('.github/workflows/desktop-windows-store.yml');

describe('Microsoft Store Windows build', () => {
  it('embeds the WebView2 runtime offline, silently, in the Store config only', () => {
    const storeConfig = JSON.parse(read('packages/desktop/src-tauri/tauri.store.conf.json'));
    expect(storeConfig.bundle.windows.webviewInstallMode).toEqual({ type: 'offlineInstaller', silent: true });
    const baseConfig = JSON.parse(read('packages/desktop/src-tauri/tauri.conf.json'));
    expect(baseConfig.bundle.windows.webviewInstallMode).toBeUndefined();
  });

  it('builds the Store package from the Store config, and the direct release never reads it', () => {
    expect(store).toMatch(/-c src-tauri\/tauri\.store\.conf\.json/);
    expect(release).not.toContain('tauri.store.conf.json');
  });

  it('builds the Store package only when windows_store is set', () => {
    expect(release).toContain('      windows_store:');
    const input = release.slice(release.indexOf('      windows_store:'), release.indexOf('concurrency:'));
    expect(input).toContain('default: false');
    expect(release).toContain('if: inputs.windows_store');
  });

  it('uploads the Store package under a name no release job downloads', () => {
    expect(store).toContain('name: windows-store-x64');
    expect(store).not.toMatch(/^\s+name: release-/m);
    expect(release).toMatch(/pattern: release-\*/);
    const releaseJob = release.indexOf('\n  release:\n');
    expect(releaseJob, 'release job not found in desktop-release.yml').toBeGreaterThan(-1);
    expect(release.slice(releaseJob)).not.toContain('windows-store');
  });

  it.each([
    ['desktop-release.yml', release, 'Bundle Windows installers'],
    ['desktop-windows-store.yml', store, 'Bundle Windows Store installers'],
  ])('%s signs the executables before bundling, and bundles without compiling again', (_file, workflow, bundleStep) => {
    const compile = workflow.search(/- name: Compile Windows (Store )?app before bundling/);
    const sign = workflow.search(/- name: Sign Windows executables before bundling/);
    const bundle = workflow.indexOf(`- name: ${bundleStep}\n`);
    expect(compile).toBeGreaterThan(-1);
    expect(sign).toBeGreaterThan(compile);
    expect(bundle).toBeGreaterThan(sign);
    expect(workflow.slice(compile, sign)).toContain('--no-bundle');
    // `tauri build` would run cargo again and rename a fresh uplifted exe over the signed one.
    const step = workflow.slice(bundle, workflow.indexOf('\n      - name:', bundle + 1));
    expect(step).toMatch(/@tauri-apps\/cli@2\.13\.0 bundle "\$@"/);
    expect(step).not.toMatch(/@tauri-apps\/cli@2\.13\.0 build/);
    expect(step).toContain('--no-binary-patching');
  });
});
