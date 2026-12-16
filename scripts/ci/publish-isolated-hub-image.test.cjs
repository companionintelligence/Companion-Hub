const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { resolve } = require('node:path');

const workflow = readFileSync(resolve(__dirname, '../../.github/workflows/publish-isolated-hub-image.yml'), 'utf8');
const source = workflow.split('\n  source:\n')[1]?.split('\n  publish:\n')[0];
const publish = workflow.split('\n  publish:\n')[1];

test('the source job has no package write credential or persisted checkout', () => {
  assert.ok(source, 'source job exists');
  assert.match(source, /permissions:\n\s+contents: read/);
  assert.doesNotMatch(source, /packages: write|docker\/login-action/);
  assert.equal((source.match(/persist-credentials: false/g) ?? []).length, 2);
  assert.match(source, /push: false/);
  assert.match(source, /outputs: type=oci,dest=/);
});

test('the publisher copies only an artifact and runs no branch code', () => {
  assert.ok(publish, 'publish job exists');
  assert.match(publish, /permissions:\n\s+contents: read\n\s+packages: write/);
  assert.doesNotMatch(publish, /actions\/checkout|docker\/build-push-action|\bpnpm\b|git checkout/);
  assert.match(publish, /actions\/download-artifact/);
  assert.match(publish, /skopeo copy --all/);
  assert.ok(publish.indexOf('Verify archive before registry login') < publish.indexOf('Log in to GHCR'));
  assert.ok(publish.indexOf('Log in to GHCR') < publish.indexOf('Copy archive to unique tag'));
});

test('only the approved standard backport can publish under a run-unique tag', () => {
  assert.doesNotMatch(workflow, /source_sha:\n|source_ref:\n/);
  assert.match(workflow, /V0321_SOURCE_SHA: 9f2c9bbd38ca751ac334b5f2e3e8e4770723f9ea/);
  assert.doesNotMatch(workflow, /CONTEXT_SOURCE_SHA|context-tier/);
  assert.match(workflow, /ci-even-v0321-\$\{source_sha:0:12\}-run-\$\{GITHUB_RUN_ID\}-\$\{GITHUB_RUN_ATTEMPT\}/);
  assert.match(publish, /source_sha="\$V0321_SOURCE_SHA"/);
  assert.doesNotMatch(publish, /crane copy|wrangler deploy|cihub pool update/);
});

test('a publisher-only retry cannot reuse an earlier build attempt', () => {
  assert.match(source, /build_attempt: \$\{\{ steps\.pinned\.outputs\.build_attempt \}\}/);
  assert.match(source, /echo "build_attempt=\$GITHUB_RUN_ATTEMPT"/);
  assert.match(publish, /BUILD_ATTEMPT: \$\{\{ needs\.source\.outputs\.build_attempt \}\}/);
  assert.match(publish, /\[\[ "\$BUILD_ATTEMPT" =~ \^\[1-9\]\[0-9\]\*\$ \]\]/);
  assert.match(publish, /"\$BUILD_ATTEMPT" != "\$GITHUB_RUN_ATTEMPT"/);
  assert.equal((workflow.match(/ci-even-v0321-oci-\$\{\{ github\.run_attempt \}\}/g) ?? []).length, 2);
  assert.ok(publish.indexOf('Require a build from this workflow attempt') < publish.indexOf('Download the exact build artifact'));
});
