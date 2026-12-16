# Atlas history forward auth feedback

| Field | Value |
|-------|-------|
| Worksheet | `docs/agent/sessions/2026-12-15-atlas-history-forward-auth.md` |
| Date | 2026-12-15 |

## What worked

- Public preflight and invalid-bearer headers distinguished a healthy Memory CORS policy from Hub's bearer refusal.
- Current remote refs showed that Portal and Memory already had the Atlas client, despite an older local Memory checkout.
- Independent security review caught the configured default-audience path; explicit device-client filtering and signed-claim routing now keep that path narrow.

## Friction / blockers

- A fresh worktree needed `@ci-hub/common` built before backend typechecking.
- The local Hub launcher shares host services and fixed ports, so a second stack would disrupt the running host.

## Workflow improvements

- Add a documented isolated-worktree validation command that builds workspace packages before typechecking and runs backend auth route tests without starting the shared stack.

## Tooling gaps

- A safe per-appliance Hub deployment preview would clarify which Hub version protects a named app host without inspecting account tokens.

## One-line summary

> 2026-12-15 — atlas-history-forward-auth: Add Atlas history to Hub's appliance-addressed Memory bearer path; preserve the existing host, membership and identity restrictions.
