# App compatibility and backup file selection

2027-01-01 · Codex · Requested fixes for the catalog mapper, app lifecycle, and backup copies.

## Changes

Keep the version string from Portal through update selection. Refuse incompatible targets before
dispatch, recheck the bundle in the worker, and preserve the installed copy. The stamped image
takes precedence over the configured version. Unnumbered preview channels log a warning.

Skip only actual directories named `backups` when copying app data. The ordinary and privileged
paths now agree on filenames, directories, progress, and permission checks. This affects new
archives. Previously omitted data must come from another copy.

## Verification

- Ten new cases failed on the previous code. The focused run passed 1,329 checks, with 85 further
  update worker checks. A disposable PostgreSQL and RabbitMQ run passed 57 integration tests.
- A running version 1 survived a refused version 2 update. The same update succeeded after the
  simulated Hub moved from 0.3.30 to 0.3.31.
- All 540 supplied requirements survived replay of 558 public entries. Only OpenShell Sandbox
  required more than Hub 0.3.31. Its declared minimum remains v4.5.0.
- A real tar restore kept three user files, including a file named `backups`. The BusyBox helper
  produced the same selection. This check covers file selection, not recovery of an entire host.
- Lint, TypeScript, and OpenAPI checks passed. The common package passed separately after an
  initial timeout in a signed-release test. See the pull request for the workspace results.

[Backend behavior](../../system/backend.md) · [Session feedback](2027-01-01-app-versions-and-backups-feedback.md)

## Follow-up review

Five new cases failed on the first two commits. Seven focused checks now pass. The tests cover
conflicting stale minimums, legacy and malformed declarations, a replaced compose file after a signed
download, and a newline in a filename that previously became two different archive entries. The
BusyBox round trip still preserved all three expected files. The public catalog replay retained 540
minimums after the changes.
