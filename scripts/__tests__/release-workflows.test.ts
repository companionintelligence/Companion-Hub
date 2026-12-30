/**
 * Structural guards on the release workflows.
 *
 * Hub 0.2.44 shipped bundles pinning an image no workflow published, and nothing caught it
 * because the wiring lives in YAML that no test looked at (#920). These assertions are
 * deliberately textual — matching the existing docker-compose-sync test — so they need no
 * YAML parser and fail loudly if the release path is rewired.
 */
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const repoRoot = path.resolve(import.meta.dirname, '../..');
const workflowsDir = path.join(repoRoot, '.github/workflows');

function readWorkflow(name: string) {
  return fs.readFileSync(path.join(workflowsDir, name), 'utf-8');
}

const buildContainer = readWorkflow('build-container.yml');
const desktopRelease = readWorkflow('desktop-release.yml');
const playUpload = readWorkflow('mobile-play-upload.yml');
const dockerfile = fs.readFileSync(path.join(repoRoot, 'Dockerfile'), 'utf-8');
const updaterScript = fs.readFileSync(path.join(repoRoot, 'scripts/updater/update.sh'), 'utf-8');
const desktopHubLifecycle = fs.readFileSync(path.join(repoRoot, 'packages/desktop/src-tauri/src/hub_manager/lifecycle.rs'), 'utf-8');
const desktopHubContainers = fs.readFileSync(path.join(repoRoot, 'packages/desktop/src-tauri/src/hub_manager/containers.rs'), 'utf-8');

const GATE_JOB = 'verify-anonymous-pull:';

/** The jobs of desktop-release.yml that run the tests, and the workflow each one calls. */
const TEST_JOBS = {
  tests: 'ci.yml',
  'integration-tests': 'integration-tests.yml',
  'image-boot': 'image-boot.yml',
  'desktop-tests': 'desktop-tests.yml',
};

/**
 * Source of the pull-gate job.
 *
 * Asserts the marker exists first: `indexOf` returns -1 when the job is renamed, and
 * `slice(-1)` would then yield a single character on which every `not.toContain`
 * assertion passes vacuously.
 */
function gateSource() {
  const start = buildContainer.indexOf(GATE_JOB);
  expect(start, `${GATE_JOB} job not found in build-container.yml`).toBeGreaterThan(-1);
  return buildContainer.slice(start);
}

describe('desktop-release.yml', () => {
  it('threads the release tag into the container build', () => {
    // Without this the container build never learns the version the bundles compile in,
    // so a production release publishes no versioned image at all.
    expect(desktopRelease).toContain('uses: ./.github/workflows/build-container.yml');
    expect(desktopRelease).toMatch(/tag:\s*\$\{\{\s*inputs\.tag\s*\}\}/);
  });

  // The build job runs in the production Environment (the signing credentials) whatever the target.
  it('refuses a production release off dev, and a tag that is not a release tag, before any job with secrets', () => {
    const guard = desktopReleaseJob('check-release-inputs');
    expect(guard).toMatch(/\n {4}permissions:\n {6}contents: read\n {4}outputs:\n {6}phone: [^\n]+\n {4}steps:\n/);
    expect(guard).not.toContain('secrets.');
    expect(guard).toContain('[ "$RELEASE_ENVIRONMENT" = "production" ] && [ "$RELEASE_REF" != "refs/heads/dev" ]');
    expect(guard).toMatch(/RELEASE_TAG: \$\{\{ inputs\.tag \}\}/);
    // Read from the environment, never interpolated into the script.
    const scripts = [...guard.matchAll(/\n {8}run: (?:\|\n(?: {10}[^\n]*\n)+|[^\n]+\n)/g)].map((match) => match[0]);
    expect(scripts).toHaveLength(4);
    for (const script of scripts) expect(script).not.toContain('${{');
    expect(waitsFor('build-container', 'check-release-inputs')).toBe(true);
  });

  it('asks for the Play release notes first, whenever the run will send the phone app to Play', () => {
    // phone-android runs after the release: without this the release is public before the missing notes stop it.
    const guard = desktopReleaseJob('check-release-inputs');
    const step = guard.slice(guard.indexOf('- name: Check the Play release notes'));
    expect(step).toContain("if: steps.phone.outputs.build == 'true'\n");
    expect(step).toContain('run: node packages/mobile/scripts/play-notes.mjs "$RELEASE_TAG"');
    // The phone jobs read the same decision.
    expect(guard).toContain('\n    outputs:\n      phone: ${{ steps.phone.outputs.build }}\n');
    for (const name of ['phone-android-build', 'phone-android']) expect(waitsFor(name, 'check-release-inputs'), name).toBe(true);
  });

  it('asks for the release notes first, for every production release that is not a prerelease', () => {
    // The release job puts them at the top of the GitHub Release, which is public as soon as it exists.
    const guard = desktopReleaseJob('check-release-inputs');
    const condition = "if: inputs.environment == 'production' && !inputs.prerelease\n";
    const checkout = guard.slice(guard.indexOf('- name: Checkout'));
    expect(checkout).toContain(condition);
    expect(checkout).toMatch(/\n {12}docs\/release-notes\n/);
    expect(checkout).toMatch(/\n {12}scripts\/release\n/);
    const step = guard.slice(guard.indexOf('- name: Check the release notes'));
    expect(step).toContain(condition);
    expect(step).toContain('run: node scripts/release/release-notes.mjs check "$RELEASE_TAG"');
  });

  it('decides on the phone app from the phone input, the tag and the commit being released', () => {
    const guard = desktopReleaseJob('check-release-inputs');
    const step = guard.slice(guard.indexOf('- name: Decide on the phone app'));
    expect(step).toContain('\n        id: phone\n');
    expect(step).toContain('PHONE_MODE: ${{ inputs.phone }}');
    expect(step).toContain('node scripts/release/phone-plan.mjs "$PHONE_MODE" "$RELEASE_TAG" "$GITHUB_SHA"');
    // phone-plan.mjs diffs against the last mobile-v tag: a shallow clone has neither.
    expect(guard).toMatch(/\n {10}fetch-depth: 0\n/);
    const input = desktopRelease.slice(desktopRelease.indexOf('\n      phone:\n'), desktopRelease.indexOf('\njobs:\n'));
    expect(input).toContain(
      "\n        default: 'auto'\n        type: choice\n        options:\n          - auto\n          - always\n          - skip\n",
    );
  });

  it('writes the release page from the notes, the downloads and the list of pull requests', () => {
    const release = desktopReleaseJob('release');
    const page = release.slice(release.indexOf('- name: Write the release page'), release.indexOf('- name: Create GitHub Release'));
    expect(page).toContain(
      'node scripts/release/release-notes.mjs page "$RELEASE_TAG" "$RELEASE_ENVIRONMENT" "$generated" "$RUNNER_TEMP/release-page.md"',
    );
    expect(page).toContain('releases/generate-notes');
    const create = release.slice(release.indexOf('- name: Create GitHub Release'));
    expect(create).toContain('\n          body_path: ${{ runner.temp }}/release-page.md\n');
    // Either would add a second copy of the text: generate_release_notes appends GitHub's list again.
    expect(create).not.toMatch(/\n {10}(body|generate_release_notes):/);
  });

  it('runs the guard as the only job with no dependency', () => {
    const roots = desktopReleaseJobs().filter((name) => needsOf(name).length === 0);
    expect(roots).toEqual(['check-release-inputs']);
  });

  // build-container moves the channel tag and adds the version to Portal's registry, where Hubs look for updates.
  // A test that failed after it could no longer stop the version from reaching them.
  it('publishes no image before the full tests, the integration tests and the image boot have passed', () => {
    expect(needsOf('build-container')).toEqual(Object.keys(TEST_JOBS));
    // Without an `if`, a job runs only when everything it needs succeeded, and no input can skip the tests.
    for (const name of ['build-container', ...Object.keys(TEST_JOBS)]) expect(desktopReleaseJob(name), name).not.toMatch(/\n {4}if:/);
    for (const [name, file] of Object.entries(TEST_JOBS)) expect(calledBy(name), name).toBe(file);
  });

  it('gives the workflows it runs side by side concurrency groups that differ', () => {
    // `github.workflow` is the caller's name in a called workflow. Two that both use only that and the ref share
    // one group, and the one that starts last cancels the other.
    const calls = desktopReleaseJobs().flatMap((name) => {
      const file = calledBy(name);
      const group = file && readWorkflow(file).match(/\nconcurrency:\n {2}group: (.+)\n/)?.[1];
      return group ? [{ name, group }] : [];
    });
    expect(calls.map(({ name }) => name)).toEqual(expect.arrayContaining(Object.keys(TEST_JOBS)));
    for (const one of calls) {
      const sideBySide = calls.filter(({ name }) => name !== one.name && !waitsFor(name, one.name) && !waitsFor(one.name, name));
      expect(
        sideBySide.filter(({ group }) => group === one.group).map(({ name }) => name),
        `share a group with ${one.name}`,
      ).toEqual([]);
    }
  });

  it.each(Object.entries(TEST_JOBS))('grants %s what %s asks for', (name, file) => {
    // A called workflow that asks for more than its caller grants stops the whole run from starting.
    const asked = readWorkflow(file).match(/\npermissions:\n((?: {2}[a-z-]+: [a-z]+\n)+)/)?.[1];
    expect(asked, `no permissions at the top of ${file}`).toBeDefined();
    expect(desktopReleaseJob(name)).toContain(`\n    permissions:\n${asked?.replace(/^/gm, '    ').trimEnd()}\n`);
  });

  // Hub 0.2.44 shipped pinning an image nobody could pull (#920). build-container includes the anonymous-pull
  // gate, and the builds start beside it to save time, so what stops that from shipping again is that every
  // job able to publish waits for it.
  it('publishes nothing before the container job and every desktop build have succeeded', () => {
    const release = desktopReleaseJob('release');
    expect(needsOf('release')).toEqual(['build-container', 'build']);
    // Without an `if`, a job runs only when everything it needs succeeded.
    expect(release).not.toMatch(/\n {4}if:/);

    // A new job that starts before the image is verified has to be added here on purpose.
    const early = desktopReleaseJobs().filter((name) => !waitsFor(name, 'build-container'));
    expect(early).toEqual(['check-release-inputs', ...Object.keys(TEST_JOBS), 'build-container', 'build', 'phone-android-build']);
    for (const name of [
      'sign-manifest',
      'upload-r2',
      'finalize-release-page',
      'publish-package-managers',
      'phone-android',
      'phone-tag',
      'release-check',
    ]) {
      expect(waitsFor(name, 'release'), `${name} does not wait for release`).toBe(true);
    }
    // always() and friends switch off the implied "everything before me succeeded".
    for (const name of desktopReleaseJobs()) {
      const condition = desktopReleaseJob(name).match(/\n {4}if: (.+)\n/)?.[1] ?? '';
      if (/\b(always|cancelled|failure)\(\)/.test(condition)) expect(condition, name).toContain("needs.release.result == 'success'");
    }
  });

  it('gives the jobs that start before the image is verified nothing to publish with', () => {
    for (const name of [...Object.keys(TEST_JOBS), 'build', 'phone-android-build']) {
      const job = desktopReleaseJob(name);
      expect(needsOf(name)).toEqual(['check-release-inputs']);
      expect(job).toMatch(/\n {4}permissions:\n {6}contents: read\n/);
      expect(job).not.toContain('contents: write');
      expect(job).not.toMatch(/CF_R2_DL_API_TOKEN|CI_PACKAGE_MANAGERS_TOKEN|DESKTOP_UPDATE_SIGNING_KEY|GITHUB_TOKEN|gh release/);
    }
  });

  it('gives each macOS target its own Rust cache', () => {
    // Both build on the same runner, and the cache action's key does not name the target.
    expect(desktopReleaseJob('build')).toContain("key: ${{ runner.os == 'macOS' && matrix.target || '' }}\n");
  });

  it('publishes Homebrew and Scoop only after the installers are on the CDN', () => {
    // The cask and the Scoop manifest install from dl.ci.computer, and the generator reads that release's
    // manifest.json, which upload-r2 writes. Without this dependency the two jobs race.
    const marker = '  publish-package-managers:';
    const start = desktopRelease.indexOf(marker);
    expect(start, `${marker} job not found in desktop-release.yml`).toBeGreaterThan(-1);
    const job = desktopRelease.slice(start, desktopRelease.indexOf('\n\n', start));
    expect(job).toMatch(/needs:\s*\[[^\]]*\bupload-r2\b[^\]]*\]/);
  });

  it('builds and sends the phone app only for a production release that is not a prerelease', () => {
    // A dev or prerelease run must not put a build in front of Play testers. The plan output is empty for those
    // runs, so the first two conditions are what keeps them out; the third is phone=auto, always or skip.
    for (const name of ['phone-android-build', 'phone-android']) {
      expect(desktopReleaseJob(name)).toContain(
        "\n    if: inputs.environment == 'production' && !inputs.prerelease && needs.check-release-inputs.outputs.phone == 'true'\n",
      );
    }
  });

  it('records the phone release only once Play has the build', () => {
    // phone=auto compares against this tag. A tag for a build Play never got would skip the next phone app.
    const job = desktopReleaseJob('phone-tag');
    expect(needsOf('phone-tag')).toEqual(['phone-android']);
    expect(job).not.toMatch(/\n {4}if:/);
    expect(job).toMatch(/\n {4}permissions:\n {6}contents: write\n {4}steps:\n/);
    expect(job).toContain('tag="mobile-${RELEASE_TAG%%-*}"');
    expect(job).toContain('-f ref="refs/tags/$tag" -f sha="$RELEASE_SHA"');
    expect(job).not.toContain('secrets.');
  });

  it('builds the phone app at the start and sends it only after the release exists', () => {
    const build = desktopReleaseJob('phone-android-build');
    expect(build).toContain('uses: ./.github/workflows/mobile-release.yml');
    expect(build).toMatch(/version_name: \$\{\{ inputs\.tag \}\}/);
    // Without it the called workflow would send the bundle to Play itself, before the release.
    expect(build).toMatch(/\n {6}hold_upload: true\n/);

    const send = desktopReleaseJob('phone-android');
    expect(needsOf('phone-android')).toEqual(['check-release-inputs', 'release', 'phone-android-build']);
    expect(send).toContain('uses: ./.github/workflows/mobile-play-upload.yml');
    for (const [input, output] of [
      ['artifact', 'artifact'],
      ['version_name', 'name'],
      ['play', 'play'],
    ]) {
      expect(send).toContain(`\n      ${input}: \${{ needs.phone-android-build.outputs.${output} }}\n`);
    }
    // The signing key stays with the build.
    expect(send.match(/secrets\.[A-Z0-9_]+/g)).toEqual(['secrets.PLAY_SERVICE_ACCOUNT_JSON']);
  });
});

describe('mobile-release.yml', () => {
  const mobileRelease = readWorkflow('mobile-release.yml');

  it('refuses a real Play upload off dev', () => {
    // Desktop Release only calls it from dev; a hand dispatch must not ship a branch to testers.
    expect(mobileRelease).toContain('[ "${DRY_RUN_INPUT}" = "false" ] && [ "${RELEASE_REF}" != "refs/heads/dev" ]');
  });

  it('runs one build and one Play upload at a time, in groups that differ', () => {
    // Same-minute builds would share a version code, and overlapping Play edits invalidate each other. A hand
    // run holds the build's group while it calls the upload, so one shared group would make it wait for itself.
    expect(mobileRelease).toMatch(/\nconcurrency:\n {2}group: mobile-release-android\n {2}cancel-in-progress: false\n/);
    expect(playUpload).toMatch(/\nconcurrency:\n {2}group: mobile-play-upload-android\n {2}cancel-in-progress: false\n/);
  });

  it('uploads after a hand run, unless the caller holds the upload', () => {
    // A hand run has no hold_upload input. Missing reads as false, so the condition must be the negated form.
    const upload = mobileRelease.slice(mobileRelease.indexOf('\n  upload:\n'));
    expect(upload).toContain("\n    if: needs.version.outputs.play != 'none' && !inputs.hold_upload\n");
    expect(upload).toContain('\n    needs: [version, android]\n');
    expect(upload).toContain('uses: ./.github/workflows/mobile-play-upload.yml');
  });
});

describe('mobile-play-upload.yml', () => {
  it('names each Play release after its version', () => {
    // scripts/release-check.mjs reads the version from the release name; clock-numbered codes carry none.
    expect(playUpload.match(/releaseName: \$\{\{ inputs\.version_name \}\}/g)).toHaveLength(2);
  });

  it('is the only workflow that talks to Play, and holds no signing key', () => {
    const others = fs.readdirSync(workflowsDir).filter((file) => file.endsWith('.yml') && file !== 'mobile-play-upload.yml');
    for (const file of others) expect(readWorkflow(file), file).not.toMatch(/uses: r0adkll\/upload-google-play@/);
    expect(playUpload).not.toContain('ANDROID_KEY');
  });

  it('refuses an empty artifact name and a real upload off dev before it downloads anything', () => {
    // download-artifact takes every artifact of the run when the name is empty.
    const guard = playUpload.indexOf('- name: Refuse an upload without a bundle, or a real one off dev');
    expect(guard).toBeGreaterThan(-1);
    expect(guard).toBeLessThan(playUpload.indexOf('uses: actions/download-artifact@'));
    expect(playUpload).toContain('if [ -z "${ARTIFACT}" ]; then');
    expect(playUpload).toContain('if [ "${RELEASE_REF}" != "refs/heads/dev" ]; then');
    expect(playUpload).toMatch(/\n {10}name: \$\{\{ inputs\.artifact \}\}\n/);
  });
});

/** One job of desktop-release.yml, from its name to the next job. */
function desktopReleaseJob(name: string) {
  const marker = `\n  ${name}:\n`;
  const start = desktopRelease.indexOf(marker);
  expect(start, `${name} job not found in desktop-release.yml`).toBeGreaterThan(-1);
  const next = desktopRelease.slice(start + marker.length).search(/\n {2}[a-z0-9-]+:\n/);
  return next === -1 ? desktopRelease.slice(start) : desktopRelease.slice(start, start + marker.length + next);
}

/** Every job of desktop-release.yml, in order. */
function desktopReleaseJobs() {
  return [...desktopRelease.slice(desktopRelease.indexOf('\njobs:\n')).matchAll(/\n {2}([a-z0-9-]+):\n/g)].map((match) => match[1] as string);
}

/** The jobs a job names in its one-line `needs:`. */
function needsOf(name: string) {
  const needs = desktopReleaseJob(name).match(/\n {4}needs:([^\n]*)\n/)?.[1];
  if (needs === undefined) return [];
  const names = needs.match(/[a-z0-9-]+/g) ?? [];
  // A list written over several lines would otherwise read as "needs nothing".
  expect(names.length, `cannot read the needs of ${name}`).toBeGreaterThan(0);
  return names as string[];
}

/** The workflow of this repository that a job calls, if it calls one. */
function calledBy(name: string) {
  return desktopReleaseJob(name).match(/\n {4}uses: \.\/\.github\/workflows\/([\w-]+\.yml)\n/)?.[1];
}

/** Whether a job waits for another, directly or through the jobs it needs. */
function waitsFor(name: string, target: string): boolean {
  return needsOf(name).some((need) => need === target || waitsFor(need, target));
}

describe('desktop-release.yml update manifest', () => {
  // The desktop app installs only what a manifest signed by a key it pins names. The key and the R2
  // token sit in different jobs, so holding one of them is not enough to put an installer on desktops.
  it('signs the manifest in a job that has the signing key and no R2 token', () => {
    const job = desktopReleaseJob('sign-manifest');
    expect(job).toContain('secrets.DESKTOP_UPDATE_SIGNING_KEY');
    expect(job).toContain('sign-desktop-manifest.mjs update-manifest/manifest.json "${{ inputs.environment }}"');
    expect(job).toMatch(/environment:\s*\$\{\{\s*inputs\.environment\s*\}\}-update-signing\n/);
    expect(job).not.toContain('CF_R2_DL_API_TOKEN');
    expect(job).not.toContain('CLOUDFLARE_API_TOKEN');
  });

  it('signs the image that this run pushed, by the digest the push reported', () => {
    expect(buildContainer).toMatch(/\n {8}id: build\n {8}uses: docker\/build-push-action@/);
    expect(buildContainer).toContain('image_digest: ${{ steps.build.outputs.digest }}');
    expect(buildContainer).toMatch(/image_digest:\n {8}value: \$\{\{ jobs\.deploy\.outputs\.image_digest \}\}/);
    expect(gateSource()).toContain('crane manifest "${IMAGE_REPO}@${IMAGE_DIGEST}"');

    const job = desktopReleaseJob('sign-manifest');
    expect(job).toMatch(/needs:\s*\[[^\]]*\bbuild-container\b[^\]]*\]/);
    expect(job).toContain('HUB_IMAGE_REPO: ${{ needs.build-container.outputs.image_repo }}');
    expect(job).toContain('HUB_IMAGE_DIGEST: ${{ needs.build-container.outputs.image_digest }}');
  });

  it('tells cihub which releases to trust before compiling it', () => {
    const environment = desktopRelease.indexOf('echo "CI_HUB_ENVIRONMENT=${{ inputs.environment }}"');
    expect(environment).toBeGreaterThan(-1);
    expect(environment).toBeLessThan(desktopRelease.indexOf('node scripts/build-standalone-cli.cjs'));
  });

  it('uploads the signed manifest in a job that has the R2 token and no signing key', () => {
    const job = desktopReleaseJob('upload-r2');
    expect(job).toMatch(/needs:\s*\[[^\]]*\bsign-manifest\b[^\]]*\]/);
    expect(job).toContain('name: desktop-update-manifest');
    expect(job).toContain('MANIFEST_DIR: update-manifest');
    expect(job).not.toContain('DESKTOP_UPDATE_SIGNING_KEY');
  });

  // Each job has its own GitHub Environment, so the signing key and the R2 token sit behind
  // separate protection rules.
  it('runs signing and upload in different GitHub Environments', () => {
    const environmentOf = (name: string) => desktopReleaseJob(name).match(/\n {4}environment: (.+)\n/)?.[1];
    expect(environmentOf('sign-manifest')).toBe('${{ inputs.environment }}-update-signing');
    expect(environmentOf('upload-r2')).toBe('${{ inputs.environment }}');
  });

  it('stamps the build date the app compares update manifests with', () => {
    expect(desktopRelease).toContain('echo "CI_HUB_BUILD_DATE=$(date -u +%Y-%m-%dT%H:%M:%SZ)"');
  });

  it('refuses to build an app that has no update key for its environment, before compiling', () => {
    const step = desktopRelease.indexOf('- name: Require an update signing key in the app');
    expect(step).toBeGreaterThan(-1);
    expect(step).toBeLessThan(desktopRelease.search(/tauri-apps\/cli@[\d.]+ build/));
    const check = desktopRelease.slice(step, step + 1200);
    expect(check).toContain('listedKeys(source, list).length === 0');
    expect(check).toContain('PRODUCTION_UPDATE_KEYS_SLH_DSA');
    expect(check).toContain('DEV_UPDATE_KEYS_SLH_DSA');
  });

  it('gives the signing keys to no other job', () => {
    // Each key is named twice: the environment variable and the secret it comes from.
    for (const secret of [/DESKTOP_UPDATE_SIGNING_KEY\b(?!_)/g, /DESKTOP_UPDATE_SIGNING_KEY_SLH_DSA\b/g]) {
      expect(desktopRelease.match(secret)).toHaveLength(2);
      expect(desktopReleaseJob('sign-manifest').match(secret)).toHaveLength(2);
    }
  });

  // Node 22 cannot make the SLH-DSA signature the app requires (docs/adr/003-post-quantum-update-signing.md).
  it('signs on Node 26', () => {
    expect(desktopReleaseJob('sign-manifest')).toMatch(/uses: actions\/setup-node@[0-9a-f]{40} # v[\d.]+\n\s+with:\n\s+node-version: '26'/);
  });
});

describe('build-container.yml', () => {
  it('accepts a tag input on both trigger types', () => {
    const dispatchBlock = buildContainer.slice(buildContainer.indexOf('workflow_dispatch:'), buildContainer.indexOf('workflow_call:'));
    const callBlock = buildContainer.slice(buildContainer.indexOf('workflow_call:'), buildContainer.indexOf('jobs:'));
    expect(dispatchBlock).toContain('tag:');
    expect(callBlock).toContain('tag:');
  });

  it('derives its references from the shared resolver rather than inline shell', () => {
    // The resolver mirrors default_hub_image(); duplicating the rules in YAML is how the
    // published image and the pinned image drift apart.
    expect(buildContainer).toContain('scripts/release/resolve-hub-image-tags.cjs');
  });

  it('publishes the channel tag plus a conditional version tag', () => {
    expect(buildContainer).toContain('type=raw,value=${{ steps.tags.outputs.channel_tag }}');
    expect(buildContainer).toContain('type=raw,value=${{ steps.tags.outputs.version }}');
    expect(buildContainer).toContain("enable=${{ steps.tags.outputs.version != '' }}");
  });

  // The Hub self-updater identifies a release build by this label. Left to metadata-action it is the
  // first tag, the channel, so the published 0.2.71 image reported `latest`.
  it('stamps the release version, not the channel tag, as the OCI version label', () => {
    expect(buildContainer).toContain('org.opencontainers.image.version=${{ steps.tags.outputs.version || steps.tags.outputs.channel_tag }}');
  });

  it('never adds a v prefix to published tags', () => {
    // hub_env.rs strips the `v` when composing its pin, so a v-prefixed tag is unpullable.
    expect(buildContainer).not.toContain('prefix=v');
  });

  it('keeps multi-arch builds on the build step itself', () => {
    // Apple Silicon and ARM64 Linux are shipped desktop targets. Asserted as an indented
    // YAML key, not a bare substring: the same text also appears inside the gate's error
    // message, so a plain `toContain` stays green even if the real `platforms:` key is
    // deleted.
    expect(buildContainer).toMatch(/^ +platforms: linux\/amd64,linux\/arm64$/m);
  });

  it('mirrors the versioned tag to Portal so update listing sees semver tags', () => {
    expect(buildContainer).toContain('${PORTAL}/ci-hub:${VERSION}');
    expect(buildContainer).not.toContain('${PORTAL}/ci-os-hub:');
  });

  it('sources the Portal versioned mirror from the versioned image, not the channel tag', () => {
    // This workflow also runs on pushes to main, so :latest can move between the build and
    // the mirror; copying from the channel tag would publish a different digest under the
    // version's name and desync Portal listing from what Docker actually pulls.
    expect(buildContainer).toContain('VERSIONED_IMAGE="${{ steps.tags.outputs.image_repo }}:${VERSION}"');
    expect(buildContainer).toContain('crane copy "${VERSIONED_IMAGE}" "${PORTAL}/ci-hub:${VERSION}"');
  });

  it('proves Portal Basic credentials before crane copy', () => {
    // crane auth login only writes docker config. Without this GET /v2/_catalog probe,
    // a mismatched PORTAL_REGISTRY_* pair fails later as an opaque dest-HEAD 401.
    const portalStep = buildContainer.slice(buildContainer.indexOf('- name: Push to Portal registry'));
    const thisStep = portalStep.split('\n      - name:')[0];
    expect(thisStep).toContain('/v2/_catalog');
    expect(thisStep).toContain('docker login');
    expect(thisStep).toMatch(/CATALOG_CODE/);
  });

  it('fails the Portal mirror step on a failed copy instead of masking it', () => {
    // The step has a trailing conditional; without `set -e` its exit status would be that
    // conditional's, hiding an earlier login/copy failure and making the warn step dead.
    const portalStep = buildContainer.slice(buildContainer.indexOf('- name: Push to Portal registry'));
    expect(portalStep).toContain('set -euo pipefail');
  });

  it('fails the Portal mirror when credentials are missing instead of skipping', () => {
    const portalStep = buildContainer.slice(buildContainer.indexOf('- name: Push to Portal registry'));
    const thisStep = portalStep.split('\n      - name:')[0];
    expect(thisStep).not.toContain('continue-on-error: true');
    expect(thisStep).not.toMatch(/if:\s*env\.PORTAL_USER/);
    expect(thisStep).toMatch(/-z\s+"\$\{PORTAL_USER\}"/);
  });

  it('warns whenever the Portal mirror did not succeed', () => {
    expect(buildContainer).toContain("steps.portal.outcome != 'success'");
  });

  it('gates the release on an anonymous pull check that depends on the build', () => {
    expect(buildContainer).toContain('verify-anonymous-pull:');
    expect(buildContainer).toMatch(/verify-anonymous-pull:[\s\S]*?needs:\s*deploy/);
  });

  it('runs the gate without registry credentials', () => {
    // Every step in the original pipeline was authenticated, which is exactly why a private
    // package went unnoticed. The gate must look like a first-time user.
    const gate = gateSource();
    expect(gate).toContain('DOCKER_CONFIG');
    expect(gate).not.toContain('docker/login-action');
    expect(gate).toContain('crane manifest');
  });

  it('asserts both shipped architectures are present', () => {
    const gate = gateSource();
    expect(gate).toContain('amd64');
    expect(gate).toContain('arm64');
  });

  it('asserts image config architecture and runtime uname/node arch per platform', () => {
    // Manifest index strings alone miss BUILDPLATFORM bugs that put amd64 Node in the arm64 slot.
    const gate = gateSource();
    expect(gate).toContain('crane config --platform');
    expect(gate).toContain('uname -m');
    expect(gate).toContain('process.arch');
    expect(gate).toContain('TARGETPLATFORM');
  });

  it('installs binfmt in the gate job so arm64 containers can run on amd64 runners', () => {
    const gate = gateSource();
    expect(gate).toContain('setup-qemu-action');
    const dockerRunAt = gate.indexOf('docker run --rm --platform');
    const qemuAt = gate.indexOf('setup-qemu-action');
    expect(qemuAt, 'QEMU must be set up before docker run platform checks').toBeGreaterThan(-1);
    expect(dockerRunAt, 'docker run platform checks must exist').toBeGreaterThan(-1);
    expect(qemuAt).toBeLessThan(dockerRunAt);
  });

  it('refuses to pass when there is no reference to verify', () => {
    // The verification loop iterates over the resolved references. If desktop_ref were
    // ever empty the loop would simply not run and the job would go green having proved
    // nothing — the same silent-pass failure mode that let #920 ship.
    const gate = gateSource();
    expect(gate).toContain('DESKTOP_REF');
    expect(gate).toMatch(/-z\s+"\$\{DESKTOP_REF\}"/);
  });

  it('refuses to pass when the published version and the verified reference disagree', () => {
    // Otherwise a drift between resolver and workflow could verify :latest while the
    // pinned version tag is absent.
    const gate = gateSource();
    expect(gate).toMatch(/-n\s+"\$\{VERSION\}"/);
    expect(gate).toContain('${IMAGE_REPO}:${VERSION}');
  });
});

describe('Dockerfile runner stage', () => {
  it('skips in-stage process.arch check on cross-builds and re-binds runner to TARGETPLATFORM', () => {
    // RUN --platform is not valid stable Dockerfile syntax (parse error on GHA buildx).
    // Cross-builds (linux/arm64->amd64) defer to verify-anonymous-pull; native builds
    // still assert process.arch matches TARGETARCH in the runner stage.
    const runnerSection = dockerfile.slice(dockerfile.indexOf('FROM --platform=${TARGETPLATFORM} runner_base AS runner'));
    expect(runnerSection).toContain('FROM --platform=${TARGETPLATFORM} runner_base AS runner');
    expect(runnerSection).toContain('BUILDPLATFORM');
    expect(runnerSection).toContain('verify-anonymous-pull validates the pushed image');
    expect(runnerSection).not.toContain('RUN --platform=$TARGETPLATFORM');
  });
});

describe('no workflow publishes to the private ci-os-hub package', () => {
  const workflows = fs.readdirSync(workflowsDir).filter((file) => file.endsWith('.yml') || file.endsWith('.yaml'));

  it.each(workflows)('%s does not reference ghcr.io/…/ci-os-hub as an image', (file) => {
    // ci-os-hub remains valid as a compose service name; the GHCR package and Portal
    // listing path are both ci-hub. This catches a regression to the private package.
    const content = readWorkflow(file);
    expect(content).not.toMatch(/ghcr\.io\/companionintelligence\/ci-os-hub/);
  });
});

describe('uninstall cleanup supports both Hub identity generations', () => {
  const cleanupFiles = [
    'distribution/scripts/uninstall-cleanup.sh',
    'distribution/scripts/uninstall-cleanup.ps1',
    'distribution/scripts/update-package-manifests.sh',
    'distribution/scoop/companion-hub.json',
    'distribution/publish/scoop-bucket/companion-hub.json',
  ];

  it.each(cleanupFiles)('%s discovers canonical and legacy labels and networks', (file) => {
    const content = fs.readFileSync(path.join(repoRoot, file), 'utf-8');

    expect(content).toContain('ci-hub.managed=true');
    expect(content).toContain('ci-os-hub.managed=true');
    expect(content).toContain('ci-hub_network');
    expect(content).toContain('ci-os-hub_network');
  });
});

describe('Hub service rename upgrade compatibility', () => {
  it('removes renamed service orphans during headless updates', () => {
    expect(updaterScript).toContain('up -d --remove-orphans');
  });

  it('removes renamed service orphans on every desktop start and stop path', () => {
    // Slice one function out of lifecycle.rs, asserting the marker exists first. A missing marker
    // makes indexOf return -1, and slice(a, -1) then runs to the end of the file — every
    // `toMatch` below would pass on some unrelated function's body. That is not hypothetical: the
    // end marker here used to be `pub fn pull_hub_images`, a name that has never existed in this
    // repo, so the `start` region silently covered everything after start_hub_inner.
    const region = (from: string, to: string) => {
      const start = desktopHubLifecycle.indexOf(from);
      expect(start, `marker not found in lifecycle.rs: ${from}`).toBeGreaterThanOrEqual(0);
      const end = desktopHubLifecycle.indexOf(to, start + from.length);
      expect(end, `marker not found after ${from} in lifecycle.rs: ${to}`).toBeGreaterThan(start);
      return desktopHubLifecycle.slice(start, end);
    };

    const start = region('fn start_hub_inner', 'pub(crate) fn persist_config_hash');
    const stopForUpdate = region('pub fn stop_hub_for_update', 'pub fn stop_hub(');
    const stop = region('pub fn stop_hub(', 'pub fn stop_managed_app_containers');

    expect(start).toMatch(/"up"\.to_string\(\),\s*"-d"\.to_string\(\),\s*"--remove-orphans"\.to_string\(\)/);
    expect(start).toMatch(/"up",\s*"-d",\s*"--remove-orphans",\s*HUB_QUEUE/);
    // Both stops take the stack down through one helper, which containers.rs holds.
    expect(stopForUpdate).toContain('compose_down_hub_stack(');
    expect(stop).toContain('compose_down_hub_stack(');
    const helper = desktopHubContainers.split('fn compose_down_hub_stack(')[1]?.split('\n}')[0];
    expect(helper).toMatch(/"down",\s*"--remove-orphans"/);
  });
});

it('bundled app entrypoints default to the canonical Hub DNS name', () => {
  const openclawEntrypoint = fs.readFileSync(
    path.join(repoRoot, 'packages/backend/src/modules/app-lifecycle/data/openclaw-ci-entrypoint.sh'),
    'utf-8',
  );

  expect(openclawEntrypoint).toContain('HUB_URL:-http://ci-hub:5002');
  expect(openclawEntrypoint).not.toContain('HUB_URL:-http://ci-os-hub:5002');
});
