# G2 Bridge URN sync feedback

> Session feedback for `docs/agent/sessions/2026-12-16-g2-bridge-urn-sync.md`.

## What worked

The installed app row already held both URN parts, so the tunnel payload could
carry provenance without querying a second catalog.

## Friction / blockers

The isolated worktree has no `.env.local`, and the Mac's Docker daemon was
unavailable. `pnpm run local` did not reach a running Hub. The global spec
check fails on the untouched planned `error-report-consent` model.

## Workflow improvements

Document a focused source-run path for isolated worktrees without copying a
primary checkout's credentials.

## Tooling gaps

No credential-free local Hub fixture is provided for a tunnel sync smoke run.

## One-line summary

> 2026-12-16 — g2-bridge-urn-sync: Added installed app URN to the Portal tunnel sync as a gateway provenance prerequisite; local run and global spec check remain blocked.
