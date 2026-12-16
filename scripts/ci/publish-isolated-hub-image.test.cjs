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

test('only reviewed source SHAs and run-unique canary tags can publish', () => {
  assert.doesNotMatch(workflow, /source_sha:\n|source_ref:\n/);
  assert.match(workflow, /V0321_SOURCE_SHA: [0-9a-f]{40}/);
  assert.match(workflow, /CONTEXT_SOURCE_SHA: [0-9a-f]{40}/);
  assert.match(workflow, /ci-even-\$\{VARIANT\}-\$\{source_sha:0:12\}-run-\$\{GITHUB_RUN_ID\}-\$\{GITHUB_RUN_ATTEMPT\}/);
  assert.match(publish, /case "\$VARIANT" in[\s\S]*v0321\) source_sha="\$V0321_SOURCE_SHA"[\s\S]*context-tier\) source_sha="\$CONTEXT_SOURCE_SHA"/);
  assert.doesNotMatch(publish, /crane copy|wrangler deploy|cihub pool update/);
});
