# Atlas history forward auth

## Meta

| Field | Value |
|-------|-------|
| Slug | atlas-history-forward-auth |
| Date | 2026-12-15 |
| Agent | Codex |
| Task | User request: make approved Atlas history reach Companion Memory |

## Goal

Allow Portal's separately approved `companion-atlas-history` bearer to pass Hub forward auth to the one official Memory on the addressed Hub, while preserving the existing app, appliance, and organization checks.

## Steps taken

1. Checked the public Memory GraphQL preflight and an intentionally invalid bearer without using a real grant. The preflight returned 204 with Atlas's exact origin and Authorization allowed. The invalid bearer returned 401 at the Hub forward-auth layer.
2. Compared current Portal and Memory release refs with Hub's device grant audience list. Portal registers Atlas history and Memory accepts it as an addressed history-only client; Hub omitted it.
3. Added the audience, removed device clients from the general bearer verifier even when configured, and routed signed device azp or aud claims through the narrow path. Controller tests cover Memory admission, refusal at another app, Companion Scan, and another Hub, and absence of Hub identity headers.

## Decisions

| Decision | Rationale |
|----------|-----------|
| Add Atlas only to `DEVICE_APP_BEARER_AUDIENCES` | The default bearer path would create a broader Hub identity; the device grant path passes the token without identity headers and confines it to official Memory. |
| Keep real grants and records out of tests | Public headers and synthetic claims are sufficient to test the Hub decision. The approved browser grant can be retried only after rollout. |

## Files touched

- `packages/backend/src/modules/auth/portal-token.ts`
- `packages/backend/src/modules/auth/auth.controller.ts`
- `packages/backend/src/modules/auth/__tests__/auth.controller.test.ts`
- `packages/backend/src/modules/auth/__tests__/portal-token.test.ts`
- `docs/system/backend.md`
- This worksheet, its feedback, and `docs/agent/WORKFLOW_FEEDBACK.md`

## Tests run

- [x] `pnpm --dir packages/backend exec vitest run --maxWorkers=1 --no-file-parallelism src/modules/auth/__tests__/auth.controller.test.ts src/modules/auth/__tests__/portal-token.test.ts` (400 passed)
- [x] `pnpm --filter @ci-hub/common run build` (fresh worktree prerequisite)
- [x] `pnpm run lint:ci` and `pnpm run tsc` (completed in the end-of-shift gate before the signed-client guard; the focused backend typecheck was repeated after it)
- [x] `pnpm --filter backend run tsc` after the signed-client guard
- [x] `pnpm exec biome check` for the four changed auth files
- [ ] `bin/agent-validate-shift --skip-visual --skip-benchmark`: full unit suite interrupted after nine minutes to reduce host load; OpenAPI check did not finish
- [ ] App run (`pnpm run local`): the source launcher would alter the shared host stack; the focused controller tests exercise the forward-auth route in the isolated worktree.

## Open items / handoff

The live core-2 Hub uses a separate canary built from `3f77a4d51`; the 2026-12-13 demo runbook assigns its canary to another agent. The current guarded fleet resolver accepts core-2, but obtain the canary owner handoff before replacing the image. After rollout, retry Atlas's existing approved grant in the original browser tab. Do not request a new grant or inspect the bearer. An invalid bearer must continue to fail.

## Reviews run

| Phase | Persona | Model | Notes |
|-------|---------|-------|-------|
| Wrap | Security | gpt-6.2-astra | Independent review found no critical or warning issues; device azp and aud remain on the narrow route. |
