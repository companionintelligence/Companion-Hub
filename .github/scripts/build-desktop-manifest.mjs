#!/usr/bin/env node
// Write a release's manifest.json, and its install.sh beside it.
//
// The manifest has the download URL, size and SHA-256 of each installer, of each standalone `cihub`
// program and of install.sh, and the Hub image by digest. install.sh is scripts/install.sh with this
// release's version and the SHA-256 of its Linux `cihub` programs written in.
//
// The desktop app, `cihub self-update`, `cihub fleet install` and the Hub's own update install only
// what a signed manifest names (packages/desktop/src-tauri/src/update_signature.rs,
// packages/common/src/release/signed-release.ts), so this runs in Desktop Release's `sign-manifest`
// job, beside the signing key and away from the R2 upload token. `upload-r2` uploads the result as it is.
//
// Usage: build-desktop-manifest.mjs <artifacts dir> <output file>
// Env:   RELEASE_TAG (v0.3.14), DOWNLOAD_BASE_URL (https://dl.ci.computer), HUB_IMAGE_REPO
//        (ghcr.io/companionintelligence/ci-hub), HUB_IMAGE_DIGEST (sha256:…, the multi-platform image
//        build-container.yml pushed), DATE (optional, ISO 8601)
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const [artifactsDir, outFile] = process.argv.slice(2);
const { RELEASE_TAG, DOWNLOAD_BASE_URL, HUB_IMAGE_REPO, HUB_IMAGE_DIGEST, DATE } = process.env;
if (!artifactsDir || !outFile || !RELEASE_TAG || !DOWNLOAD_BASE_URL) {
  console.error(
    'usage: RELEASE_TAG=… DOWNLOAD_BASE_URL=… HUB_IMAGE_REPO=… HUB_IMAGE_DIGEST=… build-desktop-manifest.mjs <artifacts dir> <output file>',
  );
  process.exit(2);
}
if (!HUB_IMAGE_REPO || !/^sha256:[0-9a-f]{64}$/.test(HUB_IMAGE_DIGEST ?? '')) {
  console.error(
    '::error::HUB_IMAGE_REPO and HUB_IMAGE_DIGEST must name the Hub image by digest: no Hub updates to a release whose manifest lacks it',
  );
  process.exit(1);
}

const VERSION = RELEASE_TAG;
const baseUrl = DOWNLOAD_BASE_URL.replace(/\/+$/, '');
const manifest = {
  version: VERSION.replace(/^v/, ''),
  date: DATE || new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
  platforms: {},
  cihub: {},
  image: { repository: HUB_IMAGE_REPO, digest: HUB_IMAGE_DIGEST },
};

const sha256 = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');

const mappings = [
  ['windows-x86_64', 'release-x86_64-pc-windows-msvc', { msi: '.msi', exe: '-setup.exe' }],
  ['windows-aarch64', 'release-aarch64-pc-windows-msvc', { msi: '.msi', exe: '-setup.exe' }],
  ['darwin-aarch64', 'release-aarch64-apple-darwin', { dmg: '.dmg' }],
  ['darwin-x86_64', 'release-x86_64-apple-darwin', { dmg: '.dmg' }],
  ['linux-x86_64', 'release-x86_64-unknown-linux-gnu', { deb: '.deb', rpm: '.rpm' }],
  ['linux-aarch64', 'release-aarch64-unknown-linux-gnu', { deb: '.deb', rpm: '.rpm' }],
];

for (const [platform, artifactDir, formats] of mappings) {
  const dir = path.join(artifactsDir, artifactDir);
  if (!fs.existsSync(dir)) continue;
  const files = fs.readdirSync(dir);
  // The standalone command-line program, which the GitHub release carries under the same name.
  for (const file of files.filter((name) => name.startsWith('cihub-'))) {
    const bytes = fs.readFileSync(path.join(dir, file));
    manifest.cihub[file] = {
      url: `https://github.com/companionintelligence/Companion-Hub/releases/download/${VERSION}/${file}`,
      size: bytes.length,
      sha256: sha256(bytes),
    };
  }
  const platformData = {};
  for (const [fmt, ext] of Object.entries(formats)) {
    const file = files.find((f) => f.endsWith(ext));
    if (!file) continue;
    const filePath = path.join(dir, file);
    const stat = fs.statSync(filePath);
    // Windows points at the space-free copy upload-desktop-r2.sh puts up (see `upload_windows` there).
    const windows = platform.startsWith('windows');
    const encodedFile = encodeURIComponent(windows ? file.replace(/ /g, '.') : file);
    if (windows && encodedFile.includes('%')) {
      throw new Error(`${file}: a % in a Windows installer URL stops the desktop app's updater from running it`);
    }
    let r2Path;
    if (platform === 'windows-aarch64') r2Path = 'windows/arm64';
    else if (platform.startsWith('windows')) r2Path = 'windows/x64';
    else if (platform === 'darwin-aarch64') r2Path = 'macos/arm';
    else if (platform === 'darwin-x86_64') r2Path = 'macos/intel';
    else if (platform === 'linux-x86_64') r2Path = `linux/${fmt}/x64`;
    else r2Path = `linux/${fmt}/arm`;
    platformData[fmt] = {
      url: `${baseUrl}/${VERSION}/${r2Path}/${encodedFile}`,
      size: stat.size,
      sha256: sha256(fs.readFileSync(filePath)),
    };
  }
  if (Object.keys(platformData).length > 0) {
    manifest.platforms[platform] = platformData;
  }
}

// Only Linux has an install script, and a run that built no Linux programs has nothing for it to install.
if (manifest.cihub['cihub-linux-x64'] || manifest.cihub['cihub-linux-arm64']) {
  const template = path.join(path.dirname(fileURLToPath(import.meta.url)), '../../scripts/install.sh');
  let script = fs.readFileSync(template, 'utf8');
  for (const [name, value] of Object.entries({
    RELEASE_TAG: VERSION,
    DOWNLOAD_BASE_URL: baseUrl,
    CIHUB_LINUX_X64_SHA256: manifest.cihub['cihub-linux-x64']?.sha256 ?? '',
    CIHUB_LINUX_ARM64_SHA256: manifest.cihub['cihub-linux-arm64']?.sha256 ?? '',
  })) {
    // The values go into a script that people run as root, so nothing but these characters gets in.
    if (!/^[\w.:/-]*$/.test(value)) throw new Error(`${name} can't be written into install.sh: ${value}`);
    const blank = `\n${name}=""\n`;
    if (script.split(blank).length !== 2) throw new Error(`scripts/install.sh has no single line ${name}="" to fill in`);
    script = script.replace(blank, `\n${name}="${value}"\n`);
  }
  fs.writeFileSync(path.join(path.dirname(outFile), 'install.sh'), script);
  manifest.install_script = { url: `${baseUrl}/${VERSION}/install.sh`, size: Buffer.byteLength(script), sha256: sha256(script) };
}

fs.writeFileSync(outFile, JSON.stringify(manifest, null, 2));
console.log(JSON.stringify(manifest, null, 2));
