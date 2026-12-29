# Hub Home

2026-12-28 · Codex · Home dashboard redesign · @docs/agent/AGENT_WORKFLOW.md

## Goal

Make it easier to see this machine’s capacity, find an app, and act on a problem. Preserve the existing data, guest access and operational controls.

## Changes

- Combined CPU, disk and memory into one strip using the existing system query. A refresh error identifies the last successful snapshot. Missing measurements stay distinct from zero.
- Added name, identifier and address search to the signed-in app grid and list. The same app details, retry action, queue, alerts and batch confirmations remain available.
- Kept guest tiles and permissions separate. Each install retry control names its app.
- Updated the dashboard components, disk helper, shared retry label, English translations and frontend guide.

## Verification

- The frontend built and passed TypeScript, Biome, brand and OpenAPI checks. The frontend rerun passed 5,089 tests with one skipped. The final dashboard and retry run passed all 113 tests.
- Chromium exercised the built SPA against local fixtures at 320–1366 px. Checked grid, list, search by identifier, clearing search, batch menu, a simulated failure during polling, cached readings and recovery.
- The repository validation run stopped during tests. The App Store typing failure passed on the full frontend rerun. Six hardware recommendation cases, one stack rollback case and the CLI check for pre-10 PostgreSQL also failed on unmodified sources from 0c3dbbd0. Those code paths were outside this change.
- An independent review of app links, guest behavior, warnings and permissions caught a generic install retry label. The control and its test now identify the app.

## Handoff

No appliance installation or release was performed. The browser run used simulated local data and did not change a real app or Hub.
